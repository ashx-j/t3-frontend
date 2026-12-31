import { useAtomValue } from "@effect/atom-react";
import { agentFilesProblemText } from "@t3tools/client-runtime/boat/agent-files";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatAgentFilesProblem } from "@t3tools/contracts/boat/agentFiles";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { CloudIcon } from "lucide-react";
import { useEffect } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { threadSends } from "./threadSends";
import { cloudStateAtom } from "./cloudState";

const dismissedAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
const keyOf = ({ environmentId, since }: BoatAgentFilesProblem) => `${environmentId} ${since}`;

const DismissedSource = Schema.NullOr(Schema.String);
const agentSourceAtom = Atom.family((vmId: EnvironmentId) =>
  Atom.make((get) => {
    const hostId = get(threadSends.hostAtom(vmId));
    if (!hostId) return null;
    const template = get(cloudStateAtom(hostId))?.template;
    return template?.status === "ready"
      ? { source: template.agentSource ?? "", missing: template.agentSource !== hostId }
      : null;
  }),
);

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
  const agentFiles = useAtomValue(agentSourceAtom(environmentId));
  const [dismissedSource, dismissSource] = useLocalStorage(
    "t3code:cloud-agent-files-dismissed:v1",
    null,
    DismissedSource,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forget the stored dismissal when the starter reports a different source
  useEffect(() => {
    if (agentFiles && dismissedSource !== null && agentFiles.source !== dismissedSource)
      dismissSource(null);
  }, [agentFiles, dismissedSource, dismissSource]);
  if (found === null)
    return agentFiles?.missing && agentFiles.source !== dismissedSource
      ? [
          {
            id: "cloud-agent-files",
            variant: "warning",
            group: "environment",
            icon: <CloudIcon />,
            title: m(msg("This VM has none of your agent files or Claude permission rules.")),
            dismissLabel: m(msg("Dismiss")),
            onDismiss: () => dismissSource(agentFiles.source),
          },
        ]
      : [];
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
