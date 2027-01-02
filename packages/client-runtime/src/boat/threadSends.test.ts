import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import type { BoatThreadPresence } from "@t3tools/contracts/boat/threadDelete";
import {
  BoatRetrySendInput,
  type BoatThreadSend,
  type BoatThreadSendFailure,
  BoatThreadSendError,
} from "@t3tools/contracts/boat/threadSend";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type MachineSleep,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { v2Project, v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import { createCloudArchiveAtoms } from "./archivedThreads.ts";
import type { CloudThreadCopies } from "./threadCopies.ts";
import {
  canReuseVmAfterEdit,
  fileSources,
  needsGitHubAccess,
  retryCloudSend,
  sendActions,
  type SendActionKind,
  createSentThreadAtoms,
  createThreadSendAtoms,
  watchFileTransfers,
} from "./threadSends.ts";
import { isThreadMachine } from "./threadMachines.ts";

const hostId = EnvironmentId.make("laptop");
const vmId = EnvironmentId.make("cloud-thread");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "opus" };

const target = new PrimaryConnectionTarget({
  environmentId: hostId,
  label: "Laptop",
  httpBaseUrl: "http://laptop.test",
  wsBaseUrl: "ws://laptop.test",
});
const entryOf = (environmentId: EnvironmentId): ConnectionCatalogEntry => ({
  target: new PrimaryConnectionTarget({ ...target, environmentId }),
  profile: Option.none(),
  enabled: true,
});

const vmEntry: ConnectionCatalogEntry = {
  target: new BearerConnectionTarget({ environmentId: vmId, label: "Cloud", connectionId: "vm" }),
  enabled: true,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: "vm",
      environmentId: vmId,
      label: "Cloud",
      httpBaseUrl: "https://vm.test",
      wsBaseUrl: "wss://vm.test",
      threadMachine: true,
    }),
  ),
};

const send = (state: BoatThreadSend["state"]): BoatThreadSend => ({
  environmentId: vmId,
  projectId,
  threadId,
  title: "Fix the build",
  textStart: state.phase === "sent" ? null : "Fix the build",
  attachments: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  modelSelection,
  runtimeMode: null,
  group: null,
  localWork: null,
  state,
});
const sent = send({ phase: "sent", sentAt: "2026-01-01T00:01:00.000Z" });
const delivering = send({ phase: "delivering" });

const copy: BoatThreadCopy = {
  environmentId: vmId,
  threadId,
  copyId: "copy-1",
  title: "Fix the build",
  projectId,
  projectTitle: "App",
  repository: "me/app",
  outcome: "completed",
  needsAnswer: false,
  endedAt: "2026-01-01T01:00:00.000Z",
  savedAt: "2026-01-01T01:10:00.000Z",
  missing: [],
  freshness: "current",
  unknownBecause: null,
  disk: "kept",
  work: {
    state: "none",
    savedAt: null,
    branch: null,
    commits: 0,
    uncommittedFiles: 0,
    changedFiles: 0,
    additions: 0,
    deletions: 0,
    leftOut: [],
  },
};
const copiesOf = (change: Partial<BoatThreadCopy> = {}): CloudThreadCopies =>
  new Map([[vmId, { hostId, copy: { ...copy, ...change } }]]);

const listOf = (
  ...threads: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id"> & Partial<OrchestrationV2ThreadShell>
  >
) =>
  ({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [],
    threads,
    archivedThreads: [],
  }) as unknown as OrchestrationV2ShellSnapshot;

