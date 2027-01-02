import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  githubRemote,
  projectRefQuery,
  projectLocalWork,
} from "@t3tools/client-runtime/boat/local-work";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";

import { useProject } from "../state/entities";
import { useEnvironmentConnectedWithConfig } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScopeDenied } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { projectStatus } from "./localWork";

/** What a checkout on another machine than the one that starts the VM has for a draft. */
export function useProjectWork(cloud: CloudDraft | null, baseRef: string | null) {
  const environmentId = cloud?.source.environmentId ?? null;
  const project = useProject(cloud?.source ?? null);
  const isConnected = useEnvironmentConnectedWithConfig(environmentId);
  const isDenied = useEnvironmentScopeDenied(environmentId, AuthFilesystemReadScope);
  const cwd = project?.workspaceRoot;
  const remoteName = githubRemote(project?.repositoryIdentity);
  const query = projectRefQuery(baseRef, remoteName);
  const canRead =
    (cloud?.project?.source === "github" || cloud?.project?.source === "files") &&
    cloud.starterId !== environmentId &&
    environmentId !== null &&
    isConnected &&
    cwd !== undefined &&
    !isDenied;
  const refs = useEnvironmentQuery(
    canRead
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd, includeMatchingRemoteRefs: true, ...(query && { query }) },
        })
      : null,
  );
  const status = useEnvironmentQuery(canRead ? projectStatus(environmentId, cwd) : null);
  const files = cloud?.project?.source === "files";
  const canPreview = refs.isSuccess || files || cloud?.localWork !== "none";
  return {
    status,
    cwd: canRead ? cwd : null,
    remoteName,
    /** Whether the branches that tell what GitHub has are still on their way. */
    isListing: canRead && refs.isPending && !refs.isSuccess,
    work:
      !status.isSuccess || !canPreview
        ? null
        : projectLocalWork(
            status.data,
            baseRef,
            cwd ?? "",
            refs.isSuccess ? refs.data : null,
            remoteName,
            files,
          ),
  };
}
