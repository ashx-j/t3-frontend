import { EnvironmentId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProjectScript } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

/** The variable of Boat's fork request that carries a `ThreadVmRequest`. */
export const THREAD_VM_REQUEST_VARIABLE = "T3_BOAT_VM";

const nameFor = Effect.fnUntraced(function* (prefix: string, id: string) {
  const digest = yield* Digest.Digest;
  const sum = yield* digest.digest(Digest.sha256, new TextEncoder().encode(id)).pipe(Effect.orDie);
  return `${prefix}${Hex.encode(sum).slice(0, 32).toUpperCase()}`;
});

/**
 * A variable that a VM starts with, whose name stands for its project. Boat lists the names, and
 * nothing on the VM can change that list, unlike the VM's labels and its own record.
 */
export const threadVmProjectVariable = (projectId: ProjectId) =>
  nameFor("T3_BOAT_PROJECT_", projectId);

/** The same for the VM's environment id, which says whose VM it is when T3 Code deletes one. */
export const threadVmIdVariable = (environmentId: EnvironmentId) =>
  nameFor("T3_BOAT_THREAD_ID_", environmentId);

/**
 * Set to `1` in the T3 service's own environment on the template, next to
 * `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud`. Every shell on a VM sees `T3_BOAT_VM`, so without this a
 * T3 server that someone starts by hand there would take the VM's identity as well.
 */
export const THREAD_VM_MARKER_VARIABLE = "T3_BOAT_THREAD_VM";

const GITHUB_REPOSITORY_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_-]*\/(?!\.{1,2}(?:\.git)?$)(?!\.git$)[A-Za-z0-9._-]+$/;

const GitHubRepositoryUrl = Schema.String.check(
  Schema.isMaxLength(300),
  Schema.isPattern(GITHUB_REPOSITORY_URL, {
    expected: "https://github.com/<owner>/<repository> without credentials",
  }),
);

const isPathInsideCheckout = (path: string) =>
  !path.includes("\\") &&
  !path.includes("\0") &&
  path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");

const CheckoutSubdirectory = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.makeFilter(isPathInsideCheckout, {
    expected: "a relative path inside the checkout, with / between its folders",
  }),
);

/**
 * What a VM has to know to become the machine of one cloud thread. The machine that forks the VM
 * writes it and the VM reads it. Fields that a VM does not know are ignored. Raise `version` only
 * for a change that an older VM must refuse.
 */
export const ThreadVmRequest = Schema.Struct({
  version: Schema.Literal(1),
  /** The id this VM's server answers under. Also in Boat's idempotency key, so a repeated request finds the same VM. */
  environmentId: EnvironmentId,
  project: Schema.Struct({
    id: ProjectId,
    title: TrimmedNonEmptyString,
    repositoryUrl: GitHubRepositoryUrl,
    /** The project's folder in the checkout, or null for its root. The root also stands in for a folder that the default branch lacks. */
    subdirectory: Schema.NullOr(CheckoutSubdirectory),
    /** As `resolveProjectScripts` gives them on the user's machine. */
    scripts: Schema.Array(ProjectScript),
  }),
  /** The user's Git name and address for this project, for commits on a VM that has none. */
  author: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(TrimmedNonEmptyString),
      email: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});
export type ThreadVmRequest = typeof ThreadVmRequest.Type;

// Boat writes the variable into a shell file, and base64url needs no quoting there.
const ThreadVmRequestValue = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(ThreadVmRequest)),
);

export class ThreadVmRequestInvalidError extends Schema.TaggedError<ThreadVmRequestInvalidError>()(
  "ThreadVmRequestInvalidError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return `The cloud thread request in ${THREAD_VM_REQUEST_VARIABLE} is not one this version of T3 Code understands.`;
  }
}

const encodeValue = Schema.encodeEffect(ThreadVmRequestValue);
const decodeValue = Schema.decodeEffect(ThreadVmRequestValue);

/** Gives the value for `T3_BOAT_VM`. */
export const encodeThreadVmRequest = Effect.fn("ThreadVmRequest.encode")(function* (
  request: ThreadVmRequest,
) {
  return yield* encodeValue(request).pipe(
    Effect.mapError((cause) => new ThreadVmRequestInvalidError({ cause })),
  );
});

export const decodeThreadVmRequest = Effect.fn("ThreadVmRequest.decode")(function* (value: string) {
  return yield* decodeValue(value.trim()).pipe(
    Effect.mapError((cause) => new ThreadVmRequestInvalidError({ cause })),
  );
});
