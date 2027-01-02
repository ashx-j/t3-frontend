import {
  askedLocalWork,
  type CloudDraft,
  cloudDraftEnvironmentId,
  withLocalWork,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  type CloudThreadSend,
  canReuseVmAfterEdit,
} from "@t3tools/client-runtime/boat/thread-sends";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { cancelledMoveDraft } from "@t3tools/client-runtime/boat/thread-move";
import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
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
import { BoatThreadSend, type BoatDiscardSendResult } from "@t3tools/contracts/boat/threadSend";
import { ScopedThreadRef, type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "../components/chat/preparingComposerImages";
import { rewindToMessage } from "../components/chat/chatViewSend";
import { serializeComposerImages } from "../components/chat/composerImagePersistence";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import {
  composerDraftHasNonPromptContent,
  composerDraftHasUserContent,
  DraftId,
  refreshMoveDrafts,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { getClientSettings } from "../hooks/useSettings";
import { readArchivedThreadShell } from "../lib/archivedThreadsState";
import { newDraftId, newThreadId } from "../lib/utils";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { boatEnvironment } from "../state/boat";
import { cloudProjectWithSettings } from "./pickCloud";
import { readProject, readThreadShell } from "../state/entities";
import { threadMoves } from "../state/threads";
import { environmentPresentations } from "../state/presentation";
import { buildThreadRouteParams, isThreadRoutePathname } from "../threadRoutes";
import { notifyKeptVms } from "./keptVm";
import { cloudStateAtom } from "./cloudState";
import { endVm, isUnlisted } from "./draftVms";
import {
  hideDeletedThread,
  isDeletedThread,
  leaveThread,
  listsSends,
  threadSends,
} from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };
const MOVES_KEY = "t3code:cloud-pending-moves:v1";
const PendingSend = Schema.Struct({
  hostId: EnvironmentId,
  send: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    original: BoatThreadSend.fields.original,
    projectId: ProjectId,
    projectEnvironmentId: Schema.optionalKey(EnvironmentId),
  }),
});
const PendingMoves = Schema.Array(PendingSend);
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

function readSaved<A, I>(key: string, schema: Schema.Codec<ReadonlyArray<A>, I>) {
  try {
    return getLocalStorageItem(key, schema) ?? [];
  } catch {
    return [];
  }
}

const takeBacksAtom = Atom.make(readSaved(SAVED_KEY, TakeBacks)).pipe(Atom.keepAlive);

