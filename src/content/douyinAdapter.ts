import { tLocalAi } from "../ai/i18n";
import { startLocalAiKeepaliveSession } from "../ai/keepalive";
import {
    DEFAULT_LOCAL_AI_REPO,
    DetectedSponsorSpan,
    LocalAiDetectResult,
} from "../ai/types";
import { arrayBufferToBase64, fetchAudioArrayBuffer } from "../ai/whisper/audioDecode";
import { normalizeWhisperModelId } from "../ai/whisper/models";
import { DouyinTriggerPolicy } from "../ai/whisper/triggerPolicy";
import type { WhisperTranscribeResult } from "../ai/whisper/types";
import Config from "../config";
import { CapturedAudioSnapshot, selectDouyinAudioFromAweme } from "../document/audioCapture";
import { CategorySkipOption } from "../types";
import { getPropertyFromWindow } from "../utils/injectedScriptMessageUtils";

const SKIP_NOTICE_ID = "bsb-douyin-skip-notice";

function sendRuntimeMessage<T>(payload: Record<string, unknown>): Promise<T | null> {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(payload, (resp) => {
                void chrome.runtime?.lastError;
                resolve((resp as T) ?? null);
            });
        } catch {
            resolve(null);
        }
    });
}

function resolveActiveAwemeContext(): { awemeId: string; video: HTMLVideoElement } | null {
    // Feed active slide (jingxuan / recommend / follow feeds)
    const activeSlide = document.querySelector<HTMLElement>('[data-e2e="feed-active-video"]');
    if (activeSlide) {
        const video = activeSlide.querySelector<HTMLVideoElement>("video");
        const vidAttr = activeSlide.getAttribute("data-e2e-vid") || "";
        if (video && vidAttr) {
            return { awemeId: vidAttr, video };
        }
    }

    // Fallback: URL modal_id or /video/<id>
    const url = new URL(window.location.href);
    const modalId = url.searchParams.get("modal_id");
    const pathMatch = url.pathname.match(/\/video\/(\d+)/);
    const awemeId = modalId || pathMatch?.[1] || "";
    if (!awemeId) return null;

    const video =
        document.querySelector<HTMLVideoElement>('[data-e2e="feed-active-video"] video') ||
        document.querySelector<HTMLVideoElement>("video");
    if (!video) return null;
    return { awemeId, video };
}

async function fetchDouyinAudioSnapshot(awemeId: string): Promise<CapturedAudioSnapshot | null> {
    const fromHook = await getPropertyFromWindow<CapturedAudioSnapshot>(
        {
            sendType: "getCapturedDouyinAudio",
            responseType: "returnCapturedDouyinAudio",
        },
        { awemeId },
        400
    );
    if (fromHook && fromHook.urls.length > 0) {
        return fromHook;
    }

    // Fallback: same-origin detail API request in page context.
    try {
        const resp = await fetch(
            `${window.location.origin}/aweme/v1/web/aweme/detail/?aweme_id=${encodeURIComponent(awemeId)}`,
            { credentials: "include" }
        );
        if (!resp.ok) return null;
        const json = (await resp.json()) as { aweme_detail?: unknown };
        return selectDouyinAudioFromAweme(json?.aweme_detail, window.location.origin);
    } catch {
        return null;
    }
}

function removeSkipNotice(): void {
    document.getElementById(SKIP_NOTICE_ID)?.remove();
}

