// oxlint-disable effecttsgo/node-builtin-import -- Stop records must flush synchronously on process exit.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export type ServerStopReason =
  | "shutdown"
  | "signal"
  | "service_launcher_stop"
  | "launcher_lost"
  | "crash";

interface LifecycleStartEntry {
  readonly event: "start";
  readonly at: string;
  readonly pid: number;
  readonly ppid: number;
  readonly ownerId: string;
  readonly serverVersion: string;
  readonly mode: string;
  readonly execPath: string;
  readonly previousExit?: {
    readonly recorded: false;
    readonly pid: number;
    readonly startedAt: string;
    readonly serverVersion: string;
    readonly mode: string;
  };
}

interface LifecycleStopEntry {
  readonly event: "stop";
  readonly at: string;
  readonly pid: number;
  readonly ownerId: string;
  readonly reason: ServerStopReason;
  readonly detail?: string;
  readonly uptimeMs: number;
}

type LifecycleEntry = LifecycleStartEntry | LifecycleStopEntry;

const TAIL_BYTES = 8192;
let notedStop: { readonly reason: ServerStopReason; readonly detail?: string } | undefined;

/** Records the first shutdown cause so teardown does not overwrite a signal or crash reason. */
export function noteServerStopReason(reason: ServerStopReason, detail?: string): void {
  if (notedStop !== undefined) return;
  notedStop = detail === undefined ? { reason } : { reason, detail };
}

function readLastEntry(logPath: string): LifecycleEntry | null {
  try {
    const fd = NodeFS.openSync(logPath, "r");
    try {
      const size = NodeFS.fstatSync(fd).size;
      if (size === 0) return null;
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.allocUnsafe(length);
      NodeFS.readSync(fd, buffer, 0, length, size - length);
      const lines = buffer
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const last = lines.at(-1);
      if (last === undefined) return null;
      const parsed: unknown = JSON.parse(last);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("event" in parsed) ||
        (parsed.event !== "start" && parsed.event !== "stop")
      ) {
        return null;
      }
      return parsed as LifecycleEntry;
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function appendEntry(logPath: string, entry: LifecycleEntry): void {
  try {
    NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
    NodeFS.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Lifecycle logging must never block startup or shutdown.
  }
}

/** Appends durable start and stop records to `<logsDir>/server-lifecycle.ndjson`. */
export const recordServerLifecycle = Effect.fn("serverLifecycleLog.record")(function* (input: {
  readonly logsDir: string;
  readonly serverVersion: string;
  readonly mode: string;
  readonly ownerId: string;
}) {
  const logPath = NodePath.join(input.logsDir, "server-lifecycle.ndjson");
  const startedAt = yield* DateTime.now;
  const startedAtMs = DateTime.toEpochMillis(startedAt);
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      notedStop = undefined;
      const previous = readLastEntry(logPath);
      const startEntry: LifecycleStartEntry = {
        event: "start",
        at: DateTime.formatIso(startedAt),
        pid: process.pid,
        ppid: process.ppid,
        ownerId: input.ownerId,
        serverVersion: input.serverVersion,
        mode: input.mode,
        execPath: process.execPath,
        ...(previous?.event === "start"
          ? {
              previousExit: {
                recorded: false as const,
                pid: previous.pid,
                startedAt: previous.at,
                serverVersion: previous.serverVersion,
                mode: previous.mode,
              },
            }
          : {}),
      };
      appendEntry(logPath, startEntry);

      let stopWritten = false;
      const writeStop = (fallbackReason: ServerStopReason, fallbackDetail?: string) => {
        if (stopWritten) return;
        stopWritten = true;
        const reason = notedStop?.reason ?? fallbackReason;
        const detail = notedStop?.detail ?? fallbackDetail;
        // oxlint-disable-next-line effecttsgo/global-date -- Sync exit handler cannot run Effect.
        const stoppedAt = new Date();
        appendEntry(logPath, {
          event: "stop",
          at: stoppedAt.toISOString(),
          pid: process.pid,
          ownerId: input.ownerId,
          reason,
          ...(detail === undefined ? {} : { detail }),
          uptimeMs: Math.max(0, stoppedAt.getTime() - startedAtMs),
        });
      };

      const onSigterm = () => noteServerStopReason("signal", "SIGTERM");
      const onSigint = () => noteServerStopReason("signal", "SIGINT");
      const onSighup = () => noteServerStopReason("signal", "SIGHUP");
      const onUncaught = (error: unknown, origin: string) => {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        noteServerStopReason("crash", `${origin}: ${message}`);
      };
      const onExit = (code: number) => {
        writeStop(code === 0 ? "shutdown" : "crash", `exitCode=${code}`);
      };

      process.on("SIGTERM", onSigterm);
      process.on("SIGINT", onSigint);
      process.on("SIGHUP", onSighup);
      process.on("uncaughtExceptionMonitor", onUncaught);
      process.on("exit", onExit);

      return {
        logPath,
        writeStop,
        cleanup: () => {
          process.removeListener("SIGTERM", onSigterm);
          process.removeListener("SIGINT", onSigint);
          process.removeListener("SIGHUP", onSighup);
          process.removeListener("uncaughtExceptionMonitor", onUncaught);
          process.removeListener("exit", onExit);
        },
      };
    }),
    (handle) =>
      Effect.sync(() => {
        handle.writeStop("shutdown");
        handle.cleanup();
      }),
  );
});
