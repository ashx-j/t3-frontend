import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "../rpc/client.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShells } from "./environmentShells.ts";
import * as ThreadShellUpdates from "./threadShellUpdates.ts";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Failures that say nothing about whether the server would accept the change. */
const isTransient = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      (Cause.isFailReason(reason) &&
        (isUnavailable(reason.error) || isRpcClientError(reason.error))),
  );

/**
 * What the user acted on: the thread's work and every triage decision with its time. A rename,
 * tag change or visit is left out, so it does not drop the queued change.
 */
function seenState(thread: OrchestrationV2ThreadShell, withOrder = true) {
  return JSON.stringify([
    thread.latestRunId,
    thread.status,
    thread.itemCount,
    thread.pendingRuntimeRequest?.id ?? null,
    thread.settledOverride,
    ...[
      thread.settledAt,
      thread.unsettledAt,
      thread.snoozedUntil,
      thread.snoozedAt,
      thread.pinnedAt,
    ].map((time) => (time == null ? null : DateTime.toEpochMillis(time))),
    ...(withOrder ? [[thread.pinOrderKey ?? null, thread.activeOrderKey ?? null]] : []),
  ]);
}

export type TriageType = PendingThreadTriage["action"]["type"];

/** What a change takes the place of. A settle replaces everything. */
const replaces: Record<Exclude<TriageType, "settle">, ReadonlyArray<TriageType>> = {
  snooze: ["snooze", "unsnooze"],
  unsnooze: ["snooze", "unsnooze"],
  unsettle: ["settle", "unsettle"],
};

/** Whether `next` can wait where `waiting` does. Otherwise the server has to get both, in order. */
export const replacesTriage = (next: TriageType, waiting: TriageType) =>
  next === "settle" || replaces[next].includes(waiting);

const sameEntries = (a: PendingThreadTriages, b: PendingThreadTriages) =>
  a.length === b.length && a.every((entry, index) => entry.commandId === b[index]!.commandId);

/** `stored` with the entries `current` already holds: storage decodes new objects on every read. */
function reuseEntries(current: PendingThreadTriages, stored: PendingThreadTriages) {
  const held = new Map(current.map((entry) => [entry.commandId, entry]));
  return stored.map((entry) => {
    const same = held.get(entry.commandId);
    return same !== undefined && same.attempted === entry.attempted ? same : entry;
  });
}

export const triageUpdate = (action: PendingThreadTriage["action"]) => {
  switch (action.type) {
    case "settle":
      return ThreadShellUpdates.settle;
    case "snooze":
      return ThreadShellUpdates.snooze(action);
    case "unsettle":
      return ThreadShellUpdates.unsettle({ reason: "user" });
    case "unsnooze":
      return ThreadShellUpdates.unsnooze;
  }
};

/** The queued action as seen before the server took it; the thread itself when it cannot apply. */
const applyQueuedTriage = (
  thread: OrchestrationV2ThreadShell,
  action: PendingThreadTriage["action"],
  queuedAt: DateTime.Utc,
) => triageUpdate(action)(thread, queuedAt, false);

/** Whether the thread is as it was at `knownAt`, for all that the user would sort it by. */
const isUnchangedSince = (thread: OrchestrationV2ThreadShell, knownAt: DateTime.Utc) =>
  thread.activeRunId === null &&
  [
    thread.latestRunCompletedAt,
    thread.settledAt,
    thread.unsettledAt,
    thread.snoozedAt,
    thread.pinnedAt,
  ].every((at) => at == null || DateTime.isLessThanOrEqualTo(at, knownAt));

/** Whether a change was made against the thread as it is, so that nothing newer speaks against it. */
const isCurrent = (thread: OrchestrationV2ThreadShell, { knownAt, seen }: PendingThreadTriage) =>
  // A change stored before order keys were compared has none, so it matches without them.
  knownAt === undefined
    ? seenState(thread) === seen || seenState(thread, false) === seen
    : isUnchangedSince(thread, knownAt);

