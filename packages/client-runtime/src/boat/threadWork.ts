import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BoatCreateThreadBranchResult,
  BoatThreadBranchError,
  type BoatThreadSource,
} from "@t3tools/contracts/boat/threadBranch";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { thrownErrorMessage } from "../errors/index.ts";
import type { EnvironmentProject } from "../state/shell.ts";
import type { MachineSleep } from "../connection/model.ts";
import { isCheckoutOf } from "./cloudDraft.ts";
import type { CloudThreadCopy, OpenThreadCopy } from "./threadCopies.ts";
import { threadVmErrorText } from "./threadSends.ts";

type LeftOut = BoatThreadWork["leftOut"][number];
type NamedLeftOut = LeftOut & { readonly reason: Exclude<LeftOut["reason"], "ignored"> };

const isBranchError = Schema.is(BoatThreadBranchError);
const isVmError = Schema.is(BoatThreadVmError);

/** What stays on the VM apart from ignored files, which almost every VM has. */
export const namedLeftOut = ({ leftOut }: BoatThreadWork): ReadonlyArray<NamedLeftOut> =>
  leftOut.filter((entry): entry is NamedLeftOut => entry.reason !== "ignored");

/** Whether some of it was too much for the VM's stop. A fetch brings that as well. */
export const hasLargeWork = ({ leftOut, state }: BoatThreadWork) =>
  state === "too-large" || leftOut.some(({ reason }) => reason === "too-large");

/** Without the large files, which stay behind at a stop only. */
export const withoutLargeFiles = (work: BoatThreadWork): BoatThreadWork => ({
  ...work,
  leftOut: work.leftOut.filter(({ reason }) => reason !== "too-large"),
});

/** The files and folders that Git ignores, in one line. Null when there are none. */
export function ignoredFilesText({ leftOut }: BoatThreadWork, resolve: M = mSource): string | null {
  const paths = leftOut.flatMap((entry) => (entry.reason === "ignored" ? entry.paths : []));
  return paths.length === 0 ? null : resolve(msg`Ignored by Git: ${{ paths: paths.join(", ") }}`);
}

/** A cloud thread, the project it came from, and the machine that can fetch from its VM. */
export interface ThreadWorkSource extends BoatThreadSource {
  readonly starterId: EnvironmentId;
  readonly repository: string;
}

/** What to tell of a thread's work while no copy tells it. */
export interface LiveThreadWork extends ScopedThreadRef {
  readonly baseCommit?: string;
  readonly repository: string;
  readonly source: BoatThreadSource["source"];
  readonly disk: "kept";
  readonly savedAt: null;
  readonly endedAt: string | null;
  /** Null when only the VM can tell, and it sleeps. */
  readonly work: BoatThreadWork | null;
}

export type ShownThreadWork = BoatThreadCopy | LiveThreadWork;

/**
 * What the user can do about work that GitHub lacks: get it as a branch, wake the only machine that
 * has it, or nothing, because it is lost.
 */
export type ThreadWorkAction = "branch" | "wake" | "lost";

export function threadWorkAction(
  {
    disk,
    work,
    source,
  }: Pick<ShownThreadWork, "disk" | "work"> & { readonly source?: BoatThreadSource["source"] },
  canFetch = false,
): ThreadWorkAction | null {
  if (work === null) return canFetch ? "branch" : null;
  if (work.state === "none" && namedLeftOut(work).length === 0) return null;
  if (source === "files") return disk !== "kept" ? "lost" : canFetch ? "branch" : "wake";
  if (work.savedAt !== null) return "branch";
  if (disk !== "kept") return "lost";
  if (canFetch && hasLargeWork(work)) return "branch";
  if (work.state === "none") return "wake";
  return canFetch || work.state === "saved" || work.state === "coming" ? "branch" : "wake";
}

/** Whether the VM can hand over a branch. Waking a failed one can lose its work. */
export const canFetchWork = (
  { disk, work }: ShownThreadWork,
  power: MachineSleep["power"] | null,
) =>
  disk === "kept" &&
  power !== "failed" &&
  power !== "gone" &&
  (work?.state !== "none" || hasLargeWork(work));

