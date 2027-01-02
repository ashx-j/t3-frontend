import {
  type CopyKeeper,
  deleteCopies,
  deleteLeftCopies,
} from "@t3tools/client-runtime/boat/thread-copies";
import {
  deleteThroughHosts,
  hasLosses,
  keptVmText,
  ownsVm,
  threadDeleteErrorText,
  vmDeleteProblemsText,
} from "@t3tools/client-runtime/boat/thread-delete";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatDeleteThreadCopyInput } from "@t3tools/contracts/boat/threadDelete";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";
import { createElement } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { movedThreadKeys, restoreDraftOnDelete } from "./takeBack";
import { removeVmConnection, showKeptVm } from "./keptVm";
import { listedThreads, lookForLosses, ThreadLosses } from "./ThreadLosses";
import {
  hideDeletedThread,
  isMachineGone,
  isOnThreadVm,
  readUnsentSend,
  threadSends,
  whileDeleting,
} from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };

const REFUSED = {
  "not-connected": msg("Connect to one of your machines first."),
  "not-permitted": msg("This connection cannot change threads."),
};

const canDelete = (hostId: EnvironmentId) =>
  appAtomRegistry.get(boatEnvironment.deleteThreadCopy.permissionAtom(hostId));

/** The user's machines. A stock one counts while it is off, because its Boat account can still have the VM. */
const readMachines = () =>
  [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].flatMap(
    ([hostId, entry]) => {
      if (isThreadMachine(entry)) return [];
      const config = appAtomRegistry.get(serverEnvironment.configValueAtom(hostId));
      const connection = appAtomRegistry.get(environmentCatalog.stateAtom(hostId));
      const isConnected =
        entry.enabled &&
        config !== null &&
        AsyncResult.isSuccess(connection) &&
        connection.value.phase === "connected";
      if (isConnected && !servesBoat(config)) return [];
      return [{ hostId, name: entry.target.label, isConnected }];
    },
  );

/** Those that are connected. */
const readKeepers = (): ReadonlyArray<CopyKeeper> =>
  readMachines().flatMap(({ hostId, isConnected }) =>
    isConnected ? [{ hostId, canDelete: canDelete(hostId) }] : [],
  );

const couldLeaveCopy = () =>
  readMachines().some(({ hostId, isConnected }) => !isConnected || !canDelete(hostId));

type DeleteOptions = Pick<BoatDeleteThreadCopyInput, "forgetsVm" | "keepsWork">;

const copiesOf = (
  { environmentId, threadId }: ScopedThreadRef,
  optionsFor: (hostId: EnvironmentId) => DeleteOptions = () => ({}),
) => ({
  keepers: readKeepers(),
  deleteCopy: async (hostId: EnvironmentId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.deleteThreadCopy,
      { environmentId: hostId, input: { environmentId, threadId, ...optionsFor(hostId) } },
      QUIET,
    );
    return result._tag === "Failure" ? result : null;
  },
  hideThread: () => hideDeletedThread(threadId),
});

const refusal = async (why: keyof typeof REFUSED) =>
  AsyncResult.failure(Cause.fail(new Error((await getMessages())(REFUSED[why]))));

/**
 * Deletes what the user's machines keep of a cloud thread, and lets none of them collect it again.
 * A machine that is not connected keeps its copy, which this client no longer shows.
 */
export async function deleteThreadCopies(target: ScopedThreadRef) {
  const result = await deleteCopies(copiesOf(target));
  if (result._tag === "Failed") return result.failure;
  if (result._tag === "Deleted" && couldLeaveCopy()) await warnOfLeftCopy();
  return result._tag === "Deleted" ? AsyncResult.success(undefined) : refusal(result.why);
}

/** Deletes the copies of a thread that its VM has deleted. */
export async function deleteCopiesAfterVm(target: ScopedThreadRef) {
  if (!(await deleteLeftCopies(copiesOf(target))) || couldLeaveCopy()) await warnOfLeftCopy();
}

async function warnOfLeftCopy() {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("One of your machines may still have a copy of the thread")),
      description: m(msg("Other devices can show it again.")),
    }),
  );
}

/**
 * Restores drafts after a deletion elsewhere. Only a VM deletion needs copy cleanup here.
 * A copy with work that GitHub lacks stays, because nobody was asked about losing that.
 */
export function startForgettingDeletedThreads(): () => void {
  const handled = new Set<string>();
  return appAtomRegistry.subscribe(
    sentThreads.confirmedDeletionsAtom(movedThreadKeys),
    (deleted) => {
      for (const ref of deleted) {
        const key = scopedThreadKey(ref);
        if (handled.has(key)) continue;
        handled.add(key);
        const restoreDraft = restoreDraftOnDelete(ref);
        if (!appAtomRegistry.get(threadSends.removedAtom).has(key)) {
          void deleteLeftCopies(copiesOf(ref, () => ({ keepsWork: true })));
        }
        restoreDraft?.();
      }
    },
    { immediate: true },
  );
}

