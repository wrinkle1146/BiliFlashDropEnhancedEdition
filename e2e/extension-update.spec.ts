import { expect, test } from "./fixtures/extension";
import { readLocalStorage, readSyncStorage, writeLocalStorage } from "./support/extensionStorage";

// All API traffic is intercepted by the shared fixture, including fallback servers.
test("checks extension releases manually, retains cache on failure and advertises updates in the popup", async ({
    extensionContext, extensionPage, extensionId, extensionServiceWorker,
}) => {
    const release = {
        channel: "stable", version: "65535.0.0",
        releaseUrl: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/65535.0.0",
        publishedAt: "2026-12-05T00:00:00Z",
    };
    const githubRelease = {
        tag_name: release.version,
        html_url: release.releaseUrl,
        published_at: release.publishedAt,
        draft: false,
        prerelease: false,
    };
    let status = 200;
    let checks = 0;
    await extensionContext.route(
        /https:\/\/api\.github\.com\/repos\/wrinkle1146\/BiliFlashDropEnhancedEdition\/releases\/latest/,
        async route => {
            expect(route.request().method()).toBe("GET");
            checks++;
            await route.fulfill({ status, contentType: "application/json", body: status === 200 ? JSON.stringify(githubRelease) : "{}" });
        }
    );
    // Finish any startup request before resetting state. Manual checks bypass the saved interval.
    await extensionPage.goto(`chrome-extension://${extensionId}/options/options.html#advanced`);
    await expect(extensionPage.locator("#extension-update-check")).toBeEnabled();
    await writeLocalStorage(extensionServiceWorker, {
        extensionUpdate: { lastCheck: Date.now(), status: "never", release: null },
    });
    await expect(extensionPage.locator("#extension-update-channel")).toHaveValue("stable");
    await expect(extensionPage.locator("#extension-update-frequency")).toHaveValue("daily");
    await extensionPage.locator("#extension-update-frequency").selectOption("monthly");
    await expect.poll(() => readSyncStorage(extensionServiceWorker, "extensionUpdateFrequency")).toBe("monthly");
    await expect.poll(() => extensionServiceWorker.evaluate(async () => {
        const alarm = await chrome.alarms.get("bsb-extension-update");
        return alarm?.periodInMinutes;
    })).toBe(30 * 24 * 60);

    await extensionPage.locator("#extension-update-check").click();
    await expect(extensionPage.locator("#extension-update-latest")).toHaveText(release.version);
    await expect(extensionPage.locator("#extension-update-download")).toHaveAttribute("href", release.releaseUrl);
    await expect.poll(() => readLocalStorage<{ status: string }>(extensionServiceWorker, "extensionUpdate").then(state => state.status)).toBe("success");
    expect(checks).toBeGreaterThan(0);

    const popup = await extensionContext.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await expect(popup.locator("#extension-update-download")).toHaveAttribute("href", release.releaseUrl);
    const messages = await extensionServiceWorker.evaluate(() => ({
        failed: chrome.i18n.getMessage("extensionUpdateFailed"),
        unpublished: chrome.i18n.getMessage("extensionUpdateUnpublished"),
    }));
    status = 503;
    await extensionPage.locator("#extension-update-check").click();
    await expect(extensionPage.locator("#extension-update-status")).toHaveText(messages.failed);
    await expect(extensionPage.locator("#extension-update-download")).toHaveAttribute("href", release.releaseUrl);
    status = 404;
    await extensionPage.locator("#extension-update-check").click();
    await expect(extensionPage.locator("#extension-update-status")).toHaveText(messages.unpublished);
    await extensionPage.reload();
    await expect(extensionPage.locator("#extension-update-frequency")).toHaveValue("monthly");
    await expect(extensionPage.locator("#extension-update-download")).toHaveAttribute("href", release.releaseUrl);

    // An installed version equal to the cached version must no longer show a popup notice.
    const installed = await extensionServiceWorker.evaluate(() => chrome.runtime.getManifest().version);
    await writeLocalStorage(extensionServiceWorker, { extensionUpdate: {
        lastCheck: Date.now(), status: "success", release: {
            ...release, version: installed,
            releaseUrl: `https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/${installed}`,
        },
    } });
    await expect(popup.locator("#extension-update-download")).toHaveCount(0);
    await popup.close();
});