/** What the VM says of the thread's work, or that it may have some. Null when there is none. */
export function liveThreadWork(input: {
  readonly source: ThreadWorkSource;
  readonly copy: BoatThreadCopy | null;
  /** Whether this client saw the thread after the copy was made. */
  readonly isOutdated: boolean;
  readonly isConnected: boolean;
  readonly isAsleep: boolean;
  /** What the running VM answered. */
  readonly answer: Pick<LiveThreadWork, "endedAt" | "work"> | null;
}): LiveThreadWork | null {
  const { answer, copy, isAsleep, isConnected, isOutdated } = input;
  const { environmentId, threadId, repository, source } = input.source;
  const live = {
    environmentId,
    threadId,
    repository,
    source,
    disk: "kept",
    ...(input.source.baseCommit && { baseCommit: input.source.baseCommit }),
    savedAt: null,
  } as const;
  if (isConnected) {
    return answer !== null && threadWorkAction({ ...live, ...answer }) !== null
      ? { ...live, ...answer }
      : null;
  }
  // A copy that is up to date says so itself when there is nothing.
  return isAsleep && (copy === null || isOutdated) ? { ...live, endedAt: null, work: null } : null;
}

/**
 * The copy to tell of a thread's work with. A machine that has the work comes before the one that the
 * page reads from. Null when there is nothing to tell, or the VM knows better.
 */
export function shownWorkCopy(input: {
  readonly copy: BoatThreadCopy | null;
  readonly kept: ReadonlyArray<CloudThreadCopy>;
  readonly isConnected: boolean;
  /** Whether this client saw the thread after the copy was made. */
  readonly isOutdated: boolean;
}): BoatThreadCopy | null {
  const { copy, isConnected, isOutdated, kept } = input;
  if (copy === null || isConnected || (isOutdated && copy.disk === "kept")) return null;
  const holder = kept.find(
    (entry) =>
      entry.copy.copyId === copy.copyId &&
      entry.copy.savedAt === copy.savedAt &&
      entry.copy.work.fingerprint === copy.work.fingerprint &&
      entry.copy.work.state === "saved" &&
      entry.copy.work.savedAt !== null,
  );
  const shown = holder?.copy ?? copy;
  return threadWorkAction(shown) === null ? null : shown;
}

/** Which copy to tell of a thread's work with, for a line under its last message. */
export const createShownWorkAtom = (input: {
  readonly copyAtom: (environmentId: EnvironmentId) => Atom.Atom<CloudThreadCopy | null>;
  readonly keptByAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<CloudThreadCopy>>;
  readonly isConnectedAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly openCopyAtom: (ref: ScopedThreadRef) => Atom.Atom<OpenThreadCopy | null>;
}) => {
  const shownAtom = Atom.family((threadKey: string) => {
    const ref = parseScopedThreadKey(threadKey);
    return Atom.make((get) => {
      if (ref === null) return null;
      const { environmentId, threadId } = ref;
      const copy = get(input.copyAtom(environmentId))?.copy ?? null;
      return shownWorkCopy({
        copy: copy?.threadId === threadId ? copy : null,
        kept: get(input.keptByAtom(environmentId)),
        isConnected: get(input.isConnectedAtom(environmentId)),
        isOutdated: get(input.openCopyAtom(ref))?.isOutdated === true,
      });
    });
  });
  return (ref: ScopedThreadRef) => shownAtom(scopedThreadKey(ref));
};

/** A branch that this client made of a thread's work. */
export const ThreadBranch = Schema.Struct({
  threadId: ThreadId,
  /** The project and the machine that have it. */
  place: Schema.String,
  ...BoatCreateThreadBranchResult.fields,
});
export type ThreadBranch = typeof ThreadBranch.Type;

/** Counts and turn times cannot distinguish edits made in a terminal. */
export function hasAllWork(branch: ThreadBranch | null, shown: ShownThreadWork): boolean {
  if (!branch || branch.threadId !== shown.threadId) return false;
  if ("freshness" in shown && shown.freshness !== "current") return false;
  const { work } = shown;
  if (!work || work.state === "unreadable") return false;
  const fingerprint = hasLargeWork(work)
    ? work.resultFingerprint
    : work.state === "saved"
      ? work.fingerprint
      : undefined;
  return !!fingerprint && branch.fingerprint === fingerprint;
}

/** Why the work that came home may not be all of it. Null when it is, or nothing came home. */
export function olderWorkText(
  { disk, freshness, unknownBecause, work }: BoatThreadCopy,
  time: string,
  resolve: M = mSource,
): string | null {
  if (work.savedAt === null) return null;
  // The VM's branch has nothing new, and an earlier one is at home. It can be what is left out.
  if (work.state === "none") {
    return resolve(
      msg`This is from ${{ time }}. It can have what is listed here, or an earlier version of it.`,
    );
  }
  const isTooLarge = work.state === "too-large";
  // Boat answers nothing about a VM that is gone, which says nothing about its work.
  const mayBeOlder =
    work.state === "coming" ||
    work.state === "unreadable" ||
    freshness === "older" ||
    (freshness === "unknown" && unknownBecause !== "not-found");
  if (!isTooLarge && !mayBeOlder) return null;
  if (disk !== "kept")
    return resolve(msg`This is from ${{ time }} and may not be the newest work.`);
  return isTooLarge
    ? resolve(msg`This is from ${{ time }}. Only the cloud machine has newer work.`)
    : resolve(msg`This is from ${{ time }}. The cloud machine may have newer work.`);
}

