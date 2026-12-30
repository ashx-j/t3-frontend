import { type EnvironmentId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadPresence } from "@t3tools/contracts/boat/threadDelete";
import {
  BoatThreadSendError,
  type BoatRetrySendInput,
  type BoatThreadSend,
  type BoatThreadSendFailure,
} from "@t3tools/contracts/boat/threadSend";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type MachineSleep,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { thrownErrorMessage } from "../errors/index.ts";
import { request } from "../rpc/client.ts";
import { boatProblemText } from "../state/boat.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";
import {
  createEnvironmentQueryAtomFamily,
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import { sameData } from "../state/sameData.ts";
import type { EnvironmentProject } from "../state/models.ts";
import { isCheckoutOf } from "./cloudDraft.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { type AwayThread, canQueueTriages } from "../state/threadTriageOutbox.ts";
import { NO_MODEL, standInShell } from "./standInShell.ts";
import {
  type CloudThreadCopies,
  isNewerThanCopy,
  projectOfCopy,
  sleepOfCopy,
  withThreadCopy,
} from "./threadCopies.ts";
import { isThreadMachine } from "./threadMachines.ts";

export interface CloudThreadSend {
  /** The user's machine that keeps the message. */
  readonly hostId: EnvironmentId;
  readonly send: BoatThreadSend;
}

interface MessageStart extends Pick<BoatThreadSend, "threadId" | "attachments" | "createdAt"> {
  readonly text: string;
}

const isThreadVmError = Schema.is(BoatThreadVmError);
const NO_SENDS: ReadonlyMap<EnvironmentId, CloudThreadSend> = new Map();
const LABEL = "Cloud";
const EMPTY_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [],
  threads: [],
  archivedThreads: [],
};
/** A VM stops 10 minutes after its last run, so one with a newer message cannot sleep yet. */
const AWAKE_AFTER_SEND_MS = 10 * 60_000;

const placeholders = new Map<EnvironmentId, ConnectionCatalogEntry>();

/** A VM that this client has not paired with, as the catalog lists one that it has. */
function unpairedEntry(environmentId: EnvironmentId): ConnectionCatalogEntry {
  let entry = placeholders.get(environmentId);
  if (entry === undefined) {
    const base = { environmentId, label: LABEL, connectionId: `unpaired:${environmentId}` };
    entry = {
      target: new BearerConnectionTarget(base),
      profile: Option.some(
        new BearerConnectionProfile({
          ...base,
          httpBaseUrl: "",
          wsBaseUrl: "",
          threadMachine: true,
        }),
      ),
      enabled: true,
    };
    placeholders.set(environmentId, entry);
  }
  return entry;
}

/** The connection to a VM that Boat no longer has, whatever this client knew of it before. */
const withoutMachine = (state: SupervisorConnectionState): SupervisorConnectionState =>
  state.phase === "connected" || state.sleep?.power === "gone"
    ? state
    : {
        ...state,
        sleep: { power: "gone", problem: null, wakeProblem: null, wakeRequest: null },
      };

/** The thread before its VM lists it, as the VM will. */
function threadShellOf(
  send: BoatThreadSend,
  status: "failed" | "preparing" | "idle",
  modelSelection: ModelSelection,
): OrchestrationV2ThreadShell {
  const createdAt = DateTime.makeUnsafe(send.createdAt);
  return {
    ...standInShell({ ...send, createdAt, modelSelection }),
    // Only a run can show as failed. Without a time it stays so after the user has seen it.
    latestRunId: status === "failed" ? RunId.make(`boat-send:${send.threadId}`) : null,
    ...(status === "preparing"
      ? { activityRunStatus: status, activityRunStartedAt: createdAt }
      : {}),
    status,
  };
}

/**
 * The first messages that the user's machines keep for VMs, and the given catalog, connections and
 * snapshots with those VMs and the VMs of finished threads added. A VM that this client has not
 * paired with is then in every list like one that is not connected.
 */
