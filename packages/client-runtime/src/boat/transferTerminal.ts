import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import {
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalCloseInput,
  TerminalCwdNotFoundError,
  type TerminalOpenInput,
  TerminalSessionLookupError,
  type TerminalSessionSnapshot,
  type TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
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

interface SendTerminal<R> extends Terminal<R> {
  /** Waits until the machine has a connection, or until it has none. */
  readonly awaitConnection: (connected: boolean) => Effect.Effect<unknown, never, R>;
  /** Whether the VM still waits for the files of this try. */
  readonly isWanted: Effect.Effect<boolean>;
}

const isFolderMissing = Schema.is(TerminalCwdNotFoundError);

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

const isMissingSession = Schema.is(TerminalSessionLookupError);
const isAway = Schema.is(
  Schema.Union([TerminalSessionLookupError, EnvironmentRpcUnavailableError]),
);

const isLost = (cause: Cause.Cause<unknown>) =>
  isLostTransportCause(cause) ||
  cause.reasons.some((reason) => reason._tag === "Fail" && isAway(reason.error));

const hasStarted = (history: string) => terminalText(history).includes("T3B:started!");

const runTerminal = Effect.fn("Boat.runTransferTerminal")(function* <R>(
  terminal: Terminal<R>,
  input: MachineTransfer,
  resumes = false,
) {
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
  // T3 Code there can have restarted, which ends the script but keeps what it wrote.
  const before = resumes
    ? yield* events.pipe(
        Stream.runHead,
        Effect.catchIf(isMissingSession, () => Effect.as(close, Option.none())),
      )
    : Option.none();
  const isRunning = Option.exists(
    before,
    (event) => event.type === "snapshot" && hasStarted(event.snapshot.history),
  );
  if (!input.follow && !isRunning) {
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
    const opened = yield* terminal
      .open({ ...session, cwd, cols: 200, rows: 50, env })
      .pipe(Effect.catchIf(isFolderMissing, () => Effect.succeed(null)));
    if (opened === null) return { status: "missing-checkout" } as const;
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
    if (!hasStarted(opened.history))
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
        if (!started && hasStarted(history)) {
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
}, Effect.scoped);

const unavailable = Effect.orElseSucceed(() => ({ status: "unavailable" }) as const);

/** How long a transfer waits for its machine to come back. */
const RECONNECT_LIMIT = "3 minutes";
const MAX_RECONNECTS = 20;

/** Runs a script and returns how it ended. */
export const runTransferTerminal = <R>(terminal: Terminal<R>, input: MachineTransfer) =>
  runTerminal(terminal, input).pipe(unavailable);

/** The same for a push to a VM, which goes on after the machine lost its connection or restarted. */
export const runSendTerminal = Effect.fn("Boat.runSendTerminal")(function* <R>(
  terminal: SendTerminal<R>,
  input: MachineTransfer,
  recovers: boolean,
) {
  for (let reconnects = 0; reconnects < MAX_RECONNECTS; reconnects++) {
    const connected = yield* terminal
      .awaitConnection(true)
      .pipe(Effect.timeoutOption(RECONNECT_LIMIT));
    if (Option.isNone(connected)) return { status: "disconnected" } as const;
    if (reconnects > 0 && !(yield* terminal.isWanted)) break;
    const result = yield* runTerminal(terminal, input, recovers || reconnects > 0).pipe(
      Effect.catchCauseIf(isLost, () => Effect.succeed("lost" as const)),
      Effect.raceFirst(Effect.as(terminal.awaitConnection(false), "lost" as const)),
      unavailable,
    );
    if (result !== "lost") return result;
    yield* Effect.sleep("1 second");
  }
  return { status: "disconnected" } as const;
});
