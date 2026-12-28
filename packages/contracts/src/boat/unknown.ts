import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

/**
 * Reads what only a newer server sends as `fallback`. `boat.subscribe` sends everything at once, so
 * one new reason or state would otherwise take all of it away from an older client.
 */
export const readUnknownAs = <S extends Schema.Top>(schema: S, fallback: S["Type"]) =>
  Schema.Union([
    schema,
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.toType(schema), {
        decode: SchemaGetter.succeed(fallback),
        encode: SchemaGetter.forbidden(() => "Only a known value is sent."),
      }),
    ),
  ]);
