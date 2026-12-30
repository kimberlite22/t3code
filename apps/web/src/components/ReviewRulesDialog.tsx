import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { create } from "zustand";

import { useAutoReview } from "../hooks/useAutoReview";
import { readThreadShell } from "../state/entities";
import { DialogWindow } from "./DialogWindow";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Textarea } from "./ui/textarea";

const useRequest = create<{ readonly thread: ScopedThreadRef | null }>(() => ({ thread: null }));

export const openReviewRulesDialog = (thread: ScopedThreadRef) =>
  useRequest.setState({ thread: { ...thread } });

export function ReviewRulesDialogHost() {
  const thread = useRequest((state) => state.thread);
  if (thread === null) return null;
  const close = () => {
    if (useRequest.getState().thread === thread) useRequest.setState({ thread: null });
  };
  return (
    <DialogWindow key={`${thread.environmentId}:${thread.threadId}`} onWindowClosed={close}>
      <ReviewRulesDialog thread={thread} close={close} />
    </DialogWindow>
  );
}

function ReviewRulesDialog(props: {
  readonly thread: ScopedThreadRef;
  readonly close: () => void;
}) {
  const gt = useGT();
  const autoReview = useAutoReview();
  const [rules, setRules] = useState(() => readThreadShell(props.thread)?.agentReviewRules ?? "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    if (await autoReview(props.thread, { mode: "on", rules: rules.trim() })) props.close();
    else setBusy(false);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Review rules for this thread</T>
          </DialogTitle>
          <DialogDescription>
            <T>With rules, reviewers check every time the agent stops.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Textarea
            dir="auto"
            autoFocus
            rows={5}
            aria-label={gt`Review rules for this thread`}
            placeholder={gt`Don't stop for things you can do without me.`}
            value={rules}
            onChange={(event) => setRules(event.target.value)}
          />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={props.close}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy} onClick={() => void save()}>
            <T>Save and turn on</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
