import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import * as LocalWork from "./LocalWork.ts";
import * as ThreadVmLocalWork from "./ThreadVmLocalWork.ts";

const THREAD = ThreadId.make("thread-1");
const layerTest = Layer.mergeAll(
  LocalWork.layer,
  Layer.effect(ThreadVmLocalWork.ThreadVmLocalWork, ThreadVmLocalWork.make),
).pipe(Layer.provideMerge(ProcessRunner.layer), Layer.provideMerge(makeMcpTestBaseLayer()));

/** The checkouts, and what brings local work from the user's to the VM. */
const makeTravel = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const checkouts = yield* makeCheckouts;
  const { git, home, vm } = checkouts;

  const attachments = path.join(home, ".t3/userdata/attachments");
  yield* fs.makeDirectory(attachments, { recursive: true });
  const pack = (baseRef: string | null, includeUncommitted = true) =>
    LocalWork.LocalWork.use((localWork) =>
      localWork.pack({ projectId: PROJECT, baseRef, includeUncommitted }),
    );
  const take = Effect.fnUntraced(function* (
    input: Omit<Parameters<typeof LocalWork.takeLocalWork>[0], "threadId">,
    expected = 0,
  ) {
    const { code, stderr } = yield* runner.run({
      command: "bash",
      args: ["-c", LocalWork.takeLocalWork({ threadId: THREAD, ...input })],
      cwd: vm,
      env: { HOME: home },
    });
    assert.strictEqual(code, expected, stderr);
    assert.isEmpty(yield* fs.readDirectory(attachments));
  });
  /** What a delivery does, and then T3 Code on the VM. Returns the thread's worktree. */
  const arrive = Effect.fnUntraced(function* (
    { branch, bundlePath, start }: Effect.Success<ReturnType<typeof pack>>,
    name: string,
  ) {
    const bundleFile = start?.hasBundle ? "local work.bundle" : null;
    if (bundleFile) yield* fs.copyFile(bundlePath, path.join(attachments, bundleFile));
    const base = branch ?? start!.commit;
    yield* take({ branch, start, bundleFile, formerBranches: [], base });
    const worktreePath = path.join(home, name);
    yield* git(vm, "worktree", "add", "--quiet", "-b", name, worktreePath, base);
    const { restore } = yield* ThreadVmLocalWork.ThreadVmLocalWork;
    yield* restore({ threadId: THREAD, worktreePath });
    return worktreePath;
  });
  return { ...checkouts, arrive, pack, take };
});

