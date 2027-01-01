import {
  AGENT_REVIEW_APPROVALS,
  AGENT_REVIEW_FOLLOW_UPS,
  AGENT_REVIEW_LATER_ROUNDS,
  AGENT_REVIEW_TRIGGERS,
  agentReviewChecksPatch,
  agentReviewChecksText,
  agentReviewRoundLimitLabel,
  agentReviewRoundLimits,
  nextAgentReviewer,
} from "@t3tools/client-runtime/agent-review";
import {
  type AgentReviewer,
  type AgentReviewSettings,
  DEFAULT_AGENT_REVIEW_SETTINGS,
} from "@t3tools/contracts/agentReview";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { AdvancedSettings } from "./AdvancedSettings";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function AgentReviewSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { targets, connectedEnvironments } = useSettingsScope();
  const review = useScopedSettings().agentReview;
  const updateSettings = useUpdateScopedSettings();
  if (
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      ({ serverConfig }) => serverConfig?.environment.capabilities.agentReview !== true,
    )
  ) {
    return null;
  }

  const update = (patch: Partial<AgentReviewSettings>) => updateSettings({ agentReview: patch });
  const mixed = (field: keyof AgentReviewSettings) =>
    targets.some((target) => !Equal.equals(target.settings.agentReview[field], review[field]));
  /** What every row shares: its value source, whether machines disagree, and its way back. */
  const row = (field: keyof AgentReviewSettings, resetLabel: string) => ({
    serverScoped: true,
    settingKeys: ["agentReview"] as const,
    settingField: field,
    mixed: mixed(field),
    resetAction:
      mixed(field) || !Equal.equals(review[field], DEFAULT_AGENT_REVIEW_SETTINGS[field]) ? (
        <SettingResetButton
          ariaLabel={resetLabel}
          onClick={() => update({ [field]: DEFAULT_AGENT_REVIEW_SETTINGS[field] })}
        />
      ) : null,
  });
  const noReviewers = review.reviewers.length === 0;

  return (
    <SettingsSection id="agent-reviews" title={gt`Reviews`}>
      <SettingsRow
        {...row("automatic", gt`Reset automatic reviews to default`)}
        {...setting("automatic-reviews")}
        description={
          noReviewers
            ? gt`Add a reviewer to turn this on.`
            : gt`Reviewers check an agent's work when it finishes.`
        }
        control={
          <Switch
            mixed={mixed("automatic")}
            checked={mixed("automatic") ? false : review.automatic}
            disabled={noReviewers && !review.automatic}
            onCheckedChange={(checked) => update({ automatic: Boolean(checked) })}
            aria-label={gt`Automatic reviews`}
          />
        }
      />
      <SettingsRow
        {...row("reviewers", gt`Remove all reviewers`)}
        {...setting("reviewers")}
        description={gt`Each one reviews separately, all at the same time.`}
      >
        <ReviewerList
          reviewers={review.reviewers}
          onChange={(reviewers) => update({ reviewers: [...reviewers] })}
        />
      </SettingsRow>
      <SettingsRow
        {...row("checks", gt`Reset what to check to default`)}
        {...setting("review-checks")}
      >
        <ChecksTextarea
          label={gt`What to check`}
          saved={review.checks}
          text={agentReviewChecksText(review)}
          mixed={mixed("checks")}
          read={(text) => agentReviewChecksPatch(text).checks}
          onChange={(checks) => update({ checks })}
        />
      </SettingsRow>
      <SettingsRow
        {...row("followUp", gt`Reset requested changes to default`)}
        {...setting("requested-changes")}
        control={
          <OptionSelect
            label={gt`Requested changes`}
            value={mixed("followUp") ? null : review.followUp}
            options={Object.entries(AGENT_REVIEW_FOLLOW_UPS).map(([value, label]) => ({
              value: value as AgentReviewSettings["followUp"],
              label: m(label),
            }))}
            onChange={(followUp) => update({ followUp })}
          />
        }
      />
      {review.followUp === "fix" || mixed("followUp") ? (
        <SettingsRow
          {...row("maxRounds", gt`Reset review rounds to default`)}
          {...setting("review-rounds")}
          description={
            review.maxRounds === null
              ? review.trigger === "changes"
                ? gt`Work goes back and forth until the reviewers approve or the agent changes nothing.`
                : gt`Work goes back and forth until the reviewers approve.`
              : gt`The agent fixes what the last round asked for, and that fix is not reviewed.`
          }
          control={
            <OptionSelect
              label={gt`Review rounds`}
              value={mixed("maxRounds") ? null : String(review.maxRounds)}
              options={agentReviewRoundLimits(review.maxRounds).map((limit) => ({
                value: String(limit),
                label: agentReviewRoundLimitLabel(limit, m),
              }))}
              onChange={(limit) => update({ maxRounds: limit === "null" ? null : Number(limit) })}
            />
          }
        />
      ) : null}
      {review.followUp === "fix" || mixed("followUp") ? (
        <SettingsRow
          {...row("laterRounds", gt`Reset later rounds to default`)}
          {...setting("later-review-rounds")}
          description={gt`A new reviewer looks with fresh eyes. The same one remembers what it already checked.`}
          control={
            <OptionSelect
              label={gt`Later rounds`}
              value={mixed("laterRounds") ? null : review.laterRounds}
              options={Object.entries(AGENT_REVIEW_LATER_ROUNDS).map(([value, label]) => ({
                value: value as AgentReviewSettings["laterRounds"],
                label: m(label),
              }))}
              onChange={(laterRounds) => update({ laterRounds })}
            />
          }
        />
      ) : null}
      <AdvancedSettings
        targetIds={[
          setting("reviewed-turns").id,
          setting("turns-per-review").id,
          setting("review-approval").id,
          setting("review-own-model").id,
        ]}
      >
        <SettingsRow
          {...row("trigger", gt`Reset reviewed turns to default`)}
          {...setting("reviewed-turns")}
          control={
            <OptionSelect
              label={gt`Reviewed turns`}
              value={mixed("trigger") ? null : review.trigger}
              options={Object.entries(AGENT_REVIEW_TRIGGERS).map(([value, label]) => ({
                value: value as AgentReviewSettings["trigger"],
                label: m(label),
              }))}
              onChange={(trigger) => update({ trigger })}
            />
          }
        />
        <SettingsRow
          {...row("everyTurns", gt`Reset turns per review to default`)}
          {...setting("turns-per-review")}
          description={gt`An automatic review waits until this many turns are unreviewed, then covers them together.`}
          control={
            <NumberField
              key={review.everyTurns}
              size="sm"
              min={1}
              step={1}
              {...(mixed("everyTurns") ? {} : { defaultValue: review.everyTurns })}
              onValueCommitted={(value) => {
                if (value !== null && value >= 1) update({ everyTurns: Math.round(value) });
              }}
            >
              <NumberFieldGroup>
                <NumberFieldDecrement aria-label={gt`Fewer turns per review`} />
                <NumberFieldInput
                  aria-label={gt`Turns per review`}
                  onKeyDown={commitNumberFieldOnEnter}
                />
                <NumberFieldIncrement aria-label={gt`More turns per review`} />
              </NumberFieldGroup>
            </NumberField>
          }
        />
        <SettingsRow
          {...row("approval", gt`Reset who must approve to default`)}
          {...setting("review-approval")}
          control={
            <OptionSelect
              label={gt`Who must approve`}
              value={mixed("approval") ? null : review.approval}
              options={Object.entries(AGENT_REVIEW_APPROVALS).map(([value, label]) => ({
                value: value as AgentReviewSettings["approval"],
                label: m(label),
              }))}
              onChange={(approval) => update({ approval })}
            />
          }
        />
        <SettingsRow
          {...row("skipOwnModel", gt`Reset skipping the agent's own model to default`)}
          {...setting("review-own-model")}
          description={gt`Leaves out a reviewer that runs the same model as the agent, if another one can review.`}
          control={
            <Switch
              mixed={mixed("skipOwnModel")}
              checked={mixed("skipOwnModel") ? false : review.skipOwnModel}
              onCheckedChange={(checked) => update({ skipOwnModel: Boolean(checked) })}
              aria-label={gt`Skip the agent's own model`}
            />
          }
        />
      </AdvancedSettings>
    </SettingsSection>
  );
}

