import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import type { BoatThreadPresence } from "@t3tools/contracts/boat/threadDelete";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";

const isThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);

export const readThreadPresence = Effect.fn("ThreadVmThreads.readThreadPresence")(function* (
  {
    getThreadRecords,
  }: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  checkMove = false,
) {
  const messageId = checkMove ? threadMoveMessageId(threadId) : undefined;
  return yield* getThreadRecords(
    threadId,
    messageId ? ["messages"] : [],
    messageId ? { messageIds: [messageId] } : undefined,
  ).pipe(
    Effect.map(({ thread, messages }): BoatThreadPresence => ({
      state: thread.deletedAt === null ? "here" : "deleted",
      ...(messageId && {
        continuation: messages?.find((message) => message.id === messageId)?.id ?? null,
      }),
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
export const makeThreadVmThreads = Effect.fn("ThreadVmThreads.make")(function* (
  request: ThreadVmRequest,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const { find, readWorktrees } = yield* CheckoutWork.make;
  const root = scratchFolderRoot((yield* ServerConfig.ServerConfig).baseDir, path);
  const pack = yield* ThreadWorkPack.make;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;

  const workFolder = Effect.fnUntraced(function* ({
    projectId,
    worktreePath,
  }: OrchestrationV2ThreadShell) {
    if (worktreePath && (yield* fs.exists(worktreePath))) return worktreePath;
    const project = Option.getOrUndefined(yield* projects.getById(projectId));
    if (!project || !worktreePath) return project?.workspaceRoot ?? null;

    // A rename can remove the project's subfolder. Never climb out of its registered worktree.
    if (request.project.id !== projectId || request.project.source === "empty") return null;
    const prefix =
      request.project.subdirectory ??
      (yield* find(project.workspaceRoot, ["rev-parse", "--show-prefix"]));
    if (!prefix) return null;
    const [, ...linked] = yield* readWorktrees(project.workspaceRoot);
    const checkout = linked.find(({ folder }) => path.resolve(folder, prefix) === worktreePath);
    if (!checkout || checkout.isGone || !(yield* fs.exists(path.join(checkout.folder, ".git"))))
      return null;
    let cwd = path.dirname(worktreePath);
    while (cwd !== checkout.folder && !(yield* fs.exists(cwd))) cwd = path.dirname(cwd);
    return (yield* fs.realPath(cwd)) === cwd ? cwd : null;
  });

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
    readWork: Effect.fn("ThreadVmThreads.readWork")(function* (
      thread: OrchestrationV2ThreadShell,
      folder: string | null,
      previous: ThreadWorkPack.PackedWork | null,
      result?: string,
      mode?: "branch" | "folder",
    ) {
      const { id, projectId, worktreePath } = thread;
      const plain = request.project.source === "empty" && projectId === request.project.id;
      if (plain && (worktreePath === null || path.dirname(path.resolve(worktreePath)) !== root)) {
        return ThreadWorkPack.unreadableWork("no-scratch-folder");
      }
      const cwd = plain ? worktreePath : yield* workFolder(thread);
      if (cwd === null) return ThreadWorkPack.unreadableWork("no-checkout");
      return yield* pack({
        cwd,
        plain:
          plain ||
          mode === "folder" ||
          (request.project.source === "files" &&
            (yield* find(cwd, ["config", "--local", "--bool", "t3boat.plain"])) === "true"),
        threadId: id,
        folder,
        fileProject: request.project.source === "files",
        allowFileFallback:
          request.project.source === "github" && !!request.project.allowFileFallback,
        previous,
        ...(result && { result }),
      });
    }),
  };
});
