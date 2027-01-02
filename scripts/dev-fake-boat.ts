// Development only: serves the part of Boat's API that T3 Code calls, until Ctrl-C. A sandbox is a
// folder that acts as HOME, on this machine and without isolation, so run only your own commands.
// Usage: vp run dev:fake-boat <state dir>; then start `vp run dev` with the variable it prints.
//
// The saved key picks how Boat answers, see KEYS. An executable `.boat-fake/boot` in a sandbox's
// home runs while the sandbox does, with the sandbox's variables and the port of its `url` in PORT.
// Files in the state dir change what happens next, once each: `break-next-start` makes a start fail,
// as a broken VM. `force-next-stop` and `lose-next-snapshot` make a stop fall back to the disk of the
// stop before, and only the first of them says so.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes `NodeHttp.createServer` as arg
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { type FakeVmService, fakeVmCommands } from "./lib/fake-boat-vm.ts";
import { run, ScenarioError } from "./scenarios/shell.ts";

const KEYS = {
  boat_fake_key: "works",
  boat_fake_second_key: "works too, but as on Boat no key can delete the sandboxes of another one",
  boat_fake_402: "is out of compute: reads work, starts answer 402",
  boat_fake_403: "lacks every action",
  boat_fake_429: "is over the request limit",
  boat_fake_503: "finds Boat down",
  boat_fake_no_snapshots: "lacks snapshot.read only, as keys from before it was asked for",
  boat_fake_409: "works, but no single file of a snapshot can be read",
} as const;
type FakeKey = keyof typeof KEYS;

const MAX_RUNNING = 10;
const DEFAULT_TTL_SECONDS = 3600;
/** Boat's name for an account's default environment. */
const ENVIRONMENT = "base";
const BOOT_FILE = ".boat-fake/boot";
const BOOT_LOG = ".boat-fake/boot.log";
/** Where Boat puts a key on a VM. The real one works for that VM only. */
const VM_KEY_FILE = ".config/ascii/boat/config.json";
/** `CLOCKS_FILE` of ThreadVmSleep.ts. */
const VM_CLOCKS_FILE = ".t3/userdata/boat-thread-vm-clocks.json";
const DISK_KEPT_MS = Duration.toMillis("14 days");

const Variables = Schema.Record(Schema.String, Schema.String);
const Ttl = Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)));
const NewSandboxFields = {
  env: Schema.optionalKey(Variables),
  labels: Schema.optionalKey(Variables),
  type: Schema.optionalKey(Schema.Literals(["small", "default", "large", "xlarge"])),
  ttlSeconds: Schema.optionalKey(Ttl),
};
const ForkBody = Schema.Struct({
  ...NewSandboxFields,
  environment: Schema.optionalKey(Schema.String),
});
const CreateBody = Schema.Struct({ ...NewSandboxFields, name: Schema.optionalKey(Schema.String) });
const ResumeBody = Schema.Struct({
  environment: Schema.optionalKey(Schema.Literal(ENVIRONMENT)),
  env: Schema.optionalKey(Variables),
  ttlSeconds: Schema.optionalKey(Ttl),
});
const StopBody = Schema.Struct({
  exact: Schema.optionalKey(Schema.Boolean),
  force: Schema.optionalKey(Schema.Boolean),
});
const UpdateBody = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.NullOr(Variables)),
  ttlSeconds: Schema.optionalKey(Ttl),
  extendOnly: Schema.optionalKey(Schema.Boolean),
});
const CommandBody = Schema.Struct({
  command: Schema.String,
  cwd: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Variables),
  stdin: Schema.optionalKey(Schema.String),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  ),
});

const Sandbox = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  type: Schema.String,
  labels: Variables,
  env: Variables,
  /** The key that made it. */
  createdBy: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("boat_fake_key"))),
  createdAt: Schema.Number,
  up: Schema.Boolean,
  deleting: Schema.optionalKey(Schema.Boolean),
  /** When provisioning, archiving or deletion ends. */
  settlesAt: Schema.Number,
  ranCommand: Schema.Boolean,
  ttlSeconds: Schema.NullOr(Schema.Number),
  archiveAfter: Schema.NullOr(Schema.Number),
  /** Kept over a stop, so the sandbox wakes under the address it had. */
  port: Schema.NullOr(Schema.Number),
  /** The last stop. A resume changes it to `superseded`. */
  stop: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      status: Schema.Literals(["completed", "superseded"]),
      requestedAt: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
      forced: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Its last start failed. The next one repairs it. */
  broken: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The disk at the last stop. Boat also takes one each minute, which no caller here needs. */
  snapshot: Schema.NullOr(Schema.Struct({ id: Schema.String, createdAt: Schema.Number })).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
