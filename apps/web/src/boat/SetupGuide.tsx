import { useAtomValue } from "@effect/atom-react";
import { cloudSetupStep, requiresCloudStarter } from "@t3tools/client-runtime/boat/cloud-draft";
import { selectMoveHost } from "@t3tools/client-runtime/boat/thread-move";
import {
  BOAT_AGENTS_URL,
  boatProblemText,
  boatTemplateFailureText,
  boatTemplatePhaseText,
} from "@t3tools/client-runtime/state/boat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOAT_GITHUB_URL } from "@t3tools/contracts/boat/threadVm";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpRightIcon, CircleCheckIcon, CloudIcon, InfoIcon, MonitorIcon } from "lucide-react";
import { useState } from "react";

import { APP_VERSION } from "../branding";
import { ServerUpdateAction } from "../components/ServerUpdateAction";
import { BoatAccountRows, CloudThreadsRows } from "../components/settings/CloudSettings";
import { SettingsScopeProvider } from "../components/settings/SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "../components/settings/settingsScopeAxis";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button, InlineButton } from "../components/ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { useComposerDraftStore } from "../composerDraftStore";
import { cn } from "../lib/utils";
import { useEnvironments, type EnvironmentPresentation } from "../state/environments";
import { resolveServerSelfUpdateCapability, supportsDesktopAppUpdate } from "../versionSkew";
import { AgentFilesSettings } from "./AgentFilesSettings";
import { CloudStorageSettings } from "./CloudStorageSettings";
import { cloudHostsAtom } from "./pickCloud";
import type { SetupRequest } from "./SetupDialog";

type Page = "account" | "template" | "agents" | "files";

function MachinePicker({
  title,
  choices,
  value,
  disabled,
  onChange,
}: {
  title: string;
  choices: ReadonlyArray<{ environment: EnvironmentPresentation; label: string }>;
  value: EnvironmentId | null;
  disabled: boolean;
  onChange: (id: EnvironmentId) => void;
}) {
  const gt = useGT();
  const items = choices.map(({ environment, label }) => ({
    value: environment.environmentId,
    label,
  }));
  if (items.length === 0 || (items.length === 1 && value !== null)) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-medium">{title}</span>
      <div className="min-w-0 max-w-full">
        <Select
          disabled={disabled}
          items={items}
          value={value}
          onValueChange={(id) => {
            if (id) onChange(id);
          }}
        >
          <SelectTrigger aria-label={title}>
            <SelectValue placeholder={gt`Choose a machine`} />
          </SelectTrigger>
          <SelectPopup>
            {items.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </div>
  );
}

function MachineProblem({
  environment,
  step,
}: {
  environment: EnvironmentPresentation;
  step: ReturnType<typeof cloudSetupStep>;
}) {
  const gt = useGT();
  const { environmentId, label, serverConfig } = environment;
  const connected = environment.connection.phase === "connected";
  const update = connected && step === "update-server";
  return (
    <SettingsRow
      title={label}
      description={
        !connected
          ? gt`Reconnect this machine.`
          : !serverConfig
            ? gt`Checking…`
            : !serverConfig.environment.capabilities.boat
              ? gt`T3 Code on this machine does not support Boat.`
              : update
                ? gt`Update T3 Code on ${{ machine: label }} to start cloud threads.`
                : gt`Connect to ${{ machine: label }} with permission to use Cloud.`
      }
      control={
        update ? (
          <ServerUpdateAction
            environmentId={environmentId}
            serverLabel={label}
            selfUpdate={resolveServerSelfUpdateCapability(serverConfig)}
            installation={serverConfig?.environment.capabilities.serverInstallation}
            desktopAppUpdate={supportsDesktopAppUpdate(serverConfig)}
            targetVersion={APP_VERSION}
            label={gt`Update`}
          />
        ) : null
      }
    />
  );
}

