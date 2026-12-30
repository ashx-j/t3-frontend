import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const submodules = ["staged-module", "working-module"];
const basePointer = "1".repeat(40);
const pointer =
  "version https://git-lfs.github.com/spec/v1\noid sha256:6f2b0722bde5f69c734a4db2f448a10b66a945601d92e272800a882f18e44636\nsize 13\n";

export const transferFixture = {
  committed: {
    ".gitignore": "*.log\n",
    ".gitattributes": "*.large filter=lfs\n",
    ".env": "committed\n",
    "sub/.env.local": "original\n",
    "sub/.EnV.local.d/kept": "original\n",
    "work.txt": "before\n",
    settings: "ordinary\n",
    "child/inside": "ordinary\n",
    "replace/file": "before\n",
    "outside/file": "before\n",
    "removed.txt": "removed\n",
  },
  staged: { "outside/file": "staged outside the sparse checkout\n" },
  setup: [
    ["config", "core.filemode", "false"],
    ["config", "filter.lfs.clean", "printf '" + pointer + "'"],
    ["tag", "main"],
    ["add", "outside/file"],
    ["sparse-checkout", "set", "--cone", "sub", "child", "replace"],
    ["rm", "-qr", "--cached", "settings", "child", ".env"],
    ["init", "-q", "child"],
  ],
  changes: {
    ".gitignore": "*.log\nsettings\n/.env\n",
    settings: "private\n",
    "child/inside": "private\n",
    replace: "now a file\n",
    ".env": "ignored after removing from the index\n",
    "sub/.env.local": "edited secret\n",
    "work.txt": "after\n",
    "nëw file.txt": "new\n",
    "sub/.env/f": "new secret\n",
    "sub/.EnV.local.d/kept": "staged secret\n",
    ".ENV.other/deep/f": "new secret\n",
    ".env.prod": "new secret\n",
    "ignored.log": "ignored\n",
    "data.large": "LFS contents\n",
  },
  removed: ["removed.txt", "replace"],
  executable: "work.txt",
  unborn: { staged: "new", ".git/info/exclude": "private\n", private: "excluded" },
  linked: { branch: "linked", changes: { "work.txt": "linked checkout" } },
  idle: "idle",
  expected: {
    ".gitignore": "*.log\nsettings\n/.env\n",
    "outside/file": "staged outside the sparse checkout\n",
    replace: "now a file\n",
    "data.large": pointer,
    ".gitattributes": "*.large filter=lfs\n",
    ".env": "committed\n",
    "sub/.env.local": "original\n",
    "sub/.EnV.local.d/kept": "original\n",
    "work.txt": "after\n",
    "nëw file.txt": "new\n",
  },
  submodules,
  folderOnly: [
    "node_modules/dependency/file",
    ".ssh/config",
    ".aws/credentials",
    ".gnupg/file",
    ".kube/config",
    ".docker/config.json",
    ".npmrc",
    "sub/.netrc",
    ".git-credentials",
    "sub/id_rsa.old",
    "id_ed25519",
    "private.pem",
    "private.key",
    "sub/.ENVexample",
    "sub/.ENV.local/secret",
    "sub/.DOCKER/CONFIG.JSON",
    "sub/.AWS/file",
    "sub/.NPMRC",
    "sub/_NETRC",
    "sub/Node_Modules/library/code",
    "sub/nested/id_DSA.pub",
    "sub/Id_EcDsA",
    "sub/id_ed448.pub",
    "sub/id_xmss.key.pub",
    "sub/private.P12",
    "sub/private.PfX",
    "sub/PRIVATE.PEM",
    "sub/password.KEY",
  ],
};

export const plainRepoFiles = { ".git/info/exclude": "private", private: "excluded" };

// Git appends to this file on every command, including the check after each snapshot.
export const changingFile = (folder: string) => ({ GIT_TRACE: folder + "/sub/notes.txt" });

export const plainFiles = {
  ".gitattributes": "*.txt text eol=crlf\n",
  "mixed.txt": "a\r\nb\n",
  "sub/notes.txt": "notes",
  ".env": "secret",
  ...Object.fromEntries(transferFixture.folderOnly.map((file) => [file, "private"])),
};

type Git<E, R> = (cwd: string, ...args: string[]) => Effect.Effect<string, E, R>;

export const writeTransferFiles = Effect.fn("boat.writeTransferFiles")(function* (
  cwd: string,
  files: Record<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [file, body] of Object.entries(files)) {
    const dest = path.join(cwd, file);
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.writeFileString(dest, body);
  }
});

export const prepareTransferFixture = Effect.fn("boat.prepareTransferFixture")(function* <E, R>(
  git: Git<E, R>,
  repo: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fixture = transferFixture;
  yield* writeTransferFiles(repo, fixture.committed);
  yield* git(repo, "add", "-f", ".");
  for (const name of submodules) {
    yield* git(repo, "update-index", "--add", "--cacheinfo", "160000", basePointer, name);
  }
  yield* git(repo, "commit", "-qm", "start");
  yield* writeTransferFiles(repo, fixture.staged);
  for (const args of fixture.setup) yield* git(repo, ...args);
  for (const file of fixture.removed) yield* fs.remove(path.join(repo, file), { recursive: true });
  yield* writeTransferFiles(repo, fixture.changes);
  yield* git(repo, "add", "sub/.env.local", "sub/.EnV.local.d/kept");
  yield* git(repo, "update-index", "--chmod=+x", fixture.executable);
  for (const name of submodules) {
    yield* git(repo, "init", "-q", name);
    yield* git(path.join(repo, name), "commit", "-qm", "private", "--allow-empty");
  }
  yield* git(repo, "add", "staged-module");
});

export const checkTransferTree = Effect.fn("boat.checkTransferTree")(function* <E, R>(
  git: Git<E, R>,
  repo: string,
  head: string,
) {
  const { expected, executable } = transferFixture;
  const tree = yield* git(repo, "-c", "core.quotePath=false", "ls-tree", "-r", head);
  const entries = new Map(
    tree.split("\n").map((line) => {
      const [mode, file] = line.split("\t");
      return [file, mode];
    }),
  );
  const errors: string[] = [];
  for (const name of submodules) {
    if (entries.get(name) !== "160000 commit " + basePointer)
      errors.push("Wrong submodule " + name);
    entries.delete(name);
  }
  for (const [file, body] of Object.entries(expected)) {
    const mode = file === executable ? "100755" : "100644";
    if (!entries.get(file)?.startsWith(mode + " blob "))
      errors.push("Missing or wrong mode for " + file);
    else if ((yield* git(repo, "cat-file", "-p", head + ":" + file)) !== body.trimEnd()) {
      errors.push("Wrong contents for " + file);
    }
    entries.delete(file);
  }
  if (entries.size > 0) errors.push("Unexpected files " + [...entries.keys()].join(", "));
  return errors;
});
