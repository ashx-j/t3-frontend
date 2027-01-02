import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadInput,
  type BoatDeleteThreadResult,
} from "@t3tools/contracts/boat/threadDelete";
import {
  BoatThreadVmError,
  type BoatPairThreadVmInput,
  type BoatPairThreadVmResult,
  type BoatStartThreadVmInput,
  type BoatThreadProject,
  type BoatReadThreadVmsResult,
  type BoatThreadVm,
  type BoatThreadVmPower,
  type BoatWakeThreadVmInput,
} from "@t3tools/contracts/boat/threadVm";
import {
  ExecutionEnvironmentDescriptor,
  type RepositoryIdentity,
} from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { getPairingTokenFromUrl, setPairingTokenOnUrl } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { BOOT_SERVICE_UNIT_FILE } from "../cloud/bootService.ts";
import { DEFAULT_PORT } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatApi from "./BoatApi.ts";
import { BOAT_LABEL, boatServerVersion, extraLabels, INSTALL_LABEL } from "./boatLabels.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import {
  decodeThreadVmRecord,
  type GitHubCheckout,
  THREAD_VM_RECORD_FILE,
} from "./ThreadVmRecord.ts";
import {
  encodeThreadVmRequest,
  THREAD_VM_REQUEST_VARIABLE,
  threadVmIdVariable,
  threadVmProjectVariable,
  threadVmSourceVariable,
} from "./ThreadVmRequest.ts";
import { hasExpectedEnvironment, makeSpareVm } from "./SpareVm.ts";
import { removeTransfer } from "./transfer.ts";
import { connect, noAnswer } from "./VmClient.ts";

/** Covers a VM whose T3 Code never comes up. The server on a VM moves it on while there is work. */
const DEFAULT_AUTO_STOP = Duration.hours(1);
const POLL_INTERVAL = "1 second";
/** A fork or a cold wake needs about 25 seconds until T3 Code answers. */
const BOOT_LIMIT = "3 minutes";
const PROJECT_LIMIT = "15 minutes";
/** Boat needs 1 minute for the VM's pre-stop file and tries a failed save for 5. */
const STOP_LIMIT = "8 minutes";
/** Clients of several devices ask about the same VMs. */
const LIST_AGE = "3 seconds";
/** A VM that still ran this long after a timer was due handled it, and keeps the label. */
const LABEL_GRACE_MS = Duration.toMillis("10 minutes");
/** A sleeping VM lets a request hang. */
const PROBE_TIMEOUT = "5 seconds";
const COMMAND_TIMEOUT_SECONDS = 30;
/** A little more than the start command waits for T3 Code. */
const START_TIMEOUT_SECONDS = 50;
const MAX_MESSAGE_CHARS = 500;
/** For a command of a sign-in, which may take 50 MB into the checkout. */
const SESSION_COMMAND_TIMEOUT_SECONDS = 180;
/** How long a running VM may stay silent before T3 Code's port, then its service, gets a push. */
const HOST_GRACE_MS = 15_000;
const SERVICE_GRACE_MS = 40_000;
const JUST_READY_MS = 5_000;
/** Boat can still show the old state right after a resume. */
const RESUME_GRACE_MS = 10_000;

/** `running` means that one of Boat's own agents works; commands run in all three. */
const ACCEPTS_COMMANDS: ReadonlySet<string> = new Set(["ready", "idle", "running"]);

/** A client redeems the link at once. Boat keeps what a command printed for a day. */
export const PAIRING_MINUTES = 1;
/** A short session for settings before the project is ready or when the VM wakes. */
const SETTINGS_SESSION_MINUTES = 5;
const REVOKE_TIMEOUT = "20 seconds";

const T3 = 'PATH="$HOME/.local/bin:$PATH" t3';
const RECORD = `"$HOME/.t3/userdata/${THREAD_VM_RECORD_FILE}"`;
const READ_RECORD = `cat ${RECORD}`;
/** Waits up to 5 seconds on the VM for what ends the wait, so that it costs one call instead of many. */
const AWAIT_RECORD = `for _ in {1..50}; do grep -qE '"phase":"(ready|failed)"|"source":"files"' ${RECORD} 2>/dev/null && break; sleep 0.1; done; ${READ_RECORD}`;
const HOST_PORT = `"$HOME/.ascii/host" ${DEFAULT_PORT} --public`;
/** Starts a service that systemd skipped, and leaves a running one and its turns alone. */
const START_SERVICE = `XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user start --no-block ${BOOT_SERVICE_UNIT_FILE}`;
/** Only for a VM without a project, which has no turns to cut. */
const RESTART_SERVICE = `${T3} service restart`;

/** `server.updateSettings` asks for the second one when a change names an MCP server. */
const CHANGE_SETTINGS = " --scope settings:write --scope providers:manage";

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** A short sign-in of this server on a VM, as an ordinary client. */
export interface BoatVmSession {
  readonly sessionId: string;
  readonly checkout?: GitHubCheckout;
  readonly sandboxId: string;
  readonly address: string;
  readonly token: Redacted.Redacted;
  /** The branch that was asked for, as the VM's checkout names it. Null when it has none such. */
  readonly branch: string | null;
  /** Runs a command in the project's folder. */
  readonly run: (command: string) => Effect.Effect<BoatApi.BoatCommandResult, BoatThreadVmError>;
}

export interface TransferVm {
  readonly address: string;
  readonly ready: Effect.Effect<void | GitHubCheckout, BoatThreadVmError>;
  /** Null after a wake. The caller registers again before continuing. */
  readonly run: (
    command: string,
    timeoutSeconds?: number,
  ) => Effect.Effect<BoatApi.BoatCommandResult | null, BoatThreadVmError>;
}

export interface ThreadVmsOnBoat {
  /** When Boat was asked. */
  readonly at: number;
  readonly environmentIds: ReadonlySet<string>;
  /** By environment id, without the ids that several VMs claim and the VMs of deleted threads. */
  readonly sandboxes: ReadonlyMap<string, BoatApi.BoatSandbox>;
}

type VmRequest = BoatStartThreadVmInput & {
  readonly files?: boolean;
  readonly fallback?: GitHubCheckout;
  readonly expectedCheckout?: GitHubCheckout;
};

/** The VMs this server starts for threads. `ThreadVm.ts` is the other side, on such a VM. */
export class BoatThreadVms extends Context.Service<
  BoatThreadVms,
  {
    /** Every VM started since this server did, then again after each change. */
    readonly changes: Stream.Stream<ReadonlyArray<BoatThreadVm>>;
    /**
     * Returns at once; `changes` has the progress and a failure. A repeated call joins the first
     * and, after a failure, continues with the VM that exists.
     */
    readonly start: (
      input: VmRequest,
      trigger?: "legacy" | "select" | "compose" | "send",
    ) => Effect.Effect<void>;
    readonly noteActivity: Effect.Effect<void>;
    /**
     * Wakes the VM if it sleeps and creates a new one-time code on it. Another server may have
     * started the VM. Waits for a `start` of the same VM.
     */
    readonly pair: (
      input: BoatPairThreadVmInput,
    ) => Effect.Effect<BoatPairThreadVmResult, BoatThreadVmError>;
    /** Like `start`, but waits until the VM has the project. */
    readonly ready: (input: VmRequest) => Effect.Effect<void | GitHubCheckout, BoatThreadVmError>;
    readonly transferVm: (input: VmRequest) => Effect.Effect<TransferVm, BoatThreadVmError>;
    readonly clearTransfer: (
      environmentId: EnvironmentId,
      tryId: string,
      keepArrived?: boolean,
    ) => Effect.Effect<void>;
    /** Every VM of a thread that is not deleted. Asks Boat only, so it wakes none. */
    readonly read: Effect.Effect<BoatReadThreadVmsResult, BoatThreadVmError>;
    readonly exists: (environmentId: EnvironmentId) => Effect.Effect<boolean, BoatThreadVmError>;
    /** Returns once T3 Code answers on the VM. Calls for one VM join. */
    readonly wake: (input: BoatWakeThreadVmInput) => Effect.Effect<void, BoatThreadVmError>;
    /** What the last answer to `read` listed. Null before the first. */
    readonly onBoat: Stream.Stream<ThreadVmsOnBoat | null>;
    /**
     * Wakes the VM if it sleeps and signs in there. Fails when the VM is gone, and never starts
     * another one. The sign-in ends with the scope, or after `ttlMinutes` if the VM cannot be told.
     */
    readonly signIn: (input: {
      readonly environmentId: EnvironmentId;
      /** Fails if Boat does not say that the VM was started for it. */
      readonly projectId: ProjectId;
      readonly project?: BoatThreadProject;
      readonly scratch?: boolean;
      /** Whether to resume a VM in Boat's `error` state, which loses what came after its snapshot. */
      readonly repairs: boolean;
      readonly ttlMinutes: number;
      /** A branch on GitHub, or null for the one that is checked out. */
      readonly branch: string | null;
      /** Whether the sign-in may also change the settings of the VM's T3 Code. */
      readonly changesSettings?: boolean;
    }) => Effect.Effect<BoatVmSession, BoatThreadVmError, Scope.Scope>;
    /**
     * Deletes the VM of a thread without waking it, and then forgets it. Never deletes a sandbox that
     * could be something else. Ends other work on the VM first. When it fails, nothing has changed.
     */
    readonly remove: (
      environmentId: EnvironmentId,
      options?: Pick<BoatDeleteThreadInput, "onlyWithVm">,
    ) => Effect.Effect<BoatDeleteThreadResult, BoatDeleteThreadError>;
    /**
     * Ends all work on a VM and starts none on it again, until this server stops. Boat may still have
     * the VM. With `isVmDeleted` it was deleted, so one that still turns up goes too.
     */
    readonly forget: (
      environmentId: EnvironmentId,
      options?: { readonly isVmDeleted: boolean },
    ) => Effect.Effect<void>;
  }
