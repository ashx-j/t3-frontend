import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatAccount from "./BoatAccount.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import * as BoatThreadBranches from "./BoatThreadBranches.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadCopyRelay from "./BoatThreadCopyRelay.ts";
import * as BoatThreadDeletes from "./BoatThreadDeletes.ts";
import * as BoatThreadResults from "./BoatThreadResults.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVmLinks from "./BoatThreadVmLinks.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as BoatThreadVmTimers from "./BoatThreadVmTimers.ts";
import * as BoatLocalWork from "./LocalWork.ts";
import * as ThreadVmImport from "./ThreadVmImport.ts";
import * as ThreadVmLosses from "./ThreadVmLosses.ts";
import * as ThreadVmPreparation from "./ThreadVmPreparation.ts";
import * as ThreadVmSleep from "./ThreadVmSleep.ts";

/** The Boat account, the template and the agent files, which the settings and the agents' tools need too. */
export const layerAccount = Layer.merge(
  BoatAccount.layer,
  AgentFiles.layer.pipe(Layer.provideMerge(BoatTemplateVm.layer)),
).pipe(Layer.provideMerge(BoatApi.layer));

/** What works without a call: the first two on a thread VM, the timers on the machine that wakes VMs. */
export const layerReactors = Layer.mergeAll(
  ThreadVmPreparation.layer,
  ThreadVmSleep.layer.pipe(Layer.provide(ProjectionStore.layer)),
  BoatThreadVmTimers.layer.pipe(Layer.provide(Scheduler.layer)),
);

/**
 * VMs for cloud threads, their first messages and the copies of finished ones, asked for over
 * WebSocket and by agents from /mcp. `BoatThreadCopyRelay` and `BoatThreadVmLinks` provide services
 * that linked machines have too, so this layer has to be the one that their users get.
 */
export const layer = Layer.mergeAll(
  BoatThreadDeletes.layer,
  BoatThreadCopyRelay.layer,
  BoatThreadVmLinks.layer,
  BoatThreadBranches.layer,
  BoatThreadResults.layer,
  ThreadVmImport.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink)),
  ThreadVmLosses.layer.pipe(Layer.provide(ProjectionStore.layer)),
).pipe(
  Layer.provideMerge(Layer.merge(BoatThreadSends.layer, BoatThreadCopies.layer)),
  Layer.provideMerge(Layer.merge(BoatThreadVms.layer, BoatLocalWork.layer)),
);
export { layerRoute as layerTransferRoute } from "./threadVmTransfers.ts";
