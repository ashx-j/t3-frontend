import { useAtomValue } from "@effect/atom-react";
import {
  fileLossPaths,
  lossesOfCopy,
  lossesOfVm,
  neverArrived,
  NO_LOSSES,
  otherLossTexts,
  type ThreadLosses as Losses,
  workForDelete,
  workLossText,
} from "@t3tools/client-runtime/boat/thread-delete";
import {
  countsWholeFolder,
  folderHistoryText,
  hasAllWork,
  ignoredFilesText,
  threadWorkAction,
  retentionText,
  leftOutText,
  skippedFiles,
  workAfterDownload,
  threadWorkAmount,
} from "@t3tools/client-runtime/boat/thread-work";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";

import { Spinner } from "../components/ui/spinner";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { environmentSnapshotAtom } from "../state/shell";
import { sentThreads } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { RecoveryDetails } from "./SavedWork";
import { BranchButton, useBranch, useShownWork, useSource, useWorkSource } from "./ThreadWorkLine";
import {
  arrivedThreadsAtom,
  copyAskedAtAtom,
  isConnectedAtom,
  isThreadGoneAtom,
  lostThreadsAtom,
  threadSends,
} from "./threadSends";

const READ_TIMEOUT_MS = 10_000;

const listedThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    (get(sentThreads.snapshotAtom(environmentId))?.threads ?? []).filter(({ lineage }) =>
      isListedThreadLineage(lineage),
    ),
  ),
);

/** The threads of a VM that the user has in a list, without subagents and side chats. */
export const listedThreads = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(listedThreadsAtom(environmentId));

/** Whether the VM took too long to look. Its answer still counts if it comes. */
const gaveUpAtom = Atom.family((_threadKey: string) => Atom.make(false));

/** What only the thread's VM has. Null while the VM still looks. */
const lossesAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): Losses | null => {
    if (ref === null) return NO_LOSSES;
    const { environmentId, threadId } = ref;
    const send = get(threadSends.sendAtom(environmentId))?.send;
    const isUnsent =
      send !== undefined &&
      send.state.phase !== "sent" &&
      !get(arrivedThreadsAtom).includes(threadId);
    const copy = get(threadSends.copyAtom(environmentId))?.copy ?? null;
    if (isUnsent && copy === null && neverArrived(send)) return NO_LOSSES;
    const others = get(listedThreadsAtom(environmentId)).filter(({ id }) => id !== threadId);
    const isLost = get(lostThreadsAtom).includes(threadId);
    const readCopy = () => {
      const connection = AsyncResult.value(
        get(threadSends.connectionStateAtom(environmentId)),
      ).pipe(Option.getOrNull);
      const power = connection?.sleep?.power;
      const seen = {
        otherThreads: others.length,
        row:
          get(environmentSnapshotAtom(environmentId))?.threads.find(({ id }) => id === threadId) ??
          null,
        isAwake: isUnsent || power === "awake" || power === "starting" || power === "waking",
        isLost,
        askedAt: get(copyAskedAtAtom(environmentId)),
      };
      return lossesOfCopy(copy, seen, Date.now());
    };
    if (!get(isConnectedAtom(environmentId))) return readCopy();
    // The VM itself counts its archived ones. Their rows here can be from before a delete.
    const listed = others.filter(({ archivedAt }) => archivedAt === null).length;
    const ofVm = (answer: Parameters<typeof lossesOfVm>[0]) =>
      lossesOfVm(
        answer,
        listed,
        isLost ? readCopy() : null,
        copy?.threadId === threadId ? copy : null,
      );
    const answer = get(boatEnvironment.threadLosses({ environmentId, input: { threadId } }));
    if (!AsyncResult.isInitial(answer) && !answer.waiting) {
      return ofVm(AsyncResult.getOrElse(answer, () => null));
    }
    return get(gaveUpAtom(threadKey)) ? ofVm(null) : null;
  });
});

/** Looks for what goes with a thread. `current` changes while the look goes on, until its `release`. */
export function lookForLosses(threadRef: ScopedThreadRef) {
  const { environmentId, threadId } = threadRef;
  if (appAtomRegistry.get(isConnectedAtom(environmentId))) {
    // The line under the thread can still be showing the answer from the last turn.
    const query = boatEnvironment.threadLosses({ environmentId, input: { threadId } });
    if (!appAtomRegistry.get(query).waiting) appAtomRegistry.refresh(query);
  }
  const threadKey = scopedThreadKey(threadRef);
  const atom = lossesAtom(threadKey);
  const hasGivenUp = gaveUpAtom(threadKey);
  const releases = [appAtomRegistry.mount(hasGivenUp), appAtomRegistry.mount(atom)];
  const done = waitForAtomValue({
    registry: appAtomRegistry,
    atom,
    predicate: (losses) => losses !== null,
    timeoutMs: READ_TIMEOUT_MS,
  }).then((isDone) => {
    if (!isDone) appAtomRegistry.set(hasGivenUp, true);
  });
  return {
    done,
    current: () => appAtomRegistry.get(atom),
    release: () => {
      for (const release of releases) release();
    },
  };
}

