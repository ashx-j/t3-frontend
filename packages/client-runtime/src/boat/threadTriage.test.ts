import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { PendingThreadTriages } from "../platform/threadTriageOutboxStore.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "../state/environmentShells.ts";
import { v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import {
  applyQueuedTriages,
  makeThreadTriageOutbox,
  replacesTriage,
  type TriageType,
} from "../state/threadTriageOutbox.ts";
import { withThreadCopy } from "./threadCopies.ts";

const environmentId = EnvironmentId.make("cloud-thread");
const threadId = ThreadId.make("thread");
const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}:00.000Z`);

const copy: BoatThreadCopy = {
  environmentId,
  threadId,
  copyId: "copy-1",
  title: "Fix the build",
  projectId: ProjectId.make("project"),
  projectTitle: "App",
  repository: "me/app",
  outcome: "completed",
  needsAnswer: false,
  endedAt: "2026-01-01T02:00:00.000Z",
  savedAt: "2026-01-01T02:10:00.000Z",
  settledAt: null,
  snoozedAt: null,
  snoozedUntil: null,
  missing: [],
  freshness: "current",
  unknownBecause: null,
  disk: "kept",
  work: {
    state: "none",
    savedAt: null,
    branch: null,
    commits: 0,
    uncommittedFiles: 0,
    changedFiles: 0,
    additions: 0,
    deletions: 0,
    leftOut: [],
  },
};
const running: OrchestrationV2ThreadShell = {
  ...v2ThreadShell,
  id: threadId,
  status: "running",
  latestRunId: RunId.make("run-1"),
  activeRunId: RunId.make("run-1"),
  latestRunCompletedAt: null,
  updatedAt: at("01:00"),
};
const finished: OrchestrationV2ThreadShell = {
  ...running,
  status: "completed",
  latestRunId: RunId.make("run-2"),
  activeRunId: null,
  itemCount: running.itemCount + 5,
  latestRunCompletedAt: at("02:00"),
  updatedAt: at("02:00"),
};
const away = (row: OrchestrationV2ThreadShell | null, change: Partial<BoatThreadCopy> = {}) => ({
  thread: withThreadCopy(row, { ...copy, ...change }),
  knownAt: at("02:10"),
});
const listOf = (thread: OrchestrationV2ThreadShell) => ({
  schemaVersion: 1 as const,
  snapshotSequence: 5,
  projects: [],
  threads: [thread],
  archivedThreads: [],
});

/** The outbox of a client whose VM sleeps, and what the VM gets once `wakes` has connected it. */
const setUp = Effect.gen(function* () {
  yield* TestClock.setTime(DateTime.toEpochMillis(at("03:00")));
  const shell = yield* SubscriptionRef.make<EnvironmentShellState>(EMPTY_SHELL_STATE);
  const queued = yield* SubscriptionRef.make<PendingThreadTriages>([]);
  const sent: Array<string> = [];
  let ids = 0;
  const outbox = yield* makeThreadTriageOutbox({
    shells: { changes: () => SubscriptionRef.changes(shell) },
    runInLane: (_thread, effect) => effect,
    send: ({ action }) => Effect.sync(() => sent.push(action.type)),
    readFamily: () => Effect.die("unused"),
  }).pipe(
    Effect.provideService(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(++ids)),
    ),
  );
  const loaded = yield* Deferred.make<void>();
  yield* outbox.queued(environmentId).pipe(
    Stream.runForEach((entries) =>
      SubscriptionRef.set(queued, entries).pipe(
        Effect.andThen(Deferred.succeed(loaded, undefined)),
      ),
    ),
    Effect.forkScoped,
  );
  yield* Deferred.await(loaded);
  const untilQueued = (count: number) =>
    SubscriptionRef.changes(queued).pipe(
      Stream.filter(({ length }) => length === count),
      Stream.runHead,
    );
  const thread = { environmentId, threadId };
  const wakes = Effect.die("must not wake the VM");
  return {
    sent,
    settle: (from: ReturnType<typeof away>) =>
      outbox
        .queueWhenOffline(thread, { type: "settle" }, wakes, from)
        .pipe(Effect.andThen(untilQueued(1))),
    unsettle: (from: ReturnType<typeof away>) => outbox.cancelQueued(thread, "settle", wakes, from),
    act: (
      action: TriageType,
      send: Effect.Effect<{ readonly sequence: number }>,
      from: ReturnType<typeof away>,
    ) => {
      switch (action) {
        case "settle":
          return outbox.queueWhenOffline(thread, { type: action }, send, from);
        case "snooze": {
          const snoozedUntil = "2026-01-03T00:00:00.000Z";
          return outbox.queueWhenOffline(thread, { type: action, snoozedUntil }, send, from);
        }
        case "unsettle":
          return outbox.cancelQueued(thread, "settle", send, from);
        case "unsnooze":
          return outbox.cancelQueued(thread, "snooze", send, from);
      }
    },
    untilQueued,
    shows: (row: OrchestrationV2ThreadShell) =>
      SubscriptionRef.get(queued).pipe(
        Effect.map(
          (entries) => applyQueuedTriages(listOf(row), entries).threads[0]?.settledOverride,
        ),
      ),
    connects: (row: OrchestrationV2ThreadShell) =>
      SubscriptionRef.set(shell, {
        ...EMPTY_SHELL_STATE,
        snapshot: Option.some(listOf(row)),
        status: "live",
      }).pipe(Effect.andThen(untilQueued(0))),
  };
});

describe("where the user lists a finished thread while its VM sleeps", () => {
  it.effect.each([
    { client: "never saw the thread", row: null },
    { client: "left while it ran", row: running },
    { client: "left before the last run", row: { ...finished, latestRunCompletedAt: at("01:00") } },
  ])("reaches the VM later when the client $client", ({ row }) =>
    Effect.gen(function* () {
      const { connects, sent, settle, shows } = yield* setUp;
      const seen = away(row);
      yield* settle(seen);
      expect(yield* shows(seen.thread)).toBe("settled");
      yield* connects(finished);
      expect(sent).toEqual(["settle"]);
    }),
  );

  it.effect("does not hide what the thread did since", () =>
    Effect.gen(function* () {
      const { connects, sent, settle, shows } = yield* setUp;
      yield* settle(away(running));
      const later = { endedAt: "2026-01-01T02:30:00.000Z", savedAt: "2026-01-01T02:40:00.000Z" };
      expect(yield* shows(away(running, later).thread)).not.toBe("settled");
      yield* connects({ ...finished, latestRunCompletedAt: at("02:30") });
      expect(sent).toEqual([]);
    }),
  );

  it.effect("can be undone, before and after the VM knew it", () =>
    Effect.gen(function* () {
      const { connects, sent, settle, shows, unsettle, untilQueued } = yield* setUp;
      yield* settle(away(null));
      yield* unsettle(away(null));
      yield* untilQueued(0);

      const settled = away(null, { settledAt: "2026-01-01T02:05:00.000Z" });
      yield* unsettle(settled);
      yield* untilQueued(1);
      expect(yield* shows(settled.thread)).toBe("active");
      yield* connects({ ...finished, settledOverride: "settled", settledAt: at("02:05") });
      expect(sent).toEqual(["unsettle"]);
    }),
  );

  it.effect.each([
    { waits: "settle", next: "snooze" },
    { waits: "settle", next: "unsnooze" },
    { waits: "unsettle", next: "snooze" },
    { waits: "unsettle", next: "unsnooze" },
    { waits: "snooze", next: "unsettle" },
    { waits: "unsnooze", next: "unsettle" },
  ] as const)("gets $waits before $next, which woke it", ({ next, waits }) =>
    Effect.gen(function* () {
      const { act, sent, untilQueued } = yield* setUp;
      const from = away(null, {
        settledAt: "2026-01-01T02:05:00.000Z",
        snoozedUntil: "2026-01-02T00:00:00.000Z",
      });
      yield* act(waits, Effect.die("must not wake the VM"), from);
      yield* untilQueued(1);
      expect(replacesTriage(next, waits)).toBe(false);
      yield* act(
        next,
        Effect.sync(() => ({ sequence: sent.push(next) })),
        from,
      );
      yield* untilQueued(0);
      expect(sent).toEqual([waits, next]);
    }),
  );

  it.effect("does not get a settle from before its last run when a snooze wakes it", () =>
    Effect.gen(function* () {
      const { act, sent, settle, untilQueued } = yield* setUp;
      yield* settle(away(null));
      yield* act(
        "snooze",
        Effect.sync(() => ({ sequence: sent.push("snooze") })),
        away(null, { endedAt: "2026-01-01T02:30:00.000Z", savedAt: "2026-01-01T02:40:00.000Z" }),
      );
      yield* untilQueued(0);
      expect(sent).toEqual(["snooze"]);
    }),
  );
});
