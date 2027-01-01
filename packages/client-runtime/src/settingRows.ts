import type { ModelCapabilities } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { pickModelSelection } from "@t3tools/shared/model";
import type { M } from "gt-i18n";

/** A group of settings as rows a phone lists; each app only draws them. */

export interface SettingModel {
  readonly label: string;
  readonly providerLabel: string;
  readonly capabilities: ModelCapabilities | null;
  readonly selection: ModelSelection;
}

/** What an app knows that rows depend on. */
export interface SettingRowsContext {
  readonly models: ReadonlyArray<SettingModel>;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** What new threads run. */
  readonly agentModel: ModelSelection | null;
  readonly resolve?: M;
}

export interface SettingPrompt<Patch> {
  readonly title: string;
  readonly placeholder?: string;
  readonly initialValue: string;
  /** The change the text makes, or null when it is not usable. */
  readonly patch: (text: string) => Patch | null;
}

export interface SettingMenuOption<Patch> {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly group: string;
  /** Names a group a menu can fold into a submenu. */
  readonly groupTitle?: string;
  readonly on: boolean;
  readonly destructive?: boolean;
  readonly run: () => Patch | SettingPrompt<Patch>;
}

export type SettingRow<Patch> = { readonly id: string; readonly label: string } & (
  | {
      readonly kind: "toggle";
      readonly description?: string;
      readonly value: boolean;
      readonly disabled?: boolean;
      readonly patch: (value: boolean) => Patch;
    }
  | {
      readonly kind: "menu";
      readonly value: string;
      readonly options: ReadonlyArray<SettingMenuOption<Patch>>;
    }
  | { readonly kind: "text"; readonly value: string; readonly prompt: SettingPrompt<Patch> }
  | {
      /** Several lines, edited in place. */
      readonly kind: "paragraphs";
      readonly value: string;
      readonly patch: (text: string) => Patch;
    }
);

export const isSettingPrompt = <Patch extends object>(
  result: Patch | SettingPrompt<Patch>,
): result is SettingPrompt<Patch> => "patch" in result;

export const modelMenuOptions = <Patch>(
  models: ReadonlyArray<SettingModel>,
  current: ModelSelection | null,
  pick: (selection: ModelSelection) => Patch,
): ReadonlyArray<SettingMenuOption<Patch>> =>
  models.map(({ label, providerLabel, selection: { instanceId, model } }) => ({
    id: `model:${instanceId}:${model}`,
    title: label,
    subtitle: providerLabel,
    group: `model:${instanceId}`,
    groupTitle: providerLabel,
    on: current?.instanceId === instanceId && current.model === model,
    run: () => pick(pickModelSelection(current, instanceId, model)),
  }));

/** The current label and the options of a setting with a few named values. */
export const choiceMenu = <Value extends string, Patch>(
  group: string,
  labels: Record<Value, string>,
  current: Value,
  resolve: (label: string) => string,
  patch: (value: Value) => Patch,
) => ({
  value: resolve(labels[current]),
  options: (Object.keys(labels) as Array<Value>).map((value) => ({
    id: value,
    title: resolve(labels[value]),
    group,
    on: value === current,
    run: () => patch(value),
  })),
});

/** A whole number of at least one, typed into a prompt. */
export const positiveIntegerRow = <Patch>(
  row: { readonly id: string; readonly label: string; readonly value: number },
  patch: (value: number) => Patch,
): SettingRow<Patch> => ({
  kind: "text",
  id: row.id,
  label: row.label,
  value: String(row.value),
  prompt: {
    title: row.label,
    initialValue: String(row.value),
    patch: (text) => {
      const value = Number(text.trim());
      return Number.isInteger(value) && value >= 1 ? patch(value) : null;
    },
  },
});