/** Whether the message of this VM is on its way back into a draft. */
export const isTakingBackAtom = Atom.family((environmentId: EnvironmentId | null) =>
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
  const { environmentId, projectId, threadId } = send;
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
      keepsVm: canReuseVmAfterEdit(send),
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
  { launch, localWork, localWorkChoice, mayHaveArrived, project }: BoatDiscardSendResult,
  router: AppRouter,
) {
  const { draftId, environmentId, hostId, newThreadId: threadId, projectId } = entry;
  const m = await getMessages();
  const store = useComposerDraftStore.getState();
  const message = launch.initialMessage;
  const isResumed = store.getDraftSession(draftId) !== null;
  if (!isResumed) {
    const source = { environmentId: project?.environmentId ?? hostId, projectId };
    const original = readProject(source);
    const description =
      project ??
      (original && cloudProjectWithSettings(original)) ??
      (launch.workspaceStrategy.type === "root"
        ? {
            source: "empty" as const,
            environmentId: hostId,
            title: readProject(source)?.title ?? m(msg("No project")),
          }
        : undefined);
    const placement = { source, starterId: hostId, ...(description && { project: description }) };
    const baseRef =
      launch.workspaceStrategy.type === "worktree"
        ? (launch.workspaceStrategy.baseRef ?? null)
        : null;
    createDraft(source, draftId, {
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
      ? { environmentId, ...placement, isStarted: true }
      : { environmentId: cloudDraftEnvironmentId(threadId, projectId), ...placement };
    store.setDraftThreadContext(draftId, {
      cloud: withLocalWork(cloud, localWorkChoice ?? askedLocalWork(localWork)),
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
    { environmentId: hostId, input: { environmentId, threadId, acceptsThreadProjects: true } },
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
      if (!(await isUnlisted(entry)) && !isConnected(hostId)) return;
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

// A starter stops reporting the move when Boat loses its VM. The local draft may outlive both.
const ORIGINS_KEY = "t3code:cloud-draft-origins:v1";
const DraftOrigin = Schema.Struct({
  original: ScopedThreadRef,
  projectId: Schema.optionalKey(ProjectId),
});
const Origins = Schema.Array(Schema.Tuple([Schema.String, DraftOrigin]));
const draftOrigins = new Map(readSaved(ORIGINS_KEY, Origins));

export function* movedThreadKeys(get: Atom.AtomContext) {
  yield* get(threadMoves.originalsAtom).keys();
  for (const key of draftOrigins.keys()) {
    if (composerDraftHasUserContent(useComposerDraftStore.getState().draftsByThreadKey[key]))
      yield key;
  }
}

function rememberOrigins(current: ReadonlyMap<string, ScopedThreadRef>) {
  let changed = false;
  for (const [key, original] of current) {
    const saved = draftOrigins.get(key);
    if (saved?.projectId) continue;
    const projectId = readThreadShell(original)?.projectId;
    if (saved && !projectId) continue;
    draftOrigins.set(key, { original, ...(projectId && { projectId }) });
    changed = true;
  }
  for (const key of draftOrigins.keys()) {
    if (
      current.has(key) ||
      composerDraftHasUserContent(useComposerDraftStore.getState().draftsByThreadKey[key])
    )
      continue;
    draftOrigins.delete(key);
    changed = true;
  }
  if (changed) {
    try {
      setLocalStorageItem(ORIGINS_KEY, [...draftOrigins], Origins);
    } catch {
      // The window still knows the original.
    }
  }
}

/** Capture the link before deletion hides the move, but read edits only when deletion succeeds. */
export function restoreDraftOnDelete(target: ScopedThreadRef) {
  const key = scopedThreadKey(target);
  const saved = draftOrigins.get(key);
  const send = appAtomRegistry.get(threadSends.sendAtom(target.environmentId))?.send;
  const delivered = send?.threadId === target.threadId && send.state.phase === "sent" ? send : null;
  const original =
    appAtomRegistry.get(threadMoves.originalsAtom).get(key) ??
    saved?.original ??
    delivered?.original;
  if (!original) return;
  const projectId =
    readThreadShell(original)?.projectId ??
    saved?.projectId ??
    delivered?.projectId ??
    readThreadShell(target)?.projectId ??
    readArchivedThreadShell(original)?.projectId ??
    readArchivedThreadShell(target)?.projectId;
  return () => {
    // Otherwise the draft follower can send the restored draft straight back.
    if (!appAtomRegistry.get(threadSends.removedAtom).has(key) && !isDeletedThread(target.threadId))
      hideDeletedThread(target.threadId);
    return restoreMoveDraft(target, original, projectId);
  };
}

function restoreMoveDraft(
  threadRef: ScopedThreadRef,
  original: ScopedThreadRef,
  projectId: ProjectId | undefined,
) {
  refreshMoveDrafts(threadRef, original);
  const store = useComposerDraftStore.getState();
  const pending = store.getComposerDraft(threadRef);
  const existing = store.getComposerDraft(original);
  const key = scopedThreadKey(threadRef);
  const preparing = countPreparingComposerImages(key) > 0;
  if (!composerDraftHasUserContent(pending) && !preparing) return;
  const draft = cancelledMoveDraft(
    threadRef.threadId,
    existing && composerDraftHasUserContent(existing) ? existing.prompt : null,
    pending?.prompt ?? "",
    preparing || composerDraftHasNonPromptContent(pending),
  );
  if (draft.action === "append") {
    store.setPrompt(original, draft.prompt);
    store.clearComposerContent(threadRef);
    return;
  }
  if (draft.action === "separate") {
    const preferred = DraftId.make(draft.draftId);
    const draftId = composerDraftHasUserContent(store.getComposerDraft(preferred))
      ? newDraftId()
      : preferred;
    if (projectId) {
      createDraft({ environmentId: original.environmentId, projectId }, draftId, {
        threadId: ThreadId.make(draftId),
      });
    }
    store.moveComposerContent(threadRef, draftId);
    movePreparingComposerImagesToThread(key, draftId);
    return draftId;
  }
  store.moveComposerContent(threadRef, original);
  movePreparingComposerImagesToThread(key, original);
}

/** Somebody cancelled the move, or another client took the message back. */
async function leaveTakenBackThread(
  {
    hostId,
    send: { environmentId, original, projectId, projectEnvironmentId, threadId },
  }: typeof PendingSend.Type,
  router: AppRouter,
) {
  const threadRef = { environmentId, threadId };
  const isOpen = isThreadRoutePathname(router.state.location.pathname, threadRef);
  if (original) {
    const draftId = restoreMoveDraft(threadRef, original, projectId);
    if (!isOpen) return;
    await leaveThread(threadRef, () =>
      draftId
        ? openDraft(router, draftId)
        : router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(original),
            replace: true,
          }),
    );
    return;
  }
  const store = useComposerDraftStore.getState();
  if (!isOpen && !composerDraftHasUserContent(store.getComposerDraft(threadRef))) return;
  const draftId = newDraftId();
  createDraft({ environmentId: projectEnvironmentId ?? hostId, projectId }, draftId, {
    threadId: newThreadId(),
  });
  store.moveComposerContent(threadRef, draftId);
  if (isOpen) await leaveThread(threadRef, () => openDraft(router, draftId));
}

/** Keeps what the user typed when a thread that still starts moves to another VM or goes away. */
export function startFollowingSends(router: AppRouter): () => void {
  const saved = readSaved(MOVES_KEY, PendingMoves);
  const pending = new Map(saved.map((entry) => [entry.send.threadId, entry]));
  // A starter can come online with an empty list if another device cancelled while this one was closed.
  const following = Atom.make((get) => {
    const catalog = get(threadSends.catalogValueAtom);
    const hosts = new Map(
      [...enabledEnvironmentIds(catalog)]
        .filter((id) => !isThreadMachine(catalog.entries.get(id)))
        .map((id) => [id, get(cloudStateAtom(id))]),
    );
    return { sends: get(threadSends.sendsAtom), hosts, originals: get(threadMoves.originalsAtom) };
  });
  return appAtomRegistry.subscribe(
    following,
    ({ sends, hosts, originals }) => {
      rememberOrigins(originals);
      const store = useComposerDraftStore.getState();
      const vmOf = new Map([...sends].map(([vmId, { send }]) => [send.threadId, vmId]));
      for (const key of vmOf.size === 0 ? [] : Object.keys(store.draftsByThreadKey)) {
        const from = parseScopedThreadKey(key);
        const vmId = from && vmOf.get(from.threadId);
        if (!from || !vmId || vmId === from.environmentId) continue;
        store.moveComposerContent(from, { environmentId: vmId, threadId: from.threadId });
      }
      for (const host of hosts.values()) {
        if (host?.keptVms?.length) notifyKeptVms(host.keptVms);
      }
      let changed = false;
      for (const [threadId, entry] of pending) {
        const { hostId, send } = entry;
        const cloud = hosts.get(hostId);
        if (!cloud || !listsSends(hostId)) continue;
        // The sidebar can hide a deleted move before its starter hears of the cancellation.
        const current = cloud.sends.find((other) => other.threadId === threadId);
        if (current?.environmentId === send.environmentId && current.state.phase !== "sent")
          continue;
        pending.delete(threadId);
        if (send.original) changed = true;
        if (vmOf.has(threadId) || (!send.original && isDeletedThread(threadId))) continue;
        if (appAtomRegistry.get(isTakingBackAtom(send.environmentId))) continue;
        if (cloud.moves?.some((move) => move.threadId === threadId)) continue;
        void leaveTakenBackThread(entry, router);
      }
      for (const { hostId, send } of sends.values()) {
        if (send.state.phase === "sent" || pending.has(send.threadId)) continue;
        pending.set(send.threadId, { hostId, send });
        if (send.original) changed = true;
      }
      if (changed) {
        try {
          setLocalStorageItem(
            MOVES_KEY,
            [...pending.values()].filter(({ send }) => send.original),
            PendingMoves,
          );
        } catch {
          // This window can still restore the draft until it closes.
        }
      }
    },
    { immediate: true },
  );
}
