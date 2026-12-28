import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import { parseThreadKey, threadKey } from "../state/entities.ts";
import type { LinkedThreadViewTarget } from "../state/peerLinks.ts";
import type { AtomCommand } from "../state/runtime.ts";
import type { LoadEarlierThreadHistoryInput } from "../state/threadCommands.ts";
import type { ThreadHistoryLoadEarlierResult } from "../state/threadHistoryController.ts";
import { EMPTY_THREAD_HISTORY_META, oldestHistorySeam } from "../state/threadHistoryMerge.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  ThreadSyncError,
} from "../state/threadState.ts";
import type { CloudThreadCopy, OpenThreadCopy } from "./threadCopies.ts";

const historyError = ({ missing }: CloudThreadCopy["copy"]) =>
  missing.includes("earlier-turns")
    ? msg("The saved copy has no earlier turns.")
    : msg("Could not load earlier activity.");

interface Read extends OpenThreadCopy {
  readonly target: LinkedThreadViewTarget;
  readonly view: LinkedThreadView | null;
  readonly historyError: string;
}

const holds = (projection: OrchestrationV2ThreadProjection | null, entryId: string) =>
  projection?.visibleTurnItems.some(
    ({ item }) => item.id === entryId || ("messageId" in item && item.messageId === entryId),
  ) === true;

/** Whether this client saved only a part of the thread, and the rest is somewhere else. */
const isPartial = ({ data, history }: EnvironmentThreadState) =>
  history.hasMoreHistory ||
  (history.gaps ?? []).length > 0 ||
  Option.exists(data, ({ visibleTurnItems }) =>
    visibleTurnItems.some(({ item }) => item.deferredWork !== undefined),
  );

/**
 * The open threads of VMs that sleep or are gone. Without a connection a thread shows the newer of
 * what this client saved of it and the copy on the user's machine, and nothing wakes for that.
 */