>()("t3/boat/BoatThreadVms") {}

type PlainFailure = Exclude<
  BoatThreadVmError["failure"],
  { readonly reason: "boat" | "project-failed" }
>["reason"];
const failed = (reason: PlainFailure) => new BoatThreadVmError({ failure: { reason } });
/** Can quote the VM, which sets its record and its labels itself. */
const projectFailed = (message: string, githubAccess?: true, repositoryUrl?: string) =>
  new BoatThreadVmError({
    failure: {
      reason: "project-failed",
      message: message.slice(0, MAX_MESSAGE_CHARS),
      ...(githubAccess && { githubAccess, ...(repositoryUrl && { repositoryUrl }) }),
    },
  });

const unexpectedAnswer = () =>
  new BoatThreadVmError({
    failure: { reason: "boat", problem: { reason: "unexpected-answer" } },
  });

const fromBoat = (error: BoatApi.BoatApiError) =>
  error._tag === "BoatNotFoundError"
    ? failed("vm-failed")
    : new BoatThreadVmError({
        failure: { reason: "boat", problem: BoatApi.boatProblem(error) },
      });

/** Boat's answer, or none for a failure that can be gone a second later. */
const unlessPassing = <A>(effect: Effect.Effect<A, BoatApi.BoatApiError>) =>
  effect.pipe(
    Effect.asSome,
    Effect.catchTags({
      BoatConflictError: () => Effect.succeedNone,
      BoatUnavailableError: () => Effect.succeedNone,
    }),
    Effect.mapError(fromBoat),
  );

const isLost = ({ state, dataExpiredAt }: BoatApi.BoatSandbox) =>
  state === "cancelled" || dataExpiredAt !== null;
const isStopping = ({ state, stop }: BoatApi.BoatSandbox) =>
  state === "archiving" || (state !== "archived" && stop !== null && BoatApi.isStopRunning(stop));

export function powerOf(sandbox: BoatApi.BoatSandbox): BoatThreadVmPower["power"] {
  if (isLost(sandbox)) return "lost";
  if (isStopping(sandbox)) return "stopping";
  if (sandbox.state === "error") return "failed";
  return sandbox.state === "archived" ? "asleep" : "awake";
}

/** An ordinary stop ends within 60 milliseconds after its snapshot. */
const SNAPSHOT_GRACE_MS = Duration.toMillis("1 minute");

/**
 * An id for the VM's last stop if what the VM wrote last may be gone. Boat does not say `forced` of
 * every stop that falls back to an older snapshot.
 */
export function lossyStopOf({
  snapshotCompletedAt,
  stop,
  stoppedAt,
}: Pick<BoatApi.BoatSandbox, "snapshotCompletedAt" | "stop" | "stoppedAt">): string | null {
  if (stop?.forced === true) return stop.id;
  if (stoppedAt === null || snapshotCompletedAt === null) return null;
  const isLate = Date.parse(stoppedAt) - Date.parse(snapshotCompletedAt) > SNAPSHOT_GRACE_MS;
  return isLate ? stoppedAt : null;
}

const isLabelledFor = ({ labels }: BoatApi.BoatSandbox, environmentId: EnvironmentId) =>
  labels[BOAT_LABEL.role] === "thread" && labels[BOAT_LABEL.environment] === environmentId;

function wakesAt({ labels, stoppedAt }: BoatApi.BoatSandbox): string | null {
  const dueAt = Option.getOrNull(DateTime.make(labels[BOAT_LABEL.wakeAt] ?? ""));
  if (dueAt === null) return null;
  const isHandled =
    stoppedAt !== null && dueAt.epochMilliseconds + LABEL_GRACE_MS < Date.parse(stoppedAt);
  return isHandled ? null : DateTime.formatIso(dueAt);
}

/**
 * `<owner>/<repository>` that a VM can clone, or null. A checkout of a fork has the fork as
 * `origin`, while its identity is the repository it came from.
 */
export function gitHubRepository(identity: RepositoryIdentity | null) {
  const { canonicalKey, displayName } = identity?.origin ?? identity ?? {};
  // GitHub also serves SSH at ssh.github.com, for networks that block port 22.
  const [, path] = /^(?:ssh\.)?github\.com\/([^/]+\/[^/]+)$/.exec(canonicalKey ?? "") ?? [];
  if (path === undefined) return null;
  return displayName?.toLowerCase() === path.toLowerCase() ? displayName : path;
}

/**
 * Where a sandbox serves `port`. Boat gives `https://<name>.on.boat.dev` as the sandbox's address
 * and serves a hosted port at `https://<name>-<port>.on.boat.dev`. The local fake Boat has one
 * port for each sandbox, which is part of the address it gives.
 */
export function portAddress(sandboxUrl: string, port: number) {
  if (!URL.canParse(sandboxUrl)) return null;
  const url = new URL(sandboxUrl);
  if (url.port !== "") return url.origin;
  const [name, ...domain] = url.hostname.split(".");
  return `${url.protocol}//${[`${name}-${port}`, ...domain].join(".")}`;
}

/** A VM keeps the repository of its first start. */
const assertStartedFor = (labels: Readonly<Record<string, string>>, repository: string) => {
  const startedFor = labels[BOAT_LABEL.repository];
  if (startedFor?.toLowerCase() === repository.toLowerCase()) return Effect.void;
  return Effect.fail(
    projectFailed(
      `This cloud VM was started for ${startedFor ?? "another repository"}. Start a new cloud thread for another repository.`,
    ),
  );
};

const decodeDescriptor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
      capabilities: Schema.optionalKey(
        Schema.Struct({ boatFileProjects: Schema.optionalKey(Schema.Boolean) }),
      ),
    }),
  ),
);
/** What a T3 says about itself is a few KB, and a VM could send without end. */
const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const decodePairing = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pairUrl: Schema.URLFromString })),
);
const decodeSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String, token: Schema.String })),
);

/** Prints how the checkout names a branch of GitHub, which may be new there, or an empty line. */
const findBranch = (branch: string | null) => {
  if (branch === null) return "{ git symbolic-ref --quiet --short HEAD || echo; }";
  const [local, remote] = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  const has = (ref: string) => `git show-ref --verify --quiet ${quote(ref)}`;
  const fetch = `GIT_TERMINAL_PROMPT=0 git fetch --quiet origin ${quote(`+${local}:${remote}`)} >/dev/null 2>&1`;
  return `{ { ${has(local)} && echo ${quote(branch)}; } || { { ${has(remote)} || ${fetch}; } && echo ${quote(`origin/${branch}`)}; } || echo; }`;
};

