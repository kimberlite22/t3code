// oxlint-disable t3code/no-global-process-runtime -- spawns Node directly to verify timeout and retry handling.
import { describe, expect, it } from "@effect/vitest";

import { runCommandWithTimeout, runWithTimeoutRetry } from "./run-web-tests-ci.ts";

describe("run-web-tests-ci", () => {
  it("retries once after a timeout and succeeds when the retry passes", async () => {
    const attempts: Array<number> = [];
    const result = await runWithTimeoutRetry(async (attempt) => {
      attempts.push(attempt);
      if (attempt === 1) return { exitCode: 1, timedOut: true };
      return { exitCode: 0, timedOut: false };
    }, 1);
    expect(attempts).toEqual([1, 2]);
    expect(result).toEqual({ exitCode: 0, timedOut: false });
  });

  it("does not retry a normal non-timeout test failure", async () => {
    const attempts: Array<number> = [];
    const result = await runWithTimeoutRetry(async (attempt) => {
      attempts.push(attempt);
      return { exitCode: 1, timedOut: false };
    }, 1);
    expect(attempts).toEqual([1]);
    expect(result).toEqual({ exitCode: 1, timedOut: false });
  });

  it("terminates a hung child process when its timeout expires", async () => {
    const result = await runCommandWithTimeout({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000)"],
      cwd: process.cwd(),
      timeoutMs: 150,
      killGraceMs: 250,
    });
    expect(result.timedOut).toBe(true);
  });
});
