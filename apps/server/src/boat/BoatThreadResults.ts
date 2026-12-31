import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import {
  BoatThreadBranchError,
  type BoatGetThreadWorkInput,
  type BoatGetThreadWorkResult,
  type BoatServedThreadWork,
  type BoatServeThreadWorkInput,
  type BoatTakeThreadWorkInput,
  type BoatTakeThreadWorkResult,
  type BoatThreadWorkTicket,
} from "@t3tools/contracts/boat/threadBranch";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import { transferResult, terminalResult, transferEnvironment } from "@t3tools/shared/boat/transfer";
import { branchNameFromTitle } from "@t3tools/shared/git";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { BRANCH_PREFIX } from "./BoatThreadBranches.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import { BoatThreadVms, gitHubRepository } from "./BoatThreadVms.ts";
import { describeWork } from "./ThreadCopyRecord.ts";
import { ThreadVm } from "./ThreadVm.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";
import { registerResult } from "./threadVmTransfers.ts";
import { TRANSFER_IDLE_MS, TRANSFER_PATH } from "./transfer.ts";
import { connect, readVmConfig } from "./VmClient.ts";

/** For work of many gigabytes on a small VM. */
const PREPARE_MINUTES = 60;
/** A download that is slower than this for its whole length ends. */
const SLOWEST_BYTES_PER_SECOND = 256 * 1024;

const failed = (reason: Exclude<BoatThreadBranchError["failure"]["reason"], "git-failed">) =>
  new BoatThreadBranchError({ failure: { reason } });
const isBranchError = Schema.is(BoatThreadBranchError);
const isVmError = Schema.is(BoatThreadVmError);

/** Fetches a thread's work straight from its VM, which wakes for that. */
export class BoatThreadResults extends Context.Service<
  BoatThreadResults,
  {
    /** On the starter. */
    readonly get: (
      input: BoatGetThreadWorkInput,
      canWrite: boolean,
    ) => Effect.Effect<BoatGetThreadWorkResult, BoatThreadBranchError | BoatThreadVmError>;
    /** On the starter, for a project there. */
    readonly take: (
      input: BoatTakeThreadWorkInput,
      canWriteFiles: boolean,
    ) => Effect.Effect<BoatTakeThreadWorkResult, BoatThreadBranchError>;
    /** On the VM. */
    readonly serve: (
      input: BoatServeThreadWorkInput,
    ) => Effect.Effect<BoatServedThreadWork, BoatThreadBranchError>;
  }
>()("t3/boat/BoatThreadResults") {}

/** Runs the script that other machines run in a terminal, so its limits hold here as well. */
export const makeTakeWork = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  return Effect.fn("BoatThreadResults.takeWork")(function* (
    cwd: string,
    ticket: BoatThreadWorkTicket,
    mode: BoatGetThreadWorkInput["mode"] = "branch",
    inHome = false,
  ) {
    const env = transferEnvironment({ ...ticket, mode, inHome }, false);
    if (!env) return yield* failed("not-accepted");
    const folder = yield* fs
      .makeTempDirectoryScoped({ directory: stateDir, prefix: "t3b-" })
      .pipe(Effect.mapError(() => failed("no-space")));
    const { stdout } = yield* runner
      .run({
        command: "git",
        args: ["t3b"],
        cwd,
        env: { ...env, T3B_TMP: folder },
        timeout: Duration.sum(
          Duration.minutes(30),
          Duration.seconds(ticket.bytes / SLOWEST_BYTES_PER_SECOND),
        ),
      })
      .pipe(
        Effect.tapError((cause) => Effect.logWarning("Could not fetch cloud work", { cause })),
        Effect.mapError(() => failed("unknown")),
      );
    const result = transferResult(terminalResult(stdout, mode));
    if (isBranchError(result)) return yield* result;
    return result;
  }, Effect.scoped);
});

