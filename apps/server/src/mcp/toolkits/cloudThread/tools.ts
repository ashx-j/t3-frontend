import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { BoatGitHubRepositoryUrl } from "@t3tools/contracts/boat/threadVm";
import { BoatTemplate } from "@t3tools/contracts/boat/template";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { ThreadVm } from "../../../boat/ThreadVm.ts";
import * as BoatTemplateVm from "../../../boat/BoatTemplateVm.ts";
import * as BoatThreadSends from "../../../boat/BoatThreadSends.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// The rules of `git check-ref-format --branch`. A name that breaks them would cost a VM first.
const isBranchName = (name: string) =>
  name !== "HEAD" &&
  name !== "@" &&
  !name.startsWith("-") &&
  !name.endsWith(".") &&
  !name.includes("..") &&
  !name.includes("@{") &&
  !/[~^:?*[\\\s\p{Cc}]/u.test(name) &&
  name
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));

/** Without a key nobody can use it, and every thread would carry its schema. */
const whileKeyIsSaved = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.boatKey === true;
};

// MCP registers tools once, but a thread can gain or lose Cloud between list requests.
export function withCloudHandoffHint(tool: McpSchema.Tool) {
  if (tool.name !== "t3_thread_handoff") return tool;
  const { description } = tool;
  const advertised = new McpSchema.Tool({ ...tool, title: tool.title ?? tool.annotations?.title });
  return Object.defineProperty(advertised, "description", {
    get() {
      const fiber = Fiber.getCurrent();
      if (!fiber || Context.get(fiber.context, ThreadVm)) return description;
      const scope = Context.getOrUndefined(
        fiber.context,
        McpInvocationContext.McpInvocationContext,
      );
      return scope?.boatKey && scope.thread && !scope.thread.subagent
        ? description +
            ' Set `environmentId` to "Cloud" to suggest Cloud, or "Cloud (files)" if the user asks to send the branch from here because Boat cannot read GitHub.'
        : description;
    },
  });
}

const CloudThreadStartTool = Tool.make("t3_cloud_thread_start", {
  description:
    "Top-level thread on a new cloud VM, only when the user asks for a cloud thread. Task in `message`. Default: your project. Choose one of `projectId` here, `repositoryUrl` (https://github.com/owner/repo), or `noProject: true` for an empty folder. A project here can be any Git repository or a plain folder. Plain folders send their files except ignored and known credential files. Only a project here takes `localWork`.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    repositoryUrl: Schema.optional(BoatGitHubRepositoryUrl),
    noProject: Schema.optional(Schema.Boolean),
    source: Schema.optional(
      Schema.Literal("files").annotate({
        description:
          "Only with user approval, send this machine’s branch history instead of cloning from GitHub. Requires a project here. On an access failure repeat the call with the same clientRequestId and this option.",
      }),
    ),
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120_000)),
    title: Schema.optional(TrimmedNonEmptyString),
    // Agents do not get the description of a trimmed string.
    branch: Schema.optional(
      Schema.String.annotate({
        description:
          "Without GitHub or with `localWork`, a local branch, default yours. Otherwise a GitHub branch without `origin/`, default the repository default.",
      }).check(Schema.makeFilter(isBranchName, { expected: "a Git branch name" })),
    ),
    localWork: Schema.optional(
      Schema.Literals(["commits", "all"]).annotate({
        description:
          "Take unpushed commits. Without GitHub all branch commits go automatically. Use `all` for uncommitted and new files, required for a repository without commits. Ignored files and uncommitted .env changes stay here.",
      }),
    ),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["started", "starting"]),
    threadId: ThreadId,
    link: Schema.String,
    /** The VM's own environment. This server has no link to it. */
    environmentId: EnvironmentId,
    clientRequestId: Schema.String,
    /** What went along, if `localWork` asked for it. */
    localWork: Schema.optionalKey(BoatLocalWork),
    runsOn: Schema.String,
    next: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BoatThreadSends.BoatThreadSends,
    ManagedProjectFolders.ManagedProjectFolders,
    ProviderRegistry.ProviderRegistry,
    ServerSettings.ServerSettingsService,
    Digest.Digest,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Start a cloud thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, whileKeyIsSaved);

const CloudSetUpTool = Tool.make("t3_cloud_set_up", {
  description:
    'Read whether cloud threads are set up in the user\'s Boat account. `start: "if-needed"` sets them up or updates them in about 2 minutes, `"again"` also replaces a setup that works; read again for progress. `no-key`: the user saves a Boat key in Settings > Cloud.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    start: Schema.optionalKey(Schema.Literals(["if-needed", "again"])),
  }),
  success: BoatTemplate,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BoatTemplateVm.BoatTemplateVm,
  ],
}).annotate(Tool.Destructive, false);

export const CloudThreadToolkit = Toolkit.make(CloudThreadStartTool, CloudSetUpTool);
