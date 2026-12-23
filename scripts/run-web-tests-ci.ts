#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/no-global-process-runtime -- Runs a Vitest shard in CI with a per-attempt timeout and one retry on hang.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";

import { vitePlusCommand } from "./check-changed-command.ts";

export interface RunAttemptResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
}

export function runCommandWithTimeout(options: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly killGraceMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<RunAttemptResult> {
  const killGraceMs = options.killGraceMs ?? 10_000;
  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    const child = NodeChildProcess.spawn(options.command, [...options.args], {
      cwd: options.cwd,
      stdio: "inherit",
      detached,
      env: options.env ?? process.env,
    });
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof NodeTimers.setTimeout> | undefined;

    const signalTree = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (detached) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process already exited.
        }
      }
    };

    const timer = NodeTimers.setTimeout(() => {
      timedOut = true;
      console.error(
        `\n[run-web-tests-ci] Timed out after ${Math.round(options.timeoutMs / 1000)}s; sending SIGTERM to report hung test files.`,
      );
      // The vp wrapper and the Vitest reporter can be separate processes.
      signalTree("SIGTERM");
      killTimer = NodeTimers.setTimeout(() => {
        signalTree("SIGKILL");
      }, killGraceMs);
    }, options.timeoutMs);

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      NodeTimers.clearTimeout(timer);
      if (killTimer !== undefined) {
        NodeTimers.clearTimeout(killTimer);
        if (detached) signalTree("SIGKILL");
      }
      resolve({ exitCode, timedOut });
    };

    child.on("error", () => finish(1));
    child.on("exit", (code) => finish(code ?? 1));
  });
}

export async function runWithTimeoutRetry(
  runAttempt: (attempt: number) => Promise<RunAttemptResult>,
  maxTimeoutRetries: number,
): Promise<RunAttemptResult> {
  for (let attempt = 1; attempt <= maxTimeoutRetries + 1; attempt++) {
    const result = await runAttempt(attempt);
    if (!result.timedOut || attempt > maxTimeoutRetries) {
      return result;
    }
    console.error(
      `[run-web-tests-ci] Retrying shard once after timeout (attempt ${attempt + 1}/${maxTimeoutRetries + 1})...`,
    );
  }
  return { exitCode: 1, timedOut: true };
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  let timeoutSeconds = 480;
  let retries = 1;
  const passthrough: Array<string> = [];
  for (let index = 0; index < rawArgs.length; index++) {
    const arg = rawArgs[index]!;
    if (arg === "--timeout-seconds" && rawArgs[index + 1] !== undefined) {
      timeoutSeconds = Number(rawArgs[++index]);
      continue;
    }
    if (arg === "--retries" && rawArgs[index + 1] !== undefined) {
      retries = Number(rawArgs[++index]);
      continue;
    }
    passthrough.push(arg);
  }

  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const webDir = NodePath.join(repoRoot, "apps/web");
  const reporterPath = NodeURL.fileURLToPath(
    new URL("./ci-active-files-reporter.mjs", import.meta.url),
  );
  const [command, commandArgs] = vitePlusCommand([
    "test",
    "run",
    "--passWithNoTests",
    "--project",
    "unit",
    "--project",
    "browser",
    "--reporter",
    "default",
    "--reporter",
    reporterPath,
    ...passthrough,
  ]);
  const outcome = await runWithTimeoutRetry(
    () =>
      runCommandWithTimeout({
        command,
        args: commandArgs,
        cwd: webDir,
        timeoutMs: timeoutSeconds * 1000,
      }),
    retries,
  );
  process.exit(outcome.timedOut ? 124 : outcome.exitCode);
}
