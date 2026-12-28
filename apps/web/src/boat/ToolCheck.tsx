import { useAtomValue } from "@effect/atom-react";
import { TOOL_CHECK_PROMPT } from "@t3tools/client-runtime/boat/tool-check";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";

import { SettingsRow } from "../components/settings/settingsLayout";
import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { readThreadShells, useProjects } from "../state/entities";
import { cloudStateAtom } from "./cloudState";
import { isCloudProject, putToolCheckInCloud } from "./pickCloud";

/** Opens a cloud draft that asks an agent what is missing on a VM. The user sends it. */
export function ToolCheckRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const openNewThread = useNewThreadHandler();
  const canUseCloud = useAtomValue(cloudStateAtom(environmentId)) !== null;
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId &&
      project.archivedAt == null &&
      isCloudProject(project),
  );
  if (!canUseCloud) return null;

  const open = async () => {
    const [project] = sortScopedProjectsForSidebar(projects, readThreadShells(), "updated_at");
    if (project === undefined) return;
    const host = scopeProjectRef(environmentId, project.id);
    try {
      const opened = await openNewThread(host, { prompt: TOOL_CHECK_PROMPT });
      if (opened !== null) putToolCheckInCloud(opened.draftId, host);
    } catch {
      toastManager.add({ type: "error", title: gt`T3 Code could not open a new thread.` });
    }
  };
  const hasProject = projects.length > 0;
  const button = (
    <Button size="sm" variant="outline" disabled={!hasProject} onClick={() => void open()}>
      <T>Open draft</T>
    </Button>
  );
  return (
    <SettingsRow
      title={gt`Check in a cloud thread`}
      description={gt`An agent tries your skills, subagents and MCP servers there and lists what is missing.`}
      control={
        hasProject ? (
          button
        ) : (
          <SharedTooltipTrigger
            render={<span className="inline-flex">{button}</span>}
            label={gt`Add a project from GitHub first.`}
          />
        )
      }
    />
  );
}
