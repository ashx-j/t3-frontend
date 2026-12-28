import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import { createOwnMachinesAtom } from "@t3tools/client-runtime/boat/thread-machines";
import { createMcpFailuresAtom } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostPressure } from "@t3tools/contracts/resourceTelemetry";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import { awaitsSendAtom, leavingVmsAtom, threadSends } from "../boat/threadSends";
import {
  environmentServerConfigsAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  serverEnvironment,
} from "./server";
import { expectsPrimaryEnvironment } from "./shell";

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config =
      get(serverEnvironment.configValueAtom(environmentId)) ??
      // A VM without an answer runs what the machine that started it set up.
      get(serverEnvironment.configValueAtom(get(threadSends.hostAtom(environmentId))));
    if (config === null) return null;
    const { hostPressure: _hostPressure, ...presentation } = config;
    const previous = Option.getOrNull(get.self<Omit<ServerConfig, "hostPressure"> | null>());
    return previous !== null && shallow(previous, presentation) ? previous : presentation;
  }).pipe(Atom.withLabel(`web-environment-presentation-config:${environmentId}`)),
);

const allEnvironmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: threadSends.catalogValueAtom,
  stateAtom: threadSends.connectionStateAtom,
  serverConfigValueAtom: presentationConfigAtom,
});

/** The two maps leave the VMs of cloud threads out. Look an environment up by its id in `allPresentationsAtom`. */
export const environmentPresentations = {
  ...allEnvironmentPresentations,
  allPresentationsAtom: allEnvironmentPresentations.presentationsAtom,
  presentationsAtom: createOwnMachinesAtom(allEnvironmentPresentations.presentationsAtom),
  presentationsWithProvidersAtom: createOwnMachinesAtom(
    allEnvironmentPresentations.presentationsWithProvidersAtom,
  ),
};

export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: providersByEnvironmentIgnoringCheckedAtAtom,
});

export const hasMcpFailuresAtom = Atom.make((get) => get(mcpFailuresByEnvironmentAtom).length > 0);

// Host telemetry replaces the config on every sample. Only pressure widgets read the samples.
export const environmentHostPressureAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, HostPressure>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.hostPressure !== undefined) next.set(environmentId, config.hostPressure);
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, HostPressure>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-environment-host-pressure"));

export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: threadSends.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

/** The catalog has loaded without a usable connection to the environment (as `enabledEnvironmentIds` counts them). */
export const environmentUnreachableAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const catalog = get(threadSends.catalogValueAtom);
    if (!catalog.isReady) return false;
    // The catalog is ready before primary discovery lands; until then it cannot prove absence.
    if (
      expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      )
    ) {
      return false;
    }
    const entry = catalog.entries.get(environmentId);
    if (
      entry === undefined &&
      (get(leavingVmsAtom).includes(environmentId) || get(awaitsSendAtom(environmentId)))
    ) {
      return false;
    }
    return !entry?.enabled || entry.unsupportedReason !== undefined;
  }),
);

const EMPTY_ENVIRONMENT_CONNECTION_ATOM = Atom.make<EnvironmentConnectionPresentation | null>(
  null,
).pipe(Atom.withLabel("web-environment-connection:empty"));

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(threadSends.catalogValueAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: catalog.isReady,
    presentation,
  };
}

export function useEnvironmentConnection(environmentId: EnvironmentId | null) {
  const isReady = useAtomValue(threadSends.catalogValueAtom, (catalog) => catalog.isReady);
  const connection = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_CONNECTION_ATOM
      : environmentPresentations.connectionAtom(environmentId),
  );
  return { isReady, connection };
}
