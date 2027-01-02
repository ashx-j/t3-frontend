import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Hex from "effect/encoding/Hex";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import { BOAT_LABEL, extraLabels } from "./boatLabels.ts";
import { makeSpareAssignment, SPARE_MARKER } from "./spareAssignment.ts";

const Marker = Schema.String.check(Schema.isPattern(SPARE_MARKER));
const Owner = Schema.Struct({
  marker: Marker,
  id: Schema.optionalKey(Schema.String),
  /** Signs the assignment. A version that had none cannot assign the spare any more. */
  key: Schema.optionalKey(Schema.String),
});
type Owner = typeof Owner.Type;
const Claim = Schema.Struct({
  ...Owner.fields,
  environmentId: Schema.String,
  /** What the chosen VM gets. Repeating it changes nothing. */
  assignment: Schema.optionalKey(
    Schema.Struct({
      at: Schema.Number,
      sandboxId: Schema.String,
      labels: Schema.Record(Schema.String, Schema.String),
      ttlSeconds: Schema.Number,
    }),
  ),
});
type Claim = typeof Claim.Type;
const Ownership = Schema.fromJsonString(
  Schema.Struct({ ...Owner.fields, claim: Schema.optionalKey(Claim) }),
);
type Ownership = typeof Ownership.Type;
type Template = Effect.Success<BoatTemplateVm.BoatTemplateVm["Service"]["find"]>;
type Preferences = ServerSettings["boat"];
interface Spare {
  readonly owner: Owner & { readonly id: string };
  readonly template: Template;
  readonly preferences: Preferences;
  /** Whether its memory holds T3 Code's files. */
  readonly files: "cold" | "reading" | "warm";
}

/** Boat fetches a file when it is read, which takes most of the time of T3 Code's first start. */
const READ_FILES = `find "$HOME/.t3/runtime/versions" -type f -not -path "*/client/*" -exec cat {} + >/dev/null`;
const READ_TIMEOUT_SECONDS = 90;
/** An uncertain assignment cannot arrive any more after this. */
const ASSIGNMENT_LIMIT_MS = 120_000;
/** For Boat to accept the resume. Even a slow wake after that beats the thread's own fork. */
const RESUME_LIMIT = "6 seconds";

function matches(spare: Spare, template: Template, preferences: Preferences) {
  return (
    spare.template.sandboxId === template.sandboxId &&
    spare.template.environment === template.environment &&
    spare.preferences.machineSize === preferences.machineSize &&
    spare.preferences.setupCommands === preferences.setupCommands &&
    Equal.equals(spare.preferences.apiKey, preferences.apiKey)
  );
}

const PIN_PREFIX = "T3_BOAT_PIN_";
const pinVariable = (id: string, version: number) =>
  `${PIN_PREFIX}${version}_${Hex.encode(id).toUpperCase()}`;

// A user can upgrade an assigned VM. A different environment or an older version cannot satisfy the claim.
export function hasExpectedEnvironment(vm: BoatApi.BoatSandbox) {
  const pin = vm.variables?.find((key) => key.startsWith(PIN_PREFIX));
  if (!pin) return true;
  const version = Number(pin.slice(PIN_PREFIX.length).split("_")[0]);
  return (
    vm.environmentId != null &&
    vm.environmentVersion != null &&
    vm.environmentVersion >= version &&
    pin === pinVariable(vm.environmentId, version)
  );
}

const canServe = ({ state, dataExpiredAt }: BoatApi.BoatSandbox) =>
  !dataExpiredAt && !["error", "cancelled", "deleting"].includes(state);

const ready = (vm: BoatApi.BoatSandbox) =>
  ["ready", "idle", "running"].includes(vm.state) &&
  !vm.dataExpiredAt &&
  (!vm.stop || !BoatApi.isStopRunning(vm.stop));

