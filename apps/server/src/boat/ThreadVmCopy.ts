// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the file while it is written.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import { buildBoundedThreadStreamSnapshot } from "../orchestration-v2/ThreadStream.ts";
import {
  decodeThreadCopyManifest,
  encodePageLine,
  encodeSnapshotLine,
  encodeThreadCopyManifest,
  LEFT_ON_VM,
  MAX_CONVERSATION_BYTES,
  MAX_LINE_BYTES,
  THREAD_COPY_FOLDER,
  THREAD_COPY_MANIFEST,
  type ThreadCopyManifest,
} from "./ThreadCopyFormat.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";

/** A client's command waits for this long at most before the VM stops. */
const WRITE_LIMIT_MS = Duration.toMillis("20 seconds");
/** From then on no more history is added, so that a long thread still gets a copy. */
const PAGES_LIMIT_MS = Duration.toMillis("15 seconds");
const WORK_LIMIT_MS = Duration.toMillis("15 seconds");
const MARK_LIMIT = "5 seconds";
const OTHER_THREADS = "other-threads";
const UNREAD_WORK = ThreadWorkPack.unreadableWork("not-finished").work;
const NO_THREAD = { thread: null, files: [], missing: [], work: UNREAD_WORK };

/** What the stop of a VM does about the copy of its thread. Nothing here fails or holds up a stop. */
export interface ThreadVmCopy {
  readonly write: Effect.Effect<void>;
  /** Marks the copy if the thread went on since `write`, and notes a thread that is new on the VM. */
  readonly check: Effect.Effect<void>;
  /** Marks the copy, because the VM goes on. Costs nothing once it is marked. */
  readonly wentOn: Effect.Effect<void>;
}

class ThreadTooLargeError extends Schema.TaggedError<ThreadTooLargeError>()("ThreadTooLargeError", {
  bytes: Schema.Number,
}) {
  override get message(): string {
    return `The newest part of the thread has ${this.bytes} bytes, which is too much for a copy.`;
  }
}

class ThreadGoneError extends Schema.TaggedError<ThreadGoneError>()("ThreadGoneError", {}) {
  override get message(): string {
    return "The thread was deleted while its copy was written.";
  }
}

const lineOf = (json: string) => new TextEncoder().encode(`${json}\n`);

const failureOf = (error: { readonly _tag: string } | undefined) => {
  switch (error?._tag) {
    case "TimeoutError":
      return "timed-out";
    case "ThreadTooLargeError":
      return "too-large";
    default:
      return "failed";
  }
};

function outcomeOf({ status }: OrchestrationV2ThreadShell): BoatThreadCopy["outcome"] {
  switch (status) {
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
      return status;
    case "idle":
    case "rolled_back":
      return "none";
    default:
      return "unfinished";
  }
}

const needsAnswer = ({
  pendingRuntimeRequest,
  pendingBackgroundTasks,
}: OrchestrationV2ThreadShell) =>
  (pendingRuntimeRequest !== null && pendingRuntimeRequest.kind !== "auth_refresh") ||
  backgroundWorkNeedsUserAction(pendingBackgroundTasks ?? []);

