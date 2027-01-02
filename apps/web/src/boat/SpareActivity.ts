import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";

const starters = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(([id, machine]) => {
    const config = machine.serverConfig;
    return machine.connection.phase === "connected" &&
      !isThreadMachine(machine.entry) &&
      config?.environment.capabilities.boatVmStartup &&
      config.settings.boat.vmStartup === "spare" &&
      config.settings.boat.apiKey &&
      get(boatEnvironment.noteActivity.permissionAtom(id))
      ? [id]
      : [];
  }),
);

const reported = new Map<EnvironmentId, number>();
let lastInput = -Infinity;
const report = (ids: ReadonlyArray<EnvironmentId>) => {
  if (Date.now() - lastInput > 5_000) return;
  for (const environmentId of ids) {
    if (lastInput - (reported.get(environmentId) ?? -Infinity) < 15_000) continue;
    reported.set(environmentId, lastInput);
    void runAtomCommand(
      appAtomRegistry,
      boatEnvironment.noteActivity,
      { environmentId, input: {} },
      { reportFailure: false, reportDefect: false },
    );
  }
  for (const id of reported.keys()) if (!ids.includes(id)) reported.delete(id);
};

/** The connection can stay open overnight. Only a user action renews the spare. */
export function followSpareInput(owner: Document) {
  const input = (event: Event) => {
    if (!event.isTrusted || owner.hidden) return;
    lastInput = Date.now();
    report(appAtomRegistry.get(starters));
  };
  const events = ["pointerdown", "keydown", "wheel", "input"] as const;
  for (const event of events)
    owner.addEventListener(event, input, { capture: true, passive: true });
  return () => {
    for (const event of events) owner.removeEventListener(event, input, true);
  };
}

export function followSpareActivity() {
  const stop = followSpareInput(document);
  const unsubscribe = appAtomRegistry.subscribe(starters, report);
  return () => {
    unsubscribe();
    stop();
    reported.clear();
    lastInput = -Infinity;
  };
}
