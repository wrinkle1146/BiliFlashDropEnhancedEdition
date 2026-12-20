import * as React from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot, Root } from "react-dom/client";
import { tLocalAi } from "../ai/i18n";
import LocalAiSkipNoticeCard from "../components/LocalAiSkipNoticeCard";
import Config from "../config";
import { clipTimelineSegments, SegmentOverlayRenderer, TimelineSegment } from "../player/SegmentOverlayRenderer";
import { dismissStackCard, StackLayoutInfo } from "../render/SkipNoticeStack";
import { ActionType, SponsorHideType, SponsorSourceType, SponsorTime } from "../types";
import { getFormattedTime } from "../utils/formating";
import { resolveTimelineDuration } from "../utils/playerDuration";
import type { DouyinPublishedCard } from "./douyinSkipRunner";
import type { RuleEvent } from "./skipRules/types";

export type DouyinUiStatus =
    | "idle"
    | "dwelling"
    | "transcribing"
    | "inferring"
    | "done"
    | "error";

const STYLE_ELEMENT_ATTR = "data-bsb-douyin-style";
const CONTROL_BTN_ID = "bsbDouyinControlBtn";
const TOOLTIP_ID = "bsbDouyinTooltip";

const DOUYIN_SCOPED_CSS = `
#douyinPreviewbar.sbSegmentOverlay {
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    height: 4px;
    transform: translateY(-50%);
    margin: 0;
    padding: 0;
    list-style: none;
    pointer-events: none;
    z-index: 3;
    overflow: visible;
}
#douyinPreviewbar .previewbar {
    position: absolute;
    top: 0;
    bottom: 0;
    height: 100%;
    min-width: 3px;
    border-radius: 2px;
    background-color: var(--sb-category-sponsor, #00d400);
    pointer-events: none;
}
#${TOOLTIP_ID}.bsb-douyin-tooltip {
    position: fixed;
    z-index: 2147483641;
    pointer-events: none;
    display: none;
    padding: 6px 10px;
    border-radius: 6px;
    background: rgba(16, 18, 22, 0.94);
    color: #f5f7fa;
    font-size: 12px;
    line-height: 1.4;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
    border: 1px solid rgba(255, 255, 255, 0.12);
    white-space: nowrap;
}
#${TOOLTIP_ID} .bsb-douyin-tooltip-sub {
    color: #98a2b3;
    font-size: 11px;
    margin-top: 2px;
}
#${CONTROL_BTN_ID}.bsb-douyin-ctrl-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    position: relative;
    width: 40px;
    height: 40px;
    cursor: pointer;
    color: rgba(255, 255, 255, 0.9);
    background: transparent;
    border: none;
    padding: 0;
    margin: 0 2px;
    vertical-align: middle;
}
#${CONTROL_BTN_ID}.bsb-douyin-ctrl-btn:hover {
    color: #00aeec;
}
#${CONTROL_BTN_ID} .bsb-douyin-ctrl-dot {
    position: absolute;
    top: 7px;
    right: 6px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #667085;
}
#${CONTROL_BTN_ID}[data-bsb-douyin-status="dwelling"] .bsb-douyin-ctrl-dot,
#${CONTROL_BTN_ID}[data-bsb-douyin-status="transcribing"] .bsb-douyin-ctrl-dot,
#${CONTROL_BTN_ID}[data-bsb-douyin-status="inferring"] .bsb-douyin-ctrl-dot {
    background: #f59e0b;
}
#${CONTROL_BTN_ID}[data-bsb-douyin-status="done"] .bsb-douyin-ctrl-dot {
    background: #10b981;
}
#${CONTROL_BTN_ID}[data-bsb-douyin-status="error"] .bsb-douyin-ctrl-dot {
    background: #ef4444;
}
[data-e2e="feed-active-video"] > .sponsorSkipStack,
.sponsorSkipStack {
    z-index: 2147483640;
}
`;

