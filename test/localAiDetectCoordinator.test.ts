import {
    buildLocalAiDetectCacheKey,
    LocalAiDetectCoordinator,
    LocalAiDetectRequestParams,
    LocalAiEngineDetectParams,
    LocalAiProgressPayload,
    LocalAiResultCacheStore,
} from "../src/ai/detectCoordinator";
import { LocalAiDetectResult, LocalAiDetectSuccess, SubtitleCue } from "../src/ai/types";

function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
} {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const SAMPLE_CUES: SubtitleCue[] = [
    { from: 10, to: 20, text: "本期视频由赞助商提供" },
    { from: 20, to: 30, text: "感谢支持" },
];

function makeSuccess(overrides?: Partial<LocalAiDetectSuccess>): LocalAiDetectSuccess {
    return {
        ok: true,
        spans: [{ start: 10, end: 30, confidence: 0.95, cueCount: 2 }],
        device: "webgpu",
        actualDevice: "webgpu",
        variant: "fp16",
        threads: 1,
        latencyMs: 42,
        loadMs: 12,
        windowCount: 1,
        ...overrides,
    };
}

function makeRequest(overrides?: Partial<LocalAiDetectRequestParams>): LocalAiDetectRequestParams {
    return {
        videoID: "BV1test+100",
        cid: "100",
        cues: SAMPLE_CUES,
        sensitivity: "balanced",
        windowOverlap: 128,
        devicePreference: "auto",
        preferredVariant: "fp16",
        repo: "wrinkle1146/BSB-Subtitle-Sponsor-Detector",
        ignoreCache: false,
        tabId: 1,
        ...overrides,
    };
}

function makeHarness(opts?: {
    runDetect?: (params: LocalAiEngineDetectParams) => Promise<LocalAiDetectResult>;
    initialCache?: Record<string, LocalAiDetectSuccess>;
}) {
    const store = new Map<string, LocalAiDetectSuccess>(Object.entries(opts?.initialCache ?? {}));
    const progressLog: Array<{ tabId: number; payload: LocalAiProgressPayload }> = [];

    const resultCache: jest.Mocked<LocalAiResultCacheStore> = {
        get: jest.fn(async (key: string) => store.get(key)),
        set: jest.fn(async (key: string, value: LocalAiDetectSuccess) => {
            store.set(key, value);
        }),
        clear: jest.fn(async () => {
            store.clear();
        }),
    };

    const runDetect = jest.fn(
        opts?.runDetect ?? (async () => makeSuccess())
    );
    const clearJobs = jest.fn(async () => undefined);
    const disposeEngine = jest.fn(async () => undefined);
    const publishProgress = jest.fn((tabId: number, payload: LocalAiProgressPayload) => {
        progressLog.push({ tabId, payload });
    });

    const coordinator = new LocalAiDetectCoordinator({
        runDetect,
        resultCache,
        clearJobs,
        disposeEngine,
        publishProgress,
    });

    return {
        coordinator,
        store,
        resultCache,
        runDetect,
        clearJobs,
        disposeEngine,
        publishProgress,
        progressLog,
    };
}

describe("LocalAiDetectCoordinator", () => {
    test("returns invalid-input immediately when cues are empty", async () => {
        const h = makeHarness();
        const res = await h.coordinator.detect(makeRequest({ cues: [] }));
        expect(res).toEqual({
            ok: false,
            code: "invalid-input",
            message: "No subtitle cues provided.",
        });
        expect(h.resultCache.get).not.toHaveBeenCalled();
        expect(h.runDetect).not.toHaveBeenCalled();
    });

    test("buildLocalAiDetectCacheKey excludes devicePreference but distinguishes overlap and variant", () => {
        const base = makeRequest();
        const keyAuto = buildLocalAiDetectCacheKey(base);
        const keyFp16Overlap = buildLocalAiDetectCacheKey(makeRequest({ windowOverlap: 256 }));
        const keyInt8 = buildLocalAiDetectCacheKey(makeRequest({ preferredVariant: "int8" }));
        const keyOtherCue = buildLocalAiDetectCacheKey(
            makeRequest({ cues: [{ from: 10, to: 20, text: "different" }] })
        );

        expect(keyAuto).toBe(buildLocalAiDetectCacheKey(makeRequest({ devicePreference: "wasm" })));
        expect(keyFp16Overlap).not.toBe(keyAuto);
        expect(keyInt8).not.toBe(keyAuto);
        expect(keyOtherCue).not.toBe(keyAuto);
    });

    test("returns cached result with cached=true and avoids caching failed runs", async () => {
        const req = makeRequest();
        const cacheKey = buildLocalAiDetectCacheKey(req);
        const h1 = makeHarness({
            initialCache: { [cacheKey]: makeSuccess({ latencyMs: 77 }) },
        });
        const cachedRes = await h1.coordinator.detect(req);
        expect(cachedRes).toMatchObject({ ok: true, latencyMs: 77, cached: true });
        expect(h1.runDetect).not.toHaveBeenCalled();

        const h2 = makeHarness({
            runDetect: async () => ({ ok: false, code: "worker-error", message: "boom" }),
        });
        const errRes = await h2.coordinator.detect(req);
        expect(errRes).toEqual({ ok: false, code: "worker-error", message: "boom" });
        expect(h2.resultCache.set).not.toHaveBeenCalled();
    });

    test("coalesces concurrent cold-cache requests across async cache.get and fans out progress", async () => {
        const cacheGetGate = deferred<LocalAiDetectSuccess | undefined>();
        const detectGate = deferred<LocalAiDetectResult>();
        let capturedOnProgress: LocalAiEngineDetectParams["onProgress"] | undefined;

        const h = makeHarness({
            runDetect: async (params) => {
                capturedOnProgress = params.onProgress;
                return detectGate.promise;
            },
        });
        h.resultCache.get.mockImplementationOnce(() => cacheGetGate.promise);

        const p1 = h.coordinator.detect(makeRequest({ tabId: 10 }));
        const p2 = h.coordinator.detect(makeRequest({ tabId: 20 }));

        // Both callers share the pending cache lookup before detect even starts.
        expect(h.resultCache.get).toHaveBeenCalledTimes(1);

        cacheGetGate.resolve(undefined);
        await new Promise((r) => setTimeout(r, 0));

        expect(h.runDetect).toHaveBeenCalledTimes(1);
        capturedOnProgress?.({ done: 1, total: 3 });

        expect(h.progressLog).toEqual([
            { tabId: 10, payload: { videoID: "BV1test+100", cid: "100", done: 1, total: 3 } },
            { tabId: 20, payload: { videoID: "BV1test+100", cid: "100", done: 1, total: 3 } },
        ]);

        const expected = makeSuccess();
        detectGate.resolve(expected);

        await expect(p1).resolves.toEqual(expected);
        await expect(p2).resolves.toEqual(expected);
        expect(h.resultCache.set).toHaveBeenCalledTimes(1);
    });

    test("isolates ignoreCache runs and preserves tab subscription until last waiter settles", async () => {
        const sharedGate = deferred<LocalAiDetectResult>();
        const forcedGate = deferred<LocalAiDetectResult>();
        let sharedOnProgress: LocalAiEngineDetectParams["onProgress"] | undefined;
        let forcedOnProgress: LocalAiEngineDetectParams["onProgress"] | undefined;

        const h = makeHarness({
            runDetect: async (params) => {
                if (params.resetJob) {
                    forcedOnProgress = params.onProgress;
                    return forcedGate.promise;
                }
                sharedOnProgress = params.onProgress;
                return sharedGate.promise;
            },
        });

        const pShared = h.coordinator.detect(makeRequest({ tabId: 7, ignoreCache: false }));
        const pForced = h.coordinator.detect(makeRequest({ tabId: 7, ignoreCache: true }));
        const pSharedTab8 = h.coordinator.detect(makeRequest({ tabId: 8, ignoreCache: false }));
        await new Promise((r) => setTimeout(r, 0));

        expect(h.runDetect).toHaveBeenCalledTimes(2);

        // Forced run finishes first; shared run must still deliver progress to tab 7 and tab 8.
        forcedGate.resolve(makeSuccess({ latencyMs: 11 }));
        await expect(pForced).resolves.toMatchObject({ ok: true, latencyMs: 11 });

        sharedOnProgress?.({ done: 2, total: 4 });
        expect(h.progressLog).toEqual([
            { tabId: 7, payload: { videoID: "BV1test+100", cid: "100", done: 2, total: 4 } },
            { tabId: 8, payload: { videoID: "BV1test+100", cid: "100", done: 2, total: 4 } },
        ]);

        // Forced run's progress handler does not notify shared-only tab 8.
        forcedOnProgress?.({ done: 1, total: 1 });
        expect(h.progressLog).toHaveLength(2);

        sharedGate.resolve(makeSuccess({ latencyMs: 22 }));
        await expect(pShared).resolves.toMatchObject({ ok: true, latencyMs: 22 });
        await expect(pSharedTab8).resolves.toMatchObject({ ok: true, latencyMs: 22 });
    });

    test("passes resetJob=false on isAutoResume even when ignoreCache=true", async () => {
        const h = makeHarness();
        await h.coordinator.detect(makeRequest({ ignoreCache: true, isAutoResume: false }));
        await h.coordinator.detect(makeRequest({ ignoreCache: true, isAutoResume: true }));

        expect(h.runDetect).toHaveBeenNthCalledWith(1, expect.objectContaining({ resetJob: true }));
        expect(h.runDetect).toHaveBeenNthCalledWith(2, expect.objectContaining({ resetJob: false }));
    });

    test("continues publishing progress to healthy tabs when one tab throws", async () => {
        const detectGate = deferred<LocalAiDetectResult>();
        let capturedOnProgress: LocalAiEngineDetectParams["onProgress"] | undefined;

        const h = makeHarness({
            runDetect: async (params) => {
                capturedOnProgress = params.onProgress;
                return detectGate.promise;
            },
        });
        h.publishProgress.mockImplementation((tabId, payload) => {
            if (tabId === 1) throw new Error("tab closed");
            h.progressLog.push({ tabId, payload });
        });

        const p1 = h.coordinator.detect(makeRequest({ tabId: 1 }));
        const p2 = h.coordinator.detect(makeRequest({ tabId: 2 }));
        await new Promise((r) => setTimeout(r, 0));

        capturedOnProgress?.({ done: 1, total: 2 });
        expect(h.progressLog).toEqual([
            { tabId: 2, payload: { videoID: "BV1test+100", cid: "100", done: 1, total: 2 } },
        ]);

        detectGate.resolve(makeSuccess());
        await Promise.all([p1, p2]);
    });

    test("invalidate() stops stale progress, prevents stale cache writeback, and preserves newer runs", async () => {
        const firstGate = deferred<LocalAiDetectResult>();
        const secondGate = deferred<LocalAiDetectResult>();
        let callIdx = 0;
        const progressHandlers: Array<LocalAiEngineDetectParams["onProgress"]> = [];

        const h = makeHarness({
            runDetect: async (params) => {
                callIdx += 1;
                progressHandlers.push(params.onProgress);
                return callIdx === 1 ? firstGate.promise : secondGate.promise;
            },
        });

        const p1 = h.coordinator.detect(makeRequest({ tabId: 1 }));
        await new Promise((r) => setTimeout(r, 0));

        await h.coordinator.invalidate();
        expect(h.resultCache.clear).toHaveBeenCalledTimes(1);
        expect(h.clearJobs).toHaveBeenCalledTimes(1);
        expect(h.disposeEngine).toHaveBeenCalledTimes(1);

        // Progress emitted by stale pre-invalidation run is suppressed.
        progressHandlers[0]({ done: 1, total: 2 });
        expect(h.progressLog).toHaveLength(0);

        // Start a fresh post-invalidation run on the same cacheKey.
        const p2 = h.coordinator.detect(makeRequest({ tabId: 2 }));
        const p3 = h.coordinator.detect(makeRequest({ tabId: 3 }));
        await new Promise((r) => setTimeout(r, 0));
        expect(h.runDetect).toHaveBeenCalledTimes(2);

        // Resolving p1 later must not write stale result or delete p2's in-flight entry.
        firstGate.resolve(makeSuccess({ latencyMs: 111 }));
        await expect(p1).resolves.toMatchObject({ ok: true, latencyMs: 111 });
        expect(h.resultCache.set).not.toHaveBeenCalled();

        // A new caller on the same key must still coalesce onto p2.
        const p4 = h.coordinator.detect(makeRequest({ tabId: 4 }));
        expect(h.runDetect).toHaveBeenCalledTimes(2);

        secondGate.resolve(makeSuccess({ latencyMs: 222 }));
        await Promise.all([p2, p3, p4]);
        expect(h.resultCache.set).toHaveBeenCalledTimes(1);
        expect(h.resultCache.set).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ latencyMs: 222 }));
    });

    test("invalidate() during pending cache lookup returns cancelled without starting runDetect", async () => {
        const cacheGetGate = deferred<LocalAiDetectSuccess | undefined>();
        const h = makeHarness();
        h.resultCache.get.mockImplementationOnce(() => cacheGetGate.promise);

        const p = h.coordinator.detect(makeRequest({ tabId: 1 }));
        await h.coordinator.invalidate();

        cacheGetGate.resolve(makeSuccess());
        await expect(p).resolves.toEqual({
            ok: false,
            code: "cancelled",
            message: "Local AI detection invalidated.",
        });
        expect(h.runDetect).not.toHaveBeenCalled();
    });

    test("onCacheCleared() prevents pre-clear runs from writing back without disposing engine or blocking progress", async () => {
        const firstGate = deferred<LocalAiDetectResult>();
        const secondGate = deferred<LocalAiDetectResult>();
        let callIdx = 0;
        const progressHandlers: Array<LocalAiEngineDetectParams["onProgress"]> = [];

        const h = makeHarness({
            runDetect: async (params) => {
                callIdx += 1;
                progressHandlers.push(params.onProgress);
                return callIdx === 1 ? firstGate.promise : secondGate.promise;
            },
        });

        const p1 = h.coordinator.detect(makeRequest({ tabId: 1 }));
        await new Promise((r) => setTimeout(r, 0));

        await h.coordinator.onCacheCleared();
        expect(h.disposeEngine).not.toHaveBeenCalled();
        expect(h.resultCache.clear).toHaveBeenCalledTimes(1);
        expect(h.clearJobs).toHaveBeenCalledTimes(1);

        // Pre-clear run still reports progress to its subscriber.
        progressHandlers[0]({ done: 1, total: 2 });
        expect(h.progressLog).toEqual([
            { tabId: 1, payload: { videoID: "BV1test+100", cid: "100", done: 1, total: 2 } },
        ]);

        // Post-clear request starts a fresh run and writes to cache.
        const p2 = h.coordinator.detect(makeRequest({ tabId: 2 }));
        await new Promise((r) => setTimeout(r, 0));
        expect(h.runDetect).toHaveBeenCalledTimes(2);

        firstGate.resolve(makeSuccess({ latencyMs: 111 }));
        await expect(p1).resolves.toMatchObject({ ok: true, latencyMs: 111 });
        expect(h.resultCache.set).not.toHaveBeenCalled();

        secondGate.resolve(makeSuccess({ latencyMs: 222 }));
        await expect(p2).resolves.toMatchObject({ ok: true, latencyMs: 222 });
        expect(h.resultCache.set).toHaveBeenCalledTimes(1);
        expect(h.resultCache.set).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ latencyMs: 222 }));
    });

    test("lookupCachedByCues returns exact cue-fingerprinted cached hit and clears on invalidation", async () => {
        const stored = new Map<string, LocalAiDetectSuccess>();
        const resultCache = {
            get: jest.fn(async (key: string) => stored.get(key)),
            set: jest.fn(async (key: string, val: LocalAiDetectSuccess) => {
                stored.set(key, val);
            }),
            clear: jest.fn(async () => {
                stored.clear();
            }),
        };

        const c1 = new LocalAiDetectCoordinator({
            runDetect: async () => makeSuccess({ latencyMs: 321 }),
            resultCache,
            clearJobs: async () => undefined,
            disposeEngine: async () => undefined,
            publishProgress: () => undefined,
        });

        const lookupParams = {
            repo: "wrinkle1146/BSB-Subtitle-Sponsor-Detector",
            videoID: "BV1test+100",
            cid: "100",
            sensitivity: "balanced" as const,
            windowOverlap: 128 as const,
            preferredVariant: "fp16" as const,
            cues: SAMPLE_CUES,
        };

        expect(await c1.lookupCachedByCues(lookupParams)).toBeUndefined();

        await c1.detect(makeRequest());
        expect(await c1.lookupCachedByCues(lookupParams)).toMatchObject({
            ok: true,
            cached: true,
            latencyMs: 321,
        });

        // Different cue content must miss so switching Whisper models cannot reuse stale detections.
        expect(
            await c1.lookupCachedByCues({
                ...lookupParams,
                cues: [{ from: 0, to: 10, text: "completely different transcript" }],
            })
        ).toBeUndefined();

        await c1.onCacheCleared();
        expect(await c1.lookupCachedByCues(lookupParams)).toBeUndefined();
    });
});
