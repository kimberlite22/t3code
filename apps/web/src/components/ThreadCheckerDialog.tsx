import { useAtomValue } from "@effect/atom-react";
import {
  agentReviewRoundLimitLabel,
  agentReviewRoundLimits,
} from "@t3tools/client-runtime/agent-review";
import { CHECKER_TEXTS, type ThreadChecker } from "@t3tools/client-runtime/thread-checkers";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useId, useState } from "react";
import { create } from "zustand";

import { useEnvironmentSettings } from "../hooks/useSettings";
import { useSetUpChecker } from "../hooks/useThreadCheckers";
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
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";

const useRequest = create<{
  readonly request: { readonly thread: ScopedThreadRef; readonly checker: ThreadChecker } | null;
}>(() => ({ request: null }));

export const openThreadCheckerDialog = (thread: ScopedThreadRef, checker: ThreadChecker) =>
  useRequest.setState({ request: { thread, checker } });

export function ThreadCheckerDialogHost() {
  const request = useRequest((state) => state.request);
  if (request === null) return null;
  const { thread, checker } = request;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow
      key={`${checker}:${thread.environmentId}:${thread.threadId}`}
      onWindowClosed={close}
    >
      {checker === "review" ? (
        <ReviewDialog thread={thread} close={close} />
      ) : (
        <WingmanDialog thread={thread} close={close} />
      )}
    </DialogWindow>
  );
}

const FOLLOW_SETTINGS = "settings";

interface CheckerDialogProps {
  readonly thread: ScopedThreadRef;
  readonly close: () => void;
}

function ReviewDialog({ thread, close }: CheckerDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const setUp = useSetUpChecker();
  const [current] = useState(() => readThreadShell(thread)?.agentReview);
  const [rounds, setRounds] = useState(
    current?.maxRounds === undefined ? FOLLOW_SETTINGS : String(current.maxRounds),
  );
  const [checks, setChecks] = useState(current?.checks ?? "");
  const [reviewer, setReviewer] = useState(current?.reviewer);
  const roundOptions = [
    { value: FOLLOW_SETTINGS, label: gt`Follow settings` },
    ...agentReviewRoundLimits(current?.maxRounds ?? null).map((limit) => ({
      value: String(limit),
      label: agentReviewRoundLimitLabel(limit, m),
    })),
  ];
  return (
    <CheckerDialog
      title={m(CHECKER_TEXTS.review.customize)}
      close={close}
      save={() =>
        setUp(thread, {
          checker: "review",
          setup: {
            mode: "on",
            ...(rounds === FOLLOW_SETTINGS
              ? {}
              : { maxRounds: rounds === "null" ? null : Number(rounds) }),
            ...(checks.trim() === "" ? {} : { checks: checks.trim() }),
            ...(reviewer === undefined ? {} : { reviewer }),
          },
        })
      }
    >
      <div className="flex items-center justify-between gap-4">
        <Label render={<span />}>
          <T>Reviewer</T>
        </Label>
        <CheckerModelPicker
          thread={thread}
          model={reviewer}
          label={gt`Reviewer`}
          resetLabel={gt`Use the reviewers in settings`}
          onChange={setReviewer}
        />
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
              {(value: string) => roundOptions.find((option) => option.value === value)?.label}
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
      <ChecksField
        label={gt`Custom checks, every time the agent stops`}
        placeholder={gt`Don't stop for things you can do without me.`}
        value={checks}
        onChange={setChecks}
      />
    </CheckerDialog>
  );
}

function WingmanDialog({ thread, close }: CheckerDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const setUp = useSetUpChecker();
  const defaults = useEnvironmentSettings(thread.environmentId).wingman;
  const [current] = useState(() => readThreadShell(thread)?.wingman);
  const [minutes, setMinutes] = useState(String(current?.everyMinutes ?? ""));
  const [checks, setChecks] = useState(current?.checks ?? "");
  const [model, setModel] = useState(current?.model);
  const [ownAgent, setOwnAgent] = useState(current?.agent);
  const agent = ownAgent ?? defaults.agent;
  const everyMinutes = Number(minutes);
  return (
    <CheckerDialog
      title={m(CHECKER_TEXTS.wingman.customize)}
      close={close}
      save={() =>
        setUp(thread, {
          checker: "wingman",
          setup: {
            mode: "on",
            ...(Number.isInteger(everyMinutes) && everyMinutes >= 1 ? { everyMinutes } : {}),
            ...(ownAgent === undefined ? {} : { agent: ownAgent }),
            ...(checks.trim() === "" ? {} : { checks: checks.trim() }),
            ...(model === undefined ? {} : { model }),
          },
        })
      }
    >
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={`${id}-agent`}>
          <T>Run as an agent</T>
        </Label>
        <Switch id={`${id}-agent`} checked={agent} onCheckedChange={setOwnAgent} />
      </div>
      <div className="flex items-center justify-between gap-4">
        <Label render={<span />}>
          <T>Model</T>
        </Label>
        <CheckerModelPicker
          thread={thread}
          model={model}
          label={gt`Model`}
          resetLabel={gt`Use the model in settings`}
          textGenerationOnly={!agent}
          onChange={setModel}
        />
      </div>
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={`${id}-minutes`}>
          <T>Minutes between looks</T>
        </Label>
        <Input
          id={`${id}-minutes`}
          type="number"
          size="sm"
          min={1}
          step={1}
          className="w-20"
          placeholder={String(defaults.everyMinutes)}
          value={minutes}
          onChange={(event) => setMinutes(event.target.value)}
        />
      </div>
      <ChecksField
        label={gt`What to watch for in this thread`}
        placeholder={gt`Stay out of the login code.`}
        value={checks}
        onChange={setChecks}
      />
    </CheckerDialog>
  );
}

function ChecksField(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{props.label}</Label>
      <Textarea
        id={id}
        dir="auto"
        autoFocus
        rows={5}
        placeholder={props.placeholder}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </div>
  );
}

function CheckerDialog(props: {
  readonly title: string;
  readonly close: () => void;
  /** Resolves false when nothing changed, which keeps the dialog open. */
  readonly save: () => Promise<boolean>;
  readonly children: React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    if (await props.save()) props.close();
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
          <DialogTitle>{props.title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">{props.children}</div>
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

/** One model for this thread, or what settings say while none is picked. */
function CheckerModelPicker(props: {
  readonly thread: ScopedThreadRef;
  readonly model: ModelSelection | undefined;
  readonly label: string;
  readonly resetLabel: string;
  readonly textGenerationOnly?: boolean;
  readonly onChange: (model: ModelSelection | undefined) => void;
}) {
  const gt = useGT();
  const { environmentId } = props.thread;
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const [projectId] = useState(() => readThreadShell(props.thread)?.projectId ?? null);
  const shown = props.model ?? NO_PROVIDER_MODEL_SELECTION;
  const entries = providerInstanceEntriesFor(
    props.textGenerationOnly
      ? providers.filter((provider) => provider.supportsTextGeneration !== false)
      : providers,
    settings,
    projectId,
  );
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
        settingLabel={props.label}
        {...(props.model === undefined ? { triggerLabel: gt`Follow settings` } : {})}
        onInstanceModelChange={(instanceId, model) => {
          // Picking the same model again keeps its effort and other options.
          if (instanceId === shown.instanceId && model === shown.model) return;
          props.onChange(createModelSelection(instanceId, model));
        }}
      />
      {props.model === undefined ? null : (
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={props.resetLabel}
          onClick={() => props.onChange(undefined)}
        >
          <XIcon />
        </Button>
      )}
    </div>
  );
}
