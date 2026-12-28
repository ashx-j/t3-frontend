import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { CloudAlertIcon } from "lucide-react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { cloudStateAtom } from "./cloudState";

const DISMISSED_KEY = "t3code:cloud-forced-stops-dismissed:v1";
const DISMISSED_LIMIT = 200;
const StopIds = Schema.Array(Schema.String);

function readDismissed(): ReadonlyArray<string> {
  try {
    return getLocalStorageItem(DISMISSED_KEY, StopIds) ?? [];
  } catch {
    return [];
  }
}

const dismissedAtom = Atom.make(readDismissed()).pipe(Atom.keepAlive);

function dismiss(stopId: string) {
  const next = [...appAtomRegistry.get(dismissedAtom).slice(1 - DISMISSED_LIMIT), stopId];
  appAtomRegistry.set(dismissedAtom, next);
  try {
    setLocalStorageItem(DISMISSED_KEY, next, StopIds);
  } catch {
    // The notice comes back after a reload then.
  }
}

const NO_STOP_ATOM = Atom.make(null);
const stopAtom = Atom.family((vmId: EnvironmentId) =>
  Atom.make((get) => {
    for (const hostId of get(environmentPresentations.presentationsAtom).keys()) {
      const stop = get(cloudStateAtom(hostId))?.forcedStops.find(
        ({ environmentId }) => environmentId === vmId,
      );
      if (stop !== undefined) return get(dismissedAtom).includes(stop.stopId) ? null : stop.stopId;
    }
    return null;
  }),
);

/** Says once for each stop that a cloud thread may have lost its last minutes. */
export function useForcedStopNotice(
  environmentId: EnvironmentId | null,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const stopId = useAtomValue(environmentId === null ? NO_STOP_ATOM : stopAtom(environmentId));
  if (stopId === null) return null;
  return {
    id: "cloud-forced-stop",
    variant: "warning",
    group: "environment",
    icon: <CloudAlertIcon />,
    title: gt`Boat had to stop the cloud machine`,
    description: gt`Messages and files from its last minutes may be gone.`,
    dismissLabel: gt`Dismiss`,
    onDismiss: () => dismiss(stopId),
  };
}
