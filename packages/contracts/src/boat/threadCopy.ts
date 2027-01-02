import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ThreadGroup } from "../orchestrationV2.ts";
import { BoatProblem } from "./account.ts";
import { readUnknownAs } from "./unknown.ts";

/**
 * What a cloud thread's checkout has and GitHub lacks: the commits of its branch, and its uncommitted
 * and new files. Without what the user sent along with the thread. Ignored files only show in `leftOut`.
 */
export const BoatThreadWork = Schema.Struct({
  /** Identifies the commits and file tree in the summary, excluding what stayed on the VM. */
  fingerprint: Schema.optionalKey(Schema.String),
  /** Identifies the result of a direct fetch when the stop cannot include all the files. */
  resultFingerprint: Schema.optionalKey(Schema.String),
  state: readUnknownAs(
    Schema.Literals([
      /** GitHub has all of the checkout's branch. `leftOut` can still have entries. */
      "none",
      /** This server has it, and `boat.createThreadBranch` makes a branch of it. */
      "saved",
      /** The VM saved it, and this server could not get it yet. It tries again, also in that call. */
      "coming",
      /** Only the VM has it. */
      "too-large",
      /** The VM could not read its checkout, so there may be something. */
      "unreadable",
    ]),
    "unreadable",
  ),
  /**
   * When the VM saved the work that this server has. Null when it has none. In a state other than
   * `saved` it is an earlier version, of which `boat.createThreadBranch` makes a branch as well. With
   * `none` it can be work that `leftOut` names now.
   */
  savedAt: Schema.NullOr(IsoDateTime),
  /** The VM's branch, or null when none was checked out. */
  branch: Schema.NullOr(Schema.String),
  commits: NonNegativeInt,
  /** Changed and new files that no commit has. They arrive as one more commit. */
  uncommittedFiles: NonNegativeInt,
  /** All of it, commits included. */
  changedFiles: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  /** The first few repositories saved without history, including a shallow checkout at the root. */
  folderRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What only the VM has. */
  leftOut: Schema.Array(
    Schema.Struct({
      reason: readUnknownAs(
        Schema.Literals([
          /** Files in a plain folder. */
          "files",
          "unreadable",
          "too-large",
          /** Files with a merge conflict that is not resolved. */
          "conflict",
          /** A merge that is not committed. Its files travel, and that they come from a merge does not. */
          "merge",
          "submodule",
          /** A repository inside the checkout that is no submodule. */
          "nested-repository",
          /** The contents of files in Git LFS, or uncommitted changes to such files. */
          "lfs",
          /** Uncommitted changes to files that another Git filter converts, as with git-crypt. */
          "filter",
          /** Versions of files that were staged before the files changed again. */
          "staged",
          /** Other checkouts of the repository with uncommitted changes. `paths` has their folders. */
          "other-worktrees",
          /**
           * Commits on other branches, or in another checkout without a branch. `count` counts the
           * commits and `paths` is empty.
           */
          "other-branches",
          "stash",
          /**
           * What Git ignores in the thread's checkout. A folder counts as one and its path ends with a
           * slash. Almost every VM has some, such as `node_modules/`, and `.env` files are here too.
           */
          "ignored",
          /** Only a newer server knows this one. */
          "other",
        ]),
        "other",
      ),
      count: NonNegativeInt,
      /** The first few. */
      paths: Schema.Array(Schema.String),
    }),
  ),
});
export type BoatThreadWork = typeof BoatThreadWork.Type;

/** How many copies `boat.subscribeThreadCopies` lists. `boat.readThreadCopies` has all of them. */
export const BOAT_LISTED_COPIES = 100;

export const MAX_STORED_FILE_WORK_BYTES = 200 * 1024 * 1024;
export const BoatStoredFile = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  savedAt: IsoDateTime,
});
export type BoatStoredFile = typeof BoatStoredFile.Type;

export const BoatStorageOrigin = Schema.Struct({
  owner: BoatStoredFile.fields.sha256,
  sandboxId: Schema.String,
  address: Schema.NullOr(Schema.String),
});
export type BoatStorageOrigin = typeof BoatStorageOrigin.Type;

/**
 * This server's copy of a cloud thread, which its VM made before it stopped. Read it with the
 * `peerLinks.` calls that read a linked environment's thread. They wake nothing.
 */
