/** @jest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { ActionType, Category, CID, SegmentUUID, SponsorHideType, SponsorSourceType, SponsorTime } from "../src/types";

const ruleActionMock = jest.fn();

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        config: {
            skipNoticeDuration: 4,
            noticeVisibilityMode: 0,
            barTypes: {
                sponsor: { color: "#00d400" },
            },
            skipKeybind: { key: "Enter" },
            colorPalette: {
                red: "#ff0000",
                white: "#ffffff",
                locked: "#ffc83d",
            },
        },
        configSyncListeners: [],
    },
}));

jest.mock("../src/content/skipRules/bridge", () => ({
    getRuleRuntime: () => ({
        action: ruleActionMock,
    }),
}));

jest.mock("../src/render/SkipNoticeStack", () => ({
    registerStackCard: () => jest.fn(),
    expandStackCard: jest.fn(),
    setStackCardExpanded: jest.fn(),
}));

jest.mock("../src/player/PlayerSurface", () => ({
    getPlayerSurface: () => ({
        noticeLayout: () => ({ compact: false }),
    }),
}));

jest.mock("../src/utils/video", () => ({
    getVideo: () => ({
        currentTime: 10,
        playbackRate: 1,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
    }),
    getVideoID: () => "BV1aiNotice+100",
    getCid: () => "100",
}));

jest.mock("../src/utils/categoryUtils", () => ({
    categoryDisplayName: () => "赞助/恰饭",
    getAdvanceSkipText: () => "即将跳过赞助/恰饭",
    getSkippingText: () => "跳过赞助/恰饭?",
}));

describe("SkipNoticeComponent for LocalAI segments", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        ruleActionMock.mockReset();
        Object.assign(globalThis, {
            IS_REACT_ACT_ENVIRONMENT: true,
            chrome: {
                runtime: {
                    getURL: (path: string) => `chrome-extension://test/${path}`,
                },
                i18n: {
                    getMessage: (key: string) => {
                        const table: Record<string, string> = {
                            localAi_dismissSegment: "忽略此段",
                            localAi_convertToSubmitting: "转为待提交",
                            skip: "跳过",
                            unskip: "取消跳过",
                        };
                        return table[key] ?? key;
                    },
                },
            },
        });
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    });

    test("renders dismiss button only and never offers convert-to-submitting for LocalAI segments", async () => {
        const { createContentApp } = await import("../src/content/app");
        const { CONTENT_EVENTS } = await import("../src/content/app/events");
        const app = createContentApp();
        const emittedUpdates: unknown[] = [];
        app.bus.on(CONTENT_EVENTS.SEGMENT_UPDATED, (payload) => emittedUpdates.push(payload));

        const SkipNoticeComponent = (await import("../src/components/SkipNoticeComponent")).default;
        const addSubmittingSegment = jest.fn();
        const closeListener = jest.fn();
        const aiSegment: SponsorTime = {
            cid: "100" as CID,
            segment: [10, 25],
            UUID: "local-ai-1" as SegmentUUID,
            category: "sponsor" as Category,
            actionType: ActionType.Skip,
            source: SponsorSourceType.LocalAI,
        };

        await act(async () => {
            root.render(
                React.createElement(SkipNoticeComponent, {
                    id: "local-ai-notice",
                    revision: 1,
                    segments: [aiSegment],
                    ruleCard: {
                        visit: 1,
                        phase: "upcoming",
                        automatic: true,
                        clock: { kind: "display" },
                    } as never,
                    contentContainer: () =>
                        ({
                            addSubmittingSegment,
                            resetSponsorSubmissionNotice: jest.fn(),
                            dontShowNoticeAgain: jest.fn(),
                            lockedCategories: [],
                        }) as never,
                    closeListener,
                    onInteractionChange: jest.fn(),
                })
            );
        });

        expect(container.textContent).toContain("[AI]");
        const buttons = Array.from(container.querySelectorAll("button"));
        const labels = buttons.map((btn) => btn.textContent);
        expect(labels).toContain("忽略此段");
        expect(labels).not.toContain("转为待提交");
        expect(labels).not.toContain("localAi_convertToSubmitting");

        const dismissButton = buttons.find((btn) => btn.textContent === "忽略此段");
        expect(dismissButton).toBeDefined();

        await act(async () => {
            dismissButton!.click();
        });

        expect(ruleActionMock).toHaveBeenCalledWith({ kind: "dismiss", id: aiSegment.UUID });
        expect(aiSegment.hidden).toBe(SponsorHideType.Hidden);
        expect(emittedUpdates).toHaveLength(1);
        expect(closeListener).toHaveBeenCalledTimes(1);
        expect(addSubmittingSegment).not.toHaveBeenCalled();
    });
});
