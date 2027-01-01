import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  Swarm,
  SwarmPeer,
  SwarmMessage,
  type SwarmManage,
  type SwarmRead,
  type SwarmPost,
  type SwarmDetails,
  type SwarmStranded,
  type SwarmSummary,
} from "@t3tools/contracts/swarm";
import type { ThreadId, ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { alerts, mentions, resolveDelivery, totals, wakeText } from "./SwarmBoard.ts";
import type { SwarmRequest } from "../peer/SwarmLink.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";

export type Actor = McpThreadInvocationScope | "user" | { linked: SwarmPeer };
export type Snapshot = Pick<SwarmPeer, "worktreePath" | "branch" | "tokens" | "quota"> & {
  busy: boolean;
  /** Run-only busy flag for wake delivery; falls back to `busy` from older linked hosts. */
  runBusy?: boolean | undefined;
  archived?: boolean | undefined;
  failure: string | null;
  /** The newest run, which can still be queued behind `activeRunId`. */
  runId: string | null;
  activeRunId: string | null;
  updatedAt: number;
  /** The last reply of an ended run. Null while busy, or when the run said nothing. */
  latestAssistantText: string | null;
};
type Operation<A> = Effect.Effect<A, OrchestratorMcpFailure>;
export interface RemovedWorktree {
  readonly worktreePath: string;
  readonly sharedThreadIds: ReadonlyArray<ThreadId>;
}
export interface SwarmWorktreeCheck extends SwarmStranded {
  readonly ignoredFiles?: ReadonlyArray<string>;
  readonly ignoredTruncated?: boolean;
}
const stripWorktreeCheck = ({
  ignoredFiles: _ignoredFiles,
  ignoredTruncated: _ignoredTruncated,
  ...stranded
}: SwarmWorktreeCheck): SwarmStranded => stranded;
export interface Host {
  here: EnvironmentId;
  base: (
    scope: McpThreadInvocationScope,
    branch: string | undefined,
    startFromOrigin?: boolean,
  ) => Operation<Pick<Swarm, "projectId" | "baseBranch" | "baseCommit">>;
  launch: (
    scope: McpThreadInvocationScope | "user",
    swarm: Swarm,
    input: SwarmManage & { name: string; brief: string },
    from: SwarmPeer | undefined,
  ) => Operation<
    Pick<
      SwarmPeer,
      | "threadId"
      | "environmentId"
      | "model"
      | "providerInstanceId"
      | "options"
      | "branch"
      | "worktreePath"
    >
  >;
  snapshot: (s: Swarm, p: SwarmPeer) => Operation<Snapshot>;
  /** Unarchives a peer on its first wake after settlement and returns whether a run is busy. */
  prepareWake: (s: Swarm, p: SwarmPeer | undefined) => Operation<boolean>;
  /** The run a peer is in, or its newest one while idle. */
  activeRun: (s: Swarm, p: SwarmPeer) => Operation<string | null>;
  send: (
    s: Swarm,
    p: SwarmPeer | undefined,
    text: string,
    key: string,
    mode: "queue" | "steer",
  ) => Operation<void>;
  stop: (s: Swarm, p: SwarmPeer) => Operation<void>;
  inspect: (s: Swarm, p: SwarmPeer) => Operation<SwarmWorktreeCheck>;
  remove: (
    s: Swarm,
    p: SwarmPeer,
    force: boolean,
    removeSharedWorktrees?: boolean,
  ) => Operation<RemovedWorktree | void>;
  archive: (s: Swarm, p: SwarmPeer) => Operation<void>;
}
export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const dbFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Swarm storage operation failed.",
  });
const isFailure = Schema.is(OrchestratorMcpFailure);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeSwarm = Schema.decodeUnknownEffect(Schema.fromJsonString(Swarm));
const decodePeer = Schema.decodeUnknownEffect(Schema.fromJsonString(SwarmPeer));
const encodePeer = Schema.encodeEffect(Schema.fromJsonString(SwarmPeer));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(SwarmMessage));
export const SwarmReply = Schema.Struct({
  id: Schema.String,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});
export type SwarmReply = typeof SwarmReply.Type;
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(SwarmReply));
const decodeWake = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      key: Schema.String,
      text: Schema.String,
      through: Schema.Number,
      offset: Schema.Number,
    }),
  ),
);
type Row = { payload: string };
type PeerRow = Row & {
  activity: number;
  warned: number;
  last_failure: string | null;
  last_reported_run: string | null;
  worktree_removed: number;
  read_seq: number;
};
type Group = Row & { activity: number; warned: number };
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
// More operations than one swarm ever runs at once: settling takes them all to run alone.
const OPERATIONS = 1_000_000;
const unavailable = { status: "unavailable", input: 0, output: 0, total: 0 } as const;

