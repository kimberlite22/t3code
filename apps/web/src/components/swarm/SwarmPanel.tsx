import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { currentSwarm } from "@t3tools/client-runtime/state/swarms";
import { SWARM_COORDINATOR } from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmControl, SwarmDetails, SwarmSummary } from "@t3tools/contracts/swarm";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  EllipsisIcon,
  NetworkIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useCoordinatedSwarms } from "~/state/swarms";
import {
  swarmDraftKey,
  useSwarmMapOpen,
  useSwarmSelectedId,
  useSwarmViewStore,
} from "~/state/swarmViewStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SwarmAgents } from "./SwarmAgents";
import { SwarmComposer } from "./SwarmComposer";
import { SwarmMap } from "./SwarmMap";
import { SwarmMessages } from "./SwarmMessages";
import { SwarmMemberLink } from "./SwarmText";
import { SwarmContextMenuProvider } from "./useSwarmContextMenu";
import { useSwarmMessages } from "./useSwarmMessages";

type PanelTab = "messages" | "agents" | "map";

export function SwarmPanel({
  threadRef,
  mode = "panel",
}: {
  threadRef: ScopedThreadRef;
  mode?: "main" | "panel";
}) {
  const swarms = useCoordinatedSwarms(threadRef);
  const selectedId = useSwarmSelectedId(threadRef);
  const activeSwarmId = swarms.find((swarm) => swarm.status === "active")?.swarmId ?? null;
  const [seenActiveId, setSeenActiveId] = useState<string | null>(activeSwarmId);
  const newActiveArrived = activeSwarmId !== null && activeSwarmId !== seenActiveId;
  if (activeSwarmId !== seenActiveId) {
    setSeenActiveId(activeSwarmId);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears a stale historical swarm selection when a newly started active swarm appears
  useEffect(() => {
    if (newActiveArrived && selectedId !== null && selectedId !== activeSwarmId) {
      useSwarmViewStore.getState().setSelectedSwarmId(threadRef, null);
    }
  }, [activeSwarmId, newActiveArrived, selectedId, threadRef]);
  const summary =
    (newActiveArrived ? undefined : swarms.find((swarm) => swarm.swarmId === selectedId)) ??
    currentSwarm(swarms);
  const query = useEnvironmentQuery(
    summary === null
      ? null
      : serverEnvironment.swarmDetails({
          environmentId: threadRef.environmentId,
          input: { swarmId: summary.swarmId },
        }),
  );
  const handleSelect = (swarmId: string) => {
    useSwarmViewStore.getState().setSelectedSwarmId(threadRef, swarmId);
  };
  if (summary === null) {
    return (
      <p className="p-3 text-sm text-secondary-label">
        <T>Ask this thread's agent to start a swarm.</T>
      </p>
    );
  }
  if (!query.data) {
    return query.error ? (
      <div role="alert" className="p-3 text-sm text-destructive-foreground">
        {query.error}{" "}
        <Button size="xs" variant="ghost" onClick={query.refresh}>
          <T>Retry</T>
        </Button>
      </div>
    ) : (
      <div className="flex h-full min-h-24 items-center justify-center p-3 text-sm text-secondary-label">
        <T>Loading swarm...</T>
      </div>
    );
  }
  return (
    <SwarmView
      key={summary.swarmId}
      threadRef={threadRef}
      mode={mode}
      details={query.data}
      swarms={swarms}
      onSelect={handleSelect}
      refresh={query.refresh}
    />
  );
}

function Title({
  swarm,
  swarms,
  mode,
  onSelect,
}: {
  swarm: SwarmDetails["swarm"];
  swarms: ReadonlyArray<SwarmSummary>;
  mode: "main" | "panel";
  onSelect: (swarmId: string) => void;
}) {
  const gt = useGT();
  if (swarms.length < 2) {
    if (mode === "main") return null;
    return <h2 className="min-w-0 truncate text-xs font-medium">{swarm.title}</h2>;
  }
  return (
    <div className="flex min-w-0">
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="ghost" />}>
          <span className="max-w-60 truncate">{swarm.title}</span>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={swarm.swarmId} onValueChange={onSelect}>
            {swarms.map((candidate) => (
              <MenuRadioItem key={candidate.swarmId} value={candidate.swarmId} closeOnClick>
                {candidate.status === "active"
                  ? candidate.title
                  : gt`${{ title: candidate.title }} (settled)`}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

function Goal({ goal }: { goal: NonNullable<SwarmDetails["swarm"]["goal"]> }) {
  const gt = useGT();
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const items = goal.checklist ?? [];
  const done = items.filter((item) => item.done).length;
  return (
    <div className="shrink-0 bg-foreground/4">
      <div className="mx-auto w-full max-w-(--chat-content-max-width) sm:px-3">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          className="flex w-full cursor-pointer items-start gap-2 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={() => setExpanded(!expanded)}
        >
          <span className="min-w-0 flex-1">
            {goal.summary ? (
              <span className={cn("block leading-5 wrap-anywhere", !expanded && "line-clamp-2")}>
                {goal.summary}
              </span>
            ) : null}
            {items.length > 0 ? (
              <span className={cn("flex items-center gap-2 text-xs", goal.summary && "mt-1.5")}>
                <span
                  aria-hidden
                  className="h-1.5 w-32 overflow-hidden rounded-full bg-foreground/12"
                >
                  <span
                    className="block h-full bg-success"
                    style={{ width: `${(done / items.length) * 100}%` }}
                  />
                </span>
                <span className="tabular-nums">
                  {gt`${{ done }} of ${{ total: items.length }} done`}
                </span>
              </span>
            ) : null}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("mt-0.5 size-4 shrink-0 text-icon-muted", expanded && "rotate-180")}
          />
        </button>
        <ul id={listId} hidden={!expanded} className="max-h-64 overflow-y-auto px-3 pb-2.5">
          {Array.from(items.entries(), ([index, item]) => (
            <li key={index} className="flex items-start gap-2 py-1 leading-5">
              {item.done ? (
                <CheckIcon
                  aria-label={gt`Done`}
                  className="mt-0.5 size-4 shrink-0 text-success-foreground"
                />
              ) : (
                <CircleIcon
                  aria-label={gt`Not done yet`}
                  className="mt-0.5 size-4 shrink-0 text-icon-muted"
                />
              )}
              <span className="min-w-0 wrap-anywhere">{item.text}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const QUIET_MINUTES = [5, 10, 30, 60];

function UnfinishedWork({
  stranded,
  details,
  threadRef,
  busy,
  end,
  cancel,
}: {
  stranded: NonNullable<SwarmDetails["stranded"]>;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  busy: boolean;
  end: () => void;
  cancel: () => void;
}) {
  const gt = useGT();
  return (
    <section
      role="alert"
      className="scrollbar-gutter-both max-h-1/2 shrink-0 overflow-y-auto bg-warning-surface p-3"
    >
      <div className="mx-auto flex w-full max-w-(--chat-content-max-width) items-start gap-2 sm:px-3">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        <div className="min-w-0 flex-1">
          <p>
            <T>
              Settling now stops the agents that are still working and deletes changes they have not
              committed. Their branches stay.
            </T>
          </p>
          <ul className="my-2">
            {stranded.map((agent) => (
              <li key={agent.name} className="flex gap-2 wrap-anywhere">
                <SwarmMemberLink
                  details={details}
                  threadRef={threadRef}
                  name={agent.name}
                  className="shrink-0 font-medium"
                />
                <span>
                  {[
                    agent.working && gt`still working`,
                    agent.dirty && gt`uncommitted changes`,
                    agent.unmerged && gt`branch not merged`,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button size="xs" variant="destructive-outline" disabled={busy} onClick={end}>
              <T>Settle anyway</T>
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>
              <T>Keep it active</T>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

function SwarmView({
  threadRef,
  mode,
  details,
  swarms,
  onSelect,
  refresh,
}: {
  threadRef: ScopedThreadRef;
  mode: "main" | "panel";
  details: SwarmDetails;
  swarms: ReadonlyArray<SwarmSummary>;
  onSelect: (swarmId: string) => void;
  refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const { swarm, peers } = details;
  const { swarmId, goal } = swarm;
  const active = swarm.status === "active";
  const history = useSwarmMessages(environmentId, details);
  const mapOpen = useSwarmMapOpen(threadRef);
  const [tab, setTab] = useState<PanelTab>("messages");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const control = useAtomCommand(serverEnvironment.swarmControl, { reportFailure: false });
  const permitted = useAtomValue(serverEnvironment.swarmControl.permissionAtom(environmentId));
  const canPost = useAtomValue(serverEnvironment.swarmPost.permissionAtom(environmentId));
  const canEnd = useAtomValue(
    serverEnvironment.swarmControl.permissionAtom(environmentId, { action: "settle", swarmId }),
  );
  const endRequest = useSwarmViewStore(
    (state) => state.endRequestByThread[scopedThreadKey(threadRef)] ?? null,
  );
  const draftKey = swarmDraftKey(threadRef, swarmId);
  const pendingComposerActivity = useSwarmViewStore(
    (state) =>
      state.addAgentRequestBySwarm[draftKey]?.id ?? state.insertRequestBySwarm[draftKey]?.id ?? 0,
  );
  const [seenComposerActivity, setSeenComposerActivity] = useState(pendingComposerActivity);
  if (pendingComposerActivity !== 0 && pendingComposerActivity !== seenComposerActivity) {
    setSeenComposerActivity(pendingComposerActivity);
    if (tab !== "messages") setTab("messages");
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stranded, setStranded] = useState<SwarmDetails["stranded"]>(undefined);
  const run = async (input: Omit<typeof SwarmControl.Type, "swarmId">) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await control({ environmentId, input: { ...input, swarmId } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setStranded(result.value.stranded?.length ? result.value.stranded : undefined);
    refresh();
  };
  const consumeEndRequest = useStableCallback((request: typeof endRequest) => {
    if (request === null || request.swarmId !== swarmId) return;
    useSwarmViewStore.getState().clearEndSwarmRequest(threadRef, request.id);
    if (request.action === "unsettle") {
      if (!active && permitted) {
        void run({ action: "unsettle" });
      }
    } else if (active && canEnd) {
      void run({ action: "settle" });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes one-shot end-swarm requests emitted by sidebar and context menu actions
  useEffect(() => {
    consumeEndRequest(endRequest);
  }, [endRequest, consumeEndRequest]);

  const coordinating = useQuietThreadShell(threadRef)?.source.activityRunStatus != null;
  const working = [
    ...(coordinating ? [SWARM_COORDINATOR] : []),
    ...peers.filter((peer) => peer.state === "working").map((peer) => peer.name),
  ];
  const quietMinutes = swarm.stallTimeoutSeconds / 60;
  const tabs: ReadonlyArray<readonly [PanelTab, string, number | null]> = [
    ["messages", gt`Messages`, details.latestSeq],
    ["agents", gt`Agents`, peers.length + 1],
    ["map", gt({ context: "picture of which agents message each other" })`Map`, null],
  ];
  const failure = error ?? history.failure?.error ?? null;

  const setMapOpen = (open: boolean) => {
    useSwarmViewStore.getState().setMapOpen(threadRef, open);
    if (open) {
      setTab("map");
    } else if (tab === "map") {
      setTab("messages");
    }
  };

  return (
    <SwarmContextMenuProvider
      threadRef={threadRef}
      details={details}
      active={active}
      canPost={canPost}
      canKill={permitted}
      canEnd={canEnd}
      busy={busy}
      onKillPeer={(name) => void run({ action: "kill", name })}
      onEndSwarm={() => void run({ action: "settle" })}
      onUnsettleSwarm={() => void run({ action: "unsettle" })}
    >
      <div className="@container/swarm flex h-full min-h-0 flex-col text-sm">
        <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 pr-1.5 pl-3">
          <Title swarm={swarm} swarms={swarms} mode={mode} onSelect={onSelect} />
          <span
            className={cn(
              "shrink-0 text-xs tabular-nums",
              active && working.length > 0 ? "text-success-foreground" : "text-secondary-label",
            )}
          >
            {!active
              ? gt({ context: "swarm status" })`Settled`
              : working.length === 0
                ? gt`No one working`
                : gt`${{ count: working.length }} working`}
          </span>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            <Button
              size="xs"
              variant={mapOpen ? "secondary" : "ghost"}
              className="hidden @min-[50rem]/swarm:inline-flex"
              aria-pressed={mapOpen}
              onClick={() => setMapOpen(!mapOpen)}
            >
              <NetworkIcon aria-hidden />
              <T>Map</T>
            </Button>
            {permitted || canEnd ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Swarm options`} />
                  }
                >
                  <EllipsisIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  {permitted ? (
                    <MenuSub>
                      <MenuSubTrigger>
                        <T>Alert when an agent goes silent</T>
                      </MenuSubTrigger>
                      <MenuSubPopup>
                        <MenuRadioGroup
                          value={String(quietMinutes)}
                          onValueChange={(value) =>
                            void run({
                              action: "configure",
                              stallTimeoutSeconds: Math.round(Number(value) * 60),
                            })
                          }
                        >
                          <MenuRadioItem value="0" closeOnClick>
                            <T>Never</T>
                          </MenuRadioItem>
                          {[
                            ...new Set([
                              ...QUIET_MINUTES,
                              ...(quietMinutes > 0 ? [quietMinutes] : []),
                            ]),
                          ]
                            .toSorted((left, right) => left - right)
                            .map((minutes) => (
                              <MenuRadioItem key={minutes} value={String(minutes)} closeOnClick>
                                {gt`After ${{ minutes: Math.round(minutes * 10) / 10 }} minutes`}
                              </MenuRadioItem>
                            ))}
                        </MenuRadioGroup>
                      </MenuSubPopup>
                    </MenuSub>
                  ) : null}
                  {permitted && ((active && canEnd) || !active) ? <MenuSeparator /> : null}
                  {active && canEnd ? (
                    <MenuItem disabled={busy} onClick={() => void run({ action: "settle" })}>
                      <T>Settle swarm</T>
                    </MenuItem>
                  ) : !active && permitted ? (
                    <MenuItem disabled={busy} onClick={() => void run({ action: "unsettle" })}>
                      <T>Unsettle swarm</T>
                    </MenuItem>
                  ) : null}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        </header>
        {goal?.summary || goal?.checklist?.length ? <Goal goal={goal} /> : null}
        {failure === null ? null : (
          <div role="alert" className="shrink-0 px-3 py-2 text-destructive-foreground">
            {failure}{" "}
            {error === null && history.failure ? (
              <Button size="xs" variant="ghost" onClick={history.failure.refresh}>
                <T>Retry</T>
              </Button>
            ) : null}
          </div>
        )}
        {active && stranded ? (
          <UnfinishedWork
            stranded={stranded}
            details={details}
            threadRef={threadRef}
            busy={busy}
            end={() => void run({ action: "settle", force: true })}
            cancel={() => setStranded(undefined)}
          />
        ) : null}
        <nav aria-label={gt`Swarm views`} className="shrink-0 px-3 py-2 @min-[50rem]/swarm:hidden">
          <ToggleGroup
            value={[tab]}
            onValueChange={(next) => {
              const picked = tabs.find(([value]) => value === next[0]);
              if (!picked) return;
              setTab(picked[0]);
              useSwarmViewStore.getState().setMapOpen(threadRef, picked[0] === "map");
            }}
          >
            {tabs.map(([value, label, count]) => (
              <Toggle key={value} value={value}>
                {label}
                {count === null ? null : (
                  <span className="text-secondary-label tabular-nums">{count}</span>
                )}
              </Toggle>
            ))}
          </ToggleGroup>
        </nav>
        <div className="flex min-h-0 flex-1">
          <aside
            className={cn(
              "min-h-0 overflow-y-auto bg-foreground/4",
              tab === "agents" ? "flex-1" : "hidden",
              !mapOpen
                ? "@min-[50rem]/swarm:block @min-[50rem]/swarm:w-66 @min-[50rem]/swarm:flex-none"
                : "@min-[50rem]/swarm:hidden",
              "@min-[75rem]/swarm:block @min-[75rem]/swarm:w-72 @min-[75rem]/swarm:flex-none",
            )}
          >
            <SwarmAgents
              details={details}
              threadRef={threadRef}
              messages={history.messages}
              highlighted={highlighted}
              onHighlight={setHighlighted}
              stop={permitted ? (name) => void run({ action: "kill", name }) : null}
              stopDisabled={busy}
            />
          </aside>
          {mapOpen ? (
            <aside
              className={cn(
                "min-h-0 overflow-y-auto bg-foreground/4",
                tab === "map" ? "flex flex-1 flex-col" : "hidden",
                "@min-[50rem]/swarm:flex @min-[50rem]/swarm:w-66 @min-[50rem]/swarm:flex-none @min-[50rem]/swarm:flex-col",
                "@min-[75rem]/swarm:order-last @min-[75rem]/swarm:w-88",
              )}
            >
              <div className="hidden h-9 shrink-0 items-center justify-between gap-2 px-3 @min-[50rem]/swarm:flex">
                <h3 className="text-xs font-medium text-secondary-label">
                  <T>Map</T>
                </h3>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Close map`}
                  onClick={() => setMapOpen(false)}
                >
                  <XIcon aria-hidden />
                </Button>
              </div>
              <SwarmMap
                details={details}
                threadRef={threadRef}
                messages={history.messages}
                awake={
                  new Set([
                    ...working,
                    ...peers.filter((peer) => peer.state === "error").map((peer) => peer.name),
                  ])
                }
                highlighted={highlighted}
                onHighlight={setHighlighted}
              />
              {history.earlier ? (
                <div className="flex items-center justify-center gap-2 px-3 pb-3 text-xs text-secondary-label">
                  {gt`Counts the last ${{ count: history.messages.length }} messages`}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={history.loadingEarlier}
                    onClick={history.earlier}
                  >
                    <T>Count more</T>
                  </Button>
                </div>
              ) : null}
            </aside>
          ) : null}
          <section
            aria-label={gt`Messages`}
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col @min-[50rem]/swarm:flex",
              tab === "messages" ? "flex" : "hidden",
            )}
          >
            <SwarmMessages details={details} threadRef={threadRef} history={history} />
            <SwarmComposer
              environmentId={environmentId}
              threadRef={threadRef}
              details={details}
              onSent={refresh}
              onAgentAdded={refresh}
            />
          </section>
        </div>
      </div>
    </SwarmContextMenuProvider>
  );
}
