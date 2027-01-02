import {
  cloudMoveRequest,
  cloudMoveVmRequest,
  canContinueElsewhere as canMove,
  offersCloudMove,
  isMovingToCloud,
  requestsFiles,
  selectMoveHost,
  type CloudHandoff,
  type ThreadMove,
} from "@t3tools/client-runtime/boat/thread-move";
import {
  type CloudThreadSend,
  transferProblemText,
} from "@t3tools/client-runtime/boat/thread-sends";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage, translatableError } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadProject } from "@t3tools/contracts/boat/threadVm";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { readProject } from "../state/entities";
import {
  openThreadHandoffDialog,
  readCanMoveThreads,
  threadHandoffEnvironment,
} from "../state/threadHandoff";
import { readEnvironment } from "../state/environments";
import { threadMoves } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { holdMoveVm } from "./draftVms";
import { sendProjectFiles } from "./localWork";
import { cloudHostsAtom, cloudProjectWithSettings } from "./pickCloud";
import { createStartupAtom, handOverAtom, machineTime, startHandOver } from "./startups";
import { isOnThreadVm } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };
const LIST_TIMEOUT_MS = 10_000;
const isSendError = Schema.is(BoatThreadSendError);

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, QUIET);

export { threadMoves };

export const readMove = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(threadMoves.moveAtom(scopedThreadKey(thread)));

export function offersCloud(thread: EnvironmentThreadShell) {
  const { environmentId, projectId } = thread;
  return offersCloudMove(
    thread,
    readProject({ environmentId, projectId }),
    isOnThreadVm(environmentId),
  );
}

export const canContinueElsewhere = (thread: EnvironmentThreadShell) =>
  canMove(
    thread,
    readMove(scopeThreadRef(thread.environmentId, thread.id)),
    readCanMoveThreads(thread.environmentId) || offersCloud(thread),
  );

export function prepareCloudMove(
  thread: EnvironmentThreadShell,
  starterId: EnvironmentId,
  card: CloudHandoff | undefined,
  startsWithFiles: boolean,
) {
  const project = readProject(thread);
  if (!project || isMovingToCloud(readMove(scopeThreadRef(thread.environmentId, thread.id))))
    return;
  const handoffId = randomUUID();
  const input = cloudMoveVmRequest({
    thread,
    starterId,
    card,
    handoffId,
    project: cloudProjectWithSettings(project),
  });
  // An older starter would silently clone GitHub instead.
  if ("files" in input && !startsWithFiles) return;
  const reservation = holdMoveVm(
    { hostId: starterId, environmentId: input.environmentId, threadId: ThreadId.make(handoffId) },
    () =>
      void run(boatEnvironment.startThreadVm, {
        environmentId: starterId,
        input: { ...input, trigger: "select" },
      }),
  );
  return { starterId, handoffId, ...reservation };
}

const startingAtom = Atom.make<ReadonlyMap<string, EnvironmentId>>(new Map()).pipe(Atom.keepAlive);
/** The VM of a move that this window prepares and no other window can see yet. */
export const startingMoveAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(startingAtom).get(threadKey) ?? null),
);

/** From the original's side, which still has to offer a way out after its cloud thread is deleted. */
export const moveStartupAtom = Atom.family((threadKey: string) =>
  createStartupAtom((get) => {
    const move = get(threadMoves.moveAtom(threadKey));
    if (isMovingToCloud(move) && move?.send)
      return { vmId: move.send.environmentId, entry: { hostId: move.hostId, send: move.send } };
    const vmId = get(startingMoveAtom(threadKey));
    return vmId && { vmId, entry: null };
  }),
);

