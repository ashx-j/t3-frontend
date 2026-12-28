import { useAtomValue } from "@effect/atom-react";
import {
  cloudThreadSend,
  localWorkChoice,
  type CloudDraft,
  type CloudTurn,
  type LocalWorkChoice,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  countTaken,
  isLocalWorkRefusal,
  localWorkText,
  smallerLocalWork,
} from "@t3tools/client-runtime/boat/local-work";
import { isToolCheck } from "@t3tools/client-runtime/boat/tool-check";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { CloudAlertIcon } from "lucide-react";
import { msg, useMessages } from "gt-react";
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { usePreparingComposerImages } from "../components/chat/preparingComposerImages";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import {
  checkoutPullRequestUrlToLink,
  composerDraftHasUserContent,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { subscribeComposerInput } from "../lib/composerInput";
import { useOwnerWindow } from "../lib/ownerWindow";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { useEnvironmentConnectedWithConfig } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { forgetHandOver, keepsEarlierHandOver } from "./handOver";
import { settleLocalWork } from "./localWork";
import { chooseLocalWork, leaveCloud, ownLocalWork } from "./localWorkChoice";
import { canRunInCloud, pickCloudModel, putDraftInCloud } from "./pickCloud";
import { isRestoringAtom } from "./takeBack";
import { canHaveSend, packingOfHostAtom } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };

// Kept outside the view, so leaving a draft and coming back does not ask again.
const startedVms = new Set<EnvironmentId>();

const isSendError = Schema.is(BoatThreadSendError);

/** Why the user's machine did not take the message, for the base that the draft had then. */
const refusalAtom = Atom.family((_draftId: DraftId | null) =>
  Atom.make<{
    readonly error: BoatThreadSendError;
    /** Null if the draft had none yet. It gets one afterwards, which is no other base. */
    readonly branch: string | null;
    readonly askedForUncommitted: boolean;
  } | null>(null).pipe(Atom.keepAlive),
);

/** The message on its way to the user's machine, which first packs the local work. */
const handOverAtom = Atom.family((_draftId: DraftId | null) =>
  Atom.make<{
    readonly title: string;
    readonly environmentId: EnvironmentId;
    /** Null when none goes along. Its `work` is null when the checkout could not be read before. */
    readonly packs: {
      readonly work: BoatLocalWork | null;
      readonly choice: LocalWorkChoice;
    } | null;
    readonly isDone: boolean;
  } | null>(null).pipe(Atom.keepAlive),
);

const isKnown = (error: unknown) =>
  isSendError(error) && (isLocalWorkRefusal(error.failure) || error.failure.reason === "discarded");

/** Gives the VM a head start on the message. A failure shows once there is a message to keep. */
function startVm(draftId: DraftId, cloud: CloudDraft) {
  const { environmentId, host } = cloud;
  startedVms.add(environmentId);
  if (!cloud.isStarted) {
    const store = useComposerDraftStore.getState();
    store.setDraftThreadContext(draftId, { cloud: { ...cloud, isStarted: true } });
  }
  void runAtomCommand(
    appAtomRegistry,
    boatEnvironment.startThreadVm,
    { environmentId: host.environmentId, input: { environmentId, projectId: host.projectId } },
    QUIET,
  );
}

