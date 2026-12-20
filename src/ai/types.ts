import type { WhisperModelId } from "./whisper/types";

export type { WhisperModelId };

export type ModelVariant = "q4f16" | "fp16" | "int8" | "fp32";

export type LocalAiDevice = "webgpu" | "wasm";
export type LocalAiDevicePreference = "auto" | LocalAiDevice;

export type LocalAiModelHost = "auto" | "hf-mirror" | "huggingface" | "custom";
export type ConcreteLocalAiModelHost = Exclude<LocalAiModelHost, "auto">;

export type LocalAiSensitivity = "conservative" | "balanced" | "aggressive";
export type LocalAiTriggerMode = "fallback" | "always" | "offlineOnly";
export type LocalAiWindowOverlap = 128 | 256 | 384 | 512;

export const LOCAL_AI_WINDOW_OVERLAPS: readonly LocalAiWindowOverlap[] = [128, 256, 384, 512];

export interface ModelSourceConfig {
    readonly host: ConcreteLocalAiModelHost;
    readonly customHostUrl?: string;
    readonly revision?: string;
    /** "flat" fetches `{base}/{file}` (e.g. `python3 -m http.server -d export`), "hf" fetches `{base}/{repo}/resolve/{rev}/{file}`. */
    readonly customLayout?: "auto" | "flat" | "hf";
}

export interface ModelVariantSpec {
    readonly id: ModelVariant;
    readonly onnxFile: string;
    readonly dataFile: string;
    readonly approxBytes: number;
    readonly supportedDevices: readonly LocalAiDevice[];
    readonly description: string;
}

export const DEFAULT_LOCAL_AI_REPO = "wrinkle1146/BSB-Subtitle-Sponsor-Detector";
export const LOCAL_AI_MODEL_VERSION = "mmbert-small-v2";
export const TRANSFORMERS_CACHE_NAME = "transformers-cache";

export const SHARED_MODEL_FILES = [
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "postprocess.json",
] as const;

export const REQUIRED_SHARED_MODEL_FILES = [
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
] as const;

export const MODEL_VARIANTS: Record<ModelVariant, ModelVariantSpec> = {
    q4f16: {
        id: "q4f16",
        onnxFile: "onnx/model_q4f16.onnx",
        dataFile: "onnx/model_q4f16.onnx_data",
        approxBytes: 102_600_000,
        supportedDevices: ["webgpu"],
        description: "Hybrid 4-bit emb + 8-bit backbone (WebGPU only, ~103 MB)",
    },
    fp16: {
        id: "fp16",
        onnxFile: "onnx/model_fp16.onnx",
        dataFile: "onnx/model_fp16.onnx_data",
        approxBytes: 282_000_000,
        supportedDevices: ["webgpu", "wasm"],
        description: "FP16 universal weights (fast on Apple Metal WebGPU & supports WASM, ~282 MB)",
    },
    int8: {
        id: "int8",
        onnxFile: "onnx/model_int8.onnx",
        dataFile: "onnx/model_int8.onnx_data",
        approxBytes: 171_200_000,
        supportedDevices: ["wasm", "webgpu"],
        description: "Dynamic INT8 weights (compact & CPU/WASM friendly, ~171 MB)",
    },
    fp32: {
        id: "fp32",
        onnxFile: "onnx/model.onnx",
        dataFile: "onnx/model.onnx_data",
        approxBytes: 563_100_000,
        supportedDevices: ["wasm", "webgpu"],
        description: "Full FP32 reference weights (~563 MB)",
    },
};

export const MODEL_VARIANT_ORDER: readonly ModelVariant[] = ["q4f16", "fp16", "int8", "fp32"];

export interface SubtitleCue {
    readonly from: number;
    readonly to: number;
    readonly text: string;
}

