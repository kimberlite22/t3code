import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:hidden-threads");
const environmentId = EnvironmentId.make("env-local");
const modelSelection = { instanceId, model: "gpt-5" };
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed for these commands"),
};

const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-18T00:00:00.000Z",
  models: [
    { slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: { optionDescriptors: [] } },
  ],
  slashCommands: [],
  skills: [],
};

const layerSeed = Layer.effectDiscard(
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:hidden-threads"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "t3code",
        workspaceRoot: process.cwd(),
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
  }),
);

const layerTest = Layer.mergeAll(
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.layerThreadToolkit,
  McpHttpServer.layerProjectRegistration,
).pipe(
  Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(layerSeed),
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "hidden-threads",
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      providerRegistry: ProviderRegistryMock.layer([provider]),
    }),
  ),
);

const initializePayload = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "hidden-threads", version: "1" },
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: initializePayload.clientInfo,
  initializePayload,
  getClient: Effect.die("unused"),
});

const agentIn = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `session:${threadId}`,
  thread: { threadId, providerSessionId: "session", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const externalClient: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:outside",
  thread: undefined,
  client: { sessionId: "outside", label: "Outside", access: "full-access", linked: false },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );
const succeed = <A>(...args: Parameters<typeof call>) =>
  call(...args).pipe(
    Effect.map((result) => {
      assert.isFalse(result.isError, JSON.stringify(result.content));
      return result.structuredContent as A;
    }),
  );
const failure = (...args: Parameters<typeof call>) =>
  call(...args).pipe(
    Effect.map((result) => {
      const [content] = result.content;
      assert.isTrue(result.isError, JSON.stringify(result.structuredContent));
      return content?.type === "text"
        ? (JSON.parse(content.text) as { code: string; message: string })
        : assert.fail("expected a text failure");
    }),
  );