/** Edits a prompt whose saved form is empty while it is the built-in one. */
export function ChecksTextarea(props: {
  readonly label: string;
  readonly saved: string;
  /** What `saved` stands for. */
  readonly text: string;
  readonly mixed: boolean;
  /** What typed text saves as. */
  readonly read: (text: string) => string;
  readonly onChange: (saved: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="mt-3 pb-3.5">
      <Textarea
        dir="auto"
        key={`${props.mixed}:${props.saved}`}
        rows={8}
        defaultValue={props.mixed ? "" : props.text}
        placeholder={
          props.mixed ? gt`Mixed. Enter checks to apply to all selected targets.` : undefined
        }
        aria-label={props.label}
        onBlur={(event) => {
          const { value } = event.target;
          if (props.mixed && value.trim() === "") return;
          const saved = props.read(value);
          if (props.mixed || saved !== props.saved) props.onChange(saved);
          else event.target.value = props.text;
        }}
      />
    </div>
  );
}

export function OptionSelect<Value extends string>(props: {
  readonly label: string;
  /** Null while the selected machines disagree. */
  readonly value: Value | null;
  readonly options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  readonly onChange: (value: Value) => void;
}) {
  const gt = useGT();
  return (
    <Select
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={props.label}>
        <SelectValue>
          {(value: Value | null) =>
            props.options.find((option) => option.value === value)?.label ??
            gt({ context: "values differ across targets" })`Mixed`
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {props.options.map((option) => (
          <SelectItem key={option.value} hideIndicator value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ReviewerList(props: {
  readonly reviewers: ReadonlyArray<AgentReviewer>;
  readonly onChange: (reviewers: ReadonlyArray<AgentReviewer>) => void;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const { environment, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const disabledReason = useScopedModelDisabledReason("agentReview", settings, entries);
  const modelOptions = getCustomModelOptionsByInstance(settings, providers);
  const candidates = entries
    .filter((entry) => entry.enabled && entry.isAvailable)
    .flatMap((entry) =>
      (modelOptions.get(entry.instanceId) ?? [])
        .filter(({ slug }) => disabledReason(entry.instanceId, slug) === null)
        .map(({ slug }) => createModelSelection(entry.instanceId, slug)),
    );
  const added = nextAgentReviewer(props.reviewers, candidates, settings.defaultModelSelection);
  const replace = (id: string, patch: Partial<AgentReviewer>) =>
    props.onChange(
      props.reviewers.map((reviewer) =>
        reviewer.id === id ? { ...reviewer, ...patch } : reviewer,
      ),
    );

  return (
    <div className="flex flex-col gap-2 pt-3 pb-3.5">
      {props.reviewers.map((reviewer, index) => {
        const { modelSelection } = reviewer;
        const entry = entries.find(({ instanceId }) => instanceId === modelSelection.instanceId);
        const problem = disabledReason(modelSelection.instanceId, modelSelection.model);
        return (
          <div
            key={reviewer.id}
            role="group"
            aria-label={gt`Reviewer ${{ number: index + 1 }}`}
            className="flex flex-col gap-1"
          >
            <div className="flex flex-wrap items-center gap-2">
              <ProviderModelPicker
                environmentId={environment?.environmentId ?? null}
                activeInstanceId={modelSelection.instanceId}
                model={modelSelection.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  modelSelection.instanceId,
                  modelSelection.model,
                )}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                settingLabel={gt`Model of reviewer ${{ number: index + 1 }}`}
                getModelDisabledReason={disabledReason}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = disabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt`Reviewer not saved`,
                      description: reason,
                    });
                    return;
                  }
                  replace(reviewer.id, {
                    modelSelection: pickModelSelection(modelSelection, instanceId, model),
                  });
                }}
              />
              {entry && problem === null ? (
                <TraitsPicker
                  provider={entry.driverKind}
                  models={entry.models}
                  model={modelSelection.model}
                  modelOptions={modelSelection.options ?? []}
                  closeOnClick={false}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    replace(reviewer.id, {
                      modelSelection: createModelSelection(
                        modelSelection.instanceId,
                        modelSelection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
              <div className="min-w-48 flex-1">
                <DraftInput
                  size="sm"
                  dir="auto"
                  value={reviewer.focus}
                  onCommit={(focus) => replace(reviewer.id, { focus: focus.trim() })}
                  placeholder={gt`Focus, such as security`}
                  aria-label={gt`Focus of reviewer ${{ number: index + 1 }}`}
                />
              </div>
              <Button
                variant="ghost-muted"
                size="icon-sm"
                aria-label={gt`Remove reviewer ${{ number: index + 1 }}`}
                onClick={() =>
                  props.onChange(props.reviewers.filter(({ id }) => id !== reviewer.id))
                }
              >
                <XIcon />
              </Button>
            </div>
            {problem === null ? null : <p className="text-xs text-warning">{problem}</p>}
          </div>
        );
      })}
      <div>
        <Button
          size="sm"
          variant="outline"
          disabled={added === null}
          onClick={() => {
            if (added !== null) props.onChange([...props.reviewers, added]);
          }}
        >
          <PlusIcon />
          <T>Add reviewer</T>
        </Button>
        {added === null ? (
          <p className="pt-1 text-xs text-muted-foreground">
            <T>No provider here can review. Set one up under Providers.</T>
          </p>
        ) : null}
      </div>
    </div>
  );
}
