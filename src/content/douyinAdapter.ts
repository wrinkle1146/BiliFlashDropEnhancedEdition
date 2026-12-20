import {
    LocalAiDetectSuccess,
    LocalAiDevice,
    LocalAiVideoState,
    ModelVariant,
    SubtitleCue,
} from "../ai/types";
import { normalizeWhisperModelId } from "../ai/whisper/models";
import { DouyinTriggerPolicy } from "../ai/whisper/triggerPolicy";
import { DEFAULT_WHISPER_LANGUAGE } from "../ai/whisper/types";
import Config from "../config";
import { keybindEquals } from "../config/config";
import {
    buildDouyinDetailUrl,
    CapturedAudioSnapshot,
    selectDouyinAudioFromAweme,
} from "../document/audioCapture";
import {
    CID,
    SponsorHideType,
    SponsorTime,
} from "../types";
import { getPropertyFromWindow } from "../utils/injectedScriptMessageUtils";
import { initI18n } from "../utils/i18n";
import {
    checkVideoAiCache,
    detectCuesWithCurrentConfig,
    runWhisperWithPageFetchFallback,
    sendAiMessage,
    spansToLocalAiSegments,
} from "./aiMessaging";
import { VideoRunGuard } from "./aiRunGuard";
import { DouyinPlayerUi, DouyinUiStatus } from "./douyinPlayerUi";
import { DouyinSkipRunner, seekDouyinPlayer } from "./douyinSkipRunner";

const DOUYIN_AUDIO_HOOK_TIMEOUT_MS = 400;
const DOUYIN_MAIN_FETCH_TIMEOUT_MS = 5000;
const DOUYIN_RECONCILE_POLL_MS = 500;

interface ActiveAwemeContext {
    awemeId: string;
    slideRoot: HTMLElement | null;
    video: HTMLVideoElement;
}

function resolveActiveAwemeContext(): ActiveAwemeContext | null {
    // Feed active slide (jingxuan / recommend / follow feeds)
    const activeSlide = document.querySelector<HTMLElement>('[data-e2e="feed-active-video"]');
    if (activeSlide) {
        const video = activeSlide.querySelector<HTMLVideoElement>("video");
        const vidAttr = activeSlide.getAttribute("data-e2e-vid") || "";
        if (video && vidAttr) {
            return { awemeId: vidAttr, slideRoot: activeSlide, video };
        }
    }

    // Fallback: URL modal_id or /video/<id>
    const url = new URL(window.location.href);
    const modalId = url.searchParams.get("modal_id");
    const pathMatch = url.pathname.match(/\/video\/(\d+)/);
    const awemeId = modalId || pathMatch?.[1] || "";
    if (!awemeId) return null;

    const fallbackSlide = document.querySelector<HTMLElement>('[data-e2e="feed-active-video"]');
    const video =
        fallbackSlide?.querySelector<HTMLVideoElement>("video") ||
        document.querySelector<HTMLVideoElement>("video");
    if (!video) return null;
    return { awemeId, slideRoot: fallbackSlide ?? video.parentElement, video };
}

async function fetchDouyinAudioSnapshot(awemeId: string): Promise<CapturedAudioSnapshot | null> {
    const fromHook = await getPropertyFromWindow<CapturedAudioSnapshot>(
        {
            sendType: "getCapturedDouyinAudio",
            responseType: "returnCapturedDouyinAudio",
        },
        { awemeId },
        DOUYIN_AUDIO_HOOK_TIMEOUT_MS
    );
    if (fromHook && fromHook.urls.length > 0) {
        return fromHook;
    }

    // Prefer MAIN-world fetch so Douyin's own fetch signer attaches required query/auth params.
    const fromMainFetch = await getPropertyFromWindow<CapturedAudioSnapshot>(
        {
            sendType: "fetchDouyinAudio",
            responseType: "returnFetchedDouyinAudio",
        },
        { awemeId },
        DOUYIN_MAIN_FETCH_TIMEOUT_MS
    );
    if (fromMainFetch && fromMainFetch.urls.length > 0) {
        return fromMainFetch;
    }

    // Fallback: isolated-world same-origin detail API request with full webapp params.
    try {
        const resp = await fetch(buildDouyinDetailUrl(awemeId, window.location.origin), {
            credentials: "include",
        });
        if (!resp.ok) return null;
        const json = (await resp.json()) as { aweme_detail?: unknown };
        return selectDouyinAudioFromAweme(json?.aweme_detail, window.location.origin);
    } catch {
        return null;
    }
}

