import * as NodeWS from "@effect/platform-node/NodeWS";
import { BoatThreadSendFailure } from "@t3tools/contracts/boat/threadSend";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import type { BoatVmSession } from "./BoatThreadVms.ts";

export const CALL_TIMEOUT = "30 seconds";

/** Whether the same call can work a little later, without the user doing something. */
export const isPassing = (failure: BoatThreadSendFailure) =>
  failure.reason === "no-answer" ||
  failure.reason === "timed-out" ||
  (failure.reason === "boat" &&
    ["unreachable", "unexpected-answer", "limit-reached"].includes(failure.problem.reason));

/** Has no cause, because the errors of these calls can hold the sign-in or an upload address. */
export class ThreadDeliveryError extends Schema.TaggedError<ThreadDeliveryError>()(
  "ThreadDeliveryError",
  {
    failure: BoatThreadSendFailure,
    /** For a `refused` that can end without the user, so the delivery tries again. */
    canPass: Schema.optionalKey(Schema.Boolean),
    /** For an `agent-unavailable`. */
    instanceId: Schema.optionalKey(ProviderInstanceId),
  },
) {
  override get message(): string {
    return `The cloud VM did not take the message (${this.failure.reason}).`;
  }
}

/** Says what broke and no more, because the error itself can hold the sign-in. */
export const noAnswer = Effect.fnUntraced(function* (error: unknown) {
  const names: Array<string> = [];
  let current = error;
  while (Predicate.isObject(current) && names.length < 4) {
    names.push(
      Predicate.hasProperty(current, "_tag") ? String(current._tag) : current.constructor.name,
    );
    current = Predicate.hasProperty(current, "reason") ? current.reason : undefined;
  }
  yield* Effect.logWarning("A call to a cloud VM got no answer", { error: names.join(" > ") });
  return yield* new ThreadDeliveryError({ failure: { reason: "no-answer" } });
});
/** Connects once. A lost connection fails every call on it, and the caller starts over. */
const layerVmProtocol = ({ address, token }: Pick<BoatVmSession, "address" | "token">) => {
  const url = new URL("/ws", address);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  return RpcClient.layerProtocolSocket({
    retryPolicy: Schedule.recurs(0),
    pingTimeout: "15 seconds",
  }).pipe(
    Layer.provide(
      Socket.layerWebSocket(url.toString(), {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
};

export const connect = Effect.fnUntraced(function* (
  session: Pick<BoatVmSession, "address" | "token">,
) {
  const context = yield* Layer.build(layerVmProtocol(session));
  // A trace would keep an error of the VM, which can quote the settings with their secrets.
  return yield* RpcClient.make(WsRpcGroup, { disableTracing: true }).pipe(Effect.provide(context));
});
export type VmClient = Effect.Success<ReturnType<typeof connect>>;

/** A lost connection reaches some calls as a defect. */
const answered = <A, E>(call: Effect.Effect<A, E>) =>
  call.pipe(Effect.timeout(CALL_TIMEOUT), Effect.catch(noAnswer), Effect.catchDefect(noAnswer));

export const readVmConfig = (client: VmClient) => answered(client[WS_METHODS.serverGetConfig]({}));

/** Makes the VM look at an agent again, which it otherwise does every few minutes. */
export const checkVmAgent = (client: VmClient, instanceId: ProviderInstanceId) =>
  answered(client[WS_METHODS.serverRefreshProviders]({ instanceId }));

/** Needs a sign-in that may change settings. */
export const updateVmSettings = (client: VmClient, patch: ServerSettingsPatch) =>
  answered(client[WS_METHODS.serverUpdateSettings]({ patch }));
