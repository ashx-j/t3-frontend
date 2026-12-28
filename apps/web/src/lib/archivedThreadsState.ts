import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedVm,
  createCloudArchiveAtoms,
} from "@t3tools/client-runtime/boat/archived-threads";
import {
  presentThreadShell,
  scopeProject,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { threadSends } from "../boat/threadSends";
import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { useQuietThreadShell } from "../state/entities";
import { environmentThreadShells, sentThreads } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

function serverArchiveAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const { archiveAtom: archivedSnapshotAtom, vmsAtom } = createCloudArchiveAtoms({
  sends: threadSends,
  snapshotAtom: sentThreads.snapshotAtom,
  archiveAtom: serverArchiveAtom,
});

/** An archived cloud thread has a row as well, which only counts once it is back from the archive. */
const liveThreadRefsAtom = Atom.make((get) => {
  const vms = get(vmsAtom);
  return get(environmentThreadShells.threadRefsAtom).filter(
    (ref) =>
      !vms.has(ref.environmentId) ||
      get(environmentThreadShells.threadShellAtom(ref))?.archivedAt === null,
  );
});

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(serverArchiveAtom(environmentId));
}

function readArchivedSnapshot(environmentId: EnvironmentId) {
  return AsyncResult.getOrElse(
    appAtomRegistry.get(archivedSnapshotAtom(environmentId)),
    () => null,
  );
}

export function readArchivedThreadShell(target: ScopedThreadRef): EnvironmentThreadShell | null {
  const snapshot = readArchivedSnapshot(target.environmentId);
  const thread = snapshot?.threads.find((entry) => entry.id === target.threadId);
  return thread ? presentThreadShell(target.environmentId, thread) : null;
}

export function readArchivedThreadShells(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentThreadShell> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot
    ? snapshot.threads.map((thread) => presentThreadShell(environmentId, thread))
    : [];
}

export function readArchivedProject(ref: ScopedProjectRef): EnvironmentProject | null {
  const snapshot = readArchivedSnapshot(ref.environmentId);
  const project = snapshot?.projects.find((entry) => entry.id === ref.projectId);
  return project ? scopeProject(ref.environmentId, project) : null;
}

export function readArchivedProjects(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentProject> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot ? snapshot.projects.map((project) => scopeProject(environmentId, project)) : [];
}

const NOT_ARCHIVED = Atom.make(false);
const isArchivedOnVmAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return ref === null
    ? NOT_ARCHIVED
    : Atom.make((get) => {
        const { threads = [] } = get(sentThreads.snapshotAtom(ref.environmentId)) ?? {};
        return threads.some(({ archivedAt, id }) => id === ref.threadId && archivedAt !== null);
      });
});

/** The row of a thread for its own page. An archived cloud thread keeps a row, but has no page. */
export function useOpenableThreadShell(ref: ScopedThreadRef | null) {
  const shell = useQuietThreadShell(ref);
  const isArchivedOnVm = useAtomValue(
    ref === null ? NOT_ARCHIVED : isArchivedOnVmAtom(scopedThreadKey(ref)),
  );
  // While the user's own change waits for an answer, only one of them says so.
  const isArchived = isArchivedOnVm && shell !== null && shell.archivedAt !== null;
  return { shell: isArchived ? null : shell, isArchived };
}

export function useArchivedThreadSnapshots(
  environmentIds: ReadonlyArray<EnvironmentId>,
  /** Adds the cloud threads that these environments started. */
  { withCloud = false } = {},
): {
  /** `vm` is null for the environments themselves. */
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry & { readonly vm: ArchivedVm | null }>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const vms = useAtomValue(vmsAtom);
  const shownIds = [
    ...environmentIds,
    ...[...vms].flatMap(([vmId, { homeId }]) =>
      withCloud && environmentIds.includes(homeId) ? [vmId] : [],
    ),
  ];
  const environmentKey = makeArchivedThreadsEnvironmentKey(shownIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of shownIds) refreshArchivedThreadsForEnvironment(environmentId);
  };

  return {
    ...result,
    snapshots: result.snapshots.map((entry) => ({
      ...entry,
      vm: vms.get(entry.environmentId) ?? null,
    })),
    refresh,
  };
}
