import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork, BoatReadLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { gitHubRepository, quote } from "./BoatThreadVms.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { SENDS_FOLDER, UNFINISHED_PREFIX } from "./ThreadSendRecord.ts";
import { BUNDLE_REF, startRef, uncommittedRef, type LocalWorkStart } from "./ThreadVmLocalWork.ts";

/** A VM takes no larger upload over Boat's address. */
const MAX_BUNDLE_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
/** Above this, Git would fill the disk with copies of files that cannot fit in the end. */
const MAX_FILE_BYTES = 10 * MAX_BUNDLE_BYTES;

interface PackedLocalWork {
  readonly sent: BoatLocalWork;
  /** The base as GitHub names it, or would. Null for a detached checkout. */
  readonly branch: string | null;
  /** Where the thread starts. Null when it starts from GitHub's state of the base. */
  readonly start: LocalWorkStart | null;
  /** The bundle, if `start` has one. It goes with the scope. */
  readonly bundlePath: string;
}

/**
 * What a project's checkout has and GitHub lacks. Reads the checkout and never writes to it: new
 * objects, the index they are made with and their ref live in a folder next to the sends.
 */
export class LocalWork extends Context.Service<
  LocalWork,
  {
    readonly read: (
      input: BoatReadLocalWorkInput,
    ) => Effect.Effect<BoatLocalWork, BoatThreadSendError>;
    readonly pack: (
      input: BoatReadLocalWorkInput & { readonly includeUncommitted: boolean },
    ) => Effect.Effect<PackedLocalWork, BoatThreadSendError, Scope.Scope>;
  }
>()("t3/boat/LocalWork") {}

const failed = (failure: BoatThreadSendError["failure"]) => new BoatThreadSendError({ failure });
const unreadable = (message: string) =>
  failed({ reason: "local-work-unreadable", message, githubBranch: null });

const asSendError = <A, R>(
  effect: Effect.Effect<A, BoatThreadSendError | CheckoutWork.CheckoutWorkError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      CheckoutWorkError: (error) =>
        Effect.logWarning("Could not read local work", { cause: error }).pipe(
          Effect.andThen(Effect.fail(unreadable(error.message))),
        ),
    }),
  );

/** `takeLocalWork`'s exit codes when GitHub lacks a commit, does not answer, or lacks the base. */
export const COMMIT_MISSING = 3;
export const GITHUB_SILENT = 4;
export const BASE_MISSING = 5;

/** T3 Code on the VM can hold a lock of the same checkout for a moment. */
const SHELL_FUNCTIONS = `again() {
  for _ in 1 2 3 4 5 6 7 8 9; do "$@" 2>/dev/null && return; sleep 0.3; done
  "$@"
}
move() {
  if [ "$(git symbolic-ref --quiet --short HEAD)" = "$1" ]; then again git reset --quiet --keep "$2"
  else again git branch --quiet --force --no-track "$1" "$2"; fi
}
need_github() {
  git ls-remote origin HEAD >/dev/null 2>&1 || exit ${GITHUB_SILENT}
}
drop() {
  git fetch --quiet --no-tags origin "+refs/heads/$1:refs/remotes/origin/$1" 2>/dev/null || need_github
  if git rev-parse --verify --quiet "refs/remotes/origin/$1" >/dev/null; then move "$1" "refs/remotes/origin/$1"
  elif git rev-parse --verify --quiet "refs/heads/$1" >/dev/null; then again git branch --quiet -D "$1"; fi
}`;

/**
 * The command that brings local work into the VM's checkout, where it runs. The base becomes a
 * branch there as on the user's machine. Another run of it ends in the same state.
 */
