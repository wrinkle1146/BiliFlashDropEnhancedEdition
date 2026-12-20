import { tLocalAi } from "../ai/i18n";
import { filterNonOverlappingAiSpans } from "../ai/postprocess";
import { fetchSubtitleCuesForVideo } from "../ai/subtitleFetcher";
import {
    LocalAiDetectSuccess,
    LocalAiVideoState,
    SubtitleCue,
    WhisperModelId,
} from "../ai/types";
import { normalizeWhisperModelId } from "../ai/whisper/models";
import {
    checkVideoAiCache,
    detectCuesWithCurrentConfig,
    spansToLocalAiSegments,
} from "./aiMessaging";
import { removeWhisperConfirmBanner, tryBilibiliWhisperFallback } from "./whisperManager";
import { VideoRunGuard } from "./aiRunGuard";
import Config from "../config";
import {
    Category,
    CID,
    NewVideoID,
    SponsorHideType,
    SponsorSourceType,
    SponsorTime,
} from "../types";
import { logDebug } from "../utils/logger";
import { getCid, getVideo, getVideoID } from "../utils/video";
import { parseBvidAndCidFromVideoId } from "../utils/videoIdUtils";
import { getContentApp } from "./app";
import { CONTENT_EVENTS } from "./app/events";
import { contentState, syncContentStateStore } from "./state";

let stopActiveKeepalive: (() => void) | null = null;

function sendWhisperCancel(videoKey: string): void {
    const { bvId } = parseBvidAndCidFromVideoId(videoKey as NewVideoID);
    if (!bvId || !Config.config?.whisperEnabled) return;
    try {
        chrome.runtime?.sendMessage?.({ message: "whisperCancel", videoId: bvId });
    } catch {
        // Ignore if background channel is unavailable.
    }
}

const runGuard = new VideoRunGuard({
    getCurrentKey: () => getVideoID(),
    onCancel: (videoKey) => sendWhisperCancel(videoKey),
});

const LOCAL_AI_RE_EVALUATE_KEYS = [
    "localAiEnabled",
    "localAiTriggerMode",
    "localAiSensitivity",
    "localAiWindowOverlap",
    "localAiDevicePreference",
    "localAiPreferredVariant",
    "whisperEnabled",
    "whisperModelId",
    "whisperDevicePreference",
    "whisperLanguage",
    "bilibiliLongVideoThresholdSec",
] as const;

function getVisibleServerSponsorSegments(segments: readonly SponsorTime[] | null | undefined): SponsorTime[] {
    return (segments ?? []).filter(
        (s) =>
            s.source === SponsorSourceType.Server &&
            s.category === ("sponsor" as Category) &&
            s.hidden === SponsorHideType.Visible
    );
}

export function hasVisibleServerSponsorSegments(segments: readonly SponsorTime[] | null | undefined): boolean {
    return getVisibleServerSponsorSegments(segments).length > 0;
}

function isLocalAiCompiled(): boolean {
    return typeof __BSB_LOCAL_AI_SUPPORTED__ !== "undefined" ? __BSB_LOCAL_AI_SUPPORTED__ : false;
}

function publishInfoUpdated(): void {
    try {
        chrome.runtime.sendMessage({
            message: "infoUpdated",
            found: contentState.sponsorDataFound,
            status: contentState.lastResponseStatus,
            sponsorTimes: contentState.sponsorTimes,
            portVideo: contentState.portVideo,
            time: getVideo()?.currentTime ?? 0,
            localAiState: contentState.localAiState,
        });
    } catch {
        // Ignore if popup/background channel is unavailable.
    }
}

function clearStaleLocalAiSegments(videoID: NewVideoID): void {
    const current = contentState.sponsorTimes ?? [];
    const remaining = current.filter((s) => s.source !== SponsorSourceType.LocalAI);
    if (remaining.length === current.length) return;
    contentState.sponsorTimes = remaining;
    contentState.sponsorDataFound = remaining.some((s) => s.source !== SponsorSourceType.LocalAI);
    syncContentStateStore("localAiManager.clearStale");
    getContentApp().bus.emit(
        CONTENT_EVENTS.SEGMENTS_LOADED,
        {
            sponsorTimes: contentState.sponsorTimes,
            status: contentState.lastResponseStatus || 200,
            videoID,
        },
        { source: "localAiManager" }
    );
}

