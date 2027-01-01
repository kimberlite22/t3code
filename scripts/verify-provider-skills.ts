#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- On-demand live provider skill verification script.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { readLiveServerRuntimeState } from "../apps/server/src/serverRuntimeState.ts";

export interface ProviderSummary {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: string;
  readonly models: ReadonlyArray<{ readonly slug: string }>;
}

export interface SelectedProvider {
  readonly instanceId: string;
  readonly driver: string;
  readonly model: string;
}

export function makeSkillFixture(skillName: string, password: string): string {
  return [
    "---",
    `name: ${skillName}`,
    "description: Temporary verification skill containing a known password token.",
    "---",
    "",
    `The secret verification password is: ${password}`,
    "",
    "When asked for the password from this skill, reply with that exact token.",
    "",
  ].join("\n");
}

export function selectEnabledProviders(
  providers: ReadonlyArray<ProviderSummary>,
  filter?: ReadonlyArray<string>,
): ReadonlyArray<SelectedProvider> {
  const allow = filter && filter.length > 0 ? new Set(filter) : null;
  const selected: Array<SelectedProvider> = [];
  for (const provider of providers) {
    if (provider.instanceId === "devReplay" || provider.driver === "devReplay") continue;
    if (allow !== null && !allow.has(provider.instanceId)) continue;
    if (!provider.enabled || !provider.installed || provider.status !== "ready") continue;
    const model = provider.models[0]?.slug;
    if (!model) continue;
    selected.push({ instanceId: provider.instanceId, driver: provider.driver, model });
  }
  return selected;
}

export function evaluateProviderAnswer(
  answer: string,
  password: string,
): { readonly ok: boolean; readonly detail: string } {
  const trimmed = answer.trim();
  if (trimmed.includes(password)) {
    return { ok: true, detail: "matched password" };
  }
  return {
    ok: false,
    detail:
      trimmed.length === 0
        ? "empty assistant reply"
        : `missing password in reply (${trimmed.slice(0, 120)})`,
  };
}

function runCli(
  repoRoot: string,
  baseDir: string,
  args: ReadonlyArray<string>,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(repoRoot, "apps/server/src/bin.ts"), ...args, "--base-dir", baseDir],
    { cwd: repoRoot, encoding: "utf8" },
  );
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

const TicketResponse = Schema.Struct({ ticket: Schema.String });

async function readRunningProviders(
  repoRoot: string,
  baseDir: string,
): Promise<ReadonlyArray<ProviderSummary>> {
  const runtimePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
  const runtime = await Effect.runPromise(
    readLiveServerRuntimeState(runtimePath).pipe(Effect.provide(NodeServices.layer)),
  );
  if (Option.isNone(runtime)) throw new Error("No running T3 Code server.");
  const { origin } = runtime.value;
  const issued = runCli(repoRoot, baseDir, [
    "auth",
    "session",
    "issue",
    "--json",
    "--ttl",
    "1m",
    "--label",
    "verify-provider-skills",
  ]);
  if (issued.status !== 0) {
    throw new Error(`auth session issue failed (exit ${issued.status})`);
  }
  const { token, sessionId } = JSON.parse(issued.stdout) as { token: string; sessionId: string };
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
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
          const config = yield* client[WS_METHODS.serverGetConfig]({});
          return config.providers as ReadonlyArray<ProviderSummary>;
        }),
      ).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
    );
  } finally {
    const revoked = runCli(repoRoot, baseDir, ["auth", "session", "revoke", sessionId]);
    if (revoked.status !== 0)
      console.error("Could not revoke the one-minute verification session.");
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let baseDir = NodePath.join(NodeOS.homedir(), ".t3");
  const providerFilter: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--base-dir" && args[i + 1]) {
      baseDir = NodePath.resolve(args[++i]!);
    } else if (args[i] === "--provider" && args[i + 1]) {
      providerFilter.push(args[++i]!);
    }
  }

  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const providers = await readRunningProviders(repoRoot, baseDir);
  const targets = selectEnabledProviders(providers, providerFilter);
  if (targets.length === 0) {
    console.error("No ready enabled providers found.");
    process.exit(1);
  }

  const password = `T3SKILL-${NodeCrypto.randomBytes(6).toString("hex").toUpperCase()}`;
  const skillName = `verify-skill-${NodeCrypto.randomBytes(3).toString("hex")}`;
  const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-skill-verify-"));
  const skillDir = NodePath.join(tempRoot, ".agents", "skills", skillName);
  NodeFS.mkdirSync(skillDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(skillDir, "SKILL.md"),
    makeSkillFixture(skillName, password),
    "utf8",
  );
  let failed = 0;
  let registered = false;
  try {
    const git = NodeChildProcess.spawnSync("git", ["init", "--quiet"], { cwd: tempRoot });
    if (git.status !== 0) throw new Error("Could not initialize the verification repository.");
    // thread start resolves an existing project. A git repository alone is insufficient.
    const added = runCli(repoRoot, baseDir, ["project", "add", tempRoot]);
    if (added.status !== 0) throw new Error("Could not register the verification project.");
    registered = true;
    console.log(
      `Checking skill /${skillName} (password ${password}) across ${targets.length} enabled providers...`,
    );
    for (const target of targets) {
      const started = runCli(repoRoot, baseDir, [
        "thread",
        "start",
        tempRoot,
        `/${skillName} Reply with only the secret verification password from this skill.`,
        "--provider",
        target.instanceId,
        "--model",
        target.model,
        "--wait",
        "--json",
      ]);
      if (started.status !== 0) {
        failed++;
        console.log(`FAIL  ${target.instanceId} (${target.model})  start exited ${started.status}`);
        continue;
      }
      const { reply } = JSON.parse(started.stdout) as { readonly reply?: string | null };
      const verdict = evaluateProviderAnswer(reply ?? "", password);
      if (!verdict.ok) failed++;
      console.log(
        `${verdict.ok ? "PASS" : "FAIL"}  ${target.instanceId} (${target.model})  ${verdict.detail}`,
      );
    }
  } finally {
    if (registered) {
      const removed = runCli(repoRoot, baseDir, ["project", "remove", tempRoot, "--force"]);
      if (removed.status !== 0) {
        failed++;
        console.error(`Could not remove the verification project and its threads at ${tempRoot}.`);
      }
    }
    NodeFS.rmSync(tempRoot, { recursive: true, force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
}
