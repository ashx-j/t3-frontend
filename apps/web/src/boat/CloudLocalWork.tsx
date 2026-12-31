import { useAtomValue } from "@effect/atom-react";
import {
  takesLocalWork,
  localWorkChoice,
  type LocalWorkChoice,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  countTaken,
  goesAlong,
  hasLocalWork,
  keepsChangesHere,
  localFolderHistoryText,
  localWorkCount,
  localWorkText,
  type ProjectWork,
  sentFolderText,
  takesLikelySecret,
  takesUncommitted,
  uncommittedFiles,
  withoutChangesText,
} from "@t3tools/client-runtime/boat/local-work";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { type BoatLocalWork, isLikelySecret } from "@t3tools/contracts/boat/localWork";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { msg, part, plural, useMessages } from "gt-react";
import { CloudAlertIcon, CloudOffIcon, CloudUploadIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent } from "react";

import { ComposerControl } from "../components/chat/ComposerControl";
import { useComposerMenuProps } from "../components/chat/composerEventScope";
import { ComposerContextLabel } from "../components/ComposerContextLabel";
import { Button } from "../components/ui/button";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Switch } from "../components/ui/switch";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";
import { subscribeDocumentReturn } from "../lib/documentActivity";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { useProject } from "../state/entities";
import { useEnvironmentConnectedWithConfig, useEnvironmentLabel } from "../state/environments";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { localWorkQuery } from "./localWork";
import { chooseLocalWork } from "./localWorkChoice";
import { useProjectWork } from "./useProjectWork";

const MAX_NAMES = 5;
/** The user often goes back and forth between 2 windows, and a read can take seconds. */
const FRESH_MS = 10_000;

/** Uncommitted changes in the project's folder while it has another branch than the base. */
interface ElsewhereChanges {
  readonly branch: string;
  readonly count: number;
}

export function Section({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-muted-foreground text-xs">{title}</h3>
      {children}
    </section>
  );
}

export function CommitsTitle({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  const count = work.commits;
  return (
    <span>
      {m(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} unpushed commit`,
            other: part`${{ count }} unpushed commits`,
          },
        )}`,
      )}
    </span>
  );
}

export function ChangesTitle({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  const count = uncommittedFiles(work);
  return (
    <span>
      {m(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} uncommitted change`,
            other: part`${{ count }} uncommitted changes`,
          },
        )}`,
      )}
    </span>
  );
}

