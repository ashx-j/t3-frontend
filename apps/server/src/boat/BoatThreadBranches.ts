import {
  BoatThreadBranchError,
  type BoatCreateThreadBranchInput,
  type BoatCreateThreadBranchResult,
} from "@t3tools/contracts/boat/threadBranch";
import { branchNameFromTitle } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import { gitHubRepository } from "./BoatThreadVms.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { cloneRemotes } from "./LocalWork.ts";
import { readBundleHeader, type ThreadBundle } from "./threadBundle.ts";
import { BUNDLE_REF } from "./ThreadVmLocalWork.ts";

export const BRANCH_PREFIX = "t3code/cloud/";
const MAX_BRANCHES_OF_A_NAME = 100;
/** A small file can unpack into any size, or into a folder that contains itself many times. */
const MAX_OBJECTS = 200_000;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
/** In Git's list of changes: nothing, a folder and a submodule. */
const NO_FILE = new Set(["000000", "040000", "160000"]);
/** Git reads a file above this in pieces and not at once. */
const BIG_FILE_BYTES = 50 * 1024 * 1024;
/** Git refuses to take more memory at once, such as for a tree that says it has 50 GB. */
const GIT_ALLOC_LIMIT = "256m";

/** Git then escapes every other name. T3 guesses the encoding of each, which takes minutes for millions. */
const ASCII_NAMES = ["-c", "core.quotePath=true"];

/** Keeps a command that adds commits from starting other work in the user's repository. */
const QUIET_FETCH = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.writeCommitGraph=false",
  "fetch",
  "--quiet",
  "--no-tags",
  "--no-write-fetch-head",
  "--no-recurse-submodules",
];

/**
 * Makes branches of the work that cloud threads left. In the user's checkout it adds commits and one
 * new branch. It changes no file, no index and no branch that exists, and runs no hook.
 */
export class BoatThreadBranches extends Context.Service<
  BoatThreadBranches,
  {
    readonly create: (
      input: BoatCreateThreadBranchInput,
    ) => Effect.Effect<BoatCreateThreadBranchResult, BoatThreadBranchError>;
  }
>()("t3/boat/BoatThreadBranches") {}

type PlainReason = Exclude<BoatThreadBranchError["failure"]["reason"], "git-failed">;
const failed = (reason: PlainReason, cause?: unknown) =>
  new BoatThreadBranchError({
    failure: { reason },
    ...(cause === undefined ? {} : { cause }),
  });

