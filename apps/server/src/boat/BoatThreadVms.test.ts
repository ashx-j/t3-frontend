import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVm } from "@t3tools/contracts/boat/threadVm";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as BoatThreadVmTimers from "./BoatThreadVmTimers.ts";
import type { ThreadVmRecord } from "./ThreadVmRecord.ts";
import { decodeThreadVmRequest } from "./ThreadVmRequest.ts";

const PROJECT = ProjectId.make("project-1");
const PAIRING_CODE = "PA1RCODE";
const AUTHOR = { name: "Someone", email: "someone@example.test" };
const TOKEN = "s3ss10n-token";
const vm = (name: string) => EnvironmentId.make(name);
const input = (name: string) => ({ environmentId: vm(name), projectId: PROJECT });

/** A project in a folder of a checkout of a fork, whose `origin` is an SSH address. */
const layerProject = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const runner = yield* ProcessRunner.ProcessRunner;
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-thread-vms-" });
    const git = (...args: ReadonlyArray<string>) =>
      runner.run({ command: "git", args: ["-C", checkout, ...args] });
    yield* git("init");
    yield* git("remote", "add", "origin", "git@github.com:Me/App.git");
    yield* git("config", "user.name", AUTHOR.name);
    yield* git("config", "user.email", AUTHOR.email);
    yield* git("remote", "add", "upstream", "https://github.com/Upstream/App.git");
    const workspaceRoot = path.join(checkout, "packages/web");
    yield* fs.makeDirectory(workspaceRoot, { recursive: true });
    yield* projects.create({
      commandId: CommandId.make("create-project"),
      projectId: PROJECT,
      title: "Web app",
      workspaceRoot,
    });
  }),
).pipe(Layer.provide(ProcessRunner.layer), Layer.provideMerge(makeMcpTestBaseLayer()));

type ResumeInput = Parameters<BoatApi.BoatApi["Service"]["resumeSandbox"]>[0];
type Fork = Parameters<BoatApi.BoatApi["Service"]["forkSandbox"]>[0];

interface FakeVm {
  readonly fork: Fork;
  state: string;
  /** Whether T3 Code on it answers. */
  serving: boolean;
  record: Partial<ThreadVmRecord>;
  /** In place of the pairing link that it was asked for. */
  pairUrl?: string;
  /** Runs a sign-in as the VM's shell would, in place of a fixed answer. */
  shell?: (command: string) => Effect.Effect<string>;
  /** What the VM itself set. */
  labels?: Readonly<Record<string, string>>;
  isDeleted?: boolean;
  stoppedAt?: string;
  /** Boat takes a resume and never starts the VM. */
  ignoresResume?: boolean;
  /** Boat does not say which variables it has. */
  hidesVariables?: boolean;
  /** Boat's answer to a delete with a key that did not create it. */
  isOfAnotherKey?: boolean;
  /** It stops right after the next look at the list. */
  stopsAfterList?: boolean;
  readonly commands: Array<string>;
  handOvers: number;
  /** For each hand-over of settings, whether it was for the project that the VM was forked for. */
  readonly settings: Array<
    Parameters<AgentFiles.AgentFiles["Service"]["handOverSettings"]>[0]["projectScope"]
  >;
}

/**
 * Boat and its VMs in memory. `onServerStart` is what T3 Code on a VM does each time it starts. A
 * new layer over the same `sandboxes` is a restarted server.
 */