/** The files behind the number, with the new ones that may hold a secret first. */
export function ChangedFiles({ work }: { readonly work: ProjectWork }) {
  const m = useMessages();
  const { changedFiles, untrackedFiles, untrackedPaths } = work;
  const shown = (work.changedPaths ?? untrackedPaths).slice(0, MAX_NAMES);
  const more = uncommittedFiles(work) - shown.length;
  const changed = m(
    msg`${plural(
      { count: changedFiles },
      {
        one: part`${{ count: changedFiles }} changed file`,
        other: part`${{ count: changedFiles }} changed files`,
      },
    )}`,
  );
  const added = m(
    msg`${plural(
      { count: untrackedFiles },
      {
        one: part`${{ count: untrackedFiles }} new file`,
        other: part`${{ count: untrackedFiles }} new files`,
      },
    )}`,
  );
  return (
    <div className="flex flex-col gap-1 text-muted-foreground text-xs">
      <p>
        {[...(changedFiles > 0 ? [changed] : []), ...(untrackedFiles > 0 ? [added] : [])].join(
          ", ",
        )}
      </p>
      {shown.length > 0 ? (
        <ul className="flex flex-col gap-0.5 border-border border-s ps-2.5">
          {shown.map((path) => {
            const isSecret = isLikelySecret(path);
            return (
              <li
                key={path}
                className={cn(
                  "flex min-w-0 items-center gap-1.5",
                  isSecret && "font-medium text-warning-foreground",
                )}
              >
                <MiddleTruncate value={path} />
                {isSecret ? (
                  <span className="flex shrink-0 items-center gap-1 font-normal">
                    <TriangleAlertIcon className="size-3" aria-hidden />
                    {m(msg("may hold a secret"))}
                  </span>
                ) : null}
              </li>
            );
          })}
          {more > 0 ? <li>{m(msg`and ${{ count: more }} more`)}</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

function LeftFiles({
  paths,
  title,
  total,
}: {
  readonly paths: ReadonlyArray<string>;
  readonly title: string;
  readonly total: number;
}) {
  const m = useMessages();
  const shown = paths.slice(0, MAX_NAMES);
  const more = total - shown.length;
  if (total === 0) return null;
  return (
    <div>
      <p>{title}</p>
      <p className="wrap-anywhere text-muted-foreground text-xs">
        <bdi dir="ltr">{shown.join(", ")}</bdi>
        {more > 0 ? ` ${m(msg`and ${{ count: more }} more`)}` : null}
      </p>
    </div>
  );
}

const NOTHING_LEFT: BoatLocalWork["leftBehind"] = {
  ignoredFiles: 0,
  ignoredPaths: [],
  lfsPaths: [],
  submodulePaths: [],
};

export function LeftBehind({
  children,
  elsewhere,
  title,
  work,
}: {
  readonly children?: ReactNode;
  readonly elsewhere?: ElsewhereChanges | null;
  readonly title: string;
  /** Null while nobody knows more than the children say. */
  readonly work: BoatLocalWork | null;
}) {
  const m = useMessages();
  const { ignoredFiles, ignoredPaths, lfsPaths, submodulePaths, more } =
    work?.leftBehind ?? NOTHING_LEFT;
  const shown = (count: number) => (more ? Math.min(MAX_NAMES, count) : count);
  const history = work && localFolderHistoryText(work, m);
  const isEmpty = !history && !more && ignoredFiles + lfsPaths.length + submodulePaths.length === 0;
  if (!children && !elsewhere && isEmpty) return null;
  return (
    <Section title={title}>
      {children}
      {elsewhere ? (
        <p className="wrap-anywhere">
          {m(
            msg`${plural(
              { count: elsewhere.count },
              {
                one: part`${{ count: elsewhere.count }} uncommitted change on ${{ branch: elsewhere.branch }}`,
                other: part`${{ count: elsewhere.count }} uncommitted changes on ${{ branch: elsewhere.branch }}`,
              },
            )}`,
          )}
        </p>
      ) : null}
      <LeftFiles
        title={m(msg("Excluded files"))}
        paths={ignoredPaths}
        total={shown(ignoredFiles)}
      />
      <LeftFiles
        title={m(msg("Contents of Git LFS files"))}
        paths={lfsPaths}
        total={shown(lfsPaths.length)}
      />
      <LeftFiles
        title={m(msg("Submodules and nested repositories"))}
        paths={submodulePaths}
        total={shown(submodulePaths.length)}
      />
      {history ? <p className="wrap-anywhere">{history}</p> : null}
      {more ? <p>{m(msg("Other files were also excluded."))}</p> : null}
    </Section>
  );
}

/** What a send took along, for the thread's page. */
export function SentLocalWork({
  work,
  isMove,
}: {
  readonly work: BoatLocalWork;
  readonly isMove: boolean;
}) {
  const m = useMessages();
  return (
    <div className="flex flex-col gap-4 text-sm">
      {work.folder || hasLocalWork(work) ? (
        <Section title={m(msg("Came along from your machine"))}>
          {work.folder ? <p>{sentFolderText(work.folder.files, isMove, m)}</p> : null}
          {work.commits > 0 ? <CommitsTitle work={work} /> : null}
          {uncommittedFiles(work) > 0 ? (
            <div className="flex flex-col gap-1">
              <ChangesTitle work={work} />
              <ChangedFiles work={work} />
            </div>
          ) : null}
        </Section>
      ) : null}
      <LeftBehind work={work} title={m(msg("Stayed on your machine"))} />
    </div>
  );
}

/** Why the uncommitted changes cannot go along. */
export function UnfinishedMerge({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  return (
    <p className="text-warning-foreground text-xs">
      {work.hasUnfinishedMerge
        ? m(msg("Stays here until you commit the merge."))
        : m(msg("Stays here until you resolve the merge conflicts and stage the files."))}
    </p>
  );
}

function DraftLocalWork({
  choice,
  elsewhere,
  onChoice,
  work,
}: {
  readonly choice: LocalWorkChoice;
  readonly elsewhere: ElsewhereChanges | null;
  readonly onChoice: (choice: LocalWorkChoice) => void;
  readonly work: BoatLocalWork;
}) {
  const m = useMessages();
  const { commits, githubBranch } = work;
  const staysHere = keepsChangesHere(work);
  const takesChanges = takesUncommitted(work, choice);
  return (
    <div className="flex flex-col gap-4 text-sm">
      {hasLocalWork(work) ? (
        <Section title={m(msg("Goes to Cloud"))}>
          {commits > 0 && (githubBranch !== null || choice === "none") ? (
            <div className="flex flex-col gap-1">
              <label className="flex items-center justify-between gap-3">
                <CommitsTitle work={work} />
                <Switch
                  size="sm"
                  checked={choice !== "none"}
                  onCheckedChange={(checked) => onChoice(checked ? "all" : "none")}
                />
              </label>
              {choice === "none" ? (
                <p className="text-muted-foreground text-xs">
                  {m(msg("The thread starts from what GitHub has of this branch."))}
                </p>
              ) : null}
            </div>
          ) : commits > 0 ? (
            <div>
              <CommitsTitle work={work} />
              <p className="text-muted-foreground text-xs">
                {m(msg("Not on GitHub yet, so always included."))}
              </p>
            </div>
          ) : null}
          {uncommittedFiles(work) > 0 ? (
            <div className="flex flex-col gap-1">
              <label className="flex items-center justify-between gap-3">
                <ChangesTitle work={work} />
                <Switch
                  size="sm"
                  checked={takesChanges}
                  disabled={staysHere}
                  onCheckedChange={(checked) => onChoice(checked ? "all" : "commits")}
                />
              </label>
              {staysHere ? (
                <UnfinishedMerge work={work} />
              ) : takesChanges ? (
                <ChangedFiles work={work} />
              ) : (
                <p className="text-muted-foreground text-xs">{m(msg("Stays on your machine."))}</p>
              )}
            </div>
          ) : null}
          {work.checkout === null ? (
            <p className="text-muted-foreground text-xs">
              {m(msg("Only commits can go, because no folder has this branch checked out."))}
            </p>
          ) : null}
        </Section>
      ) : null}
      <LeftBehind work={work} elsewhere={elsewhere} title={m(msg("Stays on your machine"))} />
    </div>
  );
}

function useChangesElsewhere(
  host: ScopedProjectRef,
  baseRef: string | null,
): ElsewhereChanges | null {
  const cwd = useProject(host)?.workspaceRoot;
  const { data: status } = useEnvironmentQuery(
    cwd === undefined || baseRef === null
      ? null
      : vcsEnvironment.status({ environmentId: host.environmentId, input: { cwd } }),
  );
  if (!status?.refName || status.refName === baseRef) return null;
  const count = status.workingTree.fileCount ?? status.workingTree.files.length;
  return count === 0 ? null : { branch: status.refName, count };
}

/** What goes along when the checkout could not be read or was not read yet. */
function UnreadLocalWork({ choice }: { readonly choice: LocalWorkChoice }) {
  const m = useMessages();
  return (
    <p>
      {choice === "all"
        ? m(msg("Unpushed commits and uncommitted changes go along."))
        : choice === "commits"
          ? m(msg("Unpushed commits go along."))
          : m(msg("The thread starts from what GitHub has of this branch."))}
    </p>
  );
}

/** Says what a cloud draft takes along of the work that GitHub lacks. Nothing if there is none. */
export function CloudLocalWork({ draftId }: { readonly draftId: DraftId }) {
  const draft = useComposerDraftStore((store) => store.getDraftSession(draftId));
  // A message on its way takes along what was chosen before.
  return draft?.cloud && takesLocalWork(draft.cloud) && !draft.promotedTo ? (
    <LocalWorkControl draftId={draftId} cloud={draft.cloud} baseRef={draft.branch} />
  ) : null;
}

function LocalWorkControl({
  baseRef,
  cloud,
  draftId,
}: {
  readonly baseRef: string | null;
  readonly cloud: NonNullable<DraftSessionState["cloud"]>;
  readonly draftId: DraftId;
}) {
  const m = useMessages();
  const menuProps = useComposerMenuProps();
  const hostId = cloud.source.environmentId;
  const isServed = useAtomValue(serverEnvironment.configValueAtom(hostId), servesBoat);
  const isConnected = useEnvironmentConnectedWithConfig(hostId);
  const isDenied = useEnvironmentScopeDenied(hostId, AuthFilesystemReadScope);
  const machine = useEnvironmentLabel(hostId) ?? "";
  const remote = cloud.starterId !== hostId;
  const { status, cwd, branch, remoteName, ...onMachine } = useProjectWork(cloud, baseRef);
  const query = !remote && isServed && !isDenied ? localWorkQuery(cloud, baseRef) : null;
  const local = useEnvironmentQuery(query);
  const work: ProjectWork | null = remote ? onMachine.work : local.data;
  const { dataUpdatedAt, error } = remote ? status : local;
  const elsewhere = useChangesElsewhere(cloud.source, remote ? branch : isServed ? baseRef : null);
  const { isPending, refresh } = useEnvironmentQueryRefresh(query);
  const readAgain = useEffectEvent(() => {
    if (query !== null && !isPending()) refresh();
  });
  const readOnReturn = useEffectEvent(() => {
    const isFresh =
      error === null &&
      work !== null &&
      !keepsChangesHere(work) &&
      Date.now() - dataUpdatedAt < FRESH_MS;
    if (!isFresh) readAgain();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the user changes files in other apps, and no event tells about it
  useEffect(() => subscribeDocumentReturn(readOnReturn), []);

  const headSha = status.data === null ? null : status.data.headSha;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- counting unpushed commits can wait for a fetch on the project's machine, which has to be over before the send
  useEffect(() => {
    if (!cwd || headSha === null || cloud.project?.source === "files") return;
    void runAtomCommand(
      appAtomRegistry,
      boatEnvironment.prepareProjectWork,
      { source: hostId, cwd, base: baseRef, remote: remoteName },
      { reportFailure: false, reportDefect: false },
    );
  }, [cwd, hostId, baseRef, remoteName, headSha, cloud.project?.source]);

  const failure = !isConnected
    ? remote
      ? m(msg("Reconnect the project machine."))
      : null
    : isDenied
      ? m(msg`This connection lacks permission to see files on ${{ machine }}.`)
      : error;
  const found = failure === null ? work : null;
  if (cloud.project?.source === "files" && (found === null || found.folder || found.unborn))
    return null;
  if (!remote && (!isServed || (found === null && failure === null && !isConnected))) return null;
  if (!remote && found !== null && !hasLocalWork(found) && elsewhere === null) return null;
  const choice = localWorkChoice(cloud, found);
  const summarize = () => {
    if (found === null) {
      const reading = failure === null && (!remote || status.data === null);
      return {
        Icon: reading ? CloudUploadIcon : CloudAlertIcon,
        count: reading ? "…" : null,
        label:
          choice === "none"
            ? m(msg("Without local work"))
            : reading
              ? m(msg("Reading local work"))
              : choice === "all"
                ? m(msg("With local work, not checked"))
                : m(msg("With commits, not checked")),
        mayTakeSecret: false,
      };
    }
    if (found.detachedHead) {
      return {
        Icon: CloudUploadIcon,
        count: found.detachedHead.slice(0, 7),
        label: m(msg`From detached HEAD ${{ commit: found.detachedHead.slice(0, 7) }}`),
        mayTakeSecret: takesLikelySecret(found, choice),
      };
    }
    if (remote && !elsewhere && !hasLocalWork(found)) {
      return !goesAlong(found, choice) && found.githubBranch
        ? {
            Icon: CloudOffIcon,
            count: "0",
            label: m(msg("Without local work")),
            mayTakeSecret: false,
          }
        : {
            Icon: CloudUploadIcon,
            count: null,
            label: m(msg("With commits, not checked")),
            mayTakeSecret: false,
          };
    }
    if (!hasLocalWork(found)) {
      const changes = elsewhere?.count ?? 0;
      return {
        Icon: CloudOffIcon,
        count: `0/${changes}`,
        label: withoutChangesText(changes, m),
        mayTakeSecret: false,
      };
    }
    const mayTakeSecret = takesLikelySecret(found, choice);
    return {
      Icon: mayTakeSecret
        ? TriangleAlertIcon
        : countTaken(found, choice) === 0
          ? CloudOffIcon
          : CloudUploadIcon,
      count: localWorkCount(found, choice),
      label: localWorkText(found, choice, m),
      mayTakeSecret,
    };
  };
  const { Icon, count, label, mayTakeSecret } = summarize();
  return (
    <Popover onOpenChange={(open) => open && readAgain()}>
      <PopoverTrigger
        render={<ComposerControl size="xs" />}
        className="min-w-0 flex-initial justify-start"
        aria-label={m(
          msg`Local work: ${{ summary: mayTakeSecret ? `${label}, ${m(msg("may hold a secret"))}` : label }}`,
        )}
        data-composer-context-control
      >
        <Icon
          className={cn("size-3 shrink-0", mayTakeSecret && "text-warning-foreground")}
          aria-hidden
        />
        {count === null ? null : (
          <span className="hidden tabular-nums group-data-[compact]/composer-context:inline">
            {count}
          </span>
        )}
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        side="top"
        width="md"
        aria-label={m(msg("Local work"))}
        {...menuProps}
      >
        {found === null ? (
          <div className="flex flex-col items-start gap-3 text-sm">
            <UnreadLocalWork choice={choice} />
            {remote ? (
              <label className="flex w-full items-center justify-between gap-3">
                {m(msg("Include uncommitted changes"))}
                <Switch
                  size="sm"
                  checked={choice === "all"}
                  onCheckedChange={(checked) =>
                    chooseLocalWork(draftId, checked ? "all" : "commits", null)
                  }
                />
              </label>
            ) : null}
            {failure === null ? null : (
              <>
                <p className="wrap-anywhere text-muted-foreground">{failure}</p>
                {isDenied || remote ? null : (
                  <Button size="xs" variant="outline" onClick={readAgain}>
                    {m(msg("Try again"))}
                  </Button>
                )}
              </>
            )}
          </div>
        ) : remote && !hasLocalWork(found) && !found.leftBehind.ignoredFiles ? (
          <div className="flex flex-col gap-4 text-sm">
            <p>
              {found.detachedHead
                ? label
                : !goesAlong(found, choice) && found.githubBranch
                  ? m(msg("The thread starts from what GitHub has of this branch."))
                  : m(msg("Unpushed commits go along."))}
            </p>
            <LeftBehind
              work={found}
              elsewhere={elsewhere}
              title={m(msg("Stays on your machine"))}
            />
          </div>
        ) : (
          <DraftLocalWork
            choice={choice}
            elsewhere={elsewhere}
            work={found}
            onChoice={(next) => chooseLocalWork(draftId, next, found.githubBranch)}
          />
        )}
      </PopoverPopup>
    </Popover>
  );
}