export function createThreadSendAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly sendsAtom: (hostId: EnvironmentId) => Atom.Atom<ReadonlyArray<BoatThreadSend>>;
  readonly copiesAtom: Atom.Atom<CloudThreadCopies>;
  /** The threads that the user deleted here. A machine that was not connected then still lists them. */
  readonly deletedAtom: Atom.Atom<ReadonlyArray<ThreadId>>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  /** What is known about a VM that this client has not paired with. */
  readonly sleepAtom: (environmentId: EnvironmentId) => Atom.Atom<MachineSleep>;
}) {
  const sendsAtom = Atom.make((get) => {
    const previous =
      Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, CloudThreadSend>>()) ?? NO_SENDS;
    const catalog = get(input.catalogValueAtom);
    const deleted = get(input.deletedAtom);
    const next = new Map<EnvironmentId, CloudThreadSend>();
    for (const hostId of enabledEnvironmentIds(catalog)) {
      if (isThreadMachine(catalog.entries.get(hostId))) continue;
      for (const send of get(input.sendsAtom(hostId))) {
        if (deleted.includes(send.threadId)) continue;
        const before = previous.get(send.environmentId);
        next.set(
          send.environmentId,
          before?.hostId === hostId && sameData(before.send, send) ? before : { hostId, send },
        );
      }
    }
    return next.size === previous.size && [...next].every(([id, send]) => previous.get(id) === send)
      ? previous
      : next;
  }).pipe(Atom.withLabel("boat-sends"));

  const sendAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(sendsAtom).get(environmentId) ?? null),
  );

  const copiesAtom = Atom.make((get): CloudThreadCopies => {
    const copies = get(input.copiesAtom);
    const deleted = get(input.deletedAtom);
    const kept = [...copies].filter(([, { copy }]) => !deleted.includes(copy.threadId));
    return kept.length === copies.size ? copies : new Map(kept);
  }).pipe(Atom.withLabel("boat-listed-copies"));

  /** The copy of the VM's thread on one of the user's machines. */
  const copyAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(copiesAtom).get(environmentId) ?? null),
  );

  /** The user's machine that takes care of the VM. */
  const hostAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => (get(sendAtom(environmentId)) ?? get(copyAtom(environmentId)))?.hostId ?? null,
    ),
  );

  /** The machine to pair with the VM through. Null while the VM has no thread, or never comes back. */
  const pairingHostAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const phase = get(sendAtom(environmentId))?.send.state.phase;
      const disk = get(copyAtom(environmentId))?.copy.disk ?? null;
      const canWake = phase === undefined || phase === "sent";
      return canWake && (disk === null || disk === "kept") ? get(hostAtom(environmentId)) : null;
    }),
  );

  /** The VM that has the thread or will get it. Another one than before after a retry on a new VM. */
  const vmOfThreadAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      for (const [environmentId, { send }] of get(sendsAtom)) {
        if (send.threadId === threadId) return environmentId;
      }
      return null;
    }),
  );

  const catalogValueAtom = Atom.make((get): EnvironmentCatalogState => {
    const catalog = get(input.catalogValueAtom);
    const unpaired = [...get(sendsAtom).keys(), ...get(copiesAtom).keys()].filter(
      (id) => !catalog.entries.has(id),
    );
    if (unpaired.length === 0) return catalog;
    const entries = new Map(catalog.entries);
    for (const environmentId of unpaired) entries.set(environmentId, unpairedEntry(environmentId));
    return { ...catalog, entries };
  }).pipe(Atom.withLabel("boat-sends-catalog"));

  const isPairedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.catalogValueAtom).entries.has(environmentId)),
  );
  const connectionStateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<SupervisorConnectionState, E> => {
      const phase = get(sendAtom(environmentId))?.send.state.phase;
      const copy = get(copyAtom(environmentId))?.copy;
      const isGone = copy !== undefined && copy.disk !== "kept";
      if ((phase === undefined && copy === undefined) || get(isPairedAtom(environmentId))) {
        const state = get(input.connectionStateAtom(environmentId));
        if (!AsyncResult.isSuccess(state)) return state;
        if (isGone) return AsyncResult.success(withoutMachine(state.value));
        // A VM counts as one that can sleep from the pairing on, so a message can wait for it.
        return state.value.sleep === undefined &&
          isThreadMachine(get(input.catalogValueAtom).entries.get(environmentId))
          ? AsyncResult.success({ ...state.value, sleep: get(input.sleepAtom(environmentId)) })
          : state;
      }
      const state = {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connecting",
      } satisfies SupervisorConnectionState;
      if (isGone) return AsyncResult.success(withoutMachine(state));
      // Until the VM has the thread, there is nothing to wake it for.
      if (phase !== undefined && phase !== "sent") return AsyncResult.success(state);
      const sleep = get(input.sleepAtom(environmentId));
      return AsyncResult.success({
        ...state,
        sleep:
          sleep.power === "unknown" && sleep.wakeProblem === null && copy !== undefined
            ? { ...sleep, power: sleepOfCopy(copy) }
            : sleep,
      });
    }).pipe(Atom.withLabel(`boat-sends-connection:${environmentId}`)),
  );

  const sourceAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(sendAtom(environmentId))?.send.projectEnvironmentId ??
        get(copyAtom(environmentId))?.copy.projectEnvironmentId ??
        get(hostAtom(environmentId)),
    ),
  );

  /** A send or copy can outlive the connection to the machine with the project. */
  const projectAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const sourceId = get(sourceAtom(environmentId));
      const send = get(sendAtom(environmentId))?.send;
      const copy = get(copyAtom(environmentId))?.copy;
      const projectId = send?.projectId ?? copy?.projectId;
      if (sourceId === null || projectId === undefined) return null;
      const project =
        get(input.snapshotAtom(sourceId))?.projects.find(({ id }) => id === projectId) ??
        (copy && !copy.archivedAt
          ? projectOfCopy(copy)
          : send?.projectTitle
            ? projectOfCopy({
                projectId,
                projectTitle: send.projectTitle,
                repository: "",
                savedAt: send.createdAt,
                ...(send.source && { source: send.source }),
              })
            : null);
      // Until the VM connects, its scratch workspace root is unknown.
      return project && (send?.source ?? copy?.source) === "empty"
        ? { ...project, isScratch: true as const }
        : project;
    }).pipe(Atom.withEquality(sameData)),
  );

  /** The snapshot with the project of the VM, before the VM lists it. */
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(input.snapshotAtom(environmentId));
      const project = get(projectAtom(environmentId));
      return project === null || snapshot?.projects.some(({ id }) => id === project.id)
        ? snapshot
        : { ...EMPTY_SNAPSHOT, ...snapshot, projects: [...(snapshot?.projects ?? []), project] };
    }).pipe(Atom.withLabel(`boat-sends-projects:${environmentId}`)),
  );

  return {
    deletedAtom: input.deletedAtom,
    sendsAtom,
    sendAtom,
    copiesAtom,
    copyAtom,
    hostAtom,
    sourceAtom,
    pairingHostAtom,
    vmOfThreadAtom,
    catalogValueAtom,
    connectionStateAtom,
    projectAtom,
    snapshotAtom,
  };
}

