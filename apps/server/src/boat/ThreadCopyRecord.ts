import { IsoDateTime, NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BoatCopySettlement,
  BoatStoredFile,
  BoatThreadCopy,
} from "@t3tools/contracts/boat/threadCopy";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import type { BoatSandbox, BoatSnapshot, BoatStop } from "./BoatApi.ts";
import { powerOf, type ThreadVmsOnBoat } from "./BoatThreadVms.ts";
import { ThreadCopyFile, type ThreadCopyManifest, ThreadCopyWork } from "./ThreadCopyFormat.ts";

type Freshness = BoatThreadCopy["freshness"];
const {
  environmentId,
  freshness,
  unknownBecause,
  disk,
  origin,
  storageHost,
  work: _work,
  previousWork: _previousWork,
  workHash: _workHash,
  workPartial: _partial,
  isReadable: _readable,
  diskKeptUntil: _until,
  ...CopyFields
} = BoatThreadCopy.fields;

/** Holds a folder for each cloud thread, in the server's state folder. */
export const COPIES_FOLDER = "boat-thread-copies";
/** Of a folder of files in it that is still being filled. */
export const UNFINISHED_PREFIX = "new-";
/** Of the folder that has the files of a copy, as they came. */
export const FILES_PREFIX = "copy-";
/** Of a bundle next to those folders. It stays while a newer copy has no newer bundle. */
export const WORK_PREFIX = "work-";

const ThreadWorkRecord = Schema.Struct({
  summary: ThreadCopyWork,
  /** The bundle of `summary`. */
  wanted: Schema.NullOr(ThreadCopyFile),
  /** The bundle that is here, as `work-<sha256>`. It can be of an earlier copy. */
  held: Schema.NullOr(
    Schema.Struct({ ...BoatStoredFile.fields, partial: Schema.optionalKey(Schema.Boolean) }),
  ),
  complete: Schema.optionalKey(BoatStoredFile),
});
export type ThreadWorkRecord = typeof ThreadWorkRecord.Type;

/** `record.json` in a cloud thread's folder. There is one for each VM that this server looked at. */
export const ThreadCopyRecord = Schema.Struct({
  version: Schema.Literal(1),
  environmentId,
  /** The VM that the rest is about. Another one that claims the same environment is ignored. */
  sandboxId: Schema.String,
  origin,
  storageHost,
  diskKeptUntil: Schema.optionalKey(IsoDateTime),
  /** Where Boat serves T3 Code on the VM, as it said last. A VM cannot change that. */
  address: Schema.NullOr(Schema.String),
  /** The threads that the user deleted here, which must not come back. */
  deleted: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      at: IsoDateTime,
      explicit: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  settlement: Schema.optionalKey(BoatCopySettlement),
  /**
   * Set once the user deleted the thread that the VM was made for. Nothing of the VM comes back then.
   * With `isVmDeleted`, a VM that Boat still lists later goes too.
   */
  forgotten: Schema.optionalKey(Schema.Struct({ threadId: ThreadId, isVmDeleted: Schema.Boolean })),
  /** The newest stop after which something may be missing on the VM. A later one does not clear it. */
  lossyStop: Schema.optionalKey(Schema.String),
  copy: Schema.NullOr(
    Schema.Struct({
      ...CopyFields,
      /** In `copy-<copyId>`. The id is the checksum of this file. */
      conversationFile: Schema.String,
      previousConversationFile: Schema.optionalKey(Schema.String),
      checkedStandalone: Schema.optionalKey(Schema.Boolean),
      bytes: NonNegativeInt,
      /** Off once this server could not read the file. A look at the VM's disk brings it again. */
      isReadable: Schema.Boolean,
      work: ThreadWorkRecord,
    }),
  ),
  /** The last look at the VM's disk. One that brought a copy is not repeated until the next stop. */
  look: Schema.NullOr(
    Schema.Struct({
      at: IsoDateTime,
      stoppedAt: Schema.NullOr(Schema.String),
      stopId: Schema.NullOr(Schema.String),
      snapshotId: Schema.NullOr(Schema.String),
      result: Schema.Literals([
        "copied",
        /** The disk has none, or there is no snapshot. */
        "no-copy",
        "no-thread",
        /** The VM wrote that it could not make one. */
        "vm-failed",
        /** Boat gives no single files of this snapshot. */
        "not-readable",
        /** This version of T3 Code cannot show what the VM wrote, so an older copy stays. */
        "damaged",
      ]),
      freshness,
    }),
  ),
  /** From Boat's last list. Kept, so that a restart changes nothing for clients. */
  seen: Schema.Struct({ freshness, unknownBecause, disk }),
});
export type ThreadCopyRecord = typeof ThreadCopyRecord.Type;