function setLocalAiState(next: LocalAiVideoState): void {
    contentState.localAiState = next;
    publishInfoUpdated();
}

export function resetLocalAiState(): void {
    runGuard.cancel();
    removeWhisperConfirmBanner();
    if (stopActiveKeepalive) {
        stopActiveKeepalive();
        stopActiveKeepalive = null;
    }
    contentState.localAiState = { status: "idle" };
}

export function updateLocalAiProgress(params: {
    videoID: string;
    cid?: string;
    done: number;
    total: number;
}): void {
    const currentVideoID = getVideoID();
    if (currentVideoID !== params.videoID) return;
    if (params.cid) {
        const currentCid =
            parseBvidAndCidFromVideoId(currentVideoID).cid ||
            (typeof getCid === "function" ? getCid() : null);
        if (currentCid && currentCid !== params.cid) return;
    }
    const status = contentState.localAiState.status;
    if (status !== "inferring" && status !== "resuming") return;
    setLocalAiState({
        ...contentState.localAiState,
        progress: { done: params.done, total: params.total },
    });
}

export function updateWhisperProgress(params: {
    videoId: string;
    cid?: string;
    done: number;
    total: number;
}): void {
    const currentVideoID = getVideoID();
    if (!currentVideoID) return;
    const { bvId, cid } = parseBvidAndCidFromVideoId(currentVideoID);
    if (bvId !== params.videoId) return;
    if (params.cid) {
        const currentCid = cid || (typeof getCid === "function" ? getCid() : null);
        if (currentCid && currentCid !== params.cid) return;
    }
    if (contentState.localAiState.status !== "transcribing") return;
    setLocalAiState({
        ...contentState.localAiState,
        progress: { done: params.done, total: params.total },
    });
}

function handleLocalAiConfigChanged(changes: Record<string, chrome.storage.StorageChange>): void {
    if (!LOCAL_AI_RE_EVALUATE_KEYS.some((key) => key in changes)) return;
    const videoID = getVideoID();
    if (!videoID) return;
    const { cid } = parseBvidAndCidFromVideoId(videoID);
    const effectiveCid = (cid || (typeof getCid === "function" ? getCid() : "") || "") as CID;

    if (!Config.config.localAiEnabled) {
        resetLocalAiState();
        clearStaleLocalAiSegments(videoID);
        setLocalAiState({ status: "disabled" });
        if (changes.localAiEnabled?.oldValue === true && Config.config.localAiTriggerMode === "offlineOnly") {
            void getContentApp().commands.execute("segments/lookup", {});
        }
        return;
    }

    if (changes.localAiTriggerMode?.oldValue === "offlineOnly" && Config.config.localAiTriggerMode !== "offlineOnly") {
        void getContentApp().commands.execute("segments/lookup", {});
        return;
    }

    if (
        tryOfflineOnlyLocalAiLookup({
            videoID,
            cid: effectiveCid,
            keepOldSubmissions: true,
            ignoreCache: false,
            emitLoaded: () => {
                getContentApp().bus.emit(
                    CONTENT_EVENTS.SEGMENTS_LOADED,
                    {
                        sponsorTimes: contentState.sponsorTimes,
                        status: contentState.lastResponseStatus || 200,
                        videoID,
                    },
                    { source: "localAiManager.offlineOnly" }
                );
            },
        })
    ) {
        return;
    }

    const serverFailed =
        contentState.lastResponseStatus !== 200 && contentState.lastResponseStatus !== 404;
    void triggerLocalAiDetection({
        videoID,
        cid: effectiveCid,
        hasServerSponsorSegments: hasVisibleServerSponsorSegments(contentState.sponsorTimes),
        serverFailed,
        ignoreCache: false,
        forceRedetect: false,
        allowPreempt: true,
    });
}

export function registerLocalAiManager(): void {
    const app = getContentApp();
    app.commands.register("localAi/redetect", () => {
        const videoID = getVideoID();
        if (!videoID) return;
        const { cid } = parseBvidAndCidFromVideoId(videoID);
        void triggerLocalAiDetection({
            videoID,
            cid,
            hasServerSponsorSegments: false,
            serverFailed: false,
            ignoreCache: true,
            forceRedetect: true,
        });
    });
    app.bus.on(CONTENT_EVENTS.CONFIG_CHANGED, ({ changes }) => {
        handleLocalAiConfigChanged(changes);
    });
}

