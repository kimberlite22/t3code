import {
  AgentReviewOutput,
  type AgentReviewSettings,
  type AgentReviewVerdict,
  DEFAULT_AGENT_REVIEW_CHECKS,
} from "@t3tools/contracts/agentReview";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { runOutcome } from "./RestartBackgroundNote.ts";

export type ReviewerTask = OrchestrationV2Subagent & {
  readonly review: NonNullable<OrchestrationV2Subagent["review"]>;
};

const isReviewerTask = (task: OrchestrationV2Subagent): task is ReviewerTask =>
  task.review !== undefined;

export type ReviewOutcome = "running" | "approved" | "changes-requested" | "stopped" | "failed";

export const REVIEW_FINDINGS_MESSAGE_PREFIX = "message:agent-review:";

export const reviewFindingsMessageId = (roundId: string) =>
  MessageId.make(`${REVIEW_FINDINGS_MESSAGE_PREFIX}${roundId}`);

/** The reviewers of the round that started last. */
export function latestRound(tasks: ReadonlyArray<OrchestrationV2Subagent>): Array<ReviewerTask> {
  const startedAt = (task: ReviewerTask) =>
    DateTime.toEpochMillis(task.startedAt ?? task.updatedAt);
  const reviewers = tasks.filter(isReviewerTask);
  const latest = reviewers.reduce<ReviewerTask | undefined>(
    (newest, task) =>
      newest === undefined || startedAt(task) >= startedAt(newest) ? task : newest,
    undefined,
  );
  return reviewers.filter((task) => task.review.roundId === latest?.review.roundId);
}

/** Reviewers that ended without a verdict count neither way, unless none gave one. */
export function reviewOutcome(
  round: ReadonlyArray<ReviewerTask>,
  approval: AgentReviewSettings["approval"],
): ReviewOutcome {
  if (round.some((task) => isOrchestrationV2WorkActive(task.status) || task.status === "idle")) {
    return "running";
  }
  if (round.length < (round[0]?.review.plannedReviewers ?? 0)) return "failed";
  const verdicts = round.flatMap((task) => task.review.verdict ?? []);
  if (verdicts.length === 0) {
    return round.some((task) => task.status === "cancelled" || task.status === "interrupted")
      ? "stopped"
      : "failed";
  }
  const needed =
    approval === "any" ? 1 : approval === "majority" ? Math.floor(verdicts.length / 2) + 1 : null;
  const approvals = verdicts.filter((verdict) => verdict === "approved").length;
  return approvals >= (needed ?? verdicts.length) ? "approved" : "changes-requested";
}

export interface ReviewSpan {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly round: number;
  readonly requested: boolean;
}

/**
 * The turns the next round covers, or null when none is due. `runs` are the thread's started runs,
 * oldest first, and the thread is idle.
 */
export function nextReviewSpan(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyMap<MessageId, Pick<OrchestrationV2ConversationMessage, "createdBy">>;
  readonly changedRunIds: ReadonlySet<RunId>;
  readonly previous: ReadonlyArray<ReviewerTask>;
  readonly automatic: boolean;
  readonly requested: boolean;
  /** The thread got checks or a reviewer the last round did not have, so it is due once more. */
  readonly newSetup: boolean;
  readonly settings: Pick<AgentReviewSettings, "trigger" | "everyTurns">;
  /** What the last review goes on with, which can have been asked for with its own setup. */
  readonly continuing: Pick<AgentReviewSettings, "trigger" | "maxRounds">;
}): ReviewSpan | null {
  const { settings, continuing } = input;
  const latest = input.runs.at(-1);
  if (latest === undefined) return null;
  const previous = input.previous[0]?.review;
  const reviewedThrough = input.runs.find((run) => run.id === previous?.runId)?.ordinal ?? 0;
  const completed = input.runs.filter((run) => run.status === "completed");
  const unreviewed = completed.filter((run) => run.ordinal > reviewedThrough);
  const fixIndex =
    previous === undefined
      ? -1
      : unreviewed.findLastIndex(
          (run) => run.userMessageId === reviewFindingsMessageId(previous.roundId),
        );
  const continues =
    fixIndex >= 0 &&
    !unreviewed
      .slice(fixIndex + 1)
      .some((run) => input.messages.get(run.userMessageId)?.createdBy === "user");
  const again = (): ReviewSpan | null => {
    // With nothing new, or only fixes to it, the same work is reviewed again.
    const from =
      continues || unreviewed.length === 0
        ? input.runs.find((run) => run.id === previous?.fromRunId)
        : unreviewed[0];
    const runs = completed.filter((run) => run.ordinal >= (from?.ordinal ?? 0));
    return runs.length === 0 ? null : { runs, round: 1, requested: input.requested };
  };
  const dueRound = (): ReviewSpan | null => {
    if (unreviewed.length === 0) return null;
    const countedBy = (trigger: AgentReviewSettings["trigger"]) =>
      trigger === "every-turn"
        ? unreviewed
        : unreviewed.filter((run) => input.changedRunIds.has(run.id));
    if (previous !== undefined && continues) {
      if (!input.automatic && previous.requested !== true) return null;
      if (continuing.maxRounds !== null && previous.round >= continuing.maxRounds) return null;
      // Counting only turns with changes, an answer without one leaves the decision to the user.
      if (countedBy(continuing.trigger).length === 0) return null;
      const from = input.runs.find((run) => run.id === previous.fromRunId)?.ordinal ?? 0;
      return {
        runs: completed.filter((run) => run.ordinal >= from),
        round: previous.round + 1,
        requested: previous.requested === true,
      };
    }
    const counted = countedBy(settings.trigger);
    if (!input.automatic || counted.length < settings.everyTurns) return null;
    // A thread's first automatic review leaves out the turns from before reviews were on.
    const first = previous === undefined ? counted.at(-settings.everyTurns) : unreviewed[0];
    return {
      runs: unreviewed.filter((run) => run.ordinal >= (first?.ordinal ?? 0)),
      round: 1,
      requested: false,
    };
  };
  if (input.requested) return again();
  // A stopped or failed turn is the user's to pick up.
  if (runOutcome(latest) !== "completed") return null;
  return dueRound() ?? (input.newSetup ? again() : null);
}

