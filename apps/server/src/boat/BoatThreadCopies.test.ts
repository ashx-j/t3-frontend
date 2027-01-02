// oxlint-disable-next-line effecttsgo/node-builtin-import -- What a VM writes in its manifest.
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthAccessWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BOAT_LISTED_COPIES, type BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import { PeerLinkError, PeerLinkThreadReadError } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadCopyRelay from "./BoatThreadCopyRelay.ts";
import * as BoatThreadDeletes from "./BoatThreadDeletes.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVmLinks from "./BoatThreadVmLinks.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import {
  decodeSnapshotLine,
  encodeSnapshotLine,
  encodeThreadCopyManifest,
  type ThreadCopyManifest,
  MAX_LINE_BYTES,
  THREAD_COPY_FOLDER_ON_VM,
} from "./ThreadCopyFormat.ts";
import { freshnessOf, decodeThreadCopyRecord, encodeThreadCopyRecord } from "./ThreadCopyRecord.ts";
import { BUNDLE_REF, UNBORN_BUNDLE_REF } from "./ThreadVmLocalWork.ts";

const WRITTEN_AT = "2026-12-01T10:00:00.000Z";
const REQUESTED_AT = "2026-12-01T10:00:10.000Z";
const SNAPSHOT_AT = "2026-12-01T10:00:20.000Z";
const STOPPED_AT = "2026-12-01T10:00:30.000Z";
const NEXT_DAY = {
  writtenAt: "2026-12-02T10:00:00.000Z",
  requestedAt: "2026-12-02T10:00:10.000Z",
  snapshotAt: "2026-12-02T10:00:20.000Z",
  stoppedAt: "2026-12-02T10:00:30.000Z",
};
const THIRD_DAY = {
  writtenAt: "2026-12-03T10:00:00.000Z",
  requestedAt: "2026-12-03T10:00:10.000Z",
  snapshotAt: "2026-12-03T10:00:20.000Z",
  stoppedAt: "2026-12-03T10:00:30.000Z",
};
const THREAD = ThreadId.make("thread-1");
const ENVIRONMENT = EnvironmentId.make("vm-1");
const HOME = EnvironmentId.make("home");
const INPUT = { environmentId: ENVIRONMENT, threadId: THREAD };
const isCurrent = ({ freshness }: BoatThreadCopy) => freshness === "current";

const stoppedVm = (environmentId: string, stoppedAt = STOPPED_AT): BoatApi.BoatSandbox => ({
  id: `box-${environmentId}`,
  name: null,
  state: "archived",
  labels: {},
  url: null,
  subdomain: environmentId,
  archiveAfter: null,
  stoppedAt,
  snapshotCompletedAt: stoppedAt,
  dataExpiredAt: null,
  error: null,
  stop: { id: `stop-${stoppedAt}`, status: "completed" },
  access: "owner",
  environment: "base",
  variables: null,
});

/** The first line of a conversation, whose thread has this title. */
const snapshotLine = (title: string, threadId = THREAD, historyCursor: string | null = null) =>
  encodeSnapshotLine({
    kind: "snapshot",
    snapshotSequence: 1,
    historyCursor,
    projection: idleThreadProjection({
      ...liveThreadShell(threadId, { activeRunId: null }),
      title,
    }),
  });

const SAVED_WORK = {
  state: "saved",
  branch: "fix",
  commits: 1,
  uncommittedFiles: 0,
  changedFiles: 1,
  additions: 1,
  deletions: 0,
  leftOut: [],
  problem: null,
  fingerprint: null,
} as const;
const NO_WORK = {
  ...SAVED_WORK,
  state: "none",
  commits: 0,
  changedFiles: 0,
  additions: 0,
} as const;
const OID = "a".repeat(40);
const bundleOf = Effect.fnUntraced(function* (message: string, thin = true) {
  const git = yield* CheckoutWork.make;
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  yield* git.read(dir, ["init", "--quiet", "--template="]);
  const commit = (text: string) =>
    git.read(dir, ["commit", "--quiet", "-m", text], { env: CheckoutWork.T3_IDENTITY });
  const base = Array.from({ length: 5000 }, (_, i) => String(i)).join("\n");
  yield* fs.writeFileString(dir + "/file", base);
  yield* git.read(dir, ["add", "file"]);
  yield* commit("base");
  yield* fs.writeFileString(dir + "/file", thin ? base + message : message);
  yield* git.read(dir, ["add", "file"]);
  yield* commit(message);
  yield* git.read(dir, ["update-ref", BUNDLE_REF, "HEAD"]);
  yield* git.read(dir, ["bundle", "create", "work.bundle", BUNDLE_REF, "^HEAD~"]);
  return Buffer.from(yield* fs.readFile(dir + "/work.bundle"));
}, Effect.scoped);

const wakesOrChanges = Effect.die("Nothing here may wake or change a VM.");

