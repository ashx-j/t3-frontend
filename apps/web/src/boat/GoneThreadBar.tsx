import { useAtomValue } from "@effect/atom-react";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { EyeIcon, PlusIcon } from "lucide-react";

import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "../components/chat/ReadOnlyComposerBar";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { readNewThreadProjectRef } from "../lib/newThreadProject";
import { useThreadCopyNotice } from "./threadCopyNotice";
import { isOnThreadVm, lostThreadsAtom } from "./threadSends";

/** Stands where the composer would for a thread whose VM never comes back or has lost it. */
export function GoneThreadBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
}) {
  const gt = useGT();
  const notice = useThreadCopyNotice(props.threadRef);
  const isLost = useAtomValue(lostThreadsAtom, (ids) => ids.includes(props.threadRef.threadId));
  const handleNewThread = useNewThreadHandler();
  const startNewThread = async () => {
    const projectRef = readNewThreadProjectRef(props.projectRef);
    if (isOnThreadVm(projectRef.environmentId)) {
      toastManager.add({
        type: "error",
        title: gt`None of your connected machines has this project`,
      });
      return;
    }
    const draft = await handleNewThread(projectRef);
    if (draft) {
      useComposerDraftStore.getState().moveComposerContent(props.threadRef, draft.draftId);
    }
  };
  return (
    <ReadOnlyComposerBar
      actions={
        <Button size="sm" variant="outline" onClick={() => void startNewThread()}>
          <PlusIcon aria-hidden />
          <T>New thread</T>
        </Button>
      }
    >
      <ReadOnlyComposerLead>
        <EyeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-medium text-foreground">
          <T>Read-only</T>
        </span>
      </ReadOnlyComposerLead>
      <ReadOnlyComposerStatus role="status">
        {[
          isLost ? gt`The cloud machine lost this thread` : gt`Boat no longer has its machine`,
          notice?.title,
        ]
          .filter((part) => part !== undefined)
          .join(" · ")}
      </ReadOnlyComposerStatus>
    </ReadOnlyComposerBar>
  );
}
