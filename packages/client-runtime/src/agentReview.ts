import {
  type AgentReviewApproval,
  type AgentReviewer,
  type AgentReviewFollowUp,
  type AgentReviewLaterRounds,
  type AgentReviewSettings,
  type AgentReviewStartResult,
  type AgentReviewThread,
  type AgentReviewThreadMode,
  type AgentReviewTrigger,
  DEFAULT_AGENT_REVIEW_CHECKS,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";

export const AGENT_REVIEW_TRIGGERS: Record<AgentReviewTrigger, string> = {
  changes: msg("Turns that change files"),
  "every-turn": msg("Every turn"),
};

export const AGENT_REVIEW_FOLLOW_UPS: Record<AgentReviewFollowUp, string> = {
  fix: msg("Agent fixes them"),
  report: msg("Only tell me"),
};

export const AGENT_REVIEW_APPROVALS: Record<AgentReviewApproval, string> = {
  all: msg("All reviewers"),
  majority: msg("Most reviewers"),
  any: msg("Any reviewer"),
};

export const AGENT_REVIEW_LATER_ROUNDS: Record<AgentReviewLaterRounds, string> = {
  fresh: msg("New reviewer each round"),
  continue: msg("Same reviewer continues"),
};

export type AgentReviewThreadChoice = AgentReviewThreadMode | "settings";

/** A thread's own switch for automatic reviews. */
const AGENT_REVIEW_THREAD_CHOICES: Record<AgentReviewThreadChoice, string | Msg> = {
  settings: msg("Follow settings"),
  on: msg({ context: "review this thread's work automatically" })`Always`,
  off: msg({ context: "never review this thread automatically" })`Never`,
};

const ROUND_LIMITS = [1, 2, 3, 4, 5, 10, 20];

/** The round limits to offer, with the stored one among them. Null is no limit. */
export function agentReviewRoundLimits(current: number | null): ReadonlyArray<number | null> {
  const limits =
    current === null || ROUND_LIMITS.includes(current) ? ROUND_LIMITS : [...ROUND_LIMITS, current];
  return [...[...limits].sort((left, right) => left - right), null];
}

export const agentReviewRoundLimitLabel = (limit: number | null, resolve: M = mSource): string =>
  limit === null ? resolve(msg({ context: "review rounds" })`No limit`) : String(limit);

export type AgentReviewThreadAction = "now" | AgentReviewThreadChoice | "customize";

const THREAD_ACTIONS = ["now", "settings", "on", "off", "customize"] as const;

/** The review items of a thread's menu. A chosen id goes to {@link agentReviewActionOf}. */
export const agentReviewThreadMenu = (current: AgentReviewThreadChoice, resolve: M = mSource) => ({
  id: "review" as const,
  title: resolve(msg({ context: "submenu, reviews of a thread's work" })`Reviews`),
  items: THREAD_ACTIONS.map((action) => ({
    id: `review:${action}` as const,
    title:
      action === "now"
        ? resolve(msg("Review now"))
        : action === "customize"
          ? resolve(msg("Customize…"))
          : resolve(AGENT_REVIEW_THREAD_CHOICES[action]),
    on: action === current,
  })),
});

export const agentReviewActionOf = (id: string): AgentReviewThreadAction | null =>
  THREAD_ACTIONS.find((action) => id === `review:${action}`) ?? null;

/**
 * A reviewer to add: the first candidate not in the list yet, preferring another provider, then
 * another model, than new threads use. Null when no candidate can run.
 */
export function nextAgentReviewer(
  reviewers: ReadonlyArray<AgentReviewer>,
  candidates: ReadonlyArray<ModelSelection>,
  agentModel: ModelSelection | null,
): AgentReviewer | null {
  const listed = new Set(
    reviewers.map(({ modelSelection: { instanceId, model } }) => `${instanceId}\0${model}`),
  );
  const unlisted = candidates.filter(
    ({ instanceId, model }) => !listed.has(`${instanceId}\0${model}`),
  );
  // Without a default, new threads run the first model.
  const agent = agentModel ?? candidates[0];
  const modelSelection =
    unlisted.find(({ instanceId }) => instanceId !== agent?.instanceId) ??
    unlisted.find(({ model }) => model !== agent?.model) ??
    unlisted[0] ??
    candidates[0];
  if (modelSelection === undefined) return null;
  const used = new Set(reviewers.map(({ id }) => id));
  let number = reviewers.length + 1;
  while (used.has(`reviewer-${number}`)) number += 1;
  return { id: `reviewer-${number}`, modelSelection, focus: "" };
}

/** Whether any of these machines or projects reviews differently from the first. */
export const agentReviewSettingsDiffer = (reviews: ReadonlyArray<AgentReviewSettings>): boolean =>
  reviews.some((review) => !Equal.equals(review, reviews[0]));

/** Joins two pending settings writes. Review settings are sent field by field, so both keep theirs. */
export const mergeSettingsPatches = (
  earlier: ServerSettingsPatch,
  later: ServerSettingsPatch,
): ServerSettingsPatch => ({
  ...earlier,
  ...later,
  ...(earlier.agentReview && later.agentReview
    ? { agentReview: { ...earlier.agentReview, ...later.agentReview } }
    : {}),
});

/** Matches the threads the server reviews: a subagent's work is reviewed with its parent's. */
const canReviewThread = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "workflowRun">,
): boolean =>
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.lineage.sideChat !== true &&
  thread.workflowRun === undefined;

