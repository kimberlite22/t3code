// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone launcher spawned by the check commands before any Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

// Lower this launcher before starting the command so every process it starts, including tsgo,
// inherits the lower priority. A failure to lower it must not stop the check from running.
try {
  NodeOS.setPriority(process.pid, NodeOS.constants.priority.PRIORITY_BELOW_NORMAL);
} catch {
  // Continue at the current priority.
}

const [command, ...args] = process.argv.slice(2);
if (command === undefined) {
  console.error("run-low-priority: missing command");
  process.exit(1);
}
const result = NodeChildProcess.spawnSync(command, args, { stdio: "inherit" });
if (result.error !== undefined) {
  console.error(result.error.message);
  process.exit(1);
}
if (result.signal !== null) {
  process.kill(process.pid, result.signal);
  process.exit(1);
}
process.exit(result.status ?? 1);
