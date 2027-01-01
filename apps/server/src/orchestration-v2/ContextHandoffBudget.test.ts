import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  MessageId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  compactionSinceUsage,
  contextUsageForHandoff,
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffBudget,
  handoffByteCap,
  handoffCoverage,
  historyCost,
  renderHistory,
  historyResponseItems,
  limitCommandOutput,
  selectHistory,
  historicalMessage,
} from "@t3tools/provider-core/server/handoffBudget";
import { projectContextHandoffForWire } from "./WireProjection.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHandoff = Schema.decodeUnknownSync(OrchestrationV2ContextHandoff);

const now = DateTime.makeUnsafe("2026-09-17T00:00:00Z");
const threadId = ThreadId.make("thread:handoff");
const providerThread: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:target"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    strength: "strong",
    nativeId: "native:target",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};
const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage => ({
  itemId: TurnItemId.make(id),
  role,
  text,
  threadId,
  runId: RunId.make("run:source"),
  providerThreadId: ProviderThreadId.make("provider-thread:source"),
  status: "interrupted",
  kind: role === "user" ? "user_message" : "assistant_message",
});
const messages = [
  message("item:one", "user", "Preserve every line.\n\n  And this indentation.\n"),
  message("item:two", "assistant", "Partial work: 日本語 🧪 مرحبا\n" + "x".repeat(600)),
];
const handoff: OrchestrationV2ContextHandoff = {
  id: ContextHandoffId.make("handoff:one"),
  threadId,
  targetRunId: RunId.make("run:target"),
  fromProviderThreadIds: [],
  toProviderThreadId: providerThread.id,
  coveredRunOrdinals: { from: 1, to: 2 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "",
  history: {
    messages,
    coverage: "Historical context; retrieve thread:handoff with t3_thread_read.",
    omittedItems: 0,
  },
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
};

describe("handoff budget", () => {
  it("keeps old preview handoffs readable and delivery history off the wire", () => {
    const projected = projectContextHandoffForWire({
      ...handoff,
      summaryText: "private transcript and command output",
      delivery: {
        nativeThreadId: "native:target",
        status: "injected",
        itemIds: [messages[0]!.itemId],
      },
    });
    assert.equal(projected.summaryText, "");
    assert.isUndefined(projected.history);
    assert.deepEqual(projected.delivery, {
      nativeThreadId: "native:target",
      status: "injected",
      itemIds: [],
    });
    assert.equal(decodeHandoff(projected).id, handoff.id);
    assert.deepEqual(handoff.history?.messages, messages);
  });
  it("carries command outcomes as attributed activity and excludes reasoning", () => {
    const base = {
      id: TurnItemId.make("item:command"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const command = historicalMessage({
      ...base,
      type: "command_execution",
      input: "vp test",
      output: "Failure near the end: " + "界".repeat(300),
      exitCode: 1,
    });
    assert.equal(command?.role, "assistant");
    assert.equal(command?.kind, "command_execution");
    assert.include(command!.text, "Exit code: 1");
    assert.include(command!.text, "界".repeat(300));
    assert.equal(
      historicalMessage({
        ...base,
        type: "file_change",
        fileName: "src/a.ts",
        changes: [
          { operation: "update", path: "src/a.ts" },
          { operation: "add", path: "src/b.ts" },
          { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
        ],
      })?.text,
      "File change: src/a.ts, src/b.ts, src/new.ts",
    );
    assert.equal(
      historicalMessage({ ...base, type: "file_change", fileName: "src/a.ts", changes: [] })?.text,
      "File change: src/a.ts",
    );
    assert.isNull(
      historicalMessage({
        ...base,
        type: "reasoning",
        text: "private reasoning",
        streaming: false,
      }),
    );
    assert.equal(historyResponseItems([command!], "Activity")[1]?.type, "message");
  });

  it("keeps dynamic tool calls such as Read and MCP calls in the handoff history", () => {
    const read = historicalMessage({
      id: TurnItemId.make("item:read"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "Read",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName: "Read",
      input: { file_path: "src/a.ts" },
      output: "export const a = 1;",
    });
    assert.isNotNull(read);
    assert.equal(read?.itemId, "item:read");
    assert.include(read!.text, "Read");

    const selected = selectHistory({
      messages: [messages[0]!, read!, messages[1]!],
      coverage: "thread:handoff runs 1-2",
      budget: 300,
    });
    assert.equal(
      selected.messages.length + selected.omittedItems,
      3,
      "a dynamic tool call is either replayed or listed as omitted",
    );
  });

  it("keeps Claude WebFetch calls, stored as web searches, in the handoff history", () => {
    const fetch = historicalMessage({
      id: TurnItemId.make("item:fetch"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "WebFetch",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "web_search",
      results: [{ url: "https://example.com/docs", snippet: "page body ".repeat(800) }],
    });
    assert.equal(fetch?.itemId, "item:fetch");
    assert.equal(fetch?.text, "Web search: https://example.com/docs (results not included)");

    const selected = selectHistory({
      messages: [messages[0]!, fetch!, messages[1]!],
      coverage: "thread:handoff runs 1-2",
      budget: 300,
    });
    assert.include(
      [...selected.messages.map((entry) => entry.itemId), ...selected.omittedItemIds],
      TurnItemId.make("item:fetch"),
    );
  });

  it("keeps the newest command result ahead of a later tool call reference", () => {
    const at = (id: string, kind: OrchestrationV2HistoricalMessage["kind"], text: string) => ({
      ...message(id, "assistant", text),
      kind,
    });
    const selected = selectHistory({
      messages: [
        message("item:u1", "user", "Run the tests."),
        message("item:a0", "assistant", "a".repeat(3_200)),
        at("item:c1", "command_execution", `Command: vp test\nExit code: 0\n${"ok\n".repeat(330)}`),
        at("item:d1", "dynamic_tool", "Tool call: Read (arguments and result not included)"),
        message("item:a1", "assistant", "Tests pass."),
      ],
      coverage: "thread:handoff runs 1-2",
      budget: 5_000,
    });
    assert.include(
      selected.messages.map((entry) => entry.itemId),
      TurnItemId.make("item:c1"),
    );
  });

  it("omits oversized multilingual items whole, preserves original constraints and recent work", () => {
    const candidates = [
      messages[0]!,
      message("huge", "assistant", "界🧪".repeat(20_000)),
      message("old", "assistant", "a".repeat(4_000)),
      messages[1]!,
    ];
    const selected = selectHistory({
      messages: candidates,
      coverage: "thread:handoff runs 1-4",
      budget: 3_000,
    });
    assert.deepEqual(selected.messages, messages);
    assert.equal(selected.omittedItems, 2);
    assert.isAtMost(historyCost(selected.messages, selected.context), 3_000);
  });

  describe("verbose command output at the default budget", () => {
    const item = (id: string, run: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: RunId.make(`run:${run}`),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const turn = (
      id: string,
      run: number,
      role: "user" | "assistant",
      text: string,
    ): OrchestrationV2HistoricalMessage => ({
      itemId: TurnItemId.make(id),
      role,
      text,
      threadId,
      runId: RunId.make(`run:${run}`),
      providerThreadId: providerThread.id,
      status: "completed",
      kind: role === "user" ? "user_message" : "assistant_message",
    });
    const user = (run: number, text: string) => turn(`u${run}`, run, "user", text);
    const assistant = (run: number, text: string) => turn(`a${run}`, run, "assistant", text);
    const command = (run: number, n: number, output: string) =>
      historicalMessage(
        limitCommandOutput({
          ...item(`c${run}-${n}`, run),
          type: "command_execution",
          input: `step ${n}`,
          output,
          exitCode: 0,
        }),
      )!;
    const budget = handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP);
    const conversationIds = (candidates: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
      candidates
        .filter((m) => m.kind === "user_message" || m.kind === "assistant_message")
        .map((m) => m.itemId);

    it("reserves the first and last user instructions across agent and scheduled messages", () => {
      const prompt = {
        type: "user_message" as const,
        inputIntent: "turn_start" as const,
        attachments: [],
      };
      const candidates = [
        historicalMessage({
          ...item("u1", 1),
          ...prompt,
          messageId: MessageId.make("m1"),
          createdBy: "agent",
          creationSource: "mcp",
          text: "Starting the review.",
        })!,
        user(2, "Only edit the export."),
        user(3, "Do not publish it."),
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 4, "x".repeat(400))),
        historicalMessage({
          ...item("u204", 204),
          ...prompt,
          messageId: MessageId.make("m204"),
          scheduledTaskId: ScheduledTaskId.make("daily"),
          createdBy: "user",
          creationSource: "web",
          text: "Summarize the changes.",
        })!,
      ];
      const saved = decodeHandoff({
        ...handoff,
        history: { ...handoff.history, messages: candidates },
      });
      const selected = selectHistory({
        messages: saved.history!.messages,
        coverage: "runs 1-204",
        budget,
      });
      assert.isAbove(selected.omittedItems, 0);
      assert.includeMembers(conversationIds(selected.messages), [
        TurnItemId.make("u2"),
        TurnItemId.make("u3"),
      ]);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("reserves the first and last prompts of a thread with only automated ones", () => {
      const automated = (run: number, text: string) => ({
        ...user(run, text),
        automatedPrompt: true,
      });
      const first = automated(1, "Review the export.");
      const last = automated(2, "Check the tests too.");
      const candidates = [
        first,
        last,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(400))),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-202", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.includeMembers(selected.messages, [first, last]);
    });

    it("reserves an automated brief beside the only typed message", () => {
      const brief = (run: number) => ({
        ...user(run, "Migrate the export. Do not publish.\n" + "x".repeat(1_000)),
        automatedPrompt: true,
      });
      for (const prompts of [
        [brief(1), user(2, "continue")],
        [user(1, "continue"), brief(2)],
      ]) {
        const selected = selectHistory({
          messages: [
            ...prompts,
            ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(400))),
          ],
          coverage: "runs 1-202",
          budget,
        });
        assert.isAbove(selected.omittedItems, 0);
        assert.includeMembers(selected.messages, prompts);
        assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      }
    });

    it("reserves an automated brief before a reply that would crowd it out", () => {
      const brief = { ...user(1, "x".repeat(20_000)), automatedPrompt: true };
      const reply = assistant(2, "x".repeat(48_000));
      const selected = selectHistory({ messages: [brief, reply], coverage: "runs 1-2", budget });
      assert.deepEqual(selected.messages, [brief]);
    });

    it("reserves the user's goal and correction before a long reply or automated prompt", () => {
      const goal = user(1, "x".repeat(10_000));
      const correction = user(2, "Do not publish it.");
      const automated = { ...user(3, "x".repeat(55_000)), automatedPrompt: true };
      for (const last of [automated, assistant(2, "x".repeat(55_000))]) {
        const selected = selectHistory({
          messages: [goal, correction, last],
          coverage: "runs 1-3",
          budget,
        });
        assert.deepEqual(conversationIds(selected.messages), [goal.itemId, correction.itemId]);
        assert.deepEqual(selected.omittedItemIds, [last.itemId]);
      }
    });

    it("reserves the latest user slot for an instruction before a usage-limit resume", () => {
      const instruction = user(2, "Keep the public API unchanged.\n" + "x".repeat(1_000));
      const resume = { ...user(203, "Continue where you left off."), usageLimitResume: true };
      const candidates = [
        user(1, "Review the export"),
        instruction,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(400))),
        resume,
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-203", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, instruction);
      assert.include(selected.messages, resume);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("reserves the latest user slot for an instruction before a bare /compact", () => {
      const instruction = user(2, "Keep the public API unchanged.\n" + "x".repeat(1_000));
      const compact = user(203, "/compact");
      const candidates = [
        user(1, "Review the export"),
        instruction,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(400))),
        compact,
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-203", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, instruction);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("keeps the answer an unanswered message refers to, and the latest picked skill", () => {
      const skill = user(2, "/orchestrate Use the cheaper models for workers.");
      const answer = assistant(150, "1. First point\n" + "x".repeat(20_000));
      const question = user(151, "Do point 1.");
      const candidates = [
        user(1, "Review the export"),
        skill,
        ...Array.from({ length: 147 }, (_, i) => assistant(i + 3, "x".repeat(400))),
        answer,
        question,
        ...Array.from({ length: 150 }, (_, i) => turn(`s${i}`, 151, "assistant", "x".repeat(400))),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-151", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, question);
      assert.include(selected.messages, answer);
      assert.include(selected.messages, skill);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("keeps a correction when it and the proposal it revokes cannot both fit", () => {
      const goal = user(1, "Prepare a release");
      const plan: OrchestrationV2HistoricalMessage = {
        ...assistant(1, "Publish the packages".padEnd(36_000, "x")),
        kind: "proposed_plan",
      };
      const correction = user(2, "Do not publish".padEnd(33_000, "y"));
      const answer = assistant(2, "Understood");
      const latest = user(3, "Continue");
      const selected = selectHistory({
        messages: [goal, plan, correction, answer, latest],
        humanMessageIds: new Set([goal.itemId, correction.itemId, latest.itemId]),
        coverage: "runs 1-3",
        budget,
      });
      assert.deepEqual(selected.messages, [goal, correction, answer, latest]);
      assert.deepEqual(selected.omittedItemIds, [plan.itemId]);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("keeps recent failure evidence and results ahead of automated review traffic", () => {
      const goal = user(1, "Review the release");
      const reviews = Array.from({ length: 100 }, (_, i) =>
        historicalMessage({
          ...item(`review-${i}`, i + 2),
          type: "user_message",
          createdBy: "agent",
          creationSource: "mcp",
          messageId: MessageId.make(`review-${i}`),
          inputIntent: "turn_start",
          text: "Recheck the change".padEnd(1000, "x"),
          attachments: [],
        })!,
      );
      const result = assistant(102, "Signing succeeded".padEnd(4000, "r"));
      const status = assistant(103, "Checking the upload");
      const error = { ...assistant(104, "Upload rejected".padEnd(4000, "e")), kind: "error" };
      const retry = user(105, "Retry");
      const selected = selectHistory({
        messages: [goal, ...reviews, result, status, error, retry],
        humanMessageIds: new Set([goal.itemId, retry.itemId]),
        coverage: "review",
        budget,
      });
      assert.deepEqual(selected.messages.slice(-4), [result, status, error, retry]);
      assert.isAbove(selected.omittedItems, 0);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("fits an intervening correction in shared run headers without dropping recent history", () => {
      const goal = user(1, "Check the packages");
      const correction = user(2, "Keep the build private".padEnd(1500, "x"));
      const progress = Array.from({ length: 200 }, (_, i) =>
        turn(`progress-${i}`, 2, "assistant", "x".repeat(400)),
      );
      const latest = user(3, "Continue");
      const input = {
        messages: [goal, correction, ...progress, latest],
        coverage: "runs 1-3",
        budget,
      };
      const baseline = selectHistory(input);
      assert.notInclude(baseline.messages, correction);
      const prepared = selectHistory({
        ...input,
        humanMessageIds: new Set([goal.itemId, correction.itemId, latest.itemId]),
      });
      assert.deepEqual(prepared.messages, [goal, correction, ...baseline.messages.slice(1)]);
      assert.deepEqual(prepared.recoveredItemIds, [correction.itemId]);
      assert.isAtMost(historyCost(prepared.messages, prepared.context), budget);
      const replay = selectHistory({
        ...input,
        messages: prepared.messages,
        omittedItems: prepared.omittedItems,
        omittedItemIds: prepared.omittedItemIds,
        replayPreparedHistory: true,
      });
      assert.deepEqual(replay.messages, prepared.messages);
      assert.isAtMost(historyCost(replay.messages, replay.context), budget);
      const smaller = { ...input, messages: prepared.messages, budget: 16_000 };
      assert.deepEqual(
        selectHistory({ ...smaller, replayPreparedHistory: true }),
        selectHistory(smaller),
      );
    });

    it("does not recover an older smaller human instruction past a newer omitted one", () => {
      const goal = user(1, "Check the packages");
      const olderSmall = user(2, "Keep the older note".padEnd(400, "a"));
      const newerLarge = user(3, "Keep the newer note".padEnd(10_000, "b"));
      const progress = Array.from({ length: 200 }, (_, i) =>
        turn(`progress-${i}`, 3, "assistant", "x".repeat(400)),
      );
      const latest = user(4, "Continue");
      const selected = selectHistory({
        messages: [goal, olderSmall, newerLarge, ...progress, latest],
        humanMessageIds: new Set([
          goal.itemId,
          olderSmall.itemId,
          newerLarge.itemId,
          latest.itemId,
        ]),
        coverage: "runs 1-3",
        budget,
      });
      assert.notInclude(selected.messages, newerLarge);
      assert.notInclude(selected.messages, olderSmall);
      assert.deepEqual(selected.recoveredItemIds, []);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("classifies /compact before history drops its attachments", () => {
      const compact = (attachments: ReadonlyArray<ChatAttachment>) =>
        historicalMessage({
          ...item("u203", 203),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("m203"),
          inputIntent: "turn_start",
          text: "/compact",
          attachments,
        })!;
      const image: ChatAttachment = {
        type: "image",
        id: "image-1",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 10,
      };
      assert.isTrue(compact([]).compactionCommand);
      assert.isFalse(compact([image]).compactionCommand);
    });

    it("keeps the last file change when a later command and conversation fill the budget", () => {
      const paths = Array.from({ length: 24 }, (_, i) => `src/file${i}.ts`);
      const edit: OrchestrationV2HistoricalMessage = {
        ...assistant(2, `File change: ${paths.join(", ")}`),
        kind: "file_change",
      };
      const check = command(204, 1, "Tests passed");
      const candidates = [
        user(1, "Fix the export"),
        edit,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(200))),
        check,
        assistant(204, "Done"),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-204", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, edit);
      assert.include(selected.messages, check);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("keeps every plan ahead of capped command output, and the latest command outcome", () => {
      const candidates = [1, 2, 3, 4, 5, 6].flatMap((run) => [
        user(run, `Write plan ${run}, run the command, then reply DONE_${run}.`),
        assistant(run, `1. Plan ${run} starts here.\n` + "word ".repeat(1_800)),
        command(run, 1, "X".repeat(8_500)),
        turn(`done${run}`, run, "assistant", `DONE_${run}`),
      ]);
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-6", budget });
      const ids = selected.messages.map((m) => m.itemId);
      assert.deepEqual(conversationIds(selected.messages), conversationIds(candidates));
      assert.include(ids, TurnItemId.make("c6-1"));
    });
  });

  it("asks only selected messages for attached context and never drops a message for it", () => {
    const history = [
      message("item:old", "user", `Keep these constraints. ${"word ".repeat(400)}`),
      message("item:big", "assistant", "x".repeat(8_000)),
      message("item:new", "user", "Fix the comment."),
    ];
    const asked: Array<number> = [];
    const select = (
      attached: Record<number, { attachedComments: string; attachedExcerpts: string }>,
    ) =>
      selectHistory({
        messages: history,
        coverage: "coverage",
        budget: 4_096,
        attached: (index) => {
          asked.push(index);
          return attached[index];
        },
      });
    const baseline = selectHistory({ messages: history, coverage: "coverage", budget: 4_096 });
    assert.deepEqual(
      baseline.messages.map((item) => item.itemId),
      ["item:old", "item:new"],
    );

    const roomy = select({
      2: { attachedComments: "[Review comment c]\nrename", attachedExcerpts: "+a" },
    });
    assert.deepEqual(asked, [2, 0]);
    assert.deepEqual(roomy.messages, [
      history[0]!,
      { ...history[2]!, attachedComments: "[Review comment c]\nrename", attachedExcerpts: "+a" },
    ]);
    assert.include(
      renderHistory(roomy.messages, roomy.context),
      "Fix the comment.\n[Review comment c]\nrename\n+a",
    );
    assert.isAtMost(historyCost(roomy.messages, roomy.context), 4_096);

    // Comments on the older message come before the newer message's excerpt, and neither costs a message.
    const tight = select({
      0: { attachedComments: "old comment", attachedExcerpts: "y".repeat(4_000) },
      2: { attachedComments: "new comment", attachedExcerpts: "z".repeat(600) },
    });
    assert.deepEqual(tight.messages, [
      { ...history[0]!, attachedComments: "old comment" },
      { ...history[2]!, attachedComments: "new comment", attachedExcerpts: "z".repeat(600) },
    ]);
    assert.isAtMost(historyCost(tight.messages, tight.context), 4_096);

    const full = select({ 0: { attachedComments: "c".repeat(4_000), attachedExcerpts: "e" } });
    assert.deepEqual(full.messages, [history[0]!, history[2]!]);
    assert.equal(full.context, baseline.context);
  });

  it("keeps the user's comments and excerpts ahead of tool activity when history is over budget", () => {
    const comment = `[Review comment c]\ncomment:\n  ${"Please rename this to grandTotal73. ".repeat(10)}`;
    const history = [
      message("item:first", "user", "Build the cart."),
      ...Array.from({ length: 200 }, (_, index) => ({
        ...message(
          `item:tool-${index}`,
          "assistant",
          "Tool call: Read (arguments and result not included)",
        ),
        kind: "dynamic_tool",
      })),
      message("item:reply", "assistant", "Done."),
      message("item:new", "user", "Fix this."),
    ];
    const commented = { ...history.at(-1)!, attachedComments: comment };
    const select = (budget: number, messages: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
      selectHistory({
        messages: messages.map(({ attachedComments: _, attachedExcerpts: __, ...item }) => item),
        coverage: "coverage",
        budget,
        attached: (index) => {
          const { attachedComments, attachedExcerpts } = messages[index]!;
          return {
            ...(attachedComments === undefined ? {} : { attachedComments }),
            ...(attachedExcerpts === undefined ? {} : { attachedExcerpts }),
          };
        },
      });
    const excerpt = "[Terminal t zsh lines 1-200]\n" + "FAIL cart.test.ts\n".repeat(40);
    const prepared = select(8_192, [
      ...history.slice(0, -1),
      { ...commented, attachedExcerpts: excerpt },
    ]);
    assert.isAbove(prepared.omittedItems, 0);
    assert.deepEqual(prepared.messages.at(-1), { ...commented, attachedExcerpts: excerpt });
    assert.isAtMost(historyCost(prepared.messages, prepared.context), 8_192);
    // Delivery selects again from what preparation stored, under a smaller budget.
    const delivered = select(4_096, prepared.messages);
    assert.deepEqual(delivered.messages.at(-1), prepared.messages.at(-1));
    assert.isAtMost(historyCost(delivered.messages, delivered.context), 4_096);
  });

  it("points history recovery at the omitted items instead of a read from the thread's start", () => {
    const omitted = message("item:omitted", "assistant", "o".repeat(4_000));
    const selected = selectHistory({
      messages: [
        messages[0]!,
        omitted,
        ...Array.from({ length: 3 }, (_, i) => message(`item:recent-${i}`, "assistant", "recent")),
      ],
      coverage: handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 46 }, items: [] }),
      budget: 3_000,
    });
    assert.deepEqual(selected.omittedItemIds, [omitted.itemId]);
    assert.include(selected.context, omitted.itemId);
  });

  it("counts JSON escaping and UTF-8 bytes across many messages", () => {
    const candidates = Array.from({ length: 500 }, (_, i) =>
      message(`item:${i}`, i % 2 ? "assistant" : "user", '\u0000\\"🧪界'.repeat(15)),
    );
    for (const budget of [1_024, 4_000, 16_000]) {
      const selected = selectHistory({
        messages: candidates,
        coverage: "Retrieve omitted history",
        budget,
      });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      assert.isAbove(selected.omittedItems, 0);
    }
  });

  it("subtracts native usage, input, attachments, instructions and space for work", () => {
    const base = {
      tokenCap: 16_000,
      userText: "Continue",
      attachments: [],
      providerThread,
      nativeContextEstimate: 0,
      modelContextWindow: 32_000,
    };
    assert.isBelow(handoffBudget(base), 16_000);
    assert.isBelow(handoffBudget({ ...base, nativeContextEstimate: 8_000 }), handoffBudget(base));
    assert.equal(handoffBudget({ ...base, userText: "界".repeat(30_000) }), 0);
    assert.equal(
      handoffBudget({
        ...base,
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 23_000, maxTokens: 24_000 },
        },
      }),
      0,
    );
    for (const sizeBytes of [100_000, 10 * 1024 * 1024]) {
      const attachments = [
        {
          type: "image",
          id: "attachment",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes,
        },
      ];
      const withImage = handoffBudget({ ...base, attachments });
      assert.isAbove(withImage, 4_000);
      assert.isBelow(withImage, handoffBudget(base));
      assert.equal(handoffBudget({ ...base, attachments: [...attachments, ...attachments] }), 0);
      assert.equal(
        handoffBudget({
          ...base,
          tokenCap: 64_000,
          modelContextWindow: 1_000_000,
          userText: "x".repeat(70_000),
          attachments,
          providerThread: {
            ...providerThread,
            contextUsage: { usedTokens: 0, maxTokens: 1_000_000 },
          },
        }),
        64_000,
      );
    }
    assert.equal(handoffBudget({ ...base, tokenCap: 2_000 }), 8_000);
    // The work reserve never takes more than half of a small local window.
    for (const [modelContextWindow, nativeContextEstimate, expected] of [
      [8_192, 0, 4_086],
      [32_768, 0, 16_758],
      [131_072, 50_000, 48_294],
    ] as const) {
      assert.equal(
        handoffBudget({ ...base, tokenCap: 64_000, modelContextWindow, nativeContextEstimate }),
        expected,
      );
    }
  });

  it("keeps measured occupancy across a model change", () => {
    const previous = {
      usedTokens: 37_321,
      maxTokens: 258_400,
      autoCompactThreshold: 32_000,
    };
    assert.isNull(
      contextUsageForHandoff({
        sameNativeThread: false,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
    );
    assert.equal(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: true,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      previous,
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: { usedTokens: 30_000, maxTokens: 32_000, autoCompactThreshold: 31_000 },
        knownModelWindow: 1_000_000,
      }),
      { usedTokens: 30_000, maxTokens: 1_000_000 },
    );

    const preserved = contextUsageForHandoff({
      sameNativeThread: true,
      sameSelection: false,
      reuseTelemetry: false,
      previousUsage: previous,
    });
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [
          {
            type: "image",
            id: "screenshot-a",
            name: "a.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
          {
            type: "image",
            id: "screenshot-b",
            name: "b.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
        ],
        providerThread: { ...providerThread, contextUsage: preserved },
        nativeContextEstimate: 0,
        modelContextWindow: preserved?.maxTokens,
      }),
      64_000,
    );
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [],
        providerThread,
        nativeContextEstimate: 120_000,
      }),
      0,
    );
  });
});

describe("handoff delivery", () => {
  it.effect.each([{ native: true, label: "injected" }])(
    "records omitted recovery coverage separately from $label text",
    ({ native }) =>
      Effect.gen(function* () {
        const omittedBeforeDelivery = TurnItemId.make("item:omitted-during-preparation");
        const oversized = message("item:oversized", "user", "x".repeat(20_000));
        let durable: OrchestrationV2ContextHandoff = {
          ...handoff,
          history: {
            ...handoff.history!,
            messages: [...messages, oversized],
            omittedItems: 1,
            omittedItemIds: [omittedBeforeDelivery],
          },
        };
        const result = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: (value) => {
            assert.include(value.context, "omitted 2 items");
            assert.notInclude(
              value.messages.map((item) => item.itemId),
              oversized.itemId,
            );
            return Effect.succeed(native);
          },
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.equal(durable.delivery?.status, native ? "injected" : "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, native ? "injected" : "inline");
        assert.deepEqual(
          durable.delivery?.itemIds,
          messages.map((item) => item.itemId),
        );
        assert.deepEqual(durable.history?.omittedItemIds, [omittedBeforeDelivery]);
        assert.deepEqual(durable.delivery?.omittedItemIds, [oversized.itemId]);
        assert.deepEqual(decodeHandoff(durable).delivery, durable.delivery);
      }),
  );

  it.effect("stores each omitted item ID once per handoff record", () =>
    Effect.gen(function* () {
      const omitted = TurnItemId.make("item:omitted-during-preparation");
      const stored: Array<string> = [];
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: { ...handoff.history!, omittedItems: 1, omittedItemIds: [omitted] },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: (value) =>
          encodeJson(value).pipe(
            Effect.orDie,
            Effect.map((json) => {
              stored.push(json);
            }),
          ),
      });
      yield* result.delivered;
      assert.isNotEmpty(stored);
      for (const json of stored) assert.isAtMost(json.split(omitted).length - 1, 1);
    }),
  );

  const deliveredIds = (history: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
    Effect.gen(function* () {
      let delivered: ReadonlyArray<string> = [];
      yield* deliverContextHandoffs({
        handoffs: [{ ...handoff, history: { ...handoff.history!, messages: history } }],
        providerThread,
        budget: 49_142,
        alreadyDeliveredItemIds: new Set(),
        inject: (value) =>
          Effect.sync(() => {
            delivered = value.messages.map((item) => item.itemId);
            return true;
          }),
        persist: () => Effect.void,
      });
      return delivered;
    });
  const correction = message(
    "item:correction",
    "user",
    "Keep the public API unchanged.\n" + "x".repeat(1_000),
  );
  const assistants = (count: number, size: number) =>
    Array.from({ length: count }, (_, i) => message(`item:a${i}`, "assistant", "x".repeat(size)));

  it.effect("delivers the instruction before a bare /compact when delivery trims history", () =>
    Effect.gen(function* () {
      const delivered = yield* deliveredIds([
        message("item:request", "user", "Review the export"),
        correction,
        ...assistants(200, 400),
        { ...message("item:compact", "user", "/compact"), compactionCommand: true },
      ]);
      assert.include(delivered, correction.itemId);
    }),
  );

  it.effect("keeps an unclassified stored /compact as an instruction at delivery", () =>
    Effect.gen(function* () {
      const compact = message("item:compact", "user", "/compact");
      const delivered = yield* deliveredIds([
        message("item:request", "user", "Review the export"),
        correction,
        compact,
        ...assistants(100, 500),
      ]);
      assert.include(delivered, compact.itemId);
    }),
  );

  it.effect("persists successful injection before turn start and skips it on retry", () =>
    Effect.gen(function* () {
      let durable = handoff;
      const history: unknown[] = [];
      const statuses: string[] = [];
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: (value: ProviderAdapter.ProviderAdapterHistoricalContext) =>
          Effect.sync(() => {
            history.push(...historyResponseItems(value.messages, value.context));
            return true;
          }),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
            statuses.push(value.delivery!.status);
          }),
      };
      const first = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(first.context, "");
      assert.deepEqual(statuses, ["pending", "injected"]);
      assert.lengthOf(history, 3);
      const second = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(second.context, "");
      assert.lengthOf(history, 3);
    }),
  );

  it.effect(
    "uses the same selection on explicit native fallback, marking only accepted input",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const result = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.include(result.context, messages[0]!.text);
        assert.include(result.context, messages[1]!.text);
        assert.equal(durable.delivery?.status, "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect(
    "defers unsupported compaction history until a normal turn without marking delivery uncertain",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const persist = (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          });
        const compact = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          deferInline: true,
          inject: () => Effect.succeed(false),
          persist,
        });
        yield* compact.delivered;
        assert.equal(compact.context, "");
        assert.isUndefined((() => durable.delivery)());
        const next = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist,
        });
        assert.include(next.context, messages[0]!.text);
        yield* next.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect("does not redeliver after ambiguous injection failure", () =>
    Effect.gen(function* () {
      let durable = handoff;
      let calls = 0;
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: () =>
          Effect.sync(() => {
            calls++;
          }).pipe(Effect.andThen(Effect.fail("connection lost"))),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          }),
      };
      yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(Effect.result);
      assert.equal(durable.delivery?.status, "pending");
      const retry = yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(
        Effect.result,
      );
      assert.equal(retry._tag, "Failure");
      assert.equal(calls, 1);
    }),
  );

  it.effect("budgets multiple handoffs together and skips previously delivered items", () =>
    Effect.gen(function* () {
      const extra = {
        ...handoff,
        id: ContextHandoffId.make("handoff:two"),
        history: {
          ...handoff.history!,
          messages: [
            ...messages,
            message("item:three", "assistant", "Latest result"),
            { ...message("item:four", "user", "Continue"), runId: RunId.make("run:next") },
          ],
        },
      };
      let delivered: ReadonlyArray<unknown> = [];
      yield* deliverContextHandoffs({
        handoffs: [handoff, extra],
        providerThread,
        budget: 2_500,
        alreadyDeliveredItemIds: new Set(["item:one"]),
        inject: (value) =>
          Effect.sync(() => {
            delivered = historyResponseItems(value.messages, value.context);
            return true;
          }),
        persist: () => Effect.void,
      });
      const serialized = yield* encodeJson(delivered);
      assert.isAtMost(Buffer.byteLength(serialized), 2_500);
      assert.notInclude(serialized, "Preserve every line");
      assert.equal(serialized.split("Partial work").length - 1, 1);
      assert.include(serialized, "Latest result");
      assert.equal(serialized.split("run=run:source").length - 1, 1);
      assert.include(serialized, "item=item:three");
      assert.include(serialized, "run=run:next");
    }),
  );

  // https://github.com/pingdotgg/t3code/issues/48600
  it.effect("fits a short retry handoff into a large window that has not reached compaction", () =>
    Effect.gen(function* () {
      const resumed: OrchestrationV2ProviderThread = {
        ...providerThread,
        contextUsage: { usedTokens: 789_161, maxTokens: 1_000_000 },
      };
      const budget = handoffBudget({
        tokenCap: 16_000,
        userText: "Continue",
        attachments: [],
        providerThread: resumed,
        nativeContextEstimate: 0,
        modelContextWindow: 1_000_000,
      });
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread: resumed,
        budget,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Success");
    }),
  );

  it.effect("fails before delivery when even the coverage marker cannot fit", () =>
    Effect.gen(function* () {
      let calls = 0;
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread,
        budget: 0,
        alreadyDeliveredItemIds: new Set(),
        inject: () =>
          Effect.sync(() => {
            calls++;
            return true;
          }),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(calls, 0);
    }),
  );

  // regression: #48992 Antigravity ran `/teamwork` and `/goal` quoted in inline handoff history as user commands.
  it.effect("delivers stored attached context while it fits, with its slash commands quoted", () =>
    Effect.gen(function* () {
      const commented = {
        ...message("item:commented", "user", "Fix the comment."),
        attachedComments: "[Review comment c]\ncomment:\n  run /goal here",
        attachedExcerpts: `[Review comment c diff]\n${"+x\n".repeat(2_000)}`,
      };
      const deliver = (budget: number) =>
        deliverContextHandoffs({
          handoffs: [{ ...handoff, history: { ...handoff.history!, messages: [commented] } }],
          providerThread,
          budget,
          alreadyDeliveredItemIds: new Set(),
          persist: () => Effect.void,
        });
      const roomy = yield* deliver(16_000);
      assert.include(
        roomy.context,
        "Fix the comment.\n[Review comment c]\ncomment:\n  run /\u2060goal here",
      );
      assert.include(roomy.context, "[Review comment c diff]\n+x");
      const tight = yield* deliver(4_096);
      assert.include(tight.context, "run /\u2060goal here");
      assert.notInclude(tight.context, "[Review comment c diff]");
      assert.include(tight.context, "Selected 1 intact item; omitted 0 items.");
    }),
  );

  it.effect("keeps slash commands quoted in inline history from reading as commands", () =>
    Effect.gen(function* () {
      const line = "Goals /goal Swarms /swarm Agent teams /teamwork";
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: {
              ...handoff.history!,
              messages: [
                message("item:ask", "user", `Reply with exactly: ${line}`),
                message("item:reply", "assistant", `${line} DEL:\u007f.`),
              ],
            },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      });
      assert.include(result.context, "Agent teams");
      assert.notMatch(result.context, /(?:^|\s)\/(?:goal|swarm|teamwork)\b/u);
      // regression: #43474 a raw DEL broke the Claude thread it was handed to.
      assert.include(result.context, "DEL:␡.");
    }),
  );

  const runMessage = (
    id: string,
    run: number,
    role: "user" | "assistant",
    text: string,
  ): OrchestrationV2HistoricalMessage => ({
    itemId: TurnItemId.make(id),
    role,
    text,
    threadId,
    runId: RunId.make(`run:${run}`),
    providerThreadId: providerThread.id,
    status: "completed",
    kind: role === "user" ? "user_message" : "assistant_message",
  });

  const deliverSingle = (
    record: OrchestrationV2ContextHandoff,
    budget: number,
    alreadyDeliveredItemIds: ReadonlySet<string> = new Set(),
  ) =>
    Effect.gen(function* () {
      let durable = record;
      let deliveredIds: ReadonlyArray<TurnItemId> = [];
      yield* deliverContextHandoffs({
        handoffs: [record],
        providerThread,
        budget,
        alreadyDeliveredItemIds,
        inject: (value) =>
          Effect.sync(() => {
            deliveredIds = value.messages.map((item) => item.itemId);
            assert.isAtMost(historyCost(value.messages, value.context), budget);
            return true;
          }),
        persist: (value) =>
          Effect.sync(() => {
            durable = value;
          }),
      });
      return { deliveredIds, durable };
    });

  const preparePair = (
    candidates: ReadonlyArray<OrchestrationV2HistoricalMessage>,
    humanMessageIds: ReadonlySet<string>,
    coverage: string,
    prepBudget = handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP),
  ) => {
    const baseline = selectHistory({ messages: candidates, coverage, budget: prepBudget });
    const prepared = selectHistory({
      messages: candidates,
      humanMessageIds,
      coverage,
      budget: prepBudget,
    });
    const baselineHandoff: OrchestrationV2ContextHandoff = {
      ...handoff,
      history: {
        messages: baseline.messages,
        coverage,
        omittedItems: baseline.omittedItems,
        omittedItemIds: baseline.omittedItemIds,
      },
    };
    const preparedHandoff: OrchestrationV2ContextHandoff = {
      ...handoff,
      history: {
        messages: prepared.messages,
        coverage,
        omittedItems: prepared.omittedItems,
        omittedItemIds: prepared.omittedItemIds,
        ...(prepared.recoveredItemIds.length > 0
          ? { recoveredItemIds: prepared.recoveredItemIds }
          : {}),
      },
    };
    return { baseline, prepared, baselineHandoff, preparedHandoff };
  };

  it.effect(
    "never evicts main's delivered messages when the first or latest request was already delivered",
    () =>
      Effect.gen(function* () {
        const progress = Array.from({ length: 200 }, (_, i) =>
          runMessage(`progress-${i}`, 2, "assistant", "x".repeat(400)),
        );
        const cases = [
          {
            label: "first request already delivered",
            alreadyDelivered: TurnItemId.make("u1"),
            candidates: [
              runMessage("u1", 1, "user", "Check the packages"),
              runMessage("u2", 2, "user", "Keep the build private".padEnd(1_500, "x")),
              ...progress,
              runMessage("u3", 3, "user", "Continue"),
            ],
          },
          {
            label: "latest request already delivered",
            alreadyDelivered: TurnItemId.make("u3"),
            candidates: [
              runMessage("u1", 1, "user", "Check the packages"),
              runMessage("a1", 1, "assistant", "Earlier detail".padEnd(1_500, "a")),
              runMessage("u2", 2, "user", "Keep the build private".padEnd(1_500, "x")),
              ...progress,
              runMessage("u3", 3, "user", "Continue"),
            ],
          },
        ];
        const coverage = "runs 1-3";
        const wrappedCoverage = `Context handoff (full_thread_summary):\n${coverage}`;
        for (const testCase of cases) {
          const { prepared, baselineHandoff, preparedHandoff } = preparePair(
            testCase.candidates,
            new Set([TurnItemId.make("u1"), TurnItemId.make("u2"), TurnItemId.make("u3")]),
            coverage,
          );
          assert.deepEqual(prepared.recoveredItemIds, [TurnItemId.make("u2")], testCase.label);
          const alreadyDelivered = new Set<string>([testCase.alreadyDelivered]);
          const mainDelivered = yield* deliverSingle(baselineHandoff, 16_000, alreadyDelivered);
          const oldReplay = selectHistory({
            messages: prepared.messages.filter((item) => !alreadyDelivered.has(item.itemId)),
            replayPreparedHistory: true,
            coverage: wrappedCoverage,
            omittedItems: prepared.omittedItems,
            omittedItemIds: prepared.omittedItemIds,
            budget: 16_000,
          });
          const oldReplayIds = new Set(oldReplay.messages.map((item) => item.itemId));
          assert.isNotEmpty(
            mainDelivered.deliveredIds.filter((id) => !oldReplayIds.has(id)),
            testCase.label,
          );
          const actual = yield* deliverSingle(preparedHandoff, 16_000, alreadyDelivered);
          const actualIds = new Set(actual.deliveredIds);
          for (const id of mainDelivered.deliveredIds) {
            assert.isTrue(actualIds.has(id), `${testCase.label}: missing ${id}`);
          }
          assert.include(actual.durable.delivery?.omittedItemIds ?? [], TurnItemId.make("u2"));
        }
      }),
  );

  it.effect(
    "never evicts main's delivered messages via gap-filling under a smaller delivery budget",
    () =>
      Effect.gen(function* () {
        const goal = runMessage("u1", 1, "user", "Start");
        const older = Array.from({ length: 10 }, (_, i) =>
          runMessage(`old-${i}`, 2, "assistant", "o".repeat(250)),
        );
        const recovered = runMessage("uH", 3, "user", "Keep private".padEnd(3_600, "h"));
        const large = Array.from({ length: 5 }, (_, i) =>
          runMessage(`p-${i}`, 4, "assistant", "p".repeat(8_200)),
        );
        const tail = Array.from({ length: 65 }, (_, i) =>
          runMessage(`t-${i}`, 4, "assistant", "t".repeat(40)),
        );
        const latest = runMessage("uL", 5, "user", "Continue");
        const coverage = "runs 1-3";
        const { baseline, prepared, baselineHandoff, preparedHandoff } = preparePair(
          [goal, ...older, recovered, ...large, ...tail, latest],
          new Set([goal.itemId, recovered.itemId, latest.itemId]),
          coverage,
        );
        assert.notInclude(baseline.messages, recovered);
        assert.deepEqual(prepared.recoveredItemIds, [recovered.itemId]);
        const mainDelivered = yield* deliverSingle(baselineHandoff, 23_000);
        const oldReplay = selectHistory({
          messages: prepared.messages,
          replayPreparedHistory: true,
          coverage: `Context handoff (full_thread_summary):\n${coverage}`,
          omittedItems: prepared.omittedItems,
          omittedItemIds: prepared.omittedItemIds,
          budget: 23_000,
        });
        const oldReplayIds = new Set(oldReplay.messages.map((item) => item.itemId));
        assert.isNotEmpty(mainDelivered.deliveredIds.filter((id) => !oldReplayIds.has(id)));
        const actual = yield* deliverSingle(preparedHandoff, 23_000);
        const actualIds = new Set(actual.deliveredIds);
        for (const id of mainDelivered.deliveredIds) {
          assert.isTrue(actualIds.has(id), `missing ${id}`);
        }
        assert.include(actual.durable.delivery?.omittedItemIds ?? [], recovered.itemId);
      }),
  );

  it.effect(
    "never drops a boundary item when a recovered message crosses 99 to 100 items at 64,000 bytes",
    () =>
      Effect.gen(function* () {
        const budget = handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP);
        const coverage = "runs 1-3";
        const goal = runMessage("u1", 1, "user", "Start");
        const progress = Array.from({ length: 97 }, (_, i) =>
          runMessage(`p-${i}`, 3, "assistant", "p".repeat(i === 0 ? 6_996 : 350)),
        );
        const recovered = runMessage("uH", 2, "user", "Hold".padEnd(4_906, "h"));
        const latest = runMessage("uL", 4, "user", "Continue");
        const { baseline, prepared, baselineHandoff, preparedHandoff } = preparePair(
          [goal, recovered, ...progress, latest],
          new Set([goal.itemId, recovered.itemId, latest.itemId]),
          coverage,
          budget,
        );
        assert.lengthOf(baseline.messages, 99);
        assert.lengthOf(prepared.messages, 100);
        assert.deepEqual(prepared.recoveredItemIds, [recovered.itemId]);
        const mainDelivered = yield* deliverSingle(baselineHandoff, budget);
        assert.lengthOf(mainDelivered.deliveredIds, 99);
        const oldReplay = selectHistory({
          messages: prepared.messages,
          replayPreparedHistory: true,
          coverage: `Context handoff (full_thread_summary):\n${coverage}`,
          omittedItems: prepared.omittedItems,
          omittedItemIds: prepared.omittedItemIds,
          budget,
        });
        const oldReplayIds = new Set(oldReplay.messages.map((item) => item.itemId));
        assert.isNotEmpty(mainDelivered.deliveredIds.filter((id) => !oldReplayIds.has(id)));
        const actual = yield* deliverSingle(preparedHandoff, budget);
        const actualIds = new Set(actual.deliveredIds);
        for (const id of mainDelivered.deliveredIds) {
          assert.isTrue(actualIds.has(id), `missing ${id}`);
        }
        assert.include(actual.durable.delivery?.omittedItemIds ?? [], recovered.itemId);
      }),
  );

  it.effect(
    "keeps a later handoff's baseline copy in place when an earlier handoff only recovered it",
    () =>
      Effect.gen(function* () {
        const shared = runMessage("shared", 2, "user", "Keep this instruction");
        const firstProgress = Array.from({ length: 40 }, (_, i) =>
          runMessage(`first-${i}`, 2, "assistant", "a".repeat(200)),
        );
        const after = runMessage("after", 3, "assistant", "Latest output");
        const baselineFirst: OrchestrationV2ContextHandoff = {
          ...handoff,
          id: ContextHandoffId.make("handoff:first"),
          history: {
            messages: [runMessage("goal", 1, "user", "Start"), ...firstProgress],
            coverage: "runs 1-2",
            omittedItems: 1,
            omittedItemIds: [shared.itemId],
          },
        };
        const recoveredFirst: OrchestrationV2ContextHandoff = {
          ...handoff,
          id: ContextHandoffId.make("handoff:first"),
          history: {
            messages: [runMessage("goal", 1, "user", "Start"), shared, ...firstProgress],
            coverage: "runs 1-2",
            omittedItems: 0,
            omittedItemIds: [],
            recoveredItemIds: [shared.itemId],
          },
        };
        const second: OrchestrationV2ContextHandoff = {
          ...handoff,
          id: ContextHandoffId.make("handoff:second"),
          history: {
            messages: [shared, after],
            coverage: "runs 2-3",
            omittedItems: 0,
            omittedItemIds: [],
          },
        };
        const deliverBoth = (first: OrchestrationV2ContextHandoff) =>
          Effect.gen(function* () {
            let deliveredIds: ReadonlyArray<string> = [];
            yield* deliverContextHandoffs({
              handoffs: [first, second],
              providerThread,
              budget: 4_000,
              alreadyDeliveredItemIds: new Set(),
              inject: (value) =>
                Effect.sync(() => {
                  deliveredIds = value.messages.map((item) => item.itemId);
                  assert.isAtMost(historyCost(value.messages, value.context), 4_000);
                  return true;
                }),
              persist: () => Effect.void,
            });
            return deliveredIds;
          });
        assert.deepEqual(yield* deliverBoth(recoveredFirst), yield* deliverBoth(baselineFirst));
      }),
  );
  it("treats only usage reported before the latest /compact as stale", () => {
    const messageId = MessageId.make("msg:compact");
    const compaction = {
      providerThreadId: providerThread.id,
      status: "completed" as const,
      startedAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
      userMessageId: messageId,
    };
    const projection = {
      runs: [compaction],
      messages: [{ id: messageId, role: "user" as const, text: "/compact", attachments: [] }],
    };
    const since = (reportedAt: string) =>
      compactionSinceUsage(projection, providerThread.id, reportedAt);
    assert.strictEqual(since("2026-01-01T00:00:59.000Z"), compaction);
    // The compaction's own report, or one from a later run that never completed.
    assert.isUndefined(since("2026-01-01T00:01:01.000Z"));
  });
});
