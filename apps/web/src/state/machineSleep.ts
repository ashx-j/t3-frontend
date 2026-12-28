import { useAtomValue } from "@effect/atom-react";
import { createMachineSleepAtoms } from "@t3tools/client-runtime/state/machine-sleep";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages } from "gt-react";

import { openThreadVm } from "../boat/connectThreadVms";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeDenied,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "./session";
import { canWakeAtom } from "./threadPermission";
import { waitForAtomValue } from "./waitForAtomValue";

const PERMISSION_TIMEOUT_MS = 6_000;

export const machineSleep = createMachineSleepAtoms(connectionAtomRuntime);

const connectionOf = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentPresentations.connectionAtom(environmentId));

/** See `readCanOperateThreads`. */
export function useCanOperateThreads(environmentId: EnvironmentId | null): boolean {
  const granted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const canWake = useAtomValue(canWakeAtom(environmentId));
  return granted || (canWake && !denied);
}

const isAwayAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const connection = get(environmentPresentations.connectionAtom(environmentId));
    return connection?.sleep !== undefined && connection.phase !== "connected";
  }),
);

/** Whether this is a machine that can sleep and has no connection, so that a call would wake it. */
export const useIsMachineAway = (environmentId: EnvironmentId) =>
  useAtomValue(isAwayAtom(environmentId));

export const readIsMachineAway = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(isAwayAtom(environmentId));

/** Connects to the machine, which wakes it, and waits for what it lets this client do. */
async function connectMachine(environmentId: EnvironmentId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    machineSleep.awaitConnection,
    environmentId,
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentSession.sessionStateAtom(environmentId),
      predicate: () =>
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
        readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope),
      timeoutMs: PERMISSION_TIMEOUT_MS,
    });
    return result;
  }
  const problem = connectionOf(environmentId)?.sleep?.wakeProblem;
  return problem
    ? AsyncResult.failure(Cause.fail(new Error(problem(await getMessages()))))
    : result;
}

/**
 * Waits for a machine that sleeps before anything goes to it. Null once it is ready, or the
 * failure. Runs `onAwake` only if it had to wait.
 */
export async function awaitSleepingMachine(environmentId: EnvironmentId, onAwake?: () => void) {
  const pairing = openThreadVm({ environmentId });
  const pairFailure = await pairing;
  if (pairFailure !== null) return pairFailure;
  const connection = connectionOf(environmentId);
  if (
    pairing === null &&
    (connection?.sleep === undefined ||
      (connection.phase === "connected" &&
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)))
  ) {
    return null;
  }
  const result = await connectMachine(environmentId);
  if (result._tag === "Failure") return result;
  onAwake?.();
  return null;
}
