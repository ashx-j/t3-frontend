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
import {
  BOAT_MOVE_PROMPT_MAX_CHARS,
  BoatSendConversationInput,
} from "@t3tools/contracts/boat/threadMove";
import { BoatDeleteThreadError } from "@t3tools/contracts/boat/threadDelete";
import type {
  BoatReadTransferResult,
  BoatThreadSend,
  BoatThreadSendError,
} from "@t3tools/contracts/boat/threadSend";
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
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AgentFiles from "./AgentFiles.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as LocalWork from "./LocalWork.ts";
import * as ThreadDelivery from "./ThreadDelivery.ts";
import { decodeThreadSendRecord, encodeThreadSendRecord } from "./ThreadSendRecord.ts";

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
      githubCheckout: () => Effect.succeed(fallback),
      completeSnapshot: ({ baseRef }) =>
        Effect.gen(function* () {
          yield* beforePack;
          return {
            branch: baseRef ?? "main",
            push: {
              repository: yield* fs.makeTempDirectoryScoped(),
              bytes: 1,
              head: "a".repeat(40),
            },
          };
        }).pipe(Effect.orDie),
      read: () => Effect.never,
      pack: ({ files, baseRef }) =>
        Effect.gen(function* () {
          yield* beforePack;
          const bundlePath = yield* fs.makeTempFileScoped();
          yield* fs.writeFileString(bundlePath, "bundle");
          return {
            sent: LOCAL_WORK,
            ...(!files && { checkout: fallback }),
            branch: baseRef ?? "main",
            ...(files && {
              files,
              push: {
                repository: yield* fs.makeTempDirectoryScoped(),
                bytes: 1,
                head: "a".repeat(40),
              },
            }),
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
  const starts = yield* Queue.unbounded<EnvironmentId>();
  const branches = yield* Queue.unbounded<string | null>();
  const server = (
    outcome: Outcome,
    {
      ready = outcome,
      signIn = outcome,
      transferVm = () => Effect.never,
      clearTransfer = () => Effect.void,
      beforePack = Effect.void,
      removed = Effect.never,
      onBoat = null,
      exists = () => Effect.succeed(true),
    }: {
      readonly ready?: ReturnType<BoatThreadVms.BoatThreadVms["Service"]["ready"]>;
      readonly signIn?: ReturnType<BoatThreadVms.BoatThreadVms["Service"]["signIn"]>;
      readonly transferVm?: BoatThreadVms.BoatThreadVms["Service"]["transferVm"];
      readonly clearTransfer?: BoatThreadVms.BoatThreadVms["Service"]["clearTransfer"];
      readonly beforePack?: Effect.Effect<void>;
      readonly removed?: ReturnType<BoatThreadVms.BoatThreadVms["Service"]["remove"]>;
      readonly exists?: BoatThreadVms.BoatThreadVms["Service"]["exists"];
      readonly onBoat?: Stream.Success<BoatThreadVms.BoatThreadVms["Service"]["onBoat"]>;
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
          noteActivity: Effect.void,
          changes: Stream.make([]).pipe(Stream.concat(Stream.never)),
          onBoat: Stream.make(onBoat).pipe(Stream.concat(Stream.never)),
          read: Effect.never,
          exists,
          wake: () => Effect.never,
          start: ({ environmentId }) => Queue.offer(starts, environmentId).pipe(Effect.asVoid),
          pair: () => Effect.never,
          ready: () => Effect.andThen(Queue.offer(calls, "start"), ready),
          transferVm,
          clearTransfer,
          signIn: ({ branch }) =>
            Queue.offer(branches, branch).pipe(
              Effect.andThen(Queue.offer(calls, "sign in")),
              Effect.andThen(signIn),
            ),
          remove: (environmentId) => Effect.andThen(Queue.offer(removals, environmentId), removed),
          forget: () => Effect.void,
        }),
      ),
      Layer.provide(
        Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
          scratchRoot: Effect.never,
          settledScratchRoot: Effect.never,
          relocateScratchProject: Effect.never,
          ensureScratchProject: Effect.never,
          isScratchProject: (id) => Effect.succeed(id === "scratch"),
          folderForThread: () => Effect.never,
          namedProjectsRoot: "/projects",
          createNamedProject: () => Effect.never,
        }),
      ),
      Layer.provide(layerLocalWork(beforePack)),
    );
  return { calls, starts, removals, branches, server };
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