export interface DouyinPlayerUiCallbacks {
    onControlClick?: () => void;
    onQuickJump?: (segment: TimelineSegment) => void;
    onNoticeAction?: (event: RuleEvent) => void;
    onDismissSegment?: (uuid: string) => void;
}

interface NoticePortalEntry {
    wrapper: HTMLDivElement;
    card: DouyinPublishedCard;
    closing: boolean;
}

function getDouyinNoticeLayout(host: HTMLElement): StackLayoutInfo {
    const { width, height } = host.getBoundingClientRect();
    const controls = host.querySelector("xg-controls");
    const controlsHeight = controls?.getBoundingClientRect().height || 48;
    return {
        compact: width <= 480 || height <= 270,
        bottom: Math.min(Math.max(height, 120) / 2, controlsHeight + 16),
    };
}

export class DouyinPlayerUi {
    private renderer = new SegmentOverlayRenderer();
    private slideRoot: HTMLElement | null = null;
    private video: HTMLVideoElement | null = null;
    private progressHost: HTMLElement | null = null;
    private disposeProgressListeners: (() => void) | null = null;
    private tooltipEl: HTMLDivElement | null = null;
    private controlBtn: HTMLElement | null = null;
    private styleEl: HTMLStyleElement | null = null;
    private resizeObserver: ResizeObserver | null = null;
    private segments: SponsorTime[] = [];
    private status: DouyinUiStatus = "idle";
    private statusDetail = "";
    private cards: DouyinPublishedCard[] = [];
    private noticeRoot: Root | null = null;
    private noticeEntries = new Map<string, NoticePortalEntry>();
    private noticeHost: HTMLElement | null = null;

    constructor(private readonly callbacks: DouyinPlayerUiCallbacks = {}) {}

    mountStyles(): void {
        if (this.styleEl?.isConnected) return;
        const head = document.head || document.documentElement;
        if (!head) return;
        const existing = head.querySelector<HTMLStyleElement>(`style[${STYLE_ELEMENT_ATTR}]`);
        if (existing) {
            this.styleEl = existing;
            return;
        }
        const style = document.createElement("style");
        style.setAttribute(STYLE_ELEMENT_ATTR, "1");
        style.textContent = DOUYIN_SCOPED_CSS;
        head.appendChild(style);
        this.styleEl = style;
    }

    attach(slideRoot: HTMLElement | null, video: HTMLVideoElement | null): void {
        this.mountStyles();
        const changed = slideRoot !== this.slideRoot || video !== this.video;
        if (changed) {
            this.detachHosts();
            this.slideRoot = slideRoot;
            this.video = video;
        }
        this.syncHosts();
        if (changed) {
            this.renderTimeline();
            this.renderCards();
        }
    }

    setSegments(segments: SponsorTime[]): void {
        this.segments = [...segments];
        this.renderTimeline();
    }

    setStatus(status: DouyinUiStatus, detail = ""): void {
        this.status = status;
        this.statusDetail = detail;
        this.updateControlButton();
    }

    setCards(cards: DouyinPublishedCard[]): void {
        this.cards = cards;
        this.renderCards();
    }

    syncHosts(): void {
        if (!this.video) return;
        const searchRoot: ParentNode = this.slideRoot ?? document;
        const progressEl =
            searchRoot.querySelector<HTMLElement>("xg-progress") ||
            document.querySelector<HTMLElement>("xg-progress");

        if (progressEl !== this.progressHost) {
            this.bindProgressHost(progressEl);
        }

        const box = this.slideRoot?.querySelector<HTMLElement>("xg-controls");
        if (box) {
            // Keep Douyin player container positioned so .sponsorSkipStack anchors correctly.
            if (
                this.slideRoot &&
                typeof getComputedStyle === "function" &&
                getComputedStyle(this.slideRoot).position === "static"
            ) {
                this.slideRoot.style.position = "relative";
            }
        }
        if (progressEl) {
            if (typeof getComputedStyle === "function" && getComputedStyle(progressEl).position === "static") {
                progressEl.style.position = "relative";
            }
            this.renderer.sync([{ id: "douyinPreviewbar", host: progressEl, placement: "append" }]);
        } else {
            this.renderer.sync([]);
        }

        const rightGrid =
            searchRoot.querySelector<HTMLElement>("xg-controls .xg-right-grid") ||
            document.querySelector<HTMLElement>("xg-controls .xg-right-grid");
        this.mountControlButton(rightGrid);
    }

