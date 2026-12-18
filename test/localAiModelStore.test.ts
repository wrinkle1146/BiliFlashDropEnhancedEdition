import {
    buildBenchmarkCandidates,
    buildFullWindowBenchmarkCues,
    pickRecommendedBenchmark,
} from "../src/ai/benchmark";
import {
    ExecutionPlanError,
    probeDeviceCaps,
    resolveExecutionPlan,
} from "../src/ai/device";
import {
    clearCachedModel,
    downloadModelToCache,
    importLocalFilesToCache,
    inspectCachedModel,
    LocalFileLike,
    matchLocalFileToRepoPath,
    ModelCacheLike,
    ModelCacheStorageLike,
} from "../src/ai/modelStore";
import {
    canonicalModelUrl,
    isValidMirrorUrl,
    normalizeModelHost,
    parseCanonicalModelUrl,
    resolveFetchCandidates,
    resolveHostChain,
} from "../src/ai/urls";
import { DEFAULT_LOCAL_AI_REPO, LOCAL_AI_MODEL_VERSION } from "../src/ai/types";

class MemoryCache implements ModelCacheLike {
    private store = new Map<string, { body: string; headers: Record<string, string> }>();

    async match(key: string): Promise<Response | undefined> {
        const entry = this.store.get(key);
        if (!entry) return undefined;
        return new Response(entry.body, { status: 200, headers: entry.headers });
    }

    async put(key: string, response: Response): Promise<void> {
        const body = await response.text();
        const headers: Record<string, string> = {};
        response.headers.forEach((v, k) => {
            headers[k] = v;
        });
        if (!headers["content-length"]) {
            headers["content-length"] = String(Buffer.byteLength(body, "utf8"));
        }
        this.store.set(key, { body, headers });
    }

    async delete(key: string): Promise<boolean> {
        return this.store.delete(key);
    }

    async keys(): Promise<readonly string[]> {
        return Array.from(this.store.keys());
    }
}

function makeCacheStorage(): ModelCacheStorageLike {
    const buckets = new Map<string, MemoryCache>();
    return {
        async open(name: string) {
            let bucket = buckets.get(name);
            if (!bucket) {
                bucket = new MemoryCache();
                buckets.set(name, bucket);
            }
            return bucket;
        },
    };
}

function makeLocalFile(name: string, content: string, webkitRelativePath?: string): LocalFileLike {
    const buf = Buffer.from(content, "utf8");
    return {
        name,
        size: buf.byteLength,
        webkitRelativePath,
        async text() {
            return content;
        },
        async arrayBuffer() {
            return new Uint8Array(buf).buffer;
        },
    };
}

