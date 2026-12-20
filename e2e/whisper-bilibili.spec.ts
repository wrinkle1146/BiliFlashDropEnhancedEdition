import { expect, test } from "./fixtures/extension";
import { defaultMockBvid, defaultMockCid, routeMockBilibiliVideoPage } from "./support/bilibiliPage";
import { writeSyncStorage } from "./support/extensionStorage";
import { openEmbeddedPopup } from "./support/popup";
import { waitForBilibiliContentScript } from "./support/submissionNotice";

async function installMockWhisperAndDetectHost(
    extensionServiceWorker: Awaited<ReturnType<typeof test.info>> extends never ? never : Parameters<Parameters<typeof test>[2]>[0]["extensionServiceWorker"]
) {
    await extensionServiceWorker.evaluate(() => {
        const g = globalThis as Record<string, unknown>;
        g.__BSB_MOCK_COUNTS__ = { whisper: 0, detect: 0, lastAudioUrls: [] as string[] };
        g.__BSB_MOCK_LOCAL_AI_HOST__ = {
            kind: "offscreen",
            ephemeral: false,
            async ensure() {
                return undefined;
            },
            async dispose() {
                return undefined;
            },
            async request(req: {
                type: string;
                audioUrls?: string[];
                audioBase64?: string;
                cues?: Array<{ from: number; to: number; text: string }>;
                modelId?: string;
            }) {
                const counts = g.__BSB_MOCK_COUNTS__ as {
                    whisper: number;
                    detect: number;
                    lastAudioUrls: string[];
                };
                if (req.type === "probe") {
                    return { ok: true };
                }
                if (req.type === "whisperTranscribe") {
                    counts.whisper += 1;
                    counts.lastAudioUrls = Array.isArray(req.audioUrls) ? [...req.audioUrls] : [];
                    return {
                        ok: true,
                        cues: Array.from({ length: 12 }, (_, i) => ({
                            from: i * 10,
                            to: (i + 1) * 10,
                            text: i >= 3 && i <= 5 ? `感谢本期赞助商第 ${i} 句` : `正常正片内容第 ${i} 句`,
                        })),
                        modelId: req.modelId ?? "onnx-community/whisper-base",
                        device: "webgpu",
                        loadMs: 50,
                        inferMs: 200,
                        audioSec: 120,
                        rtf: 0.01,
                    };
                }
                if (req.type === "detect") {
                    counts.detect += 1;
                    return {
                        ok: true,
                        spans: [{ start: 30, end: 60, confidence: 0.97, cueCount: 3 }],
                        device: "webgpu",
                        actualDevice: "webgpu",
                        variant: "fp16",
                        threads: 1,
                        latencyMs: 35,
                        loadMs: 15,
                        windowCount: 1,
                    };
                }
                throw new Error(`Unexpected mock host request: ${req.type}`);
            },
        };
    });
}

async function routeBilibiliNav(extensionContext: Parameters<Parameters<typeof test>[2]>[0]["extensionContext"]) {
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
}

test("prefers platform CC subtitles over Whisper when subtitles exist", async ({
    extensionPage: page,
    extensionContext,
    extensionServiceWorker,
    sendContentMessage,
}) => {
    await writeSyncStorage(extensionServiceWorker, {
        localAiEnabled: true,
        localAiTriggerMode: "offlineOnly",
        whisperEnabled: true,
        whisperModelId: "onnx-community/whisper-base",
        autoHideInfoButton: false,
    });
    await installMockWhisperAndDetectHost(extensionServiceWorker);
    await routeBilibiliNav(extensionContext);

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
                    subtitle: {
                        subtitles: [
                            {
                                lan: "zh-CN",
                                lan_doc: "中文（官方）",
                                type: 0,
                                subtitle_url: "//aisubtitle.hdslb.com/bfs/subtitle/cc.json",
                            },
                        ],
                    },
                },
            }),
        });
    });

    await extensionContext.route(/https:\/\/aisubtitle\.hdslb\.com\/bfs\/subtitle\/cc\.json/, async (route) => {
        const body = Array.from({ length: 10 }, (_, i) => ({
            from: i * 10,
            to: (i + 1) * 10,
            content: `平台 CC 字幕第 ${i + 1} 句`,
        }));
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "access-control-allow-origin": "*" },
            body: JSON.stringify({ body }),
        });
    });

    await page.addInitScript(() => {
        (window as unknown as Record<string, unknown>).__playinfo__ = {
            data: {
                timelength: 120_000,
                dash: {
                    duration: 120,
                    audio: [
                        { id: 30232, codecs: "mp4a.40.2", bandwidth: 102931, baseUrl: "https://cdn.bili.test/a.m4s" },
                    ],
                },
            },
        };
    });

    await routeMockBilibiliVideoPage(page);
    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await waitForBilibiliContentScript(page, sendContentMessage);

    await expect(page.locator("#previewbar > li")).toHaveCount(1);
    const counts = await extensionServiceWorker.evaluate(
        () => (globalThis as Record<string, unknown>).__BSB_MOCK_COUNTS__ as { whisper: number; detect: number }
    );
    expect(counts.whisper).toBe(0);
    expect(counts.detect).toBe(1);
});

