import {
  askedLocalWork,
  type CloudDraft,
  cloudDraftEnvironmentId,
  withLocalWork,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  type CloudThreadSend,
  needsAgentSignIn,
  needsNewVm,
} from "@t3tools/client-runtime/boat/thread-sends";
import { parseScopedThreadKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatDiscardSendResult } from "@t3tools/contracts/boat/threadSend";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { rewindToMessage } from "../components/chat/chatViewSend";
import { serializeComposerImages } from "../components/chat/composerImagePersistence";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { composerDraftHasUserContent, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { getClientSettings } from "../hooks/useSettings";
import { newDraftId, newThreadId } from "../lib/utils";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { boatEnvironment } from "../state/boat";
import { readProject } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { isThreadRoutePathname } from "../threadRoutes";
import { endVm } from "./draftVms";
import { isDeletedThread, leaveThread, listsSends, threadSends } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };
const SAVED_KEY = "t3code:cloud-take-backs:v1";
/** `rewindToMessage` leaves the thread alone for a message that was taken back. */
const NO_REWIND = {
  turnCount: 0,
  restoreFiles: false,
  checkpoint: undefined,
  revertThreadCheckpoint: async () => AsyncResult.success(undefined),
};

/** Saved before the user's machine is asked, so that an app that closes meanwhile goes on later. */
const TakeBack = Schema.Struct({
  hostId: EnvironmentId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectId: ProjectId,
  draftId: DraftId,
  newThreadId: ThreadId,
  /** Whether the message can go to the same VM again. */
  keepsVm: Schema.Boolean,
  /** The address where the user asked for it. The draft opens only if they are still there. */
  openFrom: Schema.String,
});
type TakeBack = typeof TakeBack.Type;
const TakeBacks = Schema.Array(TakeBack);

function readSaved(): ReadonlyArray<TakeBack> {
  try {
    return getLocalStorageItem(SAVED_KEY, TakeBacks) ?? [];
  } catch {
    return [];
  }
}

const takeBacksAtom = Atom.make(readSaved()).pipe(Atom.keepAlive);

/** Whether the message of this VM is on its way back into a draft. */
export const isTakingBackAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(takeBacksAtom).some((entry) => entry.environmentId === environmentId)),
);

/** Whether the attachments of a message that was taken back are still on their way into this draft. */
export const isRestoringAtom = Atom.family((draftId: DraftId | null) =>
  Atom.make((get) => get(takeBacksAtom).some((entry) => entry.draftId === draftId)),
);

function setTakeBacks(entries: ReadonlyArray<TakeBack>) {
  appAtomRegistry.set(takeBacksAtom, entries);
  try {
    setLocalStorageItem(SAVED_KEY, entries, TakeBacks);
  } catch {
    // Without the saved entry, closing the app now leaves the message on the user's machine.
  }
}

/** Asks for the message back into a draft. Goes on in the background and after a reload. */
export function takeBack({ hostId, send }: CloudThreadSend) {
  const { environmentId, projectId, state, threadId } = send;
  if (appAtomRegistry.get(isTakingBackAtom(environmentId))) return;
  setTakeBacks([
    ...appAtomRegistry.get(takeBacksAtom),
    {
      hostId,
      environmentId,
      threadId,
      projectId,
      draftId: newDraftId(),
      newThreadId: newThreadId(),
      // After an agent that cannot run, the user likely picks another one, which the VM can have.
      keepsVm:
        state.phase !== "failed" || !needsNewVm(state.failure) || needsAgentSignIn(state.failure),
      openFrom: window.location.href,
    },
  ]);
}

function createDraft(
  project: ScopedProjectRef,
  draftId: DraftId,
  options: Parameters<
    ReturnType<typeof useComposerDraftStore.getState>["setLogicalProjectDraftThreadId"]
  >[3],
) {
  const known = readProject(project);
  const store = useComposerDraftStore.getState();
  store.setLogicalProjectDraftThreadId(
    known === null
      ? scopedProjectKey(project)
      : deriveLogicalProjectKeyFromSettings(
          known,
          selectProjectGroupingSettings(getClientSettings()),
        ),
    project,
    draftId,
    { environmentSelection: "manual", workspaceExplicit: true, ...options },
  );
  store.applyStickyState(draftId);
}

const isConnected = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";

const openDraft = (router: AppRouter, draftId: DraftId) =>
  router.navigate({ to: "/draft/$draftId", params: { draftId }, replace: true });