/** Owned by the starter, so all of its clients contend for the same spare. */
export const makeSpareVm = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const settings = yield* Settings.ServerSettingsService;
  const scope = yield* Scope.Scope;
  const { newOwner, sign, withAssigned } = yield* makeSpareAssignment;
  const labels = yield* extraLabels;
  const lock = yield* Semaphore.make(1);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, "boat-spare.json");
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const unavailable = () => new BoatThreadVmError({ failure: { reason: "vm-failed" } });
  const save = (owner: Ownership) =>
    writeFileStringAtomically({
      filePath,
      contents: JSON.stringify(owner),
    }).pipe(Effect.provide(context), Effect.mapError(unavailable));
  const read = fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Ownership)),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.mapError(unavailable),
  );
  let spare: Spare | undefined;
  let activeAt: number | undefined;
  let nextCheck = 0;
  let renewedAt = -Infinity;
  let needsCleanup = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => true));

  // A fork made by hand inherits the variables but none of the labels.
  const locate = Effect.fn("SpareVm.locate")(function* ({ id, marker }: Owner) {
    const candidates = yield* boat.listSandboxes(
      { ...labels, [BOAT_LABEL.spare]: marker },
      "environmentId",
    );
    const owned = candidates.filter((vm) => !id || vm.id === id);
    if (owned.length > 1 || owned.some((vm) => vm.variables === null))
      return yield* new BoatApi.BoatAnswerInvalidError({ operation: "listSandboxes" });
    return owned[0] && (yield* withAssigned(owned[0]));
  });
  const unassigned = (vm: BoatApi.BoatSandbox, owner: Owner) =>
    vm.variables?.length === 1 && vm.variables.includes(owner.marker);

  const clear = fs.remove(filePath, { force: true }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        needsCleanup = false;
      }),
    ),
  );

  // Boat can acknowledge a deletion several seconds before it releases the slot and the key.
  const waitForRelease = (check: Effect.Effect<boolean | undefined, BoatApi.BoatApiError>) =>
    check.pipe(
      Effect.repeat({
        while: (done) => done === undefined,
        times: 8,
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.timeout("9 seconds"),
      Effect.map(Boolean),
      Effect.orElseSucceed(() => false),
    );

  let lastDeletion: { released: boolean } | undefined;
  const removeUnused = Effect.fn("SpareVm.removeUnused")(function* (
    owner: Owner,
    pending: Owner[],
  ) {
    const vm = yield* locate(owner);
    if (!vm || !unassigned(vm, owner)) return true;
    const remove = vm.state === "deleting" ? Effect.void : boat.deleteSandbox(vm.id);
    return yield* remove.pipe(
      Effect.map(() => {
        pending.push({ marker: owner.marker, id: vm.id });
        return true;
      }),
      Effect.catchTags({
        BoatNotFoundError: () => Effect.succeed(true),
        BoatKeyNotAllowedError: () => {
          if (vm.state === "archived" || vm.state === "cancelled" || vm.dataExpiredAt)
            return Effect.succeed(true);
          return Effect.logWarning(
            "The current Boat key cannot delete the unused VM. Waiting for auto-stop.",
          ).pipe(Effect.as(false));
        },
      }),
    );
  });

  const recentResumes = new Map<string, number>();
  const rememberResume = (id: string, at: number) => {
    recentResumes.set(id, at);
    return Effect.sleep("10 seconds").pipe(
      Effect.tap(() => Effect.sync(() => recentResumes.delete(id))),
      Effect.forkIn(scope),
    );
  };

  const isAssigned = Effect.fn("SpareVm.isAssigned")(function* ({ marker, claim }: Ownership) {
    const id = claim?.assignment?.sandboxId;
    if (!claim || !id) return false;
    const vm = yield* locate({ marker: id === claim.id ? claim.marker : marker, id });
    return (
      vm?.labels[BOAT_LABEL.environment] === claim.environmentId && (vm.variables?.length ?? 0) > 1
    );
  });

  const discard = Effect.fn("SpareVm.discard")(function* () {
    const owner: Ownership | undefined = spare?.owner ?? (yield* read);
    spare = undefined;
    if (owner) {
      const { claim } = owner;
      // Until then the thread can still get the VM, and its reservation keeps others from a second one.
      if (
        claim?.assignment &&
        (yield* Clock.currentTimeMillis) - claim.assignment.at < ASSIGNMENT_LIMIT_MS &&
        !(yield* isAssigned(owner))
      )
        return false;
      const pending: Owner[] = [];
      if (!(yield* removeUnused(owner, pending))) return false;
      if (claim && !(yield* removeUnused(claim, pending))) return false;
      if (pending.length) {
        const released = yield* waitForRelease(
          Effect.forEach(pending, locate).pipe(
            Effect.map((vms) => (vms.some(Boolean) ? undefined : true)),
          ),
        );
        lastDeletion = { released };
        if (!released) return false;
      }
      yield* clear;
    }
    needsCleanup = false;
    return true;
  });

  const fork = (
    template: Template,
    preferences: Preferences,
    ttlSeconds: number,
    marker: string,
    idempotencyKey: string,
  ) =>
    boat.forkSandbox({
      idempotencyKey,
      sourceId: template.sandboxId,
      ...(template.environment !== null && { environment: template.environment }),
      size: preferences.machineSize,
      ttlSeconds,
      env: { [marker]: "1" },
      labels: { ...labels, [BOAT_LABEL.role]: "spare", [BOAT_LABEL.spare]: marker },
    });

  const remaining = (preferences: Preferences, now: number) =>
    preferences.vmStartup === "spare" && preferences.apiKey && activeAt !== undefined
      ? Math.ceil((activeAt + preferences.spareIdleMinutes * 60_000 - now) / 1000)
      : 0;

  // A reservation costs one running slot. The thread itself must be able to take another.
  const hasRoom = boat.limits().pipe(
    Effect.map(
      ({ canStart, activeSandboxes, maxActiveSandboxes }) =>
        canStart && maxActiveSandboxes - activeSandboxes >= 2,
    ),
    Effect.timeout("1500 millis"),
    Effect.orElseSucceed(() => false),
  );

  const park = Effect.fn("SpareVm.park")(function* (
    current: BoatApi.BoatSandbox,
    ttlSeconds: number,
    now: number,
  ) {
    if (ready(current)) {
      if (spare?.files === "warm") yield* boat.stopSandbox({ sandboxId: current.id, retry: false });
    } else if (current.state === "archived") {
      const stoppedAt = Date.parse(current.stoppedAt ?? "");
      // Boat can return the same machine for ten minutes. Only recent input warrants renewing it.
      if (
        now - Math.max(stoppedAt, renewedAt) >= 9 * 60_000 &&
        activeAt !== undefined &&
        now - activeAt < 60_000 &&
        ttlSeconds >= 60 &&
        (yield* hasRoom)
      ) {
        renewedAt = now;
        yield* boat.resumeSandbox({ sandboxId: current.id, ttlSeconds });
        // Boat can have given it another machine.
        if (spare) spare = { ...spare, files: "cold" };
        nextCheck = now + 5_000;
      }
    } else if (current.state !== "archiving") nextCheck = now + 5_000;
  });

  const reconcile = Effect.fn("SpareVm.reconcile")(
    function* () {
      const { boat: preferences } = yield* settings.getSettings;
      const now = yield* Clock.currentTimeMillis;
      const ttlSeconds = remaining(preferences, now);
      if (ttlSeconds <= 0) {
        activeAt = undefined;
        nextCheck = 0;
        if (needsCleanup && preferences.apiKey) {
          nextCheck = now + 30_000;
          if (yield* discard()) nextCheck = 0;
        } else spare = undefined;
        return;
      }
      if (now < nextCheck && (!spare || Equal.equals(spare.preferences, preferences))) return;
      nextCheck = now + Math.min(ttlSeconds, 60) * 1000;
      const template = yield* templates.find.pipe(
        Effect.asSome,
        Effect.catchIf(
          ({ failure }) =>
            failure.reason === "template-missing" || failure.reason === "template-outdated",
          () => Effect.succeedNone,
        ),
      );
      if (spare && Option.isSome(template) && matches(spare, template.value, preferences)) {
        const current = yield* locate(spare.owner);
        if (current?.state === "error") {
          // A broken template must not burn through the account's start quota.
          activeAt = undefined;
          nextCheck = now + 5 * 60_000;
          yield* discard();
          return;
        }
        if (
          current &&
          unassigned(current, spare.owner) &&
          current.state !== "cancelled" &&
          !current.dataExpiredAt
        ) {
          spare = { ...spare, preferences };
          yield* park(current, ttlSeconds, now);
          return;
        }
      }
      if (needsCleanup && !(yield* discard())) return;
      if (
        Option.isNone(template) ||
        !template.value.environment ||
        ttlSeconds < 60 ||
        !(yield* hasRoom)
      )
        return;
      const unnamed = yield* newOwner;
      const { marker } = unnamed;
      // A restart or a lost fork reply can leave the marker without a sandbox id.
      yield* save(unnamed);
      needsCleanup = true;
      const { id } = yield* fork(template.value, preferences, ttlSeconds, marker, marker);
      const owner = { ...unnamed, id };
      yield* save(owner);
      spare = { owner, template: template.value, preferences, files: "cold" };
    },
    lock.withPermit,
    Effect.catch(() => Effect.logWarning("Could not maintain the unused cloud VM")),
    (effect) => Effect.andThen(effect, readFiles),
  );

  /** A thread can claim the spare meanwhile. Boat holds the command until the VM runs. */
  const readFiles: Effect.Effect<void> = Effect.suspend(() => {
    if (spare?.files !== "cold") return Effect.void;
    const { id } = spare.owner;
    spare = { ...spare, files: "reading" };
    return boat
      .runCommand({ sandboxId: id, command: READ_FILES, timeoutSeconds: READ_TIMEOUT_SECONDS })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.suspend(() => {
            if (spare?.owner.id !== id) return Effect.void;
            spare = { ...spare, files: "warm" };
            nextCheck = 0;
            return reconcile();
          }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
  });

  const check = Effect.suspend(() =>
    activeAt !== undefined || needsCleanup ? reconcile() : Effect.void,
  );
  yield* Effect.gen(function* () {
    if ((yield* Clock.currentTimeMillis) >= nextCheck) yield* check;
  }).pipe(Effect.repeat(Schedule.spaced("5 seconds")), Effect.forkIn(scope));
  yield* settings.streamChanges.pipe(
    Stream.map((value) => value.boat),
    Stream.changesWith(Equal.equals),
    Stream.runForEach(() => check),
    Effect.forkIn(scope),
  );

  const noteActivity = Effect.gen(function* () {
    const preferences = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(preferences) || preferences.value.boat.vmStartup !== "spare") return;
    activeAt = yield* Clock.currentTimeMillis;
    yield* Fiber.join(yield* Effect.forkIn(reconcile(), scope));
  });

  const makeRoom = Effect.gen(function* () {
    nextCheck = (yield* Clock.currentTimeMillis) + 60_000;
    return yield* discard().pipe(Effect.orElseSucceed(() => false));
  });

  const releaseForThread = Effect.fn("SpareVm.releaseForThread")(
    function* (seen: typeof lastDeletion) {
      // Cleanup holds the lock through confirmation. Share its result with starts that overlapped it.
      if (lastDeletion !== seen) return lastDeletion?.released ?? false;
      if (!spare) {
        return needsCleanup && (yield* makeRoom);
      }
      const current = yield* locate(spare.owner);
      if (!current || !unassigned(current, spare.owner)) return false;
      return current.state === "archived" || (yield* makeRoom);
    },
    lock.withPermit,
    Effect.orElseSucceed(() => false),
  );

  const withCapacity = <A>(start: Effect.Effect<A, BoatApi.BoatApiError>, retry = start) =>
    Effect.suspend(() => {
      const seen = lastDeletion;
      return start.pipe(
        Effect.catchIf(
          (error) => error._tag === "BoatLimitReachedError" && error.code === "limit_reached",
          (error) =>
            releaseForThread(seen).pipe(
              Effect.flatMap((released) => (released ? retry : Effect.fail(error))),
            ),
        ),
      );
    });

  /** Gives the thread its VM and keeps the other one as the next spare, or for `discard`. */
  const assign = Effect.fn("SpareVm.assign")(function* (
    { claim, ...owner }: Ownership & { readonly claim: Claim },
    { at: _at, ...assignment }: NonNullable<Claim["assignment"]>,
  ) {
    const given = yield* Effect.result(boat.updateSandbox(assignment));
    if (Result.isFailure(given) && !(yield* isAssigned({ ...owner, claim })))
      return yield* given.failure;
    const { sandboxId } = assignment;
    yield* rememberResume(sandboxId, yield* Clock.currentTimeMillis);
    const { environmentId: _environmentId, assignment: _assignment, ...replacement } = claim;
    yield* save(sandboxId === replacement.id ? owner : replacement);
    return sandboxId;
  });

  const claim = Effect.fn("SpareVm.claim")(
    function* (
      template: Template,
      preferences: Preferences,
      thread: {
        readonly labels: Readonly<Record<string, string>>;
        /** The names of the variables that prove whose VM it is. */
        readonly variables: ReadonlyArray<string>;
        readonly ttlSeconds: number;
        readonly idempotencyKey: string;
      },
    ) {
      if (!needsCleanup) return;
      const environmentId = thread.labels[BOAT_LABEL.environment]!;
      if (!spare) {
        const saved = yield* read;
        if (!saved?.claim?.assignment || saved.claim.environmentId !== environmentId) return;
        const signed = saved.claim.assignment.labels[BOAT_LABEL.assigned]?.split(",");
        // A retry can name another project, which the signed one must not stand for.
        if (!thread.variables.every((name) => signed?.includes(name))) return yield* unavailable();
        return yield* assign({ ...saved, claim: saved.claim }, saved.claim.assignment);
      }
      if (
        remaining(preferences, yield* Clock.currentTimeMillis) < 60 ||
        !matches(spare, template, preferences)
      )
        return;
      const { owner } = spare;
      const [vm, room] = yield* Effect.all(
        [
          locate(owner).pipe(
            Effect.timeout("1500 millis"),
            Effect.orElseSucceed(() => undefined),
          ),
          hasRoom,
        ],
        { concurrency: 2 },
      );
      if (
        !room ||
        !vm ||
        !canServe(vm) ||
        !unassigned(vm, owner) ||
        !vm.environmentId ||
        vm.environmentVersion == null ||
        !template.environment ||
        vm.environment !== template.environment
      )
        return;

      const latest = (yield* settings.getSettings.pipe(Effect.mapError(unavailable))).boat;
      const ttlSeconds = remaining(latest, yield* Clock.currentTimeMillis);
      if (ttlSeconds < 60 || !matches(spare, template, latest)) return;
      // Only the winner of the account-wide key may assign a VM to the thread.
      const unnamed = { ...(yield* newOwner), environmentId };
      yield* save({ ...owner, claim: unnamed });
      spare = undefined;
      nextCheck = 0;
      const reserve = Effect.gen(function* () {
        const { id } = yield* fork(
          template,
          preferences,
          ttlSeconds,
          unnamed.marker,
          thread.idempotencyKey,
        );
        // A fork that names the environment has the version that an ordinary thread would get.
        const fresh = yield* locate({ marker: unnamed.marker, id }).pipe(
          Effect.repeat({
            while: (candidate) => !candidate?.environmentId || candidate.environmentVersion == null,
            times: 3,
            schedule: Schedule.spaced("200 millis"),
          }),
        );
        if (
          !fresh?.environmentId ||
          fresh.environmentVersion == null ||
          fresh.environment !== template.environment
        )
          return yield* unavailable();
        return {
          id,
          environmentId: fresh.environmentId,
          environmentVersion: fresh.environmentVersion,
        };
      });
      // Without new variables a resume assigns nothing and can return the machine with its memory.
      const sleeps = vm.state === "archived" || vm.state === "archiving";
      const [reserved, awake] = yield* Effect.all(
        [
          reserve,
          sleeps
            ? boat
                .resumeSandbox({ sandboxId: owner.id, ttlSeconds: thread.ttlSeconds })
                .pipe(Effect.timeout(RESUME_LIMIT), Effect.isSuccess)
            : Effect.succeed(true),
        ],
        { concurrency: 2 },
      );
      const replacement = { ...unnamed, id: reserved.id };
      const chosen =
        awake &&
        vm.environmentId === reserved.environmentId &&
        vm.environmentVersion === reserved.environmentVersion
          ? owner
          : replacement;
      const proof =
        chosen.key &&
        (yield* sign(chosen.key, chosen.id, [
          ...thread.variables,
          pinVariable(reserved.environmentId, reserved.environmentVersion),
        ]));
      if (!proof) return yield* unavailable();
      const assignment = {
        at: yield* Clock.currentTimeMillis,
        sandboxId: chosen.id,
        labels: { ...thread.labels, [BOAT_LABEL.spare]: chosen.marker, ...proof },
        ttlSeconds: thread.ttlSeconds,
      };
      const claimed = { ...owner, claim: { ...replacement, assignment } };
      yield* save(claimed);
      const sandboxId = yield* assign(claimed, assignment);
      if (chosen === owner) {
        const { environmentId: _environmentId, ...next } = replacement;
        spare = { owner: next, template, preferences, files: "cold" };
      }
      return sandboxId;
    },
    lock.withPermitsIfAvailable(1),
    Effect.map(Option.getOrUndefined),
    (effect) => effect.pipe(Effect.ensuring(Effect.forkIn(check, scope))),
  );
  return {
    noteActivity,
    claim,
    withCapacity,
    withAssigned,
    resumedAt: (id: string) => recentResumes.get(id),
  };
});
