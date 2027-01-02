import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ConnectionOnboarding from "../connection/onboarding.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { connectLinkedEnvironment } from "../linkedThread.ts";
import { offersLinkedEnvironments } from "../linkRequest.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import { runEnvironmentRpcCommand } from "./runtime.ts";

// Links are not pushed, and a linked machine can be asleep when this client starts.
const ADOPT_INTERVAL = "5 minutes";

/**
 * Saves the machines `viaEnvironmentId` links to. Only a full-access link can pair a client, and
 * only one allowed to manage access there, so this grants nothing **Connect to interact** would not.
 */
const adoptLinks = Effect.fn("LinkedEnvironmentAdoption.adoptLinks")(function* (
  viaEnvironmentId: EnvironmentId,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
  const targets = yield* Persistence.ConnectionTargetStore;
  const runPromise = Effect.runPromiseWith(
    yield* Effect.context<
      EnvironmentRegistry.EnvironmentRegistry | EnvironmentSessions.EnvironmentSessions
    >(),
  );

  const { links } = yield* runEnvironmentRpcCommand(
    viaEnvironmentId,
    WS_METHODS.peerLinksNames,
    {},
  );
  const removed = new Set(yield* targets.listRemoved);
  const saved = yield* SubscriptionRef.get(registry.entries);
  yield* Effect.forEach(
    links.filter(({ environmentId }) => !saved.has(environmentId) && !removed.has(environmentId)),
    ({ environmentId, label }) =>
      Effect.promise(() =>
        connectLinkedEnvironment({
          label,
          requestPairing: () =>
            runPromise(
              runEnvironmentRpcCommand(viaEnvironmentId, WS_METHODS.peerLinksPairClient, {
                environmentId,
              }).pipe(Effect.orElseSucceed(() => null)),
            ),
          reaches: (host) => runPromise(onboarding.reaches({ host, environmentId })),
          pair: ({ host, pairingCode }) =>
            runPromise(
              onboarding
                .registerPairing({ host, pairingCode, expectedEnvironmentId: environmentId })
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                ),
            ),
        }),
      ).pipe(
        Effect.tap((outcome) =>
          outcome.type === "connected"
            ? Effect.void
            : Effect.logInfo("Could not save a linked environment.", {
                environmentId,
                outcome: outcome.type,
              }),
        ),
      ),
    { concurrency: "unbounded", discard: true },
  );
});

/**
 * Keeps the machines this client's own server links to saved here, as T3 Connect discovery does
 * for an account's. Each browser and each address of the server keeps its own list, so without
 * this a machine added at one is missing at the others. One removed here stays removed. Only the
 * primary environment's links count: links do not chain, and a phone has no server of its own.
 */
const adopt = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;
  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.map(
      (entries) =>
        [...entries.values()].find(({ target }) => target._tag === "PrimaryConnectionTarget")
          ?.target.environmentId,
    ),
    Stream.changes,
    Stream.switchMap((environmentId) =>
      environmentId === undefined
        ? Stream.empty
        : sessions.initialConfig(environmentId).pipe(
            Stream.map((config) => offersLinkedEnvironments(Option.getOrNull(config))),
            Stream.changes,
            Stream.switchMap((offered) =>
              offered
                ? Stream.fromEffectSchedule(
                    adoptLinks(environmentId).pipe(
                      Effect.catch((error) =>
                        Effect.logWarning("Could not read linked environments to save.", { error }),
                      ),
                    ),
                    Schedule.spaced(ADOPT_INTERVAL),
                  )
                : Stream.empty,
            ),
          ),
    ),
    Stream.runDrain,
  );
});

export const layer = Layer.effectDiscard(Effect.forkScoped(adopt));
