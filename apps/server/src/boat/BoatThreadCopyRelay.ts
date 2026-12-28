import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import {
  PeerLinkThreadReadError,
  type PeerLinkSubscribeThreadInput,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
} from "@t3tools/contracts/peerLink";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { linkedSnapshotHash } from "../peer/linkedSnapshotHash.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import { conversationLines } from "./ThreadCopyConversation.ts";
import { decodePageLine, decodeSnapshotLine, pageLineStart } from "./ThreadCopyFormat.ts";

const failed = (reason: PeerLinkThreadReadError["reason"], message: string, cause?: unknown) =>
  new PeerLinkThreadReadError({ reason, label: null, message, ...(cause ? { cause } : {}) });
const onlyOnVm = (message: string) =>
  new PeerLinkThreadReadError({ reason: "rejected", label: null, message, onlyOnVm: true });

/** A client asks again by itself after `unreachable` only. */
function fromMissing(error: BoatThreadCopies.ThreadCopyMissingError) {
  switch (error.reason) {
    case "deleted":
      return failed("thread_not_found", "This cloud thread was deleted.");
    case "vm-gone":
      return failed(
        "thread_not_found",
        "The cloud VM is gone, and this server has no readable copy of its thread.",
      );
    case "vm-awake":
      return failed("unreachable", "The cloud VM is on. It saves a copy when it stops.");
    case "vm-broken":
      return onlyOnVm(
        "The cloud VM did not start, and this server has no readable copy of its thread.",
      );
    case "several-vms":
      return onlyOnVm("Several cloud VMs claim to have this thread, so no copy of it was saved.");
    case "unavailable":
      return failed(
        "unreachable",
        "Boat did not give the copy of this thread. Asking again within a few minutes.",
      );
    case "key-not-allowed":
      return failed(
        "rejected",
        "The Boat API key lacks the action snapshot.read, which reads threads of sleeping VMs.",
      );
    case "other-thread":
      return onlyOnVm("Only the cloud VM has this thread. Wake it to read the thread.");
    case "vm-failed":
      return onlyOnVm("The cloud VM could not save a copy. Wake it to read the thread.");
    case "not-readable":
      return onlyOnVm(
        "Boat cannot give single files of this VM's disk. Wake it to read the thread.",
      );
    case "damaged":
      return failed(
        "incompatible",
        "This version of T3 Code cannot read what the cloud VM saved. Update it, or wake the VM.",
      );
    case "record-unreadable":
      return failed(
        "incompatible",
        "A newer version of T3 Code saved the copy of this thread. Update this one to read it.",
      );
    case "no-copy":
    case "no-thread":
      return onlyOnVm("The cloud VM's disk has no copy of the thread. Wake the VM to read it.");
  }
}

/** How often a reader's link is tried while the VM is on and only the copy answers. */
const LINK_RETRY = "10 seconds";

/** The link gave no answer that counts, so a copy may stand in for it. */
const isWithoutLink = ({ reason }: PeerLinkThreadReadError) =>
  reason === "unknown_link" ||
  reason === "disabled" ||
  reason === "unreachable" ||
  reason === "expired";

/**
 * Answers the reads of a linked environment's thread from this server's copies when no link reaches
 * the environment and it is a cloud VM. The VM itself knows more, so a link always goes first.
 */
