import { CommandId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_UPLOAD_URL_TTL_MS } from "@t3tools/contracts/assets";
import type { BoatConversation, BoatImportThreadInput } from "@t3tools/contracts/boat/threadMove";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import type { BoatKeptLaunch } from "@t3tools/contracts/boat/threadSend";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { findProviderModel, replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { attachmentRelativePath } from "../attachmentStore.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import { quote, type BoatVmSession, type TransferVm } from "./BoatThreadVms.ts";
import {
  BASE_MISSING,
  COMMIT_MISSING,
  GITHUB_SILENT,
  TRANSFER_TOO_LARGE,
  takeLocalWork,
} from "./LocalWork.ts";
import * as ThreadTransfer from "./ThreadTransfer.ts";
import { DELIVERY_SESSION_FILE } from "./ThreadVmImport.ts";
import type { LocalWorkStart } from "./ThreadVmLocalWork.ts";
import { uploadOf } from "./ThreadSendRecord.ts";
import {
  CALL_TIMEOUT,
  checkVmAgent,
  connect,
  noAnswer,
  readVmConfig,
  ThreadDeliveryError,
  type VmClient,
} from "./VmClient.ts";

const LAUNCH_TIMEOUT = "2 minutes";
/** A new VM reports an agent a moment before it has the whole list of its models. */
const MODELS_LIMIT = Duration.seconds(20);
const MAX_MESSAGE_CHARS = 500;

const refused = (message: string, canPass = false) =>
  new ThreadDeliveryError({
    failure: { reason: "refused", message: message.slice(0, MAX_MESSAGE_CHARS) },
    canPass,
  });
const notOnGitHub = (branch: string) =>
  refused(
    `The branch ${branch} is not on GitHub. Push it from the machine that has it and try again, or choose another branch.`,
  );

/** A launch error's own message often says only that it failed. The one that says why is inside. */
function launchErrorText(error: OrchestrationV2ThreadLaunchError): string {
  let text = error.message;
  let cause = error.cause;
  while (Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)) {
    if (cause.message !== "") text = cause.message;
    cause = Predicate.hasProperty(cause, "cause") ? cause.cause : undefined;
  }
  return text;
}

type VmConfig = Pick<ServerConfig, "providers" | "settings">;

/** The model that a new thread of this project gets on this server, or on the VM whose config it is. */
export const defaultSelection = Effect.fnUntraced(function* (
  { providers, settings }: VmConfig,
  projectId: ProjectId,
) {
  const source = { settings: resolveProjectSettings(settings, projectId).settings, providers };
  return resolveNewThreadModelSelection({
    ...source,
    defaultSelection: replaceHiddenModel(source, projectId, source.settings.defaultModelSelection),
    fallbackSelection: replaceHiddenModel(
      source,
      projectId,
      source.settings.fallbackModelSelection,
    ),
    projectId,
    now: yield* Clock.currentTimeMillis,
  }).selection;
});

/**
 * The launch's model and modes on the VM. The VM itself takes any model and swaps a mode it lacks,
 * so this refuses what the VM does not list.
 */
