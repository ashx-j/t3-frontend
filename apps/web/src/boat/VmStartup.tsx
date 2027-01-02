import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  BoatSpareIdleMinutes,
  BoatVmStartup,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow } from "../components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import type { EnvironmentPresentation } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

export function VmStartupRows({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const { environmentId, serverConfig, label } = environment;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!serverConfig?.environment.capabilities.boatVmStartup) return null;
  const { vmStartup, spareIdleMinutes } = serverConfig.settings.boat;
  const save = async (boat: NonNullable<ServerSettingsPatch["boat"]>) => {
    setSaving(true);
    setFailed(false);
    const result = await updateSettings({ environmentId, input: { patch: { boat } } });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) setFailed(true);
    setSaving(false);
  };
  const disabled = (path: string) =>
    !canWrite || saving || isManagedSettingPath(serverConfig.managedPolicy, path);
  const names = {
    send: gt`On send or confirmed move`,
    compose: gt`While composing`,
    select: gt`On Cloud selection`,
    spare: gt`Keep 1 VM ready`,
  };
  const modes = BoatVmStartup.literals.map((value) => ({ value, label: names[value] }));
  const idle = BoatSpareIdleMinutes.literals.map((value) => ({
    value,
    label: gt`${{ minutes: value }} min`,
  }));
  const title = gt`VM startup`;
  const idleTitle = gt`Discard unused VM after`;
  return (
    <>
      <SettingsRow
        serverScoped
        title={title}
        managedPaths={["boat.vmStartup"]}
        description={
          vmStartup === "spare"
            ? gt`Uses Boat compute while you use T3. Windows and devices share 1 spare. It gets your project only when you send or confirm a move.`
            : vmStartup === "select"
              ? gt`Picking Cloud starts a VM, even for an empty draft or an unconfirmed move.`
              : vmStartup === "compose"
                ? gt`Starts when you add content or pick Cloud with content in the draft.`
                : undefined
        }
        status={
          failed ? (
            <span
              role="alert"
              className="text-destructive"
            >{gt`Couldn’t save this change. Check your connection and try again.`}</span>
          ) : denied ? (
            gt`This connection lacks permission to change this on ${{ machine: label }}.`
          ) : undefined
        }
        control={
          <Select
            items={modes}
            value={vmStartup}
            disabled={disabled("boat.vmStartup")}
            onValueChange={(value) => {
              if (value && value !== vmStartup) void save({ vmStartup: value });
            }}
          >
            <SelectTrigger size="sm" aria-label={title}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {modes.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {vmStartup === "spare" && (
        <SettingsRow
          serverScoped
          title={idleTitle}
          managedPaths={["boat.spareIdleMinutes"]}
          description={gt`Time since your last activity on any connected device.`}
          control={
            <Select
              items={idle}
              value={spareIdleMinutes}
              disabled={disabled("boat.spareIdleMinutes")}
              onValueChange={(value) => {
                if (value && value !== spareIdleMinutes) void save({ spareIdleMinutes: value });
              }}
            >
              <SelectTrigger size="sm" aria-label={idleTitle}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {idle.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      )}
    </>
  );
}
