import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { validInstancesInstead } from "./AgentSettings.ts";

const provider = (instanceId: string, driver: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
});

it("names the valid providers for an unknown one, and lets one pass that only the VM has", () => {
  const providers = [provider("codex", "codex"), provider("codex_work", "codex")];
  expect(validInstancesInstead("claude", providers)).toEqual([
    "claudeAgent",
    "codex",
    "codex_work",
  ]);
  expect(validInstancesInstead("claudeAgent", providers)).toBeNull();
  expect(validInstancesInstead("codex_work", providers)).toBeNull();
});
