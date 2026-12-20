import { KeyedRunCoordinator } from "./runCoordinator";
import {
    LOCAL_AI_MODEL_VERSION,
    LocalAiDetectResult,
    LocalAiDetectSuccess,
    LocalAiDevicePreference,
    LocalAiSensitivity,
    LocalAiWindowOverlap,
    ModelVariant,
    SubtitleCue,
} from "./types";

export interface LocalAiDetectRequestParams {
    videoID: string;
    cid: string;
    cues: SubtitleCue[];
    sensitivity: LocalAiSensitivity;
    windowOverlap: LocalAiWindowOverlap;
    devicePreference: LocalAiDevicePreference;
    preferredVariant: ModelVariant | "auto";
    repo: string;
    ignoreCache: boolean;
    isAutoResume?: boolean;
    tabId?: number;
}

export interface LocalAiEngineDetectParams {
    cues: SubtitleCue[];
    sensitivity: LocalAiSensitivity;
    windowOverlap: LocalAiWindowOverlap;
    devicePreference: LocalAiDevicePreference;
    preferredVariant: ModelVariant | "auto";
    repo: string;
    cacheKey: string;
    resetJob: boolean;
    onProgress: (progress: { done: number; total: number }) => void;
}

export interface LocalAiResultCacheStore {
    get(key: string, countAsHit?: boolean): Promise<LocalAiDetectSuccess | undefined>;
    set(key: string, value: LocalAiDetectSuccess): Promise<void>;
    clear(): Promise<void>;
}

export interface LocalAiProgressPayload {
    videoID: string;
    cid: string;
    done: number;
    total: number;
}

export interface LocalAiDetectCoordinatorDeps {
    runDetect: (params: LocalAiEngineDetectParams) => Promise<LocalAiDetectResult>;
    resultCache: LocalAiResultCacheStore;
    clearJobs: () => Promise<void>;
    disposeEngine: () => Promise<void>;
    publishProgress: (tabId: number, payload: LocalAiProgressPayload) => void;
}

export interface LocalAiCacheLookupParams {
    repo: string;
    videoID: string;
    cid: string;
    sensitivity: LocalAiSensitivity;
    windowOverlap: LocalAiWindowOverlap;
    preferredVariant: ModelVariant | "auto";
}

export function quickSubtitleFingerprint(cues: readonly SubtitleCue[]): string {
    let hash = 2166136261;
    for (let i = 0; i < cues.length; i++) {
        const line = `${cues[i].from}:${cues[i].to}:${cues[i].text}`;
        for (let j = 0; j < line.length; j++) {
            hash ^= line.charCodeAt(j);
            hash = Math.imul(hash, 16777619);
        }
    }
    return `${cues.length}_${(hash >>> 0).toString(16)}`;
}

export function buildLocalAiDetectCacheKey(
    params: LocalAiCacheLookupParams & { cues: readonly SubtitleCue[] }
): string {
    // Exclude `devicePreference` from the cache key because WebGPU vs WASM produce equivalent
    // detections for the same weights, while keeping `preferredVariant` and `windowOverlap` since
    // quantization levels and window overlap directly alter boundary probabilities.
    return [
        LOCAL_AI_MODEL_VERSION,
        params.repo,
        params.videoID,
        params.cid,
        params.sensitivity,
        `ov${params.windowOverlap}`,
        params.preferredVariant,
        quickSubtitleFingerprint(params.cues),
    ].join("|");
}

/**
 * Coordinates background local-AI detection requests via `KeyedRunCoordinator`.
 */
export class LocalAiDetectCoordinator {
    private readonly runs = new KeyedRunCoordinator<LocalAiDetectResult>();

    constructor(private readonly deps: LocalAiDetectCoordinatorDeps) {}

    /**
     * Exact cache lookup keyed by the full detection key (including cue fingerprint).
     */
    async lookupCachedByCues(
        params: LocalAiCacheLookupParams & { cues: readonly SubtitleCue[] }
    ): Promise<LocalAiDetectSuccess | undefined> {
        if (!params.cues.length) return undefined;
        const cacheKey = buildLocalAiDetectCacheKey(params);
        const cached = await this.deps.resultCache.get(cacheKey, true);
        return cached ? { ...cached, cached: true } : undefined;
    }

    async detect(params: LocalAiDetectRequestParams): Promise<LocalAiDetectResult> {
        if (!params.cues.length) {
            return { ok: false, code: "invalid-input", message: "No subtitle cues provided." };
        }

        const cacheKey = buildLocalAiDetectCacheKey(params);

        return this.runs.execute({
            key: cacheKey,
            groupKey: params.videoID,
            ignoreCache: params.ignoreCache,
            tabId: params.tabId,
            run: async (ctx) => {
                if (!params.ignoreCache) {
                    const cached = await this.deps.resultCache.get(cacheKey, true);
                    if (cached && ctx.isGenerationCurrent() && ctx.isCacheEpochCurrent()) {
                        return { ...cached, cached: true };
                    }
                }

                if (ctx.isCancelled()) {
                    return { ok: false, code: "cancelled", message: "Local AI detection invalidated." };
                }

                const result = await this.deps.runDetect({
                    cues: params.cues,
                    sensitivity: params.sensitivity,
                    windowOverlap: params.windowOverlap,
                    devicePreference: params.devicePreference,
                    preferredVariant: params.preferredVariant,
                    repo: params.repo,
                    cacheKey,
                    resetJob: params.ignoreCache && !params.isAutoResume,
                    onProgress: ({ done, total }) => {
                        ctx.emitProgress((tabId) => {
                            this.deps.publishProgress(tabId, {
                                videoID: params.videoID,
                                cid: params.cid,
                                done,
                                total,
                            });
                        });
                    },
                });

                if (result.ok && ctx.isGenerationCurrent() && ctx.isCacheEpochCurrent()) {
                    await this.deps.resultCache.set(cacheKey, result);
                }
                return result;
            },
        });
    }

    /**
     * Invalidate all in-flight runs, clear persisted caches/jobs, and dispose the AI host.
     */
    async invalidate(): Promise<void> {
        this.runs.invalidateAll();
        await Promise.all([
            this.deps.resultCache.clear(),
            this.deps.clearJobs(),
            this.deps.disposeEngine(),
        ]);
    }

    /**
     * Advance cache coherence epoch when external cache clearing runs (e.g. `clearAllCache`)
     * so pre-clear in-flight runs do not write stale entries back or keep serving stale hits,
     * and clear persisted local-AI result/job storage without disposing the engine.
     */
    async onCacheCleared(): Promise<void> {
        this.runs.advanceCacheEpoch();
        await Promise.all([
            this.deps.resultCache.clear(),
            this.deps.clearJobs(),
        ]);
    }
}
