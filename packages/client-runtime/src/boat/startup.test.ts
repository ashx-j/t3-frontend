import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadSend, BoatThreadSendFailure } from "@t3tools/contracts/boat/threadSend";
import { describe, expect, it } from "@effect/vitest";

import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { beginHandOver, type CloudHandOver, type CloudStartup, cloudStartup } from "./startup.ts";
import type { CloudThreadSend } from "./threadSends.ts";

const hostId = EnvironmentId.make("laptop");
const threadId = ThreadId.make("thread");
const startedAt = "2026-01-01T00:00:00.000Z";

const handOver: CloudHandOver = {
  id: threadId,
  starterId: hostId,
  startedAt,
  isMove: false,
  source: "github",
  repositoryUrl: "https://github.com/acme/app",
  packs: null,
  filesFrom: null,
  isPacking: true,
};
const send = (
  state: BoatThreadSend["state"],
  change: Partial<BoatThreadSend> = {},
): BoatThreadSend => ({
  environmentId: EnvironmentId.make("cloud-thread"),
  projectId: ProjectId.make("project"),
  threadId,
  title: "Fix the build",
  textStart: null,
  attachments: [],
  createdAt: "2026-01-01T00:00:02.000Z",
  modelSelection: null,
  runtimeMode: null,
  group: null,
  localWork: null,
  state,
  ...change,
});

/** Follows a startup as a client does, with a second between two changes. */
function follow() {
  let previous: CloudStartup | null = null;
  let seconds = 0;
  return (input: Partial<Parameters<typeof cloudStartup>[0]>) => {
    seconds += 1;
    previous = cloudStartup({
      handOver: null,
      entry: null,
      vm: null,
      isConnected: false,
      now: () => `2026-01-01T00:00:0${seconds}.000Z`,
      ...input,
      previous,
    });
    return previous?.steps.map(({ id, status }) => `${id}:${status}`).join(" ");
  };
}

