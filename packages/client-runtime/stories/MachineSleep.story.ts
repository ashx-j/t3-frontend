import { describe, expect, it } from "@effect/vitest";
import { MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVmPower } from "@t3tools/contracts/boat/threadVm";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadVmSleep from "../src/boat/threadVmSleep.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../src/connection/catalog.ts";
import * as MachineSleeping from "../src/connection/machineSleep.ts";
import { BearerConnectionTarget, type MachineSleep } from "../src/connection/model.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import { respondToThreadUserInput, startThreadTurn } from "../src/operations/commands.ts";
import {
  dropSocketsSafe,
  type StoryRuntimeServices,
  type StoryStep,
} from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const laptop = Story.Host.define("env-laptop", {
  label: "Laptop",
  httpBaseUrl: "http://127.0.0.1:3773",
  capabilities: { repositoryIdentity: true, boat: true },
});
const vm = Story.Host.define("env-vm", {
  label: "Cloud",
  httpBaseUrl: "https://vm.example.test",
  capabilities: { repositoryIdentity: true, threadMachine: true },
});
const desktop = Story.Host.define("env-desktop", {
  label: "Desktop",
  httpBaseUrl: "http://192.168.1.2:3773",
  capabilities: { repositoryIdentity: true, boat: true },
});
const threadId = ThreadId.make("thread-1");

/**
 * A cloud VM behind the user's laptop, which asks for its state and wakes it. With `hasDesktop` there
 * is a second machine that can wake it, which gives cloud agents their files.
 */
