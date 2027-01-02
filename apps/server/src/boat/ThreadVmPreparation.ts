import { CommandId } from "@t3tools/contracts/baseSchemas";
import { BoatCheckoutSubdirectory } from "@t3tools/contracts/boat/threadVm";
import { GitCommandError } from "@t3tools/contracts/git";
import { SourceControlRepositoryError } from "@t3tools/contracts/sourceControl";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadVm from "./ThreadVm.ts";
import {
  decodeThreadVmRecord,
  encodeThreadVmRecord,
  THREAD_VM_RECORD_FILE,
  type ThreadVmRecord,
} from "./ThreadVmRecord.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";

/** Replaces Boat's `host` command, for a machine that is not a Boat VM. */
const HOST_COMMAND_VARIABLE = "T3_BOAT_HOST_COMMAND";
const HOST_TIMEOUT = "15 seconds";
const HOST_RETRY = { schedule: Schedule.exponential("2 seconds"), times: 6 };

const CLONE_TIMEOUT_MS = 10 * 60_000;
// Boat writes the VM's GitHub sign-in about a second after it starts the services, so a refused
// sign-in is worth another try too.
const CLONE_RETRY = { schedule: Schedule.exponential("2 seconds"), times: 3 };

class ThreadVmHostError extends Schema.TaggedError<ThreadVmHostError>()("ThreadVmHostError", {
  port: Schema.Int,
  exitCode: Schema.NullOr(Schema.Int),
}) {
  override get message(): string {
    return `Boat's host command exited with code ${this.exitCode} for port ${this.port}.`;
  }
}

class ThreadVmFolderTakenError extends Schema.TaggedError<ThreadVmFolderTakenError>()(
  "ThreadVmFolderTakenError",
  { folder: Schema.String },
) {
  override get message(): string {
    return "The project's folder on this VM holds something other than a checkout.";
  }
}

class ThreadVmRepositoryUnknownError extends Schema.TaggedError<ThreadVmRepositoryUnknownError>()(
  "ThreadVmRepositoryUnknownError",
  { workspaceRoot: Schema.String },
) {
  override get message(): string {
    return "Git could not say which repository the project's checkout belongs to.";
  }
}

const decodePublishedProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      environmentId: Schema.String,
      subdirectory: Schema.optionalKey(BoatCheckoutSubdirectory),
    }),
  ),
);

const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);
const isGitCommandError = Schema.is(GitCommandError);
const isOwnFailure = Schema.is(
  Schema.Union([ThreadVmFolderTakenError, ThreadVmRepositoryUnknownError]),
);

const nameWithOwner = (repositoryUrl: string) =>
  repositoryUrl.replace("https://github.com/", "").replace(/\.git$/, "");

// Git also classifies broken connections as remote_unreachable.
export function deniedByGitHub(reason: GitCommandError["reason"], detail: string) {
  if (/rate limit|too many requests/i.test(detail)) return false;
  return (
    reason === "authentication_failed" ||
    /(?:remote: Repository not found\.|fatal: repository '[^']+' not found|The requested URL returned error: (?:401|403|404)\b)/i.test(
      detail,
    )
  );
}

function preparationFailure(request: ThreadVmRequest, error: unknown) {
  if (isOwnFailure(error)) return { reason: error.message };
  if (request.project.source === "empty") return { reason: "The VM could not prepare No project." };
  if (request.project.source === "files")
    return { reason: "The VM could not prepare the project from its files." };
  const repository = nameWithOwner(request.project.repositoryUrl);
  if (!isSourceControlRepositoryError(error))
    return { reason: `${repository} could not be set up on the VM.` };
  if (!isGitCommandError(error.cause))
    return { reason: `${repository} could not be cloned in time.` };
  if (deniedByGitHub(error.cause.reason, error.detail))
    return {
      githubAccess: true as const,
      reason: "Boat cannot read this GitHub repository. Check that it exists and give Boat access.",
    };
  return { reason: `${repository} could not be cloned. GitHub may not have answered.` };
}

