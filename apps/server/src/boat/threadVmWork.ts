import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  isPullRequestWatchTask,
  type PendingBackgroundWorkTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { decodeThreadVmRecord, THREAD_VM_RECORD_FILE } from "./ThreadVmRecord.ts";

export interface ThreadVmWork {
  /**
   * `waiting` runs nothing and starts again by itself or once the user answers. A VM with nothing but
   * a scheduled task or a usage limit ahead is `idle`: only a `nextTimerAt` that is near keeps it up.
   */
  readonly state: "working" | "waiting" | "idle";
  /**
   * `question`, `queued-message`, `timer`, `usage-limit`, `workflow` and
   * `pull-request:<host>/<owner>/<repo>#<n>`.
   */
  readonly waitsFor: ReadonlyArray<string>;
  /** When the next timer is due, in epoch milliseconds. Set in every state. */
  readonly nextTimerAt: number | null;
  /** When a run, a message or a tool last changed, in epoch milliseconds. */
  readonly outputAt: number | null;
}

// Commands, so they do not hold the thread, but each one starts a run when its time comes.
const isClaudeCronJob = (task: PendingBackgroundWorkTask) =>
  task.taskId.startsWith("claude-session-cron:");

/**
 * Says what the VM does from what T3 shows on its threads. `runThreadIds` are the threads with an
 * active run. `queuedThreadIds` are those whose only open runs are queued and not held.
 */
export function threadVmWork(input: {
  readonly threads: ReadonlyArray<ProjectionStore.AgentAwarenessThread>;
  readonly runThreadIds: ReadonlySet<string>;
  readonly queuedThreadIds: ReadonlySet<string>;
  readonly preparing: boolean;
  readonly workflows: { readonly running: boolean; readonly waiting: boolean };
  readonly timers: {
    readonly scheduledTask: number | null;
    readonly usageLimit: number | null;
    readonly workflow: number | null;
  };
  readonly outputAt: number | null;
}): ThreadVmWork {
  const asking = new Set<ThreadId>();
  const blocked = new Set<string>();
  for (const thread of input.threads) {
    const request =
      thread.pendingRuntimeRequest?.kind === "auth_refresh" ? null : thread.pendingRuntimeRequest;
    const needsAction = backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);
    if (request === null && !needsAction) continue;
    asking.add(thread.id);
    // The run goes on past an async question.
    if (needsAction || request?.blocking !== false) blocked.add(thread.id);
  }

  const working =
    input.preparing ||
    input.workflows.running ||
    [...input.runThreadIds].some((id) => !blocked.has(id)) ||
    input.threads.some((thread) => {
      // A question of a native subagent shows on its parent, so nobody can tell whether the
      // subagent works. One that does writes output, and output keeps the VM awake too.
      const parent = isProviderNativeSubagentThread(thread) ? thread.lineage.parentThreadId : null;
      const maybeBlocked = blocked.has(thread.id) || (parent !== null && blocked.has(parent));
      if (thread.activityRunStatus != null && !maybeBlocked) return true;
      return (thread.pendingBackgroundTasks ?? []).some((task) => {
        if (isPullRequestWatchTask(task) || task.needsUserAction === true) return false;
        if (task.kind === "subagent") {
          const child = task.childThreadId;
          if (maybeBlocked || (child !== undefined && blocked.has(child))) return false;
        }
        return backgroundWorkHoldsCompletion([task]);
      });
    });

  const tasks = input.threads.flatMap((thread) => thread.pendingBackgroundTasks ?? []);
  const pullRequests = tasks
    .filter(isPullRequestWatchTask)
    .map((task) => task.taskId.replace("pull-request-watch:", "pull-request:"));
  const { scheduledTask, usageLimit, workflow } = input.timers;
  const hasCronJob = tasks.some(isClaudeCronJob);
  const waitsFor = [
    ...(asking.size > 0 ? ["question"] : []),
    // A free thread starts it within seconds, so one that stays is behind a usage limit or a mode.
    ...([...input.queuedThreadIds].some((id) => !blocked.has(id)) ? ["queued-message"] : []),
    ...(scheduledTask !== null || hasCronJob ? ["timer"] : []),
    ...(usageLimit !== null ? ["usage-limit"] : []),
    ...(input.workflows.waiting ? ["workflow"] : []),
    ...new Set(pullRequests),
  ];
  const isIdle = waitsFor.every(
    (wait) => wait === "usage-limit" || (wait === "timer" && !hasCronJob),
  );
  const due = [scheduledTask, usageLimit, workflow].filter((at) => at !== null);
  return {
    state: working ? "working" : isIdle ? "idle" : "waiting",
    waitsFor,
    nextTimerAt: due.length === 0 ? null : Math.min(...due),
    outputAt: input.outputAt,
  };
}

