// oxlint-disable effecttsgo/node-builtin-import -- Standalone launcher for the check commands, which run outside any Effect runtime.
import * as NodeURL from "node:url";

/** Set to 1 (or true) to run the tsgo checks at normal priority. */
const TSGO_LOW_PRIORITY_OPT_OUT = "T3_NO_TSGO_LOW_PRIORITY";

export const shouldLowerTsgoPriority = (env: NodeJS.ProcessEnv = process.env): boolean => {
  const optOut = env[TSGO_LOW_PRIORITY_OPT_OUT]?.trim().toLowerCase();
  if (optOut !== undefined && optOut !== "" && optOut !== "0" && optOut !== "false") {
    return false;
  }
  const ci = env.CI?.trim().toLowerCase();
  return ci === undefined || ci === "" || ci === "0" || ci === "false";
};

export const lowPriorityCommand = (
  command: string,
  args: ReadonlyArray<string>,
): [command: string, args: Array<string>] => [
  process.execPath,
  [NodeURL.fileURLToPath(new URL("./run-low-priority.ts", import.meta.url)), command, ...args],
];
