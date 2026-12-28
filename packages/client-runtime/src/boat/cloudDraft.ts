import {
  type CommandId,
  EnvironmentId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork, BoatLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import type { BoatTemplate } from "@t3tools/contracts/boat/template";
import type { BoatSendThreadInput } from "@t3tools/contracts/boat/threadSend";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";

import type { StartThreadTurnInput } from "../operations/commands.ts";
import { sourceControlClients } from "../sourceControlClients.ts";
import { normalizeThreadPullRequestKey } from "../threadPullRequests.ts";
import { keepsChangesHere } from "./localWork.ts";

/** What an unsent draft remembers about the VM it will run on. */
export const CloudDraft = Schema.Struct({
  /** The id the VM answers under. The draft itself stays on the machine that starts the VM. */
  environmentId: EnvironmentId,
  /** The project on the machine that starts the VM. */
  host: Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
  /** Whether the draft has started its VM, which then has to go with it. */
  isStarted: Schema.optionalKey(Schema.Boolean),
  /** What goes along of the base's local work. Absent for all of it. */
  localWork: Schema.optionalKey(Schema.Literals(["commits", "none"])),
  /** The text and the ids of what was attached, of the first version that the machine can have. */
  handedOver: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});
export type CloudDraft = typeof CloudDraft.Type;

export const isCloudDraft = Schema.is(CloudDraft);

/** The agents that the template signs in to. */
const CLOUD_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export const runsInCloud = (driver: string) => CLOUD_DRIVERS.has(driver);

/** The same draft and project always give the same id, so two windows and a reload share one VM. */
export const cloudDraftEnvironmentId = (threadId: ThreadId, projectId: ProjectId) =>
  EnvironmentId.make(`cloud-${threadId}-${projectId}`);

/** The id of a new VM for one that cannot be used. Boat answers a repeated id with the same VM. */
export function nextVmId(environmentId: EnvironmentId): EnvironmentId {
  const attempt = /-try-(\d+)$/.exec(environmentId);
  const base = attempt ? environmentId.slice(0, attempt.index) : environmentId;
  return EnvironmentId.make(`${base}-try-${attempt ? Number(attempt[1]) + 1 : 2}`);
}

/** The first id for a VM that is not in `ended`, because no VM can start again after a delete. */
export function unusedVmId(
  environmentId: EnvironmentId,
  ended: ReadonlyArray<EnvironmentId>,
): EnvironmentId {
  return ended.includes(environmentId) ? unusedVmId(nextVmId(environmentId), ended) : environmentId;
}

export type LocalWorkChoice = "all" | NonNullable<CloudDraft["localWork"]>;

/**
 * What goes along of the base's `work`, null while that is not known. A base that GitHub lacks needs
 * its commits.
 */
export function localWorkChoice(
  { localWork }: CloudDraft,
  work: BoatLocalWork | null,
): LocalWorkChoice {
  return localWork === "none" && work?.githubBranch === null ? "commits" : (localWork ?? "all");
}

export function withLocalWork(cloud: CloudDraft, choice: LocalWorkChoice): CloudDraft {
  const { localWork: _localWork, ...rest } = cloud;
  return choice === "all" ? rest : { ...rest, localWork: choice };
}

/** The choice behind a send that was taken back. */
export const askedLocalWork = (asked: BoatLocalWorkInput | undefined): LocalWorkChoice =>
  asked === undefined
    ? "none"
    : asked.includeUncommitted || asked.wantsUncommitted
      ? "all"
      : "commits";

/** A draft stops being a cloud draft when it goes to another project or machine. */
export function cloudDraftAfterChange(
  existing: (ScopedProjectRef & { readonly cloud?: CloudDraft }) | undefined,
  change: {
    readonly cloud?: CloudDraft | null | undefined;
    readonly projectRef?: ScopedProjectRef | undefined;
    readonly environmentSelection?: "auto" | "manual" | undefined;
  },
): CloudDraft | undefined {
  if (change.cloud !== undefined) return change.cloud ?? undefined;
  if (change.environmentSelection === "auto") return undefined;
  const { projectRef } = change;
  const moves =
    projectRef !== undefined &&
    (projectRef.environmentId !== existing?.environmentId ||
      projectRef.projectId !== existing.projectId);
  return moves ? undefined : existing?.cloud;
}

export function isOnGitHub(identity: RepositoryIdentity | null | undefined): boolean {
  // GitHub also serves SSH at ssh.github.com, for networks that block port 22.
  return identity != null && /^(ssh\.)?github\.com\//.test(repositoryGroupingKeyOf(identity));
}

/** Whether the folder of a project is a checkout of `repository`, such as `me/app`. */
export const isCheckoutOf = (
  identity: RepositoryIdentity | null | undefined,
  repository: string,
): boolean =>
  identity != null &&
  isOnGitHub(identity) &&
  repositoryGroupingKeyOf(identity)
    .toLowerCase()
    .endsWith(`github.com/${repository.toLowerCase()}`);

export interface CloudHost extends ScopedProjectRef {
  readonly isPrimary: boolean;
  /** Null when it cannot start VMs, or its answer is still on the way. */
  readonly template: BoatTemplate | null;
}

/** Whether cloud threads are set up, also while a new setup is on its way to replace that one. */
export const isCloudSetUp = (template: BoatTemplate | null) =>
  template?.status === "ready" ||
  (template?.status === "building" && template.replacesUsable === true);

/** The machine that starts a draft's VM: one whose template is current, the draft's own first, then the primary. */
export function selectCloudHost(
  hosts: ReadonlyArray<CloudHost>,
  draftEnvironmentId: EnvironmentId | null,
): CloudHost | null {
  const able = hosts.filter((host) => isCloudSetUp(host.template));
  const rank = (host: CloudHost) =>
    (host.template?.status === "ready" && host.template.outdated ? 4 : 0) +
    (host.environmentId === draftEnvironmentId ? 0 : host.isPrimary ? 1 : 2);
  return [...able].sort((left, right) => rank(left) - rank(right))[0] ?? null;
}

interface DraftBase {
  readonly envMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

/** The branch of GitHub's to start from: the base the user picked, or null for the default one. */
function cloudRef(draft: DraftBase): string | null {
  if (draft.envMode !== "worktree" || draft.worktreePath !== null) return null;
  return draft.branch?.replace(/^origin\//, "") ?? null;
}

export type CloudTurn = Pick<
  StartThreadTurnInput,
  "threadId" | "message" | "runtimeMode" | "interactionMode" | "titleSeed" | "bootstrap"
> & { readonly modelSelection: ModelSelection };

/** What the user's machine keeps of a draft's first message until the VM has it. */
export function cloudThreadSend(input: {
  readonly cloud: CloudDraft;
  readonly draft: DraftBase;
  /** What the last read found. Null if there was none. */
  readonly work: BoatLocalWork | null;
  /** The pull request that the draft was made for. */
  readonly pullRequestUrl: string | null;
  readonly commandId: CommandId;
  readonly turn: CloudTurn;
}): BoatSendThreadInput {
  const { cloud, draft, turn, work } = input;
  const choice = localWorkChoice(cloud, work);
  // With `origin/` the machine finds no local work, and without it the local branch of that name.
  const baseRef = choice === "none" ? cloudRef(draft) : draft.branch;
  const isHeldBack = choice === "all" && work !== null && keepsChangesHere(work);
  const pullRequest =
    input.pullRequestUrl === null
      ? undefined
      : sourceControlClients.parseChangeRequestUrl(input.pullRequestUrl);
  const { messageId, text, context } = turn.message;
  const group = turn.bootstrap?.createThread?.group;
  // The machine only takes uploads, and one that takes sends always had them.
  const attachments = turn.message.attachments.filter(
    (attachment): attachment is ChatAttachment => !("dataUrl" in attachment),
  );
  return {
    environmentId: cloud.environmentId,
    projectId: cloud.host.projectId,
    ...(choice === "none"
      ? {}
      : {
          localWork: {
            includeUncommitted: choice === "all" && !isHeldBack,
            ...(isHeldBack ? { wantsUncommitted: true } : {}),
          },
        }),
    launch: {
      commandId: input.commandId,
      creationSource: "web",
      threadId: turn.threadId,
      title: turn.titleSeed ?? text,
      generateTitle: true,
      modelSelection: turn.modelSelection,
      runtimeMode: turn.runtimeMode,
      interactionMode: turn.interactionMode,
      workspaceStrategy: { type: "worktree", ...(baseRef === null ? {} : { baseRef }) },
      ...(group ? { group } : {}),
      ...(pullRequest && input.pullRequestUrl
        ? {
            pullRequest: {
              ...normalizeThreadPullRequestKey(pullRequest.link),
              url: input.pullRequestUrl,
            },
          }
        : {}),
      initialMessage: { messageId, text, attachments, ...(context ? { context } : {}) },
    },
  };
}
