import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  type MachineSleep,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import { v2MessageRow, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "../state/threadState.ts";
import { initialThreadStreamState } from "../state/threadStream.ts";
import { createCopiedThreadAtoms } from "./copiedThreads.ts";
import { type CloudThreadCopy, threadCopyNotice } from "./threadCopies.ts";

const environmentId = EnvironmentId.make("cloud-thread");
const hostId = EnvironmentId.make("laptop");
const ref = { environmentId, threadId: v2ThreadId };
const savedAt = "2026-01-01T01:10:00.000Z";
const now = Date.parse(savedAt) + 60_000;

const entry = {
  hostId,
  copy: {
    environmentId,
    threadId: v2ThreadId,
    copyId: "copy-1",
    savedAt,
    missing: ["earlier-turns"],
    freshness: "current",
    unknownBecause: null,
    disk: "kept",
  } as unknown as BoatThreadCopy,
} satisfies CloudThreadCopy;

const viewOf = (sequence: number, change: Partial<LinkedThreadView> = {}): LinkedThreadView => ({
  thread: { ...initialThreadStreamState, projection: v2Projection, sequence, historyCursor: null },
  snapshot: { kind: "snapshot", copyId: "copy-1" } as LinkedThreadView["snapshot"],
  loadedHistory: null,
  history: { loading: false, failed: false },
  error: null,
  loadEarlier: () => {},
  ...change,
});
const cached = (sequence: number): EnvironmentThreadState => ({
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  status: "cached",
  data: Option.some(v2Projection),
  sequence,
});

function setUp() {
  const registry = AtomRegistry.make();
  const ownAtom = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE));
  const sleep: MachineSleep = {
    power: "asleep",
    problem: null,
    wakeProblem: null,
    wakeRequest: null,
  };
  const connectionAtom = Atom.make(
    AsyncResult.success<SupervisorConnectionState>({ ...AVAILABLE_CONNECTION_STATE, sleep }),
  );
  const viewAtom = Atom.make<LinkedThreadView | null>(null);
  let reads = 0;
  const liveAtom = Atom.make((get) => {
    reads += 1;
    const view = get(viewAtom);
    return view === null
      ? AsyncResult.initial<LinkedThreadView, Error>(true)
      : AsyncResult.success<LinkedThreadView, Error>(view);
  });
  const copyAtom = Atom.make<CloudThreadCopy | null>(entry);
  const threads = createCopiedThreadAtoms({
    copyAtom: () => copyAtom,
    connectionStateAtom: () => connectionAtom,
    stateAtom: () => ownAtom,
    peerLinks: { threadView: () => liveAtom, lastThreadView: () => viewAtom },
  });
  const stateAtom = threads.stateAtom(environmentId, v2ThreadId);
  registry.mount(stateAtom);
  registry.mount(threads.openCopyAtom(ref));
  return {
    registry,
    threads,
    setOwn: (state: EnvironmentThreadState) => registry.set(ownAtom, AsyncResult.success(state)),
    connect: () =>
      registry.set(
        connectionAtom,
        AsyncResult.success<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
          sleep: { ...sleep, power: "awake" },
        }),
      ),
    show: (view: LinkedThreadView) => registry.set(viewAtom, view),
    view: () => registry.get(viewAtom),
    state: () => AsyncResult.getOrThrow(registry.get(stateAtom)),
    notice: (change: Partial<BoatThreadCopy> = {}, at = now) => {
      const open = registry.get(threads.openCopyAtom(ref));
      if (open === null) throw new Error("The copy is not open.");
      return threadCopyNotice({ ...entry.copy, ...change }, savedAt, open, at);
    },
    reads: () => reads,
  };
}

describe("the page of a thread whose VM sleeps", () => {
  it("shows the newer of the client's own messages and the copy", () => {
    const { setOwn, show, state } = setUp();
    expect(state()).toMatchObject({ status: "synchronizing", data: Option.none() });
    show(viewOf(5));
    expect(state()).toMatchObject({ status: "cached", sequence: 5 });
    setOwn(cached(7));
    expect(state().sequence).toBe(7);
    show(viewOf(9));
    expect(state().sequence).toBe(9);
    setOwn({ ...cached(8), status: "live" });
    expect(state()).toMatchObject({ status: "live", sequence: 8 });
  });

  it("shows the copy where the client saved only the last turns of the same thread", () => {
    const { setOwn, show, state } = setUp();
    const last = cached(5);
    show(viewOf(5, { thread: { ...viewOf(5).thread, historyCursor: "from-the-copy" } }));
    setOwn(last);
    expect(state().history.historyCursor).toBeNull();
    setOwn({
      ...last,
      history: { ...last.history, hasMoreHistory: true, historyCursor: "from-the-vm" },
    });
    expect(state().history.historyCursor).toBe("from-the-copy");
  });

  it("asks for no copy while the VM is connected", () => {
    const { connect, reads, setOwn } = setUp();
    connect();
    const before = reads();
    setOwn(cached(1));
    expect(reads()).toBe(before);
  });

  it("says only what the user can act on", () => {
    const { notice, setOwn, show } = setUp();
    show(viewOf(5));
    expect(notice({ missing: ["tool-output"] })).toBeNull();
    expect(notice()).toBe("lacks-earlier-turns");
    expect(notice({ freshness: "older" })).toBe("went-on");
    expect(notice({ freshness: "unknown" })).toBe("may-have-gone-on");
    expect(notice({}, now + 60 * 60_000)).toBe("not-asked");
    expect(
      notice({ missing: [], freshness: "unknown", unknownBecause: "not-found", disk: "not-found" }),
    ).toBeNull();
    // The list can be ahead of the page for a moment.
    expect(notice({ copyId: "copy-2", freshness: "older" })).toBeNull();
    setOwn(cached(5));
    expect(notice()).toBeNull();
  });

  it.effect("loads earlier turns from the copy, and the VM's own through the VM", () =>
    Effect.gen(function* () {
      const { registry, setOwn, show, state, threads, view } = setUp();
      let asked = 0;
      const command = threads.loadsEarlierHistory({
        label: "load-earlier",
        run: () =>
          Effect.sync(() => {
            asked += 1;
            return { _tag: "noop" } as const;
          }),
      });
      const first = v2MessageRow("The first message", 0);
      show(
        viewOf(5, {
          thread: {
            ...viewOf(5).thread,
            historyCursor: "page-1",
          },
          loadEarlier: () => {
            const before = view()!;
            show({
              ...before,
              history: { loading: false, failed: false },
              thread: {
                ...before.thread,
                historyCursor: null,
                projection: { ...v2Projection, visibleTurnItems: [first] },
              },
            });
          },
        }),
      );
      const load = command.run(registry, { environmentId, input: { threadId: v2ThreadId } });
      expect(yield* load).toEqual({ _tag: "loaded" });
      expect(Option.getOrNull(state().data)?.visibleTurnItems).toEqual([first]);
      expect(asked).toBe(0);
      setOwn(cached(9));
      yield* load;
      expect(asked).toBe(1);
    }),
  );
});
