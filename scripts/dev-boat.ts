// Development only: cloud threads without Boat and without a model. Serves the fake Boat with a
// template in it, and a dev server that has its key and a GitHub project. Every VM is a second T3
// server from this checkout. Usage: node scripts/dev-boat.ts <new folder>. Ctrl-C stops all of it. The same
// folder goes on where it stopped; delete it when done.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no function for a UUID.
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import serverPackage from "../apps/server/package.json" with { type: "json" };
import {
  AGENT_SOURCE_CONSENT_FILE,
  agentSourceConsent,
} from "../apps/server/src/boat/agentSourceConsent.ts";
import { BOAT_LABEL } from "../apps/server/src/boat/boatLabels.ts";
import { TEMPLATE_VARIABLE } from "../apps/server/src/boat/BoatTemplateVm.ts";
import { serveFakeBoat } from "./dev-fake-boat.ts";
import { findFirstAvailableOffset } from "./dev-runner.ts";
import {
  FAKE_VM_HOST,
  FAKE_VM_SERVICE_ENV,
  FAKE_VM_START,
  fakeVmBoot,
  fakeVmCommands,
} from "./lib/fake-boat-vm.ts";
import { run } from "./scenarios/shell.ts";
import { BASE_WEB_PORT, REAL_PROVIDERS, REPLAY } from "./scenarios/start-app.ts";

const KEY = "boat_fake_key";

/** Nothing reaches a paid model. start-app.ts says why Codex is a command that only fails. */
const REPLAY_ONLY_SETTINGS = {
  defaultModelSelection: REPLAY,
  providerInstances: Object.fromEntries(
    REAL_PROVIDERS.map((driver) => [
      driver,
      {
        driver,
        enabled: false,
        ...(driver === "codex" ? { config: { binaryPath: "/bin/false" } } : {}),
      },
    ]),
  ),
};

/** Stands in for the home folder of the person who runs this. The last two must stay behind. */
const AGENT_HOME = {
  ".claude/CLAUDE.md": "Answer in one sentence. Follow @~/notes/style.md too.\n",
  "notes/style.md": "Write plain English.\n",
  ".claude/skills/greet/SKILL.md":
    "---\nname: greet\ndescription: Greets the user.\n---\nRun scripts/greet.sh.\n",
  ".claude/skills/greet/scripts/greet.sh": "#!/bin/sh\necho Hello\n",
  ".claude/agents/reviewer.md":
    "---\nname: reviewer\ndescription: Reviews a change.\n---\nReview the change.\n",
  ".claude/commands/ship.md": "Commit and push.\n",
  ".codex/AGENTS.md": "Answer in one sentence.\n",
  ".agents/skills/plan/SKILL.md":
    "---\nname: plan\ndescription: Makes a plan.\n---\nMake a plan.\n",
  ".claude/skills/greet/.env": "TOKEN=fixture\n",
  ".claude/settings.json":
    '{ "env": { "FIXTURE_KEY": "x" }, "hooks": { "Stop": [{ "hooks": [] }] }, "model": "haiku" }\n',
};

class DevBoatError extends Schema.TaggedError<DevBoatError>()("DevBoatError", {
  message: Schema.String,
}) {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const Sandbox = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
});
const decodeSandbox = Schema.decodeUnknownEffect(Schema.Struct({ sandbox: Sandbox }));
const decodeSandboxes = Schema.decodeUnknownEffect(
  Schema.Struct({ sandboxes: Schema.Array(Sandbox) }),
);