/** An open composer saves its attachments. This draft may not be open when the app closes. */
async function saveAttachments(
  { draftId, hostId }: TakeBack,
  { attachments }: BoatDiscardSendResult["launch"]["initialMessage"],
) {
  const store = useComposerDraftStore.getState();
  // The user's machine has the files as uploads again, under the ids of the message.
  for (const { id, type } of attachments) {
    if (type === "file") store.setFileUpload(draftId, id, hostId, id);
  }
  const { images = [], persistedAttachments = [] } = store.getComposerDraft(draftId) ?? {};
  const saved = await serializeComposerImages(images, persistedAttachments);
  await store.appendPersistedAttachments(draftId, images, saved);
}

/** False if the attachments have to wait until the machine answers again. */
async function putInDraft(
  entry: TakeBack,
  { launch, localWork, mayHaveArrived }: BoatDiscardSendResult,
  router: AppRouter,
) {
  const { draftId, environmentId, hostId, newThreadId: threadId, projectId } = entry;
  const m = await getMessages();
  const store = useComposerDraftStore.getState();
  const message = launch.initialMessage;
  const isResumed = store.getDraftSession(draftId) !== null;
  if (!isResumed) {
    const host = { environmentId: hostId, projectId };
    const baseRef = launch.workspaceStrategy.baseRef ?? null;
    createDraft(host, draftId, {
      threadId,
      branch: baseRef,
      worktreePath: null,
      envMode: baseRef === null ? "local" : "worktree",
      interactionMode: launch.interactionMode,
      ...(launch.runtimeMode === null ? {} : { runtimeMode: launch.runtimeMode }),
      ...(launch.group ? { group: launch.group } : {}),
      ...(launch.pullRequest && baseRef !== null
        ? { checkoutPullRequest: { url: launch.pullRequest.url, branch: baseRef } }
        : {}),
    });
    const next = appAtomRegistry.get(threadSends.sendAtom(environmentId))?.send.threadId;
    // Another client can have sent the edited message to this VM meanwhile.
    const isTaken = next !== undefined && next !== entry.threadId;
    const goesToSameVm = entry.keepsVm && !mayHaveArrived && !isTaken;
    const cloud: CloudDraft = goesToSameVm
      ? { environmentId, host, isStarted: true }
      : { environmentId: cloudDraftEnvironmentId(threadId, projectId), host };
    store.setDraftThreadContext(draftId, {
      cloud: withLocalWork(cloud, askedLocalWork(localWork)),
    });
    store.setRuntimeMode(draftId, launch.runtimeMode);
    if (launch.modelSelection !== null) {
      store.setModelSelection(draftId, launch.modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    store.moveComposerContent({ environmentId, threadId: entry.threadId }, draftId);
    const typed = store.getComposerDraft(draftId)?.prompt ?? "";
    store.setPrompt(draftId, typed === "" ? message.text : `${message.text}\n\n${typed}`);
    if (mayHaveArrived) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("The first message may still run in Cloud")),
        }),
      );
    }
  }
  if (
    window.location.href === entry.openFrom ||
    isThreadRoutePathname(router.state.location.pathname, {
      environmentId,
      threadId: entry.threadId,
    })
  ) {
    await openDraft(router, draftId);
  }
  if (isResumed) {
    const draft = store.getComposerDraft(draftId);
    const ids = new Set([...(draft?.images ?? []), ...(draft?.files ?? [])].map(({ id }) => id));
    if (message.attachments.every(({ id }) => ids.has(id))) return true;
  }
  const restoredAt = new Date().toISOString();
  const { error } = await rewindToMessage({
    ...NO_REWIND,
    isTakenBack: true,
    message: {
      ...message,
      id: message.messageId,
      role: "user",
      runId: null,
      streaming: false,
      createdAt: restoredAt,
      updatedAt: restoredAt,
    },
    environmentId: hostId,
    routeThreadRef: { environmentId: hostId, threadId },
    threadId,
    draftTarget: draftId,
    composerHasPendingAttachments: false,
    createAssetUrl: (target) =>
      executeAtomQuery(appAtomRegistry, assetEnvironment.createUrl(target), {
        ...QUIET,
        label: "restore attachment",
        refresh: true,
      }),
  });
  if (error === null) {
    await saveAttachments(entry, message);
    return true;
  }
  if (!isConnected(hostId)) return false;
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("The attachments of your message could not be restored")),
      description: error,
    }),
  );
  return true;
}

