import {
  type AgentReviewMenuOption,
  type AgentReviewPrompt,
  agentReviewRows,
  isAgentReviewPrompt,
} from "@t3tools/client-runtime/agent-review-rows";
import { useAtomValue } from "@effect/atom-react";
import type {
  AgentReviewSettings,
  AgentReviewSettingsPatch,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { buildModelOptions } from "../../../lib/modelOptions";
import { serverEnvironment } from "../../../state/server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** Folds each named group into a submenu, and leaves the rest at the top level. */
function menuActions(options: ReadonlyArray<AgentReviewMenuOption>): MenuAction[] {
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

export function AgentReviewSection(props: {
  readonly review: AgentReviewSettings;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly disabled: boolean;
  readonly footer?: string | undefined;
  readonly trailing?: ReactNode;
  readonly onChange: (patch: AgentReviewSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const rows = agentReviewRows({
    review: props.review,
    models: buildModelOptions(config, null, undefined, props.projectId),
    agentModel: config?.settings.defaultModelSelection ?? null,
    resolve: m,
  });
  const ask = (prompt: AgentReviewPrompt) =>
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
    <SettingsSection title={gt`Reviews`} footer={props.footer} trailing={props.trailing}>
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
              if (isAgentReviewPrompt(result)) ask(result);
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
