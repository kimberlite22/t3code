import type { SwarmMessage, SwarmPeer, SwarmTokens } from "@t3tools/contracts";

export function mentions(text: string, explicit: readonly string[] = []) {
  const names = Array.from(
    text.matchAll(/(?<![a-z0-9_@-])@([a-z0-9_-]{1,24})(?![a-z0-9_-])/gi),
    (m) => m[1]!,
  );
  return [...new Set([...names, ...explicit].map((n) => n.trim().replace(/^@/, "").toLowerCase()))];
}

export function alerts(peer: SwarmPeer) {
  return [
    "coordinator",
    ...(["coordinator", "user", peer.name].includes(peer.spawnedBy) ? [] : [peer.spawnedBy]),
  ];
}

export function totals(peers: readonly SwarmPeer[]): SwarmTokens {
  const input = peers.reduce((sum, p) => sum + p.tokens.input, 0);
  const output = peers.reduce((sum, p) => sum + p.tokens.output, 0);
  const status = peers.every((p) => p.tokens.status === "complete")
    ? "complete"
    : peers.every((p) => p.tokens.status === "unavailable")
      ? "unavailable"
      : "partial";
  return { input, output, total: input + output, status };
}

// Advance only over complete rows. The full first row remains readable if even it is too large.
export function wakeText(
  swarmId: string,
  name: string,
  rows: readonly SwarmMessage[],
  more: boolean,
) {
  let text = `Swarm ${swarmId} for @${name}\n`;
  let through = rows[0]!.seq - 1;
  for (const row of rows) {
    const line = `#${row.seq} ${row.author} (${row.kind}) ${row.text}${row.attachments?.length ? " " + JSON.stringify(row.attachments) : ""}\n`;
    if (text.length + line.length > 11500) {
      if (through === row.seq - 1 && row === rows[0])
        text += line.slice(0, 11500 - text.length).toWellFormed();
      more = true;
      break;
    }
    through = row.seq;
    text += line;
  }
  if (more)
    text += `\nWake excerpt limited to 11500 characters. Full remaining messages in swarm_read afterSeq=${through}.`;
  return { text, through };
}
