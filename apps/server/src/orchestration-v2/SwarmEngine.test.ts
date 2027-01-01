import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SwarmLink from "../peer/SwarmLink.ts";
import * as Support from "../../testkit/McpToolkitSupport.ts";
import * as ProviderTurnStartFixtures from "../../testkit/ProviderTurnStartFixtures.ts";
import * as Providers from "../provider/testUtils/providerRegistryMock.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as Service from "./SwarmService.ts";
import * as Adapters from "./ProviderAdapterRegistry.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { OrchestrationEffectWorkerV2 } from "./EffectWorker.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import migration from "../persistence/ForkMigrations/002_MessageSwarms.ts";
import deliveryMigration from "../persistence/ForkMigrations/003_SwarmDelivery.ts";
import steeringMigration from "../persistence/ForkMigrations/004_SwarmSteering.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { invalid, makeEngine, type Host, type Snapshot } from "./SwarmEngine.ts";
import {
  branchName,
  deleteMergedBranch,
  holdsWorktree,
  inspectWorktree,
  makeLocalHost,
} from "./SwarmHost.ts";

const environmentId = EnvironmentId.make("here");
const projectId = ProjectId.make("project");
const providerInstanceId = ProviderInstanceId.make("codex");
const actor = (name: string): McpThreadInvocationScope => ({
  environmentId,
  client: undefined,
  requestNamespace: name,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: { threadId: ThreadId.make(name), providerSessionId: name, providerInstanceId },
});
const owner = actor("owner");
const setup = Effect.fn("SwarmTest.setup")(function* (timeout = 600) {
  yield* migration;
  yield* deliveryMigration;
  yield* steeringMigration;
  // The rest of 177_SwarmPeerLineage needs the thread projection; its own test covers it.
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE swarm_peers ADD COLUMN last_reported_run TEXT`;
  yield* sql`CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
  yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads (thread_id, deleted_at) VALUES (${owner.thread.threadId}, NULL)`;
  const sent: Array<{ name: string; text: string; mode: "queue" | "steer" }> = [];
  const removed: string[] = [];
  const archived: string[] = [];
  const stopped: string[] = [];
  const snapshots = new Map<string, Partial<Snapshot>>();
  const host: Host = {
    here: environmentId,
    base: () => Effect.succeed({ projectId, baseCommit: "a".repeat(40), baseBranch: "main" }),
    launch: (_, s, input, from) =>
      Effect.succeed({
        threadId: ThreadId.make(input.name),
        providerInstanceId: input.target?.providerInstanceId ?? providerInstanceId,
        model: input.target?.model ?? "model",
        environmentId,
        options: input.target?.options ?? [],
        branch: from?.branch ?? branchName(s.swarmId, input.name),
        worktreePath: from?.worktreePath ?? "/" + input.name,
      }),
    snapshot: (_, p) =>
      Effect.succeed({
        worktreePath: p.worktreePath,
        branch: p.branch,
        busy: false,
        updatedAt: 0,
        runId: "first",
        activeRunId: null,
        failure: null,
        latestAssistantText: null,
        tokens: { input: 7, output: 2, total: 9, status: "complete" },
        quota: {
          checkedAt: "2026-01-01T00:00:00Z",
          windows: [
            {
              id: "week",
              label: "Weekly",
              kind: "weekly",
              status: "available",
              resetAt: null,
              usedPercent: 73,
            },
          ],
        },
        ...snapshots.get(p.name),
      }),
    prepareWake: (_, p) =>
      Effect.succeed(snapshots.get(p?.name ?? "coordinator")?.busy ?? p?.state === "working"),
    activeRun: (_, p) => {
      const info = snapshots.get(p.name);
      return Effect.succeed(info?.activeRunId ?? info?.runId ?? "first");
    },
    send: (_, p, text, _key, mode) =>
      Effect.sync(() => {
        sent.push({ name: p?.name ?? "coordinator", text, mode });
      }),
    stop: (_, p) =>
      Effect.sync(() => {
        stopped.push(p.name);
      }),
    inspect: (_, p) =>
      Effect.succeed({
        name: p.name,
        worktreePath: p.worktreePath,
        branch: p.branch,
        dirty: p.name === "dirty",
        unmerged: p.name === "ahead",
        working: false,
      }),
    remove: (_, p) =>
      Effect.sync(() => {
        removed.push(p.name);
      }),
    archive: (_, p) =>
      Effect.sync(() => {
        archived.push(p.name);
      }),
  };
  const engine = yield* makeEngine(host);
  const { swarm } = yield* engine.manage(owner, {
    action: "create",
    title: "Release",
    stallTimeoutSeconds: timeout,
  });
  const swarmId = swarm.swarmId;
  const add = (name: string, by = owner, from?: string) =>
    engine.manage(by, {
      action: "add",
      name,
      swarmId,
      brief: "Review",
      ...(from
        ? { workspace: "inherit" as const, inheritFrom: from }
        : { workspace: "worktree" as const }),
      target: { providerInstanceId: ProviderInstanceId.make("account2"), model: "reviewer" },
    });
  const finish = (name: string) => engine.reconcile(swarmId, ThreadId.make(name));
  const messages = () => engine.page({ swarmId }).pipe(Effect.map((p) => p.messages));
  return {
    engine,
    host,
    sent,
    snapshots,
    removed,
    archived,
    stopped,
    add,
    finish,
    swarmId,
    messages,
  };
});
const layer = Layer.merge(NodeSqlite.layer({ filename: ":memory:" }), NodeCrypto.layerSecureRandom);
it.effect("persists unread deltas and delivers explicit wakes once the current turn finishes", () =>
  Effect.gen(function* () {
    const { engine, host, sent, swarmId, add, finish } = yield* setup();
    yield* add("one");
    yield* add("two");
    yield* finish("one");
    yield* finish("two");
    const quiet = yield* engine.post("user", {
      swarmId,
      text: "A quiet note @ONE @one @two @coordinator @everyone @all name@email.net",
    });
    expect(quiet).toMatchObject({
      mentions: ["one", "two", "coordinator", "everyone", "all"],
      wake: [],
      steer: [],
    });
    yield* engine.tick();
    expect(sent).toHaveLength(0);
    const first = yield* engine.post("user", {
      swarmId,
      text: "@ONE start",
      wake: ["@one", "ONE"],
    });
    expect(first).toMatchObject({ mentions: ["one"], wake: ["one"], steer: [] });
    expect(sent[0]?.mode).toBe("queue");
    expect(sent[0]?.text).not.toContain("swarm_read");
    expect(sent.map((r) => r.name)).toEqual(["one"]);
    expect(sent[0]?.text).toContain("A quiet note");
    yield* engine.post("user", { swarmId, text: "next", wake: ["one"] });
    yield* engine.post("user", { swarmId, text: "@one final", wake: ["one"] });
    expect(sent).toHaveLength(1);
    const restarted = yield* makeEngine(host);
    yield* restarted.reconcile(swarmId, ThreadId.make("one"));
    expect(sent).toHaveLength(2);
    expect(sent[1]?.mode).toBe("queue");
    expect(sent[1]?.text).toContain("next");
    expect(sent[1]?.text).toContain("final");
    expect(sent[1]?.text).not.toContain("start");
    const broadcast = yield* restarted.post(actor("one"), {
      swarmId,
      text: "@everyone status",
      wake: ["@everyone"],
    });
    expect(broadcast.wake).toEqual(["coordinator", "two"]);
    // Its author is still working, so the coordinator hears of it later.
    expect(sent.slice(2).map((r) => r.name)).toEqual(["two"]);
    yield* restarted.manage("user", { action: "kill", name: "two", swarmId });
    const next = yield* restarted.post("user", {
      swarmId,
      text: "@everyone again",
      wake: ["everyone"],
    });
    expect(next.wake).toEqual(["coordinator", "one"]);
    yield* finish("one");
    expect(sent.filter((r) => r.name === "two")).toHaveLength(1);
    const heard = sent.filter((r) => r.name === "coordinator");
    expect(heard).toHaveLength(1);
    expect(heard[0]?.text).toMatch(/status[^]*again/);
    expect(
      (yield* restarted.manage(owner, { action: "status", swarmId })).peers.map((p) => p.state),
    ).toEqual(["working", "killed"]);
  }).pipe(Effect.provide(layer)),
);
it.effect("separates references from explicit delivery and round-trips the resolved roster", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, sent } = yield* setup();
    yield* add("writer");
    yield* add("busy");
    yield* add("idle");
    yield* add("gone");
    yield* finish("idle");
    yield* engine.manage(owner, { swarmId, action: "kill", name: "gone" });
    const note = yield* engine.post(actor("writer"), {
      swarmId,
      text: "Ask @coordinator about @busy and @everyone later.",
    });
    expect(note.mentions).toEqual(["coordinator", "busy", "everyone"]);
    expect(sent).toHaveLength(0);
    const target = yield* engine.post(actor("writer"), {
      swarmId,
      text: "Discuss @writer, not @gone",
      wake: ["@everyone", "busy"],
      steer: ["@BUSY", "busy", "@writer", "gone"],
    });
    expect(target).toMatchObject({
      mentions: ["writer", "gone"],
      wake: ["coordinator", "idle"],
      steer: ["busy"],
    });
    expect(sent.map(({ name, mode }) => [name, mode]).sort()).toEqual([
      ["busy", "steer"],
      ["idle", "queue"],
    ]);
    expect(sent.find((m) => m.name === "busy")?.text).toContain("Ask @coordinator");
    const resumed = yield* makeEngine(host);
    const result = yield* resumed.read(owner, { swarmId, afterSeq: note.seq });
    expect(result.messages).toEqual([target]);
    const again = yield* resumed.post(actor("writer"), {
      swarmId,
      text: "All live recipients",
      wake: ["everyone"],
      steer: ["@everyone"],
    });
    expect(again).toMatchObject({ mentions: [], wake: [], steer: ["coordinator", "busy", "idle"] });
    expect(sent.filter((m) => m.name === "busy").at(-1)).toMatchObject({
      mode: "steer",
      text: expect.stringContaining("All live recipients"),
    });
    expect(sent.filter((m) => m.name === "busy").at(-1)?.text).not.toContain("Discuss");
    expect(sent.some((m) => m.name === "writer" || m.name === "gone")).toBe(false);
    const self = yield* resumed.post(owner, {
      swarmId,
      text: "My own note",
      wake: ["@coordinator"],
      steer: ["coordinator"],
    });
    expect(self).toMatchObject({ wake: [], steer: [] });
    expect(sent).toHaveLength(5);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "steers busy coordinators, waits to wake them, and starts an idle steer target immediately",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, finish, sent, snapshots } = yield* setup(0);
      yield* add("reader");
      yield* finish("reader");
      snapshots.set("coordinator", { busy: true });
      yield* engine.post("user", { swarmId, text: "urgent", steer: ["@coordinator", "reader"] });
      expect(sent).toContainEqual(expect.objectContaining({ name: "reader", mode: "queue" }));
      expect(sent).toContainEqual(expect.objectContaining({ name: "coordinator", mode: "steer" }));
      yield* engine.post("user", { swarmId, text: "after", wake: ["coordinator", "@reader"] });
      yield* engine.tick();
      expect(sent).toHaveLength(2);
      snapshots.set("coordinator", { busy: false });
      yield* engine.tick();
      yield* finish("reader");
      expect(sent.slice(2).map((m) => m.mode)).toEqual(["queue", "queue"]);
      for (const item of sent.slice(2)) {
        expect(item.text).toContain("after");
        expect(item.text).not.toContain("urgent");
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries a failed steer with the original key, then keeps a later wake for the next turn",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, sent, snapshots } = yield* setup(0);
      yield* add("worker");
      snapshots.set("worker", { busy: true });
      const attempts: { key: string; text: string; mode: string }[] = [];
      const send = host.send;
      host.send = (s, p, text, key, mode) => {
        if (p) attempts.push({ key, text, mode });
        if (p && attempts.length === 1) return Effect.fail(invalid("temporary failure"));
        return send(s, p, text, key, mode);
      };
      const urgent = yield* engine.post("user", { swarmId, text: "urgent", steer: ["worker"] });
      expect(attempts[0]?.mode).toBe("steer");
      expect((yield* engine.details(swarmId)).peers[0]?.lastReadSeq).toBe(0);
      yield* engine.post("user", { swarmId, text: "next turn", wake: ["worker"] });
      const resumed = yield* makeEngine(host);
      yield* TestClock.adjust("10 seconds");
      yield* resumed.tick();
      yield* resumed.tick();
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect((yield* resumed.details(swarmId)).peers[0]?.lastReadSeq).toBe(urgent.seq);
      snapshots.set("worker", { busy: false });
      yield* resumed.reconcile(swarmId, ThreadId.make("worker"));
      expect(sent.at(-1)).toMatchObject({
        name: "worker",
        mode: "queue",
        text: expect.stringContaining("next turn"),
      });
      expect(sent.at(-1)?.text).not.toContain("urgent");
    }).pipe(Effect.provide(layer)),
);

it.effect("continues a truncated steer while busy without steering a subsequent wake", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, sent } = yield* setup(0);
    yield* add("busy");
    yield* engine.read(actor("busy"), { swarmId });
    const urgent = yield* engine.post("user", {
      swarmId,
      text: "begin " + "z".repeat(14000) + " end",
      steer: ["busy"],
    });
    expect(sent[0]).toMatchObject({ mode: "steer", text: expect.stringContaining("swarm_read") });
    const resumed = yield* makeEngine(host);
    yield* resumed.post("user", { swarmId, text: "later", wake: ["busy"] });
    yield* resumed.tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ mode: "steer", text: expect.stringContaining(" end") });
    expect(sent[1]?.text).not.toContain("later");
    expect(sent[1]?.text).not.toContain("swarm_read");
    expect((yield* resumed.details(swarmId)).peers[0]?.lastReadSeq).toBe(urgent.seq);
    yield* resumed.reconcile(swarmId, ThreadId.make("busy"));
    expect(sent[2]).toMatchObject({ mode: "queue", text: expect.stringContaining("later") });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses impersonation and duplicate peers, orders concurrent posts and preserves oversized rows for reading",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, finish, sent } = yield* setup();
      yield* add("reader");
      yield* finish("reader");
      expect((yield* Effect.result(add("reader")))._tag).toBe("Failure");
      expect(
        (yield* Effect.result(engine.post(actor("outsider"), { swarmId, text: "fake" })))._tag,
      ).toBe("Failure");
      yield* Effect.forEach([1, 2, 3], (n) => engine.post("user", { swarmId, text: String(n) }), {
        concurrency: "unbounded",
      });
      const text = "@reader " + "x".repeat(17000);
      yield* engine.post("user", {
        swarmId,
        text,
        wake: ["reader"],
        attachments: [{ commit: "abcdef0" }],
      });
      expect(sent[0]?.text.length).toBeLessThan(12000);
      expect(sent[0]?.text).toContain("Read the remaining messages with swarm_read afterSeq=4.");
      expect(sent[0]?.text).not.toContain("11500");
      const page = yield* engine.read(actor("reader"), { swarmId });
      expect(page.messages.map((m) => m.text)).toEqual([text]);
      expect((yield* engine.page({ swarmId })).messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
      expect((yield* engine.read(actor("reader"), { swarmId })).messages).toEqual([]);
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "reports quota and crash failures once per run to the coordinator and distinct spawner",
  () =>
    Effect.gen(function* () {
      const { add, finish, messages, snapshots, sent, engine, swarmId } = yield* setup();
      yield* add("lead");
      yield* add("worker", actor("lead"));
      yield* finish("lead");
      snapshots.set("worker", { failure: "Quota exhausted" });
      yield* finish("worker");
      yield* finish("worker");
      const errors = (yield* messages()).filter((m) => m.kind === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        mentions: ["coordinator", "lead"],
        wake: ["coordinator", "lead"],
        steer: [],
        text: expect.stringMatching(/worker.*account2.*reviewer.*Quota exhausted/),
      });
      expect(sent.map((s) => s.name).sort()).toEqual(["coordinator", "lead"]);
      expect((yield* engine.details(swarmId)).peers[1]).toMatchObject({
        state: "error",
        lastError: "Quota exhausted",
      });
      snapshots.set("lead", { failure: "Provider crashed" });
      yield* finish("lead");
      expect((yield* messages()).at(-1)).toMatchObject({
        mentions: ["coordinator"],
        wake: ["coordinator"],
        steer: [],
      });
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "preflights all peers before cleanup, retains inherited folders and rolls up account observations",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, removed, archived, messages } = yield* setup();
      const archive = host.archive;
      host.archive = (s, p) =>
        archive(s, p).pipe(Effect.andThen(Effect.fail(invalid("older linked machine"))));
      yield* add("clean");
      yield* add("dirty");
      yield* add("ahead");
      yield* add("review", owner, "clean");
      const guarded = yield* engine.manage(owner, { swarmId, action: "settle" });
      expect(guarded.swarm.status).toBe("active");
      expect(guarded.stranded?.map((p) => p.name)).toEqual(["dirty", "ahead"]);
      expect(guarded.notice).toContain("force: true");
      expect(guarded.notice).toContain("Unmerged local branches remain.");
      expect(removed).toEqual([]);
      const result = yield* engine.manage("user", { swarmId, action: "settle", force: true });
      expect(removed).toEqual(["clean", "dirty", "ahead"]);
      expect(archived).toEqual(["clean", "dirty", "ahead", "review"]);
      expect(result.tokens).toEqual({ input: 28, output: 8, total: 36, status: "complete" });
      expect(result.peers[0]?.quota?.windows[0]?.usedPercent).toBe(73);
      expect(result.swarm.status).toBe("settled");
      expect((yield* messages()).at(-1)?.text).toContain("73");
      expect(
        (yield* Effect.result(engine.post(actor("outsider"), { swarmId, text: "@everyone" })))._tag,
      ).toBe("Failure");
      expect((yield* engine.details(swarmId)).swarm.status).toBe("settled");
    }).pipe(Effect.provide(layer)),
);
it.effect("wakes the coordinator once per round and reports the peers that ended silently", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, messages, sent, snapshots } = yield* setup();
    for (const name of ["poster", "silent", "slow", "broken"]) yield* add(name);
    for (const name of ["poster", "silent", "slow"])
      snapshots.set(name, { latestAssistantText: `${name} final reply` });
    yield* engine.post(actor("poster"), { swarmId, text: "poster result", wake: ["coordinator"] });
    yield* finish("poster");
    yield* finish("silent");
    yield* finish("silent");
    // The user breaks into a round only by addressing the coordinator.
    yield* engine.post("user", { swarmId, text: "a note" });
    yield* engine.post("user", { swarmId, text: "for slow", wake: ["slow"] });
    let asked = 0;
    const { prepareWake } = host;
    host.prepareWake = (s, p) => {
      if (!p) asked++;
      return prepareWake(s, p);
    };
    yield* engine.tick();
    // A held wake costs the tick nothing.
    expect(asked).toBe(0);
    expect(sent).toEqual([]);
    // Posting covers that run's reply. A peer that said nothing gets its last reply posted, once.
    expect(
      (yield* messages()).filter((m) => m.kind === "message" && m.author !== "user"),
    ).toMatchObject([
      { author: "poster", text: "poster result" },
      { author: "silent", text: "silent final reply", wake: ["coordinator"] },
    ]);
    // A failure does not wait for the round, and takes the queued replies along.
    snapshots.set("broken", { failure: "Crashed" });
    yield* finish("broken");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/poster result[^]*silent final reply[^]*Crashed/);
    yield* engine.post("user", { swarmId, text: "again", wake: ["silent"] });
    snapshots.set("silent", { runId: "second", latestAssistantText: "second reply" });
    yield* finish("silent");
    yield* engine.post(actor("silent"), { swarmId, text: "one more", wake: ["coordinator"] });
    expect(sent.filter((m) => m.name === "coordinator")).toHaveLength(1);
    // Stopping the last working peer ends the round too.
    yield* engine.manage(owner, { swarmId, action: "kill", name: "slow" });
    const wakes = sent.filter((m) => m.name === "coordinator");
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.text).toMatch(/second reply[^]*one more/);

    yield* add("last");
    yield* engine.post(actor("last"), { swarmId, text: "held", wake: ["coordinator"] });
    expect(sent.filter((m) => m.name === "coordinator")).toHaveLength(2);
    yield* engine.post("user", { swarmId, text: "now please", wake: ["coordinator"] });
    expect(sent.at(-1)).toMatchObject({
      name: "coordinator",
      text: expect.stringMatching(/held[^]*now please/),
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("counts launching peers and wakes on their way as part of the coordinator's round", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, sent } = yield* setup();
    yield* add("one");
    yield* add("two");
    yield* finish("one");
    yield* finish("two");
    const { launch, send } = host;
    const launching = yield* Deferred.make<void>();
    const launched = yield* Deferred.make<void>();
    host.launch = (...input) =>
      Deferred.succeed(launching, undefined).pipe(
        Effect.andThen(Deferred.await(launched)),
        Effect.andThen(launch(...input)),
      );
    const adding = yield* add("late").pipe(Effect.forkChild);
    yield* Deferred.await(launching);
    yield* engine.post(actor("two"), { swarmId, text: "result", wake: ["coordinator"] });
    yield* engine.tick();
    expect(sent).toEqual([]);
    yield* Deferred.succeed(launched, undefined);
    yield* Fiber.join(adding);
    host.launch = launch;

    const sending = yield* Deferred.make<void>();
    const arrived = yield* Deferred.make<void>();
    host.send = (s, p, ...input) =>
      p?.name === "one"
        ? Deferred.succeed(sending, undefined).pipe(
            Effect.andThen(Deferred.await(arrived)),
            Effect.andThen(send(s, p, ...input)),
          )
        : send(s, p, ...input);
    const waking = yield* engine
      .post("user", { swarmId, text: "go", wake: ["one"] })
      .pipe(Effect.forkChild);
    yield* Deferred.await(sending);
    yield* finish("late");
    yield* engine.tick();
    expect(sent).toEqual([]);
    yield* Deferred.succeed(arrived, undefined);
    yield* Fiber.join(waking);
    expect(sent.map((m) => m.name)).toEqual(["one"]);
    yield* finish("one");
    expect(sent.map((m) => m.name)).toEqual(["one", "coordinator"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports a queued run after a post from the run ahead of it", () =>
  Effect.gen(function* () {
    const { engine, swarmId, add, finish, messages, snapshots } = yield* setup();
    yield* add("worker");
    snapshots.set("worker", { busy: true, activeRunId: "first", runId: "second" });
    yield* engine.post(actor("worker"), { swarmId, text: "first result" });
    snapshots.set("worker", { runId: "second", latestAssistantText: "second result" });
    yield* finish("worker");
    expect((yield* messages()).at(-1)).toMatchObject({ author: "worker", text: "second result" });
  }).pipe(Effect.provide(layer)),
);

it.effect("a snapshot that lands after settling leaves the board alone", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, messages, snapshots } = yield* setup();
    yield* add("worker");
    snapshots.set("worker", { latestAssistantText: "late reply" });
    const { snapshot } = host;
    const asked = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<void>();
    // Only an engine that shares no locks with the settling one can still be reading here.
    const other = yield* makeEngine({
      ...host,
      snapshot: (s, p) =>
        Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Deferred.await(settled)),
          Effect.andThen(Effect.suspend(() => snapshot(s, p))),
        ),
    });
    const late = yield* other.reconcile(swarmId, ThreadId.make("worker")).pipe(Effect.forkChild);
    yield* Deferred.await(asked);
    yield* finish("worker");
    yield* engine.manage(owner, { swarmId, action: "settle" });
    snapshots.set("worker", { runId: "second", latestAssistantText: "later reply" });
    yield* Deferred.succeed(settled, undefined);
    yield* Fiber.join(late);
    expect((yield* messages()).at(-1)?.text).toMatch(/^Settled\./);
  }).pipe(Effect.provide(layer)),
);

it.effect("reconciles real state when an acknowledged retry replays a run that already ended", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, sent, snapshots } = yield* setup(0);
    yield* add("worker");
    yield* finish("worker");
    const send = host.send;
    let attempts = 0;
    host.send = (s, p, text, key, mode) => {
      if (p) {
        attempts++;
        if (attempts === 1) return Effect.fail(invalid("response lost"));
      }
      return send(s, p, text, key, mode);
    };
    yield* engine.post("user", { swarmId, text: "@worker start", wake: ["worker"] });
    // The peer actually received attempt 1, finished silently, and is already idle before retry.
    snapshots.set("worker", {
      busy: false,
      runId: "second",
      latestAssistantText: "done before retry",
    });
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect((yield* engine.details(swarmId)).peers[0]?.state).toBe("waiting");
    expect(sent.filter((m) => m.name === "coordinator").at(-1)?.text).toContain(
      "done before retry",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("serializes posts against an in-flight settle so wakes are not silently dropped", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, sent } = yield* setup(0);
    yield* add("worker");
    yield* finish("worker");
    const { inspect } = host;
    const settling = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    host.inspect = (s, p) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(settling, undefined);
        yield* Deferred.await(proceed);
        return yield* inspect(s, p);
      });
    const settleFiber = yield* Effect.forkChild(
      engine.manage(owner, { swarmId, action: "settle" }),
    );
    yield* Deferred.await(settling);
    let postDone = false;
    const postFiber = yield* Effect.forkChild(
      Effect.result(
        engine.post("user", { swarmId, text: "late post", wake: ["coordinator"] }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            postDone = true;
          }),
        ),
      ),
    );
    yield* Effect.yieldNow;
    expect(postDone).toBe(false);
    yield* Deferred.succeed(proceed, undefined);
    yield* Fiber.join(settleFiber);
    const postResult = yield* Fiber.join(postFiber);
    expect(postResult._tag).toBe("Success");
    expect((yield* engine.details(swarmId)).swarm).toMatchObject({
      status: "active",
      settledAt: null,
    });
    expect(sent).toMatchObject([
      { name: "coordinator", text: expect.stringContaining("late post") },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("unsettling reopens a swarm for its live peers without replaying old wakes", () =>
  Effect.gen(function* () {
    const { engine, swarmId, add, finish, sent, archived, messages, snapshots } = yield* setup(0);
    const sql = yield* SqlClient.SqlClient;
    for (const name of ["one", "two", "gone"]) {
      yield* add(name);
      yield* finish(name);
    }
    yield* engine.manage(owner, { swarmId, action: "kill", name: "gone" });
    snapshots.set("coordinator", { busy: true });
    yield* engine.post(actor("one"), { swarmId, text: "old result", wake: ["coordinator"] });
    const settled = yield* engine.manage(owner, { swarmId, action: "settle" });
    expect(settled.swarm.settledAt).not.toBeNull();
    expect(archived).toEqual(["one", "two", "gone"]);
    expect(yield* engine.manage(owner, { swarmId, action: "settle" })).toEqual(settled);

    for (const outsider of [actor("one"), actor("stranger")])
      expect(
        (yield* Effect.result(engine.manage(outsider, { swarmId, action: "unsettle" })))._tag,
      ).toBe("Failure");
    const reopened = yield* engine.manage("user", { swarmId, action: "unsettle" });
    expect(reopened.swarm).toMatchObject({ status: "active", settledAt: null });
    expect((yield* messages()).at(-1)).toMatchObject({
      author: "user",
      kind: "system",
      text: "Unsettled.",
    });
    expect(yield* sql`SELECT status FROM message_swarms WHERE id=${swarmId}`).toEqual([
      { status: "active" },
    ]);
    expect(yield* engine.manage(owner, { swarmId, action: "unsettle" })).toEqual(reopened);

    snapshots.set("coordinator", { busy: false });
    yield* engine.tick();
    expect(sent).toEqual([]);
    yield* engine.post("user", { swarmId, text: "go on", wake: ["coordinator"] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toMatch(/old result[^]*go on/);

    // A restored worktree belongs to the swarm again, so the next settle removes it too.
    yield* finish("one");
    expect((yield* engine.details(swarmId)).peers[0]?.worktreePath).toBeNull();
    snapshots.set("one", { worktreePath: "/one" });
    yield* finish("one");
    expect((yield* engine.details(swarmId)).peers[0]?.worktreePath).toBe("/one");
  }).pipe(Effect.provide(layer)),
);

it.effect("changing a settled swarm reopens it only for a valid add or configure", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, snapshots } = yield* setup(0);
    yield* add("one");
    yield* finish("one");
    yield* engine.manage(owner, { swarmId, action: "settle" });
    const status = engine.details(swarmId).pipe(Effect.map(({ swarm }) => swarm.status));
    expect((yield* Effect.result(add("one")))._tag).toBe("Failure");
    expect(
      (yield* Effect.result(engine.manage(owner, { swarmId, action: "configure" })))._tag,
    ).toBe("Failure");
    expect(yield* status).toBe("settled");

    snapshots.set("one", { worktreePath: "/one" });
    const { launch } = host;
    let shared: string | null | undefined;
    host.launch = (scope, s, input, from) => {
      shared = from?.worktreePath;
      return launch(scope, s, input, from);
    };
    const added = yield* add("late", owner, "one");
    expect(added.swarm.status).toBe("active");
    expect(added.peers.map((p) => p.name)).toEqual(["one", "late"]);
    expect(shared).toBe("/one");
    yield* finish("late");

    yield* engine.manage(owner, { swarmId, action: "settle" });
    yield* engine.manage(owner, { swarmId, action: "kill", name: "late" });
    expect(yield* status).toBe("settled");
    const configured = yield* engine.manage(owner, {
      swarmId,
      action: "configure",
      stallTimeoutSeconds: 30,
    });
    expect(configured.swarm).toMatchObject({ status: "active", stallTimeoutSeconds: 30 });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "reconciles real state when a persisted outgoing wake with zero retry_at replays after restart",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, finish, sent, snapshots } = yield* setup(0);
      const sql = yield* SqlClient.SqlClient;
      yield* add("worker");
      yield* finish("worker");
      const send = host.send;
      let attempts = 0;
      host.send = (s, p, text, key, mode) => {
        if (p) {
          attempts++;
          if (attempts === 1) return Effect.fail(invalid("crash before commit"));
        }
        return send(s, p, text, key, mode);
      };
      yield* engine.post("user", { swarmId, text: "@worker crash test", wake: ["worker"] });
      // Simulate server crash between host.send and inbox commit: outgoing is persisted, retry_at=0.
      yield* sql`UPDATE swarm_inbox SET retry_at=0 WHERE swarm_id=${swarmId} AND name='worker'`;
      snapshots.set("worker", {
        busy: false,
        runId: "second",
        latestAssistantText: "finished before restart",
      });
      const restarted = yield* makeEngine(host);
      yield* restarted.tick();
      expect((yield* restarted.details(swarmId)).peers[0]?.state).toBe("waiting");
      expect(sent.filter((m) => m.name === "coordinator").at(-1)?.text).toContain(
        "finished before restart",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("completes roster registration when an add is interrupted mid-launch", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId } = yield* setup(0);
    const { launch } = host;
    const launched = yield* Deferred.make<void>();
    const finishLaunch = yield* Deferred.make<void>();
    host.launch = (scope, s, input, from) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(launched, undefined);
        yield* Deferred.await(finishLaunch);
        return yield* launch(scope, s, input, from);
      });
    const addFiber = yield* Effect.forkChild(
      engine.manage(owner, {
        action: "add",
        swarmId,
        name: "interrupted",
        brief: "Work",
      }),
    );
    yield* Deferred.await(launched);
    const cancelFiber = yield* Effect.forkChild(Fiber.interrupt(addFiber));
    yield* Effect.yieldNow;
    yield* Deferred.succeed(finishLaunch, undefined);
    yield* Fiber.join(cancelFiber);
    expect((yield* engine.details(swarmId)).peers.map((p) => p.name)).toContain("interrupted");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "adopts an unregistered peer with a valid decoded payload and skips names currently joining",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId } = yield* setup(0);
      const { launch } = host;
      const launching = yield* Deferred.make<void>();
      const releaseLaunch = yield* Deferred.make<void>();
      host.launch = (scope, s, input, from) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(launching, undefined);
          yield* Deferred.await(releaseLaunch);
          return yield* launch(scope, s, input, from);
        });
      const addFiber = yield* Effect.forkChild(
        engine.manage(owner, { action: "add", swarmId, name: "joining-peer", brief: "Work" }),
      );
      yield* Deferred.await(launching);
      // Adopting a name currently in-flight must skip so join's insert never collides.
      const skipped = yield* engine.adopt(swarmId, {
        threadId: ThreadId.make("joining-peer"),
        environmentId,
        name: "joining-peer",
        model: "model",
        providerInstanceId,
        options: [],
        branch: branchName(swarmId, "joining-peer"),
        worktreePath: null,
        workspaceMode: "worktree",
      });
      expect(skipped).toBe(false);
      yield* Deferred.succeed(releaseLaunch, undefined);
      yield* Fiber.join(addFiber);

      const adopted = yield* engine.adopt(swarmId, {
        threadId: ThreadId.make("orphan-launch"),
        environmentId,
        name: "orphan",
        model: "model",
        providerInstanceId,
        options: [],
        branch: branchName(swarmId, "orphan"),
        worktreePath: null,
        workspaceMode: "worktree",
      });
      expect(adopted).toBe(true);
      // Second adoption is a no-op.
      expect(
        yield* engine.adopt(swarmId, {
          threadId: ThreadId.make("orphan-launch"),
          environmentId,
          name: "orphan",
          model: "model",
          providerInstanceId,
          options: [],
          branch: branchName(swarmId, "orphan"),
          worktreePath: null,
          workspaceMode: "worktree",
        }),
      ).toBe(false);
      // A fresh engine decodes the persisted row through SwarmPeer cleanly.
      const restarted = yield* makeEngine(host);
      const recovered = (yield* restarted.details(swarmId)).peers.find((p) => p.name === "orphan");
      expect(recovered).toMatchObject({
        threadId: ThreadId.make("orphan-launch"),
        state: "working",
        workspaceMode: "worktree",
        worktreePath: null,
        branch: branchName(swarmId, "orphan"),
      });
      expect(recovered?.brief.trim().length).toBeGreaterThan(0);
    }).pipe(Effect.provide(layer)),
);

it.effect("rejects an invalid peer snapshot without corrupting the stored roster", () =>
  Effect.gen(function* () {
    const { engine, swarmId, add, finish, snapshots } = yield* setup();
    const { peers } = yield* add("worker");
    snapshots.set("worker", { tokens: { input: -1, output: 0, total: 0, status: "complete" } });
    expect((yield* Effect.result(finish("worker")))._tag).toBe("Failure");
    expect((yield* engine.details(swarmId)).peers).toEqual(peers);
  }).pipe(Effect.provide(layer)),
);

it.effect("does not let an already-warned stalled peer hold future rounds forever", () =>
  Effect.gen(function* () {
    const { engine, swarmId, add, finish, sent, snapshots } = yield* setup(600);
    yield* add("hung");
    yield* add("worker");
    yield* finish("worker");
    // Hung stalls past 600s and triggers its once-only stall alert to the coordinator.
    yield* TestClock.adjust("600 seconds");
    yield* engine.tick();
    expect(sent.filter((m) => m.name === "coordinator")).toHaveLength(1);
    // Coordinator starts round 2 with worker while leaving hung alone.
    yield* engine.post(owner, { swarmId, text: "@worker round 2", wake: ["worker"] });
    snapshots.set("worker", { busy: false, runId: "r2", latestAssistantText: "round 2 done" });
    yield* finish("worker");
    // Worker's round 2 report must wake the coordinator immediately despite hung still working.
    const wakes = sent.filter((m) => m.name === "coordinator");
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.text).toContain("round 2 done");
    // If hung later shows new activity, warned resets and it participates in the barrier again.
    yield* engine.activity(ThreadId.make("hung"), yield* Clock.currentTimeMillis);
    yield* engine.post(owner, { swarmId, text: "@worker round 3", wake: ["worker"] });
    snapshots.set("worker", { busy: false, runId: "r3", latestAssistantText: "round 3 done" });
    yield* finish("worker");
    expect(sent.filter((m) => m.name === "coordinator")).toHaveLength(2);
    yield* engine.manage(owner, { swarmId, action: "configure", stallTimeoutSeconds: 0 });
    yield* engine.tick();
    expect(sent.at(-1)?.text).toContain("round 3 done");
    yield* engine.post(actor("worker"), { swarmId, text: "round 4 done", wake: ["coordinator"] });
    expect(sent.at(-1)?.text).toContain("round 4 done");
  }).pipe(Effect.provide(layer)),
);

it.effect("defaults new peers to workspace inherit unless worktree is requested", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, removed } = yield* setup(0);
    const seenWorkspaces: Array<string | undefined> = [];
    const { launch } = host;
    host.launch = (scope, s, input, from) => {
      seenWorkspaces.push(input.workspace);
      return launch(scope, s, input, from);
    };
    const added = yield* engine.manage(owner, {
      action: "add",
      swarmId,
      name: "reader",
      brief: "Discuss",
    });
    expect(seenWorkspaces).toEqual(["inherit"]);
    expect(added.peers[0]?.workspaceMode).toBe("inherit");
    yield* engine.reconcile(swarmId, ThreadId.make("reader"));
    const settled = yield* engine.manage(owner, { action: "settle", swarmId });
    expect(settled.swarm.status).toBe("settled");
    expect(removed).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("lets the user add a uniquely named peer, also after the swarm settles", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, finish, messages, sent, snapshots } = yield* setup(0);
    const scopes: Array<Parameters<Host["launch"]>[0]> = [];
    const { launch } = host;
    host.launch = (scope, s, input, from) => {
      scopes.push(scope);
      return launch(scope, s, input, from);
    };
    const add = (name?: string, brief?: string) =>
      engine.manage("user", { action: "add", swarmId, name, brief });
    const added = yield* add("helper", "Check the docs");
    expect(added.peers).toMatchObject([
      { name: "helper", brief: "Check the docs", spawnedBy: "user", state: "working" },
    ]);
    expect((yield* messages()).at(-1)).toMatchObject({ author: "user", kind: "system" });
    for (const refused of [add("helper", "Again"), add(undefined, "No name"), add("quiet")])
      expect((yield* Effect.flip(refused)).message).toBe("Add requires a unique name and brief.");
    expect(scopes).toEqual(["user"]);
    snapshots.set("helper", { failure: "Quota exhausted" });
    yield* finish("helper");
    expect(sent.map(({ name }) => name)).toEqual(["coordinator"]);
    yield* engine.manage("user", { action: "settle", swarmId });
    expect((yield* add("late", "One more thing")).swarm.status).toBe("active");
    expect(scopes).toEqual(["user", "user"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the board open while launches and deliveries are slow", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, finish, sent } = yield* setup();
    yield* add("one");
    yield* add("two");
    yield* finish("one");
    yield* finish("two");
    const { launch, send } = host;
    const launching = yield* Deferred.make<void>();
    const launched = yield* Deferred.make<void>();
    host.launch = (...input) =>
      Deferred.succeed(launching, undefined).pipe(
        Effect.andThen(Deferred.await(launched)),
        Effect.andThen(launch(...input)),
      );
    const adding = yield* add("late").pipe(Effect.forkChild);
    yield* Deferred.await(launching);
    yield* engine.post("user", { swarmId, text: "during launch" });
    expect((yield* Effect.result(add("late")))._tag).toBe("Failure");

    const sending = yield* Deferred.make<void>();
    const arrived = yield* Deferred.make<void>();
    host.send = (s, p, ...input) =>
      p?.name === "one"
        ? Deferred.succeed(sending, undefined).pipe(
            Effect.andThen(Deferred.await(arrived)),
            Effect.andThen(send(s, p, ...input)),
          )
        : send(s, p, ...input);
    const waking = yield* engine
      .post("user", { swarmId, text: "slow wake", wake: ["one"] })
      .pipe(Effect.forkChild);
    yield* Deferred.await(sending);
    yield* engine.post("user", { swarmId, text: "other wake", wake: ["two"] });
    expect(sent.map((m) => m.name)).toEqual(["two"]);

    // Settling waits for both, so it cannot miss a joining peer or one that is about to start.
    const settling = yield* engine
      .manage(owner, { swarmId, action: "settle", force: true })
      .pipe(Effect.forkChild);
    yield* Deferred.succeed(arrived, undefined);
    yield* Fiber.join(waking);
    yield* Deferred.succeed(launched, undefined);
    yield* Fiber.join(adding);
    const settled = yield* Fiber.join(settling);
    expect(settled.swarm.status).toBe("settled");
    expect(settled.peers.map((p) => p.name)).toEqual(["one", "two", "late"]);
    expect(sent.map((m) => m.name)).toEqual(["two", "one"]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "deduplicates stall episodes, resets on run or board activity and supports disabling",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, finish, sent, messages } = yield* setup(5);
      yield* add("lead");
      yield* add("stuck", actor("lead"));
      yield* finish("lead");
      yield* TestClock.adjust("4 seconds");
      yield* engine.tick();
      expect(sent).toEqual([]);
      yield* TestClock.adjust("1 second");
      yield* engine.tick();
      yield* engine.tick();
      expect(sent.map((s) => s.name).sort()).toEqual(["coordinator", "lead"]);
      expect((yield* messages()).at(-1)).toMatchObject({
        kind: "system",
        wake: ["coordinator", "lead"],
        steer: [],
        text: expect.stringContaining("stallTimeoutSeconds=5"),
      });
      yield* engine.activity(ThreadId.make("stuck"), yield* Clock.currentTimeMillis);
      yield* TestClock.adjust("5 seconds");
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(2);
      yield* finish("lead");
      expect(sent.filter((s) => s.name === "lead")).toHaveLength(2);
      yield* finish("lead");
      yield* finish("stuck");
      yield* engine.post("user", { swarmId, text: "quiet now" });
      yield* TestClock.adjust("5 seconds");
      yield* engine.tick();
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(3);
      expect((yield* messages()).at(-1)).toMatchObject({
        wake: ["coordinator"],
        steer: [],
        text: expect.stringContaining("No peers"),
      });
      yield* engine.post("user", { swarmId, text: "another episode" });
      yield* TestClock.adjust("5 seconds");
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(4);
      yield* engine.manage(owner, { swarmId, action: "configure", stallTimeoutSeconds: 0 });
      yield* add("sleepy");
      yield* TestClock.adjust("1 hour");
      yield* engine.tick();
      yield* finish("sleepy");
      yield* engine.tick();
      expect(sent.filter((s) => s.name === "coordinator")).toHaveLength(4);
    }).pipe(Effect.provide(layer)),
);

it.effect("tick skips held swarms so copied dev databases do not wake peers on boot", () =>
  Effect.gen(function* () {
    const { engine, swarmId, add, finish, sent } = yield* setup(5);
    yield* add("worker");
    yield* finish("worker");
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick(new Set([swarmId]));
    expect(sent).toEqual([]);
    yield* engine.tick();
    expect(sent.map((item) => item.name)).toEqual(["coordinator"]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries the original wake after a dispatch failure and restart even with alerts disabled",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, finish, messages, snapshots } = yield* setup(0);
      yield* add("worker");
      yield* finish("worker");
      const attempts: { key: string; text: string }[] = [];
      const send = host.send;
      host.send = (s, p, text, key, mode) => {
        if (!p) return send(s, p, text, key, mode);
        attempts.push({ key, text });
        if (attempts.length === 1) return Effect.fail(invalid("delivery uncertain"));
        snapshots.set(p.name, { busy: true });
        return send(s, p, text, key, mode);
      };
      const trigger = yield* engine.post("user", {
        swarmId,
        text: "@worker check this",
        wake: ["worker"],
      });
      expect((yield* engine.details(swarmId)).peers[0]).toMatchObject({
        state: "error",
        lastReadSeq: 0,
      });
      yield* engine.post("user", { swarmId, text: "unrelated update" });
      expect(attempts).toHaveLength(1);
      const resumed = yield* makeEngine(host);
      yield* TestClock.adjust("10 seconds");
      yield* resumed.tick();
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect((yield* resumed.details(swarmId)).peers[0]).toMatchObject({
        state: "working",
        lastReadSeq: trigger.seq,
      });
      snapshots.set("worker", { busy: false });
      yield* resumed.reconcile(swarmId, ThreadId.make("worker"));
      expect(attempts).toHaveLength(2);
      expect((yield* messages()).filter((m) => m.kind === "error")).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "continues past both page and character boundaries until the triggering mention arrives",
  () =>
    Effect.gen(function* () {
      const { engine, host, swarmId, add, finish, sent } = yield* setup(0);
      const keys: string[] = [];
      const send = host.send;
      host.send = (s, p, text, key, mode) => {
        keys.push(key);
        return send(s, p, text, key, mode);
      };
      yield* add("reader");
      yield* finish("reader");
      for (let n = 1; n < 50; n++) yield* engine.post("user", { swarmId, text: "note " + n });
      yield* engine.post("user", {
        swarmId,
        text: "@reader @coordinator oldest mention",
        wake: ["reader", "coordinator"],
      });
      expect(sent).toHaveLength(2);
      expect(sent.every((s) => !s.text.includes("oldest mention"))).toBe(true);
      yield* engine.tick();
      expect(sent[2]).toMatchObject({
        name: "coordinator",
        text: expect.stringContaining("oldest mention"),
      });
      yield* finish("reader");
      expect(sent[3]).toMatchObject({
        name: "reader",
        text: expect.stringContaining("oldest mention"),
      });
      yield* finish("reader");
      const oversized = yield* engine.post("user", {
        swarmId,
        text: "first part " + "x".repeat(15000) + " @reader last part",
        wake: ["reader"],
      });
      expect(sent[4]?.text).toContain("first part");
      expect(sent[4]?.text).not.toContain("last part");
      expect((yield* engine.details(swarmId)).peers[0]?.lastReadSeq).toBe(oversized.seq - 1);
      const restarted = yield* makeEngine(host);
      yield* restarted.reconcile(swarmId, ThreadId.make("reader"));
      expect(sent[5]?.text).toContain("@reader last part");
      expect(sent[5]?.text).not.toContain("first part");
      expect((yield* restarted.details(swarmId)).peers[0]?.lastReadSeq).toBe(oversized.seq);
      yield* finish("reader");
      expect(sent).toHaveLength(6);
      expect(new Set(keys).size).toBe(6);
    }).pipe(Effect.provide(layer)),
);

it.effect("an idle recipient starts a new turn when a failed steer is retried", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, add, sent, snapshots } = yield* setup(0);
    yield* add("recipient");
    const send = host.send;
    const modes: string[] = [];
    host.send = (s, p, text, key, mode) => {
      if (p) modes.push(mode);
      if (p && modes.length === 1) return Effect.fail(invalid("turn ended"));
      return send(s, p, text, key, mode);
    };
    yield* engine.post("user", { swarmId, text: "important", steer: ["recipient"] });
    snapshots.set("recipient", { busy: false });
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect(modes).toEqual(["steer", "queue"]);
    expect(sent.at(-1)).toMatchObject({
      name: "recipient",
      mode: "queue",
      text: expect.stringContaining("important"),
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("an unwakeable coordinator does not rearm the quiet watchdog or flood the board", () =>
  Effect.gen(function* () {
    const { engine, host, swarmId, messages } = yield* setup(5);
    const send = host.send;
    let attempts = 0;
    host.send = () => {
      attempts++;
      return Effect.fail(invalid("archived coordinator"));
    };
    yield* TestClock.adjust("5 seconds");
    yield* engine.tick();
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect(attempts).toBe(3);
    expect((yield* messages()).map((m) => m.kind)).toEqual(["system", "error"]);
    host.send = send;
    yield* TestClock.adjust("10 seconds");
    yield* engine.tick();
    expect((yield* messages()).map((m) => m.kind)).toEqual(["system", "error"]);
    yield* engine.post("user", { swarmId, text: "new activity" });
    yield* TestClock.adjust("5 seconds");
    yield* engine.tick();
    expect((yield* messages()).filter((m) => m.kind === "system")).toHaveLength(2);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "settlement preserves an idle parent's worktree for background tasks and live child work",
  () =>
    Effect.gen(function* () {
      const { host, engine, add, finish, removed, swarmId } = yield* setup();
      const idle = { activeRunId: null, status: "completed", pendingBackgroundTasks: [] } as const;
      const live = new Map([
        [
          "background",
          holdsWorktree(
            { ...idle, pendingBackgroundTasks: [{ taskId: "pending", kind: "command" }] },
            [],
            [],
          ),
        ],
        ["native", holdsWorktree({ ...idle, runningSubagentCount: 1 }, [], [])],
        ["delegated", holdsWorktree(idle, [], [{ status: "running" }])],
        ["queued", holdsWorktree(idle, [{ status: "queued", queueHeld: false }], [])],
      ]);
      expect(
        holdsWorktree(idle, [{ status: "queued", queueHeld: true }], [{ status: "completed" }]),
      ).toBe(false);
      const inspect = host.inspect;
      host.inspect = (s, p) =>
        inspect(s, p).pipe(
          Effect.map((check) => ({ ...check, working: live.get(p.name) ?? false })),
        );
      for (const name of live.keys()) {
        yield* add(name);
        yield* finish(name);
      }
      const blocked = yield* engine.manage(owner, { action: "settle", swarmId });
      expect(blocked.stranded?.map((p) => p.name)).toEqual([...live.keys()]);
      expect(removed).toEqual([]);
      live.clear();
      expect((yield* engine.manage(owner, { action: "settle", swarmId })).swarm.status).toBe(
        "settled",
      );
      expect(removed).toHaveLength(4);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "resumes partial cleanup without restoring a removed checkout from stale thread metadata",
  () =>
    Effect.gen(function* () {
      const { host, engine, add, swarmId, snapshots, removed } = yield* setup();
      yield* add("first");
      yield* add("second");
      const remove = host.remove;
      host.remove = (s, p, force) =>
        p.name === "second" ? Effect.fail(invalid("temporarily locked")) : remove(s, p, force);
      const settle = { swarmId, action: "settle" } as const;
      expect((yield* Effect.result(engine.manage(owner, settle)))._tag).toBe("Failure");
      expect(removed).toEqual(["first"]);
      snapshots.set("first", { worktreePath: "/first" });
      const resumed = yield* makeEngine(host);
      yield* resumed.reconcile(swarmId, ThreadId.make("first"));
      expect((yield* resumed.details(swarmId)).peers[0]?.worktreePath).toBeNull();
      host.remove = remove;
      const inspect = host.inspect;
      host.inspect = (s, p) =>
        p.name === "first" ? Effect.fail(invalid("stale checkout")) : inspect(s, p);
      expect((yield* resumed.manage(owner, settle)).swarm.status).toBe("settled");
      expect(removed).toEqual(["first", "second"]);
    }).pipe(Effect.provide(layer)),
);

it.effect("replays linked post and read replies across transport loss and an owner restart", () =>
  Effect.gen(function* () {
    const { host, engine, add, swarmId, sent, messages } = yield* setup();
    const peer = (yield* add("remote")).peers[0]!;
    const post = {
      id: "post",
      command: {
        type: "post",
        input: { swarmId, text: "@coordinator only once", wake: ["coordinator"] },
      },
    } as const;
    const original = yield* engine.linkedRequest(peer, post);
    const resumed = yield* makeEngine(host);
    expect(yield* resumed.lastReply(peer)).toEqual(original);
    const { activeRun } = host;
    host.activeRun = () => Effect.die("a replay must not ask the peer's machine");
    expect(yield* resumed.linkedRequest(peer, post)).toEqual(original);
    host.activeRun = activeRun;
    expect((yield* messages()).filter((m) => m.kind === "message")).toHaveLength(1);
    expect(sent).toEqual([]);
    yield* resumed.reconcile(swarmId, peer.threadId);
    expect(sent).toHaveLength(1);
    yield* resumed.acknowledge(peer, post.id);
    const read = { id: "read", command: { type: "read", input: { swarmId, limit: 1 } } } as const;
    const first = yield* resumed.linkedRequest(peer, read);
    expect(first.result).toMatchObject({ nextSeq: 1, hasMore: true });
    const restarted = yield* makeEngine(host);
    yield* restarted.acknowledge(peer, post.id);
    expect(yield* restarted.linkedRequest(peer, read)).toEqual(first);
    expect((yield* restarted.details(swarmId)).peers[0]?.lastReadSeq).toBe(1);
    yield* restarted.acknowledge(peer, read.id);
    expect(yield* restarted.lastReply(peer)).toBeUndefined();
    const second = yield* restarted.linkedRequest(peer, { ...read, id: "read-next" });
    expect(second.result).toMatchObject({ nextSeq: 2, hasMore: false });
    yield* restarted.acknowledge(peer, second.id);
    yield* restarted.manage(owner, { action: "settle", swarmId });
    const linkedOwner = yield* makeEngine({ ...host, here: EnvironmentId.make("owner") });
    expect(yield* linkedOwner.tracked()).toEqual([{ id: swarmId, status: "settled" }]);
    const reopen = { ...post, id: "reopen" };
    const reply = yield* linkedOwner.linkedRequest(peer, reopen);
    expect(reply.result).toMatchObject({ author: peer.name });
    expect((yield* linkedOwner.details(swarmId)).swarm.status).toBe("active");
    expect(sent).toHaveLength(2);
    yield* linkedOwner.manage(owner, { action: "settle", swarmId });
    expect(yield* linkedOwner.linkedRequest(peer, reopen)).toEqual(reply);
    expect((yield* linkedOwner.details(swarmId)).swarm.status).toBe("settled");
    expect(sent).toHaveLength(2);
  }).pipe(Effect.provide(layer)),
);

const gitLayer = Git.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "swarm-git-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
it.live(
  "checks untracked files and commits in a real prepared worktree against a moving base",
  () =>
    Effect.gen(function* () {
      const git = yield* Git.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(dir, "project");
      yield* fs.makeDirectory(cwd);
      const run = (root: string, ...args: string[]) =>
        git.execute({ cwd: root, operation: "Swarm.fixture", args });
      yield* run(cwd, "init", "-b", "main");
      yield* run(cwd, "config", "user.name", "Worker");
      yield* run(cwd, "config", "user.email", "worker@example.com");
      yield* fs.writeFileString(path.join(cwd, "!! previous"), "tracked");
      yield* run(cwd, "add", "!! previous");
      yield* run(cwd, "commit", "-m", "base");
      const baseCommit = (yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha;
      const branch = branchName("demo", "worker");
      const worktreePath = path.join(dir, "worker");
      yield* git.createWorktree({
        cwd,
        path: worktreePath,
        refName: baseCommit,
        newRefName: branch,
      });
      const inspectWith = (execute: Git.GitVcsDriver["Service"]["execute"]) =>
        inspectWorktree(
          { ...git, execute },
          fs,
          cwd,
          worktreePath,
          { name: "worker", worktreePath, branch, working: false, dirty: false, unmerged: false },
          { baseBranch: "main", baseCommit },
        );
      const inspect = inspectWith(git.execute);
      const limited = (appendTruncationMarker: boolean) =>
        inspectWith((input) =>
          git.execute(
            input.args.includes("--ignored=matching")
              ? { ...input, maxOutputBytes: "!! .env\0!! .env.l".length, appendTruncationMarker }
              : input,
          ),
        );
      expect(yield* inspect).toMatchObject({ dirty: false, unmerged: false });
      yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), ".env\n.env.local\n");
      yield* fs.writeFileString(path.join(worktreePath, ".env"), "SECRET=1\n");
      expect(yield* inspect).toMatchObject({ dirty: true, ignoredFiles: [".env"] });
      yield* fs.writeFileString(path.join(worktreePath, ".env.local"), "local");
      expect(yield* limited(true)).toMatchObject({
        dirty: true,
        ignoredFiles: [".env"],
        ignoredTruncated: true,
      });
      expect((yield* Effect.result(limited(false)))._tag).toBe("Failure");
      yield* run(worktreePath, "mv", "!! previous", "tracked");
      expect(yield* inspect).toMatchObject({ dirty: true, ignoredFiles: [".env", ".env.local"] });
      expect(yield* limited(false)).toMatchObject({ dirty: true, ignoredTruncated: true });
      expect(yield* fs.readFileString(path.join(worktreePath, "tracked"))).toBe("tracked");
      expect(yield* fs.readFileString(path.join(worktreePath, ".env.local"))).toBe("local");
      yield* run(worktreePath, "mv", "tracked", "!! previous");
      yield* fs.remove(path.join(worktreePath, ".env.local"));
      yield* fs.remove(path.join(worktreePath, ".env"));
      expect((yield* inspect).dirty).toBe(false);
      yield* fs.writeFileString(path.join(worktreePath, "new.txt"), "work");
      expect((yield* inspect).dirty).toBe(true);
      yield* run(worktreePath, "add", "new.txt");
      yield* run(worktreePath, "commit", "-m", "change");
      expect(yield* inspect).toMatchObject({ dirty: false, unmerged: true });
      yield* git.removeWorktree({ cwd, path: worktreePath, force: false });
      expect(yield* fs.exists(worktreePath)).toBe(false);
      expect(yield* inspect).toMatchObject({ worktreePath: null, dirty: false, unmerged: true });
      const cleanUp = deleteMergedBranch(git, cwd, branch, { baseBranch: "main", baseCommit });
      yield* cleanUp;
      expect(yield* git.listLocalBranchNames(cwd)).toContain(branch);
      yield* run(cwd, "merge", "--ff-only", branch);
      expect(yield* inspect).toMatchObject({ worktreePath: null, dirty: false, unmerged: false });
      yield* cleanUp;
      expect(yield* git.listLocalBranchNames(cwd)).toEqual(["main"]);
    }).pipe(Effect.scoped, Effect.provide(gitLayer)),
);

it.live(
  "launches from the pinned commit and sends a mid-turn board update through the provider steer path",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const model = "reviewer";
      const turns: Support.ScriptedStartedTurn[] = [];
      const steered: string[] = [];
      const scripted = Support.makeScriptedProviderAdapter({
        driver,
        instanceId,
        model,
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns,
      });
      const adapter: typeof scripted = {
        ...scripted,
        openSession: (input) =>
          scripted.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              steerTurn: ({ message }) =>
                Effect.sync(() => {
                  steered.push(message.text);
                }),
            })),
          ),
      };
      const services = Service.layer.pipe(
        Layer.provideMerge(
          Support.makeMcpTestBaseLayer({
            worktreeRestore: ProviderTurnStartFixtures.layerRestore,
            providerRegistry: Providers.layer([
              {
                instanceId,
                driver,
                enabled: true,
                installed: true,
                version: "test",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
                slashCommands: [],
                skills: [],
              },
            ]),
            adapterRegistry: Adapters.layerFromAdapters([adapter]),
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
      );
      yield* Effect.gen(function* () {
        const git = yield* Git.GitVcsDriver;
        const projects = yield* ProjectService;
        const threads = yield* ThreadManagementService;
        const service = yield* Service.SwarmService;
        const run = (...args: string[]) =>
          git.execute({ cwd, operation: "Swarm.launchFixture", args });
        yield* run("init", "-b", "main");
        yield* run("config", "user.name", "Worker");
        yield* run("config", "user.email", "worker@example.com");
        yield* run("commit", "--allow-empty", "-m", "base");
        yield* projects.create({
          commandId: CommandId.make("project"),
          projectId,
          title: "Repository",
          workspaceRoot: cwd,
        });
        yield* threads.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          threadId: owner.thread.threadId,
          projectId,
          commandId: CommandId.make("owner"),
          modelSelection: { instanceId, model },
          title: "Owner",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
        });
        const scope = {
          ...owner,
          environmentId: EnvironmentId.make("env-local"),
          thread: { ...owner.thread, providerInstanceId: instanceId },
        };
        const { swarm } = yield* service.manage(scope, { action: "create", title: "Review" });
        yield* run("commit", "--allow-empty", "-m", "later");
        const added = yield* service.manage(scope, {
          action: "add",
          name: "dev",
          brief: "Review",
          workspace: "worktree",
          swarmId: swarm.swarmId,
        });
        const peer = added.peers[0]!;
        const { threadId } = peer;
        yield* threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
          ),
          Stream.runHead,
        );
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        expect(thread.branch).toBe(branchName(swarm.swarmId, "dev"));
        expect(thread.lineage).toEqual({
          parentThreadId: owner.thread.threadId,
          relationshipToParent: null,
          rootThreadId: owner.thread.threadId,
          swarmPeer: true,
        });
        expect(thread.swarm).toMatchObject({
          swarmId: swarm.swarmId,
          name: "dev",
          coordinatorThreadId: owner.thread.threadId,
        });
        expect(thread.worktreePath).toBeTruthy();
        const worktree = thread.worktreePath!;
        expect((yield* git.resolveCommit({ cwd: worktree, revision: "HEAD" })).commitSha).toBe(
          swarm.baseCommit,
        );
        expect((yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha).not.toBe(
          swarm.baseCommit,
        );

        const worker = yield* OrchestrationEffectWorkerV2;
        yield* worker.drain();
        yield* threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.runHead,
        );
        const swarmId = swarm.swarmId;
        yield* service.post("user", { swarmId, text: "A reference to @dev." });
        yield* worker.drain();
        expect(steered).toEqual([]);
        yield* service.post("user", { swarmId, text: "Urgent board update", steer: ["dev"] });
        yield* worker.drain();
        expect(steered).toHaveLength(1);
        expect(steered[0]).toContain("A reference to @dev.");
        expect(steered[0]).toContain("Urgent board update");
        yield* service.post("user", { swarmId, text: "After your turn", wake: ["dev"] });
        yield* worker.drain();
        expect(steered).toHaveLength(1);
        expect(turns).toHaveLength(1);
        expect((yield* threads.getThreadRecords(threadId, ["runs"])).runs).toHaveLength(1);

        // Steering a peer whose turn is still preparing/starting (no running provider turn yet)
        // must queue cleanly rather than failing with ThreadManagementNoSteerableRunError.
        const addedStarting = yield* service.manage(scope, {
          action: "add",
          name: "starting",
          brief: "Prepare",
          workspace: "worktree",
          swarmId,
        });
        const startingPeer = addedStarting.peers.find(
          (candidate) => candidate.name === "starting",
        )!;
        const steerStarting = yield* service.post("user", {
          swarmId,
          text: "Steer before provider turn starts",
          steer: ["starting", "coordinator"],
        });
        const afterSteer = yield* service.details(swarmId);
        expect(afterSteer.peers.find((candidate) => candidate.name === "starting")).toMatchObject({
          state: "working",
          lastError: null,
          lastReadSeq: steerStarting.seq,
        });
        const boardMessages = (yield* service.page({ swarmId })).messages;
        expect(boardMessages.filter((message) => message.kind === "error")).toEqual([]);
        expect(
          (yield* threads.getThreadRecords(startingPeer.threadId, ["runs"])).runs.length,
        ).toBeGreaterThanOrEqual(2);
        expect(
          (yield* threads.getThreadRecords(owner.thread.threadId, ["runs"])).runs.length,
        ).toBeGreaterThanOrEqual(1);

        const addedByUser = yield* service.manage("user", {
          action: "add",
          name: "helper",
          brief: "Help",
          swarmId,
        });
        const helper = addedByUser.peers.find((candidate) => candidate.name === "helper")!;
        expect(helper).toMatchObject({ spawnedBy: "user", model, workspaceMode: "inherit" });
        const helperRecords = yield* threads.getThreadRecords(helper.threadId, ["messages"]);
        expect(helperRecords.thread).toMatchObject({
          createdBy: "user",
          runtimeMode: "full-access",
          lineage: { parentThreadId: owner.thread.threadId, swarmPeer: true },
        });
        expect(helperRecords.messages[0]).toMatchObject({ createdBy: "user" });
        expect(helperRecords.messages[0]?.senderThreadId).toBeUndefined();
        const linked = service.manage("user", {
          action: "add",
          name: "remote",
          brief: "Help",
          swarmId,
          target: { environmentId: EnvironmentId.make("elsewhere") },
        });
        expect((yield* Effect.flip(linked)).message).toBe(
          "Adding agents on a linked machine from the UI is not supported yet.",
        );

        for (const id of [threadId, startingPeer.threadId, helper.threadId])
          yield* threads.dispatch({
            type: "thread.stop",
            threadId: id,
            commandId: CommandId.make(`stop:${id}`),
          });
        yield* worker.drain();
        const ended = (yield* threads.getThreadShell(threadId))!;
        expect(ended.activeRunId).toBeNull();
        expect(ended.latestRunId).not.toBeNull();
        const host = yield* makeLocalHost.pipe(
          Effect.provideService(ThreadManagementService, {
            ...threads,
            getThreadShell: (id) =>
              id === threadId
                ? Effect.succeed({
                    ...ended,
                    pendingBackgroundTasks: [{ taskId: "server", kind: "command" as const }],
                  })
                : threads.getThreadShell(id),
          }),
        );
        expect(yield* host.snapshot(threadId)).toMatchObject({
          busy: false,
          runBusy: false,
          runId: ended.latestRunId,
        });
        expect(yield* host.prepareWake(swarm, peer)).toBe(false);
        // A deleted peer has no thread left to ask, and must not keep the swarm from settling.
        yield* threads.dispatch({
          type: "thread.delete",
          threadId: startingPeer.threadId,
          commandId: CommandId.make("delete-peer"),
        });
        const settled = yield* service.manage("user", { action: "settle", swarmId });
        expect(settled.stranded).toBeUndefined();
        expect(settled.swarm.status).toBe("settled");
        const archived = (yield* threads.getThreadRecords(threadId, [])).thread;
        expect(archived.archivedAt).not.toBeNull();
        expect(archived.worktreePath).toBe(worktree);
        expect(archived.branch).toBe(thread.branch);
        expect(yield* fs.exists(worktree)).toBe(false);
        const isManaged = yield* makeIsManagedWorktreePath;
        expect(yield* isManaged(worktree), worktree).toBe(true);
        expect(yield* git.listLocalBranchNames(cwd)).toEqual(["main"]);
        const wake = yield* service.post("user", { swarmId, text: "Review again", wake: ["dev"] });
        const reopened = yield* service.details(swarmId);
        expect(reopened.swarm.status).toBe("active");
        expect(reopened.peers.find((p) => p.threadId === threadId)).toMatchObject({
          lastReadSeq: wake.seq,
          lastError: null,
        });
        expect((yield* threads.getThreadShell(threadId))?.archivedAt).toBeNull();
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* git.readCurrentBranch(worktree)).toBe(branchName(swarmId, "dev"));
        yield* worker.drain();
        yield* threads.dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make("stop-reopened"),
        });
        yield* worker.drain();
        const sharedTopLevel = ThreadId.make("top-level-shared");
        const localEnv = `${worktree}/.env`;
        yield* fs.writeFileString(localEnv, "SECRET=1\n");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-shared-top-level"),
          threadId: sharedTopLevel,
          projectId: thread.projectId,
          title: "Shared checkout thread",
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: thread.branch,
          worktreePath: worktree,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const reopenedPeer = (yield* service.details(swarmId)).peers.find(
          (p) => p.threadId === threadId,
        )!;
        expect((yield* host.inspect(swarm, reopenedPeer)).working).toBe(true);
        const refusedRemove = yield* Effect.flip(host.remove(swarm, reopenedPeer, true));
        expect(refusedRemove.message).toBe(
          `Worktree is still used by thread(s) ${sharedTopLevel}. Worktree retained. ` +
            "Settle, archive, or delete those threads (or settle/kill their swarm), " +
            "or pass force: true and removeSharedWorktrees: true to remove it anyway.",
        );
        expect(yield* fs.exists(localEnv)).toBe(true);
        yield* threads.dispatch({
          type: "thread.delete",
          threadId: sharedTopLevel,
          commandId: CommandId.make("delete-shared-top-level"),
        });
        // A peer of a separate swarm inheriting this checkout must also block removal.
        const nestedScope = {
          ...scope,
          requestNamespace: "dev-nested",
          thread: { ...scope.thread, threadId },
        };
        const nested = yield* service.manage(nestedScope, { action: "create", title: "Nested" });
        const nestedAdded = yield* service.manage(nestedScope, {
          action: "add",
          name: "sub",
          brief: "Hold",
          workspace: "inherit",
          swarmId: nested.swarm.swarmId,
        });
        const nestedPeer = nestedAdded.peers[0]!;
        yield* worker.drain();
        yield* threads.dispatch({
          type: "thread.stop",
          threadId: nestedPeer.threadId,
          commandId: CommandId.make("stop-nested-peer"),
        });
        yield* worker.drain();
        expect((yield* host.inspect(swarm, reopenedPeer)).working).toBe(true);
        const refusedNested = yield* Effect.flip(host.remove(swarm, reopenedPeer, true));
        expect(refusedNested.message).toBe(
          `Worktree is still used by thread(s) ${nestedPeer.threadId}. Worktree retained. ` +
            "Settle, archive, or delete those threads (or settle/kill their swarm), " +
            "or pass force: true and removeSharedWorktrees: true to remove it anyway.",
        );
        const refusedWithoutForce = yield* Effect.flip(
          host.remove(swarm, reopenedPeer, false, true),
        );
        expect(refusedWithoutForce.message).toBe(refusedNested.message);
        expect(yield* fs.exists(localEnv)).toBe(true);
        const refusedSettle = yield* Effect.flip(
          service.manage("user", {
            action: "settle",
            swarmId,
            force: true,
            removeSharedWorktrees: false,
          }),
        );
        expect(refusedSettle.message).toBe(refusedNested.message);
        expect(yield* fs.exists(localEnv)).toBe(true);
        const settledShared = yield* service.manage("user", {
          action: "settle",
          swarmId,
          force: true,
          removeSharedWorktrees: true,
        });
        expect(settledShared.swarm.status).toBe("settled");
        expect(settledShared.notice).toContain(worktree);
        expect(settledShared.notice).toContain(nestedPeer.threadId);
        const board = yield* service.read(scope, { swarmId, afterSeq: 0 });
        expect(
          board.messages.some(
            (message) =>
              message.text.includes(`Removed worktree ${worktree}`) &&
              message.text.includes(nestedPeer.threadId),
          ),
        ).toBe(true);
        expect(yield* fs.exists(worktree)).toBe(false);
        yield* threads.dispatch({
          type: "thread.delete",
          threadId: nestedPeer.threadId,
          commandId: CommandId.make("delete-nested-peer"),
        });
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("forwards removeSharedWorktrees and removed worktree details through SwarmLink", () =>
  Effect.gen(function* () {
    const ownerEnv = EnvironmentId.make("env-owner");
    const remoteEnv = EnvironmentId.make("env-remote");
    const sharedThreadId = ThreadId.make("thread-shared-blocker");
    const remoteWorktree = "/tmp/shared-remote-wt";
    const remoteBranch = branchName("sw-1", "dev");
    const received: Array<{ force: boolean; removeSharedWorktrees: boolean }> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const swarm = {
      swarmId: "sw-1",
      projectId: ProjectId.make("proj-1"),
      coordinatorThreadId: ThreadId.make("coord-1"),
      title: "Linked",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      status: "active" as const,
      createdAt: "2026-12-30T00:00:00.000Z",
      settledAt: null,
      stallTimeoutSeconds: 600,
    };
    const peer = {
      swarmId: "sw-1",
      name: "dev",
      threadId: ThreadId.make("peer-1"),
      brief: "Work",
      spawnedBy: "coordinator",
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "model",
      options: [],
      environmentId: remoteEnv,
      workspaceMode: "worktree" as const,
      worktreePath: remoteWorktree,
      branch: remoteBranch,
      state: "waiting" as const,
      lastError: null,
      lastReadSeq: 0,
      joinedAt: "2026-12-30T00:00:00.000Z",
      killedAt: null,
      tokens: { input: 0, output: 0, total: 0, status: "complete" as const },
      quota: null,
    };
    const remoteLocal = {
      here: remoteEnv,
      stored: () =>
        Effect.succeed({
          id: peer.threadId,
          projectId: swarm.projectId,
          worktreePath: remoteWorktree,
          branch: remoteBranch,
          deletedAt: null,
          runtimeMode: "full-access",
          interactionMode: "default",
          linkOrigin: { sessionId: "link-session" },
        }),
      inspect: () =>
        Effect.succeed({
          name: peer.name,
          worktreePath: remoteWorktree,
          branch: remoteBranch,
          working: true,
          dirty: true,
          ignoredFiles: [".env"],
          ignoredTruncated: true,
          unmerged: false,
        }),
      isWorking: () => Effect.succeed(false),
      remove: (_s: unknown, _p: unknown, force: boolean, removeSharedWorktrees = false) =>
        Effect.gen(function* () {
          received.push({ force, removeSharedWorktrees });
          if (!(force && removeSharedWorktrees))
            return yield* invalid(
              `Worktree is still used by thread(s) ${sharedThreadId}. Worktree retained.`,
            );
          return { worktreePath: remoteWorktree, sharedThreadIds: [sharedThreadId] };
        }),
    } as unknown as Parameters<typeof SwarmLink.makeBridge>[0];
    const remoteBridge = yield* SwarmLink.makeBridge(remoteLocal).pipe(
      Effect.provideService(PeerLinks.PeerLinks, {
        disabled: undefined,
        resolve: () => Effect.die("unused"),
      } as unknown as PeerLinks.PeerLinks["Service"]),
      Effect.provideService(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: () => Effect.die("unused"),
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused")),
      ),
    );
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const raw =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        seenBodies.push(parsed);
        const answer = yield* remoteBridge
          .handle("link-session", "full-access", parsed)
          .pipe(Effect.catch((error) => Effect.succeed({ error: error.message })));
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(answer), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const ownerBridge = yield* SwarmLink.makeBridge({ here: ownerEnv } as unknown as Parameters<
      typeof SwarmLink.makeBridge
    >[0]).pipe(
      Effect.provideService(PeerLinks.PeerLinks, {
        disabled: undefined,
        resolve: () => Effect.succeed({ url: "http://remote.test", token: "tok" }),
      } as unknown as PeerLinks.PeerLinks["Service"]),
      Effect.provideService(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: () => Effect.die("unused"),
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const refused = yield* Effect.flip(ownerBridge.host.remove(swarm, peer, true, false));
    expect(refused.message).toContain("still stopping");
    expect(seenBodies[0]).not.toHaveProperty("removeSharedWorktrees");
    const removed = yield* ownerBridge.host.remove(swarm, peer, true, true);
    expect(seenBodies[1]?.["removeSharedWorktrees"]).toBe(true);
    expect(received).toEqual([{ force: true, removeSharedWorktrees: true }]);
    expect(removed).toEqual({
      worktreePath: remoteWorktree,
      sharedThreadIds: [sharedThreadId],
    });
    const { engine, host, add, swarmId, messages, removed: removals } = yield* setup();
    host.inspect = () => ownerBridge.host.inspect(swarm, peer);
    yield* add(peer.name);
    const blocked = yield* engine.manage(owner, { swarmId, action: "settle" });
    expect(blocked.stranded).toMatchObject([{ name: peer.name, dirty: true, working: true }]);
    expect(blocked.stranded?.[0]).not.toHaveProperty("ignoredFiles");
    expect(blocked.notice).toContain(".env");
    expect(blocked.notice).toMatch(/incomplete/i);
    yield* engine.manage(owner, { swarmId, action: "kill", name: peer.name });
    const note = (yield* messages()).at(-1)?.text;
    expect(note).toContain(".env");
    expect(note).toMatch(/incomplete/i);
    expect(removals).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("isolates corrupt swarm rows during tick so healthy swarms still wake", () =>
  Effect.gen(function* () {
    const { engine, sent, swarmId, add, finish } = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* add("broken-peer");
    yield* finish("broken-peer");

    const second = yield* engine.manage(owner, {
      action: "create",
      title: "Healthy Swarm",
      stallTimeoutSeconds: 600,
    });
    const healthyId = second.swarm.swarmId;
    yield* engine.manage(owner, {
      action: "add",
      name: "healthy-peer",
      swarmId: healthyId,
      brief: "Work",
      workspace: "worktree",
      target: { providerInstanceId: ProviderInstanceId.make("account2"), model: "reviewer" },
    });
    yield* engine.reconcile(healthyId, ThreadId.make("healthy-peer"));

    // Queue unread wakes on both swarms, then corrupt the first swarm's payload row.
    yield* sql`UPDATE swarm_inbox SET pending = read_seq + 1, retry_at = 0 WHERE swarm_id = ${swarmId} AND name = 'broken-peer'`;
    yield* sql`UPDATE message_swarms SET payload = '{"broken":true}' WHERE id = ${swarmId}`;
    yield* engine.post("user", { swarmId: healthyId, text: "Ping healthy peer" });
    yield* sql`UPDATE swarm_inbox SET pending = read_seq + 1, retry_at = 0 WHERE swarm_id = ${healthyId} AND name = 'healthy-peer'`;

    sent.length = 0;
    yield* engine.tick();

    expect(sent.some((item) => item.name === "healthy-peer")).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.live(
  "creates a swarm from the fetched remote branch when startFromOrigin is true and creates none when fetch fails",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped();
      const remote = path.join(rootDir, "origin.git");
      const upstream = path.join(rootDir, "upstream");
      const cwd = path.join(rootDir, "local");
      yield* fs.makeDirectory(upstream);
      yield* fs.makeDirectory(cwd);
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const model = "reviewer";
      const scripted = Support.makeScriptedProviderAdapter({
        driver,
        instanceId,
        model,
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns: [],
      });
      const services = Service.layer.pipe(
        Layer.provideMerge(
          Support.makeMcpTestBaseLayer({
            worktreeRestore: ProviderTurnStartFixtures.layerRestore,
            providerRegistry: Providers.layer([
              {
                instanceId,
                driver,
                enabled: true,
                installed: true,
                version: "test",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00.000Z",
                models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
                slashCommands: [],
                skills: [],
              },
            ]),
            adapterRegistry: Adapters.layerFromAdapters([scripted]),
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
      );
      yield* Effect.gen(function* () {
        const git = yield* Git.GitVcsDriver;
        const projects = yield* ProjectService;
        const threads = yield* ThreadManagementService;
        const service = yield* Service.SwarmService;
        const sql = yield* SqlClient.SqlClient;
        const run = (repo: string, ...args: string[]) =>
          git.execute({ cwd: repo, operation: "Swarm.startFromOriginFixture", args });

        yield* run(rootDir, "init", "--bare", remote);
        yield* run(upstream, "init", "-b", "main");
        yield* run(upstream, "config", "user.name", "Worker");
        yield* run(upstream, "config", "user.email", "worker@example.com");
        yield* run(upstream, "commit", "--allow-empty", "-m", "base");
        yield* run(upstream, "remote", "add", "origin", remote);
        yield* run(upstream, "push", "-u", "origin", "main");
        yield* run(rootDir, "clone", remote, cwd);
        yield* run(cwd, "config", "user.name", "Worker");
        yield* run(cwd, "config", "user.email", "worker@example.com");
        const localCommit = (yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha;

        // Advance origin/main ahead of the local checkout.
        yield* run(upstream, "commit", "--allow-empty", "-m", "remote-tip");
        yield* run(upstream, "push", "origin", "main");
        const remoteCommit = (yield* git.resolveCommit({ cwd: upstream, revision: "HEAD" }))
          .commitSha;
        expect(remoteCommit).not.toBe(localCommit);

        yield* projects.create({
          commandId: CommandId.make("project-origin"),
          projectId,
          title: "Repository",
          workspaceRoot: cwd,
        });
        yield* threads.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          threadId: owner.thread.threadId,
          projectId,
          commandId: CommandId.make("owner-origin"),
          modelSelection: { instanceId, model },
          title: "Owner",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
        });
        const scope = {
          ...owner,
          environmentId: EnvironmentId.make("env-local"),
          thread: { ...owner.thread, providerInstanceId: instanceId },
        };

        // Missing remote branch returns null from fetchWorktreeBaseCommit and creates no swarm.
        const missingRef = yield* Effect.flip(
          service.manage(scope, {
            action: "create",
            title: "Missing Remote Branch",
            baseBranch: "does-not-exist",
            startFromOrigin: true,
          }),
        );
        expect(missingRef.message).toBe(
          'Could not fetch remote tracking ref for "does-not-exist". No swarm was created.',
        );
        expect(yield* sql`SELECT id FROM message_swarms`).toEqual([]);

        // Unreachable remote fails with Git's reason and creates no swarm.
        yield* run(cwd, "remote", "set-url", "origin", path.join(rootDir, "missing-origin.git"));
        const failedFetch = yield* Effect.flip(
          service.manage(scope, {
            action: "create",
            title: "Broken Remote",
            baseBranch: "main",
            startFromOrigin: true,
          }),
        );
        expect(failedFetch.message.length).toBeGreaterThan(0);
        expect(yield* sql`SELECT id FROM message_swarms`).toEqual([]);

        // Valid remote creates the swarm pinned to the fetched remote tip.
        yield* run(cwd, "remote", "set-url", "origin", remote);
        const created = yield* service.manage(scope, {
          action: "create",
          title: "From Origin",
          baseBranch: "main",
          startFromOrigin: true,
        });
        expect(created.swarm.baseBranch).toBe("origin/main");
        expect(created.swarm.baseCommit).toBe(remoteCommit);
        expect(created.swarm.baseCommit).not.toBe(localCommit);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("posts each deleted worktree to the board before a later settle removal fails", () =>
  Effect.gen(function* () {
    const sharedThreadId = ThreadId.make("thread-shared-partial");
    const base = yield* setup();
    const partialEngine = yield* makeEngine({
      ...base.host,
      remove: (_, p) =>
        p.name === "first"
          ? Effect.succeed({ worktreePath: "/first", sharedThreadIds: [sharedThreadId] })
          : Effect.fail(invalid("second worktree locked")),
    });
    const { swarm } = yield* partialEngine.manage(owner, {
      action: "create",
      title: "Partial",
      stallTimeoutSeconds: 600,
    });
    const swarmId = swarm.swarmId;
    yield* partialEngine.manage(owner, {
      action: "add",
      name: "first",
      swarmId,
      brief: "First",
      workspace: "worktree",
    });
    yield* partialEngine.manage(owner, {
      action: "add",
      name: "second",
      swarmId,
      brief: "Second",
      workspace: "worktree",
    });
    const failure = yield* Effect.flip(
      partialEngine.manage(owner, {
        action: "settle",
        swarmId,
        force: true,
        removeSharedWorktrees: true,
      }),
    );
    expect(failure.message).toContain("second worktree locked");
    const board = yield* partialEngine.read(owner, { swarmId, afterSeq: 0 });
    expect(
      board.messages.some(
        (message) =>
          message.text ===
          `Removed worktree /first (peer first; also used by thread(s) ${sharedThreadId}).`,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(layer)),
);
