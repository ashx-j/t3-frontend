import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthStandardClientScopes,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { ScopedProjectRef } from "../environment.ts";
import { MessageId, ThreadId } from "../baseSchemas.ts";
import { OrchestrationV2GetShellSnapshotError } from "../orchestrationV2.ts";
import { BoatAccountInput, BoatAccountStatus } from "./account.ts";
import { BoatAgentFiles, BoatSetAgentSourceInput } from "./agentFiles.ts";
import {
  BoatDiscardMoveResult,
  BoatImportThreadError,
  BoatImportThreadInput,
  BoatMoveTarget,
} from "./threadMove.ts";
import { BoatCloudState } from "./cloudState.ts";
import { BoatLocalWork, BoatReadLocalWorkInput } from "./localWork.ts";
import { BoatSetUpTemplateInput } from "./template.ts";
import {
  BoatCreateThreadBranchInput,
  BoatCreateThreadBranchResult,
  BoatGetThreadWorkInput,
  BoatGetThreadWorkResult,
  BoatServedThreadWork,
  BoatServeThreadWorkInput,
  BoatTakeThreadWorkInput,
  BoatTakeThreadWorkResult,
  BoatThreadBranchError,
} from "./threadBranch.ts";
import {
  BoatSetCopySettlement,
  BoatSyncStorage,
  BoatStorageReply,
  BoatReadWorkChunk,
  BoatWorkChunk,
  BoatThreadCopies,
  BoatThreadCopiesUpdate,
  BoatThreadCopyError,
} from "./threadCopy.ts";
import {
  BoatDeleteThreadCopyInput,
  BoatDeleteThreadError,
  BoatDeleteThreadInput,
  BoatDeleteThreadResult,
  BoatReadThreadLossesInput,
  BoatReadThreadPresenceInput,
  BoatReadVmOwnerInput,
  BoatThreadLosses,
  BoatThreadPresence,
} from "./threadDelete.ts";
import {
  BoatDiscardSendInput,
  BoatDiscardSendResult,
  BoatFailTransferInput,
  BoatReadTransferResult,
  BoatRetrySendInput,
  BoatSendThreadInput,
  BoatThreadSendError,
} from "./threadSend.ts";
import {
  BoatPairThreadVmInput,
  BoatPairThreadVmResult,
  BoatReadThreadVmsResult,
  BoatStartThreadVmInput,
  BoatThreadVmError,
  BoatWakeThreadVmInput,
} from "./threadVm.ts";

export const BOAT_WS_METHODS = {
  account: "boat.account",
  subscribe: "boat.subscribe",
  setUpTemplate: "boat.setUpTemplate",
  readAgentFiles: "boat.readAgentFiles",
  setAgentSource: "boat.setAgentSource",
  noteActivity: "boat.noteActivity",
  startThreadVm: "boat.startThreadVm",
  pairThreadVm: "boat.pairThreadVm",
  sendThread: "boat.sendThread",
  importThread: "boat.importThread",
  confirmMove: "boat.confirmMove",
  discardMove: "boat.discardMove",
  readTransfer: "boat.readTransfer",
  failTransfer: "boat.failTransfer",
  retrySend: "boat.retrySend",
  discardSend: "boat.discardSend",
  readThreadVms: "boat.readThreadVms",
  wakeThreadVm: "boat.wakeThreadVm",
  readLocalWork: "boat.readLocalWork",
  subscribeThreadCopies: "boat.subscribeThreadCopies",
  readThreadCopies: "boat.readThreadCopies",
  setCopySettlement: "boat.setCopySettlement",
  syncThreadStorage: "boat.syncThreadStorage",
  readWorkChunk: "boat.readWorkChunk",
  deleteThreadCopy: "boat.deleteThreadCopy",
  deleteThread: "boat.deleteThread",
  readVmOwner: "boat.readVmOwner",
  readThreadLosses: "boat.readThreadLosses",
  readThreadPresence: "boat.readThreadPresence",
  createThreadBranch: "boat.createThreadBranch",
  getThreadWork: "boat.getThreadWork",
  takeThreadWork: "boat.takeThreadWork",
  serveThreadWork: "boat.serveThreadWork",
} as const;

const BoatAccountRpc = Rpc.make(BOAT_WS_METHODS.account, {
  payload: BoatAccountInput,
  success: BoatAccountStatus,
  error: EnvironmentAuthorizationError,
});

