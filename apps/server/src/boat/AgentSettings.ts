import * as NodeNet from "node:net";

import type { McpServerConfig, McpServerTransport } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatAgentFile,
  BoatAgentFileLeft,
  BoatAgentFiles,
} from "@t3tools/contracts/boat/agentFiles";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import type {
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { toVmPaths, type AgentHomes } from "./AgentFilesPack.ts";

/** The settings that travel as they are, for the machine and for the thread's project. */
const PLAIN_SETTINGS = [
  "disabledSkills",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "sourceControlWritingStyle",
  "reviewGuideInstructions",
] as const satisfies ReadonlyArray<keyof ServerSettings & keyof ProjectSettingsOverrides>;

/** The agents that a thread VM signs in to. */
const DRIVERS = ["claudeAgent", "codex"] as const;

/**
 * The provider instances that a cloud thread can name, if `instanceId` is none that anybody knows.
 * The VM has its own agents, so this machine may lack them.
 */
export function validInstancesInstead(
  instanceId: string,
  providers: ReadonlyArray<Pick<ServerProvider, "driver" | "instanceId">>,
): ReadonlyArray<string> | null {
  const isForVm = (id: string) => DRIVERS.some((driver) => driver === id);
  if (isForVm(instanceId) || providers.some((provider) => provider.instanceId === instanceId))
    return null;
  const own = providers
    .filter(({ driver }) => isForVm(driver))
    .map((provider) => provider.instanceId);
  return [...new Set<string>([...DRIVERS, ...own])];
}

const isPrivateIpv4 = (host: string) =>
  /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(
    host,
  );

/** Whether only this machine or its network has this address. */
function isLocalUrl(url: string) {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (NodeNet.isIPv4(host)) return isPrivateIpv4(host);
  if (NodeNet.isIPv6(host)) return /^(?:::1?$|::ffff:|f[cd]|fe[89ab])/.test(host);
  return (
    !host.includes(".") || /\.(?:localhost|local|lan|home|internal|home\.arpa|ts\.net)$/.test(host)
  );
}

const leftReason = ({
  enabled,
  transport,
}: McpServerConfig): BoatAgentFileLeft["reason"] | null => {
  if (!enabled) return "turned-off";
  return transport.type === "http" && isLocalUrl(transport.url) ? "unreachable-from-cloud" : null;
};

/** With its secrets as plain values, which the VM then keeps in its own secret store. */
function transportOnVm(
  transport: McpServerTransport,
  fitText: (text: string) => string,
): McpServerTransport {
  // A VM takes a marked variable for one that it has already.
  const plain = <A extends { readonly value: string; readonly valueRedacted?: boolean }>({
    valueRedacted: _valueRedacted,
    ...variable
  }: A) => variable;
  if (transport.type === "stdio") {
    return {
      ...transport,
      command: fitText(transport.command),
      args: transport.args.map(fitText),
      env: transport.env.map(plain),
    };
  }
  const { oauth, ...http } = transport;
  if (oauth === undefined) return { ...http, headers: http.headers.map(plain) };
  const { clientSecret, ...client } = oauth;
  return {
    ...http,
    headers: http.headers.map(plain),
    oauth: {
      ...client,
      ...(clientSecret === undefined
        ? {}
        : { clientSecret: { value: clientSecret.value, sensitive: clientSecret.sensitive } }),
    },
  };
}

const serversOnVm = (
  servers: ServerSettings["mcpServers"],
  fitText: (text: string) => string,
): ServerSettings["mcpServers"] =>
  Object.fromEntries(
    Object.entries(servers)
      .filter(([, server]) => leftReason(server) === null)
      .map(([name, server]) => [
        name,
        { ...server, transport: transportOnVm(server.transport, fitText) },
      ]),
  );

/** The project's own servers, without the entries that only switch one of the machine's. */
const ownServers = (overrides: ProjectSettingsOverrides | undefined) =>
  Object.fromEntries(
    Object.entries(overrides?.mcpServers ?? {}).flatMap(([name, { enabled, transport }]) =>
      transport === undefined ? [] : [[name, { enabled, transport }]],
    ),
  );

const decodeWithModels = Schema.decodeUnknownOption(
  Schema.Struct({ customModels: Schema.Array(CustomModelSetting) }),
);
const slugOf = (model: CustomModelSetting) =>
  (typeof model === "string" ? model : model.slug).trim();

/** The MCP servers that a VM gets for the thread's project. */
export const serversForVm = (
  settings: ServerSettings,
  projectId: ProjectId,
  homes: AgentHomes,
  { homeDirectory }: Pick<ServerConfig, "homeDirectory">,
) =>
  serversOnVm(
    resolveProjectSettings(settings, projectId).settings.mcpServers,
    homeDirectory === undefined ? (text) => text : toVmPaths(homes, homeDirectory),
  );

const customModels = (settings: ServerSettings, driver: string) => {
  const models = Object.values(settings.providerInstances).flatMap((instance) =>
    instance.driver === driver
      ? Option.match(decodeWithModels(instance.config), {
          onNone: () => [],
          onSome: ({ customModels }) => customModels,
        })
      : [],
  );
  return [...new Map(models.map((model) => [slugOf(model), model])).values()];
};

/** The custom models that a VM gets, for each agent. */
export const modelsForVm = (settings: ServerSettings) =>
  DRIVERS.map((driver) => customModels(settings, driver));

/**
 * What a VM's server is told with `server.updateSettings`. Takes only the settings that are named
 * here: never a path, a variable, a key of an agent or anything about this machine. The default
 * settings take back what an earlier hand-over brought.
 */
export function agentSettingsPatch(
  settings: ServerSettings,
  projectId: ProjectId,
  homes: AgentHomes,
  vm: Pick<ServerConfig, "settings" | "homeDirectory">,
  /** The VM's MCP servers that came from the source earlier. The others are somebody's on the VM. */
  fromSource: ReadonlyArray<string>,
): ServerSettingsPatch {
  // A thread's VM has one project, so it gets the servers of this project as its own.
  const ownOnVm = Object.keys(vm.settings.mcpServers).filter((name) => !fromSource.includes(name));
  const mcpServers = Struct.omit(serversForVm(settings, projectId, homes, vm), ownOnVm);
  const removedServers = fromSource.filter((name) => !Object.hasOwn(mcpServers, name));
  const overrides = settings.projectSettingsOverrides[projectId] ?? {};
  const forProject = {
    ...Struct.omit(vm.settings.projectSettingsOverrides[projectId] ?? {}, PLAIN_SETTINGS),
    ...Struct.pick(
      overrides,
      PLAIN_SETTINGS.filter((key) => overrides[key] !== undefined),
    ),
  };
  let changesModels = false;
  const providerInstances = Object.fromEntries(
    Object.entries(vm.settings.providerInstances).map(([id, instance]) => {
      const driver = DRIVERS.find((driver) => driver === instance.driver);
      if (driver === undefined) return [id, instance];
      const models = customModels(settings, driver);
      if (models.length === 0 && customModels(vm.settings, driver).length === 0) {
        return [id, instance];
      }
      changesModels = true;
      return [id, { ...instance, config: { ...Object(instance.config), customModels: models } }];
    }),
  );
  return {
    ...Struct.pick(settings, PLAIN_SETTINGS),
    mcpServers: {
      ...mcpServers,
      ...Object.fromEntries(removedServers.map((name) => [name, null])),
    },
    eagerMcpServers: [
      ...vm.settings.eagerMcpServers.filter((name) => ownOnVm.includes(name)),
      ...Object.keys(mcpServers).filter((name) =>
        mcpServerStartsEagerly(settings, projectId, name),
      ),
    ],
    disabledAgentMcpServers: settings.disabledAgentMcpServers,
    // Both replace what the VM has, so they start from that.
    ...(changesModels ? { providerInstances } : {}),
    projectSettingsOverrides: { [projectId]: forProject },
  };
}

/** An agent's own MCP server is not missing in the cloud if T3 Code has one of that name too. */
export function withoutServersInT3(
  leftBehind: ReadonlyArray<BoatAgentFileLeft>,
  settings: ServerSettings,
): ReadonlyArray<BoatAgentFileLeft> {
  const projects = Object.values(settings.projectSettingsOverrides);
  const inT3 = new Set(
    [settings.mcpServers, ...projects.map(ownServers)].flatMap((servers) => Object.keys(servers)),
  );
  return leftBehind.filter(({ name, reason }) => reason !== "not-in-t3" || !inT3.has(name));
}

/** The settings by name, for the user. A project's own servers go only with its threads. */
export function reportAgentSettings(settings: ServerSettings): BoatAgentFiles {
  const files: Array<BoatAgentFile> = [];
  const leftBehind: Array<BoatAgentFileLeft> = [];
  const travels = (kind: BoatAgentFile["kind"], name: string) =>
    void files.push({ agent: "t3", kind, name, files: 0, sizeBytes: 0 });
  const projects = Object.values(settings.projectSettingsOverrides);
  // One that is off here reaches the threads of a project that switches it on.
  const machineServers = Object.fromEntries(
    Object.entries(settings.mcpServers).map(([name, server]) => {
      const isSwitchedOn = projects.some(({ mcpServers }) => {
        const entry = mcpServers?.[name];
        return entry?.enabled === true && entry.transport === undefined;
      });
      return [name, { ...server, enabled: server.enabled || isSwitchedOn }];
    }),
  );
  for (const servers of [machineServers, ...projects.map(ownServers)]) {
    for (const [name, server] of Object.entries(servers)) {
      const reason = leftReason(server);
      if (reason === null) travels("mcp-server", name);
      else leftBehind.push({ agent: "t3", kind: "mcp-server", name, reason });
    }
  }
  for (const driver of DRIVERS) {
    for (const model of customModels(settings, driver)) travels("model", slugOf(model));
  }
  for (const name of [...PLAIN_SETTINGS, "disabledAgentMcpServers"] as const) {
    travels("setting", name);
  }
  return { files, leftBehind };
}
