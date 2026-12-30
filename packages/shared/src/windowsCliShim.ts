export const DESKTOP_CLI_SHIM_MARKER = "Written by T3 Code: runs the desktop app's bundled t3 CLI.";

export const DESKTOP_CLI_SHIM_MOVED =
  "T3 Code has moved or been removed. Open the app once to update this command.";

/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${cmdText(value)}"`;

/** Renders the Windows `t3.cmd` launcher for a packaged desktop binary. */
export function renderWindowsCliShim(input: {
  readonly executable: string;
  readonly entry: string;
  readonly shimPath: string;
  readonly t3Home: string;
}): string {
  const utf8 = [input.executable, input.entry, input.shimPath, input.t3Home].some((value) =>
    [...value].some((character) => character.codePointAt(0)! > 0x7f),
  );
  const restore = utf8 ? ["chcp %t3_codepage% >nul"] : [];
  return [
    "@echo off",
    `rem ${DESKTOP_CLI_SHIM_MARKER}`,
    // Delayed expansion would rewrite `!name!` in paths and arguments.
    "setlocal EnableExtensions DisableDelayedExpansion",
    // Ctrl-C skips codepage restoration, so switch to UTF-8 only for non-ASCII install paths.
    ...(utf8
      ? [
          `for /f "tokens=2 delims=:." %%c in ('chcp') do set "t3_codepage=%%c"`,
          "chcp 65001 >nul",
        ]
      : []),
    `set "T3CODE_CLI_PATH=${cmdText(input.shimPath)}"`,
    `if not defined T3CODE_HOME set "T3CODE_HOME=${cmdText(input.t3Home)}"`,
    'set "ELECTRON_RUN_AS_NODE=1"',
    // Electron's Windows executable starts without stdin; this tells the CLI to reopen the console.
    'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
    // A goto, not a parenthesized block: "Program Files (x86)" would close the block early.
    `if exist ${cmdWord(input.executable)} goto run`,
    ...restore,
    `echo ${DESKTOP_CLI_SHIM_MOVED} 1>&2`,
    "exit /b 127",
    ":run",
    `${cmdWord(input.executable)} ${cmdWord(input.entry)} %*`,
    'set "t3_exit=%ERRORLEVEL%"',
    ...restore,
    "exit /b %t3_exit%",
    "",
  ].join("\r\n");
}