function setUp() {
  const registry = AtomRegistry.make();
  const catalogAtom = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([[hostId, entryOf(hostId)]]),
  });
  const sendsAtom = Atom.make<ReadonlyArray<BoatThreadSend>>([]);
  const listAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(null);
  const statusAtom = Atom.make<EnvironmentShellState["status"]>("empty");
  const copiesAtom = Atom.make<CloudThreadCopies>(new Map());
  const removedAtom = Atom.make(new Set<string>());
  const settlementsAtom = Atom.make(
    new Map<string, { settled: boolean; at: string; copyId?: string }>(),
  );
  const deletedAtom = Atom.make<ReadonlyArray<ThreadId>>([]);
  const familyAtom = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily>>(
    AsyncResult.initial(true),
  );
  const presenceAtom = Atom.make<AsyncResult.AsyncResult<BoatThreadPresence["state"]>>(
    AsyncResult.initial(true),
  );
  const arrivedAtom = Atom.make<ReadonlyArray<ThreadId>>([]);
  const lostAtom = Atom.make<ReadonlyArray<ThreadId>>([]);
  const sleepAtom = Atom.make<MachineSleep>({
    power: "unknown",
    problem: null,
    wakeProblem: null,
    wakeRequest: null,
  });
  const emptyAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(null);
  const connectionAtom = Atom.make(
    AsyncResult.success<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE),
  );
  const snapshotAtom = (id: EnvironmentId) => (id === vmId ? listAtom : emptyAtom);
  const sends = createThreadSendAtoms({
    catalogValueAtom: catalogAtom,
    sendsAtom: () => sendsAtom,
    copiesAtom,
    deletedAtom,
    removedAtom,
    settlementsAtom,
    snapshotAtom,
    connectionStateAtom: () => connectionAtom,
    sleepAtom: () => sleepAtom,
  });
  const threads = createSentThreadAtoms({
    sends,
    snapshotAtom,
    shellStatusAtom: () => statusAtom,
    threadFamilyAtom: () => familyAtom,
    presenceAtom: () => presenceAtom,
    arrivedAtom,
    lostAtom,
  });
  const movedKeys = Atom.make<readonly string[]>([]);
  const confirmedDeletionsAtom = threads.confirmedDeletionsAtom((get) => get(movedKeys));
  registry.mount(threads.snapshotAtom(vmId));
  registry.mount(threads.arrivedIdsAtom);
  registry.mount(threads.lostIdsAtom);
  const archives = createCloudArchiveAtoms({
    sends,
    snapshotAtom: threads.snapshotAtom,
    archiveAtom: () => Atom.make(AsyncResult.initial<OrchestrationV2ArchivedShellSnapshot>(true)),
  });
  return {
    registry,
    sends,
    archives,
    set: registry.set.bind(registry),
    atoms: {
      movedKeys,
      catalogAtom,
      sendsAtom,
      copiesAtom,
      deletedAtom,
      removedAtom,
      settlementsAtom,
      listAtom,
      statusAtom,
      familyAtom,
      presenceAtom,
      arrivedAtom,
      lostAtom,
      sleepAtom,
    },
    threads: () => registry.get(threads.snapshotAtom(vmId))?.threads ?? [],
    power: () => {
      const state = registry.get(sends.connectionStateAtom(vmId));
      return AsyncResult.isSuccess(state) ? state.value.sleep?.power : undefined;
    },
    rows: () =>
      (registry.get(threads.snapshotAtom(vmId))?.threads ?? []).map(({ id, title }) => ({
        id,
        // Only the real one has no title here.
        standsIn: title !== undefined,
      })),
    arrived: () => registry.get(threads.arrivedIdsAtom),
    lost: () => registry.get(threads.lostIdsAtom),
    confirmedDeletions: () => registry.get(confirmedDeletionsAtom),
    pair: () =>
      registry.set(catalogAtom, {
        ...registry.get(catalogAtom),
        entries: new Map([
          [hostId, entryOf(hostId)],
          [vmId, vmEntry],
        ]),
      }),
  };
}

const standIn = [{ id: threadId, standsIn: true }];
const real = [{ id: threadId, standsIn: false }];

