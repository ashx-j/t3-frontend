import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatAgentFiles,
  BoatAgentFileLeft,
  BoatAgentFilesProblem,
  BoatAgentFilesProblemKind,
} from "@t3tools/contracts/boat/agentFiles";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { rawAsset, runsFromSource } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  encodeAgentFiles,
  encodeScriptInput,
  KEEPS_NOTHING,
  packAgentFiles,
  readClaudeSettings,
  toVmPaths,
  type AgentHomes,
} from "./AgentFilesPack.ts";
import {
  agentSettingsPatch,
  modelsForVm,
  reportAgentSettings,
  serversForVm,
  withoutServersInT3,
} from "./AgentSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import {
  readVmConfig,
  updateVmSettings,
  type ThreadDeliveryError,
  type VmClient,
} from "./VmClient.ts";
import { encodeClaudeRules, makeMatchesNothingOnVm } from "./claudeRules.ts";

/** A thread does not wait longer for either. It then starts without them. */
const FILES_LIMIT = "90 seconds";
const SETTINGS_LIMIT = "2 minutes";
const COMMAND_TIMEOUT_SECONDS = 60;
/** Both commands do the same when they run twice. */
const COMMAND_RETRY = { schedule: Schedule.spaced("2 seconds"), times: 3 };

const SCRIPT = rawAsset("boat/applyAgentFiles.raw.mjs");
/** Neither the script nor the files are in the command, which Boat keeps. */
const RUN_SCRIPT = 'exec node --input-type=module -e "$T3_AGENT_FILES_SCRIPT"';

class AgentFilesScriptError extends Schema.TaggedError<AgentFilesScriptError>()(
  "AgentFilesScriptError",
  { exitCode: Schema.NullOr(Schema.Number), timedOut: Schema.Boolean, systemError: Schema.String },
) {
  override get message(): string {
    return "The cloud VM could not take the agent files.";
  }
}

const decodeOnVm = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      home: Schema.String,
      hash: Schema.NullOr(Schema.String),
      files: Schema.Number,
      rules: Schema.NullOr(Schema.String),
    }),
  ),
);
const decodeIsCurrent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ isCurrent: Schema.Boolean })),
);
const decodeBegun = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      fromSource: Schema.Array(Schema.Boolean),
      isUnchanged: Schema.Array(Schema.Boolean),
    }),
  ),
);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
/** Raise it when the same settings would be written differently, so that every VM gets them again. */
const SETTINGS_FORMAT = 1;
/** Everything that a VM gets from these settings, before it is fitted to the VM. */
const settingsBytes = (settings: ServerSettingsValue, projectId: ProjectId, homes: AgentHomes) => {
  const vm = { settings: DEFAULT_SERVER_SETTINGS };
  const patch = agentSettingsPatch(settings, projectId, homes, vm, []);
  // The patch has the models only for the agents that a VM lists.
  return new TextEncoder().encode(JSON.stringify([SETTINGS_FORMAT, patch, modelsForVm(settings)]));
};
/** By name. The script on the VM keeps a checksum of each version. */
type ServerVersions = ReadonlyArray<readonly [name: string, version: string]>;
const versionsOf = (servers: ServerSettingsValue["mcpServers"]): ServerVersions =>
  Object.entries(servers).map(([name, server]) => [name, JSON.stringify(server)]);

class UnconfirmedProjectError extends Schema.TaggedError<UnconfirmedProjectError>()(
  "UnconfirmedProjectError",
  {},
) {
  override get message(): string {
    return "The cloud VM names another project than the one it was started for.";
  }
}
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

type Part = "files" | "settings";
type RulesProblem = NonNullable<BoatAgentFilesProblem["rules"]>;
interface VmToChange {
  readonly sandboxId: string;
  readonly environmentId: EnvironmentId;
}

