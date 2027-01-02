// Boat gives a running machine no new variables. A resume that changes them boots another machine.
// So the variable of a spare names a public key, and its starter signs which thread got the VM. The
// signature is a label, which a VM can remove from itself but cannot make.
import * as Effect from "effect/Effect";
import * as Signature from "effect/crypto/Signature";
import * as Result from "effect/Result";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";

import type * as BoatApi from "./BoatApi.ts";
import { BOAT_LABEL } from "./boatLabels.ts";

const MARKER_PREFIX = "T3_BOAT_SPARE_";

/** The markers of older versions have half the length and stand for no key. */
export const SPARE_MARKER = /^T3_BOAT_SPARE_(?:[0-9A-F]{32}|[0-9A-F]{64})$/;

/** Boat's limit for the value of a label. */
const MAX_LABEL_BYTES = 256;

const signedBytes = (sandboxId: string, names: string) =>
  new TextEncoder().encode(`${sandboxId}\n${names}`);

export const makeSpareAssignment = Effect.gen(function* () {
  const signature = yield* Signature.Signature;

  /** `key` assigns the spare, so it never leaves this server. */
  const newOwner = Effect.gen(function* () {
    const { privateKey, publicKey } = yield* signature.generateKeyPair(Signature.ed25519);
    return {
      marker: MARKER_PREFIX + Hex.encode(yield* Signature.toBytes(publicKey)).toUpperCase(),
      key: Hex.encode(yield* Signature.toBytes(privateKey)),
    };
  }).pipe(Effect.orDie);

  /** The labels that give the sandbox these variables, or null if they do not fit. */
  const sign = Effect.fn("spareAssignment.sign")(function* (
    key: string,
    sandboxId: string,
    variables: ReadonlyArray<string>,
  ) {
    const names = variables.join(",");
    if (names.length > MAX_LABEL_BYTES) return null;
    const seed = yield* Effect.fromResult(Hex.decode(key));
    const proof = yield* Signature.privateKey(Signature.ed25519, seed).pipe(
      Effect.flatMap((privateKey) => signature.sign(privateKey, signedBytes(sandboxId, names))),
    );
    return { [BOAT_LABEL.assigned]: names, [BOAT_LABEL.assignedProof]: Base64Url.encode(proof) };
  }, Effect.orDie);

  /** The sandbox with the variables that its starter signed for it next to those that Boat lists. */
  const withAssigned = Effect.fnUntraced(function* (vm: BoatApi.BoatSandbox) {
    const marker = vm.variables?.find((name) => SPARE_MARKER.test(name));
    const names = vm.labels[BOAT_LABEL.assigned];
    const proof = Base64Url.decode(vm.labels[BOAT_LABEL.assignedProof] ?? "");
    const publicKey = Hex.decode((marker ?? "").slice(MARKER_PREFIX.length));
    if (!names || Result.isFailure(proof) || Result.isFailure(publicKey)) return vm;
    const isValid = yield* Signature.publicKey(Signature.ed25519, publicKey.success).pipe(
      Effect.flatMap((key) => signature.verify(key, proof.success, signedBytes(vm.id, names))),
      Effect.orElseSucceed(() => false),
    );
    return isValid ? { ...vm, variables: [...(vm.variables ?? []), ...names.split(",")] } : vm;
  });

  return { newOwner, sign, withAssigned };
});