describe("a thread that its machine still sends", () => {
  it("claims a fallback once the project and session reconnect without a new send", () => {
    const registry = AtomRegistry.make();
    const waiting = (tryId: string): BoatThreadSend => ({
      ...send({ phase: "waiting", vm: "cloning" }),
      source: "github",
      repositoryUrl: "https://github.com/me/app",
      transfer: { from: hostId, tryId, phase: "waiting", bytes: 0 },
    });
    const entries = (tryId: string) => new Map([[vmId, { hostId, send: waiting(tryId) }]]);
    const sends = Atom.make(entries("first"));
    const project = Atom.make(false);
    const session = Atom.make(false);
    const claims: string[] = [];
    const stop = watchFileTransfers(
      registry,
      sends,
      (get) => get(project) && get(session),
      (_, tryId) => claims.push(tryId),
    );
    registry.set(project, true);
    expect(claims).toEqual([]);
    registry.set(session, true);
    expect(claims).toEqual(["first"]);
    registry.set(sends, entries("first"));
    registry.set(sends, entries("second"));
    stop();
    registry.set(sends, entries("third"));
    expect(claims).toEqual(["first", "second"]);
  });

  it("offers the fix first and always a way to keep the message", () => {
    const failures: ReadonlyArray<readonly [BoatThreadSendFailure, SendActionKind]> = [
      [{ reason: "vm-failed" }, "retry"],
      [{ reason: "template-outdated" }, "cloud-settings"],
      [{ reason: "model-unavailable", model: "opus" }, "take-back"],
      [{ reason: "agent-unavailable", agent: "Claude" }, "agent-sign-in"],
      [{ reason: "project-failed", message: "", githubAccess: true }, "connect-github"],
      [{ reason: "boat", problem: { reason: "payment-required" } }, "billing"],
    ];
    for (const [failure, first] of failures) {
      const actions = sendActions(send({ phase: "failed", failure }), failure, false);
      expect(actions[0]).toBe(first);
      expect(actions).toEqual(expect.arrayContaining(["retry", "take-back"]));
    }
  });

  it("keeps the source separate from the sender even before pairing and after a copy replaces the send", () => {
    const { atoms, registry, sends, set } = setUp();
    const projectEnvironmentId = EnvironmentId.make("source");
    set(atoms.sendsAtom, [{ ...delivering, projectEnvironmentId, projectTitle: "Other project" }]);
    expect(registry.get(sends.projectAtom(vmId))?.title).toBe("Other project");
    expect(registry.get(sends.sourceAtom(vmId))).toBe(projectEnvironmentId);
    expect(registry.get(sends.hostAtom(vmId))).toBe(hostId);
    set(atoms.sendsAtom, []);
    set(
      atoms.copiesAtom,
      new Map([
        [
          vmId,
          {
            hostId,
            copy: { ...copy, projectEnvironmentId, repository: "", source: "empty" as const },
          },
        ],
      ]),
    );
    expect(registry.get(sends.sourceAtom(vmId))).toBe(projectEnvironmentId);
    expect(registry.get(sends.projectAtom(vmId))?.repositoryIdentity).toBeNull();
  });

  it("has one row at every moment, whichever list is first", () => {
    for (const listFirst of [true, false]) {
      const { atoms, pair, rows, set } = setUp();
      set(atoms.sendsAtom, [delivering]);
      expect(rows()).toEqual(standIn);
      pair();
      set(atoms.statusAtom, "live");
      set(atoms.listAtom, listOf());
      expect(rows()).toEqual(standIn);
      const steps = [
        () => set(atoms.sendsAtom, [sent]),
        () => set(atoms.listAtom, listOf({ id: threadId })),
      ];
      for (const step of listFirst ? steps.toReversed() : steps) {
        step();
        expect(rows()).toHaveLength(1);
      }
      expect(rows()).toEqual(real);
    }
  });

  it("shows on a client that never paired, where its VM can sleep and be woken", () => {
    const { atoms, power, registry, rows, sends, set } = setUp();
    set(atoms.sendsAtom, [sent]);
    set(atoms.sleepAtom, { ...registry.get(atoms.sleepAtom), power: "asleep" });
    expect(rows()).toEqual(standIn);
    expect(isThreadMachine(registry.get(sends.catalogValueAtom).entries.get(vmId))).toBe(true);
    expect(power()).toBe("asleep");
  });

  it("does not remember an early VM shell as proof that a move arrived", () => {
    const { arrived, atoms, pair, rows, set } = setUp();
    const original = {
      environmentId: hostId,
      threadId: ThreadId.make("original"),
      handoffId: "move",
      lastPosition: 1,
    };
    set(atoms.sendsAtom, [{ ...send({ phase: "delivering" }), original }]);
    pair();
    set(atoms.statusAtom, "live");
    set(atoms.listAtom, listOf({ id: threadId }));
    expect(arrived()).toEqual([]);
    expect(rows()).toEqual(standIn);
    set(atoms.sendsAtom, [{ ...sent, original }]);
    expect(arrived()).toEqual([threadId]);
    expect(rows()).toEqual(real);
  });

  it("does not come back once the user archived the real one", () => {
    const { arrived, atoms, pair, rows, set } = setUp();
    set(atoms.sendsAtom, [sent]);
    pair();
    set(atoms.listAtom, listOf({ id: threadId }));
    expect(arrived()).toEqual([threadId]);
    set(atoms.arrivedAtom, arrived());
    set(atoms.listAtom, listOf());
    expect(rows()).toEqual([]);

    // The host can call a send failed although the VM has the thread.
    set(atoms.sendsAtom, [send({ phase: "failed", failure: { reason: "no-answer" } })]);
    expect(rows()).toEqual([]);
    set(atoms.sendsAtom, [sent]);

    // Another client archived it before this one ever saw it, so only the VM can tell.
    set(atoms.arrivedAtom, []);
    set(atoms.statusAtom, "live");
    expect(rows()).toEqual(standIn);
    set(atoms.familyAtom, AsyncResult.success({ snapshotSequence: 2, threads: [] }));
    set(atoms.presenceAtom, AsyncResult.success("here"));
    expect(rows()).toEqual([]);
  });

  it("stays as a failed one when its VM comes back without it, also while that sleeps", () => {
    const { atoms, lost, pair, set, threads } = setUp();
    set(atoms.sendsAtom, [sent]);
    pair();
    set(atoms.arrivedAtom, [threadId]);
    set(atoms.statusAtom, "live");
    set(atoms.listAtom, listOf());
    expect(threads()).toEqual([]);
    set(atoms.presenceAtom, AsyncResult.success("missing"));
    expect(threads()).toMatchObject([{ id: threadId, status: "failed" }]);
    set(atoms.lostAtom, lost());
    set(atoms.statusAtom, "cached");
    expect(threads()).toMatchObject([{ id: threadId, status: "failed" }]);
  });

  it("goes when its VM says that somebody deleted it, and is not lost where the VM cannot tell", () => {
    const { atoms, confirmedDeletions, lost, pair, set, threads } = setUp();
    set(atoms.sendsAtom, [sent]);
    pair();
    set(atoms.listAtom, listOf());
    set(atoms.statusAtom, "live");
    set(atoms.familyAtom, AsyncResult.success({ snapshotSequence: 2, threads: [] }));
    set(atoms.presenceAtom, AsyncResult.failure(Cause.die("Unknown request")));
    expect(threads()).toEqual([]);
    expect(lost()).toEqual([]);
    expect(confirmedDeletions()).toEqual([]);

    set(atoms.lostAtom, [threadId]);
    expect(threads()).toHaveLength(1);
    set(atoms.presenceAtom, AsyncResult.success("deleted"));
    expect(threads()).toEqual([]);
    const ref = { environmentId: vmId, threadId };
    expect(confirmedDeletions()).toEqual([ref]);
    set(atoms.movedKeys, [scopedThreadKey(ref)]);
    expect(confirmedDeletions()).toEqual([ref]);
    set(atoms.sendsAtom, []);
    expect(confirmedDeletions()).toEqual([ref]);
    set(atoms.presenceAtom, AsyncResult.success("missing"));
    expect(confirmedDeletions()).toEqual([]);
    set(atoms.statusAtom, "empty");
    set(atoms.removedAtom, new Set([scopedThreadKey({ environmentId: hostId, threadId })]));
    expect(confirmedDeletions()).toEqual([]);
    set(atoms.removedAtom, new Set([scopedThreadKey(ref)]));
    expect(confirmedDeletions()).toEqual([ref]);
  });
});

