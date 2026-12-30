import {
  cloudMoveRequest,
  createThreadMoveAtoms,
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
  threadSendFailureText,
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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { environmentPresentations } from "../state/presentation";
import { environmentSession, sessionHasScope } from "../state/session";
import {
  openThreadHandoffDialog,
  readCanMoveThreads,
  threadHandoffEnvironment,
} from "../state/threadHandoff";
import { environmentThreadShells } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { sendProjectFiles } from "./localWork";
import { cloudHostsAtom, cloudProjectWithSettings } from "./pickCloud";
import { cloudOfHostAtom, isOnThreadVm, threadSends } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };
const LIST_TIMEOUT_MS = 10_000;
const isSendError = Schema.is(BoatThreadSendError);

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, QUIET);

export const threadMoves = createThreadMoveAtoms({
  catalogValueAtom: threadSends.catalogValueAtom,
  cloudAtom: cloudOfHostAtom,
  connectedAtom: Atom.family((id: EnvironmentId) =>
    Atom.make((get) => get(environmentPresentations.connectionPhaseAtom(id)) === "connected"),
  ),
  deletedAtom: threadSends.deletedAtom,
  settleableAtom: Atom.family((ref: ScopedThreadRef) =>
    Atom.make((get) =>
      get(environmentPresentations.connectionPhaseAtom(ref.environmentId)) === "connected" &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(ref.environmentId)),
        AuthOrchestrationOperateScope,
      )
        ? get(environmentThreadShells.threadShellAtom(ref))
        : null,
    ),
  ),
});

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

const startingAtom = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
/** Whether this window reads the thread for a move that no other window can see yet. */
export const isStartingMoveAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(startingAtom).includes(threadKey)),
);

/** Null once the starter has the conversation, otherwise the error and any instructions for a retry. */
export async function startCloudMove(input: Parameters<typeof moveToCloud>[0]) {
  const { environmentId, id } = input.thread;
  const key = scopedThreadKey(scopeThreadRef(environmentId, id));
  if (appAtomRegistry.get(startingAtom).includes(key)) return null;
  appAtomRegistry.set(startingAtom, [...appAtomRegistry.get(startingAtom), key]);
  try {
    return await moveToCloud(input);
  } finally {
    appAtomRegistry.set(
      startingAtom,
      appAtomRegistry.get(startingAtom).filter((other) => other !== key),
    );
  }
}

async function moveToCloud(input: {
  readonly card?: CloudHandoff | undefined;
  readonly thread: EnvironmentThreadShell;
  readonly starterId: EnvironmentId;
  readonly modelSelection: ModelSelection;
  readonly includeUncommitted: boolean;
}): Promise<Error | { error: Error; retry: CloudHandoff } | null> {
  const { thread, starterId } = input;
  const { environmentId, id: threadId, projectId } = thread;
  const original = scopeThreadRef(environmentId, threadId);
  const project = readProject({ environmentId, projectId });
  if (isMovingToCloud(readMove(original))) return null;
  if (project === null) {
    return translatableError(msg("This project is no longer on that machine."));
  }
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
  const handoffId = randomUUID();
  const result = await run(boatEnvironment.sendThread, {
    environmentId: starterId,
    input: cloudMoveRequest({
      ...input,
      handoffId,
      project: cloudProjectWithSettings(project),
      conversation: conversation.value,
    }),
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
      const { message, transferProblem } = error.failure;
      failure = transferProblem
        ? new Error(
            threadSendFailureText(
              { reason: "refused", message, transferProblem },
              await getMessages(),
              true,
            ),
          )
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
