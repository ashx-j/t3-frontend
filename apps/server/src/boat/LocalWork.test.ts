import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { transferEnvironment } from "../../../../packages/client-runtime/src/boat/transferTerminal.ts";
import {
  changingFile,
  checkTransferTree,
  plainFiles,
  plainRepoFiles,
  prepareTransferFixture,
  transferFixture,
} from "../../../../packages/client-runtime/testkit/boatTransfer.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import * as LocalWork from "./LocalWork.ts";
import * as ThreadTransfer from "./ThreadTransfer.ts";
import { ThreadVm } from "./ThreadVm.ts";
import * as ThreadVmLocalWork from "./ThreadVmLocalWork.ts";

const THREAD = ThreadId.make("thread-1");
const vmRequest = {
  version: 1,
  environmentId: EnvironmentId.make("cloud"),
  project: { id: PROJECT, title: "App", scripts: [], subdirectory: null },
} as const;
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
    return yield* restore({
      threadId: THREAD,
      worktreePath,
      project: { id: PROJECT, workspaceRoot: path.join(vm, "in") },
    });
  });
  return { ...checkouts, arrive, pack, take };
});

it.effect(
  "gives a VM the same commits and changes twice, and leaves the user's checkout alone",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { arrive, commit, git, gitHub, home, look, mine, pack, take, vm, write } =
        yield* makeTravel;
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
      assert.strictEqual(yield* arrive(packed, "first"), `${home}/first`);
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
    }).pipe(
      Effect.provide(layerTest),
      Effect.provideService(ThreadVm, {
        ...vmRequest,
        project: {
          ...vmRequest.project,
          repositoryUrl: "https://github.com/me/app",
          subdirectory: "in",
        },
      }),
    ),
);