/**
 * What a connected VM says of a thread that it no longer lists. Each new connection asks again, because
 * the VM can have come back on another disk.
 */
export function createThreadPresenceAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  const queryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "boat-thread-presence",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    execute: ({ threadId }: { readonly threadId: ThreadId; readonly generation: number }) =>
      request(BOAT_WS_METHODS.readThreadPresence, { threadId }).pipe(
        Effect.map(({ state }) => state),
      ),
  });
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    Atom.make((get) => {
      const shell = AsyncResult.getOrElse(get(shellStateAtom(environmentId)), () => null);
      if (shell === null || shell.generation === 0) return AsyncResult.initial<never, never>(true);
      // Somebody deleted, archived or settled it just now.
      if (shell.removedAt.has(threadId)) return AsyncResult.success("here" as const);
      return get(queryAtom({ environmentId, input: { threadId, generation: shell.generation } }));
    });
}

/**
 * Shows each first message as its thread, until the VM's own list has that thread, and each finished
 * thread with what its copy knows, unless its VM is connected or this client saw it later.
 */
export function createSentThreadAtoms<E>(input: {
  readonly sends: ReturnType<typeof createThreadSendAtoms<E>>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStatusAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["status"]>;
  readonly threadFamilyAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>;
  readonly presenceAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<BoatThreadPresence["state"], unknown>>;
  /** The threads that this client once saw on their VMs. Saved, so a reload still knows them. */
  readonly arrivedAtom: Atom.Atom<ReadonlyArray<ThreadId>>;
  /** The threads that are gone from their VMs. Saved as well, because a VM that sleeps cannot tell. */
  readonly lostAtom: Atom.Atom<ReadonlyArray<ThreadId>>;
}) {
  const { sends } = input;

  const presenceAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const send = get(sends.sendAtom(environmentId))?.send;
      const snapshot = get(input.snapshotAtom(environmentId));
      if (
        send?.state.phase !== "sent" ||
        get(input.shellStatusAtom(environmentId)) !== "live" ||
        snapshot === null ||
        snapshot.threads.some(({ id }) => id === send.threadId)
      ) {
        return null;
      }
      const answer = get(input.presenceAtom(environmentId, send.threadId));
      if (answer.waiting) return "waiting";
      return AsyncResult.isSuccess(answer) ? answer.value : null;
    }),
  );

  /**
   * The send while it stands in for its thread, `arrived` once the VM's list decides, else null. It is
   * `lost` when the VM had the thread and came back on a disk without it.
   */
  const standInAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): CloudThreadSend | "arrived" | "lost" | null => {
      const entry = get(sends.sendAtom(environmentId));
      if (entry === null) return null;
      const { state, threadId } = entry.send;
      const snapshot = get(input.snapshotAtom(environmentId));
      if (snapshot?.threads.some((thread) => thread.id === threadId)) return "arrived";
      const hasArrived = get(input.arrivedAtom).includes(threadId);
      if (state.phase !== "sent") return hasArrived ? "arrived" : entry;
      const presence = get(presenceAtom(environmentId));
      if (presence === "missing") return "lost";
      if (presence === "deleted") return "arrived";
      if (presence !== "here" && get(input.lostAtom).includes(threadId)) return "lost";
      if (snapshot === null) return entry;
      if (hasArrived) return "arrived";
      // A saved list can be from before the thread, and even a live one can be a moment behind.
      const isLive = get(input.shellStatusAtom(environmentId)) === "live";
      if (!isLive || presence === "waiting") return entry;
      const family = get(input.threadFamilyAtom(environmentId, threadId));
      if (family.waiting || !AsyncResult.isSuccess(family)) return entry;
      const thread = family.value.threads.find(({ id }) => id === threadId);
      return thread !== undefined &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.settledAt === null
        ? entry
        : "arrived";
    }).pipe(Atom.withLabel(`boat-sent-thread:${environmentId}`)),
  );
  const standsInAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const standIn = get(standInAtom(environmentId));
      if (standIn === "lost") return get(sends.sendAtom(environmentId));
      return standIn === "arrived" ? null : standIn;
    }),
  );
  const lostIdsAtom = Atom.make((get) =>
    [...get(sends.sendsAtom).values()].flatMap(({ send }) =>
      get(standInAtom(send.environmentId)) === "lost" ? [send.threadId] : [],
    ),
  );

  /** The threads that somebody deleted on their VMs while the user's machines still have the message. */
  const deletedOnVmAtom = Atom.make((get) =>
    [...get(sends.sendsAtom).values()].flatMap(({ send: { environmentId, threadId } }) =>
      get(presenceAtom(environmentId)) === "deleted" ? [{ environmentId, threadId }] : [],
    ),
  );

  /** Whether the VM has the thread, and this client has neither been connected to it nor a copy. */
  const isFirstConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(sends.sendAtom(environmentId))?.send.state.phase === "sent" &&
        get(sends.copyAtom(environmentId)) === null &&
        get(input.snapshotAtom(environmentId)) === null,
    ),
  );

  /**
   * What is known of the message while its thread has none. A send that arrived no longer has it,
   * so it stays from before for a page that shows it.
   */
  const messageStartAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): MessageStart | null => {
      const send = get(sends.sendAtom(environmentId))?.send;
      if (send === undefined) return null;
      const { attachments, createdAt, textStart, threadId } = send;
      const previous = Option.getOrNull(get.self<MessageStart | null>());
      if (textStart === null) return previous?.threadId === threadId ? previous : null;
      const next = { threadId, text: textStart, attachments, createdAt };
      return sameData(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`boat-send-message:${environmentId}`)),
  );

  const isListedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const threadId = get(sends.copyAtom(environmentId))?.copy.threadId;
      return get(input.snapshotAtom(environmentId))?.threads.some(({ id }) => id === threadId);
    }),
  );

  /** The threads that their VMs list or have listed. */
  const arrivedIdsAtom = Atom.make((get) => [
    ...[...get(sends.sendsAtom).values()].flatMap(({ send }) =>
      get(standInAtom(send.environmentId)) === "arrived" ? [send.threadId] : [],
    ),
    ...[...get(sends.copiesAtom).values()].flatMap(({ copy }) =>
      get(isListedAtom(copy.environmentId)) ? [copy.threadId] : [],
    ),
  ]);

  const threadShellAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const send = get(standsInAtom(environmentId))?.send;
      if (send === undefined) return null;
      const model =
        send.modelSelection ??
        get(sends.projectAtom(environmentId))?.defaultModelSelection ??
        NO_MODEL;
      if (send.state.phase === "failed" || get(standInAtom(environmentId)) === "lost") {
        return threadShellOf(send, "failed", model);
      }
      if (send.state.phase !== "sent") return threadShellOf(send, "preparing", model);
      const connection = Option.getOrNull(
        AsyncResult.value(get(sends.connectionStateAtom(environmentId))),
      );
      const power = connection?.sleep?.power ?? "unknown";
      const isRecent =
        DateTime.toEpochMillis(DateTime.nowUnsafe()) - Date.parse(send.state.sentAt) <
        AWAKE_AFTER_SEND_MS;
      // A wake is no run. A thread that only wakes for a rename would jump to the busy ones.
      const isBusy =
        power === "awake" ||
        (isRecent && (power === "unknown" || power === "waking" || power === "starting"));
      return threadShellOf(send, isBusy ? "preparing" : "idle", model);
    }),
  );

  /** The thread's row with its copy. Null when no copy counts. The lists leave an archived one out. */
  const copiedShellAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const copy = get(sends.copyAtom(environmentId))?.copy;
      if (copy === undefined) return null;
      const snapshot = get(input.snapshotAtom(environmentId));
      const row =
        snapshot?.threads.find(({ id }) => id === copy.threadId) ??
        get(threadShellAtom(environmentId));
      if (row !== null && row.id !== copy.threadId) return null;
      const isNewer = row !== null && isNewerThanCopy(row, copy);
      if (copy.archivedAt && !isNewer) {
        return { ...withThreadCopy(row, copy), archivedAt: DateTime.makeUnsafe(copy.archivedAt) };
      }
      // The VM once listed it, and then the user archived, settled or deleted it there.
      const isPutAway =
        row === null && snapshot !== null && get(input.arrivedAtom).includes(copy.threadId);
      return isPutAway
        ? null
        : withThreadCopy(
            row,
            copy,
            get(sends.projectAtom(environmentId))?.defaultModelSelection ?? undefined,
          );
    }),
  );

  /** Whether this client shows a VM's threads without the VM, so that it alone knows what the user reads. */
  const isAwayAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        isThreadMachine(get(sends.catalogValueAtom).entries.get(environmentId)) &&
        get(input.shellStatusAtom(environmentId)) !== "live",
    ),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): OrchestrationV2ShellSnapshot | null => {
      const snapshot = get(input.snapshotAtom(environmentId));
      const isAway = get(isAwayAtom(environmentId));
      const copied = get(copiedShellAtom(environmentId));
      // The VM lists no archived thread. The row stays, so that one shows at once when it comes back.
      const counts =
        isAway || (copied?.archivedAt && !snapshot?.threads.some(({ id }) => id === copied.id));
      const thread = (counts ? copied : null) ?? get(threadShellAtom(environmentId));
      if (!isAway && thread === null) return snapshot;
      const threads = [
        ...(snapshot?.threads.filter(({ id }) => id !== thread?.id) ?? []),
        ...(thread === null ? [] : [thread]),
      ].filter(
        // The VM is not there to take a deleted one off its list.
        ({ id }) => !(isAway && get(sends.deletedAtom).includes(id)),
      );
      if (snapshot === null && threads.length === 0) return null;
      return {
        ...EMPTY_SNAPSHOT,
        ...snapshot,
        // Where the last visit is absent, the client keeps its own, so reading here marks as read.
        threads: isAway ? threads.map(({ lastVisitedAt: _, ...shell }) => shell) : threads,
      };
    }).pipe(Atom.withLabel(`boat-sent-threads:${environmentId}`)),
  );

  /**
   * A thread as its row shows it while its VM has no connection. Null for one that only its first
   * message stands for.
   */
  const awayThreadAtom = ({ environmentId, threadId }: ScopedThreadRef) =>
    Atom.make((get): AwayThread | null => {
      if (!get(isAwayAtom(environmentId))) return null;
      const thread = get(snapshotAtom(environmentId))?.threads.find(({ id }) => id === threadId);
      if (thread === undefined) return null;
      const own = get(input.snapshotAtom(environmentId))?.threads.find(({ id }) => id === threadId);
      const copy = get(sends.copyAtom(environmentId))?.copy;
      if (copy?.threadId === threadId && (own === undefined || !isNewerThanCopy(own, copy))) {
        return { thread, knownAt: DateTime.makeUnsafe(copy.savedAt) };
      }
      return own === undefined ? null : { thread, knownAt: own.updatedAt };
    });

  /** Whether a change of where the thread is listed waits on this device, so that nothing wakes its VM. */
  const canSortWhileAwayAtom = (thread: ScopedThreadRef) =>
    Atom.map(awayThreadAtom(thread), (away) => away !== null && canQueueTriages(away));

  /** The last visits that the rows of VMs without a connection leave out. */
  const visitsAtom = Atom.make((get) =>
    [...get(sends.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
      if (!get(isAwayAtom(environmentId))) return [];
      const copy = get(sends.copyAtom(environmentId))?.copy;
      return [
        ...(get(input.snapshotAtom(environmentId))?.threads ?? []).map((row) => ({
          threadId: row.id,
          visitedAt: row.lastVisitedAt ? DateTime.formatIso(row.lastVisitedAt) : null,
          endedAt: row.latestRunCompletedAt ? DateTime.formatIso(row.latestRunCompletedAt) : null,
        })),
        ...(copy === undefined
          ? []
          : [
              {
                threadId: copy.threadId,
                visitedAt: copy.lastVisitedAt ?? null,
                endedAt: copy.endedAt,
              },
            ]),
      ].flatMap(({ visitedAt, ...visit }) =>
        visitedAt === null ? [] : [{ environmentId, visitedAt, ...visit }],
      );
    }),
  ).pipe(Atom.withLabel("boat-thread-visits"));

  /** A thread that still starts says so, and not how the connection to its new VM is. */
  const withoutStartingVms = (
    connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>,
  ) =>
    Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) =>
        get(standsInAtom(environmentId)) === null
          ? get(connectionPhaseAtom(environmentId))
          : undefined,
      ),
    );

  return {
    standsInAtom,
    isFirstConnectionAtom,
    messageStartAtom,
    arrivedIdsAtom,
    lostIdsAtom,
    deletedOnVmAtom,
    snapshotAtom,
    awayThreadAtom,
    canSortWhileAwayAtom,
    visitsAtom,
    withoutStartingVms,
  };
}

