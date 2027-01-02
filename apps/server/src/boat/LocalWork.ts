// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free space query.
import * as NodeFSP from "node:fs/promises";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork, BoatReadLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import type { BoatConversation } from "@t3tools/contracts/boat/threadMove";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { plainFolderAttributes } from "@t3tools/shared/boat/transferScripts";
import { terminalResult, transferEnvironment } from "@t3tools/shared/boat/transfer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { gitHubRepository, makeSubdirectoryOf, quote } from "./BoatThreadVms.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import type { GitHubCheckout } from "./ThreadVmRecord.ts";
import { normalizeGitHubUrl } from "./ThreadVmRequest.ts";
import { SENDS_FOLDER, UNFINISHED_PREFIX } from "./ThreadSendRecord.ts";
import * as ThreadTransfer from "./ThreadTransfer.ts";
import { TRANSFERS_FOLDER } from "./transfer.ts";
import { BUNDLE_REF, startRef, uncommittedRef, type LocalWorkStart } from "./ThreadVmLocalWork.ts";

/** A VM takes no larger upload over Boat's address. */
const MAX_BUNDLE_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

interface PackedLocalWork {
  readonly checkout?: GitHubCheckout;
  readonly files?: boolean;
  readonly sent: BoatLocalWork;
  /** The base as GitHub names it, or would. Null for a detached checkout. */
  readonly branch: string | null;
  /** Where the thread starts. Null when it starts from GitHub's state of the base. */
  readonly start: LocalWorkStart | null;
  /** The bundle, if `start` has one. It goes with the scope. */
  readonly bundlePath: string;
  readonly push?: { readonly repository: string; readonly bytes: number; readonly head: string };
}

/**
 * What a project's checkout has and GitHub lacks. Reads the checkout and never writes to it: new
 * objects, the index they are made with and their ref live in a folder next to the sends.
 */
export class LocalWork extends Context.Service<
  LocalWork,
  {
    readonly githubCheckout: (
      projectId: ProjectId,
    ) => Effect.Effect<GitHubCheckout | null, BoatThreadSendError>;
    readonly read: (
      input: BoatReadLocalWorkInput,
    ) => Effect.Effect<BoatLocalWork, BoatThreadSendError>;
    readonly completeSnapshot: (
      input: GitHubCheckout & {
        readonly projectId: ProjectId;
        readonly baseRef: string | null;
        readonly start: LocalWorkStart | null;
        readonly branch: string | null;
        readonly bundlePath: string;
      },
    ) => Effect.Effect<
      {
        readonly branch: string | null;
        readonly push: NonNullable<PackedLocalWork["push"]>;
      },
      BoatThreadSendError,
      Scope.Scope
    >;
    readonly pack: (
      input: BoatReadLocalWorkInput & {
        readonly includeUncommitted: boolean;
        readonly plain?: boolean;
        readonly files?: boolean;
        readonly repositoryUrl?: string;
        readonly original?: BoatConversation["source"];
      },
    ) => Effect.Effect<PackedLocalWork, BoatThreadSendError, Scope.Scope>;
  }
>()("t3/boat/LocalWork") {}

const failed = (failure: BoatThreadSendError["failure"]) => new BoatThreadSendError({ failure });
const unreadable = (message: string, transferProblem?: string) =>
  failed({
    reason: "local-work-unreadable",
    message,
    githubBranch: null,
    ...(transferProblem && { transferProblem }),
  });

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

