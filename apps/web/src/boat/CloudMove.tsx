import { useAtomValue } from "@effect/atom-react";
import { describeCloudProject } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  githubRemote,
  keepsChangesHere,
  projectLocalWork,
  uncommittedFiles,
} from "@t3tools/client-runtime/boat/local-work";
import {
  type CloudHandoff,
  cloudMoveModel,
  cloudMovePromptTooLong,
  cloudMoveWaitStatus,
  prefersCloud,
  requestsFiles,
  isMovingToCloud,
  selectMoveHost,
} from "@t3tools/client-runtime/boat/thread-move";
import {
  scopedThreadKey,
  scopeThreadRef,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import type { HandoffRequestItem } from "@t3tools/client-runtime/handoff-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CloudIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  ComposerBannerStack,
  type ComposerBannerStackItem,
} from "../components/chat/ComposerBannerStack";
import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { Switch } from "../components/ui/switch";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { formatBytes } from "../lib/formatBytes";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { boatEnvironment } from "../state/boat";
import { useProject, useThreadShell } from "../state/entities";
import { useEnvironmentConnectedWithConfig } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";
import { openThreadHandoffDialog } from "../state/threadHandoff";
import { vcsEnvironment } from "../state/vcs";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  ChangedFiles,
  ChangesTitle,
  CommitsTitle,
  LeftBehind,
  Section,
  UnfinishedMerge,
} from "./CloudLocalWork";
import {
  offersCloud,
  prepareCloudMove,
  remindWhenReady,
  startCloudMove,
  startingMoveAtom,
  threadMoves,
} from "./cloudMoveActions";
import { useHostSetup } from "./CloudSetup";
import { SetupDialog, type SetupRequest } from "./SetupDialog";
import { projectStatus } from "./localWork";
import { cloudHostsAtom } from "./pickCloud";

/** What the thread's own folder has that GitHub lacks. */
function useThreadWork(thread: EnvironmentThreadShell | null, project: EnvironmentProject | null) {
  const environmentId = thread?.environmentId ?? null;
  const isConnected = useEnvironmentConnectedWithConfig(environmentId);
  const isDenied = useEnvironmentScopeDenied(environmentId, AuthFilesystemReadScope);
  const capabilities = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities,
  );
  const scratch = project?.isScratch === true;
  const cwd = scratch ? undefined : (thread?.worktreePath ?? project?.workspaceRoot);
  const folder =
    environmentId !== null && cwd !== undefined && isConnected && !isDenied
      ? { environmentId, cwd }
      : null;
  const status = useEnvironmentQuery(folder && projectStatus(folder.environmentId, folder.cwd));
  const branch = status.data?.refName ?? null;
  const refs = useEnvironmentQuery(
    folder && branch
      ? vcsEnvironment.listRefs({
          environmentId: folder.environmentId,
          input: { cwd: folder.cwd, includeMatchingRemoteRefs: true, query: branch },
        })
      : null,
  );
  const counted = useEnvironmentQuery(
    scratch && thread && isConnected && !isDenied && capabilities?.boatFolderMoves
      ? boatEnvironment.localWork({
          environmentId: thread.environmentId,
          input: { projectId: thread.projectId, threadId: thread.id, baseRef: null },
        })
      : folder && thread && capabilities?.boatFileProjects
        ? boatEnvironment.localWork({
            environmentId: folder.environmentId,
            input: { projectId: thread.projectId, threadId: thread.id, baseRef: null },
          })
        : null,
  );
  const remote = githubRemote(project?.repositoryIdentity);
  const listed = projectLocalWork(
    status.data,
    null,
    cwd ?? "",
    refs.data,
    remote,
    !!project && describeCloudProject(project).source === "files",
  );
  const work = counted.data ?? listed;
  return {
    work,
    /** Null when only the starter or the script finds out. */
    commits: counted.data?.commits ?? null,
    isRepo: status.data?.isRepo,
  };
}