/** A copy that an earlier start of this server left counts as one after which the VM went on. */
export const make = Effect.fn("ThreadVmCopy.make")(function* (request: ThreadVmRequest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { findCheckout, listThreads } = yield* makeThreadVmThreads;
  const packWork = yield* ThreadWorkPack.make;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(stateDir, THREAD_COPY_FOLDER);
  const manifestPath = path.join(folder, THREAD_COPY_MANIFEST);

  let written = yield* fs
    .readFileString(manifestPath)
    .pipe(Effect.flatMap(decodeThreadCopyManifest), Effect.option, Effect.map(Option.getOrNull));

  const writeManifest = Effect.fn("ThreadVmCopy.writeManifest")(function* (
    manifest: ThreadCopyManifest,
  ) {
    const contents = yield* encodeThreadCopyManifest(manifest);
    yield* writeFileStringAtomically({ filePath: manifestPath, contents });
    written = manifest;
  }, Effect.provideContext(context));

  /** The lines that a linked environment would read one by one. This read is no viewer. */
  const writeConversation = Effect.fn("ThreadVmCopy.writeConversation")(function* (
    threadId: ThreadId,
    name: string,
    startedAt: number,
  ) {
    const open = yield* fs.open(path.join(folder, name), { flag: "w", mode: 0o600 });
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    const add = Effect.fnUntraced(function* (data: Uint8Array) {
      yield* open.writeAll(data);
      hash.update(data);
      bytes += data.length;
    });
    const snapshot = buildBoundedThreadStreamSnapshot({
      ...(yield* threads.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })),
      compactTurnItems: true,
      dedupeBodies: true,
    });
    const first = lineOf(yield* encodeSnapshotLine(snapshot));
    if (first.length > MAX_LINE_BYTES) {
      return yield* new ThreadTooLargeError({ bytes: first.length });
    }
    yield* add(first);
    let cursor = snapshot.historyCursor ?? null;
    while (cursor !== null && (yield* Clock.currentTimeMillis) - startedAt < PAGES_LIMIT_MS) {
      const page = yield* threads.getThreadHistoryPage(threadId, cursor);
      const line = lineOf(yield* encodePageLine({ cursor, page }));
      if (line.length > MAX_LINE_BYTES || bytes + line.length > MAX_CONVERSATION_BYTES) break;
      yield* add(line);
      cursor = page.nextCursor === cursor ? null : page.nextCursor;
    }
    yield* open.sync;
    const file = { kind: "conversation", name, bytes, sha256: hash.digest("hex") };
    return { file, isWhole: cursor === null };
  }, Effect.scoped);

  const base = {
    format: 1 as const,
    t3Version: packageJson.version,
    environmentId: request.environmentId,
    project: { id: request.project.id, title: request.project.title },
    repository: request.project.repositoryUrl.replace(/^https:\/\/github\.com\//, ""),
  };

  /** `last` is the copy from before this stop, whose file stays when nothing changed. */
  const readWork = Effect.fn("ThreadVmCopy.readWork")(function* (
    thread: OrchestrationV2ThreadShell,
    last: ThreadCopyManifest | null,
  ) {
    const cwd = yield* findCheckout(thread);
    if (cwd === undefined) return ThreadWorkPack.unreadableWork("no-checkout");
    const file = last?.files.find(({ kind }) => kind === "work") ?? null;
    return yield* packWork({
      cwd,
      threadId: thread.id,
      folder,
      previous: last !== null && last.thread?.id === thread.id ? { work: last.work, file } : null,
    });
  });

  /** The file of the last copy if nothing happened in the thread since. */
  const lastConversation = Effect.fnUntraced(function* (threadId: ThreadId, sequence: number) {
    const { files, missing, t3Version, thread } = written ?? {};
    const file = files?.find(({ kind }) => kind === "conversation");
    if (!file || !missing || t3Version !== base.t3Version) return null;
    if (thread?.id !== threadId || thread.sequence !== sequence) return null;
    const size = yield* fs.stat(path.join(folder, file.name)).pipe(
      Effect.map((stat) => Number(stat.size)),
      Effect.orElseSucceed(() => null),
    );
    if (size !== file.bytes) return null;
    return { file, isWhole: !missing.includes("earlier-turns") };
  });

  /** Files that the manifest does not name fill the disk, and Boat cannot save a full one. */
  const removeOthers = Effect.gen(function* () {
    if (!(yield* fs.exists(folder))) return;
    const names = new Set([
      THREAD_COPY_MANIFEST,
      ...(written?.files.map(({ name }) => name) ?? []),
    ]);
    for (const name of yield* fs.readDirectory(folder)) {
      if (!names.has(name)) yield* fs.remove(path.join(folder, name), { recursive: true });
    }
  }).pipe(Effect.ignore({ log: true }));

  /** Returns the thread, or null when the VM has none. */
  const writeCopy = Effect.fn("ThreadVmCopy.write")(function* (startedAt: number) {
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const { id } = (yield* listThreads)[0] ?? {};
    const manifest = { ...base, isLast: true, failure: null };
    if (id === undefined) {
      const writtenAt = yield* DateTime.now;
      yield* writeManifest({ ...manifest, ...NO_THREAD, writtenAt });
      return null;
    }
    // Before every read, so an event that comes during them counts as one after the copy.
    const sequence = yield* threads.getThreadEventSequence(id);
    const [thread, ...others] = yield* listThreads;
    if (thread?.id !== id) return yield* new ThreadGoneError();
    const writtenAt = yield* DateTime.now;
    const conversation =
      (yield* lastConversation(id, sequence)) ??
      (yield* writeConversation(id, `conversation-${yield* random.uuidV4()}.ndjson`, startedAt));
    yield* writeManifest({
      ...manifest,
      writtenAt,
      thread: {
        id,
        title: thread.title,
        outcome: outcomeOf(thread),
        needsAnswer: needsAnswer(thread),
        endedAt: thread.latestRunCompletedAt ?? null,
        createdAt: thread.createdAt,
        modelSelection: thread.modelSelection,
        archivedAt: thread.archivedAt,
        settledAt: thread.settledAt,
        snoozedUntil: thread.snoozedUntil ?? null,
        snoozedAt: thread.snoozedAt ?? null,
        lastVisitedAt: thread.lastVisitedAt ?? null,
        pinnedAt: thread.pinnedAt ?? null,
        group: thread.group ?? null,
        sequence,
      },
      files: [conversation.file],
      missing: [
        ...LEFT_ON_VM,
        ...(conversation.isWhole ? [] : ["earlier-turns"]),
        ...(others.length > 0 ? [OTHER_THREADS] : []),
      ],
      // `addWork` replaces it, unless the VM ends first.
      work: UNREAD_WORK,
    });
    return thread;
  });

  /**
   * Only after the conversation is safe, because a large checkout can fill the disk or take all the
   * time. Without it the copy says that there may be work.
   */
  const addWork = Effect.fn("ThreadVmCopy.addWork")(
    function* (
      thread: OrchestrationV2ThreadShell,
      last: ThreadCopyManifest | null,
      startedAt: number,
    ) {
      const leftMs = startedAt + WRITE_LIMIT_MS - (yield* Clock.currentTimeMillis);
      const { file, work } = yield* readWork(thread, last).pipe(
        Effect.timeout(Math.min(WORK_LIMIT_MS, leftMs)),
        Effect.catch((cause) => {
          const reason = cause._tag === "TimeoutError" ? "timed-out" : "failed";
          return Effect.logWarning("Could not save the work of the cloud thread", { cause }).pipe(
            Effect.as(ThreadWorkPack.unreadableWork(reason)),
          );
        }),
      );
      if (written === null) return;
      const files = [...written.files, ...(file === null ? [] : [file])];
      yield* writeManifest({ ...written, files, work }).pipe(Effect.timeout(MARK_LIMIT));
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not add the work of the cloud thread to its copy", { cause }),
    ),
  );

  /** Without a manifest there is no copy, which is better than one that says it is the last. */
  const removeManifest = fs.remove(manifestPath, { force: true }).pipe(
    Effect.andThen(
      Effect.sync(() => {
        written = null;
      }),
    ),
    Effect.andThen(removeOthers),
    Effect.catch((cause) =>
      Effect.logError("Could not remove the copy of the thread either", { cause }),
    ),
  );
  const mark = (change: Partial<Pick<ThreadCopyManifest, "failure">> = {}) =>
    Effect.suspend(() =>
      written === null ? Effect.void : writeManifest({ ...written, ...change, isLast: false }),
    ).pipe(
      Effect.timeout(MARK_LIMIT),
      Effect.catch((cause) =>
        Effect.logError("Could not mark the copy of the thread as an older one", { cause }).pipe(
          Effect.andThen(removeManifest),
        ),
      ),
    );

  const noteFailure = Effect.fn("ThreadVmCopy.noteFailure")(function* (failure: string) {
    if (written !== null) return yield* mark({ failure });
    yield* writeManifest({
      ...base,
      writtenAt: yield* DateTime.now,
      isLast: false,
      failure,
      ...NO_THREAD,
    }).pipe(Effect.timeout(MARK_LIMIT), Effect.ignore({ log: true }));
  });

  const wentOn = Effect.suspend(() => (written?.isLast ? mark() : Effect.void));
  const check = Effect.gen(function* () {
    const manifest = written;
    if (!manifest?.isLast) return;
    const [thread, ...others] = yield* listThreads;
    if (thread?.id !== manifest.thread?.id) return yield* mark();
    if (thread === undefined || manifest.thread === null) return;
    if ((yield* threads.getThreadEventSequence(thread.id)) > manifest.thread.sequence) {
      return yield* mark();
    }
    if (others.length > 0 && !manifest.missing.includes(OTHER_THREADS)) {
      yield* writeManifest({ ...manifest, missing: [...manifest.missing, OTHER_THREADS] });
    }
  }).pipe(
    // It may have gone on.
    Effect.catch((cause) =>
      Effect.logWarning("Could not read whether the thread went on", { cause }).pipe(
        Effect.andThen(mark()),
      ),
    ),
  );
  yield* wentOn;
  // One that this version cannot read, or none.
  if (written === null) yield* removeManifest;
  yield* removeOthers;

  return {
    write: Effect.gen(function* () {
      const last = written;
      const startedAt = yield* Clock.currentTimeMillis;
      const exit = yield* writeCopy(startedAt).pipe(Effect.timeout(WRITE_LIMIT_MS), Effect.exit);
      if (Exit.isSuccess(exit)) {
        if (exit.value !== null) yield* addWork(exit.value, last, startedAt);
      } else {
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
        const failure = failureOf(Option.getOrUndefined(Cause.findErrorOption(exit.cause)));
        yield* Effect.logWarning("Could not write a copy of the cloud thread before the stop", {
          failure,
          cause: exit.cause,
        });
        yield* noteFailure(failure);
      }
    }).pipe(Effect.ensuring(removeOthers)),
    check,
    wentOn,
  } satisfies ThreadVmCopy;
});