/** Whether another try needs a new VM, because this one is broken or can keep an old sign-in. */
export const needsNewVm = ({ reason }: BoatThreadSendFailure) =>
  reason === "vm-failed" || reason === "project-failed" || needsAgentSignIn({ reason });

// A file checkout belongs to the discarded thread id. Other VMs can still have a usable agent.
export const canReuseVmAfterEdit = ({ source, state }: BoatThreadSend) =>
  source !== "files" &&
  (state.phase !== "failed" || !needsNewVm(state.failure) || needsAgentSignIn(state.failure));

/** Whether the user can only solve it where Boat has the agents' sign-ins. */
export const needsAgentSignIn = ({ reason }: Pick<BoatThreadSendFailure, "reason">) =>
  reason === "agent-unavailable";

/** Whether the user can only solve it on the Cloud page. */
export const needsCloudSettings = ({ reason }: BoatThreadSendFailure) =>
  reason === "template-missing" || reason === "template-outdated";

/** Why a VM could not be started, woken or paired with. */
export function threadVmErrorText(error: unknown, resolve: M = mSource): string {
  return isThreadVmError(error)
    ? threadSendFailureText(error.failure, resolve)
    : (thrownErrorMessage(error, resolve) ?? resolve(msg("Boat did not answer. Try again.")));
}

