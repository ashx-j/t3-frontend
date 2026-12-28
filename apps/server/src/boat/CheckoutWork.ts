import { BOAT_LOCAL_WORK_MAX_PATHS, isLikelySecret } from "@t3tools/contracts/boat/localWork";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { BUNDLE_REF } from "./ThreadVmLocalWork.ts";

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 2 * 60_000;

/** For a commit that nobody made by hand. */
export const T3_IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@localhost",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@localhost",
};

export class CheckoutWorkError extends Schema.TaggedError<CheckoutWorkError>()(
  "CheckoutWorkError",
  { message: Schema.String },
) {}
const unreadable = (message: string) => new CheckoutWorkError({ message });

export interface CheckoutStatus {
  readonly changed: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<string>;
  readonly ignoredFiles: ReadonlyArray<string>;
  /** Git does not look into them. Each ends with a slash. */
  readonly ignoredFolders: ReadonlyArray<string>;
  /** Changed files whose staged version is neither the last commit's nor the file's own. */
  readonly staged: ReadonlyArray<string>;
  /** Merge conflicts. `changed` has them too. */
  readonly conflicts: ReadonlyArray<string>;
  readonly submodules: ReadonlyArray<string>;
  readonly nestedRepositories: ReadonlyArray<string>;
}
export const NO_STATUS: CheckoutStatus = {
  changed: [],
  untracked: [],
  ignoredFiles: [],
  ignoredFolders: [],
  staged: [],
  conflicts: [],
  submodules: [],
  nestedRepositories: [],
};

export const splitPaths = (output: string) => output.split("\0").filter((entry) => entry !== "");

/** Reads `git status --porcelain=v2 -z` without renames. */
function parseStatus(output: string): CheckoutStatus {
  const status = {
    changed: new Array<string>(),
    untracked: new Array<string>(),
    ignoredFiles: new Array<string>(),
    ignoredFolders: new Array<string>(),
    staged: new Array<string>(),
    conflicts: new Array<string>(),
    submodules: new Array<string>(),
    nestedRepositories: new Array<string>(),
  };
  for (const entry of splitPaths(output)) {
    const fields = entry.split(" ");
    switch (fields[0]) {
      case "1":
      case "u": {
        const path = fields.slice(fields[0] === "1" ? 8 : 10).join(" ");
        const isSubmodule = fields[2]?.startsWith("S") === true;
        (isSubmodule ? status.submodules : status.changed).push(path);
        if (fields[0] === "u") status.conflicts.push(path);
        // Two letters: what differs from the last commit in the index, and from the index in the file.
        else if (!isSubmodule && !fields[1]?.includes(".")) status.staged.push(path);
        break;
      }
      case "?": {
        const path = entry.slice(2);
        (path.endsWith("/") ? status.nestedRepositories : status.untracked).push(path);
        break;
      }
      case "!":
        (entry.endsWith("/") ? status.ignoredFolders : status.ignoredFiles).push(entry.slice(2));
        break;
    }
  }
  return status;
}

export const firstPaths = (paths: ReadonlyArray<string>, count = BOAT_LOCAL_WORK_MAX_PATHS) =>
  [
    ...paths.filter((path) => isLikelySecret(path)),
    ...paths.filter((path) => !isLikelySecret(path)),
  ].slice(0, count);

/** Git's own reason, which can follow warnings and come before the line that only says it failed. */
function gitReason(stderr: string): string {
  const lines = stderr.trim().split(/\r?\n/);
  const reason = lines.find((line) => /^(error|fatal): /.test(line)) ?? lines.at(-1);
  return (reason || "It gave no reason.").slice(0, 500);
}

/**
 * Reads what a checkout has and GitHub lacks. The checkout is never written to, and none of its hooks
 * run: new objects, the index they are made with and their ref go into a store of the caller's.
 */
