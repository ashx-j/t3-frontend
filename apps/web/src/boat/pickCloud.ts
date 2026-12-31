import {
  type CloudDraft,
  cloudDraftEnvironmentId,
  cloudSetupStep,
  cloudVmRequest,
  describeCloudProject,
  runsInCloud,
  selectCloudHost,
} from "@t3tools/client-runtime/boat/cloud-draft";
import { isToolCheck } from "@t3tools/client-runtime/boat/tool-check";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { startableVmId } from "./draftVms";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { toastManager } from "../components/ui/toast";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { readEnvironment } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession, sessionHasScope } from "../state/session";
import { cloudStateAtom } from "./cloudState";

export const canRunInCloud = (driver: string) =>
  runsInCloud(driver) || (import.meta.env.DEV && driver === "acpRegistry");

export const cloudHostsAtom = Atom.make((get) => {
  const primary = get(primaryEnvironmentIdAtom);
  const providers = get(environmentPresentations.providersByEnvironmentAtom);
  const machines = [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, machine]) => {
      const config = machine.serverConfig;
      if (
        machine.connection.phase !== "connected" ||
        isThreadMachine(machine.entry) ||
        !config?.environment.capabilities.boat
      )
        return [];
      const canSetUp = get(boatEnvironment.setUpTemplate.permissionAtom(environmentId));
      const canSend =
        get(boatEnvironment.sendThread.permissionAtom(environmentId)) &&
        get(boatEnvironment.startThreadVm.permissionAtom(environmentId)) &&
        get(boatEnvironment.pairThreadVm.permissionAtom(environmentId));
      const template = get(cloudStateAtom(environmentId))?.template ?? null;
      return [
        {
          environmentId,
          isPrimary: environmentId === primary,
          supportsTransfers: config.environment.capabilities.boatMachineTransfers === true,
          supportsProjects: config.environment.capabilities.boatThreadProjects === true,
          supportsFileProjects: config.environment.capabilities.boatFileProjects === true,
          supportsFolderMoves: config.environment.capabilities.boatFolderMoves === true,
          supportsMoves: config.environment.capabilities.boatThreadMoves === true,
          settings: config.settings,
          canSend,
          loadFailed:
            canSend &&
            template === null &&
            AsyncResult.isFailure(get(boatEnvironment.cloud({ environmentId, input: {} }))),
          canSetUp,
          canSaveKey:
            canSetUp &&
            sessionHasScope(
              get(environmentSession.sessionStateAtom(environmentId)),
              AuthProvidersManageScope,
            ) &&
            !isManagedSettingPath(config.managedPolicy, "boat.apiKey"),
          template,
        },
      ];
    },
  );
  return (source: ScopedProjectRef) =>
    machines.map(({ settings, ...host }) => {
      const projectId = source.environmentId === host.environmentId ? source.projectId : null;
      const agents = providerInstanceEntriesFor(
        providers.get(host.environmentId) ?? [],
        settings,
        projectId,
      )
        .filter(
          (entry) =>
            entry.enabled &&
            entry.isAvailable &&
            entry.status !== "error" &&
            canRunInCloud(entry.driverKind),
        )
        .map((entry) => entry.snapshot);
      const model = resolveProjectDefaultProviderModelSelection(agents, settings, projectId);
      return { ...host, agents, model, hasAgent: model !== null };
    });
});

export function pickCloudModel(draftId: DraftId, cloud: CloudDraft) {
  const host = appAtomRegistry
    .get(cloudHostsAtom)(cloud.source)
    .find((h) => h.environmentId === cloud.starterId);
  if (!host) return false;
  const saved = useComposerDraftStore.getState().getComposerDraft(draftId);
  const picked = saved?.activeProvider;
  const previous = picked ? saved.modelSelectionByProvider[picked] : null;
  const provider = host.agents.find((candidate) => candidate.instanceId === picked);
  const selection =
    previous && provider?.models.some((model) => model.slug === previous.model)
      ? previous
      : host.model;
  if (!selection) return false;
  useComposerDraftStore
    .getState()
    .setModelSelection(draftId, selection, { explicit: true, replaceOptions: true });
  return true;
}

