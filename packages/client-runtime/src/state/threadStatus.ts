import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import {
  resolveThreadConnectionStatus,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "./models.ts";
import { hasUnseenPermissionDenial, hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "attention"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly attention?: EnvironmentThreadShell["attention"] | undefined;
  readonly lastVisitedAt?: string | null | undefined;
  readonly latestRun?: EnvironmentThreadShell["latestRun"] | undefined;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest" | "latestRunQuiet">
    | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "latestRunQuiet" | "lastResultAt">
    | undefined;
};

export type ThreadUnseenAttentionInput = {
  readonly attention?: EnvironmentThreadShell["attention"] | undefined;
  readonly lastVisitedAt?: string | null | undefined;
  readonly latestRun?: EnvironmentThreadShell["latestRun"] | undefined;
  readonly runtime?: EnvironmentThreadShell["runtime"] | undefined;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestRunQuiet"> | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput &
  ThreadUnseenCompletionInput &
  Parameters<typeof hasUnseenPermissionDenial>[0];

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  // A scheduled check that said nothing has no result to mark Done, but the one before it may.
  const completedAtMs =
    thread.source?.latestRunQuiet === true
      ? (thread.source.lastResultAt?.epochMilliseconds ?? NaN)
      : Date.parse(thread.latestRun?.completedAt ?? "");
  if (Number.isNaN(completedAtMs)) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Whether an agent attention alert is still unseen and has not been superseded by a newer Done or Failed state. */
export function hasUnseenAttention(thread: ThreadUnseenAttentionInput): boolean {
  const attentionAt = thread.attention?.at;
  if (!attentionAt) return false;
  const attentionAtMs = Date.parse(attentionAt);
  if (Number.isNaN(attentionAtMs)) return false;
  if (thread.lastVisitedAt) {
    const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
    if (!Number.isNaN(lastVisitedAtMs) && lastVisitedAtMs >= attentionAtMs) {
      return false;
    }
  }
  const latestRun = thread.latestRun ?? null;
  const completedAtMs = latestRun?.completedAt ? Date.parse(latestRun.completedAt) : Number.NaN;
  if (
    !Number.isNaN(completedAtMs) &&
    completedAtMs >= attentionAtMs &&
    !threadRuntimeIsActive(thread.runtime ?? null) &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    // A newer completion ("Done") overrides Attention so opening shows the final overview reply.
    if (
      latestRun?.status === "completed" &&
      hasUnseenCompletion({
        latestRun,
        lastVisitedAt: thread.lastVisitedAt,
        source: thread.source,
      })
    ) {
      return false;
    }
    if (
      latestRun?.status === "failed" &&
      hasUnseenRunFailure({
        latestRun,
        lastVisitedAt: thread.lastVisitedAt,
      })
    ) {
      return false;
    }
  }
  return true;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (hasUnseenAttention(thread)) return "attention";
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // To everything but the row, a run that ended on blocked tool calls is a finished one.
  if (status === "ready" && hasUnseenPermissionDenial(thread)) return "action";
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "attention" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
