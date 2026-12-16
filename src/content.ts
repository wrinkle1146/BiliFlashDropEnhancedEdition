import { registerUploaderSkipIntro } from "./content/uploaderSkipIntro";
import { registerSkipRules } from "./content/skipRules/runtime";
import { recordSkippedSegments, resetSponsorSkipped } from "./content/skipStats";
import Config from "./config";
import { createContentApp } from "./content/app";
import { CONTENT_EVENTS } from "./content/app/events";
import { registerPopupManager } from "./content/popupManager";
import { registerPlayerUiLifecycle } from "./content/playerUi";
import { setupPageLoadingListener } from "./content/pageReadiness";
import { applyPagePurify, registerPagePurify } from "./content/pagePurify";
import {
    getPreviewBar,
    registerPreviewBarManager,
    removeDurationAfterSkip,
} from "./content/previewBarManager";
import {
    registerSegmentSubmission,
    resetSubmissionState,
    getCategoryPill,
    getSkipButtonControlBar,
} from "./content/segmentSubmission";
import { registerSkipUIManager } from "./content/skipUIManager";
import {
    contentState,
    getPageLoaded,
    syncContentStateStore,
} from "./content/state";
import { registerLocalAiManager, resetLocalAiState } from "./content/localAiManager";
import { setupMessageListener } from "./content/messageHandler";
import { addHotkeyListener } from "./content/hotkeyHandler";
import { registerVideoListeners } from "./content/videoListeners";
import { DynamicListener, CommentListener } from "./render/DynamicAndCommentSponsorBlock";
import { checkPageForNewThumbnails, setupThumbnailListener } from "./thumbnail-utils/thumbnailManagement";
import {
    ChannelIDInfo,
    ChannelIDStatus,
    PageType,
} from "./types";
import { addCleanupListener, cleanPage } from "./utils/cleanup";
import { getPlayerSurfaces, observePlayerSurfaces } from "./player/PlayerSurface";
import { GenericUtils } from "./utils/genericUtils";
import { initI18n } from "./utils/i18n";
import { logDebug, logUiLifecycle } from "./utils/logger";
import {
    detectPageType,
    getPageType,
    getVideoID,
    setupVideoModule,
} from "./utils/video";

const app = createContentApp();
let lifecycleRegistered = false;
let surfaceStylesPromise: Promise<string> | null = null;

function loadSurfaceStyles(): Promise<string> {
    if (!surfaceStylesPromise) {
        surfaceStylesPromise = Promise.all([
            fetch(chrome.runtime.getURL("content.css")).then(r => r.text()),
            fetch(chrome.runtime.getURL("shared.css")).then(r => r.text()),
        ]).then(parts => parts.join("\n"));
    }
    return surfaceStylesPromise;
}

setupPageLoadingListener();
contentState.pageType = detectPageType();
contentState.pageUrl = document.URL;
syncContentStateStore("content.bootstrap");

if (getPageType() === PageType.Unsupported || getPageType() === PageType.Live) {
    logDebug(`Skipping content initialization on unsupported page: ${window.location.href}`);
} else {
    void Config.ready
        .then(() => initI18n())
        .then(init)
        .catch(error => console.error("[SponsorBlock] Content initialization failed", error));
}



function init(): void {
    cleanPage();
    addCleanupListener(observePlayerSurfaces(surface => {
        if (surface.kind === "page") return () => undefined;
        const fallbackCss = [
            `@import url("${chrome.runtime.getURL("content.css")}");`,
            `@import url("${chrome.runtime.getURL("shared.css")}");`,
        ].join("\n");
        return surface.mountStyles(fallbackCss, loadSurfaceStyles());
    }));
    logUiLifecycle("content", "state", {
        action: "init",
        pageType: getPageType(),
        pageLoaded: getPageLoaded(),
        controls: document.querySelector(".bpx-player-control-bottom-right"),
        progress: document.querySelector(".bpx-player-progress-schedule"),
    });

    if (!lifecycleRegistered) {
        lifecycleRegistered = true;
        app.bus.on(CONTENT_EVENTS.VIDEO_RESET_REQUESTED, () => resetValues());
        app.bus.on(CONTENT_EVENTS.VIDEO_ID_CHANGED, () => {
            void videoIDChange();
        });
        app.bus.on(CONTENT_EVENTS.PAGE_CONTEXT_CHANGED, ({ pageType, url }) => {
            contentState.pageType = pageType;
            contentState.pageUrl = url;
            applyPagePurify(pageType);
            checkPageForNewThumbnails();
        });
        app.bus.on(CONTENT_EVENTS.VIDEO_CHANNEL_RESOLVED, ({ channelIDInfo }) => {
            void channelIDChange(channelIDInfo);
        });
        app.bus.on(CONTENT_EVENTS.CHANNEL_WHITELIST_CHANGED, ({ videoID, reason }) => {
            if (videoID !== getVideoID()) {
                return;
            }

            if (reason === "popupToggle") {
                void app.commands.execute("segments/lookup", {});
                return;
            }
        });

    }

    registerPreviewBarManager();
    registerSegmentSubmission();
    registerPopupManager();
    registerSkipUIManager();
    registerSkipRules({ record: recordSkippedSegments });
    registerLocalAiManager();
    app.commands.register("config/applyCategoryColors", () => setCategoryColorCSSVariables());

    setCategoryColorCSSVariables();

    if (
        [PageType.Dynamic, PageType.Channel].includes(detectPageType()) &&
        (Config.config.dynamicAndCommentSponsorBlocker && Config.config.dynamicSponsorBlock)
    ) {
        DynamicListener();
    }

    if (
        [PageType.Video, PageType.List, PageType.Dynamic, PageType.Channel, PageType.Opus, PageType.Festival].includes(getPageType()) &&
        (Config.config.dynamicAndCommentSponsorBlocker && Config.config.commentSponsorBlock)
    ) {
        CommentListener();
    }

    registerVideoListeners();
    registerPlayerUiLifecycle();
    registerUploaderSkipIntro();

    setupVideoModule();
    registerPagePurify();

    setupThumbnailListener();

    addHotkeyListener();
    setupMessageListener();
}

