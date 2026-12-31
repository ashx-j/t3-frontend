import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as AttachmentUpload from "../assets/AttachmentUpload.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as BoatApi from "./BoatApi.ts";
import { BOAT_LABEL } from "./boatLabels.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as Transfers from "./threadVmTransfers.ts";
import * as ThreadVmCopy from "./ThreadVmCopy.ts";
import { ThreadVmNewWork } from "./ThreadVmNewWork.ts";
import { readThreadVmWork, type ThreadVmWork } from "./threadVmWork.ts";

/** Each can be set as a variable of the T3 service or of the VM, in seconds. */
const LIMITS = {
  idle: { variable: "T3_BOAT_IDLE_STOP_SECONDS", seconds: 10 * 60 },
  waiting: { variable: "T3_BOAT_WAITING_STOP_SECONDS", seconds: 60 * 60 },
  /** While the VM works and nothing comes out of it. */
  silent: { variable: "T3_BOAT_SILENT_STOP_SECONDS", seconds: 24 * 60 * 60 },
  /** How far ahead the VM keeps Boat's own auto-stop. A trial allows 2 hours at most. */
  autoStop: { variable: "T3_BOAT_AUTO_STOP_SECONDS", seconds: 60 * 60 },
} as const;
type SleepLimits = Readonly<Record<keyof typeof LIMITS, number>>;

const SANDBOX_ID_VARIABLE = "BOAT_ID";
const VARIABLES_RETRY = { schedule: Schedule.exponential("2 seconds"), times: 6 };

const MAX_LABELS = 20;
const MAX_LABEL_BYTES = 256;

const CLOCKS_FILE = "boat-thread-vm-clocks.json";
const MAX_LOOK_INTERVAL_MS = 30_000;
/** A sleep that takes this much longer than asked can mean that Boat froze the VM meanwhile. */
const FROZEN_MS = 20_000;
/** How long Boat gets to say whether that is so. */
const MAX_UNKNOWN_JUMP_MS = 2 * 60_000;
/** A timer due this soon after the last use keeps the VM up. A task of every hour must not. */
const NEAR_TIMER_MS = 15 * 60_000;
/** A usage limit no longer counts as a timer once it ends, and its thread starts seconds later. */
const TIMER_START_MS = 60_000;
/** Boat can take over 6 minutes: 1 for the pre-stop file and 5 in which it retries the save. */
const MAX_STOP_MS = 10 * 60_000;
const MAX_UNANSWERED_POLLS = 5;
const STOP_RETRY_MS = 60_000;
const MAX_STOP_RETRY_MS = 15 * 60_000;

const PRE_STOP_MARK = "# T3 Code: write files to the disk before Boat saves it";

const VmBoatConfig = Schema.fromJsonString(
  Schema.Struct({ token: Schema.String.check(Schema.isPattern(/^[!-~]+$/)) }),
);
const decodeVmBoatConfig = Schema.decodeOption(VmBoatConfig);

/** Boat's API with the key that Boat puts on a VM, which works for that VM only. */
const layerVmBoatApi = Layer.effect(
  BoatApi.BoatApi,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(yield* HostProcess.HomeDirectory, ".config/ascii/boat/config.json");
    return yield* BoatApi.make(
      Effect.fnUntraced(function* () {
        const text = yield* fileSystem
          .readFileString(file)
          .pipe(Effect.mapError((cause) => new BoatApi.BoatKeyUnreadableError({ cause })));
        const config = decodeVmBoatConfig(text);
        // Without the reason, which could quote the key.
        if (Option.isNone(config)) return yield* new BoatApi.BoatKeyUnreadableError({});
        return Redacted.make(config.value.token);
      }),
    );
  }),
);

