import { pipeline } from "@huggingface/transformers";
import { isWasmAllowed } from "../capability";
import { probeDeviceCaps } from "../device";
import type { LocalAiDevice, LocalAiDevicePreference } from "../types";
import {
    getWhisperDtypeForDevice,
    normalizeWhisperModelId,
    resolveWhisperExecution,
} from "./models";
import { inspectCachedWhisperModel } from "./modelStore";
import { normalizeWhisperChunks, RawWhisperChunk } from "./normalize";
import { WHISPER_TARGET_SAMPLE_RATE } from "./audioDecode";
import {
    DEFAULT_WHISPER_CHUNK_LENGTH_SEC,
    DEFAULT_WHISPER_LANGUAGE,
    DEFAULT_WHISPER_MAX_NEW_TOKENS,
    DEFAULT_WHISPER_STRIDE_LENGTH_SEC,
    WhisperModelId,
    WhisperTranscribeResult,
} from "./types";

interface WhisperTensorLike {
    tolist(): unknown;
    dispose?: () => void;
}

interface WhisperPipelineInternals {
    processor?: {
        (audio: Float32Array): Promise<{ input_features: WhisperTensorLike }>;
        feature_extractor?: {
            config?: {
                sampling_rate?: number;
                chunk_length?: number;
                hop_length?: number;
            };
        };
    };
    model?: {
        config?: {
            max_source_positions?: number;
        };
        generate(kwargs: Record<string, unknown>): Promise<ArrayLike<WhisperTensorLike>>;
    };
    tokenizer?: {
        _decode_asr(
            chunks: Array<{ stride: [number, number, number]; tokens: unknown }>,
            options: { time_precision: number; return_timestamps: boolean; force_full_sequences: boolean }
        ): [string, { chunks?: RawWhisperChunk[] }];
    };
}

interface AsrPipelineLike extends WhisperPipelineInternals {
    (
        audio: Float32Array,
        options: Record<string, unknown>
    ): Promise<{ text?: string; chunks?: RawWhisperChunk[] }>;
    dispose?: () => Promise<void> | void;
}

export interface WhisperChunkProgress {
    readonly done: number;
    readonly total: number;
}

export function computeWhisperChunkOffsets(
    sampleCount: number,
    samplingRate: number,
    chunkLengthSec: number,
    strideLengthSec: number
): Array<{ offset: number; offsetEnd: number; isFirst: boolean; isLast: boolean; strideSamples: number }> {
    if (sampleCount <= 0) return [];
    if (!(chunkLengthSec > 0)) {
        return [{ offset: 0, offsetEnd: sampleCount, isFirst: true, isLast: true, strideSamples: 0 }];
    }
    const windowSamples = Math.round(samplingRate * chunkLengthSec);
    const strideSamples = Math.round(samplingRate * strideLengthSec);
    const jump = windowSamples - 2 * strideSamples;
    if (jump <= 0) {
        throw new Error("`chunkLengthSec` must be greater than `2 * strideLengthSec`.");
    }

    const ranges: Array<{ offset: number; offsetEnd: number; isFirst: boolean; isLast: boolean; strideSamples: number }> = [];
    for (let offset = 0; offset < sampleCount; offset += jump) {
        const offsetEnd = offset + windowSamples;
        const isFirst = offset === 0;
        const isLast = offsetEnd >= sampleCount;
        ranges.push({ offset, offsetEnd, isFirst, isLast, strideSamples });
        if (isLast) break;
    }
    return ranges;
}

