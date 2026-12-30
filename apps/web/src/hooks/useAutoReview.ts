import { autoReviewMessage, keepReviewsOn } from "@t3tools/client-runtime/agent-review";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AgentReviewThread, ModelSelection, ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import { unsavedModelPick } from "../components/chat/useApplyThreadModelPick";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

/** Gives a thread its review setup. Resolves false when nothing changed, after saying why. */
export function useAutoReview() {
  const m = useMessages();
  const startReview = useOrchestrationCommand(orchestrationEnvironment.startAgentReview, {
    reportFailure: false,
  });
  const setReview = useOrchestrationCommand(threadEnvironment.setAgentReview, {
    reportFailure: false,
  });
  return async (
    { environmentId, threadId }: ScopedThreadRef,
    review: AgentReviewThread,
    /** The composer's model pick when it is not saved on the thread yet. */
    picked?: ModelSelection,
  ): Promise<boolean> => {
    const ref = { environmentId, threadId };
    const drafts = useComposerDraftStore.getState();
    const released =
      review.mode !== "off" && picked !== undefined && unsavedModelPick(ref) === picked
        ? picked
        : undefined;
    // Release before awaiting so a follow-up sent immediately uses the agent's model.
    if (released !== undefined) drafts.releaseModelSelection(ref, released);
    const result =
      review.mode === "off"
        ? await setReview({ environmentId, input: { threadId, review } })
        : await startReview({
            environmentId,
            input: {
              threadId,
              ...keepReviewsOn(review),
              ...(picked === undefined ? {} : { picked }),
            },
          });
    if (result._tag === "Success") {
      const outcome = "startsWhenIdle" in result.value ? result.value : "off";
      if (outcome !== "off" && outcome.picked !== undefined) {
        // The pick reviews now, so new threads go back to the agent's model.
        useComposerDraftStore.getState().setStickyModelSelection(outcome.picked.agent);
      } else if (released !== undefined && outcome !== "off") {
        useComposerDraftStore.getState().restoreModelSelection(ref, released);
      }
      toastManager.add({ type: "success", title: autoReviewMessage(outcome, m) });
      return true;
    }
    if (released !== undefined) {
      useComposerDraftStore.getState().restoreModelSelection(ref, released);
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to change reviews")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
    return false;
  };
}
