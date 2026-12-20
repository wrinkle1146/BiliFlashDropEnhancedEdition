import type {
    CacheKeyLike,
    FetchLike,
    ModelCacheLike,
    ModelCacheStorageLike,
    TransferProgress,
} from "../modelStore";
import { LocalAiDevice, LocalAiModelHost, TRANSFORMERS_CACHE_NAME } from "../types";
import {
    canonicalModelUrl,
    canonicalRepoPrefix,
    resolveFetchCandidates,
    resolveHostChain,
} from "../urls";
import {
    getWhisperModelSpec,
    getWhisperOnnxFilesForDevice,
    WHISPER_MODEL_ORDER,
} from "./models";
import type { CachedWhisperModelStatus, WhisperModelId } from "./types";

function cacheKeyUrl(entry: CacheKeyLike): string | null {
    if (typeof entry === "string") return entry || null;
    return typeof entry.url === "string" && entry.url ? entry.url : null;
}

function mimeTypeForPath(path: string): string {
    if (path.endsWith(".json")) return "application/json; charset=utf-8";
    return "application/octet-stream";
}

function isUsableCachedResponse(resp: Response | undefined): boolean {
    if (!resp) return false;
    if (typeof resp.ok === "boolean" && !resp.ok) return false;
    const cl = resp.headers?.get?.("content-length");
    if (cl !== null && cl !== undefined && cl !== "") {
        const parsed = Number(cl);
        if (!Number.isFinite(parsed) || parsed <= 0) return false;
    }
    return true;
}

async function readResponseByteLength(resp: Response | undefined): Promise<number> {
    if (!resp) return 0;
    const cl = resp.headers?.get?.("content-length");
    if (cl !== null && cl !== undefined && cl !== "") {
        const parsed = Number(cl);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return 0;
}

function sanitizeTokenizerConfigText(rawText: string): string {
    try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        if ("local_files_only" in parsed) {
            delete parsed.local_files_only;
            return JSON.stringify(parsed, null, 2);
        }
    } catch {
        // Keep original text if invalid JSON.
    }
    return rawText;
}

export async function inspectCachedWhisperModel(
    cacheStorage: ModelCacheStorageLike = caches,
    modelId: WhisperModelId
): Promise<CachedWhisperModelStatus> {
    const spec = getWhisperModelSpec(modelId);
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const prefix = canonicalRepoPrefix(spec.id);
    const keys = await cache.keys();

    const presentFiles = new Set<string>();
    for (const k of keys) {
        const url = cacheKeyUrl(k);
        if (url && url.startsWith(prefix)) {
            presentFiles.add(url.slice(prefix.length));
        }
    }

    let sharedBytes = 0;
    const validShared = new Set<string>();
    for (const file of spec.sharedFiles) {
        if (!presentFiles.has(file)) continue;
        const resp = await cache.match(canonicalModelUrl(spec.id, file));
        if (isUsableCachedResponse(resp)) {
            validShared.add(file);
            sharedBytes += await readResponseByteLength(resp);
        }
    }

    const missingShared = spec.requiredSharedFiles.filter((f) => !validShared.has(f));

    const installedDevices: LocalAiDevice[] = [];
    const deviceBytes: Partial<Record<LocalAiDevice, number>> = {};
    let totalDeviceBytes = 0;

    for (const device of spec.supportedDevices) {
        const pair = getWhisperOnnxFilesForDevice(spec.id, device);
        if (!pair) continue;
        const [encFile, decFile] = pair;
        if (!presentFiles.has(encFile) || !presentFiles.has(decFile)) continue;

        const [rEnc, rDec] = await Promise.all([
            cache.match(canonicalModelUrl(spec.id, encFile)),
            cache.match(canonicalModelUrl(spec.id, decFile)),
        ]);
        if (!isUsableCachedResponse(rEnc) || !isUsableCachedResponse(rDec)) continue;

        installedDevices.push(device);
        const bytes = (await readResponseByteLength(rEnc)) + (await readResponseByteLength(rDec));
        const fallbackBytes = device === "webgpu" ? spec.webgpuBytes : spec.wasmBytes;
        deviceBytes[device] = bytes || fallbackBytes;
        totalDeviceBytes += deviceBytes[device]!;
    }

    return {
        modelId: spec.id,
        ready: missingShared.length === 0 && installedDevices.length > 0,
        missingShared,
        installedDevices,
        deviceBytes,
        sharedBytes,
        totalBytes: sharedBytes + totalDeviceBytes,
    };
}

