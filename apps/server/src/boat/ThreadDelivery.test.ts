import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import { resolveOnVm } from "./ThreadDelivery.ts";

const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-27T00:00:00.000Z",
  models: [{ slug: "on-both", name: "On both", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["approval-required", "full-access"],
};

const resolve = (
  model: string,
  {
    instanceId = "codex",
    runtimeMode = "full-access" as RuntimeMode,
    driver = "codex",
    onVm = codex,
  } = {},
) =>
  resolveOnVm(
    { providers: [onVm], settings: DEFAULT_SERVER_SETTINGS },
    {
      projectId: ProjectId.make("project-1"),
      launch: {
        modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        runtimeMode,
        interactionMode: "default",
      },
      driver,
    },
  );

it.effect("runs a thread on the VM only with the model and mode that the user chose", () =>
  Effect.gen(function* () {
    const secondAccount = yield* resolve("on-both", { instanceId: "codex-work" });
    assert.deepStrictEqual(secondAccount.modelSelection, {
      instanceId: codex.instanceId,
      model: "on-both",
    });
    const failures = yield* Effect.all([
      Effect.flip(resolve("only-here")),
      Effect.flip(resolve("on-both", { instanceId: "claudeAgent", driver: "claudeAgent" })),
      Effect.flip(resolve("on-both", { runtimeMode: "auto" })),
      Effect.flip(resolve("on-both", { onVm: { ...codex, status: "error", models: [] } })),
      Effect.flip(resolve("on-both", { onVm: { ...codex, auth: { status: "unauthenticated" } } })),
    ]);
    assert.deepStrictEqual(
      failures.map(({ failure }) => failure.reason),
      [
        "model-unavailable",
        "model-unavailable",
        "refused",
        "agent-unavailable",
        "agent-unavailable",
      ],
    );
  }),
);
