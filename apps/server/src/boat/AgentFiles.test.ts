import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { hasSecret, isLocalData, isLocalDataName, isSecretFileName } from "./agentFileSecrets.ts";
import * as AgentFiles from "./AgentFiles.ts";
import { packAgentFiles, toVmPaths, type AgentHomes } from "./AgentFilesPack.ts";
import { AGENT_SOURCE_CONSENT_FILE } from "./agentSourceConsent.ts";
import { agentSettingsPatch, reportAgentSettings, withoutServersInT3 } from "./AgentSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import { makeClaudeRulesFromHome, makeMatchesNothingOnVm } from "./claudeRules.ts";
import { ThreadVm } from "./ThreadVm.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";
import type { VmClient } from "./VmClient.ts";

/** In everything that must stay behind. */
const POISON = "must-stay-behind";
// Put together here, so that no scanner takes this file for a leak.
const GITHUB_TOKEN = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
const PRIVATE_KEY = [
  "-----BEGIN",
  "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n",
].join(" ");

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

type Tree = Readonly<Record<string, string>>;

const writeTree = Effect.fn("writeTree")(function* (root: string, tree: Tree) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [name, text] of Object.entries(tree)) {
    const file = path.join(root, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* text.startsWith("-> ")
      ? fs.symlink(text.slice(3), file)
      : fs.writeFileString(file, text);
  }
});

const makeHome = Effect.fn("makeHome")(function* (tree: Tree) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-home-" }));
  yield* writeTree(home, tree);
  return home;
});

const homesIn = (home: string) => ({
  home,
  claude: `${home}/.claude`,
  codex: `${home}/.codex`,
});

