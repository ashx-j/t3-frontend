import {
  CommandId,
  EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import {
  BOAT_CONVERSATION_BYTES,
  BOAT_MOVE_PROMPT_MAX_CHARS,
  boatMessageBytes,
  type BoatConversation,
  type BoatMoveTarget,
  type BoatOriginal,
  type BoatSendConversationInput,
} from "@t3tools/contracts/boat/threadMove";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
import type { BoatThreadProject } from "@t3tools/contracts/boat/threadVm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpImportedMessage } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopedThreadKey } from "../environment/scoped.ts";
import type { HandoffRequestItem } from "../handoffRequest.ts";
import { request } from "../rpc/client.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "../state/environmentHttpAuth.ts";
import { threadCanMoveNow, threadCanStartHandoff } from "../state/peerLinks.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../state/models.ts";
import { sameData } from "../state/sameData.ts";
import { asFiles, type CloudHost, cloudSetupStep, selectCloudHost } from "./cloudDraft.ts";
import { isThreadMachine } from "./threadMachines.ts";

const MAX_MESSAGES = 2_000;
/** A page can take long to arrive over a slow relay. */
const PAGE_TIMEOUT_MS = 60_000;

/** Pass the visible conversation in chronological order. The most recent exchange takes priority. */
export function cloudConversationMessages(history: readonly OrchestratorMcpImportedMessage[]) {
  const messages: OrchestratorMcpImportedMessage[] = [];
  let bytes = 0;
  for (let i = history.length - 1; i >= 0 && messages.length < MAX_MESSAGES; i--) {
    const { role, text, createdAt } = history[i]!;
    if (!text.trim()) continue;
    const message = { role, text: text.slice(0, 200_000), createdAt };
    bytes += boatMessageBytes(message);
    if (bytes > BOAT_CONVERSATION_BYTES) break;
    messages.push(message);
  }
  return messages.reverse();
}

const visibleMessages = (rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) =>
  rows.flatMap(({ item }): ReadonlyArray<OrchestratorMcpImportedMessage> => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    if (!item.text.trim() || (item.type === "assistant_message" && item.streaming)) return [];
    return [
      {
        role: item.type === "user_message" ? "user" : "assistant",
        text: item.text,
        createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
      },
    ];
  });

type Turn = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

/**
 * Where a conversation is: the number of its last turn that nobody rewound. A finished turn can still
 * get items, so their count would change by itself.
 */
export const lastTurnPosition = (turns: ReadonlyArray<Turn>) =>
  turns.reduce(
    (last, { ordinal, status }) => (status === "rolled_back" ? last : Math.max(last, ordinal)),
    0,
  );

export const readTurns = (threadId: ThreadId) =>
  request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, { threadId, fields: ["runs"] }).pipe(
    Effect.map(({ runs, thread }) => ({
      turns: runs,
      settled: thread.settledOverride === "settled",
      unsettledAt: thread.unsettledAt ? DateTime.formatIso(thread.unsettledAt) : null,
    })),
  );