export interface PostprocessConfig {
    readonly cue_aggregation: "mean";
    readonly threshold_target: "cue";
    readonly merge_gap_seconds: number;
    readonly min_duration_seconds: number;
    readonly window_size: number;
    readonly window_overlap: number;
    readonly cue_separator: string;
    readonly stitch_policy: "bidirectional_max_margin";
    readonly recommended_threshold: number;
    readonly conservative_threshold: number;
    readonly max_span_f1_threshold: number;
}

export const DEFAULT_POSTPROCESS_CONFIG: PostprocessConfig = {
    cue_aggregation: "mean",
    threshold_target: "cue",
    merge_gap_seconds: 6.0,
    min_duration_seconds: 5.0,
    window_size: 1024,
    window_overlap: 128,
    cue_separator: "\n",
    stitch_policy: "bidirectional_max_margin",
    recommended_threshold: 0.9,
    conservative_threshold: 0.95,
    max_span_f1_threshold: 0.85,
};

export interface DetectedSponsorSpan {
    readonly start: number;
    readonly end: number;
    readonly confidence: number;
    readonly cueCount: number;
}

export type LocalAiErrorCode =
    | "unsupported-browser"
    | "model-missing"
    | "incompatible-variant"
    | "device-unavailable"
    | "worker-error"
    | "cancelled"
    | "invalid-input"
    | "wasm-disabled"
    | "host-evicted"
    | "backend-mismatch";

export interface LocalAiDetectSuccess {
    readonly ok: true;
    readonly spans: DetectedSponsorSpan[];
    readonly cueProbs?: number[];
    readonly device: LocalAiDevice;
    readonly actualDevice?: LocalAiDevice;
    readonly variant: ModelVariant;
    readonly threads: number;
    readonly latencyMs: number;
    readonly loadMs: number;
    readonly windowCount: number;
    readonly cached?: boolean;
    readonly resumed?: boolean;
}

export interface LocalAiDetectFailure {
    readonly ok: false;
    readonly code: LocalAiErrorCode;
    readonly message: string;
}

export type LocalAiDetectResult = LocalAiDetectSuccess | LocalAiDetectFailure;

export interface LocalAiCacheCheckResponse {
    readonly detect: LocalAiDetectSuccess | null;
    readonly whisper: {
        readonly cues: SubtitleCue[];
        readonly modelId: WhisperModelId;
        readonly audioSec?: number;
    } | null;
}

export type LocalAiVideoStatus =
    | "idle"
    | "disabled"
    | "unavailable"
    | "skipped-has-server"
    | "fetching-subtitle"
    | "transcribing"
    | "waiting-confirm"
    | "no-subtitle"
    | "login-required"
    | "inferring"
    | "resuming"
    | "done"
    | "model-missing"
    | "incompatible-variant"
    | "error";

export interface LocalAiVideoState {
    readonly status: LocalAiVideoStatus;
    readonly subtitleSource?: "bili_cc" | "ai_zh" | "whisper";
    readonly whisperCached?: boolean;
    readonly whisperModelId?: WhisperModelId;
    readonly whisperEstimatedSec?: number;
    readonly spanCount?: number;
    readonly latencyMs?: number;
    readonly device?: LocalAiDevice;
    readonly actualDevice?: LocalAiDevice;
    readonly variant?: ModelVariant;
    readonly cached?: boolean;
    readonly progress?: { readonly done: number; readonly total: number };
    readonly errorMessage?: string;
}

export interface DeviceCaps {
    readonly webgpu: boolean;
    readonly adapterName?: string;
    readonly isAppleGpu: boolean;
    readonly wasmMultiThread: boolean;
    readonly hardwareConcurrency: number;
    readonly recommendedWasmThreads: number;
}

export interface CachedModelStatus {
    readonly repo: string;
    readonly ready: boolean;
    readonly missingShared: string[];
    readonly installedVariants: ModelVariant[];
    readonly variantBytes: Partial<Record<ModelVariant, number>>;
    readonly sharedBytes: number;
    readonly totalBytes: number;
    readonly postprocessConfig: PostprocessConfig;
    readonly cachedModelVersion?: string;
    readonly outdatedVariants?: ModelVariant[];
}
