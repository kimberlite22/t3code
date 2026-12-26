import type { VoiceRawAudioCompression } from "@t3tools/contracts";
import {
  encodeSpeechWav,
  muxOggOpus,
  type OggOpusPacket,
  type VoiceRawAudioCompressionTarget,
  voiceRawAudioCompressionBitrate,
  voiceRecordingFilename,
} from "@t3tools/shared/speech";

import { recordingPeaksFromFloat32 } from "../components/files/voiceWaveform";

const CAPTURE_SAMPLE_RATE = 16_000;
const CHUNK_SAMPLES = 16_000;

type OpusAudioEncoderConfig = AudioEncoderConfig & {
  readonly opus?: {
    readonly application?: "voip" | "audio" | "lowdelay";
    readonly format?: "opus" | "ogg";
  };
};

export interface EncodedVoiceRecording {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mimeType: "audio/wav" | "audio/ogg";
  readonly name: string;
  readonly peaks: number[];
}

async function resolveSupportedOpusConfig(
  bitrate: number,
): Promise<OpusAudioEncoderConfig | null> {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") return null;
  const candidates: ReadonlyArray<OpusAudioEncoderConfig> = [
    {
      codec: "opus",
      sampleRate: CAPTURE_SAMPLE_RATE,
      numberOfChannels: 1,
      bitrate,
      opus: { application: "voip", format: "ogg" },
    },
    {
      codec: "opus",
      sampleRate: CAPTURE_SAMPLE_RATE,
      numberOfChannels: 1,
      bitrate,
    },
  ];
  for (const config of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(config);
      if (support.supported) return config;
    } catch {
      // Try the simpler configuration before falling back to WAV.
    }
  }
  return null;
}

async function encodeOpusOgg(
  samples: Float32Array,
  bitrate: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const config = await resolveSupportedOpusConfig(bitrate);
  if (config === null) return null;

  const packets: OggOpusPacket[] = [];
  let opusHead: Uint8Array | null = null;
  let encodeError: unknown = null;

  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const description = metadata?.decoderConfig?.description;
      if (opusHead === null && description) {
        opusHead =
          description instanceof ArrayBuffer
            ? new Uint8Array(description.slice(0))
            : new Uint8Array(
                description.buffer.slice(
                  description.byteOffset,
                  description.byteOffset + description.byteLength,
                ),
              );
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const samples48k = Math.max(
        1,
        Math.round(((chunk.duration ?? 20_000) * 48_000) / 1_000_000),
      );
      packets.push({ data, samples48k });
    },
    error: (error) => {
      encodeError = error;
    },
  });

  try {
    encoder.configure(config);
    for (let offset = 0; offset < samples.length; offset += CHUNK_SAMPLES) {
      const frameCount = Math.min(CHUNK_SAMPLES, samples.length - offset);
      const frameData = new Float32Array(frameCount);
      frameData.set(samples.subarray(offset, offset + frameCount));
      const audioData = new AudioData({
        format: "f32",
        sampleRate: CAPTURE_SAMPLE_RATE,
        numberOfChannels: 1,
        numberOfFrames: frameCount,
        timestamp: Math.round((offset / CAPTURE_SAMPLE_RATE) * 1_000_000),
        data: frameData,
      });
      try {
        encoder.encode(audioData);
      } finally {
        audioData.close();
      }
    }
    await encoder.flush();
    if (encodeError !== null || packets.length === 0) return null;
    return muxOggOpus({
      packets,
      totalInputSamples: samples.length,
      inputSampleRate: CAPTURE_SAMPLE_RATE,
      channels: 1,
      opusHead,
    });
  } catch {
    return null;
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
}

/** Encodes captured 16 kHz mono speech samples using the configured compression, falling back to WAV. */
export async function encodeVoiceRecording(
  samples: Float32Array,
  compression: VoiceRawAudioCompression,
  target?: VoiceRawAudioCompressionTarget,
): Promise<EncodedVoiceRecording> {
  const peaks = recordingPeaksFromFloat32(samples);
  const durationMs = Math.max(1, Math.round((samples.length / CAPTURE_SAMPLE_RATE) * 1_000));
  const bitrate = voiceRawAudioCompressionBitrate(compression, target);
  if (bitrate !== null && samples.length > 0) {
    const ogg = await encodeOpusOgg(samples, bitrate);
    if (ogg !== null) {
      return {
        bytes: ogg,
        mimeType: "audio/ogg",
        name: voiceRecordingFilename({ extension: "ogg", durationMs }),
        peaks,
      };
    }
  }
  return {
    bytes: encodeSpeechWav(samples),
    mimeType: "audio/wav",
    name: voiceRecordingFilename({ extension: "wav" }),
    peaks,
  };
}