export const makeEngine = Effect.fn("SwarmEngine.make")(function* (host: Host) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<{ swarmId: string | null }>();
  // Guards one swarm's stored state. Host calls can take minutes, so none runs under it.
  const states = yield* KeyedLock.make<string>();
  const lock =
    (id: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      states.withLock(id, effect);
  // Orders one recipient's snapshots, deliveries and stops across their host calls. Take it before
  // the swarm's lock, never while holding that.
  const recipients = yield* KeyedLock.make<string>();
  const recipient =
    (id: string, name: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      recipients.withLock(`${id}/${name}`, effect);
  const operations = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  // A gate lives while someone uses or awaits it, so finished swarms leave none behind.
  const operation = <A, E, R>(
    id: string,
    use: (gate: Semaphore.Semaphore) => Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = operations.get(id) ?? { gate: Semaphore.makeUnsafe(OPERATIONS), users: 0 };
        entry.users++;
        operations.set(id, entry);
        return entry;
      }),
      ({ gate }) => use(gate),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) operations.delete(id);
        }),
    );
  // Recipients a drain is delivering to, and whether another drain wanted them meanwhile.
  const delivering = new Map<string, { again: boolean; id: string; name: string }>();
  // Names whose thread is still launching and has no row yet, with their swarm.
  const joining = new Map<string, string>();
  // Only hold reports when a stalled peer can eventually release them.
  const held = (id: Statement.Fragment, readSeq: Statement.Fragment) => {
    const starting = [
      ...joining.values(),
      ...[...delivering.values()].flatMap((d) => (d.name === "coordinator" ? [] : [d.id])),
    ];
    return sql`(EXISTS (SELECT 1 FROM message_swarms g WHERE g.id=${id}
        AND json_extract(g.payload,'$.stallTimeoutSeconds')>0)
      AND (EXISTS (SELECT 1 FROM swarm_peers w
          WHERE w.swarm_id=${id} AND json_extract(w.payload,'$.state')='working' AND w.warned=0)
        OR ${id} IN (SELECT value FROM json_each(${encode(starting)})))
      AND NOT EXISTS (SELECT 1 FROM swarm_messages m WHERE m.swarm_id=${id} AND m.seq>${readSeq}
        AND (json_extract(m.payload,'$.kind') IN ('error','system')
          OR json_extract(m.payload,'$.author')='user')
        AND (EXISTS (SELECT 1 FROM json_each(m.payload,'$.wake') WHERE value='coordinator')
          OR EXISTS (SELECT 1 FROM json_each(m.payload,'$.steer') WHERE value='coordinator'))))`;
  };
  const notify = (id: string) => PubSub.publish(changes, { swarmId: id });
  const list = Effect.fn("Swarm.list")(function* (projectId: ProjectId | undefined) {
    // Without a live coordinator row, a swarm has nowhere to show in the UI.
    const rows = yield* sql<Row & { id: string }>`SELECT s.id, s.payload FROM message_swarms s
      JOIN orchestration_v2_projection_threads t ON t.thread_id=s.coordinator
      WHERE t.deleted_at IS NULL ${projectId ? sql`AND s.project_id=${projectId}` : sql``}
      ORDER BY s.rowid DESC`;
    const peers = Map.groupBy(
      yield* sql<{ swarmId: string } & SwarmSummary["peers"][number]>`SELECT
        swarm_id AS "swarmId", name, thread_id AS "threadId",
        json_extract(payload,'$.environmentId') AS "environmentId",
        json_extract(payload,'$.state') AS state FROM swarm_peers ORDER BY rowid`,
      (peer) => peer.swarmId,
    );
    return yield* Effect.forEach(rows, (row) =>
      decodeSwarm(row.payload).pipe(
        Effect.map((swarm): SwarmSummary => ({
          ...swarm,
          peers: (peers.get(row.id) ?? []).map(({ swarmId: _, ...peer }) => peer),
        })),
      ),
    );
  }, Effect.mapError(dbFailure));
  const load = Effect.fn("Swarm.load")(function* (id: string) {
    const [row] =
      yield* sql<Group>`SELECT payload,activity,warned FROM message_swarms WHERE id=${id}`.pipe(
        Effect.mapError(dbFailure),
      );
    if (!row) return yield* invalid("Unknown swarm.");
    return { swarm: yield* decodeSwarm(row.payload).pipe(Effect.mapError(dbFailure)), row };
  });
  const members = Effect.fn("Swarm.members")(function* (id: string) {
    const rows =
      yield* sql<PeerRow>`SELECT p.*,i.read_seq FROM swarm_peers p JOIN swarm_inbox i USING(swarm_id,name) WHERE swarm_id=${id} ORDER BY p.rowid`;
    return yield* Effect.forEach(rows, (row) =>
      decodePeer(row.payload).pipe(
        Effect.map((peer) => ({ peer: { ...peer, lastReadSeq: row.read_seq }, row })),
      ),
    );
  }, Effect.mapError(dbFailure));
  const member = Effect.fn("Swarm.member")(function* (id: string, name: string) {
    return (yield* members(id)).find((m) => m.peer.name === name);
  });
  const save = Effect.fn("Swarm.save")(function* (peer: SwarmPeer) {
    yield* sql`UPDATE swarm_peers SET payload=${yield* encodePeer(peer)} WHERE swarm_id=${peer.swarmId} AND name=${peer.name}`;
  }, Effect.mapError(dbFailure));
  const caller = Effect.fn("Swarm.caller")(function* (s: Swarm, actor: Actor) {
    if (actor === "user") return "user";
    if ("linked" in actor) {
      const p = actor.linked;
      if (
        s.swarmId !== p.swarmId ||
        !(yield* members(s.swarmId)).some(
          (m) => m.peer.threadId === p.threadId && m.peer.state !== "killed",
        )
      )
        return yield* invalid("Unknown linked member.");
      return p.name;
    }
    if (s.coordinatorThreadId === actor.thread.threadId) return "coordinator";
    const member = (yield* members(s.swarmId)).find(
      ({ peer }) =>
        peer.threadId === actor.thread.threadId &&
        peer.environmentId === actor.environmentId &&
        peer.state !== "killed",
    );
    if (!member) return yield* invalid("This thread is not a live member of this swarm.");
    return member.peer.name;
  });
  const latest = Effect.fn("Swarm.latest")(function* (id: string) {
    const [row] = yield* sql<{
      seq: number;
    }>`SELECT COALESCE(MAX(seq),0) AS seq FROM swarm_messages WHERE swarm_id=${id}`;
    return row!.seq;
  }, Effect.mapError(dbFailure));
  const details = Effect.fn("Swarm.details")(function* (
    id: string,
  ): Effect.fn.Return<SwarmDetails, OrchestratorMcpFailure> {
    const { swarm } = yield* load(id);
    const peers = (yield* members(id)).map((m) => m.peer);
    return { swarm, peers, tokens: totals(peers), latestSeq: yield* latest(id) };
  });
  const append = Effect.fn("Swarm.append")(
    function* (
      s: Swarm,
      input: Pick<SwarmMessage, "author" | "kind" | "text" | "attachments"> &
        Pick<SwarmPost, "wake" | "steer">,
      alert = false,
    ) {
      const id = s.swarmId;
      const live =
        input.wake?.length || input.steer?.length
          ? yield* sql<{ name: string }>`SELECT name FROM swarm_peers WHERE swarm_id=${id}
            AND json_extract(payload,'$.state')!='killed' ORDER BY rowid`
          : [];
      // The watchdog speaks under the coordinator's name but originates on the server.
      const sender = alert && input.kind === "system" ? undefined : input.author;
      const message = {
        ...input,
        mentions: mentions(input.text),
        ...resolveDelivery(
          live.map((p) => p.name),
          sender,
          input.wake,
          input.steer,
        ),
        swarmId: id,
        id: yield* random.uuidV4(),
        createdAt: yield* now,
        seq: (yield* latest(id)) + 1,
      } satisfies SwarmMessage;
      yield* sql`INSERT INTO swarm_messages VALUES (${id},${message.seq},${message.id},${encode(message)})`;
      if (!alert)
        yield* sql`UPDATE message_swarms SET activity=${yield* Clock.currentTimeMillis},warned=0 WHERE id=${id}`;
      if (message.wake.length || message.steer.length) {
        yield* sql`UPDATE swarm_inbox SET pending=${message.seq},
          steer_seq=CASE WHEN name IN (SELECT value FROM json_each(${encode(message.steer)}))
            THEN ${message.seq} ELSE steer_seq END
          WHERE swarm_id=${id} AND name IN (SELECT value FROM json_each(${encode([...message.wake, ...message.steer])}))`;
      }
      return message;
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dbFailure)),
  );
  const page = Effect.fn("Swarm.page")(function* ({
    swarmId,
    afterSeq = 0,
    limit = 50,
  }: SwarmRead) {
    const rows =
      yield* sql<Row>`SELECT payload FROM swarm_messages WHERE swarm_id=${swarmId} AND seq>${afterSeq} ORDER BY seq LIMIT ${limit}`;
    const messages = yield* Effect.forEach(rows, (row) => decodeMessage(row.payload));
    const nextSeq = messages.at(-1)?.seq ?? afterSeq;
    return { messages, nextSeq, hasMore: (yield* latest(swarmId)) > nextSeq };
  }, Effect.mapError(dbFailure));
  const readBoard = Effect.fn("Swarm.readBoard")(function* (
    s: Swarm,
    actor: Actor,
    input: SwarmRead,
  ) {
    const name = yield* caller(s, actor);
    const [row] = yield* sql<{
      read_seq: number;
    }>`SELECT read_seq FROM swarm_inbox WHERE swarm_id=${input.swarmId} AND name=${name}`.pipe(
      Effect.mapError(dbFailure),
    );
    const result = yield* page({ ...input, afterSeq: input.afterSeq ?? row?.read_seq ?? 0 });
    if (row && result.messages.length && result.nextSeq > row.read_seq) {
      yield* sql`UPDATE swarm_inbox SET read_seq=${result.nextSeq},wake_offset=0,outgoing=NULL,retry_at=0,
          steer_seq=CASE WHEN steer_seq<=${result.nextSeq} THEN 0 ELSE steer_seq END,
          pending=CASE WHEN pending<=${result.nextSeq} THEN 0 ELSE pending END
          WHERE swarm_id=${input.swarmId} AND name=${name}`.pipe(Effect.mapError(dbFailure));
    }
    return result;
  });
  const read = Effect.fn("Swarm.read")(
    function* (actor: Actor, input: SwarmRead) {
      const { swarm } = yield* load(input.swarmId);
      const result = yield* readBoard(swarm, actor, input);
      if (result.messages.length) yield* notify(input.swarmId);
      return result;
    },
    (effect, _, input) => lock(input.swarmId)(effect),
  );
  const report = Effect.fn("Swarm.report")(
    function* (s: Swarm, p: SwarmPeer, error: string, runId: string | null) {
      const targets = alerts(p);
      yield* save({ ...p, state: "error", lastError: error });
      yield* sql`UPDATE swarm_peers SET last_failure=${runId} WHERE thread_id=${p.threadId}`;
      yield* append(s, {
        author: p.name,
        wake: targets,
        kind: "error",
        text: `${targets.map((t) => "@" + t).join(" ")} ${p.name} failed on ${p.providerInstanceId} (${p.model}, ${p.environmentId}): ${error}`,
      });
    },
    (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dbFailure)),
  );
  // Reads the wake a recipient is due, or null when it has none to send now. `busy` is undefined
  // when the recipient could not be asked.
  const prepare = Effect.fn("Swarm.prepare")(function* (
    id: string,
    name: string,
    busy: boolean | undefined,
  ) {
    const [row] = yield* sql<{
      read_seq: number;
      pending: number;
      steer_seq: number;
      wake_offset: number;
      retry_at: number;
      outgoing: string | null;
    }>`SELECT read_seq, pending, steer_seq, wake_offset, retry_at, outgoing FROM swarm_inbox
       WHERE swarm_id=${id} AND name=${name} AND pending>read_seq
         AND retry_at<=${yield* Clock.currentTimeMillis}`;
    if (!row) return null;
    const steering = row.steer_seq > row.read_seq;
    if (busy && !steering) return null;
    const send = { mode: steering && busy ? "steer" : "queue", retry: row.retry_at !== 0 } as const;
    // Keep the command id and exact excerpt together across uncertain transport outcomes.
    if (row.outgoing !== null)
      return { ...send, replayed: true, ...(yield* decodeWake(row.outgoing)) };
    if (name === "coordinator" && !steering) {
      const [hold] = yield* sql`SELECT 1 WHERE ${held(sql`${id}`, sql`${row.read_seq}`)}`;
      if (hold) return null;
    }
    const delta = yield* page({ swarmId: id, afterSeq: row.read_seq });
    // A retried or paged steer must leave later wakes for the end of the turn.
    const midTurn = steering && busy !== false;
    const rows = midTurn ? delta.messages.filter((m) => m.seq <= row.steer_seq) : delta.messages;
    const more = midTurn ? delta.nextSeq < row.steer_seq : delta.hasMore;
    const wake = {
      ...wakeText(id, name, rows, more, row.wake_offset),
      key: `swarm:${id}:${name}:${row.pending}:${row.read_seq}:${row.wake_offset}`,
    };
    yield* sql`UPDATE swarm_inbox SET outgoing=${encode(wake)} WHERE swarm_id=${id} AND name=${name}`;
    return { ...send, replayed: false, ...wake };
  }, Effect.mapError(dbFailure));
  // The caller holds the recipient, so nothing else moves it while the message is on its way.
  const deliver = Effect.fn("Swarm.deliver")(function* (id: string, name: string) {
    const { swarm: s } = yield* load(id);
    if (s.status === "settled") return false;
    const p = name === "coordinator" ? undefined : (yield* member(id, name))?.peer;
    if (name !== "coordinator" && (!p || p.state === "killed")) return false;
    const busy = yield* host.prepareWake(s, p).pipe(Effect.result);
    const wake = yield* lock(id)(
      prepare(id, name, busy._tag === "Failure" ? undefined : busy.success),
    );
    if (!wake) return false;
    const outcome =
      busy._tag === "Failure"
        ? busy
        : yield* host.send(s, p, wake.text, wake.key, wake.mode).pipe(Effect.result);
    if (outcome._tag === "Failure") {
      yield* lock(id)(
        Effect.gen(function* () {
          yield* sql`UPDATE swarm_inbox SET retry_at=${(yield* Clock.currentTimeMillis) + 10_000}
            WHERE swarm_id=${id} AND name=${name} AND outgoing IS NOT NULL`.pipe(
            Effect.mapError(dbFailure),
          );
          // Only the first failure belongs on the board. A delivery error is not new activity.
          if (wake.retry) return;
          if (p) yield* report(s, p, outcome.failure.message, null);
          else
            yield* append(
              s,
              { kind: "error", author: "coordinator", text: outcome.failure.message },
              true,
            );
        }),
      );
      return true;
    }
    const { through, offset } = wake;
    yield* lock(id)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (p) {
              yield* save({ ...p, state: "working", lastError: null });
              yield* sql`UPDATE swarm_peers SET activity=${yield* Clock.currentTimeMillis},warned=0 WHERE thread_id=${p.threadId}`;
            }
            // A recipient that read past this while it was on its way keeps its own cursor.
            yield* sql`UPDATE swarm_inbox SET pending=CASE WHEN pending<=${through} THEN 0 ELSE pending END,
              steer_seq=CASE WHEN steer_seq<=${through} THEN 0 ELSE steer_seq END,
              read_seq=${through},wake_offset=${offset},outgoing=NULL,retry_at=0
              WHERE swarm_id=${id} AND name=${name} AND read_seq<=${through}`;
          }),
        )
        .pipe(Effect.mapError(dbFailure)),
    );
    // Any persisted outgoing wake can replay a run that already ended, so confirm its real state.
    if (p && wake.replayed)
      yield* refresh(s, name).pipe(
        Effect.ignore({ log: "Debug", message: "Swarm post-retry refresh skipped." }),
      );
    return true;
  });
  const drain = Effect.fn("Swarm.drain")(function* (id: string) {
    const attempted = new Set<string>();
    let changed = false;
    // A dispatch failure can itself enqueue a wake for another recipient. The coordinator comes
    // last, so peers this starts already count as working.
    while (true) {
      const due = yield* sql<{ name: string }>`SELECT name FROM swarm_inbox
        WHERE swarm_id=${id} AND pending>read_seq AND retry_at<=${yield* Clock.currentTimeMillis}
        ORDER BY name='coordinator', rowid`.pipe(Effect.mapError(dbFailure));
      const next = due.find((row) => !attempted.has(row.name));
      if (!next) break;
      attempted.add(next.name);
      const key = `${id}/${next.name}`;
      const delivered = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const underway = delivering.get(key);
          // Its own drain looks again when it lands, so a slow recipient holds up no other sender.
          if (underway) {
            underway.again = true;
            return null;
          }
          const flight = { again: false, id, name: next.name };
          delivering.set(key, flight);
          return flight;
        }),
        (flight) =>
          flight === null
            ? Effect.succeedSome(false)
            : // Settling wakes nobody. If it leaves the swarm active, the next tick delivers.
              operation(id, (gate) =>
                gate.withPermitsIfAvailable(1)(recipient(id, next.name)(deliver(id, next.name))),
              ),
        (flight) =>
          Effect.sync(() => {
            if (flight === null) return;
            if (delivering.get(key) === flight) delivering.delete(key);
            if (flight.again) attempted.delete(next.name);
          }),
      );
      if (Option.isNone(delivered)) break;
      changed ||= delivered.value;
    }
    if (changed) yield* notify(id);
  });
  // The run a peer is posting from, which then needs no automatic report when it ends.
  const postingRun = Effect.fn("Swarm.postingRun")(function* (s: Swarm, actor: Actor) {
    if (actor === "user") return null;
    const threadId = "linked" in actor ? actor.linked.threadId : actor.thread.threadId;
    const author = (yield* members(s.swarmId)).find((m) => m.peer.threadId === threadId)?.peer;
    if (!author || author.state === "killed") return null;
    // Unknown is safe: the run's reply then reaches the board as well.
    return yield* host.activeRun(s, author).pipe(Effect.orElseSucceed(() => null));
  });
  // Its archived peers come back on their first wake. Runs inside the caller's transaction.
  const activate = Effect.fn("Swarm.activate")(function* (swarm: Swarm) {
    const active: Swarm = { ...swarm, status: "active", settledAt: null };
    const id = swarm.swarmId;
    yield* sql`UPDATE message_swarms SET status='active',payload=${encode(active)} WHERE id=${id}`;
    // New turns restore their checkouts. The next settle must inspect them again.
    yield* sql`UPDATE swarm_peers SET activity=${yield* Clock.currentTimeMillis},warned=0,worktree_removed=0 WHERE swarm_id=${id}`;
    // Keep unread history and linked replies, but never replay pre-settlement deliveries.
    yield* sql`UPDATE swarm_inbox SET pending=0,steer_seq=0,outgoing=NULL,retry_at=0 WHERE swarm_id=${id}`;
  });
  // The caller holds an operation permit, so no settle runs meanwhile.
  const reopen = Effect.fn("Swarm.reopen")(function* (id: string, actor: Actor) {
    const reopened = yield* lock(id)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const { swarm } = yield* load(id);
            const who = yield* caller(swarm, actor);
            if (swarm.status === "active") return false;
            yield* activate(swarm);
            yield* append(swarm, { author: who, kind: "system", text: "Unsettled." });
            return true;
          }),
        )
        .pipe(Effect.mapError((error) => (isFailure(error) ? error : dbFailure()))),
    );
    if (reopened) yield* notify(id);
  });
  const recordPost = Effect.fn("Swarm.recordPost")(function* (
    swarm: Swarm,
    actor: Actor,
    input: SwarmPost,
    runId: string | null,
  ) {
    const author = yield* caller(swarm, actor);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (swarm.status === "settled") yield* activate(swarm);
          if (runId !== null)
            yield* sql`UPDATE swarm_peers SET last_reported_run=${runId} WHERE swarm_id=${swarm.swarmId} AND name=${author}`;
          return yield* append(swarm, {
            author,
            kind: "message",
            text: input.text,
            wake: input.wake,
            steer: input.steer,
            attachments: input.attachments,
          });
        }),
      )
      .pipe(Effect.mapError((error) => (isFailure(error) ? error : dbFailure())));
  });
  const post = Effect.fn("Swarm.post")(function* (actor: Actor, input: SwarmPost) {
    const id = input.swarmId;
    // Wait out an in-flight settle so a post never succeeds with a wake that settle drops.
    const message = yield* operation(id, (gate) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          const runId = yield* postingRun((yield* load(id)).swarm, actor);
          return yield* lock(id)(
            Effect.gen(function* () {
              return yield* recordPost((yield* load(id)).swarm, actor, input, runId);
            }),
          );
        }),
      ),
    );
    // Waking its recipients can take seconds, and whoever watches should see the message meanwhile.
    yield* notify(id);
    yield* drain(id);
    return message;
  });

  // A link offers only its oldest request until the matching reply reaches it.
  const lastReply = Effect.fn("Swarm.lastReply")(function* (peer: SwarmPeer) {
    const [row] = yield* sql<{
      linked_reply: string | null;
    }>`SELECT linked_reply FROM swarm_inbox WHERE swarm_id=${peer.swarmId} AND name=${peer.name}`;
    return row?.linked_reply ? yield* decodeReply(row.linked_reply) : undefined;
  }, Effect.mapError(dbFailure));
  const acknowledge = Effect.fn("Swarm.acknowledge")(function* (peer: SwarmPeer, id: string) {
    yield* sql`UPDATE swarm_inbox SET linked_reply=NULL WHERE swarm_id=${peer.swarmId} AND name=${peer.name} AND json_extract(linked_reply,'$.id')=${id}`;
  }, Effect.mapError(dbFailure));
  const linkedRequest = Effect.fn("Swarm.linkedRequest")(function* (
    peer: SwarmPeer,
    { id, command }: SwarmRequest,
  ): Effect.fn.Return<SwarmReply, OrchestratorMcpFailure> {
    const actor = { linked: peer };
    // A replay is answered before asking the peer's machine for its run.
    const answered = yield* lock(peer.swarmId)(lastReply(peer));
    if (answered?.id === id) return answered;
    const handle = Effect.gen(function* () {
      const runId =
        command.type === "post"
          ? yield* postingRun((yield* load(peer.swarmId)).swarm, actor)
          : null;
      return yield* lock(peer.swarmId)(
        Effect.gen(function* () {
          const previous = yield* lastReply(peer);
          if (previous?.id === id) return { reply: previous, replayed: true };
          const { swarm } = yield* load(peer.swarmId);
          const process = Effect.gen(function* () {
            if (command.input.swarmId !== swarm.swarmId)
              return yield* invalid("Unknown linked member.");
            if (command.type === "post")
              return yield* recordPost(swarm, actor, command.input, runId);
            if (command.type === "read") return yield* readBoard(swarm, actor, command.input);
            yield* caller(swarm, actor);
            return yield* details(swarm.swarmId);
          });
          // The cursor or board write and its response must survive an owner restart together.
          const reply = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const result = yield* Effect.result(sql.withTransaction(process));
                const response: SwarmReply =
                  result._tag === "Failure"
                    ? { id, error: result.failure.message }
                    : { id, result: result.success };
                yield* sql`UPDATE swarm_inbox SET linked_reply=${encode(response)} WHERE swarm_id=${peer.swarmId} AND name=${peer.name}`;
                return response;
              }),
            )
            .pipe(Effect.mapError(dbFailure));
          return { reply, replayed: false };
        }),
      );
    });
    const answer =
      command.type === "post"
        ? yield* operation(peer.swarmId, (gate) => gate.withPermits(1)(handle))
        : yield* handle;
    if (!answer.replayed && answer.reply.error === undefined && command.type !== "status") {
      yield* notify(peer.swarmId);
      if (command.type === "post") yield* drain(peer.swarmId);
    }
    return answer.reply;
  });

  // The caller holds the peer as a recipient, so its snapshots are stored in the order taken.
  const refresh = Effect.fn("Swarm.refresh")(function* (s: Swarm, name: string) {
    const id = s.swarmId;
    const before = yield* member(id, name);
    if (!before) return;
    const info = yield* host.snapshot(s, before.peer);
    yield* lock(id)(
      Effect.gen(function* () {
        // The snapshot can outlast a settle, whose summary is the board's last word.
        if ((yield* load(id)).swarm.status === "settled") return;
        const current = yield* member(id, name);
        if (!current) return;
        const { peer, row } = current;
        const { worktreePath, branch, tokens, quota, busy, failure, runId, updatedAt } = info;
        const changed = {
          ...peer,
          // A thread that is gone reports none, and what it spent still counts.
          tokens: tokens.status === "unavailable" ? peer.tokens : tokens,
          quota,
          worktreePath: row.worktree_removed ? null : (peer.worktreePath ?? worktreePath),
          branch: peer.branch ?? branch,
        };
        if (updatedAt > row.activity)
          yield* sql`UPDATE swarm_peers SET activity=${updatedAt},warned=0 WHERE thread_id=${peer.threadId}`.pipe(
            Effect.mapError(dbFailure),
          );
        if (peer.state !== "killed" && failure && runId !== row.last_failure)
          return yield* report(s, changed, failure, runId);
        const state =
          peer.state === "killed"
            ? "killed"
            : busy
              ? "working"
              : failure || peer.state === "error"
                ? "error"
                : "waiting";
        const next: SwarmPeer = {
          ...changed,
          state,
          lastError: state === "error" ? (peer.lastError ?? failure) : null,
        };
        const text = info.latestAssistantText?.trim();
        // Peers idle since before runs were tracked stay quiet until their next one.
        const tracked = row.last_reported_run !== null || peer.state === "working";
        if (busy || failure || state === "killed" || !runId || !text || !tracked)
          return yield* save(next);
        if (runId === row.last_reported_run) return yield* save(next);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* save(next);
              yield* sql`UPDATE swarm_peers SET last_reported_run=${runId} WHERE thread_id=${peer.threadId}`;
              yield* append(s, { author: name, kind: "message", wake: ["coordinator"], text });
            }),
          )
          .pipe(Effect.mapError(dbFailure));
      }),
    );
  });
  const reconcile = Effect.fn("Swarm.reconcile")(function* (
    id: string,
    threadId: ThreadId | undefined,
  ) {
    const { swarm } = yield* load(id);
    if (swarm.status === "settled") return;
    for (const { peer } of yield* members(id)) {
      if (threadId && peer.threadId !== threadId) continue;
      yield* recipient(id, peer.name)(refresh(swarm, peer.name));
    }
    yield* notify(id);
    yield* drain(id);
  });
  const checkStall = Effect.fn("Swarm.checkStall")(
    function* (id: string) {
      const { swarm: s, row: group } = yield* load(id);
      const timeout = s.stallTimeoutSeconds;
      if (s.status === "settled" || !timeout) return false;
      const time = yield* Clock.currentTimeMillis;
      const working = (yield* members(id)).filter((m) => m.peer.state === "working");
      const stalled = (row: { activity: number; warned: number }) =>
        !row.warned && time - row.activity >= timeout * 1000;
      const warn = Effect.fn("Swarm.warn")(
        function* (activity: number, p?: SwarmPeer) {
          const targets = p ? alerts(p) : ["coordinator"];
          const detail = p
            ? `${p.name} is working without new run activity`
            : "No peers are working and the board has been quiet";
          yield* append(
            s,
            {
              kind: "system",
              author: "coordinator",
              wake: targets,
              text: `${targets.map((t) => "@" + t).join(" ")} ${detail} for ${Math.floor((time - activity) / 1000)} seconds. stallTimeoutSeconds=${timeout}. 0 disables stall alerts.`,
            },
            true,
          );
          if (p) yield* sql`UPDATE swarm_peers SET warned=1 WHERE thread_id=${p.threadId}`;
          else yield* sql`UPDATE message_swarms SET warned=1 WHERE id=${id}`;
        },
        (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dbFailure)),
      );
      const hung = working.filter((m) => stalled(m.row));
      if (!working.length && stalled(group)) yield* warn(group.activity);
      else if (!hung.length) return false;
      for (const { peer, row } of hung) yield* warn(row.activity, peer);
      return true;
    },
    (effect, id) => lock(id)(effect),
  );
  const tracked = Effect.fn("Swarm.tracked")(function* () {
    return yield* sql<{
      id: string;
      status: Swarm["status"];
    }>`SELECT s.id,s.status FROM message_swarms s
      JOIN orchestration_v2_projection_threads t ON t.thread_id=s.coordinator
      WHERE t.deleted_at IS NULL AND (s.status='active' OR EXISTS (
        SELECT 1 FROM swarm_peers p WHERE p.swarm_id=s.id AND json_valid(p.payload)
          AND json_extract(p.payload,'$.environmentId')<>${host.here}
          AND json_extract(p.payload,'$.state')<>'killed'))`;
  }, Effect.mapError(dbFailure));
  const activity = Effect.fn("Swarm.activity")(function* (threadId: ThreadId, at: number) {
    yield* sql`UPDATE swarm_peers SET activity=${at},warned=0 WHERE thread_id=${threadId} AND activity<${at}`;
  }, Effect.mapError(dbFailure));
  const tick = Effect.fn("Swarm.tick")(function* (skip?: ReadonlySet<string>) {
    const time = yield* Clock.currentTimeMillis;
    const ready = yield* sql<{ id: string }>`
      SELECT DISTINCT i.swarm_id AS id FROM swarm_inbox i
      JOIN message_swarms s ON s.id=i.swarm_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id=s.coordinator
      LEFT JOIN swarm_peers p ON p.swarm_id=i.swarm_id AND p.name=i.name
      WHERE s.status='active' AND t.deleted_at IS NULL AND i.pending>i.read_seq AND i.retry_at<=${time}
        AND ((p.name IS NULL AND (i.steer_seq>i.read_seq OR i.outgoing IS NOT NULL
            OR NOT ${held(sql.literal("i.swarm_id"), sql.literal("i.read_seq"))}))
          OR json_extract(p.payload,'$.state') IN ('waiting','error')
          OR (i.steer_seq>i.read_seq AND json_extract(p.payload,'$.state')='working'))`.pipe(
      Effect.mapError(dbFailure),
    );
    for (const { id } of ready) {
      if (skip?.has(id)) continue;
      yield* drain(id).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Swarm tick failed to drain swarm; skipping").pipe(
            Effect.annotateLogs({ swarmId: id, cause: Cause.pretty(cause) }),
          ),
        ),
      );
    }
    const due = yield* sql<{ id: string }>`
      SELECT s.id FROM message_swarms AS s
      JOIN orchestration_v2_projection_threads t ON t.thread_id=s.coordinator
      WHERE s.status='active' AND t.deleted_at IS NULL AND json_extract(s.payload,'$.stallTimeoutSeconds')>0
        AND (
          (s.warned=0 AND s.activity+1000*json_extract(s.payload,'$.stallTimeoutSeconds')<=${time}
            AND NOT EXISTS (SELECT 1 FROM swarm_peers p WHERE p.swarm_id=s.id AND json_extract(p.payload,'$.state')='working'))
          OR EXISTS (SELECT 1 FROM swarm_peers p WHERE p.swarm_id=s.id AND p.warned=0
            AND json_extract(p.payload,'$.state')='working'
            AND p.activity+1000*json_extract(s.payload,'$.stallTimeoutSeconds')<=${time})
        )`.pipe(Effect.mapError(dbFailure));
    for (const { id } of due) {
      if (skip?.has(id)) continue;
      yield* Effect.gen(function* () {
        if (!(yield* checkStall(id))) return;
        yield* notify(id);
        yield* drain(id);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Swarm tick failed stall check; skipping").pipe(
            Effect.annotateLogs({ swarmId: id, cause: Cause.pretty(cause) }),
          ),
        ),
      );
    }
  });
  const create = Effect.fn("Swarm.create")(function* (
    scope: McpThreadInvocationScope,
    input: SwarmManage,
  ) {
    if (!input.title) return yield* invalid("Create requires title.");
    const base = yield* host.base(scope, input.baseBranch, input.startFromOrigin);
    const id = yield* random.uuidV4();
    const s: Swarm = {
      ...base,
      swarmId: id,
      coordinatorThreadId: scope.thread.threadId,
      title: input.title,
      goal: input.goal,
      status: "active",
      createdAt: yield* now,
      settledAt: null,
      stallTimeoutSeconds: input.stallTimeoutSeconds ?? 600,
    };
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO message_swarms(id,project_id,coordinator,status,payload,activity) VALUES (${id},${s.projectId},${s.coordinatorThreadId},'active',${encode(s)},${yield* Clock.currentTimeMillis})`;
          yield* sql`INSERT INTO swarm_inbox(swarm_id,name) VALUES (${id},'coordinator')`;
        }),
      )
      .pipe(Effect.mapError(dbFailure));
    return id;
  });
  const authorize = Effect.fn("Swarm.authorize")(function* (
    id: string,
    actor: Actor,
    action: SwarmManage["action"],
  ) {
    const { swarm: s } = yield* load(id);
    const who = yield* caller(s, actor);
    if (action !== "add" && who !== "user" && who !== "coordinator")
      return yield* invalid("Only the coordinator or user controls this swarm.");
    return { s, who, roster: yield* members(id) };
  });
  const configure = Effect.fn("Swarm.configure")(function* (s: Swarm, stallTimeoutSeconds: number) {
    yield* sql`UPDATE message_swarms SET payload=${encode({ ...s, stallTimeoutSeconds })},warned=0,activity=${yield* Clock.currentTimeMillis} WHERE id=${s.swarmId}`;
    yield* sql`UPDATE swarm_peers SET warned=0,activity=${yield* Clock.currentTimeMillis} WHERE swarm_id=${s.swarmId}`;
  }, Effect.mapError(dbFailure));
  const reserve = Effect.fn("Swarm.reserve")(function* (
    id: string,
    actor: Actor,
    input: SwarmManage,
  ) {
    const { name, brief, workspace = "inherit", inheritFrom } = input;
    const claim = `${id}/${name}`;
    const { s, who, roster } = yield* authorize(id, actor, "add");
    if (
      (actor !== "user" && "linked" in actor) ||
      !name ||
      !brief ||
      joining.has(claim) ||
      roster.some((m) => m.peer.name === name)
    )
      return yield* invalid("Add requires a unique name and brief.");
    const from = roster.find((m) => m.peer.name === inheritFrom)?.peer;
    if (inheritFrom && (!from || workspace !== "inherit"))
      return yield* invalid("inheritFrom requires an existing peer and workspace inherit.");
    joining.set(claim, id);
    return {
      s,
      who,
      from,
      scope: actor,
      task: { ...input, name, brief, workspace },
      workspace,
      claim,
    };
  });
  const add = (id: string, actor: Actor, input: SwarmManage) =>
    Effect.acquireUseRelease(
      lock(id)(reserve(id, actor, input)),
      Effect.fnUntraced(function* (claim) {
        const { s, from } = claim;
        if (s.status === "active") return yield* join(claim);
        yield* reopen(id, actor);
        if (!from) return yield* join(claim);
        // Settling dropped the path of the checkout to share. Its thread still knows it.
        yield* recipient(id, from.name)(refresh(s, from.name));
        yield* join({ ...claim, from: (yield* member(id, from.name))?.peer ?? from });
      }),
      ({ claim }) => Effect.sync(() => joining.delete(claim)),
    );
  const join = Effect.fn("Swarm.join")(
    function* ({
      s,
      who,
      from,
      scope,
      task,
      workspace,
    }: Effect.Success<ReturnType<typeof reserve>>) {
      const id = s.swarmId;
      const launched = yield* host.launch(scope, s, task, from);
      const joined: SwarmPeer = {
        ...launched,
        swarmId: id,
        name: task.name,
        brief: task.brief,
        workspaceMode: workspace,
        spawnedBy: who,
        state: "working",
        lastError: null,
        lastReadSeq: 0,
        joinedAt: yield* now,
        killedAt: null,
        tokens: unavailable,
        quota: null,
      };
      yield* lock(id)(
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO swarm_peers(swarm_id,name,thread_id,payload,activity) VALUES (${id},${joined.name},${joined.threadId},${yield* encodePeer(joined)},${yield* Clock.currentTimeMillis})`;
              yield* sql`INSERT INTO swarm_inbox(swarm_id,name) VALUES (${id},${joined.name})`;
              yield* append(s, {
                author: who,
                kind: "system",
                text: `${joined.name} joined using ${joined.providerInstanceId} (${joined.model}).`,
              });
            }),
          )
          .pipe(Effect.mapError(dbFailure)),
      );
      yield* notify(id);
    },
    // Once a hidden peer thread launches, it must reach the roster so settle and the UI can see it.
    Effect.uninterruptible,
  );
  // Recovers a committed local peer thread if the server stopped between launch and roster insert.
  const adopt = Effect.fn("Swarm.adopt")(function* (
    id: string,
    peer: Pick<
      SwarmPeer,
      | "threadId"
      | "environmentId"
      | "name"
      | "model"
      | "providerInstanceId"
      | "options"
      | "branch"
      | "worktreePath"
      | "workspaceMode"
    >,
  ) {
    const added = yield* operation(id, (gate) =>
      gate.withPermits(1)(
        lock(id)(
          Effect.gen(function* () {
            const { swarm } = yield* load(id);
            if (swarm.status === "settled" || joining.has(`${id}/${peer.name}`)) return false;
            const roster = yield* members(id);
            if (roster.some((m) => m.peer.threadId === peer.threadId || m.peer.name === peer.name))
              return false;
            const joined: SwarmPeer = {
              ...peer,
              swarmId: id,
              brief: "Recovered after restart.",
              spawnedBy: "coordinator",
              state: "working",
              lastError: null,
              lastReadSeq: 0,
              joinedAt: yield* now,
              killedAt: null,
              tokens: unavailable,
              quota: null,
            };
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`INSERT OR IGNORE INTO swarm_peers(swarm_id,name,thread_id,payload,activity) VALUES (${id},${joined.name},${joined.threadId},${yield* encodePeer(joined)},${yield* Clock.currentTimeMillis})`;
                  yield* sql`INSERT OR IGNORE INTO swarm_inbox(swarm_id,name) VALUES (${id},${joined.name})`;
                }),
              )
              .pipe(Effect.mapError(dbFailure));
            return true;
          }),
        ),
      ),
    );
    if (added) yield* notify(id);
    return added;
  });
  const kill = Effect.fn("Swarm.kill")(function* (id: string, actor: Actor, name: string) {
    const { s, who, roster } = yield* authorize(id, actor, "kill");
    const entry = roster.find((m) => m.peer.name === name);
    const peer = entry?.peer;
    if (!peer || !entry) return yield* invalid("Unknown peer.");
    if (peer.state === "killed") return;
    yield* host.stop(s, peer);
    const stoppedAt = yield* now;
    const stopped = yield* lock(id)(
      Effect.gen(function* () {
        const current = yield* member(id, name);
        if (!current) return null;
        const killed: SwarmPeer = { ...current.peer, state: "killed", killedAt: stoppedAt };
        yield* save(killed);
        return { peer: killed, row: current.row };
      }),
    );
    if (!stopped) return;
    let note = `${name} was stopped.`;
    const worktreePath = stopped.peer.worktreePath;
    const retained = (reason: string) =>
      `${name} was stopped. Worktree retained (${reason}): ${worktreePath}.`;
    if (
      stopped.peer.workspaceMode === "worktree" &&
      worktreePath &&
      !stopped.row.worktree_removed
    ) {
      const isShared = () =>
        lock(id)(
          members(id).pipe(
            Effect.map((current) =>
              current.some(
                (m) =>
                  m.peer.name !== name &&
                  m.peer.state !== "killed" &&
                  m.peer.worktreePath === worktreePath,
              ),
            ),
          ),
        );
      if (yield* isShared()) {
        note = retained("shared with another peer");
      } else {
        const check = yield* host.inspect(s, stopped.peer).pipe(Effect.result);
        if (check._tag === "Failure") {
          note = retained(`inspect failed: ${check.failure.message}`);
        } else if (check.success.working || check.success.dirty || check.success.unmerged) {
          const dirtyReason = check.success.ignoredTruncated
            ? "dirty (ignored files could not all be listed)"
            : check.success.ignoredFiles && check.success.ignoredFiles.length > 0
              ? `dirty (ignored files: ${check.success.ignoredFiles.join(", ")})`
              : "dirty";
          const reasons = [
            ...(check.success.working ? ["working"] : []),
            ...(check.success.dirty ? [dirtyReason] : []),
            ...(check.success.unmerged ? ["unmerged"] : []),
          ].join(", ");
          note = retained(reasons);
        } else if (yield* isShared()) {
          note = retained("shared with another peer");
        } else {
          const remove = host.remove(s, stopped.peer, false);
          const attempt =
            check.success.worktreePath === null
              ? remove.pipe(Effect.ignore({ log: "Debug" }))
              : remove;
          const removed = yield* attempt.pipe(Effect.result);
          if (removed._tag === "Failure") {
            note = retained(`remove failed: ${removed.failure.message}`);
          } else {
            yield* lock(id)(
              Effect.gen(function* () {
                const current = yield* member(id, name);
                if (!current) return;
                const payload = yield* encodePeer({ ...current.peer, worktreePath: null });
                yield* sql`UPDATE swarm_peers SET worktree_removed=1,payload=${payload}
                  WHERE swarm_id=${id} AND name=${name}`;
              }).pipe(Effect.mapError(dbFailure)),
            );
            note = `${name} was stopped. Worktree removed.`;
          }
        }
      }
    }
    yield* lock(id)(append(s, { author: who, kind: "system", text: note }));
  });
  const settle = Effect.fn("Swarm.settle")(function* (
    id: string,
    actor: Actor,
    force: boolean,
    removeSharedWorktrees = false,
  ) {
    const { s, who, roster } = yield* authorize(id, actor, "settle");
    if (s.status === "settled") return {};
    const stranded: SwarmWorktreeCheck[] = [];
    const missing = new Set<string>();
    for (const { peer: p, row } of roster) {
      if (row.worktree_removed) continue;
      yield* recipient(id, p.name)(refresh(s, p.name));
      const check = yield* host.inspect(s, p);
      if (check.worktreePath === null) missing.add(p.name);
      if (check.dirty || check.unmerged || check.working) stranded.push(check);
    }
    if (stranded.length && !force) {
      const ignoredDetails = stranded.flatMap((entry) =>
        entry.ignoredTruncated
          ? [`${entry.name} (ignored files could not all be listed)`]
          : entry.ignoredFiles && entry.ignoredFiles.length > 0
            ? [`${entry.name} (${entry.ignoredFiles.join(", ")})`]
            : [],
      );
      return {
        stranded: stranded.map(stripWorktreeCheck),
        notice:
          ignoredDetails.length > 0
            ? `All worktrees retained. Ignored files: ${ignoredDetails.join("; ")}. ` +
              "force: true stops working peers and deletes dirty worktrees " +
              "(worktrees used by other active threads remain retained unless " +
              "removeSharedWorktrees: true is also passed). Unmerged local branches remain."
            : "All worktrees retained. force: true stops working peers and deletes dirty worktrees " +
              "(worktrees used by other active threads remain retained unless " +
              "removeSharedWorktrees: true is also passed). Unmerged local branches remain.",
      };
    }
    const summary = yield* details(id);
    // Each write starts from the stored peer, because its turn can end while the host works.
    const update = (name: string, effect: (peer: SwarmPeer) => Operation<void>) =>
      recipient(
        id,
        name,
      )(
        Effect.gen(function* () {
          const current = yield* member(id, name);
          if (current) yield* effect(current.peer);
        }),
      );
    for (const { name } of summary.peers) {
      if (stranded.some((v) => v.name === name && v.working))
        yield* update(name, (p) =>
          Effect.gen(function* () {
            yield* host.stop(s, p);
            yield* lock(id)(save({ ...p, state: "killed", killedAt: yield* now }));
          }),
        );
    }
    const removalNotes: Array<string> = [];
    for (const { peer: p, row } of yield* members(id)) {
      if (p.workspaceMode !== "worktree" || row.worktree_removed) continue;
      const removed =
        p.worktreePath && !missing.has(p.name)
          ? yield* host.remove(s, p, force, removeSharedWorktrees)
          : // Nothing is checked out, but a merged branch can be left behind.
            yield* host
              .remove(s, p, force, removeSharedWorktrees)
              .pipe(
                Effect.ignore({ log: "Debug", message: "Swarm branch cleanup skipped." }),
                Effect.as(undefined),
              );
      if (removed) {
        const shared =
          removed.sharedThreadIds.length > 0
            ? `; also used by thread(s) ${removed.sharedThreadIds.join(", ")}`
            : "";
        const note = `Removed worktree ${removed.worktreePath} (peer ${p.name}${shared}).`;
        removalNotes.push(note);
        // Record each deletion immediately so a later failure never hides folders already gone.
        yield* lock(id)(append(s, { author: who, kind: "system", text: note }));
      }
      if (p.worktreePath)
        yield* update(p.name, (p) =>
          lock(id)(
            Effect.gen(function* () {
              const payload = yield* encodePeer({ ...p, worktreePath: null });
              yield* sql`UPDATE swarm_peers SET worktree_removed=1,payload=${payload}
              WHERE swarm_id=${id} AND name=${p.name}`;
            }).pipe(Effect.mapError(dbFailure)),
          ),
        );
    }
    const removalNote = removalNotes.length === 0 ? undefined : removalNotes.join(" ");
    // Before the swarm is marked settled, so a restart in between archives the rest on retry.
    for (const p of summary.peers)
      yield* host
        .archive(s, p)
        .pipe(Effect.ignore({ log: "Warn", message: "Could not archive a settled swarm peer." }));
    yield* lock(id)(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const { swarm: current } = yield* load(id);
            const settled: Swarm = { ...current, status: "settled", settledAt: yield* now };
            yield* sql`UPDATE message_swarms SET status='settled',payload=${encode(settled)} WHERE id=${id}`;
            yield* append(s, {
              author: who,
              kind: "system",
              text: `Settled. Tokens ${encode(summary.tokens)}\n${summary.peers.map((p) => p.name + " " + p.providerInstanceId + " " + encode({ tokens: p.tokens, accountQuota: p.quota })).join("\n")}`,
            });
          }),
        )
        .pipe(Effect.mapError(dbFailure)),
    );
    return removalNote ? { notice: removalNote } : {};
  });
  const manage = Effect.fn("Swarm.manage")(function* (
    actor: Actor,
    input: SwarmManage,
  ): Effect.fn.Return<SwarmDetails, OrchestratorMcpFailure> {
    if (input.action === "create") {
      if (actor === "user" || "linked" in actor)
        return yield* invalid("Create requires a coordinator thread.");
      const id = yield* create(actor, input);
      yield* notify(id);
      return yield* details(id);
    }
    const id = input.swarmId;
    if (!id) return yield* invalid("Missing swarmId.");
    if (input.action === "status") {
      yield* caller((yield* load(id)).swarm, actor);
      return yield* details(id);
    }
    // Refuse before waiting on a settle.
    yield* authorize(id, actor, input.action);
    switch (input.action) {
      case "configure": {
        const { stallTimeoutSeconds } = input;
        if (stallTimeoutSeconds === undefined)
          return yield* invalid("Missing stallTimeoutSeconds.");
        yield* operation(id, (gate) =>
          gate.withPermits(1)(
            Effect.gen(function* () {
              yield* reopen(id, actor);
              yield* lock(id)(
                Effect.gen(function* () {
                  const { s } = yield* authorize(id, actor, "configure");
                  yield* configure(s, stallTimeoutSeconds);
                }),
              );
            }),
          ),
        );
        break;
      }
      case "unsettle":
        yield* operation(id, (gate) => gate.withPermits(1)(reopen(id, actor)));
        break;
      case "add":
        yield* operation(id, (gate) => gate.withPermits(1)(add(id, actor, input)));
        break;
      case "kill": {
        const { name } = input;
        if (!name) return yield* invalid("Unknown peer.");
        yield* operation(id, (gate) =>
          gate.withPermits(1)(recipient(id, name)(kill(id, actor, name))),
        );
        yield* notify(id);
        // The last working peer may have been holding the coordinator's wake.
        yield* drain(id);
        break;
      }
      case "settle": {
        const result = yield* operation(id, (gate) =>
          gate.withPermits(OPERATIONS)(
            settle(id, actor, input.force === true, input.removeSharedWorktrees === true),
          ),
        );
        if (result.stranded) return { ...(yield* details(id)), ...result };
        yield* notify(id);
        return {
          ...(yield* details(id)),
          ...(result.notice ? { notice: result.notice } : {}),
        };
      }
    }
    yield* notify(id);
    return yield* details(id);
  });

  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(changes);
        return Stream.concat(Stream.succeed({ swarmId: null }), Stream.fromSubscription(sub));
      }),
    );
  return {
    activity,
    adopt,
    lastReply,
    linkedRequest,
    acknowledge,
    list,
    details,
    page,
    read,
    post,
    manage,
    subscribe,
    reconcile,
    tracked,
    tick,
    members,
  };
});
