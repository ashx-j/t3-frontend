import { useAtomValue } from "@effect/atom-react";
import {
  createShownWorkAtom,
  hasAllWork,
  ignoredFilesText,
  leftOutText,
  namedLeftOut,
  olderWorkText,
  ThreadBranch,
  threadBranchErrorText,
  threadWorkAction,
  type ThreadWorkAction,
  threadWorkAmount,
  type ThreadWorkTarget,
  threadWorkTargets,
  workKey,
} from "@t3tools/client-runtime/boat/thread-work";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, GitBranchIcon } from "lucide-react";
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
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { openThreadCopyAtom } from "../state/threads";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { isConnectedAtom, threadKeptByAtom, threadSends } from "./threadSends";

const NO_COPY_ATOM = Atom.make(null);
const BRANCHES_KEY = "t3code:cloud-branches:v1";
const BRANCHES_LIMIT = 200;
const ThreadBranches = Schema.Array(ThreadBranch);

const shownWorkAtom = createShownWorkAtom({
  copyAtom: threadSends.copyAtom,
  keptByAtom: threadKeptByAtom,
  isConnectedAtom,
  openCopyAtom: (ref) => openThreadCopyAtom(ref),
});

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

/** What came of the last press of the button. */
type Attempt =
  | { readonly state: "idle" }
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly error: unknown };

/** One line about a cloud thread's work that GitHub lacks. Null when there is none. */
export function useThreadWorkLine(ref: ScopedThreadRef | null) {
  const copy = useAtomValue(ref === null ? NO_COPY_ATOM : shownWorkAtom(ref));
  const action = copy && threadWorkAction(copy);
  return copy === null || action === null ? null : (
    <ThreadWorkLine key={copy.threadId} copy={copy} work={copy.work} action={action} />
  );
}

function ThreadWorkLine(props: {
  readonly copy: BoatThreadCopy;
  readonly work: BoatThreadWork;
  readonly action: ThreadWorkAction;
}) {
  const gt = useGT();
  const m = useMessages();
  const { action, copy, work } = props;
  const { environmentId } = copy;
  const branch = useBranch(copy);
  const sleep = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.sleep,
  );
  // A machine that failed can lose work, which the banner above the composer says first.
  const canWake = action === "wake" && sleep?.power !== "failed" && !(sleep && isWaking(sleep));
  const hasDetails = namedLeftOut(work).some(({ paths }) => paths.length > 0);
  const amount = threadWorkAmount(work, m);
  const label =
    action === "lost"
      ? amount === null
        ? gt`The cloud machine may have had work that is not on GitHub`
        : gt`Was only on the cloud machine: ${{ amount }}`
      : action === "branch" && branch !== null && hasAllWork(branch, copy)
        ? gt`In your branch ${{ branch: branch.branch }}`
        : amount === null
          ? gt`The cloud machine may have work that is not on GitHub`
          : gt`Not on GitHub: ${{ amount }}`;
  return (
    <ThreadStatusLine
      icon={<GitBranchIcon />}
      label={label}
      action={
        action === "branch" ? (
          <BranchButton copy={copy} work={work} />
        ) : hasDetails ? (
          <Popover>
            <PopoverTrigger render={<InlineButton />}>
              <T>Details</T>
            </PopoverTrigger>
            <PopoverPopup align="end" side="top" width="md" aria-label={gt`Work not on GitHub`}>
              <div className="flex flex-col gap-3">
                <LeftOut copy={copy} work={work} />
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
        ) : canWake ? (
          <InlineButton onClick={() => void wake({ environmentId })}>
            <T context="verb, starts a machine that sleeps">Wake</T>
          </InlineButton>
        ) : null
      }
    />
  );
}

/** The last branch that this client made of the thread's work. It can lack what came later. */
export const useBranch = (copy: BoatThreadCopy | null) =>
  useAtomValue(
    branchesAtom,
    (branches) => branches.find(({ threadId }) => threadId === copy?.threadId) ?? null,
  );

