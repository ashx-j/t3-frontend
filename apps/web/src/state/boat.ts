import { createBoatEnvironmentAtoms } from "@t3tools/client-runtime/state/boat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const boatEnvironment = createBoatEnvironmentAtoms(connectionAtomRuntime);

/** False for a T3 Code without cloud threads, which knows none of the `boat.` methods. */
export const servesBoat = (config: ServerConfig | null) =>
  config?.environment.capabilities.boat === true;

export function refreshBoatAccount(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(boatEnvironment.account({ environmentId, input: {} }));
}