export function takeLocalWork(input: {
  readonly threadId: ThreadId;
  readonly branch: string | null;
  /** Null only clears what an earlier message of the thread left. */
  readonly start: LocalWorkStart | null;
  /** The bundle in the VM's folder of attachments. */
  readonly bundleFile: string | null;
  /** Branches that an earlier message of the thread brought. They go back to GitHub's state. */
  readonly formerBranches: ReadonlyArray<string>;
  /** What the thread starts from. T3 Code would take the default branch if it is gone. */
  readonly base: string;
}): string {
  const { base, branch, bundleFile, formerBranches, start, threadId } = input;
  const ref = uncommittedRef(threadId);
  const lines = [
    "set -e",
    "export GIT_TERMINAL_PROMPT=0",
    SHELL_FUNCTIONS,
    ...(bundleFile === null
      ? []
      : [
          `bundle="$HOME/.t3/userdata/attachments/"${quote(bundleFile)}`,
          // Every try uploads another one.
          `trap 'rm -f "$bundle"' EXIT`,
        ]),
    ...[...new Set(formerBranches)]
      .filter((former) => start === null || former !== branch)
      .map((former) => `drop ${quote(former)}`),
    ...(start?.hasUncommitted ? [] : [`again git update-ref -d ${ref}`]),
    ...(start === null ? [`again git update-ref -d ${startRef(threadId)}`] : []),
  ];
  if (start === null) {
    lines.push(
      `git rev-parse --verify --quiet ${quote(`${base}^{commit}`)} >/dev/null || exit ${BASE_MISSING}`,
    );
    return lines.join("\n");
  }
  // A checkout does not notice a branch that was deleted on GitHub, whose commits a clone lacks.
  lines.push(
    `for commit in ${start.parents.join(" ")}; do`,
    '  git cat-file -e "$commit^{commit}" 2>/dev/null && continue',
    '  git fetch --quiet --no-tags origin "$commit" && continue',
    "  need_github",
    `  exit ${COMMIT_MISSING}`,
    "done",
  );
  if (bundleFile !== null) {
    lines.push(
      `git fetch --quiet --no-tags "$bundle" ${start.hasUncommitted ? `+${BUNDLE_REF}:${ref}` : BUNDLE_REF}`,
    );
  }
  // Without it, a checkout fails on a file whose contents were never pushed.
  lines.push("again git config lfs.skipdownloaderrors true");
  if (branch !== null) lines.push(`move ${quote(branch)} ${start.commit}`);
  lines.push(`again git update-ref ${startRef(threadId)} ${start.commit}`);
  return lines.join("\n");
}

interface Base {
  readonly branch: string | null;
  readonly commit: string;
  /** The root of the checkout that has it checked out. */
  readonly checkout: string | null;
}

/** The remotes that are the repository a VM clones. T3 Code names one of several for the same. */
export const cloneRemotes = ({ locator, origin }: RepositoryIdentity) => [
  ...new Set(origin === undefined ? [locator.remoteName, "origin"] : ["origin"]),
];

