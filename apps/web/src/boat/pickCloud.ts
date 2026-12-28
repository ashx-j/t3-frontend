import {
  type CloudDraft,
  cloudDraftEnvironmentId,
  isOnGitHub,
  runsInCloud,
} from "@t3tools/client-runtime/boat/cloud-draft";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";

import { startableVmId } from "./draftVms";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";

/** In dev also the Replay agent, which stands in for both without a sign-in. */
export const canRunInCloud = (driver: string) =>
  runsInCloud(driver) || (import.meta.env.DEV && driver === "acpRegistry");

export const isCloudProject = (project: EnvironmentProject) =>
  project.isScratch !== true &&
  project.threadMachine !== true &&
  isOnGitHub(project.repositoryIdentity);

/** Makes a draft a cloud draft. `host` is the project on the machine that will start the VM. */
export function putDraftInCloud(
  draftId: DraftId,
  host: ScopedProjectRef,
  choice: Pick<CloudDraft, "localWork">,
) {
  const store = useComposerDraftStore.getState();
  const draft = store.getDraftSession(draftId);
  if (!draft) return;
  store.setDraftThreadContext(draftId, {
    projectRef: host,
    cloud: {
      environmentId: startableVmId(cloudDraftEnvironmentId(draft.threadId, host.projectId)),
      host,
      ...choice,
    },
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
  });
}

/** Gives the draft the default model among the agents that a VM signs in to. */
export function pickCloudModel(
  draftId: DraftId,
  { environmentId, projectId }: ScopedProjectRef,
  providers: ReadonlyArray<ServerProvider>,
) {
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  const selection =
    settings &&
    resolveProjectDefaultProviderModelSelection(
      providers.filter(({ driver }) => canRunInCloud(driver)),
      settings,
      projectId,
    );
  if (selection) {
    useComposerDraftStore
      .getState()
      .setModelSelection(draftId, selection, { explicit: true, replaceOptions: true });
  }
}

/** The check of the user's tools changes no code, so it needs nothing of their local work. */
export function putToolCheckInCloud(draftId: DraftId, host: ScopedProjectRef) {
  putDraftInCloud(draftId, host, { localWork: "none" });
  const providers = readEnvironmentProviders(host.environmentId) ?? [];
  const picked = useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider;
  const driver = providers.find(({ instanceId }) => instanceId === picked)?.driver;
  if (driver === undefined || !canRunInCloud(driver)) pickCloudModel(draftId, host, providers);
}
