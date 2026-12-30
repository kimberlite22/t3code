import {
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
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt as askText } from "../../ui/uikit.ts";
import { buildModelOptions } from "../modelPicker/modelOptions.ts";
import { ToggleRow } from "./controls.tsx";

function ValueRow(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly children?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <Text fontSize={17} color={theme.foreground}>
        {props.label}
      </Text>
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
        textAlign="end"
        layout={{ flex: 1 }}
      >
        {props.value}
      </Text>
      <Icon name="chevron.down" size={14} color={theme.tertiary} />
      {props.disabled ? null : props.children}
    </View>
  );
}

export function AgentReviewSection(props: {
  readonly title: string;
  readonly review: AgentReviewSettings;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly disabled: boolean;
  readonly footer?: string | undefined;
  readonly onChange: (patch: AgentReviewSettingsPatch) => void;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const rows = agentReviewRows({
    review: props.review,
    models: buildModelOptions(config, null, props.projectId),
    agentModel: config?.settings.defaultModelSelection ?? null,
    resolve: m,
  });
  const ask = async (prompt: AgentReviewPrompt) => {
    const text = await askText({
      title: prompt.title,
      ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      initialValue: prompt.initialValue,
      confirmText: m(msg("Save")),
    });
    const patch = text === undefined ? null : prompt.patch(text);
    if (patch !== null) props.onChange(patch);
  };

  return (
    <GroupedSection
      title={props.title}
      {...(props.footer === undefined ? {} : { footer: props.footer })}
    >
      {rows.map((row) => {
        if (row.kind === "toggle") {
          return (
            <ToggleRow
              key={row.id}
              title={row.label}
              {...(row.description === undefined ? {} : { description: row.description })}
              value={row.value}
              disabled={props.disabled || row.disabled === true}
              onChange={(value) => props.onChange(row.patch(value))}
            />
          );
        }
        if (row.kind === "text") {
          const body = (
            <ValueRow key={row.id} label={row.label} value={row.value} disabled={props.disabled} />
          );
          return props.disabled ? (
            body
          ) : (
            <Pressable key={row.id} onPress={() => void ask(row.prompt)}>
              {body}
            </Pressable>
          );
        }
        return (
          <ValueRow
            key={row.id}
            label={row.label}
            value={row.value}
            disabled={props.disabled || row.options.length === 0}
          >
            <MenuOverlay
              accessibilityTitle={[row.label, row.value].filter(Boolean).join(", ")}
              items={row.options.map(({ id, title, subtitle, group, on, destructive }) => ({
                id,
                title,
                group,
                on,
                ...(subtitle === undefined ? {} : { subtitle }),
                ...(destructive === undefined ? {} : { destructive }),
              }))}
              onSelect={(selected) => {
                const result = row.options.find(({ id }) => id === selected)?.run();
                if (result === undefined) return;
                if (isAgentReviewPrompt(result)) void ask(result);
                else props.onChange(result);
              }}
            />
          </ValueRow>
        );
      })}
    </GroupedSection>
  );
}
