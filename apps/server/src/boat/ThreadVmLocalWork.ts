import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { Project } from "@t3tools/contracts/project";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { TransferIdPattern } from "./transfer.ts";
import * as ThreadVm from "./ThreadVm.ts";

/** A bundle carries one ref. An unborn project needs its synthetic first commit in the pack. */
export const BUNDLE_REF = "refs/t3code/boat/head";
export const UNBORN_BUNDLE_REF = "refs/t3code/boat/unborn";

/** Where a thread with local work starts on the VM. */
export const LocalWorkStart = Schema.Struct({
  commit: Schema.String,
  /** The commits on GitHub that the bundle builds on, or `commit` itself. */
  parents: Schema.Array(Schema.String),
  hasBundle: Schema.Boolean,
  transfer: Schema.optionalKey(
    Schema.Struct({
      tryId: Schema.String.check(Schema.isPattern(TransferIdPattern)),
      head: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    }),
  ),
  /** Whether the bundle ends in a commit on `commit` that holds the uncommitted changes. */
  hasUncommitted: Schema.Boolean,
});
export type LocalWorkStart = typeof LocalWorkStart.Type;

/** Keeps a thread's uncommitted changes on its VM, also for a setup that starts again. */
export const uncommittedRef = (threadId: ThreadId) =>
  `refs/t3code/boat/uncommitted/${Buffer.from(threadId).toString("hex")}`;

export const START_REFS = "refs/t3code/boat/start";

/** Where the thread started, if GitHub lacked something of that. All below it is the user's own. */
export const startRef = (threadId: ThreadId) =>
  `${START_REFS}/${Buffer.from(threadId).toString("hex")}`;

const LOCK_RETRY = { schedule: Schedule.spaced("200 millis"), times: 10 };

const unchanged = ({ worktreePath }: { readonly worktreePath: string }) =>
  Effect.succeed(worktreePath);

/** Restores uncommitted changes before selecting the project folder in the new worktree. */
export class ThreadVmLocalWork extends Context.Reference<{
  readonly restore: (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    readonly project: Pick<Project, "id" | "workspaceRoot"> | null;
    readonly isMove?: boolean;
  }) => Effect.Effect<string, GitCommandError>;
}>("t3/boat/ThreadVmLocalWork", {
  defaultValue: () => ({ restore: unchanged }),
}) {}

export const make = Effect.gen(function* () {
  const vmProject = (yield* ThreadVm.ThreadVm)?.project;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return ThreadVmLocalWork.of({
    restore: Effect.fn("ThreadVmLocalWork.restore")(function* ({
      threadId,
      worktreePath,
      project,
      isMove,
    }) {
      const run = (args: ReadonlyArray<string>, allowNonZeroExit = false, cwd = worktreePath) =>
        git.execute({
          operation: "ThreadVmLocalWork.restore",
          cwd,
          args,
          allowNonZeroExit,
          timeoutMs: 5 * 60_000,
          // GitHub can lack the contents of a changed file, which would fail the checkout.
          env: { GIT_LFS_SKIP_SMUDGE: "1" },
        });
      const ref = uncommittedRef(threadId);
      const { exitCode } = yield* run(["rev-parse", "--verify", "--quiet", ref], true);
      if (exitCode === 0) {
        // T3 Code can still save this worktree's index in the background.
        yield* run(["read-tree", "-m", "-u", `${ref}^`, ref]).pipe(Effect.retry(LOCK_RETRY));
        yield* run(["reset", "--quiet"]).pipe(Effect.retry(LOCK_RETRY));
      }
      if (!project || vmProject?.id !== project.id || vmProject.source === "empty")
        return worktreePath;
      if (!isMove && vmProject.source !== "files") return worktreePath;
      const prefix =
        vmProject.subdirectory ??
        (yield* run(["rev-parse", "--show-prefix"], false, project.workspaceRoot)).stdout.replace(
          /\r?\n$/,
          "",
        );
      if (!prefix) return worktreePath;
      const folder = path.resolve(worktreePath, prefix);
      const real = (dir: string) => fs.realPath(dir).pipe(Effect.orElseSucceed(() => null));
      const root = yield* real(worktreePath);
      if (!root || (yield* real(folder)) !== path.resolve(root, prefix)) {
        return yield* new GitCommandError({
          operation: "ThreadVmLocalWork.restore",
          command: "git worktree add",
          cwd: worktreePath,
          detail: "The project folder is missing from this checkout.",
        });
      }
      return folder;
    }),
  });
});

export const layer = Layer.effect(
  ThreadVmLocalWork,
  Effect.gen(function* () {
    if ((yield* ThreadVm.ThreadVm) === undefined) return { restore: unchanged };
    return yield* make;
  }),
);