/** The conversation as a move takes it along. Null while the thread works. */
export const readConversation = Effect.fn("Boat.readConversation")(function* (threadId: ThreadId) {
  // First, so that a message that comes in meanwhile counts as one after the snapshot.
  const { turns, unsettledAt } = yield* readTurns(threadId);
  const isBusy = turns.some(({ status }) =>
    ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((blocking) => blocking === status),
  );
  if (isBusy) return null;
  const page = { group: "orchestration", method: "GET", timeoutMs: PAGE_TIMEOUT_MS } as const;
  const newest = { params: { threadId }, query: {} };
  const snapshot = yield* executeConnectedEnvironmentHttpRequest({
    ...page,
    url: (urls) => urls.threadBoundedSnapshot(newest),
    request: ({ client, headers }) =>
      client.threadBoundedSnapshot({
        ...newest,
        headers: withOrchestrationProtocolHeader(headers),
      }),
  });
  let history = visibleMessages(snapshot.projection.visibleTurnItems);
  let messages = cloudConversationMessages(history);
  let cursor = snapshot.hasMoreHistory ? snapshot.historyCursor : null;
  while (cursor !== null && messages.length === history.length && messages.length < MAX_MESSAGES) {
    const older = { params: { threadId }, query: { cursor, view: "conversation" as const } };
    const next = yield* executeConnectedEnvironmentHttpRequest({
      ...page,
      url: (urls) => urls.threadHistoryPage(older),
      request: ({ client, headers }) =>
        client.threadHistoryPage({ ...older, headers: withOrchestrationProtocolHeader(headers) }),
    });
    history = visibleMessages(next.items).concat(history);
    messages = cloudConversationMessages(history);
    cursor = next.hasMoreHistory ? next.nextCursor : null;
  }
  return { lastPosition: lastTurnPosition(turns), unsettledAt, messages };
});
export type CloudConversation = NonNullable<Effect.Success<ReturnType<typeof readConversation>>>;

/**
 * Settles the original of a delivered move, unless it went on since the snapshot. The server refuses
 * if a turn starts or a message is queued between this look and the command.
 */
export const settleOriginal = Effect.fn("Boat.settleOriginal")(function* ({
  threadId,
  handoffId,
  lastPosition,
  unsettledAt,
}: BoatOriginal) {
  const { turns, settled, unsettledAt: reopened } = yield* readTurns(threadId);
  if (lastTurnPosition(turns) !== lastPosition) return "went-on" as const;
  if (settled || (unsettledAt !== undefined && reopened !== unsettledAt)) return "settled" as const;
  const latest = turns.reduce<Turn | null>(
    (newest, turn) => (newest === null || turn.ordinal > newest.ordinal ? turn : newest),
    null,
  );
  return yield* request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
    type: "thread.settle",
    // The same in every window and after a reload, so an original that the user reopened stays open.
    commandId: CommandId.make(`command:boat-move:${handoffId}:settle`),
    threadId,
    ...(latest && { expectedLatestRunId: latest.id }),
  }).pipe(
    Effect.as("settled" as const),
    Effect.catchTags({
      OrchestrationV2DispatchCommandError: () => Effect.succeed("went-on" as const),
    }),
  );
});

/** The same model of the thread's agent on the starter. Null when Cloud does not offer it. */
export function cloudMoveModel(
  agents: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>,
  selection: ModelSelection,
  driver: string | null,
): ModelSelection | null {
  const able = agents.filter(({ models }) => models.some(({ slug }) => slug === selection.model));
  const agent =
    able.find(({ instanceId }) => instanceId === selection.instanceId) ??
    able.find((candidate) => candidate.driver === driver);
  return agent ? { ...selection, instanceId: agent.instanceId } : null;
}

/** The machine that starts the VM of a thread on `sourceId`, and what is still missing there. */
export function selectMoveHost<
  Host extends CloudHost & {
    readonly supportsMoves: boolean;
    readonly supportsTransfers: boolean;
    readonly supportsFolderMoves: boolean;
  },
>(hosts: ReadonlyArray<Host>, sourceId: EnvironmentId, scratch = false, files = false) {
  const able = hosts.map((host) => ({
    ...host,
    supportsProjects:
      host.supportsProjects &&
      host.supportsMoves &&
      (!scratch || host.supportsFolderMoves) &&
      (!files || host.supportsFileProjects === true),
  }));
  const host = selectCloudHost(able, sourceId) ?? able[0] ?? null;
  const lacksTransfers = host?.environmentId !== sourceId && host?.supportsTransfers === false;
  return { host, step: lacksTransfers ? "update-server" : cloudSetupStep(host) } as const;
}

/** A retry keeps the prompt but no longer needs to answer a card. */
export type CloudHandoff = Partial<
  Pick<HandoffRequestItem, "id" | "continuationPrompt" | "environmentId">
