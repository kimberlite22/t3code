import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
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
  queued.sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  );
  const laneOf = (run: OrchestrationV2Run) => {
    const message = messageById.get(run.userMessageId);
    return message === undefined ? "message" : queueLane(message);
  };
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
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
        return ordered;
      }
      const firstOtherTaskIndex = ordered.findIndex(
        (run) => laneOf(run) === "message" && run.delegatedTaskId !== latest.delegatedTaskId,
      );
      if (firstOtherTaskIndex === -1) return ordered;
      const wakeIndex = ordered.findIndex(
        (run, index) =>
          index > firstOtherTaskIndex &&
          run.queueHeld !== true &&
          run.delegatedTaskId === latest.delegatedTaskId &&
          messageById.get(run.userMessageId)?.notification?.source.kind === "background_task",
      );
      if (wakeIndex === -1) return ordered;
      const [wake] = ordered.splice(wakeIndex, 1);
      if (wake !== undefined) ordered.splice(firstOtherTaskIndex, 0, wake);
      return ordered;
    }
    ordered.push(next.run);
    next.lane.index += 1;
  }
}
