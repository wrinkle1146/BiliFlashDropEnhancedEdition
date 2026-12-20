import {
    isLocalAiKeepaliveNeeded,
    LocalAiKeepaliveSession,
    startLocalAiKeepaliveSession,
} from "../ai/keepalive";
import {
    DEFAULT_LOCAL_AI_REPO,
    DetectedSponsorSpan,
    LocalAiCacheCheckResponse,
    LocalAiDetectResult,
    LocalAiDevicePreference,
    LocalAiSensitivity,
    LocalAiWindowOverlap,
    ModelVariant,
} from "../ai/types";
import { arrayBufferToBase64, fetchAudioArrayBuffer, MAX_AUDIO_BYTES } from "../ai/whisper/audioDecode";
import { normalizeWhisperModelId } from "../ai/whisper/models";
import { DEFAULT_WHISPER_LANGUAGE, WhisperModelId, WhisperTranscribeResult } from "../ai/whisper/types";
import Config from "../config";
import {
    ActionType,
    Category,
    CID,
    SegmentUUID,
    SponsorSourceType,
    SponsorTime,
} from "../types";

export const LOCAL_AI_DETECT_MAX_AUTO_RESUMES = 2;
export const LOCAL_AI_DETECT_RESUME_DELAY_MS = 1000;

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

export function sendAiMessage<T>(payload: Record<string, unknown>): Promise<T | null> {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                void chrome.runtime?.lastError;
                resolve((response as T) ?? null);
            });
        } catch {
            resolve(null);
        }
    });
}

export function sendCacheCheckMessage(
    payload: Record<string, unknown>
): Promise<LocalAiCacheCheckResponse> {
    return sendAiMessage<Partial<LocalAiCacheCheckResponse>>(payload).then((resp) => ({
        detect: resp?.detect ?? null,
        whisper: resp?.whisper ?? null,
    }));
}

export function sendDetectMessage(
    payload: Record<string, unknown>,
    keepalive?: LocalAiKeepaliveSession
): Promise<LocalAiDetectResult> {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                const err = chrome.runtime.lastError;
                if (err || !response) {
                    const disconnected =
                        isLocalAiKeepaliveNeeded() &&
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
                isLocalAiKeepaliveNeeded() &&
                (Boolean(keepalive?.wasDisconnected()) || isChannelDisconnectError(message));
            resolve({
                ok: false,
                code: disconnected ? "host-evicted" : "worker-error",
                message,
            });
        }
    });
}

