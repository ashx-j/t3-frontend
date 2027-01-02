import { useAtomValue } from "@effect/atom-react";
import {
  type BranchAttempt,
  branchPlan,
  type BranchTarget,
  createThreadWorkAtoms,
} from "@t3tools/client-runtime/boat/thread-result";
import {
  canFetchWork,
  countsWholeFolder,
  createShownWorkAtom,
  folderHistoryText,
  hasAllWork,
  ignoredFilesText,
  leftOutText,
  namedLeftOut,
  olderWorkText,
  type ShownThreadWork,
  ThreadBranch,
  threadBranchErrorText,
  threadWorkAction,
  threadWorkAmount,
  resultMode,
  retentionText,
  skippedFiles,
  workAfterDownload,
} from "@t3tools/client-runtime/boat/thread-work";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, FileIcon, GitBranchIcon } from "lucide-react";
import { useRef, useState } from "react";

import { ThreadStatusLine } from "../components/chat/ThreadStatusLine";
import { isWaking, wake } from "../components/machineSleep";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../components/ui/anchoredCopyToast";
import { Button, InlineButton } from "../components/ui/button";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Spinner } from "../components/ui/spinner";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { announce } from "../lib/announce";
import { formatBytes } from "../lib/formatBytes";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";
import { environmentSnapshotAtom } from "../state/shell";
import { openThreadCopyAtom } from "../state/threads";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { SavedWork } from "./SavedWork";
import { cloudStateAtom } from "./cloudState";
import {
  awaitsCopiesAtom,
  isConnectedAtom,
  isThreadGoneAtom,
  threadKeptByAtom,
  threadSends,
} from "./threadSends";

const NOTHING_ATOM = Atom.make(null);
const BRANCHES_KEY = "t3code:cloud-branches:v1";
const BRANCHES_LIMIT = 200;
const ThreadBranches = Schema.Array(ThreadBranch);

const shownWorkAtom = createShownWorkAtom({
  copyAtom: threadSends.copyAtom,
  keptByAtom: threadKeptByAtom,
  isConnectedAtom,
  openCopyAtom: (ref) => openThreadCopyAtom(ref),
});

/** What the running VM says of its checkout. Asked again after each run, and not during one. */
const answerAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return null;
    const { environmentId, threadId } = ref;
    const thread = get(environmentSnapshotAtom(environmentId))?.threads.find(
      ({ id }) => id === threadId,
    );
    if (!thread || thread.activeRunId !== null) return null;
    const answer = get(boatEnvironment.threadLosses({ environmentId, input: { threadId } }));
    const work = AsyncResult.getOrElse(answer, () => null)?.work ?? null;
    if (work === null) return null;
    const { latestRunCompletedAt: endedAt } = thread;
    return { work, endedAt: endedAt ? DateTime.formatIso(endedAt) : null };
  });
});

const powerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(environmentPresentations.connectionAtom(environmentId))?.sleep?.power ?? null,
  ),
);

const threadWork = createThreadWorkAtoms({
  starterIdsAtom: Atom.make((get) => [...get(threadSends.catalogValueAtom).entries.keys()]),
  cloudAtom: cloudStateAtom,
  descriptorAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(serverEnvironment.configValueAtom(environmentId))?.environment ?? null),
  ),
  isGoneAtom: isThreadGoneAtom,
  isConnectedAtom,
  powerAtom,
  copyAtom: threadSends.copyAtom,
  awaitsCopiesAtom,
  openCopyAtom: (ref) => openThreadCopyAtom(ref),
  answerAtom: (ref) => answerAtom(scopedThreadKey(ref)),
  shownCopyAtom: (ref) => shownWorkAtom(ref),
});

export const useWorkSource = (ref: ScopedThreadRef) => useAtomValue(threadWork.sourceAtom(ref));
export const useShownWork = (ref: ScopedThreadRef) => useAtomValue(threadWork.shownAtom(ref));

function readBranches(): ReadonlyArray<ThreadBranch> {
  try {
    return getLocalStorageItem(BRANCHES_KEY, ThreadBranches) ?? [];
  } catch {
    return [];
  }
}

const branchesAtom = Atom.make(readBranches()).pipe(Atom.keepAlive);

function rememberBranch(branch: ThreadBranch) {
  const others = appAtomRegistry
    .get(branchesAtom)
    .filter(({ threadId }) => threadId !== branch.threadId);
  const next = [...others.slice(1 - BRANCHES_LIMIT), branch];
  appAtomRegistry.set(branchesAtom, next);
  try {
    setLocalStorageItem(BRANCHES_KEY, next, ThreadBranches);
  } catch {
    // After a reload the line offers the branch again, and the machine gives the same one.
  }
}

