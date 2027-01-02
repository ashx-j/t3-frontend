import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { SecretReference } from "../secretReference.ts";
import { readUnknownAs } from "./unknown.ts";

/** Actions requested on new keys. Older keys can lack host or snapshot.read. */
export const BOAT_KEY_ACTIONS = [
  "sandbox.create",
  "sandbox.read",
  "sandbox.fork",
  "sandbox.resume",
  "sandbox.stop",
  "sandbox.update",
  "sandbox.delete-own",
  "exec",
  "account.read",
  "snapshot.read",
  "host",
] as const;
export const BoatKeyAction = Schema.Literals(BOAT_KEY_ACTIONS);
export type BoatKeyAction = typeof BoatKeyAction.Type;

// Every Boat key starts like this, so the key of another service is never sent to Boat. Printable
// ASCII only, so a key always fits in a header.
export const BoatApiKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^boat_[!-~]+$/),
);

/** The account behind a Boat key, as Boat's `GET /limits` reports it. */
export const BoatAccount = Schema.Struct({
  /** Null when Boat names no plan this build knows how to show. */
  plan: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("trial") }),
      Schema.Struct({ kind: Schema.Literal("paid"), monthlyDollars: Schema.Number }),
      Schema.Struct({ kind: Schema.Literal("unlimited") }),
    ]),
  ),
  /** The VM time that the plan or the trial includes, at Boat's prices. Null when unlimited. */
  compute: Schema.NullOr(
    Schema.Struct({ totalDollars: Schema.Number, remainingDollars: Schema.Number }),
  ),
  sandboxes: Schema.Struct({ running: Schema.Number, limit: Schema.Number }),
  canStart: Schema.Boolean,
  /** Boat's own English sentence on why nothing can start; null when it gives none. */
  startBlockedReason: Schema.NullOr(Schema.String),
});
export type BoatAccount = typeof BoatAccount.Type;

/** Why a call to Boat failed, for any call. */
const KnownBoatProblem = Schema.Union([
  Schema.Struct({
    reason: Schema.Literals([
      "key-missing",
      /** The key's secret provider could not be read. */
      "key-unreadable",
      "key-refused",
      "payment-required",
      /** As many sandboxes run as the account may run at once. Waiting does not help. */
      "too-many-running",
      "unreachable",
      "unexpected-answer",
    ]),
  }),
  Schema.Struct({
    reason: Schema.Literal("key-not-allowed"),
    /** What the refused call needs, of which the key lacks at least one. */
    actions: Schema.Array(BoatKeyAction),
  }),
  Schema.Struct({
    reason: Schema.Literal("limit-reached"),
    retryAfterSeconds: Schema.NullOr(Schema.Number),
  }),
]);
export const BoatProblem = readUnknownAs(KnownBoatProblem, { reason: "unexpected-answer" });
export type BoatProblem = typeof BoatProblem.Type;

export const BoatAccountStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("no-key") }),
  Schema.Struct({ status: Schema.Literal("ready"), account: BoatAccount }),
  Schema.Struct({ status: Schema.Literal("unavailable"), problem: BoatProblem }),
]);
export type BoatAccountStatus = typeof BoatAccountStatus.Type;

export const BoatAccountInput = Schema.Struct({
  /** Reads the account with this key, which is not saved, instead of the saved one. */
  apiKey: Schema.optionalKey(Schema.Union([Schema.RedactedFromValue(BoatApiKey), SecretReference])),
});
export type BoatAccountInput = typeof BoatAccountInput.Type;
