import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";

import type { ComposerThreadDraftState, DraftSessionState } from "../composerDraftStore";

const contentParts = (draft: ComposerThreadDraftState) => [
  draft.prompt,
  ...[
    ...draft.images,
    ...draft.files,
    ...draft.terminalContexts,
    ...draft.previewAnnotations,
    ...draft.reviewComments,
  ].map(({ id }) => id),
  ...[
    ...draft.threadContexts,
    ...draft.environmentContexts,
    ...(draft.replyTo ? [draft.replyTo] : []),
  ].map(({ contextId }) => contextId),
];

/** Whether a Cloud draft still holds only what it sent, as after a reload during the send. */
export function holdsOnlySentContent(
  draft: ComposerThreadDraftState | undefined,
  cloud: CloudDraft | undefined,
): boolean {
  if (!draft || !cloud?.handedOver) return false;
  const sent = new Set(cloud.handedOver);
  return contentParts(draft).every((part) => sent.has(part));
}

/** Notes in a Cloud draft what it sends. */
export function withHandOver(
  drafts: Record<string, DraftSessionState>,
  key: string,
  content: ComposerThreadDraftState,
) {
  const draft = drafts[key];
  if (!draft?.cloud) return drafts;
  // The first version stays. If the machine has that one, it refuses this one.
  const cloud = { handedOver: contentParts(content), ...draft.cloud };
  return { ...drafts, [key]: { ...draft, cloud } };
}
