import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import { BoatThreadBranchError } from "@t3tools/contracts/boat/threadBranch";
import type { BoatGetThreadWorkResult } from "@t3tools/contracts/boat/threadBranch";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ExecutionEnvironmentDescriptor,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import { transferResult } from "@t3tools/shared/boat/transfer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { MachineSleep } from "../connection/model.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { runEnvironmentRpcCommand } from "../state/runtime.ts";
import type { EnvironmentProject } from "../state/shell.ts";
import { projectMachine, runMachineTransfer } from "./machineTransfer.ts";
import type { CloudThreadCopy, OpenThreadCopy } from "./threadCopies.ts";
import {
  hasAllWork,
  hasLargeWork,
  isVmFailure,
  type LiveThreadWork,
  liveThreadWork,
  olderWorkText,
  resultMode,
  resultTargets,
  type ShownThreadWork,
  type ThreadBranch,
  type ThreadWorkSource,
  type ThreadWorkTarget,
  threadWorkTargets,
} from "./threadWork.ts";
import { terminalProblem } from "./transferTerminal.ts";

const isBranchError = Schema.is(BoatThreadBranchError);

/** Above this the user says first whether to download it. */
const ASK_ABOVE_BYTES = 1024 ** 3;

/** What the VM has ready for one try, for up to 10 minutes. */
type PreparedWork = BoatGetThreadWorkResult & {
  readonly ticket: NonNullable<BoatGetThreadWorkResult["ticket"]>;
};

/**
 * What came of the last press of the button. A fetch wakes the VM, and what is known of the work
 * changes meanwhile. `shown` keeps the button and its panel there until the user closes the panel.
 */
export type BranchAttempt =
  | { readonly state: "idle" }
  | {
      readonly state: "preparing" | "downloading" | "done" | "nothing";
      readonly shown: ShownThreadWork;
    }
  | {
      /** Whether to download that much. */
      readonly state: "asking";
      readonly shown: ShownThreadWork;
      readonly target: BranchTarget;
      readonly prepared: PreparedWork;
    }
  | {
      readonly state: "failed";
      readonly shown: ShownThreadWork;
      readonly error: unknown;
      readonly fromCopy: boolean;
    };

export interface BranchTarget extends ThreadWorkTarget {
  readonly key: string;
  /** Null when this client has no name for it. */
  readonly machine: string | null;
  /** The project and its machine, as the user knows them. With the folder where two are the same. */
  readonly place: string;
  /** The copy on this machine, or null for a direct fetch. */
  readonly copy: BoatThreadCopy | null;
}

/** The shortest ends of the paths that tell them apart. */
function pathEnds(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  const parts = paths.map((path) => path.split(/[\\/]/).filter((part) => part !== ""));
  const longest = Math.max(...parts.map(({ length }) => length));
  for (let count = 1; count < longest; count++) {
    const ends = parts.map((path) => path.slice(-count).join("/"));
    if (new Set(ends).size === ends.length) return ends;
  }
  return paths;
}

/**
 * Where a branch of the work can go, and what it is made from. With `source` that is every connected
 * checkout, and a machine whose copy has all of the work uses that. Without it, or after the VM
 * failed, only copies are left.
 */
