import { useEffect, useState } from "react";

// Keep just the peaks through the draft → pending → uploaded handoff, never the audio.
const peaks = new Map<string, number[]>();
export const waveformBars = Array.from({ length: 36 }, (_, i) => String(i));

export type VoiceRecordingInput =
  | Uint8Array<ArrayBuffer>
  | {
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly mimeType: string;
      readonly name: string;
      readonly peaks?: number[];
    };

export function recordingFile(input: VoiceRecordingInput) {
  if (input instanceof Uint8Array) {
    const name = `recording-${Date.now()}.wav`;
    const file = new File([input], name, { type: "audio/wav" });
    peaks.set(name, recordingPeaksFromWav(input.buffer, input.byteOffset, input.byteLength));
    if (peaks.size > 64) peaks.delete(peaks.keys().next().value!);
    return file;
  }
  const file = new File([input.bytes], input.name, { type: input.mimeType });
  const computed =
    input.peaks ??
    (input.mimeType === "audio/wav"
      ? recordingPeaksFromWav(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
      : []);
  peaks.set(input.name, computed);
  if (peaks.size > 64) peaks.delete(peaks.keys().next().value!);
  return file;
}

export function recordingPeaksFromFloat32(samples: Float32Array): number[] {
  if (samples.length === 0) return [];
  const bars = waveformBars.length;
  const values = waveformBars.map((_, i) => {
    const end = Math.floor(((i + 1) * samples.length) / bars);
    let energy = 0;
    for (let j = Math.floor((i * samples.length) / bars); j < end; j++) {
      energy += samples[j]! ** 2;
    }
    return energy;
  });
  const max = Math.max(1e-8, ...values);
  return values.map((peak) => Math.sqrt(peak / max));
}

function isWavBuffer(buffer: ArrayBuffer, offset = 0, length = buffer.byteLength): boolean {
  if (length <= 44 || length % 2 !== 0) return false;
  const view = new DataView(buffer, offset, 12);
  return view.getUint32(0, false) === 0x52494646 && view.getUint32(8, false) === 0x57415645;
}

function recordingPeaksFromWav(buffer: ArrayBuffer, offset = 0, length = buffer.byteLength) {
  if (!isWavBuffer(buffer, offset, length)) return [];
  const samples = new Int16Array(buffer, offset + 44, (length - 44) / 2);
  const bars = waveformBars.length;
  const values = waveformBars.map((_, i) => {
    const end = Math.floor(((i + 1) * samples.length) / bars);
    let energy = 0;
    for (let j = Math.floor((i * samples.length) / bars); j < end; j++) {
      energy += samples[j]! ** 2;
    }
    return energy;
  });
  const max = Math.max(1, ...values);
  return values.map((peak) => Math.sqrt(peak / max));
}

async function decodeRecordingPeaks(buffer: ArrayBuffer): Promise<number[]> {
  if (isWavBuffer(buffer)) return recordingPeaksFromWav(buffer);
  if (typeof AudioContext === "undefined") return [];
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(buffer.slice(0));
    return decoded.numberOfChannels > 0 ? recordingPeaksFromFloat32(decoded.getChannelData(0)) : [];
  } catch {
    return [];
  } finally {
    void context.close().catch(() => undefined);
  }
}

export function useVoiceSource(
  name: string,
  duration: number | null | undefined,
  file: File | null | undefined,
  src: string | undefined,
) {
  const cached = peaks.get(name);
  const [preview, setPreview] = useState<{
    source: File | string;
    url: string;
    peaks: number[];
  } | null>(null);
  const source = file ?? src;
  const compressed = name.endsWith(".m4a");
  const stream =
    typeof source === "string" && (compressed || cached !== undefined || (duration ?? 0) > 60);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the local playback URL and aborts history reads on unmount
  useEffect(() => {
    if (duration == null || !source || stream) return;
    const controller = new AbortController();
    let url: string | undefined;
    async function load(input: File | string) {
      const blob =
        typeof input === "string"
          ? await fetch(input, { signal: controller.signal }).then((response) => {
              if (!response.ok) throw new Error("Audio unavailable");
              return response.blob();
            })
          : input;
      const values = cached ?? (await decodeRecordingPeaks(await blob.arrayBuffer()));
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setPreview({ source: input, url, peaks: values });
    }
    void load(source).catch(() => {
      if (!controller.signal.aborted && typeof source === "string")
        setPreview({ source, url: source, peaks: [] });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [cached, duration, source, stream]);

  if (preview && preview.source === source) return preview;
  return { url: duration == null || stream ? src : undefined, peaks: cached };
}
