import * as NodeUtil from "node:util";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatSetAgentSourceInput } from "@t3tools/contracts/boat/agentFiles";
import type {
  BoatAgentSourceEnd,
  BoatSetUpTemplateInput,
  BoatTemplate,
  BoatTemplateFailure,
} from "@t3tools/contracts/boat/template";
import { BoatThreadVmError, type BoatThreadVmFailure } from "@t3tools/contracts/boat/threadVm";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  CLI_RELEASE_CHECKSUMS_FILE,
  CLI_RELEASE_DEFAULT_BASE_URL,
  cliInstallScriptUrl,
  cliReleaseAssetUrl,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { rawAsset } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeAgentSourceConsent } from "./agentSourceConsent.ts";
import * as BoatApi from "./BoatApi.ts";
import { BOAT_LABEL, boatServerVersion, extraLabels } from "./boatLabels.ts";
import {
  lastOutput,
  RUN_SETUP_COMMAND,
  SETUP_COMMAND_STARTED,
  SetupCommandError,
  setupCommandLines,
  setupCommandsDiffer,
  setupCommandsLabel,
} from "./setupCommands.ts";
import { THREAD_VM_REQUEST_VARIABLE } from "./ThreadVmRequest.ts";

const NAME = "T3 Code template";
/** Boat stops a VM that a crashed server left behind after this. */
const AUTO_STOP_SECONDS = 45 * 60;
const POLL_INTERVAL = "2 seconds";
const START_TIMEOUT = "3 minutes";
/** Node's fetch gives up after 5 minutes without an answer, and Boat answers when the script ends. */
const INSTALL_TIMEOUT_SECONDS = 4 * 60;
/** For all of the user's setup commands. Each can take as long as the setup script. */
const COMMANDS_TIMEOUT_SECONDS = 20 * 60;
/** Boat itself retries a stop for 5 minutes when it cannot save the disk. */
const STOP_TIMEOUT = "6 minutes";

const TEXT_MODEL = JSON.stringify(
  fallbackTextGenerationModelSelection({}, (_id, driver) => driver === "claudeAgent"),
);
const SETUP_SCRIPT = rawAsset("boat/setUpTemplate.raw.sh");
const EXIT_NOT_RELEASED = 3;
const CHECK_SCRIPT = rawAsset("boat/checkTemplate.raw.sh");
const CHECK_TIMEOUT_SECONDS = 60;
const SHELL_ENDS_EARLY =
  "A login shell on the VM ends before it runs a command. Check what the setup commands add to ~/.bashrc and ~/.profile.";
/** Boat's codes for a command on a sandbox that does not run. */
const NOT_RUNNING_CODES: ReadonlySet<string | null> = new Set([
  "machine_not_running",
  "sandbox_not_ready",
]);

class TemplateBuildError extends Schema.TaggedError<TemplateBuildError>()("TemplateBuildError", {
  reason: Schema.Literals(["version-not-released", "install-failed", "timed-out"]),
  sentence: Schema.String,
}) {
  override get message(): string {
    return this.sentence;
  }
}
const isTemplateBuildError = Schema.is(TemplateBuildError);
const isSetupCommandError = Schema.is(SetupCommandError);

const installFailed = (sentence: string) =>
  new TemplateBuildError({ reason: "install-failed", sentence });

const templateFailure = (
  error: TemplateBuildError | SetupCommandError | BoatApi.BoatApiError,
): BoatTemplateFailure => {
  if (isSetupCommandError(error)) {
    const { command, exitCode, output } = error;
    return { reason: "command-failed", command, exitCode, output };
  }
  if (!isTemplateBuildError(error)) {
    return { reason: "boat", problem: BoatApi.boatProblem(error) };
  }
  return error.reason === "install-failed"
    ? { reason: error.reason, message: error.sentence }
    : { reason: error.reason };
};

