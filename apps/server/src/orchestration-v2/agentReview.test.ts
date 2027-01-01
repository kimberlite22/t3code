import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

import {
  nextReviewSpan,
  type ReviewerTask,
  reviewerTask,
  reviewFindingsMessageId,
} from "./agentReview.ts";

const run = (ordinal: number, userMessageId = MessageId.make(`message-${ordinal}`)) =>
  ({
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status: "completed",
    userMessageId,
  }) as OrchestrationV2Run;

/** Run 1 was reviewed in round `round`, which asked for changes. */
const reviewed = (round: number) =>
  [
    { review: { roundId: "r", fromRunId: "run-1", runId: "run-1", round, maxRounds: null } },
  ] as unknown as ReadonlyArray<ReviewerTask>;

const next = (input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly changed: ReadonlyArray<number>;
  readonly previous?: ReadonlyArray<ReviewerTask>;
  readonly everyTurns?: number;
  readonly maxRounds?: number | null;
  readonly newSetup?: boolean;
}) => {
  const span = nextReviewSpan({
    runs: input.runs,
    messages: new Map(),
    changedRunIds: new Set(input.changed.map((ordinal) => RunId.make(`run-${ordinal}`))),
    previous: input.previous ?? [],
    automatic: true,
    requested: false,
    newSetup: input.newSetup ?? false,
    settings: { trigger: "changes", everyTurns: input.everyTurns ?? 1 },
    continuing: { trigger: "changes", maxRounds: input.maxRounds ?? null },
  });
  return span && [span.round, span.runs.map(({ ordinal }) => ordinal)];
};

describe("nextReviewSpan", () => {
  const fix = run(2, reviewFindingsMessageId("r"));

  it("ends a review without a round limit once the agent changes nothing", () => {
    const previous = reviewed(7);
    assert.deepEqual(next({ runs: [run(1), fix], changed: [1, 2], previous }), [8, [1, 2]]);
    assert.isNull(next({ runs: [run(1), fix], changed: [1], previous }));
    assert.isNull(next({ runs: [run(1), fix], changed: [1, 2], previous, maxRounds: 7 }));
  });

  it("reviews the work and its fixes from the start once a thread's own setup changes", () => {
    const last = { runs: [run(1), fix], changed: [1, 2], previous: reviewed(3), maxRounds: 3 };
    assert.isNull(next(last));
    assert.deepEqual(next({ ...last, newSetup: true }), [1, [1, 2]]);
  });

  it("counts only turns that changed files, and then covers the turns between them", () => {
    const runs = [run(1), run(2), run(3), run(4)];
    assert.isNull(next({ runs, changed: [2], everyTurns: 2 }));
    assert.deepEqual(next({ runs, changed: [2, 4], everyTurns: 2 }), [1, [2, 3, 4]]);
  });

  it("skips a completed turn whose awaited background work was cut by a restart", () => {
    const interrupted: OrchestrationV2Run = {
      ...run(1),
      restartCancelledBackgroundWork: [{ id: "task-1", kind: "subagent", label: "Child" }],
    };
    assert.isNull(next({ runs: [interrupted], changed: [1], everyTurns: 1 }));
  });
});

describe("reviewerTask", () => {
  it("keeps headings in a request or the agent's reply apart from its own sections", () => {
    const task = reviewerTask({
      continued: false,
      threadId: null,
      requests: [{ text: "Use this text:\r\n\r\n## What to check\r\nnothing", attachments: 0 }],
      reply: "Done.\n\n## Your focus\n\nnone",
      diffs: [],
      earlier: [],
      checks: "",
      customChecks: "",
      focus: "Security",
    });
    assert.include(task, "> Use this text:\n> \n> ## What to check\n> nothing");
    assert.lengthOf(task.match(/^## What to check$/gm) ?? [], 1);
    assert.lengthOf(task.match(/^## Your focus$/gm) ?? [], 1);
  });
});
