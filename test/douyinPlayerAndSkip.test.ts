/** @jest-environment jsdom */

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        config: {
            localAiEnabled: true,
            whisperEnabled: true,
            douyinEnabled: true,
            localAiSkipOption: 2, // AutoSkip
            disableSkipping: false,
            autoSkipOnMusicVideos: false,
            manualSkipOnFullVideo: false,
            muteSegments: true,
            minDuration: 0,
            enableSpeedUp: false,
            speedUpPlaybackRate: 2,
            skipOnSeekToSegment: true,
            advanceSkipNotice: false,
            skipNoticeDurationBefore: 0,
            skipNoticeDuration: 5,
            noticeVisibilityMode: 0,
            dontShowNotice: false,
            previewIncludeOtherSegments: false,
            skipResumeAction: "continue",
            speedUpResumeAction: "continue",
            colorPalette: {
                red: "#ff4444",
                white: "#ffffff",
                locked: "#ffc83d",
            },
            barTypes: {
                sponsor: { color: "#00d400", opacity: "0.7" },
            },
        },
        isReady: () => true,
        configSyncListeners: [],
    },
}));

import Config from "../src/config";
import { DouyinPlayerUi } from "../src/content/douyinPlayerUi";
import { DouyinSkipRunner } from "../src/content/douyinSkipRunner";
import { ActionType, Category, CategorySkipOption, CID, SegmentUUID, SponsorSourceType, SponsorTime } from "../src/types";

function makeDouyinDom(awemeId = "7719803219974638867", duration = 180) {
    document.body.innerHTML = `
        <div data-e2e="feed-active-video" data-e2e-vid="${awemeId}">
            <video></video>
            <xg-controls>
                <xg-icon class="xgplayer-time">
                    <span class="time-current">00:00</span>
                    <span class="time-duration">03:00</span>
                </xg-icon>
                <div class="xg-right-grid">
                    <xg-icon class="xgplayer-fullscreen"></xg-icon>
                </div>
            </xg-controls>
            <xg-progress>
                <xg-outer>
                    <xg-inners class="progress-list">
                        <xg-inner class="xgplayer-progress-inner"></xg-inner>
                    </xg-inners>
                </xg-outer>
            </xg-progress>
        </div>
    `;
    const slide = document.querySelector<HTMLElement>('[data-e2e="feed-active-video"]')!;
    const video = slide.querySelector<HTMLVideoElement>("video")!;
    Object.defineProperty(video, "duration", { value: duration, configurable: true });
    Object.defineProperty(video, "paused", { value: false, configurable: true });
    let cur = 0;
    Object.defineProperty(video, "currentTime", {
        get: () => cur,
        set: (v: number) => { cur = v; },
        configurable: true,
    });
    const progress = slide.querySelector<HTMLElement>("xg-progress")!;
    progress.getBoundingClientRect = () => ({
        left: 0, right: 1000, top: 800, bottom: 812, width: 1000, height: 12, x: 0, y: 800, toJSON: () => ({}),
    });
    return { slide, video, progress };
}

function makeSegment(start = 115, end = 135): SponsorTime {
    return {
        cid: "7719803219974638867" as CID,
        segment: [start, end],
        UUID: "local-ai-douyin-7719803219974638867-0" as SegmentUUID,
        category: "sponsor" as Category,
        actionType: ActionType.Skip,
        source: SponsorSourceType.LocalAI,
        confidence: 0.98,
    };
}

describe("DouyinPlayerUi", () => {
    beforeAll(() => {
        if (typeof globalThis.DOMMatrixReadOnly === "undefined") {
            (globalThis as Record<string, unknown>).DOMMatrixReadOnly = class {
                m42 = 0;
            };
        }
        if (typeof window.matchMedia !== "function") {
            window.matchMedia = (() => ({
                matches: true,
                addListener: () => undefined,
                removeListener: () => undefined,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
                dispatchEvent: () => false,
                media: "",
                onchange: null,
            })) as unknown as typeof window.matchMedia;
        }
        if (typeof globalThis.ResizeObserver === "undefined") {
            (globalThis as Record<string, unknown>).ResizeObserver = class {
                observe() {}
                unobserve() {}
                disconnect() {}
            };
        }
        const messages: Record<string, string> = {
            category_sponsor_short: "赞助广告",
            category_sponsor: "赞助广告",
            skip: "跳过",
            unskip: "取消跳过",
            skipped: "已跳过 {0}",
            skipping: "{0}",
            NoticeTimeAfterSkip: "{seconds}秒",
            localAi_dismissSegment: "忽略该片段",
            expandSkipNotices: "展开跳过提示",
            close: "关闭",
        };
        (globalThis as Record<string, unknown>).chrome = {
            i18n: {
                getMessage: (key: string) => messages[key] ?? "",
            },
            runtime: {
                getURL: (p: string) => `chrome-extension://test/${p}`,
            },
        };
    });

    beforeEach(() => {
        document.head.innerHTML = "";
        document.body.innerHTML = "";
    });

    test("renders #douyinPreviewbar on xg-progress, injects control button, and cleans up on detach", () => {
        const { slide, video } = makeDouyinDom();
        const onControlClick = jest.fn();
        const ui = new DouyinPlayerUi({ onControlClick });

        ui.attach(slide, video);
        ui.setStatus("done", "1 span");
        ui.setSegments([makeSegment(90, 108)]); // 50%..60% of 180s

        const bar = slide.querySelector("#douyinPreviewbar");
        expect(bar).not.toBeNull();
        const items = bar!.querySelectorAll("li.previewbar");
        expect(items).toHaveLength(1);
        expect((items[0] as HTMLElement).style.left).toBe("50%");
        expect((items[0] as HTMLElement).style.right).toBe("40%");

        const btn = slide.querySelector<HTMLElement>("#bsbDouyinControlBtn");
        expect(btn).not.toBeNull();
        expect(btn!.getAttribute("data-bsb-douyin-status")).toBe("done");
        expect(slide.querySelector(".xg-right-grid")!.firstElementChild).toBe(btn);
        btn!.click();
        expect(onControlClick).toHaveBeenCalledTimes(1);

        ui.detach();
        expect(slide.querySelector("#douyinPreviewbar")).toBeNull();
        expect(slide.querySelector("#bsbDouyinControlBtn")).toBeNull();
    });

    test("shows tooltip on xg-progress hover and triggers Shift+Click quick jump", () => {
        const { slide, video, progress } = makeDouyinDom();
        const onQuickJump = jest.fn();
        const ui = new DouyinPlayerUi({ onQuickJump });
        ui.attach(slide, video);
        ui.setSegments([makeSegment(90, 108)]); // x=500..600

        progress.dispatchEvent(new MouseEvent("mousemove", { clientX: 550, bubbles: true }));
        const tip = document.getElementById("bsbDouyinTooltip")!;
        expect(tip.style.display).toBe("block");
        expect(tip.textContent).toContain("98%");

        progress.dispatchEvent(new MouseEvent("click", { clientX: 550, shiftKey: true, button: 0, bubbles: true }));
        expect(onQuickJump).toHaveBeenCalledTimes(1);
        expect(onQuickJump.mock.calls[0][0].segment).toEqual([90, 108]);

        progress.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
        expect(tip.style.display).toBe("none");
        ui.destroy();
    });
});

