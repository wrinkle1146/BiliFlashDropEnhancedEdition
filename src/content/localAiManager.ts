import { tLocalAi } from "../ai/i18n";
import {
    isEphemeralLocalAiHost,
    LocalAiKeepaliveSession,
    startLocalAiKeepaliveSession,
} from "../ai/keepalive";
import { filterNonOverlappingAiSpans } from "../ai/postprocess";
import { fetchSubtitleCuesForVideo } from "../ai/subtitleFetcher";
import {
    DEFAULT_LOCAL_AI_REPO,
    LocalAiDetectResult,
    LocalAiVideoState,
    SubtitleCue,
    WhisperModelId,
} from "../ai/types";
import { removeWhisperConfirmBanner, tryBilibiliWhisperFallback } from "./whisperManager";
import Config from "../config";
import {
    ActionType,
    Category,
    CID,
    NewVideoID,
    SegmentUUID,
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

let runSeq = 0;
let stopActiveKeepalive: (() => void) | null = null;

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
    runSeq += 1;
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

const CHANNEL_DISCONNECT_PATTERNS = [
    "message port closed before a response was received",
    "message channel closed before a response was received",
    "message manager disconnected",
    "receiving end does not exist",
];

function isChannelDisconnectError(message: string | undefined): boolean {
    if (!message) return false;
    const lower = message.toLowerCase();
    return CHANNEL_DISCONNECT_PATTERNS.some((pattern) => lower.includes(pattern));
}

function sendDetectMessage(
    payload: Record<string, unknown>,
    keepalive?: LocalAiKeepaliveSession
): Promise<LocalAiDetectResult> {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                const err = chrome.runtime.lastError;
                if (err || !response) {
                    const disconnected =
                        isEphemeralLocalAiHost() &&
                        (Boolean(keepalive?.wasDisconnected()) ||
                            isChannelDisconnectError(err?.message) ||
                            (!err && !response));
                    resolve({
                        ok: false,
                        code: disconnected ? "host-evicted" : "worker-error",
                        message: err?.message || "No response from background AI worker.",
                    });
                    return;
                }
                resolve(response as LocalAiDetectResult);
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const disconnected =
                isEphemeralLocalAiHost() &&
                (Boolean(keepalive?.wasDisconnected()) || isChannelDisconnectError(message));
            resolve({
                ok: false,
                code: disconnected ? "host-evicted" : "worker-error",
                message,
            });
        }
    });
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
}

export async function triggerLocalAiDetection(options: TriggerLocalAiOptions): Promise<void> {
    const mySeq = ++runSeq;
    const isStale = () => mySeq !== runSeq || getVideoID() !== options.videoID;

    if (!Config.config.localAiEnabled) {
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "disabled" });
        return;
    }

    if (!isLocalAiCompiled()) {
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
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "skipped-has-server" });
        return;
    }

    const { bvId, cid } = parseBvidAndCidFromVideoId(options.videoID);
    const effectiveCid = (options.cid || cid) as CID;
    if (!bvId || !effectiveCid) {
        clearStaleLocalAiSegments(options.videoID);
        setLocalAiState({ status: "no-subtitle" });
        return;
    }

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
    } else if (subOutcome.status === "no-subtitle" && Config.config.whisperEnabled) {
        const whisperOutcome = await tryBilibiliWhisperFallback({
            bvid: bvId,
            cid: String(effectiveCid),
            ignoreCache: Boolean(options.ignoreCache),
            bypassConfirm: Boolean(options.bypassWhisperConfirm || options.forceRedetect),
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
        if (isStale()) return;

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

    const runDetectWithAutoResume = async (): Promise<LocalAiDetectResult> => {
        const MAX_AUTO_RESUMES = 2;
        for (let attempt = 0; attempt <= MAX_AUTO_RESUMES; attempt++) {
            const keepalive = startLocalAiKeepaliveSession();
            stopActiveKeepalive = keepalive.stop;
            let res: LocalAiDetectResult;
            try {
                res = await sendDetectMessage(
                    {
                        message: "localAiDetect",
                        videoID: options.videoID,
                        cid: String(effectiveCid),
                        cues,
                        sensitivity: Config.config.localAiSensitivity,
                        windowOverlap: Config.config.localAiWindowOverlap,
                        devicePreference: Config.config.localAiDevicePreference,
                        preferredVariant: Config.config.localAiPreferredVariant,
                        repo: DEFAULT_LOCAL_AI_REPO,
                        ignoreCache: Boolean(options.ignoreCache),
                        isAutoResume: attempt > 0,
                    },
                    keepalive
                );
            } finally {
                keepalive.stop();
                if (stopActiveKeepalive === keepalive.stop) {
                    stopActiveKeepalive = null;
                }
            }
            if (isStale()) return res;
            if (res.ok === false && res.code === "host-evicted" && attempt < MAX_AUTO_RESUMES) {
                setLocalAiState({
                    status: "resuming",
                    subtitleSource,
                    whisperCached,
                    whisperModelId,
                    progress: contentState.localAiState.progress,
                });
                await new Promise((r) => setTimeout(r, 1000));
                if (isStale()) return res;
                continue;
            }
            return res;
        }
        return { ok: false, code: "host-evicted", message: "Background host interrupted." };
    };

    const result = await runDetectWithAutoResume();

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
    const aiSegments: SponsorTime[] = keptSpans.map((span, idx) => ({
        cid: effectiveCid,
        segment: [span.start, span.end],
        UUID: `local-ai-${bvId}-${effectiveCid}-${idx}` as SegmentUUID,
        category: "sponsor" as Category,
        actionType: ActionType.Skip,
        source: SponsorSourceType.LocalAI,
        confidence: span.confidence,
    }));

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
            videoID: options.videoID,
        },
        { source: "localAiManager" }
    );
    publishInfoUpdated();
}
