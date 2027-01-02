import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";

/** The machine does not have what the draft last sent, so a thread that it has is from another version. */
export function forgetHandOver(draftId: DraftId) {
  const store = useComposerDraftStore.getState();
  const cloud = store.getDraftSession(draftId)?.cloud;
  if (!cloud) return;
  const { handedOver: _handedOver, ...rest } = cloud;
  store.setDraftThreadContext(draftId, { cloud: rest });
}

/** Keeps the message in the draft while the machine still packs the local work for it. */
export async function cancelPacking(
  draftId: DraftId,
  starterId: EnvironmentId,
  vmId: EnvironmentId,
) {
  const result = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.discardSend,
    { environmentId: starterId, input: { environmentId: vmId, onlyPacking: true } },
    // Too late for one that the machine has taken. Its thread has a button of its own.
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") forgetHandOver(draftId);
}

/**
 * Call right before a draft is sent again. Returns whether the machine can still have an earlier
 * version of it, which then stays the one that the draft handed over.
 */
export function keepsEarlierHandOver(
  draftId: DraftId,
  canHave: (cloud: CloudDraft, threadId: ThreadId) => boolean,
): boolean {
  const draft = useComposerDraftStore.getState().getDraftSession(draftId);
  if (!draft?.cloud?.handedOver) return false;
  if (canHave(draft.cloud, draft.threadId)) return true;
  forgetHandOver(draftId);
  return false;
}
