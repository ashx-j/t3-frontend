// oxlint-disable effecttsgo/node-builtin-import -- hashes a token and compares it in constant time.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";

import { decodeThreadVmRecord, THREAD_VM_RECORD_FILE } from "./ThreadVmRecord.ts";
import { PACKING_PREFIX } from "./ThreadWorkPack.ts";
import {
  TRANSFER_IDLE_MS,
  TRANSFER_PATH,
  TRANSFERS_FOLDER,
  TransferIdPattern,
} from "./transfer.ts";

const Registration = Schema.fromJsonString(
  Schema.Struct({
    maxBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    direction: Schema.Literals(["receive", "serve"]),
    fullHistory: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeRegistration = Schema.decodeEffect(Registration);
const encodeRegistration = Schema.encodeEffect(Registration);
const registrationOf = Effect.fnUntraced(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(base + ".json").pipe(
    Effect.flatMap(decodeRegistration),
    Effect.orElseSucceed(() => null),
  );
});

const SERVICES = {
  "git-receive-pack": "receive",
  "git-upload-pack": "serve",
} as const;
const isService = (name: string | null): name is keyof typeof SERVICES =>
  name !== null && Object.hasOwn(SERVICES, name);

const receiving = new Map<string, { lock: Semaphore.Semaphore; users: number }>();
let requests = 0;

const lastActivity = Effect.fnUntraced(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  const time = (suffix: string) =>
    fs.stat(base + suffix).pipe(
      Effect.map(({ mtime }) => (mtime._tag === "Some" ? mtime.value.getTime() : 0)),
      Effect.orElseSucceed(() => 0),
    );
  return Math.max(yield* time(".json"), yield* time(".bytes"));
});

const closeResult = Effect.fnUntraced(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(base + ".json", { force: true });
  yield* fs.remove(base + ".git", { recursive: true, force: true });
  yield* fs.remove(base + ".bytes", { force: true });
});

/** Opens the route for one fetch of what `prepare` puts in the repository. The script closes it. */
export const registerResult = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(stateDir, TRANSFERS_FOLDER);
  const close = (base: string) =>
    closeResult(base).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore);
  return Effect.fn("boatTransfer.registerResult")(function* <A extends { bytes?: number }, E>(
    /** Without `bytes` there is nothing to fetch. */
    prepare: (folder: string, repository: string) => Effect.Effect<A, E>,
  ) {
    const tryId = `result-${NodeCrypto.randomUUID()}`;
    const token = NodeCrypto.randomBytes(32).toString("hex");
    const hash = NodeCrypto.createHash("sha256").update(token).digest("hex");
    const base = path.join(folder, tryId);
    yield* fs.makeDirectory(folder, { recursive: true });
    const registration = yield* encodeRegistration({ direction: "serve", hash, maxBytes: 0 });
    // Counts as a request, so that the VM stays awake however long it takes.
    requests++;
    const prepared = yield* prepare(folder, base + ".git").pipe(
      Effect.tap(({ bytes }) =>
        bytes === undefined ? Effect.void : fs.writeFileString(base + ".json", registration),
      ),
      Effect.onError(() => close(base)),
      Effect.ensuring(Effect.sync(() => requests--)),
    );
    const { bytes } = prepared;
    return { prepared, served: bytes === undefined ? null : { tryId, token, bytes } };
  });
});

export const isTransferring = Effect.gen(function* () {
  if (requests > 0) return true;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(stateDir, TRANSFERS_FOLDER);
  const now = yield* Clock.currentTimeMillis;
  for (const name of yield* fs.readDirectory(folder)) {
    if (!name.endsWith(".json")) continue;
    const base = path.join(folder, name.slice(0, -5));
    if (now - (yield* lastActivity(base)) < TRANSFER_IDLE_MS) return true;
    if ((yield* registrationOf(base))?.direction === "serve") yield* closeResult(base);
  }
  return false;
}).pipe(Effect.orElseSucceed(() => false));