function cloud(
  name: string,
  options: { readonly hasKey?: boolean; readonly hasDesktop?: boolean } = {},
) {
  let power: BoatThreadVmPower["power"] = "awake";
  let holds = false;
  let wakeFails = false;
  let boatAnswers: "yes" | "no" | "never" = "yes";
  /** Resolves when a VM that was started elsewhere is up. */
  let booted: Deferred.Deferred<void> | undefined;
  let sent: Fiber.Fiber<boolean> | undefined;
  let pairingWorks = true;
  let pairs = true;
  const counts = { reads: 0, wakes: 0, sent: 0, desktopWakes: 0, pairings: 0 };
  /** The command ids that reached the VM's server, and those that it carried out. */
  const received: Array<unknown> = [];
  const done = new Set<unknown>();

  const setUp = Story.do("start the client with a cloud VM", (state) =>
    Effect.gen(function* () {
      const keyMissing = {
        _tag: "BoatThreadVmError",
        failure: { reason: "boat", problem: { reason: "key-missing" } },
      };
      const host = state.host(laptop);
      host.setRpcHandler(BOAT_WS_METHODS.readThreadVms, ({ request, socket }) =>
        Effect.sync(() => {
          if (options.hasKey === false) return socket.sendExitFail(request.id, keyMissing);
          counts.reads += 1;
          if (boatAnswers === "never") return;
          if (boatAnswers === "no") {
            socket.sendExitFail(request.id, {
              _tag: "BoatThreadVmError",
              failure: { reason: "boat", problem: { reason: "unreachable" } },
            });
            return;
          }
          socket.sendExitSuccess(request.id, [
            { environmentId: vm.environmentId, power, wakesAt: null },
          ]);
        }),
      );
      host.setRpcHandler(BOAT_WS_METHODS.wakeThreadVm, ({ request, socket }) =>
        Effect.gen(function* () {
          counts.wakes += 1;
          if (booted !== undefined) yield* Deferred.await(booted);
          if (wakeFails) {
            socket.sendExitFail(request.id, {
              _tag: "BoatThreadVmError",
              failure: { reason: "vm-failed" },
            });
            return;
          }
          power = "awake";
          holds = false;
          Object.assign(state.host(vm).endpointBehavior(), {
            httpSilent: false,
            socketSilent: false,
          });
          socket.sendExitSuccess(request.id, null);
        }),
      );
      host.setRpcHandler(BOAT_WS_METHODS.pairThreadVm, ({ request, socket }) =>
        Effect.sync(() => {
          counts.pairings += 1;
          if (!pairs) {
            socket.sendExitFail(request.id, {
              _tag: "BoatThreadVmError",
              failure: { reason: "timed-out" },
            });
            return;
          }
          if (pairingWorks) state.host(vm).setWebSocketTicketFault(null);
          socket.sendExitSuccess(request.id, {
            pairingUrl: `${state.host(vm).httpBaseUrl}/pair#token=code`,
          });
        }),
      );
      if (options.hasDesktop) {
        for (const other of [host, state.host(desktop)]) {
          other.setRpcHandler(BOAT_WS_METHODS.subscribe, ({ request, socket }) =>
            Effect.sync(() => {
              const template = {
                status: "ready",
                version: "1.0.0",
                outdated: false,
                agentSource: desktop.environmentId,
              };
              socket.sendChunk(request.id, [
                {
                  template,
                  threadVms: [],
                  sends: [],
                  forcedStops: [],
                  packing: [],
                  agentFilesProblems: [],
                },
              ]);
            }),
          );
        }
        state.host(desktop).setRpcHandler(BOAT_WS_METHODS.wakeThreadVm, ({ request, socket }) =>
          Effect.sync(() => {
            counts.desktopWakes += 1;
            power = "awake";
            Object.assign(state.host(vm).endpointBehavior(), {
              httpSilent: false,
              socketSilent: false,
            });
            socket.sendExitSuccess(request.id, null);
          }),
        );
        yield* state.registry().register(
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({
              environmentId: desktop.environmentId,
              label: "Desktop",
              connectionId: "desktop",
            }),
            profile: new BearerConnectionProfile({
              connectionId: "desktop",
              environmentId: desktop.environmentId,
              label: "Desktop",
              httpBaseUrl: state.host(desktop).httpBaseUrl,
              wsBaseUrl: state.host(desktop).wsBaseUrl,
            }),
            credential: new BearerConnectionCredential({ token: "token" }),
          }),
        );
      }
      const machine = state.host(vm);
      machine.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, ({ request, socket }) =>
        Effect.sync(() => {
          const { commandId } = request.payload as { readonly commandId: unknown };
          received.push(commandId);
          if (holds) return;
          done.add(commandId);
          socket.sendExitSuccess(request.id, { sequence: done.size });
        }),
      );
      const connectionId = `bearer:${vm.environmentId}:${new URL(machine.httpBaseUrl).origin}`;
      yield* state.registry().register(
        new BearerConnectionRegistration({
          target: new BearerConnectionTarget({
            environmentId: vm.environmentId,
            label: "Cloud",
            connectionId,
          }),
          profile: new BearerConnectionProfile({
            connectionId,
            environmentId: vm.environmentId,
            label: "Cloud",
            httpBaseUrl: `${machine.httpBaseUrl}/`,
            wsBaseUrl: `${machine.wsBaseUrl}/`,
            threadMachine: true,
          }),
          credential: new BearerConnectionCredential({ token: "token" }),
        }),
      );
      yield* Layer.build(
        MachineSleeping.layer.pipe(
          Layer.provide(ThreadVmSleep.layer(Stream.concat(Stream.succeed(true), Stream.never))),
          Layer.provide(state.runtimeLayer()),
        ),
      );
    }),
  );

  const send = <E>(
    command: Effect.Effect<
      unknown,
      E,
      EnvironmentSupervisor.EnvironmentSupervisor | StoryRuntimeServices
    >,
  ) =>
    Story.do("send a command", (state) =>
      Effect.gen(function* () {
        sent = yield* state
          .registry()
          .run(vm.environmentId, command)
          .pipe(Effect.isSuccess, Effect.provideContext(state.runtimeContext()), Effect.forkScoped);
      }),
    );

  return {
    run: Story.make({ name, hosts: [laptop, vm, ...(options.hasDesktop ? [desktop] : [])] }),
    ready: [
      setUp,
      Story.Client.setPlatformPrimary(laptop),
      Story.Client.awaitConnected(laptop),
      Story.Client.awaitConnected(vm),
      Story.advance("2 seconds"),
    ] satisfies ReadonlyArray<StoryStep>,
    holdsCommands: Story.do("the VM is about to stop", () => {
      holds = true;
      power = "stopping";
    }),
    sleeps: Story.do("the VM sleeps", (state) =>
      Effect.gen(function* () {
        power = "asleep";
        Object.assign(state.host(vm).endpointBehavior(), { httpSilent: true, socketSilent: true });
        yield* dropSocketsSafe(state.host(vm));
      }),
    ),
    losesSignIns: (next: { readonly pairs?: boolean; readonly pairingWorks?: boolean } = {}) =>
      Story.do("the VM starts from a disk without this client's sign-in", (state) => {
        pairs = next.pairs ?? true;
        pairingWorks = next.pairingWorks ?? true;
        state.host(vm).setWebSocketTicketFault({ status: 401 });
      }),
    restarts: Story.do("the VM restarts", (state) => dropSocketsSafe(state.host(vm))),
    laptopIsOn: (isOn: boolean) =>
      Story.do(`the laptop is ${isOn ? "on" : "off"}`, (state) => {
        Object.assign(state.host(laptop).endpointBehavior(), {
          httpSilent: !isOn,
          socketSilent: !isOn,
        });
        return isOn ? Effect.void : dropSocketsSafe(state.host(laptop));
      }),
    startsElsewhere: Story.do("another device starts the VM", () =>
      Effect.gen(function* () {
        power = "awake";
        booted = yield* Deferred.make<void>();
      }),
    ),
    isUp: Story.do("the VM is up", () => Deferred.succeed(booted!, undefined).pipe(Effect.asVoid)),
    boatAnswers: (next: typeof boatAnswers) =>
      Story.do(`Boat answers: ${next}`, () => {
        boatAnswers = next;
      }),
    laptopReconnects: Story.do("the connection to the laptop breaks", (state) =>
      dropSocketsSafe(state.host(laptop)),
    ),
    wakesFail: (next: boolean) =>
      Story.do(`wakes ${next ? "fail" : "work"}`, () => {
        wakeFails = next;
      }),
    userAsks: Story.do("the user opens the thread", (state) =>
      state
        .registry()
        .run(
          vm.environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.flatMap((supervisor) => supervisor.wake?.() ?? Effect.void),
          ),
        ),
    ),
    sendsMessage: send(
      startThreadTurn({
        threadId,
        message: {
          messageId: MessageId.make("message-1"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        waitForSession: true,
        onSent: () => {
          counts.sent += 1;
        },
      }),
    ),
    answers: send(
      respondToThreadUserInput({
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: {},
      }),
    ),
    expectSleep: (expected: Partial<MachineSleep> & { readonly why?: string }) =>
      Story.do(`expect the VM to be ${expected.power}`, (state) =>
        Effect.gen(function* () {
          const { sleep } = yield* state.registry().state(vm.environmentId);
          expect(sleep?.power).toBe(expected.power);
          expect((sleep?.wakeProblem ?? sleep?.problem)?.()).toBe(expected.why);
        }),
      ),
    expectCounts: (expected: Partial<typeof counts>) =>
      Story.do("expect what the laptop was asked", () => {
        expect(counts).toMatchObject(expected);
      }),
    expectNoAttempt: Story.do("expect no attempt while time passes", (state) => {
      const before = state.host(vm).httpRequests.length;
      return Story.advance("10 minutes")
        .run(state)
        .pipe(
          Effect.andThen(
            Effect.sync(() => expect(state.host(vm).httpRequests.length).toBe(before)),
          ),
        );
    }),
    expectSent: (expected: { readonly arrivals: number; readonly ok: boolean | "waiting" }) =>
      Story.do("expect the command", () =>
        Effect.gen(function* () {
          expect(received).toHaveLength(expected.arrivals);
          expect(new Set(received).size).toBe(Math.min(expected.arrivals, 1));
          const exit = sent!.pollUnsafe();
          if (expected.ok === "waiting") expect(exit).toBeUndefined();
          else expect(yield* Fiber.join(sent!)).toBe(expected.ok);
          expect(done.size).toBe(expected.ok === true ? 1 : 0);
        }),
      ),
  };
}

