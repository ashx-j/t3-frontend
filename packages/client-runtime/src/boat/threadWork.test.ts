import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadBranchError } from "@t3tools/contracts/boat/threadBranch";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "../state/shell.ts";
import { fileSource, projectOfCopy } from "./threadCopies.ts";
import { branchPlan } from "./threadResult.ts";
import {
  canFetchWork,
  folderHistoryText,
  hasAllWork,
  liveThreadWork,
  shownWorkCopy,
  resultTargets,
  skippedFiles,
  threadWorkAction,
  threadWorkTargets,
  workAfterDownload,
} from "./threadWork.ts";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

const work: BoatThreadWork = {
  state: "saved",
  fingerprint: "a".repeat(64),
  savedAt: "2026-01-01T02:10:00.000Z",
  branch: "main",
  commits: 3,
  uncommittedFiles: 1,
  changedFiles: 6,
  additions: 40,
  deletions: 2,
  leftOut: [],
};
const stash = { reason: "stash", count: 2, paths: [] } as const;
const ignored = { reason: "ignored", count: 1, paths: ["node_modules/"] } as const;
const copy: BoatThreadCopy = {
  environmentId: EnvironmentId.make("cloud-thread"),
  threadId: ThreadId.make("thread"),
  copyId: "copy-2",
  title: "Fix the build",
  projectId: ProjectId.make("project"),
  projectTitle: "App",
  repository: "me/app",
  outcome: "completed",
  needsAnswer: false,
  endedAt: "2026-01-01T02:00:00.000Z",
  savedAt: "2026-01-01T02:10:00.000Z",
  missing: [],
  freshness: "current",
  unknownBecause: null,
  disk: "kept",
  work,
};

const projectOn = (
  environmentId: EnvironmentId,
  id: string,
  repository = "Me/App",
): EnvironmentProject => ({
  ...projectOfCopy({ ...copy, projectId: ProjectId.make(id), repository }),
  environmentId,
  workspaceRoot: `/home/me/${id}/app`,
});

