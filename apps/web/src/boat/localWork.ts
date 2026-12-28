import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import { keepsChangesHere } from "@t3tools/client-runtime/boat/local-work";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { DraftSessionState } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { waitForAtomValue } from "../state/waitForAtomValue";

export const localWorkQuery = ({ host }: CloudDraft, baseRef: string | null) =>
  boatEnvironment.localWork({
    environmentId: host.environmentId,
    input: { projectId: host.projectId, baseRef },
  });

/** How long a send waits for a read of the checkout. */
const SETTLE_MS = 2_000;

/** What a send goes by. A merge can have ended without a sign of it, so one is read again. */
export async function settleLocalWork(
  cloud: CloudDraft,
  baseRef: string | null,
): Promise<BoatLocalWork | null> {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(cloud.host.environmentId));
  if (!servesBoat(config)) return null;
  const query = localWorkQuery(cloud, baseRef);
  const read = () => {
    const result = appAtomRegistry.get(query);
    return AsyncResult.isSuccess(result) ? result.value : null;
  };
  const before = read();
  if (before !== null && keepsChangesHere(before) && !appAtomRegistry.get(query).waiting) {
    appAtomRegistry.refresh(query);
  }
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: query,
    predicate: ({ waiting }) => !waiting,
    timeoutMs: SETTLE_MS,
  });
  return read();
}

/**
 * Whether a draft without a base starts from what is checked out, as it would on the user's machine.
 * From the default branch, the changes in that checkout would stay behind.
 */
export const startsFromCheckout = (draft: DraftSessionState | null) =>
  draft?.cloud !== undefined && draft.envMode === "local";
