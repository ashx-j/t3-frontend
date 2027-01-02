import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Textarea } from "../components/ui/textarea";
import type { EnvironmentPresentation } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { makeLatestSave } from "./latestSave";

const MANAGED_PATHS = ["boat.setupCommands"];
const EXAMPLE = `sudo apt-get update && sudo apt-get install -y ripgrep
curl -LsSf https://astral.sh/uv/install.sh | sh`;

/** The field with the commands, for its row and for the button that runs them. */
export function useSetupCommands(
  { environmentId, label, serverConfig }: EnvironmentPresentation,
  onSavingChange?: (saving: boolean) => void,
) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // The commands run next to the user's sign-ins, so they need the right to run agents too.
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const isWriteDenied = useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const isOperateDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const saved = serverConfig?.settings.boat.setupCommands ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [saveLatest] = useState(() =>
    makeLatestSave(async (setupCommands) => {
      const result = await updateSettings({
        environmentId,
        input: { patch: { boat: { setupCommands } } },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) setFailed(true);
      return result._tag === "Success";
    }),
  );

  /** Whether the server has what the field shows. */
  const save = async () => {
    if (draft === null) return true;
    onSavingChange?.(true);
    const isSaved = await saveLatest(draft.trim(), saved);
    onSavingChange?.(false);
    if (isSaved) {
      setFailed(false);
      // Unless the user went on typing.
      setDraft((current) => (current === draft ? null : current));
    }
    return isSaved;
  };
  return {
    value: draft ?? saved,
    setDraft,
    save,
    failed,
    lacksPermission:
      isWriteDenied || isOperateDenied
        ? gt`This connection lacks permission to change this on ${{ machine: label }}.`
        : null,
    editable:
      canWrite &&
      canOperate &&
      !MANAGED_PATHS.some((path) => isManagedSettingPath(serverConfig?.managedPolicy, path)),
  };
}

/** The commands that install the user's tools each time that cloud threads are set up. */
export function SetupCommandsRow({
  commands: { editable, failed, lacksPermission, save, setDraft, value },
}: {
  readonly commands: ReturnType<typeof useSetupCommands>;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting()("cloud-setup-commands");

  return (
    <SettingsRow
      serverScoped
      managedPaths={MANAGED_PATHS}
      {...searchable}
      description={gt`Install tools for your agents, one command per line. Secrets belong in your Boat environment.`}
      status={
        failed ? (
          <span role="alert" className="text-destructive">
            {gt`Couldn’t save this change. Check your connection and try again.`}
          </span>
        ) : (
          lacksPermission
        )
      }
    >
      <div className="mt-3 pb-3.5">
        <Textarea
          dir="ltr"
          rows={3}
          aria-label={gt`Setup commands`}
          placeholder={EXAMPLE}
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          maxLength={20_000}
          disabled={!editable}
          value={value}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void save()}
        />
      </div>
    </SettingsRow>
  );
}

/** The command that failed and the last it printed. */
export function FailedSetupCommand({
  command,
  output = "",
}: {
  readonly command: string;
  readonly output?: string | undefined;
}) {
  return (
    <div
      dir="ltr"
      className="mt-2 mb-2 rounded-md bg-muted/40 px-3 py-2 font-mono text-xs wrap-anywhere"
    >
      <p className="line-clamp-2">$ {command}</p>
      {output === "" ? null : (
        // The reversed column starts at its end, where the reason is.
        <div className="mt-1 flex max-h-40 flex-col-reverse overflow-auto">
          <pre className="font-mono whitespace-pre-wrap text-muted-foreground">{output}</pre>
        </div>
      )}
    </div>
  );
}