const fakeBoat = (options: {
  readonly onServerStart: (sandbox: FakeVm, starts: number) => void;
  /** The Boat environment of the template. Boat no longer knows `deleted`. */
  readonly environment?: string;
  /** Runs once the new VM is there, before Boat's answer to the fork. */
  readonly beforeForkAnswer?: Effect.Effect<void>;
  /** The server's `T3_BOAT_LABELS`. */
  readonly labels?: string;
  readonly autoStopMinutes?: string;
}) => {
  const sandboxes = new Map<string, FakeVm>();
  const calls = { lists: 0, resumes: new Array<ResumeInput>() };
  const starts = new Map<string, number>();
  const startServer = (id: string) => {
    const count = (starts.get(id) ?? 0) + 1;
    starts.set(id, count);
    options.onServerStart(sandboxes.get(id)!, count);
  };
  const environmentOf = (sandbox: FakeVm) => sandbox.fork.labels!["t3.environment"]!;
  const describeVm = (id: string): BoatApi.BoatSandbox => ({
    id,
    name: null,
    state: sandboxes.get(id)!.state,
    labels: { ...sandboxes.get(id)!.fork.labels, ...sandboxes.get(id)!.labels },
    url: `https://${id}.on.boat.dev`,
    subdomain: id,
    archiveAfter: null,
    stoppedAt: sandboxes.get(id)!.stoppedAt ?? null,
    snapshotCompletedAt: null,
    dataExpiredAt: sandboxes.get(id)!.isDeleted ? "2026-01-01T00:00:00.000Z" : null,
    error: null,
    stop: null,
    access: "owner",
    environment: "base",
    variables: sandboxes.get(id)!.hidesVariables
      ? null
      : Object.keys(sandboxes.get(id)!.fork.env ?? {}),
  });
  const boat = BoatApi.BoatApi.of({
    limits: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    createSandbox: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    getStop: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    stopSandbox: ({ sandboxId }) =>
      Effect.sync(() => {
        sandboxes.get(sandboxId)!.state = "archived";
      }),
    deleteSandbox: (id) =>
      sandboxes.get(id)?.isOfAnotherKey
        ? Effect.fail(
            new BoatApi.BoatKeyNotAllowedError({
              operation: "deleteSandbox",
              code: "api_key_action_forbidden",
              actions: ["sandbox.delete-own"],
            }),
          )
        : Effect.sync(() => void sandboxes.delete(id)),
    listSandboxes: (labels) =>
      Effect.sync(() => {
        calls.lists++;
        const listed = [...sandboxes.keys()]
          .map(describeVm)
          .filter((sandbox) =>
            Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value),
          );
        for (const sandbox of sandboxes.values()) {
          if (sandbox.stopsAfterList) sandbox.state = "archived";
          delete sandbox.stopsAfterList;
        }
        return listed;
      }),
    getSandbox: (id) => Effect.sync(() => describeVm(id)),
    forkSandbox: (fork) =>
      Effect.gen(function* () {
        if (fork.environment === "deleted") {
          return yield* new BoatApi.BoatRequestRejectedError({
            operation: "forkSandbox",
            status: 400,
            code: "unknown_environment",
          });
        }
        const id = `box-${sandboxes.size + 1}`;
        sandboxes.set(id, {
          fork,
          state: "ready",
          serving: false,
          record: {},
          commands: [],
          handOvers: 0,
          settings: [],
        });
        startServer(id);
        yield* options.beforeForkAnswer ?? Effect.void;
        return { id };
      }),
    updateSandbox: () => Effect.void,
    latestSnapshot: () => Effect.succeed(null),
    readSnapshotFile: () => Stream.empty,
    resumeSandbox: (input) =>
      Effect.gen(function* () {
        const sandbox = sandboxes.get(input.sandboxId)!;
        if (sandbox.state === "archiving") {
          return yield* new BoatApi.BoatConflictError({
            operation: "resumeSandbox",
            code: "sandbox_stopping",
            retryAfterSeconds: 5,
          });
        }
        calls.resumes.push(input);
        if (sandbox.ignoresResume) return;
        sandbox.state = "ready";
        startServer(input.sandboxId);
      }),
    runCommand: ({ sandboxId, command }) =>
      Effect.gen(function* () {
        const sandbox = sandboxes.get(sandboxId)!;
        if (sandbox.state === "archived") {
          return yield* new BoatApi.BoatConflictError({
            operation: "runCommand",
            code: "sandbox_not_ready",
            retryAfterSeconds: null,
          });
        }
        const answer = (stdout: string) => ({ stdout, stderr: "", exitCode: 0, timedOut: false });
        if (command.startsWith("cat ")) {
          return answer(
            JSON.stringify({
              version: 1,
              environmentId: environmentOf(sandbox),
              phase: "cloning",
              reason: null,
              projectId: PROJECT,
              workspacePath: null,
              hosted: true,
              updatedAt: `start ${starts.get(sandboxId)}`,
              ...sandbox.record,
            }),
          );
        }
        sandbox.commands.push(command);
        if (command.endsWith("service restart")) startServer(sandboxId);
        if (command.includes("auth pairing create")) {
          const baseUrl = /--base-url '([^']+)'/.exec(command)![1];
          const pairUrl = sandbox.pairUrl ?? `${baseUrl}/pair#token=${PAIRING_CODE}`;
          return answer(JSON.stringify({ pairUrl }));
        }
        if (command.includes("auth session issue")) {
          if (sandbox.shell !== undefined) return answer(yield* sandbox.shell(command));
          return answer(`main\n${JSON.stringify({ sessionId: "session-1", token: TOKEN })}`);
        }
        return answer("");
      }),
  });
  const http = HttpClient.make((request) => {
    const id = /^https:\/\/(.+)-3773\.on\.boat\.dev\/\.well-known\/t3\/environment$/.exec(
      request.url,
    )?.[1];
    const sandbox = id === undefined ? undefined : sandboxes.get(id);
    return sandbox?.serving && sandbox.state === "ready"
      ? Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ environmentId: environmentOf(sandbox) }),
          ),
        )
      : Effect.never;
  });
  const layer = BoatThreadVms.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(BoatApi.BoatApi, boat),
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(AgentFiles.AgentFiles, {
          report: () => Effect.never,
          handOver: ({ sandboxId }) =>
            Effect.sync(() => {
              sandboxes.get(sandboxId)!.handOvers++;
            }),
          needsSettings: () => Effect.succeed(false),
          handOverSettings: ({ sandboxId, projectScope }) =>
            Effect.sync(() => void sandboxes.get(sandboxId)!.settings.push(projectScope)),
          problems: Stream.empty,
          forget: () => Effect.void,
        }),
        Layer.succeed(BoatTemplateVm.BoatTemplateVm, {
          changes: Stream.empty,
          changesWithCommands: Stream.empty,
          read: Effect.succeed({ status: "checking" as const }),
          setUp: () => Effect.void,
          agentSource: Effect.succeed(null),
          lastAgentSource: Effect.succeed(null),
          setAgentSource: () => Effect.void,
          endAgentSource: Effect.void,
          find: Effect.succeed({
            sandboxId: "box-template",
            environment: options.environment ?? "base",
          }),
        }),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3_BOAT_LABELS: options.labels ?? "t3boat=dev",
            ...(options.autoStopMinutes && {
              T3_BOAT_VM_AUTO_STOP_MINUTES: options.autoStopMinutes,
            }),
          }),
        ),
      ),
    ),
  );
  return { sandboxes, calls, layer };
};

