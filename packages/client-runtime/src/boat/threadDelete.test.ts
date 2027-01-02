import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatProblem } from "@t3tools/contracts/boat/account";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadResult,
} from "@t3tools/contracts/boat/threadDelete";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  deleteThroughHosts,
  fileLossPaths,
  hasLosses,
  lossesOfCopy,
  lossesOfVm,
  otherLossTexts,
  ownsVm,
  type SeenOfVm,
  vmDeleteProblemsText,
  workForDelete,
  workLossText,
} from "./threadDelete.ts";
import { hasAllWork } from "./threadWork.ts";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

const deleted: BoatDeleteThreadResult = { vm: "deleted", keptBecause: null };
const notFound: BoatDeleteThreadResult = { vm: "not-found", keptBecause: null };
const notCertain: BoatDeleteThreadResult = { vm: "kept", keptBecause: "not-certain" };
const otherKey: BoatDeleteThreadResult = { vm: "kept", keptBecause: "key-not-allowed" };
const boatFailure = (reason: BoatProblem["reason"]) =>
  ({ reason: "boat", problem: { reason, actions: [] } as BoatProblem }) as const;
const boatSays = (reason: BoatProblem["reason"]) =>
  new BoatDeleteThreadError({ failure: boatFailure(reason) });
const cannotLook = (reason: BoatProblem["reason"]) =>
  new BoatThreadVmError({ failure: boatFailure(reason) });

const isBoatError = Schema.is(Schema.Union([BoatDeleteThreadError, BoatThreadVmError]));
const away = { hostId: EnvironmentId.make("away"), error: null };

describe("deleting the VM of a cloud thread through the user's machines", () => {
  it.each([
    {
      says: "the second one has it",
      finds: [false, true],
      answers: { server: deleted },
      result: deleted,
    },
    {
      says: "the first has another key",
      finds: [true, true],
      answers: { laptop: otherKey, server: deleted },
      result: deleted,
    },
    {
      says: "no key made it",
      finds: [true, false],
      answers: { laptop: otherKey },
      result: otherKey,
    },
    {
      says: "nobody has it any more",
      finds: [false, false],
      answers: { laptop: notFound, server: notFound },
      result: notFound,
    },
    {
      says: "one is away, and another one has it",
      finds: [true],
      blocked: [away],
      answers: { laptop: deleted },
      result: deleted,
    },
    // The account of the one that nobody can ask can still have it, so the thread has to stay.
    {
      says: "one is away",
      finds: [false],
      blocked: [away],
      answers: {},
      isBlocked: true,
      names: ["away"],
    },
    {
      says: "no one has a key",
      finds: [cannotLook("key-missing"), cannotLook("key-refused")],
      answers: {},
      isBlocked: true,
      names: ["laptop", "server"],
    },
    {
      says: "one cannot reach Boat and one is away",
      finds: [cannotLook("unreachable")],
      blocked: [away],
      answers: {},
      isBlocked: false,
      names: ["away", "laptop"],
    },
    {
      says: "another key made it, and one is away",
      finds: [true],
      blocked: [away],
      answers: { laptop: boatSays("key-not-allowed") },
      isBlocked: true,
      names: ["away"],
    },
    {
      says: "another key made it, and one cannot reach Boat",
      finds: [cannotLook("unreachable"), true],
      answers: { server: boatSays("key-not-allowed") },
      isBlocked: false,
      names: ["laptop"],
    },
    {
      says: "nobody is certain, and one could not look",
      finds: [cannotLook("unreachable"), true],
      answers: { server: notCertain },
      result: notCertain,
      unasked: ["laptop"],
    },
    {
      says: "Boat refuses",
      finds: [true, true],
      answers: { laptop: boatSays("payment-required") },
      isBlocked: false,
      names: ["laptop"],
    },
  ])("asks only who can have it when $says", async ({ answers, blocked = [], finds, ...ends }) => {
    const hosts = [laptop, server].slice(0, finds.length);
    const asked: Array<EnvironmentId> = [];
    const answerOf = <A>(answer: A | BoatDeleteThreadError | BoatThreadVmError) =>
      isBoatError(answer)
        ? ({ _tag: "Failure", error: answer } as const)
        : ({ _tag: "Success", value: answer } as const);
    const deletion = await deleteThroughHosts({
      hosts,
      blocked,
      findOn: async (hostId) => answerOf(finds[hosts.indexOf(hostId)]!),
      deleteOn: async (hostId, { onlyWithVm }) => {
        asked.push(hostId);
        expect(onlyWithVm).toBe(blocked.length > 0 || finds.some(isBoatError));
        return answerOf(
          new Map<string, BoatDeleteThreadResult | BoatDeleteThreadError>(
            Object.entries(answers),
          ).get(hostId)!,
        );
      },
    });
    expect(asked).toEqual(Object.keys(answers));
    if (deletion._tag === "Deleted") {
      expect(deletion).toMatchObject({ result: ends.result, unasked: ends.unasked ?? [] });
    } else {
      expect(deletion.isBlocked).toBe(ends.isBlocked);
      expect(deletion.problems.map(({ hostId }) => hostId)).toEqual(ends.names);
    }
  });

  it("says why a machine could not look for the VM", () => {
    const problems = [{ hostId: laptop, error: cannotLook("key-missing") }];
    expect(vmDeleteProblemsText(problems, () => "Laptop")).toBe(
      "Laptop: No Boat API key is saved.",
    );
  });

  it("takes the word of the server for who owns the VM, then what the client knows", async () => {
    const [first, second] = [ThreadId.make("first"), ThreadId.make("second")];
    const at = (time: string) => DateTime.makeUnsafe(time);
    const listed = [
      { id: second, createdAt: at("2026-01-02T00:00:00.000Z") },
      { id: first, createdAt: at("2026-01-01T00:00:00.000Z") },
    ];
    const owns = (threadId: ThreadId, known: ThreadId | null, server: ThreadId | null) =>
      ownsVm({ threadId, known, listed, readOwner: async () => server });
    expect(await owns(second, first, second)).toBe(true);
    // No machine is connected, so the delete stops and says so.
    expect(await owns(first, first, null)).toBe(true);
    expect(await owns(second, first, null)).toBe(false);
    expect(await owns(first, null, null)).toBe(true);
    expect(await owns(second, null, null)).toBe(false);
  });
});