describe("the startup of a cloud thread", () => {
  it("is one list from the composer to the VM, whose times do not start again", () => {
    const next = follow();
    const entry = (state: BoatThreadSend["state"]) => ({ hostId, send: send(state) });
    expect(next({ handOver })).toBe("vm:running clone:pending send:pending connect:pending");
    expect(next({ handOver, entry: entry({ phase: "waiting", vm: "starting" }) })).toBe(
      "vm:running clone:pending send:pending connect:pending",
    );
    next({ handOver, entry: entry({ phase: "waiting", vm: "cloning" }) });
    next({ handOver, entry: entry({ phase: "delivering" }) });
    const sent = entry({ phase: "sent", sentAt: startedAt });
    expect(next({ handOver, entry: sent })).toBe("vm:done clone:done send:done connect:running");
    expect(next({ handOver, entry: sent, isConnected: true })).toBe(
      "vm:done clone:done send:done connect:done",
    );
    const startup = cloudStartup({
      handOver,
      entry: sent,
      vm: null,
      isConnected: true,
      previous: null,
      now: () => startedAt,
    });
    // A page that opens afterwards saw none of it and invents no times.
    expect(startup?.steps.every(({ endedAt }) => endedAt === null)).toBe(true);
  });

  it("keeps the start of each step that this client watched", () => {
    let previous: CloudStartup | null = null;
    const states: ReadonlyArray<BoatThreadSend["state"] | null> = [
      null,
      { phase: "waiting", vm: "starting" },
      { phase: "waiting", vm: "cloning" },
      { phase: "delivering" },
    ];
    for (const [index, state] of states.entries()) {
      previous = cloudStartup({
        handOver,
        entry: state && { hostId, send: send(state) },
        vm: null,
        isConnected: false,
        previous,
        now: () => `2026-01-01T00:00:0${index}.000Z`,
      });
    }
    expect(previous?.steps.slice(0, 2)).toEqual([
      { id: "vm", status: "done", startedAt, endedAt: "2026-01-01T00:00:02.000Z" },
      {
        id: "clone",
        status: "done",
        startedAt: "2026-01-01T00:00:02.000Z",
        endedAt: "2026-01-01T00:00:03.000Z",
      },
    ]);
  });

  it("does not come back once the machine delivered the message and no longer lists it", () => {
    const registry = AtomRegistry.make();
    const handOverAtom = Atom.make<CloudHandOver | null>(null).pipe(Atom.keepAlive);
    const sendAtom = Atom.make<CloudThreadSend | null>(null).pipe(Atom.keepAlive);
    beginHandOver(registry, handOverAtom, sendAtom, handOver);
    let seconds = 0;
    let startup: CloudStartup | null = null;
    const list = (state: BoatThreadSend["state"] | null) => {
      registry.set(sendAtom, state && { hostId, send: send(state) });
      seconds += 1;
      startup = cloudStartup({
        handOver: registry.get(handOverAtom),
        entry: registry.get(sendAtom),
        vm: null,
        isConnected: false,
        previous: startup,
        now: () => `2026-01-01T00:00:0${seconds}.000Z`,
      });
      return startup;
    };
    list({ phase: "waiting", vm: "starting" });
    expect(registry.get(handOverAtom)).toBe(handOver);
    list({ phase: "delivering" });
    const sent = list({ phase: "sent", sentAt: startedAt });
    expect(registry.get(handOverAtom)).toBeNull();
    expect(sent?.startedAt).toBe(startedAt);
    expect(sent?.steps[0]).toMatchObject({ id: "vm", startedAt });
    expect(list(null)).toBeNull();
  });

  it("fails at the step that stopped", () => {
    const failedAt = (failure: BoatThreadSendFailure, change: Partial<BoatThreadSend> = {}) =>
      follow()({ entry: { hostId, send: send({ phase: "failed", failure }, change) } });
    const transfer = { tryId: "try", phase: "receiving", bytes: 1, from: hostId } as const;
    expect(failedAt({ reason: "vm-failed" })).toBe(
      "vm:failed clone:pending send:pending connect:pending",
    );
    expect(failedAt({ reason: "project-failed", message: "", githubAccess: true })).toBe(
      "vm:done clone:failed send:pending connect:pending",
    );
    expect(
      failedAt({ reason: "refused", message: "", transferProblem: "no-space" }, { transfer }),
    ).toBe("vm:done clone:done files:failed send:pending connect:pending");
    expect(failedAt({ reason: "no-answer" })).toBe(
      "vm:done clone:done send:failed connect:pending",
    );

    const cloning = send({ phase: "waiting", vm: "cloning" });
    const afterClone = (failure: BoatThreadSendFailure) => {
      const next = follow();
      next({ entry: { hostId, send: cloning } });
      return next({ entry: { hostId, send: send({ phase: "failed", failure }) } });
    };
    const inClone = "vm:done clone:failed send:pending connect:pending";
    expect(afterClone({ reason: "refused", message: "" })).toBe(inClone);
    expect(afterClone({ reason: "timed-out" })).toBe(inClone);
    const noSpace = { reason: "refused", message: "", transferProblem: "no-space" } as const;
    const inFallback = "vm:done clone:skipped files:failed send:pending connect:pending";
    expect(afterClone(noSpace)).toBe(inFallback);

    // After a reload only the machine's own list of VMs tells how far this one was.
    const afterReload = (failure: BoatThreadSendFailure, vm: "cloning" | "ready" | null) =>
      follow()({ vm, entry: { hostId, send: send({ phase: "failed", failure }) } });
    expect(afterReload(noSpace, "cloning")).toBe(inFallback);
    expect(afterReload({ reason: "timed-out" }, "ready")).toBe(
      "vm:done clone:done send:failed connect:pending",
    );
    expect(afterReload({ reason: "timed-out" }, null)).toBe(
      "vm:failed clone:pending send:pending connect:pending",
    );
    expect(afterReload({ reason: "refused", message: "" }, null)).toBe(
      "vm:done clone:done send:failed connect:pending",
    );
  });
});
