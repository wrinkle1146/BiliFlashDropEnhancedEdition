import type { LocalAiDevicePreference } from "../types";
import { buildWhisperCacheKey, WhisperResultCache } from "./cache";
import { normalizeWhisperModelId } from "./models";
import type { WhisperModelId, WhisperTranscribeResult } from "./types";

export interface WhisperTranscribeRequestParams {
    readonly videoId: string;
    readonly cid: string;
    readonly audioUrls?: string[];
    readonly audioBase64?: string;
    readonly modelId: WhisperModelId;
    readonly devicePreference: LocalAiDevicePreference;
    readonly language: string;
    readonly ignoreCache?: boolean;
    readonly maxNewTokens?: number;
    readonly chunkLengthSec?: number;
    readonly strideLengthSec?: number;
}

export interface WhisperCoordinatorDeps {
    runTranscribe: (params: {
        audioUrls?: string[];
        audioBase64?: string;
        modelId: WhisperModelId;
        devicePreference: LocalAiDevicePreference;
        language: string;
        maxNewTokens?: number;
        chunkLengthSec?: number;
        strideLengthSec?: number;
    }) => Promise<WhisperTranscribeResult>;
    resultCache: WhisperResultCache;
    disposeEngine: () => Promise<void>;
}

interface InFlightWhisperRun {
    readonly videoId: string;
    readonly generation: number;
    readonly promise: Promise<WhisperTranscribeResult>;
    cancelled: boolean;
}

/**
 * Coordinates background Whisper transcription requests:
 * - Checks `WhisperResultCache` before launching offscreen decode/inference.
 * - Deduplicates concurrent requests for the same `(modelId, videoId, cid, language)` key.
 * - Supports per-video cancellation (`cancelVideo`) for rapid Douyin feed switching and
 *   global invalidation (`invalidate`) when models or caches are cleared.
 */
export class WhisperTranscribeCoordinator {
    private readonly inFlight = new Map<string, InFlightWhisperRun>();
    private generation = 0;
    private cacheEpoch = 0;

    constructor(private readonly deps: WhisperCoordinatorDeps) {}

    async transcribe(params: WhisperTranscribeRequestParams): Promise<WhisperTranscribeResult> {
        const videoId = String(params.videoId || "").trim();
        const cid = String(params.cid || videoId).trim();
        if (!videoId) {
            return { ok: false, code: "invalid-input", message: "Missing videoId for Whisper transcription." };
        }
        const modelId = normalizeWhisperModelId(params.modelId);
        const language = (params.language || "zh").trim() || "zh";

        const cacheKeyParams = { modelId, videoId, cid, language };
        const cacheKey = buildWhisperCacheKey(cacheKeyParams);

        if (!params.ignoreCache) {
            const existing = this.inFlight.get(cacheKey);
            if (existing && !existing.cancelled) {
                return existing.promise;
            }
        }

        const runGeneration = this.generation;
        const runCacheEpoch = this.cacheEpoch;

        const run: InFlightWhisperRun = {
            videoId,
            generation: runGeneration,
            cancelled: false,
            promise: Promise.resolve({ ok: false, code: "cancelled", message: "Uninitialized" }),
        };

        const promise = (async (): Promise<WhisperTranscribeResult> => {
            if (!params.ignoreCache) {
                const cached = await this.deps.resultCache.get(cacheKeyParams);
                if (
                    cached &&
                    !run.cancelled &&
                    runGeneration === this.generation &&
                    runCacheEpoch === this.cacheEpoch
                ) {
                    return {
                        ok: true,
                        cues: cached.cues,
                        modelId,
                        device: "wasm",
                        loadMs: 0,
                        inferMs: 0,
                        audioSec: cached.audioSec ?? 0,
                        rtf: 0,
                        cached: true,
                    };
                }
            }

            if (run.cancelled || runGeneration !== this.generation) {
                return { ok: false, code: "cancelled", message: "Whisper transcription cancelled." };
            }

            const hasAudioInput =
                (Array.isArray(params.audioUrls) && params.audioUrls.length > 0) ||
                (typeof params.audioBase64 === "string" && params.audioBase64.length > 0);
            if (!hasAudioInput) {
                return { ok: false, code: "audio-fetch-failed", message: "No audio stream URLs captured." };
            }

            const result = await this.deps.runTranscribe({
                audioUrls: params.audioUrls,
                audioBase64: params.audioBase64,
                modelId,
                devicePreference: params.devicePreference,
                language,
                maxNewTokens: params.maxNewTokens,
                chunkLengthSec: params.chunkLengthSec,
                strideLengthSec: params.strideLengthSec,
            });

            if (run.cancelled || runGeneration !== this.generation) {
                return { ok: false, code: "cancelled", message: "Whisper transcription superseded." };
            }

            if (result.ok && runCacheEpoch === this.cacheEpoch) {
                await this.deps.resultCache.set(cacheKeyParams, result.cues, result.audioSec);
            }
            return result;
        })();

        (run as { promise: Promise<WhisperTranscribeResult> }).promise = promise;

        if (!params.ignoreCache) {
            this.inFlight.set(cacheKey, run);
        }

        try {
            return await promise;
        } finally {
            if (this.inFlight.get(cacheKey) === run) {
                this.inFlight.delete(cacheKey);
            }
        }
    }

    cancelVideo(videoId: string): void {
        if (!videoId) return;
        for (const [key, run] of this.inFlight.entries()) {
            if (run.videoId === videoId) {
                run.cancelled = true;
                this.inFlight.delete(key);
            }
        }
    }

    async onCacheCleared(): Promise<void> {
        this.cacheEpoch += 1;
        this.inFlight.clear();
        await this.deps.resultCache.clear();
    }

    async invalidate(): Promise<void> {
        this.generation += 1;
        this.cacheEpoch += 1;
        for (const run of this.inFlight.values()) {
            run.cancelled = true;
        }
        this.inFlight.clear();
        await Promise.all([this.deps.resultCache.clear(), this.deps.disposeEngine()]);
    }
}
