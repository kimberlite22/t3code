import { DESKTOP_CLI_SHIM_MARKER, renderWindowsCliShim } from "@t3tools/shared/windowsCliShim";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";

const PACKAGED_ASAR_ENTRY = /[\\/](?:server|app)\.asar[\\/]/i;

/**
 * Refreshes `<baseDir>/bin/t3.cmd` when a packaged Windows Electron build runs the server headless
 * without opening the desktop app, keeping custom user wrappers untouched.
 */
export const refreshPackagedWindowsCliShim = Effect.fn("cli.refreshPackagedWindowsCliShim")(
  function* (
    baseDir: string,
    overrides?: {
      readonly platform?: NodeJS.Platform;
      readonly isElectron?: boolean;
      readonly executable?: string;
      readonly entry?: string | undefined;
    },
  ) {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Detects packaged Electron runtime.
    const platform = overrides?.platform ?? process.platform;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Detects packaged Electron runtime.
    const isElectron = overrides?.isElectron ?? process.versions.electron !== undefined;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Reads current executable path.
    const executable = overrides?.executable ?? process.execPath;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Reads packaged entry path.
    const entry = overrides?.entry ?? process.argv[1];
    if (
      platform !== "win32" ||
      !isElectron ||
      entry === undefined ||
      !PACKAGED_ASAR_ENTRY.test(entry)
    ) {
      return;
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const shimPath = path.join(baseDir, "bin", "t3.cmd");
    const existing = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isSome(existing) && !existing.value.includes(DESKTOP_CLI_SHIM_MARKER)) {
      yield* Effect.logWarning("leaving a t3.cmd launcher not written by T3 Code", { shimPath });
      return;
    }
    const content = renderWindowsCliShim({ executable, entry, shimPath, t3Home: baseDir });
    if (Option.getOrUndefined(existing) === content) return;

    yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Names unique temp staging file.
    const staging = `${shimPath}.${process.pid}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
    yield* fs.writeFileString(staging, content, { mode: 0o755 });
    yield* fs.rename(staging, shimPath);
    yield* Effect.logInfo("refreshed packaged Windows t3.cmd launcher", { shimPath });
  },
  Effect.catch((error) =>
    Effect.logWarning("could not refresh packaged Windows t3.cmd launcher", { error }),
  ),
);
