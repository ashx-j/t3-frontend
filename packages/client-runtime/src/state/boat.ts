import {
  BOAT_KEY_ACTIONS,
  BoatApiKey,
  type BoatAccount,
  type BoatProblem,
} from "@t3tools/contracts/boat/account";
import type { BoatTemplate, BoatTemplateFailure } from "@t3tools/contracts/boat/template";
import type { BoatThreadCopies } from "@t3tools/contracts/boat/threadCopy";
import { BoatThreadSendError, type BoatSendThreadInput } from "@t3tools/contracts/boat/threadSend";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import type { BoatMachineSize } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

import {
  prepareProjectWork,
  refreshProjectWork,
  sendProjectFiles,
} from "../boat/machineTransfer.ts";
import { readConversation, settleOriginal } from "../boat/threadMove.ts";
import { makeThreadBranch } from "../boat/threadResult.ts";
import type { EnvironmentSessions } from "./environmentSessions.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type Marked, withI18nMessage } from "../errors/translatable.ts";
import { awaitSession, resendAfterSocketLoss } from "../operations/commands.ts";
import type * as Persistence from "../platform/persistence.ts";
import { request, requestGuarded } from "../rpc/client.ts";
import { secretRequestReference, type SecretRequestSource } from "../secretRequest.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createRuntimeCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const isSendError = Schema.is(BoatThreadSendError);

const explainsSendError = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.mapError(request, (error) =>
    isSendError(error) ? withI18nMessage(error, threadSendErrorText(error)) : error,
  );

/** Another call with the same input gets the first one's result, so a lost answer needs no question. */
const sendRequest = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  resendAfterSocketLoss(request).pipe(explainsSendError);

const sendCloudThread = (input: BoatSendThreadInput) =>
  awaitSession().pipe(
    Effect.andThen(sendRequest(requestGuarded(BOAT_WS_METHODS.sendThread, input))),
  );

const noThreadCopies = (): BoatThreadCopies => ({
  copies: [],
  copyCount: 0,
  askedAt: null,
  problem: null,
});

export const BOAT_API_KEYS_URL = "https://boat.dev/dashboard?tab=api-keys";
export const BOAT_AGENTS_URL = "https://boat.dev/dashboard?tab=agents";
/** Boat has no page for a single sandbox. */
export const BOAT_SANDBOXES_URL = "https://boat.dev/dashboard?tab=sandboxes";
export const BOAT_BILLING_URL = "https://boat.dev/dashboard?tab=billing";
/** Creates a key that can do what cloud threads need and nothing else. */
export const BOAT_KEY_COMMAND = `boat api-key create t3-code --ttl 365d --actions ${BOAT_KEY_ACTIONS.join(",")}`;

