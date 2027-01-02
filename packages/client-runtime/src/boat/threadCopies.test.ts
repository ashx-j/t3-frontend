import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatThreadCopies,
  BoatThreadCopy,
  BoatSyncStorage,
} from "@t3tools/contracts/boat/threadCopy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import {
  createConnectedStorageAtom,
  createThreadCopyAtoms,
  syncThreadStorage,
  soleSettlementKeeper,
  fileSource,
  type StorageMachine,
  deleteCopies,
  deleteLeftCopies,
} from "./threadCopies.ts";

const vmId = EnvironmentId.make("cloud-thread");
const laptop = EnvironmentId.make("laptop");
const desktop = EnvironmentId.make("desktop");
const server = EnvironmentId.make("server");

const entryOf = (environmentId: EnvironmentId): ConnectionCatalogEntry => ({
  target: new PrimaryConnectionTarget({
    environmentId,
    label: environmentId,
    httpBaseUrl: "http://machine.test",
    wsBaseUrl: "ws://machine.test",
  }),
  profile: Option.none(),
  enabled: true,
});
const keptAt = (askedAt: string, change: Partial<BoatThreadCopy> = {}): BoatThreadCopies => ({
  copies: [
    {
      environmentId: vmId,
      copyId: "copy-1",
      savedAt: "2026-01-01T01:00:00.000Z",
      freshness: "current",
      disk: "kept",
      missing: [],
      work: { state: "none", savedAt: null, leftOut: [] },
      ...change,
    } as BoatThreadCopy,
  ],
  copyCount: 1,
  askedAt,
  problem: null,
});

it("refreshes storage on reconnect, without falling back to the starter or a server without a key", () => {
  const registry = AtomRegistry.make();
  const storageOf = Atom.family((id: EnvironmentId) => Atom.make<EnvironmentId | null>(id));
  const isConnected = Atom.family((_id: EnvironmentId) => Atom.make(true));
  const targets = createConnectedStorageAtom({
    catalogValueAtom: Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([laptop, server].map((id) => [id, entryOf(id)])),
    }),
    storageOf,
    isConnected,
  });
  const updates: EnvironmentId[][] = [];
  const unsubscribe = registry.subscribe(targets, (ids) => updates.push([...ids]), {
    immediate: true,
  });
  registry.set(storageOf(laptop), server);
  registry.set(isConnected(server), false);
  registry.set(storageOf(server), null);
  registry.set(isConnected(server), true);
  registry.set(storageOf(server), server);
  registry.set(isConnected(server), false);
  registry.set(isConnected(server), true);
  unsubscribe();
  expect(updates).toEqual([[laptop, server], [server], [], [server], [], [server]]);
});

