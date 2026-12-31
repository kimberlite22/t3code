import {
  DEFAULT_WINGMAN_CHECKS,
  type OrchestrationV2PlanStep,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { WingmanLookOutput } from "@t3tools/provider-core/server/textGenerationOperations";
import { limitSection } from "@t3tools/provider-core/server/textGenerationUtils";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { customChecksSection } from "./agentReview.ts";

/** What one look reads. All lists are oldest first. */
export interface WingmanRecord {
  readonly startedAt: number;
  readonly now: number;
  readonly requests: ReadonlyArray<{ readonly text: string; readonly attachments: number }>;
  /** The agent's last reply before this turn, which the user's message may answer. */
  readonly replyBefore: string;
  /** The handover this agent started from, when Wingman restarted it. */
  readonly handover: string;
  readonly correction: WingmanCorrection | null;
  readonly todo: ReadonlyArray<Pick<OrchestrationV2PlanStep, "text" | "status">>;
  readonly steps: ReadonlyArray<OrchestrationV2TurnItem>;
  /** The turn has earlier steps that `steps` leaves out. */
  readonly earlierSteps: boolean;
}

export interface WingmanCorrection {
  readonly at: number;
  readonly text: string;
  /** False when the agent cannot take a message while it works. */
  readonly delivered: boolean;
}

export const WINGMAN_STEP_TYPES = [
  "user_message",
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "subagent",
  "dynamic_tool",
  "compaction",
  "notification",
  "error",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const STEPS_BUDGET = 60_000;
const REQUESTS_BUDGET = 20_000;
const HANDOVER_REQUESTS_BUDGET = 60_000;
const BETWEEN_REQUESTS = "\n\n---\n\n";
/** A command or file counts as repeated from here on. */
const REPEATED = 3;

const joined = (text: string) => text.trim().replace(/\s+/g, " ");

// Half an emoji at the cut would be rejected by provider JSON parsers.
const oneLine = (text: string, maxChars: number) => {
  const line = joined(text);
  return line.length <= maxChars
    ? line
    : `${line.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "")}...`;
};

const ending = (text: string, maxChars: number) => {
  const line = joined(text);
  return line.length <= maxChars
    ? line
    : `...${line.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, "")}`;
};

const millis = (at: DateTime.Utc | null) => (at === null ? null : DateTime.toEpochMillis(at));

const duration = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
  return minutes < 120 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

const commandFailed = (item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>) =>
  item.status === "failed" ||
  (item.exitCode !== undefined && item.exitCode !== 0) ||
  item.outputIndicatesFailure === true;

function stepText(item: OrchestrationV2TurnItem, now: number): string | null {
  const startedAt = millis(item.startedAt);
  const completedAt = millis(item.completedAt);
  const took =
    startedAt === null
      ? ""
      : completedAt === null
        ? `still running after ${duration(now - startedAt)}`
        : completedAt - startedAt >= 1000
          ? duration(completedAt - startedAt)
          : "";
  const outcome = (...parts: ReadonlyArray<string>) => {
    const known = parts.filter((part) => part !== "");
    return known.length === 0 ? "" : ` (${known.join(", ")})`;
  };
  switch (item.type) {
    case "user_message":
      return `The user wrote: ${oneLine(item.text, 200)}`;
    case "assistant_message":
      return item.text.trim() === "" ? null : `Said: ${oneLine(item.text, 800)}`;
    case "reasoning":
      return item.text.trim() === "" ? null : `Thought: ${oneLine(item.text, 400)}`;
    case "proposed_plan":
      return `Proposed a plan: ${oneLine(item.markdown, 800)}`;
    case "file_change": {
      const files = item.changes?.map((change) => change.path) ?? [item.fileName];
      const lines =
        item.additions === undefined && item.deletions === undefined
          ? ""
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`;
      return `Edited ${files.slice(0, 10).join(", ")}${files.length > 10 ? ` and ${files.length - 10} more` : ""}${outcome(lines, item.status === "failed" ? "failed" : "")}`;
    }
    case "command_execution": {
      const failed = commandFailed(item);
      const output = ending(item.output ?? "", failed ? 400 : 150);
      return `Ran \`${oneLine(item.input, 300)}\`${outcome(
        failed ? `failed${item.exitCode === undefined ? "" : `, exit ${item.exitCode}`}` : "",
        took,
      )}${output === "" ? "" : `: ${output}`}`;
    }
    case "file_search":
      return `Searched files for ${oneLine(item.pattern ?? "something", 150)}`;
    case "web_search":
      return `Searched the web for ${oneLine(item.patterns?.join(", ") ?? "something", 200)}`;
    case "subagent":
      return `Subagent "${oneLine(item.title ?? item.prompt, 150)}"${outcome(item.status, took)}${item.result ? `: ${oneLine(item.result, 300)}` : ""}`;
    case "dynamic_tool":
      return `Used ${item.toolName ?? item.title ?? "a tool"} ${oneLine(JSON.stringify(item.input) ?? "", 200)}${outcome(item.status === "failed" ? "failed" : "", took)}`;
    case "compaction":
      return "Its earlier context was summarized, so it may have lost details";
    case "notification":
      if (item.source.kind !== "wingman") return `Was told: ${oneLine(item.summary, 300)}`;
      return item.outcome === "updated" && item.sourceRunId === item.runId
        ? "Got your correction here"
        : null;
    case "error":
      return `Hit an error: ${oneLine(item.failure.message, 400)}`;
    default:
      return null;
  }
}

/** Keeps the newest lines within the budget. */
function newestWithin(lines: ReadonlyArray<string>, budget: number) {
  const kept: Array<string> = [];
  let used = 0;
  for (const line of lines.toReversed()) {
    if (used + line.length > budget && kept.length > 0) break;
    kept.push(limitSection(line, budget));
    used += line.length;
  }
  return { kept: kept.reverse(), dropped: lines.length - kept.length };
}

function repetitions(steps: ReadonlyArray<OrchestrationV2TurnItem>): ReadonlyArray<string> {
  const commands = new Map<string, { runs: number; failed: number }>();
  const files = new Map<string, number>();
  for (const item of steps) {
    if (item.type === "command_execution") {
      const command = oneLine(item.input, 200);
      const known = commands.get(command) ?? { runs: 0, failed: 0 };
      commands.set(command, {
        runs: known.runs + 1,
        failed: known.failed + (commandFailed(item) ? 1 : 0),
      });
    } else if (item.type === "file_change") {
      for (const path of item.changes?.map((change) => change.path) ?? [item.fileName]) {
        files.set(path, (files.get(path) ?? 0) + 1);
      }
    }
  }
  return [
    ...[...commands]
      .filter(([, { runs }]) => runs >= REPEATED)
      .toSorted(([, left], [, right]) => right.runs - left.runs)
      .slice(0, 10)
      .map(([command, { runs, failed }]) => `Ran \`${command}\` ${runs} times, ${failed} failed`),
    ...[...files]
      .filter(([, edits]) => edits >= REPEATED)
      .toSorted(([, left], [, right]) => right - left)
      .slice(0, 10)
      .map(([path, edits]) => `Edited ${path} ${edits} times`),
  ];
}

// The headings in someone's message would read as sections of the prompt.
const quoted = (text: string) => text.replace(/^/gm, "> ");

/** Keeps the original request and the newest messages when they do not all fit. */
function requestsText(requests: WingmanRecord["requests"], budget: number): string {
  const texts = requests.map(({ text, attachments }) =>
    attachments === 0
      ? quoted(text)
      : `${quoted(text)}\n\n(${attachments} attached files are not shown here.)`,
  );
  const all = newestWithin(texts, budget);
  if (all.dropped === 0) return all.kept.join(BETWEEN_REQUESTS);
  const original = limitSection(texts[0] ?? "", budget / 2);
  const { kept, dropped } = newestWithin(texts.slice(1), budget - original.length);
  return [
    original,
    ...(dropped === 0 ? [] : [`(Messages left out here: ${dropped})`]),
    ...kept,
  ].join(BETWEEN_REQUESTS);
}

const section = (title: string, body: string) => (body === "" ? [] : [`## ${title}\n\n${body}`]);
const list = (lines: ReadonlyArray<string>) => lines.map((line) => `- ${line}`).join("\n");
const NO_REQUEST = "No user message is part of this work.";

/** `source` is where Wingman sees the work: the record in its prompt, or the thread. */
const answerKeys = (
  { correction }: WingmanRecord,
  { whenStuck }: WingmanOptions,
  source: "record" | "thread",
) =>
  [
    '- `verdict`: "on_track", "drifted" or "stuck".',
    "- `summary`: one plain sentence of at most 20 words for the user, in the language of their messages: what the agent is doing right now, or what is wrong.",
    correction !== null && whenStuck === "restart"
      ? `- \`message\`: empty when it is on track. If it is still off course, it gets stopped, and a fresh agent that knows nothing about this takes over in the same folder. Then write the handover for that agent: what is done, what is left, what was tried and failed and why, and what led the last agent astray. The user's messages are passed on word for word, so leave them out. State only what the ${source} shows, and don't add tasks the user did not ask for.`
      : `- \`message\`: empty when it is on track. Otherwise what the agent needs to hear to get back on course, written to the agent. Say what is off, what in the ${source} shows it, and what the user asked for, in the user's own words where they settle it. Keep it short. The agent is as capable as you, so leave out how to do its work, and don't add anything the user did not ask for.`,
  ].join("\n");

const correctionSection = ({ correction, now }: WingmanRecord) =>
  correction === null
    ? []
    : section(
        "What you told it already",
        [
          `${duration(now - correction.at)} ago${correction.delivered ? "" : ", but it cannot take messages while it works, so it never got this"}:`,
          limitSection(correction.text, 4_000),
          ...(correction.delivered
            ? [
                "Judge only what it did since then. It is on track if it came back to what the user asked for, even with leftovers from before. It also is if it answered that you are wrong and the record backs that up, or if a step from before still runs normally, because then it had no chance to read this yet.",
              ]
            : []),
        ].join("\n\n"),
      );

const ROLE =
  "You are Wingman. You look at an agent while it works and tell whether it is still on course.";

export interface WingmanOptions {
  /** The user's own checks, or empty for the built-in ones. */
  readonly checks: string;
  /** The thread's own checks. */
  readonly customChecks: string;
  readonly whenStuck: "restart" | "notify";
}

/** For one answer from an outline of the work. */
export function wingmanPrompt(record: WingmanRecord, options: WingmanOptions): string {
  const { now } = record;
  const lines = record.steps.flatMap((item) => {
    const text = stepText(item, now);
    const at = millis(item.startedAt) ?? millis(item.updatedAt) ?? record.startedAt;
    return text === null ? [] : [`[${duration(Math.max(0, at - record.startedAt))}] ${text}`];
  });
  const { kept, dropped } = newestWithin(lines, STEPS_BUDGET);
  return [
    `${ROLE} You only see an outline, so judge its direction and progress.`,
    options.checks || DEFAULT_WINGMAN_CHECKS,
    ...customChecksSection(options.customChecks),
    ...section("What the user asked", requestsText(record.requests, REQUESTS_BUDGET) || NO_REQUEST),
    ...section("What the agent had said before", oneLine(record.replyBefore, 3_000)),
    ...section(
      "The handover this agent started from, after you stopped the one before it",
      record.handover === "" ? "" : quoted(limitSection(record.handover, 8_000)),
    ),
    ...section(
      "The agent's to-do list",
      list(record.todo.map(({ text, status }) => `${oneLine(text, 200)} (${status})`)),
    ),
    ...section("What it did more than once", list(repetitions(record.steps))),
    ...section(
      `What it did in ${duration(now - record.startedAt)}, with the time since it started`,
      [
        ...(record.earlierSteps || dropped > 0 ? ["(Earlier steps are left out.)"] : []),
        ...kept,
      ].join("\n") || "Nothing yet.",
    ),
    ...correctionSection(record),
    ...section(
      "Your answer",
      `Return a JSON object with these keys:\n${answerKeys(record, options, "record")}`,
    ),
  ].join("\n\n");
}

/** For Wingman as an agent, which reads the work itself. */
export function wingmanAgentTask(
  record: WingmanRecord,
  options: WingmanOptions & { readonly threadId: string },
): string {
  const [first] = record.requests;
  const latest = record.requests.length > 1 ? record.requests.at(-1) : undefined;
  const message = (request: typeof first) =>
    request === undefined ? "" : requestsText([request], REQUESTS_BUDGET / 2);
  return [
    `${ROLE} Don't change files, commit, push, or message its thread.`,
    options.checks || DEFAULT_WINGMAN_CHECKS,
    ...customChecksSection(options.customChecks),
    ...section("The user's first message", message(first) || NO_REQUEST),
    ...section("The user's latest message", message(latest)),
    ...section(
      "What the agent does",
      `Read it with \`t3_thread_read\`, threadId ${options.threadId}. \`view: "activity"\` has its steps, and the default view has all messages. Judge the turn that is running now.`,
    ),
    ...correctionSection(record),
    ...section(
      "Your answer",
      `It has these keys:\n${answerKeys(record, options, "thread")}\n\nIf you have no \`t3_submit_output\` tool, reply with only that JSON object.`,
    ),
  ].join("\n\n");
}

/** What a look by an agent has to return. */
export const WINGMAN_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "message"],
  properties: {
    verdict: { type: "string", enum: ["on_track", "drifted", "stuck"] },
    summary: { type: "string" },
    message: { type: "string" },
  },
} as const satisfies Record<string, Schema.Json>;

