import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  BOAT_API_KEYS_URL,
  BOAT_BILLING_URL,
  BOAT_KEY_COMMAND,
  boatComputeText,
  boatKeyFromDraft,
  boatPlanText,
  boatProblemText,
  boatStartBlockedText,
  boatTemplateFailureText,
  boatTemplatePhaseText,
} from "@t3tools/client-runtime/state/boat";
import { settingSecretSources } from "@t3tools/client-runtime/secret-request";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOAT_KEY_ACTIONS, type BoatAccount } from "@t3tools/contracts/boat/account";
import type {
  BoatSetUpTemplateInput,
  BoatTemplate,
  BoatTemplateFailure,
} from "@t3tools/contracts/boat/template";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import * as Redacted from "effect/Redacted";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { AgentFilesSettings } from "../../boat/AgentFilesSettings";
import { CloudStorageSettings } from "../../boat/CloudStorageSettings";
import { openCloudSetup } from "../../boat/SetupDialog";
import { MachineSizeRow } from "../../boat/MachineSize";
import { VmStartupRows } from "../../boat/VmStartup";
import { FailedSetupCommand, SetupCommandsRow, useSetupCommands } from "../../boat/SetupCommands";
import { boatEnvironment, refreshBoatAccount } from "../../state/boat";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CommandBlock } from "../CommandBlock";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { SecretInput } from "./SecretInput";
import { SecretSourceSelect } from "./SecretSourceInput";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const BOAT_KEY_PATHS = ["boat.apiKey"];