export function branchPlan(input: {
  readonly shown: ShownThreadWork;
  /** Null when the VM cannot hand over the work. */
  readonly source: ThreadWorkSource | null;
  readonly newestCopy: BoatThreadCopy | null;
  readonly kept: ReadonlyArray<CloudThreadCopy>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly machines: ReadonlyMap<
    EnvironmentId,
    { readonly label: string; readonly isConnected: boolean }
  >;
  readonly branch: ThreadBranch | null;
  readonly attempt: BranchAttempt;
  /** The key of the target that the user chose. */
  readonly picked: string | null;
}) {
  const { attempt, branch, kept, machines, newestCopy, projects, shown, source } = input;
  const isConnected = (id: EnvironmentId) => machines.get(id)?.isConnected === true;
  const latest =
    "copyId" in shown ? shown : newestCopy?.threadId === shown.threadId ? newestCopy : null;
  const copies = latest ? threadWorkTargets(kept, projects, latest) : [];
  const isFallback =
    attempt.state === "failed" &&
    !attempt.fromCopy &&
    isVmFailure(attempt.error) &&
    copies.length > 0;
  const refusedCopy =
    attempt.state === "failed" &&
    attempt.fromCopy &&
    isBranchError(attempt.error) &&
    ["not-accepted", "not-here-yet", "checkout-behind"].includes(attempt.error.failure.reason);
  const fetches = source !== null && !isFallback;
  const keyOf = ({ hostId, project }: ThreadWorkTarget) => `${hostId}:${project?.id ?? ""}`;
  const withCopy = new Map(copies.map((target) => [keyOf(target), target.copy]));
  const found = fetches
    ? resultTargets(source, projects, new Set([...machines.keys()].filter(isConnected)))
    : copies;
  const placed = found.map((target): BranchTarget => {
    const machine = machines.get(target.hostId)?.label ?? null;
    const place = !target.project
      ? (machine ?? target.hostId)
      : machine === null
        ? target.project.title
        : `${target.project.title} · ${machine}`;
    const key = keyOf(target);
    const held = withCopy.get(key);
    const complete =
      !refusedCopy &&
      "copyId" in shown &&
      shown.freshness === "current" &&
      held?.copyId === shown.copyId &&
      held.freshness === "current" &&
      held.savedAt === shown.savedAt &&
      !hasLargeWork(shown.work) &&
      held.work.state === "saved" &&
      !hasLargeWork(held.work) &&
      !!held.work.fingerprint &&
      held.work.fingerprint === shown.work.fingerprint;
    const copy = !fetches || complete ? (held ?? null) : null;
    return { ...target, key, machine, place, copy };
  });
  const targets = placed.map((target) => {
    const same = placed.filter(({ place }) => place === target.place);
    if (same.length === 1 || !target.project) return target;
    const end = pathEnds(same.map(({ project }) => project?.workspaceRoot ?? ""))[
      same.indexOf(target)
    ];
    return { ...target, place: `${target.place} · ${end}` };
  });
  const isComplete = hasAllWork(branch, shown);
  const target =
    (attempt.state === "asking" ? attempt.target : undefined) ??
    targets.find(({ key }) => key === input.picked) ??
    (isComplete ? targets.find(({ place }) => place === branch?.place) : undefined) ??
    targets[0];
  const copy = target?.copy ?? null;
  const home =
    source && source.source !== "empty" && (source.projectEnvironmentId ?? source.starterId);
  const isAtHome = (candidate: ThreadWorkTarget) =>
    candidate.hostId === home && candidate.project?.id === source?.projectId;
  const homeMachine = home && machines.get(home);
  return {
    copy,
    /** Whether the selected copy can predate the work shown. */
    isFallback:
      isFallback ||
      (copy !== null && (copy.copyId !== latest?.copyId || copy.savedAt !== latest.savedAt)),
    /** Whether the copy can lack work, and no other way is left. */
    isOlder: copy !== null && olderWorkText(copy, "") !== null,
    /** Whether `target` gets the work from the VM. */
    fetches: fetches && target?.copy === null,
    isComplete,
    targets,
    target,
    /** The machine of the original project while it is not connected. */
    away: fetches && homeMachine && !homeMachine.isConnected ? homeMachine.label : null,
    /** Whether the original project is gone, or this client does not know its machine. */
    isHomeless:
      fetches &&
      source?.source !== "empty" &&
      !(homeMachine && !homeMachine.isConnected) &&
      !targets.some(isAtHome),
  };
}

/**
 * Makes a branch of a thread's work in `target`, and tells `setAttempt` how that goes. Above 1 GB it
 * stops at a question, and `agreed` goes on from there.
 */
