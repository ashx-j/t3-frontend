import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import {
  BOAT_AGENT_FILE_MAX_PATHS,
  type BoatAgentFile,
  type BoatAgentFileLeft,
  type BoatAgentFiles,
} from "@t3tools/contracts/boat/agentFiles";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import type * as PlatformError from "effect/PlatformError";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import { hasSecret, isLocalData, isLocalDataName, isSecretFileName } from "./agentFileSecrets.ts";
import type { ClaudeRules } from "./claudeRules.ts";
import {
  claudeSettings,
  claudeSubagent,
  codexSubagent,
  leftInClaudeSettings,
  leftInClaudeState,
  leftInCodexConfig,
  leftInCodexHooks,
} from "./agentHarnessConfig.ts";

/** Raise it when the same files would be written differently, so that every VM gets them again. */
const FORMAT = 1;
/** Boat takes 5 MB of standard input. The paths can get longer when they are fitted to the VM. */
const MAX_ENCODED_BYTES = 4_500_000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_SKILL_BYTES = 10_000_000;
const MAX_SKILL_FILES = 2_000;
const MAX_FOLDER_DEPTH = 10;
/** How deep a `SKILL.md` can be in a folder that groups skills. */
const MAX_SKILL_DEPTH = 3;
/** Claude follows an import of an import up to this far. */
const MAX_IMPORT_HOPS = 4;
const IMPORT_EXTENSIONS = [".md", ".mdx", ".mdc", ".markdown", ".txt"];

/** Below one link in a folder such as `commands`. It can lead to a folder of something else. */
const MAX_LINKED_FILES = 300;
const MAX_FOLDER_FILES = 2_000;
const INSTALLED_NAMES: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv"]);

/** They stay behind without a word, because nobody misses them. */
const UNREPORTED_NAMES: ReadonlySet<string> = new Set([
  ".DS_Store",
  ".git",
  ".gitattributes",
  ".gitignore",
  ".gitkeep",
  "__pycache__",
]);
/** A folder with one of these is an agent's home, or a copy of one. */
const AGENT_HOME_FILES = [".credentials.json", ".claude.json", "auth.json", "history.jsonl"];

/** Folders of the user's own files in each agent's home. Everything else there is the agent's. */
const CLAUDE_FOLDERS = ["rules", "skills", "agents", "commands", "output-styles", "workflows"];
const CODEX_FOLDERS = ["skills", "agents", "prompts"];
/** Always the agent's, also when the user moved them next to their own files. */
const AGENT_DATA_FOLDERS = ["projects", "plugins"];

export interface AgentHomes {
  readonly home: string;
  /** Claude Code's folder, which is `~/.claude` on a VM. */
  readonly claude: string;
  /** Codex's folder, which is `~/.codex` on a VM. */
  readonly codex: string;
  /** Where a link leads that is the home folder. */
  readonly realHome?: string;
}

interface AgentFile {
  /** From the home folder of the VM, with `/` between its parts. */
  readonly path: string;
  readonly executable: boolean;
  readonly content: Uint8Array;
}

export interface AgentFilesPack {
  readonly files: ReadonlyArray<AgentFile>;
  /** The same for the same files on every machine. */
  readonly hash: string;
  /** What the VM keeps, because its source cannot be read now, which is not the same as removed. */
  readonly keeps: {
    /** Files, and folders with all that is in them, as `path` of a file has them. */
    readonly paths: ReadonlyArray<string>;
    /** Every file that an instruction file imports. Set when one of those cannot be read. */
    readonly imports: boolean;
  };
  /** Null while nobody can read them here. */
  readonly rules: ClaudeRules | null;
  /** Whether one of the user's rules cannot go along. */
  readonly dropsRules: boolean;
  readonly report: BoatAgentFiles;
}

type Agent = BoatAgentFile["agent"];
type Kind = BoatAgentFile["kind"];
type LeftReason = BoatAgentFileLeft["reason"];

interface Unit {
  readonly agent: Agent;
  readonly kind: Kind;
  readonly name: string;
  readonly files: ReadonlyArray<AgentFile>;
  readonly details?: Pick<BoatAgentFile, "linksTo" | "missing" | "paths">;
  /** What a settings file holds. The report lists these instead of the file. */
  readonly settings?: ReadonlyArray<string>;
}

const checkName = (name: string): LeftReason | null => {
  if (INSTALLED_NAMES.has(name)) return "installed-packages";
  if (isSecretFileName(name)) return "looks-like-secret";
  if (name.startsWith(".")) return "hidden";
  return isLocalDataName(name) ? "local-data" : null;
};
/** Whether a path in a skill's folder is its `SKILL.md`, or the one of a skill in a group. */
const isSkillFile = (name: string) => {
  const parts = name.split("/");
  return parts.at(-1)?.toLowerCase() === "skill.md" && parts.length <= MAX_SKILL_DEPTH;
};