export function createCopiedThreadAtoms<E, E2, E3>(input: {
  readonly copyAtom: (environmentId: EnvironmentId) => Atom.Atom<CloudThreadCopy | null>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E2>>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
  readonly peerLinks: {
    readonly threadView: (
      target: LinkedThreadViewTarget,
    ) => Atom.Atom<AsyncResult.AsyncResult<LinkedThreadView, E3>>;
    readonly lastThreadView: (target: LinkedThreadViewTarget) => Atom.Atom<LinkedThreadView | null>;
  };
}) {
  const ownState = (get: Atom.AtomContext, { environmentId, threadId }: ScopedThreadRef) =>
    AsyncResult.getOrElse(
      get(input.stateAtom(environmentId, threadId)),
      () => EMPTY_ENVIRONMENT_THREAD_STATE,
    );

  const readAtom = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const { environmentId, threadId } = ref;
    return Atom.make((get): Read | null => {
      const entry = get(input.copyAtom(environmentId));
      if (entry?.copy.threadId !== threadId) return null;
      const own = ownState(get, ref);
      if (own.status === "live" || own.status === "deleted") return null;
      const { phase, sleep } = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const target = { environmentId: entry.hostId, input: { environmentId, threadId } };
      // A page that opens on a VM that runs is about to get the thread from there.
      const isAway =
        phase !== "connected" &&
        sleep !== undefined &&
        (sleep.power !== "unknown" || sleep.problem !== null || Option.isNone(own.data));
      const live = isAway ? get(input.peerLinks.threadView(target)) : null;
      const view =
        (live && Option.getOrNull(AsyncResult.value(live))) ??
        get(input.peerLinks.lastThreadView(target));
      const isRead = view !== null && view.thread.projection !== null;
      return {
        target,
        view: isRead ? view : null,
        historyError: historyError(entry.copy),
        threadId,
        isShown:
          isRead &&
          (Option.isNone(own.data) ||
            view.thread.sequence > own.sequence ||
            (view.thread.sequence === own.sequence && isPartial(own))),
        isOutdated: isRead && Option.isSome(own.data) && view.thread.sequence < own.sequence,
        copyId: view?.snapshot?.copyId ?? null,
        error:
          live !== null && AsyncResult.isFailure(live)
            ? Cause.squash(live.cause)
            : (view?.error ?? null),
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`boat-copied-thread:${key}`));
  });

  const stateFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): AsyncResult.AsyncResult<EnvironmentThreadState, E> => {
      const result = get(input.stateAtom(ref.environmentId, ref.threadId));
      const read = get(readAtom(key));
      if (read === null) return result;
      const own = ownState(get, ref);
      if (!read.isShown || read.view === null) {
        if (Option.isSome(own.data)) return result;
        return AsyncResult.success({
          ...own,
          status: read.error === null ? "synchronizing" : "empty",
          error:
            read.error === null
              ? Option.none()
              : Option.some(new ThreadSyncError({ cause: read.error })),
        });
      }
      const { history, thread } = read.view;
      const seam =
        thread.historyCursor === null
          ? undefined
          : oldestHistorySeam(thread.projection?.visibleTurnItems ?? []);
      return AsyncResult.success({
        data: Option.fromNullishOr(thread.projection),
        status: own.status === "synchronizing" ? own.status : "cached",
        error: Option.none(),
        history: {
          ...EMPTY_THREAD_HISTORY_META,
          historyCursor: thread.historyCursor,
          ...(seam === undefined ? {} : { topSeam: seam }),
          hasMoreHistory: thread.historyCursor !== null,
          loading: history.loading,
          error: history.failed ? read.historyError : null,
          latestLocalTurnOrdinal: thread.partial?.latestLocalTurnOrdinal ?? null,
        },
        sequence: thread.sequence,
      });
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`boat-copied-thread-state:${key}`));
  });

  /** Loads a copy's earlier turns through the user's machine, and those of any other thread as before. */
  const loadsEarlierHistory = <W extends { readonly environmentId: EnvironmentId }, E4>(
    command: AtomCommand<
      W & { readonly input: LoadEarlierThreadHistoryInput },
      ThreadHistoryLoadEarlierResult,
      E4
    >,
  ): typeof command => ({
    label: command.label,
    run: Effect.fn("loadEarlierHistoryOfCopy")(function* (registry, value) {
      const { throughEntryId, throughStart, threadId } = value.input;
      const read = registry.get(
        readAtom(threadKey({ environmentId: value.environmentId, threadId })),
      );
      if (!read?.isShown) return yield* command.run(registry, value);
      const viewAtom = input.peerLinks.lastThreadView(read.target);
      const loadPage = Effect.suspend(() => {
        const before = registry.get(viewAtom);
        if (!before?.thread.historyCursor) return Effect.succeed(null);
        before.loadEarlier();
        return AtomRegistry.toStream(registry, viewAtom).pipe(
          Stream.filter(
            (view) =>
              view !== null &&
              !view.history.loading &&
              (view.history !== before.history ||
                view.thread.historyCursor !== before.thread.historyCursor),
          ),
          Stream.runHead,
          Effect.map(Option.getOrNull),
        );
      });
      let isLoaded = false;
      for (;;) {
        const view = yield* loadPage;
        if (view === null) return { _tag: isLoaded ? "loaded" : "noop" };
        if (view.history.failed) return { _tag: "error", message: read.historyError };
        isLoaded = true;
        const goesOn =
          throughStart === true ||
          (throughEntryId !== undefined && !holds(view.thread.projection, throughEntryId));
        if (!goesOn) return { _tag: "loaded" };
      }
    }),
  });

  return {
    stateAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      stateFamily(threadKey({ environmentId, threadId })),
    /** The copy behind the open thread. Null while the VM itself answers, or without a copy. */
    openCopyAtom: (ref: ScopedThreadRef): Atom.Atom<OpenThreadCopy | null> =>
      readAtom(threadKey(ref)),
    loadsEarlierHistory,
  };
}
