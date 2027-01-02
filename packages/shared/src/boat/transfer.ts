import {
  BoatThreadBranchError,
  type BoatTakeThreadWorkResult,
} from "@t3tools/contracts/boat/threadBranch";
import {
  commonScript,
  sendRestScript,
  sendScript,
  takeFolderScript,
  takeScript,
} from "./transferScripts.ts";

interface TransferRemote {
  readonly url: string;
  readonly token: string;
}

export type TransferAction =
  | { readonly mode: "count"; readonly folder?: string | null }
  | (TransferRemote & {
      readonly mode: "send";
      readonly folder?: string | null;
      readonly base: string | null;
      readonly remoteName?: string;
      readonly includeUncommitted: boolean;
      readonly canUseGitHub?: boolean;
      readonly githubBranchOnly?: boolean;
      readonly repositoryUrl?: string;
    })
  | (TransferRemote & {
      readonly mode: "branch" | "folder";
      readonly inHome?: boolean;
      readonly baseCommit?: string;
      readonly unbornFolder?: string;
      readonly name: string;
      /** The VM's own number, which the script holds it to. */
      readonly bytes: number;
    });

export function transferEnvironment(action: TransferAction, windows: boolean) {
  const isSend = action.mode === "send" || action.mode === "count";
  const env: Record<string, string> = {
    T3CODE_TERMINAL_SHELL: windows ? "cmd.exe" : "/bin/sh",
    HISTFILE: "",
    ENV: "",
    T3B_TMP: "",
    T3B_PLAIN: "folder" in action ? "1" : "0",
    T3B_FOLDER: "folder" in action ? (action.folder ?? "") : "",
    T3B_COMMON: commonScript,
    T3B_ACTION: isSend ? sendScript : takeScript,
    T3B_REST: isSend ? sendRestScript : action.mode === "folder" ? takeFolderScript : "",
    T3B_HOME: "inHome" in action && action.inHome ? "1" : "0",
    T3B_MODE: action.mode,
    T3B_FILES: action.mode === "send" && !action.includeUncommitted ? "0" : "1",
    T3B_BRANCH_ONLY: action.mode === "send" && action.githubBranchOnly ? "1" : "0",
    T3B_REPOSITORY:
      action.mode === "send"
        ? (action.repositoryUrl ?? "")
            .toLowerCase()
            .replace(/\.git$/, "")
            .replace("https://github.com/", "")
        : "",
    T3B_GITHUB: action.mode === "send" && action.canUseGitHub ? "1" : "0",
    T3B_REMOTE: action.mode === "send" ? (action.remoteName ?? "origin") : "origin",
    T3B_BASE:
      action.mode === "send"
        ? (action.base ?? "")
        : "baseCommit" in action
          ? (action.baseCommit ?? "")
          : "",
    T3B_UNBORN: "unbornFolder" in action ? (action.unbornFolder ?? "") : "",
    T3B_NAME: "name" in action ? action.name : "",
    T3B_BYTES: "bytes" in action ? String(action.bytes) : "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "alias.t3b",
    GIT_CONFIG_VALUE_0: '!eval "$T3B_COMMON$T3B_ACTION$T3B_REST"',
  };
  if (action.mode !== "count") {
    const url = URL.parse(action.url);
    if (
      !url ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
      !/^[\w-]+$/.test(action.token)
    )
      return null;
    env.T3B_URL = url.href;
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_1 = `http.${url.origin}/.extraHeader`;
    env.GIT_CONFIG_VALUE_1 = `Authorization: Bearer ${action.token}`;
  }
  return Object.values(env).every((value) => value.length <= 8192 && !value.includes("\0"))
    ? env
    : null;
}

function decodeHex(hex: string) {
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  return new TextDecoder().decode(bytes);
}

export function terminalResult(text: string, mode: TransferAction["mode"]) {
  const version = /git version (\d+)\.(\d+)/.exec(text);
  if (!version && !text.includes("T3B:started!")) return { status: "git-missing" } as const;
  if (version && (Number(version[1]) < 2 || (version[1] === "2" && Number(version[2]) < 31))) {
    return { status: "git-too-old" } as const;
  }
  if (!text.includes("T3B:started!")) return { status: "unavailable" } as const;
  if (text.includes("T3B:network!")) return { status: "network" } as const;
  const refusal = /T3B:refused:([a-z-]+)!/.exec(text);
  if (refusal?.[1]) return { status: "refused", reason: refusal[1] } as const;
  if (!text.includes("T3B:end:0!")) return { status: "failed" } as const;
  // Only the starter can confirm a send, by reading refs/t3b/answer on the VM.
  if (mode === "send") return { status: "await-answer" } as const;
  if (mode === "count") {
    const count = /T3B:count:(\d+):(\d+)!/.exec(text);
    if (count)
      return { status: "count", files: Number(count[1]), bytes: Number(count[2]) } as const;
  }
  if (mode === "folder") {
    const [, count, paths, folder] =
      /T3B:folder:(\d+):((?:[0-9a-f]{2})*):((?:[0-9a-f]{2})+)!/.exec(text) ?? [];
    if (folder && count && paths !== undefined) {
      return {
        status: "folder",
        folder: decodeHex(folder),
        ...(Number(count) > 0 && {
          skipped: { count: Number(count), paths: decodeHex(paths).split("\n").filter(Boolean) },
        }),
      } as const;
    }
  }
  if (mode === "branch") {
    const [, hex, created] = /T3B:branch:((?:[0-9a-f]{2})+):([01])!/.exec(text) ?? [];
    if (hex) return { status: "branch", branch: decodeHex(hex), created: created === "1" } as const;
  }
  return { status: "failed" } as const;
}

/** By the script's refusal, or by how the terminal ended. */
const REASONS: Readonly<
  Record<string, Exclude<BoatThreadBranchError["failure"]["reason"], "git-failed">>
> = {
  "other-repository": "other-repository",
  "checkout-behind": "checkout-behind",
  "branch-exists": "branch-exists",
  "folder-exists": "folder-exists",
  "folder-write": "folder-write",
  "invalid-name": "not-accepted",
  "partial-clone": "partial-clone",
  "no-space": "no-space",
  "invalid-result": "not-accepted",
  // The VM had the route a moment ago, so the try ended there or the VM stopped.
  "route-missing": "network",
  network: "network",
  "git-missing": "git-outdated",
  "git-too-old": "git-outdated",
  unavailable: "terminal-unavailable",
  "missing-checkout": "terminal-unavailable",
  "path-too-long": "path-too-long",
};

export function transferResult(
  answer:
    | ReturnType<typeof terminalResult>
    | { readonly status: "path-too-long" | "missing-checkout" },
): BoatTakeThreadWorkResult | BoatThreadBranchError {
  if (answer.status === "folder")
    return {
      folder: answer.folder,
      created: true,
      ...(answer.skipped && { skipped: answer.skipped }),
    };
  if (answer.status === "branch") return { branch: answer.branch, created: answer.created };
  return new BoatThreadBranchError({
    failure: {
      reason: REASONS[answer.status === "refused" ? answer.reason : answer.status] ?? "unknown",
    },
  });
}
