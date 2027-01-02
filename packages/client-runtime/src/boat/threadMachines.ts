import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type ScopedProjectRef } from "@t3tools/contracts/environment";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentProject } from "../state/models.ts";

export const CLOUD_MACHINE_LABEL = "Cloud";

export function threadMachineGone({ phase, sleep }: SupervisorConnectionState) {
  return phase !== "connected" && sleep?.power === "gone";
}

/** Whether the connection leads to the VM of one cloud thread. The saved profile remembers it, so this holds while the VM sleeps. */
export function isThreadMachine(
  entry: Pick<ConnectionCatalogEntry, "target" | "profile" | "alternateRoutes"> | undefined,
): boolean {
  if (entry === undefined) return false;
  return [entry, ...(entry.alternateRoutes ?? [])].some(
    ({ target, profile }) =>
      target._tag === "BearerConnectionTarget" &&
      Option.isSome(profile) &&
      profile.value._tag === "BearerConnectionProfile" &&
      profile.value.threadMachine === true,
  );
}

/**
 * The links to the user's machines. A server also names the VMs of cloud threads, for apps that know
 * them no other way.
 */
export const ownMachineLinks = (links: ReadonlyArray<PeerLinkName>) =>
  links.filter((link) => link.threadMachine !== true);

/** The user's own machines out of `source`: every list of environments that must not show VMs reads this. */
export function createOwnMachinesAtom<T extends { readonly entry: ConnectionCatalogEntry }>(
  source: Atom.Atom<ReadonlyMap<EnvironmentId, T>>,
): Atom.Atom<ReadonlyMap<EnvironmentId, T>> {
  return Atom.make((get) => {
    const all = get(source);
    const own = new Map([...all].filter(([, { entry }]) => !isThreadMachine(entry)));
    if (own.size === all.size) return all;
    const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, T>>());
    return previous?.size === own.size &&
      [...own].every(([environmentId, value]) => previous.get(environmentId) === value)
      ? previous
      : own;
  });
}

/**
 * The user's own project that a VM's project belongs to: the one it was started from, which has the
 * same id, else one of the same repository. A project of an own machine is its own home.
 */
export function homeProject<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
): TProject {
  if (project.threadMachine !== true) return project;
  const own = projects.filter((candidate) => candidate.threadMachine !== true);
  const repository = project.repositoryIdentity
    ? repositoryGroupingKeyOf(project.repositoryIdentity)
    : null;
  return (
    own.find((candidate) => candidate.id === project.id) ??
    own.find(
      (candidate) =>
        repository !== null &&
        candidate.repositoryIdentity != null &&
        repositoryGroupingKeyOf(candidate.repositoryIdentity) === repository,
    ) ??
    project
  );
}

/** Where a new thread for `ref` goes, because a VM keeps its one thread. Null without a home. */
export function newThreadHomeRef(
  ref: ScopedProjectRef,
  projects: ReadonlyArray<EnvironmentProject>,
): ScopedProjectRef | null {
  const project = projects.find(
    ({ environmentId, id }) => environmentId === ref.environmentId && id === ref.projectId,
  );
  if (project?.threadMachine !== true) return ref;
  const home = homeProject(project, projects);
  return home === project ? null : { environmentId: home.environmentId, projectId: home.id };
}

/** The projects without those of VMs that have a home, and which of the user's projects each of those belongs to. */
export function foldThreadMachineProjects<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
): {
  readonly projects: ReadonlyArray<TProject>;
  readonly folded: ReadonlyArray<{ readonly project: TProject; readonly home: TProject }>;
} {
  const folded = projects.flatMap((project) => {
    const home = homeProject(project, projects);
    return home === project ? [] : [{ project, home }];
  });
  if (folded.length === 0) return { projects, folded };
  const away = new Set(folded.map(({ project }) => project));
  return { projects: projects.filter((project) => !away.has(project)), folded };
}
