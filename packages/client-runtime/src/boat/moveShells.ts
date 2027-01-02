import { AuthOrchestrationReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { threadCanStartHandoff } from "../state/peerLinks.ts";
import { persistQuery } from "../state/queryPersistence.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";
import { sameData } from "../state/sameData.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import { CLOUD_MACHINE_LABEL, threadMachineGone } from "./threadMachines.ts";
import { createMoveIndex, lastTurnPosition, readTurns, type ThreadMove } from "./threadMove.ts";

type Snapshot = (id: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
type Cloud = (id: EnvironmentId) => Atom.Atom<BoatCloudState | null>;
const links = persistQuery(BoatCloudState.fields.moves.schema);
const MOVES_KEY = "boat:delivered-moves";

export function cacheMoves<R, E>(runtime: Atom.AtomRuntime<R, E>) {
  return (cloudAtom: Cloud) =>
    Atom.family((id: EnvironmentId) => {
      const live = Atom.make((get) => {
        const cloud = get(cloudAtom(id));
        return cloud === null ? null : (cloud.moves ?? []);
      }).pipe(Atom.withEquality(sameData));
      const saved = runtime.atom((get) => {
        const moves = get(live);
        return moves === null
          ? links.load(id, MOVES_KEY).pipe(Effect.map(Option.getOrUndefined))
          : links.save(id, MOVES_KEY, moves).pipe(Effect.as(moves));
      });
      return Atom.make((get) => AsyncResult.getOrElse(get(saved), () => undefined));
    });
}

interface MoveShells {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: Snapshot;
  readonly hiddenThreadTagsAtom: (id: EnvironmentId) => Atom.Atom<readonly string[] | null>;
  readonly goneAtom?: (key: string) => Atom.Atom<boolean>;
  readonly moves: ReturnType<typeof createMoveIndex>;
}

// A settled shell has no turn ordinal. Another device may have continued and settled it again.
export function createMoveSnapshots<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: MoveShells,
) {
  const position = createEnvironmentQueryAtomFamily(runtime, {
    label: "boat:move-position",
    staleTimeMs: Number.POSITIVE_INFINITY,
    persistence: persistQuery(Schema.Number),
    execute: ({ threadId }: { threadId: ThreadId; runId: RunId | null }) =>
      readTurns(threadId).pipe(
        Effect.map(({ turns }) => lastTurnPosition(turns)),
        Effect.retry({ times: 1 }),
        Effect.timeout("15 seconds"),
      ),
  });
  // A query can wait for a connection without ever starting the RPC.
  const deadline = Atom.family((_id: string) => Atom.make(Effect.sleep("15 seconds")));
  return projectMoves(input, (get, move, thread) => {
    const result = get(
      position({
        environmentId: move.original.environmentId,
        input: { threadId: thread.id, runId: thread.latestRunId },
      }),
    );
    if (
      AsyncResult.isInitial(result) &&
      AsyncResult.isInitial(get(deadline(move.original.handoffId)))
    ) {
      return "pending";
    }
    return AsyncResult.getOrElse(result, () => "unavailable" as const);
  });
}

export function projectMoves(
  input: MoveShells,
  position: (
    get: Atom.AtomContext,
    move: ThreadMove,
    source: OrchestrationV2ThreadShell,
  ) => number | "pending" | "unavailable",
) {
  const byEnvironment = Atom.family((id: EnvironmentId) =>
    Atom.make((get) =>
      [...get(input.moves.movesAtom).values()].filter((move) =>
        move.delivered ? move.original.environmentId === id : move.environmentId === id,
      ),
    ).pipe(Atom.withEquality(sameData)),
  );
  const listed = Atom.family((key: string) =>
    Atom.make((get) => {
      const ref = parseScopedThreadKey(key);
      if (!ref) return false;
      const entry = get(input.catalogValueAtom).entries.get(ref.environmentId);
      if (
        !entry?.enabled ||
        entry.unsupportedReason !== undefined ||
        (input.goneAtom && get(input.goneAtom(key)))
      )
        return false;
      const row = get(input.snapshotAtom(ref.environmentId))?.threads.find(
        (thread) => thread.id === ref.threadId,
      );
      return (
        row !== undefined &&
        row.archivedAt === null &&
        row.deletedAt === null &&
        !get(input.hiddenThreadTagsAtom(ref.environmentId))?.some((tag) => row.tags?.includes(tag))
      );
    }),
  );
  const handoff = (
    get: Atom.AtomContext,
    move: ThreadMove,
    source: OrchestrationV2ThreadShell,
  ): OrchestrationV2ThreadShell["handoff"] => {
    if (
      !threadCanStartHandoff(source.handoff) ||
      source.archivedAt ||
      source.handoffBlocked ||
      source.activeRunId
    )
      return;
    const {
      environmentId,
      threadId,
      original: { handoffId, lastPosition },
    } = move;
    const target = { environmentId, handoffId, label: CLOUD_MACHINE_LABEL };
    if (get(input.moves.wentOnAtom).has(handoffId) || !get(listed(scopedThreadKey(move)))) return;
    const current = position(get, move, source);
    if (current === "pending") {
      // Only carry forward a move seen on this exact run. A cold read cannot assume it stayed put.
      const previous = Option.getOrNull(
        get.self<OrchestrationV2ShellSnapshot | null>(),
      )?.threads.find((row) => row.id === source.id);
      if (
        previous?.latestRunId !== source.latestRunId ||
        previous.handoff?.handoffId !== handoffId ||
        previous.handoff.state !== "departed"
      )
        return;
    } else if (current !== lastPosition) return;
    return { ...target, state: "departed", threadId };
  };
  return Atom.family((id: EnvironmentId) => {
    const copies = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
    return Atom.make((get) => {
      const snapshot = get(input.snapshotAtom(id));
      if (!snapshot) return null;
      const moves = get(byEnvironment(id));
      if (moves.length === 0) return snapshot;
      // The original owns progress and retry until delivery, even if the VM already lists the import.
      const incoming = moves.find((move) => move.environmentId === id);
      if (incoming) {
        if (!get(listed(scopedThreadKey(incoming.original)))) return snapshot;
        return {
          ...snapshot,
          threads: snapshot.threads.filter((row) => row.id !== incoming.threadId),
        };
      }
      const byThread = new Map(moves.map((move) => [move.original.threadId, move]));
      let threads: OrchestrationV2ThreadShell[] | undefined;
      for (const [index, source] of snapshot.threads.entries()) {
        const move = byThread.get(source.id);
        if (!move) continue;
        const next = handoff(get, move, source);
        if (!next) continue;
        let copy = copies.get(source);
        if (!copy || !sameData(copy.handoff, next)) {
          copy = { ...source, handoff: next };
          copies.set(source, copy);
        }
        threads ??= snapshot.threads.slice();
        threads[index] = copy;
      }
      return threads ? { ...snapshot, threads } : snapshot;
    });
  });
}

// A client that cannot pair a VM still needs to see a move already in progress.
export function createMoveCloudAtom<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>,
  subscribe = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:boat:cloud",
    tag: BOAT_WS_METHODS.subscribe,
    idleTtlMs: 0,
  }),
) {
  const { sessionStateAtom } = createEnvironmentSessionAtoms(runtime);
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(configValueAtom(environmentId))?.environment.capabilities.boatThreadMoves)
        return null;
      const session = get(sessionStateAtom(environmentId));
      if (
        !AsyncResult.isSuccess(session) ||
        !sessionGrantsScope(session.value, AuthOrchestrationReadScope)
      )
        return null;
      return AsyncResult.getOrElse(get(subscribe({ environmentId, input: {} })), () => null);
    }),
  );
}

export function createMobileMoveSnapshots<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: Pick<MoveShells, "catalogValueAtom" | "snapshotAtom" | "hiddenThreadTagsAtom"> & {
    readonly connectionStateAtom: (
      id: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
    readonly configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  },
) {
  const moves = createMoveIndex({
    catalogValueAtom: input.catalogValueAtom,
    cloudAtom: createMoveCloudAtom(runtime, input.configValueAtom),
    deletedAtom: Atom.make([]),
    cacheMoves: cacheMoves(runtime),
  });
  const goneAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const ref = parseScopedThreadKey(key);
      return (
        ref !== null &&
        threadMachineGone(
          AsyncResult.getOrElse(
            get(input.connectionStateAtom(ref.environmentId)),
            () => AVAILABLE_CONNECTION_STATE,
          ),
        )
      );
    }),
  );
  return {
    snapshotAtom: createMoveSnapshots(runtime, { ...input, moves, goneAtom }),
    groupOriginsAtom: moves.originalsAtom,
    pendingMoveAtom: moves.pendingMoveAtom,
  };
}
