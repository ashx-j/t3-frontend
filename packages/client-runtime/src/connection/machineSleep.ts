import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { mSource, msg, type M } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { hasLostSignIn } from "./errors.ts";
import type {
  MachineProblem,
  MachineSleep,
  MachineWakeRequest,
  SupervisorConnectionState,
} from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

/** An awake machine connects within this time, so most page loads never ask. */
const SETTLE_MS = 1_000;
const FIRST_REPEAT_MS = 5_000;
const REPEAT_MS = 60_000;
/** A request that finds its machine awake counts this long, for a stop that shows a moment later. */
const REQUEST_MS = 60_000;
/** After a wake, the client gets this long to connect before the machine counts as unreachable. */
const CONNECT_MS = 30_000;

export class MachineSleepError extends Schema.TaggedError<MachineSleepError>()(
  "MachineSleepError",
  {
    text: Schema.declare((value): value is MachineProblem => typeof value === "function"),
  },
) {
  override get message(): string {
    return this.text();
  }
}

export type MachinePower = Exclude<MachineSleep["power"], "unknown" | "waking" | "starting">;

/** Knows which saved machines can sleep, how to ask for their state, and how to wake them. */
export class SleepingMachines extends Context.Service<
  SleepingMachines,
  {
    readonly canSleep: (entry: ConnectionCatalogEntry) => boolean;
    /** One question for all of them, which must not wake any. Leaves out what it cannot tell. */
    readonly read: (
      environmentIds: ReadonlyArray<EnvironmentId>,
    ) => Effect.Effect<ReadonlyMap<EnvironmentId, MachinePower>, MachineSleepError>;
    /** Returns once the machine can be reached. */
    readonly wake: (
      environmentId: EnvironmentId,
      /** Whether the user accepts that the machine can lose its latest work. */
      evenFailed: boolean,
    ) => Effect.Effect<void, MachineSleepError>;
    /** Gets this client a new sign-in for a machine that is on, and keeps its connection. */
    readonly signIn: (environmentId: EnvironmentId) => Effect.Effect<void, MachineSleepError>;
    /** Whether the user can see the app. Emits the current value first. */
    readonly visible: Stream.Stream<boolean>;
  }
>()("@t3tools/client-runtime/connection/machineSleep/SleepingMachines") {}

const refusesAgain: MachineProblem = (resolve: M = mSource) =>
  resolve(msg("It does not accept the sign-in of this device."));

const initialSleep = (current: MachineSleep | undefined): MachineSleep =>
  current ?? { power: "unknown", problem: null, wakeProblem: null, wakeRequest: null };