function resetValues() {
    resetSubmissionState();
    resetLocalAiState();

    contentState.previewedSegment = false;
    contentState.sponsorTimes = [];
    contentState.rawSegments = undefined;
    resetSponsorSkipped();
    contentState.lastResponseStatus = 0;
    contentState.shownSegmentFailedToFetchWarning = false;

    contentState.videoInfo = null;
    contentState.channelWhitelisted = false;
    contentState.lockedCategories = [];

    if (getPreviewBar() !== null) {
        getPreviewBar().clear();
    }

    removeDurationAfterSkip();
    contentState.sponsorDataFound = false;

    app.ui.patchState({
        selectedSegment: null,
        lastPreviewBarUpdate: null,
    });

    getSkipButtonControlBar()?.disable();
    getCategoryPill()?.resetSegment();

    void app.commands.execute("skip/closeNotices", { includeAdvance: true });

    contentState.activeSkipKeybindElement = null;

    syncContentStateStore("content.resetValues");
}

async function videoIDChange(): Promise<void> {
    logUiLifecycle("content", "wait", {
        action: "videoIDChange",
        videoID: getVideoID(),
        previewBarPresent: getPreviewBar() !== null,
        controls: document.querySelector(".bpx-player-control-bottom-right"),
        progress: document.querySelector(".bpx-player-progress-schedule"),
    });

    chrome.runtime.sendMessage({
        message: "videoChanged",
        videoID: getVideoID(),
        whitelisted: contentState.channelWhitelisted,
    });

    void app.commands.execute("segments/lookup", {});
    checkPageForNewThumbnails();

    void app.commands.execute("segments/updateSubmitting", { getFromConfig: true });

    if (
        [PageType.Video, PageType.List, PageType.Dynamic, PageType.Channel, PageType.Opus, PageType.Festival].includes(getPageType()) &&
        (Config.config.dynamicAndCommentSponsorBlocker && Config.config.commentSponsorBlock)
    ) {
        CommentListener();
    }
}

async function channelIDChange(channelIDInfo: ChannelIDInfo) {
    const whitelistedChannels = Config.config.whitelistedChannels;

    if (
        whitelistedChannels != undefined &&
        channelIDInfo.status === ChannelIDStatus.Found &&
        whitelistedChannels.some((ch) => ch.id === channelIDInfo.id)
    ) {
        contentState.channelWhitelisted = true;
        syncContentStateStore("content.channelIDChange");
        app.bus.emit(
            CONTENT_EVENTS.CHANNEL_WHITELIST_CHANGED,
            {
                videoID: getVideoID(),
                whitelisted: true,
                reason: "channelResolved",
            },
            { source: "content.channelIDChange" }
        );
    }
}

function setCategoryColorCSSVariables() {
    let css = ":root {";
    for (const [category, config] of Object.entries(Config.config.barTypes).concat(Object.entries(Config.config.dynamicSponsorTypes))) {
        css += `--sb-category-${category}: ${config.color};`;
        css += `--darkreader-bg--sb-category-${category}: ${config.color};`;

        const luminance = GenericUtils.getLuminance(config.color);
        css += `--sb-category-text-${category}: ${luminance > 128 ? "black" : "white"};`;
        css += `--darkreader-text--sb-category-text-${category}: ${luminance > 128 ? "black" : "white"};`;
    }
    css += "}";

    for (const surface of getPlayerSurfaces()) {
        const doc = surface.document;
        let style = doc.getElementById("sbCategoryColorStyle");
        if (!style) {
            style = doc.createElement("style");
            style.id = "sbCategoryColorStyle";
            (doc.head || doc.documentElement).appendChild(style);
        }
        style.textContent = css;
    }
}
