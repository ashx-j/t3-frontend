import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatProblem } from "@t3tools/contracts/boat/account";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadResult,
  type BoatThreadLosses,
} from "@t3tools/contracts/boat/threadDelete";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/index.ts";
import { boatProblemText } from "../state/boat.ts";
import { askedLongAgoAt, isNewerThanCopy } from "./threadCopies.ts";
import { threadVmErrorText } from "./threadSends.ts";
import { HOST_PROBLEMS } from "./threadVmSleep.ts";
import {
  type ShownThreadWork,
  type ThreadWorkSource,
  branchAmount,
  leftOutText,
  namedLeftOut,
  threadWorkAmount,
} from "./threadWork.ts";

const isDeleteError = Schema.is(BoatDeleteThreadError);
const isThreadVmError = Schema.is(BoatThreadVmError);

/** What exists nowhere else and goes with a cloud thread. */
export interface ThreadLosses {
  readonly work: BoatThreadWork | null;
  readonly retained?: { readonly current: string | null; readonly earlier: string | null };
  /** Null when there are some, and nobody knows how many. */
  readonly otherThreads: number | null;
  /** Whether there can be more than that. */
  readonly isUncertain: boolean;
}

export const NO_LOSSES: ThreadLosses = { work: null, otherThreads: 0, isUncertain: false };

/** What this client knows of a VM besides its copy. */
export interface SeenOfVm {
  /** How many other threads this client saw on it. */
  readonly otherThreads: number;
  /** The thread as this client saw it on the VM. */
  readonly row: OrchestrationV2ThreadShell | null;
  readonly isAwake: boolean;
  /** Whether the VM came back on a disk without the thread. */
  readonly isLost: boolean;
  /** When the user's machines last heard from Boat what the VM does. */
  readonly askedAt: string | null;
}

function retainedWork(copy: BoatThreadCopy | null) {
  const current = copy?.workHash ?? copy?.work.savedAt ?? null;
  const earlier = copy?.previousWork?.sha256 ?? null;
  return current || earlier ? { retained: { current, earlier } } : {};
}

/** For a VM that nobody can ask. */
export function lossesOfCopy(
  copy: BoatThreadCopy | null,
  { askedAt, isAwake, isLost, otherThreads, row }: SeenOfVm,
  now: number,
): ThreadLosses {
  if (copy === null) return unknownLosses(otherThreads);
  const { disk, freshness, missing, work } = copy;
  // A VM without the thread saves no copy of it, so after a current one the thread is back.
  const isStillLost = isLost && freshness !== "current";
  if (isStillLost || disk !== "kept") {
    // The rest went with the disk. What came home goes now.
    const known = { ...NO_LOSSES, ...retainedWork(copy), otherThreads: isLost ? otherThreads : 0 };
    return work.savedAt === null
      ? known
      : { ...known, work: { ...work, state: "saved", leftOut: [] } };
  }
  const mayHaveGoneOn =
    freshness !== "current" ||
    isAwake ||
    askedAt === null ||
    now >= askedLongAgoAt(askedAt) ||
    (row !== null && isNewerThanCopy(row, copy));
  const hasOthers = missing.includes("other-threads");
  return {
    work,
    ...retainedWork(copy),
    otherThreads: otherThreads > 0 ? otherThreads : hasOthers ? null : 0,
    isUncertain: mayHaveGoneOn || work.state === "unreadable",
  };
}

/** Whether a message is certain not to be on the VM, so that nothing of it can be there. */
export function neverArrived({ state }: BoatThreadSend): boolean {
  if (state.phase !== "failed") return state.phase === "waiting";
  const { reason } = state.failure;
  return reason === "refused" || reason === "model-unavailable" || reason === "agent-unavailable";
}

const unknownLosses = (otherThreads: number): ThreadLosses => ({
  work: null,
  otherThreads,
  isUncertain: true,
});

/**
 * What a VM that runs says itself. Null when it gave no answer. Of a thread that it lost, it only knows
 * the other threads, so `lost` has what this client knows from the copy. The VM answers once, so
 * `listedOthers` has those that started since.
 */
export function lossesOfVm(
  answer: BoatThreadLosses | null,
  listedOthers: number,
  lost: ThreadLosses | null = null,
  copy: BoatThreadCopy | null = null,
): ThreadLosses {
  if (answer === null) return { ...(lost ?? unknownLosses(listedOthers)), isUncertain: true };
  const otherThreads = Math.max(answer.otherThreads, listedOthers);
  if (lost !== null) return { ...lost, otherThreads };
  const { threadId, work } = answer;
  return {
    work,
    ...retainedWork(copy),
    otherThreads,
    isUncertain: threadId === null || work === null || work.state === "unreadable",
  };
}

