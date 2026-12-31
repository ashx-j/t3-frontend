import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  createThreadSendAtoms,
  type createSentThreadAtoms,
} from "@t3tools/client-runtime/boat/thread-sends";
import { createThreadCopyAtoms } from "@t3tools/client-runtime/boat/thread-copies";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AVAILABLE_CONNECTION_STATE, type MachineSleep } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import type { BoatThreadCopies } from "@t3tools/contracts/boat/threadCopy";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { environmentSnapshotAtom } from "../state/shell";

const NO_SENDS: ReadonlyArray<BoatThreadSend> = [];
const NO_VMS: ReadonlyArray<EnvironmentId> = [];
const ARRIVED_KEY = "t3code:cloud-threads-arrived:v1";
const LOST_KEY = "t3code:cloud-threads-lost:v1";
const DELETED_KEY = "t3code:cloud-threads-deleted:v1";
const DELETED_LIMIT = 500;
const ThreadIds = Schema.Array(ThreadId);

export const UNKNOWN_SLEEP: MachineSleep = {
  power: "unknown",
  problem: null,
  wakeProblem: null,
  wakeRequest: null,
};

/** What `connectThreadVms` found out about a VM that this client has not paired with. */
export const unpairedSleepAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(UNKNOWN_SLEEP).pipe(Atom.keepAlive),
);

/**
 * What the machine last reported about its template and VMs. Null when it cannot start VMs for this
 * user. Asks for the connection nowhere, so a thread stays in the list while its host reconnects.
 */
export const cloudOfHostAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BoatCloudState | null => {
    if (
      !servesBoat(get(serverEnvironment.configValueAtom(environmentId))) ||
      !get(boatEnvironment.startThreadVm.permissionAtom(environmentId)) ||
      !get(boatEnvironment.pairThreadVm.permissionAtom(environmentId))
    ) {
      return null;
    }
    const cloud = get(boatEnvironment.cloud({ environmentId, input: {} }));
    return AsyncResult.getOrElse(cloud, () => null);
  }),
);

const sendsOfHostAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(cloudOfHostAtom(environmentId))?.sends ?? NO_SENDS),
);

/** The VMs of messages that this machine packs before it takes them. */
export const packingOfHostAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) =>
    environmentId === null ? NO_VMS : (get(cloudOfHostAtom(environmentId))?.packing ?? NO_VMS),
  ),
);

const copiesOfHostAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BoatThreadCopies | null => {
    if (
      !servesBoat(get(serverEnvironment.configValueAtom(environmentId))) ||
      !get(boatEnvironment.pairThreadVm.permissionAtom(environmentId))
    ) {
      return null;
    }
    const target = { environmentId, input: {} };
    const newest = AsyncResult.getOrElse(get(boatEnvironment.threadCopies(target)), () => null);
    if (newest === null || newest.copyCount <= newest.copies.length) return newest;
    const all = AsyncResult.getOrElse(get(boatEnvironment.allThreadCopies(target)), () => null);
    const listed = new Set(newest.copies.map((copy) => copy.environmentId));
    const last = newest.copies.at(-1)?.savedAt ?? "";
    // One that is newer than the end of the list and not in it was deleted since.
    const older = (all?.copies ?? []).filter(
      (copy) => !listed.has(copy.environmentId) && Date.parse(copy.savedAt) <= Date.parse(last),
    );
    return { ...newest, copies: [...newest.copies, ...older] };
  }),
);

function readSavedIds(key: string): ReadonlyArray<ThreadId> {
  try {
    return getLocalStorageItem(key, ThreadIds) ?? [];
  } catch {
    return [];
  }
}

function saveIds(key: string, ids: ReadonlyArray<ThreadId>) {
  try {
    setLocalStorageItem(key, ids, ThreadIds);
  } catch {
    // They last until the next reload then.
  }
}

const deletedThreadsAtom = Atom.make(readSavedIds(DELETED_KEY)).pipe(Atom.keepAlive);

interface DeletingThread extends ScopedThreadRef {
  /** Whether everything else on the VM goes as well. */
  readonly takesVm: boolean;
}

/** The threads that one of the user's machines deletes right now. They come back if it cannot. */
const deletingThreadsAtom = Atom.make<ReadonlyArray<DeletingThread>>([]).pipe(Atom.keepAlive);

/** Hides a thread, or its whole VM, while `run` deletes it. */
export async function whileDeleting(thread: DeletingThread, run: () => Promise<void>) {
  appAtomRegistry.set(deletingThreadsAtom, [...appAtomRegistry.get(deletingThreadsAtom), thread]);
  try {
    await run();
  } finally {
    appAtomRegistry.set(
      deletingThreadsAtom,
      appAtomRegistry.get(deletingThreadsAtom).filter((other) => other !== thread),
    );
  }
}

/** Whether one of the user's machines deletes this thread right now, or its VM with it. */
export const isDeleting = (thread: ScopedThreadRef) =>
  appAtomRegistry
    .get(deletingThreadsAtom)
    .some(
      ({ environmentId, takesVm, threadId }) =>
        environmentId === thread.environmentId && (takesVm || threadId === thread.threadId),
    );

