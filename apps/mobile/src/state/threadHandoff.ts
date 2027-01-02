import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";
import { pendingCloudMoveAtom } from "./threads";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(
  connectionAtomRuntime,
  (id, threadId) => pendingCloudMoveAtom(id, threadId),
);

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null = null,
): boolean {
  const pending = useAtomValue(pendingCloudMoveAtom(environmentId, threadId));
  const permitted = useAtomValue(threadHandoffEnvironment.start.permissionAtom(environmentId));
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      !pending &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}
