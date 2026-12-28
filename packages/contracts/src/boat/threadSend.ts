import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { OrchestrationV2ThreadLaunchInput, ThreadGroup } from "../orchestrationV2.ts";
import { RuntimeMode } from "../providerPolicy.ts";
import { ThreadPullRequestKey } from "../threadPullRequest.ts";
import { BoatLocalWork, BoatLocalWorkInput } from "./localWork.ts";
import { BoatStartThreadVmInput, KnownBoatThreadVmFailure } from "./threadVm.ts";
import { readUnknownAs } from "./unknown.ts";

export const BoatThreadSendFailure = readUnknownAs(
  Schema.Union([
    /** The VM did not start or cannot be reached. */
    KnownBoatThreadVmFailure,
    /** The VM has no agent that offers this model. The message was not sent. */
    Schema.Struct({ reason: Schema.Literal("model-unavailable"), model: Schema.String }),
    /**
     * The VM has the agent, and it reports an error or no sign-in. The message was not sent. Boat
     * writes the sign-ins when a VM starts, so only a new VM is sure to have the one that the user
     * renewed since.
     */
    Schema.Struct({ reason: Schema.Literal("agent-unavailable"), agent: Schema.String }),
    /** The VM does not have the thread and said why, in English. */
    Schema.Struct({ reason: Schema.Literal("refused"), message: Schema.String }),
    Schema.Struct({
      reason: Schema.Literals([
        /** The VM stopped answering, so it may have the message. Another try cannot send it twice. */
        "no-answer",
        /** Only a newer server knows this one. */
        "unknown",
      ]),
    }),
  ]),
  { reason: "unknown" },
);
export type BoatThreadSendFailure = typeof BoatThreadSendFailure.Type;

export const BOAT_SEND_TEXT_START_MAX_CHARS = 300;

/** The first message of a cloud thread, which this server keeps until the VM has it. */
export const BoatThreadSend = Schema.Struct({
  /** The VM's environment. */
  environmentId: EnvironmentId,
  projectId: ProjectId,
  /** The id that the thread has on the VM. */
  threadId: ThreadId,
  title: Schema.String,
  /** At most `BOAT_SEND_TEXT_START_MAX_CHARS` of the message. Null once it is sent. */
  textStart: Schema.NullOr(Schema.String),
  /** Empty once it is sent. */
  attachments: Schema.Array(Schema.Struct({ name: Schema.String, sizeBytes: NonNegativeInt })),
  createdAt: IsoDateTime,
  /** Null for the VM's default model, when an agent named none and this server has no default. */
  modelSelection: Schema.NullOr(ModelSelection),
  /** Null for the VM's own default. */
  runtimeMode: Schema.NullOr(RuntimeMode),
  /** The group that the thread starts in. */
  group: Schema.NullOr(ThreadGroup),
  /** Null when the send did not ask for it. */
  localWork: Schema.NullOr(BoatLocalWork),
  state: readUnknownAs(
    Schema.Union([
      Schema.Struct({
        phase: Schema.Literal("waiting"),
        /** How far the VM is. */
        vm: Schema.Literals(["starting", "booting", "cloning"]),
      }),
      /** The VM is ready, or wakes, and gets the attachments and the message. */
      Schema.Struct({ phase: Schema.Literal("delivering") }),
      /** The VM has confirmed that it has the thread. */
      Schema.Struct({ phase: Schema.Literal("sent"), sentAt: IsoDateTime }),
      Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadSendFailure }),
      /** Only a newer server knows this one. */
      Schema.Struct({ phase: Schema.Literal("unknown") }),
    ]),
    { phase: "unknown" },
  ),
});
export type BoatThreadSend = typeof BoatThreadSend.Type;

const {
  projectId: _projectId,
  reuseExistingThread: _reuseExistingThread,
  ...ThreadLaunchFields
} = OrchestrationV2ThreadLaunchInput.fields;

/**
 * What the app would give `orchestration.launchThread` on the VM. The VM's project has the id of
 * this server's project. The attachments are uploads on this server.
 */
export const BoatThreadLaunch = Schema.Struct({
  ...ThreadLaunchFields,
  /** The draft's id. The thread keeps it on the VM. */
  threadId: ThreadId,
  workspaceStrategy: Schema.Struct({
    type: Schema.Literal("worktree"),
    /**
     * A branch on GitHub, with or without `origin/`, or the branch that the VM checked out. With
     * `localWork` a local branch, or what the project's folder has checked out.
     */
    baseRef: Schema.optional(GitRefName),
    branch: Schema.optional(GitRefName),
    /** Without it, the VM's own setting. */
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
  initialMessage: ThreadLaunchFields.initialMessage.schema.members[0].mapFields((fields) => ({
    ...fields,
    messageId: MessageId,
  })),
  /** Linked to the thread as soon as the VM has it. */
  pullRequest: Schema.optionalKey(
    Schema.Struct({ ...ThreadPullRequestKey.fields, url: TrimmedNonEmptyString }),
  ),
});
export type BoatThreadLaunch = typeof BoatThreadLaunch.Type;

export const BoatSendThreadInput = Schema.Struct({
  ...BoatStartThreadVmInput.fields,
  /**
   * Takes along what GitHub lacks of the launch's `baseRef`, or without one of what the project's
   * folder has checked out, as it is before the call returns. If there is any, the thread starts from
   * the local branch, whatever `startFromOrigin` says. Default: none.
   */
  localWork: Schema.optionalKey(BoatLocalWorkInput),
  /**
   * Its command and message id name this send. A repeated call has to be equal to the first, and
   * joins it. After a discard the message needs a new command id.
   */
  launch: BoatThreadLaunch,
});
export type BoatSendThreadInput = typeof BoatSendThreadInput.Type;

/**
 * Tries a failed send again. This also repairs a VM whose power is `failed`, which can lose what the
 * VM wrote since Boat's last snapshot.
 */
export const BoatRetrySendInput = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * Moves the send to a new VM with this id, for a VM that is broken or was deleted. Refused with
   * `may-be-sent` once the first VM may have the message.
   */
  newEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type BoatRetrySendInput = typeof BoatRetrySendInput.Type;

export const BoatDiscardSendInput = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * The thread of the message. Without it the call takes back whatever message the VM waits for by
   * then, which can be another one.
   */
  threadId: Schema.optionalKey(ThreadId),
  /**
   * Only stops a send that is still in `packing`, and answers `not-found` for one that this server
   * has taken by now. For a client that has the message itself.
   */
  onlyPacking: Schema.optionalKey(Schema.Boolean),
});
export type BoatDiscardSendInput = typeof BoatDiscardSendInput.Type;