describe("a finished thread with a copy", () => {
  const row = {
    ...v2ThreadShell,
    id: threadId,
    title: "Before the rename",
    updatedAt: DateTime.makeUnsafe("2026-01-01T00:30:00.000Z"),
    lastVisitedAt: DateTime.makeUnsafe("2026-01-01T00:30:00.000Z"),
  };

  it("has one row, from the VM while it is connected, else from what is newer", () => {
    const { atoms, set, threads } = setUp();
    const titles = () => threads().map(({ title }) => title);
    set(atoms.sendsAtom, [{ ...sent, title: "The message" }]);
    set(atoms.copiesAtom, copiesOf({ title: "The copy" }));
    expect(titles()).toEqual(["The copy"]);
    set(atoms.listAtom, listOf(row));
    expect(titles()).toEqual(["The copy"]);
    set(atoms.listAtom, listOf({ ...row, updatedAt: DateTime.makeUnsafe(copy.savedAt) }));
    expect(titles()).toEqual(["Before the rename"]);
    set(atoms.listAtom, listOf(row));
    set(atoms.statusAtom, "live");
    expect(titles()).toEqual(["Before the rename"]);
  });

  it("is where the user put it on the VM", () => {
    const { atoms, pair, set, threads } = setUp();
    set(atoms.listAtom, listOf({ ...row, pinnedAt: row.updatedAt }));
    set(atoms.copiesAtom, copiesOf({ settledAt: copy.savedAt }));
    // An absent field is unknown, so the pin stays.
    expect(threads()).toMatchObject([{ settledOverride: "settled", pinnedAt: row.updatedAt }]);
    set(atoms.copiesAtom, copiesOf({ settledAt: null, pinnedAt: null }));
    expect(threads()).toMatchObject([{ settledOverride: null, pinnedAt: null }]);
    // The lists leave it out by that date, and Settings shows it.
    const archivedAt = DateTime.makeUnsafe(copy.savedAt);
    set(atoms.copiesAtom, copiesOf({ archivedAt: copy.savedAt }));
    expect(threads()).toMatchObject([{ archivedAt }]);
    pair();
    set(atoms.statusAtom, "live");
    set(atoms.listAtom, listOf());
    expect(threads()).toMatchObject([{ archivedAt }]);
    set(atoms.listAtom, listOf({ ...row, archivedAt: null }));
    expect(threads()).toMatchObject([{ archivedAt: null }]);
  });

  it("is in the archive of the machine that started it, also once its VM is gone", () => {
    const { archives, atoms, registry, set } = setUp();
    const titles = () =>
      AsyncResult.getOrElse(registry.get(archives.archiveAtom(vmId)), () => null)?.threads.map(
        ({ projectId: id, title }) => ({ id, title }),
      );
    set(atoms.copiesAtom, copiesOf());
    expect(titles()).toEqual([]);
    for (const disk of ["kept", "expired"] as const) {
      set(atoms.copiesAtom, copiesOf({ disk, archivedAt: copy.savedAt }));
      expect(titles()).toEqual([{ id: projectId, title: copy.title }]);
      expect(registry.get(archives.vmsAtom).get(vmId)).toEqual({
        homeId: hostId,
        label: "Cloud",
        isGone: disk === "expired",
      });
    }
  });

  it("can be marked as read without the VM", () => {
    const { atoms, pair, set, threads } = setUp();
    set(atoms.copiesAtom, copiesOf());
    set(atoms.listAtom, listOf(row));
    expect(threads()[0]).not.toHaveProperty("lastVisitedAt");
    pair();
    set(atoms.statusAtom, "live");
    expect(threads()[0]).toHaveProperty("lastVisitedAt");
  });

  it("applies storage changes while asleep and after VM loss and hides stale sends and copies after explicit deletion", () => {
    const { atoms, threads, set, pair } = setUp();
    set(atoms.sendsAtom, [sent]);
    set(atoms.copiesAtom, copiesOf());

    const key = `${vmId}:${threadId}`;
    const at = copy.savedAt;
    set(atoms.settlementsAtom, new Map([[key, { settled: true, at, copyId: copy.copyId }]]));
    expect(threads()).toMatchObject([{ id: threadId, settledOverride: "settled" }]);
    pair();
    set(atoms.listAtom, listOf(row));
    set(atoms.copiesAtom, copiesOf({ disk: "not-found" }));
    set(atoms.settlementsAtom, new Map([[key, { settled: false, at, copyId: copy.copyId }]]));
    expect(threads()).toMatchObject([{ id: threadId, settledOverride: "active" }]);
    set(atoms.copiesAtom, copiesOf({ disk: "not-found", copyId: "later" }));
    expect(threads()[0]?.settledOverride).not.toBe("active");
    set(atoms.copiesAtom, copiesOf({ disk: "not-found" }));
    set(
      atoms.listAtom,
      listOf({ ...row, updatedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z") }),
    );
    expect(threads()[0]?.settledOverride).not.toBe("active");
    const later = { settled: true, at: "2026-01-03T00:00:00.000Z", copyId: copy.copyId };
    set(atoms.settlementsAtom, new Map([[key, later]]));
    expect(threads()[0]?.settledOverride).toBe("settled");
    set(atoms.settlementsAtom, new Map([[key, { ...later, settled: false }]]));
    expect(threads()[0]?.settledOverride).toBe("active");
    set(atoms.removedAtom, new Set([`other:${threadId}`]));
    expect(threads()).toHaveLength(1);
    set(atoms.removedAtom, new Set([key]));
    expect(threads()).toEqual([]);
  });

  it("cannot wake once Boat has deleted its disk", () => {
    const { atoms, pair, power, registry, sends, set } = setUp();
    set(atoms.copiesAtom, copiesOf());
    expect(power()).toBe("asleep");
    expect(registry.get(sends.pairingHostAtom(vmId))).toBe(hostId);
    set(atoms.copiesAtom, copiesOf({ disk: "expired" }));
    expect(power()).toBe("gone");
    expect(registry.get(sends.pairingHostAtom(vmId))).toBeNull();
    pair();
    expect(power()).toBe("gone");
  });

  it("goes when the user deletes it, also while another machine still lists it", () => {
    const { atoms, pair, registry, sends, set, threads } = setUp();
    set(atoms.sendsAtom, [sent]);
    set(atoms.copiesAtom, copiesOf());
    set(atoms.deletedAtom, [threadId]);
    expect(threads()).toEqual([]);
    expect(registry.get(sends.catalogValueAtom).entries.has(vmId)).toBe(false);
    pair();
    set(atoms.listAtom, listOf(row, { ...row, id: ThreadId.make("fork") }));
    expect(threads()).toMatchObject([{ id: "fork" }]);
  });
});

it("edits a failed file delivery on a fresh VM because its checkout belongs to the first thread", () => {
  const failed = send({ phase: "failed", failure: { reason: "no-answer" } });
  expect(canReuseVmAfterEdit({ ...failed, source: "files" })).toBe(false);
  expect(canReuseVmAfterEdit({ ...failed, source: "github" })).toBe(true);
});

const decodeRetry = Schema.decodeSync(BoatRetrySendInput);

it("lets an older app try again, which names only the VM", () => {
  const request = { environmentId: vmId };
  expect(decodeRetry(request)).toEqual(request);
});

it("offers the original checkout for a move and only connected copies of a URL for a new thread", () => {
  const failure = { reason: "project-failed", message: "Denied", githubAccess: true } as const;
  expect(needsGitHubAccess(failure)).toBe(true);
  expect(needsGitHubAccess({ reason: "project-failed", message: "Timeout" })).toBe(false);
  const remote = EnvironmentId.make("remote");
  const project = {
    ...v2Project,
    environmentId: hostId,
    id: projectId,
    repositoryIdentity: {
      rootPath: "/repo",
      canonicalKey: "github.com/example/app",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/app",
      },
    },
  };
  const entry = {
    hostId,
    send: {
      ...send({ phase: "failed", failure }),
      projectEnvironmentId: remote,
      repositoryUrl: "https://github.com/example/app",
    },
  };
  const connected = new Set([hostId, remote]);
  const original = { ...project, environmentId: remote };
  const changed = {
    ...original,
    repositoryIdentity: {
      ...original.repositoryIdentity,
      canonicalKey: "github.com/example/other",
    },
  };
  const unknown = { ...original, repositoryIdentity: null };
  const both = [original, project];
  const allow = () => true;
  expect(fileSources(entry, both, new Set(), allow).sources).toEqual([]);
  expect(fileSources(entry, both, connected, allow).sources).toEqual(both);
  expect(fileSources(entry, [changed, unknown, project], connected, allow).sources).toEqual([
    project,
  ]);
  expect(fileSources(entry, [original], connected, () => false)).toEqual({
    sources: [],
    needsPermission: true,
  });
  expect(fileSources(entry, both, connected, () => false).sources).toEqual([project]);
  const move = {
    ...entry,
    send: {
      ...entry.send,
      original: { environmentId: remote, threadId, handoffId: "move", lastPosition: 1 },
    },
  };
  expect(fileSources(move, both, connected, allow).sources).toEqual([original]);
  expect(fileSources(move, [changed, project], connected, allow).sources).toEqual([]);
});

it("does not start another window's transfer when both retries chose the same VM", async () => {
  const newVm = EnvironmentId.make("next");
  const source = EnvironmentId.make("chosen");
  const selected = {
    projectId,
    project: { source: "files" as const, title: "Repo", environmentId: source },
  };
  const started: string[] = [];
  for (const [from, id] of [
    [hostId, projectId],
    [source, ProjectId.make("other")],
    [source, projectId],
  ] as const) {
    await retryCloudSend({
      send: delivering,
      github: false,
      newVm,
      filesFrom: selected,
      retry: async () =>
        AsyncResult.failure(
          Cause.fail(new BoatThreadSendError({ failure: { reason: "not-found" } })),
        ),
      moved: async () => ({
        ...delivering,
        environmentId: newVm,
        projectId: id,
        source: "files",
        transfer: { from, tryId: "winner", phase: "waiting", bytes: 0 },
      }),
      startFiles: () => {
        started.push(`${from}/${id}`);
      },
    });
  }
  expect(started).toEqual(["chosen/project"]);
});

it("starts the script when a repeated retry finds the same thread already moved", async () => {
  const started: string[] = [];
  const newVm = EnvironmentId.make("next");
  const result = await retryCloudSend({
    send: { ...delivering, transfer: { from: hostId, tryId: "old", phase: "waiting", bytes: 0 } },
    github: false,
    newVm,
    retry: async (input) => {
      expect(input).toMatchObject({
        threadId,
        previousTryId: "old",
        environmentId: vmId,
        newEnvironmentId: newVm,
      });
      return AsyncResult.failure(
        Cause.fail(new BoatThreadSendError({ failure: { reason: "not-found" } })),
      );
    },
    moved: async (id) =>
      id === newVm
        ? {
            ...delivering,
            environmentId: newVm,
            transfer: { from: hostId, tryId: "new", phase: "waiting", bytes: 0 },
          }
        : null,
    startFiles: () => {
      started.push("files");
    },
  });
  expect(result).toBeNull();
  expect(started).toEqual(["files"]);
});
