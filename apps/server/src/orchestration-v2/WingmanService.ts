import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  WingmanLookError,
  type WingmanLookInput,
  type WingmanLookResult,
  type WingmanSettings,
  type WingmanSetup,
} from "@t3tools/contracts/wingman";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { modelName, pickedForChecker } from "./checkerModel.ts";
import { isNativeMaintenanceCommand } from "@t3tools/contracts/orchestrationV2";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  correctionMessage,
  handoverMessage,
  lookSummary,
  WINGMAN_OUTPUT_SCHEMA,
  WINGMAN_STEP_TYPES,
  wingmanAgentTask,
  type WingmanCorrection,
  wingmanPrompt,
  type WingmanRecord,
} from "./wingman.ts";

const MINUTE = 60_000;
/** Until the next look after a correction, a compaction or a failed look, unless the interval is shorter. */
const SOON = 5 * MINUTE;
/** An agent that takes longer to look is stopped, because no other look starts until it ends. */
const AGENT_LOOK_LIMIT = 15 * MINUTE;
const STEP_LIMIT = 200;
/** Turns read for the user's messages. */
const RUN_WINDOW = 200;

interface Watch {
  readonly runId: RunId;
  /** The last look, or when the turn started. */
  lookedAt: number;
  soonAt: number | null;
  correction: WingmanCorrection | null;
  looking: boolean;
  /** The last look failed, which the thread already says. */
  failed: boolean;
  /** Wingman asked the turn to stop. */
  stopping: boolean;
  readonly ended: Deferred.Deferred<void>;
  /** The looks an agent did, which are not the watched agent's own work. */
  readonly agentLooks: Set<NodeId>;
}

interface Configuration extends Pick<
  WingmanSettings,
  "everyMinutes" | "agent" | "whenStuck" | "checks"
> {
  readonly on: boolean;
  readonly modelSelection: ModelSelection;
  readonly customChecks: string;
}

class LookFailed extends Schema.TaggedError<LookFailed>()("WingmanLookFailed", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class WingmanService extends Context.Service<
  WingmanService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Looks at a working agent now, and with `keepOn` keeps doing so. */
    readonly request: (
      input: WingmanLookInput,
    ) => Effect.Effect<WingmanLookResult, WingmanLookError>;
  }
>()("t3/orchestration-v2/WingmanService") {}

