import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type {
  TerminalAttachInput,
  TerminalAttachStreamEvent,
  TerminalCloseInput,
  TerminalOpenInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  terminalResult,
  transferEnvironment,
  type TransferAction,
} from "@t3tools/shared/boat/transfer";
export { transferEnvironment, type TransferAction } from "@t3tools/shared/boat/transfer";

export type MachineTransfer = {
  readonly threadId: string;
  readonly tryId: string;
} & (
  | { readonly follow: true; readonly action: Pick<TransferAction, "mode"> }
  | {
      readonly follow?: false;
      readonly cwd: string;
      readonly os: ExecutionEnvironmentPlatformOs;
      readonly serverVersion: string;
      readonly action: TransferAction;
    }
);

interface Terminal<R> {
  readonly onStarted?: Effect.Effect<void>;
  readonly open: (input: TerminalOpenInput) => Effect.Effect<TerminalSessionSnapshot, Error, R>;
  readonly attach: (
    input: TerminalAttachInput,
  ) => Stream.Stream<TerminalAttachStreamEvent, Error, R>;
  readonly write: (input: TerminalWriteInput) => Effect.Effect<unknown, Error, R>;
  readonly close: (input: TerminalCloseInput) => Effect.Effect<unknown, Error, R>;
}

// ConPTY redraws lines with cursor sequences, sometimes inside the marker.
const terminalText = (history: string) =>
  history.replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replaceAll(/[\r\n]/g, "");

/** Why no terminal can run a script there, as far as that is known before one opens. */
export function terminalProblem(
  machine: Pick<Extract<MachineTransfer, { cwd: string }>, "cwd" | "os" | "serverVersion">,
) {
  if (machine.os === "windows" && machine.cwd.length > 240) return "path-too-long" as const;
  return /^0\.1\.(?:[0-9]|10)(?:\D|$)/.test(machine.serverVersion)
    ? ("terminal-unavailable" as const)
    : null;
}

export const runTransferTerminal = Effect.fn("Boat.runTransferTerminal")(
  function* <R>(terminal: Terminal<R>, input: MachineTransfer) {
    const session = {
      threadId: `cloud-transfer-${input.threadId}-${input.tryId}`,
      terminalId: input.action.mode,
    };
    const close = Effect.suspend(() => terminal.close({ ...session, deleteHistory: true })).pipe(
      Effect.ignore,
    );
    const isResult = input.action.mode === "branch" || input.action.mode === "folder";
    const events = Stream.suspend(() => terminal.attach(session));
    // A send can be picked up again after a disconnect. A result is for this try only.
    if (isResult && input.follow) yield* Effect.addFinalizer(() => close);
    if (!input.follow) {
      const { action, cwd, os } = input;
      const windows = os === "windows";
      const problem = terminalProblem(input);
      if (problem === "path-too-long") return { status: problem } as const;
      if (problem) return { status: "unavailable" } as const;
      if (action.mode === "folder" && (!action.name || /[\\/:\x00-\x1f]|[. ]$/.test(action.name))) {
        return { status: "refused", reason: "invalid-name" } as const;
      }

      const env = transferEnvironment(action, windows);
      if (!env) return { status: "unavailable" } as const;
      if (isResult) yield* Effect.addFinalizer(() => close);
      const opened = yield* terminal.open({ ...session, cwd, cols: 200, rows: 50, env });
      // macOS drops input sent before the shell's first output.
      const ready =
        opened.history !== "" ||
        Option.isSome(
          yield* events.pipe(
            Stream.filter(
              (event) =>
                (event.type === "output" && event.data !== "") ||
                (event.type === "snapshot" && event.snapshot.history !== ""),
            ),
            Stream.runHead,
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => Option.none()),
          ),
        );
      if (!ready) {
        if (!isResult) yield* close;
        return { status: "unavailable" } as const;
      }
      if (!terminalText(opened.history).includes("T3B:started!"))
        yield* terminal
          .write({ ...session, data: "git --version\rgit t3b\rexit\r" })
          .pipe(Effect.onError(() => (isResult ? Effect.void : close)));
    }
    let history = "";
    let started = false;
    let timedOut = false;
    yield* (isResult ? events.pipe(Stream.timeout("15 minutes")) : events).pipe(
      Stream.interruptWhen(
        Effect.gen(function* () {
          yield* Effect.sleep("60 seconds");
          if (started) return yield* Effect.never;
          timedOut = true;
        }),
      ),
      Stream.runForEachWhile((event) =>
        Effect.gen(function* () {
          if (event.type === "output") history = (history + event.data).slice(-8192);
          if (event.type === "snapshot") history = event.snapshot.history;
          if (!started && terminalText(history).includes("T3B:started!")) {
            started = true;
            if (terminal.onStarted) yield* terminal.onStarted;
          }
          // On Windows a download can swallow the `exit` that waits as input.
          if (/T3B:end:\d+!/.test(terminalText(history))) return false;
          if (event.type === "snapshot") {
            return event.snapshot.status === "running" || event.snapshot.status === "starting";
          }
          return event.type !== "closed" && event.type !== "exited" && event.type !== "error";
        }),
      ),
    );
    if (!isResult) yield* close;
    if (timedOut) return { status: "unavailable" } as const;
    return terminalResult(terminalText(history), input.action.mode);
  },
  Effect.scoped,
  Effect.orElseSucceed(() => ({ status: "unavailable" }) as const),
);
