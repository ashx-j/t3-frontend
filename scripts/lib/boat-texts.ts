import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import mobile from "../../apps/mobile/gt.config.json" with { type: "json" };
import boat from "../../apps/web/gt.boat.config.json" with { type: "json" };
import web from "../../apps/web/gt.config.json" with { type: "json" };

const BOAT_CATALOG_APP = "apps/web";

/** Every catalog of the apps as its app and its GT config. The web app has one more, for Boat. */
export const catalogsOf = (apps: Iterable<string>) =>
  [...new Set(apps)].flatMap((app) => [
    { app, config: "gt.config.json" },
    ...(app === BOAT_CATALOG_APP ? [{ app, config: "gt.boat.config.json" }] : []),
  ]);

type Entries = ReadonlyArray<string>;
const isExclude = (entry: string) => entry.startsWith("!");
/** What a config leaves out on top of upstream's test files. */
const leftOut = ({ src }: { readonly src: Entries }) =>
  src
    .filter((entry) => isExclude(entry) && !entry.includes(".test."))
    .map((entry) => entry.slice(1));
const lacks = (file: string, entries: Entries, wanted: Entries) =>
  wanted.filter((entry) => !entries.includes(entry)).map((entry) => `${file} lacks ${entry}`);

const boatFiles = boat.src.filter((entry) => !isExclude(entry));
const mobileLeavesOut = leftOut(mobile);

/** Mobile may leave out nothing, once its screens show Boat's texts. */
const listProblems = [
  ...lacks("apps/web/gt.boat.config.json", boat.locales, web.locales),
  ...lacks("apps/web/gt.config.json", web.locales, boat.locales),
  ...lacks("apps/web/gt.boat.config.json", boatFiles, [...leftOut(web), ...mobileLeavesOut]),
  ...lacks(
    "apps/web/gt.config.json",
    web.src,
    boatFiles.map((entry) => `!${entry}`),
  ),
  ...(mobileLeavesOut.length === 0
    ? []
    : lacks(
        "apps/mobile/gt.config.json",
        mobile.src,
        boatFiles.filter((entry) => entry.startsWith("../")).map((entry) => `!${entry}`),
      )),
];

/** Mobile files that would show a text of Boat in English, because mobile's catalogs lack it. */
const mobileUses = Effect.fn("boatTexts.mobileUses")(function* (root: string) {
  if (mobileLeavesOut.length === 0) return "";
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .spawn(
      ChildProcess.make(
        "git",
        [
          "grep",
          "--untracked",
          "-lE",
          "client-runtime/(boat/|state/boat[\"'])|MachineSleeping",
          "--",
          "apps/mobile/src",
          "apps/mobile-nitro/src",
        ],
        { cwd: root },
      ),
    )
    .pipe(
      Effect.flatMap(({ stdout }) => Stream.mkString(Stream.decodeText(stdout))),
      Effect.scoped,
    );
});

/** Whether every text of Boat reaches a catalog. Says what is wrong if one does not. */
export const checkBoatTexts = Effect.fn("boatTexts.check")(function* (root: string) {
  if (listProblems.length > 0) {
    yield* Console.error(
      `The lists of files and languages for Boat's texts differ.\n${listProblems.join("\n")}\n` +
        "apps/web/gt.boat.config.json lists Boat's files, and the other configs leave those out.",
    );
  }
  const uses = yield* mobileUses(root);
  if (uses !== "") {
    yield* Console.error(
      `apps/mobile: these files use Boat code, but apps/mobile/gt.config.json leaves out Boat's texts.\n${uses}` +
        "Remove its lines for Boat, run `vp run i18n:generate` in apps/mobile and translate the new keys.",
    );
  }
  return listProblems.length === 0 && uses === "";
});
