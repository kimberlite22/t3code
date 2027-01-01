import { RegistryContext, useAtomMount } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useAudioPlayerStatus } from "expo-audio";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { AppState, Pressable, View } from "react-native";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { localAttachmentPreviewAtom } from "../../lib/localAttachmentPreview";
import { filePreviewKey } from "../../lib/filePreviewGallery";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useFullscreenVideoOpen, useMediaAudioSessionHold } from "../../lib/videoAudioSession";
import {
  mediaFailureLocation,
  mediaFailureMessage,
  mediaViewFailureReason,
  type MediaFailureReason,
} from "@t3tools/client-runtime/media-failure";
import { useRefreshAssetUrlState } from "../../state/assets";
import { ThreadMediaRetainContext, ThreadMediaVisibleContext } from "./ThreadMarkdownVideo";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  pauseAudioPlayer,
  releaseAudioSession,
} from "../../lib/audioSession";
import { usePlaybackAudioPlayer } from "../voice-input/usePlaybackAudioPlayer";

type PreviewProps = {
  readonly source: FilePreviewSource;
  readonly sizeBytes?: number;
  readonly voiceDuration?: number | null;
  readonly draft?: boolean;
  readonly onOpen?: () => void;
  readonly onPlaybackStart?: () => void;
  readonly onLongPress?: () => void;
};

