import {
  type EnvironmentId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  MAX_STORED_FILE_WORK_BYTES,
  type BoatThreadCopies,
  type BoatThreadCopy,
  type BoatReadWorkChunk,
  type BoatSyncStorage,
  type BoatStorageReply,
  type BoatWorkChunk,
} from "@t3tools/contracts/boat/threadCopy";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey } from "../environment/scoped.ts";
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

const sameEntries = (a: Iterable<unknown>, b: Iterable<unknown>) => sameData([...a], [...b]);

export function createConnectedStorageAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly storageOf: (id: EnvironmentId) => Atom.Atom<EnvironmentId | null>;
  readonly isConnected: (id: EnvironmentId) => Atom.Atom<boolean>;
}) {
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    const selected = new Set<EnvironmentId>();
    for (const id of enabledEnvironmentIds(catalog)) {
      if (isThreadMachine(catalog.entries.get(id))) continue;
      const host = get(input.storageOf(id));
      if (!host) continue;
      const entry = catalog.entries.get(host);
      if (
        entry?.enabled &&
        !isThreadMachine(entry) &&
        get(input.storageOf(host)) &&
        get(input.isConnected(host))
      )
        selected.add(host);
    }
    return selected;
  }).pipe(
    Atom.withEquality(
      (a: ReadonlySet<EnvironmentId>, b: ReadonlySet<EnvironmentId>) =>
        a.size === b.size && [...a].every((id) => b.has(id)),
    ),
  );
}

