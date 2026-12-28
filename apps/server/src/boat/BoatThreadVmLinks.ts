import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkClientPairingResult } from "@t3tools/contracts/peerLink";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";

/** What setUpTemplate.raw.sh calls every VM. */
const LABEL = "Cloud";

/**
 * Adds the cloud VMs to the names of linked environments. An app that knows nothing of Boat then opens
 * a link to a cloud thread through this server. Only `names` has them, so nothing here takes a VM for a
 * linked machine.
 */
const layerNames = Layer.effect(
  PeerLinks.PeerLinks,
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const vms = yield* BoatThreadVms.BoatThreadVms;
    const copies = yield* BoatThreadCopies.BoatThreadCopies;
    const ownId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    return PeerLinks.PeerLinks.of({
      ...links,
      names: Effect.gen(function* () {
        const linked = yield* links.names;
        const started = yield* Stream.runHead(vms.changes);
        const listed = Option.getOrNull(yield* Stream.runHead(vms.onBoat));
        const ids = new Set([
          ...Option.getOrElse(started, () => []).map(({ environmentId }) => environmentId),
          ...(listed?.sandboxes.keys() ?? []),
          ...(yield* copies.read).copies.map(({ environmentId }) => environmentId),
        ]);
        // Also an expired link says that the id belongs to one of the user's machines.
        for (const { environmentId } of yield* links.stored) ids.delete(environmentId);
        ids.delete(ownId);
        return [
          ...linked,
          ...Array.from(ids, (id) => ({
            environmentId: EnvironmentId.make(id),
            label: LABEL,
            threadMachine: true,
          })),
        ];
      }),
    });
  }),
);

/** Answers "Connect to interact" for a cloud VM, which wakes it. */
const layerPairing = Layer.effect(
  PeerClientPairing.PeerClientPairing,
  Effect.gen(function* () {
    const pairing = yield* PeerClientPairing.PeerClientPairing;
    const vms = yield* BoatThreadVms.BoatThreadVms;
    const copies = yield* BoatThreadCopies.BoatThreadCopies;
    return PeerClientPairing.PeerClientPairing.of({
      ...pairing,
      request: Effect.fn("BoatThreadVmLinks.request")(function* (input, client) {
        const { environmentId } = input;
        if (!(yield* copies.answersFor(environmentId)))
          return yield* pairing.request(input, client);
        const unsupported = (reason: "refused" | "unreachable"): PeerLinkClientPairingResult => ({
          type: "unsupported",
          environmentId,
          label: LABEL,
          urls: [],
          reason,
        });
        // The code gives all of them on the VM, as `boat.pairThreadVm` does.
        if (!AuthStandardClientScopes.every((scope) => client.scopes.includes(scope))) {
          return unsupported("refused");
        }
        return yield* vms.pair({ environmentId, repairs: false }).pipe(
          Effect.map(({ pairingUrl }) => new URL(pairingUrl)),
          Effect.zip(DateTime.now),
          Effect.map(([url, now]): PeerLinkClientPairingResult => ({
            type: "credential",
            environmentId,
            label: LABEL,
            urls: [url.origin],
            credential: getPairingTokenFromUrl(url) ?? "",
            expiresAt: DateTime.add(now, { minutes: BoatThreadVms.PAIRING_MINUTES }),
          })),
          Effect.catchTags({ BoatThreadVmError: () => Effect.succeed(unsupported("unreachable")) }),
        );
      }),
    });
  }),
);

export const layer = Layer.merge(layerNames, layerPairing);