function sendWhisperTranscribeMessage(
    payload: Record<string, unknown>
): Promise<WhisperTranscribeResult> {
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

/**
 * Execute `localAiDetect` with MV3 host-eviction automatic retry & keepalive tracking.
 * Shared by Bilibili and Douyin content scripts so both tolerate offscreen/SW recycling.
 */
export async function runDetectWithAutoResume(params: {
    payload: {
        videoID: string;
        cid: string;
        cues: unknown[];
        sensitivity: LocalAiSensitivity;
        windowOverlap: LocalAiWindowOverlap;
        devicePreference: LocalAiDevicePreference;
        preferredVariant: ModelVariant | "auto";
        repo: string;
        ignoreCache: boolean;
    };
    isStale: () => boolean;
    onKeepalive?: (stop: (() => void) | null) => void;
    onResuming?: () => void;
}): Promise<LocalAiDetectResult> {
    for (let attempt = 0; attempt <= LOCAL_AI_DETECT_MAX_AUTO_RESUMES; attempt++) {
        const keepalive = startLocalAiKeepaliveSession();
        params.onKeepalive?.(keepalive.stop);
        let res: LocalAiDetectResult;
        try {
            res = await sendDetectMessage(
                {
                    message: "localAiDetect",
                    ...params.payload,
                    isAutoResume: attempt > 0,
                },
                keepalive
            );
        } finally {
            keepalive.stop();
            params.onKeepalive?.(null);
        }
        if (params.isStale()) return res;
        if (
            res.ok === false &&
            res.code === "host-evicted" &&
            attempt < LOCAL_AI_DETECT_MAX_AUTO_RESUMES
        ) {
            params.onResuming?.();
            await new Promise((r) => setTimeout(r, LOCAL_AI_DETECT_RESUME_DELAY_MS));
            if (params.isStale()) return res;
            continue;
        }
        return res;
    }
    return { ok: false, code: "host-evicted", message: "Background host interrupted." };
}

/**
 * Execute Whisper transcription in background/offscreen with automatic page-context
 * fetch fallback when the offscreen fetch fails due to CORS/Referer restrictions.
 */
export async function runWhisperWithPageFetchFallback(params: {
    videoId: string;
    cid: string;
    audioUrls: string[];
    modelId: WhisperModelId;
    devicePreference: LocalAiDevicePreference;
    language?: string;
    ignoreCache?: boolean;
    isStale?: () => boolean;
}): Promise<WhisperTranscribeResult> {
    const language = params.language || DEFAULT_WHISPER_LANGUAGE;
    const keepalive = startLocalAiKeepaliveSession();
    try {
        const first = await sendWhisperTranscribeMessage({
            message: "whisperTranscribe",
            videoId: params.videoId,
            cid: params.cid,
            audioUrls: params.audioUrls,
            modelId: params.modelId,
            devicePreference: params.devicePreference,
            language,
            ignoreCache: Boolean(params.ignoreCache),
        });

        if (
            !params.isStale?.() &&
            first.ok === false &&
            first.code === "audio-fetch-failed" &&
            params.audioUrls.length > 0
        ) {
            const pageFetched = await fetchAudioArrayBuffer(params.audioUrls);
            if (pageFetched.ok === false || params.isStale?.()) {
                return first;
            }
            if (pageFetched.buffer.byteLength > MAX_AUDIO_BYTES) {
                return {
                    ok: false,
                    code: "audio-fetch-failed",
                    message: `Audio stream too large for extension IPC (${Math.round(pageFetched.buffer.byteLength / (1024 * 1024))} MB).`,
                };
            }
            const audioBase64 = arrayBufferToBase64(pageFetched.buffer);
            return await sendWhisperTranscribeMessage({
                message: "whisperTranscribe",
                videoId: params.videoId,
                cid: params.cid,
                audioBase64,
                modelId: params.modelId,
                devicePreference: params.devicePreference,
                language,
                // Already fetched audio bytes in page context; bypass cache lookup on retry.
                ignoreCache: true,
            });
        }

        return first;
    } finally {
        keepalive.stop();
    }
}

export function checkVideoAiCache(params: {
    videoID: string;
    whisperVideoId: string;
    cid: string;
}): Promise<LocalAiCacheCheckResponse> {
    return sendCacheCheckMessage({
        message: "localAiCheckCache",
        videoID: params.videoID,
        whisperVideoId: params.whisperVideoId,
        cid: params.cid,
        whisperModelId: normalizeWhisperModelId(Config.config.whisperModelId),
        whisperLanguage: Config.config.whisperLanguage || DEFAULT_WHISPER_LANGUAGE,
        checkWhisper: true,
        sensitivity: Config.config.localAiSensitivity,
        windowOverlap: Config.config.localAiWindowOverlap,
        preferredVariant: Config.config.localAiPreferredVariant,
    });
}

export function detectCuesWithCurrentConfig(params: {
    videoID: string;
    cid: string;
    cues: unknown[];
    ignoreCache: boolean;
    isStale: () => boolean;
    onKeepalive?: (stop: (() => void) | null) => void;
    onResuming?: () => void;
}): Promise<LocalAiDetectResult> {
    return runDetectWithAutoResume({
        payload: {
            videoID: params.videoID,
            cid: params.cid,
            cues: params.cues,
            sensitivity: Config.config.localAiSensitivity,
            windowOverlap: Config.config.localAiWindowOverlap,
            devicePreference: Config.config.localAiDevicePreference,
            preferredVariant: Config.config.localAiPreferredVariant,
            repo: DEFAULT_LOCAL_AI_REPO,
            ignoreCache: params.ignoreCache,
        },
        isStale: params.isStale,
        onKeepalive: params.onKeepalive,
        onResuming: params.onResuming,
    });
}

export function spansToLocalAiSegments(params: {
    cid: CID;
    uuidPrefix: string;
    spans: readonly DetectedSponsorSpan[];
}): SponsorTime[] {
    return params.spans.map((span, idx) => ({
        cid: params.cid,
        segment: [span.start, span.end],
        UUID: buildLocalAiSegmentUuid(params.uuidPrefix, span.start, span.end, idx) as SegmentUUID,
        category: "sponsor" as Category,
        actionType: ActionType.Skip,
        source: SponsorSourceType.LocalAI,
        confidence: span.confidence,
    }));
}

export function buildLocalAiSegmentUuid(
    prefix: string,
    start: number,
    end: number,
    index: number
): string {
    const s = Math.round(start * 10);
    const e = Math.round(end * 10);
    return `${prefix}-${s}-${e}-${index}`;
}
