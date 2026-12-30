import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopies, BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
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
import { createThreadCopyAtoms, deleteCopies, deleteLeftCopies } from "./threadCopies.ts";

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
      work: { state: "none", savedAt: null },
      ...change,
    } as BoatThreadCopy,
  ],
  copyCount: 1,
  askedAt,
  problem: null,
});

it("reads a copy from one machine while that is connected, and believes the one that asked last", () => {
  const registry = AtomRegistry.make();
  const connected = { ...AVAILABLE_CONNECTION_STATE, phase: "connected" } as const;
  const kept = Atom.family((_hostId: EnvironmentId) => Atom.make<BoatThreadCopies | null>(null));
  const connection = Atom.family((_hostId: EnvironmentId) =>
    Atom.make(AsyncResult.success<SupervisorConnectionState>(connected)),
  );
  const { askedAtAtom, copiesAtom, keptByAtom } = createThreadCopyAtoms({
    catalogValueAtom: Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([laptop, desktop, server].map((id) => [id, entryOf(id)])),
    }),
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
