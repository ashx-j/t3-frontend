import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { type EnvironmentPresentation, useEnvironments } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

import { storageOwnersAtom, storageFailuresAtom } from "./threadSends";

const MANAGED_PATHS = ["boat.storageEnvironmentId"];

export function CloudStorageSettings({
  environment,
  onSavingChange,
}: {
  readonly onSavingChange?: (saving: boolean) => void;
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const { environmentId, serverConfig } = environment;
  const { environments } = useEnvironments();
  const owners = useAtomValue(storageOwnersAtom);
  const failures = useAtomValue(storageFailuresAtom);
  const owner = owners.get(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState<EnvironmentId | null>(null);
  const [failed, setFailed] = useState(false);
  if (!serverConfig?.environment.capabilities.boatThreadStorage) return null;
  const selected = serverConfig.settings.boat.storageEnvironmentId ?? environmentId;
  const online = environments.filter(
    ({ connection, serverConfig: config }) =>
      connection.phase === "connected" &&
      config?.environment.capabilities.boatThreadStorage &&
      config.settings.boat.apiKey,
  );
  const items = online.flatMap(({ environmentId: value, label }) =>
    owner && owners.get(value) === owner ? [{ value, label }] : [],
  );
  const isListed = items.some(({ value }) => value === selected);
  // Until the account is known, a connected machine counts as available, unless its own check failed.
  const offline =
    !isListed &&
    (owner !== undefined ||
      owners.get(selected) === null ||
      !online.some(({ environmentId: id }) => id === selected));
  if (!isListed)
    items.push({
      value: selected,
      label: environments.find(({ environmentId: id }) => id === selected)?.label ?? selected,
    });
  const save = async (id: EnvironmentId) => {
    setFailed(false);
    setSaving(id);
    onSavingChange?.(true);
    const result = await update({
      environmentId,
      input: { patch: { boat: { storageEnvironmentId: id === environmentId ? null : id } } },
    });
    setFailed(result._tag === "Failure");
    onSavingChange?.(false);
    setSaving(null);
  };
  return (
    <SettingsSection title={gt`Thread storage`}>
      <SettingsRow
        serverScoped
        managedPaths={MANAGED_PATHS}
        title={gt`Storage machine`}
        description={gt`Saves conversations and work after Cloud stops. Choose a machine with access to the same Boat account.`}
        status={
          failed ? (
            <span
              role="alert"
              className="text-destructive"
            >{gt`Couldn’t save this change. Check your connection and try again.`}</span>
          ) : offline || failures.has(selected) ? (
            <span
              role="status"
              className="text-warning-foreground"
            >{gt`Storage unavailable. Copying resumes when this machine reconnects with Boat access.`}</span>
          ) : undefined
        }
        control={
          <Select
            items={items}
            value={saving ?? selected}
            disabled={
              !canWrite ||
              saving !== null ||
              MANAGED_PATHS.some((path) => isManagedSettingPath(serverConfig.managedPolicy, path))
            }
            onValueChange={(id) => {
              if (id && id !== selected) void save(id);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Storage machine`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {items.map(({ label, value }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
