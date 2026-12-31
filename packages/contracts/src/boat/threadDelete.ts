import * as Schema from "effect/Schema";

import { EnvironmentId, MessageId, NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import { BoatProblem } from "./account.ts";
import { BoatThreadWork } from "./threadCopy.ts";
import { readUnknownAs } from "./unknown.ts";

export const BoatDeleteThreadCopyInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /**
   * For the thread that the VM was made for, which goes with its VM. The server then drops all it has of
   * the VM and never shows or wakes it again. Without it only this thread's copy and message go.
   */
  forgetsVm: Schema.optionalKey(Schema.Boolean),
  /**
   * Leaves a copy that has work which GitHub lacks, and only drops the message. For a delete that this
   * client did not ask the user about. Has no effect with `forgetsVm`.
   */
  keepsWork: Schema.optionalKey(Schema.Boolean),
});
export type BoatDeleteThreadCopyInput = typeof BoatDeleteThreadCopyInput.Type;

/** The thread that the VM was made for. Another thread on it is deleted like one of a linked machine. */
export const BoatDeleteThreadInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /**
   * When this server's key may not delete the VM, fails with `key-not-allowed` and changes nothing. For
   * a user whose other machine can have the right key and cannot be asked now.
   */
  onlyWithVm: Schema.optionalKey(Schema.Boolean),
});
export type BoatDeleteThreadInput = typeof BoatDeleteThreadInput.Type;

export const BoatDeleteThreadResult = Schema.Struct({
  /** `not-found` when Boat had no such VM any more, or never had one. */
  vm: Schema.Literals(["deleted", "not-found", "kept"]),
  /** Null unless `vm` is `kept`. The user can delete that VM on Boat's page. */
  keptBecause: Schema.Union([
    Schema.Null,
    readUnknownAs(
      Schema.Literals([
        /** Boat lets a key delete only the VMs that it created. */
        "key-not-allowed",
        /** The VM could be something else, such as a copy that the user made of it by hand. */
        "not-certain",
      ]),
      "not-certain",
    ),
  ]),
});
export type BoatDeleteThreadResult = typeof BoatDeleteThreadResult.Type;

export const BoatDeleteThreadFailure = readUnknownAs(
  Schema.Union([
    /**
     * Nothing has changed. `boat.deleteThreadCopy` with `forgetsVm` deletes the thread in T3 Code
     * without Boat.
     */
    Schema.Struct({ reason: Schema.Literal("boat"), problem: BoatProblem }),
    Schema.Struct({
      reason: Schema.Literals([
        /** The VM was made for another thread, so nothing has changed. */
        "other-thread",
        /** The VM is dealt with, but this server could not write to its disk. Another try can work. */
        "not-saved",
        /** Only a newer server knows this one. */
        "unknown",
      ]),
    }),
  ]),
  { reason: "unknown" },
);
export type BoatDeleteThreadFailure = typeof BoatDeleteThreadFailure.Type;

export class BoatDeleteThreadError extends Schema.TaggedError<BoatDeleteThreadError>()(
  "BoatDeleteThreadError",
  { failure: BoatDeleteThreadFailure, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    switch (this.failure.reason) {
      case "boat":
        return "Boat did not delete the cloud VM. Nothing has changed.";
      case "other-thread":
        return "This cloud VM belongs to another thread. Nothing has changed.";
      case "not-saved":
        return "The thread could not be removed from this server's disk. Try again.";
      case "unknown":
        return "The cloud thread could not be deleted.";
    }
  }
}

export const BoatReadVmOwnerInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** The oldest thread that the client saw on the VM. It counts when the server knows of none. */
  oldestThreadId: ThreadId,
});
export type BoatReadVmOwnerInput = typeof BoatReadVmOwnerInput.Type;

export const BoatReadThreadLossesInput = Schema.Struct({
  /** The one that the user wants to delete. */
  threadId: ThreadId,
});
export type BoatReadThreadLossesInput = typeof BoatReadThreadLossesInput.Type;

/** What would go with a cloud VM, as its own server sees it now. */
export const BoatThreadLosses = Schema.Struct({
  /**
   * The oldest thread there. Null when the VM has none, could not tell, or is no cloud VM.
   */
  threadId: Schema.NullOr(ThreadId),
  /** How many threads the user has on the VM besides the one that was asked for. */
  otherThreads: NonNegativeInt,
  /**
   * As in the thread's copy, where `saved` here only means that there is some and `savedAt` is null.
   * Null when nobody could look. If the VM no longer has the thread, it is about the oldest one there.
   */
  work: Schema.NullOr(BoatThreadWork),
});
export type BoatThreadLosses = typeof BoatThreadLosses.Type;

export const BoatReadThreadPresenceInput = Schema.Struct({
  threadId: ThreadId,
  checkMove: Schema.optionalKey(Schema.Boolean),
});
export type BoatReadThreadPresenceInput = typeof BoatReadThreadPresenceInput.Type;

export const BoatThreadPresence = Schema.Struct({
  /** `missing` when the machine's disk never had the thread, or is from before it. */
  state: Schema.Literals(["here", "deleted", "missing"]),
  /** Only for checkMove. A thread can exist before its continuation is dispatched. */
  continuation: Schema.optionalKey(Schema.NullOr(MessageId)),
});
export type BoatThreadPresence = typeof BoatThreadPresence.Type;
