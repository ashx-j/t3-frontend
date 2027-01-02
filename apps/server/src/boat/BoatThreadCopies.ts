// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes a download while it is written.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import { BoatThreadBranchError } from "@t3tools/contracts/boat/threadBranch";
import {
  BOAT_LISTED_COPIES,
  MAX_STORED_FILE_WORK_BYTES,
  type BoatSetCopySettlement,
  type BoatSyncStorage,
  type BoatStorageOrigin,
  type BoatStorageReply,
  type BoatReadWorkChunk,
  type BoatWorkChunk,
  BoatThreadCopyError,
  type BoatThreadCopies as BoatThreadCopiesState,
  BoatThreadCopy,
} from "@t3tools/contracts/boat/threadCopy";
import type {
  BoatDeleteThreadCopyInput,
  BoatDeleteThreadInput,
} from "@t3tools/contracts/boat/threadDelete";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BOAT_LABEL, extraLabels } from "./boatLabels.ts";
import { TEMPLATE_VARIABLE } from "./BoatTemplateVm.ts";
import { THREAD_VM_REQUEST_VARIABLE } from "./ThreadVmRequest.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { validateBundle } from "./threadBundle.ts";
import { receive, StorageMismatch, hasOmissions } from "./ThreadCopyTransfer.ts";
import { checkConversation } from "./ThreadCopyConversation.ts";
import {
  decodeThreadCopyManifest,
  MAX_CONVERSATION_BYTES,
  MAX_MANIFEST_BYTES,
  THREAD_COPY_FOLDER_ON_VM,
  THREAD_COPY_MANIFEST,
  type ThreadCopyFile,
  type ThreadCopyManifest,
} from "./ThreadCopyFormat.ts";
import {
  COPIES_FOLDER,
  decodeCopiedThread,
  decodeThreadCopyRecord,
  diskKeptUntilOf,
  encodeThreadCopyRecord,
  FILES_PREFIX,
  describeWork,
  freshnessOf,
  isOfLastStop,
  isWorkComing,
  seenOnBoat,
  UNFINISHED_PREFIX,
  WORK_PREFIX,
  type ThreadCopyRecord,
  type ThreadWorkRecord,
} from "./ThreadCopyRecord.ts";
import { MAX_PATH_CHARS, MAX_WORK_BYTES, NAMED_PATHS } from "./ThreadWorkPack.ts";

const RECORD_FILE = "record.json";
const CONCURRENT_DOWNLOADS = 3;
/** Disks that Boat may delete within this go first. */
const URGENT_MS = Duration.toMillis("4 days");
/** The key may get the action without a change here. */
const REFUSAL_AGE_MS = Duration.toMillis("1 hour");
/** After an answer that every other VM would get too, such as a request limit. */
const HALT_MS = Duration.toMillis("1 minute");
/** After a failure, also for a client that opens the thread. */
const FIRST_PAUSE_MS = Duration.toMillis("5 minutes");
/** Without a client the pause doubles with each failure, up to this. */
const MAX_PAUSE_MS = Duration.toMillis("6 hours");
/** What Boat said about a disk can have been wrong for a while, and it deletes the disk one day. */
const LOOK_AGAIN_MS = Duration.toMillis("1 day");
/** For everything that one look at a VM's disk downloads. */
const LOOK_LIMIT = "10 minutes";
/** How long a read of an unknown environment waits for Boat's list. */
const LIST_WAIT = "3 seconds";
/** How long the user waits for work that is newer than what is here. */
const NEWER_WORK_WAIT = "30 seconds";
/** Every client gets the titles of all copies. */
const MAX_TITLE_LENGTH = 500;
const MAX_ID_LENGTH = 500;
/** There are 8 reasons to leave something out. */
const MAX_LEFT_OUT = 20;
/** Of a model selection or a group, as JSON. */
const MAX_VALUE_LENGTH = 4000;

/** Boat's documented reasons to give no single file of a snapshot. They do not pass. */
const NOT_READABLE_CODES: ReadonlySet<string | null> = new Set([
  "base_image_file",
  "inventory_too_large",
  "is_symlink",
  "legacy_snapshot",
  "snapshot_not_indexed",
]);

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** What came is not what the VM wrote, as after a download that was cut. */
class ThreadCopyDamagedError extends Schema.TaggedError<ThreadCopyDamagedError>()(
  "ThreadCopyDamagedError",
  { file: Schema.Literals(["manifest", "conversation", "work"]) },
) {
  override get message(): string {
    return `The ${this.file} of the cloud thread's copy did not arrive whole.`;
  }
}

/** Why this server cannot show the thread. */
export class ThreadCopyMissingError extends Schema.TaggedError<ThreadCopyMissingError>()(
  "ThreadCopyMissingError",
  {
    reason: Schema.Literals([
      "deleted",
      /** The environment is the VM's, and the copy is of another thread there. */
      "other-thread",
      "vm-gone",
      "vm-awake",
      /** Its last start failed. */
      "vm-broken",
      /** Several VMs have this environment id. */
      "several-vms",
      "key-not-allowed",
      /** Boat did not answer or gave no whole file. This can pass. */
      "unavailable",
      "no-copy",
      "no-thread",
      "vm-failed",
      "not-readable",
      /** This version cannot show what the VM wrote. */
      "damaged",
      /** This version cannot read its own record of the copy, which a newer one wrote. */
      "record-unreadable",
    ]),
  },
) {
  override get message(): string {
    return `This server has no copy of the cloud thread (${this.reason}).`;
  }
}
type MissingReason = ThreadCopyMissingError["reason"];

interface ThreadInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface HeldThreadCopy {
  readonly copyId: string;
  /** See `ThreadCopyFormat.ts`. */
  readonly conversationPath: string;
  /** Off when an earlier read failed and no new download could follow. */
  readonly isReadable: boolean;
}

export interface HeldThreadWork {
  /** Private to the caller, and goes with the scope. */
  readonly folder: string;
  /** A Git bundle in it, from a VM and so not to be trusted. */
  readonly bundlePath: string;
  readonly title: string;
  readonly repository: string;
  readonly savedAt: string;
  readonly fingerprint?: string;
}

/**
 * This server's copies of cloud threads. It takes them from the disks of stopped VMs, so it never
 * wakes one. They stay when the VM is gone, until the user deletes the thread here.
 */
export class BoatThreadCopies extends Context.Service<
  BoatThreadCopies,
  {
    /** The newest `BOAT_LISTED_COPIES`. */
    readonly changes: Stream.Stream<BoatThreadCopiesState>;
    /** All of them. */
    readonly read: Effect.Effect<BoatThreadCopiesState>;
    readonly syncStorage: (
      input: BoatSyncStorage,
    ) => Effect.Effect<BoatStorageReply, BoatThreadCopyError>;
    readonly setSettlement: (
      input: BoatSetCopySettlement,
      sentThread?: ThreadId | null,
    ) => Effect.Effect<void, BoatThreadCopyError>;
    readonly readWorkChunk: (
      input: BoatReadWorkChunk,
    ) => Effect.Effect<BoatWorkChunk, BoatThreadBranchError>;
    readonly forcedStops: Stream.Stream<BoatCloudState["forcedStops"]>;
    /** Explicit deletions also suppress copies on other devices. */
    readonly remove: (
      input: Omit<BoatDeleteThreadCopyInput, "forgetsVm">,
    ) => Effect.Effect<void, BoatThreadCopyError>;
    readonly deletionOrigin: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<BoatStorageOrigin | undefined>;
    /** For the thread that the VM was made for. Prevents collecting that VM again. */
    readonly forget: (
      input: BoatDeleteThreadInput,
      options: { readonly isVmDeleted: boolean; readonly origin?: BoatStorageOrigin },
    ) => Effect.Effect<void, BoatThreadCopyError>;
    /** The thread that the VM was made for, as far as the copy or a note says. */
    readonly threadOf: (environmentId: EnvironmentId) => Effect.Effect<ThreadId | null>;
    /**
     * The copy, and each newer one. Looks for a newer one on Boat at once, and waits for that only
     * when there is none.
     */
    readonly follow: (input: ThreadInput) => Stream.Stream<HeldThreadCopy, ThreadCopyMissingError>;
    /** The copy as it is, without a look at Boat. */
    readonly get: (input: ThreadInput) => Effect.Effect<HeldThreadCopy, ThreadCopyMissingError>;
    /** For a copy that is gone or damaged on this server's disk. The next look brings it again. */
    readonly noteUnreadable: (input: ThreadInput, copyId: string) => Effect.Effect<void>;
    /** The thread's work, also an earlier version if a newer one does not come in time. */
    readonly takeWork: (
      input: ThreadInput,
    ) => Effect.Effect<HeldThreadWork, BoatThreadBranchError, Scope.Scope>;
    /**
     * Whether this server's copies may answer for the environment. Off when it is no VM as far as
     * Boat knows, and when a link to it leads somewhere else: a VM can claim any id.
     */
    readonly answersFor: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** Whether Boat says that the VM sleeps, so no link to it can answer. */
    readonly isAsleep: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** Returns once Boat says that the VM is on. */
    readonly awaitWake: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/boat/BoatThreadCopies") {}

/** A text of a VM's choice on one line, without characters that hide or reorder what follows. */
const shown = (text: string, maxLength: number) =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu, " ")
    .slice(0, maxLength);

const unlessLarge = <A>(value: A) =>
  JSON.stringify(value ?? null).length <= MAX_VALUE_LENGTH ? value : undefined;

const rowOf = ({
  copy,
  environmentId,
  seen,
  diskKeptUntil,
  origin,
  storageHost,
}: ThreadCopyRecord): ReadonlyArray<BoatThreadCopy> => {
  if (copy === null) return [];
  const {
    conversationFile: _file,
    previousConversationFile: _previous,
    checkedStandalone: _checked,
    bytes: _bytes,
    isReadable,
    work,
    ...row
  } = copy;
  return [
    {
      environmentId,
      ...row,
      ...seen,
      work: describeWork(work),
      isReadable,
      ...(origin && { origin }),
      ...(storageHost && { storageHost }),
      ...(diskKeptUntil && seen.disk === "kept" && { diskKeptUntil }),
      ...(work.complete && { previousWork: work.complete }),
      ...(work.held && {
        workHash: work.held.sha256,
        ...(work.held.partial !== undefined && { workPartial: work.held.partial }),
      }),
    },
  ];
};

