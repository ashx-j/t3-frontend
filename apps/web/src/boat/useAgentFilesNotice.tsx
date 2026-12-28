import { useAtomValue } from "@effect/atom-react";
import { agentFilesProblemText } from "@t3tools/client-runtime/boat/agent-files";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatAgentFilesProblem } from "@t3tools/contracts/boat/agentFiles";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { CloudIcon } from "lucide-react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { cloudStateAtom } from "./cloudState";

const dismissedAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
const keyOf = ({ environmentId, since }: BoatAgentFilesProblem) => `${environmentId} ${since}`;

/** What a machine could not give this VM or take back from it. */
const problemAtom = Atom.family((vmId: EnvironmentId) =>
  Atom.make((get) => {
    const dismissed = get(dismissedAtom);
    for (const [hostId, { entry }] of get(environmentPresentations.presentationsAtom)) {
      const problem = get(cloudStateAtom(hostId))?.agentFilesProblems.find(
        ({ environmentId }) => environmentId === vmId,
      );
      if (problem !== undefined && !dismissed.has(keyOf(problem))) {
        return { problem, machine: entry.target.label };
      }
    }
    return null;
  }),
);

/**
 * Says in a cloud thread that its agents work without the user's instructions or tools, or that they
 * still have them after the user stopped sharing.
 */
export function useAgentFilesNotice(
  environmentId: EnvironmentId,
): ReadonlyArray<ComposerBannerStackItem> {
  const m = useMessages();
  const found = useAtomValue(problemAtom(environmentId));
  if (found === null) return [];
  const { title, description, isWarning } = agentFilesProblemText(found.problem, found.machine, m);
  return [
    {
      id: "cloud-agent-files",
      variant: isWarning ? "warning" : "default",
      group: "environment",
      icon: <CloudIcon />,
      title,
      description,
      dismissLabel: m(msg("Dismiss")),
      onDismiss: () =>
        appAtomRegistry.update(dismissedAtom, (keys) => new Set(keys).add(keyOf(found.problem))),
    },
  ];
}
