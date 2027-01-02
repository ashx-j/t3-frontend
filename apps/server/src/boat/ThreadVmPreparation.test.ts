import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  decodeThreadVmRecord,
  encodeThreadVmRecord,
  THREAD_VM_RECORD_FILE,
} from "./ThreadVmRecord.ts";
import * as ThreadVmPreparation from "./ThreadVmPreparation.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";

it("distinguishes GitHub refusing a clone from a broken connection", () => {
  const { deniedByGitHub } = ThreadVmPreparation;
  assert.isTrue(deniedByGitHub("authentication_failed", "fatal: could not read Username"));
  assert.isTrue(
    deniedByGitHub(
      "remote_unreachable",
      "fatal: repository 'https://github.com/example/app/' not found",
    ),
  );
  assert.isTrue(deniedByGitHub(undefined, "remote: Repository not found."));
  assert.isFalse(
    deniedByGitHub("remote_unreachable", "fatal: Could not read from remote repository."),
  );
  assert.isFalse(deniedByGitHub(undefined, "The requested URL returned error: 503"));
  assert.isFalse(
    deniedByGitHub(undefined, "rate limit exceeded. The requested URL returned error: 403"),
  );
});

const projectId = ProjectId.make("cloud-project");
const request = {
  version: 1,
  environmentId: EnvironmentId.make("thread-vm"),
  project: {
    id: projectId,
    title: "Cloud project",
    repositoryUrl: "https://github.com/octocat/hello",
    subdirectory: "apps/web",
    scripts: [],
  },
  author: { name: "Someone", email: "someone@example.test" },
} satisfies ThreadVmRequest;

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** Real Git with a global config of its own, except that a clone of the request's URL reads the repository in `<home>/origin`. */
const layerGit = Layer.effect(
  GitVcsDriver.GitVcsDriver,
  Effect.gen(function* () {
    const base = yield* GitVcsDriver.GitVcsDriver;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    return GitVcsDriver.GitVcsDriver.of({
      ...base,
      execute: (input) =>
        base.execute({
          ...input,
          env: {
            ...input.env,
            GIT_CONFIG_GLOBAL: `${baseDir}/gitconfig`,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${baseDir}/origin.insteadOf`,
            GIT_CONFIG_VALUE_0: request.project.repositoryUrl,
          },
        }),
    });
  }),
).pipe(Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))));

const layerTest = Layer.mergeAll(
  ManagedProjectFolders.layer,
  SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.effect(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.makeWithProviders([]),
      ),
    ),
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provide(TestSourceControlHost.layer()),
  ),
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provideMerge(
    GitWorkflow.layerGitOnly.pipe(
      Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
    ),
  ),
  Layer.provideMerge(layerGit),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(ProjectFaviconResolver.layer),
  Layer.provideMerge(T3ProjectFileLoader.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "thread-vm-clone-" })),
  Layer.provideMerge(layerNode),
);

const setUp = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const origin = path.join(baseDir, "origin");
  const run = (...args: ReadonlyArray<string>) =>
    git.execute({ operation: "test", cwd: origin, args });
  yield* fileSystem.makeDirectory(path.join(origin, "apps/web"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(origin, "apps/web/index.txt"), "hello\n");
  yield* run("init", "--quiet", "--initial-branch", "main");
  yield* run("add", ".");
  yield* run("-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "--quiet", "-m", "first");
  const recordPath = path.join(stateDir, THREAD_VM_RECORD_FILE);
  return {
    checkout: path.join(baseDir, "projects/hello"),
    clonesDir: path.join(stateDir, "boat-clones"),
    readRecord: fileSystem.readFileString(recordPath).pipe(Effect.flatMap(decodeThreadVmRecord)),
    writePhase: (phase: "cloning" | "ready") =>
      encodeThreadVmRecord({
        version: 1,
        environmentId: request.environmentId,
        phase,
        reason: null,
        projectId,
        workspacePath: null,
        hosted: true,
        updatedAt: "2026-12-26T00:00:00.000Z",
      }).pipe(Effect.flatMap((record) => fileSystem.writeFileString(recordPath, record))),
    start: ThreadVmPreparation.prepare(request).pipe(
      Effect.scoped,
      // No such command, so hosting fails at every start here.
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        T3_BOAT_HOST_COMMAND: path.join(baseDir, "missing-host-command"),
      }),
    ),
  };
});

it.effect("only the published delivery can supply a file project and its folder within Git", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const vm = yield* setUp;
    const checkout = baseDir + "/projects/project";
    const start = ThreadVmPreparation.prepare({
      ...request,
      project: { id: projectId, source: "files", title: "App", scripts: [], subdirectory: null },
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        T3_BOAT_HOST_COMMAND: baseDir + "/missing-host-command",
      }),
    );
    yield* fs.makeDirectory(checkout, { recursive: true });
    yield* start;
    assert.equal((yield* vm.readRecord).phase, "failed");
    yield* fs.remove(checkout);
    yield* fs.rename(baseDir + "/origin", checkout);
    const publish = (environmentId: string) =>
      fs.writeFileString(
        checkout + "/.git/boat-project",
        JSON.stringify({ environmentId, subdirectory: "apps/web" }),
      );
    yield* publish("other");
    yield* start;
    assert.equal((yield* vm.readRecord).phase, "failed");
    yield* publish(request.environmentId);
    yield* start;
    assert.equal((yield* vm.readRecord).workspacePath, checkout + "/apps/web");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a clone that a kill cut short is started again, also while hosting fails", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projects = yield* ProjectService.ProjectService;
    const vm = yield* setUp;
    yield* fileSystem.makeDirectory(path.join(vm.clonesDir, "dead/hello/.git"), {
      recursive: true,
    });
    yield* vm.writePhase("cloning");
    const { baseDir } = yield* ServerConfig.ServerConfig;
    yield* fileSystem.writeFileString(
      path.join(baseDir, "gitconfig"),
      "[user]\n\tname = Of the VM\n",
    );

    yield* vm.start;

    const readConfig = (key: string) =>
      git
        .execute({ operation: "test", cwd: vm.checkout, args: ["config", "--get", key] })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    assert.equal(yield* readConfig("user.name"), "Of the VM");
    assert.equal(yield* readConfig("user.email"), "someone@example.test");
    const record = yield* vm.readRecord;
    assert.equal(record.phase, "ready");
    assert.isFalse(record.hosted);
    assert.equal(record.workspacePath, path.join(vm.checkout, "apps/web"));
    assert.deepEqual(yield* fileSystem.readDirectory(vm.clonesDir), []);
    const { projects: listed } = yield* projects.snapshot;
    assert.deepEqual(
      listed.map((project) => [project.id, project.repositoryIdentity?.canonicalKey]),
      [[projectId, "github.com/octocat/hello"]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a finished checkout is kept, whether or not the record already says ready", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const vm = yield* setUp;
    yield* vm.start;
    const work = path.join(vm.checkout, "work.txt");
    yield* fileSystem.writeFileString(work, "unpushed\n");

    // Killed between the end of the clone and the last write of the record.
    yield* vm.writePhase("cloning");
    yield* vm.start;
    assert.equal((yield* vm.readRecord).phase, "ready");
    yield* vm.start;

    assert.equal((yield* vm.readRecord).phase, "ready");
    assert.equal(yield* fileSystem.readFileString(work), "unpushed\n");
    assert.lengthOf((yield* projects.snapshot).projects, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["denied", "late", "offline"] as const)(
  "a %s GitHub clone uses the appropriate retry schedule and checkout",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const vm = yield* setUp;
      const original = yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const clock = yield* Clock.Clock;
      let attempts = 0;
      const checkout = baseDir + "/projects/project";
      if (scenario === "denied") {
        yield* fs.makeDirectory(baseDir + "/projects", { recursive: true });
        yield* fs.rename(baseDir + "/origin", checkout);
        yield* fs.writeFileString(
          checkout + "/.git/boat-project",
          JSON.stringify({ environmentId: request.environmentId }),
        );
      }
      const start = ThreadVmPreparation.prepare({
        ...request,
        project: { ...request.project, allowFileFallback: true },
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {
          ...(yield* HostProcess.Environment),
          T3_BOAT_HOST_COMMAND: baseDir + "/missing-host-command",
        }),
        Effect.provideService(SourceControlRepositoryService.SourceControlRepositoryService, {
          ...original,
          cloneRepository: (input, options) =>
            Effect.gen(function* () {
              attempts++;
              if (scenario === "late" && attempts === 2)
                return yield* original.cloneRepository(input, options);
              const detail =
                scenario === "offline"
                  ? "The requested URL returned error: 503"
                  : "remote: Repository not found.";
              return yield* new SourceControlRepositoryError({
                provider: SourceControlProviderKind.make("github"),
                operation: "cloneRepository",
                detail,
                cause: new GitCommandError({
                  operation: "clone",
                  command: "git",
                  cwd: baseDir,
                  detail,
                }),
              });
            }),
        }),
      );
      yield* start.pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            [2000, 4000, 8000].includes(Duration.toMillis(duration))
              ? Effect.yieldNow
              : clock.sleep(duration),
        }),
      );
      const record = yield* vm.readRecord;
      assert.equal(attempts, scenario === "offline" ? 4 : 2);
      assert.equal(record.phase, scenario === "offline" ? "failed" : "ready");
      assert.equal(record.source === "files", scenario === "denied");
      assert.equal(
        record.workspacePath,
        scenario === "offline"
          ? null
          : (scenario === "denied" ? checkout : vm.checkout) + "/apps/web",
      );
    }).pipe(Effect.provide(layerTest)),
);
