import {
  isValidSwarmAgentName,
  normalizeSwarmAgentName,
  SWARM_COORDINATOR,
  SWARM_EVERYONE,
  swarmAgentState,
  swarmLook,
} from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmDetails, SwarmPeer } from "@t3tools/contracts/swarm";
import { useGT } from "gt-react";
import { PlusIcon, UsersIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";

import { useQuietThreadShell } from "~/state/entities";
import { ComposerBanner } from "../chat/ComposerBanner";
import { composerSuggestionOptionId } from "../chat/ComposerCommandMenu";
import { Command, CommandGroup, CommandItem, CommandList } from "../ui/command";
import { SwarmAgentStateLabel, isResting } from "./SwarmAgentState";
import { SwarmAvatar } from "./SwarmAvatar";
import { useSwarmModel } from "./useSwarmModel";

export type SwarmMentionItem =
  | { readonly id: string; readonly type: "coordinator" }
  | { readonly id: string; readonly type: "peer"; readonly peer: SwarmPeer }
  | { readonly id: string; readonly type: "everyone" }
  | { readonly id: string; readonly type: "add"; readonly name: string };

export const swarmMentionItemName = (item: SwarmMentionItem): string =>
  item.type === "peer"
    ? item.peer.name
    : item.type === "coordinator"
      ? SWARM_COORDINATOR
      : item.type === "everyone"
        ? SWARM_EVERYONE
        : item.name;

/** Who `@query` can mean: live members, everyone, and a new agent under a name no one has used. */
export function swarmMentionItems(input: {
  readonly query: string;
  readonly peers: ReadonlyArray<SwarmPeer>;
  readonly canAdd: boolean;
}): ReadonlyArray<SwarmMentionItem> {
  const { query, peers, canAdd } = input;
  const members: ReadonlyArray<SwarmMentionItem> = [
    { id: SWARM_COORDINATOR, type: "coordinator" },
    ...peers
      .filter((peer) => peer.state !== "killed")
      .map((peer) => ({ id: `peer:${peer.name}`, type: "peer" as const, peer })),
    { id: SWARM_EVERYONE, type: "everyone" },
  ];
  const rank = (item: SwarmMentionItem) => (swarmMentionItemName(item).startsWith(query) ? 0 : 1);
  const matches = members
    .filter((item) => swarmMentionItemName(item).includes(query))
    .toSorted((left, right) => rank(left) - rank(right));
  const name = normalizeSwarmAgentName(query);
  if (!canAdd || !isValidSwarmAgentName(name) || peers.some((peer) => peer.name === name)) {
    return matches;
  }
  return [...matches, { id: `add:${name}`, type: "add", name }];
}

interface RowProps {
  readonly optionId: string;
  readonly item: SwarmMentionItem;
  readonly active: boolean;
  readonly onHighlight: (id: string) => void;
  readonly onSelect: (item: SwarmMentionItem) => void;
}

function Row({
  optionId,
  item,
  active,
  onHighlight,
  onSelect,
  icon,
  label,
  detail,
  state,
}: RowProps & { icon: ReactNode; label: string; detail: string | null; state?: ReactNode }) {
  return (
    <CommandItem
      render={<div id={optionId} />}
      aria-selected={active}
      value={item.id}
      data-composer-item-id={item.id}
      active={active}
      onMouseMove={() => {
        if (!active) onHighlight(item.id);
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onSelect(item)}
    >
      <span className="flex size-6 shrink-0 items-center justify-center">{icon}</span>
      <span className="flex min-w-0 flex-1 items-center gap-2 text-xs">
        <span className="min-w-0 max-w-[60%] shrink-0 truncate font-medium">{label}</span>
        <span className="min-w-0 flex-1 truncate text-left text-secondary-label">{detail}</span>
        {state}
      </span>
    </CommandItem>
  );
}

function CoordinatorRow({ threadRef, ...props }: RowProps & { threadRef: ScopedThreadRef }) {
  const working = useQuietThreadShell(threadRef)?.source.activityRunStatus != null;
  const model = useSwarmModel(threadRef, undefined);
  return (
    <Row
      {...props}
      icon={<SwarmAvatar look={swarmLook([], SWARM_COORDINATOR)} size="small" asleep={!working} />}
      label={`@${SWARM_COORDINATOR}`}
      detail={model?.model ?? null}
      state={<SwarmAgentStateLabel state={working ? "working" : "waiting"} />}
    />
  );
}

function PeerRow({
  peer,
  details,
  ...props
}: RowProps & { peer: SwarmPeer; details: SwarmDetails }) {
  const shell = useQuietThreadShell(peer);
  const model = useSwarmModel(peer, peer);
  const state = swarmAgentState(peer, details.swarm, shell?.source ?? null);
  return (
    <Row
      {...props}
      icon={
        <SwarmAvatar
          look={swarmLook(details.peers, peer.name)}
          size="small"
          asleep={isResting(state)}
        />
      }
      label={`@${peer.name}`}
      detail={model?.model ?? null}
      state={<SwarmAgentStateLabel state={state} />}
    />
  );
}

/** The `@` popup, drawn like the chat composer's command menu. */
export function SwarmMentionMenu({
  listId,
  items,
  activeId,
  details,
  threadRef,
  newAgentModel,
  onHighlight,
  onSelect,
}: {
  listId: string;
  items: ReadonlyArray<SwarmMentionItem>;
  activeId: string | null;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  /** The model a new agent would start with. */
  newAgentModel: string | null;
  onHighlight: (id: string) => void;
  onSelect: (item: SwarmMentionItem) => void;
}) {
  const gt = useGT();
  const listRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the highlighted menu item's DOM node into view
  useLayoutEffect(() => {
    if (activeId === null) return;
    listRef.current
      ?.querySelector(`[data-composer-item-id="${CSS.escape(activeId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  return (
    <Command autoHighlight={false} mode="none">
      <ComposerBanner.Surface
        ref={listRef}
        className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap) **:data-[slot=scroll-area-scrollbar]:data-[orientation=vertical]:my-4"
        // A press beside the rows or on the scrollbar must not take focus from the editor.
        onMouseDown={(event) => event.preventDefault()}
      >
        <CommandList
          id={listId}
          aria-label={gt`Agents`}
          className="min-h-0 scroll-pb-6"
          scrollAreaClassName="max-h-72"
        >
          <CommandGroup>
            {items.map((item) => {
              const row: RowProps = {
                optionId: composerSuggestionOptionId(listId, item.id),
                item,
                active: item.id === activeId,
                onHighlight,
                onSelect,
              };
              if (item.type === "coordinator") {
                return <CoordinatorRow key={item.id} {...row} threadRef={threadRef} />;
              }
              if (item.type === "peer") {
                return <PeerRow key={item.id} {...row} peer={item.peer} details={details} />;
              }
              if (item.type === "everyone") {
                return (
                  <Row
                    key={item.id}
                    {...row}
                    icon={<UsersIcon aria-hidden className="size-4 text-secondary-label" />}
                    label={`@${SWARM_EVERYONE}`}
                    detail={gt`All agents and the coordinator`}
                  />
                );
              }
              return (
                <Row
                  key={item.id}
                  {...row}
                  icon={<PlusIcon aria-hidden className="size-4 text-secondary-label" />}
                  label={gt`Add @${{ name: item.name }} to swarm`}
                  detail={newAgentModel}
                />
              );
            })}
          </CommandGroup>
        </CommandList>
      </ComposerBanner.Surface>
    </Command>
  );
}
