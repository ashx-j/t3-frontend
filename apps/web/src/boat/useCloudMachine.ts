import { useAtomValue } from "@effect/atom-react";
import {
  cloudDraftEnvironmentId,
  isCloudSetUp,
  isOnGitHub,
  selectCloudHost,
} from "@t3tools/client-runtime/boat/cloud-draft";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";
import { cloudStateAtom } from "./cloudState";

const templatesAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    (JSON.parse(key) as ReadonlyArray<EnvironmentId>).map(
      (environmentId) => get(cloudStateAtom(environmentId))?.template ?? null,
    ),
  ),
);

/**
 * Adds Cloud to the machines a draft can run on, or that a started thread runs on. `host` is the
 * project on the machine that would start the VM, null while Cloud cannot be picked.
 */
export function useCloudMachine(input: {
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly isScratch: boolean;
  readonly draftId: DraftId | null;
  readonly draft: DraftSessionState | null;
}): {
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly host: ScopedProjectRef | null;
} {
  const { draft, draftId, environmentId, machines, project } = input;
  const gt = useGT();
  const canOffer = draft !== null && !input.isScratch && isOnGitHub(project?.repositoryIdentity);
  const templates = useAtomValue(
    templatesAtom(JSON.stringify(canOffer ? machines.map((machine) => machine.environmentId) : [])),
  );
  const isSetUp = templates.some(isCloudSetUp);
  const offered = useComposerDraftStore(
    (store) =>
      isSetUp &&
      (draftId === null || !isTriagePrompt(store.getComposerDraft(draftId)?.prompt ?? "")),
  );
  if (project === null) return { machines, host: null };
  const host =
    offered && draft !== null
      ? selectCloudHost(
          machines.flatMap((machine, index) => {
            const template = templates[index] ?? null;
            // The machine's first project of a repository is not always the one the draft is in.
            const projectId =
              machine.environmentId === project.environmentId ? project.id : machine.projectId;
            return projectId === null
              ? []
              : [
                  {
                    environmentId: machine.environmentId,
                    projectId,
                    isPrimary: machine.isPrimary,
                    template,
                  },
                ];
          }),
          draft.environmentId,
        )
      : null;
  const vmId =
    draft?.cloud?.environmentId ??
    (project.threadMachine ? environmentId : null) ??
    (host && draft ? cloudDraftEnvironmentId(draft.threadId, host.projectId) : null);
  if (vmId === null) return { machines, host };
  return {
    machines: [
      ...machines,
      {
        environmentId: vmId,
        projectId: draft?.cloud?.host.projectId ?? host?.projectId ?? project.id,
        label: gt`Cloud`,
        isPrimary: false,
        machine: "cloud",
        cloud: true,
        ...(draft?.cloud ? { picked: true } : {}),
      },
    ],
    host,
  };
}