it.effect("takes the user's own files and nothing else out of the agents' folders", () =>
  Effect.gen(function* () {
    const home = yield* makeHome({
      ".claude/CLAUDE.md": [
        "Read @RTK.md, @~/notes/style.md and @docs/deep.md. Mail me@example.com.",
        "@~/.ssh/config @~/.claude/projects/app/memory/MEMORY.md @~/.codex/memories/note.md",
        "@/etc/hostname.md @~/notes/token.md `@~/notes/in-code.md` @~/notes/linked.md",
      ].join("\n"),
      ".claude/RTK.md": "Imports @~/notes/second.md",
      ".claude/docs/deep.md": POISON,
      "notes/style.md": "Style",
      "notes/second.md": "Second",
      "notes/in-code.md": POISON,
      "notes/token.md": `${POISON} ${GITHUB_TOKEN}`,
      "notes/linked.md": "-> ../.ssh/id_ed25519",
      ".ssh/config": POISON,
      ".ssh/id_ed25519": `${POISON}\n${PRIVATE_KEY}`,
      ".claude/rules/web/css.md": "CSS",
      ".claude/rules/memory.md": "-> ../projects/app/memory/MEMORY.md",
      ".claude/.credentials.json": POISON,
      ".claude/history.jsonl": POISON,
      ".claude/projects/app/session.jsonl": POISON,
      ".claude/projects/app/memory/MEMORY.md": POISON,
      ".claude/agent-memory/reviewer/MEMORY.md": POISON,
      ".claude/plugins/cache/tool/skills/x/SKILL.md": POISON,
      ".claude/a-later-version-adds-this.json": POISON,
      ".claude/settings.json": JSON.stringify({
        env: { API_KEY: POISON },
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: POISON }] }] },
        statusLine: { type: "command", command: POISON },
        apiKeyHelper: POISON,
        enabledPlugins: { "tool@market": true },
        permissions: {
          allow: [POISON],
          deny: ["Read(~/.ssh/**)", `Bash(curl -H "X-Key: ${GITHUB_TOKEN}" *)`, 7, "mcp__crm"],
          ask: POISON,
        },
        model: POISON,
        language: "german",
        attribution: { commit: "", [POISON]: POISON },
        autoMemoryEnabled: POISON,
      }),
      ".claude.json": JSON.stringify({
        oauthAccount: POISON,
        mcpServers: { tracker: { command: "x", env: { TOKEN: POISON } } },
        projects: { [`/${POISON}`]: { mcpServers: { "of-a-project": { command: POISON } } } },
      }),
      ".claude/skills/deploy/SKILL.md": "---\nname: deploy\n---\nRun scripts/run.sh",
      ".claude/skills/deploy/scripts/run.sh": "#!/bin/sh\n",
      ".claude/skills/deploy/.env": POISON,
      ".claude/skills/deploy/.env.example": "TOKEN=",
      ".claude/skills/deploy/signing.pem": POISON,
      ".claude/skills/deploy/config.ts": `export const token = "${GITHUB_TOKEN}"; // ${POISON}`,
      ".claude/skills/deploy/ssh": "-> ../../../.ssh",
      ".claude/skills/deploy/.git/config": POISON,
      ".claude/skills/deploy/node_modules/x/index.js": POISON,
      // Links with a harmless name.
      ".claude/skills/linked/SKILL.md": "Linked",
      ".claude/skills/linked/mcp.json": "-> .mcp.json",
      ".claude/skills/linked/.mcp.json": POISON,
      ".claude/skills/linked/claude": "-> .claude",
      ".claude/skills/linked/.claude/x.json": POISON,
      ".claude/skills/linked/latest.txt": "-> session.jsonl",
      ".claude/skills/linked/session.jsonl": POISON,
      ".claude/skills/linked/trash": "-> ../.trash",
      ".claude/skills/linked/dead.md": "-> nowhere.md",
      ".claude/skills/linked/deep.txt": "-> .hidden/inside/deep.txt",
      ".claude/skills/linked/.hidden/inside/deep.txt": POISON,
      "code/team/private": "-> .private",
      "code/team/.private/plan.md": POISON,
      ".claude/skills/locked/SKILL.md": `${POISON} ${GITHUB_TOKEN}`,
      ".claude/skills/locked/run.sh": POISON,
      ".claude/skills/shared": "-> ../../code/shared-skill",
      "code/shared-skill/SKILL.md": "Shared",
      "code/shared-skill/data/chat.txt": "Small talk",
      "code/shared-skill/data/chat.db": POISON,
      "code/shared-skill/data/Cookies": POISON,
      "code/shared-skill/debug.log": POISON,
      "code/shared-skill/session.jsonl": POISON,
      "code/shared-skill/shell_history": POISON,
      "code/shared-skill/storageState.json": POISON,
      "code/shared-skill/secrets/plain.txt": POISON,
      "code/shared-skill/.claude/settings.local.json": POISON,
      "code/shared-skill/.mcp.json": POISON,
      "code/shared-skill/.aws/config": POISON,
      // Someone who keeps their agents' folders there, with links from the home folder.
      ".claude/skills/dotfiles": "-> ../../dotfiles",
      "dotfiles/SKILL.md": "My dotfiles",
      "dotfiles/codex/history.jsonl": POISON,
      "dotfiles/claude/output-style.txt": "Not linked",
      "dotfiles/claude/statusline.sh": POISON,
      ".claude/statusline.sh": "-> ../dotfiles/claude/statusline.sh",
      "dotfiles/claude/hooks/start.sh": POISON,
      ".claude/hooks/start.sh": "-> ../../dotfiles/claude/hooks/start.sh",
      "dotfiles/claude/todos/list.txt": POISON,
      ".claude/todos": "-> ../dotfiles/claude/todos",
      "dotfiles/claude/memory/MEMORY.md": POISON,
      ".claude/projects/notes/memory": "-> ../../../dotfiles/claude/memory",
      // The user's own link, which makes nothing in it an agent's.
      ".claude/dots": "-> ../dotfiles",
      ".claude/output-styles": "-> ../dotfiles/styles",
      "dotfiles/styles/short.md": "Short",
      "dotfiles/claude-old/history.jsonl": POISON,
      "dotfiles/claude-old/projects/app/memory/MEMORY.md": POISON,
      ".codex": "-> dotfiles/codex",
      ".claude/commands/all": "-> ../..",
      ".claude/commands/team": "-> ../../code/team",
      "code/team/standup.md": "Standup",
      "code/team/more": "-> ../../notes",
      "notes/private.md": POISON,
      ".claude/settings.local.json": JSON.stringify({ env: { LOCAL_KEY: POISON } }),
      ".claude/hooks/notify.sh": POISON,
      ".claude/agents/open.md": `---\nname: open\nmcpServers: { x: { env: { T: ${POISON} } } }\n--\nText`,
      ".claude/skills/sessions": "-> ../projects",
      ".claude/skills/synced/from-account/SKILL.md": POISON,
      ".claude/skills/.trash/old/SKILL.md": POISON,
      ".claude/skills/notes/todo.md": POISON,
      ".claude/agents/reviewer.md": [
        "---",
        "name: reviewer",
        "tools:",
        "- Read",
        "mcpServers:",
        "  - tracker:",
        `      env: { TOKEN: ${POISON} }`,
        '"hooks":',
        `  Stop: ${POISON}`,
        "model: haiku",
        "---",
        "Review it.",
      ].join("\n"),
      ".claude/commands/ship.md": "Ship",
      ".claude/commands/ship.sh": POISON,
      ".codex/AGENTS.md": "-> ../../.claude/CLAUDE.md",
      ".codex/auth.json": POISON,
      ".codex/config.toml": `model = "${POISON}"\n[mcp_servers.docs.env]\nTOKEN = "${POISON}"\n`,
      ".codex/sessions/one.jsonl": POISON,
      ".codex/memories/note.md": POISON,
      ".codex/state_5.sqlite": POISON,
      ".codex/skills/.system/builtin/SKILL.md": POISON,
      ".codex/agents/worker.toml": `name = "worker"\ndeveloper_instructions = "Work"\n[mcp_servers.docs]\nbearer_token = "${POISON}"\n`,
      ".codex/prompts/fix.md": "Fix",
      ".codex/rules/default.rules": POISON,
      ".agents/skills/plan/SKILL.md": "Plan",
    });

    const { files, report, rules, dropsRules } = yield* packAgentFiles(homesIn(home));

    assert.deepStrictEqual(
      files.map(({ path }) => path),
      [
        ".agents/skills/plan/SKILL.md",
        ".claude/CLAUDE.md",
        ".claude/RTK.md",
        ".claude/agents/reviewer.md",
        ".claude/commands/ship.md",
        ".claude/commands/team/standup.md",
        ".claude/output-styles/short.md",
        ".claude/rules/web/css.md",
        ".claude/settings.json",
        ".claude/skills/deploy/SKILL.md",
        ".claude/skills/deploy/scripts/run.sh",
        ".claude/skills/dotfiles/SKILL.md",
        ".claude/skills/dotfiles/claude/output-style.txt",
        ".claude/skills/dotfiles/styles/short.md",
        ".claude/skills/linked/SKILL.md",
        ".claude/skills/shared/SKILL.md",
        ".claude/skills/shared/data/chat.txt",
        ".codex/AGENTS.md",
        ".codex/agents/worker.toml",
        ".codex/prompts/fix.md",
        "notes/second.md",
        "notes/style.md",
      ],
    );
    const text = files.map(({ content }) => new TextDecoder().decode(content)).join("\n");
    assert.notInclude(text, POISON);
    assert.include(text, "tools:\n- Read\nmodel: haiku");
    const settings = files.find(({ path }) => path === ".claude/settings.json");
    assert.deepStrictEqual(JSON.parse(new TextDecoder().decode(settings?.content)), {
      language: "german",
      attribution: { commit: "" },
    });
    assert.deepStrictEqual(rules, { deny: ["Read(~/.ssh/**)", "mcp__crm"], ask: [] });
    assert.isTrue(dropsRules);
    assert.deepStrictEqual(
      report.files.filter(({ kind }) => kind === "setting").map(({ name }) => name),
      ["permissions.deny", "language", "attribution"],
    );
    assert.notInclude(JSON.stringify(report), POISON);
    const left = report.leftBehind.map(({ name, reason }) => `${name}: ${reason}`);
    for (const line of [
      "docs/deep.md: agent-data",
      "projects/app/memory/MEMORY.md: agent-data",
      "~/.codex/memories/note.md: agent-data",
      "~/.ssh/config: looks-like-secret",
      "~/notes/token.md: looks-like-secret",
      "~/notes/linked.md: looks-like-secret",
      "rules/memory.md: agent-data",
      "deploy/.env: looks-like-secret",
      "deploy/.env.example: hidden",
      "shared/data/chat.db: local-data",
      "shared/data/Cookies: local-data",
      "shared/debug.log: local-data",
      "shared/session.jsonl: local-data",
      "shared/shell_history: local-data",
      "shared/storageState.json: local-data",
      "shared/secrets: looks-like-secret",
      "shared/.claude: hidden",
      "shared/.mcp.json: hidden",
      "shared/.aws: looks-like-secret",
      "linked/mcp.json: hidden",
      "linked/claude: hidden",
      "linked/latest.txt: local-data",
      "linked/trash: hidden",
      "linked/deep.txt: hidden",
      "linked/dead.md: unreadable",
      "commands/team/private: hidden",
      "locked: looks-like-secret",
      "dotfiles/claude/statusline.sh: agent-data",
      "dotfiles/claude/hooks/start.sh: agent-data",
      "dotfiles/claude/todos: agent-data",
      "dotfiles/claude/memory: agent-data",
      "dotfiles/codex: agent-data",
      "dotfiles/claude-old: agent-data",
      ".trash: hidden",
      ".system: hidden",
      "commands/all: link-leaves-folder",
      "commands/team/more: link-leaves-folder",
      "agents/open.md: unreadable",
      "LOCAL_KEY: environment-value",
      "hooks: not-supported",
      "rules: not-supported",
      "deploy/signing.pem: looks-like-secret",
      "deploy/config.ts: looks-like-secret",
      "deploy/ssh: link-leaves-folder",
      "deploy/node_modules: installed-packages",
      "sessions: agent-data",
      "synced: from-account",
      "notes: not-a-skill",
      "agents/reviewer.md: mcpServers: not-supported",
      "agents/reviewer.md: hooks: not-supported",
      "commands/ship.sh: unsupported-file",
      "API_KEY: environment-value",
      "PreToolUse: not-supported",
      "permissions.allow: not-supported",
      "permissions.deny[1]: looks-like-secret",
      "permissions.deny[2]: invalid-value",
      "permissions.ask: invalid-value",
      "autoMemoryEnabled: invalid-value",
      "model: not-supported",
      "tracker: not-in-t3",
      "of-a-project: not-in-t3",
      "docs: not-in-t3",
    ]) {
      assert.include(left, line);
    }
    assert.deepInclude(
      report.files.find(({ name }) => name === "shared"),
      { linksTo: "~/code/shared-skill", paths: ["data/chat.txt", "SKILL.md"], missing: 10 },
    );
    assert.notInclude(left.join("\n"), "deploy/.git:");
  }).pipe(Effect.provide(layerNode)),
);

