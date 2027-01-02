import * as NodeUtil from "node:util";

import { assert, describe, it } from "@effect/vitest";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";

import * as ServerSettings from "../serverSettings.ts";
import * as BoatAccount from "./BoatAccount.ts";
import * as BoatApi from "./BoatApi.ts";

const KEY = "boat_f1xtureKey";
const VARIABLE = "variable-fixture-value";

type Answer = Response | "no answer";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const failure = (
  status: number,
  code: string,
  details: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  json(
    {
      ok: false,
      type: "sandbox.error",
      status,
      code,
      message: "from Boat",
      error: { code, message: "from Boat", status, details },
      requestId: "req_1",
    },
    status,
    headers,
  );

/** Answers requests in order and repeats the last answer. */
const withBoat = (
  answers: ReadonlyArray<() => Answer>,
  options: { readonly apiKey?: string } = {},
) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const http = HttpClient.make((request) => {
    const answer = answers[Math.min(requests.length, answers.length - 1)]!();
    requests.push(request);
    return answer === "no answer"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, answer));
  });
  const layer = BoatAccount.layer.pipe(
    Layer.provideMerge(BoatApi.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(ServerSettings.layerTest({ boat: { apiKey: options.apiKey ?? KEY } })),
    Layer.provide(
      Layer.succeed(
        SecretResolver.SecretResolver,
        SecretResolver.SecretResolver.of({
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
          label: Effect.succeed,
        }),
      ),
    ),
  );
  return { requests, layer };
};

const fork = {
  sourceId: "bx_source22",
  env: { TASK_TOKEN: VARIABLE },
  idempotencyKey: "fork-1",
} as const;

