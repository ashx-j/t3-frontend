import { assert } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";

export const PROJECT = ProjectId.make("project-1");

/** GitHub, the user's checkout of it, and the clone on a VM. */
export const makeCheckouts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-checkouts-" });
  const [gitHub, mine, vm] = ["github", "mine", "vm's clone"].map((name) => path.join(home, name));
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    runner
      .run({
        command: "git",
        // Newer Git goes on in the background after a commit or fetch, while a test looks at the files.
        args: [
          "-C",
          cwd,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "-c",
          "maintenance.auto=false",
          ...args,
        ],
      })
      .pipe(
        Effect.tap(({ code, stderr }) =>
          Effect.sync(() => assert.strictEqual(code, 0, `${args.join(" ")}: ${stderr}`)),
        ),
        Effect.map(({ stdout }) => stdout.trimEnd()),
      );
  const write = (cwd: string, files: Record<string, string>) =>
    Effect.forEach(Object.entries(files), ([name, text]) =>
      fs
        .makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(cwd, name), text))),
    );
  const commit = (cwd: string, files: Record<string, string>) =>
    write(cwd, files).pipe(
      Effect.andThen(git(cwd, "add", "--all")),
      Effect.andThen(git(cwd, "commit", "--quiet", "--message", Object.keys(files).join())),
    );
  yield* git(home, "init", "--quiet", "--initial-branch", "main", gitHub!);
  // As GitHub does, for a commit that no branch has any more.
  yield* git(gitHub!, "config", "uploadpack.allowAnySHA1InWant", "true");
  const files = { ".gitignore": ".env\n", kept: "1\n", edited: "1\n", deleted: "1\n" };
  yield* commit(gitHub!, { ...files, "in/a": "1\n", "out/a": "1\n" });
  yield* git(gitHub!, "branch", "merged");
  yield* git(home, "clone", "--quiet", gitHub!, mine!);
  yield* git(mine!, "remote", "set-url", "origin", "git@github.com:Me/App.git");
  yield* (yield* ProjectService.ProjectService).create({
    commandId: CommandId.make("create-project"),
    projectId: PROJECT,
    title: "App",
    workspaceRoot: mine!,
  });

  /** Everything about a checkout that a user could notice. */
  const look = Effect.fnUntraced(function* (cwd: string) {
    const files = yield* fs.readDirectory(path.join(cwd, ".git"), { recursive: true });
    return {
      files: files.toSorted(),
      index: Buffer.from(yield* fs.readFile(path.join(cwd, ".git", "index"))).toString("hex"),
      refs: yield* git(cwd, "for-each-ref"),
      stash: yield* git(cwd, "stash", "list"),
      status: yield* git(cwd, "--no-optional-locks", "status", "--porcelain", "--ignored"),
    };
  });

  return { commit, git, gitHub: gitHub!, home, look, mine: mine!, vm: vm!, write };
});
