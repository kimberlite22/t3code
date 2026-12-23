import { describe, expect, it } from "@effect/vitest";

import {
  evaluateProviderAnswer,
  makeSkillFixture,
  selectEnabledProviders,
} from "./verify-provider-skills.ts";

describe("verify-provider-skills", () => {
  it("generates a SKILL.md fixture containing the skill name and password", () => {
    const content = makeSkillFixture("skill-check", "T3SKILL-ABC123");
    expect(content).toContain("name: skill-check");
    expect(content).toContain("T3SKILL-ABC123");
  });

  it("selects only enabled, installed, ready real providers", () => {
    const selected = selectEnabledProviders([
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        status: "ready",
        models: [{ slug: "claude-sonnet" }],
      },
      {
        instanceId: "antigravity",
        driver: "antigravity",
        enabled: true,
        installed: true,
        status: "ready",
        models: [{ slug: "gemini-neon" }],
      },
      {
        instanceId: "devReplay",
        driver: "devReplay",
        enabled: true,
        installed: true,
        status: "ready",
        models: [{ slug: "showcase" }],
      },
      {
        instanceId: "disabled",
        driver: "codex",
        enabled: false,
        installed: true,
        status: "ready",
        models: [{ slug: "gpt" }],
      },
      {
        instanceId: "unready",
        driver: "cursor",
        enabled: true,
        installed: true,
        status: "error",
        models: [{ slug: "composer" }],
      },
    ]);
    expect(selected).toEqual([
      { instanceId: "claudeAgent", driver: "claudeAgent", model: "claude-sonnet" },
      { instanceId: "antigravity", driver: "antigravity", model: "gemini-neon" },
    ]);
    expect(
      selectEnabledProviders(
        [
          {
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            enabled: true,
            installed: true,
            status: "ready",
            models: [{ slug: "claude-sonnet" }],
          },
          {
            instanceId: "antigravity",
            driver: "antigravity",
            enabled: true,
            installed: true,
            status: "ready",
            models: [{ slug: "gemini-neon" }],
          },
        ],
        ["antigravity"],
      ),
    ).toEqual([{ instanceId: "antigravity", driver: "antigravity", model: "gemini-neon" }]);
  });

  it("matches exact password answers and flags missing passwords", () => {
    expect(evaluateProviderAnswer("The password is T3SKILL-1234.", "T3SKILL-1234").ok).toBe(true);
    expect(evaluateProviderAnswer("I do not know the password.", "T3SKILL-1234").ok).toBe(false);
    expect(evaluateProviderAnswer("", "T3SKILL-1234")).toEqual({
      ok: false,
      detail: "empty assistant reply",
    });
  });
});
