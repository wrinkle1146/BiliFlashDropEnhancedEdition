import Config from "../config";
import { ConfigAwareCacheWrapper } from "../requests/background/backgroundCache";
import { PersistentTTLCache } from "../requests/apiCache";
import { LocalAiDetectCoordinator } from "./detectCoordinator";
import { localAiEngine } from "./engine";
import { clearAllLocalAiJobs } from "./job";
import { LocalAiKeepaliveTracker } from "./keepalive";
import { LOCAL_AI_SELF_TEST_CUES } from "./offscreen/protocol";
import { normalizeWindowOverlap } from "./postprocess";
import {
    DEFAULT_LOCAL_AI_REPO,
    LocalAiDetectSuccess,
    LocalAiDevice,
    LocalAiDevicePreference,
    LocalAiSensitivity,
    ModelVariant,
    SubtitleCue,
} from "./types";
import {
    WHISPER_CACHE_DEFAULT_MAX_ENTRIES,
    WHISPER_CACHE_DEFAULT_MAX_SIZE_BYTES,
    WHISPER_CACHE_MAX_STORAGE_TTL_MS,
    WHISPER_CACHE_STORAGE_KEY,
    WhisperCacheEntry,
    WhisperResultCache,
} from "./whisper/cache";
import { syncDouyinContentScripts } from "./whisper/douyinScripting";
import { WhisperTranscribeCoordinator } from "./whisper/handler";
import { normalizeWhisperModelId } from "./whisper/models";

const HOUR_MS = 60 * 60 * 1000;
const LOCAL_AI_RESULT_CACHE_KEY = "local_ai_results";

const rawLocalAiResultCache = new PersistentTTLCache<string, LocalAiDetectSuccess>(
    LOCAL_AI_RESULT_CACHE_KEY,
    24 * HOUR_MS,
    500,
    256 * 1024
);
export const localAiResultCache = new ConfigAwareCacheWrapper(rawLocalAiResultCache);

const localAiKeepalive = new LocalAiKeepaliveTracker();

const localAiDetectCoordinator = new LocalAiDetectCoordinator({
    runDetect: (params) => localAiEngine.detect(params),
    resultCache: localAiResultCache,
    clearJobs: () => clearAllLocalAiJobs(),
    disposeEngine: () => localAiEngine.disposeAndClose(),
    publishProgress: (tabId, payload) => {
        if (typeof chrome.tabs?.sendMessage !== "function") return;
        chrome.tabs.sendMessage(
            tabId,
            {
                message: "localAiProgress",
                videoID: payload.videoID,
                cid: payload.cid,
                done: payload.done,
                total: payload.total,
            },
            () => {
                void chrome.runtime?.lastError;
            }
        );
    },
});

const rawWhisperResultCache = new PersistentTTLCache<string, WhisperCacheEntry>(
    WHISPER_CACHE_STORAGE_KEY,
    WHISPER_CACHE_MAX_STORAGE_TTL_MS,
    WHISPER_CACHE_DEFAULT_MAX_ENTRIES,
    WHISPER_CACHE_DEFAULT_MAX_SIZE_BYTES
);
const whisperResultCache = new WhisperResultCache(
    new ConfigAwareCacheWrapper(rawWhisperResultCache),
    () => Config.config.whisperCacheTTLHours ?? 168
);

const whisperCoordinator = new WhisperTranscribeCoordinator({
    runTranscribe: (params) => localAiEngine.transcribe(params),
    resultCache: whisperResultCache,
    disposeEngine: () => localAiEngine.disposeAndClose(),
});

// Keep dynamically registered Douyin content scripts aligned with persisted config on SW startup.
if (typeof Config?.isReady === "function" && typeof chrome !== "undefined" && (chrome as unknown as { scripting?: unknown }).scripting) {
    Config.configSyncListeners.push(() => {
        void syncDouyinContentScripts(Boolean(Config.config.douyinEnabled));
    });
}

function respondTrackedLocalAi<T>(
    callback: (response: unknown) => void,
    fn: () => Promise<T>,
    onError: (message: string) => unknown
): true {
    localAiKeepalive
        .track(fn)
        .then(callback)
        .catch((error: Error) => callback(onError(error?.message || String(error))));
    return true;
}

function resolveInferenceOptions(request: Record<string, unknown>) {
    return {
        sensitivity: (request.sensitivity || Config.config.localAiSensitivity) as LocalAiSensitivity,
        windowOverlap: normalizeWindowOverlap(request.windowOverlap ?? Config.config.localAiWindowOverlap),
        devicePreference: (request.devicePreference || Config.config.localAiDevicePreference) as LocalAiDevicePreference,
        preferredVariant: (request.preferredVariant || Config.config.localAiPreferredVariant) as ModelVariant | "auto",
        repo: DEFAULT_LOCAL_AI_REPO,
    };
}