it("reads a copy from one machine while that is connected, and believes the one that asked last", () => {
  const registry = AtomRegistry.make();
  const connected = { ...AVAILABLE_CONNECTION_STATE, phase: "connected" } as const;
  const kept = Atom.family((_hostId: EnvironmentId) => Atom.make<BoatThreadCopies | null>(null));
  const connection = Atom.family((_hostId: EnvironmentId) =>
    Atom.make(AsyncResult.success<SupervisorConnectionState>(connected)),
  );
  const storageAtom = Atom.make(new Map<EnvironmentId, EnvironmentId>());
  const { askedAtAtom, copiesAtom, keptByAtom, settlementsAtom } = createThreadCopyAtoms({
    catalogValueAtom: Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([laptop, desktop, server].map((id) => [id, entryOf(id)])),
    }),
    storageAtom,
    copiesAtom: kept,
    connectionStateAtom: connection,
  });
  registry.mount(copiesAtom);
  registry.mount(askedAtAtom(vmId));
  const entry = () => registry.get(copiesAtom).get(vmId);

  registry.set(kept(laptop), keptAt("2026-01-01T02:00:00.000Z"));
  registry.set(kept(desktop), keptAt("2026-01-01T02:01:00.000Z"));
  const first = entry();
  expect(first?.hostId).toBe(laptop);

  registry.set(kept(desktop), keptAt("2026-01-01T02:02:00.000Z"));
  expect(entry()).toBe(first);
  expect(registry.get(askedAtAtom(vmId))).toBe("2026-01-01T02:02:00.000Z");

  registry.set(kept(desktop), keptAt("2026-01-01T02:03:00.000Z", { freshness: "older" }));
  expect(entry()).toMatchObject({ hostId: laptop, copy: { freshness: "older" } });

  const savedAt = "2026-01-01T01:30:00.000Z";
  registry.set(kept(laptop), keptAt("2026-01-01T02:00:00.000Z", { savedAt }));
  expect(entry()?.copy).toMatchObject({ savedAt, freshness: "older" });
  expect(registry.get(keptByAtom(vmId))).toMatchObject([
    { hostId: desktop, copy: { freshness: "older" } },
    { hostId: laptop, copy: { savedAt, freshness: "older" } },
  ]);

  const other = { copyId: "copy-2", savedAt: "2026-01-01T01:15:00.000Z" };
  registry.set(kept(server), keptAt("2026-01-01T02:02:00.000Z", other));
  expect(entry()?.copy).toMatchObject({ copyId: "copy-1", freshness: "older" });

  const work = { state: "saved", savedAt: "2026-01-01T01:00:00.000Z" } as BoatThreadCopy["work"];
  registry.set(kept(desktop), keptAt("2026-01-01T02:04:00.000Z", { disk: "not-found", work }));
  const unread = { ...work, state: "unreadable" as const, savedAt: null };
  registry.set(kept(laptop), keptAt("2026-01-01T02:00:00.000Z", { savedAt, work: unread }));
  expect(entry()?.copy).toMatchObject({
    disk: "not-found",
    savedAt,
    work: { state: "unreadable", savedAt: work.savedAt },
  });

  registry.set(connection(laptop), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  expect(entry()?.hostId).toBe(desktop);
  registry.set(storageAtom, new Map([[vmId, laptop]]));
  expect(entry()?.hostId).toBe(desktop);
  registry.set(connection(laptop), AsyncResult.success(connected));
  expect(entry()?.hostId).toBe(laptop);
  expect(registry.get(copiesAtom).size).toBe(1);
  registry.set(kept(server), null);
  const ref = { threadId: ThreadId.make("thread"), environmentId: vmId };
  const change = { ...ref, copyId: "copy-1", at: "2026-01-02T00:00:00.000Z", settled: true };
  registry.set(kept(desktop), { ...keptAt("now", ref), settlements: [change] });
  registry.set(kept(laptop), keptAt("now", { ...ref, ...other, isReadable: false }));
  expect(entry()?.hostId).toBe(desktop);
  expect([...registry.get(settlementsAtom).values()]).toEqual([change]);
  registry.set(kept(laptop), keptAt("now", { ...ref, ...other, isReadable: true }));
  expect(entry()?.hostId).toBe(laptop);
  expect(registry.get(settlementsAtom).size).toBe(0);
});

it("keeps a thread that its VM deleted out of the list, and tells when a copy may be left", async () => {
  const yes = (hostId: EnvironmentId) => ({ hostId, canDelete: true });
  const cases = [
    { keepers: [yes(laptop), yes(desktop)], failing: null, isGone: true },
    { keepers: [yes(laptop), yes(desktop)], failing: desktop, isGone: false },
    { keepers: [], failing: null, isGone: false },
    { keepers: [{ hostId: laptop, canDelete: false }], failing: null, isGone: false },
  ];
  for (const { keepers, failing, isGone } of cases) {
    let hidden = 0;
    const input = {
      keepers,
      deleteCopy: async (hostId: EnvironmentId) => (hostId === failing ? "disk full" : null),
      hideThread: () => {
        hidden += 1;
      },
    };
    expect(await deleteLeftCopies(input)).toBe(isGone);
    expect(hidden).toBeGreaterThan(0);

    // Without a VM the copies are all there is, so the row stays for another try.
    hidden = 0;
    const deleted = await deleteCopies(input);
    expect(hidden > 0).toBe(deleted._tag === "Deleted");
  }
});