/** What goes with a cloud thread and exists nowhere else, for the question before a delete. */
export function ThreadLosses({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const losses = useAtomValue(lossesAtom(scopedThreadKey(threadRef)));
  const isGone = useAtomValue(isThreadGoneAtom(scopedThreadKey(threadRef)));
  const isOnVm = useAtomValue(isConnectedAtom(environmentId)) && !isGone;
  const copy = useAtomValue(threadSends.copyAtom(environmentId), (copied) => copied?.copy ?? null);
  const branch = useBranch(threadRef);
  const origin = useWorkSource(threadRef);
  const shown = workForDelete(useShownWork(threadRef), losses, isOnVm ? origin : null);
  const source = useSource(shown);
  if (losses === null) {
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground text-sm">
        <Spinner className="size-3.5" />
        <T>Looking for work that is only on the cloud machine</T>
      </p>
    );
  }
  const { isUncertain, work } = losses;
  const skipped = isUncertain ? null : skippedFiles(branch, shown);
  const paths = skipped?.paths ?? fileLossPaths(losses);
  const ignored = work && ignoredFilesText(work, m);
  const history = work && folderHistoryText(work, m);
  const amount = skipped
    ? leftOutText(skipped, m)
    : paths && work
      ? threadWorkAmount(work, m)
      : workLossText(losses, m);
  const action = shown && threadWorkAction(shown, source ?? false);
  const offered = action === "branch" || action === "folder" ? shown : null;
  const savedIn = !isUncertain && shown && branch && hasAllWork(branch, shown) ? branch : null;
  const retention = !savedIn && shown?.disk === "kept" && retentionText(origin, m);
  const others = otherLossTexts(
    paths && work?.folderRepositories
      ? { ...losses, work: null }
      : (savedIn || paths) && work
        ? { ...losses, work: workAfterDownload(work) }
        : losses,
    m,
  );
  const saved =
    copy?.threadId === threadRef.threadId &&
    (copy.work.savedAt ||
      copy.previousWork ||
      copy.previousConversation ||
      copy.work.state !== "none")
      ? copy
      : null;
  const showBranch = saved !== null || amount !== null || savedIn !== null || offered !== null;
  if (!showBranch && others.length === 0 && !isUncertain && !ignored && !history) return null;
  const heading = (
    <h3 className="font-medium text-muted-foreground text-xs">
      {saved?.work.savedAt || saved?.previousWork ? (
        gt`Deleting this thread also deletes its saved work.`
      ) : countsWholeFolder(shown?.source, work) ? (
        gt`On the cloud machine`
      ) : paths !== null ||
        shown?.source === "empty" ||
        copy?.source === "empty" ||
        shown?.source === "files" ? (
        gt`Only on the cloud machine`
      ) : isGone && amount !== null ? (
        <T>Not on GitHub</T>
      ) : (
        <T>Only on the cloud machine, as of its last Git fetch</T>
      )}
    </h3>
  );
  return (
    <section className="flex flex-col gap-1.5 text-sm">
      {saved || ((showBranch || (ignored && others.length === 0)) && savedIn === null)
        ? heading
        : null}
      {saved ? <RecoveryDetails copy={saved} /> : null}
      {showBranch ? (
        <div className="flex items-center gap-2">
          <span className="min-w-0 wrap-anywhere">
            {savedIn === null
              ? amount
              : "folder" in savedIn
                ? gt`Downloaded to ${{ place: savedIn.place }}`
                : gt`In your branch ${{ branch: savedIn.branch }}`}
          </span>
          {offered ? <BranchButton shown={offered} isOutlined /> : null}
        </div>
      ) : null}
      {retention ? <p className="text-muted-foreground text-xs">{retention}</p> : null}
      {!savedIn && paths && paths.length > 0 ? (
        <p className="wrap-anywhere text-muted-foreground text-xs">
          <bdi dir="ltr">{paths.join(", ")}</bdi>
        </p>
      ) : null}
      {others.length > 0 ? (
        <>
          {amount === null || savedIn !== null ? heading : null}
          <ul className="flex flex-col gap-1">
            {others.map((text) => (
              <li key={text} className="wrap-anywhere">
                {text}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {amount !== null && isOnVm && offered === null ? (
        <p className="text-muted-foreground text-xs">
          {paths || source?.source === "files" || copy?.source === "files" ? (
            <T>Deleting the cloud machine also deletes this work.</T>
          ) : (
            <T>
              T3 Code can make a branch of the commits and changes once the cloud machine sleeps.
            </T>
          )}
        </p>
      ) : null}
      {isUncertain ? (
        <p className="text-warning-foreground">
          {amount !== null || others.length > 0 ? (
            <T>T3 Code cannot tell what else is only there.</T>
          ) : (
            <T>T3 Code cannot tell what is only on the cloud machine.</T>
          )}
        </p>
      ) : null}
      {history && <p className="wrap-anywhere text-muted-foreground text-xs">{history}</p>}
      {ignored ? (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">{ignored}</p>
      ) : null}
    </section>
  );
}
