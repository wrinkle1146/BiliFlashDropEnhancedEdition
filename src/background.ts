import { isCommunityStats } from "./contributions/communityModel";
import { contributionValidator } from "./contributions/model";
import Config from "./config";
import { extensionUpdateCheckEnabled } from "./config/updateSource";
import { reportCidReplacement } from "./requests/background/cidReplacement";
import { checkExtensionUpdate, setupExtensionUpdates } from "./requests/background/extensionUpdate";
import { checkSponsorRegexConfigUpdate } from "./requests/background/sponsorRegexConfigUpdate";
import { callAPI, serverRouter } from "./requests/background-request-proxy";
import {
    attachLocalAiKeepalivePort,
    clearLocalAiCache,
    handleLocalAiMessage,
} from "./ai/backgroundHandlers";
import { LOCAL_AI_KEEPALIVE_PORT } from "./ai/keepalive";
import { clearAllCacheBackground, segmentsCache, videoLabelCache } from "./requests/background/backgroundCache";
import { getSegmentsBackground } from "./requests/background/segmentRequest";
import { getVideoLabelBackground } from "./requests/background/videoLabelRequest";
import { submitVote } from "./requests/background/voteRequest";
import { CacheStats, NewVideoID } from "./types";
import { setupWebDavAutoBackup } from "./backup/webdavAutoBackup";
import { getHash } from "./utils/hash";
import { initI18n, isExplicitLocale, loadLocaleCatalog } from "./utils/i18n";
import { generateUserID } from "./utils/setup";
import { setupTabUpdates } from "./utils/tab-updates";

const popupPort: Record<string, chrome.runtime.Port> = {};

setupBackgroundRequestProxy();
if (extensionUpdateCheckEnabled()) {
    setupExtensionUpdates();
}
setupTabUpdates(Config);
setupWebDavAutoBackup({
    ready: Config.ready,
    sync: () => Config.cachedSyncConfig as unknown as Record<string, unknown>,
    local: () => Config.cachedLocalStorage as unknown as Record<string, unknown>,
});

// 后台唤醒不保证持续运行，检查间隔由持久化的时间戳控制。
void initI18n().catch((error) => console.warn("[BSB] i18n init failed", error));
void Config.ready
    .then(() => checkSponsorRegexConfigUpdate())
    .catch((error) => console.warn("[BSB] OTA config check failed", error));

if (chrome.runtime.getManifest().manifest_version === 3) {
    // Dynamic MAIN-world injection supports Chromium 102+, unlike the static manifest entry (111+).
    void (async () => {
        const script: chrome.scripting.RegisteredContentScript = {
            id: "bsb-document-main",
            js: ["js/document.js"],
            matches: ["https://*.bilibili.com/*"],
            excludeMatches: ["https://live.bilibili.com/*"],
            allFrames: true,
            runAt: "document_start",
            world: "MAIN",
            persistAcrossSessions: true,
        };
        const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [script.id] });
        if (existing.length) {
            await chrome.scripting.updateContentScripts([script]);
        } else {
            await chrome.scripting.registerContentScripts([script]);
        }
    })().catch((error) => console.error("[BSB] Failed to register page script", error));
}

chrome.runtime.onMessage.addListener(function (request, sender, callback) {
    switch (request.message) {
        case "openConfig":
            chrome.tabs.create({
                url: chrome.runtime.getURL("options/options.html" + (request.hash ? "#" + request.hash : "")),
            });
            return false;
        case "openHelp":
            chrome.tabs.create({ url: chrome.runtime.getURL("help/index.html") });
            return false;
        case "openPage":
            chrome.tabs.create({ url: chrome.runtime.getURL(request.url) });
            return false;
        case "tabs": {
            chrome.tabs.query(
                {
                    active: true,
                    currentWindow: true,
                },
                (tabs) => {
                    chrome.tabs.sendMessage(tabs[0].id, request.data, (response) => {
                        callback(response);
                    });
                }
            );
            return true;
        }
        case "time":
        case "infoUpdated":
        case "videoChanged":
            if (sender.tab) {
                try {
                    popupPort[sender.tab.id]?.postMessage(request);
                } catch (e) {
                    // This can happen if the popup is closed
                }
            }
            return false;
        default:
            return false;
    }
});

chrome.runtime.onConnect.addListener((port) => {
    if (port.name === "popup") {
        chrome.tabs.query(
            {
                active: true,
                currentWindow: true,
            },
            (tabs) => {
                popupPort[tabs[0].id] = port;
            }
        );
        return;
    }

    if (port.name === LOCAL_AI_KEEPALIVE_PORT) {
        attachLocalAiKeepalivePort(port);
    }
});

//add help page on install
chrome.runtime.onInstalled.addListener(function () {
    // This let's the config sync to run fully before checking.
    // This is required on Firefox
    setTimeout(async () => {
        const userID = Config.config.userID;

        // If there is no userID, then it is the first install.
        if (!userID && !Config.local.alreadyInstalled) {
            //open up the install page
            chrome.tabs.create({ url: chrome.runtime.getURL("/help/index.html") });

            //generate a userID
            const newUserID = generateUserID();
            //save this UUID
            Config.config.userID = newUserID;
            Config.local.alreadyInstalled = true;

            // Don't show update notification
            Config.config.categoryPillUpdate = true;
        }
    }, 1500);
});