type Sandbox = typeof Sandbox.Type;

const State = Schema.fromJsonString(
  Schema.Struct({
    sandboxes: Schema.Array(Sandbox),
    idempotency: Schema.Record(
      Schema.String,
      Schema.Struct({ request: Schema.String, sandboxId: Schema.String }),
    ),
  }),
);
const decodeState = Schema.decodeUnknownEffect(State);
const encodeState = Schema.encodeEffect(State);

class FakeBoatError extends Schema.TaggedError<FakeBoatError>()("FakeBoatError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
  retryAfterSeconds: Schema.optionalKey(Schema.Number),
}) {}

const isFakeBoatError = Schema.is(FakeBoatError);

const refuse = (status: number, code: string, message: string) =>
  new FakeBoatError({ status, code, message });

/** `null` turns the auto-stop off, and only a missing value means the default. */
const ttlSecondsOf = ({ ttlSeconds = DEFAULT_TTL_SECONDS }: typeof ForkBody.Type) => ttlSeconds;

const ACTION_FORBIDDEN = refuse(403, "api_key_action_forbidden", "This key lacks the action.");
const KEY_ERRORS: Partial<Record<FakeKey, FakeBoatError>> = {
  boat_fake_403: ACTION_FORBIDDEN,
  boat_fake_429: new FakeBoatError({
    status: 429,
    code: "rate_limited",
    message: "Too many requests.",
    retryAfterSeconds: 30,
  }),
  boat_fake_503: refuse(503, "service_unavailable", "Boat is down."),
};

const readKey = Effect.gen(function* () {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  const key = headers.authorization?.replace(/^Bearer /, "") ?? "";
  if (!Object.hasOwn(KEYS, key)) {
    return yield* refuse(401, "unauthorized", "This key is wrong, revoked or expired.");
  }
  const error = KEY_ERRORS[key as FakeKey];
  if (error !== undefined) return yield* error;
  return key as FakeKey;
});

/** Refuses fields it does not know: the caller expects something that this fake does not do. */
const readBody = <S extends Schema.Decoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  });
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* decode((yield* request.text) || "{}");
  }).pipe(Effect.mapError((error) => refuse(400, "invalid_request", String(error))));
};

const answer = (type: string, fields: Record<string, unknown>, status = 200) =>
  HttpServerResponse.jsonUnsafe({ ok: true, type, ...fields }, { status });

const answerError = ({ status, code, message, retryAfterSeconds }: FakeBoatError) =>
  HttpServerResponse.jsonUnsafe(
    {
      ok: false,
      type: "sandbox.error",
      status,
      code,
      message,
      error: { code, message, status },
    },
    {
      status,
      headers: retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) },
    },
  );

