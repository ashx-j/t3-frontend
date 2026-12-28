import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

import {
  decodeThreadVmRequest,
  encodeThreadVmRequest,
  type ThreadVmRequest,
} from "./ThreadVmRequest.ts";

const request: ThreadVmRequest = {
  version: 1,
  environmentId: EnvironmentId.make("environment-1"),
  project: {
    id: ProjectId.make("project-1"),
    title: "Größe 'n' \"more\"",
    repositoryUrl: "https://github.com/octocat/hello.world",
    subdirectory: "apps/web",
    scripts: [
      {
        id: "setup",
        name: "Setup",
        command: "echo $HOME",
        icon: "play",
        runOnWorktreeCreate: true,
      },
    ],
  },
};

const encodeRaw = (value: unknown) => Base64Url.encode(JSON.stringify(value));

it.effect("a request survives a shell file, and a newer sender's extra fields are ignored", () =>
  Effect.gen(function* () {
    const value = yield* encodeThreadVmRequest(request);
    assert.match(value, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(yield* decodeThreadVmRequest(`${value}\n`), request);
    const newer = { ...request, later: true, project: { ...request.project, later: [1] } };
    assert.deepEqual(yield* decodeThreadVmRequest(encodeRaw(newer)), request);
  }),
);

it.effect.each([
  ["another version", { version: 2 }, {}],
  ["credentials in the URL", {}, { repositoryUrl: "https://user:token@github.com/octocat/hello" }],
  ["another protocol", {}, { repositoryUrl: "ssh://git@github.com/octocat/hello" }],
  ["another host", {}, { repositoryUrl: "https://github.com.example.com/octocat/hello" }],
  [
    "a repository name that leaves its folder",
    {},
    { repositoryUrl: "https://github.com/octocat/.." },
  ],
  ["a subdirectory above the checkout", {}, { subdirectory: "apps/../../other" }],
  ["an absolute subdirectory", {}, { subdirectory: "/etc" }],
] as const)("refuses %s", ([, fields, project]) =>
  Effect.gen(function* () {
    const error = yield* decodeThreadVmRequest(
      encodeRaw({ ...request, ...fields, project: { ...request.project, ...project } }),
    ).pipe(Effect.flip);
    assert.equal(error._tag, "ThreadVmRequestInvalidError");
  }),
);