/** During a turn only the delete question asks the VM for a fresh count. */
export function workForDelete(
  shown: ShownThreadWork | null,
  losses: ThreadLosses | null,
  live: ThreadWorkSource | null,
): ShownThreadWork | null {
  if (!losses?.work) return shown?.work === null ? shown : null;
  if (live) return { ...live, disk: "kept", savedAt: null, endedAt: null, work: losses.work };
  return shown && { ...shown, work: losses.work };
}

/** Whether the user has to hear of something before the delete. */
export const hasLosses = ({ isUncertain, otherThreads, work, retained }: ThreadLosses) =>
  isUncertain ||
  retained !== undefined ||
  otherThreads !== 0 ||
  (work !== null &&
    (work.savedAt !== null ||
      work.state !== "none" ||
      threadWorkAmount(work) !== null ||
      !!work.folderRepositories?.length));

/** An empty list still identifies a plain folder when the client cannot see file names. */
export function fileLossPaths({ work }: ThreadLosses) {
  return work?.leftOut.find(({ reason }) => reason === "files")?.paths ?? null;
}

/** What a branch cannot save, one line for each kind. */
export function otherLossTexts(
  { otherThreads, work }: ThreadLosses,
  resolve: M = mSource,
): ReadonlyArray<string> {
  return [
    ...(work === null ? [] : namedLeftOut(work).map((entry) => leftOutText(entry, resolve))),
    ...(otherThreads === null
      ? [resolve(msg("Other threads"))]
      : otherThreads === 0
        ? []
        : [
            resolve(
              msg`${plural(
                { count: otherThreads },
                {
                  one: part`${{ count: otherThreads }} other thread`,
                  other: part`${{ count: otherThreads }} other threads`,
                },
              )}`,
            ),
          ]),
  ];
}

/** The commits and changes. Null when there are none. */
export function workLossText({ work }: ThreadLosses, resolve: M = mSource): string | null {
  if (work === null || work.state === "none") return null;
  // Then only an earlier version at home can tell of any.
  if (work.state === "unreadable" && work.savedAt === null) return null;
  return branchAmount(work, resolve) ?? resolve(msg("Work that is not on GitHub"));
}

type Answer<A> =
  | { readonly _tag: "Success"; readonly value: A }
  | { readonly _tag: "Failure"; readonly error: unknown };

/** Why one of the user's machines did not delete the VM. The error is null when it is not connected. */
export interface VmDeleteProblem {
  readonly hostId: EnvironmentId;
  readonly error: unknown;
}

export type VmDelete =
  | {
      readonly _tag: "Deleted";
      readonly result: BoatDeleteThreadResult;
      /** The machines that dropped the thread with it. */
      readonly doneOn: ReadonlyArray<EnvironmentId>;
      /** Those that nobody could ask, although they can still have a VM that was kept. */
      readonly unasked: ReadonlyArray<EnvironmentId>;
    }
  | {
      readonly _tag: "Failed";
      readonly problems: ReadonlyArray<VmDeleteProblem>;
      /** Whether only the user can change that, so that they need a way to leave the VM behind. */
      readonly isBlocked: boolean;
    };

/** From the delete, or from the question before it whether the machine has the VM. */
const boatProblemOf = (error: unknown): BoatProblem | null =>
  (isDeleteError(error) || isThreadVmError(error)) && error.failure.reason === "boat"
    ? error.failure.problem
    : null;

/** Whether another machine, with its own key and network, could do better. */
function liesWithHost(error: unknown): boolean {
  const problem = boatProblemOf(error);
  return problem === null ? !isDeleteError(error) : HOST_PROBLEMS.has(problem.reason);
}

interface VmDeleteOptions {
  /** Whether the thread stays when the machine's key may not delete the VM. */
  readonly onlyWithVm: boolean;
}

/**
 * Deletes a VM through the machine whose Boat account has it. A machine forgets the thread also when it
 * finds no VM, so with several of them each one first says whether it has the VM. If none could delete
 * it, the thread only goes when every machine was asked. `blocked` has those that cannot be asked now.
 */