const settings = {
  "http.receivepack": "true",
  "receive.fsckObjects": "true",
  "receive.denyDeletes": "true",
  "receive.denyNonFastForwards": "true",
  "receive.shallowUpdate": "true",
  "receive.autogc": "false",
  "uploadpack.allowFilter": "true",
  "core.hooksPath": "/dev/null",
  "core.bigFileThreshold": "32m",
  "gc.auto": "0",
};
const hidden = ["refs", "!refs/t3b"];

const locks = Semaphore.makeUnsafe(1);

// A local mirror keeps hard links to the objects even if the project repacks or prunes during a push.
const borrowClone = Effect.fn("boatTransfer.borrowClone")(
  function* (staging: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const record = yield* fs
      .readFileString(path.join(stateDir, THREAD_VM_RECORD_FILE))
      .pipe(Effect.flatMap(decodeThreadVmRecord));
    if (record.phase !== "ready" || record.source === "empty" || !record.workspacePath) return;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { PATH } = yield* HostProcess.Environment;
    const code = yield* spawner.exitCode(
      ChildProcess.make(
        "sh",
        [
          "-ec",
          `
dir=$(git -C "$1" rev-parse --absolute-git-dir)
git clone --quiet --mirror --local --template= -- "$dir" borrowed.git
git --git-dir=borrowed.git fsck --connectivity-only --no-dangling
mkdir -p objects/info
echo ../borrowed.git/objects > objects/info/alternates
`,
          "borrow-clone",
          record.workspacePath,
        ],
        {
          cwd: staging,
          extendEnv: false,
          env: {
            ...(PATH && { PATH }),
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_ALLOW_PROTOCOL: "file",
          },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      ),
    );
    if (code !== 0)
      yield* fs.remove(path.join(staging, "borrowed.git"), { recursive: true, force: true });
  },
  Effect.ignore({ log: true }),
);

const openRepository = Effect.fn("boatTransfer.openRepository")(function* (
  repository: string,
  receive: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(repository)) return;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const staging = `${repository}.new`;
  yield* fs.remove(staging, { recursive: true, force: true });
  yield* spawner.exitCode(
    ChildProcess.make("git", ["init", "-q", "--bare", "--template=", staging], { stdin: "ignore" }),
  );
  if (receive) yield* borrowClone(staging);
  yield* fs.rename(staging, repository);
});

/** Git leaves what it received so far when a signal ends it, which can be a GB. */
const removeUnfinished = Effect.fnUntraced(
  function* (repository: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const objects = path.join(repository, "objects");
    if (!(yield* fs.exists(objects))) return;
    for (const name of yield* fs.readDirectory(objects)) {
      if (name.startsWith("tmp_objdir-")) {
        yield* fs.remove(path.join(objects, name), { recursive: true, force: true });
      }
    }
  },
  Effect.ignore({ log: true }),
);

const clean = Effect.fn("boatTransfer.clean")(
  function* (base: string) {
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.exists(base + ".git/refs/t3b/report")) {
      yield* fs.remove(base + ".json", { force: true });
    }
    yield* removeUnfinished(base + ".git");
  },
  Effect.ignore({ log: true }),
);

export const cleanOnStart = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(stateDir, TRANSFERS_FOLDER);
  if (!(yield* fs.exists(folder))) return;
  const now = yield* Clock.currentTimeMillis;
  for (const name of yield* fs.readDirectory(folder)) {
    if (name.startsWith(PACKING_PREFIX)) {
      yield* fs.remove(path.join(folder, name), { recursive: true, force: true });
    }
    if (!name.endsWith(".json")) continue;
    const base = path.join(folder, name.slice(0, -5));
    if (receiving.has(base)) continue;
    const registration = yield* registrationOf(base);
    if (registration?.direction === "serve") {
      if (now - (yield* lastActivity(base)) >= TRANSFER_IDLE_MS) yield* closeResult(base);
      continue;
    }
    if (!registration) continue;
    if (now - (yield* lastActivity(base)) >= TRANSFER_IDLE_MS) {
      yield* fs.remove(base + ".json", { force: true });
      if (!(yield* fs.exists(base + ".git/refs/t3b/report"))) {
        yield* fs.remove(base + ".git", { recursive: true, force: true });
        yield* fs.remove(base + ".bytes", { force: true });
      }
    }
    yield* clean(base);
  }
}).pipe(Effect.ignore({ log: true }));

