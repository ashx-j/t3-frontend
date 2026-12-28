import * as Schema from "effect/Schema";

import { EnvironmentId } from "../baseSchemas.ts";
import { BoatAgentFilesProblem } from "./agentFiles.ts";
import { BoatTemplate } from "./template.ts";
import { BoatThreadSend } from "./threadSend.ts";
import { BoatThreadVm } from "./threadVm.ts";

/** Sent whole at the start and after each change. */
export const BoatCloudState = Schema.Struct({
  template: BoatTemplate,
  threadVms: Schema.Array(BoatThreadVm),
  /**
   * Show each as its thread, under the same ids, until the VM's own list has that thread. The newest
   * 100 sent ones stay for 30 days or until Boat no longer has the VM, for a client that has not
   * paired with it. One that disappears without having been `sent` was discarded.
   */
  sends: Schema.Array(BoatThreadSend),
  /**
   * The VMs that stopped without a snapshot of what they wrote last, with the newest such stop that
   * this server knows of. `stopId` tells one stop from another.
   */
  forcedStops: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, stopId: Schema.String })),
  /**
   * The VMs of messages whose local work this server packs right now, before it takes them. A client
   * that has such a message in a draft says so. Nothing of it outlives this server.
   */
  packing: Schema.Array(EnvironmentId),
  /** What this server knows since it started. */
  agentFilesProblems: Schema.Array(BoatAgentFilesProblem),
});
export type BoatCloudState = typeof BoatCloudState.Type;
