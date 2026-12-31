import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import * as Record from "effect/Record";

/** For the calls that `BOAT_CLIENT_GUARDED_RPC_SCOPES` does not have. */
export const BOAT_RPC_REQUIRED_SCOPES = {
  [BOAT_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.confirmMove]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.readThreadVms]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.subscribeThreadCopies]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.readThreadCopies]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.readVmOwner]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.readThreadLosses]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.readThreadPresence]: AuthOrchestrationReadScope,
  [BOAT_WS_METHODS.readLocalWork]: AuthFilesystemReadScope,
  // Billing state of the account whose key only settings writers may change.
  [BOAT_WS_METHODS.account]: AuthSettingsWriteScope,
  // Names the files in this machine's home folder that would travel.
  [BOAT_WS_METHODS.readAgentFiles]: AuthSettingsWriteScope,
} as const;

/** Traces count every Boat call as one of the server. */
export const BOAT_RPC_AGGREGATES = Record.mapEntries(
  BOAT_WS_METHODS,
  (method) => [method, "server"] as const,
);
