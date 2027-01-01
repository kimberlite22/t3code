#!/usr/bin/env node
// Starts the server on an empty temp data directory, signs in, opens a real WebSocket, and
// requires a valid `server.probe` answer before CI allows an installer upload.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

class BuiltServerSmokeError extends Schema.TaggedError<BuiltServerSmokeError>()(
  "BuiltServerSmokeError",
  { message: Schema.String },
) {}

const TicketResponse = Schema.Struct({ ticket: Schema.String });

const smokeBuiltServer = Effect.fn("smokeBuiltServer")(function* (input: {
  readonly serverEntry: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const node = yield* HostProcess.ExecutablePath;
  const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const entry = path.resolve(
    repoRoot,
    Option.getOrElse(input.serverEntry, () => "apps/server/dist/bin.mjs"),
  );
  if (!(yield* fs.exists(entry))) {
    return yield* new BuiltServerSmokeError({
      message: `Built server entrypoint is missing: ${entry}`,
    });
  }

  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-built-server-smoke-" });
  const port = yield* net.reserveLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const outputLines: Array<string> = [];
  const recordOutput = (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line) continue;
      outputLines.push(line);
      if (outputLines.length > 80) outputLines.shift();
    }
  };

  const server = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [entry, "serve", "--base-dir", home, "--host", "127.0.0.1", "--port", String(port)],
      {
        cwd: repoRoot,
        env: { T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0" },
        extendEnv: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        forceKillAfter: "5 seconds",
      },
    ),
  );
  yield* server.stdout.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Effect.sync(() => recordOutput(chunk))),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* server.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Effect.sync(() => recordOutput(chunk))),
    Effect.ignore,
    Effect.forkScoped,
  );

  const serverExited = server.exitCode.pipe(
    Effect.flatMap((code) =>
      Effect.fail(
        new BuiltServerSmokeError({
          message: `Built server exited early with code ${code}.\n${outputLines.join("\n")}`,
        }),
      ),
    ),
  );

  const probe = Effect.gen(function* () {
    yield* HttpClient.get(`${origin}/.well-known/t3/environment`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.retry({
        schedule: Schedule.spaced("250 millis"),
        times: 240,
        while: (error) =>
          HttpClientError.isHttpClientError(error) &&
          (error.reason._tag === "TransportError" ||
            error.response?.status === 502 ||
            error.response?.status === 503),
      }),
      Effect.timeoutOrElse({
        duration: "60 seconds",
        orElse: () =>
          Effect.fail(
            new BuiltServerSmokeError({
              message: `Server did not answer /.well-known/t3/environment within 60s.\n${outputLines.join("\n")}`,
            }),
          ),
      }),
    );

    const tokenHandle = yield* spawner.spawn(
      ChildProcess.make(
        node,
        [
          entry,
          "auth",
          "session",
          "issue",
          "--token-only",
          "--label",
          "ci-smoke",
          "--base-dir",
          home,
        ],
        {
          cwd: repoRoot,
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "5 seconds",
        },
      ),
    );
    const [tokenStdout, tokenStderr, tokenExit] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(tokenHandle.stdout)),
        Stream.mkString(Stream.decodeText(tokenHandle.stderr)),
        tokenHandle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    const token = tokenStdout.trim();
    if (tokenExit !== 0 || token.length === 0) {
      return yield* new BuiltServerSmokeError({
        message: `auth session issue failed (exit ${tokenExit}): ${tokenStderr.trim()}`,
      });
    }

    const { ticket } = yield* HttpClient.execute(
      HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(token),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(TicketResponse)),
    );

    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Socket.layerWebSocket(
            `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
          ),
        ),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(NodeWS.layerWebSocketConstructor),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    const reply = yield* client[WS_METHODS.serverProbe]({}).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () =>
          Effect.fail(
            new BuiltServerSmokeError({
              message: `WebSocket server.probe timed out after 15s.\n${outputLines.join("\n")}`,
            }),
          ),
      }),
    );
    if (typeof reply.serverTime !== "string" || reply.serverTime.length === 0) {
      return yield* new BuiltServerSmokeError({
        message: `WebSocket server.probe returned an unexpected serverTime: ${String(reply.serverTime)}`,
      });
    }
    yield* Console.log(
      `Built server WebSocket probe succeeded at ${origin} (serverTime=${reply.serverTime}).`,
    );
  });

  yield* Effect.raceFirst(probe, serverExited);
}, Effect.scoped);

const command = Command.make(
  "smoke-built-server",
  {
    serverEntry: Flag.String("server-entry").pipe(
      Flag.withDescription("Path to the server entrypoint relative to the repo root."),
      Flag.optional,
    ),
  },
  (flags) => smokeBuiltServer(flags),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
