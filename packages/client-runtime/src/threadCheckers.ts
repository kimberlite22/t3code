import type {
  AgentReviewStartInput,
  AgentReviewStartResult,
  AgentReviewThread,
} from "@t3tools/contracts/agentReview";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type {
  WingmanLookInput,
  WingmanLookResult,
  WingmanThread,
} from "@t3tools/contracts/wingman";
import {
  parseCheckerCommand,
  type ThreadChecker,
  type ThreadCheckerRequest,
  type ThreadCheckerSetup,
} from "@t3tools/shared/composerTrigger";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { commandProblem } from "./composerCommandHelp.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

export type { ThreadChecker, ThreadCheckerRequest };

/** A thread's own switch for a checker. */
export type ThreadCheckerChoice = "settings" | "on" | "off";
type CheckerAction = "now" | ThreadCheckerChoice | "customize";
export interface ThreadCheckerAction {
  readonly checker: ThreadChecker;
  readonly action: CheckerAction;
}

export const CHECKERS = ["review", "wingman"] as const satisfies ReadonlyArray<ThreadChecker>;
const ACTIONS = ["now", "settings", "on", "off", "customize"] as const;

interface CheckerTexts {
  readonly menu: string | Msg;
  readonly now: string | Msg;
  readonly on: string | Msg;
  readonly off: string | Msg;
  readonly notTurnedOn: string;
  readonly notChanged: string;
  readonly notStarted: string;
  readonly customize: string;
  /** What someone types in one line, because a phone's prompt has one field. */
  readonly customizeHint: string;
}

export const CHECKER_TEXTS: Record<ThreadChecker, CheckerTexts> = {
  review: {
    menu: msg({ context: "submenu, reviews of a thread's work" })`Reviews`,
    now: msg("Review now"),
    on: msg({ context: "review this thread's work automatically" })`Always`,
    off: msg({ context: "never review this thread automatically" })`Never`,
    notTurnedOn: msg("Reviews not turned on"),
    notChanged: msg("Failed to change reviews"),
    notStarted: msg("Review not started"),
    customize: msg("Reviews for this thread"),
    customizeHint: msg("Rounds, 0 for no limit, then your custom checks"),
  },
  wingman: {
    menu: "Wingman",
    now: msg({ context: "have Wingman look at the working agent" })`Look now`,
    on: msg({ context: "Wingman always watches this thread" })`Always`,
    off: msg({ context: "Wingman never watches this thread" })`Never`,
    notTurnedOn: msg("Wingman not turned on"),
    notChanged: msg("Failed to change Wingman"),
    notStarted: msg("Wingman did not look"),
    customize: msg("Wingman for this thread"),
    customizeHint: msg(
      "t with an agent or f without, minutes between looks, then what to watch for",
    ),
  },
};

export const CHECKER_COMMAND_UNAVAILABLE = msg(
  "Send it on its own, without attachments, in a thread that has started.",
);

const OFFERED: ReadonlyArray<ReadonlyArray<ThreadChecker>> = [
  [],
  ["review"],
  ["wingman"],
  CHECKERS,
];

/** The checkers a machine has. Equal answers are the same array. */
export const environmentCheckers = (
  capabilities: Pick<ExecutionEnvironmentCapabilities, "agentReview" | "wingman"> | undefined,
): ReadonlyArray<ThreadChecker> =>
  OFFERED[(capabilities?.agentReview === true ? 1 : 0) + (capabilities?.wingman === true ? 2 : 0)]!;

/** Matches the threads the server checks: a subagent's work is checked with its parent's. */
const canCheckThread = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "workflowRun">,
): boolean =>
  thread.lineage.relationshipToParent !== "subagent" &&
  thread.lineage.sideChat !== true &&
  thread.workflowRun === undefined;

type CheckedThread = Pick<EnvironmentThreadShell, "agentReview" | "wingman">;

/** The offered checkers that can check this thread by itself. */
export const threadCheckers = (
  thread: Pick<EnvironmentThreadShell, "source">,
  offered: ReadonlyArray<ThreadChecker>,
): ReadonlyArray<ThreadChecker> => (canCheckThread(thread.source) ? offered : OFFERED[0]!);

const setupOf = (thread: CheckedThread, checker: ThreadChecker) =>
  checker === "review" ? thread.agentReview : thread.wingman;

