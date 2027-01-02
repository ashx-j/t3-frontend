// Boat's HTTP API (https://docs.boat.dev/api/v1.md), reduced to the calls and fields cloud threads
// use. Errors carry Boat's error code and never a cause: the HTTP client's errors hold the request,
// with the key in its headers and variables in its body, and a decode error quotes the answer.
import { BoatApiKey, BoatKeyAction, type BoatProblem } from "@t3tools/contracts/boat/account";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";

const DEFAULT_BASE_URL = "https://boat.dev/api/v1";
const REQUEST_TIMEOUT = Duration.seconds(30);
/** Boat holds a command for up to 60 seconds while the sandbox starts, then runs it. */
const COMMAND_START_ALLOWANCE_SECONDS = 75;
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 30;
const MAX_TRIES = 3;
/** A longer wait that Boat asks for goes to the caller, who can show it. */
const MAX_RETRY_WAIT_SECONDS = 10;
const LIST_PAGE_SIZE = "200";

const BoatOperation = Schema.Literals([
  "limits",
  "getSandbox",
  "listSandboxes",
  "createSandbox",
  "forkSandbox",
  "hostPort",
  "resumeSandbox",
  "stopSandbox",
  "getStop",
  "updateSandbox",
  "deleteSandbox",
  "runCommand",
  "latestSnapshot",
  "readSnapshotFile",
]);
type BoatOperation = typeof BoatOperation.Type;

const OPERATION_ACTIONS: Readonly<Record<BoatOperation, ReadonlyArray<BoatKeyAction>>> = {
  limits: ["account.read"],
  getSandbox: ["sandbox.read"],
  listSandboxes: ["sandbox.read"],
  createSandbox: ["sandbox.create"],
  forkSandbox: ["sandbox.create", "sandbox.fork"],
  hostPort: ["host"],
  resumeSandbox: ["sandbox.resume"],
  stopSandbox: ["sandbox.stop"],
  getStop: ["sandbox.read"],
  updateSandbox: ["sandbox.update"],
  deleteSandbox: ["sandbox.delete-own"],
  runCommand: ["exec"],
  latestSnapshot: ["snapshot.read"],
  readSnapshotFile: ["snapshot.read"],
};

const boatCode = Schema.NullOr(Schema.String);
const retryAfterSeconds = Schema.NullOr(Schema.Number);

export class BoatKeyMissingError extends Schema.TaggedError<BoatKeyMissingError>()(
  "BoatKeyMissingError",
  {},
) {
  override get message(): string {
    return "No Boat API key is saved.";
  }
}

export class BoatKeyUnreadableError extends Schema.TaggedError<BoatKeyUnreadableError>()(
  "BoatKeyUnreadableError",
  { cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return "The saved Boat API key could not be read.";
  }
}

export class BoatKeyRefusedError extends Schema.TaggedError<BoatKeyRefusedError>()(
  "BoatKeyRefusedError",
  { operation: BoatOperation, code: boatCode },
) {
  override get message(): string {
    return "Boat refused the API key. It is wrong, revoked or expired.";
  }
}

export class BoatKeyNotAllowedError extends Schema.TaggedError<BoatKeyNotAllowedError>()(
  "BoatKeyNotAllowedError",
  {
    operation: BoatOperation,
    code: boatCode,
    /** What the call needs; Boat does not say which of them the key lacks. Empty for another 403. */
    actions: Schema.Array(BoatKeyAction),
  },
) {
  override get message(): string {
    return this.actions.length > 0
      ? `The Boat API key lacks an action that ${this.operation} needs: ${this.actions.join(", ")}.`
      : `Boat does not allow this API key to run ${this.operation} here (${this.code ?? "no code"}).`;
  }
}

/** Out of compute, no plan, or a plan without what was asked for. */
export class BoatPaymentRequiredError extends Schema.TaggedError<BoatPaymentRequiredError>()(
  "BoatPaymentRequiredError",
  { operation: BoatOperation, code: boatCode },
) {
  override get message(): string {
    return "The Boat account is out of compute, or its plan does not cover this.";
  }
}

