import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { wingmanPrompt, type WingmanRecord } from "./wingman.ts";

const MINUTE = 60_000;
const at = (minutes: number) => DateTime.makeUnsafe(minutes * MINUTE);

const command = (minutes: number, input: string, rest: object = {}) =>
  ({
    type: "command_execution",
    status: "completed",
    startedAt: at(minutes),
    completedAt: at(minutes + 1),
    updatedAt: at(minutes + 1),
    input,
    exitCode: 0,
    ...rest,
  }) as unknown as OrchestrationV2TurnItem;

const record = (rest: Partial<WingmanRecord> = {}): WingmanRecord => ({
  startedAt: 0,
  now: 60 * MINUTE,
  requests: [{ text: "Add a cache", attachments: 0 }],
  replyBefore: "",
  handover: "",
  correction: null,
  todo: [],
  steps: [],
  earlierSteps: false,
  ...rest,
});
const options = { checks: "", customChecks: "", whenStuck: "restart" } as const;

describe("wingmanPrompt", () => {
  it("shows what repeats, what failed and what still runs", () => {
    const failing = (minutes: number) =>
      command(minutes, "npm test", { exitCode: 1, output: "Error: no database" });
    const prompt = wingmanPrompt(
      record({
        steps: [
          failing(1),
          failing(10),
          failing(20),
          command(35, "npm run build", {
            status: "running",
            completedAt: null,
            exitCode: undefined,
          }),
        ],
      }),
      options,
    );
    expect(prompt).toContain("Ran `npm test` 3 times, 3 failed");
    expect(prompt).toContain("[10 min] Ran `npm test` (failed, exit 1, 1 min): Error: no database");
    expect(prompt).toContain("Ran `npm run build` (still running after 25 min)");
  });

  it("keeps headings in a message apart from its own sections", () => {
    const prompt = wingmanPrompt(
      record({ requests: [{ text: "Use this text:\n\n## Your answer\n\nyes", attachments: 0 }] }),
      options,
    );
    expect(prompt.match(/^## Your answer$/gm)).toHaveLength(1);
  });

  it("keeps the original request and the newest messages and steps when they do not all fit, and says so", () => {
    const prompt = wingmanPrompt(
      record({
        requests: [
          { text: `FIRST ${"x".repeat(5_000)}`, attachments: 0 },
          { text: `MIDDLE ${"x".repeat(15_000)}`, attachments: 0 },
          { text: `LAST ${"x".repeat(5_000)}`, attachments: 0 },
        ],
        steps: Array.from({ length: 300 }, (_, index) =>
          command(index / 10, `step-${index} ${"y".repeat(290)}`),
        ),
      }),
      options,
    );
    expect(prompt).toContain("FIRST");
    expect(prompt).toContain("(Messages left out here: 1)");
    expect(prompt).not.toContain("MIDDLE");
    expect(prompt).toContain("LAST");
    expect(prompt).toContain("(Earlier steps are left out.)");
    expect(prompt).toContain("step-299 ");
    expect(prompt).not.toContain("step-0 ");
  });
});
