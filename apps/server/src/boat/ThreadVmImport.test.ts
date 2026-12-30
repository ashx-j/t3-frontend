import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Digest from "effect/crypto/Digest";

import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
} from "../../testkit/McpToolkitSupport.ts";
import { threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as ThreadVmImport from "./ThreadVmImport.ts";
import { readThreadPresence } from "./ThreadVmThreads.ts";
import { startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = makeScriptedProviderAdapter({
  ...modelSelection,
  driver: ProviderDriverKind.make("codex"),
  cwd: "/project",
  capabilities: CodexProviderCapabilities,
  turns: [],
});
const base = makeMcpTestBaseLayer({
  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
  settings: { providerInstances: { [instanceId]: { driver: adapter.driver, enabled: true } } },
});
const session = AuthSessionId.make("delivery");
const request = {
  projectId: PROJECT,
  branch: "main",
  baseRef: null,
  conversation: {
    title: "Notes",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    source: {
      environmentId: EnvironmentId.make("source"),
      threadId: ThreadId.make("original"),
      handoffId: "move",
    },
    lastPosition: 12,
    messages: [
      { role: "user" as const, text: "Remember the code word.", createdAt: "2026-01-01T00:00:00Z" },
    ],
  },
};

const layer = ThreadVmImport.layer.pipe(
  Layer.provide(
    Layer.fresh(ThreadImportService.layer).pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            let first = true;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => {
                if (!first) return threads.dispatch(command);
                first = false;
                return Effect.interrupt;
              },
            });
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(Layer.fresh(layerThreadWorktreeRestore)),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(base),
);

const forProject = (subdirectory: string | null) =>
  layer.pipe(
    Layer.provide(
      Layer.succeed(ThreadVm.ThreadVm, {
        version: 1,
        environmentId: EnvironmentId.make("cloud"),
        project: {
          id: PROJECT,
          title: "Notes",
          scripts: [],
          repositoryUrl: "https://github.com/owner/repo",
          subdirectory,
        },
      }),
    ),
  );

it.effect(
  "retries after the thread write, confirms only its continuation and preserves a recorded refusal",
  () =>
    Effect.gen(function* () {
      const { mine, git, commit } = yield* makeCheckouts;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const moves = yield* ThreadVmImport.ThreadVmImport;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const crypto = yield* Digest.Digest;
      const id = yield* ThreadImportService.importedThreadId(crypto, request.conversation.source);
      yield* fs.writeFileString(`${stateDir}/boat-move-session`, session);
      const refused = yield* Effect.flip(moves.importThread(request, AuthSessionId.make("other")));
      assert.include(refused.message, "delivery session");
      yield* git(mine, "update-ref", startRef(id), "HEAD");
      yield* commit(mine, { edited: "changed", added: "new" });
      yield* git(mine, "update-ref", uncommittedRef(id), "HEAD");
      yield* git(mine, "reset", "--hard", "HEAD^");

      const attempt = yield* moves.importThread(request, session).pipe(Effect.forkChild);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(attempt)));
      const before = yield* threads.getThreadRecords(id, ["messages"]);
      assert.equal(before.messages.length, 1);
      const checkMove = readThreadPresence(threads, id, true);
      assert.deepStrictEqual(yield* checkMove, { state: "here", continuation: null });
      assert.isNull(before.thread.branch);
      const folder = before.thread.worktreePath!;
      assert.equal(yield* git(folder, "status", "--short"), " M edited\n?? added");
      assert.equal(yield* git(mine, "status", "--short"), "");
      for (let i = 0; i < 2; i++) {
        assert.equal(yield* moves.importThread(request, session), threadMoveMessageId(id));
      }
      const after = yield* threads.getThreadRecords(id, ["messages", "turnItems"]);
      assert.deepStrictEqual(yield* checkMove, {
        state: "here",
        continuation: threadMoveMessageId(id),
      });
      assert.equal(after.thread.worktreePath, folder);
      assert.equal(after.messages.length, 2);
      assert.include(
        after.messages.find((message) => message.id === threadMoveMessageId(id))!.text,
        "cloud VM",
      );
      assert.equal(after.turnItems.filter((item) => item.type === "system_notice").length, 1);

      const other = { ...request.conversation.source, handoffId: "another" };
      const threadId = yield* ThreadImportService.importedThreadId(crypto, other);
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.upsert({
        threadId,
        commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 0,
        status: "rejected",
        error: "The model was refused.",
      });
      const existing = yield* git(mine, "rev-parse", uncommittedRef(id));
      yield* git(mine, "branch", "feature", existing);
      const retry = {
        ...request,
        branch: "feature",
        baseRef: "main",
        conversation: { ...request.conversation, source: other },
      };
      for (let i = 0; i < 2; i++) {
        assert.equal(
          (yield* Effect.flip(moves.importThread(retry, session))).message,
          "The model was refused.",
        );
      }
      const rejected = yield* threads.getThreadRecords(threadId, ["messages"]);
      assert.equal(rejected.messages.length, 1);
      assert.match(rejected.thread.branch!, /^cloud-/);
      assert.equal(yield* git(mine, "rev-parse", "feature"), existing);
    }).pipe(Effect.provide(forProject(null))),
);