/** Asks about machines whose connection is gone, tells their supervisors, and wakes on request. */
export const watch = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const machines = yield* SleepingMachines;
  const changed = yield* Queue.sliding<void>(1);
  const states = new Map<EnvironmentId, SupervisorConnectionState>();
  const sleepers = new Set<EnvironmentId>();
  /** The machines that were asked about since their connection went. */
  const asked = new Set<EnvironmentId>();
  const waking = new Set<EnvironmentId>();
  const wokeAt = new Map<EnvironmentId, number>();
  /** Machines to ask about once more, although they are gone. */
  const recheck = new Set<EnvironmentId>();
  /** The request that each machine's last question already covered. */
  const covered = new Map<EnvironmentId, MachineWakeRequest | null>();
  /** The refusals that each machine's new sign-in answers, so a later one means that it did not help. */
  const signedInAfter = new Map<EnvironmentId, SupervisorConnectionState["lastFailure"]>();
  /** Why each machine that is on stays out of reach until the user asks again. */
  const refusals = new Map<EnvironmentId, MachineProblem>();
  /** Machines that get a new sign-in only once they are known to be on, because pairing wakes them. */
  const signInOnceOn = new Set<EnvironmentId>();
  let visible = false;
  let readAt = Number.POSITIVE_INFINITY;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let repeatMs = FIRST_REPEAT_MS;

  const update = (environmentId: EnvironmentId, change: (current: MachineSleep) => MachineSleep) =>
    registry
      .run(
        environmentId,
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.flatMap(
            (supervisor) =>
              supervisor.updateSleep?.((current) => change(initialSleep(current))) ?? Effect.void,
          ),
        ),
      )
      .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));

  const lastRequest = (environmentId: EnvironmentId) =>
    states.get(environmentId)?.sleep?.wakeRequest ?? null;
  const openRequest = (environmentId: EnvironmentId, now: number) => {
    const request = lastRequest(environmentId);
    return request !== null && now - request.at < REQUEST_MS ? request : null;
  };

  const forgetSignIn = (environmentId: EnvironmentId) => {
    signedInAfter.delete(environmentId);
    refusals.delete(environmentId);
    signInOnceOn.delete(environmentId);
  };

  const release = <A, E, R>(effect: Effect.Effect<A, E, R>, environmentId: EnvironmentId) =>
    effect.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          waking.delete(environmentId);
          Queue.offerUnsafe(changed, undefined);
        }),
      ),
    );

  const signIn = Effect.fn("MachineSleep.signIn")(function* (
    environmentId: EnvironmentId,
    refusal: SupervisorConnectionState["lastFailure"],
  ) {
    yield* update(environmentId, (current) => ({
      ...current,
      power: "starting",
      problem: null,
      wakeProblem: null,
    }));
    const problem = signedInAfter.has(environmentId)
      ? refusesAgain
      : yield* machines
          .signIn(environmentId)
          .pipe(
            Effect.as(null),
            Effect.catchTags({ MachineSleepError: ({ text }) => Effect.succeed(text) }),
          );
    if (problem === null) {
      signedInAfter.set(environmentId, refusal);
      wokeAt.set(environmentId, yield* Clock.currentTimeMillis);
      yield* registry.retryNow(environmentId);
      return;
    }
    refusals.set(environmentId, problem);
    yield* update(environmentId, (current) => ({
      ...current,
      power: "unknown",
      wakeProblem: problem,
      wakeRequest: null,
    }));
  }, release);

  const wake = Effect.fn("MachineSleep.wake")(function* (
    environmentId: EnvironmentId,
    from: Exclude<MachinePower, "gone">,
    evenFailed: boolean,
  ) {
    const problem = yield* machines
      .wake(environmentId, evenFailed)
      .pipe(
        Effect.as(null),
        Effect.catchTags({ MachineSleepError: ({ text }) => Effect.succeed(text) }),
      );
    const now = yield* Clock.currentTimeMillis;
    // It can still be out of reach for this client, or already asleep again.
    readAt = now + (problem === null ? FIRST_REPEAT_MS : REPEAT_MS);
    if (states.get(environmentId)?.phase === "connected") return;
    if (problem === null) wokeAt.set(environmentId, now);
    else signInOnceOn.add(environmentId);
    yield* update(environmentId, () => ({
      power: problem === null ? "starting" : from === "failed" ? "failed" : "asleep",
      problem: null,
      wakeProblem: problem,
      // Its result also answers what the user did meanwhile.
      wakeRequest: null,
    }));
    if (problem === null && from === "awake") yield* registry.retryNow(environmentId);
  }, release);

  /** Whether every machine is known to be off, so there is no hurry to ask again. */
  const read = Effect.fn("MachineSleep.read")(function* (
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) {
    for (const environmentId of environmentIds) {
      covered.set(environmentId, lastRequest(environmentId));
      recheck.delete(environmentId);
    }
    const answer = yield* machines.read(environmentIds).pipe(
      Effect.map((power) => ({ power, problem: null })),
      Effect.catchTags({
        MachineSleepError: ({ text }) =>
          Effect.succeed({ power: new Map<EnvironmentId, MachinePower>(), problem: text }),
      }),
    );
    const now = yield* Clock.currentTimeMillis;
    let allResting = true;
    for (const environmentId of environmentIds) {
      if (states.get(environmentId)?.phase === "connected") continue;
      asked.add(environmentId);
      const power = answer.power.get(environmentId);
      const request = openRequest(environmentId, now);
      if (power === undefined || power === "awake") allResting = false;
      if (
        request !== null &&
        power !== undefined &&
        power !== "gone" &&
        (power !== "failed" || request.evenFailed)
      ) {
        waking.add(environmentId);
        forgetSignIn(environmentId);
        yield* update(environmentId, () => ({
          // One that is on may only have to finish its start, or to be reached again.
          power: power === "awake" ? "starting" : "waking",
          problem: null,
          wakeProblem: null,
          wakeRequest: null,
        }));
        if (power === "awake") yield* registry.retryNow(environmentId);
        yield* Effect.forkScoped(wake(environmentId, power, request.evenFailed));
        continue;
      }
      if (power === "awake") {
        if (signInOnceOn.has(environmentId)) forgetSignIn(environmentId);
      } else if (power !== undefined) signInOnceOn.add(environmentId);
      const refusal = power === "awake" ? refusals.get(environmentId) : undefined;
      if (refusal !== undefined) {
        yield* update(environmentId, (current) => ({
          ...current,
          power: "unknown",
          problem: null,
          wakeProblem: refusal,
        }));
        continue;
      }
      const connects = now - (wokeAt.get(environmentId) ?? Number.NEGATIVE_INFINITY) < CONNECT_MS;
      yield* update(environmentId, (current) => ({
        power:
          power === "awake" && connects
            ? "starting"
            : (power ?? (current.power === "starting" && !connects ? "unknown" : current.power)),
        problem: answer.problem,
        // A wake that failed stays the news while the machine is off.
        wakeProblem:
          power === "awake" ||
          power === "gone" ||
          (power !== undefined && current.wakeProblem === refusals.get(environmentId))
            ? null
            : current.wakeProblem,
        wakeRequest: power === undefined && request !== null ? current.wakeRequest : null,
      }));
      // Without an answer the machine may still be up, so the user's request is worth one attempt.
      if (request !== null && power === undefined) yield* registry.retryNow(environmentId);
    }
    return allResting;
  });

  /** Brings every machine in line with its connection and returns those to ask about. */
  const reconcile = Effect.fnUntraced(function* (now: number) {
    const away: Array<EnvironmentId> = [];
    for (const environmentId of sleepers) {
      const state = states.get(environmentId);
      if (state === undefined || !state.desired) continue;
      if (state.phase === "connected") {
        asked.delete(environmentId);
        wokeAt.delete(environmentId);
        forgetSignIn(environmentId);
        yield* update(environmentId, (current) => ({
          ...current,
          power: "awake",
          problem: null,
          wakeProblem: null,
        }));
        continue;
      }
      if (waking.has(environmentId)) continue;
      if (
        hasLostSignIn(state) &&
        !refusals.has(environmentId) &&
        !signInOnceOn.has(environmentId) &&
        signedInAfter.get(environmentId) !== state.lastFailure
      ) {
        waking.add(environmentId);
        yield* Effect.forkScoped(signIn(environmentId, state.lastFailure));
        continue;
      }
      if (!asked.has(environmentId)) {
        if (state.sleep?.power !== "unknown") {
          yield* update(environmentId, (current) => ({ ...current, power: "unknown" }));
        }
        readAt = Math.min(readAt, now + SETTLE_MS);
        repeatMs = FIRST_REPEAT_MS;
      } else if (
        openRequest(environmentId, now) !== null &&
        covered.get(environmentId) !== lastRequest(environmentId)
      ) {
        readAt = Math.min(readAt, now);
      } else if (state.sleep?.power === "gone" && !recheck.has(environmentId)) {
        continue;
      }
      away.push(environmentId);
    }
    return away;
  });

  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.switchMap((entries) => {
      const enabled = [...entries.values()].filter((entry) => entry.enabled);
      sleepers.clear();
      for (const entry of enabled) {
        if (machines.canSleep(entry)) sleepers.add(entry.target.environmentId);
      }
      for (const environmentId of states.keys()) {
        if (entries.get(environmentId)?.enabled !== true) states.delete(environmentId);
      }
      if (sleepers.size === 0) return Stream.empty;
      return Stream.mergeAll(
        enabled.map(({ target: { environmentId } }) =>
          registry.stateChanges(environmentId).pipe(
            Stream.map((state) => {
              const connected =
                state.phase === "connected" && states.get(environmentId)?.phase !== "connected";
              states.set(environmentId, state);
              // The new connection may lead to a machine that can be asked.
              return connected && !sleepers.has(environmentId);
            }),
            Stream.catchTags({ EnvironmentNotRegisteredError: () => Stream.empty }),
          ),
        ),
        { concurrency: "unbounded" },
      );
    }),
    Stream.runForEach((canAsk) =>
      Effect.gen(function* () {
        if (canAsk && asked.size > 0) {
          for (const environmentId of asked) {
            recheck.add(environmentId);
            // It can get the sign-in that no machine could give before, if the other one is still on.
            if (refusals.has(environmentId) && !signedInAfter.has(environmentId)) {
              refusals.delete(environmentId);
              signInOnceOn.add(environmentId);
              yield* update(environmentId, (current) => ({ ...current, wakeProblem: null }));
            }
          }
          readAt = Math.min(readAt, (yield* Clock.currentTimeMillis) + SETTLE_MS);
          repeatMs = FIRST_REPEAT_MS;
        }
        yield* Queue.offer(changed, undefined);
      }),
    ),
    Effect.forkScoped,
  );
  yield* machines.visible.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        if (next && !visible) readAt = Math.min(readAt, lastReadAt + FIRST_REPEAT_MS);
        visible = next;
        Queue.offerUnsafe(changed, undefined);
      }),
    ),
    Effect.forkScoped,
  );

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    const away = yield* reconcile(now);
    if (away.length === 0) readAt = Number.POSITIVE_INFINITY;
    else if (readAt === Number.POSITIVE_INFINITY) readAt = now + REPEAT_MS;
    const canAsk = away.length > 0 && (visible || away.some((id) => openRequest(id, now) !== null));
    if (!canAsk) {
      yield* Queue.take(changed);
      continue;
    }
    if (readAt > now) {
      yield* Queue.take(changed).pipe(Effect.timeoutOption(Duration.millis(readAt - now)));
      continue;
    }
    readAt = Number.POSITIVE_INFINITY;
    const allResting = yield* read(away);
    lastReadAt = yield* Clock.currentTimeMillis;
    readAt = Math.min(readAt, lastReadAt + (allResting ? REPEAT_MS : repeatMs));
    repeatMs = Math.min(repeatMs * 2, REPEAT_MS);
  }
});

export const layer = Layer.effectDiscard(Effect.forkScoped(watch));
