import { useAtomValue } from "@effect/atom-react";
import type { SubagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import {
  SWARM_AGENT_TONE,
  swarmAgentState,
  swarmPeerThreadTarget,
  type SwarmAgentState,
} from "@t3tools/client-runtime/swarm";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SwarmSummary } from "@t3tools/contracts/swarm";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { StyleSheet, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { TreeRow } from "../../components/ui/TreeRow";
import { cn } from "../../lib/cn";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";

type Peer = SwarmSummary["peers"][number];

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
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const remote = props.swarms.flatMap((swarm) =>
    swarm.peers.flatMap((peer) =>
      peer.environmentId === props.environmentId ? [] : [peer.environmentId],
    ),
  );
  const links = useLinkedEnvironments(remote.length > 0 ? props.environmentId : null, remote);
  const ownConnection = (id: EnvironmentId) => {
    const own = presentations.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const machineName = (id: EnvironmentId) =>
    presentations.get(id)?.entry.target.label ?? links.get(id) ?? id;

  return props.swarms
    .filter((swarm) => swarm.peers.length > 0)
    .map((swarm) => (
      <View key={swarm.swarmId} className="pb-4">
        <Text textRole="label" numberOfLines={2} className="pb-2 font-t3-medium">
          {swarm.title}
        </Text>
        <View
          className="overflow-hidden border-continuous border-border bg-grouped-card"
          style={{ borderRadius: LIST_SECTION_RADIUS }}
        >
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
              <View
                key={peer.threadId}
                className="border-border"
                style={{ borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth }}
              >
                <SwarmPeerRow
                  swarm={swarm}
                  peer={peer}
                  runsOn={runsOn}
                  onPress={target === null ? undefined : () => props.onOpen(target, peer.name)}
                />
              </View>
            );
          })}
        </View>
      </View>
    ));
}

function SwarmPeerRow(props: {
  readonly swarm: SwarmSummary;
  readonly peer: Peer;
  readonly runsOn: string | null;
  readonly onPress: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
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
      leading={<SubagentStatusDot tone={tone} placement="sheet" halo />}
      title={props.peer.name}
      meta={
        <>
          <Text
            textRole="label"
            className={cn("shrink-0 font-t3-medium", SUBAGENT_TONE_TEXT_CLASS[tone])}
          >
            {messages(STATE_LABEL[state])}
          </Text>
          {props.runsOn === null ? null : (
            <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
              <T>
                on <Var>{props.runsOn}</Var>
              </T>
            </Text>
          )}
        </>
      }
      {...(props.onPress === undefined ? {} : { onPress: props.onPress })}
      accessibilityHint={gt`Opens this agent's thread`}
    />
  );
}
