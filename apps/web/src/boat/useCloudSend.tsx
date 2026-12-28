import { useAtomValue } from "@effect/atom-react";
import { nextVmId } from "@t3tools/client-runtime/boat/cloud-draft";
import { sentLocalWorkText } from "@t3tools/client-runtime/boat/local-work";
import {
  needsAgentSignIn,
  needsCloudSettings,
  needsNewVm,
  threadSendFailureText,
  threadSendFailureTitle,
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
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { Link } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { CloudAlertIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import type { ChatMessage } from "../types";
import { isTakingBackAtom, takeBack } from "./takeBack";
import { isCopyOnlyAtom, threadSends } from "./threadSends";
import { useAgentFilesNotice } from "./useAgentFilesNotice";

const LIST_TIMEOUT_MS = 5_000;

const isSendError = Schema.is(BoatThreadSendError);

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false, reportDefect: false });

/** What a cloud thread shows while the user's machine still keeps its first message. */
export function useCloudSend(threadRef: ScopedThreadRef) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const [isRetrying, setIsRetrying] = useState(false);
  const isTakingBack = useAtomValue(isTakingBackAtom(environmentId));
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
  const state = entry?.send.state ?? null;
  const failure = state?.phase === "failed" ? state.failure : null;
  const localWork = entry?.send.localWork ?? null;
  const isUnsent = standsIn && state?.phase !== "sent";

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

  const retry = async () => {
    if (entry === null || failure === null) return;
    const retryOn = (newEnvironmentId?: EnvironmentId) =>
      run(boatEnvironment.retrySend, {
        environmentId: entry.hostId,
        input: { environmentId, ...(newEnvironmentId ? { newEnvironmentId } : {}) },
      });
    setIsRetrying(true);
    const newVm = needsNewVm(failure) ? nextVmId(environmentId) : undefined;
    const result = await retryOn(newVm);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const reason = isSendError(error) ? error.failure.reason : null;
      const again = reason === "may-be-sent" && newVm !== undefined ? await retryOn() : result;
      // Another client, or this call before its answer got lost, has moved it to the new VM.
      const hasMoved =
        reason === "not-found" &&
        newVm !== undefined &&
        (await waitForAtomValue({
          registry: appAtomRegistry,
          atom: threadSends.vmOfThreadAtom(threadId),
          predicate: (vmId) => vmId === newVm,
          timeoutMs: LIST_TIMEOUT_MS,
        }));
      if (again._tag === "Failure" && reason !== "sent" && !hasMoved) {
        showError(m(msg("The message could not be sent again")), again);
      }
    }
    setIsRetrying(false);
  };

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

  const progress = isTakingBack
    ? m(msg("Taking the message back"))
    : state?.phase === "waiting"
      ? m(msg("Starting Cloud"))
      : state?.phase === "sent"
        ? m(msg("Connecting to Cloud"))
        : m(msg("Sending"));
  const takeBackButton = (
    <Button
      size="xs"
      variant="ghost"
      disabled={isRetrying}
      onClick={() => entry !== null && takeBack(entry)}
    >
      {failure === null ? m(msg("Cancel")) : m(msg("Edit message"))}
    </Button>
  );
  const bannerItem: ComposerBannerStackItem | null = !isUnsent
    ? null
    : failure === null || isTakingBack
      ? {
          id: "cloud-send",
          variant: "info",
          icon: <Spinner size="xs" aria-hidden="true" />,
          title: <span aria-live="polite">{progress}</span>,
          description: localWork && !isTakingBack ? sentLocalWorkText(localWork, m) : null,
          actions: isTakingBack ? null : takeBackButton,
        }
      : {
          id: "cloud-send",
          variant: "error",
          icon: <CloudAlertIcon />,
          title: threadSendFailureTitle(failure, m),
          description: threadSendFailureText(failure, m),
          actions: (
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
              <Button
                size="xs"
                variant="outline"
                disabled={isRetrying}
                onClick={() => void retry()}
              >
                {m(msg("Try again"))}
              </Button>
            </>
          ),
        };

  return {
    agentFilesNotice,
    /** The VM does not have the thread yet, so there is nothing to load from it. */
    isUnsent,
    /** This client has not seen the thread on its VM yet, so nothing is known of its checkout. */
    standsIn: standsIn || isCopyOnly,
    isCopyOnly,
    /** The message, for a page that did not send it itself. */
    message,
    bannerItem,
    /** Null once the VM lists the thread. Until then a second message stays in the composer. */
    sendBlockReason:
      !standsIn || hasCopy
        ? null
        : failure === null || isTakingBack
          ? progress
          : threadSendFailureTitle(failure, m),
    /** Whose agents and settings to show, because a VM without a connection has not named its own. */
    configEnvironmentId: hostId !== null && !hasConfig ? hostId : environmentId,
  };
}
