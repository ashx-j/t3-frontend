import { useAtomValue } from "@effect/atom-react";
import { localWorkChoice, type LocalWorkChoice } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  countTaken,
  hasLocalWork,
  keepsChangesHere,
  localWorkCount,
  localWorkText,
  takesLikelySecret,
  takesUncommitted,
  uncommittedFiles,
  withoutChangesText,
} from "@t3tools/client-runtime/boat/local-work";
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
import { servesBoat } from "../state/boat";
import { useProject } from "../state/entities";
import { useEnvironmentConnectedWithConfig, useEnvironmentLabel } from "../state/environments";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { localWorkQuery } from "./localWork";
import { chooseLocalWork } from "./localWorkChoice";

const MAX_NAMES = 5;
/** The user often goes back and forth between 2 windows, and a read can take seconds. */
const FRESH_MS = 10_000;

/** Uncommitted changes in the project's folder while it has another branch than the base. */
interface ElsewhereChanges {
  readonly branch: string;
  readonly count: number;
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-muted-foreground text-xs">{title}</h3>
      {children}
    </section>
  );
}

function CommitsTitle({ work }: { readonly work: BoatLocalWork }) {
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

function ChangesTitle({ work }: { readonly work: BoatLocalWork }) {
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
function ChangedFiles({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  const { changedFiles, untrackedFiles, untrackedPaths } = work;
  const shown = untrackedPaths.slice(0, MAX_NAMES);
  const more = untrackedFiles - shown.length;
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
      <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">
        <bdi dir="ltr">{shown.join(", ")}</bdi>
        {more > 0 ? ` ${m(msg`and ${{ count: more }} more`)}` : null}
      </p>
    </div>
  );
}

function LeftBehind({
  elsewhere,
  title,
  work,
}: {
  readonly elsewhere?: ElsewhereChanges | null;
  readonly title: string;
  readonly work: BoatLocalWork;
}) {
  const m = useMessages();
  const { ignoredFiles, ignoredPaths, lfsPaths, submodulePaths } = work.leftBehind;
  if (!elsewhere && ignoredFiles + lfsPaths.length + submodulePaths.length === 0) return null;
  return (
    <Section title={title}>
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
        title={m(
          msg`${plural(
            { count: ignoredFiles },
            {
              one: part`${{ count: ignoredFiles }} file that Git ignores`,
              other: part`${{ count: ignoredFiles }} files that Git ignores`,
            },
          )}`,
        )}
        paths={ignoredPaths}
        total={ignoredFiles}
      />
      <LeftFiles
        title={m(msg("Contents of Git LFS files"))}
        paths={lfsPaths}
        total={lfsPaths.length}
      />
      <LeftFiles
        title={m(msg("Submodules and nested repositories"))}
        paths={submodulePaths}
        total={submodulePaths.length}
      />
    </Section>
  );
}

/** What a send took along, for the thread's page. */
export function SentLocalWork({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  return (
    <div className="flex flex-col gap-4 text-sm">
      {hasLocalWork(work) ? (
        <Section title={m(msg("Came along from your machine"))}>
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
  const goesAlong = takesUncommitted(work, choice);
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
                  checked={goesAlong}
                  disabled={staysHere}
                  onCheckedChange={(checked) => onChoice(checked ? "all" : "commits")}
                />
              </label>
              {staysHere ? (
                <p className="text-warning-foreground text-xs">
                  {work.hasUnfinishedMerge
                    ? m(msg("Stays here until you commit the merge."))
                    : m(
                        msg(
                          "Stays here until you resolve the merge conflicts and stage the files.",
                        ),
                      )}
                </p>
              ) : goesAlong ? (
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
  return draft?.cloud && !draft.promotedTo ? (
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
  const hostId = cloud.host.environmentId;
  const isServed = useAtomValue(serverEnvironment.configValueAtom(hostId), servesBoat);
  const isConnected = useEnvironmentConnectedWithConfig(hostId);
  const isDenied = useEnvironmentScopeDenied(hostId, AuthFilesystemReadScope);
  const machine = useEnvironmentLabel(hostId) ?? "";
  const query = isServed && !isDenied ? localWorkQuery(cloud, baseRef) : null;
  const { data: work, dataUpdatedAt, error } = useEnvironmentQuery(query);
  const elsewhere = useChangesElsewhere(cloud.host, isServed ? baseRef : null);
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

  const failure = !isConnected
    ? null
    : isDenied
      ? m(msg`This connection lacks permission to see files on ${{ machine }}.`)
      : error;
  const found = failure === null ? work : null;
  if (!isServed || (found === null && failure === null && !isConnected)) return null;
  if (found !== null && !hasLocalWork(found) && elsewhere === null) return null;
  const choice = localWorkChoice(cloud, found);
  const summarize = () => {
    if (found === null) {
      return {
        Icon: failure === null ? CloudUploadIcon : CloudAlertIcon,
        count: failure === null ? "…" : null,
        label:
          choice === "none"
            ? m(msg("Without local work"))
            : failure === null
              ? m(msg("Reading local work"))
              : choice === "all"
                ? m(msg("With local work, not checked"))
                : m(msg("With commits, not checked")),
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
            {failure === null ? null : (
              <>
                <p className="wrap-anywhere text-muted-foreground">{failure}</p>
                {isDenied ? null : (
                  <Button size="xs" variant="outline" onClick={readAgain}>
                    {m(msg("Try again"))}
                  </Button>
                )}
              </>
            )}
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
