import type {
  BoatAccount as BoatAccountState,
  BoatAccountInput,
  BoatAccountStatus,
} from "@t3tools/contracts/boat/account";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as BoatApi from "./BoatApi.ts";

export class BoatAccount extends Context.Service<
  BoatAccount,
  {
    /** The account behind the saved Boat key, or behind `apiKey`, which is not saved. */
    readonly read: (input: BoatAccountInput) => Effect.Effect<BoatAccountStatus>;
  }
>()("t3/boat/BoatAccount") {}

/** Boat's reason fields hold either a sentence or an internal code; only a sentence can be shown. */
const sentence = (value: string | null | undefined) =>
  value && value.trim().includes(" ") ? value.trim().slice(0, 500) : null;

function boatAccountState(limits: BoatApi.BoatLimits): BoatAccountState {
  const {
    trialComputeCapSeconds: trialSeconds,
    trialComputeUsedSeconds: trialUsedSeconds,
    planIncluded,
  } = limits;
  const dollars = (seconds: number) => seconds / limits.creditSecondsPerDollar;
  const trial = trialSeconds !== null || limits.sandboxPlanKey === "trial";
  return {
    plan: limits.unlimited
      ? { kind: "unlimited" }
      : trial
        ? { kind: "trial" }
        : limits.sandboxPlanDollars
          ? { kind: "paid", monthlyDollars: limits.sandboxPlanDollars }
          : null,
    compute: limits.unlimited
      ? null
      : trialSeconds !== null
        ? trialUsedSeconds === null
          ? null
          : {
              totalDollars: dollars(trialSeconds),
              remainingDollars: Math.max(0, dollars(trialSeconds - trialUsedSeconds)),
            }
        : planIncluded && {
            totalDollars: dollars(planIncluded.vmHours * 3600),
            remainingDollars: dollars(planIncluded.vmHoursRemaining * 3600),
          },
    sandboxes: { running: limits.activeSandboxes, limit: limits.maxActiveSandboxes },
    canStart: limits.canStart,
    startBlockedReason: limits.canStart
      ? null
      : (sentence(limits.startWindowFull?.message) ??
        sentence(limits.startBlockedReason) ??
        sentence(limits.blockedReason)),
  };
}

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;

  const read = Effect.fn("BoatAccount.read")(function* ({ apiKey }: BoatAccountInput) {
    return yield* boat.limits(Redacted.isRedacted(apiKey) ? Redacted.value(apiKey) : apiKey).pipe(
      Effect.map((limits): BoatAccountStatus => ({
        status: "ready",
        account: boatAccountState(limits),
      })),
      Effect.catch((error) =>
        Effect.succeed<BoatAccountStatus>(
          error._tag === "BoatKeyMissingError"
            ? { status: "no-key" }
            : { status: "unavailable", problem: BoatApi.boatProblem(error) },
        ),
      ),
    );
  });

  return BoatAccount.of({ read });
});

export const layer = Layer.effect(BoatAccount, make);
