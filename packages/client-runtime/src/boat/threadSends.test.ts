import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import type { BoatThreadPresence } from "@t3tools/contracts/boat/threadDelete";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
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
import type { EnvironmentCatalogState } from "../state/connections.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import { createCloudArchiveAtoms } from "./archivedThreads.ts";
import type { CloudThreadCopies } from "./threadCopies.ts";
import { createSentThreadAtoms, createThreadSendAtoms } from "./threadSends.ts";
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
      catalogAtom,
      sendsAtom,
      copiesAtom,
      deletedAtom,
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
    deletedOnVm: () => registry.get(threads.deletedOnVmAtom),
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
    const { atoms, deletedOnVm, lost, pair, set, threads } = setUp();
    set(atoms.sendsAtom, [sent]);
    pair();
    set(atoms.listAtom, listOf());
    set(atoms.statusAtom, "live");
    set(atoms.familyAtom, AsyncResult.success({ snapshotSequence: 2, threads: [] }));
    set(atoms.presenceAtom, AsyncResult.failure(Cause.die("Unknown request")));
    expect(threads()).toEqual([]);
    expect(lost()).toEqual([]);
    expect(deletedOnVm()).toEqual([]);

    set(atoms.lostAtom, [threadId]);
    expect(threads()).toHaveLength(1);
    set(atoms.presenceAtom, AsyncResult.success("deleted"));
    expect(threads()).toEqual([]);
    expect(deletedOnVm()).toEqual([{ environmentId: vmId, threadId }]);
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

  it("can only be read once Boat has deleted its disk", () => {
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
