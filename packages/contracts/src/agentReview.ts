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
  /** What this reviewer looks for, on top of the shared instructions. */
  focus: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type AgentReviewer = typeof AgentReviewer.Type;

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
  instructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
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
  instructions: Schema.optionalKey(TrimmedString),
} satisfies Record<keyof AgentReviewSettings, unknown>);
export type AgentReviewSettingsPatch = typeof AgentReviewSettingsPatch.Type;

/** Overrides `automatic` for one thread. */
export const AgentReviewThreadMode = Schema.Literals(["on", "off"]);
export type AgentReviewThreadMode = typeof AgentReviewThreadMode.Type;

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
  /** The first turn of the reviewed span. */
  fromRunId: RunId,
  /** The last turn of the reviewed span. */
  runId: RunId,
  round: PositiveInt,
  /** Null while unlimited. The cap in force when this round started, which clients show. */
  maxRounds: Schema.NullOr(PositiveInt),
  /** Someone asked for this review, so its rounds go on while automatic reviews are off. */
  requested: Schema.optionalKey(Schema.Literal(true)),
  /** The thread's own rules when this round started. */
  rules: Schema.optionalKey(TrimmedNonEmptyString),
  /** Absent until the reviewer submits one, and for good when it ends without. */
  verdict: Schema.optionalKey(AgentReviewVerdict),
});
export type AgentReviewTask = typeof AgentReviewTask.Type;

export const AgentReviewStartInput = Schema.Struct({
  threadId: ThreadId,
  /** Also turns on automatic reviews for this thread. Then having nothing to review yet is fine. */
  keepOn: Schema.optional(Schema.Literal(true)),
  /** With `keepOn`, replaces the thread's own review rules. Absent keeps them. */
  rules: Schema.optional(TrimmedString),
});
export type AgentReviewStartInput = typeof AgentReviewStartInput.Type;

export const AgentReviewStartResult = Schema.Struct({
  reviewers: PositiveInt,
  /** No review started yet: it waits until the thread finishes its work. */
  startsWhenIdle: Schema.Boolean,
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
        return "No usable reviewer is set up. Add one under Reviews in Settings.";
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
