import {
  type EnvironmentId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopies, BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { MachineSleep, SupervisorConnectionState } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";
import { sameData } from "../state/sameData.ts";
import { NO_MODEL, standInShell } from "./standInShell.ts";
import { isThreadMachine } from "./threadMachines.ts";

export interface CloudThreadCopy {
  /** The user's machine that has the copy. */
  readonly hostId: EnvironmentId;
  readonly copy: BoatThreadCopy;
}

export type CloudThreadCopies = ReadonlyMap<EnvironmentId, CloudThreadCopy>;

const NO_COPIES: CloudThreadCopies = new Map();
/** The host asks Boat every 5 minutes. After this it has missed an answer or 2. */
const ASKED_LONG_AGO_MS = 15 * 60_000;

const askedMs = (askedAt: string | null) => (askedAt === null ? 0 : Date.parse(askedAt));

/** The finished threads that the user's machines keep, by the id of their VMs. */
export function createThreadCopyAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly copiesAtom: (hostId: EnvironmentId) => Atom.Atom<BoatThreadCopies | null>;
  readonly connectionStateAtom: (
    hostId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
}) {
  const isConnectedAtom = Atom.family((hostId: EnvironmentId) =>
    Atom.make((get) =>
      Option.exists(
        AsyncResult.value(get(input.connectionStateAtom(hostId))),
        ({ phase }) => phase === "connected",
      ),
    ),
  );

  /** The machines that have copies, the one first that asked Boat last. */
  const keepersAtom = Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    return [...enabledEnvironmentIds(catalog)]
      .flatMap((hostId) => {
        const kept = isThreadMachine(catalog.entries.get(hostId))
          ? null
          : get(input.copiesAtom(hostId));
        return kept === null ? [] : [{ hostId, ...kept }];
      })
      .sort((a, b) => askedMs(b.askedAt) - askedMs(a.askedAt));
  });

  const copiesAtom = Atom.make((get): CloudThreadCopies => {
    const previous = Option.getOrNull(get.self<CloudThreadCopies>()) ?? NO_COPIES;
    const kept = new Map<EnvironmentId, Array<CloudThreadCopy>>();
    for (const { hostId, copies } of get(keepersAtom)) {
      for (const copy of copies) {
        const entries = kept.get(copy.environmentId);
        if (entries) entries.push({ hostId, copy });
        else kept.set(copy.environmentId, [{ hostId, copy }]);
      }
    }
    const next = new Map<EnvironmentId, CloudThreadCopy>();
    for (const [environmentId, entries] of kept) {
      const newest = entries.reduce((best, entry) =>
        Date.parse(entry.copy.savedAt) > Date.parse(best.copy.savedAt) ? entry : best,
      );
      const same = entries.filter(({ copy }) => copy.copyId === newest.copy.copyId);
      const hostIds = same.map(({ hostId }) => hostId);
      // The first one asked Boat last, so it knows best whether the VM went on.
      const { disk, freshness, unknownBecause } = same[0]!.copy;
      const { work } = newest.copy;
      // As on one machine, an earlier version counts as at home when the last one did not arrive.
      const [earlier = null] = entries
        .flatMap(({ copy }) => copy.work.savedAt ?? [])
        .sort((a, b) => Date.parse(b) - Date.parse(a));
      const savedAt = work.savedAt ?? earlier;
      const copy = {
        ...newest.copy,
        disk,
        freshness,
        unknownBecause,
        work: savedAt === work.savedAt ? work : { ...work, savedAt },
      };
      const before = previous.get(environmentId);
      const connected = hostIds.filter((hostId) => get(isConnectedAtom(hostId)));
      const usable = connected.length > 0 ? connected : hostIds;
      // An open page reads from this machine, and would load everything again from another one.
      const hostId = usable.find((id) => id === before?.hostId) ?? usable[0]!;
      next.set(
        environmentId,
        before?.hostId === hostId && sameData(before.copy, copy) ? before : { hostId, copy },
      );
    }
    return next.size === previous.size &&
      [...next].every(([id, entry]) => previous.get(id) === entry)
      ? previous
      : next;
  }).pipe(Atom.withLabel("boat-thread-copies"));

  /**
   * When one of the machines with the copy last heard from Boat what the VMs do. Apart from the copies,
   * because it changes every minute at times, and the rows must not follow.
   */
  const askedAtAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const copyId = get(copiesAtom).get(environmentId)?.copy.copyId;
      const keeper = get(keepersAtom).find(({ copies }) =>
        copies.some((copy) => copy.environmentId === environmentId && copy.copyId === copyId),
      );
      return keeper?.askedAt ?? null;
    }),
  );

  /**
   * The connected machines that have a copy of this VM's thread, with what each of them has. What the VM
   * did since comes from the machine that asked Boat last.
   */
  const keptByAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<CloudThreadCopy> => {
      const newest = get(copiesAtom).get(environmentId)?.copy;
      return get(keepersAtom).flatMap(({ copies, hostId }) => {
        const copy = copies.find((candidate) => candidate.environmentId === environmentId);
        if (copy === undefined || !get(isConnectedAtom(hostId))) return [];
        if (copy.copyId !== newest?.copyId) return [{ hostId, copy }];
        const { disk, freshness, unknownBecause } = newest;
        return [{ hostId, copy: { ...copy, disk, freshness, unknownBecause } }];
      });
    }).pipe(Atom.withEquality(sameData)),
  );

  return { copiesAtom, askedAtAtom, keptByAtom };
}