/** @public */
export const prepare = Effect.fn("ThreadVmPreparation.prepare")(function* (
  request: ThreadVmRequest,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const { project } = request;

  const recordPath = path.join(config.stateDir, THREAD_VM_RECORD_FILE);
  const previous = yield* fileSystem
    .readFileString(recordPath)
    .pipe(
      Effect.flatMap(decodeThreadVmRecord),
      Effect.option,
      Effect.map(Option.filter((record) => record.environmentId === request.environmentId)),
    );
  const prepared = Option.exists(previous, (record) => record.phase === "ready");
  const waitingForFiles = Option.exists(previous, (record) => record.source === "files");
  const record = yield* SynchronizedRef.make<ThreadVmRecord>({
    version: 1,
    environmentId: request.environmentId,
    phase: "hosting",
    reason: null,
    projectId: project.id,
    ...(project.source && { source: project.source }),
    ...(waitingForFiles && { source: "files" as const }),
    ...("repositoryUrl" in project && {
      checkout: { repositoryUrl: project.repositoryUrl, subdirectory: project.subdirectory },
    }),
    workspacePath: null,
    ...Option.getOrUndefined(Option.filter(previous, () => prepared)),
    hosted: false,
    updatedAt: "",
  });
  const save = (change: Partial<ThreadVmRecord>) =>
    SynchronizedRef.updateEffect(record, (current) =>
      Effect.gen(function* () {
        const next = {
          ...current,
          ...change,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        const contents = yield* encodeThreadVmRecord(next);
        yield* writeFileStringAtomically({ filePath: recordPath, contents: `${contents}\n` });
        return next;
      }),
    );

  const environment = yield* HostProcess.Environment;
  const runtime = environment.XDG_RUNTIME_DIR;
  const hostCommand =
    environment[HOST_COMMAND_VARIABLE]?.trim() ||
    path.join(yield* HostProcess.HomeDirectory, ".ascii", "host");
  const host = Effect.gen(function* () {
    // Boat's command needs variables that a VM only has in a login shell.
    const result = yield* runner.run({
      command: "bash",
      args: ["-lc", '"$0" "$@"', hostCommand, String(config.port), "--public"],
      timeout: HOST_TIMEOUT,
    });
    if (result.code !== 0) {
      return yield* new ThreadVmHostError({ port: config.port, exitCode: result.code });
    }
    yield* save({ hosted: true });
  }).pipe(Effect.withSpan("ThreadVmPreparation.host"));

  // On the projects' disk, because a rename moves the finished checkout over.
  const clonesPath = path.join(config.stateDir, "boat-clones");
  const cloneInto = Effect.fn("ThreadVmPreparation.clone")(function* (
    workspaceRoot: string,
    remoteUrl: string,
  ) {
    // In a folder of its own, so a Git process that outlived its server cannot write into this one.
    const staging = yield* fileSystem.makeTempDirectoryScoped({ directory: clonesPath });
    const checkout = path.join(staging, path.basename(workspaceRoot));
    yield* repositories.cloneRepository(
      { remoteUrl, destinationPath: checkout, protocol: "https" },
      { timeoutMs: CLONE_TIMEOUT_MS },
    );
    yield* fileSystem.rename(checkout, workspaceRoot);
  }, Effect.scoped);

  const clone = Effect.fn("ThreadVmPreparation.cloneFromGitHub")(function* (
    workspaceRoot: string,
    project: Extract<ThreadVmRequest["project"], { repositoryUrl: string }>,
  ) {
    if (yield* fileSystem.exists(workspaceRoot)) {
      if (!(yield* fileSystem.exists(path.join(workspaceRoot, ".git"))))
        return yield* new ThreadVmFolderTakenError({ folder: workspaceRoot });
      return true;
    }
    let refusals = 0;
    return yield* cloneInto(workspaceRoot, project.repositoryUrl).pipe(
      Effect.retry({
        ...CLONE_RETRY,
        while: (error) => {
          if (!isSourceControlRepositoryError(error) || !isGitCommandError(error.cause))
            return false;
          return !deniedByGitHub(error.cause.reason, error.detail) || ++refusals === 1;
        },
      }),
      Effect.as(true),
      Effect.catchIf(
        (error) =>
          !!project.allowFileFallback &&
          isSourceControlRepositoryError(error) &&
          isGitCommandError(error.cause) &&
          deniedByGitHub(error.cause.reason, error.detail),
        () => Effect.as(save({ source: "files" }), false),
      ),
    );
  });

  /** Agents otherwise commit under a name of their own. The log gets no cause, to keep the address out. */
  const setAuthor = Effect.forEach(
    [
      ["user.name", request.author?.name],
      ["user.email", request.author?.email],
    ] as const,
    ([key, value]) =>
      Effect.gen(function* () {
        if (value === undefined) return;
        const config = (args: ReadonlyArray<string>, allowNonZeroExit: boolean) =>
          git.execute({
            operation: "ThreadVmPreparation.setAuthor",
            cwd: path.dirname(clonesPath),
            args: ["config", ...args],
            allowNonZeroExit,
          });
        const { stdout } = yield* config(["--get", key], true);
        if (stdout.trim() === "") yield* config(["--global", key, value], false);
      }),
    { discard: true },
  ).pipe(Effect.catch(() => Effect.logWarning("Could not set the user's name for Git on this VM")));

  const setUpProject = Effect.gen(function* () {
    if (project.source === "empty") {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const { projectId } = yield* folders.ensureScratchProject;
      if (projectId !== project.id) {
        return yield* new ManagedProjectFolders.ScratchProjectError({
          workspaceRoot: config.baseDir,
          cause: "No project already has another id.",
        });
      }
      if (project.scripts.length > 0) {
        yield* projects.update({
          projectId,
          commandId: CommandId.make(`scratch-project-scripts:${projectId}`),
          scripts: project.scripts,
        });
      }
      yield* save({
        phase: "ready",
        workspacePath: ManagedProjectFolders.scratchFolderRoot(config.baseDir, path),
      });
      return;
    }
    yield* save({ phase: "cloning" });
    const projectsPath = path.join(config.baseDir, "projects");
    yield* fileSystem.makeDirectory(projectsPath, { recursive: true });
    yield* fileSystem
      .remove(clonesPath, { recursive: true, force: true })
      .pipe(Effect.ignore({ log: true }));
    yield* fileSystem.makeDirectory(clonesPath, { recursive: true });
    let checkout;
    if (project.source !== "files" && !waitingForFiles) {
      const destination = path.join(
        projectsPath,
        path.basename(project.repositoryUrl).replace(/\.git$/, ""),
      );
      if (yield* clone(destination, project)) checkout = destination;
    }
    const workspaceRoot = checkout ?? path.join(projectsPath, "project");
    let subdirectory = project.subdirectory;
    // Delivery publishes a complete checkout with one rename, possibly after a long upload.
    if (!checkout) {
      yield* fileSystem
        .exists(workspaceRoot)
        .pipe(Effect.repeat({ while: (exists) => !exists, schedule: Schedule.spaced("1 second") }));
      const published = yield* fileSystem
        .readFileString(path.join(workspaceRoot, ".git", "boat-project"))
        .pipe(
          Effect.flatMap((text) => Effect.fromOption(decodePublishedProject(text))),
          Effect.orElseSucceed(() => null),
        );
      if (published?.environmentId !== request.environmentId)
        return yield* new ThreadVmFolderTakenError({ folder: workspaceRoot });
      subdirectory ??= published.subdirectory ?? null;
    }
    yield* projects.create({
      commandId: CommandId.make(`project-clone-create:${project.id}`),
      projectId: project.id,
      title: project.title,
      workspaceRoot,
      scripts: project.scripts,
    });
    const created = yield* projects.finishClone({
      projectId: project.id,
      workspaceRoot,
      subdirectory,
    });
    // The app groups projects by repository, and `finishClone` leaves the lookup running.
    if (checkout && (yield* enrichment.readRepositoryIdentity(created.workspaceRoot)) === null) {
      return yield* new ThreadVmRepositoryUnknownError({ workspaceRoot: created.workspaceRoot });
    }
    yield* setAuthor;
    yield* save({ phase: "ready", workspacePath: created.workspaceRoot });
    yield* Effect.logInfo("The cloud thread's project is ready");
  }).pipe(
    Effect.catch((error) =>
      Effect.logError("Could not prepare the cloud thread's project", { cause: error }).pipe(
        Effect.andThen(save({ phase: "failed", ...preparationFailure(request, error) })),
      ),
    ),
  );

  yield* save({});
  const logHostFailure = Effect.catch((error: unknown) =>
    Effect.logWarning("Could not host T3's port through Boat", { cause: error }),
  );
  if (
    runtime &&
    (yield* fileSystem
      .exists(path.join(runtime, `t3-hosted-${config.port}`))
      .pipe(Effect.orElseSucceed(() => false)))
  ) {
    yield* save({ hosted: true });
  } else {
    yield* host.pipe(Effect.retry(HOST_RETRY), logHostFailure, Effect.forkScoped);
  }
  if (!prepared) yield* setUpProject;
});

/** Hosts T3's port and prepares the project on a thread VM. Does nothing on any other server. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const request = yield* ThreadVm.ThreadVm;
    if (request === undefined) return;
    yield* prepare(request).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logError("The cloud thread VM's preparation stopped", { cause }),
      ),
      forkParked,
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));