const becomesReady = (sandbox: FakeVm) => {
  sandbox.serving = true;
  sandbox.record = { phase: "ready", workspacePath: "/home/vm/app" };
};

type State = BoatThreadVm["state"];
const awaitState = (name: string, matches: (state: State) => boolean) =>
  Effect.gen(function* () {
    const { changes } = yield* BoatThreadVms.BoatThreadVms;
    const found = yield* changes.pipe(
      Stream.map((vms) => vms.find(({ environmentId }) => environmentId === name)?.state),
      Stream.filter((state) => state !== undefined && matches(state)),
      Stream.runHead,
    );
    return Option.getOrThrow(found);
  });
const awaitPhase = (name: string, phase: State["phase"]) =>
  awaitState(name, (state) => state.phase === phase);
/** Until then a start reads the project with a real Git, whose time limit is on the test clock. */
const awaitProjectRead = (name: string) => awaitState(name, (state) => state.phase !== "starting");

/** Lets `effect` run while the clock moves by `minutes`, and gives its result. */
const within = <A, E, R>(minutes: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect, { startImmediately: true });
    yield* TestClock.adjust(`${minutes} minutes`);
    return yield* Fiber.join(fiber);
  });

it.layer(layerProject)("BoatThreadVms", (it) => {
  it.effect(
    "gives a sender the address before boot and wakes after a registration conflict",
    () => {
      const { sandboxes, calls, layer } = fakeBoat({
        autoStopMinutes: "30",
        onServerStart: (box, count) => {
          if (count > 1) becomesReady(box);
        },
      });
      return Effect.gen(function* () {
        const vms = yield* BoatThreadVms.BoatThreadVms;
        const transfer = yield* vms.transferVm(input("vm-1"));
        assert.equal(transfer.address, "https://box-1-3773.on.boat.dev");
        const box = sandboxes.get("box-1")!;
        assert.equal(box.fork.ttlSeconds, 1800);
        assert.equal(
          (yield* decodeThreadVmRequest(box.fork.env!.T3_BOAT_VM!)).autoStopSeconds,
          1800,
        );
        assert.isFalse(box.serving);
        becomesReady(box);
        yield* within(1, transfer.ready);
        box.state = "archived";
        assert.isNull(yield* within(1, transfer.run("register")));
        assert.lengthOf(calls.resumes, 1);
        assert.equal((yield* transfer.run("register"))?.exitCode, 0);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("starts a VM when the template's Boat environment was deleted", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady, environment: "deleted" });
    return Effect.gen(function* () {
      const threadVms = yield* BoatThreadVms.BoatThreadVms;
      yield* threadVms.start(input("vm-1"));
      yield* awaitProjectRead("vm-1");
      yield* within(1, awaitPhase("vm-1", "ready"));
      assert.strictEqual(sandboxes.size, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "forks one VM for repeated starts, for the repository that this checkout pushes to",
    () => {
      const { sandboxes, layer } = fakeBoat({
        onServerStart: becomesReady,
      });
      return Effect.gen(function* () {
        const threadVms = yield* BoatThreadVms.BoatThreadVms;
        yield* Effect.all([threadVms.start(input("vm-1")), threadVms.start(input("vm-1"))], {
          concurrency: 2,
        });
        yield* awaitProjectRead("vm-1");
        yield* within(1, awaitPhase("vm-1", "ready"));
        yield* threadVms.start(input("vm-1"));
        const { pairingUrl } = yield* threadVms.pair({ environmentId: vm("vm-1"), repairs: true });
        assert.strictEqual(pairingUrl, `https://box-1-3773.on.boat.dev/pair#token=${PAIRING_CODE}`);

        assert.strictEqual(sandboxes.size, 1);
        const { env, ...fork } = sandboxes.get("box-1")!.fork;
        const { "t3.version": _version, ...labels } = fork.labels!;
        assert.deepStrictEqual(
          { ...fork, labels },
          {
            sourceId: "box-template",
            environment: "base",
            idempotencyKey: "vm-1:default",
            size: "default",
            ttlSeconds: 3600,
            labels: {
              t3boat: "dev",
              "t3.role": "thread",
              "t3.environment": "vm-1",
              "t3.repository": "Me/App",
            },
          },
        );
        assert.deepStrictEqual(yield* decodeThreadVmRequest(env!.T3_BOAT_VM!), {
          version: 1,
          environmentId: vm("vm-1"),
          project: {
            id: PROJECT,
            title: "Web app",
            environmentId: vm("env-local"),
            source: "github",
            repositoryUrl: "https://github.com/Me/App",
            subdirectory: "packages/web",
            scripts: [],
          },
          author: AUTHOR,
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps a foreign project separate at fork, delivery and wake", () => {
    const projectId = ProjectId.make("foreign");
    const { sandboxes, layer } = fakeBoat({
      onServerStart: (sandbox) => {
        becomesReady(sandbox);
        sandbox.record = { ...sandbox.record, projectId };
      },
    });
    const project = {
      source: "github" as const,
      environmentId: vm("elsewhere"),
      title: "Other",
      repositoryUrl: "https://github.com/owner/other",
      subdirectory: "packages/web",
      scripts: [
        {
          id: "run",
          name: "Run",
          command: "echo hello",
          icon: "play" as const,
          runOnWorktreeCreate: true,
        },
      ],
    };
    const external = { ...input("vm-1"), project, projectId };
    return Effect.gen(function* () {
      const { ready, start, signIn, wake } = yield* BoatThreadVms.BoatThreadVms;
      const collision = yield* Effect.flip(ready({ ...input("vm-1"), project }));
      assert.strictEqual(collision.failure.reason, "project-failed");
      assert.strictEqual(sandboxes.size, 0);
      yield* start(external);
      yield* awaitProjectRead("vm-1");
      yield* within(1, ready(external));
      const sandbox = sandboxes.get("box-1")!;
      const request = yield* decodeThreadVmRequest(sandbox.fork.env!.T3_BOAT_VM!);
      assert.deepStrictEqual(request.project, { id: projectId, ...project });
      assert.notDeepEqual(request.author, AUTHOR);
      const refused = yield* signIn({
        ...external,
        project: { ...project, subdirectory: "elsewhere" },
        repairs: false,
        branch: null,
        ttlMinutes: 5,
      }).pipe(Effect.scoped, Effect.flip);
      assert.strictEqual(refused.failure.reason, "project-failed");
      sandbox.state = "archived";
      yield* within(1, wake({ environmentId: external.environmentId, repairs: true }));
      assert.deepStrictEqual(sandbox.settings, ["external"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("tries again on the same VM after a failure, while another VM hangs", () => {
    const { sandboxes, layer } = fakeBoat({
      onServerStart: (sandbox, starts) => {
        if (sandbox.fork.idempotencyKey === "vm-hangs:default") return;
        sandbox.serving = true;
        sandbox.record =
          starts === 1 ? { phase: "failed", reason: "GitHub refused." } : { phase: "ready" };
      },
    });
    return Effect.gen(function* () {
      const threadVms = yield* BoatThreadVms.BoatThreadVms;
      yield* threadVms.start(input("vm-hangs"));
      yield* threadVms.start(input("vm-1"));
      yield* Effect.all([awaitProjectRead("vm-hangs"), awaitProjectRead("vm-1")]);
      assert.deepStrictEqual(yield* within(0.5, awaitPhase("vm-1", "failed")), {
        phase: "failed",
        failure: { reason: "project-failed", message: "GitHub refused." },
      });
      yield* threadVms.start(input("vm-1"));
      yield* awaitProjectRead("vm-1");
      yield* within(0.5, awaitPhase("vm-1", "ready"));
      assert.strictEqual(sandboxes.size, 2);
      assert.deepStrictEqual(yield* within(3, awaitPhase("vm-hangs", "failed")), {
        phase: "failed",
        failure: { reason: "timed-out" },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses a VM that this server started for another repository before a restart", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    const start = BoatThreadVms.BoatThreadVms.use(({ start }) => start(input("vm-1"))).pipe(
      Effect.andThen(awaitProjectRead("vm-1")),
      Effect.andThen(
        within(
          1,
          awaitState("vm-1", ({ phase }) => phase === "ready" || phase === "failed"),
        ),
      ),
      Effect.provide(layer),
    );
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* start, { phase: "ready" });
      sandboxes.get("box-1")!.labels = { "t3.repository": "Me/Other" };
      assert.deepStrictEqual(yield* start, {
        phase: "failed",
        failure: {
          reason: "project-failed",
          message:
            "This cloud VM was started for Me/Other. Start a new cloud thread for another repository.",
        },
      });
      assert.strictEqual(sandboxes.size, 1);
    });
  });

  it.effect("does not restart a T3 Code that is silent for a minute, so its turns go on", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const threadVms = yield* BoatThreadVms.BoatThreadVms;
      yield* threadVms.start(input("vm-1"));
      yield* awaitProjectRead("vm-1");
      yield* within(1, awaitPhase("vm-1", "ready"));
      const sandbox = sandboxes.get("box-1")!;
      sandbox.serving = false;
      const pairing = yield* Effect.forkChild(
        threadVms.pair({ environmentId: vm("vm-1"), repairs: true }),
        {
          startImmediately: true,
        },
      );
      yield* TestClock.adjust("1 minute");
      sandbox.serving = true;
      yield* within(1, Fiber.join(pairing));
      assert.isTrue(sandbox.commands.some((command) => command.includes("systemctl --user start")));
      assert.isFalse(sandbox.commands.some((command) => command.includes("restart")));
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "wakes a sleeping VM and keeps its link, its sign-in and the user's address out of logs",
    () => {
      const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
      const seen: Array<unknown> = [];
      const logger = Logger.make(({ message, cause }) => void seen.push(message, cause));
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const start = BoatThreadVms.BoatThreadVms.use(({ start }) => start(input("vm-1"))).pipe(
        Effect.andThen(awaitProjectRead("vm-1")),
        Effect.andThen(within(1, awaitPhase("vm-1", "ready"))),
      );
      return Effect.gen(function* () {
        yield* start.pipe(Effect.provide(layer));
        const sandbox = sandboxes.get("box-1")!;
        sandbox.state = "archived";
        const pair = BoatThreadVms.BoatThreadVms.use(({ pair }) =>
          pair({ environmentId: vm("vm-1"), repairs: true }),
        );
        const { pairingUrl } = yield* within(1, pair).pipe(Effect.provide(layer));
        assert.include(pairingUrl, PAIRING_CODE);
        assert.strictEqual(sandbox.state, "ready");

        sandbox.state = "archived";
        const signIn = BoatThreadVms.BoatThreadVms.use(({ signIn, onBoat }) =>
          signIn({
            environmentId: vm("vm-1"),
            projectId: PROJECT,
            repairs: false,
            ttlMinutes: 5,
            branch: null,
          }).pipe(
            Effect.tap(() =>
              onBoat.pipe(
                Stream.filter((list) => list?.sandboxes.get("vm-1")?.state === "ready"),
                Stream.runHead,
              ),
            ),
          ),
        ).pipe(Effect.scoped);
        const { token } = yield* within(1, signIn).pipe(Effect.provide(layer));
        assert.strictEqual(Redacted.value(token), TOKEN);
        assert.include(sandbox.commands.at(-1)!, "auth session revoke 'session-1'");

        assert.isAbove(spans.length, 0);
        // A span also holds the result of its effect, which no exporter writes.
        const exported = spans.map(({ name, attributes, events }) => ({
          name,
          attributes,
          events,
        }));
        const written = NodeUtil.inspect([seen, exported], { depth: 12 });
        assert.notInclude(written, PAIRING_CODE);
        assert.notInclude(written, TOKEN);
        assert.notInclude(written, AUTHOR.email);
      }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])));
    },
  );

  it.effect("signs in with each kind of branch, and leaves a VM that broke alone", () => {
    const { sandboxes, calls, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-sign-in-" });
      const origin = path.join(home, "origin");
      const checkout = path.join(home, "it's a checkout");
      const git = (...args: ReadonlyArray<string>) => runner.run({ command: "git", args });
      yield* git("init", "--quiet", "--initial-branch", "main", origin);
      const commit = ["commit", "--quiet", "--allow-empty", "--message", "first"];
      yield* git("-C", origin, "-c", "user.name=t", "-c", "user.email=t@t.test", ...commit);
      yield* git("-C", origin, "branch", "started-from");
      yield* git("-C", origin, "branch", "on-github");
      yield* git("clone", "--quiet", origin, checkout);
      yield* git("-C", checkout, "switch", "--quiet", "started-from");
      yield* git("-C", origin, "branch", "pushed-later");
      const session = JSON.stringify({ sessionId: "session-1", token: TOKEN }, null, 2);
      yield* fs.makeDirectory(path.join(home, ".local/bin"), { recursive: true });
      const t3 = path.join(home, ".local/bin/t3");
      yield* fs.writeFileString(t3, `#!/bin/sh\necho '${session}'\n`, { mode: 0o755 });

      const threadVms = yield* BoatThreadVms.BoatThreadVms;
      yield* threadVms.start(input("vm-1"));
      yield* awaitProjectRead("vm-1");
      yield* within(1, awaitPhase("vm-1", "ready"));
      const sandbox = sandboxes.get("box-1")!;
      sandbox.record = { ...sandbox.record, workspacePath: checkout };
      sandbox.shell = (command) =>
        runner.run({ command: "bash", args: ["-c", command], env: { HOME: home } }).pipe(
          Effect.map(({ stdout }) => stdout),
          Effect.orDie,
        );
      const signIn = (branch: string | null) =>
        threadVms
          .signIn({
            environmentId: vm("vm-1"),
            projectId: PROJECT,
            repairs: false,
            ttlMinutes: 5,
            branch,
          })
          .pipe(Effect.scoped);
      const branches = [null, "started-from", "on-github", "pushed-later", "nowhere"];
      const sessions = yield* Effect.forEach(branches, signIn);
      assert.deepStrictEqual(
        sessions.map(({ branch }) => branch),
        ["started-from", "started-from", "origin/on-github", "origin/pushed-later", null],
      );
      const revoked = sandbox.commands.filter((command) => command.includes("session revoke"));
      assert.lengthOf(revoked, branches.length);

      sandbox.state = "error";
      assert.strictEqual((yield* Effect.flip(signIn(null))).failure.reason, "vm-failed");
      assert.deepStrictEqual(calls.resumes, []);
    }).pipe(Effect.provide(Layer.merge(layer, ProcessRunner.layer)));
  });

  it.effect("takes only the code from a VM, and no link that two VMs could have written", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const threadVms = yield* BoatThreadVms.BoatThreadVms;
      const pair = threadVms.pair({ environmentId: vm("vm-1"), repairs: true });
      yield* threadVms.start(input("vm-1"));
      yield* awaitProjectRead("vm-1");
      yield* within(1, awaitPhase("vm-1", "ready"));
      const sandbox = sandboxes.get("box-1")!;
      sandbox.pairUrl = `https://box-1-3773.on.boat.dev/pair?host=https://example.com#token=${PAIRING_CODE}`;
      assert.deepStrictEqual(yield* within(1, pair), {
        pairingUrl: `https://box-1-3773.on.boat.dev/pair#token=${PAIRING_CODE}`,
      });
      // Another sandbox of the account can take over the labels, but not the variable of a thread VM.
      sandboxes.set("box-2", { ...sandbox, fork: { ...sandbox.fork, env: {} } });
      yield* within(1, pair);
      sandboxes.set("box-2", { ...sandbox });
      const ambiguous = yield* Effect.flip(within(1, pair));
      assert.deepStrictEqual(ambiguous.failure, { reason: "vm-failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not take a VM for the machine whose id it claims", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const { onBoat, pair, read } = yield* BoatThreadVms.BoatThreadVms;
      yield* startVm("vm-1");
      const sandbox = sandboxes.get("box-1")!;
      sandbox.labels = { "t3.environment": "laptop" };
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* read, []);
      const list = Option.flatten(Option.map(yield* Stream.runHead(onBoat), Option.fromNullishOr));
      assert.deepStrictEqual([...Option.getOrThrow(list).environmentIds], []);
      const before = sandbox.commands.length;
      const refused = yield* Effect.flip(
        within(1, pair({ environmentId: vm("laptop"), repairs: true })),
      );
      assert.deepStrictEqual(refused.failure, { reason: "vm-failed" });
      assert.strictEqual(sandbox.commands.length, before);
    }).pipe(Effect.provide(layer));
  });

  const startVm = Effect.fnUntraced(function* (name: string) {
    const { start } = yield* BoatThreadVms.BoatThreadVms;
    yield* start(input(name));
    yield* awaitProjectRead(name);
    yield* within(1, awaitPhase(name, "ready"));
  });

  it.effect("wakes a VM once for all who ask, after the stop that was under way", () => {
    const { sandboxes, calls, layer } = fakeBoat({
      onServerStart: (sandbox, starts) => {
        becomesReady(sandbox);
        if (starts < 3) return;
        sandbox.record = { ...sandbox.record, projectId: ProjectId.make("somebody-elses") };
      },
    });
    return Effect.gen(function* () {
      const { read, wake } = yield* BoatThreadVms.BoatThreadVms;
      yield* startVm("vm-1");
      const sandbox = sandboxes.get("box-1")!;
      sandbox.state = "archiving";
      const both = yield* Effect.forkChild(
        Effect.all(
          [
            wake({ environmentId: vm("vm-1"), repairs: true }),
            wake({ environmentId: vm("vm-1"), repairs: true }),
          ],
          {
            concurrency: 2,
          },
        ),
      );
      yield* TestClock.adjust("5 minutes");
      assert.deepStrictEqual(yield* read, [
        { environmentId: vm("vm-1"), power: "stopping", wakesAt: null },
      ]);
      sandbox.state = "archived";
      yield* within(1, Fiber.join(both));
      // One at the start, and one because it slept. The wake below finds it asleep too, but stuck.
      assert.strictEqual(sandbox.handOvers, 2);
      yield* wake({ environmentId: vm("vm-1"), repairs: true });
      assert.strictEqual(sandbox.handOvers, 2);
      // Without a length, so that the VM keeps the one it asked for.
      assert.deepStrictEqual(calls.resumes, [{ sandboxId: "box-1" }]);
      assert.deepStrictEqual(yield* read, [
        { environmentId: vm("vm-1"), power: "awake", wakesAt: null },
      ]);

      // It stops between the look at the list and the wake. Its record names another project now.
      sandbox.stopsAfterList = true;
      yield* within(1, wake({ environmentId: vm("vm-1"), repairs: true }));
      assert.strictEqual(sandbox.handOvers, 3);
      assert.deepStrictEqual(sandbox.settings, ["local", "unconfirmed"]);

      // The look at the list finds it while another machine already wakes it.
      sandbox.state = "provisioning";
      const woken = yield* Effect.forkChild(wake({ environmentId: vm("vm-1"), repairs: true }));
      yield* TestClock.adjust("2 seconds");
      sandbox.state = "ready";
      yield* within(1, Fiber.join(woken));
      assert.strictEqual(sandbox.handOvers, 4);

      Object.assign(sandbox, { state: "archived", ignoresResume: true });
      const stuck = yield* Effect.flip(
        within(4, wake({ environmentId: vm("vm-1"), repairs: true })),
      );
      assert.deepStrictEqual(stuck.failure, { reason: "timed-out" });
      assert.strictEqual(calls.resumes.length, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives nothing to a VM that only says itself that it is for this project", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      yield* startVm("vm-1").pipe(Effect.provide(layer));
      const sandbox = sandboxes.get("box-1")!;
      // It was made for another project, and took over the labels and the record of one for this project.
      const env = Object.fromEntries(
        Object.entries(sandbox.fork.env!).filter(([name]) => !name.startsWith("T3_BOAT_PROJECT_")),
      );
      sandboxes.set("box-1", {
        ...sandbox,
        fork: { ...sandbox.fork, env: { ...env, T3_BOAT_PROJECT_OTHER: "1" } },
      });
      yield* Effect.gen(function* () {
        const { ready, signIn } = yield* BoatThreadVms.BoatThreadVms;
        const { commands } = sandboxes.get("box-1")!;
        const before = commands.length;
        const session = yield* signIn({
          environmentId: vm("vm-1"),
          projectId: PROJECT,
          repairs: false,
          ttlMinutes: 5,
          branch: null,
        }).pipe(Effect.scoped, Effect.flip);
        assert.strictEqual(session.failure.reason, "project-failed");
        const started = yield* Effect.flip(ready(input("vm-1")));
        assert.strictEqual(started.failure.reason, "project-failed");
        assert.strictEqual(commands.length, before);
        assert.strictEqual(sandboxes.size, 1);
      }).pipe(Effect.provide(layer));
    });
  });

  it.effect(
    "deletes the VM that was made for a thread, whatever the VMs say about themselves",
    () => {
      const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
      return Effect.gen(function* () {
        const { read, remove } = yield* BoatThreadVms.BoatThreadVms;
        yield* startVm("vm-1");
        yield* startVm("vm-2");
        const made = sandboxes.get("box-1")!;
        const deleteOf = Effect.fnUntraced(function* (name: string) {
          const before = [...sandboxes.keys()];
          const { keptBecause, vm: outcome } = yield* remove(vm(name));
          return [keptBecause ?? outcome, before.filter((id) => !sandboxes.has(id))];
        });

        // A fork without variables of its own gets those of its source, but no label.
        const copy = { ...made, fork: { ...made.fork, labels: {} } };
        sandboxes.set("copy", copy);
        const second = sandboxes.get("box-2")!;
        second.labels = { "t3.environment": "vm-1" };
        assert.deepStrictEqual(yield* deleteOf("vm-1"), ["deleted", ["box-1"]]);
        assert.deepStrictEqual(yield* deleteOf("vm-1"), ["not-certain", []]);
        sandboxes.delete("copy");
        assert.deepStrictEqual(yield* deleteOf("vm-1"), ["not-found", []]);

        sandboxes.set("by-hand", {
          ...made,
          labels: {},
          fork: {
            ...made.fork,
            labels: { "t3.role": "thread", "t3.environment": "vm-4" },
            env: { T3_BOAT_VM: "1" },
          },
        });
        assert.deepStrictEqual(yield* deleteOf("vm-4"), ["not-found", []]);

        const unsure = { ...second, hidesVariables: true };
        sandboxes.set("box-2", unsure);
        const failure = yield* Effect.flip(remove(vm("vm-2")));
        assert.deepStrictEqual(failure.failure, {
          reason: "boat",
          problem: { reason: "unexpected-answer" },
        });
        sandboxes.set("box-2", { ...second, labels: {} });
        assert.isTrue((yield* read).some(({ environmentId }) => environmentId === "vm-2"));
        sandboxes.set("box-2", second);
        assert.deepStrictEqual(yield* deleteOf("vm-2"), ["not-certain", []]);
        sandboxes.set("box-2", { ...second, labels: {} });
        sandboxes.set("twin", { ...second, labels: {} });
        assert.deepStrictEqual(yield* deleteOf("vm-2"), ["not-certain", []]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "never shows or wakes a VM again whose thread is deleted, also when Boat keeps it",
    () => {
      const { sandboxes, calls, layer } = fakeBoat({ onServerStart: becomesReady });
      return Effect.gen(function* () {
        const { read, ready, remove, wake } = yield* BoatThreadVms.BoatThreadVms;
        yield* startVm("vm-1");
        Object.assign(sandboxes.get("box-1")!, { state: "archiving", isOfAnotherKey: true });
        const waking = yield* Effect.forkChild(
          Effect.flip(wake({ environmentId: vm("vm-1"), repairs: true })),
          {
            startImmediately: true,
          },
        );
        const refused = yield* Effect.flip(remove(vm("vm-1"), { onlyWithVm: true }));
        assert.strictEqual(refused.failure.reason, "boat");
        assert.lengthOf(yield* read, 1);
        assert.deepStrictEqual(yield* remove(vm("vm-1")), {
          vm: "kept",
          keptBecause: "key-not-allowed",
        });
        yield* Fiber.join(waking);
        sandboxes.get("box-1")!.state = "archived";
        assert.deepStrictEqual(yield* read, []);
        yield* Effect.flip(wake({ environmentId: vm("vm-1"), repairs: true }));
        yield* Effect.flip(ready(input("vm-1")));
        assert.deepStrictEqual(calls.resumes, []);
        assert.strictEqual(sandboxes.size, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("deletes a VM that Boat is just making, also when it turns up later", () =>
    Effect.gen(function* () {
      const isMade = yield* Deferred.make<void>();
      const answers = yield* Deferred.make<void>();
      const { sandboxes, layer } = fakeBoat({
        onServerStart: becomesReady,
        beforeForkAnswer: Effect.andThen(
          Deferred.succeed(isMade, undefined),
          Deferred.await(answers),
        ),
      });
      yield* Effect.gen(function* () {
        const { read, remove, start } = yield* BoatThreadVms.BoatThreadVms;
        yield* start(input("vm-1"));
        yield* Deferred.await(isMade);
        const late = sandboxes.get("box-1")!;
        const removing = yield* Effect.forkChild(remove(vm("vm-1")), { startImmediately: true });
        yield* Deferred.succeed(answers, undefined);
        assert.strictEqual((yield* Fiber.join(removing)).vm, "deleted");
        assert.strictEqual(sandboxes.size, 0);

        // As after a fork whose answer got lost.
        sandboxes.set("box-late", late);
        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual(yield* read, []);
        yield* Effect.yieldNow;
        assert.strictEqual(sandboxes.size, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads this server's VMs from one list and wakes none", () => {
    const { sandboxes, calls, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const { read, wake, exists } = yield* BoatThreadVms.BoatThreadVms;
      for (const name of ["vm-1", "vm-2", "vm-3", "vm-4", "vm-5", "vm-6"]) yield* startVm(name);
      Object.assign(sandboxes.get("box-1")!, {
        state: "archived",
        labels: { "t3.wake-at": "2026-03-01T08:00:00.000Z" },
        stoppedAt: "2026-03-01T08:09:00.000Z",
      });
      Object.assign(sandboxes.get("box-2")!, { state: "archived", isDeleted: true });
      Object.assign(sandboxes.get("box-3")!, { labels: { "t3.wake-at": "soon" } });
      Object.assign(sandboxes.get("box-4")!, {
        state: "error",
        labels: { "t3.wake-at": "2026-03-01T08:00:00.000Z" },
      });
      // It still ran when its timer was due, and the user stopped it later.
      Object.assign(sandboxes.get("box-5")!, {
        state: "archived",
        labels: { "t3.wake-at": "2026-03-01T08:00:00.000Z" },
        stoppedAt: "2026-03-01T08:11:00.000Z",
      });
      Object.assign(sandboxes.get("box-6")!, { labels: { t3boat: "other" } });
      yield* TestClock.adjust("1 minute");
      calls.lists = 0;
      const [vms] = yield* Effect.all([read, read], { concurrency: 2 });
      assert.deepStrictEqual(vms, [
        { environmentId: vm("vm-1"), power: "asleep", wakesAt: "2026-03-01T08:00:00.000Z" },
        { environmentId: vm("vm-2"), power: "lost", wakesAt: null },
        { environmentId: vm("vm-3"), power: "awake", wakesAt: null },
        { environmentId: vm("vm-4"), power: "failed", wakesAt: null },
        { environmentId: vm("vm-5"), power: "asleep", wakesAt: null },
      ]);
      assert.strictEqual(calls.lists, 1);
      assert.deepStrictEqual(calls.resumes, []);
      assert.isTrue(yield* exists(vm("vm-1")));
      assert.isFalse(yield* exists(vm("vm-2")));
      // It failed after a look at the list, and a repair of it takes a user.
      const failed = { environmentId: vm("vm-4") };
      yield* Effect.flip(within(1, wake({ ...failed, repairs: false })));
      assert.deepStrictEqual(calls.resumes, []);
      const [refused, repaired] = yield* within(
        2,
        Effect.all(
          [
            Effect.exit(wake({ ...failed, repairs: false })),
            Effect.exit(wake({ ...failed, repairs: true })),
          ],
          {
            concurrency: 2,
          },
        ),
      );
      assert.isTrue(Exit.isFailure(refused) && Exit.isSuccess(repaired));
      assert.lengthOf(calls.resumes, 1);
      const lost = yield* Effect.flip(
        within(1, wake({ environmentId: vm("vm-2"), repairs: true })),
      );
      assert.deepStrictEqual(lost.failure, { reason: "vm-failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves the VMs of a server under development alone", () => {
    const { sandboxes, calls, layer } = fakeBoat({ onServerStart: becomesReady, labels: "" });
    return Effect.gen(function* () {
      const { read, wake } = yield* BoatThreadVms.BoatThreadVms;
      for (const name of ["vm-1", "vm-2"]) yield* startVm(name);
      sandboxes.get("box-2")!.labels = { t3boat: "dev" };
      sandboxes.get("box-2")!.state = "archived";
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* read, [
        { environmentId: vm("vm-1"), power: "awake", wakesAt: null },
      ]);
      yield* Effect.flip(within(1, wake({ environmentId: vm("vm-2"), repairs: true })));
      assert.deepStrictEqual(calls.resumes, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect("wakes a VM when its timer is due, and not again and again for the same one", () => {
    const { sandboxes, calls, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      yield* startVm("vm-1");
      const sandbox = sandboxes.get("box-1")!;
      const now = yield* DateTime.now;
      sandbox.state = "archived";
      sandbox.labels = {
        "t3.wake-at": DateTime.formatIso(DateTime.add(now, { minutes: 7 })),
      };
      const sweepWith = (boat: { readonly apiKey?: string }) =>
        BoatThreadVmTimers.makeSweep.pipe(Effect.provide(ServerSettings.layerTest({ boat })));
      const run = Effect.fnUntraced(function* <E>(
        sweep: () => Effect.Effect<void, E>,
        minutes: number,
      ) {
        for (let second = 0; second < minutes * 60; second += 5) {
          yield* sweep();
          yield* TestClock.adjust("5 seconds");
        }
      });

      yield* TestClock.adjust("1 minute");
      calls.lists = 0;
      yield* run(yield* sweepWith({}), 1);
      assert.strictEqual(calls.lists, 0);

      const sweep = yield* sweepWith({ apiKey: "boat_fixtureKey" });
      yield* run(sweep, 4);
      assert.strictEqual(calls.lists, 1);
      assert.strictEqual(calls.resumes.length, 0);
      yield* run(sweep, 3);
      assert.strictEqual(calls.resumes.length, 1);

      // Something else stops the VM each time, so the label stays.
      for (let minute = 0; minute < 60; minute++) {
        sandbox.state = "archived";
        yield* run(sweep, 1);
      }
      assert.isAtMost(calls.resumes.length, 5);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });
});