/** One line about work that GitHub lacks. Null when there is none. */
export function useThreadWorkLine(ref: ScopedThreadRef | null) {
  const shown = useAtomValue(ref === null ? NOTHING_ATOM : threadWork.shownAtom(ref));
  return shown === null ? null : <ThreadWorkLine key={shown.threadId} shown={shown} />;
}

function ThreadWorkLine({ shown }: { readonly shown: ShownThreadWork }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, work } = shown;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const branch = useBranch(shown);
  const source = useSource(shown);
  const attempt = useAtomValue(threadWork.attemptAtom(shown.threadId));
  const isComplete = hasAllWork(branch, shown);
  const sleep = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.sleep,
  );
  const isConnected = useAtomValue(isConnectedAtom(environmentId));
  const action = threadWorkAction(shown, source ?? false);
  // A machine that failed can lose work, which the banner above the composer says first.
  const canWake =
    action === "wake" && !isConnected && sleep?.power !== "failed" && !(sleep && isWaking(sleep));
  const hasDetails = work !== null && work.leftOut.some(({ paths }) => paths.length > 0);
  const skipped = skippedFiles(branch, shown);
  const amount = skipped ? leftOutText(skipped, m) : work && threadWorkAmount(work, m);
  const noProject = shown.source === "empty" || shown.source === "files";
  const isWholeFolder = countsWholeFolder(shown.source, work);
  const saved = "copyId" in shown && shown.work.savedAt ? shown : null;
  const origin = useWorkSource(shown);
  const retention = !saved && retentionText(origin, m);
  let label;
  if (branch && isComplete && "folder" in branch) {
    label = gt`Downloaded to ${{ place: branch.place }}`;
  } else if (
    "copyId" in shown &&
    (shown.missing.includes("earlier-turns") ||
      shown.work.state === "coming" ||
      shown.work.state === "unreadable" ||
      shown.work.state === "too-large" ||
      (saved &&
        (saved.work.state !== "saved" ||
          namedLeftOut(saved.work).length ||
          saved.work.folderRepositories?.length ||
          saved.work.savedAt !== saved.savedAt ||
          saved.freshness !== "current")))
  ) {
    label = gt`Incomplete copy`;
  } else if (saved && noProject && saved.work.savedAt) {
    label = gt`Saved ${{ time: formatDayAwareTimestamp(saved.work.savedAt, timestampFormat, undefined, undefined, m) }}`;
  } else if (noProject && amount === null) {
    label =
      (work && folderHistoryText(work, m)) ??
      gt`T3 Code cannot tell what is only on the cloud machine.`;
  } else if (action === "lost") {
    label =
      amount === null
        ? gt`The cloud machine may have had work that is not on GitHub`
        : isWholeFolder
          ? gt`Was on the cloud machine: ${{ amount }}`
          : gt`Was only on the cloud machine: ${{ amount }}`;
  } else if (action === "branch" && branch !== null && "branch" in branch && isComplete) {
    label = gt`In your branch ${{ branch: branch.branch }}`;
  } else if (amount === null) {
    label = gt`The cloud machine may have work that is not on GitHub`;
  } else {
    label = isWholeFolder
      ? gt`On the cloud machine: ${{ amount }}`
      : noProject
        ? gt`Only on the cloud machine: ${{ amount }}`
        : gt`Not on GitHub: ${{ amount }}`;
  }
  return (
    <ThreadStatusLine
      wrap={!!retention && !isComplete}
      icon={noProject ? <FileIcon /> : <GitBranchIcon />}
      label={retention && !isComplete ? `${label} · ${retention}` : label}
      action={
        <>
          {"copyId" in shown ? <SavedWork copy={shown} /> : null}
          {action === "branch" || action === "folder" || attempt.state !== "idle" ? (
            <BranchButton shown={shown} />
          ) : hasDetails ? (
            <Popover>
              <PopoverTrigger render={<InlineButton />}>
                <T>Details</T>
              </PopoverTrigger>
              <PopoverPopup
                align="end"
                side="top"
                width="md"
                aria-label={
                  isWholeFolder
                    ? gt`On the cloud machine`
                    : noProject
                      ? gt`Only on the cloud machine`
                      : gt`Work not on GitHub`
                }
              >
                <div className="flex flex-col gap-3">
                  <LeftOut work={work} disk={shown.disk} />
                  {canWake ? (
                    <Button
                      size="sm"
                      className="self-end"
                      onClick={() => void wake({ environmentId })}
                    >
                      <T context="verb, starts a machine that sleeps">Wake</T>
                    </Button>
                  ) : null}
                </div>
              </PopoverPopup>
            </Popover>
          ) : canWake && !saved ? (
            <InlineButton onClick={() => void wake({ environmentId })}>
              <T context="verb, starts a machine that sleeps">Wake</T>
            </InlineButton>
          ) : null}
        </>
      }
    />
  );
}

