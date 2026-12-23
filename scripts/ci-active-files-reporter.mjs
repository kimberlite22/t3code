// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/no-global-process-runtime -- Minimal Vitest reporter for CI hang diagnostics.
import * as NodePath from "node:path";

/**
 * Tracks test files currently executing and prints them on SIGTERM so CI logs name any hung file
 * when a shard hits its per-attempt timeout.
 */
export default class CiActiveFilesReporter {
  #active = new Set();
  #root = process.cwd();
  #onSignal = () => {
    this.#reportActive("SIGTERM");
  };

  onInit(vitest) {
    if (vitest?.config?.root) this.#root = vitest.config.root;
    process.on("SIGTERM", this.#onSignal);
  }

  #normalize(filePath) {
    if (typeof filePath !== "string" || filePath.length === 0) return null;
    return NodePath.relative(this.#root, filePath).replaceAll("\\", "/");
  }

  onTestModuleStart(testModule) {
    const file = this.#normalize(testModule?.moduleId);
    if (file) this.#active.add(file);
  }

  onTestModuleEnd(testModule) {
    const file = this.#normalize(testModule?.moduleId);
    if (file) this.#active.delete(file);
  }

  onTestRunEnd() {
    process.off("SIGTERM", this.#onSignal);
    this.#active.clear();
  }

  #reportActive(signal) {
    const files = [...this.#active].sort();
    const body =
      files.length > 0
        ? files.map((file) => `  - ${file}`).join("\n")
        : "  (no active test module reported)";
    process.stderr.write(
      `\n[ci-active-files] Received ${signal}. Still running test files:\n${body}\n`,
    );
  }
}