export const threadSendFailureTitle = (
  { reason }: BoatThreadSendFailure,
  resolve: M = mSource,
  isMove = false,
) =>
  reason === "no-answer"
    ? resolve(msg("Cloud stopped answering"))
    : isMove
      ? resolve(msg("Thread not moved"))
      : resolve(msg("Message not sent"));

export const needsGitHubAccess = (failure: BoatThreadSendFailure) =>
  failure.reason === "project-failed" && failure.githubAccess === true;

export function matchesSendRepository(project: EnvironmentProject, url: string) {
  return isCheckoutOf(
    project.repositoryIdentity,
    url.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, ""),
  );
}

export function fileSources(
  { hostId, send }: CloudThreadSend,
  projects: ReadonlyArray<EnvironmentProject>,
  connected: ReadonlySet<EnvironmentId>,
  canUseTerminal: (id: EnvironmentId) => boolean,
) {
  const home = send.projectEnvironmentId ?? hostId;
  let needsPermission = false;
  const sources = projects.filter((project) => {
    const { environmentId, id } = project;
    if (
      project.threadMachine ||
      project.isScratch ||
      project.archivedAt ||
      !connected.has(environmentId) ||
      !send.repositoryUrl ||
      !matchesSendRepository(project, send.repositoryUrl) ||
      (send.original && (environmentId !== home || id !== send.projectId))
    )
      return false;
    if (environmentId === hostId || canUseTerminal(environmentId)) return true;
    needsPermission = true;
    return false;
  });
  return { sources, needsPermission };
}