it.effect("rebuilds an unfinished checkout and leaves setup pending in the project subfolder", () =>
  Effect.gen(function* () {
    const { mine, git, gitHub, write } = yield* makeCheckouts;
    const fs = yield* FileSystem.FileSystem;
    const { stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
    const moves = yield* ThreadVmImport.ThreadVmImport;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const setup = yield* ThreadWorktreeRestore;
    yield* fs.writeFileString(`${stateDir}/boat-move-session`, session);
    const id = yield* ThreadImportService.importedThreadId(
      yield* Digest.Digest,
      request.conversation.source,
    );
    const checkout = `${worktreesDir}/mine/cloud-${id.slice(-12)}`;
    const marker = `${stateDir}/boat-import-${id.slice(-32)}`;
    yield* fs.writeFileString(marker, checkout);
    yield* git(mine, "worktree", "add", "--quiet", "-b", "feature", checkout, "HEAD");
    yield* git(
      checkout,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      gitHub,
      "packages/new/lib",
    );
    yield* git(checkout, "commit", "-qm", "Include a library");
    yield* write(checkout, { partial: "unfinished" });
    yield* git(mine, "worktree", "lock", "--reason", "initializing", checkout);
    const input = { ...request, baseRef: "feature", branch: "feature" };
    const first = yield* moves.importThread(input, session).pipe(Effect.forkChild);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(first)));
    assert.equal(yield* moves.importThread(input, session), threadMoveMessageId(id));
    const { thread } = yield* threads.getThreadRecords(id, []);
    assert.equal(thread.branch, "feature");
    assert.equal(thread.worktreePath, `${checkout}/packages/new`);
    assert.isFalse(yield* fs.exists(marker));
    assert.isFalse(yield* fs.exists(`${checkout}/partial`));
    assert.equal(yield* fs.readFileString(`${checkout}/packages/new/lib/kept`), "1\n");
    assert.equal((yield* setup.pendingSetup(thread))?.worktreePath, thread.worktreePath);
  }).pipe(Effect.provide(forProject("packages/new")), (test) =>
    Effect.flatMap(HostProcess.Environment, (env) =>
      Effect.provideService(test, HostProcess.Environment, { ...env, GIT_ALLOW_PROTOCOL: "file" }),
    ),
  ),
);