export const resolveOnVm = Effect.fn("ThreadDelivery.resolveOnVm")(function* (
  config: VmConfig,
  input: {
    readonly projectId: ProjectId;
    readonly launch: Pick<BoatKeptLaunch, "modelSelection" | "runtimeMode" | "interactionMode">;
    /** The kind of agent behind the selection on this server. */
    readonly driver: string | null;
  },
) {
  const { driver, launch, projectId } = input;
  const wanted: ModelSelection | null =
    launch.modelSelection ?? (yield* defaultSelection(config, projectId));
  if (wanted === null) return yield* refused("The cloud VM has no default model.");
  const agents = config.providers.filter(
    (provider) => provider.enabled && (driver === null || provider.driver === driver),
  );
  // A second account of an agent has no instance of its own on a VM. An ACP instance is an agent
  // of its own, so another one is no replacement.
  const pick = (able: ReadonlyArray<ServerProvider>) =>
    able.find(({ instanceId }) => instanceId === wanted.instanceId) ??
    (driver === null || driver === "acpRegistry" ? undefined : able[0]);
  const provider = pick(
    agents.filter((agent) => findProviderModel(agent, wanted.model) !== undefined),
  );
  // One without a sign-in can list no models at all, or those that it always has.
  const agent = provider ?? pick(agents);
  if (agent?.status === "error" || agent?.auth.status === "unauthenticated") {
    return yield* new ThreadDeliveryError({
      failure: { reason: "agent-unavailable", agent: agent.displayName ?? agent.driver },
      instanceId: agent.instanceId,
    });
  }
  if (provider === undefined) {
    return yield* new ThreadDeliveryError({
      failure: { reason: "model-unavailable", model: wanted.model },
    });
  }
  const options = yield* OrchestratorMcp.validateModelOptions(
    provider,
    wanted.model,
    wanted.options,
  ).pipe(Effect.mapError(({ message }) => refused(message)));
  const { supportedRuntimeModes: modes = [] } = provider;
  if (launch.runtimeMode !== null && modes.length > 0 && !modes.includes(launch.runtimeMode)) {
    return yield* refused(
      `${provider.displayName ?? provider.instanceId} on the cloud VM has no ${launch.runtimeMode} mode.`,
    );
  }
  if (launch.interactionMode === "plan" && provider.showInteractionModeToggle === false) {
    return yield* refused(
      `${provider.displayName ?? provider.instanceId} on the cloud VM has no plan mode.`,
    );
  }
  return {
    modelSelection: {
      instanceId: provider.instanceId,
      model: wanted.model,
      ...(options === undefined ? {} : { options }),
    } satisfies ModelSelection,
    runtimeMode:
      launch.runtimeMode ??
      resolveProjectSettings(config.settings, projectId).settings.defaultRuntimeMode,
  };
});

const clientHasThread = (client: VmClient, threadId: BoatKeptLaunch["threadId"]) =>
  client[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({ threadIds: [threadId] }).pipe(
    Effect.timeout(CALL_TIMEOUT),
    Effect.map((titles) => titles[threadId] !== undefined),
    Effect.catch(noAnswer),
  );

/** Whether the VM has the thread. A new thread carries its first message from the start. */
export const hasThread = Effect.fn("ThreadDelivery.hasThread")(
  function* (session: BoatVmSession, threadId: BoatKeptLaunch["threadId"], move: boolean) {
    const client = yield* connect(session);
    if (!move) return yield* clientHasThread(client, threadId);
    const { state, continuation } = yield* client[BOAT_WS_METHODS.readThreadPresence]({
      threadId,
      checkMove: true,
    }).pipe(Effect.timeout(CALL_TIMEOUT), Effect.catch(noAnswer));
    return state === "here" && continuation === threadMoveMessageId(threadId);
  },
  Effect.scoped,
  Effect.catchDefect(noAnswer),
);

/** The thread is there already, so a VM that refuses the link does not fail the send. */
const linkPullRequest = (
  client: VmClient,
  command: Extract<OrchestrationV2Command, { type: "thread.pull-request.link" }>,
) =>
  client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command).pipe(
    Effect.timeout(CALL_TIMEOUT),
    Effect.asVoid,
    Effect.catchTags({ RpcClientError: noAnswer, TimeoutError: noAnswer }),
    Effect.catchIf(
      (error) => error._tag !== "ThreadDeliveryError",
      (cause) => Effect.logWarning("A cloud VM did not link the pull request", { cause }),
    ),
  );

interface DeliveryFile {
  readonly attachment: ChatAttachment;
  readonly read: Effect.Effect<Uint8Array, PlatformError.PlatformError>;
}

