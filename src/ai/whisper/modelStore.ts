import {
    clearCacheByRepoPrefix,
    collectMatchedLocalFiles,
    FetchLike,
    isUsableCachedResponse,
    listRepoCachedFiles,
    LocalFileLike,
    LocalImportPlanItem,
    ModelCacheStorageLike,
    readResponseByteLength,
    sanitizeTokenizerConfigText,
    streamDownloadFilesToCache,
    streamImportPlanToCache,
    TransferProgress,
} from "../cacheStore";
import { LocalAiDevice, TRANSFORMERS_CACHE_NAME } from "../types";
import { canonicalModelUrl, resolveWhisperHostChain, WhisperModelHost } from "../urls";
import {
    getWhisperModelSpec,
    getWhisperOnnxFilesForDevice,
    WHISPER_MODEL_ORDER,
} from "./models";
import type { CachedWhisperModelStatus, WhisperModelId } from "./types";

export interface LocalWhisperImportResult {
    readonly importedFiles: string[];
    readonly installedDevices: LocalAiDevice[];
    readonly totalBytes: number;
}

const OPTIONAL_EXTRA_SHARED_FILES = new Set<string>([
    "added_tokens.json",
    "merges.txt",
    "normalizer.json",
    "quantize_config.json",
    "vocab.json",
]);

/**
 * Map a user-selected local Whisper file (from `<input webkitdirectory>` or `<input multiple>`)
 * to its canonical relative path inside the target Whisper model repo.
 */
