import {
  isSettingPrompt,
  type SettingPrompt,
  type SettingRow,
  type SettingRowsContext,
} from "@t3tools/client-runtime/setting-rows";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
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

function ParagraphsRow(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onSave: (text: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const draft = useRef<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [resets, setResets] = useState(0);
  const save = () => {
    const text = draft.current;
    draft.current = null;
    setDirty(false);
    if (text === null || text.trim() === props.value) return;
    props.onSave(text);
    // Emptied text goes back to the default, which may be the value it had.
    if (text.trim() === "") setResets((count) => count + 1);
  };
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  // Saves an unsent edit when leaving the screen, like the other text settings.
  useEffect(() => () => saveRef.current(), []);
  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}>
      <Text fontSize={17} color={theme.foreground}>
        {props.label}
      </Text>
      <View
        layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}
        style={{ background: theme.inputBackground, cornerRadius: 12 }}
      >
        <TextInput
          key={`${resets}:${props.value}`}
          defaultValue={props.value}
          multiline
          onTextChanged={(change) => {
            draft.current = change.text;
            setDirty(change.text.trim() !== props.value);
          }}
          onBeforeTextChange={(event) => (props.disabled ? event.text : event.proposedText)}
          layout={{ minHeight: 92 }}
        />
      </View>
      {dirty ? (
        <View layout={{ alignItems: "flex-end" }}>
          <Button
            label={m(msg("Save"))}
            tone="secondary"
            disabled={props.disabled}
            onPress={save}
          />
        </View>
      ) : null}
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
  readonly onChange: (patch: Patch) => void;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const rows = props.rows({
    models: buildModelOptions(config, null, props.projectId),
    providers: config?.providers ?? [],
    agentModel: config?.settings.defaultModelSelection ?? null,
    resolve: m,
  });
  const ask = async (prompt: SettingPrompt<Patch>) => {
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
                if (isSettingPrompt(result)) void ask(result);
                else props.onChange(result);
              }}
            />
          </ValueRow>
        );
      })}
    </GroupedSection>
  );
}