/** What the copy tells about a VM that nobody asked about since. */
export function sleepOfCopy({ disk, unknownBecause }: BoatThreadCopy): MachineSleep["power"] {
  if (disk !== "kept") return "gone";
  if (unknownBecause === "vm-on") return "awake";
  return unknownBecause === "vm-failed" ? "failed" : "asleep";
}

const RUN_STATUS = {
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  cancelled: "cancelled",
} as const;

const millis = (at: DateTime.Utc | null | undefined) => (at ? DateTime.toEpochMillis(at) : null);

const utc = (at: string | null | undefined) =>
  at === undefined ? undefined : at === null ? null : DateTime.makeUnsafe(at);

/** What the copy knows of how the user sorted the thread. An absent field is unknown, so `row` keeps its own. */
function sortedAs(row: OrchestrationV2ThreadShell, copy: BoatThreadCopy) {
  const { group } = copy;
  const settledAt = utc(copy.settledAt);
  const snoozedUntil = utc(copy.snoozedUntil);
  const snoozedAt = utc(copy.snoozedAt);
  const pinnedAt = utc(copy.pinnedAt);
  return {
    ...(group === undefined ? {} : { group }),
    ...(settledAt === undefined
      ? {}
      : {
          settledAt,
          settledOverride:
            settledAt !== null
              ? ("settled" as const)
              : row.settledOverride === "settled"
                ? null
                : row.settledOverride,
        }),
    ...(pinnedAt === undefined ? {} : { pinnedAt }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
    ...(snoozedAt === undefined ? {} : { snoozedAt }),
  };
}

/** Whether this client saw the thread on its VM after the copy was made. */
export const isNewerThanCopy = (row: OrchestrationV2ThreadShell, copy: BoatThreadCopy) =>
  DateTime.toEpochMillis(row.updatedAt) >= Date.parse(copy.savedAt);

/**
 * The thread's row with what the copy knows. `row` is what this client knew before, null if it never
 * saw the thread. It stays as it is when it is newer than the copy.
 */
export function withThreadCopy(
  row: OrchestrationV2ThreadShell | null,
  copy: BoatThreadCopy,
  fallbackModel = NO_MODEL,
): OrchestrationV2ThreadShell {
  if (row !== null && isNewerThanCopy(row, copy)) return row;
  const savedAt = DateTime.makeUnsafe(copy.savedAt);
  const endedAt = copy.endedAt === null ? null : DateTime.makeUnsafe(copy.endedAt);
  const modelSelection = copy.modelSelection ?? row?.modelSelection ?? fallbackModel;
  const { activityRunStartedAt: _startedAt, ...base } =
    row ??
    standInShell({
      threadId: copy.threadId,
      projectId: copy.projectId,
      title: copy.title,
      createdAt: utc(copy.createdAt) ?? endedAt ?? savedAt,
      modelSelection,
    });
  const known = {
    ...base,
    ...sortedAs(base, copy),
    title: copy.title,
    modelSelection,
    providerInstanceId: modelSelection.instanceId,
  };
  const isSameRun =
    row !== null &&
    millis(row.latestRunCompletedAt) === millis(endedAt) &&
    (row.activityRunStatus ?? null) === null &&
    (row.pendingRuntimeRequest !== null) === copy.needsAnswer;
  if (isSameRun) return known;
  const status =
    copy.outcome === "none" || copy.outcome === "unfinished" ? null : RUN_STATUS[copy.outcome];
  return {
    ...known,
    latestRunId:
      status === null ? null : (base.latestRunId ?? RunId.make(`boat-copy:${copy.threadId}`)),
    latestRunCompletedAt: endedAt,
    activeRunId: null,
    activityRunStatus: null,
    status: status ?? "idle",
    pendingRuntimeRequest: copy.needsAnswer
      ? (base.pendingRuntimeRequest ?? {
          id: RuntimeRequestId.make(`boat-copy:${copy.threadId}`),
          kind: "user_input",
          createdAt: savedAt,
        })
      : null,
    updatedAt: endedAt ?? savedAt,
  };
}

/** The thread's project, for a client whose machines no longer have it. */
export const projectOfCopy = ({
  projectId,
  projectTitle,
  repository,
  source,
  savedAt,
}: Pick<
  BoatThreadCopy,
  "projectId" | "projectTitle" | "repository" | "source" | "savedAt"
>): OrchestrationProjectShell => ({
  id: projectId,
  title: projectTitle.trim() || repository || projectId,
  workspaceRoot: repository || projectId,
  repositoryIdentity:
    !repository || source === "empty" || source === "files"
      ? null
      : {
          canonicalKey: `github.com/${repository.toLowerCase()}`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://github.com/${repository}.git`,
          },
        },
  defaultModelSelection: null,
  scripts: [],
  createdAt: savedAt,
  updatedAt: savedAt,
});