export function matchLocalWhisperFileToRepoPath(
    file: Pick<LocalFileLike, "name" | "webkitRelativePath">,
    modelId: WhisperModelId
): string | null {
    const spec = getWhisperModelSpec(modelId);
    const rawRel = (file.webkitRelativePath || file.name || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const segments = rawRel.split("/").filter(Boolean);
    if (segments.length === 0) return null;
    const base = segments[segments.length - 1];

    if (spec.sharedFiles.includes(base) || OPTIONAL_EXTRA_SHARED_FILES.has(base)) {
        return base;
    }

    const onnxCandidates = [
        spec.encoderFp16File,
        spec.decoderQ4File,
        spec.encoderQ8File,
        spec.decoderQ8File,
    ].filter((f): f is string => Boolean(f));

    for (const relPath of onnxCandidates) {
        if (base === relPath.split("/").pop()) {
            return relPath;
        }
    }

    return null;
}

export async function inspectCachedWhisperModel(
    cacheStorage: ModelCacheStorageLike = caches,
    modelId: WhisperModelId
): Promise<CachedWhisperModelStatus> {
    const spec = getWhisperModelSpec(modelId);
    const cache = await cacheStorage.open(TRANSFORMERS_CACHE_NAME);
    const presentFiles = await listRepoCachedFiles(cache, spec.id);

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

/**
 * Stream-import user-selected local Whisper model files (folder or multi-file picker)
 * into Cache Storage under canonical URLs, matching mmBERT's local import flow.
 */
export async function importLocalWhisperFilesToCache(options: {
    modelId: WhisperModelId;
    files: Iterable<LocalFileLike>;
    cacheStorage?: ModelCacheStorageLike;
    onProgress?: (progress: TransferProgress) => void;
    signal?: AbortSignal;
}): Promise<LocalWhisperImportResult> {
    const spec = getWhisperModelSpec(options.modelId);
    const matched = collectMatchedLocalFiles(options.files, (f) =>
        matchLocalWhisperFileToRepoPath(f, spec.id)
    );

    const missingRequired = spec.requiredSharedFiles.filter((f) => !matched.has(f));
    if (missingRequired.length > 0) {
        throw new Error(`Missing required Whisper model files: ${missingRequired.join(", ")}`);
    }

    // Validate config.json before writing large ONNX weights into Cache Storage.
    const configText = await matched.get("config.json")!.text();
    let parsedConfig: Record<string, unknown>;
    try {
        parsedConfig = JSON.parse(configText) as Record<string, unknown>;
    } catch {
        throw new Error("config.json is not valid JSON.");
    }
    const modelType = typeof parsedConfig.model_type === "string" ? parsedConfig.model_type : "";
    const architectures = Array.isArray(parsedConfig.architectures) ? parsedConfig.architectures : [];
    const looksLikeWhisper =
        modelType === "whisper" ||
        architectures.some((a) => typeof a === "string" && a.toLowerCase().includes("whisper"));
    if (!looksLikeWhisper) {
        throw new Error(
            `Unsupported model_type "${modelType || "unknown"}" (expected "whisper").`
        );
    }

    const completeDevices: LocalAiDevice[] = [];
    const incompleteMessages: string[] = [];
    for (const device of spec.supportedDevices) {
        const pair = getWhisperOnnxFilesForDevice(spec.id, device);
        if (!pair) continue;
        const [encFile, decFile] = pair;
        const hasEnc = matched.has(encFile);
        const hasDec = matched.has(decFile);
        if (hasEnc && hasDec) {
            completeDevices.push(device);
        } else if (hasEnc && !hasDec) {
            incompleteMessages.push(`${encFile} is missing paired ${decFile}`);
        } else if (!hasEnc && hasDec) {
            incompleteMessages.push(`${decFile} is missing paired ${encFile}`);
        }
    }

    if (completeDevices.length === 0) {
        const detail = incompleteMessages.length > 0 ? ` (${incompleteMessages.join("; ")})` : "";
        throw new Error(`No complete Whisper ONNX encoder/decoder pair found${detail}.`);
    }

    const plan: LocalImportPlanItem[] = [];
    for (const path of spec.sharedFiles) {
        const file = matched.get(path);
        if (!file) continue;
        if (path === "tokenizer_config.json") {
            const sanitized = sanitizeTokenizerConfigText(await file.text());
            plan.push({
                path,
                overrideText: sanitized,
                size: new TextEncoder().encode(sanitized).byteLength,
            });
        } else {
            plan.push({ path, file, size: file.size });
        }
    }
    const rollbackPairs: Array<[string, string]> = [];
    for (const device of completeDevices) {
        const [encFile, decFile] = getWhisperOnnxFilesForDevice(spec.id, device)!;
        const eFile = matched.get(encFile)!;
        const dFile = matched.get(decFile)!;
        plan.push({ path: encFile, file: eFile, size: eFile.size });
        plan.push({ path: decFile, file: dFile, size: dFile.size });
        rollbackPairs.push([encFile, decFile]);
    }

    const { importedFiles, totalBytes } = await streamImportPlanToCache({
        repo: spec.id,
        plan,
        rollbackPairs,
        cacheStorage: options.cacheStorage,
        onProgress: options.onProgress,
        signal: options.signal,
    });

    return {
        importedFiles,
        installedDevices: completeDevices,
        totalBytes,
    };
}

export async function downloadWhisperModelToCache(options: {
    modelId: WhisperModelId;
    device: LocalAiDevice;
    host: WhisperModelHost;
    modelScopeRepo?: string;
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

    const filesToEnsure = [...spec.sharedFiles, onnxPair[0], onnxPair[1]];
    const requiredSet = new Set<string>([...spec.requiredSharedFiles, onnxPair[0], onnxPair[1]]);
    const sources = resolveWhisperHostChain({
        host: options.host,
        canonicalRepo: spec.id,
        modelScopeRepo: options.modelScopeRepo,
        customHostUrl: options.customHostUrl,
    });

    const deviceTotalBytes = options.device === "webgpu" ? spec.webgpuBytes : spec.wasmBytes;

    const { downloadedFiles, totalBytes } = await streamDownloadFilesToCache({
        repo: spec.id,
        files: filesToEnsure,
        sources,
        approxSizeFor: (path) => {
            if (path === onnxPair[0]) return Math.round(deviceTotalBytes * 0.45);
            if (path === onnxPair[1]) return Math.round(deviceTotalBytes * 0.55);
            if (path === "tokenizer.json") return 2_500_000;
            return 10_000;
        },
        shouldForce: () => Boolean(options.force),
        onMissingFile: (path) => (requiredSet.has(path) ? undefined : null),
        rollbackPairs: [onnxPair],
        rejectHtml: true,
        cacheStorage: options.cacheStorage,
        fetchImpl: options.fetchImpl,
        onProgress: options.onProgress,
        signal: options.signal,
    });

    return { downloadedFiles, totalBytes };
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

    return clearCacheByRepoPrefix(cache, options.modelId);
}