>;

export function cloudMoveWaitStatus(
  confirmed: EnvironmentThreadShell,
  current: EnvironmentThreadShell | null,
) {
  if (!current || current.archivedAt !== null || !threadCanStartHandoff(current.handoff)) {
    return "unavailable";
  }
  if (
    current.latestRun?.runId !== confirmed.latestRun?.runId ||
    current.latestUserMessageAt !== confirmed.latestUserMessageAt
  ) {
    return "changed";
  }
  return threadCanMoveNow(current) ? "ready" : "waiting";
}

export const cloudMovePromptTooLong = (card: CloudHandoff | undefined) =>
  (card?.continuationPrompt?.length ?? 0) > BOAT_MOVE_PROMPT_MAX_CHARS;

export const requestsFiles = (suggestion: EnvironmentId | undefined) =>
  suggestion?.toLowerCase() === "cloud (files)";

export function prefersCloud(suggestion: EnvironmentId | undefined, hasMachines: boolean) {
  return suggestion?.toLowerCase() === "cloud" || requestsFiles(suggestion) || !hasMachines;
}

type MoveDestination = {
  readonly card?: CloudHandoff | undefined;
  readonly thread: EnvironmentThreadShell;
  readonly project: BoatThreadProject;
  readonly starterId: EnvironmentId;
  /** Names this move. A later one of the same thread needs another. */
  readonly handoffId: string;
};

export function cloudMoveVmRequest(input: MoveDestination) {
  const { thread, handoffId } = input;
  const { environmentId, projectId } = thread;
  const isRemote = input.starterId !== environmentId;
  const files = input.project.source === "github" && requestsFiles(input.card?.environmentId);
  return {
    environmentId: EnvironmentId.make(`cloud-${handoffId}-${projectId}`),
    projectId,
    ...(isRemote
      ? { project: files ? asFiles(input.project) : input.project }
      : files && { files }),
  };
}

export function cloudMoveRequest(
  input: MoveDestination & {
    readonly conversation: CloudConversation;
    readonly modelSelection: ModelSelection;
    readonly includeUncommitted: boolean;
  },
): BoatSendConversationInput {
  const { thread, handoffId, conversation, modelSelection, includeUncommitted } = input;
  const { environmentId, source } = thread;
  const isRemote = input.starterId !== environmentId;
  return {
    ...cloudMoveVmRequest(input),
    localWork: {
      includeUncommitted: input.project.source === "empty" || includeUncommitted,
      ...(isRemote && { transferFrom: environmentId }),
    },
    conversation: {
      source: { environmentId, threadId: thread.id, handoffId },
      ...conversation,
      ...(input.card?.continuationPrompt && {
        continuationPrompt: input.card.continuationPrompt,
      }),
      title: source.title.slice(0, 512),
      modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      ...(thread.group && { group: thread.group }),
      ...(source.pinnedAt && {
        pin: { pinnedAt: source.pinnedAt, orderKey: source.pinOrderKey ?? null },
      }),
    } satisfies BoatConversation,
  };
}

/** A thread that goes to Cloud or went there. `environmentId` and `threadId` are those in Cloud. */
export interface ThreadMove extends BoatMoveTarget {
  /** The user's machine that takes care of it. */
  readonly hostId: EnvironmentId;
  readonly original: BoatOriginal;
  readonly delivered: boolean;
  /** Null when the starter only keeps the link. */
  readonly send: BoatThreadSend | null;
}

/** Keep an occupied composer intact when the pending draft has more than text. */
export function cancelledMoveDraft(
  threadId: ThreadId,
  existing: string | null,
  pending: string,
  hasAttachments: boolean,
) {
  if (existing === null) return { action: "restore" } as const;
  if (hasAttachments) return { action: "separate", draftId: `boat-move-${threadId}` } as const;
  return { action: "append", prompt: [existing, pending].filter(Boolean).join("\n\n") } as const;
}