it.effect("preserves an unmarked checkout and a shared one after the moved thread is deleted", () =>
  Effect.gen(function* () {
    const { mine, git, write } = yield* makeCheckouts;
    const fs = yield* FileSystem.FileSystem;
    const { stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
    const moves = yield* ThreadVmImport.ThreadVmImport;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* fs.writeFileString(`${stateDir}/boat-move-session`, session);
    const id = yield* ThreadImportService.importedThreadId(
      yield* Digest.Digest,
      request.conversation.source,
    );
    const checkout = `${worktreesDir}/mine/cloud-${id.slice(-12)}`;
    yield* git(mine, "worktree", "add", "--detach", checkout, "HEAD");
    yield* write(checkout, { note: "keep me" });
    const move = moves.importThread({ ...request, baseRef: "main" }, session);
    const attempt = yield* move.pipe(Effect.forkChild);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(attempt)));
    const { thread } = yield* threads.getThreadRecords(id, []);
    assert.notEqual(thread.worktreePath, checkout);
    assert.equal(yield* fs.readFileString(`${checkout}/note`), "keep me");

    const shared = thread.worktreePath!;
    const occurredAt = yield* DateTime.now;
    yield* (yield* EventSinkV2).write({
      events: [
        threadCreatedEvent("event:shared", { ...thread, id: ThreadId.make("other") }),
        {
          id: EventId.make("event:deleted"),
          type: "thread.deleted",
          threadId: id,
          occurredAt,
          payload: { ...thread, deletedAt: occurredAt },
        },
      ],
    });
    yield* write(shared, { note: "other thread" });
    yield* fs.writeFileString(`${stateDir}/boat-import-${id.slice(-32)}`, shared);
    yield* Effect.flip(move);
    assert.equal(yield* fs.readFileString(`${shared}/note`), "other thread");
  }).pipe(Effect.provide(forProject(null))),
);

it.effect("retries a folder move after the thread write without replacing the agent's files", () =>
  Effect.gen(function* () {
    const { mine, git, commit } = yield* makeCheckouts;
    yield* commit(mine, { ".gitattributes": "in/a text eol=crlf\n" });
    const fs = yield* FileSystem.FileSystem;
    const { stateDir, baseDir } = yield* ServerConfig.ServerConfig;
    const { projectId } = yield* (yield* ManagedProjectFolders).ensureScratchProject;
    const moves = yield* ThreadVmImport.ThreadVmImport;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const id = yield* ThreadImportService.importedThreadId(
      yield* Digest.Digest,
      request.conversation.source,
    );
    yield* fs.writeFileString(stateDir + "/boat-move-session", session);
    const repository = stateDir + "/boat-transfers/move.git";
    yield* git(mine, "clone", "--bare", "-q", mine, repository);
    const unfinished = baseDir + "/scratch/unfinished";
    yield* fs.makeDirectory(unfinished, { recursive: true });
    yield* fs.writeFileString(stateDir + "/boat-import-" + id.slice(-32), unfinished);
    yield* fs.writeFileString(repository + "/index.lock", "");
    const folder = { tryId: "move", head: yield* git(mine, "rev-parse", "HEAD") };
    const move = moves.importThread({ ...request, branch: null, projectId, folder }, session);
    const attempt = yield* move.pipe(Effect.forkChild);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(attempt)));
    const before = yield* threads.getThreadRecords(id, ["messages"]);
    const cwd = before.thread.worktreePath!;
    assert.equal(cwd, unfinished);
    assert.equal(yield* fs.readFileString(cwd + "/in/a"), "1\n");
    assert.isFalse(yield* fs.exists(cwd + "/.git"));
    yield* fs.writeFileString(cwd + "/in/a", "continued");
    yield* fs.remove(repository, { recursive: true });
    assert.equal(yield* move, threadMoveMessageId(id));
    assert.equal(yield* move, threadMoveMessageId(id));
    const after = yield* threads.getThreadRecords(id, ["messages"]);
    assert.equal(after.thread.worktreePath, cwd);
    assert.equal(after.messages.length, 2);
    assert.equal(yield* fs.readFileString(cwd + "/in/a"), "continued");
    assert.lengthOf(yield* fs.readDirectory(baseDir + "/scratch"), 1);
  }).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provideMerge(
          Layer.succeed(ThreadVm.ThreadVm, {
            version: 1,
            environmentId: EnvironmentId.make("cloud"),
            project: {
              id: ProjectId.make("scratch"),
              source: "empty",
              title: "No project",
              scripts: [],
            },
          }),
        ),
      ),
    ),
  ),
);
