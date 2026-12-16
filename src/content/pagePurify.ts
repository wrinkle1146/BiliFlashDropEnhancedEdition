import Config from "../config";
import {
    PURIFY_CONFIG_KEYS,
    PurifyConfigKey,
    RECOMMENDED_PURIFY_CONFIG_KEYS,
} from "../config/purifyKeys";
import { getPlayerSurfaces, observePlayerSurfaces } from "../player/PlayerSurface";
import { PageType } from "../types";
import { addCleanupListener } from "../utils/cleanup";
import { getPageType } from "../utils/video";

export { PURIFY_CONFIG_KEYS, RECOMMENDED_PURIFY_CONFIG_KEYS };
export type { PurifyConfigKey };

const PLAYBACK_PAGE_TYPES = new Set<PageType>([
    PageType.Video,
    PageType.List,
    PageType.Festival,
    PageType.Anime,
]);

const PURIFY_ATTRIBUTES: ReadonlyArray<readonly [PurifyConfigKey, string]> = [
    ["purifyHidePlayerPopups", "data-bfd-purify-player-popups"],
    ["purifyHidePlayerLinkCards", "data-bfd-purify-player-link-cards"],
    ["purifyHidePlayerEndingPanel", "data-bfd-purify-player-ending"],
    ["purifyHideSidebarAds", "data-bfd-purify-sidebar-ads"],
    ["purifyHideVideoUnderBanner", "data-bfd-purify-under-banner"],
    ["purifyHideCommentAds", "data-bfd-purify-comment-ads"],
    ["purifyHideRelatedVideos", "data-bfd-purify-related-videos"],
];

const PURIFY_KEYS = new Set<string>(PURIFY_CONFIG_KEYS);

const COMMENT_STYLE_ATTR = "data-bfd-purify-comment-ads";
const COMMENT_CONTAINER_HOST_TAGS = new Set<string>([
    "bili-comments",
    "bili-comment-thread-renderer",
    "bili-comment-renderer",
    "bili-comment-replies-renderer",
    "bili-comment-reply-renderer",
]);
const COMMENT_SHADOW_HOST_SELECTOR = [
    "bili-comments",
    "bili-comments-header-renderer",
    "bili-comment-thread-renderer",
    "bili-comment-renderer",
    "bili-comment-replies-renderer",
    "bili-comment-reply-renderer",
    "bili-rich-text",
].join(", ");

const HEADER_NOTICE_CSS = "#notice, .notice, bili-comments-notice { display: none !important; }";
const RICH_TEXT_SEARCH_WORD_CSS = [
    'a[data-type="search"], a.search-word { color: inherit !important; pointer-events: none !important; cursor: text !important; text-decoration: none !important; }',
    'a[data-type="search"] img, a[data-type="search"] svg, a[data-type="search"] i, a[data-type="search"] .jump-img, a.search-word img, a.search-word svg, a.search-word i, a.search-word .jump-img { display: none !important; }',
].join("\n");

const UNATTACHED_RETRY_DELAY_MS = 120;
const MAX_UNATTACHED_RETRIES = 3;

let commentPurifyActive = false;
let documentObserver: MutationObserver | null = null;
const shadowObservers = new Map<HTMLElement, { shadow: ShadowRoot; observer: MutationObserver }>();
const injectedStyles = new Set<HTMLStyleElement>();
const pendingScanRoots = new Set<Document | ShadowRoot | Element>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let unattachedRetryTimer: ReturnType<typeof setTimeout> | null = null;
let unattachedRetryCount = 0;
let syncListenerRegistered = false;
let surfaceObserverCleanup: (() => void) | null = null;
const trackedDocuments = new Set<Document>();

function getCommentShadowStyleText(tagName: string): string | null {
    switch (tagName.toLowerCase()) {
        case "bili-comments-header-renderer":
            return HEADER_NOTICE_CSS;
        case "bili-rich-text":
            return RICH_TEXT_SEARCH_WORD_CSS;
        default:
            return null;
    }
}

function ensureShadowStyle(host: HTMLElement, shadow: ShadowRoot): void {
    const cssText = getCommentShadowStyleText(host.tagName);
    if (!cssText) return;

    let style = shadow.querySelector<HTMLStyleElement>(`style[${COMMENT_STYLE_ATTR}="1"]`);
    if (!style) {
        style = document.createElement("style");
        style.setAttribute(COMMENT_STYLE_ATTR, "1");
        shadow.appendChild(style);
    }
    if (style.textContent !== cssText) {
        style.textContent = cssText;
    }
    injectedStyles.add(style);
}

