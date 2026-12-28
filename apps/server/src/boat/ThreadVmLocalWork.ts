import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadVm from "./ThreadVm.ts";

/** The bundle's only ref. */
export const BUNDLE_REF = "refs/t3code/boat/head";

/** Where a thread with local work starts on the VM. */
export const LocalWorkStart = Schema.Struct({
  commit: Schema.String,
  /** The commits on GitHub that the bundle builds on, or `commit` itself. */
  parents: Schema.Array(Schema.String),
  hasBundle: Schema.Boolean,
  /** Whether the bundle ends in a commit on `commit` that holds the uncommitted changes. */
  hasUncommitted: Schema.Boolean,
});
export type LocalWorkStart = typeof LocalWorkStart.Type;

/** Keeps a thread's uncommitted changes on its VM, also for a setup that starts again. */
export const uncommittedRef = (threadId: ThreadId) =>
  `refs/t3code/boat/uncommitted/${Buffer.from(threadId).toString("hex")}`;

/** Where the thread started, if GitHub lacked something of that. All below it is the user's own. */
export const startRef = (threadId: ThreadId) =>
  `refs/t3code/boat/start/${Buffer.from(threadId).toString("hex")}`;

const LOCK_RETRY = { schedule: Schedule.spaced("200 millis"), times: 10 };

/** Puts a thread's uncommitted changes into its new worktree. Does nothing on any other server. */
export class ThreadVmLocalWork extends Context.Reference<{
  readonly restore: (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
  }) => Effect.Effect<void, GitCommandError>;
}>("t3/boat/ThreadVmLocalWork", {
  defaultValue: () => ({ restore: () => Effect.void }),
}) {}

export const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  return ThreadVmLocalWork.of({
    restore: Effect.fn("ThreadVmLocalWork.restore")(function* ({ threadId, worktreePath }) {
      const run = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
        git.execute({
          operation: "ThreadVmLocalWork.restore",
          cwd: worktreePath,
          args,
          allowNonZeroExit,
          timeoutMs: 5 * 60_000,
          // GitHub can lack the contents of a changed file, which would fail the checkout.
          env: { GIT_LFS_SKIP_SMUDGE: "1" },
        });
      const ref = uncommittedRef(threadId);
      const { exitCode } = yield* run(["rev-parse", "--verify", "--quiet", ref], true);
      if (exitCode !== 0) return;
      // T3 Code can still save this worktree's index in the background.
      yield* run(["read-tree", "-m", "-u", `${ref}^`, ref]).pipe(Effect.retry(LOCK_RETRY));
      yield* run(["reset", "--quiet"]).pipe(Effect.retry(LOCK_RETRY));
    }),
  });
});

export const layer = Layer.effect(
  ThreadVmLocalWork,
  Effect.gen(function* () {
    if ((yield* ThreadVm.ThreadVm) === undefined) return { restore: () => Effect.void };
    return yield* make;
  }),
);