function FileCardHeader(props: PreviewProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Open ${{ name: props.source.name }}`}
      onPress={props.onOpen}
      onLongPress={props.onLongPress}
      className="h-[72px] flex-row items-center gap-3 p-3 active:bg-subtle"
    >
      <View className="h-12 w-10 shrink-0 items-center justify-center rounded-lg bg-subtle">
        <PierreEntryIcon path={props.source.name ?? "file"} kind="file" size={26} />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
          {props.source.name}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {props.sizeBytes !== undefined
            ? gt`Audio · ${{ size: formatAttachmentSize(props.sizeBytes, messages, locale) }}`
            : gt`Audio`}
        </Text>
      </View>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function timestamp(seconds: number) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

const VOICE_BLUE = "#087AFF";

function VoiceMessage(props: {
  readonly duration: number;
  readonly currentTime?: number;
  readonly progress?: number;
  readonly playing?: boolean;
  readonly busy?: boolean;
  readonly failed?: boolean;
  readonly onToggle?: () => void;
  readonly onOpen?: () => void;
  readonly onLongPress?: () => void;
}) {
  const gt = useGT();
  const progress = props.progress ?? 0;
  const name = gt`Audio`;
  const toggleLabel = props.playing
    ? gt`Pause audio`
    : props.failed
      ? gt`Retry audio`
      : gt`Play audio`;
  const wave = (
    <View className="flex-row" style={{ width: 66 }}>
      <SymbolView name="waveform" size={22} tintColor="#ffffff" />
      <SymbolView name="waveform" size={22} tintColor="#ffffff" />
      <SymbolView name="waveform" size={22} tintColor="#ffffff" />
    </View>
  );
  return (
    <View
      className="h-12 flex-row items-center self-start rounded-full"
      style={{ backgroundColor: VOICE_BLUE }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={toggleLabel}
        accessibilityState={{ busy: props.busy }}
        accessibilityValue={{ min: 0, max: props.duration, now: props.currentTime ?? 0 }}
        onPress={props.onToggle}
        onLongPress={props.onLongPress}
        className="h-full flex-row items-center gap-2 pl-2 active:opacity-70"
      >
        <View className="size-8 items-center justify-center rounded-full bg-white">
          <SymbolView
            name={props.playing ? "pause.fill" : props.failed ? "arrow.clockwise" : "play.fill"}
            size={16}
            tintColor={VOICE_BLUE}
          />
        </View>
        <View>
          <View style={{ opacity: progress > 0 || props.playing ? 0.5 : 1 }}>{wave}</View>
          {progress > 0 ? (
            <View
              className="absolute inset-y-0 left-0 overflow-hidden"
              style={{ width: 66 * progress }}
            >
              {wave}
            </View>
          ) : null}
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.onOpen ? gt`Open ${{ name }}` : toggleLabel}
        accessibilityValue={{ text: timestamp(props.duration) }}
        onPress={props.onOpen ?? props.onToggle}
        onLongPress={props.onLongPress}
        className="h-full justify-center pl-2 pr-4 active:opacity-70"
      >
        <Text className="font-t3-medium text-sm tabular-nums text-white" numberOfLines={1}>
          {timestamp(progress > 0 && progress < 1 ? (props.currentTime ?? 0) : props.duration)}
        </Text>
      </Pressable>
    </View>
  );
}

type ResolvedAudio =
  | { readonly url: string; readonly fileRevision?: string }
  | { readonly reason: MediaFailureReason | undefined; readonly checkedPath?: string | undefined };

function InlineAudio(
  props: PreviewProps & {
    readonly resolveUri: () => Promise<ResolvedAudio>;
    readonly revisioned: boolean;
    readonly onPlaybackActivityChange?: (active: boolean) => void;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { onPlaybackActivityChange } = props;
  // An empty source keeps native buffering off until the user explicitly plays.
  const player = usePlaybackAudioPlayer(null);
  const status = useAudioPlayerStatus(player);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Exclude<ResolvedAudio, { readonly url: string }> | null>(null);
  const active = useRef(true);
  const requestGeneration = useRef(0);
  const playRequested = useRef(false);
  const loadedRevision = useRef<string | undefined>(undefined);
  const audioToken = useRef<ReturnType<typeof acquireAudioSession> | null>(null);
  const [playbackRequested, setPlaybackRequested] = useState(false);
  const requestPlayback = (requested: boolean) => {
    playRequested.current = requested;
    setPlaybackRequested(requested);
    if (!requested) {
      requestGeneration.current += 1;
      setLoading(false);
      if (audioToken.current) {
        void releaseAudioSession(audioToken.current).catch(() => {});
        audioToken.current = null;
      }
    }
  };
  useMediaAudioSessionHold(status.playing);
  const fullscreenVideoOpen = useFullscreenVideoOpen();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the play request on fullscreen video, finish or error, and pauses the player for fullscreen
  useEffect(() => {
    if (fullscreenVideoOpen || status.didJustFinish || status.error) {
      // oxlint-disable-next-line react/set-state-in-effect -- Native completion and fullscreen takeover invalidate the pending playback request.
      requestPlayback(false);
    }
    if (status.didJustFinish || status.error) onPlaybackActivityChange?.(false);
    if (fullscreenVideoOpen) pauseAudioPlayer(player);
  }, [
    fullscreenVideoOpen,
    status.didJustFinish,
    status.error,
    player,
    requestPlayback,
    onPlaybackActivityChange,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to AppState to pause audio in the background and releases the audio session on cleanup
  useEffect(() => {
    active.current = true;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        requestPlayback(false);
        pauseAudioPlayer(player);
      }
    });
    return () => {
      active.current = false;
      playRequested.current = false;
      requestGeneration.current += 1;
      if (audioToken.current) {
        void releaseAudioSession(audioToken.current).catch(() => {});
        audioToken.current = null;
      }
      subscription.remove();
    };
  }, [player, requestPlayback]);
  const toggle = () => {
    if (status.playing || playRequested.current) {
      requestPlayback(false);
      return pauseAudioPlayer(player);
    }
    const token = acquireAudioSession(
      "playback",
      () => {
        requestPlayback(false);
        pauseAudioPlayer(player);
      },
      () => {
        try {
          pauseAudioPlayer(player);
        } catch {}
      },
    );
    if (!isAudioSessionOwner(token)) return;
    props.onPlaybackStart?.();
    onPlaybackActivityChange?.(true);
    audioToken.current = token;
    requestPlayback(true);
    const generation = ++requestGeneration.current;
    const isCurrentRequest = () =>
      active.current &&
      playRequested.current &&
      requestGeneration.current === generation &&
      isAudioSessionOwner(token);
    setLoading(true);
    setError(null);
    void Promise.resolve()
      .then(async () => {
        if (!isCurrentRequest()) return;
        if (!status.isLoaded || status.error) {
          const resolved = await props.resolveUri();
          if (!isCurrentRequest() || AppState.currentState !== "active") return;
          if (!("url" in resolved)) {
            requestPlayback(false);
            onPlaybackActivityChange?.(false);
            setError(resolved);
            return;
          }
          loadedRevision.current = resolved.fileRevision;
          player.replace({ uri: resolved.url });
        } else if (status.didJustFinish || status.currentTime >= status.duration) {
          // A workspace recording can be overwritten at the same path; replay loads the new bytes.
          const resolved = props.revisioned ? await props.resolveUri() : null;
          if (!isCurrentRequest() || AppState.currentState !== "active") return;
          if (
            resolved !== null &&
            "url" in resolved &&
            resolved.fileRevision !== undefined &&
            resolved.fileRevision !== loadedRevision.current
          ) {
            loadedRevision.current = resolved.fileRevision;
            player.replace({ uri: resolved.url });
          } else {
            await player.seekTo(0);
          }
        }
        if (!isCurrentRequest() || AppState.currentState !== "active") return;
        await activateAudioSession(token);
        if (isCurrentRequest() && AppState.currentState === "active") player.play();
      })
      .catch(() => {
        if (isCurrentRequest()) {
          requestPlayback(false);
          onPlaybackActivityChange?.(false);
          setError({ reason: undefined });
        }
      })
      .finally(() => {
        if (isCurrentRequest()) setLoading(false);
      });
  };
  const progress =
    status.duration > 0 ? Math.min(1, Math.max(0, status.currentTime / status.duration)) : 0;
  const playing = playbackRequested || status.playing;
  const busy = loading || (playbackRequested && status.isBuffering);
  const open = () => {
    requestPlayback(false);
    pauseAudioPlayer(player);
    props.onOpen?.();
  };
  const { source } = props;
  const failure =
    error ??
    (status.error
      ? {
          reason: mediaViewFailureReason("uri" in source ? source.uri : null, !("uri" in source)),
        }
      : null);
  if (props.voiceDuration != null) {
    return (
      <VoiceMessage
        duration={status.duration || props.voiceDuration}
        currentTime={status.currentTime}
        progress={progress}
        playing={playing}
        busy={busy}
        failed={failure !== null}
        onToggle={toggle}
        onOpen={props.onOpen ? open : undefined}
        onLongPress={props.onLongPress}
      />
    );
  }
  return (
    <>
      <FileCardHeader {...props} onOpen={open} />
      <View className="min-h-14 flex-row items-center gap-3 px-3 pb-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            playing ? gt`Pause audio` : failure ? gt`Retry audio` : gt`Play audio`
          }
          accessibilityState={{ busy }}
          onPress={toggle}
          className="h-11 w-11 items-center justify-center rounded-lg bg-subtle"
        >
          <SymbolView
            name={playing ? "pause" : failure ? "arrow.clockwise" : "play"}
            size={18}
            tintColorClassName="accent-foreground"
          />
        </Pressable>
        {failure ? (
          <View accessibilityRole="alert" className="min-w-0 flex-1">
            <Text className="font-t3-medium text-xs text-foreground">{gt`Audio unavailable`}</Text>
            <Text className="text-xs text-foreground">
              {mediaFailureMessage(failure.reason, m)}
            </Text>
            <Text selectable className="text-xs text-foreground-muted">
              {mediaFailureLocation({
                checkedPath: "checkedPath" in failure ? failure.checkedPath : undefined,
                reference: source.actionsSource?.reference,
                name: source.name,
              })}
            </Text>
          </View>
        ) : (
          <View className="min-w-0 flex-1 gap-2">
            <View
              accessibilityRole="progressbar"
              accessibilityValue={{ min: 0, max: status.duration || 0, now: status.currentTime }}
              className="h-1 overflow-hidden rounded-full bg-subtle"
            >
              <View className="h-1 bg-foreground-muted" style={{ width: `${progress * 100}%` }} />
            </View>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {busy
                ? gt`Loading…`
                : `${timestamp(status.currentTime)} / ${status.isLoaded ? timestamp(status.duration) : "--:--"}`}
            </Text>
          </View>
        )}
      </View>
    </>
  );
}

function VisibleFilePreview(
  props: PreviewProps & { readonly onPlaybackActivityChange?: (active: boolean) => void },
) {
  // Each mounted preview owns its source; feed streaming must not restart a fetch or player.
  const [source] = useState(props.source);
  const resource = "resource" in source ? source.resource : null;
  const refresh = useRefreshAssetUrlState(
    "environmentId" in source ? source.environmentId : null,
    resource,
  );
  const registry = useContext(RegistryContext);
  const local = localAttachmentPreviewAtom("attachment" in source ? source.attachment : null);
  useAtomMount(local);
  const resolveUri = async (): Promise<ResolvedAudio> => {
    if ("attachment" in source) {
      return Effect.runPromise(
        AtomRegistry.getResult(registry, local, { suspendOnWaiting: true }),
      ).then(({ uri }) => ({ url: uri }));
    }
    if ("uri" in source) return { url: source.uri };
    const state = await refresh();
    if (state?._tag === "Success") return state;
    return state?._tag === "Failure"
      ? { reason: state.reason, checkedPath: state.checkedPath }
      : { reason: "disconnected" };
  };
  const revisioned =
    resource?._tag === "media-file" ||
    resource?._tag === "workspace-file" ||
    resource?._tag === "draft-workspace-file";
  return <InlineAudio {...props} resolveUri={resolveUri} revisioned={revisioned} />;
}

export function ThreadInlineFilePreview(props: PreviewProps) {
  const visible = useContext(ThreadMediaVisibleContext);
  const focused = useIsFocused();
  const retainRow = useContext(ThreadMediaRetainContext);
  // Unmounting disposes the native player, so a started player stays mounted off-screen
  // (and its feed row out of recycling) until it finishes or fails. Leaving the screen
  // disposes it, so the latch resets too; the feed drops its row pin on blur itself.
  const [playbackActive, setPlaybackActive] = useState(false);
  if (!focused && playbackActive) setPlaybackActive(false);
  const onPlaybackActivityChange = (active: boolean) => {
    setPlaybackActive(active);
    retainRow(active);
  };
  const player =
    focused && (props.draft || visible || playbackActive) ? (
      <VisibleFilePreview
        key={filePreviewKey(props.source)}
        {...props}
        onPlaybackActivityChange={onPlaybackActivityChange}
      />
    ) : null;
  if (props.voiceDuration != null) {
    return (
      player ?? (
        <VoiceMessage
          duration={props.voiceDuration}
          onOpen={props.onOpen}
          onLongPress={props.onLongPress}
        />
      )
    );
  }
  return (
    <View
      className="my-1 overflow-hidden rounded-xl border border-border bg-card"
      style={{ width: 280, maxWidth: "100%" }}
    >
      {player ?? (
        <>
          <FileCardHeader {...props} />
          <View className="h-14" />
        </>
      )}
    </View>
  );
}