async function runChunkedWhisperWithProgress(params: {
    asr: AsrPipelineLike;
    pcm: Float32Array;
    language: string;
    maxNewTokens: number;
    chunkLengthSec: number;
    strideLengthSec: number;
    onProgress?: (progress: WhisperChunkProgress) => void;
}): Promise<{ text?: string; chunks?: RawWhisperChunk[] }> {
    const { asr, pcm } = params;
    const feConfig = asr.processor?.feature_extractor?.config;
    const canChunkManually =
        typeof asr.processor === "function" &&
        typeof asr.model?.generate === "function" &&
        typeof asr.tokenizer?._decode_asr === "function" &&
        Boolean(feConfig?.sampling_rate) &&
        Boolean(feConfig?.chunk_length) &&
        Boolean(feConfig?.hop_length) &&
        Boolean(asr.model?.config?.max_source_positions);

    if (!canChunkManually) {
        const result = await asr(pcm, {
            language: params.language,
            task: "transcribe",
            return_timestamps: true,
            chunk_length_s: params.chunkLengthSec,
            stride_length_s: params.strideLengthSec,
            max_new_tokens: params.maxNewTokens,
        });
        params.onProgress?.({ done: 1, total: 1 });
        return result;
    }

    const samplingRate = feConfig!.sampling_rate!;
    const chunkLength = feConfig!.chunk_length!;
    const hopLength = feConfig!.hop_length!;
    const maxSourcePositions = asr.model!.config!.max_source_positions!;
    const timePrecision = chunkLength / maxSourcePositions;

    const ranges = computeWhisperChunkOffsets(
        pcm.length,
        samplingRate,
        params.chunkLengthSec,
        params.strideLengthSec
    );
    const total = ranges.length;
    params.onProgress?.({ done: 0, total });

    const generationBase: Record<string, unknown> = {
        language: params.language,
        task: "transcribe",
        return_timestamps: true,
        chunk_length_s: params.chunkLengthSec,
        stride_length_s: params.strideLengthSec,
        // Required to prevent transformers.js `_generate_with_seek` from looping on music/noise.
        max_new_tokens: params.maxNewTokens,
    };

    const decodedChunks: Array<{ stride: [number, number, number]; tokens: unknown }> = [];
    for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        const subarr = pcm.subarray(r.offset, r.offsetEnd);
        const feature = await asr.processor!(subarr);
        try {
            const numFrames = Math.floor(subarr.length / hopLength);
            const data = await asr.model!.generate({
                inputs: feature.input_features,
                ...generationBase,
                num_frames: numFrames,
            });
            const firstSeq = data[0];
            const tokens = firstSeq.tolist();
            firstSeq?.dispose?.();
            decodedChunks.push({
                stride: [
                    subarr.length / samplingRate,
                    r.isFirst ? 0 : r.strideSamples / samplingRate,
                    r.isLast ? 0 : r.strideSamples / samplingRate,
                ],
                tokens,
            });
        } finally {
            feature?.input_features?.dispose?.();
        }
        params.onProgress?.({ done: i + 1, total });
    }

    const [fullText, optional] = asr.tokenizer!._decode_asr(decodedChunks, {
        time_precision: timePrecision,
        return_timestamps: true,
        force_full_sequences: false,
    });
    return { text: fullText, ...optional };
}

interface LoadedWhisperRuntime {
    readonly key: string;
    readonly modelId: WhisperModelId;
    readonly device: LocalAiDevice;
    readonly wasmThreads: number;
    readonly asr: AsrPipelineLike;
}

let loadedWhisper: LoadedWhisperRuntime | null = null;
let loadingPromise: Promise<{ rt: LoadedWhisperRuntime; loadMs: number }> | null = null;
let loadingKey: string | null = null;

export async function disposeWhisperPipeline(): Promise<void> {
    loadingPromise = null;
    loadingKey = null;
    if (!loadedWhisper) return;
    const prev = loadedWhisper;
    loadedWhisper = null;
    try {
        await prev.asr.dispose?.();
    } catch {
        // Ignore disposal errors during cleanup.
    }
}

