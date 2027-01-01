import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { type AtomCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CHECKER_TEXTS,
  checkerArguments,
  type CheckerCommands,
  type CheckerOutcome,
  checkerSetupFromArguments,
  runCheckerAction,
  setUpChecker as setUp,
  type ThreadChecker,
  type ThreadCheckerAction,
  type ThreadCheckerRequest,
} from "@t3tools/client-runtime/thread-checkers";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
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

const quietly =
  <Input, Result, Failure>(command: AtomCommand<Input, Result, Failure>) =>
  (input: Input) =>
    runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });

const commands = (): CheckerCommands => ({
  startAgentReview: quietly(orchestrationEnvironment.startAgentReview),
  wingmanLook: quietly(orchestrationEnvironment.wingmanLook),
  setAgentReview: quietly(threadEnvironment.setAgentReview),
  setWingman: quietly(threadEnvironment.setWingman),
});

/** Says how it went. False when nothing changed. */
function report(outcome: CheckerOutcome, m: M): boolean {
  if (outcome.changed) {
    if (outcome.message !== null) Dialog.alert(outcome.message);
  } else {
    Dialog.alert(
      outcome.title,
      errorDisplayMessage(outcome.error, m) ?? m(msg("The thread could not be changed.")),
    );
  }
  return outcome.changed;
}

/** Checks a thread once or gives it its setup. Resolves false when nothing changed. */
export async function setUpChecker(
  { environmentId, id: threadId }: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  request: ThreadCheckerRequest,
  m: M,
  /** The composer's model pick when it is not saved on the thread yet. */
  picked?: ModelSelection,
): Promise<boolean> {
  const draftKey = scopedThreadKey(environmentId, threadId);
  const pick = picked && {
    model: picked,
    release: () => {
      if (getComposerDraftSnapshot(draftKey).modelSelection !== picked) return false;
      releaseComposerDraftModelSelection(draftKey, picked);
      return true;
    },
    restore: () => restoreComposerDraftModelSelection(draftKey, picked),
  };
  return report(await setUp(commands(), { environmentId, threadId }, request, m, pick), m);
}

/** One line, typed like the arguments of the command, because a phone's prompt has one field. */
export const customizeChecker = (thread: EnvironmentThreadShell, checker: ThreadChecker, m: M) =>
  void Dialog.prompt({
    title: m(CHECKER_TEXTS[checker].customize),
    message: m(CHECKER_TEXTS[checker].customizeHint),
    initialValue: checkerArguments(checker, thread),
    confirmText: m(msg("Save and turn on")),
    onConfirm: (text) => {
      const setup = checkerSetupFromArguments(checker, text, thread);
      if (setup !== null) void setUpChecker(thread, setup, m);
    },
  });

export const changeChecker = async (
  thread: EnvironmentThreadShell,
  {
    checker,
    action,
  }: ThreadCheckerAction & { readonly action: Exclude<ThreadCheckerAction["action"], "customize"> },
  m: M,
): Promise<boolean> =>
  report(
    await runCheckerAction(
      commands(),
      { environmentId: thread.environmentId, threadId: thread.id },
      { checker, action },
      thread,
      m,
    ),
    m,
  );
