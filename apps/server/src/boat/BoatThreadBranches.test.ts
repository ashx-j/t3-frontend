import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as BoatThreadBranches from "./BoatThreadBranches.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { validateBundle } from "./threadBundle.ts";
import { makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";
import { BUNDLE_REF, startRef, UNBORN_BUNDLE_REF } from "./ThreadVmLocalWork.ts";

const INPUT = {
  environmentId: EnvironmentId.make("vm-1"),
  threadId: ThreadId.make("thread-1"),
  projectId: PROJECT,
};
const layerTest = ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()));

/** A VM whose thread worked on a commit that only GitHub has, and the user's server at home. */
const makeWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const checkouts = yield* makeCheckouts;
  const { commit, git, gitHub, home, mine, vm } = checkouts;
  yield* git(mine, "config", `url.${gitHub}.insteadOf`, "git@github.com:Me/App.git");
  yield* commit(gitHub, { "only on GitHub": "1\n" });
  yield* git(home, "clone", "--quiet", gitHub, vm);
  yield* git(vm, "switch", "--quiet", "--create", "t3code/fix");
  const folder = `${home}/copy`;
  yield* fs.makeDirectory(folder);
  const pack = yield* ThreadWorkPack.make;
  const held = { file: "", repository: "me/app" };
  let previous: ThreadWorkPack.PackedWork | null = null;
  /** The VM stops, and its work arrives here. */
  const stop = Effect.gen(function* () {
    previous = yield* pack({
      cwd: vm,
      threadId: INPUT.threadId,
      folder,
      previous,
      allowFileFallback: true,
    });
    held.file = `${folder}/${previous.file?.name}`;
    return previous;
  });
  const notAsked = () => Effect.die("Only the work is asked for.");
  const layerCopies = Layer.succeed(BoatThreadCopies.BoatThreadCopies, {
    changes: Stream.never,
    forcedStops: Stream.never,
    read: notAsked(),
    setSettlement: notAsked,
    syncStorage: notAsked,
    deletionOrigin: notAsked,
    readWorkChunk: notAsked,
    remove: notAsked,
    forget: notAsked,
    threadOf: notAsked,
    follow: () => Stream.never,
    get: notAsked,
    noteUnreadable: notAsked,
    answersFor: notAsked,
    isAsleep: notAsked,
    awaitWake: notAsked,
    takeWork: () =>
      Effect.gen(function* () {
        const own = yield* fs.makeTempDirectoryScoped({ directory: home });
        yield* fs.copyFile(held.file, `${own}/work.bundle`);
        return {
          folder: own,
          bundlePath: `${own}/work.bundle`,
          title: "Fix it",
          repository: held.repository,
          ...(previous?.work.fingerprint && { fingerprint: previous.work.fingerprint }),
          savedAt: "2026-12-01T10:00:00.000Z",
        };
      }).pipe(Effect.orDie),
  });
  const { create } = yield* Effect.service(BoatThreadBranches.BoatThreadBranches).pipe(
    Effect.provide(BoatThreadBranches.layer.pipe(Layer.provide(layerCopies))),
  );
  return {
    ...checkouts,
    create: create(INPUT),
    createMatching: (expectedFingerprint: string) => create({ ...INPUT, expectedFingerprint }),
    held,
    stop,
  };
});

