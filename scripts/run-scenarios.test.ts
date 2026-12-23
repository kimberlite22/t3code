import { describe, expect, it } from "@effect/vitest";

import { inferScenarioTargets } from "./run-scenarios.ts";

describe("inferScenarioTargets", () => {
  const scriptsDir = import.meta.dirname;

  it("infers web only for web scenario files", () => {
    expect(inferScenarioTargets(["scenarios/thread-opens-by-link.e2e.ts"], scriptsDir)).toEqual([
      "web",
    ]);
  });

  it("infers ios only for mobile scenario files", () => {
    expect(
      inferScenarioTargets(["scenarios/mobile-opens-a-seeded-thread.e2e.ts"], scriptsDir),
    ).toEqual(["ios"]);
  });

  it("infers both targets when web and ios scenarios are combined", () => {
    expect(
      inferScenarioTargets(
        [
          "scenarios/thread-opens-by-link.e2e.ts",
          "scenarios/mobile-opens-a-seeded-thread.e2e.ts",
        ],
        scriptsDir,
      ),
    ).toEqual(["web", "ios"]);
  });

  it("does not override an explicit --target or add targets when no files are passed", () => {
    expect(
      inferScenarioTargets(["--target", "web", "scenarios/thread-opens-by-link.e2e.ts"], scriptsDir),
    ).toEqual([]);
    expect(inferScenarioTargets([], scriptsDir)).toEqual([]);
  });
});
