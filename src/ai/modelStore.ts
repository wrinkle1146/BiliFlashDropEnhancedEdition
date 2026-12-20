import {
    clearCacheByRepoPrefix,
    collectMatchedLocalFiles,
    FetchLike,
    isUsableCachedResponse,
    listRepoCachedFiles,
    LocalFileLike,
    LocalImportPlanItem,
    ModelCacheLike,
    ModelCacheStorageLike,
    readResponseByteLength,
    sanitizeTokenizerConfigText,
    streamDownloadFilesToCache,
    streamImportPlanToCache,
    TransferProgress,
} from "./cacheStore";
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
import { canonicalModelUrl, resolveHostChain } from "./urls";

export type {
    CacheKeyLike,
    FetchLike,
    LocalFileLike,
    ModelCacheLike,
    ModelCacheStorageLike,
    TransferProgress,
} from "./cacheStore";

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
export function matchLocalFileToRepoPath(
    file: Pick<LocalFileLike, "name" | "webkitRelativePath">
): string | null {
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

export async function inspectCachedModel(
    cacheStorage: ModelCacheStorageLike = caches,
    repo: string = DEFAULT_LOCAL_AI_REPO
): Promise<CachedModelStatus> {
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const presentFiles = await listRepoCachedFiles(cache, repo);

    let sharedBytes = 0;
    const validShared = new Set<string>();
    for (const f of SHARED_MODEL_FILES) {
        if (!presentFiles.has(f)) continue;
        const resp = await cache.match(canonicalModelUrl(repo, f));
        if (isUsableCachedResponse(resp)) {
            validShared.add(f);
            sharedBytes += await readResponseByteLength(resp);
        }
    }

    const missingShared = REQUIRED_SHARED_MODEL_FILES.filter((f) => !validShared.has(f));

    const installedVariants: ModelVariant[] = [];
    const variantBytes: Partial<Record<ModelVariant, number>> = {};
    let totalVariantBytes = 0;

    for (const variant of MODEL_VARIANT_ORDER) {
        const spec = MODEL_VARIANTS[variant];
        if (!presentFiles.has(spec.onnxFile) || !presentFiles.has(spec.dataFile)) continue;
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

    let postprocessConfig = DEFAULT_POSTPROCESS_CONFIG;
    if (validShared.has("postprocess.json")) {
        const resp = await cache.match(canonicalModelUrl(repo, "postprocess.json"));
        if (resp) {
            postprocessConfig = parsePostprocessConfig(await resp.text());
        }
    }

    const ready = missingShared.length === 0 && installedVariants.length > 0;
    const meta =
        installedVariants.length > 0 || validShared.size > 0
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
    const repo = options.repo ?? DEFAULT_LOCAL_AI_REPO;
    const matched = collectMatchedLocalFiles(options.files, matchLocalFileToRepoPath);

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
        throw new Error(
            `Unsupported model_type "${String(parsedConfig.model_type)}" (expected "modernbert").`
        );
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

    const plan: LocalImportPlanItem[] = [];
    for (const f of SHARED_MODEL_FILES) {
        const file = matched.get(f);
        if (f === "tokenizer_config.json" && file) {
            const sanitized = sanitizeTokenizerConfigText(await file.text());
            plan.push({
                path: f,
                overrideText: sanitized,
                size: new TextEncoder().encode(sanitized).byteLength,
            });
        } else if (f === "postprocess.json" && !file) {
            const fallback = JSON.stringify(DEFAULT_POSTPROCESS_CONFIG, null, 2);
            plan.push({
                path: f,
                overrideText: fallback,
                size: new TextEncoder().encode(fallback).byteLength,
            });
        } else if (file) {
            plan.push({ path: f, file, size: file.size });
        }
    }
    const rollbackPairs: Array<[string, string]> = [];
    for (const variant of completeVariants) {
        const spec = MODEL_VARIANTS[variant];
        const gFile = matched.get(spec.onnxFile)!;
        const dFile = matched.get(spec.dataFile)!;
        plan.push({ path: spec.onnxFile, file: gFile, size: gFile.size });
        plan.push({ path: spec.dataFile, file: dFile, size: dFile.size });
        rollbackPairs.push([spec.onnxFile, spec.dataFile]);
    }

    const { importedFiles, totalBytes, cache } = await streamImportPlanToCache({
        repo,
        plan,
        rollbackPairs,
        cacheStorage: options.cacheStorage,
        onProgress: options.onProgress,
        signal: options.signal,
    });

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

    const { downloadedFiles, totalBytes } = await streamDownloadFilesToCache({
        repo,
        files: filesToEnsure,
        sources,
        approxSizeFor: (path) => {
            if (path === spec.dataFile) return spec.approxBytes;
            if (path === "tokenizer.json") return 34_000_000;
            if (path === spec.onnxFile) return 750_000;
            return 4_000;
        },
        shouldForce: (path) =>
            path === spec.onnxFile || path === spec.dataFile ? forceVariant : forceShared,
        onMissingFile: (path) =>
            path === "postprocess.json"
                ? { body: JSON.stringify(DEFAULT_POSTPROCESS_CONFIG, null, 2) }
                : undefined,
        rollbackPairs: [[spec.onnxFile, spec.dataFile]],
        cacheStorage,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
        signal: options.signal,
    });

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

    return { downloadedFiles, totalBytes };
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

    return clearCacheByRepoPrefix(cache, repo);
}
