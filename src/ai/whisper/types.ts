import type { LocalAiDevice, SubtitleCue } from "../types";

export const DEFAULT_WHISPER_LANGUAGE = "zh";
export const DEFAULT_WHISPER_MAX_NEW_TOKENS = 440;
export const DEFAULT_WHISPER_CHUNK_LENGTH_SEC = 30;
export const DEFAULT_WHISPER_STRIDE_LENGTH_SEC = 5;

export type WhisperModelId =
    | "onnx-community/whisper-tiny"
    | "onnx-community/whisper-base"
    | "onnx-community/whisper-small"
    | "onnx-community/whisper-large-v3-turbo";

export type WhisperPlatform = "bilibili" | "douyin";

export interface WhisperModelSpec {
    readonly id: WhisperModelId;
    readonly label: string;
    readonly shortName: string;
    /** Approximate ONNX weight bytes for WebGPU (`fp16` encoder + `q4` decoder). */
    readonly webgpuBytes: number;
    /** Approximate ONNX weight bytes for WASM (`q8` encoder + `q8` decoder). 0 if unsupported. */
    readonly wasmBytes: number;
    readonly supportedDevices: readonly LocalAiDevice[];
    readonly encoderFp16File: string;
    readonly decoderQ4File: string;
    readonly encoderQ8File: string | null;
    readonly decoderQ8File: string | null;
    readonly sharedFiles: readonly string[];
    readonly requiredSharedFiles: readonly string[];
    /** Approximate real-time factor (inferSec / audioSec) on WebGPU for ETA estimates. */
    readonly estimatedWebgpuRtf: number;
    /** Approximate real-time factor (inferSec / audioSec) on WASM for ETA estimates. */
    readonly estimatedWasmRtf: number;
    readonly note?: string;
}

export type WhisperErrorCode =
    | "unsupported-browser"
    | "model-missing"
    | "device-unavailable"
    | "audio-fetch-failed"
    | "audio-decode-failed"
    | "worker-error"
    | "cancelled"
    | "invalid-input";

export interface WhisperTranscribeSuccess {
    readonly ok: true;
    readonly cues: SubtitleCue[];
    readonly modelId: WhisperModelId;
    readonly device: LocalAiDevice;
    readonly loadMs: number;
    readonly inferMs: number;
    readonly audioSec: number;
    readonly rtf: number;
    readonly cached?: boolean;
}

export interface WhisperTranscribeFailure {
    readonly ok: false;
    readonly code: WhisperErrorCode;
    readonly message: string;
}

export type WhisperTranscribeResult = WhisperTranscribeSuccess | WhisperTranscribeFailure;

export interface CachedWhisperModelStatus {
    readonly modelId: WhisperModelId;
    readonly ready: boolean;
    readonly missingShared: string[];
    readonly installedDevices: LocalAiDevice[];
    readonly deviceBytes: Partial<Record<LocalAiDevice, number>>;
    readonly sharedBytes: number;
    readonly totalBytes: number;
}