/** A submenu per checker. A chosen id goes to {@link threadCheckerActionOf}. */
export const threadCheckerMenus = (
  thread: CheckedThread,
  checkers: ReadonlyArray<ThreadChecker>,
  resolve: M = mSource,
) =>
  checkers.map((checker) => {
    const texts = CHECKER_TEXTS[checker];
    const current: ThreadCheckerChoice = setupOf(thread, checker)?.mode ?? "settings";
    const titles: Record<CheckerAction, string | Msg> = {
      now: texts.now,
      settings: msg("Follow settings"),
      on: texts.on,
      off: texts.off,
      customize: msg("Customize…"),
    };
    return {
      id: checker,
      title: resolve(texts.menu),
      items: ACTIONS.map((action) => ({
        id: `${checker}:${action}` as const,
        title: resolve(titles[action]),
        on: action === current,
        /** False for an item that does something instead of picking a state. */
        choice: action !== "now" && action !== "customize",
      })),
    };
  });

export type ThreadCheckerItemId = `${ThreadChecker}:${CheckerAction}`;

export const threadCheckerActionOf = (id: string): ThreadCheckerAction | null => {
  for (const checker of CHECKERS) {
    const action = ACTIONS.find((candidate) => id === `${checker}:${candidate}`);
    if (action !== undefined) return { checker, action };
  }
  return null;
};

/** The setup a command leaves a thread with. What the command doesn't say stays as it was. */
export function checkerSetupFor(
  command: ThreadCheckerRequest,
  thread: CheckedThread | undefined,
): ThreadCheckerRequest {
  if (!("setup" in command)) return command;
  const merged = <Setup extends { readonly mode: "on" | "off" }>(
    setup: Setup,
    current: Setup | undefined,
  ): Setup => (setup.mode === "on" && current?.mode === "on" ? { ...current, ...setup } : setup);
  return command.checker === "review"
    ? { ...command, setup: merged(command.setup, thread?.agentReview) }
    : { ...command, setup: merged(command.setup, thread?.wingman) };
}

/** A thread's setup the way someone types it after the command. */
export const checkerArguments = (checker: ThreadChecker, thread: CheckedThread): string => {
  const number =
    checker === "review"
      ? thread.agentReview?.maxRounds === undefined
        ? undefined
        : (thread.agentReview.maxRounds ?? 0)
      : thread.wingman?.everyMinutes;
  const agent = checker === "review" ? undefined : thread.wingman?.agent;
  const checks = setupOf(thread, checker)?.checks;
  return [
    ...(agent === undefined ? [] : [agent ? "t" : "f"]),
    ...(number === undefined ? [] : [String(number)]),
    ...(checks ? [checks] : []),
  ].join(" ");
};

/** What typed arguments set up, with the model they cannot name kept. */
export function checkerSetupFromArguments(
  checker: ThreadChecker,
  text: string,
  thread: CheckedThread,
): ThreadCheckerRequest | null {
  const name = checker === "review" ? "autoreview" : "wingman";
  const typed = /^\s*(?:on|off)\s*$/i.test(text) ? text : `on ${text}`;
  const command = parseCheckerCommand(`/${name} ${typed}`);
  if (command === null || !("setup" in command) || command.setup.mode === "off") return command;
  if (command.checker === "review") {
    const reviewer = thread.agentReview?.reviewer;
    return reviewer === undefined ? command : { ...command, setup: { ...command.setup, reviewer } };
  }
  const model = thread.wingman?.model;
  return model === undefined ? command : { ...command, setup: { ...command.setup, model } };
}

type Run<Input, Result> = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<Result, unknown>>;

/** The commands an app runs its own way. */
export interface CheckerCommands {
  readonly startAgentReview: Run<AgentReviewStartInput, AgentReviewStartResult>;
  readonly wingmanLook: Run<WingmanLookInput, WingmanLookResult>;
  readonly setAgentReview: Run<
    { readonly threadId: ThreadId; readonly review: AgentReviewThread | null },
    unknown
  >;
  readonly setWingman: Run<
    { readonly threadId: ThreadId; readonly wingman: WingmanThread | null },
    unknown
  >;
}

export type CheckerOutcome =
  | {
      readonly changed: true;
      /** Null when the menu already shows the change. */
      readonly message: string | null;
      /** The composer's pick checks now, so the thread is back on this model. */
      readonly agentModel?: ModelSelection;
    }
  /** `error` is absent when the command was only interrupted. */
  | { readonly changed: false; readonly title: string; readonly error?: unknown };