/** Gives the fake one stopped sandbox with the labels and the files of a finished template. */
const prepareTemplate = Effect.fn("devBoat.prepareTemplate")(function* (input: {
  readonly apiUrl: string;
  readonly homes: string;
  readonly webUrl: string;
  readonly version: string;
  readonly agentSource: string;
  readonly serviceEnv: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const node = yield* HostProcess.ExecutablePath;
  const call = (method: "GET" | "POST" | "PATCH", route: string, body?: unknown) =>
    HttpClientRequest.make(method)(`${input.apiUrl}${route}`).pipe(
      HttpClientRequest.bearerToken(KEY),
      body === undefined ? (request) => request : HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
      Effect.flatMap((response) => response.json),
    );
  const labels = {
    [BOAT_LABEL.role]: "template",
    [BOAT_LABEL.version]: input.version,
    t3boat: "dev",
  };
  // The fake starts to listen in another fiber.
  const existing = yield* call("GET", `/sandboxes?label=${BOAT_LABEL.role}%3Dtemplate`).pipe(
    Effect.flatMap(decodeSandboxes),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );
  const template =
    existing.sandboxes[0] ??
    (yield* call("POST", "/sandboxes", {
      name: "T3 Code template",
      labels: {
        ...labels,
        [BOAT_LABEL.agentSource]: input.agentSource,
        [BOAT_LABEL.agentSourceId]: input.agentSource,
      },
      type: "small",
      env: { [TEMPLATE_VARIABLE]: "1" },
    }).pipe(Effect.flatMap(decodeSandbox))).sandbox;
  const home = path.join(input.homes, template.id);
  const write = Effect.fnUntraced(function* (file: string, contents: string, mode: number) {
    yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
    yield* fs.writeFileString(path.join(home, file), contents, { mode });
  });
  const entry = path.resolve(import.meta.dirname, "../apps/server/src/bin.ts");
  yield* write(".boat-fake/boot", fakeVmBoot(input.webUrl), 0o755);
  yield* write(".local/bin/t3", fakeVmCommands(node, entry)["fake-t3"], 0o755);
  yield* write(".ascii/host", FAKE_VM_HOST, 0o755);
  yield* write(".t3/boat/start", FAKE_VM_START, 0o700);
  yield* write(".t3/service.env", `${FAKE_VM_SERVICE_ENV}${input.serviceEnv}`, 0o600);
  yield* write(".t3/userdata/settings.json", yield* encodeJson(REPLAY_ONLY_SETTINGS), 0o600);
  yield* call("PATCH", `/sandboxes/${template.id}`, {
    labels: { ...template.labels, ...labels },
  });
  yield* call("POST", `/sandboxes/${template.id}/stop`, { exact: true });
});

const startDevBoat = Effect.fn("devBoat.start")(function* (input: {
  readonly directory: string;
  readonly repositoryUrl: string;
  readonly port: number;
  readonly startSeconds: number;
  readonly templateVersion: string;
  readonly withoutTemplate: boolean;
  readonly withoutSetup: boolean;
  readonly withoutProject: boolean;
  readonly idleSeconds: number;
  readonly waitingSeconds: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const node = yield* HostProcess.ExecutablePath;
  const checkout = path.dirname(import.meta.dirname);
  const directory = path.resolve(input.directory);
  const t3Home = path.join(directory, "t3");
  const boatDirectory = path.join(directory, "boat");
  const project = path.join(directory, path.basename(input.repositoryUrl, ".git"));
  const apiUrl = `http://127.0.0.1:${input.port}/api/v1`;

  const {
    T3CODE_HOME: _home,
    T3CODE_THREAD_ID: _thread,
    T3_BOOT_SERVICE_UNIT: _unit,
    T3_SERVICE_LAUNCHER_CONTEXT: _launcher,
    ...inherited
  } = yield* HostProcess.Environment;
  const offset = yield* findFirstAvailableOffset({
    startOffset: 200,
    requireServerPort: true,
    requireWebPort: true,
  });
  const webUrl = `http://127.0.0.1:${BASE_WEB_PORT + offset}`;

  const net = yield* NetService.NetService;
  if (!(yield* net.isPortAvailableOnLoopback(input.port))) {
    return yield* new DevBoatError({
      message: `Port ${input.port} is taken, probably by another fake Boat. Stop that one or pass --port.`,
    });
  }
  yield* fs.makeDirectory(path.join(t3Home, "userdata"), { recursive: true });
  const environmentIdFile = path.join(t3Home, "userdata", "environment-id");
  if (!(yield* fs.exists(environmentIdFile))) {
    const environmentId = EnvironmentId.make(NodeCrypto.randomUUID());
    yield* fs.writeFileString(environmentIdFile, `${environmentId}\n`);
    // As if the user had made this server the source, which needs more than the template's label.
    yield* fs.writeFileString(
      path.join(t3Home, "userdata", AGENT_SOURCE_CONSENT_FILE),
      yield* agentSourceConsent(environmentId, KEY, environmentId),
    );
  }
  const agentHome = path.join(directory, "agent-home");
  if (!(yield* fs.exists(agentHome))) {
    for (const [file, contents] of Object.entries(AGENT_HOME)) {
      const target = path.join(agentHome, file);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, contents, { mode: file.endsWith(".sh") ? 0o755 : 0o644 });
    }
  }
  const serviceEnv = `T3_BOAT_IDLE_STOP_SECONDS=${input.idleSeconds}
T3_BOAT_WAITING_STOP_SECONDS=${input.waitingSeconds}
`;
  yield* serveFakeBoat({
    service: { webUrl, serviceEnv, settings: yield* encodeJson(REPLAY_ONLY_SETTINGS) },
    stateDirectory: boatDirectory,
    port: input.port,
    startSeconds: input.startSeconds,
    stopSeconds: 1,
  }).pipe(Effect.forkScoped);
  if (!input.withoutTemplate && !input.withoutSetup) {
    yield* prepareTemplate({
      apiUrl,
      homes: path.join(boatDirectory, "sandboxes"),
      webUrl,
      version: input.templateVersion,
      agentSource: (yield* fs.readFileString(environmentIdFile)).trim(),
      serviceEnv,
    });
  }

  if (!input.withoutProject && !(yield* fs.exists(path.join(project, ".git")))) {
    yield* run("git", ["clone", "--quiet", input.repositoryUrl, project]);
  }
  const settings = path.join(t3Home, "userdata", "settings.json");
  if (!(yield* fs.exists(settings))) {
    // The server moves the key into its secret store when it starts.
    const contents = yield* encodeJson({
      ...REPLAY_ONLY_SETTINGS,
      ...(!input.withoutSetup && { boat: { apiKey: KEY } }),
    });
    yield* fs.writeFileString(settings, contents, { mode: 0o600 });
    const entry = path.join(checkout, "apps/server/src/bin.ts");
    if (!input.withoutProject) {
      yield* run(node, [entry, "project", "add", project, "--base-dir", t3Home], {
        env: inherited,
      });
    }
  }

  const dev = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        "scripts/dev-runner.ts",
        "dev",
        "--home-dir",
        t3Home,
        "--no-seed",
        "--auto-bootstrap-project-from-cwd=false",
      ],
      {
        cwd: checkout,
        env: {
          ...inherited,
          T3CODE_PORT_OFFSET: String(offset),
          T3CODE_BOAT_API_URL: apiUrl,
          T3_BOAT_LABELS: "t3boat=dev",
          T3_BOAT_AGENT_HOME: agentHome,
        },
        extendEnv: false,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        forceKillAfter: "10 seconds",
      },
    ),
  );
  yield* Console.log(
    [
      `Web client: ${webUrl}. Open the pairing URL below, on this machine.`,
      `Sandboxes: ${path.join(boatDirectory, "sandboxes")}. The server's log is .boat-fake/boot.log in each.`,
      `Agent files that go to each VM: ${agentHome}.`,
    ].join("\n"),
  );
  yield* Console.log(`The dev server exited with code ${yield* dev.exitCode}.`);
}, Effect.scoped);

