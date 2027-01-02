// oxlint-disable effecttsgo/node-builtin-import -- abort a real upload as soon as Git opens its quarantine.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { transferEnvironment } from "@t3tools/shared/boat/transfer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { makeCheckouts } from "./checkouts.testkit.ts";
import { takeLocalWork } from "./LocalWork.ts";
import { makeTakeWork } from "./BoatThreadResults.ts";
import { startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Transfers from "./threadVmTransfers.ts";

const testServer = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-transfer-" }),
  ProcessRunner.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const openRoute = Effect.gen(function* () {
  const services = yield* Layer.build(
    HttpRouter.serve(Transfers.layerRoute, { disableLogger: true, disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const folder = stateDir + "/boat-transfers";
  yield* fs.makeDirectory(folder, { recursive: true });
  const origin = `http://127.0.0.1:${address.port}/api/boat/transfers`;
  const url = origin + "/one";
  const token = "test-token";
  const hash = NodeCrypto.createHash("sha256").update(token).digest("hex");
  const authorization = "Bearer " + token;
  for (const [id, direction] of [
    ["one", "receive"],
    ["two", "serve"],
  ]) {
    yield* fs.writeFileString(
      folder + "/" + id + ".json",
      JSON.stringify({ hash, direction, maxBytes: 123456 }),
    );
  }
  assert.isTrue(yield* Transfers.isTransferring);
  const info = (remote: string, bearer: string, service = "git-receive-pack") =>
    Context.get(services, HttpClient.HttpClient)
      .get(new URL(remote).pathname + "/info/refs?service=" + service, {
        headers: { authorization: bearer },
      })
      .pipe(
        Effect.flatMap((response) => Effect.map(response.text, (text) => [response.status, text])),
      );
  const git = (...args: string[]) =>
    runner
      .run({
        command: "git",
        cwd: folder,
        args,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: "Authorization: " + authorization,
        },
      })
      .pipe(
        Effect.map(({ code, stdout, stderr }) => {
          assert.equal(code, 0, stderr);
          return stdout;
        }),
      );
  return { fs, stateDir, folder, origin, authorization, url, hash, info, git };
});

it.live("accepts only the registered direction, cleans an aborted push and closes on report", () =>
  Effect.gen(function* () {
    const { fs, folder, origin, authorization, url, info, git } = yield* openRoute;
    const missing = yield* info(origin + "/missing", authorization);
    assert.deepEqual(missing, [404, "Not Found"]);
    assert.deepEqual(yield* info(url, "Bearer wrong"), missing);
    assert.deepEqual(yield* info(url, authorization, "git-upload-pack"), missing);
    assert.deepEqual(yield* info(origin + "/two", authorization), missing);
    assert.isFalse(yield* fs.exists(folder + "/one.git"));
    assert.include(yield* git("ls-remote", url + "/limit"), "refs/t3b-limit/123456");
    assert.equal((yield* info(url, authorization))[0], 200);
    const objects = folder + "/one.git/objects";
    const leftover = objects + "/tmp_objdir-leftover";
    yield* fs.makeDirectory(leftover);
    yield* fs.copyFile(folder + "/one.json", folder + "/expired.json");
    yield* fs.makeDirectory(folder + "/expired.git");
    yield* fs.utimes(folder + "/expired.json", 0, 0);
    yield* Transfers.cleanOnStart;
    assert.isFalse(yield* fs.exists(leftover));
    assert.isFalse(yield* fs.exists(folder + "/expired.git"));
    assert.isFalse(yield* fs.exists(folder + "/expired.json"));
    yield* Effect.promise(async (signal) => {
      const changes = NodeFSP.watch(objects, { signal });
      const line = "0".repeat(40) + " " + "a".repeat(40) + " refs/t3b/head\0report-status\n";
      const upload = NodeHttp.request(url + "/git-receive-pack", {
        method: "POST",
        headers: { authorization, "content-type": "application/x-git-receive-pack-request" },
        signal,
      });
      upload.on("error", () => {});
      upload.write((line.length + 4).toString(16).padStart(4, "0") + line + "0000PACK");
      upload.write(Buffer.from([0, 0, 0, 2, 0, 0, 0, 150]));
      let opened = false;
      for await (const event of changes) {
        if (!event.filename?.startsWith("tmp_objdir-")) continue;
        if (opened) break;
        opened = true;
        upload.destroy();
      }
    });
    assert.isFalse(
      (yield* fs.readDirectory(objects)).some((name) => name.startsWith("tmp_objdir-")),
    );
    yield* git("init", "--bare", "--template=", "source.git");
    const oid = (yield* git("--git-dir=source.git", "hash-object", "-w", "one.json")).trim();
    yield* git("--git-dir=source.git", "push", url, oid + ":refs/t3b/report");
    assert.deepEqual(yield* info(url, authorization), missing);
    assert.deepEqual(yield* info(url + "/limit", authorization, "git-upload-pack"), missing);
    yield* fs.rename(folder + "/one.git", folder + "/two.git");
    yield* Transfers.cleanOnStart;
    yield* git("--git-dir=two.git", "update-ref", "refs/t3b/result", oid);
    const advertised = yield* git("ls-remote", origin + "/two");
    assert.notInclude(advertised, "refs/t3b/report");
    yield* git("init", "--bare", "--template=", "fetch.git");
    yield* git("--git-dir=fetch.git", "fetch", origin + "/two", "refs/t3b/result");
    assert.equal((yield* git("--git-dir=fetch.git", "rev-parse", "FETCH_HEAD")).trim(), oid);
  }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.live(
  "borrows older GitHub commits for full and shallow pushes without exposing clone refs",
  () =>
    Effect.gen(function* () {
      const { fs, stateDir, folder, origin, hash, git, info, authorization } = yield* openRoute;
      yield* git("init", "--template=", "-b", "main", "clone");
      const commit = (cwd: string) =>
        git(
          "-C",
          cwd,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=t@example.com",
          "commit",
          "-m",
          "change",
          "--quiet",
        );
      yield* fs.writeFile(folder + "/clone/history", NodeCrypto.randomBytes(1024 * 1024));
      yield* git("-C", "clone", "add", "history");
      yield* commit("clone");
      const base = (yield* git("-C", "clone", "rev-parse", "HEAD")).trim();
      yield* git("clone", "--no-local", "clone", "full");
      yield* git("clone", "--no-local", "--depth=1", "clone", "shallow");
      yield* fs.writeFileString(folder + "/clone/new", "newer on GitHub");
      yield* git("-C", "clone", "add", "new");
      yield* commit("clone");
      yield* fs.makeDirectory(folder + "/clone/subdirectory");
      yield* fs.writeFileString(
        stateDir + "/boat-thread-vm.json",
        JSON.stringify({
          version: 1,
          environmentId: "test",
          projectId: "project",
          phase: "ready",
          source: "github",
          workspacePath: folder + "/clone/subdirectory",
          reason: null,
          hosted: true,
          updatedAt: "",
        }),
      );
      for (const id of ["full", "shallow"]) {
        const remote = origin + "/" + id;
        yield* fs.writeFileString(
          folder + "/" + id + ".json",
          JSON.stringify({ hash, direction: "receive", maxBytes: 2000000 }),
        );
        const [, refs] = yield* info(remote, authorization);
        assert.include(String(refs), base);
        assert.notInclude(String(refs), "refs/heads/main");
        assert.deepEqual(yield* info(remote, authorization, "git-upload-pack"), [404, "Not Found"]);
        yield* fs.writeFileString(folder + "/" + id + "/local", "new at home " + id);
        yield* git("-C", id, "add", "local");
        yield* commit(id);
        yield* git("-C", id, "push", remote, "HEAD:refs/t3b/start");
        // The next push waits for the previous request to finish writing its byte count.
        yield* git("-C", id, "push", remote, "HEAD:refs/t3b/head");
        assert.isBelow(Number(yield* fs.readFileString(folder + "/" + id + ".bytes")), 4096);
        assert.isBelow(
          Number(
            yield* git(
              "--git-dir=" + id + ".git",
              "rev-list",
              "--disk-usage",
              "--objects",
              "refs/t3b/start",
              "--not",
              "--alternate-refs",
            ),
          ),
          4096,
        );
      }
      for (const id of ["full", "shallow"]) {
        const commitId = (yield* git("-C", id, "rev-parse", "HEAD")).trim();
        yield* git("-C", "clone", "fetch", "--no-tags", folder + "/" + id + ".git", commitId);
        assert.equal(yield* git("-C", "clone", "show", "FETCH_HEAD:local"), "new at home " + id);
      }
      yield* fs.remove(folder + "/clone/.git/objects", { recursive: true });
      yield* git("-C", "full", "push", origin + "/one", "HEAD:refs/t3b/start");
      yield* git("-C", "full", "push", origin + "/one", "HEAD:refs/t3b/head");
      assert.isAbove(Number(yield* fs.readFileString(folder + "/one.bytes")), 1024 * 1024);
      yield* fs.remove(folder + "/clone", { recursive: true });
      for (const id of ["full", "shallow"]) {
        yield* git("--git-dir=" + id + ".git", "fsck", "--connectivity-only", "refs/t3b/start");
        yield* git("--git-dir=" + id + ".git", "cat-file", "-e", "refs/t3b/start:history");
      }
    }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.live("returns a branch to a shallow checkout without fetching its missing history", () =>
  Effect.gen(function* () {
    const { origin } = yield* openRoute;
    const { git, home, gitHub, vm, commit, write } = yield* makeCheckouts;
    yield* commit(gitHub, { base: "second" });
    const shallow = home + "/shallow";
    yield* git(home, "clone", "--no-local", "--depth=1", gitHub, shallow);
    yield* git(home, "clone", "--no-local", shallow, vm);
    const threadId = ThreadId.make("cloud");
    const baseCommit = yield* git(shallow, "rev-parse", "HEAD");
    yield* git(vm, "update-ref", startRef(threadId), baseCommit);
    yield* write(vm, { note: "result" });
    const pack = yield* ThreadWorkPack.make;
    const register = yield* Transfers.registerResult;
    const { served } = yield* register((folder, result) =>
      pack({ cwd: vm, threadId, folder, previous: null, result }),
    );
    assert(served);
    const takeBranch = yield* makeTakeWork;
    const made = yield* takeBranch(shallow, {
      ...served,
      baseCommit,
      name: "t3code/cloud/result",
      url: origin + "/" + served.tryId,
    });
    assert("branch" in made);
    const { branch } = made;
    assert.equal(yield* git(shallow, "show", branch + ":note"), "result");
    assert.equal(yield* git(shallow, "rev-list", "--count", branch), "2");
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);

it.live(
  "serves only the result for one fetch, counts cloud changes and never moves an existing branch",
  () =>
    Effect.gen(function* () {
      const { fs, origin, info, folder } = yield* openRoute;
      const { git, gitHub, home, mine, vm, commit, write } = yield* makeCheckouts;
      yield* git(home, "clone", "--quiet", gitHub, vm);
      const threadId = ThreadId.make("cloud");
      yield* commit(vm, { base: "unpushed" });
      yield* git(vm, "update-ref", startRef(threadId), "HEAD");
      yield* commit(vm, { edited: "mine" });
      yield* git(vm, "update-ref", uncommittedRef(threadId), "HEAD");
      yield* git(vm, "reset", "--mixed", "HEAD^");
      yield* write(vm, { cloud: "new" });
      yield* git(vm, "add", "cloud");
      yield* git(vm, "commit", "-qm", "cloud");
      yield* write(vm, { another: "file", ".env": "secret" });
      const pack = yield* ThreadWorkPack.make;
      const register = yield* Transfers.registerResult;
      const takeBranch = yield* makeTakeWork;
      const fetch = Effect.fnUntraced(function* (name = "t3code/cloud/fix") {
        const { prepared, served } = yield* register((root, result) =>
          pack({ cwd: vm, threadId, folder: root, previous: null, result }),
        );
        assert.deepInclude(prepared.work, { commits: 1, uncommittedFiles: 1, changedFiles: 2 });
        assert(served);
        const { tryId, token } = served;
        const url = origin + "/" + tryId;
        const auth = "Bearer " + token;
        assert.deepEqual(yield* info(url, auth), [404, "Not Found"]);
        assert.include(String((yield* info(url, auth, "git-upload-pack"))[1]), "refs/t3b/result");
        const branch = yield* takeBranch(mine, { ...served, url, name });
        assert.deepEqual(yield* info(url, auth, "git-upload-pack"), [404, "Not Found"]);
        assert.isFalse(yield* fs.exists(folder + "/" + tryId + ".git"));
        assert("branch" in branch);
        return branch;
      });
      const first = yield* fetch();
      assert.deepInclude(first, { branch: "t3code/cloud/fix", created: true });
      assert.equal(yield* git(mine, "show", first.branch + ":edited"), "mine");
      assert.equal(yield* git(mine, "show", first.branch + ":another"), "file");
      const names = yield* git(mine, "ls-tree", "--name-only", first.branch);
      assert.notInclude(names.split("\n"), ".env");
      const same = { branch: first.branch, created: false };
      assert.deepInclude(yield* fetch(), same);
      yield* git(mine, "switch", "--quiet", first.branch);
      yield* commit(mine, { extra: "my change" });
      yield* git(mine, "switch", "--quiet", "main");
      yield* git(mine, "gc");
      // The user renamed the thread.
      assert.deepInclude(yield* fetch("t3code/cloud/renamed"), same);
      yield* write(vm, { another: "changed" });
      const second = { branch: first.branch + "-2", created: true };
      assert.deepInclude(yield* fetch(), second);
      assert.equal(yield* git(mine, "show", first.branch + ":another"), "file");
      yield* git(mine, "branch", "-D", first.branch);
      assert.deepInclude(yield* fetch(), { ...second, created: false });
      assert.equal(yield* git(mine, "status", "--short"), "");
      assert.equal(yield* git(mine, "branch", "--show-current"), "main");
    }).pipe(
      Effect.scoped,
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
    ),
);

const isScriptFolder = (name: string) => name.startsWith("t3b-");

it.live("brings work of any size, and holds the VM to the size that it told", () =>
  Effect.gen(function* () {
    const { fs, origin } = yield* openRoute;
    const { git, gitHub, home, mine, vm, commit, write } = yield* makeCheckouts;
    const size = 80 * 1024 * 1024;
    // Zeros download as next to nothing.
    yield* fs.writeFile(gitHub + "/zeros", new Uint8Array(size));
    yield* git(gitHub, "add", "zeros");
    yield* commit(gitHub, { small: "1" });
    yield* git(home, "clone", "--quiet", gitHub, vm);
    yield* git(mine, "fetch", "--quiet", gitHub, "+refs/heads/*:refs/remotes/origin/*");
    const pack = yield* ThreadWorkPack.make;
    const register = yield* Transfers.registerResult;
    const takeBranch = yield* makeTakeWork;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("cloud");
    const fetch = Effect.fnUntraced(function* (name: string, told?: number) {
      const { prepared, served } = yield* register((folder, result) =>
        pack({ cwd: vm, threadId, folder, previous: null, result }),
      );
      assert(served);
      const bytes = told ?? served.bytes;
      const url = origin + "/" + served.tryId;
      const made = yield* Effect.result(takeBranch(mine, { ...served, url, name, bytes }));
      return { bytes: served.bytes, made, fingerprint: prepared.work.resultFingerprint };
    });

    yield* write(vm, { small: "2" });
    const small = yield* fetch("t3code/cloud/small", 0);
    assert.isBelow(small.bytes, 64 * 1024);
    assert.isTrue(Result.isSuccess(small.made));

    for (const content of [NodeCrypto.randomBytes(size), new Uint8Array(size)]) {
      content[0] = 1;
      yield* fs.writeFile(vm + "/large", content);
      const large = yield* fetch("t3code/cloud/large", 0);
      assert.isAbove(large.bytes, size);
      assert(Result.isFailure(large.made));
      assert.equal(large.made.failure.failure.reason, "checkout-behind");
    }
    assert.equal(yield* git(mine, "branch", "--list", "t3code/cloud/large"), "");
    const summary = pack({ cwd: vm, threadId, folder: null, previous: null });
    const before = (yield* summary).work;
    assert.deepEqual(before.leftOut, [{ reason: "too-large", count: 1, paths: ["large"] }]);
    const { made, fingerprint } = yield* fetch("t3code/cloud/large");
    assert.isString(fingerprint);
    assert.equal(before.resultFingerprint, fingerprint);
    yield* write(vm, { small: "3" });
    assert.notEqual((yield* summary).work.resultFingerprint, fingerprint);
    yield* write(vm, { small: "2" });
    assert.equal((yield* summary).work.resultFingerprint, fingerprint);
    yield* fs.writeFile(vm + "/large", new Uint8Array(size));
    const after = (yield* summary).work;
    assert.equal(after.fingerprint, before.fingerprint);
    assert.notEqual(after.resultFingerprint, fingerprint);
    yield* git(vm, "restore", "small");
    const onlyLarge = (yield* summary).work;
    assert.equal(onlyLarge.state, "none");
    assert.isString(onlyLarge.resultFingerprint);
    assert.isTrue(Result.isSuccess(made));
    assert.equal(yield* git(mine, "cat-file", "-s", "t3code/cloud/large:large"), String(size));
    assert.isFalse((yield* fs.readDirectory(stateDir)).some(isScriptFolder));
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);

it.live("requires the sent commit or, for a first commit, the original project folder", () =>
  Effect.gen(function* () {
    const { fs, origin } = yield* openRoute;
    const { git, home, mine, gitHub, vm, commit, write } = yield* makeCheckouts;
    const threadId = ThreadId.make("cloud");
    const empty = home + "/empty";
    const snapshot = home + "/snapshot";
    yield* git(home, "init", "--quiet", empty);
    yield* git(home, "init", "--quiet", snapshot);
    const size = 70 * 1024 * 1024;
    yield* fs.writeFile(snapshot + "/large", new Uint8Array(size));
    yield* commit(snapshot, { note: "first" });
    const baseCommit = yield* git(snapshot, "rev-parse", "HEAD");
    const transfer = home + "/.t3/userdata/boat-transfers/first.git";
    yield* git(home, "init", "--quiet", "--bare", transfer);
    yield* git(snapshot, "push", "--quiet", transfer, "HEAD:refs/t3b/head");
    yield* git(home, "clone", "--quiet", gitHub, vm);
    const command = takeLocalWork({
      threadId,
      branch: "main",
      base: "main",
      start: {
        commit: baseCommit,
        parents: [],
        hasBundle: false,
        hasUncommitted: false,
        transfer: { tryId: "first", head: baseCommit },
      },
      unborn: true,
      bundleFile: null,
      formerBranches: [],
    });
    const runner = yield* ProcessRunner.ProcessRunner;
    const result = yield* runner.run({
      command: "bash",
      args: ["-c", command],
      cwd: vm,
      env: { HOME: home },
    });
    assert.equal(result.code, 0, result.stderr);
    yield* write(vm, { note: "changed" });
    const pack = yield* ThreadWorkPack.make;
    const register = yield* Transfers.registerResult;
    const takeBranch = yield* makeTakeWork;
    const fetch = Effect.fnUntraced(function* (cwd: string, unbornFolder?: string) {
      const { served } = yield* register((folder, result) =>
        pack({ cwd: vm, threadId, folder, previous: null, result }),
      ).pipe(Effect.orDie);
      assert(served);
      if (unbornFolder) assert.isAbove(served.bytes, size);
      return yield* takeBranch(cwd, {
        ...served,
        baseCommit,
        ...(unbornFolder && { unbornFolder }),
        name: "t3code/cloud/result",
        url: origin + "/" + served.tryId,
      });
    });
    assert.equal((yield* Effect.flip(fetch(mine))).failure.reason, "other-repository");
    assert.equal((yield* Effect.flip(fetch(empty, mine))).failure.reason, "other-repository");
    const localHead = yield* git(mine, "rev-parse", "HEAD");
    const returned = yield* fetch(mine, mine);
    assert("branch" in returned);
    assert.equal(yield* git(mine, "show", returned.branch + ":note"), "changed");
    assert.equal(yield* git(mine, "rev-parse", "HEAD"), localHead);
    const made = yield* fetch(empty, empty);
    assert("branch" in made);
    assert.equal(yield* git(empty, "show", made.branch + ":note"), "changed");
    assert.isFalse((yield* fetch(empty)).created);
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);

it.live("brings readable files from nested repositories without their history or programs", () =>
  Effect.gen(function* () {
    const { fs, origin } = yield* openRoute;
    const { home, vm, git, write, commit } = yield* makeCheckouts;
    yield* write(vm, {
      "locked/note": "private",
      secret: "private",
      note: "mine",
      ".gitignore": "app/dev.local\n",
    });
    yield* git(vm, "init", "-q", "app");
    const app = vm + "/app";
    yield* commit(app, { "src/a": "one", ".gitignore": "cache/\n", ".env": "private" });
    yield* git(app, "init", "-q", "demo");
    yield* write(app, {
      "demo/example": "two",
      "demo/LOCAL": "ignored",
      "dev.local": "ignored",
      ".git/user-ignore": "demo/local\ncustom\n",
      CUSTOM: "ignored",
      "cache/file": "ignored",
      ".gitattributes": "* filter=test",
    });
    yield* git(app, "config", "core.excludesFile", ".git/user-ignore");
    yield* git(app, "config", "core.ignorecase", "true");
    yield* git(app, "config", "filter.test.clean", "touch ran; cat");
    yield* git(app, "config", "core.fsmonitor", "touch ran");
    yield* fs.chmod(vm + "/locked", 0);
    yield* fs.chmod(vm + "/secret", 0);
    yield* Effect.addFinalizer(() => fs.chmod(vm + "/locked", 0o700).pipe(Effect.orDie));
    const pack = yield* ThreadWorkPack.make;
    const register = yield* Transfers.registerResult;
    const take = yield* makeTakeWork;
    const input = { cwd: vm, threadId: ThreadId.make("cloud"), plain: true, previous: null };
    const { prepared, served } = yield* register((folder, result) =>
      pack({ ...input, folder, result }),
    );
    assert(served);
    assert.deepEqual(prepared.work.folderRepositories, ["app/", "app/demo/"]);
    assert.deepEqual(
      prepared.work.leftOut.find(({ reason }) => reason === "ignored")?.paths.toSorted(),
      ["app/.env", "app/CUSTOM", "app/cache/", "app/demo/LOCAL", "app/dev.local"],
    );
    assert.deepEqual(
      prepared.work.leftOut.find(({ reason }) => reason === "unreadable")?.paths.toSorted(),
      ["locked/", "secret"],
    );
    const made = yield* take(
      vm,
      { ...served, url: origin + "/" + served.tryId, name: "result" },
      "folder",
    );
    assert("folder" in made);
    assert.equal(yield* fs.readFileString(home + "/result/app/src/a"), "one");
    assert.equal(yield* fs.readFileString(home + "/result/app/demo/example"), "two");
    assert.equal(yield* fs.readFileString(home + "/result/note"), "mine");
    for (const name of [
      "app/.git",
      "app/demo/.git",
      "app/.env",
      "app/cache",
      "app/dev.local",
      "app/CUSTOM",
      "app/demo/LOCAL",
      "locked",
      "secret",
    ]) {
      assert.isFalse(yield* fs.exists(made.folder + "/" + name));
    }
    assert.isFalse(yield* fs.exists(app + "/ran"));
    yield* write(app, { "demo/example": "new" });
    assert.notEqual(
      (yield* pack({ ...input, folder: null })).work.fingerprint,
      prepared.work.fingerprint,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);

it.live("publishes the folder with safe links and reports paths that cannot come home", () =>
  Effect.gen(function* () {
    const { fs, origin } = yield* openRoute;
    const { home, vm, git, write } = yield* makeCheckouts;
    const original = home + "/original";
    yield* write(original, { note: "mine" });
    yield* write(vm, {
      "sub/note": "cloud\r\n",
      ".env": "secret",
      ".gitignore": "cache\n",
      cache: "ignored",
    });
    const pack = yield* ThreadWorkPack.make;
    const register = yield* Transfers.registerResult;
    const take = yield* makeTakeWork;
    const input = { cwd: vm, threadId: ThreadId.make("cloud"), plain: true, previous: null };
    const summary = pack({ ...input, folder: null });
    const before = (yield* summary).work;
    assert.deepEqual(before.leftOut.find(({ reason }) => reason === "ignored")?.paths, [
      ".env",
      "cache",
    ]);
    const fetch = Effect.fnUntraced(function* (name: string, bytes?: number) {
      const { prepared, served } = yield* register((folder, result) =>
        pack({ ...input, folder, result }),
      ).pipe(Effect.orDie);
      assert(served);
      assert.equal(prepared.work.fingerprint, (yield* summary.pipe(Effect.orDie)).work.fingerprint);
      return yield* take(
        original,
        { ...served, url: origin + "/" + served.tryId, name, bytes: bytes ?? served.bytes },
        "folder",
      );
    });
    const made = yield* fetch("result");
    assert("folder" in made);
    assert.equal(made.folder, home + "/result");
    assert.equal(yield* fs.readFileString(home + "/result/sub/note"), "cloud\r\n");
    assert.deepEqual((yield* fs.readDirectory(home + "/result")).toSorted(), [".gitignore", "sub"]);
    yield* git(vm, "init", "-q");
    assert.deepEqual((yield* summary).work.folderRepositories, []);
    yield* git(vm, "commit", "--allow-empty", "-qm", "first");
    assert.deepEqual((yield* summary).work.folderRepositories, ["."]);
    yield* git(vm, "update-ref", startRef(input.threadId), "HEAD");
    assert.deepEqual((yield* summary).work.folderRepositories, []);
    yield* git(vm, "commit", "--allow-empty", "-qm", "on the VM");
    assert.deepEqual((yield* summary).work.folderRepositories, ["."]);
    yield* write(vm, { ".git/info/exclude": "private", private: "excluded" });
    assert.equal((yield* summary).work.fingerprint, before.fingerprint);
    yield* write(vm, { "sub/note": "newer\r\n" });
    assert.notEqual((yield* summary).work.fingerprint, before.fingerprint);
    assert.equal((yield* Effect.flip(fetch("original"))).failure.reason, "folder-exists");
    assert.equal(yield* fs.readFileString(original + "/note"), "mine");
    assert.equal(
      (yield* Effect.flip(fetch("full", Number.MAX_SAFE_INTEGER))).failure.reason,
      "no-space",
    );
    yield* write(vm, {
      ".claude/settings.json": "{}",
      ".vscode/tasks.json": "{}",
      ".envrc": "export EXAMPLE=1",
      "AGENTS.md": "rules",
      "Sub/other": "case",
      "NUL.txt": "allowed here",
      'a:"b': "allowed too",
    });
    yield* fs.symlink("AGENTS.md", vm + "/CLAUDE.md");
    yield* fs.symlink("../AGENTS.md", vm + "/sub/inner");
    yield* fs.symlink("../original", vm + "/outer");
    yield* fs.symlink("..", vm + "/sub/up");
    yield* fs.symlink("sub/up/../original", vm + "/chain");
    const partial = yield* fetch("partial");
    assert("folder" in partial);
    assert.deepEqual(partial.skipped, { count: 2, paths: ["chain", "outer"] });
    const output = partial.folder;
    assert.equal(yield* fs.readLink(output + "/CLAUDE.md"), "AGENTS.md");
    assert.equal(yield* fs.readFileString(output + "/sub/inner"), "rules");
    assert.equal(yield* fs.readLink(output + "/sub/up"), "..");
    assert.equal(yield* fs.readFileString(output + "/.claude/settings.json"), "{}");
    assert.equal(yield* fs.readFileString(output + "/.vscode/tasks.json"), "{}");
    assert.equal(yield* fs.readFileString(output + "/.envrc"), "export EXAMPLE=1");
    assert.equal(yield* fs.readFileString(output + "/Sub/other"), "case");
    assert.equal(yield* fs.readFileString(output + "/NUL.txt"), "allowed here");
    assert.equal(yield* fs.readFileString(output + '/a:"b'), "allowed too");
    assert.isFalse(yield* fs.exists(output + "/outer"));
    assert.isFalse(yield* fs.exists(output + "/chain"));
    yield* write(vm, { "bad\nname": "invalid" });
    assert.equal((yield* Effect.flip(fetch("unsafe"))).failure.reason, "not-accepted");
    assert.isFalse(
      (yield* fs.readDirectory(home)).some(
        (name) => name.startsWith(".t3b-") || name === "unsafe" || name === "full",
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);

it.live("keeps the checkout's own HTTP header, and cleans up when it is stopped", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { git, mine } = yield* makeCheckouts;
    yield* git(mine, "config", "http.extraHeader", "X-Secret: local");
    const takeBranch = yield* makeTakeWork;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const seen: Array<{ url: string | undefined; secret: unknown }> = [];
    const asked = Promise.withResolvers<void>();
    const port = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = NodeHttp.createServer(({ headers, url }, response) => {
          seen.push({ url, secret: headers["x-secret"] });
          // One that hangs, until the test has seen what a refusal does.
          if (url?.startsWith("/hangs")) return asked.resolve();
          response.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return server;
      }),
      (server) =>
        Effect.sync(() => {
          server.closeAllConnections();
          server.close();
        }),
    ).pipe(
      Effect.map((server) => {
        const address = server.address();
        assert(address !== null && typeof address === "object");
        return address.port;
      }),
    );
    const ticket = (path: string) => ({
      tryId: "result-1",
      token: "a".repeat(64),
      bytes: 1,
      name: "t3code/cloud/fix",
      url: `http://127.0.0.1:${port}/${path}`,
    });
    const { failure } = yield* Effect.flip(takeBranch(mine, ticket("gone")));
    assert.deepEqual(failure, { reason: "network" });
    assert.isTrue(seen.some(({ url }) => url?.startsWith("/gone/done")));
    assert.isTrue(seen.every(({ secret }) => secret === undefined));

    const running = yield* Effect.forkChild(
      takeBranch(mine, { ...ticket("hangs"), name: "unfinished" }, "folder"),
    );
    yield* Effect.promise(() => asked.promise);
    assert.isTrue((yield* fs.readDirectory(stateDir)).some(isScriptFolder));
    yield* Fiber.interrupt(running);
    assert.isFalse(yield* fs.exists(mine + "/../unfinished"));
    assert.isFalse((yield* fs.readDirectory(stateDir)).some(isScriptFolder));
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);

it.live("the official machine uses the fetched branch when the VM cannot clone it", () =>
  Effect.gen(function* () {
    const { fs, origin, folder, hash } = yield* openRoute;
    const { git, home, mine, commit, write } = yield* makeCheckouts;
    const { PATH } = yield* HostProcess.Environment;
    yield* write(home, {
      ssh: `#!/bin/sh
[ "$1" = -G ] && [ "$2" = git@github.com-personal ] || exit 1
printf 'hostname github.com\\r\\n'
`,
    });
    yield* fs.chmod(home + "/ssh", 0o700);
    const runner = yield* ProcessRunner.ProcessRunner;
    const fetched = yield* git(mine, "rev-parse", "origin/main");
    const run = Effect.fnUntraced(function* (
      id: string,
      branchOnly: boolean,
      base: string | null,
      fullHistory = true,
      refusal?: string,
    ) {
      yield* fs.writeFileString(
        folder + "/" + id + ".json",
        JSON.stringify({
          hash,
          direction: "receive",
          maxBytes: 123456,
          fullHistory,
        }),
      );
      const env = transferEnvironment(
        {
          mode: "send",
          url: origin + "/" + id,
          token: "test-token",
          base,
          repositoryUrl: "https://github.com/Me/App",
          includeUncommitted: !branchOnly,
          githubBranchOnly: branchOnly,
          canUseGitHub: !branchOnly,
        },
        false,
      );
      assert(env);
      const result = yield* runner.run({
        command: "git",
        args: ["t3b"],
        cwd: mine,
        env: { ...env, PATH: home + ":" + PATH },
      });
      const repository = folder + "/" + id + ".git";
      assert.equal(result.code, refusal ? 1 : 0, result.stderr);
      if (refusal) {
        assert.include(
          yield* git(repository, "cat-file", "blob", "refs/t3b/answer"),
          "refused=" + refusal,
        );
        assert.equal(
          yield* git(repository, "for-each-ref", "--format=%(refname)"),
          "refs/t3b/answer",
        );
      }
      return repository;
    });
    const normal = yield* run("normal", false, "main", false);
    assert.include(yield* git(normal, "cat-file", "blob", "refs/t3b/answer"), "nothing");
    const early = yield* run("early", false, "main");
    assert.equal(yield* git(early, "rev-parse", "refs/t3b/head"), fetched);
    yield* commit(mine, { private: "excluded commit" });
    yield* write(mine, { edited: "edit", ".env.local": "private", ".env": "private" });
    const clean = yield* run("clean", true, null);
    assert.equal(yield* git(clean, "rev-parse", "refs/t3b/head"), fetched);
    yield* git(mine, "remote", "set-url", "origin", "git@github.com-personal:Me/App.git");
    const selected = yield* run("selected", false, "main");
    assert.equal(yield* git(selected, "show", "refs/t3b/head:edited"), "edit");
    assert.notInclude(
      yield* git(selected, "ls-tree", "-r", "--name-only", "refs/t3b/head"),
      ".env",
    );
    yield* run("missing", true, "not-fetched", true, "github-base");
    yield* git(mine, "remote", "set-url", "origin", "ssh://git@github.com-personal:443/Me/App.git");
    const alias = yield* run("alias", false, "main", false);
    assert.equal(yield* git(alias, "show", "refs/t3b/head:edited"), "edit");
    yield* git(mine, "remote", "set-url", "origin", "git@other-host:Me/App.git");
    yield* run("wrong-host", true, "main", true, "other-repository");
    yield* git(mine, "remote", "set-url", "origin", "git@github.com:someone/else.git");
    yield* run("mismatch", true, "main", true, "other-repository");
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);
