import { boatMachineText } from "@t3tools/client-runtime/state/boat";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { BoatMachineSize } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { SettingsRow } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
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

const MANAGED_PATHS = ["boat.machineSize"];

/** Picks the machine that new cloud threads run on. */
export function MachineSizeRow({
  environment: { environmentId, label, serverConfig },
  onSavingChange,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onSavingChange?: ((saving: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchable = useSearchableSetting()("cloud-machine-size");
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const isDenied = useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState<BoatMachineSize | null>(null);
  const [failed, setFailed] = useState(false);
  const saved = serverConfig?.settings.boat.machineSize;
  const items = BoatMachineSize.literals.map((value) => ({
    value,
    label: boatMachineText(value, m),
  }));

  const save = async (machineSize: BoatMachineSize) => {
    setSaving(machineSize);
    onSavingChange?.(true);
    setFailed(false);
    const result = await updateSettings({
      environmentId,
      input: { patch: { boat: { machineSize } } },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) setFailed(true);
    setSaving(null);
    onSavingChange?.(false);
  };

  return (
    <SettingsRow
      serverScoped
      managedPaths={MANAGED_PATHS}
      {...searchable}
      description={gt`For new cloud threads. A thread keeps the machine it started on.`}
      status={
        failed ? (
          <span role="alert" className="text-destructive">
            {gt`Couldn’t save this change. Check your connection and try again.`}
          </span>
        ) : isDenied ? (
          gt`This connection lacks permission to change this on ${{ machine: label }}.`
        ) : undefined
      }
      control={
        <Select
          items={items}
          value={saving ?? saved ?? null}
          disabled={
            !canWrite ||
            saving !== null ||
            MANAGED_PATHS.some((path) => isManagedSettingPath(serverConfig?.managedPolicy, path))
          }
          onValueChange={(size) => {
            if (size !== null && size !== saved) void save(size);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Machine size`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