const make = Effect.gen(function* () {
  const { execute, find, makeStore, read, ...work } = yield* CheckoutWork.make;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const makeFolder = Effect.gen(function* () {
    const directory = path.join(stateDir, SENDS_FOLDER);
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    return yield* fs.makeTempDirectoryScoped({ directory, prefix: UNFINISHED_PREFIX });
  }).pipe(Effect.mapError(({ message }) => unreadable(message)));

  const readProject = Effect.fn("BoatLocalWork.readProject")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed({ reason: "project-not-found" })),
    );
    const { workspaceRoot } = project;
    const identity = yield* enrichment.readRepositoryIdentity(workspaceRoot);
    if (identity === null || gitHubRepository(identity) === null) {
      return yield* failed({ reason: "project-not-on-github" });
    }
    return { cwd: workspaceRoot, remotes: cloneRemotes(identity) };
  });

  const findBase = Effect.fn("BoatLocalWork.findBase")(function* (
    cwd: string,
    baseRef: string | null,
  ): Effect.fn.Return<Base | null, BoatThreadSendError | CheckoutWork.CheckoutWorkError> {
    if (baseRef === null) {
      const [branch, commit, checkout] = yield* Effect.all([
        find(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
        find(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
        find(cwd, ["rev-parse", "--show-toplevel"]),
      ]);
      if (commit === null) {
        return yield* failed({ reason: "no-commit-on-github", githubBranch: null });
      }
      return { branch, commit, checkout };
    }
    const ref = `refs/heads/${baseRef}`;
    const format = "--format=%(refname) %(objectname) %(worktreepath)";
    // The pattern also matches `<ref>/...`.
    const line = (yield* read(cwd, ["for-each-ref", format, ref]))
      .split("\n")
      .find((entry) => entry.startsWith(`${ref} `));
    if (line === undefined) return null;
    const [commit = "", ...checkout] = line.slice(ref.length + 1).split(" ");
    const folder = checkout.join(" ");
    const exists =
      folder !== "" && (yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)));
    return { branch: baseRef, commit, checkout: exists ? folder : null };
  });

  /**
   * The base's branch on GitHub, as of the last fetch. Null if there is none. A checkout that fetches
   * no branches, such as a bare clone, cannot tell, so it names the branch that GitHub should have.
   */
  const findGitHubBranch = Effect.fnUntraced(function* (
    cwd: string,
    remotes: ReadonlyArray<string>,
    branch: string | null,
  ) {
    if (branch === null) return null;
    const refs = remotes.map((remote) => `refs/remotes/${remote}/${branch}`);
    const found = yield* find(cwd, ["for-each-ref", "--format=%(refname)", ...refs]);
    // The pattern also matches `<ref>/...`.
    if (found?.split("\n").some((ref) => refs.includes(ref))) return branch;
    const all = remotes.map((remote) => `refs/remotes/${remote}`);
    const anyRef = yield* find(cwd, ["for-each-ref", "--count=1", "--format=%(refname)", ...all]);
    return anyRef === null ? branch : null;
  });

  /** Lets a refusal say what the message can start from without local work. */
  const namesGitHubBranch = (githubBranch: string | null) =>
    Effect.mapError(({ failure }: BoatThreadSendError) =>
      failed("githubBranch" in failure ? { ...failure, githubBranch } : failure),
    );

  const inspect = Effect.fn("BoatLocalWork.inspect")(function* ({
    projectId,
    baseRef,
  }: BoatReadLocalWorkInput) {
    const { cwd, remotes } = yield* readProject(projectId);
    const folder = yield* makeFolder;
    const base = yield* findBase(cwd, baseRef);
    if (base === null) {
      const remote = remotes.find((name) => baseRef?.startsWith(`${name}/`));
      const branch = remote === undefined ? baseRef : baseRef!.slice(remote.length + 1);
      return {
        base,
        branch,
        folder,
        githubBranch: null,
        hasUnfinishedMerge: false,
        status: CheckoutWork.NO_STATUS,
      };
    }
    const githubBranch = yield* findGitHubBranch(cwd, remotes, base.branch);
    const [commits, status, mergeHead] = yield* Effect.all(
      [
        work.readCommits(cwd, base.commit, remotes),
        base.checkout === null
          ? Effect.succeed(CheckoutWork.NO_STATUS)
          : work.readStatus(base.checkout, work.readsFiles(folder)),
        base.checkout === null
          ? Effect.succeed(null)
          : find(base.checkout, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]),
      ],
      { concurrency: 3 },
    ).pipe(asSendError, namesGitHubBranch(githubBranch));
    if (commits.count > 0 && commits.parents.length === 0) {
      return yield* failed({ reason: "no-commit-on-github", githubBranch });
    }
    return {
      base,
      branch: base.branch,
      commits,
      cwd,
      folder,
      githubBranch,
      hasUnfinishedMerge: mergeHead !== null,
      remotes,
      status,
    };
  });

  const describe = (
    found: Effect.Success<ReturnType<typeof inspect>>,
    sent?: { readonly hasUncommitted: boolean; readonly lfsPaths: ReadonlyArray<string> },
  ): BoatLocalWork => {
    const { changed, conflicts, ignoredFiles, nestedRepositories, submodules, untracked } =
      found.status;
    const goesAlong = sent?.hasUncommitted ?? true;
    return {
      commits: found.base === null ? 0 : found.commits.count,
      checkout: found.base?.checkout ?? null,
      changedFiles: goesAlong ? changed.length : 0,
      untrackedFiles: goesAlong ? untracked.length : 0,
      untrackedPaths: goesAlong ? CheckoutWork.firstPaths(untracked) : [],
      conflictedFiles: conflicts.length,
      hasUnfinishedMerge: found.hasUnfinishedMerge,
      githubBranch: found.githubBranch,
      leftBehind: {
        ignoredFiles: ignoredFiles.length,
        ignoredPaths: CheckoutWork.firstPaths(ignoredFiles),
        lfsPaths: CheckoutWork.firstPaths(sent?.lfsPaths ?? []),
        submodulePaths: CheckoutWork.firstPaths([...submodules, ...nestedRepositories]),
      },
    };
  };

  /** Fails before Git copies files that cannot fit. Of a file in Git LFS only the pointer goes along. */
  const requireSize = Effect.fn("BoatLocalWork.requireSize")(function* (
    checkout: string,
    files: ReadonlyArray<string>,
  ) {
    const sizes = yield* Effect.forEach(
      files,
      (file) =>
        fs.lstat(path.join(checkout, file)).pipe(
          Effect.map(({ size }) => ({ file, size: Number(size) })),
          Effect.orElseSucceed(() => ({ file, size: 0 })),
        ),
      { concurrency: 16 },
    );
    const total = (entries: typeof sizes) => entries.reduce((sum, { size }) => sum + size, 0);
    if (total(sizes) <= MAX_FILE_BYTES) return;
    const filters = yield* work.readFilters(checkout, files);
    const bytes = total(sizes.filter(({ file }) => filters.get(file) !== "lfs"));
    if (bytes <= MAX_FILE_BYTES) return;
    return yield* failed({
      reason: "local-work-too-large",
      bytes,
      maxBytes: MAX_BUNDLE_BYTES,
      hasUncommitted: true,
      githubBranch: null,
    });
  });

  const packFound = Effect.fn("BoatLocalWork.packFound")(function* (
    found: Effect.Success<ReturnType<typeof inspect>>,
    includeUncommitted: boolean,
  ) {
    const { base, branch, folder, status } = found;
    const bundlePath = path.join(folder, "bundle");
    if (base === null) return { sent: describe(found), branch, start: null, bundlePath };
    const { commits, cwd, hasUnfinishedMerge, remotes } = found;
    const files = [...status.changed, ...status.untracked];
    // A merge that resolved to the last commit's files leaves nothing here that could go along.
    if (
      includeUncommitted &&
      (status.conflicts.length > 0 || (hasUnfinishedMerge && files.length > 0))
    ) {
      return yield* failed({ reason: "local-work-conflicts" });
    }
    const store = yield* makeStore(cwd, folder);
    let uncommitted: string | null = null;
    if (includeUncommitted && base.checkout !== null && files.length > 0) {
      yield* requireSize(base.checkout, files);
      uncommitted = yield* work.snapshot({
        store,
        checkout: base.checkout,
        base: base.commit,
        config: work.readsFiles(folder),
        // Nobody sees this commit. The VM turns it back into uncommitted changes.
        identity: CheckoutWork.T3_IDENTITY,
        leaveOut: status.nestedRepositories,
      });
    }
    const hasBundle = commits.count > 0 || uncommitted !== null;
    let lfsPaths: ReadonlyArray<string> = [];
    if (hasBundle) {
      const head = uncommitted ?? base.commit;
      const bytes = yield* work.writeBundle({ store, cwd, head, remotes, file: bundlePath });
      if (bytes > MAX_BUNDLE_BYTES) {
        return yield* failed({
          reason: "local-work-too-large",
          bytes,
          maxBytes: MAX_BUNDLE_BYTES,
          hasUncommitted: uncommitted !== null,
          githubBranch: null,
        });
      }
      lfsPaths = yield* work.readLfsPaths(store, commits.parents, head);
    }
    // GitHub can have the commit without having it on this branch.
    let isOnGitHub = false;
    for (const remote of branch === null ? [] : remotes) {
      isOnGitHub ||= yield* execute(
        cwd,
        ["merge-base", "--is-ancestor", base.commit, `refs/remotes/${remote}/${branch}`],
        { allowNonZeroExit: true },
      ).pipe(Effect.map(({ exitCode }) => exitCode === 0));
    }
    const hasUncommitted = uncommitted !== null;
    return {
      sent: describe(found, { hasUncommitted, lfsPaths }),
      branch,
      start:
        hasBundle || !isOnGitHub
          ? { commit: base.commit, parents: commits.parents, hasBundle, hasUncommitted }
          : null,
      bundlePath,
    };
  });

  const pack: LocalWork["Service"]["pack"] = Effect.fn("BoatLocalWork.pack")(function* (input) {
    const found = yield* inspect(input).pipe(asSendError);
    return yield* packFound(found, input.includeUncommitted).pipe(
      asSendError,
      namesGitHubBranch(found.githubBranch),
    );
  });

  return LocalWork.of({
    read: Effect.fn("BoatLocalWork.read")((input: BoatReadLocalWorkInput) =>
      inspect(input).pipe(
        Effect.map((found) => describe(found)),
        asSendError,
        Effect.scoped,
      ),
    ),
    pack,
  });
});

export const layer = Layer.effect(LocalWork, make);
