import { tLocalAi } from "../ai/i18n";
import type { SubtitleCue } from "../ai/types";
import { estimateWhisperTranscribeSec, normalizeWhisperModelId } from "../ai/whisper/models";
import { evaluateBilibiliWhisperTrigger } from "../ai/whisper/triggerPolicy";
import { DEFAULT_WHISPER_LANGUAGE, WhisperModelId, WhisperTranscribeResult } from "../ai/whisper/types";
import Config from "../config";
import type { CapturedAudioSnapshot } from "../document/audioCapture";
import { getPropertyFromWindow } from "../utils/injectedScriptMessageUtils";
import { getVideo } from "../utils/video";
import { runWhisperWithPageFetchFallback } from "./aiMessaging";

const CONFIRM_BANNER_ID = "bsb-whisper-confirm-banner";
const CONFIRM_BANNER_STYLE_ATTR = "data-bsb-whisper-banner-style";
const CONFIRM_BANNER_CSS = `
#${CONFIRM_BANNER_ID} {
    position: absolute;
    left: 50%;
    bottom: 64px;
    transform: translateX(-50%);
    z-index: 80;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 14px;
    border-radius: 8px;
    background: rgba(20, 22, 26, 0.92);
    color: #f5f7fa;
    font-size: 13px;
    line-height: 1.4;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
    backdrop-filter: blur(6px);
    max-width: 90%;
    pointer-events: auto;
}
[data-screen="full"] #${CONFIRM_BANNER_ID},
[data-screen="web"] #${CONFIRM_BANNER_ID} {
    bottom: 88px;
}
#${CONFIRM_BANNER_ID} .bsb-whisper-confirm-btn {
    padding: 4px 10px;
    border-radius: 5px;
    border: none;
    background: #00aeec;
    color: #ffffff;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
}
#${CONFIRM_BANNER_ID} .bsb-whisper-dismiss-btn {
    padding: 4px 10px;
    border-radius: 5px;
    border: 1px solid rgba(255, 255, 255, 0.25);
    background: transparent;
    color: #d0d5dd;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
}
`;

function ensureConfirmBannerStyles(): void {
    if (typeof document === "undefined") return;
    const head = document.head || document.documentElement;
    if (!head || head.querySelector(`style[${CONFIRM_BANNER_STYLE_ATTR}]`)) return;
    const style = document.createElement("style");
    style.setAttribute(CONFIRM_BANNER_STYLE_ATTR, "1");
    style.textContent = CONFIRM_BANNER_CSS;
    head.appendChild(style);
}

// Session-only: intentionally cleared on content script reload (navigation).
const suppressedBvids = new Set<string>();

export function removeWhisperConfirmBanner(): void {
    if (typeof document === "undefined") return;
    const existing = document.getElementById(CONFIRM_BANNER_ID);
    if (existing) existing.remove();
}

export function clearSuppressedWhisperBvids(): void {
    suppressedBvids.clear();
}

export async function getCapturedBilibiliAudioFromWindow(
    bvid: string,
    cid: string,
    timeoutMs = 500
): Promise<CapturedAudioSnapshot | null> {
    return getPropertyFromWindow<CapturedAudioSnapshot>(
        {
            sendType: "getCapturedBilibiliAudio",
            responseType: "returnCapturedBilibiliAudio",
        },
        { bvid, cid },
        timeoutMs
    );
}

async function waitForCapturedBilibiliAudio(
    bvid: string,
    cid: string,
    maxWaitMs = 1200
): Promise<CapturedAudioSnapshot | null> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        const snap = await getCapturedBilibiliAudioFromWindow(bvid, cid, Math.min(400, remaining));
        if (snap && snap.urls.length > 0) return snap;
        const leftAfterPoll = deadline - Date.now();
        if (leftAfterPoll <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(200, leftAfterPoll)));
    }
    return null;
}

async function waitForVideoDuration(videoEl: HTMLVideoElement | null, maxWaitMs = 1000): Promise<number> {
    if (!videoEl) return 0;
    if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        return videoEl.duration;
    }
    return new Promise<number>((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            videoEl.removeEventListener("loadedmetadata", finish);
            videoEl.removeEventListener("durationchange", finish);
            resolve(Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0);
        };
        const timer = setTimeout(finish, maxWaitMs);
        videoEl.addEventListener("loadedmetadata", finish, { once: true });
        videoEl.addEventListener("durationchange", finish, { once: true });
    });
}

function formatDurationMinutes(sec: number): string {
    const mins = Math.max(1, Math.round(sec / 60));
    return String(mins);
}

function formatEtaText(sec: number): string {
    if (sec < 60) {
        return tLocalAi("whisperEtaSeconds", String(Math.max(1, Math.round(sec))));
    }
    const mins = Math.max(1, Math.round(sec / 60));
    return tLocalAi("whisperEtaMinutes", String(mins));
}

function showBilibiliConfirmBanner(params: {
    durationSec: number;
    estimatedSec: number;
    onConfirm: () => void;
    onDismiss: () => void;
}): void {
    removeWhisperConfirmBanner();

    const host =
        document.querySelector(".bpx-player-video-area") ||
        document.querySelector("#bilibili-player") ||
        document.body;
    if (!host) return;

    ensureConfirmBannerStyles();
    const banner = document.createElement("div");
    banner.id = CONFIRM_BANNER_ID;
    banner.setAttribute("role", "status");

    const textEl = document.createElement("span");
    textEl.textContent = tLocalAi("whisperLongVideoPrompt", [
        formatDurationMinutes(params.durationSec),
        formatEtaText(params.estimatedSec),
    ]);

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "bsb-whisper-confirm-btn";
    confirmBtn.textContent = tLocalAi("whisperConfirmStartBtn");
    confirmBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeWhisperConfirmBanner();
        params.onConfirm();
    });

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "bsb-whisper-dismiss-btn";
    dismissBtn.textContent = tLocalAi("whisperConfirmDismissBtn");
    dismissBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeWhisperConfirmBanner();
        params.onDismiss();
    });

    banner.append(textEl, confirmBtn, dismissBtn);
    host.appendChild(banner);
}

