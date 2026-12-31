import { cloudDraftEnvironmentId } from "@t3tools/client-runtime/boat/cloud-draft";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import type { DraftSessionState } from "../composerDraftStore";

export function useCloudMachine({
  draft,
  environmentId,
  machines,
  project,
}: {
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly draft: DraftSessionState | null;
}): ReadonlyArray<EnvironmentOption> {
  const gt = useGT();
  if (!project || (!draft && !project.threadMachine)) return machines;
  const cloudId = draft
    ? (draft.cloud?.environmentId ?? cloudDraftEnvironmentId(draft.threadId, project.id))
    : environmentId;
  return [
    ...machines.filter((machine) => machine.environmentId !== cloudId),
    {
      environmentId: cloudId,
      projectId: project.id,
      label: gt`Cloud`,
      isPrimary: false,
      machine: "cloud",
      cloud: true,
      ...(draft?.cloud ? { picked: true } : {}),
    },
  ];
}
