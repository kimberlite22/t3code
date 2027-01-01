import { assert, describe, it } from "@effect/vitest";
import type { AgentReviewSettingsPatch } from "@t3tools/contracts/agentReview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const reviewer = (id: string, model = "review-model") => ({
  id,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
  focus: "",
});

const storyWith = (name: string, agentReview: AgentReviewSettingsPatch) =>
  Story.make({
    name,
    settings: {
      agentReview: {
        automatic: true,
        trigger: "every-turn",
        reviewers: [reviewer("a")],
        ...agentReview,
      },
    },
  });

/** The agent under review finishes its turn with `reply`. */
const replies = (thread: ReturnType<typeof Thread.ref>, reply: string) => [
  Story.emit(Provider.assistantMessage(thread, reply)),
  Story.emit(Provider.turnCompleted(thread)),
];

describe("Spec: Agent Reviews", () => {
  it.effect("sends findings back until the reviewer approves", () => {
    const worker = Thread.ref("review-loop");
    const [first, second] = [Thread.ref("review-loop-1"), Thread.ref("review-loop-2")];
    return storyWith("review-loop", { maxRounds: null })(
      Story.runningTurn(worker, "Add a cache"),
      replies(worker, "CACHE_ADDED"),

      Story.reviewer(worker, { as: first }),
      Story.turnStarts(first, /Add a cache[^]*CACHE_ADDED/, { model: "review-model" }),
      Story.runs(worker, ["completed"]),
      replies(first, "The cache never expires.\n\nVerdict: changes requested"),

      Story.turnStarts(worker, /The cache never expires/),
      Story.projection(worker, (p) => {
        const wake = p.messages.find((message) => message.id === p.runs[1]?.userMessageId);
        assert.equal(wake?.notification?.summary, "Review 1 asked for changes");
      }),
      replies(worker, "EXPIRY_ADDED"),

      Story.reviewer(worker, { as: second }),
      Story.turnStarts(second, /EXPIRY_ADDED[^]*The cache never expires/),
      replies(second, "Verdict: approved"),

      Story.runs(worker, ["completed", "completed"]),
      Story.projection(worker, (p) => {
        assert.deepEqual(
          p.subagents.map(({ title, review }) => [title, review?.round, review?.verdict]),
          [
            ["Review by review-model: changes requested", 1, "changes_requested"],
            ["Review 2 by review-model: approved", 2, "approved"],
          ],
        );
      }),
    );
  });

  it.effect("stops at the round limit after the agent's last fix", () => {
    const worker = Thread.ref("review-cap");
    const first = Thread.ref("review-cap-1");
    return storyWith("review-cap", { maxRounds: 1, checks: "Caches must expire." })(
      Story.runningTurn(worker, "Add a cache"),
      replies(worker, "CACHE_ADDED"),
      Story.reviewer(worker, { as: first }),
      Story.turnStarts(first),
      replies(first, "Verdict: changes requested"),
      Story.turnStarts(worker, /Caches must expire[^]*the last review/),
      replies(worker, "FIXED"),
      Story.runs(worker, ["completed", "completed"]),
      Story.projection(worker, (p) => assert.lengthOf(p.subagents, 1)),
    );
  });

  it.effect(
    "waits for every reviewer, and keeps findings from the agent when only reporting",
    () => {
      const worker = Thread.ref("review-report");
      const [slow, quick] = [Thread.ref("review-report-1"), Thread.ref("review-report-2")];
      const own = "test-model";
      const story = storyWith("review-report", {
        followUp: "report",
        reviewers: [reviewer("a"), reviewer("own", own), reviewer("b", "other-model")],
      });
      return story(
        Story.runningTurn(worker, "Add a cache"),
        replies(worker, "CACHE_ADDED"),
        Story.reviewer(worker, { as: quick }),
        Story.projection(worker, (p) =>
          // The agent's own model does not review it while another reviewer can.
          assert.deepEqual(
            p.subagents.map((task) => task.model),
            ["review-model", "other-model"],
          ),
        ),
        Story.call(Story.tag("quick", Provider.startTurn), { threadId: quick }),
        Story.succeed(Story.tag("quick", Provider.startTurn)),
        Story.emit(Provider.turnRunning(quick)),
        Story.reviewer(worker, { as: slow }),
        Story.turnStarts(slow),
        replies(quick, "Verdict: approved"),
        Story.shell(worker, (shell) => assert.isUndefined(shell.attention)),
        replies(slow, "It leaks.\n\nVerdict: changes requested"),
        Story.runs(worker, ["completed"]),
        Story.shell(worker, (shell) =>
          assert.match(shell.attention?.preview ?? "", /asked for changes/),
        ),
      );
    },
  );

  it.effect("gives later rounds to the same reviewer, or a new one once that is gone", () => {
    const worker = Thread.ref("review-same");
    const [own, other] = [Thread.ref("review-same-1"), Thread.ref("review-same-2")];
    return storyWith("review-same", { maxRounds: null, laterRounds: "continue" })(
      Story.runningTurn(worker, "Add a cache"),
      replies(worker, "CACHE_ADDED"),
      Story.reviewer(worker, { as: own }),
      Story.turnStarts(own),
      Story.when(
        Thread.submitOutput(own, {
          verdict: "changes_requested",
          summary: "",
          findings: [{ title: "Never expires", evidence: "No entry has a lifetime." }],
        }),
      ),
      Story.emit(Provider.turnCompleted(own)),
      Story.turnStarts(worker, /Never expires/),
      replies(worker, "EXPIRY_ADDED"),

      Story.turnStarts(own, /after your review[^]*EXPIRY_ADDED/),
      // Only words this time, which the first round's submitted verdict must not stand in for.
      replies(own, "It breaks add.\n\nVerdict: changes requested"),
      Story.projection(worker, (p) =>
        assert.deepEqual(
          p.subagents.map(({ childThreadId, review, result }) => [
            childThreadId === p.subagents[0]?.childThreadId,
            review?.round,
            /It breaks add/.test(result ?? ""),
          ]),
          [
            [true, 1, false],
            [true, 2, true],
          ],
        ),
      ),
      Story.turnStarts(worker, /It breaks add/),
      Story.when(Thread.delete(own)),
      Story.call(Provider.unloadThread, { threadId: own }),
      Story.succeed(Provider.unloadThread),
      replies(worker, "ADD_FIXED"),

      Story.reviewer(worker, { as: other }),
      Story.turnStarts(other, /Review the finished work[^]*It breaks add/),
      replies(other, "Verdict: approved"),
      Story.runs(worker, ["completed", "completed", "completed"]),
      Story.projection(worker, (p) => {
        const last = p.subagents.at(-1);
        assert.deepEqual([last?.review?.round, last?.review?.verdict], [3, "approved"]);
      }),
    );
  });

  it.effect(
    "checks every stop against a thread's own checks and round limit, starting with the last one",
    () => {
      const worker = Thread.ref("review-rules");
      const [first, second] = [Thread.ref("review-rules-1"), Thread.ref("review-rules-2")];
      const third = Thread.ref("review-rules-3");
      return storyWith("review-rules", {
        automatic: false,
        trigger: "changes",
        maxRounds: 1,
        checks: "Be brief.",
      })(
        Story.runningTurn(worker, "Publish it"),
        replies(worker, "SHOULD_I_TAG_IT?"),
        Story.runs(worker, ["completed"]),
        Story.projection(worker, (p) => assert.lengthOf(p.subagents, 0)),

        Story.autoReview(worker, { checks: "Never ask to publish." }),
        Story.reviewer(worker, { as: first }),
        Story.turnStarts(first, /Never ask to publish[^]*SHOULD_I_TAG_IT[^]*Be brief/),

        // The running review does not know these, so the same work is checked once more.
        Story.autoReview(worker, { checks: "Never ask to tag.", maxRounds: null }),
        Story.advance("1 second"),
        replies(first, "Verdict: approved"),
        Story.reviewer(worker, { as: second }),
        Story.turnStarts(second, /Never ask to tag[^]*SHOULD_I_TAG_IT/),
        replies(second, "It asked.\n\nVerdict: changes requested"),

        Story.turnStarts(worker, /It asked[^]*Never ask to tag/),
        Story.advance("1 second"),
        replies(worker, "TAGGED"),
        Story.reviewer(worker, { as: third }),
        Story.turnStarts(third, /TAGGED/),
        replies(third, "Verdict: approved"),
        Story.runs(worker, ["completed", "completed"]),
        Story.projection(worker, (p) => {
          assert.deepEqual(p.subagents.map(({ review }) => review?.round).toSorted(), [1, 1, 2]);
          assert.equal(p.thread.agentReview?.checks, "Never ask to tag.");
        }),

        Story.when(Thread.reviewsOff(worker)),
        Story.projection(worker, (p) => assert.deepEqual(p.thread.agentReview, { mode: "off" })),
      );
    },
  );

  it.effect("reviews once with rules and rounds of its own, which the thread doesn't keep", () => {
    const worker = Thread.ref("review-once");
    const [first, second] = [Thread.ref("review-once-1"), Thread.ref("review-once-2")];
    return storyWith("review-once", { automatic: false, trigger: "changes", maxRounds: 1 })(
      Story.runningTurn(worker, "Publish it"),
      Story.reviewOnce(worker, { checks: "Never ask to publish.", maxRounds: 2 }),
      replies(worker, "SHOULD_I_TAG_IT?"),
      Story.reviewer(worker, { as: first }),
      Story.turnStarts(first, /Never ask to publish[^]*SHOULD_I_TAG_IT/),
      replies(first, "It asked.\n\nVerdict: changes requested"),
      Story.turnStarts(worker, /It asked[^]*Never ask to publish/),
      Story.advance("1 second"),
      replies(worker, "TAGGED"),
      Story.reviewer(worker, { as: second }),
      Story.turnStarts(second, /Never ask to publish[^]*TAGGED/),
      replies(second, "Verdict: approved"),

      Story.when(Thread.send(worker, "Add tests")),
      Story.turnStarts(worker, "Add tests"),
      replies(worker, "TESTS_ADDED"),
      Story.runs(worker, ["completed", "completed", "completed"]),
      Story.projection(worker, (p) => {
        assert.deepEqual(p.subagents.map(({ review }) => review?.round).toSorted(), [1, 2]);
        assert.isUndefined(p.thread.agentReview);
      }),
    );
  });

  it.effect("reviews with a newly picked model while the agent keeps its own", () => {
    const worker = Thread.ref("review-pick");
    const [first, second] = [Thread.ref("review-pick-1"), Thread.ref("review-pick-2")];
    const pick = (model: string) => ({ instanceId: ProviderInstanceId.make("codex"), model });
    return storyWith("review-pick", { automatic: false })(
      Story.runningTurn(worker, "Add a cache"),
      replies(worker, "CACHE_ADDED"),
      Story.autoReview(worker, {}),
      Story.reviewer(worker, { as: first }),
      Story.turnStarts(first, /CACHE_ADDED/, { model: "review-model" }),
      replies(first, "Verdict: approved"),

      Story.advance("1 second"),
      Story.when(Thread.setModel(worker, pick("picked-model"))),
      Story.autoReview(worker, {}),
      Story.reviewer(worker, { as: second }),
      Story.turnStarts(second, /CACHE_ADDED/, { model: "picked-model" }),
      replies(second, "It leaks.\n\nVerdict: changes requested"),
      Story.turnStarts(worker, /It leaks/, { model: "test-model" }),
      Story.projection(worker, (p) => {
        assert.equal(p.thread.modelSelection.model, "test-model");
        assert.deepEqual(p.thread.agentReview, { mode: "on", reviewer: pick("picked-model") });
      }),
    );
  });

  it.effect("leaves a stopped review alone and starts over with the user's next turn", () => {
    const worker = Thread.ref("review-stop");
    const [first, second] = [Thread.ref("review-stop-1"), Thread.ref("review-stop-2")];
    return storyWith("review-stop", {})(
      Story.runningTurn(worker, "Add a cache"),
      replies(worker, "CACHE_ADDED"),
      Story.reviewer(worker, { as: first }),
      Story.turnStarts(first),
      Story.when(Thread.stop(first)),
      Story.turnInterrupts(first),
      Story.runs(worker, ["completed"]),
      Story.shell(worker, (shell) => assert.isUndefined(shell.attention)),
      Story.when(Thread.send(worker, "Add tests")),
      Story.turnStarts(worker, "Add tests"),
      replies(worker, "TESTS_ADDED"),
      Story.reviewer(worker, { as: second }),
      Story.turnStarts(second, /Add tests/),
      replies(second, "Verdict: approved"),
      Story.projection(worker, (p) => assert.equal(p.subagents[1]?.review?.round, 1)),
    );
  });
});
