import type { Options } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { toVmPaths, type AgentHomes } from "./AgentFilesPack.ts";
import { ThreadVm } from "./ThreadVm.ts";

/** The rules that take something away from Claude in every permission mode, full access included. */
const ClaudeRules = Schema.Struct({
  deny: Schema.Array(Schema.String),
  ask: Schema.Array(Schema.String),
});
export type ClaudeRules = typeof ClaudeRules.Type;

const ClaudeRulesText = Schema.fromJsonString(ClaudeRules);
const decodeRules = Schema.decodeUnknownEffect(ClaudeRulesText);
export const encodeClaudeRules = Schema.encodeSync(ClaudeRulesText);

class ClaudeRulesUnreadableError extends Schema.TaggedError<ClaudeRulesUnreadableError>()(
  "ClaudeRulesUnreadableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "This cloud machine can't read your Claude permission rules, so Claude did not start. Let the thread sleep and wake it again.";
  }
}

type SdkSettings = Exclude<Options["settings"], string | undefined>;
type Permissions = SdkSettings["permissions"];

export const joinPermissions = (
  first: Permissions,
  second: Permissions,
): NonNullable<Permissions> => ({
  ...first,
  ...second,
  deny: [...(first?.deny ?? []), ...(second?.deny ?? [])],
  ask: [...(first?.ask ?? []), ...(second?.ask ?? [])],
});

/**
 * Adds the rules that `applyAgentFiles.raw.mjs` left on this thread VM to the options of a session.
 * They are not in Claude's own settings file, because an agent or an installer can replace that.
 */
export const makeClaudeRulesFromHome = Effect.fn("claudeRules.makeFromHome")(function* ({
  fileSystem,
  path,
}: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const isThreadVm = (yield* ThreadVm) !== undefined;
  const home = yield* HostProcess.HomeDirectory;
  return Effect.fn("claudeRules.addFromHome")(function* <
    A extends { readonly sdkSettings?: SdkSettings },
  >(
    options: A,
  ): Effect.fn.Return<A & { readonly sdkSettings?: SdkSettings }, ClaudeRulesUnreadableError> {
    if (!isThreadVm) return options;
    const rules = yield* fileSystem
      .readFileString(path.join(home, ".t3", "boat", "claude-rules.json"))
      .pipe(
        Effect.flatMap(decodeRules),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
        Effect.mapError((cause) => new ClaudeRulesUnreadableError({ cause })),
      );
    if (rules === null || rules.deny.length + rules.ask.length === 0) return options;
    const { sdkSettings } = options;
    return {
      ...options,
      sdkSettings: {
        ...sdkSettings,
        permissions: joinPermissions(sdkSettings?.permissions, {
          deny: [...rules.deny],
          ask: [...rules.ask],
        }),
      },
    };
  });
});

const FILE_RULE = /^(?:Read|Edit|Write|NotebookEdit|Glob|Grep)\(!?(.*)\)$/s;
/** At the start of a path on a VM. `/home` itself is there, but nobody else's folder in it. */
const EXISTS_ON_VM =
  /^\/\/(?:vm-home(?:\/|$)|(?:bin|boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|tmp|usr|var)(?:\/|$)|home(?:\/?$|\/[^/]*[*?[])|[^/]*[*?[])/;

/** As a rule has it, so with `/` and with `/c` for a Windows drive. */
const asRulePath = (path: string) =>
  path
    .replaceAll("\\", "/")
    .replace(/^([a-z]):/i, (_whole, drive: string) => `/${drive.toLowerCase()}`)
    .replace(/(?<=.)\/+$/, "");
const isWithin = (folder: string, path: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * Tells whether a rule works at home and matches nothing on a VM. That is so for a path that only
 * this machine has, and for a project's folder, because the VM has its clone in another place.
 */
export function makeMatchesNothingOnVm(homes: AgentHomes, projectFolders: ReadonlyArray<string>) {
  const fit = toVmPaths(homes, "/vm-home");
  const home = asRulePath(homes.home);
  // A project that holds the home folder would take the rules for everything in it along.
  const projects = projectFolders.map(asRulePath).filter((folder) => !isWithin(folder, home));
  return (rule: string) => {
    if (rule.startsWith("PowerShell(") || rule === "PowerShell") return true;
    const pattern = FILE_RULE.exec(rule)?.[1];
    if (pattern === undefined) return false;
    if (pattern.startsWith("//") && !EXISTS_ON_VM.test(fit(pattern))) return true;
    const absolute = pattern.startsWith("//")
      ? pattern.slice(1)
      : pattern.startsWith("~/")
        ? `${home}${pattern.slice(1)}`
        : undefined;
    // Up to the first wildcard, and then to the end of the folder before it.
    const fixed = absolute?.replace(/[*?[].*$/s, "");
    if (fixed === undefined) return false;
    const base = fixed === absolute ? fixed : fixed.replace(/\/[^/]*$/, "");
    return projects.some(
      (project) => isWithin(project, base) || (isWithin(base, project) && !isWithin(base, home)),
    );
  };
}
