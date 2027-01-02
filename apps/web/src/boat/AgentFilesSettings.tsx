import { useAtomValue } from "@effect/atom-react";
import {
  agentFileKindText,
  agentFileReasonHelp,
  agentFileReasonTitle,
  type AgentFileItem,
  type AgentFilesByReason,
  agentFilesOverview,
  agentSourceEndText,
  hasClaudeRules,
} from "@t3tools/client-runtime/boat/agent-files";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { BoatAgentFile } from "@t3tools/contracts/boat/agentFiles";
import type { BoatTemplate } from "@t3tools/contracts/boat/template";
import { Plural, T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  SettingsLoadingNotice,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { RefreshIcon } from "../components/ui/refresh-icon";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Switch } from "../components/ui/switch";
import { boatEnvironment } from "../state/boat";
import { type EnvironmentPresentation, useEnvironmentLabel } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { ToolCheckRow } from "./ToolCheck";

const AGENT_NAMES: Readonly<Record<BoatAgentFile["agent"], string | null>> = {
  claude: "Claude",
  codex: "Codex",
  t3: null,
  unknown: null,
};

/** Lets the user give cloud agents what the agents on this machine have, and shows what that is. */
export function AgentFilesSettings({
  environment,
  template,
  onSavingChange,
}: {
  readonly onSavingChange?: ((saving: boolean) => void) | undefined;
  readonly environment: EnvironmentPresentation;
  readonly template: Extract<BoatTemplate, { readonly status: "ready" }>;
}) {
  const { environmentId, label } = environment;
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const canRead = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canChange = useAtomValue(boatEnvironment.setAgentSource.permissionAtom(environmentId));
  const setAgentSource = useAtomCommand(boatEnvironment.setAgentSource, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [wasTurnedOff, setWasTurnedOff] = useState(false);

  const { agentSource, agentSourceEnded } = template;
  const isOn = agentSource !== undefined;
  const isOther = isOn && agentSource !== environmentId;
  const otherLabel = useEnvironmentLabel(isOther ? agentSource : null);
  const report = useEnvironmentQuery(
    canRead ? boatEnvironment.agentFiles({ environmentId, input: {} }) : null,
    m,
  );
  // The one from before a failed refresh can be out of date.
  const shownReport = report.isSuccess ? report.data : null;

  const change = async (enabled: boolean) => {
    setBusy(true);
    onSavingChange?.(true);
    setFailed(false);
    const result = await setAgentSource({ environmentId, input: { enabled } });
    if (result._tag === "Success") setWasTurnedOff(!enabled);
    else if (!isAtomCommandInterrupted(result)) setFailed(true);
    setBusy(false);
    onSavingChange?.(false);
  };

  const lacksPermission = gt`This connection lacks permission to change this on ${{ machine: label }}.`;
  const state = failed ? (
    <span role="alert" className="text-destructive">
      {gt`Couldn’t save this change. Check your connection and try again.`}
    </span>
  ) : isOther ? (
    otherLabel === null ? (
      gt`On from another machine. To share from ${{ machine: label }} instead, turn it off and on again.`
    ) : (
      gt`On from ${{ other: otherLabel }}. To share from ${{ machine: label }} instead, turn it off and on again.`
    )
  ) : isOn ? (
    gt`On from ${{ machine: label }}. Cloud threads get changes when they wake while it is connected.`
  ) : agentSourceEnded !== undefined ? (
    <span className="text-warning-foreground">{agentSourceEndText(agentSourceEnded, m)}</span>
  ) : wasTurnedOff ? (
    <>
      {gt`Off. Cloud threads lose what they got the next time they wake.`}{" "}
      {gt`Replace the secrets of your MCP servers if you no longer trust a cloud thread.`}
    </>
  ) : null;

  const withoutRules =
    !isOn && shownReport !== null && hasClaudeRules(shownReport) ? (
      <span className="text-warning-foreground">
        {gt`While this is off, cloud threads ignore your Claude rules that deny or ask.`}
      </span>
    ) : null;

  return (
    <SettingsSection
      {...setting("cloud-agent-files")}
      headerAction={
        shownReport === null ? null : (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={report.isPending}
                aria-label={gt`Read the files again`}
                onClick={report.refresh}
              >
                <RefreshIcon refreshing={report.isPending} />
              </Button>
            }
            label={gt`Read the files again`}
          />
        )
      }
    >
      <SettingsRow
        serverScoped
        managed={canChange ? undefined : lacksPermission}
        title={gt`Share with cloud agents`}
        description={gt`Every agent on a cloud machine can read all of it, including the secrets of your MCP servers.`}
        status={
          canChange && state === null ? (
            withoutRules
          ) : canChange ? (
            <>
              {state} {withoutRules}
            </>
          ) : (
            <>
              {state} {withoutRules} {lacksPermission}
            </>
          )
        }
        control={
          <Switch
            checked={isOn}
            // Nobody should turn it on without having seen what goes along.
            disabled={busy || (!isOn && shownReport === null)}
            aria-label={gt`Share with cloud agents`}
            onCheckedChange={(enabled) => void change(enabled)}
          />
        }
      />
      {!canRead || isOther ? null : shownReport !== null ? (
        <Overview machine={label} report={shownReport} />
      ) : report.error !== null ? (
        <SettingsRow
          title={gt`Files not loaded`}
          status={
            <span role="alert" className="text-destructive">
              {report.error}
            </span>
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={report.isPending}
              onClick={report.refresh}
            >
              <T>Retry</T>
            </Button>
          }
        />
      ) : (
        <div className="px-4 py-3">
          <SettingsLoadingNotice />
        </div>
      )}
      {isOn ? <ToolCheckRow environmentId={environmentId} /> : null}
    </SettingsSection>
  );
}

