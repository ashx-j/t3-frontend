import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { awaitSession } from "../operations/commands.ts";
import { createRuntimeCommand } from "./runtime.ts";

export function createMachineSleepAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    /** Only for something the user did. Does nothing for a machine that never sleeps. */
    wake: createRuntimeCommand(runtime, {
      label: "machine-sleep:wake",
      execute: (input: {
        readonly environmentId: EnvironmentId;
        /** The user accepts that the machine can lose its latest work. */
        readonly evenFailed?: boolean;
      }) =>
        EnvironmentRegistry.EnvironmentRegistry.pipe(
          Effect.flatMap((registry) =>
            registry.run(
              input.environmentId,
              EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                Effect.flatMap((supervisor) => supervisor.wake?.(input) ?? Effect.void),
              ),
            ),
          ),
        ),
    }),
    /** Returns once the machine is connected, and wakes it for that. */
    awaitConnection: createRuntimeCommand(runtime, {
      label: "machine-sleep:await-connection",
      execute: (environmentId: EnvironmentId) =>
        EnvironmentRegistry.EnvironmentRegistry.pipe(
          Effect.flatMap((registry) =>
            registry.run(environmentId, awaitSession().pipe(Effect.asVoid)),
          ),
        ),
    }),
  };
}
