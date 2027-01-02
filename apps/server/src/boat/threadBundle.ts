import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import type * as CheckoutWork from "./CheckoutWork.ts";
import { BUNDLE_REF, UNBORN_BUNDLE_REF } from "./ThreadVmLocalWork.ts";

/** The commits that a bundle builds on come before its data. Each merge of GitHub's work adds one. */
const MAX_BASES = 100;
const MAX_HEADER_BYTES = 64 * 1024;
const OID = "[a-f0-9]{40}(?:[a-f0-9]{24})?";
/** Each part can match in one way only. Otherwise a few bad lines keep the server busy for days. */
const HEADER = new RegExp(
  `^# v(?:2 git bundle|3 git bundle\\n@object-format=(?:sha1|sha256))\\n((?:-${OID}(?: [^\\n]*)?\\n){0,${MAX_BASES}})(${OID}) (${BUNDLE_REF}|${UNBORN_BUNDLE_REF})\\n\\n`,
);

export interface ThreadBundle {
  /** Where the pack starts in the file. */
  readonly packStart: number;
  readonly ref: string;
  /** The commit that a branch gets. */
  readonly head: string;
  /** The commits that a repository must have before it can take the bundle. */
  readonly bases: ReadonlyArray<string>;
}

/** Only file projects and GitHub projects sent before their first commit have no prerequisites. */
export const readBundleHeader = Effect.fn("threadBundle.readHeader")(function* (
  file: string,
  fileProject = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const start = yield* fs.stream(file, { bytesToRead: MAX_HEADER_BYTES }).pipe(
    Stream.runFold(
      () => "",
      (text, chunk) => text + Buffer.from(chunk).toString("latin1"),
    ),
  );
  const [header, bases, head, ref] = HEADER.exec(start) ?? [];
  if (header === undefined || bases === undefined || head === undefined) return null;
  if (ref === undefined || (fileProject && ref !== BUNDLE_REF)) return null;
  if ((fileProject || ref === UNBORN_BUNDLE_REF) !== (bases.length === 0)) return null;
  return {
    // Each byte is one character of latin1.
    packStart: header.length,
    ref,
    head,
    bases: [...bases.matchAll(new RegExp(`^-(${OID})`, "gm"))].map(([, oid]) => oid!),
  } satisfies ThreadBundle;
});

/** A standalone bundle must restore into an empty repository without borrowing objects or running hooks. */
export const validateBundle = Effect.fn("threadBundle.validate")(
  function* (git: Effect.Success<typeof CheckoutWork.make>, file: string, fileProject: boolean) {
    const header = yield* readBundleHeader(file, fileProject);
    if (!header) return false;
    const fs = yield* FileSystem.FileSystem;
    const store = yield* fs.makeTempDirectoryScoped({ prefix: "boat-verify-" });
    const options = {
      env: {
        LC_ALL: "C",
        GIT_ALLOC_LIMIT: "256m",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1",
      },
      raisesOomScore: true,
    };
    const prefix = [
      "--git-dir=" + store,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.bigFileThreshold=32m",
    ];
    const run = (args: ReadonlyArray<string>) => git.read(store, [...prefix, ...args], options);
    yield* run([
      "init",
      "--quiet",
      "--bare",
      "--template=",
      "--object-format=" + (header.head.length === 64 ? "sha256" : "sha1"),
      ".",
    ]);
    if (header.bases.length > 0) {
      const bundle = yield* fs.readFile(file);
      const result = yield* git.execute(
        store,
        [...prefix, "index-pack", "--stdin", "--fsck-objects", "--fix-thin", "--threads=2"],
        {
          ...options,
          stdin: bundle.subarray(header.packStart),
          allowNonZeroExit: true,
        },
      );
      // Git checks the pack trailer before reporting external delta bases missing in this empty repo.
      if (result.exitCode !== 0)
        return /^fatal: pack has [1-9]\d* unresolved deltas?$/.test(result.stderr.trim());
      return (yield* run(["cat-file", "-t", header.head])).trim() === "commit";
    }
    yield* run([
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.file.allow=always",
      "fetch",
      "--no-tags",
      "--no-auto-maintenance",
      "--no-write-fetch-head",
      file,
      header.ref + ":" + BUNDLE_REF,
    ]);
    if ((yield* run(["rev-parse", "--verify", BUNDLE_REF + "^{commit}"])).trim() !== header.head)
      return false;
    yield* run(["fsck", "--strict", "--no-reflogs", "--no-dangling", header.head]);
    return true;
  },
  Effect.scoped,
  Effect.catchTags({ CheckoutWorkError: () => Effect.succeed(false) }),
);
