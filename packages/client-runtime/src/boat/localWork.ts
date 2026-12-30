import {
  BOAT_LOCAL_WORK_MAX_PATHS,
  type BoatLocalWork,
  isLikelySecret,
} from "@t3tools/contracts/boat/localWork";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type {
  VcsListRefsResult,
  VcsRefreshStatusResult,
  VcsStatusResult,
} from "@t3tools/contracts/git";
import type { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import type { LocalWorkChoice } from "./cloudDraft.ts";

export type ProjectWork = BoatLocalWork & {
  readonly changedPaths?: ReadonlyArray<string>;
  readonly detachedHead?: string;
  /** No folder has the base checked out. Nothing tells how many commits GitHub lacks. */
  readonly onlyCommits?: boolean;
  readonly notOnGitHub?: boolean;
};

export const githubRemote = (identity: RepositoryIdentity | null | undefined) =>
  identity?.origin ? "origin" : (identity?.locator.remoteName ?? "origin");

export const projectBase = (base: string | null, remote: string) =>
  base?.startsWith(remote + "/") ? base.slice(remote.length + 1) : base;

/** Names what is checked out. Before 0.1.17 a server only tells whether any ref has moved, or nothing. */
export function commitOf({ headSha, refName, refsDigest }: VcsRefreshStatusResult) {
  const commit = headSha ?? refsDigest;
  return commit && refName ? `${refName} ${commit}` : null;
}

export function projectLocalWork(
  status: VcsStatusResult | null,
  base: string | null,
  cwd: string,
  refs: VcsListRefsResult | null,
  remote: string,
  files = false,
): ProjectWork | null {
  if (!status?.isRepo) return null;
  const branch = projectBase(base, remote) ?? status.refName;
  const local = refs?.refs.find((ref) => !ref.isRemote && ref.name === branch);
  const upstreamIsGitHub = local?.upstreamRef === "refs/remotes/" + remote + "/" + branch;
  const listsGitHub = refs?.refs.some((ref) => ref.isRemote && ref.name === remote + "/" + branch);
  const remoteOnly =
    branch && branch !== status.refName && !local && refs?.nextCursor === null && listsGitHub;
  const onlyCommits = !!local && branch !== status.refName && local.worktreePath === null;
  if (!remoteOnly && !onlyCommits && branch !== status.refName) return null;
  const tracksGitHub = status.hasUpstream && local?.current && upstreamIsGitHub;
  const notOnGitHub =
    branch === null || (refs?.nextCursor === null && !upstreamIsGitHub && !listsGitHub);
  const elsewhere = remoteOnly || onlyCommits;
  const { workingTree, hasWorkingTreeChanges } = status;
  const count = elsewhere ? 0 : (workingTree.fileCount ?? workingTree.files.length);
  if (!elsewhere && hasWorkingTreeChanges && !count) return null;
  const excluded: string[] = [];
  const included: string[] = [];
  for (const { path } of elsewhere ? [] : workingTree.files) {
    if (/(^|\/)\.env(\.[^/]*)?(\/|$)/i.test(path)) excluded.push(path);
    else included.push(path);
  }
  // Official servers list paths without saying which files are new.
  const changedPaths = included
    .sort((a, b) => Number(isLikelySecret(b)) - Number(isLikelySecret(a)))
    .slice(0, BOAT_LOCAL_WORK_MAX_PATHS);
  return {
    ...(files && !status.headSha && refs?.refs.length === 0 && { unborn: true }),
    ...(branch === null && status.headSha && { detachedHead: status.headSha }),
    ...(onlyCommits && { onlyCommits }),
    ...(notOnGitHub && { notOnGitHub }),
    checkout: elsewhere ? null : (workingTree.rootPath ?? cwd),
    commits: !files && tracksGitHub ? status.aheadCount : 0,
    githubBranch: files
      ? null
      : remoteOnly || tracksGitHub || (onlyCommits && listsGitHub)
        ? branch
        : null,
    changedFiles: Math.max(0, count - excluded.length),
    changedPaths,
    untrackedFiles: 0,
    untrackedPaths: [],
    conflictedFiles: 0,
    hasUnfinishedMerge: false,
    leftBehind: {
      ignoredFiles: excluded.length,
      ignoredPaths: excluded.slice(0, BOAT_LOCAL_WORK_MAX_PATHS),
      lfsPaths: [],
      submodulePaths: [],
    },
  };
}

export const uncommittedFiles = ({ changedFiles, untrackedFiles }: BoatLocalWork) =>
  changedFiles + untrackedFiles;

/** Whether GitHub lacks something of the base that a VM could get. */
export const hasLocalWork = (work: BoatLocalWork) => work.commits > 0 || uncommittedFiles(work) > 0;

/** Whether an unfinished merge keeps the uncommitted changes here. The VM would not know about it. */
export const keepsChangesHere = ({ conflictedFiles, hasUnfinishedMerge }: BoatLocalWork) =>
  conflictedFiles > 0 || hasUnfinishedMerge;

export const takesUncommitted = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  choice === "all" && !keepsChangesHere(work);

/** How many commits and files go along. */
export const countTaken = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  (choice === "none" ? 0 : work.commits) +
  (takesUncommitted(work, choice) ? uncommittedFiles(work) : 0);

/** Whether a message takes something along, as far as the checkout tells. */
export const goesAlong = (work: ProjectWork | null, choice: LocalWorkChoice) =>
  choice !== "none" && (!work || !!work.onlyCommits || countTaken(work, choice) > 0);

/** How much goes along, and of how much if something stays behind. */
export function localWorkCount(work: BoatLocalWork, choice: LocalWorkChoice): string {
  const taken = countTaken(work, choice);
  const all = work.commits + uncommittedFiles(work);
  return taken === all ? `${all}` : `${taken}/${all}`;
}

/** Whether a new file goes along that may hold a secret. */
export const takesLikelySecret = (work: ProjectWork, choice: LocalWorkChoice) =>
  takesUncommitted(work, choice) && (work.changedPaths ?? work.untrackedPaths).some(isLikelySecret);

export const withoutChangesText = (changes: number, resolve: M = mSource) =>
  resolve(
    msg`${plural(
      { changes },
      {
        one: part`Without ${{ changes }} change`,
        other: part`Without ${{ changes }} changes`,
      },
    )}`,
  );

/** What goes along and what does not, in one short line. */
export function localWorkText(
  work: BoatLocalWork,
  choice: LocalWorkChoice,
  resolve: M = mSource,
): string {
  const { commits } = work;
  if (choice === "none" && commits > 0) return resolve(msg("Without local work"));
  const changes = uncommittedFiles(work);
  if (changes === 0) {
    return resolve(
      msg`${plural(
        { commits },
        {
          one: part`With ${{ commits }} commit`,
          other: part`With ${{ commits }} commits`,
        },
      )}`,
    );
  }
  const withChanges = takesUncommitted(work, choice);
  if (commits === 0) {
    return withChanges
      ? resolve(
          msg`${plural(
            { changes },
            {
              one: part`With ${{ changes }} change`,
              other: part`With ${{ changes }} changes`,
            },
          )}`,
        )
      : withoutChangesText(changes, resolve);
  }
  return withChanges
    ? resolve(
        msg`With ${plural(
          { changes },
          { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
        )}, ${plural(
          { commits },
          { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
        )}`,
      )
    : resolve(
        msg`With ${plural(
          { commits },
          { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
        )}, without ${plural(
          { changes },
          { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
        )}`,
      );
}

export function folderRepositoryNames(paths: ReadonlyArray<string> | undefined, resolve: M) {
  return paths
    ?.map((path) => (path === "." ? resolve(msg("This thread’s folder")) : path))
    .join(", ");
}

export function localFolderHistoryText(work: BoatLocalWork, resolve: M = mSource) {
  const paths = folderRepositoryNames(work.folderRepositories, resolve);
  return paths
    ? resolve(msg`Git history stays on your machine for these folders: ${{ paths }}`)
    : null;
}

export function sentFolderText(count: number, isMove: boolean, resolve: M = mSource) {
  const amount = resolve(
    msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`,
  );
  return isMove ? `${resolve(msg("The conversation"))} · ${amount}` : amount;
}

/** What a send took along, and the files whose contents the VM lacks. Null when there was nothing. */
export function sentLocalWorkText(
  work: BoatLocalWork,
  isMove: boolean,
  resolve: M = mSource,
): string | null {
  if (work.folder) {
    const taken = sentFolderText(work.folder.files, isMove, resolve);
    const { ignoredPaths, submodulePaths, more } = work.leftBehind;
    const [first, second] = [...ignoredPaths, ...submodulePaths];
    if (!first) return taken;
    return `${taken} · ${resolve(msg("Excluded files"))}: ${first}${second || more ? "…" : ""}`;
  }
  const taken = hasLocalWork(work) ? localWorkText(work, "all", resolve) : null;
  const files = work.leftBehind.lfsPaths.length;
  if (files === 0)
    return (
      taken ??
      (work.leftBehind.more || work.leftBehind.ignoredFiles || work.leftBehind.submodulePaths.length
        ? resolve(msg("Stayed on your machine"))
        : null)
    );
  const left = resolve(
    msg`${plural(
      { files },
      {
        one: part`The contents of ${{ files }} Git LFS file stay here`,
        other: part`The contents of ${{ files }} Git LFS files stay here`,
      },
    )}`,
  );
  return taken === null ? left : `${taken}. ${left}.`;
}

type Failure = BoatThreadSendError["failure"];

/** Whether the machine refused the message for its project or local work, before it took it. */
export function isLocalWorkRefusal({ reason }: Failure): boolean {
  switch (reason) {
    case "project-not-found":
    case "project-not-on-github":
    case "no-commit-on-github":
    case "local-work-conflicts":
    case "local-work-too-large":
    case "local-work-unreadable":
      return true;
    default:
      return false;
  }
}

/** With how much less the refused message can go. Null when it cannot. */
export function smallerLocalWork(
  failure: Failure,
  askedForUncommitted: boolean,
):
  | { readonly choice: "commits" }
  | { readonly choice: "none"; readonly githubBranch: string }
  | null {
  switch (failure.reason) {
    case "local-work-conflicts":
      return { choice: "commits" };
    case "no-commit-on-github":
    case "local-work-too-large":
    case "local-work-unreadable": {
      const canHelp =
        failure.reason === "local-work-too-large"
          ? failure.hasUncommitted
          : failure.reason === "local-work-unreadable";
      if (askedForUncommitted && canHelp) return { choice: "commits" };
      const { githubBranch } = failure;
      return githubBranch === null ? null : { choice: "none", githubBranch };
    }
    default:
      return null;
  }
}
