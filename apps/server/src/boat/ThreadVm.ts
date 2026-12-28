import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import {
  decodeThreadVmRequest,
  THREAD_VM_MARKER_VARIABLE,
  THREAD_VM_REQUEST_VARIABLE,
  type ThreadVmRequest,
} from "./ThreadVmRequest.ts";

const STORED_REQUEST_FILE = "boat-thread-vm-request";

export class ThreadVmRequestMissingError extends Schema.TaggedError<ThreadVmRequestMissingError>()(
  "ThreadVmRequestMissingError",
  {},
) {
  override get message(): string {
    return `This server is set up as a cloud thread VM, but ${THREAD_VM_REQUEST_VARIABLE} is not set in its environment or login shell and no earlier start stored it.`;
  }
}

export class ThreadVmIdentityConflictError extends Schema.TaggedError<ThreadVmIdentityConflictError>()(
  "ThreadVmIdentityConflictError",
  { environmentIdPath: Schema.String, existing: Schema.String, requested: EnvironmentId },
) {
  override get message(): string {
    return `This server already has the environment id ${this.existing}, so it cannot start as the cloud thread VM ${this.requested}. The id is stored at ${this.environmentIdPath}.`;
  }
}

/** The request this server runs for, or undefined on every server that is not a thread VM. */
export class ThreadVm extends Context.Reference<ThreadVmRequest | undefined>("t3/boat/ThreadVm", {
  defaultValue: () => undefined,
}) {}

const readOptional = Effect.fnUntraced(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.map((contents) => contents.trim()),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
});

// A shell can be slow or fail while the VM boots, and starting without the request is worse than waiting.
const LOGIN_SHELL_RETRY = { schedule: Schedule.spaced("2 seconds"), times: 3 };

const readRequestValue = Effect.fn("ThreadVm.readRequestValue")(function* (
  environment: NodeJS.ProcessEnv,
  storedPath: string,
) {
  const given = environment[THREAD_VM_REQUEST_VARIABLE]?.trim();
  if (given) return given;
  const stored = yield* readOptional(storedPath);
  const fromShell = readLoginShellVariables([THREAD_VM_REQUEST_VARIABLE]).pipe(
    Effect.flatMap((variables) =>
      Effect.fromNullishOr(variables[THREAD_VM_REQUEST_VARIABLE]?.trim() || undefined),
    ),
  );
  const found = yield* (stored ? fromShell : fromShell.pipe(Effect.retry(LOGIN_SHELL_RETRY))).pipe(
    Effect.option,
  );
  const value = Option.getOrElse(found, () => stored);
  return value ? value : yield* new ThreadVmRequestMissingError();
});

const claimIdentity = Effect.fn("ThreadVm.claimIdentity")(function* (requested: EnvironmentId) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { environmentIdPath, stateDir } = yield* ServerConfig.ServerConfig;
  const existing = yield* readOptional(environmentIdPath);
  if (existing === undefined) {
    const temporary = yield* fileSystem.makeTempFileScoped({
      directory: stateDir,
      prefix: ".environment-id-",
    });
    yield* fileSystem.writeFileString(temporary, `${requested}\n`);
    // A link never replaces the id that a command line on this machine may create meanwhile.
    yield* fileSystem.link(temporary, environmentIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );
  } else if (existing === "") {
    yield* writeFileStringAtomically({ filePath: environmentIdPath, contents: `${requested}\n` });
  }
  const owner = yield* readOptional(environmentIdPath);
  if (owner === requested) return;
  return yield* new ThreadVmIdentityConflictError({
    environmentIdPath,
    existing: owner ?? "",
    requested,
  });
}, Effect.scoped);

const resolve = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  if (
    environment.T3CODE_ENVIRONMENT_MACHINE_KIND !== "cloud" ||
    environment[THREAD_VM_MARKER_VARIABLE] !== "1"
  ) {
    return undefined;
  }
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const storedPath = path.join(stateDir, STORED_REQUEST_FILE);
  const value = yield* readRequestValue(environment, storedPath);
  const request = yield* decodeThreadVmRequest(value);
  yield* claimIdentity(request.environmentId);
  yield* writeFileStringAtomically({ filePath: storedPath, contents: `${value}\n` });
  // Agents and terminals inherit this environment, and a T3 server they start is not this VM.
  delete environment[THREAD_VM_MARKER_VARIABLE];
  delete environment[THREAD_VM_REQUEST_VARIABLE];
  return request;
}).pipe(Effect.withSpan("ThreadVm.resolve"));

/** Must be built before anything reads the environment id. */
export const layer = Layer.effect(ThreadVm, resolve);