it.effect(
  "refuses a mismatched workspace before starting and keeps scratch sends for a compatible client",
  () =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { calls, server } = yield* fakeVms;
      const local = input();
      const root = { ...local.launch, workspaceStrategy: { type: "root" as const } };
      const projectId = ProjectId.make("scratch");
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        const github = {
          source: "github" as const,
          title: "Repo",
          repositoryUrl: "https://github.com/owner/repo",
        };
        const empty = { source: "empty" as const, title: "No project" };
        for (const invalid of [
          { ...local, project: empty },
          { ...local, project: github, launch: root },
          { ...local, projectId },
          { ...local, launch: root },
        ]) {
          assert.equal(yield* reasonOf(sends.send(invalid)), "invalid-workspace");
        }
        assert.deepStrictEqual(yield* Queue.clear(calls), []);
        yield* sends.send({ ...local, projectId, launch: root });
        yield* awaitSend("failed");
        const take = { environmentId: ENVIRONMENT };
        assert.equal(yield* reasonOf(sends.discard(take)), "not-saved");
        assert.equal((yield* awaitSend("failed"))?.threadId, THREAD);
        const taken = yield* sends.discard({ ...take, acceptsThreadProjects: true });
        assert.deepStrictEqual(taken.launch.workspaceStrategy, { type: "root" });
        assert.equal(taken.launch.initialMessage.text, "Read the notes");
      }).pipe(Effect.provide(server(templateMissing)));
    }).pipe(Effect.provide(layerServerDisk)),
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
      assert.deepStrictEqual(taken.launch.workspaceStrategy, {
        type: "worktree",
        baseRef: "feature",
      });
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
      assert.deepStrictEqual(edited.launch.workspaceStrategy, {
        type: "worktree",
        baseRef: "main",
      });
      assert.deepStrictEqual(edited.localWork, heldBack);
    }).pipe(Effect.provide(server(templateMissing)));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("an agent starts a files VM before packing and can retry a rejected send", () =>
  Effect.gen(function* () {
    const { server, starts, removals } = yield* fakeVms;
    const message = input();
    const request = {
      ...message,
      files: true,
      launch: { ...message.launch, creationSource: "mcp" as const },
    };
    let limited = true;
    const removed = Effect.gen(function* () {
      if (limited) {
        limited = false;
        return yield* new BoatDeleteThreadError({
          failure: { reason: "boat", problem: { reason: "limit-reached", retryAfterSeconds: 60 } },
        });
      }
      return { vm: "deleted" as const, keptBecause: null };
    });
    const attempts: EnvironmentId[] = [];
    const beforePack = Effect.gen(function* () {
      attempts.push(Option.getOrThrow(yield* Queue.poll(starts)));
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      assert.equal(yield* reasonOf(sends.send(request)), "attachment-unavailable");
      assert.equal(yield* Queue.take(removals), attempts[0]);
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Queue.clear(removals), []);
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Queue.take(removals), attempts[0]);
      yield* saveNotes;
      yield* sends.send(request);
      yield* sends.send(request);
      assert.lengthOf(attempts, 2);
      assert.notEqual(attempts[1], attempts[0]);
      assert.equal((yield* sends.detailsOf(THREAD))?.environmentId, attempts[1]);
      assert.deepStrictEqual(yield* Queue.clear(starts), []);
    }).pipe(
      Effect.provide(
        server(Effect.never, {
          beforePack,
          removed,
        }),
      ),
    );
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
      assert.equal(yield* sends.threadOf(ENVIRONMENT), THREAD);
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
    const project = {
      source: "github" as const,
      title: "Remote",
      repositoryUrl: "https://github.com/owner/repo",
      environmentId: EnvironmentId.make("remote"),
    };
    const away = new BoatDeleteThreadError({
      failure: { reason: "boat", problem: { reason: "unreachable" } },
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send({ ...input(), project });
      const first = yield* awaitSend("failed");
      assert.equal(first?.projectEnvironmentId, project.environmentId);
      assert.equal(yield* reasonOf(sends.send(input())), "other-send");
      yield* sends.retry({ environmentId: ENVIRONMENT, newEnvironmentId: second });
      yield* awaitSend("failed");
      assert.deepStrictEqual(yield* Queue.clear(removals), []);
      const back = { environmentId: second, newEnvironmentId: ENVIRONMENT };
      assert.strictEqual(yield* reasonOf(sends.retry(back)), "other-send");

      assert.equal(yield* reasonOf(sends.discard({ environmentId: second })), "not-saved");
      assert.deepStrictEqual(yield* Queue.clear(removals), []);
      const taken = yield* sends.discard({ environmentId: second, acceptsThreadProjects: true });
      assert.deepStrictEqual(taken.project, project);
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

const source = EnvironmentId.make("source");
const fromAnotherMachine = {
  ...input(),
  project: {
    source: "github" as const,
    environmentId: source,
    title: "Repo",
    repositoryUrl: "https://github.com/owner/repo",
  },
  localWork: { transferFrom: source, includeUncommitted: true },
};
const reply = (stdout: string) => ({ stdout, stderr: "", exitCode: 0, timedOut: false });
const transferProgress = (phase: "waiting" | "receiving" | "arrived", bytes?: number) =>
  BoatThreadSends.BoatThreadSends.use(({ changes }) =>
    changes.pipe(
      Stream.map(({ sends }) => sends[0]),
      Stream.filter(
        (send) =>
          send?.transfer?.phase === phase && (bytes === undefined || send.transfer.bytes === bytes),
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

it.effect(
  "offers the script an address before boot and pins a completed push across restarts",
  () =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server, calls } = yield* fakeVms;
      const fs = yield* FileSystem.FileSystem;
      const vm = { address: "https://vm.example", ready: Effect.never, run: () => Effect.never };
      let first: BoatReadTransferResult = null;
      const early = yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send(fromAnotherMachine);
        const ticket = yield* sends.readTransfer(THREAD);
        assert.isTrue(ticket?.canUseGitHub);
        first = yield* sends.readTransfer(THREAD, { claim: true });
        assert.deepInclude(first, ticket!);
        assert.isNull(yield* sends.readTransfer(THREAD, { claim: true }));
        assert.isFalse(ticket?.ready);
        assert.isNull(ticket?.maxBytes);
        assert.notInclude(JSON.stringify(yield* transferProgress("waiting")), ticket!.token);
        return ticket!;
      }).pipe(Effect.provide(server(Effect.never, { transferVm: () => Effect.succeed(vm) })));
      const claim = { claim: true, recoverTryId: early.tryId };
      const late = () => ({ threadId: THREAD, claimId: first!.claimId!, problem: "disconnected" });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        assert.isNull(yield* sends.readTransfer(THREAD, claim));
        yield* TestClock.adjust("60 seconds");
        assert.isNull(yield* sends.readTransfer(THREAD, { ...claim, recoverTryId: "stale" }));
        const second = yield* sends.readTransfer(THREAD, claim);
        assert.notEqual(second!.claimId, first!.claimId);
        yield* sends.failTransfer(late());
        yield* sends.readTransfer(THREAD, { startedTryId: early.tryId });
        assert.isTrue((yield* transferProgress("waiting"))?.transfer?.started);
        // The renewals of this time are lost with the restart.
        yield* TestClock.adjust("80 seconds");
      }).pipe(Effect.provide(server(Effect.never, { transferVm: () => Effect.succeed(vm) })));
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* TestClock.adjust("60 seconds");
        assert.isNull(yield* sends.readTransfer(THREAD, claim));
        yield* sends.failTransfer(late());
        assert.isTrue((yield* transferProgress("waiting"))?.transfer?.started);
      }).pipe(Effect.provide(server(Effect.never, { transferVm: () => Effect.succeed(vm) })));
      const replies = yield* Queue.unbounded<string | null>();
      const run = (command: string) =>
        Effect.gen(function* () {
          assert.notInclude(command, early.token);
          const next = yield* Queue.take(replies);
          return next === null ? null : reply(next);
        });
      const restart = () =>
        server(Effect.never, {
          transferVm: () => Effect.succeed({ ...vm, ready: Effect.void, run }),
        });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* Queue.offerAll(replies, [null, "limit=4096\nbytesReceived=120"]);
        assert.equal((yield* transferProgress("receiving"))?.transfer?.bytes, 120);
        assert.deepEqual(yield* sends.readTransfer(THREAD), {
          ...early,
          ready: true,
          maxBytes: 4096,
        });
      }).pipe(Effect.provide(restart()));
      const start = "a".repeat(40);
      const head = "b".repeat(40);
      yield* Queue.offer(
        replies,
        `bytesReceived=210\ncomplete\n${start}\n${head}\n${start}\nbranch=main\nstart=${start}\nhead=${head}\ncommits=1\nchanges=2\nstayed=350\nignored=build/\nsecret=.env\ncase=.ENV\nnested=sub\nlfs=file\nignored=bad\rname\nignored=${"a".repeat(300)}\ndone`,
      );
      for (let i = 0; i < 2; i++) {
        yield* Effect.gen(function* () {
          assert.equal(yield* Queue.take(calls), "start");
          const sends = yield* BoatThreadSends.BoatThreadSends;
          assert.isNull(yield* sends.readTransfer(THREAD));
          const received = yield* transferProgress("arrived");
          assert.equal(received?.transfer?.tryId, early.tryId);
          assert.deepEqual(received?.localWork?.leftBehind, {
            more: true,
            ignoredFiles: 3,
            ignoredPaths: ["build/", ".env", ".ENV"],
            submodulePaths: ["sub"],
            lfsPaths: ["file"],
          });
          assert.equal(received?.localWork?.changedFiles, 2);
          assert.include(yield* fs.readFileString((yield* folder) + "/send.json"), head);
        }).pipe(Effect.provide(restart()));
      }
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect(
  "times out without losing the message, replaces the try and revokes it on take-back",
  () =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server } = yield* fakeVms;
      const cleared: string[] = [];
      const vm = server(Effect.never, {
        transferVm: () =>
          Effect.succeed({
            address: "https://vm.example",
            ready: Effect.void,
            run: () => Effect.succeed(reply("limit=500\nbytesReceived=5")),
          }),
        clearTransfer: (_, id) =>
          Effect.sync(() => {
            cleared.push(id);
          }),
      });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send(fromAnotherMachine);
        const first = yield* sends.readTransfer(THREAD, { claim: true });
        yield* transferProgress("receiving");
        yield* TestClock.adjust("11 minutes");
        const failed = yield* awaitSend("failed");
        assert.deepInclude(failed?.state.phase === "failed" && failed.state.failure, {
          reason: "refused",
          transferProblem: "timeout",
        });
        assert.equal(failed?.textStart, "Read the notes");
        assert.include(cleared, first!.tryId);
        yield* sends.retry({ threadId: THREAD, environmentId: ENVIRONMENT });
        const second = yield* sends.readTransfer(THREAD, { claim: true });
        assert.notEqual(first?.token, second?.token);
        assert.notEqual(first?.tryId, second?.tryId);
        yield* sends.failTransfer({
          threadId: THREAD,
          claimId: first!.claimId!,
          problem: "disconnected",
        });
        assert.equal((yield* sends.readTransfer(THREAD))?.tryId, second?.tryId);
        yield* sends.failTransfer({
          threadId: THREAD,
          claimId: second!.claimId!,
          problem: "permission",
        });
        const stopped = yield* awaitSend("failed");
        assert.deepInclude(stopped?.state.phase === "failed" && stopped.state.failure, {
          transferProblem: "permission",
        });
        assert.equal(
          yield* reasonOf(
            sends.retry({
              threadId: THREAD,
              environmentId: ENVIRONMENT,
              previousTryId: first!.tryId,
            }),
          ),
          "other-send",
        );
        assert.equal(
          yield* reasonOf(
            sends.retry({ threadId: ThreadId.make("other"), environmentId: ENVIRONMENT }),
          ),
          "not-found",
        );
        const kept = yield* sends.discard({
          environmentId: ENVIRONMENT,
          acceptsThreadProjects: true,
        });
        assert.equal(kept.launch.initialMessage.text, "Read the notes");
        assert.equal(kept.localWork?.transferFrom, source);
        assert.include(cleared, second!.tryId);
        assert.isNull(yield* sends.readTransfer(THREAD));
      }).pipe(Effect.provide(vm));
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect.each(["main", "upstream/release", "origin/release"])(
  "uses the saved branch %s when dropping the failed transfer for GitHub",
  (baseRef) =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server, calls, branches } = yield* fakeVms;
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send({
          ...fromAnotherMachine,
          launch: {
            ...fromAnotherMachine.launch,
            creationSource: "web",
            workspaceStrategy: { type: "worktree", baseRef },
          },
        });
        const ticket = yield* sends.readTransfer(THREAD, { claim: true });
        assert.equal(ticket?.baseRef, baseRef);
        yield* sends.failTransfer({
          threadId: THREAD,
          claimId: ticket!.claimId!,
          problem: "disconnected",
        });
        assert.isTrue((yield* awaitSend("failed"))?.transfer?.canUseGitHub);
        assert.equal(
          yield* reasonOf(
            sends.retry({ threadId: THREAD, environmentId: ENVIRONMENT, githubInsteadOf: "stale" }),
          ),
          "other-send",
        );
        yield* sends.retry({
          threadId: THREAD,
          environmentId: ENVIRONMENT,
          githubInsteadOf: ticket!.tryId,
        });
        assert.isNull(yield* sends.readTransfer(THREAD));
        assert.equal(yield* Queue.take(calls), "start");
        assert.equal(yield* Queue.take(branches), baseRef);
        assert.isUndefined((yield* awaitSend("delivering"))?.transfer);
      }).pipe(
        Effect.provide(
          server(Effect.never, {
            ready: Effect.void,
            transferVm: () =>
              Effect.succeed({
                address: "https://vm.example",
                ready: Effect.never,
                run: () => Effect.never,
              }),
          }),
        ),
      );
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("starts from GitHub's branch when the script finds nothing that GitHub lacks", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server, calls } = yield* fakeVms;
    const fs = yield* FileSystem.FileSystem;
    const cleared: string[] = [];
    const answers = server(Effect.never, {
      transferVm: () =>
        Effect.succeed({
          address: "https://vm.example",
          ready: Effect.void,
          run: () =>
            Effect.succeed(reply("nothing\nbranch=feature\nstayed=1\nsecret=.env\nlimit=500")),
        }),
      clearTransfer: (_, id) => Effect.sync(() => void cleared.push(id)),
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(fromAnotherMachine);
      assert.equal(yield* Queue.take(calls), "start");
      const send = yield* awaitSend("waiting");
      assert.isDefined(send);
      assert.isUndefined(send?.transfer);
      assert.deepEqual(send?.localWork?.leftBehind.ignoredPaths, [".env"]);
      assert.isNull(yield* sends.readTransfer(THREAD));
      assert.lengthOf(cleared, 1);
      const { payload } = yield* fs
        .readFileString((yield* folder) + "/send.json")
        .pipe(Effect.flatMap(decodeThreadSendRecord));
      assert.isUndefined(payload?.localWork);
      assert.deepEqual(payload?.launch.workspaceStrategy, {
        type: "worktree",
        baseRef: "feature",
      });
    }).pipe(Effect.provide(answers));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect(
  "keeps the script's disk refusal and checks the old try before issuing another ticket",
  () =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server, calls } = yield* fakeVms;
      const replies = yield* Queue.unbounded<string>();
      const vm = server(Effect.never, {
        transferVm: () =>
          Effect.succeed({
            address: "https://vm.example",
            ready: Effect.void,
            run: () => Queue.take(replies).pipe(Effect.map(reply)),
          }),
      });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send(fromAnotherMachine);
        const ticket = yield* sends.readTransfer(THREAD);
        yield* Queue.offer(replies, "refused=too-large\nbytes=600\nmaxBytes=500");
        const failed = yield* awaitSend("failed");
        assert.deepInclude(failed?.state.phase === "failed" && failed.state.failure, {
          reason: "refused",
          transferProblem: "too-large",
          bytes: 600,
          maxBytes: 500,
        });
        assert.isNull(yield* sends.readTransfer(THREAD));
        const start = "c".repeat(40);
        yield* Queue.offer(
          replies,
          `complete\n${start}\n${start}\nnone\nbranch=main\nstart=${start}\nhead=${start}\ndone`,
        );
        yield* sends.retry({ threadId: THREAD, environmentId: ENVIRONMENT });
        assert.equal(yield* Queue.take(calls), "start");
        assert.equal((yield* transferProgress("arrived"))?.transfer?.tryId, ticket!.tryId);
        assert.isNull(yield* sends.readTransfer(THREAD));
      }).pipe(Effect.provide(vm));
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("only transfer manifests need a starter that understands version 2", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send({ ...input(), localWork: { includeUncommitted: true } });
      assert.include(yield* fs.readFileString((yield* folder) + "/send.json"), '"version":1');
      yield* sends.send({
        ...fromAnotherMachine,
        environmentId: EnvironmentId.make("cloud-2"),
        launch: { ...fromAnotherMachine.launch, threadId: ThreadId.make("thread-2") },
      });
      const root = (yield* ServerConfig.ServerConfig).stateDir + "/boat-sends";
      const records = yield* Effect.forEach(yield* fs.readDirectory(root), (name) =>
        fs.readFileString(root + "/" + name + "/send.json"),
      );
      assert.include(
        records.find((record) => record.includes('"transferFrom"')),
        '"version":2',
      );
    }).pipe(Effect.provide(server(Effect.never)));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("keeps polling the same upload through lost replies and transient Boat failures", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    let sessions = 0;
    let polls = 0;
    const vm = server(Effect.never, {
      transferVm: () =>
        Effect.sync(() => {
          sessions++;
          return {
            address: "https://vm.example",
            ready: Effect.void,
            run: () => {
              switch (++polls) {
                case 1:
                  return Effect.succeed(reply("limit=500\nbytesReceived=5"));
                case 2:
                  return Effect.fail(
                    new BoatThreadVmError({
                      failure: { reason: "boat", problem: { reason: "unreachable" } },
                    }),
                  );
                case 3:
                  return Effect.succeed({ ...reply(""), timedOut: true, exitCode: 1 });
                case 4:
                  return Effect.succeed(reply(""));
                default:
                  return Effect.succeed(reply("bytesReceived=100\nwaiting"));
              }
            },
          };
        }),
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(fromAnotherMachine);
      yield* transferProgress("receiving");
      yield* TestClock.adjust("25 seconds");
      assert.isAtLeast(polls, 5);
      yield* transferProgress("receiving", 100);
      assert.equal(sessions, 1);
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("asks for another push when a retry finds that the pinned repository is gone", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    const replies = yield* Queue.unbounded<string>();
    const vm = server(templateMissing, {
      transferVm: () =>
        Effect.succeed({
          address: "https://vm.example",
          ready: Effect.void,
          run: () => Queue.take(replies).pipe(Effect.map(reply)),
        }),
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(fromAnotherMachine);
      const old = yield* sends.readTransfer(THREAD);
      const head = "b".repeat(40);
      yield* Queue.offer(
        replies,
        `complete\n${head}\n${head}\nnone\nbranch=main\nstart=${head}\nhead=${head}\ndone`,
      );
      assert.equal((yield* awaitSend("failed"))?.transfer?.phase, "arrived");
      yield* Queue.offerAll(replies, ["retired", "limit=500"]);
      yield* sends.retry({ threadId: THREAD, environmentId: ENVIRONMENT });
      const next = yield* sends.readTransfer(THREAD);
      assert.isTrue(next?.ready);
      assert.notEqual(next?.tryId, old?.tryId);
      assert.notEqual(next?.token, old?.token);
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);

const conversation = {
  source: { environmentId: source, threadId: THREAD, handoffId: "move-1" },
  lastPosition: 17,
  title: "Moving notes",
  modelSelection: input().launch.modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  messages: [
    { role: "user" as const, text: "The first snapshot", createdAt: "2026-01-01T00:00:00Z" },
  ],
};
const move = {
  environmentId: ENVIRONMENT,
  projectId: ProjectId.make("scratch"),
  project: { source: "empty" as const, title: "No project", environmentId: source },
  conversation,
};

it.effect("a files retry packs the agent's original worktree branch even without local work", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    const repositoryUrl = fromAnotherMachine.project.repositoryUrl;
    const denied = Effect.fail(
      new BoatThreadVmError({
        failure: {
          reason: "project-failed",
          githubAccess: true,
          repositoryUrl,
          message: "No access",
        },
      }),
    );
    const vm = server(denied, { transferVm: () => templateMissing });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const request = { ...input(), localBase: "feature" };
      yield* sends.send(request);
      assert.equal((yield* awaitSend("failed"))?.repositoryUrl, repositoryUrl);
      const failure = yield* sends.deliver({ ...request, files: true, localBase: "renamed" });
      assert.equal(failure?.reason, "template-missing");
      const fs = yield* FileSystem.FileSystem;
      const record = yield* decodeThreadSendRecord(
        yield* fs.readFileString((yield* folder) + "/send.json"),
      );
      assert.equal(record.payload?.localWork?.branch, "feature");
      assert.deepStrictEqual(record.payload?.launch.workspaceStrategy, {
        type: "worktree",
        baseRef: "feature",
      });
      assert.equal((yield* sends.detailsOf(THREAD))?.source, "files");
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("a local files retry keeps its VM when the client disconnects during packing", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server, starts, removals } = yield* fakeVms;
    const gate = yield* Queue.unbounded<void>();
    const denied = Effect.fail(
      new BoatThreadVmError({
        failure: {
          reason: "project-failed",
          githubAccess: true,
          repositoryUrl: fromAnotherMachine.project.repositoryUrl,
          message: "No access",
        },
      }),
    );
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const request = input();
      yield* sends.send(request);
      yield* awaitSend("failed");
      const retry = yield* Effect.forkScoped(
        sends.retry({
          environmentId: ENVIRONMENT,
          threadId: THREAD,
          filesFrom: { projectId: request.projectId },
        }),
      );
      const vm = yield* Queue.take(starts);
      const leaving = yield* Effect.forkScoped(Fiber.interrupt(retry));
      yield* Queue.offer(gate, undefined);
      yield* Fiber.join(leaving);
      assert.notEqual(vm, ENVIRONMENT);
      assert.equal((yield* sends.detailsOf(THREAD))?.environmentId, vm);
      assert.deepStrictEqual(yield* Queue.clear(removals), []);
    }).pipe(Effect.provide(server(denied, { beforePack: Queue.take(gate) })));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect.each([false, true])(
  "switches a refused clone to files on a fresh VM, move=%s",
  (moving) =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server } = yield* fakeVms;
      const denied = Effect.fail(
        new BoatThreadVmError({
          failure: { reason: "project-failed", githubAccess: true, message: "No access" },
        }),
      );
      const newEnvironmentId = EnvironmentId.make("replacement");
      const { project, projectId, launch } = fromAnotherMachine;
      let missing = !moving;
      const vm = server(denied, {
        transferVm: (input) =>
          missing
            ? templateMissing
            : Effect.succeed({
                address: "https://vm.example",
                ready: input.project?.source === "files" ? Effect.never : denied,
                run: () => Effect.never,
              }),
      });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send(
          moving
            ? {
                ...move,
                project,
                projectId,
                localWork: { transferFrom: source, includeUncommitted: false },
              }
            : {
                project,
                projectId,
                environmentId: ENVIRONMENT,
                localWork: fromAnotherMachine.localWork,
                launch: { ...launch, workspaceStrategy: { type: "worktree", baseRef: "feature" } },
              },
        );
        if (missing) {
          yield* awaitSend("failed");
          missing = false;
          yield* sends.retry({ threadId: THREAD, environmentId: ENVIRONMENT });
        }
        const first = (yield* awaitSend("failed"))!;
        const filesFrom = {
          projectId,
          project: { source: "files" as const, title: project.title, environmentId: source },
        };
        const retry = { threadId: first.threadId, environmentId: ENVIRONMENT, filesFrom };
        assert.equal(yield* reasonOf(sends.retry(retry)), "invalid-workspace");
        yield* sends.retry({ ...retry, newEnvironmentId });
        const claim = (environmentId: EnvironmentId, id: ProjectId) =>
          sends.readTransfer(first.threadId, {
            claim: true,
            source: { environmentId, projectId: id },
          });
        assert.isNull(yield* claim(EnvironmentId.make("other"), projectId));
        assert.isNull(yield* claim(source, ProjectId.make("other")));
        assert.isNull(yield* sends.readTransfer(first.threadId, { claim: true }));
        const ticket = yield* claim(source, projectId);
        assert.isDefined(ticket?.claimId);
        assert.isUndefined(ticket?.canUseGitHub);
        assert.equal(ticket?.includeUncommitted, !moving);
        assert.equal(ticket?.baseRef, moving ? undefined : "feature");
        const next = (yield* awaitSend("waiting"))!;
        assert.equal(next.environmentId, newEnvironmentId);
        assert.equal(next.source, "files");
        assert.deepStrictEqual(next.original, first.original);
        assert.deepStrictEqual(next.modelSelection, first.modelSelection);
        assert.deepStrictEqual(next.attachments, first.attachments);
        assert.equal(next.textStart, first.textStart);
      }).pipe(Effect.provide(vm));
    }).pipe(Effect.provide(layerServerDisk)),
);

