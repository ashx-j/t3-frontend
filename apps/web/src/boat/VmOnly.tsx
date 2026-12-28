import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { isWaking, wake } from "../components/machineSleep";
import { InlineButton } from "../components/ui/button";
import { cn } from "../lib/utils";
import { environmentPresentations } from "../state/presentation";
import { openThreadCopyAtom } from "../state/threads";

const isOnlyOnVmAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const connection = get(environmentPresentations.connectionAtom(environmentId));
    const sleep = connection?.phase === "connected" ? undefined : connection?.sleep;
    return (
      sleep !== undefined &&
      !isWaking(sleep) &&
      (sleep.power === "asleep" ||
        sleep.power === "stopping" ||
        sleep.power === "failed" ||
        sleep.power === "gone" ||
        (sleep.power === "unknown" && (sleep.problem !== null || sleep.wakeProblem !== null)))
    );
  }),
);

/** Whether a VM is off, so that nothing it alone has arrives before the user wakes it. */
export function useIsOnlyOnVm(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(isOnlyOnVmAtom(environmentId));
}

const NOTHING_LACKS_ATOM = Atom.make(false);

const lacksEarlierTurnsAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get) => {
    if (ref === null) return false;
    const connection = get(environmentPresentations.connectionAtom(ref.environmentId));
    const power = connection?.phase === "connected" ? undefined : connection?.sleep?.power;
    if (power === undefined || power === "unknown") return false;
    const open = get(openThreadCopyAtom(ref));
    return open === null || open.isOutdated || (open.error !== null && !open.isShown);
  });
});

/** Whether only the VM has the parts of a thread that this client has not saved. Until it is connected. */
export function useLacksEarlierTurns(threadKey: string | null): boolean {
  return useAtomValue(threadKey === null ? NOTHING_LACKS_ATOM : lacksEarlierTurnsAtom(threadKey));
}

/** Stands where something would be that is not in the copy of a thread. Its spans fit into a paragraph. */
export function OnlyOnVm(props: {
  readonly environmentId: EnvironmentId;
  readonly className?: string;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const sleep = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.sleep,
  );
  const power = sleep?.power;
  return (
    <span
      className={cn("inline-flex flex-wrap gap-x-2 text-xs text-muted-foreground", props.className)}
    >
      {power === "gone"
        ? gt`Was only on the cloud machine, which Boat no longer has`
        : gt`Only on the cloud machine`}
      {/* A machine that failed can lose work, which the banner above the composer says first. */}
      {power === "gone" || power === "failed" || (sleep && isWaking(sleep)) ? null : (
        <InlineButton touchTarget="padded" onClick={() => void wake({ environmentId })}>
          <T context="verb, starts a machine that sleeps">Wake</T>
        </InlineButton>
      )}
    </span>
  );
}

/** What waits for a VM, or in its place that only the VM has it. */
export function VmOnly(props: {
  readonly environmentId: EnvironmentId;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return useIsOnlyOnVm(props.environmentId) ? (
    <OnlyOnVm
      environmentId={props.environmentId}
      {...(props.className ? { className: props.className } : {})}
    />
  ) : (
    props.children
  );
}