it.effect(
  "starts from a branch that GitHub lacks or has deleted, and pushes a complete unrelated history",
  () =>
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
      const unrelated = yield* pack(null);
      assert.equal(unrelated.push?.head, yield* git(mine, "rev-parse", "HEAD"));
      assert.deepEqual(unrelated.start?.parents, []);
      // A bare clone fetches no branches, so nothing here says what GitHub has.
      for (const ref of (yield* git(
        mine,
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes",
      )).split("\n")) {
        yield* git(mine, "update-ref", "--no-deref", "-d", ref);
      }
      assert.equal((yield* pack("main")).push?.head, yield* git(mine, "rev-parse", "main"));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("starts a project from a folder, its first files, then its committed history", () =>
  Effect.gen(function* () {
    const { git, home, write, commit } = yield* makeTravel;
    const mine = `${home}/files`;
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* ProcessRunner.ProcessRunner;
    const projectId = ProjectId.make("files");
    yield* write(mine, { note: "first", ".env": "secret", ".npmrc": "private" });
    const service = yield* LocalWork.LocalWork;
    yield* (yield* ProjectService).create({
      commandId: CommandId.make("create-files"),
      projectId,
      title: "Files",
      workspaceRoot: mine,
    });
    const pack = (baseRef: string | null) =>
      service.pack({ projectId, baseRef, includeUncommitted: true });
    assert.deepEqual((yield* service.read({ projectId, baseRef: null })).folder, {
      files: 1,
      bytes: 5,
    });
    const folder = yield* pack(null);
    assert.equal(
      yield* git(folder.push!.repository, "ls-tree", "--name-only", "refs/t3b/head"),
      "note",
    );
    yield* git(mine, "init", "--initial-branch=main");
    yield* fs.remove(`${mine}/.npmrc`);
    const unborn = yield* pack("main");
    assert.isTrue(unborn.sent.unborn);
    assert.equal(
      yield* git(unborn.push!.repository, "ls-tree", "--name-only", "refs/t3b/head"),
      "note",
    );
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 10\n`;
    yield* commit(mine, { note: "second", ".env": "committed", asset: pointer });
    yield* commit(mine, { note: "boundary" });
    yield* fs.writeFileString(
      `${mine}/.git/shallow`,
      (yield* git(mine, "rev-parse", "HEAD")) + "\n",
    );
    yield* write(mine, { note: "third", ".env": "private", "new/extra": "new" });
    const packed = yield* pack("main");
    assert.isTrue(packed.files);
    assert.deepEqual(packed.sent.leftBehind.lfsPaths, ["asset"]);
    const start = packed.start!;
    const transfer = { tryId: "test", head: packed.push!.head };
    const transfers = `${home}/.t3/userdata/boat-transfers`;
    yield* fs.makeDirectory(transfers);
    yield* fs.rename(packed.push!.repository, `${transfers}/test.git`);
    const command = LocalWork.takeLocalWork({
      projectFiles: { plain: false, environmentId: "test" },
      threadId: THREAD,
      branch: "main",
      base: "main",
      start: { ...start, transfer },
      bundleFile: null,
      formerBranches: [],
    });
    const checkout = `${home}/.t3/projects/project`;
    const run = runner.run({
      command: "bash",
      args: ["-c", command],
      cwd: home,
      env: { HOME: home },
    });
    yield* git(home, "init", "--quiet", checkout);
    assert.notEqual((yield* run).code, 0);
    yield* fs.rename(checkout, `${home}/unrelated`);
    const result = yield* run;
    assert.equal(result.code, 0, result.stderr);
    assert.equal((yield* run).code, 0);
    assert.equal(yield* git(checkout, "rev-list", "--count", "main"), "1");
    const worktreePath = home + "/thread";
    yield* git(checkout, "worktree", "add", "--quiet", worktreePath, "main");
    const { restore } = yield* ThreadVmLocalWork.ThreadVmLocalWork;
    const cwd = yield* restore({
      threadId: THREAD,
      worktreePath,
      project: { id: PROJECT, workspaceRoot: checkout + "/new" },
    });
    assert.equal(cwd, worktreePath + "/new");
    assert.equal(yield* fs.readFileString(cwd + "/extra"), "new");
    yield* git(checkout, "fsck", "--connectivity-only");
    assert.equal(yield* git(checkout, "rev-parse", "main"), yield* git(mine, "rev-parse", "HEAD"));
    assert.equal(yield* git(checkout, "show", `${transfer.head}:.env`), "committed");
    assert.equal(yield* git(checkout, "show", `${transfer.head}:note`), "third");
    assert.equal(yield* git(checkout, "show", `${transfer.head}:new/extra`), "new");
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(ThreadVm, {
      ...vmRequest,
      project: { ...vmRequest.project, source: "files" },
    }),
  ),
);

it.effect("leaves the files of an unfinished merge behind, and says what can go without them", () =>
  Effect.gen(function* () {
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
  }).pipe(Effect.provide(layerTest)),
);

it.effect("takes a push above 50 MiB after the original checkout is gone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const { git, mine, pack, home, vm, gitHub, take } = yield* makeTravel;
    yield* fs.writeFile(`${mine}/large`, yield* random.randomBytes(51 * 1024 * 1024));
    const packed = yield* pack("main");
    assert.isDefined(packed.push);
    yield* fs.remove(mine, { recursive: true });
    const transfers = home + "/.t3/userdata/boat-transfers";
    yield* fs.makeDirectory(transfers);
    yield* fs.rename(packed.push!.repository, transfers + "/large.git");
    yield* git(home, "clone", "--quiet", "--no-local", gitHub, vm);
    yield* take({
      base: "main",
      branch: "main",
      bundleFile: null,
      formerBranches: [],
      start: { ...packed.start!, transfer: { tryId: "large", head: packed.push!.head } },
    });
    assert.equal(
      yield* git(vm, "cat-file", "-s", ThreadVmLocalWork.uncommittedRef(THREAD) + ":large"),
      String(51 * 1024 * 1024),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves uncommitted env files behind, even staged modifications and deletions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { commit, git, mine, pack, write, gitHub, vm, arrive } = yield* makeTravel;
    yield* commit(mine, { ".env.test": "public", "in/.env.local": "kept" });
    yield* write(mine, { ".env.test": "private", "in/.env.dev": "other", edited: "new" });
    yield* fs.remove(mine + "/in/.env.local");
    yield* git(mine, "add", "-A");
    yield* write(mine, { ".env.untracked": "secret" });
    const packed = yield* pack("main");
    assert.deepEqual([...packed.sent.leftBehind.ignoredPaths].sort(), [
      ".env.test",
      ".env.untracked",
      "in/.env.dev",
      "in/.env.local",
    ]);
    yield* git(gitHub, "clone", "--quiet", "--no-local", gitHub, vm);
    const tree = yield* arrive(packed, "cloud");
    assert.equal(yield* fs.readFileString(tree + "/.env.test"), "public");
    assert.equal(yield* fs.readFileString(tree + "/in/.env.local"), "kept");
    assert.isFalse(yield* fs.exists(tree + "/in/.env.dev"));
    assert.isFalse(yield* fs.exists(tree + "/.env.untracked"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("packs the same checkout as the official server transfer", () =>
  Effect.gen(function* () {
    const { git, mine, pack, gitHub, vm } = yield* makeTravel;
    yield* git(mine, "rm", "-qr", ".");
    yield* prepareTransferFixture(git, mine);
    const packed = yield* pack("main");
    const { ignoredPaths, submodulePaths } = packed.sent.leftBehind;
    assert.includeMembers([...ignoredPaths], [".env", "sub/.env/f", "sub/.EnV.local.d/kept"]);
    assert.includeMembers([...submodulePaths], [...transferFixture.submodules, "child/"]);
    yield* git(gitHub, "clone", "--quiet", "--bare", gitHub, vm);
    yield* git(vm, "fetch", "--quiet", packed.bundlePath, ThreadVmLocalWork.BUNDLE_REF);
    assert.deepStrictEqual(yield* checkTransferTree(git, vm, "FETCH_HEAD"), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the script leaves a clean start to GitHub, but only if GitHub's branch has it all", () =>
  Effect.gen(function* () {
    const { git, gitHub, mine, home, vm, commit, write } = yield* makeTravel;
    const runner = yield* ProcessRunner.ProcessRunner;
    yield* git(home, "init", "--quiet", "--bare", vm);
    yield* git(vm, "init", "--quiet", "--bare", `${vm}/limit`);
    yield* git(gitHub, "push", "--quiet", `${vm}/limit`, "HEAD:refs/t3b-limit/1000000");
    const answer = Effect.fnUntraced(function* (
      base: string | null,
      canUseGitHub = true,
      cwd = mine,
      remoteName = "origin",
    ) {
      const action = { mode: "send", url: "https://vm.example", token: "t", base } as const;
      const { code, stderr } = yield* runner.run({
        command: "git",
        args: ["-C", cwd, "t3b"],
        env: {
          ...transferEnvironment(
            { ...action, includeUncommitted: true, canUseGitHub, remoteName },
            false,
          ),
          HOME: home,
          T3B_URL: vm,
        },
      });
      assert.strictEqual(code, 0, stderr);
      return yield* git(vm, "cat-file", "-p", "refs/t3b/answer");
    });

    yield* commit(gitHub, { newer: "1\n" });
    yield* git(gitHub, "branch", "remote-only");
    yield* git(mine, "fetch", "--quiet", gitHub, "+refs/heads/*:refs/remotes/origin/*");
    yield* write(mine, { ".env": "secret" });
    const nothing = "nothing\nbranch=main\nstayed=1\nignored=.env";
    assert.strictEqual(yield* answer(null), nothing);
    assert.strictEqual(yield* answer("main"), nothing);
    assert.match(yield* answer("remote-only"), /^nothing\nbranch=remote-only\n/);
    const remoteCommit = yield* git(mine, "rev-parse", "origin/remote-only");
    const pack = (repositoryUrl: string) =>
      LocalWork.LocalWork.use((work) =>
        work.pack({
          projectId: PROJECT,
          files: true,
          repositoryUrl,
          baseRef: "remote-only",
          includeUncommitted: true,
        }),
      );
    const mismatch = yield* Effect.flip(pack("https://github.com/me/other"));
    assert.equal(mismatch.failure.reason, "invalid-workspace");
    const packed = yield* pack("https://github.com/me/app");
    assert.equal(packed.start?.commit, remoteCommit);
    assert.isDefined(packed.push);
    const origin = yield* git(mine, "remote", "get-url", "origin");
    for (const swap of [
      ["set-url", "origin", "https://github.com/me/other"],
      ["remove", "origin"],
    ]) {
      yield* git(mine, "remote", ...swap);
      const swapped = yield* Effect.flip(pack("https://github.com/me/app"));
      assert.equal(swapped.failure.reason, "invalid-workspace");
    }
    yield* git(mine, "remote", "add", "origin", origin);
    yield* git(mine, "fetch", "--quiet", gitHub, "+refs/heads/*:refs/remotes/origin/*");
    assert.strictEqual(yield* answer("remote-only", false), "done");
    assert.equal(yield* git(vm, "rev-parse", "refs/t3b/start"), remoteCommit);
    assert.strictEqual(yield* answer("main", false), "done");

    yield* git(mine, "switch", "--quiet", "--create", "unpublished");
    assert.strictEqual(yield* answer(null), "done");
    yield* git(mine, "switch", "--quiet", "--detach");
    assert.strictEqual(yield* answer(null), "done");
    yield* git(mine, "switch", "--quiet", "main");
    yield* write(mine, { edited: "2\n" });
    assert.strictEqual(yield* answer("main"), "done");
    yield* commit(mine, { edited: "3\n" });
    yield* git(mine, "update-ref", "refs/remotes/origin/other", "HEAD");
    assert.strictEqual(yield* answer("main"), "done");
    assert.strictEqual(
      yield* git(vm, "rev-parse", "refs/t3b/start"),
      yield* git(mine, "rev-parse", "HEAD"),
    );
    yield* git(mine, "remote", "set-url", "origin", "https://git.example/app.git");
    yield* commit(mine, { asset: `oid sha256:${"a".repeat(64)}\n` });
    assert.equal(yield* answer(null, false, mine + "/in"), "done");
    const report = yield* git(vm, "cat-file", "-p", "refs/t3b/report");
    const head = yield* git(mine, "rev-parse", "HEAD");
    const parsed = ThreadTransfer.parse(`complete\n${head}\n${head}\nnone\n${report}\ndone`);
    assert.equal(parsed.arrived?.subdirectory, "in");
    assert.deepEqual(parsed.work.leftBehind.lfsPaths, ["asset"]);

    yield* git(mine, "remote", "rename", "origin", "upstream");
    yield* git(mine, "update-ref", "refs/remotes/upstream/release", "HEAD");
    assert.match(yield* answer("release", true, mine, "upstream"), /^nothing\nbranch=release\n/);
    yield* git(mine, "update-ref", "refs/remotes/upstream/upstream/release", "HEAD~1");
    yield* git(mine, "switch", "--quiet", "--create", "release");
    yield* write(mine, { edited: "release edit" });
    assert.equal(yield* answer("release", true, mine, "upstream"), "done");
    assert.equal(yield* git(vm, "show", "refs/t3b/head:edited"), "release edit");
    assert.include(yield* git(vm, "cat-file", "-p", "refs/t3b/report"), "branch=release");
    yield* git(mine, "switch", "--quiet", "--create", "upstream/release");
    yield* commit(mine, { onlyHere: "committed" });
    yield* write(mine, { edited: "changed" });
    assert.equal(yield* answer("upstream/release", true, mine, "upstream"), "done");
    assert.equal(
      yield* git(vm, "rev-parse", "refs/t3b/start"),
      yield* git(mine, "rev-parse", "HEAD"),
    );
    assert.equal(yield* git(vm, "show", "refs/t3b/head:edited"), "changed");
    assert.include(yield* git(vm, "cat-file", "-p", "refs/t3b/report"), "branch=upstream/release");
    const folder = home + "/project";
    const rules = "*.log\napp/dev.local\n";
    yield* write(folder, {
      ".gitignore": rules,
      "build/debug.log": "ignored",
      "app/dev.local": "private",
    });
    assert.equal(yield* answer(null, false, folder), "done");
    const before = ThreadTransfer.parse(yield* git(vm, "cat-file", "-p", "refs/t3b/report")).work;
    assert.deepEqual(before.leftBehind.ignoredPaths, ["app/dev.local", "build/debug.log"]);
    yield* git(home, "init", "-q", folder + "/app");
    yield* commit(folder + "/app", { page: "before", ".env": "secret" });
    yield* write(folder, {
      "app/page": "after",
      "app/notes": "new",
      "app/.git/info/exclude": "cache",
      "app/.git/local-ignore": "custom",
      "app/CUSTOM": "private",
      "app/cache": "ignored",
      "bad/.git": "gitdir: missing",
      "bad/page": "private",
    });
    yield* git(folder + "/app", "config", "core.excludesFile", ".git/local-ignore");
    yield* git(folder + "/app", "config", "core.ignorecase", "true");
    assert.equal(yield* answer(null, false, folder), "done");
    assert.equal(
      yield* git(vm, "ls-tree", "-r", "--name-only", "refs/t3b/head"),
      ".gitignore\napp/notes\napp/page",
    );
    const sent = ThreadTransfer.parse(yield* git(vm, "cat-file", "-p", "refs/t3b/report")).work;
    assert.deepEqual(sent.folder, { files: 3, bytes: 8 + rules.length });
    assert.deepEqual(sent.folderRepositories, ["app/"]);
    assert.deepEqual(sent.leftBehind.submodulePaths, ["bad/"]);
    assert.sameMembers(
      [...sent.leftBehind.ignoredPaths],
      [...before.leftBehind.ignoredPaths, "app/.env", "app/cache", "app/CUSTOM"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "packs the original thread's detached checkout even when the project names another branch",
  () =>
    Effect.gen(function* () {
      const { mine, home, git, commit, write, arrive, gitHub, vm } = yield* makeTravel;
      const checkout = `${home}/detached`;
      yield* git(mine, "worktree", "add", "--detach", checkout, "HEAD");
      yield* commit(checkout, { change: "only in the thread" });
      yield* write(checkout, { note: "thread note" });
      yield* write(mine, { unrelated: "project file" });
      const thread = idleThreadProjection({
        ...liveThreadShell(THREAD, { activeRunId: null }),
        projectId: PROJECT,
        branch: null,
        worktreePath: checkout,
      }).thread;
      yield* (yield* EventSinkV2).write({ events: [threadCreatedEvent("event:created", thread)] });
      const service = yield* LocalWork.LocalWork;
      const preview = yield* service.read({ projectId: PROJECT, threadId: THREAD, baseRef: null });
      assert.equal(preview.checkout, checkout);
      assert.deepEqual(preview.untrackedPaths, ["note"]);
      const packed = yield* service.pack({
        projectId: PROJECT,
        baseRef: "main",
        includeUncommitted: true,
        original: {
          environmentId: yield* (yield* ServerEnvironment).getEnvironmentId,
          threadId: THREAD,
          handoffId: "move",
        },
      });
      assert.isNull(packed.branch);
      assert.equal(packed.start?.commit, yield* git(checkout, "rev-parse", "HEAD"));
      yield* git(gitHub, "clone", "--quiet", "--no-local", gitHub, vm);
      const moved = yield* arrive(packed, "moved");
      assert.equal(yield* git(moved, "status", "--short"), "?? note");
      assert.equal(
        yield* (yield* FileSystem.FileSystem).readFileString(`${moved}/note`),
        "thread note",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("counts and packs only the thread folder, even after git init or removal", () =>
  Effect.gen(function* () {
    const { git, write, look, home, commit } = yield* makeTravel;
    const fs = yield* FileSystem.FileSystem;
    const folders = yield* ManagedProjectFolders;
    const { projectId } = yield* folders.ensureScratchProject;
    const folder = yield* folders
      .folderForThread({ projectId, threadId: THREAD, text: "Notes" })
      .pipe(Effect.flatMap(Effect.fromOption));
    const thread = idleThreadProjection({
      ...liveThreadShell(THREAD, { activeRunId: null }),
      projectId,
      worktreePath: folder,
    }).thread;
    yield* (yield* EventSinkV2).write({ events: [threadCreatedEvent("event:created", thread)] });
    const service = yield* LocalWork.LocalWork;
    const count = service.read({ projectId, baseRef: null, threadId: THREAD });
    const pack = service.pack({
      projectId,
      baseRef: null,
      plain: true,
      includeUncommitted: true,
      original: {
        environmentId: yield* (yield* ServerEnvironment).getEnvironmentId,
        threadId: THREAD,
        handoffId: "move",
      },
    });
    const names = Effect.fnUntraced(function* () {
      const packed = yield* pack;
      assert.deepEqual(packed.sent.folder, { files: 3, bytes: 30 });
      assert.includeMembers([...packed.sent.leftBehind.ignoredPaths], [".env", "sub/.ENVexample"]);
      const { repository, head } = packed.push!;
      assert.equal(yield* git(repository, "cat-file", "-p", head + ":mixed.txt"), "a\r\nb");
      return yield* git(repository, "ls-tree", "-r", "--name-only", head);
    });
    yield* write(folder, plainFiles);
    const preview = yield* count;
    assert.deepEqual(preview.folder, { files: 3, bytes: 30 });
    assert.includeMembers([...preview.leftBehind.ignoredPaths], [".env", "sub/.ENVexample"]);
    assert.equal(yield* names(), ".gitattributes\nmixed.txt\nsub/notes.txt");
    assert.isFalse(yield* fs.exists(folder + "/.git"));
    yield* git(folder, "init", "-q");
    assert.isUndefined((yield* count).folderRepositories);
    yield* write(folder, plainRepoFiles);
    yield* git(folder, "add", ".env");
    yield* git(folder, "commit", "-qm", "private");
    const before = yield* look(folder);
    assert.deepEqual((yield* count).folderRepositories, ["."]);
    assert.deepEqual((yield* pack).sent.folderRepositories, ["."]);
    assert.equal(yield* names(), ".gitattributes\nmixed.txt\nsub/notes.txt");
    assert.deepEqual(yield* look(folder), before);
    const changed = yield* (yield* ProcessRunner.ProcessRunner).run({
      command: "git",
      args: ["t3b"],
      cwd: home,
      env: {
        ...transferEnvironment({ mode: "count", folder }, false),
        ...changingFile(folder),
        T3B_TMP: home,
        T3B_MODE: "pack",
      },
    });
    assert.include(changed.stderr, "T3B:refused:changing!");
    const trace = yield* fs.readFileString(changingFile(folder).GIT_TRACE);
    assert.lengthOf(trace.match(/built-in: git update-index/g) ?? [], 2);
    yield* write(folder, { "invalid\nname": "file" });
    assert.include((yield* pack.pipe(Effect.flip)).failure, { transferProblem: "invalid-name" });
    yield* fs.remove(folder, { recursive: true });
    assert.deepEqual((yield* count).folder, { files: 0, bytes: 0 });
    const empty = yield* pack;
    assert.equal(yield* git(empty.push!.repository, "ls-tree", empty.push!.head), "");

    const app = "my app's";
    const nested = folder + "/" + app;
    yield* git(home, "init", "-q", nested);
    yield* commit(nested, { page: "first", ".gitignore": "cache/\n", ".env": "private" });
    yield* git(nested, "init", "-q", "demo");
    yield* write(nested, {
      ...plainRepoFiles,
      page: "edited",
      "cache/file": "ignored",
      "node_modules/pkg": "ignored",
      ".gitattributes": "* filter=test",
      'demo/"nëw"': "new",
      "demo/key.pem": "private",
      "demo/LOCAL": "ignored",
      ".git/user-ignore": "demo/local",
      "broken/.git/HEAD": "broken",
      "broken/notes": "private",
    });
    yield* git(nested, "config", "core.excludesFile", ".git/user-ignore");
    yield* git(nested, "config", "core.ignorecase", "true");
    yield* git(nested, "config", "filter.test.clean", "touch ran; cat");
    yield* git(nested, "config", "core.fsmonitor", "touch ran");
    yield* write(folder, { "linked/.git": `gitdir: ${home}/mine/.git`, "linked/local": "here" });
    const nestedCount = yield* count;
    const packed = yield* pack;
    for (const work of [nestedCount, packed.sent]) {
      assert.deepEqual(work.folder, { files: 5, bytes: 33 });
      assert.deepEqual(work.folderRepositories, ["linked/", app + "/", app + "/demo/"]);
      assert.deepEqual(work.leftBehind.submodulePaths, [app + "/broken/"]);
      assert.includeMembers(
        [...work.leftBehind.ignoredPaths],
        [".env", "cache/", "private", "demo/key.pem", "demo/LOCAL", "node_modules/"].map(
          (file) => app + "/" + file,
        ),
      );
    }
    const { repository, head } = packed.push!;
    assert.equal(yield* git(repository, "show", head + ":" + app + "/page"), "edited");
    assert.equal(yield* git(repository, "show", head + ":" + app + '/demo/"nëw"'), "new");
    assert.equal(yield* git(repository, "show", head + ":linked/local"), "here");
    assert.equal(yield* git(repository, "rev-list", "--count", head), "1");
    assert.isFalse(yield* fs.exists(nested + "/ran"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a disk root, home and its parent before listing any files", () =>
  Effect.gen(function* () {
    const { home, mine } = yield* makeTravel;
    const runner = yield* ProcessRunner.ProcessRunner;
    for (const [folder, reason] of [
      ["/", "root"],
      [mine, "home"],
      [home, "home"],
    ] as const) {
      const result = yield* runner.run({
        command: "git",
        args: ["t3b"],
        cwd: home,
        env: { ...transferEnvironment({ mode: "count", folder }, false), HOME: mine },
      });
      assert.include(result.stderr, "T3B:refused:" + reason + "!");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("completes the saved bundle or just the fetched branch after a GitHub refusal", () =>
  Effect.gen(function* () {
    const { mine, git, commit, write, pack } = yield* makeTravel;
    const { completeSnapshot } = yield* LocalWork.LocalWork;
    const fetched = yield* git(mine, "rev-parse", "origin/main");
    yield* commit(mine, { committed: "selected" });
    yield* write(mine, { edited: "saved", ".env": "private", ".env.local": "private" });
    const saved = yield* pack("main");
    const commits = yield* pack("main", false);
    yield* commit(mine, { edited: "later" });
    const project = {
      projectId: PROJECT,
      repositoryUrl: "https://github.com/me/app",
      subdirectory: null,
      baseRef: "main",
    };
    for (const packed of [saved, commits]) {
      const { push } = yield* completeSnapshot({ ...project, ...packed });
      assert.equal(yield* git(push.repository, "rev-parse", "refs/t3b/start"), saved.start?.commit);
      assert.equal(yield* git(push.repository, "show", push.head + ":committed"), "selected");
      assert.equal(
        yield* git(push.repository, "show", push.head + ":edited"),
        packed === saved ? "saved" : "1",
      );
      assert.notInclude(
        yield* git(push.repository, "ls-tree", "-r", "--name-only", push.head),
        ".env",
      );
      assert.equal(yield* git(push.repository, "remote"), "");
    }
    const clean = { ...project, start: null, branch: null, bundlePath: "" };
    assert.deepEqual(saved.checkout, {
      repositoryUrl: "https://github.com/Me/App",
      subdirectory: null,
    });
    assert.equal(
      (yield* Effect.flip(completeSnapshot({ ...clean, subdirectory: "other" }))).failure.reason,
      "invalid-workspace",
    );
    assert.equal((yield* completeSnapshot(clean)).push.head, fetched);
    assert.equal((yield* completeSnapshot({ ...clean, baseRef: null })).push.head, fetched);
    const missing = yield* Effect.flip(completeSnapshot({ ...clean, baseRef: "missing" }));
    assert.include(missing.failure, { transferProblem: "github-base" });
    yield* git(mine, "remote", "set-url", "origin", "git@github.com:other/app.git");
    assert.equal((yield* Effect.flip(completeSnapshot(clean))).failure.reason, "invalid-workspace");
    yield* (yield* FileSystem.FileSystem).remove(mine, { recursive: true });
    assert.equal((yield* Effect.flip(completeSnapshot(clean))).failure.reason, "project-not-found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "packs a prefixed unborn HEAD before considering the fetched branch or a local namesake",
  () =>
    Effect.gen(function* () {
      const { git, mine, pack, write } = yield* makeTravel;
      const service = yield* LocalWork.LocalWork;
      const baseRef = "origin/initial";
      yield* git(mine, "branch", "initial", "HEAD");
      yield* git(mine, "update-ref", "refs/remotes/origin/initial", "HEAD");
      yield* git(mine, "switch", "--quiet", "--orphan", baseRef);
      yield* write(mine, { first: "first files", ".env": "private" });
      assert.isTrue((yield* service.read({ projectId: PROJECT, baseRef })).unborn);
      const packed = yield* pack(baseRef);
      assert.isTrue(packed.sent.unborn);
      assert.equal(packed.branch, baseRef);
      assert.equal(
        yield* git(packed.push!.repository, "ls-tree", "--name-only", "refs/t3b/head"),
        "first",
      );
      assert.include((yield* Effect.flip(pack(baseRef, false))).failure, {
        transferProblem: "no-commit",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "uses the selected remote branch and preserves a literal worktree branch on fallback",
  () =>
    Effect.gen(function* () {
      const { git, mine, home, commit, pack, write } = yield* makeTravel;
      const { completeSnapshot, read } = yield* LocalWork.LocalWork;
      yield* git(mine, "remote", "rename", "origin", "upstream");
      const release = yield* git(mine, "rev-parse", "HEAD");
      yield* git(mine, "update-ref", "refs/remotes/upstream/release", release);
      const baseRef = "upstream/release";
      const clean = {
        projectId: PROJECT,
        repositoryUrl: "https://github.com/me/app",
        subdirectory: null,
        baseRef,
        start: null,
        branch: null,
        bundlePath: "",
      };
      const remote = yield* pack(baseRef);
      assert.equal(remote.branch, "release");
      for (const input of [clean, { ...clean, ...remote }]) {
        const result = yield* completeSnapshot(input);
        assert.equal(result.branch, "release");
        assert.equal(result.push.head, release);
      }
      yield* git(mine, "switch", "--quiet", "--create", "release");
      yield* write(mine, { edited: "release edit" });
      yield* git(mine, "update-ref", "refs/remotes/upstream/upstream/release", "HEAD");
      assert.equal((yield* read({ projectId: PROJECT, baseRef })).selectedBranch, "release");
      const dirty = yield* pack(baseRef);
      assert.equal(dirty.branch, "release");
      assert.isTrue(dirty.start?.hasUncommitted);
      assert.isFalse((yield* pack(baseRef, false)).start?.hasUncommitted ?? false);
      yield* commit(mine, { feature: "worktree" });
      const literal = yield* git(mine, "rev-parse", "HEAD");
      yield* git(mine, "worktree", "add", "--quiet", "-b", baseRef, home + "/release", "HEAD");
      yield* git(mine, "update-ref", "refs/remotes/upstream/upstream/release", literal);
      assert.equal((yield* read({ projectId: PROJECT, baseRef })).selectedBranch, baseRef);
      const local = yield* pack(baseRef);
      assert.equal(local.branch, baseRef);
      for (const input of [clean, { ...clean, ...local }]) {
        const result = yield* completeSnapshot(input);
        assert.equal(result.branch, baseRef);
        assert.equal(result.push.head, literal);
      }
    }).pipe(Effect.provide(layerTest)),
);
