import { ModelSourceConfig, TRANSFORMERS_CACHE_NAME } from "./types";
import {
    canonicalModelUrl,
    canonicalRepoPrefix,
    MirrorSourceConfig,
    resolveFetchCandidates,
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

export interface LocalImportPlanItem {
    readonly path: string;
    readonly file?: LocalFileLike;
    readonly overrideText?: string;
    readonly size: number;
}

export function cacheKeyUrl(entry: CacheKeyLike): string | null {
    if (typeof entry === "string") return entry || null;
    return typeof entry.url === "string" && entry.url ? entry.url : null;
}

export function mimeTypeForPath(path: string): string {
    if (path.endsWith(".json")) return "application/json; charset=utf-8";
    if (path.endsWith(".txt")) return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

export function sanitizeTokenizerConfigText(rawText: string): string {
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

export async function readResponseByteLength(resp: Response | undefined): Promise<number> {
    if (!resp) return 0;
    const cl = resp.headers?.get?.("content-length");
    if (cl !== null && cl !== undefined && cl !== "") {
        const parsed = Number(cl);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return 0;
}

export function isUsableCachedResponse(resp: Response | undefined): boolean {
    if (!resp) return false;
    if (typeof resp.ok === "boolean" && !resp.ok) return false;
    const cl = resp.headers?.get?.("content-length");
    if (cl !== null && cl !== undefined && cl !== "") {
        const parsed = Number(cl);
        if (!Number.isFinite(parsed) || parsed <= 0) return false;
    }
    return true;
}

export async function listRepoCachedFiles(
    cache: ModelCacheLike,
    repo: string
): Promise<Set<string>> {
    const prefix = canonicalRepoPrefix(repo);
    const keys = await cache.keys();
    const presentFiles = new Set<string>();
    for (const k of keys) {
        const url = cacheKeyUrl(k);
        if (url && url.startsWith(prefix)) {
            presentFiles.add(url.slice(prefix.length));
        }
    }
    return presentFiles;
}

export async function clearCacheByRepoPrefix(
    cache: ModelCacheLike,
    repo: string
): Promise<number> {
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

export function collectMatchedLocalFiles(
    files: Iterable<LocalFileLike>,
    matcher: (file: Pick<LocalFileLike, "name" | "webkitRelativePath">) => string | null
): Map<string, LocalFileLike> {
    const matched = new Map<string, LocalFileLike>();
    for (const file of files) {
        const repoPath = matcher(file);
        if (!repoPath) continue;
        // Prefer shallower path if duplicate matches occur.
        const existing = matched.get(repoPath);
        const curDepth = (file.webkitRelativePath || file.name).split(/[\\/]/).length;
        const oldDepth = existing
            ? (existing.webkitRelativePath || existing.name).split(/[\\/]/).length
            : Infinity;
        if (!existing || curDepth < oldDepth) {
            matched.set(repoPath, file);
        }
    }
    return matched;
}

async function rollbackIncompletePairs(
    cache: ModelCacheLike,
    repo: string,
    writtenFiles: ReadonlySet<string>,
    pairs: readonly (readonly [string, string])[]
): Promise<void> {
    for (const [a, b] of pairs) {
        const wroteA = writtenFiles.has(a);
        const wroteB = writtenFiles.has(b);
        if (wroteA !== wroteB) {
            await cache.delete(canonicalModelUrl(repo, a)).catch(() => undefined);
            await cache.delete(canonicalModelUrl(repo, b)).catch(() => undefined);
        }
    }
}

/**
 * Stream-import a prepared plan of local files directly into Cache Storage under canonical keys,
 * avoiding buffering hundreds of MB in JS memory. Automatically rolls back half-written pairs.
 */
export async function streamImportPlanToCache(options: {
    repo: string;
    plan: readonly LocalImportPlanItem[];
    rollbackPairs?: readonly (readonly [string, string])[];
    cacheStorage?: ModelCacheStorageLike;
    onProgress?: (progress: TransferProgress) => void;
    signal?: AbortSignal;
}): Promise<{ importedFiles: string[]; totalBytes: number; cache: ModelCacheLike }> {
    const cacheStorage = options.cacheStorage ?? caches;
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const totalBytes = options.plan.reduce((sum, item) => sum + item.size, 0);

    let writtenBytes = 0;
    const importedFiles: string[] = [];
    const importedSet = new Set<string>();

    try {
        for (let i = 0; i < options.plan.length; i++) {
            if (options.signal?.aborted) {
                throw new DOMException("Import aborted", "AbortError");
            }
            const item = options.plan[i];
            const key = canonicalModelUrl(options.repo, item.path);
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
                fileCount: options.plan.length,
                bytes: writtenBytes,
                totalBytes,
            });
        }
    } catch (err) {
        if (options.rollbackPairs && options.rollbackPairs.length > 0) {
            await rollbackIncompletePairs(cache, options.repo, importedSet, options.rollbackPairs);
        }
        throw err;
    }

    return { importedFiles, totalBytes, cache };
}

/**
 * Download model files across a prioritized mirror source chain into Cache Storage under canonical keys.
 * Rejects HTML error/login pages masquerading as 200 OK, sanitizes `tokenizer_config.json`,
 * supports incremental byte progress & abort, and rolls back half-written pairs on error/abort.
 */
export async function streamDownloadFilesToCache(options: {
    repo: string;
    files: readonly string[];
    sources: readonly (ModelSourceConfig | MirrorSourceConfig)[];
    approxSizeFor: (path: string) => number;
    shouldForce?: (path: string) => boolean;
    onMissingFile?: (path: string) => { body: string; contentType?: string } | null;
    rollbackPairs?: readonly (readonly [string, string])[];
    rejectHtml?: boolean;
    cacheStorage?: ModelCacheStorageLike;
    fetchImpl?: FetchLike;
    onProgress?: (progress: TransferProgress) => void;
    signal?: AbortSignal;
}): Promise<{ downloadedFiles: string[]; totalBytes: number; cache: ModelCacheLike }> {
    const cacheStorage = options.cacheStorage ?? caches;
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);

    let estimatedTotal = options.files.reduce((sum, p) => sum + options.approxSizeFor(p), 0);
    let completedBytes = 0;
    const downloadedFiles: string[] = [];
    const downloadedSet = new Set<string>();

    try {
        for (let idx = 0; idx < options.files.length; idx++) {
            if (options.signal?.aborted) {
                throw new DOMException("Download aborted", "AbortError");
            }
            const path = options.files[idx];
            const key = canonicalModelUrl(options.repo, path);
            const forceFile = options.shouldForce ? options.shouldForce(path) : false;

            const existing = await cache.match(key);
            if (!forceFile && isUsableCachedResponse(existing)) {
                const existingBytes =
                    (await readResponseByteLength(existing)) || options.approxSizeFor(path);
                completedBytes += existingBytes;
                options.onProgress?.({
                    phase: "downloading",
                    path,
                    fileIndex: idx + 1,
                    fileCount: options.files.length,
                    bytes: completedBytes,
                    totalBytes: Math.max(estimatedTotal, completedBytes),
                });
                continue;
            }

            let fetchedResp: Response | null = null;
            let lastError: unknown = null;

            outer: for (const src of options.sources) {
                const candidates = resolveFetchCandidates(key, src);
                for (const url of candidates) {
                    try {
                        const resp = await fetchImpl(url, { signal: options.signal });
                        if (resp.ok) {
                            if (options.rejectHtml) {
                                const ct = resp.headers?.get?.("content-type") || "";
                                if (ct.toLowerCase().includes("text/html")) {
                                    lastError = new Error(`Unexpected HTML response for ${url}`);
                                    continue;
                                }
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
                const missingAction = options.onMissingFile?.(path);
                if (missingAction !== undefined) {
                    if (missingAction === null) {
                        // Optional file absent on mirror: skip without error.
                        continue;
                    }
                    const bytes = new TextEncoder().encode(missingAction.body).byteLength;
                    await cache.put(
                        key,
                        new Response(missingAction.body, {
                            status: 200,
                            headers: {
                                "content-type": missingAction.contentType || mimeTypeForPath(path),
                                "content-length": String(bytes),
                            },
                        })
                    );
                    completedBytes += bytes;
                    downloadedFiles.push(path);
                    downloadedSet.add(path);
                    continue;
                }
                throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${path}`);
            }

            const headerLen = Number(fetchedResp.headers?.get?.("content-length") || 0);
            const approx = options.approxSizeFor(path);
            const fileExpected = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : approx;
            estimatedTotal = estimatedTotal - approx + fileExpected;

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
                downloadedSet.add(path);
                options.onProgress?.({
                    phase: "downloading",
                    path,
                    fileIndex: idx + 1,
                    fileCount: options.files.length,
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
                                fileCount: options.files.length,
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
            downloadedSet.add(path);
            options.onProgress?.({
                phase: "downloading",
                path,
                fileIndex: idx + 1,
                fileCount: options.files.length,
                bytes: completedBytes,
                totalBytes: Math.max(estimatedTotal, completedBytes),
            });
        }
    } catch (err) {
        if (options.rollbackPairs && options.rollbackPairs.length > 0) {
            await rollbackIncompletePairs(cache, options.repo, downloadedSet, options.rollbackPairs);
        }
        throw err;
    }

    return { downloadedFiles, totalBytes: completedBytes, cache };
}