export function tryOfflineOnlyLocalAiLookup(params: {
    videoID: NewVideoID;
    cid: CID;
    keepOldSubmissions: boolean;
    ignoreCache: boolean;
    emitLoaded: () => void;
}): boolean {
    if (!(Config.config.localAiEnabled && Config.config.localAiTriggerMode === "offlineOnly")) {
        return false;
    }
    const preservedLocal = (contentState.sponsorTimes ?? []).filter(
        (s) =>
            s.source === SponsorSourceType.Local ||
            (params.keepOldSubmissions && !params.ignoreCache && s.source === SponsorSourceType.LocalAI)
    );
    contentState.lastResponseStatus = 200;
    contentState.rawSegments = [];
    contentState.sponsorTimes = preservedLocal;
    contentState.sponsorDataFound = preservedLocal.some((s) => s.source !== SponsorSourceType.LocalAI);
    params.emitLoaded();
    void triggerLocalAiDetection({
        videoID: params.videoID,
        cid: params.cid,
        hasServerSponsorSegments: false,
        serverFailed: false,
        ignoreCache: params.ignoreCache,
        forceRedetect: false,
    });
    return true;
}

export function prepareLocalAiOnServerMiss(params: {
    status: number;
    keepOldSubmissions: boolean;
    ignoreCache: boolean;
}): void {
    if (!Config.config.localAiEnabled || params.status !== 404) return;
    const preserved = (contentState.sponsorTimes ?? []).filter(
        (s) =>
            (params.keepOldSubmissions && s.source === SponsorSourceType.Local) ||
            (params.keepOldSubmissions && !params.ignoreCache && s.source === SponsorSourceType.LocalAI)
    );
    contentState.rawSegments = [];
    contentState.sponsorTimes = preserved;
    contentState.sponsorDataFound = preserved.some((s) => s.source !== SponsorSourceType.LocalAI);
}

export function triggerLocalAiAfterServerLookup(params: {
    videoID: NewVideoID;
    cid: CID;
    status: number;
    ignoreCache: boolean;
}): void {
    if (!Config.config.localAiEnabled || params.videoID !== getVideoID()) return;
    const serverFailed = params.status !== 200 && params.status !== 404;
    void triggerLocalAiDetection({
        videoID: params.videoID,
        cid: params.cid,
        hasServerSponsorSegments: hasVisibleServerSponsorSegments(contentState.sponsorTimes),
        serverFailed,
        ignoreCache: params.ignoreCache,
        forceRedetect: false,
    });
}

function applyLocalAiDetectResult(params: {
    videoID: NewVideoID;
    bvId: string;
    effectiveCid: CID;
    triggerMode: string;
    subtitleSource: "bili_cc" | "ai_zh" | "whisper";
    whisperCached: boolean;
    whisperModelId?: WhisperModelId;
    result: LocalAiDetectSuccess;
}): void {
    const {
        videoID,
        bvId,
        effectiveCid,
        triggerMode,
        subtitleSource,
        whisperCached,
        whisperModelId,
        result,
    } = params;

    // In `always` mode, suppress AI spans that overlap >=50% with verified server sponsor segments.
    const serverSponsorRanges: Array<[number, number]> = getVisibleServerSponsorSegments(contentState.sponsorTimes)
        .filter((s) => s.segment.length === 2)
        .map((s) => [s.segment[0], s.segment[1]]);

    const keptSpans =
        triggerMode === "always"
            ? filterNonOverlappingAiSpans(result.spans, serverSponsorRanges, 0.5)
            : result.spans;

    // Fresh detection / explicit user re-detect intentionally creates clean segments without
    // carrying over prior per-segment manual dismissals.
    const aiSegments = spansToLocalAiSegments({
        cid: effectiveCid,
        uuidPrefix: `local-ai-${bvId}-${effectiveCid}`,
        spans: keptSpans,
    });

    // Replace previous LocalAI segments for this video while keeping server/local/danmaku segments intact.
    const existingNonAi = (contentState.sponsorTimes ?? []).filter((s) => s.source !== SponsorSourceType.LocalAI);
    const merged = existingNonAi.concat(aiSegments);

    contentState.sponsorTimes = merged;
    contentState.sponsorDataFound = merged.some((s) => s.source !== SponsorSourceType.LocalAI);
    if (!contentState.lastResponseStatus) {
        contentState.lastResponseStatus = 200;
    }
    contentState.localAiState = {
        status: "done",
        subtitleSource,
        whisperCached,
        whisperModelId,
        spanCount: aiSegments.length,
        latencyMs: result.latencyMs,
        device: result.device,
        actualDevice: result.actualDevice ?? result.device,
        variant: result.variant,
        cached: Boolean(result.cached),
    };

    syncContentStateStore("localAiManager.detected");
    getContentApp().bus.emit(
        CONTENT_EVENTS.SEGMENTS_LOADED,
        {
            sponsorTimes: contentState.sponsorTimes,
            status: contentState.lastResponseStatus,
            videoID,
        },
        { source: "localAiManager" }
    );
    publishInfoUpdated();
}

