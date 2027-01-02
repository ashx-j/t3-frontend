import { useAtomValue } from "@effect/atom-react";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { lazy, Suspense } from "react";

import type { DraftId } from "../composerDraftStore";
import { DialogWindow } from "../components/DialogWindow";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";

export interface SetupRequest {
  readonly starter: EnvironmentId | null;
  readonly draftId?: DraftId;
  readonly move?: {
    source: ScopedProjectRef;
    scratch: boolean;
    files: boolean;
    onOpenProviders: () => void;
  };
}

const requestAtom = Atom.make<(SetupRequest & { id: string }) | null>(null).pipe(Atom.keepAlive);
const Guide = lazy(() => import("./SetupGuide"));

export function openCloudSetup(request: SetupRequest) {
  appAtomRegistry.set(requestAtom, { ...request, id: randomUUID() });
}

export function SetupDialog({ request, close }: { request: SetupRequest; close: () => void }) {
  return (
    <Suspense fallback={null}>
      <Guide request={request} close={close} />
    </Suspense>
  );
}

export function CloudSetupDialogHost() {
  const request = useAtomValue(requestAtom);
  if (!request) return null;
  const close = () => appAtomRegistry.set(requestAtom, null);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <SetupDialog request={request} close={close} />
    </DialogWindow>
  );
}
