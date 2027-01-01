import { useAtomValue } from "@effect/atom-react";
import {
  createSwarmAtoms,
  createSwarmListAtom,
  NO_SWARMS,
} from "@t3tools/client-runtime/state/swarms";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmSummary } from "@t3tools/contracts/swarm";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

const swarmListAtom = createSwarmListAtom({
  sessionStateAtom: environmentSession.sessionStateAtom,
  swarmList: serverEnvironment.swarmList,
  labelPrefix: "mobile-swarm-list",
});

export const swarmAtoms = createSwarmAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  swarmListAtom,
});

const NO_SWARMS_ATOM = Atom.make(NO_SWARMS);

/** The swarms `ref`'s thread coordinates that have at least one peer, newest first. */
export function useCoordinatedSwarms(ref: ScopedThreadRef | null): ReadonlyArray<SwarmSummary> {
  const swarms = useAtomValue(
    ref === null ? NO_SWARMS_ATOM : swarmAtoms.coordinatedSwarmsAtom(ref),
  );
  return useMemo(() => {
    const withPeers = swarms.filter((swarm) => swarm.peers.length > 0);
    if (withPeers.length === swarms.length) return swarms;
    return withPeers.length === 0 ? NO_SWARMS : withPeers;
  }, [swarms]);
}