const hiddenThreadsAtom = Atom.make((get) => {
  const deleting = get(deletingThreadsAtom);
  const deleted = get(deletedThreadsAtom);
  return deleting.length === 0 ? deleted : [...deleted, ...deleting.map((ref) => ref.threadId)];
});

/** Whether the user deleted this thread, also while its VM still goes. */
export const isDeletedThread = (threadId: ThreadId) =>
  appAtomRegistry.get(hiddenThreadsAtom).includes(threadId);

const listedCatalogAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const deleting = get(deletingThreadsAtom).filter(({ takesVm }) => takesVm);
  if (!deleting.some(({ environmentId }) => catalog.entries.has(environmentId))) return catalog;
  const entries = new Map(catalog.entries);
  for (const { environmentId } of deleting) entries.delete(environmentId);
  return { ...catalog, entries };
});

/** Whether this machine exists for one thread, so that its checkout belongs to nothing else. */
export const isOnThreadVm = (environmentId: EnvironmentId) =>
  isThreadMachine(appAtomRegistry.get(threadSends.catalogValueAtom).entries.get(environmentId));

/** Whether this machine's list is up to date, so that a message missing there is gone. */
export function listsSends(environmentId: EnvironmentId): boolean {
  const connection = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  return (
    connection.phase === "connected" &&
    AsyncResult.isSuccess(appAtomRegistry.get(boatEnvironment.cloud({ environmentId, input: {} })))
  );
}

/** Whether a machine has a message of this draft, or cannot be asked. */
export function canHaveSend({ environmentId, starterId }: CloudDraft, threadId: ThreadId): boolean {
  return (
    starterId === null ||
    !listsSends(starterId) ||
    appAtomRegistry.get(packingOfHostAtom(starterId)).includes(environmentId) ||
    [...appAtomRegistry.get(threadSends.sendsAtom).values()].some(
      ({ send }) => send.environmentId === environmentId || send.threadId === threadId,
    )
  );
}

const threadCopies = createThreadCopyAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  copiesAtom: copiesOfHostAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
});

/** When the user's machines last heard from Boat what this VM does. */
export const copyAskedAtAtom = threadCopies.askedAtAtom;

/** Which of the user's connected machines have a copy of this VM's thread. */
export const threadKeptByAtom = threadCopies.keptByAtom;

/** Read the catalog, a connection or a snapshot here wherever a thread that still starts has to show. */
export const threadSends = createThreadSendAtoms({
  catalogValueAtom: listedCatalogAtom,
  sendsAtom: sendsOfHostAtom,
  copiesAtom: threadCopies.copiesAtom,
  deletedAtom: hiddenThreadsAtom,
  snapshotAtom: environmentSnapshotAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  sleepAtom: unpairedSleepAtom,
});

const NO_VM_ATOM = Atom.make<EnvironmentId | null>(null);
export const vmOfThread = (threadId: ThreadId | null) =>
  threadId === null ? NO_VM_ATOM : threadSends.vmOfThreadAtom(threadId);

const isReadingCopies = (get: Atom.AtomContext, environmentId: EnvironmentId) =>
  AsyncResult.isInitial(get(boatEnvironment.threadCopies({ environmentId, input: {} })));

/** Whether one of the user's machines may still say something that it has not said since the page opened. */
const awaitsMachine = (
  get: Atom.AtomContext,
  isWaiting: (environmentId: EnvironmentId) => boolean,
) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return [...enabledEnvironmentIds(catalog)].some((environmentId) => {
    if (isThreadMachine(catalog.entries.get(environmentId))) return false;
    const { phase, attempt } = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    if (phase !== "connected") {
      return (
        phase === "available" || phase === "connecting" || (phase === "backoff" && attempt < 3)
      );
    }
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null || (servesBoat(config) && isWaiting(environmentId));
  });
};

/** Whether a machine that has not answered since the page opened may still have a copy of a thread. */
export const awaitsCopiesAtom = Atom.make((get) =>
  awaitsMachine(get, (environmentId) => isReadingCopies(get, environmentId)),
);

/** Whether a machine that has not answered since the page opened may still list this VM. */
export const awaitsSendAtom = Atom.family((vmId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (!vmId?.startsWith("cloud-")) return false;
    return awaitsMachine(get, (environmentId) => {
      const cloud = get(boatEnvironment.cloud({ environmentId, input: {} }));
      return (
        AsyncResult.isInitial(cloud) ||
        (AsyncResult.isSuccess(cloud) &&
          cloud.value.sends.some((send) => send.environmentId === vmId)) ||
        isReadingCopies(get, environmentId)
      );
    });
  }),
);

export const isConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    Option.exists(
      AsyncResult.value(get(threadSends.connectionStateAtom(environmentId))),
      ({ phase }) => phase === "connected",
    ),
  ),
);

