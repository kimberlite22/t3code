import {
  autoReviewArguments,
  autoReviewMessage,
  keepReviewsOn,
  withReviewerOf,
} from "@t3tools/client-runtime/agent-review";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { AgentReviewThread, ModelSelection } from "@t3tools/contracts";
import { parseAutoReviewCommand } from "@t3tools/shared/composerTrigger";
import { msg, type M } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { threadEnvironment } from "../../state/threads";
import {
  getComposerDraftSnapshot,
  releaseComposerDraftModelSelection,
  restoreComposerDraftModelSelection,
} from "../../state/use-composer-drafts";

/** Gives a thread its review setup. Resolves false when nothing changed, after saying why. */
export async function runAutoReview(
  { environmentId, id: threadId }: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  review: AgentReviewThread,
  m: M,
  /** The composer's model pick when it is not saved on the thread yet. */
  picked?: ModelSelection,
): Promise<boolean> {
  const quiet = { reportFailure: false };
  const draftKey = scopedThreadKey(environmentId, threadId);
  const released =
    review.mode !== "off" &&
    picked !== undefined &&
    getComposerDraftSnapshot(draftKey).modelSelection === picked
      ? picked
      : undefined;
  // Release before awaiting so a follow-up sent immediately uses the agent's model.
  if (released !== undefined) releaseComposerDraftModelSelection(draftKey, released);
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
          {
            environmentId,
            input: {
              threadId,
              ...keepReviewsOn(review),
              ...(picked === undefined ? {} : { picked }),
            },
          },
          quiet,
        );
  if (result._tag === "Success") {
    const outcome = "startsWhenIdle" in result.value ? result.value : "off";
    if (released !== undefined && outcome !== "off" && outcome.picked === undefined) {
      restoreComposerDraftModelSelection(draftKey, released);
    }
    Dialog.alert(autoReviewMessage(outcome, m));
    return true;
  }
  if (released !== undefined) restoreComposerDraftModelSelection(draftKey, released);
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
      if (review !== null) void runAutoReview(thread, withReviewerOf(thread, review), m);
    },
  });