const isLive = (run: OrchestrationV2Run | undefined): run is OrchestrationV2Run =>
  run !== undefined &&
  (run.status === "preparing" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting");

// A subagent's own agent watches over it, and a workflow runs its threads itself.
const watchable = (thread: OrchestrationV2AppThread) =>
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.lineage.sideChat !== true &&
  thread.workflowRun === undefined;

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  /** One per working thread. A restart of the server forgets them, and its turns start over too. */
  const watches = new Map<ThreadId, Watch>();
  const timers = yield* FiberMap.make<ThreadId>();
  /** The looks agents are doing right now. */
  const answers = new Map<NodeId, Deferred.Deferred<OrchestrationV2Subagent>>();

  const configuration = Effect.fn("WingmanService.configuration")(function* (
    thread: OrchestrationV2AppThread,
    /** What one look was asked for with, on top of the thread's setup. */
    once?: WingmanSetup,
  ) {
    const current = resolveProjectSettings(yield* settings.getSettings, thread.projectId).settings;
    const { automatic, modelSelection, ...configured } = current.wingman;
    const own: WingmanSetup = { ...thread.wingman, ...once };
    return {
      ...configured,
      ...(own.everyMinutes === undefined ? {} : { everyMinutes: own.everyMinutes }),
      // An agent could not read a thread that is hidden from agents.
      agent: (own.agent ?? configured.agent) && thread.hiddenFromAgents !== true,
      // A swarm's coordinator watches over its agents.
      on:
        thread.wingman === undefined
          ? automatic && thread.swarm === undefined
          : thread.wingman.mode === "on",
      modelSelection: own.model ?? modelSelection ?? current.textGenerationModelSelection,
      customChecks: own.checks ?? "",
    } satisfies Configuration;
  });

  /** Adds a row about a look that the agent never gets. */
  const note = Effect.fn("WingmanService.note")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    outcome: "on_track" | "failed",
    summary: string,
  ) {
    const now = yield* DateTime.now;
    const at = DateTime.toEpochMillis(now);
    const notification: OrchestrationV2Notification = {
      source: { kind: "wingman" },
      sourceRunId: run.id,
      outcome: outcome === "failed" ? "failed" : "completed",
      summary: lookSummary(outcome, summary),
    };
    const commandId = CommandId.make(`server:wingman:note:${run.id}:${at}`);
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId, commandId }),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: run.id, signal: `wingman:${at}` }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "notification",
            ...notification,
          },
        },
      ],
    });
  });

  const asksUser = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
      .pipe(Effect.map(({ runtimeRequests }) => runtimeRequests.length > 0));

  const readRecord = Effect.fn("WingmanService.readRecord")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    { correction, agentLooks }: Watch,
  ) {
    const { runs, messages } = yield* projections.getThreadRecords(threadId, ["runs", "messages"], {
      latestRunLimit: RUN_WINDOW,
      messageRoles: ["user"],
    });
    const byWingman = new Set(
      messages.flatMap(({ id, notification }) =>
        notification?.source.kind === "wingman" ? [id] : [],
      ),
    );
    const started = runs
      .filter(
        ({ status, ordinal }) =>
          status !== "queued" && status !== "rolled_back" && ordinal <= run.ordinal,
      )
      .toSorted((left, right) => left.ordinal - right.ordinal);
    // The user's own /clear leaves the messages before it behind. Wingman's restart does not.
    const cleared = started.findLastIndex(
      ({ freshContext, userMessageId }) => freshContext === true && !byWingman.has(userMessageId),
    );
    const asked = new Set(started.slice(Math.max(0, cleared)).map(({ id }) => id));
    const previous = started.at(-2);
    const [steps, todo, replies] = yield* Effect.all(
      [
        projections.getTurnItemTail(threadId, {
          runIds: [run.id],
          types: WINGMAN_STEP_TYPES,
          limit: STEP_LIMIT + 1,
        }),
        projections.getTurnItemTail(threadId, {
          runIds: [run.id],
          types: ["todo_list"],
          limit: 1,
        }),
        previous === undefined || !asked.has(previous.id)
          ? Effect.succeed([])
          : projections.getTurnItemTail(threadId, {
              runIds: [previous.id],
              types: ["assistant_message"],
              limit: 1,
            }),
      ],
      { concurrency: 3 },
    );
    return {
      startedAt: DateTime.toEpochMillis(run.startedAt ?? run.requestedAt),
      now: yield* Clock.currentTimeMillis,
      requests: messages.flatMap(({ runId, notification, text, attachments }) =>
        runId !== null && asked.has(runId) && notification === undefined
          ? [{ text, attachments: attachments.length }]
          : [],
      ),
      replyBefore: replies
        .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
        .join(""),
      handover:
        run.freshContext === true && byWingman.has(run.userMessageId)
          ? (messages.find(({ id }) => id === run.userMessageId)?.text ?? "")
          : "",
      correction,
      todo: todo.flatMap((item) => (item.type === "todo_list" ? item.steps : [])),
      steps: steps
        .slice(0, STEP_LIMIT)
        .filter((item) => item.type !== "subagent" || !agentLooks.has(item.subagentId))
        .toReversed(),
      earlierSteps: steps.length > STEP_LIMIT,
    } satisfies WingmanRecord;
  });

  const folder = Effect.fn("WingmanService.folder")(function* (thread: OrchestrationV2AppThread) {
    const { worktreePath } = thread;
    if (
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return worktreePath;
    }
    const project = yield* projects.get(thread.projectId);
    return Option.isSome(project) ? project.value.workspaceRoot : process.cwd();
  });

  /** None once the watched turn ended, which leaves nothing to judge. */
  const lookAsAgent = Effect.fn("WingmanService.lookAsAgent")(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    watch: Watch,
    record: WingmanRecord,
    configured: Configuration,
  ) {
    const { rootNodeId } = run;
    if (rootNodeId === null) return Option.none();
    const command = `server:wingman:look:${yield* random.uuidV4()}`;
    const commandId = CommandId.make(command);
    const taskId = ids.derive.delegatedTaskNode({ commandId });
    const childThreadId = ids.derive.delegatedTaskThread({ commandId });
    const answer = yield* Deferred.make<OrchestrationV2Subagent>();
    const stop = threads
      .cancelDelegatedTask({
        parentThreadId: thread.id,
        taskId,
        command: {
          type: "thread.stop",
          commandId: CommandId.make(`${command}:stop`),
          threadId: childThreadId,
          stopDelegatedTasks: false,
        },
        stopDescendants: (remoteDispatch) =>
          threads.stopDelegatedTasks({ threadId: childThreadId, commandId, remoteDispatch }),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Wingman's agent could not be stopped", {
            threadId: thread.id,
            childThreadId,
            cause,
          }),
        ),
      );
    answers.set(taskId, answer);
    watch.agentLooks.add(taskId);
    const task = yield* threads
      .dispatch({
        type: "wingman-look.request",
        commandId,
        parentThreadId: thread.id,
        parentRunId: run.id,
        parentNodeId: rootNodeId,
        title: "Wingman",
        task: wingmanAgentTask(record, { ...configured, threadId: thread.id }),
        modelSelection: configured.modelSelection,
        outputSchema: WINGMAN_OUTPUT_SCHEMA,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new LookFailed({
              detail: "Its agent could not start. Pick another model for Wingman.",
              cause,
            }),
        ),
        Effect.andThen(
          Deferred.await(answer).pipe(
            Effect.asSome,
            Effect.raceFirst(Deferred.await(watch.ended).pipe(Effect.as(Option.none()))),
            Effect.timeoutOrElse({
              duration: AGENT_LOOK_LIMIT,
              orElse: () => new LookFailed({ detail: "Its agent took longer than 15 minutes." }),
            }),
            // Off this fiber, because stopping takes the locks of a thread whose turn may be ending.
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && Option.isSome(exit.value)
                ? Effect.void
                : stop.pipe(Effect.forkIn(scope), Effect.asVoid),
            ),
          ),
        ),
        Effect.ensuring(Effect.sync(() => answers.delete(taskId))),
      );
    if (Option.isNone(task)) return Option.none();
    const { result, wingman: { verdict, message } = {} } = task.value;
    if (verdict === undefined) {
      return yield* new LookFailed({ detail: "Its agent ended without an answer." });
    }
    return Option.some({ verdict, summary: result ?? "", message: message ?? "" });
  });

  /** Tells the agent, or with a handover replaces it. Refused once the turn has ended. */
  const send = Effect.fn("WingmanService.send")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    kind: "corrected" | "restarted",
    text: string,
    summary: string,
  ) {
    const id = yield* random.uuidV4();
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:wingman:${id}`),
      threadId,
      messageId: MessageId.make(`message:wingman:${id}`),
      text,
      notification: {
        source: { kind: "wingman" },
        sourceRunId: run.id,
        outcome: "updated",
        summary: lookSummary(kind, summary),
        detail: text,
      },
      attachments: [],
      ...(kind === "restarted" ? { freshContext: true } : {}),
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return id;
  });

  const act = Effect.fn("WingmanService.act")(function* (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly watch: Watch;
    readonly record: WingmanRecord;
    readonly configured: Configuration;
    readonly look: Effect.Success<ReturnType<typeof textGeneration.generateWingmanLook>>;
  }) {
    const { thread, run, watch, record, configured, look } = input;
    const now = yield* Clock.currentTimeMillis;
    const { correction } = record;
    const message = look.message.trim() || look.summary.trim();
    if (look.verdict === "on_track") {
      // Before the agent did anything since, on track only means it had no chance to react yet.
      const reacted =
        correction !== null &&
        record.steps.some(
          (item) =>
            item.type !== "notification" &&
            item.startedAt !== null &&
            DateTime.toEpochMillis(item.startedAt) > correction.at,
        );
      if (reacted) watch.correction = null;
      else if (correction !== null) watch.soonAt = now + SOON;
      yield* note(thread.id, run, "on_track", look.summary);
      return;
    }
    if (correction !== null && configured.whenStuck === "restart") {
      const { subagents } = yield* projections.getThreadRecords(thread.id, ["subagents"], {
        subagentStatuses: ["pending", "running", "waiting"],
      });
      const id = yield* send(
        thread.id,
        run,
        "restarted",
        handoverMessage({
          requests: record.requests,
          handover: message,
          customChecks: configured.customChecks,
          delegated: subagents.flatMap(({ origin, childThreadId, title, status }) =>
            origin === "app_owned" && childThreadId !== null && isOrchestrationV2WorkActive(status)
              ? [{ title: title ?? "Task", threadId: childThreadId }]
              : [],
          ),
          threadId: thread.id,
        }),
        look.summary,
      );
      watch.stopping = true;
      yield* threads.notifyUser({
        threadId: thread.id,
        commandId: CommandId.make(`server:wingman:notify:${id}`),
        message: `Wingman stopped the agent and started it again with a clean context. ${look.summary}`,
      });
      return;
    }
    const text = correctionMessage(message, configured.customChecks);
    const id = yield* send(thread.id, run, "corrected", text, look.summary).pipe(
      Effect.catchTags({
        // Some providers take no message while the agent works. The next look can still restart it.
        OrchestratorDispatchError: (error) =>
          projections.getRun(thread.id, run.id).pipe(
            Effect.flatMap((latest) =>
              latest?.status === "running"
                ? Effect.logWarning("Wingman could not reach the agent", {
                    threadId: thread.id,
                    cause: error,
                  }).pipe(Effect.as(null))
                : Effect.fail(error),
            ),
          ),
      }),
    );
    watch.correction = { at: now, text: message, delivered: id !== null };
    watch.soonAt = now + SOON;
    if (id === null) {
      yield* note(
        thread.id,
        run,
        "failed",
        `The agent is off course but cannot take a message while it works. ${look.summary}`,
      );
    }
    if (correction !== null) {
      yield* threads.notifyUser({
        threadId: thread.id,
        commandId: CommandId.make(`server:wingman:notify:${id ?? (yield* random.uuidV4())}`),
        message: `The agent is still off course after Wingman corrected it. ${look.summary}`,
      });
    }
  });

  const look = Effect.fn("WingmanService.look")(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    watch: Watch,
    configured: Configuration,
  ) {
    watch.soonAt = null;
    const record = yield* readRecord(thread.id, run, watch);
    const looked = Effect.gen(function* () {
      if (configured.agent) return yield* lookAsAgent(thread, run, watch, record, configured);
      const answer = yield* textGeneration.generateWingmanLook({
        cwd: yield* folder(thread),
        prompt: wingmanPrompt(record, configured),
        modelSelection: configured.modelSelection,
        projectId: thread.projectId,
      });
      return Option.some(answer);
    });
    const failure = (error: { readonly detail: string }) =>
      (watch.failed ? Effect.void : note(thread.id, run, "failed", error.detail)).pipe(
        Effect.andThen(
          Effect.logWarning("Wingman could not look", { threadId: thread.id, cause: error }),
        ),
        Effect.as("failed" as const),
      );
    const result = yield* looked.pipe(
      Effect.catchTags({ TextGenerationError: failure, WingmanLookFailed: failure }),
    );
    const lookedAt = yield* Clock.currentTimeMillis;
    watch.lookedAt = lookedAt;
    watch.failed = result === "failed";
    if (result === "failed") {
      watch.soonAt = lookedAt + SOON;
      return;
    }
    if (Option.isNone(result)) return;
    // Stopping the turn ends this watch, which must not cut off telling the user.
    yield* Effect.uninterruptible(
      act({ thread, run, watch, record, configured, look: result.value }),
    );
  });

  /** One look at a time per turn. Failures only cost the look. */
  const lookOnce = (...input: Parameters<typeof look>) => {
    const [thread, , watch] = input;
    return Effect.suspend(() => {
      if (watch.looking) return Effect.void;
      watch.looking = true;
      return look(...input);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("a Wingman look failed", { threadId: thread.id, cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          watch.looking = false;
        }),
      ),
    );
  };

  /** An agent hung so badly that it ignores the stop would never be replaced. */
  const forceStop = Effect.fn("WingmanService.forceStop")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const [request] = yield* projections.getTurnItemTail(threadId, {
      runIds: [runId],
      types: ["run_interrupt_request"],
      limit: 1,
    });
    if (request?.type !== "run_interrupt_request" || request.unresponsiveAt === undefined) return;
    yield* threads.forceStopThread({ threadId, runId });
  });

  /** False once the turn ended. */
  const tick = Effect.fn("WingmanService.tick")(function* (threadId: ThreadId, watch: Watch) {
    const run = yield* projections.getRun(threadId, watch.runId);
    if (!isLive(run)) return false;
    if (watch.stopping) {
      yield* forceStop(threadId, run.id);
      return true;
    }
    const thread = yield* projections.getThread(threadId);
    if (!watchable(thread)) return true;
    const configured = yield* configuration(thread);
    if (!configured.on) return true;
    const now = yield* Clock.currentTimeMillis;
    if (run.status !== "running" || (yield* asksUser(threadId))) {
      // Time spent waiting for the user is not the agent's.
      watch.lookedAt = now;
      return true;
    }
    if (now < Math.min(watch.lookedAt + configured.everyMinutes * MINUTE, watch.soonAt ?? Infinity))
      return true;
    const message = yield* projections.getRunMessage(threadId, run.id);
    if (message !== undefined && isNativeMaintenanceCommand(message)) return true;
    yield* lookOnce(thread, run, watch, configured);
    return true;
  });

  const watchRun = Effect.fn("WingmanService.watchRun")(function* (
    threadId: ThreadId,
    watch: Watch,
  ) {
    let live = true;
    while (live) {
      yield* Effect.sleep(MINUTE);
      live = yield* tick(threadId, watch).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("watching a turn failed", { threadId, cause }).pipe(Effect.as(true)),
        ),
      );
    }
    if (watches.get(threadId) === watch) watches.delete(threadId);
  });

  const watchOf = Effect.fn("WingmanService.watchOf")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const known = watches.get(threadId);
    if (known?.runId === run.id) return known;
    const watch: Watch = {
      runId: run.id,
      lookedAt: DateTime.toEpochMillis(run.startedAt ?? (yield* DateTime.now)),
      soonAt: null,
      correction: null,
      looking: false,
      failed: false,
      stopping: false,
      ended: yield* Deferred.make<void>(),
      agentLooks: new Set(),
    };
    watches.set(threadId, watch);
    yield* FiberMap.run(timers, threadId, watchRun(threadId, watch));
    return watch;
  });

  const start: WingmanService["Service"]["start"] = Effect.fn("WingmanService.start")(function* () {
    yield* forkParked(
      Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) => {
        const watch = watches.get(event.threadId);
        if (event.type === "run.updated") {
          const run = event.payload;
          if (run.status === "running") return watchOf(run.threadId, run).pipe(Effect.asVoid);
          if (watch?.runId !== run.id || isLive(run)) return Effect.void;
          watches.delete(event.threadId);
          return Deferred.succeed(watch.ended, undefined).pipe(
            Effect.andThen(FiberMap.remove(timers, event.threadId)),
          );
        }
        if (event.type === "subagent.updated") {
          const answer = answers.get(event.payload.id);
          return answer === undefined || event.payload.completedAt === null
            ? Effect.void
            : Deferred.succeed(answer, event.payload).pipe(Effect.asVoid);
        }
        if (
          event.type === "turn-item.updated" &&
          event.payload.type === "compaction" &&
          event.payload.status === "completed" &&
          watch !== undefined &&
          event.payload.runId === watch.runId
        ) {
          return Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              watch.soonAt = now + SOON;
            }),
          );
        }
        return Effect.void;
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Wingman's event stream failed", { cause })),
      ),
    );
  });

  const request: WingmanService["Service"]["request"] = Effect.fn("WingmanService.request")(
    function* ({ threadId, keepOn, once, picked }) {
      const refuse = (reason: WingmanLookError["reason"]) =>
        new WingmanLookError({ threadId, reason });
      const stored = yield* projections.getThread(threadId);
      if (!watchable(stored)) return yield* refuse("unsupported");
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["running"],
        includeLatestExecutedRun: true,
      });
      const run = runs.findLast(({ status }) => status === "running");
      const looking = run !== undefined && !(yield* asksUser(threadId));
      if (keepOn === undefined) {
        if (!looking) return yield* refuse("not-working");
        if (watches.get(threadId)?.looking === true) return yield* refuse("already-looking");
      }
      const asked = keepOn ?? once;
      let setup: WingmanSetup | undefined;
      let restored: WingmanLookResult["picked"];
      if (asked !== undefined) {
        const agent = (run ?? runs.at(-1))?.modelSelection;
        // A pick on the agent's own provider is saved on the thread at once.
        const own = pickedForChecker(agent, picked ?? stored.modelSelection);
        const model = own ?? asked.model;
        const catalog = yield* providers.getProviders;
        const provider = catalog.find(({ instanceId }) => instanceId === model?.instanceId);
        const { wingman: defaults } = resolveProjectSettings(
          yield* settings.getSettings,
          stored.projectId,
        ).settings;
        const kept = keepOn === undefined ? stored.wingman?.agent : undefined;
        if (
          !(asked.agent ?? kept ?? defaults.agent) &&
          provider !== undefined &&
          (!isProviderTextGenerationCapable(provider) ||
            provider.models.find(({ slug }) => slug === model?.model)?.supportsTextGeneration ===
              false)
        ) {
          return yield* refuse("model-unsupported");
        }
        setup = { ...asked, ...(model === undefined ? {} : { model }) };
        const command = `server:wingman:set-up:${yield* random.uuidV4()}`;
        if (own !== undefined && agent !== undefined) {
          yield* threads.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make(`${command}:model`),
            threadId,
            modelSelection: agent,
          });
          restored = { name: modelName(catalog, own), agent };
        }
        if (keepOn !== undefined) {
          yield* threads.dispatch({
            type: "thread.wingman.set",
            commandId: CommandId.make(command),
            threadId,
            wingman: { mode: "on", ...setup },
          });
        }
      }
      const thread =
        keepOn === undefined ? stored : { ...stored, wingman: { mode: "on" as const, ...setup } };
      const configured = yield* configuration(thread, setup);
      if (looking) {
        yield* lookOnce(thread, run, yield* watchOf(threadId, run), configured).pipe(
          Effect.forkIn(scope),
        );
      }
      return {
        looking,
        everyMinutes: configured.everyMinutes,
        ...(restored === undefined ? {} : { picked: restored }),
      };
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "WingmanLookError"
            ? cause
            : new WingmanLookError({ threadId, reason: "failed", cause }),
        ),
      ),
  );

  return WingmanService.of({ start, request });
});

export const layer = Layer.effect(WingmanService, make);