/** Whether a delete of this thread asks the user by itself, and takes the thread's VM along. */
export async function deletesVm({ environmentId, threadId }: ScopedThreadRef) {
  if (!isOnThreadVm(environmentId)) return false;
  const hostId = vmHosts(environmentId)[0] ?? readKeepers()[0]?.hostId;
  return ownsVm({
    threadId,
    known:
      appAtomRegistry.get(threadSends.copyAtom(environmentId))?.copy.threadId ??
      appAtomRegistry.get(threadSends.sendAtom(environmentId))?.send.threadId ??
      null,
    listed: listedThreads(environmentId),
    readOwner: async (oldestThreadId) => {
      if (hostId === undefined) return null;
      const owner = await runAtomCommand(
        appAtomRegistry,
        boatEnvironment.readVmOwner,
        { environmentId: hostId, input: { environmentId, oldestThreadId } },
        QUIET,
      );
      return owner._tag === "Success" ? owner.value : null;
    },
  });
}

/** Why no connected machine can delete the VM. Null when one can. */
export async function vmDeleteRefusal() {
  const keepers = readKeepers();
  if (keepers.some((keeper) => keeper.canDelete)) return null;
  return refusal(keepers.length === 0 ? "not-connected" : "not-permitted");
}

/** What the user is about to lose, or already agreed to. */
type Losses = ReturnType<ReturnType<typeof lookForLosses>["current"]>;

interface VmDeleteQuestion {
  /** Unless it asks always, it asks only when there is something to lose. */
  readonly asksAlways: boolean;
  readonly title: string | null;
  /** What the user agreed to before. Without a doubt about it, it asks again only when that changed. */
  readonly agreedTo?: Losses;
  readonly keepsVm?: boolean;
}

/** Asks before a cloud thread and its VM go, and says what exists only there. False if the user cancels. */
export async function confirmVmDelete(
  target: ScopedThreadRef,
  { agreedTo, asksAlways, keepsVm = false, title }: VmDeleteQuestion,
): Promise<{ readonly losses: Losses } | false> {
  const look = lookForLosses(target);
  try {
    if (!asksAlways) {
      await look.done;
      const losses = look.current();
      const isKnown =
        losses !== null &&
        !losses.isUncertain &&
        (!hasLosses(losses) || Equal.equals(losses, agreedTo));
      if (isKnown) return { losses };
    }
    const m = await getMessages();
    const confirmed = await requestConfirmDialog(
      [
        title === null
          ? m(msg('Delete thread "this thread"?'))
          : m(msg`Delete thread "${{ title }}"?`),
        keepsVm || isMachineGone(target.environmentId)
          ? m(msg("This permanently clears conversation history for this thread."))
          : m(msg("This permanently deletes the conversation and its cloud machine.")),
        ...(keepsVm ? [m(msg("Without Boat, its cloud machine stays in your account."))] : []),
      ].join("\n"),
      {
        variant: "destructive",
        details: createElement(ThreadLosses, { threadRef: target }),
        confirmsAfter: look.done,
      },
    );
    return confirmed ? { losses: look.current() } : false;
  } finally {
    look.release();
  }
}

/** Those that can delete the VM, with the one first that started it, because its key can. */
function vmHosts(environmentId: EnvironmentId) {
  const sender = appAtomRegistry.get(threadSends.hostAtom(environmentId));
  const able = readKeepers().flatMap((keeper) => (keeper.canDelete ? [keeper.hostId] : []));
  return able.sort((a, b) => Number(b === sender) - Number(a === sender));
}

/** The user's other machines, whose Boat accounts can have the VM too. */
async function blockedHosts(hosts: ReadonlyArray<EnvironmentId>) {
  const m = await getMessages();
  return readMachines().flatMap(({ hostId, isConnected }) => {
    if (hosts.includes(hostId)) return [];
    const isRefused = isConnected && !canDelete(hostId);
    return [{ hostId, error: isRefused ? new Error(m(REFUSED["not-permitted"])) : null }];
  });
}

/** Whether the machine's Boat account has the VM, or it makes the VM right now. */
async function findVm(hostId: EnvironmentId, vmId: EnvironmentId, startsOn: EnvironmentId | null) {
  if (hostId === startsOn) return { _tag: "Success", value: true } as const;
  const listed = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.readThreadVms,
    { environmentId: hostId, input: {} },
    QUIET,
  );
  return listed._tag === "Success"
    ? ({
        _tag: "Success",
        value: listed.value.some(({ environmentId }) => environmentId === vmId),
      } as const)
    : ({ _tag: "Failure", error: squashAtomCommandFailure(listed) } as const);
}

interface DeleteFailure {
  readonly text: string;
  readonly isBlocked: boolean;
}

const withoutBoat = (text: string): DeleteFailure => ({ text, isBlocked: false });