const clean: BoatThreadWork = {
  state: "none",
  savedAt: null,
  branch: "main",
  commits: 0,
  uncommittedFiles: 0,
  changedFiles: 0,
  additions: 0,
  deletions: 0,
  leftOut: [{ reason: "ignored", count: 1, paths: ["node_modules/"] }],
};
const saved: BoatThreadWork = {
  ...clean,
  state: "saved",
  savedAt: "2026-01-01T02:10:00.000Z",
  commits: 3,
  leftOut: [{ reason: "stash", count: 2, paths: [] }],
};
const copy: BoatThreadCopy = {
  environmentId: EnvironmentId.make("cloud-thread"),
  threadId: ThreadId.make("thread"),
  copyId: "copy",
  title: "Fix the build",
  projectId: ProjectId.make("project"),
  projectTitle: "App",
  repository: "me/app",
  outcome: "completed",
  needsAnswer: false,
  endedAt: "2026-01-01T02:00:00.000Z",
  savedAt: "2026-01-01T02:10:00.000Z",
  missing: ["tool-output", "diffs"],
  freshness: "current",
  unknownBecause: null,
  disk: "kept",
  work: clean,
};

const unseen: SeenOfVm = {
  otherThreads: 0,
  row: null,
  isAwake: false,
  isLost: false,
  askedAt: "2026-01-01T03:00:00.000Z",
};
const now = Date.parse("2026-01-01T03:05:00.000Z");

