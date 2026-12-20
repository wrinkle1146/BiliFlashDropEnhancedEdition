import type { LocalAiBenchmarkRowResult } from "./benchmark";
import { selectHost } from "./host";
import type { ComputeHost } from "./host/types";
import { createSessionJobStorage, JobStorage, runChunkedDetectJob } from "./job";
import { LOCAL_AI_PROTOCOL, OffscreenProbeReply, OffscreenReply, WhisperProgressPayload, WorkerRequest } from "./offscreen/protocol";
import {
    DEFAULT_LOCAL_AI_REPO,
    LocalAiDetectResult,
    LocalAiDevice,
    LocalAiDevicePreference,
    LocalAiSensitivity,
    ModelVariant,
    SubtitleCue,
} from "./types";
import {
    DEFAULT_WHISPER_CHUNK_LENGTH_SEC,
    DEFAULT_WHISPER_LANGUAGE,
    DEFAULT_WHISPER_MAX_NEW_TOKENS,
    DEFAULT_WHISPER_STRIDE_LENGTH_SEC,
    WhisperModelId,
    WhisperTranscribeResult,
} from "./whisper/types";

const IDLE_CLOSE_MS = 5 * 60 * 1000;
const EPHEMERAL_IDLE_CLOSE_MS = 60 * 1000;
const INFERENCE_TIMEOUT_MS = 120 * 1000;
const WHISPER_TIMEOUT_MS = 10 * 60 * 1000;
const CONTROL_TIMEOUT_MS = 10 * 1000;

const DEFAULT_ORT_ASSETS = {
    mjs: "ort/ort-wasm-simd-threaded.asyncify.mjs",
    wasm: "ort/ort-wasm-simd-threaded.asyncify.wasm",
} as const;

export class LocalAiEngine {
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private reqCounter = 0;

    constructor(private readonly hostOverride?: ComputeHost | null) {}

    private resolveHost(): ComputeHost | null {
        if (this.hostOverride !== undefined) {
            return this.hostOverride;
        }
        if (typeof __BSB_LOCAL_AI_MOCK_HOST__ !== "undefined" && __BSB_LOCAL_AI_MOCK_HOST__) {
            const injected = (globalThis as { __BSB_MOCK_LOCAL_AI_HOST__?: ComputeHost }).__BSB_MOCK_LOCAL_AI_HOST__;
            if (injected) return injected;
        }
        return selectHost();
    }

    private nextRequestId(): string {
        this.reqCounter += 1;
        return `bsb-ai-${Date.now()}-${this.reqCounter}`;
    }

    private resolveOrtAssetUrls(): { mjs: string; wasm: string } {
        const assets =
            typeof __BSB_ORT_ASSETS__ !== "undefined" && __BSB_ORT_ASSETS__ !== null
                ? __BSB_ORT_ASSETS__
                : DEFAULT_ORT_ASSETS;
        return {
            mjs: chrome.runtime.getURL(assets.mjs),
            wasm: chrome.runtime.getURL(assets.wasm),
        };
    }