export const makeSubdirectoryOf = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  /** The project's folder in its checkout, with `/` between the parts, or null for the root. */
  return Effect.fnUntraced(function* (workspaceRoot: string, rootPath?: string) {
    if (rootPath === undefined) return null;
    const realPath = (value: string) =>
      fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
    const relative = path.relative(yield* realPath(rootPath), yield* realPath(workspaceRoot));
    return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
      ? null
      : relative.replaceAll(path.sep, "/");
  });
});

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const spare = yield* makeSpareVm;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const agentFiles = yield* AgentFiles.AgentFiles;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const home = yield* HostProcess.HomeDirectory;
  const ownId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const subdirectoryOf = yield* makeSubdirectoryOf;
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const sourceVariable = (project: BoatThreadProject) =>
    threadVmSourceVariable(project).pipe(Effect.provideService(Digest.Digest, digest));
  const projectVariable = (projectId: ProjectId, external = false) =>
    threadVmProjectVariable(projectId, external).pipe(Effect.provideService(Digest.Digest, digest));
  const idVariable = (environmentId: EnvironmentId) =>
    threadVmIdVariable(environmentId).pipe(Effect.provideService(Digest.Digest, digest));
  const scope = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<EnvironmentId>();
  const labels = yield* extraLabels;
  const version = yield* boatServerVersion;
  const autoStopSeconds = yield* Config.schema(
    Schema.NumberFromString.check(Schema.isGreaterThan(0)),
    "T3_BOAT_VM_AUTO_STOP_MINUTES",
  ).pipe(
    Config.map((minutes) => Math.ceil(minutes * 60)),
    Config.option,
    Config.map(Option.getOrUndefined),
  );

  /**
   * Labels alone do not make a thread VM, because any sandbox of the account can change its own. The
   * variable proves that the VM was made for the environment that its label names. Servers under
   * development and installs do not see each other's VMs.
   */
  const listThreadVms = (wanted: Readonly<Record<string, string>>) =>
    boat.listSandboxes({ ...wanted, [BOAT_LABEL.role]: "thread" }, "environmentId").pipe(
      Effect.flatMap(Effect.forEach(spare.withAssigned)),
      Effect.mapError(fromBoat),
      Effect.flatMap((sandboxes) =>
        sandboxes.some(({ variables }) => variables === null)
          ? Effect.fail(unexpectedAnswer())
          : Effect.filter(
              sandboxes.filter((vm) => vm.labels[INSTALL_LABEL] === labels[INSTALL_LABEL]),
              (vm) =>
                idVariable(EnvironmentId.make(vm.labels[BOAT_LABEL.environment] ?? "")).pipe(
                  Effect.map((own) => vm.variables?.includes(own) === true),
                ),
            ),
      ),
    );

  type StartedVm = BoatThreadVm & {
    readonly sourceKey: string | undefined;
    readonly sandboxId?: string;
    readonly checkout?: GitHubCheckout;
    readonly canReceive?: "files" | "empty" | GitHubCheckout | undefined;
  };
  const vms = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, StartedVm>>(new Map());
  /** Apart for a wake that may repair, which must not get the failure of one that may not. */
  const wakes = new Map<string, Fiber.Fiber<void, BoatThreadVmError>>();

  /** The VMs of deleted threads. */
  const forgotten = yield* SubscriptionRef.make<ReadonlySet<EnvironmentId>>(new Set());
  const isForgotten = (environmentId: EnvironmentId) =>
    Effect.map(SubscriptionRef.get(forgotten), (ids) => ids.has(environmentId));
  /** Ends `effect` once the VM's thread is deleted. */
  const unlessForgotten = <A, E>(
    environmentId: EnvironmentId,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | BoatThreadVmError> =>
    Effect.raceFirst(
      SubscriptionRef.changes(forgotten).pipe(
        Stream.filter((ids) => ids.has(environmentId)),
        Stream.runHead,
        Effect.andThen(Effect.fail(failed("vm-failed"))),
      ),
      Effect.flatMap(isForgotten(environmentId), (isGone) => (isGone ? Effect.never : effect)),
    );

  /** The environment of each VM that this server deleted, by its `idVariable`. */
  const deletedVariables = new Map<string, EnvironmentId>();
  /** The sandboxes that need no other try. */
  const deletedSandboxes = new Set<string>();
  /**
   * Deletes a VM that Boat made although its answer to the fork got lost, or that another of the
   * user's servers was just making, when the thread was deleted here.
   */
  const removeLateVms = (sandboxes: ReadonlyArray<BoatApi.BoatSandbox>) =>
    Effect.forEach(
      sandboxes.filter(
        (sandbox) =>
          !deletedSandboxes.has(sandbox.id) &&
          sandbox.variables?.some((name) => {
            const environmentId = deletedVariables.get(name);
            return environmentId !== undefined && isLabelledFor(sandbox, environmentId);
          }),
      ),
      ({ id }) => {
        deletedSandboxes.add(id);
        return boat.deleteSandbox(id).pipe(
          Effect.catch((cause) => {
            // Another key made it, so no try can work.
            if (cause._tag !== "BoatKeyNotAllowedError") deletedSandboxes.delete(id);
            return Effect.logWarning("Could not delete the VM of a deleted thread", { cause });
          }),
        );
      },
      { discard: true },
    ).pipe(Effect.forkIn(scope));

  const onBoat = yield* SubscriptionRef.make<ThreadVmsOnBoat | null>(null);
  const [list, forgetList] = yield* Effect.cachedInvalidateWithTTL(
    Effect.zip(Clock.currentTimeMillis, listThreadVms(labels)).pipe(
      Effect.tap(([, sandboxes]) => removeLateVms(sandboxes)),
      Effect.zip(SubscriptionRef.get(forgotten)),
      Effect.flatMap(([[at, sandboxes], gone]) => {
        const environmentIds = new Set<string>();
        const powers = new Map<string, BoatThreadVmPower>();
        const byEnvironment = new Map<string, BoatApi.BoatSandbox>();
        for (const sandbox of sandboxes) {
          const environmentId = sandbox.labels[BOAT_LABEL.environment]?.trim();
          if (!environmentId) continue;
          environmentIds.add(environmentId);
          if (gone.has(EnvironmentId.make(environmentId))) continue;
          const usable = hasExpectedEnvironment(sandbox);
          const power = usable ? powerOf(sandbox) : "failed";
          // A VM can change its own labels, so one of two could pose as the other.
          if (!usable || powers.has(environmentId)) byEnvironment.delete(environmentId);
          else byEnvironment.set(environmentId, sandbox);
          powers.set(environmentId, {
            environmentId: EnvironmentId.make(environmentId),
            power,
            wakesAt: power === "asleep" ? wakesAt(sandbox) : null,
          });
        }
        return SubscriptionRef.set(onBoat, {
          at,
          environmentIds,
          sandboxes: byEnvironment,
        }).pipe(Effect.as([...powers.values()]));
      }),
      Effect.withSpan("BoatThreadVms.list"),
    ),
    (exit) => (Exit.isSuccess(exit) ? LIST_AGE : 0),
  );

  const find = Effect.fn("BoatThreadVms.find")(function* (environmentId: EnvironmentId) {
    const [sandbox, ...others] = yield* listThreadVms({ [BOAT_LABEL.environment]: environmentId });
    // A VM can change its own labels, so one of these could pose as the other.
    if (others.length > 0) {
      yield* Effect.logWarning("Several VMs on Boat claim one environment id", { environmentId });
      return yield* failed("vm-failed");
    }
    if (sandbox && !hasExpectedEnvironment(sandbox)) return yield* failed("vm-failed");
    return sandbox;
  });

  /**
   * The sandbox that was made for the environment. Its variable proves that, because a VM can change
   * only its labels. Its labels tell it from a copy that the user made by hand, which has all variables
   * of its source and no label.
   */
  const findToDelete = Effect.fn("BoatThreadVms.findToDelete")(function* (
    environmentId: EnvironmentId,
  ) {
    const own = yield* idVariable(environmentId);
    // All of them, so that one with other labels counts as uncertain and not as gone.
    const sandboxes = yield* boat
      .listSandboxes({})
      .pipe(Effect.flatMap(Effect.forEach(spare.withAssigned)));
    const proven = sandboxes.filter(({ variables }) => variables?.includes(own));
    const [vm, ...copies] = proven.filter((sandbox) => isLabelledFor(sandbox, environmentId));
    if (vm !== undefined && copies.length === 0) return vm;
    if (proven.length > 0) return "not-certain";
    if (sandboxes.some(({ variables }) => variables === null)) {
      return yield* new BoatApi.BoatAnswerInvalidError({ operation: "listSandboxes" });
    }
    return "not-found";
  });

  const run = (
    sandboxId: string,
    command: string,
    timeoutSeconds = COMMAND_TIMEOUT_SECONDS,
    env?: Readonly<Record<string, string>>,
  ) => boat.runCommand({ sandboxId, command, timeoutSeconds, ...(env && { env }) });

  /** Boat's word, because the VM can change its labels and its own record. */
  const isStartedFor = (
    { variables }: Pick<BoatApi.BoatSandbox, "variables">,
    projectId: ProjectId,
    external = false,
  ) =>
    Effect.map(projectVariable(projectId, external), (name) => variables?.includes(name) === true);
  const confirmProject = Effect.fn("BoatThreadVms.confirmProject")(function* (
    sandbox: BoatApi.BoatSandbox,
    { projectId, project }: BoatStartThreadVmInput,
  ) {
    if (
      (yield* isStartedFor(sandbox, projectId, project !== undefined)) &&
      (!project || sandbox.variables?.includes(yield* sourceVariable(project)))
    ) {
      return;
    }
    return yield* sandbox.variables === null
      ? unexpectedAnswer()
      : projectFailed(
          "T3 Code cannot confirm that this cloud VM belongs to this project. Start a new cloud thread.",
        );
  });

  const repositoryName = (url: string) =>
    url.slice("https://github.com/".length).replace(/\.git$/, "");

  const wrongCheckout = (
    expected: GitHubCheckout | undefined,
    actual: GitHubCheckout | undefined,
  ) =>
    expected &&
    (!actual ||
      repositoryName(expected.repositoryUrl).toLowerCase() !==
        repositoryName(actual.repositoryUrl).toLowerCase() ||
      expected.subdirectory !== actual.subdirectory)
      ? projectFailed(
          "The project no longer matches the saved checkout. Restore its original GitHub remote and project folder, then retry.",
        )
      : undefined;

  const readProject = Effect.fn("BoatThreadVms.readProject")(function* ({
    projectId,
    project: description,
    files,
    expectedCheckout,
  }: VmRequest) {
    const found = yield* projects.getById(projectId).pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not read the project", { cause })),
      Effect.mapError(() => failed("project-not-found")),
    );
    if (description) {
      if (Option.isSome(found)) {
        return yield* projectFailed(
          "This project id already belongs to a project on this machine.",
        );
      }
      return {
        project: {
          id: projectId,
          title: description.title,
          environmentId: description.environmentId,
          scripts: description.scripts ?? [],
        },
        subdirectory: description.source === "empty" ? null : (description.subdirectory ?? null),
        repository:
          description.source === "empty"
            ? null
            : description.source === "files"
              ? "files"
              : repositoryName(description.repositoryUrl),
      };
    }
    if (Option.isNone(found)) return yield* failed("project-not-found");
    const project = found.value;
    // A retry can still clone the project once its folder is gone.
    if (
      expectedCheckout &&
      !files &&
      !(yield* fs.exists(project.workspaceRoot).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return {
        project,
        repository: repositoryName(expectedCheckout.repositoryUrl),
        subdirectory: expectedCheckout.subdirectory,
      };
    }
    const identity = yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
    const repository = gitHubRepository(identity);
    if ((files || repository === null) && !(yield* folders.isScratchProject(projectId))) {
      const rootPath =
        identity?.rootPath ??
        (yield* git
          .execute({
            operation: "BoatThreadVms.projectRoot",
            cwd: project.workspaceRoot,
            args: ["rev-parse", "--show-toplevel"],
          })
          .pipe(
            Effect.map(({ stdout }) => stdout.trimEnd()),
            Effect.orElseSucceed(() => undefined),
          ));
      return {
        project,
        repository: "files",
        subdirectory: yield* subdirectoryOf(project.workspaceRoot, rootPath),
      };
    }
    return {
      project,
      repository,
      subdirectory: yield* subdirectoryOf(project.workspaceRoot, identity?.rootPath),
    };
  });

  /** Use global Git settings alone when this machine has no checkout. */
  const readAuthor = Effect.fn("BoatThreadVms.readAuthor")(function* (cwd: string | undefined) {
    const read = (key: string) =>
      git
        .execute({
          operation: "BoatThreadVms.readAuthor",
          cwd: cwd ?? home,
          args: ["config", ...(cwd === undefined ? ["--global"] : []), "--get", key],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map(({ stdout }) => stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
    const [name, email] = yield* Effect.all([read("user.name"), read("user.email")]);
    return { ...(name === "" ? {} : { name }), ...(email === "" ? {} : { email }) };
  });

  /** What a new VM for this project has to know, also if an earlier start broke off before it heard. */
  const describeVm = Effect.fn("BoatThreadVms.describeVm")(function* (
    input: VmRequest,
    { project, repository, subdirectory }: Effect.Success<ReturnType<typeof readProject>>,
  ) {
    const serverSettings = yield* settings.getSettings.pipe(Effect.orDie);
    const local = "workspaceRoot" in project;
    const environmentId = local ? ownId : project.environmentId;
    const details = {
      id: project.id,
      title: project.title,
      ...(environmentId && { environmentId }),
      scripts: local ? resolveProjectScripts(serverSettings, project) : project.scripts,
    };
    return yield* encodeThreadVmRequest({
      version: 1,
      environmentId: input.environmentId,
      ...(autoStopSeconds !== undefined && { autoStopSeconds }),
      project:
        repository === null
          ? { ...details, source: "empty" }
          : {
              ...details,
              ...(repository === "files"
                ? { source: "files" as const }
                : {
                    source: "github" as const,
                    ...(environmentId && { allowFileFallback: true as const }),
                    repositoryUrl: `https://github.com/${repository}`,
                  }),
              subdirectory,
            },
      ...(repository !== null && {
        author: yield* readAuthor(local ? project.workspaceRoot : undefined),
      }),
    }).pipe(
      Effect.mapError(() =>
        projectFailed("A cloud VM cannot use the name of the repository or the project's folder."),
      ),
    );
  });

  const fork = Effect.fn("BoatThreadVms.fork")(function* (
    input: VmRequest & Pick<StartedVm, "sourceKey">,
    { project, repository }: Effect.Success<ReturnType<typeof readProject>>,
    request: string,
  ) {
    const template = yield* templates.find;
    const preferences = (yield* settings.getSettings.pipe(Effect.orDie)).boat;
    const size = preferences.machineSize;
    // Keep the original default key even when competing starters prefer different sizes.
    const idempotencyKey = `${input.environmentId}:default`;
    const variables = [
      yield* projectVariable(project.id, !("workspaceRoot" in project)),
      ...(input.sourceKey ? [input.sourceKey] : []),
      yield* idVariable(input.environmentId),
    ];
    const newVm = {
      sourceId: template.sandboxId,
      idempotencyKey,
      env: {
        [THREAD_VM_REQUEST_VARIABLE]: request,
        ...Object.fromEntries(variables.map((name) => [name, "1"])),
      },
      labels: {
        ...labels,
        [BOAT_LABEL.role]: "thread",
        [BOAT_LABEL.environment]: input.environmentId,
        [BOAT_LABEL.repository]: repository ?? "empty",
        [BOAT_LABEL.version]: version,
      },
      size,
      ttlSeconds: autoStopSeconds ?? Duration.toSeconds(DEFAULT_AUTO_STOP),
    } as const;
    const claimed = yield* spare
      .claim(template, preferences, { ...newVm, variables })
      .pipe(
        Effect.mapError((error) => (error._tag === "BoatThreadVmError" ? error : fromBoat(error))),
      );
    const ordinary = (
      template.environment === null
        ? boat.forkSandbox(newVm)
        : boat.forkSandbox({ ...newVm, environment: template.environment })
    ).pipe(
      // The user renamed or deleted it since. Another key, because Boat binds one to its request.
      Effect.catchIf(
        (error) =>
          error._tag === "BoatRequestRejectedError" && error.code === "unknown_environment",
        () => boat.forkSandbox({ ...newVm, idempotencyKey: `${idempotencyKey}:own-environment` }),
      ),
    );
    const id =
      claimed ??
      (yield* ordinary.pipe(
        spare.withCapacity,
        Effect.mapError((error) =>
          error._tag === "BoatNotFoundError" ? failed("template-missing") : fromBoat(error),
        ),
      )).id;
    yield* forgetList;
    // A fork request takes no name, and a VM works without one.
    yield* boat
      .updateSandbox({ sandboxId: id, name: `T3 Code thread: ${project.title}`.slice(0, 120) })
      .pipe(Effect.ignore({ log: true }), Effect.forkIn(scope));
    return { sandboxId: id, claimed: claimed !== undefined };
  });

  /**
   * Without a length, Boat counts the one the VM last asked for from now on. True once Boat took
   * the call, which does not mean that the VM runs.
   */
  const makeResume = (sandboxId: string) => {
    let retried = false;
    const start = boat.resumeSandbox({ sandboxId }).pipe(Effect.tap(forgetList), Effect.as(true));
    // Return to the wake loop after a capacity wait. Another starter may have changed the VM's state.
    const first = spare.withCapacity(
      start,
      Effect.sync(() => {
        retried = true;
        return false;
      }),
    );
    return Effect.suspend(() => (retried ? start : first)).pipe(
      unlessPassing,
      Effect.map(Option.contains(true)),
    );
  };

  /**
   * Ends a stop that is under way, and says when it resumed the VM for that. Boat gives the
   * machine back in the middle of a stop if it can, and else refuses until the stop is over.
   */
  const endStop = Effect.fn("BoatThreadVms.endStop")(
    function* ({ sandboxId, resume }: ReachAttempt) {
      while (true) {
        const answer = yield* boat.getSandbox(sandboxId).pipe(unlessPassing);
        if (
          Option.isSome(answer) &&
          (!isStopping(answer.value) || answer.value.state === "error" || isLost(answer.value))
        )
          return undefined;
        if (Option.isSome(answer) && (yield* resume)) {
          return yield* Clock.currentTimeMillis;
        }
        yield* Effect.sleep(POLL_INTERVAL);
      }
    },
    Effect.timeoutOrElse({ duration: STOP_LIMIT, orElse: () => Effect.fail(failed("timed-out")) }),
  );

  interface VmToReach {
    readonly sandboxId: string;
    readonly environmentId: EnvironmentId;
    /** Whether it was there before this call, so it may sleep and hold an older record. */
    readonly existed: boolean;
    /** Whether to resume it from Boat's `error` state. */
    readonly repairs: boolean;
    readonly files?: boolean;
    /** For a VM that may not know it yet. */
    readonly request?: string | undefined;
    /** It was a spare, which only learns its request from the start command. */
    readonly claimed?: boolean;
  }

  type ReachAttempt = VmToReach & { readonly resume: ReturnType<typeof makeResume> };

  /**
   * Returns once T3 Code answers on the VM itself. Boat holds the command until the VM runs. Its own
   * restore starts enabled services several seconds later.
   */
  const startEarly = Effect.fn("BoatThreadVms.startEarly")(function* ({
    sandboxId,
    request,
    claimed,
  }: VmToReach) {
    // A running VM hosts the port itself while T3 Code starts.
    const hosted =
      !claimed &&
      (yield* boat
        .hostPort(sandboxId, DEFAULT_PORT)
        .pipe(Effect.timeout("3 seconds"), Effect.isSuccess));
    yield* run(
      sandboxId,
      `"$HOME/.t3/boat/start" ${DEFAULT_PORT} ${hosted ? "hosted" : "host"}`,
      START_TIMEOUT_SECONDS,
      // Project scripts can hold credentials, and Boat's command history keeps the command itself.
      request ? { [THREAD_VM_REQUEST_VARIABLE]: request } : undefined,
    ).pipe(Effect.ignore);
  });

  /**
   * Resumes the VM once if it is stopped, and waits until it runs commands. Says whether it did, and
   * is undefined when a stop began since `endStop`.
   */
  const awaitRunning = Effect.fn("BoatThreadVms.awaitRunning")(function* (
    vm: ReachAttempt,
    earlierResumeAt: number | undefined,
  ) {
    const { sandboxId, existed, repairs, resume } = vm;
    let starting: Fiber.Fiber<void> | undefined;
    let resumedAt = earlierResumeAt;
    let hasResumed = !existed && earlierResumeAt !== undefined;
    let early = !existed;
    const begin = Effect.gen(function* () {
      early = false;
      starting = yield* startEarly(vm).pipe(Effect.forkChild);
    });
    if (vm.claimed) yield* begin;
    while (true) {
      const answer = yield* boat.getSandbox(sandboxId).pipe(unlessPassing);
      if (Option.isSome(answer)) {
        const { state, url } = answer.value;
        if (
          early &&
          (state === "starting" ||
            state === "provisioned" ||
            state === "cloning" ||
            ACCEPTS_COMMANDS.has(state))
        ) {
          yield* begin;
        }
        const address = url === null ? null : portAddress(url, DEFAULT_PORT);
        if (ACCEPTS_COMMANDS.has(state) && address !== null)
          return { address, hasResumed, starting };
        if (isStopping(answer.value) && resumedAt === undefined) return undefined;
        const now = yield* Clock.currentTimeMillis;
        const isSettled = resumedAt === undefined || now - resumedAt >= RESUME_GRACE_MS;
        const isBroken =
          state === "error" && (!existed || (resumedAt === undefined ? !repairs : isSettled));
        if (isLost(answer.value) || isBroken) return yield* failed("vm-failed");
        // It can still be stopped after a resume that came in the middle of the stop.
        if ((state === "archived" || state === "error") && isSettled && !hasResumed) {
          hasResumed = yield* resume;
          if (hasResumed) resumedAt = now;
        }
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

  /** None while Boat cannot say, and undefined while the VM wrote nothing for this thread. */
  const readRecord = Effect.fn("BoatThreadVms.readRecord")(function* (
    sandboxId: string,
    environmentId: EnvironmentId,
    command = READ_RECORD,
  ) {
    const answer = yield* run(sandboxId, command).pipe(unlessPassing);
    if (Option.isNone(answer) || answer.value.timedOut) return Option.none();
    const record = yield* decodeThreadVmRecord(answer.value.stdout).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    return Option.some(record?.environmentId === environmentId ? record : undefined);
  });

  const answersAs = (address: string, { environmentId, files }: VmToReach) =>
    http.get(`${address}/.well-known/t3/environment`, { acceptJson: true }).pipe(
      Effect.flatMap((response) => {
        let bytes = 0;
        return response.stream.pipe(
          Stream.takeWhile((chunk) => (bytes += chunk.byteLength) <= MAX_DESCRIPTOR_BYTES),
          Stream.decodeText,
          Stream.mkString,
        );
      }),
      Effect.flatMap(decodeDescriptor),
      Effect.timeout(PROBE_TIMEOUT),
      Effect.orElseSucceed(() => null),
      Effect.flatMap((descriptor) =>
        files && descriptor && !descriptor.capabilities?.boatFileProjects
          ? Effect.fail(failed("template-outdated"))
          : Effect.succeed(descriptor?.environmentId === environmentId),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  const hasStopped = (sandboxId: string) =>
    boat.getSandbox(sandboxId).pipe(
      unlessPassing,
      Effect.map((answer) => Option.exists(answer, ({ state }) => !ACCEPTS_COMMANDS.has(state))),
    );

  /**
   * Waits until T3 Code on the VM answers under its public address, and helps once if it does not.
   * Undefined when the VM stopped in the meantime.
   */
  const boot = Effect.fn("BoatThreadVms.boot")(
    function* (vm: ReachAttempt, resumedAt: number | undefined) {
      const { sandboxId, environmentId } = vm;
      const running = yield* awaitRunning(vm, resumedAt);
      if (running === undefined) return undefined;
      const { address, hasResumed, starting } = running;
      let earlier = vm.existed
        ? yield* readRecord(sandboxId, environmentId)
        : Option.some(undefined);
      while (Option.isNone(earlier)) {
        if (yield* hasStopped(sandboxId)) return undefined;
        yield* Effect.sleep(POLL_INTERVAL);
        earlier = yield* readRecord(sandboxId, environmentId);
      }
      const since = yield* Clock.currentTimeMillis;
      // Boat's proxy refuses an address for a minute that is asked too often before it answers.
      if (starting) yield* Fiber.join(starting);
      // An earlier start can have broken off before the VM heard what it is for.
      else if (vm.request && earlier.value === undefined)
        yield* startEarly({ ...vm, claimed: true });
      let hosted = false;
      let started = false;
      while (!(yield* answersAs(address, vm))) {
        if (yield* hasStopped(sandboxId)) return undefined;
        const silentFor = (yield* Clock.currentTimeMillis) - since;
        if (!hosted && silentFor >= HOST_GRACE_MS) {
          hosted = true;
          const record = yield* readRecord(sandboxId, environmentId);
          if (Option.getOrUndefined(record)?.hosted === false) {
            yield* run(sandboxId, HOST_PORT).pipe(unlessPassing);
          }
        }
        if (!started && silentFor >= SERVICE_GRACE_MS) {
          started = true;
          yield* vm.request
            ? startEarly({ ...vm, claimed: true })
            : run(sandboxId, START_SERVICE).pipe(unlessPassing);
        }
        yield* Effect.sleep(POLL_INTERVAL);
      }
      const woke = hasResumed || resumedAt !== undefined;
      return { sandboxId, environmentId, address, woke, earlier: earlier.value };
    },
    Effect.timeoutOrElse({ duration: BOOT_LIMIT, orElse: () => Effect.fail(failed("timed-out")) }),
  );

  /**
   * Wakes the VM if it sleeps, and waits until T3 Code on it answers. `woke` says whether it slept
   * or stopped at any time since the call.
   */
  const reach = Effect.fn("BoatThreadVms.reach")(function* (request: VmToReach) {
    const vm = { ...request, resume: makeResume(request.sandboxId) };
    const resumedAt =
      spare.resumedAt(vm.sandboxId) ?? (vm.existed ? yield* endStop(vm) : undefined);
    const booted = yield* boot(vm, resumedAt);
    if (booted !== undefined) return booted;
    // It stopped after the first look. With a time, an `error` since then counts as a failed wake
    // and gets no resume, which would lose data.
    const againAt = (yield* endStop(vm)) ?? (yield* Clock.currentTimeMillis);
    return (yield* boot(vm, againAt)) ?? (yield* failed("vm-failed"));
  }, Effect.ensuring(forgetList));

  type ReachedVm = Effect.Success<ReturnType<typeof reach>>;
  /** A send signs in right after its VM is ready and needs no second look. */
  const justReady = new Map<EnvironmentId, { readonly vm: ReachedVm; readonly at: number }>();

  /** Waits until the VM has cloned the project. */
  const awaitProject = Effect.fn("BoatThreadVms.awaitProject")(
    function* (
      vm: ReachedVm,
      projectId: ProjectId,
      repository?: string | null,
      expectedCheckout?: GitHubCheckout,
    ) {
      const { sandboxId, environmentId, earlier } = vm;
      let restarted = false;
      while (true) {
        const record = Option.getOrUndefined(
          yield* readRecord(sandboxId, environmentId, AWAIT_RECORD),
        );
        if (record !== undefined && record.projectId !== projectId) {
          return yield* projectFailed(
            "This cloud VM was started for another project. Start a new cloud thread for this one.",
          );
        }
        if (record && record.phase !== "failed" && (record.checkout || record.source === "files")) {
          const mismatch = wrongCheckout(expectedCheckout, record.checkout);
          if (mismatch) return yield* mismatch;
        }
        if (
          repository &&
          record?.source === "files" &&
          record.phase !== "failed" &&
          record.checkout
        ) {
          const repositoryUrl = `https://github.com/${repository}`;
          if (
            record.checkout.repositoryUrl.toLowerCase().replace(/\.git$/, "") !==
            repositoryUrl.toLowerCase()
          )
            return yield* projectFailed(
              "The cloud VM is waiting for another repository. Start a new cloud thread.",
            );
          return { ...record.checkout, repositoryUrl };
        }
        if (record?.phase === "ready") {
          const at = yield* Clock.currentTimeMillis;
          justReady.set(environmentId, { vm: { ...vm, woke: false, earlier: record }, at });
          return;
        }
        if (record === undefined) {
          const sandbox = yield* boat.getSandbox(sandboxId).pipe(unlessPassing);
          if (Option.exists(sandbox, ({ state }) => !ACCEPTS_COMMANDS.has(state))) {
            return yield* failed("vm-failed");
          }
        } else if (record.phase === "failed") {
          if (record.updatedAt !== earlier?.updatedAt) {
            return yield* projectFailed(
              record.reason ?? "The project could not be set up.",
              record.githubAccess,
              record.checkout?.repositoryUrl,
            );
          }
          // An earlier attempt failed. Only a start of the server tries again.
          if (!restarted) {
            restarted = Option.isSome(yield* run(sandboxId, RESTART_SERVICE).pipe(unlessPassing));
          }
        }
        yield* Effect.sleep(POLL_INTERVAL);
      }
    },
    Effect.timeoutOrElse({
      duration: PROJECT_LIMIT,
      orElse: () => Effect.fail(failed("timed-out")),
    }),
  );

  const report = (
    { environmentId, projectId, sourceKey, checkout }: Omit<StartedVm, "state">,
    state: BoatThreadVm["state"],
    sandboxId?: string,
    canReceive?: StartedVm["canReceive"],
  ) =>
    Effect.flatMap(isForgotten(environmentId), (isGone) =>
      isGone
        ? Effect.void
        : SubscriptionRef.update(vms, (current) =>
            new Map(current).set(environmentId, {
              ...current.get(environmentId),
              environmentId,
              projectId,
              sourceKey,
              canReceive,
              ...(checkout && { checkout }),
              state,
              ...(sandboxId && { sandboxId }),
            }),
          ),
    );

  const prepare = Effect.fn("BoatThreadVms.prepare")(
    function* (input: VmRequest & Pick<StartedVm, "sourceKey">) {
      const { environmentId } = input;
      const source = input.fallback ? undefined : yield* readProject(input);
      const repository = input.fallback
        ? repositoryName(input.fallback.repositoryUrl)
        : (source?.repository ?? null);
      const checkout =
        input.fallback ??
        (source && repository && repository !== "files"
          ? { repositoryUrl: `https://github.com/${repository}`, subdirectory: source.subdirectory }
          : undefined);
      const mismatch = wrongCheckout(input.expectedCheckout, checkout);
      if (mismatch) return yield* mismatch;
      const existing = yield* find(environmentId);
      if (existing !== undefined) {
        yield* assertStartedFor(existing.labels, repository ?? "empty");
        yield* confirmProject(existing, input);
      }
      if (yield* isForgotten(environmentId)) return;
      // Goes on when the thread is deleted meanwhile, so that `remove` finds the new VM.
      const request = source && (yield* describeVm(input, source));
      const created =
        !existing && source && request ? yield* fork(input, source, request) : undefined;
      const sandboxId = existing?.id ?? created?.sandboxId;
      if (!sandboxId) return yield* failed("vm-failed");
      yield* report({ ...input, ...(checkout && { checkout }) }, { phase: "booting" }, sandboxId);
      const existed = existing !== undefined;
      const fallback = yield* unlessForgotten(
        environmentId,
        Effect.gen(function* () {
          const files = repository === "files";
          const vm = yield* reach({
            sandboxId,
            environmentId,
            existed,
            repairs: true,
            files,
            request,
            claimed: created?.claimed ?? false,
          });
          if (repository !== null && !files) yield* report(input, { phase: "cloning" });
          else yield* report(input, { phase: "booting" }, sandboxId, files ? "files" : "empty");
          // An agent reads its instructions when it starts, so they have to be there before a thread is.
          const [waiting] = yield* Effect.all(
            [
              files ? Effect.void : awaitProject(vm, input.projectId, repository, checkout),
              agentFiles
                .handOver({ sandboxId, environmentId, isNew: !existed })
                .pipe(Effect.andThen(prepareSettings(vm, input))),
            ],
            { concurrency: "unbounded" },
          );
          if (input.fallback && !waiting)
            return yield* projectFailed(
              "The cloud VM no longer has the saved checkout. Start a new cloud thread.",
            );
          return waiting;
        }),
      );
      if (fallback) return yield* report(input, { phase: "cloning" }, sandboxId, fallback);
      if (repository !== "files") yield* report(input, { phase: "ready" });
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchTags({
          BoatThreadVmError: ({ failure }) =>
            Effect.logWarning("A cloud thread's VM did not start", {
              environmentId: input.environmentId,
              reason: failure.reason,
            }).pipe(Effect.andThen(report(input, { phase: "failed", failure }))),
        }),
        Effect.catchDefect((cause) =>
          Effect.logError("The start of a cloud thread's VM broke", { cause }).pipe(
            Effect.andThen(report(input, { phase: "failed", failure: { reason: "vm-failed" } })),
          ),
        ),
      ),
  );

  const start = Effect.fn("BoatThreadVms.start")(function* (input: VmRequest) {
    const { environmentId, projectId } = input;
    if (yield* isForgotten(environmentId)) return;
    const sourceKey = input.project && (yield* sourceVariable(input.project));
    const isNew = yield* SubscriptionRef.modify(vms, (current) => {
      const known = current.get(environmentId);
      // For another project the call goes on and fails, as it does after a restart.
      return known?.projectId === projectId &&
        known.sourceKey === sourceKey &&
        known.state.phase !== "failed"
        ? [false, current]
        : [
            true,
            new Map(current).set(environmentId, {
              environmentId,
              projectId,
              sourceKey,
              state: { phase: "starting" },
            }),
          ];
    });
    if (!isNew) return;
    yield* locks
      .withLock(environmentId, prepare({ ...input, sourceKey }))
      .pipe(Effect.forkIn(scope));
  });

  type SignInInput = Parameters<BoatThreadVms["Service"]["signIn"]>[0];
  type SessionRequest = Omit<SignInInput, "environmentId" | "projectId" | "repairs"> | "settings";
  const issueSession = Effect.fn("BoatThreadVms.issueSession")(function* (
    { sandboxId, address, earlier }: ReachedVm,
    input: SessionRequest,
  ) {
    const settingsOnly = input === "settings";
    const folder = settingsOnly ? null : earlier?.workspacePath;
    if (!settingsOnly && folder == null) return yield* failed("vm-failed");
    if (
      !settingsOnly &&
      input.scratch !== undefined &&
      input.scratch !== (earlier?.source === "empty")
    ) {
      return yield* projectFailed("Only a thread without a project can start without a worktree.");
    }
    const enterProject = folder == null ? "cd" : `cd ${quote(folder)}`;
    const scopes = settingsOnly
      ? CHANGE_SETTINGS
      : ` --scope orchestration:operate${input.changesSettings ? CHANGE_SETTINGS : ""}`;
    const ttlMinutes = settingsOnly ? SETTINGS_SESSION_MINUTES : input.ttlMinutes;
    const { stdout, timedOut } = yield* run(
      sandboxId,
      [
        enterProject,
        settingsOnly || earlier?.source === "empty" || earlier?.source === "files"
          ? "echo"
          : findBranch(input.branch),
        `${T3} auth session issue --scope orchestration:read${scopes} --ttl ${ttlMinutes}m --label 'T3 Code send' --json`,
      ].join(" && "),
    ).pipe(Effect.mapError(fromBoat));
    if (timedOut) return yield* failed("timed-out");
    const lineEnd = stdout.indexOf("\n");
    // The output holds the token, so nothing of it goes into the error.
    const { sessionId, token } = yield* decodeSession(stdout.slice(lineEnd + 1)).pipe(
      Effect.mapError(() => failed("vm-failed")),
    );
    return {
      sandboxId,
      sessionId,
      ...(earlier?.checkout && { checkout: earlier.checkout }),
      address,
      branch: stdout.slice(0, lineEnd).trim() || null,
      token: Redacted.make(token),
      run: (command: string) =>
        run(sandboxId, `${enterProject} || exit\n${command}`, SESSION_COMMAND_TIMEOUT_SECONDS).pipe(
          Effect.mapError(fromBoat),
        ),
    };
  });

  /** Waking stops when the caller leaves. This command does not, so its session is always revoked. */
  const signInTo = (vm: ReachedVm, input: SessionRequest) =>
    Effect.acquireRelease(issueSession(vm, input), ({ sandboxId, sessionId }) =>
      run(sandboxId, `${T3} auth session revoke ${quote(sessionId)}`).pipe(
        Effect.timeout(REVOKE_TIMEOUT),
        Effect.ignore({ log: true }),
      ),
    );

  // Delivery checks again in case the source changed while the user was typing.
  const prepareSettings = Effect.fn("BoatThreadVms.prepareSettings")(function* (
    vm: ReachedVm,
    input: VmRequest,
  ) {
    if (!(yield* agentFiles.needsSettings(vm.environmentId))) return;
    const sandbox = yield* find(vm.environmentId).pipe(Effect.orElseSucceed(() => undefined));
    if (sandbox?.id !== vm.sandboxId || !(yield* Effect.isSuccess(confirmProject(sandbox, input))))
      return;
    yield* agentFiles.handOverSettings({
      sandboxId: vm.sandboxId,
      environmentId: vm.environmentId,
      projectId: input.projectId,
      projectScope: input.project ? "external" : "local",
      connect: signInTo(vm, "settings").pipe(Effect.flatMap(connect), Effect.catchDefect(noAnswer)),
    });
  });

  /** Brings a VM that woke up to date, or takes back what it has when no server is the source. */
  const refreshAgentFiles = Effect.fn("BoatThreadVms.refreshAgentFiles")(function* (
    vm: ReachedVm,
    sandbox: BoatApi.BoatSandbox,
  ) {
    const { sandboxId, environmentId, earlier } = vm;
    yield* agentFiles.handOver({ sandboxId, environmentId, isNew: false });
    // Without its record a VM gets nothing new, but what it has still has to go when the user says so.
    const projectId = earlier?.projectId ?? ProjectId.make("unknown");
    const projectScope = (yield* isStartedFor(sandbox, projectId))
      ? "local"
      : (yield* isStartedFor(sandbox, projectId, true))
        ? "external"
        : "unconfirmed";
    yield* agentFiles.handOverSettings({
      sandboxId,
      environmentId,
      projectId,
      projectScope,
      connect: signInTo(vm, "settings").pipe(Effect.flatMap(connect), Effect.catchDefect(noAnswer)),
    });
  });

  // For the readers of `onBoat`, which else hear of the wake minutes later.
  const refreshList = Effect.forkIn(Effect.ignore(list), scope);

  /** Runs `use` with the VM awake and nothing else working on it. */
  const withVm = Effect.fn("BoatThreadVms.withVm")(
    function* <A, E>(
      environmentId: EnvironmentId,
      use: (vm: ReachedVm, sandbox: BoatApi.BoatSandbox) => Effect.Effect<A, E>,
      repairs: boolean,
    ) {
      const sandbox = yield* find(environmentId);
      if (sandbox === undefined) return yield* failed("vm-failed");
      const known = justReady.get(environmentId);
      justReady.delete(environmentId);
      const reached =
        known?.vm.sandboxId === sandbox.id &&
        powerOf(sandbox) === "awake" &&
        (yield* Clock.currentTimeMillis) - known.at < JUST_READY_MS
          ? known.vm
          : yield* reach({ sandboxId: sandbox.id, environmentId, existed: true, repairs });
      // Another machine can have begun to wake it.
      if (reached.woke || !ACCEPTS_COMMANDS.has(sandbox.state)) {
        yield* refreshList;
        yield* unlessForgotten(environmentId, refreshAgentFiles(reached, sandbox)).pipe(
          Effect.ignore,
          Effect.forkIn(scope),
        );
      }
      return yield* use(reached, sandbox);
    },
    (effect, environmentId) =>
      locks.withLock(environmentId, unlessForgotten(environmentId, effect)),
  );

  const pair = Effect.fn("BoatThreadVms.pair")(function* ({
    environmentId,
    repairs,
  }: BoatPairThreadVmInput) {
    const create = ({ sandboxId, address }: ReachedVm) =>
      run(
        sandboxId,
        `${T3} auth pairing create --base-url ${quote(address)} --ttl ${PAIRING_MINUTES}m --json`,
      ).pipe(
        Effect.mapError(fromBoat),
        // The output holds the code, so nothing of it goes into the error.
        Effect.flatMap(({ stdout }) =>
          decodePairing(stdout).pipe(Effect.mapError(() => failed("vm-failed"))),
        ),
        // The VM wrote the link, and a client connects to wherever the link says. So only its code counts.
        Effect.map(({ pairUrl }) => getPairingTokenFromUrl(pairUrl)),
        Effect.filterOrFail(Predicate.isNotNull, () => failed("vm-failed")),
        Effect.map((code) => ({
          pairingUrl: setPairingTokenOnUrl(new URL("/pair", address), code).href,
        })),
      );
    return yield* withVm(environmentId, create, repairs);
  });

  const wake = Effect.fn("BoatThreadVms.wake")(function* ({
    environmentId,
    repairs,
  }: BoatWakeThreadVmInput) {
    const key = `${repairs}:${environmentId}`;
    const running = wakes.get(key);
    if (running !== undefined) return yield* Fiber.join(running);
    const fiber = yield* withVm(environmentId, () => Effect.void, repairs).pipe(
      Effect.tap(() => refreshList),
      Effect.ensuring(Effect.sync(() => wakes.delete(key))),
      Effect.forkIn(scope),
    );
    wakes.set(key, fiber);
    return yield* Fiber.join(fiber);
  });

  const ready = Effect.fn("BoatThreadVms.ready")(function* (input: VmRequest) {
    yield* start(input);
    if (input.files) {
      const sourceKey = input.project && (yield* sourceVariable(input.project));
      yield* withVm(
        input.environmentId,
        (vm, sandbox) =>
          Effect.gen(function* () {
            const state = (yield* SubscriptionRef.get(vms)).get(input.environmentId)?.state;
            if (state?.phase === "failed")
              return yield* new BoatThreadVmError({ failure: state.failure });
            yield* confirmProject(sandbox, input);
            if (vm.earlier?.source !== "files") return yield* failed("template-outdated");
            yield* awaitProject(vm, input.projectId);
          }),
        false,
      );
      yield* report({ ...input, sourceKey }, { phase: "ready" });
      return;
    }
    const ended = yield* SubscriptionRef.changes(vms).pipe(
      Stream.map((current) => {
        const vm = current.get(input.environmentId);
        if (vm && vm.state.phase !== "starting" && vm.state.phase !== "failed") {
          const mismatch = wrongCheckout(input.expectedCheckout, vm.checkout);
          if (mismatch) return { phase: "failed" as const, failure: mismatch.failure };
        }
        if (typeof vm?.canReceive === "object")
          return { phase: "fallback" as const, checkout: vm.canReceive };
        return vm?.canReceive === "files" ? undefined : vm?.state;
      }),
      // `start` has put it there, so without one the thread is deleted.
      Stream.filter(
        (state) =>
          state === undefined ||
          state.phase === "ready" ||
          state.phase === "failed" ||
          state.phase === "fallback",
      ),
      Stream.runHead,
    );
    if (Option.contains(ended, undefined)) return yield* failed("vm-failed");
    if (Option.isSome(ended) && ended.value?.phase === "fallback") return ended.value.checkout;
    if (Option.isSome(ended) && ended.value?.phase === "failed") {
      return yield* new BoatThreadVmError({ failure: ended.value.failure });
    }
  });

  const transferVm = Effect.fn("BoatThreadVms.transferVm")(function* (input: VmRequest) {
    const { environmentId } = input;
    yield* start(input);
    const sourceKey = input.project && (yield* sourceVariable(input.project));
    const wait = (addressOnly: boolean) =>
      SubscriptionRef.changes(vms).pipe(
        Stream.map((all) => all.get(environmentId)),
        Stream.filter(
          (vm) =>
            !vm ||
            (vm.state.phase !== "starting" &&
              (addressOnly ||
                vm.canReceive !== undefined ||
                vm.state.phase === "ready" ||
                vm.state.phase === "failed")),
        ),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
        Effect.flatMap((vm) => {
          if (!vm || vm.projectId !== input.projectId || vm.sourceKey !== sourceKey) {
            return Effect.fail(failed("vm-failed"));
          }
          if (vm.state.phase === "failed") {
            return Effect.fail(new BoatThreadVmError({ failure: vm.state.failure }));
          }
          const mismatch = wrongCheckout(input.expectedCheckout ?? input.fallback, vm.checkout);
          if (mismatch) return Effect.fail(mismatch);
          if (!vm.sandboxId) return Effect.fail(failed("vm-failed"));
          return Effect.succeed({
            sandboxId: vm.sandboxId,
            fallback: typeof vm.canReceive === "object" ? vm.canReceive : undefined,
          });
        }),
      );
    const { sandboxId } = yield* wait(true);
    const wake = reach({ sandboxId, environmentId, existed: true, repairs: false });
    // Boat can assign the address a second after the fork, well before T3 answers.
    const address = yield* boat.getSandbox(sandboxId).pipe(
      Effect.mapError(fromBoat),
      Effect.map(({ url, subdomain }) => {
        const base = url ?? (subdomain && `https://${subdomain}.on.boat.dev`);
        return base && portAddress(base, DEFAULT_PORT);
      }),
      Effect.repeat({
        while: (address) => !address,
        schedule: Schedule.spaced(POLL_INTERVAL),
        times: 15,
      }),
    );
    if (!address) return yield* failed("timed-out");
    return {
      address,
      ready: Effect.map(wait(false), ({ fallback }) => fallback),
      run: (command: string, timeoutSeconds?: number) =>
        run(sandboxId, command, timeoutSeconds).pipe(
          Effect.catchTags({ BoatConflictError: () => Effect.as(wake, null) }),
          Effect.mapError((error) =>
            error._tag === "BoatThreadVmError" ? error : fromBoat(error),
          ),
        ),
    };
  });

  const clearTransfer = Effect.fn("BoatThreadVms.clearTransfer")(
    function* (environmentId: EnvironmentId, tryId: string, keepArrived = false) {
      const sandbox = yield* find(environmentId);
      if (sandbox && ACCEPTS_COMMANDS.has(sandbox.state))
        yield* run(sandbox.id, removeTransfer(tryId, keepArrived));
    },
    Effect.ignore({ log: true }),
  );

  const signIn = Effect.fn("BoatThreadVms.signIn")(function* (input: SignInInput) {
    const scope = yield* Scope.Scope;
    return yield* withVm(
      input.environmentId,
      (vm, sandbox) =>
        confirmProject(sandbox, input).pipe(
          Effect.andThen(signInTo(vm, input)),
          Effect.provideService(Scope.Scope, scope),
        ),
      input.repairs,
    );
  });

  const mark = (environmentId: EnvironmentId) =>
    SubscriptionRef.update(forgotten, (ids) => new Set(ids).add(environmentId));

  const forget: BoatThreadVms["Service"]["forget"] = Effect.fn("BoatThreadVms.forget")(function* (
    environmentId,
    { isVmDeleted } = { isVmDeleted: false },
  ) {
    if (isVmDeleted) deletedVariables.set(yield* idVariable(environmentId), environmentId);
    yield* mark(environmentId);
    yield* SubscriptionRef.update(vms, (current) => {
      const others = new Map(current);
      others.delete(environmentId);
      return others;
    });
    yield* agentFiles.forget(environmentId);
    yield* forgetList;
  });

  const remove = Effect.fn("BoatThreadVms.remove")(function* (
    environmentId: EnvironmentId,
    { onlyWithVm = false }: Pick<BoatDeleteThreadInput, "onlyWithVm"> = {},
  ) {
    const wasForgotten = yield* isForgotten(environmentId);
    // Ends what holds the lock.
    yield* mark(environmentId);
    const outcome = yield* locks
      .withLock(
        environmentId,
        Effect.gen(function* (): Effect.fn.Return<BoatDeleteThreadResult, BoatApi.BoatApiError> {
          const found = yield* findToDelete(environmentId);
          if (found === "not-found") return { vm: found, keptBecause: null };
          if (found === "not-certain") return { vm: "kept", keptBecause: found };
          return yield* boat.deleteSandbox(found.id).pipe(
            Effect.tap(() => Effect.sync(() => deletedSandboxes.add(found.id))),
            Effect.as({ vm: "deleted" as const, keptBecause: null }),
            Effect.catchTags({
              BoatNotFoundError: () =>
                Effect.succeed({ vm: "not-found" as const, keptBecause: null }),
            }),
            Effect.catchIf(
              // Boat has one answer for a key without the action and for a VM of another key.
              (error) =>
                !onlyWithVm && error._tag === "BoatKeyNotAllowedError" && error.actions.length > 0,
              () =>
                Effect.succeed({ vm: "kept" as const, keptBecause: "key-not-allowed" as const }),
            ),
          );
        }),
      )
      .pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            if (wasForgotten) return;
            yield* SubscriptionRef.update(forgotten, (ids) => {
              const others = new Set(ids);
              others.delete(environmentId);
              return others;
            });
            // `mark` ended a start, which another `start` can take up.
            const vm = (yield* SubscriptionRef.get(vms)).get(environmentId);
            if (vm === undefined || vm.state.phase === "ready") return;
            yield* report(vm, { phase: "failed", failure: { reason: "vm-failed" } });
          }),
        ),
        Effect.mapError(
          (cause) =>
            new BoatDeleteThreadError({
              failure: { reason: "boat", problem: BoatApi.boatProblem(cause) },
              cause,
            }),
        ),
      );
    yield* forget(environmentId, { isVmDeleted: outcome.vm !== "kept" });
    return outcome;
  });

  return BoatThreadVms.of({
    changes: SubscriptionRef.changes(vms).pipe(
      Stream.map((current) =>
        [...current.values()].map(({ environmentId, projectId, state }) => ({
          environmentId,
          projectId,
          state,
        })),
      ),
    ),
    start: Effect.fn("BoatThreadVms.requestStart")(function* (input, trigger = "send") {
      // Unmarked calls from older clients can even be an automatically selected move.
      if (trigger === "legacy") return;
      if (trigger !== "send") {
        const current = yield* settings.getSettings.pipe(Effect.option);
        if (Option.isNone(current)) return;
        const { vmStartup } = current.value.boat;
        if (vmStartup !== "select" && !(vmStartup === "compose" && trigger === "compose")) return;
      }
      yield* start(input);
    }),
    noteActivity: spare.noteActivity,
    pair,
    read: list,
    exists: Effect.fn("BoatThreadVms.exists")(function* (environmentId) {
      const sandbox = yield* find(environmentId);
      return sandbox !== undefined && !isLost(sandbox) && !(yield* isForgotten(environmentId));
    }),
    onBoat: SubscriptionRef.changes(onBoat),
    wake,
    ready,
    transferVm,
    clearTransfer,
    signIn,
    remove,
    forget,
  });
});

export const layer = Layer.effect(BoatThreadVms, make);