const failed = (title: string, result: AtomCommandResult<unknown, unknown>): CheckerOutcome => ({
  changed: false,
  title,
  ...(result._tag === "Success" || isAtomCommandInterrupted(result)
    ? {}
    : { error: squashAtomCommandFailure(result) }),
});

function reviewOnceMessage({ startsWhenIdle, picked }: AgentReviewStartResult, resolve: M): string {
  if (picked !== undefined) {
    return startsWhenIdle
      ? resolve(msg`The review by ${{ model: picked.name }} starts when this thread finishes`)
      : resolve(msg`Review by ${{ model: picked.name }} started`);
  }
  return startsWhenIdle
    ? resolve(msg("The review starts when this thread finishes"))
    : resolve(msg("Review started"));
}

function reviewMessage({ startsWhenIdle, picked }: AgentReviewStartResult, resolve: M): string {
  if (picked !== undefined) {
    return startsWhenIdle
      ? resolve(
          msg`Reviews by ${{ model: picked.name }} are on. The next one starts when the agent finishes.`,
        )
      : resolve(msg`Reviews by ${{ model: picked.name }} are on, and one has started.`);
  }
  return startsWhenIdle
    ? resolve(msg("Reviews are on. The next one starts when the agent finishes."))
    : resolve(msg("Reviews are on, and one has started."));
}

function wingmanMessage(result: WingmanLookResult, agent: boolean | undefined, resolve: M): string {
  const on = wingmanOnMessage(result, resolve);
  if (agent === undefined) return on;
  return `${on} ${resolve(agent ? msg("It runs as an agent.") : msg("It runs without an agent."))}`;
}

function wingmanOnMessage({ looking, picked }: WingmanLookResult, resolve: M): string {
  if (picked !== undefined) {
    return looking
      ? resolve(msg`Wingman is on with ${{ model: picked.name }} and looking now.`)
      : resolve(msg`Wingman is on with ${{ model: picked.name }} from the agent's next turn.`);
  }
  return looking
    ? resolve(msg("Wingman is on and looking now."))
    : resolve(msg("Wingman is on from the agent's next turn."));
}

/** A model picked in the composer that is not saved on the thread yet. */
export interface ComposerPick {
  readonly model: ModelSelection;
  /** Shows the thread's own model again. False when the composer has moved on from this pick. */
  readonly release: () => boolean;
  /** Puts it back, unless another model was picked since. */
  readonly restore: () => void;
}

/** Checks a thread once, or gives it its setup for a checker and starts it when it can. */
export async function setUpChecker(
  commands: CheckerCommands,
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  command: ThreadCheckerRequest,
  resolve: M,
  pick?: ComposerPick,
): Promise<CheckerOutcome> {
  if ("invalid" in command) {
    const { notStarted } = CHECKER_TEXTS[command.checker];
    const problem = `${command.invalid.field.name}: ${commandProblem(command.invalid, resolve)}`;
    return { changed: false, title: resolve(notStarted), error: new Error(problem) };
  }
  // Before the server answers, so a message sent right away already goes to the agent's model.
  const released = ("once" in command || command.setup.mode === "on") && pick?.release() === true;
  const outcome =
    "once" in command
      ? await checkOnce(commands, thread, command, resolve, pick?.model)
      : await sendCheckerSetup(commands, thread, command, resolve, pick?.model);
  const checks = outcome.changed && outcome.agentModel !== undefined;
  if (released && !checks) pick?.restore();
  return outcome;
}

async function checkOnce(
  commands: CheckerCommands,
  { environmentId, threadId }: { environmentId: EnvironmentId; threadId: ThreadId },
  request: Extract<ThreadCheckerRequest, { readonly once: unknown }>,
  resolve: M,
  picked: ModelSelection | undefined,
): Promise<CheckerOutcome> {
  const title = resolve(CHECKER_TEXTS[request.checker].notStarted);
  const pick = picked === undefined ? {} : { picked };
  const done = (message: string, agentModel: ModelSelection | undefined): CheckerOutcome => ({
    changed: true,
    message,
    ...(agentModel === undefined ? {} : { agentModel }),
  });
  if (request.checker === "review") {
    const result = await commands.startAgentReview({
      environmentId,
      input: { threadId, once: request.once, ...pick },
    });
    return result._tag === "Success"
      ? done(reviewOnceMessage(result.value, resolve), result.value.picked?.agent)
      : failed(title, result);
  }
  const result = await commands.wingmanLook({
    environmentId,
    input: { threadId, once: request.once, ...pick },
  });
  if (result._tag !== "Success") return failed(title, result);
  const model = result.value.picked;
  return done(
    model === undefined
      ? resolve(msg("Wingman is looking"))
      : resolve(msg`Wingman is looking with ${{ model: model.name }}`),
    model?.agent,
  );
}

