import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as CloudManagedEndpointRuntime from "./cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "./config.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as IssueTrackerRegistry from "./issue/IssueTrackerRegistry.ts";
import * as McpSessionRegistryTestkit from "./mcp/McpSessionRegistry.testkit.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as AgentReviewService from "./orchestration-v2/AgentReviewService.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as IssueTrackerBindings from "./persistence/IssueTrackerBindings.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import { layerOrchestrationApplication } from "./server.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "./sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";

const layerOfflineHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

const layerCloudManagedEndpointRuntime = Layer.succeed(
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.empty,
    recoveryRequests: Stream.empty,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.empty,
    withLinkStateLock: (effect) => effect,
  }),
);

// Keep ManagedPolicy.layer inside layerTaskFolders away from the host policy file or registry.
const layerIsolatedConfigProvider = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        T3CODE_DEV_MANAGED_POLICY_PATH: path.join(config.baseDir, "managed-policy.json"),
        T3CODE_TELEMETRY_ENABLED: false,
      }),
    );
  }),
);

const layerRoot = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  layerOfflineHttpClient,
  FeatureFlags.layer,
  ManagedPolicy.layerTest({
    schemaVersion: 1,
    organization: "Test",
    limits: { telemetry: false },
  }),
  ServerSettings.layerTest(),
  ModelManifest.layerTest,
  ProviderRegistry.layerEmpty,
  ProviderInstanceRegistry.layerEmpty,
  ProviderInstallationGate.layer,
  ThreadViewers.layer,
  MilestoneHub.layer,
  WorktreeSetupTracker.layer,
  PortScanner.layerTest,
  McpProviderSessions.layer,
  McpSessionRegistryTestkit.layer,
  NativeTelemetryClient.layerTest(),
  layerCloudManagedEndpointRuntime,
  Layer.succeed(ServerActivation, Effect.never),
);

const layerBase = Layer.mergeAll(
  ProcessRunner.layer,
  SqlitePersistence.layerMemory,
  BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
  ),
  SecretResolverCore.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-composition-" }),
).pipe(Layer.provideMerge(layerRoot));

const layerSecrets = Layer.mergeAll(
  layerIsolatedConfigProvider,
  ServerSecretStore.layer,
  VcsProcess.layer,
  WorkspacePaths.layer,
  T3ProjectFileLoader.layer,
).pipe(Layer.provideMerge(layerBase));

const layerIdentityAndStores = Layer.mergeAll(
  ServerEnvironment.layer,
  AnalyticsService.layer,
  UsageLimitSources.layer,
  DocumentText.layer,
  ProjectStore.layer,
  ProjectionStoreV2.layer,
  PreviewManager.layer,
  PreviewBrowser.layer,
  PreviewAutomationBroker.layer,
  DesktopBrowserChannel.layer,
  PreviewAgentActivity.layer,
  VcsProjectConfig.layer,
  TaskFolderStore.layer,
  LayoutCommandApprovals.layer,
  SourceControlRateLimit.layer,
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  IssueTrackerBindings.layer,
  ProjectFaviconResolver.layer,
  RepositoryIdentityResolver.layer,
  WorkspaceEntries.layer,
).pipe(Layer.provideMerge(layerSecrets));

const layerVcs = Layer.mergeAll(
  ServerBrowser.layer,
  GitVcsDriver.layer,
  VcsDriverRegistry.layer,
  Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
  Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ),
).pipe(Layer.provideMerge(layerIdentityAndStores));

const layerSourceControlDrivers = Layer.mergeAll(
  SourceControlBuiltInDrivers.layer,
  ServerSourceControlHost.layer,
  WorkspaceFolders.layer,
).pipe(Layer.provideMerge(layerVcs));

const layerSourceControl = Layer.mergeAll(
  SourceControlProviderRegistry.layer,
  PullRequestProviderRegistry.layer,
  IssueTrackerRegistry.layer,
  ProjectEnrichmentService.layer,
).pipe(Layer.provideMerge(layerSourceControlDrivers));

const layerRepos = Layer.mergeAll(SourceControlRepositoryService.layer, TextGeneration.layer).pipe(
  Layer.provideMerge(layerSourceControl),
);

const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(Layer.provideMerge(layerRepos));

// Keep EventSink, IdAllocator, and orchestration services private to the broadcaster dependency
// so layerOrchestrationApplication must supply its own composition.
const layerVcsStatusBroadcaster = VcsStatusBroadcaster.layer.pipe(
  Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
  Layer.provide(
    GitWorkflowService.layer.pipe(
      Layer.provide(
        GitManager.layer.pipe(
          Layer.provide(PullRequestService.layer),
          Layer.provide(RuntimeLayer.layerProjectSetupScriptRunner),
          Layer.provide(RuntimeLayer.layerProjectService),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerProjectCloneTracker),
);

const layerApplication = layerOrchestrationApplication.pipe(
  Layer.provide(layerVcsStatusBroadcaster),
);

it.layer(layerApplication)("layerOrchestrationApplication", (it) => {
  it.effect(
    "builds the production orchestration graph and serves its composed services in memory",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* CheckpointStore.CheckpointStore;
        const checkpointDiff = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        const nativeChildWork = yield* NativeChildWorkQuery.NativeChildWorkQuery;
        const agentReview = yield* AgentReviewService.AgentReviewService;

        const projectId = ProjectId.make("server-composition-project");
        const threadId = ThreadId.make("server-composition-thread");
        yield* projects.create({
          commandId: CommandId.make("server-composition-create-project"),
          projectId,
          title: "Server composition",
          workspaceRoot: "/workspace/server-composition",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("server-composition-create-thread"),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId,
          title: "Composition check",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });

        assert.deepStrictEqual(
          yield* checkpointDiff.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 0 }),
          {
            threadId,
            fromTurnCount: 0,
            toTurnCount: 0,
            diff: "",
          },
        );
        assert.deepStrictEqual(yield* nativeChildWork.getNativeChildWork({ threadId }), {
          children: [],
        });

        const review = yield* Effect.result(agentReview.request({ threadId }));
        assert.isTrue(Result.isFailure(review));
        if (Result.isFailure(review)) {
          assert.equal(review.failure._tag, "AgentReviewStartError");
          assert.equal(review.failure.reason, "no-reviewers");
        }
      }),
  );
});
