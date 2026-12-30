import { useAtomValue } from "@effect/atom-react";
import { asFiles, nextVmId } from "@t3tools/client-runtime/boat/cloud-draft";
import { sentLocalWorkText } from "@t3tools/client-runtime/boat/local-work";
import {
  type CloudThreadSend,
  canRetryFromGitHub,
  fileSources,
  needsGitHubAccess,
  lostSnapshot,
  needsAgentSignIn,
  needsCloudSettings,
  needsNewVm,
  retryCloudSend,
  threadSendFailureText,
  threadSendFailureTitle,
  threadSendProgressText,
} from "@t3tools/client-runtime/boat/thread-sends";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { BOAT_AGENTS_URL } from "@t3tools/client-runtime/state/boat";
import {
  type AtomCommand,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import { BOAT_GITHUB_URL } from "@t3tools/contracts/boat/threadVm";
import type { BoatRetrySendInput } from "@t3tools/contracts/boat/threadSend";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { msg, T, useMessages } from "gt-react";
import { CloudAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { saveDraftFile } from "../lib/voiceRecordingStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { useEnvironmentLabel } from "../state/environments";
import { cancelMove, isCancellingAtom, moveAgain } from "./cloudMoveActions";
import { useEnvironmentsWithScope } from "../state/session";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { cloudProjectWithSettings } from "./pickCloud";
import { sendProjectFiles } from "./localWork";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { buildThreadRouteParams } from "../threadRoutes";
import type { ChatMessage } from "../types";
import { isTakingBackAtom, takeBack } from "./takeBack";
import { isCopyOnlyAtom, threadSends } from "./threadSends";
import { useAgentFilesNotice } from "./useAgentFilesNotice";

const LIST_TIMEOUT_MS = 5_000;
const savedFiles = new WeakMap<File, string>();

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false, reportDefect: false });

function SendFromMachine({
  entry,
  disabled,
  retry,
}: {
  readonly entry: CloudThreadSend;
  readonly disabled: boolean;
  readonly retry: (filesFrom: NonNullable<BoatRetrySendInput["filesFrom"]>) => void;
}) {
  const m = useMessages();
  const projects = useProjects();
  const machines = useAtomValue(environmentPresentations.presentationsAtom);
  const read = useEnvironmentsWithScope(projects, AuthTerminalReadScope);
  const operate = useEnvironmentsWithScope(projects, AuthTerminalOperateScope);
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
  if (!sources.length)
    return needsPermission ? (
      <p>{m(msg("Connect with permission to use terminals."))}</p>
    ) : (
      <p>
        <T>None of your connected machines has this project</T>
      </p>
    );
  return (
    <>
      <p>
        {m(
          msg(
            "Or send the branch and its history from your machine. Ignored files and uncommitted changes to .env files stay behind.",
          ),
        )}
      </p>
      <div className="flex flex-wrap justify-end gap-1">
        {sources.map((project) => {
          const { id, environmentId } = project;
          const label = machines.get(environmentId)?.entry.target.label ?? project.title;
          const machine = sources.some(
            (other) => other.environmentId === environmentId && other.id !== id,
          )
            ? `${label} · ${project.workspaceRoot}`
            : label;
          return (
            <Button
              key={environmentId + id}
              size="xs-multiline"
              className="max-w-full"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                retry({
                  projectId: id,
                  ...(entry.hostId !== environmentId && {
                    project: asFiles(cloudProjectWithSettings(project)),
                  }),
                })
              }
            >
              <span className="min-w-0 whitespace-normal wrap-anywhere">
                {m(msg`Send from ${{ machine }}`)}
              </span>
            </Button>
          );
        })}
      </div>
    </>
  );
}

