import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Swarm, SwarmStranded } from "@t3tools/contracts/swarm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { checkUnexpectedIgnoredFiles } from "../vcs/worktreeRemoval.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ACTIVE_RUN_STATUSES, ThreadManagementService } from "./ThreadManagementService.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import { ThreadLaunchService } from "./ThreadLaunchService.ts";
import { worktreeBlockingThreadIds } from "./ThreadSettlementService.ts";
import { cachedUsageLimits } from "./DelegatedTaskUsage.ts";
import { invalid, type Host, type Snapshot } from "./SwarmEngine.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../mcp/delegatedTaskModes.ts";
import {
  modelCatalogSwitchedByOptions,
  requireAdvertisedModel,
  validateModelOptions,
  withWorkspaceModels,
} from "../mcp/OrchestratorMcpService.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";

export function branchName(swarmId: string, name: string) {
  return `swarm/${swarmId}/${name}`;
}
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const runBusy = (thread: Pick<OrchestrationV2ThreadShell, "activeRunId" | "status">) =>
  thread.activeRunId !== null ||
  thread.status === "queued" ||
  ACTIVE_RUN_STATUSES.some((status) => status === thread.status);

const peerBusy = (
  thread: Pick<
    OrchestrationV2ThreadShell,
    "activeRunId" | "status" | "pendingBackgroundTasks" | "runningSubagentCount"
  >,
) =>
  runBusy(thread) ||
  backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
  (thread.runningSubagentCount ?? 0) > 0;

// A completed parent can still own the checkout through a later queued run or a child.
export function holdsWorktree(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activeRunId"
    | "status"
    | "activityRunStatus"
    | "pendingBackgroundTasks"
    | "runningSubagentCount"
  >,
  runs: readonly Pick<OrchestrationV2Run, "status" | "queueHeld">[],
  subagents: readonly Pick<OrchestrationV2Subagent, "status">[],
) {
  return (
    runBusy(thread) ||
    thread.activityRunStatus != null ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    runs.some((run) =>
      run.status === "queued"
        ? !run.queueHeld
        : ACTIVE_RUN_STATUSES.some((status) => status === run.status),
    ) ||
    subagents.some((task) => isOrchestrationV2WorkActive(task.status))
  );
}
const isMissing = Schema.is(ProjectionStoreThreadNotFoundError);
const isFailure = Schema.is(OrchestratorMcpFailure);
const asFailure = (cause: { message: string }) =>
  isFailure(cause) ? cause : invalid(cause.message);