describe("A machine that can sleep", () => {
  it.effect("rests without attempts until the user needs it, once per request", () => {
    const t = cloud("rest-and-wake");
    return t.run(
      ...t.ready,
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ reads: 0 }),
      t.sleeps,
      Story.advance("20 seconds"),
      t.expectSleep({ power: "asleep" }),
      t.expectNoAttempt,
      t.expectCounts({ wakes: 0 }),

      t.userAsks,
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ wakes: 1 }),

      Story.advance("2 minutes"),
      t.sleeps,
      Story.advance("5 minutes"),
      t.expectSleep({ power: "asleep" }),
      t.expectCounts({ wakes: 1 }),
    );
  });

  it.effect.each(["sendsMessage", "answers"] as const)(
    "%s once when the machine stops before it confirms",
    (sends) => {
      const t = cloud(`held-command-${sends}`);
      return t.run(
        ...t.ready,
        t.holdsCommands,
        t[sends],
        Story.advance("3 minutes"),
        t.expectSent({ arrivals: 1, ok: "waiting" }),
        t.expectCounts({ sent: 0 }),
        t.wakesFail(true),
        t.sleeps,
        Story.advance("20 seconds"),
        t.expectSleep({ power: "asleep", why: "The cloud machine did not start." }),
        t.expectSent({ arrivals: 1, ok: "waiting" }),

        t.wakesFail(false),
        t.userAsks,
        Story.Client.awaitConnected(vm, { minGeneration: 2 }),
        Story.settle(),
        t.expectSent({ arrivals: 2, ok: true }),
      );
    },
  );

  it.effect("wakes for a message and returns it when the wake fails", () => {
    const t = cloud("unsent-message");
    return t.run(
      ...t.ready,
      t.sleeps,
      Story.advance("20 seconds"),
      t.wakesFail(true),
      t.sendsMessage,
      Story.advance("20 seconds"),
      t.expectSent({ arrivals: 0, ok: false }),

      t.wakesFail(false),
      t.sendsMessage,
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSent({ arrivals: 1, ok: true }),
    );
  });

  it.effect("pairs once more with a machine that lost the sign-in, and then sends", () => {
    const t = cloud("lost-sign-in");
    return t.run(
      ...t.ready,
      t.sleeps,
      t.losesSignIns(),
      Story.advance("20 seconds"),
      t.expectCounts({ pairings: 0 }),
      t.sendsMessage,
      Story.advance("20 seconds"),
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSent({ arrivals: 1, ok: true }),
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ wakes: 1, pairings: 1 }),
    );
  });

  it.effect.each([
    { how: { pairingWorks: false }, why: "It does not accept the sign-in of this device." },
    { how: { pairs: false }, why: "The cloud machine did not answer in time." },
  ])("says so when a new sign-in does not help: $why", ({ how, why }) => {
    const t = cloud("refused-sign-in");
    return t.run(
      ...t.ready,
      t.sleeps,
      t.losesSignIns(how),
      Story.advance("20 seconds"),
      t.sendsMessage,
      Story.advance("5 minutes"),
      t.expectSent({ arrivals: 0, ok: false }),
      t.expectSleep({ power: "unknown", why }),
      t.expectCounts({ wakes: 1, pairings: 1 }),

      t.losesSignIns(),
      t.userAsks,
      Story.advance("20 seconds"),
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ pairings: 2 }),
    );
  });

  it.effect("never pairs with a machine that is off, because that would wake it", () => {
    const t = cloud("refused-and-asleep");
    return t.run(
      ...t.ready,
      t.losesSignIns({ pairingWorks: false }),
      t.restarts,
      Story.advance("2 minutes"),
      t.expectCounts({ pairings: 1 }),
      t.sleeps,
      Story.advance("10 minutes"),
      t.expectSleep({ power: "asleep" }),
      t.expectCounts({ wakes: 0, pairings: 1 }),
    );
  });

  it.effect("pairs once a machine with the key is back", () => {
    const t = cloud("refused-without-key");
    return t.run(
      ...t.ready,
      t.laptopIsOn(false),
      Story.advance("20 seconds"),
      t.losesSignIns(),
      t.restarts,
      Story.advance("2 minutes"),
      t.expectCounts({ pairings: 0 }),
      t.laptopIsOn(true),
      // In small steps, because the client reads outside of the test clock what the laptop permits.
      ...Array.from({ length: 40 }, () => Story.advance("3 seconds")),
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ pairings: 1 }),
    );
  });

  it.effect("forgets why it could not pair once a machine with the key finds it asleep", () => {
    const t = cloud("asleep-without-key");
    return t.run(
      ...t.ready,
      t.laptopIsOn(false),
      Story.advance("20 seconds"),
      t.losesSignIns(),
      t.restarts,
      Story.advance("2 minutes"),
      t.sleeps,
      t.laptopIsOn(true),
      ...Array.from({ length: 40 }, () => Story.advance("3 seconds")),
      t.expectSleep({ power: "asleep" }),
      t.expectCounts({ wakes: 0, pairings: 0 }),
    );
  });

  it.effect("keeps a held message while nobody can ask Boat", () => {
    const t = cloud("boat-gone");
    return t.run(
      ...t.ready,
      t.holdsCommands,
      t.sendsMessage,
      Story.advance("5 seconds"),
      t.boatAnswers("never"),
      t.sleeps,
      Story.advance("5 seconds"),
      t.laptopReconnects,
      Story.advance("5 seconds"),
      t.boatAnswers("no"),
      Story.advance("3 minutes"),
      t.expectSent({ arrivals: 1, ok: "waiting" }),
      t.expectCounts({ wakes: 0 }),

      t.boatAnswers("yes"),
      Story.advance("90 seconds"),
      t.expectSent({ arrivals: 2, ok: true }),
      t.expectCounts({ wakes: 1 }),
    );
  });

  it.effect("waits for a machine that another device already started", () => {
    const t = cloud("starts-elsewhere");
    return t.run(
      ...t.ready,
      t.sleeps,
      t.startsElsewhere,
      t.sendsMessage,
      Story.advance("40 seconds"),
      t.expectSleep({ power: "starting" }),
      t.expectSent({ arrivals: 0, ok: "waiting" }),

      t.isUp,
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSleep({ power: "awake" }),
      t.expectSent({ arrivals: 1, ok: true }),
    );
  });

  it.effect("wakes through the machine that gives cloud agents their files", () => {
    const t = cloud("wake-through-source", { hasDesktop: true });
    return t.run(
      ...t.ready,
      Story.Client.awaitConnected(desktop),
      t.sleeps,
      Story.advance("20 seconds"),
      t.userAsks,
      Story.advance("2 seconds"),
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      t.expectCounts({ wakes: 0, desktopWakes: 1 }),
    );
  });

  it.effect("says why nothing here can wake it", () => {
    const t = cloud("no-key", { hasKey: false });
    return t.run(
      ...t.ready,
      t.sleeps,
      Story.advance("20 seconds"),
      t.expectSleep({
        power: "unknown",
        why: "It cannot be woken from here, because no machine with a Boat API key is connected.",
      }),
    );
  });
});