/**
 * Execute Whisper transcription in background/offscreen with automatic page-context
 * fetch fallback if the offscreen context encounters a CORS/Referer failure.
 */
export async function runWhisperTranscription(params: {
    videoId: string;
    cid: string;
    audioUrls: string[];
    ignoreCache?: boolean;
    isStale?: () => boolean;
}): Promise<WhisperTranscribeResult> {
    return runWhisperWithPageFetchFallback({
        videoId: params.videoId,
        cid: params.cid,
        audioUrls: params.audioUrls,
        modelId: normalizeWhisperModelId(Config.config.whisperModelId),
        devicePreference: Config.config.whisperDevicePreference || "auto",
        language: Config.config.whisperLanguage || DEFAULT_WHISPER_LANGUAGE,
        ignoreCache: Boolean(params.ignoreCache),
        isStale: params.isStale,
    });
}

export type BilibiliWhisperFallbackOutcome =
    | { readonly status: "ok"; readonly cues: SubtitleCue[]; readonly cached: boolean; readonly modelId: WhisperModelId }
    | { readonly status: "waiting-confirm"; readonly modelId: WhisperModelId; readonly estimatedSec: number }
    | { readonly status: "skipped" }
    | { readonly status: "model-missing"; readonly message: string }
    | { readonly status: "error"; readonly message: string };

/**
 * Attempt Whisper ASR fallback when Bilibili has no platform subtitles.
 * Respects `bilibiliLongVideoThresholdSec`: short videos run immediately, while long videos
 * show a confirmation banner and invoke `onUserConfirmed` once the user clicks Start.
 */
export async function tryBilibiliWhisperFallback(params: {
    bvid: string;
    cid: string;
    ignoreCache?: boolean;
    bypassConfirm?: boolean;
    isStale?: () => boolean;
    onTranscribing: (modelId: WhisperModelId) => void;
    onUserConfirmed: () => void;
    onUserDismissed: () => void;
}): Promise<BilibiliWhisperFallbackOutcome> {
    if (!Config.config.whisperEnabled) {
        return { status: "skipped" };
    }

    const modelId = normalizeWhisperModelId(Config.config.whisperModelId);
    const captured = await waitForCapturedBilibiliAudio(params.bvid, params.cid);
    if (params.isStale?.()) {
        return { status: "skipped" };
    }
    const videoEl = getVideo();
    const durationSec =
        captured?.durationSec && captured.durationSec > 0
            ? captured.durationSec
            : await waitForVideoDuration(videoEl);
    if (params.isStale?.()) {
        return { status: "skipped" };
    }

    if (!params.bypassConfirm) {
        const decision = evaluateBilibiliWhisperTrigger({
            bvid: params.bvid,
            durationSec,
            thresholdSec: Config.config.bilibiliLongVideoThresholdSec,
            suppressedBvids,
        });

        if (decision === "suppressed") {
            return { status: "skipped" };
        }
        if (decision === "confirm") {
            const estDevice = Config.config.whisperDevicePreference === "wasm" ? "wasm" : "webgpu";
            const estimatedSec = estimateWhisperTranscribeSec(durationSec || 600, modelId, estDevice);
            showBilibiliConfirmBanner({
                durationSec: durationSec || Config.config.bilibiliLongVideoThresholdSec || 600,
                estimatedSec,
                onConfirm: () => {
                    suppressedBvids.delete(params.bvid);
                    params.onUserConfirmed();
                },
                onDismiss: () => {
                    suppressedBvids.add(params.bvid);
                    params.onUserDismissed();
                },
            });
            return { status: "waiting-confirm", modelId, estimatedSec };
        }
    }

    removeWhisperConfirmBanner();
    const audioUrls = captured?.urls ?? [];
    if (audioUrls.length === 0) {
        // Still try background cache lookup in case this video was transcribed previously.
        params.onTranscribing(modelId);
        const cachedOnly = await runWhisperTranscription({
            videoId: params.bvid,
            cid: params.cid,
            audioUrls: [],
            ignoreCache: Boolean(params.ignoreCache),
            isStale: params.isStale,
        });
        if (cachedOnly.ok && cachedOnly.cues.length > 0) {
            return {
                status: "ok",
                cues: cachedOnly.cues,
                cached: Boolean(cachedOnly.cached),
                modelId: cachedOnly.modelId,
            };
        }
        return { status: "skipped" };
    }

    params.onTranscribing(modelId);
    const result = await runWhisperTranscription({
        videoId: params.bvid,
        cid: params.cid,
        audioUrls,
        ignoreCache: Boolean(params.ignoreCache),
        isStale: params.isStale,
    });

    if (result.ok === false) {
        if (result.code === "model-missing") {
            return { status: "model-missing", message: result.message };
        }
        if (result.code === "cancelled") {
            return { status: "skipped" };
        }
        return { status: "error", message: result.message };
    }

    if (result.cues.length === 0) {
        return { status: "skipped" };
    }

    return {
        status: "ok",
        cues: result.cues,
        cached: Boolean(result.cached),
        modelId: result.modelId,
    };
}