export const makeThreadBranch = Effect.fn("Boat.makeThreadBranch")(function* (input: {
  readonly shown: ShownThreadWork;
  readonly source: ThreadWorkSource | null;
  readonly target: BranchTarget;
  readonly environment: ExecutionEnvironmentDescriptor | undefined;
  readonly session: AuthSessionState | null;
  readonly homeCwd?: string | undefined;
  readonly agreed?: PreparedWork;
  readonly setAttempt: (attempt: BranchAttempt) => void;
}) {
  const { agreed, setAttempt, shown, source, target } = input;
  const { environmentId, threadId } = shown;
  const { hostId, place, project } = target;
  const fail = (reason: "network" | "terminal-denied" | "path-too-long" | "terminal-unavailable") =>
    new BoatThreadBranchError({ failure: { reason } });

  let latest = shown;
  const fetch = Effect.fnUntraced(function* (source: ThreadWorkSource) {
    const { repository, starterId } = source;
    const isStarter = hostId === starterId;
    const mode = resultMode(source);
    const machine = projectMachine(
      project ?? (input.homeCwd ? { workspaceRoot: input.homeCwd } : null),
      input.environment,
      input.session,
    );
    if (!isStarter) {
      if (typeof machine === "string")
        return yield* fail(machine === "permission" ? "terminal-denied" : "network");
      const problem = terminalProblem(machine);
      if (problem) return yield* fail(problem);
    }
    const prepared =
      agreed ??
      (yield* runEnvironmentRpcCommand(starterId, BOAT_WS_METHODS.getThreadWork, {
        environmentId,
        threadId,
        repository,
        mode,
        ...(isStarter &&
          (project ? { destinationProjectId: project.id } : { destinationHome: true as const })),
      }));
    const { savedAt, ticket, work } = prepared;
    if (ticket === null) {
      setAttempt({ state: "nothing", shown: { ...shown, work } });
      return null;
    }
    if (!agreed && ticket.bytes > ASK_ABOVE_BYTES) {
      setAttempt({ state: "asking", shown, target, prepared: { ...prepared, ticket } });
      return null;
    }
    setAttempt({ state: "downloading", shown });
    const { tryId } = ticket;
    const branch =
      isStarter || typeof machine === "string"
        ? yield* runEnvironmentRpcCommand(starterId, BOAT_WS_METHODS.takeThreadWork, { tryId })
        : transferResult(
            yield* runMachineTransfer(hostId, {
              threadId,
              tryId,
              cwd: machine.cwd,
              os: machine.os,
              serverVersion: machine.serverVersion,
              action: { ...ticket, mode, inHome: project === null },
            }),
          );
    if (isBranchError(branch)) return yield* branch;
    if ("folder" in branch) {
      latest = {
        environmentId,
        threadId,
        repository,
        source: source.source,
        disk: "kept",
        savedAt: null,
        work,
        endedAt: prepared.endedAt,
      };
    }
    const fingerprint = work.resultFingerprint ?? work.fingerprint;
    return { ...branch, savedAt, ...(fingerprint && { fingerprint }) };
  });

  const useCopy = project
    ? runEnvironmentRpcCommand(hostId, BOAT_WS_METHODS.createThreadBranch, {
        environmentId,
        threadId,
        projectId: project.id,
        ...(source &&
          target.copy?.work.fingerprint && { expectedFingerprint: target.copy.work.fingerprint }),
      })
    : Effect.fail(fail("network"));

  setAttempt({ state: "preparing", shown });
  const fromCopy = source === null || target.copy !== null;
  const made = yield* Effect.gen(function* () {
    return fromCopy ? yield* useCopy : yield* fetch(source);
  }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => setAttempt({ state: "failed", shown, error, fromCopy })),
    ),
    Effect.onInterrupt(() => Effect.sync(() => setAttempt({ state: "idle" }))),
  );
  if (made === null) return null;
  setAttempt({ state: "done", shown: latest });
  return { ...made, threadId, place } satisfies ThreadBranch;
});