it("retries a missed transfer and explicit deletion only on the selected account after reconnect", async () => {
  const ref = { environmentId: vmId, threadId: ThreadId.make("thread") };
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const state = keptAt("now", { ...ref, origin, disk: "not-found", copyId: "history" });
  const empty = { ...state, copies: [], copyCount: 0 };
  const starter: StorageMachine = {
    id: laptop,
    owner: origin.owner,
    target: server,
    state: empty,
    threads: [ref],
  };
  const keeper = { ...starter, id: desktop, state, threads: [] };
  const target = { ...starter, id: server, threads: [] };
  const requests: string[] = [];
  let offline = true;
  const sync = (...machines: StorageMachine[]) =>
    syncThreadStorage(machines, {
      async read(id, input) {
        expect(id).toBe(desktop);
        return { data: "YQ==", bytes: 1, sha256: input.sha256! };
      },
      async sync(id, input) {
        requests.push(id + " " + input.kind);
        if (offline) throw new Error("offline");
        return { owner: origin.owner, received: "history" };
      },
    });
  await sync(starter, keeper);
  await sync(starter, keeper, { ...target, owner: "other" });
  expect(requests).toEqual([]);
  expect(await sync(starter, keeper, target)).toEqual(new Set([server]));
  offline = false;
  await sync(starter, keeper, target);
  expect(requests.splice(0)).toEqual([
    "server write",
    "server write",
    "server confirm",
    "desktop adopt",
  ]);
  const deleted = {
    ...target,
    state: { ...empty, deleted: [ref], confirmedDeletions: [{ ...ref, origin }] },
  };
  offline = true;
  expect(await sync(starter, keeper, deleted)).toEqual(new Set([desktop]));
  offline = false;
  await sync(starter, keeper, deleted);
  expect(requests).toEqual(["desktop delete", "desktop delete"]);
});

it("syncs the displayed settlement on reconnect despite a newer unreadable copy and an unrelated busy backup", async () => {
  const ref = { environmentId: vmId, threadId: ThreadId.make("thread") };
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const active = keptAt("now", { ...ref, origin, disk: "not-found" });
  const healthy = active.copies[0]!;
  const newer = {
    ...healthy,
    savedAt: "2026-02-01T10:00:00.000Z",
    copyId: "different",
    isReadable: false,
  };
  const settlement = {
    ...ref,
    copyId: healthy.copyId,
    settled: true,
    at: "2026-02-02T10:00:00.000Z",
  };
  const busy = {
    ...healthy,
    environmentId: EnvironmentId.make("busy"),
    threadId: ThreadId.make("other"),
  };
  const machine = { owner: origin.owner, target: server, threads: [] };
  const confirmations: Array<{ id: EnvironmentId; input: BoatSyncStorage }> = [];
  const requests: EnvironmentId[] = [];
  const failures = await syncThreadStorage(
    [
      {
        ...machine,
        id: laptop,
        threads: [busy, ref],
        state: { ...active, copies: [newer, busy], copyCount: 2 },
      },
      { ...machine, id: desktop, state: { ...active, settlements: [settlement] } },
      { ...machine, id: EnvironmentId.make("same"), state: active, pending: [vmId] },
      {
        ...machine,
        id: server,
        state: { ...active, copies: [busy] },
        pending: [busy.environmentId],
      },
    ],
    {
      async read(id, input) {
        expect(id).toBe(desktop);
        return { data: "YQ==", bytes: 1, sha256: input.sha256! };
      },
      async sync(id, input) {
        if (input.kind === "confirm") confirmations.push({ id, input });
        if (input.kind !== "probe") requests.push(input.environmentId);
        return { owner: origin.owner, received: healthy.copyId };
      },
    },
  );
  expect(confirmations).toMatchObject([{ id: server, input: { settlement } }]);
  expect(new Set(requests)).toEqual(new Set([vmId]));
  expect(failures).toEqual(new Set([server]));
});