function AgentInstructions() {
  const gt = useGT();
  return (
    <div className="space-y-5 leading-5">
      <div>
        <h3 className="font-medium">
          <InlineButton
            render={<a href={BOAT_AGENTS_URL} target="_blank" rel="noreferrer noopener" />}
          >
            {gt`Sign in to Claude Code or Codex`} <ArrowUpRightIcon className="size-3.5" />
          </InlineButton>
        </h3>
        <p className="mt-1 text-muted-foreground">
          <T>
            In Agents &amp; Proxying, sign in to the agent you’ll use. In Environment, enable Agents
            credentials.
          </T>
        </p>
      </div>
      <div>
        <h3 className="flex items-center gap-2 font-medium">{gt`GitHub (optional)`}</h3>
        <p className="mt-1 text-muted-foreground">
          <T>
            To clone private repositories, push branches or open pull requests, enable GitHub
            repositories in Environment. Choose Connect GitHub and grant Boat access to the project.
          </T>
        </p>
      </div>
      <div className="flex gap-2.5 rounded-xl bg-muted/60 p-3 text-secondary-label">
        <InfoIcon className="mt-0.5 size-4 shrink-0" />
        <p>
          <T>
            Only turn off “Safe for third parties” for VMs you use yourself. It blocks GitHub access
            and, by default, agent sign-ins.
          </T>
        </p>
      </div>
    </div>
  );
}

