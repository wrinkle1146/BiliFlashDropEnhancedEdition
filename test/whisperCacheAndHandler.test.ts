import type { ModelCacheLike, ModelCacheStorageLike } from "../src/ai/modelStore";
import type { SubtitleCue } from "../src/ai/types";
import {
    buildWhisperCacheKey,
    WhisperCacheBackingStore,
    WhisperCacheEntry,
    WhisperResultCache,
} from "../src/ai/whisper/cache";
import { computeWhisperChunkOffsets } from "../src/ai/whisper/engine";
import { WhisperTranscribeCoordinator } from "../src/ai/whisper/handler";
import {
    clearCachedWhisperModel,
    downloadWhisperModelToCache,
    importLocalWhisperFilesToCache,
    inspectCachedWhisperModel,
    matchLocalWhisperFileToRepoPath,
} from "../src/ai/whisper/modelStore";
import {
    normalizeWhisperModelHost,
    resolveFetchCandidates,
    resolveModelScopeRepo,
    resolveWhisperHostChain,
} from "../src/ai/urls";
import { canonicalModelUrl } from "../src/ai/urls";
import type { LocalFileLike } from "../src/ai/cacheStore";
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

        // Third call hits persistent cache without calling runTranscribe again and preserves device
        const r3 = await coordinator.transcribe(req);
        expect(calls).toBe(1);
        expect(r3.ok && r3.cached).toBe(true);
        if (r3.ok) {
            expect(r3.cues).toEqual(sampleCues);
            expect(r3.device).toBe("webgpu");
        }

        // lookupCached returns the cached transcript directly without invoking runTranscribe
        const lookupHit = await coordinator.lookupCached({
            videoId: req.videoId,
            cid: req.cid,
            modelId: req.modelId,
            language: req.language,
        });
        expect(lookupHit?.cues).toEqual(sampleCues);
        expect(lookupHit?.modelId).toBe(req.modelId);
        expect(
            await coordinator.lookupCached({
                videoId: "non-existent",
                cid: "0",
                modelId: req.modelId,
                language: req.language,
            })
        ).toBeUndefined();
        expect(calls).toBe(1);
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

    test("computeWhisperChunkOffsets matches transformers.js stride windowing", () => {
        // 89s audio @ 16kHz = 1,424,000 samples; window=30s (480k), stride=5s (80k), jump=20s (320k)
        const offsets = computeWhisperChunkOffsets(89 * 16_000, 16_000, 30, 5);
        expect(offsets).toHaveLength(4);
        expect(offsets[0]).toMatchObject({ offset: 0, offsetEnd: 480_000, isFirst: true, isLast: false });
        expect(offsets[1]).toMatchObject({ offset: 320_000, offsetEnd: 800_000, isFirst: false, isLast: false });
        expect(offsets[2]).toMatchObject({ offset: 640_000, offsetEnd: 1_120_000, isFirst: false, isLast: false });
        expect(offsets[3]).toMatchObject({ offset: 960_000, offsetEnd: 1_440_000, isFirst: false, isLast: true });

        // Short audio fits in one chunk
        const single = computeWhisperChunkOffsets(12 * 16_000, 16_000, 30, 5);
        expect(single).toHaveLength(1);
        expect(single[0]).toMatchObject({ isFirst: true, isLast: true });
    });

    test("WhisperTranscribeCoordinator fans out progress to all subscribed tabs", async () => {
        const store = createMemoryBackingStore();
        const cache = new WhisperResultCache(store, () => 168);
        const events: Array<{ tabId: number; done: number; total: number }> = [];
        let emitProgress!: (p: { done: number; total: number }) => void;
        let finish!: (v: WhisperTranscribeResult) => void;

        const coordinator = new WhisperTranscribeCoordinator({
            resultCache: cache,
            disposeEngine: async () => undefined,
            publishProgress: (tabId, payload) => {
                events.push({ tabId, done: payload.done, total: payload.total });
            },
            runTranscribe: (params) => {
                emitProgress = params.onProgress!;
                return new Promise<WhisperTranscribeResult>((resolve) => {
                    finish = resolve;
                });
            },
        });

        const baseReq = {
            videoId: "BV1prog",
            cid: "99",
            audioUrls: ["https://cdn.example/audio.m4s"],
            modelId: "onnx-community/whisper-base" as const,
            devicePreference: "auto" as const,
            language: "zh",
        };

        const p1 = coordinator.transcribe({ ...baseReq, tabId: 101 });
        const p2 = coordinator.transcribe({ ...baseReq, tabId: 202 });
        await new Promise((r) => setTimeout(r, 0));

        emitProgress({ done: 0, total: 3 });
        emitProgress({ done: 2, total: 3 });
        expect(events).toEqual([
            { tabId: 101, done: 0, total: 3 },
            { tabId: 202, done: 0, total: 3 },
            { tabId: 101, done: 2, total: 3 },
            { tabId: 202, done: 2, total: 3 },
        ]);

        finish({
            ok: true,
            cues: sampleCues,
            modelId: "onnx-community/whisper-base",
            device: "webgpu",
            loadMs: 100,
            inferMs: 500,
            audioSec: 60,
            rtf: 0.008,
        });
        await Promise.all([p1, p2]);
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

    test("resolves ModelScope mirror URLs and downloads Whisper weights via self-uploaded namespace", async () => {
        expect(normalizeWhisperModelHost("modelscope")).toBe("modelscope");
        expect(normalizeWhisperModelHost("invalid")).toBe("auto");
        expect(resolveModelScopeRepo("onnx-community/whisper-base", "")).toBe("onnx-community/whisper-base");
        expect(resolveModelScopeRepo("onnx-community/whisper-base", "wrinkle1146")).toBe("wrinkle1146/whisper-base");
        expect(resolveModelScopeRepo("onnx-community/whisper-base", " /myorg/custom-whisper/ ")).toBe("myorg/custom-whisper");

        const key = canonicalModelUrl("onnx-community/whisper-base", "onnx/encoder_model_fp16.onnx");
        expect(
            resolveFetchCandidates(key, { host: "modelscope", repoOverride: "wrinkle1146/whisper-base" })
        ).toEqual([
            "https://modelscope.cn/models/wrinkle1146/whisper-base/resolve/master/onnx/encoder_model_fp16.onnx",
        ]);

        expect(
            resolveWhisperHostChain({
                host: "auto",
                canonicalRepo: "onnx-community/whisper-base",
            })
        ).toEqual([{ host: "hf-mirror" }, { host: "huggingface" }]);

        expect(
            resolveWhisperHostChain({
                host: "auto",
                canonicalRepo: "onnx-community/whisper-base",
                modelScopeRepo: "wrinkle1146",
            })
        ).toEqual([
            { host: "modelscope", repoOverride: "wrinkle1146/whisper-base" },
            { host: "hf-mirror" },
            { host: "huggingface" },
        ]);

        const storage = createMemoryCacheStorage();
        const requestedUrls: string[] = [];
        await downloadWhisperModelToCache({
            modelId: "onnx-community/whisper-base",
            device: "webgpu",
            host: "modelscope",
            modelScopeRepo: "wrinkle1146",
            cacheStorage: storage,
            fetchImpl: async (url) => {
                requestedUrls.push(url);
                return new Response(new Uint8Array(32), {
                    status: 200,
                    headers: { "content-type": "application/octet-stream" },
                });
            },
        });
        expect(requestedUrls.length).toBeGreaterThan(0);
        expect(
            requestedUrls.every((u) =>
                u.startsWith("https://modelscope.cn/models/wrinkle1146/whisper-base/resolve/master/")
            )
        ).toBe(true);
        const status = await inspectCachedWhisperModel(storage, "onnx-community/whisper-base");
        expect(status.ready).toBe(true);
        expect(status.installedDevices).toEqual(["webgpu"]);
    });

    test("importLocalWhisperFilesToCache validates, sanitizes, imports, and rejects invalid/incomplete sets", async () => {
        const makeLocalFile = (name: string, content: string, relPath?: string): LocalFileLike => {
            const bytes = new TextEncoder().encode(content);
            return {
                name,
                size: bytes.byteLength,
                webkitRelativePath: relPath,
                text: async () => content,
                arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            };
        };

        expect(
            matchLocalWhisperFileToRepoPath(
                { name: "encoder_model_quantized.onnx", webkitRelativePath: "whisper-base/onnx/encoder_model_quantized.onnx" },
                "onnx-community/whisper-base"
            )
        ).toBe("onnx/encoder_model_quantized.onnx");
        expect(
            matchLocalWhisperFileToRepoPath({ name: "README.md" }, "onnx-community/whisper-base")
        ).toBeNull();

        const storage = createMemoryCacheStorage();
        const shared = [
            makeLocalFile("config.json", JSON.stringify({ model_type: "whisper" }), "whisper-base/config.json"),
            makeLocalFile("generation_config.json", "{}", "whisper-base/generation_config.json"),
            makeLocalFile("preprocessor_config.json", "{}", "whisper-base/preprocessor_config.json"),
            makeLocalFile("tokenizer.json", "{}", "whisper-base/tokenizer.json"),
            makeLocalFile(
                "tokenizer_config.json",
                JSON.stringify({ local_files_only: true }),
                "whisper-base/tokenizer_config.json"
            ),
            makeLocalFile("README.md", "# ignore me", "whisper-base/README.md"),
        ];

        // Reject incomplete pair
        await expect(
            importLocalWhisperFilesToCache({
                modelId: "onnx-community/whisper-base",
                files: [...shared, makeLocalFile("encoder_model_quantized.onnx", "enc")],
                cacheStorage: storage,
            })
        ).rejects.toThrow(/missing paired/i);

        // Reject non-whisper config
        await expect(
            importLocalWhisperFilesToCache({
                modelId: "onnx-community/whisper-base",
                files: [
                    makeLocalFile("config.json", JSON.stringify({ model_type: "modernbert" })),
                    ...shared.slice(1),
                    makeLocalFile("encoder_model_quantized.onnx", "enc"),
                    makeLocalFile("decoder_model_merged_quantized.onnx", "dec"),
                ],
                cacheStorage: storage,
            })
        ).rejects.toThrow(/expected "whisper"/i);

        // Complete import succeeds and sanitizes tokenizer_config.json
        const res = await importLocalWhisperFilesToCache({
            modelId: "onnx-community/whisper-base",
            files: [
                ...shared,
                makeLocalFile("encoder_model_quantized.onnx", "enc-data", "whisper-base/onnx/encoder_model_quantized.onnx"),
                makeLocalFile("decoder_model_merged_quantized.onnx", "dec-data", "whisper-base/onnx/decoder_model_merged_quantized.onnx"),
            ],
            cacheStorage: storage,
        });
        expect(res.installedDevices).toEqual(["wasm"]);
        expect(res.importedFiles).toContain("onnx/encoder_model_quantized.onnx");
        expect(res.importedFiles).toContain("onnx/decoder_model_merged_quantized.onnx");

        const cache = await storage.open("transformers-cache");
        const tokCfg = await cache.match(canonicalModelUrl("onnx-community/whisper-base", "tokenizer_config.json"));
        expect(JSON.parse(await tokCfg!.text())).not.toHaveProperty("local_files_only");

        const inspected = await inspectCachedWhisperModel(storage, "onnx-community/whisper-base");
        expect(inspected.ready).toBe(true);
        expect(inspected.installedDevices).toEqual(["wasm"]);
    });
});