describe("the work of a cloud thread that GitHub lacks", () => {
  it.each([
    { given: "no work", change: { state: "none", savedAt: null }, action: null, gone: null },
    {
      given: "only what Git ignores",
      change: { state: "none", savedAt: null, leftOut: [ignored] },
      action: null,
      gone: null,
    },
    {
      given: "only what stays there",
      change: { state: "none", savedAt: null, leftOut: [stash] },
      action: "wake",
      gone: "lost",
    },
    {
      given: "nothing new on its branch, and an earlier one here",
      change: { state: "none", leftOut: [stash] },
      action: "branch",
      gone: "branch",
    },
    { given: "all of it here", change: {}, action: "branch", gone: "branch" },
    {
      given: "it on its way",
      change: { state: "coming", savedAt: null },
      action: "branch",
      gone: "lost",
    },
    {
      given: "too much of it",
      change: { state: "too-large", savedAt: null },
      action: "wake",
      gone: "lost",
    },
    {
      given: "too much of it, and an earlier version here",
      change: { state: "too-large" },
      action: "branch",
      gone: "branch",
    },
  ] as const)("can be had when there is $given", ({ action, change, gone }) => {
    const changed = { ...copy, work: { ...work, ...change } };
    expect(threadWorkAction(changed)).toBe(action);
    expect(threadWorkAction({ ...changed, disk: "expired" })).toBe(gone);
  });

  it("tells what another machine has when the page's own one has less", () => {
    const less = { ...copy, disk: "expired", work: { ...work, savedAt: null } } as const;
    const more = { ...copy, disk: "expired" } as const;
    const input = { copy: less, isConnected: false, isOutdated: false };
    expect(shownWorkCopy({ ...input, kept: [{ hostId: laptop, copy: less }] })).toBe(less);
    expect(
      shownWorkCopy({
        ...input,
        kept: [
          { hostId: laptop, copy: less },
          { hostId: server, copy: more },
        ],
      }),
    ).toBe(more);

    // What this client saw later is lost with the VM, and the copy is all there is.
    expect(shownWorkCopy({ ...input, copy, isOutdated: true, kept: [] })).toBeNull();
    expect(shownWorkCopy({ ...input, copy: more, isOutdated: true, kept: [] })).toBe(more);
  });

  it("offers the earlier files from another machine even when the preferred machine has the current work", () => {
    const savedAt = "2026-01-01T01:00:00.000Z";
    const current = {
      ...copy,
      missing: ["earlier-turns"],
      work: { ...work, leftOut: [stash] },
      workHash: "latest",
    };
    const previousConversation = { savedAt, sha256: "earlier" };
    const previousWork = { savedAt, sha256: "whole" };
    const kept = [
      { hostId: laptop, copy: current },
      { hostId: server, copy: { ...current, previousConversation, previousWork } },
    ];
    const shown = shownWorkCopy({ copy: current, kept, isConnected: false, isOutdated: false });
    expect(shown).toMatchObject({ previousConversation, previousWork });
    for (const kind of ["previousConversation", "previousWork"] as const) {
      expect(fileSource(kept, shown!, kind)).toEqual({ hostId: server, kind });
    }
  });

  it.each([
    { given: "the same work", change: {}, has: true },
    {
      given: "newer work",
      change: { fingerprint: "b".repeat(64), savedAt: "2026-01-01T03:00:00.000Z" },
      has: false,
    },
    { given: "the same counts after an edit", change: { fingerprint: "c".repeat(64) }, has: false },
    {
      given: "a large file added without a turn",
      change: { leftOut: [{ reason: "too-large", count: 1, paths: ["video"] }] },
      has: false,
    },
    {
      given: "a direct fetch including the large file",
      change: {
        fingerprint: "b".repeat(64),
        resultFingerprint: work.fingerprint!,
        leftOut: [{ reason: "too-large", count: 1, paths: ["video"] }],
      },
      has: true,
    },
    {
      given: "only a large file, fetched and then edited without a turn",
      change: {
        state: "none",
        resultFingerprint: "b".repeat(64),
        leftOut: [{ reason: "too-large", count: 1, paths: ["video"] }],
      },
      has: false,
    },
    { given: "newer work on its way", change: { state: "coming" }, has: false },
    { given: "newer work that is too large", change: { state: "too-large" }, has: false },
    {
      given: "the same work after another stop",
      change: { savedAt: "2026-01-01T03:00:00.000Z" },
      has: true,
    },
  ] as const)("is all in the user's branch with $given: $has", ({ change, has }) => {
    const { savedAt, threadId } = copy;
    const branch = {
      threadId,
      place: "App",
      fingerprint: "a".repeat(64),
      branch: "t3code/cloud/fix",
      created: true,
      savedAt,
    };
    const later = {
      ...copy,
      savedAt: "savedAt" in change || "state" in change ? "2026-01-01T03:00:00.000Z" : savedAt,
      work: { ...work, ...change },
    };
    expect(hasAllWork(branch, later)).toBe(has);
  });

  it("comes from the VM when it runs, or when it sleeps without a copy that tells", () => {
    const source = { ...copy, source: "github", starterId: server } as const;
    const running = { source, copy, isOutdated: false, isConnected: true, isAsleep: false };
    const answer = { endedAt: copy.endedAt, work: { ...work, savedAt: null } };
    const live = liveThreadWork({ ...running, answer });
    expect(live).toMatchObject({ savedAt: null, work: { commits: 3 } });
    const nothing = { ...answer, work: { ...answer.work, state: "none" } } as const;
    expect(liveThreadWork({ ...running, answer: nothing })).toBeNull();
    expect(liveThreadWork({ ...running, answer: null })).toBeNull();

    const branch = {
      threadId: copy.threadId,
      place: "App",
      branch: "t3code/cloud/fix",
      created: true,
      savedAt: copy.savedAt,
    };
    expect(live && hasAllWork(branch, live)).toBe(false);
    const saved = { ...branch, fingerprint: "a".repeat(64) };
    expect(live && hasAllWork(saved, live)).toBe(true);
    const { fingerprint: _fingerprint, ...unknown } = work;
    expect(hasAllWork(saved, { ...copy, work: unknown })).toBe(false);

    const asleep = { ...running, isConnected: false, isAsleep: true, answer: null };
    expect(liveThreadWork(asleep)).toBeNull();
    expect(liveThreadWork({ ...asleep, isAsleep: false, copy: null })).toBeNull();
    for (const change of [{ copy: null }, { isOutdated: true }]) {
      const unknown = liveThreadWork({ ...asleep, ...change });
      expect(unknown?.work).toBeNull();
      expect(unknown && canFetchWork(unknown, "asleep")).toBe(true);
      // Waking it can lose the work.
      expect(unknown && canFetchWork(unknown, "failed")).toBe(false);
    }
    const onlyThere = { ...copy, work: { ...work, state: "too-large", savedAt: null } } as const;
    expect(threadWorkAction(onlyThere, true)).toBe("branch");
    const large = { reason: "too-large", count: 1, paths: [] } as const;
    const onlyLarge = { ...copy, work: { ...nothing.work, leftOut: [large] } } as const;
    expect(threadWorkAction(onlyLarge)).toBe("wake");
    expect(threadWorkAction(onlyLarge, true)).toBe("branch");
    expect(canFetchWork(onlyLarge, "asleep")).toBe(true);
  });

  it("offers a folder on the original machine or any connected machine for No project", () => {
    const source = {
      ...copy,
      source: "files",
      starterId: server,
      projectEnvironmentId: laptop,
      repository: "",
    } as const;
    const files = { reason: "files", count: 1, paths: ["note"] } as const;
    const shown = {
      ...source,
      work: { ...work, savedAt: null, state: "none", leftOut: [files, ignored] },
    } as const;
    const connected = new Set([server, laptop, copy.environmentId]);
    const projects = [projectOn(server, "project"), projectOn(laptop, "project")];
    expect(resultTargets(source, projects, connected).map((t) => t.hostId)).toEqual([laptop]);
    expect(resultTargets(source, projects, new Set([server]))).toEqual([]);
    const empty = { ...source, source: "empty" } as const;
    expect(resultTargets(empty, [], connected)).toEqual([
      { hostId: server, project: null },
      { hostId: laptop, project: null },
    ]);
    expect(threadWorkAction(shown, source)).toBe("folder");
    const held = { ...shown, work, disk: "not-found" } as const;
    expect(threadWorkAction(held, source)).toBe("bundle");
    expect(threadWorkAction({ ...held, source: "empty", disk: "kept" })).toBe("bundle");
    expect(threadWorkAction(shown, { ...source, baseCommit: "abc" })).toBe("branch");
    expect(canFetchWork(shown, "asleep")).toBe(true);
    const missing = liveThreadWork({
      source: empty,
      copy: null,
      isOutdated: false,
      isAsleep: false,
      isConnected: false,
      answer: null,
    });
    expect(missing && threadWorkAction(missing, empty)).toBe("folder");
    const older = { ...copy, freshness: "older", work: { ...shown.work, leftOut: [] } } as const;
    const disconnected = {
      source: empty,
      copy: older,
      isOutdated: false,
      isAsleep: false,
      isConnected: false,
      answer: null,
    };
    expect(liveThreadWork(disconnected)?.work).toBeNull();
    expect(
      liveThreadWork({ ...disconnected, copy: { ...older, freshness: "current" } }),
    ).toBeNull();
    const unsupported = { ...source, canDownload: false };
    const live = liveThreadWork({
      ...disconnected,
      source: unsupported,
      isConnected: true,
      answer: shown,
    });
    expect(live?.work).toEqual(shown.work);
    expect(live && canFetchWork(live, "awake", unsupported)).toBe(false);
    expect(workAfterDownload(shown.work).leftOut).toEqual([ignored]);
    const saved = {
      threadId: copy.threadId,
      place: "Laptop",
      folder: "result",
      created: true,
      savedAt: copy.savedAt,
      fingerprint: work.fingerprint!,
    };
    const partial = { ...saved, skipped: { count: 1, paths: ["outer"] } };
    expect(hasAllWork(partial, shown)).toBe(false);
    expect(skippedFiles(partial, shown)).toEqual({ reason: "files", ...partial.skipped });
    expect(skippedFiles(partial, { ...shown, freshness: "older" })).toBeNull();
    expect(
      skippedFiles(partial, { ...shown, work: { ...shown.work, fingerprint: "changed" } }),
    ).toBeNull();
    expect(hasAllWork(saved, shown)).toBe(true);
    const nested = { ...shown.work, folderRepositories: [".", "app/"] };
    expect(folderHistoryText(nested)).toContain("This thread’s folder, app/");
    const historyOnly = { ...shown, work: { ...nested, leftOut: [] } };
    expect(threadWorkAction(historyOnly)).toBe("wake");
    expect(canFetchWork(historyOnly, "awake")).toBe(false);
    expect(hasAllWork(saved, { ...shown, work: nested })).toBe(true);
    const blocked = { reason: "unreadable", count: 1, paths: ["locked/"] } as const;
    const unreadable = { ...shown, work: { ...nested, leftOut: [files, blocked] } };
    expect(hasAllWork(saved, unreadable)).toBe(false);
    expect(skippedFiles(partial, unreadable)).toEqual({
      reason: "files",
      count: 2,
      paths: ["outer", "locked/"],
    });
    expect(hasAllWork(saved, { ...shown, freshness: "older" })).toBe(false);
    expect(hasAllWork(saved, { ...shown, work: { ...shown.work, fingerprint: "changed" } })).toBe(
      false,
    );
  });

  it("goes to a checkout of its repository, first to the project it was sent from", () => {
    const source = {
      ...copy,
      source: "github" as const,
      starterId: server,
      projectEnvironmentId: laptop,
    };
    const projects = [
      projectOn(server, "elsewhere"),
      projectOn(laptop, "project"),
      projectOn(laptop, "fork", "you/app"),
      projectOn(copy.environmentId, "project"),
    ];
    expect(
      resultTargets(source, projects, new Set([server, laptop, copy.environmentId])).map(
        ({ hostId }) => hostId,
      ),
    ).toEqual([laptop, server]);
    expect(resultTargets(source, projects, new Set([server])).map(({ hostId }) => hostId)).toEqual([
      server,
    ]);
    const older = {
      ...copy,
      copyId: "copy-1",
      work: { ...work, savedAt: "2026-01-01T01:10:00.000Z" },
    };
    const input = [
      [
        { hostId: server, copy },
        { hostId: laptop, copy: older },
      ],
      [
        projectOn(server, "project-there"),
        projectOn(laptop, "second-checkout"),
        projectOn(laptop, "project"),
        projectOn(laptop, "fork", "you/app"),
        projectOn(laptop, "similar", "some-me/app"),
      ],
    ] as const;
    const targetsOf = (shown: BoatThreadCopy) =>
      threadWorkTargets(...input, shown).map(({ hostId, project }) => [hostId, project.id]);
    expect(targetsOf(copy)).toEqual([
      ["laptop", "project"],
      ["server", "project-there"],
      ["laptop", "second-checkout"],
    ]);
    // No machine can get newer work than it has any more.
    expect(targetsOf({ ...copy, disk: "expired" })[0]).toEqual(["server", "project-there"]);
  });

  describe("the plan for a branch", () => {
    const source = {
      ...copy,
      source: "github" as const,
      starterId: server,
      projectEnvironmentId: laptop,
    };
    const machine = (label: string, isConnected = true) => ({ label, isConnected });
    const input = {
      shown: { ...copy, work: { ...work, savedAt: null }, savedAt: null },
      source,
      newestCopy: copy,
      kept: [{ hostId: server, copy }],
      projects: [projectOn(server, "there"), projectOn(laptop, "project")],
      machines: new Map([
        [server, machine("Server")],
        [laptop, machine("Laptop")],
      ]),
      branch: null,
      attempt: { state: "idle" as const },
      picked: null,
    };
    const { copyId: _copyId, ...live } = input.shown;
    const running = { ...input, shown: { ...live, disk: "kept", source: "github" } as const };
    const failedWith = (
      reason:
        | "network"
        | "unreadable"
        | "route-missing"
        | "no-space"
        | "not-accepted"
        | "checkout-behind",
    ) => ({
      state: "failed" as const,
      shown: running.shown,
      fromCopy: false,
      error: new BoatThreadBranchError({ failure: { reason } }),
    });

    it("asks the VM, and offers the copy at home after any failure of the VM", () => {
      const first = branchPlan(running);
      expect(first).toMatchObject({ fetches: true, isFallback: false, isHomeless: false });
      expect(first.target?.place).toBe("App · Laptop");
      for (const reason of ["network", "unreadable", "route-missing"] as const) {
        const plan = branchPlan({ ...running, attempt: failedWith(reason) });
        expect(plan).toMatchObject({ fetches: false, isFallback: true, copy });
        expect(plan.target?.place).toBe("App · Server");
      }
      // The disk of the user's machine is full, whatever the work comes from.
      expect(branchPlan({ ...running, attempt: failedWith("no-space") }).isFallback).toBe(false);
    });

    it("uses a copy that has everything, and not one that lacks large files", () => {
      const asleep = { ...input, shown: copy, picked: `${server}:there` };
      expect(branchPlan(asleep).target).toMatchObject({ hostId: server, copy });
      const large = { reason: "too-large", count: 1, paths: [] } as const;
      const partial = { ...copy, work: { ...work, leftOut: [large] } };
      const plan = branchPlan({
        ...asleep,
        shown: partial,
        kept: [{ hostId: server, copy: partial }],
      });
      expect(plan).toMatchObject({ fetches: true, target: { hostId: server, copy: null } });
    });

    it("uses the chosen machine's work and time even when the conversation is the same", () => {
      const earlier = "2026-01-01T01:10:00.000Z";
      const older = {
        ...copy,
        savedAt: earlier,
        work: { ...work, savedAt: earlier, fingerprint: "b".repeat(64) },
      };
      const kept = [...input.kept, { hostId: laptop, copy: older }];
      const both = { ...input, shown: copy, kept };
      expect(branchPlan(both)).toMatchObject({ fetches: true, copy: null });
      expect(branchPlan({ ...both, picked: `${server}:there` }).copy).toBe(copy);
      const fallback = branchPlan({ ...both, attempt: failedWith("network") });
      expect(fallback.target?.hostId).toBe(laptop);
      expect(fallback.copy).toBe(older);
      expect(fallback.isFallback).toBe(true);
    });

    it("fetches while the bundle is coming and after a rejected import", () => {
      const asleep = { ...input, shown: copy, picked: `${server}:there` };
      for (const savedAt of [null, "2026-01-01T01:10:00.000Z"]) {
        const coming = { ...copy, work: { ...work, state: "coming" as const, savedAt } };
        const waiting = { ...asleep, shown: coming, kept: [{ hostId: server, copy: coming }] };
        expect(branchPlan(waiting)).toMatchObject({ fetches: true, copy: null });
        const fallback = branchPlan({ ...waiting, attempt: failedWith("network") });
        expect(fallback.isFallback).toBe(savedAt !== null);
        expect(fallback.copy).toBe(savedAt ? coming : null);
      }
      for (const reason of ["not-accepted", "checkout-behind"] as const) {
        const attempt = { ...failedWith(reason), fromCopy: true };
        expect(branchPlan({ ...asleep, attempt })).toMatchObject({
          fetches: true,
          isFallback: false,
          copy: null,
        });
      }
    });

    it("tells checkouts of one name apart, and says when the original is gone", () => {
      const plan = branchPlan({
        ...running,
        projects: [projectOn(laptop, "one"), projectOn(laptop, "two"), projectOn(server, "there")],
      });
      expect(plan.targets.map(({ place }) => place)).toEqual([
        "App · Laptop · one/app",
        "App · Laptop · two/app",
        "App · Server",
      ]);
      expect(plan).toMatchObject({ isHomeless: true, away: null });
      const away = new Map([...input.machines, [laptop, machine("Laptop", false)]]);
      expect(branchPlan({ ...running, machines: away })).toMatchObject({
        isHomeless: false,
        away: "Laptop",
      });
    });
  });
});