it("waits for the newest copy before confirming over a starter's settlement", async () => {
  const ref = { environmentId: vmId, threadId: ThreadId.make("thread") };
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const older = keptAt("now", { ...ref, origin });
  const at = "2026-02-01T10:00:00.000Z";
  const settlement = { ...ref, copyId: "latest", settled: true, at };
  const newer = keptAt("now", { ...ref, origin, savedAt: at, copyId: settlement.copyId });
  const machine = { owner: origin.owner, target: server, threads: [] };
  const requests: BoatSyncStorage[] = [];
  const failures = await syncThreadStorage(
    [
      {
        ...machine,
        id: server,
        threads: [ref],
        state: { ...older, copies: [], copyCount: 0, settlements: [settlement] },
      },
      { ...machine, id: laptop, state: older },
      { ...machine, id: desktop, state: newer, pending: [vmId] },
    ],
    {
      async read(_, input) {
        return { data: "YQ==", bytes: 1, sha256: input.sha256! };
      },
      async sync(_, input) {
        requests.push(input);
        return { owner: origin.owner, received: older.copies[0]!.copyId };
      },
    },
  );
  expect(requests).toEqual([]);
  expect(failures).toEqual(new Set([server]));
});

it("retains earlier work and messages when only another keeper has them", async () => {
  const ref = { environmentId: vmId, threadId: ThreadId.make("thread") };
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const first = keptAt("now", { ...ref, origin, disk: "not-found", copyId: "first" });
  const older = first.copies[0]!;
  const latest = {
    ...older,
    copyId: "latest",
    savedAt: "2026-02-01T10:00:00.000Z",
    missing: ["earlier-turns"],
    work: { ...older.work, state: "too-large" as const },
  };
  const machine = {
    id: laptop,
    owner: origin.owner,
    target: server,
    threads: [ref],
    state: { ...first, copies: [latest] },
  };
  const saved = {
    ...older,
    workHash: "bundle",
    work: { ...older.work, state: "saved" as const, savedAt: older.savedAt },
  };
  const reads: string[] = [];
  const failed = await syncThreadStorage(
    [
      machine,
      { ...machine, id: desktop, threads: [], state: { ...first, copies: [saved] } },
      { ...machine, id: server, threads: [], state: { ...first, copies: [], copyCount: 0 } },
    ],
    {
      async read(id, input) {
        reads.push(id + " " + input.kind + " " + input.sha256);
        return { data: "YQ==", bytes: 1, sha256: input.sha256! };
      },
      async sync(id, input) {
        if (input.kind === "confirm") {
          expect(id).toBe(server);
          expect(input.copy).toMatchObject({
            copyId: "latest",
            previousConversation: { sha256: "first" },
            workHash: "bundle",
            work: { state: "too-large", savedAt: older.savedAt },
          });
        }
        return { owner: origin.owner, received: "latest" };
      },
    },
  );
  expect(failed.size).toBe(0);
  expect(reads).toEqual([
    "laptop conversation latest",
    "desktop work bundle",
    "desktop conversation first",
  ]);
});

it("repairs an unreadable target after two partial stops and keeps both complete predecessors", async () => {
  const ref = { environmentId: vmId, threadId: ThreadId.make("thread") };
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const first = keptAt("now", { ...ref, origin }).copies[0]!;
  const previousConversation = { sha256: first.copyId, savedAt: first.savedAt };
  const previousWork = { sha256: "full", savedAt: first.savedAt };
  const partial = (day: number) => {
    const savedAt = "2026-01-0" + day + "T01:00:00.000Z";
    return {
      ...first,
      savedAt,
      copyId: "copy-" + day,
      missing: ["earlier-turns"],
      workHash: "work-" + day,
      workPartial: true,
      work: { ...first.work, state: "saved" as const, savedAt },
    };
  };
  const earlier = { ...partial(2), previousConversation, previousWork };
  const latest = partial(3);
  const oldChange = { ...ref, settled: true, at: latest.savedAt, copyId: earlier.copyId };
  const machine = (id: EnvironmentId, copy: BoatThreadCopy): StorageMachine => ({
    id,
    owner: origin.owner,
    target: server,
    threads: id === laptop ? [ref] : [],
    state: { ...keptAt("now", copy), settlements: [oldChange] },
  });
  const reads: string[] = [];
  const confirmed: BoatThreadCopy[] = [];
  const failed = await syncThreadStorage(
    [
      machine(laptop, latest),
      machine(desktop, earlier),
      machine(server, { ...latest, isReadable: false }),
    ],
    {
      async read(id, input) {
        reads.push(id + " " + input.kind + " " + input.sha256);
        return { data: "YQ==", bytes: 1, sha256: input.sha256! };
      },
      async sync(id, input) {
        expect(input.kind).not.toBe("settle");
        if (input.kind === "confirm") {
          expect(id).toBe(server);
          expect(input.settlement).toBeUndefined();
          confirmed.push(input.copy);
        }
        return { owner: origin.owner, received: latest.copyId };
      },
    },
  );
  expect(failed.size).toBe(0);
  expect(confirmed).toMatchObject([{ ...latest, previousConversation, previousWork }]);
  expect(reads).toEqual([
    "laptop conversation copy-3",
    "laptop work work-3",
    "desktop previousConversation copy-1",
    "desktop previousWork full",
  ]);
  const original = [
    { hostId: laptop, copy: { ...first, savedAt: latest.savedAt } },
    { hostId: desktop, copy: first },
  ];
  expect(fileSource(original, confirmed[0]!, "previousConversation")).toEqual({
    hostId: desktop,
    kind: "conversation",
  });
});