it.effect("leaves out a linked folder with too many files, and none of the user's own", () =>
  Effect.gen(function* () {
    const many = (folder: string) =>
      Object.fromEntries(Array.from({ length: 301 }, (_, at) => [`${folder}/${at}.md`, "Text"]));
    const home = yield* makeHome({
      ...many(".claude/agents"),
      ...many("code/checkout"),
      ".claude/commands/checkout": "-> ../../code/checkout",
      ".claude/commands/ship.md": "Ship",
    });
    const { files, report } = yield* packAgentFiles(homesIn(home));
    assert.strictEqual(files.length, 302);
    assert.include(
      files.map(({ path }) => path),
      ".claude/commands/ship.md",
    );
    assert.deepStrictEqual(report.leftBehind, [
      { agent: "claude", kind: "command", name: "commands/checkout", reason: "too-large" },
    ]);
  }).pipe(Effect.provide(layerNode)),
);

const SERVER = EnvironmentId.make("server-1");
const settingsWith = (settings: Partial<ServerSettings>): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...settings,
});

const httpServer = (name: string, enabled = true) => ({
  enabled,
  transport: { type: "http" as const, url: `https://${name}.example.com/mcp`, headers: [] },
});

const decodeCommand = Schema.decodeUnknownSync(
  Schema.Struct({
    command: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    stdin: Schema.optionalKey(Schema.String),
  }),
);

/** A Boat account with a template, and a VM that is a folder of this machine. */
const layerVm = (input: {
  readonly vmHome: string;
  readonly agentHome: string;
  readonly commands: Array<string>;
  readonly templateLabels: Record<string, string>;
  /** Boat refuses to answer when this is false. */
  readonly onLook?: () => boolean;
  /** Commands on the VM fail when this is false. */
  readonly answers?: () => boolean;
}) => {
  const readTemplate = () => ({
    id: "template",
    state: "archived",
    access: "owner",
    environment: "base",
    variables: [BoatTemplateVm.TEMPLATE_VARIABLE],
    labels: input.templateLabels,
  });
  const layerHttp = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(ProcessRunner.ProcessRunner, (runner) =>
      HttpClient.make((request) =>
        Effect.gen(function* () {
          const sent = request.body.toJSON() as { readonly body: string };
          if (request.method === "PATCH") {
            for (const label of Object.keys(input.templateLabels))
              delete input.templateLabels[label];
            Object.assign(input.templateLabels, JSON.parse(sent.body).labels);
            return Response.json({ ok: true });
          }
          if (!request.url.endsWith("/sandboxes/box-1/commands")) {
            if (input.onLook?.() === false) return Response.json({}, { status: 403 });
            return Response.json({ sandboxes: [readTemplate()] });
          }
          if (input.answers?.() === false) return Response.json({}, { status: 403 });
          const { command, env, stdin } = decodeCommand(JSON.parse(sent.body));
          const { stdout, stderr, code } = yield* runner
            .run({
              command: "bash",
              args: ["-c", command],
              env: { ...env, HOME: input.vmHome },
              ...(stdin === undefined ? {} : { stdin }),
            })
            .pipe(Effect.orDie);
          input.commands.push(`${command}\n${stdout}\n${stderr}`);
          return Response.json({ stdout, stderr, exitCode: Number(code), timedOut: false });
        }).pipe(Effect.map((answer) => HttpClientResponse.fromWeb(request, answer))),
      ),
    ),
  );
  return AgentFiles.layer.pipe(
    Layer.provideMerge(BoatTemplateVm.layer),
    Layer.provide(BoatApi.layer),
    Layer.provide(
      Layer.mergeAll(
        layerHttp,
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            read: (references) => Effect.succeed(references.map(() => undefined)),
            invalidate: () => Effect.void,
            label: Effect.succeed,
          }),
        ),
        Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(SERVER),
            getDescriptor: Effect.die("unused"),
          }),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3_BOAT_AGENT_HOME: input.agentHome,
            T3_BOAT_SERVER_VERSION: "1.0.0",
          }),
        ),
        SecureRandom.layerWebCrypto,
      ),
    ),
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(ServerSettingsService.layerTest({ boat: { apiKey: "boat_key" } })),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-files-" })),
    Layer.provideMerge(layerNode),
  );
};