export interface TriggerLocalAiOptions {
    videoID: NewVideoID;
    cid: CID;
    hasServerSponsorSegments: boolean;
    serverFailed: boolean;
    ignoreCache?: boolean;
    /** Explicit manual re-detect from popup (`[AI 重测]`); bypasses `fallback` skip gate. */
    forceRedetect?: boolean;
    /** Bypass Bilibili long-video Whisper confirmation banner (set after user clicks confirm). */
    bypassWhisperConfirm?: boolean;
    /** Preempt an active in-flight run (used only when settings change). */
    allowPreempt?: boolean;
}

export async function triggerLocalAiDetection(options: TriggerLocalAiOptions): Promise<void> {
    if (!Config.config.localAiEnabled) {
        runGuard.cancel();
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "disabled" });
        return;
    }

    if (!isLocalAiCompiled()) {
        runGuard.cancel();
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "unavailable" });
        return;
    }

    const triggerMode = Config.config.localAiTriggerMode;
    if (
        !options.forceRedetect &&
        triggerMode === "fallback" &&
        options.hasServerSponsorSegments &&
        !options.serverFailed
    ) {
        runGuard.cancel();
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "skipped-has-server" });
        return;
    }

    const { bvId, cid } = parseBvidAndCidFromVideoId(options.videoID);
    const effectiveCid = (options.cid || cid) as CID;
    if (!bvId || !effectiveCid) {
        runGuard.cancel();
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "no-subtitle" });
        return;
    }

    // Scheme A: ignore duplicate auto/manual triggers while the same video is already running.
    const lease = runGuard.begin(options.videoID, { allowPreempt: options.allowPreempt });
    if (!lease) {
        return;
    }
    const isStale = lease.isStale;

    try {
        await executeLocalAiPipeline({
            options,
            bvId,
            effectiveCid,
            triggerMode,
            isStale,
        });
    } finally {
        lease.finish();
    }
}

