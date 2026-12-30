import { assert, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { checkConversation } from "./ThreadCopyConversation.ts";
import {
  decodeThreadCopyManifest,
  THREAD_COPY_FOLDER,
  THREAD_COPY_MANIFEST,
} from "./ThreadCopyFormat.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import { ThreadVm } from "./ThreadVm.ts";
import * as ThreadVmLosses from "./ThreadVmLosses.ts";
import * as ThreadVmCopy from "./ThreadVmCopy.ts";
import { makeThreadVmThreads, readThreadPresence } from "./ThreadVmThreads.ts";

const THREAD = ThreadId.make("thread-1");
const thread = idleThreadProjection({
  ...liveThreadShell(THREAD, { activeRunId: null }),
  title: "Fix it",
  worktreePath: "/not/a/checkout",
}).thread;
const REQUEST = {
  version: 1,
  environmentId: EnvironmentId.make("vm-1"),
  project: {
    id: ProjectId.make("project-1"),
    title: "App",
    repositoryUrl: "https://github.com/octocat/hello",
    subdirectory: null,
    scripts: [],
  },
  author: {},
} as const;

const readDisk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join((yield* ServerConfig.ServerConfig).stateDir, THREAD_COPY_FOLDER);
  const manifestPath = path.join(folder, THREAD_COPY_MANIFEST);
  return {
    folder,
    names: yield* fs.readDirectory(folder),
    manifest: (yield* fs.exists(manifestPath))
      ? yield* decodeThreadCopyManifest(yield* fs.readFileString(manifestPath))
      : null,
  };
});

/** A disk that can be full. */
const makeDisk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const space = { isFull: false, isFilledByWork: false };
  return {
    space,
    fileSystem: FileSystem.FileSystem.of({
      ...fs,
      makeTempDirectoryScoped: (options) =>
        Effect.tap(fs.makeTempDirectoryScoped(options), () =>
          Effect.sync(() => {
            space.isFull ||= space.isFilledByWork;
          }),
        ),
      open: (...input) =>
        Effect.map(fs.open(...input), (file) => {
          const writeAll: typeof file.writeAll = (data) =>
            space.isFull
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "WriteZero",
                    module: "FileSystem",
                    method: "write",
                  }),
                )
              : file.writeAll(data);
          // The file has getters, which a copy of it would lose.
          return Object.assign(Object.create(file) as typeof file, { writeAll });
        }),
    }),
  };
});

it.layer(makeMcpTestBaseLayer({ prefix: "thread-vm-copy-" }))(
  "the copy that a VM writes before it stops",
  (it) => {
    it.effect(
      "counts as the last one until the thread, the server or a full disk says otherwise",
      () =>
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const path = yield* Path.Path;
          const disk = yield* makeDisk;
          const start = ThreadVmCopy.make(REQUEST).pipe(
            Effect.provideService(FileSystem.FileSystem, disk.fileSystem),
          );
          const change = (id: string, title: string) =>
            sink.write({
              events: [
                {
                  id: EventId.make(id),
                  type: "thread.metadata-updated",
                  threadId: THREAD,
                  occurredAt: DateTime.makeUnsafe(0),
                  payload: { ...thread, title },
                },
              ],
            });
          yield* sink.write({ events: [threadCreatedEvent("event:created", thread)] });

          const copy = yield* start;
          {
            yield* copy.write;
            const { folder, manifest, names } = yield* readDisk;
            assert.isTrue(manifest?.isLast);
            assert.strictEqual(names.length, 2);
            yield* checkConversation({
              conversationPath: path.join(folder, manifest!.files[0]!.name),
              threadId: THREAD,
              endsEarly: false,
            });
            yield* sink.write({
              events: [
                threadCreatedEvent("event:another", {
                  ...thread,
                  id: ThreadId.make("thread-2"),
                  createdAt: DateTime.addDuration(thread.createdAt, "1 minute"),
                }),
              ],
            });
            yield* copy.check;
            const another = (yield* readDisk).manifest;
            assert.isTrue(another?.isLast);
            assert.include(another?.missing, "other-threads");
            yield* change("event:during-the-stop", "Fix that");
            yield* copy.check;
            assert.isFalse((yield* readDisk).manifest?.isLast);
          }

          yield* copy.write;
          const second = yield* readDisk;
          assert.isTrue(second.manifest?.isLast);
          assert.strictEqual(second.manifest?.thread?.title, "Fix that");
          // The server was cut during the stop, and starts again.
          const restarted = yield* start;
          assert.isFalse((yield* readDisk).manifest?.isLast);

          yield* change("event:next-turn", "Fix all");
          disk.space.isFilledByWork = true;
          yield* restarted.write;
          const withoutWork = yield* readDisk;
          assert.isTrue(withoutWork.manifest?.isLast);
          assert.strictEqual(withoutWork.manifest?.thread?.title, "Fix all");
          assert.strictEqual(withoutWork.manifest?.work?.state, "unreadable");
          assert.sameMembers(withoutWork.names, [
            THREAD_COPY_MANIFEST,
            ...withoutWork.manifest!.files.map(({ name }) => name),
          ]);
          disk.space.isFilledByWork = false;

          yield* change("event:last-turn", "Fix more");
          disk.space.isFull = true;
          yield* restarted.write;
          const failed = yield* readDisk;
          assert.deepStrictEqual(failed.names, []);

          disk.space.isFull = false;
          yield* restarted.write;
          disk.space.isFull = true;
          yield* restarted.wentOn;
          assert.isNull((yield* readDisk).manifest);
        }).pipe(Effect.scoped),
    );

    it.effect("tells a deleted thread from one that the disk never had", () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const id = ThreadId.make("thread-deleted");
        const read = readThreadPresence(threads, id);
        const occurredAt = DateTime.makeUnsafe(0);
        assert.deepStrictEqual(yield* read, { state: "missing" });
        yield* sink.write({ events: [threadCreatedEvent("event:created-2", { ...thread, id })] });
        assert.deepStrictEqual(yield* read, { state: "here" });
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:deleted"),
              type: "thread.deleted",
              threadId: id,
              occurredAt,
              payload: { ...thread, id, deletedAt: occurredAt },
            },
          ],
        });
        assert.deepStrictEqual(yield* read, { state: "deleted" });
      }),
    );
  },
);