export function canRetryFromGitHub({ original, transfer, state }: BoatThreadSend) {
  if (original || !transfer?.canUseGitHub || state.phase !== "failed") return false;
  const { failure } = state;
  if (needsGitHubAccess(failure)) return false;
  return (
    (transfer.from !== undefined && transfer.phase !== "arrived") ||
    (failure.reason === "refused" && failure.transferProblem !== undefined)
  );
}

/** Whether only a new move can help, because the files of this one are not on its VM. */
export const lostSnapshot = (failure: BoatThreadSendFailure) =>
  failure.reason === "refused" && failure.transferProblem === "snapshot-lost";

/** What happens to a send until its VM has the thread. `machine` is where its files come from. */
export function threadSendProgressText(
  { transfer, state }: BoatThreadSend,
  machine: string,
  resolve: M = mSource,
): string {
  if (state.phase === "sent") return resolve(msg("Connecting to Cloud"));
  if (transfer && transfer.phase !== "arrived" && (transfer.from || transfer.bytes > 0)) {
    return transfer.bytes === 0
      ? resolve(msg`Preparing files on ${{ machine }}`)
      : resolve(
          msg`Sending files from ${{ machine }} · ${{ bytes: transfer.bytes.toLocaleString() }} bytes`,
        );
  }
  return state.phase === "waiting" ? resolve(msg("Starting Cloud")) : resolve(msg("Sending"));
}

