import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatTemplate } from "@t3tools/contracts/boat/template";
import { readManagedPolicyFile } from "@t3tools/shared/managedPolicyFile";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { ServerSettings as ServerSettingsSchema } from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { rawAsset } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import { RUN_SETUP_COMMAND, SETUP_COMMAND_STARTED } from "./setupCommands.ts";

const VERSION = "0.1.18-boat.2";
const SERVER = "server-1";

type Labels = Readonly<Record<string, string>>;

const template = (labels: Labels): Labels => ({
  t3boat: "dev",
  "t3.role": "template",
  "t3.version": VERSION,
  ...labels,
});
const NEW_TEMPLATE = template({});
const OUTDATED = template({ "t3.version": "0.1.18-boat.1" });

interface FakeSandbox {
  readonly labels: Labels;
  readonly state?: string;
  readonly access?: string;
  readonly variables?: ReadonlyArray<string>;
  readonly stop?: { readonly id: string; readonly status: string; readonly forced: boolean };
}

const installed: BoatApi.BoatCommandResult = {
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
};
const ranCommand = { ...installed, stderr: `${SETUP_COMMAND_STARTED}\n` };
const STOPPED = {
  state: "archived",
  stop: { id: "stop", status: "completed", forced: false },
};

/** Boat in memory, holding these stopped sandboxes, oldest first. */
const withBoat = (
  existing: Readonly<Record<string, FakeSandbox>>,
  /** Gets the user's command, or undefined for the install script. */
  runCommand: (command?: string) => Effect.Effect<BoatApi.BoatCommandResult> = () =>
    Effect.succeed(installed),
  /** What the last look at the VM finds. */
  check: () => string = () => "ok",
) => {
  const sandboxes = new Map(Object.entries(existing));
  /** What each reference to a secret store leads to. */
  const secrets = new Map<string, string>();
  const commandEnvs: Array<Readonly<Record<string, string>> | undefined> = [];
  let created = 0;
  const view = (id: string) => ({
    id,
    state: "archived",
    access: "owner",
    environment: "base",
    variables: [BoatTemplateVm.TEMPLATE_VARIABLE],
    ...sandboxes.get(id)!,
  });
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const [, id = "", action] = request.url.split("/api/v1/sandboxes")[1]!.split("/");
      const sandbox = sandboxes.get(id);
      const sent = request.body.toJSON() as { readonly body?: string };
      const body = JSON.parse(sent.body ?? "{}") as {
        readonly labels?: Labels;
        readonly stdin?: string;
        readonly env?: Readonly<Record<string, string>>;
      };
      const wanted = UrlParams.getAll(request.urlParams, "label");
      let answer: unknown = { ok: true };
      if (request.method === "DELETE") {
        sandboxes.delete(id);
      } else if (request.method === "PATCH") {
        sandboxes.set(id, { ...sandbox, labels: body.labels! });
      } else if (action === "stop") {
        sandboxes.set(id, { ...sandbox!, ...STOPPED });
      } else if (action === "commands" && body.env?.["T3_CHECK_SCRIPT"] !== undefined) {
        answer = { ...installed, stdout: `t3-check:${check()}\n` };
      } else if (action === "commands") {
        commandEnvs.push(body.env);
        answer = yield* runCommand(body.stdin);
      } else if (request.method === "POST") {
        const newId = `new-${++created}`;
        sandboxes.set(newId, {
          labels: body.labels!,
          state: "ready",
          variables: Object.keys(body.env ?? {}),
        });
        answer = { sandbox: view(newId) };
      } else if (id !== "") {
        answer = { sandbox: view(id) };
      } else {
        const has = (sandbox: { readonly labels: Labels }) =>
          wanted.every((label) =>
            Object.entries(sandbox.labels).some((entry) => entry.join("=") === label),
          );
        answer = { sandboxes: [...sandboxes.keys()].map(view).filter(has).toReversed() };
      }
      return HttpClientResponse.fromWeb(request, Response.json(answer));
    }),
  );
  const layer = BoatTemplateVm.layer.pipe(
    Layer.provide(BoatApi.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(
      Layer.succeed(
        SecretResolver.SecretResolver,
        SecretResolver.SecretResolver.of({
          read: (references) =>
            Effect.succeed(references.map(({ reference }) => secrets.get(reference))),
          invalidate: () => Effect.void,
          label: Effect.succeed,
        }),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest({ boat: { apiKey: "boat_key" } })),
    Layer.provide(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make(SERVER)),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3_BOAT_LABELS: "t3boat=dev",
          T3_BOAT_SERVER_VERSION: VERSION,
        }),
      ),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-boat-template-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { sandboxes, commandEnvs, secrets, layer };
};