export function createBoatEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry
    | EnvironmentSessions
    | Persistence.EnvironmentCacheStore
    | HttpClient.HttpClient
    | R,
    E
  >,
) {
  return {
    /** The account behind the saved key. Needs `settings:write`, like `checkKey`. */
    account: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:boat:account",
      tag: BOAT_WS_METHODS.account,
    }),
    /** Reads the account with a key that is not saved, so a refused one never replaces a good one. */
    checkKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:check-key",
      tag: BOAT_WS_METHODS.account,
    }),
    /** The template, and the VMs and the first messages that this environment takes care of. */
    cloud: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:boat:cloud",
      tag: BOAT_WS_METHODS.subscribe,
      // A view that opens again makes the server ask Boat again. Its last state comes first.
      idleTtlMs: 0,
    }),
    setUpTemplate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:set-up-template",
      tag: BOAT_WS_METHODS.setUpTemplate,
    }),
    /** What this environment would hand over to cloud VMs. Needs `settings:write`. */
    agentFiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:boat:agent-files",
      tag: BOAT_WS_METHODS.readAgentFiles,
      // The user can have changed a file since a view was last open.
      idleTtlMs: 0,
    }),
    setAgentSource: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:set-agent-source",
      tag: BOAT_WS_METHODS.setAgentSource,
    }),
    noteActivity: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:note-activity",
      tag: BOAT_WS_METHODS.noteActivity,
    }),
    startThreadVm: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:start-thread-vm",
      tag: BOAT_WS_METHODS.startThreadVm,
    }),
    pairThreadVm: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:pair-thread-vm",
      tag: BOAT_WS_METHODS.pairThreadVm,
    }),
    sendThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:send-thread",
      tag: BOAT_WS_METHODS.sendThread,
      execute: sendCloudThread,
    }),
    refreshProjectWork: createRuntimeCommand(runtime, {
      label: "environment-data:boat:refresh-project-work",
      execute: refreshProjectWork,
    }),
    prepareProjectWork: createRuntimeCommand(runtime, {
      label: "environment-data:boat:prepare-project-work",
      execute: prepareProjectWork,
    }),
    sendProjectFiles: createRuntimeCommand(runtime, {
      label: "environment-data:boat:send-project-files",
      execute: sendProjectFiles,
    }),
    retrySend: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:retry-send",
      tag: BOAT_WS_METHODS.retrySend,
      execute: (input) => sendRequest(requestGuarded(BOAT_WS_METHODS.retrySend, input)),
    }),
    /** The conversation of a thread that moves to Cloud. Null while the thread works. */
    readConversation: createEnvironmentCommand(runtime, {
      label: "environment-data:boat:read-conversation",
      execute: readConversation,
    }),
    settleOriginal: createEnvironmentCommand(runtime, {
      label: "environment-data:boat:settle-original",
      execute: settleOriginal,
    }),
    confirmMove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:confirm-move",
      tag: BOAT_WS_METHODS.confirmMove,
    }),
    discardMove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:discard-move",
      tag: BOAT_WS_METHODS.discardMove,
      execute: (input) => sendRequest(requestGuarded(BOAT_WS_METHODS.discardMove, input)),
    }),
    discardSend: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:discard-send",
      tag: BOAT_WS_METHODS.discardSend,
      execute: (input) => sendRequest(requestGuarded(BOAT_WS_METHODS.discardSend, input)),
    }),
    /** Which thread VMs sleep. A failure means that Boat could not be asked, not that they do. */
    readThreadVms: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:read-thread-vms",
      tag: BOAT_WS_METHODS.readThreadVms,
    }),
    /** The newest finished threads whose text this environment keeps, and how much Boat said about them. */
    threadCopies: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:boat:thread-copies",
      tag: BOAT_WS_METHODS.subscribeThreadCopies,
      transform: (updates) =>
        updates.pipe(
          Stream.scan(noThreadCopies, (before, update) => ({ copies: before.copies, ...update })),
          Stream.drop(1),
        ),
      idleTtlMs: 0,
    }),
    /** All of them, for an environment that has more than `threadCopies` lists. */
    allThreadCopies: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:boat:all-thread-copies",
      tag: BOAT_WS_METHODS.readThreadCopies,
      staleTimeMs: Number.POSITIVE_INFINITY,
    }),
    setCopySettlement: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:set-copy-settlement",
      tag: BOAT_WS_METHODS.setCopySettlement,
    }),
    syncThreadStorage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:sync-thread-storage",
      tag: BOAT_WS_METHODS.syncThreadStorage,
    }),
    readWorkChunk: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:read-work-chunk",
      tag: BOAT_WS_METHODS.readWorkChunk,
    }),
    deleteThreadCopy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:delete-thread-copy",
      tag: BOAT_WS_METHODS.deleteThreadCopy,
    }),
    /** Deletes the thread that a VM was made for, and the VM. Can take a minute. */
    deleteThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:delete-thread",
      tag: BOAT_WS_METHODS.deleteThread,
    }),
    /** Which thread a VM was made for. */
    readVmOwner: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:boat:read-vm-owner",
      tag: BOAT_WS_METHODS.readVmOwner,
    }),
    /** What only this VM has. Runs Git there, so only right before a delete. */
    threadLosses: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:boat:thread-losses",
      tag: BOAT_WS_METHODS.readThreadLosses,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    makeThreadBranch: createRuntimeCommand(runtime, {
      label: "environment-data:boat:make-thread-branch",
      execute: makeThreadBranch,
    }),
    /** What GitHub lacks of a draft's base. Runs Git, so only for a draft that goes to Cloud, on each mount. */
    localWork: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:boat:local-work",
      tag: BOAT_WS_METHODS.readLocalWork,
      staleTimeMs: 0,
      execute: (input) => explainsSendError(request(BOAT_WS_METHODS.readLocalWork, input)),
    }),
  };
}

const isBoatApiKey = Schema.is(BoatApiKey);

/** The key typed into `draft`, or the reference to it in `source`; undefined when it is neither. */
export function boatKeyFromDraft(
  draft: string,
  source: SecretRequestSource | null,
): SettingsSecretValue | undefined {
  if (source !== null) return secretRequestReference(source, draft);
  const key = draft.trim();
  return isBoatApiKey(key) ? key : undefined;
}

export function boatProblemText(problem: BoatProblem, resolve: M = mSource): string {
  switch (problem.reason) {
    case "key-missing":
      return resolve(msg("No Boat API key is saved."));
    case "key-unreadable":
      return resolve(msg("This key could not be read."));
    case "key-refused":
      return resolve(msg("Boat refused this key. It is wrong, revoked or expired."));
    case "key-not-allowed":
      return problem.actions.length === 0
        ? resolve(msg("Boat does not let this key read the account."))
        : resolve(msg`This key lacks the action ${{ action: problem.actions.join(", ") }}.`);
    case "payment-required":
      return resolve(msg("This Boat account is out of compute or has no active plan."));
    case "too-many-running":
      return resolve(
        msg(
          "As many sandboxes are running as this Boat account allows. Stop one in Boat, then try again.",
        ),
      );
    case "limit-reached":
      return resolve(msg("Boat is limiting requests. Try again later."));
    case "unreachable":
      return resolve(msg("Boat did not answer. Try again."));
    case "unexpected-answer":
      return resolve(msg("Boat sent an answer that this version of T3 Code cannot read."));
  }
}

