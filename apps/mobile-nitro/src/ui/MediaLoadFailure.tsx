import {
  canRetryMediaFailure,
  mediaFailureMessage,
  type MediaFailureReason,
} from "@t3tools/client-runtime/media-failure";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";
import { useTheme } from "./theme.ts";

/** Stands in for an image or video whose file did not load, as apps/mobile's MediaLoadFailure. */
export function MediaLoadFailure(props: {
  readonly kind: "image" | "video";
  /** The path or address that failed. */
  readonly location: string | undefined;
  readonly reason: MediaFailureReason | undefined;
  /** The player's own message, when it gave one. */
  readonly detail?: string | undefined;
  readonly onRetry?: (() => Promise<unknown> | void) | undefined;
  /** Fills its own background, for a failure outside the message text. */
  readonly surface?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [retrying, setRetrying] = useState(false);
  const onRetry = canRetryMediaFailure(props.reason) ? props.onRetry : undefined;
  const retry = async () => {
    if (onRetry === undefined || retrying) return;
    setRetrying(true);
    await settlePromise(async () => {
      await onRetry();
    });
    setRetrying(false);
  };
  return (
    <View
      layout={{ maxWidth: 480, padding: props.surface ? 12 : 4, gap: 8 }}
      style={props.surface ? { background: theme.codeBackground, cornerRadius: 10 } : undefined}
    >
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <Icon name="exclamationmark.triangle" size={16} color={theme.danger} />
        <View layout={{ flex: 1, minWidth: 0 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.danger} numberOfLines={0}>
            {props.kind === "video" ? m(msg("Video unavailable")) : m(msg("Image unavailable"))}
          </Text>
          <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
            {props.detail || mediaFailureMessage(props.reason, m)}
          </Text>
          {props.location ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {props.location}
            </Text>
          ) : null}
        </View>
      </View>
      {onRetry === undefined ? null : (
        <Button
          label={retrying ? m(msg("Retrying…")) : m(msg("Retry"))}
          tone="secondary"
          compact
          disabled={retrying}
          onPress={() => void retry()}
        />
      )}
    </View>
  );
}