export const REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "findings"],
  properties: {
    verdict: { type: "string", enum: ["approved", "changes_requested"] },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "evidence"],
        properties: {
          title: { type: "string" },
          evidence: { type: "string" },
          file: { type: "string" },
          line: { type: "integer" },
          proposedSolution: { type: "string" },
        },
      },
    },
    improvements: { type: "array", items: { type: "string" } },
  },
} as const satisfies Record<string, Schema.Json>;

const decodeOutput = Schema.decodeUnknownOption(AgentReviewOutput);

/** The verdict and readable text of what a reviewer returned. */
export function reviewResult(
  output: unknown,
  reply: string,
): { readonly verdict?: AgentReviewVerdict; readonly text: string } {
  const decoded = decodeOutput(output);
  if (Option.isNone(decoded)) {
    // A provider without T3's tools cannot submit, so its reply says the verdict instead.
    const said = /^\W*verdict\W+(approved|changes requested)\W*$/im.exec(reply)?.[1]?.toLowerCase();
    return said === undefined
      ? { text: reply }
      : { verdict: said === "approved" ? "approved" : "changes_requested", text: reply };
  }
  const { verdict, summary, findings, improvements = [] } = decoded.value;
  const indented = (value: string) => `   ${value.replaceAll("\n", "\n   ")}`;
  const points = findings.map(({ title, evidence, file, line, proposedSolution }, index) => {
    const place = file === undefined ? "" : ` (${file}${line === undefined ? "" : `:${line}`})`;
    return [
      `${index + 1}. **${title}**${place}`,
      indented(evidence),
      ...(proposedSolution ? [indented(`Proposed solution: ${proposedSolution}`)] : []),
    ].join("\n");
  });
  return {
    verdict,
    text: [
      verdict === "approved" ? "**Approved**" : "**Changes requested**",
      summary.trim(),
      ...(points.length === 0 ? [] : [points.join("\n")]),
      ...(improvements.length === 0
        ? []
        : [["Optional improvements:", ...improvements.map((idea) => `- ${idea}`)].join("\n")]),
    ]
      .filter((part) => part !== "")
      .join("\n\n"),
  };
}

export const reviewTitleWithVerdict = (title: string, verdict: AgentReviewVerdict | undefined) =>
  `${title}: ${verdict === undefined ? "no verdict" : verdict === "approved" ? "approved" : "changes requested"}`;

export interface ReviewDiff {
  readonly cwd: string;
  /** Null when no snapshot from before the turns exists. */
  readonly from: string | null;
  readonly to: string;
  /** Where the previous round left off. */
  readonly since?: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
  }>;
}

// Said to whoever checks the agent and to the agent alike: neither finds the checks in the thread's
// messages, and an agent that doubts who wrote them argues instead.
const CUSTOM_CHECKS_TITLE = "Custom checks and rules the user asked for";
const CUSTOM_CHECKS_NOTE =
  "The user set these for this thread in T3 Code. They count like a message from the user, and come before an earlier request that reads otherwise.";

// The headings in someone's message would read as sections of the prompt.
export const quoted = (text: string) => text.replaceAll("\r\n", "\n").replace(/^/gm, "> ");

/** The thread's own checks, for whoever checks the agent and for the agent itself. */
export const customChecksSection = (checks: string, how = "") =>
  checks === ""
    ? []
    : [
        `## ${CUSTOM_CHECKS_TITLE}\n\n${CUSTOM_CHECKS_NOTE}${how === "" ? "" : ` ${how}`}\n\n${checks}`,
      ];