/** The finished threads that the user's machines keep, by the id of their VMs. */
export function createThreadCopyAtoms<E>(input: {
  readonly storageAtom?: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentId>>;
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

  const deletedAtom = Atom.make(
    (get) =>
      new Set(get(keepersAtom).flatMap(({ deleted }) => deleted?.map(scopedThreadKey) ?? [])),
  ).pipe(Atom.withEquality(sameEntries));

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
      const readable = entries.filter((entry) => entry.copy.isReadable !== false);
      const candidates = readable.length ? readable : entries;
      const newest = candidates.reduce((best, entry) =>
        Date.parse(entry.copy.savedAt) > Date.parse(best.copy.savedAt) ? entry : best,
      );
      const same = candidates.filter(
        ({ copy }) => sameThread(copy, newest.copy) && copy.copyId === newest.copy.copyId,
      );
      const hostIds = same.map(({ hostId }) => hostId);
      const { disk, freshness, unknownBecause } = same[0]!.copy;
      const copy = recoverableCopy(
        { ...newest.copy, disk, freshness, unknownBecause },
        entries.map((entry) => entry.copy),
      );
      const before = previous.get(environmentId);
      const connected = hostIds.filter((hostId) => get(isConnectedAtom(hostId)));
      const usable = connected.length > 0 ? connected : hostIds;
      // An open page reads from this machine, and would load everything again from another one.
      const preferred = input.storageAtom && get(input.storageAtom).get(environmentId);
      const hostId =
        (preferred && usable.includes(preferred) ? preferred : undefined) ??
        usable.find((id) => id === before?.hostId) ??
        usable[0]!;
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

  const settlementsAtom = Atom.make((get) => {
    const displayed = get(copiesAtom);
    const changes = get(keepersAtom)
      .flatMap(({ settlements }) => settlements ?? [])
      .filter((change) => {
        const copy = displayed.get(change.environmentId)?.copy;
        return (!copy || copy.threadId === change.threadId) && change.copyId === copy?.copyId;
      });
    return new Map(
      changes
        .sort((a, b) => a.at.localeCompare(b.at))
        .map((change) => [scopedThreadKey(change), change]),
    );
  }).pipe(Atom.withEquality(sameEntries));

  return { copiesAtom, askedAtAtom, keptByAtom, deletedAtom, settlementsAtom };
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

export interface StorageMachine {
  readonly id: EnvironmentId;
  readonly target: EnvironmentId;
  readonly owner: string;
  readonly threads: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
  }>;
  readonly state: BoatThreadCopies;
  readonly pending?: ReadonlyArray<EnvironmentId>;
}

interface StorageClient {
  readonly sync: (id: EnvironmentId, input: BoatSyncStorage) => Promise<BoatStorageReply>;
  readonly read: (id: EnvironmentId, input: BoatReadWorkChunk) => Promise<BoatWorkChunk>;
}

type Kind = NonNullable<BoatReadWorkChunk["kind"]>;
const kinds = ["conversation", "work", "previousConversation", "previousWork"] as const;

const sameThread = (a: BoatThreadCopy, b: BoatThreadCopy) =>
  a.environmentId === b.environmentId &&
  a.threadId === b.threadId &&
  (!a.origin ||
    !b.origin ||
    (a.origin.owner === b.origin.owner && a.origin.sandboxId === b.origin.sandboxId));

export function soleSettlementKeeper(
  current: BoatThreadCopy,
  keepers: ReadonlyArray<CloudThreadCopy>,
  writable: ReadonlyArray<EnvironmentId>,
  owners: ReadonlyMap<EnvironmentId, string | null>,
) {
  const matches = keepers.filter(
    ({ hostId, copy }) =>
      writable.includes(hostId) &&
      copy.isReadable !== false &&
      current.origin &&
      copy.origin &&
      owners.get(hostId) === current.origin.owner &&
      sameThread(current, copy) &&
      current.copyId === copy.copyId,
  );
  return matches.length === 1 ? matches[0]!.hostId : null;
}

export function storedFile(copy: BoatThreadCopy, kind: Kind) {
  if (kind === "conversation")
    return copy.isReadable === false ? undefined : { sha256: copy.copyId, savedAt: copy.savedAt };
  if (kind === "work")
    return copy.work.savedAt ? { sha256: copy.workHash, savedAt: copy.work.savedAt } : undefined;
  return copy[kind];
}

type Stored = NonNullable<ReturnType<typeof storedFile>>;
function matchesFile(held: Stored | undefined, wanted: Stored) {
  return held?.savedAt === wanted.savedAt && (!wanted.sha256 || held.sha256 === wanted.sha256);
}

export function fileSource(
  keepers: ReadonlyArray<CloudThreadCopy>,
  copy: BoatThreadCopy,
  kind: Kind,
) {
  const wanted = storedFile(copy, kind);
  if (!wanted) return undefined;
  const roles: ReadonlyArray<Kind> =
    kind === "work" || kind === "previousWork"
      ? ["work", "previousWork"]
      : ["conversation", "previousConversation"];
  for (const entry of keepers) {
    if (!sameThread(copy, entry.copy)) continue;
    for (const role of roles) {
      if (matchesFile(storedFile(entry.copy, role), wanted))
        return { hostId: entry.hostId, kind: role };
    }
  }
  return undefined;
}

function newestFile<A extends Stored>(files: ReadonlyArray<A>) {
  return [...files].sort(
    (a, b) => b.savedAt.localeCompare(a.savedAt) || Number(!!b.sha256) - Number(!!a.sha256),
  )[0];
}

// After successive partial stops a keeper's only complete file may already be its previous version.
export function recoverableCopy(
  latest: BoatThreadCopy,
  others: ReadonlyArray<BoatThreadCopy>,
): BoatThreadCopy {
  const copies = [latest, ...others.filter((copy) => copy !== latest && sameThread(copy, latest))];
  const history = latest.missing.includes("earlier-turns")
    ? newestFile(
        copies
          .flatMap((copy) => [
            ...(copy.previousConversation ? [copy.previousConversation] : []),
            ...(copy.isReadable !== false && !copy.missing.includes("earlier-turns")
              ? [{ sha256: copy.copyId, savedAt: copy.savedAt }]
              : []),
          ])
          .filter((file) => file.sha256 !== latest.copyId && file.savedAt <= latest.savedAt),
      )
    : undefined;
  const hasAllOnGitHub =
    latest.work.state === "none" &&
    latest.source !== "empty" &&
    latest.source !== "files" &&
    !latest.work.leftOut.some((entry) => entry.reason !== "ignored");
  const workFiles = (hasAllOnGitHub ? [latest] : copies).flatMap((copy) => {
    const current = storedFile(copy, "work");
    const partial =
      copy.workPartial ??
      (!!copy.previousWork ||
        !!copy.work.folderRepositories?.length ||
        !!copy.work.leftOut?.some((entry) => entry.reason !== "ignored"));
    return [
      ...(current ? [{ ...current, partial }] : []),
      ...(copy.previousWork ? [{ ...copy.previousWork, partial: false }] : []),
    ];
  });
  const held = newestFile(workFiles);
  const complete = held?.partial
    ? newestFile(
        workFiles.filter((file) => !file.partial && file.sha256 && file.sha256 !== held.sha256),
      )
    : undefined;
  const {
    previousConversation: _history,
    previousWork: _previous,
    workHash: _hash,
    workPartial: _partial,
    ...base
  } = latest;
  const result = {
    ...base,
    ...(history && { previousConversation: history }),
    ...(held?.sha256 && { workHash: held.sha256, workPartial: held.partial }),
    ...(complete?.sha256 && {
      previousWork: { sha256: complete.sha256, savedAt: complete.savedAt },
    }),
    work:
      held && held.savedAt !== latest.work.savedAt
        ? { ...latest.work, savedAt: held.savedAt }
        : latest.work,
  };
  return sameData(result, latest) ? latest : result;
}

async function relay(
  client: StorageClient,
  keepers: ReadonlyArray<CloudThreadCopy>,
  target: EnvironmentId,
  input: Extract<BoatSyncStorage, { kind: "confirm" }>,
  conversation: BoatThreadCopy,
) {
  const { environmentId, threadId, origin, copy } = input;
  for (const kind of kinds) {
    const from = kind === "conversation" ? conversation : copy;
    const file = storedFile(from, kind);
    if (!file) continue;
    if (!file.sha256) throw new Error("Missing file checksum");
    const { sha256, savedAt } = file;
    const source = fileSource(keepers, from, kind);
    if (!source) throw new Error("Missing file source");
    let offset = 0;
    let total: number | undefined;
    do {
      const chunk = await client.read(source.hostId, {
        environmentId,
        threadId,
        kind: source.kind,
        offset,
        sha256,
        savedAt,
      });
      total ??= chunk.bytes;
      const length =
        (chunk.data.length * 3) / 4 -
        (chunk.data.endsWith("==") ? 2 : chunk.data.endsWith("=") ? 1 : 0);
      if (
        length <= 0 ||
        offset + length > total ||
        total > MAX_STORED_FILE_WORK_BYTES ||
        total !== chunk.bytes ||
        chunk.sha256 !== sha256
      )
        throw new Error("Copy changed during transfer");
      await client.sync(target, {
        kind: "write",
        environmentId,
        threadId,
        origin,
        offset,
        sha256,
        data: chunk.data,
      });
      offset += length;
    } while (offset < total);
  }
  const receipt = await client.sync(target, input);
  if (receipt.owner !== origin.owner || receipt.received !== copy.copyId)
    throw new Error("Missing storage receipt");
}

// Retry from the keepers' durable state. The browser never has to store a conversation or bundle.
export async function syncThreadStorage(
  machines: ReadonlyArray<StorageMachine>,
  client: StorageClient,
) {
  const failed = new Set<EnvironmentId>();
  const entries = machines.flatMap(({ id, owner, state, pending }) =>
    state.copies.flatMap((copy) =>
      copy.origin?.owner === owner
        ? [{ id, copy, origin: copy.origin, pending: pending?.includes(copy.environmentId) }]
        : [],
    ),
  );
  const notices = machines.flatMap(({ owner, state }) =>
    (state.confirmedDeletions ?? []).filter((note) => note.origin.owner === owner),
  );
  for (const { id, copy, origin } of entries) {
    const { environmentId, threadId } = copy;
    if (
      notices.some(
        (note) =>
          note.environmentId === environmentId &&
          note.threadId === threadId &&
          note.origin.owner === origin.owner &&
          note.origin.sandboxId === origin.sandboxId,
      )
    ) {
      await client
        .sync(id, { kind: "delete", origin, environmentId, threadId })
        .catch(() => failed.add(id));
    }
  }
  for (const starter of machines) {
    const target = machines.find((m) => m.id === starter.target && m.owner === starter.owner);
    if (!target) continue;
    for (const { environmentId, threadId } of starter.threads) {
      const matches = (ref: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
      }) => ref.environmentId === environmentId && ref.threadId === threadId;
      const account = machines.filter((m) => m.owner === starter.owner);
      if (account.some((m) => m.state.deleted?.some(matches))) continue;
      if (target.pending?.includes(environmentId)) {
        failed.add(target.id);
        continue;
      }
      const candidates = entries.filter(
        (entry) => matches(entry.copy) && entry.origin.owner === starter.owner,
      );
      const keepers = candidates.filter((entry) => !entry.pending);
      const source = keepers
        .filter(({ copy }) => copy.isReadable !== false)
        .sort(
          (a, b) =>
            b.copy.savedAt.localeCompare(a.copy.savedAt) ||
            (b.copy.work.savedAt ?? "").localeCompare(a.copy.work.savedAt ?? "") ||
            Number(!!b.copy.previousWork) +
              Number(!!b.copy.previousConversation) -
              Number(!!a.copy.previousWork) -
              Number(!!a.copy.previousConversation),
        )[0];
      // Confirming an older conversation can replace a settlement recorded before its copy arrived.
      if (
        !source ||
        candidates.some(
          (entry) =>
            entry.origin.sandboxId !== source.origin.sandboxId ||
            (entry.pending &&
              entry.copy.copyId !== source.copy.copyId &&
              entry.copy.savedAt >= source.copy.savedAt),
        )
      ) {
        if (account.some((machine) => machine.state.copies.some(matches))) failed.add(target.id);
        continue;
      }
      const { origin } = source;
      const held = keepers.find((entry) => entry.id === target.id)?.copy;
      let current = source.copy;
      let conversation = source.copy;
      if (held?.isReadable === false && held.savedAt >= current.savedAt) {
        const intact = keepers.find(
          ({ copy }) => copy.isReadable !== false && copy.copyId === held.copyId,
        );
        if (!intact) {
          failed.add(target.id);
          continue;
        }
        // Only the bytes come from the earlier stop. All metadata stays at the newer stop.
        current = { ...held, isReadable: true };
        conversation = intact.copy;
      }
      const copy = recoverableCopy(
        current,
        keepers.map((entry) => entry.copy),
      );
      const ref = { origin, environmentId, threadId };
      const settlement = account
        .flatMap(
          (m) =>
            m.state.settlements?.filter(
              (change) => matches(change) && change.copyId === copy.copyId,
            ) ?? [],
        )
        .sort((a, b) => b.at.localeCompare(a.at))[0];
      try {
        if (
          !held ||
          kinds.some((kind) => {
            const file = storedFile(copy, kind);
            return file && !matchesFile(storedFile(held, kind), file);
          })
        ) {
          await relay(
            client,
            keepers.map(({ id, copy }) => ({ hostId: id, copy })),
            target.id,
            {
              kind: "confirm",
              ...ref,
              copy,
              ...(settlement && { settlement }),
            },
            conversation,
          );
        }
      } catch {
        failed.add(target.id);
        continue;
      }
      for (const keeper of keepers) {
        const id = keeper.id;
        const state = account.find((machine) => machine.id === id)!.state;
        try {
          if (keeper.copy.storageHost !== target.id)
            await client.sync(id, { kind: "adopt", ...ref, storageHost: target.id });
          if (
            settlement &&
            keeper.copy.copyId === copy.copyId &&
            settlement.at > (state.settlements?.find(matches)?.at ?? "")
          )
            await client.sync(id, { kind: "settle", ...ref, settlement });
        } catch {
          failed.add(id);
        }
      }
    }
  }
  return failed;
}