describe("what goes with a cloud thread", () => {
  it.each([
    { given: "a finished thread with clean work", change: {}, asks: false },
    { given: "unpushed work", change: { work: saved }, asks: true },
    { given: "another thread", change: { missing: ["other-threads"] }, asks: true },
    { given: "a VM that ran on", change: { freshness: "older" }, asks: true },
    {
      given: "a VM that could not look",
      change: { work: { ...clean, state: "unreadable" } },
      asks: true,
    },
    { given: "a lost VM without work", change: { disk: "expired" }, asks: false },
    {
      given: "a lost VM whose work came home",
      change: { disk: "expired", work: saved },
      asks: true,
    },
    {
      given: "a thread that its VM lost",
      change: { freshness: "older" },
      seen: { isAwake: true, isLost: true },
      asks: false,
    },
    {
      given: "a thread that its VM lost and whose work came home",
      change: { freshness: "older", work: { ...clean, savedAt: "2026-01-01T02:00:00.000Z" } },
      seen: { isLost: true },
      asks: true,
    },
    {
      given: "a lost thread that came back and went on",
      change: { work: { ...clean, state: "too-large", commits: 5 } },
      seen: { isLost: true },
      asks: true,
    },
    {
      given: "a thread that its VM lost while it has another one",
      change: { freshness: "older" },
      seen: { isLost: true, otherThreads: 1 },
      asks: true,
    },
    { given: "a VM that runs", change: {}, seen: { isAwake: true }, asks: true },
    { given: "a VM that nobody asked about", change: {}, seen: { askedAt: null }, asks: true },
    {
      given: "a VM that nobody asked about lately",
      change: {},
      seen: { askedAt: "2026-01-01T02:30:00.000Z" },
      asks: true,
    },
  ] as const)("needs a question with $given: $asks", ({ asks, change, ...given }) => {
    const seen = "seen" in given ? { ...unseen, ...given.seen } : unseen;
    expect(hasLosses(lossesOfCopy({ ...copy, ...change }, seen, now))).toBe(asks);
  });

  it("asks before deleting saved scratch work after the folder becomes empty", () => {
    const savedAt = "2026-01-01T02:00:00.000Z";
    for (const kept of [
      { work: { ...clean, savedAt } },
      { previousWork: { savedAt, sha256: "earlier" } },
    ]) {
      const scratch = { ...copy, source: "empty" as const, ...kept };
      expect(hasLosses(lossesOfCopy(scratch, unseen, now))).toBe(true);
      expect(hasLosses(lossesOfCopy({ ...scratch, disk: "expired" }, unseen, now))).toBe(true);
      const live = { threadId: copy.threadId, otherThreads: 0, work: clean };
      expect(hasLosses(lossesOfVm(live, 0, null, scratch))).toBe(true);
    }
  });

  it("takes the other threads from a VM that lost one, and that one's work from the copy", () => {
    const older = { ...copy, freshness: "older", work: saved } as const;
    const lost = lossesOfCopy(older, { ...unseen, isLost: true }, now);
    const answer = { threadId: ThreadId.make("archived"), otherThreads: 1, work: clean };
    expect(lossesOfVm(answer, 0, lost)).toMatchObject({ otherThreads: 1, work: { commits: 3 } });
    // One started after the VM answered.
    expect(lossesOfVm(answer, 2, lost)).toMatchObject({ otherThreads: 2 });
    expect(lossesOfVm(answer, 2)).toMatchObject({ otherThreads: 2 });
    expect(lossesOfVm(null, 0, lost)).toMatchObject({ isUncertain: true, work: { commits: 3 } });
    const unreadable = { ...clean, state: "unreadable" as const };
    expect(workLossText({ ...lost, work: unreadable })).toBeNull();
    expect(
      workLossText({ ...lost, work: { ...unreadable, savedAt: saved.savedAt } }),
    ).not.toBeNull();
  });

  it("shows the names of files only on the VM even without a Git bundle", () => {
    const paths = ["notes/a.txt", "b.txt"];
    const work: BoatThreadWork = { ...clean, leftOut: [{ reason: "files", count: 3, paths }] };
    const losses = lossesOfVm({ threadId: copy.threadId, otherThreads: 0, work }, 0);
    expect(hasLosses(losses)).toBe(true);
    expect(otherLossTexts(losses)).toEqual(["3 files"]);
    expect(fileLossPaths(losses)).toEqual(paths);
  });

  it.each([
    { folderRepositories: [], leftOut: [{ reason: "ignored", count: 1, paths: [".env"] }] },
    { folderRepositories: ["app/"], leftOut: [] },
  ] as const)("asks if No project only has an ignored file or Git history", (left) => {
    const work = { ...clean, ...left };
    expect(hasLosses(lossesOfVm({ threadId: copy.threadId, otherThreads: 0, work }, 0))).toBe(true);
  });

  it("checks a download against the delete answer during a turn", () => {
    const work = {
      ...clean,
      fingerprint: "before",
      leftOut: [{ reason: "files", count: 1, paths: ["a"] }],
    } as const;
    const shown = { ...copy, work };
    const receipt = {
      threadId: copy.threadId,
      folder: "result",
      fingerprint: "before",
      created: true,
      place: "Laptop",
      savedAt: copy.savedAt,
    };
    const live = { ...copy, source: "empty", starterId: laptop } as const;
    const losses = lossesOfVm(
      { threadId: copy.threadId, otherThreads: 0, work: { ...work, fingerprint: "after" } },
      0,
    );
    expect(hasAllWork(receipt, shown)).toBe(true);
    for (const previous of [shown, null]) {
      const latest = workForDelete(previous, losses, live);
      expect(latest && hasAllWork(receipt, latest)).toBe(false);
      expect(workForDelete(previous, lossesOfVm(null, 0), live)).toBeNull();
    }
  });

  it("names what no branch can save", () => {
    const threadId = copy.threadId;
    expect(otherLossTexts(lossesOfVm({ threadId, otherThreads: 1, work: saved }, 0))).toEqual([
      "2 stashes",
      "1 other thread",
    ]);
    expect(
      otherLossTexts(lossesOfCopy({ ...copy, missing: ["other-threads"] }, unseen, now)),
    ).toEqual(["Other threads"]);
  });
});
