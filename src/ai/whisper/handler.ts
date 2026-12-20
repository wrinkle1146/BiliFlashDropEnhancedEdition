import { KeyedRunCoordinator } from "../runCoordinator";
import type { LocalAiDevicePreference } from "../types";
import { buildWhisperCacheKey, WhisperCacheEntry, WhisperResultCache } from "./cache";
import { normalizeWhisperModelId } from "./models";
import { DEFAULT_WHISPER_LANGUAGE, WhisperModelId, WhisperTranscribeResult } from "./types";

export interface WhisperProgressEventPayload {
    readonly videoId: string;
    readonly cid: string;
    readonly done: number;
    readonly total: number;
}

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
    readonly tabId?: number;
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
        onProgress?: (progress: { done: number; total: number }) => void;
    }) => Promise<WhisperTranscribeResult>;
    resultCache: WhisperResultCache;
    disposeEngine: () => Promise<void>;
    publishProgress?: (tabId: number, payload: WhisperProgressEventPayload) => void;
}

/**
 * Coordinates background Whisper transcription requests via `KeyedRunCoordinator`:
 * - Checks `WhisperResultCache` before launching offscreen decode/inference.
 * - Deduplicates concurrent requests for the same `(modelId, videoId, cid, language)` key.
 * - Supports per-video cancellation (`cancelVideo`) and global invalidation (`invalidate`).
 */
export class WhisperTranscribeCoordinator {
    private readonly runs = new KeyedRunCoordinator<WhisperTranscribeResult>();

    constructor(private readonly deps: WhisperCoordinatorDeps) {}

    async lookupCached(params: {
        videoId: string;
        cid: string;
        modelId: WhisperModelId;
        language: string;
    }): Promise<(WhisperCacheEntry & { modelId: WhisperModelId }) | undefined> {
        const videoId = String(params.videoId || "").trim();
        const cid = String(params.cid || videoId).trim();
        if (!videoId) return undefined;
        const modelId = normalizeWhisperModelId(params.modelId);
        const language = (params.language || DEFAULT_WHISPER_LANGUAGE).trim() || DEFAULT_WHISPER_LANGUAGE;
        const cached = await this.deps.resultCache.get({ modelId, videoId, cid, language });
        if (!cached || cached.cues.length === 0) return undefined;
        return { ...cached, modelId };
    }

    async transcribe(params: WhisperTranscribeRequestParams): Promise<WhisperTranscribeResult> {
        const videoId = String(params.videoId || "").trim();
        const cid = String(params.cid || videoId).trim();
        if (!videoId) {
            return { ok: false, code: "invalid-input", message: "Missing videoId for Whisper transcription." };
        }
        const modelId = normalizeWhisperModelId(params.modelId);
        const language = (params.language || DEFAULT_WHISPER_LANGUAGE).trim() || DEFAULT_WHISPER_LANGUAGE;

        const cacheKeyParams = { modelId, videoId, cid, language };
        const cacheKey = buildWhisperCacheKey(cacheKeyParams);

        return this.runs.execute({
            key: cacheKey,
            groupKey: videoId,
            ignoreCache: params.ignoreCache,
            tabId: params.tabId,
            run: async (ctx) => {
                if (!params.ignoreCache) {
                    const cached = await this.deps.resultCache.get(cacheKeyParams);
                    if (cached && !ctx.isCancelled() && ctx.isCacheEpochCurrent()) {
                        return {
                            ok: true,
                            cues: cached.cues,
                            modelId,
                            device: cached.device ?? "wasm",
                            loadMs: 0,
                            inferMs: 0,
                            audioSec: cached.audioSec ?? 0,
                            rtf: 0,
                            cached: true,
                        };
                    }
                }

                if (ctx.isCancelled()) {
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
                    onProgress: ({ done, total }) => {
                        if (!this.deps.publishProgress) return;
                        ctx.emitProgress((tabId) => {
                            this.deps.publishProgress!(tabId, { videoId, cid, done, total });
                        });
                    },
                });

                if (ctx.isCancelled()) {
                    return { ok: false, code: "cancelled", message: "Whisper transcription superseded." };
                }

                if (result.ok && ctx.isCacheEpochCurrent()) {
                    await this.deps.resultCache.set(cacheKeyParams, result.cues, result.audioSec, result.device);
                }
                return result;
            },
        });
    }

    cancelVideo(videoId: string, tabId?: number): void {
        this.runs.cancelGroup(videoId, tabId);
    }

    async onCacheCleared(): Promise<void> {
        this.runs.advanceCacheEpoch();
        await this.deps.resultCache.clear();
    }

    async invalidate(): Promise<void> {
        this.runs.invalidateAll();
        await Promise.all([this.deps.resultCache.clear(), this.deps.disposeEngine()]);
    }
}
