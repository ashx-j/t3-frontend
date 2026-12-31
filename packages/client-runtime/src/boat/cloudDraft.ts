import {
  type CommandId,
  EnvironmentId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork, BoatLocalWorkInput } from "@t3tools/contracts/boat/localWork";
import type { BoatTemplate } from "@t3tools/contracts/boat/template";
import type { BoatSendMessageInput } from "@t3tools/contracts/boat/threadSend";
import { BoatThreadProject, type BoatStartThreadVmInput } from "@t3tools/contracts/boat/threadVm";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";

import type { EnvironmentProject } from "../state/models.ts";
import type { StartThreadTurnInput } from "../operations/commands.ts";
import { sourceControlClients } from "../sourceControlClients.ts";
import { normalizeThreadPullRequestKey } from "../threadPullRequests.ts";
import { goesAlong, keepsChangesHere, projectBase, type ProjectWork } from "./localWork.ts";

/** What an unsent draft remembers about the VM it will run on. */
export const CloudDraft = Schema.Struct({
  environmentId: EnvironmentId,
  source: ScopedProjectRef,
  starterId: Schema.NullOr(EnvironmentId),
  /** The description to use if another machine starts the VM. Older drafts are local GitHub projects. */
  project: Schema.optionalKey(BoatThreadProject),
  waitingForSetup: Schema.optionalKey(Schema.Boolean),
  /** Whether the draft has started its VM, which then has to go with it. */
  isStarted: Schema.optionalKey(Schema.Boolean),
  /** What goes along of the base's local work. Absent for all of it. */
  localWork: Schema.optionalKey(Schema.Literals(["commits", "none"])),
  /** The text and the ids of what was attached, of the first version that the machine can have. */
  handedOver: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});
export type CloudDraft = typeof CloudDraft.Type;

const isThreadProject = Schema.is(BoatThreadProject);
const isCloudDraft = Schema.is(CloudDraft);
const { source: _source, starterId: _starterId, ...shared } = CloudDraft.fields;
const isOldDraft = Schema.is(Schema.Struct({ ...shared, host: ScopedProjectRef }));

export function restoreCloudDraft(value: unknown): CloudDraft | undefined {
  if (isCloudDraft(value)) return value;
  if (!isOldDraft(value)) return undefined;
  const { host, ...draft } = value;
  return { ...draft, source: host, starterId: host.environmentId };
}

