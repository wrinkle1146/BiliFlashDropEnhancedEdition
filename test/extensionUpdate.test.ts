/** @jest-environment node */
import Config from "../src/config";
import {
    AMO_ADDON_ID,
    AMO_LISTING_URL,
    AMO_UPDATE_ENDPOINT,
    EXTENSION_UPDATE_ENDPOINTS,
    availableExtensionRelease,
    compareVersions,
    parseExtensionRelease,
    parseAmoAddon,
    parseGitHubLatestRelease,
    readUpdateState,
    updateEndpoints,
    updateInterval,
    updateStatusMessage,
} from "../src/config/extensionUpdate";
import { currentUpdateSource, extensionUpdateCheckEnabled } from "../src/config/updateSource";
import { checkExtensionUpdate, EXTENSION_UPDATE_ALARM, scheduleExtensionUpdate, setupExtensionUpdates } from "../src/requests/background/extensionUpdate";

jest.mock("../src/config", () => ({ __esModule: true, default: {
    ready: Promise.resolve(), config: {}, local: {}, configSyncListeners: [],
} }));
jest.mock("../src/utils/browserApi", () => ({ chromeP: { alarms: { create: jest.fn() } } }));
import { chromeP } from "../src/utils/browserApi";

const release = {
    channel: "stable",
    version: "0.19.0",
    releaseUrl: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/0.19.0",
    publishedAt: "2026-12-05T00:00:00Z",
};
const githubReleasePayload = {
    tag_name: "0.19.0",
    html_url: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/0.19.0",
    published_at: "2026-12-05T00:00:00Z",
    draft: false,
    prerelease: false,
};
const vPrefixedGithubReleasePayload = {
    tag_name: "v0.19.5",
    html_url: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/v0.19.5",
    published_at: "2026-12-07T15:37:00Z",
    draft: false,
    prerelease: false,
};
const day = 24 * 60 * 60 * 1000;
let fetchMock: jest.Mock<Promise<Response>, [RequestInfo | URL, RequestInit?]>;

function jsonResponse(status: number, body: unknown): Response {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date("2026-12-05T12:00:00Z"));
    Config.config.extensionUpdateChannel = "stable";
    Config.config.extensionUpdateFrequency = "daily";
    Config.local.extensionUpdate = { lastCheck: 0, status: "never", release: null };
    Config.configSyncListeners = [];
    fetchMock = jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(200, githubReleasePayload));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

it.each([
    ["0.19", "0.9", 1], ["1", "1.0.0.0", 0], ["1.0.0.1", "1", 1],
    ["65535.0", "65534.999", 1], ["2", "10", -1], ["0.19.0", "0.20", -1],
    ["01.2", "1.2", null], ["1.65536", "1", null], ["1.2.3.4.5", "1", null],
    ["v1.2", "1", null], ["1.2-beta", "1", null], ["1", "broken", null],
    ["1.2\n", "1", null], ["1.2\r", "1", null], [" 1.2", "1", null],
])("compares %s to %s numerically", (a, b, expected) => {
    expect(compareVersions(a, b)).toBe(expected);
});

