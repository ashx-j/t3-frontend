import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import type { BoatLocalWork, BoatLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import type { BoatDeleteThreadInput } from "@t3tools/contracts/boat/threadDelete";
import {
  BOAT_SEND_TEXT_START_MAX_CHARS,
  BoatThreadSendError,
  type BoatDiscardSendInput,
  type BoatDiscardSendResult,
  type BoatKeptLaunch,
  type BoatRetrySendInput,
  type BoatThreadSend,
  type BoatThreadSendFailure,
} from "@t3tools/contracts/boat/threadSend";
import type { BoatStartThreadVmInput, BoatThreadVm } from "@t3tools/contracts/boat/threadVm";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { truncate } from "@t3tools/shared/String";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as LocalWork from "./LocalWork.ts";
import * as ThreadDelivery from "./ThreadDelivery.ts";
import { ThreadDeliveryError } from "./VmClient.ts";
import {
  decodeThreadSendRecord,
  encodeKeptLaunch,
  encodeThreadSendRecord,
  SENDS_FOLDER,
  UNFINISHED_PREFIX,
  uploadOf,
  type ThreadSendRecord,
} from "./ThreadSendRecord.ts";

const RECORD_FILE = "send.json";
const ATTACHMENTS = "attachments";
const BUNDLE_FILE = "local-work.bundle";

/** How many sent ones clients see. */
const MAX_LISTED_SENT = 100;
/** How long a repeated call is recognised. The VM recognises it too, unless somebody deleted it. */
const REMEMBERED_FOR_MS = Duration.toMillis(Duration.days(30));
/** How long the message of a discarded one can still be fetched. */
const TAKE_BACK_FOR_MS = Duration.toMillis(Duration.days(1));
/** From the first failure of a VM that stops answering, or of a Boat that is away. */
const KEEP_TRYING_FOR_MS = Duration.toMillis(Duration.minutes(10));
const MAX_PAUSE_SECONDS = 30;
/** The sign-in on the VM has to last for the uploads. This assumes 2 Mbit/s. */
const SIGN_IN_MINUTES = 5;
const UPLOAD_BYTES_PER_MINUTE = 15_000_000;

type SendInput = BoatStartThreadVmInput & {
  readonly launch: BoatKeptLaunch;
  /** For a launch without a model. It can change under a repeated call, which stays the same send. */
  readonly defaultModel?: ModelSelection;
  readonly localWork?: BoatLocalWorkInput;
  /**
   * The base of the local work for a launch that names none. A repeated call may have another one,
   * as T3 Code renames a thread's branch.
   */
  readonly localBase?: string | undefined;
};
type PackedLocalWork = Effect.Success<ReturnType<LocalWork.LocalWork["Service"]["pack"]>>;
type Payload = NonNullable<ThreadSendRecord["payload"]>;

interface Send {
  readonly record: ThreadSendRecord;
  /** The VM is ready, or this server only waits for it to wake. */
  readonly delivering: boolean;
}

interface Packing {
  readonly input: SendInput;
  readonly fiber: Fiber.Fiber<PackedLocalWork, BoatThreadSendError>;
}

/** Keeps the first message of a cloud thread on this server's disk until the thread's VM has it. */
export class BoatThreadSends extends Context.Service<
  BoatThreadSends,
  {
    /** The VMs and the sends together, so that one change on a VM reaches clients once. */
    readonly changes: Stream.Stream<Pick<BoatCloudState, "threadVms" | "sends" | "packing">>;
    /**
     * Returns once everything is on disk. The rest goes on without the caller, also after a
     * restart. `changes` has the progress.
     */
    readonly send: (input: SendInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly retry: (input: BoatRetrySendInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly discard: (
      input: BoatDiscardSendInput,
    ) => Effect.Effect<BoatDiscardSendResult, BoatThreadSendError>;
    /** Sends, or tries a failed send again, and waits for its end. Null means that the VM has it. */
    readonly deliver: (
      input: SendInput,
    ) => Effect.Effect<BoatThreadSendFailure | null, BoatThreadSendError>;
    /** What an accepted send took along, or null when it did not ask for that. */
    readonly localWorkOf: (threadId: ThreadId) => Effect.Effect<BoatLocalWork | null>;
    /** The thread that this server started the VM for. Null when it does not know of one. */
    readonly threadOf: (environmentId: EnvironmentId) => Effect.Effect<ThreadId | null>;
    /**
     * Drops the message of a thread that the user deletes, whether or not the VM has it. `removeVm`
     * runs first, while nothing is delivered. When that fails, the send goes on.
     */
    readonly end: <E>(
      input: BoatDeleteThreadInput,
      removeVm: Effect.Effect<void, E>,
    ) => Effect.Effect<void, E | BoatThreadSendError>;
  }
>()("t3/boat/BoatThreadSends") {}

type PlainReason = "discarded" | "may-be-sent" | "not-found" | "not-saved" | "other-send" | "sent";
const failed = (reason: PlainReason) => new BoatThreadSendError({ failure: { reason } });

/** Whether the same call can work a little later, without the user doing something. */
const isPassing = (failure: BoatThreadSendFailure) =>
  failure.reason === "no-answer" ||
  failure.reason === "timed-out" ||
  (failure.reason === "boat" &&
    ["unreachable", "unexpected-answer", "limit-reached"].includes(failure.problem.reason));

/** For a client that may read threads but not see files. */
export const withoutFileNames = (sends: ReadonlyArray<BoatThreadSend>) =>
  sends.map((send) => ({
    ...send,
    localWork: send.localWork && {
      ...send.localWork,
      checkout: null,
      untrackedPaths: [],
      leftBehind: {
        ...send.localWork.leftBehind,
        ignoredPaths: [],
        lfsPaths: [],
        submodulePaths: [],
      },
    },
  }));

function askedLocalWork({ localWork }: Payload) {
  if (localWork === undefined) return;
  const { branch: _branch, start: _start, ...asked } = localWork;
  return { localWork: asked };
}

/** As the server stores an upload, which gives an SVG its suffix. */
const withStoredName = (attachment: ChatAttachment): ChatAttachment =>
  attachment.type === "file" && isSvgAttachment(attachment) && !/\.svg$/i.test(attachment.name)
    ? { ...attachment, name: `${attachment.name}.svg` }
    : attachment;

/** The ones it came with may be gone by now, and none may change under a repeated call. */
function withNewUploads(launch: BoatKeptLaunch): BoatKeptLaunch {
  const { context, ...message } = launch.initialMessage;
  const attachments = message.attachments.map((attachment) => ({
    ...attachment,
    id: ChatAttachmentId.make(
      createPendingAttachmentId(
        attachment.type === "file" ? attachmentFileExtension(attachment.name) : undefined,
      ),
    ),
  }));
  const remapped = remapComposerContextAttachments(context, message.attachments, attachments);
  return {
    ...launch,
    initialMessage: { ...message, attachments, ...(remapped && { context: remapped }) },
  };
}

function listed(
  { record, delivering }: Send,
  threadVms: ReadonlyArray<BoatThreadVm>,
): BoatThreadSend | undefined {
  const {
    version: _version,
    fingerprint: _fingerprint,
    replacedVms: _replacedVms,
    leftBranches: _leftBranches,
    payload: _payload,
    state,
    ...send
  } = record;
  switch (state.phase) {
    case "discarded":
      return undefined;
    case "failed":
      return { ...send, state };
    case "sent":
      return {
        ...send,
        state: { phase: "sent", sentAt: DateTime.formatIso(DateTime.makeUnsafe(state.at)) },
      };
    case "pending": {
      if (delivering) return { ...send, state: { phase: "delivering" } };
      const phase = threadVms.find((vm) => vm.environmentId === send.environmentId)?.state.phase;
      const vm = phase === "booting" || phase === "cloning" ? phase : "starting";
      return { ...send, state: { phase: "waiting", vm } };
    }
  }
}

/** Without the sent ones that are old, and those whose VM Boat no longer has. */
function shown(
  all: ReadonlyMap<ThreadId, Send>,
  onBoat: Stream.Success<BoatThreadVms.BoatThreadVms["Service"]["onBoat"]>,
): ReadonlyArray<Send> {
  const sentAt = ({ record: { state } }: Send) => (state.phase === "sent" ? state.at : Infinity);
  const isGone = (send: Send) =>
    onBoat !== null &&
    onBoat.at > sentAt(send) &&
    !onBoat.environmentIds.has(send.record.environmentId);
  const sends = [...all.values()].filter((send) => !isGone(send));
  const sent = sends.filter(({ record }) => record.state.phase === "sent");
  const hidden = new Set(sent.toSorted((a, b) => sentAt(b) - sentAt(a)).slice(MAX_LISTED_SENT));
  return sends.filter((send) => !hidden.has(send));
}

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const agentFiles = yield* AgentFiles.AgentFiles;
  const localWork = yield* LocalWork.LocalWork;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<
    HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
  >();
  const scope = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  /** One at a time, so two threads cannot take one VM. */
  const accepting = yield* Semaphore.make(1);
  const deliveries = yield* FiberMap.make<ThreadId, void, never>();
  const loaded = yield* Deferred.make<void>();
  const sends = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, Send>>(new Map());
  const packing = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, Packing>>(new Map());
  /** A client whose connection drops while the message is packed sends it again under the same id. */
  const cancelledCommands = new Set<string>();

  const root = path.join(stateDir, SENDS_FOLDER);
  const hash = (text: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(text))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  const folderOf = (threadId: ThreadId) =>
    hash(threadId).pipe(Effect.map((name) => path.join(root, name)));

  const put = (threadId: ThreadId, change: (send: Send) => Send) =>
    SubscriptionRef.update(sends, (current) => {
      const send = current.get(threadId);
      return send === undefined ? current : new Map(current).set(threadId, change(send));
    });
  const drop = (threadId: ThreadId) =>
    SubscriptionRef.update(sends, (current) => {
      const next = new Map(current);
      next.delete(threadId);
      return next;
    });

  const write = Effect.fn("BoatThreadSends.write")(function* (
    folder: string,
    record: ThreadSendRecord,
  ) {
    yield* writeFileStringAtomically({
      filePath: path.join(folder, RECORD_FILE),
      contents: yield* encodeThreadSendRecord(record),
    });
  }, Effect.provide(context));

  const save = Effect.fn("BoatThreadSends.save")(function* (record: ThreadSendRecord) {
    yield* write(yield* folderOf(record.threadId), record);
    yield* put(record.threadId, (send) => ({ ...send, record }));
  }, Effect.uninterruptible);

  const remove = Effect.fn("BoatThreadSends.remove")(function* (threadId: ThreadId) {
    const folder = yield* folderOf(threadId);
    // The record goes first. A folder without one is a leftover, which the next start removes.
    yield* fs.remove(path.join(folder, RECORD_FILE), { force: true });
    yield* fs.remove(folder, { recursive: true, force: true });
    yield* drop(threadId);
  }, Effect.uninterruptible);

  /** Keeps only what recognises a repeated call. */
  const forgetMessage = Effect.fn("BoatThreadSends.forgetMessage")(function* (
    record: ThreadSendRecord,
  ) {
    yield* save({ ...record, payload: null, textStart: null, attachments: [] });
    yield* fs
      .remove(path.join(yield* folderOf(record.threadId), ATTACHMENTS), {
        recursive: true,
        force: true,
      })
      .pipe(Effect.ignore({ log: true }));
  }, Effect.uninterruptible);

  const markSent = (record: ThreadSendRecord) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((at) => forgetMessage({ ...record, state: { phase: "sent", at } })),
    );

  const current = (threadId: ThreadId) =>
    SubscriptionRef.get(sends).pipe(Effect.map((all) => all.get(threadId)?.record));

  /** Only with the send's lock. What fails is tried again each hour. */
  const removeReplacedVms = Effect.fn("BoatThreadSends.removeReplacedVms")(function* (
    threadId: ThreadId,
  ) {
    const record = yield* current(threadId);
    if (record?.state.phase !== "sent" && record?.state.phase !== "discarded") return;
    const { replacedVms, ...rest } = record;
    if (replacedVms === undefined) return;
    const left = yield* Effect.filter(replacedVms, (environmentId) =>
      vms.remove(environmentId).pipe(
        Effect.as(false),
        Effect.catch((cause) =>
          Effect.logWarning("Could not delete a VM that a new one replaced", { cause }).pipe(
            Effect.as(true),
          ),
        ),
      ),
    );
    yield* save(left.length === 0 ? rest : { ...rest, replacedVms: left });
  });
  const removeReplacedVmsLater = (threadId: ThreadId) =>
    locks
      .withLock(threadId, removeReplacedVms(threadId))
      .pipe(Effect.ignore({ log: true }), Effect.forkIn(scope));

  const signIn = (
    { environmentId, projectId }: ThreadSendRecord,
    { launch, localWork }: Payload,
    repairs: boolean,
    bundleBytes = 0,
    changesSettings = false,
  ) => {
    const bytes = launch.initialMessage.attachments.reduce(
      (sum, file) => sum + file.sizeBytes,
      bundleBytes,
    );
    return vms.signIn({
      environmentId,
      projectId,
      repairs,
      ttlMinutes: SIGN_IN_MINUTES + Math.ceil(bytes / UPLOAD_BYTES_PER_MINUTE),
      branch:
        localWork?.branch ?? launch.workspaceStrategy.baseRef?.replace(/^origin\//, "") ?? null,
      changesSettings,
    });
  };

  const readBundle = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(({ size }) => ({ sizeBytes: Number(size), read: fs.readFile(file) })),
      Effect.tapError((cause) => Effect.logError("Could not read saved local work", { cause })),
      Effect.mapError(
        () =>
          new ThreadDeliveryError({
            failure: { reason: "refused", message: "The saved local work can no longer be read." },
          }),
      ),
    );

  const attempt = Effect.fn("BoatThreadSends.attempt")(function* (
    record: ThreadSendRecord,
    payload: Payload,
    asked: boolean,
  ) {
    const { environmentId, projectId, threadId } = record;
    const { driver, launch, launched } = payload;
    // A VM that may have the message is only woken. A start could fork a second one.
    if (!launched) yield* vms.ready({ environmentId, projectId });
    yield* put(threadId, (send) => ({ ...send, delivering: true }));
    const folder = yield* folderOf(threadId);
    const bundle = payload.localWork?.start?.hasBundle
      ? yield* readBundle(path.join(folder, ATTACHMENTS, BUNDLE_FILE))
      : null;
    // A repair can lose the thread's work, so only the user decides on one. A VM without a thread
    // has none.
    const needsSettings = !launched && (yield* agentFiles.needsSettings(environmentId));
    const session = yield* signIn(
      record,
      payload,
      asked || !launched,
      bundle?.sizeBytes,
      needsSettings,
    );
    yield* ThreadDelivery.deliver({
      session,
      handOverSettings: (client) =>
        needsSettings
          ? agentFiles.handOverSettings({
              sandboxId: session.sandboxId,
              environmentId,
              projectId,
              // By the sign-in.
              isProjectConfirmed: true,
              connect: Effect.succeed(client),
            })
          : Effect.void,
      projectId,
      launch,
      driver,
      files: launch.initialMessage.attachments.map((attachment, index) => ({
        attachment,
        read: fs.readFile(path.join(folder, ATTACHMENTS, String(index))),
      })),
      localWork: {
        branch: payload.localWork?.branch ?? null,
        start: payload.localWork?.start ?? null,
        bundle: bundle && {
          attachment: {
            type: "file",
            id: ChatAttachmentId.make("local-work"),
            name: BUNDLE_FILE,
            mimeType: "application/octet-stream",
            sizeBytes: bundle.sizeBytes,
          },
          read: bundle.read,
        },
        formerBranches: payload.followsDiscarded?.branches ?? null,
      },
      beforeLaunch: save({ ...record, payload: { ...payload, launched: true } }).pipe(
        Effect.tapError((cause) => Effect.logError("Could not save a send", { cause })),
        Effect.mapError(() => new ThreadDeliveryError({ failure: { reason: "no-answer" } })),
      ),
    });
    // Before the sign-in ends, which takes another command on the VM.
    yield* markSent((yield* current(threadId)) ?? record).pipe(Effect.orDie);
  }, Effect.scoped);

  const fail = Effect.fn("BoatThreadSends.fail")(function* (
    threadId: ThreadId,
    failure: BoatThreadSendFailure,
  ) {
    yield* Effect.logWarning("A cloud thread's first message was not delivered", {
      threadId,
      reason: failure.reason,
    });
    const record = yield* current(threadId);
    if (record?.payload == null || record.state.phase !== "pending") return;
    // The VM does not have the thread, so another command cannot send the message twice. The first
    // one's refusal stays on the VM, which would repeat it.
    const payload =
      failure.reason === "refused" ||
      failure.reason === "model-unavailable" ||
      failure.reason === "agent-unavailable"
        ? {
            ...record.payload,
            launched: false,
            launch: {
              ...record.payload.launch,
              commandId: CommandId.make(`boat-send:${yield* random.uuidV4()}`),
            },
          }
        : record.payload;
    const next = { ...record, payload, state: { phase: "failed" as const, failure } };
    yield* save(next).pipe(
      Effect.catch((cause) =>
        Effect.logError("Could not save a failed send", { cause }).pipe(
          Effect.andThen(put(threadId, (send) => ({ ...send, record: next }))),
        ),
      ),
    );
  });

  const run = Effect.fn("BoatThreadSends.run")(
    function* (threadId: ThreadId, asked: boolean) {
      let failedAt: number | undefined;
      for (let tries = 0; ; tries++) {
        const record = yield* current(threadId);
        if (record?.payload == null || record.state.phase !== "pending") return;
        const result = yield* Effect.result(attempt(record, record.payload, asked));
        if (Result.isSuccess(result)) {
          yield* removeReplacedVmsLater(threadId);
          return;
        }
        const error = result.failure;
        const { failure } = error;
        const canPass =
          isPassing(failure) || (error._tag === "ThreadDeliveryError" && error.canPass === true);
        const now = yield* Clock.currentTimeMillis;
        failedAt ??= now;
        if (!canPass || now - failedAt > KEEP_TRYING_FOR_MS) {
          return yield* fail(threadId, failure);
        }
        yield* Effect.sleep(Duration.seconds(Math.min(2 ** tries, MAX_PAUSE_SECONDS)));
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchDefect((cause) =>
          Effect.logError("The delivery of a cloud thread's first message broke", { cause }).pipe(
            Effect.andThen(fail(threadId, { reason: "no-answer" })),
          ),
        ),
        Effect.provide(context),
      ),
  );
  /** `asked` is true for a try that the user asked for. */
  const deliverInBackground = (threadId: ThreadId, asked = false) =>
    FiberMap.run(deliveries, threadId, run(threadId, asked)).pipe(Effect.asVoid);

  /** The file on this server, once a VM can take it. */
  const checkAttachment = Effect.fnUntraced(function* (attachment: ChatAttachment) {
    const { name } = attachment;
    const file = resolveAttachmentPath({ attachmentsDir, attachment });
    const size = file === null ? Option.none() : yield* fs.stat(file).pipe(Effect.option);
    if (
      file === null ||
      Option.isNone(uploadOf(attachment)) ||
      !Option.exists(size, (info) => Number(info.size) === attachment.sizeBytes)
    ) {
      return yield* new BoatThreadSendError({
        failure: { reason: "attachment-unavailable", name },
      });
    }
    // Boat's address is not a direct one, and T3 Code takes larger files only on those.
    if (attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      return yield* new BoatThreadSendError({ failure: { reason: "attachment-too-large", name } });
    }
    return file;
  });

  const syncFile = (file: string) =>
    fs.open(file, { flag: "r+" }).pipe(
      Effect.flatMap((open) => open.sync),
      Effect.scoped,
    );

  /** Fills a folder under another name and renames it, so a folder with a record is complete. */
  const store = Effect.fn("BoatThreadSends.store")(function* (
    record: ThreadSendRecord,
    files: ReadonlyArray<string>,
    bundle: string | null,
  ) {
    const folder = path.join(root, `${UNFINISHED_PREFIX}${yield* random.uuidV4()}`);
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(folder, ATTACHMENTS), { recursive: true, mode: 0o700 });
      yield* Effect.forEach(files, (file, index) =>
        Effect.gen(function* () {
          const copy = path.join(folder, ATTACHMENTS, String(index));
          yield* fs.copyFile(file, copy);
          yield* syncFile(copy);
        }),
      );
      if (bundle !== null) {
        yield* syncFile(bundle);
        yield* fs.rename(bundle, path.join(folder, ATTACHMENTS, BUNDLE_FILE));
      }
      yield* write(folder, record);
      const target = yield* folderOf(record.threadId);
      // An earlier message of this thread, which was discarded.
      yield* fs.remove(target, { recursive: true, force: true });
      yield* fs.rename(folder, target);
      // Keeps the rename through a power cut. Windows cannot sync a folder.
      yield* fs.open(root, { flag: "r" }).pipe(
        Effect.flatMap((directory) => directory.sync),
        Effect.scoped,
        Effect.ignore,
      );
    }).pipe(
      Effect.onError(() =>
        fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore({ log: true })),
      ),
    );
  });

  const forgetOld = Effect.fn("BoatThreadSends.forgetOld")(function* (threadId: ThreadId) {
    const record = yield* current(threadId);
    if (record?.state.phase !== "sent" && record?.state.phase !== "discarded") return;
    const age = (yield* Clock.currentTimeMillis) - record.state.at;
    const isDiscarded = record.state.phase === "discarded";
    // The user can send the message to the same VM much later.
    const isNeeded =
      record.state.phase === "sent" ||
      record.state.mayHaveArrived ||
      record.leftBranches !== undefined;
    if (age > (isNeeded ? REMEMBERED_FOR_MS : TAKE_BACK_FOR_MS)) return yield* remove(threadId);
    if (isDiscarded && age > TAKE_BACK_FOR_MS && record.payload !== null) {
      yield* forgetMessage(record);
    }
    yield* removeReplacedVms(threadId);
  });
  const forgetAllOld = SubscriptionRef.get(sends).pipe(
    Effect.flatMap((all) =>
      Effect.forEach(
        [...all.keys()],
        (threadId) =>
          locks.withLock(threadId, forgetOld(threadId)).pipe(Effect.ignore({ log: true })),
        { discard: true },
      ),
    ),
  );

  /** Whether the same send is there already. Fails for ids that another one has. */
  const isAccepted = Effect.fnUntraced(function* (
    { environmentId, launch: { threadId } }: SendInput,
    fingerprint: string,
  ) {
    for (const { record } of (yield* SubscriptionRef.get(sends)).values()) {
      const isReplacedVm = record.replacedVms?.includes(environmentId) === true;
      if (record.threadId !== threadId && record.environmentId !== environmentId && !isReplacedVm) {
        continue;
      }
      const isSame = record.fingerprint === fingerprint;
      if (record.state.phase !== "discarded") {
        if (isSame) return true;
        return yield* failed("other-send");
      }
      if (isSame) return yield* failed("discarded");
      if (record.state.mayHaveArrived || isReplacedVm) return yield* failed("may-be-sent");
    }
    return false;
  });

  /** In a fiber of its own, because only a discard may stop it, and not a client that leaves. */
  const pack = Effect.fn("BoatThreadSends.pack")(function* (
    input: SendInput,
    { includeUncommitted }: BoatLocalWorkInput,
  ) {
    const { environmentId, projectId } = input;
    const fiber = yield* localWork
      .pack({
        projectId,
        baseRef: input.launch.workspaceStrategy.baseRef ?? input.localBase ?? null,
        includeUncommitted,
      })
      .pipe(Effect.interruptible, Effect.forkScoped);
    yield* SubscriptionRef.update(packing, (all) =>
      new Map(all).set(environmentId, { input, fiber }),
    );
    // Ends with the send, so that a client sees the message in one of the two lists all the time.
    yield* Effect.addFinalizer(() =>
      SubscriptionRef.update(
        packing,
        (all) => new Map([...all].filter(([, entry]) => entry.fiber !== fiber)),
      ),
    );
    const exit = yield* Fiber.await(fiber);
    return Exit.hasInterrupts(exit) ? yield* failed("discarded") : yield* exit;
  });

  const stopPacking = Effect.fn("BoatThreadSends.stopPacking")(function* (
    environmentId: EnvironmentId,
  ) {
    const entry = (yield* SubscriptionRef.get(packing)).get(environmentId);
    if (entry === undefined) return yield* failed("not-found");
    const { launch, localWork } = entry.input;
    cancelledCommands.add(launch.commandId);
    yield* Fiber.interrupt(entry.fiber);
    if (!Exit.hasInterrupts(yield* Fiber.await(entry.fiber))) {
      cancelledCommands.delete(launch.commandId);
      return yield* failed("not-found");
    }
    return { launch, mayHaveArrived: false, ...(localWork && { localWork }) };
  });

  const accept = Effect.fn("BoatThreadSends.accept")(function* (input: SendInput) {
    const { environmentId, projectId } = input;
    const fingerprint = yield* encodeKeptLaunch(input.launch).pipe(
      Effect.flatMap((text) => {
        const parts = [environmentId, projectId, text];
        const { localWork } = input;
        if (localWork !== undefined) parts.push(`local-work:${localWork.includeUncommitted}`);
        return hash(parts.join("\n"));
      }),
      Effect.mapError(() => failed("not-saved")),
    );
    if (yield* isAccepted(input, fingerprint)) return;
    if (cancelledCommands.has(input.launch.commandId)) return yield* failed("discarded");
    // Can take a minute, so other threads' sends do not wait for it.
    const packed = input.localWork === undefined ? null : yield* pack(input, input.localWork);
    yield* accepting.withPermit(finishAccept(input, fingerprint, packed));
  }, Effect.scoped);

  const finishAccept = Effect.fn("BoatThreadSends.finishAccept")(function* (
    input: SendInput,
    fingerprint: string,
    packed: PackedLocalWork | null,
  ) {
    if (yield* isAccepted(input, fingerprint)) return;
    const { environmentId, projectId } = input;
    const { threadId } = input.launch;
    const { text } = input.launch.initialMessage;
    const attachments = input.launch.initialMessage.attachments.map(withStoredName);
    const { workspaceStrategy } = input.launch;
    // A user who takes the message back gets only the launch, which has to name the branch.
    const baseRef = workspaceStrategy.baseRef ?? input.localBase ?? packed?.branch ?? undefined;
    const launch = {
      ...input.launch,
      modelSelection: input.launch.modelSelection ?? input.defaultModel ?? null,
      workspaceStrategy: { ...workspaceStrategy, ...(baseRef !== undefined && { baseRef }) },
      initialMessage: { ...input.launch.initialMessage, attachments },
    };
    const files = yield* Effect.forEach(attachments, checkAttachment);
    const instanceId = launch.modelSelection?.instanceId;
    const driver =
      (yield* providers.getProviders).find((provider) => provider.instanceId === instanceId)
        ?.driver ?? null;
    const isRepeat = (yield* current(threadId)) !== undefined;
    const leftBranches = [...(yield* SubscriptionRef.get(sends)).values()].flatMap(({ record }) =>
      record.environmentId === environmentId ? (record.leftBranches ?? []) : [],
    );
    const record: ThreadSendRecord = {
      version: 1,
      fingerprint,
      environmentId,
      projectId,
      threadId,
      title: launch.title,
      // `truncate` adds three dots.
      textStart: truncate(text, BOAT_SEND_TEXT_START_MAX_CHARS - 3),
      attachments: attachments.map(({ name, sizeBytes }) => ({ name, sizeBytes })),
      createdAt: DateTime.formatIso(yield* DateTime.now),
      modelSelection: launch.modelSelection,
      runtimeMode: launch.runtimeMode,
      group: launch.group ?? null,
      localWork: packed?.sent ?? null,
      state: { phase: "pending" },
      payload: {
        launch,
        driver,
        launched: false,
        ...(packed &&
          input.localWork && {
            localWork: { ...input.localWork, branch: packed.branch, start: packed.start },
          }),
        ...((isRepeat || leftBranches.length > 0) && {
          followsDiscarded: { branches: [...new Set(leftBranches)] },
        }),
      },
    };
    yield* store(record, files, packed?.start?.hasBundle ? packed.bundlePath : null).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Could not save a cloud thread's message", { cause }),
      ),
      Effect.mapError(() => failed("not-saved")),
    );
    yield* SubscriptionRef.update(sends, (current) =>
      new Map(current).set(threadId, { record, delivering: false }),
    );
    yield* deliverInBackground(threadId);
  });

  const send = Effect.fn("BoatThreadSends.send")(function* (input: SendInput) {
    yield* Deferred.await(loaded);
    // A client that leaves cancels its call, and must not leave half a send behind.
    yield* locks.withLock(input.launch.threadId, accept(input)).pipe(Effect.uninterruptible);
  });

  /** Runs `use` on the VM's send that is not sent, with no other change to it. */
  const withSend = Effect.fnUntraced(function* <A>(
    { environmentId, threadId }: BoatDiscardSendInput,
    use: (record: ThreadSendRecord) => Effect.Effect<A, BoatThreadSendError>,
  ) {
    yield* Deferred.await(loaded);
    const find = SubscriptionRef.get(sends).pipe(
      Effect.map((all) => {
        const found = [...all.values()]
          .map(({ record }) => record)
          .filter(
            (record) =>
              record.environmentId === environmentId &&
              (threadId === undefined || record.threadId === threadId),
          );
        // Another thread can have taken the VM of a discarded one.
        return Option.fromNullishOr(
          found.find(({ state }) => state.phase !== "discarded") ?? found[0],
        );
      }),
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed("not-found")),
    );
    return yield* locks.withLock(
      (yield* find).threadId,
      Effect.gen(function* () {
        const record = yield* find;
        if (record.state.phase === "sent") return yield* failed("sent");
        return yield* use(record);
      }),
    );
  });

  const tryAgain = Effect.fn("BoatThreadSends.tryAgain")(function* (
    input: BoatRetrySendInput,
    asked: boolean,
  ) {
    yield* withSend(input, (record) =>
      Effect.gen(function* () {
        const { payload, state } = record;
        if (state.phase === "discarded") return yield* failed("discarded");
        if (state.phase !== "failed" || payload === null) return;
        const environmentId = input.newEnvironmentId ?? record.environmentId;
        const isMoved = environmentId !== record.environmentId;
        const replacedVms = [
          ...(record.replacedVms ?? []),
          ...(isMoved ? [record.environmentId] : []),
        ];
        if (isMoved) {
          if (payload.launched) return yield* failed("may-be-sent");
          const all = [...(yield* SubscriptionRef.get(sends)).values()];
          const isTaken = all.some(
            (other) =>
              other.record.environmentId === environmentId ||
              other.record.replacedVms?.includes(environmentId),
          );
          if (isTaken) {
            return yield* failed("other-send");
          }
        }
        yield* put(record.threadId, (send) => ({ ...send, delivering: payload.launched }));
        yield* save({
          ...record,
          environmentId,
          ...(replacedVms.length > 0 && { replacedVms }),
          state: { phase: "pending" },
        }).pipe(Effect.mapError(() => failed("not-saved")));
        yield* deliverInBackground(record.threadId, asked);
      }).pipe(Effect.uninterruptible),
    );
  });
  const retry = (input: BoatRetrySendInput) => tryAgain(input, true);

  /** Copies a message's files to the uploads its launch names. Leaves none if they or `finish` fail. */
  const putBack = Effect.fn("BoatThreadSends.putBack")(function* (
    threadId: ThreadId,
    { initialMessage }: BoatKeptLaunch,
    finish: ReturnType<typeof save> | Effect.Effect<void> = Effect.void,
  ) {
    const files = initialMessage.attachments.map((attachment) =>
      resolveAttachmentPath({ attachmentsDir, attachment }),
    );
    const folder = yield* folderOf(threadId);
    const now = yield* DateTime.nowAsDate;
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* Effect.forEach(files, (file, index) =>
      file === null
        ? Effect.void
        : fs
            .copyFile(path.join(folder, ATTACHMENTS, String(index)), file)
            .pipe(Effect.andThen(fs.utimes(file, now, now))),
    ).pipe(
      Effect.andThen(finish),
      Effect.tapError((cause) =>
        Effect.logError("Could not give back the files of a message", { cause }),
      ),
      Effect.onError(() =>
        Effect.forEach(files, (file) =>
          file === null ? Effect.void : fs.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
  });

  /** Ends the wait for a VM that is asked whether it has the message, which can take minutes. */
  const questions = new Map<ThreadId, Deferred.Deferred<void>>();
  /** Null when nobody can tell. */
  const askWhetherArrived = Effect.fn("BoatThreadSends.askWhetherArrived")(function* (
    record: ThreadSendRecord,
    payload: Payload,
  ) {
    const { threadId } = record;
    const question = yield* Deferred.make<void>();
    questions.set(threadId, question);
    return yield* signIn(record, payload, false).pipe(
      Effect.flatMap((session) => ThreadDelivery.hasThread(session, threadId)),
      Effect.scoped,
      Effect.orElseSucceed(() => null),
      Effect.raceFirst(Effect.as(Deferred.await(question), null)),
      Effect.ensuring(Effect.sync(() => questions.delete(threadId))),
    );
  });

  const discard = Effect.fn("BoatThreadSends.discard")(function* (input: BoatDiscardSendInput) {
    if (input.onlyPacking) return yield* stopPacking(input.environmentId);
    return yield* withSend(input, ({ threadId }) =>
      Effect.gen(function* () {
        yield* FiberMap.remove(deliveries, threadId);
        const record = yield* current(threadId);
        if (record?.state.phase === "sent") return yield* failed("sent");
        if (record?.payload == null) return yield* failed("not-found");
        if (record.state.phase !== "discarded") {
          const { payload } = record;
          // A VM that cannot be asked does not keep the user from discarding.
          const arrived = payload.launched ? yield* askWhetherArrived(record, payload) : false;
          if (arrived === true) {
            yield* markSent(record).pipe(Effect.mapError(() => failed("not-saved")));
            return yield* failed("sent");
          }
          const launch = withNewUploads(payload.launch);
          const mayHaveArrived = arrived === null;
          const at = yield* Clock.currentTimeMillis;
          const { branch = null, start = null } = payload.localWork ?? {};
          const leftBranches = [
            ...(payload.followsDiscarded?.branches ?? []),
            ...(branch !== null && start !== null ? [branch] : []),
          ];
          // Last, because the message must stay in the list until the user has all of it.
          const discarded = save({
            ...record,
            ...(leftBranches.length > 0 && { leftBranches }),
            state: { phase: "discarded", at, mayHaveArrived },
            payload: { ...payload, launch },
          });
          yield* putBack(threadId, launch, discarded).pipe(
            Effect.mapError(() => failed("not-saved")),
          );
          yield* removeReplacedVmsLater(threadId);
          return { launch, mayHaveArrived, ...askedLocalWork(payload) };
        }
        const { launch } = record.payload;
        yield* putBack(threadId, launch).pipe(Effect.mapError(() => failed("not-saved")));
        return {
          launch,
          mayHaveArrived: record.state.mayHaveArrived,
          ...askedLocalWork(record.payload),
        };
      }).pipe(
        Effect.ensuring(
          current(threadId).pipe(
            Effect.flatMap((record) =>
              record?.state.phase === "pending" ? deliverInBackground(threadId) : Effect.void,
            ),
          ),
        ),
        // It has stopped the delivery, so it has to come to an end without its caller too.
        Effect.uninterruptible,
      ),
    );
  });

  const end: BoatThreadSends["Service"]["end"] = Effect.fn("BoatThreadSends.end")(function* (
    { environmentId, threadId },
    removeVm,
  ) {
    yield* Deferred.await(loaded);
    // The thread's message can be on its way to another VM, after the first one failed.
    const own = current(threadId).pipe(
      Effect.map((record) => (record?.environmentId === environmentId ? record : undefined)),
    );
    const question = questions.get(threadId);
    if (question !== undefined) yield* Deferred.succeed(question, undefined);
    yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        if ((yield* own) !== undefined) yield* FiberMap.remove(deliveries, threadId);
        yield* removeVm;
        const record = yield* own;
        // This version cannot read what is there, if anything.
        if (record === undefined) {
          if ((yield* current(threadId)) !== undefined) return;
          const folder = yield* folderOf(threadId);
          return yield* fs
            .remove(folder, { recursive: true, force: true })
            .pipe(Effect.mapError(() => failed("not-saved")));
        }
        const at = yield* Clock.currentTimeMillis;
        yield* forgetMessage({
          ...record,
          title: "",
          group: null,
          localWork: null,
          state: { phase: "discarded", at, mayHaveArrived: true },
        }).pipe(Effect.mapError(() => failed("not-saved")));
        yield* removeReplacedVmsLater(threadId);
      }).pipe(
        Effect.ensuring(
          own.pipe(
            Effect.flatMap((record) =>
              record?.state.phase === "pending" ? deliverInBackground(threadId) : Effect.void,
            ),
          ),
        ),
        Effect.uninterruptible,
      ),
    );
  });

  const deliver = Effect.fn("BoatThreadSends.deliver")(function* (input: SendInput) {
    const { environmentId, launch } = input;
    yield* send(input);
    // Does nothing for a send that runs, and one that is sent needs none.
    yield* tryAgain({ environmentId }, false).pipe(Effect.ignore);
    const ended = yield* SubscriptionRef.changes(sends).pipe(
      Stream.map((all) => all.get(launch.threadId)?.record.state),
      Stream.filter((state) => state?.phase !== "pending"),
      Stream.runHead,
    );
    const state = Option.getOrUndefined(ended);
    if (state === undefined) return yield* failed("not-found");
    if (state.phase === "discarded") return yield* failed("discarded");
    return state.phase === "failed" ? state.failure : null;
  });

  const removeUnreadable = Effect.fn("BoatThreadSends.removeUnreadable")(function* (
    folder: string,
  ) {
    const { mtime } = yield* fs.stat(path.join(folder, RECORD_FILE));
    const now = yield* Clock.currentTimeMillis;
    if (Option.exists(mtime, (at) => now - at.getTime() > REMEMBERED_FOR_MS)) {
      yield* fs.remove(folder, { recursive: true, force: true });
    }
    return Option.none<ThreadSendRecord>();
  });

  /** None for anything that is not a whole send, which must not keep the others from loading. */
  const loadEntry = Effect.fn("BoatThreadSends.loadEntry")(
    function* (name: string) {
      const folder = path.join(root, name);
      if ((yield* fs.stat(folder)).type !== "Directory") return Option.none();
      const recordFile = path.join(folder, RECORD_FILE);
      if (name.startsWith(UNFINISHED_PREFIX) || !(yield* fs.exists(recordFile))) {
        yield* fs.remove(folder, { recursive: true, force: true });
        return Option.none();
      }
      return Option.some(yield* decodeThreadSendRecord(yield* fs.readFileString(recordFile)));
    },
    (effect, name) =>
      effect.pipe(
        // Not the cause, which can hold the message.
        Effect.tapError((error) =>
          Effect.logError("Could not read a saved message of a cloud thread", {
            name,
            error: error._tag,
          }),
        ),
        Effect.catchTags({
          // Of another version, or damaged. No client can see it, so nobody else would remove it.
          SchemaError: () => removeUnreadable(path.join(root, name)),
        }),
        Effect.orElseSucceed(() => Option.none<ThreadSendRecord>()),
      ),
  );

  const load = Effect.fn("BoatThreadSends.load")(function* () {
    const names = (yield* fs.exists(root)) ? yield* fs.readDirectory(root) : [];
    const found = (yield* Effect.forEach(names, loadEntry))
      .flatMap(Option.toArray)
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
    yield* SubscriptionRef.set(
      sends,
      new Map(
        found.map((record) => [
          record.threadId,
          { record, delivering: record.payload?.launched ?? false },
        ]),
      ),
    );
    for (const { state, threadId } of found) {
      if (state.phase === "pending") yield* deliverInBackground(threadId);
    }
    yield* forgetAllOld.pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.forkIn(scope));
  });
  // A server that takes over waits until the old one is gone, which may still deliver.
  yield* load().pipe(
    Effect.catch((cause) => Effect.logError("Could not read the saved messages", { cause })),
    Effect.ensuring(Deferred.succeed(loaded, undefined)),
    forkParked,
  );

  return BoatThreadSends.of({
    // Before the load the list lacks sends, and a client takes a missing one for a discarded one.
    changes: Stream.unwrap(
      Deferred.await(loaded).pipe(
        Effect.as(
          vms.changes.pipe(
            Stream.zipLatest(vms.onBoat),
            Stream.zipLatestWith(SubscriptionRef.changes(sends), ([threadVms, onBoat], all) => ({
              threadVms,
              sends: shown(all, onBoat).flatMap((send) => listed(send, threadVms) ?? []),
            })),
            Stream.zipLatestWith(SubscriptionRef.changes(packing), (state, packed) => ({
              ...state,
              packing: [...packed.keys()],
            })),
            // Each look at Boat runs this again, and mostly nothing has changed.
            Stream.changes,
          ),
        ),
      ),
    ),
    send,
    retry,
    discard,
    deliver,
    localWorkOf: Effect.fn("BoatThreadSends.localWorkOf")(function* (threadId) {
      return (yield* current(threadId))?.localWork ?? null;
    }),
    threadOf: Effect.fn("BoatThreadSends.threadOf")(function* (environmentId) {
      yield* Deferred.await(loaded);
      const all = [...(yield* SubscriptionRef.get(sends)).values()];
      const found = all.find(
        ({ record }) =>
          record.environmentId === environmentId &&
          // Another thread can have taken the VM of a discarded one.
          record.state.phase !== "discarded",
      );
      return found?.record.threadId ?? null;
    }),
    end,
  });
});

export const layer = Layer.effect(BoatThreadSends, make);
