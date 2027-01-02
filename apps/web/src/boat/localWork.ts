import { takesLocalWork, type CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import { projectMachine } from "@t3tools/client-runtime/boat/machine-transfer";
import {
  matchesSendRepository,
  watchFileTransfers,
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
import type * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { DraftSessionState } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { readProject } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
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

type TransferSend = Pick<CloudThreadSend, "hostId"> & {
  readonly send: Pick<BoatThreadSend, "threadId" | "projectId" | "original" | "repositoryUrl"> & {
    readonly transfer?: { readonly from?: EnvironmentId };
  };
};

function projectTransfer(get: <A>(atom: Atom.Atom<A>) => A, { hostId, send }: TransferSend) {
  const { threadId, projectId, original, transfer } = send;
  const source = transfer?.from;
  if (!source) return;
  const project = get(environmentProjects.projectAtom({ environmentId: source, projectId }));
  const thread = original && get(environmentThreadShells.threadShellAtom(original));
  const host = get(environmentPresentations.allPresentationsAtom).get(source);
  const session = get(environmentSession.sessionStateAtom(source));
  const connected = host?.connection.phase === "connected";
  const machine =
    connected && (!project || thread === null)
      ? "missing-checkout"
      : project && send.repositoryUrl && !matchesSendRepository(project, send.repositoryUrl)
        ? "other-repository"
        : projectMachine(
            // The project's own folder can have the files of another thread.
            project && !project.isScratch
              ? { ...project, workspaceRoot: thread?.worktreePath ?? project.workspaceRoot }
              : project,
            connected ? host.serverConfig?.environment : undefined,
            AsyncResult.isSuccess(session) ? session.value : null,
            project?.isScratch ? thread?.worktreePath : undefined,
          );
  return { starter: hostId, source, projectId, threadId, machine } as const;
}

/** Has the machine with the project push the files of a message or a moved thread to its VM. */
export function sendProjectFiles(entry: TransferSend, recoverTryId?: string) {
  const read = () => projectTransfer((atom) => appAtomRegistry.get(atom), entry);
  const request = read();
  if (!request) return;
  const { machine, ...target } = request;
  // Only a machine that can come back is worth the wait.
  if (recoverTryId && typeof machine === "string" && machine !== "disconnected") return;
  void runAtomCommand(appAtomRegistry, boatEnvironment.sendProjectFiles, {
    ...target,
    readMachine: () => read()?.machine ?? "disconnected",
    ...(recoverTryId && { recoverTryId }),
  });
}

/** A window can close, or lose the machine, after it claimed a transfer. */
export function startRecoveringTransfers(): () => void {
  const stop = watchFileTransfers(
    appAtomRegistry,
    threadSends.sendsAtom,
    (get, entry) => typeof projectTransfer(get, entry)?.machine === "object",
    sendProjectFiles,
  );
  const timer = window.setInterval(() => {
    for (const entry of appAtomRegistry.get(threadSends.sendsAtom).values()) {
      const { state, transfer } = entry.send;
      if (state.phase !== "waiting" || !transfer || transfer.phase === "arrived") continue;
      // Before its start, the starter itself soon says that no machine could send.
      const canSend =
        typeof projectTransfer((atom) => appAtomRegistry.get(atom), entry)?.machine === "object";
      // The starter refuses while another window still takes care of it.
      if (transfer.started || canSend) sendProjectFiles(entry, transfer.tryId);
    }
  }, 60_000);
  return () => {
    stop();
    window.clearInterval(timer);
  };
}

/** How long a send waits for a read of the checkout. */
const SETTLE_MS = 2_000;

/** What a send goes by. A merge can have ended without a sign of it, so one is read again. */
export async function settleLocalWork(
  cloud: CloudDraft,
  baseRef: string | null,
): Promise<ProjectWork | null | "away"> {
  if (!takesLocalWork(cloud)) return null;
  const source = cloud.source.environmentId;
  if (source !== cloud.starterId) {
    if (cloud.project?.source === "files") return null;
    const isConnected = await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentPresentations.connectionPhaseAtom(source),
      predicate: (phase) => phase === "connected",
      timeoutMs: SETTLE_MS,
    });
    if (!isConnected) return "away";
    const project = readProject(cloud.source);
    const cwd = project?.workspaceRoot;
    if (!cwd) return null;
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