/** The last branch that this client made of the thread's work. It can lack what came later. */
export const useBranch = (copy: ScopedThreadRef | null) =>
  useAtomValue(
    branchesAtom,
    (branches) => branches.find(({ threadId }) => threadId === copy?.threadId) ?? null,
  );

/** Null when the VM cannot hand over the work. */
export function useSource(shown: ShownThreadWork | null) {
  const source = useAtomValue(shown ? threadWork.sourceAtom(shown) : NOTHING_ATOM);
  const power = useAtomValue(shown ? powerAtom(shown.environmentId) : NOTHING_ATOM);
  return shown && canFetchWork(shown, power, source) ? source : null;
}

/** Makes a branch of the thread's work, or shows the one that has it. */
export function BranchButton(props: {
  readonly shown: ShownThreadWork;
  /** Beside text of the same color, where a link would not stand out. */
  readonly isOutlined?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = props.shown;
  const attempt = useAtomValue(threadWork.attemptAtom(threadId));
  const setAttempt = (next: BranchAttempt) =>
    appAtomRegistry.set(threadWork.attemptAtom(threadId), next);
  const shown = attempt.state === "nothing" ? attempt.shown : props.shown;
  const branch = useBranch(shown);
  const source = useSource(shown);
  const folder = source ? resultMode(source) === "folder" : !!branch && "folder" in branch;
  const [picked, setPicked] = useState<string | null>(null);
  const [createdCount, setCreatedCount] = useState(0);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isConnected = useAtomValue(isConnectedAtom(environmentId));
  const kept = useAtomValue(threadKeptByAtom(environmentId));
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const newestCopy = useAtomValue(threadSends.copyAtom(environmentId))?.copy ?? null;
  const projects = useProjects();
  const machines = new Map(
    [...presentations].map(([id, { connection, entry }]) => [
      id,
      { label: entry.target.label, isConnected: connection.phase === "connected" },
    ]),
  );
  const plan = branchPlan({
    shown,
    source,
    newestCopy,
    kept,
    projects,
    machines,
    branch,
    attempt,
    picked,
  });
  const { away, copy, isComplete, target, targets } = plan;
  const skipped = skippedFiles(branch, shown);
  const isPending = attempt.state === "preparing" || attempt.state === "downloading";
  const isAsking = attempt.state === "asking";
  const machine = target?.machine ?? target?.project?.title ?? "";
  const copiedAt =
    copy?.work.savedAt &&
    formatDayAwareTimestamp(copy.work.savedAt, timestampFormat, undefined, undefined, m);

  const create = async (chosen: BranchTarget) => {
    const session = appAtomRegistry.get(environmentSession.sessionStateAtom(chosen.hostId));
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(chosen.hostId));
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.makeThreadBranch,
      {
        shown,
        source: plan.isFallback ? null : source,
        target: chosen,
        environment: config?.environment,
        homeCwd: config?.homeDirectory ?? config?.cwd,
        session: AsyncResult.getOrElse(session, () => null),
        ...(attempt.state === "asking" && { agreed: attempt.prepared }),
        setAttempt,
      },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag !== "Success" || result.value === null) return;
    const made = result.value;
    rememberBranch(made);
    setCreatedCount((count) => count + 1);
    if ("folder" in made) {
      announce(gt`Folder saved`);
      if (isConnected)
        appAtomRegistry.refresh(
          boatEnvironment.threadLosses({ environmentId, input: { threadId } }),
        );
      return;
    }
    announce(
      made.created
        ? m(msg`Branch created: ${{ branch: made.branch }}`)
        : m(msg("You already have this branch")),
    );
  };

  return (
    <Popover
      onOpenChange={(open) => {
        if (!open && !isPending) setAttempt({ state: "idle" });
        if (open && isConnected && branch) {
          const query = boatEnvironment.threadLosses({ environmentId, input: { threadId } });
          if (!appAtomRegistry.get(query).waiting) appAtomRegistry.refresh(query);
        }
      }}
    >
      <PopoverTrigger
        render={props.isOutlined ? <Button size="xs" variant="outline" /> : <InlineButton />}
      >
        {folder
          ? isPending
            ? gt`Downloading…`
            : isComplete
              ? gt`Show folder`
              : gt`Download folder`
          : isPending
            ? gt`Creating branch…`
            : isComplete
              ? gt`Show branch`
              : gt`Create branch`}
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        side="top"
        width="md"
        aria-label={folder ? gt`Download folder` : gt`Work not on GitHub`}
      >
        <div className="flex flex-col gap-3 text-sm">
          {branch === null ? null : (
            <CreatedBranch key={createdCount} branch={branch} isCurrent={isComplete || !!skipped} />
          )}
          {branch && "folder" in branch && shown.source === "files" ? (
            <p>
              <T>Keep the original folder. It can have files that this copy lacks, such as .env.</T>
            </p>
          ) : null}
          {isComplete || skipped ? null : (
            <div className="flex flex-col gap-1">
              {folder ? (
                <p>
                  {source?.source === "empty"
                    ? gt`The new folder goes in your home folder.`
                    : gt`The new folder goes next to the original. The original stays as it is.`}
                </p>
              ) : null}
              {shown.repository && <MiddleTruncate value={shown.repository} />}
              <p className="text-muted-foreground text-xs">
                <T>T3 Code did not check this work. Look through it before you run it.</T>
              </p>
            </div>
          )}
          {shown.work === null ? null : (
            <LeftOut
              work={plan.fetches || isComplete ? workAfterDownload(shown.work) : shown.work}
              disk={shown.disk}
            />
          )}
          {isComplete || attempt.state === "nothing" ? null : away !== null ? (
            <p className="text-muted-foreground text-xs">
              {folder
                ? gt`Connect ${{ machine: away }} to download this folder.`
                : targets.length > 0
                  ? gt`${{ machine: away }} is not connected. The branch goes into another checkout of this project.`
                  : gt`${{ machine: away }} is not connected. Connect it to create the branch there.`}
            </p>
          ) : plan.isHomeless && targets.length > 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>
                The project that this thread came from is not available. The branch goes into
                another checkout of it.
              </T>
            </p>
          ) : null}
          {attempt.state === "failed" ? (
            <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
              {threadBranchErrorText(attempt.error, m, folder)}
            </p>
          ) : null}
          {plan.isFallback && copiedAt ? (
            <p className="text-warning-foreground text-xs">
              {gt`You can create the branch from the copy of ${{ time: copiedAt }}. It may lack newer work.`}
            </p>
          ) : copy && copiedAt && plan.isOlder ? (
            <p className="text-warning-foreground text-xs">{olderWorkText(copy, copiedAt, m)}</p>
          ) : null}
          {attempt.state === "nothing" ? (
            <p role="status" className="text-xs">
              {folder
                ? gt`There are no files to download.`
                : gt`There is nothing left to put on a branch.`}
            </p>
          ) : attempt.state === "asking" ? (
            <p role="alert" className="text-sm">
              {folder
                ? gt`This download needs about ${{ size: formatBytes(attempt.prepared.ticket.bytes) }} on ${{ machine }}.`
                : gt`With its branch checked out, this work takes about ${{ size: formatBytes(attempt.prepared.ticket.bytes) }} on ${{ machine }}.`}
            </p>
          ) : attempt.state === "downloading" ? (
            <p role="status" className="text-muted-foreground text-xs">
              {gt`${{ machine }} is downloading the work.`}
            </p>
          ) : attempt.state === "preparing" && plan.fetches && isConnected ? (
            <p role="status" className="text-muted-foreground text-xs">
              <T>The cloud machine is preparing the work.</T>
            </p>
          ) : plan.fetches && !isConnected && (isPending || !isComplete) ? (
            <p className="text-muted-foreground text-xs">
              <T>If the cloud machine sleeps, it wakes for this. That can take a minute.</T>
            </p>
          ) : null}
          {attempt.state === "nothing" || (target === undefined && away !== null) ? null : (
            <CreateBranch
              folder={folder}
              targets={targets}
              target={target}
              createdIn={isComplete ? (branch?.place ?? null) : null}
              isPending={isPending}
              isAsking={isAsking}
              onPick={setPicked}
              onCreate={(chosen) => void create(chosen)}
            />
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function CreateBranch(props: {
  readonly folder: boolean;
  readonly targets: ReadonlyArray<BranchTarget>;
  readonly target: BranchTarget | undefined;
  /** Where the user has it already. */
  readonly createdIn: string | null;
  readonly isPending: boolean;
  /** Whether the user has to agree to the download first. */
  readonly isAsking: boolean;
  readonly onPick: (key: string) => void;
  readonly onCreate: (target: BranchTarget) => void;
}) {
  const { createdIn, isAsking, isPending, onCreate, onPick, target, targets } = props;
  if (target === undefined) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>None of your connected machines has this project</T>
      </p>
    );
  }
  return (
    <div
      className={
        targets.length > 1 ? "flex flex-col items-end gap-2" : "flex items-center justify-end gap-2"
      }
    >
      {targets.length > 1 ? (
        <TargetSelect
          targets={targets}
          target={target}
          isDisabled={isPending || isAsking}
          onPick={onPick}
        />
      ) : target.place === createdIn ? null : (
        <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
          {target.place}
        </span>
      )}
      <Button
        size="sm"
        variant={createdIn === null ? "default" : "outline"}
        disabled={isPending}
        onClick={() => onCreate(target)}
      >
        {isPending ? <Spinner className="size-3.5" /> : null}
        {isAsking || props.folder ? (
          <T>Download</T>
        ) : createdIn === null ? (
          <T>Create branch</T>
        ) : (
          <T>Create again</T>
        )}
      </Button>
    </div>
  );
}

