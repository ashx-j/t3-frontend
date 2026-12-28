import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ThreadVm from "./ThreadVm.ts";
import { encodeThreadVmRequest } from "./ThreadVmRequest.ts";

const encodedRequest = encodeThreadVmRequest({
  version: 1,
  environmentId: EnvironmentId.make("thread-vm"),
  project: {
    id: ProjectId.make("project-1"),
    title: "Project",
    repositoryUrl: "https://github.com/octocat/hello",
    subdirectory: null,
    scripts: [],
  },
});

const CLOUD = { T3CODE_ENVIRONMENT_MACHINE_KIND: "cloud", T3_BOAT_THREAD_VM: "1" };

const start = (environment: NodeJS.ProcessEnv) =>
  ThreadVm.ThreadVm.pipe(
    Effect.provide(ThreadVm.layer),
    Effect.provideService(HostProcess.Environment, environment),
  );

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "thread-vm-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect("takes the requested id once, and keeps it from agents' environments", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { environmentIdPath } = yield* ServerConfig.ServerConfig;
    const environment: NodeJS.ProcessEnv = { ...CLOUD, T3_BOAT_VM: yield* encodedRequest };
    assert.equal((yield* start(environment))?.environmentId, "thread-vm");
    assert.equal(yield* fileSystem.readFileString(environmentIdPath), "thread-vm\n");
    assert.isUndefined(yield* start(environment));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses to start with another id and leaves that id alone", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { environmentIdPath } = yield* ServerConfig.ServerConfig;
    yield* fileSystem.writeFileString(environmentIdPath, "someone-else\n");
    const error = yield* start({ ...CLOUD, T3_BOAT_VM: yield* encodedRequest }).pipe(Effect.flip);
    assert.equal(error._tag, "ThreadVmIdentityConflictError");
    assert.equal(yield* fileSystem.readFileString(environmentIdPath), "someone-else\n");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a server without the VM's marker ignores the request that every shell there has", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { environmentIdPath } = yield* ServerConfig.ServerConfig;
    assert.isUndefined(yield* start({ T3_BOAT_VM: yield* encodedRequest }));
    assert.isFalse(yield* fileSystem.exists(environmentIdPath));
  }).pipe(Effect.provide(layerTest)),
);