/** Null once the starter has the conversation, otherwise the error and any instructions for a retry. */
export async function startCloudMove(
  input: Omit<Parameters<typeof moveToCloud>[0], "handoffId" | "project">,
  prepared: ReturnType<typeof prepareCloudMove>,
) {
  const { environmentId, id } = input.thread;
  const key = scopedThreadKey(scopeThreadRef(environmentId, id));
  const project = readProject(input.thread);
  if (appAtomRegistry.get(startingAtom).has(key)) {
    prepared?.discard();
    return null;
  }
  if (prepared && prepared.starterId !== input.starterId) {
    prepared.discard();
    prepared = undefined;
  }
  if (project === null) {
    prepared?.discard();
    return translatableError(msg("This project is no longer on that machine."));
  }
  const destination = {
    ...input,
    handoffId: prepared?.handoffId ?? randomUUID(),
    project: cloudProjectWithSettings(project),
  };
  const vmId = cloudMoveVmRequest(destination).environmentId;
  const { starterId } = input;
  const files = requestsFiles(input.card?.environmentId);
  startHandOver(vmId, {
    id: destination.handoffId,
    title: null,
    starterId,
    startedAt: machineTime(starterId),
    isMove: true,
    source: files ? "files" : destination.project.source,
    repositoryUrl:
      destination.project.source === "github" ? destination.project.repositoryUrl : null,
    packs: null,
    filesFrom: starterId === environmentId ? null : environmentId,
    isPacking: true,
  });
  appAtomRegistry.set(startingAtom, new Map(appAtomRegistry.get(startingAtom)).set(key, vmId));
  try {
    const error = await moveToCloud(destination, () => prepared?.accept());
    if (error) appAtomRegistry.set(handOverAtom(vmId), null);
    return error;
  } finally {
    prepared?.discard();
    const starting = new Map(appAtomRegistry.get(startingAtom));
    starting.delete(key);
    appAtomRegistry.set(startingAtom, starting);
  }
}

async function moveToCloud(
  input: {
    readonly card?: CloudHandoff | undefined;
    readonly thread: EnvironmentThreadShell;
    readonly starterId: EnvironmentId;
    readonly modelSelection: ModelSelection;
    readonly includeUncommitted: boolean;
    readonly handoffId: string;
    readonly project: BoatThreadProject;
  },
  accepted: () => void,
): Promise<Error | { error: Error; retry: CloudHandoff } | null> {
  const { thread, starterId, handoffId } = input;
  const { environmentId, id: threadId } = thread;
  const original = scopeThreadRef(environmentId, threadId);
  if (isMovingToCloud(readMove(original))) return null;
  const conversation = await run(boatEnvironment.readConversation, {
    environmentId,
    input: threadId,
  });
  if (conversation._tag === "Failure") {
    return translatableError(msg("The conversation could not be read. Check the connection."));
  }
  if (conversation.value === null) {
    return translatableError(msg("This thread is working. Stop it or wait until it is done."));
  }
  if (input.card?.id) {
    // Official servers can only decline an unlinked destination. This also checks the card is still open.
    const answer = await run(threadHandoffEnvironment.cancel, {
      environmentId,
      input: { threadId, turnItemId: input.card.id },
    });
    if (answer._tag === "Failure") {
      const error = squashAtomCommandFailure(answer);
      return error instanceof Error ? error : new Error(String(error));
    }
  }
  const result = await run(boatEnvironment.sendThread, {
    environmentId: starterId,
    input: cloudMoveRequest({ ...input, conversation: conversation.value }),
  });
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    if (isSendError(error) && error.failure.reason === "other-send") {
      const running = await waitForAtomValue({
        registry: appAtomRegistry,
        atom: threadMoves.moveAtom(scopedThreadKey(original)),
        predicate: isMovingToCloud,
        timeoutMs: LIST_TIMEOUT_MS,
      });
      return running ? null : translatableError(msg("This thread is already on its way to Cloud."));
    }
    let failure = error instanceof Error ? error : new Error(String(error));
    if (isSendError(error) && error.failure.reason === "local-work-unreadable") {
      const { transferProblem } = error.failure;
      const m = await getMessages();
      const machine = readEnvironment(environmentId)?.label ?? m(msg("your machine"));
      failure = transferProblem
        ? new Error(transferProblemText({}, transferProblem, machine, m))
        : translatableError(msg("Git could not pack this folder."));
    }
    return input.card
      ? {
          error: failure,
          retry: {
            continuationPrompt: input.card.continuationPrompt,
            environmentId: input.card.environmentId,
          },
        }
      : failure;
  }
  accepted();
  if (starterId === environmentId) return null;
  const isThisMove = (move: ThreadMove | null) => move?.original.handoffId === handoffId;
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: threadMoves.moveAtom(scopedThreadKey(original)),
    predicate: isThisMove,
    timeoutMs: LIST_TIMEOUT_MS,
  });
  const move = readMove(original);
  // Otherwise `startRecoveringTransfers` sends them.
  if (move?.send && isThisMove(move)) {
    sendProjectFiles({ hostId: starterId, send: move.send });
  }
  return null;
}

const cancellingAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);
export const isCancellingAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => get(cancellingAtom).some((id) => id === environmentId)),
);

/** Leaves the original as it is. Null if Cloud already has the thread, or without an answer. */
export async function cancelMove({ hostId, send }: CloudThreadSend) {
  const { environmentId, threadId, original } = send;
  if (!original || appAtomRegistry.get(cancellingAtom).includes(environmentId)) return null;
  const others = () => appAtomRegistry.get(cancellingAtom).filter((id) => id !== environmentId);
  appAtomRegistry.set(cancellingAtom, [...others(), environmentId]);
  const result = await run(boatEnvironment.discardMove, {
    environmentId: hostId,
    input: { environmentId, threadId },
  });
  appAtomRegistry.set(cancellingAtom, others());
  const m = await getMessages();
  if (result._tag === "Success") {
    if (!result.value.mayHaveArrived) return result.value;
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("The thread may still start in Cloud")),
      }),
    );
    return result.value;
  }
  if (isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  const hasArrived = isSendError(error) && error.failure.reason === "sent";
  toastManager.add(
    stackedThreadToast(
      hasArrived
        ? { type: "info", title: m(msg("Cloud already has this thread")) }
        : {
            type: "error",
            title: m(msg("The move could not be cancelled")),
            description: thrownErrorMessage(error, m) ?? undefined,
          },
    ),
  );
  return null;
}

/** Asks again what to take along, after the snapshot or the target thread was lost. */
export async function moveAgain(entry: CloudThreadSend) {
  const { original } = entry.send;
  if (!original) return;
  const discarded = await cancelMove(entry);
  if (!discarded) return;
  const { continuationPrompt } = discarded;
  openThreadHandoffDialog(original, continuationPrompt ? { continuationPrompt } : "cloud");
}

/** Settles the originals of delivered moves, unless they went on. */
export const startSettlingOriginals = () =>
  threadMoves.settleOriginals(
    appAtomRegistry,
    async ({ hostId, environmentId, threadId }) => {
      const result = await run(boatEnvironment.confirmMove, {
        environmentId: hostId,
        input: { environmentId, threadId },
      });
      return result._tag === "Success" && result.value;
    },
    async (original) => {
      const { environmentId } = original;
      const result = await run(boatEnvironment.settleOriginal, { environmentId, input: original });
      return result._tag === "Success" ? result.value : null;
    },
  );

let stopWaiting: (() => void) | null = null;

/** Cloud can take minutes to set up, and the dialog need not stay open for that. */
export function remindWhenReady(
  thread: EnvironmentThreadShell,
  returnToThread: () => Promise<void>,
  card?: CloudHandoff,
) {
  stopWaiting?.();
  const { environmentId, projectId } = thread;
  stopWaiting = appAtomRegistry.subscribe(cloudHostsAtom, (hostsFor) => {
    const project = readProject({ environmentId, projectId });
    const { step } = selectMoveHost(
      hostsFor({ environmentId, projectId }),
      environmentId,
      project?.isScratch,
      !!project &&
        (requestsFiles(card?.environmentId) ||
          cloudProjectWithSettings(project).source === "files"),
    );
    if (step !== "ready") return;
    stopWaiting?.();
    stopWaiting = null;
    void getMessages().then((m) => {
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "success",
          timeout: 0,
          title: m(msg("Cloud is ready")),
          description: thread.title,
          actionProps: {
            children: m(msg("Move thread")),
            onClick: async () => {
              toastManager.close(toastId);
              await returnToThread();
              openThreadHandoffDialog(scopeThreadRef(environmentId, thread.id), card ?? "cloud");
            },
          },
        }),
      );
    });
  });
}
