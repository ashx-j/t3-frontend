import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatAgentSourceEnd } from "@t3tools/contracts/boat/template";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ServerConfig from "../config.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";

/** In the server's state folder. */
export const AGENT_SOURCE_CONSENT_FILE = "boat-agent-source";

const Consent = Schema.fromJsonString(
  Schema.Union([
    /** `id` is the one in the template's label. `sum` differs for every server, Boat key and id. */
    Schema.Struct({ id: Schema.String, sum: Schema.String }),
    Schema.Struct({ ended: Schema.Literals(["key-changed", "changed-elsewhere"]) }),
  ]),
);
const decodeConsent = Schema.decodeUnknownEffect(Consent);
const encodeConsent = Schema.encodeEffect(Consent);

interface Agreement {
  /** Null as long as nobody can tell, which is no withdrawal. */
  readonly holds: boolean | null;
  readonly ended?: BoatAgentSourceEnd;
}

const sumOf = Effect.fn("agentSourceConsent.sum")(function* (
  environmentId: EnvironmentId,
  key: string,
  id: string,
) {
  const digest = yield* Digest.Digest;
  const content = new TextEncoder().encode([environmentId, key, id].join("\n"));
  return Hex.encode(yield* digest.digest(Digest.sha256, content).pipe(Effect.orDie));
});

/** The content of the file for an agreement. */
export const agentSourceConsent = Effect.fn("agentSourceConsent")(function* (
  environmentId: EnvironmentId,
  key: string,
  id: string,
) {
  const sum = yield* sumOf(environmentId, key, id);
  return yield* encodeConsent({ id, sum }).pipe(Effect.orDie);
});

/**
 * Whether the user of this server agreed to hand over their files. The label at Boat alone does not
 * say so, because everybody with access to the Boat account can set it.
 */
export const makeAgentSourceConsent = Effect.fn("makeAgentSourceConsent")(function* (
  environmentId: EnvironmentId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const resolver = yield* SecretResolver.SecretResolver;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const filePath = path.join(stateDir, AGENT_SOURCE_CONSENT_FILE);
  const write = (contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(Effect.provide(context));
  /** Null for none. Fails if it cannot be read, which is no withdrawal. */
  const read = fs.readFileString(filePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    Effect.flatMap((contents) =>
      contents === null ? Effect.succeed(null) : decodeConsent(contents),
    ),
  );
  return {
    /** Whether this machine still takes part, also when nobody can tell. Without a template to ask. */
    mayHold: read.pipe(
      Effect.map((saved) => saved !== null && "id" in saved),
      Effect.orElseSucceed(() => true),
    ),
    /**
     * Compares the agreement with the id in the template's label, or null for a label that does not
     * name this server. An agreement that no longer holds ends for good.
     */
    check: Effect.fn("AgentSourceConsent.check")(
      function* (
        key: SettingsSecretValue,
        labelId: string | null,
      ): Effect.fn.Return<
        Agreement,
        PlatformError.PlatformError | Schema.SchemaError,
        FileSystem.FileSystem | Path.Path | Digest.Digest
      > {
        const saved = yield* read;
        if (saved === null) return { holds: false };
        if ("ended" in saved) return { holds: false, ended: saved.ended };
        const secret = yield* requireSettingsSecret(resolver, key).pipe(Effect.option);
        // Its store can be locked. Settings that cannot be read give an empty key.
        if (Option.isNone(secret) || secret.value === "") return { holds: null };
        const isSameKey = saved.sum === (yield* sumOf(environmentId, secret.value, saved.id));
        if (isSameKey && saved.id === labelId) return { holds: true };
        const ended = isSameKey ? "changed-elsewhere" : "key-changed";
        yield* write(yield* encodeConsent({ ended }).pipe(Effect.orDie));
        return { holds: false, ended };
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not read whether this machine shares its agent files", {
          cause,
        }).pipe(Effect.as<Agreement>({ holds: null })),
      ),
      Effect.provide(context),
    ),
    give: Effect.fn("AgentSourceConsent.give")(function* (key: SettingsSecretValue, id: string) {
      const secret = yield* requireSettingsSecret(resolver, key);
      yield* write(yield* agentSourceConsent(environmentId, secret, id));
    }, Effect.provide(context)),
    withdraw: fs.remove(filePath, { force: true }),
  };
});
