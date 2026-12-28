// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the bundle, and names it after its content.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CheckoutWork from "./CheckoutWork.ts";
import type { ThreadCopyFile, ThreadCopyWork } from "./ThreadCopyFormat.ts";
import { startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";

/** The user's machine takes no larger one, see `BoatThreadCopies.ts`. */
export const MAX_WORK_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
/** One such file, like a core dump, must not keep the rest from coming home. */
const MAX_FILE_BYTES = MAX_WORK_BYTES / 2;
/** Git would need too long to pack more than this while the VM stops. */
const MAX_FILES_BYTES = 4 * MAX_WORK_BYTES;
const MAX_FILES = 20_000;
/** The thread's own work must not wait for a look at the others. */
const OTHER_WORKTREES_LIMIT = "3 seconds";
/** The one that a VM clones from, see `ThreadVmPreparation.ts`. */
const REMOTES = ["origin"];
/** A list of threads shows these, so they stay few and short. */
export const NAMED_PATHS = 5;
export const MAX_PATH_CHARS = 200;

type LeftOut = ThreadCopyWork["leftOut"][number];

export interface PackedWork {
  readonly work: ThreadCopyWork;
  readonly file: ThreadCopyFile | null;
}

const NOTHING = {
  branch: null,
  commits: 0,
  uncommittedFiles: 0,
  changedFiles: 0,
  additions: 0,
  deletions: 0,
  leftOut: [],
};
export const unreadableWork = (reason: string): PackedWork => ({
  work: { ...NOTHING, state: "unreadable", problem: reason, fingerprint: null },
  file: null,
});

/** Git LFS only stores and names contents. Any other filter is a program of the repository's choice. */
const isLfsCommand = (command: string) => /^git[- ]lfs /.test(command);

interface PackInput {
  /** A folder in the thread's checkout. */
  readonly cwd: string;
  readonly threadId: ThreadId;
  /** Gets the bundle. Null for no bundle, only a look at what there is. */
  readonly folder: string | null;
  /** What the last call returned. Its file stays when nothing changed. */
  readonly previous: PackedWork | null;
}

/** Packs what a thread's checkout on the VM has and GitHub lacks. The checkout is only read. */
export const make = Effect.gen(function* () {
  const { find, makeStore, read, ...git } = yield* CheckoutWork.make;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** Turns the repository's own filters off, and returns the names of the others. */
  const filtersOff = Effect.fn("ThreadWorkPack.filtersOff")(function* (checkout: string) {
    const { exitCode, stdout } = yield* git.execute(
      checkout,
      ["config", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
      { allowNonZeroExit: true },
    );
    const off = new Set<string>();
    for (const entry of exitCode === 0 ? CheckoutWork.splitPaths(stdout) : []) {
      const at = entry.indexOf("\n");
      const key = entry.slice(0, at === -1 ? undefined : at);
      if (at !== -1 && !isLfsCommand(entry.slice(at + 1))) {
        off.add(key.slice("filter.".length, key.lastIndexOf(".")));
      }
    }
    // `-c` takes the name up to the first `=`, so such a filter would stay on.
    if ([...off].some((name) => name.includes("="))) {
      return yield* new CheckoutWork.CheckoutWorkError({
        message: "A Git filter has a name with =.",
      });
    }
    return [...off].flatMap((name) =>
      ["clean=", "smudge=", "process=", "required=false"].flatMap((setting) => [
        "-c",
        `filter.${name}.${setting}`,
      ]),
    );
  });

  /** Splits uncommitted files into the ones that go along and the ones that stay, with the reason. */
  const choose = Effect.fn("ThreadWorkPack.choose")(function* (
    checkout: string,
    status: CheckoutWork.CheckoutStatus,
  ) {
    const conflicts = new Set(status.conflicts);
    const files = [...status.changed, ...status.untracked].filter((file) => !conflicts.has(file));
    if (files.length > MAX_FILES) return null;
    const filters = files.length === 0 ? new Map() : yield* git.readFilters(checkout, files);
    const sizes = yield* Effect.forEach(
      files,
      (file) =>
        fs.lstat(path.join(checkout, file)).pipe(
          Effect.map(({ size }) => ({ file, size: Number(size) })),
          // Deleted.
          Effect.orElseSucceed(() => ({ file, size: 0 })),
        ),
      { concurrency: 16 },
    );
    const paths = {
      "too-large": new Array<string>(),
      lfs: new Array<string>(),
      filter: new Array<string>(),
    };
    let bytes = 0;
    for (const { file, size } of sizes) {
      const filter = filters.get(file) ?? null;
      if (filter !== null) paths[filter === "lfs" ? "lfs" : "filter"].push(file);
      else if (size > MAX_FILE_BYTES) paths["too-large"].push(file);
      else bytes += size;
    }
    return bytes > MAX_FILES_BYTES ? null : paths;
  });

  /** Files and lines between two commits. */
  const measure = Effect.fnUntraced(function* (store: string, from: string, to: string) {
    const entries = CheckoutWork.splitPaths(
      yield* read(store, [
        `--git-dir=${store}`,
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        from,
        to,
      ]),
    );
    const sum = (field: number) =>
      // A binary file has `-` in place of a number.
      entries.reduce((total, entry) => total + (Number(entry.split("\t")[field]) || 0), 0);
    return { files: entries.length, additions: sum(0), deletions: sum(1) };
  });

  /** The other checkouts of the repository on this VM that have changes, or may have some. */
  const findOtherWork = Effect.fn("ThreadWorkPack.findOtherWork")(function* (
    checkout: string,
    scratch: string,
  ) {
    const others = (yield* git.readWorktrees(checkout)).flatMap(({ folder, isGone }) =>
      isGone || folder === checkout ? [] : [folder],
    );
    const found = yield* Effect.filter(
      others,
      (folder) =>
        filtersOff(folder).pipe(
          Effect.flatMap((off) => git.readStatus(folder, [...git.readsFiles(scratch), ...off])),
          Effect.map(({ ignoredFiles: _files, ignoredFolders: _folders, ...status }) =>
            Object.values(status).some((paths) => paths.length > 0),
          ),
          Effect.orElseSucceed(() => true),
        ),
      { concurrency: 4 },
    ).pipe(Effect.timeoutOption(OTHER_WORKTREES_LIMIT));
    return Option.getOrElse(found, () => others);
  });

  const hashFile = Effect.fnUntraced(function* (file: string) {
    const hash = NodeCrypto.createHash("sha256");
    yield* fs
      .stream(file)
      .pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
    return hash.digest("hex");
  });

  const inspect = Effect.fn("ThreadWorkPack.inspect")(function* (
    input: PackInput,
    scratch: string,
  ): Effect.fn.Return<
    PackedWork,
    CheckoutWork.CheckoutWorkError | PlatformError.PlatformError,
    Scope.Scope
  > {
    const { cwd, folder, previous, threadId } = input;
    const [checkout, head, branch, start, sentChanges] = yield* Effect.all([
      find(cwd, ["rev-parse", "--show-toplevel"]),
      find(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
      find(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      find(cwd, ["rev-parse", "--verify", "--quiet", `${startRef(threadId)}^{commit}`]),
      find(cwd, ["rev-parse", "--verify", "--quiet", `${uncommittedRef(threadId)}^{commit}`]),
    ]);
    if (checkout === null || head === null) return unreadableWork("no-checkout");
    const config = [...git.readsFiles(scratch), ...(yield* filtersOff(checkout))];
    const [{ count, parents }, status] = yield* Effect.all(
      [git.readCommits(checkout, head, REMOTES), git.readStatus(checkout, config)],
      { concurrency: 2 },
    );
    if (count > 0 && parents.length === 0) return unreadableWork("no-common-commit");

    const chosen = yield* choose(checkout, status);
    const store = yield* makeStore(checkout, scratch);
    const unchanged = [
      ...status.conflicts,
      ...status.submodules,
      ...(chosen === null ? [] : [...chosen["too-large"], ...chosen.lfs, ...chosen.filter]),
    ];
    const hasIdentity = (yield* find(checkout, ["config", "user.email"])) !== null;
    const uncommitted =
      chosen === null || status.changed.length + status.untracked.length === 0
        ? null
        : yield* git.snapshot({
            store,
            checkout,
            base: head,
            config,
            identity: hasIdentity ? {} : CheckoutWork.T3_IDENTITY,
            leaveOut: status.nestedRepositories,
            unchanged,
          });

    // The user has everything up to here at home.
    const startsHere = start !== null && start === head;
    const isAfterStart =
      start !== null && (yield* find(checkout, ["merge-base", start, head])) === start;
    const commits =
      start === null
        ? count
        : Number(
            yield* find(checkout, [
              "rev-list",
              "--count",
              head,
              "--not",
              start,
              ...REMOTES.map((remote) => `--remotes=${remote}`),
            ]),
          );
    const treeOf = (commit: string) =>
      read(store, [`--git-dir=${store}`, "rev-parse", `${commit}^{tree}`]);
    const before = startsHere && sentChanges !== null ? sentChanges : head;
    const hasChanges =
      uncommitted !== null && (yield* treeOf(uncommitted)) !== (yield* treeOf(before));

    const detached = (yield* git.readWorktrees(checkout)).flatMap((worktree) =>
      worktree.branch === null && !/^0*$/.test(worktree.head ?? "") ? [worktree.head!] : [],
    );
    const branches = Number(
      yield* find(checkout, [
        "rev-list",
        "--count",
        "--branches",
        ...detached,
        "--not",
        head,
        ...(start === null ? [] : [start]),
        ...REMOTES.map((remote) => `--remotes=${remote}`),
      ]),
    );
    const stashes = (yield* find(checkout, ["stash", "list", "--format=%H"]))?.split("\n") ?? [];
    const last = hasChanges ? uncommitted : head;
    const lfs = commits > 0 ? yield* git.readLfsPaths(store, parents, head) : [];
    const leftOut = (
      [
        ["too-large", chosen?.["too-large"]],
        ["conflict", status.conflicts],
        ["submodule", status.submodules],
        ["nested-repository", status.nestedRepositories],
        ["lfs", [...new Set([...(chosen?.lfs ?? []), ...lfs])]],
        ["filter", chosen?.filter],
        ["staged", status.staged],
        ["other-worktrees", yield* findOtherWork(checkout, scratch)],
        ["ignored", [...status.ignoredFiles, ...status.ignoredFolders]],
      ] as const
    ).flatMap(([reason, paths = []]): ReadonlyArray<LeftOut> =>
      paths.length === 0
        ? []
        : [
            {
              reason,
              count: paths.length,
              paths: CheckoutWork.firstPaths(paths, NAMED_PATHS).map((entry) =>
                entry.slice(0, MAX_PATH_CHARS),
              ),
            },
          ],
    );
    const summary = {
      ...NOTHING,
      branch,
      problem: null,
      fingerprint: null,
      leftOut: [
        ...leftOut,
        ...(branches > 0
          ? [{ reason: "other-branches" as const, count: branches, paths: [] }]
          : []),
        ...(stashes.length > 0
          ? [{ reason: "stash" as const, count: stashes.length, paths: [] }]
          : []),
      ],
    };
    if (chosen === null) {
      const uncommittedFiles = status.changed.length + status.untracked.length;
      return {
        work: {
          ...summary,
          state: "too-large" as const,
          commits,
          uncommittedFiles,
          changedFiles: uncommittedFiles,
        },
        file: null,
      };
    }
    if (commits === 0 && !hasChanges) {
      return { work: { ...summary, state: "none" as const }, file: null };
    }

    // A merge of GitHub's branch must not count as the thread's work.
    const [base = head] =
      (yield* find(checkout, [
        "merge-base",
        "--independent",
        ...(isAfterStart ? [start] : []),
        ...parents,
      ]))?.split("\n") ?? [];
    const [all, own] = yield* Effect.all([
      measure(
        store,
        isAfterStart && base === start && sentChanges !== null ? sentChanges : base,
        last,
      ),
      hasChanges ? measure(store, before, last) : Effect.succeed({ files: 0 }),
    ]);
    const fingerprint = NodeCrypto.hash(
      "sha256",
      [head, hasChanges ? yield* treeOf(last) : "", String(count)].join("\n"),
      "hex",
    );
    const found = {
      ...summary,
      commits,
      uncommittedFiles: own.files,
      changedFiles: all.files,
      additions: all.additions,
      deletions: all.deletions,
      fingerprint,
    };
    if (folder === null) return { work: { ...found, state: "saved" as const }, file: null };
    if (previous?.work.fingerprint === fingerprint) {
      const { file, work } = previous;
      // Git gives another commit each time, so the user would get a second branch of the same work.
      if (work.state === "too-large") return { work: { ...found, state: work.state }, file: null };
      const size =
        file &&
        (yield* fs.stat(path.join(folder, file.name)).pipe(
          Effect.map((stat) => Number(stat.size)),
          Effect.orElseSucceed(() => null),
        ));
      if (file && size === file.bytes) return { work: { ...found, state: "saved" as const }, file };
    }

    const packed = path.join(scratch, "bundle");
    const bytes = yield* git.writeBundle({
      store,
      cwd: checkout,
      head: last,
      remotes: REMOTES,
      file: packed,
    });
    if (bytes > MAX_WORK_BYTES) {
      return { work: { ...found, state: "too-large" as const }, file: null };
    }
    const sha256 = yield* hashFile(packed);
    const name = `work-${sha256.slice(0, 16)}.bundle`;
    yield* fs.open(packed, { flag: "r+" }).pipe(
      Effect.flatMap((open) => open.sync),
      Effect.scoped,
    );
    yield* fs.rename(packed, path.join(folder, name));
    return {
      work: { ...found, state: "saved" as const },
      file: { kind: "work", name, bytes, sha256 },
    };
  });

  return Effect.fn("ThreadWorkPack.pack")((input: PackInput) =>
    fs
      .makeTempDirectoryScoped({
        prefix: "packing-",
        ...(input.folder !== null && { directory: input.folder }),
      })
      .pipe(
        Effect.flatMap((scratch) => inspect(input, scratch)),
        Effect.scoped,
      ),
  );
});