/** Short, because it shares one line with the title and the buttons. */
export function threadSendFailureText(
  failure: BoatThreadSendFailure,
  resolve: M = mSource,
  isMove = false,
): string {
  switch (failure.reason) {
    case "boat":
      switch (failure.problem.reason) {
        case "payment-required":
          return resolve(msg("Boat has no compute left."));
        case "too-many-running":
          return resolve(msg("Too many sandboxes are running in Boat."));
        default:
          return boatProblemText(failure.problem, resolve);
      }
    case "project-not-found":
      return resolve(msg("This project is no longer on the machine that starts it."));
    case "project-not-on-github":
      return resolve(msg("Cloud needs an update."));
    case "template-missing":
      return resolve(msg("Cloud is not set up."));
    case "template-outdated":
      return resolve(msg("Cloud needs an update."));
    case "vm-failed":
      return resolve(msg("The cloud machine did not start."));
    case "timed-out":
      return resolve(msg("The cloud machine did not answer in time."));
    case "model-unavailable":
      return resolve(msg`${{ model: failure.model }} is not available in Cloud`);
    case "agent-unavailable":
      return resolve(
        msg`${{ agent: failure.agent }} cannot run in Cloud. Check its sign-in in Boat.`,
      );
    case "no-answer":
      return isMove
        ? resolve(msg("It may have the thread. Another try does not move it twice."))
        : resolve(msg("It may have the message. Another try does not send it twice."));
    case "unknown":
      return resolve(msg("Update T3 Code to see why."));
    case "project-failed":
      return failure.githubAccess
        ? resolve(msg("Boat can’t read this GitHub repository. Give Boat access, then try again."))
        : failure.message;
    case "refused":
      switch (failure.transferProblem) {
        case undefined:
          return failure.message;
        case "update-vm":
          return resolve(msg("Update the cloud template to move this thread with its files."));
        case "home":
        case "root":
          return resolve(
            msg("You can’t send a disk root, your home folder or a folder that contains it."),
          );
        case "snapshot-lost":
          return resolve(msg("The files for this move did not reach Cloud."));
        case "disconnected":
          return resolve(msg("Reconnect the project machine."));
        case "permission":
          return resolve(msg("Connect with permission to use terminals."));
        case "git-missing":
        case "git-too-old":
          return resolve(msg("Install Git 2.31 or newer on the project machine."));
        case "unavailable":
          return resolve(msg("Terminal transfer is unavailable. Update T3 Code or use GitHub."));
        case "path-too-long":
          return resolve(msg("Shorten the Windows project path to 240 characters or fewer."));
        case "too-large": {
          if (failure.bytes === undefined || failure.maxBytes === undefined)
            return resolve(msg("The files are too large for the cloud machine."));
          return resolve(
            msg`The files need ${{ bytes: failure.bytes.toLocaleString() }} bytes. The limit is ${{ limit: failure.maxBytes.toLocaleString() }} bytes.`,
          );
        }
        case "conflicts":
          return resolve(
            msg(
              "Your checkout has unresolved conflicts or an unfinished merge. Finish that, then send again.",
            ),
          );
        case "unreadable":
          return resolve(msg("Git cannot read a file. Check file permissions."));
        case "invalid-name":
          return resolve(msg("Git cannot transfer a file name. Rename the file and try again."));
        case "changing":
          return resolve(
            msg("Files kept changing during the transfer. Pause writes and try again."),
          );
        case "missing-object":
        case "partial-clone":
          return resolve(msg("Git needs missing objects. Use a full clone."));
        case "no-space":
          return resolve(msg("Free up disk space on the project machine."));
        case "base":
        case "no-commit":
          return resolve(msg("Check out the branch and commit your work."));
        case "network":
        case "timeout":
          return resolve(msg("The transfer stopped. Check the network connection."));
        default:
          return resolve(
            msg("Git could not transfer the files. Check the repository or use GitHub."),
          );
      }
  }
}