function showSkipNotice(text: string, onAction?: () => void, actionLabel?: string): void {
    removeSkipNotice();
    const host =
        document.querySelector('[data-e2e="feed-active-video"]') ||
        document.body;
    if (!host) return;

    const el = document.createElement("div");
    el.id = SKIP_NOTICE_ID;
    Object.assign(el.style, {
        position: "fixed",
        right: "24px",
        bottom: "84px",
        zIndex: "2147483640",
        display: "flex",
        alignItems: "center",
        gap: "10px",
        padding: "8px 14px",
        borderRadius: "8px",
        background: "rgba(20, 22, 26, 0.9)",
        color: "#f5f7fa",
        fontSize: "13px",
        boxShadow: "0 4px 16px rgba(0,0,0,0.4)",
    });

    const label = document.createElement("span");
    label.textContent = text;
    el.appendChild(label);

    if (onAction && actionLabel) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = actionLabel;
        Object.assign(btn.style, {
            padding: "4px 10px",
            borderRadius: "5px",
            border: "none",
            background: "#00aeec",
            color: "#ffffff",
            fontSize: "12px",
            fontWeight: "600",
            cursor: "pointer",
        });
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            onAction();
            removeSkipNotice();
        });
        el.appendChild(btn);
    }

    document.body.appendChild(el);
    window.setTimeout(() => {
        if (document.getElementById(SKIP_NOTICE_ID) === el) {
            el.remove();
        }
    }, 5000);
}

class DouyinSessionController {
    private currentAwemeId: string | null = null;
    private currentVideo: HTMLVideoElement | null = null;
    private policy: DouyinTriggerPolicy | null = null;
    private detectedSpans: DetectedSponsorSpan[] = [];
    private skippedSpanKeys = new Set<string>();
    private activeJobSeq = 0;

    private readonly boundTimeUpdate = () => this.handleTimeUpdate();
    private readonly boundPause = () => this.policy?.onPause();
    private readonly boundSeeked = () => this.policy?.onSeeked();

