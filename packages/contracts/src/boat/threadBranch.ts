import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ProjectId, ThreadId } from "../baseSchemas.ts";
import { readUnknownAs } from "./unknown.ts";

export const BoatCreateThreadBranchInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A project on this server whose folder is a checkout of the thread's repository. */
  projectId: ProjectId,
});
export type BoatCreateThreadBranchInput = typeof BoatCreateThreadBranchInput.Type;

export const BoatCreateThreadBranchResult = Schema.Struct({
  branch: Schema.String,
  /** False when an earlier call made it. It then still has the work, and what the user added. */
  created: Schema.Boolean,
  /** When the VM saved this work. */
  savedAt: IsoDateTime,
});
export type BoatCreateThreadBranchResult = typeof BoatCreateThreadBranchResult.Type;

export const BoatThreadBranchFailure = readUnknownAs(
  Schema.Union([
    Schema.Struct({
      reason: Schema.Literals([
        /** GitHub has all of it, or this server knows of none. */
        "no-work",
        /** It is too large, or the VM could not read it. */
        "only-on-vm",
        /** Boat did not give it now. Another try can work. */
        "not-here-yet",
        "project-not-found",
        /** The project's folder is no checkout of the thread's repository. */
        "other-repository",
        /** The work builds on a commit that neither the checkout nor GitHub has any more. */
        "base-missing",
        /**
         * The checkout knows so little of GitHub's branches that T3 cannot tell the work from the rest.
         * It works after a `git fetch` there.
         */
        "checkout-behind",
        /** The checkout lacks a commit, and GitHub did not answer or refused the sign-in. */
        "github-unreachable",
        /** The checkout is a partial clone, and Git needs a file that it lacks to read the work. */
        "partial-clone",
        /** The VM's file is damaged, too large or holds something that Git calls unsafe. */
        "not-accepted",
        /** Only a newer server knows this one. */
        "unknown",
      ]),
    }),
    /** Git's own words, in English. */
    Schema.Struct({ reason: Schema.Literal("git-failed"), message: Schema.String }),
  ]),
  { reason: "unknown" },
);
export type BoatThreadBranchFailure = typeof BoatThreadBranchFailure.Type;

/** No branch was made, and the checkout is as it was. */
export class BoatThreadBranchError extends Schema.TaggedError<BoatThreadBranchError>()(
  "BoatThreadBranchError",
  { failure: BoatThreadBranchFailure, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    const { failure } = this;
    switch (failure.reason) {
      case "no-work":
        return "This thread has no work that GitHub lacks.";
      case "only-on-vm":
        return "Only the cloud VM has this thread's work. Wake it to get the work.";
      case "not-here-yet":
        return "Boat did not give this thread's work. Try again.";
      case "project-not-found":
        return "This project does not exist.";
      case "other-repository":
        return "This project is not a checkout of the thread's repository.";
      case "base-missing":
        return "The work builds on a commit that GitHub no longer has.";
      case "checkout-behind":
        return "This checkout is too far behind GitHub. Fetch in it first, then try again.";
      case "github-unreachable":
        return "The checkout lacks a commit that the work builds on, and GitHub did not give it.";
      case "partial-clone":
        return "This checkout is a partial clone and lacks files that the work builds on.";
      case "not-accepted":
        return "The file with this thread's work is too large, damaged or not safe.";
      case "git-failed":
        return `Git could not make the branch: ${failure.message}`;
      case "unknown":
        return "The branch could not be made.";
    }
  }
}