/** A checkout in which one of the user's machines can make the branch. */
export interface ThreadWorkTarget {
  readonly hostId: EnvironmentId;
  readonly project: EnvironmentProject;
}

/**
 * The project that the thread was sent from comes first, then those whose machine has the same copy.
 * Once the VM is gone no machine can get newer work, so the one with the newest comes before both.
 */
export function threadWorkTargets(
  kept: ReadonlyArray<CloudThreadCopy>,
  projects: ReadonlyArray<EnvironmentProject>,
  shown: BoatThreadCopy,
) {
  const rank = ({ copy, project }: { readonly copy: BoatThreadCopy } & ThreadWorkTarget) =>
    (project.id === copy.projectId ? 0 : 2) + (copy.copyId === shown.copyId ? 0 : 1);
  const newest = ({ copy }: { readonly copy: BoatThreadCopy }) =>
    shown.disk === "kept" ? 0 : Date.parse(copy.work.savedAt ?? copy.savedAt);
  return kept
    .filter(
      ({ copy }) =>
        copy.threadId === shown.threadId &&
        copy.work.savedAt !== null &&
        threadWorkAction(copy) === "branch",
    )
    .flatMap(({ copy, hostId }) =>
      projects
        .filter(
          (project) =>
            project.environmentId === hostId &&
            project.archivedAt == null &&
            isCheckoutOf(project.repositoryIdentity, shown.repository),
        )
        .map((project) => ({ copy, hostId, project })),
    )
    .sort((a, b) => newest(b) - newest(a) || rank(a) - rank(b));
}

/** Every connected checkout of the repository, first the project that the thread was sent from. */
export function resultTargets(
  source: ThreadWorkSource,
  projects: ReadonlyArray<EnvironmentProject>,
  connected: ReadonlySet<EnvironmentId>,
): ReadonlyArray<ThreadWorkTarget> {
  const rank = ({ hostId, project }: ThreadWorkTarget) =>
    hostId === (source.projectEnvironmentId ?? source.starterId) && project.id === source.projectId
      ? 0
      : 1;
  return projects
    .filter(
      (project) =>
        !project.threadMachine &&
        project.environmentId !== source.environmentId &&
        project.archivedAt == null &&
        connected.has(project.environmentId) &&
        (source.source === "files"
          ? !!source.baseCommit &&
            project.id === source.projectId &&
            project.environmentId === (source.projectEnvironmentId ?? source.starterId)
          : isCheckoutOf(project.repositoryIdentity, source.repository)),
    )
    .map((project) => ({ hostId: project.environmentId, project }))
    .sort((a, b) => rank(a) - rank(b));
}

function commitsText(count: number, resolve: M) {
  return resolve(
    msg`${plural(
      { count },
      { one: part`${{ count }} commit`, other: part`${{ count }} commits` },
    )}`,
  );
}

/** One kind of what no branch can bring, with its number. */
export function leftOutText({ count, reason }: NamedLeftOut, resolve: M = mSource): string {
  switch (reason) {
    case "files":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} new file`, other: part`${{ count }} new files` },
        )}`,
      );
    case "too-large":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} large file`, other: part`${{ count }} large files` },
        )}`,
      );
    case "conflict":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} file with merge conflicts`,
            other: part`${{ count }} files with merge conflicts`,
          },
        )}`,
      );
    case "merge":
      return resolve(msg("The state of an unfinished merge"));
    case "submodule":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} submodule`, other: part`${{ count }} submodules` },
        )}`,
      );
    case "nested-repository":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} nested repository`,
            other: part`${{ count }} nested repositories`,
          },
        )}`,
      );
    case "lfs":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} Git LFS file`, other: part`${{ count }} Git LFS files` },
        )}`,
      );
    case "filter":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} file that a Git filter converts`,
            other: part`${{ count }} files that a Git filter converts`,
          },
        )}`,
      );
    case "staged":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} staged file that changed again`,
            other: part`${{ count }} staged files that changed again`,
          },
        )}`,
      );
    case "other-worktrees":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Changes in ${{ count }} other worktree`,
            other: part`Changes in ${{ count }} other worktrees`,
          },
        )}`,
      );
    case "other-branches":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} commit on other branches`,
            other: part`${{ count }} commits on other branches`,
          },
        )}`,
      );
    case "stash":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} stash`, other: part`${{ count }} stashes` },
        )}`,
      );
    case "other":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} more item`, other: part`${{ count }} more items` },
        )}`,
      );
  }
}