/** The first state with this status that a new subscriber sees. */
const firstState = Effect.fnUntraced(function* (status: BoatTemplate["status"]) {
  const { changes } = yield* BoatTemplateVm.BoatTemplateVm;
  return Option.getOrThrow(
    yield* changes.pipe(
      Stream.filter((state) => state.status === status),
      Stream.runHead,
    ),
  );
});

it.effect(
  "two clicks build one template, which replaces older ones and spares everyone else's",
  () =>
    Effect.gen(function* () {
      const running = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<BoatApi.BoatCommandResult>();
      const spared: Readonly<Record<string, FakeSandbox>> = {
        "newer version": { labels: template({ "t3.version": "0.1.18-boat.3" }) },
        "built elsewhere": { labels: template({ "t3.building": "server-2" }) },
        "other labels": { labels: template({ team: "other" }) },
        "a teammate's": { labels: NEW_TEMPLATE, access: "use" },
        "thread VM with the labels of a template": {
          labels: NEW_TEMPLATE,
          variables: [BoatTemplateVm.TEMPLATE_VARIABLE, "T3_BOAT_VM"],
        },
      };
      const boat = withBoat({ outdated: { labels: OUTDATED }, ...spared }, () =>
        Deferred.succeed(running, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      );
      yield* Effect.gen(function* () {
        const { setUp, find } = yield* BoatTemplateVm.BoatTemplateVm;
        yield* setUp();
        yield* Deferred.await(running);
        assert.strictEqual(
          boat.commandEnvs[0]?.["T3_RELEASES_URL"],
          "https://github.com/ashx-j/t3-boat/releases/download",
        );
        assert.match(boat.commandEnvs[0]?.["T3_TEXT_MODEL"] ?? "", /"instanceId":"claudeAgent"/);
        yield* setUp();
        assert.deepEqual((yield* Effect.flip(find)).failure, { reason: "template-outdated" });
        assert.deepEqual(boat.sandboxes.get("new-1")?.labels, {
          ...NEW_TEMPLATE,
          "t3.building": SERVER,
        });
        yield* Deferred.succeed(finish, installed);
        assert.deepEqual(yield* firstState("ready"), {
          status: "ready",
          version: VERSION,
          outdated: false,
        });
        assert.deepEqual(yield* find, { sandboxId: "new-1", environment: "base" });
        assert.deepEqual(Object.fromEntries(boat.sandboxes), {
          ...spared,
          "new-1": {
            labels: NEW_TEMPLATE,
            ...STOPPED,
            variables: [BoatTemplateVm.TEMPLATE_VARIABLE],
          },
        });
      }).pipe(Effect.provide(boat.layer));
    }),
);

it.effect("takes no sandbox for the template that lacks its variable", () => {
  const boat = withBoat({
    current: { labels: NEW_TEMPLATE },
    // Another sandbox of the account that took over the labels.
    unmarked: { labels: NEW_TEMPLATE, variables: [] },
  });
  return Effect.gen(function* () {
    const { find, read } = yield* BoatTemplateVm.BoatTemplateVm;
    assert.include(yield* find, { sandboxId: "current" });
    boat.sandboxes.delete("current");
    assert.deepEqual(yield* read, { status: "missing" });
    assert.deepEqual((yield* Effect.flip(find)).failure, { reason: "template-missing" });
  }).pipe(Effect.provide(boat.layer));
});

it.effect("a failed build deletes its VM only, and stays in view until the key is removed", () => {
  const boat = withBoat({ outdated: { labels: OUTDATED } }, () =>
    Effect.succeed({ ...installed, stderr: "noise\nNo space left.\n", exitCode: 1 }),
  );
  return Effect.gen(function* () {
    const template = yield* BoatTemplateVm.BoatTemplateVm;
    yield* template.setUp();
    const failed = yield* firstState("failed");
    assert.deepEqual(failed, {
      status: "failed",
      failure: { reason: "install-failed", message: "No space left." },
    });
    assert.deepEqual([...boat.sandboxes.keys()], ["outdated"]);
    assert.deepEqual(yield* template.read, failed);
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
      boat: { apiKey: "" },
    });
    assert.deepEqual(yield* template.read, { status: "no-key" });
  }).pipe(Effect.provide(boat.layer));
});

