import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  SWARM_COORDINATOR,
  swarmAgentState,
  swarmJob,
  swarmLook,
  swarmSnippet,
} from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmDetails, SwarmMessage, SwarmPeer } from "@t3tools/contracts/swarm";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { T, useGT, useLocale, Var } from "gt-react";
import { ChevronDownIcon, PlusIcon, SquareIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "~/lib/utils";
import {
  selectActiveRightPanelSurface,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { swarmDraftKey, useSwarmViewStore } from "~/state/swarmViewStore";
import { environmentThreadShells } from "~/state/threads";
import { AgentElapsed } from "../chat/AgentElapsed";
import { Button } from "../ui/button";
import { SwarmAgentStateLabel, isResting } from "./SwarmAgentState";
import { SwarmAgentTrigger } from "./SwarmAgentTrigger";
import { SwarmAvatar } from "./SwarmAvatar";
import { SwarmMarkdown } from "./SwarmText";
import { useSwarmContextMenu } from "./useSwarmContextMenu";
import { useSwarmModel } from "./useSwarmModel";

const selectLatestReply = (shell: EnvironmentThreadShell | null) => {
  const message = shell?.source.latestVisibleMessage;
  return message?.role === "assistant" ? swarmSnippet(message.text) || null : null;
};

const ROW_CLASS = "flex min-w-0 flex-1 items-start gap-2.5 py-2 pl-3 text-left";

function isPeerOpenInPanel(
  surface: RightPanelSurface | null,
  threadRef: ScopedThreadRef,
  peer: Pick<SwarmPeer, "environmentId" | "threadId">,
): boolean {
  if (surface === null) return false;
  if (surface.kind === "thread") {
    return peer.environmentId === threadRef.environmentId && surface.threadId === peer.threadId;
  }
  if (surface.kind === "linked-thread") {
    return surface.environmentId === peer.environmentId && surface.threadId === peer.threadId;
  }
  return false;
}

function AgentRow({
  avatar,
  name,
  state,
  job,
  line,
  failed = false,
}: {
  avatar: ReactNode;
  name: string;
  state: ReactNode;
  job: string;
  /** The last thing the agent said, or why it failed. */
  line: string | null;
  failed?: boolean;
}) {
  return (
    <>
      {avatar}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
          <span className="ms-auto shrink-0 text-xs">{state}</span>
        </span>
        <span className="mt-0.5 block truncate text-xs leading-4">{job}</span>
        {line === null ? null : (
          <span
            className={cn(
              "block truncate text-xs leading-4",
              failed ? "text-destructive-foreground" : "text-secondary-label",
            )}
          >
            {line}
          </span>
        )}
      </span>
    </>
  );
}

function CoordinatorRow({
  threadRef,
  lastMessage,
  openInPanel,
}: {
  threadRef: ScopedThreadRef;
  lastMessage: SwarmMessage | undefined;
  openInPanel: boolean;
}) {
  const gt = useGT();
  const menu = useSwarmContextMenu();
  const shell = useQuietThreadShell(threadRef);
  const working = shell?.source.activityRunStatus != null;
  const member = { name: SWARM_COORDINATOR, ...threadRef };
  return (
    <li
      aria-current={openInPanel ? "true" : undefined}
      className={cn("flex hover:bg-accent/60", openInPanel && "bg-accent")}
      onContextMenu={menu ? (event) => menu.openMemberMenu(member, event) : undefined}
    >
      <SwarmAgentTrigger
        panelRef={threadRef}
        peer={member}
        className={cn(ROW_CLASS, "pr-9")}
        onContextMenu={menu ? (event) => menu.openMemberMenu(member, event) : undefined}
      >
        <AgentRow
          avatar={
            <SwarmAvatar look={swarmLook([], SWARM_COORDINATOR)} size="medium" asleep={!working} />
          }
          name={SWARM_COORDINATOR}
          state={<SwarmAgentStateLabel state={working ? "working" : "waiting"} />}
          job={gt`Leads the others from this chat`}
          line={lastMessage ? swarmSnippet(lastMessage.text) : null}
        />
      </SwarmAgentTrigger>
    </li>
  );
}

function PeerDetails({
  peer,
  model,
  account,
  elapsed,
  details,
  threadRef,
  stop,
  stopDisabled,
}: {
  peer: SwarmPeer;
  model: string | null;
  account: string;
  elapsed: ReactNode;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  stop: (() => void) | null;
  stopDisabled: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { tokens } = peer;
  const quota = peer.quota?.windows.filter(
    (window) => window.status === "available" && window.usedPercent !== null,
  );
  const facts: ReadonlyArray<readonly [string, ReactNode]> = [
    ...(model
      ? [
          [
            gt`Model`,
            <span key="model" className="inline-flex items-baseline gap-2">
              <span>{model}</span>
              {elapsed ? (
                <span className="text-secondary-label tabular-nums">{elapsed}</span>
              ) : null}
            </span>,
          ] as const,
        ]
      : elapsed
        ? [
            [
              gt`Elapsed`,
              <span key="elapsed" className="tabular-nums">
                {elapsed}
              </span>,
            ] as const,
          ]
        : []),
    [
      gt`Account`,
      <>
        {account}
        {quota?.map((window) => (
          <span key={window.id} className="block tabular-nums">
            {gt`${{ label: window.label }}: ${{ percent: Math.round(window.usedPercent!) }}% used`}
          </span>
        ))}
      </>,
    ],
    [
      gt({ context: "git" })`Branch`,
      peer.workspaceMode === "inherit"
        ? gt`Shares another agent's folder`
        : (peer.branch ?? gt`None`),
    ],
    [
      gt`Tokens`,
      tokens.status === "unavailable"
        ? gt`Not reported`
        : gt`${{ input: formatTokens(tokens.input, locale) }} in, ${{ output: formatTokens(tokens.output, locale) }} out`,
    ],
  ];
  return (
    <div className="pr-3 pb-3 pl-14.5 text-sm">
      <div className="max-h-60 overflow-y-auto select-text">
        <SwarmMarkdown text={peer.brief} author={peer} details={details} threadRef={threadRef} />
      </div>
      <dl className="mt-3 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs wrap-anywhere">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-secondary-label">{label}</dt>
            <dd className="select-text">{value}</dd>
          </div>
        ))}
      </dl>
      {stop === null ? null : (
        <div className="mt-3">
          <Button size="xs" variant="outline" disabled={stopDisabled} onClick={stop}>
            <SquareIcon aria-hidden className="size-3 fill-current" />
            <T>
              Stop <Var>{peer.name}</Var>
            </T>
          </Button>
        </div>
      )}
    </div>
  );
}