/** The thread's review choice, or undefined when its work is not reviewed on its own. */
export const agentReviewThreadChoice = (
  thread: Pick<EnvironmentThreadShell, "source" | "agentReview">,
): AgentReviewThreadChoice | undefined =>
  canReviewThread(thread.source) ? (thread.agentReview?.mode ?? "settings") : undefined;

export const agentReviewStartedMessage = (
  { startsWhenIdle }: Pick<AgentReviewStartResult, "startsWhenIdle">,
  resolve: M = mSource,
): string =>
  startsWhenIdle
    ? resolve(msg("The review starts when this thread finishes"))
    : resolve(msg("Review started"));

/** What to tell someone after a change to a thread's review setup. */
export const autoReviewMessage = (
  result: Pick<AgentReviewStartResult, "startsWhenIdle" | "picked"> | "off",
  resolve: M = mSource,
): string => {
  if (result === "off") return resolve(msg("Reviews are off for this thread"));
  if (result.picked !== undefined) {
    return result.startsWhenIdle
      ? resolve(
          msg`Reviews by ${{ model: result.picked.name }} are on. The next one starts when the agent finishes.`,
        )
      : resolve(msg`Reviews by ${{ model: result.picked.name }} are on, and one has started.`);
  }
  return result.startsWhenIdle
    ? resolve(msg("Reviews are on. The next one starts when the agent finishes."))
    : resolve(msg("Reviews are on, and one has started."));
};

/** The checks as someone edits them: their own, or the built-in ones. */
export const agentReviewChecksText = ({ checks }: Pick<AgentReviewSettings, "checks">): string =>
  checks || DEFAULT_AGENT_REVIEW_CHECKS;

/** What edited checks save as. Emptied or unchanged ones follow the built-in text again. */
export const agentReviewChecksPatch = (text: string): Pick<AgentReviewSettings, "checks"> => ({
  checks: text.trim() === DEFAULT_AGENT_REVIEW_CHECKS ? "" : text.trim(),
});

/** The setup `/autoreview` leaves a thread with. What the command doesn't say stays as it was. */
export const autoReviewSetup = (
  command: AgentReviewThread,
  current: AgentReviewThread | undefined,
): AgentReviewThread =>
  command.mode === "on" && current?.mode === "on" ? { ...current, ...command } : command;

/** A setup typed in one line, which cannot name the thread's own reviewer, with that kept. */
export const withReviewerOf = (
  { agentReview }: { readonly agentReview?: AgentReviewThread | undefined },
  review: AgentReviewThread,
): AgentReviewThread =>
  review.mode === "on" && agentReview?.reviewer !== undefined
    ? { ...review, reviewer: agentReview.reviewer }
    : review;

/** The start request that keeps reviews on with a setup. */
export const keepReviewsOn = ({ mode: _mode, ...keepOn }: AgentReviewThread) => ({ keepOn });

/** A thread's setup the way someone types it after `/autoreview`. */
export const autoReviewArguments = (review: AgentReviewThread | undefined): string =>
  [
    ...(review?.maxRounds === undefined ? [] : [String(review.maxRounds ?? 0)]),
    ...(review?.checks === undefined ? [] : [review.checks]),
  ].join(" ");

export const AUTO_REVIEW_COMMAND_DESCRIPTION = msg("Turn on reviews for this thread");
export const AUTO_REVIEW_UNAVAILABLE = msg(
  "Send it on its own, without attachments, in a thread that has started.",
);