/** Boat with stopped VMs, and a server that can restart over its files. */
const makeWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-copies-" });
  const onBoat = yield* SubscriptionRef.make<BoatThreadVms.ThreadVmsOnBoat | null>(null);
  const files = new Map<string, Uint8Array>();
  const times = new Map<string, typeof NEXT_DAY>();
  const reads = new Array<string>();
  const world = {
    /** The calls for a snapshot, by what they asked for. */
    reads,
    /** Where this server's links lead, by environment. */
    links: new Map<string, string>(),
    /** Changes the answer to a file's read. */
    answer: (bytes: Uint8Array, _name: string): Stream.Stream<Uint8Array, BoatApi.BoatApiError> =>
      Stream.make(bytes),
    isRefused: false,
    hasTemplate: true,
    unavailable: null as string | null,
    owner: "owner",
    hidesStops: false,
    scratch: false,
    changeManifest: (text: string) => text,
    /** The file with the thread's work, which the next stops leave next to the conversation. */
    work: null as string | Uint8Array | null,
    partial: false,
    /** What the next stops say of the work when there is no such file. */
    noWork: NO_WORK as ThreadCopyManifest["work"],
    unlinked: yield* Deferred.make<EnvironmentId>(),
    /** The VMs that nothing may wake any more. */
    forgotten: new Array<string>(),
  };
  /** The VM of an environment wrote a copy with these lines and stopped. */
  const stop = Effect.fnUntraced(function* (
    environmentId: string,
    text: string,
    at: typeof NEXT_DAY = {
      writtenAt: WRITTEN_AT,
      requestedAt: REQUESTED_AT,
      snapshotAt: SNAPSHOT_AT,
      stoppedAt: STOPPED_AT,
    },
    lines: Effect.Effect<string, Schema.SchemaError> = snapshotLine(text),
    threadId = THREAD,
  ) {
    const conversation = new TextEncoder().encode(`${yield* lines}\n`);
    const writtenAt = DateTime.makeUnsafe(at.writtenAt);
    const work = typeof world.work === "string" ? new TextEncoder().encode(world.work) : world.work;
    const savedWork = work === null ? world.noWork : SAVED_WORK;
    const manifest = yield* encodeThreadCopyManifest({
      format: 1,
      writtenAt,
      isLast: true,
      failure: null,
      t3Version: "1.0.0",
      environmentId: EnvironmentId.make(environmentId),
      project: { id: ProjectId.make("project-1"), title: "App" },
      repository: world.scratch ? "" : "someone/app",
      ...(world.scratch && { source: "empty" as const }),
      thread: {
        id: threadId,
        title: text,
        outcome: "completed",
        needsAnswer: false,
        endedAt: writtenAt,
        createdAt: writtenAt,
        modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "haiku" },
        archivedAt: null,
        settledAt: writtenAt,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: writtenAt,
        pinnedAt: null,
        group: null,
        sequence: 1,
      },
      files: [
        {
          kind: "conversation",
          name: "conversation.ndjson",
          bytes: conversation.length,
          sha256: NodeCrypto.hash("sha256", conversation, "hex"),
        },
        ...(work === null
          ? []
          : [
              {
                kind: "work",
                name: "work.bundle",
                bytes: work.length,
                sha256: NodeCrypto.hash("sha256", work, "hex"),
              },
            ]),
      ],
      missing: world.partial ? ["earlier-turns"] : [],
      work: world.partial
        ? { ...savedWork, leftOut: [{ reason: "too-large", paths: ["large"], count: 1 }] }
        : savedWork,
    });
    const folder = `snapshot-of-box-${environmentId}-${at.stoppedAt}/${THREAD_COPY_FOLDER_ON_VM}`;
    files.set(`${folder}/manifest.json`, new TextEncoder().encode(world.changeManifest(manifest)));
    files.set(`${folder}/conversation.ndjson`, conversation);
    if (work !== null) files.set(`${folder}/work.bundle`, work);
    times.set(at.stoppedAt, at);
    yield* SubscriptionRef.update(onBoat, (known) => {
      const sandboxes = new Map(known?.sandboxes);
      sandboxes.set(environmentId, stoppedVm(environmentId, at.stoppedAt));
      return { at: 0, environmentIds: new Set(sandboxes.keys()), sandboxes };
    });
  });
  const find = (sandboxId: string) =>
    Effect.map(SubscriptionRef.get(onBoat), (known) =>
      [...known!.sandboxes.values()].find(({ id }) => id === sandboxId)!,
    );

  const refused = Effect.fail(
    new BoatApi.BoatKeyNotAllowedError({
      operation: "latestSnapshot",
      code: "api_key_action_forbidden",
      actions: ["snapshot.read"],
    }),
  );
  const boat = BoatApi.BoatApi.of({
    limits: () => wakesOrChanges,
    createSandbox: () => wakesOrChanges,
    stopSandbox: () => wakesOrChanges,
    deleteSandbox: () => wakesOrChanges,
    listSandboxes: () =>
      Effect.map(SubscriptionRef.get(onBoat), (known) => [
        {
          ...stoppedVm("template"),
          id: world.owner,
          labels: { "t3.role": "template" },
          variables: ["T3_BOAT_TEMPLATE"],
        },
        ...(known?.sandboxes.values() ?? []),
      ]),
    forkSandbox: () => wakesOrChanges,
    hostPort: () => wakesOrChanges,
    updateSandbox: () => wakesOrChanges,
    resumeSandbox: () => wakesOrChanges,
    runCommand: () => wakesOrChanges,
    getSandbox: find,
    getStop: ({ sandboxId, stopId }) =>
      world.hidesStops
        ? Effect.fail(
            new BoatApi.BoatUnavailableError({
              operation: "getStop",
              status: 500,
              code: null,
              retryAfterSeconds: null,
            }),
          )
        : Effect.map(find(sandboxId), ({ stoppedAt }) => ({
            id: stopId,
            status: "completed",
            requestedAt: times.get(stoppedAt!)!.requestedAt,
          })),
    latestSnapshot: (sandboxId) =>
      Effect.suspend(() => {
        if (sandboxId === world.owner)
          return world.isRefused
            ? refused
            : Effect.succeed(world.hasTemplate ? { id: "template", createdAt: SNAPSHOT_AT } : null);
        world.reads.push(`latest ${sandboxId}`);
        if (world.isRefused) return refused;
        return Effect.map(find(sandboxId), ({ stoppedAt }) => ({
          id: `snapshot-of-${sandboxId}-${stoppedAt}`,
          createdAt: times.get(stoppedAt!)!.snapshotAt,
        }));
      }),
    readSnapshotFile: ({ snapshotId, path }) =>
      Stream.suspend(() => {
        const name = path.split("/").at(-1)!;
        world.reads.push(name);
        const bytes = files.get(`${snapshotId}/${path}`)!;
        return name === "manifest.json" ? Stream.make(bytes) : world.answer(bytes, name);
      }),
  });
  const notHere = Effect.die("The copies only read a link.");
  const linkTo = (environmentId: EnvironmentId, url: string) => ({
    environmentId,
    label: "Desktop",
    urls: [url],
    access: "read-only" as const,
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(0),
    lastReachedAt: null,
    lastError: null,
  });
  const links = PeerLinks.PeerLinks.of({
    disabled: undefined,
    link: () => notHere,
    linkUnlessLinked: () => notHere,
    list: notHere,
    names: notHere,
    unlink: (environmentId) =>
      Deferred.succeed(world.unlinked, environmentId).pipe(
        Effect.as({ removed: true, endedThere: false }),
      ),
    resolve: () => notHere,
    recordOutcome: () => notHere,
    recordExpiry: () => notHere,
    stored: Effect.sync(() =>
      [...world.links].map(([id, url]) => linkTo(EnvironmentId.make(id), url)),
    ),
    get: (environmentId) =>
      Effect.sync(() =>
        Option.map(Option.fromUndefinedOr(world.links.get(environmentId)), (url) =>
          linkTo(environmentId, url),
        ),
      ),
  });
  const vms = BoatThreadVms.BoatThreadVms.of({
    noteActivity: Effect.void,
    changes: Stream.never,
    onBoat: SubscriptionRef.changes(onBoat),
    read: Effect.succeed([]),
    exists: () => wakesOrChanges,
    wake: () => wakesOrChanges,
    start: () => wakesOrChanges,
    pair: () => wakesOrChanges,
    ready: () => wakesOrChanges,
    transferVm: () => wakesOrChanges,
    clearTransfer: () => wakesOrChanges,
    signIn: () => wakesOrChanges,
    remove: () => wakesOrChanges,
    forget: (environmentId, options) =>
      SubscriptionRef.update(onBoat, (known) => {
        world.forgotten.push(`${environmentId}, ${options?.isVmDeleted ? "deleted" : "kept"}`);
        if (!known) return null;
        const sandboxes = new Map(known.sandboxes);
        sandboxes.delete(environmentId);
        return { ...known, environmentIds: new Set(sandboxes.keys()), sandboxes };
      }),
  });
  const layerServer = BoatThreadCopies.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FileSystem.FileSystem,
        FileSystem.FileSystem.of({
          ...fs,
          stat: (file) =>
            file === world.unavailable
              ? Effect.fail(
                  PlatformError.systemError({ _tag: "Busy", module: "FileSystem", method: "stat" }),
                )
              : fs.stat(file),
        }),
      ),
    ),
    Layer.provide(Layer.succeed(BoatApi.BoatApi, boat)),
    Layer.provide(Layer.succeed(BoatThreadVms.BoatThreadVms, vms)),
    Layer.provide(Layer.succeed(PeerLinks.PeerLinks, links)),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(HOME),
        getDescriptor: notHere,
      }),
    ),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer)),
  );
  const wake = (environmentId: string) =>
    SubscriptionRef.update(onBoat, (known) => {
      const sandboxes = new Map(known!.sandboxes);
      const sandbox = sandboxes.get(environmentId)!;
      sandboxes.set(environmentId, { ...sandbox, state: "idle", stoppedAt: null });
      return { ...known!, sandboxes };
    });
  /** The only folder of a copy on this server's disk. */
  const readFolder = Effect.gen(function* () {
    const root = path.join((yield* ServerConfig.ServerConfig).stateDir, "boat-thread-copies");
    const [name] = yield* fs.readDirectory(root);
    return path.join(root, name!);
  });
  /** The service that the app calls, on a server that sent the first thread. */
  const layerDeletes = BoatThreadDeletes.layer.pipe(
    Layer.provide(Layer.succeed(BoatThreadVms.BoatThreadVms, vms)),
    Layer.provide(Layer.succeed(PeerLinks.PeerLinks, links)),
    Layer.provide(
      Layer.succeed(BoatThreadSends.BoatThreadSends, {
        changes: Stream.never,
        send: () => wakesOrChanges,
        readTransfer: () => wakesOrChanges,
        failTransfer: () => wakesOrChanges,
        retry: () => wakesOrChanges,
        discard: () => wakesOrChanges,
        confirmMove: () => wakesOrChanges,
        discardMove: () => wakesOrChanges,
        deliver: () => wakesOrChanges,
        detailsOf: () => wakesOrChanges,
        sourceOf: () => wakesOrChanges,
        threadOf: () => Effect.succeed(THREAD),
        end: (_input, removeVm) => removeVm,
      }),
    ),
    Layer.provideMerge(layerServer),
  );
  return { world, onBoat, stop, wake, links, vms, layerServer, layerDeletes, readFolder };
});

const awaitCopy = (matches: (copy: BoatThreadCopy) => boolean) =>
  BoatThreadCopies.BoatThreadCopies.use(({ changes }) =>
    changes.pipe(
      Stream.map(({ copies }) => copies.find(matches)),
      Stream.filter((copy) => copy !== undefined),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    ),
  );
