import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/** `changes`: only turns that changed files count. `every-turn`: every finished turn does. */
export const AgentReviewTrigger = Schema.Literals(["changes", "every-turn"]);
export type AgentReviewTrigger = typeof AgentReviewTrigger.Type;

/** How many reviewers must approve before a round passes. */
export const AgentReviewApproval = Schema.Literals(["all", "majority", "any"]);
export type AgentReviewApproval = typeof AgentReviewApproval.Type;

/** `fix`: requested changes go back to the agent. `report`: they wait in the thread for the user. */
export const AgentReviewFollowUp = Schema.Literals(["fix", "report"]);
export type AgentReviewFollowUp = typeof AgentReviewFollowUp.Type;

/** `fresh`: each round starts a new reviewer. `continue`: the round goes to the same one. */
export const AgentReviewLaterRounds = Schema.Literals(["fresh", "continue"]);
export type AgentReviewLaterRounds = typeof AgentReviewLaterRounds.Type;

export const AgentReviewer = Schema.Struct({
  id: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  /** What this reviewer looks for, on top of the shared checks. */
  focus: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type AgentReviewer = typeof AgentReviewer.Type;

/** What every reviewer checks and how it decides, until the user writes their own. */
export const DEFAULT_AGENT_REVIEW_CHECKS = [
  "- Request changes when something must be fixed before this ships: it is broken or unsafe, part of what was asked is missing, or it goes against something the user explicitly asked for. A different approach that still does what was asked is fine.",
  "- Approve when it does what was asked and causes no real problem for users. Also approve when all that is missing has to come from the user, and say what.",
  "",
  "Back the verdict with concrete evidence you checked yourself, and list it. When you approve, the summary says what you checked. If something isn't needed but would make the work clearly better, list it under improvements. That never holds back approval.",
  "",
  "The agent is as capable as you and finds obvious fixes itself, so describe the problem and leave out how to fix it. Add a proposed solution only when you know something the agent would have a hard time finding.",
].join("\n");

export const AgentReviewSettings = Schema.Struct({
  automatic: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  reviewers: ForwardCompatibleArray(AgentReviewer).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  trigger: AgentReviewTrigger.pipe(Schema.withDecodingDefault(Effect.succeed("changes" as const))),
  /** Starts an automatic review once this many counted turns are unreviewed. */
  everyTurns: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(1))),
  /** Null keeps reviewing until the reviewers approve. */
  maxRounds: Schema.NullOr(PositiveInt).pipe(Schema.withDecodingDefault(Effect.succeed(3))),
  laterRounds: AgentReviewLaterRounds.pipe(
    Schema.withDecodingDefault(Effect.succeed("fresh" as const)),
  ),
  approval: AgentReviewApproval.pipe(Schema.withDecodingDefault(Effect.succeed("all" as const))),
  followUp: AgentReviewFollowUp.pipe(Schema.withDecodingDefault(Effect.succeed("fix" as const))),
  /** Leaves out a reviewer on the agent's own model, unless no other reviewer remains. */
  skipOwnModel: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Replaces {@link DEFAULT_AGENT_REVIEW_CHECKS}. Empty uses it, so a saved copy cannot go stale. */
  checks: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type AgentReviewSettings = typeof AgentReviewSettings.Type;

export const DEFAULT_AGENT_REVIEW_SETTINGS: AgentReviewSettings = Schema.decodeSync(
  AgentReviewSettings,
)({});

/** Absent fields keep their value; a given reviewer list replaces the stored one. */
export const AgentReviewSettingsPatch = Schema.Struct({
  automatic: Schema.optionalKey(Schema.Boolean),
  reviewers: Schema.optionalKey(Schema.Array(AgentReviewer)),
  trigger: Schema.optionalKey(AgentReviewTrigger),
  everyTurns: Schema.optionalKey(PositiveInt),
  maxRounds: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  laterRounds: Schema.optionalKey(AgentReviewLaterRounds),
  approval: Schema.optionalKey(AgentReviewApproval),
  followUp: Schema.optionalKey(AgentReviewFollowUp),
  skipOwnModel: Schema.optionalKey(Schema.Boolean),
  checks: Schema.optionalKey(TrimmedString),
} satisfies Record<keyof AgentReviewSettings, unknown>);
export type AgentReviewSettingsPatch = typeof AgentReviewSettingsPatch.Type;

/** Overrides `automatic` for one thread. */
export const AgentReviewThreadMode = Schema.Literals(["on", "off"]);
export type AgentReviewThreadMode = typeof AgentReviewThreadMode.Type;

const setupFields = {
  /** Replaces the round limit from settings. Null keeps reviewing until the reviewers approve. */
  maxRounds: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  /**
   * What the user wants checked, on top of the checks in settings. Every finished turn is reviewed
   * while a thread has it, because a check can be about how the agent stops.
   */
  checks: Schema.optionalKey(TrimmedNonEmptyString),
  /** Reviews instead of the reviewers in settings. */
  reviewer: Schema.optionalKey(ModelSelection),
};

/** How to review when it differs from settings. */
export const AgentReviewSetup = Schema.Struct(setupFields);
export type AgentReviewSetup = typeof AgentReviewSetup.Type;

/** A thread's own review setup. */
export const AgentReviewThread = Schema.Struct({ mode: AgentReviewThreadMode, ...setupFields });
export type AgentReviewThread = typeof AgentReviewThread.Type;

export const AgentReviewVerdict = Schema.Literals(["approved", "changes_requested"]);
export type AgentReviewVerdict = typeof AgentReviewVerdict.Type;

/** What a reviewer submits. */
export const AgentReviewOutput = Schema.Struct({
  verdict: AgentReviewVerdict,
  summary: Schema.String,
  findings: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      evidence: Schema.String,
      file: Schema.optionalKey(Schema.String),
      line: Schema.optionalKey(Schema.Int),
      proposedSolution: Schema.optionalKey(Schema.String),
    }),
  ),
  /** What would make the work better but does not hold it back. */
  improvements: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AgentReviewOutput = typeof AgentReviewOutput.Type;

/** Marks a subagent as a reviewer of its parent thread. Reviewers of one round share these fields. */
export const AgentReviewTask = Schema.Struct({
  roundId: TrimmedNonEmptyString,
  /** The {@link AgentReviewer} this one runs for. */
  reviewerId: TrimmedNonEmptyString,
  plannedReviewers: Schema.optionalKey(PositiveInt),
  /** The first turn of the reviewed span. */
  fromRunId: RunId,
  /** The last turn of the reviewed span. */
  runId: RunId,
  round: PositiveInt,
  /** Null while unlimited. The cap in force when this round started, which clients show. */
  maxRounds: Schema.NullOr(PositiveInt),
  /** Someone asked for this review, so its rounds go on while automatic reviews are off. */
  requested: Schema.optionalKey(Schema.Literal(true)),
  /** What it was asked for with, which its later rounds keep. */
  once: Schema.optionalKey(AgentReviewSetup),
  /** The thread's own checks when this round started. */
  checks: Schema.optionalKey(TrimmedNonEmptyString),
  /** Absent until the reviewer submits one, and for good when it ends without. */
  verdict: Schema.optionalKey(AgentReviewVerdict),
});
export type AgentReviewTask = typeof AgentReviewTask.Type;

export const AgentReviewStartInput = Schema.Struct({
  threadId: ThreadId,
  /** Also turns on automatic reviews with this setup. Then having nothing to review yet is fine. */
  keepOn: Schema.optional(AgentReviewSetup),
  /** Only this review uses it, on top of the thread's own setup. */
  once: Schema.optional(AgentReviewSetup),
  /**
   * With `keepOn` or `once`, the model picked in the composer and not saved on the thread yet. When
   * it is not the agent's, it reviews and the agent keeps its own.
   */
  picked: Schema.optional(ModelSelection),
});
export type AgentReviewStartInput = typeof AgentReviewStartInput.Type;

export const AgentReviewStartResult = Schema.Struct({
  reviewers: PositiveInt,
  /** No review started yet: it waits until the thread finishes its work. */
  startsWhenIdle: Schema.Boolean,
  /** The composer's pick became the reviewer, so the thread is back on `agent`. */
  picked: Schema.optional(Schema.Struct({ name: TrimmedNonEmptyString, agent: ModelSelection })),
});
export type AgentReviewStartResult = typeof AgentReviewStartResult.Type;

const AgentReviewStartFailure = Schema.Literals([
  "no-reviewers",
  "nothing-to-review",
  "already-running",
  "unsupported",
  "failed",
]);

export class AgentReviewStartError extends Schema.TaggedError<AgentReviewStartError>()(
  "AgentReviewStartError",
  {
    threadId: ThreadId,
    reason: AgentReviewStartFailure,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "no-reviewers":
        return "No usable reviewer is set up. Add one under Reviews in Settings, or pick its model before you send /autoreview.";
      case "nothing-to-review":
        return "This thread has no finished turn to review.";
      case "already-running":
        return "A review of this thread is already running.";
      case "unsupported":
        return "This thread cannot be reviewed. Review its parent thread instead.";
      case "failed":
        return "The review could not start.";
    }
  }
}
