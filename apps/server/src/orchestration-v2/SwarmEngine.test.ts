import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Support from "../../testkit/McpToolkitSupport.ts";
import * as Providers from "../provider/testUtils/providerRegistryMock.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as Service from "./SwarmService.ts";
import * as Adapters from "./ProviderAdapterRegistry.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import migration from "../persistence/Migrations/174_MessageSwarms.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import { makeEngine, type Host, type Snapshot } from "./SwarmEngine.ts";
import { branchName, inspectWorktree } from "./SwarmHost.ts";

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
  const sent: Array<{ name: string; text: string }> = [];
  const removed: string[] = [];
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
        failure: null,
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
    send: (_, p, text) =>
      Effect.sync(() => {
        sent.push({ name: p?.name ?? "coordinator", text });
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
      ...(from ? { workspace: "inherit" as const, inheritFrom: from } : {}),
      target: { providerInstanceId: ProviderInstanceId.make("account2"), model: "reviewer" },
    });
  const finish = (name: string) => engine.reconcile(swarmId, ThreadId.make(name));
  const messages = () => engine.page({ swarmId }).pipe(Effect.map((p) => p.messages));
  return { engine, host, sent, snapshots, removed, stopped, add, finish, swarmId, messages };
});
const layer = Layer.merge(NodeSqlite.layer({ filename: ":memory:" }), NodeCrypto.layerSecureRandom);
it.effect(
  "persists unread deltas, queues busy mentions and isolates silent peers and senders",
  () =>
    Effect.gen(function* () {
      const { engine, host, sent, swarmId, add, finish } = yield* setup();
      yield* add("one");
      yield* add("two");
      yield* finish("one");
      yield* finish("two");
      yield* engine.post("user", { swarmId, text: "A quiet note @all name@two.net" });
      expect(sent).toHaveLength(0);
      const first = yield* engine.post("user", {
        swarmId,
        text: "@ONE start",
        mentions: ["@one", "ONE"],
      });
      expect(first.mentions).toEqual(["one"]);
      expect(sent.map((r) => r.name)).toEqual(["one"]);
      expect(sent[0]?.text).toContain("A quiet note");
      yield* engine.post("user", { swarmId, text: "next", mentions: ["one"] });
      yield* engine.post("user", { swarmId, text: "@one final" });
      expect(sent).toHaveLength(1);
      const restarted = yield* makeEngine(host);
      yield* restarted.reconcile(swarmId, ThreadId.make("one"));
      expect(sent).toHaveLength(2);
      expect(sent[1]?.text).toContain("next");
      expect(sent[1]?.text).toContain("final");
      expect(sent[1]?.text).not.toContain("start");
      yield* restarted.post(actor("one"), { swarmId, text: "@everyone status" });
      expect(
        sent
          .slice(2)
          .map((r) => r.name)
          .sort(),
      ).toEqual(["coordinator", "two"]);
      yield* restarted.manage("user", { action: "kill", name: "two", swarmId });
      yield* restarted.post("user", { swarmId, text: "@everyone again" });
      yield* finish("one");
      expect(sent.filter((r) => r.name === "two")).toHaveLength(1);
      expect(sent.filter((r) => r.name === "coordinator")).toHaveLength(2);
      expect(
        (yield* restarted.manage(owner, { action: "status", swarmId })).peers.map((p) => p.state),
      ).toEqual(["working", "killed"]);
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
      yield* engine.post("user", { swarmId, text, attachments: [{ commit: "abcdef0" }] });
      expect(sent[0]?.text.length).toBeLessThan(12000);
      expect(sent[0]?.text).toContain("swarm_read");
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
        text: expect.stringMatching(/worker.*account2.*reviewer.*Quota exhausted/),
      });
      expect(sent.map((s) => s.name).sort()).toEqual(["coordinator", "lead"]);
      expect((yield* engine.details(swarmId)).peers[1]).toMatchObject({
        state: "error",
        lastError: "Quota exhausted",
      });
      snapshots.set("lead", { failure: "Provider crashed" });
      yield* finish("lead");
      expect((yield* messages()).at(-1)?.mentions).toEqual(["coordinator"]);
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "preflights all peers before cleanup, retains inherited folders and rolls up account observations",
  () =>
    Effect.gen(function* () {
      const { engine, swarmId, add, removed, messages } = yield* setup();
      yield* add("clean");
      yield* add("dirty");
      yield* add("ahead");
      yield* add("review", owner, "clean");
      const guarded = yield* engine.manage(owner, { swarmId, action: "settle" });
      expect(guarded.swarm.status).toBe("active");
      expect(guarded.stranded?.map((p) => p.name)).toEqual(["dirty", "ahead"]);
      expect(guarded.notice).toContain("force: true");
      expect(removed).toEqual([]);
      const result = yield* engine.manage("user", { swarmId, action: "settle", force: true });
      expect(removed).toEqual(["clean", "dirty", "ahead"]);
      expect(result.tokens).toEqual({ input: 28, output: 8, total: 36, status: "complete" });
      expect(result.peers[0]?.quota?.windows[0]?.usedPercent).toBe(73);
      expect(result.swarm.status).toBe("settled");
      expect((yield* messages()).at(-1)?.text).toContain("73");
      expect((yield* Effect.result(engine.post("user", { swarmId, text: "@everyone" })))._tag).toBe(
        "Failure",
      );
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
      expect((yield* messages()).at(-1)?.text).toContain("stallTimeoutSeconds=5");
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
      expect((yield* messages()).at(-1)?.text).toContain("No peers");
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
      yield* run(cwd, "commit", "--allow-empty", "-m", "base");
      const baseCommit = (yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha;
      const branch = branchName("demo", "worker");
      const worktreePath = path.join(dir, "worker");
      yield* git.createWorktree({
        cwd,
        path: worktreePath,
        refName: baseCommit,
        newRefName: branch,
      });
      const inspect = inspectWorktree(
        git,
        cwd,
        worktreePath,
        { name: "worker", worktreePath, branch, working: false, dirty: false, unmerged: false },
        { baseBranch: "main", baseCommit },
      );
      expect(yield* inspect).toMatchObject({ dirty: false, unmerged: false });
      yield* fs.writeFileString(path.join(worktreePath, "new.txt"), "work");
      expect((yield* inspect).dirty).toBe(true);
      yield* run(worktreePath, "add", "new.txt");
      yield* run(worktreePath, "commit", "-m", "change");
      expect(yield* inspect).toMatchObject({ dirty: false, unmerged: true });
      yield* run(cwd, "merge", "--ff-only", branch);
      expect((yield* inspect).unmerged).toBe(false);
      yield* git.removeWorktree({ cwd, path: worktreePath, force: false });
      expect(yield* fs.exists(worktreePath)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(gitLayer)),
);

it.live(
  "launches a peer through ThreadLaunchService from the pinned commit after main advances",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const model = "reviewer";
      const adapter = Support.makeScriptedProviderAdapter({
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
        expect(thread.worktreePath).toBeTruthy();
        const worktree = thread.worktreePath!;
        expect((yield* git.resolveCommit({ cwd: worktree, revision: "HEAD" })).commitSha).toBe(
          swarm.baseCommit,
        );
        expect((yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha).not.toBe(
          swarm.baseCommit,
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