/** The title in the conversation itself. */
const readText = Effect.gen(function* () {
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString((yield* copies.get(INPUT)).conversationPath);
  const item = yield* decodeSnapshotLine(text.split("\n")[0]);
  return item.kind === "snapshot" ? item.projection.thread.title : null;
});

it("counts a stop as one that lost something when Boat says so or its snapshot is old", () => {
  const stop = { id: "stop-1", status: "completed" };
  const lossyStopOf = (snapshotCompletedAt: string | null, forced = false) =>
    BoatThreadVms.lossyStopOf({
      stop: { ...stop, forced },
      stoppedAt: "2026-12-01T10:01:00.000Z",
      snapshotCompletedAt,
    });
  assert.deepStrictEqual(
    {
      normal: lossyStopOf("2026-12-01T10:00:59.940Z"),
      forced: lossyStopOf("2026-12-01T10:00:59.940Z", true),
      olderDisk: lossyStopOf("2026-12-01T09:59:59.000Z"),
      noTime: lossyStopOf(null),
    },
    { normal: null, forced: "stop-1", olderDisk: "2026-12-01T10:01:00.000Z", noTime: null },
  );
});

it("calls a copy current only when nothing says that the VM ran on", () => {
  const completed = { id: "stop-1", status: "completed", requestedAt: REQUESTED_AT };
  const manifest = { isLast: true, writtenAt: DateTime.makeUnsafe(WRITTEN_AT) };
  const proven = {
    manifest,
    snapshot: { id: "snapshot-1", createdAt: SNAPSHOT_AT },
    stoppedAt: STOPPED_AT,
    stop: completed,
  };
  assert.deepStrictEqual(
    {
      proven: freshnessOf(proven),
      vmWentOn: freshnessOf({ ...proven, manifest: { ...manifest, isLast: false } }),
      stoppedHoursLater: freshnessOf({ ...proven, stoppedAt: "2026-12-01T12:00:00.000Z" }),
      writtenAfterTheStop: freshnessOf({
        ...proven,
        manifest: { ...manifest, writtenAt: DateTime.makeUnsafe("2026-12-01T10:00:31.000Z") },
      }),
      diskNotSaved: freshnessOf({ ...proven, stop: { ...completed, forced: true } }),
      stoppedAfterWake: freshnessOf({ ...proven, stop: { ...completed, status: "superseded" } }),
      diskFromBeforeTheStop: freshnessOf({
        ...proven,
        snapshot: { id: "snapshot-1", createdAt: "2026-12-01T10:00:09.000Z" },
      }),
      stopNotShown: freshnessOf({ ...proven, stop: null }),
      stopWithoutTime: freshnessOf({ ...proven, stop: { ...completed, requestedAt: null } }),
    },
    {
      proven: "current",
      vmWentOn: "older",
      stoppedHoursLater: "older",
      writtenAfterTheStop: "unknown",
      diskNotSaved: "unknown",
      stoppedAfterWake: "unknown",
      diskFromBeforeTheStop: "unknown",
      stopNotShown: "unknown",
      stopWithoutTime: "unknown",
    },
  );
});