const lossyStopIn = (record: ThreadCopyRecord | undefined, sandbox: BoatApi.BoatSandbox) => {
  const known = record?.sandboxId === sandbox.id ? record.lossyStop : undefined;
  const lossyStop = BoatThreadVms.lossyStopOf(sandbox) ?? known;
  return lossyStop === undefined ? {} : { lossyStop };
};

/** Where Boat serves T3 Code on the VM. A stopped one has only the name in the address. */
const threadAddressOf = ({ subdomain, url }: BoatApi.BoatSandbox) => {
  const address = url ?? (subdomain && `https://${subdomain}.on.boat.dev`);
  return address ? BoatThreadVms.portAddress(address, ServerConfig.DEFAULT_PORT) : null;
};

/** These can change although the disk does not. */
const isWorthAnotherLook = (
  { at, freshness, result }: NonNullable<ThreadCopyRecord["look"]>,
  now: number,
  afterMs: number,
) =>
  (result === "copied"
    ? freshness === "unknown"
    : result === "no-copy" || result === "not-readable" || result === "damaged") &&
  now - Date.parse(at) >= afterMs;

/**
 * A list without the VM does not prove that it is gone. The key can belong to another account for a
 * while.
 */
const NOTE_AGE_MS = Duration.toMillis("30 days");
/** Whether this server has nothing of the VM but notes that are old. */
const hasOnlyOldNotes = ({ copy, deleted, settlement }: ThreadCopyRecord, now: number) =>
  settlement === undefined &&
  copy === null &&
  deleted.every(({ at, explicit }) => !explicit && now - Date.parse(at) > NOTE_AGE_MS);
const isLeftover = (
  record: ThreadCopyRecord,
  { environmentIds }: BoatThreadVms.ThreadVmsOnBoat,
  now: number,
) => !environmentIds.has(record.environmentId) && hasOnlyOldNotes(record, now);

/** No other VM can be asked either. */
const stopsRound = ({ _tag }: { readonly _tag: string }) =>
  _tag === "BoatKeyMissingError" ||
  _tag === "BoatKeyUnreadableError" ||
  _tag === "BoatKeyRefusedError" ||
  _tag === "BoatPaymentRequiredError" ||
  _tag === "BoatLimitReachedError";