    renderTimeline(): void {
        if (!this.video) {
            this.renderer.render([], 0);
            return;
        }
        const searchRoot: ParentNode = this.slideRoot ?? document;
        const durationLabel =
            searchRoot.querySelector("xg-icon.xgplayer-time .time-duration")?.textContent?.trim() ||
            searchRoot.querySelector(".time-duration")?.textContent?.trim();
        const duration = resolveTimelineDuration(this.video, durationLabel);

        const timelineSegments: TimelineSegment[] = this.segments
            .filter((s) => s.hidden !== SponsorHideType.Hidden)
            .map((s) => ({
            segment: s.segment as [number, number],
            category: s.category,
            actionType: s.actionType,
            unsubmitted: false,
            showLarger: s.actionType === ActionType.Poi,
            source: s.source ?? SponsorSourceType.LocalAI,
            UUID: s.UUID,
            confidence: s.confidence,
        }));
        const clipped = clipTimelineSegments(timelineSegments, duration);
        this.renderer.render(clipped, duration);
    }

    detach(): void {
        this.detachHosts();
        this.segments = [];
        this.cards = [];
        this.status = "idle";
        this.statusDetail = "";
        this.slideRoot = null;
        this.video = null;
    }

    destroy(): void {
        this.detach();
        this.styleEl?.remove();
        this.styleEl = null;
    }

    private detachHosts(): void {
        this.disposeProgressListeners?.();
        this.disposeProgressListeners = null;
        this.progressHost = null;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.tooltipEl?.remove();
        this.tooltipEl = null;
        this.renderer.remove();
        this.controlBtn?.remove();
        this.controlBtn = null;
        this.unmountAllNotices();
    }

    private bindProgressHost(progressEl: HTMLElement | null): void {
        this.disposeProgressListeners?.();
        this.disposeProgressListeners = null;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.progressHost = progressEl;
        if (!progressEl) return;

        if (!this.tooltipEl) {
            const tip = document.createElement("div");
            tip.id = TOOLTIP_ID;
            tip.className = "bsb-douyin-tooltip";
            document.body.appendChild(tip);
            this.tooltipEl = tip;
        }

        const resolveHovered = (clientX: number): TimelineSegment | null => {
            if (!this.video) return null;
            const rect = progressEl.getBoundingClientRect();
            if (rect.width <= 0) return null;
            const searchRoot: ParentNode = this.slideRoot ?? document;
            const durationLabel =
                searchRoot.querySelector("xg-icon.xgplayer-time .time-duration")?.textContent?.trim() ||
                searchRoot.querySelector(".time-duration")?.textContent?.trim();
            const duration = resolveTimelineDuration(this.video, durationLabel);
            if (duration <= 0) return null;
            const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
            const time = ratio * duration;
            return (
                this.segments
                    .filter((s) => s.hidden !== SponsorHideType.Hidden && time >= s.segment[0] && time <= s.segment[1])
                    .map((s) => ({
                        segment: s.segment as [number, number],
                        category: s.category,
                        actionType: s.actionType,
                        unsubmitted: false,
                        showLarger: false,
                        source: s.source ?? SponsorSourceType.LocalAI,
                        UUID: s.UUID,
                        confidence: s.confidence,
                    }))
                    .sort((a, b) => (a.segment[1] - a.segment[0]) - (b.segment[1] - b.segment[0]))[0] ?? null
            );
        };

        const hideTooltip = () => {
            if (this.tooltipEl) this.tooltipEl.style.display = "none";
        };

        const onMouseMove = (event: MouseEvent) => {
            if (!this.tooltipEl) return;
            const seg = resolveHovered(event.clientX);
            if (!seg) {
                hideTooltip();
                return;
            }
            const rect = progressEl.getBoundingClientRect();
            const confText =
                typeof seg.confidence === "number" ? ` (${Math.round(seg.confidence * 100)}%)` : "";
            const rangeText = `${getFormattedTime(seg.segment[0]) ?? "0:00"} - ${getFormattedTime(seg.segment[1]) ?? "0:00"}`;

            this.tooltipEl.replaceChildren();
            const title = document.createElement("div");
            title.textContent = `${tLocalAi("douyinSponsorDetected")}${confText} · ${rangeText}`;
            const sub = document.createElement("div");
            sub.className = "bsb-douyin-tooltip-sub";
            sub.textContent = "Shift + Click";
            this.tooltipEl.append(title, sub);
            this.tooltipEl.style.display = "block";
            this.tooltipEl.style.left = `${Math.max(8, Math.min(window.innerWidth - 220, event.clientX - 60))}px`;
            this.tooltipEl.style.top = `${Math.max(8, rect.top - 52)}px`;
        };

        const onClickCapture = (event: MouseEvent) => {
            if (!event.shiftKey || event.button !== 0) return;
            const seg = resolveHovered(event.clientX);
            if (!seg) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            this.callbacks.onQuickJump?.(seg);
        };

        progressEl.addEventListener("mousemove", onMouseMove);
        progressEl.addEventListener("mouseleave", hideTooltip);
        progressEl.addEventListener("click", onClickCapture, true);

        if (typeof ResizeObserver !== "undefined") {
            this.resizeObserver = new ResizeObserver(() => this.renderTimeline());
            this.resizeObserver.observe(progressEl);
        }

        this.disposeProgressListeners = () => {
            progressEl.removeEventListener("mousemove", onMouseMove);
            progressEl.removeEventListener("mouseleave", hideTooltip);
            progressEl.removeEventListener("click", onClickCapture, true);
            hideTooltip();
        };
    }