it.effect(
  "gives a VM the same commits and changes twice, and leaves the user's checkout alone",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { arrive, commit, git, gitHub, look, mine, pack, take, vm, write } = yield* makeTravel;
      yield* git(mine, "config", "core.splitIndex", "true");
      yield* git(mine, "sparse-checkout", "set", "in");
      yield* write(mine, { edited: "stashed\n" });
      yield* git(mine, "stash");
      yield* commit(mine, { committed: "1\n" });
      yield* write(mine, { staged: "1\n", edited: "2\n", "new file": "1\n", ".env": "secret" });
      yield* git(mine, "add", "staged");
      yield* fs.remove(`${mine}/deleted`);
      // Outside the folders that this sparse checkout has.
      yield* write(mine, { "out/a": "2\n", "out/new": "1\n" });

      const before = yield* look(mine);
      const packed = yield* pack(null);
      const commitsOnly = yield* pack("main", false);
      assert.deepStrictEqual(yield* look(mine), before);
      assert.deepStrictEqual(packed.sent, {
        commits: 1,
        checkout: yield* fs.realPath(mine),
        changedFiles: 4,
        untrackedFiles: 2,
        untrackedPaths: ["new file", "out/new"],
        conflictedFiles: 0,
        hasUnfinishedMerge: false,
        githubBranch: "main",
        leftBehind: { ignoredFiles: 1, ignoredPaths: [".env"], lfsPaths: [], submodulePaths: [] },
      });

      // GitHub went on since, and the VM has `main` checked out.
      yield* commit(gitHub, { "only on GitHub": "1\n" });
      yield* git(gitHub, "clone", "--quiet", "--no-local", gitHub, vm);
      yield* arrive(packed, "first");
      // The launch got no answer, or the machine died before it left.
      const again = yield* arrive(packed, "second");
      assert.strictEqual(yield* git(again, "log", "--format=%s", "main..HEAD"), "");
      assert.strictEqual(
        yield* git(again, "status", "--porcelain"),
        [" D deleted", " M edited", " M out/a", '?? "new file"', "?? out/new", "?? staged"].join(
          "\n",
        ),
      );
      assert.strictEqual(yield* fs.readFileString(`${again}/committed`), "1\n");
      assert.strictEqual(yield* fs.readFileString(`${again}/edited`), "2\n");
      assert.isFalse(yield* fs.exists(`${again}/only on GitHub`));

      // The user took the message back and sent it again without the uncommitted part.
      const third = yield* arrive(commitsOnly, "third");
      assert.strictEqual(yield* git(third, "status", "--porcelain"), "");
      assert.strictEqual(yield* fs.readFileString(`${third}/committed`), "1\n");
      // And once more without any local work.
      const resend = { branch: null, start: null, bundleFile: null };
      yield* take({ ...resend, formerBranches: ["main"], base: "main" });
      assert.strictEqual(
        yield* git(vm, "rev-parse", "main"),
        yield* git(gitHub, "rev-parse", "main"),
      );

      // A branch that only the user has must not turn into the default branch.
      yield* git(mine, "switch", "--quiet", "--create", "feature");
      yield* arrive(yield* pack("feature", false), "fourth");
      const ofFeature = { ...resend, formerBranches: ["feature"], base: "feature" };
      yield* git(vm, "remote", "set-url", "origin", `${gitHub}-away`);
      yield* take(ofFeature, LocalWork.GITHUB_SILENT);
      yield* git(vm, "remote", "set-url", "origin", gitHub);
      yield* take(ofFeature, LocalWork.BASE_MISSING);
      // Now the user pushed it.
      yield* arrive(yield* pack("feature", false), "fifth");
      yield* commit(gitHub, { pushed: "1\n" });
      yield* git(gitHub, "branch", "feature");
      yield* take(ofFeature);
      assert.strictEqual(
        yield* git(vm, "rev-parse", "feature"),
        yield* git(gitHub, "rev-parse", "feature"),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("starts from a branch that GitHub lacks or has deleted, and needs a common commit", () =>
  Effect.gen(function* () {
    const { arrive, commit, git, gitHub, mine, pack, vm } = yield* makeTravel;
    assert.isNull((yield* pack("main")).start);
    yield* git(mine, "switch", "--quiet", "merged");
    yield* commit(gitHub, { more: "1\n" });
    yield* git(gitHub, "switch", "--quiet", "merged");
    yield* commit(gitHub, { "only on merged": "1\n" });
    yield* git(mine, "fetch", "--quiet", gitHub, "+refs/heads/*:refs/remotes/origin/*");
    yield* git(mine, "reset", "--quiet", "--hard", "origin/merged");
    yield* git(mine, "branch", "--quiet", "--force", "main", "origin/merged");
    const forwarded = yield* pack("main");
    assert.deepInclude(forwarded.start, { hasBundle: false, hasUncommitted: false });
    yield* git(gitHub, "switch", "--quiet", "main");
    yield* git(gitHub, "branch", "--quiet", "-D", "merged");
    yield* git(gitHub, "clone", "--quiet", "--no-local", gitHub, vm);

    yield* git(mine, "switch", "--quiet", "--create", "it's-new");
    const onlyBranch = yield* pack("it's-new");
    assert.isFalse(onlyBranch.start?.hasBundle);
    const worktree = yield* arrive(onlyBranch, "first");
    assert.strictEqual(
      yield* git(worktree, "rev-parse", "HEAD"),
      yield* git(mine, "rev-parse", "HEAD"),
    );

    yield* git(mine, "switch", "--quiet", "--orphan", "unrelated");
    yield* commit(mine, { unrelated: "1\n" });
    const refused = yield* Effect.flip(pack(null));
    assert.propertyVal(
      refused,
      "message",
      "This branch shares no commit with GitHub. Push it, then try again.",
    );
    assert.propertyVal(refused.failure, "githubBranch", null);
    // A bare clone fetches no branches, so nothing here says what GitHub has.
    for (const ref of (yield* git(
      mine,
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes",
    )).split("\n")) {
      yield* git(mine, "update-ref", "--no-deref", "-d", ref);
    }
    const { failure } = yield* Effect.flip(pack("main"));
    assert.deepStrictEqual(failure, { reason: "no-commit-on-github", githubBranch: "main" });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves the files of an unfinished merge behind, and says what can go without them", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const { commit, git, mine, pack, write } = yield* makeTravel;
    const refusalOf = (...input: Parameters<typeof pack>) =>
      pack(...input).pipe(
        Effect.flip,
        Effect.map(({ failure }) => failure),
      );

    yield* git(mine, "switch", "--quiet", "--create", "other");
    yield* commit(mine, { edited: "theirs\n" });
    yield* git(mine, "switch", "--quiet", "main");
    yield* commit(mine, { edited: "ours\n" });
    yield* git(mine, "merge", "other").pipe(Effect.exit);
    assert.deepStrictEqual(yield* refusalOf("main"), { reason: "local-work-conflicts" });
    const { sent } = yield* pack("main", false);
    assert.strictEqual(sent.conflictedFiles, 1);
    assert.strictEqual(sent.commits, 1);
    yield* write(mine, { edited: "both\n" });
    yield* git(mine, "add", "edited");
    assert.deepStrictEqual(yield* refusalOf("main"), { reason: "local-work-conflicts" });
    const resolved = (yield* pack("main", false)).sent;
    assert.deepInclude(resolved, { conflictedFiles: 0, hasUnfinishedMerge: true, commits: 1 });

    yield* git(mine, "merge", "--abort");
    yield* fs.writeFile(`${mine}/large`, yield* random.randomBytes(51 * 1024 * 1024));
    const tooLarge = { reason: "local-work-too-large", hasUncommitted: true } as const;
    assert.deepInclude(yield* refusalOf("main"), { ...tooLarge, githubBranch: "main" });
    yield* git(mine, "switch", "--quiet", "--create", "mine-only");
    assert.deepInclude(yield* refusalOf(null), { ...tooLarge, githubBranch: null });
  }).pipe(Effect.provide(layerTest)),
);