const upload = Effect.fn("ThreadDelivery.upload")(
  function* (client: VmClient, address: string, { attachment, read }: DeliveryFile) {
    const http = yield* HttpClient.HttpClient;
    const { attachmentId, relativeUrl } = yield* Effect.fromOption(uploadOf(attachment)).pipe(
      Effect.flatMap(client[WS_METHODS.attachmentsCreateUploadUrl]),
      Effect.timeout(CALL_TIMEOUT),
    );
    const { status } = yield* HttpClientRequest.post(new URL(relativeUrl, address)).pipe(
      HttpClientRequest.bodyUint8Array(yield* read, "application/octet-stream"),
      http.execute,
      Effect.timeout(ATTACHMENT_UPLOAD_URL_TTL_MS),
    );
    return { attachment: { ...attachment, id: ChatAttachmentId.make(attachmentId) }, status };
  },
  Effect.catch(noAnswer),
  // The address holds a signature that lets anyone upload.
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
);

/** The local work of a message, as `takeLocalWork` needs it. */
interface DeliveryLocalWork {
  readonly prepared?: boolean;
  readonly unborn?: boolean;
  readonly branch: string | null;
  readonly start: LocalWorkStart | null;
  readonly bundle: DeliveryFile | null;
  /** Null unless the VM can have local work of an earlier message, also when this one has none. */
  readonly formerBranches: ReadonlyArray<string> | null;
}

/** 507 is a full disk. Any other 5xx can come from Boat's proxy while the VM is away. */
const refusesUpload = (status: number) => (status >= 400 && status < 500) || status === 507;

export const takeOnVm = Effect.fn("ThreadDelivery.takeOnVm")(function* (
  session: Pick<TransferVm, "run">,
  input: Parameters<typeof takeLocalWork>[0],
) {
  const result = yield* session
    .run(takeLocalWork(input), 180)
    .pipe(Effect.mapError(({ failure }) => new ThreadDeliveryError({ failure })));
  if (!result) return yield* noAnswer(null);
  const { exitCode, stdout, stderr, timedOut } = result;
  if (timedOut) return yield* new ThreadDeliveryError({ failure: { reason: "timed-out" } });
  if (exitCode === 0) return;
  yield* Effect.logWarning("A cloud VM did not take the local work", { exitCode });
  if (exitCode === TRANSFER_TOO_LARGE) {
    const match = /^transfer-too-large (\d+) (\d+)$/m.exec(stdout);
    const bytes = Number(match?.[1]);
    const maxBytes = Number(match?.[2]);
    if (Number.isSafeInteger(bytes) && Number.isSafeInteger(maxBytes))
      return yield* ThreadTransfer.failure("too-large", bytes, maxBytes);
    return yield* noAnswer(null);
  }
  if (exitCode === GITHUB_SILENT) {
    return yield* refused(
      "The cloud VM cannot reach GitHub, and needs it for this branch. Try again later.",
      true,
    );
  }
  if (exitCode === BASE_MISSING) return yield* notOnGitHub(input.base);
  return yield* refused(
    exitCode === COMMIT_MISSING
      ? "GitHub could not supply a required commit. Refresh the checkout and try again."
      : `The cloud VM could not take the local work. ${stderr.trim().split("\n").at(-1)}`,
  );
});

const importOnVm = Effect.fn("ThreadDelivery.importOnVm")(function* (
  client: VmClient,
  session: BoatVmSession,
  input: BoatImportThreadInput,
  threadId: BoatKeptLaunch["threadId"],
  beforeLaunch: Effect.Effect<void, ThreadDeliveryError> = Effect.void,
) {
  const registered = yield* session
    .run(
      `umask 077; printf %s ${quote(session.sessionId)} > "$HOME/.t3/userdata/${DELIVERY_SESSION_FILE}"`,
    )
    .pipe(Effect.mapError(({ failure }) => new ThreadDeliveryError({ failure })));
  if (registered.exitCode !== 0 || registered.timedOut) return yield* noAnswer(null);
  yield* beforeLaunch;
  const confirmed = yield* client[BOAT_WS_METHODS.importThread](input).pipe(
    Effect.timeout(LAUNCH_TIMEOUT),
    Effect.catchTags({
      BoatImportThreadError: ({ message }) => Effect.fail(refused(message)),
      EnvironmentAuthorizationError: ({ message }) => Effect.fail(refused(message)),
      RpcClientError: noAnswer,
      TimeoutError: noAnswer,
    }),
  );
  if (confirmed !== threadMoveMessageId(threadId)) return yield* noAnswer(null);
});

