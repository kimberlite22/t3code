import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message", "pullRequest"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  const source = message.notification?.source;
  if (source === undefined) return "message";
  return source.kind === "monitor" && source.pullRequest !== undefined
    ? "pullRequest"
    : "notification";
}

/** A delegated completion or wake notification, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

// Positions are sort keys. A promoted run keeps its own in case its steer comes back, so nothing may
// number the queue from 1 again while a steer is out. Each run ordinal has room for a million moves
// and then for every steer of a turn, whose items are numbered from `run ordinal * 1_000_000`.
const QUEUE_GAP = 2_000_000;

/** The place behind everything sent so far. */
export const lastQueuePosition = (runOrdinal: number): number => runOrdinal * QUEUE_GAP;

/** The place of a steer that was never queued: behind the runs queued before it, in send order. */
export const steerQueuePosition = (afterRunOrdinal: number, itemOrdinal: number): number =>
  (afterRunOrdinal + 0.5) * QUEUE_GAP + (itemOrdinal % 1_000_000);

const positionOf = (run: OrchestrationV2Run): number => run.queuePosition ?? run.ordinal;

const byQueuePosition = (left: OrchestrationV2Run, right: OrchestrationV2Run): number =>
  positionOf(left) - positionOf(right) || left.ordinal - right.ordinal;

/** Moves a run in front of `next` (`"first"` for the front, `undefined` for the end). Returns changed runs. */
export function moveQueuedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  moving: OrchestrationV2Run,
  next: OrchestrationV2Run | "first" | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const others = runs
    .filter((run) => run.id !== moving.id && (run.status === "queued" || run.queuePosition != null))
    .toSorted(byQueuePosition);
  const index =
    next === "first"
      ? 0
      : next === undefined
        ? others.length
        : others.findIndex((run) => run.id === next.id);
  // Right before `next`, so a steer that is out between `next` and the run ahead of it stays ahead.
  const target = next === "first" || next === undefined ? 0 : positionOf(next) - 1;
  let previous = 0;
  return others.toSpliced(index, 0, moving).flatMap((run) => {
    previous = Math.max(run === moving ? target : positionOf(run), previous + 1);
    return run.queuePosition === previous ? [] : [{ ...run, queuePosition: previous }];
  });
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const latest = latestExecutedRun(projection.runs);
  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  if (latest !== null) queuedIds.add(latest.userMessageId);
  const messageById = new Map<
    MessageId,
    Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">
  >();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) messageById.set(message.id, message);
  }
  // Wingman's fresh agent replaces the one it stopped, so nothing may wake that one first.
  const replacement = queued.find(
    (run) => messageById.get(run.userMessageId)?.notification?.source.kind === "wingman",
  );
  if (replacement !== undefined) {
    const runs = projection.runs.filter((run) => run !== replacement);
    return [replacement, ...queuedRunsInDeliveryOrder({ ...projection, runs })];
  }
  queued.sort(byQueuePosition);
  const laneOf = (run: OrchestrationV2Run) => {
    const message = messageById.get(run.userMessageId);
    return message === undefined ? "message" : queueLane(message);
  };
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.filter((lane) => lane !== "pullRequest").map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) {
      // Pull request news can pile up behind a busy turn, so it waits for all other queued work.
      const pullRequestNews = queued.filter((run) => laneOf(run) === "pullRequest");
      // Run the latest task's background wake before switching to a different queued task so it
      // cannot settle the earlier task after the later task's report. Stop after one wake so a
      // wake burst cannot starve queued tasks.
      const latestMessage = latest === null ? undefined : messageById.get(latest.userMessageId);
      if (
        latest === null ||
        latestMessage === undefined ||
        latestMessage.notification?.source.kind === "background_task" ||
        latest.status !== "completed"
      ) {
        return [...ordered, ...pullRequestNews];
      }
      const firstOtherTaskIndex = ordered.findIndex(
        (run) => laneOf(run) === "message" && run.delegatedTaskId !== latest.delegatedTaskId,
      );
      if (firstOtherTaskIndex === -1) return [...ordered, ...pullRequestNews];
      const wakeIndex = ordered.findIndex(
        (run, index) =>
          index > firstOtherTaskIndex &&
          run.queueHeld !== true &&
          run.delegatedTaskId === latest.delegatedTaskId &&
          messageById.get(run.userMessageId)?.notification?.source.kind === "background_task",
      );
      if (wakeIndex === -1) return [...ordered, ...pullRequestNews];
      const [wake] = ordered.splice(wakeIndex, 1);
      if (wake !== undefined) ordered.splice(firstOtherTaskIndex, 0, wake);
      return [...ordered, ...pullRequestNews];
    }
    ordered.push(next.run);
    next.lane.index += 1;
  }
}
