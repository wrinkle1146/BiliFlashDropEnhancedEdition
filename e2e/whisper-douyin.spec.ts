import { chromium, expect, test as base } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { e2eOfficialServers, sponsorBlockApiPattern } from "./support/serverConfig";

const distDir = path.resolve(__dirname, "../dist");

// 120s valid WebM clip (same fixture payload as bilibiliPage.ts)
const mockVideoBody = Buffer.from(
    "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIpEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggIA7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhA/UwAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIxJJi81muWYOcgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4Q7msoA4JCwgRC6gRCagQJVsIRVuYEBElTDZ0B/c3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2Mi4zLjEwMHNz2mPAi2PFiMSSYvNZrlmDZ8ilRaOHRU5DT0RFUkSHmExhdmM2Mi4xMS4xMDAgbGlidnB4LXZwOWfIoUWjiERVUkFUSU9ORIeTMDA6MDI6MDAuMDAwMDAwMDAwAB9DtnWm54EAo6GBAACAgkmDQgAA8AD2ADgkHBhCAAAwYAAAEL///YsqAAAfQ7Z1qOeDAdDYo6GBAACAgkmDQgAA8AD2ADgkHBhCAAAwYAAAEL///YsqAAAcU7trpLuPs4EAt4r3gQHxggGo8IEDu5GzgwHQ2LeK94EB8YIB0/CBBQ==",
    "base64"
);

