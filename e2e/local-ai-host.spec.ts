import { expect, test } from "./fixtures/extension";
import { defaultMockBvid, routeMockBilibiliVideoPage } from "./support/bilibiliPage";
import { writeSyncStorage } from "./support/extensionStorage";
import { openEmbeddedPopup } from "./support/popup";
import { waitForBilibiliContentScript } from "./support/submissionNotice";

test("resumes chunked Local AI batches after host eviction and renders AI segments on progress bar", async ({
    extensionPage: page,
    extensionContext,
    extensionServiceWorker,
    sendContentMessage,
}) => {
    await writeSyncStorage(extensionServiceWorker, {
        localAiEnabled: true,
        localAiTriggerMode: "offlineOnly",
        autoHideInfoButton: false,
    });

    // Inject a deterministic MockHost into the dev Service Worker via __BSB_LOCAL_AI_MOCK_HOST__.
    // Total 10 windows in batches of 3: batch 1 ([0..3)) succeeds, batch 2 ([3..6)) fails once
    // with host eviction, then automatic resume finishes [3..6), [6..9), [9..10).
    await extensionServiceWorker.evaluate(() => {
        const g = globalThis as Record<string, unknown>;
        let failOnceAtWindow = 3;
        g.__BSB_MOCK_LOCAL_AI_HOST__ = {
            kind: "inline-worker",
            ephemeral: true,
            async ensure() {
                return undefined;
            },
            async dispose() {
                return undefined;
            },
            async request(req: {
                type: string;
                cues?: Array<{ from: number; to: number; text: string }>;
                windowRange?: [number, number];
            }) {
                if (req.type === "probe") {
                    return { ok: true };
                }
                if (req.type !== "detectWindows") {
                    throw new Error(`Unexpected mock host request: ${req.type}`);
                }
                const [from] = req.windowRange ?? [0, 3];
                // Keep batches slightly paced so popup observes both progress and resuming states.
                await new Promise((r) => setTimeout(r, 250));
                if (from === failOnceAtWindow) {
                    failOnceAtWindow = -1;
                    throw new Error("Simulated background eviction");
                }
                const cues = req.cues ?? [];
                const totalWindows = 10;
                const count = Math.min(3, totalWindows - from);
                const partials = Array.from({ length: count }, (_, idx) => {
                    const winIdx = from + idx;
                    const prob = winIdx >= 2 && winIdx <= 5 ? 0.96 : 0.05;
                    return {
                        start: winIdx * 10,
                        validLen: 10,
                        probs: Array.from({ length: 10 }, () => prob),
                    };
                });
                const cueSpans = cues.map((_, i) => [i * 10, (i + 1) * 10] as [number, number]);
                return {
                    ok: true,
                    totalWindows,
                    tokenCount: 100,
                    cueSpans,
                    postprocessConfig: {
                        cue_aggregation: "mean",
                        threshold_target: "cue",
                        merge_gap_seconds: 6,
                        min_duration_seconds: 5,
                        window_size: 1024,
                        window_overlap: 128,
                        cue_separator: "\n",
                        stitch_policy: "bidirectional_max_margin",
                        recommended_threshold: 0.9,
                        conservative_threshold: 0.95,
                        max_span_f1_threshold: 0.85,
                    },
                    partials,
                    device: "webgpu",
                    actualDevice: "webgpu",
                    variant: "fp16",
                    threads: 1,
                    loadMs: from === 0 ? 25 : 0,
                    inferMs: 60,
                };
            },
        };
    });

    await routeMockBilibiliVideoPage(page);

    // Mock Bilibili subtitle APIs so fetchSubtitleCuesForVideo resolves deterministically.
    await extensionContext.route(/https:\/\/api\.bilibili\.com\/x\/web-interface\/nav/, async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: {
                "access-control-allow-origin": "https://www.bilibili.com",
                "access-control-allow-credentials": "true",
            },
            body: JSON.stringify({
                code: 0,
                data: {
                    wbi_img: {
                        img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
                        sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
                    },
                },
            }),
        });
    });

    await extensionContext.route(/https:\/\/api\.bilibili\.com\/x\/player\/wbi\/v2/, async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: {
                "access-control-allow-origin": "https://www.bilibili.com",
                "access-control-allow-credentials": "true",
            },
            body: JSON.stringify({
                code: 0,
                data: {
                    need_login_subtitle: false,
                    subtitle: {
                        subtitles: [
                            {
                                lan: "zh-CN",
                                lan_doc: "中文（官方）",
                                type: 0,
                                subtitle_url: "//aisubtitle.hdslb.com/bfs/subtitle/mock.json",
                            },
                        ],
                    },
                },
            }),
        });
    });

    await extensionContext.route(/https:\/\/aisubtitle\.hdslb\.com\/bfs\/subtitle\/mock\.json/, async (route) => {
        const body = Array.from({ length: 10 }, (_, i) => ({
            from: i * 10,
            to: (i + 1) * 10,
            content: `测试字幕第 ${i + 1} 句`,
        }));
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: {
                "access-control-allow-origin": "*",
            },
            body: JSON.stringify({ body }),
        });
    });

    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await waitForBilibiliContentScript(page, sendContentMessage);

    // Trigger Local AI via redetect command and record intermediate status transitions in popup.
    const seenPopupTexts: string[] = [];
    const popup = await openEmbeddedPopup(page);
    await sendContentMessage({ message: "redetectLocalAi" });

    await expect
        .poll(
            async () => {
                const text = await popup.locator(".sbVideoStatusCopy").innerText().catch(() => "");
                if (text) seenPopupTexts.push(text);
                return text;
            },
            { intervals: [50], timeout: 15_000 }
        )
        .toContain("webgpu/fp16");

    // Verify we observed both progress ("推理中 3/10") and eviction recovery ("正在恢复推理").
    const combined = seenPopupTexts.join("\n");
    expect(combined).toContain("推理中 3/10");
    expect(combined).toContain("正在恢复推理");

    // Progress bar should render the LocalAI sponsor segment ([20s..60s]).
    await expect(page.locator("#previewbar > li")).toHaveCount(1);
    await expect(page.locator('#previewbar [sponsorblock-category="sponsor"]')).toHaveCount(1);
});
