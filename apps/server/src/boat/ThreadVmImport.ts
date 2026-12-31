import {
  CommandId,
  EventId,
  TurnItemId,
  type AuthSessionId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BOAT_MOVE_NOTICE,
  BOAT_MOVE_PREFIX,
  BoatImportThreadError,
  type BoatImportThreadInput,
} from "@t3tools/contracts/boat/threadMove";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { plainFolderAttributes } from "@t3tools/shared/boat/transferScripts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { TRANSFERS_FOLDER } from "./transfer.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as ThreadVmLocalWork from "./ThreadVmLocalWork.ts";
import { readThreadPresence } from "./ThreadVmThreads.ts";

export const DELIVERY_SESSION_FILE = "boat-move-session";
const refused = (message: string) => new BoatImportThreadError({ message });
const failed = ({ message }: { readonly message: string }) => refused(message);

export class ThreadVmImport extends Context.Service<
  ThreadVmImport,
  {
    readonly importThread: (
      input: BoatImportThreadInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<MessageId | null, BoatImportThreadError>;
  }
>()("t3/boat/ThreadVmImport") {}

const make = Effect.gen(function* () {
  const request = yield* ThreadVm.ThreadVm;
  const { stateDir, worktreesDir, baseDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const imports = yield* ThreadImportService.ThreadImportService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const git = yield* GitWorkflowService;
  const setup = yield* ThreadWorktreeRestore;
  const { restore } = yield* ThreadVmLocalWork.make;
  const { execute, read, find, readWorktrees } = yield* CheckoutWork.make;

  const workspace = Effect.fn("ThreadVmImport.workspace")(
    function* (
      { projectId, conversation, baseRef, branch, folder }: BoatImportThreadInput,
      threadId: ThreadId,
    ) {
      const marker = path.join(stateDir, `boat-import-${threadId.slice(-32)}`);
      const unfinished = yield* fs.readFileString(marker).pipe(Effect.orElseSucceed(() => null));
      const clearMarker = fs.remove(marker, { force: true }).pipe(Effect.ignore({ log: true }));
      if (request?.project.source === "empty") {
        const resume =
          folder &&
          unfinished &&
          path.dirname(unfinished) === ManagedProjectFolders.scratchFolderRoot(baseDir, path) &&
          (yield* fs.exists(unfinished)) &&
          (yield* fs.lstat(unfinished)).type === "Directory" &&
          (yield* readThreadPresence(threads, threadId)).state === "missing";
        const worktreePath = resume
          ? unfinished
          : yield* folders.folderForThread({ projectId, threadId, text: conversation.title }).pipe(
              Effect.flatMap(Effect.fromOption),
              Effect.mapError(() => refused("Could not create the No project folder.")),
            );
        const undo = fs
          .remove(worktreePath, { recursive: true })
          .pipe(Effect.ignore, Effect.andThen(clearMarker));
        if (folder) {
          const repository = path.join(stateDir, TRANSFERS_FOLDER, `${folder.tryId}.git`);
          const args = [`--git-dir=${repository}`, `--work-tree=${worktreePath}`];
          // Only this import writes the transfer's index. A VM stop can interrupt read-tree.
          if (resume) yield* fs.remove(path.join(repository, "index.lock"), { force: true });
          yield* writeFileStringAtomically({ filePath: marker, contents: worktreePath }).pipe(
            Effect.provide(context),
            Effect.andThen(
              writeFileStringAtomically({
                filePath: path.join(repository, "info", "attributes"),
                contents: plainFolderAttributes,
              }).pipe(Effect.provide(context)),
            ),
            Effect.andThen(execute(worktreePath, [...args, "read-tree", folder.head])),
            Effect.andThen(
              execute(worktreePath, [...args, "checkout-index", "--all", "--force"], {
                env: { GIT_LFS_SKIP_SMUDGE: "1" },
                timeoutMs: 60 * 60_000,
              }),
            ),
            Effect.onError(() => undo),
          );
        }
        return { worktreePath, branch: null, undo, commit: clearMarker };
      }
      const project = yield* projects.getById(projectId).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => refused("The cloud project was not found.")),
      );
      const cwd = project.workspaceRoot;
      const start = ThreadVmLocalWork.startRef(threadId);
      const tip = (yield* read(cwd, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${baseRef ?? start}^{commit}`,
      ])).trim();
      if (baseRef !== null) yield* execute(cwd, ["update-ref", start, tip]);

      const checkoutName = `cloud-${threadId.slice(-12)}`;
      const preferred = path.join(worktreesDir, path.basename(cwd), checkoutName);
      const registered = new Set((yield* readWorktrees(cwd)).map(({ folder }) => folder));
      let checkout = preferred;
      for (let n = 2; registered.has(checkout) || (yield* fs.exists(checkout)); n++) {
        // A deleted thread can leave a shared checkout, even if a crash left its marker too.
        if (
          checkout === unfinished &&
          registered.has(checkout) &&
          (yield* readThreadPresence(threads, threadId)).state === "missing"
        ) {
          yield* execute(cwd, ["worktree", "remove", "--force", "--force", checkout]);
          break;
        }
        checkout = `${preferred}-${n}`;
      }
      const taken = (name: string) =>
        readWorktrees(cwd).pipe(Effect.map((trees) => trees.some((tree) => tree.branch === name)));
      let name = branch;
      let undoBranch = Effect.void;
      if (name !== null && (yield* taken(name))) name = null;
      if (name !== null) {
        yield* execute(cwd, ["check-ref-format", "--branch", name]);
        let previous = yield* find(cwd, [
          "show-ref",
          "--hash",
          "--verify",
          "--",
          `refs/heads/${name}`,
        ]);
        if (
          previous !== null &&
          previous !== tip &&
          (yield* execute(cwd, ["merge-base", "--is-ancestor", previous, tip], {
            allowNonZeroExit: true,
          })).exitCode !== 0
        ) {
          name = checkoutName;
          previous = yield* find(cwd, [
            "show-ref",
            "--hash",
            "--verify",
            "--",
            `refs/heads/${name}`,
          ]);
          if (previous !== null && previous !== tip)
            return yield* refused("The cloud branch is already in use.");
        }
        if (previous !== tip) {
          const ref = `refs/heads/${name}`;
          yield* execute(cwd, ["update-ref", ref, tip, previous ?? ""]);
          const rollback = previous === null ? ["-d", ref, tip] : [ref, previous, tip];
          undoBranch = execute(cwd, ["update-ref", ...rollback]).pipe(
            Effect.when(Effect.map(taken(name), (inUse) => !inUse)),
            Effect.ignore,
          );
        }
      }
      const undo = execute(cwd, ["worktree", "remove", "--force", checkout]).pipe(
        Effect.andThen(clearMarker),
        Effect.ignore,
        Effect.andThen(undoBranch),
      );
      const add = execute(
        cwd,
        [
          "worktree",
          "add",
          "--quiet",
          ...(name === null ? ["--detach"] : []),
          checkout,
          name ?? tip,
        ],
        { env: { GIT_LFS_SKIP_SMUDGE: "1" } },
      );
      yield* writeFileStringAtomically({ filePath: marker, contents: checkout }).pipe(
        Effect.provide(context),
        Effect.andThen(add),
        Effect.onError(() => Effect.andThen(clearMarker, undoBranch)),
      );
      return yield* Effect.gen(function* () {
        const head = (yield* read(checkout, ["rev-parse", "HEAD"])).trim();
        if (head !== tip)
          return yield* refused("The branch changed while the checkout was being prepared.");
        yield* git.updateWorktreeSubmodules({ cwd, worktreePath: checkout });
        const worktreePath = yield* restore({
          threadId,
          worktreePath: checkout,
          project,
          isMove: true,
        });
        const actual = yield* find(checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
        yield* setup.markSetupPending(worktreePath);
        return { worktreePath, branch: actual, undo, commit: clearMarker };
      }).pipe(Effect.onError(() => undo));
    },
    Effect.mapError(failed),
    Effect.uninterruptible,
  );

  const importThread = Effect.fn("ThreadVmImport.importThread")(function* (
    input: BoatImportThreadInput,
    sessionId: AuthSessionId,
  ) {
    if (
      !request ||
      request.project.id !== input.projectId ||
      (yield* fs
        .readFileString(path.join(stateDir, DELIVERY_SESSION_FILE))
        .pipe(Effect.orElseSucceed(() => ""))) !== sessionId
    ) {
      return yield* refused("Only the starter's delivery session can move a thread to this VM.");
    }
    const { conversation, projectId } = input;
    const prompt = conversation.continuationPrompt ?? "Continue where it left off.";
    const { threadId } = yield* imports
      .importThread({
        ...conversation,
        projectId,
        linkOrigin: undefined,
        continuationPrompt: BOAT_MOVE_PREFIX + prompt,
        workspace: (id) => workspace(input, id),
      })
      .pipe(Effect.mapError(failed));

    // The move divider hides the continuation text, so the thread needs its own visible notice.
    const messageId = threadMoveMessageId(threadId);
    const turnItemId = TurnItemId.make(`boat:move:${threadId}`);
    const { messages, turnItems } = yield* threads
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageIds: [messageId],
        turnItemId,
      })
      .pipe(Effect.mapError(failed));
    if (turnItems.length === 0) {
      const at = yield* DateTime.now;
      yield* sink
        .write({
          events: [
            {
              id: EventId.make(turnItemId),
              threadId,
              type: "turn-item.updated",
              occurredAt: at,
              payload: {
                id: turnItemId,
                threadId,
                type: "system_notice",
                message: BOAT_MOVE_NOTICE,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: null,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              },
            },
          ],
        })
        .pipe(Effect.mapError(failed));
    }
    if (messages.some((message) => message.id === messageId)) return messageId;
    const receipt = yield* receipts
      .getByCommandId(CommandId.make(`command:thread-import:${threadId}:continue`))
      .pipe(Effect.mapError(failed));
    if (Option.isSome(receipt) && receipt.value.status === "rejected") {
      return yield* refused(receipt.value.error || "T3 Code refused to continue the moved thread.");
    }
    return null;
  });
  return ThreadVmImport.of({ importThread });
});

export const layer = Layer.effect(ThreadVmImport, make);