/** A start limit, the limit on running sandboxes, or the request rate. `code` tells which. */
export class BoatLimitReachedError extends Schema.TaggedError<BoatLimitReachedError>()(
  "BoatLimitReachedError",
  { operation: BoatOperation, code: boatCode, retryAfterSeconds },
) {
  override get message(): string {
    return this.retryAfterSeconds === null
      ? "The Boat account has reached a limit."
      : `The Boat account has reached a limit. Try again in ${this.retryAfterSeconds} seconds.`;
  }
}

export class BoatNotFoundError extends Schema.TaggedError<BoatNotFoundError>()(
  "BoatNotFoundError",
  { operation: BoatOperation, code: boatCode },
) {
  override get message(): string {
    return "Boat does not have this, or this account cannot see it.";
  }
}

/** The sandbox's state or an idempotency key rules the call out for now. `code` tells why. */
export class BoatConflictError extends Schema.TaggedError<BoatConflictError>()(
  "BoatConflictError",
  { operation: BoatOperation, code: boatCode, retryAfterSeconds },
) {
  override get message(): string {
    return `Boat could not run ${this.operation} in the sandbox's current state (${this.code ?? "no code"}).`;
  }
}

/** No answer, or a 5xx. The call may have run all the same. `status` is null without an answer. */
export class BoatUnavailableError extends Schema.TaggedError<BoatUnavailableError>()(
  "BoatUnavailableError",
  {
    operation: BoatOperation,
    status: Schema.NullOr(Schema.Number),
    code: boatCode,
    retryAfterSeconds,
  },
) {
  override get message(): string {
    return this.status === null
      ? "Boat did not answer."
      : `Boat answered with an error (HTTP ${this.status}).`;
  }
}

/** Any other 4xx: this server sent something that Boat does not accept. */
export class BoatRequestRejectedError extends Schema.TaggedError<BoatRequestRejectedError>()(
  "BoatRequestRejectedError",
  { operation: BoatOperation, status: Schema.Number, code: boatCode },
) {
  override get message(): string {
    return `Boat rejected the request (HTTP ${this.status}, ${this.code ?? "no code"}).`;
  }
}

export class BoatAnswerInvalidError extends Schema.TaggedError<BoatAnswerInvalidError>()(
  "BoatAnswerInvalidError",
  { operation: BoatOperation },
) {
  override get message(): string {
    return "Boat sent an answer that this version of T3 Code cannot read.";
  }
}

export type BoatApiError =
  | BoatKeyMissingError
  | BoatKeyUnreadableError
  | BoatKeyRefusedError
  | BoatKeyNotAllowedError
  | BoatPaymentRequiredError
  | BoatLimitReachedError
  | BoatNotFoundError
  | BoatConflictError
  | BoatUnavailableError
  | BoatRequestRejectedError
  | BoatAnswerInvalidError;

/** What a client may learn of a failed call. */
export function boatProblem(error: BoatApiError): BoatProblem {
  switch (error._tag) {
    case "BoatKeyMissingError":
      return { reason: "key-missing" };
    case "BoatKeyUnreadableError":
      return { reason: "key-unreadable" };
    case "BoatKeyRefusedError":
      return { reason: "key-refused" };
    case "BoatKeyNotAllowedError":
      return { reason: "key-not-allowed", actions: error.actions };
    case "BoatPaymentRequiredError":
      return { reason: "payment-required" };
    case "BoatLimitReachedError":
      if (error.code === "limit_reached") return { reason: "too-many-running" };
      return { reason: "limit-reached", retryAfterSeconds: error.retryAfterSeconds };
    case "BoatUnavailableError":
      return { reason: "unreachable" };
    case "BoatNotFoundError":
    case "BoatConflictError":
    case "BoatRequestRejectedError":
    case "BoatAnswerInvalidError":
      return { reason: "unexpected-answer" };
  }
}

const nullable = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefault(Effect.succeed(null)));

