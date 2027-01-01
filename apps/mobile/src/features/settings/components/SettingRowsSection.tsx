import {
  isSettingPrompt,
  type SettingMenuOption,
  type SettingPrompt,
  type SettingRow,
  type SettingRowsContext,
} from "@t3tools/client-runtime/setting-rows";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MenuAction } from "@react-native-menu/menu";
import { msg, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText, AppTextInput } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { buildModelOptions } from "../../../lib/modelOptions";
import { serverEnvironment } from "../../../state/server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** Folds each named group into a submenu, and leaves the rest at the top level. */
function menuActions<Patch>(options: ReadonlyArray<SettingMenuOption<Patch>>): MenuAction[] {
  const actions: MenuAction[] = [];
  const submenus = new Map<string, MenuAction[]>();
  for (const { id, title, group, groupTitle, on, destructive } of options) {
    const action: MenuAction = {
      id,
      title,
      state: on ? "on" : "off",
      ...(destructive ? { attributes: { destructive: true } } : {}),
    };
    if (groupTitle === undefined) {
      actions.push(action);
      continue;
    }
    const submenu = submenus.get(group);
    if (submenu !== undefined) {
      submenu.push(action);
      continue;
    }
    const subactions = [action];
    submenus.set(group, subactions);
    actions.push({ id: `group:${group}`, title: groupTitle, subactions });
  }
  return actions;
}

function ParagraphsRow(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onSave: (text: string) => void;
}) {
  const draft = useRef<string | null>(null);
  const [resets, setResets] = useState(0);
  const save = () => {
    const text = draft.current;
    draft.current = null;
    if (text === null || text.trim() === props.value) return;
    props.onSave(text);
    // Emptied text goes back to the default, which may be the value it had.
    if (text.trim() === "") setResets((count) => count + 1);
  };
  const saveOnExit = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent edit when the section unmounts, since Android Back hides the keyboard without ending editing
  useEffect(() => () => saveOnExit(), []);
  return (
    <View className="gap-2 px-4 py-3">
      <AppText className="text-base text-foreground">{props.label}</AppText>
      <AppTextInput
        key={`${resets}:${props.value}`}
        accessibilityLabel={props.label}
        defaultValue={props.value}
        editable={!props.disabled}
        multiline
        autoCapitalize="sentences"
        className="min-h-24 rounded-xl px-3 py-2 text-base text-foreground"
        onChangeText={(text) => {
          draft.current = text;
        }}
        onEndEditing={save}
      />
    </View>
  );
}

/** A group of settings drawn from rows that every phone app shares. */
export function SettingRowsSection<Patch extends object>(props: {
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly rows: (context: SettingRowsContext) => ReadonlyArray<SettingRow<Patch>>;
  readonly disabled: boolean;
  readonly footer?: string | undefined;
  readonly trailing?: ReactNode;
  readonly onChange: (patch: Patch) => void;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const rows = props.rows({
    models: buildModelOptions(config, null, undefined, props.projectId),
    providers: config?.providers ?? [],
    agentModel: config?.settings.defaultModelSelection ?? null,
    resolve: m,
  });
  const ask = (prompt: SettingPrompt<Patch>) =>
    void Dialog.prompt({
      title: prompt.title,
      ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      initialValue: prompt.initialValue,
      confirmText: m(msg("Save")),
      onConfirm: (text) => {
        const patch = prompt.patch(text);
        if (patch !== null) props.onChange(patch);
      },
    });

  return (
    <SettingsSection title={props.title} footer={props.footer} trailing={props.trailing}>
      {rows.map((row) => {
        if (row.kind === "toggle") {
          return (
            <SettingsSwitchRow
              key={row.id}
              label={row.label}
              subtitle={row.description}
              value={row.value}
              disabled={props.disabled || row.disabled === true}
              onValueChange={(value) => props.onChange(row.patch(value))}
            />
          );
        }
        if (row.kind === "text") {
          return (
            <ListActionRow
              key={row.id}
              label={row.label}
              detail={row.value}
              disabled={props.disabled}
              onPress={() => ask(row.prompt)}
            />
          );
        }
        if (row.kind === "paragraphs") {
          return (
            <ParagraphsRow
              key={row.id}
              label={row.label}
              value={row.value}
              disabled={props.disabled}
              onSave={(text) => props.onChange(row.patch(text))}
            />
          );
        }
        const disabled = props.disabled || row.options.length === 0;
        const content = (
          <ListRowLayout
            label={row.label}
            detail={row.value}
            disabled={disabled}
            accessory={
              <SymbolView name="chevron.down" size={14} tintColorClassName="accent-chevron" />
            }
          />
        );
        return disabled ? (
          <View key={row.id}>{content}</View>
        ) : (
          <Menu
            key={row.id}
            title={row.label}
            actions={menuActions(row.options)}
            onPressAction={({ nativeEvent }) => {
              const result = row.options.find(({ id }) => id === nativeEvent.event)?.run();
              if (result === undefined) return;
              if (isSettingPrompt(result)) ask(result);
              else props.onChange(result);
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={[row.label, row.value].filter(Boolean).join(", ")}
              className="active:opacity-70"
            >
              {content}
            </Pressable>
          </Menu>
        );
      })}
    </SettingsSection>
  );
}
