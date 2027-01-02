import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import { BOAT_MOVE_PROMPT_MAX_CHARS, type BoatOriginal } from "@t3tools/contracts/boat/threadMove";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { scopeThreadShell } from "../state/models.ts";
import { createEnvironmentThreadShellAtoms } from "../state/threadShell.ts";
import { threadHandoffClosesComposer } from "../state/peerLinks.ts";
import { projectMoves } from "./moveShells.ts";
import { v2ShellSnapshot, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import {
  cancelledMoveDraft,
  canContinueElsewhere,
  cloudMoveRequest,
  cloudMoveWaitStatus,
  cloudMovePromptTooLong,
  prefersCloud,
  cloudMoveModel,
  createThreadMoveAtoms,
  settleOriginal,
} from "./threadMove.ts";

const hostId = EnvironmentId.make("starter");
const original: BoatOriginal = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("original"),
  handoffId: "move-1",
  unsettledAt: null,
  lastPosition: 2,
};
const originalKey = scopedThreadKey(original);
const inCloud = { environmentId: EnvironmentId.make("cloud-1"), threadId: ThreadId.make("moved") };
const run = (ordinal: number, status: OrchestrationV2Run["status"] = "completed") => ({
  id: RunId.make(`run-${ordinal}`),
  ordinal,
  status,
});

/** What the original's machine does with the last look and the settlement. */
const settling = (
  runs: ReadonlyArray<ReturnType<typeof run>>,
  refusal?: string,
  reopened = false,
) =>
  Effect.gen(function* () {
    const commands: OrchestrationV2Command[] = [];
    const supervisor = {
      target: new PrimaryConnectionTarget({
        environmentId: original.environmentId,
        label: "Laptop",
        httpBaseUrl: "http://laptop.test",
        wsBaseUrl: "ws://laptop.test",
      }),
      session: yield* SubscriptionRef.make(
        Option.some({
          client: {
            [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: () =>
              Effect.succeed({
                runs,
                thread: { unsettledAt: reopened ? DateTime.makeUnsafe(1) : null },
              }),
            [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) => {
              commands.push(command);
              return refusal
                ? Effect.fail(
                    new OrchestrationV2DispatchCommandError({
                      commandId: command.commandId,
                      commandType: command.type,
                      message: refusal,
                    }),
                  )
                : Effect.succeed({ sequence: 1 });
            },
          },
        }),
      ),
    } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    const outcome = yield* settleOriginal(original).pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    );
    return { outcome, commands };
  });

describe("the last look at the original", () => {
  it.effect("settles exactly the turn that it saw, under one id for every window", () =>
    Effect.gen(function* () {
      // A turn that was rewound before the move is still the newest one that the server knows.
      const { outcome, commands } = yield* settling([run(1), run(2), run(3, "rolled_back")]);
      expect(outcome).toBe("settled");
      expect(commands).toEqual([
        {
          type: "thread.settle",
          commandId: "command:boat-move:move-1:settle",
          threadId: original.threadId,
          expectedLatestRunId: "run-3",
        },
      ]);
    }),
  );

  it.effect("leaves it open after another turn, a queued message or a rewind", () =>
    Effect.gen(function* () {
      for (const runs of [
        [run(1), run(2), run(3)],
        [run(1), run(2), run(3, "queued")],
        [run(1), run(2, "rolled_back")],
      ]) {
        expect(yield* settling(runs)).toEqual({ outcome: "went-on", commands: [] });
      }
    }),
  );

  it.effect("does not settle a manually reopened original even after a reload", () =>
    Effect.gen(function* () {
      const result = yield* settling([run(1), run(2)], undefined, true);
      expect(result.commands).toEqual([]);
    }),
  );

  it.effect("treats a turn that starts right after the look like one before it", () =>
    Effect.gen(function* () {
      const { outcome } = yield* settling([run(1), run(2)], "The thread received another run.");
      expect(outcome).toBe("went-on");
    }),
  );
});

it("returns both messages to the original or keeps attachments in a separate draft", () => {
  expect(cancelledMoveDraft(inCloud.threadId, "local", "cloud", false)).toEqual({
    action: "append",
    prompt: "local\n\ncloud",
  });
  expect(cancelledMoveDraft(inCloud.threadId, "local", "cloud", true)).toEqual({
    action: "separate",
    draftId: "boat-move-moved",
  });
  expect(cancelledMoveDraft(inCloud.threadId, null, "cloud", true)).toEqual({ action: "restore" });
});

