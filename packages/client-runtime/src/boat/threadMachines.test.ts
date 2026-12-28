import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import { v2Project } from "../state/orchestrationV2TestFixtures.ts";
import type { EnvironmentProject } from "../state/models.ts";
import { buildProjectGroups } from "../state/projectGrouping.ts";
import { resolveNewThreadProject } from "../state/newThreadProject.ts";
import { createOwnMachinesAtom, newThreadHomeRef } from "./threadMachines.ts";

const laptop = EnvironmentId.make("laptop");
const vm = EnvironmentId.make("cloud-1");

const StoredProfile = Schema.fromJsonString(BearerConnectionProfile);
const encodeProfile = Schema.encodeSync(StoredProfile);
const decodeProfile = Schema.decodeSync(StoredProfile);

function savedEntry(environmentId: EnvironmentId, threadMachine: boolean): ConnectionCatalogEntry {
  const connectionId = `bearer:${environmentId}`;
  const label = environmentId;
  return {
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: Option.some(
      decodeProfile(
        encodeProfile(
          new BearerConnectionProfile({
            connectionId,
            environmentId,
            label,
            httpBaseUrl: `https://${environmentId}.example.test/`,
            wsBaseUrl: `wss://${environmentId}.example.test/`,
            ...(threadMachine ? { threadMachine } : {}),
          }),
        ),
      ),
    ),
    enabled: true,
  };
}

it("leaves a saved VM out of the machines before it has connected", () => {
  const all = Atom.make<ReadonlyMap<EnvironmentId, { readonly entry: ConnectionCatalogEntry }>>(
    new Map([
      [laptop, { entry: savedEntry(laptop, false) }],
      [vm, { entry: savedEntry(vm, true) }],
    ]),
  );
  const registry = AtomRegistry.make();
  expect([...registry.get(createOwnMachinesAtom(all)).keys()]).toEqual([laptop]);
});

it("groups a VM's project with the one it came from and never opens a new thread on it", () => {
  const home: EnvironmentProject = {
    ...v2Project,
    environmentId: laptop,
    id: ProjectId.make("app"),
    workspaceRoot: "/home/me/app",
  };
  const other = { ...home, id: ProjectId.make("other"), workspaceRoot: "/home/me/other" };
  const onVm: EnvironmentProject = {
    ...home,
    environmentId: vm,
    workspaceRoot: "/root/app",
    threadMachine: true,
  };
  const settings = {
    sidebarProjectGroupingMode: "separate" as const,
    sidebarProjectGroupingOverrides: {},
  };

  const groups = buildProjectGroups({ projects: [onVm, other, home], settings });
  expect(groups.map((group) => group.members.map((member) => member.project))).toEqual([
    [other],
    [home],
  ]);
  expect(groups[1]?.memberProjectRefs).toEqual([
    { environmentId: laptop, projectId: home.id },
    { environmentId: vm, projectId: home.id },
  ]);
  expect(
    resolveNewThreadProject({
      project: onVm,
      projects: [onVm, home],
      settings,
      hasReadyProvider: () => true,
    }),
  ).toBe(home);

  const vmRef = { environmentId: vm, projectId: onVm.id };
  const homeRef = { environmentId: laptop, projectId: home.id };
  expect(newThreadHomeRef(vmRef, [onVm, home])).toEqual(homeRef);
  expect(newThreadHomeRef(vmRef, [onVm])).toBeNull();
  expect(newThreadHomeRef(homeRef, [onVm, home])).toBe(homeRef);

  // Without the project it came from, its thread still needs a place in the sidebar.
  expect(buildProjectGroups({ projects: [onVm], settings })).toHaveLength(1);
});
