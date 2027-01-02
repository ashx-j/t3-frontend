import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadCopyError } from "@t3tools/contracts/boat/threadCopy";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadCopyInput,
  type BoatDeleteThreadInput,
  type BoatDeleteThreadResult,
  type BoatReadVmOwnerInput,
} from "@t3tools/contracts/boat/threadDelete";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";

/** Deletes cloud threads, and with the one that a VM was made for all that this server has of the VM. */
export class BoatThreadDeletes extends Context.Service<
  BoatThreadDeletes,
  {
    /** The thread that the VM was made for. */
    readonly ownerOf: (input: BoatReadVmOwnerInput) => Effect.Effect<ThreadId>;
    /** Deletes the VM too. It stays when T3 Code may not, or is not sure that it is this thread's. */
    readonly remove: (
      input: BoatDeleteThreadInput,
    ) => Effect.Effect<BoatDeleteThreadResult, BoatDeleteThreadError>;
    /** Leaves the VM alone. See the input for what else goes. */
    readonly forget: (input: BoatDeleteThreadCopyInput) => Effect.Effect<void, BoatThreadCopyError>;
  }
>()("t3/boat/BoatThreadDeletes") {}

const isOnBoat = (url: string) =>
  URL.canParse(url) && new URL(url).hostname.endsWith(".on.boat.dev");

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const sends = yield* BoatThreadSends.BoatThreadSends;
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const links = yield* PeerLinks.PeerLinks;
  const scope = yield* Scope.Scope;

  /**
   * The VM can start others, and after a delete there its copy is of another thread. The send still names
   * the deleted one, so the copy comes first.
   */
  const ownerOf = Effect.fn("BoatThreadDeletes.ownerOf")(function* ({
    environmentId,
    oldestThreadId,
  }: BoatReadVmOwnerInput) {
    return (
      (yield* copies.threadOf(environmentId)) ??
      (yield* sends.threadOf(environmentId)) ??
      oldestThreadId
    );
  });

  const checkOwner = Effect.fnUntraced(function* ({
    environmentId,
    threadId,
  }: BoatDeleteThreadInput) {
    if ((yield* ownerOf({ environmentId, oldestThreadId: threadId })) !== threadId) {
      return yield* new BoatDeleteThreadError({ failure: { reason: "other-thread" } });
    }
  });

  /** A VM can claim the id of any machine that this server is linked to. */
  const isLinkToVm = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const link = Option.flatten(yield* Effect.option(links.get(environmentId)));
    if (Option.isNone(link)) return false;
    // This server can know nothing of the VM any more.
    return link.value.urls.some(isOnBoat) || (yield* copies.answersFor(environmentId));
  });

  /** Goes on without its caller, because half a delete would leave a thread that starts its VM again. */
  const dropAll = Effect.fn("BoatThreadDeletes.dropAll")(
    function* (
      input: BoatDeleteThreadInput,
      removeVm: Effect.Effect<BoatDeleteThreadResult, BoatDeleteThreadError>,
    ) {
      const { environmentId } = input;
      const isLinked = yield* isLinkToVm(environmentId);
      const origin = yield* copies.deletionOrigin(environmentId);
      let result: BoatDeleteThreadResult = { vm: "kept", keptBecause: null };
      yield* sends.end(
        input,
        Effect.gen(function* () {
          yield* checkOwner(input);
          result = yield* removeVm;
        }),
      );
      yield* copies.forget(input, { isVmDeleted: result.vm !== "kept", ...(origin && { origin }) });
      if (isLinked) {
        // It also asks the VM to end the session, which can take a while and mostly fails.
        yield* links.unlink(environmentId).pipe(Effect.ignore({ log: true }), Effect.forkIn(scope));
      }
      return result;
    },
    Effect.uninterruptible,
    Effect.forkIn(scope),
    Effect.flatMap(Fiber.join),
  );

  return BoatThreadDeletes.of({
    ownerOf,
    remove: Effect.fn("BoatThreadDeletes.remove")(function* (input) {
      const notSaved = (cause: unknown) =>
        Effect.fail(new BoatDeleteThreadError({ failure: { reason: "not-saved" }, cause }));
      return yield* dropAll(input, vms.remove(input.environmentId, input)).pipe(
        Effect.catchTags({ BoatThreadSendError: notSaved, BoatThreadCopyError: notSaved }),
      );
    }),
    forget: Effect.fn("BoatThreadDeletes.forget")(function* ({ forgetsVm = false, ...input }) {
      const { environmentId } = input;
      if (!forgetsVm) {
        // The VM has deleted the thread, so the message must not stand for it any more.
        yield* sends
          .end(input, Effect.void)
          .pipe(Effect.mapError((cause) => new BoatThreadCopyError({ environmentId, cause })));
        return yield* copies.remove(input);
      }
      const forgetVm = Effect.as(vms.forget(environmentId), {
        vm: "kept" as const,
        keptBecause: null,
      });
      yield* dropAll(input, forgetVm).pipe(
        Effect.catchTags({
          // Of another thread, so there is nothing to forget.
          BoatDeleteThreadError: () => Effect.void,
          BoatThreadSendError: (cause) =>
            Effect.fail(new BoatThreadCopyError({ environmentId, cause })),
        }),
      );
    }),
  });
});

export const layer = Layer.effect(BoatThreadDeletes, make);