it("waits only for the confirmed turn and cancels for a steer, a new turn or a move elsewhere", () => {
  const thread = scopeThreadShell(original.environmentId, {
    ...v2ThreadShell,
    latestRunId: RunId.make("asking"),
    activeRunId: RunId.make("asking"),
    status: "running",
  });
  const idle = scopeThreadShell(original.environmentId, {
    ...v2ThreadShell,
    latestRunId: RunId.make("asking"),
  });
  expect(cloudMoveWaitStatus(thread, thread)).toBe("waiting");
  expect(cloudMoveWaitStatus(thread, idle)).toBe("ready");
  expect(
    cloudMoveWaitStatus(thread, { ...thread, latestUserMessageAt: "2026-01-02T00:00:00Z" }),
  ).toBe("changed");
  expect(
    cloudMoveWaitStatus(
      thread,
      scopeThreadShell(original.environmentId, {
        ...v2ThreadShell,
        latestRunId: RunId.make("later"),
      }),
    ),
  ).toBe("changed");
  expect(
    cloudMoveWaitStatus(thread, {
      ...idle,
      handoff: { ...inCloud, state: "departed", handoffId: "linked", label: "Other" },
    }),
  ).toBe("unavailable");
  expect(cloudMoveWaitStatus(thread, { ...idle, archivedAt: "2026-01-02T00:00:00Z" })).toBe(
    "unavailable",
  );
  expect(cloudMoveWaitStatus(thread, null)).toBe("unavailable");
});

it("keeps the full instructions on retry and detects when they leave no room for the VM notice", () => {
  const thread = scopeThreadShell(original.environmentId, v2ThreadShell);
  const move = (continuationPrompt: string, retry = false) =>
    cloudMoveRequest({
      thread,
      starterId: hostId,
      project: {
        source: "github",
        title: "Project",
        repositoryUrl: "https://github.com/example/project",
      },
      handoffId: original.handoffId,
      conversation: { lastPosition: 2, unsettledAt: null, messages: [] },
      modelSelection: thread.modelSelection,
      includeUncommitted: true,
      card: { ...(!retry && { id: TurnItemId.make("card") }), continuationPrompt },
    }).conversation;
  expect(move("Run the tests.").continuationPrompt).toBe("Run the tests.");
  const continuationPrompt = "a".repeat(BOAT_MOVE_PROMPT_MAX_CHARS);
  expect(cloudMovePromptTooLong({ continuationPrompt })).toBe(false);
  expect(move(continuationPrompt, true).continuationPrompt).toBe(continuationPrompt);
  expect(cloudMovePromptTooLong({ continuationPrompt: continuationPrompt + "!" })).toBe(true);
});

it("selects Cloud when the agent names it or there are no other machines", () => {
  expect(prefersCloud(EnvironmentId.make("Cloud"), true)).toBe(true);
  const card = { environmentId: EnvironmentId.make("Cloud (files)") };
  expect(prefersCloud(card.environmentId, true)).toBe(true);
  const thread = scopeThreadShell(original.environmentId, v2ThreadShell);
  const request = (starterId: EnvironmentId) =>
    cloudMoveRequest({
      thread,
      card,
      starterId,
      handoffId: original.handoffId,
      project: {
        source: "github",
        environmentId: thread.environmentId,
        title: "Project",
        repositoryUrl: "https://github.com/example/project",
        subdirectory: "app",
      },
      conversation: { lastPosition: 2, unsettledAt: null, messages: [] },
      modelSelection: thread.modelSelection,
      includeUncommitted: false,
    });
  expect(request(thread.environmentId).files).toBe(true);
  expect(request(EnvironmentId.make("other")).project).toEqual({
    source: "files",
    environmentId: thread.environmentId,
    title: "Project",
    subdirectory: "app",
  });
  expect(prefersCloud(undefined, false)).toBe(true);
  expect(prefersCloud(hostId, true)).toBe(false);
});