it.effect("counts only this thread's files at a No project stop, without a Git bundle", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = scratchFolderRoot((yield* ServerConfig.ServerConfig).baseDir, path);
    const worktreePath = path.join(root, "first");
    yield* fs.makeDirectory(path.join(worktreePath, "notes"), { recursive: true });
    yield* fs.writeFileString(path.join(worktreePath, "notes", "result.txt"), "hello");
    yield* fs.writeFileString(path.join(root, "another.txt"), "other");
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [threadCreatedEvent("event:scratch", { ...thread, worktreePath })],
    });
    const environmentId = EnvironmentId.make("other-machine");
    const copy = yield* ThreadVmCopy.make({
      ...REQUEST,
      project: {
        id: thread.projectId,
        source: "empty",
        title: "No project",
        scripts: [],
        environmentId,
      },
    });
    yield* copy.write;
    const { manifest } = yield* readDisk;
    assert.equal(manifest?.projectEnvironmentId, environmentId);
    assert.equal(manifest?.repository, "");
    assert.equal(manifest?.work.state, "none");
    assert.deepStrictEqual(manifest?.work.leftOut, [
      { reason: "files", count: 1, paths: [path.join("notes", "result.txt")] },
    ]);
    assert.deepStrictEqual(
      manifest?.files.map(({ kind }) => kind),
      ["conversation"],
    );
  }).pipe(Effect.scoped, Effect.provide(makeMcpTestBaseLayer({ prefix: "thread-vm-scratch-" }))),
);

it.effect("keeps the result of a renamed project folder within its own worktree", () =>
  Effect.gen(function* () {
    const { mine, git, home, commit } = yield* makeCheckouts;
    const checkout = home + "/outer/checkout";
    yield* commit(mine, { "apps/web/index": "web" });
    yield* git(mine, "worktree", "add", "-qb", "outer", home + "/outer");
    yield* git(mine, "worktree", "add", "-qb", "feature", checkout);
    const worktreePath = checkout + "/apps/web";
    const request = { ...REQUEST, project: { ...REQUEST.project, subdirectory: "apps/web" } };
    yield* (yield* EventSink.EventSinkV2).write({
      events: [threadCreatedEvent("event:move", { ...thread, projectId: PROJECT, worktreePath })],
    });
    yield* git(checkout, "mv", "apps/web", "apps/site");
    yield* git(checkout, "commit", "-qm", "Rename web");
    const copy = yield* ThreadVmCopy.make(request);
    yield* copy.write;
    const { manifest } = yield* readDisk;
    assert.equal(manifest?.work.state, "saved");
    assert.equal(manifest?.work.branch, "feature");
    assert.isTrue(manifest?.files.some(({ kind }) => kind === "work"));
    const losses = yield* ThreadVmLosses.ThreadVmLosses.pipe(
      Effect.provide(ThreadVmLosses.layer),
      Effect.provideService(ThreadVm, request),
    );
    const warning = yield* losses.read({ threadId: THREAD });
    assert.equal(warning.work?.fingerprint, manifest?.work.fingerprint);
    const vm = yield* makeThreadVmThreads(request);
    const [first] = yield* vm.listThreads;
    assert(first);
    const result = home + "/result.git";
    const packed = yield* vm.readWork(first, home, null, result);
    assert.equal(packed.work.fingerprint, manifest?.work.fingerprint);
    assert.equal(yield* git(result, "show", "refs/t3b/result:apps/site/index"), "web");
    yield* git(mine, "worktree", "remove", checkout);
    yield* commit(home + "/outer", { unrelated: "another worktree" });
    assert.equal((yield* vm.readWork(first, null, null)).work.state, "unreadable");
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
  ),
);
