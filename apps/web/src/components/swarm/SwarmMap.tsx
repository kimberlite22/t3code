import {
  SWARM_COORDINATOR,
  SWARM_USER,
  swarmLinks,
  swarmLook,
  swarmMapLayout,
  swarmMember,
} from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmDetails, SwarmMessage } from "@t3tools/contracts/swarm";
import { T, useGT } from "gt-react";
import { UserIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SwarmAgentTrigger } from "./SwarmAgentTrigger";
import { SwarmAvatar } from "./SwarmAvatar";
import { useSwarmContextMenu } from "./useSwarmContextMenu";

const BASE_WIDTH = 420;
const BASE_HEIGHT = 350;

type Point = { readonly x: number; readonly y: number };

function mapDimensions(memberCount: number): {
  readonly width: number;
  readonly height: number;
  readonly clearance: Point;
  readonly avatarSize: "small" | "medium" | "large";
} {
  if (memberCount <= 7) {
    return {
      width: BASE_WIDTH,
      height: BASE_HEIGHT,
      clearance: { x: 34, y: 43 },
      avatarSize: "large",
    };
  }
  const outerCount = Math.max(1, memberCount - 1);
  const avatarSize = memberCount <= 12 ? "medium" : "small";
  const minSpacing = avatarSize === "medium" ? 78 : 66;
  const radius = Math.max(BASE_HEIGHT * 0.36, (outerCount * minSpacing) / (2 * Math.PI));
  const height = Math.max(BASE_HEIGHT, Math.ceil(radius / 0.36));
  const width = Math.max(BASE_WIDTH, Math.ceil(height * 1.15));
  return {
    width,
    height,
    clearance: avatarSize === "medium" ? { x: 28, y: 36 } : { x: 22, y: 28 },
    avatarSize,
  };
}

function stopShort(end: Point, towards: Point, clearance: Point): Point {
  const [dx, dy] = [towards.x - end.x, towards.y - end.y];
  const scale = Math.hypot(dx / clearance.x, dy / clearance.y) || 1;
  return { x: end.x + dx / scale, y: end.y + dy / scale };
}

/** Two lines that would run through the coordinator bend around it instead. */
function linkPath(
  first: Point,
  second: Point,
  width: number,
  height: number,
  clearance: Point,
): {
  readonly d: string;
  readonly middle: Point;
  /** Dashes, as fractions of the line, that leave room for a number halfway along it. */
  readonly dashes: string;
} {
  const centre = { x: width / 2, y: height / 2 };
  const from = { x: first.x * width, y: first.y * height };
  const to = { x: second.x * width, y: second.y * height };
  const halfway = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const distance = (point: Point) => Math.hypot(point.x - centre.x, point.y - centre.y);
  const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  const bend = distance(from) < 1 || distance(to) < 1 || distance(halfway) > 60 ? 0 : 95;
  const control = {
    x: halfway.x + ((from.y - to.y) / length) * bend,
    y: halfway.y + ((to.x - from.x) / length) * bend,
  };
  const start = stopShort(from, control, clearance);
  const end = stopShort(to, control, clearance);
  const chord = Math.hypot(end.x - start.x, end.y - start.y);
  const gap = Math.min(0.6, 26 / (chord + (bend * bend) / (chord || 1)));
  return {
    d: `M${start.x} ${start.y}Q${control.x} ${control.y} ${end.x} ${end.y}`,
    middle: {
      x: (start.x + 2 * control.x + end.x) / 4,
      y: (start.y + 2 * control.y + end.y) / 4,
    },
    dashes: `${(1 - gap) / 2} ${gap}`,
  };
}

const percent = (value: number) => `${value * 100}%`;