/** In which of several checkouts the branch goes. */
function TargetSelect(props: {
  readonly targets: ReadonlyArray<BranchTarget>;
  readonly target: BranchTarget;
  readonly isDisabled: boolean;
  readonly onPick: (key: string) => void;
}) {
  const gt = useGT();
  const items = props.targets.map((target) => ({ value: target.key, label: target.place }));
  return (
    <div className="w-full min-w-0">
      <Select
        items={items}
        value={props.target.key}
        disabled={props.isDisabled}
        onValueChange={(value) => value !== null && props.onPick(value)}
      >
        <SelectTrigger
          size="sm"
          aria-label={props.target.project ? gt`Project for the branch` : gt`Machine`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map(({ label, value }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** What no branch brings along, by kind. */
function LeftOut(props: { readonly work: BoatThreadWork; readonly disk: ShownThreadWork["disk"] }) {
  const { disk, work } = props;
  const m = useMessages();
  const leftOut = namedLeftOut(work);
  const ignored = ignoredFilesText(work, m);
  const history = folderHistoryText(work, m);
  if (leftOut.length === 0 && ignored === null && !history) return null;
  return (
    <section className="flex flex-col gap-1.5 text-sm">
      <h3 className="font-medium text-muted-foreground text-xs">
        {work.savedAt !== null && work.state === "none" ? (
          disk === "kept" ? (
            <T>On the cloud machine</T>
          ) : (
            <T>Was on the cloud machine</T>
          )
        ) : disk === "kept" ? (
          <T>Stays on the cloud machine</T>
        ) : (
          <T>Was only on the cloud machine</T>
        )}
      </h3>
      {leftOut.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {leftOut.map((entry) => (
            <li key={entry.reason} className="wrap-anywhere">
              <p>{leftOutText(entry, m)}</p>
              {entry.reason !== "unreadable" && entry.paths.length > 0 ? (
                <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">
                  <bdi dir="ltr">{entry.paths.join(", ")}</bdi>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {history && <p className="wrap-anywhere text-muted-foreground text-xs">{history}</p>}
      {ignored === null ? null : (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">{ignored}</p>
      )}
    </section>
  );
}

function CreatedBranch(props: { readonly branch: ThreadBranch; readonly isCurrent: boolean }) {
  const { branch, isCurrent } = props;
  const gt = useGT();
  const m = useMessages();
  const folder = "folder" in branch;
  const name = folder ? branch.folder : branch.branch;
  const copyLabel = folder ? gt`Copy path` : gt`Copy branch name`;
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="font-medium text-muted-foreground text-xs">
        {folder ? (
          gt`Folder saved`
        ) : branch.created || !isCurrent ? (
          <T>Branch created</T>
        ) : (
          <T>You already have this branch</T>
        )}
      </p>
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 select-text wrap-anywhere font-mono text-xs">{name}</span>
        <SharedTooltipTrigger
          render={
            <Button
              ref={ref}
              // The button that had the focus is gone.
              autoFocus
              size="icon-xs"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : copyLabel}
              onClick={() => copyToClipboard(name, undefined)}
            />
          }
          label={isCopied ? gt`Copied` : copyLabel}
        >
          {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
        </SharedTooltipTrigger>
      </div>
      <p className="truncate text-muted-foreground text-xs">{branch.place}</p>
      {folder && branch.skipped ? (
        <p className="wrap-anywhere text-warning-foreground text-xs">
          {gt`Not downloaded: ${{ paths: branch.skipped.paths.join(", ") }}`}
        </p>
      ) : null}
      {isCurrent ? null : (
        <p className="text-warning-foreground text-xs">
          {folder ? gt`This folder may lack newer work.` : gt`This branch may lack newer work.`}
        </p>
      )}
    </div>
  );
}