describe("moves on the starter", () => {
  const moveSend = (state: BoatThreadSend["state"], id = original): BoatThreadSend => ({
    ...inCloud,
    original: id,
    projectId: ProjectId.make("project"),
    title: "Fix the build",
    textStart: null,
    attachments: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    modelSelection: null,
    runtimeMode: null,
    group: null,
    localWork: null,
    state,
  });
  const sent = moveSend({ phase: "sent", sentAt: "2026-01-01T00:01:00.000Z" });
  const cloudOf = (state: Partial<BoatCloudState>): BoatCloudState => ({
    template: { status: "checking" },
    threadVms: [],
    sends: [],
    forcedStops: [],
    packing: [],
    agentFilesProblems: [],
    ...state,
  });

  function setup(first: BoatCloudState, deleted: ThreadId[] = []) {
    const registry = AtomRegistry.make();
    const cloudAtom = Atom.make<BoatCloudState | null>(first).pipe(Atom.keepAlive);
    const connected = Atom.make(true).pipe(Atom.keepAlive);
    const threadAtom = Atom.make({
      settledOverride: null as "settled" | "active" | null,
      archivedAt: null,
      latestRun: { runId: RunId.make("run-2") } as { runId: RunId } | null,
    }).pipe(Atom.keepAlive);
    const target = new PrimaryConnectionTarget({
      environmentId: hostId,
      label: "Starter",
      httpBaseUrl: "http://starter.test",
      wsBaseUrl: "ws://starter.test",
    });
    const deletedAtom = Atom.make(deleted);
    const removedAtom = Atom.make(new Set<string>());
    const starters = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([[hostId, { target, profile: Option.none(), enabled: true }]]),
    });
    const moves = createThreadMoveAtoms({
      catalogValueAtom: starters,
      cloudAtom: () => cloudAtom,
      connectedAtom: () => connected,
      deletedAtom,
      removedAtom,
      settleableAtom: () => threadAtom as never,
    });
    return {
      registry,
      cloudAtom,
      threadAtom,
      connected,
      moves,
      deletedAtom,
      removedAtom,
      target,
      starters,
    };
  }

  it("keeps a removed move's draft link and lets a failed move start over", () => {
    const { registry, moves, cloudAtom, removedAtom } = setup(
      cloudOf({ moves: [{ ...inCloud, original }] }),
    );
    const destination = scopedThreadKey(inCloud);
    registry.set(removedAtom, new Set([scopedThreadKey({ ...inCloud, environmentId: hostId })]));
    expect(registry.get(moves.moveAtom(originalKey))?.delivered).toBe(true);
    registry.set(removedAtom, new Set([destination]));
    expect(registry.get(moves.moveAtom(originalKey))).toBeNull();
    expect(registry.get(moves.originalsAtom).get(destination)).toEqual(original);
    registry.set(
      cloudAtom,
      cloudOf({ sends: [moveSend({ phase: "failed", failure: { reason: "no-answer" } })] }),
    );
    expect(registry.get(moves.moveAtom(originalKey))?.delivered).toBe(false);
  });

  function setupShells() {
    const { registry, moves, cloudAtom, deletedAtom, target, starters } = setup(
      cloudOf({ sends: [moveSend({ phase: "delivering" })] }),
    );
    const catalogValueAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map(
        [original.environmentId, inCloud.environmentId].map((id) => [
          id,
          { target, profile: Option.none(), enabled: true },
        ]),
      ),
    });
    const source = { ...v2ThreadShell, id: original.threadId };
    const group = { id: "launch", name: "Launch week" };
    const destination = { ...v2ThreadShell, id: inCloud.threadId, group };
    const groups = Atom.family((id: EnvironmentId) => Atom.make(id === original.environmentId));
    const snapshots = Atom.family((_id: EnvironmentId) => Atom.make(v2ShellSnapshot));
    const gone = Atom.make(false);
    const ordinal = Atom.make<number | "pending" | "unavailable">(2);
    const hiddenThreadTagsAtom = () => Atom.make(null);
    const shells = createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom: projectMoves(
        {
          catalogValueAtom,
          moves,
          snapshotAtom: snapshots,
          hiddenThreadTagsAtom,
          goneAtom: () => gone,
        },
        (get) => get(ordinal),
      ),
      hiddenThreadTagsAtom,
      threadGroupsEnabledAtom: groups,
      groupOriginsAtom: moves.originalsAtom,
      connectionPhaseAtom: () => Atom.make("connected" as const),
      shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
      threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    });
    const rows = () => registry.get(shells.navigationThreadShellsAtom).map((row) => row.id);
    const handoff = () => registry.get(shells.threadShellAtom(original))?.handoff;
    registry.set(snapshots(original.environmentId), { ...v2ShellSnapshot, threads: [source] });
    registry.set(snapshots(inCloud.environmentId), { ...v2ShellSnapshot, threads: [] });
    const arrived = cloudOf({ moves: [{ ...inCloud, original }] });
    const listDestination = () =>
      registry.set(snapshots(inCloud.environmentId), {
        ...v2ShellSnapshot,
        threads: [destination],
      });
    return {
      registry,
      moves,
      cloudAtom,
      deletedAtom,
      target,
      starters,
      catalogValueAtom,
      snapshots,
      gone,
      ordinal,
      groups,
      group,
      shells,
      rows,
      handoff,
      arrived,
      listDestination,
      source,
    };
  }

  it("keeps a partial VM import out of the list through failure and retry while the original is listed", () => {
    const { registry, cloudAtom, rows, handoff, arrived, listDestination, snapshots, source } =
      setupShells();
    listDestination();
    expect(rows()).toEqual([original.threadId]);
    registry.set(
      cloudAtom,
      cloudOf({ sends: [moveSend({ phase: "failed", failure: { reason: "no-answer" } })] }),
    );
    expect(handoff()).toBeNull();
    expect(rows()).toEqual([original.threadId]);
    registry.set(snapshots(original.environmentId), { ...v2ShellSnapshot, threads: [] });
    expect(rows()).toEqual([inCloud.threadId]);
    registry.set(snapshots(original.environmentId), { ...v2ShellSnapshot, threads: [source] });
    registry.set(cloudAtom, cloudOf({ sends: [moveSend({ phase: "delivering" })] }));
    expect(handoff()).toBeNull();
    expect(rows()).toEqual([original.threadId]);
    registry.set(cloudAtom, arrived);
    expect(rows()).toEqual([inCloud.threadId]);
  });

  it("requires a verified position before replacing an older handoff or hiding the source", () => {
    const {
      registry,
      cloudAtom,
      snapshots,
      ordinal,
      rows,
      handoff,
      arrived,
      listDestination,
      source,
    } = setupShells();
    const failed = {
      state: "failed" as const,
      label: "Peer",
      environmentId: hostId,
      handoffId: "older",
      lastError: "offline",
    };
    registry.set(snapshots(original.environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...source, handoff: failed }],
    });
    expect(handoff()).toEqual(failed);
    registry.set(ordinal, "pending");
    listDestination();
    registry.set(cloudAtom, arrived);
    expect(handoff()).toEqual(failed);
    expect(rows()).toContain(original.threadId);
    registry.set(ordinal, "unavailable");
    expect(handoff()).toEqual(failed);
    expect(rows()).toEqual([original.threadId, inCloud.threadId]);
    registry.set(ordinal, 2);
    expect(rows()).toEqual([inCloud.threadId]);
    registry.set(ordinal, "pending");
    expect(handoff()?.state).toBe("departed");
    registry.set(snapshots(original.environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...source, latestRunId: RunId.make("newer") }],
    });
    expect(handoff()).toBeNull();
    expect(rows()).toContain(original.threadId);
  });

  it("allows work but no duplicate move while the starter is unreachable, then keeps later work", () => {
    const {
      registry,
      starters,
      target,
      handoff,
      cloudAtom,
      moves,
      source,
      snapshots,
      ordinal,
      arrived,
      listDestination,
      rows,
    } = setupShells();
    const move = moves.moveAtom(scopedThreadKey(original));
    const pending = moves.pendingMoveAtom(original.environmentId, original.threadId);
    const thread = scopeThreadShell(original.environmentId, source);
    registry.set(cloudAtom, cloudOf({ sends: [moveSend({ phase: "waiting", vm: "starting" })] }));
    expect(threadHandoffClosesComposer(handoff())).toBe(false);
    expect(registry.get(pending)).toBe(true);
    expect(registry.get(moves.pendingMoveAtom(inCloud.environmentId, original.threadId))).toBe(
      false,
    );
    expect(canContinueElsewhere(thread, registry.get(move), true)).toBe(false);
    registry.set(cloudAtom, null);
    expect(handoff()).toBeNull();
    expect(registry.get(pending)).toBe(true);
    expect(canContinueElsewhere(thread, registry.get(move), true)).toBe(false);
    const enabled = registry.get(starters);
    registry.set(starters, {
      isReady: true,
      entries: new Map([[hostId, { target, profile: Option.none(), enabled: false }]]),
    });
    expect(handoff()).toBeNull();
    expect(canContinueElsewhere(thread, registry.get(move), true)).toBe(false);
    registry.set(snapshots(original.environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...source, latestRunId: RunId.make("later") }],
    });
    registry.set(starters, enabled);
    registry.set(ordinal, "pending");
    listDestination();
    registry.set(cloudAtom, arrived);
    expect(handoff()).toBeNull();
    registry.set(ordinal, 3);
    expect(rows()).toEqual([original.threadId, inCloud.threadId]);
    expect(registry.get(pending)).toBe(false);
    expect(canContinueElsewhere(thread, registry.get(move), true)).toBe(true);
  });

  it("shows a continuation's imported group according to the original machine's preference", () => {
    const { registry, cloudAtom, arrived, listDestination, groups, group, shells } = setupShells();
    listDestination();
    registry.set(cloudAtom, arrived);
    expect(registry.get(groups(inCloud.environmentId))).toBe(false);
    expect(registry.get(shells.navigationThreadShellsAtom)[0]?.group).toEqual(group);
    registry.set(groups(original.environmentId), false);
    expect(registry.get(shells.navigationThreadShellsAtom).map((row) => row.group)).toEqual([
      undefined,
    ]);
  });

  it("follows only an unchanged original with a listed, usable continuation", () => {
    const {
      registry,
      cloudAtom,
      deletedAtom,
      target,
      starters,
      catalogValueAtom,
      gone,
      ordinal,
      rows,
      handoff,
      arrived,
      listDestination,
    } = setupShells();
    expect(handoff()).toBeNull();
    expect(threadHandoffClosesComposer(handoff())).toBe(false);
    registry.set(
      cloudAtom,
      cloudOf({ sends: [moveSend({ phase: "failed", failure: { reason: "no-answer" } })] }),
    );
    expect(handoff()).toBeNull();
    registry.set(cloudAtom, cloudOf({ cancelledMoves: [original] }));
    expect(handoff()).toBeNull();

    registry.set(cloudAtom, arrived);
    expect(rows()).toEqual([original.threadId]);
    expect(handoff()).toBeNull();
    listDestination();
    expect(handoff()).toMatchObject({ ...inCloud, state: "departed" });
    expect(rows()).toEqual([inCloud.threadId]);
    registry.set(cloudAtom, null);
    expect(rows()).toEqual([inCloud.threadId]);
    const enabled = registry.get(starters);
    registry.set(starters, {
      isReady: true,
      entries: new Map([[hostId, { target, profile: Option.none(), enabled: false }]]),
    });
    expect(rows()).toEqual([inCloud.threadId]);
    registry.set(starters, enabled);
    const paired = registry.get(catalogValueAtom);
    const entries = new Map(paired.entries);
    entries.delete(inCloud.environmentId);
    registry.set(catalogValueAtom, { isReady: true, entries });
    expect(rows()).toEqual([original.threadId]);
    expect(handoff()).toBeNull();
    registry.set(catalogValueAtom, paired);
    registry.set(gone, true);
    expect(handoff()).toBeNull();
    expect(rows()).toContain(original.threadId);
    registry.set(gone, false);
    registry.set(deletedAtom, [inCloud.threadId]);
    expect(handoff()).toBeNull();
    registry.set(deletedAtom, []);
    registry.set(cloudAtom, arrived);
    registry.set(ordinal, 3);
    expect(rows()).toEqual([original.threadId, inCloud.threadId]);
    expect(handoff()).toBeNull();
    registry.set(ordinal, 2);
    expect(rows()).toEqual([inCloud.threadId]);
    registry.set(cloudAtom, cloudOf({}));
    expect(handoff()).toBeNull();
    expect(rows()).toContain(original.threadId);
  });

  it("requires a fresh confirmation after reconnect and never settles a cancelled move", async () => {
    const { registry, cloudAtom, connected, moves } = setup(
      cloudOf({ moves: [{ ...inCloud, original }] }),
    );
    registry.set(connected, false);
    const confirmations: string[] = [];
    const settled: string[] = [];
    const stop = moves.settleOriginals(
      registry,
      async ({ threadId }) => {
        confirmations.push(threadId);
        return false;
      },
      async ({ handoffId }) => {
        settled.push(handoffId);
        return "settled";
      },
    );
    expect(confirmations).toEqual([]);
    registry.set(connected, true);
    await Promise.resolve();
    expect(confirmations).toEqual([inCloud.threadId]);
    registry.set(cloudAtom, cloudOf({ cancelledMoves: [original] }));
    expect(registry.get(moves.uncertainAtom(originalKey))).toBe(true);
    expect(registry.get(moves.moveAtom(originalKey))).toBeNull();
    expect(settled).toEqual([]);
    stop();
  });

  it("keeps a failed move cancellable on the original after deletion elsewhere", () => {
    const failed = moveSend({ phase: "failed", failure: { reason: "no-answer" } });
    const { registry, cloudAtom, moves } = setup(cloudOf({ sends: [failed] }), [failed.threadId]);
    const current = () => registry.get(moves.moveAtom(originalKey));
    expect(current()?.send).toEqual(failed);
    registry.set(cloudAtom, cloudOf({ cancelledMoves: [original] }));
    expect(current()).toBeNull();
    expect(registry.get(moves.uncertainAtom(originalKey))).toBe(true);
    registry.set(cloudAtom, cloudOf({ moves: [{ ...inCloud, original }] }));
    expect(current()).toBeNull();
  });

  it("finishes a move that arrived while the original was settled", () => {
    const { registry, cloudAtom, threadAtom, moves } = setup(cloudOf({}));
    const checked: string[] = [];
    const stop = moves.settleOriginals(
      registry,
      async ({ threadId }) => {
        checked.push(threadId);
        return true;
      },
      async () => "settled",
    );
    registry.update(threadAtom, (thread) => ({ ...thread, settledOverride: "settled" as const }));
    registry.set(cloudAtom, cloudOf({ moves: [{ ...inCloud, original }] }));
    registry.update(threadAtom, (thread) => ({ ...thread, settledOverride: "active" as const }));
    expect(checked).toEqual([]);
    stop();
  });

  it("looks at the original only once the starter says that Cloud has the thread", async () => {
    const { registry, cloudAtom, threadAtom, moves } = setup(
      cloudOf({ sends: [moveSend({ phase: "delivering" })] }),
    );
    const looks: string[] = [];
    let answer: "settled" | "went-on" | null = null;
    const stop = moves.settleOriginals(
      registry,
      async () => true,
      async ({ handoffId }) => {
        looks.push(handoffId);
        return answer;
      },
    );
    expect(looks).toEqual([]);

    registry.set(cloudAtom, cloudOf({ sends: [sent], moves: [{ ...inCloud, original }] }));
    await Promise.resolve();
    expect(looks).toEqual(["move-1"]);
    await Promise.resolve();
    // Without an answer it looks again as soon as anything changes.
    answer = "settled";
    registry.update(threadAtom, (thread) => ({ ...thread }));
    await Promise.resolve();
    expect(looks).toHaveLength(2);
    await Promise.resolve();

    // The user reopened it without a new message, which is not for the app to undo.
    registry.update(threadAtom, (thread) => ({ ...thread, settledOverride: "settled" as const }));
    registry.update(threadAtom, (thread) => ({ ...thread, settledOverride: "active" as const }));
    expect(looks).toHaveLength(2);
    expect(registry.get(moves.wentOnAtom).size).toBe(0);

    answer = "went-on";
    registry.update(threadAtom, () => ({
      settledOverride: null,
      archivedAt: null,
      latestRun: { runId: RunId.make("run-3") },
    }));
    await Promise.resolve();
    expect(looks).toHaveLength(3);
    await Promise.resolve();
    expect([...registry.get(moves.wentOnAtom)]).toEqual(["move-1"]);
    stop();
  });

  it("follows a second move of the same thread and keeps the link of an old one", () => {
    const { registry, cloudAtom, moves } = setup(cloudOf({ moves: [{ ...inCloud, original }] }));
    const move = () => registry.get(moves.moveAtom(originalKey))!;
    expect(move().delivered).toBe(true);
    const again = moveSend(
      { phase: "failed", failure: { reason: "vm-failed" } },
      { ...original, handoffId: "move-2" },
    );
    registry.set(
      cloudAtom,
      cloudOf({
        sends: [{ ...again, threadId: ThreadId.make("again") }],
        moves: [{ ...inCloud, original }],
      }),
    );
    expect(move().original.handoffId).toBe("move-2");
    expect(move().delivered).toBe(false);
  });
});

it("keeps the thread's model where the starter has the same agent, under whatever name", () => {
  const agent = (instanceId: string, driver: string, slug: string) =>
    ({ instanceId: ProviderInstanceId.make(instanceId), driver, models: [{ slug }] }) as never;
  const selection = {
    instanceId: ProviderInstanceId.make("work-claude"),
    model: "opus",
    options: [{ id: "effort", value: "high" }],
  };
  const agents = [agent("other", "codex", "opus"), agent("claude", "claudeAgent", "opus")];
  expect(cloudMoveModel(agents, selection, "claudeAgent")).toEqual({
    ...selection,
    instanceId: "claude",
  });
  expect(cloudMoveModel(agents, { ...selection, model: "gone" }, "claudeAgent")).toBeNull();
});