const RecordJson = Schema.fromJsonString(ThreadCopyRecord);
export const decodeThreadCopyRecord = Schema.decodeUnknownEffect(RecordJson);
/** Reads the record of a newer version too, if it still has the thread there. */
export const decodeCopiedThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ copy: Schema.NullOr(Schema.Struct({ threadId: ThreadId })) }),
  ),
);
export const encodeThreadCopyRecord = Schema.encodeEffect(RecordJson);

/** The newest bundle did not arrive yet. */
export const isWorkComing = (work: ThreadWorkRecord | undefined) =>
  work?.summary.state === "saved" &&
  work.wanted !== null &&
  work.wanted.sha256 !== work.held?.sha256;

/** What a client sees of it. */
export function describeWork(work: ThreadWorkRecord): BoatThreadCopy["work"] {
  const { fingerprint, problem: _problem, ...summary } = work.summary;
  return {
    ...summary,
    ...(fingerprint && { fingerprint }),
    state: isWorkComing(work) ? "coming" : summary.state,
    savedAt: work.held?.savedAt ?? null,
  };
}

/**
 * How long before the end of a stop its copy can have been written. After 10 minutes the VM gives up
 * and marks the copy.
 */
const LONGEST_STOP_MS = Duration.toMillis("15 minutes");

/** Whether the VM ran on after a copy that this snapshot has. */
export function freshnessOf(input: {
  readonly manifest: Pick<ThreadCopyManifest, "isLast" | "writtenAt">;
  readonly snapshot: BoatSnapshot;
  readonly stoppedAt: string | null;
  /** The last stop. Null when Boat has none, or does not let this key read it. */
  readonly stop: BoatStop | null;
}): Freshness {
  const { manifest, snapshot, stop } = input;
  if (!manifest.isLast) return "older";
  const stoppedAt = Date.parse(input.stoppedAt ?? "");
  const age = stoppedAt - manifest.writtenAt.epochMilliseconds;
  if (age > LONGEST_STOP_MS) return "older";
  // Any other stop did not save the disk, or is not the one that ended the VM.
  if (stop?.status !== "completed" || stop.forced === true) return "unknown";
  // Boat can fall back to a disk from before the stop, on which the copy is still the last one.
  // Both times are by Boat's clock. A missing one fails the comparison.
  const isOfThisStop = Date.parse(snapshot.createdAt) >= Date.parse(stop.requestedAt ?? "");
  return isOfThisStop && age >= 0 ? "current" : "unknown";
}

/** Boat keeps a stopped disk for at least this long. */
const RETENTION = Duration.days(14);

export function diskKeptUntilOf({ dataExpiresAt, stoppedAt }: BoatSandbox): string | null {
  if (dataExpiresAt != null) return dataExpiresAt;
  if (stoppedAt === null) return null;
  return DateTime.formatIso(DateTime.addDuration(DateTime.makeUnsafe(stoppedAt), RETENTION));
}

const notFound = (unknownBecause: BoatThreadCopy["unknownBecause"]) => ({
  freshness: "unknown" as const,
  unknownBecause,
  disk: "not-found" as const,
});

/** Whether nothing stopped the VM since the look. */
export const isOfLastStop = (
  look: ThreadCopyRecord["look"] | undefined,
  { stop, stoppedAt }: BoatSandbox,
) =>
  look != null &&
  look.stoppedAt === stoppedAt &&
  (stop == null || look.stopId === null || look.stopId === stop.id);

/** What Boat's list says about the VM of a copy. */
export function seenOnBoat(
  {
    copy,
    environmentId,
    look,
    sandboxId,
  }: Pick<ThreadCopyRecord, "copy" | "environmentId" | "look" | "sandboxId">,
  { environmentIds, sandboxes }: ThreadVmsOnBoat,
  /** Whether this server tried to look at the disk of the last stop and could not. */
  hasFailed: boolean,
): ThreadCopyRecord["seen"] {
  const sandbox = sandboxes.get(environmentId);
  if (sandbox === undefined) {
    return notFound(environmentIds.has(environmentId) ? "several-vms" : "not-found");
  }
  if (sandbox.id !== sandboxId) return notFound("not-found");
  const power = powerOf(sandbox);
  const disk = power === "lost" ? ("expired" as const) : ("kept" as const);
  const unknown = (unknownBecause: BoatThreadCopy["unknownBecause"]) => ({
    freshness: "unknown" as const,
    unknownBecause,
    disk,
  });
  if (copy?.isReadable === false) return unknown("not-readable");
  if (power === "failed") return unknown("vm-failed");
  // Boat can keep the time of the last stop while the VM is on again.
  if (power !== "asleep" && power !== "lost") return unknown("vm-on");
  if (look?.stoppedAt == null || !isOfLastStop(look, sandbox)) {
    return unknown(hasFailed ? "look-failed" : "not-looked");
  }
  if (look.result === "damaged" || look.result === "not-readable") return unknown("not-readable");
  if (look.freshness === "unknown") return unknown("not-proven");
  return { freshness: look.freshness, unknownBecause: null, disk };
}
