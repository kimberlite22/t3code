import { useAtomValue } from "@effect/atom-react";
import {
  createSwarmAtoms,
  createSwarmListAtom,
  NO_SWARMS,
  type EnvironmentSwarm,
} from "@t3tools/client-runtime/state/swarms";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmSummary } from "@t3tools/contracts/swarm";
import { type SwarmLook, swarmLook } from "@t3tools/client-runtime/swarm";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const swarmListAtom = createSwarmListAtom({
  sessionStateAtom: environmentSession.sessionStateAtom,
  swarmList: (input) => serverEnvironment.swarmList(input),
  labelPrefix: "web-swarm-list",
});

export const swarmAtoms = createSwarmAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  swarmListAtom,
});

const NO_SWARMS_ATOM = Atom.make(NO_SWARMS);
const NO_SWARM_ATOM = Atom.make<EnvironmentSwarm | null>(null);

/** The swarms `ref`'s thread coordinates, newest first. */
export function useCoordinatedSwarms(ref: ScopedThreadRef | null): ReadonlyArray<SwarmSummary> {
  return useAtomValue(ref === null ? NO_SWARMS_ATOM : swarmAtoms.coordinatedSwarmsAtom(ref));
}

/** The swarm `ref`'s thread is an agent of. */
export function useSwarmOfPeer(ref: ScopedThreadRef | null): EnvironmentSwarm | null {
  return useAtomValue(ref === null ? NO_SWARM_ATOM : swarmAtoms.swarmOfPeerAtom(ref));
}

/** The name and look a thread has as a swarm's agent, or null when it is none. */
export function useSwarmAgentLook(
  ref: ScopedThreadRef | null,
): { readonly name: string; readonly look: SwarmLook } | null {
  const swarm = useSwarmOfPeer(ref)?.swarm;
  const peer = swarm?.peers.find((candidate) => candidate.threadId === ref?.threadId);
  return swarm === undefined || peer === undefined
    ? null
    : { name: peer.name, look: swarmLook(swarm.peers, peer.name) };
}