// The command is a real process.
it.live("keeps a VM's files in step with the source, and leaves what somebody else wrote", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const agentHome = yield* makeHome({
      ".claude/skills/private-name/SKILL.md": "One",
      ".claude/skills/gone/SKILL.md": "Gone",
      ".claude/skills/gone/edited.md": "Gone too",
      ".claude/skills/boat/SKILL.md": "The user's",
      ".claude/skills/boat/extra.md": "The user's",
      ".claude/commands/a.md": "A",
      ".claude/commands/b.md": "B",
      ".claude/commands/deleted.md": "Deleted on the VM",
      ".claude/commands/theirs.md": "Written twice",
      ".claude/skills/private-name/notes/one.md": "In a folder",
    });
    yield* writeTree(agentHome, {
      ".claude/CLAUDE.md": `Run ${agentHome}/.claude/x.sh, not ${agentHome}-old/x.sh\n@~/rules/mine.md`,
      "rules/mine.md": "Be brief",
    });
    const vmHome = yield* makeHome({
      ".claude/skills/boat/SKILL.md": "Boat's",
      ".claude/commands/theirs.md": "Written twice",
    });
    const commands: Array<string> = [];
    const templateLabels: Record<string, string> = { "t3.role": "template" };
    const context = yield* Layer.build(layerVm({ vmHome, templateLabels, agentHome, commands }));
    const agentFiles = Context.get(context, AgentFiles.AgentFiles);
    const templates = Context.get(context, BoatTemplateVm.BoatTemplateVm);
    const environmentId = EnvironmentId.make("cloud-1");
    const handOver = agentFiles.handOver({ sandboxId: "box-1", environmentId, isNew: false });
    const onVm = (file: string) =>
      fs.readFileString(`${vmHome}/.claude/${file}`).pipe(Effect.orElseSucceed(() => null));

    templateLabels["t3.agent-source"] = "server-2";
    yield* handOver;
    assert.deepStrictEqual(commands, []);
    // Somebody else set it, and the user of this server never agreed.
    templateLabels["t3.agent-source"] = SERVER;
    yield* handOver;
    assert.isNull(yield* onVm("skills/private-name/SKILL.md"));

    yield* templates.setAgentSource({ enabled: true });
    yield* handOver;
    assert.strictEqual(
      yield* onVm("CLAUDE.md"),
      `Run ${vmHome}/.claude/x.sh, not ${agentHome}-old/x.sh\n@~/rules/mine.md`,
    );
    assert.isTrue(yield* fs.exists(`${vmHome}/rules/mine.md`));
    assert.strictEqual(yield* onVm("skills/private-name/SKILL.md"), "One");
    assert.strictEqual(yield* onVm("skills/boat/SKILL.md"), "Boat's");
    assert.isNull(yield* onVm("skills/boat/extra.md"));
    const { length } = commands;
    yield* handOver;
    assert.strictEqual(commands.length, length + 1);

    yield* writeTree(vmHome, {
      ".claude/skills/gone/edited.md": "Edited on the VM",
      ".claude/commands/a.md": "Edited on the VM",
      ".claude/commands/b.md": "Edited on the VM",
    });
    yield* fs.remove(`${vmHome}/.claude/commands/deleted.md`);
    for (const dropped of ["skills/gone", "commands/theirs.md", "skills/private-name/notes"]) {
      yield* fs.remove(`${agentHome}/.claude/${dropped}`, { recursive: true });
    }
    yield* writeTree(agentHome, {
      ".claude/commands/b.md": "B, second version",
      ".claude/skills/private-name/notes": "A file now",
    });
    yield* handOver;
    assert.isNull(yield* onVm("skills/gone/SKILL.md"));
    assert.strictEqual(yield* onVm("skills/gone/edited.md"), "Edited on the VM");
    assert.strictEqual(yield* onVm("commands/a.md"), "Edited on the VM");
    assert.strictEqual(yield* onVm("commands/b.md"), "B, second version");
    assert.strictEqual(yield* onVm("skills/private-name/SKILL.md"), "One");
    assert.strictEqual(yield* onVm("skills/private-name/notes"), "A file now");
    assert.isNull(yield* onVm("commands/deleted.md"));
    assert.strictEqual(yield* onVm("commands/theirs.md"), "Written twice");

    // What cannot be read at home is not what the user removed.
    const unread = ["skills/private-name", "commands"];
    for (const name of unread) {
      yield* fs.rename(`${agentHome}/.claude/${name}`, `${agentHome}/${name.replace("/", "-")}`);
      yield* writeTree(agentHome, { [`.claude/${name}`]: "-> nowhere" });
    }
    yield* handOver;
    assert.strictEqual(yield* onVm("skills/private-name/SKILL.md"), "One");
    assert.strictEqual(yield* onVm("commands/b.md"), "B, second version");
    for (const name of unread) yield* fs.remove(`${agentHome}/.claude/${name}`);
    yield* writeTree(vmHome, { ".claude/skills/private-name/__pycache__/x.pyc": "Made here" });
    yield* handOver;
    assert.isNull(yield* onVm("skills/private-name/SKILL.md"));
    assert.isNull(yield* onVm("commands/b.md"));
    // It comes back in spite of what its last run left there.
    yield* writeTree(agentHome, { ".claude/skills/private-name/SKILL.md": "Back" });
    yield* handOver;
    assert.strictEqual(yield* onVm("skills/private-name/SKILL.md"), "Back");

    yield* templates.setAgentSource({ enabled: false });
    yield* handOver;
    assert.isNull(yield* onVm("CLAUDE.md"));
    assert.isFalse(yield* fs.exists(`${vmHome}/rules`));
    assert.isNull(yield* onVm("skills/private-name/SKILL.md"));
    assert.strictEqual(yield* onVm("skills/boat/SKILL.md"), "Boat's");
    assert.strictEqual(yield* onVm("skills/gone/edited.md"), "Edited on the VM");
    const before = commands.length;
    yield* handOver;
    assert.strictEqual(commands.length, before + 1);

    // Boat keeps commands and their output.
    assert.notInclude(commands.join("\n"), "private-name");
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it.live("gives Claude on a VM the rules from home, and says so when it cannot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentHome = yield* makeHome({});
    const vmHome = yield* makeHome({ ".claude/settings.json": '{ "theme": "dark" }' });
    const commands: Array<string> = [];
    let isUp = true;
    const context = yield* Layer.build(
      layerVm({
        vmHome,
        agentHome,
        commands,
        templateLabels: { "t3.role": "template" },
        answers: () => isUp,
      }),
    );
    const agentFiles = Context.get(context, AgentFiles.AgentFiles);
    const templates = Context.get(context, BoatTemplateVm.BoatTemplateVm);
    yield* templates.setAgentSource({ enabled: true });
    const environmentId = EnvironmentId.make("cloud-1");
    const addRules = yield* makeClaudeRulesFromHome({ fileSystem: fs, path }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, vmHome),
      Effect.provideService(ThreadVm, {} as ThreadVmRequest),
    );
    /** What a session of Claude gets there after a wake, and what the thread says about it. */
    const wake = Effect.gen(function* () {
      yield* agentFiles.handOver({ sandboxId: "box-1", environmentId, isNew: false });
      const problems = Option.getOrThrow(yield* Stream.runHead(agentFiles.problems));
      const { sdkSettings } = yield* addRules({});
      return [sdkSettings?.permissions, problems[0]?.rules];
    });
    const setAtHome = (text: string) => writeTree(agentHome, { ".claude/settings.json": text });
    const setRules = (permissions: object) => setAtHome(JSON.stringify({ permissions }));
    const push = "Bash(git push *)";

    yield* setAtHome("{");
    assert.deepStrictEqual(yield* wake, [undefined, "unreadable"]);
    yield* setRules({ deny: [`Read(/${agentHome}/x/**)`, "Read(/x)"], ask: [push] });
    isUp = false;
    assert.deepStrictEqual(yield* wake, [undefined, "missing"]);
    isUp = true;
    const rules = { deny: [`Read(/${vmHome}/x/**)`, "Read(~/.claude/x)"], ask: [push] };
    assert.deepStrictEqual(yield* wake, [rules, undefined]);
    // The VM's own file stays, and a broken one at home takes no rule away.
    assert.include(yield* fs.readFileString(`${vmHome}/.claude/settings.json`), "dark");
    yield* setAtHome("{");
    assert.deepStrictEqual(yield* wake, [rules, undefined]);
    // As with the folder on a drive that is not there now.
    yield* fs.remove(`${agentHome}/.claude`, { recursive: true });
    yield* writeTree(agentHome, { ".claude": "-> nowhere" });
    assert.deepStrictEqual(yield* wake, [rules, undefined]);
    yield* fs.remove(`${agentHome}/.claude`);
    // An agent there can only do without them until the next wake.
    yield* setRules({ deny: [push, `Bash(x ${GITHUB_TOKEN})`] });
    assert.deepStrictEqual(yield* wake, [{ deny: [push], ask: [] }, "incomplete"]);
    yield* writeTree(vmHome, { ".t3/boat/claude-rules.json": '{"deny":[],"ask":[]}' });
    assert.deepStrictEqual(yield* wake, [{ deny: [push], ask: [] }, "incomplete"]);
    yield* writeTree(vmHome, { ".t3/boat/claude-rules.json": "{" });
    const cause = yield* Effect.flip(addRules({}));
    assert.strictEqual(makeProviderFailure({ cause }).message, cause.message);
    yield* templates.setAgentSource({ enabled: false });
    assert.deepStrictEqual(yield* wake, [undefined, undefined]);
    assert.notInclude(commands.join("\n"), "git push");
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it("knows the rules that match nothing on a VM", () => {
  const nothing = (homes: AgentHomes, projects: ReadonlyArray<string>) => {
    const matchesNothing = makeMatchesNothingOnVm(homes, projects);
    return (rules: ReadonlyArray<string>) => rules.filter(matchesNothing);
  };
  const works = [
    "Read(~/.ssh/**)",
    "Read(//home/me/private/**)",
    "Read(//home/**/.env)",
    "Read(//**/.env)",
    "Edit(//etc/hosts)",
    "Read(~/**)",
    "Read(.env)",
    "Bash(cat /data/x)",
    "mcp__crm",
  ];
  const elsewhere = [
    "Read(//data/**)",
    "Read(//home/meg/**)",
    "Read(//c/**/.env)",
    "PowerShell(git push *)",
    "Edit(//home/me/code/app/migrations/**)",
    "Read(~/code/app/.env)",
    "Read(~/code/**/.env)",
  ];
  const onLinux = nothing(homesIn("/home/me"), ["/home/me/code/app", "/home/me"]);
  assert.deepStrictEqual(onLinux([...works, ...elsewhere]), elsewhere);
  const home = String.raw`C:\Users\me`;
  const windows = { home, claude: String.raw`${home}\.claude`, codex: String.raw`${home}\.codex` };
  assert.deepStrictEqual(
    nothing(windows, [String.raw`${home}\app`])([
      "Read(//c/Users/me/private/**)",
      "Read(//c/Users/me/app/.env)",
      "Read(~/app/.env)",
      "Read(//d/**)",
    ]),
    ["Read(//c/Users/me/app/.env)", "Read(~/app/.env)", "Read(//d/**)"],
  );
});

it.live("changes a VM's settings one after the other, and takes back what it brought", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const commands: Array<string> = [];
    const templateLabels: Record<string, string> = { "t3.role": "template" };
    const homes = { vmHome: yield* makeHome({}), agentHome: yield* makeHome({}) };
    let looks = 0;
    let isBoatUp = false;
    const onLook = () => {
      looks++;
      return isBoatUp;
    };
    const context = yield* Layer.build(layerVm({ ...homes, templateLabels, commands, onLook }));
    const agentFiles = Context.get(context, AgentFiles.AgentFiles);
    const templates = Context.get(context, BoatTemplateVm.BoatTemplateVm);
    const { stateDir } = Context.get(context, ServerConfig.ServerConfig);
    const { updateSettings } = Context.get(context, ServerSettingsService.ServerSettingsService);
    const project = ProjectId.make("project-1");

    let vm = settingsWith({ mcpServers: { "of-the-vm": httpServer("vm") } });
    const takes = (patch: ServerSettingsPatch) =>
      Effect.sync(() => {
        vm = applyServerSettingsPatch(vm, patch);
      });
    let update: (patch: ServerSettingsPatch) => Effect.Effect<void, string> = takes;
    const client = {
      [WS_METHODS.serverGetConfig]: () => Effect.sync(() => ({ settings: vm })),
      [WS_METHODS.serverUpdateSettings]: ({ patch }: { readonly patch: ServerSettingsPatch }) =>
        update(patch),
    } as unknown as VmClient;
    let external = false;
    /** Whether it had to connect to the VM. */
    const handOver = Effect.gen(function* () {
      let connected = false;
      yield* agentFiles.handOverSettings({
        sandboxId: "box-1",
        environmentId: EnvironmentId.make("cloud-1"),
        projectId: project,
        projectScope: external ? "external" : "local",
        connect: Effect.sync(() => {
          connected = true;
          return client;
        }),
      });
      return connected;
    });
    const problem = agentFiles.problems.pipe(
      Stream.runHead,
      Effect.map((all) => Option.getOrThrow(all)[0]),
    );
    const names = () => Object.keys(vm.mcpServers).toSorted();
    const editOnVm = (name: string) => {
      vm = applyServerSettingsPatch(vm, { mcpServers: { [name]: httpServer("edited") } });
    };

    // Nobody who never shared anything has to hear that Boat gives no answer.
    yield* handOver;
    assert.isUndefined(yield* problem);
    isBoatUp = true;
    yield* templates.setAgentSource({ enabled: true });
    yield* updateSettings({
      mcpServers: { tracker: httpServer("tracker"), "of-the-vm": httpServer("source") },
    });
    assert.isTrue(yield* handOver);
    assert.deepStrictEqual(names(), ["of-the-vm", "tracker"]);
    assert.isFalse(yield* handOver);
    yield* updateSettings({
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: ["my-model"] },
        },
      },
    });
    assert.isTrue(yield* handOver);

    yield* updateSettings({
      projectSettingsOverrides: {
        [project]: {
          threadTitleInstructions: "Private",
          mcpServers: { private: httpServer("private") },
        },
      },
    });
    external = true;
    assert.isFalse(yield* handOver);
    assert.deepStrictEqual(names(), ["of-the-vm", "tracker"]);
    assert.isFalse(Object.hasOwn(vm.projectSettingsOverrides, project));
    external = false;
    assert.isTrue(yield* handOver);
    assert.deepStrictEqual(names(), ["of-the-vm", "private", "tracker"]);
    assert.equal(vm.projectSettingsOverrides[project]?.threadTitleInstructions, "Private");
    yield* updateSettings({ projectSettingsOverrides: { [project]: null } });
    yield* handOver;

    // An edit on the VM stays for as long as the source does not change that server.
    editOnVm("tracker");
    yield* updateSettings({ mcpServers: { later: httpServer("later") } });
    assert.isTrue(yield* handOver);
    assert.deepStrictEqual(vm.mcpServers["tracker"], httpServer("edited"));
    yield* updateSettings({ mcpServers: { tracker: httpServer("tracker-2") } });
    yield* handOver;
    assert.deepStrictEqual(vm.mcpServers["tracker"], httpServer("tracker-2"));
    editOnVm("tracker");
    yield* updateSettings({ mcpServers: { tracker: null } });
    yield* handOver;
    assert.deepStrictEqual(names(), ["later", "of-the-vm"]);

    // It stops after the VM took it, so nobody knows here that the VM has it.
    yield* updateSettings({ mcpServers: { notes: httpServer("notes") } });
    update = (patch) => Effect.andThen(takes(patch), Effect.fail("lost"));
    yield* handOver;
    assert.include(yield* problem, { settings: "missing" });
    update = takes;
    yield* updateSettings({ mcpServers: { notes: httpServer("notes-2") } });
    yield* handOver;
    assert.isUndefined(yield* problem);
    assert.deepStrictEqual(vm.mcpServers["notes"], httpServer("notes-2"));

    // A wake while a delivery still writes. It may not even ask for the source before its turn.
    yield* updateSettings({ mcpServers: { first: httpServer("first") } });
    let looksMeanwhile = 0;
    let wake: Fiber.Fiber<unknown> | undefined;
    update = Effect.fnUntraced(function* (patch) {
      update = takes;
      yield* updateSettings({ mcpServers: { first: null, second: httpServer("second") } }).pipe(
        Effect.orDie,
      );
      const before = looks;
      wake = yield* Effect.forkDetach(handOver);
      for (let turn = 0; turn < 200; turn++) yield* Effect.yieldNow;
      looksMeanwhile = looks - before;
      yield* takes(patch);
    });
    yield* handOver;
    yield* Fiber.join(wake!);
    assert.strictEqual(looksMeanwhile, 0);
    assert.deepStrictEqual(names(), ["later", "notes", "of-the-vm", "second"]);

    // An agreement that cannot be read is no withdrawal.
    const agreement = `${stateDir}/${AGENT_SOURCE_CONSENT_FILE}`;
    const agreed = yield* fs.readFileString(agreement);
    yield* fs.writeFileString(agreement, "{");
    assert.isUndefined(yield* templates.agentSource);
    assert.isFalse(yield* handOver);
    assert.include(yield* problem, { settings: "missing" });
    yield* fs.writeFileString(agreement, agreed);
    yield* handOver;
    assert.isUndefined(yield* problem);

    editOnVm("later");
    yield* templates.setAgentSource({ enabled: false });
    isBoatUp = false;
    yield* handOver;
    assert.include(yield* problem, { settings: "not-removed" });
    isBoatUp = true;
    update = () => Effect.fail("lost");
    yield* handOver;
    const notRemoved = yield* problem;
    assert.include(notRemoved, { settings: "not-removed" });
    yield* handOver;
    assert.strictEqual(yield* problem, notRemoved);
    update = takes;
    yield* handOver;
    assert.isUndefined(yield* problem);
    assert.deepStrictEqual(vm.mcpServers, { "of-the-vm": httpServer("vm") });
    isBoatUp = false;
    yield* handOver;
    assert.isUndefined(yield* problem);
    // Boat keeps commands and their output.
    assert.notInclude(commands.join("\n"), "of-the-vm");
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it("sends a VM the user's servers and models, and nothing about this machine", () => {
  const project = ProjectId.make("project-1");
  const claude = ProviderInstanceId.make("claudeAgent");
  const driver = ProviderDriverKind.make("claudeAgent");
  const variable = (value: string) => ({
    name: "TOKEN",
    value,
    sensitive: true,
    valueRedacted: true,
  });
  const http = (url: string, enabled = true) => ({
    enabled,
    transport: { type: "http" as const, url, headers: [variable("mcp-secret")] },
  });
  const settings = settingsWith({
    boat: {
      ...DEFAULT_SERVER_SETTINGS.boat,
      apiKey: POISON,
      setupCommands: POISON,
      machineSize: "small",
    },
    cloudSpeechCredentials: { openai: POISON, xai: "", openrouter: "", elevenlabs: "" },
    worktreesDirectory: POISON,
    disabledSkills: ["noisy"],
    mcpServers: {
      tracker: http("https://mcp.example.com/mcp"),
      browser: http("http://localhost:9222/mcp"),
      nas: http("http://nas.local/mcp"),
      unused: http("https://unused.example.com/mcp", false),
      "off-here": http("https://off.example.com/mcp"),
      script: {
        enabled: true,
        transport: { type: "stdio", command: "/home/me/bin/mcp", args: [], env: [] },
      },
    },
    providerInstances: {
      [claude]: {
        driver,
        environment: [{ name: "ANTHROPIC_API_KEY", value: POISON, sensitive: true }],
        config: { binaryPath: POISON, homePath: POISON, customModels: ["my-model"] },
      },
    },
    projectSettingsOverrides: {
      [project]: {
        defaultThreadEnvMode: "local",
        threadTitleInstructions: "Short",
        mcpServers: { "off-here": { enabled: false } },
      },
    },
  });
  const onVm = { driver, config: { binaryPath: "/home/user/.t3/boat/claude" } };
  const patch = agentSettingsPatch(
    settings,
    project,
    homesIn("/home/me"),
    {
      homeDirectory: "/home/user",
      settings: settingsWith({
        providerInstances: { [claude]: onVm },
        projectSettingsOverrides: { [project]: { defaultProjectScripts: [] } },
      }),
    },
    [],
  );

  assert.notInclude(JSON.stringify(patch), POISON);
  assert.deepStrictEqual(Object.keys(patch.mcpServers ?? {}), ["tracker", "script"]);
  assert.deepStrictEqual(patch.mcpServers?.tracker?.transport, {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "TOKEN", value: "mcp-secret", sensitive: true }],
  });
  assert.include(patch.mcpServers?.script?.transport, { command: "/home/user/bin/mcp" });
  assert.deepStrictEqual(patch.providerInstances?.[claude], {
    ...onVm,
    config: { ...onVm.config, customModels: ["my-model"] },
  });
  assert.deepStrictEqual(patch.projectSettingsOverrides?.[project], {
    defaultProjectScripts: [],
    threadTitleInstructions: "Short",
  });
  const report = JSON.stringify(reportAgentSettings(settings));
  assert.notInclude(report, POISON);
  assert.notInclude(report, "mcp-secret");
});

