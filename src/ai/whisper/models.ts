import type { DeviceCaps, LocalAiDevice, LocalAiDevicePreference } from "../types";
import type { WhisperModelId, WhisperModelSpec } from "./types";

export const DEFAULT_WHISPER_MODEL_ID: WhisperModelId = "onnx-community/whisper-base";

export const WHISPER_SHARED_FILES = [
    "config.json",
    "generation_config.json",
    "preprocessor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
] as const;

export const WHISPER_REQUIRED_SHARED_FILES = [
    "config.json",
    "generation_config.json",
    "preprocessor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
] as const;

export const WHISPER_MODEL_ORDER: readonly WhisperModelId[] = [
    "onnx-community/whisper-tiny",
    "onnx-community/whisper-base",
    "onnx-community/whisper-small",
    "onnx-community/whisper-large-v3-turbo",
];

/**
 * Registered Whisper ONNX models verified on Apple M5 / Chrome 159.
 * `whisper-medium` is intentionally omitted (24-layer decoder is slower than large-v3-turbo
 * and OOMs under WASM q8). `whisper-large-v3-turbo` is restricted to WebGPU (`fp16`+`q4`)
 * because WASM hits `std::bad_alloc`.
 */
export const WHISPER_MODELS: Record<WhisperModelId, WhisperModelSpec> = {
    "onnx-community/whisper-tiny": {
        id: "onnx-community/whisper-tiny",
        label: "Whisper Tiny",
        shortName: "tiny",
        wasmBytes: 40_844_231,
        webgpuBytes: 103_232_894,
        supportedDevices: ["wasm", "webgpu"],
        encoderFp16File: "onnx/encoder_model_fp16.onnx",
        decoderQ4File: "onnx/decoder_model_merged_q4.onnx",
        encoderQ8File: "onnx/encoder_model_quantized.onnx",
        decoderQ8File: "onnx/decoder_model_merged_quantized.onnx",
        sharedFiles: WHISPER_SHARED_FILES,
        requiredSharedFiles: WHISPER_REQUIRED_SHARED_FILES,
        estimatedWebgpuRtf: 0.05,
        estimatedWasmRtf: 0.09,
        note: "Chinese audio may repeat; base or small is recommended.",
    },
    "onnx-community/whisper-base": {
        id: "onnx-community/whisper-base",
        label: "Whisper Base",
        shortName: "base",
        wasmBytes: 76_894_629,
        webgpuBytes: 164_935_031,
        supportedDevices: ["wasm", "webgpu"],
        encoderFp16File: "onnx/encoder_model_fp16.onnx",
        decoderQ4File: "onnx/decoder_model_merged_q4.onnx",
        encoderQ8File: "onnx/encoder_model_quantized.onnx",
        decoderQ8File: "onnx/decoder_model_merged_quantized.onnx",
        sharedFiles: WHISPER_SHARED_FILES,
        requiredSharedFiles: WHISPER_REQUIRED_SHARED_FILES,
        estimatedWebgpuRtf: 0.09,
        estimatedWasmRtf: 0.11,
        note: "Default. Fast and compact with reliable sponsor detection.",
    },
    "onnx-community/whisper-small": {
        id: "onnx-community/whisper-small",
        label: "Whisper Small",
        shortName: "small",
        wasmBytes: 249_077_005,
        webgpuBytes: 409_757_083,
        supportedDevices: ["wasm", "webgpu"],
        encoderFp16File: "onnx/encoder_model_fp16.onnx",
        decoderQ4File: "onnx/decoder_model_merged_q4.onnx",
        encoderQ8File: "onnx/encoder_model_quantized.onnx",
        decoderQ8File: "onnx/decoder_model_merged_quantized.onnx",
        sharedFiles: WHISPER_SHARED_FILES,
        requiredSharedFiles: WHISPER_REQUIRED_SHARED_FILES,
        estimatedWebgpuRtf: 0.15,
        estimatedWasmRtf: 0.25,
        note: "Recommended sweet spot for Chinese accuracy on WASM and WebGPU.",
    },
    "onnx-community/whisper-large-v3-turbo": {
        id: "onnx-community/whisper-large-v3-turbo",
        label: "Whisper Large-v3 Turbo",
        shortName: "large-v3-turbo",
        wasmBytes: 0,
        webgpuBytes: 1_608_489_825,
        supportedDevices: ["webgpu"],
        encoderFp16File: "onnx/encoder_model_fp16.onnx",
        decoderQ4File: "onnx/decoder_model_merged_q4.onnx",
        encoderQ8File: null,
        decoderQ8File: null,
        sharedFiles: WHISPER_SHARED_FILES,
        requiredSharedFiles: WHISPER_REQUIRED_SHARED_FILES,
        estimatedWebgpuRtf: 0.13,
        estimatedWasmRtf: 0,
        note: "Highest quality with 4-layer decoder; requires WebGPU (~1.6 GB).",
    },
};