test("falls back to Whisper on no-subtitle short video and reuses Whisper transcript cache", async ({
    extensionPage: page,
    extensionContext,
    extensionServiceWorker,
    sendContentMessage,
}) => {
    await writeSyncStorage(extensionServiceWorker, {
        localAiEnabled: true,
        localAiTriggerMode: "offlineOnly",
        whisperEnabled: true,
        whisperModelId: "onnx-community/whisper-base",
        bilibiliLongVideoThresholdSec: 600,
        autoHideInfoButton: false,
    });
    await installMockWhisperAndDetectHost(extensionServiceWorker);
    await routeBilibiliNav(extensionContext);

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
                data: { subtitle: { subtitles: [] } },
            }),
        });
    });

    await page.addInitScript(() => {
        (window as unknown as Record<string, unknown>).__playinfo__ = {
            data: {
                timelength: 120_000,
                dash: {
                    duration: 120,
                    audio: [
                        { id: 30216, codecs: "mp4a.40.5", bandwidth: 43962, baseUrl: "https://cdn.bili.test/low.m4s" },
                        { id: 30232, codecs: "mp4a.40.2", bandwidth: 102931, baseUrl: "https://cdn.bili.test/aac-lc.m4s" },
                    ],
                },
            },
        };
    });

    await routeMockBilibiliVideoPage(page, { bvid: defaultMockBvid, cid: defaultMockCid });
    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await waitForBilibiliContentScript(page, sendContentMessage);

    await expect(page.locator("#previewbar > li")).toHaveCount(1);
    const popup = await openEmbeddedPopup(page);
    await expect(popup.locator(".sbLocalAiStatusText")).toContainText("Whisper");

    const counts1 = await extensionServiceWorker.evaluate(
        () =>
            (globalThis as Record<string, unknown>).__BSB_MOCK_COUNTS__ as {
                whisper: number;
                detect: number;
                lastAudioUrls: string[];
            }
    );
    expect(counts1.whisper).toBe(1);
    expect(counts1.lastAudioUrls).toEqual(["https://cdn.bili.test/aac-lc.m4s"]);

    // Reload page -> Whisper transcript should be served from PersistentTTLCache without calling Whisper again.
    await page.reload();
    await waitForBilibiliContentScript(page, sendContentMessage);
    await expect(page.locator("#previewbar > li")).toHaveCount(1);

    const popup2 = await openEmbeddedPopup(page);
    await expect(popup2.locator(".sbLocalAiStatusText")).toContainText("Whisper 缓存");

    const counts2 = await extensionServiceWorker.evaluate(
        () => (globalThis as Record<string, unknown>).__BSB_MOCK_COUNTS__ as { whisper: number }
    );
    expect(counts2.whisper).toBe(1);
});

test("prompts user confirmation for long Bilibili videos before starting Whisper", async ({
    extensionPage: page,
    extensionContext,
    extensionServiceWorker,
    sendContentMessage,
}) => {
    await writeSyncStorage(extensionServiceWorker, {
        localAiEnabled: true,
        localAiTriggerMode: "offlineOnly",
        whisperEnabled: true,
        whisperModelId: "onnx-community/whisper-base",
        bilibiliLongVideoThresholdSec: 60, // 1 min threshold so 120s mock video requires confirmation
        autoHideInfoButton: false,
    });
    await installMockWhisperAndDetectHost(extensionServiceWorker);
    await routeBilibiliNav(extensionContext);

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
                data: { subtitle: { subtitles: [] } },
            }),
        });
    });

    await page.addInitScript(() => {
        (window as unknown as Record<string, unknown>).__playinfo__ = {
            data: {
                timelength: 120_000,
                dash: {
                    duration: 120,
                    audio: [
                        { id: 30232, codecs: "mp4a.40.2", bandwidth: 102931, baseUrl: "https://cdn.bili.test/long.m4s" },
                    ],
                },
            },
        };
    });

    await routeMockBilibiliVideoPage(page);
    await page.goto(`https://www.bilibili.com/video/${defaultMockBvid}/`);
    await waitForBilibiliContentScript(page, sendContentMessage);

    const banner = page.locator("#bsb-whisper-confirm-banner");
    await expect(banner).toBeVisible();

    const popup = await openEmbeddedPopup(page);
    await expect(popup.locator(".sbLocalAiStatusText")).toContainText("等待确认转写");

    // Whisper must not have run before confirmation.
    const countsBefore = await extensionServiceWorker.evaluate(
        () => (globalThis as Record<string, unknown>).__BSB_MOCK_COUNTS__ as { whisper: number }
    );
    expect(countsBefore.whisper).toBe(0);

    // Click Start Analysis -> banner vanishes, Whisper runs, segment renders on progress bar.
    await banner.locator("button", { hasText: "开始分析" }).click();
    await expect(banner).toHaveCount(0);
    await expect(page.locator("#previewbar > li")).toHaveCount(1);

    const countsAfter = await extensionServiceWorker.evaluate(
        () => (globalThis as Record<string, unknown>).__BSB_MOCK_COUNTS__ as { whisper: number }
    );
    expect(countsAfter.whisper).toBe(1);

    // Reloading the cached long video must bypass the confirmation banner and render immediately.
    await page.reload();
    await waitForBilibiliContentScript(page, sendContentMessage);
    await expect(page.locator("#previewbar > li")).toHaveCount(1);
    await expect(page.locator("#bsb-whisper-confirm-banner")).toHaveCount(0);

    const countsReloaded = await extensionServiceWorker.evaluate(
        () => (globalThis as Record<string, unknown>).__BSB_MOCK_COUNTS__ as { whisper: number }
    );
    expect(countsReloaded.whisper).toBe(1);
});