/** Keeps every label that something else set, and gives up its own first when there is no room. */
export function withSleepLabels(
  labels: Readonly<Record<string, string>>,
  work: Pick<ThreadVmWork, "waitsFor" | "nextTimerAt">,
): Record<string, string> {
  const { [BOAT_LABEL.waitingFor]: _waitingFor, [BOAT_LABEL.wakeAt]: _wakeAt, ...others } = labels;
  let waitingFor = "";
  for (const wait of work.waitsFor) {
    const longer = waitingFor === "" ? wait : `${waitingFor},${wait}`;
    if (new TextEncoder().encode(longer).length <= MAX_LABEL_BYTES) waitingFor = longer;
  }
  const own = [
    ...(work.nextTimerAt === null
      ? []
      : [[BOAT_LABEL.wakeAt, DateTime.formatIso(DateTime.makeUnsafe(work.nextTimerAt))] as const]),
    ...(waitingFor === "" ? [] : [[BOAT_LABEL.waitingFor, waitingFor] as const]),
  ];
  const room = Math.max(0, MAX_LABELS - Object.keys(others).length);
  return { ...others, ...Object.fromEntries(own.slice(0, room)) };
}

const hasSameLabels = (
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
) =>
  Object.keys(left).length === Object.keys(right).length &&
  Object.entries(left).every(([key, value]) => right[key] === value);

const uptime = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));

const Clocks = Schema.Struct({
  bootId: Schema.String,
  /** When the VM last booted or was woken, in epoch milliseconds. */
  wokeAt: Schema.Number,
  /** When the VM last worked or a user last used it, in epoch milliseconds. */
  usedAt: Schema.Number,
});
type Clocks = typeof Clocks.Type;
const ClocksJson = Schema.fromJsonString(Clocks);
const decodeClocks = Schema.decodeEffect(ClocksJson);
const encodeClocks = Schema.encodeEffect(ClocksJson);

/** Clocks that a restart of the server keeps and a new boot starts over. */
const makeClocks = Effect.fn("ThreadVmSleep.makeClocks")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, CLOCKS_FILE);
  const bootId = yield* fileSystem
    .readFileString("/proc/sys/kernel/random/boot_id")
    .pipe(Effect.map((id) => id.trim()));
  const saved = yield* fileSystem
    .readFileString(filePath)
    .pipe(Effect.flatMap(decodeClocks), Effect.option);
  const now = yield* Clock.currentTimeMillis;
  let clocks: Clocks = Option.getOrElse(
    Option.filter(saved, (from) => from.bootId === bootId),
    () => ({ bootId, wokeAt: now, usedAt: now }),
  );
  const set = Effect.fnUntraced(function* (change: Partial<Omit<Clocks, "bootId">>) {
    clocks = { ...clocks, ...change };
    yield* encodeClocks(clocks).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.catch((cause) => Effect.logWarning("Could not save the VM's clocks", { cause })),
    );
  });
  // The wall clock can have been ahead when they were saved.
  yield* set({ wokeAt: Math.min(clocks.wokeAt, now), usedAt: Math.min(clocks.usedAt, now) });
  return { get: () => clocks, set };
});

/**
 * Keeps Boat's auto-stop ahead while the VM has a reason to run, and stops the VM once it has had
 * none for as long as `limits` allow.
 */
