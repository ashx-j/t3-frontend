import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "../baseSchemas.ts";
import { BoatThreadWork } from "./threadCopy.ts";
import { readUnknownAs } from "./unknown.ts";

/** Which project a cloud thread belongs to, until the user deletes the thread. */
export const BoatThreadSource = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectId: ProjectId,
  /** Omitted for a project on the starter. */
  projectEnvironmentId: Schema.optionalKey(EnvironmentId),
  diskKeptUntil: Schema.optionalKey(IsoDateTime),
  source: Schema.Literals(["github", "empty", "files"]),
  /** For a Git project sent as files. Absent for a plain folder. */
  baseCommit: Schema.optionalKey(Schema.String),
  /** `<owner>/<repository>` on GitHub. */
  repository: Schema.optionalKey(Schema.String),
});
export type BoatThreadSource = typeof BoatThreadSource.Type;

export const BoatServeThreadWorkInput = Schema.Struct({
  threadId: ThreadId,
  mode: Schema.Literals(["branch", "folder"]),
});
export type BoatServeThreadWorkInput = typeof BoatServeThreadWorkInput.Type;

export const BoatGetThreadWorkInput = Schema.Struct({
  ...BoatServeThreadWorkInput.fields,
  environmentId: EnvironmentId,
  /**
   * A project on the starter, which checks it before the VM wakes. `boat.takeThreadWork` then makes the
   * branch there. Omit for a transfer to another machine.
   */
  destinationProjectId: Schema.optionalKey(ProjectId),
  destinationHome: Schema.optionalKey(Schema.Literal(true)),
  repository: Schema.String,
});
export type BoatGetThreadWorkInput = typeof BoatGetThreadWorkInput.Type;

const FetchedWork = {
  /** When the VM prepared it. */
  savedAt: IsoDateTime,
  /** When the last run ended, as in the copy that the VM makes at its stop. */
  endedAt: Schema.NullOr(IsoDateTime),
  work: BoatThreadWork,
};

const WorkTry = {
  tryId: Schema.String.check(Schema.isPattern(/^result-[a-f0-9-]{36}$/)),
  token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  /** What the download and the files that it adds to a checkout take on the disk. The VM measured it. */
  bytes: NonNegativeInt,
};

export const BoatServedThreadWork = Schema.Struct({
  ...FetchedWork,
  repository: Schema.String,
  title: Schema.String,
  /** Null when there is nothing for a branch. `work.leftOut` can still have entries. */
  served: Schema.NullOr(Schema.Struct(WorkTry)),
});
export type BoatServedThreadWork = typeof BoatServedThreadWork.Type;

/** What one try of the script on the project's machine needs. */
export const BoatThreadWorkTicket = Schema.Struct({
  /** For Git projects sent as files, the starter pins the branch to the sent history. */
  baseCommit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
  unbornFolder: Schema.optionalKey(Schema.String),
  ...WorkTry,
  url: Schema.String,
  name: Schema.String,
});
export type BoatThreadWorkTicket = typeof BoatThreadWorkTicket.Type;

export const BoatCreateThreadBranchInput = Schema.Struct({
  /** Omitted when the user chose an earlier copy. */
  expectedFingerprint: BoatThreadWork.fields.fingerprint,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A project on this server whose folder is a checkout of the thread's repository. */
  projectId: ProjectId,
});
export type BoatCreateThreadBranchInput = typeof BoatCreateThreadBranchInput.Type;

export const BoatCreateThreadBranchResult = Schema.Struct({
  fingerprint: BoatThreadWork.fields.fingerprint,
  branch: Schema.String,
  /** False when an earlier call made it. It then still has the work, and what the user added. */
  created: Schema.Boolean,
  /** When the VM saved this work. */
  savedAt: IsoDateTime,
});
export type BoatCreateThreadBranchResult = typeof BoatCreateThreadBranchResult.Type;

export const BoatGetThreadWorkResult = Schema.Struct({
  ...FetchedWork,
  /** Null when there is nothing for a branch. The VM drops it after 10 minutes without traffic. */
  ticket: Schema.NullOr(BoatThreadWorkTicket),
});
export type BoatGetThreadWorkResult = typeof BoatGetThreadWorkResult.Type;

/** After `boat.getThreadWork` with a `destinationProjectId`. */
export const BoatTakeThreadWorkInput = Schema.Struct({ tryId: WorkTry.tryId });
export type BoatTakeThreadWorkInput = typeof BoatTakeThreadWorkInput.Type;

export const BoatSkippedFiles = Schema.Struct({
  count: NonNegativeInt,
  paths: Schema.Array(Schema.String),
});

export const BoatTakeThreadWorkResult = Schema.Union([
  Schema.Struct({
    branch: BoatCreateThreadBranchResult.fields.branch,
    created: BoatCreateThreadBranchResult.fields.created,
  }),
  Schema.Struct({
    folder: Schema.String,
    created: Schema.Boolean,
    skipped: Schema.optionalKey(BoatSkippedFiles),
  }),
]);
export type BoatTakeThreadWorkResult = typeof BoatTakeThreadWorkResult.Type;

export const BoatThreadBranchFailure = readUnknownAs(
  Schema.Union([
    Schema.Struct({
      reason: Schema.Literals([
        /** GitHub has all of it, or this server knows of none. */
        "no-work",
        /** The project's machine or the starter lost the VM on the way. */
        "network",
        /** The VM could not read its checkout. */
        "unreadable",
        "no-space",
        /** 100 branches have the name already, or somebody took it at the same moment. */
        "branch-exists",
        "folder-exists",
        "folder-write",
        "terminal-denied",
        "terminal-unavailable",
        "git-outdated",
        /** Windows opens no terminal in such a folder. */
        "path-too-long",
        /** The VM has an older T3 Code. */
        "route-missing",
        "write-denied",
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
      case "network":
        return "The connection to the cloud VM broke. Try again.";
      case "unreadable":
        return "The cloud VM could not read its checkout.";
      case "no-space":
        return "The project's machine has too little free disk space.";
      case "folder-exists":
        return "This folder already exists.";
      case "folder-write":
        return "Could not create the folder on this machine.";
      case "branch-exists":
        return "The name of the branch is taken.";
      case "terminal-denied":
        return "This needs permission to use terminals on the project's machine.";
      case "terminal-unavailable":
        return "The project's machine opened no terminal.";
      case "git-outdated":
        return "The project's machine needs Git 2.31 or newer.";
      case "path-too-long":
        return "The path of the project's folder is longer than 240 characters.";
      case "route-missing":
        return "The cloud VM has a T3 Code that cannot hand over its work.";
      case "write-denied":
        return "This needs permission to create branches on this machine.";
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