describe("BoatApi", () => {
  it.effect.each([
    [failure(401, "unauthorized"), "BoatKeyRefusedError", { code: "unauthorized" }],
    [json({ error: "api_key_expired" }, 403), "BoatKeyRefusedError", { code: "api_key_expired" }],
    [
      failure(403, "api_key_action_forbidden"),
      "BoatKeyNotAllowedError",
      { actions: ["sandbox.create", "sandbox.fork"] },
    ],
    [failure(403, "api_key_sandbox_forbidden"), "BoatKeyNotAllowedError", { actions: [] }],
    [failure(402, "billing_required"), "BoatPaymentRequiredError", {}],
    [json({ error: "plan_required" }, 403), "BoatPaymentRequiredError", { code: "plan_required" }],
    [
      failure(429, "trial_compute_limit_reached", {}, { "retry-after": "60" }),
      "BoatPaymentRequiredError",
      {},
    ],
    [
      failure(429, "rate_limited", {}, { "retry-after": "42" }),
      "BoatLimitReachedError",
      { code: "rate_limited", retryAfterSeconds: 42 },
    ],
    [
      json({ code: "limit_reached", retryAfterSeconds: 7 }, 429),
      "BoatLimitReachedError",
      { code: "limit_reached", retryAfterSeconds: 7 },
    ],
    [failure(404, "not_found"), "BoatNotFoundError", {}],
    [
      failure(409, "idempotency_key_reused"),
      "BoatConflictError",
      { code: "idempotency_key_reused" },
    ],
    [
      failure(503, "service_unavailable", { retryAfterSeconds: 120 }),
      "BoatUnavailableError",
      { status: 503, retryAfterSeconds: 120 },
    ],
    [failure(400, "invalid_env"), "BoatRequestRejectedError", { code: "invalid_env" }],
    [json({ ok: true }), "BoatAnswerInvalidError", {}],
    [new Response("<html>", { status: 200 }), "BoatAnswerInvalidError", {}],
  ] as const)("reports %# as its own error", ([answer, tag, fields]) => {
    const boat = withBoat([() => answer]);
    return Effect.gen(function* () {
      const error = yield* (yield* BoatApi.BoatApi).forkSandbox(fork).pipe(Effect.flip);
      assert.equal(error._tag, tag);
      assert.deepInclude({ ...error }, fields);
      assert.lengthOf(boat.requests, 1);
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("asks Boat nothing without a saved key", () => {
    const boat = withBoat([() => json({})], { apiKey: "" });
    return Effect.gen(function* () {
      const error = yield* (yield* BoatApi.BoatApi).getSandbox("bx_1").pipe(Effect.flip);
      assert.equal(error._tag, "BoatKeyMissingError");
      assert.deepEqual(yield* (yield* BoatAccount.BoatAccount).read({}), { status: "no-key" });
      assert.isEmpty(boat.requests);
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("repeats a fork with its idempotency key, at most twice", () => {
    const boat = withBoat([() => "no answer", () => failure(500, "fork_failed")]);
    return Effect.gen(function* () {
      const result = yield* (yield* BoatApi.BoatApi)
        .forkSandbox(fork)
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      assert.deepInclude(
        { ...(yield* Fiber.join(result)) },
        { _tag: "BoatUnavailableError", status: 500 },
      );
      assert.deepEqual(
        boat.requests.map((request) => request.headers["idempotency-key"]),
        ["fork-1", "fork-1", "fork-1"],
      );
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("sends a command again only when Boat says it did not run", () => {
    const finished = { stdout: "hi\n", stderr: "", exitCode: 0, timedOut: false };
    const lost = withBoat([() => failure(504, "sandbox_unresponsive", { retryable: false })]);
    const restoring = withBoat([
      () => failure(409, "sandbox_restoring", { retryable: true, retryAfter: 3 }),
      () => json({ ok: true, type: "command.finished", ...finished }),
    ]);
    const run = Effect.gen(function* () {
      const fiber = yield* (yield* BoatApi.BoatApi)
        .runCommand({ sandboxId: "bx_1", command: "echo hi" })
        .pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(fiber);
    });
    return Effect.gen(function* () {
      assert.equal((yield* run.pipe(Effect.provide(lost.layer)))._tag, "Failure");
      assert.lengthOf(lost.requests, 1);
      const repeated = yield* run.pipe(Effect.provide(restoring.layer));
      assert.deepEqual(repeated._tag === "Success" ? repeated.success : undefined, finished);
    });
  });

  it.effect("lists every page, and reads states and fields it does not know", () => {
    const sandbox = (id: string) => ({ id, state: "hibernating", newField: { a: 1 } });
    const boat = withBoat([
      () => json({ sandboxes: [sandbox("bx_1")], pageInfo: { nextCursor: "c1", hasMore: true } }),
      () => json({ sandboxes: [sandbox("bx_2")], pageInfo: { nextCursor: null, hasMore: false } }),
    ]);
    return Effect.gen(function* () {
      const found = yield* (yield* BoatApi.BoatApi).listSandboxes({ role: "vm", project: "a=b" });
      assert.deepEqual(
        found.map(({ id, state, labels }) => ({ id, state, labels })),
        ["bx_1", "bx_2"].map((id) => ({ id, state: "hibernating", labels: {} })),
      );
      assert.deepEqual(
        boat.requests.map((request) => UrlParams.toString(request.urlParams)),
        [
          "limit=200&include=variables%2CdataExpiresAt&label=role%3Dvm&label=project%3Da%3Db",
          "limit=200&include=variables%2CdataExpiresAt&label=role%3Dvm&label=project%3Da%3Db&cursor=c1",
        ],
      );
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("reads a spare’s pinned environment and rechecks its variables directly", () => {
    const sandbox = {
      id: "bx_spare",
      state: "archived",
      environmentId: "env-1",
      environmentVersion: 4,
      variables: ["MARKER"],
    };
    const boat = withBoat([() => json({ sandboxes: [sandbox] }), () => json({ sandbox })]);
    return Effect.gen(function* () {
      const api = yield* BoatApi.BoatApi;
      const [spare] = yield* api.listSandboxes({ "t3.spare": "MARKER" }, "environmentId");
      assert.strictEqual(spare?.environmentId, "env-1");
      assert.strictEqual(spare?.environmentVersion, 4);
      assert.deepStrictEqual((yield* api.getSandbox("bx_spare", "variables")).variables, [
        "MARKER",
      ]);
      assert.deepStrictEqual(
        boat.requests.map((request) => UrlParams.toString(request.urlParams)),
        [
          "limit=200&include=variables%2CdataExpiresAt%2CenvironmentId&label=t3.spare%3DMARKER",
          "include=variables",
        ],
      );
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("keeps the key and variables out of errors, logs and spans", () => {
    const seen: Array<unknown> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const logger = Logger.make((entry) => {
      seen.push(entry.message, entry.cause);
    });
    // Boat quoting the request back must not carry a secret into an error either.
    const echo = { message: `${KEY} ${VARIABLE}`, code: KEY, error: VARIABLE, sandbox: VARIABLE };
    const answers: ReadonlyArray<() => Answer> = [
      () => "no answer",
      () => json(echo, 500),
      () => json(echo, 409),
      () => json(echo),
    ];
    return Effect.gen(function* () {
      for (const answer of answers) {
        const boat = withBoat([answer]);
        const fiber = yield* Effect.gen(function* () {
          const api = yield* BoatApi.BoatApi;
          const error = yield* api.forkSandbox(fork).pipe(Effect.flip);
          yield* Effect.logError("Boat failed.", error);
          seen.push(error, String(error), error.stack);
        }).pipe(Effect.provide(boat.layer), Effect.forkChild);
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);
        assert.equal(boat.requests[0]?.headers.authorization, `Bearer ${KEY}`);
      }
      // What an exporter writes of a span: not the value it succeeded with.
      const exported = spans.map(({ name, attributes, events, status }) => ({
        name,
        attributes,
        events,
        failure: status._tag === "Ended" && status.exit._tag === "Failure" ? status.exit : null,
      }));
      const text = NodeUtil.inspect([seen, exported], { depth: 12 });
      assert.include(text, "BoatApi.forkSandbox");
      assert.notInclude(text, KEY);
      assert.notInclude(text, VARIABLE);
    }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])));
  });

  it.effect("reads what is left of a trial and why nothing can start", () => {
    const limits = {
      canStart: false,
      startBlockedReason: "Your trial has used its compute.",
      activeSandboxes: 1,
      maxActiveSandboxes: 2,
      sandboxPlanKey: "trial",
      sandboxPlanDollars: 20,
      trialComputeCapSeconds: 90_000,
      trialComputeUsedSeconds: 88_200,
    };
    const boat = withBoat([
      () => json(limits),
      () => json({ ...limits, startBlockedReason: "trial_exhausted" }),
      () =>
        json({
          ...limits,
          canStart: true,
          sandboxPlanKey: "box_20",
          trialComputeCapSeconds: null,
          creditSecondsPerDollar: 90_000,
          planIncluded: { vmHours: 500, vmHoursRemaining: 312.5, periodEnd: null },
        }),
      () => failure(403, "api_key_action_forbidden"),
    ]);
    return Effect.gen(function* () {
      const account = yield* BoatAccount.BoatAccount;
      const trial = {
        plan: { kind: "trial" as const },
        compute: { totalDollars: 0.9, remainingDollars: 0.018 },
        sandboxes: { running: 1, limit: 2 },
        canStart: false,
        startBlockedReason: "Your trial has used its compute.",
      };
      assert.deepEqual(yield* account.read({}), { status: "ready", account: trial });
      assert.deepEqual(yield* account.read({}), {
        status: "ready",
        account: { ...trial, startBlockedReason: null },
      });
      assert.deepEqual(yield* account.read({}), {
        status: "ready",
        account: {
          plan: { kind: "paid", monthlyDollars: 20 },
          compute: { totalDollars: 20, remainingDollars: 12.5 },
          sandboxes: { running: 1, limit: 2 },
          canStart: true,
          startBlockedReason: null,
        },
      });
      assert.deepEqual(yield* account.read({}), {
        status: "unavailable",
        problem: { reason: "key-not-allowed", actions: ["account.read"] },
      });
    }).pipe(Effect.provide(boat.layer));
  });
});
