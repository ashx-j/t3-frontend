import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";

/** T3 Code skips a run at a fixed time that is 10 minutes late, and a VM needs up to 1 to wake. */
const LOOK_INTERVAL_MS = Duration.toMillis("5 minutes");
/** While a VM stops, and after a failure, so that one does not cost the run. */
const SOON_MS = Duration.toMillis("1 minute");
const LATE_MS = Duration.toMillis("10 minutes");
/** Boat allows 12 starts a minute for the account, and the user's own must not fail for timers. */
const MAX_WAKES_PER_MINUTE = 6;

interface Tries {
  readonly wakesAt: string;
  /** How many of them make the next one wait twice as long. */
  readonly count: number;
  /** Null while a wake is under way. */
  readonly againAt: number | null;
}

/**
 * Wakes each VM that sleeps until a timer of its own is due. Several machines can do this at once:
 * each looks at Boat right before, and a VM that runs already is left alone.
 */
export const makeSweep = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const threadVms = yield* BoatThreadVms.BoatThreadVms;
  const scope = yield* Scope.Scope;
  let lookAt = 0;
  const lookBy = (at: number) => void (lookAt = Math.min(lookAt, at));
  const tries = new Map<EnvironmentId, Tries>();
  let wokenAt: ReadonlyArray<number> = [];

  const wake = Effect.fn("BoatThreadVmTimers.wake")(function* (
    environmentId: EnvironmentId,
    wakesAt: string,
    count: number,
  ) {
    yield* Effect.logInfo("Waking a cloud VM for its timer", { environmentId, wakesAt });
    const isAwake = yield* threadVms.wake({ environmentId, repairs: false }).pipe(
      Effect.as(true),
      Effect.catch(({ failure }) =>
        Effect.logWarning("Could not wake a cloud VM for its timer", {
          environmentId,
          reason: failure.reason,
        }).pipe(Effect.as(false)),
      ),
    );
    const now = yield* Clock.currentTimeMillis;
    // A VM that a timer woke writes a new label when it stops itself. One that ends otherwise can
    // keep this one, and must not be woken for it all day. Nor must one that never wakes.
    const isUrgent = !isAwake && now < Date.parse(wakesAt) + LATE_MS;
    const againAt = now + (isUrgent ? SOON_MS : LOOK_INTERVAL_MS * 2 ** count);
    tries.set(environmentId, { wakesAt, count: isUrgent ? count : count + 1, againAt });
    lookBy(againAt);
  });

  return Effect.fn("BoatThreadVmTimers.sweep", { attributes: routineSpan })(function* () {
    const now = yield* Clock.currentTimeMillis;
    // The clock can have been set back since.
    if (now < lookAt && lookAt - now <= LOOK_INTERVAL_MS) return;
    lookAt = now + LOOK_INTERVAL_MS;
    if (!(yield* settings.getSettings).boat.apiKey) return;
    const answer = yield* Effect.option(threadVms.read);
    // The Cloud page says why Boat cannot be asked.
    if (Option.isNone(answer)) return lookBy(now + SOON_MS);
    const vms = answer.value;
    const minuteAgo = now - Duration.toMillis("1 minute");
    wokenAt = wokenAt.filter((at) => at > minuteAgo && at <= now);
    for (const { environmentId, power, wakesAt } of vms) {
      // Its label can hold a timer that is due before the next look.
      if (power === "stopping") lookBy(now + SOON_MS);
      if (wakesAt === null) continue;
      const last = tries.get(environmentId);
      const known = last?.wakesAt === wakesAt ? last : undefined;
      if (known?.againAt === null) continue;
      const nextAt = Math.max(Date.parse(wakesAt), known?.againAt ?? 0);
      if (nextAt > now) {
        lookBy(nextAt);
        continue;
      }
      if (wokenAt.length >= MAX_WAKES_PER_MINUTE) {
        lookBy(Math.min(...wokenAt) + Duration.toMillis("1 minute"));
        continue;
      }
      wokenAt = [...wokenAt, now];
      const count = known?.count ?? 0;
      tries.set(environmentId, { wakesAt, count, againAt: null });
      yield* wake(environmentId, wakesAt, count).pipe(Effect.forkIn(scope));
    }
    const ids = new Set(vms.map(({ environmentId }) => environmentId));
    for (const id of tries.keys()) if (!ids.has(id)) tries.delete(id);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("boat-thread-vm-timers", sweep());
  }),
);