export function cloudProjectWithSettings(project: EnvironmentProject) {
  const settings = readEnvironment(project.environmentId)?.serverConfig?.settings;
  return describeCloudProject(
    settings ? { ...project, scripts: resolveProjectScripts(settings, project) } : project,
  );
}

export function putDraftInCloud(
  draftId: DraftId,
  project: EnvironmentProject,
  choice: Pick<CloudDraft, "localWork">,
) {
  const store = useComposerDraftStore.getState();
  const draft = store.getDraftSession(draftId);
  if (!draft || draft.environmentId !== project.environmentId || draft.projectId !== project.id)
    return;
  const source = { environmentId: project.environmentId, projectId: project.id };
  const placement = {
    environmentId: startableVmId(cloudDraftEnvironmentId(draft.threadId, source.projectId)),
    source,
    project: cloudProjectWithSettings(project),
  };
  const host = selectCloudHost(appAtomRegistry.get(cloudHostsAtom)(source), source.environmentId, {
    ...placement,
    starterId: null,
  });
  const cloud: CloudDraft = {
    ...placement,
    starterId: host?.environmentId ?? null,
    ...(cloudSetupStep(host, placement) !== "ready" && { waitingForSetup: true }),
    ...choice,
  };
  store.setDraftThreadContext(draftId, {
    cloud,
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
  });
  pickCloudModel(draftId, cloud);
}

export function startVm(draftId: DraftId, cloud: CloudDraft) {
  const { environmentId, starterId, waitingForSetup, ...rest } = cloud;
  if (!starterId || cloud.isStarted || cloud.handedOver) return;
  const store = useComposerDraftStore.getState();
  if (store.getDraftSession(draftId)?.cloud !== cloud) return;
  store.setDraftThreadContext(draftId, {
    cloud: { ...rest, environmentId, starterId, isStarted: true },
  });
  void runAtomCommand(
    appAtomRegistry,
    boatEnvironment.startThreadVm,
    { environmentId: starterId, input: cloudVmRequest(cloud) },
    { reportFailure: false, reportDefect: false },
  );
  if (waitingForSetup)
    void getMessages().then((m) => {
      toastManager.add({ type: "success", title: m(msg("Cloud is ready")) });
    });
}

/** Setup can finish after the draft has closed. Only the VM starts, never the message. */
export function followCloudSetup() {
  const sync = () => {
    const store = useComposerDraftStore.getState();
    for (const [key, draft] of Object.entries(store.draftThreadsByThreadKey)) {
      const cloud = draft.cloud;
      if (!cloud || draft.promotedTo || cloud.isStarted || cloud.handedOver) continue;
      const draftId = DraftId.make(key);
      const saved = store.getComposerDraft(draftId);
      const host = selectCloudHost(
        appAtomRegistry.get(cloudHostsAtom)(cloud.source),
        draft.environmentId,
        cloud,
        saved?.files,
      );
      if (!host) continue;
      const ready = cloudSetupStep(host, cloud) === "ready";
      const changed = host.environmentId !== cloud.starterId;
      if (!changed && !cloud.waitingForSetup) continue;
      const next = changed
        ? { ...cloud, starterId: host.environmentId, ...(!ready && { waitingForSetup: true }) }
        : cloud;
      if (changed) store.setDraftThreadContext(draftId, { cloud: next });
      if (!ready || !pickCloudModel(draftId, next) || !next.waitingForSetup) continue;
      const prompt = saved?.prompt ?? "";
      if (isToolCheck(prompt) || pastedSecretReferenceFiles(prompt).length > 0) continue;
      startVm(draftId, next);
    }
  };
  return appAtomRegistry.subscribe(cloudHostsAtom, sync, { immediate: true });
}