export const offersCloudMove = (
  thread: EnvironmentThreadShell,
  project: EnvironmentProject | null,
  onVm: boolean,
) =>
  project !== null &&
  !onVm &&
  thread.archivedAt === null &&
  thread.lineage.sideChat !== true &&
  thread.lineage.relationshipToParent !== "subagent";

export const canContinueElsewhere = (
  thread: EnvironmentThreadShell,
  move: ThreadMove | null,
  hasDestination: boolean,
) => threadCanStartHandoff(thread.handoff) && !isMovingToCloud(move) && hasDestination;

export const isMovingToCloud = (move: ThreadMove | null) => move !== null && !move.delivered;

/** A move under way counts before one that arrived. Of two that arrived, the later one counts. */
const isNewer = (move: ThreadMove, other: ThreadMove) =>
  move.delivered !== other.delivered
    ? other.delivered
    : (move.send?.createdAt ?? "") >= (other.send?.createdAt ?? "");

interface MoveSources {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** What a machine reports about its cloud threads. */
  readonly cloudAtom: (hostId: EnvironmentId) => Atom.Atom<BoatCloudState | null>;
  /** The cloud threads that the user deleted here. */
  readonly deletedAtom: Atom.Atom<ReadonlyArray<ThreadId>>;
  readonly removedAtom?: Atom.Atom<ReadonlySet<string>>;
  readonly cacheMoves?: (
    reported: MoveSources["cloudAtom"],
  ) => (hostId: EnvironmentId) => Atom.Atom<BoatCloudState["moves"]>;
}

export function createMoveIndex(input: MoveSources) {
  const reportedAtom = Atom.family((hostId: EnvironmentId) =>
    Atom.make((get) => {
      const entry = get(input.catalogValueAtom).entries.get(hostId);
      const live = entry?.enabled && !entry.unsupportedReason ? get(input.cloudAtom(hostId)) : null;
      // A pending send still rules out a second move until the starter reports its outcome.
      return live ?? Option.getOrNull(get.self<BoatCloudState | null>());
    }),
  );
  const savedMovesAtom = input.cacheMoves?.(reportedAtom);

  const uncertainAtom = Atom.family((threadKey: string) =>
    Atom.make((get) =>
      [...enabledEnvironmentIds(get(input.catalogValueAtom))].some((id) =>
        get(input.cloudAtom(id))?.cancelledMoves?.some(
          (original) => scopedThreadKey(original) === threadKey,
        ),
      ),
    ),
  );

  const indexAtom = Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    const deleted = get(input.deletedAtom);
    const removed = input.removedAtom && get(input.removedAtom);
    const moves = new Map<string, ThreadMove>();
    const originals = new Map<string, BoatOriginal>();
    for (const [hostId, entry] of catalog.entries) {
      if (isThreadMachine(entry)) continue;
      const cloud = get(reportedAtom(hostId));
      const saved = savedMovesAtom && get(savedMovesAtom(hostId));
      const sends = new Map(cloud?.sends.map((send) => [send.threadId, send]));
      const delivered = ((cloud ? cloud.moves : saved) ?? []).map((move) => ({
        ...move,
        delivered: true,
      }));
      const pending = (cloud?.sends ?? []).flatMap(({ original, environmentId, threadId, state }) =>
        original && state.phase !== "sent"
          ? [{ original, environmentId, threadId, delivered: false }]
          : [],
      );
      for (const target of [...delivered, ...pending]) {
        const { original, threadId } = target;
        // An offline starter still holds the move. Keep its cancellation on the original.
        if (target.delivered) {
          if (deleted.includes(threadId)) continue;
          const key = scopedThreadKey(target);
          // Keep the link for draft recovery without following or settling a deleted destination.
          originals.set(key, original);
          if (removed?.has(key)) continue;
        }
        const move = { hostId, ...target, send: sends.get(threadId) ?? null };
        const other = moves.get(scopedThreadKey(original));
        if (!other || isNewer(move, other)) moves.set(scopedThreadKey(original), move);
      }
    }
    return { moves, originals };
  });
  const movesAtom = Atom.map(indexAtom, (index) => index.moves).pipe(Atom.withLabel("boat-moves"));
  const originalsAtom = Atom.map(indexAtom, (index) => index.originals).pipe(
    Atom.withEquality<ReadonlyMap<string, BoatOriginal>>(
      (a, b) =>
        a.size === b.size && [...a].every(([key, original]) => sameData(original, b.get(key))),
    ),
  );

  /** The last move of this original. */
  const moveAtom = Atom.family((threadKey: string) =>
    Atom.make((get) => get(movesAtom).get(threadKey) ?? null).pipe(Atom.withEquality(sameData)),
  );

  const pending = Atom.family((key: string) =>
    Atom.make((get) => isMovingToCloud(get(moveAtom(key)))),
  );
  const none = Atom.make(false);
  const pendingMoveAtom = (environmentId: EnvironmentId | null, threadId: ThreadId | null) =>
    environmentId && threadId ? pending(scopedThreadKey({ environmentId, threadId })) : none;

  /** The moves that went on after the snapshot, as far as this client looked. */
  const wentOnAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);

  return { movesAtom, originalsAtom, moveAtom, pendingMoveAtom, uncertainAtom, wentOnAtom };
}

