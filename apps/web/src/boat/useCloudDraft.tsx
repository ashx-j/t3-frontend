import { useAtomValue } from "@effect/atom-react";
import {
  cloudThreadSend,
  draftStartTrigger,
  localWorkChoice,
  type CloudTurn,
  describeCloudProject,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  goesAlong,
  githubRemote,
  isLocalWorkRefusal,
  smallerLocalWork,
} from "@t3tools/client-runtime/boat/local-work";
import type { CloudHandOver } from "@t3tools/client-runtime/boat/startup";
import { isToolCheck } from "@t3tools/client-runtime/boat/tool-check";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { readLocalBranch } from "@t3tools/client-runtime/boat/machine-transfer";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
import { readProject } from "../state/entities";
import {
  readEnvironment,
  useEnvironmentConnectedWithConfig,
  useEnvironmentLabel,
} from "../state/environments";
import { readInitialBranchRefs } from "../state/queries";
import { readEnvironmentScopeDenied } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { useStableCallback } from "../hooks/useStableCallback";
import { subscribeComposerInput } from "../lib/composerInput";
import { useOwnerWindow } from "../lib/ownerWindow";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";

import { useCloudSetup } from "./CloudSetup";
import { cancelPacking, forgetHandOver, keepsEarlierHandOver } from "./handOver";
import { handOverAtom, machineTime, startHandOver } from "./startups";
import { sendProjectFiles, settleLocalWork } from "./localWork";
import { chooseLocalWork, leaveCloud, ownLocalWork } from "./localWorkChoice";
import { canRunInCloud, cloudHostsAtom, putDraftInCloud, startVm } from "./pickCloud";
import { isRestoringAtom } from "./takeBack";
import { canHaveSend, packingOfHostAtom } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };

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

const isKnown = (error: unknown) =>
  isSendError(error) && (isLocalWorkRefusal(error.failure) || error.failure.reason === "discarded");