async function sendCheckerSetup(
  commands: CheckerCommands,
  {
    environmentId,
    threadId,
  }: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  command: ThreadCheckerSetup,
  resolve: M,
  picked: ModelSelection | undefined,
): Promise<CheckerOutcome> {
  const title = resolve(CHECKER_TEXTS[command.checker].notChanged);
  const pick = picked === undefined ? {} : { picked };
  const changed = (message: string, agentModel: ModelSelection | undefined): CheckerOutcome => ({
    changed: true,
    message,
    ...(agentModel === undefined ? {} : { agentModel }),
  });
  if (command.checker === "review") {
    const { mode, ...keepOn } = command.setup;
    if (mode === "off") {
      const result = await commands.setAgentReview({
        environmentId,
        input: { threadId, review: command.setup },
      });
      return result._tag === "Success"
        ? changed(resolve(msg("Reviews are off for this thread")), undefined)
        : failed(title, result);
    }
    const result = await commands.startAgentReview({
      environmentId,
      input: { threadId, keepOn, ...pick },
    });
    return result._tag === "Success"
      ? changed(reviewMessage(result.value, resolve), result.value.picked?.agent)
      : failed(title, result);
  }
  const { mode, ...keepOn } = command.setup;
  if (mode === "off") {
    const result = await commands.setWingman({
      environmentId,
      input: { threadId, wingman: command.setup },
    });
    return result._tag === "Success"
      ? changed(resolve(msg("Wingman is off for this thread")), undefined)
      : failed(title, result);
  }
  const result = await commands.wingmanLook({
    environmentId,
    input: { threadId, keepOn, ...pick },
  });
  return result._tag === "Success"
    ? changed(wingmanMessage(result.value, keepOn.agent, resolve), result.value.picked?.agent)
    : failed(title, result);
}

/** Runs a menu item, except `customize`, which each app asks about its own way. */
export async function runCheckerAction(
  commands: CheckerCommands,
  { environmentId, threadId }: { environmentId: EnvironmentId; threadId: ThreadId },
  {
    checker,
    action,
  }: ThreadCheckerAction & { readonly action: Exclude<CheckerAction, "customize"> },
  thread: CheckedThread | undefined,
  resolve: M,
): Promise<CheckerOutcome> {
  const texts = CHECKER_TEXTS[checker];
  if (action === "now") {
    if (checker === "review") {
      const result = await commands.startAgentReview({ environmentId, input: { threadId } });
      return result._tag === "Success"
        ? {
            changed: true,
            message: reviewOnceMessage(result.value, resolve),
          }
        : failed(resolve(texts.notStarted), result);
    }
    const result = await commands.wingmanLook({ environmentId, input: { threadId } });
    return result._tag === "Success"
      ? { changed: true, message: resolve(msg("Wingman is looking")) }
      : failed(resolve(texts.notStarted), result);
  }
  const mode = action === "settings" ? null : action;
  const result =
    checker === "review"
      ? await commands.setAgentReview({
          environmentId,
          input: {
            threadId,
            review: mode === null ? null : checkerModeSetup(mode, thread?.agentReview),
          },
        })
      : await commands.setWingman({
          environmentId,
          input: {
            threadId,
            wingman: mode === null ? null : checkerModeSetup(mode, thread?.wingman),
          },
        });
  return result._tag === "Success"
    ? { changed: true, message: null }
    : failed(resolve(texts.notChanged), result);
}

/** Turned on again, a thread keeps the rest of its setup. */
const checkerModeSetup = <Setup extends { readonly mode: "on" | "off" }>(
  mode: "on" | "off",
  current: Setup | undefined,
) => (mode === "on" && current?.mode === "on" ? current : { mode });
