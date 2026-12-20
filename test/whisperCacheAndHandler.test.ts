import type { ModelCacheLike, ModelCacheStorageLike } from "../src/ai/modelStore";
import type { SubtitleCue } from "../src/ai/types";
import {
    buildWhisperCacheKey,
    WhisperCacheBackingStore,
    WhisperCacheEntry,
    WhisperResultCache,
} from "../src/ai/whisper/cache";
import { WhisperTranscribeCoordinator } from "../src/ai/whisper/handler";
import {
    clearCachedWhisperModel,
    downloadWhisperModelToCache,
    inspectCachedWhisperModel,
} from "../src/ai/whisper/modelStore";
import type { WhisperTranscribeResult } from "../src/ai/whisper/types";

function createMemoryBackingStore(): WhisperCacheBackingStore & { map: Map<string, WhisperCacheEntry> } {
    const map = new Map<string, WhisperCacheEntry>();
    return {
        map,
        async get(key) {
            return map.get(key);
        },
        async set(key, value) {
            map.set(key, value);
        },
        async delete(key) {
            map.delete(key);
        },
        async clear() {
            map.clear();
        },
    };
}

function createMemoryCacheStorage(): ModelCacheStorageLike & { entries: Map<string, Response> } {
    const entries = new Map<string, Response>();
    const cache: ModelCacheLike = {
        async match(key) {
            return entries.get(key)?.clone();
        },
        async put(key, response) {
            const buf = await response.arrayBuffer();
            const headers = new Headers(response.headers);
            if (!headers.has("content-length")) {
                headers.set("content-length", String(buf.byteLength));
            }
            entries.set(key, new Response(buf, { status: 200, headers }));
        },
        async delete(key) {
            return entries.delete(key);
        },
        async keys() {
            return [...entries.keys()];
        },
    };
    return {
        entries,
        async open() {
            return cache;
        },
    };
}

describe("Whisper cache & coordinator", () => {
    const sampleCues: SubtitleCue[] = [
        { from: 0, to: 4, text: "欢迎回到本期视频" },
        { from: 4, to: 9, text: "感谢本期赞助商" },
    ];

    test("buildWhisperCacheKey uniquely identifies model, videoId, cid, language", () => {
        const k1 = buildWhisperCacheKey({
            modelId: "onnx-community/whisper-base",
            videoId: "BV1q3keBwESG",
            cid: "12345",
            language: "zh",
        });
        const k2 = buildWhisperCacheKey({
            modelId: "onnx-community/whisper-small",
            videoId: "BV1q3keBwESG",
            cid: "12345",
            language: "zh",
        });
        const k3 = buildWhisperCacheKey({
            modelId: "onnx-community/whisper-base",
            videoId: "BV1q3keBwESG",
            cid: "67890",
            language: "zh",
        });
        const k4 = buildWhisperCacheKey({
            modelId: "onnx-community/whisper-base",
            videoId: "BV1q3keBwESG",
            cid: "12345",
            language: "en",
        });
        expect(new Set([k1, k2, k3, k4]).size).toBe(4);
    });

    test("WhisperResultCache enforces dynamic TTL and 0=never expire", async () => {
        const store = createMemoryBackingStore();
        let now = 1_000_000;
        let ttlHours = 24;
        const cache = new WhisperResultCache(store, () => ttlHours, () => now);
        const keyParams = {
            modelId: "onnx-community/whisper-base" as const,
            videoId: "BV1test",
            cid: "100",
            language: "zh",
        };

        await cache.set(keyParams, sampleCues, 90);
        expect((await cache.get(keyParams))?.cues).toEqual(sampleCues);

        // Advance 25 hours -> expired under 24h TTL
        now += 25 * 3600 * 1000;
        expect(await cache.get(keyParams)).toBeUndefined();

        // Re-save and set ttlHours=0 (never expire)
        await cache.set(keyParams, sampleCues, 90);
        ttlHours = 0;
        now += 365 * 24 * 3600 * 1000;
        expect((await cache.get(keyParams))?.cues).toEqual(sampleCues);
    });

    test("WhisperTranscribeCoordinator deduplicates in-flight runs and serves cache hits", async () => {
        const store = createMemoryBackingStore();
        const cache = new WhisperResultCache(store, () => 168);
        let calls = 0;
        let resolveRun!: (v: WhisperTranscribeResult) => void;

        const coordinator = new WhisperTranscribeCoordinator({
            resultCache: cache,
            disposeEngine: async () => undefined,
            runTranscribe: () => {
                calls += 1;
                return new Promise<WhisperTranscribeResult>((resolve) => {
                    resolveRun = resolve;
                });
            },
        });

        const req = {
            videoId: "BV1dedup",
            cid: "555",
            audioUrls: ["https://cdn.example/audio.m4s"],
            modelId: "onnx-community/whisper-base" as const,
            devicePreference: "auto" as const,
            language: "zh",
        };

        const p1 = coordinator.transcribe(req);
        const p2 = coordinator.transcribe(req);
        // Yield so async cache miss check reaches runTranscribe
        await new Promise((r) => setTimeout(r, 0));
        expect(calls).toBe(1);

        resolveRun({
            ok: true,
            cues: sampleCues,
            modelId: "onnx-community/whisper-base",
            device: "webgpu",
            loadMs: 500,
            inferMs: 2000,
            audioSec: 89,
            rtf: 0.022,
        });

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.ok).toBe(true);
        expect(r2.ok).toBe(true);

        // Third call hits persistent cache without calling runTranscribe again
        const r3 = await coordinator.transcribe(req);
        expect(calls).toBe(1);
        expect(r3.ok && r3.cached).toBe(true);
        if (r3.ok) expect(r3.cues).toEqual(sampleCues);
    });

    test("cancelVideo drops in-flight run and does not write cancelled result to cache", async () => {
        const store = createMemoryBackingStore();
        const cache = new WhisperResultCache(store, () => 168);
        let resolveRun!: (v: WhisperTranscribeResult) => void;

        const coordinator = new WhisperTranscribeCoordinator({
            resultCache: cache,
            disposeEngine: async () => undefined,
            runTranscribe: () =>
                new Promise<WhisperTranscribeResult>((resolve) => {
                    resolveRun = resolve;
                }),
        });

        const p = coordinator.transcribe({
            videoId: "7719803219974638867",
            cid: "7719803219974638867",
            audioUrls: ["https://www.douyin.com/aweme/v1/play/?id=1"],
            modelId: "onnx-community/whisper-base",
            devicePreference: "auto",
            language: "zh",
        });
        await new Promise((r) => setTimeout(r, 0));

        coordinator.cancelVideo("7719803219974638867");
        resolveRun({
            ok: true,
            cues: sampleCues,
            modelId: "onnx-community/whisper-base",
            device: "wasm",
            loadMs: 100,
            inferMs: 500,
            audioSec: 30,
            rtf: 0.017,
        });

        const res = await p;
        expect(res.ok).toBe(false);
        if (res.ok === false) expect(res.code).toBe("cancelled");
        expect(store.map.size).toBe(0);
    });
});

