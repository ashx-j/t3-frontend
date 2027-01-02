// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the bundle, and names it after its content.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect lacks nanosecond change times.
import * as NodeFSP from "node:fs/promises";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { MAX_STORED_FILE_WORK_BYTES } from "@t3tools/contracts/boat/threadCopy";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  plainFolderAttributes,
  plainFolderCheck,
  plainFolderExcluded,
  plainFolderHistory,
  plainFolderList,
} from "@t3tools/shared/boat/transferScripts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CheckoutWork from "./CheckoutWork.ts";
import type { ThreadCopyFile, ThreadCopyWork } from "./ThreadCopyFormat.ts";
import { START_REFS, startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";

/** The user's machine takes no larger one, see `BoatThreadCopies.ts`. */
export const MAX_WORK_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
const AT_STOP = {
  /** One such file, like a core dump, must not keep the rest from coming home. */
  fileBytes: MAX_WORK_BYTES / 2,
  /** Git would need too long to pack more than this while the VM stops. */
  bytes: 4 * MAX_WORK_BYTES,
  files: 20_000,
};
/** For a user who asked for all of it, and learns its size before the download. */
const ON_REQUEST = { fileBytes: Infinity, bytes: Infinity, files: Infinity };
const ON_REQUEST_GIT = { timeoutMs: 60 * 60_000, maxOutputBytes: 256 * 1024 * 1024 };
/** What `takeScript` counts for a file or folder on top of its content. */
const ENTRY_BYTES = 4096;
/** The thread's own work must not wait for a look at the others. */
const OTHER_WORKTREES_LIMIT = "3 seconds";
/** The one that a VM clones from, see `ThreadVmPreparation.ts`. */
const REMOTES = ["origin"];
/** Of a folder that is only there while Git packs. */
export const PACKING_PREFIX = "packing-";
/** A list of threads shows these, so they stay few and short. */
export const NAMED_PATHS = 5;
export const MAX_PATH_CHARS = 200;

type LeftOut = ThreadCopyWork["leftOut"][number];

export interface PackedWork {
  readonly work: ThreadCopyWork;
  readonly file: ThreadCopyFile | null;
  /** The size of what is at `refs/t3b/result`, as `BoatThreadWorkTicket` has it. */
  readonly bytes?: number;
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
  readonly plain?: boolean;
  readonly fileProject?: boolean;
  readonly allowFileFallback?: boolean;
  readonly threadId: ThreadId;
  /** Gets the bundle. Null for no bundle, only a look at what there is. */
  readonly folder: string | null;
  /** What the last call returned. Its file stays when nothing changed. */
  readonly previous: PackedWork | null;
  /** Where to put a bare repository with the work at `refs/t3b/result`, in place of a bundle. */
  readonly result?: string;
}

const makeWith = Effect.fnUntraced(function* (
  limits: typeof AT_STOP,
  { find, makeStore, read, ...git }: Effect.Success<typeof CheckoutWork.make>,
) {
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
    fileProject: boolean,
  ) {
    const conflicts = new Set(status.conflicts);
    const files = [...status.changed, ...status.untracked].filter((file) => !conflicts.has(file));
    if (files.length > limits.files) return null;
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
    const large: string[] = [];
    let bytes = 0;
    for (const { file, size } of sizes) {
      const filter = filters.get(file) ?? null;
      if (filter !== null) paths[filter === "lfs" ? "lfs" : "filter"].push(file);
      else {
        if (size > AT_STOP.fileBytes) large.push(file);
        if (size > (fileProject ? limits.bytes : limits.fileBytes)) paths["too-large"].push(file);
        else bytes += size;
      }
    }
    if (bytes > limits.bytes) return null;
    const stamps = yield* Effect.forEach(
      large,
      (file) =>
        Effect.tryPromise({
          try: () => NodeFSP.lstat(path.join(checkout, file), { bigint: true }),
          catch: () =>
            new CheckoutWork.CheckoutWorkError({ message: "Could not stat a large file." }),
        }).pipe(
          Effect.map(({ size, mode, mtimeNs, ctimeNs }) => [
            file,
            String(size),
            String(mode),
            String(mtimeNs),
            String(ctimeNs),
          ]),
        ),
      { concurrency: 16 },
    );
    return { ...paths, large, stamps };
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
    return {
      paths: entries.map((entry) => entry.split("\t").slice(2).join("\t")),
      additions: sum(0),
      deletions: sum(1),
    };
  });

  /** How much more room the files of `to` take than those of `from`. `takeScript` weighs them again. */
  const weigh = Effect.fnUntraced(function* (store: string, from: string, to: string) {
    const raw = ["diff-tree", "-r", "-t", "--raw", "--no-renames", from, to];
    const added = new Map<string, number>();
    let entries = 0;
    for (const line of (yield* read(store, [`--git-dir=${store}`, ...raw])).split("\n")) {
      const [oldMode, mode, before, after] = line.slice(1).split(" ");
      for (const [kind, oid, by] of [
        [oldMode, before, -1],
        [mode, after, 1],
      ] as const) {
        if (!kind || !oid || kind === "000000") continue;
        entries += by;
        if (kind !== "040000" && kind !== "160000") added.set(oid, (added.get(oid) ?? 0) + by);
      }
    }
    const sizes = yield* read(
      store,
      [`--git-dir=${store}`, "cat-file", "--batch-check=%(objectname) %(objectsize)"],
      { stdin: [...added.keys()].join("\n") },
    );
    let bytes = entries * ENTRY_BYTES;
    for (const line of sizes.split("\n")) {
      const [oid = "", size] = line.split(" ");
      bytes += (Number(size) || 0) * (added.get(oid) ?? 0);
    }
    return Math.max(0, bytes);
  });

  /** Makes one pack of what GitHub lacks, so that its size is known. Returns that. */
  const packResult = Effect.fn("ThreadWorkPack.packResult")(function* (
    store: string,
    checkout: string | null,
    commit: string,
  ) {
    const inStore = `--git-dir=${store}`;
    yield* git.execute(store, [inStore, "update-ref", "refs/t3b/result", commit]);
    const folder = path.join(store, "objects", "pack");
    const options = [...CheckoutWork.BIG_FILES, "-c", "pack.compression=1"];
    const onGitHub = checkout === null ? "" : yield* git.readGitHubBranches(checkout, REMOTES);
    const name = (yield* read(
      store,
      [inStore, ...options, "pack-objects", "--revs", "--quiet", path.join(folder, "pack")],
      { stdin: `refs/t3b/result\n${onGitHub}` },
    )).trim();
    for (const file of yield* fs.readDirectory(folder)) {
      if (!file.includes(name)) yield* fs.remove(path.join(folder, file));
    }
    yield* git.execute(store, [inStore, "prune-packed", "--quiet"]);
    return Number((yield* fs.stat(path.join(folder, `pack-${name}.pack`))).size);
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

  const bundle = Effect.fn("ThreadWorkPack.bundle")(function* (
    store: string,
    scratch: string,
    folder: string,
    last: string,
    found: Omit<ThreadCopyWork, "state" | "fingerprint"> & { readonly fingerprint: string },
    github: { checkout: string; start: string | null; unborn: boolean } | null,
  ) {
    const packed = path.join(scratch, "bundle");
    const bytes = yield* git.writeBundle({
      store,
      cwd: github?.checkout ?? store,
      head: last,
      remotes: github ? REMOTES : [],
      ...(github?.start && { start: github.start }),
      unborn: github?.unborn ?? false,
      file: packed,
    });
    if (bytes > (github ? MAX_WORK_BYTES : MAX_STORED_FILE_WORK_BYTES)) {
      return {
        work: {
          ...found,
          state: "too-large" as const,
          resultFingerprint: found.resultFingerprint ?? found.fingerprint,
        },
        file: null,
      };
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

  const inspect = Effect.fn("ThreadWorkPack.inspect")(function* (
    input: PackInput,
    scratch: string,
  ): Effect.fn.Return<
    PackedWork,
    CheckoutWork.CheckoutWorkError | PlatformError.PlatformError,
    Scope.Scope
  > {
    const { cwd, folder, previous, threadId } = input;
    const [checkout, head, branch, start, sentChanges, merged] = yield* Effect.all([
      find(cwd, ["rev-parse", "--show-toplevel"]),
      find(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
      find(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      find(cwd, ["rev-parse", "--verify", "--quiet", `${startRef(threadId)}^{commit}`]),
      find(cwd, ["rev-parse", "--verify", "--quiet", `${uncommittedRef(threadId)}^{commit}`]),
      find(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]),
    ]);
    if (checkout === null || head === null) return unreadableWork("no-checkout");
    const config = [...git.readsFiles(scratch), ...(yield* filtersOff(checkout))];
    const [{ count, parents }, status] = yield* Effect.all(
      [
        git.readCommits(checkout, head, REMOTES),
        git.readStatus(checkout, config).pipe(Effect.map(CheckoutWork.withoutEnv)),
      ],
      { concurrency: 2 },
    );
    if (count > 0 && parents.length === 0 && !start) return unreadableWork("no-common-commit");
    // A GitHub checkout supplied by the project machine has no origin refs for bundle prerequisites.
    const fallback = input.allowFileFallback && parents.length === 0;
    const unborn =
      !!(fallback || input.result) &&
      (yield* find(checkout, ["config", "--local", "--bool", "t3boat.unborn"])) === "true";

    const chosen = yield* choose(checkout, status, input.fileProject === true);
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
            stableDate: true,
            excludeEnv: true,
            leaveOut: status.nestedRepositories,
            unchanged,
          });

    // The user has everything up to here at home.
    const startsHere = start !== null && start === head;
    const common = start && (yield* find(checkout, ["merge-base", start, head]));
    const isAfterStart = start !== null && common === start;
    if (fallback && !unborn && !common) return unreadableWork("no-common-commit");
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
      worktree.branch === null && worktree.head !== sentChanges && !/^0*$/.test(worktree.head ?? "")
        ? [worktree.head!]
        : [],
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
    const lfs =
      commits > 0
        ? yield* git.readLfsPaths(
            store,
            parents.length === 0 && isAfterStart ? [start] : parents,
            head,
          )
        : [];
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
    // Compare the same Git changes on both paths, even when only the fetch includes the large blobs.
    const resultFingerprint = chosen?.large.length
      ? NodeCrypto.hash(
          "sha256",
          [
            head,
            count,
            chosen.stamps.length,
            ...chosen.stamps.flat(),
            yield* read(store, [
              `--git-dir=${store}`,
              "diff-tree",
              "-r",
              "--raw",
              "--no-abbrev",
              "--no-renames",
              "-z",
              head,
              uncommitted ?? head,
              "--",
              ...chosen.large.map((file) => `:(top,exclude,literal)${file}`),
            ]),
          ].join("\0"),
          "hex",
        )
      : undefined;
    const summary = {
      ...NOTHING,
      ...(resultFingerprint && { resultFingerprint }),
      branch,
      problem: null,
      fingerprint: null,
      leftOut: [
        ...leftOut,
        ...(merged === null ? [] : [{ reason: "merge" as const, count: 1, paths: [] }]),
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
        ...(start && (isAfterStart || unborn) ? [start] : []),
        ...parents,
      ]))?.split("\n") ?? [];
    const [all, own] = yield* Effect.all([
      measure(
        store,
        isAfterStart && base === start && sentChanges !== null ? sentChanges : base,
        last,
      ),
      hasChanges ? measure(store, before, last) : Effect.succeed({ paths: [] }),
    ]);
    const bundleStart = fallback && !unborn ? start : null;
    const fingerprint = NodeCrypto.hash(
      "sha256",
      [
        head,
        hasChanges ? yield* treeOf(last) : "",
        String(count),
        ...(bundleStart ? [bundleStart] : fallback && unborn ? ["unborn"] : []),
      ].join("\n"),
      "hex",
    );
    // Until the agent commits them, the changes that came along are uncommitted here as well.
    const changed = new Set(all.paths);
    const shallow =
      input.fileProject === true &&
      !input.result &&
      folder !== null &&
      (yield* fs.exists(path.join(store, "shallow")));
    const found = {
      ...summary,
      ...(shallow && { folderRepositories: ["."] }),
      commits,
      uncommittedFiles:
        isAfterStart && sentChanges !== null
          ? own.paths.filter((file) => changed.has(file)).length
          : own.paths.length,
      changedFiles: all.paths.length,
      additions: all.additions,
      deletions: all.deletions,
      fingerprint,
    };
    if (input.result) {
      const packed = yield* packResult(store, checkout, last);
      const base =
        parents.length === 0
          ? start
          : (yield* find(checkout, ["merge-base", "--independent", ...parents]))?.split("\n")[0];
      const bytes =
        packed + (yield* weigh(store, unborn ? CheckoutWork.EMPTY_TREE : (base ?? head), last));
      yield* fs.rename(store, input.result);
      return { work: { ...found, state: "saved" as const }, file: null, bytes };
    }
    if (folder === null) return { work: { ...found, state: "saved" as const }, file: null };
    const tooLarge = {
      ...found,
      state: "too-large" as const,
      resultFingerprint: resultFingerprint ?? fingerprint,
    };
    if (
      previous?.work.fingerprint === fingerprint &&
      !!previous.work.folderRepositories?.length === shallow
    ) {
      const { file, work } = previous;
      if (work.state === "too-large") return { work: tooLarge, file: null };
      const size =
        file &&
        (yield* fs.stat(path.join(folder, file.name)).pipe(
          Effect.map((stat) => Number(stat.size)),
          Effect.orElseSucceed(() => null),
        ));
      if (file && size === file.bytes) return { work: { ...found, state: "saved" as const }, file };
    }

    // Bundles cannot encode shallow boundaries. Save the filtered tree without missing parents.
    if (shallow) {
      const snapshot = (yield* read(
        store,
        ["--git-dir=" + store, "commit-tree", last + "^{tree}", "-m", "Thread files"],
        { env: CheckoutWork.T3_IDENTITY },
      )).trim();
      return yield* bundle(store, scratch, folder, snapshot, found, null);
    }
    return yield* bundle(
      store,
      scratch,
      folder,
      last,
      found,
      input.fileProject ? null : { checkout, start: bundleStart, unborn },
    );
  });

  const folderWork = Effect.fn("ThreadWorkPack.folderWork")(function* (
    { cwd, result, folder }: PackInput,
    scratch: string,
  ): Effect.fn.Return<PackedWork, CheckoutWork.CheckoutWorkError | PlatformError.PlatformError> {
    if ((yield* fs.lstat(cwd)).type !== "Directory") return unreadableWork("no-scratch-folder");
    // A separate index treats even committed secrets as plain files, and never uses the project's filters.
    const store = path.join(scratch, "snapshot.git");
    yield* git.execute(scratch, ["init", "--quiet", "--bare", "--template=", store]);
    yield* fs.makeDirectory(path.join(store, "info"), { recursive: true });
    yield* fs.writeFileString(path.join(store, "info", "attributes"), plainFolderAttributes + "\n");
    const config = [`--git-dir=${store}`, `--work-tree=${cwd}`, ...CheckoutWork.BIG_FILES];
    const repositories = [""];
    const ignored = new Set<string>();
    const unreadable = new Set<string>();
    const paths: string[] = [];
    const parents = new Set<string>();
    const rootGit = (yield* fs.exists(path.join(cwd, ".git"))) ? ".git" : store;
    // Read each repository's ignore settings with an empty index and an explicit working tree.
    const inspect = (prefix: string, args: string[], stdin?: string) =>
      git.execute(
        path.join(cwd, prefix),
        [
          `--git-dir=${prefix ? ".git" : rootGit}`,
          "--work-tree=.",
          ...git.readsFiles(scratch),
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        {
          env: {
            LC_ALL: "C",
            GIT_NO_LAZY_FETCH: "1",
            GIT_INDEX_FILE: path.join(scratch, "empty-index"),
          },
          ...(stdin !== undefined && { stdin, allowNonZeroExit: true }),
        },
      );
    for (const prefix of repositories) {
      const { stdout, stderr } = yield* inspect(prefix, [...plainFolderList, "-o"]);
      for (const match of stderr.matchAll(/^warning: could not open directory '(.+)': .*$/gm)) {
        unreadable.add(prefix + match[1]);
      }
      const excluded = yield* inspect(prefix, [...plainFolderList, "-oi", "--directory"]);
      const names = CheckoutWork.splitPaths(excluded.stdout);
      for (const [i, name] of names.entries()) {
        if (name.endsWith("/") && names[i + 1]?.startsWith(name)) continue;
        ignored.add(prefix + name);
      }
      for (const name of CheckoutWork.splitPaths(stdout)) {
        const file = prefix + name;
        if (plainFolderExcluded.test(file.replace(/\.envrc$/i, "envrc"))) ignored.add(file);
        else if (file.endsWith("/")) {
          parents.add(prefix);
          repositories.push(file);
        } else paths.push(file);
      }
    }
    for (const prefix of parents) {
      const relative = paths
        .filter((file) => file.startsWith(prefix))
        .map((file) => "./" + file.slice(prefix.length));
      if (!relative.length) continue;
      const { stdout, exitCode } = yield* inspect(
        prefix,
        plainFolderCheck,
        relative.join("\0") + "\0",
      );
      if (exitCode !== 0 && exitCode !== 1) return unreadableWork("ignore-rules");
      for (const name of CheckoutWork.splitPaths(stdout)) ignored.add(prefix + name.slice(2));
    }
    const candidates = paths.filter((file) => !ignored.has(file));
    // A stop and a live count need the same identity without reading gigabytes of file contents.
    const stamp = Effect.fnUntraced(function* () {
      const stamps = yield* Effect.forEach(
        candidates,
        (file) =>
          Effect.tryPromise({
            try: async () => {
              const location = path.join(cwd, file);
              const stat = await NodeFSP.lstat(location, { bigint: true });
              if (stat.isFile()) await NodeFSP.access(location, NodeFSP.constants.R_OK);
              else if (!stat.isSymbolicLink()) return null;
              const { size, mode, mtimeNs, ctimeNs } = stat;
              return [file, size, mode, mtimeNs, ctimeNs].join("\0");
            },
            catch: () => file,
          }).pipe(Effect.orElseSucceed(() => null)),
        { concurrency: 16 },
      );
      const files = candidates.filter((file, i) => {
        if (stamps[i] !== null) return true;
        unreadable.add(file);
        return false;
      });
      return { files, fingerprint: NodeCrypto.hash("sha256", stamps.join("\0"), "hex") };
    });
    const { files, fingerprint } = yield* stamp();
    const first = (names: ReadonlyArray<string>) =>
      CheckoutWork.firstPaths(names, NAMED_PATHS).map((name) => name.slice(0, MAX_PATH_CHARS));
    const leftOut = (
      [
        ["files", files],
        ["ignored", [...ignored]],
        ["unreadable", [...unreadable]],
      ] as const
    ).flatMap(([reason, names]) =>
      names.length
        ? [
            {
              reason,
              count: names.length,
              paths: first(names),
            },
          ]
        : [],
    );
    // A plain project's initial snapshot belongs to Boat, even in a linked worktree.
    const rootHistory =
      rootGit === ".git" &&
      (yield* find(
        cwd,
        ["--git-dir=.git", ...plainFolderHistory, "--not", `--glob=${START_REFS}`],
        {
          env: { GIT_NO_LAZY_FETCH: "1" },
        },
      ));
    const folderRepositories = repositories.slice(1);
    if (rootHistory) folderRepositories.unshift(".");
    const work = {
      ...NOTHING,
      state: "none" as const,
      fingerprint,
      problem: null,
      changedFiles: files.length,
      folderRepositories: first(folderRepositories),
      leftOut,
    };
    if ((!result && !folder) || files.length === 0) return { work, file: null };
    if (!result) {
      let bytes = 0;
      if (files.length > limits.files) return { work: { ...work, state: "too-large" }, file: null };
      for (const file of files) {
        const size = Number((yield* fs.lstat(path.join(cwd, file))).size);
        bytes += size;
        if (bytes > limits.bytes) {
          return { work: { ...work, state: "too-large" }, file: null };
        }
      }
    }
    yield* git.execute(cwd, [...config, "update-index", "--add", "-z", "--stdin"], {
      stdin: files.join("\0") + "\0",
    });
    if ((yield* stamp()).fingerprint !== fingerprint) return unreadableWork("changing");
    const tree = (yield* read(cwd, [...config, "write-tree"])).trim();
    const commit = (yield* read(cwd, [...config, "commit-tree", tree, "-m", "Thread files"], {
      env: CheckoutWork.T3_IDENTITY,
    })).trim();
    if (!result) {
      const saved = { ...work, leftOut: leftOut.filter(({ reason }) => reason !== "files") };
      return yield* bundle(store, scratch, folder!, commit, saved, null);
    }
    const packed = yield* packResult(store, null, commit);
    const bytes = packed + (yield* weigh(store, CheckoutWork.EMPTY_TREE, commit));
    yield* fs.rename(store, result);
    return { work, file: null, bytes };
  });

  return Effect.fn("ThreadWorkPack.pack")((input: PackInput) =>
    fs
      .makeTempDirectoryScoped({
        prefix: PACKING_PREFIX,
        ...(input.folder !== null && { directory: input.folder }),
      })
      .pipe(
        Effect.flatMap((scratch) =>
          input.plain ? folderWork(input, scratch) : inspect(input, scratch),
        ),
        Effect.scoped,
      ),
  );
});

/** Packs what a thread's checkout on the VM has and GitHub lacks. The checkout is only read. */
export const make = Effect.gen(function* () {
  const atStop = yield* makeWith(AT_STOP, yield* CheckoutWork.make);
  const onRequest = yield* makeWith(ON_REQUEST, yield* CheckoutWork.makeWith(ON_REQUEST_GIT));
  return (input: PackInput) => (input.result ? onRequest : atStop)(input);
});
