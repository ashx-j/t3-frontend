import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../state/presentation";
import { cloudOfHostAtom } from "./threadSends";

/** What `cloudOfHostAtom` has, but null while the machine is not connected. */
export const cloudStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected"
      ? get(cloudOfHostAtom(environmentId))
      : null,
  ),
);