/** A command can print a secret of the Boat environment, and not everybody who reads may see those. */
const withoutCommandDetails = (template: BoatTemplate): BoatTemplate => {
  const strip = (failure: BoatTemplateFailure): BoatTemplateFailure =>
    failure.reason === "command-failed"
      ? { reason: failure.reason, exitCode: failure.exitCode }
      : failure;
  if (template.status === "failed") return { ...template, failure: strip(template.failure) };
  return template.status === "ready" && template.replaceFailure !== undefined
    ? { ...template, replaceFailure: strip(template.replaceFailure) }
    : template;
};

/**
 * A VM can give itself T3's labels but no variable, so only both together make a template. The label
 * is needed too, because a fork that the user makes by hand inherits the variables.
 */
export const TEMPLATE_VARIABLE = "T3_BOAT_TEMPLATE";

const fromBoat = (error: BoatApi.BoatApiError) =>
  new BoatThreadVmError({ failure: { reason: "boat", problem: BoatApi.boatProblem(error) } });

const agentSourceOf = (template: Pick<BoatApi.BoatSandbox, "labels">) => {
  const source = template.labels[BOAT_LABEL.agentSource]?.trim();
  return source ? EnvironmentId.make(source) : null;
};

const sourceIdOf = (template: Pick<BoatApi.BoatSandbox, "labels">) =>
  template.labels[BOAT_LABEL.agentSourceId] ?? "";

const sourceLabels = (source: EnvironmentId, id: string) => ({
  [BOAT_LABEL.agentSource]: source,
  [BOAT_LABEL.agentSourceId]: id,
});

const withSource = (input: {
  readonly source: EnvironmentId | null;
  readonly ended?: BoatAgentSourceEnd | undefined;
}) => ({
  ...(input.source === null ? {} : { agentSource: input.source }),
  ...(input.ended === undefined ? {} : { agentSourceEnded: input.ended }),
});

const startsThreads = (template: BoatTemplate) => template.status === "ready" && !template.outdated;

interface TemplateState {
  readonly template: BoatTemplate;
  /** The sandbox that `template` describes. */
  readonly sandboxId?: string | undefined;
  /** The key that `template` was read with. */
  readonly key: SettingsSecretValue;
  /** For a failed build: it was to replace a template that works, and so is the next try. */
  readonly again: boolean;
}

/** The stopped VM on Boat that every thread VM is a fork of. */
export class BoatTemplateVm extends Context.Service<
  BoatTemplateVm,
  {
    /**
     * The last known state, then the one Boat reports now, then each change. A setup command that
     * failed is without its text and output, as in `read`.
     */
    readonly changes: Stream.Stream<BoatTemplate>;
    /** The same with text and output, only for a client that may change settings. */
    readonly changesWithCommands: Stream.Stream<BoatTemplate>;
    /** Asks Boat for the state once. */
    readonly read: Effect.Effect<BoatTemplate>;
    /** Starts to build the template, or to replace an outdated one. Joins a build that runs. */
    readonly setUp: (input?: BoatSetUpTemplateInput) => Effect.Effect<void>;
    /** Asks Boat for the template that this server's version can fork. */
    readonly find: Effect.Effect<
      {
        readonly sandboxId: string;
        /** The Boat environment it is in, which a fork has to name to get its current version. */
        readonly environment: string | null;
      },
      BoatThreadVmError
    >;
    /**
     * Asks Boat which server the agent files come from. Null for none, and for this server when its own
     * user has not agreed to it. Undefined when nobody can tell.
     */
    readonly agentSource: Effect.Effect<EnvironmentId | null | undefined, BoatThreadVmError>;
    /**
     * What the last clear answer to that was since this server started. `ended` if there was a source
     * before and is none now, and null if there never was one.
     */
    readonly lastAgentSource: Effect.Effect<EnvironmentId | "ended" | null>;
    /** Makes this server the source, or ends that for whichever server it is. */
    readonly setAgentSource: (
      input: BoatSetAgentSourceInput,
    ) => Effect.Effect<void, BoatThreadVmError>;
    /** For a user who removed the Boat key. Boat cannot be asked then, so the label stays. */
    readonly endAgentSource: Effect.Effect<void>;
  }
