import { tLocalAi } from "../ai/i18n";
import { startLocalAiKeepaliveSession } from "../ai/keepalive";
import type { SubtitleCue } from "../ai/types";
import { arrayBufferToBase64, fetchAudioArrayBuffer } from "../ai/whisper/audioDecode";
import { estimateWhisperTranscribeSec, normalizeWhisperModelId } from "../ai/whisper/models";
import { evaluateBilibiliWhisperTrigger } from "../ai/whisper/triggerPolicy";
import type { WhisperModelId, WhisperTranscribeResult } from "../ai/whisper/types";
import Config from "../config";
import type { CapturedAudioSnapshot } from "../document/audioCapture";
import { getPropertyFromWindow } from "../utils/injectedScriptMessageUtils";
import { getVideo } from "../utils/video";

const CONFIRM_BANNER_ID = "bsb-whisper-confirm-banner";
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

function sendWhisperTranscribeMessage(payload: Record<string, unknown>): Promise<WhisperTranscribeResult> {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                const err = chrome.runtime.lastError;
                if (err || !response) {
                    resolve({
                        ok: false,
                        code: "worker-error",
                        message: err?.message || "No response from background Whisper worker.",
                    });
                    return;
                }
                resolve(response as WhisperTranscribeResult);
            });
        } catch (err) {
            resolve({
                ok: false,
                code: "worker-error",
                message: err instanceof Error ? err.message : String(err),
            });
        }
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

    const banner = document.createElement("div");
    banner.id = CONFIRM_BANNER_ID;
    banner.setAttribute("role", "status");
    Object.assign(banner.style, {
        position: "absolute",
        left: "50%",
        bottom: "56px",
        transform: "translateX(-50%)",
        zIndex: "100001",
        display: "flex",
        alignItems: "center",
        gap: "10px",
        padding: "8px 14px",
        borderRadius: "8px",
        background: "rgba(20, 22, 26, 0.92)",
        color: "#f5f7fa",
        fontSize: "13px",
        lineHeight: "1.4",
        boxShadow: "0 4px 16px rgba(0, 0, 0, 0.4)",
        backdropFilter: "blur(6px)",
        maxWidth: "90%",
        pointerEvents: "auto",
    });

    const textEl = document.createElement("span");
    textEl.textContent = tLocalAi("whisperLongVideoPrompt", [
        formatDurationMinutes(params.durationSec),
        formatEtaText(params.estimatedSec),
    ]);

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.textContent = tLocalAi("whisperConfirmStartBtn");
    Object.assign(confirmBtn.style, {
        padding: "4px 10px",
        borderRadius: "5px",
        border: "none",
        background: "#00aeec",
        color: "#ffffff",
        fontSize: "12px",
        fontWeight: "600",
        cursor: "pointer",
        whiteSpace: "nowrap",
    });
    confirmBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeWhisperConfirmBanner();
        params.onConfirm();
    });

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = tLocalAi("whisperConfirmDismissBtn");
    Object.assign(dismissBtn.style, {
        padding: "4px 10px",
        borderRadius: "5px",
        border: "1px solid rgba(255, 255, 255, 0.25)",
        background: "transparent",
        color: "#d0d5dd",
        fontSize: "12px",
        cursor: "pointer",
        whiteSpace: "nowrap",
    });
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
}): Promise<WhisperTranscribeResult> {
    const modelId = normalizeWhisperModelId(Config.config.whisperModelId);
    const devicePreference = Config.config.whisperDevicePreference || "auto";
    const language = Config.config.whisperLanguage || "zh";

    const keepalive = startLocalAiKeepaliveSession();
    try {
        const first = await sendWhisperTranscribeMessage({
            message: "whisperTranscribe",
            videoId: params.videoId,
            cid: params.cid,
            audioUrls: params.audioUrls,
            modelId,
            devicePreference,
            language,
            ignoreCache: Boolean(params.ignoreCache),
        });

        // Fallback: if offscreen fetch was blocked by CDN Referer/CORS, fetch compressed audio
        // in page context (which carries site cookies & Referer) and retry once.
        if (first.ok === false && first.code === "audio-fetch-failed" && params.audioUrls.length > 0) {
            const pageFetched = await fetchAudioArrayBuffer(params.audioUrls);
            if (pageFetched.ok === false) {
                return first;
            }
            const audioBase64 = arrayBufferToBase64(pageFetched.buffer);
            return await sendWhisperTranscribeMessage({
                message: "whisperTranscribe",
                videoId: params.videoId,
                cid: params.cid,
                audioBase64,
                modelId,
                devicePreference,
                language,
                ignoreCache: Boolean(params.ignoreCache),
            });
        }

        return first;
    } finally {
        keepalive.stop();
    }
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
    onTranscribing: (modelId: WhisperModelId) => void;
    onUserConfirmed: () => void;
    onUserDismissed: () => void;
}): Promise<BilibiliWhisperFallbackOutcome> {
    if (!Config.config.whisperEnabled) {
        return { status: "skipped" };
    }

    const modelId = normalizeWhisperModelId(Config.config.whisperModelId);
    const captured = await getCapturedBilibiliAudioFromWindow(params.bvid, params.cid);
    const videoEl = getVideo();
    const durationSec =
        captured?.durationSec && captured.durationSec > 0
            ? captured.durationSec
            : videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0
                ? videoEl.duration
                : 0;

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
