// Development only: runs a second T3 server on this machine as if it were a cloud thread's VM.
// Usage: vp run dev:boat-vm https://github.com/octocat/Hello-World --home <new folder>
// The folder holds everything, its own HOME included. Run it again with the same folder to see
// what a restart does, and delete the folder when done.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { THREAD_VM_RECORD_FILE } from "../apps/server/src/boat/ThreadVmRecord.ts";
import {
  encodeThreadVmRequest,
  THREAD_VM_MARKER_VARIABLE,
  THREAD_VM_REQUEST_VARIABLE,
} from "../apps/server/src/boat/ThreadVmRequest.ts";

const FAKE_HOST_COMMAND = '#!/bin/sh\necho "https://thread-vm-$1.example.test"\n';

const command = Command.make(
  "boat-thread-vm",
  {
    repositoryUrl: Argument.String("repository-url"),
    home: Flag.String("home").pipe(Flag.withDescription("The folder that stands in for the VM.")),
    environmentId: Flag.String("environment-id").pipe(Flag.withDefault("local-thread-vm")),
  },
  Effect.fn("boatThreadVm.run")(function* (input) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const node = yield* HostProcess.ExecutablePath;
    const environment = yield* HostProcess.Environment;
    const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
    const home = path.resolve(input.home);
    const baseDir = path.join(home, ".t3");
    const hostCommand = path.join(home, "fake-boat-host");
    yield* fileSystem.makeDirectory(home, { recursive: true });
    yield* fileSystem.writeFileString(hostCommand, FAKE_HOST_COMMAND, { mode: 0o755 });
    const request = yield* encodeThreadVmRequest({
      version: 1,
      environmentId: EnvironmentId.make(input.environmentId),
      project: {
        id: ProjectId.make(`${input.environmentId}-project`),
        title: "Cloud project",
        repositoryUrl: input.repositoryUrl,
        subdirectory: null,
        scripts: [],
      },
    });
    const server = yield* spawner.spawn(
      ChildProcess.make(
        node,
        ["src/bin.ts", "serve", "--host", "127.0.0.1", "--port", `${port}`, "--base-dir", baseDir],
        {
          cwd: path.resolve(import.meta.dirname, "../apps/server"),
          extendEnv: false,
          env: {
            PATH: environment.PATH,
            HOME: home,
            T3CODE_ENVIRONMENT_MACHINE_KIND: "cloud",
            T3CODE_ENVIRONMENT_LABEL: "Cloud",
            T3_BOAT_HOST_COMMAND: hostCommand,
            [THREAD_VM_MARKER_VARIABLE]: "1",
            [THREAD_VM_REQUEST_VARIABLE]: request,
          },
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        },
      ),
    );
    yield* Console.log(
      [
        `Server PID: ${server.pid}`,
        `Descriptor: http://127.0.0.1:${port}/.well-known/t3/environment`,
        `Record: ${path.join(baseDir, "userdata", THREAD_VM_RECORD_FILE)}`,
      ].join("\n"),
    );
    yield* Console.log(`The server exited with code ${yield* server.exitCode}.`);
  }, Effect.scoped),
).pipe(Command.withDescription("Run a second T3 server as a cloud thread's VM until Ctrl-C."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer]),
    NodeRuntime.runMain,
  );
}
