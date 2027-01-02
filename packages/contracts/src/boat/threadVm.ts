import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ProjectId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProjectScript } from "../project.ts";
import { BoatProblem } from "./account.ts";
import { readUnknownAs } from "./unknown.ts";

const GITHUB_REPOSITORY_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_-]*\/(?!\.{1,2}(?:\.git)?$)(?!\.git$)[A-Za-z0-9._-]+$/;

export const BoatGitHubRepositoryUrl = Schema.String.check(
  Schema.isMaxLength(300),
  Schema.isPattern(GITHUB_REPOSITORY_URL, {
    expected: "https://github.com/<owner>/<repository> without credentials",
  }),
);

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
  Schema.Struct({
    reason: Schema.Literal("project-failed"),
    message: Schema.String,
    githubAccess: Schema.optionalKey(Schema.Literal(true)),
    /** The machine that has the project lost its folder, so it cannot send the files instead. */
    folderGone: Schema.optionalKey(Schema.Literal(true)),
    repositoryUrl: Schema.optionalKey(BoatGitHubRepositoryUrl),
  }),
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

const isPathInsideCheckout = (path: string) =>
  !path.includes("\\") &&
  !path.includes("\0") &&
  path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");

export const BoatCheckoutSubdirectory = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.makeFilter(isPathInsideCheckout, {
    expected: "a relative path inside the checkout, with / between its folders",
  }),
);

export const BOAT_GITHUB_URL = "https://boat.dev/dashboard?tab=environment";

const ProjectDetails = {
  /** Absent for an address or an empty folder supplied by an agent. */
  environmentId: Schema.optionalKey(EnvironmentId),
  title: TrimmedNonEmptyString,
  scripts: Schema.optionalKey(Schema.Array(ProjectScript)),
};

export const BoatThreadProject = Schema.Union([
  Schema.Struct({
    ...ProjectDetails,
    source: Schema.Literal("github"),
    repositoryUrl: BoatGitHubRepositoryUrl,
    subdirectory: Schema.optionalKey(Schema.NullOr(BoatCheckoutSubdirectory)),
  }),
  Schema.Struct({ ...ProjectDetails, source: Schema.Literal("empty") }),
  Schema.Struct({
    ...ProjectDetails,
    source: Schema.Literal("files"),
    originalFolder: Schema.optionalKey(Schema.String),
    subdirectory: Schema.optionalKey(Schema.NullOr(BoatCheckoutSubdirectory)),
  }),
]);
export type BoatThreadProject = typeof BoatThreadProject.Type;

export const BoatStartThreadVmInput = Schema.Struct({
  /**
   * The id the VM's server will answer under, made up by the caller. It is also in Boat's idempotency
   * key, so a repeated call finds the same VM, also after a failure or a restart of this server.
   */
  environmentId: EnvironmentId,
  /** The project keeps this id on the VM. */
  projectId: ProjectId,
  /** Omit for a project on this server, including its No project. */
  project: Schema.optionalKey(BoatThreadProject),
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