const BoatLimits = Schema.Struct({
  canStart: Schema.Boolean,
  activeSandboxes: Schema.Number,
  maxActiveSandboxes: Schema.Number,
  unlimited: nullable(Schema.Boolean),
  sandboxPlanKey: nullable(Schema.String),
  sandboxPlanDollars: nullable(Schema.Number),
  /** How many seconds of a `default` VM a dollar buys. */
  creditSecondsPerDollar: Schema.Number.check(Schema.isGreaterThan(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(100_000)),
  ),
  /** In hours of a `default` VM, whatever size the account uses. */
  planIncluded: nullable(
    Schema.Struct({ vmHours: Schema.Number, vmHoursRemaining: Schema.Number }),
  ),
  trialComputeCapSeconds: nullable(Schema.Number),
  trialComputeUsedSeconds: nullable(Schema.Number),
  startBlockedReason: nullable(Schema.String),
  blockedReason: nullable(Schema.String),
  startWindowFull: nullable(Schema.Struct({ message: nullable(Schema.String) })),
});
export type BoatLimits = typeof BoatLimits.Type;

const BoatSandbox = Schema.Struct({
  id: Schema.String,
  name: nullable(Schema.String),
  /** `ready`, `idle` and `running` accept commands. `archived` is stopped. Boat may add states. */
  state: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** The public address of the sandbox. Null while it is stopped. */
  url: nullable(Schema.String),
  /** The name in that address, which a stopped sandbox keeps. */
  subdomain: nullable(Schema.String),
  /** When Boat stops the sandbox by itself, as an ISO time. */
  archiveAfter: nullable(Schema.String),
  /** When it last stopped, by any cause. Null while it is not stopped. */
  stoppedAt: nullable(Schema.String),
  /** When the newest snapshot was complete. A resume goes back to it. */
  snapshotCompletedAt: nullable(Schema.String),
  /** Set once Boat has deleted the disk of a stopped sandbox, which can then never start again. */
  dataExpiredAt: nullable(Schema.String),
  /** The earliest time at which Boat deletes the disk of a stopped sandbox. Only `listSandboxes` asks. */
  dataExpiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Why the sandbox stopped or failed. */
  error: nullable(Schema.String),
  /** The last stop: `pending`, `failing`, `completed`, `superseded` by a resume, or `failed`. */
  stop: nullable(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      /** Boat stopped it without saving what came after its last snapshot. */
      forced: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** What this account may do with it: `owner`, or less for a teammate's sandbox. */
  access: nullable(Schema.String),
  /** The name of the Boat environment that its variables and sign-ins come from. */
  environment: nullable(Schema.String),
  environmentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  environmentVersion: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /**
   * The names of the variables it was created or forked with. Unlike the labels, a VM cannot change
   * them. The starter can replace them on resume.
   */
  variables: nullable(Schema.Array(Schema.String)),
});
export type BoatSandbox = typeof BoatSandbox.Type;

/** Boat tries a failing stop again for 5 minutes, and then it is `failed`. */
export const isStopRunning = ({ status }: { readonly status: string }) =>
  status === "pending" || status === "failing";

const BoatStop = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  forced: Schema.optionalKey(Schema.Boolean),
  /** By Boat's clock. The stop inside a sandbox has it only while the stop runs. */
  requestedAt: nullable(Schema.String),
});
export type BoatStop = typeof BoatStop.Type;

const BoatSnapshot = Schema.Struct({ id: Schema.String, createdAt: Schema.String });
export type BoatSnapshot = typeof BoatSnapshot.Type;

const SandboxAnswer = Schema.Struct({ sandbox: BoatSandbox });
const CreatedAnswer = Schema.Struct({ sandbox: Schema.Struct({ id: Schema.String }) });
const ForkedAnswer = Schema.Struct({ id: Schema.String });
const ListAnswer = Schema.Struct({
  sandboxes: Schema.Array(BoatSandbox),
  pageInfo: nullable(
    Schema.Struct({ nextCursor: nullable(Schema.String), hasMore: Schema.Boolean }),
  ),
});
const CommandAnswer = Schema.Struct({
  stdout: Schema.String,
  stderr: Schema.String,
  /** Null when a signal or the timeout ended the command. */
  exitCode: Schema.NullOr(Schema.Number),
  timedOut: Schema.Boolean,
});
export type BoatCommandResult = typeof CommandAnswer.Type;

