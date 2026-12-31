import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  githubRemote,
  projectBase,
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
  const branch = projectBase(baseRef, remoteName);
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
          input: { cwd, includeMatchingRemoteRefs: true, ...(branch && { query: branch }) },
        })
      : null,
  );
  const status = useEnvironmentQuery(canRead ? projectStatus(environmentId, cwd) : null);
  return {
    status,
    cwd: canRead ? cwd : null,
    branch,
    remoteName,
    work: projectLocalWork(
      status.data,
      baseRef,
      cwd ?? "",
      refs.data,
      remoteName,
      cloud?.project?.source === "files",
    ),
  };
}