const command = Command.make(
  "dev-boat",
  {
    directory: Argument.String("directory").pipe(
      Argument.withDescription("A new folder, or one that this command made earlier."),
    ),
    repositoryUrl: Flag.String("repository").pipe(
      Flag.withDescription("The public GitHub repository to add as a project."),
      Flag.withDefault("https://github.com/octocat/Hello-World"),
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription("The port of the fake Boat API."),
      Flag.withDefault(4199),
    ),
    startSeconds: Flag.Int("start-seconds").pipe(
      Flag.withDescription("How long a sandbox is provisioning. A real fork takes 12."),
      Flag.withDefault(2),
    ),
    idleSeconds: Flag.Int("idle-seconds").pipe(
      Flag.withDescription("After how long a VM with nothing to do stops itself."),
      Flag.withDefault(600),
    ),
    waitingSeconds: Flag.Int("waiting-seconds").pipe(
      Flag.withDescription("The same for a VM that waits for a timer or an answer."),
      Flag.withDefault(3600),
    ),
    templateVersion: Flag.String("template-version").pipe(
      Flag.withDescription("The version on the template. Another one shows it as outdated."),
      Flag.withDefault(serverPackage.version),
    ),
    withoutProject: Flag.Boolean("without-project").pipe(
      Flag.withDescription(
        "Skip the starter's clone and project for testing remote projects and No project.",
      ),
      Flag.withDefault(false),
    ),
    withoutSetup: Flag.Boolean("without-setup").pipe(
      Flag.withDescription("Start without a Boat key or a template."),
      Flag.withDefault(false),
    ),
    withoutTemplate: Flag.Boolean("without-template").pipe(
      Flag.withDescription("Start without a template, to set one up in Settings > Cloud."),
      Flag.withDefault(false),
    ),
  },
  startDevBoat,
).pipe(Command.withDescription("Run cloud threads against a fake Boat until Ctrl-C."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([
      NodeServices.layer,
      NodeCryptoLayer.layer,
      NetService.layer,
      FetchHttpClient.layer,
    ]),
    NodeRuntime.runMain,
  );
}