const make = Effect.gen(function* () {
  const { execute, find, makeStore, read, readGitHubBranches, readWorktrees } =
    yield* CheckoutWork.make;
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const fs = yield* FileSystem.FileSystem;
  /** By the repository, which several projects can share. */
  const locks = yield* KeyedLock.make<string>();

  const readProject = Effect.fn("BoatThreadBranches.readProject")(function* ({
    projectId,
  }: BoatCreateThreadBranchInput) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed("project-not-found")),
    );
    const identity = yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
    const repository = gitHubRepository(identity);
    if (identity === null || repository === null) return yield* failed("other-repository");
    return { cwd: project.workspaceRoot, repository, remotes: cloneRemotes(identity) };
  });

  const lines = (output: string) => output.split("\n").filter((line) => line !== "");
  const countLines = (output: string) => {
    let count = 0;
    for (let at = output.indexOf("\n"); at >= 0; at = output.indexOf("\n", at + 1)) count++;
    return count;
  };

  /**
   * The branch that an earlier call made of this commit, also with commits that the user added. One
   * that was made of other work can contain the commit too. The first entry of a branch's log tells.
   */
  const findBranch = Effect.fn("BoatThreadBranches.findBranch")(function* (
    cwd: string,
    head: string,
  ) {
    const branches = yield* find(
      cwd,
      [
        "for-each-ref",
        "--format=%(objectname) %(refname:lstrip=2)",
        `--contains=${head}`,
        `refs/heads/${BRANCH_PREFIX}`,
      ],
      // A partial clone would get the commit, which nothing has checked yet.
      { env: { GIT_NO_LAZY_FETCH: "1" } },
    );
    for (const line of lines(branches ?? "")) {
      const at = line.indexOf(" ");
      const branch = line.slice(at + 1);
      if (line.slice(0, at) === head) return branch;
      const log = yield* find(cwd, ["rev-list", "--walk-reflogs", `refs/heads/${branch}`, "--"]);
      if (lines(log ?? "").at(-1) === head) return branch;
    }
    return undefined;
  });

  const inStore = (store: string, args: ReadonlyArray<string>, stdin?: string | Uint8Array) =>
    execute(store, [`--git-dir=${store}`, ...args], {
      allowNonZeroExit: true,
      raisesOomScore: true,
      env: { GIT_ALLOC_LIMIT },
      ...(stdin === undefined ? {} : { stdin }),
    }).pipe(
      // As when the answer is too long or takes too long.
      Effect.mapError((cause) => failed("not-accepted", cause)),
      Effect.filterOrFail(
        ({ exitCode }) => exitCode === 0,
        ({ stderr }) => failed("not-accepted", stderr.slice(0, 2000)),
      ),
      Effect.map(({ stdout }) => stdout),
    );

  /**
   * Gets the commits that the work builds on and the checkout lacks. The VM names them, and GitHub
   * also gives commits of anybody's fork, so they land in the store too. Returns what was missing.
   */
  const fetchBases = Effect.fn("BoatThreadBranches.fetchBases")(function* (
    cwd: string,
    store: string,
    remotes: ReadonlyArray<string>,
    bases: ReadonlyArray<string>,
  ) {
    const types = yield* inStore(
      store,
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      bases.join("\n"),
    );
    const missing = lines(types).flatMap((line) => {
      const [oid = "", type] = line.split(" ");
      return type === "commit" ? [] : [oid];
    });
    if (missing.length === 0) return missing;
    const env = { GIT_TERMINAL_PROMPT: "0", GIT_OBJECT_DIRECTORY: `${store}/objects` };
    let answers = false;
    for (const remote of remotes) {
      const { exitCode } = yield* execute(cwd, [...QUIET_FETCH, remote, ...missing], {
        env,
        allowNonZeroExit: true,
        raisesOomScore: true,
      });
      if (exitCode === 0) return missing;
      const asked = yield* execute(cwd, ["ls-remote", "--quiet", remote, "HEAD"], {
        env,
        allowNonZeroExit: true,
      });
      answers ||= asked.exitCode === 0;
    }
    return yield* failed(answers ? "base-missing" : "github-unreachable");
  });

  const unpack = Effect.fn("BoatThreadBranches.unpack")(function* (
    cwd: string,
    store: string,
    { bundlePath }: BoatThreadCopies.HeldThreadWork,
    { head, packStart }: ThreadBundle,
  ) {
    const bundle = yield* fs
      .readFile(bundlePath)
      .pipe(Effect.mapError((cause) => failed("not-here-yet", cause)));
    // `--strict` is what a Git server does with a push: it refuses names like `.git/config`, links
    // that Git calls unsafe, and objects that name missing ones.
    yield* inStore(
      store,
      [
        "-c",
        `core.bigFileThreshold=${BIG_FILE_BYTES}`,
        "index-pack",
        "--strict",
        "--fix-thin",
        "--threads=2",
        "--stdin",
      ],
      bundle.subarray(packStart),
    ).pipe(
      Effect.catch((error) =>
        find(cwd, ["config", "--get-regexp", "^remote\\..*\\.promisor$"]).pipe(
          Effect.flatMap((partial) =>
            Effect.fail(partial === null ? error : failed("partial-clone", error)),
          ),
        ),
      ),
    );
    if ((yield* inStore(store, ["cat-file", "-t", head])).trim() !== "commit") {
      return yield* failed("not-accepted");
    }
  });

  /** Refuses what would add too much to the repository, or to the files at a checkout. */
  const measure = Effect.fn("BoatThreadBranches.measure")(function* (
    cwd: string,
    store: string,
    remotes: ReadonlyArray<string>,
    { bases, head }: ThreadBundle,
  ) {
    const onGitHub = lines(yield* readGitHubBranches(cwd, remotes));
    const unknown = ["rev-list", "--max-count=1", "--stdin"];
    const isBehind = (yield* inStore(store, unknown, [...bases, ...onGitHub].join("\n"))) !== "";
    const refusal = (cause?: unknown) =>
      failed(isBehind ? "checkout-behind" : "not-accepted", cause);
    yield* Effect.gen(function* () {
      const found = lines(
        yield* inStore(
          store,
          ["rev-list", "--objects", "--boundary", "--no-object-names", "--stdin"],
          [head, ...onGitHub].join("\n"),
        ),
      );
      const objects = found.filter((line) => !line.startsWith("-"));
      if (objects.length === 0) return;
      const shared = found.flatMap((line) => (line.startsWith("-") ? [line.slice(1)] : []));
      // Without a common commit all of the files count, as in a shallow clone.
      const [base = ""] = lines(
        shared.length === 0
          ? yield* inStore(store, ["hash-object", "-t", "tree", "--stdin"], "")
          : yield* inStore(store, ["merge-base", "--independent", ...shared.slice(0, 100)]),
      );
      // A folder that contains itself passes the limit for the output here. Git would keep every change
      // of it in memory before it writes the first one below.
      const [before = 0, after = 0] = yield* Effect.forEach([base, head], (tree) =>
        inStore(store, [...ASCII_NAMES, "ls-tree", "-r", "-t", "--name-only", tree]).pipe(
          Effect.map(countLines),
        ),
      );
      if (after - before > MAX_OBJECTS) return yield* refusal();
      // With the folders, because Git goes through empty ones as well.
      const diff = [...ASCII_NAMES, "diff-tree", "-r", "-t", "--raw", "--no-renames", base, head];
      const changes = lines(yield* inStore(store, diff));
      if (objects.length > MAX_OBJECTS || changes.length > MAX_OBJECTS) return yield* refusal();
      /** How many more files have this content. A file that moves adds none. */
      const added = new Map<string, number>();
      const count = (mode: string, oid: string, by: number) => {
        if (!NO_FILE.has(mode)) added.set(oid, (added.get(oid) ?? 0) + by);
      };
      for (const change of changes) {
        const [oldMode = "", mode = "", from = "", to = ""] = change.slice(1).split(" ");
        count(oldMode, from, -1);
        count(mode, to, 1);
      }
      const own = new Set(objects);
      const oids = [...new Set([...objects, ...added.keys()])];
      const sizes = lines(
        yield* inStore(
          store,
          ["cat-file", "--batch-check=%(objectname) %(objectsize)"],
          oids.join("\n"),
        ),
      );
      let objectBytes = 0;
      let fileBytes = 0;
      for (const line of sizes) {
        const [oid = "", size] = line.split(" ");
        if (own.has(oid)) objectBytes += Number(size);
        fileBytes += Number(size) * Math.max(0, added.get(oid) ?? 0);
      }
      // A size that is no number is over the limit too.
      if (!(objectBytes <= MAX_UNPACKED_BYTES && fileBytes <= MAX_UNPACKED_BYTES)) {
        return yield* refusal();
      }
    }).pipe(
      Effect.catchIf(
        ({ cause }) => cause !== undefined,
        (cause) => Effect.fail(refusal(cause)),
      ),
    );
  });

  /** Never takes a name that is in use. */
  const makeBranch = Effect.fn("BoatThreadBranches.makeBranch")(function* (
    cwd: string,
    title: string,
    head: string,
  ) {
    const name = `${BRANCH_PREFIX}${branchNameFromTitle(title) || "thread"}`;
    const branches = yield* read(cwd, [
      "for-each-ref",
      "--format=%(refname:lstrip=2)",
      `refs/heads/${BRANCH_PREFIX}`,
    ]);
    // A checked-out branch without a commit has no ref, and would get all of this as its history.
    const checkedOut = (yield* readWorktrees(cwd)).flatMap(({ branch }) => branch ?? []);
    const taken = new Set([...lines(branches), ...checkedOut].map((it) => it.toLowerCase()));
    for (let count = 1; count <= MAX_BRANCHES_OF_A_NAME; count++) {
      const branch = count === 1 ? name : `${name}-${count}`;
      if (taken.has(branch.toLowerCase())) continue;
      const ref = `refs/heads/${branch}`;
      // Git refuses it if somebody made the branch meanwhile.
      const none = "0".repeat(head.length);
      yield* read(cwd, [
        "update-ref",
        // `findBranch` reads it, also where the user keeps no logs.
        "--create-reflog",
        "-m",
        "branch: Created by T3 Code",
        ref,
        head,
        none,
      ]);
      return branch;
    }
    return yield* new CheckoutWork.CheckoutWorkError({
      message: `There are too many branches named ${name}.`,
    });
  });

  const create = Effect.fn("BoatThreadBranches.create")(
    function* (input: BoatCreateThreadBranchInput) {
      const { cwd, remotes, repository } = yield* readProject(input);
      const work = yield* copies.takeWork(input);
      if (input.expectedFingerprint && input.expectedFingerprint !== work.fingerprint) {
        return yield* failed("not-here-yet");
      }
      if (work.repository.toLowerCase() !== repository.toLowerCase()) {
        return yield* failed("other-repository");
      }
      const bundle = yield* readBundleHeader(work.bundlePath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.mapError((cause) => failed("not-here-yet", cause)),
      );
      if (bundle === null) return yield* failed("not-accepted");
      const { savedAt, fingerprint } = work;
      const saved = { savedAt, ...(fingerprint && { fingerprint }) };
      const commonDir = yield* read(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      return yield* locks.withLock(
        commonDir,
        Effect.gen(function* () {
          const existing = yield* findBranch(cwd, bundle.head);
          if (existing !== undefined) return { branch: existing, created: false, ...saved };
          const store = yield* makeStore(cwd, work.folder);
          const missing = yield* fetchBases(cwd, store, remotes, bundle.bases);
          yield* unpack(cwd, store, work, bundle);
          yield* measure(cwd, store, remotes, bundle);
          yield* inStore(store, ["update-ref", BUNDLE_REF, bundle.head]);
          // Git only says what its branches have, and would get these commits again.
          const tips = bundle.bases.map((base) => `--negotiation-tip=${base}`);
          yield* execute(
            cwd,
            [
              "-c",
              "protocol.file.allow=always",
              ...QUIET_FETCH,
              ...(missing.length === 0 ? tips : []),
              store,
              BUNDLE_REF,
            ],
            { raisesOomScore: true },
          );
          const branch = yield* makeBranch(cwd, work.title, bundle.head);
          return { branch, created: true, ...saved };
        }),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.catchTags({
          CheckoutWorkError: ({ message }) =>
            Effect.fail(new BoatThreadBranchError({ failure: { reason: "git-failed", message } })),
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not make a branch of a cloud thread's work", { cause }),
        ),
      ),
  );

  return BoatThreadBranches.of({ create });
});

export const layer = Layer.effect(BoatThreadBranches, make);
