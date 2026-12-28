import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadPresence } from "@t3tools/contracts/boat/threadDelete";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";

const isThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);

export const readThreadPresence = Effect.fn("ThreadVmThreads.readThreadPresence")(function* (
  {
    getThreadRecords,
  }: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
) {
  return yield* getThreadRecords(threadId, []).pipe(
    Effect.map(({ thread }): BoatThreadPresence => ({
      state: thread.deletedAt === null ? "here" : "deleted",
    })),
    Effect.catchTags({
      OrchestratorProjectionError: (error) =>
        isThreadNotFound(error.cause)
          ? Effect.succeed<BoatThreadPresence>({ state: "missing" })
          : Effect.fail(error),
    }),
  );
});

/** What a cloud VM knows of its threads. */
export const makeThreadVmThreads = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  return {
    /**
     * The first is the thread the VM was made for, unless somebody deleted that one here. A user can
     * start others, which come later.
     */
    listThreads: Effect.gen(function* () {
      const [active, archive] = yield* Effect.all([
        threads.getShellSnapshot({ location: "active" }),
        threads.getShellSnapshot({ location: "archive" }),
      ]);
      return [...active.threads, ...archive.archivedThreads]
        .filter(({ deletedAt, lineage }) => deletedAt === null && isListedThreadLineage(lineage))
        .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds);
    }),
    findCheckout: Effect.fn("ThreadVmThreads.findCheckout")(function* ({
      projectId,
      worktreePath,
    }: OrchestrationV2ThreadShell) {
      if (worktreePath !== null) return worktreePath;
      return Option.getOrUndefined(yield* projects.getById(projectId))?.workspaceRoot;
    }),
  };
});