it.effect("setting up again keeps the current template until a new one is ready", () => {
  const results = [{ ...installed, exitCode: 1 }, installed];
  const boat = withBoat({ current: { labels: NEW_TEMPLATE } }, () =>
    Effect.sync(() => results.shift()!),
  );
  return Effect.gen(function* () {
    const { agentSource, setAgentSource, setUp } = yield* BoatTemplateVm.BoatTemplateVm;
    yield* setUp();
    yield* firstState("ready");
    yield* setAgentSource({ enabled: true });
    assert.deepEqual([...boat.sandboxes.keys()], ["current"]);
    yield* setUp({ again: true });
    assert.include(yield* firstState("building"), { replacesUsable: true });
    const kept = yield* firstState("ready");
    assert.nestedPropertyVal(kept, "replaceFailure.reason", "install-failed");
    assert.deepEqual([...boat.sandboxes.keys()], ["current"]);
    yield* setUp({ again: true });
    assert.notProperty(yield* firstState("ready"), "replaceFailure");
    assert.deepEqual([...boat.sandboxes.keys()], ["new-2"]);
    const { "t3.agent-source-id": agreement, ...labels } = boat.sandboxes.get("new-2")!.labels;
    assert.deepEqual(labels, { ...NEW_TEMPLATE, "t3.agent-source": SERVER });
    assert.isNotEmpty(agreement);
    assert.strictEqual(yield* agentSource, SERVER);
  }).pipe(Effect.provide(boat.layer));
});

it.effect("runs the user's commands at each setup, and says when they changed since", () => {
  const ran: Array<string> = [];
  const boat = withBoat({ current: { labels: NEW_TEMPLATE } }, (command) =>
    Effect.sync(() => {
      if (command === undefined) return installed;
      ran.push(command);
      return command === "tpyo"
        ? {
            ...ranCommand,
            stdout: "10%\r100%\nbash: \u202etpyo\u0007: command not found\nlogout\n",
            exitCode: 127,
          }
        : ranCommand;
    }),
  );
  return Effect.gen(function* () {
    const { changesWithCommands, find, read, setUp } = yield* BoatTemplateVm.BoatTemplateVm;
    const { updateSettings } = yield* ServerSettings.ServerSettingsService;
    assert.notProperty(yield* read, "setupCommandsChanged");
    yield* updateSettings({ boat: { setupCommands: "one\n\n  tpyo\nthree" } });
    assert.include(yield* read, { status: "ready", setupCommandsChanged: true });

    yield* setUp({ again: true });
    const kept = yield* firstState("ready");
    // Everybody else sees no text of the command, whose output can hold a secret.
    assert.deepInclude(kept, {
      setupCommandsChanged: true,
      replaceFailure: { reason: "command-failed", exitCode: 127 },
    });
    assert.deepInclude(Option.getOrThrow(yield* Stream.runHead(changesWithCommands)), {
      replaceFailure: {
        reason: "command-failed",
        command: "tpyo",
        output: "100%\nbash: tpyo: command not found",
        exitCode: 127,
      },
    });
    assert.deepEqual(ran, ["one", "tpyo"]);
    assert.include(yield* find, { sandboxId: "current" });
    assert.deepEqual(yield* read, kept);

    yield* updateSettings({ boat: { setupCommands: "one\ntwo" } });
    yield* setUp({ again: true });
    assert.deepEqual(yield* firstState("ready"), {
      status: "ready",
      version: VERSION,
      outdated: false,
    });
    assert.deepEqual(ran.slice(2), ["one", "two"]);
    assert.include(yield* find, { sandboxId: "new-2" });
    yield* updateSettings({ boat: { setupCommands: "" } });
    assert.include(yield* read, { setupCommandsChanged: true });
  }).pipe(Effect.provide(boat.layer));
});

