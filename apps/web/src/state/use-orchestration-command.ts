import type {
  AtomCommand,
  AtomCommandOptions,
  AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, msg } from "gt-react";

import { settlementHost } from "../boat/threadSends";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "./session";
import { isForGoneThread, isThreadGone, wakeForCommand } from "./threadWake";
import { useAtomCommand } from "./use-atom-command";

const ORCHESTRATION_OPERATE_DENIED_MESSAGE = msg(
  "This connection cannot change threads or projects.",
);

// Module scope: React Compiler cannot reorder an inline arrow used as a parameter default.
function hasLiveOperateGrant(environmentId: EnvironmentId): boolean {
  return readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
}

/**
 * The check for settle, snooze and their undo, which queue while the environment is offline:
 * allowed until the host has answered without the scope. The server checks again when it syncs.
 */
export function triageGranted(environmentId: EnvironmentId): boolean {
  return !readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
}

/** Whether to offer them for this thread. */
export const threadTriagePermitted = (thread: ScopedThreadRef) =>
  isThreadGone(thread) ? settlementHost(thread) !== null : triageGranted(thread.environmentId);

/** `permitted` runs on every call, like the default operate check it replaces. */
export function useOrchestrationCommand<W extends { readonly environmentId: EnvironmentId }, A, E>(
  command: AtomCommand<W, A, E>,
  options?: string | AtomCommandOptions,
  permitted: (environmentId: EnvironmentId) => boolean = hasLiveOperateGrant,
) {
  const m = useMessages();
  const run = useAtomCommand(command, options);
  return async (value: W): Promise<AtomCommandResult<A, E | Error>> => {
    const isGone = isForGoneThread(value);
    const waking = isGone ? null : wakeForCommand(value, command);
    const asleep = waking && (await waking);
    if (asleep !== null) return AsyncResult.failure(asleep.cause);
    if (isGone || !permitted(value.environmentId)) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: m(ORCHESTRATION_OPERATE_DENIED_MESSAGE),
          }),
        ),
      );
    }
    return run(value);
  };
}