const encodeOlderCopies = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(BoatThreadCopy)));

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const git = yield* CheckoutWork.make;
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
  const ownId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const scope = yield* Effect.scope;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const root = path.join(stateDir, COPIES_FOLDER);

  // Boat has no account id in its limits response. Both keys must own the same template.
  const readOwnership = Effect.gen(function* () {
    const extra = yield* extraLabels;
    const listed = (yield* boat.listSandboxes(extra)).filter(
      ({ access, labels }) =>
        access === "owner" &&
        Object.keys(labels).every((key) => key.startsWith("t3.") || Object.hasOwn(extra, key)),
    );
    const template = listed.find(
      ({ labels, variables }) =>
        labels[BOAT_LABEL.role] === "template" &&
        !labels[BOAT_LABEL.building] &&
        variables?.includes(TEMPLATE_VARIABLE) &&
        !variables.includes(THREAD_VM_REQUEST_VARIABLE),
    );
    if (!template || !(yield* boat.latestSnapshot(template.id))) return null;
    return {
      owner: NodeCrypto.hash("sha256", template.id, "hex"),
      ids: new Set(listed.map(({ id }) => id)),
    };
  });
  const ownership = Effect.orElseSucceed(readOwnership, () => null);
  // A template that is made after a look without one has to count at once. A failure is kept, so
  // that a refused key or an outage does not make each probe ask Boat again.
  const [cachedOwnership, invalidateOwnership] = yield* Effect.cachedInvalidateWithTTL(
    readOwnership,
    (exit) => (Exit.isSuccess(exit) && exit.value === null ? 0 : "1 minute"),
  );
  const verified = Effect.orElseSucceed(cachedOwnership, () => null);

  const locks = yield* KeyedLock.make<EnvironmentId>();
  const downloads = yield* Semaphore.make(CONCURRENT_DOWNLOADS);
  const loaded = yield* Deferred.make<void>();
  const records = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ThreadCopyRecord>>(
    new Map(),
  );
  /**
   * Folders whose record this version cannot read, with their thread if that much can be read. A newer
   * version wrote them, so they stay until the user deletes the thread.
   */
  const foreignFolders = new Map<string, ThreadId | null>();
  /** When Boat gave the list that every record is up to date with. */
  const askedAt = yield* SubscriptionRef.make<number | null>(null);
  /** Until when no VM's disk is looked at, unless the key changes. */
  const halt = yield* SubscriptionRef.make<{
    readonly key: string;
    readonly until: number;
    readonly reason: "key-not-allowed" | "unavailable";
  } | null>(null);
  /** The VMs whose last look failed. `until` is for this server, `untilAsked` for a client. */
  const pauses = new Map<
    EnvironmentId,
    {
      readonly stoppedAt: string | null;
      readonly count: number;
      readonly until: number;
      readonly untilAsked: number;
    }
  >();
  /** By sandbox. Boat may give no address for a VM once it is stopped. */
  const addresses = new Map<string, string>();
  const addressOf = (sandbox: BoatApi.BoatSandbox) => {
    const address = threadAddressOf(sandbox) ?? addresses.get(sandbox.id) ?? null;
    if (address !== null) addresses.set(sandbox.id, address);
    return address;
  };
  /** Ends the look that runs at a VM's disk. */
  const looks = new Map<EnvironmentId, Deferred.Deferred<void>>();
  /** How many deletes wait for the lock of a VM. */
  const deletes = new Map<EnvironmentId, number>();

  const folderOf = (environmentId: EnvironmentId) =>
    path.join(root, NodeCrypto.hash("sha256", environmentId, "hex"));
  const recordOf = (environmentId: EnvironmentId) =>
    Effect.map(SubscriptionRef.get(records), (all) => all.get(environmentId));
  const onBoat = Effect.map(Stream.runHead(vms.onBoat), Option.getOrNull);

  const keep = (record: ThreadCopyRecord) =>
    SubscriptionRef.update(records, (all) => new Map(all).set(record.environmentId, record));
  const save = Effect.fn("BoatThreadCopies.save")(
    function* (record: ThreadCopyRecord) {
      yield* writeFileStringAtomically({
        filePath: path.join(folderOf(record.environmentId), RECORD_FILE),
        contents: yield* encodeThreadCopyRecord(record),
      });
      yield* keep(record);
    },
    Effect.provideContext(context),
    Effect.uninterruptible,
  );

  const workPath = (environmentId: EnvironmentId, sha256: string) =>
    path.join(folderOf(environmentId), `${WORK_PREFIX}${sha256}`);

  const foldersInUse = new Set<string>();
  /** Removes what `copy` does not name. */
  const removeFiles = Effect.fn("BoatThreadCopies.removeFiles")(function* (
    folder: string,
    copy: ThreadCopyRecord["copy"],
  ) {
    const kept = new Set([
      `${FILES_PREFIX}${copy?.copyId}`,
      `${WORK_PREFIX}${copy?.work.held?.sha256}`,
      `${WORK_PREFIX}${copy?.work.complete?.sha256}`,
      `${FILES_PREFIX}${copy?.previousConversation?.sha256}`,
    ]);
    for (const name of yield* fs.readDirectory(folder)) {
      const isOurs = [FILES_PREFIX, UNFINISHED_PREFIX, WORK_PREFIX].some((prefix) =>
        name.startsWith(prefix),
      );
      if (!isOurs || kept.has(name) || foldersInUse.has(name)) continue;
      yield* fs.remove(path.join(folder, name), { recursive: true, force: true });
    }
  });

  /** The text also when this version cannot read it. Null when the snapshot has no such file. */
  const readManifest = Effect.fn("BoatThreadCopies.readManifest")(function* (snapshotId: string) {
    const damaged = () => new ThreadCopyDamagedError({ file: "manifest" });
    let bytes = 0;
    return yield* boat
      .readSnapshotFile({
        snapshotId,
        path: `${THREAD_COPY_FOLDER_ON_VM}/${THREAD_COPY_MANIFEST}`,
      })
      .pipe(
        Stream.tap((chunk) => {
          bytes += chunk.length;
          return bytes > MAX_MANIFEST_BYTES ? Effect.fail(damaged()) : Effect.void;
        }),
        Stream.decodeText,
        Stream.mkString,
        // One that came whole is JSON.
        Effect.tap((text) => decodeJson(text).pipe(Effect.mapError(damaged))),
        Effect.flatMap((text) =>
          decodeThreadCopyManifest(text).pipe(
            Effect.option,
            Effect.map((manifest) => ({ text, manifest: Option.getOrNull(manifest) })),
          ),
        ),
        Effect.catchIf(
          (error) => error._tag === "BoatNotFoundError" && error.code !== "snapshot_not_found",
          () => Effect.succeed(null),
        ),
      );
  });

  /** Fails unless the file arrived whole. It then survives a crash. */
  const downloadFile = Effect.fn("BoatThreadCopies.downloadFile")(function* (
    snapshotId: string,
    file: ThreadCopyFile,
    destination: string,
  ) {
    const damaged = () =>
      new ThreadCopyDamagedError({ file: file.kind === "work" ? "work" : "conversation" });
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    yield* boat
      .readSnapshotFile({ snapshotId, path: `${THREAD_COPY_FOLDER_ON_VM}/${file.name}` })
      .pipe(
        Stream.tap((chunk) => {
          bytes += chunk.length;
          hash.update(chunk);
          return bytes > file.bytes ? Effect.fail(damaged()) : Effect.void;
        }),
        Stream.run(fs.sink(destination, { flag: "w", mode: 0o600 })),
      );
    if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) return yield* damaged();
    yield* fs.open(destination, { flag: "r+" }).pipe(
      Effect.flatMap((open) => open.sync),
      Effect.scoped,
    );
  });

  /** A folder in `parent` that goes with the scope, unless it was renamed. */
  const makeNewFolder = Effect.fn("BoatThreadCopies.makeNewFolder")(function* (parent: string) {
    const name = `${UNFINISHED_PREFIX}${yield* random.uuidV4()}`;
    const folder = path.join(parent, name);
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        foldersInUse.add(name);
        return fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
      }),
      () =>
        fs
          .remove(folder, { recursive: true, force: true })
          .pipe(
            Effect.ignore({ log: true }),
            Effect.andThen(Effect.sync(() => foldersInUse.delete(name))),
          ),
    );
    return folder;
  });

  const retryOnce = {
    times: 1,
    while: (error: { readonly _tag: string; readonly retryAfterSeconds?: number | null }) =>
      error._tag === "ThreadCopyDamagedError" ||
      (error._tag === "BoatUnavailableError" && error.retryAfterSeconds === null),
  };

  /** A folder with the name of a copy holds all of its conversation, which this version can show. */
  const downloadConversation = Effect.fn("BoatThreadCopies.downloadConversation")(
    function* (
      snapshotId: string,
      file: ThreadCopyFile,
      target: string,
      {
        text,
        manifest,
        threadId,
      }: {
        readonly text: string;
        readonly manifest: ThreadCopyManifest;
        readonly threadId: ThreadId;
      },
    ) {
      const folder = yield* makeNewFolder(path.dirname(target));
      const conversationPath = path.join(folder, file.name);
      yield* downloadFile(snapshotId, file, conversationPath);
      yield* writeFileStringAtomically({
        filePath: path.join(folder, THREAD_COPY_MANIFEST),
        contents: text,
      });
      yield* checkConversation({
        conversationPath,
        threadId,
        endsEarly: manifest.missing.includes("earlier-turns"),
      });
      yield* fs.remove(target, { recursive: true, force: true });
      yield* fs.rename(folder, target);
    },
    (effect) => effect.pipe(Effect.scoped, Effect.retry(retryOnce), Effect.provideContext(context)),
  );

  /** Brings the bundle that the record lacks. The conversation is safe by then. */
  const downloadWork = Effect.fn("BoatThreadCopies.downloadWork")(function* (
    snapshotId: string,
    environmentId: EnvironmentId,
  ) {
    const record = yield* recordOf(environmentId);
    const copy = record?.copy;
    const wanted = copy?.work.wanted;
    if (!record || !copy || !wanted || !isWorkComing(copy.work)) return;
    const saveWork = Effect.fnUntraced(function* (work: ThreadWorkRecord) {
      const next = { ...copy, work };
      // Boat's list can have changed the rest during the download.
      yield* save({ ...((yield* recordOf(environmentId)) ?? record), copy: next });
      yield* removeFiles(folderOf(environmentId), next).pipe(Effect.ignore({ log: true }));
    });
    const isAccepted = yield* Effect.gen(function* () {
      const folder = yield* makeNewFolder(folderOf(environmentId));
      const file = path.join(folder, wanted.name);
      yield* downloadFile(snapshotId, wanted, file);
      if (!(yield* validateBundle(git, file, copy.source === "files" || copy.source === "empty")))
        return false;
      yield* fs.rename(file, workPath(environmentId, wanted.sha256));
      return true;
    }).pipe(Effect.scoped, Effect.retry(retryOnce), Effect.provideContext(context));
    if (isAccepted) {
      const partial = hasOmissions(copy.work.summary);
      const held = { sha256: wanted.sha256, savedAt: copy.savedAt, partial };
      const previous = copy.work.held;
      const complete = previous && !previous.partial ? previous : copy.work.complete;
      return yield* saveWork({
        summary: copy.work.summary,
        wanted,
        held,
        ...(partial && complete && complete.sha256 !== wanted.sha256 && { complete }),
      });
    }
    yield* Effect.logWarning("A cloud VM's file with the work of its thread is no such file", {
      environmentId,
    });
    // An earlier version that can be read stays.
    const summary = { ...copy.work.summary, state: "unreadable" as const };
    yield* saveWork({ ...copy.work, summary, wanted: null });
  });

  /** What the record has of a VM's work before its file is here. */
  const workOf = (
    { files, work, source }: ThreadCopyManifest,
    prior: ThreadWorkRecord | undefined,
    savedAt: string,
  ): ThreadWorkRecord => {
    const held = prior?.held ?? null;
    const complete = prior?.complete;
    const summary = {
      ...work,
      branch: work.branch && shown(work.branch, MAX_TITLE_LENGTH),
      ...(work.folderRepositories && {
        folderRepositories: work.folderRepositories
          .slice(0, NAMED_PATHS)
          .map((name) => shown(name, MAX_PATH_CHARS)),
      }),
      leftOut: work.leftOut.slice(0, MAX_LEFT_OUT).map((entry) => ({
        ...entry,
        paths: entry.paths.slice(0, NAMED_PATHS).map((name) => shown(name, MAX_PATH_CHARS)),
      })),
    };
    if (work.state === "none") {
      // Without any other reason, GitHub has all of it now, or the thread dropped it.
      const staysOnVm =
        source === "empty" ||
        source === "files" ||
        work.leftOut.some(({ reason }) => reason !== "ignored");
      return {
        summary,
        wanted: null,
        held: staysOnVm ? held : null,
        ...(staysOnVm && complete && { complete }),
      };
    }
    const file = files.find(({ kind }) => kind === "work") ?? null;
    if (work.state === "saved" && file === null) {
      return {
        summary: { ...summary, state: "unreadable" },
        wanted: null,
        held,
        ...(complete && { complete }),
      };
    }
    const isTooLarge =
      file !== null &&
      file.bytes >
        (source === "empty" || source === "files" ? MAX_STORED_FILE_WORK_BYTES : MAX_WORK_BYTES);
    return {
      summary: isTooLarge ? { ...summary, state: "too-large" } : summary,
      wanted: isTooLarge ? null : file,
      ...(complete && (held?.sha256 !== file?.sha256 || hasOmissions(summary)) && { complete }),
      held:
        held !== null && held.sha256 === file?.sha256
          ? { ...held, savedAt, partial: held.partial === true && hasOmissions(summary) }
          : held,
    };
  };

  /** What stays of the work once the disk that had it is not the VM's newest any more. */
  const heldWork = (work: ThreadWorkRecord): ThreadWorkRecord =>
    isWorkComing(work)
      ? { ...work, wanted: null, summary: { ...work.summary, state: "unreadable" } }
      : work;

  const needsStandaloneCheck = (copy: ThreadCopyRecord["copy"] | undefined) =>
    !!copy &&
    !copy.checkedStandalone &&
    copy.work.summary.state === "unreadable" &&
    copy.work.wanted === null;

  /** Whether the disk of this VM has something that this server has not looked at. */
  const isDue = (
    record: ThreadCopyRecord | undefined,
    sandbox: BoatApi.BoatSandbox,
    now: number,
  ) => {
    if (BoatThreadVms.powerOf(sandbox) !== "asleep") return false;
    if (record === undefined) return true;
    if (record.forgotten !== undefined) return false;
    // Another VM can claim the environment of one that is gone.
    if (record.sandboxId !== sandbox.id) return record.copy === null;
    return (
      needsStandaloneCheck(record.copy) ||
      record.look === null ||
      !isOfLastStop(record.look, sandbox) ||
      isWorkComing(record.copy?.work) ||
      isWorthAnotherLook(record.look, now, LOOK_AGAIN_MS)
    );
  };

  /** Null for a stop that proves nothing. The copy comes all the same. */
  const readStop = Effect.fn("BoatThreadCopies.readStop")(function* ({
    id: sandboxId,
    stop,
  }: BoatApi.BoatSandbox) {
    if (stop === null) return null;
    return yield* boat.getStop({ sandboxId, stopId: stop.id }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read a VM's stop, so its copy does not count as current", {
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
  });

  /** What the user sees of a copy, without what a VM could make up to disturb the list. */
  const detailsOf = (
    { project, projectEnvironmentId, source, repository, missing }: ThreadCopyManifest,
    thread: NonNullable<ThreadCopyManifest["thread"]>,
    savedAt: DateTime.Utc,
  ) => ({
    threadId: thread.id,
    title: shown(thread.title, MAX_TITLE_LENGTH),
    projectId: project.id,
    projectTitle: shown(project.title, MAX_TITLE_LENGTH),
    ...(projectEnvironmentId &&
      projectEnvironmentId.length <= MAX_ID_LENGTH && { projectEnvironmentId }),
    ...(source && { source }),
    repository: shown(repository, MAX_TITLE_LENGTH),
    outcome: thread.outcome,
    needsAnswer: thread.needsAnswer,
    endedAt: thread.endedAt && DateTime.formatIso(DateTime.min(thread.endedAt, savedAt)),
    createdAt: thread.createdAt && DateTime.formatIso(DateTime.min(thread.createdAt, savedAt)),
    modelSelection: unlessLarge(thread.modelSelection),
    group: unlessLarge(thread.group),
    archivedAt: thread.archivedAt && DateTime.formatIso(thread.archivedAt),
    settledAt: thread.settledAt && DateTime.formatIso(thread.settledAt),
    snoozedUntil: thread.snoozedUntil && DateTime.formatIso(thread.snoozedUntil),
    snoozedAt: thread.snoozedAt && DateTime.formatIso(thread.snoozedAt),
    lastVisitedAt: thread.lastVisitedAt && DateTime.formatIso(thread.lastVisitedAt),
    pinnedAt: thread.pinnedAt && DateTime.formatIso(thread.pinnedAt),
    savedAt: DateTime.formatIso(savedAt),
    missing: missing.filter((name) => /^[a-z-]{1,40}$/.test(name)).slice(0, 20),
  });

  // A probe runs every minute. Stream a file again only if it or its copy record changed.
  const verifiedFiles = new WeakMap<NonNullable<ThreadCopyRecord["copy"]>, Map<string, string>>();
  const intact = Effect.fnUntraced(
    function* (
      copy: NonNullable<ThreadCopyRecord["copy"]>,
      file: string,
      hash: string,
      limit: number,
    ) {
      const checks = verifiedFiles.get(copy) ?? new Map<string, string>();
      verifiedFiles.set(copy, checks);

      const info = yield* fs.stat(file);
      if (info.type !== "File" || !info.size || Number(info.size) > limit) return false;
      const inode = Option.getOrNull(info.ino);
      const modified = Option.getOrNull(info.mtime)?.getTime();
      const stamp = [inode, modified, info.size].join(":");
      if (inode !== null && modified !== undefined && checks.get(hash) === stamp) return true;
      const digest = NodeCrypto.createHash("sha256");
      yield* Stream.runForEach(fs.stream(file), (chunk) => Effect.sync(() => digest.update(chunk)));
      if (digest.digest("hex") !== hash) return false;
      checks.set(hash, stamp);
      return true;
    },
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? false : null)),
  );

  /** Brings what the VM's disk has. Only with the lock of the environment. */
  const collect = Effect.fn("BoatThreadCopies.collect")(function* (
    environmentId: EnvironmentId,
    asked: boolean,
  ) {
    const sandbox = (yield* onBoat)?.sandboxes.get(environmentId);
    const folder = folderOf(environmentId);
    if (sandbox === undefined || environmentId === ownId || foreignFolders.has(folder)) return;
    const known = yield* recordOf(environmentId);
    const lastLook = known?.sandboxId === sandbox.id ? known.look : null;
    const now = yield* Clock.currentTimeMillis;
    // The newest snapshot can be a later one than at the last look.
    const looksAgain =
      asked &&
      lastLook !== null &&
      lastLook.freshness !== "current" &&
      BoatThreadVms.powerOf(sandbox) === "asleep";
    if (!isDue(known, sandbox, now) && !looksAgain) return;
    const { stoppedAt } = sandbox;

    const settle = Effect.fnUntraced(function* (
      look: Pick<NonNullable<ThreadCopyRecord["look"]>, "snapshotId" | "result" | "freshness">,
      copy: ThreadCopyRecord["copy"] = known?.copy ?? null,
    ) {
      const until = diskKeptUntilOf(sandbox);
      const account = sandbox.access === "owner" ? yield* verified : null;
      const origin = account?.ids.has(sandbox.id)
        ? { owner: account.owner, sandboxId: sandbox.id, address: addressOf(sandbox) }
        : known?.sandboxId === sandbox.id
          ? known.origin
          : undefined;
      const record = {
        ...(until && { diskKeptUntil: until }),
        ...(origin && { origin }),
        ...(known?.storageHost && { storageHost: known.storageHost }),
        environmentId,
        sandboxId: sandbox.id,
        look: {
          at: DateTime.formatIso(DateTime.makeUnsafe(now)),
          stoppedAt,
          stopId: sandbox.stop?.id ?? null,
          ...look,
        },
        // A conclusive look consumes the upgrade retry even when we keep the previous copy.
        copy: copy && { ...copy, checkedStandalone: true },
      };
      // The VM can have been woken during the download.
      const latest = yield* onBoat;
      if (latest === null) return;
      yield* save({
        version: 1,
        ...record,
        address: addressOf(sandbox) ?? (known?.sandboxId === sandbox.id ? known.address : null),
        deleted: known?.deleted ?? [],
        ...(known?.settlement &&
          (!copy || known.settlement.copyId === copy.copyId) && { settlement: known.settlement }),
        ...lossyStopIn(yield* recordOf(environmentId), sandbox),
        seen: seenOnBoat(record, latest, false),
      });
    });

    const snapshot = yield* boat.latestSnapshot(sandbox.id);
    if ((yield* SubscriptionRef.get(halt)) !== null) yield* SubscriptionRef.set(halt, null);
    if (snapshot === null) {
      return yield* settle({ snapshotId: null, result: "no-copy", freshness: "unknown" });
    }
    const snapshotId = snapshot.id;
    const isSameDisk = lastLook?.snapshotId === snapshotId && isOfLastStop(lastLook, sandbox);
    if (isSameDisk && lastLook.result === "copied" && isWorkComing(known?.copy?.work)) {
      return yield* downloadWork(snapshotId, environmentId);
    }
    if (
      isSameDisk &&
      !needsStandaloneCheck(known?.copy) &&
      !isWorthAnotherLook(lastLook, now, asked ? FIRST_PAUSE_MS : LOOK_AGAIN_MS)
    ) {
      return;
    }
    const found = yield* readManifest(snapshotId).pipe(
      Effect.map((read) => ({ isReadable: true, read })),
      Effect.catchIf(
        (error) => error._tag === "BoatConflictError" && NOT_READABLE_CODES.has(error.code),
        (error) =>
          Effect.logWarning("Boat gives no single files of a cloud VM's disk", {
            environmentId,
            cause: error,
          }).pipe(Effect.as({ isReadable: false, read: null })),
      ),
    );
    if (found.read === null) {
      const result = found.isReadable ? "no-copy" : "not-readable";
      return yield* settle({ snapshotId, result, freshness: "unknown" });
    }
    const { manifest, text } = found.read;
    const damaged = { snapshotId, result: "damaged", freshness: "unknown" } as const;
    if (manifest === null) {
      yield* Effect.logWarning("This version cannot read a cloud VM's copy of its thread", {
        environmentId,
      });
      return yield* settle(damaged);
    }
    if (manifest.failure !== null) {
      yield* Effect.logWarning("A cloud VM could not write a copy of its thread", {
        environmentId,
        failure: manifest.failure,
      });
    }
    const { thread } = manifest;
    if (thread === null || known?.deleted.some(({ threadId }) => threadId === thread.id)) {
      const result = thread === null && manifest.failure !== null ? "vm-failed" : "no-thread";
      return yield* settle({ snapshotId, result, freshness: "unknown" });
    }
    const conversation = manifest.files.find(({ kind }) => kind === "conversation");
    if (
      conversation === undefined ||
      conversation.bytes > MAX_CONVERSATION_BYTES ||
      manifest.environmentId !== environmentId ||
      thread.id.length > MAX_ID_LENGTH ||
      manifest.project.id.length > MAX_ID_LENGTH
    ) {
      yield* Effect.logWarning(
        "A cloud VM's copy of its thread contradicts itself or is too large",
        {
          environmentId,
        },
      );
      return yield* settle(damaged);
    }
    const freshness = freshnessOf({
      manifest,
      snapshot,
      stoppedAt,
      stop: manifest.isLast ? yield* readStop(sandbox) : null,
    });
    const look = { snapshotId, result: "copied", freshness } as const;
    const held = known?.copy;
    const isHeld = held?.copyId === conversation.sha256;
    // The snapshot has the file, so a later time is from a wrong clock. It would keep every copy
    // that comes next from taking this one's place.
    const savedAt = DateTime.min(
      manifest.writtenAt,
      Option.getOrElse(DateTime.make(snapshot.createdAt), () => DateTime.makeUnsafe(now)),
    );
    const bringConversation = downloadConversation(
      snapshotId,
      conversation,
      path.join(folder, `${FILES_PREFIX}${conversation.sha256}`),
      { text, manifest, threadId: thread.id },
    ).pipe(
      Effect.as(true),
      Effect.catchTags({
        ThreadCopyUnreadableError: (cause) =>
          Effect.logWarning("This version cannot show a cloud VM's copy of its thread", {
            environmentId,
            cause,
          }).pipe(Effect.as(false)),
      }),
    );
    // A repaired VM can go back to an older disk. Only identical bytes can repair the newer record.
    if (
      held &&
      (held.threadId !== thread.id || Date.parse(held.savedAt) > savedAt.epochMilliseconds)
    ) {
      const repair = held.threadId === thread.id && isHeld && !held.isReadable;
      if (repair && !(yield* bringConversation)) return yield* settle(damaged);
      return yield* settle(
        { ...look, freshness: "unknown" },
        {
          ...held,
          ...(repair && {
            isReadable: true,
            conversationFile: conversation.name,
            bytes: conversation.bytes,
          }),
          work: heldWork(held.work),
        },
      );
    }

    if (manifest.work.problem) {
      yield* Effect.logWarning("A cloud VM could not save the work of its thread", {
        environmentId,
        problem: manifest.work.problem,
      });
    }
    const details = detailsOf(manifest, thread, savedAt);
    const isHere = isHeld && held.isReadable;
    const partial = details.missing.includes("earlier-turns");
    // A busy file at startup can still be the only complete conversation.
    const previousConversation =
      partial &&
      held &&
      !held.missing.includes("earlier-turns") &&
      (held.isReadable ||
        (yield* intact(
          held,
          path.join(folder, FILES_PREFIX + held.copyId, held.conversationFile),
          held.copyId,
          MAX_CONVERSATION_BYTES,
        )) !== false)
        ? { sha256: held.copyId, savedAt: held.savedAt }
        : held?.previousConversation;
    const previousConversationFile =
      previousConversation?.sha256 === held?.copyId
        ? held?.conversationFile
        : held?.previousConversationFile;
    const copy = {
      ...details,
      ...(partial &&
        previousConversation &&
        previousConversationFile &&
        previousConversation.sha256 !== conversation.sha256 && {
          previousConversation,
          previousConversationFile,
        }),
      copyId: conversation.sha256,
      conversationFile: isHere ? held.conversationFile : conversation.name,
      bytes: conversation.bytes,
      isReadable: true,
      work: workOf(manifest, held?.work, details.savedAt),
    };
    if (!isHere && !(yield* bringConversation)) return yield* settle(damaged);
    yield* settle(look, copy);
    yield* removeFiles(folder, copy).pipe(Effect.ignore({ log: true }));
    yield* Effect.logInfo("Saved a copy of a cloud thread", {
      environmentId,
      freshness,
      bytes: conversation.bytes,
    });
    yield* downloadWork(snapshotId, environmentId);
  });

  const savedKey = settings.getSettings.pipe(
    Effect.map(({ boat }) => JSON.stringify(boat.apiKey)),
    Effect.orElseSucceed(() => ""),
  );
  /** Why no VM's disk can be looked at now. */
  const readHalt = Effect.gen(function* () {
    const last = yield* SubscriptionRef.get(halt);
    if (last === null) return null;
    if (last.key !== (yield* savedKey)) {
      yield* SubscriptionRef.set(halt, null);
      return null;
    }
    return (yield* Clock.currentTimeMillis) < last.until ? last.reason : null;
  });

  const dropRecord = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    yield* fs.remove(folderOf(environmentId), { recursive: true, force: true });
    yield* SubscriptionRef.update(records, (all) => {
      const rest = new Map(all);
      rest.delete(environmentId);
      return rest;
    });
  });

  /** Writes what is known of a VM, and removes the folder of one that has nothing to keep. */
  const persist = Effect.fn("BoatThreadCopies.persist")(
    function* (environmentId: EnvironmentId, listed: BoatThreadVms.ThreadVmsOnBoat) {
      const record = yield* recordOf(environmentId);
      if (record === undefined) return;
      if (!isLeftover(record, listed, yield* Clock.currentTimeMillis)) return yield* save(record);
      yield* dropRecord(environmentId);
    },
    (effect, environmentId) =>
      locks.withLock(environmentId, effect).pipe(Effect.ignore({ log: true })),
  );

  /**
   * Takes over what Boat's list says about the VMs, also while one of them is looked at. A VM without a
   * record gets one for a stop that lost something, because its next stop hides that one on Boat.
   */
  const noteSeen = Effect.fn("BoatThreadCopies.noteSeen")(function* (
    listed: BoatThreadVms.ThreadVmsOnBoat,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const unverified = [...(yield* SubscriptionRef.get(records)).values()].some(
      (record) =>
        !!record.sandboxId &&
        listed.sandboxes.get(record.environmentId)?.id === record.sandboxId &&
        (!record.origin || (record.copy && !record.diskKeptUntil)),
    );
    const account = unverified ? yield* verified : null;
    const changed = yield* SubscriptionRef.modify(records, (all) => {
      const next = new Map(all);
      const ids = new Array<EnvironmentId>();
      for (const [environmentId, record] of all) {
        const sandbox = listed.sandboxes.get(environmentId);
        const isSameVm = sandbox?.id === record.sandboxId;
        const hasFailed = isSameVm && pauses.get(environmentId)?.stoppedAt === sandbox.stoppedAt;
        const until = isSameVm ? diskKeptUntilOf(sandbox) : null;
        const seen = {
          ...record,
          ...(until && { diskKeptUntil: until }),
          ...(isSameVm &&
            sandbox.access === "owner" &&
            account?.ids.has(sandbox.id) && {
              origin: { owner: account.owner, sandboxId: sandbox.id, address: addressOf(sandbox) },
            }),
          address: (isSameVm ? addressOf(sandbox) : null) ?? record.address,
          ...(isSameVm && lossyStopIn(record, sandbox)),
          seen: seenOnBoat(record, listed, hasFailed),
        };
        const isSame = Equal.equals(seen, record);
        if (!isSame) next.set(environmentId, seen);
        if (!isSame || isLeftover(record, listed, now)) ids.push(environmentId);
      }
      for (const [id, sandbox] of listed.sandboxes) {
        const environmentId = EnvironmentId.make(id);
        const lossyStop = BoatThreadVms.lossyStopOf(sandbox);
        if (lossyStop === null || all.has(environmentId) || environmentId === ownId) continue;
        if (foreignFolders.has(folderOf(environmentId))) continue;
        const record = { environmentId, sandboxId: sandbox.id, look: null, copy: null };
        next.set(environmentId, {
          version: 1,
          ...record,
          address: addressOf(sandbox),
          deleted: [],
          lossyStop,
          seen: seenOnBoat(record, listed, false),
        });
        ids.push(environmentId);
      }
      return [ids, ids.length === 0 ? all : next];
    });
    yield* Effect.forEach(changed, (environmentId) => persist(environmentId, listed), {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.forkIn(scope));
  });

  /** Why it failed, or null. `stopsAll` when it would fail for the other VMs too. */
  const tryCollect = Effect.fn("BoatThreadCopies.tryCollect")(function* (
    environmentId: EnvironmentId,
    asked: boolean,
  ) {
    const key = yield* savedKey;
    const cancel = yield* Deferred.make<void>();
    const result = yield* Effect.suspend(() => {
      // A delete comes first. The next list brings what it leaves.
      if (deletes.has(environmentId)) return Effect.void;
      looks.set(environmentId, cancel);
      return collect(environmentId, asked).pipe(
        Effect.timeout(LOOK_LIMIT),
        downloads.withPermit,
        Effect.raceFirst(Deferred.await(cancel)),
        Effect.ensuring(Effect.sync(() => looks.delete(environmentId))),
      );
    }).pipe((effect) => locks.withLock(environmentId, effect), Effect.result);
    if (Result.isSuccess(result)) {
      pauses.delete(environmentId);
      return null;
    }
    const error = result.failure;
    const now = yield* Clock.currentTimeMillis;
    const retryAfterMs = "retryAfterSeconds" in error ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
    if (error._tag === "BoatKeyNotAllowedError" && error.actions.length > 0) {
      yield* Effect.logWarning(
        "The Boat API key lacks snapshot.read, so finished threads stay there",
      );
      const reason = "key-not-allowed" as const;
      yield* SubscriptionRef.set(halt, { key, until: now + REFUSAL_AGE_MS, reason });
      return { reason, stopsAll: true };
    }
    yield* Effect.logWarning("Could not bring the copy of a cloud thread", {
      environmentId,
      cause: error,
    });
    const reason = "unavailable" as const;
    if (stopsRound(error)) {
      yield* SubscriptionRef.set(halt, {
        key,
        until: now + Math.max(retryAfterMs, HALT_MS),
        reason,
      });
      return { reason, stopsAll: true };
    }
    const list = yield* onBoat;
    const stoppedAt = list?.sandboxes.get(environmentId)?.stoppedAt ?? null;
    const last = pauses.get(environmentId);
    const count = last?.stoppedAt === stoppedAt ? last.count + 1 : 0;
    pauses.set(environmentId, {
      stoppedAt,
      count,
      until: now + Math.max(retryAfterMs, Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** count)),
      untilAsked: now + Math.max(retryAfterMs, FIRST_PAUSE_MS),
    });
    if (list !== null) yield* noteSeen(list);
    return { reason, stopsAll: false };
  });

  const round = Effect.fn("BoatThreadCopies.round")(function* (
    listed: BoatThreadVms.ThreadVmsOnBoat,
  ) {
    if ((yield* readHalt) !== null) return;
    const now = yield* Clock.currentTimeMillis;
    const known = yield* SubscriptionRef.get(records);
    const due = [...listed.sandboxes].flatMap(([id, sandbox]) => {
      const environmentId = id as EnvironmentId;
      if (environmentId === ownId) return [];
      if (!isDue(known.get(environmentId), sandbox, now)) return [];
      const pause = pauses.get(environmentId);
      if (pause?.stoppedAt === sandbox.stoppedAt && now < pause.until) return [];
      const lostAt = Date.parse(diskKeptUntilOf(sandbox) ?? "") || Infinity;
      const isUrgent = lostAt - now < URGENT_MS;
      const stoppedAt = Date.parse(sandbox.stoppedAt ?? "") || 0;
      return [{ environmentId, rank: isUrgent ? lostAt - now - URGENT_MS : now - stoppedAt }];
    });
    const [first, ...others] = due.toSorted((a, b) => a.rank - b.rank);
    if (first === undefined) return;
    // Alone, so a key that lacks the action is refused once and not once for each VM.
    let isStopped = (yield* tryCollect(first.environmentId, false))?.stopsAll === true;
    yield* Effect.forEach(
      others,
      ({ environmentId }) =>
        Effect.suspend(() =>
          isStopped ? Effect.succeed(null) : tryCollect(environmentId, false),
        ).pipe(
          Effect.tap((failure) =>
            Effect.sync(() => {
              if (failure?.stopsAll) isStopped = true;
            }),
          ),
        ),
      { concurrency: CONCURRENT_DOWNLOADS, discard: true },
    );
  });

  const withoutFile = (
    record: ThreadCopyRecord,
    copy: NonNullable<ThreadCopyRecord["copy"]>,
  ): ThreadCopyRecord => ({
    ...record,
    copy: { ...copy, isReadable: false },
    look: null,
    seen: { ...record.seen, freshness: "unknown", unknownBecause: "not-readable" },
  });
  const noteUnreadable = Effect.fn("BoatThreadCopies.noteUnreadable")(
    function* ({ environmentId }: ThreadInput, copyId: string) {
      const record = yield* recordOf(environmentId);
      if (!record?.copy?.isReadable || record.copy.copyId !== copyId) return;
      const next = withoutFile(record, record.copy);
      // Also when the disk is full.
      yield* save(next).pipe(Effect.tapError(() => keep(next)));
    },
    (effect, { environmentId }) =>
      locks.withLock(environmentId, effect).pipe(
        Effect.ignore({ log: true }),
        Effect.forkIn(scope),
        // A download can hold the lock for minutes.
        Effect.flatMap((noting) => Effect.timeoutOption(Fiber.join(noting), "1 second")),
        Effect.asVoid,
      ),
  );

  const loadFolder = Effect.fn("BoatThreadCopies.loadFolder")(
    function* (folder: string) {
      const file = path.join(folder, RECORD_FILE);
      if (!(yield* fs.exists(file))) {
        yield* fs.remove(folder, { recursive: true, force: true });
        return Option.none();
      }
      const text = yield* fs.readFileString(file);
      const record = yield* decodeThreadCopyRecord(text).pipe(
        Effect.tapError(() =>
          Effect.map(Effect.option(decodeCopiedThread(text)), (known) =>
            foreignFolders.set(folder, Option.getOrNull(known)?.copy?.threadId ?? null),
          ),
        ),
      );
      yield* removeFiles(folder, record.copy);
      if (record.copy === null) return Option.some(record);
      const mayExist = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => true));
      const { work, previousConversation, previousConversationFile, ...fields } = record.copy;
      const { complete, ...current } = work;
      const history =
        previousConversation &&
        previousConversationFile &&
        (yield* mayExist(
          path.join(folder, FILES_PREFIX + previousConversation.sha256, previousConversationFile),
        ));
      const backup =
        complete && (yield* mayExist(path.join(folder, WORK_PREFIX + complete.sha256)));
      const hasWork =
        work.held === null ||
        (yield* mayExist(path.join(folder, `${WORK_PREFIX}${work.held.sha256}`)));
      // The next look brings what is gone.
      const copy = {
        ...fields,
        ...(history && { previousConversation, previousConversationFile }),
        work: { ...current, held: hasWork ? work.held : null, ...(backup && { complete }) },
      };
      const conversationPath = path.join(
        folder,
        `${FILES_PREFIX}${copy.copyId}`,
        copy.conversationFile,
      );
      const isWhole = yield* fs.stat(conversationPath).pipe(
        Effect.map(({ size }) => Number(size) === copy.bytes),
        Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? false : null)),
      );
      if (isWhole === null) return Option.some({ ...record, copy: { ...copy, isReadable: false } });
      if (isWhole) return Option.some({ ...record, copy: { ...copy, isReadable: true } });
      yield* Effect.logWarning("The copy of a cloud thread is gone from this server's disk", {
        environmentId: record.environmentId,
      });
      return Option.some(withoutFile(record, copy));
    },
    (effect, folder) =>
      effect.pipe(
        Effect.catch((error) => {
          if (!foreignFolders.has(folder)) foreignFolders.set(folder, null);
          return Effect.logError("Could not read the copy of a cloud thread", {
            folder: path.basename(folder),
            error: error._tag,
          }).pipe(Effect.as(Option.none<ThreadCopyRecord>()));
        }),
      ),
  );
  const load = Effect.gen(function* () {
    const names = (yield* fs.exists(root)) ? yield* fs.readDirectory(root) : [];
    const found = (yield* Effect.forEach(names, (name) => loadFolder(path.join(root, name)), {
      concurrency: 8,
    })).flatMap(Option.toArray);
    yield* SubscriptionRef.set(
      records,
      new Map(found.map((record) => [record.environmentId, record] as const)),
    );
    for (const { environmentId, forgotten } of found) {
      if (forgotten !== undefined) yield* vms.forget(environmentId, forgotten);
    }
    // No list of Boat's ends the notes of a server without a key.
    const hasKey = yield* settings.getSettings.pipe(
      Effect.map(({ boat }) => Boolean(boat.apiKey)),
      Effect.orElseSucceed(() => true),
    );
    if (hasKey) return;
    const now = yield* Clock.currentTimeMillis;
    for (const record of found) {
      if (hasOnlyOldNotes(record, now)) yield* dropRecord(record.environmentId);
    }
  }).pipe(Effect.withSpan("BoatThreadCopies.load"));

  // A server that takes over waits until the old one is gone, which writes the same files.
  yield* load.pipe(
    Effect.catch((cause) =>
      Effect.logError("Could not read the copies of cloud threads", { cause }),
    ),
    Effect.ensuring(Deferred.succeed(loaded, undefined)),
    Effect.andThen(
      vms.onBoat.pipe(
        Stream.filter((listed) => listed !== null),
        Stream.tap((listed) => {
          for (const sandbox of listed.sandboxes.values()) addressOf(sandbox);
          return Effect.andThen(noteSeen(listed), SubscriptionRef.set(askedAt, listed.at));
        }),
        // Downloads can take minutes, and the next lists must not wait for them.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach((listed) =>
          round(listed).pipe(
            Effect.catchDefect((cause) =>
              Effect.logError("The look for copies of cloud threads broke", { cause }),
            ),
          ),
        ),
      ),
    ),
    forkParked,
  );

  // Nothing else asks before Boat's next list, and the Cloud page would go on about the old key.
  yield* settings.streamChanges.pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        yield* invalidateOwnership;
        if ((yield* SubscriptionRef.get(halt)) === null) return;
        yield* readHalt;
        if ((yield* SubscriptionRef.get(halt)) === null) yield* Effect.ignore(vms.read);
      }),
    ),
    forkParked,
  );

  /** Looks at the VM's disk now if it can have something newer. Goes on when the client leaves. */
  const refresh = Effect.fn("BoatThreadCopies.refresh")(function* (environmentId: EnvironmentId) {
    if (Result.isFailure(yield* Effect.result(vms.read))) return "unavailable" as const;
    const halted = yield* readHalt;
    if (halted !== null) return halted;
    const pause = pauses.get(environmentId);
    const stoppedAt = (yield* onBoat)?.sandboxes.get(environmentId)?.stoppedAt;
    const isPaused =
      pause !== undefined &&
      pause.stoppedAt === stoppedAt &&
      (yield* Clock.currentTimeMillis) < pause.untilAsked;
    if (isPaused) return "unavailable" as const;
    return (yield* tryCollect(environmentId, true))?.reason ?? null;
  }, Effect.forkIn(scope));

  const fileOf = Effect.fn("BoatThreadCopies.fileOf")(function* (
    record: ThreadCopyRecord | undefined,
    input: ThreadInput,
    otherwise: MissingReason,
  ) {
    const { environmentId, threadId } = input;
    const copy = record?.copy;
    if (copy?.threadId === threadId) {
      const conversationPath = path.join(
        folderOf(environmentId),
        FILES_PREFIX + copy.copyId,
        copy.conversationFile,
      );
      const valid = yield* intact(copy, conversationPath, copy.copyId, MAX_CONVERSATION_BYTES);
      if (valid) return { copyId: copy.copyId, conversationPath, isReadable: true };
      if (valid === false && copy.isReadable) yield* noteUnreadable(input, copy.copyId);
      return yield* new ThreadCopyMissingError({
        reason: valid === null || copy.isReadable ? "unavailable" : otherwise,
      });
    }
    const isDeleted = record?.deleted.some((deleted) => deleted.threadId === threadId);
    const reason = isDeleted ? "deleted" : copy ? "other-thread" : otherwise;
    return yield* new ThreadCopyMissingError({ reason });
  });

  /** Why there is none after a look at Boat that did not fail. */
  const reasonFor = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<MissingReason> {
    if (foreignFolders.has(folderOf(environmentId))) return "record-unreadable";
    const list = yield* onBoat;
    const sandbox = list?.sandboxes.get(environmentId);
    if (sandbox === undefined) {
      return list?.environmentIds.has(environmentId) ? "several-vms" : "vm-gone";
    }
    const power = BoatThreadVms.powerOf(sandbox);
    if (power === "lost") return "vm-gone";
    if (power === "failed") return "vm-broken";
    if (power !== "asleep") return "vm-awake";
    const result = (yield* recordOf(environmentId))?.look?.result;
    return result === undefined || result === "copied" ? "no-copy" : result;
  });

  const follow: BoatThreadCopies["Service"]["follow"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { environmentId } = input;
        yield* Deferred.await(loaded);
        const record = yield* recordOf(environmentId);
        let otherwise: MissingReason = "no-copy";
        if (record?.copy?.isReadable) {
          yield* refresh(environmentId);
        } else if (!record?.deleted.some(({ threadId }) => threadId === input.threadId)) {
          const failure = yield* Effect.flatMap(refresh(environmentId), Fiber.join);
          otherwise = failure ?? (yield* reasonFor(environmentId));
        }
        return SubscriptionRef.changes(records).pipe(
          Stream.map((all) => all.get(environmentId)),
          Stream.changesWith((a, b) => a?.copy?.copyId === b?.copy?.copyId),
          Stream.mapEffect((current) => fileOf(current, input, otherwise)),
        );
      }),
    );

  /** Ends a look at the VM's disk, and keeps the next one from starting before `change`. */
  const changeRecord = Effect.fnUntraced(function* <E extends { readonly _tag: string }>(
    environmentId: EnvironmentId,
    change: Effect.Effect<void, E>,
  ) {
    yield* Deferred.await(loaded);
    yield* Effect.acquireUseRelease(
      Effect.suspend(() => {
        deletes.set(environmentId, (deletes.get(environmentId) ?? 0) + 1);
        const look = looks.get(environmentId);
        return look === undefined ? Effect.void : Deferred.succeed(look, undefined);
      }),
      () => Effect.uninterruptible(locks.withLock(environmentId, change)),
      () =>
        Effect.sync(() => {
          const others = (deletes.get(environmentId) ?? 1) - 1;
          if (others === 0) deletes.delete(environmentId);
          else deletes.set(environmentId, others);
        }),
    ).pipe(Effect.mapError((cause) => new BoatThreadCopyError({ environmentId, cause })));
  });
  const NOT_SEEN = {
    freshness: "unknown",
    unknownBecause: "not-looked",
    disk: "kept",
  } as const;
  const withNote = Effect.fnUntraced(function* (
    deleted: ThreadCopyRecord["deleted"],
    threadId: ThreadId,
    explicit = true,
  ) {
    const others = deleted.filter((note) => note.threadId !== threadId);
    if (!explicit && others.length !== deleted.length) return deleted;
    return [...others, { threadId, explicit, at: DateTime.formatIso(yield* DateTime.now) }];
  });

  const deletionOrigin = Effect.fn("BoatThreadCopies.deletionOrigin")(function* (
    environmentId: EnvironmentId,
  ) {
    yield* Deferred.await(loaded);
    const record = yield* recordOf(environmentId);
    if (record?.origin) return record.origin;
    const sandbox = (yield* onBoat)?.sandboxes.get(environmentId);
    if (
      !sandbox ||
      sandbox.access !== "owner" ||
      (record?.sandboxId && record.sandboxId !== sandbox.id)
    )
      return undefined;
    const account = yield* ownership;
    return account?.ids.has(sandbox.id)
      ? { owner: account.owner, sandboxId: sandbox.id, address: addressOf(sandbox) }
      : undefined;
  });

  const remove = Effect.fn("BoatThreadCopies.remove")(function* ({
    environmentId,
    threadId,
    keepsWork = false,
  }: Omit<BoatDeleteThreadCopyInput, "forgetsVm">) {
    yield* changeRecord(
      environmentId,
      Effect.gen(function* () {
        if (foreignFolders.has(folderOf(environmentId))) {
          return yield* new ThreadCopyMissingError({ reason: "record-unreadable" });
        }
        const record = yield* recordOf(environmentId);
        const sandbox = (yield* onBoat)?.sandboxes.get(environmentId);
        if (keepsWork && !record && !sandbox) return;
        const origin = keepsWork ? record?.origin : yield* deletionOrigin(environmentId);
        const sandboxId = origin?.sandboxId ?? record?.sandboxId ?? sandbox?.id ?? "";
        const isHeld = record?.copy?.threadId === threadId;
        const work = record?.copy?.work;
        if (
          keepsWork &&
          isHeld &&
          work &&
          (work.held !== null || work.complete || isWorkComing(work))
        )
          return;
        yield* save({
          version: 1,
          environmentId,
          sandboxId,
          ...(origin && { origin }),
          address: record?.address ?? null,
          look: record?.look ?? null,
          seen: record?.seen ?? NOT_SEEN,
          ...(record?.forgotten && { forgotten: record.forgotten }),
          ...(record?.lossyStop !== undefined && { lossyStop: record.lossyStop }),
          ...(record?.settlement &&
            record.settlement.threadId !== threadId && { settlement: record.settlement }),
          deleted: yield* withNote(record?.deleted ?? [], threadId, !keepsWork),
          copy: isHeld ? null : (record?.copy ?? null),
        });
        if (isHeld || !record?.copy) yield* removeFiles(folderOf(environmentId), null);
      }),
    );
  });

  const forget: BoatThreadCopies["Service"]["forget"] = Effect.fn("BoatThreadCopies.forget")(
    function* ({ environmentId, threadId }, { isVmDeleted, origin: captured }) {
      yield* changeRecord(
        environmentId,
        Effect.gen(function* () {
          const folder = folderOf(environmentId);
          // A newer version of T3 Code wrote it, about the thread that the user deletes.
          if (foreignFolders.has(folder)) {
            yield* fs.remove(folder, { recursive: true, force: true });
            foreignFolders.delete(folder);
          }
          const record = yield* recordOf(environmentId);
          const origin = record?.origin ?? captured ?? (yield* deletionOrigin(environmentId));
          yield* save({
            version: 1,
            environmentId,
            sandboxId: origin?.sandboxId ?? record?.sandboxId ?? "",
            ...(origin && { origin }),
            address: record?.address ?? null,
            look: null,
            seen: NOT_SEEN,
            deleted: yield* withNote(record?.deleted ?? [], threadId),
            // The app deletes the VM through one server, and tells all of them to forget it.
            forgotten: {
              threadId,
              isVmDeleted: isVmDeleted || record?.forgotten?.isVmDeleted === true,
            },
            copy: null,
          });
          yield* removeFiles(folder, null);
        }),
      );
    },
  );

  const verifyCopy = Effect.fn("BoatThreadCopies.verifyCopy")(function* (
    environmentId: EnvironmentId,
    only?: BoatReadWorkChunk["kind"],
  ) {
    const existing = yield* recordOf(environmentId);
    const copy = existing?.copy;
    if (!copy) return "verified";
    const checking = (kind: NonNullable<BoatReadWorkChunk["kind"]>) =>
      only === undefined || only === kind;
    const conversation = (hash: string, name: string) =>
      intact(
        copy,
        path.join(folderOf(environmentId), FILES_PREFIX + hash, name),
        hash,
        MAX_CONVERSATION_BYTES,
      );
    const bundle = (hash: string) =>
      intact(copy, workPath(environmentId, hash), hash, MAX_STORED_FILE_WORK_BYTES);
    const { work, previousConversation, previousConversationFile, ...fields } = copy;
    const { complete, held, ...rest } = work;
    const readable = checking("conversation")
      ? yield* conversation(copy.copyId, copy.conversationFile)
      : copy.isReadable;
    const history =
      !checking("previousConversation") ||
      !previousConversation ||
      (!!previousConversationFile &&
        (yield* conversation(previousConversation.sha256, previousConversationFile)));
    const current = !checking("work") || !held || (yield* bundle(held.sha256));
    const backup = !checking("previousWork") || !complete || (yield* bundle(complete.sha256));
    // A later settlement can persist this record. Only remove references to proven damage.
    const pending = readable === null || history === null || current === null || backup === null;
    const lostConversation =
      checking("conversation") && readable === false && existing.look?.result === "copied";
    if (
      !lostConversation &&
      (readable === true) === copy.isReadable &&
      history !== false &&
      current !== false &&
      backup !== false
    )
      return pending ? "unavailable" : "verified";
    yield* locks.withLock(
      environmentId,
      Effect.gen(function* () {
        const record = yield* recordOf(environmentId);
        if (record?.copy !== copy) return;
        const next = {
          ...fields,
          isReadable: readable === true,
          ...(history !== false &&
            previousConversation &&
            previousConversationFile && { previousConversation, previousConversationFile }),
          work: {
            ...rest,
            ...(current === false &&
              !work.wanted &&
              work.summary.state === "saved" && {
                summary: { ...work.summary, state: "unreadable" as const },
              }),
            held: current === false ? null : held,
            ...(backup !== false && complete && { complete }),
          },
        };
        const restored = { ...record, copy: next };
        const listed = !copy.isReadable && readable ? yield* onBoat : null;
        yield* keep(
          checking("conversation") && readable === false
            ? withoutFile(record, next)
            : listed
              ? { ...restored, seen: seenOnBoat(restored, listed, false) }
              : restored,
        );
      }),
    );
    return pending ? "unavailable" : "changed";
  });

  const verifyStorage = Effect.gen(function* () {
    yield* Deferred.await(loaded);
    const ids = [...(yield* SubscriptionRef.get(records)).keys()];
    const checks = yield* Effect.forEach(ids, (id) => verifyCopy(id), { concurrency: 2 });
    return ids.filter((_, index) => checks[index] !== "verified");
  });

  const takeWork = Effect.fn("BoatThreadCopies.takeWork")(function* ({
    environmentId,
    threadId,
  }: ThreadInput) {
    yield* Deferred.await(loaded);
    if ((yield* verifyCopy(environmentId, "work")) === "unavailable")
      return yield* new BoatThreadBranchError({ failure: { reason: "not-here-yet" } });
    // The VM can have stopped with newer work since Boat's last list.
    yield* refresh(environmentId).pipe(
      Effect.flatMap(Fiber.join),
      Effect.timeoutOption(NEWER_WORK_WAIT),
    );
    const failed = (reason: "no-work" | "only-on-vm" | "not-here-yet", cause?: unknown) =>
      new BoatThreadBranchError({ failure: { reason }, ...(cause ? { cause } : {}) });
    // Without the lock, which a download can hold for minutes.
    return yield* Effect.gen(function* () {
      const record = yield* recordOf(environmentId);
      const copy = record?.copy;
      if (copy?.threadId !== threadId) return yield* failed("no-work");
      const { work } = copy;
      if (work.summary.state === "none" && !work.held) return yield* failed("no-work");
      if (!work.held) return yield* failed(isWorkComing(work) ? "not-here-yet" : "only-on-vm");
      const folder = yield* makeNewFolder(folderOf(environmentId));
      const bundlePath = path.join(folder, "work.bundle");
      // A link of its own, so a newer one can take the place while Git reads this.
      yield* fs.link(workPath(environmentId, work.held.sha256), bundlePath);
      return {
        folder,
        bundlePath,
        title: copy.title,
        repository: copy.repository,
        savedAt: work.held.savedAt,
        ...(work.wanted?.sha256 === work.held.sha256 &&
          work.summary.state === "saved" &&
          !work.summary.leftOut.some(({ reason }) => reason === "too-large") &&
          work.summary.fingerprint && { fingerprint: work.summary.fingerprint }),
      };
    }).pipe(
      // A newer bundle took the place in between.
      Effect.retry({ times: 1, while: ({ _tag }) => _tag === "PlatformError" }),
      Effect.catchTags({ PlatformError: (cause) => Effect.fail(failed("not-here-yet", cause)) }),
    );
  });

  /** Whether a link to the environment leads to the VM at this address. */
  const leadsTo = ({ urls }: PeerLink, address: string | null) =>
    urls.some((url) => URL.canParse(url) && new URL(url).origin === address);

  const readState = Effect.fn("BoatThreadCopies.readState")(function* (limit: number) {
    const asked = yield* SubscriptionRef.get(askedAt);
    const all = [...(yield* SubscriptionRef.get(records)).values()];
    const linked = yield* links.stored.pipe(
      Effect.map((stored) => new Map(stored.map((link) => [link.environmentId, link]))),
      Effect.orElseSucceed(() => null),
    );
    const own = all.filter(({ address, copy, environmentId }) => {
      // Without the links nothing says whose the others are.
      if (copy === null || environmentId === ownId || linked === null) return false;
      const link = linked.get(environmentId);
      return link === undefined || leadsTo(link, address);
    });
    const deleted = all.flatMap(({ environmentId, deleted }) =>
      deleted
        .filter(({ explicit }) => explicit)
        .map(({ threadId }) => ({ environmentId, threadId })),
    );
    const confirmedDeletions = all.flatMap(({ environmentId, origin, deleted }) =>
      origin
        ? deleted
            .filter((note) => note.explicit)
            .map(({ threadId }) => ({ environmentId, threadId, origin }))
        : [],
    );
    const settlements = all.flatMap(({ environmentId, settlement }) =>
      settlement ? [{ environmentId, ...settlement }] : [],
    );
    const copies = own.flatMap(rowOf).toSorted((a, b) => b.savedAt.localeCompare(a.savedAt));
    return {
      ...(deleted.length && { deleted }),
      ...(confirmedDeletions.length && { confirmedDeletions }),
      ...(settlements.length && { settlements }),
      copies: copies.slice(0, limit),
      copyCount: copies.length,
      ...(copies.length > limit && {
        olderRevision: NodeCrypto.hash(
          "sha256",
          yield* encodeOlderCopies(copies.slice(limit)).pipe(Effect.orDie),
          "hex",
        ),
      }),
      askedAt: asked === null ? null : DateTime.formatIso(DateTime.makeUnsafe(asked)),
      problem:
        (yield* SubscriptionRef.get(halt))?.reason === "key-not-allowed"
          ? { reason: "key-not-allowed" as const, actions: ["snapshot.read" as const] }
          : null,
    };
  });

  const setSettlement = Effect.fn("BoatThreadCopies.setSettlement")(function* (
    { environmentId, threadId, settled, copyId: observed }: BoatSetCopySettlement,
    sentThread?: ThreadId | null,
  ) {
    yield* Deferred.await(loaded);
    yield* locks
      .withLock(
        environmentId,
        Effect.gen(function* () {
          const record = yield* recordOf(environmentId);
          if (
            (record?.copy?.threadId ?? sentThread) !== threadId ||
            (observed && record?.copy && observed !== record.copy.copyId) ||
            record?.forgotten ||
            record?.deleted.some((note) => note.threadId === threadId) ||
            foreignFolders.has(folderOf(environmentId))
          ) {
            return yield* new ThreadCopyMissingError({ reason: "no-copy" });
          }
          const at = DateTime.formatIso(yield* DateTime.now);
          const base = record ?? {
            version: 1 as const,
            environmentId,
            sandboxId: "",
            address: null,
            deleted: [],
            copy: null,
            look: null,
            seen: NOT_SEEN,
          };
          const copyId = observed ?? record?.copy?.copyId;
          yield* save({
            ...base,
            settlement: { threadId, settled, at, ...(copyId && { copyId }) },
          });
        }),
      )
      .pipe(Effect.mapError((cause) => new BoatThreadCopyError({ environmentId, cause })));
  });

  const readWorkChunk = Effect.fn("BoatThreadCopies.readWorkChunk")(
    function* ({
      environmentId,
      threadId,
      savedAt,
      offset,
      sha256,
      kind = "work",
    }: BoatReadWorkChunk) {
      yield* Deferred.await(loaded);
      if (offset === 0 && (yield* verifyCopy(environmentId, kind)) === "unavailable")
        return yield* new BoatThreadBranchError({ failure: { reason: "not-here-yet" } });
      const copy = (yield* recordOf(environmentId))?.copy;
      const conversation = kind === "conversation" || kind === "previousConversation";
      const held =
        kind === "previousWork"
          ? copy?.work.complete
          : kind === "previousConversation"
            ? copy?.previousConversation
            : kind === "conversation" && copy
              ? { sha256: copy.copyId, savedAt: copy.savedAt }
              : copy?.work.held;
      if (
        !held ||
        copy?.threadId !== threadId ||
        (kind === "conversation" && !copy.isReadable) ||
        held.savedAt !== savedAt ||
        (sha256 !== undefined && sha256 !== held.sha256)
      ) {
        return yield* new BoatThreadBranchError({ failure: { reason: "not-here-yet" } });
      }
      const name =
        kind === "previousConversation" ? copy.previousConversationFile : copy.conversationFile;
      if (conversation && !name)
        return yield* new BoatThreadBranchError({ failure: { reason: "not-here-yet" } });
      const file = yield* fs.open(
        conversation
          ? path.join(folderOf(environmentId), FILES_PREFIX + held.sha256, name!)
          : workPath(environmentId, held.sha256),
      );
      const bytes = Number((yield* file.stat).size);
      if (
        offset >= bytes ||
        bytes > (conversation ? MAX_CONVERSATION_BYTES : MAX_STORED_FILE_WORK_BYTES)
      ) {
        return yield* new BoatThreadBranchError({ failure: { reason: "not-accepted" } });
      }
      yield* file.seek(BigInt(offset), "start");
      const chunk = yield* file.readAlloc(Math.min(bytes - offset, 512 * 1024));
      if (Option.isNone(chunk))
        return yield* new BoatThreadBranchError({ failure: { reason: "not-here-yet" } });
      return { sha256: held.sha256, bytes, data: Buffer.from(chunk.value).toString("base64") };
    },
    Effect.scoped,
    (effect, input) => Effect.tapError(effect, () => verifyCopy(input.environmentId)),
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.fail(new BoatThreadBranchError({ failure: { reason: "not-here-yet" }, cause })),
    }),
  );

  const syncStorage: BoatThreadCopies["Service"]["syncStorage"] = Effect.fn(
    "BoatThreadCopies.syncStorage",
  )(function* (input) {
    if (input.kind === "probe") {
      const owner = (yield* verified)?.owner ?? null;
      const pending = owner ? yield* verifyStorage : [];
      return { owner, ...(pending.length && { pending }) };
    }
    const { environmentId, threadId, origin } = input;
    yield* Deferred.await(loaded);
    return yield* locks
      .withLock(
        environmentId,
        Effect.gen(function* () {
          const account = yield* input.kind === "write" || input.kind === "adopt"
            ? verified
            : ownership;
          const record = yield* recordOf(environmentId);
          const folder = folderOf(environmentId);
          const listed = yield* onBoat;
          const sandbox = listed?.sandboxes.get(environmentId);
          const link = (yield* links.stored).find((entry) => entry.environmentId === environmentId);
          if (
            !account ||
            account.owner !== origin.owner ||
            !origin.sandboxId ||
            (origin.address &&
              (!URL.canParse(origin.address) ||
                !new URL(origin.address).hostname.endsWith(".on.boat.dev"))) ||
            (link && !leadsTo(link, record?.address ?? origin.address)) ||
            environmentId === ownId ||
            foreignFolders.has(folder) ||
            (!sandbox && listed?.environmentIds.has(environmentId)) ||
            (sandbox && (sandbox.id !== origin.sandboxId || sandbox.access !== "owner")) ||
            (record?.sandboxId && record.sandboxId !== origin.sandboxId) ||
            (record?.origin && record.origin.owner !== origin.owner) ||
            (record?.copy && record.copy.threadId !== threadId) ||
            record?.forgotten ||
            record?.deleted.some((note) => note.threadId === threadId)
          )
            return yield* new StorageMismatch();
          const reply = { owner: account.owner };
          if (input.kind === "adopt") {
            if (!record?.copy || record.origin?.owner !== account.owner)
              return yield* new StorageMismatch();
            yield* save({ ...record, storageHost: input.storageHost });
            return { ...reply, received: record.copy.copyId };
          }
          if (input.kind === "delete" || input.kind === "settle") {
            if (!record?.copy || record.origin?.owner !== account.owner)
              return yield* new StorageMismatch();
            if (input.kind === "delete") {
              const { settlement: _, ...remaining } = record;
              yield* save({
                ...remaining,
                copy: null,
                deleted: yield* withNote(record.deleted, threadId),
              });
              yield* removeFiles(folder, null);
            } else {
              if (
                input.settlement.threadId !== threadId ||
                input.settlement.copyId !== record.copy.copyId
              )
                return yield* new StorageMismatch();
              if (!record.settlement || record.settlement.at < input.settlement.at)
                yield* save({ ...record, settlement: input.settlement });
            }
            return reply;
          }
          const copy = yield* receive(git, folder, input, record?.copy ?? null);
          if (!copy || input.kind === "write") return reply;
          const { settlement: prior, ...remaining } = record ?? {};
          // A starter can settle a conversation it hasn't received yet. Another keeper may have only an older copy.
          const waiting =
            prior?.threadId === threadId && prior.copyId && prior.copyId !== record?.copy?.copyId;
          const local = waiting || prior?.copyId === copy.copyId ? prior : undefined;
          const remote = input.settlement?.copyId === copy.copyId ? input.settlement : undefined;
          const settlement = remote && (!local || remote.at > local.at) ? remote : local;
          yield* save({
            ...remaining,
            version: 1,
            environmentId,
            origin,
            storageHost: ownId,
            sandboxId: origin.sandboxId,
            address: record?.address ?? origin.address,
            copy,
            look: null,
            deleted: record?.deleted ?? [],
            ...(settlement && { settlement }),
            ...(input.copy.diskKeptUntil && { diskKeptUntil: input.copy.diskKeptUntil }),
            seen:
              input.copy.disk === "kept"
                ? NOT_SEEN
                : { freshness: "unknown", unknownBecause: "not-found", disk: input.copy.disk },
          });
          yield* removeFiles(folder, copy).pipe(Effect.ignore({ log: true }));
          return { ...reply, received: copy.copyId };
        }),
      )
      .pipe(
        Effect.provideContext(context),
        Effect.mapError((cause) => new BoatThreadCopyError({ environmentId, cause })),
      );
  });

  return BoatThreadCopies.of({
    syncStorage,
    deletionOrigin,
    setSettlement,
    readWorkChunk,
    changes: Stream.unwrap(
      Effect.as(
        Deferred.await(loaded),
        SubscriptionRef.changes(records).pipe(
          Stream.merge(SubscriptionRef.changes(askedAt)),
          Stream.merge(SubscriptionRef.changes(halt)),
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
          Stream.mapEffect(() => readState(BOAT_LISTED_COPIES)),
          Stream.changes,
        ),
      ),
    ),
    read: Effect.andThen(verifyStorage, readState(Infinity)),
    remove,
    forget,
    threadOf: Effect.fn("BoatThreadCopies.threadOf")(function* (environmentId) {
      yield* Deferred.await(loaded);
      const record = yield* recordOf(environmentId);
      return (
        record?.forgotten?.threadId ??
        record?.copy?.threadId ??
        foreignFolders.get(folderOf(environmentId)) ??
        null
      );
    }),
    follow,
    takeWork,
    get: Effect.fn("BoatThreadCopies.get")(function* (input) {
      yield* Deferred.await(loaded);
      const halted = yield* readHalt;
      return yield* fileOf(
        yield* recordOf(input.environmentId),
        input,
        halted ?? (yield* reasonFor(input.environmentId)),
      );
    }),
    answersFor: Effect.fn("BoatThreadCopies.answersFor")(function* (environmentId) {
      if (environmentId === ownId) return false;
      yield* Deferred.await(loaded);
      const isVm = Effect.gen(function* () {
        return (
          (yield* recordOf(environmentId)) !== undefined ||
          foreignFolders.has(folderOf(environmentId)) ||
          (yield* onBoat)?.environmentIds.has(environmentId) === true
        );
      });
      const link = yield* Effect.option(links.get(environmentId));
      if (Option.isNone(link)) return false;
      if (Option.isNone(link.value) && !(yield* isVm)) {
        // In its own fiber, because others can wait for the same answer.
        const list = yield* Effect.forkIn(Effect.exit(vms.read), scope);
        yield* Effect.timeoutOption(Fiber.join(list), LIST_WAIT);
      }
      if (!(yield* isVm)) return false;
      if (Option.isNone(link.value)) return true;
      const record = yield* recordOf(environmentId);
      const sandbox = (yield* onBoat)?.sandboxes.get(environmentId);
      const address = record?.address ?? (sandbox ? addressOf(sandbox) : null);
      return leadsTo(link.value.value, address);
    }),
    noteUnreadable,
    isAsleep: Effect.fn("BoatThreadCopies.isAsleep")((environmentId) =>
      Effect.map(onBoat, (list) => {
        const sandbox = list?.sandboxes.get(environmentId);
        return sandbox !== undefined && BoatThreadVms.powerOf(sandbox) === "asleep";
      }),
    ),
    forcedStops: SubscriptionRef.changes(records).pipe(
      Stream.map((all) =>
        [...all.values()].flatMap(({ environmentId, lossyStop }) =>
          lossyStop === undefined ? [] : [{ environmentId, stopId: lossyStop }],
        ),
      ),
      Stream.changes,
    ),
    awaitWake: Effect.fn("BoatThreadCopies.awaitWake")((environmentId) =>
      vms.onBoat.pipe(
        Stream.map((list) => {
          const sandbox = list?.sandboxes.get(environmentId);
          return sandbox !== undefined && BoatThreadVms.powerOf(sandbox) === "awake";
        }),
        Stream.filter((isOn) => isOn),
        Stream.runHead,
        Effect.asVoid,
      ),
    ),
  });
});

/** What one client gets of `changes`. It has the list of copies only when that changed. */
export const updatesOf = <E, R>(changes: Stream.Stream<BoatThreadCopiesState, E, R>) =>
  changes.pipe(
    Stream.mapAccum(
      (): BoatThreadCopiesState["copies"] | null => null,
      (before, { copies, ...rest }) => [
        copies,
        [before !== null && Equal.equals(before, copies) ? rest : { ...rest, copies }],
      ],
    ),
  );

export const layer = Layer.effect(BoatThreadCopies, make);