export function createThreadMoveAtoms(
  input: MoveSources & {
    readonly connectedAtom: (hostId: EnvironmentId) => Atom.Atom<boolean>;
    /** A thread as its machine lists it. Null while this client may not settle it. */
    readonly settleableAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<Pick<
      EnvironmentThreadShell,
      "settledOverride" | "archivedAt" | "latestRun"
    > | null>;
  },
) {
  const index = createMoveIndex(input);
  const { movesAtom, moveAtom, wentOnAtom } = index;
  const openOriginalsAtom = Atom.make((get) =>
    [...get(movesAtom).values()].flatMap((move) => {
      if (!move.delivered || !get(input.connectedAtom(move.hostId))) return [];
      const thread = get(input.settleableAtom(move.original));
      return thread === null || thread.archivedAt !== null
        ? []
        : [
            {
              move,
              runId: thread.latestRun?.runId ?? null,
              settled: thread.settledOverride === "settled",
            },
          ];
    }),
  );

  /** Settles each original once its cloud thread has everything, also for moves of other clients. */
  const settleOriginals = (
    registry: AtomRegistry.AtomRegistry,
    confirm: (move: ThreadMove) => Promise<boolean>,
    settle: (
      original: BoatOriginal,
    ) => Promise<Effect.Success<ReturnType<typeof settleOriginal>> | null>,
  ) => {
    const looked = new Map<string, RunId | null>();
    return registry.subscribe(
      openOriginalsAtom,
      (originals) => {
        for (const { move, runId, settled } of originals) {
          const { handoffId } = move.original;
          if (looked.has(handoffId) && looked.get(handoffId) === runId) continue;
          looked.set(handoffId, runId);
          if (settled) continue;
          void confirm(move).then(async (confirmed) => {
            const current = registry.get(moveAtom(scopedThreadKey(move.original)));
            const outcome =
              confirmed &&
              current?.original.handoffId === handoffId &&
              registry.get(input.connectedAtom(move.hostId))
                ? await settle(move.original)
                : null;
            // Without an answer the next change of the list asks again.
            if (outcome === null) looked.delete(handoffId);
            if (outcome === "went-on")
              registry.set(wentOnAtom, new Set([...registry.get(wentOnAtom), handoffId]));
          });
        }
      },
      { immediate: true },
    );
  };

  return { ...index, settleOriginals };
}