function setupBackgroundRequestProxy() {
    chrome.runtime.onMessage.addListener((request, sender, callback) => {
        if (request.message === "getLocaleMessages") {
            if (!isExplicitLocale(request.locale)) {
                callback({ catalog: null });
                return false;
            }
            loadLocaleCatalog(request.locale)
                .then((catalog) => callback({ catalog }))
                .catch(() => callback({ catalog: null }));
            return true;
        }
        if (request.message === "checkExtensionUpdate") {
            if (!extensionUpdateCheckEnabled()) {
                callback({ status: "unpublished" });
                return false;
            }
            checkExtensionUpdate(true).then(callback).catch(() => callback({ status: "failed" }));
            return true;
        }
        if (request.message === "checkSponsorRegexConfigUpdate") {
            checkSponsorRegexConfigUpdate(true).then(callback).catch(() => callback({ status: "failed" }));
            return true;
        }
        if (request.message === "reportCidReplacement") {
            reportCidReplacement(request.candidates).then(callback).catch(() => callback({ migrated: false }));
            return true;
        }
        if (request.message === "sendRequest") {
            const contributionRequest = request.type === "GET" && ["/api/contributionStats", "/api/communityStats"].includes(request.endpoint);
            const capabilitiesRequest = request.type === "GET" && request.endpoint === "/api/capabilities";
            const apiRequest = contributionRequest
                ? callAPI(request.type, request.endpoint, request.data, false, request.headers, {
                    retry: true, recordFailure: false, switchOnRetrySuccess: false,
                    timeoutMs: 5000, maxResponseBytes: 128 * 1024,
                    validateResponse: response => {
                        if (response.status !== 200) return true;
                        try {
                            const data: unknown = JSON.parse(response.responseText);
                            if (request.endpoint === "/api/communityStats") return isCommunityStats(data);
                            const validate = contributionValidator(request.data?.fields);
                            return validate(data, request.data?.publicUserID, Number(request.data?.year));
                        } catch {
                            return false;
                        }
                    },
                })
                : capabilitiesRequest
                    ? callAPI(request.type, request.endpoint, request.data, false, request.headers, {
                        retry: true, recordFailure: false, switchOnRetrySuccess: false,
                        timeoutMs: 5000, maxResponseBytes: 32 * 1024,
                    })
                    : callAPI(request.type, request.endpoint, request.data, false, request.headers);
            apiRequest.then(callback)
                .catch(() => {
                    callback({ responseText: "", status: -1, ok: false });
                });
            return true;
        }

        if (request.message === "getHash") {
            getHash(request.value, request.times)
                .then(callback)
                .catch((e) => {
                    callback({ error: e?.message });
                });
            return true;
        }

        if (request.message === "getServerStatus") {
            serverRouter
                .getStatus()
                .then(callback)
                .catch(() => callback({ activeAddress: "", nodes: [] }));
            return true;
        }

        if (request.message === "probeServerNode") {
            serverRouter
                .probe(request.address)
                .then(callback)
                .catch(() => callback({ activeAddress: "", nodes: [] }));
            return true;
        }

        if (request.message === "checkServerAddress") {
            serverRouter
                .checkAddress(request.address)
                .then(callback)
                .catch(() => callback({ address: request.address, healthState: "open" }));
            return true;
        }

        // ============ Request Handlers ============
        if (request.message === "getVideoLabel") {
            getVideoLabelBackground(request.videoID as NewVideoID, Boolean(request.refreshCache))
                .then((category) => callback({ category }))
                .catch(() => callback({ category: null }));
            return true;
        }

        if (request.message === "getSegments") {
            getSegmentsBackground(
                request.videoID as NewVideoID,
                Boolean(request.ignoreCache)
            )
                .then((response) => callback({ response }))
                .catch(() => callback({ response: { segments: null, status: -1 } }));
            return true;
        }

        if (request.message === "submitVote") {
            submitVote(request.type, request.UUID, request.category).then(callback);
            return true;
        }

        // ============ Cache Management Handlers ============
        if (request.message === "getCacheStats") {
            getCacheStatsBackground()
                .then((stats) => callback({ stats }))
                .catch(() => callback({ stats: null }));
            return true;
        }

        if (request.message === "clearAllCache") {
            Promise.all([clearAllCacheBackground(), clearLocalAiCache()])
                .then(() => callback({ ok: true }))
                .catch((error: Error) => callback({ ok: false, error: error.message }));
            return true;
        }

        const localAiHandled = handleLocalAiMessage(request as Record<string, unknown>, sender, callback);
        if (localAiHandled !== undefined) {
            return localAiHandled;
        }

        return false;
    });
}

/**
 * Get cache statistics for segments and video labels caches
 */
async function getCacheStatsBackground(): Promise<{ segments: CacheStats; videoLabels: CacheStats }> {
    const segmentStats = segmentsCache.getCacheStats();
    const videoLabelStats = videoLabelCache.getCacheStats();

    return {
        segments: segmentStats,
        videoLabels: videoLabelStats,
    };
}
