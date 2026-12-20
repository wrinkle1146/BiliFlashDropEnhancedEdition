import Config from "../config";
import type { DouyinPlayerSeekReply } from "../document/douyinPlayerBridge";
import { NoticeClock } from "../notices/NoticeClock";
import { CategorySkipOption, SponsorHideType, SponsorTime } from "../types";
import { getPropertyFromWindow } from "../utils/injectedScriptMessageUtils";
import { evaluateRules } from "./skipRules/engine";
import { primaryAction } from "./skipRules/intents";
import { transitionPlayback } from "./skipRules/playback";
import { policyPreferences, rulePreferences } from "./skipRules/preferences";
import { emptyRuleState, Policy, RuleCard, RuleEvent, RuleInput, RulePlan, RuleSegment, RuleState } from "./skipRules/types";

export interface DouyinPublishedCard {
    readonly segment: SponsorTime;
    readonly card: RuleCard;
    readonly clock?: NoticeClock;
}

export interface DouyinSkipRunnerCallbacks {
    onCardsChanged?: (cards: DouyinPublishedCard[]) => void;
    onSeekedSkip?: (segments: SponsorTime[], savedSec: number) => void;
    seekVideo?: (awemeId: string, video: HTMLVideoElement, targetTime: number) => Promise<void> | void;
}

export async function seekDouyinPlayer(
    awemeId: string,
    video: HTMLVideoElement,
    targetTime: number
): Promise<void> {
    const clamped = Math.max(0, Number(targetTime) || 0);
    const reply = await getPropertyFromWindow<DouyinPlayerSeekReply>(
        {
            sendType: "douyinSeekPlayer",
            responseType: "returnDouyinSeekPlayer",
        },
        { awemeId, time: clamped },
        180
    );
    if (!reply?.ok) {
        video.currentTime = clamped;
    }
}

export class DouyinSkipRunner {
    private awemeId = "";
    private video: HTMLVideoElement | null = null;
    private segments: SponsorTime[] = [];
    private state: RuleState = emptyRuleState();
    private plan?: RulePlan;
    private timer?: ReturnType<typeof setTimeout>;
    private disposeVideo?: () => void;
    private waiting = false;
    private ownedSeek?: number;
    private rate?: { original: number; target: number };
    private muted?: { original: boolean };
    private published = new Map<string, { card: RuleCard; clock?: NoticeClock }>();

    constructor(private readonly callbacks: DouyinSkipRunnerCallbacks = {}) {}

    attach(awemeId: string, video: HTMLVideoElement | null, segments: SponsorTime[] = []): void {
        if (awemeId !== this.awemeId || video !== this.video) {
            this.reset();
            this.awemeId = awemeId;
            this.video = video;
            this.segments = [...segments];
            if (video) {
                this.bindVideoListeners(video);
            }
        } else {
            this.segments = [...segments];
        }
        this.run({ kind: "data" });
    }

    setSegments(segments: SponsorTime[]): void {
        this.segments = [...segments];
        this.run({ kind: "data" });
    }

    refreshConfig(): void {
        this.run({ kind: "data" });
    }

    action(event: RuleEvent): void {
        this.run(event);
    }

    toggleSkip(id?: string, forceSeek = false): boolean {
        if (!this.video) return false;
        let targetId = id;
        if (targetId === undefined) {
            targetId = [...this.published]
                .reverse()
                .find(([, entry]) => entry.card.show && (!entry.clock || entry.clock.read() > 0))?.[0];
        }
        if (!targetId) return false;
        const visit = this.state.visits[targetId];
        if (!visit?.phase) return false;
        this.action(primaryAction(targetId, visit, forceSeek));
        return true;
    }

    getPublishedCards(): DouyinPublishedCard[] {
        const list: DouyinPublishedCard[] = [];
        for (const [id, entry] of this.published) {
            if (!entry.card.show) continue;
            if (entry.clock && entry.clock.read() === 0) continue;
            const segment = this.segments.find((s) => s.UUID === id);
            if (!segment) continue;
            list.push({ segment, card: entry.card, clock: entry.clock });
        }
        return list;
    }

    reset(): void {
        this.detachVideo();
        this.awemeId = "";
        this.segments = [];
        this.state = emptyRuleState();
        this.plan = undefined;
        this.published.clear();
        this.callbacks.onCardsChanged?.([]);
    }

    private bindVideoListeners(video: HTMLVideoElement): void {
        const listeners: Array<[string, EventListener]> = [];
        const on = (name: string, fn: () => void) => {
            video.addEventListener(name, fn);
            listeners.push([name, fn]);
        };
        on("seeking", () => {
            if (this.ownedSeek !== undefined && Math.abs(video.currentTime - this.ownedSeek) < 0.5) {
                return;
            }
            this.ownedSeek = undefined;
            for (const entry of this.published.values()) entry.clock?.reset(0);
            this.run({ kind: "seek" });
        });
        on("seeked", () => {
            this.ownedSeek = undefined;
            this.waiting = false;
            this.run({ kind: "time" });
        });
        on("timeupdate", () => this.run({ kind: "time" }));
        on("pause", () => this.run({ kind: "pause" }));
        on("waiting", () => {
            this.waiting = true;
            this.run({ kind: "pause" });
        });
        on("playing", () => {
            this.waiting = false;
            this.run({ kind: "resume" });
        });
        on("ratechange", () => {
            if (!this.rate || video.playbackRate === this.rate.target) return;
            this.rate = undefined;
            const ids = Object.entries(this.state.visits)
                .filter(([, visit]) => visit.phase === "speeding")
                .map(([id]) => id);
            this.action({ kind: "user-rate", ids });
        });
        on("volumechange", () => {
            if (!this.muted || video.muted) return;
            this.muted = undefined;
            for (const [id, visit] of Object.entries(this.state.visits)) {
                if (visit.phase === "muted") this.action({ kind: "deny", id });
            }
        });
        this.disposeVideo = () => listeners.forEach(([name, fn]) => video.removeEventListener(name, fn));
    }