    start(): void {
        const poll = () => this.reconcileActiveVideo();
        poll();
        const observer = new MutationObserver(poll);
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-e2e", "data-e2e-vid"],
        });
        window.setInterval(poll, 1000);
    }

    private detachCurrentVideo(): void {
        if (this.currentVideo) {
            this.currentVideo.removeEventListener("timeupdate", this.boundTimeUpdate);
            this.currentVideo.removeEventListener("pause", this.boundPause);
            this.currentVideo.removeEventListener("seeked", this.boundSeeked);
            this.currentVideo = null;
        }
        if (this.policy) {
            this.policy.cancel();
            this.policy = null;
        }
        removeSkipNotice();
        this.detectedSpans = [];
        this.skippedSpanKeys.clear();
    }

    private reconcileActiveVideo(): void {
        if (!Config.isReady()) return;
        if (!Config.config.localAiEnabled || !Config.config.whisperEnabled || !Config.config.douyinEnabled) {
            if (this.currentAwemeId) {
                this.detachCurrentVideo();
                this.currentAwemeId = null;
            }
            return;
        }

        const ctx = resolveActiveAwemeContext();
        if (!ctx) return;

        if (ctx.awemeId === this.currentAwemeId && ctx.video === this.currentVideo) {
            return;
        }

        this.detachCurrentVideo();
        this.currentAwemeId = ctx.awemeId;
        this.currentVideo = ctx.video;

        this.policy = new DouyinTriggerPolicy(
            ctx.awemeId,
            {
                triggerDelaySec: Number(Config.config.douyinTriggerDelaySec) || 8,
                minVideoDurationSec: Number(Config.config.douyinMinVideoDurationSec) || 20,
                minPlayRatioPct: Number(Config.config.douyinMinPlayRatioPct) || 10,
            },
            {
                onTrigger: (awemeId) => {
                    void this.runPipelineForAweme(awemeId);
                },
                onCancel: (awemeId) => {
                    void sendRuntimeMessage({ message: "whisperCancel", videoId: awemeId });
                },
            }
        );

        ctx.video.addEventListener("timeupdate", this.boundTimeUpdate);
        ctx.video.addEventListener("pause", this.boundPause);
        ctx.video.addEventListener("seeked", this.boundSeeked);
    }

    private handleTimeUpdate(): void {
        const video = this.currentVideo;
        if (!video) return;

        this.policy?.onTimeUpdate(video.duration, video.paused);
        this.checkSponsorSkips(video);
    }

    private checkSponsorSkips(video: HTMLVideoElement): void {
        if (this.detectedSpans.length === 0) return;
        const skipOpt = Config.config.localAiSkipOption;
        if (skipOpt === CategorySkipOption.Disabled || skipOpt === CategorySkipOption.ShowOverlay) {
            return;
        }

        const now = video.currentTime;
        for (const span of this.detectedSpans) {
            const key = `${span.start.toFixed(1)}-${span.end.toFixed(1)}`;
            if (this.skippedSpanKeys.has(key)) continue;
            if (now >= span.start && now < span.end - 0.5) {
                this.skippedSpanKeys.add(key);
                if (skipOpt === CategorySkipOption.AutoSkip) {
                    video.currentTime = span.end;
                    showSkipNotice(tLocalAi("douyinAutoSkipped"));
                } else {
                    showSkipNotice(
                        tLocalAi("douyinSponsorDetected"),
                        () => {
                            video.currentTime = span.end;
                        },
                        tLocalAi("douyinSkipNowBtn")
                    );
                }
                break;
            }
        }
    }

    private async runPipelineForAweme(awemeId: string): Promise<void> {
        const mySeq = ++this.activeJobSeq;
        const isStale = () => mySeq !== this.activeJobSeq || this.currentAwemeId !== awemeId;

        const audioSnap = await fetchDouyinAudioSnapshot(awemeId);
        if (isStale()) return;

        const modelId = normalizeWhisperModelId(Config.config.whisperModelId);
        const devicePreference = Config.config.whisperDevicePreference || "auto";
        const language = Config.config.whisperLanguage || "zh";

        const keepalive = startLocalAiKeepaliveSession();
        let transcribeRes: WhisperTranscribeResult | null = null;
        try {
            transcribeRes = await sendRuntimeMessage<WhisperTranscribeResult>({
                message: "whisperTranscribe",
                videoId: awemeId,
                cid: awemeId,
                audioUrls: audioSnap?.urls ?? [],
                modelId,
                devicePreference,
                language,
            });

            if (
                !isStale() &&
                transcribeRes &&
                transcribeRes.ok === false &&
                transcribeRes.code === "audio-fetch-failed" &&
                audioSnap?.urls.length
            ) {
                const fetched = await fetchAudioArrayBuffer(audioSnap.urls);
                if (fetched.ok === true && !isStale()) {
                    transcribeRes = await sendRuntimeMessage<WhisperTranscribeResult>({
                        message: "whisperTranscribe",
                        videoId: awemeId,
                        cid: awemeId,
                        audioBase64: arrayBufferToBase64(fetched.buffer),
                        modelId,
                        devicePreference,
                        language,
                    });
                }
            }
        } finally {
            keepalive.stop();
        }

        if (isStale() || !transcribeRes || transcribeRes.ok === false || transcribeRes.cues.length === 0) {
            return;
        }

        const detectKeepalive = startLocalAiKeepaliveSession();
        let detectRes: LocalAiDetectResult | null = null;
        try {
            detectRes = await sendRuntimeMessage<LocalAiDetectResult>({
                message: "localAiDetect",
                videoID: `douyin:${awemeId}`,
                cid: awemeId,
                cues: transcribeRes.cues,
                sensitivity: Config.config.localAiSensitivity,
                windowOverlap: Config.config.localAiWindowOverlap,
                devicePreference: Config.config.localAiDevicePreference,
                preferredVariant: Config.config.localAiPreferredVariant,
                repo: DEFAULT_LOCAL_AI_REPO,
            });
        } finally {
            detectKeepalive.stop();
        }

        if (isStale() || !detectRes || detectRes.ok === false) {
            return;
        }

        this.detectedSpans = detectRes.spans;
        if (this.currentVideo) {
            this.checkSponsorSkips(this.currentVideo);
        }
    }
}

const controller = new DouyinSessionController();
if (Config.isReady()) {
    controller.start();
} else {
    Config.configSyncListeners.push(() => controller.start());
}