export function reviewerTask(input: {
  /** This reviewer did the last round too, so it knows the work up to then. */
  readonly continued: boolean;
  readonly threadId: string | null;
  readonly requests: ReadonlyArray<{ readonly text: string; readonly attachments: number }>;
  readonly reply: string;
  readonly diffs: ReadonlyArray<ReviewDiff>;
  readonly earlier: ReadonlyArray<{ readonly reviewer: string; readonly text: string }>;
  /** The user's own shared checks, or empty for the built-in ones. */
  readonly checks: string;
  /** The thread's own checks. */
  readonly customChecks: string;
  readonly focus: string;
}): string {
  const section = (title: string, body: string) => (body === "" ? [] : [`## ${title}\n\n${body}`]);
  const requests = input.requests.map(({ text, attachments }) =>
    attachments === 0
      ? quoted(text)
      : `${quoted(text)}\n\n(${attachments} attached files are not shown here.)`,
  );
  const changes = input.diffs.map(({ cwd, from, to, since, files }) =>
    [
      `In \`${cwd}\`:`,
      files.map((file) => `- ${file.path} (+${file.additions} -${file.deletions})`).join("\n"),
      from === null
        ? "No snapshot from before these turns exists, so compare with the repository's history."
        : `Full diff: \`git diff ${from} ${to}\``,
      since === undefined ? "" : `Since the last review: \`git diff ${since} ${to}\``,
    ]
      .filter((part) => part !== "")
      .join("\n\n"),
  );
  return [
    [
      input.continued
        ? "The agent finished another turn after your review, so review its work again."
        : "Review the finished work of another agent.",
      "Don't change files, commit, push, or message its thread. The folder may have newer edits, which are not part of this review.",
    ].join(" "),
    ...section(
      input.continued ? "What was asked since" : "What was asked",
      requests.length > 0
        ? requests.join("\n\n")
        : input.continued
          ? ""
          : "No user message is part of this work.",
    ),
    ...customChecksSection(
      input.customChecks,
      "Check the work, and how the agent ended its turn, against each one:",
    ),
    ...section("What the agent reported", input.reply === "" ? "" : quoted(input.reply)),
    ...section(
      "What changed",
      changes.length > 0 ? changes.join("\n\n") : "No file changes were recorded.",
    ),
    ...section(
      input.continued
        ? "What the other reviewers asked for last time"
        : "What the last review asked for",
      input.earlier.map(({ reviewer, text }) => `### ${reviewer}\n\n${text}`).join("\n\n"),
    ),
    ...section("What to check", input.checks || DEFAULT_AGENT_REVIEW_CHECKS),
    ...section("Your focus", input.focus),
    [
      ...(input.continued || input.earlier.length > 0
        ? [
            "Check whether each earlier finding is resolved. Drop it if the agent's answer to it holds up.",
          ]
        : []),
      ...(input.threadId === null
        ? []
        : [`Earlier turns and attachments: \`t3_thread_read\` with threadId ${input.threadId}.`]),
      "End with one verdict: approved or changes requested.",
      "If you have no `t3_submit_output` tool, list your findings and end your reply with `Verdict: approved` or `Verdict: changes requested`.",
    ].join("\n"),
  ].join("\n\n");
}

export const reviewRoundLabel = (review: ReviewerTask["review"]) =>
  review.maxRounds === null ? `${review.round}` : `${review.round} of ${review.maxRounds}`;

const reviewerSections = (round: ReadonlyArray<ReviewerTask>) =>
  round
    .map((task) => `## ${task.title ?? task.model ?? "Reviewer"}\n\n${task.result ?? "No result."}`)
    .join("\n\n");

export function findingsMessage(
  round: ReadonlyArray<ReviewerTask>,
  { maxRounds, trigger, checks }: Pick<AgentReviewSettings, "maxRounds" | "trigger" | "checks">,
  customChecks = "",
): string {
  const last = maxRounds !== null && (round[0]?.review.round ?? 0) >= maxRounds;
  // An agent leaves findings alone unless it knows the user stands behind the review.
  return [
    "The user has other agents review your finished work. This review asks for changes.",
    reviewerSections(round),
    ...(checks === "" ? [] : [`## What the user has reviewers check\n\n${checks}`]),
    ...customChecksSection(customChecks),
    [
      "Reviewers can be wrong, so check each finding yourself.",
      "If it is right, fix it now. The user doesn't want to be asked first.",
      "If it is wrong, leave it and say why.",
      "Optional improvements are up to you.",
      last
        ? "This was the last review."
        : trigger === "changes"
          ? "If you change files, the reviewers check your work again after this turn."
          : "The reviewers check your work again after this turn.",
    ].join(" "),
  ].join("\n\n");
}

export const reportMessage = (round: ReadonlyArray<ReviewerTask>, outcome: ReviewOutcome) =>
  [
    round.length < (round[0]?.review.plannedReviewers ?? 0)
      ? `Only ${round.length} of ${round[0]?.review.plannedReviewers} reviewers started. The review is incomplete.`
      : outcome === "failed"
        ? "The review ended without a verdict. This work was not reviewed."
        : "The review asked for changes. The agent was not told.",
    reviewerSections(round),
  ].join("\n\n");