const StopAnswer = Schema.Struct({ stop: BoatStop });
const LatestSnapshotAnswer = Schema.Struct({ snapshot: Schema.NullOr(BoatSnapshot) });

const decodeLimits = Schema.decodeUnknownEffect(BoatLimits);
const decodeSandbox = Schema.decodeUnknownEffect(SandboxAnswer);
const decodeCreated = Schema.decodeUnknownEffect(CreatedAnswer);
const decodeForked = Schema.decodeUnknownEffect(ForkedAnswer);
const decodeList = Schema.decodeUnknownEffect(ListAnswer);
const decodeCommand = Schema.decodeUnknownEffect(CommandAnswer);
const decodeStop = Schema.decodeUnknownEffect(StopAnswer);
const decodeLatestSnapshot = Schema.decodeUnknownEffect(LatestSnapshotAnswer);

export type BoatSandboxSize = "small" | "default" | "large" | "xlarge";

interface NewBoatSandbox {
  /** Variables for the sandbox, on top of the ones the account gives every sandbox. */
  readonly env?: Readonly<Record<string, string>>;
  readonly labels?: Readonly<Record<string, string>>;
  readonly size?: BoatSandboxSize;
  /** Time until Boat stops the sandbox by itself; `null` for never. Boat's default is an hour. */
  readonly ttlSeconds?: number | null;
  /** The same key and input give the same sandbox for 24 hours, so a caller can repeat the call. */
  readonly idempotencyKey: string;
}

export class BoatApi extends Context.Service<
  BoatApi,
  {
    /** Reads the account's limits with the saved key, or with `apiKey`, which it does not save. */
    readonly limits: (apiKey?: SettingsSecretValue) => Effect.Effect<BoatLimits, BoatApiError>;
    readonly getSandbox: (
      sandboxId: string,
      include?: "variables",
    ) => Effect.Effect<BoatSandbox, BoatApiError>;
    /** Every sandbox of this person that has all of `labels`, stopped ones too, newest first. */
    readonly listSandboxes: (
      labels: Readonly<Record<string, string>>,
      include?: "environmentId",
    ) => Effect.Effect<ReadonlyArray<BoatSandbox>, BoatApiError>;
    /** Returns while the sandbox still starts; poll `getSandbox` for its state. */
    readonly createSandbox: (
      input: NewBoatSandbox & { readonly name?: string },
    ) => Effect.Effect<{ readonly id: string }, BoatApiError>;
    /** Like `createSandbox`, with the source's disk. A fork takes no labels from its source. */
    readonly forkSandbox: (
      input: NewBoatSandbox & {
        readonly sourceId: string;
        /** Names the Boat environment to get its current version. A fork otherwise gets its source's. */
        readonly environment?: string;
      },
    ) => Effect.Effect<{ readonly id: string }, BoatApiError>;
    readonly hostPort: (sandboxId: string, port: number) => Effect.Effect<void, BoatApiError>;
    readonly resumeSandbox: (input: {
      readonly sandboxId: string;
      /** Without it the sandbox keeps the auto-stop length it had. */
      readonly ttlSeconds?: number | null;
    }) => Effect.Effect<void, BoatApiError>;
    /** Returns while Boat still saves the disk. Stopping a stopped sandbox succeeds. */
    readonly stopSandbox: (input: {
      readonly sandboxId: string;
      /** Saves every file as it is on disk, which a database needs. Later stops stay exact. */
      readonly exact?: boolean;
      /** Off for a VM that stops itself: a call that the stop cut off would run after the wake. */
      readonly retry?: boolean;
    }) => Effect.Effect<void, BoatApiError>;
    /** One stop of the sandbox, also after it ended. */
    readonly getStop: (input: {
      readonly sandboxId: string;
      readonly stopId: string;
    }) => Effect.Effect<BoatStop, BoatApiError>;
    readonly updateSandbox: (input: {
      readonly sandboxId: string;
      readonly name?: string;
      /** Replaces all labels. */
      readonly labels?: Readonly<Record<string, string>>;
      /** Moves the auto-stop to this long from now. */
      readonly ttlSeconds?: number | null;
      /** Leaves an auto-stop that is already later. */
      readonly extendOnly?: boolean;
    }) => Effect.Effect<void, BoatApiError>;
    /** Deletes the sandbox and its disk for good. The key may delete only what it created. */
    readonly deleteSandbox: (sandboxId: string) => Effect.Effect<void, BoatApiError>;
    /** Waits for the command. One that fails or times out is a result, not an error. */
    readonly runCommand: (input: {
      readonly sandboxId: string;
      readonly command: string;
      /** For this command only; Boat keeps them out of its command history, unlike `command`. */
      readonly env?: Readonly<Record<string, string>>;
      /** Up to 5 MB, which Boat keeps out of its command history too. */
      readonly stdin?: string;
      /** At most 600; 30 by default. */
      readonly timeoutSeconds?: number;
    }) => Effect.Effect<BoatCommandResult, BoatApiError>;
    /**
     * The newest finished snapshot of the disk, or null. Boat takes one each minute and one at a
     * stop. It can be older than the last stop, if Boat could not save that one.
     */
    readonly latestSnapshot: (
      sandboxId: string,
    ) => Effect.Effect<BoatSnapshot | null, BoatApiError>;
    /**
     * A file's bytes, without contacting the sandbox. `path` is relative to the home folder. The
     * connection can end early without an error, so check the size.
     */
    readonly readSnapshotFile: (input: {
      readonly snapshotId: string;
      readonly path: string;
    }) => Stream.Stream<Uint8Array, BoatApiError>;
  }