export const BoatThreadCopy = Schema.Struct({
  origin: Schema.optionalKey(BoatStorageOrigin),
  storageHost: Schema.optionalKey(EnvironmentId),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** The snapshot that `peerLinks.subscribeThread` sends has the same one, if it comes from this copy. */
  copyId: Schema.String,
  isReadable: Schema.optionalKey(Schema.Boolean),
  workPartial: Schema.optionalKey(Schema.Boolean),
  previousConversation: Schema.optionalKey(BoatStoredFile),
  previousWork: Schema.optionalKey(BoatStoredFile),
  workHash: Schema.optionalKey(Schema.String),
  diskKeptUntil: Schema.optionalKey(IsoDateTime),
  title: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  projectEnvironmentId: Schema.optionalKey(EnvironmentId),
  source: Schema.optionalKey(Schema.Literals(["github", "empty", "files"])),
  /** `<owner>/<repository>` on GitHub, empty for a folder. */
  repository: Schema.String,
  /** How the last run ended. `unfinished` waits for the user, a timer or a usage limit. */
  outcome: readUnknownAs(
    Schema.Literals([
      "completed",
      "failed",
      "interrupted",
      "cancelled",
      "unfinished",
      /** The thread has no run, or only a newer server knows this one. */
      "none",
    ]),
    "none",
  ),
  /** The thread has a question or an approval that only the user can answer. */
  needsAnswer: Schema.Boolean,
  /** When the last run ended. Null when it did not end. */
  endedAt: Schema.NullOr(IsoDateTime),
  /** When the user started the thread. Absent when this version cannot read what the VM wrote. */
  createdAt: ForwardCompatibleOptional(IsoDateTime),
  /**
   * The next eight are as in the thread's shell when the VM made the copy. One is absent when this
   * version cannot read what the VM wrote. Null means that the thread is not archived, and so on.
   */
  modelSelection: ForwardCompatibleOptional(ModelSelection),
  archivedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  settledAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  snoozedUntil: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  snoozedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  lastVisitedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  pinnedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  group: ForwardCompatibleOptional(Schema.NullOr(ThreadGroup)),
  savedAt: IsoDateTime,
  /**
   * What only the VM has. Always `tool-output`, `diffs`, `attachments` and `child-threads`. Also
   * `earlier-turns` for a thread that was too long, and `other-threads` when the user started more
   * than one on the VM.
   */
  missing: Schema.Array(Schema.String),
  /**
   * `current`: this is how the thread ended, as far as Boat knew when this server last asked
   * (`askedAt`). After `older` the VM ran on. No VM is ever deleted because of it.
   */
  freshness: readUnknownAs(Schema.Literals(["current", "older", "unknown"]), "unknown"),
  /** Null unless `freshness` is `unknown`. */
  unknownBecause: Schema.Union([
    Schema.Null,
    readUnknownAs(
      Schema.Literals([
        /** The VM is on, so the thread can go on there. */
        "vm-on",
        /** Its last start failed. */
        "vm-failed",
        /** The VM stopped again, and this server has not looked at its disk since. */
        "not-looked",
        /** This server could not get what the VM left at its last stop. It tries again. */
        "look-failed",
        /**
         * What the VM left at its last stop is damaged, or needs another version of T3 Code here. Also
         * when this server could not read its own copy. It gets that again if the VM's disk has it.
         */
        "not-readable",
        /** The VM's disk or its last stop does not show whether the thread went on. */
        "not-proven",
        /** Boat has no such VM, see `disk`. */
        "not-found",
        /** Several VMs have this id, so this server reads none of them. */
        "several-vms",
      ]),
      "not-proven",
    ),
  ]),
  /**
   * `kept` also while the VM runs. Boat deleted the disk of an `expired` one. `not-found` was deleted
   * by hand, or the saved key belongs to another account. Neither of the two can wake.
   */
  disk: readUnknownAs(Schema.Literals(["kept", "expired", "not-found"]), "kept"),
  /** As of `savedAt` of the copy. */
  work: BoatThreadWork,
});
export type BoatThreadCopy = typeof BoatThreadCopy.Type;

const ThreadRef = { environmentId: EnvironmentId, threadId: ThreadId };

