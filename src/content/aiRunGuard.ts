export interface RunLease {
    readonly key: string;
    readonly seq: number;
    /** True if this run was cancelled, superseded, or the active video changed. */
    readonly isStale: () => boolean;
    /** Release the active-run lock when finished (idempotent, only clears if still current). */
    readonly finish: () => void;
}

export interface VideoRunGuardOptions {
    /** Return the page's currently active video key (e.g. `videoID` or `awemeId`). */
    readonly getCurrentKey: () => string | null | undefined;
    /** Called when an active in-flight run is cancelled (e.g. to notify background `whisperCancel`). */
    readonly onCancel?: (videoKey: string) => void;
}

/**
 * Shared content-side run guard for Bilibili (`localAiManager`) and Douyin (`douyinAdapter`).
 * - Prevents duplicate concurrent runs for the same video (ignore-while-running).
 * - Invalidates stale in-flight completions on navigation, reset, or preemption.
 * - Fires `onCancel(videoKey)` when an active run is cancelled or superseded.
 */
export class VideoRunGuard {
    private seq = 0;
    private activeKey: string | null = null;
    private activeSeq: number | null = null;

    constructor(private readonly options: VideoRunGuardOptions) {}

    isRunning(videoKey?: string): boolean {
        if (this.activeSeq === null || this.activeKey === null) return false;
        return videoKey === undefined || this.activeKey === videoKey;
    }

    begin(videoKey: string, opts?: { allowPreempt?: boolean }): RunLease | null {
        if (this.isRunning(videoKey) && !opts?.allowPreempt) {
            return null;
        }
        if (this.activeKey !== null && this.activeSeq !== null) {
            const prevKey = this.activeKey;
            this.activeKey = null;
            this.activeSeq = null;
            this.options.onCancel?.(prevKey);
        }

        const mySeq = ++this.seq;
        this.activeKey = videoKey;
        this.activeSeq = mySeq;

        return {
            key: videoKey,
            seq: mySeq,
            isStale: () => mySeq !== this.seq || this.options.getCurrentKey() !== videoKey,
            finish: () => {
                if (this.activeSeq === mySeq) {
                    this.activeKey = null;
                    this.activeSeq = null;
                }
            },
        };
    }

    cancel(): void {
        this.seq += 1;
        if (this.activeKey !== null && this.activeSeq !== null) {
            const prevKey = this.activeKey;
            this.activeKey = null;
            this.activeSeq = null;
            this.options.onCancel?.(prevKey);
        }
    }
}