describe("localAi urls & device planning", () => {
    test("canonical URL round-trips and resolves flat + HF candidates for custom local HTTP", () => {
        const key = canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "onnx/model_q4f16.onnx");
        expect(key).toBe(
            `https://model-cache.bsb.invalid/${DEFAULT_LOCAL_AI_REPO}/resolve/main/onnx/model_q4f16.onnx`
        );
        expect(parseCanonicalModelUrl(key)).toEqual({
            repo: DEFAULT_LOCAL_AI_REPO,
            revision: "main",
            file: "onnx/model_q4f16.onnx",
        });

        const customCandidates = resolveFetchCandidates(key, {
            host: "custom",
            customHostUrl: "http://127.0.0.1:8780/",
            customLayout: "auto",
        });
        expect(customCandidates).toEqual([
            "http://127.0.0.1:8780/onnx/model_q4f16.onnx",
            `http://127.0.0.1:8780/${DEFAULT_LOCAL_AI_REPO}/resolve/main/onnx/model_q4f16.onnx`,
        ]);

        expect(resolveHostChain("auto")).toEqual([
            { host: "hf-mirror" },
            { host: "huggingface" },
        ]);
        expect(normalizeModelHost("modelscope")).toBe("auto");
        expect(resolveHostChain("modelscope" as never)).toEqual([
            { host: "hf-mirror" },
            { host: "huggingface" },
        ]);
        expect(resolveFetchCandidates(key, { host: "hf-mirror" })).toEqual([
            `https://hf-mirror.com/${DEFAULT_LOCAL_AI_REPO}/resolve/main/onnx/model_q4f16.onnx`,
        ]);

        expect(isValidMirrorUrl("http://127.0.0.1:8780")).toBe(true);
        expect(isValidMirrorUrl("https://hf-mirror.com")).toBe(true);
        expect(isValidMirrorUrl("file:///etc/passwd")).toBe(false);
        expect(isValidMirrorUrl("http://user:pass@127.0.0.1:8780")).toBe(false);
    });

    test("device planner prefers fp16 on Apple WebGPU, q4f16 on discrete WebGPU, and blocks q4f16 on WASM", async () => {
        const appleCaps = await probeDeviceCaps({
            gpu: { requestAdapter: async () => ({ info: { vendor: "apple", architecture: "metal-3" } }) },
            crossOriginIsolated: true,
            hasSharedArrayBuffer: true,
            hardwareConcurrency: 10,
        });
        expect(appleCaps.isAppleGpu).toBe(true);
        expect(appleCaps.recommendedWasmThreads).toBe(4);
        expect(
            resolveExecutionPlan({
                devicePreference: "auto",
                installedVariants: ["q4f16", "fp16"],
                caps: appleCaps,
            })
        ).toEqual({ device: "webgpu", variant: "fp16", wasmThreads: 1 });

        const nvidiaCaps = await probeDeviceCaps({
            gpu: { requestAdapter: async () => ({ info: { vendor: "nvidia", description: "RTX 5070 Ti" } }) },
            crossOriginIsolated: true,
            hasSharedArrayBuffer: true,
            hardwareConcurrency: 16,
        });
        expect(
            resolveExecutionPlan({
                devicePreference: "auto",
                installedVariants: ["q4f16", "fp16"],
                caps: nvidiaCaps,
            })
        ).toEqual({ device: "webgpu", variant: "q4f16", wasmThreads: 1 });

        const cpuOnlyCaps = await probeDeviceCaps({
            gpu: null,
            crossOriginIsolated: true,
            hasSharedArrayBuffer: true,
            hardwareConcurrency: 8,
        });
        expect(() =>
            resolveExecutionPlan({
                devicePreference: "auto",
                installedVariants: ["q4f16"],
                caps: cpuOnlyCaps,
            })
        ).toThrow(ExecutionPlanError);

        expect(
            resolveExecutionPlan({
                devicePreference: "auto",
                installedVariants: ["q4f16", "fp16"],
                caps: cpuOnlyCaps,
            })
        ).toEqual({ device: "wasm", variant: "fp16", wasmThreads: 4 });

        // When only `int8` is installed on a WebGPU machine, `auto` prefers WASM SIMD (2.6x faster than WebGPU bounce).
        expect(
            resolveExecutionPlan({
                devicePreference: "auto",
                installedVariants: ["int8"],
                caps: appleCaps,
            })
        ).toEqual({ device: "wasm", variant: "int8", wasmThreads: 4 });
    });
});