const BoatSubscribeRpc = Rpc.make(BOAT_WS_METHODS.subscribe, {
  payload: Schema.Struct({}),
  success: BoatCloudState,
  error: EnvironmentAuthorizationError,
  stream: true,
});

// Both return once the work has started, and join work that already runs. `boat.subscribe` has the
// progress and the failures.
const BoatSetUpTemplateRpc = Rpc.make(BOAT_WS_METHODS.setUpTemplate, {
  payload: BoatSetUpTemplateInput,
  error: EnvironmentAuthorizationError,
});

// Reads the agents' folders of this machine, so only when somebody looks at the answer.
const BoatReadAgentFilesRpc = Rpc.make(BOAT_WS_METHODS.readAgentFiles, {
  payload: Schema.Struct({}),
  success: BoatAgentFiles,
  error: Schema.Union([BoatThreadVmError, EnvironmentAuthorizationError]),
});

// Returns once Boat has it. The template in `boat.subscribe` then names the source.
const BoatSetAgentSourceRpc = Rpc.make(BOAT_WS_METHODS.setAgentSource, {
  payload: BoatSetAgentSourceInput,
  error: Schema.Union([BoatThreadVmError, EnvironmentAuthorizationError]),
});

const BoatStartThreadVmRpc = Rpc.make(BOAT_WS_METHODS.startThreadVm, {
  payload: Schema.Struct({
    ...BoatStartThreadVmInput.fields,
    trigger: Schema.optionalKey(Schema.Literals(["send", "compose", "select"])),
    files: Schema.optionalKey(Schema.Boolean),
  }),
  error: EnvironmentAuthorizationError,
});

const BoatPairThreadVmRpc = Rpc.make(BOAT_WS_METHODS.pairThreadVm, {
  payload: BoatPairThreadVmInput,
  success: BoatPairThreadVmResult,
  error: Schema.Union([BoatThreadVmError, EnvironmentAuthorizationError]),
});

// Returns once the message and its attachments are on this server's disk. The client may then close.
const BoatSendThreadRpc = Rpc.make(BOAT_WS_METHODS.sendThread, {
  payload: BoatSendThreadInput,
  error: Schema.Union([BoatThreadSendError, EnvironmentAuthorizationError]),
});

const BoatReadTransferRpc = Rpc.make(BOAT_WS_METHODS.readTransfer, {
  payload: Schema.Struct({
    threadId: ThreadId,
    claim: Schema.optionalKey(Schema.Boolean),
    /** Keeps this claim while its window still works on the transfer. Null once the transfer is over. */
    claimId: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(ScopedProjectRef),
    acceptsFolder: Schema.optionalKey(Schema.Boolean),
    acceptsGitHubBranch: Schema.optionalKey(Schema.Boolean),
    recoverTryId: Schema.optionalKey(Schema.String),
    startedTryId: Schema.optionalKey(Schema.String),
  }),
  success: BoatReadTransferResult,
  error: EnvironmentAuthorizationError,
});

const BoatFailTransferRpc = Rpc.make(BOAT_WS_METHODS.failTransfer, {
  payload: BoatFailTransferInput,
  error: EnvironmentAuthorizationError,
});

const BoatRetrySendRpc = Rpc.make(BOAT_WS_METHODS.retrySend, {
  payload: BoatRetrySendInput,
  error: Schema.Union([BoatThreadSendError, EnvironmentAuthorizationError]),
});

// Runs Git in the checkout, so only for a draft that goes to Cloud: once when it does, after a change
// of its project or base, and when the window gets the focus again. Never while the user types. Fails
// with the reason for which a send with `localWork` would be refused, but does not know the size.
const BoatReadLocalWorkRpc = Rpc.make(BOAT_WS_METHODS.readLocalWork, {
  payload: BoatReadLocalWorkInput,
  success: BoatLocalWork,
  error: Schema.Union([BoatThreadSendError, EnvironmentAuthorizationError]),
});

// Asks the VM first when it may have the message, which wakes it and can take half a minute.
const BoatDiscardSendRpc = Rpc.make(BOAT_WS_METHODS.discardSend, {
  payload: BoatDiscardSendInput,
  success: BoatDiscardSendResult,
  error: Schema.Union([BoatThreadSendError, EnvironmentAuthorizationError]),
});

const BoatReadThreadVmsRpc = Rpc.make(BOAT_WS_METHODS.readThreadVms, {
  payload: Schema.Struct({}),
  success: BoatReadThreadVmsResult,
  error: Schema.Union([BoatThreadVmError, EnvironmentAuthorizationError]),
});