function Overview({
  machine,
  report,
}: {
  readonly machine: string;
  readonly report: Parameters<typeof agentFilesOverview>[0];
}) {
  const gt = useGT();
  const m = useMessages();
  const { fixable, groups, hasSettings, staying } = agentFilesOverview(report);
  const countOf = (reasons: ReadonlyArray<AgentFilesByReason>) =>
    reasons.reduce((sum, { items }) => sum + items.length, 0);
  return (
    <>
      {fixable.map((entry) => (
        <Fold
          key={entry.reason}
          icon={<TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />}
          title={agentFileReasonTitle(entry.reason, m)}
          note={gt({ context: "files that are not copied to the cloud" })`Stays here`}
          count={entry.items.length}
        >
          <LeftList {...entry} />
        </Fold>
      ))}
      {groups.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>
            <Var>{machine}</Var> has no instructions, skills or MCP servers to share.
          </T>
        </p>
      ) : null}
      {groups.map(({ incomplete, items, kind }) => (
        <Fold
          key={kind}
          title={agentFileKindText(kind, m)}
          note={
            incomplete === 0 ? null : (
              <T>
                <Var>{incomplete}</Var> incomplete
              </T>
            )
          }
          count={items.length}
        >
          <ItemList items={items} />
        </Fold>
      ))}
      {hasSettings ? (
        <SettingsRow
          title={gt`T3 Code settings`}
          description={gt`Thread titles, branch names, writing style, review instructions and disabled skills.`}
        />
      ) : null}
      {staying.length > 0 ? (
        <Fold
          title={gt({ context: "files that are not copied to the cloud" })`Stays here`}
          count={countOf(staying)}
        >
          <div className="space-y-4">
            {staying.map((entry) => (
              <section key={entry.reason}>
                <h4 className="text-xs font-medium">{agentFileReasonTitle(entry.reason, m)}</h4>
                <LeftList {...entry} />
              </section>
            ))}
          </div>
        </Fold>
      ) : null}
    </>
  );
}

