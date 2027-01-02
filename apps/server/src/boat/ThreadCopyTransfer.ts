// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes chunks without holding the entire bundle in memory.
import * as NodeCrypto from "node:crypto";

import {
  MAX_STORED_FILE_WORK_BYTES,
  type BoatSyncStorage,
  type BoatStoredFile,
} from "@t3tools/contracts/boat/threadCopy";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as CheckoutWork from "./CheckoutWork.ts";
import { validateBundle } from "./threadBundle.ts";
import { checkConversation } from "./ThreadCopyConversation.ts";
import { MAX_CONVERSATION_BYTES } from "./ThreadCopyFormat.ts";
import {
  FILES_PREFIX,
  UNFINISHED_PREFIX,
  WORK_PREFIX,
  type ThreadCopyRecord,
  type ThreadWorkRecord,
} from "./ThreadCopyRecord.ts";

export class StorageMismatch extends Schema.TaggedError<StorageMismatch>()("StorageMismatch", {}) {}

export const hasOmissions = (work: ThreadWorkRecord["summary"]) =>
  work.leftOut.some(({ reason }) => reason !== "ignored") || !!work.folderRepositories?.length;

type Transfer = Extract<BoatSyncStorage, { kind: "confirm" | "write" }>;
const conversationFile = "conversation.ndjson";

export const receive = Effect.fn("ThreadCopyTransfer.receive")(function* (
  git: Effect.Success<typeof CheckoutWork.make>,
  folder: string,
  input: Transfer,
  previous: ThreadCopyRecord["copy"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staging = (hash: string) => path.join(folder, UNFINISHED_PREFIX + "storage-" + hash);
  if (input.kind === "write") {
    const bytes = Buffer.from(input.data, "base64");
    if (!bytes.length || input.offset + bytes.length > MAX_STORED_FILE_WORK_BYTES)
      return yield* new StorageMismatch();
    const file = staging(input.sha256);
    if (input.offset && Number((yield* fs.stat(file)).size) !== input.offset)
      return yield* new StorageMismatch();
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    yield* fs.writeFile(file, bytes, { flag: input.offset ? "a" : "w", mode: 0o600 });
    return null;
  }

  const { copy, threadId } = input;
  const {
    copyId,
    work,
    workHash,
    workPartial,
    isReadable,
    previousWork,
    previousConversation,
    origin: _origin,
    storageHost: _host,
    environmentId: _id,
    diskKeptUntil: _until,
    disk: _disk,
    freshness: _freshness,
    unknownBecause: _unknown,
    ...fields
  } = copy;
  if (
    isReadable === false ||
    copy.threadId !== threadId ||
    copy.environmentId !== input.environmentId ||
    (previous && previous.savedAt > copy.savedAt) ||
    !!work.savedAt !== !!workHash ||
    (work.state === "saved" && !workHash) ||
    (input.settlement && input.settlement.threadId !== threadId)
  )
    return yield* new StorageMismatch();

  const install = Effect.fnUntraced(function* (
    hash: string,
    isConversation: boolean,
    endsEarly = false,
  ) {
    if (!/^[a-f0-9]{64}$/.test(hash)) return yield* new StorageMismatch();
    const file = staging(hash);
    const bytes = Number((yield* fs.stat(file)).size);
    if (bytes > (isConversation ? MAX_CONVERSATION_BYTES : MAX_STORED_FILE_WORK_BYTES))
      return yield* new StorageMismatch();
    const digest = NodeCrypto.createHash("sha256");
    yield* Stream.runForEach(fs.stream(file), (chunk) => Effect.sync(() => digest.update(chunk)));
    if (digest.digest("hex") !== hash) return yield* new StorageMismatch();
    yield* fs.open(file, { flag: "r+" }).pipe(
      Effect.flatMap((open) => open.sync),
      Effect.scoped,
    );
    if (isConversation) {
      yield* checkConversation({ conversationPath: file, threadId, endsEarly });
      const destination = path.join(folder, FILES_PREFIX + hash);
      yield* fs.makeDirectory(destination, { recursive: true, mode: 0o700 });
      yield* fs.rename(file, path.join(destination, conversationFile));
    } else {
      if (!(yield* validateBundle(git, file, copy.source === "files" || copy.source === "empty")))
        return yield* new StorageMismatch();
      yield* fs.rename(file, path.join(folder, WORK_PREFIX + hash));
    }
    return bytes;
  });

  const partial = copy.missing.includes("earlier-turns");
  const bytes = yield* install(copyId, true, partial);
  if (previousConversation) yield* install(previousConversation.sha256, true);
  if (workHash) yield* install(workHash, false);
  if (previousWork) yield* install(previousWork.sha256, false);

  const priorHistory =
    previous?.isReadable && !previous.missing.includes("earlier-turns")
      ? { sha256: previous.copyId, savedAt: previous.savedAt }
      : previous?.previousConversation;
  const newer = (a: BoatStoredFile | undefined, b: BoatStoredFile | undefined) =>
    a && (!b || a.savedAt >= b.savedAt) ? a : b;
  const history = partial ? newer(previousConversation, priorHistory) : undefined;
  const prior = previous?.work.held;
  const priorComplete = prior && !prior.partial ? prior : previous?.work.complete;
  const summary = {
    ...work,
    problem: null,
    fingerprint: work.fingerprint ?? null,
    state: work.state === "coming" ? ("unreadable" as const) : work.state,
  };
  const held =
    workHash && work.savedAt && (!prior || work.savedAt >= prior.savedAt)
      ? {
          sha256: workHash,
          savedAt: work.savedAt,
          partial:
            (prior?.sha256 !== workHash || prior.partial === true) &&
            (workPartial ?? (hasOmissions(summary) || !!previousWork)),
        }
      : (prior ?? null);
  const complete = held?.partial ? newer(previousWork, priorComplete) : undefined;
  return {
    ...fields,
    copyId,
    bytes,
    conversationFile,
    checkedStandalone: true,
    isReadable: true,
    ...(history && {
      previousConversation: history,
      previousConversationFile:
        history === previousConversation
          ? conversationFile
          : ((history.sha256 === previous?.copyId
              ? previous.conversationFile
              : previous?.previousConversationFile) ?? conversationFile),
    }),
    work: {
      summary,
      held,
      wanted: null,
      ...(complete && complete.sha256 !== held?.sha256 && { complete }),
    },
  } satisfies NonNullable<ThreadCopyRecord["copy"]>;
});