/** A thread as the user sees it while its machine is away, which another machine can have told. */
export interface AwayThread {
  readonly thread: OrchestrationV2ThreadShell;
  readonly knownAt: DateTime.Utc;
}

/** Whether every change of where the thread is listed can wait on the device. */
export const canQueueTriages = ({ thread }: AwayThread) =>
  applyQueuedTriage(thread, { type: "settle" }, thread.updatedAt) !== thread;

/** The snapshot with the environment's queued changes; the snapshot itself when there are none. */
export function applyQueuedTriages(
  snapshot: OrchestrationV2ShellSnapshot,
  entries: PendingThreadTriages,
): OrchestrationV2ShellSnapshot {
  if (entries.length === 0) return snapshot;
  const byThread = new Map(entries.map((entry) => [entry.threadId, entry]));
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) => {
      const entry = byThread.get(thread.id);
      if (entry === undefined) return thread;
      if (entry.knownAt !== undefined && !isUnchangedSince(thread, entry.knownAt)) return thread;
      return ThreadShellUpdates.applyOnce(entry, thread, (row) =>
        applyQueuedTriage(row, entry.action, entry.queuedAt),
      );
    }),
  };
}

export const CANCELLED_ON_DEVICE = { sequence: 0, cancelledOnDevice: true } as const;

/**
 * Settle and snooze for an environment that is not connected: the change is stored on the
 * device, shown at once, and sent when the environment's shell is synchronized again.
 */
