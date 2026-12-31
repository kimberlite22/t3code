import {
  commandBoolean,
  type CommandFieldProblem,
  type CommandPart,
  parseCommand,
} from "@t3tools/shared/commandFields";
import {
  CHECKER_COMMANDS,
  type CheckerCommand,
  type CheckerCommandName,
  type ComposerTrigger,
  type ThreadChecker,
} from "@t3tools/shared/composerTrigger";
import { mSource, msg, type M } from "gt-i18n";

type CheckerFieldName = CheckerCommand["fields"][number]["name"];

const COMMAND_TEXTS: Record<CheckerCommandName, string> = {
  autoreview: msg("Review this thread once"),
  "autoreview on": msg("Turn on reviews for this thread"),
  "autoreview off": msg("Turn off reviews for this thread"),
  wingman: msg("Have Wingman look once"),
  "wingman on": msg("Turn on Wingman for this thread"),
  "wingman off": msg("Turn off Wingman for this thread"),
};

const FIELD_TEXTS: Record<ThreadChecker, Partial<Record<CheckerFieldName, string>>> = {
  review: {
    rounds: msg("Most rounds of review, 0 for no limit"),
    rules: msg("What the reviewer should also check"),
  },
  wingman: {
    agent: msg("Look as an agent that reads the thread itself"),
    minutes: msg("Minutes between looks"),
    rules: msg("What Wingman should also watch for"),
  },
};

const PROBLEM_TEXTS: Record<CommandFieldProblem, string> = {
  empty: msg("Type a value or remove it"),
  number: msg("Needs a whole number"),
  boolean: msg("Needs true or false"),
};
const ABOVE_ZERO = msg("Needs a whole number above 0");

export const commandProblem = ({ field, problem }: CommandPart, resolve: M): string =>
  resolve(
    problem === "number" && (field.min ?? 0) > 0 ? ABOVE_ZERO : PROBLEM_TEXTS[problem ?? "empty"],
  );

export const checkerCommandsFor = (checkers: ReadonlyArray<ThreadChecker>) =>
  CHECKER_COMMANDS.filter(({ checker }) => checkers.includes(checker));

/** The rows of the slash menu. */
export const checkerCommandRows = (checkers: ReadonlyArray<ThreadChecker>, resolve: M = mSource) =>
  checkerCommandsFor(checkers).map(({ name, fields }) => ({
    command: name,
    label: `/${name}`,
    description: resolve(COMMAND_TEXTS[name]),
    fields: fields.map((field): string => field.name),
  }));

/** A command that takes free text, and what to say while there is none. */
export interface HintedCommand {
  readonly name: string;
  readonly hint: string;
}

