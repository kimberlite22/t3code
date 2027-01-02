// oxlint-disable effecttsgo/node-builtin-import -- a git hook entry point: it only spawns the linter and passes its exit code on
// Lints the staged files with the Effect build of Oxlint.
// A worktree's hook runs the main checkout's `vp`, which points NODE_PATH at that checkout's
// packages. The linter would load its Oxlint from there, so this starts it from this checkout
// with NODE_PATH cleared.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { lowPriorityCommand, shouldLowerTsgoPriority } from "./lib/tsgo-priority.ts";

const { NODE_PATH: _mainCheckoutPackages, ...env } = process.env;
const root = NodePath.join(import.meta.dirname, "..");
const [command, args] = [
  process.execPath,
  [
    NodePath.join(root, "node_modules/@effect/tsgo/dist/effect-tsgo.cjs"),
    "vp",
    "lint",
    "--no-error-on-unmatched-pattern",
    ...process.argv.slice(2),
  ],
];
const [spawnCommand, spawnArgs] = shouldLowerTsgoPriority(env)
  ? lowPriorityCommand(command, args)
  : [command, args];
const result = NodeChildProcess.spawnSync(spawnCommand, spawnArgs, {
  cwd: root,
  env,
  stdio: "inherit",
});
process.exitCode = result.status ?? 1;