/** Lets a draft run in Cloud: starts its VM while the user types, and gives the message to the user's machine. */
export function useCloudDraft(input: {
  readonly draftId: DraftId | null;
  readonly draft: DraftSessionState | null;
  readonly activeProviderInstanceId: ProviderInstanceId | null;
  readonly cancelPendingEnvironmentChange: () => void;
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly hasSecuredKey: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly composerRef: { readonly current: ChatComposerHandle | null };
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly isSending: boolean;
  /** Sends what is in the composer. */
  readonly sendRef: RefObject<(() => void) | null>;
}) {
  const { composerRef, draft, draftId, providers } = input;
  const m = useMessages();
  const cloud = (draftId !== null && !draft?.promotedTo && draft?.cloud) || null;
  // The check of the tools comes with its text, so only sending it says that the user wants a VM.
  const hasSavedContent = useComposerDraftStore((store) => {
    const saved = cloud !== null && draftId !== null ? store.getComposerDraft(draftId) : null;
    return composerDraftHasUserContent(saved) && !isToolCheck(saved?.prompt ?? "");
  });
  const hasContent = usePreparingComposerImages(draftId ?? "").length > 0 || hasSavedContent;
  const starterId = cloud?.starterId;
  const setup = useCloudSetup(draftId, cloud, input.activeProviderInstanceId);
  const sourceId = cloud?.source.environmentId ?? null;
  const machineName = useEnvironmentLabel(sourceId) ?? m(msg("your machine"));
  const isSourceConnected = useEnvironmentConnectedWithConfig(sourceId);
  const awayMachine =
    cloud?.project?.source === "files" && sourceId !== starterId && !isSourceConnected
      ? machineName
      : null;
  const blockReason =
    cloud && input.hasSecuredKey
      ? m(msg("A saved key in this message cannot leave your machine. Remove it first."))
      : (setup?.reason ??
        (awayMachine &&
          m(
            msg`This project’s code is only on ${{ machine: awayMachine }}. Reconnect it, then send.`,
          )));

  const isRestoring = useAtomValue(isRestoringAtom(draftId));
  const lastRefusal = useAtomValue(refusalAtom(draftId));
  const refusal =
    lastRefusal?.branch === null || lastRefusal?.branch === draft?.branch ? lastRefusal : null;

  const mode = useAtomValue(cloudHostsAtom, (hostsFor) =>
    cloud
      ? hostsFor(cloud.source).find((host) => host.environmentId === starterId)?.vmStartup
      : undefined,
  );
  const start = useEffectEvent((trigger: "select" | "compose") => {
    if (draftId !== null && cloud !== null) startVm(draftId, cloud, trigger);
  });
  const [action, setAction] = useState<{
    id: EnvironmentId;
    mode: typeof mode;
    starterId: typeof starterId;
    intent: "pick" | "input";
  } | null>(null);
  const cloudId = cloud?.environmentId ?? null;
  const intent =
    action?.id === cloudId && action.starterId === starterId && action.mode === mode
      ? action.intent
      : null;
  const ownerWindow = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restored content does not count as user input
  useEffect(() => {
    if (
      cloudId === null ||
      intent === "input" ||
      cloud?.isStarted ||
      mode === "send" ||
      mode === "spare"
    )
      return;
    return subscribeComposerInput(ownerWindow.document, () =>
      setAction({ id: cloudId, starterId, mode, intent: "input" }),
    );
  }, [cloudId, starterId, ownerWindow, intent, mode, cloud?.isStarted]);
  const trigger = mode && blockReason === null ? draftStartTrigger(mode, intent, hasContent) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the text follows the input event, and the draft's host can connect after both
  useEffect(() => {
    if (trigger !== null) start(trigger);
  }, [trigger]);

  const pickCloud = (option: EnvironmentOption) => {
    if (draftId === null || draft === null || draft.cloud) return;
    const project = readProject(draft);
    if (!project) return;
    const picked = putDraftInCloud(draftId, project, ownLocalWork(draftId, draft));
    setAction(
      picked?.starterId && (picked.mode !== "select" || option.startOnPick === picked.starterId)
        ? { ...picked, intent: "pick" }
        : null,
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
  };
  const onEnvironmentChange = useStableCallback((environmentId: EnvironmentId) => {
    const option = input.machines.find((machine) => machine.environmentId === environmentId);
    if (option?.cloud) {
      input.cancelPendingEnvironmentChange();
      pickCloud(option);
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
  /** Whether the draft said at the send that local work stays behind. */
  const saidAwayRef = useRef(false);
  const packedVm = draft?.cloud?.environmentId ?? null;
  const handOver = useAtomValue(handOverAtom(packedVm), (current) =>
    current !== null && current.id === draft?.threadId ? current : null,
  );
  // Also after a reload, when only the machine knows that the message is on its way.
  const isPacking = useAtomValue(
    packingOfHostAtom(draft?.cloud?.starterId ?? null),
    (vms) => packedVm !== null && vms.includes(packedVm),
  );
  // After a reload the composer still has the message, and the draft shows no card.
  const packingItem: ComposerBannerStackItem | null =
    isPacking && !input.isSending && !handOver?.title && draftId && starterId && packedVm
      ? {
          id: "cloud-packing",
          variant: "info",
          icon: <Spinner size="xs" aria-hidden="true" />,
          title: <span aria-live="polite">{m(msg("Packing local work"))}</span>,
          actions: (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void cancelPacking(draftId, starterId, packedVm)}
            >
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
          title: awayMachine
            ? m(msg`${{ machine: awayMachine }} is not connected`)
            : m(msg("Cloud is not available")),
          description: blockReason,
        };

  return {
    /** Also while the message is on its way, so that the page looks as the thread will. */
    active: draft?.cloud !== undefined,
    /** The thread that the draft is becoming. */
    handOver:
      handOver?.title && packedVm ? { title: handOver.title, environmentId: packedVm } : null,
    onEnvironmentChange,
    /** Sends the draft to its VM through the user's machine. Null when it runs elsewhere. */
    send:
      cloud === null || draftId === null || draft === null || !starterId
        ? null
        : {
            starterId,
            /** Where the thread will be. */
            environmentId: cloud.environmentId,
            /** Call it while the composer still has the message. */
            prepare: () => {
              keepsEarlierRef.current = keepsEarlierHandOver(draftId, canHaveSend);
              saidAwayRef.current = !isSourceConnected;
              const current = useComposerDraftStore.getState().getDraftSession(draftId)?.cloud;
              if (current?.environmentId === cloud.environmentId) startVm(draftId, current);
              const project = readProject(cloud.source);
              const described = cloud.project ?? (project && describeCloudProject(project));
              startHandOver(cloud.environmentId, {
                id: draft.threadId,
                title: null,
                starterId,
                startedAt: machineTime(starterId),
                isMove: false,
                source: described?.source ?? "github",
                repositoryUrl: described?.source === "github" ? described.repositoryUrl : null,
                packs: null,
                filesFrom: null,
                isPacking: false,
              });
            },
            start: async ({ input: turn }: { readonly input: CloudTurn }) => {
              const latest = useComposerDraftStore.getState().getDraftSession(draftId) ?? draft;
              const latestCloud = latest.cloud ?? cloud;
              const handOverOfVm = handOverAtom(latestCloud.environmentId);
              const update = (change: Partial<CloudHandOver>) => {
                const current = appAtomRegistry.get(handOverOfVm);
                if (current) appAtomRegistry.set(handOverOfVm, { ...current, ...change, title });
              };
              const title = turn.titleSeed ?? turn.message.text;
              appAtomRegistry.set(refusalAtom(draftId), null);
              update({});
              const settled = await settleLocalWork(latestCloud, latest.branch);
              if (
                settled === "away" &&
                !saidAwayRef.current &&
                localWorkChoice(latestCloud, null) !== "none"
              ) {
                appAtomRegistry.set(handOverOfVm, null);
                if (!keepsEarlierRef.current) forgetHandOver(draftId);
                return AsyncResult.fail(
                  new Error(
                    m(
                      msg`${{ machine: machineName }} is no longer connected. Reconnect it to include local work, or send again to start from GitHub.`,
                    ),
                  ),
                );
              }
              const work = settled === "away" ? null : settled;
              const project = readProject(latestCloud.source);
              const choice = localWorkChoice(latestCloud, work);
              const input = await cloudThreadSend({
                cloud: latestCloud,
                draft: latest,
                remoteName: project ? githubRemote(project.repositoryIdentity) : null,
                localBranchExists: async (name) =>
                  !project
                    ? null
                    : settled === "away"
                      ? (
                          await readInitialBranchRefs(project.environmentId, project.workspaceRoot)
                        ).some((ref) => !ref.isRemote && ref.name === name)
                      : readLocalBranch(appAtomRegistry, vcsEnvironment, {
                          environmentId: latestCloud.source.environmentId,
                          cwd: project.workspaceRoot,
                          name,
                        }),
                work: settled,
                pullRequestUrl: checkoutPullRequestUrlToLink(latest),
                commandId: CommandId.make(randomUUID()),
                turn,
              });
              if (!input) {
                appAtomRegistry.set(handOverOfVm, null);
                if (!keepsEarlierRef.current) forgetHandOver(draftId);
                const source = latestCloud.source.environmentId;
                const host = readEnvironment(source);
                const reason =
                  host?.connection.phase !== "connected"
                    ? m(msg`Reconnect ${{ machine: machineName }}, then try again.`)
                    : readEnvironmentScopeDenied(source, AuthFilesystemReadScope)
                      ? m(
                          msg`This connection lacks permission to see files on ${{ machine: host.label }}.`,
                        )
                      : !project
                        ? m(
                            msg(
                              "This project is no longer on your machine. Add it again, then send again.",
                            ),
                          )
                        : m(msg("Try again"));
                const branch = m(msg`Could not read: ${{ paths: latest.branch ?? "" }}`);
                return AsyncResult.fail(new Error(`${branch}. ${reason}`));
              }
              const from = input.localWork?.transferFrom ?? null;
              update({
                filesFrom: from,
                packs:
                  input.localWork && from === null && goesAlong(work, choice)
                    ? { work: work?.onlyCommits ? null : work, choice }
                    : null,
                isPacking: true,
              });
              const result = await runAtomCommand(
                appAtomRegistry,
                boatEnvironment.sendThread,
                { environmentId: starterId, input },
                QUIET,
              );
              if (result._tag === "Success" && from) {
                const { projectId } = input;
                const { threadId } = turn;
                sendProjectFiles({
                  hostId: starterId,
                  send: { threadId, projectId, transfer: { from } },
                });
              }
              if (result._tag === "Success") update({ isPacking: false });
              else appAtomRegistry.set(handOverOfVm, null);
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
    bannerItem:
      packingItem ??
      (input.hasSecuredKey || !setup?.reason ? (problemItem ?? setup?.item) : setup.item),
    modelDisabledReason: (instanceId: ProviderInstanceId) => {
      const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
      return cloud !== null && driver !== undefined && !canRunInCloud(driver)
        ? m(msg("Not available in Cloud"))
        : null;
    },
  };
}