    private clearIdleTimer(): void {
        if (this.idleTimer !== null) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private touchIdleTimer(ephemeral: boolean): void {
        this.clearIdleTimer();
        const idleMs = ephemeral ? EPHEMERAL_IDLE_CLOSE_MS : IDLE_CLOSE_MS;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            void this.disposeAndClose();
        }, idleMs);
    }

    private async runRequest<T extends OffscreenReply>(
        host: ComputeHost,
        req: WorkerRequest,
        timeoutMs: number,
        onProgress?: (progress: WhisperProgressPayload) => void
    ): Promise<T> {
        try {
            const reply = await host.request<T>(req, timeoutMs, onProgress);
            this.touchIdleTimer(host.ephemeral);
            return reply;
        } catch (err) {
            this.clearIdleTimer();
            throw err;
        }
    }

    async detect(params: {
        cues: SubtitleCue[];
        sensitivity: LocalAiSensitivity;
        windowOverlap?: number;
        devicePreference: LocalAiDevicePreference;
        preferredVariant: ModelVariant | "auto";
        repo?: string;
        cacheKey?: string;
        resetJob?: boolean;
        windowsPerBatch?: number;
        jobStorage?: JobStorage;
        onProgress?: (progress: { done: number; total: number }) => void;
    }): Promise<LocalAiDetectResult> {
        const host = this.resolveHost();
        if (!host) {
            return {
                ok: false,
                code: "unsupported-browser",
                message: "Local AI inference is not supported in this browser.",
            };
        }
        try {
            const ort = this.resolveOrtAssetUrls();
            if (host.ephemeral && params.cacheKey) {
                return await runChunkedDetectJob({
                    host,
                    storage: params.jobStorage ?? createSessionJobStorage(),
                    cacheKey: params.cacheKey,
                    repo: params.repo || DEFAULT_LOCAL_AI_REPO,
                    cues: params.cues,
                    sensitivity: params.sensitivity,
                    windowOverlap: params.windowOverlap,
                    devicePreference: params.devicePreference,
                    preferredVariant: params.preferredVariant,
                    ortMjsUrl: ort.mjs,
                    ortWasmUrl: ort.wasm,
                    timeoutMs: INFERENCE_TIMEOUT_MS,
                    nextRequestId: () => this.nextRequestId(),
                    windowsPerBatch: params.windowsPerBatch,
                    resetJob: params.resetJob,
                    onProgress: params.onProgress,
                    onBatchDone: () => this.touchIdleTimer(host.ephemeral),
                });
            }
            return await this.runRequest<LocalAiDetectResult>(
                host,
                {
                    type: "detect",
                    id: this.nextRequestId(),
                    protocol: LOCAL_AI_PROTOCOL,
                    repo: params.repo || DEFAULT_LOCAL_AI_REPO,
                    cues: params.cues,
                    sensitivity: params.sensitivity,
                    windowOverlap: params.windowOverlap,
                    devicePreference: params.devicePreference,
                    preferredVariant: params.preferredVariant,
                    ortMjsUrl: ort.mjs,
                    ortWasmUrl: ort.wasm,
                },
                INFERENCE_TIMEOUT_MS
            );
        } catch (err) {
            return {
                ok: false,
                code: "worker-error",
                message: err instanceof Error ? err.message : String(err),
            };
        }
    }

    async probe(repo: string = DEFAULT_LOCAL_AI_REPO): Promise<OffscreenProbeReply | { ok: false; message: string }> {
        const host = this.resolveHost();
        if (!host) {
            return { ok: false, message: "Local AI inference is not supported in this browser." };
        }
        try {
            return await this.runRequest<OffscreenProbeReply>(
                host,
                {
                    type: "probe",
                    id: this.nextRequestId(),
                    repo,
                },
                CONTROL_TIMEOUT_MS
            );
        } catch (err) {
            return {
                ok: false,
                message: err instanceof Error ? err.message : String(err),
            };
        }
    }

    async benchmark(params: {
        variant: ModelVariant;
        device: LocalAiDevice;
        sensitivity: LocalAiSensitivity;
        repo?: string;
    }): Promise<LocalAiBenchmarkRowResult> {
        const key = `${params.variant}:${params.device}`;
        const host = this.resolveHost();
        if (!host) {
            return {
                key,
                ok: false,
                variant: params.variant,
                device: params.device,
                threads: 1,
                error: "Local AI inference is not supported in this browser.",
            };
        }
        try {
            const ort = this.resolveOrtAssetUrls();
            return await this.runRequest<LocalAiBenchmarkRowResult>(
                host,
                {
                    type: "benchmark",
                    id: this.nextRequestId(),
                    repo: params.repo || DEFAULT_LOCAL_AI_REPO,
                    variant: params.variant,
                    device: params.device,
                    sensitivity: params.sensitivity,
                    ortMjsUrl: ort.mjs,
                    ortWasmUrl: ort.wasm,
                },
                INFERENCE_TIMEOUT_MS
            );
        } catch (err) {
            return {
                key,
                ok: false,
                variant: params.variant,
                device: params.device,
                threads: 1,
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }

    async transcribe(params: {
        audioUrls?: string[];
        audioBase64?: string;
        modelId: WhisperModelId;
        devicePreference: LocalAiDevicePreference;
        language?: string;
        maxNewTokens?: number;
        chunkLengthSec?: number;
        strideLengthSec?: number;
        onProgress?: (progress: WhisperProgressPayload) => void;
    }): Promise<WhisperTranscribeResult> {
        const host = this.resolveHost();
        if (!host) {
            return {
                ok: false,
                code: "unsupported-browser",
                message: "Local AI Whisper transcription is not supported in this browser.",
            };
        }
        try {
            const ort = this.resolveOrtAssetUrls();
            return await this.runRequest<WhisperTranscribeResult>(
                host,
                {
                    type: "whisperTranscribe",
                    id: this.nextRequestId(),
                    protocol: LOCAL_AI_PROTOCOL,
                    audioUrls: params.audioUrls,
                    audioBase64: params.audioBase64,
                    modelId: params.modelId,
                    devicePreference: params.devicePreference,
                    language: params.language || DEFAULT_WHISPER_LANGUAGE,
                    maxNewTokens: params.maxNewTokens ?? DEFAULT_WHISPER_MAX_NEW_TOKENS,
                    chunkLengthSec: params.chunkLengthSec ?? DEFAULT_WHISPER_CHUNK_LENGTH_SEC,
                    strideLengthSec: params.strideLengthSec ?? DEFAULT_WHISPER_STRIDE_LENGTH_SEC,
                    ortMjsUrl: ort.mjs,
                    ortWasmUrl: ort.wasm,
                },
                WHISPER_TIMEOUT_MS,
                params.onProgress
            );
        } catch (err) {
            return {
                ok: false,
                code: "worker-error",
                message: err instanceof Error ? err.message : String(err),
            };
        }
    }

    async disposeAndClose(): Promise<void> {
        this.clearIdleTimer();
        const host = this.resolveHost();
        if (!host) return;
        await host.dispose();
    }
}

export const localAiEngine = new LocalAiEngine();