/** Whether this client knows the VM's thread from a copy alone, so nothing about its checkout. */
export const isCopyOnlyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(threadSends.copyAtom(environmentId)) !== null &&
      !get(environmentCatalog.catalogValueAtom).entries.has(environmentId),
  ),
);

/** Whether Boat no longer has the thread's VM, so that the thread can only be read. */
const isMachineGoneAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const { phase, sleep } = AsyncResult.getOrElse(
      get(threadSends.connectionStateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    return phase !== "connected" && sleep?.power === "gone";
  }),
);

export const isMachineGone = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(isMachineGoneAtom(environmentId));

/** The threads that are gone from VMs that still work. */
export const lostThreadsAtom = Atom.make<ReadonlyArray<ThreadId>>([]).pipe(Atom.keepAlive);

/** Whether only the user's own machines still know of the thread, so that it can only be read. */
export const isThreadGoneAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(threadKey);
    return (
      ref !== null &&
      (get(isMachineGoneAtom(ref.environmentId)) || get(lostThreadsAtom).includes(ref.threadId))
    );
  }),
);

export const isThreadGone = (ref: ScopedThreadRef) =>
  appAtomRegistry.get(isThreadGoneAtom(scopedThreadKey(ref)));

/** The message of this VM's thread while it is not there yet. Null for any other thread. */
export function readUnsentSend(environmentId: EnvironmentId) {
  const entry = appAtomRegistry.get(threadSends.sendAtom(environmentId));
  return entry === null ||
    entry.send.state.phase === "sent" ||
    appAtomRegistry.get(arrivedThreadsAtom).includes(entry.send.threadId)
    ? null
    : entry;
}

/** The VMs whose page is about to give way to another one, so it shows no error once they are gone. */
export const leavingVmsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);

/** Runs `leave` for a thread that will be gone. Until it ends, the thread's page does not say so. */
export async function leaveThread(
  { environmentId }: Pick<ScopedThreadRef, "environmentId">,
  leave: () => Promise<unknown>,
) {
  const others = () => appAtomRegistry.get(leavingVmsAtom).filter((id) => id !== environmentId);
  appAtomRegistry.set(leavingVmsAtom, [...others(), environmentId]);
  try {
    await leave();
  } finally {
    appAtomRegistry.set(leavingVmsAtom, others());
  }
}

export const arrivedThreadsAtom = Atom.make<ReadonlyArray<ThreadId>>([]).pipe(Atom.keepAlive);

/**
 * Remembers which threads this client saw on their VMs, and which are gone from there, for as long as
 * their messages are listed.
 */
export function startSavingSentThreads({
  arrivedIdsAtom,
  lostIdsAtom,
}: Pick<ReturnType<typeof createSentThreadAtoms>, "arrivedIdsAtom" | "lostIdsAtom">): () => void {
  const stopArrived = startSavingIds(ARRIVED_KEY, arrivedIdsAtom, arrivedThreadsAtom);
  const stopLost = startSavingIds(LOST_KEY, lostIdsAtom, lostThreadsAtom);
  // Boat can bring a disk back, and then the VM has the thread again.
  const stopFound = appAtomRegistry.subscribe(
    arrivedIdsAtom,
    (arrived) => {
      const lost = appAtomRegistry.get(lostThreadsAtom);
      const next = lost.filter((id) => !arrived.includes(id));
      if (next.length === lost.length) return;
      appAtomRegistry.set(lostThreadsAtom, next);
      saveIds(LOST_KEY, next);
    },
    { immediate: true },
  );
  return () => {
    stopArrived();
    stopLost();
    stopFound();
  };
}

function startSavingIds(
  key: string,
  idsAtom: Atom.Atom<ReadonlyArray<ThreadId>>,
  savedAtom: Atom.Writable<ReadonlyArray<ThreadId>>,
) {
  // Without the saved ids, the client asks each VM once more.
  appAtomRegistry.set(savedAtom, readSavedIds(key));
  return appAtomRegistry.subscribe(
    idsAtom,
    (ids) => {
      const saved = appAtomRegistry.get(savedAtom);
      const added = [...new Set(ids)].filter((id) => !saved.includes(id));
      if (added.length === 0) return;
      const listed = new Set([
        ...[...appAtomRegistry.get(threadSends.sendsAtom).values()].map(
          ({ send }) => send.threadId,
        ),
        ...[...appAtomRegistry.get(threadSends.copiesAtom).values()].map(
          ({ copy }) => copy.threadId,
        ),
      ]);
      const next = [...saved.filter((id) => listed.has(id)), ...added];
      appAtomRegistry.set(savedAtom, next);
      saveIds(key, next);
    },
    { immediate: true },
  );
}

/** Keeps a deleted thread away also while a machine that was not connected still lists it. */
export function hideDeletedThread(threadId: ThreadId) {
  const others = appAtomRegistry.get(deletedThreadsAtom).filter((id) => id !== threadId);
  const next = [...others.slice(1 - DELETED_LIMIT), threadId];
  appAtomRegistry.set(deletedThreadsAtom, next);
  saveIds(DELETED_KEY, next);
}