const isSendError = Schema.is(BoatThreadSendError);

export async function retryCloudSend(input: {
  readonly send: BoatThreadSend;
  readonly github: boolean;
  readonly filesFrom?: BoatRetrySendInput["filesFrom"];
  readonly newVm: EnvironmentId | undefined;
  readonly retry: (args: BoatRetrySendInput) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly moved: (vm: EnvironmentId) => Promise<BoatThreadSend | null>;
  readonly startFiles: () => void | Promise<void>;
}) {
  const {
    send: { environmentId, threadId, transfer, original },
    github,
    filesFrom,
    newVm,
  } = input;
  const retry = (newEnvironmentId?: EnvironmentId) =>
    input.retry({
      threadId,
      environmentId,
      ...(newEnvironmentId && { newEnvironmentId }),
      ...(filesFrom && { filesFrom }),
      ...(transfer && { previousTryId: transfer.tryId }),
      ...(github && transfer && { githubInsteadOf: transfer.tryId }),
    });
  const result = await retry(newVm);
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    const reason = isSendError(error) ? error.failure.reason : null;
    if (reason === "sent") return null;
    // A move whose files were on their way has to stay on its VM.
    const staysOnVm = reason === "may-be-sent" || (reason === "invalid-workspace" && original);
    if (!filesFrom && staysOnVm && newVm) {
      const again = await retry();
      if (again._tag === "Failure") return again;
    } else {
      if (reason !== "not-found" || !newVm) return result;
      const moved = await input.moved(newVm);
      if (!moved) return result;
      // Two windows can choose different checkouts but compute the same replacement VM id.
      if (
        moved.source !== (filesFrom ? "files" : input.send.source) ||
        moved.projectId !== (filesFrom?.projectId ?? input.send.projectId) ||
        moved.transfer?.from !== (filesFrom ? filesFrom.project?.environmentId : transfer?.from)
      )
        return null;
    }
  }
  if (!github && (filesFrom ? filesFrom.project?.environmentId : transfer?.from))
    await input.startFiles();
  return null;
}