export async function deleteThroughHosts(input: {
  readonly hosts: ReadonlyArray<EnvironmentId>;
  readonly blocked: ReadonlyArray<VmDeleteProblem>;
  readonly findOn: (hostId: EnvironmentId) => Promise<Answer<boolean>>;
  readonly deleteOn: (
    hostId: EnvironmentId,
    options: VmDeleteOptions,
  ) => Promise<Answer<BoatDeleteThreadResult>>;
}): Promise<VmDelete> {
  const { blocked, deleteOn, findOn } = input;
  let { hosts } = input;
  let unasked = blocked;
  const failed = (problems: ReadonlyArray<VmDeleteProblem>): VmDelete => ({
    _tag: "Failed",
    problems,
    isBlocked: problems.every(
      (problem) => blocked.includes(problem) || needsOtherKey(problem.error),
    ),
  });
  if (hosts.length + blocked.length > 1) {
    const answers = await Promise.all(
      hosts.map(async (hostId) => ({ hostId, answer: await findOn(hostId) })),
    );
    const owners = answers.flatMap(({ answer, hostId }) =>
      answer._tag === "Success" && answer.value ? [hostId] : [],
    );
    unasked = [
      ...blocked,
      ...answers.flatMap(({ answer, hostId }) =>
        answer._tag === "Failure" ? [{ hostId, error: answer.error }] : [],
      ),
    ];
    if (owners.length > 0) hosts = owners;
    else if (unasked.length > 0) return failed(unasked);
  }
  const deleted = (result: BoatDeleteThreadResult): VmDelete => ({
    _tag: "Deleted",
    result,
    doneOn,
    unasked: result.vm === "kept" ? unasked.map(({ hostId }) => hostId) : [],
  });
  const doneOn: Array<EnvironmentId> = [];
  const problems: Array<VmDeleteProblem> = [];
  let result: BoatDeleteThreadResult | null = null;
  for (const hostId of hosts) {
    const answer = await deleteOn(hostId, { onlyWithVm: unasked.length > 0 });
    if (answer._tag === "Failure") {
      if (!liesWithHost(answer.error)) return failed([{ hostId, error: answer.error }]);
      problems.push({ hostId, error: answer.error });
      continue;
    }
    doneOn.push(hostId);
    if (result === null || answer.value.vm !== "not-found") result = answer.value;
    if (answer.value.vm === "deleted" || answer.value.keptBecause === "not-certain") {
      return deleted(result);
    }
  }
  const isRefused =
    result?.keptBecause === "key-not-allowed" ||
    problems.some(({ error }) => boatProblemOf(error)?.reason === "key-not-allowed");
  if (isRefused && unasked.length > 0) return failed(unasked);
  return result !== null && (problems.length === 0 || result.vm === "kept")
    ? deleted(result)
    : failed(problems);
}

/**
 * Whether the VM was made for this thread. The server that deletes the VM decides. Without its answer
 * it is the thread that this client knows from the copy or the send, or else the oldest in the list.
 */
export async function ownsVm(input: {
  readonly threadId: ThreadId;
  readonly known: ThreadId | null;
  readonly listed: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "createdAt">>;
  readonly readOwner: (oldestThreadId: ThreadId) => Promise<ThreadId | null>;
}): Promise<boolean> {
  const { known, listed, readOwner, threadId } = input;
  const [oldest] = [...listed].sort(
    (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
  );
  const oldestThreadId = oldest?.id ?? threadId;
  return ((await readOwner(oldestThreadId)) ?? known ?? oldestThreadId) === threadId;
}

/** Whether the user would first have to give a machine another key. */
function needsOtherKey(error: unknown): boolean {
  const reason = boatProblemOf(error)?.reason;
  return (
    reason === "key-missing" ||
    reason === "key-unreadable" ||
    reason === "key-refused" ||
    reason === "key-not-allowed"
  );
}

/** Whether the same call can work later without the user doing something. */
export function canPassLater(error: unknown): boolean {
  const reason = boatProblemOf(error)?.reason;
  return (
    !isDeleteError(error) ||
    reason === "unreachable" ||
    reason === "unexpected-answer" ||
    reason === "limit-reached"
  );
}

export function threadDeleteErrorText(error: unknown, resolve: M = mSource): string {
  if (isThreadVmError(error)) return threadVmErrorText(error, resolve);
  if (!isDeleteError(error)) {
    return thrownErrorMessage(error, resolve) ?? resolve(msg("Your machine did not answer."));
  }
  const { failure } = error;
  switch (failure.reason) {
    case "boat":
      return boatProblemText(failure.problem, resolve);
    case "other-thread":
      return resolve(
        msg(
          "Your machine still has the cloud machine down for another thread. Try again once it has slept.",
        ),
      );
    case "not-saved":
      return resolve(msg("Your machine could not write to its disk."));
    case "unknown":
      return resolve(msg("The thread could not be deleted."));
  }
}

/** What each machine said. `nameOf` gives null when the user has only one. */
export function vmDeleteProblemsText(
  problems: ReadonlyArray<VmDeleteProblem>,
  nameOf: (hostId: EnvironmentId) => string | null,
  resolve: M = mSource,
): string {
  const texts = problems.map(({ error, hostId }) => {
    const machine = nameOf(hostId);
    if (error === null) {
      return machine === null
        ? resolve(msg("Connect to one of your machines first."))
        : resolve(
            msg`${{ machine }} is not connected, and the cloud machine can be in its Boat account.`,
          );
    }
    const text = threadDeleteErrorText(error, resolve);
    return machine === null ? text : `${machine}: ${text}`;
  });
  return texts.join(" ");
}

/** Why the VM is still in the user's Boat account. */
export const keptVmText = ({ keptBecause }: BoatDeleteThreadResult, resolve: M = mSource): string =>
  keptBecause === "key-not-allowed"
    ? resolve(msg("Another Boat API key made it, and only that key can delete it here."))
    : resolve(msg("T3 Code is not certain that it belongs to this thread."));
