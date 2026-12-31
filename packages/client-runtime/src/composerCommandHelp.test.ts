import { expect, it } from "vite-plus/test";

import { commandHelp } from "./composerCommandHelp.ts";

/** Help with the caret at `|`: what it explains, the choices, and what Enter would type. */
function help(typed: string) {
  const cursor = typed.indexOf("|");
  const text = typed.replace("|", "");
  const shown = commandHelp(text, cursor, {
    checkers: ["review", "wingman"],
    hinted: [{ name: "compact", hint: "What to keep" }],
  });
  if (shown === null) return null;
  const [first] = shown.choices;
  return {
    title: shown.title,
    choices: shown.choices.map(({ label }) => label),
    ...(shown.invalid ? { invalid: true } : {}),
    ...(shown.choosing
      ? { enter: first ? text.slice(0, first.start) + first.text + text.slice(first.end) : null }
      : {}),
  };
}

it("offers what can still follow a command, and Enter takes only what was started", () => {
  expect(help("/autoreview|")).toBeNull();
  expect(help("/autoreview |")).toEqual({
    title: "/autoreview",
    choices: ["on", "off", "rounds", "rules"],
  });
  expect(help("/autoreview o|")).toEqual({
    title: "/autoreview",
    choices: ["on", "off"],
    enter: "/autoreview on ",
  });
  expect(help("/autoreview on|")).toEqual({ title: "/autoreview on", choices: [] });
  expect(help("/autoreview on rounds:3 |")).toEqual({
    title: "/autoreview on",
    choices: ["rules"],
  });
  expect(help("/wingman on 5 ag|")).toEqual({
    title: "/wingman on",
    choices: ["agent"],
    enter: "/wingman on 5 agent:",
  });
  expect(help("/autoreview only the tests|")).toEqual({ title: "rules", choices: [] });
});

it("explains the part at the caret and says what is wrong with it", () => {
  expect(help("/wingman on agent:|")).toEqual({
    title: "agent",
    choices: ["true", "false"],
    enter: "/wingman on agent:true ",
  });
  expect(help("/wingman on t|")).toEqual({ title: "agent", choices: ["true"] });
  expect(help("/autoreview rounds:|")).toEqual({ title: "rounds", choices: [] });
  expect(help("/autoreview rounds:x|")).toEqual({ title: "rounds", choices: [], invalid: true });
  expect(help("/autoreview rounds: |")).toEqual({
    title: "rounds",
    choices: ["rules"],
    invalid: true,
  });
});

it("shows the hint of any other command until something is typed", () => {
  expect(help("/compact |")).toEqual({ title: "/compact", choices: [] });
  expect(help("/compact the API|")).toBeNull();
  expect(help("say /compact |")).toBeNull();
});