export async function runWhisperTranscribe(params: {
    pcm: Float32Array;
    audioSec: number;
    modelId: WhisperModelId;
    devicePreference: LocalAiDevicePreference;
    language: string;
    maxNewTokens: number;
    chunkLengthSec: number;
    strideLengthSec: number;
    configureEnv: (wasmThreads: number) => void;
    onProgress?: (progress: WhisperChunkProgress) => void;
}): Promise<WhisperTranscribeResult> {
    if (!(params.pcm instanceof Float32Array) || params.pcm.length === 0) {
        return { ok: false, code: "invalid-input", message: "Empty PCM buffer provided to Whisper." };
    }

    const requestedModelId = normalizeWhisperModelId(params.modelId);
    const caps = await probeDeviceCaps();
    const wasmAllowed = isWasmAllowed();

    // First resolve with device capabilities (handles large-v3-turbo WebGPU-only downgrade).
    const initialPlan = resolveWhisperExecution({
        modelId: requestedModelId,
        devicePreference: params.devicePreference,
        caps,
        wasmAllowed,
    });
    if (!initialPlan) {
        return {
            ok: false,
            code: "device-unavailable",
            message: "No compatible WebGPU/WASM execution backend available for Whisper.",
        };
    }

    const cacheStatus = await inspectCachedWhisperModel(caches, initialPlan.modelId);
    if (!cacheStatus.ready) {
        return {
            ok: false,
            code: "model-missing",
            message:
                cacheStatus.missingShared.length > 0
                    ? `Missing Whisper model files (${initialPlan.modelId}): ${cacheStatus.missingShared.join(", ")}`
                    : `Whisper model weights not installed in Cache Storage: ${initialPlan.modelId}`,
        };
    }

    // Refine execution device against installed weights for the resolved model.
    const plan = resolveWhisperExecution({
        modelId: initialPlan.modelId,
        devicePreference: params.devicePreference,
        caps,
        wasmAllowed,
        installedDevices: cacheStatus.installedDevices,
    });
    if (!plan || !cacheStatus.installedDevices.includes(plan.device)) {
        return {
            ok: false,
            code: "model-missing",
            message: `Whisper weights for ${initialPlan.modelId} (${plan?.device ?? params.devicePreference}) are not installed.`,
        };
    }

    const wasmThreads = plan.device === "webgpu" ? 1 : caps.recommendedWasmThreads;
    const key = `${plan.modelId}|${plan.device}|${wasmThreads}`;

    let rt: LoadedWhisperRuntime;
    let loadMs = 0;

    try {
        if (loadedWhisper && loadedWhisper.key === key) {
            rt = loadedWhisper;
        } else if (loadingPromise && loadingKey === key) {
            const loaded = await loadingPromise;
            rt = loaded.rt;
            loadMs = loaded.loadMs;
        } else {
            await disposeWhisperPipeline();
            // Re-check after awaiting dispose in case a concurrent request started loading.
            if (loadedWhisper && loadedWhisper.key === key) {
                rt = loadedWhisper;
            } else if (loadingPromise && loadingKey === key) {
                const loaded = await loadingPromise;
                rt = loaded.rt;
                loadMs = loaded.loadMs;
            } else {
                loadingKey = key;
                const loadTask = (async () => {
                    params.configureEnv(wasmThreads);
                    const tLoad0 = performance.now();
                    const dtype = getWhisperDtypeForDevice(plan.device);
                    const asr = (await pipeline("automatic-speech-recognition", plan.modelId, {
                        device: plan.device,
                        dtype,
                    })) as unknown as AsrPipelineLike;
                    const elapsed = Math.round((performance.now() - tLoad0) * 10) / 10;
                    const runtime: LoadedWhisperRuntime = {
                        key,
                        modelId: plan.modelId,
                        device: plan.device,
                        wasmThreads,
                        asr,
                    };
                    loadedWhisper = runtime;
                    return { rt: runtime, loadMs: elapsed };
                })().finally(() => {
                    if (loadingKey === key) {
                        loadingPromise = null;
                        loadingKey = null;
                    }
                });
                loadingPromise = loadTask;
                const loaded = await loadTask;
                rt = loaded.rt;
                loadMs = loaded.loadMs;
            }
        }

        const tInfer0 = performance.now();
        const raw = await runChunkedWhisperWithProgress({
            asr: rt.asr,
            pcm: params.pcm,
            language: params.language || DEFAULT_WHISPER_LANGUAGE,
            maxNewTokens: params.maxNewTokens ?? DEFAULT_WHISPER_MAX_NEW_TOKENS,
            chunkLengthSec: params.chunkLengthSec ?? DEFAULT_WHISPER_CHUNK_LENGTH_SEC,
            strideLengthSec: params.strideLengthSec ?? DEFAULT_WHISPER_STRIDE_LENGTH_SEC,
            onProgress: params.onProgress,
        });
        const inferMs = Math.round(performance.now() - tInfer0);
        const audioSec =
            Number.isFinite(params.audioSec) && params.audioSec > 0
                ? params.audioSec
                : params.pcm.length / WHISPER_TARGET_SAMPLE_RATE;
        const cues = normalizeWhisperChunks(raw?.chunks, audioSec);
        const rtf = Number((inferMs / 1000 / Math.max(audioSec, 0.001)).toFixed(3));

        return {
            ok: true,
            cues,
            modelId: rt.modelId,
            device: rt.device,
            loadMs,
            inferMs,
            audioSec: Number(audioSec.toFixed(3)),
            rtf,
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const isMissing = message.toLowerCase().includes("missing from cache storage");
        return {
            ok: false,
            code: isMissing ? "model-missing" : "worker-error",
            message,
        };
    }
}
