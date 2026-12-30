import {
  autoReviewArguments,
  autoReviewMessage,
  keepReviewsOn,
} from "@t3tools/client-runtime/agent-review";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { AgentReviewThread } from "@t3tools/contracts";
import { parseAutoReviewCommand } from "@t3tools/shared/composerTrigger";
import { msg, type M } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";

/** Gives a thread its review setup. Resolves false when nothing changed, after saying why. */
export async function runAutoReview(
  { environmentId, id: threadId }: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  review: AgentReviewThread,
  m: M,
): Promise<boolean> {
  const quiet = { reportFailure: false };
  const result =
    review.mode === "off"
      ? await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setAgentReview,
          { environmentId, input: { threadId, review } },
          quiet,
        )
      : await runAtomCommand(
          appAtomRegistry,
          orchestrationEnvironment.startAgentReview,
          { environmentId, input: { threadId, ...keepReviewsOn(review) } },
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

/** One line, typed like the arguments of `/autoreview`, because a phone's prompt has one field. */
export const customizeReviews = (thread: EnvironmentThreadShell, m: M) =>
  void Dialog.prompt({
    title: m(msg("Reviews for this thread")),
    message: m(msg("Rounds, 0 for no limit, then your custom checks")),
    initialValue: autoReviewArguments(thread.agentReview),
    confirmText: m(msg("Save and turn on")),
    onConfirm: (text) => {
      const review = parseAutoReviewCommand(`/autoreview ${text}`);
      if (review !== null) void runAutoReview(thread, review, m);
    },
  });