describe("DouyinSkipRunner + notice cards", () => {
    beforeEach(() => {
        document.head.innerHTML = "";
        document.body.innerHTML = "";
        Config.config.localAiSkipOption = CategorySkipOption.AutoSkip;
    });

    test("auto-skips sponsor segment, shows unskip notice, and unskips back to segment start", () => {
        const { slide, video } = makeDouyinDom("7719803219974638867", 180);
        const seeks: number[] = [];
        let ui: DouyinPlayerUi;

        const runner = new DouyinSkipRunner({
            seekVideo: (_id, vid, target) => {
                seeks.push(target);
                vid.currentTime = target;
            },
            onCardsChanged: (cards) => ui.setCards(cards),
        });
        ui = new DouyinPlayerUi({
            onNoticeAction: (ev) => runner.action(ev),
        });

        ui.attach(slide, video);
        const seg = makeSegment(115, 135);
        ui.setSegments([seg]);
        runner.attach("7719803219974638867", video, [seg]);

        // Enter sponsor segment
        video.currentTime = 116;
        video.dispatchEvent(new Event("timeupdate"));

        expect(seeks).toEqual([135]);
        expect(video.currentTime).toBe(135);

        const noticeCard = slide.querySelector(".sponsorSkipStackCard");
        expect(noticeCard).not.toBeNull();
        expect(slide.querySelector(".sponsorSkipNoticeContainer")?.getAttribute("data-card-phase")).toBe("completed");
        expect(noticeCard!.querySelector(".sponsorSkipMessage")?.textContent).toContain("[AI]");

        // Click Unskip -> jumps back to 115
        const unskipBtn = noticeCard!.querySelector<HTMLButtonElement>('[data-bsb-action="undo"]')!;
        expect(unskipBtn).not.toBeNull();
        unskipBtn.click();

        expect(seeks).toEqual([135, 115]);
        expect(video.currentTime).toBe(115);

        runner.reset();
        ui.destroy();
    });

    test("manual skip mode shows skip button and jumps only on click", () => {
        Config.config.localAiSkipOption = CategorySkipOption.ManualSkip;
        const { slide, video } = makeDouyinDom("7719803219974638867", 180);
        const seeks: number[] = [];
        let ui: DouyinPlayerUi;

        const runner = new DouyinSkipRunner({
            seekVideo: (_id, vid, target) => {
                seeks.push(target);
                vid.currentTime = target;
            },
            onCardsChanged: (cards) => ui.setCards(cards),
        });
        ui = new DouyinPlayerUi({
            onNoticeAction: (ev) => runner.action(ev),
        });

        ui.attach(slide, video);
        const seg = makeSegment(60, 80);
        runner.attach("7719803219974638867", video, [seg]);

        video.currentTime = 62;
        video.dispatchEvent(new Event("timeupdate"));
        expect(seeks).toEqual([]);

        const skipBtn = slide.querySelector<HTMLButtonElement>('[data-bsb-action="skip"]')!;
        expect(skipBtn).not.toBeNull();

        // Repeated timeupdate ticks while the card is unchanged must keep the same button DOM node
        // so human clicks are not dropped between mousedown and mouseup.
        video.currentTime = 63;
        video.dispatchEvent(new Event("timeupdate"));
        video.currentTime = 64;
        video.dispatchEvent(new Event("timeupdate"));
        expect(slide.querySelector<HTMLButtonElement>('[data-bsb-action="skip"]')).toBe(skipBtn);
        expect(skipBtn.isConnected).toBe(true);

        skipBtn.click();
        expect(seeks).toEqual([80]);

        runner.reset();
        ui.destroy();
    });
});
