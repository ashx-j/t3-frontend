import type {
  BoatAgentFile,
  BoatAgentFileLeft,
  BoatAgentFiles,
  BoatAgentFilesProblem,
} from "@t3tools/contracts/boat/agentFiles";
import type { BoatAgentSourceEnd } from "@t3tools/contracts/boat/template";
import { mSource, msg, type M } from "gt-i18n";

type Kind = BoatAgentFile["kind"];
type Reason = BoatAgentFileLeft["reason"];

/** The kinds that get a list, in the order of the page. T3 Code's own settings get none. */
const LISTED_KINDS = [
  "instructions",
  "skill",
  "subagent",
  "command",
  "output-style",
  "workflow",
  "mcp-server",
  "model",
  "setting",
] as const satisfies ReadonlyArray<Kind>;
export type ListedAgentFileKind = (typeof LISTED_KINDS)[number];

/** What the user can change, so that the file goes along the next time. */
const FIXABLE_REASONS = [
  "looks-like-secret",
  "invalid-value",
  "unreadable",
] as const satisfies ReadonlyArray<Reason>;

export interface AgentFileItem extends BoatAgentFile {
  /** What a skill arrives without, named from its folder. */
  readonly without: ReadonlyArray<BoatAgentFileLeft>;
}

export interface AgentFilesByReason {
  readonly reason: Reason;
  readonly items: ReadonlyArray<BoatAgentFileLeft>;
}

export interface AgentFilesOverview {
  readonly fixable: ReadonlyArray<AgentFilesByReason>;
  readonly groups: ReadonlyArray<{
    readonly kind: ListedAgentFileKind;
    readonly items: ReadonlyArray<AgentFileItem>;
    readonly incomplete: number;
  }>;
  readonly hasSettings: boolean;
  /** For information. Leaves out what a skill's own entry says already. */
  readonly staying: ReadonlyArray<AgentFilesByReason>;
}

const isFixable = (reason: Reason) => FIXABLE_REASONS.some((fixable) => fixable === reason);

function byReason(items: ReadonlyArray<BoatAgentFileLeft>): ReadonlyArray<AgentFilesByReason> {
  const reasons = new Map<Reason, Array<BoatAgentFileLeft>>(
    FIXABLE_REASONS.map((reason) => [reason, []]),
  );
  for (const item of items) {
    const same = reasons.get(item.reason);
    if (same === undefined) reasons.set(item.reason, [item]);
    else same.push(item);
  }
  return [...reasons].flatMap(([reason, items]) => (items.length === 0 ? [] : [{ reason, items }]));
}

const skillKey = (agent: string, name: string) => `${agent}/${name.split("/", 1)[0]}`;

const isT3Setting = ({ agent, kind }: BoatAgentFile) => agent === "t3" && kind === "setting";

/** Whether Claude on this machine has `deny` or `ask` rules that go along. */
export const hasClaudeRules = ({ files }: BoatAgentFiles) =>
  files.some(({ agent, name }) => agent === "claude" && /^permissions\.(?:deny|ask)$/.test(name));

/** The report of a machine, as its page shows it. */
export function agentFilesOverview({ files, leftBehind }: BoatAgentFiles): AgentFilesOverview {
  const without = new Map<string, Array<BoatAgentFileLeft>>();
  for (const { agent, kind, missing = 0, name } of files) {
    if (kind === "skill" && missing > 0) without.set(skillKey(agent, name), []);
  }
  const staying: Array<BoatAgentFileLeft> = [];
  for (const left of leftBehind) {
    const slash = left.kind === "skill" ? left.name.indexOf("/") : -1;
    const inSkill = slash === -1 ? undefined : without.get(skillKey(left.agent, left.name));
    inSkill?.push({ ...left, name: left.name.slice(slash + 1) });
    if (inSkill === undefined || isFixable(left.reason)) staying.push(left);
  }
  const groups = LISTED_KINDS.flatMap((kind) => {
    const items = files
      .filter((file) => file.kind === kind && !isT3Setting(file))
      .map((file) => ({ ...file, without: without.get(skillKey(file.agent, file.name)) ?? [] }));
    const incomplete = items.filter(({ missing = 0 }) => missing > 0).length;
    return items.length === 0 ? [] : [{ kind, items, incomplete }];
  });
  return {
    fixable: byReason(staying.filter(({ reason }) => isFixable(reason))),
    groups,
    hasSettings: files.some(isT3Setting),
    staying: byReason(staying.filter(({ reason }) => !isFixable(reason))),
  };
}

export function agentFileKindText(kind: ListedAgentFileKind, resolve: M = mSource): string {
  switch (kind) {
    case "instructions":
      return resolve(msg({ context: "files such as CLAUDE.md and AGENTS.md" })`Instructions`);
    case "skill":
      return resolve(msg({ context: "of coding agents" })`Skills`);
    case "subagent":
      return resolve(msg("Subagents"));
    case "command":
      return resolve(msg({ context: "slash commands of coding agents" })`Commands`);
    case "output-style":
      return resolve(msg("Output styles"));
    case "workflow":
      return resolve(msg({ context: "of coding agents" })`Workflows`);
    case "mcp-server":
      return resolve(msg("MCP servers"));
    case "model":
      return resolve(msg("Custom models"));
    case "setting":
      return resolve(msg("Claude settings"));
  }
}