/** Refusals that the starter can explain without quoting Git's output. */
export const COMMIT_MISSING = 3;
export const GITHUB_SILENT = 4;
export const BASE_MISSING = 5;
export const TRANSFER_TOO_LARGE = 6;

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
  readonly plain?: boolean;
  readonly unborn?: boolean;
  readonly projectFiles?: {
    readonly environmentId: string;
    readonly plain: boolean;
    readonly subdirectory?: string;
  };
  /** What the thread starts from. T3 Code would take the default branch if it is gone. */
  readonly base: string;
}): string {
  const { base, branch, bundleFile, formerBranches, start, threadId } = input;
  const ref = uncommittedRef(threadId);
  const marker = JSON.stringify({
    environmentId: input.projectFiles?.environmentId,
    threadId,
    head: start?.transfer?.head,
    subdirectory: input.projectFiles?.subdirectory,
  });
  const lines = [
    "set -e",
    "export GIT_TERMINAL_PROMPT=0",
    SHELL_FUNCTIONS,
    ...(input.projectFiles
      ? [
          'root="$HOME/.t3/projects/project"',
          `published=${quote(marker)}`,
          'if test -e "$root" || test -L "$root"; then',
          '  test ! -L "$root" && test -d "$root/.git" && test "$(cat "$root/.git/boat-project")" = "$published" || exit 1',
          '  cd "$root"',
          "else",
          '  mkdir -p "$HOME/.t3/projects"',
          "  export staging",
          '  staging=$(mktemp -d "$HOME/.t3/projects/.incoming-XXXXXX")',
          "  trap 'rm -rf \"$staging\"' EXIT",
          '  cd "$staging"',
          "  git init --quiet --initial-branch=t3-incoming",
          ...(input.projectFiles.plain
            ? [
                "  git config t3boat.plain true",
                `  echo '${plainFolderAttributes}' >.git/info/attributes`,
              ]
            : []),
          "fi",
        ]
      : []),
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
    ...(input.plain || start?.hasUncommitted ? [] : [`again git update-ref -d ${ref}`]),
    ...(start === null ? [`again git update-ref -d ${startRef(threadId)}`] : []),
  ];
  if (input.unborn) lines.push("again git config t3boat.unborn true");
  else if (formerBranches.length) lines.push("again git config t3boat.unborn false");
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
  if (start.transfer) {
    const { tryId, head } = start.transfer;
    lines.push(
      `repository="$HOME/.t3/userdata/${TRANSFERS_FOLDER}/${tryId}.git"`,
      // Free space already excludes the transfer. Allow for a second object store and the larger checkout.
      `bash -eo pipefail -s "$repository" <<'T3_CHECK_SPACE'
repository=$1
checkout_size() {
  git --git-dir="$repository" ls-tree -rl "$1" | awk '$2 == "blob" {size += $4} END {printf "%.0f", size}'
}
objects=$(git --git-dir="$repository" rev-list --disk-usage --objects ${head} --not --alternate-refs)
start=$(checkout_size ${start.commit})
head=${head === start.commit ? "$start" : `$(checkout_size ${head})`}
needed=$((objects + (start > head ? start : head)))
${input.projectFiles ? 'if test -n "${staging:-}"; then needed=$((needed + head)); fi' : ""}
${
  branch === null
    ? ""
    : `if test "$(git symbolic-ref --quiet --short HEAD)" = ${quote(branch)} && test "$(git rev-parse HEAD)" != "${start.commit}"; then
  needed=$((needed + start))
fi`
}
room=$(df -Pk . | awk 'END {printf "%.0f", ($4 - $2 / 10) * 1024}')
if test "$room" -lt 0; then room=0; fi
if test "$needed" -gt "$room"; then
  echo "transfer-too-large $needed $room"
  exit ${TRANSFER_TOO_LARGE}
fi
T3_CHECK_SPACE`,
    );
    if (input.plain) return lines.join("\n");
    lines.push(
      'git fetch --quiet --no-tags --update-shallow "$repository" refs/t3b/head',
      `test "$(git rev-parse FETCH_HEAD)" = "${head}"`,
      `if test -s "$repository/shallow"; then git rev-list ${head} >/dev/null; fi`,
      ...(start.hasUncommitted ? [`again git update-ref ${ref} ${head}`] : []),
    );
  } else if (bundleFile !== null) {
    lines.push(
      `git fetch --quiet --no-tags "$bundle" ${start.hasUncommitted ? `+${BUNDLE_REF}:${ref}` : BUNDLE_REF}`,
    );
  }
  // Without it, a checkout fails on a file whose contents were never pushed.
  lines.push("again git config lfs.skipdownloaderrors true");
  if (input.projectFiles)
    lines.push(
      'if test -n "${staging:-}"; then',
      `  GIT_LFS_SKIP_SMUDGE=1 git checkout --quiet --detach ${start.transfer?.head ?? start.commit}`,
      "fi",
    );
  if (branch !== null) lines.push(`move ${quote(branch)} ${start.commit}`);
  lines.push(`again git update-ref ${startRef(threadId)} ${start.commit}`);
  if (input.projectFiles)
    lines.push(
      'if test -n "${staging:-}"; then',
      '  echo "$published" >.git/boat-project',
      '  mv -Tn "$staging" "$root"',
      '  test ! -d "$staging"',
      "  trap - EXIT",
      "fi",
    );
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

function remoteBranch(remotes: ReadonlyArray<string>, base: string) {
  const remote = remotes.find((name) => base.startsWith(`${name}/`));
  return remote === undefined ? base : base.slice(remote.length + 1);
}

const make = Effect.gen(function* () {
  const subdirectoryOf = yield* makeSubdirectoryOf;
  const { execute, find, makeStore, read, ...work } = yield* CheckoutWork.make;
  const home = yield* HostProcess.HomeDirectory;
  const projects = yield* ProjectService.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const threads = yield* ThreadManagementService;
  const environment = yield* ServerEnvironment;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const makeFolder = Effect.gen(function* () {
    const directory = path.join(stateDir, SENDS_FOLDER);
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    return yield* fs.makeTempDirectoryScoped({ directory, prefix: UNFINISHED_PREFIX });
  }).pipe(
    Effect.mapError(({ message }) =>
      unreadable(message, message.includes("ENOSPC") ? "no-space" : undefined),
    ),
  );

  const readProject = Effect.fn("BoatLocalWork.readProject")(function* (
    projectId: ProjectId,
    isFresh = false,
  ) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed({ reason: "project-not-found" })),
    );
    const { workspaceRoot } = project;
    if (isFresh) {
      // A refresh alone keeps the last identity when the folder no longer has a remote.
      yield* enrichment.refreshRepositoryIdentity(workspaceRoot);
      yield* enrichment.invalidate([workspaceRoot]);
    }
    const identity = yield* enrichment.readRepositoryIdentity(workspaceRoot);
    const repository = gitHubRepository(identity);
    const remotes = identity && repository ? cloneRemotes(identity) : [];
    const checkout =
      repository && isFresh
        ? {
            repositoryUrl: `https://github.com/${repository}`,
            subdirectory: yield* subdirectoryOf(workspaceRoot, identity?.rootPath),
          }
        : null;
    return { cwd: workspaceRoot, remotes, repository, checkout };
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
      if (commit === null) return null;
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
    if (branch === null || remotes.length === 0) return null;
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

  const originalFolder = Effect.fn("BoatLocalWork.originalFolder")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => failed({ reason: "invalid-workspace" })));
    if (!thread || thread.projectId !== projectId || thread.deletedAt !== null) {
      return yield* failed({ reason: "invalid-workspace" });
    }
    return thread.worktreePath;
  });

  const plainFolder = Effect.fn("BoatLocalWork.plainFolder")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
    mode: "count" | "pack",
  ) {
    if (!(yield* folders.isScratchProject(projectId)))
      return yield* failed({ reason: "invalid-workspace" });
    const folder = yield* originalFolder(projectId, threadId);
    const root = yield* folders.scratchRoot.pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed({ reason: "invalid-workspace" })),
    );
    if (folder !== null && path.dirname(folder) !== root)
      return yield* failed({ reason: "invalid-workspace" });
    return yield* snapshotFolder(folder, mode);
  });

  const snapshotFolder = Effect.fn("BoatLocalWork.snapshotFolder")(function* (
    folder: string | null,
    mode: "count" | "pack",
    project: "folder" | "unborn" | null = null,
  ) {
    const cwd = yield* makeFolder;
    const env = transferEnvironment({ mode: "count", ...(!project && { folder }) }, false);
    if (!env) return yield* failed({ reason: "invalid-workspace" });
    const folderError = (problem?: string) =>
      unreadable("Git could not read the thread folder.", problem);
    const { stdout, stderr, code } = yield* runner
      .run({
        command: "git",
        args: ["t3b"],
        cwd: project && folder ? folder : cwd,
        env: { ...env, T3B_TMP: cwd, T3B_MODE: mode },
        timeout: mode === "count" ? "10 seconds" : "60 minutes",
      })
      .pipe(
        Effect.mapError((error) =>
          folderError(error._tag === "ProcessSpawnError" ? "git-missing" : undefined),
        ),
      );
    // Excluded file names may themselves contain terminal markers.
    const markers = (stdout + "\n" + stderr).match(/^T3B:.*$/gm) ?? [];
    const result = terminalResult(markers.join("\n"), "count");
    if (code !== 0) {
      if (result.status === "refused") return yield* folderError(result.reason);
      if (stderr.includes("No space left on device")) return yield* folderError("no-space");
      return yield* folderError(result.status === "git-missing" ? "git-missing" : undefined);
    }
    const { work, head, needed, branch } = ThreadTransfer.parse(stdout);
    const bundlePath = path.join(cwd, "bundle");
    if (mode === "count") {
      if (result.status !== "count") return yield* unreadable("Could not count the files.");
      const { files, bytes } = result;
      return {
        sent: { ...work, folder: { files, bytes }, ...(project === "unborn" && { unborn: true }) },
        branch: null,
        start: null,
        bundlePath,
      };
    }
    if (!head || !/^[a-f0-9]{40}$/.test(head) || needed === undefined) {
      return yield* unreadable("Could not pack the thread folder.");
    }
    return {
      sent: { ...work, checkout: folder, ...(project === "unborn" && { unborn: true }) },
      branch,
      bundlePath,
      start: { commit: head, parents: [], hasBundle: false, hasUncommitted: false },
      push: { repository: path.join(cwd, "snapshot.git"), head, bytes: needed },
    };
  });

  const inspect = Effect.fn("BoatLocalWork.inspect")(function* (
    {
      projectId,
      baseRef,
      original,
      threadId,
      files,
      repositoryUrl,
    }: BoatReadLocalWorkInput & {
      readonly repositoryUrl?: string;
      readonly original?: BoatConversation["source"];
      readonly files?: boolean;
    },
    packing = false,
  ) {
    const {
      cwd: root,
      remotes: github,
      repository,
      checkout,
    } = yield* readProject(projectId, packing || repositoryUrl !== undefined);
    if (
      repositoryUrl &&
      (!repository ||
        normalizeGitHubUrl(repositoryUrl) !==
          normalizeGitHubUrl(`https://github.com/${repository}`))
    )
      return yield* failed({ reason: "invalid-workspace" });
    const remotes = files ? [] : github;
    let cwd = root;
    if (original && original.environmentId !== (yield* environment.getEnvironmentId))
      return yield* failed({ reason: "invalid-workspace" });
    const sourceThread = original?.threadId ?? threadId;
    if (sourceThread) {
      cwd = (yield* originalFolder(projectId, sourceThread)) ?? root;
      baseRef = null;
    }
    const folder = yield* makeFolder;
    const top = remotes.length ? null : yield* find(cwd, ["rev-parse", "--show-toplevel"]);
    if (top) {
      if (path.dirname(top) === top)
        return yield* unreadable("Choose a project below the disk root.", "root");
      const relative = path.relative(top, home);
      if (
        !relative ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
      )
        return yield* unreadable("Choose a project below the home folder or outside it.", "home");
    }
    if (!remotes.length && !top) {
      if (
        baseRef ||
        (yield* fs.exists(path.join(cwd, ".git")).pipe(Effect.orElseSucceed(() => true)))
      )
        return yield* unreadable("Git could not open this checkout.");
      return { snapshot: cwd, unborn: false, files: true };
    }
    let base = yield* findBase(cwd, baseRef);
    if (!base) {
      // An unborn branch has a symbolic HEAD but no ref for findBase to list.
      const head = baseRef && (yield* find(cwd, ["symbolic-ref", "--quiet", "HEAD"]));
      if (baseRef && head !== `refs/heads/${baseRef}`) {
        const branch = remoteBranch(github, baseRef);
        if (branch !== baseRef) base = yield* findBase(cwd, branch);
        baseRef = branch;
      }
      if (!base && (!baseRef || head === `refs/heads/${baseRef}`)) {
        return { snapshot: cwd, unborn: true, files: remotes.length === 0, checkout };
      }
    }
    if (files && !base && baseRef) {
      for (const remote of github) {
        const branch = baseRef;
        const commit = yield* find(cwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/${remote}/${branch}^{commit}`,
        ]);
        if (commit) {
          base = { branch, commit, checkout: null };
          break;
        }
      }
    }
    if (base === null && remotes.length === 0)
      return yield* unreadable("This branch has no local checkout or commits.", "base");
    if (base === null) {
      return {
        base,
        checkout,
        branch: baseRef,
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
    return {
      base,
      branch: base.branch,
      checkout,
      commits,
      cwd,
      folder,
      githubBranch,
      hasUnfinishedMerge: mergeHead !== null,
      remotes,
      status: CheckoutWork.withoutEnv(status),
    };
  });

  type Checkout = Exclude<Effect.Success<ReturnType<typeof inspect>>, { snapshot: string }>;
  const describe = (
    found: Checkout,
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

  const availableBytes = (folder: string) =>
    Effect.tryPromise({
      try: () => NodeFSP.statfs(folder),
      catch: () => unreadable("Cannot check free disk space."),
    }).pipe(Effect.map((disk) => disk.bavail * disk.bsize));

  const tooLarge = (bytes: number, maxBytes: number, hasUncommitted: boolean) =>
    failed({ reason: "local-work-too-large", bytes, maxBytes, hasUncommitted, githubBranch: null });

  const requireObjects = Effect.fn("BoatLocalWork.requireObjects")(function* (
    store: string,
    head: string,
    hasUncommitted: boolean,
    exclude: ReadonlyArray<string> = [],
  ) {
    const bytes = Number(
      yield* read(store, [
        `--git-dir=${store}`,
        "rev-list",
        "--disk-usage",
        "--objects",
        head,
        "--not",
        ...exclude,
      ]),
    );
    const maxBytes = yield* availableBytes(store);
    if (bytes > maxBytes) return yield* tooLarge(bytes, maxBytes, hasUncommitted);
    return bytes;
  });

  /** Fails before Git copies files that cannot fit. Of a file in Git LFS only the pointer goes along. */
  const requireSize = Effect.fn("BoatLocalWork.requireSize")(function* (
    folder: string,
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
    const maxBytes = Math.floor((yield* availableBytes(folder)) / 2);
    if (total(sizes) <= maxBytes) return;
    const filters = yield* work.readFilters(checkout, files);
    const bytes = total(sizes.filter(({ file }) => filters.get(file) !== "lfs"));
    if (bytes <= maxBytes) return;
    return yield* tooLarge(bytes, maxBytes, true);
  });

  const packFound = Effect.fn("BoatLocalWork.packFound")(function* (
    found: Checkout,
    includeUncommitted: boolean,
    pinStart = false,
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
      yield* requireSize(folder, base.checkout, files);
      uncommitted = yield* work.snapshot({
        store,
        checkout: base.checkout,
        base: base.commit,
        config: work.readsFiles(folder),
        // Nobody sees this commit. The VM turns it back into uncommitted changes.
        identity: CheckoutWork.T3_IDENTITY,
        leaveOut: status.nestedRepositories,
        unchanged: status.submodules,
        excludeEnv: true,
      });
    }
    const hasObjects = commits.count > 0 || uncommitted !== null;
    let push: PackedLocalWork["push"];
    let lfsPaths: ReadonlyArray<string> = [];
    if (hasObjects) {
      const head = uncommitted ?? base.commit;
      const full = commits.parents.length === 0;
      const size =
        commits.count > 0
          ? yield* requireObjects(store, head, uncommitted !== null, commits.parents)
          : 0;
      const bytes = full
        ? size
        : yield* work.writeBundle({ store, cwd, head, remotes, file: bundlePath });
      if (full || bytes > MAX_BUNDLE_BYTES) {
        if (!full) {
          yield* fs.remove(bundlePath).pipe(Effect.mapError(({ message }) => unreadable(message)));
          yield* requireObjects(store, head, uncommitted !== null);
        }
        yield* work.preparePush(store, branch, base.commit, head);
        push = { repository: store, head, bytes };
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
      files: remotes.length === 0,
      sent: describe(found, { hasUncommitted, lfsPaths }),
      branch,
      start:
        pinStart || hasObjects || !isOnGitHub
          ? {
              commit: base.commit,
              parents: commits.parents,
              hasBundle: hasObjects && !push,
              hasUncommitted,
            }
          : null,
      bundlePath,
      ...(push && { push }),
    };
  });

  // Complete the saved snapshot with Git objects only. The checkout may have changed since Send.
  const completeSnapshot: LocalWork["Service"]["completeSnapshot"] = Effect.fn(
    "BoatLocalWork.completeSnapshot",
  )(function* ({ projectId, repositoryUrl, subdirectory, baseRef, start, branch, bundlePath }) {
    const { cwd, remotes, checkout } = yield* readProject(projectId, true);
    if (!(yield* fs.exists(cwd).pipe(Effect.orElseSucceed(() => true))))
      return yield* failed({ reason: "project-not-found" });
    if (
      !checkout ||
      checkout.subdirectory !== subdirectory ||
      normalizeGitHubUrl(repositoryUrl) !== normalizeGitHubUrl(checkout.repositoryUrl)
    )
      return yield* failed({ reason: "invalid-workspace" });
    const store = yield* makeStore(cwd, yield* makeFolder);
    let commit = start?.commit;
    if (!start) {
      // A packed branch is already resolved, including a literal branch such as origin/release.
      const selected =
        branch ??
        (baseRef && ((yield* findBase(cwd, baseRef))?.branch ?? remoteBranch(remotes, baseRef)));
      for (const remote of remotes) {
        const prefix = `refs/remotes/${remote}/`;
        const ref = selected
          ? prefix + selected
          : yield* find(cwd, ["symbolic-ref", "--quiet", prefix + "HEAD"]);
        if (
          !ref?.startsWith(prefix) ||
          !(yield* find(cwd, ["check-ref-format", "--normalize", ref]))
        )
          continue;
        commit =
          (yield* find(cwd, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"])) ?? undefined;
        if (commit) {
          branch = ref.slice(prefix.length);
          break;
        }
      }
    }
    if (!commit)
      return yield* unreadable(
        "Fetch the selected GitHub branch on the project machine, then try again.",
        "github-base",
      );
    const head = start?.hasBundle
      ? (yield* read(store, [
          `--git-dir=${store}`,
          "bundle",
          "unbundle",
          bundlePath,
          BUNDLE_REF,
        ])).split(" ")[0]
      : commit;
    if (!head || !/^[0-9a-f]{40}$/.test(head))
      return yield* unreadable("The saved bundle is missing.");
    const bytes = yield* requireObjects(store, head, !!start?.hasUncommitted);
    yield* work.preparePush(store, branch, commit, head);
    return { branch, push: { repository: store, head, bytes } };
  }, asSendError);

  const pack: LocalWork["Service"]["pack"] = Effect.fn("BoatLocalWork.pack")(function* (input) {
    if (input.plain) {
      if (!input.original || input.original.environmentId !== (yield* environment.getEnvironmentId))
        return yield* failed({ reason: "invalid-workspace" });
      return yield* plainFolder(input.projectId, input.original.threadId, "pack");
    }
    const found = yield* inspect(input, !input.files).pipe(asSendError);
    const identity = found.checkout && !input.files ? { checkout: found.checkout } : {};
    if (found.snapshot !== undefined) {
      if (found.unborn && !input.includeUncommitted)
        return yield* unreadable(
          "This repository has no commits. Include uncommitted files.",
          "no-commit",
        );
      const packed = yield* snapshotFolder(
        found.snapshot,
        "pack",
        found.unborn ? "unborn" : "folder",
      );
      return { ...packed, ...identity, files: found.files };
    }
    const packed = yield* packFound(found, input.includeUncommitted, !!input.original).pipe(
      asSendError,
      namesGitHubBranch(found.githubBranch),
    );
    return { ...packed, ...identity };
  });

  return LocalWork.of({
    completeSnapshot,
    githubCheckout: Effect.fn("BoatLocalWork.githubCheckout")((projectId) =>
      readProject(projectId, true).pipe(Effect.map(({ checkout }) => checkout)),
    ),
    read: Effect.fn("BoatLocalWork.read")(function* (input: BoatReadLocalWorkInput) {
      if (input.threadId && (yield* folders.isScratchProject(input.projectId))) {
        return (yield* plainFolder(input.projectId, input.threadId, "count")).sent;
      }
      return yield* inspect(input).pipe(
        Effect.flatMap((found) =>
          found.snapshot === undefined
            ? Effect.succeed({
                ...describe(found),
                ...(input.baseRef && found.branch && { selectedBranch: found.branch }),
              })
            : snapshotFolder(found.snapshot, "count", found.unborn ? "unborn" : "folder").pipe(
                Effect.map(({ sent }) => sent),
              ),
        ),
        asSendError,
      );
    }, Effect.scoped),
    pack,
  });
});

export const layer = Layer.effect(LocalWork, make).pipe(Layer.provide(ProcessRunner.layer));