it("gives a VM the servers of its project, and takes back what an earlier delivery left", () => {
  const project = ProjectId.make("project-1");
  const http = httpServer;
  const command = {
    enabled: true,
    transport: { type: "stdio" as const, command: "watch", args: [], env: [] },
  };
  const deliver = (vm: ServerSettings, source: Partial<ServerSettings>) =>
    applyServerSettingsPatch(
      vm,
      agentSettingsPatch(
        settingsWith(source),
        project,
        homesIn("/home/me"),
        { settings: vm },
        Object.keys(vm.mcpServers),
      ),
    );
  const mcpServers = {
    everywhere: http("everywhere"),
    replaced: http("replaced"),
    "off-here": http("off-here"),
    "on-here": http("on-here", false),
  };
  const overrides = {
    threadTitleInstructions: "Short",
    mcpServers: {
      replaced: http("own", false),
      "off-here": { enabled: false },
      "on-here": { enabled: true },
      watcher: { ...command, eager: true },
    },
  };
  const source = { mcpServers, projectSettingsOverrides: { [project]: overrides } };

  const first = deliver(DEFAULT_SERVER_SETTINGS, source);
  assert.deepStrictEqual(resolveProjectSettings(first, project).settings.mcpServers, {
    everywhere: mcpServers.everywhere,
    "on-here": http("on-here"),
    watcher: command,
  });
  assert.isTrue(mcpServerStartsEagerly(first, project, "watcher"));
  const listed = reportAgentSettings(settingsWith(source));
  assert.include(
    listed.files.map(({ name }) => name),
    "on-here",
  );
  assert.deepStrictEqual(
    listed.leftBehind.map(({ name, reason }) => [name, reason]),
    [["replaced", "turned-off"]],
  );

  const own = [...Object.keys(mcpServers), "watcher", "only-in-claude"].map((name) => ({
    agent: "claude" as const,
    kind: "mcp-server" as const,
    name,
    reason: "not-in-t3" as const,
  }));
  assert.deepStrictEqual(
    withoutServersInT3(own, settingsWith(source)).map(({ name }) => name),
    ["only-in-claude"],
  );

  const second = deliver(first, { mcpServers: { "on-here": http("on-here") } });
  assert.deepStrictEqual(second.mcpServers, { "on-here": http("on-here") });
  assert.isUndefined(second.projectSettingsOverrides[project]);
});

