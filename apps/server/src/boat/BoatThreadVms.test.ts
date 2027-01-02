// oxlint-disable effecttsgo/node-builtin-import -- the fake file system removes files synchronously, so that no wait depends on real time
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVm } from "@t3tools/contracts/boat/threadVm";
import * as Clock from "effect/Clock";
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
import * as ServerConfig from "../config.ts";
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
  fork: Fork;
  state: string;
  /** What the start command told a VM that was a spare. */
  request?: string;
  environmentId?: string;
  environmentVersion: number;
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
  staleArchivedReads?: number;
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

/** A wait after a real removal would begin once the test's clock has stopped. */
const removesAtOnce = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) => ({
    ...fs,
    remove: (path, options) => Effect.sync(() => NodeFS.rmSync(path, options)),
  })),
);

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
  readonly sharesSettings?: boolean;
  /** Boat's fate for the labels that give a spare to a thread. */
  readonly onAssign?: (
    vm: FakeVm,
  ) => Effect.Effect<"lost" | "taken" | "taken, reply lost" | "taken, starter gone">;
  readonly beforeStop?: Effect.Effect<void>;
  readonly beforeResume?: Effect.Effect<void>;
  readonly onForkLimit?: Effect.Effect<void>;
}) => {
  const sandboxes = new Map<string, FakeVm>();
  const calls = {
    lists: 0,
    resumes: new Array<ResumeInput>(),
    stops: new Array<{ exact?: boolean; role?: string | undefined }>(),
    conflicts: 0,
  };
  const account = {
    version: 1,
    slots: 10,
    otherRunning: 0,
    deleteAfterMs: 0,
    archivedDeleteAfterMs: 0,
    limitCode: "limit_reached",
  };
  const deleting = new Map<string, number>();
  const observedDeletion = Deferred.makeUnsafe<void>();
  const settleDeletes = Effect.map(Clock.currentTimeMillis, (now) => {
    for (const [id, at] of deleting) {
      if (at > now) continue;
      sandboxes.delete(id);
      deleting.delete(id);
    }
  });
  const running = () =>
    account.otherRunning + [...sandboxes.values()].filter((vm) => vm.state !== "archived").length;
  const reservations = new Map<string, { id: string; fork: Fork }>();
  const template = { sandboxId: "box-template", environment: options.environment ?? "base" };
  let nextId = 0;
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
    environmentId: sandboxes.get(id)!.environmentId ?? "environment-1",
    environmentVersion: sandboxes.get(id)!.environmentVersion,
    variables: sandboxes.get(id)!.hidesVariables
      ? null
      : Object.keys(sandboxes.get(id)!.fork.env ?? {}),
  });
  const boat = BoatApi.BoatApi.of({
    limits: () =>
      Effect.map(settleDeletes, () => ({
        activeSandboxes: running(),
        maxActiveSandboxes: account.slots,
        canStart: running() < account.slots,
        unlimited: false,
        sandboxPlanKey: null,
        sandboxPlanDollars: null,
        creditSecondsPerDollar: 100_000,
        planIncluded: null,
        trialComputeCapSeconds: null,
        trialComputeUsedSeconds: null,
        startBlockedReason: null,
        blockedReason: null,
        startWindowFull: null,
      })),
    createSandbox: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    getStop: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    stopSandbox: ({ sandboxId, exact }) =>
      Effect.gen(function* () {
        calls.stops.push({
          ...(exact !== undefined && { exact }),
          role: sandboxes.get(sandboxId)!.fork.labels?.["t3.role"],
        });
        yield* options.beforeStop ?? Effect.void;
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
        : Effect.gen(function* () {
            if (account.deleteAfterMs) {
              const vm = sandboxes.get(id)!;
              const delay =
                vm.state === "archived" && account.archivedDeleteAfterMs
                  ? account.archivedDeleteAfterMs
                  : account.deleteAfterMs;
              deleting.set(id, (yield* Clock.currentTimeMillis) + delay);
              if (vm.state !== "archived") vm.state = "deleting";
            } else sandboxes.delete(id);
          }),
    listSandboxes: (labels) =>
      Effect.map(settleDeletes, () => {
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
        if (listed.some((vm) => vm.state === "deleting"))
          Deferred.doneUnsafe(observedDeletion, Effect.void);
        return listed;
      }),
    getSandbox: (id) =>
      Effect.sync(() => {
        const current = sandboxes.get(id)!;
        if (current.staleArchivedReads) {
          current.staleArchivedReads--;
          return { ...describeVm(id), state: "archived" };
        }
        return describeVm(id);
      }),
    forkSandbox: (fork) =>
      Effect.gen(function* () {
        if (fork.environment === "deleted") {
          return yield* new BoatApi.BoatRequestRejectedError({
            operation: "forkSandbox",
            status: 400,
            code: "unknown_environment",
          });
        }
        yield* settleDeletes;
        const prior = reservations.get(fork.idempotencyKey);
        if (prior && sandboxes.has(prior.id)) {
          if (NodeUtil.isDeepStrictEqual(fork, prior.fork)) return { id: prior.id };
          calls.conflicts++;
          return yield* new BoatApi.BoatConflictError({
            operation: "forkSandbox",
            code: "idempotency_key_reused",
            retryAfterSeconds: null,
          });
        }
        if (running() >= account.slots) {
          yield* options.onForkLimit ?? Effect.void;
          return yield* new BoatApi.BoatLimitReachedError({
            operation: "forkSandbox",
            code: account.limitCode,
            retryAfterSeconds: null,
          });
        }
        const id = `box-${++nextId}`;
        reservations.set(fork.idempotencyKey, { id, fork });
        sandboxes.set(id, {
          fork,
          environmentVersion: account.version,
          state: "ready",
          serving: false,
          record: {},
          commands: [],
          handOvers: 0,
          settings: [],
        });
        if (fork.env?.T3_BOAT_VM) startServer(id);
        yield* options.beforeForkAnswer ?? Effect.void;
        return { id };
      }),
    hostPort: () =>
      Effect.fail(
        new BoatApi.BoatKeyNotAllowedError({
          operation: "hostPort",
          code: "api_key_action_forbidden",
          actions: ["host"],
        }),
      ),
    updateSandbox: ({ sandboxId, labels }) =>
      Effect.gen(function* () {
        const vm = sandboxes.get(sandboxId)!;
        if (!labels) return;
        const fate =
          labels["t3.assigned"] && options.onAssign ? yield* options.onAssign(vm) : "taken";
        if (fate !== "lost") vm.fork = { ...vm.fork, labels };
        if (fate === "taken, starter gone") return yield* Effect.never;
        if (fate !== "taken")
          return yield* new BoatApi.BoatUnavailableError({
            operation: "updateSandbox",
            code: null,
            status: null,
            retryAfterSeconds: null,
          });
      }),
    latestSnapshot: () => Effect.succeed(null),
    readSnapshotFile: () => Stream.empty,
    resumeSandbox: (input) =>
      Effect.gen(function* () {
        yield* settleDeletes;
        const sandbox = sandboxes.get(input.sandboxId)!;
        if (sandbox.state === "archiving" && running() < account.slots) {
          return yield* new BoatApi.BoatConflictError({
            operation: "resumeSandbox",
            code: "sandbox_stopping",
            retryAfterSeconds: 5,
          });
        }
        yield* options.beforeResume ?? Effect.void;
        calls.resumes.push(input);
        if (sandbox.ignoresResume) return;
        if (running() >= account.slots)
          return yield* new BoatApi.BoatLimitReachedError({
            operation: "resumeSandbox",
            code: account.limitCode,
            retryAfterSeconds: null,
          });
        sandbox.state = "ready";
        if (sandbox.fork.env?.T3_BOAT_VM || sandbox.request) startServer(input.sandboxId);
      }),
    runCommand: ({ sandboxId, command, env }) =>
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
        if (command.includes("boat-thread-vm.json")) {
          if (!starts.has(sandboxId)) return answer("");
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
        const request = command.includes("/boat/start") && env?.T3_BOAT_VM;
        if (request && !sandbox.request && !sandbox.fork.env?.T3_BOAT_VM) {
          sandbox.request = request;
          startServer(sandboxId);
        }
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
        removesAtOnce,
        Layer.succeed(BoatApi.BoatApi, boat),
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(AgentFiles.AgentFiles, {
          report: () => Effect.never,
          handOver: ({ sandboxId }) =>
            Effect.sync(() => {
              sandboxes.get(sandboxId)!.handOvers++;
            }),
          needsSettings: () => Effect.succeed(options.sharesSettings ?? false),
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
          find: Effect.sync(() => ({ ...template })),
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
  return {
    sandboxes,
    calls,
    layer,
    template,
    account,
    awaitDeletion: Deferred.await(observedDeletion),
  };
};

const withSpare = Layer.provideMerge(
  ServerSettings.layerTest({ boat: { apiKey: "boat_fixtureKey", vmStartup: "spare" } }),
);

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

/** Reports activity and lets the spare read its files and stop. */
const keepSpare = Effect.gen(function* () {
  yield* (yield* BoatThreadVms.BoatThreadVms).noteActivity;
  yield* TestClock.adjust(0);
});

/** Lets `effect` run while the clock moves by `minutes`, and gives its result. */
const within = <A, E, R>(minutes: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect, { startImmediately: true });
    yield* TestClock.adjust(`${minutes} minutes`);
    return yield* Fiber.join(fiber);
  });

it.layer(layerProject)("BoatThreadVms", (it) => {
  it.effect("honours the starter's mode on speculative draft and move requests", () => {
    const { layer, sandboxes } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const vms = yield* BoatThreadVms.BoatThreadVms;
      yield* vms.noteActivity;
      yield* vms.start(input("move"), "select");
      yield* vms.start(input("legacy"), "legacy");
      assert.deepStrictEqual(yield* Stream.runHead(vms.changes), Option.some([]));
      yield* vms.start(input("draft"), "compose");
      yield* awaitProjectRead("draft");
      yield* within(1, awaitPhase("draft", "ready"));
      yield* settings.updateSettings({ boat: { vmStartup: "send" } });
      yield* vms.start(input("stale"), "compose");
      yield* vms.start(input("move"), "select");
      yield* vms.start(input("legacy"), "legacy");
      yield* vms.start(input("confirmed"), "send");
      yield* awaitProjectRead("confirmed");
      yield* within(1, awaitPhase("confirmed", "ready"));
      assert.strictEqual(sandboxes.size, 2);
      yield* settings.updateSettings({ boat: { vmStartup: "select" } });
      yield* vms.start(input("move"), "select");
      yield* awaitProjectRead("move");
      yield* vms.remove(vm("move"));
      yield* vms.remove(vm("draft"));
      assert.deepStrictEqual(
        (yield* vms.read).map((vm) => vm.environmentId),
        ["confirmed"],
      );
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(ServerSettings.layerTest()))));
  });

  it.effect("shares one spare, assigns it once, replenishes and expires only the unused VM", () => {
    const { layer, sandboxes, calls } = fakeBoat({
      onServerStart: becomesReady,
      onAssign: (vm) =>
        Effect.sync(() => {
          vm.staleArchivedReads = 1;
          return "taken, reply lost";
        }),
    });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      yield* Effect.all([vms.noteActivity, vms.noteActivity], { concurrency: 2 });
      yield* TestClock.adjust(0);
      assert.strictEqual(sandboxes.size, 1);
      const spare = sandboxes.get("box-1")!;
      assert.strictEqual(spare.fork.ttlSeconds, 900);
      assert.strictEqual(spare.state, "archived");
      assert.deepStrictEqual(Object.keys(spare.fork.env!), [spare.fork.labels!["t3.spare"]]);
      assert.isFalse(spare.serving);
      assert.strictEqual(spare.handOvers, 0);
      assert.deepStrictEqual(yield* vms.read, []);
      yield* vms.start(input("abandoned"), "select");
      yield* vms.start(input("abandoned"), "compose");
      assert.deepStrictEqual(yield* Stream.runHead(vms.changes), Option.some([]));
      yield* Effect.forEach(["a", "a", "b"], (id) => vms.start(input(id), "send"), {
        concurrency: 3,
      });
      yield* awaitProjectRead("a");
      yield* awaitProjectRead("b");
      yield* within(1, Effect.all([awaitPhase("a", "ready"), awaitPhase("b", "ready")]));
      yield* vms.noteActivity;
      assert.lengthOf(calls.resumes, 1);
      assert.strictEqual(calls.resumes[0]?.sandboxId, "box-1");
      assert.strictEqual(calls.resumes[0]?.ttlSeconds, 3600);
      assert.deepStrictEqual(calls.stops, [{ role: "spare" }, { role: "spare" }]);
      assert.strictEqual(spare.handOvers, 1);
      assert.strictEqual(
        (yield* decodeThreadVmRequest(spare.request!)).environmentId,
        spare.fork.labels!["t3.environment"],
      );
      // A signature counts only for the VM that it was made for.
      const copycat = [...sandboxes.values()].find((vm) => vm.fork.labels!["t3.role"] === "spare")!;
      copycat.labels = { ...spare.fork.labels, "t3.environment": "c" };
      assert.strictEqual(sandboxes.size, 3);
      assert.deepStrictEqual((yield* vms.read).map((vm) => vm.environmentId).sort(), ["a", "b"]);
      delete copycat.labels;
      yield* TestClock.adjust("15 minutes");
      assert.strictEqual(sandboxes.size, 2);
      assert.isTrue(yield* vms.exists(vm("a")));
      assert.isTrue(yield* vms.exists(vm("b")));
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(sandboxes.size, 2);
    }).pipe(Effect.provide(layer.pipe(withSpare)));
  });

  it.effect("forks normally if stopping the spare stalls before assignment", () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { layer, sandboxes, calls } = fakeBoat({
        onServerStart: becomesReady,
        beforeStop: Deferred.succeed(stopping, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
        ),
      });
      yield* Effect.gen(function* () {
        const vms = yield* BoatThreadVms.BoatThreadVms;
        const settings = yield* ServerSettings.ServerSettingsService;
        const background = yield* Effect.forkChild(vms.noteActivity);
        yield* Deferred.await(stopping);
        const spare = sandboxes.get("box-1")!;
        yield* vms.start(input("slow-stop"));
        yield* awaitProjectRead("slow-stop");
        yield* within(1, awaitPhase("slow-stop", "ready"));
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(background);
        assert.strictEqual(spare.fork.labels?.["t3.role"], "spare");
        assert.isUndefined(spare.fork.env?.T3_BOAT_VM);
        assert.isEmpty(calls.resumes);
        yield* keepSpare;
        assert.strictEqual(sandboxes.get("box-1"), spare);
        assert.strictEqual(sandboxes.size, 2);
        assert.deepStrictEqual(
          [...sandboxes.values()]
            .filter((vm) => vm.fork.env?.T3_BOAT_VM)
            .map((vm) => vm.fork.idempotencyKey),
          ["slow-stop:default"],
        );
        yield* settings.updateSettings({ boat: { vmStartup: "send" } });
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(sandboxes.size, 1);
      }).pipe(Effect.provide(layer.pipe(withSpare)));
    }),
  );

  it.effect("leaves the last slot for a thread, even while keeping a spare", () => {
    const { layer, sandboxes, calls, account } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      account.slots = 2;
      account.otherRunning = 1;
      yield* vms.noteActivity;
      assert.strictEqual(sandboxes.size, 0);
      account.otherRunning = 0;
      yield* TestClock.adjust("1 minute");
      yield* keepSpare;
      assert.strictEqual(sandboxes.get("box-1")?.state, "archived");
      account.otherRunning = 1;
      yield* vms.start(input("last-slot"));
      yield* awaitProjectRead("last-slot");
      yield* within(1, awaitPhase("last-slot", "ready"));
      assert.isEmpty(calls.resumes);
      assert.strictEqual(sandboxes.size, 2);
      assert.strictEqual(sandboxes.get("box-2")?.handOvers, 1);
      yield* TestClock.adjust("15 minutes");
    }).pipe(Effect.provide(layer.pipe(withSpare)));
  });

  it.effect.each([
    ["another start takes the slot of the spare", "slot"],
    ["the named environment has changed since", "environment"],
  ] as const)("gives the thread the reserved fork if %s", ([, change]) => {
    const { layer, sandboxes, account, calls } = fakeBoat({
      onServerStart: becomesReady,
      beforeResume: Effect.sync(() => {
        if (change === "slot") account.otherRunning = 9;
      }),
    });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      yield* keepSpare;
      if (change === "environment") account.version = 2;
      yield* vms.start(input("reserved"));
      yield* awaitProjectRead("reserved");
      yield* within(1, awaitPhase("reserved", "ready"));
      assert.lengthOf(calls.resumes, 1);
      assert.strictEqual(calls.conflicts, 0);
      const reserved = sandboxes.get("box-2")!;
      assert.strictEqual(reserved.fork.idempotencyKey, "reserved:default");
      assert.strictEqual(reserved.environmentVersion, account.version);
      assert.strictEqual(reserved.handOvers, 1);
      assert.isFalse(sandboxes.has("box-1"));
      yield* TestClock.adjust("15 minutes");
      assert.deepStrictEqual([...sandboxes.keys()], ["box-2"]);
    }).pipe(Effect.provide(layer.pipe(withSpare)));
  });

  it.effect(
    "retries a second fork only after the first claim no longer needs its reservation",
    () =>
      Effect.gen(function* () {
        const claiming = yield* Deferred.make<void>();
        const confirm = yield* Deferred.make<void>();
        const limited = yield* Deferred.make<void>();
        const { layer, sandboxes, account, awaitDeletion } = fakeBoat({
          onServerStart: becomesReady,
          onAssign: () =>
            Deferred.succeed(claiming, undefined).pipe(
              Effect.andThen(Deferred.await(confirm)),
              Effect.as("taken"),
            ),
          onForkLimit: Deferred.succeed(limited, undefined).pipe(Effect.asVoid),
        });
        account.slots = 2;
        account.deleteAfterMs = 6_000;
        yield* Effect.gen(function* () {
          const vms = yield* BoatThreadVms.BoatThreadVms;
          yield* keepSpare;
          yield* vms.start(input("first"));
          yield* Deferred.await(claiming);
          const replacement = sandboxes.get("box-2")!;
          replacement.state = "archiving";
          yield* vms.start(input("second"));
          yield* Deferred.await(limited);
          assert.strictEqual(sandboxes.get("box-2"), replacement);
          yield* Deferred.succeed(confirm, undefined);
          yield* awaitProjectRead("first");
          yield* awaitDeletion;
          yield* within(
            1,
            Effect.all([awaitPhase("first", "ready"), awaitPhase("second", "ready")]),
          );
          assert.strictEqual(sandboxes.size, 2);
          assert.strictEqual(sandboxes.get("box-1")?.handOvers, 1);
          assert.strictEqual(sandboxes.get("box-3")?.handOvers, 1);
        }).pipe(Effect.provide(layer.pipe(withSpare)));
      }),
  );

  it.effect("shares a pending background deletion with a send after disabling spares", () =>
    Effect.gen(function* () {
      const limited = yield* Deferred.make<void>();
      const { layer, sandboxes, account, awaitDeletion } = fakeBoat({
        onServerStart: becomesReady,
        onForkLimit: Deferred.succeed(limited, undefined).pipe(Effect.asVoid),
      });
      yield* Effect.gen(function* () {
        const vms = yield* BoatThreadVms.BoatThreadVms;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* keepSpare;
        sandboxes.get("box-1")!.state = "archiving";
        account.slots = 1;
        account.deleteAfterMs = 6_000;
        yield* settings.updateSettings({ boat: { vmStartup: "send" } });
        yield* awaitDeletion;
        yield* vms.start(input("confirmed"));
        yield* Deferred.await(limited);
        assert.strictEqual(sandboxes.get("box-1")?.state, "deleting");
        yield* within(1, awaitPhase("confirmed", "ready"));
        assert.strictEqual(sandboxes.size, 1);
        assert.strictEqual(sandboxes.get("box-2")?.handOvers, 1);
      }).pipe(Effect.provide(layer.pipe(withSpare)));
    }),
  );

  it.effect("renews only on recent activity and ignores a stale stopped time", () => {
    const { layer, sandboxes, calls } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      yield* keepSpare;
      const spare = sandboxes.get("box-1")!;
      spare.stoppedAt = "1970-01-01T00:00:00.000Z";
      yield* TestClock.adjust("9 minutes");
      assert.isEmpty(calls.resumes);
      yield* TestClock.adjust("30 seconds");
      yield* vms.noteActivity;
      yield* TestClock.adjust("40 seconds");
      assert.strictEqual(spare.state, "archived");
      assert.lengthOf(calls.resumes, 1);
      yield* vms.noteActivity;
      yield* TestClock.adjust("15 minutes");
      assert.lengthOf(calls.resumes, 1);
      assert.strictEqual(sandboxes.size, 0);
    }).pipe(Effect.provide(layer.pipe(withSpare)));
  });

  it.effect("does not use an assigned VM whose environment went back or to another owner", () => {
    const { layer, sandboxes, account } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      account.version = 2;
      yield* keepSpare;
      yield* vms.start(input("pinned"));
      yield* awaitProjectRead("pinned");
      yield* within(1, awaitPhase("pinned", "ready"));
      const power = Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        return (yield* vms.read).find((entry) => entry.environmentId === "pinned")?.power;
      });
      const claimed = sandboxes.get("box-1")!;
      claimed.environmentVersion = 1;
      assert.strictEqual(yield* power, "failed");
      claimed.environmentVersion = 3;
      assert.strictEqual(yield* power, "awake");
      claimed.environmentId = "another-owner";
      assert.strictEqual(yield* power, "failed");
      yield* TestClock.adjust("15 minutes");
    }).pipe(Effect.provide(layer.pipe(withSpare)));
  });

  it.effect.each(["retried", "abandoned", "taken"] as const)(
    "settles an assignment that was %s when the starter stopped",
    (outcome) =>
      Effect.gen(function* () {
        const assigning = yield* Deferred.make<void>();
        let isRestarted = false;
        const { layer, sandboxes, calls } = fakeBoat({
          onServerStart: becomesReady,
          onAssign: () =>
            Effect.gen(function* () {
              if (isRestarted) return "taken";
              yield* Deferred.succeed(assigning, undefined);
              return outcome === "taken" ? "taken, starter gone" : yield* Effect.never;
            }),
        });
        const primary = layer.pipe(withSpare);
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.gen(function* () {
          const vms = yield* BoatThreadVms.BoatThreadVms;
          yield* keepSpare;
          yield* vms.start(input("cut-off"));
          yield* Deferred.await(assigning);
          yield* TestClock.adjust(0);
        }).pipe(Effect.provide(primary));
        isRestarted = true;
        yield* Effect.gen(function* () {
          const other = yield* BoatThreadVms.BoatThreadVms;
          yield* other.start(input("cut-off"));
          if (outcome === "taken") {
            yield* awaitProjectRead("cut-off");
            yield* within(1, awaitPhase("cut-off", "ready"));
          } else yield* awaitPhase("cut-off", "failed");
        }).pipe(
          Effect.provide(layer.pipe(Layer.provideMerge(ServerSettings.layerTest()))),
          Effect.provideService(ServerConfig.ServerConfig, {
            ...config,
            stateDir: yield* fs.makeTempDirectoryScoped(),
          }),
        );
        assert.strictEqual(calls.conflicts, outcome === "taken" ? 0 : 1);
        yield* Effect.gen(function* () {
          const vms = yield* BoatThreadVms.BoatThreadVms;
          yield* TestClock.adjust("1 minute");
          assert.strictEqual(sandboxes.size, outcome === "taken" ? 1 : 2);
          if (outcome !== "abandoned") {
            yield* vms.start(input("cut-off"));
            yield* awaitProjectRead("cut-off");
            yield* within(1, awaitPhase("cut-off", "ready"));
          } else {
            yield* vms.start({
              ...input("cut-off"),
              projectId: ProjectId.make("another-project"),
              project: {
                environmentId: vm("other-computer"),
                title: "Other",
                scripts: [],
                source: "empty",
              },
            });
            yield* awaitProjectRead("cut-off");
            assert.notProperty(sandboxes.get("box-1")!.fork.labels, "t3.environment");
          }
          yield* TestClock.adjust("3 minutes");
          assert.deepStrictEqual([...sandboxes.keys()], outcome === "abandoned" ? [] : ["box-1"]);
        }).pipe(Effect.provide(primary));
      }).pipe(Effect.scoped),
  );

  it.effect("waits for auto-stop when the replacement key cannot delete the old spare", () => {
    const { layer, sandboxes } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* keepSpare;
      const old = sandboxes.get("box-1")!;
      old.state = "archiving";
      old.isOfAnotherKey = true;
      yield* settings.updateSettings({ boat: { apiKey: "boat_replacement" } });
      yield* vms.noteActivity;
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(sandboxes.size, 1);
      old.state = "archived";
      yield* TestClock.adjust("1 minute");
      yield* keepSpare;
      assert.strictEqual(sandboxes.get("box-2")?.state, "archived");
      assert.strictEqual(old.state, "archived");
      yield* settings.updateSettings({ boat: { vmStartup: "send" } });
      yield* TestClock.adjust("1 minute");
    }).pipe(Effect.provide(layer.pipe(withSpare)));
  });

  it.effect("retires a spare on restart, size or template change and disabling", () => {
    const { layer, sandboxes, template } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const keep = Effect.gen(function* () {
        const { noteActivity } = yield* BoatThreadVms.BoatThreadVms;
        yield* noteActivity;
        assert.strictEqual(sandboxes.get("box-1")?.fork.ttlSeconds, 300);
      });
      yield* keep.pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const { noteActivity } = yield* BoatThreadVms.BoatThreadVms;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(sandboxes.size, 0);
        yield* noteActivity;
        yield* settings.updateSettings({ boat: { machineSize: "small" } });
        yield* noteActivity;
        assert.strictEqual(sandboxes.size, 1);
        assert.strictEqual(sandboxes.get("box-3")?.fork.size, "small");
        template.sandboxId = "box-new-template";
        yield* TestClock.adjust("1 minute");
        yield* noteActivity;
        assert.strictEqual(sandboxes.size, 1);
        assert.strictEqual(sandboxes.get("box-4")?.fork.sourceId, template.sandboxId);
        yield* settings.updateSettings({ boat: { vmStartup: "send" } });
        yield* TestClock.adjust("1 minute");
        yield* noteActivity;
        assert.strictEqual(sandboxes.size, 0);
        yield* settings.updateSettings({ boat: { vmStartup: "spare" } });
        yield* noteActivity;
        // An older version died after a resume replaced the variables but before it forgot the spare.
        const claimed = sandboxes.get("box-5")!;
        claimed.fork = { ...claimed.fork, env: { T3_BOAT_VM: "claimed" } };
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* BoatThreadVms.BoatThreadVms;
        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual([...sandboxes.keys()], ["box-5"]);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        ServerSettings.layerTest({
          boat: { apiKey: "boat_fixtureKey", vmStartup: "spare", spareIdleMinutes: 5 },
        }),
      ),
    );
  });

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
        yield* TestClock.adjust("1 second");
        assert.isFalse(box.serving);
        assert.include(box.commands, `"$HOME/.t3/boat/start" 3773 host`);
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
            allowFileFallback: true,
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
      sharesSettings: true,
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
      assert.deepStrictEqual(request.project, {
        id: projectId,
        ...project,
        allowFileFallback: true,
      });
      assert.notDeepEqual(request.author, AUTHOR);
      assert.deepStrictEqual(sandbox.settings, ["external"]);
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
      assert.deepStrictEqual(sandbox.settings, ["external", "external"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a saved snapshot for another repository or folder before transfer", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    return Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      const request = input("vm-1");
      const original = {
        repositoryUrl: "https://github.com/Me/Original",
        subdirectory: "packages/web",
      };
      const replacement = { ...request, expectedCheckout: original };
      const fresh = yield* Effect.flip(vms.transferVm(replacement));
      assert.equal(fresh.failure.reason, "project-failed");
      assert.equal(sandboxes.size, 0);
      yield* within(1, vms.ready(request));
      const cached = yield* Effect.flip(vms.transferVm(replacement));
      assert.equal(cached.failure.reason, "project-failed");
      const folder = yield* Effect.flip(
        vms.ready({
          ...request,
          expectedCheckout: { repositoryUrl: "https://github.com/Me/App", subdirectory: null },
        }),
      );
      assert.equal(folder.failure.reason, "project-failed");
      yield* vms.transferVm({
        ...request,
        expectedCheckout: { ...original, repositoryUrl: "https://github.com/me/app.git" },
      });
      assert.equal(sandboxes.size, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "a refused prewarm accepts files on its original VM without restarting the service",
    () => {
      const checkout = { repositoryUrl: "https://github.com/Me/App", subdirectory: "packages/web" };
      const { sandboxes, calls, layer } = fakeBoat({
        onServerStart: (box) => {
          box.serving = true;
          box.record = { phase: "cloning", source: "files", checkout };
        },
      });
      return Effect.gen(function* () {
        const vms = yield* BoatThreadVms.BoatThreadVms;
        const request = input("vm-1");
        yield* vms.start(request);
        yield* awaitProjectRead("vm-1");
        assert.deepEqual(yield* within(1, vms.ready(request)), checkout);
        const box = sandboxes.get("box-1")!;
        const files = { ...request, files: true, fallback: checkout };
        const transfer = yield* vms.transferVm(files);
        assert.equal(transfer.address, "https://box-1-3773.on.boat.dev");
        assert.deepEqual(yield* transfer.ready, checkout);
        box.record = {
          ...box.record,
          phase: "ready",
          workspacePath: "/projects/project/packages/web",
        };
        yield* within(1, vms.ready(files));
        assert.equal(sandboxes.size, 1);
        assert.deepEqual(calls.resumes, []);
        assert.isFalse(box.commands.some((command) => command.endsWith("service restart")));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "a restarted starter verifies the saved GitHub checkout without reading the project again",
    () => {
      const checkout = { repositoryUrl: "https://github.com/Me/App", subdirectory: "packages/web" };
      const { sandboxes, layer } = fakeBoat({
        onServerStart: (box) => {
          box.serving = true;
          box.record = { phase: "cloning", source: "files", checkout };
        },
      });
      const request = input("vm-1");
      return Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        yield* BoatThreadVms.BoatThreadVms.use((vms) =>
          vms
            .start(request)
            .pipe(
              Effect.andThen(awaitProjectRead("vm-1")),
              Effect.andThen(within(1, vms.ready(request))),
            ),
        ).pipe(Effect.provide(layer));
        const resume = BoatThreadVms.BoatThreadVms.use((vms) =>
          within(
            1,
            vms
              .transferVm({ ...request, files: true, fallback: checkout })
              .pipe(Effect.flatMap((vm) => vm.ready)),
          ),
        ).pipe(
          Effect.provide(layer),
          Effect.provideService(ProjectService.ProjectService, {
            ...projects,
            getById: () => Effect.succeedNone,
          }),
        );
        assert.deepEqual(yield* resume, checkout);
        const box = sandboxes.get("box-1")!;
        box.record = { ...box.record, checkout: { ...checkout, subdirectory: "old-folder" } };
        const firstFallback = BoatThreadVms.BoatThreadVms.use((vms) =>
          vms
            .transferVm({ ...request, expectedCheckout: checkout })
            .pipe(Effect.flatMap((vm) => within(1, vm.ready))),
        ).pipe(Effect.provide(layer));
        const mismatch = yield* Effect.flip(firstFallback);
        assert.equal("failure" in mismatch && mismatch.failure.reason, "project-failed");
        box.record = { ...box.record, checkout };
        assert.deepEqual(yield* firstFallback, checkout);
        sandboxes.get("box-1")!.labels = { "t3.repository": "Me/Other" };
        const refused = yield* Effect.flip(resume);
        assert.equal("failure" in refused && refused.failure.reason, "project-failed");
        assert.equal(sandboxes.size, 1);
      });
    },
  );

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

  it.effect(
    "gives a wake the unused slot after deletion, but never retries a different quota",
    () => {
      const { sandboxes, calls, account, layer, awaitDeletion } = fakeBoat({
        onServerStart: becomesReady,
      });
      return Effect.gen(function* () {
        const { wake } = yield* BoatThreadVms.BoatThreadVms;
        account.slots = 2;
        yield* startVm("asleep");
        sandboxes.get("box-1")!.state = "archived";
        yield* keepSpare;
        yield* startVm("active");
        const replacement = sandboxes.get("box-3")!;
        replacement.state = "archiving";
        const waking = wake({ environmentId: vm("asleep"), repairs: true });
        account.limitCode = "start_window_full";
        yield* Effect.flip(waking);
        assert.strictEqual(sandboxes.get("box-3"), replacement);
        assert.lengthOf(calls.resumes, 2);
        account.limitCode = "limit_reached";
        account.deleteAfterMs = 6_000;
        const retry = yield* Effect.forkChild(waking);
        yield* awaitDeletion;
        yield* within(1, Fiber.join(retry));
        assert.lengthOf(calls.resumes, 4);
        assert.strictEqual(sandboxes.get("box-1")?.state, "ready");
        assert.strictEqual(sandboxes.get("box-2")?.state, "ready");
        assert.isFalse(sandboxes.has("box-3"));
      }).pipe(Effect.provide(layer.pipe(withSpare)));
    },
  );

  it.effect.each(["archived", "archiving"])(
    "does not repair an %s VM that failed while waiting for a wake slot",
    (state) => {
      const { sandboxes, calls, account, layer, awaitDeletion } = fakeBoat({
        onServerStart: becomesReady,
      });
      return Effect.gen(function* () {
        const { wake } = yield* BoatThreadVms.BoatThreadVms;
        yield* startVm("asleep");
        const thread = sandboxes.get("box-1")!;
        thread.state = state;
        yield* keepSpare;
        sandboxes.get("box-2")!.state = "archiving";
        account.slots = 2;
        account.otherRunning = state === "archived" ? 1 : 0;
        account.deleteAfterMs = 6_000;
        const waking = yield* Effect.forkChild(
          Effect.flip(wake({ environmentId: vm("asleep"), repairs: false })),
        );
        yield* awaitDeletion;
        account.otherRunning = 0;
        thread.state = "error";
        const error = yield* within(1, Fiber.join(waking));
        assert.deepStrictEqual(error.failure, { reason: "vm-failed" });
        assert.strictEqual(thread.state, "error");
        assert.deepStrictEqual(calls.resumes, [{ sandboxId: "box-1" }]);
      }).pipe(Effect.provide(layer.pipe(withSpare)));
    },
  );

  it.effect("bounds the capacity wait when a deletion never completes", () => {
    const { sandboxes, calls, account, layer, awaitDeletion } = fakeBoat({
      onServerStart: becomesReady,
    });
    return Effect.gen(function* () {
      const { wake } = yield* BoatThreadVms.BoatThreadVms;
      yield* startVm("asleep");
      sandboxes.get("box-1")!.state = "archived";
      yield* keepSpare;
      sandboxes.get("box-2")!.state = "archiving";
      account.slots = 1;
      account.deleteAfterMs = 60_000;
      const waking = yield* Effect.forkChild(
        Effect.flip(wake({ environmentId: vm("asleep"), repairs: true })),
      );
      yield* awaitDeletion;
      yield* TestClock.adjust("10 seconds");
      const error = yield* Fiber.join(waking);
      assert.deepStrictEqual(error.failure, {
        reason: "boat",
        problem: { reason: "too-many-running" },
      });
      assert.lengthOf(calls.resumes, 1);
      assert.strictEqual(sandboxes.get("box-2")?.state, "deleting");
    }).pipe(Effect.provide(layer.pipe(withSpare)));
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
