import { AttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import { BoatKeptVm } from "@t3tools/contracts/boat/cloudState";
import { BoatConversation } from "@t3tools/contracts/boat/threadMove";
import { BoatLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import {
  BoatKeptLaunch,
  BoatSendMessageInput,
  BoatThreadSend,
  BoatThreadSendFailure,
} from "@t3tools/contracts/boat/threadSend";
import {
  BoatCheckoutSubdirectory,
  BoatStartThreadVmInput,
  BoatThreadProject,
} from "@t3tools/contracts/boat/threadVm";
import { EnvironmentId, GitRefName } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";

import { GitHubCheckout } from "./ThreadVmRecord.ts";
import { TransferIdPattern } from "./transfer.ts";
import { LocalWorkStart } from "./ThreadVmLocalWork.ts";

const { state: _state, ...ListedFields } = BoatThreadSend.fields;

/** Holds a folder for each send, in the server's state folder. */
export const SENDS_FOLDER = "boat-sends";
/** Of a folder in it that is still being filled. The next start removes one that a crash left. */
export const UNFINISHED_PREFIX = "new-";

/**
 * `send.json` in a send's folder. Next to it, `attachments/<n>` has the bytes of the launch's
 * attachment `n`, and `attachments/local-work.bundle` the local work if `start` has a bundle.
 */
export const ThreadSendRecord = Schema.Struct({
  // Older starters cannot deliver a transfer or a move as a plain first message.
  version: Schema.Literals([1, 2, 3]),
  ...ListedFields,
  /** Survives removal of the payload. A folder merge must use this exact snapshot. */
  files: Schema.optionalKey(
    Schema.Struct({
      commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
      plain: Schema.Boolean,
      unbornFolder: Schema.optionalKey(Schema.String),
      subdirectory: Schema.optionalKey(BoatCheckoutSubdirectory),
    }),
  ),
  /** The repository on GitHub, also once `payload` is gone. */
  checkout: Schema.optionalKey(GitHubCheckout),
  /** A hash of the first call, which tells a repeated one from another message. */
  fingerprint: Schema.String,
  /**
   * The VMs that never got the message, because the user had it sent to a new one. This server deletes
   * them once the message is sent, taken back or deleted.
   */
  replacedVms: Schema.optionalKey(Schema.Array(EnvironmentId)),
  keptVms: Schema.optionalKey(Schema.Array(BoatKeptVm)),
  /** Of a discarded one: the branches that its VM can have as they were on this machine. */
  leftBranches: Schema.optionalKey(Schema.Array(Schema.String)),
  state: Schema.Union([
    Schema.Struct({ phase: Schema.Literal("pending") }),
    Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadSendFailure }),
    Schema.Struct({ phase: Schema.Literal("sent"), at: Schema.Number }),
    Schema.Struct({
      phase: Schema.Literal("discarded"),
      at: Schema.Number,
      mayHaveArrived: Schema.Boolean,
      cancelledMove: Schema.optionalKey(Schema.Literal(true)),
    }),
  ]),
  /** Null once the VM has the thread, after its deletion, and a day after a discard. */
  payload: Schema.NullOr(
    Schema.Struct({
      launch: BoatKeptLaunch,
      localBase: Schema.optionalKey(GitRefName),
      conversation: Schema.optionalKey(BoatConversation),
      localWorkChoice: BoatSendMessageInput.fields.localWorkChoice,
      project: BoatStartThreadVmInput.fields.project,
      /** The kind of agent behind the launch's model on this server, or null when it is unknown. */
      driver: Schema.NullOr(Schema.String),
      /** Whether the launch has left for the VM, which may have it since. */
      launched: Schema.Boolean,
      fileFallback: Schema.optionalKey(Schema.Literals(["snapshot", "github-branch"])),
      transfer: Schema.optionalKey(
        Schema.Struct({
          token: Schema.String,
          issued: Schema.optionalKey(Schema.Boolean),
          lastActivity: Schema.optionalKey(Schema.Number),
          local: Schema.optionalKey(Schema.Struct({ bytes: Schema.Number, head: Schema.String })),
          previous: Schema.optionalKey(Schema.String.check(Schema.isPattern(TransferIdPattern))),
        }),
      ),
      localWork: Schema.optionalKey(
        Schema.Struct({
          ...BoatLocalWorkInput.fields,
          /** The local branch that is the base, or null for a base without one. */
          branch: Schema.NullOr(Schema.String),
          /** Null when GitHub has everything of it. */
          start: Schema.NullOr(LocalWorkStart),
        }),
      ),
      /**
       * The VM can still have the local work of messages that were taken back, and these branches as
       * they were on this machine then.
       */
      followsDiscarded: Schema.optionalKey(
        Schema.Struct({ branches: Schema.Array(Schema.String) }),
      ),
    }),
  ),
}).check(
  Schema.makeFilter(({ version, original, payload }) => {
    const move = version === 3;
    return move === !!original && (payload === null || move === !!payload.conversation);
  }),
);
export type ThreadSendRecord = typeof ThreadSendRecord.Type;

const RecordJson = Schema.fromJsonString(ThreadSendRecord);
export const decodeThreadSendRecord = Schema.decodeUnknownEffect(RecordJson);
export const encodeThreadSendRecord = Schema.encodeEffect(RecordJson);
export const encodeConversation = Schema.encodeEffect(Schema.fromJsonString(BoatConversation));
export const encodeProject = Schema.encodeEffect(Schema.fromJsonString(BoatThreadProject));
export const encodeKeptLaunch = Schema.encodeEffect(Schema.fromJsonString(BoatKeptLaunch));

/** The window that runs the script of a try. */
const TransferClaim = Schema.Struct({
  id: Schema.String,
  tryId: Schema.String,
  at: Schema.Number,
  started: Schema.Boolean,
});
export type TransferClaim = typeof TransferClaim.Type;
const ClaimJson = Schema.fromJsonString(TransferClaim);
export const decodeTransferClaim = Schema.decodeUnknownEffect(ClaimJson);
export const encodeTransferClaim = Schema.encodeEffect(ClaimJson);

const decodeUpload = Schema.decodeUnknownOption(AttachmentCreateUploadUrlInput);
/** What a VM needs to know before it takes the file, or none for a file that it does not take. */
export const uploadOf = ({ type, name, mimeType, sizeBytes }: ChatAttachment) =>
  decodeUpload({
    type,
    name,
    mimeType: type === "image" ? mimeType.toLowerCase() : mimeType,
    sizeBytes,
  });