function clearPendingTimers(): void {
    if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
    }
    if (unattachedRetryTimer !== null) {
        clearTimeout(unattachedRetryTimer);
        unattachedRetryTimer = null;
    }
    pendingScanRoots.clear();
    unattachedRetryCount = 0;
}

function scheduleUnattachedRetry(): void {
    if (!commentPurifyActive || unattachedRetryTimer !== null || unattachedRetryCount >= MAX_UNATTACHED_RETRIES) {
        return;
    }
    unattachedRetryCount += 1;
    unattachedRetryTimer = setTimeout(() => {
        unattachedRetryTimer = null;
        if (!commentPurifyActive) return;
        pruneDisconnectedShadowObservers();
        const stillUnattached = observeCommentTree(document);
        if (!stillUnattached) {
            unattachedRetryCount = 0;
        } else {
            scheduleUnattachedRetry();
        }
    }, UNATTACHED_RETRY_DELAY_MS);
}

function scheduleRootScan(root: Document | ShadowRoot | Element): void {
    if (!commentPurifyActive) return;
    pendingScanRoots.add(root);
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
        flushTimer = null;
        if (!commentPurifyActive) {
            pendingScanRoots.clear();
            return;
        }
        pruneDisconnectedShadowObservers();
        const roots = Array.from(pendingScanRoots);
        pendingScanRoots.clear();
        let hasUnattached = false;
        for (const nextRoot of roots) {
            if (nextRoot instanceof Element && !nextRoot.isConnected) continue;
            if (observeCommentTree(nextRoot)) {
                hasUnattached = true;
            }
        }
        if (hasUnattached) {
            scheduleUnattachedRetry();
        } else {
            unattachedRetryCount = 0;
        }
    }, 0);
}

function nodeMayContainCommentHost(node: Node): node is Element {
    if (!(node instanceof Element)) return false;
    return node.matches(COMMENT_SHADOW_HOST_SELECTOR) || node.querySelector(COMMENT_SHADOW_HOST_SELECTOR) !== null;
}

function processCommentHost(host: HTMLElement): boolean {
    const shadow = host.shadowRoot;
    if (!shadow) {
        return true;
    }

    ensureShadowStyle(host, shadow);

    const tagName = host.tagName.toLowerCase();
    if (COMMENT_CONTAINER_HOST_TAGS.has(tagName)) {
        const existing = shadowObservers.get(host);
        if (existing?.shadow !== shadow) {
            existing?.observer.disconnect();
            const observer = new MutationObserver((mutations) => {
                if (!commentPurifyActive) return;
                let shouldScan = false;
                let shouldPrune = false;
                for (const mutation of mutations) {
                    for (const added of mutation.addedNodes) {
                        if (nodeMayContainCommentHost(added)) {
                            shouldScan = true;
                            break;
                        }
                    }
                    if (!shouldPrune && mutation.removedNodes.length > 0) {
                        for (const removed of mutation.removedNodes) {
                            if (nodeMayContainCommentHost(removed)) {
                                shouldPrune = true;
                                break;
                            }
                        }
                    }
                }
                if (shouldScan) {
                    scheduleRootScan(shadow);
                } else if (shouldPrune) {
                    pruneDisconnectedShadowObservers();
                }
            });
            observer.observe(shadow, { childList: true, subtree: true });
            shadowObservers.set(host, { shadow, observer });
        }
        return observeCommentTree(shadow);
    }

    return false;
}

function observeCommentTree(root: Document | ShadowRoot | Element): boolean {
    let hasUnattached = false;
    if (root instanceof HTMLElement && root.matches(COMMENT_SHADOW_HOST_SELECTOR)) {
        if (processCommentHost(root)) {
            hasUnattached = true;
        }
    }
    for (const host of root.querySelectorAll<HTMLElement>(COMMENT_SHADOW_HOST_SELECTOR)) {
        if (processCommentHost(host)) {
            hasUnattached = true;
        }
    }
    return hasUnattached;
}

function pruneDisconnectedShadowObservers(): void {
    for (const [host, entry] of shadowObservers) {
        if (!host.isConnected) {
            entry.observer.disconnect();
            shadowObservers.delete(host);
        }
    }
    for (const style of injectedStyles) {
        if (!style.isConnected) {
            injectedStyles.delete(style);
        }
    }
}

function scanCommentShadows(): void {
    if (!commentPurifyActive) return;
    pruneDisconnectedShadowObservers();
    const hasUnattached = observeCommentTree(document);
    if (hasUnattached) {
        scheduleUnattachedRetry();
    } else {
        unattachedRetryCount = 0;
    }
}