const cloudDescription = msg(
  "The thread continues in Cloud. If you delete the cloud thread, the original reappears.",
);

export function useCloudHandoff(
  environmentId: EnvironmentId,
  item: HandoffRequestItem,
  hasMachines: boolean,
) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(environmentId, item.threadId);
  const thread = useThreadShell(ref);
  const move = useAtomValue(threadMoves.moveAtom(scopedThreadKey(ref)));
  if (!thread || !offersCloud(thread) || isMovingToCloud(move)) return null;
  return {
    label: gt`Cloud`,
    description: m(cloudDescription),
    preferred: prefersCloud(item.environmentId, hasMachines),
    open: () => openThreadHandoffDialog(ref, item),
  };
}

export function WorkingThreadNotice() {
  const gt = useGT();
  return (
    <p className="text-warning-foreground text-sm">
      {gt`This thread is working. Stop it or wait until it is done.`}
    </p>
  );
}

/** Cloud as a place that a started thread can move to. Null for a thread that cannot go there. */
export function useCloudMove(
  threadRef: ScopedThreadRef,
  close: () => void,
  selected: boolean,
  initialCard?: CloudHandoff,
) {
  const [card, setCard] = useState(initialCard);
  const [retryError, setRetryError] = useState<string | null>(null);
  const gt = useGT();
  const m = useMessages();
  const thread = useThreadShell(threadRef);
  const { environmentId } = threadRef;
  const project = useProject(thread && { environmentId, projectId: thread.projectId });
  const source =
    project &&
    (requestsFiles(card?.environmentId) && !project.isScratch
      ? "files"
      : describeCloudProject(project).source);
  const { host, step } = useAtomValue(cloudHostsAtom, (hostsFor) =>
    selectMoveHost(
      thread ? hostsFor(thread) : [],
      environmentId,
      project?.isScratch,
      source === "files",
    ),
  );
  const navigate = useNavigate();
  const remind = () => {
    if (thread)
      remindWhenReady(
        thread,
        () =>
          navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          }),
        card,
      );
  };
  const [guide, setGuide] = useState<SetupRequest | null>(null);
  const onOpenProviders = () => {
    remind();
    close();
  };
  const setup = useHostSetup(
    host,
    step,
    () => {
      if (!thread) return;
      setGuide({
        starter: host?.environmentId ?? null,
        move: {
          source: scopeProjectRef(environmentId, thread.projectId),
          scratch: source === "empty",
          files: source === "files",
          onOpenProviders,
        },
      });
    },
    onOpenProviders,
  );
  const { commits, work, isRepo } = useThreadWork(thread, project);
  const agent = useAtomValue(environmentPresentations.providersByEnvironmentAtom, (providers) =>
    providers
      .get(environmentId)
      ?.find(({ instanceId }) => instanceId === thread?.modelSelection.instanceId),
  );
  const [takesChanges, setTakesChanges] = useState(true);
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const hasOtherMove = useAtomValue(threadMoves.uncertainAtom(scopedThreadKey(threadRef)));
  const isStarting = useAtomValue(startingMoveAtom(scopedThreadKey(threadRef))) !== null;
  const [waiting, setWaiting] = useState<((current: EnvironmentThreadShell | null) => void) | null>(
    null,
  );
  const isIdle = thread !== null && threadCanMoveNow(thread);
  const prepared = useRef<ReturnType<typeof prepareCloudMove>>(undefined);
  const startOnPick = host?.vmStartup === "select" && host.canDelete ? host.environmentId : null;
  const starter =
    startOnPick &&
    thread &&
    offersCloud(thread) &&
    step === "ready" &&
    !hasOtherMove &&
    !isStarting &&
    !cloudMovePromptTooLong(card) &&
    (isIdle || card?.id)
      ? startOnPick
      : null;
  const onSelect = () => {
    if (starter && source && host && thread && !prepared.current)
      prepared.current = prepareCloudMove(thread, starter, card, host.startsWithFiles);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard the reservation when the selected destination changes or closes
  useEffect(() => {
    if (!selected || !starter || !source) return;
    return () => {
      prepared.current?.discard();
      prepared.current = undefined;
    };
  }, [selected, starter, source]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server reports when the asking turn ends, closing the dialog cancels the wait
  useEffect(() => {
    waiting?.(thread);
  }, [waiting, thread]);
  if (thread === null || project === null || !offersCloud(thread)) return null;

  const scratch = source === "empty";
  const count = work?.folder?.files;
  const folder =
    scratch || (source === "files" && (work?.folder || work?.unborn || (!work && !isRepo)));
  const own = host && cloudMoveModel(host.agents, thread.modelSelection, agent?.driver ?? null);
  const { model } = thread.modelSelection;
  const modelName = agent?.models.find(({ slug }) => slug === model)?.name ?? model;
  const selection = own ?? picked ?? host?.model ?? null;
  const staysHere = work !== null && keepsChangesHere(work);
  const includeUncommitted = !!folder || (takesChanges && !staysHere);

  const move = async (idle: EnvironmentThreadShell) => {
    if (!host || !selection) return;
    const vm = prepared.current;
    prepared.current = undefined;
    if (!card) close();
    setRetryError(null);
    const starterId = host.environmentId;
    const error = await startCloudMove(
      {
        thread: idle,
        starterId,
        card,
        includeUncommitted,
        modelSelection: selection,
      },
      vm,
    );
    if (error && "retry" in error) {
      setCard(error.retry);
      setRetryError(
        thrownErrorMessage(error.error, m) ?? m(msg("Could not move the thread to Cloud")),
      );
      return;
    }
    if (card) close();
    if (error === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not move the thread to Cloud")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  };

  const confirm = () => {
    if (isIdle) return void move(thread);
    setWaiting(() => (current: EnvironmentThreadShell | null) => {
      const status = cloudMoveWaitStatus(thread, current);
      if (status === "waiting") return;
      if (status === "ready" && current) {
        setWaiting(null);
        return void move(current);
      }
      close();
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title:
            status === "changed"
              ? gt`Move cancelled because the thread received a new message or started another turn.`
              : gt`Move cancelled because this thread is no longer available here.`,
        }),
      );
    });
  };

  const tooLong = cloudMovePromptTooLong(card);
  const panel = tooLong ? (
    <p role="alert" className="text-warning-foreground text-sm">
      {gt`The instructions are too long for Cloud. Ask the agent to suggest the move again with shorter instructions.`}
    </p>
  ) : waiting ? (
    <p className="flex items-center gap-2 text-muted-foreground text-sm">
      <Spinner size="sm" />
      {gt`Waiting for the agent to finish this turn…`}
    </p>
  ) : setup ? (
    <ComposerBannerStack items={[setup.item]} detached />
  ) : (
    <div className="flex flex-col gap-4 text-sm">
      {retryError && (
        <p role="alert" className="text-destructive">
          {retryError}
        </p>
      )}
      {isIdle || card?.id ? null : <WorkingThreadNotice />}
      {hasOtherMove ? (
        <p className="text-warning-foreground">
          {gt`The move you cancelled may still start this thread in Cloud. Then there would be 2.`}
        </p>
      ) : null}
      {own === null && host && selection ? (
        <Section title={gt`Model`}>
          <p>{gt`${{ model: modelName }} is not available in Cloud`}</p>
          <ProviderModelPicker
            triggerClassName="self-start border-input bg-background text-foreground dark:bg-input/32"
            environmentId={host.environmentId}
            activeInstanceId={selection.instanceId}
            model={selection.model}
            lockedProvider={null}
            instanceEntries={deriveProviderInstanceEntries(host.agents)}
            modelOptionsByInstance={
              new Map(host.agents.map(({ instanceId, models }) => [instanceId, models]))
            }
            onInstanceModelChange={(instanceId, model) => setPicked({ instanceId, model })}
          />
        </Section>
      ) : null}
      <Section title={gt`Goes to Cloud`}>
        <p>{gt`The conversation`}</p>
        {folder ? (
          <p>
            {gt`Files in this thread’s folder`}
            {count !== undefined && work?.folder
              ? ` · ${m(msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`)} · ${formatBytes(work.folder.bytes)}`
              : null}
          </p>
        ) : source === "files" ? (
          <p>
            {requestsFiles(card?.environmentId)
              ? gt`Send this branch from your machine instead of cloning it from GitHub`
              : gt`All commits on this branch`}
          </p>
        ) : commits === null || work === null ? (
          <p>{gt`Unpushed commits`}</p>
        ) : commits > 0 ? (
          <CommitsTitle work={work} />
        ) : null}
        {!folder && (work === null || uncommittedFiles(work) > 0) ? (
          <div className="flex flex-col gap-1">
            <label className="flex items-center justify-between gap-3">
              {work === null ? gt`Uncommitted changes` : <ChangesTitle work={work} />}
              <Switch
                size="sm"
                checked={includeUncommitted}
                disabled={staysHere}
                onCheckedChange={setTakesChanges}
              />
            </label>
            {work === null ? null : staysHere ? (
              <UnfinishedMerge work={work} />
            ) : includeUncommitted ? (
              <ChangedFiles work={work} />
            ) : (
              <p className="text-muted-foreground text-xs">{gt`Stays on your machine.`}</p>
            )}
          </div>
        ) : null}
      </Section>
      <LeftBehind work={work} title={gt`Stays on your machine`}>
        <p>{gt`Attachments, tool outputs and subagent reports`}</p>
        <p>
          {scratch
            ? gt`Git history including unpushed commits, ignored files, node_modules, known credential files and .env files`
            : folder && !work?.unborn
              ? gt`Ignored files, node_modules, known credential files and .env files`
              : gt`Ignored files and uncommitted changes to .env files`}
        </p>
      </LeftBehind>
    </div>
  );
  return {
    onSelect,
    label: startOnPick ? gt`Cloud · Starts a VM` : gt`Cloud`,
    description: m(cloudDescription),
    moveLabel: retryError
      ? gt`Try again`
      : card?.id && !isIdle
        ? gt`Move after this turn`
        : gt`Move to Cloud`,
    panel: (
      <>
        {panel}
        {guide && <SetupDialog request={guide} close={() => setGuide(null)} />}
      </>
    ),
    /** Null while something is missing. */
    move:
      !waiting &&
      !isStarting &&
      !tooLong &&
      setup === null &&
      (isIdle || !!card?.id) &&
      selection !== null
        ? confirm
        : null,
    onClose: () => {
      if (step === "building") remind();
    },
  };
}

/** Where the thread went, for the page of an original that went on here as well. */
export function useCloudMoveBanner(
  threadRef: ScopedThreadRef,
  shell: EnvironmentThreadShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const threadKey = scopedThreadKey(threadRef);
  const move = useAtomValue(threadMoves.moveAtom(threadKey));
  const wentOn = useAtomValue(
    threadMoves.wentOnAtom,
    (moves) => move !== null && moves.has(move.original.handoffId),
  );
  if (move === null || isMovingToCloud(move) || shell?.handoff?.state === "departed") return null;
  if (!wentOn) return null;
  const open = (
    <Button
      size="xs"
      variant="ghost"
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(move.environmentId, move.threadId)),
        })
      }
    >
      {gt`Open in Cloud`}
      <ArrowUpRightIcon />
    </Button>
  );
  return {
    id: "cloud-move",
    variant: "info",
    icon: <CloudIcon />,
    title: gt`This thread continues here and in Cloud`,
    actions: open,
  };
}
