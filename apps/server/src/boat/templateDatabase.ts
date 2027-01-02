import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as SqlitePersistence from "../persistence/Sqlite.ts";

// Only the persistence layer may run here. Even listing sessions would create a server identity.
const migrate = Effect.fn("BoatTemplateDatabase.migrate")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temporary = yield* fs.makeTempDirectoryScoped({ directory });
  const file = path.join(temporary, "statev2.sqlite");
  yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(file)));
  yield* fs.link(file, path.join(directory, "statev2.sqlite"));
});

export const createTemplateDatabase = (directory: string) =>
  migrate(directory).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);
