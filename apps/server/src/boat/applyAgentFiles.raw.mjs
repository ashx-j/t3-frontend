// Applies the user's agent files on a Boat VM. AgentFiles.ts runs this there through Boat's exec, so a
// VM with another version of T3 Code works too. T3_AGENT_FILES names the action. Boat keeps the output for a day,
// so it never names a file or a server. What has names comes from standard input.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const home = process.env.HOME;
const folder = NodePath.join(home, ".t3", "boat");
const manifestFile = NodePath.join(folder, "agent-files.json");
const settingsFile = NodePath.join(folder, "agent-settings.json");
const TEMPORARY_PREFIX = "agent-files-";
/** Of the user's Claude. T3 Code here reads them, see claudeRules.ts. */
const rulesFile = NodePath.join(folder, "claude-rules.json");

const readFile = (file) => {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
/** Undefined for a file that cannot be there or be read, because something else is in its place. */
const readTarget = (file) => {
  try {
    return readFile(file);
  } catch {
    return undefined;
  }
};
const sumOf = (content) => NodeCrypto.createHash("sha256").update(content).digest("hex");

// By a rename, so that nobody ever reads half a file. An agent may be running.
const write = (file, content, mode) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const temporary = NodePath.join(folder, `${TEMPORARY_PREFIX}${NodeCrypto.randomUUID()}`);
  try {
    NodeFS.writeFileSync(temporary, content, { mode });
    NodeFS.renameSync(temporary, file);
  } catch (error) {
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  }
};

/**
 * `files` has an entry for each file that T3 Code wrote. `sum` is the SHA-256 of the source's version
 * at the last hand-over that finished, or null before the first. `pending` has those of hand-overs
 * that did not finish, which may have been written or not.
 */
const readManifest = () => JSON.parse(readFile(manifestFile) ?? '{"hash":null,"files":{}}');
const writeManifest = (manifest) => write(manifestFile, JSON.stringify(manifest), 0o600);

/** Whether a skill, or a group of skills, is in this folder. What a deleted one left is neither. */
const hasSkill = (directory, depth = 1) => {
  let entries = [];
  try {
    entries = NodeFS.readdirSync(directory, { withFileTypes: true });
  } catch {
    // Nothing is there, or something that is no folder.
  }
  return (
    entries.some(({ name }) => name.toLowerCase() === "skill.md") ||
    (depth < 3 &&
      entries.some(
        (entry) => entry.isDirectory() && hasSkill(NodePath.join(directory, entry.name), depth + 1),
      ))
  );
};