>()("t3/boat/BoatTemplateVm") {}

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const digest = yield* Digest.Digest;
  const extra = yield* extraLabels;
  const version = yield* boatServerVersion;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const consent = yield* makeAgentSourceConsent(environmentId);
  /**
   * The template's label and the agreement on this server have to be read together. An answer from
   * before a change of them would make the new agreement look like one that somebody else ended.
   */
  const sourceTurn = yield* Semaphore.make(1);

  const finishedLabels = {
    ...extra,
    [BOAT_LABEL.role]: "template",
    [BOAT_LABEL.version]: version,
  };

  const readBoat = settings.getSettings.pipe(
    Effect.map(({ boat }) => boat),
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.boat),
  );
  const readKey = Effect.map(readBoat, ({ apiKey }) => apiKey);
  /** The user's setup commands, and the label of a template on which they ran. */
  const readCommands = Effect.gen(function* () {
    const { setupCommands } = yield* readBoat;
    const lines = setupCommandLines(setupCommands);
    return { lines, label: yield* setupCommandsLabel(environmentId, lines) };
  }).pipe(Effect.provideService(Digest.Digest, digest));
  /** `building` doubles as the lock: only the build that runs in this server sets it. */
  const state = yield* SubscriptionRef.make<TemplateState>({
    template: { status: "checking" },
    key: yield* readKey,
    again: false,
  });

  /** Whether this server may fork it. */
  const isCurrent = ({ labels }: Pick<BoatApi.BoatSandbox, "labels">) =>
    labels[BOAT_LABEL.version] === version;

  /**
   * Boat's list, newest first, of the finished templates and of this server's unfinished ones. A
   * template with a label of someone else belongs to a server with other `T3_BOAT_LABELS`, and one
   * that another server is building is that server's to finish or delete.
   */
  const list = boat.listSandboxes({ ...extra, [BOAT_LABEL.role]: "template" }).pipe(
    Effect.map((sandboxes) => {
      const ours = sandboxes.filter(
        ({ labels, variables }) =>
          // A VM can give itself any label, so an agent on one could offer its disk as the template.
          variables?.includes(TEMPLATE_VARIABLE) === true &&
          !variables.includes(THREAD_VM_REQUEST_VARIABLE) &&
          Object.keys(labels).every((key) => key.startsWith("t3.") || Object.hasOwn(extra, key)),
      );
      const finished = ours.filter(({ labels }) => labels[BOAT_LABEL.building] === undefined);
      // Boat deletes the disk of a sandbox that was stopped for long.
      const usable = finished.filter(
        ({ dataExpiredAt, state }) => dataExpiredAt === null && state !== "error",
      );
      return {
        finished,
        /** The one to fork, or else the one to update. */
        newest: usable.find(isCurrent) ?? usable[0],
        unfinished: ours.filter(({ labels }) => labels[BOAT_LABEL.building] === environmentId),
      };
    }),
  );

  let lastSource: EnvironmentId | "ended" | null = null;
  const rememberSource = (source: EnvironmentId | null) =>
    Effect.sync(() => {
      lastSource = source ?? (lastSource === null ? null : "ended");
    });

  /** Call it in a `sourceTurn`. */
  const withdrawConsent = Effect.andThen(
    consent.withdraw,
    Effect.suspend(() => (lastSource === environmentId ? rememberSource(null) : Effect.void)),
  );

  /** The source that counts, and why this server no longer is it. Call it in a `sourceTurn`. */
  const confirmedSource = Effect.fn("BoatTemplateVm.confirmedSource")(function* (
    template: Pick<BoatApi.BoatSandbox, "labels">,
  ) {
    const source = agentSourceOf(template);
    const isNamed = source === environmentId;
    const { holds, ended } = yield* consent.check(
      yield* readKey,
      isNamed ? sourceIdOf(template) : null,
    );
    const counts = isNamed && holds === false ? null : source;
    yield* rememberSource(counts);
    return { source: counts, ended, isUnclear: isNamed && holds === null };
  });

  /** A template that is gone took its label along. The other machines then no longer count either. */
  const sourceWithoutTemplate = Effect.flatMap(consent.mayHold, (mayHold) =>
    mayHold ? Effect.undefined : Effect.as(rememberSource(null), null),
  );

  /** Call it in a `sourceTurn` too. */
  const describe = Effect.fn("BoatTemplateVm.describe")(function* (
    template: Pick<BoatApi.BoatSandbox, "labels"> | undefined,
  ): Effect.fn.Return<BoatTemplate> {
    if (template === undefined) return { status: "missing" };
    const { label } = yield* readCommands;
    const setupCommandsChanged = setupCommandsDiffer({
      environmentId,
      onTemplate: template.labels[BOAT_LABEL.setupCommands],
      wanted: label,
    });
    return {
      status: "ready",
      version: template.labels[BOAT_LABEL.version] ?? "",
      outdated: !isCurrent(template),
      ...(setupCommandsChanged ? { setupCommandsChanged } : {}),
      ...withSource(yield* confirmedSource(template)),
    };
  });

  const describeProblem = (error: BoatApi.BoatApiError): BoatTemplate =>
    error._tag === "BoatKeyMissingError"
      ? { status: "no-key" }
      : { status: "unavailable", problem: BoatApi.boatProblem(error) };

  const lookOnce = Effect.gen(function* () {
    const found = yield* Effect.result(list);
    const template = Result.isSuccess(found)
      ? yield* describe(found.success.newest)
      : describeProblem(found.failure);
    return { found, template };
  }).pipe(sourceTurn.withPermit);

  /**
   * Asks Boat and shows what it says. That never replaces a build, and a failure stays in view until
   * the template or the key changed. Asks again when something else changed the state meanwhile,
   * because the answer can then be older than the state.
   */
  const look = Effect.gen(function* () {
    while (true) {
      const before = yield* SubscriptionRef.get(state);
      const key = yield* readKey;
      const { found, template: described } = yield* lookOnce;
      const sandboxId = Result.isSuccess(found) ? found.success.newest?.id : undefined;
      const replaceFailure =
        before.template.status === "ready" &&
        before.sandboxId === sandboxId &&
        Equal.equals(before.key, key)
          ? before.template.replaceFailure
          : undefined;
      const template: BoatTemplate =
        described.status === "ready" && replaceFailure !== undefined
          ? { ...described, replaceFailure }
          : described;
      const isUsable = startsThreads(template);
      const after = yield* SubscriptionRef.updateAndGet(state, (current) => {
        const isKept =
          current !== before ||
          current.template.status === "building" ||
          (current.template.status === "failed" && Equal.equals(current.key, key) && !isUsable);
        const next = { template, sandboxId, key, again: false };
        return isKept || Equal.equals(current, next) ? current : next;
      });
      const isBuilding = after.template.status === "building";
      if (isBuilding || after === before || after.template === template) {
        return { found, isBuilding };
      }
    }
  });

  const deleteAll = (sandboxes: ReadonlyArray<Pick<BoatApi.BoatSandbox, "id">>) =>
    Effect.forEach(
      sandboxes,
      ({ id }) =>
        boat.deleteSandbox(id).pipe(
          Effect.catchTags({ BoatNotFoundError: () => Effect.void }),
          Effect.catch((error) =>
            Effect.logWarning("Could not delete a template VM on Boat.", {
              sandboxId: id,
              reason: error.message,
            }),
          ),
        ),
      { discard: true },
    );

  /** Waits for one of `reached` and the end of a stop, and gives up on one of `over`. */
  const waitForState = (
    sandboxId: string,
    wait: {
      readonly reached: ReadonlyArray<string>;
      readonly over: ReadonlyArray<string>;
      readonly timeout: Duration.Input;
      readonly sentence: string;
    },
  ) =>
    boat.getSandbox(sandboxId).pipe(
      Effect.tap(({ state }) =>
        wait.over.includes(state) ? Effect.fail(installFailed(wait.sentence)) : Effect.void,
      ),
      Effect.repeat({
        schedule: Schedule.spaced(POLL_INTERVAL),
        until: ({ state, stop }) =>
          wait.reached.includes(state) && (stop === null || !BoatApi.isStopRunning(stop)),
      }),
      Effect.timeoutOrElse({
        duration: wait.timeout,
        orElse: () =>
          Effect.fail(new TemplateBuildError({ reason: "timed-out", sentence: wait.sentence })),
      }),
    );

  const install = Effect.fn("BoatTemplateVm.install")(function* (sandboxId: string) {
    const result = yield* boat.runCommand({
      sandboxId,
      // A login shell, so the script finds the commands that the user would.
      command: 'exec bash -lc "$T3_SETUP_SCRIPT"',
      env: {
        T3_SETUP_SCRIPT: SETUP_SCRIPT,
        T3_VERSION: version,
        T3_BUILD_VERSION: packageJson.version,
        T3_CHECKSUMS_URL: cliReleaseAssetUrl(version, CLI_RELEASE_CHECKSUMS_FILE),
        T3_INSTALL_URL: cliInstallScriptUrl(version, "install.sh"),
        T3_RELEASES_URL: CLI_RELEASE_DEFAULT_BASE_URL,
        T3_TEXT_MODEL: TEXT_MODEL,
      },
      timeoutSeconds: INSTALL_TIMEOUT_SECONDS,
    });
    if (result.exitCode === 0) return;
    const lines = NodeUtil.stripVTControlCharacters(result.stderr)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    yield* Effect.logWarning("The setup script of the Boat template failed.", {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderr: lines.slice(-20),
    });
    const sentence = lines.at(-1)?.slice(0, 500) ?? "The setup of the VM failed.";
    return yield* new TemplateBuildError({
      reason: result.timedOut
        ? "timed-out"
        : result.exitCode === EXIT_NOT_RELEASED
          ? "version-not-released"
          : "install-failed",
      sentence,
    });
  });

  const runSetupCommands = Effect.fn("BoatTemplateVm.runSetupCommands")(function* (
    sandboxId: string,
    commands: ReadonlyArray<string>,
  ) {
    const end = (yield* Clock.currentTimeMillis) + COMMANDS_TIMEOUT_SECONDS * 1000;
    for (const command of commands) {
      const left = Math.floor((end - (yield* Clock.currentTimeMillis)) / 1000);
      const tooLong = installFailed("The setup commands took more than 20 minutes together.");
      if (left <= 0) return yield* tooLong;
      const { exitCode, stderr, stdout, timedOut } = yield* boat.runCommand({
        sandboxId,
        command: RUN_SETUP_COMMAND,
        stdin: command,
        timeoutSeconds: Math.min(left, INSTALL_TIMEOUT_SECONDS),
      });
      if (!stderr.includes(SETUP_COMMAND_STARTED)) return yield* installFailed(SHELL_ENDS_EARLY);
      if (exitCode === 0 && !timedOut) continue;
      if (timedOut && left < INSTALL_TIMEOUT_SECONDS) return yield* tooLong;
      return yield* new SetupCommandError({
        command,
        output: lastOutput(stdout),
        exitCode: timedOut ? null : exitCode,
      });
    }
  });

  const checkTemplate = Effect.fn("BoatTemplateVm.checkTemplate")(function* (sandboxId: string) {
    const { stdout } = yield* boat.runCommand({
      sandboxId,
      command: 'exec bash -c "$T3_CHECK_SCRIPT"',
      env: { T3_CHECK_SCRIPT: CHECK_SCRIPT },
      timeoutSeconds: CHECK_TIMEOUT_SECONDS,
    });
    const answer = /^t3-check:(.*)$/m.exec(stdout)?.[1];
    if (answer !== "ok") return yield* installFailed(answer ?? SHELL_ENDS_EARLY);
  });

  const show = (phase: Extract<BoatTemplate, { readonly status: "building" }>["phase"]) =>
    SubscriptionRef.update(state, (current) =>
      current.template.status === "building"
        ? { ...current, template: { ...current.template, phase } }
        : current,
    );

  /** Makes a stopped VM a template, with the source that the one before it has by now. */
  const finish = Effect.fn("BoatTemplateVm.finish")(function* (
    sandboxId: string,
    commandsLabel: string | undefined,
  ) {
    // Without an answer the setup fails, or a moment without Boat would end the sharing.
    const { newest } = yield* list;
    const agentSource = newest === undefined ? { source: null } : yield* confirmedSource(newest);
    const labels = {
      ...finishedLabels,
      ...(commandsLabel === undefined ? {} : { [BOAT_LABEL.setupCommands]: commandsLabel }),
      ...(newest === undefined || agentSource.source === null
        ? {}
        : sourceLabels(agentSource.source, sourceIdOf(newest))),
    };
    yield* boat.updateSandbox({ sandboxId, labels });
    return yield* describe({ labels });
  });

  const installAndSave = Effect.fn("BoatTemplateVm.installAndSave")(
    function* (sandboxId: string, commands: Effect.Success<typeof readCommands>) {
      yield* waitForState(sandboxId, {
        reached: ["ready", "idle", "running"],
        over: ["error", "cancelled", "archiving", "archived"],
        timeout: START_TIMEOUT,
        sentence: "Boat could not start the VM.",
      });

      yield* show("installing");
      yield* install(sandboxId);

      if (commands.lines.length > 0) {
        yield* show("running-commands");
        yield* runSetupCommands(sandboxId, commands.lines);
      }

      yield* checkTemplate(sandboxId);

      yield* show("stopping");
      yield* boat.stopSandbox({ sandboxId, exact: true });
      const { stop } = yield* waitForState(sandboxId, {
        reached: ["archived"],
        over: ["error", "cancelled"],
        timeout: STOP_TIMEOUT,
        sentence: "Boat could not stop the VM.",
      });
      if (stop?.status !== "completed" || stop.forced === true) {
        return yield* installFailed("Boat could not save the disk of the VM. Try again.");
      }
      return yield* finish(sandboxId, commands.label).pipe(sourceTurn.withPermit);
    },
    Effect.catchIf(
      (error) =>
        error._tag === "BoatNotFoundError" ||
        (error._tag === "BoatConflictError" && NOT_RUNNING_CODES.has(error.code)),
      () => Effect.fail(installFailed("The VM was stopped or deleted during the setup.")),
    ),
  );

  const build = Effect.fn("BoatTemplateVm.build")(function* (
    again: boolean,
    commands: Effect.Success<typeof readCommands>,
  ) {
    const key = yield* readKey;
    yield* SubscriptionRef.update(state, (current) => ({ ...current, key }));
    const { found, template: existing } = yield* lookOnce;
    const before = yield* Effect.fromResult(found);
    yield* deleteAll(before.unfinished);
    if (!again && startsThreads(existing)) {
      return { template: existing, sandboxId: before.newest?.id };
    }

    const { id: sandboxId } = yield* boat.createSandbox({
      name: NAME,
      size: "small",
      ttlSeconds: AUTO_STOP_SECONDS,
      env: { [TEMPLATE_VARIABLE]: "1" },
      labels: { ...finishedLabels, [BOAT_LABEL.building]: environmentId },
      idempotencyKey: yield* random.uuidV4(),
    });
    // Not through the list, which can fail too. The next look finds a VM that is left all the same.
    const template = yield* installAndSave(sandboxId, commands).pipe(
      Effect.tapError(() => deleteAll([{ id: sandboxId }])),
    );

    // Only older ones, because two servers that finish together must not delete each other's. A
    // higher version is the template of a server that has updated already.
    const finished = yield* list.pipe(
      Effect.map(({ finished }) => finished),
      Effect.orElseSucceed(() => []),
    );
    const own = finished.findIndex(({ id }) => id === sandboxId);
    const older = own === -1 ? [] : finished.slice(own + 1);
    yield* deleteAll(
      older.filter(
        ({ labels }) => compareSemverVersions(labels[BOAT_LABEL.version] ?? "", version) <= 0,
      ),
    );
    return { template, sandboxId };
  });

  const run = (...input: Parameters<typeof build>) =>
    build(...input).pipe(
      // A build that ends without a state would block every later one.
      Effect.catchDefect((defect) =>
        Effect.logError("The build of the Boat template crashed.", { defect }).pipe(
          Effect.andThen(Effect.fail(installFailed("T3 Code stopped the setup after an error."))),
        ),
      ),
      // A server that shuts down leaves its VM to the next `check`.
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("The build of the Boat template failed.", {
            reason: error.message,
          });
          const { found, template: existing } = yield* lookOnce;
          if (Result.isSuccess(found)) yield* deleteAll(found.success.unfinished);
          const sandboxId = Result.isSuccess(found) ? found.success.newest?.id : undefined;
          if (error._tag === "BoatKeyMissingError") {
            return { template: describeProblem(error), sandboxId };
          }
          const failure = templateFailure(error);
          const template: BoatTemplate =
            existing.status === "ready" && !existing.outdated
              ? { ...existing, replaceFailure: failure }
              : { status: "failed", failure };
          return { template, sandboxId };
        }),
      ),
      Effect.flatMap(({ sandboxId, template }) =>
        SubscriptionRef.update(state, ({ key }) => ({ template, sandboxId, key, again: input[0] })),
      ),
    );

  const setUp = Effect.fn("BoatTemplateVm.setUp")(function* (input: BoatSetUpTemplateInput = {}) {
    // The ones from the click, not what the user types while the VM starts.
    const commands = yield* readCommands;
    const before = yield* SubscriptionRef.getAndUpdate(state, (current): TemplateState =>
      current.template.status === "building"
        ? current
        : {
            ...current,
            template: {
              status: "building",
              phase: "starting",
              ...(startsThreads(current.template) ? { replacesUsable: true } : {}),
            },
          },
    );
    if (before.template.status === "building") return;
    const again = input.again ?? (before.template.status === "failed" && before.again);
    yield* Effect.interruptible(run(again, commands)).pipe(Effect.forkIn(scope));
  }, Effect.uninterruptible);

  /** Also deletes the VM of a build that a restart of this server cut short. Never starts one. */
  const check = Effect.gen(function* () {
    const { found, isBuilding } = yield* look;
    if (Result.isSuccess(found) && !isBuilding) yield* deleteAll(found.success.unfinished);
  }).pipe(Effect.withSpan("BoatTemplateVm.check"));

  const notSaved = (cause: unknown) =>
    Effect.logWarning("Could not save whether this machine shares its agent files", { cause }).pipe(
      Effect.andThen(
        Effect.fail(
          new BoatThreadVmError({
            failure: { reason: "boat", problem: { reason: "key-unreadable" } },
          }),
        ),
      ),
    );

  /** On every template, because each version of T3 Code forks its own. */
  const changeAgentSource = Effect.fn("BoatTemplateVm.changeAgentSource")(function* ({
    enabled,
  }: BoatSetAgentSourceInput) {
    if (!enabled) {
      yield* withdrawConsent.pipe(Effect.catch(notSaved));
    }
    const { finished } = yield* list.pipe(Effect.mapError(fromBoat));
    if (finished.length === 0) {
      // Without a template there is no label, so the agreement was all there was.
      if (!enabled) return;
      return yield* new BoatThreadVmError({ failure: { reason: "template-missing" } });
    }
    const agreementId = yield* random.uuidV4();
    yield* Effect.forEach(
      finished,
      ({ id, labels: before }) => {
        const {
          [BOAT_LABEL.agentSource]: _source,
          [BOAT_LABEL.agentSourceId]: _sourceId,
          ...labels
        } = before;
        return boat.updateSandbox({
          sandboxId: id,
          labels: enabled ? { ...labels, ...sourceLabels(environmentId, agreementId) } : labels,
        });
      },
      { discard: true },
    ).pipe(Effect.mapError(fromBoat));
    if (!enabled) return yield* rememberSource(null);
    // Last, because a label that does not name this server ends it.
    yield* consent.give(yield* readKey, agreementId).pipe(Effect.catch(notSaved));
  });
  const setAgentSource = (input: BoatSetAgentSourceInput) =>
    changeAgentSource(input).pipe(sourceTurn.withPermit, Effect.ensuring(look));

  const changesWithCommands = Stream.unwrap(
    Effect.gen(function* () {
      const settingsChanges = yield* settings.subscribeChanges;
      const current = yield* readBoat;
      const checks = Stream.concat(Stream.succeed({ boat: current }), settingsChanges).pipe(
        Stream.map(({ boat }) => boat),
        Stream.changesWith(Equal.equals),
        Stream.mapEffect(() => check),
        Stream.drain,
      );
      return SubscriptionRef.changes(state).pipe(
        Stream.map(({ template }) => template),
        Stream.merge(checks),
        Stream.changes,
      );
    }),
  );

  return BoatTemplateVm.of({
    changes: Stream.map(changesWithCommands, withoutCommandDetails),
    changesWithCommands,
    read: Effect.andThen(
      check,
      Effect.map(SubscriptionRef.get(state), ({ template }) => withoutCommandDetails(template)),
    ),
    setUp,
    find: look.pipe(
      Effect.flatMap(({ found }) => Effect.fromResult(found)),
      Effect.mapError((error): BoatThreadVmFailure => ({
        reason: "boat",
        problem: BoatApi.boatProblem(error),
      })),
      Effect.flatMap(({ newest }) =>
        newest === undefined
          ? Effect.fail<BoatThreadVmFailure>({ reason: "template-missing" })
          : isCurrent(newest)
            ? Effect.succeed({ sandboxId: newest.id, environment: newest.environment })
            : Effect.fail<BoatThreadVmFailure>({ reason: "template-outdated" }),
      ),
      Effect.mapError((failure) => new BoatThreadVmError({ failure })),
      Effect.withSpan("BoatTemplateVm.find"),
    ),
    agentSource: list.pipe(
      Effect.flatMap(({ newest }) =>
        newest === undefined
          ? sourceWithoutTemplate
          : Effect.map(confirmedSource(newest), ({ source, isUnclear }) =>
              isUnclear ? undefined : source,
            ),
      ),
      sourceTurn.withPermit,
      Effect.mapError(fromBoat),
      Effect.withSpan("BoatTemplateVm.agentSource"),
    ),
    // After a start without an answer yet, this machine's own agreement says enough.
    lastAgentSource: Effect.suspend(() =>
      lastSource === null
        ? Effect.map(consent.mayHold, (mayHold) => (mayHold ? environmentId : null))
        : Effect.succeed(lastSource),
    ),
    setAgentSource,
    endAgentSource: withdrawConsent.pipe(
      sourceTurn.withPermit,
      Effect.catch((cause) =>
        Effect.logWarning("Could not end the sharing of agent files", { cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(BoatTemplateVm, make);
