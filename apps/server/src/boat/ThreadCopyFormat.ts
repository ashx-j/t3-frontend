// The files in which a VM leaves a copy of its thread on its disk. A home server of another version
// reads them, also years later, so a field may be added and none may change its meaning. The thread
// itself is in the format that linked environments read from each other.
import {
  EnvironmentId,
  ForwardCompatibleOptional,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** In the server's state folder, so `~/.t3/userdata/boat-thread-copy` on a VM. */
export const THREAD_COPY_FOLDER = "boat-thread-copy";
export const THREAD_COPY_MANIFEST = "manifest.json";
/** For the path of a file in a snapshot, which starts at the home folder. */
export const THREAD_COPY_FOLDER_ON_VM = `.t3/userdata/${THREAD_COPY_FOLDER}`;

export const MAX_MANIFEST_BYTES = 64 * 1024;
/** Whole threads are 1 MB at the median. Beyond this a copy lacks its oldest turns. */
export const MAX_CONVERSATION_BYTES = 64 * 1024 * 1024;
/** A server parses a line in one go and does nothing else meanwhile. 8 MB take about a second. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

const OptionalTime = ForwardCompatibleOptional(Schema.NullOr(Schema.DateTimeUtcFromString));

export const ThreadCopyFile = Schema.Struct({
  /** `conversation`, or `work` for a Git bundle with the ref `BUNDLE_REF`. Ignore others. */
  kind: Schema.String,
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,99}$/)),
  bytes: NonNegativeInt,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export type ThreadCopyFile = typeof ThreadCopyFile.Type;

const { savedAt: _savedAt, ...WorkFields } = BoatThreadWork.fields;
export const ThreadCopyWork = Schema.Struct({
  /** `none`, `saved`, `too-large` or `unreadable`. */
  ...WorkFields,
  /** Why it is `unreadable`, for the log. */
  problem: Schema.NullOr(Schema.String),
  /** The same for the same work, whose file then stays. */
  fingerprint: Schema.NullOr(Schema.String),
});
export type ThreadCopyWork = typeof ThreadCopyWork.Type;

/** Written last, so the files that it names are complete. */
export const ThreadCopyManifest = Schema.Struct({
  /** Raise it only for a change that an older reader must refuse. */
  format: Schema.Literal(1),
  /** By the VM's clock, which can be wrong. */
  writtenAt: Schema.DateTimeUtcFromString,
  /** Off once the VM went on after this copy. On in a disk that was saved at the VM's own stop. */
  isLast: Schema.Boolean,
  /** Why the VM could not write a newer copy than this one at its last try. */
  failure: Schema.NullOr(Schema.String),
  t3Version: Schema.String,
  environmentId: EnvironmentId,
  project: Schema.Struct({ id: ProjectId, title: Schema.String }),
  repository: Schema.String,
  projectEnvironmentId: BoatThreadCopy.fields.projectEnvironmentId,
  source: BoatThreadCopy.fields.source,
  /** Null on a VM that has no thread, or could never write a copy. */
  thread: Schema.NullOr(
    Schema.Struct({
      id: ThreadId,
      title: Schema.String,
      outcome: BoatThreadCopy.fields.outcome,
      needsAnswer: Schema.Boolean,
      endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
      createdAt: ForwardCompatibleOptional(Schema.DateTimeUtcFromString),
      modelSelection: ForwardCompatibleOptional(ModelSelection),
      archivedAt: OptionalTime,
      settledAt: OptionalTime,
      snoozedUntil: OptionalTime,
      snoozedAt: OptionalTime,
      lastVisitedAt: OptionalTime,
      pinnedAt: OptionalTime,
      group: ForwardCompatibleOptional(Schema.NullOr(ThreadGroup)),
      /** The thread's last event that is in the copy. */
      sequence: NonNegativeInt,
    }),
  ),
  files: Schema.Array(ThreadCopyFile),
  /** What the thread's checkout has and GitHub lacks. */
  work: ThreadCopyWork,
  /** What only the VM has, see `LEFT_ON_VM`. Also `earlier-turns` and `other-threads` if it applies. */
  missing: Schema.Array(Schema.String),
});
export type ThreadCopyManifest = typeof ThreadCopyManifest.Type;

export const LEFT_ON_VM = ["tool-output", "diffs", "attachments", "child-threads"] as const;

const ManifestJson = Schema.fromJsonString(ThreadCopyManifest);
export const encodeThreadCopyManifest = Schema.encodeEffect(ManifestJson);
export const decodeThreadCopyManifest = Schema.decodeUnknownEffect(ManifestJson);

const hasIds = Predicate.hasProperty("ids");
/**
 * The conversation is one JSON value per line. The first is the thread's bounded snapshot. Each line
 * after it is the history page that the cursor of the line before asks for. None has the table of ids
 * that a socket uses: a short line could name one long id millions of times, and a client gets each
 * in full.
 */
const Line = Schema.fromJsonString(
  Schema.Unknown.check(
    Schema.makeFilter((line) =>
      !hasIds(line) && !(Predicate.hasProperty(line, "page") && hasIds(line.page))
        ? undefined
        : "A copy has no table of ids.",
    ),
  ),
);
const SnapshotLine = Line.pipe(
  Schema.decodeTo(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
export const encodeSnapshotLine = Schema.encodeEffect(SnapshotLine);
export const decodeSnapshotLine = Schema.decodeUnknownEffect(SnapshotLine);

const PageLine = Line.pipe(
  Schema.decodeTo(
    Schema.Struct({
      cursor: Schema.String,
      page: Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
    }),
  ),
);
export const encodePageLine = Schema.encodeEffect(PageLine);
export const decodePageLine = Schema.decodeUnknownEffect(PageLine);
/** Finds the line of a cursor without parsing the others. */
export const pageLineStart = (cursor: string) => `{"cursor":${JSON.stringify(cursor)},`;