    private snapshot(video: HTMLVideoElement): RuleInput {
        const cfg = Config.config;
        const enabled = Boolean(cfg.localAiEnabled && cfg.whisperEnabled && cfg.douyinEnabled);
        const skipOption = cfg.localAiSkipOption ?? CategorySkipOption.ManualSkip;
        const policies: Record<number, Policy> = { [-1]: "ignore", 0: "mark", 1: "manual", 2: "auto" };
        const policy: Policy = !enabled ? "ignore" : (policies[skipOption] ?? "manual");

        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
        const ruleSegments: RuleSegment[] = this.segments.map((s) => ({
            id: s.UUID,
            start: s.segment[0],
            end: Math.min(s.segment[1], duration),
            action: s.actionType,
            category: s.category,
            policy,
            hidden: s.hidden !== undefined && s.hidden !== SponsorHideType.MinimumDuration,
        }));

        return {
            policySettings: policyPreferences(cfg),
            time: video.currentTime,
            paused: video.paused,
            waiting: this.waiting,
            disabled: Boolean(cfg.disableSkipping) || !enabled,
            ...rulePreferences(cfg),
            editing: false,
            previewId: undefined,
            segments: ruleSegments,
        };
    }

    private run(event: RuleEvent): void {
        const video = this.video;
        if (!video) return;
        clearTimeout(this.timer);

        const input = this.snapshot(video);
        const plan = evaluateRules(this.state, input, event);
        this.state = plan.state;
        this.plan = plan;

        this.applyPlayback(video, plan, input);
        this.publish(plan);

        if (plan.seek) {
            const target = plan.seek.time;
            const from = video.currentTime;
            const originalRate = this.rate?.original ?? video.playbackRate ?? 1;
            const seekReason = plan.seek.reason;
            const seekIds = [...plan.seek.ids];
            this.ownedSeek = target;

            const performSeek = this.callbacks.seekVideo
                ? this.callbacks.seekVideo(this.awemeId, video, target)
                : seekDouyinPlayer(this.awemeId, video, target);

            const finishSeek = () => {
                if (this.video !== video) return;
                if (seekReason === "skip") {
                    const skippedSegs = this.segments.filter((s) => seekIds.includes(s.UUID));
                    this.callbacks.onSeekedSkip?.(skippedSegs, Math.max(0, target - from) / Math.max(0.1, originalRate));
                    this.run({ kind: "applied", ids: seekIds });
                } else {
                    this.run({ kind: "handoff" });
                }
            };

            if (performSeek && typeof (performSeek as Promise<void>).then === "function") {
                // Optimistically synchronize video.currentTime if MAIN-world bridge isn't immediate,
                // then finalize after bridge resolves.
                void (performSeek as Promise<void>).then(finishSeek);
                return;
            }
            if (Math.abs(video.currentTime - target) < 0.5) {
                finishSeek();
                return;
            }
        }

        const boundaries = input.segments.flatMap((s) => [s.start, s.end]).filter((t) => t > input.time);
        if (boundaries.length > 0) {
            const next = Math.min(...boundaries);
            const delay =
                input.paused || input.waiting
                    ? 120
                    : Math.max(16, Math.min(120, ((next - input.time) * 1000) / Math.max(0.25, video.playbackRate)));
            this.timer = setTimeout(() => this.run({ kind: "time" }), delay);
        }
    }

    private applyPlayback(
        video: HTMLVideoElement,
        plan: Pick<RulePlan, "retain" | "speed" | "mute">,
        input: Pick<RuleInput, "paused" | "waiting">
    ): void {
        const next = transitionPlayback(
            {
                rate: video.playbackRate,
                muted: video.muted,
                speed: this.rate,
                mute: this.muted,
            },
            plan,
            input,
            Config.config.speedUpPlaybackRate
        );
        this.rate = next.speed;
        this.muted = next.mute;
        if (video.playbackRate !== next.rate) video.playbackRate = next.rate;
        if (video.muted !== next.muted) video.muted = next.muted;
    }

    private publish(plan: RulePlan): void {
        const noticeMs = Math.max(1000, (Config.config.skipNoticeDuration || 4) * 1000);
        let changed = false;
        for (const [id, card] of Object.entries(plan.cards)) {
            const previous = this.published.get(id);
            if (JSON.stringify(previous?.card) === JSON.stringify(card)) continue;
            const clock =
                card.phase !== "completed"
                    ? undefined
                    : previous?.card.phase === card.phase && previous.card.visit === card.visit
                        ? previous.clock
                        : new NoticeClock(noticeMs);
            this.published.delete(id);
            this.published.set(id, { card, clock });
            if (!card.show) clock?.setPaused(false);
            changed = true;
        }
        for (const id of this.published.keys()) {
            if (!plan.cards[id]) {
                this.published.delete(id);
                changed = true;
            }
        }
        if (changed) {
            this.callbacks.onCardsChanged?.(this.getPublishedCards());
        }
    }

    private restore(): void {
        if (!this.video) return;
        this.applyPlayback(
            this.video,
            { retain: { speed: false, mute: false }, speed: [], mute: [] },
            { paused: false, waiting: false }
        );
    }

    private detachVideo(): void {
        clearTimeout(this.timer);
        this.disposeVideo?.();
        this.disposeVideo = undefined;
        this.restore();
        this.video = null;
        this.waiting = false;
        this.ownedSeek = undefined;
    }
}