const make = Effect.gen(function* () {
  const request = yield* ThreadVm;
  const vm = request && (yield* makeThreadVmThreads(request));
  const register = yield* registerResult;
  const sends = yield* BoatThreadSends.BoatThreadSends;
  const vms = yield* BoatThreadVms;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const takeWork = yield* makeTakeWork;

  /** By try. The VM drops one after as long. */
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const tickets = new Map<
    string,
    {
      readonly mode: BoatGetThreadWorkInput["mode"];
      readonly inHome: boolean;
      readonly cwd: string;
      readonly ticket: BoatThreadWorkTicket;
      readonly until: number;
    }
  >();

  const serve = Effect.fn("BoatThreadResults.serve")(
    function* ({ threadId, mode }: BoatServeThreadWorkInput) {
      if (!vm || !request || (request.project.source === "empty" && mode !== "folder"))
        return yield* failed("project-not-found");
      const thread = (yield* vm.listThreads).find(
        ({ id, projectId }) => id === threadId && projectId === request.project.id,
      );
      if (!thread) return yield* failed("no-work");
      const { prepared, served } = yield* register((folder, result) =>
        vm.readWork(thread, folder, null, result, mode).pipe(
          Effect.filterOrFail(
            ({ work }) => work.state !== "unreadable",
            () => failed("unreadable"),
          ),
        ),
      );
      return {
        served,
        title: thread.title,
        repository:
          request.project.source === "files" || request.project.source === "empty"
            ? ""
            : request.project.repositoryUrl
                .slice("https://github.com/".length)
                .replace(/\.git$/, ""),
        savedAt: DateTime.formatIso(yield* DateTime.now),
        endedAt: thread.latestRunCompletedAt
          ? DateTime.formatIso(thread.latestRunCompletedAt)
          : null,
        work: describeWork({ summary: prepared.work, wanted: null, held: null }),
      };
    },
    Effect.catchIf(
      (error) => !isBranchError(error),
      (cause) =>
        Effect.logWarning("Could not prepare the work of the cloud thread", { cause }).pipe(
          Effect.andThen(failed("unreadable")),
        ),
    ),
  );

  const prepare = Effect.fn("BoatThreadResults.prepare")(
    function* ({
      environmentId,
      threadId,
      mode,
      repository,
      destinationProjectId,
      destinationHome,
    }: BoatGetThreadWorkInput) {
      const source = yield* sends.sourceOf(environmentId, threadId);
      if (!source) return yield* failed("project-not-found");
      if (
        (mode === "folder") !== !!source.folder ||
        (!!destinationHome && (source.folder !== "home" || destinationProjectId)) ||
        (repository === "") !== !!(source.baseCommit || source.folder) ||
        (destinationProjectId &&
          (source.folder === "home" ||
            (!repository && (source.project || source.projectId !== destinationProjectId))))
      )
        return yield* failed("other-repository");
      const session = yield* vms.signIn({
        ...source,
        branch: null,
        repairs: false,
        ttlMinutes: PREPARE_MINUTES + 5,
      });
      const client = yield* connect(session);
      const { environment } = yield* readVmConfig(client);
      if (
        !(mode === "folder"
          ? environment.capabilities.boatFolderResults
          : environment.capabilities.boatThreadResults)
      )
        return yield* failed("route-missing");
      const served = yield* client[BOAT_WS_METHODS.serveThreadWork]({ threadId, mode }).pipe(
        Effect.timeout(Duration.minutes(PREPARE_MINUTES)),
      );
      if (served.repository.toLowerCase() !== repository.toLowerCase())
        return yield* failed("other-repository");
      const { title, savedAt, endedAt, work } = served;
      const slug = branchNameFromTitle(title) || "thread";
      return {
        savedAt,
        endedAt,
        work,
        ticket: served.served && {
          ...served.served,
          ...(source.baseCommit && { baseCommit: source.baseCommit }),
          ...(source.unbornFolder && { unbornFolder: source.unbornFolder }),
          url: `${session.address}${TRANSFER_PATH}/${served.served.tryId}`,
          name:
            mode === "folder"
              ? `t3code-${slug}-${served.served.tryId.slice(7, 15)}`
              : BRANCH_PREFIX + slug,
        },
      };
    },
    Effect.scoped,
    Effect.mapError((error) =>
      isBranchError(error) || isVmError(error) ? error : failed("network"),
    ),
    Effect.catchDefect(() => Effect.fail(failed("network"))),
  );

  const get = Effect.fn("BoatThreadResults.get")(function* (
    input: BoatGetThreadWorkInput,
    canWrite: boolean,
  ) {
    if (!input.destinationProjectId && !input.destinationHome) return yield* prepare(input);
    if (!canWrite) return yield* failed("write-denied");
    const { workspaceRoot } = input.destinationProjectId
      ? yield* projects.getById(input.destinationProjectId).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() => failed("project-not-found")),
        )
      : { workspaceRoot: stateDir };
    if (input.repository) {
      const repository = gitHubRepository(yield* enrichment.readRepositoryIdentity(workspaceRoot));
      if (repository?.toLowerCase() !== input.repository.toLowerCase())
        return yield* failed("other-repository");
    }
    const prepared = yield* prepare(input);
    const now = yield* Clock.currentTimeMillis;
    for (const [tryId, { until }] of tickets) if (until < now) tickets.delete(tryId);
    if (prepared.ticket) {
      const { ticket } = prepared;
      tickets.set(ticket.tryId, {
        mode: input.mode,
        inHome: !!input.destinationHome,
        cwd: workspaceRoot,
        ticket,
        until: now + TRANSFER_IDLE_MS,
      });
    }
    return prepared;
  });

  const take = Effect.fn("BoatThreadResults.take")(function* (
    { tryId }: BoatTakeThreadWorkInput,
    canWriteFiles: boolean,
  ) {
    const prepared = tickets.get(tryId);
    if (!prepared) return yield* failed("network");
    if (prepared.mode === "folder" && !canWriteFiles) return yield* failed("write-denied");
    tickets.delete(tryId);
    return yield* takeWork(prepared.cwd, prepared.ticket, prepared.mode, prepared.inHome);
  });
  return BoatThreadResults.of({ get, take, serve });
});

export const layer = Layer.effect(BoatThreadResults, make).pipe(Layer.provide(ProcessRunner.layer));