class DouyinSessionController {
    private currentAwemeId: string | null = null;
    private currentSlideRoot: HTMLElement | null = null;
    private currentVideo: HTMLVideoElement | null = null;
    private policy: DouyinTriggerPolicy | null = null;
    private detectedSegments: SponsorTime[] = [];
    private uiStatus: DouyinUiStatus = "idle";
    private started = false;
    private readonly runGuard = new VideoRunGuard({
        getCurrentKey: () => this.currentAwemeId,
        onCancel: (awemeId) => {
            void sendAiMessage({ message: "whisperCancel", videoId: awemeId });
        },
    });
    private listenerRegistered = false;
    private lastErrorCode: string | null = null;
    private lastErrorMessage = "";
    private lastWhisperCached = false;
    private whisperProgress: { done: number; total: number } | undefined = undefined;
    private lastDetectMeta: {
        device: LocalAiDevice;
        actualDevice: LocalAiDevice;
        variant: ModelVariant;
        latencyMs: number;
        cached: boolean;
    } | null = null;

    private readonly ui = new DouyinPlayerUi({
        onControlClick: () => this.handleControlClick(),
        onQuickJump: (seg) => {
            if (!this.currentVideo || !this.currentAwemeId) return;
            const target = seg.segment[1] > seg.segment[0] ? seg.segment[1] : seg.segment[0];
            void seekDouyinPlayer(this.currentAwemeId, this.currentVideo, target);
        },
        onNoticeAction: (event) => this.skipRunner.action(event),
        onDismissSegment: (uuid) => {
            this.detectedSegments = this.detectedSegments.map((seg) =>
                seg.UUID === uuid ? { ...seg, hidden: SponsorHideType.Hidden } : seg
            );
            this.ui.setSegments(this.detectedSegments);
            this.skipRunner.setSegments(this.detectedSegments);
            this.publishInfoUpdated();
        },
    });

    private readonly skipRunner = new DouyinSkipRunner({
        onCardsChanged: (cards) => this.ui.setCards(cards),
    });

    private readonly boundTimeUpdate = () => this.handleTimeUpdate();
    private readonly boundDurationChange = () => this.ui.renderTimeline();
    private readonly boundPause = () => this.policy?.onPause();
    private readonly boundSeeked = () => this.policy?.onSeeked();
    private readonly boundReconcile = () => this.reconcileActiveVideo();
    private reconcileRaf: number | null = null;

