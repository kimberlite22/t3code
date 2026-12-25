import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View, type ViewStyle } from "react-native";

import { SymbolView } from "./ui/AppSymbol";
import { AppText as Text } from "./ui/AppText";

/** Stands in for an image or video whose file did not load. */
export function MediaLoadFailure(props: {
  readonly kind: "image" | "video";
  /** The path or address that failed. */
  readonly location: string | undefined;
  readonly detail: string;
  readonly onRetry?: (() => Promise<unknown> | void) | undefined;
  readonly style?: ViewStyle | undefined;
}) {
  const gt = useGT();
  const [retrying, setRetrying] = useState(false);
  const { onRetry } = props;
  const retry = async () => {
    if (!onRetry || retrying) return;
    setRetrying(true);
    await settlePromise(async () => {
      await onRetry();
    });
    setRetrying(false);
  };
  return (
    <View
      accessibilityRole="alert"
      className="flex-row items-start gap-2 self-start px-1 py-1"
      style={[{ maxWidth: 480 }, props.style]}
    >
      <SymbolView
        name="exclamationmark.triangle"
        size={16}
        tintColorClassName="accent-danger-foreground"
      />
      <View className="min-w-0 shrink">
        <Text className="font-t3-medium text-sm text-danger-foreground">
          {props.kind === "video" ? gt`Video unavailable` : gt`Image unavailable`}
        </Text>
        <Text className="text-sm text-foreground">{props.detail}</Text>
        {props.location ? (
          <Text selectable className="text-sm text-foreground-muted">
            {props.location}
          </Text>
        ) : null}
        {onRetry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ busy: retrying, disabled: retrying }}
            disabled={retrying}
            onPress={() => void retry()}
            className="min-h-11 justify-center self-start pr-4 active:opacity-70"
          >
            <Text className="font-t3-medium text-sm text-foreground underline">
              {retrying ? gt`Retrying…` : gt`Retry`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