export function CloudSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment, configPending } = useSettingsScope();
  const config = environment?.serverConfig;
  const hasKey =
    environment?.connection.phase === "connected" &&
    config?.environment.capabilities.boat === true &&
    config.settings.boat.apiKey !== "";
  const cloud = useEnvironmentQuery(
    hasKey ? boatEnvironment.cloud({ environmentId: environment.environmentId, input: {} }) : null,
  );
  const template = hasKey ? cloud.data?.template : undefined;
  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        "cloud-threads": hasKey ? undefined : "boat-account",
        "cloud-machine-size": hasKey ? undefined : "boat-account",
        "cloud-setup-commands": hasKey ? undefined : "boat-account",
        "cloud-agent-files":
          template?.status === "ready" ? undefined : hasKey ? "cloud-threads" : "boat-account",
      }}
    >
      <SettingsSection
        {...setting("boat-account")}
        headerAction={
          <Button
            size="sm"
            variant="outline"
            onClick={() => openCloudSetup({ starter: environment?.environmentId ?? null })}
          >
            {gt`Cloud setup`}
          </Button>
        }
      >
        {environment?.connection.phase === "connected" && config ? (
          config.environment.capabilities.boat === true ? (
            <BoatAccountRows key={environment.environmentId} environment={environment} />
          ) : (
            <Notice>
              <T>
                T3 Code on <Var>{environment.label}</Var> does not support cloud threads.
              </T>
            </Notice>
          )
        ) : configPending ? (
          <Notice>
            <SettingsLoadingNotice />
          </Notice>
        ) : (
          <Notice>
            <T>Connect an environment to manage its Boat account.</T>
          </Notice>
        )}
      </SettingsSection>
      {hasKey ? (
        <SettingsSection {...setting("cloud-threads")}>
          <CloudThreadsRows key={environment.environmentId} environment={environment} />
        </SettingsSection>
      ) : null}
      {hasKey ? (
        <CloudStorageSettings key={environment.environmentId} environment={environment} />
      ) : null}
      {hasKey && template?.status === "ready" ? (
        <AgentFilesSettings
          key={environment.environmentId}
          environment={environment}
          template={template}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

export function CloudThreadsRows({
  environment,
  onSavingChange,
}: {
  readonly onSavingChange?: (saving: boolean) => void;
  readonly environment: EnvironmentPresentation;
}) {
  const guide = onSavingChange !== undefined;
  const commands = useSetupCommands(environment, onSavingChange);
  const setup = (
    <CloudThreadsRow
      environmentId={environment.environmentId}
      saveCommands={commands.save}
      onSavingChange={onSavingChange}
    />
  );
  return (
    <>
      {!guide && setup}
      <MachineSizeRow environment={environment} onSavingChange={onSavingChange} />
      {!guide && <VmStartupRows environment={environment} />}
      <SetupCommandsRow commands={commands} />
      {guide && setup}
    </>
  );
}

function useTemplateSetup(
  environmentId: EnvironmentId,
  saveCommands: () => Promise<boolean>,
  onSavingChange?: (saving: boolean) => void,
) {
  const gt = useGT();
  const canSetUp = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const setUpTemplate = useAtomCommand(boatEnvironment.setUpTemplate, { reportFailure: false });
  const [requestFailed, setRequestFailed] = useState(false);

  const setUp = async (input: BoatSetUpTemplateInput = {}) => {
    setRequestFailed(false);
    // The field says it itself when that fails.
    if (!(await saveCommands())) return;
    onSavingChange?.(true);
    const result = await setUpTemplate({ environmentId, input });
    onSavingChange?.(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) setRequestFailed(true);
  };
  const button = (label: string, variant: "default" | "outline", onClick: () => void) => (
    <Button size="sm" variant={variant} disabled={!canSetUp} onClick={onClick}>
      {label}
    </Button>
  );
  const problem = (text: string) => (
    <span role="alert" className="text-destructive">
      {text}
    </span>
  );
  const requestProblem = requestFailed
    ? problem(gt`Couldn’t start the setup. Check your connection and try again.`)
    : undefined;

  return { button, problem, setUp, requestProblem };
}

function CloudThreadsRow({
  environmentId,
  saveCommands,
  onSavingChange,
}: {
  readonly onSavingChange: ((saving: boolean) => void) | undefined;
  readonly environmentId: EnvironmentId;
  readonly saveCommands: () => Promise<boolean>;
}) {
  const m = useMessages();
  const gt = useGT();
  const cloud = useEnvironmentQuery(boatEnvironment.cloud({ environmentId, input: {} }), m);
  const { button, problem, setUp, requestProblem } = useTemplateSetup(
    environmentId,
    saveCommands,
    onSavingChange,
  );
  const template: BoatTemplate | null = cloud.data?.template ?? null;
  if (cloud.error !== null || template?.status === "unavailable") {
    return (
      <SettingsRow
        title={gt`Status not loaded`}
        status={problem(
          template?.status === "unavailable"
            ? boatProblemText(template.problem, m)
            : (cloud.error ?? ""),
        )}
        control={
          <Button size="sm" variant="outline" disabled={cloud.isPending} onClick={cloud.refresh}>
            <T>Retry</T>
          </Button>
        }
      />
    );
  }
  switch (template?.status) {
    case "missing":
      return (
        <SettingsRow
          title={gt`Not set up`}
          status={requestProblem}
          control={button(gt`Set up cloud`, "default", () => void setUp())}
        />
      );
    case "building":
      return (
        <SettingsRow
          title={gt`Setting up`}
          control={
            <span
              role="status"
              className="inline-flex items-center gap-2 text-sm text-muted-foreground"
            >
              <Spinner size="sm" tone="muted" aria-hidden />
              {boatTemplatePhaseText(template.phase, m)}
            </span>
          }
        />
      );
    case "ready":
      if (template.outdated) {
        return (
          <SettingsRow
            title={gt`Update needed`}
            status={requestProblem ?? template.version}
            control={button(gt`Update`, "default", () => void setUp())}
          />
        );
      }
      if (template.replaceFailure !== undefined) {
        return (
          <FailedSetup
            failure={template.replaceFailure}
            description={gt`New cloud threads use the setup from before.`}
            requestProblem={requestProblem}
            control={button(gt`Set up again`, "default", () => void setUp({ again: true }))}
          />
        );
      }
      return template.setupCommandsChanged === true ? (
        <SettingsRow
          title={gt`Setup commands changed`}
          status={requestProblem ?? gt`Set up again to use them in new cloud threads.`}
          control={button(gt`Set up again`, "default", () => void setUp({ again: true }))}
        />
      ) : (
        <SettingsRow
          title={gt({ context: "cloud threads are set up" })`Ready`}
          status={requestProblem ?? template.version}
          control={button(gt`Set up again`, "outline", () => void setUp({ again: true }))}
        />
      );
    case "failed":
      return (
        <FailedSetup
          failure={template.failure}
          requestProblem={requestProblem}
          control={button(gt`Retry`, "outline", () => void setUp())}
        />
      );
    // `no-key` lasts until the server has seen a new key.
    default:
      return (
        <Notice>
          <SettingsLoadingNotice />
        </Notice>
      );
  }
}

function FailedSetup({
  control,
  description,
  failure,
  requestProblem,
}: {
  readonly control: ReactNode;
  readonly description?: string;
  readonly failure: BoatTemplateFailure;
  readonly requestProblem: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsRow
      title={gt`Setup failed`}
      description={description}
      status={
        requestProblem ?? (
          <span role="alert" className="text-destructive">
            {boatTemplateFailureText(failure, m)}
          </span>
        )
      }
      control={control}
    >
      {failure.reason === "command-failed" && failure.command !== undefined ? (
        <FailedSetupCommand command={failure.command} output={failure.output} />
      ) : null}
    </SettingsRow>
  );
}

function Notice({ children }: { readonly children: ReactNode }) {
  return <div className="px-4 py-3 text-sm text-muted-foreground">{children}</div>;
}

export function BoatAccountRows({
  environment,
  onSaved,
  onSavingChange,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onSaved?: () => void;
  readonly onSavingChange?: (saving: boolean) => void;
}) {
  const { environmentId, serverConfig } = environment;
  const m = useMessages();
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const saved = serverConfig?.settings.boat.apiKey ?? "";
  const hasKey = saved !== "";
  const account = useEnvironmentQuery(
    hasKey && canRead ? boatEnvironment.account({ environmentId, input: {} }) : null,
    m,
  );
  const copies = useEnvironmentQuery(
    hasKey ? boatEnvironment.threadCopies({ environmentId, input: {} }) : null,
    m,
  );
  const status = account.data;
  const problem =
    status?.status === "unavailable" ? boatProblemText(status.problem, m) : account.error;

  return (
    <>
      <BoatKeyRow
        environment={environment}
        saved={saved}
        onSaved={onSaved}
        onSavingChange={onSavingChange}
      />
      {copies.data?.problem?.reason === "key-not-allowed" ? (
        <SettingsRow
          title={gt`Finished threads are not copied`}
          status={
            <span role="alert" className="text-warning-foreground">
              {`${boatProblemText(copies.data.problem, m)} ${gt`Replace it with a new one.`}`}
            </span>
          }
        />
      ) : null}
      {!hasKey || !canRead ? null : problem !== null ? (
        <SettingsRow
          title={gt`Account not loaded`}
          status={
            <span role="alert" className="text-destructive">
              {problem}
            </span>
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={account.isPending}
              onClick={account.refresh}
            >
              <T>Retry</T>
            </Button>
          }
        />
      ) : status?.status === "ready" ? (
        <AccountRows account={status.account} />
      ) : (
        <Notice>
          <SettingsLoadingNotice />
        </Notice>
      )}
    </>
  );
}

function AccountRows({ account }: { readonly account: BoatAccount }) {
  const gt = useGT();
  const m = useMessages();
  const blocked = boatStartBlockedText(account, m);
  const value = (text: string) => <span className="text-sm tabular-nums">{text}</span>;
  return (
    <>
      {blocked !== null ? (
        <SettingsRow
          title={gt`Boat cannot start a sandbox`}
          status={
            <span role="alert" className="text-warning-foreground">
              {blocked}
            </span>
          }
          control={
            <Button
              size="xs"
              variant="outline"
              render={<a href={BOAT_BILLING_URL} target="_blank" rel="noreferrer noopener" />}
            >
              <T>Open billing</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </Button>
          }
        />
      ) : null}
      {account.plan !== null ? (
        <SettingsRow
          title={gt({ context: "subscription plan of an account" })`Plan`}
          control={value(boatPlanText(account.plan, m))}
        />
      ) : null}
      {account.compute !== null ? (
        <SettingsRow
          title={gt`Compute left`}
          control={value(boatComputeText(account.compute, m))}
        />
      ) : null}
      <SettingsRow
        title={gt`Running sandboxes`}
        control={value(
          gt`${{ running: account.sandboxes.running }} of ${{ limit: account.sandboxes.limit }}`,
        )}
      />
    </>
  );
}

function BoatKeyRow({
  onSaved,
  onSavingChange,
  environment,
  saved,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onSaved: (() => void) | undefined;
  readonly onSavingChange: ((saving: boolean) => void) | undefined;
  readonly saved: SettingsSecretValue;
}) {
  const { environmentId, label, serverConfig } = environment;
  const gt = useGT();
  const m = useMessages();
  const inputId = useId();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWrite = canWriteSettings && canManageProviders;
  const isDenied = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const checkKey = useAtomCommand(boatEnvironment.checkKey, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const sources = canWrite ? settingSecretSources(serverConfig, saved, m) : [];
  const savedReference = isSecretReference(saved) ? saved : null;
  const [replacing, setReplacing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(
    savedReference?.provider ?? null,
  );
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const apiKey = boatKeyFromDraft(draft, source);
  const hasKey = saved !== "";
  const editing = !hasKey || replacing;
  const editable =
    canWrite &&
    !BOAT_KEY_PATHS.some((path) => isManagedSettingPath(serverConfig?.managedPolicy, path));
  const invalidDraft =
    draft.trim() !== "" && apiKey === undefined
      ? (source?.invalidReferenceMessage ?? gt`A Boat API key starts with boat_.`)
      : null;
  const lacksPermission = isDenied
    ? gt`This connection lacks permission to change this on ${{ machine: label }}.`
    : undefined;
  const saveFailed = gt`Couldn’t save this change. Check your connection and try again.`;

  const write = async (value: SettingsSecretValue) => {
    const result = await updateSettings({
      environmentId,
      input: { patch: { boat: { apiKey: value } } },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) setError(saveFailed);
      return false;
    }
    refreshBoatAccount(environmentId);
    return true;
  };

  const save = async () => {
    if (apiKey === undefined || busy) return;
    setBusy(true);
    onSavingChange?.(true);
    setError(null);
    const checked = await checkKey({
      environmentId,
      input: { apiKey: typeof apiKey === "string" ? Redacted.make(apiKey) : apiKey },
    });
    if (checked._tag === "Failure") {
      if (!isAtomCommandInterrupted(checked)) setError(saveFailed);
    } else if (checked.value.status === "unavailable") {
      setError(boatProblemText(checked.value.problem, m));
    } else if (await write(apiKey)) {
      setDraft("");
      setReplacing(false);
      if (checked.value.status === "ready" && checked.value.account.canStart) onSaved?.();
    }
    setBusy(false);
    onSavingChange?.(false);
  };

  const form = (
    <form
      className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-96"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {sources.length > 0 ? (
        <SecretSourceSelect
          value={sourceId}
          sources={sources}
          label={gt`${{ company: "Boat" }} API key`}
          disabled={busy}
          onValueChange={(next) => {
            setSourceId(next);
            setDraft("");
            setError(null);
          }}
        />
      ) : null}
      <div className="min-w-0 flex-1">
        {source !== null ? (
          <Input
            key={source.id}
            id={inputId}
            size="sm"
            placeholder={source.referencePlaceholder}
            value={draft}
            disabled={busy}
            autoFocus={replacing}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
          />
        ) : (
          <SecretInput
            id={inputId}
            size="sm"
            placeholder={gt`Enter API key`}
            value={draft}
            disabled={busy}
            autoFocus={replacing}
            maxLength={4096}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
          />
        )}
      </div>
      {replacing ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setReplacing(false);
            setDraft("");
            setError(null);
          }}
        >
          <T>Cancel</T>
        </Button>
      ) : null}
      <Button type="submit" size="sm" disabled={busy || apiKey === undefined}>
        {busy ? gt`Checking…` : gt`Save`}
      </Button>
    </form>
  );
  const createKey = (
    <InlineButton render={<a href={BOAT_API_KEYS_URL} target="_blank" rel="noreferrer noopener" />}>
      <T>Create a key in Boat</T>
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
  return (
    <>
      <SettingsRow
        serverScoped
        managedPaths={BOAT_KEY_PATHS}
        managed={lacksPermission}
        title={editing ? <label htmlFor={inputId}>{gt`API key`}</label> : gt`API key`}
        status={
          error !== null ? (
            <span role="alert" className="text-destructive">
              {error}
            </span>
          ) : (
            (invalidDraft ?? lacksPermission)
          )
        }
        control={
          editing ? (
            form
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(true)}>
                <T>Remove key…</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setReplacing(true)}
              >
                <T>Replace key</T>
              </Button>
            </>
          )
        }
      >
        {editing && editable ? (
          <div className="grid justify-items-start gap-2 pt-2 pb-2 text-xs text-muted-foreground">
            {createKey}
            {onSaved ? (
              <>
                <div dir="ltr" className="flex flex-wrap gap-1">
                  {BOAT_KEY_ACTIONS.map((action) => (
                    <code key={action} className="rounded bg-muted px-1.5 py-0.5">
                      {action}
                    </code>
                  ))}
                </div>
                <details className="w-full">
                  <summary className="cursor-pointer">{gt`Use the Boat CLI`}</summary>
                  <CommandBlock wrap command={BOAT_KEY_COMMAND} className="mt-2 w-full" />
                </details>
              </>
            ) : (
              <CommandBlock wrap command={BOAT_KEY_COMMAND} className="w-full" />
            )}
          </div>
        ) : null}
      </SettingsRow>
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove the ${{ company: "Boat" }} key?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`Replace the secrets of your MCP servers if you no longer trust a cloud thread.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setRemoving(false);
                setError(null);
                setSourceId(null);
                setBusy(true);
                onSavingChange?.(true);
                void write("").finally(() => {
                  setBusy(false);
                  onSavingChange?.(false);
                });
              }}
            >
              <T>Remove key</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
