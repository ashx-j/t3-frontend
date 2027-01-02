import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "../baseSchemas.ts";
import { BoatAgentFilesProblem } from "./agentFiles.ts";
import { BoatThreadSource } from "./threadBranch.ts";
import { BoatTemplate } from "./template.ts";
import { BoatDeleteThreadResult } from "./threadDelete.ts";
import { BoatMoveTarget, BoatOriginal } from "./threadMove.ts";
import { BoatThreadSend } from "./threadSend.ts";
import { BoatThreadVm } from "./threadVm.ts";

export const BoatKeptVm = Schema.Struct({
  environmentId: EnvironmentId,
  keptBecause: BoatDeleteThreadResult.fields.keptBecause,
});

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
  storageThreads: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  ),
  sources: Schema.optionalKey(Schema.Array(BoatThreadSource)),
  keptVms: Schema.optionalKey(Schema.Array(BoatKeptVm)),
  /** Separate so older clients never mistake a cancelled move for a delivery. */
  cancelledMoves: Schema.optionalKey(Schema.Array(BoatOriginal)),
  /** Delivered moves, including those older than the list of sends. */
  moves: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...BoatMoveTarget.fields,
        original: BoatOriginal,
      }),
    ),
  ),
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