export const layer = Layer.effect(
  PeerThreadRelay.PeerThreadRelay,
  Effect.gen(function* () {
    const links = yield* PeerThreadRelay.PeerThreadRelay;
    const copies = yield* BoatThreadCopies.BoatThreadCopies;
    const context = yield* Effect.context<FileSystem.FileSystem>();

    const lines = ({ conversationPath }: BoatThreadCopies.HeldThreadCopy) =>
      conversationLines(conversationPath).pipe(Stream.provideContext(context));

    const readSnapshot = Effect.fn("BoatThreadCopyRelay.readSnapshot")(function* (
      copy: BoatThreadCopies.HeldThreadCopy,
      ifSnapshotMatches: string | null | undefined,
    ) {
      const { copyId } = copy;
      const line = yield* lines(copy).pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      const snapshotHash = linkedSnapshotHash(line);
      if (snapshotHash === ifSnapshotMatches) return { kind: "synchronized" as const, copyId };
      const item = yield* decodeSnapshotLine(line);
      if (item.kind !== "snapshot") return item;
      return { ...item, copyId, ...(ifSnapshotMatches === undefined ? {} : { snapshotHash }) };
    });

    /** A client asks again after the first of these, and gets the copy that was fetched anew. */
    const unreadable = (
      input: PeerLinkThreadInput,
      { copyId, isReadable }: BoatThreadCopies.HeldThreadCopy,
      cause: unknown,
    ) =>
      Effect.andThen(
        copies.noteUnreadable(input, copyId),
        Effect.fail(
          isReadable
            ? failed("unreachable", "The saved copy could not be read. Getting it again.", cause)
            : onlyOnVm("This server cannot read its copy of the thread."),
        ),
      );

    // It never ends by itself. A newer copy arrives as another snapshot.
    const fromCopy = (
      input: PeerLinkSubscribeThreadInput,
    ): Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError> =>
      copies.follow(input).pipe(
        Stream.mapError(fromMissing),
        // The environment can have been linked since, and the link can lead to another machine.
        Stream.tap(() =>
          Effect.flatMap(copies.answersFor(input.environmentId), (isOwn) =>
            isOwn
              ? Effect.void
              : Effect.fail(failed("unreachable", "This environment is another machine now.")),
          ),
        ),
        Stream.mapEffect((copy) =>
          readSnapshot(copy, input.ifSnapshotMatches).pipe(
            Effect.asSome,
            Effect.catch((cause) =>
              copies.get(input).pipe(
                Effect.mapError(fromMissing),
                // A newer one has taken its place meanwhile, and comes next.
                Effect.flatMap((current) =>
                  current.copyId === copy.copyId
                    ? unreadable(input, copy, cause)
                    : Effect.succeedNone,
                ),
              ),
            ),
          ),
        ),
        Stream.filter(Option.isSome),
        Stream.map(({ value }) => value),
        Stream.withSpan("BoatThreadCopyRelay.subscribe"),
      );

    const pageFromCopy = Effect.fn("BoatThreadCopyRelay.pageFromCopy")(function* (
      input: PeerLinkThreadHistoryInput,
    ) {
      const copy = yield* copies.get(input).pipe(Effect.mapError(fromMissing));
      const start = pageLineStart(input.cursor);
      const line = yield* lines(copy).pipe(
        Stream.filter((text) => text.startsWith(start)),
        Stream.runHead,
        Effect.catch((cause) => unreadable(input, copy, cause)),
      );
      if (Option.isNone(line)) {
        return yield* onlyOnVm("The copy has no earlier turns. Wake the cloud VM to read them.");
      }
      const { page } = yield* decodePageLine(line.value).pipe(
        Effect.catch((cause) => unreadable(input, copy, cause)),
      );
      return page;
    });

    /** Returns once the link answers, which can take a while after a wake. */
    const awaitLink = Effect.fn("BoatThreadCopyRelay.awaitLink")(function* (
      input: PeerLinkSubscribeThreadInput,
    ) {
      while (true) {
        yield* copies.awaitWake(input.environmentId);
        const isAnswering = yield* links.subscribe(input).pipe(
          Stream.runHead,
          Effect.as(true),
          Effect.catchIf(isWithoutLink, () => Effect.succeed(false)),
        );
        if (isAnswering) return;
        yield* Effect.sleep(LINK_RETRY);
      }
    });

    const fromCopyThenLink = (input: PeerLinkSubscribeThreadInput) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const answered = yield* Deferred.make<void>();
          // The client may hold the copy's snapshot by then.
          const fresh =
            input.ifSnapshotMatches === undefined ? input : { ...input, ifSnapshotMatches: null };
          const fromLink = Stream.unwrap(Effect.as(awaitLink(fresh), links.subscribe(fresh))).pipe(
            Stream.tap(() => Deferred.succeed(answered, undefined)),
          );
          return fromCopy(input).pipe(
            Stream.interruptWhen(Deferred.await(answered)),
            Stream.merge(fromLink, { haltStrategy: "right" }),
          );
        }),
      );

    const mayStandIn = (error: PeerLinkThreadReadError, { environmentId }: PeerLinkThreadInput) =>
      isWithoutLink(error) ? copies.answersFor(environmentId) : Effect.succeed(false);
    /** A request to a machine that sleeps gets no answer, so nobody should wait for one. */
    const goesFirst = Effect.fnUntraced(function* ({ environmentId }: PeerLinkThreadInput) {
      return (yield* copies.isAsleep(environmentId)) && (yield* copies.answersFor(environmentId));
    });
    const linkOrCopy = Effect.fnUntraced(function* <A>(
      input: PeerLinkThreadInput,
      fromLink: Effect.Effect<A, PeerLinkThreadReadError>,
      ofCopy: Effect.Effect<A, PeerLinkThreadReadError>,
    ) {
      if (yield* goesFirst(input)) return yield* ofCopy;
      return yield* fromLink.pipe(
        Effect.catch((error) =>
          Effect.flatMap(mayStandIn(error, input), (isCopy) =>
            isCopy ? ofCopy : Effect.fail(error),
          ),
        ),
      );
    });

    const fromLinkOrCopy = (input: PeerLinkSubscribeThreadInput) =>
      Stream.suspend(() => {
        let hasStarted = false;
        return links.subscribe(input).pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              hasStarted = true;
            }),
          ),
          Stream.catch((error) =>
            // What the link sent has moved the client on from the snapshot it named, so it has to ask
            // anew.
            hasStarted
              ? Stream.fail(error)
              : Stream.unwrap(
                  Effect.map(mayStandIn(error, input), (isCopy) =>
                    isCopy ? fromCopyThenLink(input) : Stream.fail(error),
                  ),
                ),
          ),
        );
      });

    return PeerThreadRelay.PeerThreadRelay.of({
      subscribe: (input) =>
        Stream.unwrap(
          Effect.map(goesFirst(input), (isCopy) =>
            isCopy ? fromCopyThenLink(input) : fromLinkOrCopy(input),
          ),
        ),
      historyPage: Effect.fn("BoatThreadCopyRelay.historyPage")((input) =>
        linkOrCopy(input, links.historyPage(input), pageFromCopy(input)),
      ),
      item: Effect.fn("BoatThreadCopyRelay.item")((input) =>
        linkOrCopy(
          input,
          links.item(input),
          Effect.fail(onlyOnVm("The copy leaves out the output of tools. It is on the cloud VM.")),
        ),
      ),
    });
  }),
);
