import type {
  BoatReadThreadLossesInput,
  BoatThreadLosses,
} from "@t3tools/contracts/boat/threadDelete";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import { ThreadVm } from "./ThreadVm.ts";
import { describeWork } from "./ThreadCopyRecord.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";

const WORK_LIMIT = "15 seconds";
const UNKNOWN: BoatThreadLosses = { threadId: null, otherThreads: 0, work: null };

/** What a running cloud VM has that would go with it, for a user who deletes its thread. */
export class ThreadVmLosses extends Context.Service<
  ThreadVmLosses,
  { readonly read: (input: BoatReadThreadLossesInput) => Effect.Effect<BoatThreadLosses> }
>()("t3/boat/ThreadVmLosses") {}

const make = Effect.gen(function* () {
  if ((yield* ThreadVm) === undefined) {
    return ThreadVmLosses.of({ read: Function.constant(Effect.succeed(UNKNOWN)) });
  }
  const { findCheckout, listThreads } = yield* makeThreadVmThreads;
  const pack = yield* ThreadWorkPack.make;

  const read = Effect.fn("ThreadVmLosses.read")(
    function* ({ threadId }: BoatReadThreadLossesInput) {
      const threads = yield* listThreads;
      const [first] = threads;
      if (first === undefined) return UNKNOWN;
      const thread = threads.find(({ id }) => id === threadId) ?? first;
      const { work } = yield* findCheckout(thread).pipe(
        Effect.flatMap((cwd) =>
          cwd === undefined
            ? Effect.succeed(ThreadWorkPack.unreadableWork("no-checkout"))
            : pack({ cwd, threadId: thread.id, folder: null, previous: null }),
        ),
        Effect.timeout(WORK_LIMIT),
        Effect.catch((cause) =>
          Effect.logWarning("Could not look at the work of the cloud thread", { cause }).pipe(
            Effect.as(ThreadWorkPack.unreadableWork("failed")),
          ),
        ),
      );
      return {
        threadId: first.id,
        otherThreads: threads.filter(({ id }) => id !== threadId).length,
        work: describeWork({ summary: work, wanted: null, held: null }),
      };
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not read the threads of the cloud VM", { cause }).pipe(
        Effect.as(UNKNOWN),
      ),
    ),
  );
  return ThreadVmLosses.of({ read });
});

export const layer = Layer.effect(ThreadVmLosses, make).pipe(Layer.provide(ProcessRunner.layer));