/** Makes a branch of the work that came home, or shows the one that has it. */
export function BranchButton(props: {
  readonly copy: BoatThreadCopy;
  readonly work: BoatThreadWork;
  /** Beside text of the same color, where a link would not stand out. */
  readonly isOutlined?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { copy, work } = props;
  const branch = useBranch(copy);
  const isComplete = branch !== null && hasAllWork(branch, copy);
  const [attempt, setAttempt] = useState<Attempt>({ state: "idle" });
  const [picked, setPicked] = useState<string | null>(null);
  const [createdCount, setCreatedCount] = useState(0);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const targets = useTargets(copy);
  const target =
    targets.find((candidate) => keyOf(candidate) === picked) ??
    (isComplete ? targets.find(({ place }) => place === branch.place) : undefined) ??
    targets[0];
  const older =
    work.savedAt === null
      ? null
      : olderWorkText(
          copy,
          formatDayAwareTimestamp(work.savedAt, timestampFormat, undefined, undefined, m),
          m,
        );

  const create = async ({ hostId, place, project }: PlacedTarget) => {
    const { environmentId, threadId } = copy;
    setAttempt({ state: "pending" });
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.createThreadBranch,
      { environmentId: hostId, input: { environmentId, threadId, projectId: project.id } },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Success") {
      const { savedAt } = result.value;
      rememberBranch({
        ...result.value,
        threadId,
        place,
        ...(savedAt === work.savedAt ? { workKey: workKey(copy.endedAt, work) } : {}),
      });
      setAttempt({ state: "idle" });
      setCreatedCount((count) => count + 1);
      announce(
        result.value.created
          ? m(msg`Branch created: ${{ branch: result.value.branch }}`)
          : m(msg("You already have this branch")),
      );
    } else {
      setAttempt({ state: "failed", error: squashAtomCommandFailure(result) });
    }
  };

  return (
    <Popover>
      <PopoverTrigger
        render={props.isOutlined ? <Button size="xs" variant="outline" /> : <InlineButton />}
      >
        {attempt.state === "pending"
          ? gt`Creating branch…`
          : isComplete
            ? gt`Show branch`
            : gt`Create branch`}
      </PopoverTrigger>
      <PopoverPopup align="end" side="top" width="md" aria-label={gt`Work not on GitHub`}>
        <div className="flex flex-col gap-3 text-sm">
          {branch === null ? null : (
            <CreatedBranch key={createdCount} branch={branch} isComplete={isComplete} />
          )}
          {isComplete ? null : (
            <div className="flex flex-col gap-1">
              <MiddleTruncate value={copy.repository} />
              <p className="text-muted-foreground text-xs">
                <T>T3 Code did not check this work. Look through it before you run it.</T>
              </p>
            </div>
          )}
          {older === null ? null : <p className="text-warning-foreground text-xs">{older}</p>}
          <LeftOut copy={copy} work={work} />
          {attempt.state === "failed" ? (
            <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
              {threadBranchErrorText(attempt.error, m)}
            </p>
          ) : null}
          <CreateBranch
            targets={targets}
            target={target}
            createdIn={isComplete ? branch.place : null}
            isPending={attempt.state === "pending"}
            onPick={setPicked}
            onCreate={(picked) => void create(picked)}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function CreateBranch(props: {
  readonly targets: ReadonlyArray<PlacedTarget>;
  readonly target: PlacedTarget | undefined;
  /** Where the user has it already. */
  readonly createdIn: string | null;
  readonly isPending: boolean;
  readonly onPick: (key: string) => void;
  readonly onCreate: (target: PlacedTarget) => void;
}) {
  const { createdIn, isPending, onCreate, onPick, target, targets } = props;
  if (target === undefined) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>None of your connected machines has this project</T>
      </p>
    );
  }
  return (
    <div className="flex items-center justify-end gap-2">
      {targets.length > 1 ? (
        <TargetSelect targets={targets} target={target} isDisabled={isPending} onPick={onPick} />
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
        {createdIn === null ? <T>Create branch</T> : <T>Create again</T>}
      </Button>
    </div>
  );
}

interface PlacedTarget extends ThreadWorkTarget {
  /** The project and its machine, as the user knows them. */
  readonly place: string;
}

function useTargets(copy: BoatThreadCopy): ReadonlyArray<PlacedTarget> {
  const kept = useAtomValue(threadKeptByAtom(copy.environmentId));
  const machines = useAtomValue(threadSends.catalogValueAtom, ({ entries }) => entries);
  const projects = useProjects();
  return threadWorkTargets(kept, projects, copy).map((target) => ({
    ...target,
    place: [target.project.title, machines.get(target.hostId)?.target.label]
      .filter((part) => part !== undefined)
      .join(" · "),
  }));
}

const keyOf = ({ hostId, project }: ThreadWorkTarget) => `${hostId}:${project.id}`;

/** In which of several checkouts the branch goes. */
function TargetSelect(props: {
  readonly targets: ReadonlyArray<PlacedTarget>;
  readonly target: PlacedTarget;
  readonly isDisabled: boolean;
  readonly onPick: (key: string) => void;
}) {
  const gt = useGT();
  const items = props.targets.map((target) => ({ value: keyOf(target), label: target.place }));
  return (
    <div className="min-w-0 flex-1">
      <Select
        items={items}
        value={keyOf(props.target)}
        disabled={props.isDisabled}
        onValueChange={(value) => value !== null && props.onPick(value)}
      >
        <SelectTrigger size="sm" aria-label={gt`Project for the branch`}>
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
function LeftOut({ copy, work }: { readonly copy: BoatThreadCopy; readonly work: BoatThreadWork }) {
  const m = useMessages();
  const leftOut = namedLeftOut(work);
  const ignored = ignoredFilesText(work, m);
  if (leftOut.length === 0 && ignored === null) return null;
  return (
    <section className="flex flex-col gap-1.5 text-sm">
      <h3 className="font-medium text-muted-foreground text-xs">
        {work.savedAt !== null && work.state === "none" ? (
          copy.disk === "kept" ? (
            <T>On the cloud machine</T>
          ) : (
            <T>Was on the cloud machine</T>
          )
        ) : copy.disk === "kept" ? (
          <T>Stays on the cloud machine</T>
        ) : (
          <T>Was only on the cloud machine</T>
        )}
      </h3>
      {leftOut.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {leftOut.map((entry) => (
            <li key={entry.reason}>
              <p>{leftOutText(entry, m)}</p>
              {entry.paths.length > 0 ? (
                <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">
                  <bdi dir="ltr">{entry.paths.join(", ")}</bdi>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {ignored === null ? null : (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">{ignored}</p>
      )}
    </section>
  );
}

function CreatedBranch(props: { readonly branch: ThreadBranch; readonly isComplete: boolean }) {
  const { branch, isComplete } = props;
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="font-medium text-muted-foreground text-xs">
        {branch.created ? <T>Branch created</T> : <T>You already have this branch</T>}
      </p>
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 select-text wrap-anywhere font-mono text-xs">
          {branch.branch}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              ref={ref}
              // The button that had the focus is gone.
              autoFocus
              size="icon-xs"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : gt`Copy branch name`}
              onClick={() => copyToClipboard(branch.branch, undefined)}
            />
          }
          label={isCopied ? gt`Copied` : gt`Copy branch name`}
        >
          {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
        </SharedTooltipTrigger>
      </div>
      <p className="truncate text-muted-foreground text-xs">{branch.place}</p>
      {isComplete ? null : (
        <p className="text-warning-foreground text-xs">
          <T>This branch may lack newer work.</T>
        </p>
      )}
    </div>
  );
}
