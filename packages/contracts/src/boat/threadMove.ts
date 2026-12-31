import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import {
  OrchestratorMcpThreadImportInput,
  type OrchestratorMcpImportedMessage,
} from "../orchestratorMcp.ts";
import { ProviderInteractionMode, RuntimeMode } from "../providerPolicy.ts";
import { BoatLocalWorkInput } from "./localWork.ts";
import { BoatStartThreadVmInput } from "./threadVm.ts";

const fields = OrchestratorMcpThreadImportInput.fields;
export const BOAT_CONVERSATION_BYTES = 4 * 1024 * 1024;
export const BOAT_MOVE_NOTICE =
  "Attachments, tool outputs and subagent reports stayed in the original thread.";
export const BOAT_MOVE_PREFIX = `This thread was moved here with its conversation. You are now running on a cloud VM. ${BOAT_MOVE_NOTICE} `;
export const BOAT_MOVE_PROMPT_MAX_CHARS = 120_000 - BOAT_MOVE_PREFIX.length;
const encoder = new TextEncoder();

// Same accounting as ThreadHandoff, including escaping, timestamps and a separator per message.
export function boatMessageBytes(message: OrchestratorMcpImportedMessage) {
  return encoder.encode(JSON.stringify(message)).length + 1;
}

const unsettledAt = Schema.optionalKey(Schema.NullOr(IsoDateTime));

export const BoatOriginal = Schema.Struct({
  ...fields.source.fields,
  unsettledAt,
  lastPosition: NonNegativeInt,
});

export type BoatOriginal = typeof BoatOriginal.Type;

export const BoatConversation = Schema.Struct({
  source: fields.source,
  unsettledAt,
  lastPosition: NonNegativeInt,
  title: fields.title,
  modelSelection: fields.modelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  group: fields.group,
  pin: fields.pin,
  messages: fields.messages.check(
    Schema.makeFilter((messages) => {
      let bytes = 0;
      for (const message of messages) {
        bytes += boatMessageBytes(message);
        if (bytes > BOAT_CONVERSATION_BYTES) return "The conversation exceeds 4 MiB.";
        if (!Number.isFinite(Date.parse(message.createdAt))) return "Each message needs a date.";
      }
      return true;
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(BOAT_MOVE_PROMPT_MAX_CHARS)),
  ),
});
export type BoatConversation = typeof BoatConversation.Type;

export const BoatSendConversationInput = Schema.Struct({
  ...BoatStartThreadVmInput.fields,
  baseRef: Schema.optionalKey(GitRefName),
  files: Schema.optionalKey(Schema.Boolean),
  localWork: Schema.optionalKey(BoatLocalWorkInput),
  conversation: BoatConversation,
});
export type BoatSendConversationInput = typeof BoatSendConversationInput.Type;

export const BoatMoveTarget = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export type BoatMoveTarget = typeof BoatMoveTarget.Type;

export const BoatDiscardMoveResult = Schema.Struct({
  mayHaveArrived: Schema.Boolean,
  continuationPrompt: BoatConversation.fields.continuationPrompt,
});
export type BoatDiscardMoveResult = typeof BoatDiscardMoveResult.Type;

export const BoatImportThreadInput = Schema.Struct({
  projectId: ProjectId,
  conversation: BoatConversation,
  folder: Schema.optionalKey(
    Schema.Struct({
      tryId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
      head: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    }),
  ),
  branch: Schema.NullOr(GitRefName),
  /** A ref from GitHub, or null when the files supplied the starting commit. */
  baseRef: Schema.NullOr(GitRefName),
});
export type BoatImportThreadInput = typeof BoatImportThreadInput.Type;

export class BoatImportThreadError extends Schema.TaggedError<BoatImportThreadError>()(
  "BoatImportThreadError",
  { message: Schema.String },
) {}
