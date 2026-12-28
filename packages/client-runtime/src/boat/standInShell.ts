import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell, ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_RUNTIME_MODE, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as DateTime from "effect/DateTime";

export const NO_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("unknown"),
  model: "unknown",
};

/** An idle thread for the lists, while its VM is not there to describe it. */
export function standInShell(thread: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly createdAt: DateTime.Utc;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode?: RuntimeMode | null;
  readonly group?: ThreadGroup | null;
}): OrchestrationV2ThreadShell {
  const { createdAt, group, modelSelection, projectId, runtimeMode, threadId, title } = thread;
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(group ? { group } : {}),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    latestRunCompletedAt: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: createdAt,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
}
