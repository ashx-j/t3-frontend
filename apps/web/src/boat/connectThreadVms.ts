import { threadVmErrorText } from "@t3tools/client-runtime/boat/thread-sends";
import { machinePower } from "@t3tools/client-runtime/boat/thread-vm-sleep";
import type { MachineSleep } from "@t3tools/client-runtime/connection";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages } from "gt-react";

import { environmentCatalog } from "../connection/catalog";
import { connectPairing } from "../connection/onboarding";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";
import { cloudStateAtom } from "./cloudState";
import { threadSends, UNKNOWN_SLEEP, unpairedSleepAtom } from "./threadSends";

const REPEAT_MS = 60_000;
const QUIET = { reportFailure: false, reportDefect: false };

interface ThreadVmHost {
  readonly environmentId: EnvironmentId;
  /** The machine that started the VM. */
  readonly hostId: EnvironmentId;
}

async function pair({ environmentId, hostId }: ThreadVmHost, repairs: boolean) {
  const paired = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.pairThreadVm,
    { environmentId: hostId, input: { environmentId, repairs } },
    QUIET,
  );
  // The code in `pairingUrl` never leaves this call.
  return paired._tag === "Failure"
    ? paired
    : runAtomCommand(
        appAtomRegistry,
        connectPairing,
        {
          pairingUrl: paired.value.pairingUrl,
          expectedEnvironmentId: environmentId,
          threadMachine: true,
        },
        QUIET,
      );
}

const pairing = new Map<string, ReturnType<typeof pair>>();

/** Pairs this client with a VM through the machine that started it, once at a time. */
function pairWithThreadVm(vm: ThreadVmHost, repairs = false) {
  const key = `${repairs}:${vm.environmentId}`;
  const running = pairing.get(key);
  if (running !== undefined) return running;
  const next = pair(vm, repairs).finally(() => pairing.delete(key));
  pairing.set(key, next);
  return next;
}

const isPaired = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId);

const unpairedVmsAtom = Atom.make((get): ReadonlyArray<ThreadVmHost> => {
  const { entries, isReady } = get(environmentCatalog.catalogValueAtom);
  if (!isReady) return [];
  const hosts = new Map<EnvironmentId, EnvironmentId>();
  for (const hostId of get(environmentPresentations.presentationsAtom).keys()) {
    const cloud = get(cloudStateAtom(hostId));
    for (const { environmentId, state } of cloud?.threadVms ?? []) {
      if (state.phase === "ready") hosts.set(environmentId, hostId);
    }
    for (const { environmentId, state } of cloud?.sends ?? []) {
      if (state.phase === "sent") hosts.set(environmentId, hostId);
    }
  }
  // The copies tell by themselves which VM is on, so the others need no question.
  for (const [environmentId, { copy, hostId }] of get(threadSends.copiesAtom)) {
    if (copy.unknownBecause === "vm-on") hosts.set(environmentId, hostId);
  }
  return [...hosts].flatMap(([environmentId, hostId]) =>
    entries.has(environmentId) ? [] : [{ environmentId, hostId }],
  );
});

const setSleep = (environmentId: EnvironmentId, change: Partial<MachineSleep>) =>
  appAtomRegistry.set(unpairedSleepAtom(environmentId), { ...UNKNOWN_SLEEP, ...change });

/** What Boat says about the VMs, without waking one. Leaves out what it cannot tell. */
async function readPower(vms: ReadonlyArray<ThreadVmHost>) {
  const power = new Map<EnvironmentId, MachineSleep["power"]>();
  await Promise.all(
    [...new Set(vms.map(({ hostId }) => hostId))].map(async (hostId) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        boatEnvironment.readThreadVms,
        { environmentId: hostId, input: {} },
        QUIET,
      );
      if (result._tag === "Failure") return;
      for (const vm of result.value) {
        power.set(vm.environmentId, machinePower(vm));
      }
    }),
  );
  return power;
}