it("fits every way to write a Windows home folder to the VM", () => {
  const home = String.raw`C:\Users\me`;
  const toVm = toVmPaths(
    { home, claude: String.raw`${home}\.claude`, codex: String.raw`D:\codex` },
    "/home/user",
  );
  for (const [written, onVm] of [
    [
      String.raw`Run C:\Users\me\.claude\commands\ship.md.`,
      "Run /home/user/.claude/commands/ship.md.",
    ],
    ["c:/Users/me/.claude/x.sh", "/home/user/.claude/x.sh"],
    [String.raw`"C:\\Users\\me\\bin\\x\n"`, String.raw`"/home/user/bin/x\n"`],
    ["bash /c/Users/me/bin/x", "bash /home/user/bin/x"],
    [String.raw`D:\codex\prompts`, "/home/user/.codex/prompts"],
    [String.raw`C:\Users\me-too\x`, String.raw`C:\Users\me-too\x`],
  ] as const) {
    assert.strictEqual(toVm(written), onVm);
  }
  const linked = toVmPaths({ ...homesIn("/home/me"), realHome: "/data/me" }, "/home/user");
  assert.strictEqual(linked("//data/me/x //home/me/x"), "//home/user/x //home/user/x");
  assert.throws(() => toVmPaths(homesIn("/home/me"), `/${"x".repeat(1024)}`));
});

