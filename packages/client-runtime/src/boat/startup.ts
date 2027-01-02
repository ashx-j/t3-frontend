import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import type { BoatThreadSend, BoatThreadSendFailure } from "@t3tools/contracts/boat/threadSend";
import type { BoatThreadVm } from "@t3tools/contracts/boat/threadVm";
import { formatBytes } from "@t3tools/shared/formatBytes";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { sameData } from "../state/sameData.ts";
import type { LocalWorkChoice } from "./cloudDraft.ts";
import { hasLocalWork, localWorkText } from "./localWork.ts";
import { type CloudThreadSend, repositoryName } from "./threadSends.ts";

export type CloudStepId = "vm" | "pack" | "clone" | "files" | "send" | "connect";
export type CloudStepStatus = "pending" | "running" | "done" | "skipped" | "failed";
type VmPhase = BoatThreadVm["state"]["phase"];

export interface CloudStep {
  readonly id: CloudStepId;
  readonly status: CloudStepStatus;
  /** On the starter's clock. Null when this client did not see it happen. */
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/** A message that leaves the composer, or a thread that starts to move, until the starter has it. */
export interface CloudHandOver {
  /** The thread of a message, or the id of a move. */
  readonly id: string;
  readonly starterId: EnvironmentId;
  readonly startedAt: string;
  readonly isMove: boolean;
  readonly source: "github" | "empty" | "files";
  readonly repositoryUrl: string | null;
  /** Null when the starter packs nothing. The work is null when the checkout could not be read. */
  readonly packs: {
    readonly work: BoatLocalWork | null;
    readonly choice: LocalWorkChoice;
  } | null;
  /** The other machine that the files come from. */
  readonly filesFrom: EnvironmentId | null;
  /** Until the starter has it. */
  readonly isPacking: boolean;
}

/** How a cloud thread gets from the user's Send to its agent, whichever side knows it so far. */
export interface CloudStartup {
  readonly id: string;
  readonly starterId: EnvironmentId;
  readonly startedAt: string;
  readonly isMove: boolean;
  readonly steps: ReadonlyArray<CloudStep>;
  readonly packs: CloudHandOver["packs"];
  /** Where the files of the "files" step come from. */
  readonly filesFrom: EnvironmentId;
  readonly transfer: BoatThreadSend["transfer"];
  /** Null for a send whose project the caller has to look up. */
  readonly repositoryUrl: string | null;
  /** Whether T3 Code on the VM makes a worktree after these steps. */
  readonly hasWorktree: boolean;
  /** Null until the starter has the message. */
  readonly state: BoatThreadSend["state"] | null;
}

/** Keeps a hand-over until the machine has delivered it, because its list drops a sent one later. */
export function beginHandOver<HandOver extends CloudHandOver>(
  registry: AtomRegistry.AtomRegistry,
  handOverAtom: Atom.Writable<HandOver | null>,
  sendAtom: Atom.Atom<CloudThreadSend | null>,
  handOver: HandOver,
) {
  registry.set(handOverAtom, handOver);
  const stop = registry.subscribe(sendAtom, (entry) => {
    const { id, startedAt } = registry.get(handOverAtom) ?? {};
    const isCurrent = id === handOver.id && startedAt === handOver.startedAt;
    const isSent = entry?.send.state.phase === "sent" && startupId(entry.send) === id;
    if (isCurrent && !isSent) return;
    stop();
    if (isCurrent) registry.set(handOverAtom, null);
  });
}

type Progress = Pick<CloudStep, "id" | "status">;

const startupId = ({ original, threadId }: BoatThreadSend) => original?.handoffId ?? threadId;

const isUp = (vm: VmPhase | null) => vm === "cloning" || vm === "ready";

/** The step that a failure names. Null for a reason that can come up at several of them. */
function failedStep(
  { source = "github", transfer }: BoatThreadSend,
  failure: BoatThreadSendFailure,
): CloudStepId | null {
  switch (failure.reason) {
    case "project-failed":
      return source === "github" ? "clone" : transfer ? "files" : "vm";
    case "refused":
      return failure.transferProblem === undefined ? null : "files";
    case "model-unavailable":
    case "agent-unavailable":
    case "no-answer":
      return "send";
    case "project-not-on-github":
    case "template-missing":
    case "template-outdated":
    case "vm-failed":
      return "vm";
    case "boat":
    case "project-not-found":
    case "timed-out":
    case "unknown":
      return null;
  }
}

/** One step is always under way while the startup is. */
function withRunningStep(steps: ReadonlyArray<Progress>): ReadonlyArray<Progress> {
  if (steps.some(({ status }) => status === "running")) return steps;
  const next = steps.findIndex(({ status }) => status === "pending");
  return steps.map((step, index) => (index === next ? { ...step, status: "running" } : step));
}

function handOverSteps(from: CloudHandOver, vm: VmPhase | null): ReadonlyArray<Progress> {
  const { isMove, isPacking, packs, source, filesFrom } = from;
  const pack: ReadonlyArray<Progress> =
    packs || isMove ? [{ id: "pack", status: isPacking ? "running" : "done" }] : [];
  // A draft asks for its VM first. A move has one early only if the user's settings start it then.
  const machine: Progress = {
    id: "vm",
    status: isUp(vm) ? "done" : isMove && vm === null ? "pending" : "running",
  };
  return withRunningStep([
    ...(isMove ? [...pack, machine] : [machine, ...pack]),
    ...(source === "github"
      ? [
          {
            id: "clone",
            status: vm === "ready" ? "done" : vm === "cloning" ? "running" : "pending",
          } as const,
        ]
      : []),
    ...(filesFrom ? [{ id: "files", status: "pending" } as const] : []),
    { id: "send", status: "pending" },
    { id: "connect", status: "pending" },
  ]);
}

function sendSteps(
  send: BoatThreadSend,
  known: VmPhase | null,
  isConnected: boolean,
  previous: CloudStartup | null,
): ReadonlyArray<Progress> {
  const { localWork, original, repositoryUrl, source = "github", state, transfer } = send;
  // Any step would be a guess.
  if (state.phase === "unknown") return [];
  const isOver = state.phase === "delivering" || state.phase === "sent";
  // The send itself says "starting" for a VM that is ready and has nothing to do for it yet.
  const vm = state.phase === "waiting" && known !== "ready" ? state.vm : known;
  const arrives = transfer?.ready === true || (transfer?.bytes ?? 0) > 0;
  const arrived = isOver || transfer?.phase === "arrived";
  const pack = { id: "pack", status: "done" } as const;
  const machine = {
    id: "vm",
    status: isOver || arrives || isUp(vm) ? "done" : "running",
  } as const;
  const packs = original || (!transfer?.from && localWork && packedWork(localWork));
  const steps: ReadonlyArray<Progress> = [
    ...(original ? [pack, machine] : packs ? [machine, pack] : [machine]),
    ...(source === "github"
      ? [
          {
            id: "clone",
            // The address comes with a refusal, and a transfer after it replaces the clone.
            status:
              repositoryUrl && transfer
                ? "skipped"
                : isOver || arrives || vm === "ready"
                  ? "done"
                  : vm === "cloning"
                    ? "running"
                    : "pending",
          } as const,
        ]
      : []),
    ...(transfer
      ? [{ id: "files", status: arrived ? "done" : arrives ? "running" : "pending" } as const]
      : []),
    {
      id: "send",
      status:
        state.phase === "sent" ? "done" : state.phase === "delivering" ? "running" : "pending",
    },
    { id: "connect", status: state.phase === "sent" ? "done" : "pending" },
  ];
  if (state.phase === "sent") {
    return steps.map((step) =>
      step.id === "connect" && !isConnected ? { ...step, status: "running" } : step,
    );
  }
  if (state.phase !== "failed") return withRunningStep(steps);
  const last = previous?.steps.find(
    ({ id, status }) => id !== "pack" && (status === "running" || status === "failed"),
  )?.id;
  // A page that opens now only has what the machine still says of the VM.
  const reached = Math.max(
    steps.findIndex(({ status }) => status === "running" || status === "pending"),
    steps.findIndex(({ id }) => id === last),
  );
  // Only a VM that runs can refuse, even if nothing else tells that it does.
  const isRefusal = state.failure.reason === "refused" && steps[reached]?.id === "vm";
  const wanted =
    failedStep(send, state.failure) ??
    (isRefusal ? (transfer && !arrived ? "files" : "send") : null);
  const clone = steps.findIndex(({ id }) => id === "clone");
  if (wanted === "files" && !transfer && reached <= clone) {
    // GitHub refused the clone, and the machine could not pack its checkout instead.
    return [
      ...steps.slice(0, clone).map(({ id }) => ({ id, status: "done" }) as const),
      { id: "clone", status: "skipped" },
      { id: "files", status: "failed" },
      ...steps.slice(clone + 1).map(({ id }) => ({ id, status: "pending" }) as const),
    ];
  }
  const at = steps.findIndex(({ id }) => id === wanted);
  const failed =
    at >= 0 ? at : wanted === null ? reached : steps.findIndex(({ id }) => id === "send");
  return steps.map((step, index) => ({
    id: step.id,
    status:
      index === failed
        ? "failed"
        : step.id === "pack"
          ? "done"
          : index > failed
            ? "pending"
            : step.status === "skipped"
              ? "skipped"
              : "done",
  }));
}

const packedWork = (work: BoatLocalWork) => work.folder !== undefined || hasLocalWork(work);

const isUnderWay = ({ status }: Progress) => status === "running";
const isBehind = ({ status }: Progress) => status === "done" || status === "failed";

/** Keeps the times of the steps that this client watches, also while a try starts over. */
function withTimes(
  steps: ReadonlyArray<Progress>,
  previous: CloudStartup | null,
  startedAt: string | null,
  isNew: boolean,
  now: string,
): ReadonlyArray<CloudStep> {
  return steps.map((step): CloudStep => {
    const before = previous?.steps.find(({ id }) => id === step.id);
    if (before?.status === step.status) return { ...before };
    const none = { ...step, startedAt: null, endedAt: null };
    if (isUnderWay(step)) {
      if (previous) return { ...none, startedAt: now };
      // The first step starts with the send, so a page that opens now knows it too.
      return isNew || step.id === steps[0]?.id ? { ...none, startedAt } : none;
    }
    return isBehind(step) && before && isUnderWay(before)
      ? { ...none, startedAt: before.startedAt, endedAt: now }
      : none;
  });
}

/** The startup after a change. `previous` is what this client knew of it before. */
export function cloudStartup(input: {
  readonly handOver: CloudHandOver | null;
  readonly entry: CloudThreadSend | null;
  readonly vm: VmPhase | null;
  /** Whether this client has the thread from its VM. */
  readonly isConnected: boolean;
  readonly previous: CloudStartup | null;
  readonly now: (starterId: EnvironmentId) => string;
}): CloudStartup | null {
  const { entry, vm } = input;
  const send = entry?.send;
  const sendId = send && startupId(send);
  const handOver = !sendId || sendId === input.handOver?.id ? input.handOver : null;
  const id = sendId ?? handOver?.id;
  const starterId = entry?.hostId ?? handOver?.starterId;
  if (id === undefined || starterId === undefined) return null;
  const before = input.previous?.id === id ? input.previous : null;
  const startedAt = handOver?.startedAt ?? before?.startedAt ?? send?.createdAt ?? "";
  const previous = before?.startedAt === startedAt ? before : null;
  const isOtherVm = send !== undefined && /-try-\d+$/.test(send.environmentId);
  const isNew = !send || (isOtherVm && handOver !== null);
  const source = (send ? send.source : handOver?.source) ?? "github";
  const isMove = send ? send.original !== undefined : handOver?.isMove === true;
  const packs = send
    ? send.localWork && packedWork(send.localWork)
      ? ({ work: send.localWork, choice: "all" } as const)
      : null
    : (handOver?.packs ?? null);
  const steps = send
    ? sendSteps(send, vm, input.isConnected, previous)
    : handOver
      ? handOverSteps(handOver, vm)
      : [];
  const next = {
    id,
    starterId,
    startedAt,
    isMove,
    steps: withTimes(
      steps,
      previous,
      // A retry on another VM starts later than the send, and after a reload nothing says when.
      isOtherVm && !isNew ? null : startedAt,
      isNew,
      input.now(starterId),
    ),
    packs,
    filesFrom: send?.transfer?.from ?? handOver?.filesFrom ?? previous?.filesFrom ?? starterId,
    transfer: send?.transfer,
    repositoryUrl:
      send?.repositoryUrl ?? handOver?.repositoryUrl ?? previous?.repositoryUrl ?? null,
    hasWorktree:
      !isMove &&
      steps.length > 0 &&
      (source === "github" || (source === "files" && !!packs?.work && !packs.work.folder)),
    state: send?.state ?? null,
  };
  return sameData(previous, next) ? previous : next;
}

/** What a step is called, and what is known about it. */
export function cloudStepText(
  startup: CloudStartup,
  step: CloudStep,
  names: {
    readonly filesFrom: string;
    /** Whether this client has no connection to that machine. */
    readonly isAway: boolean;
    readonly repositoryUrl: string | null;
  },
  resolve: M = mSource,
): { readonly label: string; readonly detail: string | null } {
  const { isMove, packs, transfer } = startup;
  switch (step.id) {
    case "vm":
      return { label: resolve(msg("Start VM")), detail: null };
    case "pack":
      return {
        label: isMove
          ? resolve(msg("Pack conversation"))
          : packs?.work?.folder
            ? resolve(msg("Pack project files"))
            : resolve(msg("Pack local work")),
        detail: packs?.work ? packedText(packs.work, packs.choice, resolve) : null,
      };
    case "clone":
      return {
        label: names.repositoryUrl
          ? resolve(msg`Clone ${{ repository: repositoryName(names.repositoryUrl) }}`)
          : resolve(msg("Clone repository")),
        detail: step.status === "skipped" ? resolve(msg("No GitHub access")) : null,
      };
    case "files": {
      const size = transfer && transfer.bytes > 0 ? formatBytes(transfer.bytes) : null;
      const waits =
        transfer?.from !== undefined && (names.isAway || (!transfer.started && size === null));
      const progress =
        step.status !== "running"
          ? null
          : waits
            ? resolve(msg`Waiting for ${{ machine: names.filesFrom }}`)
            : size === null
              ? resolve(msg("Preparing"))
              : null;
      return {
        label: resolve(msg`Send files from ${{ machine: names.filesFrom }}`),
        detail: [size, progress].filter(Boolean).join(" · ") || null,
      };
    }
    case "send":
      return {
        label: isMove ? resolve(msg("Move conversation")) : resolve(msg("Send message")),
        detail: null,
      };
    case "connect":
      return { label: resolve(msg("Connect to VM")), detail: null };
  }
}

const packedText = (work: BoatLocalWork, choice: LocalWorkChoice, resolve: M) => {
  if (!work.folder) return localWorkText(work, choice, resolve);
  const count = work.folder.files;
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`,
  );
};

export function startupTitle(
  { isMove, state }: Pick<CloudStartup, "isMove" | "state">,
  resolve: M = mSource,
) {
  if (state?.phase === "unknown") return resolve(msg("Update this app to see the progress"));
  return isMove ? resolve(msg("Moving to Cloud…")) : resolve(msg("Starting in Cloud…"));
}