export const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** Keeps a command that reads the files from running the repository's monitor or writing to `.git`. */
  const readsFiles = (folder: string) => [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "splitIndex.sharedIndexExpire=never",
    // Git LFS keeps a copy of each changed file that Git compares.
    "-c",
    `lfs.storage=${path.join(folder, "lfs")}`,
  ];

  const execute = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Pick<
      GitVcsDriver.ExecuteGitInput,
      "env" | "stdin" | "allowNonZeroExit" | "raisesOomScore"
    > = {},
  ) =>
    driver
      .execute({
        operation: "CheckoutWork",
        cwd,
        args,
        timeoutMs: TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...options,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.mapError(({ detail }: GitCommandError) => unreadable(detail)),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0 || options.allowNonZeroExit === true,
          ({ stderr }) => unreadable(gitReason(stderr)),
        ),
      );
  const read = (...input: Parameters<typeof execute>) =>
    execute(...input).pipe(Effect.map(({ stdout }) => stdout));
  /** The answer without its line end, or null when Git found nothing. */
  const find = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Pick<GitVcsDriver.ExecuteGitInput, "env"> = {},
  ) =>
    execute(cwd, args, { ...options, allowNonZeroExit: true }).pipe(
      Effect.map(({ exitCode, stdout }) =>
        exitCode === 0 ? stdout.replace(/\r?\n$/, "") || null : null,
      ),
    );

  /** `config` is `readsFiles` and whatever else the caller turns off. */
  const readStatus = (checkout: string, config: ReadonlyArray<string>) =>
    read(checkout, [
      ...config,
      "status",
      "--porcelain=v2",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      // Names an ignored folder, not everything in it.
      "--ignored=matching",
      "--ignore-submodules=none",
    ]).pipe(Effect.map(parseStatus));

  /**
   * The commits that no branch of `remotes` has, and the ones there that they build on. Those are none
   * for a history of its own.
   */
  const readCommits = Effect.fn("CheckoutWork.readCommits")(function* (
    cwd: string,
    commit: string,
    remotes: ReadonlyArray<string>,
  ) {
    const lines = (yield* read(cwd, [
      "rev-list",
      "--boundary",
      commit,
      "--not",
      ...remotes.map((remote) => `--remotes=${remote}`),
    ]))
      .split("\n")
      .filter((line) => line !== "");
    const parents = lines.flatMap((line) => (line.startsWith("-") ? [line.slice(1)] : []));
    const count = lines.length - parents.length;
    return { count, parents: count === 0 ? [commit] : parents };
  });

  /** All checkouts of the repository, with the branch of each, also one that has no commit yet. `head` is a commit. */
  const readWorktrees = (cwd: string) =>
    read(cwd, ["worktree", "list", "--porcelain"]).pipe(
      Effect.map((output) =>
        output.split("\n\n").flatMap((block) => {
          const lines = block.split("\n");
          const valueOf = (name: string) =>
            lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
          const folder = valueOf("worktree");
          if (folder === null || lines.includes("bare")) return [];
          const branch = valueOf("branch")?.replace(/^refs\/heads\//, "") ?? null;
          const isGone = valueOf("prunable") !== null;
          return [{ folder, branch, head: valueOf("HEAD"), isGone }];
        }),
      ),
    );

  /** The value of the attribute `filter` of each file, such as `lfs`, or null. */
  const readFilters = Effect.fnUntraced(function* (checkout: string, files: ReadonlyArray<string>) {
    const fields = splitPaths(
      yield* read(checkout, ["check-attr", "-z", "--stdin", "filter"], {
        stdin: files.join("\0"),
      }),
    );
    const filters = new Map<string, string | null>();
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const value = fields[at + 2]!;
      filters.set(fields[at]!, value === "unspecified" || value === "unset" ? null : value);
    }
    return filters;
  });

  /** A repository that reads the checkout's objects and keeps new ones to itself. */
  const makeStore = Effect.fn("CheckoutWork.makeStore")(
    function* (cwd: string, directory: string) {
      const store = path.join(directory, "objects.git");
      const pathOf = (name: string) =>
        read(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name]).pipe(
          Effect.map((output) => output.replace(/\r?\n$/, "")),
        );
      yield* execute(directory, ["init", "--quiet", "--bare", "--template=", store]);
      yield* fs.makeDirectory(path.join(store, "objects", "info"), { recursive: true });
      yield* fs.writeFileString(
        path.join(store, "objects", "info", "alternates"),
        `${yield* pathOf("objects")}\n`,
      );
      const shallow = yield* pathOf("shallow");
      if (yield* fs.exists(shallow)) yield* fs.copyFile(shallow, path.join(store, "shallow"));
      return store;
    },
    Effect.catchTags({ PlatformError: ({ message }) => Effect.fail(unreadable(message)) }),
  );

  /**
   * The checkout's files as a commit on `base`, or null when they are the same. Only `store` is
   * written. A path of `leaveOut` stays as the index has it, and one of `unchanged` as `base` has it.
   */
  const snapshot = Effect.fn("CheckoutWork.snapshot")(
    function* (input: {
      readonly store: string;
      readonly checkout: string;
      readonly base: string;
      readonly config: ReadonlyArray<string>;
      readonly identity: Partial<typeof T3_IDENTITY>;
      readonly leaveOut: ReadonlyArray<string>;
      readonly unchanged?: ReadonlyArray<string>;
    }) {
      const { base, checkout, config, identity, leaveOut, store, unchanged = [] } = input;
      const index = path.join(store, "checkout-index");
      const env = {
        ...identity,
        GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: path.join(store, "objects"),
      };
      // Git otherwise refuses files outside a sparse checkout's folders. Older versions take them.
      const sparse =
        (yield* find(checkout, ["config", "--type=bool", "core.sparseCheckout"])) === "true" &&
        /--(\[no-\])?sparse\b/.test(
          yield* execute(checkout, ["add", "-h"], { allowNonZeroExit: true }).pipe(
            Effect.map(({ stderr, stdout }) => stdout + stderr),
          ),
        );
      const own = (yield* read(checkout, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ])).replace(/\r?\n$/, "");
      if (yield* fs.exists(own)) {
        const { mtime } = yield* fs.stat(own);
        yield* fs.copyFile(own, index);
        // Git trusts a file's saved size and time only if the index is younger than the file.
        if (Option.isSome(mtime)) {
          const seconds = (mtime.value.getTime() - 1) / 1000;
          yield* fs.utimes(index, seconds, seconds);
        }
      }
      yield* execute(
        checkout,
        [
          ...config,
          // Only the bundle has to be small, and Git compresses the files again for it.
          "-c",
          "core.looseCompression=0",
          "-c",
          "pack.compression=0",
          "add",
          "--all",
          ...(sparse ? ["--sparse"] : []),
          "--",
          ":/",
          ...[...leaveOut, ...unchanged].map((entry) => `:(top,exclude,literal)${entry}`),
        ],
        { env },
      );
      if (unchanged.length > 0) {
        const kept = yield* read(checkout, [
          "--literal-pathspecs",
          "ls-tree",
          "-r",
          "-z",
          "--full-tree",
          base,
          "--",
          ...unchanged,
        ]);
        const removed = unchanged.map((entry) => `0 ${"0".repeat(base.length)}\t${entry}\0`);
        yield* execute(checkout, ["update-index", "-z", "--index-info"], {
          env,
          stdin: removed.join("") + kept,
        });
      }
      const tree = (yield* read(checkout, [...config, "write-tree"], { env })).trim();
      if (tree === (yield* read(checkout, ["rev-parse", `${base}^{tree}`])).trim()) return null;
      const args = ["commit-tree", tree, "-p", base, "-m", "Uncommitted changes"];
      return (yield* read(checkout, args, { env })).trim();
    },
    Effect.catchTags({ PlatformError: ({ message }) => Effect.fail(unreadable(message)) }),
  );

  /** The files in Git LFS whose version in `head` none of `parents` has. */
  const readLfsPaths = Effect.fnUntraced(function* (
    store: string,
    parents: ReadonlyArray<string>,
    head: string,
  ) {
    let paths: ReadonlyArray<string> | undefined;
    for (const parent of parents) {
      const changed = new Set(
        splitPaths(
          yield* read(store, [
            `--git-dir=${store}`,
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--diff-filter=d",
            // Every change to such a file changes this line of its pointer.
            "-G^oid sha256:[0-9a-f]{64}$",
            parent,
            head,
          ]),
        ),
      );
      paths = paths === undefined ? [...changed] : paths.filter((entry) => changed.has(entry));
      if (paths.length === 0) break;
    }
    return paths ?? [];
  });

  /** What `cwd` knows of GitHub's branches, as lines for `--stdin` that leave out their commits. */
  const readGitHubBranches = (cwd: string, remotes: ReadonlyArray<string>) =>
    read(cwd, [
      "for-each-ref",
      "--format=^%(objectname)",
      ...remotes.map((remote) => `refs/remotes/${remote}`),
    ]);

  /** The commits from GitHub's branches up to `head` as a bundle. Returns its size. */
  const writeBundle = Effect.fn("CheckoutWork.writeBundle")(function* (input: {
    readonly store: string;
    readonly cwd: string;
    readonly head: string;
    readonly remotes: ReadonlyArray<string>;
    readonly file: string;
  }) {
    const { cwd, file, head, remotes, store } = input;
    yield* execute(store, [`--git-dir=${store}`, "update-ref", BUNDLE_REF, head]);
    const onGitHub = yield* readGitHubBranches(cwd, remotes);
    yield* execute(
      store,
      [
        `--git-dir=${store}`,
        "-c",
        "pack.compression=1",
        "bundle",
        "create",
        "--quiet",
        file,
        "--stdin",
      ],
      { stdin: `${BUNDLE_REF}\n${onGitHub}` },
    );
    return yield* fs.stat(file).pipe(
      Effect.map(({ size }) => Number(size)),
      Effect.mapError(({ message }) => unreadable(message)),
    );
  });

  return {
    execute,
    find,
    makeStore,
    read,
    readCommits,
    readFilters,
    readGitHubBranches,
    readLfsPaths,
    readsFiles,
    readStatus,
    readWorktrees,
    snapshot,
    writeBundle,
  };
});
