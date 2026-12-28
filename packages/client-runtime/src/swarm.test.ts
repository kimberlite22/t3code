import { describe, expect, it } from "vite-plus/test";

import {
  detectSwarmMentionTrigger,
  formatSwarmReplyPrefix,
  isValidSwarmAgentName,
  normalizeSwarmAgentName,
  swarmEvent,
  swarmMentionTargets,
} from "./swarm.ts";

const live = ["coordinator", "dev", "review"];

describe("swarm agent names", () => {
  it.each([
    ["@Code Reviewer!", "code-reviewer"],
    ["a - b", "a-b"],
    ["a--b_c", "a--b_c"],
    ["-- x --", "x"],
    [`${"a".repeat(23)} tail`, "a".repeat(23)],
    ["!!!", ""],
  ])("normalizes %j", (raw, name) => {
    expect(normalizeSwarmAgentName(raw)).toBe(name);
  });

  it("refuses reserved, empty, long and unnormalized names", () => {
    expect(isValidSwarmAgentName("dev_2-b")).toBe(true);
    for (const name of ["", "Dev", "a b", "a".repeat(25), "coordinator", "user", "everyone"])
      expect(isValidSwarmAgentName(name)).toBe(false);
  });
});

describe("swarmEvent", () => {
  it("tells settling and unsettling apart", () => {
    expect(swarmEvent({ text: "Settled. Tokens {}" })).toEqual({ type: "ended" });
    expect(swarmEvent({ text: "Unsettled." })).toEqual({ type: "reopened" });
  });
});

describe("detectSwarmMentionTrigger", () => {
  it.each([
    ["@", 1, { query: "", start: 0, end: 1 }],
    ["ask (@De", 8, { query: "de", start: 5, end: 8 }],
    ["ask\n@dev now", 7, { query: "de", start: 4, end: 7 }],
    ["ask @dev now", 9, null],
    ["name@dev", 8, null],
    ["@@dev", 5, null],
    ["ask @dev", 4, null],
  ])("reads %j at %i", (text, cursor, expected) => {
    expect(detectSwarmMentionTrigger(text, cursor)).toEqual(expected);
  });
});

describe("swarmMentionTargets", () => {
  it.each([
    ["status?", [], [], true],
    ["@user hello, mail@dev.net", [], [], true],
    ["@review and @DEV, @dev", ["dev", "review"], [], false],
    ["@coordinator go", ["coordinator"], [], false],
    ["@ghost and @ghost", [], ["ghost"], false],
    ["@everyone, first @dev", ["dev"], [], true],
    ["> @everyone ask @review\n\n@dev yes", ["dev"], [], false],
  ])("addresses %j", (text, mentioned, unknown, everyone) => {
    expect(swarmMentionTargets(text, live)).toEqual({ mentioned, unknown, everyone });
  });
});

describe("formatSwarmReplyPrefix", () => {
  const reply = { author: "dev", recipients: ["review", "user", "gone", "dev"], liveMembers: live };

  it("names the author, or every live recipient, without the user", () => {
    expect(formatSwarmReplyPrefix({ ...reply, mode: "author" })).toBe("@dev ");
    expect(formatSwarmReplyPrefix({ ...reply, mode: "all" })).toBe("@dev @review ");
    expect(formatSwarmReplyPrefix({ ...reply, author: "user", mode: "author" })).toBe("");
    expect(formatSwarmReplyPrefix({ ...reply, recipients: ["everyone"], mode: "all" })).toBe(
      "@dev @coordinator @review ",
    );
  });

  it("quotes without addressing the names in the quote", () => {
    const prefix = formatSwarmReplyPrefix({
      ...reply,
      mode: "author",
      quote: "@review look\n\n@everyone done\n",
    });
    expect(prefix).toBe("> @review look\n>\n> @everyone done\n\n@dev ");
    expect(swarmMentionTargets(prefix, live)).toEqual({
      mentioned: ["dev"],
      unknown: [],
      everyone: false,
    });
  });
});