>()("t3/boat/BoatApi") {}

/** 403 and 429 codes that a payment or a bigger plan resolves, and nothing else does. */
const PAYMENT_CODES: ReadonlySet<string> = new Set([
  "billing_required",
  "machine_class_plan_required",
  "org_suspended",
  "plan_required",
  "team_member_cap_reached",
  "trial_blocked",
  "trial_compute_limit_reached",
  "trial_machine_class_not_allowed",
]);

/** Boat starts nothing when it answers with one of these, so any call can be sent again. */
const NOT_RUN_CODES: ReadonlySet<string> = new Set([
  "idempotency_in_progress",
  "no_ready_machine",
  "service_unavailable",
]);

/** Boat's codes are words with underscores. Anything else could be an echoed secret. */
const isCode = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && /^[a-z]+(_[a-z]+)*$/.test(value);

interface CallFailure {
  readonly error: BoatApiError;
  readonly retry: boolean;
}

/** Sorts an error answer. Boat puts the code and the wait at the top level or under `error`. */
function boatFailure(
  operation: BoatOperation,
  status: number,
  body: unknown,
  retryAfterHeader: string | undefined,
  repeatable: boolean,
): CallFailure {
  const top = Predicate.isObject(body) ? (body as Record<string, unknown>) : {};
  const nested = Predicate.isObject(top.error) ? (top.error as Record<string, unknown>) : {};
  const details = Predicate.isObject(nested.details)
    ? (nested.details as Record<string, unknown>)
    : {};
  const code = [top.code, nested.code, top.error].find(isCode) ?? null;
  const wait = [
    retryAfterHeader === undefined ? undefined : Number(retryAfterHeader),
    ...[top, nested, details].flatMap((from) => [from.retryAfterSeconds, from.retryAfter]),
  ].find((value): value is number => typeof value === "number" && value >= 0);
  const retryAfterSeconds = wait ?? null;
  const notRun = details.retryable === true || (code !== null && NOT_RUN_CODES.has(code));

  if (status === 401 || code === "api_key_expired") {
    return { error: new BoatKeyRefusedError({ operation, code }), retry: false };
  }
  if (status === 402 || (code !== null && PAYMENT_CODES.has(code))) {
    return { error: new BoatPaymentRequiredError({ operation, code }), retry: false };
  }
  if (status === 403) {
    const actions = code === "api_key_action_forbidden" ? OPERATION_ACTIONS[operation] : [];
    return { error: new BoatKeyNotAllowedError({ operation, code, actions }), retry: false };
  }
  if (status === 404) return { error: new BoatNotFoundError({ operation, code }), retry: false };
  if (status === 409) {
    return { error: new BoatConflictError({ operation, code, retryAfterSeconds }), retry: notRun };
  }
  if (status === 429) {
    return {
      error: new BoatLimitReachedError({ operation, code, retryAfterSeconds }),
      retry: false,
    };
  }
  if (status >= 500) {
    return {
      error: new BoatUnavailableError({ operation, status, code, retryAfterSeconds }),
      retry: repeatable || notRun,
    };
  }
  return { error: new BoatRequestRejectedError({ operation, status, code }), retry: false };
}

