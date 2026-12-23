#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Standalone CLI wrapper around e2e run.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { vitePlusCommand } from "./check-changed-command.ts";

const FLAGS_WITH_VALUE = new Set([
  "--target",
  "-t",
  "--grep",
  "-g",
  "--reporter",
  "--output",
  "--workers",
  "--retries",
  "--timeout",
  "--config",
]);

const WEB_PATTERN = /\bWEB\b|platforms\s*:\s*\[[^\]]*["']web["']/;
const IOS_PATTERN = /\bIOS\b|\bt3-mobile\.ts\b|platforms\s*:\s*\[[^\]]*["']ios["']/;

/**
 * Infers `--target` names from explicitly passed `.e2e.ts` scenario files when `--target` was not
 * already specified, so web-only runs do not boot the iOS / Metro target.
 */
export function inferScenarioTargets(
  args: ReadonlyArray<string>,
  scriptsDir: string,
): ReadonlyArray<string> {
  const files: Array<string> = [];
  let skipNext = false;
  let afterDoubleDash = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!afterDoubleDash) {
      if (arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (arg === "--target" || arg === "-t" || arg.startsWith("--target=")) {
        return [];
      }
      if (FLAGS_WITH_VALUE.has(arg)) {
        skipNext = true;
        continue;
      }
      if (arg.startsWith("-")) continue;
    }
    if (!arg.endsWith(".e2e.ts")) continue;
    const resolved = NodePath.resolve(scriptsDir, arg);
    if (NodeFS.existsSync(resolved)) files.push(resolved);
  }
  if (files.length === 0) return [];

  const targets = new Set<string>();
  for (const file of files) {
    const source = NodeFS.readFileSync(file, "utf8");
    const usesWeb = WEB_PATTERN.test(source);
    const usesIos = IOS_PATTERN.test(source);
    if (!usesWeb && !usesIos) return [];
    if (usesWeb) targets.add("web");
    if (usesIos) targets.add("ios");
  }
  return [...targets];
}

if (import.meta.main) {
  const scriptsDir = import.meta.dirname;
  const userArgs = process.argv.slice(2);
  const inferred = inferScenarioTargets(userArgs, scriptsDir);
  const targetArgs = inferred.flatMap((target) => ["--target", target]);
  const [command, commandArgs] = vitePlusCommand(["exec", "e2e", "run", ...targetArgs, ...userArgs]);
  const result = NodeChildProcess.spawnSync(command, commandArgs, {
    cwd: scriptsDir,
    stdio: "inherit",
    env: { ...process.env, E2E_TELEMETRY_DISABLED: "1" },
  });
  process.exit(result.status ?? 1);
}
