import {
  isOrchestrationV2WorkActive,
  type Swarm,
  type SwarmManage,
  type SwarmPeer,
  type SwarmPost,
  type SwarmRead,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { type McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { makeBridge, route } from "../peer/SwarmLink.ts";
import { invalid, makeEngine, type Actor } from "./SwarmEngine.ts";
import { branchName, makeLocalHost } from "./SwarmHost.ts";
import { makeForegroundWorkTracker } from "./foregroundWork.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

const make = Effect.gen(function* () {
  const scope = yield* Scope.Scope;
  const threads = yield* ThreadManagementService;
  const local = yield* makeLocalHost;
  const bridge = yield* makeBridge(local);
  const engine = yield* makeEngine(bridge.host);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const devHoldOnStart = Option.isSome(config) && config.value.devUrl !== undefined;
  const watched = new Set<string>();
  const held = new Set<string>();
  const localIds = new Map<ThreadId, string>();
  const followers = new Set<ThreadId>();
  const activity = new Map<ThreadId, number>();
  const follow = Effect.fn("Swarm.follow")(function* (swarm: Swarm, peer: SwarmPeer) {
    let reply = yield* engine.lastReply(peer);
    let seen: string | undefined;
    while (true) {
      const current = yield* engine.details(swarm.swarmId);
      const tracked = current.peers.find(
        (p) => p.threadId === peer.threadId && p.state !== "killed",
      );
      if (current.swarm.status === "settled" || !tracked) return;
      if (!reply) {
        const snapshot = yield* bridge.host.snapshot(swarm, peer);
        const fingerprint = `${snapshot.updatedAt}:${snapshot.busy}:${snapshot.runId ?? ""}:${snapshot.failure ?? ""}`;
        if (fingerprint !== seen || (tracked.state === "working") !== snapshot.busy) {
          yield* engine.reconcile(swarm.swarmId, peer.threadId);
          seen = fingerprint;
        }
      }
      const { pending } = yield* bridge.exchange({ swarm, peer, operation: "watch", reply });
      if (reply && pending?.id !== reply.id) yield* engine.acknowledge(peer, reply.id);
      reply = pending ? yield* engine.linkedRequest(peer, pending) : undefined;
    }
  });
  const register = Effect.fn("Swarm.register")(function* (swarm: Swarm, peer: SwarmPeer) {
    const id = peer.threadId;
    if (swarm.status === "settled" || peer.state === "killed") {
      localIds.delete(id);
      activity.delete(id);
      return;
    }
    if (peer.environmentId === local.here) {
      localIds.set(id, swarm.swarmId);
      return;
    }
    if (followers.has(id)) return;
    followers.add(id);
    yield* follow(swarm, peer).pipe(
      Effect.tapError((e) => Effect.logWarning(e.message)),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- A paired machine can be offline until the peer is killed or the swarm settles.
      Effect.retry(Schedule.spaced("10 seconds")),
      Effect.ensuring(
        Effect.sync(() => {
          followers.delete(id);
        }),
      ),
      Effect.forkIn(scope),
    );
  });
  const linked = Effect.fn("Swarm.linked")(function* (actor: McpThreadInvocationScope) {
    return (yield* local.shell(actor.thread.threadId)).linkOrigin !== undefined;
  });
  const adoptMissing = Effect.fn("Swarm.adoptMissing")(function* (swarm: Swarm) {
    const read = yield* threads.readShellSnapshot({ familyOf: swarm.coordinatorThreadId }).pipe(
      Effect.tapError((e) => Effect.logWarning(`Swarm recovery read failed: ${e.message}`)),
      Effect.orElseSucceed(() => null),
    );
    if (!read) return;
    const snapshot = yield* read.pipe(
      Effect.tapError((e) => Effect.logWarning(`Swarm recovery snapshot failed: ${e.message}`)),
      Effect.orElseSucceed(() => null),
    );
    if (!snapshot) return;
    const current = yield* engine.details(swarm.swarmId);
    for (const thread of snapshot.threads) {
      if (
        thread.deletedAt !== null ||
        thread.swarm?.swarmId !== swarm.swarmId ||
        current.peers.some((p) => p.threadId === thread.id)
      )
        continue;
      yield* engine
        .adopt(swarm.swarmId, {
          threadId: thread.id,
          environmentId: thread.swarm.environmentId,
          name: thread.swarm.name,
          model: thread.modelSelection.model,
          providerInstanceId: thread.providerInstanceId,
          options: thread.modelSelection.options ?? [],
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          // A preparing worktree peer has its swarm branch before its path binds on disk.
          workspaceMode:
            thread.branch === branchName(swarm.swarmId, thread.swarm.name) ? "worktree" : "inherit",
        })
        .pipe(Effect.ignore({ log: "Warn", message: "Swarm peer adoption skipped." }));
    }
  });
  const syncSwarm = Effect.fn("Swarm.syncSwarm")(function* (swarmId: string) {
    if (held.has(swarmId)) return;
    const current = yield* engine.details(swarmId).pipe(Effect.orElseSucceed(() => null));
    if (!current || current.swarm.status !== "active") return;
    watched.add(swarmId);
    for (const peer of current.peers) {
      yield* register(current.swarm, peer);
      if (localIds.has(peer.threadId))
        yield* engine.reconcile(swarmId, peer.threadId).pipe(Effect.ignoreCause({ log: true }));
    }
  });
  const release = Effect.fn("Swarm.release")(function* (swarmId: string) {
    if (!held.delete(swarmId)) return;
    const initial = yield* engine.details(swarmId);
    if (initial.swarm.status === "active") {
      yield* adoptMissing(initial.swarm);
      watched.add(swarmId);
    }
    const current = yield* engine.details(swarmId);
    for (const peer of current.peers) {
      yield* register(current.swarm, peer);
      if (localIds.has(peer.threadId))
        yield* engine.reconcile(swarmId, peer.threadId).pipe(Effect.ignoreCause({ log: true }));
    }
  });
  const manage = Effect.fn("Swarm.manageThread")(function* (actor: Actor, input: SwarmManage) {
    if (actor !== "user" && !("linked" in actor) && (yield* linked(actor))) {
      if (input.action === "status" && input.swarmId)
        return yield* bridge.status(actor.thread.threadId, input.swarmId);
      return yield* invalid(
        "Linked peers can read status and use the board. Roster changes run on the swarm owner.",
      );
    }
    const result = yield* engine
      .manage(actor, input)
      .pipe(
        Effect.onInterrupt(() =>
          input.action === "add" && input.swarmId ? syncSwarm(input.swarmId) : Effect.void,
        ),
      );
    if (input.action === "status" && held.has(result.swarm.swarmId)) return result;
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        held.delete(result.swarm.swarmId);
        if (result.swarm.status === "active") watched.add(result.swarm.swarmId);
        else watched.delete(result.swarm.swarmId);
        for (const p of result.peers) yield* register(result.swarm, p);
      }),
    );
    if (input.action === "add") {
      const peer = result.peers.find((p) => p.name === input.name);
      if (peer && peer.environmentId === local.here) {
        yield* engine.reconcile(result.swarm.swarmId, peer.threadId);
        return yield* engine.details(result.swarm.swarmId);
      }
    }
    return result;
  });
  const post = Effect.fn("Swarm.postThread")(function* (
    actor: McpThreadInvocationScope | "user",
    input: SwarmPost,
  ) {
    if (actor !== "user" && (yield* linked(actor)))
      return yield* bridge.post(actor.thread.threadId, input);
    const message = yield* engine.post(actor, input);
    yield* release(input.swarmId);
    return message;
  });
  const read = Effect.fn("Swarm.readThread")(function* (
    actor: McpThreadInvocationScope,
    input: SwarmRead,
  ) {
    if (yield* linked(actor)) return yield* bridge.read(actor.thread.threadId, input);
    return yield* engine.read(actor, input);
  });
  // A peer whose machine is slow to answer delays only its own later events.
  const reactions = yield* KeyedLock.makeRunner<ThreadId>();
  const start = Effect.gen(function* () {
    yield* Effect.suspend(() => {
      const isForegroundItem = makeForegroundWorkTracker();
      return threads.streamDomainEvents.pipe(
        Stream.runForEach((event) => {
          const foreground = isForegroundItem(event);
          const id = localIds.get(event.threadId);
          const lifecycle =
            event.type === "run.updated" ||
            event.type === "run.created" ||
            event.type === "thread.deleted" ||
            event.type === "thread.pull-request-synced" ||
            event.type === "thread.pull-request-link-updated" ||
            event.type === "run.background-work-cancelled" ||
            (event.type === "subagent.updated" &&
              !isOrchestrationV2WorkActive(event.payload.status)) ||
            (event.type === "provider-thread.updated" &&
              !backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])) ||
            (event.type === "turn-item.updated" &&
              !foreground &&
              turnItemUpdateCanEndBackgroundWork(event.payload));
          if (!id) return lifecycle ? bridge.signal(event.threadId) : Effect.void;
          return Effect.gen(function* () {
            activity.set(event.threadId, yield* Clock.currentTimeMillis);
            if (lifecycle)
              yield* reactions.run(
                event.threadId,
                engine.reconcile(id, event.threadId).pipe(Effect.ignoreCause({ log: true })),
              );
          });
        }),
      );
    }).pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- The event subscription lives for the server scope.
      Effect.retry(Schedule.spaced("1 second")),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    for (const { id } of yield* engine.active()) {
      if (devHoldOnStart) {
        // Hold pre-existing swarms on dev startup so copied databases never wake real providers.
        held.add(id);
        continue;
      }
      // Isolate corrupt or missing rows so one swarm cannot prevent the server from starting.
      yield* Effect.gen(function* () {
        const initial = yield* engine.details(id);
        yield* adoptMissing(initial.swarm);
        const current = yield* engine.details(id);
        watched.add(id);
        for (const peer of current.peers) {
          yield* register(current.swarm, peer);
          if (localIds.has(peer.threadId))
            yield* engine.reconcile(id, peer.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
      }).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* Effect.gen(function* () {
      for (const [id, time] of activity) {
        activity.delete(id);
        yield* engine.activity(id, time);
      }
      if (watched.size) yield* engine.tick(held);
    }).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.forkIn(scope),
    );
  });
  return { ...engine, manage, post, read, start, handle: bridge.handle };
});
export class SwarmService extends Context.Service<SwarmService, Effect.Success<typeof make>>()(
  "t3/orchestration-v2/SwarmService",
) {}
export const layer = Layer.effect(SwarmService, make);
export const linkRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // Read here: request handlers only see the server's own services, not ones given to its routes.
    const service = yield* SwarmService;
    yield* router.add(
      "POST",
      route,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth;
        const settings = yield* ServerSettingsService;
        const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
        if (
          request.headers.origin !== undefined ||
          client._tag === "None" ||
          !client.value.peerLink ||
          client.value.access === "read-only" ||
          settings.managedPolicy?.limits?.linkedEnvironments === false
        )
          return HttpServerResponse.empty({ status: 403 });
        const input = yield* request.json.pipe(Effect.orElseSucceed(() => null));
        const body = yield* service
          .handle(client.value.sessionId, client.value.access, input)
          .pipe(Effect.catch((e) => Effect.succeed({ error: e.message })));
        return HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "no-store" } });
      }),
    );
  }),
);