/** The numbers of what a branch would have, in one short line. Null when there are none. */
export function branchAmount(
  { commits, uncommittedFiles }: BoatThreadWork,
  resolve: M = mSource,
): string | null {
  const parts = [
    ...(commits > 0 ? [commitsText(commits, resolve)] : []),
    ...(uncommittedFiles > 0
      ? [
          resolve(
            msg`${plural(
              { count: uncommittedFiles },
              {
                one: part`${{ count: uncommittedFiles }} change`,
                other: part`${{ count: uncommittedFiles }} changes`,
              },
            )}`,
          ),
        ]
      : []),
  ];
  return parts.length === 0 ? null : parts.join(", ");
}

/** The numbers of what GitHub lacks, in one short line. Null when the VM could not count it. */
export function threadWorkAmount(work: BoatThreadWork, resolve: M = mSource): string | null {
  const amount = branchAmount(work, resolve);
  if (amount !== null) return amount;
  const leftOut = namedLeftOut(work);
  return leftOut.length === 0
    ? null
    : leftOut.map((entry) => leftOutText(entry, resolve)).join(", ");
}

const VM_FAILURES: ReadonlySet<BoatThreadBranchError["failure"]["reason"]> = new Set([
  "network",
  "unreadable",
  "route-missing",
  "not-accepted",
  "checkout-behind",
  "unknown",
]);

/** Whether an older copy can help, because the project and its machine are not the problem. */
export const isVmFailure = (error: unknown) =>
  !isBranchError(error) || VM_FAILURES.has(error.failure.reason);

/** Why there is no branch, and what helps. */
export function threadBranchErrorText(error: unknown, resolve: M = mSource): string {
  if (isVmError(error)) return threadVmErrorText(error, resolve);
  if (!isBranchError(error)) {
    return (
      thrownErrorMessage(error, resolve) ?? resolve(msg("The branch could not be made. Try again."))
    );
  }
  const { failure } = error;
  switch (failure.reason) {
    case "network":
      return resolve(msg("The connection to the cloud machine broke. Try again."));
    case "unreadable":
      return resolve(
        msg("The cloud machine cannot read its files. Ask the agent to push its branch to GitHub."),
      );
    case "no-space":
      return resolve(msg("The project's machine has too little free disk space."));
    case "branch-exists":
      return resolve(msg("The name of the branch is taken. Rename the thread, then try again."));
    case "terminal-denied":
      return resolve(
        msg(
          "You may not use terminals on this machine, and T3 Code needs one there. Pair it again with that permission.",
        ),
      );
    case "terminal-unavailable":
      return resolve(msg("This machine opened no terminal. Update T3 Code on it."));
    case "git-outdated":
      return resolve(msg("Install Git 2.31 or newer on this machine."));
    case "path-too-long":
      return resolve(msg("The path of the project's folder is too long for Windows."));
    case "route-missing":
      return resolve(
        msg("This cloud machine has an older T3 Code. Ask the agent to push its branch to GitHub."),
      );
    case "write-denied":
      return resolve(msg("You need permission to create branches on this machine."));
    case "no-work":
      return resolve(msg("There is nothing left to put on a branch."));
    case "only-on-vm":
      return resolve(msg("Only the cloud machine has this work. Wake it to get the work."));
    case "not-here-yet":
      return resolve(msg("Boat did not give this work yet. Try again."));
    case "project-not-found":
      return resolve(msg("This project is no longer on that machine."));
    case "other-repository":
      return resolve(msg("This project's folder belongs to another repository."));
    case "base-missing":
      return resolve(msg("The work builds on a commit that GitHub no longer has."));
    case "checkout-behind":
      return resolve(
        msg("This checkout is too far behind GitHub. Run git fetch in it, then try again."),
      );
    case "github-unreachable":
      return resolve(
        msg(
          "This checkout lacks a commit, and GitHub did not give it. Check the sign-in to GitHub.",
        ),
      );
    case "partial-clone":
      return resolve(msg("This checkout is a partial clone and lacks files. A full clone works."));
    case "not-accepted":
      return resolve(
        msg("T3 Code refused this work, because it is too large, damaged or not safe."),
      );
    case "git-failed":
      return resolve(msg`Git could not make the branch: ${{ message: failure.message }}`);
    case "unknown":
      return resolve(msg("The branch could not be made. Try again."));
  }
}
