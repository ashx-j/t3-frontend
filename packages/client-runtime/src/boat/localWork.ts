import { type BoatLocalWork, isLikelySecret } from "@t3tools/contracts/boat/localWork";
import type { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import type { LocalWorkChoice } from "./cloudDraft.ts";

export const uncommittedFiles = ({ changedFiles, untrackedFiles }: BoatLocalWork) =>
  changedFiles + untrackedFiles;

/** Whether GitHub lacks something of the base that a VM could get. */
export const hasLocalWork = (work: BoatLocalWork) => work.commits > 0 || uncommittedFiles(work) > 0;

/** Whether an unfinished merge keeps the uncommitted changes here. The VM would not know about it. */
export const keepsChangesHere = ({ conflictedFiles, hasUnfinishedMerge }: BoatLocalWork) =>
  conflictedFiles > 0 || hasUnfinishedMerge;

export const takesUncommitted = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  choice === "all" && !keepsChangesHere(work);

/** How many commits and files go along. */
export const countTaken = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  (choice === "none" ? 0 : work.commits) +
  (takesUncommitted(work, choice) ? uncommittedFiles(work) : 0);

/** How much goes along, and of how much if something stays behind. */
export function localWorkCount(work: BoatLocalWork, choice: LocalWorkChoice): string {
  const taken = countTaken(work, choice);
  const all = work.commits + uncommittedFiles(work);
  return taken === all ? `${all}` : `${taken}/${all}`;
}

/** Whether a new file goes along that may hold a secret. */
export const takesLikelySecret = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  takesUncommitted(work, choice) && work.untrackedPaths.some(isLikelySecret);

export const withoutChangesText = (changes: number, resolve: M = mSource) =>
  resolve(
    msg`${plural(
      { changes },
      {
        one: part`Without ${{ changes }} change`,
        other: part`Without ${{ changes }} changes`,
      },
    )}`,
  );

/** What goes along and what does not, in one short line. */
export function localWorkText(
  work: BoatLocalWork,
  choice: LocalWorkChoice,
  resolve: M = mSource,
): string {
  const { commits } = work;
  if (choice === "none" && commits > 0) return resolve(msg("Without local work"));
  const changes = uncommittedFiles(work);
  if (changes === 0) {
    return resolve(
      msg`${plural(
        { commits },
        {
          one: part`With ${{ commits }} commit`,
          other: part`With ${{ commits }} commits`,
        },
      )}`,
    );
  }
  const withChanges = takesUncommitted(work, choice);
  if (commits === 0) {
    return withChanges
      ? resolve(
          msg`${plural(
            { changes },
            {
              one: part`With ${{ changes }} change`,
              other: part`With ${{ changes }} changes`,
            },
          )}`,
        )
      : withoutChangesText(changes, resolve);
  }
  return withChanges
    ? resolve(
        msg`With ${plural(
          { changes },
          { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
        )}, ${plural(
          { commits },
          { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
        )}`,
      )
    : resolve(
        msg`With ${plural(
          { commits },
          { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
        )}, without ${plural(
          { changes },
          { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
        )}`,
      );
}

/** What a send took along, and the files whose contents the VM lacks. Null when there was nothing. */
export function sentLocalWorkText(work: BoatLocalWork, resolve: M = mSource): string | null {
  const taken = hasLocalWork(work) ? localWorkText(work, "all", resolve) : null;
  const files = work.leftBehind.lfsPaths.length;
  if (files === 0) return taken;
  const left = resolve(
    msg`${plural(
      { files },
      {
        one: part`The contents of ${{ files }} Git LFS file stay here`,
        other: part`The contents of ${{ files }} Git LFS files stay here`,
      },
    )}`,
  );
  return taken === null ? left : `${taken}. ${left}.`;
}

type Failure = BoatThreadSendError["failure"];

/** Whether the machine refused the message for its project or local work, before it took it. */
export function isLocalWorkRefusal({ reason }: Failure): boolean {
  switch (reason) {
    case "project-not-found":
    case "project-not-on-github":
    case "no-commit-on-github":
    case "local-work-conflicts":
    case "local-work-too-large":
    case "local-work-unreadable":
      return true;
    default:
      return false;
  }
}

/** With how much less the refused message can go. Null when it cannot. */
export function smallerLocalWork(
  failure: Failure,
  askedForUncommitted: boolean,
):
  | { readonly choice: "commits" }
  | { readonly choice: "none"; readonly githubBranch: string }
  | null {
  switch (failure.reason) {
    case "local-work-conflicts":
      return { choice: "commits" };
    case "no-commit-on-github":
    case "local-work-too-large":
    case "local-work-unreadable": {
      const canHelp =
        failure.reason === "local-work-too-large"
          ? failure.hasUncommitted
          : failure.reason === "local-work-unreadable";
      if (askedForUncommitted && canHelp) return { choice: "commits" };
      const { githubBranch } = failure;
      return githubBranch === null ? null : { choice: "none", githubBranch };
    }
    default:
      return null;
  }
}
