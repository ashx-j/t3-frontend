import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { BoatDeleteThreadError } from "@t3tools/contracts/boat/threadDelete";
import type { BoatThreadSend, BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as LocalWork from "./LocalWork.ts";

const ENVIRONMENT = EnvironmentId.make("cloud-1");
const THREAD = ThreadId.make("thread-1");
const NOTES: ChatAttachment = {
  type: "file",
  id: ChatAttachmentId.make("thread-1-00000000-0000-4000-8000-000000000001-txt"),
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
};
const input = (text = "Read the notes") => ({
  environmentId: ENVIRONMENT,
  projectId: ProjectId.make("project-1"),
  launch: {
    commandId: CommandId.make("command-1"),
    threadId: THREAD,
    title: "Notes",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-1" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: { type: "worktree" as const },
    initialMessage: { messageId: MessageId.make("message-1"), text, attachments: [NOTES] },
  },
});

type Outcome = Effect.Effect<never, BoatThreadVmError>;
const templateMissing = Effect.fail(
  new BoatThreadVmError({ failure: { reason: "template-missing" } }),
);

const LOCAL_WORK: BoatLocalWork = {
  commits: 1,
  checkout: "/app",
  changedFiles: 2,
  untrackedFiles: 0,
  untrackedPaths: [],
  conflictedFiles: 0,
  hasUnfinishedMerge: false,
  githubBranch: "main",
  leftBehind: { ignoredFiles: 1, ignoredPaths: [".env"], lfsPaths: [], submodulePaths: [] },
};
const layerLocalWork = (beforePack: Effect.Effect<void>) =>
  Layer.effect(
    LocalWork.LocalWork,
    Effect.map(FileSystem.FileSystem, (fs) => ({
      read: () => Effect.never,
      pack: () =>
        Effect.gen(function* () {
          yield* beforePack;
          const bundlePath = yield* fs.makeTempFileScoped();
          yield* fs.writeFileString(bundlePath, "bundle");
          return {
            sent: LOCAL_WORK,
            branch: "main",
            start: { commit: "a", parents: ["b"], hasBundle: true, hasUncommitted: true },
            bundlePath,
          };
        }).pipe(Effect.orDie),
    })),
  );

/** VMs that never take a message. A new `server` on the same disk is a restarted one. */
const fakeVms = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<"start" | "sign in">();
  const removals = yield* Queue.unbounded<EnvironmentId>();
  const server = (
    outcome: Outcome,
    {
      ready = outcome,
      beforePack = Effect.void,
      removed = Effect.never,
    }: {
      readonly ready?: Effect.Effect<void, BoatThreadVmError>;
      readonly beforePack?: Effect.Effect<void>;
      readonly removed?: ReturnType<BoatThreadVms.BoatThreadVms["Service"]["remove"]>;
    } = {},
  ) =>
    BoatThreadSends.layer.pipe(
      Layer.provide(
        Layer.succeed(AgentFiles.AgentFiles, {
          report: () => Effect.never,
          handOver: () => Effect.never,
          needsSettings: () => Effect.succeed(false),
          handOverSettings: () => Effect.never,
          problems: Stream.empty,
          forget: () => Effect.void,
        }),
      ),
      Layer.provide(
        Layer.succeed(BoatThreadVms.BoatThreadVms, {
          changes: Stream.make([]).pipe(Stream.concat(Stream.never)),
          onBoat: Stream.make(null).pipe(Stream.concat(Stream.never)),
          read: Effect.never,
          wake: () => Effect.never,
          start: () => Effect.void,
          pair: () => Effect.never,
          ready: () => Effect.andThen(Queue.offer(calls, "start"), ready),
          signIn: () => Effect.andThen(Queue.offer(calls, "sign in"), outcome),
          remove: (environmentId) => Effect.andThen(Queue.offer(removals, environmentId), removed),
          forget: () => Effect.void,
        }),
      ),
      Layer.provide(layerLocalWork(beforePack)),
    );
  return { calls, removals, server };
});

