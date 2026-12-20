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
import type { WhisperModelId, WhisperTranscribeResult } from "./types";

interface AsrPipelineLike {
    (
        audio: Float32Array,
        options: Record<string, unknown>
    ): Promise<{ text?: string; chunks?: RawWhisperChunk[] }>;
    dispose?: () => Promise<void> | void;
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

        const tInfer0 = performance.now();
        const raw = await rt.asr(params.pcm, {
            language: params.language || "zh",
            task: "transcribe",
            return_timestamps: true,
            chunk_length_s: params.chunkLengthSec || 30,
            stride_length_s: params.strideLengthSec || 5,
            // Required to prevent transformers.js `_generate_with_seek` from looping on music/noise.
            max_new_tokens: params.maxNewTokens || 440,
        });
        const inferMs = Math.round(performance.now() - tInfer0);
        const audioSec =
            Number.isFinite(params.audioSec) && params.audioSec > 0
                ? params.audioSec
                : params.pcm.length / 16_000;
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
