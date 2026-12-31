import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { sameData } from "../state/sameData.ts";
import { projectOfCopy } from "./threadCopies.ts";
import { isThreadMachine } from "./threadMachines.ts";
import type { createThreadSendAtoms } from "./threadSends.ts";

/** A VM as the archive needs it. */
export interface ArchivedVm {
  /** The user's machine under which its threads are listed. */
  readonly homeId: EnvironmentId;
  readonly label: string;
  /** Whether Boat no longer has it, so that nothing can leave its archive. */
  readonly isGone: boolean;
}

/** The archives of all machines. A VM that is away does not wake for it: the thread's copy knows. */
export function createCloudArchiveAtoms<E, E2>(input: {
  readonly sends: ReturnType<typeof createThreadSendAtoms<E>>;
  /** The threads of a VM as this client lists them, with an archived one that only the copy has. */
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /** What a connected machine says. */
  readonly archiveAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, E2>>;
}) {
  const { sends } = input;
  const connectionAtom = (environmentId: EnvironmentId) =>
    Atom.map(
      sends.connectionStateAtom(environmentId),
      AsyncResult.getOrElse(() => AVAILABLE_CONNECTION_STATE),
    );

  const vmsAtom = Atom.make((get): ReadonlyMap<EnvironmentId, ArchivedVm> => {
    const vms = new Map<EnvironmentId, ArchivedVm>();
    for (const [environmentId, entry] of get(sends.catalogValueAtom).entries) {
      const homeId = isThreadMachine(entry) ? get(sends.sourceAtom(environmentId)) : null;
      if (homeId === null) continue;
      const { phase, sleep } = get(connectionAtom(environmentId));
      const isGone = phase !== "connected" && sleep?.power === "gone";
      vms.set(environmentId, { homeId, label: entry.target.label, isGone });
    }
    return vms;
  }).pipe(
    Atom.withEquality<ReadonlyMap<EnvironmentId, ArchivedVm>>(
      (a, b) => a.size === b.size && [...a].every(([id, vm]) => sameData(vm, b.get(id))),
    ),
    Atom.withLabel("boat-archived-vms"),
  );

  const archiveAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, E2> => {
      if (!isThreadMachine(get(sends.catalogValueAtom).entries.get(environmentId))) {
        return get(input.archiveAtom(environmentId));
      }
      const live =
        get(connectionAtom(environmentId)).phase === "connected"
          ? AsyncResult.getOrElse(get(input.archiveAtom(environmentId)), () => null)
          : null;
      const snapshot = live ?? get(input.snapshotAtom(environmentId));
      const copy = get(sends.copyAtom(environmentId))?.copy;
      const project = get(sends.projectAtom(environmentId)) ?? (copy ? projectOfCopy(copy) : null);
      return AsyncResult.success({
        schemaVersion: snapshot?.schemaVersion ?? 1,
        snapshotSequence: snapshot?.snapshotSequence ?? 0,
        projects: project === null ? [] : [project],
        threads: (snapshot?.threads ?? []).filter(({ archivedAt }) => archivedAt !== null),
      });
    }).pipe(Atom.withLabel(`boat-archive:${environmentId}`)),
  );

  return { vmsAtom, archiveAtom };
}