describe("localAi modelStore (local import & HTTP download)", () => {
    test("matchLocalFileToRepoPath maps both directory uploads and flat multi-file uploads", () => {
        expect(matchLocalFileToRepoPath({ name: "config.json", webkitRelativePath: "export/config.json" })).toBe("config.json");
        expect(matchLocalFileToRepoPath({ name: "model_q4f16.onnx", webkitRelativePath: "export/onnx/model_q4f16.onnx" })).toBe("onnx/model_q4f16.onnx");
        expect(matchLocalFileToRepoPath({ name: "model_fp16.onnx_data" })).toBe("onnx/model_fp16.onnx_data");
        expect(matchLocalFileToRepoPath({ name: "config.json", webkitRelativePath: "repo/checkpoints/best/config.json" })).toBeNull();
        expect(matchLocalFileToRepoPath({ name: "README.md" })).toBeNull();
    });

    test("importLocalFilesToCache validates, sanitizes tokenizer_config, and populates canonical Cache Storage", async () => {
        const storage = makeCacheStorage();
        const files: LocalFileLike[] = [
            makeLocalFile("config.json", JSON.stringify({ model_type: "modernbert" }), "export/config.json"),
            makeLocalFile("tokenizer.json", "{\"version\":\"1.0\"}", "export/tokenizer.json"),
            makeLocalFile(
                "tokenizer_config.json",
                JSON.stringify({ tokenizer_class: "TokenizersBackend", local_files_only: true }),
                "export/tokenizer_config.json"
            ),
            makeLocalFile("model_fp16.onnx", "graph-bytes", "export/onnx/model_fp16.onnx"),
            makeLocalFile("model_fp16.onnx_data", "weight-bytes", "export/onnx/model_fp16.onnx_data"),
        ];

        const progressEvents: number[] = [];
        const res = await importLocalFilesToCache({
            files,
            cacheStorage: storage,
            onProgress: (p) => progressEvents.push(p.bytes),
        });
        expect(res.installedVariants).toEqual(["fp16"]);
        expect(progressEvents.length).toBeGreaterThan(0);

        const status = await inspectCachedModel(storage);
        expect(status.ready).toBe(true);
        expect(status.installedVariants).toEqual(["fp16"]);

        // Verify local_files_only was stripped from tokenizer_config.json
        const cache = await storage.open("transformers-cache");
        const tokCfgResp = await cache.match(canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "tokenizer_config.json"));
        const tokCfg = JSON.parse(await tokCfgResp!.text());
        expect(tokCfg.local_files_only).toBeUndefined();
        expect(tokCfg.tokenizer_class).toBe("TokenizersBackend");

        // Clear single variant leaves shared intact; full clear removes everything
        await clearCachedModel({ cacheStorage: storage, variant: "fp16" });
        const afterVariantDel = await inspectCachedModel(storage);
        expect(afterVariantDel.ready).toBe(false);
        expect(afterVariantDel.installedVariants).toEqual([]);

        await clearCachedModel({ cacheStorage: storage });
        const afterFullDel = await inspectCachedModel(storage);
        expect(afterFullDel.missingShared.length).toBe(3);
    });

    test("importLocalFilesToCache rejects unpaired .onnx without .onnx_data", async () => {
        const storage = makeCacheStorage();
        const files: LocalFileLike[] = [
            makeLocalFile("config.json", JSON.stringify({ model_type: "modernbert" })),
            makeLocalFile("tokenizer.json", "{}"),
            makeLocalFile("tokenizer_config.json", "{}"),
            makeLocalFile("model_q4f16.onnx", "graph-only"),
        ];
        await expect(importLocalFilesToCache({ files, cacheStorage: storage })).rejects.toThrow(/model_q4f16\.onnx_data/);
    });

    test("downloadModelToCache works against flat local HTTP server and caches canonically", async () => {
        const storage = makeCacheStorage();
        const served: Record<string, string> = {
            "http://127.0.0.1:8780/config.json": JSON.stringify({ model_type: "modernbert" }),
            "http://127.0.0.1:8780/tokenizer.json": "{}",
            "http://127.0.0.1:8780/tokenizer_config.json": JSON.stringify({ local_files_only: true }),
            "http://127.0.0.1:8780/postprocess.json": JSON.stringify({ recommended_threshold: 0.9 }),
            "http://127.0.0.1:8780/onnx/model_q4f16.onnx": "onnx-graph",
            "http://127.0.0.1:8780/onnx/model_q4f16.onnx_data": "onnx-weights",
        };
        const fetchedUrls: string[] = [];
        const fakeFetch = async (url: string) => {
            fetchedUrls.push(url);
            if (url in served) {
                return new Response(served[url], {
                    status: 200,
                    headers: { "content-length": String(Buffer.byteLength(served[url])) },
                });
            }
            return new Response("not found", { status: 404 });
        };

        await downloadModelToCache({
            variant: "q4f16",
            host: "custom",
            customHostUrl: "http://127.0.0.1:8780",
            cacheStorage: storage,
            fetchImpl: fakeFetch,
        });
        expect(fetchedUrls).toHaveLength(6);

        const status = await inspectCachedModel(storage);
        expect(status.ready).toBe(true);
        expect(status.installedVariants).toEqual(["q4f16"]);
        expect(status.cachedModelVersion).toBe(LOCAL_AI_MODEL_VERSION);
        expect(status.outdatedVariants).toEqual([]);

        // Second download skips already-cached files at current version (0 HTTP requests)
        fetchedUrls.length = 0;
        await downloadModelToCache({
            variant: "q4f16",
            host: "huggingface",
            cacheStorage: storage,
            fetchImpl: fakeFetch,
        });
        expect(fetchedUrls).toHaveLength(0);

        // force=true re-downloads all 6 files
        fetchedUrls.length = 0;
        await downloadModelToCache({
            variant: "q4f16",
            host: "custom",
            customHostUrl: "http://127.0.0.1:8780",
            force: true,
            cacheStorage: storage,
            fetchImpl: fakeFetch,
        });
        expect(fetchedUrls).toHaveLength(6);
    });

    test("inspectCachedModel flags legacy/outdated caches and downloadModelToCache upgrades them", async () => {
        const storage = makeCacheStorage();
        const cache = await storage.open("transformers-cache");
        await cache.put(
            canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "config.json"),
            new Response(JSON.stringify({ model_type: "modernbert" }), { status: 200 })
        );
        await cache.put(canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "tokenizer.json"), new Response("{}", { status: 200 }));
        await cache.put(
            canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "tokenizer_config.json"),
            new Response("{}", { status: 200 })
        );
        await cache.put(
            canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "postprocess.json"),
            new Response(JSON.stringify({ merge_gap_seconds: 2.0 }), { status: 200 })
        );
        await cache.put(
            canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "onnx/model_fp16.onnx"),
            new Response("old-graph", { status: 200 })
        );
        await cache.put(
            canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "onnx/model_fp16.onnx_data"),
            new Response("old-weights", { status: 200 })
        );

        const legacyStatus = await inspectCachedModel(storage);
        expect(legacyStatus.ready).toBe(true);
        expect(legacyStatus.outdatedVariants).toEqual(["fp16"]);
        expect(legacyStatus.postprocessConfig.merge_gap_seconds).toBe(2.0);

        const served: Record<string, string> = {
            "http://127.0.0.1:8780/config.json": JSON.stringify({ model_type: "modernbert" }),
            "http://127.0.0.1:8780/tokenizer.json": "{}",
            "http://127.0.0.1:8780/tokenizer_config.json": JSON.stringify({}),
            "http://127.0.0.1:8780/postprocess.json": JSON.stringify({ merge_gap_seconds: 6.0 }),
            "http://127.0.0.1:8780/onnx/model_fp16.onnx": "new-graph",
            "http://127.0.0.1:8780/onnx/model_fp16.onnx_data": "new-weights",
        };
        const fetchedUrls: string[] = [];
        await downloadModelToCache({
            variant: "fp16",
            host: "custom",
            customHostUrl: "http://127.0.0.1:8780",
            cacheStorage: storage,
            fetchImpl: async (url) => {
                fetchedUrls.push(url);
                return new Response(served[url], {
                    status: 200,
                    headers: { "content-length": String(Buffer.byteLength(served[url])) },
                });
            },
        });
        expect(fetchedUrls).toHaveLength(6);

        const upgradedStatus = await inspectCachedModel(storage);
        expect(upgradedStatus.cachedModelVersion).toBe(LOCAL_AI_MODEL_VERSION);
        expect(upgradedStatus.outdatedVariants).toEqual([]);
        expect(upgradedStatus.postprocessConfig.merge_gap_seconds).toBe(6.0);
    });
});