const epochMillis = (iso: string | null) => {
  const at = iso === null ? NaN : Date.parse(iso);
  return Number.isNaN(at) ? null : at;
};

export const readThreadVmWork = Effect.fn("ThreadVmWork.read")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const now = yield* DateTime.now;

  const { threads: listed } = yield* projections.getAgentAwarenessSnapshot(undefined, {
    completedAfter: DateTime.formatIso(now),
  });
  // The snapshot leaves side chats out unless it is asked for one by its id.
  const sideChatIds = yield* sql<{ readonly thread_id: ThreadId }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.lineage.sideChat') END = 1
  `.pipe(NodeSqliteClient.readOnly);
  const sideChats = yield* Effect.forEach(sideChatIds, (row) =>
    projections.getAgentAwarenessSnapshot(row.thread_id),
  );
  const usageLimit = yield* projections.getLimitRecoveryWakeAt(now);
  const setups = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  // The snapshot does not tell a queued run from a held one. SQLite needs the index's own WHERE term to pick a partial index.
  const runs = yield* sql<{ readonly thread_id: string; readonly started: number }>`
    SELECT thread_id, MAX(status <> 'queued') AS started FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_recovery_idx
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND status <> 'waiting'
      AND NOT (status = 'queued' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.queueHeld') IS 1)
    GROUP BY thread_id
  `.pipe(NodeSqliteClient.readOnly);
  const [row] = yield* sql<{
    readonly task_due_at: string | null;
    readonly workflow_due_at: string | null;
    readonly workflows_running: number;
    readonly workflows_waiting: number;
    readonly output_at: string | null;
  }>`
    SELECT
      -- T3 refuses the runs of a task whose thread is archived or deleted, and leaves the task on.
      (SELECT MIN(next_run_at) FROM scheduled_tasks AS task
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = task.thread_id
            AND (thread.archived_at IS NOT NULL OR thread.deleted_at IS NOT NULL)
        )) AS task_due_at,
      (SELECT MIN(due_at) FROM (
        SELECT deadline AS due_at FROM workflow_waits
          WHERE deadline IS NOT NULL AND signalled_at IS NULL
        UNION ALL
        -- A sleeping step's detail is the time it wakes.
        SELECT step.detail FROM workflow_steps AS step
          JOIN workflow_runs AS run ON run.run_id = step.run_id
          WHERE step.kind = 'sleep' AND step.ended_at IS NULL AND run.status = 'waiting'
      )) AS workflow_due_at,
      EXISTS (SELECT 1 FROM workflow_runs WHERE status = 'running') AS workflows_running,
      EXISTS (SELECT 1 FROM workflow_runs WHERE status IN ('waiting', 'paused'))
        AS workflows_waiting,
      -- Leaves out what happens without an agent, such as a pull request read or a visit.
      (SELECT occurred_at FROM orchestration_events
        WHERE application_event_version = 2 AND event_type IN (
          'run.created', 'run.updated', 'run-attempt.updated', 'provider-turn.updated',
          'message.updated', 'turn-item.updated', 'subagent.updated', 'plan.updated',
          'runtime-request.updated'
        )
        ORDER BY sequence DESC LIMIT 1) AS output_at
  `.pipe(NodeSqliteClient.readOnly);
  const preparing = yield* fileSystem
    .readFileString(path.join(stateDir, THREAD_VM_RECORD_FILE))
    .pipe(
      Effect.flatMap(decodeThreadVmRecord),
      Effect.map(
        ({ phase, source }) => phase === "hosting" || (phase === "cloning" && source !== "files"),
      ),
      Effect.orElseSucceed(() => false),
    );

  return threadVmWork({
    threads: [...listed, ...sideChats.flatMap(({ threads }) => threads)],
    runThreadIds: new Set(runs.flatMap((run) => (run.started === 1 ? [run.thread_id] : []))),
    queuedThreadIds: new Set(runs.flatMap((run) => (run.started === 1 ? [] : [run.thread_id]))),
    preparing: preparing || (yield* setups.isAnyRunning),
    workflows: { running: row?.workflows_running === 1, waiting: row?.workflows_waiting === 1 },
    timers: {
      scheduledTask: epochMillis(row?.task_due_at ?? null),
      usageLimit,
      workflow: epochMillis(row?.workflow_due_at ?? null),
    },
    outputAt: epochMillis(row?.output_at ?? null),
  });
});
