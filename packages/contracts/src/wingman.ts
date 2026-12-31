import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { PositiveInt, ThreadId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * What happens when the agent is still off course after a correction. `restart`: it is stopped and
 * a fresh one goes on from a handover. `notify`: it is corrected again and the user is told.
 */
export const WingmanWhenStuck = Schema.Literals(["restart", "notify"]);
export type WingmanWhenStuck = typeof WingmanWhenStuck.Type;

/** What counts as off course, until the user writes their own. */
export const DEFAULT_WINGMAN_CHECKS = [
  "## How you know it is off course",
  "- It works on something that goes against something the user said, or lost sight of part of the request.",
  "- It keeps repeating what already failed, goes back and forth, or hangs on a step that should have ended long ago.",
  "",
  "But only if going on like this would waste a lot of the user's time or do something they would have to undo.",
  "",
  "## How you know it is not off course",
  "- It is slow, or waits for a build, tests or another agent.",
  "- It takes a detour the work needs, touches up its own work for a while, or learns from failed attempts.",
  "- It is only about details of how it works, or something it can still put right on its own.",
  "- You are not sure. You look again later, and disturbing an agent that is fine costs more than waiting.",
  "- Anything else that is not in the list above.",
].join("\n");

export const WingmanSettings = Schema.Struct({
  automatic: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  everyMinutes: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(20))),
  /** Each look is an agent of its own that reads the thread, instead of one answer from an outline. */
  agent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Null uses the text generation model. */
  modelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  whenStuck: WingmanWhenStuck.pipe(Schema.withDecodingDefault(Effect.succeed("restart" as const))),
  /** Replaces {@link DEFAULT_WINGMAN_CHECKS}. Empty uses it, so a saved copy cannot go stale. */
  checks: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type WingmanSettings = typeof WingmanSettings.Type;

export const DEFAULT_WINGMAN_SETTINGS: WingmanSettings = Schema.decodeSync(WingmanSettings)({});

export const WingmanSettingsPatch = Schema.Struct({
  automatic: Schema.optionalKey(Schema.Boolean),
  everyMinutes: Schema.optionalKey(PositiveInt),
  agent: Schema.optionalKey(Schema.Boolean),
  modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  whenStuck: Schema.optionalKey(WingmanWhenStuck),
  checks: Schema.optionalKey(TrimmedString),
} satisfies Record<keyof WingmanSettings, unknown>);
export type WingmanSettingsPatch = typeof WingmanSettingsPatch.Type;

const setupFields = {
  everyMinutes: Schema.optionalKey(PositiveInt),
  agent: Schema.optionalKey(Schema.Boolean),
  /** What the user wants watched, on top of the checks in settings. */
  checks: Schema.optionalKey(TrimmedNonEmptyString),
  /** Watches instead of the model in settings. */
  model: Schema.optionalKey(ModelSelection),
};

/** How to watch when it differs from settings. */
export const WingmanSetup = Schema.Struct(setupFields);
export type WingmanSetup = typeof WingmanSetup.Type;

/** A thread's own Wingman setup. `mode` overrides `automatic`. */
export const WingmanThread = Schema.Struct({
  mode: Schema.Literals(["on", "off"]),
  ...setupFields,
});
export type WingmanThread = typeof WingmanThread.Type;

export const WingmanVerdict = Schema.Literals(["on_track", "drifted", "stuck"]);
export type WingmanVerdict = typeof WingmanVerdict.Type;

/** A look by an agent, as the task the thread lists. Its result is the summary. */
export const WingmanLookTask = Schema.Struct({
  verdict: Schema.optional(WingmanVerdict),
  /** What it wants the working agent told. */
  message: Schema.optional(Schema.String),
});
export type WingmanLookTask = typeof WingmanLookTask.Type;

export const WingmanLookInput = Schema.Struct({
  threadId: ThreadId,
  /** Also turns Wingman on for the thread with this setup. Then an idle thread is fine. */
  keepOn: Schema.optional(WingmanSetup),
  /** Only this look uses it, on top of the thread's own setup. */
  once: Schema.optional(WingmanSetup),
  /**
   * With `keepOn` or `once`, the model picked in the composer and not saved on the thread yet. When
   * it is not the agent's, it becomes Wingman and the agent keeps its own.
   */
  picked: Schema.optional(ModelSelection),
});
export type WingmanLookInput = typeof WingmanLookInput.Type;

export const WingmanLookResult = Schema.Struct({
  /** False while the agent is not working: looks start with its next turn. */
  looking: Schema.Boolean,
  everyMinutes: PositiveInt,
  /** The composer's pick became Wingman, so the thread is back on `agent`. */
  picked: Schema.optional(Schema.Struct({ name: TrimmedNonEmptyString, agent: ModelSelection })),
});
export type WingmanLookResult = typeof WingmanLookResult.Type;

export class WingmanLookError extends Schema.TaggedError<WingmanLookError>()("WingmanLookError", {
  threadId: ThreadId,
  reason: Schema.Literals([
    "not-working",
    "already-looking",
    "model-unsupported",
    "unsupported",
    "failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-working":
        return "The agent is not working right now, so there is nothing to look at.";
      case "already-looking":
        return "Wingman is already looking at the agent.";
      case "model-unsupported":
        return "This model can only be Wingman as an agent. Add agent:true to the command, or pick another model first.";
      case "unsupported":
        return "Wingman cannot watch this thread. Use it in the parent thread instead.";
      case "failed":
        return "Wingman could not start.";
    }
  }
}