describe("Whisper modelStore", () => {
    test("downloads, inspects, and clears Whisper model weights cleanly", async () => {
        const storage = createMemoryCacheStorage();
        const fetchMock = jest.fn(async (url: string) => {
            if (url.endsWith("tokenizer_config.json")) {
                return new Response(JSON.stringify({ local_files_only: true, model_max_length: 448 }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }
            const payload = url.endsWith(".onnx") ? new Uint8Array(64) : JSON.stringify({ ok: true });
            return new Response(payload, {
                status: 200,
                headers: { "content-type": url.endsWith(".onnx") ? "application/octet-stream" : "application/json" },
            });
        });

        const before = await inspectCachedWhisperModel(storage, "onnx-community/whisper-base");
        expect(before.ready).toBe(false);

        const dl = await downloadWhisperModelToCache({
            modelId: "onnx-community/whisper-base",
            device: "wasm",
            host: "huggingface",
            cacheStorage: storage,
            fetchImpl: fetchMock,
        });
        expect(dl.downloadedFiles).toContain("onnx/encoder_model_quantized.onnx");
        expect(dl.downloadedFiles).toContain("onnx/decoder_model_merged_quantized.onnx");

        const after = await inspectCachedWhisperModel(storage, "onnx-community/whisper-base");
        expect(after.ready).toBe(true);
        expect(after.installedDevices).toEqual(["wasm"]);
        expect(after.missingShared).toEqual([]);

        const removed = await clearCachedWhisperModel({
            modelId: "onnx-community/whisper-base",
            cacheStorage: storage,
        });
        expect(removed).toBeGreaterThan(0);

        const cleared = await inspectCachedWhisperModel(storage, "onnx-community/whisper-base");
        expect(cleared.ready).toBe(false);
    });

    test("rolls back half-written encoder/decoder pair on download failure", async () => {
        const storage = createMemoryCacheStorage();
        const fetchMock = jest.fn(async (url: string) => {
            if (url.includes("decoder_model_merged_quantized.onnx")) {
                return new Response("Not Found", { status: 404 });
            }
            return new Response(new Uint8Array(16), {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
            });
        });

        await expect(
            downloadWhisperModelToCache({
                modelId: "onnx-community/whisper-tiny",
                device: "wasm",
                host: "huggingface",
                cacheStorage: storage,
                fetchImpl: fetchMock,
            })
        ).rejects.toThrow(/HTTP 404/);

        const status = await inspectCachedWhisperModel(storage, "onnx-community/whisper-tiny");
        expect(status.ready).toBe(false);
        expect(status.installedDevices).toEqual([]);
        expect([...storage.entries.keys()].some((k) => k.includes("encoder_model_quantized.onnx"))).toBe(false);
    });
});
