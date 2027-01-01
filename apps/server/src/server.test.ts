import * as NodeWS from "@effect/platform-node/NodeWS";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  AuthWebSocketTicketResult,
} from "@t3tools/contracts/auth";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

import { layerCliRuntime } from "./binCli.ts";
import * as ServerConfig from "./config.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ScheduledTaskService from "./scheduledTasks/ScheduledTaskService.ts";
import { layerServer } from "./serverStartup.ts";
import * as ProviderUsageAnalytics from "./telemetry/ProviderUsageAnalytics.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";

// A service with a built-in fallback can lose its line in server.ts without failing the type
// check or the boot, so watch whether the server ever falls back.
const watchFallback = <S>(service: Context.Reference<S>) => ({
  name: service.key,
  spy: vi.spyOn(service, "defaultValue"),
  resolve: () => Context.get(Context.empty(), service),
});

it.live("the server's production wiring starts and serves a WebSocket client", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-server-wiring-" });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
      }),
    );
    // Keep this machine's home, managed policy, feature flags and telemetry out of the server.
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("T3CODE_DEV_MANAGED_POLICY_PATH", `${home}/managed-policy.json`);
    vi.stubEnv("T3CODE_FEATURE_FLAGS", undefined);
    vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "false");
    const fallbacks = [
      watchFallback(ScheduledTaskService.ScheduledTaskWebhookOrigin),
      watchFallback(RunFinalizationService.RunFinalizationObserver),
      watchFallback(ProviderUsageAnalytics.ProviderTurnAnalytics),
      watchFallback(UsageLimitSources.UsageLimitResetFallback),
    ];

    const testConfig = Context.get(
      yield* Layer.build(ServerConfig.layerTest(home, home)),
      ServerConfig.ServerConfig,
    );
    const bootstrapToken = "server-wiring-test";
    // As `t3 serve` runs it: nothing is given to the server beyond its config and CLI runtime.
    const server = yield* Layer.build(layerServer).pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...testConfig,
        host: "127.0.0.1",
        noBrowser: true,
        shellEnvironmentPrepared: true,
        desktopBootstrapToken: bootstrapToken,
      }),
    );
    const { address } = Context.get(server, HttpServer.HttpServer);
    if (typeof address === "string" || !("port" in address)) {
      return assert.fail("the server is not listening on a TCP port");
    }
    const origin = `127.0.0.1:${address.port}`;

    // Sign in and open a WebSocket: a connection's services are only looked up once one opens,
    // and a missing one closes the socket without naming it.
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const { access_token } = yield* http
      .execute(
        HttpClientRequest.post(`http://${origin}/oauth/token`).pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: bootstrapToken,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
        ),
      )
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthAccessTokenResult)));
    const { ticket } = yield* http
      .execute(
        HttpClientRequest.post(`http://${origin}/api/auth/websocket-ticket`).pipe(
          HttpClientRequest.bearerToken(access_token),
        ),
      )
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthWebSocketTicketResult)));
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Socket.layerWebSocket(
            `ws://${origin}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(Redacted.value(ticket))}`,
          ),
        ),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(NodeWS.layerWebSocketConstructor),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    const probe = yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.timeout("30 seconds"));
    assert.isNotEmpty(probe.serverTime);

    assert.deepStrictEqual(
      fallbacks.filter(({ spy }) => spy.mock.calls.length > 0).map(({ name }) => name),
      [],
    );
    // The watch does see a fallback, so the check above cannot pass without looking.
    for (const { name, spy, resolve } of fallbacks) {
      resolve();
      assert.strictEqual(spy.mock.calls.length, 1, name);
    }
  }).pipe(Effect.scoped, Effect.provide(layerCliRuntime)),
);