async function openVm(vm: ThreadVmHost, evenFailed: boolean) {
  const { environmentId } = vm;
  const known = appAtomRegistry.get(unpairedSleepAtom(environmentId)).power;
  setSleep(environmentId, { power: known, wakeRequest: { at: Date.now(), evenFailed } });
  const power = (await readPower([vm])).get(environmentId);
  if (power === "gone" || (power === "failed" && !evenFailed)) {
    setSleep(environmentId, { power });
    return openFailure(new BoatThreadVmError({ failure: { reason: "vm-failed" } }));
  }
  setSleep(environmentId, { power: power === "awake" ? power : "waking" });
  const result = await pairWithThreadVm(vm, evenFailed);
  if (result._tag === "Success") {
    setSleep(environmentId, {});
    return null;
  }
  const error = squashAtomCommandFailure(result);
  setSleep(environmentId, {
    // The awake state would hide the problem.
    power: power === undefined || power === "awake" ? "unknown" : power,
    wakeProblem: (resolve) => threadVmErrorText(error, resolve),
  });
  return openFailure(error);
}

const openFailure = async (error: unknown) =>
  AsyncResult.failure(Cause.fail(new Error(threadVmErrorText(error, await getMessages()))));

const opening = new Map<EnvironmentId, ReturnType<typeof openVm>>();

/**
 * Pairs with the VM of a listed thread because the user asked for it, which wakes the VM. The
 * promise has null or the failure. Null instead of a promise when this client has already paired,
 * so that the connection has to wake it.
 */
export function openThreadVm(input: {
  readonly environmentId: EnvironmentId;
  readonly evenFailed?: boolean;
}): ReturnType<typeof openVm> | null {
  const { environmentId, evenFailed = false } = input;
  const hostId = appAtomRegistry.get(threadSends.pairingHostAtom(environmentId));
  if (hostId === null || isPaired(environmentId)) return null;
  const running = opening.get(environmentId);
  if (running !== undefined) return running;
  const next = openVm({ environmentId, hostId }, evenFailed).finally(() =>
    opening.delete(environmentId),
  );
  opening.set(environmentId, next);
  return next;
}

/** Pairs with the VM of a thread that the user reads, but only if the VM is on. */
export async function connectAwakeThreadVm(environmentId: EnvironmentId) {
  const hostId = appAtomRegistry.get(threadSends.pairingHostAtom(environmentId));
  if (hostId === null || isPaired(environmentId) || opening.has(environmentId)) return;
  const vm = { environmentId, hostId };
  if ((await readPower([vm])).get(environmentId) === "awake") await pairWithThreadVm(vm);
}

/** Connects to the VMs that run, so their threads are up to date here before the user opens one. */
export function startThreadVmConnections(): () => void {
  let timer: number | undefined;
  let running = false;
  let changed = false;
  const pairUnknown = async () => {
    changed = running;
    if (running) return;
    window.clearTimeout(timer);
    const unpaired = appAtomRegistry.get(unpairedVmsAtom);
    if (unpaired.length === 0) return;
    running = true;
    try {
      // Pairing wakes a sleeping VM, and here no user asked for that.
      const powers = await readPower(unpaired);
      const awake = unpaired.filter(({ environmentId }) => {
        const power = powers.get(environmentId);
        if (power !== undefined && !opening.has(environmentId)) {
          const sleep = appAtomRegistry.get(unpairedSleepAtom(environmentId));
          if (sleep.power !== power) setSleep(environmentId, { power });
        }
        return power === "awake";
      });
      await Promise.all(awake.map((vm) => pairWithThreadVm(vm)));
    } finally {
      running = false;
      // The rest sleeps or could not be asked about. Nothing else tells when one runs again.
      timer = window.setTimeout(changed ? pairUnknown : repeat, changed ? 0 : REPEAT_MS);
    }
  };
  const repeat = () => {
    if (isPageInView(window)) void pairUnknown();
  };
  const stopWatchingPage = subscribePageInView(repeat, window);
  const unsubscribe = appAtomRegistry.subscribe(unpairedVmsAtom, () => void pairUnknown(), {
    immediate: true,
  });
  return () => {
    window.clearTimeout(timer);
    stopWatchingPage();
    unsubscribe();
  };
}
