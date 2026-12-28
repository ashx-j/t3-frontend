import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as BoatApi from "./BoatApi.ts";
import { ThreadVmNewWork } from "./ThreadVmNewWork.ts";
import * as ThreadVmSleep from "./ThreadVmSleep.ts";
import type { ThreadVmWork } from "./threadVmWork.ts";

const MINUTE = 60_000;
const LIMITS = {
  idle: 10 * MINUTE,
  waiting: 60 * MINUTE,
  silent: 24 * 60 * MINUTE,
  autoStop: 60 * MINUTE,
};
const IDLE: ThreadVmWork = { state: "idle", waitsFor: [], nextTimerAt: null, outputAt: null };
const WORKING: ThreadVmWork = { ...IDLE, state: "working" };
const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

const layerTest = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "thread-vm-sleep-" }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const refusal = (operation: "getSandbox" | "stopSandbox" | "updateSandbox") =>
  new BoatApi.BoatUnavailableError({ operation, status: 503, code: null, retryAfterSeconds: null });

/** A VM on a fake Boat, whose stop is over within the first look at it unless `onStop` says so. */
const makeVm = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const newWork = Latch.makeUnsafe(true);
  const clock = yield* Clock.Clock;
  const asleep = Latch.makeUnsafe(false);
  let sleepers = 0;
  let wallClockShift = 0;
  const vm = {
    work: IDLE,
    isUserActive: false,
    limits: LIMITS,
    bootId: "boot-1",
    labels: { "t3.role": "thread" } as Readonly<Record<string, string>>,
    stop: null as BoatApi.BoatSandbox["stop"],
    /** When Boat stops it by itself. */
    archiveAfter: 0,
    isBoatAway: false,
    onSync: () => {},
    onExtend: (): Effect.Effect<void, BoatApi.BoatApiError> => Effect.void,
    onStop: (): Effect.Effect<void, BoatApi.BoatApiError> =>
      Effect.sync(() => {
        vm.stop = { id: `stop-${vm.log.length}`, status: "superseded" };
      }),
    /** What the VM did, with the minute in which it did it. */
    log: [] as Array<string>,
    /** What happened to the copy of the thread, and whether new work was held meanwhile. */
    copies: [] as Array<string>,
    newWork,
    moveWallClock: (duration: Duration.Input) => {
      wallClockShift += Duration.toMillis(duration);
    },
    /** Boat froze it, and a resume made it run again. */
    wakeAfter: (duration: Duration.Input) => {
      vm.moveWallClock(duration);
      vm.archiveAfter = clock.currentTimeMillisUnsafe() + wallClockShift + LIMITS.autoStop;
    },
  };
  const note = (text: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      vm.log.push(`${Math.floor(now / MINUTE)} ${text}`);
    });
  let isLastCopy = false;
  const noteCopy = (what: "write" | "went on") =>
    Effect.sync(() => {
      if (what === "went on" && !isLastCopy) return;
      isLastCopy = what === "write";
      vm.copies.push(`${what}, ${newWork.isOpen() ? "open" : "held"}`);
    });
  const sandbox = (id: string): BoatApi.BoatSandbox => ({
    id,
    name: null,
    state: "idle",
    labels: vm.labels,
    url: null,
    subdomain: null,
    archiveAfter: DateTime.formatIso(DateTime.makeUnsafe(vm.archiveAfter)),
    stoppedAt: null,
    snapshotCompletedAt: null,
    dataExpiredAt: null,
    error: null,
    stop: vm.stop,
    access: null,
    environment: null,
    variables: null,
  });
  const boat: Parameters<typeof ThreadVmSleep.sleepWhenDone>[0]["boat"] = {
    getSandbox: (id) =>
      Effect.suspend(() =>
        vm.isBoatAway ? Effect.fail(refusal("getSandbox")) : Effect.succeed(sandbox(id)),
      ),
    updateSandbox: ({ labels, ttlSeconds }) => {
      if (labels === undefined) {
        return note(`extend ${ttlSeconds}`).pipe(
          Effect.andThen(vm.onExtend()),
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((now) => {
            vm.archiveAfter = Math.max(vm.archiveAfter, now + (ttlSeconds ?? 0) * 1000);
          }),
        );
      }
      vm.labels = labels;
      return note("labels");
    },
    stopSandbox: ({ exact }) =>
      note(exact ? "exact stop" : "stop").pipe(Effect.andThen(Effect.suspend(vm.onStop))),
  };
  let server: Fiber.Fiber<never, PlatformError.PlatformError> | undefined;
  const start = Effect.forkChild(
    Effect.suspend(() =>
      ThreadVmSleep.sleepWhenDone({
        boat,
        sandboxId: "bx_vm",
        limits: vm.limits,
        readWork: Effect.sync(() => vm.work),
        isUserActive: Effect.sync(() => vm.isUserActive),
        copy: {
          write: noteCopy("write"),
          check: Effect.void,
          wentOn: noteCopy("went on"),
        },
      }),
    ).pipe(
      Effect.provideService(ThreadVmNewWork, newWork),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ command }) =>
          note(command).pipe(
            Effect.andThen(Effect.sync(() => vm.onSync())),
            Effect.as({
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
          ),
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...files,
        readFileString: (file, encoding) =>
          file === BOOT_ID_FILE
            ? Effect.sync(() => vm.bootId)
            : files.readFileString(file, encoding),
      }),
      // A frozen process sleeps on, and the wall clock is ahead once it runs again.
      Effect.provideService(Clock.Clock, {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + wallClockShift,
        currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + wallClockShift),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) =>
          Effect.suspend(() => {
            sleepers += 1;
            asleep.openUnsafe();
            return clock.sleep(duration);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                sleepers -= 1;
                if (sleepers === 0) asleep.closeUnsafe();
              }),
            ),
          ),
      }),
    ),
  ).pipe(
    Effect.map((fiber) => {
      server = fiber;
    }),
  );
  const restart = Effect.suspend(() =>
    server === undefined ? Effect.void : Fiber.interrupt(server),
  ).pipe(Effect.andThen(start));
  const stops = () => vm.log.filter((line) => line.endsWith("exact stop"));
  const untilAsleep = Effect.suspend(() =>
    server === undefined
      ? Effect.die("The VM has not started")
      : Effect.raceFirst(asleep.await, Fiber.join(server)),
  );
  // The clock moves only while the VM sleeps, so the files it writes keep up.
  const pass = Effect.fnUntraced(function* (minutes: number) {
    for (let step = 0; step < minutes * 2; step++) {
      yield* untilAsleep;
      yield* TestClock.adjust("30 seconds");
    }
    yield* untilAsleep;
  });
  return Object.assign(vm, { start, restart, stops, pass });
});

