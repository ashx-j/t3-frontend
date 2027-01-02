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
import { formatBytes } from "@t3tools/shared/formatBytes";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import type { LocalWorkChoice } from "./cloudDraft.ts";

export type ProjectWork = BoatLocalWork & {
  readonly changedPaths?: ReadonlyArray<string>;
  readonly detachedHead?: string;
  readonly commitUnknown?: boolean;
  /** No folder has the base checked out. Nothing tells how many commits GitHub lacks. */
  readonly onlyCommits?: boolean;
  readonly notOnGitHub?: boolean;
};

export const githubRemote = (identity: RepositoryIdentity | null | undefined) =>
  identity?.origin ? "origin" : (identity?.locator.remoteName ?? "origin");

export const projectRefQuery = (base: string | null, remote: string) =>
  base?.startsWith(remote + "/") ? base.slice(remote.length + 1) : base;

/** Undefined means the list cannot rule out a literal local branch with this name. */
export function projectBase(
  base: string | null,
  remote: string,
  current?: string | null,
  refs?: VcsListRefsResult | null,
) {
  if (
    !base?.startsWith(remote + "/") ||
    base === current ||
    refs?.refs.some((ref) => !ref.isRemote && ref.name === base)
  )
    return base;
  return refs?.nextCursor === null ? projectRefQuery(base, remote) : undefined;
}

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
  const branch = projectBase(base ?? status.refName, remote, status.refName, refs);
  if (branch === undefined) return null;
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
    ...(base && branch && { selectedBranch: branch }),
    ...(files &&
      !status.headSha &&
      !elsewhere &&
      !local &&
      (refs?.refs.length === 0 ? { unborn: true } : { commitUnknown: true })),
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

