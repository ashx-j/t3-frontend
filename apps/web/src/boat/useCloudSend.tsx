import { useAtomValue } from "@effect/atom-react";
import { asFiles, nextVmId } from "@t3tools/client-runtime/boat/cloud-draft";
import { startupTitle } from "@t3tools/client-runtime/boat/startup";
import {
  type CloudThreadSend,
  fileSources,
  isUnclaimed,
  needsGitHubAccess,
  lostSnapshot,
  needsNewVm,
  retryCloudSend,
  threadSendFailureText,
  threadSendFailureTitle,
  type SendActionKind,
  sendActionLabel,
  sendActions,
} from "@t3tools/client-runtime/boat/thread-sends";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  BOAT_AGENTS_URL,
  BOAT_BILLING_URL,
  BOAT_SANDBOXES_URL,
} from "@t3tools/client-runtime/state/boat";
import {
  type AtomCommand,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import { BOAT_GITHUB_URL } from "@t3tools/contracts/boat/threadVm";
import type { BoatRetrySendInput, BoatThreadSendFailure } from "@t3tools/contracts/boat/threadSend";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { ArrowUpRightIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { useEnvironmentLabel } from "../state/environments";
import { cancelMove, isCancellingAtom, moveAgain } from "./cloudMoveActions";
import { useEnvironmentsWithScope } from "../state/session";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { cloudHostsAtom, cloudProjectWithSettings } from "./pickCloud";
import { sendProjectFiles } from "./localWork";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { buildThreadRouteParams } from "../threadRoutes";
import type { ChatMessage } from "../types";
import { machineTime, startHandOver } from "./startups";
import { isTakingBackAtom, takeBack } from "./takeBack";
import { isCopyOnlyAtom, threadSends } from "./threadSends";
import { useAgentFilesNotice } from "./useAgentFilesNotice";

const LIST_TIMEOUT_MS = 5_000;

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false, reportDefect: false });

const LINKS: Partial<Record<SendActionKind, string>> = {
  "connect-github": BOAT_GITHUB_URL,
  "agent-sign-in": BOAT_AGENTS_URL,
  billing: BOAT_BILLING_URL,
  sandboxes: BOAT_SANDBOXES_URL,
};

/** Where the files of a send come from when GitHub does not give them to the VM. */
function useFileSources(entry: CloudThreadSend, isNeeded: boolean) {
  const projects = useProjects();
  const machines = useAtomValue(environmentPresentations.presentationsAtom);
  const read = useEnvironmentsWithScope(projects, AuthTerminalReadScope);
  const operate = useEnvironmentsWithScope(projects, AuthTerminalOperateScope);
  if (!isNeeded) return { sources: [], needsPermission: false };
  const { sources, needsPermission } = fileSources(
    entry,
    projects,
    new Set(
      [...machines]
        .filter(([, machine]) => machine.connection.phase === "connected")
        .map(([id]) => id),
    ),
    (id) => read.has(id) && operate.has(id),
  );
  return {
    needsPermission,
    sources: sources.map((project) => {
      const label = machines.get(project.environmentId)?.entry.target.label ?? project.title;
      const isShared = sources.some(
        ({ environmentId, id }) => environmentId === project.environmentId && id !== project.id,
      );
      return { project, machine: isShared ? `${label} · ${project.workspaceRoot}` : label };
    }),
  };
}

