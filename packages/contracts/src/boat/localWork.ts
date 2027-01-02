import * as Schema from "effect/Schema";

import { EnvironmentId, GitRefName, NonNegativeInt, ProjectId, ThreadId } from "../baseSchemas.ts";

/** How many paths each list of `BoatLocalWork` names. The likely secrets, such as `.env`, come first. */
export const BOAT_LOCAL_WORK_MAX_PATHS = 20;

const LIKELY_SECRET =
  /(^|\/)(\.env[^/]*|id_[^/]*|[^/]*(secret|credential)[^/]*|[^/]*\.(pem|key))$/i;
export const isLikelySecret = (path: string) => LIKELY_SECRET.test(path);

export const BoatReadLocalWorkInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
  /** The draft's base branch, or null for what the project's folder has checked out. */
  baseRef: Schema.NullOr(GitRefName),
});
export type BoatReadLocalWorkInput = typeof BoatReadLocalWorkInput.Type;

/**
 * What the base has and GitHub lacks, as of the checkout's last fetch, or what a send took of it.
 */
export const BoatLocalWork = Schema.Struct({
  /** The branch the preview resolved for an explicit base, including a literal remote prefix. */
  selectedBranch: Schema.optionalKey(GitRefName),
  unborn: Schema.optionalKey(Schema.Boolean),
  folder: Schema.optionalKey(Schema.Struct({ files: NonNegativeInt, bytes: NonNegativeInt })),
  folderRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
  commits: NonNegativeInt,
  /**
   * The folder that has the base checked out, whose files the rest is about. Null when none has, and
   * then only commits can go along.
   */
  checkout: Schema.NullOr(Schema.String),
  /** For a send 0 also when it was asked to leave the uncommitted part. The same for untracked ones. */
  changedFiles: NonNegativeInt,
  untrackedFiles: NonNegativeInt,
  /** The first of the untracked files, so the user can check what went along. */
  untrackedPaths: Schema.Array(Schema.String),
  /**
   * Files with an unresolved merge conflict. With any, a send that asks for the uncommitted part is
   * refused.
   */
  conflictedFiles: NonNegativeInt,
  /**
   * Whether the checkout is in a merge that nobody committed yet, also with every conflict resolved.
   * It counts as a conflict.
   */
  hasUnfinishedMerge: Schema.Boolean,
  /**
   * The base's branch on GitHub, which a send without `localWork` can start from. Null if GitHub has
   * none, and for a base that is not a local branch.
   */
  githubBranch: Schema.NullOr(Schema.String),
  /** What the VM does not get. */
  leftBehind: Schema.Struct({
    more: Schema.optionalKey(Schema.Boolean),
    /** Does not count an ignored folder or what is in it. */
    ignoredFiles: NonNegativeInt,
    ignoredPaths: Schema.Array(Schema.String),
    /**
     * Changed Git LFS files, for a send only. The VM has their pointers, and their contents if
     * those were pushed.
     */
    lfsPaths: Schema.Array(Schema.String),
    /** Changed submodules, and repositories inside this one that it does not track. */
    submodulePaths: Schema.Array(Schema.String),
  }),
});
export type BoatLocalWork = typeof BoatLocalWork.Type;

export const BoatLocalWorkInput = Schema.Struct({
  /** Also takes changed and untracked files. Commits that GitHub lacks always go along. */
  includeUncommitted: Schema.Boolean,
  transferFrom: Schema.optionalKey(EnvironmentId),
  /**
   * True when only an unfinished merge keeps the uncommitted part here. A discard gives it back, so
   * that the message takes that part along once the merge is done.
   */
  wantsUncommitted: Schema.optionalKey(Schema.Boolean),
  /** GitHub has no such branch, so a failed transfer cannot go on from there. */
  notOnGitHub: Schema.optionalKey(Schema.Boolean),
});
export type BoatLocalWorkInput = typeof BoatLocalWorkInput.Type;