const decodeLook = Schema.decodeUnknownOption(WingmanLookOutput);
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(WingmanLookOutput));

/** What an agent's look found, or none when it ended without a usable answer. */
export const agentLookResult = (output: unknown, reply: string) =>
  Option.orElse(decodeLook(output), () => decodeReply(extractJsonObject(reply)));

/** What the watched agent gets while it works. */
export const correctionMessage = (message: string, customChecks: string) =>
  [
    "The user has Wingman, another model, look at your work while you are busy. It thinks you are off course:",
    message,
    ...customChecksSection(customChecks),
    "Wingman only sees an outline of your work and can be wrong. If it is right, get back on course now. If it is wrong, say why briefly. Either way, go on with what the user asked for. Do not end your turn over this.",
  ].join("\n\n");

/** What a fresh agent starts from after the last one was stopped. */
export const handoverMessage = (input: {
  readonly requests: WingmanRecord["requests"];
  readonly handover: string;
  readonly customChecks: string;
  /** Tasks the stopped agent delegated that still run. */
  readonly delegated: ReadonlyArray<{ readonly title: string; readonly threadId: string }>;
  readonly threadId: string;
}) =>
  [
    "You take over from an agent that lost track. The user has Wingman, another model, look at the work in this thread. It stopped that agent and started you with a clean context. Complete the user's previous request and continue the other agent's work.",
    ...section("What the user asked", requestsText(input.requests, HANDOVER_REQUESTS_BUDGET)),
    ...section("Wingman's handover", input.handover),
    ...customChecksSection(input.customChecks),
    ...section(
      "Still running",
      input.delegated.length === 0
        ? ""
        : `The last agent delegated these. They go on, but their results don't come to you on their own:\n\n${list(input.delegated.map(({ title, threadId }) => `${title} (thread ${threadId})`))}`,
    ),
    `Earlier turns and attachments: \`t3_thread_read\` with threadId ${input.threadId}.`,
  ].join("\n\n");

/** The timeline row for a look. */
export function lookSummary(
  outcome: "on_track" | "corrected" | "restarted" | "failed",
  summary: string,
): string {
  const said = oneLine(summary, 300);
  switch (outcome) {
    case "corrected":
      return `Wingman corrected the agent. ${said}`.trim();
    case "restarted":
      return `Wingman restarted the agent. ${said}`.trim();
    case "failed":
      return `Wingman could not look. ${said}`.trim();
    case "on_track":
      return `Wingman: on track. ${said}`.trim();
  }
}
