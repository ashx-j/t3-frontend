import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg, type M } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { useThreadActions } from "../hooks/useThreadActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { cancelMove, isCancellingAtom } from "./cloudMoveActions";
import { isTakingBackAtom, takeBack } from "./takeBack";
import { settlementHost, isOnThreadVm, isThreadGone, readUnsentSend } from "./threadSends";

export { canContinueElsewhere, offersCloud } from "./cloudMoveActions";
export { deletesVm } from "./deleteCloudThread";

type CloudMenuId = "settle" | "unsettle" | "take-back" | "mark-unread" | "delete";

type Actions = Pick<
  ReturnType<typeof useThreadActions>,
  "confirmAndDeleteThread" | "markThreadUnread" | "settleThread" | "unsettleThread"
>;

const deleteItem = (m: M): ContextMenuItem<CloudMenuId> => ({
  id: "delete",
  label: m(msg({ context: "verb, delete the thread" })`Delete`),
  destructive: true,
  icon: "trash",
});

async function deleteThread(threadRef: ScopedThreadRef, m: M, actions: Actions) {
  const result = await actions.confirmAndDeleteThread(threadRef);
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Failed to delete thread")),
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    }),
  );
}

/**
 * What a thread offers whose first message is not on its VM yet, or whose VM is gone or has lost it. Null for any
 * other thread.
 */
export function readCloudThreadMenu(
  threadRef: ScopedThreadRef,
  m: M,
  actions: Actions,
): {
  readonly items: ReadonlyArray<ContextMenuItem<CloudMenuId>>;
  readonly run: (action: string) => Promise<void>;
} | null {
  const { environmentId, threadId } = threadRef;
  const entry = readUnsentSend(environmentId);
  if (entry?.send.threadId === threadId) {
    const isMove = entry.send.original !== undefined;
    const isTakingBack =
      appAtomRegistry.get(isTakingBackAtom(environmentId)) ||
      appAtomRegistry.get(isCancellingAtom(environmentId));
    return {
      items: [
        {
          id: "take-back",
          label: isMove ? m(msg("Cancel move")) : m(msg("Edit message")),
          icon: "undo-2",
          disabled: isTakingBack,
        },
        ...(isOnThreadVm(environmentId) ? [{ ...deleteItem(m), disabled: isTakingBack }] : []),
      ],
      run: async (action) => {
        if (action === "delete") return deleteThread(threadRef, m, actions);
        await (isMove ? cancelMove(entry) : takeBack(entry));
      },
    };
  }
  if (!isThreadGone(threadRef)) return null;
  const thread = readThreadShell(threadRef);
  // Where the VM's own record of the last visit counts, nobody can change it anymore.
  const canMarkUnread =
    thread !== null && thread.lastVisitedAt === undefined && thread.latestRun?.completedAt != null;
  return {
    items: [
      ...(settlementHost(threadRef)
        ? [
            thread?.settledOverride === "settled"
              ? { id: "unsettle" as const, label: m(msg("Un-settle thread")), icon: "undo-2" }
              : { id: "settle" as const, label: m(msg("Settle thread")), icon: "circle-check" },
          ]
        : []),
      ...(canMarkUnread
        ? [{ id: "mark-unread" as const, label: m(msg("Mark unread")), icon: "mail-open" }]
        : []),
      deleteItem(m),
    ],
    run: async (action) => {
      if (action === "settle" || action === "unsettle") {
        const result = await (action === "settle"
          ? actions.settleThread(threadRef)
          : actions.unsettleThread(threadRef));
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title:
                action === "settle"
                  ? m(msg("Failed to settle thread"))
                  : m(msg("Failed to un-settle thread")),
            }),
          );
        }
        return;
      }
      if (action === "mark-unread") return actions.markThreadUnread(threadRef);
      await deleteThread(threadRef, m, actions);
    },
  };
}
