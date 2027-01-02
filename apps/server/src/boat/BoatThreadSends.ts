import {
  CommandId,
  EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  BoatConversation,
  BoatDiscardMoveResult,
  BoatMoveTarget,
  BoatSendConversationInput,
} from "@t3tools/contracts/boat/threadMove";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import type { BoatLocalWork, BoatLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import type { BoatDeleteThreadInput } from "@t3tools/contracts/boat/threadDelete";
import {
  BOAT_SEND_TEXT_START_MAX_CHARS,
  BoatThreadSendError,
  type BoatDiscardSendInput,
  type BoatDiscardSendResult,
  type BoatKeptLaunch,
  type BoatFailTransferInput,
  type BoatReadTransferResult,
  type BoatRetrySendInput,
  type BoatSendMessageInput,
  type BoatThreadSend,
  type BoatThreadSendFailure,
} from "@t3tools/contracts/boat/threadSend";
import type {
  BoatStartThreadVmInput,
  BoatThreadVm,
  BoatThreadVmError,
} from "@t3tools/contracts/boat/threadVm";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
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
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { importedThreadId } from "../orchestration-v2/ThreadImportService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as AgentFiles from "./AgentFiles.ts";
import { diskKeptUntilOf } from "./ThreadCopyRecord.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as LocalWork from "./LocalWork.ts";
import * as ThreadTransfer from "./ThreadTransfer.ts";
import { TRANSFER_PATH } from "./transfer.ts";
import * as ThreadDelivery from "./ThreadDelivery.ts";
import { isPassing, ThreadDeliveryError } from "./VmClient.ts";
import type { GitHubCheckout } from "./ThreadVmRecord.ts";
import {
  decodeThreadSendRecord,
  decodeTransferClaim,
  encodeConversation,
  encodeKeptLaunch,
  encodeProject,
  encodeThreadSendRecord,
  encodeTransferClaim,
  SENDS_FOLDER,
  UNFINISHED_PREFIX,
  uploadOf,
  type ThreadSendRecord,
  type TransferClaim,
} from "./ThreadSendRecord.ts";

const RECORD_FILE = "send.json";
/** A file of its own, because a delivery that runs writes the record whenever it has news. */
const CLAIM_FILE = "claim.json";
const ATTACHMENTS = "attachments";
const PUSH_FOLDER = "local-work.git";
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
/** How long a window keeps a transfer without a sign of life. A hidden tab gives one each minute. */
const STARTED_CLAIM_MS = 90_000;
const UNSTARTED_CLAIM_MS = 55_000;

type SendInput = BoatStartThreadVmInput & {
  readonly files?: boolean;
  readonly launch: BoatKeptLaunch;
  readonly conversation?: BoatConversation;
  /** For a launch without a model. It can change under a repeated call, which stays the same send. */
  readonly defaultModel?: ModelSelection;
  readonly localWorkChoice?: BoatSendMessageInput["localWorkChoice"];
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
  readonly claimed?: TransferClaim;
  readonly ticket?: BoatReadTransferResult;
  readonly expired?: boolean;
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
    readonly changes: Stream.Stream<
      Pick<
        BoatCloudState,
        | "threadVms"
        | "sends"
        | "packing"
        | "moves"
        | "cancelledMoves"
        | "keptVms"
        | "sources"
        | "storageThreads"
      >
    >;
    /**
     * Returns once everything is on disk. The rest goes on without the caller, also after a
     * restart. `changes` has the progress.
     */
    readonly send: (
      input: SendInput | BoatSendConversationInput,
    ) => Effect.Effect<void, BoatThreadSendError>;
    readonly failTransfer: (input: BoatFailTransferInput) => Effect.Effect<void>;
    readonly readTransfer: (
      threadId: ThreadId,
      options?: {
        claim?: boolean;
        claimId?: string;
        source?: ScopedProjectRef;
        acceptsFolder?: boolean;
        acceptsGitHubBranch?: boolean;
        recoverTryId?: string;
        startedTryId?: string;
      },
    ) => Effect.Effect<BoatReadTransferResult>;
    readonly retry: (input: BoatRetrySendInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly confirmMove: (input: BoatMoveTarget) => Effect.Effect<boolean, BoatThreadVmError>;
    readonly discardMove: (
      input: BoatMoveTarget,
    ) => Effect.Effect<BoatDiscardMoveResult, BoatThreadSendError>;
    readonly discard: (
      input: BoatDiscardSendInput,
    ) => Effect.Effect<BoatDiscardSendResult, BoatThreadSendError>;
    /** Sends, or tries a failed send again, and waits for its end. Null means that the VM has it. */
    readonly deliver: (
      input: SendInput,
    ) => Effect.Effect<BoatThreadSendFailure | null, BoatThreadSendError>;
    /** The current VM and local work, also after a retry on another VM. */
    readonly detailsOf: (
      threadId: ThreadId,
    ) => Effect.Effect<Pick<BoatThreadSend, "environmentId" | "localWork" | "source"> | null>;
    /** What the VM of a sent thread was started with, until the user deletes the thread. */
    readonly sourceOf: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<
      | (BoatStartThreadVmInput & {
          readonly folder?: "home" | "sibling";
          readonly baseCommit?: string;
          readonly unbornFolder?: string;
        })
      | null
    >;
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

type PlainReason =
  | "invalid-workspace"
  | "discarded"
  | "may-be-sent"
  | "not-found"
  | "not-saved"
  | "other-send"
  | "sent";
const failed = (reason: PlainReason) => new BoatThreadSendError({ failure: { reason } });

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

function askedLocalWork({ localWork, localWorkChoice, fileFallback }: Payload) {
  const preference = localWorkChoice ? { localWorkChoice } : {};
  if (localWork === undefined || fileFallback === "github-branch") return preference;
  const { branch: _branch, start: _start, ...asked } = localWork;
  return { ...preference, localWork: asked };
}

/** A move continues from the very commit that its conversation is about. */
const startsFromGitHub = ({ original, payload }: ThreadSendRecord) =>
  payload?.project?.source === "github" && payload.fileFallback !== "github-branch" && !original;

const canUseGitHub = (record: ThreadSendRecord) =>
  startsFromGitHub(record) &&
  !record.payload?.fileFallback &&
  !!record.transfer?.from &&
  !record.payload?.localWork?.notOnGitHub;

/** GitHub refused the VM, and the machine that could send the files instead lost them. */
const noSourceLeft = (repositoryUrl: string): BoatThreadSendFailure => ({
  reason: "project-failed",
  message: "Boat cannot read this GitHub repository, and the project's folder is gone.",
  githubAccess: true,
  folderGone: true,
  repositoryUrl,
});

/** Starts from GitHub instead. `localWork` is what the user gets to read about it. */
function withoutTransfer(
  { transfer: _transfer, ...record }: ThreadSendRecord & { readonly payload: Payload },
  localWork: BoatLocalWork | null,
) {
  const { transfer: _saved, localWork: _asked, ...payload } = record.payload;
  return { ...record, payload, localWork };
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
  { record, delivering, claimed, ticket }: Send,
  threadVms: ReadonlyArray<BoatThreadVm>,
): BoatThreadSend | undefined {
  const {
    version: _version,
    fingerprint: _fingerprint,
    replacedVms: _replacedVms,
    keptVms: _keptVms,
    leftBranches: _leftBranches,
    checkout: _checkout,
    files: _files,
    payload: _payload,
    state,
    ...send
  } = record;
  switch (state.phase) {
    case "discarded":
      return undefined;
    case "failed":
      if (send.transfer && canUseGitHub(record))
        send.transfer = { ...send.transfer, canUseGitHub: true };
      return { ...send, state };
    case "sent":
      return {
        ...send,
        state: { phase: "sent", sentAt: DateTime.formatIso(DateTime.makeUnsafe(state.at)) },
      };
    case "pending": {
      if (send.transfer && ticket?.ready && ticket.tryId === send.transfer.tryId) {
        send.transfer = { ...send.transfer, ready: true };
      }
      if (send.transfer && claimed?.tryId === send.transfer.tryId && claimed.started) {
        send.transfer = { ...send.transfer, started: true };
      }
      if (delivering) return { ...send, state: { phase: "delivering" } };
      const phase = threadVms.find((vm) => vm.environmentId === send.environmentId)?.state.phase;
      const vm = phase === "booting" || phase === "cloning" ? phase : "starting";
      return { ...send, state: { phase: "waiting", vm } };
    }
  }
}

/** Whether bytes of the files reached the VM after that time. */
const receivedSince = ({ transfer, payload }: ThreadSendRecord, at: number) =>
  transfer?.phase === "receiving" && (payload?.transfer?.lastActivity ?? 0) > at;

type OnBoat = Stream.Success<BoatThreadVms.BoatThreadVms["Service"]["onBoat"]>;

const sentAt = ({ record: { state } }: Send) => (state.phase === "sent" ? state.at : Infinity);

/** Whether Boat no longer has the VM. */
const isGone = (send: Send, onBoat: OnBoat) =>
  onBoat !== null &&
  onBoat.at > sentAt(send) &&
  !onBoat.environmentIds.has(send.record.environmentId);

/** Without the sent ones that are old, and those whose VM Boat no longer has. */
function shown(all: ReadonlyMap<ThreadId, Send>, onBoat: OnBoat): ReadonlyArray<Send> {
  const sends = [...all.values()].filter((send) => !send.expired && !isGone(send, onBoat));
  const sent = sends.filter(({ record }) => record.state.phase === "sent");
  const hidden = new Set(sent.toSorted((a, b) => sentAt(b) - sentAt(a)).slice(MAX_LISTED_SENT));
  return sends.filter((send) => !hidden.has(send));
}

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const agentFiles = yield* AgentFiles.AgentFiles;
  const localWork = yield* LocalWork.LocalWork;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<
    | HttpClient.HttpClient
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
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

  /** Outlives a restart, so that no second window takes over from one whose script runs. */
  const saveClaim = Effect.fn("BoatThreadSends.saveClaim")(
    function* (threadId: ThreadId, claim: TransferClaim) {
      yield* writeFileStringAtomically({
        filePath: path.join(yield* folderOf(threadId), ATTACHMENTS, CLAIM_FILE),
        contents: yield* encodeTransferClaim(claim),
      });
    },
    Effect.provide(context),
    Effect.ignore({ log: true }),
  );
  const readClaim = Effect.fn("BoatThreadSends.readClaim")(function* (threadId: ThreadId) {
    const file = path.join(yield* folderOf(threadId), ATTACHMENTS, CLAIM_FILE);
    return yield* fs.readFileString(file).pipe(
      Effect.flatMap(decodeTransferClaim),
      Effect.orElseSucceed(() => undefined),
    );
  });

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

  const cleanTransfer = Effect.fn("BoatThreadSends.cleanTransfer")(function* (
    record: ThreadSendRecord,
  ) {
    if (!record.transfer) return;
    yield* vms.clearTransfer(record.environmentId, record.transfer.tryId);
    const previous = record.payload?.transfer?.previous;
    if (previous) yield* vms.clearTransfer(record.environmentId, previous);
  });

  const markSent = (record: ThreadSendRecord) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((at) => forgetMessage({ ...record, state: { phase: "sent", at } })),
      Effect.andThen(cleanTransfer(record)),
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
    const keptVms = [...(record.keptVms ?? [])];
    const left = yield* Effect.filter(replacedVms, (environmentId) =>
      vms.remove(environmentId).pipe(
        Effect.map(({ vm, keptBecause }) => {
          if (vm === "kept") keptVms.push({ environmentId, keptBecause });
          return false;
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not delete a VM that a new one replaced", { cause }).pipe(
            Effect.as(true),
          ),
        ),
      ),
    );
    yield* save({
      ...rest,
      ...(left.length > 0 && { replacedVms: left }),
      ...(keptVms.length > 0 && { keptVms }),
    });
  });
  const removeReplacedVmsLater = (threadId: ThreadId) =>
    locks
      .withLock(threadId, removeReplacedVms(threadId))
      .pipe(Effect.ignore({ log: true }), Effect.forkIn(scope));

  const signIn = (
    { environmentId, projectId }: ThreadSendRecord,
    { launch, localWork, project }: Payload,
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
      ...(project && { project }),
      repairs,
      scratch: launch.workspaceStrategy.type === "root",
      ttlMinutes: SIGN_IN_MINUTES + Math.ceil(bytes / UPLOAD_BYTES_PER_MINUTE),
      branch:
        launch.workspaceStrategy.type === "root"
          ? null
          : (localWork?.branch ??
            (project?.environmentId || launch.creationSource === "web"
              ? launch.workspaceStrategy.baseRef
              : launch.workspaceStrategy.baseRef?.replace(/^origin\//, "")) ??
            null),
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

  const newTransfer = Effect.fn("BoatThreadSends.newTransfer")(function* (from?: EnvironmentId) {
    return {
      transfer: {
        tryId: yield* random.uuidV4(),
        phase: "waiting" as const,
        bytes: 0,
        ...(from && { from }),
      },
      token: Hex.encode(yield* random.randomBytes(32)),
    };
  });

  const persist = (next: ThreadSendRecord) =>
    save(next).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Could not save transfer progress", { error: cause._tag }),
      ),
      Effect.mapError(() => new ThreadDeliveryError({ failure: { reason: "no-answer" } })),
    );

  const vmRequest = (record: ThreadSendRecord, payload: Payload) => ({
    environmentId: record.environmentId,
    projectId: record.projectId,
    files: record.source === "files" || !!payload.fileFallback,
    ...(payload.fileFallback && record.checkout && { fallback: record.checkout }),
    ...(!payload.fileFallback &&
      record.checkout && {
        expectedCheckout: record.checkout,
      }),
    ...(payload.project && { project: payload.project }),
  });

  const useFiles = Effect.fn("BoatThreadSends.useFiles")(function* (
    record: ThreadSendRecord,
    payload: Payload,
    checkout: GitHubCheckout,
  ) {
    const { project, launch, localWork: asked } = payload;
    const strategy = launch.workspaceStrategy;
    const from = project?.environmentId;
    if (
      strategy.type !== "worktree" ||
      (project && (!from || project.source !== "github")) ||
      (asked && asked.transferFrom !== from)
    )
      return yield* ThreadTransfer.failure("other-repository");
    if (record.original && !asked) return yield* ThreadTransfer.failure("snapshot-lost");
    let next: Payload = { ...payload, fileFallback: asked ? "snapshot" : "github-branch" };
    let transfer = record.transfer;
    if (!transfer) {
      const pending = yield* newTransfer(from);
      transfer = pending.transfer;
      let branch =
        asked?.branch ??
        (!asked && launch.creationSource === "web" ? (strategy.baseRef ?? null) : null);
      let local;
      if (!from) {
        const folder = path.join(yield* folderOf(record.threadId), ATTACHMENTS);
        const snapshot = yield* localWork
          .completeSnapshot({
            projectId: record.projectId,
            ...checkout,
            baseRef: branch ?? strategy.baseRef ?? (asked && payload.localBase) ?? null,
            start: asked?.start ?? null,
            branch,
            bundlePath: path.join(folder, BUNDLE_FILE),
          })
          .pipe(
            Effect.mapError(({ failure }) => {
              if (failure.reason === "project-not-found")
                return new ThreadDeliveryError({ failure: noSourceLeft(checkout.repositoryUrl) });
              if (failure.reason === "local-work-too-large")
                return ThreadTransfer.failure("too-large", failure.bytes, failure.maxBytes);
              if (failure.reason === "local-work-unreadable")
                return ThreadTransfer.failure(failure.transferProblem ?? "missing-object");
              return ThreadTransfer.failure("other-repository");
            }),
          );
        const target = path.join(folder, PUSH_FOLDER);
        yield* fs.remove(target, { recursive: true, force: true }).pipe(
          Effect.andThen(fs.rename(snapshot.push.repository, target)),
          Effect.mapError(() => ThreadTransfer.failure("no-space")),
        );
        branch = snapshot.branch;
        local = { head: snapshot.push.head, bytes: snapshot.push.bytes };
      }
      next = {
        ...next,
        transfer: { token: pending.token, ...(local && { local }) },
        localWork: {
          includeUncommitted: false,
          ...(asked ?? { start: null }),
          ...(from && { transferFrom: from }),
          branch,
        },
      };
    }
    const updated = {
      ...record,
      version: record.original ? 3 : 2,
      checkout: record.checkout ?? checkout,
      repositoryUrl: checkout.repositoryUrl,
      transfer,
      payload: next,
    } satisfies ThreadSendRecord;
    yield* persist(updated);
    return { record: updated, payload: next };
  }, Effect.scoped);

  const receive = Effect.fn("BoatThreadSends.receive")(function* (
    record: ThreadSendRecord,
    payload: Payload,
  ) {
    const { threadId, transfer } = record;
    const saved = payload.transfer;
    const asked = payload.localWork;
    if (!transfer || !saved || !asked || transfer.phase === "arrived") return { record, payload };
    const vm = yield* vms.transferVm(vmRequest(record, payload));
    const ticket = {
      url: `${vm.address}${TRANSFER_PATH}/${transfer.tryId}`,
      token: saved.token,
      tryId: transfer.tryId,
      ...(payload.launch.workspaceStrategy.type === "worktree" &&
        payload.launch.workspaceStrategy.baseRef && {
          baseRef: payload.launch.workspaceStrategy.baseRef,
        }),
      includeUncommitted: asked.includeUncommitted,
      ...(payload.fileFallback === "github-branch" && { githubBranchOnly: true }),
      ...(payload.project?.source === "github" && { repositoryUrl: payload.project.repositoryUrl }),
      ...(startsFromGitHub(record) && { canUseGitHub: true }),
      ready: false,
      maxBytes: null,
    };
    const { previous, ...rest } = saved;
    const pinned = asked.start?.transfer;
    const folder = yield* folderOf(threadId);
    if (!previous) {
      if (record.original && transfer.from && !rest.issued) {
        rest.issued = true;
        payload = { ...payload, transfer: rest };
        yield* persist({ ...record, payload });
      }
      yield* put(threadId, (send) => ({ ...send, ticket }));
    }
    const fallback = yield* vm.ready;
    if (fallback && !payload.fileFallback) {
      ({ record, payload } = yield* useFiles(record, payload, fallback));
    }
    const received = yield* ThreadTransfer.receive({
      fullHistory: !!payload.fileFallback,
      ...(transfer.from &&
        ticket.githubBranchOnly && {
          claimed: Effect.gen(function* () {
            const claim = (yield* SubscriptionRef.get(sends)).get(threadId)?.claimed;
            if (claim?.tryId !== transfer.tryId) return false;
            return claim.started || (yield* Clock.currentTimeMillis) - claim.at < STARTED_CLAIM_MS;
          }),
        }),
      vm,
      ticket,
      hash: yield* hash(ticket.token),
      bytes: transfer.bytes,
      ...(previous && {
        previous,
        fixed: !!record.original && !!transfer.from && previous === pinned?.tryId,
        pinnedHead: previous === pinned?.tryId ? pinned.head : undefined,
      }),
      ...(saved.lastActivity !== undefined && { lastActivity: saved.lastActivity }),
      ...(saved.local && {
        local: { ...saved.local, repository: path.join(folder, ATTACHMENTS, PUSH_FOLDER) },
      }),
      progress: (ready, received, lastActivity) =>
        persist({
          ...record,
          transfer: { ...transfer, bytes: received, phase: received > 0 ? "receiving" : "waiting" },
          payload: { ...payload, transfer: { ...rest, lastActivity } },
        }).pipe(Effect.andThen(put(threadId, (send) => ({ ...send, ticket: ready })))),
    });
    if (received.onGitHub) {
      const { launch } = payload;
      const { workspaceStrategy } = launch;
      const next = withoutTransfer(
        {
          ...record,
          payload: {
            ...payload,
            launch:
              workspaceStrategy.type === "worktree" && !workspaceStrategy.baseRef
                ? {
                    ...launch,
                    workspaceStrategy: { ...workspaceStrategy, baseRef: received.branch },
                  }
                : launch,
          },
        },
        received.work,
      );
      // An older script can answer before learning that this VM needs the branch history too.
      if (payload.fileFallback) {
        if (!record.checkout || !transfer.from || record.original || asked.notOnGitHub)
          return yield* ThreadTransfer.failure("github-base");
        const branch = yield* useFiles(
          next,
          {
            ...next.payload,
            localWorkChoice:
              payload.localWorkChoice ?? (asked.includeUncommitted ? "all" : "commits"),
          },
          record.checkout,
        );
        yield* cleanTransfer(record);
        return branch;
      }
      yield* persist(next);
      yield* cleanTransfer(record);
      return { record: next, payload: next.payload };
    }
    const { tryId, start, head, branch, bytes, work } = received;
    const updated = {
      ...payload,
      transfer: rest,
      localWork: {
        ...asked,
        branch: saved.local ? asked.branch : branch,
        start: {
          commit: start,
          parents: [],
          hasBundle: false,
          hasUncommitted: start !== head,
          transfer: { tryId, head },
        },
      },
    };
    const unbornFolder = saved.local
      ? record.localWork?.unborn && record.localWork.checkout
      : work.unborn && payload.project?.source === "files" && payload.project.originalFolder;
    const next = {
      ...record,
      ...(record.source === "files" && {
        files: {
          commit: start,
          plain: received.plain,
          ...(unbornFolder && { unbornFolder }),
          ...(received.subdirectory && { subdirectory: received.subdirectory }),
        },
      }),
      ...(transfer.from && {
        localWork: ticket.githubBranchOnly ? (record.localWork ?? work) : work,
      }),
      transfer: { ...transfer, tryId, phase: "arrived" as const, bytes },
      payload: updated,
    };
    yield* persist(next);
    return { record: next, payload: updated };
  });

  const attempt = Effect.fn("BoatThreadSends.attempt")(function* (
    record: ThreadSendRecord,
    payload: Payload,
    asked: boolean,
  ) {
    let ready = false;
    if (!payload.launched && !record.transfer) {
      const fallback = yield* vms.ready(vmRequest(record, payload));
      if (fallback) ({ record, payload } = yield* useFiles(record, payload, fallback));
      else ready = true;
    }
    ({ record, payload } = yield* receive(record, payload));
    if (payload.fileFallback === "github-branch" && record.transfer?.phase === "waiting")
      ({ record, payload } = yield* receive(record, payload));
    const { environmentId, projectId, threadId } = record;
    const { driver, launch, launched } = payload;
    // A VM that may have the message is only woken. A start could fork a second one.
    if (!launched && !ready) {
      const request = vmRequest(record, payload);
      if (request.files) {
        const { start, branch } = payload.localWork ?? {};
        const files = payload.fileFallback ? { plain: false } : record.files;
        if (!start?.transfer || !files) return yield* ThreadTransfer.failure("snapshot-lost");
        const vm = yield* vms.transferVm(request);
        yield* vm.ready;
        yield* ThreadDelivery.takeOnVm(vm, {
          projectFiles: { ...files, environmentId },
          unborn: !!record.localWork?.unborn,
          threadId,
          start,
          branch: record.original ? null : (branch ?? null),
          base: branch ?? start.commit,
          bundleFile: null,
          formerBranches: [],
        });
      }
      yield* vms.ready(request);
    }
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
      ...(needsSettings && {
        handOverSettings: (client) =>
          agentFiles.handOverSettings({
            sandboxId: session.sandboxId,
            environmentId,
            projectId,
            // By the sign-in.
            projectScope: payload.project ? "external" : "local",
            connect: Effect.succeed(client),
          }),
      }),
      projectId,
      launch,
      ...(payload.conversation && { conversation: payload.conversation }),
      driver,
      files: launch.initialMessage.attachments.map((attachment, index) => ({
        attachment,
        read: fs.readFile(path.join(folder, ATTACHMENTS, String(index))),
      })),
      localWork: {
        prepared: record.source === "files" || !!payload.fileFallback,
        unborn: !!record.localWork?.unborn,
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
      beforeLaunch: (conversation) =>
        save({
          ...record,
          ...(session.checkout && !record.checkout && { checkout: session.checkout }),
          payload: { ...payload, ...(conversation && { conversation }), launched: true },
        }).pipe(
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
    // A move can already have a thread and must replay the same continuation, even on refusal.
    const payload =
      !record.original &&
      (failure.reason === "refused" ||
        failure.reason === "model-unavailable" ||
        failure.reason === "agent-unavailable")
        ? {
            ...record.payload,
            launched: false,
            launch: {
              ...record.payload.launch,
              commandId: CommandId.make(`boat-send:${yield* random.uuidV4()}`),
            },
          }
        : record.payload;
    if (record.transfer && record.transfer.phase !== "arrived") {
      const keepArrived =
        failure.reason !== "refused" || failure.transferProblem !== "invalid-report";
      yield* vms.clearTransfer(record.environmentId, record.transfer.tryId, keepArrived);
    }
    const repositoryUrl =
      failure.reason === "project-failed" && failure.githubAccess
        ? (record.checkout?.repositoryUrl ?? failure.repositoryUrl)
        : undefined;
    const next = {
      ...record,
      ...(repositoryUrl && { repositoryUrl }),
      payload,
      state: { phase: "failed" as const, failure },
    };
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
    packed: PackedLocalWork | null,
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
      if (packed?.push) {
        yield* fs.rename(packed.push.repository, path.join(folder, ATTACHMENTS, PUSH_FOLDER));
      } else if (packed?.start?.hasBundle) {
        const bundle = packed.bundlePath;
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
    if (age > (isNeeded ? REMEMBERED_FOR_MS : TAKE_BACK_FOR_MS)) {
      if (isDiscarded) {
        if (!record.state.cancelledMove && !(record.original && record.replacedVms))
          return yield* remove(threadId);
        return yield* removeReplacedVms(threadId);
      }
      if (!(yield* SubscriptionRef.get(sends)).get(threadId)?.expired) {
        yield* put(threadId, (send) => ({ ...send, expired: true }));
      }
    }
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
    { environmentId, launch: { threadId }, conversation }: SendInput,
    fingerprint: string,
  ) {
    for (const { record } of (yield* SubscriptionRef.get(sends)).values()) {
      const source = conversation?.source;
      if (
        source &&
        record.original?.environmentId === source.environmentId &&
        record.original.threadId === source.threadId &&
        record.threadId !== threadId &&
        (record.state.phase === "pending" || record.state.phase === "failed")
      )
        return yield* failed("other-send");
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
    const strategy = input.launch.workspaceStrategy;
    if (input.project || (strategy.type === "root" && !input.conversation)) {
      return yield* new BoatThreadSendError({
        failure: { reason: input.project ? "project-not-found" : "project-not-on-github" },
      });
    }
    const fiber = yield* localWork
      .pack({
        projectId,
        baseRef: strategy.type === "root" ? null : (strategy.baseRef ?? input.localBase ?? null),
        ...(strategy.type === "root" && { plain: true }),
        includeUncommitted,
        ...(input.files && { files: true }),
        ...(input.conversation && { original: input.conversation.source }),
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
    if (entry === undefined || entry.input.conversation) return yield* failed("not-found");
    const { launch, localWork } = entry.input;
    cancelledCommands.add(launch.commandId);
    yield* Fiber.interrupt(entry.fiber);
    if (!Exit.hasInterrupts(yield* Fiber.await(entry.fiber))) {
      cancelledCommands.delete(launch.commandId);
      return yield* failed("not-found");
    }
    return { launch, mayHaveArrived: false, ...(localWork && { localWork }) };
  });

  // Only the starter can tell a failed attempt from a client that disconnected during packing.
  const startForPacking = Effect.fn("BoatThreadSends.startForPacking")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    yield* vms.start({ environmentId, projectId, files: true });
    yield* Effect.addFinalizer((exit) =>
      Exit.isFailure(exit)
        ? vms.remove(environmentId).pipe(
            Effect.retry({
              times: 4,
              while: ({ failure }) => {
                if (failure.reason !== "boat") return false;
                const { problem } = failure;
                if (problem.reason === "limit-reached") {
                  return Effect.as(
                    Effect.sleep(Duration.seconds(Math.max(5, problem.retryAfterSeconds ?? 60))),
                    true,
                  );
                }
                return problem.reason === "unreachable" || problem.reason === "unexpected-answer"
                  ? Effect.as(Effect.sleep("1 minute"), true)
                  : false;
              },
            }),
            Effect.ignore({ log: true }),
            Effect.forkIn(scope),
            Effect.asVoid,
          )
        : Effect.void,
    );
  });

  const accept = Effect.fn("BoatThreadSends.accept")(function* (input: SendInput) {
    const { environmentId, projectId } = input;
    const fingerprint = yield* Effect.all([
      encodeKeptLaunch(input.launch),
      input.project ? encodeProject(input.project) : Effect.undefined,
      input.conversation ? encodeConversation(input.conversation) : Effect.undefined,
    ]).pipe(
      Effect.flatMap(([text, project, conversation]) => {
        const parts = [environmentId, projectId, text];
        if (project) parts.push(project);
        if (conversation) parts.push(conversation);
        if (conversation && input.files) parts.push("files");
        const { localWork } = input;
        if (localWork !== undefined) parts.push(`local-work:${localWork.includeUncommitted}`);
        if (input.localWorkChoice) parts.push(input.localWorkChoice);
        if (localWork?.transferFrom) parts.push(`transfer:${localWork.transferFrom}`);
        return hash(parts.join("\n"));
      }),
      Effect.mapError(() => failed("not-saved")),
    );
    if (yield* isAccepted(input, fingerprint)) return;
    if (cancelledCommands.has(input.launch.commandId)) return yield* failed("discarded");
    const scratch = input.project
      ? input.project.source === "empty"
      : yield* folders.isScratchProject(projectId);
    if (scratch !== (input.launch.workspaceStrategy.type === "root")) {
      return yield* failed("invalid-workspace");
    }
    const from = input.localWork?.transferFrom;
    if (
      scratch &&
      input.localWork &&
      (!input.conversation || !input.localWork.includeUncommitted)
    ) {
      return yield* failed("invalid-workspace");
    }
    if (
      from &&
      (input.project?.environmentId !== from ||
        (input.conversation && input.conversation.source.environmentId !== from))
    ) {
      return yield* failed("invalid-workspace");
    }
    if (input.project?.source === "files" && !from) return yield* failed("invalid-workspace");
    const agent = input.launch.creationSource === "mcp";
    const localCheckout =
      !scratch && !input.project && !input.files && (agent || !input.localWork)
        ? yield* localWork.githubCheckout(projectId)
        : null;
    if (agent && !scratch && !input.project && !localCheckout) {
      const vm = EnvironmentId.make(`cloud-${yield* random.uuidV4()}`);
      yield* startForPacking(vm, projectId);
      input = {
        ...input,
        environmentId: vm,
        localWork: input.localWork ?? { includeUncommitted: false },
      };
    }
    // Can take a minute, so other threads' sends do not wait for it.
    const packed =
      input.localWork === undefined || from ? null : yield* pack(input, input.localWork);
    const checkout =
      input.project?.source === "github"
        ? {
            repositoryUrl: input.project.repositoryUrl,
            subdirectory: input.project.subdirectory ?? null,
          }
        : packed
          ? packed.checkout
          : localCheckout;
    yield* accepting.withPermit(finishAccept(input, fingerprint, packed, checkout));
  }, Effect.scoped);

  const finishAccept = Effect.fn("BoatThreadSends.finishAccept")(function* (
    input: SendInput,
    fingerprint: string,
    packed: PackedLocalWork | null,
    checkout: GitHubCheckout | null | undefined,
  ) {
    if (yield* isAccepted(input, fingerprint)) return;
    const { environmentId, projectId } = input;
    const { threadId } = input.launch;
    const { text } = input.launch.initialMessage;
    const attachments = input.launch.initialMessage.attachments.map(withStoredName);
    const { workspaceStrategy } = input.launch;
    // A user who takes the message back gets only the launch, which has to name the branch.
    const baseRef =
      workspaceStrategy.type === "worktree"
        ? (workspaceStrategy.baseRef ?? (input.localWork && input.localBase) ?? packed?.branch)
        : null;
    const launch = {
      ...input.launch,
      modelSelection: input.launch.modelSelection ?? input.defaultModel ?? null,
      workspaceStrategy: baseRef == null ? workspaceStrategy : { ...workspaceStrategy, baseRef },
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
    const from = input.localWork?.transferFrom;
    const pending = from || packed?.push ? yield* newTransfer(from) : undefined;
    const record: ThreadSendRecord = {
      version: input.conversation ? 3 : pending ? 2 : 1,
      ...(input.conversation && {
        original: {
          ...input.conversation.source,
          lastPosition: input.conversation.lastPosition,
          ...(input.conversation.unsettledAt !== undefined && {
            unsettledAt: input.conversation.unsettledAt,
          }),
        },
      }),
      fingerprint,
      environmentId,
      projectId,
      ...(checkout && { checkout }),
      ...(input.project?.environmentId && { projectEnvironmentId: input.project.environmentId }),
      ...(input.project && { projectTitle: input.project.title, source: input.project.source }),
      ...(packed?.files && { source: "files" }),
      ...(workspaceStrategy.type === "root" && { source: "empty" }),
      threadId,
      title: launch.title,
      // `truncate` adds three dots.
      textStart: input.conversation ? null : truncate(text, BOAT_SEND_TEXT_START_MAX_CHARS - 3),
      attachments: attachments.map(({ name, sizeBytes }) => ({ name, sizeBytes })),
      createdAt: DateTime.formatIso(yield* DateTime.now),
      modelSelection: launch.modelSelection,
      runtimeMode: launch.runtimeMode,
      group: launch.group ?? null,
      localWork: packed?.sent ?? null,
      ...(pending && { transfer: pending.transfer }),
      state: { phase: "pending" },
      payload: {
        ...(input.project && { project: input.project }),
        launch,
        ...(input.localBase && !baseRef && { localBase: input.localBase }),
        ...(input.conversation && { conversation: input.conversation }),
        driver,
        launched: false,
        ...(input.localWorkChoice && { localWorkChoice: input.localWorkChoice }),
        ...(input.localWork && {
          localWork: {
            ...input.localWork,
            branch: packed?.branch ?? null,
            start: packed?.start ?? null,
          },
        }),
        ...(pending && {
          transfer: {
            token: pending.token,
            ...(packed?.push && { local: { head: packed.push.head, bytes: packed.push.bytes } }),
          },
        }),
        ...((isRepeat || leftBranches.length > 0) && {
          followsDiscarded: { branches: [...new Set(leftBranches)] },
        }),
      },
    };
    yield* store(record, files, packed).pipe(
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

  const move = Effect.fn("BoatThreadSends.move")(function* (input: BoatSendConversationInput) {
    const { conversation } = input;
    const { source, title, group, modelSelection, runtimeMode, interactionMode } = conversation;
    const threadId = yield* importedThreadId(digest, source);
    const scratch = input.project
      ? input.project.source === "empty"
      : yield* folders.isScratchProject(input.projectId);
    return {
      ...input,
      launch: {
        commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
        threadId,
        title,
        group,
        modelSelection,
        runtimeMode,
        interactionMode,
        // A move follows the thread's checkout, even if the dialog saw another branch.
        workspaceStrategy: scratch ? { type: "root" } : { type: "worktree" },
        initialMessage: {
          messageId: threadMoveMessageId(threadId),
          text: conversation.continuationPrompt ?? "",
          attachments: [],
        },
      },
    } satisfies SendInput;
  });

  const send = Effect.fn("BoatThreadSends.send")(function* (
    request: SendInput | BoatSendConversationInput,
  ) {
    yield* Deferred.await(loaded);
    const input = "launch" in request ? request : yield* move(request);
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

  const retryWithFiles = Effect.fn("BoatThreadSends.retryWithFiles")(function* (
    record: ThreadSendRecord,
    payload: Payload,
    { projectId, project }: NonNullable<BoatRetrySendInput["filesFrom"]>,
  ) {
    const from = project?.environmentId;
    const strategy = payload.launch.workspaceStrategy;
    if (
      strategy.type !== "worktree" ||
      (project && (project.source !== "files" || !from)) ||
      !record.repositoryUrl ||
      (record.original && (projectId !== record.projectId || from !== record.projectEnvironmentId))
    )
      return yield* failed("invalid-workspace");
    const includeUncommitted =
      payload.localWork?.includeUncommitted ?? payload.localWorkChoice === "all";
    const next = yield* newTransfer(from);
    const baseRef = strategy.baseRef ?? payload.localBase;
    let local = !from && projectId === record.projectId ? payload.transfer?.local : undefined;
    let work = record.localWork;
    let branch = payload.localWork?.branch ?? null;
    if (!from && !local) {
      const packed = yield* localWork.pack({
        projectId,
        includeUncommitted,
        files: true,
        baseRef: baseRef ?? null,
        repositoryUrl: record.repositoryUrl,
        ...(payload.conversation && { original: payload.conversation.source }),
      });
      if (!packed.push) return yield* failed("invalid-workspace");
      const folder = yield* folderOf(record.threadId);
      const target = path.join(folder, ATTACHMENTS, PUSH_FOLDER);
      yield* fs.remove(target, { recursive: true, force: true }).pipe(
        Effect.andThen(fs.rename(packed.push.repository, target)),
        Effect.mapError(() => failed("not-saved")),
      );
      local = { head: packed.push.head, bytes: packed.push.bytes };
      work = packed.sent;
      branch = packed.branch;
    }
    const {
      checkout: _checkout,
      projectEnvironmentId: _environment,
      projectTitle: _title,
      ...rest
    } = record;
    const { project: _project, ...kept } = payload;
    return {
      ...rest,
      version: record.original ? 3 : 2,
      source: "files",
      projectId,
      ...(project && from && { projectEnvironmentId: from, projectTitle: project.title }),
      localWork: from ? null : work,
      transfer: next.transfer,
      payload: {
        ...kept,
        ...(payload.localBase && {
          launch: { ...payload.launch, workspaceStrategy: { ...strategy, baseRef } },
        }),
        ...(project && { project }),
        localWork: {
          includeUncommitted,
          branch: from ? null : branch,
          start: null,
          ...(from && { transferFrom: from }),
        },
        transfer: { token: next.token, ...(!from && local && { local }) },
      },
    } satisfies ThreadSendRecord;
  }, Effect.scoped);

  const tryAgain = Effect.fn("BoatThreadSends.tryAgain")(function* (
    input: BoatRetrySendInput,
    asked: boolean,
  ) {
    yield* withSend(input, (record) =>
      Effect.gen(function* () {
        const { payload, state } = record;
        if (state.phase === "discarded") return yield* failed("discarded");
        if (state.phase !== "failed" || payload === null) return;
        if (input.previousTryId !== undefined && input.previousTryId !== record.transfer?.tryId)
          return yield* failed("other-send");
        const localRetry = input.filesFrom && !input.filesFrom.project && !input.newEnvironmentId;
        const environmentId = localRetry
          ? EnvironmentId.make(`cloud-${yield* random.uuidV4()}`)
          : (input.newEnvironmentId ?? record.environmentId);
        const isMoved = environmentId !== record.environmentId;
        const replacedVms = [
          ...(record.replacedVms ?? []),
          ...(isMoved ? [record.environmentId] : []),
        ];
        const needsSnapshot = record.original && record.transfer?.from;
        const issued =
          payload.transfer?.issued ||
          payload.transfer?.previous ||
          payload.transfer?.lastActivity !== undefined ||
          record.transfer?.phase === "arrived";
        // The machine without its folder had a ticket, but sent nothing while the VM waited.
        const sentNothing =
          state.failure.reason === "project-failed" &&
          state.failure.folderGone &&
          record.transfer?.phase === "waiting";
        const denied =
          state.failure.reason === "project-failed" &&
          state.failure.githubAccess &&
          !payload.localWork?.start?.transfer &&
          (payload.transfer?.lastActivity === undefined || sentNothing) &&
          record.transfer?.phase !== "arrived";
        if (
          input.filesFrom &&
          (!denied || !isMoved || input.githubInsteadOf !== undefined || record.source === "files")
        )
          return yield* failed("invalid-workspace");
        if (isMoved) {
          if (payload.launched) return yield* failed("may-be-sent");
          // After a refused clone without files there is no snapshot on that VM.
          if (needsSnapshot && issued && !denied) return yield* failed("invalid-workspace");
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
        const original = record;
        const { fileFallback, ...withFiles } = payload;
        let fresh: Payload = withFiles;
        // A replacement for a broken VM gets its own chance to clone.
        if (isMoved && fileFallback === "github-branch") {
          const replaced = withoutTransfer({ ...record, payload: fresh }, record.localWork);
          fresh = replaced.payload;
          record = replaced;
        }
        const currentTry = record.transfer;
        if (input.filesFrom) {
          if (localRetry) yield* startForPacking(environmentId, input.filesFrom.projectId);
          record = yield* retryWithFiles(record, fresh, input.filesFrom);
        } else if (input.githubInsteadOf !== undefined) {
          if (
            !currentTry ||
            !canUseGitHub(record) ||
            payload.launched ||
            (currentTry.phase === "arrived" &&
              (state.failure.reason !== "refused" || !state.failure.transferProblem)) ||
            currentTry.tryId !== input.githubInsteadOf
          )
            return yield* failed("other-send");
          record = withoutTransfer({ ...record, payload }, null);
        }
        const next =
          !input.filesFrom && input.githubInsteadOf === undefined && currentTry && !payload.launched
            ? yield* newTransfer(currentTry.from)
            : undefined;
        yield* put(record.threadId, (send) => ({
          ...send,
          ticket: null,
          delivering: payload.launched,
        }));
        yield* save({
          ...record,
          environmentId,
          ...(replacedVms.length > 0 && { replacedVms }),
          ...(next &&
            currentTry && {
              transfer: next.transfer,
              payload: {
                ...(isMoved ? fresh : payload),
                transfer: {
                  token: next.token,
                  ...(payload.transfer?.local && { local: payload.transfer.local }),
                  ...(!isMoved &&
                    (!needsSnapshot || (issued && !sentNothing)) && {
                      previous: payload.transfer?.previous ?? currentTry.tryId,
                    }),
                },
              },
            }),
          state: { phase: "pending" },
        }).pipe(Effect.mapError(() => failed("not-saved")));
        if (input.githubInsteadOf !== undefined) yield* cleanTransfer(original);
        yield* deliverInBackground(record.threadId, asked);
      }).pipe(Effect.scoped, Effect.uninterruptible),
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
      Effect.flatMap((session) => ThreadDelivery.hasThread(session, threadId, !!record.original)),
      Effect.scoped,
      Effect.orElseSucceed(() => null),
      Effect.raceFirst(Effect.as(Deferred.await(question), null)),
      Effect.ensuring(Effect.sync(() => questions.delete(threadId))),
    );
  });

  const discardMove = Effect.fn("BoatThreadSends.discardMove")(function* (input: BoatMoveTarget) {
    return yield* withSend(input, (held) =>
      Effect.gen(function* () {
        if (!held.original) return yield* failed("not-found");
        yield* FiberMap.remove(deliveries, held.threadId);
        const record = yield* current(held.threadId);
        if (!record) return yield* failed("not-found");
        if (record.state.phase === "discarded")
          return { mayHaveArrived: record.state.mayHaveArrived };
        if (record.state.phase === "sent") return yield* failed("sent");
        if (record.payload?.launched && (yield* askWhetherArrived(record, record.payload))) {
          yield* markSent(record).pipe(Effect.mapError(() => failed("not-saved")));
          return yield* failed("sent");
        }
        // A negative reply can precede the import's continuation dispatch.
        const mayHaveArrived = record.payload?.launched ?? false;
        const at = yield* Clock.currentTimeMillis;
        yield* forgetMessage({
          ...record,
          ...(!mayHaveArrived && {
            replacedVms: [...(record.replacedVms ?? []), record.environmentId],
          }),
          state: {
            phase: "discarded",
            at,
            mayHaveArrived,
            ...(mayHaveArrived && { cancelledMove: true as const }),
          },
        }).pipe(Effect.mapError(() => failed("not-saved")));
        yield* cleanTransfer(record);
        yield* removeReplacedVmsLater(record.threadId);
        const continuationPrompt = record.payload?.conversation?.continuationPrompt;
        return { mayHaveArrived, ...(continuationPrompt && { continuationPrompt }) };
      }).pipe(
        Effect.ensuring(
          current(held.threadId).pipe(
            Effect.flatMap((record) =>
              record?.state.phase === "pending" ? deliverInBackground(held.threadId) : Effect.void,
            ),
          ),
        ),
        Effect.uninterruptible,
      ),
    );
  });

  const discard = Effect.fn("BoatThreadSends.discard")(function* (input: BoatDiscardSendInput) {
    if (input.onlyPacking) return yield* stopPacking(input.environmentId);
    return yield* withSend(input, ({ threadId, payload: held, original }) => {
      if (original) return Effect.fail(failed("not-found"));
      // Old clients must be able to decode the refusal as well as a successful take-back.
      if (
        !input.acceptsThreadProjects &&
        (held?.project || held?.launch.workspaceStrategy.type === "root")
      ) {
        return Effect.fail(failed("not-saved"));
      }
      return Effect.gen(function* () {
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
          yield* cleanTransfer(record);
          if (payload.transfer?.local)
            yield* fs
              .remove(path.join(yield* folderOf(threadId), ATTACHMENTS, PUSH_FOLDER), {
                recursive: true,
                force: true,
              })
              .pipe(Effect.ignore);
          yield* removeReplacedVmsLater(threadId);
          return {
            launch,
            ...(payload.project && { project: payload.project }),
            mayHaveArrived,
            ...askedLocalWork(payload),
          };
        }
        const { launch } = record.payload;
        yield* putBack(threadId, launch).pipe(Effect.mapError(() => failed("not-saved")));
        return {
          launch,
          ...(record.payload.project && { project: record.payload.project }),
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
      );
    });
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
    const { launch } = input;
    yield* send(input);
    // A repeat keeps the original request id even after the app changed VMs.
    const saved = yield* current(launch.threadId);
    if (saved?.state.phase === "failed") {
      const { failure } = saved.state;
      const denied = failure.reason === "project-failed" && failure.githubAccess;
      yield* tryAgain(
        {
          environmentId: saved.environmentId,
          threadId: launch.threadId,
          ...(denied &&
            !input.files && {
              newEnvironmentId: EnvironmentId.make(`cloud-${yield* random.uuidV4()}`),
            }),
          ...(denied && input.files && { filesFrom: { projectId: input.projectId } }),
        },
        false,
      );
    }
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
    const now = yield* Clock.currentTimeMillis;
    const loadedSends = yield* Effect.forEach(found, (record) =>
      Effect.gen(function* () {
        const { threadId, transfer, state } = record;
        const claimed =
          transfer?.from && state.phase === "pending" ? yield* readClaim(threadId) : undefined;
        const send: Send = {
          record,
          // The disk has no renewals, so the window gets its full time from now.
          ...(claimed && { claimed: { ...claimed, at: now } }),
          delivering: record.payload?.launched ?? false,
          expired: state.phase === "sent" && now - state.at > REMEMBERED_FOR_MS,
        };
        return [threadId, send] as const;
      }),
    );
    yield* SubscriptionRef.set(sends, new Map(loadedSends));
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
              storageThreads: [...all.values()].flatMap(({ record }) =>
                record.state.phase === "sent"
                  ? [{ environmentId: record.environmentId, threadId: record.threadId }]
                  : [],
              ),
              sources: [...all.values()].flatMap((send) => {
                const { record } = send;
                if (record.state.phase !== "sent" || isGone(send, onBoat)) return [];
                const {
                  environmentId,
                  threadId,
                  projectId,
                  projectEnvironmentId,
                  source,
                  checkout,
                } = record;
                const sandbox = onBoat?.sandboxes.get(environmentId);
                const diskKeptUntil =
                  sandbox &&
                  BoatThreadVms.powerOf(sandbox) === "asleep" &&
                  diskKeptUntilOf(sandbox);
                return [
                  {
                    environmentId,
                    threadId,
                    projectId,
                    ...(diskKeptUntil && { diskKeptUntil }),
                    source: source ?? "github",
                    ...(projectEnvironmentId && { projectEnvironmentId }),
                    ...(record.files && !record.files.plain && { baseCommit: record.files.commit }),
                    ...(checkout && {
                      repository: checkout.repositoryUrl
                        .slice("https://github.com/".length)
                        .replace(/\.git$/, ""),
                    }),
                  },
                ];
              }),
              moves: [...all.values()].flatMap((send) => {
                const { original, threadId, environmentId, state } = send.record;
                return original && state.phase === "sent" && !isGone(send, onBoat)
                  ? [{ original, threadId, environmentId }]
                  : [];
              }),
              keptVms: [...all.values()].flatMap(({ record, expired }) =>
                expired ? [] : (record.keptVms ?? []),
              ),
              cancelledMoves: [...all.values()].flatMap(
                ({ record: { original, state, environmentId } }) =>
                  original &&
                  state.phase === "discarded" &&
                  state.cancelledMove &&
                  (!onBoat || onBoat.at <= state.at || onBoat.environmentIds.has(environmentId))
                    ? [original]
                    : [],
              ),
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
    readTransfer: Effect.fn("BoatThreadSends.readTransfer")(function* (threadId, options) {
      const { claim, claimId, source, recoverTryId, startedTryId } = options ?? {};
      yield* Deferred.await(loaded);
      if (claimId !== undefined) {
        const at = yield* Clock.currentTimeMillis;
        const isHeld = yield* SubscriptionRef.modify(sends, (all) => {
          const send = all.get(threadId);
          if (
            send?.claimed?.id !== claimId ||
            send.claimed.tryId !== send.record.transfer?.tryId ||
            send.record.state.phase !== "pending"
          )
            return [false, all];
          const claimed = { ...send.claimed, at };
          return [true, new Map(all).set(threadId, { ...send, claimed })];
        });
        if (!isHeld) {
          const other = (yield* SubscriptionRef.get(sends)).get(threadId)?.claimed;
          if (!other || other.id === claimId) return null;
          const { tryId } = other;
          return { url: "", token: "", tryId, isTaken: true, ready: false, maxBytes: null };
        }
      }
      if (startedTryId !== undefined) {
        const claimed = yield* SubscriptionRef.modify(sends, (all) => {
          const send = all.get(threadId);
          if (send?.claimed?.tryId !== startedTryId) return [null, all];
          const claimed = { ...send.claimed, started: true };
          return [claimed, new Map(all).set(threadId, { ...send, claimed })];
        });
        if (claimed) yield* saveClaim(threadId, claimed);
        return null;
      }
      const ticket = yield* SubscriptionRef.changes(sends).pipe(
        Stream.map((all) => {
          const send = all.get(threadId);
          if (
            !send?.record.transfer?.from ||
            (claim &&
              (source || send.record.repositoryUrl) &&
              (source?.environmentId !== send.record.transfer.from ||
                source.projectId !== send.record.projectId)) ||
            (send.record.source === "empty" && !options?.acceptsFolder) ||
            (claim &&
              send.record.payload?.fileFallback === "github-branch" &&
              !options?.acceptsGitHubBranch) ||
            (recoverTryId !== undefined && recoverTryId !== send.record.transfer.tryId) ||
            send.record.state.phase !== "pending" ||
            send.record.transfer.phase === "arrived"
          )
            return null;
          return send.ticket?.tryId === send.record.transfer.tryId ? send.ticket : undefined;
        }),
        Stream.filter((value) => value !== undefined),
        Stream.runHead,
      );
      const found = Option.getOrNull(ticket);
      if (!claim || !found) return found;
      const claimed: TransferClaim = {
        id: yield* random.uuidV4(),
        tryId: found.tryId,
        at: yield* Clock.currentTimeMillis,
        started: false,
      };
      const isClaimed = yield* SubscriptionRef.modify(sends, (all) => {
        const send = all.get(threadId);
        if (
          !send ||
          send.record.state.phase !== "pending" ||
          send.record.transfer?.phase === "arrived" ||
          send.record.transfer?.tryId !== found.tryId ||
          send.ticket?.tryId !== found.tryId ||
          (send.claimed?.tryId === found.tryId &&
            (claimed.at - send.claimed.at <
              (send.claimed.started ? STARTED_CLAIM_MS : UNSTARTED_CLAIM_MS) ||
              receivedSince(send.record, claimed.at - STARTED_CLAIM_MS)))
        )
          return [false, all];
        return [true, new Map(all).set(threadId, { ...send, claimed })];
      });
      if (!isClaimed) return null;
      yield* saveClaim(threadId, claimed);
      return { ...found, claimId: claimed.id };
    }),
    failTransfer: Effect.fn("BoatThreadSends.failTransfer")(({ threadId, claimId, problem }) =>
      locks.withLock(
        threadId,
        Effect.gen(function* () {
          yield* Deferred.await(loaded);
          const { record, claimed } = (yield* SubscriptionRef.get(sends)).get(threadId) ?? {};
          if (
            !record?.transfer?.from ||
            claimed?.id !== claimId ||
            claimed.tryId !== record.transfer.tryId ||
            record.transfer.phase === "arrived" ||
            record.state.phase !== "pending"
          )
            return;
          // Only that window lost the machine, which still sends.
          if (
            problem === "disconnected" &&
            receivedSince(record, (yield* Clock.currentTimeMillis) - STARTED_CLAIM_MS)
          )
            return;
          yield* FiberMap.remove(deliveries, threadId);
          const left = (yield* current(threadId))?.transfer;
          if (left?.tryId !== claimed.tryId || left.phase === "arrived") {
            yield* deliverInBackground(threadId, false);
            return;
          }
          const refusedUrl = record.payload?.fileFallback && record.repositoryUrl;
          yield* fail(
            threadId,
            refusedUrl && problem === "missing-checkout"
              ? noSourceLeft(refusedUrl)
              : ThreadTransfer.failure(problem).failure,
          );
        }).pipe(Effect.uninterruptible),
      ),
    ),
    retry,
    discard,
    confirmMove: Effect.fn("BoatThreadSends.confirmMove")(function* ({ environmentId, threadId }) {
      yield* Deferred.await(loaded);
      const record = yield* current(threadId);
      if (
        !record?.original ||
        record.state.phase !== "sent" ||
        record.environmentId !== environmentId
      )
        return false;
      if (!(yield* vms.exists(environmentId))) return false;
      return (yield* current(threadId))?.state.phase === "sent";
    }),
    discardMove,
    deliver,
    detailsOf: Effect.fn("BoatThreadSends.detailsOf")(function* (threadId) {
      const record = yield* current(threadId);
      return record
        ? {
            environmentId: record.environmentId,
            localWork: record.localWork,
            ...(record.source && { source: record.source }),
          }
        : null;
    }),
    sourceOf: Effect.fn("BoatThreadSends.sourceOf")(function* (environmentId, threadId) {
      yield* Deferred.await(loaded);
      const record = yield* current(threadId);
      if (record?.state.phase !== "sent" || record.environmentId !== environmentId) return null;
      const { projectId, projectEnvironmentId, projectTitle, checkout } = record;
      if (record.source === "empty") {
        return {
          environmentId,
          projectId,
          folder: "home" as const,
          ...(projectTitle && {
            project: {
              source: "empty" as const,
              title: projectTitle,
              ...(projectEnvironmentId && { environmentId: projectEnvironmentId }),
            },
          }),
        };
      }
      if (record.files) {
        return {
          environmentId,
          projectId,
          ...(record.files.plain
            ? { folder: "sibling" as const }
            : { baseCommit: record.files.commit }),
          ...(record.files.unbornFolder && { unbornFolder: record.files.unbornFolder }),
          ...(projectTitle && {
            project: {
              source: "files" as const,
              title: projectTitle,
              ...(projectEnvironmentId && { environmentId: projectEnvironmentId }),
            },
          }),
        };
      }
      if (!projectTitle) return { environmentId, projectId };
      if (!checkout) return null;
      return {
        environmentId,
        projectId,
        project: {
          ...checkout,
          source: "github" as const,
          title: projectTitle,
          ...(projectEnvironmentId && { environmentId: projectEnvironmentId }),
        },
      };
    }),
    threadOf: Effect.fn("BoatThreadSends.threadOf")(function* (environmentId) {
      yield* Deferred.await(loaded);
      const pending = (yield* SubscriptionRef.get(packing)).get(environmentId);
      if (pending) return pending.input.launch.threadId;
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
