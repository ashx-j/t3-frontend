import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, NonNegativeInt } from "../baseSchemas.ts";
import { readUnknownAs } from "./unknown.ts";

/**
 * `missing` means that the source could not give the VM its latest version. `not-removed` means that
 * no server is the source any more, and what one brought is still there.
 */
export const BoatAgentFilesProblemKind = readUnknownAs(
  Schema.Literals(["missing", "not-removed"]),
  "missing",
);
export type BoatAgentFilesProblemKind = typeof BoatAgentFilesProblemKind.Type;

/** A VM that this server could not bring up to date. Its next wake through this server tries again. */
export const BoatAgentFilesProblem = Schema.Struct({
  environmentId: EnvironmentId,
  /** The instructions, skills and other files. */
  files: Schema.optionalKey(BoatAgentFilesProblemKind),
  /** T3 Code's settings, such as the MCP servers. */
  settings: Schema.optionalKey(BoatAgentFilesProblemKind),
  /**
   * The `deny` and `ask` rules of the user's Claude, which count in full access too. They are `missing`,
   * or were `unreadable` when the VM had none, or `incomplete` because one of them cannot go along.
   */
  rules: Schema.optionalKey(
    readUnknownAs(Schema.Literals(["missing", "unreadable", "incomplete"]), "missing"),
  ),
  /** When the newest of them began. A repeat that fails in the same way does not change it. */
  since: IsoDateTime,
});
export type BoatAgentFilesProblem = typeof BoatAgentFilesProblem.Type;

/**
 * `true` makes this server the source of the agent files, MCP secrets included, for every new or waking
 * thread VM, in place of any other. Every agent there can read them. `false` ends that for whichever
 * server it is. Boat keeps the answer on the template, so this fails with `template-missing` before
 * cloud threads are set up.
 */
export const BoatSetAgentSourceInput = Schema.Struct({ enabled: Schema.Boolean });
export type BoatSetAgentSourceInput = typeof BoatSetAgentSourceInput.Type;

/** How many files of a skill `BoatAgentFile` names. */
export const BOAT_AGENT_FILE_MAX_PATHS = 50;

const agentFileFields = {
  /** Whose file or setting it is. */
  agent: readUnknownAs(Schema.Literals(["claude", "codex", "t3", "unknown"]), "unknown"),
  kind: readUnknownAs(
    Schema.Literals([
      "instructions",
      "skill",
      "subagent",
      "command",
      "output-style",
      "workflow",
      "permission",
      "mcp-server",
      "model",
      "hook",
      "status-line",
      "notification",
      "credential-helper",
      "plugin",
      "environment-variable",
      "setting",
      "other",
    ]),
    "other",
  ),
  /**
   * The name of a skill, a server, a variable or a setting, never its value. Else the path in the
   * agent's folder, or from the home folder with `~/` in front.
   */
  name: Schema.String,
};

export const BoatAgentFile = Schema.Struct({
  ...agentFileFields,
  /** 0 for what T3 Code sends as a setting. */
  files: NonNegativeInt,
  sizeBytes: NonNegativeInt,
  /** Where a skill's folder leads that is a link, from the home folder with `~/` in front. */
  linksTo: Schema.optionalKey(Schema.String),
  /**
   * At most `BOAT_AGENT_FILE_MAX_PATHS` of a skill's files, from its folder. Those that are no
   * Markdown come first, the largest in front, because one that should stay is among them.
   */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * How many files and folders of a skill stay behind, so above 0 it arrives incomplete.
   * `leftBehind` has each of them with the skill's name and `/` in front.
   */
  missing: Schema.optionalKey(NonNegativeInt),
});
export type BoatAgentFile = typeof BoatAgentFile.Type;

export const BoatAgentFileLeft = Schema.Struct({
  ...agentFileFields,
  reason: readUnknownAs(
    Schema.Literals([
      /** Its name or its text looks like a password, a key or a token. */
      "looks-like-secret",
      /** The value of a variable never travels. It belongs in Boat's environment. */
      "environment-value",
      /** This version of T3 Code hands over nothing of this kind. */
      "not-supported",
      /** Its type is not the one that the agent takes. */
      "invalid-value",
      /** An MCP server that only an agent's own settings name. T3 Code hands over those of its list. */
      "not-in-t3",
      /** A permission rule that goes along and matches nothing there, such as one for a Windows drive. */
      "not-in-cloud",
      "too-large",
      /** Not under the home folder, so it has no place on a VM. */
      "outside-home",
      /** A link that leads out of its folder, or to a folder that holds the whole home folder. */
      "link-leaves-folder",
      /** Among the files that the agent itself writes, such as sessions and memory. */
      "agent-data",
      /** What a program wrote for itself, such as a database, a log, a history or cookies. */
      "local-data",
      /** Its name starts with a dot. Tools keep settings and sign-ins in such files and folders. */
      "hidden",
      /** A file type that has no meaning in that folder. */
      "unsupported-file",
      /** A folder among the skills without a `SKILL.md`. One that stays behind gives its own reason. */
      "not-a-skill",
      /** `node_modules` and the like, which are made for this machine. */
      "installed-packages",
      /** The agent's own account brings it to every machine. */
      "from-account",
      /** Its address is on this machine or in its network. */
      "unreachable-from-cloud",
      /** It is switched off here. */
      "turned-off",
      "unreadable",
      /** Only a newer server knows this one. */
      "unknown",
    ]),
    "unknown",
  ),
});
export type BoatAgentFileLeft = typeof BoatAgentFileLeft.Type;

/**
 * What this server would hand over now, whether or not it is the source. `leftBehind` has what the user
 * could expect on a VM. It does not list what an agent writes for itself in its own folder, such as
 * sign-ins, sessions, history and memory.
 */
export const BoatAgentFiles = Schema.Struct({
  files: Schema.Array(BoatAgentFile),
  leftBehind: Schema.Array(BoatAgentFileLeft),
});
export type BoatAgentFiles = typeof BoatAgentFiles.Type;