/** Changes on a different branch than the one the project machine confirmed for this draft. */
export function changesElsewhere(work: ProjectWork | null, status: VcsStatusResult | null) {
  if (!work?.selectedBranch || !status?.refName || status.refName === work.selectedBranch)
    return null;
  const count = status.workingTree.fileCount ?? status.workingTree.files.length;
  return count === 0 ? null : { branch: status.refName, count };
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
const countTaken = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  (choice === "none" ? 0 : work.commits) +
  (takesUncommitted(work, choice) ? uncommittedFiles(work) : 0);

/** Whether a message takes something along, as far as the checkout tells. */
export const goesAlong = (work: ProjectWork | null, choice: LocalWorkChoice) =>
  choice !== "none" && (!work || !!work.onlyCommits || countTaken(work, choice) > 0);

/** How much goes along, and of how much if something stays behind. */
function localWorkCount(work: BoatLocalWork, choice: LocalWorkChoice): string {
  const taken = countTaken(work, choice);
  const all = work.commits + uncommittedFiles(work);
  return taken === all ? `${all}` : `${taken}/${all}`;
}

/** Whether a new file goes along that may hold a secret. */
export const takesLikelySecret = (work: ProjectWork, choice: LocalWorkChoice) =>
  takesUncommitted(work, choice) && (work.changedPaths ?? work.untrackedPaths).some(isLikelySecret);

const changesText = (changes: number, resolve: M) =>
  resolve(
    msg`${plural(
      { changes },
      { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
    )}`,
  );

const changesStayText = (changes: number, resolve: M = mSource) =>
  resolve(
    msg`${plural(
      { changes },
      {
        one: part`${{ changes }} change stays behind`,
        other: part`${{ changes }} changes stay behind`,
      },
    )}`,
  );

/** What there is, and what of it stays behind, in one short line. */
export function localWorkText(
  work: BoatLocalWork,
  choice: LocalWorkChoice,
  resolve: M = mSource,
): string {
  const { commits } = work;
  const changes = uncommittedFiles(work);
  const withChanges = takesUncommitted(work, choice);
  if (commits === 0) {
    return withChanges ? changesText(changes, resolve) : changesStayText(changes, resolve);
  }
  if (choice === "none") {
    return changes > 0
      ? resolve(msg("Local work stays behind"))
      : resolve(
          msg`${plural(
            { commits },
            {
              one: part`${{ commits }} commit stays behind`,
              other: part`${{ commits }} commits stay behind`,
            },
          )}`,
        );
  }
  const all = resolve(
    msg`${plural(
      { commits },
      { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
    )}`,
  );
  if (changes === 0) return all;
  return withChanges
    ? `${all}, ${changesText(changes, resolve)}`
    : `${all} · ${changesStayText(changes, resolve)}`;
}

interface WorkNotice {
  readonly tone: "reading" | "unknown" | "secret" | "goes" | "stays";
  readonly label: string;
  /** Instead of the label where that does not fit. */
  readonly count: string | null;
}

/** What the composer says of a draft's local work. Null if there is none and nothing to decide. */
export function localWorkNotice(
  input: {
    /** Null while nobody has read it, or when nobody can. */
    readonly work: ProjectWork | null;
    readonly isReading: boolean;
    readonly choice: LocalWorkChoice;
    /** The changes on another branch than the base. */
    readonly elsewhere: { readonly count: number } | null;
    /** Whether the project has no Git, so that all of its files go. */
    readonly isFolder: boolean;
    readonly isFiles: boolean;
    /** Another machine starts the VM, and what this one says of its branches is all there is. */
    readonly isRemote: boolean;
    /** The name of the project's machine while it is not connected and the thread starts from GitHub. */
    readonly awayMachine: string | null;
  },
  resolve: M = mSource,
): WorkNotice | null {
  const { work, choice, elsewhere, isFiles, isFolder, isReading, awayMachine } = input;
  if (awayMachine !== null) {
    return {
      tone: "stays",
      label: resolve(msg`Local work stays on ${{ machine: awayMachine }}`),
      count: null,
    };
  }
  const reading = {
    tone: "reading",
    label: resolve(msg("Reading local work")),
    count: "…",
  } as const;
  if (isFolder) {
    return {
      tone: "goes",
      label: work?.folder ? folderText(work.folder, resolve) : resolve(msg("All project files")),
      count: work?.folder ? `${work.folder.files}` : null,
    };
  }
  if (work === null) {
    if (isReading) return reading;
    return {
      tone: "unknown",
      label:
        choice === "none"
          ? resolve(msg("Local work stays behind"))
          : resolve(msg("Local work not checked")),
      count: null,
    };
  }
  if (hasLocalWork(work)) {
    return {
      tone: takesLikelySecret(work, choice)
        ? "secret"
        : countTaken(work, choice) === 0
          ? "stays"
          : "goes",
      label: localWorkText(work, choice, resolve),
      count: localWorkCount(work, choice),
    };
  }
  if (work.detachedHead) {
    const commit = work.detachedHead.slice(0, 7);
    return { tone: "goes", label: resolve(msg`From detached HEAD ${{ commit }}`), count: commit };
  }
  // Another machine's status lists only changes, so what it excludes are changes to .env files.
  const left = (elsewhere?.count ?? 0) + (input.isRemote ? work.leftBehind.ignoredFiles : 0);
  if (left > 0) {
    return { tone: "stays", label: changesStayText(left, resolve), count: `0/${left}` };
  }
  if (!input.isRemote && !work.commitUnknown) return null;
  const isKnown = isFiles ? !work.commitUnknown : work.githubBranch !== null && !work.onlyCommits;
  if (isKnown) return null;
  if (isReading) return reading;
  return {
    tone: "unknown",
    label:
      !isFiles && work.notOnGitHub
        ? resolve(msg("Branch not on GitHub"))
        : resolve(msg("Commits not checked")),
    count: null,
  };
}

const folderText = ({ files, bytes }: NonNullable<BoatLocalWork["folder"]>, resolve: M) =>
  `${sentFolderText(files, false, resolve)} · ${formatBytes(bytes)}`;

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
