import { BOAT_SANDBOXES_URL } from "@t3tools/client-runtime/state/boat";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** Says that Boat still has the VM of a thread that T3 Code deleted, or of a draft. */
export async function showKeptVm(of: { readonly title: string | null } | "draft", reason: string) {
  const m = await getMessages();
  toastManager.add({
    // One for all drafts, because nobody can tell them apart.
    ...(of === "draft" ? { id: "cloud-vm-of-draft" } : {}),
    ...stackedThreadToast({
      type: "warning",
      title:
        of === "draft"
          ? m(msg("The cloud machine of a draft is still in your Boat account"))
          : of.title === null
            ? m(msg("The cloud machine of a thread is still in your Boat account"))
            : m(msg`The cloud machine of "${{ title: of.title }}" is still in your Boat account`),
      description: reason,
      timeout: 0,
      actionProps: {
        children: m(msg("Open Boat")),
        onClick: () => void readLocalApi()?.shell.openExternal(BOAT_SANDBOXES_URL),
      },
    }),
  });
}

/** Drops this client's sign-in to a VM, with what it saved of the VM. */
export async function removeVmConnection(environmentId: EnvironmentId) {
  if (!appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId)) return;
  await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, {
    reportFailure: false,
    reportDefect: false,
  });
}