it.each(["daily", "weekly", "monthly"] as const)("throttles %s by its persisted interval and permits manual checks", async frequency => {
    Config.config.extensionUpdateFrequency = frequency;
    const interval = { daily: day, weekly: 7 * day, monthly: 30 * day }[frequency];
    expect(updateInterval(frequency)).toBe(interval);
    await checkExtensionUpdate();
    expect(Config.local.extensionUpdate.status).toBe("success");
    jest.advanceTimersByTime(interval - 1);
    await checkExtensionUpdate();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    await checkExtensionUpdate();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await checkExtensionUpdate(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(chromeP.alarms.create).toHaveBeenLastCalledWith(EXTENSION_UPDATE_ALARM, {
        when: Date.now() + interval, periodInMinutes: interval / 60_000,
    });
});

it("accepts only the contracted version, channel, date and repository release URLs", () => {
    expect(parseExtensionRelease(release)).toEqual(release);
    expect(parseExtensionRelease({ ...release, releaseUrl: release.releaseUrl.replace("tag/", "tag/v"), secret: "discard" }))
        .toEqual({ ...release, releaseUrl: release.releaseUrl.replace("tag/", "tag/v") });
    for (const patch of [
        { channel: "beta" }, { version: "01.19.0" }, { version: "65536" }, { publishedAt: "tomorrow" },
        { releaseUrl: release.releaseUrl + "?download=1" }, { releaseUrl: release.releaseUrl + "#assets" },
        { releaseUrl: release.releaseUrl + "\n" }, { releaseUrl: " " + release.releaseUrl },
        { version: "1.2\n", releaseUrl: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/1.2\n" },
        { releaseUrl: "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/0.19.0" },
        { releaseUrl: "https://github.com/HSSkyBoy/BiliFlashDrop/releases/tag/0.19.0" },
        { releaseUrl: release.releaseUrl.replace("https://", "http://") },
        { releaseUrl: release.releaseUrl.replace("github.com", "github.com.evil.test") },
        { releaseUrl: release.releaseUrl.replace("github.com", "user@github.com") },
        { releaseUrl: release.releaseUrl.replace("0.19.0", "0.20.0") },
    ]) expect(parseExtensionRelease({ ...release, ...patch })).toBeNull();
});

it("parses GitHub Releases API payloads and rejects drafts or prereleases", () => {
    expect(parseGitHubLatestRelease(vPrefixedGithubReleasePayload)).toEqual({
        channel: "stable",
        version: "0.19.5",
        releaseUrl: vPrefixedGithubReleasePayload.html_url,
        publishedAt: vPrefixedGithubReleasePayload.published_at,
    });
    expect(parseGitHubLatestRelease({ ...vPrefixedGithubReleasePayload, draft: true })).toBeNull();
    expect(parseGitHubLatestRelease({ ...vPrefixedGithubReleasePayload, prerelease: true })).toBeNull();
    expect(parseGitHubLatestRelease({
        ...vPrefixedGithubReleasePayload,
        html_url: "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/v0.19.5",
    })).toBeNull();
    expect(parseGitHubLatestRelease({
        ...vPrefixedGithubReleasePayload,
        html_url: "https://github.com/HSSkyBoy/BiliFlashDrop/releases/tag/v0.19.5",
    })).toBeNull();
});

it("deduplicates automatic and manual requests while persisting the attempt before fetch", async () => {
    let resolve: (value: Response) => void;
    fetchMock.mockImplementation(() => new Promise(done => { resolve = done; }));
    const first = checkExtensionUpdate();
    const second = checkExtensionUpdate(true);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Config.local.extensionUpdate).toMatchObject({ lastCheck: Date.now(), status: "checking" });
    resolve!(jsonResponse(200, githubReleasePayload));
    expect(await first).toEqual(await second);
});

it.each([
    [404, "", "unpublished"], [500, "", "failed"], [200, "{}", "failed"], [200, "not json", "failed"],
])("preserves validated cache on HTTP %s across endpoints without reporting up to date", async (status, body, expected) => {
    await checkExtensionUpdate();
    fetchMock.mockImplementation(async () => jsonResponse(status, body));
    const state = await checkExtensionUpdate(true);
    expect(state.status).toBe(expected);
    expect(state.release).toEqual(release);
    expect(updateStatusMessage(state, "0.19.0")).not.toBe("extensionUpdateCurrent");
    expect(availableExtensionRelease(state, "0.18.0")).toEqual(release);
    await checkExtensionUpdate();
    expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("queries only this repository's GitHub Releases API and does not contact nkbe.top", async () => {
    expect(EXTENSION_UPDATE_ENDPOINTS).toEqual([
        "https://api.github.com/repos/wrinkle1146/BiliFlashDropEnhancedEdition/releases/latest",
    ]);
    await checkExtensionUpdate();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/wrinkle1146/BiliFlashDropEnhancedEdition/releases/latest",
        expect.objectContaining({
            method: "GET",
            cache: "no-store",
            headers: { Accept: "application/vnd.github+json" },
            signal: expect.any(AbortSignal),
        })
    );
});

it("retains the newest validated release when a lagging cache returns an older version", async () => {
    await checkExtensionUpdate();
    fetchMock.mockResolvedValue(jsonResponse(200, {
        ...githubReleasePayload,
        tag_name: "0.9.0",
        html_url: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/0.9.0",
    }));
    const result = await checkExtensionUpdate(true);
    expect(result.status).toBe("success");
    expect(result.release).toEqual(release);
    expect(availableExtensionRelease(result, "0.18.0")).toEqual(release);
    expect(updateStatusMessage(result, "0.18.0")).toBe("extensionUpdateAvailable");
});

it("handles transport errors and revalidates persisted data before using the cache", async () => {
    Config.local.extensionUpdate = { lastCheck: 0, status: "success", release: { ...release, channel: "stable", releaseUrl: "javascript:alert(1)" } };
    fetchMock.mockRejectedValue(new Error("offline"));
    const result = await checkExtensionUpdate();
    expect(result).toMatchObject({ status: "failed", release: null });
    expect(availableExtensionRelease(result, "0.18.0")).toBeNull();
    expect(readUpdateState({ lastCheck: Infinity }).lastCheck).toBe(0);
});

it("removes old update notices after installing the same or newer version", async () => {
    const state = await checkExtensionUpdate();
    expect(availableExtensionRelease(state, "0.18.0")).toEqual(release);
    expect(availableExtensionRelease(state, "0.19")).toBeNull();
    expect(availableExtensionRelease(state, "0.20.0")).toBeNull();
    expect(updateStatusMessage(state, "0.19.0")).toBe("extensionUpdateCurrent");
});

it("recreates alarms on startup, recovers interrupted checks and reschedules preference changes", async () => {
    const alarmListener = jest.fn();
    const startupListener = jest.fn();
    Object.assign(globalThis, { chrome: {
        alarms: { onAlarm: { addListener: alarmListener } },
        runtime: { onStartup: { addListener: startupListener } },
    } });
    Config.local.extensionUpdate = { lastCheck: Date.now() - 2 * day, status: "checking", release: null };
    Config.config.extensionUpdateFrequency = "weekly";
    setupExtensionUpdates();
    // Flush the asynchronous ready/check chain without advancing the wall clock.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(Config.local.extensionUpdate.status).toBe("failed");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(chromeP.alarms.create).toHaveBeenLastCalledWith(EXTENSION_UPDATE_ALARM, {
        when: Date.now() + 5 * day, periodInMinutes: 7 * day / 60_000,
    });
    Config.config.extensionUpdateFrequency = "daily";
    Config.configSyncListeners[0]({ extensionUpdateFrequency: { newValue: "daily" } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    startupListener.mock.calls[0][0]();
    alarmListener.mock.calls[0][0]({ name: "unrelated" });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(day);
    alarmListener.mock.calls[0][0]({ name: EXTENSION_UPDATE_ALARM });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("uses a safe default frequency and recovers from future timestamps", async () => {
    expect(updateInterval("bad")).toBe(day);
    Config.local.extensionUpdate.lastCheck = Date.now() + day;
    scheduleExtensionUpdate();
    expect(chromeP.alarms.create).toHaveBeenLastCalledWith(EXTENSION_UPDATE_ALARM, {
        when: Date.now() + day, periodInMinutes: day / 60_000,
    });
    await checkExtensionUpdate();
    expect(fetchMock).toHaveBeenCalledTimes(1);
});

describe("Firefox follows the AMO listing", () => {
    const amoPayload = (version: string, overrides: Record<string, unknown> = {}) => ({
        guid: AMO_ADDON_ID, status: "public",
        current_version: { version, file: { status: "public", created: "2026-12-11T02:46:53Z" } },
        ...overrides,
    });
    const buildScope = globalThis as unknown as { __BROWSER_TARGET__?: string; __STORE_BUILD__?: boolean; browser?: unknown };
    beforeEach(() => { buildScope.__BROWSER_TARGET__ = "firefox"; });
    afterEach(() => {
        delete buildScope.__BROWSER_TARGET__;
        delete buildScope.__STORE_BUILD__;
        delete buildScope.browser;
    });

    it("parses only the public listed AMO version of this add-on", () => {
        expect(parseAmoAddon(amoPayload("0.25.0"))).toEqual({
            channel: "stable", version: "0.25.0", releaseUrl: AMO_LISTING_URL, publishedAt: "2026-12-11T02:46:53Z",
        });
        expect(parseAmoAddon(amoPayload("0.25.0", { guid: "other@example.com" }))).toBeNull();
        expect(parseAmoAddon(amoPayload("0.25.0", { status: "disabled" }))).toBeNull();
        expect(parseAmoAddon(amoPayload("0.25.0", { current_version: { version: "0.25.0", file: { status: "disabled" } } }))).toBeNull();
        expect(parseAmoAddon(amoPayload("v0.25"))).toBeNull();
        expect(parseAmoAddon(null)).toBeNull();
    });

    it("checks AMO instead of GitHub, so an unapproved GitHub release is not offered", async () => {
        expect(currentUpdateSource()).toBe("amo");
        // A GitHub release remembered before the switch must neither show nor block a lower AMO version.
        Config.local.extensionUpdate = {
            lastCheck: 0, status: "success",
            release: { ...release, channel: "stable", version: "0.25.1", releaseUrl: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/v0.25.1" },
        };
        expect(availableExtensionRelease(Config.local.extensionUpdate, "0.25.0", "amo")).toBeNull();
        fetchMock.mockResolvedValue(jsonResponse(200, amoPayload("0.25.0")));

        const result = await checkExtensionUpdate(true);
        expect(fetchMock.mock.calls.map(call => call[0])).toEqual([AMO_UPDATE_ENDPOINT]);
        expect(result.status).toBe("success");
        expect(result.release?.version).toBe("0.25.0");
        expect(result.release?.releaseUrl).toBe(AMO_LISTING_URL);
        expect(availableExtensionRelease(result, "0.25.0", "amo")).toBeNull();
        expect(updateStatusMessage(result, "0.25.0", "amo")).toBe("extensionUpdateCurrent");

        fetchMock.mockResolvedValue(jsonResponse(200, amoPayload("0.25.1")));
        const approved = await checkExtensionUpdate(true);
        expect(availableExtensionRelease(approved, "0.25.0", "amo")?.releaseUrl).toBe(AMO_LISTING_URL);
    });

    it("keeps update checks on for Firefox store builds and off for Chromium store builds", () => {
        buildScope.__STORE_BUILD__ = true;
        expect(extensionUpdateCheckEnabled()).toBe(true);
        // Chromium also defines a `browser` global; only the build target decides the source.
        buildScope.__BROWSER_TARGET__ = "chrome";
        buildScope.browser = {};
        expect(currentUpdateSource()).toBe("github");
        expect(extensionUpdateCheckEnabled()).toBe(false);
        expect(updateEndpoints("github")).toEqual(EXTENSION_UPDATE_ENDPOINTS);
        expect(updateEndpoints("amo")).toEqual([AMO_UPDATE_ENDPOINT]);
    });
});