// A Git-only sender can ask ls-remote for its limit without getting fetch access.
function limitAdvertisement(bytes: number, fullHistory = false) {
  const packet = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line;
  return HttpServerResponse.text(
    packet("# service=git-upload-pack\n") +
      "0000" +
      packet("1".repeat(40) + " refs/t3b-limit/" + bytes + "\n") +
      (fullHistory ? packet("1".repeat(40) + " refs/t3b-full-history\n") : "") +
      "0000",
    {
      contentType: "application/x-git-upload-pack-advertisement",
      headers: { "cache-control": "no-store" },
    },
  );
}

const HEADER_END = "\r\n\r\n";

/** The head that `git http-backend` prints before its body. */
const splitHead = Effect.fnUntraced(function* <E>(output: Stream.Stream<Uint8Array, E>) {
  const scope = yield* Effect.scope;
  const pull = yield* Stream.toPull(output).pipe(Effect.provideService(Scope.Scope, scope));
  let start = Buffer.alloc(0);
  let at = -1;
  while (at < 0 && start.length < 64 * 1024) {
    start = Buffer.concat([start, ...(yield* pull)]);
    at = start.indexOf(HEADER_END);
  }
  const headers = Object.fromEntries(
    start
      .subarray(0, at)
      .toString("latin1")
      .split("\r\n")
      .map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()] as const;
      }),
  );
  const { status = "200", ...others } = headers;
  return {
    status: Number.parseInt(status),
    headers: others,
    body: Stream.concat(
      Stream.make(new Uint8Array(start.subarray(at + HEADER_END.length))),
      Stream.fromPull(Effect.succeed(pull)),
    ),
  };
});

const refuse = HttpServerResponse.text("Not Found", { status: 404 });