it.effect("keeps the old template when the setup commands broke the new one", () => {
  let found = "T3 Code already has an identity.";
  let result = ranCommand;
  const boat = withBoat(
    { current: { labels: NEW_TEMPLATE } },
    (command) => Effect.succeed(command === undefined ? installed : result),
    () => found,
  );
  return Effect.gen(function* () {
    const { setUp } = yield* BoatTemplateVm.BoatTemplateVm;
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
      boat: { setupCommands: "one" },
    });
    const failure = Effect.gen(function* () {
      yield* setUp({ again: true });
      const template = yield* firstState("ready");
      assert.deepEqual([...boat.sandboxes.keys()], ["current"]);
      return template.status === "ready" ? template.replaceFailure : undefined;
    });
    assert.deepEqual(yield* failure, { reason: "install-failed", message: found });
    // The login shell ended before the command, with a code that looks like success.
    found = "ok";
    result = installed;
    assert.include(yield* failure, { reason: "install-failed" });
  }).pipe(Effect.provide(boat.layer));
});

it.effect("is the source of the agent files only while its own user wants that", () => {
  const boat = withBoat({ current: { labels: template({ "t3.agent-source": SERVER }) } });
  return Effect.gen(function* () {
    const { agentSource, endAgentSource, read, setAgentSource } =
      yield* BoatTemplateVm.BoatTemplateVm;
    const { updateSettings } = yield* ServerSettings.ServerSettingsService;
    // Everybody with access to the Boat account can set the label.
    assert.isNull(yield* agentSource);
    assert.notProperty(yield* read, "agentSource");
    yield* setAgentSource({ enabled: true });
    assert.strictEqual(yield* agentSource, SERVER);
    yield* updateSettings({ boat: { apiKey: "boat_other" } });
    assert.isNull(yield* agentSource);
    yield* updateSettings({ boat: { apiKey: "boat_key" } });
    assert.isNull(yield* agentSource);
    assert.include(yield* read, { agentSourceEnded: "key-changed" });

    // The user removed the key. The label stays, and the same key does not make it count again.
    yield* setAgentSource({ enabled: true });
    yield* endAgentSource;
    assert.isNull(yield* agentSource);
    assert.notProperty(yield* read, "agentSourceEnded");

    // Another server became the source while this one was off, and somebody set the label back.
    yield* setAgentSource({ enabled: true });
    const { labels } = boat.sandboxes.get("current")!;
    boat.sandboxes.set("current", { labels: { ...labels, "t3.agent-source-id": "another" } });
    assert.isNull(yield* agentSource);
    assert.include(yield* read, { agentSourceEnded: "changed-elsewhere" });
    yield* setAgentSource({ enabled: false });
    assert.notProperty(yield* read, "agentSourceEnded");

    const key = { provider: SecretProviderId.make("vault"), reference: "boat-key" };
    boat.secrets.set(key.reference, "boat_key");
    yield* updateSettings({ boat: { apiKey: key } });
    yield* setAgentSource({ enabled: true });
    assert.strictEqual(yield* agentSource, SERVER);
    boat.secrets.set(key.reference, "boat_other");
    assert.isNull(yield* agentSource);

    // Without a template the label is gone, and only the agreement here is left to end.
    boat.secrets.set(key.reference, "boat_key");
    yield* setAgentSource({ enabled: true });
    boat.sandboxes.clear();
    assert.isUndefined(yield* agentSource);
    yield* setAgentSource({ enabled: false });
    assert.isNull(yield* agentSource);
  }).pipe(Effect.provide(boat.layer));
});