const makeFakeBoat = Effect.fn("devFakeBoat.make")(function* (options: {
  readonly stateDirectory: string;
  readonly apiUrl: string;
  readonly startSeconds: number;
  readonly stopSeconds: number;
  readonly service?: FakeVmService | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostEnvironment = yield* HostProcess.Environment;
  const node = yield* HostProcess.ExecutablePath;
  const nodeDirectory = path.dirname(node);
  const root = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);

  const directory = path.resolve(options.stateDirectory);
  const homes = path.join(directory, "sandboxes");
  const commands = path.join(directory, "commands");
  const stateFile = path.join(directory, "state.json");
  /** Whether the state dir has this file, which counts once. */
  const takeFile = Effect.fnUntraced(function* (name: string) {
    const file = path.join(directory, name);
    if (!(yield* fs.exists(file))) return false;
    yield* fs.remove(file);
    return true;
  });
  const homeOf = (id: string) => path.join(homes, id);
  const snapshots = path.join(directory, "snapshots");

  const isOurs = yield* fs.exists(stateFile);
  if (!isOurs && (yield* fs.exists(directory)) && (yield* fs.readDirectory(directory)).length > 0) {
    return yield* new ScenarioError({ message: `${directory} holds something else` });
  }
  yield* fs.makeDirectory(homes, { recursive: true });
  yield* fs.makeDirectory(commands, { recursive: true });
  yield* fs.makeDirectory(snapshots, { recursive: true });
  const serverEntry = path.resolve(import.meta.dirname, "../apps/server/src/bin.ts");
  for (const [name, script] of Object.entries(fakeVmCommands(node, serverEntry, options.service))) {
    yield* fs.writeFileString(path.join(commands, name), script, { mode: 0o755 });
  }
  const saved = isOurs
    ? yield* decodeState(yield* fs.readFileString(stateFile))
    : { sandboxes: [], idempotency: {} };
  const sandboxes = new Map(saved.sandboxes.map((sandbox) => [sandbox.id, sandbox]));
  const idempotency = new Map(Object.entries(saved.idempotency));
  const machines = new Map<string, Scope.Closeable>();

  const save = Effect.gen(function* () {
    const text = yield* encodeState({
      sandboxes: [...sandboxes.values()],
      idempotency: Object.fromEntries(idempotency),
    });
    // It holds the sandboxes' variables.
    yield* fs.writeFileString(stateFile, text, { mode: 0o600 });
  });
  if (!isOurs) yield* save;
  const put = (sandbox: Sandbox) => {
    sandboxes.set(sandbox.id, sandbox);
    return save;
  };

  /** Starts from nothing, so no T3 variable and no session bus of this machine gets in. */
  const environmentOf = (sandbox: Sandbox, extra: Readonly<Record<string, string>> = {}) => {
    const { T3CODE_HOME: _, ...variables } = { ...sandbox.env, ...extra };
    const home = homeOf(sandbox.id);
    return {
      LANG: "C.UTF-8",
      ...variables,
      BOAT_ID: sandbox.id,
      // A T3 server on a sandbox stops it through Boat, and must not ask the real one.
      T3CODE_BOAT_API_URL: options.apiUrl,
      HOME: home,
      // Keeps commands that have no stand-in away from this machine's session bus.
      XDG_RUNTIME_DIR: path.join(home, ".boat-fake"),
      // A setup command such as `npm install -g` would otherwise change this machine's Node.
      NPM_CONFIG_PREFIX: path.join(home, ".local"),
      PATH: [
        commands,
        path.join(home, ".local/bin"),
        nodeDirectory,
        hostEnvironment.PATH ?? "",
      ].join(":"),
      PORT: String(sandbox.port),
    };
  };

  const stateOf = (sandbox: Sandbox, now: number) => {
    if (sandbox.deleting) return "deleting";
    if (sandbox.up) {
      if (now < sandbox.settlesAt) return "provisioning";
      return sandbox.broken ? "error" : sandbox.ranCommand ? "idle" : "ready";
    }
    return now < sandbox.settlesAt ? "archiving" : "archived";
  };
  const isoTime = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
  const stopView = (stop: NonNullable<Sandbox["stop"]>, state: string) => ({
    ...stop,
    status: state === "archiving" ? "pending" : stop.status,
    requestedAt: isoTime(stop.requestedAt),
  });
  const view = Effect.fnUntraced(function* (sandbox: Sandbox) {
    const state = stateOf(sandbox, yield* Clock.currentTimeMillis);
    return {
      id: sandbox.id,
      name: sandbox.name,
      type: sandbox.type,
      state,
      labels: sandbox.labels,
      url:
        sandbox.port === null || state === "archived" ? null : `http://127.0.0.1:${sandbox.port}`,
      // The fake has ports in place of names.
      subdomain: null,
      createdAt: isoTime(sandbox.createdAt),
      archiveAfter: sandbox.archiveAfter === null ? null : isoTime(sandbox.archiveAfter),
      stoppedAt: state === "archived" ? isoTime(sandbox.settlesAt) : null,
      snapshotCompletedAt: sandbox.snapshot && isoTime(sandbox.snapshot.createdAt),
      dataExpiredAt: null,
      access: "owner",
      environment: ENVIRONMENT,
      environmentVersion: 1,
      error: null,
      stop: sandbox.stop && { ...stopView(sandbox.stop, state), requestedAt: null },
    };
  });

  const boot = Effect.fnUntraced(function* (sandbox: Sandbox) {
    const home = homeOf(sandbox.id);
    const vmKeyFile = path.join(home, VM_KEY_FILE);
    yield* fs.makeDirectory(path.dirname(vmKeyFile), { recursive: true });
    yield* fs.writeFileString(vmKeyFile, '{"token":"boat_fake_key"}\n', { mode: 0o600 });
    const machine = yield* Scope.fork(root);
    machines.set(sandbox.id, machine);
    const command = path.join(home, BOOT_FILE);
    if (!(yield* fs.exists(command))) return;
    yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, [], {
          cwd: home,
          env: environmentOf(sandbox),
          extendEnv: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "5 seconds",
        }),
      );
      yield* Stream.run(child.all, fs.sink(path.join(home, BOOT_LOG), { flag: "a" }));
      yield* Console.log(`${sandbox.id}: ${BOOT_FILE} ended with ${yield* child.exitCode}`);
    }).pipe(
      Effect.catch((error) => Console.error(`${sandbox.id}: ${BOOT_FILE} failed: ${error}`)),
      Effect.scoped,
      Effect.forkIn(machine),
    );
  });

  const countRunning = () => [...sandboxes.values()].filter(({ up }) => up).length;
  const requireRoom = Effect.suspend(() =>
    countRunning() < MAX_RUNNING
      ? Effect.void
      : Effect.fail(refuse(429, "limit_reached", `${MAX_RUNNING} sandboxes already run.`)),
  );

  const start = Effect.fnUntraced(function* (sandbox: Sandbox, ttlSeconds: number | null) {
    const now = yield* Clock.currentTimeMillis;
    const port =
      sandbox.port !== null && (yield* net.isPortAvailableOnLoopback(sandbox.port))
        ? sandbox.port
        : yield* net.reserveLoopbackPort();
    const broken = yield* takeFile("break-next-start");
    const started = {
      ...sandbox,
      port,
      up: true,
      settlesAt: now + options.startSeconds * 1000,
      ranCommand: false,
      ttlSeconds,
      archiveAfter: ttlSeconds === null ? null : now + ttlSeconds * 1000,
      stop: sandbox.stop && { ...sandbox.stop, status: "superseded" as const },
      broken,
    };
    yield* put(started);
    // T3 keeps these for one boot of the kernel, and every boot here has this machine's boot id.
    yield* fs.remove(path.join(homeOf(sandbox.id), VM_CLOCKS_FILE), { force: true });
    if (!broken) yield* boot(started);
    return started;
  });

  const halt = Effect.fnUntraced(function* (id: string) {
    const machine = machines.get(id);
    machines.delete(id);
    if (machine !== undefined) yield* Scope.close(machine, Exit.void);
  });
  const removeSnapshot = ({ id }: { readonly id: string }) =>
    fs.remove(path.join(snapshots, id), { recursive: true, force: true });
  const copyFolder = (from: string, to: string) => run("cp", ["-a", "--reflink=auto", from, to]);
  const stop = Effect.fnUntraced(function* (sandbox: Sandbox, isForced = false) {
    const requestedAt = yield* Clock.currentTimeMillis;
    yield* halt(sandbox.id);
    const forced = (yield* takeFile("force-next-stop")) || isForced;
    const isLost = (yield* takeFile("lose-next-snapshot")) || forced;
    const home = homeOf(sandbox.id);
    const now = yield* Clock.currentTimeMillis;
    const taken = { id: `snap_${sandbox.id}_${now}`, createdAt: now };
    if (!isLost) {
      yield* copyFolder(home, path.join(snapshots, taken.id));
      if (sandbox.snapshot !== null) yield* removeSnapshot(sandbox.snapshot);
    } else if (sandbox.snapshot !== null) {
      yield* fs.remove(home, { recursive: true });
      yield* copyFolder(path.join(snapshots, sandbox.snapshot.id), home);
    }
    yield* put({
      ...sandbox,
      up: false,
      settlesAt: now + options.stopSeconds * 1000,
      archiveAfter: null,
      snapshot: isLost ? sandbox.snapshot : taken,
      stop: { id: `stop_${now}`, status: "completed", requestedAt, forced },
    });
    // The machine can be the one that asked, and its request ends with it.
  }, Effect.uninterruptible);

  const find = Effect.gen(function* () {
    const { sandboxId } = yield* HttpRouter.params;
    const sandbox = sandboxId === undefined ? undefined : sandboxes.get(sandboxId);
    if (sandbox?.deleting) {
      const { method } = yield* HttpServerRequest.HttpServerRequest;
      if (method !== "GET" && method !== "DELETE")
        return yield* refuse(409, "sandbox_deleting", "The sandbox is being deleted.");
    }
    return sandbox ?? (yield* refuse(404, "sandbox_not_found", "No such sandbox."));
  });

  const requireCompute = (key: FakeKey) =>
    key === "boat_fake_402"
      ? Effect.fail(refuse(402, "billing_required", "The account is out of compute."))
      : Effect.void;

  /** Runs `make` once per idempotency key, and again once Boat has deleted its sandbox. */
  const once = Effect.fnUntraced(function* <E, R>(
    make: Effect.Effect<Sandbox, E, R>,
  ): Effect.fn.Return<
    Sandbox,
    E | FakeBoatError | Effect.Error<typeof save>,
    R | HttpServerRequest.HttpServerRequest
  > {
    const { headers, url, text } = yield* HttpServerRequest.HttpServerRequest;
    const key = headers["idempotency-key"];
    if (key === undefined) return yield* make;
    const body = yield* text.pipe(
      Effect.mapError(() => refuse(400, "invalid_request", "The body could not be read.")),
    );
    const request = `${url}\n${body}`;
    const earlier = idempotency.get(key);
    const made = earlier && sandboxes.get(earlier.sandboxId);
    if (earlier === undefined || made === undefined) {
      const sandbox = yield* make;
      idempotency.set(key, { request, sandboxId: sandbox.id });
      yield* save;
      return sandbox;
    }
    if (earlier.request !== request) {
      return yield* refuse(409, "idempotency_key_reused", "This key came with another request.");
    }
    return made;
  });

  const newSandbox = Effect.fnUntraced(function* (
    fields: Pick<Sandbox, "name" | "type" | "labels" | "env" | "createdBy">,
  ): Effect.fn.Return<Sandbox> {
    const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
    const characters = yield* Effect.replicateEffect(
      Effect.map(Random.nextIntBetween(0, alphabet.length - 1), (at) => alphabet[at]),
      8,
    );
    const now = yield* Clock.currentTimeMillis;
    return {
      ...fields,
      id: `bx_${characters.join("")}`,
      createdAt: now,
      up: false,
      settlesAt: now,
      ranCommand: false,
      ttlSeconds: null,
      archiveAfter: null,
      port: null,
      stop: null,
      broken: false,
      snapshot: null,
    };
  });

  const limits = Effect.gen(function* () {
    const outOfCompute = (yield* readKey) === "boat_fake_402";
    const running = countRunning();
    return answer("limits.info", {
      canStart: !outOfCompute && running < MAX_RUNNING,
      activeSandboxes: running,
      maxActiveSandboxes: MAX_RUNNING,
      unlimited: false,
      sandboxPlanKey: "box_20",
      sandboxPlanDollars: 20,
      creditSecondsPerDollar: 100_000,
      planIncluded: { vmHours: 555.56, vmHoursRemaining: outOfCompute ? 0 : 312.7 },
      startBlockedReason: outOfCompute ? "The account is out of compute." : null,
    });
  });

  const included = (sandbox: Sandbox, includes: ReadonlySet<string>) => ({
    ...(includes.has("environmentId") ? { environmentId: "env_fake_base" } : {}),
    ...(includes.has("variables") ? { variables: Object.keys(sandbox.env).sort() } : {}),
  });

  const list = Effect.gen(function* () {
    yield* readKey;
    const { url } = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(url, "http://localhost").searchParams;
    for (const name of query.keys()) {
      if (!["limit", "label", "cursor", "include"].includes(name)) {
        return yield* refuse(400, "invalid_query", `Unknown query parameter ${name}.`);
      }
    }
    const labels = query.getAll("label").map((label) => {
      const at = label.indexOf("=");
      return [label.slice(0, at), label.slice(at + 1)] as const;
    });
    const matching = [...sandboxes.values()]
      .filter((sandbox) => labels.every(([key, value]) => sandbox.labels[key] === value))
      .toReversed();
    const includes = new Set(query.get("include")?.split(","));
    const limit = Number(query.get("limit") ?? 50);
    const from = Number(query.get("cursor") ?? 0);
    const hasMore = matching.length > from + limit;
    return answer("sandbox.list", {
      sandboxes: yield* Effect.forEach(matching.slice(from, from + limit), (sandbox) =>
        Effect.map(view(sandbox), (seen) => ({
          ...seen,
          ...included(sandbox, includes),
          ...(includes.has("dataExpiresAt")
            ? {
                dataExpiresAt:
                  seen.stoppedAt === null ? null : isoTime(sandbox.settlesAt + DISK_KEPT_MS),
              }
            : {}),
        })),
      ),
      pageInfo: { hasMore, nextCursor: hasMore ? String(from + limit) : null, limit },
    });
  });

  const create = Effect.gen(function* () {
    const createdBy = yield* readKey;
    yield* requireCompute(createdBy);
    const body = yield* readBody(CreateBody);
    const sandbox = yield* once(
      Effect.gen(function* () {
        yield* requireRoom;
        const { env = {}, labels = {}, type = "default", name = null } = body;
        const fresh = yield* newSandbox({ name, type, labels, env, createdBy });
        yield* fs.makeDirectory(path.join(homeOf(fresh.id), ".boat-fake"), { recursive: true });
        // A login shell can set PATH anew, as /etc/profile does on Debian. The `host` command needs
        // ASCII_API_URL, which a service on a VM does not have.
        yield* fs.writeFileString(
          path.join(homeOf(fresh.id), ".profile"),
          `export ASCII_API_URL=http://boat.test PATH="${commands}:$HOME/.local/bin:${nodeDirectory}:$PATH"\n. ~/.bashrc\n`,
        );
        // As on Ubuntu, so what an installer adds below counts only for an interactive shell.
        yield* fs.writeFileString(
          path.join(homeOf(fresh.id), ".bashrc"),
          "case $- in *i*) ;; *) return ;; esac\n",
        );
        return yield* start(fresh, ttlSecondsOf(body));
      }),
    );
    return answer(
      "sandbox.provisioning",
      { status: "provisioning", sandbox: yield* view(sandbox) },
      202,
    );
  });

  const fork = Effect.gen(function* () {
    const createdBy = yield* readKey;
    yield* requireCompute(createdBy);
    const source = yield* find;
    const body = yield* readBody(ForkBody);
    const sandbox = yield* once(
      Effect.gen(function* () {
        yield* requireRoom;
        const { env = source.env, labels = {}, type = source.type, environment } = body;
        if (environment !== undefined && environment !== ENVIRONMENT) {
          return yield* refuse(400, "unknown_environment", `No environment ${environment}.`);
        }
        const fresh = yield* newSandbox({ name: null, type, labels, env, createdBy });
        // Node's copy rewrites relative links to point into the source.
        yield* run("cp", ["-a", homeOf(source.id), homeOf(fresh.id)]);
        yield* fs.remove(path.join(homeOf(fresh.id), BOOT_LOG), { force: true });
        return yield* start(fresh, ttlSecondsOf(body));
      }),
    );
    return answer(
      "sandbox.forking",
      { id: sandbox.id, status: "forking", sandbox: yield* view(sandbox) },
      202,
    );
  });

  const get = Effect.gen(function* () {
    yield* readKey;
    const sandbox = yield* find;
    const { url } = yield* HttpServerRequest.HttpServerRequest;
    const includes = new Set(
      new URL(url, "http://localhost").searchParams.get("include")?.split(","),
    );
    return answer("sandbox.info", {
      sandbox: { ...(yield* view(sandbox)), ...included(sandbox, includes) },
    });
  });

  const resume = Effect.gen(function* () {
    yield* requireCompute(yield* readKey);
    const sandbox = yield* find;
    const { env = sandbox.env, ttlSeconds = sandbox.ttlSeconds } = yield* readBody(ResumeBody);
    if (stateOf(sandbox, yield* Clock.currentTimeMillis) === "archiving") {
      return yield* refuse(409, "sandbox_stopping", "The sandbox is still stopping.");
    }
    if (!sandbox.up || sandbox.broken) {
      yield* requireRoom;
      yield* start({ ...sandbox, env }, ttlSeconds);
    }
    return answer("sandbox.resuming", { id: sandbox.id, status: "resuming" }, 202);
  });

  const stopRoute = Effect.gen(function* () {
    yield* readKey;
    const sandbox = yield* find;
    const { force } = yield* readBody(StopBody);
    if (!sandbox.up) return answer("sandbox.stopped", { id: sandbox.id, status: "archived" });
    yield* stop(sandbox, force);
    return answer("sandbox.stopping", { id: sandbox.id, status: "archiving" }, 202);
  });

  const getStop = Effect.gen(function* () {
    yield* readKey;
    const sandbox = yield* find;
    const { stopId } = yield* HttpRouter.params;
    const { stop } = sandbox;
    if (stop === null || stop.id !== stopId)
      return yield* refuse(404, "stop_not_found", "No such stop.");
    const state = stateOf(sandbox, yield* Clock.currentTimeMillis);
    return answer("stop.status", { id: sandbox.id, stop: stopView(stop, state) });
  });

  const update = Effect.gen(function* () {
    yield* readKey;
    const sandbox = yield* find;
    const {
      name = sandbox.name,
      labels = sandbox.labels,
      ttlSeconds,
      extendOnly = false,
    } = yield* readBody(UpdateBody);
    const now = yield* Clock.currentTimeMillis;
    const earliest = extendOnly ? (sandbox.archiveAfter ?? 0) : 0;
    const updated = {
      ...sandbox,
      name,
      labels: labels ?? {},
      ...(ttlSeconds === undefined
        ? {}
        : {
            ttlSeconds,
            archiveAfter:
              ttlSeconds === null || !sandbox.up
                ? null
                : Math.max(earliest, now + ttlSeconds * 1000),
          }),
    };
    yield* put(updated);
    return answer("sandbox.info", { sandbox: yield* view(updated) });
  });

  const remove = Effect.gen(function* () {
    const key = yield* readKey;
    const sandbox = yield* find;
    const { createdBy, id } = sandbox;
    if (key !== createdBy) {
      return yield* refuse(
        403,
        "api_key_action_forbidden",
        "This API key can delete only the sandboxes it created.",
      );
    }
    const { headers } = yield* HttpServerRequest.HttpServerRequest;
    if (headers["x-ascii-confirm-delete"] !== id) {
      return yield* refuse(409, "confirmation_required", "X-Ascii-Confirm-Delete must name it.");
    }
    if (!sandbox.deleting) {
      yield* halt(id);
      // A pending deletion still occupies the running slot and holds the idempotency key.
      yield* put({
        ...sandbox,
        deleting: true,
        settlesAt: (yield* Clock.currentTimeMillis) + 3_000,
      });
    }
    return answer("sandbox.deleting", { id, status: "deleting" }, 202);
  });

  const runCommand = Effect.gen(function* () {
    yield* readKey;
    const { id, up, settlesAt } = yield* find;
    const input = yield* readBody(CommandBody);
    const notRunning = refuse(409, "machine_not_running", "The sandbox is stopped. Resume it.");
    if (!up) return yield* notRunning;
    // Boat holds a command while the sandbox starts.
    yield* Effect.sleep(Math.max(0, settlesAt - (yield* Clock.currentTimeMillis)));
    const sandbox = sandboxes.get(id);
    if (!sandbox?.up || sandbox.deleting) return yield* notRunning;
    yield* put({ ...sandbox, ranCommand: true });
    const home = homeOf(id);
    const output = { stdout: "", stderr: "" };
    const ended = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("bash", ["-l", "-c", input.command], {
          cwd: path.resolve(home, input.cwd ?? "."),
          env: environmentOf(sandbox, input.env),
          extendEnv: false,
          stdin:
            input.stdin === undefined ? "ignore" : Stream.make(input.stdin).pipe(Stream.encodeText),
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
        }),
      );
      const collect = (name: keyof typeof output) =>
        child[name].pipe(
          Stream.decodeText(),
          Stream.runForEach((text) =>
            Effect.sync(() => {
              output[name] += text;
            }),
          ),
        );
      const [exitCode] = yield* Effect.all([child.exitCode, collect("stdout"), collect("stderr")], {
        concurrency: "unbounded",
      });
      return Number(exitCode);
    }).pipe(Effect.scoped, Effect.timeoutOption(`${input.timeoutSeconds ?? 30} seconds`));
    const exitCode = Option.getOrNull(ended);
    return answer("command.finished", {
      success: exitCode === 0,
      exitCode,
      ...output,
      timedOut: Option.isNone(ended),
    });
  });

  const readSnapshotKey = Effect.gen(function* () {
    const key = yield* readKey;
    return key === "boat_fake_no_snapshots" ? yield* ACTION_FORBIDDEN : key;
  });
  const latestSnapshot = Effect.gen(function* () {
    yield* readSnapshotKey;
    const { id, snapshot, up, settlesAt } = yield* find;
    // The one of a stop is there once the sandbox is archived.
    const isSaved = up || settlesAt <= (yield* Clock.currentTimeMillis);
    return answer("snapshot.latest", {
      snapshot:
        snapshot === null || !isSaved
          ? null
          : {
              id: snapshot.id,
              sandboxId: id,
              status: "completed",
              createdAt: isoTime(snapshot.createdAt),
              completedAt: isoTime(settlesAt),
            },
    });
  });
  const readSnapshotFile = Effect.gen(function* () {
    const key = yield* readSnapshotKey;
    const { snapshotId } = yield* HttpRouter.params;
    const { url } = yield* HttpServerRequest.HttpServerRequest;
    const file = new URL(url, "http://localhost").searchParams.get("path");
    if (![...sandboxes.values()].some(({ snapshot }) => snapshot?.id === snapshotId)) {
      return yield* refuse(404, "snapshot_not_found", "No such snapshot.");
    }
    if (key === "boat_fake_409") {
      return yield* refuse(409, "inventory_too_large", "The snapshot has too many files.");
    }
    const disk = path.join(snapshots, snapshotId!);
    const target = path.join(disk, file ?? "");
    if (!file || !target.startsWith(`${disk}/`)) {
      return yield* refuse(400, "invalid_path", "The path must be relative to the home folder.");
    }
    const missing = () => refuse(404, "not_found", "The snapshot has no such file.");
    if (yield* fs.readLink(target).pipe(Effect.isSuccess)) {
      return yield* refuse(409, "is_symlink", "This is a link.");
    }
    const { type } = yield* fs.stat(target).pipe(Effect.mapError(missing));
    if (type !== "File") return yield* missing();
    return HttpServerResponse.stream(fs.stream(target), {
      contentType: "application/octet-stream",
    });
  });

  // The machines ended with the process that served them last time.
  yield* Effect.forEach(
    [...sandboxes.values()].filter(({ up, deleting }) => up && !deleting),
    boot,
  );
  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const sandbox of sandboxes.values()) {
      if (sandbox.deleting) {
        if (sandbox.settlesAt > now) continue;
        if (sandbox.snapshot !== null) yield* removeSnapshot(sandbox.snapshot);
        yield* fs.remove(homeOf(sandbox.id), { recursive: true, force: true });
        sandboxes.delete(sandbox.id);
        yield* save;
      } else if (sandbox.archiveAfter !== null && sandbox.archiveAfter <= now) yield* stop(sandbox);
    }
  }).pipe(lock.withPermits(1), Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);

  const route = <E, R>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    routePath: `/${string}`,
    handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) =>
    HttpRouter.add(
      method,
      `/api/v1${routePath}`,
      Effect.gen(function* () {
        const response = yield* handler.pipe(
          Effect.catch((error) =>
            isFakeBoatError(error)
              ? Effect.succeed(answerError(error))
              : Console.error(error).pipe(
                  Effect.as(answerError(refuse(500, "internal_error", String(error)))),
                ),
          ),
        );
        const { url } = yield* HttpServerRequest.HttpServerRequest;
        yield* Console.log(`${method} ${url} ${response.status}`);
        return response;
      }),
    );
  const alone = lock.withPermits(1);
  return Layer.mergeAll(
    route("GET", "/limits", limits),
    route("GET", "/sandboxes", list),
    route("POST", "/sandboxes", alone(create)),
    route("GET", "/sandboxes/:sandboxId", get),
    route("PATCH", "/sandboxes/:sandboxId", alone(update)),
    route("DELETE", "/sandboxes/:sandboxId", alone(remove)),
    route("POST", "/sandboxes/:sandboxId/fork", alone(fork)),
    route("POST", "/sandboxes/:sandboxId/resume", alone(resume)),
    route("POST", "/sandboxes/:sandboxId/stop", alone(stopRoute)),
    route("GET", "/sandboxes/:sandboxId/stops/:stopId", getStop),
    route("POST", "/sandboxes/:sandboxId/commands", runCommand),
    route("GET", "/sandboxes/:sandboxId/snapshots/latest", latestSnapshot),
    route("GET", "/snapshots/:snapshotId/files", readSnapshotFile),
  );
});