/** Gives cloud VMs the user's instructions, skills and tools, when this server is their source. */
export class AgentFiles extends Context.Service<
  AgentFiles,
  {
    /** What would travel from this server and what would stay, whether or not it is the source. */
    readonly report: (
      /** The folders of the user's projects. */
      projectFolders: ReadonlyArray<string>,
    ) => Effect.Effect<BoatAgentFiles, BoatThreadVmError>;
    /**
     * Brings the files of a running VM up to date. Takes them back when no server is the source, and
     * does nothing when it is another one. The log and `problems` say when it did not work.
     */
    readonly handOver: (
      vm: VmToChange & {
        /** Whether it was just forked, so that nothing on it can be from a source. */
        readonly isNew: boolean;
      },
    ) => Effect.Effect<void>;
    /** Whether `handOverSettings` can have something to do on this VM. */
    readonly needsSettings: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** The same as `handOver` for T3 Code's settings on a thread's VM. */
    readonly handOverSettings: (
      vm: VmToChange & {
        /** The one that the VM works with. */
        readonly projectId: ProjectId;
        /** Only Boat's fork variables can confirm which settings the VM gets. */
        readonly projectScope: "local" | "external" | "unconfirmed";
        /** With a sign-in that may change settings. Runs only if the VM needs a change. */
        readonly connect: Effect.Effect<
          VmClient,
          BoatThreadVmError | ThreadDeliveryError,
          Scope.Scope
        >;
      },
    ) => Effect.Effect<void>;
    /** The VMs that are not up to date, as far as this server knows since it started. */
    readonly problems: Stream.Stream<ReadonlyArray<BoatAgentFilesProblem>>;
    /** Ends what `problems` says about a VM whose thread is deleted. */
    readonly forget: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/boat/AgentFiles") {}

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const { devUrl } = yield* ServerConfig.ServerConfig;
  const ownId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const locks = yield* KeyedLock.make<string>();
  const homeOverride = yield* Config.String("T3_BOAT_AGENT_HOME").pipe(Config.option);

  const readSettings = settings.getSettings.pipe(
    Effect.tapError((cause) => Effect.logWarning("Could not read the settings", { cause })),
    Effect.mapError(
      () =>
        new BoatThreadVmError({
          failure: { reason: "boat", problem: { reason: "key-unreadable" } },
        }),
    ),
  );

  /** Null on a development server, which must not take anything of the person who runs it. */
  const findOwnHomes = Effect.fn("AgentFiles.findOwnHomes")(function* (
    current: ServerSettingsValue,
  ): Effect.fn.Return<AgentHomes | null, never, Path.Path> {
    if (Option.isSome(homeOverride)) {
      const home = path.resolve(homeOverride.value);
      return { home, claude: path.join(home, ".claude"), codex: path.join(home, ".codex") };
    }
    // The desktop app runs a built server in development too.
    if (runsFromSource || devUrl !== undefined) return null;
    // A slash at its end would keep it from matching the start of a path.
    const home = path.resolve(yield* HostProcess.HomeDirectory);
    const environment = yield* HostProcess.Environment;
    /** The user's first account of an agent, and a variable as that account sees it. */
    const accountOf = (driver: string) => {
      const instance =
        current.providerInstances[defaultInstanceIdForDriver(ProviderDriverKind.make(driver))] ??
        Object.values(current.providerInstances).find((other) => other.driver === driver);
      return {
        config: instance?.config ?? {},
        variable: (name: string) => {
          const own = instance?.environment?.findLast((entry) => entry.name === name)?.value;
          return typeof own === "string" ? expandHomeVariable(name, own, home) : environment[name];
        },
      };
    };
    const claude = accountOf("claudeAgent");
    const claudeHome = yield* resolveClaudeHomePath(
      Option.getOrElse(decodeClaudeSettings(claude.config), () => ({ homePath: "" })),
      { CLAUDE_CONFIG_DIR: claude.variable("CLAUDE_CONFIG_DIR") },
    );
    const codex = accountOf("codex");
    const codexSettings = Option.getOrElse(
      decodeCodexSettings(codex.config),
      () => DEFAULT_CODEX_SETTINGS,
    );
    const { sharedHomePath } = yield* resolveCodexHomeLayout({
      ...codexSettings,
      homePath:
        codexSettings.homePath ||
        (codexSettings.setupMode === "managed" ? "" : (codex.variable("CODEX_HOME")?.trim() ?? "")),
    });
    return { home, claude: claudeHome, codex: sharedHomePath };
  });
  const findHomes = Effect.fn("AgentFiles.findHomes")(function* (current: ServerSettingsValue) {
    const homes = yield* findOwnHomes(current);
    if (homes === null) return null;
    const fs = yield* FileSystem.FileSystem;
    const realHome = yield* fs.realPath(homes.home).pipe(Effect.orElseSucceed(() => homes.home));
    return realHome === homes.home ? homes : { ...homes, realHome };
  }, Effect.provide(context));

  /**
   * What had nothing from a source when this server last looked, and no source was seen since. Only
   * good enough to say nothing, because another machine can have shared something meanwhile.
   */
  const clean = new Set<string>();

  /** Whose files VMs get. Without an answer from Boat nothing changes on a VM. */
  const source = templates.agentSource.pipe(
    Effect.map((source) => {
      if (source === undefined) return "unknown";
      if (source === null) return "none";
      clean.clear();
      return source === ownId ? "this" : "other";
    }),
    Effect.catch(({ failure }) =>
      Effect.logWarning("Could not ask Boat for the source of the agent files", {
        reason: failure.reason,
      }).pipe(Effect.as("unknown" as const)),
    ),
  );

  const problems = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, BoatAgentFilesProblem>>(
    new Map(),
  );
  const forgotten = new Set<EnvironmentId>();
  const noteProblem = Effect.fn("AgentFiles.noteProblem")(function* (
    environmentId: EnvironmentId,
    part: Part | "rules",
    problem: BoatAgentFilesProblemKind | RulesProblem | null,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(problems, (current) => {
      if (forgotten.has(environmentId)) return current;
      const before: BoatAgentFilesProblem = current.get(environmentId) ?? {
        environmentId,
        since: now,
      };
      if ((before[part] ?? null) === problem) return current;
      const { [part]: _earlier, ...others } = before;
      const next = new Map(current);
      if (problem !== null) next.set(environmentId, { ...others, [part]: problem, since: now });
      else if (Object.keys(others).length > 2) next.set(environmentId, others);
      else next.delete(environmentId);
      return next;
    });
  });

  const cleanKey = (environmentId: EnvironmentId, part: Part) => `${environmentId} ${part}`;

  /** What is wrong with a VM while nobody can tell who the source is, going by the last answer. */
  const problemWhileUnclear = (environmentId: EnvironmentId, part: Part) =>
    Effect.map(templates.lastAgentSource, (last): BoatAgentFilesProblemKind | null => {
      if (last === ownId) return "missing";
      return last === "ended" && !clean.has(cleanKey(environmentId, part)) ? "not-removed" : null;
    });

  /** Whether somebody would miss Claude rules on a VM, which is so until it is clear that nobody has any. */
  const mayHaveRules = Effect.gen(function* () {
    const homes = yield* findHomes(yield* readSettings);
    if (homes === null) return false;
    const found = yield* readClaudeSettings(path.join(homes.claude, "settings.json"));
    if (found === undefined) return false;
    return (
      found === null || found.dropsRules || found.rules.deny.length + found.rules.ask.length > 0
    );
  }).pipe(
    Effect.provide(context),
    Effect.orElseSucceed(() => true),
  );

  /**
   * The only way to change a VM. One change runs after the other, and each asks for the source when
   * its turn comes, so the last one to run follows the user's last decision.
   */
  const change = <E>(
    { sandboxId, environmentId }: VmToChange,
    part: Part,
    limit: Duration.Input,
    /** With what is wrong with the user's Claude rules on a VM that is up to date. */
    run: (from: "this" | "none") => Effect.Effect<RulesProblem | null, E>,
  ) =>
    locks.withLock(
      sandboxId,
      Effect.gen(function* () {
        const key = cleanKey(environmentId, part);
        const note = Effect.fnUntraced(function* (
          problem: BoatAgentFilesProblemKind | null,
          rules: RulesProblem | null = null,
        ) {
          yield* noteProblem(environmentId, part, problem);
          if (part === "settings") return;
          const isWithout = problem === "missing" && (yield* mayHaveRules);
          yield* noteProblem(environmentId, "rules", isWithout ? "missing" : rules);
        });
        const from = yield* source;
        if (from === "unknown") {
          const problem = yield* problemWhileUnclear(environmentId, part);
          if (problem !== null) yield* note(problem);
          return;
        }
        if (from === "other") return yield* note(null);
        yield* run(from).pipe(
          Effect.timeout(limit),
          Effect.tap(() => (from === "none" ? Effect.sync(() => clean.add(key)) : Effect.void)),
          Effect.flatMap((rules) => note(null, rules)),
          Effect.catchCause((cause) =>
            Effect.logWarning("A cloud VM does not have what its source has", {
              sandboxId,
              part,
              source: from,
              cause,
            }).pipe(Effect.andThen(note(from === "this" ? "missing" : "not-removed"))),
          ),
        );
      }),
    );

  /** Names the projects whose own rules for Claude are in a file that Git usually ignores. */
  const reportProjectRules = Effect.fn("AgentFiles.reportProjectRules")(function* (
    homes: AgentHomes,
    folders: ReadonlyArray<string>,
  ) {
    const left: Array<BoatAgentFileLeft> = [];
    for (const folder of folders) {
      const file = path.join(folder, ".claude", "settings.local.json");
      const found = yield* readClaudeSettings(file);
      if (!found?.names.some((name) => name.startsWith("permissions."))) continue;
      const inHome = path.relative(homes.home, file).split(path.sep).join("/");
      left.push({
        agent: "claude",
        kind: "permission",
        name: inHome.startsWith("../") || path.isAbsolute(inHome) ? file : `~/${inHome}`,
        reason: "not-supported",
      });
    }
    return left;
  });

  const report = Effect.fn("AgentFiles.report")(function* (
    projectFolders: Parameters<AgentFiles["Service"]["report"]>[0],
  ) {
    const current = yield* readSettings;
    if (!current.boat.apiKey) {
      return yield* new BoatThreadVmError({
        failure: { reason: "boat", problem: { reason: "key-missing" } },
      });
    }
    const homes = yield* findHomes(current);
    if (homes === null) return { files: [], leftBehind: [] };
    const fromSettings = reportAgentSettings(current);
    // A development server must not look into the projects of the person who runs it.
    const folders = projectFolders.filter(
      (folder) => Option.isNone(homeOverride) || folder.startsWith(`${homes.home}${path.sep}`),
    );
    const { report } = yield* packAgentFiles(homes, makeMatchesNothingOnVm(homes, folders));
    return {
      files: [...report.files, ...fromSettings.files],
      leftBehind: [
        ...withoutServersInT3(report.leftBehind, current),
        ...(yield* reportProjectRules(homes, folders)),
        ...fromSettings.leftBehind,
      ],
    };
  }, Effect.provide(context));

  const run = Effect.fn("AgentFiles.run")(function* (
    sandboxId: string,
    action: "read" | "apply" | "settings",
    stdin?: string,
  ) {
    const { exitCode, stderr, stdout, timedOut } = yield* boat
      .runCommand({
        sandboxId,
        command: RUN_SCRIPT,
        env: { T3_AGENT_FILES: action, T3_AGENT_FILES_SCRIPT: SCRIPT },
        timeoutSeconds: COMMAND_TIMEOUT_SECONDS,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(
        Effect.retry({
          ...COMMAND_RETRY,
          while: ({ _tag }) => _tag === "BoatConflictError" || _tag === "BoatUnavailableError",
        }),
      );
    if (exitCode === 0) return stdout;
    const systemError = stderr.trim().split("\n").at(-1)?.slice(0, 100) ?? "";
    return yield* new AgentFilesScriptError({ exitCode, timedOut, systemError });
  });

  const sync = Effect.fn("AgentFiles.sync")(function* (sandboxId: string, from: "this" | "none") {
    const homes = yield* findHomes(yield* readSettings);
    if (homes === null) return null;
    const pack =
      from === "this" ? yield* packAgentFiles(homes).pipe(Effect.provide(context)) : null;
    const onVm = yield* run(sandboxId, "read").pipe(Effect.flatMap(decodeOnVm));
    const fitText = toVmPaths(homes, onVm.home);
    if (pack === null) {
      if (onVm.files === 0 && onVm.rules === null) return null;
      const nothing = { files: [], hash: "", keeps: KEEPS_NOTHING, rules: null };
      yield* run(sandboxId, "apply", yield* encodeAgentFiles(nothing));
      yield* Effect.logInfo("A cloud VM lost its agent files", { sandboxId });
      return null;
    }
    // Also without any rule, so that the VM shows that it has the answer.
    const rules = pack.rules === null ? undefined : fitText(encodeClaudeRules(pack.rules));
    const sum =
      rules === undefined
        ? onVm.rules
        : Hex.encode(
            yield* digest.digest(Digest.sha256, new TextEncoder().encode(rules)).pipe(Effect.orDie),
          );
    if (onVm.hash !== pack.hash || onVm.rules !== sum) {
      yield* run(sandboxId, "apply", yield* encodeAgentFiles({ ...pack, rules }, fitText));
      yield* Effect.logInfo("A cloud VM has new agent files", {
        sandboxId,
        files: pack.files.length,
      });
    }
    if (rules === undefined && onVm.rules === null) return "unreadable";
    return pack.dropsRules ? "incomplete" : null;
  });

  const keepSettings = Effect.fn("AgentFiles.keepSettings")(function* (
    sandboxId: string,
    input:
      | { readonly step: "ask"; readonly sum: string | null }
      | {
          readonly step: "begin";
          readonly id: string;
          readonly onVm: ReadonlyArray<string>;
          readonly servers: ServerVersions;
        }
      | {
          readonly step: "finish";
          readonly id: string;
          readonly sum: string | null;
          readonly servers: ServerVersions;
        },
  ) {
    return yield* run(sandboxId, "settings", yield* encodeScriptInput(input));
  });

  /**
   * A server stays as it is on the VM until the source changes or removes it, also when somebody
   * edited it there. After that the source wins, so that an old secret leaves every VM. The VM's list
   * has each server before the VM gets it, so a change that stops halfway leaves none without an owner.
   */
  const syncSettings = Effect.fn("AgentFiles.syncSettings")(function* (
    {
      sandboxId,
      projectId,
      projectScope,
      connect,
    }: Parameters<AgentFiles["Service"]["handOverSettings"]>[0],
    from: "this" | "none",
  ) {
    if (from === "this" && projectScope === "unconfirmed") {
      return yield* new UnconfirmedProjectError();
    }
    const current = yield* readSettings;
    const homes = yield* findHomes(current);
    if (homes === null) return;
    const wanted =
      from === "none"
        ? DEFAULT_SERVER_SETTINGS
        : projectScope === "external"
          ? { ...current, projectSettingsOverrides: {} }
          : current;
    const sum =
      from === "none"
        ? null
        : Hex.encode(
            yield* digest
              .digest(Digest.sha256, settingsBytes(wanted, projectId, homes))
              .pipe(Effect.orDie),
          );
    const { isCurrent } = yield* keepSettings(sandboxId, { step: "ask", sum }).pipe(
      Effect.flatMap(decodeIsCurrent),
    );
    if (isCurrent) return;

    const client = yield* connect;
    const vm = yield* readVmConfig(client);
    const id = yield* random.uuidV4();
    const onVm = Object.keys(vm.settings.mcpServers);
    const servers = versionsOf(serversForVm(wanted, projectId, homes, vm));
    const { fromSource, isUnchanged } = yield* keepSettings(sandboxId, {
      step: "begin",
      id,
      onVm,
      servers,
    }).pipe(Effect.flatMap(decodeBegun));
    const known = onVm.filter((_name, index) => fromSource[index]);
    const patch = agentSettingsPatch(wanted, projectId, homes, vm, known);
    const unchanged = servers.filter((_server, index) => isUnchanged[index]).map(([name]) => name);
    yield* updateVmSettings(client, {
      ...patch,
      mcpServers: Struct.omit(patch.mcpServers ?? {}, unchanged),
    });
    const arrived = servers.filter(([name]) => Object.hasOwn(patch.mcpServers ?? {}, name));
    yield* keepSettings(sandboxId, { step: "finish", id, sum, servers: arrived });
  }, Effect.scoped);

  return AgentFiles.of({
    report,
    handOver: Effect.fn("AgentFiles.handOver")(function* ({ isNew, ...vm }) {
      if (isNew) {
        clean.add(cleanKey(vm.environmentId, "files"));
        clean.add(cleanKey(vm.environmentId, "settings"));
      }
      yield* change(vm, "files", FILES_LIMIT, (from) =>
        from === "none" && isNew ? Effect.succeed(null) : sync(vm.sandboxId, from),
      );
    }),
    needsSettings: Effect.fn("AgentFiles.needsSettings")(function* (environmentId) {
      const from = yield* source;
      if (from === "none") return !clean.has(cleanKey(environmentId, "settings"));
      if (from !== "unknown") return from === "this";
      return (yield* problemWhileUnclear(environmentId, "settings")) !== null;
    }),
    handOverSettings: Effect.fn("AgentFiles.handOverSettings")(function* (vm) {
      yield* change(vm, "settings", SETTINGS_LIMIT, (from) =>
        syncSettings(vm, from).pipe(Effect.as(null)),
      );
    }),
    problems: SubscriptionRef.changes(problems).pipe(Stream.map((all) => [...all.values()])),
    forget: Effect.fn("AgentFiles.forget")((environmentId) =>
      SubscriptionRef.update(problems, (current) => {
        forgotten.add(environmentId);
        const others = new Map(current);
        return others.delete(environmentId) ? others : current;
      }),
    ),
  });
});

export const layer = Layer.effect(AgentFiles, make);