/** What is known of the work of a cloud thread, and how the last try to get it went. */
export function createThreadWorkAtoms(input: {
  readonly starterIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  /** Null while the machine is not connected. */
  readonly cloudAtom: (hostId: EnvironmentId) => Atom.Atom<Pick<BoatCloudState, "sources"> | null>;
  readonly descriptorAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ExecutionEnvironmentDescriptor | null>;
  readonly isGoneAtom: (threadKey: string) => Atom.Atom<boolean>;
  readonly isConnectedAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly powerAtom: (environmentId: EnvironmentId) => Atom.Atom<MachineSleep["power"] | null>;
  readonly copyAtom: (environmentId: EnvironmentId) => Atom.Atom<CloudThreadCopy | null>;
  /** Whether a machine may still list copies. */
  readonly awaitsCopiesAtom: Atom.Atom<boolean>;
  readonly openCopyAtom: (ref: ScopedThreadRef) => Atom.Atom<OpenThreadCopy | null>;
  /** What the running VM says of its checkout. Null while a turn runs. */
  readonly answerAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<LiveThreadWork, "endedAt" | "work"> | null>;
  readonly shownCopyAtom: (ref: ScopedThreadRef) => Atom.Atom<BoatThreadCopy | null>;
}) {
  const attemptAtom = Atom.family((_threadId: ThreadId) =>
    Atom.make<BranchAttempt>({ state: "idle" }).pipe(Atom.keepAlive),
  );
  const sourceAtom = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key);
    return Atom.make((get): ThreadWorkSource | null => {
      if (ref === null || get(input.isGoneAtom(key))) return null;
      const vm = get(input.descriptorAtom(ref.environmentId));
      if (vm && !vm.capabilities.boatThreadResults) return null;
      for (const starterId of get(input.starterIdsAtom)) {
        const source = get(input.cloudAtom(starterId))?.sources?.find(
          ({ environmentId, threadId }) =>
            environmentId === ref.environmentId && threadId === ref.threadId,
        );
        if (source?.source === "files" || source?.source === "empty") {
          if (
            resultMode(source) === "folder" &&
            !get(input.descriptorAtom(starterId))?.capabilities.boatFolderResults
          )
            return { ...source, repository: "", starterId, canDownload: false };
          return { ...source, repository: "", starterId };
        }
        if (source?.source === "github" && source.repository) {
          return { ...source, repository: source.repository, starterId };
        }
      }
      return null;
    });
  });
  const liveAtom = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key);
    return Atom.make((get) => {
      const source = get(sourceAtom(key));
      if (ref === null || source === null) return null;
      const { environmentId } = ref;
      const isConnected = get(input.isConnectedAtom(environmentId));
      const power = get(input.powerAtom(environmentId));
      return liveThreadWork({
        source,
        isConnected,
        copy: get(input.copyAtom(environmentId))?.copy ?? null,
        isOutdated: get(input.openCopyAtom(ref))?.isOutdated === true,
        // Boat can take minutes to stop a VM, and the app already calls it asleep.
        isAsleep: (power === "asleep" || power === "stopping") && !get(input.awaitsCopiesAtom),
        answer: isConnected ? get(input.answerAtom(ref)) : null,
      });
    });
  });
  const shownAtom = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key);
    return Atom.make((get): ShownThreadWork | null => {
      if (ref === null) return null;
      const attempt = get(attemptAtom(ref.threadId));
      const current = get(input.shownCopyAtom(ref)) ?? get(liveAtom(key));
      if (attempt.state === "idle") return current;
      if (attempt.state === "done" && !current?.work)
        return get(input.isConnectedAtom(ref.environmentId)) ? current : attempt.shown;
      return current ?? attempt.shown;
    });
  });
  // Without the rest of the object, because the key of one with a `projectId` names the project.
  const keyOf = ({ environmentId, threadId }: ScopedThreadRef) =>
    scopedThreadKey({ environmentId, threadId });
  return {
    attemptAtom,
    /** The work that the VM can hand over, while no copy at home tells of it. */
    liveAtom: (ref: ScopedThreadRef) => liveAtom(keyOf(ref)),
    /** What to tell of the work. Null when there is none. */
    shownAtom: (ref: ScopedThreadRef) => shownAtom(keyOf(ref)),
    /** Where the thread came from. `canFetchWork` tells whether its VM can hand over the work. */
    sourceAtom: (ref: ScopedThreadRef) => sourceAtom(keyOf(ref)),
  };
}
