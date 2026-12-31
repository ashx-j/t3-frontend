import {
  type CloudDraft,
  type LocalWorkChoice,
  withLocalWork,
} from "@t3tools/client-runtime/boat/cloud-draft";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";

/** What the user chose for a draft, for when it comes back from another machine. */
const ownChoices = new Map<DraftId, CloudDraft>();

/** The choice from before the draft left Cloud, if it is for the same project. */
export function ownLocalWork(
  draftId: DraftId,
  { environmentId, projectId }: ScopedProjectRef,
): Pick<CloudDraft, "localWork"> {
  const { source: host, localWork } = ownChoices.get(draftId) ?? {};
  return localWork && host?.environmentId === environmentId && host.projectId === projectId
    ? { localWork }
    : {};
}

export function leaveCloud(draftId: DraftId, cloud: CloudDraft) {
  ownChoices.set(draftId, cloud);
  useComposerDraftStore.getState().setDraftThreadContext(draftId, { cloud: null });
}

/** An empty draft becomes the project's next new thread, which must not take over the choice. */
export function forgetLocalWorkChoice(draftId: DraftId) {
  ownChoices.delete(draftId);
  const store = useComposerDraftStore.getState();
  const cloud = store.getDraftSession(draftId)?.cloud;
  if (!cloud?.localWork) return;
  const { localWork: _localWork, ...rest } = cloud;
  store.setDraftThreadContext(draftId, { cloud: rest });
}

/** Without local work, the draft has to name the branch of GitHub's that it starts from. */
export function chooseLocalWork(
  draftId: DraftId,
  choice: LocalWorkChoice,
  githubBranch: string | null,
) {
  const store = useComposerDraftStore.getState();
  const draft = store.getDraftSession(draftId);
  if (!draft?.cloud) return;
  const cloud = withLocalWork(draft.cloud, choice);
  ownChoices.set(draftId, cloud);
  store.setDraftThreadContext(draftId, {
    cloud,
    ...(choice === "none"
      ? { branch: draft.branch ?? githubBranch, worktreePath: null, envMode: "worktree" }
      : {}),
  });
}
