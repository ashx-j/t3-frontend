import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import { PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as EnvironmentSessions from "../state/environmentSessions.ts";
import {
  changesElsewhere,
  goesAlong,
  localWorkNotice,
  projectLocalWork,
  takesLikelySecret,
} from "./localWork.ts";
import { prepareProjectWork, readLocalBranch, refreshProjectWork } from "./machineTransfer.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { v2Project } from "../state/orchestrationV2TestFixtures.ts";
import { cloudConversationMessages } from "./threadMove.ts";

import {
  askedLocalWork,
  beforeCloudChange,
  cloudDraftAfterChange,
  cloudDraftEnvironmentId,
  cloudThreadSend,
  cloudSetupStep,
  describeCloudProject,
  draftStartTrigger,
  requiresCloudStarter,
  selectCloudHost,
  restoreCloudDraft,
  type CloudHost,
  unusedVmId,
  withLocalWork,
  type CloudDraft,
} from "./cloudDraft.ts";

const projectId = ProjectId.make("project");
const host = { environmentId: EnvironmentId.make("laptop"), projectId };
const cloud: CloudDraft = {
  environmentId: cloudDraftEnvironmentId(ThreadId.make("thread"), projectId),
  source: host,
  starterId: host.environmentId,
};

describe("the VM of a cloud draft", () => {
  it("requires a fresh action, even for a restored draft that has content", () => {
    expect(draftStartTrigger("select", null, true)).toBeNull();
    expect(draftStartTrigger("compose", null, true)).toBeNull();
    expect(draftStartTrigger("compose", "pick", false)).toBeNull();
    expect(draftStartTrigger("compose", "pick", true)).toBe("compose");
    expect(draftStartTrigger("compose", "input", true)).toBe("compose");
    expect(draftStartTrigger("select", "pick", false)).toBe("select");
    expect(draftStartTrigger("send", "input", true)).toBeNull();
    expect(draftStartTrigger("spare", "pick", true)).toBeNull();
  });

  it("keeps the VM and first message when loading an older draft", () => {
    const saved = {
      environmentId: cloud.environmentId,
      host,
      isStarted: true,
      handedOver: ["first"],
    };
    expect(restoreCloudDraft(saved)).toEqual({ ...cloud, isStarted: true, handedOver: ["first"] });
  });

  it("waits for one setup step, lets a ready machine take over and pins the first fork", () => {
    const ready: CloudHost = {
      environmentId: EnvironmentId.make("desktop"),
      isPrimary: false,
      supportsProjects: true,
      hasAgent: true,
      loadFailed: false,
      canSend: true,
      canSaveKey: true,
      canSetUp: true,
      template: { status: "ready", outdated: false, version: "1" },
    };
    const local: CloudHost = {
      ...ready,
      isPrimary: true,
      environmentId: host.environmentId,
      template: { status: "building", phase: "starting" },
    };
    const draft = { ...cloud, project: { source: "empty" as const, title: "Scratch" } };
    expect(selectCloudHost([local, ready], host.environmentId, draft)).toBe(ready);
    expect(selectCloudHost([local, ready], host.environmentId, { ...draft, isStarted: true })).toBe(
      local,
    );
    expect(
      selectCloudHost([ready], host.environmentId, { ...draft, handedOver: ["text"] }),
    ).toBeNull();
    expect(selectCloudHost([{ ...ready, supportsProjects: false }], host.environmentId)).toBeNull();
    const updated = { ...ready, supportsTransfers: true };
    expect(selectCloudHost([{ ...ready, isPrimary: true }, updated], host.environmentId)).toBe(
      updated,
    );
    const upload = {
      file: null,
      uploadedAttachmentId: "file",
      uploadEnvironmentId: host.environmentId,
    };
    expect(requiresCloudStarter(draft, [upload])).toBe(true);
    expect(requiresCloudStarter(draft, [{ ...upload, file: {} }])).toBe(false);
    expect(selectCloudHost([local, ready], host.environmentId, draft, [upload])).toBe(local);
    expect(selectCloudHost([ready], host.environmentId, draft, [upload])).toBeNull();
    expect(
      selectCloudHost([local, ready], host.environmentId, draft, [{ ...upload, file: {} }]),
    ).toBe(ready);
    expect(cloudSetupStep({ ...ready, template: null, loadFailed: true })).toBe("unavailable");
    expect(cloudSetupStep({ ...ready, hasAgent: false })).toBe("agent");
    expect(cloudSetupStep({ ...ready, supportsProjects: false })).toBe("update-server");
    expect(cloudSetupStep({ ...ready, canSend: false })).toBe("permission");
    expect(
      cloudSetupStep({
        ...ready,
        template: { status: "unavailable", problem: { reason: "key-refused" } },
      }),
    ).toBe("key");
    expect(
      cloudSetupStep({ ...ready, template: { status: "ready", version: "0", outdated: true } }),
    ).toBe("update");
  });

  it("never has the id of one that was deleted", () => {
    const second = unusedVmId(cloud.environmentId, [cloud.environmentId]);
    const third = unusedVmId(cloud.environmentId, [cloud.environmentId, second]);
    expect(new Set([cloud.environmentId, second, third]).size).toBe(3);
    expect(unusedVmId(cloud.environmentId, [])).toBe(cloud.environmentId);
  });

  it("belongs to the draft until the draft goes to another machine", () => {
    const draft = { ...host, cloud };
    const desktop = { environmentId: EnvironmentId.make("desktop"), projectId };
    expect(cloudDraftAfterChange(draft, { projectRef: host })).toBe(cloud);
    expect(cloudDraftAfterChange(draft, { projectRef: desktop })).toBeUndefined();
    expect(cloudDraftAfterChange(draft, { environmentSelection: "auto" })).toBeUndefined();
  });

  it("gives the draft its earlier workspace back when it leaves Cloud", () => {
    const workspace = { branch: "main", worktreePath: null, envMode: "local" } as const;
    const inCloud = { branch: "origin/main", worktreePath: null, envMode: "worktree" } as const;
    const draft = { ...host, ...inCloud, cloud: { ...cloud, workspace } };
    expect(beforeCloudChange(draft, { projectRef: host })).toBe(draft);
    expect(beforeCloudChange(draft, { cloud: null })).toMatchObject(workspace);
    expect(beforeCloudChange({ ...draft, cloud }, { cloud: null })).toMatchObject(inCloud);
  });
});

describe("the local work of a cloud draft", () => {
  const draft = { envMode: "worktree", branch: "origin/main", worktreePath: null } as const;
  const work: BoatLocalWork = {
    commits: 1,
    checkout: "/app",
    changedFiles: 1,
    untrackedFiles: 0,
    untrackedPaths: [],
    conflictedFiles: 0,
    hasUnfinishedMerge: false,
    githubBranch: "main",
    leftBehind: { ignoredFiles: 0, ignoredPaths: [], lfsPaths: [], submodulePaths: [] },
  };
  const send = async (input: Partial<Parameters<typeof cloudThreadSend>[0]>) => {
    const request = await cloudThreadSend({
      remoteName: "origin",
      localBranchExists: async () => false,
      cloud,
      draft,
      work: null,
      pullRequestUrl: null,
      commandId: CommandId.make("command"),
      turn: {
        threadId: ThreadId.make("thread"),
        message: {
          messageId: MessageId.make("message"),
          role: "user",
          text: "Hi",
          attachments: [],
        },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      ...input,
    });
    if (!request) return null;
    const { launch, localWork, project } = request;
    return {
      ...(project && { project }),
      ...(launch.workspaceStrategy.type === "root" && { root: true }),
      localWork,
      baseRef:
        launch.workspaceStrategy.type === "worktree" ? launch.workspaceStrategy.baseRef : undefined,
    };
  };

  it("always transfers a branch tracked on another host, even with no local changes", async () => {
    const project = { source: "files" as const, title: "App", environmentId: host.environmentId };
    const plan = await send({
      cloud: { ...cloud, starterId: EnvironmentId.make("starter"), project },
      work: { ...work, commits: 0, changedFiles: 0 },
    });
    expect(plan).toMatchObject({
      project,
      baseRef: "main",
      localWork: { transferFrom: host.environmentId, includeUncommitted: true },
    });
  });

  it("excludes env changes from the current checkout and leaves other branches unknown", async () => {
    const status = {
      isRepo: true,
      isDefaultRef: true,
      refName: "main",
      hasPrimaryRemote: true,
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 0,
      pr: null,
      hasWorkingTreeChanges: true,
      workingTree: {
        insertions: 1,
        deletions: 0,
        files: ["app/.ENV.local", ".env/keys", ".envrc"].map((path) => ({
          path,
          insertions: 1,
          deletions: 0,
        })),
      },
    };
    const main = {
      name: "main",
      current: true,
      isDefault: true,
      worktreePath: null,
      upstreamRef: "refs/remotes/origin/main",
    };
    const refs = {
      refs: [main],
      nextCursor: null,
      totalCount: 1,
      isRepo: true,
      hasPrimaryRemote: true,
    };
    expect(projectLocalWork(status, "origin/main", "/app", refs, "origin")).toMatchObject({
      commits: 2,
      changedFiles: 1,
      leftBehind: { ignoredPaths: ["app/.ENV.local", ".env/keys"] },
    });
    const unknown = projectLocalWork(status, "main", "/app", null, "origin", true);
    expect(unknown).toMatchObject({ commitUnknown: true, changedPaths: [".envrc"] });
    expect(
      projectLocalWork(status, "main", "/app", refs, "origin", true)?.commitUnknown,
    ).toBeUndefined();
    expect(projectLocalWork(status, "other", "/app", refs, "origin")).toBeNull();
    expect(
      projectLocalWork({ ...status, hasUpstream: false }, null, "/app", refs, "origin")
        ?.githubBranch,
    ).toBeNull();
    const clean = {
      ...status,
      headSha: "abc1234",
      aheadCount: 0,
      hasWorkingTreeChanges: false,
      workingTree: { ...status.workingTree, files: [] },
    };
    const backup = { ...refs, refs: [{ ...main, upstreamRef: "refs/remotes/backup/main" }] };
    expect(projectLocalWork(clean, null, "/app", backup, "origin")?.githubBranch).toBeNull();
    expect(projectLocalWork(clean, null, "/app", backup, "backup")?.githubBranch).toBe("main");
    const release = {
      ...refs,
      refs: [{ ...main, name: "origin/release", isRemote: true, current: false }],
    };
    expect(projectLocalWork(status, "origin/release", "/app", release, "origin")).toMatchObject({
      githubBranch: "release",
      commits: 0,
      changedFiles: 0,
    });
    const literal = "upstream/release";
    const dirty = { ...status, refName: "release" };
    expect(changesElsewhere({ ...work, selectedBranch: "release" }, dirty)).toBeNull();
    expect(changesElsewhere({ ...work, selectedBranch: literal }, dirty)).toEqual({
      branch: "release",
      count: 3,
    });
    expect(changesElsewhere(null, dirty)).toBeNull();
    expect(changesElsewhere(work, dirty)).toBeNull();
    expect(changesElsewhere({ ...work, selectedBranch: literal }, null)).toBeNull();
    const localRefs = {
      ...refs,
      refs: [
        { ...main, name: literal, upstreamRef: "refs/remotes/upstream/upstream/release" },
        { ...main, name: literal, isRemote: true, current: false },
      ],
    };
    const exact = projectLocalWork(
      { ...status, refName: literal, aheadCount: 1 },
      literal,
      "/app",
      localRefs,
      "upstream",
    );
    expect(exact).toMatchObject({ githubBranch: literal, commits: 1, changedFiles: 1 });
    const project = {
      source: "github" as const,
      title: "App",
      environmentId: host.environmentId,
      repositoryUrl: "https://github.com/me/app",
    };
    const request = {
      cloud: { ...cloud, starterId: EnvironmentId.make("starter"), project },
      draft: { ...draft, branch: literal },
      remoteName: "upstream",
    };
    expect(await send({ ...request, work: exact })).toMatchObject({
      baseRef: literal,
      localWork: { transferFrom: host.environmentId, includeUncommitted: true },
    });
    const partial = {
      ...refs,
      nextCursor: 100,
      totalCount: 101,
      refs: [{ ...main, name: "release", upstreamRef: "refs/remotes/upstream/release" }],
    };
    expect(
      projectLocalWork({ ...status, refName: "release" }, literal, "/app", partial, "upstream"),
    ).toBeNull();
    const localOnly = projectLocalWork(
      status,
      literal,
      "/app",
      { ...localRefs, refs: localRefs.refs.map((ref) => ({ ...ref, current: false })) },
      "upstream",
    );
    expect(localOnly).toMatchObject({ onlyCommits: true });
    expect((await send({ ...request, work: localOnly }))?.baseRef).toBe(literal);

    const idle = {
      ...refs,
      refs: [
        { ...main, current: false },
        { ...main, name: "origin/main", isRemote: true, current: false },
      ],
    };
    const elsewhere = projectLocalWork(
      { ...status, refName: "feature" },
      "origin/main",
      "/app",
      idle,
      "origin",
    );
    expect(elsewhere).toMatchObject({ onlyCommits: true, githubBranch: "main", changedFiles: 0 });
    expect(goesAlong(elsewhere, "all")).toBe(true);
    const detached = projectLocalWork(
      {
        ...status,
        refName: null,
        headSha: "abc1234",
        workingTree: {
          ...status.workingTree,
          files: [{ path: "credentials.json", insertions: 1, deletions: 0 }],
        },
      },
      null,
      "/app",
      refs,
      "origin",
    );
    expect(detached).toMatchObject({
      detachedHead: "abc1234",
      notOnGitHub: true,
      githubBranch: null,
      changedPaths: ["credentials.json"],
    });
    expect(detached && takesLikelySecret(detached, "all")).toBe(true);
  });

  it("checks every page for a literal local name when status cannot tell, even without local work", async () => {
    const registry = AtomRegistry.make();
    const name = "upstream/release";
    const remote = {
      ...cloud,
      starterId: EnvironmentId.make("starter"),
      project: {
        source: "github" as const,
        title: "App",
        environmentId: host.environmentId,
        repositoryUrl: "https://github.com/me/app",
      },
    };
    const selection = { draft: { ...draft, branch: name }, remoteName: "upstream" };
    const ref = { name, current: false, isDefault: false, worktreePath: null };
    for (const kind of ["listed", "unborn", "remote", "unknown"]) {
      const cursors: Array<number | undefined> = [];
      const localBranchExists = (query: string) =>
        readLocalBranch(
          registry,
          {
            refreshLocalStatusForPicker: {
              label: "test.head",
              run: (_, { input }) => {
                expect(input).toEqual({ cwd: "/app", omitResult: false });
                expect(kind).not.toBe("listed");
                if (kind === "unknown") return Effect.succeed({ omitted: true as const });
                return Effect.succeed({
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: kind === "unborn" ? name : "release",
                  hasUpstream: false,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                  hasWorkingTreeChanges: true,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                });
              },
            },
            readRefs: {
              label: "test.refs",
              run: (_, { input }) => {
                expect(input.query).toBe(name);
                expect(input.refKind).toBe("local");
                cursors.push(input.cursor);
                return Effect.succeed({
                  isRepo: true,
                  hasPrimaryRemote: true,
                  totalCount: 101,
                  refs:
                    input.cursor === undefined
                      ? [{ ...ref, isRemote: true }]
                      : [{ ...ref, name: kind === "listed" ? name : name + "-other" }],
                  nextCursor: input.cursor === undefined ? 100 : null,
                });
              },
            },
          },
          { environmentId: host.environmentId, cwd: "/app", name: query },
        );
      for (const choice of ["all", "none"] as const) {
        const request = { ...selection, cloud: withLocalWork(remote, choice), localBranchExists };
        const result = await send(request);
        if (kind === "unknown") {
          expect(result).toBeNull();
          continue;
        }
        expect(result?.baseRef).toBe(kind === "remote" ? "release" : name);
        expect(result?.localWork?.transferFrom).toBe(
          choice === "all" ? host.environmentId : undefined,
        );
        expect(await send({ ...request, localBranchExists: async () => null })).toBeNull();
      }
      expect(cursors).toEqual([undefined, 100, undefined, 100]);
    }
    expect(await send({ ...selection, cloud: remote, remoteName: null })).toBeNull();
    registry.dispose();
  });

  it.effect.each(["headSha", "refsDigest", null] as const)(
    "counts unpushed commits only for what is checked out, told by %s, and never waits for a fetch",
    (told) =>
      Effect.gen(function* () {
        const source = EnvironmentId.make(`told-by-${told}`);
        const base = told === "headSha" ? "upstream/release" : "main";
        const remote = told === "headSha" ? "upstream" : "origin";
        const input = { source, cwd: "/app", base, remote };
        let at = "a";
        let fetched = "1";
        let files: string[] = [];
        let count: Effect.Effect<number> = Effect.succeed(0);
        const status = (aheadCount: number) => ({
          isRepo: true,
          refName: base,
          refsDigest: told ? at + fetched : undefined,
          headSha: told === "headSha" ? at : undefined,
          hasUpstream: true,
          aheadCount,
          hasWorkingTreeChanges: files.length > 0,
          workingTree: { files: files.map((path) => ({ path, insertions: 1, deletions: 0 })) },
        });
        const main = { name: base, current: true, upstreamRef: `refs/remotes/${remote}/${base}` };
        const client = {
          [WS_METHODS.vcsListRefs]: () => Effect.succeed({ refs: [main], nextCursor: null }),
          [WS_METHODS.vcsRefreshStatus]: ({ localOnly }: { localOnly?: boolean }) =>
            // The quick one repeats the last count, whatever is checked out by now.
            localOnly ? Effect.sync(() => status(0)) : Effect.map(count, status),
        };
        const supervisor = {
          target: new PrimaryConnectionTarget({
            environmentId: source,
            label: "laptop",
            httpBaseUrl: "https://laptop.test",
            wsBaseUrl: "wss://laptop.test",
          }),
          session: yield* SubscriptionRef.make(Option.some({ client })),
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
        const registry = {
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as Partial<EnvironmentRegistry.EnvironmentRegistry["Service"]>;
        const provide = <A, E>(
          effect: Effect.Effect<
            A,
            E,
            EnvironmentRegistry.EnvironmentRegistry | EnvironmentSessions.EnvironmentSessions
          >,
        ) =>
          effect.pipe(
            Effect.provideService(
              EnvironmentRegistry.EnvironmentRegistry,
              registry as EnvironmentRegistry.EnvironmentRegistry["Service"],
            ),
            Effect.provideService(EnvironmentSessions.EnvironmentSessions, {
              authorize: () => Effect.void,
            } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
          );
        const read = Effect.gen(function* () {
          const reading = yield* provide(refreshProjectWork(input)).pipe(Effect.forkChild);
          yield* TestClock.adjust("3 seconds");
          return yield* Fiber.join(reading);
        });

        count = Effect.as(Effect.sleep("5 seconds"), 0);
        expect(yield* read).toBeNull();
        const preparing = yield* provide(prepareProjectWork(input)).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(preparing);
        count = Effect.never;
        files = ["edited"];
        const known = { commits: 0, changedFiles: 1, githubBranch: base };
        if (told) expect(yield* read).toMatchObject(known);
        else expect(yield* read).toBeNull();

        // Someone replaced the branch on GitHub.
        fetched = "2";
        expect(yield* read).toBeNull();
        at = "b";
        expect(yield* read).toBeNull();
        count = Effect.succeed(1);
        if (told) expect(yield* read).toMatchObject({ ...known, commits: 1 });
        count = Effect.sync(() => {
          at = "d";
          return 0;
        });
        at = "c";
        expect(yield* read).toBeNull();
      }),
  );

  it("sends local work from the project machine only when GitHub may lack something", async () => {
    const project = describeCloudProject({
      ...v2Project,
      environmentId: host.environmentId,
      workspaceRoot: "C:\\repo\\app",
      repositoryIdentity: {
        rootPath: "C:\\repo",
        canonicalKey: "github.com/upstream/repo",
        origin: { canonicalKey: "github.com/fork/repo" },
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:fork/repo.git",
        },
      },
    });
    const remote = { ...cloud, starterId: EnvironmentId.make("desktop"), project };
    expect(await send({ cloud: remote, draft: { ...draft, envMode: "local" } })).toMatchObject({
      baseRef: "main",
      localWork: { transferFrom: host.environmentId, includeUncommitted: true },
      project: {
        environmentId: host.environmentId,
        repositoryUrl: "https://github.com/fork/repo",
        subdirectory: "app",
      },
    });
    const clean = { ...work, commits: 0, changedFiles: 0 };
    expect(await send({ cloud: remote, work: clean })).toMatchObject({
      baseRef: "main",
      localWork: undefined,
    });
    expect(
      (await send({ cloud: remote, work: { ...clean, onlyCommits: true } }))?.localWork,
    ).toBeDefined();
    expect(
      await send({
        cloud: remote,
        work: { ...clean, githubBranch: null, detachedHead: "abc1234" },
      }),
    ).toMatchObject({
      baseRef: undefined,
      localWork: { transferFrom: host.environmentId },
    });
    expect(
      await send({
        cloud: remote,
        work: { ...clean, checkout: null, githubBranch: "release" },
        draft: { ...draft, branch: "origin/release" },
      }),
    ).toMatchObject({ baseRef: "release", localWork: undefined });
    expect(
      (await send({ cloud: remote, work: { ...clean, githubBranch: null } }))?.localWork
        ?.transferFrom,
    ).toBe(host.environmentId);
    expect(
      (await send({ cloud: remote, work: { ...clean, commits: 1 } }))?.localWork?.transferFrom,
    ).toBe(host.environmentId);
    expect(
      (
        await send({
          cloud: { ...remote, localWork: "commits" },
          work: { ...clean, changedFiles: 1 },
        })
      )?.localWork,
    ).toBeUndefined();
    expect(
      await send({ cloud: remote, work: "away", draft: { ...draft, branch: "origin/main" } }),
    ).toMatchObject({ baseRef: "main", localWork: undefined });
    const literal = { ...draft, branch: "origin/release" };
    for (const [isLocal, baseRef] of [
      [true, "origin/release"],
      [false, "release"],
    ] as const) {
      const localBranchExists = async () => isLocal;
      expect(
        (await send({ cloud: remote, work: "away", draft: literal, localBranchExists }))?.baseRef,
      ).toBe(baseRef);
    }
    const empty = { source: "empty" as const, title: "Scratch", environmentId: host.environmentId };
    expect(await send({ cloud: { ...remote, project: empty } })).toEqual({
      project: empty,
      root: true,
    });
    expect(await send({ cloud: { ...cloud, project: empty } })).toEqual({ root: true });
  });

  it("speaks up only for work that exists, could not be read or may hold a secret", () => {
    const clean = { ...work, commits: 0, changedFiles: 0 };
    const notice = (input: Partial<Parameters<typeof localWorkNotice>[0]>) => {
      const said = localWorkNotice({
        work: clean,
        isReading: false,
        choice: "all",
        elsewhere: null,
        isFolder: false,
        isFiles: false,
        isRemote: false,
        awayMachine: null,
        ...input,
      });
      return said && `${said.tone}: ${said.label}`;
    };
    expect(notice({})).toBeNull();
    expect(notice({ isReading: true })).toBeNull();
    expect(notice({ work })).toBe("goes: 1 commit, 1 change");
    expect(notice({ work, choice: "commits" })).toBe("goes: 1 commit · 1 change stays behind");
    expect(notice({ work, choice: "none" })).toBe("stays: Local work stays behind");
    const secret = { ...work, untrackedFiles: 1, untrackedPaths: ["credentials.json"] };
    expect(notice({ work: secret })).toBe("secret: 1 commit, 2 changes");
    expect(notice({ work: null })).toBe("unknown: Local work not checked");
    expect(notice({ work: { ...clean, commitUnknown: true }, isFiles: true })).toBe(
      "unknown: Commits not checked",
    );
    const unread = { ...clean, githubBranch: null };
    expect(notice({ work: unread, isRemote: true })).toBe("unknown: Commits not checked");
    expect(notice({ work: unread, isRemote: true, isReading: true })).toBe(
      "reading: Reading local work",
    );
  });

  it("is sent with the base as the user sees it, and without what the user leaves here", async () => {
    const all = { localWork: { includeUncommitted: true }, baseRef: "origin/main" };
    expect(await send({})).toEqual(all);
    const commits = { ...all, localWork: { includeUncommitted: false } };
    const heldBack = { includeUncommitted: false, wantsUncommitted: true };
    for (const merge of [{ conflictedFiles: 1 }, { hasUnfinishedMerge: true }]) {
      expect(await send({ work: { ...work, ...merge } })).toEqual({ ...all, localWork: heldBack });
    }
    expect([heldBack, commits.localWork, undefined].map(askedLocalWork)).toEqual([
      "all",
      "commits",
      "none",
    ]);
    expect(await send({ cloud: withLocalWork(cloud, "commits") })).toEqual(commits);
    const none = withLocalWork(cloud, "none");
    expect(await send({ cloud: none, work: { ...work, githubBranch: null } })).toEqual(commits);
    expect(await send({ cloud: none, work })).toEqual({
      localWork: undefined,
      baseRef: "main",
    });
    expect(await send({ cloud: withLocalWork(none, "all") })).toEqual(all);
  });
});

it("keeps the newest conversation within the import limits, counting escaped UTF-8 bytes", () => {
  const message = { role: "user" as const, text: "old", createdAt: "2026-01-01T00:00:00Z" };
  const last = { ...message, text: "latest" };
  const small = cloudConversationMessages([...Array.from({ length: 2000 }, () => message), last]);
  expect(small).toHaveLength(2000);
  expect(small.at(-1)).toEqual(last);
  const large = { ...message, text: '界"'.repeat(100_001) };
  const recent = cloudConversationMessages([...Array.from({ length: 10 }, () => large), last]);
  expect(recent).toHaveLength(9);
  expect(recent[0]?.text).toHaveLength(200_000);
  expect(recent.at(-1)).toEqual(last);
});
