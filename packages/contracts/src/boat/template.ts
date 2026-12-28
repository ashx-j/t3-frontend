import * as Schema from "effect/Schema";

import { EnvironmentId } from "../baseSchemas.ts";
import { BoatProblem } from "./account.ts";
import { readUnknownAs } from "./unknown.ts";

export const BoatSetUpTemplateInput = Schema.Struct({
  /** Also builds a new template when the current one can be used, and then replaces that one. */
  again: Schema.optionalKey(Schema.Boolean),
});
export type BoatSetUpTemplateInput = typeof BoatSetUpTemplateInput.Type;

export const BoatAgentSourceEnd = readUnknownAs(
  Schema.Literals([
    /** The agreement was for another Boat API key. */
    "key-changed",
    /** Another machine became the source or switched it off, or the template was made anew. */
    "changed-elsewhere",
    "unknown",
  ]),
  "unknown",
);
export type BoatAgentSourceEnd = typeof BoatAgentSourceEnd.Type;

const BoatTemplateFailure = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("boat"), problem: BoatProblem }),
  Schema.Struct({
    reason: Schema.Literals([
      /** This server's version was never released, so a VM cannot install it. */
      "version-not-released",
      "timed-out",
    ]),
  }),
  /** `message` is a sentence for the user on what went wrong on the VM, in English. */
  Schema.Struct({ reason: Schema.Literal("install-failed"), message: Schema.String }),
  /** One of the user's setup commands. */
  Schema.Struct({
    reason: Schema.Literal("command-failed"),
    /** Only for a client that may change settings, because the output can hold a secret. */
    command: Schema.optionalKey(Schema.String),
    /** Its last lines. Only for the same clients. */
    output: Schema.optionalKey(Schema.String),
    /** Null when it took too long. */
    exitCode: Schema.NullOr(Schema.Int),
  }),
]);
export type BoatTemplateFailure = typeof BoatTemplateFailure.Type;

const KnownBoatTemplate = Schema.Union([
  /** No key is saved, or Boat has not been asked yet. */
  Schema.Struct({ status: Schema.Literals(["no-key", "checking", "missing"]) }),
  Schema.Struct({ status: Schema.Literal("unavailable"), problem: BoatProblem }),
  Schema.Struct({
    status: Schema.Literal("building"),
    phase: Schema.Literals(["starting", "installing", "running-commands", "stopping"]),
    /** The template that this one replaces starts threads until then. */
    replacesUsable: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    /** The T3 Code version on it. */
    version: Schema.String,
    /** Another version than this server's. No VM starts from it until it is set up again. */
    outdated: Schema.Boolean,
    /**
     * The environment id of the server whose agent files every thread VM gets. Without it nothing is
     * handed over. This server is named only if its own user agreed to it with the current Boat key.
     */
    agentSource: Schema.optionalKey(EnvironmentId),
    /** Why this server stopped being the source without its user saying so. Gone once they decide. */
    agentSourceEnded: Schema.optionalKey(BoatAgentSourceEnd),
    /** This server's setup commands are not the ones that ran on it. */
    setupCommandsChanged: Schema.optionalKey(Schema.Boolean),
    /** Why this server could not replace it the last time. It still starts threads. */
    replaceFailure: Schema.optionalKey(BoatTemplateFailure),
  }),
  Schema.Struct({
    /** And no template is there that starts threads. */
    status: Schema.Literal("failed"),
    failure: BoatTemplateFailure,
  }),
]);
/**
 * The template is a stopped VM with T3 Code and the user's tools. Every thread VM is a fork of it.
 */
export const BoatTemplate = readUnknownAs(KnownBoatTemplate, { status: "checking" });
export type BoatTemplate = typeof BoatTemplate.Type;
