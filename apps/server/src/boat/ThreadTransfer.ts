import { BOAT_LOCAL_WORK_MAX_PATHS, type BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { BoatCheckoutSubdirectory } from "@t3tools/contracts/boat/threadVm";
import type { BoatReadTransferResult } from "@t3tools/contracts/boat/threadSend";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { TransferVm } from "./BoatThreadVms.ts";
import { TRANSFER_IDLE_MS, TRANSFERS_FOLDER, TransferIdPattern } from "./transfer.ts";
import { isPassing, ThreadDeliveryError } from "./VmClient.ts";

type Ticket = NonNullable<BoatReadTransferResult>;
const recovery = new Map([
  [
    "unclaimed",
    "No window could send the checkout. Open the project and connect to both machines in one window with terminal access, then try again.",
  ],
  [
    "github-base",
    "Boat cannot read GitHub. Fetch the selected branch on the project machine, then try again.",
  ],
  [
    "other-repository",
    "The original checkout no longer matches this GitHub repository. Restore its remote and try again.",
  ],
  [
    "missing-checkout",
    "The project machine is connected but the original checkout is missing. Reopen it and try again.",
  ],
]);

export const failure = (transferProblem: string, bytes?: number, maxBytes?: number) => {
  const message = recovery.get(transferProblem);
  if (message) {
    return new ThreadDeliveryError({
      failure: {
        reason: "refused",
        message,
        // The client can name the machine and the repository.
        ...(transferProblem === "unclaimed" && { transferProblem }),
      },
    });
  }
  return new ThreadDeliveryError({
    failure: {
      reason: "refused",
      transferProblem,
      message:
        transferProblem === "snapshot-lost"
          ? "The original file snapshot is gone. Take this move back and start a new one."
          : bytes !== undefined && maxBytes !== undefined
            ? `The files need ${bytes} bytes. The cloud VM can take ${maxBytes} bytes.`
            : "The files did not arrive on the cloud VM.",
      ...(bytes !== undefined && { bytes }),
      ...(maxBytes !== undefined && { maxBytes }),
    },
  });
};

const isSubdirectory = Schema.is(BoatCheckoutSubdirectory);
const NAMED =
  "/^stayed=/p; /^branch=/p; /^ignored=/p; /^secret=/p; /^nested=/p; /^history=/p; /^case=/p; /^lfs=/p";

function check(id: string, hash?: string, retire = false, fullHistory = false) {
  if (!TransferIdPattern.test(id)) throw new Error("Invalid transfer id");
  return `set -eu
umask 077
dir="$HOME/.t3/userdata/${TRANSFERS_FOLDER}"
mkdir -p "$dir"
cd "$dir"
base=${id}
export GIT_DIR="$base.git" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
${retire ? 'rm -f "$base.json"' : ""}
if test -f "$base.bytes"; then echo "bytesReceived=$(cat "$base.bytes")"; fi
if test -f "$GIT_DIR/refs/t3b/report"; then
  echo complete
  git rev-parse --verify "refs/t3b/start^{commit}" 2>/dev/null || echo missing
  git rev-parse --verify "refs/t3b/head^{commit}" 2>/dev/null || echo missing
  git rev-parse --verify "refs/t3b/head^" 2>/dev/null || echo none
  { git cat-file blob refs/t3b/report | head -c 8192; printf '\\n'; } | sed -n '$d; /^kind=/p; /^prefix=/p; /^start=/p; /^head=/p; /^commits=/p; /^changes=/p; /^files=/p; /^fileBytes=/p; ${NAMED}'
  git cat-file blob refs/t3b/answer | head -c 1024 | sed -n '/^done$/p'
  exit
fi
if test -f "$GIT_DIR/refs/t3b/answer"; then
  { git cat-file blob refs/t3b/answer | head -c 8192; printf '\\n'; } | sed -n '$d; /^nothing$/p; /^refused=/p; /^bytes=/p; /^maxBytes=/p; ${NAMED}'
fi
${
  retire
    ? 'rm -rf "$GIT_DIR" "$base.bytes"; echo retired'
    : hash
      ? `set -- $(stat -f -c '%S %b %a' .)
limit=$(( ($3 - $2 / 10) * $1 / 3 ))
if test "$limit" -lt 0; then limit=0; fi
printf '{"hash":"${hash}","direction":"receive","maxBytes":%s${fullHistory ? ',"fullHistory":true' : ""}}' "$limit" > "$base.new"
mv "$base.new" "$base.json"
echo "limit=$limit"`
      : 'if test -f "$base.json"; then echo waiting; else echo closed; fi'
}`;
}

export function parse(stdout: string) {
  const lines = stdout.trim().split("\n");
  const field = (name: string) =>
    lines.find((line) => line.startsWith(name + "="))?.slice(name.length + 1);
  const number = (name: string) => {
    const n = Number(field(name));
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const paths = (keys: RegExp) =>
    Array.from(
      new Set(
        lines.flatMap((line) => {
          if (!keys.test(line)) return [];
          const name = line.slice(line.indexOf("=") + 1);
          return name &&
            name.length <= 256 &&
            !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name)
            ? [name]
            : [];
        }),
      ),
    ).slice(0, BOAT_LOCAL_WORK_MAX_PATHS);
  const ignoredPaths = paths(/^(ignored|secret|case)=/);
  const lfsPaths = paths(/^lfs=/);
  const submodulePaths = paths(/^nested=/);
  const folderRepositories = paths(/^history=/);
  const listed = ignoredPaths.length + lfsPaths.length + submodulePaths.length;
  const files = number("files");
  const bytes = number("fileBytes");
  const work: BoatLocalWork = {
    ...(field("kind") === "unborn" && { unborn: true }),
    ...(files !== undefined && bytes !== undefined && { folder: { files, bytes } }),
    ...(folderRepositories.length > 0 && { folderRepositories }),
    commits: number("commits") ?? 0,
    changedFiles: number("changes") ?? 0,
    checkout: null,
    githubBranch: null,
    untrackedPaths: [],
    untrackedFiles: 0,
    conflictedFiles: 0,
    hasUnfinishedMerge: false,
    leftBehind: {
      ignoredFiles: ignoredPaths.length,
      ignoredPaths,
      lfsPaths,
      submodulePaths,
      ...((number("stayed") ?? 0) > listed && { more: true }),
    },
  };
  const at = lines.indexOf("complete");
  const start = lines[at + 1];
  const head = lines[at + 2];
  const branch = field("branch") || null;
  const validBranch =
    !branch || (branch.length <= 1024 && !branch.startsWith("-") && !/[\x00-\x1f]/.test(branch));
  const subdirectory = field("prefix")?.replace(/\/$/, "") || null;
  const nothing = at === -1 && lines.includes("nothing");
  const valid =
    at !== -1 &&
    start &&
    head &&
    /^[a-f0-9]{40}$/.test(start) &&
    /^[a-f0-9]{40}$/.test(head) &&
    start === field("start") &&
    head === field("head") &&
    (start === head || lines[at + 3] === start) &&
    lines.includes("done") &&
    validBranch &&
    (subdirectory === null || isSubdirectory(subdirectory));
  return {
    work,
    branch,
    head: field("head"),
    bytes: number("bytesReceived") ?? 0,
    limit: number("limit"),
    closed: lines.includes("closed"),
    problem:
      field("refused") ??
      ((at !== -1 && !valid) || (nothing && !(branch && validBranch))
        ? "invalid-report"
        : undefined),
    needed: number("bytes"),
    maxBytes: number("maxBytes"),
    onGitHub: nothing && branch ? { branch, work } : null,
    arrived: valid
      ? { start, head, branch, work, subdirectory, plain: field("kind") === "folder" }
      : null,
  };
}

const push = Effect.fn("ThreadTransfer.push")(
  function* (repository: string, ticket: Ticket) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { PATH, SystemRoot } = yield* HostProcess.Environment;
    for (const ref of ["start", "head", "answer", "report"]) {
      const code = yield* spawner.exitCode(
        ChildProcess.make(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "pack.window=0",
            "-c",
            "pack.compression=1",
            "-c",
            "http.lowSpeedLimit=1",
            "-c",
            "http.lowSpeedTime=120",
            "-c",
            "http.followRedirects=false",
            "push",
            "--quiet",
            ticket.url,
            `refs/t3b/${ref}`,
          ],
          {
            cwd: repository,
            extendEnv: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            env: {
              ...(PATH && { PATH }),
              ...(SystemRoot && { SystemRoot }),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_TERMINAL_PROMPT: "0",
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.extraHeader",
              GIT_CONFIG_VALUE_0: `Authorization: Bearer ${ticket.token}`,
            },
          },
        ),
      );
      if (code !== 0) return false;
    }
    return true;
  },
  Effect.orElseSucceed(() => false),
);