// Returns once T3 Code answers on the VM, which can take half a minute.
const BoatWakeThreadVmRpc = Rpc.make(BOAT_WS_METHODS.wakeThreadVm, {
  payload: BoatWakeThreadVmInput,
  error: Schema.Union([BoatThreadVmError, EnvironmentAuthorizationError]),
});

// Apart from `boat.subscribe`, which changes with every step of a message.
const BoatSubscribeThreadCopiesRpc = Rpc.make(BOAT_WS_METHODS.subscribeThreadCopies, {
  payload: Schema.Struct({}),
  success: BoatThreadCopiesUpdate,
  error: EnvironmentAuthorizationError,
  stream: true,
});

// All copies. `boat.subscribeThreadCopies` has the newest ones and says when one changes.
const BoatReadThreadCopiesRpc = Rpc.make(BOAT_WS_METHODS.readThreadCopies, {
  payload: Schema.Struct({ revision: Schema.optionalKey(Schema.String) }),
  success: BoatThreadCopies,
  error: EnvironmentAuthorizationError,
});

// For a user who deletes the thread. This server then never collects the thread again. It leaves the
// thread on the VM and the VM alone. With `forgetsVm`, for a server that did not get
// `boat.deleteThread`, it also drops its send and its link to the VM, and never shows or wakes that VM
// again. That does nothing for a thread that the VM was not made for.
const BoatDeleteThreadCopyRpc = Rpc.make(BOAT_WS_METHODS.deleteThreadCopy, {
  payload: BoatDeleteThreadCopyInput,
  error: Schema.Union([BoatThreadCopyError, EnvironmentAuthorizationError]),
});

// Deletes the VM with everything on it, without waking it, and then does what `boat.deleteThreadCopy`
// does with `forgetsVm`. Ends a start or a wake that is under way, also of a thread that is not sent yet. The same call
// again is safe. Several of the user's servers can do this, so ask one, and tell the others with
// `boat.deleteThreadCopy`. Can take a minute while Boat makes the VM.
const BoatDeleteThreadRpc = Rpc.make(BOAT_WS_METHODS.deleteThread, {
  payload: BoatDeleteThreadInput,
  success: BoatDeleteThreadResult,
  error: Schema.Union([BoatDeleteThreadError, EnvironmentAuthorizationError]),
});

// The thread that the VM was made for, with which `boat.deleteThread` deletes the VM.
const BoatReadVmOwnerRpc = Rpc.make(BOAT_WS_METHODS.readVmOwner, {
  payload: BoatReadVmOwnerInput,
  success: ThreadId,
  error: EnvironmentAuthorizationError,
});

// To a VM that runs, before a user deletes its thread. Git can need 15 seconds for a large checkout.
// The copies have the same of a VM that sleeps.
const BoatReadThreadLossesRpc = Rpc.make(BOAT_WS_METHODS.readThreadLosses, {
  payload: BoatReadThreadLossesInput,
  success: BoatThreadLosses,
  error: EnvironmentAuthorizationError,
});