export const sleepWhenDone = Effect.fn("ThreadVmSleep.sleepWhenDone")(function* <E, R>(options: {
  readonly boat: Pick<BoatApi.BoatApi["Service"], "getSandbox" | "updateSandbox" | "stopSandbox">;
  readonly sandboxId: string;
  /** In milliseconds. */
  readonly limits: SleepLimits;
  readonly readWork: Effect.Effect<ThreadVmWork, E, R>;
  readonly isUserActive: Effect.Effect<
    boolean,
    never,
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >;
  readonly copy: ThreadVmCopy.ThreadVmCopy;
}) {
  const { boat, sandboxId, limits } = options;
  const sql = yield* SqlClient.SqlClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const newWork = yield* ThreadVmNewWork;
  const clocks = yield* makeClocks();
  const interval = Math.min(
    MAX_LOOK_INTERVAL_MS,
    Math.max(1000, Math.min(limits.idle, limits.waiting, limits.silent, limits.autoStop) / 10),
  );
  // These two follow `uptime`, which nobody can set back.
  let extendAt = -Infinity;
  let stopAgainAt = -Infinity;
  let failedStops = 0;
  /** When Boat stops the VM by itself, as it was after T3 last moved that. Null until Boat said so. */
  let autoStopAt: number | null = null;
  /** Set while Boat has not said yet whether a jump of the wall clock was a wake. */
  let jumpedAt: number | null = null;
  /** The next timer, and one that was due until its run had the time to start. */
  let timerAt = -Infinity;

  const look = Effect.gen(function* () {
    const work = yield* options.readWork;
    const isUserActive = yield* options.isUserActive;
    const now = yield* Clock.currentTimeMillis;
    const last = clocks.get();
    const outputAt = Math.min(now, work.outputAt ?? 0);
    // `now` is behind the clocks after the wall clock was set back.
    const wokeAt = Math.min(now, last.wokeAt);
    const usedAt =
      work.state === "working" || isUserActive
        ? now
        : Math.max(Math.min(now, last.usedAt), outputAt);
    if (usedAt !== last.usedAt || wokeAt !== last.wokeAt) yield* clocks.set({ wokeAt, usedAt });
    if (now < timerAt || now >= timerAt + TIMER_START_MS) timerAt = work.nextTimerAt ?? -Infinity;
    const waitsForTimer = timerAt <= now || timerAt < usedAt + NEAR_TIMER_MS;
    const stopAt =
      work.state === "working"
        ? Math.max(wokeAt, outputAt) + limits.silent
        : Math.max(usedAt + limits[work.state], waitsForTimer ? timerAt + TIMER_START_MS : 0);
    return { work, isDue: now >= stopAt };
  });

  const woke = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* clocks.set({ wokeAt: now, usedAt: now });
    extendAt = -Infinity;
    failedStops = 0;
    yield* Effect.logInfo("The cloud thread VM was woken");
  });

  // Short, because a request that was open when the VM froze gets no answer.
  const ask = boat.getSandbox(sandboxId).pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.orElseSucceed(() => Option.none<BoatApi.BoatSandbox>()),
  );
  /** When Boat stops the VM by itself. Null without an answer, and while Boat has the VM as stopped. */
  const readAutoStop = Effect.map(ask, (answer) => {
    const at = Date.parse(Option.getOrUndefined(answer)?.archiveAfter ?? "");
    return Number.isNaN(at) ? null : at;
  });

  /** A busy VM can hang for as long as a short stop. Only a wake moves the auto-stop without T3. */
  const checkJump = Effect.gen(function* () {
    const at = yield* readAutoStop;
    if (at === null && (yield* uptime) - (jumpedAt ?? 0) < MAX_UNKNOWN_JUMP_MS) return;
    jumpedAt = null;
    if (at === null || autoStopAt === null || at !== autoStopAt) yield* woke;
  });

  const extend = (now: number) =>
    boat
      .updateSandbox({
        sandboxId,
        ttlSeconds: Math.ceil(limits.autoStop / 1000),
        extendOnly: true,
      })
      .pipe(
        Effect.andThen(readAutoStop),
        Effect.map((at) => {
          autoStopAt = at;
          return limits.autoStop / 6;
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not move Boat's auto-stop", { cause }).pipe(
            Effect.as(limits.autoStop / 12),
          ),
        ),
        Effect.map((wait) => {
          extendAt = now + wait;
        }),
      );

  const saveLabels = Effect.fnUntraced(function* (work: ThreadVmWork) {
    const { labels, stop } = yield* boat.getSandbox(sandboxId);
    const next = withSleepLabels(labels, work);
    if (!hasSameLabels(labels, next)) yield* boat.updateSandbox({ sandboxId, labels: next });
    return stop != null && !BoatApi.isStopRunning(stop) ? stop.id : undefined;
  });

  // A failure does not hold up the stop: Boat runs the pre-stop file next, and an exact stop saves
  // SQLite's log together with the database.
  const logDiskFailure = Effect.catch((cause: unknown) =>
    Effect.logWarning("Could not write everything to the VM's disk", { cause }),
  );
  const saveDisk = sql`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(
    Effect.asVoid,
    logDiskFailure,
    Effect.andThen(
      runner
        .run({ command: "sync", args: [], timeout: "30 seconds" })
        .pipe(Effect.asVoid, logDiskFailure),
    ),
  );

  /** Boat freezes the VM within this. It returns once the VM runs again, or did not stop. */
  const awaitStop = Effect.fnUntraced(function* (from: {
    readonly isAccepted: boolean;
    readonly endedStopId: string | undefined;
  }) {
    const since = yield* uptime;
    let unanswered = 0;
    let wasFrozen = false;
    while (unanswered < MAX_UNANSWERED_POLLS && (yield* uptime) - since < MAX_STOP_MS) {
      const before = yield* Clock.currentTimeMillis;
      yield* Effect.sleep("2 seconds");
      yield* options.copy.check;
      const answer = yield* ask;
      if ((yield* Clock.currentTimeMillis) - before > 7000 + FROZEN_MS) wasFrozen = true;
      if (Option.isNone(answer)) {
        unanswered += 1;
        continue;
      }
      unanswered = 0;
      const { state } = answer.value;
      const stop = answer.value.stop?.id === from.endedStopId ? null : answer.value.stop;
      if (stop?.status === "failed") return "failed";
      if (state === "archiving" || state === "archived") continue;
      if (stop != null && BoatApi.isStopRunning(stop)) continue;
      return from.isAccepted || stop != null ? "woken" : "failed";
    }
    // Boat also freezes the VM for a save that then fails, so its answer counts before the clock.
    return wasFrozen ? "woken" : "failed";
  });

  const stop = Effect.fn("ThreadVmSleep.stop")(function* (work: ThreadVmWork) {
    const endedStopId = yield* saveLabels(work);
    return yield* Effect.gen(function* () {
      yield* newWork.close;
      yield* options.copy.write;
      yield* saveDisk;
      if (!(yield* look).isDue) return "needed";
      yield* Effect.logInfo("The cloud thread VM stops itself", {
        state: work.state,
        waitsFor: work.waitsFor,
      });
      yield* options.copy.check;
      const isAccepted = yield* boat.stopSandbox({ sandboxId, exact: true, retry: false }).pipe(
        Effect.as(true),
        // The VM can freeze before the answer arrives.
        Effect.catchTags({ BoatUnavailableError: () => Effect.succeed(false) }),
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(false) }),
      );
      return yield* awaitStop({ isAccepted, endedStopId });
    }).pipe(
      // A server that ends in the middle leaves the copy, because the VM may stop all the same. The
      // next start marks it.
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) ? Effect.void : options.copy.wentOn,
      ),
      Effect.ensuring(newWork.open),
    );
  });

  const step = Effect.gen(function* () {
    if (jumpedAt !== null) yield* checkJump;
    // Neither a stop nor a move of the auto-stop, which would hide the wake.
    if (jumpedAt !== null) return;
    // Outside of a stop the VM runs on. This is for a mark that failed after the last one.
    yield* options.copy.wentOn;
    const { work, isDue } = yield* look;
    const now = yield* uptime;
    if (!isDue) {
      failedStops = 0;
      stopAgainAt = -Infinity;
      if (now >= extendAt) yield* extend(now);
      return;
    }
    // From here the auto-stop stays where it is, so it ends a VM that cannot stop itself.
    if (now < stopAgainAt) return;
    const result = yield* Effect.exit(stop(work));
    if (Exit.isSuccess(result) && result.value === "woken") return yield* woke;
    if (Exit.isSuccess(result) && result.value === "needed") return;
    const wait = Math.min(MAX_STOP_RETRY_MS, STOP_RETRY_MS * 2 ** failedStops);
    failedStops += 1;
    stopAgainAt = (yield* uptime) + wait;
    yield* Effect.logWarning("The cloud thread VM could not stop itself", {
      retryInSeconds: wait / 1000,
      ...(Exit.isFailure(result) ? { cause: result.cause } : {}),
    });
  });

  while (true) {
    yield* step.pipe(
      // Without the state it neither stops the VM nor moves the auto-stop.
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not read what the cloud thread VM does", { cause }),
      ),
    );
    const before = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(interval);
    if ((yield* Clock.currentTimeMillis) - before > interval + FROZEN_MS)
      jumpedAt ??= yield* uptime;
  }
});

/**
 * Boat runs this file before every stop, also when its auto-stop ends the VM. `sync` is enough:
 * a commit is in SQLite's log file, and SQLite reads the log when it opens the database again. The
 * line comes first, because a script that the user wrote can end early.
 */
export const writePreStop = Effect.fn("ThreadVmSleep.writePreStop")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(yield* HostProcess.HomeDirectory, ".boat", "pre-stop");
  const existing = yield* fileSystem.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("#!/bin/sh\n"),
    ),
  );
  if (existing.includes(PRE_STOP_MARK)) return;
  const shebang = /^#!.*\n?/.exec(existing)?.[0] ?? "";
  if (shebang !== "" && !/\b(ba|da|k|z)?sh\b/.test(shebang)) {
    yield* Effect.logWarning("Boat's pre-stop file is no shell script, so T3 Code left it alone");
    return;
  }
  const start = shebang === "" || shebang.endsWith("\n") ? shebang : `${shebang}\n`;
  yield* writeFileStringAtomically({
    filePath,
    contents: `${start}${PRE_STOP_MARK}\nsync\n${existing.slice(shebang.length)}`,
  });
  yield* fileSystem.chmod(filePath, 0o755);
});

const readVariables = Effect.fn("ThreadVmSleep.readVariables")(function* (
  autoStopSeconds: number | undefined,
) {
  const names = [SANDBOX_ID_VARIABLE, ...Object.values(LIMITS).map(({ variable }) => variable)];
  const environment = yield* HostProcess.Environment;
  const variables = { ...(yield* readLoginShellVariables(names)), ...environment };
  const sandboxId = yield* Effect.fromNullishOr(variables[SANDBOX_ID_VARIABLE]?.trim() || null);
  const limitOf = ({ variable, seconds }: (typeof LIMITS)[keyof typeof LIMITS]) => {
    const given = Number(variables[variable]);
    return (given > 0 ? given : seconds) * 1000;
  };
  return {
    sandboxId,
    limits: {
      idle: limitOf(LIMITS.idle),
      waiting: limitOf(LIMITS.waiting),
      silent: limitOf(LIMITS.silent),
      autoStop: autoStopSeconds === undefined ? limitOf(LIMITS.autoStop) : autoStopSeconds * 1000,
    },
  };
});

/** Lets a thread VM stop itself when it has nothing to do. Does nothing on any other server. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const request = yield* ThreadVm.ThreadVm;
    if (request === undefined) return;
    const policy = yield* BackgroundPolicy.BackgroundPolicy;
    // Someone who types or scrolls while a thread or a draft of this VM is open. Every client
    // watches the checkout's Git status then, and a sidebar row does so without the remote, which
    // reports no scope. An open app is not enough. Someone whose files are on their way counts too.
    const isUserActive = policy.snapshot.pipe(
      Effect.map(({ leases }) =>
        leases.some(
          (lease) =>
            lease.visible &&
            lease.recentlyInteracted &&
            lease.scopes.some((scope) => scope.type === "vcs-status"),
        ),
      ),
      Effect.zipWith(AttachmentUpload.isUploading, (isActive, isSending) => isActive || isSending),
      Effect.zipWith(Transfers.isTransferring, (active, transferring) => active || transferring),
    );
    yield* Effect.gen(function* () {
      yield* Transfers.cleanOnStart;
      yield* writePreStop().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not write Boat's pre-stop file", { cause }),
        ),
      );
      const { sandboxId, limits } = yield* readVariables(request.autoStopSeconds).pipe(
        Effect.retry(VARIABLES_RETRY),
      );
      return yield* sleepWhenDone({
        boat: yield* BoatApi.BoatApi,
        sandboxId,
        limits,
        readWork: readThreadVmWork(),
        isUserActive,
        // It writes to the disk, so a server that takes over waits until the old one is gone.
        copy: yield* ThreadVmCopy.make(request),
      });
    }).pipe(
      Effect.provide(layerVmBoatApi),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logError("The cloud thread VM will not stop itself; Boat's auto-stop ends it", {
              cause,
            }),
      ),
      forkParked,
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));
