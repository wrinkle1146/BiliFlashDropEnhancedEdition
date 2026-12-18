import {
    CachedModelStatus,
    DEFAULT_LOCAL_AI_REPO,
    DEFAULT_POSTPROCESS_CONFIG,
    LOCAL_AI_MODEL_VERSION,
    LocalAiModelHost,
    MODEL_VARIANT_ORDER,
    MODEL_VARIANTS,
    ModelVariant,
    PostprocessConfig,
    REQUIRED_SHARED_MODEL_FILES,
    SHARED_MODEL_FILES,
    TRANSFORMERS_CACHE_NAME,
} from "./types";
import {
    canonicalModelUrl,
    canonicalRepoPrefix,
    resolveFetchCandidates,
    resolveHostChain,
} from "./urls";

export type CacheKeyLike = string | { readonly url: string };

export interface ModelCacheLike {
    match(key: string): Promise<Response | undefined>;
    put(key: string, response: Response): Promise<void>;
    delete(key: string): Promise<boolean>;
    keys(): Promise<readonly CacheKeyLike[]>;
}

export interface ModelCacheStorageLike {
    open(name: string): Promise<ModelCacheLike>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface LocalFileLike {
    readonly name: string;
    readonly size: number;
    readonly webkitRelativePath?: string;
    text(): Promise<string>;
    stream?: () => ReadableStream<Uint8Array>;
    arrayBuffer(): Promise<ArrayBuffer>;
}

export interface TransferProgress {
    readonly phase: "downloading" | "importing";
    readonly path: string;
    readonly fileIndex: number;
    readonly fileCount: number;
    readonly bytes: number;
    readonly totalBytes: number;
}

export interface LocalImportResult {
    readonly importedFiles: string[];
    readonly installedVariants: ModelVariant[];
    readonly totalBytes: number;
}

const KNOWN_SHARED_SET = new Set<string>(SHARED_MODEL_FILES);
const MODEL_META_FILE = ".bsb-model-meta.json";

interface CachedModelMeta {
    readonly sharedVersion?: string;
    readonly variants?: Partial<Record<ModelVariant, string>>;
}

async function readCachedModelMeta(cache: ModelCacheLike, repo: string): Promise<CachedModelMeta> {
    try {
        const resp = await cache.match(canonicalModelUrl(repo, MODEL_META_FILE));
        if (!resp || (typeof resp.ok === "boolean" && !resp.ok)) return {};
        const parsed = JSON.parse(await resp.text()) as CachedModelMeta;
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

async function writeCachedModelMeta(
    cache: ModelCacheLike,
    repo: string,
    meta: CachedModelMeta
): Promise<void> {
    const body = JSON.stringify(meta, null, 2);
    const bytes = new TextEncoder().encode(body).byteLength;
    await cache.put(
        canonicalModelUrl(repo, MODEL_META_FILE),
        new Response(body, {
            status: 200,
            headers: {
                "content-type": "application/json; charset=utf-8",
                "content-length": String(bytes),
            },
        })
    );
}

const ONNX_BASENAME_TO_REPO_PATH: Record<string, string> = {};
for (const variant of MODEL_VARIANT_ORDER) {
    const spec = MODEL_VARIANTS[variant];
    const onnxBase = spec.onnxFile.split("/").pop()!;
    const dataBase = spec.dataFile.split("/").pop()!;
    ONNX_BASENAME_TO_REPO_PATH[onnxBase] = spec.onnxFile;
    ONNX_BASENAME_TO_REPO_PATH[dataBase] = spec.dataFile;
}

function cacheKeyUrl(entry: CacheKeyLike): string | null {
    if (typeof entry === "string") return entry || null;
    return typeof entry.url === "string" && entry.url ? entry.url : null;
}

function mimeTypeForPath(path: string): string {
    if (path.endsWith(".json")) return "application/json; charset=utf-8";
    return "application/octet-stream";
}

function sanitizeTokenizerConfigText(rawText: string): string {
    try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        if ("local_files_only" in parsed) {
            delete parsed.local_files_only;
            return JSON.stringify(parsed, null, 2);
        }
    } catch {
        // Keep original text if invalid JSON; caller validates separately.
    }
    return rawText;
}

function parsePostprocessConfig(rawText: string): PostprocessConfig {
    try {
        const parsed = JSON.parse(rawText) as Partial<PostprocessConfig>;
        return {
            ...DEFAULT_POSTPROCESS_CONFIG,
            ...parsed,
        };
    } catch {
        return DEFAULT_POSTPROCESS_CONFIG;
    }
}

/**
 * Map a user-selected file (from `<input webkitdirectory>` or `<input multiple>`)
 * to its canonical relative path inside the model repo, or `null` for unrelated files
 * (e.g. `.DS_Store`, `README.md`, `*.py`).
 */
export function matchLocalFileToRepoPath(file: Pick<LocalFileLike, "name" | "webkitRelativePath">): string | null {
    const rawRel = (file.webkitRelativePath || file.name || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const segments = rawRel.split("/").filter(Boolean);
    if (segments.length === 0) return null;
    const base = segments[segments.length - 1];

    if (KNOWN_SHARED_SET.has(base)) {
        // Ignore nested non-root copies like `checkpoints/best/config.json` when selecting a parent dir.
        const parent = segments.length >= 2 ? segments[segments.length - 2] : "";
        if (parent === "checkpoints" || parent === "best" || parent === "configs") {
            if (base !== "postprocess.json" || parent !== "configs") {
                return null;
            }
        }
        return base;
    }

    if (base in ONNX_BASENAME_TO_REPO_PATH) {
        return ONNX_BASENAME_TO_REPO_PATH[base];
    }

    return null;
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

export async function inspectCachedModel(
    cacheStorage: ModelCacheStorageLike = caches,
    repo: string = DEFAULT_LOCAL_AI_REPO
): Promise<CachedModelStatus> {
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const prefix = canonicalRepoPrefix(repo);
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
    for (const f of SHARED_MODEL_FILES) {
        if (presentFiles.has(f)) {
            const resp = await cache.match(canonicalModelUrl(repo, f));
            if (isUsableCachedResponse(resp)) {
                validShared.add(f);
                sharedBytes += await readResponseByteLength(resp);
            }
        }
    }

    const missingShared = REQUIRED_SHARED_MODEL_FILES.filter((f) => !validShared.has(f));

    const installedVariants: ModelVariant[] = [];
    const variantBytes: Partial<Record<ModelVariant, number>> = {};
    let totalVariantBytes = 0;

    for (const variant of MODEL_VARIANT_ORDER) {
        const spec = MODEL_VARIANTS[variant];
        if (presentFiles.has(spec.onnxFile) && presentFiles.has(spec.dataFile)) {
            const [rOnnx, rData] = await Promise.all([
                cache.match(canonicalModelUrl(repo, spec.onnxFile)),
                cache.match(canonicalModelUrl(repo, spec.dataFile)),
            ]);
            if (!isUsableCachedResponse(rOnnx) || !isUsableCachedResponse(rData)) {
                continue;
            }
            installedVariants.push(variant);
            const bytes = (await readResponseByteLength(rOnnx)) + (await readResponseByteLength(rData));
            variantBytes[variant] = bytes || spec.approxBytes;
            totalVariantBytes += variantBytes[variant]!;
        }
    }

    let postprocessConfig = DEFAULT_POSTPROCESS_CONFIG;
    if (validShared.has("postprocess.json")) {
        const resp = await cache.match(canonicalModelUrl(repo, "postprocess.json"));
        if (resp) {
            postprocessConfig = parsePostprocessConfig(await resp.text());
        }
    }

    const ready = missingShared.length === 0 && installedVariants.length > 0;
    const meta = installedVariants.length > 0 || validShared.size > 0
        ? await readCachedModelMeta(cache, repo)
        : {};
    const outdatedVariants = ready
        ? installedVariants.filter(
            (v) =>
                meta.sharedVersion !== LOCAL_AI_MODEL_VERSION ||
                meta.variants?.[v] !== LOCAL_AI_MODEL_VERSION
        )
        : [];

    return {
        repo,
        ready,
        missingShared,
        installedVariants,
        variantBytes,
        sharedBytes,
        totalBytes: sharedBytes + totalVariantBytes,
        postprocessConfig,
        cachedModelVersion: meta.sharedVersion,
        outdatedVariants,
    };
}

/**
 * Stream-import local exported model files (selected via folder picker or multi-file picker)
 * directly into Cache Storage under canonical keys without buffering 200-600 MB in JS memory.
 */
export async function importLocalFilesToCache(options: {
    files: Iterable<LocalFileLike>;
    cacheStorage?: ModelCacheStorageLike;
    repo?: string;
    onProgress?: (progress: TransferProgress) => void;
    signal?: AbortSignal;
}): Promise<LocalImportResult> {
    const cacheStorage = options.cacheStorage ?? caches;
    const repo = options.repo ?? DEFAULT_LOCAL_AI_REPO;
    const matched = new Map<string, LocalFileLike>();

    for (const file of options.files) {
        const repoPath = matchLocalFileToRepoPath(file);
        if (!repoPath) continue;
        // Prefer shallower path if duplicate matches occur.
        const existing = matched.get(repoPath);
        const curDepth = (file.webkitRelativePath || file.name).split(/[\\/]/).length;
        const oldDepth = existing ? (existing.webkitRelativePath || existing.name).split(/[\\/]/).length : Infinity;
        if (!existing || curDepth < oldDepth) {
            matched.set(repoPath, file);
        }
    }

    const missingRequired = REQUIRED_SHARED_MODEL_FILES.filter((f) => !matched.has(f));
    if (missingRequired.length > 0) {
        throw new Error(`Missing required model files: ${missingRequired.join(", ")}`);
    }

    // Validate config.json before writing anything huge into Cache Storage.
    const configText = await matched.get("config.json")!.text();
    let parsedConfig: Record<string, unknown>;
    try {
        parsedConfig = JSON.parse(configText) as Record<string, unknown>;
    } catch {
        throw new Error("config.json is not valid JSON.");
    }
    if (parsedConfig.model_type !== "modernbert") {
        throw new Error(`Unsupported model_type "${String(parsedConfig.model_type)}" (expected "modernbert").`);
    }

    // Detect complete ONNX variants (both .onnx graph and .onnx_data weights must be paired).
    const completeVariants: ModelVariant[] = [];
    const incompleteMessages: string[] = [];
    for (const variant of MODEL_VARIANT_ORDER) {
        const spec = MODEL_VARIANTS[variant];
        const hasGraph = matched.has(spec.onnxFile);
        const hasData = matched.has(spec.dataFile);
        if (hasGraph && hasData) {
            completeVariants.push(variant);
        } else if (hasGraph && !hasData) {
            incompleteMessages.push(`${spec.onnxFile} is missing paired ${spec.dataFile}`);
        } else if (!hasGraph && hasData) {
            incompleteMessages.push(`${spec.dataFile} is missing paired ${spec.onnxFile}`);
        }
    }

    if (completeVariants.length === 0) {
        const detail = incompleteMessages.length > 0 ? ` (${incompleteMessages.join("; ")})` : "";
        throw new Error(`No complete ONNX model variant (.onnx + .onnx_data) found${detail}.`);
    }

    // Build ordered write plan.
    const plan: Array<{ path: string; file?: LocalFileLike; overrideText?: string; size: number }> = [];
    for (const f of SHARED_MODEL_FILES) {
        const file = matched.get(f);
        if (f === "tokenizer_config.json" && file) {
            const sanitized = sanitizeTokenizerConfigText(await file.text());
            plan.push({ path: f, overrideText: sanitized, size: new TextEncoder().encode(sanitized).byteLength });
        } else if (f === "postprocess.json" && !file) {
            const fallback = JSON.stringify(DEFAULT_POSTPROCESS_CONFIG, null, 2);
            plan.push({ path: f, overrideText: fallback, size: new TextEncoder().encode(fallback).byteLength });
        } else if (file) {
            plan.push({ path: f, file, size: file.size });
        }
    }
    for (const variant of completeVariants) {
        const spec = MODEL_VARIANTS[variant];
        const gFile = matched.get(spec.onnxFile)!;
        const dFile = matched.get(spec.dataFile)!;
        plan.push({ path: spec.onnxFile, file: gFile, size: gFile.size });
        plan.push({ path: spec.dataFile, file: dFile, size: dFile.size });
    }

    const totalBytes = plan.reduce((sum, item) => sum + item.size, 0);
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const importedFiles: string[] = [];
    const importedSet = new Set<string>();
    let writtenBytes = 0;

    try {
        for (let i = 0; i < plan.length; i++) {
            if (options.signal?.aborted) {
                throw new DOMException("Import aborted", "AbortError");
            }
            const item = plan[i];
            options.onProgress?.({
                phase: "importing",
                path: item.path,
                fileIndex: i + 1,
                fileCount: plan.length,
                bytes: writtenBytes,
                totalBytes,
            });

            const key = canonicalModelUrl(repo, item.path);
            const headers = new Headers({
                "content-type": mimeTypeForPath(item.path),
                "content-length": String(item.size),
            });

            let response: Response;
            if (item.overrideText !== undefined) {
                response = new Response(item.overrideText, { status: 200, headers });
            } else if (item.file?.stream) {
                // Stream directly from disk File into Cache Storage without holding full weight blob in JS heap.
                response = new Response(item.file.stream(), { status: 200, headers });
            } else {
                const buf = await item.file!.arrayBuffer();
                response = new Response(buf, { status: 200, headers });
            }

            await cache.put(key, response);
            importedFiles.push(item.path);
            importedSet.add(item.path);
            writtenBytes += item.size;
            options.onProgress?.({
                phase: "importing",
                path: item.path,
                fileIndex: i + 1,
                fileCount: plan.length,
                bytes: writtenBytes,
                totalBytes,
            });
        }
    } catch (err) {
        // Roll back half-written variant pairs (e.g. `.onnx` written before `.onnx_data` aborted)
        // so Cache Storage does not accumulate orphaned graph files.
        for (const variant of completeVariants) {
            const spec = MODEL_VARIANTS[variant];
            const wroteOnnx = importedSet.has(spec.onnxFile);
            const wroteData = importedSet.has(spec.dataFile);
            if (wroteOnnx !== wroteData) {
                await cache.delete(canonicalModelUrl(repo, spec.onnxFile)).catch(() => undefined);
                await cache.delete(canonicalModelUrl(repo, spec.dataFile)).catch(() => undefined);
            }
        }
        throw err;
    }

    const prevMeta = await readCachedModelMeta(cache, repo);
    const nextVariants: Partial<Record<ModelVariant, string>> = {
        ...(prevMeta.variants ?? {}),
    };
    for (const v of completeVariants) {
        nextVariants[v] = LOCAL_AI_MODEL_VERSION;
    }
    await writeCachedModelMeta(cache, repo, {
        sharedVersion: LOCAL_AI_MODEL_VERSION,
        variants: nextVariants,
    });

    return {
        importedFiles,
        installedVariants: completeVariants,
        totalBytes,
    };
}

export async function downloadModelToCache(options: {
    variant: ModelVariant;
    host: LocalAiModelHost;
    customHostUrl?: string;
    repo?: string;
    force?: boolean;
    cacheStorage?: ModelCacheStorageLike;
    fetchImpl?: FetchLike;
    onProgress?: (progress: TransferProgress) => void;
    signal?: AbortSignal;
}): Promise<{ downloadedFiles: string[]; totalBytes: number }> {
    const repo = options.repo ?? DEFAULT_LOCAL_AI_REPO;
    const cacheStorage = options.cacheStorage ?? caches;
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const spec = MODEL_VARIANTS[options.variant];

    const filesToEnsure = [...SHARED_MODEL_FILES, spec.onnxFile, spec.dataFile];
    const sources = resolveHostChain(options.host, options.customHostUrl);
    const prevMeta = await readCachedModelMeta(cache, repo);
    const forceShared = Boolean(options.force) || prevMeta.sharedVersion !== LOCAL_AI_MODEL_VERSION;
    const forceVariant =
        Boolean(options.force) ||
        prevMeta.sharedVersion !== LOCAL_AI_MODEL_VERSION ||
        prevMeta.variants?.[options.variant] !== LOCAL_AI_MODEL_VERSION;

    // Estimate total bytes (exact once headers arrive; approxBytes beforehand).
    const approxSizeFor = (path: string): number => {
        if (path === spec.dataFile) return spec.approxBytes;
        if (path === "tokenizer.json") return 34_000_000;
        if (path === spec.onnxFile) return 750_000;
        return 4_000;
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
            const key = canonicalModelUrl(repo, path);
            const isVariantFile = path === spec.onnxFile || path === spec.dataFile;
            const shouldForceFile = isVariantFile ? forceVariant : forceShared;
            const existing = await cache.match(key);
            if (!shouldForceFile && isUsableCachedResponse(existing)) {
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
            if (path === "postprocess.json") {
                const fallback = JSON.stringify(DEFAULT_POSTPROCESS_CONFIG, null, 2);
                const bytes = new TextEncoder().encode(fallback).byteLength;
                await cache.put(
                    key,
                    new Response(fallback, {
                        status: 200,
                        headers: {
                            "content-type": "application/json; charset=utf-8",
                            "content-length": String(bytes),
                        },
                    })
                );
                completedBytes += bytes;
                downloadedFiles.push(path);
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
                        "content-type": "application/json; charset=utf-8",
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

        // Stream response into Cache Storage while reporting incremental byte progress.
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
            const headers = new Headers({
                "content-type": mimeTypeForPath(path),
            });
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
        // Roll back half-written variant pair if aborted/failed between `.onnx` and `.onnx_data`.
        const wroteOnnx = downloadedFiles.includes(spec.onnxFile);
        const wroteData = downloadedFiles.includes(spec.dataFile);
        if (wroteOnnx !== wroteData) {
            await cache.delete(canonicalModelUrl(repo, spec.onnxFile)).catch(() => undefined);
            await cache.delete(canonicalModelUrl(repo, spec.dataFile)).catch(() => undefined);
        }
        throw err;
    }

    if (downloadedFiles.length > 0) {
        const nextVariants: Partial<Record<ModelVariant, string>> = {
            ...(prevMeta.variants ?? {}),
            [options.variant]: LOCAL_AI_MODEL_VERSION,
        };
        await writeCachedModelMeta(cache, repo, {
            sharedVersion: LOCAL_AI_MODEL_VERSION,
            variants: nextVariants,
        });
    }

    return { downloadedFiles, totalBytes: completedBytes };
}

export async function clearCachedModel(options?: {
    cacheStorage?: ModelCacheStorageLike;
    repo?: string;
    variant?: ModelVariant;
}): Promise<number> {
    const cacheStorage = options?.cacheStorage ?? caches;
    const repo = options?.repo ?? DEFAULT_LOCAL_AI_REPO;
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);

    if (options?.variant) {
        const spec = MODEL_VARIANTS[options.variant];
        let removed = 0;
        if (await cache.delete(canonicalModelUrl(repo, spec.onnxFile))) removed++;
        if (await cache.delete(canonicalModelUrl(repo, spec.dataFile))) removed++;
        const prevMeta = await readCachedModelMeta(cache, repo);
        if (prevMeta.variants && options.variant in prevMeta.variants) {
            const nextVariants = { ...prevMeta.variants };
            delete nextVariants[options.variant];
            await writeCachedModelMeta(cache, repo, {
                sharedVersion: prevMeta.sharedVersion,
                variants: nextVariants,
            });
        }
        return removed;
    }

    const prefix = canonicalRepoPrefix(repo);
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