/** Resolves with what went wrong, or null. */
async function deleteThroughBoat(
  target: ScopedThreadRef,
  title: string | null,
  hosts: ReadonlyArray<EnvironmentId>,
  startsOn: EnvironmentId | null,
): Promise<DeleteFailure | null> {
  const { environmentId, threadId } = target;
  const m = await getMessages();
  if (hosts.length === 0) return withoutBoat(m(REFUSED["not-connected"]));
  const deletion = await deleteThroughHosts({
    hosts,
    blocked: await blockedHosts(hosts),
    findOn: (hostId) => findVm(hostId, environmentId, startsOn),
    deleteOn: async (hostId, options) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        boatEnvironment.deleteThread,
        { environmentId: hostId, input: { environmentId, threadId, ...options } },
        QUIET,
      );
      return result._tag === "Success"
        ? { _tag: "Success", value: result.value }
        : { _tag: "Failure", error: squashAtomCommandFailure(result) };
    },
  });
  if (deletion._tag === "Failed") {
    const machines = readMachines();
    const nameOf = (hostId: EnvironmentId) =>
      machines.length === 1 ? null : (machines.find((one) => one.hostId === hostId)?.name ?? null);
    return {
      text: vmDeleteProblemsText(deletion.problems, nameOf, m),
      isBlocked: deletion.isBlocked,
    };
  }
  // One that nobody could ask still has to know a VM that was kept.
  const copies = copiesOf(target, (hostId) => ({
    forgetsVm: !deletion.unasked.includes(hostId),
  }));
  const keepers = copies.keepers.filter(({ hostId }) => !deletion.doneOn.includes(hostId));
  copies.hideThread();
  if (
    (keepers.length > 0 && !(await deleteLeftCopies({ ...copies, keepers }))) ||
    couldLeaveCopy()
  ) {
    await warnOfLeftCopy();
  }
  if (deletion.result.vm === "kept") await showKeptVm({ title }, keptVmText(deletion.result, m));
  return null;
}

/** Resolves with what went wrong, or null. */
async function deleteInT3(
  target: ScopedThreadRef,
  forgetsVm: boolean,
): Promise<DeleteFailure | null> {
  const result = await deleteCopies(copiesOf(target, () => ({ forgetsVm })));
  if (result._tag === "Deleted") {
    if (couldLeaveCopy()) await warnOfLeftCopy();
    return null;
  }
  const m = await getMessages();
  return withoutBoat(
    result._tag === "Failed"
      ? threadDeleteErrorText(squashAtomCommandFailure(result.failure), m)
      : m(REFUSED[result.why]),
  );
}

interface VmDelete {
  readonly title: string | null;
  /** What the user agreed to lose. */
  readonly losses: Losses;
  /** Runs once the thread is gone for good. */
  readonly onDeleted: () => void;
  readonly keepsVm?: boolean;
}

/**
 * Deletes a cloud thread with its VM. The thread leaves every list at once, and comes back with the
 * reason when no machine could do it.
 */
export async function deleteWithVm(target: ScopedThreadRef, input: VmDelete) {
  const { environmentId } = target;
  const isGone = isMachineGone(environmentId);
  const { keepsVm = isGone, onDeleted, title } = input;
  // Those of a VM that is gone can still be read here, so each of them goes on its own.
  const takesVm = !isGone || isOnlyThread(target);
  // A hidden thread has no host any more.
  const hosts = vmHosts(environmentId);
  const startsOn = readUnsentSend(environmentId)?.hostId ?? null;
  await whileDeleting({ ...target, takesVm }, async () => {
    const failure = await (keepsVm
      ? deleteInT3(target, takesVm)
      : deleteThroughBoat(target, title, hosts, startsOn));
    if (failure !== null) return showDeleteFailure(target, input, failure);
    onDeleted();
    if (takesVm) await removeVmConnection(environmentId);
  });
}

async function showDeleteFailure(
  target: ScopedThreadRef,
  input: VmDelete,
  { isBlocked, text }: DeleteFailure,
) {
  const { losses, title } = input;
  const m = await getMessages();
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title:
        title === null
          ? m(msg("Failed to delete thread"))
          : m(msg`Failed to delete "${{ title }}"`),
      description: isBlocked
        ? `${text} ${m(msg("Without Boat, its cloud machine stays in your account."))}`
        : text,
      timeout: 0,
      actionProps: {
        children: isBlocked ? m(msg("Delete without Boat")) : m(msg("Try again")),
        onClick: async () => {
          toastManager.close(toastId);
          // The VM can have run since the user agreed.
          const keeps = isBlocked ? { keepsVm: true } : {};
          const question = { asksAlways: false, title, agreedTo: losses, ...keeps };
          const confirmed = await confirmVmDelete(target, question);
          if (!confirmed) return;
          await deleteWithVm(target, { ...input, ...confirmed, ...keeps });
        },
      },
    }),
  );
}

const isOnlyThread = ({ environmentId, threadId }: ScopedThreadRef) =>
  listedThreads(environmentId).every(({ id }) => id === threadId);

/** Forgets a VM that never comes back, unless this client still shows another thread of it. */
export async function forgetThreadVm(target: ScopedThreadRef) {
  if (isOnlyThread(target)) await removeVmConnection(target.environmentId);
}
