import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import type { SubagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import {
  SWARM_AGENT_TONE,
  swarmAgentState,
  swarmPeerThreadTarget,
  type SwarmAgentState,
} from "@t3tools/client-runtime/swarm";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SwarmSummary } from "@t3tools/contracts/swarm";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { TreeCard, TreeRow } from "../../ui/TreeRow.tsx";
import { MetaText, SubagentStatusDot, toneColor } from "./SubagentMeta.tsx";

type Peer = SwarmSummary["peers"][number];

const NO_LINK_NAMES = Atom.make(AsyncResult.initial<{ readonly links: [] }>());

const STATE_LABEL = {
  approval: msg("Needs approval"),
  input: msg("Needs your input"),
  working: msg({ context: "agent status" })`Working`,
  waiting: msg({ context: "agent status" })`Waiting`,
  failed: msg({ context: "agent status" })`Failed`,
  stopped: msg("Stopped"),
  finished: msg({ context: "agent status" })`Completed`,
} as const satisfies Record<SwarmAgentState, unknown>;

/** The agents of each swarm a thread coordinates; they have no rows in thread lists. */
export function ThreadSwarmPeers(props: {
  readonly environmentId: EnvironmentId;
  readonly swarms: ReadonlyArray<SwarmSummary>;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
}) {
  const theme = useTheme();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const remote = props.swarms.some((swarm) =>
    swarm.peers.some((peer) => peer.environmentId !== props.environmentId),
  );
  const offered = offersLinkedEnvironments(presentations.get(props.environmentId)?.serverConfig);
  const names = useAtomValue(
    remote && offered
      ? peerLinkEnvironment.names({ environmentId: props.environmentId, input: {} })
      : NO_LINK_NAMES,
  );
  const links = new Map(
    (AsyncResult.getOrElse(names, () => null)?.links ?? []).map((link) => [
      link.environmentId,
      link.label,
    ]),
  );
  const ownConnection = (id: EnvironmentId) => {
    const own = presentations.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const machineName = (id: EnvironmentId) =>
    presentations.get(id)?.entry.target.label ?? links.get(id) ?? id;

  return props.swarms
    .filter((swarm) => swarm.peers.length > 0)
    .map((swarm) => (
      <View key={swarm.swarmId} layout={{ gap: 8 }}>
        <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {swarm.title}
        </Text>
        <TreeCard>
          {swarm.peers.map((peer, index) => {
            const remotePeer = peer.environmentId !== props.environmentId;
            const runsOn = remotePeer ? machineName(peer.environmentId) : null;
            const target = swarmPeerThreadTarget(
              peer,
              props.environmentId,
              runsOn,
              ownConnection,
              (id) => links.has(id),
            );
            return (
              <View key={peer.threadId}>
                {index === 0 ? null : (
                  <View layout={{ height: 1 }} style={{ background: theme.separator }} />
                )}
                <SwarmPeerRow
                  swarm={swarm}
                  peer={peer}
                  runsOn={runsOn}
                  onPress={target === null ? undefined : () => props.onOpen(target, peer.name)}
                />
              </View>
            );
          })}
        </TreeCard>
      </View>
    ));
}

function SwarmPeerRow(props: {
  readonly swarm: SwarmSummary;
  readonly peer: Peer;
  readonly runsOn: string | null;
  readonly onPress: (() => void) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const shell = useAtomValue(
    environmentThreadShells.quietThreadShellAtom({
      environmentId: props.peer.environmentId,
      threadId: props.peer.threadId,
    }),
  );
  const state = swarmAgentState(props.peer, props.swarm, shell?.source ?? null);
  const tone = SWARM_AGENT_TONE[state];

  return (
    <TreeRow
      level={0}
      leading={<SubagentStatusDot tone={tone} />}
      title={props.peer.name}
      meta={
        <>
          <MetaText medium color={toneColor(theme, tone)}>
            {m(STATE_LABEL[state])}
          </MetaText>
          {props.runsOn === null ? null : (
            <MetaText shrink>{m(msg`on ${{ label: props.runsOn }}`)}</MetaText>
          )}
        </>
      }
      onPress={props.onPress}
    />
  );
}