// To a VM that no longer lists a thread which another machine sent to it, because nobody else can tell a
// deleted thread from a lost one.
const BoatReadThreadPresenceRpc = Rpc.make(BOAT_WS_METHODS.readThreadPresence, {
  payload: BoatReadThreadPresenceInput,
  success: BoatThreadPresence,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

// Makes a branch of what the thread's copy has and GitHub lacks. It changes no file, index or existing
// branch, and it wakes nothing. The same work again gives the same branch.
const BoatCreateThreadBranchRpc = Rpc.make(BOAT_WS_METHODS.createThreadBranch, {
  payload: BoatCreateThreadBranchInput,
  success: BoatCreateThreadBranchResult,
  error: Schema.Union([BoatThreadBranchError, EnvironmentAuthorizationError]),
});

export const BoatRpcGroup = RpcGroup.make(
  BoatAccountRpc,
  BoatSubscribeRpc,
  BoatSetUpTemplateRpc,
  BoatReadAgentFilesRpc,
  BoatSetAgentSourceRpc,
  Rpc.make(BOAT_WS_METHODS.noteActivity, {
    payload: Schema.Struct({}),
    error: EnvironmentAuthorizationError,
  }),
  BoatStartThreadVmRpc,
  BoatPairThreadVmRpc,
  BoatSendThreadRpc,
  Rpc.make(BOAT_WS_METHODS.importThread, {
    payload: BoatImportThreadInput,
    success: Schema.NullOr(MessageId),
    error: Schema.Union([BoatImportThreadError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(BOAT_WS_METHODS.confirmMove, {
    payload: BoatMoveTarget,
    success: Schema.Boolean,
    error: Schema.Union([BoatThreadVmError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(BOAT_WS_METHODS.discardMove, {
    payload: BoatMoveTarget,
    success: BoatDiscardMoveResult,
    error: Schema.Union([BoatThreadSendError, EnvironmentAuthorizationError]),
  }),
  BoatReadTransferRpc,
  BoatFailTransferRpc,
  BoatRetrySendRpc,
  BoatReadLocalWorkRpc,
  BoatDiscardSendRpc,
  BoatReadThreadVmsRpc,
  BoatWakeThreadVmRpc,
  BoatSubscribeThreadCopiesRpc,
  BoatReadThreadCopiesRpc,
  Rpc.make(BOAT_WS_METHODS.setCopySettlement, {
    payload: BoatSetCopySettlement,
    error: Schema.Union([BoatThreadCopyError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(BOAT_WS_METHODS.syncThreadStorage, {
    payload: BoatSyncStorage,
    success: BoatStorageReply,
    error: Schema.Union([BoatThreadCopyError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(BOAT_WS_METHODS.readWorkChunk, {
    payload: BoatReadWorkChunk,
    success: BoatWorkChunk,
    error: Schema.Union([BoatThreadBranchError, EnvironmentAuthorizationError]),
  }),
  BoatDeleteThreadCopyRpc,
  BoatDeleteThreadRpc,
  BoatReadVmOwnerRpc,
  BoatReadThreadLossesRpc,
  BoatReadThreadPresenceRpc,
  BoatCreateThreadBranchRpc,
  Rpc.make(BOAT_WS_METHODS.getThreadWork, {
    payload: BoatGetThreadWorkInput,
    success: BoatGetThreadWorkResult,
    error: Schema.Union([BoatThreadBranchError, BoatThreadVmError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(BOAT_WS_METHODS.takeThreadWork, {
    payload: BoatTakeThreadWorkInput,
    success: BoatTakeThreadWorkResult,
    error: Schema.Union([BoatThreadBranchError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(BOAT_WS_METHODS.serveThreadWork, {
    payload: BoatServeThreadWorkInput,
    success: BoatServedThreadWork,
    error: Schema.Union([BoatThreadBranchError, EnvironmentAuthorizationError]),
  }),
);

/** Their part of `CLIENT_GUARDED_RPC_SCOPES`. */
export const BOAT_CLIENT_GUARDED_RPC_SCOPES = {
  [BOAT_WS_METHODS.getThreadWork]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.takeThreadWork]: AuthSourceControlWriteScope,
  [BOAT_WS_METHODS.serveThreadWork]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.createThreadBranch]: AuthSourceControlWriteScope,
  // Builds a VM on the account whose key only settings writers may change.
  [BOAT_WS_METHODS.setUpTemplate]: AuthSettingsWriteScope,
  // Sends this machine's agent files and MCP secrets to every cloud VM from then on.
  [BOAT_WS_METHODS.setAgentSource]: AuthSettingsWriteScope,
  [BOAT_WS_METHODS.noteActivity]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.startThreadVm]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.sendThread]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.importThread]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.discardMove]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.failTransfer]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.readTransfer]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.retrySend]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.discardSend]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.setCopySettlement]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.syncThreadStorage]: AuthAccessWriteScope,
  [BOAT_WS_METHODS.readWorkChunk]: AuthFilesystemReadScope,
  [BOAT_WS_METHODS.deleteThreadCopy]: AuthOrchestrationOperateScope,
  [BOAT_WS_METHODS.deleteThread]: AuthOrchestrationOperateScope,
  // The answer is a pairing link with full access to the VM.
  [BOAT_WS_METHODS.pairThreadVm]: AuthAccessWriteScope,
  [BOAT_WS_METHODS.wakeThreadVm]: AuthAccessWriteScope,
} as const;

/** Every scope of a call that needs more than the one above, or null for any other call. */
export function boatClientRpcScopes(method: string): readonly AuthEnvironmentScope[] | null {
  if (
    method === BOAT_WS_METHODS.pairThreadVm ||
    method === BOAT_WS_METHODS.syncThreadStorage ||
    method === BOAT_WS_METHODS.readWorkChunk
  )
    return AuthStandardClientScopes;
  // The MCP servers and their secrets go along, which only this scope may change.
  if (method === BOAT_WS_METHODS.setAgentSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return null;
}