it("sees a secret in a file, and none in text about secrets", () => {
  const random = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0";
  const hex = "0123456789abcdef0123456789abcdef";
  const base64 = (text: string) => Buffer.from(text).toString("base64");
  // In parts, so that no scanner takes this file for a leak.
  for (const parts of [
    ["https://hooks.slack", `.com/services/T0A1B2C3D/B0A1B2C3D/${random}`],
    ["https://discord", `.com/api/webhooks/123456789012345678/${random}`],
    ["1234567890", `:AA${random}`],
    ["sb_secret", `_${random}`],
    ["tvly", `-dev-${random}`],
    ["fc", `-${hex}`],
    ["sntrys", `_${random}`],
    ["nfp", `_${random}`],
    ["pat", `A1b2C3d4E5f6G7.${hex}${hex}`],
    ["ATATT3", `xFfGF0${random}`],
    ["dckr", `_pat_${random}`],
    ["dapi", hex],
    ["tskey", `-auth-${random}`],
    ["hvs", `.${random}`],
    ["glsa", `_${random}`],
    ["gldt", `-${random}`],
    ["shpss", `_${hex}`],
    ["AGE-SECRET-KEY", `-1${random.toUpperCase()}${random.toUpperCase()}`],
    ["ya29", `.${random}`],
    ["1//0", random],
    ["GOCSPX", `-${random}`],
    ["aws_secret_access", `_key = wJalrXUtnFEMI/K7MDENG+bPxRfiCYzz1234abcd`],
    ["-----BEGIN", ` RSA PRIVATE KEY-----\\nMII`],
    ["key-data: ", base64("-----BEGIN PRIVATE KEY-----")],
    ["Authorization: Basic ", base64("admin:hunter2")],
    ['"auth": "', `${base64("me:hunter2")}"`],
    ["//registry/:_authToken", "=abcdef123456"],
    ["postgres://app", ":hunter2@db.example.com/app"],
    ["encryption", "-key: ab12-cd34_ef56.gh78/ij90"],
    ["tool --api", "-key a1b2c3d4e5f6a7b8c9d0"],
    ["DB_PASSWORD", "=Hunter2hunter"],
    ["DB_PASS", "=Hunter2hunter"],
    ["dbPass", ': "Hunter2hunter"'],
    // Those tokens have no digit.
    ["hf", "_aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH"],
    ["**API key:** ", random],
    ["API key: `", `${random}\``],
    ["**Password:** ", "Hunter2hunter"],
    ["| API key | `", `${random}\` |`],
    ["curl -u ", "admin:hunter2 https://example.com"],
    ["xoxc", `-1234567890-${random}`],
    ["xoxd", `-${random}`],
    ["nvapi", `-${random}${random}`],
    ["lsv2_pt", `_${hex}_0123456789`],
    ["re", "_a1B2c3D4_e5F6g7H8i9J0k1L2m3N4o5"],
    ["dp.pt", `.${random}`],
    ["NRAK", "-A1B2C3D4E5F6G7H8I9J0K1L2M3N"],
    ["pscale_tkn", `_${random}`],
    ["figd", `_a1B2-c3D4_${random}`],
  ]) {
    const text = parts.join("");
    assert.isTrue(hasSecret(text), parts[0]);
    assert.isTrue(hasSecret([...text].join("\0")), `${parts[0]} in UTF-16`);
  }
  for (const text of [
    "Authorization: Bearer <your-token>, or Basic Authentication with a password",
    'const apiKey = process.env.OPENAI_API_KEY; // "sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"',
    "postgres://user:password@localhost/app and password: string",
    "The token is a random value. Keep every secret in ~/.config/app/credentials.",
    "secretAccessKey: process.env.R2_SECRET_ACCESS_KEY",
    "curl -u user:password https://example.com, or docker run -u 1000:1000",
    'date -u +%Y-%m-%dT00:00:00Z, then sqlmap -u "http://site/page?id=1"',
    "| Create an API key | `/v1/organizations/api_keys` |\n--token\n0123456789abcdef0123456789abcdef",
  ]) {
    assert.isFalse(hasSecret(text), text);
  }
});

