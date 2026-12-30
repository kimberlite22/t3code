import { autoReviewMessage } from "@t3tools/client-runtime/agent-review";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { AutoReviewCommand } from "@t3tools/shared/composerTrigger";
import { msg, type M } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";

/** Runs `/autoreview`. Resolves false when nothing changed, after saying why. */
export async function runAutoReview(
  { environmentId, id: threadId }: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  command: AutoReviewCommand,
  m: M,
): Promise<boolean> {
  const quiet = { reportFailure: false };
  const result =
    command.mode === "off"
      ? await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setAgentReview,
          { environmentId, input: { threadId, mode: "off" } },
          quiet,
        )
      : await runAtomCommand(
          appAtomRegistry,
          orchestrationEnvironment.startAgentReview,
          {
            environmentId,
            input: {
              threadId,
              keepOn: true,
              ...(command.rules === undefined ? {} : { rules: command.rules }),
            },
          },
          quiet,
        );
  if (result._tag === "Success") {
    Dialog.alert(autoReviewMessage("startsWhenIdle" in result.value ? result.value : "off", m));
    return true;
  }
  Dialog.alert(
    m(msg("Failed to change reviews")),
    errorDisplayMessage(squashAtomCommandFailure(result), m) ??
      m(msg("The thread could not be changed.")),
  );
  return false;
}

export const editReviewRules = (thread: EnvironmentThreadShell, m: M) =>
  void Dialog.prompt({
    title: m(msg("Review rules for this thread")),
    message: m(msg("With rules, reviewers check every time the agent stops.")),
    initialValue: thread.agentReviewRules ?? "",
    confirmText: m(msg("Save and turn on")),
    onConfirm: (rules) => void runAutoReview(thread, { mode: "on", rules: rules.trim() }, m),
  });