it.effect("retrieves saved work after a GitHub fallback VM stops without an origin", () =>
  Effect.gen(function* () {
    const { commit, create, git, held, mine, stop, vm, write } = yield* makeWorld;
    yield* commit(mine, { local: "only on the project machine" });
    yield* git(vm, "remote", "remove", "origin");
    yield* git(vm, "fetch", "--quiet", mine, "main");
    yield* git(vm, "reset", "--hard", "FETCH_HEAD");
    yield* git(vm, "update-ref", startRef(INPUT.threadId), "HEAD");
    yield* commit(vm, { committed: "on the VM" });
    yield* write(vm, { edited: "also on the VM" });
    assert.deepInclude((yield* stop).work, { state: "saved", commits: 1 });
    assert.isTrue(yield* validateBundle(yield* CheckoutWork.make, held.file, false));
    const { branch } = yield* create;
    assert.equal(
      yield* git(mine, "rev-parse", branch + "~2"),
      yield* git(mine, "rev-parse", "HEAD"),
    );
    assert.equal(yield* git(mine, "show", branch + ":committed"), "on the VM");
    assert.equal(yield* git(mine, "show", branch + ":edited"), "also on the VM");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers an unborn GitHub fallback without requiring its synthetic base at home", () =>
  Effect.gen(function* () {
    const { commit, create, git, held, mine, stop, vm, write } = yield* makeWorld;
    yield* git(mine, "switch", "--quiet", "--orphan", "new-project");
    yield* git(mine, "remote", "remove", "origin");
    yield* git(mine, "remote", "add", "origin", "git@github.com:Me/App.git");
    yield* write(mine, { original: "still uncommitted at home" });
    yield* git(vm, "remote", "remove", "origin");
    yield* git(vm, "switch", "--quiet", "--orphan", "first");
    yield* commit(vm, { original: "what was sent" });
    yield* git(vm, "update-ref", startRef(INPUT.threadId), "HEAD");
    yield* git(vm, "config", "t3boat.unborn", "true");
    const start = yield* git(vm, "rev-parse", "HEAD");
    assert.notInclude(yield* git(mine, "cat-file", "--batch-check", "--batch-all-objects"), start);
    yield* commit(vm, { added: "on VM" });
    assert.equal((yield* stop).work.state, "saved");
    assert.isTrue(yield* validateBundle(yield* CheckoutWork.make, held.file, false));
    const { branch } = yield* create;
    assert.equal(yield* git(mine, "rev-parse", branch + "^"), start);
    assert.equal(yield* git(mine, "show", branch + ":original"), "what was sent");
    assert.equal(yield* git(mine, "show", branch + ":added"), "on VM");
    assert.equal(yield* git(mine, "status", "--porcelain"), "?? original");

    yield* git(vm, "reset", "--soft", start);
    yield* git(vm, "commit", "--amend", "--quiet", "-m", "First commit");
    const amended = yield* git(vm, "rev-parse", "HEAD");
    assert.equal((yield* stop).work.state, "saved");
    assert.isTrue(yield* validateBundle(yield* CheckoutWork.make, held.file, false));
    const recovered = yield* create;
    assert.equal(yield* git(mine, "rev-parse", recovered.branch), amended);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("brings a VM's work as a branch, and leaves both checkouts and every branch alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { commit, create, createMatching, git, home, look, mine, stop, vm, write } =
      yield* makeWorld;
    yield* write(mine, { edited: "mine\n", staged: "1\n" });
    yield* git(mine, "add", "staged");
    const hook = `#!/bin/sh\ntouch "${home}/hook-ran"\n`;
    for (const name of ["reference-transaction", "post-checkout", "pre-commit"]) {
      yield* fs.writeFileString(`${mine}/.git/hooks/${name}`, hook, { mode: 0o755 });
    }

    yield* commit(vm, { ".gitattributes": "converted filter=own\n", committed: "1\n" });
    yield* git(vm, "config", "filter.own.clean", `touch "${home}/filter-ran"; cat`);
    yield* write(vm, { edited: "2\n", "new file": "1\n", ".env": "secret", converted: "1\n" });
    yield* write(vm, { ".git/info/exclude": "build/\n" });
    yield* fs.makeDirectory(`${vm}/build`);
    yield* write(vm, { "build/report": "1\n" });
    const vmBefore = yield* look(vm);
    const first = yield* stop;
    assert.deepStrictEqual(yield* look(vm), vmBefore);
    assert.deepInclude(first.work, {
      state: "saved",
      branch: "t3code/fix",
      commits: 1,
      uncommittedFiles: 2,
      changedFiles: 4,
      leftOut: [
        { reason: "filter", count: 1, paths: ["converted"] },
        { reason: "ignored", count: 2, paths: [".env", "build/"] },
      ],
    });
    // Nothing happened since, so nothing is packed again.
    assert.deepStrictEqual(yield* stop, first);

    const visible = Effect.map(look(mine), ({ index, stash, status }) => ({
      index,
      stash,
      status,
    }));
    const mineBefore = yield* visible;
    const refsBefore = (yield* look(mine)).refs;
    assert(first.work.fingerprint);
    const made = yield* createMatching(first.work.fingerprint);
    assert.strictEqual(made.fingerprint, first.work.fingerprint);
    assert.deepInclude(made, { branch: "t3code/cloud/fix-it", created: true });
    assert.deepStrictEqual(yield* visible, mineBefore);
    const others = (yield* look(mine)).refs
      .split("\n")
      .filter((line) => !line.endsWith(made.branch));
    assert.deepStrictEqual(others, refsBefore.split("\n"));
    assert.strictEqual(
      yield* git(mine, "log", "--format=%s", `main..${made.branch}`),
      "Uncommitted changes\n.gitattributes,committed\nonly on GitHub",
    );
    assert.strictEqual(yield* git(mine, "show", `${made.branch}:edited`), "2");
    assert.notInclude(yield* git(mine, "ls-tree", "--name-only", made.branch), ".env\n");
    assert.isFalse(yield* fs.exists(`${home}/filter-ran`));

    // The user goes on with it, and asks again.
    const tree = `${made.branch}^{tree}`;
    const added = yield* git(mine, "commit-tree", tree, "-p", made.branch, "-m", "mine");
    yield* git(mine, "-c", "core.hooksPath=/dev/null", "branch", "--force", made.branch, added);
    yield* fs.remove(`${home}/hook-ran`, { force: true });
    assert.deepInclude(yield* create, { branch: made.branch, created: false });

    yield* commit(vm, { "second turn": "1\n" });
    yield* stop;
    const stale = yield* Effect.flip(createMatching(first.work.fingerprint));
    assert.strictEqual(stale.failure.reason, "not-here-yet");
    assert.deepInclude(yield* create, { branch: `${made.branch}-2`, created: true });
    // The agent drops that turn, so the branch of it has more than the work.
    yield* git(vm, "reset", "--quiet", "--hard", "HEAD^");
    yield* stop;
    assert.deepInclude(yield* create, { branch: `${made.branch}-3`, created: true });
    assert.strictEqual(
      yield* git(mine, "rev-parse", `${made.branch}-3`),
      yield* git(vm, "rev-parse", "HEAD"),
    );
    assert.strictEqual(yield* git(mine, "rev-parse", made.branch), added);
    assert.deepStrictEqual(yield* visible, mineBefore);
    assert.isFalse(yield* fs.exists(`${home}/hook-ran`));

    const other = `${home}/other checkout`;
    yield* git(vm, "worktree", "add", "--quiet", "--detach", other, "origin/HEAD");
    yield* commit(other, { "without a branch": "1\n" });
    const { leftOut } = (yield* stop).work;
    assert.deepInclude(leftOut, { reason: "other-branches", count: 1, paths: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("says why there is no branch, and refuses what a VM could use against the checkout", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { commit, create, git, gitHub, held, home, look, mine, stop, vm } = yield* makeWorld;
    const refusal = Effect.map(Effect.flip(create), ({ failure }) => failure.reason);
    yield* commit(gitHub, { large: "0".repeat(2_000_000) });
    yield* git(vm, "pull", "--quiet", "origin", "main");
    assert.strictEqual((yield* stop).work.state, "none");
    yield* commit(vm, { committed: "1\n" });
    yield* stop;
    const before = yield* look(mine);

    held.repository = "me/another";
    assert.strictEqual(yield* refusal, "other-repository");
    held.repository = "me/app";
    yield* fs.rename(gitHub, `${gitHub}-away`);
    assert.strictEqual(yield* refusal, "github-unreachable");
    yield* fs.rename(`${gitHub}-away`, gitHub);
    yield* git(gitHub, "reset", "--quiet", "--hard", "HEAD^");
    yield* git(gitHub, "reflog", "expire", "--expire=now", "--all");
    yield* git(gitHub, "gc", "--quiet", "--prune=now");
    assert.strictEqual(yield* refusal, "base-missing");
    yield* git(vm, "push", "--quiet", "origin", "origin/main:refs/heads/again");

    const whole = yield* fs.readFile(held.file);
    held.file = `${home}/damaged`;
    yield* fs.writeFile(held.file, whole.slice(0, -10));
    assert.strictEqual(yield* refusal, "not-accepted");
    const manyBases = `-${"a".repeat(64)} \n`.repeat(100);
    yield* fs.writeFileString(held.file, `# v2 git bundle\n${manyBases}no head\n\n`);
    assert.strictEqual(yield* refusal, "not-accepted");

    const makeTree = Effect.fnUntraced(function* (entries: string) {
      yield* fs.writeFileString(`${home}/tree`, entries);
      return yield* git(vm, "-c", `alias.t=!git mktree < "${home}/tree"`, "t");
    });
    const bundle = Effect.fnUntraced(function* (tree: string, ref: string) {
      const head = yield* git(vm, "commit-tree", tree, "-p", "origin/main", "-m", "x");
      yield* git(vm, "update-ref", ref, head);
      held.file = `${home}/made`;
      yield* git(vm, "bundle", "create", "--quiet", held.file, ref, "^origin/main");
    });
    yield* bundle("HEAD^{tree}", "refs/heads/another");
    assert.strictEqual(yield* refusal, "not-accepted");
    yield* bundle("HEAD^{tree}", UNBORN_BUNDLE_REF);
    assert.strictEqual(yield* refusal, "not-accepted");
    yield* git(vm, "update-ref", BUNDLE_REF, "HEAD");
    yield* git(vm, "bundle", "create", "--quiet", held.file, BUNDLE_REF);
    assert.strictEqual(yield* refusal, "not-accepted");
    const inside = yield* git(vm, "rev-parse", "HEAD^{tree}");
    yield* bundle(yield* makeTree(`040000 tree ${inside}\t.git\n`), BUNDLE_REF);
    assert.strictEqual(yield* refusal, "not-accepted");
    // A few KB that would fill the disk at a checkout, with a file that GitHub has.
    const large = yield* git(vm, "rev-parse", "origin/main:large");
    const copies = Array.from({ length: 600 }, (_, at) => `100644 blob ${large}\t${at}\n`);
    yield* bundle(yield* makeTree(copies.join("")), BUNDLE_REF);
    assert.strictEqual(yield* refusal, "checkout-behind");
    assert.deepStrictEqual(yield* look(mine), before);
    yield* git(mine, "fetch", "--quiet");
    assert.strictEqual(yield* refusal, "not-accepted");
    // A million empty folders, which Git goes through in each later comparison.
    let folders = yield* makeTree("");
    for (let depth = 0; depth < 6; depth++) {
      const entries = Array.from({ length: 10 }, (_, at) => `040000 tree ${folders}\t${at}\n`);
      folders = yield* makeTree(entries.join(""));
    }
    yield* bundle(folders, BUNDLE_REF);
    assert.strictEqual(yield* refusal, "not-accepted");
  }).pipe(Effect.provide(layerTest)),
);
