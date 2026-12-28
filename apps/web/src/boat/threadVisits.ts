import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells, sentThreads, threadEnvironment } from "../state/threads";
import { useUiStateStore } from "../uiStateStore";
import { isOnThreadVm } from "./threadSends";

const localVisit = (threadKey: string) =>
  useUiStateStore.getState().threadLastVisitedAtById[threadKey];

/** Mark unread puts the visit 1 ms before the end of the last run. */
const isMarkedUnread = (visitedAt: string, endedAt: string | null) =>
  endedAt !== null && Date.parse(visitedAt) === Date.parse(endedAt) - 1;

/** Keeps what a connected VM says of the last visit, for when the VM is away. */
export function takeVmVisit(threadKey: string, visitedAt: string, endedAt: string | null) {
  const { markThreadUnread, markThreadVisited } = useUiStateStore.getState();
  // A visit only moves forward, so it would lose that the user marked the thread unread.
  if (isMarkedUnread(visitedAt, endedAt)) markThreadUnread(threadKey, endedAt);
  else markThreadVisited(threadKey, visitedAt);
}

/**
 * Lets this client say what the user has read while a VM is away. It starts from what the VM knew,
 * and tells the VM once that is back.
 */
export function startThreadVmVisits(): () => void {
  const stopTaking = appAtomRegistry.subscribe(
    sentThreads.visitsAtom,
    (visits) => {
      for (const { endedAt, visitedAt, ...ref } of visits) {
        const threadKey = scopedThreadKey(ref);
        const local = localVisit(threadKey);
        if (local !== undefined && isMarkedUnread(local, endedAt)) continue;
        useUiStateStore.getState().markThreadVisited(threadKey, visitedAt);
      }
    },
    { immediate: true },
  );
  const away = new Set<string>();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const stopGiving = appAtomRegistry.subscribe(
    environmentThreadShells.threadShellsAtom,
    (threads) => {
      const prior = previous;
      previous = threads;
      for (const [index, thread] of threads.entries()) {
        const { environmentId, id, lastVisitedAt } = thread;
        if (thread === prior[index] || !isOnThreadVm(environmentId)) continue;
        const threadKey = scopedThreadKey({ environmentId, threadId: id });
        if (lastVisitedAt === undefined) away.add(threadKey);
        else if (away.delete(threadKey)) {
          const local = localVisit(threadKey);
          const known = lastVisitedAt === null ? 0 : Date.parse(lastVisitedAt);
          if (!local || Date.parse(local) === known) continue;
          if (isMarkedUnread(local, thread.latestRun?.completedAt ?? null)) {
            void runAtomCommand(
              appAtomRegistry,
              threadEnvironment.markUnread,
              { environmentId, input: { threadId: id } },
              { reportFailure: false },
            );
          } else if (Date.parse(local) > known) {
            void runAtomCommand(
              appAtomRegistry,
              threadEnvironment.visit,
              { environmentId, input: { threadId: id, visitedAt: local } },
              { reportFailure: false },
            );
          }
        } else if (lastVisitedAt !== null) {
          takeVmVisit(threadKey, lastVisitedAt, thread.latestRun?.completedAt ?? null);
        }
      }
    },
    { immediate: true },
  );
  return () => {
    stopTaking();
    stopGiving();
  };
}
