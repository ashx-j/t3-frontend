import type { BoatAgentFile, BoatAgentFileLeft } from "@t3tools/contracts/boat/agentFiles";
import { expect, it } from "vite-plus/test";

import { agentFilesOverview } from "./agentFiles.ts";

const skill = (agent: BoatAgentFile["agent"], name: string, missing: number): BoatAgentFile => ({
  agent,
  kind: "skill",
  name,
  files: 1,
  sizeBytes: 1,
  missing,
});
const left = (
  agent: BoatAgentFileLeft["agent"],
  name: string,
  reason: BoatAgentFileLeft["reason"],
): BoatAgentFileLeft => ({ agent, kind: "skill", name, reason });

it("puts what the user can fix first, and what a skill lacks only with that skill", () => {
  const overview = agentFilesOverview({
    files: [skill("claude", "deploy", 2), skill("codex", "deploy", 0)],
    leftBehind: [
      left("claude", ".trash", "hidden"),
      left("claude", "deploy/.env.example", "hidden"),
      left("claude", "broken", "unreadable"),
      left("claude", "deploy/config/key.pem", "looks-like-secret"),
    ],
  });
  expect(
    overview.fixable.map(({ items, reason }) => [reason, items.map(({ name }) => name)]),
  ).toEqual([
    ["looks-like-secret", ["deploy/config/key.pem"]],
    ["unreadable", ["broken"]],
  ]);
  expect(overview.staying.map(({ items }) => items.map(({ name }) => name))).toEqual([[".trash"]]);
  const [skills] = overview.groups;
  expect(skills?.incomplete).toBe(1);
  expect(skills?.items.map(({ without }) => without.map(({ name }) => name))).toEqual([
    [".env.example", "config/key.pem"],
    [],
  ]);
});