export const receive = Effect.fn("ThreadTransfer.receive")(function* (input: {
  readonly vm: TransferVm;
  readonly fullHistory: boolean;
  readonly claimed?: Effect.Effect<boolean>;
  readonly ticket: Ticket;
  readonly hash: string;
  readonly previous?: string;
  readonly fixed?: boolean;
  readonly pinnedHead?: string | undefined;
  readonly lastActivity?: number;
  readonly bytes: number;
  readonly local?: { readonly repository: string; readonly bytes: number; readonly head: string };
  readonly progress: (
    ticket: Ticket,
    bytes: number,
    lastActivity: number,
  ) => Effect.Effect<void, ThreadDeliveryError>;
}) {
  const { vm, ticket, local, hash } = input;
  let previous = input.previous;
  let lastActivity = input.lastActivity;
  let bytes = input.bytes;
  let open: Ticket | undefined;
  let openedAt: number | undefined;
  let pushing = false;
  let waking = false;
  for (;;) {
    const tryId = previous ?? ticket.tryId;
    const result = yield* vm
      .run(check(tryId, open ? undefined : hash, previous !== undefined, input.fullHistory))
      .pipe(
        Effect.catchIf(
          ({ failure }) => isPassing(failure),
          () => Effect.undefined,
        ),
      );
    const now = yield* Clock.currentTimeMillis;
    lastActivity ??= now;
    if (!result || result.timedOut || result.exitCode !== 0 || !result.stdout.trim()) {
      if (now - lastActivity >= TRANSFER_IDLE_MS) return yield* failure("timeout");
      if (result !== null || waking) yield* Effect.sleep("5 seconds");
      waking = result === null;
      if (waking) open = undefined;
      continue;
    }
    waking = false;
    const status = parse(result.stdout);
    if (status.arrived) {
      const expected = local?.head ?? (previous && input.pinnedHead);
      if (expected && status.arrived.head !== expected) return yield* failure("invalid-report");
      return { ...status.arrived, onGitHub: false as const, tryId, bytes: status.bytes };
    }
    if (previous) {
      if (input.fixed) return yield* failure("snapshot-lost");
      previous = undefined;
      continue;
    }
    if (status.problem) return yield* failure(status.problem, status.needed, status.maxBytes);
    if (status.onGitHub) {
      if (!ticket.canUseGitHub) return yield* failure("invalid-report");
      return { ...status.onGitHub, onGitHub: true as const };
    }
    if (status.bytes !== bytes) lastActivity = now;
    if (now - lastActivity >= TRANSFER_IDLE_MS) return yield* failure("timeout");
    if (status.closed) {
      open = undefined;
      continue;
    }
    if (input.claimed && openedAt !== undefined && status.bytes === 0 && now - openedAt >= 15_000) {
      if (!(yield* input.claimed)) return yield* failure("unclaimed");
    }
    if (!open) {
      openedAt = now;
      if (status.limit === undefined) return yield* failure("invalid-limit");
      open = { ...ticket, ready: true, maxBytes: status.limit };
      if (local && local.bytes > status.limit)
        return yield* failure("too-large", local.bytes, status.limit);
      yield* input.progress(open, status.bytes, lastActivity);
      if (local && !pushing) {
        pushing = true;
        const sender = open;
        yield* push(local.repository, sender).pipe(
          Effect.repeat({
            while: (sent) => !sent,
            schedule: Schedule.spaced("5 seconds").pipe(Schedule.upTo({ duration: "30 minutes" })),
          }),
          Effect.forkScoped,
        );
      }
    } else if (bytes !== status.bytes) yield* input.progress(open, status.bytes, lastActivity);
    bytes = status.bytes;
    yield* Effect.sleep("1 second");
  }
}, Effect.scoped);
