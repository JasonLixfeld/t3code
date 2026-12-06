import {
  type EnvironmentId,
  CommandId,
  isSettledMissionMember,
  type MemberDetail,
  MissionError,
  missionTag,
  missionWasTag,
  MISSION_TAG_PREFIX,
  MISSION_WAS_TAG_PREFIX,
  type OrchestrationV2ThreadShell,
  threadHasMessages,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../project/ProjectService.ts";
import { MemberWorkspaces } from "./MemberWorkspaces.ts";
import { memberDetail, withinWorkspaceRoom } from "./missionStatus.ts";
import * as MissionStore from "./MissionStore.ts";
import type { MissionClaim, MissionRecord } from "./MissionStore.ts";

export const linkOwner = (sessionId: string) => `link:${sessionId}`;

export const TAG_REPAIR_INTERVAL = Duration.minutes(1);

export type ThreadAccess<E> = (thread: OrchestrationV2ThreadShell) => Effect.Effect<void, E>;

const wasTagOf = (liveTag: string) => {
  const rest = liveTag.slice(MISSION_TAG_PREFIX.length);
  const split = rest.indexOf(":");
  return missionWasTag(rest.slice(0, split), rest.slice(split + 1));
};

const planMissionTags = (tags: ReadonlyArray<string>, claim: MissionClaim | undefined) => {
  const ofClaim = (prefix: string) =>
    claim === undefined ? [] : tags.filter((tag) => tag.startsWith(`${prefix}${claim.missionId}:`));
  const live = claim === undefined ? undefined : missionTag(claim.missionId, claim.name);
  const renamed = ofClaim(MISSION_TAG_PREFIX).filter((tag) => tag !== live);
  const stray = tags.filter(
    (tag) => tag.startsWith(MISSION_TAG_PREFIX) && tag !== live && !renamed.includes(tag),
  );
  const add = new Set([
    ...(live === undefined || tags.includes(live) ? [] : [live]),
    ...stray.map(wasTagOf).filter((was) => !tags.includes(was)),
  ]);
  return [
    ...[...add].map((tag) => ({ tag, tagged: true })),
    ...[...renamed, ...stray, ...ofClaim(MISSION_WAS_TAG_PREFIX)].map((tag) => ({
      tag,
      tagged: false,
    })),
  ];
};

interface JoinInput {
  readonly threadId: ThreadId;
  readonly missionId: string;
  readonly name: string;
  readonly intentId?: string | undefined;
  readonly ledHere?: boolean | undefined;
  readonly announce?: boolean | undefined;
}

export class MissionClaims extends Context.Service<
  MissionClaims,
  {
    readonly create: (
      owner: string,
      input: { readonly missionId: string; readonly name: string; readonly leadThreadId: ThreadId },
    ) => Effect.Effect<MissionRecord, MissionError>;
    readonly setLead: (
      owner: string,
      input: {
        readonly missionId: string;
        readonly name: string;
        readonly leadThreadId: ThreadId;
        readonly previous: ThreadId;
      },
    ) => Effect.Effect<MissionRecord, MissionError>;
    readonly deleteMission: (
      owner: string,
      input: {
        readonly missionId: string;
        readonly lead: ThreadId;
        readonly machines: ReadonlyArray<EnvironmentId>;
        readonly leadSettledAt?: DateTime.Utc | undefined;
      },
    ) => Effect.Effect<void, MissionError>;
    readonly join: <E = never>(
      owner: string,
      input: JoinInput,
      access?: ThreadAccess<E>,
    ) => Effect.Effect<MissionClaim | "intent-spent", MissionError | E>;
    readonly release: <E = never>(
      owner: string,
      input: {
        readonly threadId: ThreadId;
        readonly missionId: string;
        readonly generation: string;
      },
      access?: ThreadAccess<E>,
    ) => Effect.Effect<void, MissionError | E>;
    readonly rename: <E = never>(
      owner: string,
      input: { readonly missionId: string; readonly name: string },
      access?: ThreadAccess<E>,
    ) => Effect.Effect<ReadonlyArray<MissionClaim>>;
    readonly leaveHere: (
      threadId: ThreadId,
      missionId?: string,
    ) => Effect.Effect<void, MissionError>;
    readonly list: (owner: string) => Effect.Effect<ReadonlyArray<MissionClaim>>;
    readonly listWithDetail: (
      owner: string,
      members?: ReadonlyArray<{ readonly threadId: ThreadId; readonly generation: string }>,
    ) => Effect.Effect<
      ReadonlyArray<MissionClaim & { readonly detail?: MemberDetail | undefined }>
    >;
  }
>()("t3/missions/MissionClaims") {}

const fail = (message: string) => Effect.fail(new MissionError({ message }));

export const END_WAIT = Duration.seconds(10);
const END_BUSY = "Its threads stayed busy, so this mission was not ended. Try again.";

const withEachLock = <A, E, R>(
  lock: KeyedLock.KeyedLock<ThreadId>,
  keys: ReadonlyArray<ThreadId>,
  effect: Effect.Effect<A, E, R>,
) => keys.toSorted().reduceRight((inner, key) => lock.withLock(key, inner), effect);

type AllHeld<A> =
  | { readonly held: true; readonly value: A }
  | { readonly held: false; readonly busy: ThreadId };

// Ending holds no thread lock while it waits for one, so it never closes a cycle with the
// orchestrator, which can check a fork target is absent and then lock source, then target.
const withAllLocksIfAvailable = <A, E, R>(
  lock: KeyedLock.KeyedLock<ThreadId>,
  keys: ReadonlyArray<ThreadId>,
  effect: Effect.Effect<A, E, R>,
) =>
  keys.reduceRight(
    (inner: Effect.Effect<AllHeld<A>, E, R>, key) =>
      lock
        .withLockIfAvailable(key, inner)
        .pipe(Effect.map(Option.getOrElse((): AllHeld<A> => ({ held: false, busy: key })))),
    Effect.map(effect, (value): AllHeld<A> => ({ held: true, value })),
  );

const make = Effect.gen(function* () {
  const store = yield* MissionStore.MissionStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const workspaces = yield* MemberWorkspaces;
  const locks = yield* KeyedLock.make<ThreadId>();
  // Never dispatch a tag write while holding the orchestrator's thread lock. It is not reentrant.
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  /** Call only under the mission claim lock. */
  const writeTags = Effect.fn("MissionClaims.writeTags")(
    function* (threadId: ThreadId) {
      const claim = yield* store.claim(threadId);
      const shell = yield* threads.getThreadShell(threadId);
      if (shell !== null && shell.deletedAt === null) {
        for (const edit of planMissionTags(shell.tags ?? [], claim)) {
          const id = yield* random.uuidV4();
          yield* threads.dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`server:mission-tag:${id}`),
            threadId,
            ...edit,
          });
        }
      }
      yield* store.tagsSynced(threadId);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("A mission tag was not written; this machine writes it again later", cause),
    ),
  );
  const syncTags = (threadId: ThreadId) =>
    writeTags(threadId).pipe(Effect.provideService(DispatchModeLimit, undefined));

  yield* Effect.sleep(TAG_REPAIR_INTERVAL).pipe(
    Effect.andThen(store.unsyncedTags),
    Effect.flatMap(
      Effect.forEach((threadId) => locks.withLock(threadId, syncTags(threadId)), { discard: true }),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Mission tags were not repaired", cause)),
    Effect.forever,
    Effect.forkScoped,
  );

  const readThread = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.catch((error) => fail(`The thread could not be read: ${error.message}`)));

  /** Call under the orchestrator's thread lock, which a move also takes to start departing. */
  const requireClaimable = Effect.fn("MissionClaims.requireClaimable")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* readThread(threadId);
    if (shell === null || shell.deletedAt !== null)
      return yield* fail("That thread was not found.");
    const moving = shell.handoff?.state;
    if (moving === "departing" || moving === "departed") {
      return yield* fail(
        "That thread is moving to another machine, so it cannot join or lead a mission.",
      );
    }
    return shell;
  });

  const generation = random.uuidV4().pipe(Effect.orDie);

  const create = Effect.fn("MissionClaims.create")(
    function* (
      owner: string,
      input: { readonly missionId: string; readonly name: string; readonly leadThreadId: ThreadId },
    ) {
      const mission = yield* threadCommands.withLock(
        input.leadThreadId,
        Effect.gen(function* () {
          yield* requireClaimable(input.leadThreadId);
          return yield* store.createMission({
            threadId: input.leadThreadId,
            missionId: input.missionId,
            name: input.name,
            owner,
            generation: yield* generation,
          });
        }),
      );
      yield* syncTags(input.leadThreadId);
      return mission;
    },
    (effect, _owner, input) => locks.withLock(input.leadThreadId, effect),
  );

  const setLead = Effect.fn("MissionClaims.setLead")(function* (
    owner: string,
    input: {
      readonly missionId: string;
      readonly name: string;
      readonly leadThreadId: ThreadId;
      readonly previous: ThreadId;
    },
  ) {
    const { leadThreadId, previous } = input;
    const swap = Effect.gen(function* () {
      const mission = yield* threadCommands.withLock(
        leadThreadId,
        Effect.gen(function* () {
          const shell = yield* requireClaimable(leadThreadId);
          if (!threadHasMessages(shell)) {
            return yield* fail(
              "A mission needs a lead thread with messages. Send a message first.",
            );
          }
          return yield* store.setLead({
            threadId: leadThreadId,
            missionId: input.missionId,
            name: input.name,
            owner,
            generation: yield* generation,
            previous,
          });
        }),
      );
      yield* syncTags(leadThreadId);
      if (previous !== leadThreadId) yield* syncTags(previous);
      return mission;
    });
    if (previous === leadThreadId) return yield* locks.withLock(leadThreadId, swap);
    const [first, second] = [leadThreadId, previous].toSorted();
    return yield* locks.withLock(first!, locks.withLock(second!, swap));
  });

  const deleteMission = Effect.fn("MissionClaims.deleteMission")(function* (
    owner: string,
    input: {
      readonly missionId: string;
      readonly lead: ThreadId;
      readonly machines: ReadonlyArray<EnvironmentId>;
      readonly leadSettledAt?: DateTime.Utc | undefined;
    },
  ) {
    const membersNow = Effect.map(store.claimsOf(owner), (held) =>
      held.flatMap((claim) =>
        claim.missionId === input.missionId && claim.role === "member" ? [claim.threadId] : [],
      ),
    );
    const claimed = [...new Set([input.lead, ...(yield* membersNow)])];
    yield* withEachLock(
      locks,
      claimed,
      Effect.gen(function* () {
        const members = (yield* membersNow).filter(
          (threadId) => threadId !== input.lead && claimed.includes(threadId),
        );
        const threadKeys = [input.lead, ...members];
        const recheckAndReleaseSettledMembers = Effect.gen(function* () {
          if (
            input.leadSettledAt !== undefined &&
            (yield* readThread(input.lead))?.settledOverride !== "settled"
          ) {
            return yield* fail("The lead is no longer settled, so this mission was not ended.");
          }
          for (const threadId of members) {
            const shell = yield* readThread(threadId);
            if (shell !== null && shell.deletedAt === null && !isSettledMissionMember(shell)) {
              return yield* fail(MissionStore.MISSION_NOT_ENDED);
            }
          }
          yield* store.deleteMission({ ...input, owner, checkedLocalMembers: members });
        });
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(END_WAIT);
        const untilDeadline = Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sleep(Duration.millis(Math.max(0, deadline - now))),
        );
        for (;;) {
          const tried = yield* withAllLocksIfAvailable(
            threadCommands,
            threadKeys,
            recheckAndReleaseSettledMembers,
          );
          if (tried.held) break;
          const freed = yield* Effect.raceFirst(
            threadCommands.withLock(
              tried.busy,
              Effect.map(Clock.currentTimeMillis, (now) => now < deadline),
            ),
            Effect.as(untilDeadline, false),
          );
          if (!freed) return yield* fail(END_BUSY);
        }
        for (const threadId of members) yield* workspaces.forget(threadId);
        for (const threadId of threadKeys) yield* syncTags(threadId);
      }),
    );
  });

  const join = Effect.fn("MissionClaims.join")(
    function* <E>(owner: string, input: JoinInput, access?: ThreadAccess<E>) {
      const claim = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const shell = yield* requireClaimable(input.threadId);
          if (access !== undefined) yield* access(shell);
          return yield* store.join({ ...input, owner, generation: yield* generation });
        }),
      );
      yield* syncTags(input.threadId);
      return claim;
    },
    (effect, _owner, input) => locks.withLock(input.threadId, effect),
  );

  const release = Effect.fn("MissionClaims.release")(
    function* <E>(
      owner: string,
      input: {
        readonly threadId: ThreadId;
        readonly missionId: string;
        readonly generation: string;
      },
      access?: ThreadAccess<E>,
    ) {
      const dropped = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          if (access !== undefined) {
            const shell = yield* readThread(input.threadId);
            if (shell !== null && shell.deletedAt === null) yield* access(shell);
          }
          return yield* store.release({ ...input, owner });
        }),
      );
      if (dropped) yield* workspaces.forget(input.threadId);
      yield* syncTags(input.threadId);
    },
    (effect, _owner, input) => locks.withLock(input.threadId, effect),
  );

  const leaveHere = Effect.fn("MissionClaims.leaveHere")(
    function* (threadId: ThreadId, missionId?: string) {
      yield* threadCommands.withLock(threadId, store.leave(threadId, missionId));
      yield* workspaces.forget(threadId);
      yield* syncTags(threadId);
    },
    (effect, threadId) => locks.withLock(threadId, effect),
  );

  const rename = Effect.fn("MissionClaims.rename")(function* <E>(
    owner: string,
    input: { readonly missionId: string; readonly name: string },
    access?: ThreadAccess<E>,
  ) {
    const stale = (yield* store.claimsOf(owner)).filter(
      (held) => held.missionId === input.missionId && held.name !== input.name,
    );
    for (const { threadId } of stale) {
      yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const renamed = yield* threadCommands.withLock(
            threadId,
            Effect.gen(function* () {
              const read = yield* threads.getThreadShell(threadId).pipe(Effect.option);
              if (Option.isNone(read)) return false;
              const shell = read.value;
              if (access !== undefined && shell !== null && shell.deletedAt === null) {
                const allowed = yield* access(shell).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
                if (!allowed) return false;
              }
              return yield* store.renameClaim({ ...input, threadId, owner });
            }),
          );
          if (renamed) yield* writeTags(threadId);
        }),
      );
    }
    return yield* store.claimsOf(owner);
  });

  const readServices = yield* Effect.context<
    ThreadManagement.ThreadManagementService | Project.ProjectService | MemberWorkspaces
  >();
  const listWithDetail = Effect.fn("MissionClaims.listWithDetail")(function* (
    owner: string,
    members?: ReadonlyArray<{ readonly threadId: ThreadId; readonly generation: string }>,
  ) {
    const wanted = (yield* store.claimsOf(owner)).filter(
      (claim) =>
        members === undefined ||
        members.some(
          (member) => member.threadId === claim.threadId && member.generation === claim.generation,
        ),
    );
    const read = yield* Effect.forEach(wanted, (claim) =>
      Effect.map(memberDetail(claim.threadId), (detail) => ({ claim, detail })),
    ).pipe(Effect.provide(readServices));
    const held = yield* store.claimsOf(owner);
    return withinWorkspaceRoom(
      read.map(({ claim, detail }) =>
        detail === undefined ||
        !held.some((now) => now.threadId === claim.threadId && now.generation === claim.generation)
          ? claim
          : { ...claim, detail },
      ),
    );
  });

  return MissionClaims.of({
    create,
    setLead,
    deleteMission,
    join,
    release,
    rename,
    leaveHere,
    list: store.claimsOf,
    listWithDetail,
  });
});

export const layer = Layer.effect(MissionClaims, make);

export const layerLive = layer.pipe(
  Layer.provideMerge(MissionStore.layer),
  Layer.provide(ThreadCommandExecutor.layer),
);
