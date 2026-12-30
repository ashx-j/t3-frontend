import { takesLocalWork, type CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import { projectMachine } from "@t3tools/client-runtime/boat/machine-transfer";
import {
  matchesSendRepository,
  type CloudThreadSend,
} from "@t3tools/client-runtime/boat/thread-sends";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  keepsChangesHere,
  githubRemote,
  type ProjectWork,
} from "@t3tools/client-runtime/boat/local-work";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { DraftSessionState } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { readProject, readThreadShell } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { environmentSession } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { threadSends } from "./threadSends";

export const localWorkQuery = ({ source: host }: CloudDraft, baseRef: string | null) =>
  boatEnvironment.localWork({
    environmentId: host.environmentId,
    input: { projectId: host.projectId, baseRef },
  });

export const projectStatus = (environmentId: EnvironmentId, cwd: string) =>
  vcsEnvironment.status({ environmentId, input: { cwd, omitWorkingTreeFiles: false } });

/** Has the machine with the project push the files of a message or a moved thread to its VM. */
export function sendProjectFiles(
  {
    hostId,
    send,
  }: Pick<CloudThreadSend, "hostId"> & {
    readonly send: Pick<BoatThreadSend, "threadId" | "projectId" | "original" | "repositoryUrl"> & {
      readonly transfer?: { readonly from?: EnvironmentId };
    };
  },
  recoverTryId?: string,
) {
  const { threadId, projectId, original, transfer } = send;
  const source = transfer?.from;
  if (!source) return;
  const project = readProject({ environmentId: source, projectId });
  const thread = original && readThreadShell(original);
  const host = readEnvironment(source);
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(source));
  const machine = projectMachine(
    // The project's own folder can have the files of another thread.
    project &&
      thread !== null &&
      (!send.repositoryUrl || matchesSendRepository(project, send.repositoryUrl))
      ? project.isScratch
        ? project
        : { ...project, workspaceRoot: thread?.worktreePath ?? project.workspaceRoot }
      : null,
    host?.connection.phase === "connected" ? host.serverConfig?.environment : undefined,
    AsyncResult.isSuccess(session) ? session.value : null,
    project?.isScratch ? thread?.worktreePath : undefined,
  );
  void runAtomCommand(appAtomRegistry, boatEnvironment.sendProjectFiles, {
    starter: hostId,
    source,
    projectId,
    threadId,
    machine,
    ...(recoverTryId && { recoverTryId }),
  });
}

/** A window can close after it claimed a transfer but before it started the terminal. */
export function startRecoveringTransfers(): () => void {
  const timer = window.setInterval(() => {
    for (const entry of appAtomRegistry.get(threadSends.sendsAtom).values()) {
      const { state, transfer } = entry.send;
      const isOver = state.phase === "failed" || state.phase === "sent";
      if (transfer?.phase === "waiting" && !transfer.started && !isOver)
        sendProjectFiles(entry, transfer.tryId);
    }
  }, 60_000);
  return () => window.clearInterval(timer);
}

/** How long a send waits for a read of the checkout. */
const SETTLE_MS = 2_000;

/** What a send goes by. A merge can have ended without a sign of it, so one is read again. */
export async function settleLocalWork(
  cloud: CloudDraft,
  baseRef: string | null,
): Promise<ProjectWork | null> {
  if (!takesLocalWork(cloud)) return null;
  const source = cloud.source.environmentId;
  if (source !== cloud.starterId) {
    if (cloud.project?.source === "files") return null;
    const project = readProject(cloud.source);
    const cwd = project?.workspaceRoot;
    if (!cwd || readEnvironment(source)?.connection.phase !== "connected") return null;
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.refreshProjectWork,
      { source, cwd, base: baseRef, remote: githubRemote(project.repositoryIdentity) },
      { reportFailure: false, reportDefect: false },
    );
    return result._tag === "Success" ? result.value : null;
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(cloud.source.environmentId));
  if (!servesBoat(config)) return null;
  const query = localWorkQuery(cloud, baseRef);
  const read = () => {
    const result = appAtomRegistry.get(query);
    return AsyncResult.isSuccess(result) ? result.value : null;
  };
  const before = read();
  if (before !== null && keepsChangesHere(before) && !appAtomRegistry.get(query).waiting) {
    appAtomRegistry.refresh(query);
  }
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: query,
    predicate: ({ waiting }) => !waiting,
    timeoutMs: SETTLE_MS,
  });
  return read();
}

/**
 * Whether a draft without a base starts from what is checked out, as it would on the user's machine.
 * From the default branch, the changes in that checkout would stay behind.
 */
export const startsFromCheckout = (draft: DraftSessionState | null) =>
  draft?.cloud !== undefined && draft.envMode === "local";
