import { useAtomValue } from "@effect/atom-react";
import {
  cloudDraftEnvironmentId,
  describeCloudProject,
  selectCloudHost,
} from "@t3tools/client-runtime/boat/cloud-draft";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import type { DraftSessionState } from "../composerDraftStore";

import { useEnvironmentLabel } from "../state/environments";
import { cloudStateAtom } from "./cloudState";
import { cloudHostsAtom } from "./pickCloud";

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
  const cloud = draft?.promotedTo ? undefined : draft?.cloud;
  const vmPhase = useAtomValue(cloudStateAtom(cloud?.starterId ?? environmentId), (state) =>
    cloud
      ? state?.threadVms.find((vm) => vm.environmentId === cloud.environmentId)?.state.phase
      : undefined,
  );
  const isStarting = vmPhase === "starting" || vmPhase === "booting" || vmPhase === "cloning";
  const source = useEnvironmentLabel(cloud?.source.environmentId ?? null);
  const startOnPick = useAtomValue(cloudHostsAtom, (hostsFor) => {
    if (!project || !draft || draft.cloud) return null;
    const source = { environmentId: project.environmentId, projectId: project.id };
    const host = selectCloudHost(hostsFor(source), source.environmentId, {
      source,
      starterId: null,
      environmentId: cloudDraftEnvironmentId(draft.threadId, project.id),
      project: describeCloudProject(project),
    });
    return host?.vmStartup === "select" ? host.environmentId : null;
  });
  if (!project || (!draft && !project.threadMachine)) return machines;
  const cloudId = draft
    ? (draft.cloud?.environmentId ?? cloudDraftEnvironmentId(draft.threadId, project.id))
    : environmentId;
  return [
    ...machines.filter((machine) => machine.environmentId !== cloudId),
    {
      environmentId: cloudId,
      projectId: project.id,
      label: startOnPick
        ? gt`Cloud · Starts a VM`
        : isStarting
          ? gt`Cloud · Starting`
          : vmPhase === "ready"
            ? gt`Cloud · Ready`
            : gt`Cloud`,
      ...(isStarting && { busy: true }),
      ...(source &&
        cloud?.project?.source !== "empty" && {
          hint: gt`Ignored files and changes to .env files stay on ${{ machine: source }}.`,
        }),
      isPrimary: false,
      machine: "cloud",
      cloud: true,
      ...(startOnPick && { startOnPick }),
      ...(draft?.cloud ? { picked: true } : {}),
    },
  ];
}
