import {
  EnvironmentId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { encodeThreadVmRecord, THREAD_VM_RECORD_FILE } from "./ThreadVmRecord.ts";
import { readThreadVmWork, threadVmWork } from "./threadVmWork.ts";

const AT = DateTime.makeUnsafe("2026-12-26T12:00:00.000Z");

type Thread = ProjectionStore.AgentAwarenessThread;
const thread = (id: string, fields: Partial<Thread> = {}): Thread => ({
  id: ThreadId.make(id),
  projectId: ProjectId.make("project"),
  title: id,
  creationSource: "web",
  archivedAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pendingGuestMessageCount: 0,
  activeRunId: null,
  latestRunId: null,
  latestRunCompletedAt: null,
  hasActionableProposedPlan: false,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make(id),
  },
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "haiku" },
  settledOverride: null,
  updatedAt: AT,
  status: "completed",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...fields,
});
const childOf = (parent: string): Thread["lineage"] => ({
  parentThreadId: ThreadId.make(parent),
  relationshipToParent: "subagent",
  rootThreadId: ThreadId.make(parent),
});

const question = (
  fields: Partial<NonNullable<Thread["pendingRuntimeRequest"]>> = {},
): Thread["pendingRuntimeRequest"] => ({
  id: RuntimeRequestId.make("request"),
  kind: "user_input",
  createdAt: AT,
  ...fields,
});
const pullRequest = {
  taskId: "pull-request-watch:github.com/acme/web#7",
  kind: "monitor",
  awaited: true,
} as const;

type Input = Parameters<typeof threadVmWork>[0];
const NOTHING: Input = {
  threads: [],
  runThreadIds: new Set(),
  queuedThreadIds: new Set(),
  preparing: false,
  workflows: { running: false, waiting: false },
  timers: { scheduledTask: null, usageLimit: null, workflow: null },
  outputAt: null,
};