function PeerRow({
  peer,
  details,
  threadRef,
  lastMessage,
  highlighted,
  openInPanel,
  onHighlight,
  stop,
  stopDisabled,
}: {
  peer: SwarmPeer;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  lastMessage: SwarmMessage | undefined;
  highlighted: boolean;
  openInPanel: boolean;
  onHighlight: (name: string | null) => void;
  stop: ((name: string) => void) | null;
  stopDisabled: boolean;
}) {
  const gt = useGT();
  const menu = useSwarmContextMenu();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const label = useSwarmModel(peer, peer);
  const shell = useQuietThreadShell(peer);
  const latestReply = useAtomValue(
    environmentThreadShells.threadShellAtom(peer),
    selectLatestReply,
  );
  const state = swarmAgentState(peer, details.swarm, shell?.source ?? null);
  const startedAt = shell?.source.activityRunStartedAt ?? shell?.source.latestRunStartedAt;
  const elapsed =
    state === "working" && startedAt ? (
      <AgentElapsed
        environmentId={threadRef.environmentId}
        agent={{
          status: "running",
          startedAt: DateTime.formatIso(startedAt),
          completedAt: null,
        }}
        compact
      />
    ) : null;
  const posted = lastMessage ? swarmSnippet(lastMessage.text) : null;
  const { name } = peer;
  return (
    <li
      className={cn(openInPanel ? "bg-accent/70" : highlighted && "bg-accent/60")}
      onPointerEnter={() => onHighlight(name)}
      onPointerLeave={() => onHighlight(null)}
    >
      <div
        className="flex items-start hover:bg-accent/60"
        onContextMenu={menu ? (event) => menu.openMemberMenu(peer, event) : undefined}
      >
        <SwarmAgentTrigger
          panelRef={threadRef}
          peer={peer}
          aria-current={openInPanel ? "true" : undefined}
          className={ROW_CLASS}
          onContextMenu={menu ? (event) => menu.openMemberMenu(peer, event) : undefined}
        >
          <AgentRow
            avatar={
              <SwarmAvatar
                look={swarmLook(details.peers, name)}
                size="medium"
                asleep={isResting(state)}
              />
            }
            name={name}
            state={<SwarmAgentStateLabel state={state} />}
            job={swarmJob(peer.brief)}
            line={
              state === "failed"
                ? (peer.lastError ?? posted)
                : isResting(state)
                  ? (posted ?? latestReply)
                  : (latestReply ?? posted)
            }
            failed={state === "failed"}
          />
        </SwarmAgentTrigger>
        <div className="flex w-9 shrink-0 justify-center pt-1.5">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Details about ${{ name }}`}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDownIcon aria-hidden className={expanded ? "rotate-180" : undefined} />
          </Button>
        </div>
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded ? (
          <PeerDetails
            peer={peer}
            model={label?.model ?? null}
            account={label?.account ?? peer.providerInstanceId}
            elapsed={elapsed}
            details={details}
            threadRef={threadRef}
            stop={stop !== null && peer.state !== "killed" ? () => stop(name) : null}
            stopDisabled={stopDisabled}
          />
        ) : null}
      </div>
    </li>
  );
}

export function SwarmAgents({
  details,
  threadRef,
  messages,
  highlighted,
  onHighlight,
  stop,
  stopDisabled,
}: {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  messages: ReadonlyArray<SwarmMessage>;
  highlighted: string | null;
  onHighlight: (name: string | null) => void;
  stop: ((name: string) => void) | null;
  stopDisabled: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const canAdd = useAtomValue(
    serverEnvironment.swarmControl.permissionAtom(threadRef.environmentId, { action: "add" }),
  );
  const activeSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, threadRef),
  );
  const lastMessages = new Map<string, SwarmMessage>();
  for (const message of messages) {
    if (message.kind === "message") lastMessages.set(message.author, message);
  }
  const { tokens } = details;
  return (
    <>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 px-3">
        <h3 className="text-xs font-medium text-secondary-label">
          <T>Agents</T>
        </h3>
        {canAdd ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              useSwarmViewStore
                .getState()
                .requestAddAgent(swarmDraftKey(threadRef, details.swarm.swarmId))
            }
          >
            <PlusIcon aria-hidden />
            <T>Add agent</T>
          </Button>
        ) : null}
      </div>
      <ul aria-label={gt`Agents`}>
        <CoordinatorRow
          threadRef={threadRef}
          lastMessage={lastMessages.get(SWARM_COORDINATOR)}
          openInPanel={activeSurface?.kind === "coordinator-chat"}
        />
        {details.peers.map((peer) => (
          <PeerRow
            key={peer.name}
            peer={peer}
            details={details}
            threadRef={threadRef}
            lastMessage={lastMessages.get(peer.name)}
            highlighted={highlighted === peer.name}
            openInPanel={isPeerOpenInPanel(activeSurface, threadRef, peer)}
            onHighlight={onHighlight}
            stop={stop}
            stopDisabled={stopDisabled}
          />
        ))}
      </ul>
      {details.peers.length === 0 ? (
        <p className="py-2 pr-3 pl-14.5 text-sm text-secondary-label">
          <T>The coordinator is about to add agents.</T>
        </p>
      ) : tokens.status === "unavailable" ? null : (
        <p className="py-2 pr-3 pl-14.5 text-xs text-secondary-label tabular-nums">
          {gt`${{ total: formatTokens(tokens.total, locale) }} tokens used by the agents so far`}
        </p>
      )}
    </>
  );
}
