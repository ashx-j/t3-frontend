import { useAtomValue } from "@effect/atom-react";
import type { MachineSleep } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { CloudOffIcon, MoonIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { connectAwakeThreadVm, openThreadVm } from "../boat/connectThreadVms";
import { isReadableAtom, useThreadCopyNotice } from "../boat/threadCopyNotice";
import { isCopyOnlyAtom, isOnThreadVm } from "../boat/threadSends";
import { subscribeComposerInput } from "../lib/composerInput";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { EnvironmentPresentation } from "../state/environments";
import { machineSleep } from "../state/machineSleep";
import { environmentPresentations } from "../state/presentation";
import { sentThreads } from "../state/threads";
import type { ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";

const NOT_NEW_ATOM = Atom.make(false);
const CONNECTING_PREFIX = "machine-connecting:";

/** Whether this banner only says that a machine connects or wakes, which a startup card can show too. */
export const isConnectingBanner = ({ id }: ComposerBannerStackItem) =>
  id.startsWith(CONNECTING_PREFIX);

export async function wake(input: {
  readonly environmentId: EnvironmentId;
  readonly evenFailed?: boolean;
}) {
  const opened = openThreadVm(input);
  if (opened !== null) {
    await opened;
    return;
  }
  await runAtomCommand(appAtomRegistry, machineSleep.wake, input, {
    reportFailure: false,
    reportDefect: false,
  });
}

/** Whether the user's last request is on its way to a machine that is off or still starts. */
export const isWaking = ({ power, wakeRequest }: MachineSleep) =>
  power === "waking" || power === "starting" || (wakeRequest !== null && power !== "gone");

/** Opening a Cloud thread must not start paid compute, even if its copy is missing. */
export function useWakeForThread(threadKey: string, environment: EnvironmentPresentation | null) {
  const ownerWindow = useOwnerWindow();
  const openedKeyRef = useRef<string | null>(null);
  const environmentId = environment?.environmentId ?? null;
  const sleep = environment?.connection.sleep;
  const canSleep = sleep !== undefined;
  const isReadable = useAtomValue(canSleep ? isReadableAtom(threadKey) : NOT_NEW_ATOM);
  const wakesByTyping =
    environment?.connection.phase !== "connected" &&
    sleep !== undefined &&
    sleep.power !== "failed" &&
    !isWaking(sleep) &&
    sleep.problem === null &&
    sleep.wakeProblem === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a thread has no single handler: a link, a shortcut and a page load all end here
  useEffect(() => {
    if (environmentId === null || !canSleep || isReadable === null) return;
    if (openedKeyRef.current === threadKey) return;
    const open = () => {
      if (openedKeyRef.current === threadKey || !isPageInView(ownerWindow)) return;
      openedKeyRef.current = threadKey;
      void (isReadable || isOnThreadVm(environmentId)
        ? connectAwakeThreadVm(environmentId)
        : wake({ environmentId }));
    };
    open();
    return subscribePageInView(open, ownerWindow);
  }, [canSleep, environmentId, isReadable, ownerWindow, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft also changes without the user, so only the browser's input events tell that someone types
  useEffect(() => {
    if (environmentId === null || !wakesByTyping) return;
    return subscribeComposerInput(ownerWindow.document, () => void wake({ environmentId }));
  }, [environmentId, ownerWindow, wakesByTyping]);
}

/** Whether the VM of a new thread is about to connect to this client for the first time. */
export function useIsFirstConnection(environment: EnvironmentPresentation | null): boolean {
  const isNew = useAtomValue(
    environment === null
      ? NOT_NEW_ATOM
      : sentThreads.isFirstConnectionAtom(environment.environmentId),
  );
  if (!isNew || environment === null || environment.connection.phase === "error") return false;
  const { sleep } = environment.connection;
  return (
    sleep === undefined ||
    (sleep.power !== "gone" &&
      sleep.power !== "failed" &&
      sleep.problem === null &&
      sleep.wakeProblem === null)
  );
}

/** What a thread says about its sleeping machine. Undefined when the connection says it all. */
export function useMachineSleepBanner(
  environment: EnvironmentPresentation | null,
  threadRef: ScopedThreadRef | null,
): ComposerBannerStackItem | null | undefined {
  const gt = useGT();
  const messages = useMessages();
  const isFirstConnection = useIsFirstConnection(environment);
  const isCopyOnly = useAtomValue(
    environment === null ? NOT_NEW_ATOM : isCopyOnlyAtom(environment.environmentId),
  );
  const isNew = isFirstConnection || isCopyOnly;
  const notice = useThreadCopyNotice(threadRef);
  const sleep = environment?.connection.sleep;
  if (environment === null || environment.connection.phase === "connected") return undefined;
  const machine = environment.label;
  const item = {
    id: `machine-sleep:${environment.environmentId}`,
    variant: "default",
    group: "environment",
  } as const;
  const connecting = {
    ...item,
    id: `${CONNECTING_PREFIX}${environment.environmentId}`,
    icon: <Spinner size="xs" aria-hidden="true" />,
  };
  const isUp = sleep === undefined || sleep.power === "awake";
  if (isNew && (isUp || sleep.power === "unknown")) {
    return {
      ...connecting,
      title: <span aria-live="polite">{gt`Connecting to ${{ machine }}`}</span>,
    };
  }
  if (isUp) return undefined;
  // The bar in place of the composer says that the machine is gone.
  if (sleep.power === "gone") return null;
  const { power } = sleep;
  const problem = sleep.wakeProblem ?? sleep.problem;
  if (power === "unknown" && problem === null) return null;
  if (power === "starting" || (power !== "unknown" && problem === null && isWaking(sleep))) {
    return {
      ...connecting,
      title: <span aria-live="polite">{gt`Waking ${{ machine }}`}</span>,
    };
  }
  const failed = power === "failed";
  const warning = failed ? gt`Waking it can lose its latest work.` : null;
  const isResting = !failed && power !== "unknown" && problem === null;
  if (isResting && notice === null) return null;
  return {
    ...item,
    icon: power === "unknown" || failed ? <CloudOffIcon /> : <MoonIcon />,
    title: failed
      ? gt`${{ machine }} stopped unexpectedly`
      : power === "unknown"
        ? gt`${{ machine }} is not connected`
        : gt`${{ machine }} is asleep`,
    description: [problem?.(messages), warning].filter(Boolean).join(" ") || undefined,
    ...(isResting ? notice : {}),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onClick={() => void wake({ environmentId: environment.environmentId, evenFailed: failed })}
      >
        {problem === null ? (
          <T context="verb, starts a machine that sleeps">Wake</T>
        ) : (
          <T>Try again</T>
        )}
      </Button>
    ),
  };
}

/** What a thread's row says while its machine sleeps or wakes. */
export function useMachineSleepLabel(
  environmentId: EnvironmentId,
): { readonly label: string; readonly waking: boolean } | null {
  const gt = useGT();
  const power = useAtomValue(environmentPresentations.connectionAtom(environmentId), (connection) =>
    connection?.phase === "connected" ? undefined : connection?.sleep?.power,
  );
  if (power === "asleep" || power === "stopping" || power === "failed") {
    return {
      label: gt({ context: "thread status: its machine sleeps" })`Asleep`,
      waking: false,
    };
  }
  return power === "waking" || power === "starting"
    ? {
        label: gt({ context: "thread status: its machine is starting again" })`Waking`,
        waking: true,
      }
    : null;
}
