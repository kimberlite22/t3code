import {
  type AgentReviewApproval,
  type AgentReviewer,
  type AgentReviewFollowUp,
  type AgentReviewLaterRounds,
  type AgentReviewSettings,
  type AgentReviewTrigger,
  DEFAULT_AGENT_REVIEW_CHECKS,
} from "@t3tools/contracts/agentReview";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import { mSource, msg, type M } from "gt-i18n";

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

const ROUND_LIMITS = [1, 2, 3, 4, 5, 10, 20];

/** The round limits to offer, with the stored one among them. Null is no limit. */
export function agentReviewRoundLimits(current: number | null): ReadonlyArray<number | null> {
  const limits =
    current === null || ROUND_LIMITS.includes(current) ? ROUND_LIMITS : [...ROUND_LIMITS, current];
  return [...[...limits].sort((left, right) => left - right), null];
}

export const agentReviewRoundLimitLabel = (limit: number | null, resolve: M = mSource): string =>
  limit === null ? resolve(msg({ context: "review rounds" })`No limit`) : String(limit);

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

/** Whether any of these machines or projects has other values than the first. */
export const settingsDiffer = (values: ReadonlyArray<unknown>): boolean =>
  values.some((value) => !Equal.equals(value, values[0]));

/** Joins two pending settings writes. These objects are sent field by field, so both keep theirs. */
export const mergeSettingsPatches = (
  earlier: ServerSettingsPatch,
  later: ServerSettingsPatch,
): ServerSettingsPatch => ({
  ...earlier,
  ...later,
  ...(earlier.agentReview && later.agentReview
    ? { agentReview: { ...earlier.agentReview, ...later.agentReview } }
    : {}),
  ...(earlier.wingman && later.wingman
    ? { wingman: { ...earlier.wingman, ...later.wingman } }
    : {}),
});

/** The checks as someone edits them: their own, or the built-in ones. */
export const agentReviewChecksText = ({ checks }: Pick<AgentReviewSettings, "checks">): string =>
  checks || DEFAULT_AGENT_REVIEW_CHECKS;

/** What edited checks save as. Emptied or unchanged ones follow the built-in text again. */
export const agentReviewChecksPatch = (text: string): Pick<AgentReviewSettings, "checks"> => ({
  checks: text.trim() === DEFAULT_AGENT_REVIEW_CHECKS ? "" : text.trim(),
});