const SettlementFields = { copyId: Schema.optionalKey(Schema.String), settled: Schema.Boolean };
export const BoatSetCopySettlement = Schema.Struct({ ...ThreadRef, ...SettlementFields });
export type BoatSetCopySettlement = typeof BoatSetCopySettlement.Type;
export const BoatCopySettlement = Schema.Struct({
  threadId: ThreadId,
  ...SettlementFields,
  at: IsoDateTime,
});

export const BoatReadWorkChunk = Schema.Struct({
  ...ThreadRef,
  savedAt: IsoDateTime,
  offset: NonNegativeInt,
  kind: Schema.optionalKey(
    Schema.Literals(["conversation", "work", "previousConversation", "previousWork"]),
  ),
  sha256: Schema.optionalKey(Schema.String),
});
export type BoatReadWorkChunk = typeof BoatReadWorkChunk.Type;
export const BoatWorkChunk = Schema.Struct({
  sha256: Schema.String,
  bytes: NonNegativeInt,
  data: Schema.String,
});
export type BoatWorkChunk = typeof BoatWorkChunk.Type;

const StorageThread = { ...ThreadRef, origin: BoatStorageOrigin };
export const BoatSyncStorage = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("probe") }),
  Schema.Struct({
    ...StorageThread,
    kind: Schema.Literal("write"),
    sha256: BoatStoredFile.fields.sha256,
    offset: NonNegativeInt,
    data: Schema.String.check(Schema.isMaxLength(700000)),
  }),
  Schema.Struct({
    ...StorageThread,
    kind: Schema.Literal("confirm"),
    copy: BoatThreadCopy,
    settlement: Schema.optionalKey(BoatCopySettlement),
  }),
  Schema.Struct({ ...StorageThread, kind: Schema.Literal("delete") }),
  Schema.Struct({ ...StorageThread, kind: Schema.Literal("adopt"), storageHost: EnvironmentId }),
  Schema.Struct({
    ...StorageThread,
    kind: Schema.Literal("settle"),
    settlement: BoatCopySettlement,
  }),
]);
export type BoatSyncStorage = typeof BoatSyncStorage.Type;
export const BoatStorageReply = Schema.Struct({
  owner: Schema.NullOr(Schema.String),
  received: Schema.optionalKey(Schema.String),
  /** Copies whose files could not be verified or whose corrected metadata is still on its way. */
  pending: Schema.optionalKey(Schema.Array(EnvironmentId)),
});
export type BoatStorageReply = typeof BoatStorageReply.Type;

export const BoatThreadCopies = Schema.Struct({
  confirmedDeletions: Schema.optionalKey(Schema.Array(Schema.Struct(StorageThread))),
  deleted: Schema.optionalKey(Schema.Array(Schema.Struct(ThreadRef))),
  settlements: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, ...BoatCopySettlement.fields })),
  ),
  /** The newest first by `savedAt`. A subscription has `BOAT_LISTED_COPIES` at most. A `sent` one in `sends` can be the same thread. */
  copies: Schema.Array(BoatThreadCopy),
  copyCount: NonNegativeInt,
  olderRevision: Schema.optionalKey(Schema.String),
  /**
   * When Boat last said what the VMs do, which `freshness` and `disk` depend on.
   * Null since the server started without an answer. An old time means that nobody knows by now.
   */
  askedAt: Schema.NullOr(IsoDateTime),
  /**
   * `key-not-allowed` when the saved key lacks `snapshot.read`, else null. Finished threads then stay
   * on their VMs, and everything else works. `Null` is first, because `BoatProblem` reads any value.
   */
  problem: Schema.Union([Schema.Null, BoatProblem]),
});
export type BoatThreadCopies = typeof BoatThreadCopies.Type;

/**
 * `boat.subscribeThreadCopies` sends it at the start and after a change, at most once in 2 seconds.
 * Without `copies` they are as before. Boat is asked every minute at times, and the list is large.
 */
export const BoatThreadCopiesUpdate = Schema.Struct({
  ...BoatThreadCopies.fields,
  copies: Schema.optionalKey(BoatThreadCopies.fields.copies),
});
export type BoatThreadCopiesUpdate = typeof BoatThreadCopiesUpdate.Type;

/** This server could not write to its disk. */
export class BoatThreadCopyError extends Schema.TaggedError<BoatThreadCopyError>()(
  "BoatThreadCopyError",
  { environmentId: EnvironmentId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The copy of the cloud thread could not be updated.";
  }
}