export async function inspectAllCachedWhisperModels(
    cacheStorage: ModelCacheStorageLike = caches
): Promise<Record<WhisperModelId, CachedWhisperModelStatus>> {
    const entries = await Promise.all(
        WHISPER_MODEL_ORDER.map(
            async (id) => [id, await inspectCachedWhisperModel(cacheStorage, id)] as const
        )
    );
    return Object.fromEntries(entries) as Record<WhisperModelId, CachedWhisperModelStatus>;
}

export async function downloadWhisperModelToCache(options: {
    modelId: WhisperModelId;
    device: LocalAiDevice;
    host: LocalAiModelHost;
    customHostUrl?: string;
    force?: boolean;
    cacheStorage?: ModelCacheStorageLike;
    fetchImpl?: FetchLike;
    onProgress?: (progress: TransferProgress) => void;
    signal?: AbortSignal;
}): Promise<{ downloadedFiles: string[]; totalBytes: number }> {
    const spec = getWhisperModelSpec(options.modelId);
    const onnxPair = getWhisperOnnxFilesForDevice(spec.id, options.device);
    if (!onnxPair) {
        throw new Error(`Whisper model ${spec.id} does not support ${options.device}.`);
    }

    const cacheStorage = options.cacheStorage ?? caches;
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    const cache: ModelCacheLike = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);

    const filesToEnsure = [...spec.sharedFiles, onnxPair[0], onnxPair[1]];
    const requiredSet = new Set<string>([...spec.requiredSharedFiles, onnxPair[0], onnxPair[1]]);
    const sources = resolveHostChain(options.host, options.customHostUrl);

    const deviceTotalBytes = options.device === "webgpu" ? spec.webgpuBytes : spec.wasmBytes;
    const approxSizeFor = (path: string): number => {
        if (path === onnxPair[0]) return Math.round(deviceTotalBytes * 0.45);
        if (path === onnxPair[1]) return Math.round(deviceTotalBytes * 0.55);
        if (path === "tokenizer.json") return 2_500_000;
        return 10_000;
    };

    let estimatedTotal = filesToEnsure.reduce((sum, p) => sum + approxSizeFor(p), 0);
    let completedBytes = 0;
    const downloadedFiles: string[] = [];

    try {
        for (let idx = 0; idx < filesToEnsure.length; idx++) {
            if (options.signal?.aborted) {
                throw new DOMException("Download aborted", "AbortError");
            }
            const path = filesToEnsure[idx];
            const key = canonicalModelUrl(spec.id, path);

            const existing = await cache.match(key);
            if (!options.force && isUsableCachedResponse(existing)) {
                const existingBytes = (await readResponseByteLength(existing)) || approxSizeFor(path);
                completedBytes += existingBytes;
                options.onProgress?.({
                    phase: "downloading",
                    path,
                    fileIndex: idx + 1,
                    fileCount: filesToEnsure.length,
                    bytes: completedBytes,
                    totalBytes: Math.max(estimatedTotal, completedBytes),
                });
                continue;
            }

            let fetchedResp: Response | null = null;
            let lastError: unknown = null;

            outer: for (const src of sources) {
                const candidates = resolveFetchCandidates(key, src);
                for (const url of candidates) {
                    try {
                        const resp = await fetchImpl(url, { signal: options.signal });
                        if (resp.ok) {
                            // Reject HTML login/error pages masquerading as 200 OK.
                            const ct = resp.headers?.get?.("content-type") || "";
                            if (ct.toLowerCase().includes("text/html")) {
                                lastError = new Error(`Unexpected HTML response for ${url}`);
                                continue;
                            }
                            fetchedResp = resp;
                            break outer;
                        }
                        lastError = new Error(`HTTP ${resp.status} for ${url}`);
                    } catch (err) {
                        if (options.signal?.aborted) throw err;
                        lastError = err;
                    }
                }
            }

            if (!fetchedResp) {
                if (!requiredSet.has(path)) {
                    // Optional metadata file (e.g. special_tokens_map.json) missing is non-fatal.
                    continue;
                }
                throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${path}`);
            }

            const headerLen = Number(fetchedResp.headers?.get?.("content-length") || 0);
            const fileExpected = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : approxSizeFor(path);
            estimatedTotal = estimatedTotal - approxSizeFor(path) + fileExpected;

            if (path === "tokenizer_config.json") {
                const cleaned = sanitizeTokenizerConfigText(await fetchedResp.text());
                const size = new TextEncoder().encode(cleaned).byteLength;
                await cache.put(
                    key,
                    new Response(cleaned, {
                        status: 200,
                        headers: {
                            "content-type": mimeTypeForPath(path),
                            "content-length": String(size),
                        },
                    })
                );
                completedBytes += size;
                downloadedFiles.push(path);
                options.onProgress?.({
                    phase: "downloading",
                    path,
                    fileIndex: idx + 1,
                    fileCount: filesToEnsure.length,
                    bytes: completedBytes,
                    totalBytes: Math.max(estimatedTotal, completedBytes),
                });
                continue;
            }

            if (fetchedResp.body && typeof ReadableStream !== "undefined") {
                const reader = fetchedResp.body.getReader();
                let fileReceived = 0;
                const stream = new ReadableStream<Uint8Array>({
                    async pull(controller) {
                        const { done, value } = await reader.read();
                        if (done) {
                            controller.close();
                            return;
                        }
                        if (value) {
                            fileReceived += value.byteLength;
                            options.onProgress?.({
                                phase: "downloading",
                                path,
                                fileIndex: idx + 1,
                                fileCount: filesToEnsure.length,
                                bytes: completedBytes + fileReceived,
                                totalBytes: Math.max(estimatedTotal, completedBytes + fileReceived),
                            });
                            controller.enqueue(value);
                        }
                    },
                    cancel(reason) {
                        return reader.cancel(reason);
                    },
                });
                const headers = new Headers({ "content-type": mimeTypeForPath(path) });
                if (headerLen > 0) headers.set("content-length", String(headerLen));
                await cache.put(key, new Response(stream, { status: 200, headers }));
                completedBytes += fileReceived || fileExpected;
            } else {
                const buf = await fetchedResp.arrayBuffer();
                const headers = new Headers({
                    "content-type": mimeTypeForPath(path),
                    "content-length": String(buf.byteLength),
                });
                await cache.put(key, new Response(buf, { status: 200, headers }));
                completedBytes += buf.byteLength;
            }

            downloadedFiles.push(path);
            options.onProgress?.({
                phase: "downloading",
                path,
                fileIndex: idx + 1,
                fileCount: filesToEnsure.length,
                bytes: completedBytes,
                totalBytes: Math.max(estimatedTotal, completedBytes),
            });
        }
    } catch (err) {
        // Roll back half-written encoder/decoder pair if aborted/failed mid-download.
        const wroteEnc = downloadedFiles.includes(onnxPair[0]);
        const wroteDec = downloadedFiles.includes(onnxPair[1]);
        if (wroteEnc !== wroteDec) {
            await cache.delete(canonicalModelUrl(spec.id, onnxPair[0])).catch(() => undefined);
            await cache.delete(canonicalModelUrl(spec.id, onnxPair[1])).catch(() => undefined);
        }
        throw err;
    }

    return { downloadedFiles, totalBytes: completedBytes };
}

export async function clearCachedWhisperModel(options: {
    modelId: WhisperModelId;
    device?: LocalAiDevice;
    cacheStorage?: ModelCacheStorageLike;
}): Promise<number> {
    const cacheStorage = options.cacheStorage ?? caches;
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);

    if (options.device) {
        const pair = getWhisperOnnxFilesForDevice(options.modelId, options.device);
        if (!pair) return 0;
        let removed = 0;
        if (await cache.delete(canonicalModelUrl(options.modelId, pair[0]))) removed++;
        if (await cache.delete(canonicalModelUrl(options.modelId, pair[1]))) removed++;
        return removed;
    }

    const prefix = canonicalRepoPrefix(options.modelId);
    const keys = await cache.keys();
    let removed = 0;
    for (const k of keys) {
        const url = cacheKeyUrl(k);
        if (url && url.startsWith(prefix)) {
            if (await cache.delete(url)) removed++;
        }
    }
    return removed;
}