/** Why a send stopped and what the user can do about it, below the step that failed. */
function SendFailure({
  entry,
  failure,
  startsOver,
  isRetrying,
  retry,
  takeBackSend,
  children,
}: {
  readonly entry: CloudThreadSend;
  readonly failure: BoatThreadSendFailure;
  readonly startsOver: boolean;
  readonly isRetrying: boolean;
  readonly retry: (github?: boolean, filesFrom?: BoatRetrySendInput["filesFrom"]) => void;
  readonly takeBackSend: () => void;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const { send, hostId } = entry;
  const { original, transfer, repositoryUrl } = send;
  const isMove = original !== undefined;
  const denied = needsGitHubAccess(failure) && !startsOver;
  const noneCouldSend = isUnclaimed(failure);
  const { needsPermission, ...files } = useFileSources(entry, denied || noneCouldSend);
  // The starter takes another machine only for a send that waits for no files.
  const sources = denied ? files.sources : [];
  const starter = useEnvironmentLabel(hostId) ?? m(msg("your machine"));
  const machine =
    useEnvironmentLabel(transfer?.from ?? send.projectEnvironmentId ?? hostId) ?? starter;
  const text = threadSendFailureText(failure, m, {
    starter,
    machine,
    isMove,
    repositoryUrl,
    sources: sources.length > 0 ? "some" : needsPermission ? "no-permission" : "none",
  });
  const sendsAgain = transfer?.from !== undefined && transfer.phase !== "arrived" && !noneCouldSend;
  const onClick: Partial<Record<SendActionKind, () => void>> = {
    retry: () => retry(),
    "move-again": () => void moveAgain(entry),
    "take-back": takeBackSend,
    "use-github": () => retry(true),
  };
  const agent = failure.reason === "agent-unavailable" ? failure.agent : null;
  return (
    <div className="mt-0.5 mb-2 ml-8 flex flex-col items-start gap-2" role="alert">
      <p className="max-w-prose text-muted-foreground text-sm leading-relaxed wrap-anywhere">
        {text}
        {sendsAgain ? ` ${m(msg("Trying again sends the files as they are then."))}` : null}
      </p>
      <div className="flex max-w-full flex-wrap gap-1.5">
        {sources.map(({ project, machine }, index) => (
          <Button
            key={project.environmentId + project.id}
            size="xs-multiline"
            className="max-w-full"
            variant={index === 0 ? "outline" : "ghost"}
            disabled={isRetrying}
            onClick={() =>
              retry(false, {
                projectId: project.id,
                ...(hostId !== project.environmentId && {
                  project: asFiles(cloudProjectWithSettings(project)),
                }),
              })
            }
          >
            <span className="min-w-0 whitespace-normal wrap-anywhere">
              {m(msg`Send from ${{ machine }}`)}
            </span>
          </Button>
        ))}
        {sendActions(send, failure, startsOver).map((kind, index) => {
          const label = sendActionLabel(kind, { isMove, agent }, m);
          const variant = index === 0 && sources.length === 0 ? "outline" : "ghost";
          const url = LINKS[kind];
          return url ? (
            <Button
              key={kind}
              size="xs"
              variant={variant}
              render={<a href={url} target="_blank" rel="noreferrer noopener" />}
            >
              {label}
              <ArrowUpRightIcon />
            </Button>
          ) : kind === "cloud-settings" ? (
            <Button
              key={kind}
              size="xs"
              variant={variant}
              render={<Link to="/settings/cloud" search={{ machine: hostId }} />}
            >
              {label}
            </Button>
          ) : (
            <Button
              key={kind}
              size="xs"
              variant={variant}
              disabled={isRetrying}
              onClick={onClick[kind]}
            >
              {label}
            </Button>
          );
        })}
        {children}
      </div>
    </div>
  );
}

export interface SendControls {
  /** In one line, for the composer that cannot send yet. */
  readonly summary: string;
  readonly failure: { readonly title: string; readonly content: ReactNode } | null;
  /** What goes below the steps while nothing has failed. */
  readonly actions: ReactNode;
}

/** The way to stop a send or a move, or to go on after it failed. `children` are more buttons. */
export function useSendControls(
  entry: CloudThreadSend | null,
  children?: ReactNode,
): SendControls | null {
  const m = useMessages();
  const [isRetrying, setIsRetrying] = useState(false);
  const isTakingBack = useAtomValue(isTakingBackAtom(entry?.send.environmentId ?? null));
  const isCancelling = useAtomValue(isCancellingAtom(entry?.send.environmentId ?? null));
  const wasDeleted = useAtomValue(
    threadSends.deletedAtom,
    (ids) => entry !== null && ids.includes(entry.send.threadId),
  );
  const removed = useAtomValue(
    threadSends.removedAtom,
    (keys) =>
      entry !== null &&
      keys.has(
        scopedThreadKey({ environmentId: entry.send.environmentId, threadId: entry.send.threadId }),
      ),
  );
  if (entry === null) return null;
  const { send, hostId } = entry;
  const { environmentId, threadId, state } = send;
  const failure = state.phase === "failed" ? state.failure : null;
  const isMove = send.original !== undefined;
  const startsOver =
    failure !== null && (lostSnapshot(failure) || (isMove && (wasDeleted || removed)));

  const showError = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      }),
    );
  };

  const retry = async (github = false, filesFrom?: BoatRetrySendInput["filesFrom"]) => {
    if (failure === null) return;
    setIsRetrying(true);
    const local = filesFrom && !filesFrom.project && needsNewVm(failure) ? filesFrom : null;
    const host =
      local &&
      appAtomRegistry
        .get(cloudHostsAtom)({ environmentId: hostId, projectId: local.projectId })
        .find((next) => next.environmentId === hostId);
    const starterPicksVm = host?.startsWithFiles && host.canDelete && host.canSend;
    const newVm = !starterPicksVm && needsNewVm(failure) ? nextVmId(environmentId) : undefined;
    if (newVm) {
      startHandOver(newVm, {
        id: send.original?.handoffId ?? threadId,
        title: null,
        starterId: hostId,
        startedAt: machineTime(hostId),
        isMove,
        source: send.source ?? "github",
        repositoryUrl: send.repositoryUrl ?? null,
        packs: null,
        filesFrom: null,
        isPacking: false,
      });
    }
    const error = await retryCloudSend({
      send,
      github,
      filesFrom,
      newVm,
      retry: (input) => run(boatEnvironment.retrySend, { environmentId: hostId, input }),
      moved: async (vm) => {
        const atom = threadSends.sendAtom(vm);
        await waitForAtomValue({
          registry: appAtomRegistry,
          atom,
          predicate: (next) => next?.send.threadId === threadId,
          timeoutMs: LIST_TIMEOUT_MS,
        });
        const next = appAtomRegistry.get(atom);
        return next?.send.threadId === threadId ? next.send : null;
      },
      startFiles: () => {
        const from = filesFrom?.project?.environmentId;
        if (!filesFrom || !from) return sendProjectFiles(entry);
        sendProjectFiles({
          hostId,
          send: { ...send, projectId: filesFrom.projectId, transfer: { from } },
        });
      },
    });
    if (error) {
      showError(
        isMove
          ? m(msg("The thread could not be moved again"))
          : m(msg("The message could not be sent again")),
        error,
      );
    }
    setIsRetrying(false);
  };

  const takeBackSend = () => (isMove ? void cancelMove(entry) : takeBack(entry));
  if (isTakingBack || isCancelling) {
    const summary = isTakingBack
      ? m(msg("Taking the message back"))
      : m(msg("Cancelling the move"));
    return {
      summary,
      failure: null,
      actions: (
        <span
          className="flex h-6 items-center gap-1.5 px-2 text-muted-foreground text-xs"
          aria-live="polite"
        >
          <Spinner size="xs" aria-hidden />
          {summary}
        </span>
      ),
    };
  }
  if (failure !== null) {
    const title = threadSendFailureTitle(failure, m, isMove);
    return {
      summary: title,
      failure: {
        title,
        content: (
          <SendFailure
            entry={entry}
            failure={failure}
            startsOver={startsOver}
            isRetrying={isRetrying}
            retry={(github, filesFrom) => void retry(github, filesFrom)}
            takeBackSend={takeBackSend}
          >
            {children}
          </SendFailure>
        ),
      },
      actions: null,
    };
  }
  return {
    summary: startupTitle({ isMove, state }, m),
    failure: null,
    // The message is on the VM by then, so nothing can take it back.
    actions:
      state.phase === "sent" ? null : (
        <>
          <CancelStartup
            label={isMove ? m(msg("Cancel move")) : m(msg("Cancel"))}
            onClick={takeBackSend}
          />
          {children}
        </>
      ),
  };
}