/** For a file that the source does not have now, whether that is because it cannot read it. */
const isKept = (name, { paths, imports }) =>
  paths.some((path) => name === path || name.startsWith(`${path}/`)) ||
  // Imports are next to an agent's own folders, or anywhere else in the home folder.
  (imports && !/^\.(?:claude|codex|agents)\/[^/]+\//.test(name));

const skillOf = (name) => /^\.[^/]+\/skills\/[^/]+\//.exec(name)?.[0];

const removeEmptyFolders = (file) => {
  let directory = NodePath.dirname(file);
  while (directory !== home) {
    try {
      NodeFS.rmdirSync(directory);
    } catch {
      return;
    }
    directory = NodePath.dirname(directory);
  }
};

/** Null takes them back, and without any the VM keeps those it has. */
const applyRules = (rules) => {
  if (rules === null) NodeFS.rmSync(rulesFile, { force: true });
  else if (rules !== undefined) write(rulesFile, rules, 0o600);
};

const apply = ({ hash, files, keeps }) => {
  const before = readManifest().files;
  const wanted = new Set(files.map((file) => file.path));
  const ownSkills = new Set(Object.keys(before).map(skillOf));
  // A skill of the same name that somebody else put here stays whole, such as Boat's own.
  const foreignSkills = new Set(
    files
      .map((file) => skillOf(file.path))
      .filter((skill) => skill && !ownSkills.has(skill) && hasSkill(NodePath.join(home, skill))),
  );
  const during = { ...before };
  const unwanted = Object.entries(before).filter(([name]) => !wanted.has(name));
  const removed = unwanted
    .filter(([name]) => !isKept(name, keeps))
    .map(([name, { sum, pending = [] }]) => [name, sum === null ? pending : [...pending, sum]]);
  for (const [name, pending] of removed) during[name] = { sum: null, pending };
  // Before every change, so that a command that dies halfway leaves no file without its owner.
  writeManifest({ hash: null, files: during });
  // Before the writes, because a file can take the place of a folder.
  for (const [name, sums] of removed) {
    const target = NodePath.join(home, name);
    const current = readTarget(target);
    delete during[name];
    if (!current || !sums.includes(sumOf(current))) continue;
    NodeFS.rmSync(target);
    removeEmptyFolders(target);
  }

  const after = Object.fromEntries(unwanted.filter(([name]) => isKept(name, keeps)));
  const writes = [];
  for (const { path: name, text, base64, executable } of files) {
    if (foreignSkills.has(skillOf(name))) continue;
    const content = text === undefined ? Buffer.from(base64, "base64") : Buffer.from(text);
    const sum = sumOf(content);
    const known = before[name];
    const target = NodePath.join(home, name);
    const current = readTarget(target);
    if (known === undefined && current !== null) continue;
    if (current === undefined) {
      after[name] = known;
      continue;
    }
    after[name] = { sum };
    const currentSum = current && sumOf(current);
    const mode = executable ? 0o755 : 0o644;
    if (currentSum === sum) {
      NodeFS.chmodSync(target, mode);
      continue;
    }
    const { sum: finished = null, pending = [] } = known ?? {};
    // Also when somebody deleted it here. The source wins only with a version that is new.
    const isChangedHere = currentSum !== finished && !pending.includes(currentSum);
    if (isChangedHere && finished === sum) continue;
    during[name] = { sum: finished, pending: [...pending, sum] };
    writes.push(() => write(target, content, mode));
  }

  writeManifest({ hash: null, files: during });
  for (const run of writes) run();
  writeManifest({ hash, files: after });
};

/**
 * Lists the MCP servers that the source brought into T3 Code's settings here. `servers` has the sum of
 * the version that arrived for each name, or null while a change of it is not finished. The names are
 * the source's, whatever somebody here makes of those servers. `sum` stands for the settings of the
 * last change that finished, and `id` for the last change that began.
 */
const keepSettings = ({ step, id, sum, onVm, servers }) => {
  const saved = JSON.parse(readFile(settingsFile) ?? "null");
  if (step === "ask") return { isCurrent: (saved === null ? null : saved.sum) === sum };
  const save = (next) => write(settingsFile, JSON.stringify(next), 0o600);
  if (step === "begin") {
    const known = new Map(Object.entries(saved?.servers ?? {}));
    const fromSource = onVm.map((name) => known.has(name));
    const isUnchanged = servers.map(([name, version]) => known.get(name) === sumOf(version));
    const kept = new Set(servers.filter((_, index) => isUnchanged[index]).map(([name]) => name));
    const others = new Set(onVm.filter((name) => !known.has(name)));
    const names = new Set([...known.keys(), ...servers.map(([name]) => name)]);
    const during = [...names]
      .filter((name) => !others.has(name))
      .map((name) => [name, kept.has(name) ? known.get(name) : null]);
    save({ id, sum: "", servers: Object.fromEntries(during) });
    return { fromSource, isUnchanged };
  }
  // A command of an older change can arrive after the next one began.
  if (saved?.id !== id) return {};
  if (sum === null) NodeFS.rmSync(settingsFile, { force: true });
  else {
    const arrived = servers.map(([name, version]) => [name, sumOf(version)]);
    save({ id, sum, servers: Object.fromEntries(arrived) });
  }
  return {};
};

const readInput = () =>
  JSON.parse(NodeZlib.gunzipSync(Buffer.from(NodeFS.readFileSync(0, "utf8"), "base64")));

try {
  NodeFS.mkdirSync(folder, { recursive: true });
  // Of a command that was killed. Only one runs at a time.
  for (const name of NodeFS.readdirSync(folder)) {
    if (name.startsWith(TEMPORARY_PREFIX)) NodeFS.rmSync(NodePath.join(folder, name));
  }
  if (process.env.T3_AGENT_FILES === "apply") {
    const input = readInput();
    applyRules(input.rules);
    apply(input);
  } else if (process.env.T3_AGENT_FILES === "settings") {
    console.log(JSON.stringify(keepSettings(readInput())));
  } else {
    const { hash, files } = readManifest();
    const rules = readFile(rulesFile);
    const found = { home, hash, files: Object.keys(files).length, rules: rules && sumOf(rules) };
    console.log(JSON.stringify(found));
  }
} catch (error) {
  console.error(`${error.syscall ?? error.name} ${error.code ?? ""}`);
  process.exitCode = 1;
}
