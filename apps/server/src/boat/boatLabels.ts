import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };

/** The labels T3 Code puts on its sandboxes in Boat. */
export const BOAT_LABEL = {
  /** `template`, `spare` or `thread`. */
  role: "t3.role",
  /** The ownership marker of a spare, including while a thread claims it. */
  spare: "t3.spare",
  /** On a VM that was a spare: the variables its thread would have given it, separated by commas. */
  assigned: "t3.assigned",
  /** Next to it: the signature of the starter that prepared the spare. */
  assignedProof: "t3.assigned-proof",
  /** The T3 Code version on it. */
  version: "t3.version",
  /** On a template that is not finished: the environment id of the server that builds it. */
  building: "t3.building",
  /** On a template: the environment id of the server whose agent files go to every thread VM. */
  agentSource: "t3.agent-source",
  /** Next to it: a random value of its own for each time that somebody switched it on. */
  agentSourceId: "t3.agent-source-id",
  /** On a template: the server that built it and a checksum of the setup commands, if it had any. */
  setupCommands: "t3.setup-commands",
  /** On a thread VM: the environment id its server answers under. */
  environment: "t3.environment",
  /** On a thread VM: `<owner>/<repository>`. */
  repository: "t3.repository",
  /** On a thread VM that stopped itself: what it waits for, separated by commas. */
  waitingFor: "t3.waiting-for",
  /** On a thread VM that stopped itself: when its next timer is due, as an ISO time. */
  wakeAt: "t3.wake-at",
} as const;

/**
 * Set through `T3_BOAT_LABELS` by servers under development, so that their threads stay out of the
 * apps of everybody else with the same Boat account.
 */
export const INSTALL_LABEL = "t3boat";

const LABEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/;

export class BoatLabelsInvalidError extends Schema.TaggedError<BoatLabelsInvalidError>()(
  "BoatLabelsInvalidError",
  { entry: Schema.String },
) {
  override get message(): string {
    return `T3_BOAT_LABELS must look like key=value,key=value. This part does not: ${this.entry}`;
  }
}

/** Labels from `T3_BOAT_LABELS` for every sandbox of this server, such as `t3boat=dev`. */
export const extraLabels = Effect.gen(function* () {
  const text = yield* Config.String("T3_BOAT_LABELS").pipe(Config.withDefault(""));
  const labels: Record<string, string> = {};
  for (const entry of text.split(",").map((part) => part.trim())) {
    if (entry === "") continue;
    const at = entry.indexOf("=");
    const key = entry.slice(0, Math.max(at, 0));
    if (!LABEL_KEY.test(key) || key.startsWith("t3.")) {
      return yield* new BoatLabelsInvalidError({ entry });
    }
    labels[key] = entry.slice(at + 1);
  }
  return labels;
});

/**
 * The release that this server puts on its VMs, which is its own version. A development build has
 * no release, so `T3_BOAT_SERVER_VERSION` names one that then counts as this server's version.
 */
export const boatServerVersion = Config.String("T3_BOAT_SERVER_VERSION").pipe(
  Config.withDefault(""),
  Config.map((version) => version.trim() || packageJson.version),
);
