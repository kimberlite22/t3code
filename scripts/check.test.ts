import { describe, expect, it } from "@effect/vitest";

import { shouldCheckMarketing } from "./check.ts";

describe("shouldCheckMarketing", () => {
  it("checks marketing when no paths or only flags are given", () => {
    expect(shouldCheckMarketing([])).toBe(true);
    expect(shouldCheckMarketing(["--no-fmt"])).toBe(true);
    expect(shouldCheckMarketing(["."])).toBe(true);
    expect(shouldCheckMarketing(["apps"])).toBe(true);
    expect(shouldCheckMarketing(["apps/web/../marketing"])).toBe(true);
  });

  it("skips marketing when explicit paths outside apps/marketing are given", () => {
    expect(shouldCheckMarketing(["apps/web/src/App.tsx", "apps/web/src/main.tsx"])).toBe(false);
    expect(shouldCheckMarketing(["--no-fmt", "apps/server/src/ws.ts"])).toBe(false);
    expect(shouldCheckMarketing(["--", "packages/contracts/src/swarm.ts"])).toBe(false);
  });

  it("includes marketing when any explicit path is inside apps/marketing", () => {
    expect(shouldCheckMarketing(["apps/marketing/src/pages/index.astro"])).toBe(true);
    expect(shouldCheckMarketing(["apps/web/src/App.tsx", "apps/marketing"])).toBe(true);
    expect(shouldCheckMarketing(["apps\\marketing\\src\\i18n\\en.ts"])).toBe(true);
  });
});