export interface CommandChoice {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Replaces the text from `start` to `end`. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/** What to show while someone types what follows a command. */
export interface CommandHelp {
  readonly trigger: ComposerTrigger;
  /** The part at the caret, or the command between parts. */
  readonly title: string;
  readonly description: string;
  /** The description says what is wrong. */
  readonly invalid: boolean;
  readonly choices: ReadonlyArray<CommandChoice>;
  /** Enter takes the first choice, because a value has to go here or the start of one is typed. */
  readonly choosing: boolean;
  /** The part is complete, so a space leads to what can follow. */
  readonly complete: boolean;
}

function choicesAt(
  command: CheckerCommand,
  parts: ReadonlyArray<CommandPart>,
  text: string,
  start: number,
  end: number,
  resolve: M,
): ReadonlyArray<CommandChoice> {
  const typed = text.slice(start, end).toLowerCase();
  const alone = command.mode === "once" && parts.every((part) => part.start === start);
  const switches = alone
    ? CHECKER_COMMANDS.filter(
        ({ checker, mode }) => checker === command.checker && mode !== "once",
      ).map(({ name, mode }) => ({
        label: mode as string,
        description: COMMAND_TEXTS[name],
        text: `${mode} `,
      }))
    : [];
  const fields = command.fields
    .filter((field) => !parts.some((part) => part.field === field && part.start !== start))
    .map(({ name }) => ({
      label: name as string,
      description: FIELD_TEXTS[command.checker][name] ?? "",
      text: `${name}:`,
    }));
  return [...switches, ...fields]
    .filter(({ label }) => label.startsWith(typed))
    .map((choice) => ({
      ...choice,
      id: `command:${choice.label}`,
      description: resolve(choice.description),
      start,
      end,
    }));
}

function booleanChoices(part: CommandPart, text: string): ReadonlyArray<CommandChoice> {
  return ["true", "false"]
    .filter((value) => value.startsWith(part.value.toLowerCase()))
    .map((value) => ({
      id: `command:${part.field.name}:${value}`,
      label: value,
      description: "",
      text: `${part.field.name}:${value} `,
      start: part.labelStart ?? part.start,
      end: text[part.end] === " " ? part.end + 1 : part.end,
    }));
}

/** Null when the caret is not behind a command that takes something more. */
export function commandHelp(
  text: string,
  cursor: number,
  commands: {
    readonly checkers: ReadonlyArray<ThreadChecker>;
    readonly hinted: ReadonlyArray<HintedCommand>;
  },
  resolve: M = mSource,
): CommandHelp | null {
  if (!/^\s*\//.test(text)) return null;
  const parsed = parseCommand(text, checkerCommandsFor(commands.checkers));
  if (parsed === null) return hintFor(text, cursor, commands.hinted);
  const { command, start, nameEnd, parts } = parsed;
  if (cursor <= start + command.name.split(" ")[0]!.length + 1) return null;
  const atEnd = cursor === text.length;
  const help = {
    trigger: triggerAt(text, start, cursor),
    title: `/${command.name}`,
    description: resolve(COMMAND_TEXTS[command.name]),
    invalid: false,
    choices: [],
    choosing: false,
    complete: false,
  } satisfies CommandHelp;
  if (cursor <= nameEnd) return { ...help, complete: atEnd && command.fields.length > 0 };

  const part = parts.find(
    ({ field, labelStart, start: from, end }) =>
      cursor >= (labelStart ?? from) && (cursor <= end || field.kind === "text"),
  );
  if (part === undefined) {
    const wrong = parts.find(({ problem }) => problem !== null);
    return {
      ...help,
      ...(wrong === undefined
        ? {}
        : { title: wrong.field.name, description: commandProblem(wrong, resolve), invalid: true }),
      choices: choicesAt(command, parts, text, cursor, cursor, resolve),
    };
  }
  // The start of a word can still become the name of a part.
  if (part.field.kind === "text" && part.labelStart === null && atEnd && cursor === part.end) {
    const choices = choicesAt(command, parts, text, part.start, cursor, resolve);
    if (choices.length > 0) return { ...help, choices, choosing: true };
  }
  const invalid = part.problem !== null && part.problem !== "empty";
  const choices = part.field.kind === "boolean" ? booleanChoices(part, text) : [];
  return {
    ...help,
    title: part.field.name,
    description: invalid
      ? commandProblem(part, resolve)
      : resolve(FIELD_TEXTS[command.checker][part.field.name as CheckerFieldName] ?? ""),
    invalid: invalid && choices.length === 0,
    choices,
    choosing: choices.length > 0 && commandBoolean(part.value) === undefined,
    complete: atEnd && part.problem === null && part.field.kind !== "text",
  };
}

const triggerAt = (text: string, start: number, cursor: number): ComposerTrigger => ({
  kind: "command-field",
  query: text.slice(start + 1, cursor),
  rangeStart: start,
  rangeEnd: cursor,
});

function hintFor(
  text: string,
  cursor: number,
  hinted: ReadonlyArray<HintedCommand>,
): CommandHelp | null {
  const parsed = parseCommand(
    text,
    hinted.map((command) => ({
      ...command,
      fields: [{ name: "", kind: "text" as const }],
    })),
  );
  if (parsed === null || parsed.parts.length > 0 || cursor <= parsed.nameEnd) return null;
  return {
    trigger: triggerAt(text, parsed.start, cursor),
    title: `/${parsed.command.name}`,
    description: parsed.command.hint,
    invalid: false,
    choices: [],
    choosing: false,
    complete: false,
  };
}