const sizeOf = (files: ReadonlyArray<AgentFile>) =>
  files.reduce((sum, { content }) => sum + content.byteLength, 0);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Undefined for a file that is not text. */
const textOf = (content: Uint8Array) => {
  if (content.includes(0)) return undefined;
  try {
    return utf8.decode(content);
  } catch {
    return undefined;
  }
};
const latin1 = new TextDecoder("latin1");
const encoder = new TextEncoder();

/** The paths after `@` in Claude's instructions, outside of code. */
function importsIn(text: string): ReadonlyArray<string> {
  const prose = text.replaceAll(/^(```|~~~)[\s\S]*?^\1/gm, "").replaceAll(/`[^`\n]*`/g, "");
  return Array.from(prose.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g), ([, target = ""]) =>
    target.replaceAll("\\ ", " ").replace(/#.*$/, ""),
  );
}

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces a folder on a Windows drive. A text has it with either separator, with a doubled `\` inside
 * of quotes, or as `/c/Users`, which Git Bash uses. The rest of the path gets the VM's separator.
 */
function fitWindowsFolder(folder: string, onVm: string) {
  const [drive = "", ...names] = folder.split(/[\\/]+/).filter((name) => name !== "");
  const paths = new RegExp(
    String.raw`(?<![\w.~})-])(?:${drive}|/${drive.charAt(0)})(\\\\|\\|/)` +
      names.map(escapeRegExp).join(String.raw`(?:\1|/)`) +
      String.raw`(?![\w-]|\.\w)((?:(?:\1|/)[^\s\\/"'<>|\x60]*)*)`,
    "gi",
  );
  return (text: string) =>
    text.replaceAll(
      paths,
      (_path, _separator, rest: string) => onVm + rest.replaceAll(/\\+/g, "/"),
    );
}

/**
 * Replaces the folders of this machine in a text by the ones of a VM with this home folder. The VM
 * says what that is, and it goes into every path, so a long one would fill this machine's memory.
 */
export function toVmPaths({ home, claude, codex, realHome }: AgentHomes, vmHome: string) {
  if (!vmHome.startsWith("/") || vmHome.length > 1024) {
    throw new Error("The cloud VM names no usable home folder.");
  }
  const folders = [
    [claude, `${vmHome}/.claude`],
    [codex, `${vmHome}/.codex`],
    [home, vmHome],
    ...(realHome === undefined ? [] : [[realHome, vmHome] as const]),
  ] as const;
  if (/^[a-z]:[\\/]/i.test(home)) {
    const fits = folders
      .filter(([from]) => /^[a-z]:[\\/]+[^\\/]/i.test(from))
      .toSorted(([left], [right]) => right.length - left.length)
      .map(([from, onVm]) => fitWindowsFolder(from, onVm));
    return (text: string) => fits.reduce((fitted, fit) => fit(fitted), text);
  }
  // The first one that fits wins, and an agent's folder can be in the home folder.
  const pattern = folders
    .map(([from]) => from)
    .filter((from) => /[\\/][^\\/]/.test(from))
    .toSorted((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join("|");
  if (pattern === "") return (text: string) => text;
  const paths = new RegExp(`(?<![\\w.~})-])(?:${pattern})(?![\\w-]|\\.\\w)`, "g");
  const replacements = new Map<string, string>(folders.toReversed());
  return (text: string) => text.replaceAll(paths, (from) => replacements.get(from) ?? from);
}

const NO_RULES: ClaudeRules = { deny: [], ask: [] };
export const KEEPS_NOTHING: AgentFilesPack["keeps"] = { paths: [], imports: false };

const gzip = NodeUtil.promisify(NodeZlib.gzip);
const gzipJson = (value: object) => gzip(JSON.stringify(value));

interface AgentFilesInput extends Pick<AgentFilesPack, "files" | "hash" | "keeps"> {
  /** The text of the rules file, null to take it away, or undefined to keep the one that is there. */
  readonly rules?: string | null | undefined;
}
const toInput = (
  { files, hash, keeps, rules }: AgentFilesInput,
  fitText: (text: string) => string,
) => ({
  hash,
  keeps,
  rules,
  files: files.map(({ path, executable, content }) => {
    const text = textOf(content);
    return text === undefined
      ? { path, executable, base64: Buffer.from(content).toString("base64") }
      : { path, executable, text: fitText(text) };
  }),
});

/** The standard input of `applyAgentFiles.raw.mjs`. Compresses it outside of the event loop. */
export const encodeScriptInput = Effect.fn("AgentFiles.encodeInput")(function* (input: object) {
  const compressed = yield* Effect.promise(() => gzipJson(input));
  return compressed.toString("base64");
});

/** The same for its `apply`. */
export const encodeAgentFiles = (
  pack: AgentFilesInput,
  fitText: (text: string) => string = (text) => text,
) => encodeScriptInput(toInput(pack, fitText));

/** Whether nothing is there, as opposed to something that cannot be read, such as a dead link. */
const isGone = Effect.fnUntraced(function* (
  file: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* Effect.result(fs.realPath(file));
  if (Result.isSuccess(resolved)) return false;
  if (resolved.failure.reason._tag !== "NotFound") return false;
  if (yield* fs.readLink(file).pipe(Effect.isSuccess)) return false;
  const parent = path.dirname(file);
  if (parent === file || (yield* fs.realPath(parent).pipe(Effect.isSuccess))) return true;
  return yield* isGone(parent);
});

/** Claude reads UTF-16 as well, which some Windows editors write. */
const settingsText = (content: Uint8Array) => {
  const [first, second] = content;
  const isBigEndian = first === 0xfe && second === 0xff;
  const isUtf16 = isBigEndian || (first === 0xff && second === 0xfe);
  return new TextDecoder(isUtf16 ? (isBigEndian ? "utf-16be" : "utf-16le") : "utf-8").decode(
    content,
  );
};

/** What travels of a settings file of Claude. Undefined without one, null if it cannot be read. */
export const readClaudeSettings = Effect.fn("AgentFiles.readClaudeSettings")(function* (
  file: string,
  matchesNothingOnVm?: (rule: string) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const content = yield* fs.readFile(file).pipe(Effect.option);
  if (Option.isNone(content)) return (yield* isGone(file)) ? undefined : null;
  return claudeSettings(settingsText(content.value), matchesNothingOnVm) ?? null;
});

/**
 * Reads the user's own files out of the agents' folders. Takes only what is listed here by name, so
 * a sign-in, a session or a file that a later version of an agent adds never gets in.
 */
export const packAgentFiles = Effect.fn("AgentFiles.pack")(function* (
  homes: AgentHomes,
  matchesNothingOnVm?: (rule: string) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const units: Array<Unit> = [];
  const leftBehind: Array<BoatAgentFileLeft> = [];
  const leave = (agent: Agent, kind: Kind, name: string, reason: LeftReason) =>
    void leftBehind.push({ agent, kind, name, reason });
  const keptPaths: Array<string> = [];
  let keepsImports = false;
  /** The same for something with a place on the VM. */
  const leaveAt = (onVm: string, agent: Agent, kind: Kind, name: string, reason: LeftReason) => {
    leave(agent, kind, name, reason);
    if (reason === "unreadable") keptPaths.push(onVm);
  };

  const realPath = (file: string) => fs.realPath(file).pipe(Effect.option);
  const orItself = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file));
  const isWithin = (folder: string, file: string) => {
    const relative = path.relative(folder, file);
    return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
  };

  const agentsSkills = path.join(homes.home, ".agents", "skills");
  const realHome = yield* orItself(homes.home);
  const agentFolders = [
    { root: yield* orItself(homes.claude), folders: CLAUDE_FOLDERS },
    { root: yield* orItself(homes.codex), folders: CODEX_FOLDERS },
  ];
  const skillFolders = yield* Effect.forEach(
    [path.join(homes.claude, "skills"), path.join(homes.codex, "skills"), agentsSkills],
    orItself,
  ).pipe(Effect.map((folders) => folders.filter((folder) => !isWithin(folder, realHome))));

  const ownFolders = yield* Effect.forEach(
    [
      ...CLAUDE_FOLDERS.map((name) => path.join(homes.claude, name)),
      ...CODEX_FOLDERS.map((name) => path.join(homes.codex, name)),
      agentsSkills,
    ],
    orItself,
  );
  const holdsOneOf = (folders: ReadonlyArray<string>, target: string) =>
    folders.some((folder) => isWithin(target, folder));

  /** Where the links in the agents' folders lead that are not to the user's own files. */
  const linkedAgentData: Array<string> = [];
  const addAgentData = Effect.fnUntraced(function* (
    folder: string,
    names: ReadonlyArray<string>,
    isPrivate: (name: string, target: string) => boolean = () => true,
  ) {
    for (const name of names) {
      const target = yield* realPath(path.join(folder, name));
      if (Option.isNone(target) || !isPrivate(name, target.value)) continue;
      // One that holds a home folder would leave nothing to hand over.
      const homeFolders = [realHome, ...agentFolders.map(({ root }) => root)];
      if (!holdsOneOf(homeFolders, target.value)) linkedAgentData.push(target.value);
    }
  });
  const namesIn = (folder: string) =>
    fs.readDirectory(folder).pipe(Effect.orElseSucceed((): Array<string> => []));
  // Claude keeps one file next to its folder.
  yield* addAgentData(homes.home, [".claude.json"]);
  for (const { root, folders } of agentFolders) {
    const names = yield* namesIn(root);
    yield* addAgentData(
      root,
      names.filter((name) => !folders.includes(name) && !name.endsWith(".md")),
      // A link of the user's own to a dotfiles folder says nothing about what is in it.
      (name, target) => AGENT_DATA_FOLDERS.includes(name) || !holdsOneOf(ownFolders, target),
    );
  }
  // Some people link what is in these.
  const projects = path.join(homes.claude, "projects");
  for (const folder of [
    path.join(homes.claude, "hooks"),
    path.join(homes.codex, "rules"),
    path.join(homes.claude, "plugins"),
    projects,
  ]) {
    yield* addAgentData(folder, yield* namesIn(folder));
  }
  yield* addAgentData(
    projects,
    (yield* namesIn(projects)).map((name) => path.join(name, "memory")),
  );

  /** Whether a real path is among an agent's own files. A link or an import can lead there. */
  const isAgentData = (file: string) =>
    linkedAgentData.some((target) => isWithin(target, file)) ||
    agentFolders.some(({ root, folders }) => {
      if (!isWithin(root, file)) return false;
      const [first = "", ...rest] = path.relative(root, file).split(path.sep);
      return rest.length === 0 && first.endsWith(".md") ? false : !folders.includes(first);
    });

  /** Whether a link's target is, or is in, something that is a secret by its name. */
  const isSecretPlace = (file: string) =>
    (isWithin(realHome, file) ? path.relative(realHome, file) : file)
      .split(path.sep)
      .some(isSecretFileName);
  /**
   * Whether a link's target is private by a name in its path, which the name of the link can hide. In
   * one of `folders` every part below it counts, and elsewhere only the last. `own` never does.
   */
  const checkTarget = (target: string, folders: ReadonlyArray<string>, own?: string) => {
    const folder = folders.find((folder) => isWithin(folder, target));
    const parts =
      folder === undefined
        ? [path.basename(target)]
        : path.relative(folder, target).split(path.sep);
    for (const part of parts) {
      const reason = part === own ? null : checkName(part);
      if (reason !== null) return reason;
    }
    return folder === undefined && isSecretPlace(own === undefined ? target : path.dirname(target))
      ? "looks-like-secret"
      : null;
  };

  /** Where a file of this machine goes on a VM, or null for one outside of the home folder. */
  const toVm = (file: string) => {
    for (const [folder, onVm] of [
      [homes.claude, ".claude/"],
      [homes.codex, ".codex/"],
      [homes.home, ""],
    ] as const) {
      if (isWithin(folder, file)) {
        return onVm + path.relative(folder, file).split(path.sep).join("/");
      }
    }
    return null;
  };

  /** `target` is the real path that was checked. A link that leads elsewhere by now is not read. */
  const readFile = Effect.fnUntraced(
    function* (file: string, target: string) {
      const { mode, size, type } = yield* fs.stat(target);
      if (type !== "File") return "unsupported-file" as const;
      if (isSecretFileName(path.basename(file)) || isSecretFileName(path.basename(target))) {
        return "looks-like-secret" as const;
      }
      if (Number(size) > MAX_FILE_BYTES) return "too-large" as const;
      const content = yield* fs.readFile(target);
      if ((yield* fs.realPath(file)) !== target) return "unreadable" as const;
      const text = latin1.decode(content);
      if (isLocalData(text)) return "local-data" as const;
      if (hasSecret(text)) return "looks-like-secret" as const;
      // Windows has no mode for it, so a script counts by its first line.
      const isScript = content[0] === 0x23 && content[1] === 0x21;
      return { content, executable: isScript || (mode & 0o111) !== 0 };
    },
    Effect.orElseSucceed(() => "unreadable" as const),
  );

  interface Found {
    readonly file: string;
    readonly target: string;
    /** From the folder that was looked through, with `/` between its parts. */
    readonly name: string;
  }
  interface Left {
    /** Empty for the folder itself. */
    readonly name: string;
    readonly reason: LeftReason;
  }
  /**
   * Every file below a folder, in order, and what stays behind: what is hidden, an agent's own or
   * private by its name. Follows a link only when `follows` allows its target, and in a linked folder
   * only links that stay in it.
   */
  const filesIn = Effect.fn("AgentFiles.filesIn")(function* (
    root: string,
    options: {
      /** The real path of `root` that was checked. */
      readonly target: string;
      readonly follows: (target: string) => boolean;
      /** Real paths in which every part of a link's target counts. */
      readonly folders: ReadonlyArray<string>;
      readonly limit: number;
      /** For the files below each link to a folder. */
      readonly linkLimit?: number;
      /** Whether `root` is itself a linked folder. */
      readonly isLink?: boolean;
    },
  ) {
    const { linkLimit = Infinity } = options;
    const found: Array<Found> = [];
    const left: Array<Left> = [];
    // Within the span of the whole folder.
    const visit = Effect.fnUntraced(
      function* (
        folder: string,
        checked: string,
        prefix: string,
        parents: ReadonlyArray<string>,
        /** The linked folder that this one is in or is, and how many files there can be with it. */
        link: { readonly target: string; readonly limit: number } | undefined,
      ): Effect.fn.Return<void, PlatformError.PlatformError> {
        const name = prefix.slice(0, -1);
        const real = yield* fs.realPath(folder);
        // Somebody swapped it for a link since.
        if (real !== checked) return void left.push({ name, reason: "unreadable" });
        if (parents.includes(real)) return;
        if (parents.length > MAX_FOLDER_DEPTH) return void left.push({ name, reason: "too-large" });
        const entries = yield* fs.readDirectory(real);
        if (prefix !== "" && AGENT_HOME_FILES.some((name) => entries.includes(name))) {
          return void left.push({ name, reason: "agent-data" });
        }
        for (const entry of entries.toSorted()) {
          if (found.length > Math.min(options.limit, link?.limit ?? Infinity)) return;
          if (UNREPORTED_NAMES.has(entry)) continue;
          const name = prefix + entry;
          const leaves = (reason: LeftReason) => void left.push({ name, reason });
          const badName = checkName(entry);
          if (badName !== null) {
            leaves(badName);
            continue;
          }
          const file = path.join(folder, entry);
          const resolved = yield* realPath(file);
          if (Option.isNone(resolved)) {
            leaves("unreadable");
            continue;
          }
          const target = resolved.value;
          if (isAgentData(target)) {
            leaves("agent-data");
            continue;
          }
          const isLink = target !== path.join(real, entry);
          if (isLink) {
            if (link === undefined ? !options.follows(target) : !isWithin(link.target, target)) {
              leaves("link-leaves-folder");
              continue;
            }
            const badTarget = checkTarget(target, link ? [link.target] : options.folders);
            if (badTarget !== null) {
              leaves(badTarget);
              continue;
            }
          }
          const { type } = yield* fs.stat(target);
          if (type !== "Directory") {
            found.push({ file, target, name });
            continue;
          }
          const before = { found: found.length, left: left.length };
          const linked = link ?? (isLink ? { target, limit: before.found + linkLimit } : undefined);
          yield* visit(file, target, `${name}/`, [...parents, real], linked);
          if (link === undefined && linked !== undefined && found.length > linked.limit) {
            found.length = before.found;
            left.length = before.left;
            leaves("too-large");
          }
        }
      },
      (effect, _folder, _checked, prefix) =>
        effect.pipe(
          Effect.catch(() =>
            Effect.sync(() => void left.push({ name: prefix.slice(0, -1), reason: "unreadable" })),
          ),
        ),
    );
    const link = options.isLink ? { target: options.target, limit: linkLimit } : undefined;
    yield* visit(root, options.target, "", [], link);
    const limit = Math.min(options.limit, link?.limit ?? Infinity);
    return found.length > limit
      ? { found: [], left: [{ name: "", reason: "too-large" as const }] }
      : { found, left };
  });

  const packSkill = Effect.fnUntraced(function* (
    agent: Agent,
    folder: string,
    vmFolder: string,
    skill: string,
  ) {
    const onVm = `${vmFolder}/${skill}`;
    const leaveSkill = (reason: LeftReason) => leaveAt(onVm, agent, "skill", skill, reason);
    const root = yield* realPath(folder);
    if (Option.isNone(root)) return leaveSkill("unreadable");
    if (isAgentData(root.value) || isWithin(root.value, realHome)) return leaveSkill("agent-data");
    const isLink = root.value !== path.join(yield* orItself(path.dirname(folder)), skill);
    const folders = [root.value, ...skillFolders];
    if (isLink) {
      // A skill can be about secrets and have that name.
      const badTarget = checkTarget(root.value, skillFolders, skill);
      if (badTarget !== null) return leaveSkill(badTarget);
    }
    const { found, left } = yield* filesIn(folder, {
      target: root.value,
      follows: (target) => folders.some((allowed) => isWithin(allowed, target)),
      folders,
      limit: MAX_SKILL_FILES,
    });
    const files: Array<AgentFile> = [];
    for (const { file, name, target } of found) {
      const read = yield* readFile(file, target);
      if (typeof read === "string") {
        left.push({ name, reason: read });
        continue;
      }
      files.push({ path: `${onVm}/${name}`, ...read });
      if (sizeOf(files) > MAX_SKILL_BYTES) return leaveSkill("too-large");
    }
    // Without its `SKILL.md` the rest is of no use to an agent.
    const main = left.find(({ name }) => name === "" || name.toLowerCase() === "skill.md");
    if (main !== undefined) return leaveSkill(main.reason);
    if (!files.some((file) => isSkillFile(file.path.slice(onVm.length + 1)))) {
      const inGroup =
        left.find(({ name }) => isSkillFile(name)) ??
        left.find(({ reason }) => reason === "unreadable");
      return leaveSkill(inGroup?.reason ?? "not-a-skill");
    }
    for (const { name, reason } of left) {
      leaveAt(`${onVm}/${name}`, agent, "skill", `${skill}/${name}`, reason);
    }
    const isMarkdown = (file: AgentFile) => (file.path.endsWith(".md") ? 1 : 0);
    const paths = files
      .toSorted((a, b) => isMarkdown(a) - isMarkdown(b) || sizeOf([b]) - sizeOf([a]))
      .slice(0, BOAT_AGENT_FILE_MAX_PATHS)
      .map((file) => file.path.slice(onVm.length + 1));
    const linksTo = isWithin(realHome, root.value)
      ? `~/${path.relative(realHome, root.value).split(path.sep).join("/")}`
      : root.value;
    units.push({
      agent,
      kind: "skill",
      name: skill,
      files,
      details: { paths, missing: left.length, ...(isLink ? { linksTo } : {}) },
    });
  });

  const packSkills = Effect.fnUntraced(function* (agent: Agent, folder: string, vmFolder: string) {
    const names = yield* fs.readDirectory(folder).pipe(Effect.option);
    if (Option.isNone(names)) {
      if (!(yield* isGone(folder))) leaveAt(vmFolder, agent, "skill", vmFolder, "unreadable");
      return;
    }
    const real = yield* orItself(folder);
    const badTarget = isWithin(real, realHome) ? "agent-data" : checkTarget(real, []);
    if (badTarget !== null) return leave(agent, "skill", vmFolder, badTarget);
    for (const name of names.value.toSorted()) {
      if (UNREPORTED_NAMES.has(name)) continue;
      // Codex keeps its own skills in `.system`.
      if (name.startsWith(".")) {
        leave(agent, "skill", name, "hidden");
        continue;
      }
      if (agent === "claude" && name === "synced") {
        leave(agent, "skill", name, "from-account");
        continue;
      }
      const skill = path.join(folder, name);
      const isFile = yield* fs.stat(skill).pipe(
        Effect.map(({ type }) => type === "File"),
        Effect.orElseSucceed(() => false),
      );
      if (!isFile) yield* packSkill(agent, skill, vmFolder, name);
    }
  });

  /** Files of one type in a folder of an agent, and in the folders below it. */
  const packFolder = Effect.fnUntraced(function* (
    agent: "claude" | "codex",
    kind: Kind,
    folderName: string,
    extension: string,
    /** Undefined for a file that cannot be read. */
    rewrite?: (text: string) => ReturnType<typeof codexSubagent>,
  ) {
    const folder = path.join(homes[agent], folderName);
    const leaves = (name: string, reason: LeftReason) =>
      leaveAt(`.${agent}/${name}`, agent, kind, name, reason);
    const real = yield* realPath(folder);
    if (Option.isNone(real)) {
      if (!(yield* isGone(folder))) leaves(folderName, "unreadable");
      return [];
    }
    if (isAgentData(real.value) || isWithin(real.value, realHome)) {
      leaves(folderName, "agent-data");
      return [];
    }
    const isLink = real.value !== path.join(yield* orItself(homes[agent]), folderName);
    const badTarget = isLink ? checkTarget(real.value, []) : null;
    if (badTarget !== null) {
      leaves(folderName, badTarget);
      return [];
    }
    const packed: Array<Found & { readonly text: string }> = [];
    const { found, left } = yield* filesIn(folder, {
      target: real.value,
      follows: (target) => !isWithin(target, realHome),
      folders: [real.value],
      limit: MAX_FOLDER_FILES,
      linkLimit: MAX_LINKED_FILES,
      isLink,
    });
    for (const { name, reason } of left) {
      leaves(name === "" ? folderName : `${folderName}/${name}`, reason);
    }
    for (const { file, name: nameInFolder, target } of found) {
      const name = `${folderName}/${nameInFolder}`;
      // A link can have the right name and lead to something else.
      const isSupported = [file, target].every((name) => name.endsWith(extension));
      const read = isSupported ? yield* readFile(file, target) : "unsupported-file";
      if (typeof read === "string") {
        leaves(name, read);
        continue;
      }
      let text = textOf(read.content);
      if (text !== undefined && rewrite !== undefined) {
        const rewritten = rewrite(text);
        for (const { kind, name: key, reason } of rewritten?.left ?? []) {
          leave(agent, kind, `${name}: ${key}`, reason);
        }
        text = rewritten?.text;
      }
      if (text === undefined) {
        leaves(name, "unreadable");
        continue;
      }
      units.push({
        agent,
        kind,
        name,
        files: [{ path: `.${agent}/${name}`, content: encoder.encode(text), executable: false }],
      });
      packed.push({ file, target, name, text });
    }
    return packed;
  });

  /** Nobody knows which files an unreadable one imports, so the VM keeps all of them. */
  const leaveInstructions = (
    onVm: string,
    agent: "claude" | "codex",
    name: string,
    reason: LeftReason,
  ) => {
    leaveAt(onVm, agent, "instructions", name, reason);
    if (agent === "claude") keepsImports ||= reason === "unreadable";
  };
  const isImport = (file: string) => IMPORT_EXTENSIONS.includes(path.extname(file).toLowerCase());
  const imported = new Set<string>();
  /** The files that Claude reads because an instruction file names them. */
  const packImports = Effect.fn("AgentFiles.packImports")(function* (
    file: string,
    text: string,
    hops: number,
  ): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    if (hops > MAX_IMPORT_HOPS) return;
    const real = yield* orItself(file);
    for (const written of importsIn(text)) {
      const places = (target: string): ReadonlyArray<readonly [at: string, from: string]> => {
        if (target.startsWith("~/")) {
          const inHome = path.join(homes.home, target.slice(2));
          return [[inHome, inHome]];
        }
        // A linked file can mean its neighbours at either end of the link.
        const at = path.resolve(path.dirname(file), target);
        return [
          [at, at],
          [at, path.resolve(path.dirname(real), target)],
        ];
      };
      // The end of a sentence can follow the path. Most words after an `@` are no file at all.
      const candidates = [written, written.replace(/[.,;:!?)\]'"]+$/, "")].flatMap(places);
      const found = yield* Effect.findFirst(candidates, ([, from]) =>
        fs.stat(from).pipe(
          Effect.map(({ type }) => type === "File"),
          Effect.orElseSucceed(() => false),
        ),
      );
      // Most of what is no file is a word, such as somebody's name.
      const unread = Option.isSome(found)
        ? found
        : yield* Effect.findFirst(
            candidates.filter(([, from]) => isImport(from)),
            ([, from]) => Effect.map(isGone(from), (gone) => !gone),
          );
      if (Option.isNone(unread)) continue;
      const [at, from] = unread.value;
      if (imported.has(at)) continue;
      imported.add(at);
      const onVm = toVm(at);
      const name = isWithin(homes.claude, at)
        ? path.relative(homes.claude, at).split(path.sep).join("/")
        : onVm === null
          ? at
          : `~/${onVm}`;
      const target = yield* orItself(from);
      const badTarget =
        path.basename(target) === path.basename(from) ? null : checkTarget(target, []);
      const read =
        isAgentData(at) || isAgentData(target)
          ? "agent-data"
          : onVm === null
            ? "outside-home"
            : isSecretPlace(target)
              ? "looks-like-secret"
              : (badTarget ??
                ([from, target].every(isImport)
                  ? yield* readFile(from, target)
                  : "unsupported-file"));
      if (typeof read === "string" || onVm === null) {
        const reason = typeof read === "string" ? read : "outside-home";
        leaveInstructions(onVm ?? at, "claude", name, reason);
        continue;
      }
      const { content } = read;
      units.push({
        agent: "claude",
        kind: "instructions",
        name,
        files: [{ path: onVm, content, executable: false }],
      });
      yield* packImports(at, textOf(content) ?? "", hops + 1);
    }
  });

  const packInstructions = Effect.fnUntraced(function* (agent: "claude" | "codex", name: string) {
    const file = path.join(homes[agent], name);
    if (yield* isGone(file)) return;
    const leaves = (reason: LeftReason) =>
      leaveInstructions(`.${agent}/${name}`, agent, name, reason);
    const resolved = yield* realPath(file);
    if (Option.isNone(resolved)) return leaves("unreadable");
    const target = resolved.value;
    if (isAgentData(target)) return leaves("agent-data");
    const badTarget = checkTarget(target, []);
    if (badTarget !== null) return leaves(badTarget);
    if (!target.endsWith(".md")) return leaves("unsupported-file");
    const read = yield* readFile(file, target);
    if (typeof read === "string") return leaves(read);
    imported.add(file);
    units.push({
      agent,
      kind: "instructions",
      name,
      files: [{ path: `.${agent}/${name}`, content: read.content, executable: false }],
    });
    if (agent === "claude") yield* packImports(file, textOf(read.content) ?? "", 1);
  });

  /** Names what a config file holds. The file itself never travels. */
  const reportConfig = Effect.fnUntraced(function* (
    agent: "claude" | "codex",
    file: string,
    namesIn: typeof leftInClaudeSettings,
  ) {
    if (yield* isGone(file)) return;
    const text = yield* fs.readFileString(file).pipe(Effect.option);
    const left = Option.isNone(text) ? undefined : namesIn(text.value);
    if (left === undefined) return leave(agent, "setting", path.basename(file), "unreadable");
    for (const { kind, name, reason } of left) leave(agent, kind, name, reason);
  });

  const packClaudeSettings = Effect.fnUntraced(function* () {
    const name = "settings.json";
    const onVm = `.claude/${name}`;
    const found = yield* readClaudeSettings(path.join(homes.claude, name), matchesNothingOnVm);
    if (found === undefined) return { rules: NO_RULES, dropsRules: false };
    if (found === null) {
      leaveAt(onVm, "claude", "setting", name, "unreadable");
      return { rules: null, dropsRules: false };
    }
    const { dropsRules, left, names, rules, text } = found;
    for (const { kind, name, reason } of left) leave("claude", kind, name, reason);
    if (names.length > 0) {
      units.push({
        agent: "claude",
        kind: "setting",
        name,
        files:
          text === "" ? [] : [{ path: onVm, content: encoder.encode(text), executable: false }],
        settings: names,
      });
    }
    return { rules, dropsRules };
  });

  /** Names a folder that never travels, if it is there. */
  const reportFolder = Effect.fnUntraced(function* (
    agent: "claude" | "codex",
    kind: Kind,
    name: string,
  ) {
    const isThere = yield* fs
      .exists(path.join(homes[agent], name))
      .pipe(Effect.orElseSucceed(() => false));
    if (isThere) leave(agent, kind, name, "not-supported");
  });

  yield* packInstructions("claude", "CLAUDE.md");
  for (const { file, text } of yield* packFolder("claude", "instructions", "rules", ".md")) {
    yield* packImports(file, text, 1);
  }
  keepsImports ||= keptPaths.some((onVm) => onVm.startsWith(".claude/rules"));
  yield* packSkills("claude", path.join(homes.claude, "skills"), ".claude/skills");
  yield* packFolder("claude", "subagent", "agents", ".md", claudeSubagent);
  yield* packFolder("claude", "command", "commands", ".md");
  yield* packFolder("claude", "output-style", "output-styles", ".md");
  yield* packFolder("claude", "workflow", "workflows", ".js");
  yield* packInstructions("codex", "AGENTS.md");
  yield* packInstructions("codex", "AGENTS.override.md");
  yield* packSkills("codex", agentsSkills, ".agents/skills");
  yield* packSkills("codex", path.join(homes.codex, "skills"), ".codex/skills");
  yield* packFolder("codex", "subagent", "agents", ".toml", codexSubagent);
  yield* packFolder("codex", "command", "prompts", ".md");
  // Codex writes each command into it that the user allows, with any password in the command.
  yield* reportFolder("codex", "permission", "rules");
  yield* reportFolder("claude", "hook", "hooks");

  const claude = yield* packClaudeSettings();
  // Claude reads this one only when it works in the home folder.
  yield* reportConfig(
    "claude",
    path.join(homes.claude, "settings.local.json"),
    leftInClaudeSettings,
  );
  // Without its own variable, Claude keeps this file next to its folder.
  const isDefaultClaude = homes.claude === path.join(homes.home, ".claude");
  const claudeState = path.join(isDefaultClaude ? homes.home : homes.claude, ".claude.json");
  yield* reportConfig("claude", claudeState, leftInClaudeState);
  yield* reportConfig("codex", path.join(homes.codex, "config.toml"), leftInCodexConfig);
  yield* reportConfig("codex", path.join(homes.codex, "hooks.json"), leftInCodexHooks);

  // The smallest first, so that the largest stay behind. Each is compressed once and by itself, which
  // comes out a little larger than all of them together.
  const kept = new Set<Unit>();
  let encodedBytes = 0;
  for (const unit of units.toSorted((a, b) => sizeOf(a.files) - sizeOf(b.files))) {
    if (encodedBytes <= MAX_ENCODED_BYTES) {
      encodedBytes += (yield* encodeAgentFiles({
        files: unit.files,
        hash: "",
        keeps: KEEPS_NOTHING,
      })).length;
    }
    if (encodedBytes <= MAX_ENCODED_BYTES) kept.add(unit);
    else leave(unit.agent, unit.kind, unit.name, "too-large");
  }
  const packed = units.filter((unit) => kept.has(unit));
  const files = [
    ...new Map(packed.flatMap((unit) => unit.files).map((file) => [file.path, file])).values(),
  ].toSorted((a, b) => (a.path < b.path ? -1 : 1));

  const hashOf = (content: Uint8Array) =>
    digest.digest(Digest.sha256, content).pipe(Effect.map(Hex.encode));
  const sums = yield* Effect.forEach(files, ({ path, executable, content }) =>
    Effect.map(hashOf(content), (sum) => `${sum} ${executable} ${path}`),
  );
  return {
    files,
    hash: yield* hashOf(encoder.encode([FORMAT, ...sums, ...keptPaths, keepsImports].join("\n"))),
    keeps: { paths: keptPaths, imports: keepsImports },
    ...claude,
    report: {
      files: packed.flatMap(({ agent, kind, name, files, details, settings }) =>
        (settings ?? [name]).map((name) => ({
          agent,
          kind,
          name,
          files: files.length,
          sizeBytes: sizeOf(files),
          ...details,
        })),
      ),
      leftBehind,
    },
  } satisfies AgentFilesPack;
}, Effect.orDie);
