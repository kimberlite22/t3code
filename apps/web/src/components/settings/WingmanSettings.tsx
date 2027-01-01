import {
  WINGMAN_AGENT_DESCRIPTION,
  WINGMAN_DESCRIPTION,
  WINGMAN_WHEN_STUCK,
  wingmanChecksPatch,
  wingmanChecksText,
} from "@t3tools/client-runtime/wingman";
import { DEFAULT_WINGMAN_SETTINGS, type WingmanSettings } from "@t3tools/contracts/wingman";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react";

import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { ChecksTextarea, OptionSelect } from "./AgentReviewSettings";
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

export function WingmanSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { targets, connectedEnvironments } = useSettingsScope();
  const { wingman } = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      ({ serverConfig }) => serverConfig?.environment.capabilities.wingman !== true,
    )
  ) {
    return null;
  }

  const update = (patch: Partial<WingmanSettings>) => updateSettings({ wingman: patch });
  const mixed = (field: keyof WingmanSettings) =>
    targets.some((target) => !Equal.equals(target.settings.wingman[field], wingman[field]));
  /** What every row shares: its value source, whether machines disagree, and its way back. */
  const row = (field: keyof WingmanSettings, resetLabel: string) => ({
    serverScoped: true,
    settingKeys: ["wingman"] as const,
    settingField: field,
    mixed: mixed(field),
    resetAction:
      mixed(field) || !Equal.equals(wingman[field], DEFAULT_WINGMAN_SETTINGS[field]) ? (
        <SettingResetButton
          ariaLabel={resetLabel}
          onClick={() => update({ [field]: DEFAULT_WINGMAN_SETTINGS[field] })}
        />
      ) : null,
  });

  return (
    <SettingsSection id="wingman" title={gt`Wingman`}>
      <SettingsRow
        {...row("automatic", gt`Reset watching working agents to default`)}
        {...setting("wingman-automatic")}
        description={m(WINGMAN_DESCRIPTION)}
        control={
          <Switch
            mixed={mixed("automatic")}
            checked={mixed("automatic") ? false : wingman.automatic}
            onCheckedChange={(checked) => update({ automatic: Boolean(checked) })}
            aria-label={gt`Watch working agents`}
          />
        }
      />
      <SettingsRow
        {...row("agent", gt`Reset running Wingman as an agent to default`)}
        {...setting("wingman-agent")}
        description={m(WINGMAN_AGENT_DESCRIPTION)}
        control={
          <Switch
            mixed={mixed("agent")}
            checked={mixed("agent") ? false : wingman.agent}
            onCheckedChange={(checked) => update({ agent: Boolean(checked) })}
            aria-label={gt`Run as an agent`}
          />
        }
      />
      <SettingsRow
        {...row("modelSelection", gt`Reset Wingman's model to default`)}
        {...setting("wingman-model")}
        control={
          <WingmanModelPicker
            selection={wingman.modelSelection}
            mixed={mixed("modelSelection")}
            agent={wingman.agent}
            onChange={(modelSelection) => update({ modelSelection })}
          />
        }
      />
      <SettingsRow
        {...row("everyMinutes", gt`Reset minutes between looks to default`)}
        {...setting("wingman-minutes")}
        control={
          <NumberField
            key={wingman.everyMinutes}
            size="sm"
            min={1}
            step={1}
            {...(mixed("everyMinutes") ? {} : { defaultValue: wingman.everyMinutes })}
            onValueCommitted={(value) => {
              if (value !== null && value >= 1) update({ everyMinutes: Math.round(value) });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldDecrement aria-label={gt`Fewer minutes between looks`} />
              <NumberFieldInput
                aria-label={gt`Minutes between looks`}
                onKeyDown={commitNumberFieldOnEnter}
              />
              <NumberFieldIncrement aria-label={gt`More minutes between looks`} />
            </NumberFieldGroup>
          </NumberField>
        }
      />
      <SettingsRow
        {...row("whenStuck", gt`Reset what happens when the agent stays off course to default`)}
        {...setting("wingman-when-stuck")}
        control={
          <OptionSelect
            label={gt`If the agent stays off course`}
            value={mixed("whenStuck") ? null : wingman.whenStuck}
            options={Object.entries(WINGMAN_WHEN_STUCK).map(([value, label]) => ({
              value: value as WingmanSettings["whenStuck"],
              label: m(label),
            }))}
            onChange={(whenStuck) => update({ whenStuck })}
          />
        }
      />
      <SettingsRow
        {...row("checks", gt`Reset what to watch for to default`)}
        {...setting("wingman-checks")}
      >
        <ChecksTextarea
          label={gt`What to watch for`}
          saved={wingman.checks}
          text={wingmanChecksText(wingman)}
          mixed={mixed("checks")}
          read={(text) => wingmanChecksPatch(text).checks}
          onChange={(checks) => update({ checks })}
        />
      </SettingsRow>
    </SettingsSection>
  );
}

function WingmanModelPicker(props: {
  /** Null uses the text generation model. */
  readonly selection: WingmanSettings["modelSelection"];
  readonly mixed: boolean;
  /** Any agent's model fits then. Otherwise a look is one short answer, so text generation. */
  readonly agent: boolean;
  readonly onChange: (selection: WingmanSettings["modelSelection"]) => void;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const { environment, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const environmentId = environment?.environmentId ?? null;
  const { selection } = props;
  const agentProviders =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const projectId = target?.projectId ?? null;
  const textGeneration = useTextGenerationTargets({
    environmentId,
    settings,
    providers: agentProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId,
    selections: [selection],
  });
  const { entries, providers } = props.agent
    ? {
        entries: providerInstanceEntriesFor(agentProviders, settings, projectId),
        providers: agentProviders,
      }
    : textGeneration;
  const modelOptionsByInstance = props.agent
    ? getCustomModelOptionsByInstance
    : getTextGenerationModelOptionsByInstance;
  const disabledReason = useScopedModelDisabledReason(
    props.agent ? "wingmanAgent" : "wingman",
    settings,
    entries,
  );
  const shown = (props.mixed ? null : selection) ?? NO_PROVIDER_MODEL_SELECTION;
  const entry = entries.find(({ instanceId }) => instanceId === shown.instanceId);
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={shown.instanceId}
        model={shown.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptionsByInstance(
          settings,
          providers,
          shown.instanceId,
          shown.model,
        )}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        settingLabel={gt`Wingman's model`}
        {...(props.mixed
          ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
          : selection === null
            ? { triggerLabel: gt`Text generation model` }
            : {})}
        getModelDisabledReason={disabledReason}
        onInstanceModelChange={(instanceId, model) => {
          const reason = disabledReason(instanceId, model);
          if (reason) {
            toastManager.add({
              type: "error",
              title: gt`Wingman's model not saved`,
              description: reason,
            });
            return;
          }
          props.onChange(pickModelSelection(props.mixed ? null : selection, instanceId, model));
        }}
      />
      {entry && selection !== null && !props.mixed ? (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models}
          model={selection.model}
          modelOptions={selection.options ?? []}
          closeOnClick={false}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            props.onChange(createModelSelection(selection.instanceId, selection.model, options))
          }
        />
      ) : null}
    </div>
  );
}