interface BoatCall<A> {
  readonly operation: BoatOperation;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly decode: (answer: unknown) => Effect.Effect<A, Schema.SchemaError>;
  /** Whether sending it twice does no more than sending it once. */
  readonly repeatable: boolean;
  readonly timeout?: Duration.Duration;
  /** Used in place of the saved key. */
  readonly apiKey?: SettingsSecretValue | undefined;
  /** Asks the key's secret provider again, which can prompt the user. Otherwise a held read serves. */
  readonly freshKey?: boolean;
}

const isApiKey = Schema.is(BoatApiKey);

/** `readKey` runs for each call, so a key that changes is picked up. */
export const make = Effect.fnUntraced(function* (
  readKey: (
    call: Pick<BoatCall<unknown>, "apiKey" | "freshKey">,
  ) => Effect.Effect<Redacted.Redacted, BoatKeyMissingError | BoatKeyUnreadableError>,
) {
  const http = yield* HttpClient.HttpClient;
  const override = yield* Config.String("T3CODE_BOAT_API_URL").pipe(Config.option);
  const baseUrl = Option.getOrElse(override, () => DEFAULT_BASE_URL).replace(/\/+$/, "");

  const noAnswer = (operation: BoatOperation) =>
    new BoatUnavailableError({ operation, status: null, code: null, retryAfterSeconds: null });
  const json = (response: HttpClientResponse.HttpClientResponse) =>
    response.json.pipe(Effect.orElseSucceed(() => undefined));

  const attempt = Effect.fnUntraced(function* <A>(
    call: BoatCall<A>,
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.fn.Return<A, CallFailure> {
    const unanswered = (): CallFailure => ({
      error: noAnswer(call.operation),
      retry: call.repeatable,
    });
    const { response, body } = yield* http.execute(request).pipe(
      Effect.flatMap((response) => Effect.map(json(response), (body) => ({ response, body }))),
      Effect.mapError(unanswered),
      Effect.timeoutOrElse({
        duration: call.timeout ?? REQUEST_TIMEOUT,
        orElse: () => Effect.fail(unanswered()),
      }),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* Effect.fail(
        boatFailure(
          call.operation,
          response.status,
          body,
          response.headers["retry-after"],
          call.repeatable,
        ),
      );
    }
    return yield* call.decode(body).pipe(
      Effect.mapError(() => ({
        error: new BoatAnswerInvalidError({ operation: call.operation }),
        retry: false,
      })),
    );
  });

  const send = Effect.fnUntraced(
    function* <A>(call: BoatCall<A>): Effect.fn.Return<A, BoatApiError> {
      const key = yield* readKey(call);
      const request = HttpClientRequest.make(call.method)(`${baseUrl}${call.path}`).pipe(
        HttpClientRequest.setUrlParams(call.query ?? []),
        HttpClientRequest.setHeaders(call.headers ?? {}),
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.acceptJson,
        call.body === undefined
          ? (request) => request
          : HttpClientRequest.bodyJsonUnsafe(call.body),
      );
      for (let tries = 1; ; tries++) {
        const result = yield* Effect.result(attempt(call, request));
        if (Result.isSuccess(result)) return result.success;
        const { error, retry } = result.failure;
        const wait =
          "retryAfterSeconds" in error && error.retryAfterSeconds !== null
            ? error.retryAfterSeconds
            : 2 ** (tries - 1);
        if (!retry || tries === MAX_TRIES || wait > MAX_RETRY_WAIT_SECONDS) return yield* error;
        yield* Effect.sleep(Duration.seconds(wait));
      }
      // A redirect would send the key to another address. The service's own spans name the operation.
    },
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );

  /** Tries once, because only the caller knows what it did with the first bytes. */
  const openSnapshotFile = Effect.fnUntraced(function* (snapshotId: string, path: string) {
    const operation = "readSnapshotFile";
    const unanswered = () => noAnswer(operation);
    const request = HttpClientRequest.get(
      `${baseUrl}/snapshots/${encodeURIComponent(snapshotId)}/files`,
    ).pipe(
      HttpClientRequest.setUrlParams([["path", path]]),
      HttpClientRequest.bearerToken(yield* readKey({})),
    );
    const orUnanswered = Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () => Effect.fail(unanswered()),
    });
    const response = yield* HttpClient.withScope(http)
      .execute(request)
      .pipe(Effect.mapError(unanswered), orUnanswered);
    if (response.status !== 200) {
      const body = yield* json(response).pipe(orUnanswered);
      const { headers, status } = response;
      return yield* boatFailure(operation, status, body, headers["retry-after"], false).error;
    }
    return response.stream.pipe(
      Stream.mapError(unanswered),
      Stream.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Stream.fail(unanswered()),
      }),
    );
  });

  const sandboxPath = (sandboxId: string, rest = "") =>
    `/sandboxes/${encodeURIComponent(sandboxId)}${rest}`;
  const newSandboxBody = ({ env, labels, size, ttlSeconds }: NewBoatSandbox) => ({
    env,
    labels,
    type: size,
    ttlSeconds,
  });

  return BoatApi.of({
    limits: Effect.fn("BoatApi.limits")(function* (apiKey) {
      return yield* send({
        operation: "limits",
        method: "GET",
        path: "/limits",
        decode: decodeLimits,
        repeatable: true,
        apiKey,
        freshKey: true,
      });
    }),
    getSandbox: Effect.fn("BoatApi.getSandbox")(function* (sandboxId, include) {
      const { sandbox } = yield* send({
        operation: "getSandbox",
        method: "GET",
        path: sandboxPath(sandboxId),
        ...(include && { query: [["include", include] as const] }),
        decode: decodeSandbox,
        repeatable: true,
      });
      return sandbox;
    }),
    listSandboxes: Effect.fn("BoatApi.listSandboxes")(function* (labels, include) {
      const filter = Object.entries(labels).map(
        ([key, value]) => ["label", `${key}=${value}`] as const,
      );
      const sandboxes: Array<BoatSandbox> = [];
      let cursor: string | null = null;
      do {
        const page: typeof ListAnswer.Type = yield* send({
          operation: "listSandboxes",
          method: "GET",
          path: "/sandboxes",
          query: [
            ["limit", LIST_PAGE_SIZE],
            ["include", include ? `variables,dataExpiresAt,${include}` : "variables,dataExpiresAt"],
            ...filter,
            ...(cursor === null ? [] : [["cursor", cursor] as const]),
          ],
          decode: decodeList,
          repeatable: true,
        });
        // In an organization the list also holds the sandboxes of teammates.
        sandboxes.push(
          ...page.sandboxes.filter(({ access }) => access === null || access === "owner"),
        );
        const next: string | null = page.pageInfo?.hasMore ? page.pageInfo.nextCursor : null;
        cursor = next === cursor ? null : next;
      } while (cursor !== null);
      return sandboxes;
    }),
    createSandbox: Effect.fn("BoatApi.createSandbox")(function* (input) {
      const { sandbox } = yield* send({
        operation: "createSandbox",
        method: "POST",
        path: "/sandboxes",
        headers: { "Idempotency-Key": input.idempotencyKey },
        body: { ...newSandboxBody(input), name: input.name },
        decode: decodeCreated,
        repeatable: true,
      });
      return sandbox;
    }),
    forkSandbox: Effect.fn("BoatApi.forkSandbox")(function* (input) {
      return yield* send({
        operation: "forkSandbox",
        method: "POST",
        path: sandboxPath(input.sourceId, "/fork"),
        headers: { "Idempotency-Key": input.idempotencyKey },
        body: { ...newSandboxBody(input), environment: input.environment },
        decode: decodeForked,
        repeatable: true,
      });
    }),
    hostPort: Effect.fn("BoatApi.hostPort")(function* (sandboxId, port) {
      yield* send({
        operation: "hostPort",
        method: "POST",
        path: sandboxPath(sandboxId, "/host"),
        body: { port, public: true },
        decode: Effect.succeed,
        repeatable: true,
      });
    }),
    resumeSandbox: Effect.fn("BoatApi.resumeSandbox")(function* ({ sandboxId, ...options }) {
      yield* send({
        operation: "resumeSandbox",
        method: "POST",
        path: sandboxPath(sandboxId, "/resume"),
        body: options,
        decode: Effect.succeed,
        // It counts as a start and Boat takes no idempotency key for it.
        repeatable: false,
      });
    }),
    stopSandbox: Effect.fn("BoatApi.stopSandbox")(function* ({ sandboxId, exact, retry = true }) {
      yield* send({
        operation: "stopSandbox",
        method: "POST",
        path: sandboxPath(sandboxId, "/stop"),
        body: { exact },
        decode: Effect.succeed,
        repeatable: retry,
      });
    }),
    getStop: Effect.fn("BoatApi.getStop")(function* ({ sandboxId, stopId }) {
      const { stop } = yield* send({
        operation: "getStop",
        method: "GET",
        path: sandboxPath(sandboxId, `/stops/${encodeURIComponent(stopId)}`),
        decode: decodeStop,
        repeatable: true,
      });
      return stop;
    }),
    updateSandbox: Effect.fn("BoatApi.updateSandbox")(function* ({ sandboxId, ...changes }) {
      yield* send({
        operation: "updateSandbox",
        method: "PATCH",
        path: sandboxPath(sandboxId),
        body: changes,
        decode: Effect.succeed,
        repeatable: true,
      });
    }),
    deleteSandbox: Effect.fn("BoatApi.deleteSandbox")(function* (sandboxId) {
      yield* send({
        operation: "deleteSandbox",
        method: "DELETE",
        path: sandboxPath(sandboxId),
        headers: { "X-Ascii-Confirm-Delete": sandboxId },
        decode: Effect.succeed,
        repeatable: true,
      });
    }),
    runCommand: Effect.fn("BoatApi.runCommand")(function* ({ sandboxId, ...input }) {
      const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS;
      return yield* send({
        operation: "runCommand",
        method: "POST",
        path: sandboxPath(sandboxId, "/commands"),
        body: { ...input, timeoutSeconds },
        decode: decodeCommand,
        repeatable: false,
        timeout: Duration.seconds(timeoutSeconds + COMMAND_START_ALLOWANCE_SECONDS),
      });
    }),
    latestSnapshot: Effect.fn("BoatApi.latestSnapshot")(function* (sandboxId) {
      const { snapshot } = yield* send({
        operation: "latestSnapshot",
        method: "GET",
        path: sandboxPath(sandboxId, "/snapshots/latest"),
        decode: decodeLatestSnapshot,
        repeatable: true,
      });
      return snapshot;
    }),
    readSnapshotFile: ({ snapshotId, path }) =>
      Stream.unwrap(openSnapshotFile(snapshotId, path)).pipe(
        Stream.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Stream.provideService(HttpClient.TracerDisabledWhen, () => true),
        Stream.withSpan("BoatApi.readSnapshotFile"),
      ),
  });
});

const makeWithSavedKey = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const readKey = Effect.fn("BoatApi.readKey")(function* ({
    apiKey,
    freshKey,
  }: Pick<BoatCall<unknown>, "apiKey" | "freshKey">) {
    const unreadable = (cause: unknown) => new BoatKeyUnreadableError({ cause });
    const source =
      apiKey ?? (yield* settings.getSettings.pipe(Effect.mapError(unreadable))).boat.apiKey;
    if (!source) return yield* new BoatKeyMissingError();
    if (freshKey && isSecretReference(source)) yield* resolver.invalidate([source]);
    const key = yield* requireSettingsSecret(resolver, source).pipe(Effect.mapError(unreadable));
    // fetch quotes a header value it cannot send in its error.
    if (!isApiKey(key)) return yield* new BoatKeyUnreadableError({});
    return Redacted.make(key);
  });
  return yield* make(readKey);
});

export const layer = Layer.effect(BoatApi, makeWithSavedKey);
