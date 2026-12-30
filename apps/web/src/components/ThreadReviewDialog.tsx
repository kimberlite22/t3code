import { useAtomValue } from "@effect/atom-react";
import {
  agentReviewRoundLimitLabel,
  agentReviewRoundLimits,
} from "@t3tools/client-runtime/agent-review";
import type { ModelSelection, ScopedThreadRef } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useId, useState } from "react";
import { create } from "zustand";

import { useAutoReview } from "../hooks/useAutoReview";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { getAppModelOptionsForInstance } from "../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "../providerInstances";
import { readThreadShell } from "../state/entities";
import { providersIgnoringCheckedAtAtom } from "../state/server";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settings/settingsLayout";
import { DialogWindow } from "./DialogWindow";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Label } from "./ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Textarea } from "./ui/textarea";

const useRequest = create<{ readonly thread: ScopedThreadRef | null }>(() => ({ thread: null }));

export const openThreadReviewDialog = (thread: ScopedThreadRef) =>
  useRequest.setState({ thread: { ...thread } });

export function ThreadReviewDialogHost() {
  const thread = useRequest((state) => state.thread);
  if (thread === null) return null;
  const close = () => {
    if (useRequest.getState().thread === thread) useRequest.setState({ thread: null });
  };
  return (
    <DialogWindow key={`${thread.environmentId}:${thread.threadId}`} onWindowClosed={close}>
      <ThreadReviewDialog thread={thread} close={close} />
    </DialogWindow>
  );
}

const FOLLOW_SETTINGS = "settings";

function ThreadReviewDialog(props: {
  readonly thread: ScopedThreadRef;
  readonly close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const autoReview = useAutoReview();
  const [current] = useState(() => readThreadShell(props.thread)?.agentReview);
  const [rounds, setRounds] = useState(
    current?.maxRounds === undefined ? FOLLOW_SETTINGS : String(current.maxRounds),
  );
  const [checks, setChecks] = useState(current?.checks ?? "");
  const [reviewer, setReviewer] = useState(current?.reviewer);
  const [busy, setBusy] = useState(false);
  const roundOptions = [
    { value: FOLLOW_SETTINGS, label: gt`Follow settings` },
    ...agentReviewRoundLimits(current?.maxRounds ?? null).map((limit) => ({
      value: String(limit),
      label: agentReviewRoundLimitLabel(limit, m),
    })),
  ];
  const save = async () => {
    setBusy(true);
    const saved = await autoReview(props.thread, {
      mode: "on",
      ...(rounds === FOLLOW_SETTINGS
        ? {}
        : { maxRounds: rounds === "null" ? null : Number(rounds) }),
      ...(checks.trim() === "" ? {} : { checks: checks.trim() }),
      ...(reviewer === undefined ? {} : { reviewer }),
    });
    if (saved) props.close();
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
            <T>Reviews for this thread</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between gap-4">
              <Label render={<span />}>
                <T>Reviewer</T>
              </Label>
              <ReviewerPicker thread={props.thread} reviewer={reviewer} onChange={setReviewer} />
            </div>
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor={`${id}-rounds`}>
                <T>Review rounds</T>
              </Label>
              <Select
                value={rounds}
                onValueChange={(value) => {
                  if (value !== null) setRounds(value);
                }}
              >
                <SelectTrigger id={`${id}-rounds`} size="sm" className="w-44">
                  <SelectValue>
                    {(value: string) =>
                      roundOptions.find((option) => option.value === value)?.label
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {roundOptions.map((option) => (
                    <SelectItem key={option.value} hideIndicator value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-checks`}>
                <T>Custom checks, every time the agent stops</T>
              </Label>
              <Textarea
                id={`${id}-checks`}
                dir="auto"
                autoFocus
                rows={5}
                placeholder={gt`Don't stop for things you can do without me.`}
                value={checks}
                onChange={(event) => setChecks(event.target.value)}
              />
            </div>
          </div>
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

/** One model for this thread, or the reviewers in settings while none is picked. */
function ReviewerPicker(props: {
  readonly thread: ScopedThreadRef;
  readonly reviewer: ModelSelection | undefined;
  readonly onChange: (reviewer: ModelSelection | undefined) => void;
}) {
  const gt = useGT();
  const { environmentId } = props.thread;
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const [projectId] = useState(() => readThreadShell(props.thread)?.projectId ?? null);
  const shown = props.reviewer ?? NO_PROVIDER_MODEL_SELECTION;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const optionsByInstance = new Map(
    entries.map((entry) => [
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === shown.instanceId ? shown.model : null,
        { keepHiddenSelection: true },
      ),
    ]),
  );
  return (
    <div className="flex min-w-0 items-center gap-1">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={shown.instanceId}
        model={shown.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={optionsByInstance}
        isComposerOwned={false}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={gt`Reviewer`}
        {...(props.reviewer === undefined ? { triggerLabel: gt`Follow settings` } : {})}
        onInstanceModelChange={(instanceId, model) => {
          // Picking the same model again keeps its effort and other options.
          if (instanceId === shown.instanceId && model === shown.model) return;
          props.onChange(createModelSelection(instanceId, model));
        }}
      />
      {props.reviewer === undefined ? null : (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Use the reviewers in settings`}
          onClick={() => props.onChange(undefined)}
        >
          <XIcon />
        </Button>
      )}
    </div>
  );
}
