import type { LocalAiDevice, SubtitleCue } from "../types";
import { DEFAULT_WHISPER_LANGUAGE, WhisperModelId } from "./types";

export const WHISPER_CACHE_HOUR_MS = 60 * 60 * 1000;
export const WHISPER_CACHE_MAX_STORAGE_TTL_MS = 365 * 24 * WHISPER_CACHE_HOUR_MS;
export const WHISPER_CACHE_STORAGE_KEY = "whisper_transcripts";
export const WHISPER_CACHE_DEFAULT_MAX_ENTRIES = 50;
export const WHISPER_CACHE_DEFAULT_MAX_SIZE_BYTES = 512 * 1024;

export interface WhisperCacheEntry {
    readonly cues: SubtitleCue[];
    readonly cachedAt: number;
    readonly audioSec?: number;
    readonly device?: LocalAiDevice;
}

export interface WhisperCacheKeyParams {
    readonly modelId: WhisperModelId;
    readonly videoId: string;
    readonly cid: string;
    readonly language: string;
}

export interface WhisperCacheBackingStore {
    get(key: string, countAsHit?: boolean): Promise<WhisperCacheEntry | undefined>;
    set(key: string, value: WhisperCacheEntry): Promise<void>;
    delete?(key: string): Promise<void>;
    clear(): Promise<void>;
}

/**
 * Build canonical cache key for Whisper transcriptions.
 * Excludes execution device (`wasm` vs `webgpu`) since both yield equivalent transcripts.
 */
export function buildWhisperCacheKey(params: WhisperCacheKeyParams): string {
    const lang = (params.language || DEFAULT_WHISPER_LANGUAGE).trim().toLowerCase() || DEFAULT_WHISPER_LANGUAGE;
    return ["whisper", params.modelId, params.videoId, params.cid || params.videoId, lang].join("|");
}

export class WhisperResultCache {
    constructor(
        private readonly store: WhisperCacheBackingStore,
        private readonly getTtlHours: () => number = () => 168,
        private readonly now: () => number = () => Date.now()
    ) {}

    async get(params: WhisperCacheKeyParams): Promise<WhisperCacheEntry | undefined> {
        const key = buildWhisperCacheKey(params);
        const entry = await this.store.get(key, true);
        if (!entry || !Array.isArray(entry.cues)) return undefined;

        const ttlHours = this.getTtlHours();
        if (ttlHours > 0) {
            const ageMs = this.now() - (entry.cachedAt ?? 0);
            if (ageMs > ttlHours * WHISPER_CACHE_HOUR_MS) {
                await this.store.delete?.(key).catch(() => undefined);
                return undefined;
            }
        }
        return entry;
    }

    async set(
        params: WhisperCacheKeyParams,
        cues: SubtitleCue[],
        audioSec?: number,
        device?: LocalAiDevice
    ): Promise<void> {
        const key = buildWhisperCacheKey(params);
        await this.store.set(key, {
            cues,
            cachedAt: this.now(),
            audioSec,
            device,
        });
    }

    async clear(): Promise<void> {
        await this.store.clear();
    }
}
