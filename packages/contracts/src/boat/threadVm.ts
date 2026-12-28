import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ProjectId } from "../baseSchemas.ts";
import { BoatProblem } from "./account.ts";
import { readUnknownAs } from "./unknown.ts";

export const KnownBoatThreadVmFailure = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("boat"), problem: BoatProblem }),
  Schema.Struct({
    reason: Schema.Literals([
      "project-not-found",
      "project-not-on-github",
      "template-missing",
      "template-outdated",
      /** The VM or its T3 Code did not come up. */
      "vm-failed",
      "timed-out",
    ]),
  }),
  /** The VM could not get the project. `message` is its sentence for the user, in English. */
  Schema.Struct({ reason: Schema.Literal("project-failed"), message: Schema.String }),
]);
export const BoatThreadVmFailure = readUnknownAs(KnownBoatThreadVmFailure, { reason: "vm-failed" });
export type BoatThreadVmFailure = typeof BoatThreadVmFailure.Type;

/** A VM that this server started for a thread since the server itself started. */
export const BoatThreadVm = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  state: readUnknownAs(
    Schema.Union([
      Schema.Struct({ phase: Schema.Literals(["starting", "booting", "cloning", "ready"]) }),
      Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadVmFailure }),
    ]),
    { phase: "booting" },
  ),
});
export type BoatThreadVm = typeof BoatThreadVm.Type;

export const BoatStartThreadVmInput = Schema.Struct({
  /**
   * The id the VM's server will answer under, made up by the caller. It is also in Boat's idempotency
   * key, so a repeated call finds the same VM, also after a failure or a restart of this server.
   */
  environmentId: EnvironmentId,
  /** The project on this server. It has the same id on the VM. */
  projectId: ProjectId,
});
export type BoatStartThreadVmInput = typeof BoatStartThreadVmInput.Type;

/** A thread VM on the Boat account, whichever machine started it. Boat says this, not the VM. */
export const BoatThreadVmPower = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * `awake` also while it starts or wakes. `stopping` and `asleep` VMs do not answer. Boat lost
   * contact with a `failed` VM or could not start it. A wake can repair that and loses what was
   * written since Boat's last snapshot, so only wake it when the user asks. A `lost` VM can never
   * start again.
   */
  power: Schema.Literals(["awake", "stopping", "asleep", "failed", "lost"]),
  /** When the next timer of an `asleep` VM is due, which wakes it. Else null. */
  wakesAt: Schema.NullOr(IsoDateTime),
});
export type BoatThreadVmPower = typeof BoatThreadVmPower.Type;

/**
 * The answer can be a few seconds old. A VM that is not in it was deleted, or Boat has not made it
 * yet: `boat.subscribe` has those that this server is starting.
 */
export const BoatReadThreadVmsResult = Schema.Array(BoatThreadVmPower);
export type BoatReadThreadVmsResult = typeof BoatReadThreadVmsResult.Type;

/** False unless the user accepts what a wake of a `failed` VM loses. */
const repairs = Schema.Boolean;

export const BoatWakeThreadVmInput = Schema.Struct({ environmentId: EnvironmentId, repairs });
export type BoatWakeThreadVmInput = typeof BoatWakeThreadVmInput.Type;

export const BoatPairThreadVmInput = Schema.Struct({ environmentId: EnvironmentId, repairs });
export type BoatPairThreadVmInput = typeof BoatPairThreadVmInput.Type;

/** `pairingUrl` holds a one-time code that gives full access to the VM. Never log it. */
export const BoatPairThreadVmResult = Schema.Struct({ pairingUrl: Schema.String });
export type BoatPairThreadVmResult = typeof BoatPairThreadVmResult.Type;

export class BoatThreadVmError extends Schema.TaggedError<BoatThreadVmError>()(
  "BoatThreadVmError",
  { failure: BoatThreadVmFailure },
) {
  override get message(): string {
    return this.failure.reason === "project-failed"
      ? this.failure.message
      : `The cloud thread's VM is not available (${this.failure.reason}).`;
  }
}
