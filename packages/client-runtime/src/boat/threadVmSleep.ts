import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatProblem } from "@t3tools/contracts/boat/account";
import { BoatThreadVmError, type BoatThreadVmPower } from "@t3tools/contracts/boat/threadVm";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { mSource, msg, type M } from "gt-i18n";

import {
  type MachinePower,
  MachineSleepError,
  SleepingMachines,
} from "../connection/machineSleep.ts";
import * as ConnectionOnboarding from "../connection/onboarding.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { getInitialServerConfig, request, subscribe } from "../rpc/client.ts";
import * as EnvironmentSessions from "../state/environmentSessions.ts";
import { runEnvironmentRpcCommand } from "../state/runtime.ts";
import { isThreadMachine } from "./threadMachines.ts";
import { threadVmErrorText } from "./threadSends.ts";

/** How long a page that just opened gives the user's own machines to connect. */
const HOSTS_TIMEOUT = "5 seconds";
const READ_TIMEOUT = "20 seconds";
/** A wake does not wait longer to find the machine that it would better go through. */
const SOURCE_TIMEOUT = "3 seconds";

const isThreadVmError = Schema.is(BoatThreadVmError);

/** These lie with the machine that asks Boat, so one with another key or network may do better. */
export const HOST_PROBLEMS: ReadonlySet<BoatProblem["reason"]> = new Set([
  "key-missing",
  "key-unreadable",
  "key-refused",
  "key-not-allowed",
  "unreachable",
]);

/** A lost VM can never start again, just as one that was deleted. */
export const machinePower = ({ power }: BoatThreadVmPower): MachinePower =>
  power === "lost" ? "gone" : power;

/** What one machine said. A connection that closes interrupts the request instead of failing it. */
const problemOf = (cause: Cause.Cause<unknown>) => {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  const failure = isThreadVmError(error) ? error.failure : null;
  const problem = failure?.reason === "boat" ? failure.problem.reason : null;
  return {
    lacksKey: problem === "key-missing",
    /** Whether another machine would get the same answer about the VM. */
    isFinal: failure !== null && (problem === null || !HOST_PROBLEMS.has(problem)),
    error: new MachineSleepError({
      text: (resolve: M = mSource) => threadVmErrorText(error, resolve),
    }),
  };
};

const noHost = new MachineSleepError({
  text: (resolve: M = mSource) =>
    resolve(
      msg("It cannot be woken from here, because no machine with a Boat API key is connected."),
    ),
});

