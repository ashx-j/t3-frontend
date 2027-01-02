import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { BOAT_WS_METHODS, BoatRpcGroup } from "@t3tools/contracts/boat/rpc";
import { OrchestrationV2GetShellSnapshotError } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatAccount from "./BoatAccount.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import * as BoatThreadBranches from "./BoatThreadBranches.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadDeletes from "./BoatThreadDeletes.ts";
import * as BoatThreadResults from "./BoatThreadResults.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as LocalWork from "./LocalWork.ts";
import * as ThreadVmImport from "./ThreadVmImport.ts";
import * as ThreadVmLosses from "./ThreadVmLosses.ts";
import { readThreadPresence } from "./ThreadVmThreads.ts";

/** Gives the handlers for a connection with `scopes`, over the services that the server has once. */
export const makeBoatRpcLayer = Effect.gen(function* () {
  const account = yield* BoatAccount.BoatAccount;
  const template = yield* BoatTemplateVm.BoatTemplateVm;
  const agentFiles = yield* AgentFiles.AgentFiles;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const sends = yield* BoatThreadSends.BoatThreadSends;
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const results = yield* BoatThreadResults.BoatThreadResults;
  const branches = yield* BoatThreadBranches.BoatThreadBranches;
  const deletes = yield* BoatThreadDeletes.BoatThreadDeletes;
  const moves = yield* ThreadVmImport.ThreadVmImport;
  const losses = yield* ThreadVmLosses.ThreadVmLosses;
  const localWork = yield* LocalWork.LocalWork;

  return (scopes: ReadonlyArray<AuthEnvironmentScope>, sessionId: AuthSessionId) =>
    BoatRpcGroup.toLayer({
      [BOAT_WS_METHODS.account]: (input) => account.read(input),
      [BOAT_WS_METHODS.subscribe]: () =>
        Stream.zipLatestAll(
          scopes.includes(AuthSettingsWriteScope) ? template.changesWithCommands : template.changes,
          sends.changes,
          copies.forcedStops,
          agentFiles.problems,
        ).pipe(
          Stream.map(([template, threads, forcedStops, agentFilesProblems]) => ({
            template,
            ...threads,
            forcedStops,
            sends: scopes.includes(AuthFilesystemReadScope)
              ? threads.sends
              : BoatThreadSends.withoutFileNames(threads.sends),
            agentFilesProblems,
          })),
        ),
      [BOAT_WS_METHODS.setUpTemplate]: (input) => template.setUp(input),
      [BOAT_WS_METHODS.readAgentFiles]: () =>
        // The page also shows the source, which another machine can have changed.
        Effect.forkDetach(template.read).pipe(
          Effect.andThen(projects.listShells()),
          Effect.map((shells) => shells.map(({ workspaceRoot }) => workspaceRoot)),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.flatMap(agentFiles.report),
        ),
      [BOAT_WS_METHODS.setAgentSource]: (input) => template.setAgentSource(input),
      [BOAT_WS_METHODS.noteActivity]: () => vms.noteActivity,
      [BOAT_WS_METHODS.startThreadVm]: (input) => vms.start(input, input.trigger ?? "legacy"),
      [BOAT_WS_METHODS.pairThreadVm]: (input) => vms.pair(input),
      [BOAT_WS_METHODS.importThread]: (input) => moves.importThread(input, sessionId),
      [BOAT_WS_METHODS.confirmMove]: (input) => sends.confirmMove(input),
      [BOAT_WS_METHODS.discardMove]: (input) => sends.discardMove(input),
      [BOAT_WS_METHODS.sendThread]: (input) => sends.send(input),
      [BOAT_WS_METHODS.readTransfer]: ({ threadId, ...options }) =>
        sends.readTransfer(threadId, options),
      [BOAT_WS_METHODS.failTransfer]: (input) => sends.failTransfer(input),
      [BOAT_WS_METHODS.retrySend]: (input) => sends.retry(input),
      [BOAT_WS_METHODS.discardSend]: (input) => sends.discard(input),
      [BOAT_WS_METHODS.readThreadVms]: () => vms.read,
      [BOAT_WS_METHODS.wakeThreadVm]: (input) => vms.wake(input),
      [BOAT_WS_METHODS.readLocalWork]: (input) => localWork.read(input),
      [BOAT_WS_METHODS.subscribeThreadCopies]: () =>
        BoatThreadCopies.updatesOf(copies.changes).pipe(
          // Many VMs can stop or be collected at once, and then each message has every row.
          Stream.throttle({
            cost: () => 1,
            units: 1,
            duration: "2 seconds",
            strategy: "shape",
          }),
        ),
      [BOAT_WS_METHODS.readThreadCopies]: () => copies.read,
      [BOAT_WS_METHODS.setCopySettlement]: (input) =>
        Effect.flatMap(sends.threadOf(input.environmentId), (sent) =>
          copies.setSettlement(input, sent),
        ),
      [BOAT_WS_METHODS.syncThreadStorage]: (input) => copies.syncStorage(input),
      [BOAT_WS_METHODS.readWorkChunk]: (input) => copies.readWorkChunk(input),
      [BOAT_WS_METHODS.deleteThreadCopy]: (input) => deletes.forget(input),
      [BOAT_WS_METHODS.deleteThread]: (input) => deletes.remove(input),
      [BOAT_WS_METHODS.readVmOwner]: (input) => deletes.ownerOf(input),
      [BOAT_WS_METHODS.readThreadLosses]: (input) => losses.read(input),
      [BOAT_WS_METHODS.readThreadPresence]: ({ threadId, checkMove }) =>
        readThreadPresence(threads, threadId, checkMove).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetShellSnapshotError({
                message: "Failed to look for the thread",
                cause,
              }),
          ),
        ),
      [BOAT_WS_METHODS.getThreadWork]: (input) =>
        results.get(
          input,
          scopes.includes(AuthSourceControlWriteScope) &&
            (input.mode === "branch" || scopes.includes(AuthFilesystemWriteScope)),
        ),
      [BOAT_WS_METHODS.takeThreadWork]: (input) =>
        results.take(input, scopes.includes(AuthFilesystemWriteScope)),
      [BOAT_WS_METHODS.serveThreadWork]: (input) => results.serve(input),
      [BOAT_WS_METHODS.createThreadBranch]: (input) => branches.create(input),
    });
});