/** Who messages whom: a line for each two members who talked, thicker the more they did. */
export function SwarmMap({
  details,
  messages,
  awake,
  highlighted,
  onHighlight,
  threadRef,
}: {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  messages: ReadonlyArray<SwarmMessage>;
  /** Members whose bugs are not asleep, as in the list of agents. */
  awake: ReadonlySet<string>;
  highlighted: string | null;
  onHighlight: (name: string | null) => void;
}) {
  const gt = useGT();
  const menu = useSwarmContextMenu();
  const spoke = messages.some((message) => message.author === SWARM_USER);
  const members = [
    SWARM_COORDINATOR,
    ...details.peers.map((peer) => peer.name),
    ...(spoke ? [SWARM_USER] : []),
  ];
  const { width, height, clearance, avatarSize } = mapDimensions(members.length);
  const places = swarmMapLayout(members);
  const links = swarmLinks(messages, members);
  const most = Math.max(1, ...links.map((link) => link.total));
  const label = (name: string) => (name === SWARM_USER ? gt`You` : name);
  const drawn = links.map((link) => {
    const [first, second] = link.pair;
    return {
      ...link,
      ...linkPath(places.get(first)!, places.get(second)!, width, height, clearance),
      highlighted: first === highlighted || second === highlighted,
      description: gt`${{ first: label(first) }} and ${{ second: label(second) }}: ${{ count: link.total }} messages`,
    };
  });
  const expanded = members.length > 7;
  return (
    <figure className="mx-auto w-full max-w-2xl">
      <figcaption className="px-3 pt-1 pb-2 text-xs text-secondary-label">
        {drawn.length === 0 ? (
          <T>No one has messaged anyone yet</T>
        ) : (
          <T>Who writes to whom. Thicker lines mean more messages.</T>
        )}
      </figcaption>
      <div className="overflow-x-auto">
        <div
          className="relative mx-auto w-full"
          style={{
            aspectRatio: `${width} / ${height}`,
            ...(expanded ? { minWidth: width } : {}),
          }}
        >
          <svg
            role="img"
            aria-label={
              drawn.length === 0
                ? gt`No messages yet`
                : drawn.map((link) => link.description).join(". ")
            }
            viewBox={`0 0 ${width} ${height}`}
            className="absolute inset-0 size-full"
          >
            {drawn.map((link) => (
              <path
                key={link.pair.join(" ")}
                d={link.d}
                fill="none"
                pathLength={1}
                strokeDasharray={link.highlighted ? link.dashes : undefined}
                strokeWidth={1.5 + (link.total / most) * 5}
                className={cn(
                  "transition-opacity",
                  link.highlighted ? "stroke-info" : "stroke-foreground/25",
                  highlighted !== null && !link.highlighted && "opacity-25",
                )}
              />
            ))}
          </svg>
          {drawn.map((link) =>
            link.highlighted ? (
              <span
                key={link.pair.join(" ")}
                aria-hidden
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded bg-background/85 px-1 text-xs font-medium tabular-nums"
                style={{
                  left: percent(link.middle.x / width),
                  top: percent(link.middle.y / height),
                }}
              >
                {link.total}
              </span>
            ) : null,
          )}
          {members.map((name) => {
            const place = places.get(name)!;
            const member = swarmMember(details, threadRef.environmentId, name);
            const body = (
              <>
                {name === SWARM_USER ? (
                  <UserIcon
                    aria-hidden
                    className={cn(
                      "text-icon-muted",
                      avatarSize === "large"
                        ? "size-10"
                        : avatarSize === "medium"
                          ? "size-8"
                          : "size-6",
                    )}
                  />
                ) : (
                  <SwarmAvatar
                    look={swarmLook(details.peers, name)}
                    size={avatarSize}
                    asleep={!awake.has(name)}
                  />
                )}
                <span className="max-w-24 truncate text-xs font-medium whitespace-nowrap">
                  {label(name)}
                </span>
              </>
            );
            const className =
              "absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center";
            const style = { left: percent(place.x), top: percent(place.y) };
            return member ? (
              <SwarmAgentTrigger
                key={name}
                panelRef={threadRef}
                peer={member}
                className={cn(className, "rounded-md")}
                style={style}
                onPointerEnter={() => onHighlight(name)}
                onPointerLeave={() => onHighlight(null)}
                onFocus={() => onHighlight(name)}
                onBlur={() => onHighlight(null)}
                onContextMenu={menu ? (event) => menu.openMemberMenu(member, event) : undefined}
              >
                {body}
              </SwarmAgentTrigger>
            ) : (
              <div
                key={name}
                tabIndex={0}
                className={cn(
                  className,
                  "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                )}
                style={style}
                onPointerEnter={() => onHighlight(name)}
                onPointerLeave={() => onHighlight(null)}
                onFocus={() => onHighlight(name)}
                onBlur={() => onHighlight(null)}
              >
                {body}
              </div>
            );
          })}
        </div>
      </div>
    </figure>
  );
}
