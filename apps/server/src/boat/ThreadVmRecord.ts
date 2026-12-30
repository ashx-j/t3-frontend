import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BoatCheckoutSubdirectory,
  BoatGitHubRepositoryUrl,
} from "@t3tools/contracts/boat/threadVm";
import * as Schema from "effect/Schema";

export const GitHubCheckout = Schema.Struct({
  repositoryUrl: BoatGitHubRepositoryUrl,
  subdirectory: Schema.NullOr(BoatCheckoutSubdirectory),
});
export type GitHubCheckout = typeof GitHubCheckout.Type;

/** In the server's state folder, so `~/.t3/userdata/boat-thread-vm.json` on a VM. */
export const THREAD_VM_RECORD_FILE = "boat-thread-vm.json";

/** How far a thread VM got with preparing its project. The machine that forked the VM reads it. */
export const ThreadVmRecord = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  /**
   * `hosting`, then `cloning`, then `ready` or `failed`. `ready` is final. After `failed` or a
   * restart in between, the next start of the server begins again.
   */
  phase: Schema.Literals(["hosting", "cloning", "ready", "failed"]),
  /** One sentence for the user while the phase is `failed`, without paths or command output. */
  reason: Schema.NullOr(Schema.String),
  githubAccess: Schema.optionalKey(Schema.Literal(true)),
  projectId: ProjectId,
  checkout: Schema.optionalKey(GitHubCheckout),
  source: Schema.optionalKey(Schema.Literals(["github", "empty", "files"])),
  /** The project's folder once the phase is `ready`. */
  workspacePath: Schema.NullOr(Schema.String),
  /** Whether Boat has hosted T3's port since the server started. Independent of the phase. */
  hosted: Schema.Boolean,
  updatedAt: Schema.String,
});
export type ThreadVmRecord = typeof ThreadVmRecord.Type;

const ThreadVmRecordJson = Schema.fromJsonString(ThreadVmRecord);
export const decodeThreadVmRecord = Schema.decodeUnknownEffect(ThreadVmRecordJson);
export const encodeThreadVmRecord = Schema.encodeEffect(ThreadVmRecordJson);
