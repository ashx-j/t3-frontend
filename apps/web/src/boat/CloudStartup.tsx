import { useAtomValue } from "@effect/atom-react";
import { describeCloudProject } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  type CloudStartup,
  cloudStepText,
  startupTitle,
} from "@t3tools/client-runtime/boat/startup";
import { isMovingToCloud } from "@t3tools/client-runtime/boat/thread-move";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  pendingWorktreeSetupStage,
  WORKTREE_SETUP_STAGE_ORDER,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts/worktreeSetup";
import { msg, useMessages } from "gt-react";
import type { ReactNode } from "react";

import {
  ActiveStep,
  SetupStepRow,
  type SetupLead,
  WorktreeSetupCard,
} from "../components/chat/WorktreeSetupCard";
import { useEnvironmentLabel } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { type DraftId } from "../composerDraftStore";
import { cancelPacking } from "./handOver";
import { moveStartupAtom, startingMoveAtom, threadMoves } from "./cloudMoveActions";
import { handOverAtom, startupAtom } from "./startups";
import { packingOfHostAtom, threadSends } from "./threadSends";
import { CancelStartup, type SendControls, useSendControls } from "./useCloudSend";

/** A worktree setup on the VM that starts later than this is not part of the startup. */
const SETUP_STARTS_WITHIN_MS = 60_000;

function CloudSteps({
  vmId,
  startup,
  failure,
}: {
  readonly vmId: EnvironmentId;
  readonly startup: CloudStartup;
  readonly failure: ReactNode;
}) {
  const m = useMessages();
  const { starterId } = startup;
  const project = useAtomValue(threadSends.projectAtom(vmId));
  const described =
    project && describeCloudProject({ ...project, environmentId: startup.filesFrom });
  const phase = useAtomValue(environmentPresentations.connectionPhaseAtom(startup.filesFrom));
  const names = {
    filesFrom: useEnvironmentLabel(startup.filesFrom) ?? m(msg("your machine")),
    isAway: phase !== "connected",
    repositoryUrl:
      startup.repositoryUrl ?? (described?.source === "github" ? described.repositoryUrl : null),
  };
  const active = startup.steps.find(({ status }) => status === "running");
  return (
    <>
      <ActiveStep label={active ? cloudStepText(startup, active, names, m).label : null} />
      {startup.steps.map((step) => {
        const { label, detail } = cloudStepText(startup, step, names, m);
        return (
          <div key={step.id}>
            <SetupStepRow
              id={step.id}
              environmentId={starterId}
              status={step.status}
              label={label}
              detail={detail}
              startedAt={step.startedAt}
              endedAt={step.endedAt}
              live={step.status === "running"}
            />
            {step.status === "failed" ? failure : null}
          </div>
        );
      })}
    </>
  );
}

function CancelPacking({
  draftId,
  starterId,
  vmId,
}: {
  readonly draftId: DraftId;
  readonly starterId: EnvironmentId;
  readonly vmId: EnvironmentId;
}) {
  const m = useMessages();
  const isPacking = useAtomValue(packingOfHostAtom(starterId), (vms) => vms.includes(vmId));
  return isPacking ? (
    <CancelStartup
      label={m(msg("Cancel"))}
      onClick={() => void cancelPacking(draftId, starterId, vmId)}
    />
  ) : null;
}

const placeholder = (
  threadId: ThreadId,
  { startedAt, hasWorktree, steps }: CloudStartup,
  phase: "running" | "failed",
): WorktreeSetupSnapshot => ({
  threadId,
  phase,
  startedAt,
  endedAt: null,
  branch: null,
  baseRef: null,
  worktreePath: null,
  setupScript: null,
  // The VM begins with the first one before it reports anything.
  stages: hasWorktree
    ? WORKTREE_SETUP_STAGE_ORDER.map((id, index) => ({
        ...pendingWorktreeSetupStage(id),
        ...(index === 0 && steps.at(-1)?.status === "done" && { status: "running" }),
      }))
    : [],
  error: null,
  sequence: 0,
});

/**
 * The card of a thread that goes to Cloud. Its steps come first and the worktree's own follow, which
 * wait here until the VM reports them. Null once the agent runs, and for every other thread.
 */