/** The error's own sentence, marked for translation. */
function threadSendErrorText({ failure }: BoatThreadSendError): Marked {
  switch (failure.reason) {
    case "invalid-workspace":
      return msg("The workspace does not match this project.");
    case "other-send":
      return msg("Cloud already has another message for this thread.");
    case "not-saved":
      return msg("Your machine could not save the message.");
    case "not-found":
      return msg("Your machine no longer has this message.");
    case "sent":
      return msg("Cloud already has this message.");
    case "may-be-sent":
      return msg("Cloud may already have this message.");
    case "discarded":
      return msg("This message was taken back.");
    case "attachment-unavailable":
      return msg`${{ name: failure.name }} cannot go to Cloud. Attach it again or remove it.`;
    case "attachment-too-large":
      return msg`${{ name: failure.name }} is too large for Cloud. Remove it first.`;
    case "project-not-found":
      return msg("This project is no longer on your machine. Add it again, then send again.");
    case "project-not-on-github":
    case "no-commit-on-github":
      return msg("Cloud needs an update.");
    case "local-work-conflicts":
      return msg(
        "Your checkout has unresolved conflicts or an unfinished merge. Finish that, then send again.",
      );
    case "local-work-too-large": {
      const size = Math.ceil(failure.bytes / 1024 / 1024);
      const limit = Math.floor(failure.maxBytes / 1024 / 1024);
      if (failure.hasUncommitted) {
        return msg`Local work is ${{ size }} MB. The limit is ${{ limit }} MB.`;
      }
      return msg`Unpushed commits are ${{ size }} MB. The limit is ${{ limit }} MB.`;
    }
    case "local-work-unreadable":
      return msg`Git could not read your local work. ${{ reason: failure.message }}`;
  }
}

export function boatTemplatePhaseText(
  phase: Extract<BoatTemplate, { readonly status: "building" }>["phase"],
  resolve: M = mSource,
): string {
  switch (phase) {
    case "starting":
      return resolve(msg("Starting a VM…"));
    case "installing":
      return resolve(msg("Installing T3 Code…"));
    case "running-commands":
      return resolve(msg("Running your commands…"));
    case "stopping":
      return resolve(msg("Saving the VM…"));
  }
}

export function boatTemplateFailureText(
  failure: BoatTemplateFailure,
  resolve: M = mSource,
): string {
  switch (failure.reason) {
    case "boat":
      return failure.problem.reason === "key-not-allowed" && failure.problem.actions.length === 0
        ? resolve(msg("Boat does not let this key set up a VM."))
        : boatProblemText(failure.problem, resolve);
    case "version-not-released":
      return resolve(msg("This version of T3 Code has no release that a VM can install."));
    case "timed-out":
      return resolve(msg("The VM took too long. Try again."));
    case "install-failed":
      return failure.message;
    case "command-failed":
      return failure.exitCode === null
        ? resolve(msg("This setup command took too long."))
        : resolve(msg`This setup command failed with exit code ${{ code: failure.exitCode }}.`);
  }
}

export function boatPlanText(plan: NonNullable<BoatAccount["plan"]>, resolve: M = mSource): string {
  switch (plan.kind) {
    case "trial":
      return resolve(msg("Free trial"));
    case "unlimited":
      return resolve(msg({ context: "Boat plan without limits" })`Unlimited`);
    case "paid":
      return resolve(msg`$${{ dollars: plan.monthlyDollars }} a month`);
  }
}

const dollarAmount = (value: number) => value.toFixed(2).replace(/\.00$/, "");

export function boatComputeText(
  { remainingDollars, totalDollars }: NonNullable<BoatAccount["compute"]>,
  resolve: M = mSource,
): string {
  return resolve(
    msg`$${{ remaining: dollarAmount(remainingDollars) }} of $${{ total: dollarAmount(totalDollars) }}`,
  );
}

/** From https://docs.boat.dev/pricing. Boat's API has a price for `default` only. */
const BOAT_MACHINES: Readonly<
  Record<BoatMachineSize, { cpus: number; memoryGb: number; hourDollars: number }>
> = {
  small: { cpus: 2, memoryGb: 4, hourDollars: 0.018 },
  default: { cpus: 4, memoryGb: 8, hourDollars: 0.036 },
};

export function boatMachineText(size: BoatMachineSize, resolve: M = mSource): string {
  const { cpus, hourDollars, memoryGb } = BOAT_MACHINES[size];
  return resolve(
    msg`${{ cpus }} CPUs, ${{ memory: memoryGb }} GB, $${{ dollars: hourDollars }} an hour`,
  );
}

/** Why Boat would start nothing for this account, or null when it would. */
export function boatStartBlockedText(account: BoatAccount, resolve: M = mSource): string | null {
  if (account.canStart) return null;
  if (account.startBlockedReason !== null) return account.startBlockedReason;
  if (account.sandboxes.running >= account.sandboxes.limit) {
    return resolve(msg("As many sandboxes are running as this account allows."));
  }
  if (account.compute !== null && account.compute.remainingDollars <= 0) {
    return resolve(msg("No compute is left."));
  }
  return resolve(msg("Boat did not say why."));
}