function createTempDouyinEnabledExtension(): string {
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-e2e-douyin-ext-"));
    fs.cpSync(distDir, extDir, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8")) as {
        host_permissions?: string[];
    };
    manifest.host_permissions = [...(manifest.host_permissions ?? []), "https://*.douyin.com/*"];
    fs.writeFileSync(path.join(extDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    return extDir;
}

function buildMockDouyinHtml(awemeId: string): string {
    return String.raw`
<!DOCTYPE html>
<html>
    <head>
        <meta charset="utf-8" />
        <title>Mock Douyin Feed</title>
        <style>
            html, body { margin: 0; width: 100%; height: 100%; background: #000; color: #fff; }
            .slide-list { position: relative; width: 1000px; height: 640px; }
            [data-e2e="feed-active-video"] { position: relative; width: 1000px; height: 640px; }
            video { display: block; width: 1000px; height: 640px; }
            xg-controls {
                position: absolute; left: 0; right: 0; bottom: 0; height: 48px;
                display: flex; align-items: center; justify-content: space-between;
                padding: 0 16px; background: rgba(0,0,0,0.45);
            }
            .xg-right-grid { display: flex; align-items: center; gap: 6px; }
            xg-progress {
                position: absolute; left: 16px; right: 16px; bottom: 52px;
                width: 968px; height: 12px; background: rgba(255,255,255,0.2);
            }
            .xgplayer-progress-inner { width: 100%; height: 2px; background: rgba(255,255,255,0.5); }
            .offscreen-slide { display: none; }
        </style>
    </head>
    <body>
        <div class="slide-list" data-e2e="slideList">
            <div id="sliderVideo" class="dySwiperSlide video_${awemeId}" data-e2e="feed-active-video" data-e2e-vid="${awemeId}">
                <video src="https://www.douyin.com/e2e/mock-video.webm" muted playsinline loop></video>
                <xg-progress>
                    <xg-outer>
                        <xg-inners class="progress-list">
                            <xg-inner class="xgplayer-progress-inner"></xg-inner>
                        </xg-inners>
                        <xg-spot data-time="20"></xg-spot>
                    </xg-outer>
                </xg-progress>
                <xg-controls>
                    <xg-icon class="xgplayer-time">
                        <span class="time-current">00:00</span>
                        <span class="time-duration">02:00</span>
                    </xg-icon>
                    <div class="xg-right-grid">
                        <xg-icon class="xgplayer-fullscreen" style="width:40px;height:40px;">FS</xg-icon>
                    </div>
                </xg-controls>
            </div>
        </div>
        <script>
            window.__seekCalls = [];
            const activeVideo = document.querySelector('[data-e2e="feed-active-video"] video');
            window.player = {
                config: { awemeId: ${JSON.stringify(awemeId)} },
                duration: 120,
                get currentTime() { return activeVideo.currentTime; },
                get isPlaying() { return !activeVideo.paused; },
                seek(t) {
                    window.__seekCalls.push(t);
                    activeVideo.currentTime = t;
                },
                play() { return activeVideo.play(); },
                pause() { activeVideo.pause(); },
                plugins: { texttrack: { config: { list: [] } } },
            };
            // Trigger initial detail API call so MAIN-world audio hook observes bit_rate_audio.
            fetch("/aweme/v1/web/aweme/detail/?aweme_id=" + encodeURIComponent(${JSON.stringify(awemeId)}));

            window.__switchToMockSlide = (nextId) => {
                const container = document.querySelector(".slide-list");
                const oldSlide = document.querySelector('[data-e2e="feed-active-video"]');
                oldSlide.removeAttribute("data-e2e");
                oldSlide.classList.add("offscreen-slide");

                const nextSlide = document.createElement("div");
                nextSlide.id = "sliderVideo";
                nextSlide.className = "dySwiperSlide video_" + nextId;
                nextSlide.setAttribute("data-e2e", "feed-active-video");
                nextSlide.setAttribute("data-e2e-vid", nextId);
                nextSlide.innerHTML =
                    '<video src="https://www.douyin.com/e2e/mock-video.webm" muted playsinline></video>' +
                    '<xg-progress><xg-outer><xg-inners class="progress-list"><xg-inner class="xgplayer-progress-inner"></xg-inner></xg-inners></xg-outer></xg-progress>' +
                    '<xg-controls><xg-icon class="xgplayer-time"><span class="time-current">00:00</span><span class="time-duration">02:00</span></xg-icon><div class="xg-right-grid"><xg-icon class="xgplayer-fullscreen">FS</xg-icon></div></xg-controls>';
                container.appendChild(nextSlide);

                const nextVid = nextSlide.querySelector("video");
                window.player = {
                    config: { awemeId: nextId },
                    duration: 120,
                    get currentTime() { return nextVid.currentTime; },
                    get isPlaying() { return !nextVid.paused; },
                    seek(t) { window.__seekCalls.push(t); nextVid.currentTime = t; },
                    play() { return nextVid.play(); },
                    pause() { nextVid.pause(); },
                };
                history.replaceState(null, "", "/jingxuan?modal_id=" + encodeURIComponent(nextId));
                fetch("/aweme/v1/web/aweme/detail/?aweme_id=" + encodeURIComponent(nextId));
            };
        </script>
    </body>
</html>
`;
}

base("Douyin player controls, dwell trigger, XGPlayer progress overlay, skip/unskip, and slide switching", async () => {
    const tempExtDir = createTempDouyinEnabledExtension();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsb-e2e-douyin-profile-"));
    const context = await chromium.launchPersistentContext(userDataDir, {
        ...(process.env.BSB_E2E_EXECUTABLE_PATH
            ? { executablePath: process.env.BSB_E2E_EXECUTABLE_PATH }
            : { channel: "chromium" }),
        headless: process.env.BSB_E2E_HEADED !== "1" && !process.env.PWDEBUG,
        locale: "zh-CN",
        args: [
            `--disable-extensions-except=${tempExtDir}`,
            `--load-extension=${tempExtDir}`,
            "--lang=zh-CN",
        ],
    });

    try {
        await context.route(sponsorBlockApiPattern(), async (route) => {
            await route.fulfill({ status: 404, contentType: "application/json", body: "[]" });
        });

        const serviceWorker =
            context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
        await expect.poll(() => serviceWorker.evaluate(() => Boolean(globalThis.chrome?.storage?.local))).toBe(true);

        await serviceWorker.evaluate(async ({ servers }) => {
            const c = (globalThis as { chrome: typeof chrome }).chrome;
            await c.storage.local.set({ alreadyInstalled: true, officialServers: servers });
            await c.storage.sync.set({
                userID: "00000000-0000-4000-8000-000000000002",
                language: "zh_CN",
                localAiEnabled: true,
                whisperEnabled: true,
                douyinEnabled: true,
                localAiSkipOption: 2, // AutoSkip
                douyinTriggerDelaySec: 2,
                douyinMinVideoDurationSec: 20,
                douyinMinPlayRatioPct: 1,
                skipOnSeekToSegment: true,
                skipNoticeDuration: 20,
            });
        }, { servers: e2eOfficialServers });

        // Install mock Whisper + mmBERT host in SW.
        await serviceWorker.evaluate(() => {
            const g = globalThis as Record<string, unknown>;
            g.__BSB_DOUYIN_MOCK_LOG__ = { whisperCalls: 0, audioUrls: [] as string[], cancelledIds: [] as string[] };
            g.__BSB_MOCK_LOCAL_AI_HOST__ = {
                kind: "offscreen",
                ephemeral: false,
                async ensure() { return undefined; },
                async dispose() { return undefined; },
                async request(req: { type: string; audioUrls?: string[]; modelId?: string }) {
                    const log = g.__BSB_DOUYIN_MOCK_LOG__ as { whisperCalls: number; audioUrls: string[] };
                    if (req.type === "probe") return { ok: true };
                    if (req.type === "whisperTranscribe") {
                        log.whisperCalls += 1;
                        log.audioUrls = Array.isArray(req.audioUrls) ? [...req.audioUrls] : [];
                        return {
                            ok: true,
                            cues: [
                                { from: 0, to: 40, text: "正片开始讲解" },
                                { from: 40, to: 70, text: "感谢本期金主赞助" },
                                { from: 70, to: 120, text: "回到正片结尾" },
                            ],
                            modelId: req.modelId ?? "onnx-community/whisper-base",
                            device: "webgpu",
                            loadMs: 30,
                            inferMs: 120,
                            audioSec: 120,
                            rtf: 0.01,
                        };
                    }
                    if (req.type === "detect") {
                        return {
                            ok: true,
                            spans: [{ start: 40, end: 70, confidence: 0.98, cueCount: 1 }],
                            device: "webgpu",
                            actualDevice: "webgpu",
                            variant: "fp16",
                            threads: 1,
                            latencyMs: 25,
                            loadMs: 10,
                            windowCount: 1,
                        };
                    }
                    throw new Error(`Unexpected mock request: ${req.type}`);
                },
            };
        });

        // Wait for dynamic Douyin content scripts to be registered via Config listener.
        await expect.poll(async () => {
            return await serviceWorker.evaluate(async () => {
                const scripts = await chrome.scripting.getRegisteredContentScripts({
                    ids: ["bsb-douyin-main", "bsb-douyin-content"],
                });
                return scripts.map((s) => s.id).sort();
            });
        }).toEqual(["bsb-douyin-content", "bsb-douyin-main"]);

        const page = await context.newPage();
        await page.route("https://www.douyin.com/e2e/mock-video.webm", async (route) => {
            await route.fulfill({
                status: 200,
                contentType: "video/webm",
                headers: { "accept-ranges": "bytes" },
                body: mockVideoBody,
            });
        });
        await page.route(/https:\/\/www\.douyin\.com\/aweme\/v1\/web\/aweme\/detail\//, async (route) => {
            const url = new URL(route.request().url());
            const awemeId = url.searchParams.get("aweme_id") || "7719803219974638867";
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    status_code: 0,
                    aweme_detail: {
                        aweme_id: awemeId,
                        video: {
                            duration: 120_000,
                            bit_rate_audio: [
                                {
                                    audio_meta: {
                                        bitrate: 45862,
                                        codec_type: "aac",
                                        url_list: {
                                            fallback_url: `https://www.douyin.com/aweme/v1/play/?video_id=${awemeId}`,
                                            main_url: `https://v26.douyinvod.com/${awemeId}/audio.m4a`,
                                        },
                                    },
                                },
                            ],
                        },
                    },
                }),
            });
        });

        const firstAwemeId = "7719803219974638867";
        await page.route(/https:\/\/www\.douyin\.com\/jingxuan/, async (route) => {
            await route.fulfill({
                status: 200,
                contentType: "text/html; charset=utf-8",
                body: buildMockDouyinHtml(firstAwemeId),
            });
        });

        await page.goto(`https://www.douyin.com/jingxuan?modal_id=${firstAwemeId}`);

        // 1. Control button injected into xg-controls .xg-right-grid
        const activeSlide = page.locator('[data-e2e="feed-active-video"]');
        const ctrlBtn = activeSlide.locator("#bsbDouyinControlBtn");
        await expect(ctrlBtn).toBeVisible();
        await expect(ctrlBtn).toHaveAttribute("data-bsb-douyin-status", "dwelling");

        // 2. Verify Whisper does NOT fire prematurely before dwell delay
        const initialCalls = await serviceWorker.evaluate(
            () => (globalThis as Record<string, unknown>).__BSB_DOUYIN_MOCK_LOG__ as { whisperCalls: number }
        );
        expect(initialCalls.whisperCalls).toBe(0);

        // 3. Play video > 2s so dwell trigger fires Whisper + mmBERT
        await activeSlide.locator("video").evaluate(async (v: HTMLVideoElement) => {
            await v.play();
        });

        await expect(ctrlBtn).toHaveAttribute("data-bsb-douyin-status", "done", { timeout: 10_000 });

        const mockLog = await serviceWorker.evaluate(
            () => (globalThis as Record<string, unknown>).__BSB_DOUYIN_MOCK_LOG__ as { whisperCalls: number; audioUrls: string[] }
        );
        expect(mockLog.whisperCalls).toBe(1);
        expect(mockLog.audioUrls).toEqual([
            `https://www.douyin.com/aweme/v1/play/?video_id=${firstAwemeId}`,
            `https://v26.douyinvod.com/${firstAwemeId}/audio.m4a`,
        ]);

        // 3b. Popup protocol recognizes Douyin video ID and returns local AI state with zero server lookup
        const popupResponses = await serviceWorker.evaluate(async (awemeId) => {
            const tabs = await chrome.tabs.query({ url: "https://www.douyin.com/*" });
            const tabId = tabs[0]?.id;
            if (tabId == null) throw new Error("Douyin tab not found");
            const send = (msg: Record<string, unknown>) =>
                new Promise<unknown>((resolve) => chrome.tabs.sendMessage(tabId, msg, resolve));
            const videoIDRes = await send({ message: "getVideoID" });
            const infoRes = await send({ message: "isInfoFound", updating: false });
            const whitelistRes = await send({ message: "isChannelWhitelisted" });
            return { videoIDRes, infoRes, whitelistRes };
        });
        expect(popupResponses.videoIDRes).toEqual({ videoID: `douyin:${firstAwemeId}` });
        expect(popupResponses.whitelistRes).toEqual({ value: false });
        expect((popupResponses.infoRes as { found: boolean; status: number; sponsorTimes: unknown[]; localAiState: { status: string; spanCount?: number } }).found).toBe(false);
        expect((popupResponses.infoRes as { status: number }).status).toBe(200);
        expect((popupResponses.infoRes as { sponsorTimes: unknown[] }).sponsorTimes).toHaveLength(1);
        expect((popupResponses.infoRes as { localAiState: { status: string; spanCount?: number } }).localAiState.status).toBe("done");
        expect((popupResponses.infoRes as { localAiState: { status: string; spanCount?: number } }).localAiState.spanCount).toBe(1);

        // Verify background getSegments guard returns 404 without hitting SponsorBlock server
        const extId = new URL(serviceWorker.url()).host;
        const guardPage = await context.newPage();
        await guardPage.goto(`chrome-extension://${extId}/popup.html`);
        const serverSegRes = await guardPage.evaluate(async (awemeId) => {
            return await new Promise<unknown>((resolve) =>
                chrome.runtime.sendMessage(
                    { message: "getSegments", videoID: `douyin:${awemeId}`, ignoreCache: true },
                    resolve
                )
            );
        }, firstAwemeId);
        expect((serverSegRes as { response: { segments: null; status: number } }).response).toEqual({
            segments: null,
            status: 404,
        });
        await guardPage.close();
        await page.bringToFront();

        // 4. Progress bar overlay rendered on xg-progress + tooltip + Shift+Click quick jump
        const barItem = activeSlide.locator("#douyinPreviewbar > li.previewbar");
        await expect(barItem).toHaveCount(1);
        const box = await activeSlide.locator("xg-progress").boundingBox();
        expect(box).not.toBeNull();
        // Segment is 40..70 / 120 = 33.33%..58.33% -> hover at 45%
        await page.mouse.move(box!.x + box!.width * 0.45, box!.y + box!.height / 2);
        await expect(page.locator("#bsbDouyinTooltip")).toBeVisible();
        await expect(page.locator("#bsbDouyinTooltip")).toContainText("98%");

        // Shift+Click jumps to segment end (70s) via window.player.seek()
        await page.keyboard.down("Shift");
        await page.mouse.click(box!.x + box!.width * 0.45, box!.y + box!.height / 2);
        await page.keyboard.up("Shift");
        await expect
            .poll(async () => await page.evaluate(() => (window as unknown as { __seekCalls: number[] }).__seekCalls))
            .toContain(70);

        // Wait briefly for Shift+Click seek to settle, then seek just before segment start (39.2s) and play across 40s
        await page.evaluate(() => {
            (window as unknown as { __seekCalls: number[] }).__seekCalls = [];
        });
        await activeSlide.locator("video").evaluate(async (v: HTMLVideoElement) => {
            v.currentTime = 39.2;
            await v.play();
        });
        await expect
            .poll(async () => await activeSlide.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
            .toBeGreaterThanOrEqual(70);

        const seekCalls = await page.evaluate(() => (window as unknown as { __seekCalls: number[] }).__seekCalls);
        expect(seekCalls).toContain(70);

        const noticeCard = activeSlide.locator('.sponsorSkipNoticeContainer[data-card-phase="completed"] .sponsorSkipStackCard');
        await expect(noticeCard).toBeVisible();
        await expect(noticeCard.locator(".sponsorSkipMessage")).toContainText("[AI]");
        await activeSlide.locator("video").evaluate((v: HTMLVideoElement) => v.pause());
        await noticeCard.locator('[data-bsb-action="undo"]').click();
        await expect
            .poll(async () => await activeSlide.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime))
            .toBeCloseTo(40, 1);
        const seekCallsAfterUnskip = await page.evaluate(
            () => (window as unknown as { __seekCalls: number[] }).__seekCalls
        );
        expect(seekCallsAfterUnskip).toContain(40);

        // 6. Slide switch cleans old slide UI and mounts button on new slide
        const secondAwemeId = "7719803219974699999";
        await page.evaluate((nextId) => {
            (window as unknown as { __switchToMockSlide: (id: string) => void }).__switchToMockSlide(nextId);
        }, secondAwemeId);

        const newSlide = page.locator(`[data-e2e="feed-active-video"][data-e2e-vid="${secondAwemeId}"]`);
        await expect(newSlide.locator("#bsbDouyinControlBtn")).toBeVisible();
        await expect(newSlide.locator("#bsbDouyinControlBtn")).toHaveAttribute("data-bsb-douyin-status", "dwelling");
        await expect(page.locator(".sponsorSkipStackCard")).toHaveCount(0);

        // 7. Switching back to the cached first slide (without playing) bypasses dwell delay and displays immediately
        await page.evaluate((id) => {
            (window as unknown as { __switchToMockSlide: (id: string) => void }).__switchToMockSlide(id);
        }, firstAwemeId);
        const revisitedSlide = page.locator(`[data-e2e="feed-active-video"][data-e2e-vid="${firstAwemeId}"]`);
        await expect(revisitedSlide.locator("#bsbDouyinControlBtn")).toHaveAttribute("data-bsb-douyin-status", "done");
        await expect(revisitedSlide.locator("#douyinPreviewbar > li.previewbar")).toHaveCount(1);
        const mockLogAfterRevisit = await serviceWorker.evaluate(
            () => (globalThis as Record<string, unknown>).__BSB_DOUYIN_MOCK_LOG__ as { whisperCalls: number }
        );
        expect(mockLogAfterRevisit.whisperCalls).toBe(1);
    } finally {
        await context.close();
        fs.rmSync(tempExtDir, { recursive: true, force: true });
        fs.rmSync(userDataDir, { recursive: true, force: true });
    }
});