describe("localAi benchmark planner", () => {
    test("buildBenchmarkCandidates marks q4f16 x wasm unsupported and ranks fastest valid combo", async () => {
        const caps = await probeDeviceCaps({
            gpu: { requestAdapter: async () => ({ info: { vendor: "apple", architecture: "metal-3" } }) },
            crossOriginIsolated: true,
            hasSharedArrayBuffer: true,
            hardwareConcurrency: 10,
        });

        const candidates = buildBenchmarkCandidates(["q4f16", "fp16", "int8"], caps);
        expect(candidates.find((c) => c.key === "q4f16:webgpu")?.runnable).toBe(true);
        expect(candidates.find((c) => c.key === "q4f16:wasm")?.runnable).toBe(false);
        expect(candidates.find((c) => c.key === "fp16:webgpu")?.runnable).toBe(true);
        expect(candidates.find((c) => c.key === "int8:wasm")).toMatchObject({ runnable: true, threads: 4 });

        const best = pickRecommendedBenchmark([
            {
                key: "q4f16:webgpu",
                ok: true,
                variant: "q4f16",
                device: "webgpu",
                threads: 1,
                estimatedMedianVideoMs: 3600,
                sanityPassed: true,
            },
            {
                key: "fp16:webgpu",
                ok: true,
                variant: "fp16",
                device: "webgpu",
                threads: 1,
                estimatedMedianVideoMs: 520,
                sanityPassed: true,
            },
            {
                key: "int8:wasm",
                ok: true,
                variant: "int8",
                device: "wasm",
                threads: 4,
                estimatedMedianVideoMs: 3900,
                sanityPassed: true,
            },
        ]);
        expect(best?.key).toBe("fp16:webgpu");

        const fullCues = buildFullWindowBenchmarkCues();
        expect(fullCues.length).toBeGreaterThanOrEqual(40);
    });

    test("resolveExecutionPlan falls back cleanly when preferredVariant=int8 is not installed", async () => {
        const caps = await probeDeviceCaps({
            gpu: { requestAdapter: async () => ({ info: { vendor: "apple", architecture: "metal-3" } }) },
            crossOriginIsolated: true,
            hasSharedArrayBuffer: true,
            hardwareConcurrency: 10,
        });
        const plan = resolveExecutionPlan({
            devicePreference: "auto",
            installedVariants: ["fp16"],
            preferredVariant: "int8",
            caps,
        });
        expect(plan).toEqual({ device: "webgpu", variant: "fp16", wasmThreads: 1 });
    });

    test("inspectCachedModel rejects zero-byte corrupted cached weight entries", async () => {
        const storage = makeCacheStorage();
        const files: LocalFileLike[] = [
            makeLocalFile("config.json", JSON.stringify({ model_type: "modernbert" })),
            makeLocalFile("tokenizer.json", "{}"),
            makeLocalFile("tokenizer_config.json", "{}"),
            makeLocalFile("model_int8.onnx", "graph"),
            makeLocalFile("model_int8.onnx_data", "weights"),
        ];
        await importLocalFilesToCache({ files, cacheStorage: storage });
        expect((await inspectCachedModel(storage)).ready).toBe(true);

        const cache = await storage.open("transformers-cache");
        await cache.put(
            canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "onnx/model_int8.onnx_data"),
            new Response("", { status: 200, headers: { "content-length": "0" } })
        );
        const afterCorrupt = await inspectCachedModel(storage);
        expect(afterCorrupt.ready).toBe(false);
        expect(afterCorrupt.installedVariants).toEqual([]);
    });

    test("importLocalFilesToCache rolls back orphan .onnx when aborted before .onnx_data", async () => {
        const storage = makeCacheStorage();
        const controller = new AbortController();
        const files: LocalFileLike[] = [
            makeLocalFile("config.json", JSON.stringify({ model_type: "modernbert" })),
            makeLocalFile("tokenizer.json", "{}"),
            makeLocalFile("tokenizer_config.json", "{}"),
            makeLocalFile("model_int8.onnx", "graph-bytes"),
            makeLocalFile("model_int8.onnx_data", "weight-bytes"),
        ];

        await expect(
            importLocalFilesToCache({
                files,
                cacheStorage: storage,
                signal: controller.signal,
                onProgress: (p) => {
                    if (p.path === "onnx/model_int8.onnx" && p.bytes > 0) {
                        controller.abort();
                    }
                },
            })
        ).rejects.toThrow(/aborted/i);

        const cache = await storage.open("transformers-cache");
        expect(await cache.match(canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "onnx/model_int8.onnx"))).toBeUndefined();
        expect(await cache.match(canonicalModelUrl(DEFAULT_LOCAL_AI_REPO, "onnx/model_int8.onnx_data"))).toBeUndefined();
    });
});