it.effect("a look deletes the VM of a build that a restart cut short, and starts nothing", () => {
  const boat = withBoat({ leftover: { labels: template({ "t3.building": SERVER }) } });
  return Effect.gen(function* () {
    const template = yield* BoatTemplateVm.BoatTemplateVm;
    assert.deepEqual(yield* template.read, { status: "missing" });
    assert.deepEqual([...boat.sandboxes.keys()], []);
  }).pipe(Effect.provide(boat.layer));
});

const STUBS = {
  sudo: `[ "$2" != tee ] || cat >"$HOME/policy.json"`,
  claude: "echo from Boat",
  codex: "exit 0",
  // Answers the check of the release, and downloads an installer that installs the `t3` below.
  curl: `case "$*" in *http_code*) printf 200 ;; *) cp "$STUBS/installer" "\${@: -1}" ;; esac`,
  // The real one downloads from upstream, which has no build of this fork, unless it is told where.
  installer: `[ "$T3CODE_RELEASE_BASE_URL/$T3CODE_VERSION" = "https://example.invalid/releases/${VERSION}" ] && cp "$STUBS/installed-t3" "$HOME/.local/bin/t3"`,
  "installed-t3": `[ -s "$HOME/.config/systemd/user/t3code.service.d/boat.conf" ] && [ -s "$HOME/.t3/service.env" ]`,
  systemctl: `case "$*" in *is-enabled*) echo enabled ;; *Result*) echo "$SERVICE_RESULT" ;; esac`,
  // The start condition waits 20 seconds for Boat's variables.
  sleep: "exit 0",
};

const isServerSettings = Schema.is(Schema.toEncoded(ServerSettingsSchema));