export default function SetupGuide({
  request,
  close,
}: {
  request: SetupRequest;
  close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { draftId, move } = request;
  const draft = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId)?.cloud : undefined,
  );
  const pinned = useComposerDraftStore(
    (store) =>
      draftId && draft && requiresCloudStarter(draft, store.getComposerDraft(draftId)?.files),
  );
  const [pending, setPending] = useState(0);
  const saving = pending > 0;
  const onSavingChange = (started: boolean) => setPending((count) => count + (started ? 1 : -1));
  const { environments } = useEnvironments();
  const hosts = useAtomValue(cloudHostsAtom, (hostsFor) => hostsFor(draft?.source ?? move?.source));
  const all = environments.map((environment) => {
    const host = hosts.find((candidate) => candidate.environmentId === environment.environmentId);
    const step =
      move && host
        ? selectMoveHost([host], move.source.environmentId, move.scratch, move.files).step
        : cloudSetupStep(host ?? null, draft);
    return {
      environment,
      host,
      step,
      label: settingsScopeEnvironmentLabel(environment, environments),
    };
  });
  const machines = pinned
    ? all.filter(({ environment }) => environment.environmentId === draft?.starterId)
    : all;
  const choices = machines.filter(
    ({ step }) => step !== "permission" && step !== "connect" && step !== "update-server",
  );
  const [fileSourceId, setFileSourceId] = useState<EnvironmentId | null>(null);
  const [picked, setPicked] = useState(request.starter ?? choices[0]?.environment.environmentId);
  const selected = choices.find(({ environment }) => environment.environmentId === picked);
  const environment = selected?.environment;
  const template = selected?.host?.template;
  const building = template?.status === "building";
  const hasKey =
    !!environment?.serverConfig &&
    environment.serverConfig.settings.boat.apiKey !== "" &&
    selected?.step !== "key";
  const ready =
    hasKey && template?.status === "ready" && !template.outdated && !template.replaceFailure;
  const sources = all.filter(
    ({ host }) =>
      host?.template?.status === "ready" &&
      !host.template.outdated &&
      (host.canSetUp || host.environmentId === picked),
  );
  const source = sources.find(
    ({ environment }) => environment.environmentId === (fileSourceId ?? picked),
  );
  const [current, setCurrent] = useState<Page>(!hasKey ? "account" : ready ? "agents" : "template");
  const page = environment && (hasKey || current === "agents") ? current : "account";
  const title = gt`Cloud setup`;
  const steps = {
    account: gt`Boat account`,
    template: gt`VM template`,
    agents: gt`Agents & GitHub`,
    files: gt`Thread files`,
  };
  const labels = {
    account: selected?.label,
    template: building
      ? boatTemplatePhaseText(template.phase, m)
      : ready
        ? gt({ context: "cloud threads are set up" })`Ready`
        : selected?.step === "update"
          ? gt`Update needed`
          : selected?.step === "failed" || (template?.status === "ready" && template.replaceFailure)
            ? gt`Setup failed`
            : gt`About 1 minute`,
    agents: gt`One agent required`,
    files: null,
  };
  const machinePicker = (
    <MachinePicker
      title={gt`Start VMs from`}
      choices={choices}
      disabled={saving}
      value={environment?.environmentId ?? null}
      onChange={(id) => {
        setPicked(id);
        setFileSourceId(null);
        setCurrent("account");
      }}
    />
  );
  const keyError =
    selected?.step === "key" &&
    (template?.status === "unavailable"
      ? boatProblemText(template.problem, m)
      : template?.status === "failed"
        ? boatTemplateFailureText(template.failure, m)
        : null);
  const forward = (next: Page) => (
    <Button disabled={saving} onClick={() => setCurrent(next)}>{gt`Continue`}</Button>
  );
  const finish = <Button disabled={saving} onClick={close}>{gt`Finish`}</Button>;
  const content = !environment ? (
    <>
      <DialogTitle>{gt`Connect a machine to start VMs`}</DialogTitle>
      <DialogDescription>{gt`Connect a machine running T3 Code with Boat support.`}</DialogDescription>
      {machinePicker}
      {machines
        .filter((machine) => !choices.includes(machine))
        .map(({ environment, step }) => (
          <MachineProblem key={environment.environmentId} environment={environment} step={step} />
        ))}
    </>
  ) : page === "account" ? (
    <>
      <DialogTitle>{hasKey ? steps.account : gt`Connect your Boat account`}</DialogTitle>
      {!hasKey && (
        <DialogDescription>{gt`Each cloud thread runs on its own VM at Boat. Sign in to Boat and create a key with the permissions below.`}</DialogDescription>
      )}
      {machinePicker}
      <div className="flex gap-2 rounded-xl bg-muted/60 p-3">
        <MonitorIcon className="mt-0.5 size-4 shrink-0" />
        <p>
          <T>
            <Var>{selected?.label}</Var> stores your key and starts VMs. Your project can be on
            another machine.
          </T>
        </p>
      </div>
      {keyError ? (
        <p role="alert" className="text-destructive">
          {keyError}
        </p>
      ) : null}
      <SettingsSection title={steps.account} hideTitle>
        <BoatAccountRows
          environment={environment}
          onSavingChange={onSavingChange}
          onSaved={() => setCurrent("template")}
        />
      </SettingsSection>
    </>
  ) : page === "template" ? (
    <>
      <DialogTitle>{steps.template}</DialogTitle>
      <DialogDescription>{gt`Build the template once for each T3 Code server version. It takes about 1 minute. You can set up your agent while it builds.`}</DialogDescription>
      <SettingsSection title={steps.template} hideTitle>
        <CloudThreadsRows environment={environment} onSavingChange={onSavingChange} />
      </SettingsSection>
    </>
  ) : page === "agents" ? (
    <>
      <DialogTitle>{steps.agents}</DialogTitle>
      <DialogDescription>{gt`Use the same Boat account as your API key.`}</DialogDescription>
      <AgentInstructions />
    </>
  ) : (
    <>
      <DialogTitle>{steps.files}</DialogTitle>
      {hasKey && <CloudStorageSettings environment={environment} onSavingChange={onSavingChange} />}
      {ready ? (
        <>
          {sources.length > 1 || !source ? (
            <>
              <DialogDescription>{gt`Use the same Boat account as your API key.`}</DialogDescription>
              <MachinePicker
                title={gt`Agent files`}
                choices={sources}
                disabled={saving}
                value={source?.environment.environmentId ?? null}
                onChange={setFileSourceId}
              />
            </>
          ) : null}
          {source?.host?.template?.status === "ready" ? (
            <>
              <p className="text-muted-foreground">{gt`Review what you share with cloud agents on ${{ machine: source.label }}.`}</p>
              <SettingsScopeProvider
                key={source.environment.environmentId}
                search={{ machine: source.environment.environmentId }}
                singleEnvironment
                onChange={() => {}}
              >
                <AgentFilesSettings
                  environment={source.environment}
                  template={source.host.template}
                  onSavingChange={onSavingChange}
                />
              </SettingsScopeProvider>
            </>
          ) : (
            <p>{gt`Reconnect this machine.`}</p>
          )}
        </>
      ) : (
        <p role="status">{labels.template}</p>
      )}
    </>
  );
  const actions = !environment ? (
    <Button disabled={saving} onClick={close}>{gt`Close`}</Button>
  ) : page === "agents" ? (
    <>
      <Button
        variant="outline"
        render={<a href={BOAT_GITHUB_URL} target="_blank" rel="noreferrer noopener" />}
      >
        {gt`Open Boat Environment`}
        <ArrowUpRightIcon />
      </Button>
      {forward(hasKey ? "files" : "account")}
    </>
  ) : page === "account" ? (
    hasKey && forward("template")
  ) : page === "template" ? (
    (ready || building) && forward("agents")
  ) : !ready ? (
    <Button disabled={saving} onClick={() => setCurrent("template")}>
      {steps.template}
    </Button>
  ) : selected?.step === "agent" ? (
    <Button
      disabled={saving}
      onClick={() => {
        close();
        move?.onOpenProviders();
      }}
      render={<Link to="/settings/providers" search={{ machine: environment.environmentId }} />}
    >{gt`Open provider settings`}</Button>
  ) : (
    finish
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogPopup className="max-w-[53rem]" initialFocus={false} showCloseButton={!saving}>
        <div className="flex h-[88dvh] flex-col overflow-hidden rounded-2xl bg-popover text-sm sm:h-[35rem] sm:max-h-[85dvh] sm:flex-row">
          <aside className="flex shrink-0 flex-col bg-muted/45 px-3 py-3 sm:w-[14rem] sm:py-7">
            <div className="mb-3 flex items-center gap-2.5 px-3 text-base font-semibold sm:mb-6">
              <CloudIcon className="size-5" />
              {title}
            </div>
            <nav
              aria-label={title}
              className="flex justify-between gap-1 overflow-auto sm:flex-col"
            >
              {(["account", "template", "agents", "files"] as const).map((id, i) => (
                <button
                  type="button"
                  key={id}
                  onClick={() => setCurrent(id)}
                  disabled={
                    !environment || saving || (!hasKey && (id === "template" || id === "files"))
                  }
                  aria-label={steps[id]}
                  aria-current={page === id ? "step" : undefined}
                  className={cn(
                    "flex min-w-0 items-center gap-2 rounded-xl px-1.5 py-2.5 text-start enabled:cursor-pointer enabled:hover:bg-foreground/5 sm:gap-3 sm:px-3",
                    page === id && "bg-foreground/[.075]",
                  )}
                >
                  {id === "template" && ready ? (
                    <CircleCheckIcon className="size-[18px] shrink-0 text-success" />
                  ) : (
                    <span
                      className={cn(
                        "grid size-[18px] shrink-0 place-items-center rounded-full border border-muted-foreground/40 text-2xs text-muted-foreground",
                        page === id && "border-primary bg-primary text-primary-foreground",
                      )}
                    >
                      {i + 1}
                    </span>
                  )}
                  <span
                    className={cn("flex min-w-0 flex-col gap-0.5", page !== id && "max-sm:hidden")}
                  >
                    <span className="font-medium">{steps[id]}</span>
                    {labels[id] ? (
                      <span className="hidden truncate text-xs text-muted-foreground sm:block">
                        {labels[id]}
                      </span>
                    ) : null}
                  </span>
                </button>
              ))}
            </nav>
          </aside>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              key={page}
              className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pt-5 pb-4 wrap-anywhere sm:px-8 sm:pt-8"
            >
              {environment && page !== "agents" ? (
                <SettingsScopeProvider
                  key={environment.environmentId}
                  search={{ machine: environment.environmentId }}
                  singleEnvironment
                  onChange={() => {}}
                >
                  {content}
                </SettingsScopeProvider>
              ) : (
                content
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 px-5 pt-2 pb-5 sm:px-8 sm:pb-6">
              {actions}
            </div>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