export function CancelStartup({
  label,
  onClick,
}: {
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <Button size="xs" variant="ghost-muted" onClick={onClick}>
      <XIcon aria-hidden />
      {label}
    </Button>
  );
}

/** What a cloud thread shows while the user's machine still keeps its first message. */
export function useCloudSend(threadRef: ScopedThreadRef) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const listed = useAtomValue(threadSends.sendAtom(environmentId));
  const entry = listed?.send.threadId === threadId ? listed : null;
  const standsIn = useAtomValue(
    sentThreads.standsInAtom(environmentId),
    (shown) => shown?.send.threadId === threadId,
  );
  const hasCopy = useAtomValue(
    threadSends.copyAtom(environmentId),
    (copied) => copied?.copy.threadId === threadId,
  );
  const isCopyOnly = useAtomValue(isCopyOnlyAtom(environmentId));
  const hostId = useAtomValue(threadSends.hostAtom(environmentId));
  const start = useAtomValue(sentThreads.messageStartAtom(environmentId));
  const agentFilesNotice = useAgentFilesNotice(environmentId);
  const hasConfig = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null,
  );
  const isUnsent = standsIn && entry?.send.state.phase !== "sent";
  const original = entry?.send.original;
  const controls = useSendControls(
    entry,
    original ? (
      <Button
        size="xs"
        variant="ghost-muted"
        render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(original)} />}
      >
        {m(msg("Open original thread"))}
      </Button>
    ) : null,
  );
  const message: ChatMessage | null =
    start?.threadId === threadId
      ? {
          id: MessageId.make(`boat-send:${threadId}`),
          role: "user",
          text: start.text,
          attachments: start.attachments.map(({ name, sizeBytes }, index) => ({
            type: "file",
            id: ChatAttachmentId.make(`boat-send-${threadId}-${index}`),
            name,
            mimeType: "application/octet-stream",
            sizeBytes,
          })),
          runId: null,
          streaming: false,
          createdAt: start.createdAt,
          updatedAt: start.createdAt,
        }
      : null;

  return {
    agentFilesNotice,
    /** The VM does not have the thread yet, so there is nothing to load from it. */
    isUnsent,
    /** This client has not seen the thread on its VM yet, so nothing is known of its checkout. */
    standsIn: standsIn || isCopyOnly,
    isCopyOnly,
    /** The message, for a page that did not send it itself. */
    message,
    controls,
    /** Null once the VM lists the thread. Until then a second message stays in the composer. */
    sendBlockReason:
      !standsIn || hasCopy ? null : (controls?.summary ?? m(msg("Connecting to Cloud"))),
    /** Whose agents and settings to show, because a VM without a connection has not named its own. */
    configEnvironmentId: hostId !== null && !hasConfig ? hostId : environmentId,
  };
}