export const serveFakeBoat = Effect.fn("devFakeBoat.serve")(
  function* (input: {
    readonly stateDirectory: string;
    readonly port: number;
    readonly startSeconds: number;
    readonly stopSeconds: number;
    readonly service?: FakeVmService;
  }) {
    const apiUrl = `http://127.0.0.1:${input.port}/api/v1`;
    const routes = yield* makeFakeBoat({ ...input, apiUrl });
    yield* Layer.build(
      HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: input.port }),
        ),
      ),
    );
    yield* Console.log(
      [
        `Fake Boat is up. In another shell: export T3CODE_BOAT_API_URL=${apiUrl}`,
        `then vp run dev, and save one of these keys in Settings > Cloud:`,
        ...Object.entries(KEYS).map(([key, effect]) => `  ${key}  ${effect}`),
      ].join("\n"),
    );
    return yield* Effect.never;
  },
  Effect.scoped,
  Effect.provide(NetService.layer),
);

const seconds = (name: string, description: string) =>
  Flag.Int(name).pipe(Flag.withDescription(description), Flag.withDefault(2));

const command = Command.make(
  "dev-fake-boat",
  {
    stateDirectory: Argument.String("state-directory").pipe(
      Argument.withDescription("A new directory, or one that this command made earlier."),
    ),
    port: Flag.Int("port").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
      Flag.withDefault(4199),
    ),
    startSeconds: seconds("start-seconds", "How long a sandbox is provisioning."),
    stopSeconds: seconds("stop-seconds", "How long a sandbox is archiving."),
  },
  serveFakeBoat,
).pipe(Command.withDescription("Serve a fake Boat API until Ctrl-C."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