    start(): void {
        if (this.started) return;
        this.started = true;

        this.reconcileActiveVideo();

        const scheduleReconcile = () => {
            if (this.reconcileRaf !== null) return;
            this.reconcileRaf = window.requestAnimationFrame(() => {
                this.reconcileRaf = null;
                this.reconcileActiveVideo();
            });
        };

        const observer = new MutationObserver((records) => {
            const relevant = records.some((rec) => {
                const target = rec.target instanceof Element ? rec.target : rec.target.parentElement;
                if (
                    target?.closest(
                        "#douyinPreviewbar, #bsbDouyinControlBtn, #bsbDouyinTooltip, .sponsorSkipStack, .sponsorSkipNoticeContainer"
                    )
                ) {
                    return false;
                }
                return true;
            });
            if (relevant) scheduleReconcile();
        });
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-e2e", "data-e2e-vid"],
        });
        window.setInterval(() => this.reconcileActiveVideo(), DOUYIN_RECONCILE_POLL_MS);

        window.addEventListener("popstate", this.boundReconcile);
        const nav = (window as unknown as { navigation?: EventTarget }).navigation;
        nav?.addEventListener?.("currententrychange", this.boundReconcile);

        Config.configSyncListeners.push((changes) => {
            if (
                "douyinTriggerDelaySec" in changes ||
                "douyinMinVideoDurationSec" in changes ||
                "douyinMinPlayRatioPct" in changes
            ) {
                if (this.currentAwemeId && this.uiStatus === "dwelling") {
                    this.mountTriggerPolicy(this.currentAwemeId, false);
                }
            }
            if (
                "localAiEnabled" in changes ||
                "whisperEnabled" in changes ||
                "douyinEnabled" in changes
            ) {
                this.reconcileActiveVideo();
            }
            if (
                "whisperModelId" in changes ||
                "whisperLanguage" in changes ||
                "localAiSensitivity" in changes ||
                "localAiWindowOverlap" in changes ||
                "localAiPreferredVariant" in changes
            ) {
                if (this.currentAwemeId && this.uiStatus === "done") {
                    void this.runPipelineForAweme(this.currentAwemeId, false);
                }
            }
            if ("localAiSkipOption" in changes || "disableSkipping" in changes || "skipNoticeDuration" in changes) {
                this.skipRunner.refreshConfig();
            }
        });

        window.addEventListener("keydown", (event) => {
            if (!Config.isReady() || !Config.config.skipKeybind) return;
            const target = event.target as HTMLElement | null;
            if (
                target &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.isContentEditable)
            ) {
                return;
            }
            if (
                keybindEquals(Config.config.skipKeybind, {
                    key: event.key,
                    code: event.code,
                    ctrl: event.ctrlKey,
                    alt: event.altKey,
                    shift: event.shiftKey,
                })
            ) {
                if (this.skipRunner.toggleSkip()) {
                    event.preventDefault();
                }
            }
        });

        this.registerMessageListener();
    }

    registerMessageListener(): void {
        if (this.listenerRegistered) return;
        this.listenerRegistered = true;
        chrome.runtime?.onMessage?.addListener?.((request, _sender, sendResponse) => {
            if (!request || typeof request !== "object") return false;
            return this.handleRuntimeMessage(request as Record<string, unknown>, sendResponse);
        });
    }

    private resolveCurrentAwemeId(): string | null {
        return this.currentAwemeId ?? resolveActiveAwemeContext()?.awemeId ?? null;
    }

    private buildLocalAiState(): LocalAiVideoState {
        const enabled =
            Config.isReady() &&
            Boolean(Config.config.localAiEnabled) &&
            Boolean(Config.config.whisperEnabled) &&
            Boolean(Config.config.douyinEnabled);
        if (!enabled) {
            return { status: "disabled" };
        }

        const whisperModelId = normalizeWhisperModelId(Config.config.whisperModelId);
        switch (this.uiStatus) {
            case "transcribing":
                return {
                    status: "transcribing",
                    subtitleSource: "whisper",
                    whisperModelId,
                    progress: this.whisperProgress,
                };
            case "inferring":
                return {
                    status: "inferring",
                    subtitleSource: "whisper",
                    whisperModelId,
                    whisperCached: this.lastWhisperCached,
                };
            case "done":
                return {
                    status: "done",
                    subtitleSource: "whisper",
                    whisperModelId,
                    whisperCached: this.lastWhisperCached,
                    spanCount: this.detectedSegments.length,
                    latencyMs: this.lastDetectMeta?.latencyMs,
                    device: this.lastDetectMeta?.device,
                    actualDevice: this.lastDetectMeta?.actualDevice,
                    variant: this.lastDetectMeta?.variant,
                    cached: this.lastDetectMeta?.cached,
                };
            case "error":
                return {
                    status: this.lastErrorCode === "model-missing" ? "model-missing" : "error",
                    subtitleSource: "whisper",
                    whisperModelId,
                    errorMessage: this.lastErrorMessage || undefined,
                };
            default:
                return { status: "idle" };
        }
    }

    private buildPopupInfoPayload() {
        const video = this.currentVideo ?? resolveActiveAwemeContext()?.video ?? null;
        return {
            found: false,
            status: 200,
            sponsorTimes: this.detectedSegments,
            portVideo: null,
            time: video?.currentTime ?? 0,
            localAiState: this.buildLocalAiState(),
        };
    }

    private publishInfoUpdated(): void {
        try {
            chrome.runtime?.sendMessage?.({
                message: "infoUpdated",
                ...this.buildPopupInfoPayload(),
            });
        } catch {
            // Ignore when popup/background channel is unavailable.
        }
    }

    private handleRuntimeMessage(
        request: Record<string, unknown>,
        sendResponse: (response: unknown) => void
    ): boolean {
        switch (request.message) {
            case "getVideoID": {
                const awemeId = this.resolveCurrentAwemeId();
                sendResponse({ videoID: awemeId ? `douyin:${awemeId}` : null });
                return false;
            }
            case "isInfoFound":
                sendResponse(this.buildPopupInfoPayload());
                return false;
            case "isChannelWhitelisted":
                sendResponse({ value: false });
                return false;
            case "getChannelID":
                sendResponse({ channelID: null });
                return false;
            case "getChannelInfo":
                sendResponse({ channelID: null, channelName: "" });
                return false;
            case "refreshSegments": {
                const awemeId = this.resolveCurrentAwemeId();
                sendResponse({ hasVideo: Boolean(awemeId) });
                if (
                    awemeId &&
                    Config.isReady() &&
                    Config.config.localAiEnabled &&
                    Config.config.whisperEnabled &&
                    Config.config.douyinEnabled
                ) {
                    void this.runPipelineForAweme(awemeId, true);
                }
                return false;
            }
            case "redetectLocalAi": {
                const awemeId = this.resolveCurrentAwemeId();
                if (
                    awemeId &&
                    Config.isReady() &&
                    Config.config.localAiEnabled &&
                    Config.config.whisperEnabled &&
                    Config.config.douyinEnabled
                ) {
                    void this.runPipelineForAweme(awemeId, true);
                }
                sendResponse({ ok: true });
                return false;
            }
            case "hideSegment": {
                const uuid = String(request.UUID || "");
                const hidden = request.type as SponsorTime["hidden"];
                if (uuid) {
                    this.detectedSegments = this.detectedSegments.map((seg) =>
                        seg.UUID === uuid ? { ...seg, hidden } : seg
                    );
                    this.ui.setSegments(this.detectedSegments);
                    this.skipRunner.setSegments(this.detectedSegments);
                    this.skipRunner.action({
                        kind: hidden === SponsorHideType.Hidden ? "dismiss" : "allow",
                        id: uuid,
                    });
                    this.publishInfoUpdated();
                }
                return false;
            }
            case "reskip": {
                const uuid = String(request.UUID || "");
                if (uuid) {
                    this.skipRunner.action({ kind: "skip", id: uuid, forceSeek: true });
                }
                return false;
            }
            case "unskip": {
                const uuid = String(request.UUID || "");
                if (uuid) {
                    this.skipRunner.action({ kind: "undo", id: uuid });
                }
                return false;
            }
            case "localAiProgress": {
                const videoID = String(request.videoID || "");
                const done = Number(request.done);
                const total = Number(request.total);
                if (
                    videoID &&
                    this.currentAwemeId &&
                    videoID === `douyin:${this.currentAwemeId}` &&
                    this.uiStatus === "inferring" &&
                    Number.isFinite(done) &&
                    Number.isFinite(total) &&
                    total > 0
                ) {
                    this.whisperProgress = { done, total };
                    this.publishInfoUpdated();
                }
                return false;
            }
            case "whisperProgress": {
                const videoId = String(request.videoId || "");
                const done = Number(request.done);
                const total = Number(request.total);
                if (
                    videoId &&
                    videoId === this.currentAwemeId &&
                    this.uiStatus === "transcribing" &&
                    Number.isFinite(done) &&
                    Number.isFinite(total) &&
                    total > 0
                ) {
                    this.whisperProgress = { done, total };
                    this.setStatus("transcribing", `${done}/${total}`);
                }
                return false;
            }
            case "getDouyinState":
                sendResponse({
                    awemeId: this.currentAwemeId,
                    status: this.uiStatus,
                    segmentCount: this.detectedSegments.length,
                    segments: this.detectedSegments,
                });
                return false;
            default:
                return false;
        }
    }

    private setStatus(status: DouyinUiStatus, detail = ""): void {
        this.uiStatus = status;
        this.ui.setStatus(status, detail);
        this.publishInfoUpdated();
    }

    private handleControlClick(): void {
        if (!this.currentAwemeId) return;
        const visibleSegments = this.detectedSegments.filter((s) => s.hidden !== SponsorHideType.Hidden);
        if (visibleSegments.length > 0 && this.currentVideo) {
            const now = this.currentVideo.currentTime;
            const nextSeg =
                visibleSegments.find((s) => s.segment[1] > now) ?? visibleSegments[0];
            if (nextSeg) {
                const target = now >= nextSeg.segment[0] && now < nextSeg.segment[1]
                    ? nextSeg.segment[1]
                    : nextSeg.segment[0];
                void seekDouyinPlayer(this.currentAwemeId, this.currentVideo, target);
                return;
            }
        }
        // Manual trigger: bypass dwell delay and start analysis immediately (ignored if already running).
        if (this.runGuard.isRunning(this.currentAwemeId)) {
            return;
        }
        void this.runPipelineForAweme(this.currentAwemeId, true);
    }

    private detachCurrentVideo(): void {
        this.runGuard.cancel();
        if (this.currentVideo) {
            this.currentVideo.removeEventListener("timeupdate", this.boundTimeUpdate);
            this.currentVideo.removeEventListener("loadedmetadata", this.boundDurationChange);
            this.currentVideo.removeEventListener("durationchange", this.boundDurationChange);
            this.currentVideo.removeEventListener("pause", this.boundPause);
            this.currentVideo.removeEventListener("seeked", this.boundSeeked);
            this.currentVideo = null;
        }
        if (this.policy) {
            this.policy.cancel();
            this.policy = null;
        }
        this.skipRunner.reset();
        this.ui.detach();
        this.detectedSegments = [];
        this.currentSlideRoot = null;
        this.uiStatus = "idle";
        this.lastErrorCode = null;
        this.lastErrorMessage = "";
        this.lastWhisperCached = false;
        this.whisperProgress = undefined;
        this.lastDetectMeta = null;
    }

    private reconcileActiveVideo(): void {
        if (!Config.isReady()) return;
        if (!Config.config.localAiEnabled || !Config.config.whisperEnabled || !Config.config.douyinEnabled) {
            if (this.currentAwemeId) {
                this.detachCurrentVideo();
                this.currentAwemeId = null;
            }
            this.ui.destroy();
            return;
        }

        const ctx = resolveActiveAwemeContext();
        if (!ctx) return;

        if (ctx.awemeId === this.currentAwemeId && ctx.video === this.currentVideo) {
            if (ctx.slideRoot !== this.currentSlideRoot) {
                this.currentSlideRoot = ctx.slideRoot;
                this.ui.attach(ctx.slideRoot, ctx.video);
            } else {
                this.ui.syncHosts();
            }
            return;
        }

        this.detachCurrentVideo();
        this.currentAwemeId = ctx.awemeId;
        this.currentSlideRoot = ctx.slideRoot;
        this.currentVideo = ctx.video;

        this.ui.attach(ctx.slideRoot, ctx.video);
        this.skipRunner.attach(ctx.awemeId, ctx.video, []);
        this.setStatus("dwelling");
        this.mountTriggerPolicy(ctx.awemeId);

        ctx.video.addEventListener("timeupdate", this.boundTimeUpdate);
        ctx.video.addEventListener("loadedmetadata", this.boundDurationChange);
        ctx.video.addEventListener("durationchange", this.boundDurationChange);
        ctx.video.addEventListener("pause", this.boundPause);
        ctx.video.addEventListener("seeked", this.boundSeeked);

        // Immediately display cached mmBERT/Whisper results without waiting for dwell delay.
        void this.tryApplyCachedForAweme(ctx.awemeId);
    }

    private mountTriggerPolicy(awemeId: string, cancelPrevious = true): void {
        if (cancelPrevious) {
            this.policy?.cancel();
        }
        this.policy = new DouyinTriggerPolicy(
            awemeId,
            {
                triggerDelaySec: Number(Config.config.douyinTriggerDelaySec ?? 8),
                minVideoDurationSec: Number(Config.config.douyinMinVideoDurationSec ?? 20),
                minPlayRatioPct: Number(Config.config.douyinMinPlayRatioPct ?? 10),
            },
            {
                onTrigger: (id) => {
                    void this.runPipelineForAweme(id, false);
                },
                onCancel: (id) => {
                    void sendAiMessage({ message: "whisperCancel", videoId: id });
                },
            }
        );
    }

    private async tryApplyCachedForAweme(awemeId: string): Promise<void> {
        const cached = await checkVideoAiCache({
            videoID: `douyin:${awemeId}`,
            whisperVideoId: awemeId,
            cid: awemeId,
        });

        if (
            !cached ||
            this.currentAwemeId !== awemeId ||
            this.uiStatus !== "dwelling" ||
            this.runGuard.isRunning(awemeId)
        ) {
            return;
        }
        if (this.policy && this.policy.awemeId === awemeId && this.policy.getSnapshot().cancelled) {
            return;
        }

        if (cached.detect) {
            if (this.policy && this.policy.awemeId === awemeId) {
                this.policy.markTriggered();
            }
            this.lastWhisperCached = Boolean(cached.whisper);
            this.lastErrorCode = null;
            this.lastErrorMessage = "";
            this.applyDetectedResult(awemeId, cached.detect);
            return;
        }

        if (cached.whisper && cached.whisper.cues.length > 0) {
            if (this.policy && this.policy.awemeId === awemeId) {
                this.policy.markTriggered();
            }
            const lease = this.runGuard.begin(awemeId);
            if (!lease) return;
            this.lastWhisperCached = true;
            this.lastErrorCode = null;
            this.lastErrorMessage = "";
            try {
                await this.runDetectWithCues(awemeId, cached.whisper.cues, false, lease.isStale);
            } finally {
                lease.finish();
            }
        }
    }

    private handleTimeUpdate(): void {
        const video = this.currentVideo;
        if (!video) return;
        this.policy?.onTimeUpdate(video.duration, video.paused);
    }

    private async runPipelineForAweme(awemeId: string, ignoreCache: boolean): Promise<void> {
        if (this.policy && this.policy.awemeId === awemeId) {
            this.policy.markTriggered();
        }
        const lease = this.runGuard.begin(awemeId);
        if (!lease) {
            return;
        }
        const isStale = lease.isStale;

        try {
            await this.executePipelineForAweme(awemeId, ignoreCache, isStale);
        } finally {
            lease.finish();
        }
    }

    private async executePipelineForAweme(
        awemeId: string,
        ignoreCache: boolean,
        isStale: () => boolean
    ): Promise<void> {
        this.whisperProgress = undefined;
        this.setStatus("transcribing");
        const audioSnap = await fetchDouyinAudioSnapshot(awemeId);
        if (isStale()) return;

        const modelId = normalizeWhisperModelId(Config.config.whisperModelId);
        const devicePreference = Config.config.whisperDevicePreference || "auto";
        const language = Config.config.whisperLanguage || DEFAULT_WHISPER_LANGUAGE;

        const transcribeRes = await runWhisperWithPageFetchFallback({
            videoId: awemeId,
            cid: awemeId,
            audioUrls: audioSnap?.urls ?? [],
            modelId,
            devicePreference,
            language,
            ignoreCache,
            isStale,
        });

        if (isStale()) return;
        if (!transcribeRes || transcribeRes.ok === false || transcribeRes.cues.length === 0) {
            this.lastErrorCode = transcribeRes && transcribeRes.ok === false ? transcribeRes.code : null;
            this.lastErrorMessage =
                transcribeRes && transcribeRes.ok === false ? transcribeRes.message : "No speech";
            this.setStatus("error", this.lastErrorMessage);
            return;
        }
        this.lastWhisperCached = Boolean(transcribeRes.cached);
        this.lastErrorCode = null;
        this.lastErrorMessage = "";

        await this.runDetectWithCues(awemeId, transcribeRes.cues, ignoreCache, isStale);
    }

    private async runDetectWithCues(
        awemeId: string,
        cues: SubtitleCue[],
        ignoreCache: boolean,
        isStale: () => boolean
    ): Promise<void> {
        this.setStatus("inferring");
        const detectRes = await detectCuesWithCurrentConfig({
            videoID: `douyin:${awemeId}`,
            cid: awemeId,
            cues,
            ignoreCache,
            isStale,
        });

        if (isStale()) return;
        if (detectRes.ok === false) {
            this.lastErrorCode = detectRes.code;
            this.lastErrorMessage = detectRes.message;
            this.setStatus("error", this.lastErrorMessage);
            return;
        }

        this.applyDetectedResult(awemeId, detectRes);
    }

    private applyDetectedResult(awemeId: string, detectRes: LocalAiDetectSuccess): void {
        const segments = spansToLocalAiSegments({
            cid: awemeId as CID,
            uuidPrefix: `local-ai-douyin-${awemeId}`,
            spans: detectRes.spans,
        });

        this.lastDetectMeta = {
            device: detectRes.device,
            actualDevice: detectRes.actualDevice ?? detectRes.device,
            variant: detectRes.variant,
            latencyMs: detectRes.latencyMs,
            cached: Boolean(detectRes.cached),
        };
        this.detectedSegments = segments;
        this.ui.setSegments(segments);
        this.skipRunner.setSegments(segments);
        this.setStatus("done", `${segments.length} spans`);
    }
}

const controller = new DouyinSessionController();
controller.registerMessageListener();
const startDouyinController = () => {
    void initI18n().finally(() => controller.start());
};
if (Config.isReady()) {
    startDouyinController();
} else {
    void Config.ready.then(startDouyinController);
}