/** Lets a draft run in Cloud: starts its VM while the user types, and gives the message to the user's machine. */
export function useCloudDraft(input: {
  readonly draftId: DraftId | null;
  readonly draft: DraftSessionState | null;
  /** The project on the machine that would start the VM. */
  readonly host: ScopedProjectRef | null;
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly hasSecuredKey: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly composerRef: { readonly current: ChatComposerHandle | null };
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly isSending: boolean;
  /** Sends what is in the composer. */
  readonly sendRef: RefObject<(() => void) | null>;
}) {
  const { composerRef, draft, draftId, host, providers } = input;
  const m = useMessages();
  const cloud = (draftId !== null && !draft?.promotedTo && draft?.cloud) || null;
  // The check of the tools comes with its text, so only sending it says that the user wants a VM.
  const hasSavedContent = useComposerDraftStore((store) => {
    const saved = cloud !== null && draftId !== null ? store.getComposerDraft(draftId) : null;
    return composerDraftHasUserContent(saved) && !isToolCheck(saved?.prompt ?? "");
  });
  const hasContent = usePreparingComposerImages(draftId ?? "").length > 0 || hasSavedContent;
  const hostId = cloud?.host.environmentId ?? null;
  const hostConnected = useEnvironmentConnectedWithConfig(hostId);
  const hostServesBoat = useAtomValue(
    serverEnvironment.configValueAtom(hostId),
    (config) => config === null || servesBoat(config),
  );
  const blockReason =
    cloud === null
      ? null
      : input.hasSecuredKey
        ? m(msg("A saved key in this message cannot leave your machine. Remove it first."))
        : hostServesBoat
          ? null
          : m(msg("T3 Code on this machine does not support Cloud."));

  const isRestoring = useAtomValue(isRestoringAtom(draftId));
  const lastRefusal = useAtomValue(refusalAtom(draftId));
  const refusal =
    lastRefusal?.branch === null || lastRefusal?.branch === draft?.branch ? lastRefusal : null;

  const start = useEffectEvent(() => {
    if (draftId !== null && cloud !== null) startVm(draftId, cloud);
  });
  // A draft can also hold text from another day, or a message that came back from a failed VM.
  const [usedVm, setUsedVm] = useState<EnvironmentId | null>(null);
  const cloudId = cloud?.environmentId ?? null;
  const ownerWindow = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft also changes without the user, so only the browser's input events tell that someone writes it
  useEffect(() => {
    if (cloudId === null || usedVm === cloudId) return;
    return subscribeComposerInput(ownerWindow.document, () => setUsedVm(cloudId));
  }, [cloudId, ownerWindow, usedVm]);
  const vmToStart =
    cloudId === usedVm && hasContent && blockReason === null && hostConnected ? cloudId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the text follows the input event, and the draft's host can connect after both
  useEffect(() => {
    if (vmToStart !== null && !startedVms.has(vmToStart)) start();
  }, [vmToStart]);

  const pickCloud = () => {
    if (draftId === null || draft === null || host === null || draft.cloud) return;
    putDraftInCloud(draftId, host, ownLocalWork(draftId, host));
    setUsedVm(
      useComposerDraftStore.getState().getDraftSession(draftId)?.cloud?.environmentId ?? null,
    );
    const selected = composerRef.current?.getSendContext();
    if (selected?.multipleModelSelections) {
      const { environmentId, threadId } = draft;
      appAtomRegistry.set(
        draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId))),
        null,
      );
      toastManager.add({ type: "info", title: m(msg("Cloud runs one model for each message")) });
    }
    if (!selected || canRunInCloud(selected.selectedProvider)) return;
    pickCloudModel(draftId, draft, providers);
  };
  const onEnvironmentChange = useStableCallback((environmentId: EnvironmentId) => {
    if (
      input.machines.some((machine) => machine.cloud && machine.environmentId === environmentId)
    ) {
      pickCloud();
      return;
    }
    if (cloud !== null && draftId !== null) leaveCloud(draftId, cloud);
    input.onEnvironmentChange(environmentId);
  });

  const smaller = refusal && smallerLocalWork(refusal.error.failure, refusal.askedForUncommitted);
  const sendSmaller = () => {
    if (draftId === null || smaller === null) return;
    appAtomRegistry.set(refusalAtom(draftId), null);
    chooseLocalWork(
      draftId,
      smaller.choice,
      smaller.choice === "none" ? smaller.githubBranch : null,
    );
    input.sendRef.current?.();
  };

  const keepsEarlierRef = useRef(false);
  const handOver = useAtomValue(handOverAtom(draftId));
  const packs = handOver?.packs ?? null;
  const packedVm = handOver?.environmentId ?? cloud?.environmentId ?? null;
  // Also after a reload, when only the machine knows that the message is on its way.
  const isPacking = useAtomValue(
    packingOfHostAtom(draft?.cloud?.host.environmentId ?? null),
    (vms) => packedVm !== null && vms.includes(packedVm),
  );
  const cancelPacking = async () => {
    if (draftId === null || !draft?.cloud || packedVm === null) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.discardSend,
      {
        environmentId: draft.cloud.host.environmentId,
        input: { environmentId: packedVm, onlyPacking: true },
      },
      // Too late for one that the machine has taken. Its thread has a button of its own.
      QUIET,
    );
    if (result._tag === "Success") forgetHandOver(draftId);
  };
  const progressItem: ComposerBannerStackItem | null =
    draft?.cloud && (input.isSending || handOver !== null || isPacking)
      ? {
          // The thread's page goes on with the same banner.
          id: "cloud-send",
          variant: "info",
          icon: <Spinner size="xs" aria-hidden="true" />,
          title: (
            <span aria-live="polite">
              {isPacking || (packs !== null && !handOver?.isDone)
                ? m(msg("Packing local work"))
                : m(msg("Sending"))}
            </span>
          ),
          description: packs?.work && localWorkText(packs.work, packs.choice, m),
          actions: isPacking && (
            <Button size="xs" variant="ghost" onClick={() => void cancelPacking()}>
              {m(msg("Cancel"))}
            </Button>
          ),
        }
      : null;
  const problemItem: ComposerBannerStackItem | null =
    blockReason === null
      ? cloud === null || refusal === null
        ? null
        : {
            id: "cloud-draft",
            variant: "error",
            icon: <CloudAlertIcon />,
            title: m(msg("Message not sent")),
            description: thrownErrorMessage(refusal.error, m),
            actions: smaller && (
              <Button size="xs" variant="outline" onClick={sendSmaller}>
                {smaller.choice === "commits"
                  ? m(msg("Send without uncommitted changes"))
                  : m(msg("Send without local work"))}
              </Button>
            ),
            dismissLabel: m(msg("Dismiss")),
            onDismiss: () => appAtomRegistry.set(refusalAtom(draftId), null),
          }
      : {
          id: "cloud-draft",
          variant: "error",
          icon: <CloudAlertIcon />,
          title: m(msg("Cloud is not available")),
          description: blockReason,
        };

  return {
    /** Also while the message is on its way, so that the page looks as the thread will. */
    active: draft?.cloud !== undefined,
    /** The thread that the draft is becoming. */
    handOver,
    onEnvironmentChange,
    /** Sends the draft to its VM through the user's machine. Null when it runs elsewhere. */
    send:
      cloud === null || draftId === null || draft === null
        ? null
        : {
            /** Where the thread will be. */
            environmentId: cloud.environmentId,
            /** Call it while the composer still has the message. */
            prepare: () => {
              keepsEarlierRef.current = keepsEarlierHandOver(draftId, canHaveSend);
            },
            start: async ({ input: turn }: { readonly input: CloudTurn }) => {
              const latest = useComposerDraftStore.getState().getDraftSession(draftId) ?? draft;
              const latestCloud = latest.cloud ?? cloud;
              const thread = {
                title: turn.titleSeed ?? turn.message.text,
                environmentId: latestCloud.environmentId,
                packs: null,
                isDone: false,
              };
              appAtomRegistry.set(refusalAtom(draftId), null);
              appAtomRegistry.set(handOverAtom(draftId), thread);
              const work = await settleLocalWork(latestCloud, latest.branch);
              const choice = localWorkChoice(latestCloud, work);
              const goesAlong =
                choice !== "none" && (work === null || countTaken(work, choice) > 0);
              const handOver = { ...thread, packs: goesAlong ? { work, choice } : null };
              appAtomRegistry.set(handOverAtom(draftId), handOver);
              const input = cloudThreadSend({
                cloud: latestCloud,
                draft: latest,
                work,
                pullRequestUrl: checkoutPullRequestUrlToLink(latest),
                commandId: CommandId.make(randomUUID()),
                turn,
              });
              const result = await runAtomCommand(
                appAtomRegistry,
                boatEnvironment.sendThread,
                { environmentId: cloud.host.environmentId, input },
                QUIET,
              );
              appAtomRegistry.set(
                handOverAtom(draftId),
                result._tag === "Success" ? { ...handOver, isDone: true } : null,
              );
              const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
              const hasEarlier =
                isSendError(error) &&
                error.failure.reason === "other-send" &&
                keepsEarlierRef.current;
              if (isSendError(error) && !hasEarlier) forgetHandOver(draftId);
              if (isSendError(error) && isLocalWorkRefusal(error.failure)) {
                appAtomRegistry.set(refusalAtom(draftId), {
                  error,
                  branch: latest.branch,
                  askedForUncommitted: input.localWork?.includeUncommitted === true,
                });
              }
              return result;
            },
            /** Whether the user needs no error, because the banner shows it or they cancelled. */
            isKnown,
          },
    sendBlockReason:
      blockReason ??
      (isRestoring
        ? m(msg("Restoring attachments"))
        : isPacking
          ? m(msg("Packing local work"))
          : null),
    bannerItem: progressItem ?? problemItem,
    modelDisabledReason: (instanceId: ProviderInstanceId) => {
      const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
      return cloud !== null && driver !== undefined && !canRunInCloud(driver)
        ? m(msg("Not available in Cloud"))
        : null;
    },
  };
}