export function describeCloudProject(project: EnvironmentProject): BoatThreadProject {
  const { environmentId, title, scripts, repositoryIdentity: identity } = project;
  const details = { environmentId, title, scripts };
  if (project.isScratch) return { ...details, source: "empty" };
  const key = identity && repositoryGroupingKeyOf(identity);
  const repository = key?.replace(/^(ssh\.)?github\.com\//, "");
  const root = identity?.rootPath?.replaceAll("\\", "/").replace(/\/$/, "");
  const workspace = project.workspaceRoot.replaceAll("\\", "/").replace(/\/$/, "");
  const github = {
    ...details,
    source: "github" as const,
    repositoryUrl: `https://github.com/${repository}`,
    ...(root && root !== workspace ? { subdirectory: workspace.slice(root.length + 1) } : {}),
  };
  return isOnGitHub(identity) &&
    (!root || root === workspace || workspace.startsWith(`${root}/`)) &&
    isThreadProject(github)
    ? github
    : {
        ...details,
        source: "files",
        originalFolder: project.workspaceRoot,
        ...(github.subdirectory &&
          root &&
          workspace.startsWith(`${root}/`) && { subdirectory: github.subdirectory }),
      };
}

export function asFiles(project: BoatThreadProject) {
  if (project.source !== "github") return project;
  const { repositoryUrl: _url, ...details } = project;
  return { ...details, source: "files" as const };
}

export const takesLocalWork = (cloud: CloudDraft) =>
  cloud.project?.source === "github" ||
  cloud.project?.source === "files" ||
  (!cloud.project && cloud.source.environmentId === cloud.starterId);

export function cloudVmRequest(cloud: CloudDraft): BoatStartThreadVmInput {
  const { environmentId, source, starterId, project } = cloud;
  return {
    environmentId,
    projectId: source.projectId,
    ...(starterId !== source.environmentId && project ? { project } : {}),
  };
}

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
export function localWorkChoice(cloud: CloudDraft, work: BoatLocalWork | null): LocalWorkChoice {
  if (!takesLocalWork(cloud)) return "none";
  if (work?.folder || work?.unborn) return "all";
  if (cloud.project?.source === "files" && cloud.localWork === "none") return "commits";
  const { localWork } = cloud;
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

function isOnGitHub(identity: RepositoryIdentity | null | undefined): boolean {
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

export interface CloudHost {
  readonly environmentId: EnvironmentId;
  readonly isPrimary: boolean;
  readonly supportsProjects: boolean;
  readonly supportsTransfers?: boolean;
  readonly supportsFileProjects?: boolean;
  readonly hasAgent: boolean;
  readonly loadFailed: boolean;
  readonly canSend: boolean;
  readonly canSetUp: boolean;
  readonly canSaveKey: boolean;
  readonly template: BoatTemplate | null;
}

export function cloudSetupStep(
  host: CloudHost | null,
  draft?: Pick<CloudDraft, "source" | "project">,
) {
  if (!host) return "connect";
  if (!host.supportsProjects) return "update-server";
  if (draft?.project?.source === "files" && !host.supportsFileProjects) return "update-server";
  if (
    draft?.project &&
    draft.project.source !== "empty" &&
    host.environmentId !== draft.source.environmentId &&
    host.supportsTransfers === false
  )
    return "update-server";
  if (!host.canSend) return "permission";
  if (host.loadFailed) return "unavailable";
  const { template } = host;
  if (!template || template.status === "checking") return "checking";
  if (
    (template.status === "building" && template.replacesUsable) ||
    (template.status === "ready" && !template.outdated)
  )
    return host.hasAgent ? "ready" : "agent";
  if (template.status === "building") return "building";
  const problem =
    template.status === "unavailable"
      ? template.problem
      : template.status === "failed" && template.failure.reason === "boat"
        ? template.failure.problem
        : null;
  if (template.status === "no-key" || problem?.reason.startsWith("key-")) {
    return host.canSaveKey ? "key" : "permission";
  }
  if (template.status === "unavailable") return "unavailable";
  if (!host.canSetUp) return "permission";
  return template.status === "ready" ? "update" : template.status;
}

const priority = [
  "ready",
  "agent",
  "building",
  "checking",
  "update",
  "missing",
  "failed",
  "unavailable",
  "key",
  "permission",
];

/** A starter may already hold the only copy of a file after a reload. */
export function selectCloudHost<Host extends CloudHost>(
  hosts: ReadonlyArray<Host>,
  sourceId: EnvironmentId,
  cloud?: CloudDraft,
  files: ReadonlyArray<{
    readonly file: unknown;
    readonly uploadedAttachmentId?: string;
    readonly uploadEnvironmentId?: EnvironmentId;
  }> = [],
): Host | null {
  const capable = hosts.filter((host) => host.supportsProjects);
  const onlyOnStarter =
    cloud?.starterId &&
    files.some(
      (file) =>
        file.file === null &&
        file.uploadedAttachmentId !== undefined &&
        file.uploadEnvironmentId === cloud.starterId,
    );
  if (cloud && (cloud.isStarted || cloud.handedOver || !cloud.project || onlyOnStarter)) {
    return capable.find((host) => host.environmentId === cloud.starterId) ?? null;
  }
  const rank = (host: CloudHost) =>
    priority.indexOf(cloudSetupStep(host)) * 4 +
    (host.environmentId === sourceId
      ? 0
      : host.supportsTransfers || cloud?.project?.source === "empty"
        ? host.isPrimary
          ? 1
          : 2
        : 3);
  const compatible =
    cloud?.project?.source === "files"
      ? capable.filter((host) => host.supportsFileProjects)
      : capable;
  return (
    (compatible.length ? compatible : capable).sort((left, right) => rank(left) - rank(right))[0] ??
    null
  );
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
  readonly work: ProjectWork | null;
  readonly remoteName?: string;
  /** The pull request that the draft was made for. */
  readonly pullRequestUrl: string | null;
  readonly commandId: CommandId;
  readonly turn: CloudTurn;
}): BoatSendMessageInput {
  const { cloud, draft, turn, work } = input;
  const choice = localWorkChoice(cloud, work);
  const remote = cloud.starterId !== cloud.source.environmentId;
  const files = cloud.project?.source === "files";
  const needsSnapshot = files || !remote || !work?.githubBranch || goesAlong(work, choice);
  // With `origin/` the machine finds no local work, and without it the local branch of that name.
  const baseRef =
    remote || files
      ? work?.detachedHead
        ? null
        : (projectBase(draft.branch, input.remoteName ?? "origin") ??
          (files ? null : (work?.githubBranch ?? null)))
      : choice === "none"
        ? cloudRef(draft)
        : draft.branch;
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
    ...cloudVmRequest(cloud),
    ...(remote && takesLocalWork(cloud) && { localWorkChoice: cloud.localWork ?? "all" }),
    ...(choice === "none" || !needsSnapshot
      ? {}
      : {
          localWork: {
            ...(remote && { transferFrom: cloud.source.environmentId }),
            includeUncommitted: choice === "all" && !isHeldBack,
            ...(isHeldBack ? { wantsUncommitted: true } : {}),
            ...(remote && work?.notOnGitHub && { notOnGitHub: true }),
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
      workspaceStrategy:
        cloud.project?.source === "empty"
          ? { type: "root" }
          : { type: "worktree", ...(baseRef === null ? {} : { baseRef }) },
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