const createThread = Effect.fn(function* (name: string, title: string) {
  const threadId = ThreadId.make(`thread:${name}`);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId,
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

/** A thread the user started, with the active run an agent needs to act from it. */
const startThread = Effect.fn(function* (name: string, title: string) {
  const threadId = yield* createThread(name, title);
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`start:${name}`),
    threadId,
    messageId: MessageId.make(`message:${name}`),
    text: `Work on ${title}.`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  return threadId;
});
const setHidden = (threadId: ThreadId, hidden: boolean, key: string) =>
  Orchestrator.OrchestratorV2.pipe(
    Effect.flatMap((orchestrator) =>
      orchestrator.dispatch({
        type: "thread.agent-visibility.set",
        commandId: CommandId.make(`visibility:${key}`),
        threadId,
        hidden,
      }),
    ),
  );

type Listed = { readonly threads: ReadonlyArray<{ readonly threadId: ThreadId }> };
type Matches = { readonly matches: ReadonlyArray<{ readonly threadId: ThreadId }> };

it.layer(layerTest)("threads the user hides from agents", (it) => {
  it.effect("do not exist for any agent but their own, until the user shows them again", () =>
    Effect.gen(function* () {
      const hidden = yield* startThread("pelican", "Pelican migration");
      const nearMissId = `thread_${hidden}`;
      const other = yield* startThread("other", "Something else");
      const search = yield* ThreadSearch.ThreadSearch;
      const listedBy = (scope: McpInvocationContext.McpInvocationScope) =>
        succeed<Listed>(scope, "t3_thread_list", {
          allProjects: true,
          includeSubagents: true,
        }).pipe(Effect.map(({ threads }) => threads.map((thread) => thread.threadId)));
      const foundBy = (scope: McpInvocationContext.McpInvocationScope) =>
        succeed<Matches>(scope, "t3_thread_search", { query: "pelican" }).pipe(
          Effect.map(({ matches }) => matches.map((match) => match.threadId)),
        );
      for (const scope of [agentIn(other), externalClient]) {
        assert.include(yield* listedBy(scope), hidden);
        assert.include(yield* foundBy(scope), hidden);
        const nearMiss = yield* failure(scope, "t3_thread_read", { threadId: nearMissId });
        assert.include(nearMiss.message.replaceAll(nearMissId, ""), hidden);
      }

      yield* setHidden(hidden, true, "hide-pelican");
      for (const scope of [agentIn(other), externalClient]) {
        assert.notInclude(yield* listedBy(scope), hidden);
        assert.notInclude(yield* foundBy(scope), hidden);
        for (const [tool, args] of [
          ["t3_thread_read", {}],
          ["t3_thread_send", { message: "Hello" }],
          ["t3_thread_interrupt", {}],
          ["t3_thread_update", { action: "rename", title: "Found you" }],
          ["t3_thread_organize", { action: "pin" }],
        ] as const) {
          const refused = yield* failure(scope, tool, { ...args, threadId: hidden });
          const nearMiss = yield* failure(scope, tool, { ...args, threadId: nearMissId });
          const missing = yield* failure(scope, tool, { ...args, threadId: "thread:never" });
          assert.equal(refused.code, "thread_not_found", tool);
          // Both answers name the id that was asked for, and differ in nothing else.
          assert.equal(
            refused.message.replaceAll(hidden, "ID"),
            missing.message.replaceAll("thread:never", "ID"),
            tool,
          );
          assert.notInclude(nearMiss.message.replaceAll(nearMissId, ""), hidden, tool);
        }
      }

      // Its own agent and the user's search still find it.
      assert.include(yield* listedBy(agentIn(hidden)), hidden);
      yield* succeed(agentIn(hidden), "t3_thread_read", { threadId: hidden });
      assert.include(
        (yield* search.search({ query: "pelican" })).matches.map((match) => match.threadId),
        hidden,
      );

      yield* setHidden(hidden, false, "show-pelican");
      assert.include(yield* listedBy(externalClient), hidden);
      yield* succeed(agentIn(other), "t3_thread_read", { threadId: hidden });
    }),
  );

  it.effect("reach other threads as the user would, and leave no way back", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const hidden = yield* startThread("heron", "Heron plan");
      const before = yield* createThread("before", "Before");
      const after = yield* createThread("after", "After");
      const agent = agentIn(hidden);

      // Sent while visible: attributed then, redacted from reads once the thread is hidden.
      yield* succeed(agent, "t3_thread_send", { threadId: before, message: "Before hiding." });
      const read = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        succeed<unknown>(scope, "t3_thread_read", { threadId }).pipe(
          Effect.map((result) => JSON.stringify(result)),
        );
      assert.include(yield* read(externalClient, before), hidden);

      yield* setHidden(hidden, true, "hide-heron");
      yield* read(agent, before);
      yield* succeed(agent, "t3_thread_send", { threadId: after, message: "After hiding." });
      const sent = (yield* projections.getThreadProjection(after)).messages.find(
        (message) => message.text === "After hiding.",
      );
      assert.isDefined(sent);
      assert.equal(sent!.createdBy, "user");
      assert.equal(sent!.creationSource, "web");
      assert.isUndefined(sent!.senderThreadId);
      assert.notInclude(JSON.stringify(yield* projections.getThreadProjection(after)), hidden);
      const beforeRead = yield* read(externalClient, before);
      assert.include(beforeRead, "Before hiding.");
      assert.notInclude(beforeRead, hidden);
      const afterRead = yield* read(agentIn(after), after);
      assert.include(afterRead, "After hiding.");
      assert.notInclude(afterRead, hidden);
      assert.equal(
        (yield* failure(agentIn(after), "t3_thread_read", { threadId: hidden })).code,
        "thread_not_found",
      );

      // As the user's own text, this would sign the provider account out.
      for (const [tool, args] of [
        ["t3_thread_send", { threadId: after, message: "/logout" }],
        ["t3_thread_launch", { projectId, title: "Out", modelSelection, message: " /Logout " }],
        ["create_threads", { threads: [{ prompt: "/logout" }] }],
      ] as const) {
        const refused = yield* failure(agent, tool, args);
        assert.equal(refused.code, "invalid_request", tool);
        assert.include(refused.message, "only the user can sign a provider account out", tool);
      }
      assert.isFalse(
        (yield* projections.getThreadProjection(after)).messages.some(({ text }) =>
          text.includes("/logout"),
        ),
      );

      const { threadId: launched } = yield* succeed<{ threadId: ThreadId }>(
        agent,
        "t3_thread_launch",
        { projectId, title: "Launched", modelSelection, message: "Start here." },
      );
      const projection = yield* projections.getThreadProjection(launched);
      assert.equal(projection.thread.createdBy, "user");
      assert.equal(projection.thread.creationSource, "web");
      assert.isTrue(projection.thread.startedByAgent);
      assert.notInclude(yield* read(externalClient, launched), "startedByAgent");
      const { threads: created } = yield* succeed<Listed>(agent, "create_threads", {
        threads: [{ prompt: "Start here too." }],
      });
      const createdThread = (yield* projections.getThreadProjection(created[0]!.threadId)).thread;
      assert.equal(createdThread.createdBy, "user");
      assert.isTrue(createdThread.startedByAgent);
      assert.isUndefined(createdThread.launchedFrom);
      assert.deepEqual(
        projection.messages.map(({ text, createdBy, creationSource, senderThreadId }) => ({
          text,
          createdBy,
          creationSource,
          senderThreadId,
        })),
        [
          {
            text: "Start here.",
            createdBy: "user",
            creationSource: "web",
            senderThreadId: undefined,
          },
        ],
      );
      assert.notInclude(JSON.stringify(projection), hidden);
    }),
  );

  it.effect("can delegate a task without the task learning who asked", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const hidden = yield* startThread("egret", "Egret plan");
      yield* setHidden(hidden, true, "hide-egret");
      const task = yield* succeed<{ taskId: string; childThreadId: ThreadId }>(
        agentIn(hidden),
        "delegate_task",
        { task: "Do the work.", target: { providerInstanceId: instanceId, model: "gpt-5" } },
      );
      const child = yield* projections.getThreadProjection(task.childThreadId);
      // Completion still routes to the parent; only what agents read leaves it out.
      assert.equal(child.thread.lineage.parentThreadId, hidden);
      yield* succeed(agentIn(hidden), "task_status", { taskId: task.taskId });
      for (const scope of [agentIn(task.childThreadId), externalClient]) {
        const read = yield* succeed<unknown>(scope, "t3_thread_read", {
          threadId: task.childThreadId,
        });
        assert.notInclude(JSON.stringify(read), hidden);
      }
      assert.isTrue(child.messages.every((message) => message.senderThreadId === undefined));
      assert.equal(
        (yield* failure(agentIn(task.childThreadId), "t3_thread_send", {
          threadId: hidden,
          message: "Who are you?",
        })).code,
        "thread_not_found",
      );
    }),
  );

  it.effect(
    "hides delegatedFrom from agents on linked remote delegations while preserving it internally",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const remoteParentId = ThreadId.make("thread:remote-secret-parent");
        const linkedHiddenClient: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:linked-hidden",
          thread: undefined,
          client: {
            sessionId: "linked-session",
            label: "Laptop",
            access: "full-access",
            linked: true,
            sourceHidden: true,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        };
        const { threadId: remoteTaskId } = yield* succeed<{ threadId: ThreadId }>(
          linkedHiddenClient,
          "t3_thread_launch",
          {
            projectId,
            title: "Delegated task",
            modelSelection,
            message: "Run remotely.",
            delegatedFrom: {
              environmentId: EnvironmentId.make("env-remote"),
              threadId: remoteParentId,
              title: "Another thread",
            },
          },
        );
        const stored = yield* projections.getThreadProjection(remoteTaskId);
        assert.deepEqual(stored.thread.delegatedFrom, {
          environmentId: EnvironmentId.make("env-remote"),
          threadId: remoteParentId,
          title: "Another thread",
        });
        assert.equal(stored.thread.delegatedFromHidden, true);
        assert.equal(stored.thread.createdBy, "agent");
        assert.equal(stored.thread.creationSource, "mcp");

        for (const scope of [agentIn(remoteTaskId), externalClient]) {
          const read = yield* succeed<unknown>(scope, "t3_thread_read", { threadId: remoteTaskId });
          assert.notInclude(JSON.stringify(read), remoteParentId);
          assert.notInclude(JSON.stringify(read), "delegatedFrom");
          const listed = yield* succeed<unknown>(scope, "t3_thread_list", {
            allProjects: true,
            includeSubagents: true,
          });
          assert.notInclude(JSON.stringify(listed), remoteParentId);
        }
      }),
  );
});