export function attachLocalAiKeepalivePort(port: chrome.runtime.Port): void {
    localAiKeepalive.attachPort(port);
}

export async function clearLocalAiCache(): Promise<void> {
    await Promise.all([
        localAiDetectCoordinator.onCacheCleared(),
        whisperCoordinator.onCacheCleared(),
    ]);
}

export function handleLocalAiMessage(
    request: Record<string, unknown>,
    sender: chrome.runtime.MessageSender,
    callback: (response: unknown) => void
): boolean | undefined {
    switch (request.message) {
        case "localAiDetect":
            return respondTrackedLocalAi(
                callback,
                () =>
                    localAiDetectCoordinator.detect({
                        videoID: String(request.videoID || ""),
                        cid: String(request.cid || ""),
                        cues: Array.isArray(request.cues) ? (request.cues as SubtitleCue[]) : [],
                        ...resolveInferenceOptions(request),
                        ignoreCache: Boolean(request.ignoreCache),
                        isAutoResume: Boolean(request.isAutoResume),
                        tabId: sender?.tab?.id,
                    }),
                (message) => ({ ok: false, code: "worker-error", message })
            );

        case "localAiProbe":
            localAiEngine
                .probe(DEFAULT_LOCAL_AI_REPO)
                .then(callback)
                .catch((error: Error) => callback({ ok: false, message: error?.message || String(error) }));
            return true;

        case "localAiSelfTest":
            return respondTrackedLocalAi(
                callback,
                () =>
                    localAiEngine.detect({
                        cues: [...LOCAL_AI_SELF_TEST_CUES],
                        ...resolveInferenceOptions(request),
                    }),
                (message) => ({ ok: false, code: "worker-error", message })
            );

        case "localAiBenchmark":
            return respondTrackedLocalAi(
                callback,
                () =>
                    localAiEngine.benchmark({
                        variant: request.variant as ModelVariant,
                        device: request.device as LocalAiDevice,
                        sensitivity: (request.sensitivity || Config.config.localAiSensitivity) as LocalAiSensitivity,
                        repo: DEFAULT_LOCAL_AI_REPO,
                    }),
                (error) => ({
                    key: `${String(request.variant)}:${String(request.device)}`,
                    ok: false,
                    variant: request.variant,
                    device: request.device,
                    threads: 1,
                    error,
                })
            );

        case "localAiInvalidate":
            Promise.all([
                localAiDetectCoordinator.invalidate(),
                whisperCoordinator.invalidate(),
            ])
                .then(() => callback({ ok: true }))
                .catch((error: Error) => callback({ ok: false, error: error?.message || String(error) }));
            return true;

        case "whisperTranscribe":
            return respondTrackedLocalAi(
                callback,
                () =>
                    whisperCoordinator.transcribe({
                        videoId: String(request.videoId || request.videoID || ""),
                        cid: String(request.cid || ""),
                        audioUrls: Array.isArray(request.audioUrls) ? (request.audioUrls as string[]) : undefined,
                        audioBase64: typeof request.audioBase64 === "string" ? request.audioBase64 : undefined,
                        modelId: normalizeWhisperModelId(request.modelId ?? Config.config.whisperModelId),
                        devicePreference: (request.devicePreference ||
                            Config.config.whisperDevicePreference ||
                            "auto") as LocalAiDevicePreference,
                        language: String(request.language || Config.config.whisperLanguage || "zh"),
                        ignoreCache: Boolean(request.ignoreCache),
                        maxNewTokens: typeof request.maxNewTokens === "number" ? request.maxNewTokens : undefined,
                        chunkLengthSec: typeof request.chunkLengthSec === "number" ? request.chunkLengthSec : undefined,
                        strideLengthSec: typeof request.strideLengthSec === "number" ? request.strideLengthSec : undefined,
                    }),
                (message) => ({ ok: false, code: "worker-error", message })
            );

        case "whisperCancel":
            whisperCoordinator.cancelVideo(String(request.videoId || request.awemeId || ""));
            callback({ ok: true });
            return false;

        case "whisperClearCache":
            whisperCoordinator
                .onCacheCleared()
                .then(() => callback({ ok: true }))
                .catch((error: Error) => callback({ ok: false, error: error?.message || String(error) }));
            return true;

        case "whisperSyncDouyinScripts":
            syncDouyinContentScripts(Boolean(request.enabled))
                .then(callback)
                .catch((error: Error) => callback({ ok: false, reason: error?.message || String(error) }));
            return true;

        default:
            return undefined;
    }
}