export const makeLocalHost = Effect.gen(function* () {
  const threads = yield* ThreadManagementService;
  const launchService = yield* ThreadLaunchService;
  const projects = yield* ProjectService;
  const git = yield* GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const providers = yield* ProviderRegistry;
  const forwarding = yield* PeerForwarding;
  const remote = yield* RemoteDelegation;
  const sql = yield* SqlClient.SqlClient;
  const here = yield* (yield* ServerEnvironment).getEnvironmentId;
  const root = Effect.fn("SwarmHost.root")(function* (projectId: Swarm["projectId"]) {
    const p = yield* projects.getById(projectId);
    if (Option.isNone(p)) return yield* invalid("Swarm project is missing.");
    return p.value.workspaceRoot;
  }, Effect.mapError(asFailure));
  /** Finds deleted threads too, or null when there never was one. */
  const stored = Effect.fn("SwarmHost.stored")(function* (threadId: ThreadId) {
    return yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.map((records) => records.thread),
      Effect.catchTags({
        OrchestratorProjectionError: (error) =>
          isMissing(error.cause) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
  }, Effect.mapError(asFailure));
  const shell = Effect.fn("SwarmHost.shell")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId);
    if (!thread || thread.deletedAt !== null) return yield* invalid("Swarm thread is missing.");
    return thread;
  }, Effect.mapError(asFailure));
  const base: Host["base"] = Effect.fn("SwarmHost.base")(function* (
    scope,
    requested,
    startFromOrigin,
  ) {
    const thread = yield* shell(scope.thread.threadId);
    const cwd = thread.worktreePath ?? (yield* root(thread.projectId));
    const baseBranch = requested ?? (yield* git.readCurrentBranch(cwd)) ?? "HEAD";
    if (startFromOrigin === true) {
      const fetched = yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseBranch });
      if (fetched === null) {
        return yield* invalid(
          `Could not fetch remote tracking ref for "${baseBranch}". No swarm was created.`,
        );
      }
      return {
        projectId: thread.projectId,
        baseCommit: fetched.commitSha,
        baseBranch: fetched.remoteRefName,
      };
    }
    const { commitSha } = yield* git.resolveCommit({ cwd, revision: requested ?? "HEAD" });
    return {
      projectId: thread.projectId,
      baseCommit: commitSha,
      baseBranch: baseBranch === "HEAD" ? commitSha : baseBranch,
    };
  }, Effect.mapError(asFailure));
  const launch: Host["launch"] = Effect.fn("SwarmHost.launch")(function* (scope, s, input, from) {
    const { thread: parent } = yield* threads.getThreadRecords(
      scope === "user" ? s.coordinatorThreadId : scope.thread.threadId,
      [],
    );
    const coordinator = yield* shell(s.coordinatorThreadId);
    const { target, name, brief } = input;
    const environmentId = target?.environmentId ?? here;
    const linked = environmentId !== here;
    if (from && from.environmentId !== environmentId)
      return yield* invalid("inheritFrom must be on the target machine.");
    if (!linked && target?.projectId && target.projectId !== s.projectId)
      return yield* invalid("Local peers share the swarm project.");
    const inherited = parent.modelSelection;
    const instanceId = target?.providerInstanceId ?? inherited.instanceId;
    const model =
      target?.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
    if (!model) return yield* invalid("A different provider account requires target.model.");
    const options =
      target?.options ??
      (instanceId === inherited.instanceId && model === inherited.model
        ? inherited.options
        : undefined) ??
      [];
    const branch = branchName(s.swarmId, name);
    const inheritedPath = from ? from.worktreePath : linked ? null : coordinator.worktreePath;
    if (from?.workspaceMode === "worktree" && !inheritedPath)
      return yield* invalid("The peer worktree is not ready.");
    const workspaceStrategy =
      input.workspace === "worktree"
        ? { type: "worktree" as const, branch, baseRef: s.baseCommit, startFromOrigin: false }
        : inheritedPath
          ? { type: "existing_worktree" as const, worktreePath: inheritedPath }
          : { type: "root" as const };
    const title = `${s.title} / ${name}`;
    const text = `Swarm ${s.swarmId}, @${name}. Board tools: swarm_post, swarm_read, swarm_manage. @name in text is a reference only. In swarm_post, wake starts idle peers now (coordinator wakes wait until working peers finish the round) and delivers to busy recipients after their turn; steer delivers immediately or between tool calls. Both accept peer names, coordinator or everyone. Ending a turn without posting sends your final reply to the coordinator.\n${s.goal ? encode(s.goal) + "\n" : ""}${brief}`;
    const key = `swarm:${s.swarmId}:${name}`;
    const common = {
      environmentId,
      providerInstanceId: instanceId,
      model,
      options,
      worktreePath: inheritedPath,
      branch:
        input.workspace !== "worktree"
          ? from
            ? from.branch
            : linked
              ? null
              : coordinator.branch
          : branch,
    };
    if (linked) {
      // Forwarding needs the calling agent's MCP scope, and a request from the UI has none.
      if (scope === "user")
        return yield* invalid(
          "Adding agents on a linked machine from the UI is not supported yet.",
        );
      const projectId = yield* remote.resolveRemoteProject(
        scope,
        environmentId,
        s.projectId,
        target?.projectId,
      );
      const result = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_thread_launch,
        environmentId,
        {
          projectId,
          title,
          modelSelection: { instanceId, model, options },
          workspaceStrategy,
          message: text,
          clientRequestId: key,
          // The thread there shows it works for this swarm's coordinator, with a way back.
          delegatedFrom: {
            environmentId: here,
            threadId: s.coordinatorThreadId,
            title: s.title,
          },
          swarm: {
            environmentId: here,
            swarmId: s.swarmId,
            name,
            coordinatorThreadId: s.coordinatorThreadId,
          },
        },
      );
      return {
        ...common,
        threadId: result.threadId,
        worktreePath: workspaceStrategy.type === "worktree" ? null : inheritedPath,
      };
    }
    const provider = withWorkspaceModels(
      yield* providers.getProviders,
      inheritedPath ?? (yield* root(s.projectId)),
    ).find((p) => p.instanceId === instanceId);
    if (!provider) return yield* invalid("Unknown provider instance.");
    if (scope !== "user")
      yield* refuseAgentModePick({
        callerRuntimeMode: parent.runtimeMode,
        picked: options,
        held: instanceId === inherited.instanceId ? inherited.options : undefined,
        descriptors: providerOptionDescriptors(provider),
      });
    const catalog = modelCatalogSwitchedByOptions(provider, model, options);
    if (target?.model && !catalog) yield* requireAdvertisedModel(provider, model);
    const validated = yield* validateModelOptions(provider, model, options, catalog);
    const modelSelection = { instanceId, model, options: validated ?? options };
    const runtimeMode = yield* resolveRuntimeMode(parent.runtimeMode, undefined, {
      modelSelection,
      supportedRuntimeModes: provider.supportedRuntimeModes,
    });
    if (workspaceStrategy.type === "worktree")
      yield* launchService.checkWorktreeBase({ projectId: s.projectId, workspaceStrategy });
    const result = yield* launchService.launch({
      commandId: CommandId.make(key),
      projectId: s.projectId,
      title,
      titleRenamed: true,
      modelSelection,
      runtimeMode,
      interactionMode: parent.interactionMode,
      ...(parent.toolOverrides ? { toolOverrides: parent.toolOverrides } : {}),
      workspaceStrategy,
      ...(scope === "user"
        ? {
            initialMessage: { text, attachments: [] },
            createdBy: "user" as const,
            creationSource: "web" as const,
          }
        : {
            initialMessage: {
              text,
              // A peer must not learn of a hidden coordinator's thread.
              ...(parent.hiddenFromAgents === true ? {} : { senderThreadId: parent.id }),
              attachments: [],
            },
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
          }),
      ...(parent.linkOrigin ? { linkOrigin: parent.linkOrigin } : {}),
      swarm: {
        environmentId: here,
        swarmId: s.swarmId,
        name,
        coordinatorThreadId: s.coordinatorThreadId,
      },
    });
    return {
      ...common,
      threadId: result.threadId,
      options: modelSelection.options,
      worktreePath: result.projection.thread.worktreePath,
    };
  }, Effect.mapError(asFailure));
  const snapshot = Effect.fn("SwarmHost.snapshot")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<Snapshot, OrchestratorMcpFailure> {
    const t = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(asFailure));
    // A deleted peer never ends another turn, so it must not hold the coordinator's wake.
    if (!t || t.deletedAt !== null)
      return {
        worktreePath: null,
        branch: null,
        busy: false,
        runBusy: false,
        failure: "Swarm thread is missing.",
        runId: `missing:${threadId}`,
        activeRunId: null,
        updatedAt: 0,
        latestAssistantText: null,
        quota: null,
        tokens: { input: 0, output: 0, total: 0, status: "unavailable" },
      };
    const isPeerBusy = peerBusy(t);
    const { threadTokens, messages } = yield* threads
      .getThreadRecords(threadId, ["threadTokens", "messages"], {
        // An empty list reads no messages: only an ended run has a final reply.
        messageRunIds: t.latestRunId === null || isPeerBusy ? [] : [t.latestRunId],
        messageRoles: ["assistant"],
        recentMessageLimit: 5,
      })
      .pipe(Effect.mapError(asFailure));
    const quota = yield* cachedUsageLimits(providers, t.providerInstanceId);
    return {
      worktreePath: t.worktreePath,
      branch: t.branch,
      busy: isPeerBusy,
      runBusy: runBusy(t),
      archived: t.archivedAt !== null && t.lineage.swarmPeer === true,
      latestAssistantText: messages.findLast((m) => m.text.trim() !== "")?.text ?? null,
      runId: t.latestRunId,
      activeRunId: t.activeRunId,
      updatedAt: DateTime.toEpochMillis(t.updatedAt),
      failure:
        t.status === "failed" || t.status === "interrupted" || t.status === "cancelled"
          ? (t.lastError ?? `Turn ${t.status}`)
          : null,
      quota: quota ?? null,
      tokens: {
        input: threadTokens?.inputTokens ?? 0,
        output: threadTokens?.outputTokens ?? 0,
        total: threadTokens?.totalTokens ?? 0,
        status: threadTokens?.status ?? "unavailable",
      },
    };
  });
  const prepareWake: Host["prepareWake"] = Effect.fn("SwarmHost.prepareWake")(function* (s, p) {
    const t = yield* shell(p?.threadId ?? s.coordinatorThreadId);
    if (p && t.archivedAt !== null && t.lineage.swarmPeer === true) {
      const limits = yield* shell(s.coordinatorThreadId);
      yield* threads
        .dispatch({
          type: "thread.unarchive",
          threadId: t.id,
          commandId: CommandId.make(yield* random.uuidV4()),
        })
        .pipe(Effect.provideService(DispatchModeLimit, limits));
    }
    return runBusy(t);
  }, Effect.mapError(asFailure));
  const activeRun: Host["activeRun"] = Effect.fn("SwarmHost.activeRun")(function* (_, p) {
    const t = yield* shell(p.threadId);
    return t.activeRunId ?? t.latestRunId;
  });
  const send: Host["send"] = Effect.fn("SwarmHost.send")(function* (s, p, text, key, mode) {
    const threadId = p?.threadId ?? s.coordinatorThreadId;
    const limits = yield* shell(s.coordinatorThreadId);
    yield* threads
      .sendToThread({
        projectId: s.projectId,
        threadId,
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        text,
        attachments: [],
        // `auto` steers an active steerable turn, starts an idle thread, and queues while a turn
        // is starting or unsteerable instead of failing with ThreadManagementNoSteerableRunError.
        mode: mode === "steer" ? "auto" : "queue",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.provideService(DispatchModeLimit, limits));
  }, Effect.mapError(asFailure));
  const stop: Host["stop"] = Effect.fn("SwarmHost.stop")(function* (s, p) {
    const target = yield* shell(p.threadId);
    const limits = yield* shell(s.coordinatorThreadId);
    yield* threads
      .dispatch({
        type: "thread.stop",
        threadId: p.threadId,
        commandId: CommandId.make(yield* random.uuidV4()),
        reason: "Swarm peer stopped.",
      })
      .pipe(Effect.provideService(DispatchModeLimit, limits));
    if (target.activeRunId !== null) {
      const ended = yield* threads.waitForThread({
        threadId: p.threadId,
        projectId: s.projectId,
        runId: target.activeRunId,
        timeoutMs: 45000,
      });
      if (ended.timedOut || (yield* shell(p.threadId)).activeRunId !== null)
        return yield* invalid(
          "Stop requested. The peer is still working after the 45 second wait. Worktree retained. Retry after it stops.",
        );
    }
  }, Effect.mapError(asFailure));
  // A deleted thread was stopped with everything under it.
  const working = Effect.fn("SwarmHost.working")(function* (
    rootThread: OrchestrationV2ThreadShell | null,
  ) {
    if (!rootThread || rootThread.deletedAt !== null) return false;
    const stack = [rootThread.id];
    const seen = new Set<ThreadId>();
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const thread = id === rootThread.id ? rootThread : yield* threads.getThreadShell(id);
      if (!thread || thread.deletedAt !== null) continue;
      const { runs, subagents } = yield* threads.getThreadRecords(id, ["runs", "subagents"], {
        runStatuses: [...ACTIVE_RUN_STATUSES, "queued"],
      });
      if (holdsWorktree(thread, runs, subagents)) return true;
      for (const task of subagents)
        if (task.origin === "app_owned" && task.childThreadId) stack.push(task.childThreadId);
    }
    return false;
  }, Effect.mapError(asFailure));
  const blockingThreads = Effect.fn("SwarmHost.blockingThreads")(function* (
    swarmId: string,
    threadId: ThreadId,
    worktreePath: string,
  ) {
    const ownRows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT thread_id FROM swarm_peers WHERE swarm_id = ${swarmId}
    `;
    const ownPeerIds = new Set(ownRows.map((row) => row.thread_id));
    const read = yield* threads.readShellSnapshot({ worktreePath });
    const snapshot = yield* read;
    // Exclude only this swarm's own peers (settle archives them after remove).
    // Peers belonging to another swarm still hold the checkout and block removal.
    const sameSwarmPeers = snapshot.threads.filter(
      (other) => other.lineage.swarmPeer === true && ownPeerIds.has(other.id),
    );
    return worktreeBlockingThreadIds(threadId, {
      threads: snapshot.threads.filter(
        (other) => !(other.lineage.swarmPeer === true && ownPeerIds.has(other.id)),
      ),
      archivedThreads: [...snapshot.archivedThreads, ...sameSwarmPeers],
    });
  }, Effect.mapError(asFailure));
  const inspect: Host["inspect"] = Effect.fn("SwarmHost.inspect")(function* (s, p) {
    const t = yield* threads.getThreadShell(p.threadId);
    const worktreePath = p.worktreePath ?? t?.worktreePath ?? null;
    const check: SwarmStranded = {
      name: p.name,
      worktreePath,
      branch: p.branch ?? t?.branch ?? null,
      working: yield* working(t),
      dirty: false,
      unmerged: false,
    };
    if (p.workspaceMode === "inherit" || !worktreePath) return check;
    const cwd = yield* root(s.projectId);
    const inspected = yield* inspectWorktree(git, fs, cwd, worktreePath, check, s);
    if (
      inspected.worktreePath !== null &&
      !inspected.working &&
      (yield* blockingThreads(s.swarmId, p.threadId, inspected.worktreePath)).length > 0
    ) {
      return { ...inspected, working: true };
    }
    return inspected;
  }, Effect.mapError(asFailure));
  // Git checks -d against the checkout it runs in, and the coordinator's has the peers' merges. A
  // linked peer's coordinator is on another machine.
  const deleteBranch = Effect.fn("SwarmHost.deleteBranch")(function* (s: Swarm, name: string) {
    const coordinator = yield* threads
      .getThreadShell(s.coordinatorThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const coordinatorWorktree = coordinator?.worktreePath ?? null;
    const cwd =
      coordinatorWorktree && (yield* fs.exists(coordinatorWorktree))
        ? coordinatorWorktree
        : yield* root(s.projectId);
    yield* deleteMergedBranch(git, cwd, branchName(s.swarmId, name), s);
  });
  const remove: Host["remove"] = Effect.fn("SwarmHost.remove")(function* (
    s,
    p,
    force,
    removeSharedWorktrees = false,
  ) {
    if (p.workspaceMode !== "worktree") return;
    if (!p.worktreePath || !(yield* fs.exists(p.worktreePath)))
      return yield* deleteBranch(s, p.name).pipe(Effect.ignore({ log: "Debug" }));
    const blockers = yield* blockingThreads(s.swarmId, p.threadId, p.worktreePath);
    if (blockers.length > 0 && !(force && removeSharedWorktrees))
      return yield* invalid(
        `Worktree is still used by thread(s) ${blockers.join(", ")}. Worktree retained. ` +
          "Settle, archive, or delete those threads (or settle/kill their swarm), " +
          "or pass force: true and removeSharedWorktrees: true to remove it anyway.",
      );
    if (!force && (yield* working(yield* threads.getThreadShell(p.threadId))))
      return yield* invalid("Swarm checkout ownership changed. Worktree retained.");
    const cwd = yield* root(s.projectId);
    if (
      p.worktreePath === cwd ||
      p.branch !== branchName(s.swarmId, p.name) ||
      (yield* git.readCurrentBranch(p.worktreePath)) !== p.branch
    )
      return yield* invalid("Swarm checkout ownership changed. Worktree retained.");
    const { dirty } = yield* inspectWorktree(
      git,
      fs,
      cwd,
      p.worktreePath,
      { ...p, working: false, dirty: false, unmerged: false },
      s,
    );
    yield* git.removeWorktree({ cwd, path: p.worktreePath, force });
    if (!dirty) yield* deleteBranch(s, p.name).pipe(Effect.ignore({ log: "Debug" }));
    return { worktreePath: p.worktreePath, sharedThreadIds: blockers };
  }, Effect.mapError(asFailure));
  const archiveThread = Effect.fn("SwarmHost.archiveThread")(function* (threadId: ThreadId) {
    const t = yield* threads.getThreadShell(threadId);
    // A peer that is not marked as one has its own list row, and archiving would take that away.
    if (!t || t.deletedAt !== null || t.archivedAt !== null || t.lineage.swarmPeer !== true) return;
    yield* threads.dispatch({
      type: "thread.archive",
      threadId,
      commandId: CommandId.make(yield* random.uuidV4()),
    });
  }, Effect.mapError(asFailure));
  const archive: Host["archive"] = Effect.fn("SwarmHost.archive")(function* (s, p) {
    const limits = yield* shell(s.coordinatorThreadId);
    yield* archiveThread(p.threadId).pipe(Effect.provideService(DispatchModeLimit, limits));
  });
  const isWorking = Effect.fn("SwarmHost.isWorking")(function* (threadId: ThreadId) {
    return yield* working(yield* threads.getThreadShell(threadId));
  }, Effect.mapError(asFailure));
  return {
    here,
    base,
    launch,
    snapshot,
    shell,
    stored,
    prepareWake,
    activeRun,
    send,
    stop,
    inspect,
    isWorking,
    remove,
    archive,
    archiveThread,
  };
});
const resolveBase = (
  git: GitVcsDriver["Service"],
  cwd: string,
  s: Pick<Swarm, "baseBranch" | "baseCommit">,
) =>
  git
    .resolveCommit({ cwd, revision: s.baseBranch })
    .pipe(Effect.orElseSucceed(() => ({ commitSha: s.baseCommit })));
/** Deletes a peer's branch once the swarm's base holds it. Git refuses one its checkout lacks. */
export const deleteMergedBranch = Effect.fn("SwarmHost.deleteMergedBranch")(function* (
  git: GitVcsDriver["Service"],
  cwd: string,
  branch: string,
  s: Pick<Swarm, "baseBranch" | "baseCommit">,
) {
  if (!(yield* git.listLocalBranchNames(cwd)).includes(branch)) return;
  const base = yield* resolveBase(git, cwd, s);
  const ahead = yield* git.execute({
    cwd,
    operation: "Swarm.unmerged",
    args: ["rev-list", "--max-count=1", "refs/heads/" + branch, "--not", base.commitSha],
  });
  if (ahead.stdout) return;
  yield* git.execute({ cwd, operation: "Swarm.deleteBranch", args: ["branch", "-d", branch] });
});
export const inspectWorktree = Effect.fn("SwarmHost.inspectWorktree")(function* (
  git: GitVcsDriver["Service"],
  fs: FileSystem.FileSystem,
  cwd: string,
  worktreePath: string,
  check: SwarmStranded,
  s: Pick<Swarm, "baseBranch" | "baseCommit">,
) {
  const base = yield* resolveBase(git, cwd, s);
  if (!(yield* fs.exists(worktreePath))) {
    const present =
      check.branch !== null && (yield* git.listLocalBranchNames(cwd)).includes(check.branch);
    const unmerged =
      present &&
      !!(yield* git.execute({
        cwd,
        operation: "Swarm.unmerged",
        args: ["rev-list", "--max-count=1", "refs/heads/" + check.branch, "--not", base.commitSha],
      })).stdout;
    return { ...check, worktreePath: null, unmerged };
  }
  const status = yield* git.execute({
    cwd: worktreePath,
    operation: "Swarm.status",
    args: ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
  });
  const listIgnored = checkUnexpectedIgnoredFiles({
    operation: "Swarm.ignored",
    cwd: worktreePath,
    execute: git.execute,
  });
  // Ordinary changes already mark the checkout dirty. A failed extra scan must not block force.
  const ignored = yield* status.stdout
    ? listIgnored.pipe(Effect.orElseSucceed(() => ({ truncated: true, files: [] })))
    : listIgnored;
  const ahead = yield* git.execute({
    cwd: worktreePath,
    operation: "Swarm.unmerged",
    args: [
      "rev-list",
      "--max-count=1",
      "HEAD",
      ...(check.branch ? ["refs/heads/" + check.branch] : []),
      "--not",
      base.commitSha,
    ],
  });
  return {
    ...check,
    dirty: Boolean(status.stdout) || ignored.truncated || ignored.files.length > 0,
    unmerged: !!ahead.stdout,
    ...(ignored.truncated ? { ignoredTruncated: true } : {}),
    ...(ignored.files.length > 0 ? { ignoredFiles: ignored.files } : {}),
  };
}, Effect.mapError(asFailure));