/** How a message or a moved thread gets to its VM, with a way to try again or to take it back. */
export function useSendProgress(entry: CloudThreadSend | null) {
  const m = useMessages();
  const [isRetrying, setIsRetrying] = useState(false);
  const isTakingBack = useAtomValue(isTakingBackAtom(entry?.send.environmentId ?? null));
  const isCancelling = useAtomValue(isCancellingAtom(entry?.send.environmentId ?? null));
  const wasDeleted = useAtomValue(
    threadSends.deletedAtom,
    (ids) => entry !== null && ids.includes(entry.send.threadId),
  );
  const machine = useEnvironmentLabel(
    entry?.send.transfer ? (entry.send.transfer.from ?? entry.hostId) : null,
  );
  if (entry === null) return null;
  const { send, hostId } = entry;
  const { environmentId, threadId, state, transfer } = send;
  const failure = state.phase === "failed" ? state.failure : null;
  const isMove = send.original !== undefined;
  const isEnding = isTakingBack || isCancelling;
  const transferring = transfer?.from !== undefined && transfer.phase !== "arrived";
  const startsOver = failure && (lostSnapshot(failure) || (isMove && wasDeleted));
  const denied = failure && needsGitHubAccess(failure);
  const canUseGitHub = !startsOver && canRetryFromGitHub(send);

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
    const newVm = needsNewVm(failure) ? nextVmId(environmentId) : undefined;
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

  const progress = isTakingBack
    ? m(msg("Taking the message back"))
    : isCancelling
      ? m(msg("Cancelling the move"))
      : threadSendProgressText(send, machine ?? send.projectTitle ?? "", m);
  const takeBackButton = (
    <Button
      size="xs"
      variant="ghost"
      disabled={isRetrying}
      onClick={() => (isMove ? void cancelMove(entry) : takeBack(entry))}
    >
      {isMove
        ? m(msg("Cancel move"))
        : failure === null
          ? m(msg("Cancel"))
          : m(msg("Edit message"))}
    </Button>
  );
  const failureActions = failure ? (
    <>
      {needsCloudSettings(failure) ? (
        <Button size="xs" variant="ghost" render={<Link to="/settings/cloud" />}>
          {m(msg("Open Cloud settings"))}
        </Button>
      ) : null}
      {needsAgentSignIn(failure) ? (
        <Button
          size="xs"
          variant="ghost"
          render={<a href={BOAT_AGENTS_URL} target="_blank" rel="noreferrer noopener" />}
        >
          {m(msg("Open Boat"))}
        </Button>
      ) : null}
      {takeBackButton}
      {denied ? (
        <Button
          size="xs"
          variant="ghost"
          render={<a href={BOAT_GITHUB_URL} target="_blank" rel="noreferrer noopener" />}
        >
          {m(msg("Give Boat access"))}
        </Button>
      ) : null}
      {canUseGitHub ? (
        <Button size="xs" variant="ghost" disabled={isRetrying} onClick={() => void retry(true)}>
          {m(msg("Use GitHub branch"))}
        </Button>
      ) : null}
      <Button
        size="xs"
        variant="outline"
        disabled={isRetrying}
        onClick={() => void (startsOver ? moveAgain(entry) : retry())}
      >
        {startsOver ? m(msg("Move again")) : m(msg("Try again"))}
      </Button>
    </>
  ) : null;
  const title = failure && threadSendFailureTitle(failure, m, isMove);
  const item: ComposerBannerStackItem =
    failure === null || isEnding
      ? {
          id: "cloud-send",
          variant: "info",
          icon: <Spinner size="xs" aria-hidden="true" />,
          title: <span aria-live="polite">{progress}</span>,
          description:
            send.localWork && !isEnding ? sentLocalWorkText(send.localWork, isMove, m) : undefined,
          actions: isEnding ? null : takeBackButton,
        }
      : {
          id: "cloud-send",
          variant: "error",
          icon: <CloudAlertIcon />,
          title,
          description: transferring || denied ? null : threadSendFailureText(failure, m, isMove),
          children:
            transferring || denied ? (
              <div className="space-y-2 px-3 pb-2 text-xs leading-relaxed wrap-anywhere">
                <p>
                  {threadSendFailureText(failure, m, isMove)}
                  {isMove || denied
                    ? null
                    : ` ${m(msg("Trying again sends the files as they are then."))}`}
                </p>
                <div className="flex flex-wrap justify-end gap-1">{failureActions}</div>
                {denied && !startsOver ? (
                  <SendFromMachine
                    entry={entry}
                    disabled={isRetrying}
                    retry={(source) => void retry(false, source)}
                  />
                ) : null}
              </div>
            ) : null,
          actions: transferring || denied ? null : failureActions,
        };
  return { item, summary: isEnding || title === null ? progress : title };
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
  const progress = useSendProgress(entry);
  const isUnsent = standsIn && entry?.send.state.phase !== "sent";
  const original = entry?.send.original;
  const files = useComposerDraftStore((state) =>
    original && entry.send.state.phase !== "sent"
      ? state.getComposerDraft(threadRef)?.files
      : undefined,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep file bytes until the VM confirms the continuation, even if it already lists the thread.
  useEffect(() => {
    for (const { id, file } of files ?? []) {
      if (!file || savedFiles.get(file) === id) continue;
      savedFiles.set(file, id);
      saveDraftFile(id, file);
    }
  }, [files]);
  const bannerItem =
    progress && original
      ? {
          ...progress.item,
          actions: (
            <>
              <Button
                size="xs"
                variant="ghost"
                render={
                  <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(original)} />
                }
              >
                {m(msg("Open original thread"))}
              </Button>
              {progress.item.actions}
            </>
          ),
        }
      : (progress?.item ?? null);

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
    bannerItem: isUnsent ? bannerItem : null,
    /** Null once the VM lists the thread. Until then a second message stays in the composer. */
    sendBlockReason:
      !standsIn || hasCopy ? null : (progress?.summary ?? m(msg("Connecting to Cloud"))),
    /** Whose agents and settings to show, because a VM without a connection has not named its own. */
    configEnvironmentId: hostId !== null && !hasConfig ? hostId : environmentId,
  };
}
