import { assert, describe, it } from "@effect/vitest";
import type { WingmanSettingsPatch, WingmanVerdict } from "@t3tools/contracts/wingman";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

interface Look {
  readonly verdict: WingmanVerdict;
  readonly summary?: string;
  readonly message?: string;
  readonly takes?: Duration.Input;
}

/** Wingman answers each look with the next of `looks`, and `prompts` collects what it was asked. */
const storyWith = (
  name: string,
  looks: ReadonlyArray<Look>,
  prompts: Array<string>,
  wingman: WingmanSettingsPatch = { automatic: true },
) =>
  Story.make({
    name,
    settings: { wingman },
    textGeneration: {
      generateWingmanLook: ({ prompt }) =>
        Effect.suspend(() => {
          const look = looks[prompts.length];
          prompts.push(prompt);
          assert.isDefined(look, "an unexpected look");
          const { takes = 0, verdict, summary = "", message = "" } = look;
          return Effect.succeed({ verdict, summary, message }).pipe(Effect.delay(takes));
        }),
    },
  });

const wingmanRows = (items: ReadonlyArray<{ readonly type: string }>) =>
  items.flatMap((item) =>
    item.type === "notification" && "summary" in item ? [item.summary as string] : [],
  );

describe("Spec: Wingman", () => {
  it.effect("looks on schedule and leaves an agent on track alone", () => {
    const worker = Thread.ref("wingman-fine");
    const prompts: Array<string> = [];
    return storyWith(
      "wingman-fine",
      [{ verdict: "on_track", summary: "Writing the cache." }],
      prompts,
    )(
      Story.runningTurn(worker, "Add a cache"),
      Story.advance("19 minutes"),
      Story.projection(worker, (p) => {
        assert.lengthOf(prompts, 0);
        assert.lengthOf(p.runs, 1);
      }),
      Story.advance("2 minutes"),
      Story.projection(worker, (p) => {
        assert.lengthOf(prompts, 1);
        assert.match(prompts[0] ?? "", /Add a cache/);
        assert.deepEqual(wingmanRows(p.turnItems), ["Wingman: on track. Writing the cache."]);
      }),
      Story.emit(Provider.assistantMessage(worker, "DONE")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.advance("1 hour"),
      Story.runs(worker, ["completed"]),
    );
  });

  it.effect("looks once with rules of its own and doesn't stay", () => {
    const worker = Thread.ref("wingman-once");
    const prompts: Array<string> = [];
    return storyWith("wingman-once", [{ verdict: "on_track" }], prompts, {})(
      Story.runningTurn(worker, "Add a cache"),
      Story.wingmanOnce(worker, { checks: "Never touch the logger." }),
      Story.advance("1 hour"),
      Story.projection(worker, (p) => {
        assert.lengthOf(prompts, 1);
        assert.match(prompts[0] ?? "", /Never touch the logger/);
        assert.isUndefined(p.thread.wingman);
      }),
    );
  });

  it.effect("corrects a drifting agent once, then starts it again with a clean context", () => {
    const worker = Thread.ref("wingman-stuck");
    const prompts: Array<string> = [];
    return storyWith(
      "wingman-stuck",
      [
        {
          verdict: "drifted",
          summary: "Rewrites the logger.",
          message: "You were asked for a cache.",
        },
        {
          verdict: "stuck",
          summary: "Still on the logger.",
          message: "The cache has no code yet.",
        },
        { verdict: "on_track", summary: "Writing the cache." },
      ],
      prompts,
    )(
      Story.runningTurn(worker, "Add a cache"),
      Story.when(Thread.queue(worker, "Then document it")),
      Story.advance("20 minutes"),
      Story.call(Provider.steerTurn, { threadId: worker, text: /You were asked for a cache/ }),
      Story.succeed(Provider.steerTurn),
      Story.shell(worker, (shell) => assert.isUndefined(shell.attention)),

      Story.advance("5 minutes"),
      Story.turnInterrupts(worker),
      Story.turnStarts(worker, /Add a cache[^]*The cache has no code yet/),
      Story.projection(worker, (p) => {
        assert.match(prompts[1] ?? "", /You were asked for a cache/);
        // The restart goes before what the user queued, and that stays queued.
        assert.deepEqual(
          p.runs.map(({ status, freshContext }) => [status, freshContext === true]),
          [
            ["interrupted", false],
            ["queued", false],
            ["running", true],
          ],
        );
      }),
      Story.shell(worker, (shell) =>
        assert.match(shell.attention?.preview ?? "", /started it again/),
      ),

      Story.advance("20 minutes"),
      Story.projection(worker, () => {
        assert.match(prompts[2] ?? "", /Add a cache[^]*The cache has no code yet/);
        assert.notMatch(prompts[2] ?? "", /Then document it/);
      }),
    );
  });

  it.effect("replaces an agent that ignores the stop", () => {
    const worker = Thread.ref("wingman-hung");
    const off = { verdict: "stuck", message: "Nothing moves." } as const;
    return storyWith("wingman-hung", [off, off], [])(
      Story.runningTurn(worker, "Add a cache"),
      Story.advance("20 minutes"),
      Story.call(Provider.steerTurn, { threadId: worker }),
      Story.succeed(Provider.steerTurn),
      Story.advance("5 minutes"),
      Story.call(Provider.interruptTurn, { threadId: worker }),
      Story.fail(
        Provider.interruptTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
            driver: call.driver,
            providerThreadId: call.providerThreadId,
            providerTurnId: call.providerTurnId,
            timeoutMs: 10_000,
          }),
      ),
      Story.runs(worker, ["running", "queued"]),
      Story.advance("1 minute"),
      Story.turnStarts(worker, /Nothing moves/),
      Story.runs(worker, ["interrupted", "running"]),
    );
  });

  it.effect("only corrects and tells the user when restarts are off", () => {
    const worker = Thread.ref("wingman-notify");
    const off = {
      verdict: "drifted",
      summary: "On the logger.",
      message: "Come back.",
    } as const;
    return storyWith("wingman-notify", [off, off], [], { automatic: true, whenStuck: "notify" })(
      Story.runningTurn(worker, "Add a cache"),
      Story.advance("20 minutes"),
      Story.call(Provider.steerTurn, { threadId: worker }),
      Story.succeed(Provider.steerTurn),
      Story.advance("5 minutes"),
      Story.call(Provider.steerTurn, { threadId: worker, text: /Come back/ }),
      Story.succeed(Provider.steerTurn),
      Story.shell(worker, (shell) =>
        assert.match(shell.attention?.preview ?? "", /still off course/),
      ),
      Story.runs(worker, ["running"]),
    );
  });

  it.effect("drops a correction that comes after the turn ended", () => {
    const worker = Thread.ref("wingman-late");
    const prompts: Array<string> = [];
    return storyWith(
      "wingman-late",
      [{ verdict: "drifted", message: "Come back.", takes: "2 minutes" }],
      prompts,
      { automatic: false },
    )(
      Story.runningTurn(worker, "Add a cache"),
      Story.advance("1 hour"),
      Story.wingman(worker, { checks: "Never touch the logger." }),
      Story.projection(worker, () => assert.match(prompts[0] ?? "", /Never touch the logger/)),
      Story.emit(Provider.assistantMessage(worker, "DONE")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.advance("2 minutes"),
      Story.runs(worker, ["completed"]),
      Story.projection(worker, (p) => assert.deepEqual(wingmanRows(p.turnItems), [])),
    );
  });

  it.effect("looks as an agent, whose answers only Wingman gets", () => {
    const worker = Thread.ref("wingman-agent");
    const [first, second] = [Thread.ref("wingman-agent-1"), Thread.ref("wingman-agent-2")];
    return storyWith("wingman-agent", [], [], { automatic: true, agent: true })(
      Story.runningTurn(worker, "Add a cache"),
      Story.advance("20 minutes"),
      Story.reviewer(worker, { as: first }),
      Story.turnStarts(first, /Add a cache[^]*t3_thread_read[^]*wingman-agent/),
      Story.when(
        Thread.submitOutput(first, {
          verdict: "drifted",
          summary: "Rewrites the logger.",
          message: "You were asked for a cache.",
        }),
      ),
      Story.emit(Provider.turnCompleted(first)),
      Story.call(Provider.steerTurn, { threadId: worker, text: /You were asked for a cache/ }),
      Story.succeed(Provider.steerTurn),
      Story.runs(worker, ["running"]),

      Story.advance("5 minutes"),
      Story.reviewer(worker, { as: second }),
      Story.turnStarts(second, /You were asked for a cache/),
      Story.emit(
        Provider.assistantMessage(
          second,
          '{"verdict":"stuck","summary":"Still on the logger.","message":"The cache has no code yet."}',
        ),
      ),
      Story.emit(Provider.turnCompleted(second)),
      Story.turnInterrupts(worker),
      Story.turnStarts(worker, /Add a cache[^]*The cache has no code yet/),
      Story.runs(worker, ["interrupted", "running"]),
      Story.projection(worker, (p) =>
        assert.deepEqual(
          p.subagents.map(({ wingman, result }) => [wingman?.verdict, result]),
          [
            ["drifted", "Rewrites the logger."],
            ["stuck", "Still on the logger."],
          ],
        ),
      ),
    );
  });

  it.effect("stops its agent when the turn it looks at ends", () => {
    const worker = Thread.ref("wingman-agent-late");
    const look = Thread.ref("wingman-agent-late-1");
    return storyWith("wingman-agent-late", [], [], { automatic: false })(
      Story.runningTurn(worker, "Add a cache"),
      Story.wingman(worker, { agent: true }),
      Story.reviewer(worker, { as: look }),
      Story.turnStarts(look),
      Story.emit(Provider.assistantMessage(worker, "DONE")),
      Story.emit(Provider.turnCompleted(worker)),
      Story.turnInterrupts(look),
      Story.runs(worker, ["completed"]),
      Story.projection(worker, (p) => assert.deepEqual(wingmanRows(p.turnItems), [])),
    );
  });
});