/** Asks Boat about cloud VMs, and wakes them, through any connected machine that has a key. */
export const layer = (visible: Stream.Stream<boolean>) =>
  Layer.effect(
    SleepingMachines,
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const sessions = yield* EnvironmentSessions.EnvironmentSessions;
      const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;

      const connectedHost = (environmentId: EnvironmentId) =>
        registry.stateChanges(environmentId).pipe(
          Stream.filter(({ phase, attempt }) => phase !== "connecting" || attempt > 1),
          Stream.runHead,
          Effect.map(Option.exists(({ phase }) => phase === "connected")),
          Effect.andThen((connected) =>
            connected
              ? registry
                  .run(environmentId, getInitialServerConfig())
                  .pipe(Effect.map(({ environment }) => environment.capabilities.boat === true))
              : Effect.succeed(false),
          ),
          Effect.timeoutOption(HOSTS_TIMEOUT),
          Effect.exit,
          Effect.map((able) =>
            Exit.isSuccess(able) && Option.getOrElse(able.value, () => false)
              ? [environmentId]
              : [],
          ),
        );

      const hosts = Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(registry.entries);
        const own = [...entries.values()].filter(
          (entry) => entry.enabled && !isThreadMachine(entry),
        );
        const able = yield* Effect.forEach(
          own,
          ({ target }) => connectedHost(target.environmentId),
          { concurrency: "unbounded" },
        );
        return able.flat();
      });

      /** The machine that this one takes for the source of what cloud agents get, if it knows. */
      const sourceAsSeenBy = (host: EnvironmentId) =>
        registry.runStream(host, subscribe(BOAT_WS_METHODS.subscribe, {})).pipe(
          Stream.filter(({ template }) => template.status !== "checking"),
          Stream.runHead,
          Effect.map(
            Option.map(({ template }) =>
              template.status === "ready" ? template.agentSource : undefined,
            ),
          ),
          Effect.timeout(SOURCE_TIMEOUT),
          Effect.exit,
          Effect.map((answer) =>
            Exit.isSuccess(answer) ? Option.getOrUndefined(answer.value) : undefined,
          ),
        );

      /** The source first, because only a wake through it brings the VM up to date. */
      const hostsToWakeWith = Effect.gen(function* () {
        const able = yield* hosts;
        if (able.length < 2) return able;
        const sources = yield* Effect.forEach(able, sourceAsSeenBy, { concurrency: "unbounded" });
        return [
          ...able.filter((host) => sources.includes(host)),
          ...able.filter((host) => !sources.includes(host)),
        ];
      });

      /** Asks one machine after the other, until one did it or said what every other would say. */
      const throughFirst = Effect.fnUntraced(function* <A, E>(
        able: ReadonlyArray<EnvironmentId>,
        ask: (
          host: EnvironmentId,
        ) => Effect.Effect<
          A,
          E,
          EnvironmentRegistry.EnvironmentRegistry | EnvironmentSessions.EnvironmentSessions
        >,
      ) {
        let failure: MachineSleepError | null = null;
        for (const host of able) {
          const result = yield* ask(host).pipe(
            Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
            Effect.provideService(EnvironmentSessions.EnvironmentSessions, sessions),
            Effect.exit,
          );
          if (Exit.isSuccess(result)) return result.value;
          const { lacksKey, isFinal, error } = problemOf(result.cause);
          if (isFinal) return yield* error;
          if (!lacksKey) failure = error;
        }
        return yield* failure ?? noHost;
      });

      return SleepingMachines.of({
        canSleep: isThreadMachine,
        visible,
        read: Effect.fn("ThreadVmSleep.read")(function* (environmentIds) {
          const power = new Map<EnvironmentId, MachinePower>();
          let answered = false;
          let failure: MachineSleepError | null = null;
          for (const host of yield* hosts) {
            const result = yield* registry
              .run(host, request(BOAT_WS_METHODS.readThreadVms, {}))
              .pipe(Effect.timeout(READ_TIMEOUT), Effect.exit);
            if (Exit.isFailure(result)) {
              const { lacksKey, error } = problemOf(result.cause);
              if (!lacksKey) failure = error;
              continue;
            }
            answered = true;
            for (const vm of result.value) {
              power.set(vm.environmentId, machinePower(vm));
            }
            if (environmentIds.every((environmentId) => power.has(environmentId))) return power;
          }
          if (!answered) return yield* failure ?? noHost;
          // Another machine's account may still have the VM.
          if (failure !== null) return power;
          for (const environmentId of environmentIds) {
            if (!power.has(environmentId)) power.set(environmentId, "gone");
          }
          return power;
        }),
        wake: Effect.fn("ThreadVmSleep.wake")(function* (environmentId, evenFailed) {
          yield* throughFirst(yield* hostsToWakeWith, (host) =>
            runEnvironmentRpcCommand(host, BOAT_WS_METHODS.wakeThreadVm, {
              environmentId,
              repairs: evenFailed,
            }),
          );
        }),
        signIn: Effect.fn("ThreadVmSleep.signIn")(function* (environmentId) {
          const { pairingUrl } = yield* throughFirst(yield* hosts, (host) =>
            runEnvironmentRpcCommand(host, BOAT_WS_METHODS.pairThreadVm, {
              environmentId,
              repairs: false,
            }),
          );
          yield* onboarding
            .registerPairing({
              pairingUrl,
              expectedEnvironmentId: environmentId,
              threadMachine: true,
              renewsSignIn: true,
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new MachineSleepError({
                    text: (resolve: M = mSource) => threadVmErrorText(error, resolve),
                  }),
              ),
            );
        }),
      });
    }),
  );
