export interface CommandField {
  /** Can be typed before the value, as in `rounds:3`, to skip what comes before it. */
  readonly name: string;
  readonly kind: "number" | "boolean" | "text";
  /** The smallest number it takes. */
  readonly min?: number;
}

export interface CommandShape {
  /** What follows the slash, such as `wingman on`. */
  readonly name: string;
  /** In the order they are typed without names. Without any, the command stands alone. */
  readonly fields: ReadonlyArray<CommandField>;
}

export type CommandFieldProblem = "empty" | "number" | "boolean";

/** A value someone typed after a command. Offsets are into the whole text. */
export interface CommandPart {
  readonly field: CommandField;
  /** Where its `name:` starts, or null when only the value was typed. */
  readonly labelStart: number | null;
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly problem: CommandFieldProblem | null;
}

export interface ParsedCommand<Shape extends CommandShape> {
  readonly command: Shape;
  /** Where the slash is. */
  readonly start: number;
  readonly nameEnd: number;
  readonly parts: ReadonlyArray<CommandPart>;
}

export const commandBoolean = (value: string): boolean | undefined =>
  /^t(?:rue)?$/i.test(value) ? true : /^f(?:alse)?$/i.test(value) ? false : undefined;

const skipSpace = (text: string, at: number) => at + /^\s*/.exec(text.slice(at))![0].length;

function nameEndIn(text: string, start: number, name: string): number | null {
  let at = start + 1;
  for (const [index, word] of name.split(" ").entries()) {
    if (index > 0) at = skipSpace(text, at);
    const end = at + word.length;
    if (text.slice(at, end).toLowerCase() !== word.toLowerCase()) return null;
    if (end < text.length && !/\s/.test(text[end]!)) return null;
    at = end;
  }
  return at;
}

function problemOf(field: CommandField, value: string): CommandFieldProblem | null {
  if (value.trim() === "") return "empty";
  if (field.kind === "boolean") return commandBoolean(value) === undefined ? "boolean" : null;
  if (field.kind === "text") return null;
  const number = /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= (field.min ?? 0) ? null : "number";
}

const fitsUnnamed = ({ kind }: CommandField, word: string) =>
  kind === "number" ? /^\d+$/.test(word) : kind === "boolean" && /^[tf]$/i.test(word);

function readParts(
  text: string,
  nameEnd: number,
  fields: ReadonlyArray<CommandField>,
): ReadonlyArray<CommandPart> {
  const parts: CommandPart[] = [];
  const open = (field: CommandField) => !parts.some((part) => part.field === field);
  /** Values without a name keep the order of the fields. */
  let next = 0;
  for (let at = skipSpace(text, nameEnd); at < text.length; at = skipSpace(text, at)) {
    const rest = text.slice(at);
    const label = /^([a-z]+)[:：]/i.exec(rest);
    const named = fields.find((field) => field.name === label?.[1]?.toLowerCase() && open(field));
    const word = /^\S+/.exec(rest)![0];
    const field =
      named ??
      fields.find((entry, index) => index >= next && open(entry) && fitsUnnamed(entry, word)) ??
      fields.find((entry) => entry.kind === "text" && open(entry));
    if (field === undefined) break;
    const start = named === undefined ? at : at + label![0].length;
    const value = (field.kind === "text" ? /^[^]*/ : /^\S*/).exec(text.slice(start))![0].trimEnd();
    parts.push({
      field,
      labelStart: named === undefined ? null : at,
      start,
      end: start + value.length,
      value,
      problem: problemOf(field, value),
    });
    if (field.kind === "text") break;
    next = fields.indexOf(field) + 1;
    at = start + value.length;
  }
  return parts;
}

/** The command a text starts with, by its longest name, and what was typed after it. */
export function parseCommand<Shape extends CommandShape>(
  text: string,
  commands: ReadonlyArray<Shape>,
): ParsedCommand<Shape> | null {
  const start = skipSpace(text, 0);
  if (text[start] !== "/") return null;
  let found: { readonly command: Shape; readonly nameEnd: number } | null = null;
  for (const command of commands) {
    const nameEnd = nameEndIn(text, start, command.name);
    if (nameEnd === null || (found !== null && nameEnd <= found.nameEnd)) continue;
    if (command.fields.length === 0 && text.slice(nameEnd).trim() !== "") continue;
    found = { command, nameEnd };
  }
  return found && { ...found, start, parts: readParts(text, found.nameEnd, found.command.fields) };
}