export const makeThreadTriageOutbox = Effect.fn("ThreadTriageOutbox.make")(function* <
  SendError,
  ReadError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  /** Runs the stored-entry recheck and send inside the thread's command lane so undo cannot race. */
  readonly runInLane: <A, E, R>(
    thread: ScopedThreadRef,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Sends the action under its command id, which the server answers only once. */
  readonly send: (entry: PendingThreadTriage) => Effect.Effect<unknown, SendError>;
  /** The host's rows for the thread's family, for a thread the shell left out as older settled. */
  readonly readFamily: (
    thread: ScopedThreadRef,
  ) => Effect.Effect<OrchestrationV2ThreadFamily, ReadError>;
}) {
  const store = yield* ThreadTriageOutboxStore;
  const random = yield* SecureRandom.SecureRandom;
  const entries = yield* SubscriptionRef.make<PendingThreadTriages>([]);
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = yield* Semaphore.make(1);
  const update = (change: (stored: PendingThreadTriages) => PendingThreadTriages) =>
    store.update(change).pipe(
      Effect.tap((stored) =>
        SubscriptionRef.update(entries, (current) =>
          sameEntries(current, stored) ? current : reuseEntries(current, stored),
        ),
      ),
      order.withPermit,
    );
  const read = update((stored) => stored);
  const shellState = (environmentId: EnvironmentId) =>
    input.shells
      .changes(environmentId)
      .pipe(Stream.runHead, Effect.map(Option.getOrElse(() => EMPTY_SHELL_STATE)));
  const pendingFor = (thread: ScopedThreadRef) =>
    SubscriptionRef.get(entries).pipe(
      Effect.map((current) =>
        current.find(
          (entry) =>
            entry.environmentId === thread.environmentId && entry.threadId === thread.threadId,
        ),
      ),
    );
  /** Sends the change that `next` cannot take the place of. A failure shows when `next` goes too. */
  const sendBlocking = Effect.fnUntraced(function* (
    thread: ScopedThreadRef,
    next: TriageType,
    away: AwayThread | undefined,
  ) {
    const waiting = yield* pendingFor(thread);
    if (waiting === undefined) return undefined;
    const { snapshot } = yield* shellState(thread.environmentId);
    const row = Option.getOrNull(snapshot)?.threads.find(({ id }) => id === thread.threadId);
    const isOutdated = [row, away?.thread].some(
      (known) => known !== undefined && !isCurrent(known, waiting),
    );
    if (!isOutdated && !replacesTriage(next, waiting.action.type)) {
      yield* Effect.ignore(input.send(waiting));
    }
    return waiting.commandId;
  });
  /** Never fails: a change that stays stored is judged again on the next synchronized shell. */
  const forget = (commandId: CommandId | undefined) =>
    commandId === undefined
      ? Effect.void
      : update((stored) =>
          stored.some((entry) => entry.commandId === commandId)
            ? stored.filter((entry) => entry.commandId !== commandId)
            : stored,
        ).pipe(Effect.ignore);

  // What the current live replay read first; a change stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  // The live shell is the server's state: it wins over a change made against an older one.
  // Returns true when the shell moved past a read of the host, so the replay runs again.
  // Untraced: it runs on every shell status of every environment, mostly to read an empty store,
  // and a traced call captures a stack each time.
  const replayOnce = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const pending = yield* read;
    replayed.set(environmentId, new Set(pending.map((entry) => entry.commandId)));
    for (const entry of pending) {
      if (entry.environmentId !== environmentId) continue;
      const find = (rows: OrchestrationV2ThreadFamily | null | undefined) =>
        rows?.threads.find((candidate) => candidate.id === entry.threadId);
      const shell = () =>
        shellState(environmentId).pipe(Effect.map((state) => Option.getOrNull(state.snapshot)));
      const before = yield* shell();
      const family =
        find(before) === undefined && before?.olderSettled !== undefined
          ? yield* Effect.exit(input.readFamily({ environmentId, threadId: entry.threadId }))
          : undefined;
      if (family?._tag === "Failure") continue;
      const outcome = yield* input.runInLane(
        { environmentId, threadId: entry.threadId },
        Effect.gen(function* () {
          // Read again inside the lane: undo or another tab may have cancelled or replaced it.
          const stored = yield* read;
          if (!stored.some((current) => current.commandId === entry.commandId)) {
            return "skip" as const;
          }
          const current = yield* shell();
          // A shell past the host's read may have changed or removed the row: replay with a new read.
          if (family && (current?.snapshotSequence ?? 0) > family.value.snapshotSequence) {
            return "restart" as const;
          }
          // The shell may have trimmed the row while storage was read; the host may still have it.
          if (!family && find(current) === undefined && current?.olderSettled !== undefined) {
            return "restart" as const;
          }
          const thread = find(family?.value ?? current);
          if (
            thread !== undefined &&
            isCurrent(thread, entry) &&
            applyQueuedTriage(thread, entry.action, yield* DateTime.now) !== thread
          ) {
            let present = false;
            yield* update((currentStored) => {
              const target = currentStored.find(
                (candidate) => candidate.commandId === entry.commandId,
              );
              if (target === undefined) return currentStored;
              present = true;
              return target.attempted === true
                ? currentStored
                : currentStored.map((candidate) =>
                    candidate.commandId === entry.commandId
                      ? { ...candidate, attempted: true }
                      : candidate,
                  );
            });
            if (!present) return "skip" as const;
            const sent = yield* Effect.exit(input.send(entry));
            if (Exit.isFailure(sent) && isTransient(sent.cause)) return "skip" as const;
          }
          yield* forget(entry.commandId);
          return "done" as const;
        }),
      );
      if (outcome === "restart") return true;
    }
    return false;
  });
  const replay = (environmentId: EnvironmentId) =>
    replayOnce(environmentId).pipe(Effect.repeat({ while: (again) => again }), Effect.asVoid);
  const logFailure = <E>(sync: Effect.Effect<void, E>) =>
    Stream.fromEffect(
      sync.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Queued thread changes could not sync", cause),
        ),
      ),
    );
  // Bumped to restart an environment's live replay.
  const replayRestarts = new Map<EnvironmentId, SubscriptionRef.SubscriptionRef<number>>();
  // Restarted on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
  const syncs = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (environmentId: EnvironmentId) {
      const restarts = yield* SubscriptionRef.make(0);
      replayRestarts.set(environmentId, restarts);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          replayRestarts.delete(environmentId);
          replayed.delete(environmentId);
        }),
      );
      return yield* input.shells.changes(environmentId).pipe(
        Stream.map((state) => state.status),
        Stream.changesWith((a, b) => a === b),
        Stream.switchMap((status) =>
          status === "live"
            ? SubscriptionRef.changes(restarts).pipe(
                Stream.switchMap(() => logFailure(replay(environmentId))),
              )
            : logFailure(
                Effect.suspend(() => {
                  replayed.delete(environmentId);
                  return Effect.asVoid(read);
                }),
              ),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
    }),
  });
  // Another tab's change arrives only through storage; the next shell status would be too late.
  yield* Stream.runForEach(store.changes, () =>
    read.pipe(
      Effect.flatMap((stored) =>
        Effect.forEach(
          new Set(
            stored
              .filter((entry) => replayed.get(entry.environmentId)?.has(entry.commandId) === false)
              .map((entry) => entry.environmentId),
          ),
          (environmentId) => {
            const restarts = replayRestarts.get(environmentId);
            return restarts === undefined
              ? Effect.void
              : SubscriptionRef.update(restarts, (count) => count + 1);
          },
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  ).pipe(Effect.forkScoped);

  const queue = Effect.fn("ThreadTriageOutbox.queue")(function* (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    queuedAt: DateTime.Utc,
    knownAt: DateTime.Utc | undefined,
  ) {
    const commandId = CommandId.make(yield* random.uuidV4());
    const stored = yield* update((current) => {
      const sameThread = (entry: PendingThreadTriage) =>
        entry.environmentId === environmentId && entry.threadId === thread.id;
      const prior = current.find(sameThread)?.action.type;
      // One change per thread. A snooze cannot replace a settle, which online it keeps.
      return prior !== undefined && !replacesTriage(action.type, prior)
        ? current
        : [
            ...current.filter((entry) => !sameThread(entry)),
            {
              environmentId,
              threadId: thread.id,
              commandId,
              action,
              queuedAt,
              seen: seenState(thread),
              ...(knownAt === undefined ? {} : { knownAt }),
              attempted: current.some(
                (entry) =>
                  sameThread(entry) &&
                  entry.action.type === action.type &&
                  entry.attempted !== false,
              ),
            },
          ];
    });
    return stored.some((entry) => entry.commandId === commandId) ? commandId : undefined;
  });

  /** The sequence to answer with once the change waits on the device, or undefined if it cannot. */
  const keepOnDevice = Effect.fn("ThreadTriageOutbox.keepOnDevice")(function* (
    environmentId: EnvironmentId,
    row: OrchestrationV2ThreadShell,
    action: PendingThreadTriage["action"],
    knownAt?: DateTime.Utc,
  ) {
    const queuedAt = yield* DateTime.now;
    if (applyQueuedTriage(row, action, queuedAt) === row) return undefined;
    const queued = yield* Effect.exit(queue(environmentId, row, action, queuedAt, knownAt));
    if (Exit.isFailure(queued) || queued.value === undefined) return undefined;
    // If the shell turned live before this local write landed, wake its replay now.
    const restarts = replayRestarts.get(environmentId);
    if (restarts !== undefined && replayed.get(environmentId)?.has(queued.value) !== true) {
      yield* SubscriptionRef.update(restarts, (count) => count + 1);
    }
    const { snapshot } = yield* shellState(environmentId);
    return { sequence: Option.getOrNull(snapshot)?.snapshotSequence ?? 0 };
  });

  /**
   * Sends `send`, or queues the action on the device when its environment is not connected. With
   * `away` it queues at once, because a send could wake the machine.
   */
  const queueWhenOffline = Effect.fn("ThreadTriageOutbox.queueWhenOffline")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    action: PendingThreadTriage["action"],
    send: Effect.Effect<A, E, R>,
    away?: AwayThread,
  ) {
    if (away !== undefined) {
      const kept = yield* keepOnDevice(thread.environmentId, away.thread, action, away.knownAt);
      if (kept !== undefined) return kept;
    }
    // Read before sending: the change is judged against what the user saw when acting.
    const snapshot = Option.getOrNull((yield* shellState(thread.environmentId)).snapshot);
    const row = snapshot?.threads.find((candidate) => candidate.id === thread.threadId);
    const priorCommandId = yield* sendBlocking(thread, action.type, away);
    return yield* send.pipe(
      // The server now has a newer decision than the action queued before this send.
      Effect.tap(() => forget(priorCommandId)),
      Effect.catchIf(
        (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
        (unavailable) =>
          Effect.gen(function* () {
            const kept =
              row === undefined
                ? undefined
                : yield* keepOnDevice(thread.environmentId, row, action);
            return kept ?? (yield* unavailable);
          }),
      ),
    );
  });

  /**
   * Removes matching queued changes from storage first so replay skips them; offline, a change
   * never attempted on the wire returns `cancelledOnDevice`. Once attempted or while live, the
   * server is asked too (after any send already in the thread's lane). With `away`, undoing what
   * the server already has waits on the device as well.
   */
  const cancelQueued = Effect.fn("ThreadTriageOutbox.cancelQueued")(function* <
    A extends { readonly sequence: number },
    E,
    R,
  >(
    thread: ScopedThreadRef,
    cancels: "settle" | "snooze",
    send: Effect.Effect<A, E, R>,
    away?: AwayThread,
  ) {
    const live = (yield* shellState(thread.environmentId)).status === "live";
    const isTarget = (entry: PendingThreadTriage) =>
      entry.environmentId === thread.environmentId &&
      entry.threadId === thread.threadId &&
      entry.action.type === cancels;
    let removed = false;
    let attempted = false;
    yield* update((stored) => {
      const matching = stored.filter(isTarget);
      if (matching.length === 0) return stored;
      removed = true;
      attempted = matching.some((entry) => entry.attempted !== false);
      return stored.filter((entry) => !isTarget(entry));
    });
    const cancelledOnDevice = removed && !attempted;
    const isApplied =
      cancels === "settle"
        ? away?.thread.settledOverride === "settled"
        : away?.thread.snoozedUntil != null;
    const undo = cancels === "settle" ? "unsettle" : "unsnooze";
    if (away !== undefined && isApplied && !attempted) {
      const kept = yield* keepOnDevice(
        thread.environmentId,
        away.thread,
        { type: undo },
        away.knownAt,
      );
      if (kept !== undefined) return kept;
    }
    if (cancelledOnDevice && !live) return CANCELLED_ON_DEVICE;
    const priorCommandId = yield* sendBlocking(thread, undo, away);
    return yield* send.pipe(
      Effect.tap(() => forget(priorCommandId)),
      // Only a never-sent entry can be treated as cancelled when the send cannot reach the server.
      Effect.catchIf(
        (error): error is E & EnvironmentRpcUnavailableError => isUnavailable(error),
        (unavailable) =>
          cancelledOnDevice ? Effect.succeed(CANCELLED_ON_DEVICE) : Effect.fail(unavailable),
      ),
    );
  });

  /** The environment's queued changes, then each change; they are sent while its shell is live. */
  const queued = (environmentId: EnvironmentId) =>
    Stream.unwrap(
      Effect.as(
        RcMap.get(syncs, environmentId),
        SubscriptionRef.changes(entries).pipe(
          Stream.map((current) => current.filter((entry) => entry.environmentId === environmentId)),
          Stream.changesWith(sameEntries),
        ),
      ),
    );

  return { queueWhenOffline, cancelQueued, queued };
});

/** Thread ids with a change queued on the device. */
export const queuedThreadIds = (entries: PendingThreadTriages): ReadonlySet<ThreadId> =>
  new Set(entries.map((entry) => entry.threadId));
