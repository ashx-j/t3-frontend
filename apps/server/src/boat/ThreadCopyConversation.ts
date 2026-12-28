import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { decodePageLine, decodeSnapshotLine, MAX_LINE_BYTES } from "./ThreadCopyFormat.ts";

/** The file holds no conversation that this version of T3 Code can show. */
export class ThreadCopyUnreadableError extends Schema.TaggedError<ThreadCopyUnreadableError>()(
  "ThreadCopyUnreadableError",
  {
    problem: Schema.Literals([
      "long-line",
      "empty",
      "another-thread",
      "unknown-format",
      "broken-chain",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `The conversation in the cloud thread's copy cannot be read (${this.problem}).`;
  }
}
const unreadable = (problem: ThreadCopyUnreadableError["problem"], cause?: unknown) =>
  new ThreadCopyUnreadableError({ problem, ...(cause === undefined ? {} : { cause }) });

const NEW_LINE = 0x0a;

/** The lines of a conversation. A VM wrote them, so none may be longer than a server can parse. */
export const conversationLines = (conversationPath: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let length = 0;
      return fs.stream(conversationPath).pipe(
        Stream.tap((chunk) => {
          let start = 0;
          for (
            let end = chunk.indexOf(NEW_LINE);
            end !== -1;
            end = chunk.indexOf(NEW_LINE, start)
          ) {
            if (length + end - start > MAX_LINE_BYTES) return Effect.fail(unreadable("long-line"));
            length = 0;
            start = end + 1;
          }
          length += chunk.length - start;
          return length > MAX_LINE_BYTES ? Effect.fail(unreadable("long-line")) : Effect.void;
        }),
        Stream.decodeText,
        Stream.splitLines,
      );
    }),
  );

/** Reads the whole conversation as a client would, and fails if one could not. */
export const checkConversation = Effect.fn("ThreadCopyConversation.check")(function* (input: {
  readonly conversationPath: string;
  readonly threadId: ThreadId;
  /** Whether the copy says that it lacks the oldest turns. */
  readonly endsEarly: boolean;
}) {
  /** What the next page must answer. Undefined before the snapshot, null after the last page. */
  let cursor: string | null | undefined;
  yield* conversationLines(input.conversationPath).pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* (line) {
        // Lets the server answer others between two long lines.
        yield* Effect.yieldNow;
        const failed = (cause: unknown) => unreadable("unknown-format", cause);
        if (cursor === undefined) {
          const item = yield* decodeSnapshotLine(line).pipe(Effect.mapError(failed));
          if (item.kind !== "snapshot") return yield* unreadable("unknown-format");
          if (item.projection.thread.id !== input.threadId) {
            return yield* unreadable("another-thread");
          }
          cursor = item.historyCursor ?? null;
          return;
        }
        const entry = yield* decodePageLine(line).pipe(Effect.mapError(failed));
        if (entry.cursor !== cursor) return yield* unreadable("broken-chain");
        cursor = entry.page.nextCursor === cursor ? null : entry.page.nextCursor;
      }),
    ),
  );
  if (cursor === undefined) return yield* unreadable("empty");
  if (cursor !== null && !input.endsEarly) return yield* unreadable("broken-chain");
});