async function executeLocalAiPipeline(params: {
    options: TriggerLocalAiOptions;
    bvId: string;
    effectiveCid: CID;
    triggerMode: string;
    isStale: () => boolean;
}): Promise<void> {
    const { options, bvId, effectiveCid, triggerMode, isStale } = params;

    setLocalAiState({ status: "fetching-subtitle" });
    const subOutcome = await fetchSubtitleCuesForVideo(bvId, String(effectiveCid));
    if (isStale()) return;

    let cues: SubtitleCue[];
    let subtitleSource: "bili_cc" | "ai_zh" | "whisper";
    let whisperCached = false;
    let whisperModelId: WhisperModelId | undefined;

    if (subOutcome.status === "ok") {
        cues = subOutcome.cues;
        subtitleSource = subOutcome.source;
    } else if (
        (subOutcome.status === "no-subtitle" || subOutcome.status === "login-required") &&
        Config.config.whisperEnabled
    ) {
        // Bypass long-video confirmation / suppression and audio capture when either
        // mmBERT detection result or Whisper transcript is already cached.
        let resolvedFromCache = false;
        if (!options.ignoreCache) {
            const configuredModelId = normalizeWhisperModelId(Config.config.whisperModelId);
            const cached = await checkVideoAiCache({
                videoID: options.videoID,
                whisperVideoId: bvId,
                cid: String(effectiveCid),
            });
            if (isStale()) return;

            if (cached.detect) {
                removeWhisperConfirmBanner();
                applyLocalAiDetectResult({
                    videoID: options.videoID,
                    bvId,
                    effectiveCid,
                    triggerMode,
                    subtitleSource: "whisper",
                    whisperCached: Boolean(cached.whisper),
                    whisperModelId: cached.whisper?.modelId ?? configuredModelId,
                    result: cached.detect,
                });
                return;
            }
            if (cached.whisper && cached.whisper.cues.length > 0) {
                removeWhisperConfirmBanner();
                cues = cached.whisper.cues;
                subtitleSource = "whisper";
                whisperCached = true;
                whisperModelId = cached.whisper.modelId;
                resolvedFromCache = true;
            }
        }

        if (!resolvedFromCache) {
            const whisperOutcome = await tryBilibiliWhisperFallback({
                bvid: bvId,
                cid: String(effectiveCid),
                ignoreCache: Boolean(options.ignoreCache),
                bypassConfirm: Boolean(options.bypassWhisperConfirm || options.forceRedetect),
                isStale,
                onTranscribing: (modelId) => {
                    if (isStale()) return;
                    setLocalAiState({
                        status: "transcribing",
                        subtitleSource: "whisper",
                        whisperModelId: modelId,
                    });
                },
                onUserConfirmed: () => {
                    void triggerLocalAiDetection({
                        ...options,
                        bypassWhisperConfirm: true,
                    });
                },
                onUserDismissed: () => {
                    if (isStale()) return;
                    clearStaleLocalAiSegments(options.videoID);
                    setLocalAiState({ status: "no-subtitle" });
                },
            });
            if (isStale()) {
                removeWhisperConfirmBanner();
                return;
            }

            if (whisperOutcome.status === "waiting-confirm") {
                setLocalAiState({
                    status: "waiting-confirm",
                    subtitleSource: "whisper",
                    whisperModelId: whisperOutcome.modelId,
                    whisperEstimatedSec: whisperOutcome.estimatedSec,
                });
                return;
            }
            if (whisperOutcome.status !== "ok") {
                clearStaleLocalAiSegments(options.videoID);
                setLocalAiState({
                    status:
                        whisperOutcome.status === "model-missing"
                            ? "model-missing"
                            : whisperOutcome.status === "error"
                                ? "error"
                                : "no-subtitle",
                    subtitleSource: "whisper",
                    errorMessage:
                        whisperOutcome.status === "model-missing" || whisperOutcome.status === "error"
                            ? whisperOutcome.message
                            : undefined,
                });
                return;
            }
            cues = whisperOutcome.cues;
            subtitleSource = "whisper";
            whisperCached = whisperOutcome.cached;
            whisperModelId = whisperOutcome.modelId;
        }
    } else {
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({
            status: subOutcome.status === "login-required"
                ? "login-required"
                : subOutcome.status === "error"
                    ? "error"
                    : "no-subtitle",
            errorMessage: subOutcome.message,
        });
        return;
    }

    setLocalAiState({
        status: "inferring",
        subtitleSource,
        whisperCached,
        whisperModelId,
    });

    const result = await detectCuesWithCurrentConfig({
        videoID: options.videoID,
        cid: String(effectiveCid),
        cues,
        ignoreCache: Boolean(options.ignoreCache),
        isStale,
        onKeepalive: (stop) => {
            stopActiveKeepalive = stop;
        },
        onResuming: () => {
            setLocalAiState({
                status: "resuming",
                subtitleSource,
                whisperCached,
                whisperModelId,
                progress: contentState.localAiState.progress,
            });
        },
    });

    if (isStale()) return;

    if (result.ok === false) {
        clearStaleLocalAiSegments(options.videoID);
        const mappedStatus =
            result.code === "model-missing"
                ? "model-missing"
                : result.code === "incompatible-variant"
                    ? "incompatible-variant"
                    : result.code === "wasm-disabled" ||
                        result.code === "unsupported-browser" ||
                        result.code === "backend-mismatch"
                        ? "unavailable"
                        : "error";
        setLocalAiState({
            status: mappedStatus,
            subtitleSource,
            whisperCached,
            whisperModelId,
            errorMessage:
                result.code === "host-evicted"
                    ? tLocalAi("statusHostEvicted")
                    : result.message,
        });
        logDebug(`[LocalAI] detection failed (${result.code}): ${result.message}`);
        return;
    }

    applyLocalAiDetectResult({
        videoID: options.videoID,
        bvId,
        effectiveCid,
        triggerMode,
        subtitleSource,
        whisperCached,
        whisperModelId,
        result,
    });
}