describe("a thread VM's sleep", () => {
  it.effect("keeps Boat's auto-stop ahead while it works, and stops after a long silence", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      vm.limits = { ...LIMITS, silent: 90 * MINUTE };
      vm.work = WORKING;
      yield* vm.start;
      yield* vm.pass(12);
      vm.onExtend = () => Effect.fail(refusal("updateSandbox"));
      yield* vm.pass(20);
      assert.deepEqual(vm.log, [
        "0 extend 3600",
        "10 extend 3600",
        "20 extend 3600",
        "25 extend 3600",
        "30 extend 3600",
      ]);
      vm.work = { ...WORKING, outputAt: 30 * MINUTE };
      yield* vm.pass(87);
      assert.deepEqual(vm.stops(), []);
      yield* vm.pass(2);
      assert.deepEqual(vm.stops(), ["120 exact stop"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("saves its labels and its disk and stops, 10 minutes after the last work or user", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      vm.work = WORKING;
      yield* vm.start;
      yield* vm.pass(5);
      vm.work = IDLE;
      vm.isUserActive = true;
      yield* vm.pass(5);
      vm.isUserActive = false;
      yield* vm.pass(9);
      assert.deepEqual(vm.stops(), []);
      vm.work = { ...IDLE, state: "waiting", waitsFor: ["question"], nextTimerAt: 90 * MINUTE };
      yield* vm.pass(50);
      assert.deepEqual(vm.stops(), []);
      yield* vm.pass(2);
      assert.deepEqual(vm.log.slice(-4), [
        "70 labels",
        "70 sync",
        "70 exact stop",
        "71 extend 3600",
      ]);
      assert.deepEqual(vm.labels, {
        "t3.role": "thread",
        "t3.waiting-for": "question",
        "t3.wake-at": "1970-01-01T01:30:00.000Z",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("holds new commands while it stops, and stays up for work that came before", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      yield* vm.start;
      const held: Array<boolean> = [];
      vm.onSync = () => {
        held.push(!vm.newWork.isOpen());
        vm.work = WORKING;
      };
      yield* vm.pass(12);
      assert.deepEqual([held, vm.newWork.isOpen(), vm.stops()], [[true], true, []]);
      assert.deepEqual(vm.copies, ["write, held", "went on, held"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("tries a failed stop again after a growing wait, and leaves the auto-stop alone", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      // An answer about the stop before this one says nothing about this one.
      vm.stop = { id: "stop-before", status: "superseded" };
      vm.onStop = () => Effect.fail(refusal("stopSandbox"));
      yield* vm.start;
      yield* vm.pass(60);
      const minutes = vm.stops().map((line) => Number.parseInt(line, 10));
      assert.equal(minutes[0], 10);
      const waits = minutes.slice(1).map((minute, index) => minute - (minutes[index] ?? 0));
      assert.deepEqual(waits, [1, 2, 4, 8, 15, 15]);
      assert.deepEqual(
        vm.log.filter((line) => line.includes("extend")),
        ["0 extend 3600"],
      );
      assert.isTrue(vm.newWork.isOpen());
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("holds new commands for as long as Boat still stops the VM", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      vm.onStop = () =>
        Effect.sync(() => {
          vm.stop = { id: "stop-1", status: "pending" };
        });
      yield* vm.start;
      yield* vm.pass(13);
      assert.isFalse(vm.newWork.isOpen());
      // Boat froze the VM for a save that then failed, so nobody woke it.
      vm.moveWallClock("1 minute");
      vm.stop = { id: "stop-1", status: "failed" };
      yield* vm.pass(1);
      assert.isTrue(vm.newWork.isOpen());
      yield* vm.pass(2);
      assert.equal(vm.stops().length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("goes on after a defect and after the wall clock was set back", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      vm.work = WORKING;
      vm.onExtend = () => Effect.die("broken");
      vm.moveWallClock("2 hours");
      yield* vm.start;
      yield* vm.pass(1);
      vm.onExtend = () => Effect.void;
      vm.moveWallClock("-1 hour");
      vm.log.length = 0;
      yield* vm.pass(12);
      assert.equal(vm.log.filter((line) => line.includes("extend")).length, 2);
      vm.work = IDLE;
      yield* vm.pass(11);
      assert.equal(vm.stops().length, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("gives a user 10 minutes after a wake", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      yield* vm.start;
      yield* vm.pass(12);
      assert.deepEqual(vm.stops(), ["10 exact stop"]);
      assert.isTrue(vm.newWork.isOpen());
      yield* vm.pass(7);
      assert.equal(vm.stops().length, 1);
      // Boat's auto-stop froze it, and a user woke it 8 hours later.
      vm.wakeAfter("8 hours");
      yield* vm.pass(9);
      assert.equal(vm.stops().length, 1);
      yield* vm.pass(2);
      assert.equal(vm.stops().length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts a jump of the clock as a wake only when Boat has moved the auto-stop", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      yield* vm.start;
      // The machine was busy and T3 hung, and then its first question got no answer.
      for (const minutes of [4, 4]) {
        yield* vm.pass(minutes);
        vm.moveWallClock("30 seconds");
        vm.isBoatAway = true;
        yield* vm.pass(1);
        vm.isBoatAway = false;
      }
      assert.deepEqual(vm.stops(), []);
      yield* vm.pass(1);
      assert.equal(vm.stops().length, 1);

      yield* vm.pass(8);
      vm.wakeAfter("1 minute");
      yield* vm.pass(9);
      assert.equal(vm.stops().length, 1);
      yield* vm.pass(2);
      assert.equal(vm.stops().length, 2);

      yield* vm.pass(8);
      vm.wakeAfter("1 minute");
      vm.isBoatAway = true;
      yield* vm.pass(3);
      vm.isBoatAway = false;
      yield* vm.pass(8);
      assert.equal(vm.stops().length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stays up for a near timer, and until what it starts can run", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      vm.work = { ...IDLE, waitsFor: ["timer"], nextTimerAt: 16 * MINUTE };
      yield* vm.start;
      yield* vm.pass(11);
      assert.deepEqual(vm.stops(), ["10 exact stop"]);
      assert.equal(vm.labels["t3.wake-at"], "1970-01-01T00:16:00.000Z");

      vm.work = { ...IDLE, waitsFor: ["usage-limit"], nextTimerAt: 24 * MINUTE };
      yield* vm.pass(13);
      assert.equal(vm.stops().length, 1);
      // The limit is over, and its thread starts a few seconds later.
      vm.work = IDLE;
      yield* vm.pass(0.5);
      assert.equal(vm.stops().length, 1);
      yield* vm.pass(2);
      assert.deepEqual(vm.stops().slice(1), ["25 exact stop"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts on over a restart of the server, and from the start after a boot", () =>
    Effect.gen(function* () {
      const vm = yield* makeVm;
      yield* vm.start;
      yield* vm.pass(6);
      yield* vm.restart;
      yield* vm.pass(3);
      vm.bootId = "boot-2";
      yield* vm.restart;
      yield* vm.pass(9);
      assert.deepEqual(vm.stops(), []);
      yield* vm.pass(2);
      assert.deepEqual(vm.stops(), ["19 exact stop"]);
    }).pipe(Effect.provide(layerTest)),
  );
});

it("keeps every label of others within Boat's limits", () => {
  const others = Object.fromEntries(
    Array.from({ length: 19 }, (_, index) => [`other-${index}`, "x"]),
  );
  const waitsFor = ["question", `pull-request:${"x".repeat(250)}`, "timer"];
  assert.deepEqual(
    ThreadVmSleep.withSleepLabels(
      { ...others, "t3.waiting-for": "old" },
      { waitsFor, nextTimerAt: 0 },
    ),
    { ...others, "t3.wake-at": "1970-01-01T00:00:00.000Z" },
  );
  assert.deepEqual(
    ThreadVmSleep.withSleepLabels({ "t3.wake-at": "old" }, { waitsFor, nextTimerAt: null }),
    { "t3.waiting-for": "question,timer" },
  );
});

it.effect("adds to a pre-stop file that is there, once", () =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* files.makeTempDirectoryScoped();
    const file = path.join(home, ".boat", "pre-stop");
    const write = ThreadVmSleep.writePreStop().pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    const line = "# T3 Code: write files to the disk before Boat saves it\nsync\n";
    yield* write;
    assert.equal(yield* files.readFileString(file), `#!/bin/sh\n${line}`);
    assert.equal((yield* files.stat(file)).mode & 0o111, 0o111);

    yield* files.writeFileString(file, "#!/usr/bin/env bash\npg_ctl stop\nexit 0\n");
    yield* write;
    yield* write;
    assert.equal(
      yield* files.readFileString(file),
      `#!/usr/bin/env bash\n${line}pg_ctl stop\nexit 0\n`,
    );

    yield* files.writeFileString(file, "#!/usr/bin/env python3\nprint(1)\n");
    yield* write;
    assert.equal(yield* files.readFileString(file), "#!/usr/bin/env python3\nprint(1)\n");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