/** One line until it is opened. Its content is not rendered before that. */
function Fold({
  children,
  count,
  icon,
  note = null,
  title,
}: {
  readonly children: ReactNode;
  readonly count: number;
  readonly icon?: ReactNode;
  readonly note?: ReactNode;
  readonly title: string;
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex min-h-11 w-full items-center gap-2 rounded-md px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4">
        {icon}
        <span className="min-w-0 truncate text-sm font-medium">{title}</span>
        <span className="text-sm text-muted-foreground tabular-nums">{count}</span>
        <span className="ms-auto shrink-0 text-xs text-muted-foreground">{note}</span>
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="max-h-96 overflow-y-auto overscroll-contain px-3 pb-3 sm:px-4">
          {children}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function LeftList({ items, reason }: AgentFilesByReason) {
  const m = useMessages();
  const help = agentFileReasonHelp(reason, m);
  return (
    <>
      {help === null ? null : <p className="text-xs text-muted-foreground">{help}</p>}
      <ul className="pt-1">
        {items.map(({ agent, kind, name }) => (
          <li key={`${agent} ${kind} ${name}`} className="flex min-w-0 items-baseline gap-2 py-0.5">
            <ItemName name={name} agent={agent} />
          </li>
        ))}
      </ul>
    </>
  );
}

function ItemName({ agent, name }: Pick<BoatAgentFile, "agent" | "name">) {
  return (
    <>
      <span dir="ltr" className="min-w-0 truncate text-xs">
        {name}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">{AGENT_NAMES[agent]}</span>
    </>
  );
}

function ItemList({ items }: { readonly items: ReadonlyArray<AgentFileItem> }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return (
    <ul>
      {items.map((item) => {
        const key = `${item.agent} ${item.name}`;
        return (
          <Item
            key={key}
            item={item}
            isOpen={key === openKey}
            onToggle={() => setOpenKey(key === openKey ? null : key)}
          />
        );
      })}
    </ul>
  );
}

function Item({
  isOpen,
  item,
  onToggle,
}: {
  readonly isOpen: boolean;
  readonly item: AgentFileItem;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const { agent, files, linksTo, missing = 0, name, paths, without } = item;
  if (paths === undefined) {
    return (
      <li className="flex min-w-0 items-baseline gap-2 py-1">
        <ItemName name={name} agent={agent} />
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        aria-expanded={isOpen}
        className="group flex w-full min-w-0 cursor-pointer items-baseline gap-2 rounded-sm py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onToggle}
      >
        <ItemName name={name} agent={agent} />
        <span className="ms-auto shrink-0 text-xs text-muted-foreground group-hover:text-foreground">
          {missing > 0 ? (
            <T>
              <Plural
                n={missing}
                one={
                  <>
                    <Var>{missing}</Var> file stays here
                  </>
                }
              >
                <Var>{missing}</Var> files stay here
              </Plural>
            </T>
          ) : (
            <T>
              <Plural
                n={files}
                one={
                  <>
                    <Var>{files}</Var> file
                  </>
                }
              >
                <Var>{files}</Var> files
              </Plural>
            </T>
          )}
        </span>
      </button>
      {isOpen ? (
        <div className="space-y-2 pt-1 pb-3 ps-3 text-xs text-muted-foreground">
          {linksTo === undefined ? null : (
            <p className="break-all">
              <T>
                Link to{" "}
                <Var>
                  <span dir="ltr">{linksTo}</span>
                </Var>
              </T>
            </p>
          )}
          <ul>
            {paths.map((path) => (
              <li key={path} dir="ltr" className="truncate">
                {path}
              </li>
            ))}
            {files > paths.length ? (
              <li>
                <T>
                  and <Var>{files - paths.length}</Var> more
                </T>
              </li>
            ) : null}
          </ul>
          {without.length === 0 ? null : (
            <div>
              <p className="font-medium text-foreground">
                <T context="files that are not copied to the cloud">Stays here</T>
              </p>
              <ul>
                {without.map(({ name, reason }) => (
                  <li key={name} className="flex min-w-0 gap-2">
                    <span dir="ltr" className="min-w-0 truncate">
                      {name}
                    </span>
                    <span className="shrink-0">{agentFileReasonTitle(reason, m)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : null}
    </li>
  );
}
