export interface DouyinTriggerConfig {
    /** Minimum accumulated active playback seconds before triggering transcription. Default: 8s. */
    readonly triggerDelaySec: number;
    /** Videos shorter than this duration (seconds) are skipped. Default: 20s. */
    readonly minVideoDurationSec: number;
    /** Minimum accumulated playback ratio (0–100%) before triggering. Default: 10%. */
    readonly minPlayRatioPct: number;
}

export type DouyinTickResult =
    | "triggered"
    | "waiting"
    | "skipped-too-short"
    | "already-triggered"
    | "cancelled";

export interface DouyinTriggerSnapshot {
    readonly awemeId: string;
    readonly videoDurationSec: number;
    readonly accPlayedSec: number;
    readonly triggered: boolean;
    readonly cancelled: boolean;
}

const MAX_NORMAL_TICK_MS = 2000;

/**
 * Per-video playback dwell state machine for Douyin short-video feeds.
 * Tracks actual played wall-clock time (excluding pauses and seek jumps) so rapid
 * feed swiping never triggers wasted Whisper transcriptions.
 */
export class DouyinTriggerPolicy {
    private videoDurationSec = 0;
    private accPlayedSec = 0;
    private lastTickAt: number | null = null;
    private triggered = false;
    private cancelled = false;

    constructor(
        public readonly awemeId: string,
        private readonly config: DouyinTriggerConfig,
        private readonly callbacks?: {
            onTrigger?: (awemeId: string, snapshot: DouyinTriggerSnapshot) => void;
            onCancel?: (awemeId: string) => void;
        },
        private readonly now: () => number = () => Date.now()
    ) {}

    getSnapshot(): DouyinTriggerSnapshot {
        return {
            awemeId: this.awemeId,
            videoDurationSec: this.videoDurationSec,
            accPlayedSec: Number(this.accPlayedSec.toFixed(3)),
            triggered: this.triggered,
            cancelled: this.cancelled,
        };
    }

    onTimeUpdate(videoDurationSec: number, isPaused = false): DouyinTickResult {
        if (this.cancelled) return "cancelled";
        if (this.triggered) return "already-triggered";

        if (Number.isFinite(videoDurationSec) && videoDurationSec > 0) {
            this.videoDurationSec = videoDurationSec;
        }
        if (this.videoDurationSec <= 0 || this.videoDurationSec < this.config.minVideoDurationSec) {
            return "skipped-too-short";
        }

        if (isPaused) {
            this.lastTickAt = null;
            return "waiting";
        }

        const ts = this.now();
        if (this.lastTickAt !== null) {
            const wallDeltaMs = ts - this.lastTickAt;
            if (wallDeltaMs > 0 && wallDeltaMs < MAX_NORMAL_TICK_MS) {
                this.accPlayedSec += Math.min(wallDeltaMs / 1000, MAX_NORMAL_TICK_MS / 1000);
            }
        }
        this.lastTickAt = ts;

        const playedPct = (this.accPlayedSec / this.videoDurationSec) * 100;
        if (
            this.accPlayedSec >= this.config.triggerDelaySec &&
            playedPct >= this.config.minPlayRatioPct
        ) {
            this.triggered = true;
            this.callbacks?.onTrigger?.(this.awemeId, this.getSnapshot());
            return "triggered";
        }

        return "waiting";
    }

    onPause(): void {
        this.lastTickAt = null;
    }

    onSeeked(): void {
        // Do not credit seek jumps to played duration.
        this.lastTickAt = null;
    }

    /**
     * Suppress the automatic dwell trigger when transcription has already been
     * started manually (e.g. control button click, popup refresh, or redetect).
     */
    markTriggered(): void {
        this.triggered = true;
        this.lastTickAt = null;
    }

    cancel(): void {
        if (this.cancelled) return;
        this.cancelled = true;
        this.lastTickAt = null;
        this.callbacks?.onCancel?.(this.awemeId);
    }
}

export type BilibiliWhisperTriggerDecision = "auto" | "confirm" | "suppressed";

/**
 * Decide whether a subtitle-less Bilibili video should auto-start Whisper transcription
 * or prompt the user with a confirmation banner first.
 *
 * Semantics for `thresholdSec`:
 * - `< 0` (e.g. `-1`): always ask confirmation before transcribing.
 * - `0`: always auto-transcribe without confirmation.
 * - `> 0` (default `600` = 10 min): auto-transcribe when duration < threshold (or unknown),
 *   require confirmation when duration >= threshold.
 */
export function evaluateBilibiliWhisperTrigger(params: {
    bvid: string;
    durationSec: number;
    thresholdSec: number;
    suppressedBvids?: ReadonlySet<string>;
}): BilibiliWhisperTriggerDecision {
    if (params.suppressedBvids?.has(params.bvid)) {
        return "suppressed";
    }
    if (params.thresholdSec < 0) {
        return "confirm";
    }
    if (params.thresholdSec === 0) {
        return "auto";
    }
    const dur = Number.isFinite(params.durationSec) && params.durationSec > 0 ? params.durationSec : 0;
    if (dur === 0 || dur < params.thresholdSec) {
        return "auto";
    }
    return "confirm";
}
