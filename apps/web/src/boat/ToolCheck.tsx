import { useAtomValue } from "@effect/atom-react";
import { TOOL_CHECK_PROMPT } from "@t3tools/client-runtime/boat/tool-check";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";

import { SettingsRow } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";

import { cloudStateAtom } from "./cloudState";
import { putDraftInCloud } from "./pickCloud";

/** Opens a cloud draft that asks an agent what is missing on a VM. The user sends it. */
export function ToolCheckRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const openNewThread = useNewThreadHandler();
  const canUseCloud = useAtomValue(cloudStateAtom(environmentId)) !== null;
  const { openScratchProject } = useScratchProject();
  if (!canUseCloud) return null;

  const open = async () => {
    const project = await openScratchProject(environmentId);
    if (!project) return;
    const host = scopeProjectRef(environmentId, project.id);
    try {
      const opened = await openNewThread(host, { prompt: TOOL_CHECK_PROMPT });
      if (opened !== null)
        putDraftInCloud(opened.draftId, { ...project, isScratch: true }, { localWork: "none" });
    } catch {
      toastManager.add({ type: "error", title: gt`T3 Code could not open a new thread.` });
    }
  };

  const button = (
    <Button size="sm" variant="outline" onClick={() => void open()}>
      <T>Open draft</T>
    </Button>
  );
  return (
    <SettingsRow
      title={gt`Check in a cloud thread`}
      description={gt`An agent tries your skills, subagents and MCP servers there and lists what is missing.`}
      control={button}
    />
  );
}