it("rejects oversized conversations at the RPC boundary without trimming them", () => {
  const valid = Schema.is(BoatSendConversationInput);
  const message = conversation.messages[0]!;
  const accepts = (count: number, text: string) =>
    valid({
      ...move,
      conversation: {
        ...conversation,
        messages: Array.from({ length: count }, () => ({ ...message, text })),
      },
    });
  const prompt = (size: number) =>
    valid({ ...move, conversation: { ...conversation, continuationPrompt: "p".repeat(size) } });
  assert.isTrue(prompt(BOAT_MOVE_PROMPT_MAX_CHARS));
  assert.isFalse(prompt(BOAT_MOVE_PROMPT_MAX_CHARS + 1));
  assert.isTrue(accepts(2000, "a"));
  assert.isFalse(accepts(2001, "a"));
  assert.isFalse(accepts(1, "a".repeat(200_001)));
  assert.isFalse(accepts(7, "界".repeat(200_000)));
});

it.effect("admits only one move of an original across windows until it is cancelled", () =>
  Effect.gen(function* () {
    const { server, calls } = yield* fakeVms;
    const second = {
      ...move,
      environmentId: EnvironmentId.make("cloud-2"),
      conversation: { ...conversation, source: { ...conversation.source, handoffId: "move-2" } },
    };
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const results = yield* Effect.forEach(
        [move, second],
        (request) =>
          sends.send(request).pipe(
            Effect.match({
              onSuccess: () => "accepted",
              onFailure: (error) => error.failure.reason,
            }),
          ),
        { concurrency: 2 },
      );
      assert.deepStrictEqual(results.toSorted(), ["accepted", "other-send"]);
      yield* Queue.take(calls);
      const send = (yield* awaitSend("waiting"))!;
      assert.isFalse(yield* sends.confirmMove(send));
      yield* sends.discardMove(send);
      yield* sends.send(send.environmentId === ENVIRONMENT ? second : move);
      yield* Queue.take(calls);
    }).pipe(Effect.provide(server(Effect.never)));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("reports a machine Boat kept after cancellation even to a client that reconnects", () =>
  Effect.gen(function* () {
    const { server } = yield* fakeVms;
    const kept = { environmentId: ENVIRONMENT, keptBecause: "key-not-allowed" as const };
    const reported = BoatThreadSends.BoatThreadSends.use(({ changes }) =>
      changes.pipe(
        Stream.map(({ keptVms }) => keptVms),
        Stream.filter((vms) => !!vms?.length),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
    );
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const continuationPrompt = "Check the last change. ".repeat(20).trim();
      yield* sends.send({ ...move, conversation: { ...conversation, continuationPrompt } });
      const discarded = yield* sends.discardMove((yield* awaitSend("failed"))!);
      assert.equal(discarded.continuationPrompt, continuationPrompt);
      assert.deepStrictEqual(yield* reported, [kept]);
    }).pipe(
      Effect.provide(
        server(templateMissing, {
          removed: Effect.succeed({ vm: "kept", keptBecause: kept.keptBecause }),
        }),
      ),
    );
    assert.deepStrictEqual(yield* reported.pipe(Effect.provide(server(Effect.never))), [kept]);
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("keeps a move through restart and deletes its VM on cancellation without a client", () =>
  Effect.gen(function* () {
    const { server, calls, removals } = yield* fakeVms;
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send(move);
      yield* Queue.take(calls);
      const file = (yield* folder) + "/send.json";
      const stored = yield* fs.readFileString(file);
      assert.include(stored, '"version":3');
      assert.include(stored, "The first snapshot");
    }).pipe(Effect.provide(server(Effect.never)));
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const send = (yield* awaitSend("failed"))!;
      assert.deepStrictEqual(send.original, { ...conversation.source, lastPosition: 17 });
      assert.notInclude(JSON.stringify(send), "The first snapshot");
      yield* sends.send(move);
      assert.equal(
        yield* reasonOf(sends.send({ ...move, conversation: { ...conversation, messages: [] } })),
        "other-send",
      );
      yield* sends.retry(move);
      yield* awaitSend("failed");
      const target = { environmentId: ENVIRONMENT, threadId: send.threadId };
      assert.deepStrictEqual(yield* sends.discardMove(target), { mayHaveArrived: false });
      assert.equal(yield* Queue.take(removals), ENVIRONMENT);
      assert.deepStrictEqual(yield* sends.discardMove(target), { mayHaveArrived: false });
      assert.equal(yield* reasonOf(sends.send(move)), "discarded");
      assert.notInclude(
        yield* fs.readFileString((yield* folder) + "/send.json"),
        "The first snapshot",
      );
    }).pipe(
      Effect.provide(
        server(templateMissing, { removed: Effect.succeed({ vm: "deleted", keptBecause: null }) }),
      ),
    );
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("publishes the original after the send expires until the cloud thread is deleted", () =>
  Effect.gen(function* () {
    const { server, calls } = yield* fakeVms;
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send({ ...move, project: fromAnotherMachine.project });
      yield* Queue.take(calls);
    }).pipe(Effect.provide(server(Effect.never)));
    const file = (yield* folder) + "/send.json";
    const record = yield* decodeThreadSendRecord(yield* fs.readFileString(file));
    yield* fs.writeFileString(
      file,
      yield* encodeThreadSendRecord({
        ...record,
        payload: null,
        state: { phase: "sent", at: 0 },
      }),
    );
    yield* TestClock.adjust("31 days");
    yield* Effect.gen(function* () {
      const { changes } = yield* BoatThreadSends.BoatThreadSends;
      const { sources, moves, storageThreads } = yield* Stream.runHead(changes).pipe(
        Effect.map(Option.getOrThrow),
      );
      assert.deepStrictEqual(sources, []);
      assert.deepStrictEqual(storageThreads, [
        { environmentId: ENVIRONMENT, threadId: record.threadId },
      ]);
      assert.deepStrictEqual(moves, []);
    }).pipe(
      // Boat no longer has the VM.
      Effect.provide(
        server(Effect.never, {
          onBoat: { at: 1, environmentIds: new Set(), sandboxes: new Map() },
        }),
      ),
    );
    let present = true;
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const read = Stream.runHead(sends.changes).pipe(Effect.map(Option.getOrThrow));
      const target = { environmentId: ENVIRONMENT, threadId: record.threadId };
      const state = yield* read;
      assert.deepStrictEqual(state.sends, []);
      assert.deepStrictEqual(state.sources, [
        {
          ...target,
          projectId: record.projectId,
          projectEnvironmentId: source,
          source: "github",
          repository: "owner/repo",
        },
      ]);
      assert.deepStrictEqual(yield* sends.sourceOf(ENVIRONMENT, record.threadId), {
        environmentId: ENVIRONMENT,
        projectId: record.projectId,
        project: { ...fromAnotherMachine.project, subdirectory: null },
      });
      assert.deepStrictEqual(state.moves, [
        { ...target, original: { ...conversation.source, lastPosition: 17 } },
      ]);
      assert.isTrue(yield* sends.confirmMove(target));
      present = false;
      assert.isFalse(yield* sends.confirmMove(target));
      yield* sends.end(target, Effect.void);
      assert.deepStrictEqual((yield* read).moves, []);
      assert.deepStrictEqual((yield* read).sources, []);
      assert.deepStrictEqual((yield* read).storageThreads, []);
    }).pipe(Effect.provide(server(Effect.never, { exists: () => Effect.succeed(present) })));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("refuses a second snapshot when a moved thread's completed transfer is gone", () =>
  Effect.gen(function* () {
    const { server } = yield* fakeVms;
    const replies = yield* Queue.unbounded<string>();
    const vm = server(templateMissing, {
      transferVm: () =>
        Effect.succeed({
          address: "https://vm.example",
          ready: Effect.void,
          run: () => Queue.take(replies).pipe(Effect.map(reply)),
        }),
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const { project, projectId, localWork } = fromAnotherMachine;
      yield* sends.send({ ...move, project, projectId, localWork });
      const head = "b".repeat(40);
      yield* Queue.offer(
        replies,
        `complete\n${head}\n${head}\nnone\nbranch=main\nstart=${head}\nhead=${head}\ndone`,
      );
      const first = (yield* awaitSend("failed"))!;
      assert.equal(first.transfer?.phase, "arrived");
      yield* Queue.offer(replies, "retired");
      yield* sends.retry({ environmentId: ENVIRONMENT });
      const next = (yield* awaitSend("failed"))!;
      assert.deepInclude(next.state.phase === "failed" && next.state.failure, {
        reason: "refused",
        transferProblem: "snapshot-lost",
      });
      assert.isNull(yield* sends.readTransfer(first.threadId));
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("fails a move once nobody can reach its machine, and then takes its files again", () =>
  Effect.gen(function* () {
    const { server } = yield* fakeVms;
    const vm = server(Effect.never, {
      transferVm: () =>
        Effect.succeed({
          address: "https://vm.example",
          ready: Effect.void,
          run: (command) =>
            Effect.succeed(
              reply(command.includes("echo retired") ? "retired" : "limit=500\nbytesReceived=5"),
            ),
        }),
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const { project, projectId, localWork } = fromAnotherMachine;
      yield* sends.send({ ...move, project, projectId, localWork });
      const { threadId } = (yield* transferProgress("receiving"))!;
      const claim = { claim: true, source: { environmentId: source, projectId } };
      const first = (yield* sends.readTransfer(threadId, claim))!;
      yield* sends.readTransfer(threadId, { startedTryId: first.tryId });
      const gone = (claimId: string | undefined) =>
        sends.failTransfer({ threadId, claimId: claimId!, problem: "disconnected" });
      // The machine still sends, so only that window lost it.
      yield* gone(first.claimId);
      yield* TestClock.adjust("80 seconds");
      assert.isNotNull(yield* sends.readTransfer(threadId, { claimId: first.claimId! }));
      yield* TestClock.adjust("80 seconds");
      assert.isNull(yield* sends.readTransfer(threadId, claim));
      yield* TestClock.adjust("20 seconds");
      const second = (yield* sends.readTransfer(threadId, claim))!;
      assert.equal(second.tryId, first.tryId);
      const late = { claimId: first.claimId!, startedTryId: first.tryId };
      assert.include(yield* sends.readTransfer(threadId, late), {
        tryId: first.tryId,
        isTaken: true,
      });
      assert.isUndefined((yield* transferProgress("receiving"))?.transfer?.started);
      yield* gone(second.claimId);
      const { state } = (yield* awaitSend("failed"))!;
      assert.include(state.phase === "failed" && state.failure, {
        transferProblem: "disconnected",
      });
      yield* sends.retry({ environmentId: ENVIRONMENT });
      const again = (yield* sends.readTransfer(threadId, claim))!;
      assert.notEqual(again.tryId, first.tryId);
      assert.equal((yield* transferProgress("receiving"))?.transfer?.tryId, again.tryId);
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect.each([
  ["is unreachable", null],
  ["has no continuation yet", false],
  ["confirms the continuation", true],
] as const)("checks a launched move on take-back when the VM %s", ([, confirmed]) =>
  Effect.gen(function* () {
    const { server, calls } = yield* fakeVms;
    const fs = yield* FileSystem.FileSystem;
    yield* BoatThreadSends.BoatThreadSends.use(({ send }) => send(move)).pipe(
      Effect.andThen(Queue.take(calls)),
      Effect.provide(server(Effect.never)),
    );
    let checking = false;
    const signIn = Effect.suspend(() =>
      checking && confirmed !== null
        ? Effect.succeed({
            sessionId: "delivery",
            sandboxId: "sandbox",
            address: "https://vm.example",
            token: Redacted.make("test"),
            branch: null,
            run: () => Effect.never,
          })
        : templateMissing,
    );
    const file = (yield* folder) + "/send.json";
    const saved = yield* fs.readFileString(file);
    yield* fs.writeFileString(file, saved.replace('"launched":false', '"launched":true'));
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const send = (yield* awaitSend("failed"))!;
      const target = { environmentId: ENVIRONMENT, threadId: send.threadId };
      checking = true;
      using presence = vi
        .spyOn(ThreadDelivery, "hasThread")
        .mockReturnValue(Effect.succeed(confirmed === true));
      for (let n = 0; n < 2; n++) {
        if (confirmed) assert.equal(yield* reasonOf(sends.discardMove(target)), "sent");
        else assert.deepStrictEqual(yield* sends.discardMove(target), { mayHaveArrived: true });
      }
      const state = yield* Stream.runHead(sends.changes).pipe(Effect.map(Option.getOrThrow));
      assert.deepStrictEqual(
        state.cancelledMoves,
        confirmed ? [] : [{ ...conversation.source, lastPosition: 17 }],
      );
      if (!confirmed) assert.deepStrictEqual(state.moves, []);
      assert.equal(presence.mock.calls.length, confirmed === null ? 0 : 1);
      assert.deepStrictEqual(yield* Queue.clear(calls), ["sign in", "sign in"]);
    }).pipe(Effect.provide(server(templateMissing, { signIn })));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect.each([fromAnotherMachine, move])(
  "issues the first ticket on retry when a $project.source move failed before reaching the VM",
  ({ project, projectId }) =>
    Effect.gen(function* () {
      const { server } = yield* fakeVms;
      let first = true;
      const vm = server(Effect.never, {
        transferVm: () => {
          if (first) {
            first = false;
            return templateMissing;
          }
          return Effect.succeed({
            address: "https://vm.example",
            ready: Effect.void,
            run: () => Effect.succeed(reply("limit=500")),
          });
        },
      });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send({
          ...move,
          project,
          projectId,
          localWork: fromAnotherMachine.localWork,
          baseRef: "branch-at-dialog-open",
        });
        const send = (yield* awaitSend("failed"))!;
        assert.isUndefined(send.transfer?.canUseGitHub);
        const githubInsteadOf = send.transfer!.tryId;
        assert.equal(
          yield* reasonOf(sends.retry({ environmentId: ENVIRONMENT, githubInsteadOf })),
          "other-send",
        );
        yield* sends.retry({ environmentId: ENVIRONMENT });
        if (project.source === "empty")
          assert.isNull(yield* sends.readTransfer(send.threadId, { claim: true }));
        const ticket = yield* sends.readTransfer(send.threadId, { acceptsFolder: true });
        assert.isNotNull(ticket);
        assert.isUndefined(ticket?.baseRef);
        assert.notEqual(ticket?.tryId, send.transfer?.tryId);
      }).pipe(Effect.provide(vm));
    }).pipe(Effect.provide(layerServerDisk)),
);

const fallback = { repositoryUrl: fromAnotherMachine.project.repositoryUrl, subdirectory: null };
it.effect.each(["agent", "remote", "move", "legacy"] as const)(
  "delivers a %s request once on the same VM after an access refusal",
  (kind) =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server } = yield* fakeVms;
      const { project, projectId, launch } = fromAnotherMachine;
      const request =
        kind === "legacy"
          ? fromAnotherMachine
          : kind === "move"
            ? {
                ...move,
                project,
                projectId,
                localWork: { transferFrom: source, includeUncommitted: false },
              }
            : kind === "agent"
              ? {
                  ...input(),
                  localBase: "caller-worktree",
                  launch: { ...launch, creationSource: "mcp" as const },
                }
              : {
                  ...input(),
                  project,
                  localWorkChoice: "none" as const,
                  launch: {
                    ...launch,
                    workspaceStrategy: { type: "worktree" as const, baseRef: "feature" },
                  },
                };
      const replies = yield* Queue.unbounded<string>();
      const published: string[] = [];
      const refusal = yield* Queue.unbounded<typeof fallback>();
      const vm = server(Effect.never, {
        ready: Effect.succeed(fallback),
        transferVm: (target) => {
          assert.equal(target.environmentId, ENVIRONMENT);
          assert.deepEqual(target.project, kind === "agent" ? undefined : project);
          if (target.files) assert.deepEqual(target.fallback, fallback);
          return Effect.succeed({
            address: "https://vm.example",
            ready:
              kind === "legacy" && !target.files ? Queue.take(refusal) : Effect.succeed(fallback),
            run: (command) => {
              if (command.includes("boat-project")) {
                published.push(command);
                return Effect.succeed(reply(""));
              }
              assert.include(command, '"fullHistory":true');
              return Queue.take(replies).pipe(Effect.map(reply));
            },
          });
        },
        signIn: Effect.succeed({
          sessionId: "delivery",
          sandboxId: "sandbox",
          address: "https://vm.example",
          token: Redacted.make("test"),
          branch: null,
          run: () => Effect.never,
        }),
      });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        using delivered = vi
          .spyOn(ThreadDelivery, "deliver")
          .mockImplementation((args) => args.beforeLaunch());
        yield* sends.send(request);
        const first = (yield* transferProgress("waiting"))!;
        const { threadId } = first;
        if (kind === "legacy") {
          const claim = { claim: true, source: { environmentId: source, projectId } };
          const early = yield* sends.readTransfer(threadId, claim);
          assert.equal(early?.includeUncommitted, true);
          assert.equal(early?.canUseGitHub, true);
          yield* Queue.offer(refusal, fallback);
          yield* Queue.offer(replies, "nothing\nbranch=feature\nstayed=1\nsecret=.env\nlimit=500");
          const next = yield* sends.changes.pipe(
            Stream.map(({ sends }) => sends[0]),
            Stream.filter((send) => !!send?.transfer && send.transfer.tryId !== early?.tryId),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          assert.equal(next?.transfer?.from, source);
          assert.deepEqual(next?.localWork?.leftBehind.ignoredPaths, [".env"]);
          assert.isNull(yield* sends.readTransfer(threadId, claim));
          assert.isNull(
            yield* sends.readTransfer(threadId, {
              ...claim,
              acceptsGitHubBranch: true,
              recoverTryId: early!.tryId,
            }),
          );
        }
        if (kind !== "agent") {
          const ticket = yield* sends.readTransfer(threadId, {
            claim: true,
            source: { environmentId: source, projectId },
            acceptsGitHubBranch: true,
          });
          assert.equal(ticket?.includeUncommitted, false);
          assert.equal(ticket?.githubBranchOnly, kind === "move" ? undefined : true);
          assert.equal(ticket?.baseRef, kind === "move" ? undefined : "feature");
          assert.equal(ticket?.repositoryUrl, project.repositoryUrl);
        }
        const branch = kind === "agent" ? "main" : "feature";
        const head = "a".repeat(40);
        yield* Queue.offer(
          replies,
          `complete\n${head}\n${head}\nnone\nbranch=${branch}\nstart=${head}\nhead=${head}\ndone`,
        );
        const sent = yield* awaitSend("sent");
        assert.equal(sent?.environmentId, ENVIRONMENT);
        if (kind === "legacy") assert.deepEqual(sent?.localWork?.leftBehind.ignoredPaths, [".env"]);
        yield* sends.send(request);
        assert.equal(delivered.mock.calls.length, 1);
        assert.lengthOf(published, 1);
        const delivery = delivered.mock.calls[0]![0];
        assert.isTrue(delivery.localWork.prepared);
        assert.equal(delivery.localWork.branch, branch);
        assert.deepEqual(delivery.conversation, kind === "move" ? conversation : undefined);
        assert.deepEqual(yield* sends.sourceOf(ENVIRONMENT, threadId), {
          environmentId: ENVIRONMENT,
          projectId,
          ...(kind !== "agent" && { project: { ...project, subdirectory: null } }),
        });
      }).pipe(Effect.provide(vm));
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect.each([true, false])(
  "pins the local checkout before a first VM failure, with local work %s",
  (includeWork) =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server } = yield* fakeVms;
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        yield* sends.send({
          ...input(),
          ...(includeWork && { localWork: { includeUncommitted: true } }),
        });
        yield* awaitSend("failed");
        const record = yield* decodeThreadSendRecord(
          yield* fs.readFileString((yield* folder) + "/send.json"),
        );
        assert.deepEqual(record.checkout, fallback);
        assert.isUndefined(record.payload?.fileFallback);
        assert.equal(record.payload?.localWork?.start?.hasBundle, includeWork ? true : undefined);
      }).pipe(Effect.provide(server(templateMissing)));
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("binds a saved local push to the original checkout on VM replacement", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    const replacement = EnvironmentId.make("replacement");
    const head = "a".repeat(40);
    const targets: string[] = [];
    const vm = server(templateMissing, {
      ready: Effect.succeed(fallback),
      transferVm: (target) => {
        if (target.environmentId === replacement) {
          assert.deepEqual(target.expectedCheckout, fallback);
          assert.isUndefined(target.fallback);
          targets.push(target.environmentId);
          return Effect.fail(
            new BoatThreadVmError({
              failure: { reason: "project-failed", message: "Restore the original remote." },
            }),
          );
        }
        return Effect.succeed({
          address: "https://vm.example",
          ready: Effect.succeed(fallback),
          run: (command) =>
            Effect.succeed(
              reply(
                command.includes("boat-project")
                  ? ""
                  : `complete\n${head}\n${head}\nnone\nbranch=main\nstart=${head}\nhead=${head}\ndone`,
              ),
            ),
        });
      },
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send({ ...input(), localWork: { includeUncommitted: true } });
      assert.equal((yield* awaitSend("failed"))?.transfer?.phase, "arrived");
      yield* sends.retry({ environmentId: ENVIRONMENT, newEnvironmentId: replacement });
      const refused = yield* awaitSend("failed");
      assert.deepEqual(targets, [replacement]);
      assert.equal(
        refused?.state.phase === "failed" && refused.state.failure.reason,
        "project-failed",
      );
      assert.deepEqual(refused?.localWork, LOCAL_WORK);
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect.each([false, true])(
  "recovers from a refused clone whose project folder is gone, move=%s",
  (moving) =>
    Effect.gen(function* () {
      yield* saveNotes;
      const { server } = yield* fakeVms;
      const { project, projectId, launch } = fromAnotherMachine;
      const third = {
        environmentId: EnvironmentId.make("third"),
        projectId: ProjectId.make("copy"),
      };
      const head = "a".repeat(40);
      let clones = 0;
      let bytes = 0;
      let hasArrived = false;
      const vm = server(Effect.never, {
        ready: Effect.sync(() => {
          clones++;
          return fallback;
        }),
        transferVm: ({ files }) => {
          if (!files) clones++;
          return Effect.succeed({
            address: "https://vm.example",
            ready: Effect.succeed(files ? undefined : fallback),
            run: (command) =>
              Effect.succeed(
                reply(
                  command.includes("echo retired")
                    ? "retired"
                    : hasArrived
                      ? `complete\n${head}\n${head}\nnone\nbranch=main\nstart=${head}\nhead=${head}\ndone`
                      : `limit=10240\nbytesReceived=${bytes}`,
                ),
              ),
          });
        },
        signIn: Effect.succeed({
          sessionId: "delivery",
          sandboxId: "sandbox",
          address: "https://vm.example",
          token: Redacted.make("test"),
          branch: null,
          run: () => Effect.never,
        }),
      });
      yield* Effect.gen(function* () {
        const sends = yield* BoatThreadSends.BoatThreadSends;
        using delivered = vi
          .spyOn(ThreadDelivery, "deliver")
          .mockImplementation((args) => args.beforeLaunch());
        yield* sends.send(
          moving
            ? {
                ...move,
                project,
                projectId,
                localWork: { transferFrom: source, includeUncommitted: false },
              }
            : { ...input(), launch, project, localWorkChoice: "all" },
        );
        const isReady = sends.changes.pipe(
          Stream.map(({ sends }) => sends[0]),
          Stream.filter((send) => send?.transfer?.ready === true),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        const { threadId } = (yield* transferProgress("waiting"))!;
        const loseFolder = Effect.gen(function* () {
          yield* isReady;
          const ticket = yield* sends.readTransfer(threadId, {
            claim: true,
            source: { environmentId: source, projectId },
            acceptsGitHubBranch: true,
          });
          yield* sends.failTransfer({
            threadId,
            claimId: ticket!.claimId!,
            problem: "missing-checkout",
          });
          const { state, environmentId } = (yield* awaitSend("failed"))!;
          assert.include(state.phase === "failed" && state.failure, {
            reason: "project-failed",
            githubAccess: true,
            folderGone: true,
          });
          return { threadId, environmentId };
        });
        yield* loseFolder;
        const onNewVm = {
          environmentId: ENVIRONMENT,
          newEnvironmentId: EnvironmentId.make("vm-2"),
        };
        yield* sends.retry(onNewVm);
        const moved = yield* loseFolder;
        assert.equal(moved.environmentId, onNewVm.newEnvironmentId);
        assert.equal(clones, 2);
        yield* sends.retry(moved);
        assert.deepEqual(yield* loseFolder, moved);
        if (moving) return;
        bytes = 120;
        yield* sends.retry(moved);
        yield* loseFolder;
        const fromThird = {
          ...moved,
          newEnvironmentId: EnvironmentId.make("vm-3"),
          filesFrom: {
            projectId: third.projectId,
            project: {
              source: "files" as const,
              title: project.title,
              environmentId: third.environmentId,
            },
          },
        };
        assert.equal(yield* reasonOf(sends.retry(fromThird)), "invalid-workspace");
        bytes = 0;
        yield* sends.retry(moved);
        yield* loseFolder;
        yield* sends.retry(fromThird);
        yield* isReady;
        const ticket = yield* sends.readTransfer(THREAD, { claim: true, source: third });
        assert.isDefined(ticket?.claimId);
        assert.isUndefined(ticket?.githubBranchOnly);
        assert.isTrue(ticket?.includeUncommitted);
        hasArrived = true;
        yield* TestClock.adjust("1 second");
        const sent = yield* awaitSend("sent");
        assert.include(sent, {
          environmentId: fromThird.newEnvironmentId,
          projectId: third.projectId,
          source: "files",
        });
        assert.lengthOf(delivered.mock.calls, 1);
      }).pipe(Effect.provide(vm));
    }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("retries a missing project machine and returns the original draft on cancellation", () =>
  Effect.gen(function* () {
    yield* saveNotes;
    const { server } = yield* fakeVms;
    const { project, projectId } = fromAnotherMachine;
    const cleared: string[] = [];
    const vm = server(Effect.never, {
      ready: Effect.succeed(fallback),
      transferVm: () =>
        Effect.succeed({
          address: "https://vm.example",
          ready: Effect.succeed(fallback),
          run: (command) =>
            Effect.succeed(reply(command.includes("echo retired") ? "retired" : "limit=10240")),
        }),
      clearTransfer: (_, id) => Effect.sync(() => void cleared.push(id)),
    });
    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* sends.send({ ...input(), project, localWorkChoice: "none" });
      yield* transferProgress("waiting");
      const claim = {
        claim: true,
        source: { environmentId: source, projectId },
        acceptsGitHubBranch: true,
      };
      assert.isNull(yield* sends.readTransfer(THREAD, { ...claim, acceptsGitHubBranch: false }));
      yield* sends.changes.pipe(
        Stream.filter(({ sends }) => sends[0]?.transfer?.ready === true),
        Stream.runHead,
      );
      yield* TestClock.adjust("20 seconds");
      const unavailable = (yield* awaitSend("failed"))!;
      assert.equal(unavailable.textStart, input().launch.initialMessage.text);
      assert.match(
        unavailable.state.phase === "failed" && unavailable.state.failure.reason === "refused"
          ? unavailable.state.failure.message
          : "",
        /connect to both machines/,
      );
      yield* sends.retry({ environmentId: ENVIRONMENT });
      const ticket = yield* sends.readTransfer(THREAD, claim);
      yield* TestClock.adjust("20 seconds");
      assert.equal((yield* transferProgress("waiting"))?.transfer?.tryId, ticket?.tryId);
      yield* sends.failTransfer({
        threadId: THREAD,
        claimId: ticket!.claimId!,
        problem: "disconnected",
      });
      const failure = (yield* awaitSend("failed"))!.state;
      assert.include(failure.phase === "failed" && failure.failure, {
        transferProblem: "disconnected",
      });
      yield* sends.retry({ environmentId: ENVIRONMENT });
      const retry = yield* sends.readTransfer(THREAD, claim);
      assert.notEqual(ticket?.tryId, retry?.tryId);
      assert.isTrue(retry?.githubBranchOnly);
      const draft = yield* sends.discard({
        environmentId: ENVIRONMENT,
        acceptsThreadProjects: true,
      });
      assert.equal(draft.launch.initialMessage.text, input().launch.initialMessage.text);
      assert.deepEqual(draft.project, project);
      assert.equal(draft.localWorkChoice, "none");
      assert.isUndefined(draft.localWork);
      assert.includeMembers(cleared, [ticket!.tryId, retry!.tryId]);
    }).pipe(Effect.provide(vm));
  }).pipe(Effect.provide(layerServerDisk)),
);