async function finishTakeBack(entry: TakeBack, router: AppRouter) {
  const { environmentId, hostId, threadId } = entry;
  const result = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.discardSend,
    { environmentId: hostId, input: { environmentId, threadId } },
    QUIET,
  );
  // Without an answer the message may be back already, and only the machine still has its text.
  if (result._tag === "Failure" && !isConnected(hostId)) return;
  const m = await getMessages();
  try {
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    if (!(await putInDraft(entry, result.value, router))) return;
    // The agent can be at work on a VM that may have the message.
    if (!entry.keepsVm && !result.value.mayHaveArrived) {
      // While the message is listed, it counts as a use of the VM.
      const isUnlisted = await waitForAtomValue({
        registry: appAtomRegistry,
        atom: threadSends.sendAtom(environmentId),
        predicate: (next) => next?.send.threadId !== threadId,
        timeoutMs: 5_000,
      });
      if (!isUnlisted && !isConnected(hostId)) return;
      // Last, because this also removes the message and its attachments from the machine.
      endVm({ hostId, environmentId, threadId });
    }
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("The message could not be taken back")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  }
  setTakeBacks(appAtomRegistry.get(takeBacksAtom).filter((other) => other !== entry));
}

const readyTakeBacksAtom = Atom.make((get) =>
  get(takeBacksAtom).filter(
    ({ hostId }) =>
      get(environmentPresentations.connectionPhaseAtom(hostId)) === "connected" &&
      get(boatEnvironment.discardSend.permissionAtom(hostId)),
  ),
);

/** Outlives a restart of the subscription, which does not stop what runs. */
const running = new Set<EnvironmentId>();

/** Runs the asked for take backs, also those from before a reload. */
export function startTakeBacks(router: AppRouter): () => void {
  return appAtomRegistry.subscribe(
    readyTakeBacksAtom,
    (entries) => {
      for (const entry of entries) {
        if (running.has(entry.environmentId)) continue;
        running.add(entry.environmentId);
        void leaveThread(entry, () => finishTakeBack(entry, router)).finally(() =>
          running.delete(entry.environmentId),
        );
      }
    },
    { immediate: true },
  );
}

/** Another client took the message back, so what the user typed here needs a draft of its own. */
async function leaveTakenBackThread(
  { hostId, send: { environmentId, projectId, threadId } }: CloudThreadSend,
  router: AppRouter,
) {
  const threadRef = { environmentId, threadId };
  const isOpen = isThreadRoutePathname(router.state.location.pathname, threadRef);
  const store = useComposerDraftStore.getState();
  if (!isOpen && !composerDraftHasUserContent(store.getComposerDraft(threadRef))) return;
  const draftId = newDraftId();
  createDraft({ environmentId: hostId, projectId }, draftId, { threadId: newThreadId() });
  store.moveComposerContent(threadRef, draftId);
  if (isOpen) await leaveThread(threadRef, () => openDraft(router, draftId));
}

/** Keeps what the user typed when a thread that still starts moves to another VM or goes away. */
export function startFollowingSends(router: AppRouter): () => void {
  let previous: ReadonlyMap<EnvironmentId, CloudThreadSend> = new Map();
  return appAtomRegistry.subscribe(
    threadSends.sendsAtom,
    (sends) => {
      const store = useComposerDraftStore.getState();
      const vmOf = new Map([...sends].map(([vmId, { send }]) => [send.threadId, vmId]));
      for (const key of vmOf.size === 0 ? [] : Object.keys(store.draftsByThreadKey)) {
        const from = parseScopedThreadKey(key);
        const vmId = from && vmOf.get(from.threadId);
        if (!from || !vmId || vmId === from.environmentId) continue;
        store.moveComposerContent(from, { environmentId: vmId, threadId: from.threadId });
      }
      for (const [vmId, entry] of previous) {
        const { state, threadId } = entry.send;
        if (sends.has(vmId) || vmOf.has(threadId) || state.phase === "sent") continue;
        if (isDeletedThread(threadId)) continue;
        if (appAtomRegistry.get(isTakingBackAtom(vmId)) || !listsSends(entry.hostId)) continue;
        void leaveTakenBackThread(entry, router);
      }
      previous = sends;
    },
    { immediate: true },
  );
}