export function useCloudStartup(input: {
  readonly vmId: EnvironmentId;
  readonly threadId: ThreadId;
  /** What the VM says of the thread's worktree. */
  readonly setup: WorktreeSetupSnapshot | null;
  readonly runStatus: string | null;
  readonly isFollowUp: boolean;
  /** This window does not know the thread from its VM yet. */
  readonly standsIn: boolean;
  /** Whether the page has the thread's rows. */
  readonly isLoaded: boolean;
  readonly isSending: boolean;
  readonly draftId: DraftId | null;
  readonly controls: SendControls | null;
}): {
  readonly setup: WorktreeSetupSnapshot;
  readonly lead: SetupLead;
  /** Whether the card shows that the VM connects. */
  readonly isConnecting: boolean;
} | null {
  const { controls, draftId, runStatus, setup, threadId, vmId } = input;
  const m = useMessages();
  const startup = useAtomValue(startupAtom(vmId));
  const sentThreadId = useAtomValue(threadSends.sendAtom(vmId), (entry) => entry?.send.threadId);
  // Until the title is there, only the composer knows whether the message is still on its way.
  const isHandedOver = useAtomValue(handOverAtom(vmId), (handOver) => !!handOver?.title);
  if (startup === null || (sentThreadId ?? startup.id) !== threadId) return null;
  const { state } = startup;
  if (state === null && !input.isSending && !isHandedOver) return null;
  const sentAt = state?.phase === "sent" ? Date.parse(state.sentAt) : null;
  if (setup !== null) {
    if (state?.phase === "unknown") return null;
    const isLater =
      sentAt !== null && Date.parse(setup.startedAt) > sentAt + SETUP_STARTS_WITHIN_MS;
    const isRunning = runStatus !== "preparing" && runStatus !== "starting";
    if (isLater || (worktreeSetupAgentStarted(setup) && isRunning)) return null;
  } else if (sentAt !== null) {
    const isPreparing = runStatus === "preparing";
    const isNext = input.standsIn || (startup.hasWorktree && !input.isFollowUp);
    // Only a window that saw the VM connect goes on, so an old thread does not start again.
    const isOpening =
      !input.isLoaded &&
      startup.steps.at(-1)?.startedAt != null &&
      (isPreparing || runStatus === "starting" || runStatus === "running");
    if (!isOpening && !(isPreparing && isNext)) return null;
  }
  const failure = controls?.failure ?? null;
  const isOver = setup !== null && setup.phase !== "running" && setup.phase !== "done";
  return {
    setup: setup ?? placeholder(threadId, startup, failure ? "failed" : "running"),
    isConnecting: startup.steps.some(({ id, status }) => id === "connect" && status === "running"),
    lead: {
      label: m(msg("Cloud startup")),
      title: isOver ? null : (failure?.title ?? startupTitle(startup, m)),
      steps: <CloudSteps vmId={vmId} startup={startup} failure={failure?.content} />,
      // From here on, the card's own buttons act on the VM.
      ...(setup === null && {
        actions:
          controls?.actions ??
          (state === null && draftId !== null ? (
            <CancelPacking draftId={draftId} starterId={startup.starterId} vmId={vmId} />
          ) : null),
      }),
    },
  };
}

/** The same card for the page of a thread that moves to Cloud. Null when it is not on its way. */
export function useMoveCard(
  threadRef: ScopedThreadRef,
  shell: EnvironmentThreadShell | null | undefined,
): ReactNode {
  const m = useMessages();
  const threadKey = scopedThreadKey(threadRef);
  const move = useAtomValue(threadMoves.moveAtom(threadKey));
  const starting = useAtomValue(startingMoveAtom(threadKey));
  const entry =
    isMovingToCloud(move) && move?.send && shell?.handoff?.state !== "departed"
      ? { hostId: move.hostId, send: move.send }
      : null;
  const vmId = entry?.send.environmentId ?? starting;
  const startup = useAtomValue(moveStartupAtom(threadKey));
  const controls = useSendControls(entry);
  if (vmId === null || startup === null) return null;
  const failure = controls?.failure ?? null;
  return (
    <div className="chat-content-lane pb-2">
      <WorktreeSetupCard
        environmentId={startup.starterId}
        snapshot={placeholder(
          threadRef.threadId,
          { ...startup, hasWorktree: false },
          failure ? "failed" : "running",
        )}
        onCancel={null}
        onWorkLocally={null}
        onOpenTerminal={null}
        lead={{
          label: m(msg("Cloud startup")),
          title: failure?.title ?? startupTitle(startup, m),
          withHeader: true,
          steps: (
            <CloudSteps
              vmId={vmId}
              startup={{ ...startup, steps: startup.steps.filter(({ id }) => id !== "connect") }}
              failure={failure?.content}
            />
          ),
          actions: controls?.actions ?? null,
        }}
      />
    </div>
  );
}