/**
 * Gives the VM the thread, as the app does on any machine: uploads first, then the launch. Returns
 * once the VM has the thread, also when an earlier call brought it there.
 */
export const deliver = Effect.fn("ThreadDelivery.deliver")(
  function* (input: {
    readonly session: BoatVmSession;
    readonly projectId: ProjectId;
    readonly launch: BoatKeptLaunch;
    readonly conversation?: BoatConversation;
    readonly driver: string | null;
    readonly files: ReadonlyArray<DeliveryFile>;
    /** Brings the source's settings to the VM, or notes that it did not work. */
    readonly handOverSettings?: (client: VmClient) => Effect.Effect<void>;
    readonly localWork: DeliveryLocalWork;
    /** Runs just before the launch leaves, after which the VM may have it. */
    readonly beforeLaunch: (
      conversation?: BoatConversation,
    ) => Effect.Effect<void, ThreadDeliveryError>;
  }) {
    const { localWork, projectId, session } = input;
    const { pullRequest, ...launch } = input.launch;
    const client = yield* connect(session);
    const link = pullRequest
      ? linkPullRequest(client, {
          type: "thread.pull-request.link",
          // The VM takes a repeat of it once, so a link that somebody removed meanwhile stays away.
          commandId: CommandId.make(`${launch.commandId}:pull-request`),
          threadId: launch.threadId,
          source: "manual",
          ...pullRequest,
        })
      : Effect.void;
    // A VM that just started takes most of a second for each call. New settings would change this one.
    const early = input.handOverSettings
      ? undefined
      : yield* readVmConfig(client).pipe(Effect.forkScoped);
    const readConfig = early ? Fiber.join(early) : readVmConfig(client);
    const existing = yield* clientHasThread(client, launch.threadId);
    const { conversation } = input;
    const plain = launch.workspaceStrategy.type === "root" && !!localWork.start;
    const folder = plain ? localWork.start?.transfer : undefined;
    if (plain && (!conversation || !folder)) return yield* ThreadTransfer.failure("snapshot-lost");
    if (plain && !(yield* readConfig).environment.capabilities.boatFolderMoves)
      return yield* ThreadTransfer.failure("update-vm");
    if (existing) {
      if (!conversation) return yield* link;
      return yield* importOnVm(
        client,
        session,
        { projectId, conversation, baseRef: null, branch: null, ...(folder && { folder }) },
        launch.threadId,
      );
    }
    const { workspaceStrategy } = launch;
    const baseRef = localWork.start ? (localWork.branch ?? localWork.start.commit) : session.branch;
    if (baseRef === null && workspaceStrategy.type === "worktree") {
      const asked = workspaceStrategy.baseRef ?? localWork.branch;
      return yield* asked === null
        ? refused("The project on the cloud VM has no branch checked out.")
        : notOnGitHub(asked);
    }
    // First, because the thread can need a model that only they name.
    if (input.handOverSettings) yield* input.handOverSettings(client);
    let refusal: ThreadDeliveryError | undefined;
    const { config, choice } = yield* Effect.suspend(() => {
      if (!refusal) return readConfig;
      // Boat writes the sign-ins a moment after it starts T3 Code.
      const check = refusal.instanceId
        ? checkVmAgent(client, refusal.instanceId).pipe(Effect.ignore)
        : Effect.void;
      return Effect.andThen(check, readVmConfig(client));
    }).pipe(
      Effect.flatMap((config) =>
        Effect.map(resolveOnVm(config, input), (choice) => ({ config, choice })),
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          refusal = error;
        }),
      ),
      Effect.retry({
        schedule: Schedule.spaced("1 second").pipe(Schedule.upTo({ duration: MODELS_LIMIT })),
        while: ({ failure }) => failure.reason !== "no-answer",
      }),
    );
    const send = (file: DeliveryFile) =>
      upload(client, session.address, file).pipe(
        Effect.flatMap(({ attachment, status }) => {
          if (status >= 200 && status < 300) return Effect.succeed(attachment);
          return refusesUpload(status)
            ? Effect.fail(refused(`The cloud VM did not take the file ${attachment.name}.`))
            : noAnswer({ _tag: `HTTP ${status}` });
        }),
      );
    const attachments = yield* Effect.forEach(input.files, send);
    if (
      !localWork.prepared &&
      baseRef !== null &&
      (localWork.start !== null || localWork.formerBranches !== null)
    ) {
      const bundle = localWork.bundle && (yield* send(localWork.bundle));
      yield* takeOnVm(session, {
        ...localWork,
        plain,
        ...(conversation && { branch: null }),
        formerBranches: localWork.formerBranches ?? [],
        threadId: launch.threadId,
        base: baseRef,
        bundleFile: bundle && attachmentRelativePath(bundle),
      });
    }
    if (conversation) {
      const resolved = { ...conversation, ...choice };
      return yield* importOnVm(
        client,
        session,
        {
          projectId,
          conversation: resolved,
          ...(folder && { folder }),
          baseRef: localWork.start ? null : baseRef,
          branch: localWork.start
            ? localWork.branch
            : (session.branch?.replace(/^origin\//, "") ?? null),
        },
        launch.threadId,
        input.beforeLaunch(resolved),
      );
    }
    const { context, ...message } = launch.initialMessage;
    const onVm = remapComposerContextAttachments(context, message.attachments, attachments);
    // The playbook link in a triage draft points to a file on the project machine.
    const text = isTriagePrompt(message.text)
      ? replaceTriagePlaybookLink(
          message.text,
          (yield* client[WS_METHODS.serverPrepareTriage]({ client: {} }).pipe(
            Effect.timeout(CALL_TIMEOUT),
            Effect.catch(noAnswer),
            Effect.catchDefect(noAnswer),
          )).prompt,
        )
      : message.text;
    yield* input.beforeLaunch();
    yield* client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
      ...launch,
      ...choice,
      projectId,
      workspaceStrategy:
        workspaceStrategy.type === "root" || baseRef === null
          ? { type: "root" }
          : {
              ...workspaceStrategy,
              baseRef,
              // The local base has commits that GitHub's branch of the same name lacks.
              startFromOrigin:
                localWork.start === null &&
                (workspaceStrategy.startFromOrigin ?? config.settings.newWorktreesStartFromOrigin),
            },
      initialMessage: { ...message, text, attachments, ...(onVm && { context: onVm }) },
    }).pipe(
      Effect.timeout(LAUNCH_TIMEOUT),
      Effect.catchTags({
        // The only thread with this id is the one that an earlier launch of this send made.
        OrchestrationV2ThreadLaunchError: Effect.fnUntraced(function* (error) {
          if (error.threadIdTaken || (yield* clientHasThread(client, launch.threadId))) return;
          return yield* refused(launchErrorText(error));
        }),
        EnvironmentAuthorizationError: ({ message }) => Effect.fail(refused(message)),
        RpcClientError: noAnswer,
        TimeoutError: noAnswer,
      }),
    );
    yield* link;
  },
  Effect.scoped,
  // A lost connection reaches some calls as a defect.
  Effect.catchDefect(noAnswer),
);