const serve = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const params = yield* HttpRouter.params;
  const url = new URL(request.url, "http://t3");
  const id = params.id ?? "";
  const action = params["*"] ?? "";
  const limit = action === "limit/info/refs";
  const done = action === "done/info/refs";
  const discovery = action === "info/refs" || limit || done;
  const service = discovery ? url.searchParams.get("service") : action;
  if (
    !TransferIdPattern.test(id) ||
    !isService(service) ||
    request.method !== (discovery ? "GET" : "POST") ||
    ((limit || done) && service !== "git-upload-pack")
  )
    return refuse;
  const token = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!token) return refuse;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(stateDir, TRANSFERS_FOLDER);
  const base = path.join(folder, id);
  const repository = base + ".git";
  const registration = yield* registrationOf(base);
  if (
    registration === null ||
    registration.direction !== (limit ? "receive" : SERVICES[service]) ||
    !NodeCrypto.timingSafeEqual(
      Buffer.from(registration.hash, "hex"),
      NodeCrypto.createHash("sha256").update(token).digest(),
    ) ||
    (yield* Clock.currentTimeMillis) - (yield* lastActivity(base)) >= TRANSFER_IDLE_MS ||
    (registration.direction === "receive" && (yield* fs.exists(repository + "/refs/t3b/report")))
  )
    return refuse;
  if (limit) return limitAdvertisement(registration.maxBytes, registration.fullHistory);
  if (done) {
    yield* closeResult(base);
    return limitAdvertisement(0);
  }

  const push = !discovery && service === "git-receive-pack";
  if (push) {
    // Git can start the pack while the server is still cleaning up its probe request.
    const entry = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const entry = receiving.get(base) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
        entry.users++;
        receiving.set(base, entry);
        return entry;
      }),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) receiving.delete(base);
        }),
    );
    yield* entry.lock.takeScoped(1);
  }
  let bytes = 0;
  let written = 0;
  let lastWrite = 0;
  const progress = Effect.suspend(() => {
    if (bytes === written) return Effect.void;
    written = bytes;
    return fs.writeFileString(base + ".bytes", String(bytes)).pipe(Effect.ignore);
  });
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      requests++;
    }),
    () =>
      Effect.gen(function* () {
        if (push || registration.direction === "serve") yield* progress;
        if (push) {
          yield* clean(base);
        }
        requests--;
      }),
  );
  if (push) {
    if (!(yield* fs.exists(base + ".json")) || (yield* fs.exists(repository + "/refs/t3b/report")))
      return refuse;
    yield* removeUnfinished(repository);
    bytes = written = yield* fs.readFileString(base + ".bytes").pipe(
      Effect.map(Number),
      Effect.orElseSucceed(() => 0),
    );
  }
  yield* locks.withPermits(1)(openRepository(repository, registration.direction === "receive"));
  const disk = yield* Effect.promise(() => NodeFSP.statfs(folder));
  const room = Math.floor((disk.bavail - disk.blocks / 10) * disk.bsize);
  const config = [
    ...Object.entries(settings),
    // A sender behind GitHub may know none of the clone's current branch tips.
    ...(registration.direction === "receive"
      ? [
          [
            "core.alternateRefsCommand",
            `sh -c 'git --git-dir="$1" rev-list --all --max-count=5000' sh`,
          ] as const,
        ]
      : []),
    ...(registration.direction === "serve" ? ["refs", "!refs/t3b/result"] : hidden).map(
      (ref) => ["transfer.hideRefs", ref] as const,
    ),
    ["receive.maxInputSize", String(Math.max(1, room))] as const,
  ];

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const { PATH, HOME } = yield* HostProcess.Environment;
  const header = (name: string, variable: string) => {
    const value = request.headers[name];
    return value === undefined ? {} : { [variable]: value };
  };
  const child = yield* spawner.spawn(
    ChildProcess.make("git", ["http-backend"], {
      extendEnv: false,
      env: {
        ...(PATH === undefined ? {} : { PATH }),
        ...(HOME === undefined ? {} : { HOME }),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: folder,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${id}.git/${action}`,
        QUERY_STRING: discovery ? `service=${service}` : "",
        REQUEST_METHOD: request.method,
        REMOTE_USER: "t3",
        REMOTE_ADDR: "",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        ...header("content-length", "CONTENT_LENGTH"),
        ...header("content-encoding", "HTTP_CONTENT_ENCODING"),
        ...header("git-protocol", "GIT_PROTOCOL"),
        GIT_CONFIG_COUNT: String(config.length),
        ...Object.fromEntries(
          config.flatMap(([key, value], index) => [
            [`GIT_CONFIG_KEY_${index}`, key],
            [`GIT_CONFIG_VALUE_${index}`, value],
          ]),
        ),
      },
      stdin: {
        stream:
          request.method === "POST"
            ? Stream.fromPull(
                Effect.suspend(() => {
                  allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
                  return Stream.toPull(
                    request.stream.pipe(
                      Stream.tap((chunk) =>
                        Effect.gen(function* () {
                          if (!push) return;
                          bytes += chunk.byteLength;
                          const now = yield* Clock.currentTimeMillis;
                          if (now - lastWrite >= 1000) {
                            lastWrite = now;
                            yield* progress;
                          }
                        }),
                      ),
                      Stream.mapError((cause) =>
                        PlatformError.systemError({
                          _tag: "UnexpectedEof",
                          module: "ChildProcess",
                          method: "stdin",
                          cause,
                        }),
                      ),
                    ),
                  );
                }).pipe(Effect.provideService(Scope.Scope, scope)),
              )
            : Stream.empty,
      },
      stderr: "inherit",
      forceKillAfter: "5 seconds",
    }),
  );
  const answer = yield* splitHead(child.stdout);
  const { "content-type": contentType = "application/octet-stream", ...headers } = answer.headers;
  const body =
    registration.direction === "receive"
      ? answer.body
      : answer.body.pipe(
          Stream.tap((chunk) =>
            Effect.gen(function* () {
              bytes += chunk.byteLength;
              const now = yield* Clock.currentTimeMillis;
              if (now - lastWrite >= 1000) {
                lastWrite = now;
                yield* progress;
              }
            }),
          ),
        );
  return HttpServerResponse.stream(body, {
    status: answer.status,
    contentType,
    headers: { ...headers, "cache-control": "no-store" },
  });
});

export const layerRoute = HttpRouter.addAll([
  HttpRouter.route("GET", `${TRANSFER_PATH}/:id/*`, serve),
  HttpRouter.route("POST", `${TRANSFER_PATH}/:id/*`, serve),
]);