describe("threadVmWork", () => {
  it.each<[string, Partial<Input>, string, ReadonlyArray<string>]>([
    ["nothing pending", { threads: [thread("a")] }, "idle", []],
    ["a clone of the project", { preparing: true }, "working", []],
    ["a run", { runThreadIds: new Set(["a"]) }, "working", []],
    [
      "a run and a message queued behind it, blocked on a question",
      {
        threads: [thread("a", { activityRunStatus: "running", pendingRuntimeRequest: question() })],
        runThreadIds: new Set(["a"]),
      },
      "waiting",
      ["question"],
    ],
    [
      "a message behind a usage limit",
      { queuedThreadIds: new Set(["a"]) },
      "waiting",
      ["queued-message"],
    ],
    [
      "a run that goes on past its question",
      {
        threads: [
          thread("a", {
            activityRunStatus: "running",
            pendingRuntimeRequest: question({ blocking: false }),
          }),
        ],
        runThreadIds: new Set(["a"]),
      },
      "working",
      ["question"],
    ],
    [
      "a sign-in that refreshes by itself",
      {
        threads: [
          thread("a", {
            activityRunStatus: "running",
            pendingRuntimeRequest: question({ kind: "auth_refresh" }),
          }),
        ],
      },
      "working",
      [],
    ],
    [
      "a question in one thread and a run in another",
      {
        threads: [thread("a", { pendingRuntimeRequest: question() })],
        runThreadIds: new Set(["b"]),
      },
      "working",
      ["question"],
    ],
    [
      "a delegated child that waits for an approval",
      {
        threads: [
          thread("a", {
            pendingBackgroundTasks: [
              { taskId: "task", kind: "subagent", childThreadId: ThreadId.make("b") },
            ],
          }),
          thread("b", {
            lineage: childOf("a"),
            pendingRuntimeRequest: question({ kind: "command" }),
          }),
        ],
        runThreadIds: new Set(["b"]),
      },
      "waiting",
      ["question"],
    ],
    [
      "a native subagent whose approval shows on its parent",
      {
        threads: [
          thread("a", {
            pendingRuntimeRequest: question({ kind: "command" }),
            pendingBackgroundTasks: [
              { taskId: "task", kind: "subagent", childThreadId: ThreadId.make("b") },
            ],
          }),
          thread("b", {
            lineage: childOf("a"),
            creationSource: "provider",
            activityRunStatus: "running",
          }),
        ],
      },
      "waiting",
      ["question"],
    ],
    [
      "a native subagent after its parent's run",
      {
        threads: [thread("a", { pendingBackgroundTasks: [{ taskId: "task", kind: "subagent" }] })],
      },
      "working",
      [],
    ],
    [
      "an awaited command",
      {
        threads: [
          thread("a", {
            pendingBackgroundTasks: [{ taskId: "build", kind: "command", awaited: true }],
          }),
        ],
      },
      "working",
      [],
    ],
    [
      "an awaited command that needs the user",
      {
        threads: [
          thread("a", {
            pendingBackgroundTasks: [
              { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
            ],
          }),
        ],
      },
      "waiting",
      ["question"],
    ],
    [
      "a dev server left running",
      { threads: [thread("a", { pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }] })] },
      "idle",
      [],
    ],
    [
      "a watched pull request whose checks run",
      { threads: [thread("a", { pendingBackgroundTasks: [pullRequest] })] },
      "waiting",
      ["pull-request:github.com/acme/web#7"],
    ],
    [
      "a job in Claude's own timer list",
      {
        threads: [
          thread("a", {
            pendingBackgroundTasks: [{ taskId: "claude-session-cron:1", kind: "command" }],
          }),
        ],
      },
      "waiting",
      ["timer"],
    ],
    [
      "a scheduled task and a usage limit",
      { timers: { scheduledTask: 1, usageLimit: 1, workflow: null } },
      "idle",
      ["timer", "usage-limit"],
    ],
    ["a workflow step", { workflows: { running: true, waiting: false } }, "working", []],
  ])("%s", (_name, input, state, waitsFor) => {
    const work = threadVmWork({ ...NOTHING, ...input });
    assert.deepEqual([work.state, work.waitsFor], [state, waitsFor]);
  });
});

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  WorktreeSetupTracker.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "thread-vm-work-" }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("counts cloning as work until the VM switches to waiting for files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const checkout = { repositoryUrl: "https://github.com/me/app", subdirectory: null };
    for (const project of [
      { source: "github", checkout },
      { source: "files", checkout },
      { source: "files" },
    ] as const) {
      yield* fs.writeFileString(
        path.join(stateDir, THREAD_VM_RECORD_FILE),
        yield* encodeThreadVmRecord({
          version: 1,
          environmentId: EnvironmentId.make("vm"),
          projectId: ProjectId.make("app"),
          phase: "cloning",
          reason: null,
          workspacePath: null,
          hosted: true,
          updatedAt: DateTime.formatIso(AT),
          ...project,
        }),
      );
      assert.equal(
        (yield* readThreadVmWork()).state,
        project.source === "github" ? "working" : "idle",
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads runs, timers, side chats, setups and output", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(DateTime.toEpochMillis(AT));
    const at = DateTime.formatIso(AT);
    const insertRun = (id: string, ordinal: number, status: string, payload = "{}") => sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${id}, 'thread-1', ${ordinal}, 'codex', ${status}, ${at}, ${payload})
    `;
    const insertEvent = (type: string, occurredAt: string) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
        payload_json, metadata_json, application_event_version
      ) VALUES (${type}, 'thread', 'thread-1', ${occurredAt.length + type.length}, ${type},
        ${occurredAt}, 'server', '{}', '{}', 2)
    `;

    yield* insertRun("done", 1, "completed");
    yield* insertRun("held", 2, "queued", '{"queueHeld":true}');
    yield* insertEvent("run.updated", "2026-12-26T11:00:00.000Z");
    yield* insertEvent("thread.pull-request-synced", "2026-12-26T11:59:00.000Z");
    assert.deepEqual(yield* readThreadVmWork(), {
      state: "idle",
      waitsFor: [],
      nextTimerAt: null,
      outputAt: Date.parse("2026-12-26T11:00:00.000Z"),
    });

    yield* sql`INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
      model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
      created_at, updated_at, next_run_at, last_run_status, run_count
    ) VALUES ('task', 'task', 'task', 1, '{}', 'project', '{}', '{}', 'full-access', 'default',
      'user', 'web', ${at}, ${at}, '2026-12-27T08:00:00.000Z', 'never', 0)`;
    yield* sql`INSERT INTO workflow_runs (
      run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at
    ) VALUES ('workflow', 'w', 1, 'w', 'w', 'w', 'waiting', ${at}, ${at})`;
    yield* sql`INSERT INTO workflow_steps (run_id, name, kind, status, detail, started_at)
      VALUES ('workflow', 'nap', 'sleep', 'running', '2026-12-26T18:00:00.000Z', ${at})`;
    const waiting = yield* readThreadVmWork();
    assert.equal(waiting.state, "waiting");
    assert.deepEqual(waiting.waitsFor, ["timer", "workflow"]);
    assert.equal(waiting.nextTimerAt, Date.parse("2026-12-26T18:00:00.000Z"));

    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const archived = ThreadId.make("archived");
    yield* projections.apply(
      threadCreatedEvent("archived", makeThread(archived, AT, { archivedAt: AT })),
    );
    yield* sql`UPDATE scheduled_tasks SET thread_id = ${archived}, next_run_at = ${at}`;
    const refused = yield* readThreadVmWork();
    assert.deepEqual(
      [refused.waitsFor, refused.nextTimerAt],
      [["workflow"], Date.parse("2026-12-26T18:00:00.000Z")],
    );
    yield* sql`UPDATE scheduled_tasks SET thread_id = NULL`;

    yield* insertRun("queued", 3, "queued");
    const queued = yield* readThreadVmWork();
    assert.deepEqual(
      [queued.state, queued.waitsFor],
      ["waiting", ["queued-message", "timer", "workflow"]],
    );

    const sideChat = ThreadId.make("side-chat");
    const parent = ThreadId.make("thread-1");
    const setBackgroundTasks = (
      id: string,
      pendingBackgroundTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
    ) =>
      projections.apply(
        providerThreadUpdatedEvent(
          id,
          makeProviderThread(sideChat, ProviderThreadId.make("provider-thread"), AT, {
            pendingBackgroundTasks,
          }),
        ),
      );
    yield* projections.apply(
      threadCreatedEvent(
        "side-chat",
        makeThread(sideChat, AT, {
          lineage: {
            parentThreadId: parent,
            relationshipToParent: "fork",
            rootThreadId: parent,
            sideChat: true,
          },
        }),
      ),
    );
    yield* projections.apply(
      runEvent("side-chat-run", "run.created", makeRun(sideChat, RunId.make("side-chat-run"), AT)),
    );
    yield* setBackgroundTasks("build", [{ taskId: "build", kind: "command", awaited: true }]);
    assert.equal((yield* readThreadVmWork()).state, "working");
    yield* setBackgroundTasks("built", []);
    assert.equal((yield* readThreadVmWork()).state, "waiting");

    const setups = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    yield* setups.begin({
      threadId: parent,
      branch: null,
      baseRef: null,
      stages: ["setup-script"],
      fiber: null,
    });
    assert.equal((yield* readThreadVmWork()).state, "working");
    yield* setups.finish(parent, "done");
    assert.equal((yield* readThreadVmWork()).state, "waiting");

    yield* insertRun("running", 4, "running");
    assert.equal((yield* readThreadVmWork()).state, "working");
  }).pipe(Effect.provide(layerTest)),
);