export function isValidWhisperModelId(value: unknown): value is WhisperModelId {
    return typeof value === "string" && value in WHISPER_MODELS;
}

export function normalizeWhisperModelId(value: unknown): WhisperModelId {
    return isValidWhisperModelId(value) ? value : DEFAULT_WHISPER_MODEL_ID;
}

export function getWhisperModelSpec(modelId: WhisperModelId): WhisperModelSpec {
    return WHISPER_MODELS[modelId] ?? WHISPER_MODELS[DEFAULT_WHISPER_MODEL_ID];
}

export function getWhisperOnnxFilesForDevice(
    modelId: WhisperModelId,
    device: LocalAiDevice
): [string, string] | null {
    const spec = getWhisperModelSpec(modelId);
    if (!spec.supportedDevices.includes(device)) return null;
    if (device === "webgpu") {
        return [spec.encoderFp16File, spec.decoderQ4File];
    }
    if (!spec.encoderQ8File || !spec.decoderQ8File) return null;
    return [spec.encoderQ8File, spec.decoderQ8File];
}

export function getWhisperDtypeForDevice(
    device: LocalAiDevice
): { encoder_model: "fp16" | "q8"; decoder_model_merged: "q4" | "q8" } {
    if (device === "webgpu") {
        return { encoder_model: "fp16", decoder_model_merged: "q4" };
    }
    return { encoder_model: "q8", decoder_model_merged: "q8" };
}

export interface WhisperExecutionResolution {
    readonly modelId: WhisperModelId;
    readonly device: LocalAiDevice;
    readonly downgradedFrom?: WhisperModelId;
}

/**
 * Resolve concrete `(modelId, device)` given user preference, device capabilities,
 * and optionally which devices are installed in cache.
 * - `large-v3-turbo` requires WebGPU; if WebGPU is unavailable, falls back to `whisper-small` on WASM.
 * - If `installedDevices` is supplied, prefers an installed device compatible with `devicePreference`.
 */
export function resolveWhisperExecution(params: {
    modelId: WhisperModelId;
    devicePreference: LocalAiDevicePreference;
    caps: Pick<DeviceCaps, "webgpu">;
    wasmAllowed?: boolean;
    installedDevices?: readonly LocalAiDevice[];
}): WhisperExecutionResolution | null {
    const wasmAllowed = params.wasmAllowed ?? true;
    const spec = getWhisperModelSpec(params.modelId);
    const canWebGpu = params.caps.webgpu && spec.supportedDevices.includes("webgpu");
    const canWasm = wasmAllowed && spec.supportedDevices.includes("wasm");

    // Special case: user chose large-v3-turbo (WebGPU-only), but WebGPU is unavailable or user forced WASM.
    if (!spec.supportedDevices.includes("wasm") && (!params.caps.webgpu || params.devicePreference === "wasm")) {
        if (!wasmAllowed) return null;
        return {
            modelId: "onnx-community/whisper-small",
            device: "wasm",
            downgradedFrom: params.modelId,
        };
    }

    const candidates: LocalAiDevice[] = [];
    if (params.devicePreference === "webgpu") {
        if (canWebGpu) candidates.push("webgpu");
    } else if (params.devicePreference === "wasm") {
        if (canWasm) candidates.push("wasm");
    } else {
        // Auto: prefer WebGPU when available, else WASM.
        if (canWebGpu) candidates.push("webgpu");
        if (canWasm) candidates.push("wasm");
    }

    if (candidates.length === 0) return null;

    if (params.installedDevices && params.installedDevices.length > 0) {
        const installedMatch = candidates.find((d) => params.installedDevices!.includes(d));
        if (installedMatch) {
            return { modelId: params.modelId, device: installedMatch };
        }
    }

    return { modelId: params.modelId, device: candidates[0] };
}

export function estimateWhisperTranscribeSec(
    durationSec: number,
    modelId: WhisperModelId,
    device: LocalAiDevice
): number {
    if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
    const spec = getWhisperModelSpec(modelId);
    const rtf =
        device === "webgpu"
            ? spec.estimatedWebgpuRtf
            : spec.estimatedWasmRtf || spec.estimatedWebgpuRtf;
    return Math.max(1, Math.round(durationSec * rtf));
}
