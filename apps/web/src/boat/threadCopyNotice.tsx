import { useAtomValue } from "@effect/atom-react";
import { askedLongAgoAt, threadCopyNotice } from "@t3tools/client-runtime/boat/thread-copies";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";

import { environmentCatalog } from "../connection/catalog";
import { useNowAfter } from "../hooks/useDeadline";
import { useClientSettings } from "../hooks/useSettings";
import { environmentThreadStateAtom, openThreadCopyAtom } from "../state/threads";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { awaitsCopiesAtom, copyAskedAtAtom, lostThreadsAtom, threadSends } from "./threadSends";

/**
 * Whether a thread has something to read without its VM, or is lost, so that a wake brings nothing.
 * Null while that is not known yet.
 */
export const isReadableAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): boolean | null => {
    if (ref === null) return false;
    const { environmentId, threadId } = ref;
    if (get(lostThreadsAtom).includes(threadId)) return true;
    const result = get(environmentThreadStateAtom(environmentId, threadId));
    const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
    if (Option.isSome(state.data)) return true;
    const isPaired = get(environmentCatalog.catalogValueAtom).entries.has(environmentId);
    if (isPaired && state === EMPTY_ENVIRONMENT_THREAD_STATE) return null;
    if (get(threadSends.copyAtom(environmentId))?.copy.threadId === threadId) {
      return Option.isNone(state.error) ? null : false;
    }
    return get(awaitsCopiesAtom) ? null : false;
  }).pipe(Atom.withLabel(`web-thread-readable:${threadKey}`));
});

const NO_COPY_ATOM = Atom.make(null);

/**
 * What the page of a thread says about its copy, null when all is in order. Undefined without a copy
 * that tells about what the page shows.
 */
export function useThreadCopyNotice(
  ref: ScopedThreadRef | null,
): { readonly title: string; readonly description?: string } | null | undefined {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const entry = useAtomValue(ref === null ? NO_COPY_ATOM : threadSends.copyAtom(ref.environmentId));
  const open = useAtomValue(ref === null ? NO_COPY_ATOM : openThreadCopyAtom(ref));
  const askedAt = useAtomValue(ref === null ? NO_COPY_ATOM : copyAskedAtAtom(ref.environmentId));
  const now = useNowAfter(askedAt === null ? null : askedLongAgoAt(askedAt));
  if (entry === null || open === null || open.isOutdated) return undefined;
  const at = (time: string) =>
    formatDayAwareTimestamp(time, timestampFormat, undefined, undefined, m);
  const savedAt = gt`Saved ${{ time: at(entry.copy.savedAt) }}`;
  switch (threadCopyNotice(entry.copy, askedAt, open, now)) {
    case null:
      return null;
    case "unreadable":
      return { title: gt`The latest messages could not be loaded` };
    case "went-on":
      return { title: gt`The thread went on after this`, description: savedAt };
    case "may-have-gone-on":
      return { title: gt`The thread may have gone on after this`, description: savedAt };
    case "not-asked":
      return {
        title: gt`The thread may have gone on after this`,
        ...(askedAt === null
          ? {}
          : { description: gt`Boat last answered ${{ time: at(askedAt) }}` }),
      };
    case "lacks-earlier-turns":
      return { title: gt`Earlier turns are missing here` };
    case "lacks-other-threads":
      return { title: gt`The cloud machine has more threads than this one` };
  }
}