it.layer(NodeServices.layer)("setUpTemplate.raw.sh", (it) => {
  const runBash = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(ChildProcess.make("bash", args, { env, extendEnv: false }));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exitCode: Number(exitCode) };
  });
  const setUp = Effect.fnUntraced(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "boat-template-" });
    const home = path.join(root, "home");
    const stubs = path.join(root, "stubs");
    yield* fs.makeDirectory(path.join(home, ".local/bin"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "run"));
    yield* fs.makeDirectory(stubs);
    for (const [name, body] of Object.entries(STUBS)) {
      yield* fs.writeFileString(path.join(stubs, name), `#!/usr/bin/env bash\n${body}\n`, {
        mode: 0o755,
      });
    }
    const variablesFile = path.join(root, "env.sh");
    const env = {
      PATH: `${stubs}:/usr/bin:/bin`,
      HOME: home,
      XDG_RUNTIME_DIR: path.join(root, "run"),
      STUBS: stubs,
      SERVICE_RESULT: "exec-condition",
      T3_VERSION: VERSION,
      T3_CHECKSUMS_URL: "https://example.invalid/checksums",
      T3_INSTALL_URL: "https://example.invalid/install.sh",
      T3_RELEASES_URL: "https://example.invalid/releases",
      T3_TEXT_MODEL: '{ "instanceId": "claudeAgent", "model": "claude-haiku-5-5" }',
    };
    const script = rawAsset("boat/setUpTemplate.raw.sh").replaceAll(
      "/run/ascii-secrets/env.sh",
      variablesFile,
    );
    return { home, env, variablesFile, ...(yield* runBash(["-c", script], env)) };
  });

  it.effect("a setup command finds what the one before it put on the PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "boat-commands-" });
      // As on the VM, where the lines of an installer count only for an interactive shell.
      yield* fs.writeFileString(`${home}/.bashrc`, "case $- in *i*) ;; *) return ;; esac\n");
      yield* fs.writeFileString(`${home}/.profile`, ". ~/.bashrc\n");
      const runCommand = (command: string) =>
        runBash(["-c", 'printf %s "$COMMAND" | bash -c "$RUN"'], {
          HOME: home,
          PATH: process.env["PATH"] ?? "",
          COMMAND: command,
          RUN: RUN_SETUP_COMMAND,
        });
      const run = Effect.fnUntraced(function* (command: string) {
        const { exitCode, stderr } = yield* runCommand(command);
        assert.strictEqual(stderr, `${SETUP_COMMAND_STARTED}\n`);
        return exitCode;
      });
      const tool = "$HOME/tools/my-tool";
      const install = `mkdir "$HOME/tools"; printf '#!/bin/sh\\n' >"${tool}"; chmod +x "${tool}"`;
      assert.strictEqual(
        yield* run(`${install}; echo 'PATH="$HOME/tools:$PATH"' >>"$HOME/.bashrc"`),
        0,
      );
      assert.strictEqual(yield* run("my-tool"), 0);
      // A download that fails.
      assert.notStrictEqual(yield* run("false | sh"), 0);
      // Only the command itself says that it ran.
      yield* fs.writeFileString(`${home}/.profile`, "exit 0\n");
      assert.deepInclude(yield* runCommand("true"), { exitCode: 0, stderr: "" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves a service that waits for a thread, and settings and a policy that T3 can read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { home, stderr, exitCode } = yield* setUp();
        assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: "" });
        const settings = JSON.parse(yield* fs.readFileString(`${home}/.t3/userdata/settings.json`));
        assert.isTrue(isServerSettings(settings));
        assert.equal(
          settings.providerInstances.claudeAgent.config.binaryPath,
          `${home}/.t3/boat/claude`,
        );
        assert.equal(settings.textGenerationModelSelection.instanceId, "claudeAgent");
        // A server does not start with a policy that it cannot read.
        const policy = yield* readManagedPolicyFile(`${home}/policy.json`);
        assert.deepStrictEqual(policy?.limits, { connect: false });
      }),
  );

  it.effect("starts Boat's Claude and the user's Codex when T3's PATH has others", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home } = yield* setUp();
      yield* fs.makeDirectory(`${home}/other`);
      const start = Effect.fnUntraced(function* (agent: string) {
        yield* fs.writeFileString(`${home}/other/${agent}`, "#!/bin/sh\necho other\n", {
          mode: 0o755,
        });
        const { stdout } = yield* runBash(["-c", `"$HOME/.t3/boat/${agent}"`], {
          HOME: home,
          PATH: `${home}/other:/usr/bin:/bin`,
        });
        return stdout.trim();
      });
      assert.strictEqual(yield* start("claude"), "from Boat");
      assert.strictEqual(yield* start("codex"), "other");
    }),
  );

  it.effect("the last look finds what setup commands broke", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, env, exitCode } = yield* setUp();
      assert.strictEqual(exitCode, 0);
      const variables = "export ASCII_API_URL=http://boat.test\n";
      const look = Effect.fnUntraced(function* (profile: string, serviceResult = "exec-condition") {
        yield* fs.writeFileString(`${home}/.profile`, profile);
        const { stdout } = yield* runBash(["-c", rawAsset("boat/checkTemplate.raw.sh")], {
          ...env,
          SERVICE_RESULT: serviceResult,
        });
        return stdout.trim();
      });
      assert.strictEqual(yield* look(variables), "t3-check:ok");
      assert.include(yield* look(""), "lost Boat's variables");
      assert.include(yield* look(`${variables}exit 0\n`), "ends before it runs a command");
      assert.include(yield* look(variables, "success"), "ran on the template");
      yield* fs.writeFileString(`${home}/.t3/userdata/environment-id`, "one\n");
      assert.include(yield* look(variables), "already has an identity");
    }),
  );

  it.effect("lets the service start only on a fork that was made for a thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, env, variablesFile } = yield* setUp();
      const starts = Effect.map(
        runBash([`${home}/.t3/boat/start-condition`], env),
        ({ exitCode }) => exitCode === 0,
      );
      yield* fs.writeFileString(variablesFile, "export T3_BOAT_VM=request\n");
      assert.isFalse(yield* starts, "on the template");
      // A fork has an empty runtime folder.
      yield* fs.remove(`${env.XDG_RUNTIME_DIR}/t3-template`);
      assert.isTrue(yield* starts, "on a fork with a request");
      yield* fs.writeFileString(variablesFile, "export OTHER=1\n");
      assert.isFalse(yield* starts, "on a fork without one");
    }),
  );
});