/** Null leaves the choice to the VM, for an agent that named none. */
export const BoatKeptLaunch = BoatThreadLaunch.mapFields((fields) => ({
  ...fields,
  modelSelection: Schema.NullOr(fields.modelSelection),
  runtimeMode: Schema.NullOr(fields.runtimeMode),
}));
export type BoatKeptLaunch = typeof BoatKeptLaunch.Type;

/** Everything to put back into a draft. A repeated call within a day gives the same. */
export const BoatDiscardSendResult = Schema.Struct({
  /** Its attachments are new uploads on this server, which last a day as any upload does. */
  launch: BoatKeptLaunch,
  /**
   * The VM could not be asked, so the thread may still turn up there. `sendThread` then refuses the
   * thread's and the VM's ids, and the message needs new ones.
   */
  mayHaveArrived: Schema.Boolean,
  /** As it was asked for. Sending the message again takes the local work of that moment. */
  localWork: Schema.optionalKey(BoatLocalWorkInput),
});
export type BoatDiscardSendResult = typeof BoatDiscardSendResult.Type;

const GitHubBase = { githubBranch: BoatLocalWork.fields.githubBranch };

export class BoatThreadSendError extends Schema.TaggedError<BoatThreadSendError>()(
  "BoatThreadSendError",
  {
    failure: Schema.Union([
      Schema.Struct({
        reason: Schema.Literals([
          /** This thread or this VM already has a send with another content. */
          "other-send",
          /** This server could not write it to its disk. */
          "not-saved",
          "not-found",
          /** The VM has the message. */
          "sent",
          /** A VM may have this message or one that was discarded, so these ids cannot be used again. */
          "may-be-sent",
          /** This very send was taken back. */
          "discarded",
        ]),
      }),
      /** The rest is about local work, for `localWork` and `boat.readLocalWork` only. */
      Schema.Struct({
        reason: Schema.Literals([
          "project-not-found",
          "project-not-on-github",
          /**
           * The checkout has conflicts or an unfinished merge. The files could have conflict markers,
           * and the VM would not know about the merge. Only for `includeUncommitted`.
           */
          "local-work-conflicts",
        ]),
      }),
      /** The base and GitHub's branches share no commit, as of the checkout's last fetch. */
      Schema.Struct({ reason: Schema.Literal("no-commit-on-github"), ...GitHubBase }),
      Schema.Struct({
        reason: Schema.Literal("local-work-too-large"),
        bytes: NonNegativeInt,
        maxBytes: NonNegativeInt,
        /** Whether the uncommitted part is in it, so that leaving that behind can help. */
        hasUncommitted: Schema.Boolean,
        ...GitHubBase,
      }),
      Schema.Struct({
        reason: Schema.Literal("local-work-unreadable"),
        /** Git's reason, in English. */
        message: Schema.String,
        ...GitHubBase,
      }),
      Schema.Struct({
        reason: Schema.Literals([
          /** This server no longer has the file, or a VM cannot take its type. */
          "attachment-unavailable",
          "attachment-too-large",
        ]),
        name: Schema.String,
      }),
    ]),
  },
) {
  override get message(): string {
    const { failure } = this;
    const megabytes = (bytes: number) => Math.ceil(bytes / 1024 / 1024);
    switch (failure.reason) {
      case "other-send":
        return "Cloud already has another message for this thread.";
      case "not-saved":
        return "Your machine could not save the message.";
      case "not-found":
        return "Your machine no longer has this message.";
      case "sent":
        return "Cloud already has this message.";
      case "may-be-sent":
        return "Cloud may already have this message.";
      case "discarded":
        return "This message was taken back.";
      case "attachment-unavailable":
        return `${failure.name} cannot go to Cloud. Attach it again or remove it.`;
      case "attachment-too-large":
        return `${failure.name} is too large for Cloud. Remove it first.`;
      case "project-not-found":
        return "This project is no longer on your machine.";
      case "project-not-on-github":
        return "The project's `origin` remote is not on GitHub, so a cloud VM cannot clone it.";
      case "no-commit-on-github":
        return "This branch shares no commit with GitHub. Push it, then try again.";
      case "local-work-conflicts":
        return "The checkout has an unfinished merge. Resolve its conflicts and commit it, or send without the uncommitted changes.";
      case "local-work-too-large":
        return `The local work is ${megabytes(failure.bytes)} MB, and at most ${megabytes(failure.maxBytes)} MB can go to a cloud VM.`;
      case "local-work-unreadable":
        return `Git could not read the local work. ${failure.message}`;
    }
  }
}