it("knows a secret and a program's own data by the name of the file or its text", () => {
  const holds = (name: string) => isSecretFileName(name) || isLocalDataName(name);
  for (const name of [
    "passwords.txt",
    "passwords.md",
    "gmail_token.json",
    "prod.tfvars",
    "secrets",
    "kubeconfig",
    "github-token.txt",
    "prod-secrets.yaml",
    "aws-credentials.csv",
    "apiToken.txt",
    "history.json",
    "chat_history.txt",
    "google_cookies.json",
    "session-cookies.json",
  ]) {
    assert.isTrue(holds(name), name);
  }
  for (const name of ["SKILL.md", "storage-state.md", "token-counter.py", "tokenizer.json"]) {
    assert.isFalse(holds(name), name);
  }
  const cookie = { domain: ".example.com", name: "sid", value: "x", httpOnly: true };
  for (const text of [
    "SQLite format 3\0",
    "# Netscape HTTP Cookie File\n",
    ".example.com\tTRUE\t/\tTRUE\t1800000000\tsid\tx",
    JSON.stringify([cookie]),
    JSON.stringify({ cookies: [cookie] }, null, 2),
  ]) {
    assert.isTrue(isLocalData(text), text);
  }
  assert.isFalse(isLocalData(`# Storage state\n\n${JSON.stringify([cookie])}`));
});