it.layer(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer))("BoatThreadCopies", (it) => {
  it.effect("keeps the copy it has when a newer one arrives cut", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "first");
        yield* awaitCopy(isCurrent);
        world.answer = (bytes) => Stream.make(bytes.slice(0, 3));
        yield* stop("vm-1", "second", NEXT_DAY);
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        yield* awaitCopy(({ unknownBecause }) => unknownBecause === "look-failed");
        assert.strictEqual(yield* readText, "first");

        // A client that opens the thread does not make this server ask Boat again at once.
        world.answer = (bytes) => Stream.make(bytes);
        const asked = world.reads.length;
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        yield* TestClock.adjust("4 minutes");
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        assert.strictEqual(world.reads.length, asked);
        yield* TestClock.adjust("1 minute");
        yield* copies.follow(INPUT).pipe(Stream.take(2), Stream.runDrain);
        assert.strictEqual(yield* readText, "second");
        assert.isTrue((yield* copies.read).copies.every(isCurrent));
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect.each([
    ["of another thread", snapshotLine("second", ThreadId.make("thread-2"))],
    ["without its earlier turns", snapshotLine("second", THREAD, "cursor-1")],
    [
      "with a table of ids, which could make it much larger for a client",
      snapshotLine("second").pipe(Effect.map((line) => `{"ids":["long"],${line.slice(1)}`)),
    ],
    ["with a line that is too long", Effect.succeed(`[${"[],".repeat(MAX_LINE_BYTES / 3)}[]]`)],
  ] as const)("keeps the copy it has when the newer one is %s", ([, lines]) =>
    Effect.gen(function* () {
      const { layerServer, stop } = yield* makeWorld;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "first");
        yield* awaitCopy(isCurrent);
        yield* stop("vm-1", "second", NEXT_DAY, lines);
        yield* awaitCopy(({ unknownBecause }) => unknownBecause === "not-readable");
        assert.strictEqual(yield* readText, "first");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect(
    "uses an older disk only to repair matching conversation bytes and keeps newer metadata and work",
    () =>
      Effect.gen(function* () {
        const { layerServer, stop, world } = yield* makeWorld;
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const fs = yield* FileSystem.FileSystem;
          const newer = yield* bundleOf("newer");
          world.work = newer;
          const lines = Effect.succeed(yield* snapshotLine("same"));
          yield* stop("vm-1", "same", NEXT_DAY, lines);
          const latest = yield* awaitCopy(({ work }) => work.state === "saved");
          yield* fs.writeFileString((yield* copies.get(INPUT)).conversationPath, "cut");
          yield* Effect.flip(copies.get(INPUT));
          world.work = yield* bundleOf("older");
          yield* stop("vm-1", "different");
          yield* Effect.flip(copies.follow(INPUT).pipe(Stream.runHead));
          const [held] = (yield* copies.read).copies;
          assert.equal(held?.copyId, latest.copyId);
          assert.equal(held?.savedAt, latest.savedAt);
          assert.equal(held?.workHash, latest.workHash);
          assert.equal(held?.isReadable, false);
          yield* stop(
            "vm-1",
            "old title",
            {
              ...THIRD_DAY,
              writtenAt: WRITTEN_AT,
              snapshotAt: SNAPSHOT_AT,
            },
            lines,
          );
          const repaired = yield* awaitCopy(
            ({ isReadable, unknownBecause }) => !!isReadable && unknownBecause === "not-proven",
          );
          assert.equal(repaired.savedAt, latest.savedAt);
          assert.equal(repaired.title, latest.title);
          assert.equal(yield* readText, "same");
          const work = yield* copies.takeWork(INPUT);
          assert.deepStrictEqual(Buffer.from(yield* fs.readFile(work.bundlePath)), newer);
        }).pipe(Effect.scoped, Effect.provide(layerServer));
      }),
  );

  it.effect("keeps work while the VM says that it left some out, until GitHub has it", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const fs = yield* FileSystem.FileSystem;
        const first = yield* bundleOf("first");
        world.work = first;
        yield* stop("vm-1", "first");
        yield* awaitCopy(({ work }) => work.state === "saved");
        world.work = null;
        const leftOut = (reason: "conflict" | "ignored") => [{ reason, count: 1, paths: ["a"] }];
        world.noWork = { ...NO_WORK, leftOut: leftOut("conflict") };
        yield* stop("vm-1", "second", NEXT_DAY);
        yield* awaitCopy(({ title }) => title === "second");
        const { bundlePath } = yield* copies.takeWork(INPUT);
        assert.deepStrictEqual(Buffer.from(yield* fs.readFile(bundlePath)), first);

        world.noWork = { ...NO_WORK, leftOut: leftOut("ignored") };
        yield* stop("vm-1", "third", THIRD_DAY);
        yield* awaitCopy(({ title }) => title === "third");
        const none = yield* Effect.flip(copies.takeWork(INPUT));
        assert.deepStrictEqual(none.failure, { reason: "no-work" });
      }).pipe(Effect.scoped, Effect.provide(layerServer));
    }),
  );

  it.effect(
    "brings lost work again, and keeps it when newer work arrives cut or is no such file",
    () =>
      Effect.gen(function* () {
        const { layerServer, readFolder, stop, world } = yield* makeWorld;
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const fs = yield* FileSystem.FileSystem;
          const take = Effect.gen(function* () {
            const { bundlePath } = yield* copies.takeWork(INPUT);
            return Buffer.from(yield* fs.readFile(bundlePath));
          }).pipe(Effect.scoped);
          const first = yield* bundleOf("first");
          world.work = first;
          yield* stop("vm-1", "first");
          yield* awaitCopy(({ work }) => work.state === "saved");
          assert.deepStrictEqual(yield* take, first);

          const folder = yield* readFolder;
          const lost = (yield* fs.readDirectory(folder)).filter((name) => name.startsWith("work-"));
          assert.lengthOf(lost, 1);
          yield* Effect.forEach(lost, (name) => fs.remove(`${folder}/${name}`));
          assert.deepStrictEqual(yield* take, first);

          world.work = Buffer.from(first);
          world.work[world.work.length - 1] = world.work.at(-1)! ^ 1;
          yield* stop("vm-1", "second", NEXT_DAY);
          yield* awaitCopy(({ work }) => work.state === "unreadable");
          assert.deepStrictEqual(yield* take, first);

          const last = yield* bundleOf("third", false);
          world.work = last;
          world.answer = (bytes, name) =>
            Stream.make(name === "work.bundle" ? bytes.slice(0, -1) : bytes);
          yield* stop("vm-1", "third", THIRD_DAY);
          const third = yield* awaitCopy((copy) => copy.title === "third" && isCurrent(copy));
          assert.strictEqual(third.work.state, "coming");
          assert.deepStrictEqual(yield* take, first);
          world.answer = (bytes) => Stream.make(bytes);
          yield* TestClock.adjust("5 minutes");
          assert.deepStrictEqual(yield* take, last);
        }).pipe(Effect.provide(layerServer));
      }),
  );

  it.effect("remembers a stop that lost something after the next one, also after a restart", () =>
    Effect.gen(function* () {
      const { layerServer, onBoat, stop } = yield* makeWorld;
      const awaitForcedStop = BoatThreadCopies.BoatThreadCopies.use(({ forcedStops }) =>
        forcedStops.pipe(
          Stream.filter((stops) => stops.length > 0),
          Stream.runHead,
          Effect.map(Option.getOrNull),
        ),
      );
      const forcedStop = [{ environmentId: ENVIRONMENT, stopId: "forced" }];
      yield* Effect.gen(function* () {
        yield* SubscriptionRef.set(onBoat, {
          at: 0,
          environmentIds: new Set(["vm-1"]),
          sandboxes: new Map([
            [
              "vm-1",
              {
                ...stoppedVm("vm-1"),
                state: "idle",
                stop: { id: "forced", status: "superseded", forced: true },
              },
            ],
          ]),
        });
        assert.deepStrictEqual(yield* awaitForcedStop, forcedStop);
        yield* stop("vm-1", "second", NEXT_DAY);
        yield* awaitCopy(({ title }) => title === "second");
      }).pipe(Effect.provide(layerServer));
      assert.deepStrictEqual(yield* awaitForcedStop.pipe(Effect.provide(layerServer)), forcedStop);
    }),
  );

  it.effect("takes a copy whose model or times it cannot read, without those", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        world.changeManifest = (text) =>
          text
            .replace('"model":"haiku"', '"model":7')
            .replace('"settledAt":"', '"settledAt":"not ');
        yield* stop("vm-1", "text");
        const copy = yield* awaitCopy(isCurrent);
        assert.strictEqual(copy.archivedAt, null);
        assert.isUndefined(copy.modelSelection);
        assert.isUndefined(copy.settledAt);

        world.changeManifest = (text) => text;
        yield* stop("vm-1", "second", NEXT_DAY);
        const next = yield* awaitCopy(({ title }) => title === "second");
        assert.strictEqual(next.modelSelection?.model, "haiku");
        assert.strictEqual(next.settledAt, NEXT_DAY.writtenAt);
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("takes a newer copy after one from a clock that was ahead", () =>
    Effect.gen(function* () {
      const { layerServer, stop } = yield* makeWorld;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "first", {
          writtenAt: "2027-12-01T10:00:00.000Z",
          requestedAt: REQUESTED_AT,
          snapshotAt: SNAPSHOT_AT,
          stoppedAt: STOPPED_AT,
        });
        yield* awaitCopy(({ savedAt }) => savedAt === SNAPSHOT_AT);
        yield* stop("vm-1", "second", NEXT_DAY);
        yield* awaitCopy(isCurrent);
        assert.strictEqual(yield* readText, "second");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("never answers for a machine whose id a VM claims", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        world.links.set("desktop", "https://desktop.example");
        world.links.set("vm-1", "https://vm-1-3773.on.boat.dev");
        for (const name of ["desktop", "home", "vm-1"]) yield* stop(name, name);
        yield* awaitCopy(isCurrent);
        const { copies: listed, copyCount } = yield* copies.read;
        assert.deepStrictEqual(
          listed.map(({ environmentId }) => environmentId),
          [ENVIRONMENT],
        );
        assert.strictEqual(copyCount, 1);
        assert.isFalse(yield* copies.answersFor(EnvironmentId.make("desktop")));
        assert.isFalse(yield* copies.answersFor(HOME));
        assert.isTrue(yield* copies.answersFor(ENVIRONMENT));
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("reads from the copy until the link answers, and never for another machine", () =>
    Effect.gen(function* () {
      const { layerServer, readFolder, stop, wake, world } = yield* makeWorld;
      const vm = { answers: false };
      const asked = yield* Queue.unbounded<void>();
      const unreachable = new PeerLinkThreadReadError({
        reason: "unreachable",
        label: "VM",
        message: "VM did not answer.",
      });
      const live = { kind: "synchronized" } as const;
      const notAsked = () => Effect.die("Only the stream is read.");
      const layerLinks = Layer.succeed(PeerThreadRelay.PeerThreadRelay, {
        subscribe: () =>
          Stream.fromEffect(Queue.offer(asked, undefined)).pipe(
            Stream.flatMap(() => (vm.answers ? Stream.make(live) : Stream.empty)),
            Stream.concat(Stream.fail(unreachable)),
          ),
        historyPage: notAsked,
        item: notAsked,
      });
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const relay = yield* PeerThreadRelay.PeerThreadRelay;
        const open = Effect.gen(function* () {
          const items = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const reading = yield* relay.subscribe(INPUT).pipe(
            Stream.runForEach((item) => Queue.offer(items, item)),
            Effect.flip,
            Effect.forkChild,
          );
          return { items, reading };
        });
        yield* stop("vm-1", "text");
        yield* awaitCopy(isCurrent);
        const { copies } = yield* (yield* BoatThreadCopies.BoatThreadCopies).read;

        const woken = yield* open;
        const item = yield* Queue.take(woken.items);
        assert.strictEqual(item.kind === "snapshot" ? item.copyId : null, copies[0]?.copyId);
        // A sleeping VM cannot answer, so nobody waited for its link.
        assert.strictEqual(yield* Queue.size(asked), 0);
        yield* wake("vm-1");
        // Not paired yet.
        yield* Queue.take(asked);
        vm.answers = true;
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(yield* Queue.take(woken.items), live);
        yield* Fiber.join(woken.reading);

        vm.answers = false;
        yield* stop("vm-1", "second", NEXT_DAY);
        const { copyId } = yield* awaitCopy((copy) => copy.title === "second" && isCurrent(copy));
        yield* fs.remove(`${yield* readFolder}/copy-${copyId}`, { recursive: true });
        const damaged = yield* open;
        assert.strictEqual((yield* Fiber.join(damaged.reading)).reason, "unreachable");
        const again = yield* open;
        assert.strictEqual((yield* Queue.take(again.items)).kind, "snapshot");

        world.links.set("vm-1", "https://desktop.example");
        yield* stop("vm-1", "third", THIRD_DAY);
        assert.strictEqual((yield* Fiber.join(again.reading)).reason, "unreachable");
        assert.strictEqual(yield* Queue.size(again.items), 0);
      }).pipe(
        Effect.provide(
          BoatThreadCopyRelay.layer.pipe(
            Layer.provide(layerLinks),
            Layer.provideMerge(layerServer),
          ),
        ),
      );
    }),
  );

  it.effect(
    "names a VM as a link would, and gives its code only to a client that has the same",
    () =>
      Effect.gen(function* () {
        const { layerServer, links, stop, vms, world } = yield* makeWorld;
        const laptop = { environmentId: EnvironmentId.make("laptop"), label: "Laptop" };
        const throughLink = () =>
          Effect.fail(new PeerLinkError({ reason: "unknown_link", message: "Asked the link." }));
        const layer = BoatThreadVmLinks.layer.pipe(
          Layer.provide(
            Layer.succeed(PeerLinks.PeerLinks, { ...links, names: Effect.succeed([laptop]) }),
          ),
          Layer.provide(
            Layer.succeed(PeerClientPairing.PeerClientPairing, {
              request: throughLink,
              requestForLink: throughLink,
            }),
          ),
          Layer.provide(
            Layer.succeed(BoatThreadVms.BoatThreadVms, {
              ...vms,
              changes: Stream.make([]),
              pair: () => Effect.succeed({ pairingUrl: "https://vm.example/pair#token=CODE" }),
            }),
          ),
          Layer.provideMerge(layerServer),
        );
        yield* Effect.gen(function* () {
          // The link to it has expired, so `names` lacks it.
          world.links.set("desktop", "https://desktop.example");
          for (const name of ["desktop", "home", "vm-1"]) yield* stop(name, name);
          yield* awaitCopy(isCurrent);
          assert.deepStrictEqual(yield* (yield* PeerLinks.PeerLinks).names, [
            laptop,
            { environmentId: ENVIRONMENT, label: "Cloud", threadMachine: true },
          ]);
          const pairing = yield* PeerClientPairing.PeerClientPairing;
          const ask = (
            environmentId: EnvironmentId,
            scopes: typeof AuthStandardClientScopes | readonly [],
          ) =>
            pairing.request(
              { environmentId },
              { sessionId: AuthSessionId.make("phone"), scopes: [AuthAccessWriteScope, ...scopes] },
            );
          const given = yield* ask(ENVIRONMENT, AuthStandardClientScopes);
          assert.strictEqual(given.type === "credential" ? given.credential : null, "CODE");
          assert.deepStrictEqual(given.urls, ["https://vm.example"]);
          assert.strictEqual((yield* ask(ENVIRONMENT, [])).type, "unsupported");
          const other = yield* Effect.flip(ask(laptop.environmentId, AuthStandardClientScopes));
          assert.strictEqual(other.reason, "unknown_link");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("does not call a copy current after its VM woke, also when the disk is full", () =>
    Effect.gen(function* () {
      const { layerServer, readFolder, stop, wake } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* stop("vm-1", "text");
        yield* awaitCopy(isCurrent);
        // Nothing can take the place of a folder with something in it.
        const record = `${yield* readFolder}/record.json`;
        yield* fs.remove(record);
        yield* fs.makeDirectory(`${record}/blocked`, { recursive: true });
        yield* wake("vm-1");
        yield* awaitCopy(({ unknownBecause }) => unknownBecause === "vm-on");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("knows whose copy a newer version wrote, and keeps nothing of it after a delete", () =>
    Effect.gen(function* () {
      const { layerServer, readFolder, stop } = yield* makeWorld;
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "text");
        yield* awaitCopy(isCurrent);
        const record = `${yield* readFolder}/record.json`;
        const newer = (yield* fs.readFileString(record)).replace('"version":1', '"version":2');
        yield* fs.writeFileString(record, newer);
      }).pipe(Effect.provide(layerServer));
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        assert.strictEqual(yield* copies.threadOf(INPUT.environmentId), INPUT.threadId);
        yield* copies.forget(INPUT, { isVmDeleted: false });
        assert.deepStrictEqual(yield* fs.readDirectory(yield* readFolder), ["record.json"]);
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("opens a copy after a read that failed once, also when its VM is gone", () =>
    Effect.gen(function* () {
      const { layerServer, onBoat, stop } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        yield* stop("vm-1", "text");
        const { copyId } = yield* awaitCopy(isCurrent);
        yield* SubscriptionRef.set(onBoat, {
          at: 1,
          environmentIds: new Set<string>(),
          sandboxes: new Map(),
        });
        yield* awaitCopy(({ disk }) => disk === "not-found");
        yield* copies.noteUnreadable(INPUT, copyId);
        yield* awaitCopy(({ unknownBecause }) => unknownBecause === "not-readable");
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        assert.strictEqual(yield* readText, "text");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect(
    "verifies conversation bytes before reads after VM loss and retries transient failures",
    () =>
      Effect.gen(function* () {
        const { layerServer, stop, world, onBoat, readFolder } = yield* makeWorld;
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          yield* stop("vm-1", "good");
          const { copyId } = yield* awaitCopy(isCurrent);
          yield* SubscriptionRef.set(onBoat, {
            at: 1,
            environmentIds: new Set<string>(),
            sandboxes: new Map(),
          });
          yield* awaitCopy(({ disk }) => disk === "not-found");
          const file = (yield* readFolder) + "/copy-" + copyId + "/conversation.ndjson";
          world.unavailable = file;
          assert.equal((yield* Effect.flip(copies.get(INPUT))).reason, "unavailable");
          world.unavailable = null;
          assert.equal(yield* readText, "good");
          const original = yield* fs.readFileString(file);
          const changed = original.replace("good", "evil");
          assert.notEqual(changed, original);
          yield* fs.writeFileString(file + ".tmp", changed);
          yield* fs.rename(file + ".tmp", file);
          yield* Effect.flip(copies.follow(INPUT).pipe(Stream.runHead));
          yield* Effect.flip(copies.get(INPUT));
          assert.equal((yield* copies.read).copies[0]?.isReadable, false);
          yield* fs.writeFileString(file, original);
          assert.equal(yield* readText, "good");
          assert.equal((yield* copies.read).copies[0]?.isReadable, true);
        }).pipe(Effect.provide(layerServer));
      }),
  );

  it.effect("recovers from the same stop when a busy conversation proves damaged", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const fs = yield* FileSystem.FileSystem;
        yield* stop("vm-1", "good");
        yield* awaitCopy(isCurrent);
        const { conversationPath } = yield* copies.get(INPUT);
        const probe = copies.syncStorage({ kind: "probe" });
        world.unavailable = conversationPath;
        assert.deepStrictEqual((yield* probe).pending, [ENVIRONMENT]);
        world.unavailable = null;
        yield* fs.writeFileString(conversationPath, "cut");
        yield* probe;
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        assert.equal(yield* readText, "good");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("takes a copy without an answer about the stop, and goes on while a VM hangs", () =>
    Effect.gen(function* () {
      const { layerServer, stop, wake, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        world.hidesStops = true;
        yield* stop("vm-1", "text");
        yield* awaitCopy(({ unknownBecause }) => unknownBecause === "not-proven");
        assert.strictEqual(yield* readText, "text");

        const started = yield* Deferred.make<void>();
        world.answer = () =>
          Stream.fromEffect(Effect.andThen(Deferred.succeed(started, undefined), Effect.never));
        yield* stop("vm-2", "hangs");
        yield* Deferred.await(started);
        yield* wake("vm-1");
        yield* awaitCopy(({ unknownBecause }) => unknownBecause === "vm-on");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("ends a download when the user deletes the thread", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const started = yield* Deferred.make<void>();
        world.answer = () =>
          Stream.fromEffect(Effect.andThen(Deferred.succeed(started, undefined), Effect.never));
        yield* stop("vm-1", "text");
        yield* Deferred.await(started);
        yield* copies.remove(INPUT);
        const deleted = yield* copies.follow(INPUT).pipe(Stream.runHead, Effect.flip);
        assert.strictEqual(deleted.reason, "deleted");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("downloads a copy once for several clients, also when the first one leaves", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const started = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        world.answer = (bytes) =>
          Stream.fromEffect(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(goOn)),
              Effect.as(bytes),
            ),
          );
        yield* stop("vm-1", "text");
        const open = copies.follow(INPUT).pipe(Stream.runHead, Effect.forkScoped);
        const first = yield* open;
        const second = yield* open;
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(goOn, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(second)));
        assert.strictEqual(yield* readText, "text");
      }).pipe(Effect.provide(layerServer), Effect.scoped);
      assert.deepStrictEqual(world.reads, [
        "latest box-vm-1",
        "manifest.json",
        "conversation.ndjson",
      ]);
    }),
  );

  it.effect(
    "receives another keeper’s conversation and work after VM loss, and checks ownership before deleting",
    () =>
      Effect.gen(function* () {
        const sender = yield* makeWorld;
        const receiver = yield* makeWorld;
        sender.world.work = yield* bundleOf("commits").pipe(Effect.provide(sender.layerServer));
        const { copy, conversation, work, settlement } = yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          yield* sender.stop("vm-1", "kept");
          yield* awaitCopy(({ work }) => work.state === "saved");
          yield* copies.setSettlement({ ...INPUT, settled: false });
          yield* SubscriptionRef.set(sender.onBoat, {
            at: 1,
            environmentIds: new Set<string>(),
            sandboxes: new Map(),
          });
          const copy = yield* awaitCopy((row) => row.disk === "not-found");
          const read = { ...INPUT, savedAt: WRITTEN_AT, offset: 0 };
          return {
            copy,
            conversation: yield* copies.readWorkChunk({ ...read, kind: "conversation" }),
            work: yield* copies.readWorkChunk(read),
            settlement: (yield* copies.read).settlements![0]!,
          };
        }).pipe(Effect.provide(sender.layerServer));
        const origin = copy.origin!;
        assert.isDefined(origin);
        const ref = { ...INPUT, origin };
        const starter = yield* makeWorld;
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const copyId = "c".repeat(64);
          yield* TestClock.adjust("1 second");
          yield* copies.setSettlement({ ...INPUT, settled: true, copyId }, THREAD);
          for (const { data, sha256 } of [conversation, work]) {
            yield* copies.syncStorage({ ...ref, kind: "write", data, sha256, offset: 0 });
          }
          yield* copies.syncStorage({ ...ref, kind: "confirm", copy, settlement });
          assert.equal((yield* copies.read).settlements?.[0]?.copyId, copyId);
          yield* copies.syncStorage({ ...ref, kind: "settle", settlement });
          assert.equal((yield* copies.read).settlements?.[0]?.copyId, copyId);
          assert.equal((yield* copies.read).settlements?.[0]?.settled, true);
        }).pipe(Effect.provide(starter.layerServer));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          for (const { data, sha256 } of [conversation, work]) {
            yield* copies.syncStorage({ ...ref, kind: "write", data, sha256, offset: 0 });
          }
          receiver.world.owner = "another";
          yield* Effect.flip(copies.syncStorage({ ...ref, kind: "confirm", copy }));
          assert.equal((yield* copies.read).copyCount, 0);
          receiver.world.owner = "owner";
          const receipt = yield* copies.syncStorage({ ...ref, kind: "confirm", copy, settlement });
          assert.equal(receipt.received, copy.copyId);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.remove((yield* receiver.readFolder) + "/copy-" + copy.copyId, {
            recursive: true,
          });
        }).pipe(Effect.provide(receiver.layerServer));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          assert.equal((yield* copies.read).copies[0]?.isReadable, false);
          for (const { data, sha256 } of [conversation, work]) {
            yield* copies.syncStorage({ ...ref, kind: "write", data, sha256, offset: 0 });
          }
          yield* copies.syncStorage({ ...ref, kind: "confirm", copy });
          assert.equal((yield* copies.read).copies[0]?.isReadable, true);
          yield* Effect.flip(
            copies.syncStorage({
              ...ref,
              kind: "settle",
              settlement: { ...settlement, copyId: "b".repeat(64) },
            }),
          );
        }).pipe(Effect.provide(receiver.layerServer));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const state = yield* copies.read;
          assert.equal(state.copies[0]?.storageHost, HOME);
          assert.equal(state.settlements?.[0]?.settled, false);
          assert.equal(yield* readText, "kept");
          assert.deepStrictEqual(
            yield* copies.readWorkChunk({ ...INPUT, savedAt: WRITTEN_AT, offset: 0 }),
            work,
          );
          yield* copies.remove({ ...INPUT, keepsWork: true });
          assert.isUndefined((yield* copies.read).confirmedDeletions);
          receiver.world.isRefused = true;
          yield* Effect.flip(copies.syncStorage({ ...ref, kind: "delete" }));
          receiver.world.isRefused = false;
          yield* Effect.flip(
            copies.syncStorage({
              ...ref,
              origin: { ...origin, sandboxId: "different" },
              kind: "delete",
            }),
          );
          assert.equal((yield* copies.read).copyCount, 1);
          yield* copies.syncStorage({ ...ref, kind: "delete" });
          assert.deepStrictEqual((yield* copies.read).confirmedDeletions, [ref]);
          assert.equal((yield* copies.read).copyCount, 0);
          yield* Effect.flip(copies.syncStorage({ ...ref, kind: "confirm", copy }));
        }).pipe(Effect.provide(receiver.layerServer));
      }),
  );

  it.effect(
    "forgets an owned VM before its first collection and can notify an offline keeper after restart",
    () =>
      Effect.gen(function* () {
        const { layerDeletes, layerServer, onBoat, world } = yield* makeWorld;
        const vm = { ...stoppedVm(ENVIRONMENT), state: "idle" as const, stoppedAt: null };
        yield* SubscriptionRef.set(onBoat, {
          at: 1,
          environmentIds: new Set([ENVIRONMENT]),
          sandboxes: new Map([[ENVIRONMENT, vm]]),
        });
        yield* Effect.gen(function* () {
          const deletes = yield* BoatThreadDeletes.BoatThreadDeletes;
          yield* deletes.forget({ ...INPUT, forgetsVm: true });
          assert.deepStrictEqual(world.forgotten, ["vm-1, kept"]);
          assert.equal((yield* SubscriptionRef.get(onBoat))?.sandboxes.size, 0);
        }).pipe(Effect.provide(layerDeletes));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const state = yield* copies.read;
          assert.equal(state.copyCount, 0);
          assert.equal(state.confirmedDeletions?.[0]?.origin.sandboxId, vm.id);
          assert.equal(
            state.confirmedDeletions?.[0]?.origin.owner,
            NodeCrypto.hash("sha256", world.owner, "hex"),
          );
        }).pipe(Effect.provide(layerServer));
      }),
  );

  it.effect(
    "drops a settlement the starter recorded without a copy when it collects later activity",
    () =>
      Effect.gen(function* () {
        const { layerServer, stop } = yield* makeWorld;
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const change = { ...INPUT, settled: true, copyId: "a".repeat(64) };
          yield* copies.setSettlement(change, THREAD);
          assert.equal((yield* copies.read).settlements?.[0]?.copyId, change.copyId);
          yield* stop("vm-1", "later");
          yield* awaitCopy(isCurrent);
          assert.isUndefined((yield* copies.read).settlements);
          yield* Effect.flip(copies.setSettlement(change, THREAD));
        }).pipe(Effect.provide(layerServer));
      }),
  );

  it.effect(
    "refreshes the full list when only a receipt below the subscription limit changes",
    () =>
      Effect.gen(function* () {
        const { layerServer, onBoat, readFolder, stop } = yield* makeWorld;
        const origin = yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* stop("vm-1", "first");
          const copy = yield* awaitCopy(isCurrent);
          const folder = yield* readFolder;
          const record = yield* decodeThreadCopyRecord(
            yield* fs.readFileString(path.join(folder, "record.json")),
          );
          yield* Effect.forEach(
            Array.from({ length: BOAT_LISTED_COPIES }, (_, i) => EnvironmentId.make("newer-" + i)),
            (environmentId) =>
              Effect.gen(function* () {
                const dir = path.join(
                  path.dirname(folder),
                  NodeCrypto.hash("sha256", environmentId, "hex"),
                );
                yield* fs.copy(folder, dir);
                yield* fs.writeFileString(
                  path.join(dir, "record.json"),
                  yield* encodeThreadCopyRecord({
                    ...record,
                    environmentId,
                    copy: { ...record.copy!, savedAt: NEXT_DAY.writtenAt },
                  }),
                );
              }),
            { concurrency: 4, discard: true },
          );
          return copy.origin!;
        }).pipe(Effect.provide(layerServer));
        yield* SubscriptionRef.set(onBoat, null);
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const listed = Stream.runHead(copies.changes).pipe(Effect.flatMap(Effect.fromOption));
          const first = yield* listed;
          assert.equal(first.copyCount, BOAT_LISTED_COPIES + 1);
          assert.isDefined(first.olderRevision);
          yield* copies.syncStorage({ ...INPUT, origin, kind: "adopt", storageHost: HOME });
          const updated = yield* listed;
          assert.deepStrictEqual(first.copies, updated.copies);
          assert.notEqual(first.olderRevision, updated.olderRevision);
          assert.equal((yield* copies.read).copies.at(-1)?.storageHost, HOME);
        }).pipe(Effect.provide(layerServer));
      }),
  );

  it.effect("retains busy history on restart and reads current work independently", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world, readFolder, onBoat } = yield* makeWorld;
      const { whole, partial } = yield* Effect.gen(function* () {
        const whole = yield* bundleOf("whole");
        const partial = yield* bundleOf("partial");
        world.work = whole;
        yield* stop("vm-1", "first");
        const first = yield* awaitCopy(({ work }) => work.state === "saved");
        world.unavailable = (yield* readFolder) + "/copy-" + first.copyId + "/conversation.ndjson";
        return { whole, partial };
      }).pipe(Effect.provide(layerServer));
      world.work = partial;
      world.partial = true;
      yield* stop("vm-1", "newer", NEXT_DAY, snapshotLine("newer", THREAD, "earlier"));
      yield* Effect.gen(function* () {
        const copy = yield* awaitCopy(({ work }) => work.savedAt === NEXT_DAY.writtenAt);
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        assert.equal(copy.previousConversation?.savedAt, WRITTEN_AT);
        const probe = copies.syncStorage({ kind: "probe" });
        assert.deepStrictEqual((yield* probe).pending, [ENVIRONMENT]);
        world.unavailable = (yield* readFolder) + "/work-" + copy.previousWork!.sha256;
        const busy = yield* probe;
        assert.equal(busy.owner, copy.origin!.owner);
        assert.deepStrictEqual(busy.pending, [ENVIRONMENT]);
        yield* Effect.flip(
          copies.readWorkChunk({
            ...INPUT,
            savedAt: WRITTEN_AT,
            offset: 0,
            kind: "previousWork",
          }),
        );
        const chunk = yield* copies.readWorkChunk({
          ...INPUT,
          savedAt: NEXT_DAY.writtenAt,
          offset: 0,
        });
        assert.deepStrictEqual(Buffer.from(chunk.data, "base64"), partial);
        const taken = yield* copies.takeWork(INPUT);
        assert.equal(taken.savedAt, NEXT_DAY.writtenAt);
        yield* copies.setSettlement({ ...INPUT, settled: true });
      }).pipe(Effect.scoped, Effect.provide(layerServer));
      yield* SubscriptionRef.set(onBoat, null);
      world.unavailable = null;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const state = yield* copies.read;
        assert.equal(state.settlements?.[0]?.settled, true);
        assert.isUndefined((yield* copies.syncStorage({ kind: "probe" })).pending);
        const [copy] = state.copies;
        assert.equal(copy?.previousWork?.savedAt, WRITTEN_AT);
        assert.equal(copy?.previousConversation?.savedAt, WRITTEN_AT);
        const read = (kind: "previousConversation" | "previousWork" | "work", savedAt: string) =>
          copies
            .readWorkChunk({ ...INPUT, kind, savedAt, offset: 0 })
            .pipe(Effect.map(({ data }) => Buffer.from(data, "base64")));
        assert.include((yield* read("previousConversation", WRITTEN_AT)).toString(), "first");
        assert.deepStrictEqual(yield* read("previousWork", WRITTEN_AT), whole);
        assert.deepStrictEqual(yield* read("work", NEXT_DAY.writtenAt), partial);
        assert.equal(yield* readText, "newer");

        const fs = yield* FileSystem.FileSystem;
        const folder = yield* readFolder;
        const backup = folder + "/work-" + copy!.previousWork!.sha256;
        const history =
          folder + "/copy-" + copy!.previousConversation!.sha256 + "/conversation.ndjson";
        yield* fs.writeFile(backup, Buffer.alloc(whole.length));
        yield* fs.writeFileString(history, "truncated");
      }).pipe(Effect.provide(layerServer));
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const fs = yield* FileSystem.FileSystem;
        const folder = yield* readFolder;
        yield* copies.syncStorage({ kind: "probe" });
        const copy = yield* awaitCopy((copy) => !copy.previousWork && !copy.previousConversation);
        assert.equal(copy.work.savedAt, NEXT_DAY.writtenAt);
        assert.equal(copy.isReadable, true);
        const workFile = folder + "/work-" + copy.workHash;
        yield* fs.writeFileString(workFile, "cut");
        yield* Effect.flip(
          copies.readWorkChunk({ ...INPUT, savedAt: NEXT_DAY.writtenAt, offset: 7 }),
        );
        const damaged = yield* awaitCopy((copy) => !copy.workHash);
        assert.isNull(damaged.work.savedAt);
        assert.equal(yield* readText, "newer");
        const conversation = folder + "/copy-" + copy.copyId + "/conversation.ndjson";
        yield* fs.writeFile(conversation, Buffer.alloc((yield* fs.readFile(conversation)).length));
        yield* copies.syncStorage({ kind: "probe" });
        yield* awaitCopy((copy) => copy.isReadable === false);
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect.each([BUNDLE_REF, UNBORN_BUNDLE_REF])(
    "retries an interrupted copy of %s after restart and keeps work and settlement when Boat loses the VM",
    (ref) =>
      Effect.gen(function* () {
        const { layerServer, onBoat, stop, world, readFolder } = yield* makeWorld;
        const bundle = yield* Effect.gen(function* () {
          const git = yield* CheckoutWork.make;
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped();
          yield* git.read(dir, ["init", "--quiet", "--template="]);
          yield* git.read(dir, ["commit", "--allow-empty", "-m", "test"], {
            env: CheckoutWork.T3_IDENTITY,
          });
          yield* git.read(dir, ["update-ref", ref, "HEAD"]);
          yield* git.read(dir, ["bundle", "create", "work.bundle", ref]);
          return yield* fs.readFile(dir + "/work.bundle");
        }).pipe(Effect.scoped, Effect.provide(layerServer));
        world.work = bundle;
        world.scratch = ref === BUNDLE_REF;
        world.answer = (bytes, name) =>
          Stream.make(name === "work.bundle" ? bytes.slice(0, -1) : bytes);
        yield* Effect.gen(function* () {
          yield* stop("vm-1", "first");
          yield* awaitCopy(({ work }) => work.state === "coming");
        }).pipe(Effect.provide(layerServer));
        world.answer = (bytes) => Stream.make(bytes);
        yield* Effect.gen(function* () {
          yield* awaitCopy(({ work }) => work.state === "saved");
          const fs = yield* FileSystem.FileSystem;
          const file = (yield* readFolder) + "/record.json";
          const record = yield* decodeThreadCopyRecord(yield* fs.readFileString(file));
          const { checkedStandalone: _, work, ...copy } = record.copy!;
          // Earlier servers classified standalone bundles as permanently unreadable.
          yield* fs.writeFileString(
            file,
            yield* encodeThreadCopyRecord({
              ...record,
              copy: {
                ...copy,
                work: {
                  summary: { ...work.summary, state: "unreadable" },
                  wanted: null,
                  held: null,
                },
              },
            }),
          );
        }).pipe(Effect.provide(layerServer));
        if (ref === UNBORN_BUNDLE_REF) {
          world.changeManifest = () => "{}";
          yield* stop("vm-1", "first");
          yield* Effect.gen(function* () {
            yield* awaitCopy(({ unknownBecause }) => unknownBecause === "not-readable");
            const fs = yield* FileSystem.FileSystem;
            const record = yield* decodeThreadCopyRecord(
              yield* fs.readFileString((yield* readFolder) + "/record.json"),
            );
            assert.isTrue(record.copy?.checkedStandalone);
          }).pipe(Effect.provide(layerServer));
          world.changeManifest = (text) => text;
          yield* stop("vm-1", "first");
          yield* TestClock.adjust("1 day");
        }
        world.reads.length = 0;
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          yield* awaitCopy(({ work }) => work.state === "saved");
          assert.include(world.reads, "work.bundle");
          world.work = `# v2 git bundle\n${OID} ${BUNDLE_REF}\n\nnot-a-pack`;
          yield* stop("vm-1", "first", NEXT_DAY);
          const invalid = yield* awaitCopy(({ work }) => work.state === "unreadable");
          assert.equal(invalid.work.savedAt, WRITTEN_AT);
          yield* SubscriptionRef.set(onBoat, {
            at: 1,
            environmentIds: new Set<string>(),
            sandboxes: new Map(),
          });
          yield* awaitCopy(({ disk }) => disk === "not-found");
          yield* copies.setSettlement({ ...INPUT, settled: false });
          assert.isUndefined((yield* copies.read).deleted);
        }).pipe(Effect.provide(layerServer));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const state = yield* copies.read;
          assert.equal(state.settlements?.[0]?.settled, false);
          assert.equal(yield* readText, "first");
          const chunk = yield* copies.readWorkChunk({ ...INPUT, savedAt: WRITTEN_AT, offset: 0 });
          assert.deepStrictEqual(Buffer.from(chunk.data, "base64"), Buffer.from(bundle));
          yield* copies.setSettlement({ ...INPUT, settled: true });
        }).pipe(Effect.provide(layerServer));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          assert.equal((yield* copies.read).settlements?.[0]?.settled, true);
          yield* copies.remove(INPUT);
        }).pipe(Effect.provide(layerServer));
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          assert.deepStrictEqual((yield* copies.read).deleted, [INPUT]);
          assert.isUndefined((yield* copies.read).settlements);
          assert.deepStrictEqual((yield* copies.read).copies, []);
        }).pipe(Effect.provide(layerServer));
      }),
  );

  it.effect("downloads nothing twice after a restart, and never a deleted thread", () =>
    Effect.gen(function* () {
      const { layerServer, onBoat, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "deleted");
        yield* awaitCopy(isCurrent);
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        yield* copies.forget(INPUT, { isVmDeleted: true });
        yield* copies.forget(INPUT, { isVmDeleted: false });
        yield* stop("vm-2", "kept");
        yield* awaitCopy(isCurrent);
      }).pipe(Effect.provide(layerServer));
      world.reads.length = 0;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const fs = yield* FileSystem.FileSystem;
        yield* copies.read;
        assert.deepStrictEqual(world.forgotten, ["vm-1, deleted"]);
        yield* stop("vm-3", "new");
        yield* awaitCopy(({ environmentId }) => environmentId === "vm-3");
        assert.deepStrictEqual(world.reads, [
          "latest box-vm-3",
          "manifest.json",
          "conversation.ndjson",
        ]);
        // Its VM ran on. As the newest one it is looked at before the other.
        yield* stop("vm-1", "deleted", NEXT_DAY);
        yield* stop("vm-4", "new");
        yield* awaitCopy(({ environmentId }) => environmentId === "vm-4");
        const ids = (yield* copies.read).copies.map(({ environmentId }) => environmentId);
        assert.deepStrictEqual(ids.toSorted(), ["vm-2", "vm-3", "vm-4"]);
        const deleted = yield* copies.follow(INPUT).pipe(Stream.runHead, Effect.flip);
        assert.strictEqual(deleted.reason, "deleted");

        // A client can reconnect with an old copy even after the VM has been absent for a month.
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const records = fs.readDirectory(`${stateDir}/boat-thread-copies`);
        assert.lengthOf(yield* records, 4);
        const listNone = Effect.fnUntraced(function* (at: number) {
          const none = { environmentIds: new Set<string>(), sandboxes: new Map() };
          yield* SubscriptionRef.set(onBoat, { at, ...none });
          const askedAt = DateTime.formatIso(DateTime.makeUnsafe(at));
          yield* copies.changes.pipe(
            Stream.filter((state) => state.askedAt === askedAt),
            Stream.runHead,
          );
          // Waits for its turn on this VM's record.
          yield* copies.noteUnreadable(INPUT, "none");
          return (yield* records).length;
        });
        assert.strictEqual(yield* listNone(1), 4);
        yield* TestClock.adjust("31 days");
        assert.strictEqual(yield* listNone(2), 4);
        assert.deepStrictEqual((yield* copies.read).deleted, [INPUT]);
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect(
    "forgets a VM only when the app says that it goes, and not with one of its threads",
    () =>
      Effect.gen(function* () {
        const { layerDeletes, stop, world } = yield* makeWorld;
        const second = { ...INPUT, threadId: ThreadId.make("thread-2") };
        yield* Effect.gen(function* () {
          const copies = yield* BoatThreadCopies.BoatThreadCopies;
          const deletes = yield* BoatThreadDeletes.BoatThreadDeletes;
          yield* stop("vm-1", "first");
          yield* awaitCopy(isCurrent);
          yield* deletes.forget(INPUT);
          assert.deepStrictEqual((yield* copies.read).copies, []);
          // The one that is left there still comes home.
          const lines = snapshotLine("second", second.threadId);
          yield* stop("vm-1", "second", NEXT_DAY, lines, second.threadId);
          yield* awaitCopy(({ title }) => title === "second");
          assert.deepStrictEqual(world.forgotten, []);

          const other = yield* Effect.flip(deletes.remove(INPUT));
          assert.strictEqual(other.failure.reason, "other-thread");
          const { environmentId, threadId: oldestThreadId } = INPUT;
          const owner = yield* deletes.ownerOf({ environmentId, oldestThreadId });
          assert.strictEqual(owner, second.threadId);
          yield* deletes.forget({ ...INPUT, forgetsVm: true });
          assert.lengthOf((yield* copies.read).copies, 1);
          assert.deepStrictEqual(world.forgotten, []);

          world.links.set("vm-1", "https://vm-1-3773.on.boat.dev");
          yield* deletes.forget({ ...second, forgetsVm: true });
          assert.deepStrictEqual((yield* copies.read).copies, []);
          assert.deepStrictEqual(world.forgotten, ["vm-1, kept"]);
          assert.strictEqual(yield* Deferred.await(world.unlinked), ENVIRONMENT);
        }).pipe(Effect.provide(layerDeletes));
      }),
  );

  it.effect("keeps a copy with work when nobody asked the user about losing it", () =>
    Effect.gen(function* () {
      const { layerDeletes, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const deletes = yield* BoatThreadDeletes.BoatThreadDeletes;
        const other = { ...INPUT, environmentId: EnvironmentId.make("vm-2") };
        yield* stop("vm-2", "without");
        yield* awaitCopy(({ title }) => title === "without");
        world.work = yield* bundleOf("work");
        yield* stop("vm-1", "with");
        yield* awaitCopy(({ work }) => work.state === "saved");

        yield* deletes.forget({ ...INPUT, keepsWork: true });
        yield* deletes.forget({ ...other, keepsWork: true });
        assert.isUndefined((yield* copies.read).deleted);
        assert.deepStrictEqual(
          (yield* copies.read).copies.map(({ title }) => title),
          ["with"],
        );
        yield* copies.takeWork(INPUT).pipe(Effect.scoped);
        yield* deletes.forget(INPUT);
        assert.deepStrictEqual((yield* copies.read).copies, []);
      }).pipe(Effect.provide(layerDeletes));
    }),
  );

  it.effect("asks once with a key that lacks the action, until the key changes", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const settings = yield* ServerSettings.ServerSettingsService;
        world.isRefused = true;
        for (const name of ["vm-1", "vm-2", "vm-3"]) yield* stop(name, name);
        const problem = yield* copies.changes.pipe(
          Stream.map(({ problem: found }) => found),
          Stream.filter((found) => found !== null),
          Stream.runHead,
        );
        assert.deepStrictEqual(Option.getOrNull(problem), {
          reason: "key-not-allowed",
          actions: ["snapshot.read"],
        });
        const refused = yield* copies.follow(INPUT).pipe(Stream.runHead, Effect.flip);
        assert.strictEqual(refused.reason, "key-not-allowed");
        assert.strictEqual(world.reads.length, 1);
        const readOwner = Effect.map(copies.syncStorage({ kind: "probe" }), ({ owner }) => owner);
        assert.isNull(yield* readOwner);

        world.isRefused = false;
        assert.isNull(yield* readOwner);
        yield* TestClock.adjust("1 minute");
        world.hasTemplate = false;
        assert.isNull(yield* readOwner);
        world.hasTemplate = true;
        assert.isNotNull(yield* readOwner);
        yield* settings.updateSettings({ boat: { apiKey: "another-key" } });
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        assert.isNull((yield* copies.read).problem);
      }).pipe(Effect.provide(layerServer));
    }),
  );
});
