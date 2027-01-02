#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Standalone CLI wrapper around vp check.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { vitePlusCommand } from "./check-changed-command.ts";
import { lowPriorityCommand, shouldLowerTsgoPriority } from "./lib/tsgo-priority.ts";

const normalizePath = (value: string) =>
  value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");

/** Runs @t3tools/marketing typecheck only when checking the whole workspace or marketing paths. */
export function shouldCheckMarketing(args: ReadonlyArray<string>): boolean {
  const paths: Array<string> = [];
  let afterDoubleDash = false;
  for (const arg of args) {
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) continue;
    paths.push(
      normalizePath(NodePath.relative(process.cwd(), NodePath.resolve(normalizePath(arg)))),
    );
  }
  if (paths.length === 0) return true;
  return paths.some(
    (file) =>
      file === "" ||
      file === "." ||
      file === "apps" ||
      file === "apps/marketing" ||
      file.startsWith("apps/marketing/"),
  );
}

const run = (args: ReadonlyArray<string>, lowerPriority = false): number => {
  const [command, commandArgs] = vitePlusCommand(args);
  const [spawnCommand, spawnArgs] =
    lowerPriority && shouldLowerTsgoPriority()
      ? lowPriorityCommand(command, commandArgs)
      : [command, commandArgs];
  const result = NodeChildProcess.spawnSync(spawnCommand, spawnArgs, { stdio: "inherit" });
  return result.status ?? 1;
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (!args.includes("--continue-on-error")) args.unshift("--continue-on-error");
  if (shouldCheckMarketing(args)) {
    const marketingExit = run(["run", "--filter", "@t3tools/marketing", "typecheck"]);
    if (marketingExit !== 0) process.exit(marketingExit);
  }
  process.exit(run(["exec", "effect-tsgo", "vp", "check", ...args], true));
}
