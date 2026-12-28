import * as Context from "effect/Context";
import * as Latch from "effect/Latch";

/**
 * Open while this server takes new work, which is always on a server that is not a thread VM. A
 * VM closes it for the seconds in which it stops itself, so a client's command waits and is not
 * confirmed. The client then sends it again after a cold wake.
 */
export class ThreadVmNewWork extends Context.Reference<Latch.Latch>("t3/boat/ThreadVmNewWork", {
  defaultValue: () => Latch.makeUnsafe(true),
}) {}