it("can settle on the only writable keeper of the same conversation and verified account", () => {
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const copy = keptAt("now", { origin, threadId: ThreadId.make("thread") }).copies[0]!;
  const keepers = [
    { hostId: desktop, copy },
    { hostId: laptop, copy },
  ];
  const owners = new Map([
    [desktop, origin.owner],
    [laptop, origin.owner],
  ]);
  expect(soleSettlementKeeper(copy, keepers, [desktop], owners)).toBe(desktop);
  expect(soleSettlementKeeper(copy, keepers, [desktop, laptop], owners)).toBeNull();
  const damaged = { hostId: laptop, copy: { ...copy, isReadable: false } };
  expect(soleSettlementKeeper(copy, [keepers[0]!, damaged], [desktop, laptop], owners)).toBe(
    desktop,
  );
  expect(soleSettlementKeeper(copy, [damaged], [laptop], owners)).toBeNull();
  expect(soleSettlementKeeper(copy, keepers, [desktop], new Map([[desktop, "other"]]))).toBeNull();
  expect(soleSettlementKeeper({ ...copy, copyId: "later" }, keepers, [desktop], owners)).toBeNull();
  expect(
    soleSettlementKeeper(
      { ...copy, origin: { ...origin, sandboxId: "different" } },
      keepers,
      [desktop],
      owners,
    ),
  ).toBeNull();
});

it("repairs newer metadata only with identical conversation bytes from an earlier stop", async () => {
  const ref = { environmentId: vmId, threadId: ThreadId.make("thread") };
  const origin = { owner: "account", sandboxId: "vm", address: null };
  const state = keptAt("now", { ...ref, origin });
  const earlier = state.copies[0]!;
  const starter = { id: laptop, target: server, owner: origin.owner, threads: [ref], state };
  const newer = {
    ...earlier,
    savedAt: "2026-02-01T10:00:00.000Z",
    title: "newer",
    isReadable: false,
  };
  const reads: string[] = [];
  const writes: string[] = [];
  const run = (copyId: string) =>
    syncThreadStorage(
      [
        starter,
        { ...starter, id: server, threads: [], state: keptAt("now", { ...newer, copyId }) },
      ],
      {
        async read(id, input) {
          reads.push(id + " " + input.savedAt);
          return { data: "YQ==", bytes: 1, sha256: input.sha256! };
        },
        async sync(id, input) {
          writes.push(id + " " + input.kind);
          if (input.kind === "confirm")
            expect(input.copy).toMatchObject({ ...newer, isReadable: true });
          return { owner: origin.owner, received: copyId };
        },
      },
    );
  expect(await run("different")).toEqual(new Set([server]));
  expect(reads).toEqual([]);
  expect(writes).toEqual([]);
  expect((await run(earlier.copyId)).size).toBe(0);
  expect(reads).toEqual(["laptop " + earlier.savedAt]);
  expect(writes).toContain("server confirm");
});