/** A short title for everything that stays for one reason. */
export function agentFileReasonTitle(reason: Reason, resolve: M = mSource): string {
  switch (reason) {
    case "looks-like-secret":
      return resolve(msg("Likely secrets"));
    case "unreadable":
      return resolve(msg("Could not be read"));
    case "environment-value":
      return resolve(msg("Environment variables"));
    case "not-supported":
      return resolve(msg("Not supported in Cloud yet"));
    case "invalid-value":
      return resolve(msg("Settings with a wrong value"));
    case "not-in-t3":
      return resolve(msg("MCP servers that only your agents know"));
    case "not-in-cloud":
      return resolve(msg("Rules that match nothing in Cloud"));
    case "too-large":
      return resolve(msg("Too large"));
    case "outside-home":
      return resolve(msg("Outside your home folder"));
    case "link-leaves-folder":
      return resolve(msg("Links that lead out of their folder"));
    case "agent-data":
      return resolve(msg("The agents’ own files"));
    case "local-data":
      return resolve(msg("Databases, logs, histories and cookies"));
    case "hidden":
      return resolve(msg("Hidden files and folders"));
    case "unsupported-file":
      return resolve(msg("File types that have no use there"));
    case "not-a-skill":
      return resolve(msg("Folders without a SKILL.md"));
    case "installed-packages":
      return resolve(msg("Installed packages"));
    case "from-account":
      return resolve(msg("Comes with your Claude account"));
    case "unreachable-from-cloud":
      return resolve(msg("MCP servers that only your network can reach"));
    case "turned-off":
      return resolve(msg("MCP servers that are turned off"));
    case "unknown":
      return resolve(msg("Other"));
  }
}

/** What the user can do about it, or why that is so. Null when the title says it all. */
export function agentFileReasonHelp(reason: Reason, resolve: M = mSource): string | null {
  switch (reason) {
    case "looks-like-secret":
      return resolve(
        msg(
          "The name or the text looks like a password, a key or a token. Take that out if the file should go along.",
        ),
      );
    case "unreadable":
      return resolve(
        msg(
          "Repair the link, the permissions or the text of the file. Until then, cloud machines keep the version they have.",
        ),
      );
    case "environment-value":
      return resolve(msg("Set the ones you need in your Boat environment."));
    case "not-supported":
      return resolve(msg("From the agents’ own settings, such as hooks and permissions."));
    case "invalid-value":
      return resolve(
        msg("Correct them in the agent’s settings. Until then, they do not go along."),
      );
    case "not-in-t3":
      return resolve(msg("Add them in Settings → Tools to use them in Cloud."));
    case "not-in-cloud":
      return resolve(
        msg(
          "They are for a path or a tool that cloud machines don’t have. A project is in another folder there.",
        ),
      );
    case "agent-data":
      return resolve(msg("Such as sessions and memory."));
    case "hidden":
      return resolve(msg("Tools keep sign-ins and settings in files that start with a dot."));
    case "installed-packages":
      return resolve(msg("They only work on this machine."));
    case "unknown":
      return resolve(msg("Update T3 Code to see why."));
    case "too-large":
    case "outside-home":
    case "link-leaves-folder":
    case "local-data":
    case "unsupported-file":
    case "not-a-skill":
    case "from-account":
    case "unreachable-from-cloud":
    case "turned-off":
      return null;
  }
}

/** Why a machine no longer shares its files, although nobody said so there. */
export function agentSourceEndText(end: BoatAgentSourceEnd, resolve: M = mSource): string {
  switch (end) {
    case "key-changed":
      return resolve(msg("Turned off, because the Boat API key changed."));
    case "changed-elsewhere":
      return resolve(
        msg("Turned off, because another machine changed it or Cloud was set up from scratch."),
      );
    case "unknown":
      return resolve(msg("Turned off by itself."));
  }
}

/** For a thread whose cloud machine lacks something, or has what the user took back. */
export function agentFilesProblemText(
  { files, rules, settings }: Pick<BoatAgentFilesProblem, "files" | "rules" | "settings">,
  /** The one that found the problem. */
  machine: string,
  resolve: M = mSource,
): { readonly title: string; readonly description: string; readonly isWarning: boolean } {
  const isLeftover = files === "not-removed" || settings === "not-removed";
  const kind = isLeftover ? "not-removed" : "missing";
  const parts = files !== kind ? "settings" : settings !== kind ? "files" : "both";
  if (isLeftover) {
    return {
      isWarning: true,
      title: {
        both: resolve(
          msg("Your instructions, skills and MCP servers are still on this cloud machine"),
        ),
        files: resolve(msg("Your instructions and skills are still on this cloud machine")),
        settings: resolve(msg("Your MCP servers are still on this cloud machine")),
      }[parts],
      description: resolve(
        msg("T3 Code tries to remove them again the next time this thread wakes."),
      ),
    };
  }
  // Before everything else that did not arrive, because the user counts on them.
  if (rules !== undefined) {
    return {
      isWarning: true,
      title: {
        missing: resolve(msg("Your latest Claude permission rules did not reach this thread")),
        unreadable: resolve(msg("This thread runs without your Claude permission rules")),
        incomplete: resolve(msg("Some of your Claude permission rules don’t apply in this thread")),
      }[rules],
      description: {
        missing: resolve(
          msg`Claude can do here what they forbid. T3 Code tries again when this thread wakes while ${{ machine }} is connected.`,
        ),
        unreadable: resolve(
          msg`T3 Code can’t read ~/.claude/settings.json on ${{ machine }}. Repair the file, then let this thread sleep and wake.`,
        ),
        incomplete: resolve(msg`Settings → Cloud on ${{ machine }} shows which ones stay there.`),
      }[rules],
    };
  }
  return {
    isWarning: false,
    title: {
      both: resolve(
        msg("Your latest instructions, skills and MCP servers did not reach this thread"),
      ),
      files: resolve(msg("Your latest instructions and skills did not reach this thread")),
      settings: resolve(msg("Your latest MCP servers did not reach this thread")),
    }[parts],
    description: resolve(
      msg`T3 Code tries again when this thread wakes while ${{ machine }} is connected.`,
    ),
  };
}