const awaitSend = (phase: BoatThreadSend["state"]["phase"]) =>
  BoatThreadSends.BoatThreadSends.use(({ changes }) =>
    changes.pipe(
      Stream.map(({ sends }) => sends[0]),
      Stream.filter((send) => send?.state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

const reasonOf = <A, R>(effect: Effect.Effect<A, BoatThreadSendError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ failure }) => failure.reason),
  );

const saveNotes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  const file = resolveAttachmentPath({ attachmentsDir, attachment: NOTES })!;
  yield* fs.writeFileString(file, "notes");
  return file;
});

const folder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join((yield* ServerConfig.ServerConfig).stateDir, "boat-sends");
  const [name] = yield* fs.readDirectory(root);
  return path.join(root, name!);
});

const layerServerDisk = Layer.fresh(
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-boat-thread-sends-" }),
    ProviderRegistry.layerEmpty,
    FetchHttpClient.layer,
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer)),
);

it.effect("keeps an accepted message through a restart, a failure, a repeat and a discard", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const notes = yield* saveNotes;
    const { calls, server } = yield* fakeVms;
    const withLocalWork = {
      ...input(),
      localWork: { includeUncommitted: true },
      localBase: "feature",
    };

    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(withLocalWork);
      yield* Queue.take(calls);
      // The files cannot be given back, so the message stays and its delivery goes on.
      const saved = path.join(yield* folder, "attachments");
      yield* fs.rename(saved, `${saved}-away`);
      assert.strictEqual(
        yield* reasonOf(sends.discard({ environmentId: ENVIRONMENT })),
        "not-saved",
      );
      yield* awaitSend("waiting");
      assert.strictEqual(yield* Queue.take(calls), "start");
      yield* fs.rename(`${saved}-away`, saved);
    }).pipe(Effect.provide(server(Effect.never)));
    yield* fs.remove(notes);
    // Neither is a whole send, and neither may keep the real one from loading.
    const root = path.dirname(yield* folder);
    assert.lengthOf(yield* fs.readDirectory(root), 1);
    const bundle = path.join(yield* folder, "attachments", "local-work.bundle");
    assert.strictEqual(yield* fs.readFileString(bundle), "bundle");
    yield* fs.writeFileString(path.join(root, ".DS_Store"), "");
    yield* fs.makeDirectory(path.join(root, "broken"));
    yield* fs.writeFileString(path.join(root, "broken", "send.json"), "{");

    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const first = yield* sends.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      assert.deepStrictEqual(
        first.sends.map(({ localWork, threadId }) => [threadId, localWork]),
        [[THREAD, LOCAL_WORK]],
      );
      assert.strictEqual(yield* Queue.take(calls), "start");
      yield* sends.send(withLocalWork);
      assert.strictEqual(yield* reasonOf(sends.send(input("Something else"))), "other-send");

      yield* awaitSend("failed");
      yield* sends.retry({ environmentId: ENVIRONMENT });
      assert.strictEqual(yield* Queue.take(calls), "start");
      yield* awaitSend("failed");
      const discard = sends.discard({ environmentId: ENVIRONMENT });
      const taken = yield* discard;
      assert.isFalse(taken.mayHaveArrived);
      assert.strictEqual(taken.launch.initialMessage.text, "Read the notes");
      assert.strictEqual(taken.launch.workspaceStrategy.baseRef, "feature");
      const [attachment] = taken.launch.initialMessage.attachments;
      const file = resolveAttachmentPath({ attachmentsDir, attachment: attachment! })!;
      assert.strictEqual(yield* fs.readFileString(file), "notes");
      // The answer got lost, and the upload was swept since.
      yield* fs.remove(file);
      assert.deepStrictEqual(yield* discard, taken);
      assert.strictEqual(yield* fs.readFileString(file), "notes");

      assert.deepStrictEqual(taken.localWork, withLocalWork.localWork);
      assert.strictEqual(yield* reasonOf(sends.send(withLocalWork)), "discarded");
      yield* saveNotes;
      // Without a base, the machine takes the one that is checked out, and a discard names it.
      const heldBack = { includeUncommitted: false, wantsUncommitted: true };
      yield* sends.send({ ...input("Edited"), localWork: heldBack });
      const edited = yield* discard;
      assert.strictEqual(edited.launch.workspaceStrategy.baseRef, "main");
      assert.deepStrictEqual(edited.localWork, heldBack);
    }).pipe(Effect.provide(server(templateMissing)));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("lists a message while its local work is packed, and only a cancel stops that", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    const gate = yield* Queue.unbounded<void>();
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const message = { ...input(), localWork: { includeUncommitted: true } };
      const cancelledSend = sends.send(message);
      const send = sends.send({
        ...message,
        launch: { ...message.launch, commandId: CommandId.make("pressed-again") },
      });
      const cancel = sends.discard({ environmentId: ENVIRONMENT, onlyPacking: true });
      const awaitPacking = (ids: ReadonlyArray<EnvironmentId>) =>
        sends.changes.pipe(
          Stream.filter(({ packing }) => packing.length === ids.length),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          Effect.tap(({ packing }) => Effect.sync(() => assert.deepStrictEqual(packing, ids))),
        );
      assert.strictEqual(yield* reasonOf(cancel), "not-found");

      const cancelled = yield* Effect.forkScoped(reasonOf(cancelledSend));
      assert.deepStrictEqual((yield* awaitPacking([ENVIRONMENT])).sends, []);
      yield* cancel;
      assert.strictEqual(yield* Fiber.join(cancelled), "discarded");
      yield* awaitPacking([]);
      // The client lost its connection and repeats the call.
      assert.strictEqual(yield* reasonOf(cancelledSend), "discarded");

      // The page that sent it reloads, and the send goes on.
      const left = yield* Effect.forkScoped(send);
      yield* awaitPacking([ENVIRONMENT]);
      const leaving = yield* Effect.forkScoped(Fiber.interrupt(left));
      yield* Queue.offer(gate, undefined);
      yield* Fiber.join(leaving);
      assert.lengthOf((yield* awaitPacking([])).sends, 1);
      assert.strictEqual(yield* reasonOf(cancel), "not-found");
    }).pipe(Effect.scoped, Effect.provide(server(Effect.never, { beforePack: Queue.take(gate) })));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("starts no other VM for a message that a VM may have, and reuses no id of it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* saveNotes;
    const { calls, server } = yield* fakeVms;
    yield* BoatThreadSends.BoatThreadSends.use(({ send }) => send(input())).pipe(
      Effect.andThen(Queue.take(calls)),
      Effect.provide(server(Effect.never)),
    );
    const file = path.join(yield* folder, "send.json");
    const record = yield* fs.readFileString(file);
    yield* fs.writeFileString(file, record.replace('"launched":false', '"launched":true'));

    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* awaitSend("failed");
      const newEnvironmentId = EnvironmentId.make("cloud-2");
      assert.strictEqual(
        yield* reasonOf(sends.retry({ environmentId: ENVIRONMENT, newEnvironmentId })),
        "may-be-sent",
      );
      assert.isTrue((yield* sends.discard({ environmentId: ENVIRONMENT })).mayHaveArrived);
      assert.deepStrictEqual(yield* Queue.clear(calls), ["sign in", "sign in"]);
    }).pipe(Effect.provide(server(templateMissing)));
    // The VM's thread would pass for a delivery of the edited message, also after a restart.
    const edited = BoatThreadSends.BoatThreadSends.use(({ send }) => send(input("Edited")));
    assert.strictEqual(
      yield* reasonOf(edited).pipe(Effect.provide(server(templateMissing))),
      "may-be-sent",
    );
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect(
  "knows what a VM got for another thread, and takes back only the message that was named",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* saveNotes;
      const { server } = yield* fakeVms;
      const second = ThreadId.make("thread-2");
      const edited = input("Edited");
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        const takeBack = sends.discard({ environmentId: ENVIRONMENT, threadId: THREAD });
        yield* sends.send({ ...input(), localWork: { includeUncommitted: true } });
        yield* awaitSend("failed");
        yield* takeBack;
        yield* saveNotes;
        yield* sends.send({ ...edited, launch: { ...edited.launch, threadId: second } });

        const root = path.dirname(yield* folder);
        const records = yield* Effect.forEach(yield* fs.readDirectory(root), (name) =>
          fs.readFileString(path.join(root, name, "send.json")),
        );
        const record = records.find((text) => text.includes(second));
        assert.include(record, '"followsDiscarded":{"branches":["main"]}');

        assert.strictEqual((yield* takeBack).launch.initialMessage.text, "Read the notes");
        assert.strictEqual((yield* awaitSend("failed"))?.threadId, second);
      }).pipe(Effect.provide(server(templateMissing)));
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("ends a send with its thread, and never starts that thread again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* saveNotes;
    const { calls, server } = yield* fakeVms;
    const thread = { environmentId: ENVIRONMENT, threadId: THREAD };
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(input());
      yield* Queue.take(calls);
      assert.strictEqual(yield* Effect.flip(sends.end(thread, Effect.fail("away"))), "away");
      assert.strictEqual(yield* Queue.take(calls), "start");
      yield* sends.end(thread, Effect.void);
      assert.deepStrictEqual(yield* fs.readDirectory(yield* folder), ["send.json"]);
      const note = yield* fs.readFileString(`${yield* folder}/send.json`);
      assert.notInclude(note, "Read the notes");
      assert.notInclude(note, "Notes");
      assert.strictEqual(yield* reasonOf(sends.send(input())), "discarded");
    }).pipe(Effect.provide(server(Effect.never)));
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      assert.strictEqual(yield* reasonOf(sends.send(input("Edited"))), "may-be-sent");
    }).pipe(Effect.provide(server(Effect.never)));
    assert.deepStrictEqual(yield* Queue.clear(calls), []);
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("deletes a VM that a new one replaced, but not while the message has no other", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { removals, server } = yield* fakeVms;
    const second = EnvironmentId.make("cloud-2");
    const away = new BoatDeleteThreadError({
      failure: { reason: "boat", problem: { reason: "unreachable" } },
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(input());
      yield* awaitSend("failed");
      yield* sends.retry({ environmentId: ENVIRONMENT, newEnvironmentId: second });
      yield* awaitSend("failed");
      assert.deepStrictEqual(yield* Queue.clear(removals), []);
      const back = { environmentId: second, newEnvironmentId: ENVIRONMENT };
      assert.strictEqual(yield* reasonOf(sends.retry(back)), "other-send");

      yield* sends.discard({ environmentId: second });
      assert.strictEqual(yield* Queue.take(removals), ENVIRONMENT);
      assert.strictEqual(yield* reasonOf(sends.send(input("Edited"))), "may-be-sent");
    }).pipe(Effect.provide(server(templateMissing, { removed: Effect.fail(away) })));

    // Boat was away, so the next start tries again, and then no more.
    const restarted = server(templateMissing, {
      removed: Effect.succeed({ vm: "deleted", keptBecause: null }),
    });
    yield* Effect.gen(function* () {
      assert.strictEqual(yield* Queue.take(removals), ENVIRONMENT);
      yield* TestClock.adjust("2 hours");
      assert.deepStrictEqual(yield* Queue.clear(removals), []);
    }).pipe(Effect.provide(restarted));
  }).pipe(Effect.provide(layerServerDisk)),
);