function enableCommentPurify(): void {
    if (!commentPurifyActive) {
        commentPurifyActive = true;
        if (!documentObserver) {
            documentObserver = new MutationObserver((mutations) => {
                if (!commentPurifyActive) return;
                let shouldPrune = false;
                for (const mutation of mutations) {
                    for (const added of mutation.addedNodes) {
                        if (nodeMayContainCommentHost(added)) {
                            scheduleRootScan(added);
                        }
                    }
                    if (!shouldPrune && mutation.removedNodes.length > 0) {
                        for (const removed of mutation.removedNodes) {
                            if (nodeMayContainCommentHost(removed)) {
                                shouldPrune = true;
                                break;
                            }
                        }
                    }
                }
                if (shouldPrune) {
                    pruneDisconnectedShadowObservers();
                }
            });
            if (document.documentElement) {
                documentObserver.observe(document.documentElement, { childList: true, subtree: true });
            }
        }
    }
    scanCommentShadows();
}

function disableCommentPurify(): void {
    commentPurifyActive = false;
    clearPendingTimers();
    documentObserver?.disconnect();
    documentObserver = null;

    for (const entry of shadowObservers.values()) {
        entry.observer.disconnect();
    }
    shadowObservers.clear();

    for (const style of injectedStyles) {
        style.remove();
    }
    injectedStyles.clear();
}

function getTargetDocuments(): Document[] {
    const docs = new Set<Document>([document]);
    try {
        for (const surface of getPlayerSurfaces()) {
            if (surface?.document) {
                docs.add(surface.document);
            }
        }
    } catch {
        // Fallback to the main document if player surface inspection is unavailable.
    }
    for (const doc of docs) {
        trackedDocuments.add(doc);
    }
    return Array.from(docs);
}

function clearPurifyAttributesOnDocument(doc: Document): void {
    const root = doc.documentElement;
    if (!root) return;
    for (const [, attr] of PURIFY_ATTRIBUTES) {
        root.removeAttribute(attr);
    }
}

function clearPurifyAttributes(): void {
    for (const doc of getTargetDocuments()) {
        clearPurifyAttributesOnDocument(doc);
    }
    for (const doc of trackedDocuments) {
        clearPurifyAttributesOnDocument(doc);
    }
}

function applyAttributesToDocument(doc: Document): void {
    const root = doc.documentElement;
    if (!root) return;
    const config = Config.config;
    for (const [key, attr] of PURIFY_ATTRIBUTES) {
        if (config?.[key]) {
            root.setAttribute(attr, "1");
        } else {
            root.removeAttribute(attr);
        }
    }
}

export function applyPagePurify(pageType?: PageType): void {
    const resolvedPageType = pageType ?? getPageType();
    if (!PLAYBACK_PAGE_TYPES.has(resolvedPageType)) {
        clearPurifyAttributes();
        disableCommentPurify();
        return;
    }

    for (const doc of getTargetDocuments()) {
        applyAttributesToDocument(doc);
    }

    if (Config.config?.purifyHideCommentAds) {
        enableCommentPurify();
    } else {
        disableCommentPurify();
    }
}

function onConfigSync(changes: Record<string, unknown>): void {
    if (Object.keys(changes).some((key) => PURIFY_KEYS.has(key))) {
        applyPagePurify();
    }
}

export function registerPagePurify(): void {
    applyPagePurify();

    if (!surfaceObserverCleanup) {
        surfaceObserverCleanup = observePlayerSurfaces((surface) => {
            const doc = surface?.document;
            if (!doc) return () => undefined;
            trackedDocuments.add(doc);
            if (PLAYBACK_PAGE_TYPES.has(getPageType())) {
                applyAttributesToDocument(doc);
            } else {
                clearPurifyAttributesOnDocument(doc);
            }
            return () => {
                clearPurifyAttributesOnDocument(doc);
                trackedDocuments.delete(doc);
            };
        });
    }

    if (!syncListenerRegistered) {
        Config.configSyncListeners.push(onConfigSync);
        syncListenerRegistered = true;
    }

    addCleanupListener(() => {
        clearPurifyAttributes();
        disableCommentPurify();
        surfaceObserverCleanup?.();
        surfaceObserverCleanup = null;
        trackedDocuments.clear();
        if (syncListenerRegistered) {
            const idx = Config.configSyncListeners.indexOf(onConfigSync);
            if (idx !== -1) {
                Config.configSyncListeners.splice(idx, 1);
            }
            syncListenerRegistered = false;
        }
    });
}
