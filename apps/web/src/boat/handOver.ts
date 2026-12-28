import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";

/** The machine does not have what the draft last sent, so a thread that it has is from another version. */
export function forgetHandOver(draftId: DraftId) {
  const store = useComposerDraftStore.getState();
  const cloud = store.getDraftSession(draftId)?.cloud;
  if (!cloud) return;
  const { handedOver: _handedOver, ...rest } = cloud;
  store.setDraftThreadContext(draftId, { cloud: rest });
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