export interface OpenThreadCopy {
  readonly threadId: ThreadId;
  /** Whether the page shows the copy, and not something at least as new that this client has saved. */
  readonly isShown: boolean;
  /** Whether this client has saved something newer, about which the copy says nothing. */
  readonly isOutdated: boolean;
  /** The copy that was read. Null when it could not be read, or came from the VM. */
  readonly copyId: string | null;
  readonly error: unknown;
}

/** What the page of a sleeping thread has to say about it. Null when everything is in order. */
export type ThreadCopyNotice =
  | "unreadable"
  | "went-on"
  | "may-have-gone-on"
  | "not-asked"
  | "lacks-earlier-turns"
  | "lacks-other-threads";

export function threadCopyNotice(
  copy: BoatThreadCopy,
  askedAt: string | null,
  open: OpenThreadCopy,
  now: number,
): ThreadCopyNotice | null {
  if (open.error !== null && !open.isShown) return "unreadable";
  // The list and the page change a moment apart. The next one brings them together.
  if (open.copyId !== copy.copyId) return null;
  if (copy.freshness === "older") return "went-on";
  const canWake = copy.disk === "kept";
  // Nobody can ask about a VM that was deleted, so that alone gives no reason for doubt.
  if (copy.freshness === "unknown" && copy.unknownBecause !== "not-found") {
    return "may-have-gone-on";
  }
  if (canWake && askedAt === null) return "may-have-gone-on";
  if (canWake && askedAt !== null && now >= askedLongAgoAt(askedAt)) return "not-asked";
  if (!open.isShown) return null;
  if (copy.missing.includes("earlier-turns")) return "lacks-earlier-turns";
  return canWake && copy.missing.includes("other-threads") ? "lacks-other-threads" : null;
}

/** From when on the machine's last answer from Boat is too old to rely on. */
export const askedLongAgoAt = (askedAt: string) => Date.parse(askedAt) + ASKED_LONG_AGO_MS;

/** A connected machine of the user. */
export interface CopyKeeper {
  readonly hostId: EnvironmentId;
  /** Whether this client may delete the machine's copies. */
  readonly canDelete: boolean;
}

type DeletedCopies<F> =
  | { readonly _tag: "Deleted" }
  | { readonly _tag: "Refused"; readonly why: "not-connected" | "not-permitted" }
  | { readonly _tag: "Failed"; readonly failure: F };

interface DeletesCopies<F> {
  readonly keepers: ReadonlyArray<CopyKeeper>;
  /** Resolves with the failure, or null. */
  readonly deleteCopy: (hostId: EnvironmentId) => Promise<F | null>;
  readonly hideThread: () => void;
}

/** Deletes a thread that only its copies still have. It stays in the list unless all of them went. */
export async function deleteCopies<F>({
  keepers,
  deleteCopy,
  hideThread,
}: DeletesCopies<F>): Promise<DeletedCopies<F>> {
  const able = keepers.filter(({ canDelete }) => canDelete);
  const results = await Promise.all(able.map(({ hostId }) => deleteCopy(hostId)));
  const failure = results.find((result) => result !== null);
  if (failure !== undefined && failure !== null) return { _tag: "Failed", failure };
  if (able.length === 0) {
    return { _tag: "Refused", why: keepers.length === 0 ? "not-connected" : "not-permitted" };
  }
  hideThread();
  return { _tag: "Deleted" };
}

/** The same after the VM deleted the thread, so it leaves the list in any case. False if a copy may be left. */
export async function deleteLeftCopies<F>(input: DeletesCopies<F>): Promise<boolean> {
  input.hideThread();
  return (await deleteCopies(input))._tag === "Deleted";
}