    private mountControlButton(rightGrid: HTMLElement | null): void {
        if (!rightGrid) {
            this.controlBtn?.remove();
            this.controlBtn = null;
            return;
        }
        if (this.controlBtn && this.controlBtn.parentElement === rightGrid) {
            this.updateControlButton();
            return;
        }

        this.controlBtn?.remove();
        const existing = rightGrid.querySelector<HTMLElement>(`#${CONTROL_BTN_ID}`);
        if (existing) {
            this.controlBtn = existing;
            this.updateControlButton();
            return;
        }

        const btn = document.createElement("xg-icon");
        btn.id = CONTROL_BTN_ID;
        btn.className = "xgplayer-icon bsb-douyin-ctrl-btn";
        btn.setAttribute("role", "button");
        btn.setAttribute("tabindex", "0");

        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("width", "20");
        svg.setAttribute("height", "20");
        svg.setAttribute("fill", "currentColor");
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute(
            "d",
            "M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3zm-1 14l-3.5-3.5 1.41-1.41L11 13.17l4.59-4.59L17 10l-6 6z"
        );
        svg.appendChild(path);

        const dot = document.createElement("span");
        dot.className = "bsb-douyin-ctrl-dot";

        btn.append(svg, dot);
        btn.addEventListener("pointerdown", (e) => e.stopPropagation());
        btn.addEventListener("mousedown", (e) => e.stopPropagation());
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            this.callbacks.onControlClick?.();
        });
        btn.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                this.callbacks.onControlClick?.();
            }
        });

        rightGrid.prepend(btn);
        this.controlBtn = btn;
        this.updateControlButton();
    }

    private updateControlButton(): void {
        if (!this.controlBtn) return;
        this.controlBtn.setAttribute("data-bsb-douyin-status", this.status);
        const label = this.statusDetail
            ? `BSB AI (${this.status}): ${this.statusDetail}`
            : `BSB AI (${this.status})`;
        this.controlBtn.setAttribute("title", label);
        this.controlBtn.setAttribute("aria-label", label);
    }

    private getNoticeHost(): HTMLElement | null {
        return (
            this.slideRoot ||
            document.querySelector<HTMLElement>('[data-e2e="feed-active-video"]') ||
            document.body
        );
    }

    private ensureNoticeRoot(host: HTMLElement): Root {
        if (this.noticeHost !== host) {
            this.unmountAllNotices();
            this.noticeHost = host;
        }
        if (!this.noticeRoot) {
            this.noticeRoot = createRoot(document.createDocumentFragment());
        }
        return this.noticeRoot;
    }

    private flushNoticePortals(): void {
        if (!this.noticeRoot) return;
        const portals = [...this.noticeEntries.entries()].map(([uuid, entry]) =>
            createPortal(
                React.createElement(LocalAiSkipNoticeCard, {
                    id: uuid,
                    segment: entry.card.segment,
                    ruleCard: entry.card.card,
                    noticeClock: entry.card.clock,
                    showKeybindHint: Boolean(Config.config?.skipKeybind),
                    getVideo: () => this.video,
                    getLayout: getDouyinNoticeLayout,
                    onAction: (ev) => this.callbacks.onNoticeAction?.(ev),
                    onDismissSegment: (id) => this.callbacks.onDismissSegment?.(id),
                    onClose: (id) => this.closeNotice(id),
                }),
                entry.wrapper,
                uuid
            )
        );
        flushSync(() => {
            this.noticeRoot?.render(React.createElement(React.Fragment, null, ...portals));
        });
    }

    private removeNoticeEntry(uuid: string, keepRoot = false): void {
        const entry = this.noticeEntries.get(uuid);
        if (!entry) return;
        this.noticeEntries.delete(uuid);
        this.flushNoticePortals();
        entry.wrapper.remove();
        if (!keepRoot && this.noticeEntries.size === 0 && this.noticeRoot) {
            this.noticeRoot.unmount();
            this.noticeRoot = null;
        }
    }

    private closeNotice(uuid: string): void {
        const entry = this.noticeEntries.get(uuid);
        if (!entry || entry.closing) return;
        entry.closing = true;
        dismissStackCard(entry.wrapper, () => this.removeNoticeEntry(uuid));
    }

    private unmountAllNotices(): void {
        const entries = [...this.noticeEntries.values()];
        this.noticeEntries.clear();
        if (this.noticeRoot) {
            flushSync(() => {
                this.noticeRoot?.render(null);
            });
            this.noticeRoot.unmount();
            this.noticeRoot = null;
        }
        entries.forEach((entry) => entry.wrapper.remove());
        this.noticeHost = null;
    }

    private renderCards(): void {
        const activeCards = this.cards.filter(({ card, clock }) => card.show && (!clock || clock.read() > 0));
        if (activeCards.length === 0) {
            if (this.noticeEntries.size === 0) return;
            for (const uuid of [...this.noticeEntries.keys()]) {
                this.closeNotice(uuid);
            }
            return;
        }

        const host = this.getNoticeHost();
        if (!host) return;
        this.ensureNoticeRoot(host);

        const activeIds = new Set<string>(activeCards.map((c) => c.segment.UUID));
        for (const uuid of [...this.noticeEntries.keys()]) {
            if (!activeIds.has(uuid)) {
                this.closeNotice(uuid);
            }
        }

        for (const card of activeCards) {
            const uuid = card.segment.UUID;
            const existing = this.noticeEntries.get(uuid);
            if (existing && !existing.closing) {
                existing.card = card;
                existing.wrapper.dataset.cardPhase = card.card.phase;
            } else {
                if (existing) {
                    this.removeNoticeEntry(uuid, true);
                }
                const wrapper = document.createElement("div");
                wrapper.className = "sponsorSkipNoticeContainer";
                wrapper.id = `sponsorSkipNoticeContainer${uuid}`;
                wrapper.dataset.segmentId = uuid;
                wrapper.dataset.cardPhase = card.card.phase;
                host.prepend(wrapper);
                this.noticeEntries.set(uuid, { wrapper, card, closing: false });
            }
        }

        this.ensureNoticeRoot(host);
        this.flushNoticePortals();
    }
}
