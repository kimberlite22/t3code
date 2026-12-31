import { checkerCommandsFor, commandHelp } from "@t3tools/client-runtime/composer-command-help";
import { parseCommand } from "@t3tools/shared/commandFields";
import type { ThreadChecker } from "@t3tools/shared/composerTrigger";
import { type Editor, Extension } from "@tiptap/core";
import { type EditorState, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { cn } from "~/lib/utils";

declare module "@tiptap/core" {
  interface Storage {
    "composer-command-fields": { checkers: ReadonlyArray<ThreadChecker> };
  }
}

interface Label {
  readonly from: number;
  readonly to: number;
  readonly empty: boolean;
}

interface CommandFields {
  readonly checkers: ReadonlyArray<ThreadChecker>;
  readonly decorations: DecorationSet;
  /** Typed `name:` labels, which the caret skips. */
  readonly labels: ReadonlyArray<Label>;
}

const key = new PluginKey<CommandFields>("composer-command-fields");
const NO_FIELDS = { decorations: DecorationSet.empty, labels: [] };

const labelClass = (state: "idle" | "current" | "invalid") =>
  cn(
    "me-1 rounded-sm px-1 py-px font-medium",
    state === "invalid"
      ? "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16"
      : state === "current"
        ? "bg-primary/12 text-primary"
        : "bg-foreground/8",
  );

function labelElement(name: string, className: string) {
  const label = document.createElement("span");
  label.className = cn(className, "select-none");
  label.textContent = `${name}:`;
  label.contentEditable = "false";
  return label;
}

function commandFields(
  { doc, selection }: EditorState,
  checkers: ReadonlyArray<ThreadChecker>,
): CommandFields {
  const line = doc.firstChild;
  if (checkers.length === 0 || line?.type.name !== "paragraph") return { checkers, ...NO_FIELDS };
  const text = line.textBetween(0, line.content.size, undefined, "\uFFFC");
  const parsed = parseCommand(text, checkerCommandsFor(checkers));
  if (parsed === null) return { checkers, ...NO_FIELDS };
  const at = (offset: number) => offset + 1;
  const caret = selection.empty ? selection.from : null;
  // What is typed so far may still become the name of a part.
  const naming =
    caret !== null && commandHelp(text, caret - 1, { checkers, hinted: [] })?.choosing === true;
  const labels: Array<Label> = [];
  const decorations = [
    Decoration.inline(at(parsed.start), at(parsed.nameEnd), { class: "font-medium" }),
  ];
  for (const { field, labelStart, start, end, problem } of parsed.parts) {
    const inside =
      caret !== null &&
      caret >= at(labelStart ?? start) &&
      (caret <= at(end) || field.kind === "text");
    const className = labelClass(
      problem !== null && !(inside && problem === "empty")
        ? "invalid"
        : inside
          ? "current"
          : "idle",
    );
    if (labelStart === null) {
      if (naming && inside && field.kind === "text") continue;
      decorations.push(
        Decoration.widget(at(start), () => labelElement(field.name, className), {
          side: -1,
          ignoreSelection: true,
          key: `${field.name}:${className}`,
        }),
      );
    } else {
      labels.push({ from: at(labelStart), to: at(start), empty: start === end });
      decorations.push(Decoration.inline(at(labelStart), at(start), { class: className }));
    }
  }
  return { checkers, decorations: DecorationSet.create(doc, decorations), labels };
}

/** Shows what follows a command as named parts. The text stays what was typed. */
export const ComposerCommandFieldsExtension = Extension.create<
  Record<string, never>,
  { checkers: ReadonlyArray<ThreadChecker> }
>({
  name: "composer-command-fields",
  addStorage: () => ({ checkers: [] }),
  addProseMirrorPlugins() {
    const { storage } = this;
    return [
      new Plugin<CommandFields>({
        key,
        state: {
          init: (_, state) => commandFields(state, storage.checkers),
          apply: (tr, old, _, state) => {
            const { checkers } = storage;
            // Redrawing around text an input method is still composing would cut it off.
            if (tr.getMeta("composition") !== undefined && checkers === old.checkers) {
              return {
                checkers,
                decorations: old.decorations.map(tr.mapping, tr.doc),
                labels: [],
              };
            }
            return tr.docChanged || tr.selectionSet || checkers !== old.checkers
              ? commandFields(state, checkers)
              : old;
          },
        },
        appendTransaction(transactions, before, state) {
          if (!state.selection.empty || transactions.some((tr) => tr.docChanged)) return null;
          const caret = state.selection.from;
          const label = key
            .getState(state)
            ?.labels.find(({ from, to }) => from < caret && caret < to);
          if (label === undefined) return null;
          const leaving = before.selection.from >= label.to;
          return state.tr.setSelection(
            TextSelection.create(state.doc, leaving ? label.from : label.to),
          );
        },
        props: {
          decorations: (state) => key.getState(state)?.decorations,
          handleKeyDown: (view, event) => {
            const { selection, tr } = view.state;
            if (event.key !== "Backspace" || !selection.empty || view.composing) return false;
            const label = key.getState(view.state)?.labels.find(({ to }) => to === selection.from);
            if (label === undefined) return false;
            view.dispatch(
              label.empty
                ? tr.delete(label.from, label.to).scrollIntoView()
                : tr.setSelection(TextSelection.create(tr.doc, label.from)),
            );
            return true;
          },
        },
      }),
    ];
  },
});

export function showCommandFields(
  { view, storage }: Editor,
  checkers: ReadonlyArray<ThreadChecker>,
) {
  storage["composer-command-fields"].checkers = checkers;
  if (key.getState(view.state)?.checkers === checkers) return;
  view.dispatch(view.state.tr.setMeta("addToHistory", false));
}
