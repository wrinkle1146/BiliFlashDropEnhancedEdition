import { sourceId } from "../utils/injectedScriptMessageUtils";
import type { WhisperPlatform } from "../ai/whisper/types";

export interface CapturedAudioSnapshot {
    readonly platform: WhisperPlatform;
    readonly videoId: string;
    readonly cid: string;
    readonly urls: string[];
    readonly durationSec?: number;
    readonly codecs?: string;
    readonly bandwidth?: number;
    readonly capturedAt: number;
}

interface BiliDashAudioItem {
    id?: number;
    bandwidth?: number;
    codecs?: string;
    baseUrl?: string;
    base_url?: string;
    backupUrl?: string[];
    backup_url?: string[];
}

const MAX_CACHE_ENTRIES = 32;
const biliAudioByKey = new Map<string, CapturedAudioSnapshot>();
const biliAudioByCid = new Map<string, CapturedAudioSnapshot>();
const douyinAudioById = new Map<string, CapturedAudioSnapshot>();
let douyinHookInstalled = false;

function dedupeValidUrls(candidates: Array<string | null | undefined>, baseOrigin?: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidates) {
        if (typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let resolved = trimmed;
        if (trimmed.startsWith("//")) {
            resolved = `https:${trimmed}`;
        } else if (trimmed.startsWith("/") && baseOrigin) {
            resolved = `${baseOrigin.replace(/\/+$/, "")}${trimmed}`;
        }
        if (!/^https?:\/\//i.test(resolved)) continue;
        if (!seen.has(resolved)) {
            seen.add(resolved);
            out.push(resolved);
        }
    }
    return out;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
    if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
}

/**
 * Select the best Bilibili DASH pure-audio track:
 * prefer AAC-LC (`mp4a.40.2`) with the lowest bandwidth, else lowest bandwidth overall.
 */
export function selectBilibiliDashAudio(dashAudio: unknown): {
    urls: string[];
    codecs?: string;
    bandwidth?: number;
} | null {
    if (!Array.isArray(dashAudio) || dashAudio.length === 0) return null;
    const valid = (dashAudio as BiliDashAudioItem[]).filter(
        (item) =>
            item &&
            typeof item === "object" &&
            (typeof item.baseUrl === "string" ||
                typeof item.base_url === "string" ||
                (Array.isArray(item.backupUrl) && item.backupUrl.length > 0) ||
                (Array.isArray(item.backup_url) && item.backup_url.length > 0))
    );
    if (valid.length === 0) return null;

    const aacLc = valid.filter((item) => item.codecs === "mp4a.40.2");
    const pool = aacLc.length > 0 ? aacLc : valid;
    const best = pool.reduce((a, b) => {
        const bwA = typeof a.bandwidth === "number" && Number.isFinite(a.bandwidth) ? a.bandwidth : Infinity;
        const bwB = typeof b.bandwidth === "number" && Number.isFinite(b.bandwidth) ? b.bandwidth : Infinity;
        return bwA <= bwB ? a : b;
    });

    const urls = dedupeValidUrls([
        best.baseUrl,
        best.base_url,
        ...(Array.isArray(best.backupUrl) ? best.backupUrl : []),
        ...(Array.isArray(best.backup_url) ? best.backup_url : []),
    ]);
    if (urls.length === 0) return null;
    return {
        urls,
        codecs: best.codecs,
        bandwidth: best.bandwidth,
    };
}

export function extractBilibiliAudioFromPlayinfo(
    playinfo: unknown,
    fallback?: { bvid?: string; cid?: string }
): CapturedAudioSnapshot | null {
    if (!playinfo || typeof playinfo !== "object") return null;
    const root = playinfo as {
        data?: { dash?: { audio?: unknown; duration?: number }; timelength?: number };
        result?: { dash?: { audio?: unknown; duration?: number }; timelength?: number };
        dash?: { audio?: unknown; duration?: number };
    };
    const dash = root.data?.dash ?? root.result?.dash ?? root.dash;
    if (!dash) return null;

    const selected = selectBilibiliDashAudio(dash.audio);
    if (!selected) return null;

    const durationSec =
        typeof dash.duration === "number" && Number.isFinite(dash.duration) && dash.duration > 0
            ? dash.duration
            : typeof (root.data?.timelength ?? root.result?.timelength) === "number"
                ? Math.round((root.data?.timelength ?? root.result?.timelength ?? 0) / 1000)
                : undefined;

    return {
        platform: "bilibili",
        videoId: fallback?.bvid || "",
        cid: fallback?.cid || "",
        urls: selected.urls,
        durationSec,
        codecs: selected.codecs,
        bandwidth: selected.bandwidth,
        capturedAt: Date.now(),
    };
}

export function isBilibiliPlayurlEndpoint(rawUrl: string): boolean {
    return (
        rawUrl.includes("/x/player/wbi/playurl") ||
        rawUrl.includes("/x/player/playurl") ||
        rawUrl.includes("/pgc/player/web/playurl") ||
        rawUrl.includes("/pgc/player/web/v2/playurl")
    );
}

export function recordBilibiliPlayurlPayload(rawUrl: string, payload: unknown): void {
    let bvid = "";
    let cid = "";
    try {
        const resolved = new URL(rawUrl, typeof window !== "undefined" ? window.location.href : "https://www.bilibili.com/");
        bvid = resolved.searchParams.get("bvid") || "";
        cid = resolved.searchParams.get("cid") || "";
    } catch {
        // Ignore malformed URL.
    }

    const snap = extractBilibiliAudioFromPlayinfo(payload, { bvid, cid });
    if (!snap) return;

    if (bvid && cid) {
        setBounded(biliAudioByKey, `${bvid}:${cid}`, snap);
    }
    if (cid) {
        setBounded(biliAudioByCid, cid, snap);
    }
}

export function getCapturedBilibiliAudio(bvid?: string, cid?: string): CapturedAudioSnapshot | null {
    if (bvid && cid) {
        const exact = biliAudioByKey.get(`${bvid}:${cid}`);
        if (exact) return exact;
    }
    if (cid) {
        const byCid = biliAudioByCid.get(cid);
        if (byCid) return byCid;
    }

    // Fallback: inspect MAIN-world `window.__playinfo__` directly.
    if (typeof window !== "undefined") {
        const win = window as unknown as {
            __playinfo__?: unknown;
            __INITIAL_STATE__?: { bvid?: string; videoData?: { bvid?: string; cid?: number | string } };
        };
        const pageBvid = win.__INITIAL_STATE__?.bvid || win.__INITIAL_STATE__?.videoData?.bvid || "";
        const pageCid = String(win.__INITIAL_STATE__?.videoData?.cid || "");
        // Avoid returning stale __playinfo__ when user SPA-navigated to another bvid/cid.
        const bvidMatches = !bvid || !pageBvid || bvid === pageBvid;
        const cidMatches = !cid || !pageCid || cid === pageCid;
        if (win.__playinfo__ && bvidMatches && cidMatches) {
            return extractBilibiliAudioFromPlayinfo(win.__playinfo__, {
                bvid: bvid || pageBvid,
                cid: cid || pageCid,
            });
        }
    }
    return null;
}

interface DouyinBitRateAudioItem {
    audio_meta?: {
        bitrate?: number;
        codec_type?: string;
        url_list?: {
            fallback_url?: string;
            main_url?: string;
            backup_url?: string | string[];
        };
    };
}

/**
 * Build the Douyin web aweme detail URL with the required webapp parameters.
 * Without `device_platform=webapp&aid=6383&...`, Douyin returns HTTP 200 with
 * `bit_rate_audio` stripped out.
 */
export function buildDouyinDetailUrl(awemeId: string, origin = "https://www.douyin.com"): string {
    const base = origin.replace(/\/+$/, "");
    return (
        `${base}/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web` +
        `&aweme_id=${encodeURIComponent(awemeId)}` +
        `&request_source=600&origin_type=video_page&update_version_code=170400` +
        `&pc_client_type=1&version_code=170400&version_name=17.4.0&cookie_enabled=true`
    );
}

interface DouyinAwemeLike {
    aweme_id?: string | number;
    video?: {
        duration?: number;
        bit_rate_audio?: DouyinBitRateAudioItem[];
    };
}

/**
 * Extract Douyin pure-audio stream URLs from an aweme object.
 * Prioritizes `fallback_url` (same-origin `/aweme/v1/play/...` which 302s without Referer),
 * followed by `main_url` and `backup_url`. Never downloads full video streams (`bit_rate`).
 */
export function selectDouyinAudioFromAweme(
    aweme: unknown,
    origin = "https://www.douyin.com"
): CapturedAudioSnapshot | null {
    if (!aweme || typeof aweme !== "object") return null;
    const item = aweme as DouyinAwemeLike;
    const awemeId = item.aweme_id != null ? String(item.aweme_id) : "";
    const list = item.video?.bit_rate_audio;
    if (!awemeId || !Array.isArray(list) || list.length === 0) return null;

    const valid = list.filter((entry) => entry?.audio_meta?.url_list);
    if (valid.length === 0) return null;

    const best = valid.reduce((a, b) => {
        const bwA = a.audio_meta?.bitrate ?? Infinity;
        const bwB = b.audio_meta?.bitrate ?? Infinity;
        return bwA <= bwB ? a : b;
    });
    const urlList = best.audio_meta?.url_list;
    const backupUrls = Array.isArray(urlList?.backup_url)
        ? urlList!.backup_url
        : [urlList?.backup_url];
    const urls = dedupeValidUrls(
        [urlList?.fallback_url, urlList?.main_url, ...backupUrls],
        origin
    );
    if (urls.length === 0) return null;

    const rawDuration = item.video?.duration;
    const durationSec =
        typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
            ? rawDuration > 1000
                ? rawDuration / 1000
                : rawDuration
            : undefined;

    return {
        platform: "douyin",
        videoId: awemeId,
        cid: awemeId,
        urls,
        durationSec,
        codecs: best.audio_meta?.codec_type,
        bandwidth: best.audio_meta?.bitrate,
        capturedAt: Date.now(),
    };
}

export function extractDouyinAudiosFromPayload(
    payload: unknown,
    origin = "https://www.douyin.com"
): CapturedAudioSnapshot[] {
    if (!payload || typeof payload !== "object") return [];
    const obj = payload as {
        aweme_detail?: unknown;
        aweme_list?: unknown[];
        data?: Array<{ aweme_info?: unknown }>;
    };
    const results: CapturedAudioSnapshot[] = [];

    if (obj.aweme_detail) {
        const snap = selectDouyinAudioFromAweme(obj.aweme_detail, origin);
        if (snap) results.push(snap);
    }
    if (Array.isArray(obj.aweme_list)) {
        for (const aweme of obj.aweme_list) {
            const snap = selectDouyinAudioFromAweme(aweme, origin);
            if (snap) results.push(snap);
        }
    }
    if (Array.isArray(obj.data)) {
        for (const entry of obj.data) {
            if (entry?.aweme_info) {
                const snap = selectDouyinAudioFromAweme(entry.aweme_info, origin);
                if (snap) results.push(snap);
            }
        }
    }
    return results;
}

interface DouyinPlayerAudioItem {
    mediaType?: string;
    media_type?: string;
    audioQuality?: unknown;
    bitrate?: number;
    codecType?: string;
    codec_type?: string;
    main_url?: string;
    backup_url_1?: string;
    backup_url?: string | string[];
    fallback_url?: string;
    url?: Array<string | { src?: string }>;
}

function isDouyinPlayerAudioItem(item: DouyinPlayerAudioItem | null | undefined): boolean {
    if (!item || typeof item !== "object") return false;
    const mediaType = String(item.mediaType ?? item.media_type ?? "").toLowerCase();
    if (mediaType === "audio") return true;
    if (item.audioQuality != null && item.audioQuality !== "") return true;
    const sampleUrls: string[] = [];
    if (typeof item.main_url === "string") sampleUrls.push(item.main_url);
    if (typeof item.backup_url_1 === "string") sampleUrls.push(item.backup_url_1);
    if (Array.isArray(item.url)) {
        for (const u of item.url) {
            if (typeof u === "string") sampleUrls.push(u);
            else if (u && typeof u.src === "string") sampleUrls.push(u.src);
        }
    }
    return sampleUrls.some((u) => u.includes("media-audio"));
}

/**
 * Extract pure-audio stream URLs directly from Douyin's active `window.player.config`
 * (zero API calls, zero anti-bot signing required — works for SSR `/jingxuan?modal_id=...`).
 */
export function extractDouyinAudioFromPlayer(
    player: unknown,
    expectedAwemeId: string,
    origin = "https://www.douyin.com"
): CapturedAudioSnapshot | null {
    if (!player || typeof player !== "object" || !expectedAwemeId) return null;
    const p = player as {
        duration?: number;
        config?: {
            vid?: string | number;
            awemeId?: string | number;
            DASHPlugin?: { dashOpts?: { dynamic_video?: { playInfoList?: DouyinPlayerAudioItem[] } } };
            definition?: { extraList?: DouyinPlayerAudioItem[] };
        };
    };
    const cfg = p.config;
    if (!cfg) return null;

    const playerVid = cfg.vid != null ? String(cfg.vid) : cfg.awemeId != null ? String(cfg.awemeId) : "";
    if (playerVid && playerVid !== expectedAwemeId) {
        return null;
    }

    const candidates: DouyinPlayerAudioItem[] = [];
    const playInfoList = cfg.DASHPlugin?.dashOpts?.dynamic_video?.playInfoList;
    if (Array.isArray(playInfoList)) {
        for (const it of playInfoList) {
            if (isDouyinPlayerAudioItem(it)) candidates.push(it);
        }
    }
    const extraList = cfg.definition?.extraList;
    if (Array.isArray(extraList)) {
        for (const it of extraList) {
            if (isDouyinPlayerAudioItem(it)) candidates.push(it);
        }
    }
    if (candidates.length === 0) return null;

    const best = candidates.reduce((a, b) => {
        const bwA = typeof a.bitrate === "number" && Number.isFinite(a.bitrate) ? a.bitrate : Infinity;
        const bwB = typeof b.bitrate === "number" && Number.isFinite(b.bitrate) ? b.bitrate : Infinity;
        return bwA <= bwB ? a : b;
    });

    const rawUrls: Array<string | null | undefined> = [
        best.fallback_url,
        best.main_url,
        best.backup_url_1,
        ...(Array.isArray(best.backup_url) ? best.backup_url : [best.backup_url]),
    ];
    if (Array.isArray(best.url)) {
        for (const entry of best.url) {
            if (typeof entry === "string") rawUrls.push(entry);
            else if (entry && typeof entry.src === "string") rawUrls.push(entry.src);
        }
    }
    const urls = dedupeValidUrls(rawUrls, origin);
    if (urls.length === 0) return null;

    const durationSec =
        typeof p.duration === "number" && Number.isFinite(p.duration) && p.duration > 0
            ? p.duration
            : undefined;

    return {
        platform: "douyin",
        videoId: expectedAwemeId,
        cid: expectedAwemeId,
        urls,
        durationSec,
        codecs: best.codec_type ?? best.codecType,
        bandwidth: best.bitrate,
        capturedAt: Date.now(),
    };
}

export function isDouyinAwemeEndpoint(rawUrl: string): boolean {
    return (
        rawUrl.includes("/aweme/v1/web/aweme/detail") ||
        rawUrl.includes("/aweme/v2/web/aweme/detail") ||
        rawUrl.includes("/aweme/v1/web/aweme/related") ||
        rawUrl.includes("/aweme/v1/web/tab/feed") ||
        rawUrl.includes("/aweme/v1/web/aweme/post") ||
        rawUrl.includes("/aweme/v1/web/general/search") ||
        rawUrl.includes("/aweme/v1/web/module/feed") ||
        rawUrl.includes("/aweme/v2/web/module/feed")
    );
}

export function recordDouyinPayload(payload: unknown, origin?: string): number {
    const snaps = extractDouyinAudiosFromPayload(payload, origin);
    for (const snap of snaps) {
        setBounded(douyinAudioById, snap.videoId, snap);
    }
    return snaps.length;
}

export function getCapturedDouyinAudio(awemeId: string): CapturedAudioSnapshot | null {
    if (!awemeId) return null;
    const fromHook = douyinAudioById.get(awemeId);
    if (fromHook) return fromHook;

    if (typeof window !== "undefined") {
        const win = window as unknown as { player?: unknown };
        const origin = window.location.origin || "https://www.douyin.com";
        const fromPlayer = extractDouyinAudioFromPlayer(win.player, awemeId, origin);
        if (fromPlayer) {
            return fromPlayer;
        }
    }
    return null;
}

/**
 * Install passive fetch/XHR hooks on Douyin MAIN world to record `bit_rate_audio` URLs
 * and expose them to the isolated content script via the standard `window.postMessage` bridge.
 */
export function installDouyinAudioCapture(): void {
    if (douyinHookInstalled || typeof window === "undefined") return;
    douyinHookInstalled = true;

    const origin = window.location.origin || "https://www.douyin.com";

    try {
        if (typeof window.fetch === "function") {
            const origFetch = window.fetch.bind(window);
            window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
                const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
                const promise = origFetch(input, init);
                if (url && isDouyinAwemeEndpoint(url)) {
                    promise
                        .then((resp) => {
                            if (resp && resp.ok) {
                                return resp.clone().json().then((json) => recordDouyinPayload(json, origin));
                            }
                            return undefined;
                        })
                        .catch(() => undefined);
                }
                return promise;
            };
        }
    } catch {
        // Ignore if page froze window.fetch.
    }

    try {
        const origOpen = XMLHttpRequest.prototype.open;
        const origSend = XMLHttpRequest.prototype.send;
        const xhrUrls = new WeakMap<XMLHttpRequest, string>();

        XMLHttpRequest.prototype.open = function (
            this: XMLHttpRequest,
            method: string,
            url: string | URL,
            async?: boolean,
            username?: string | null,
            password?: string | null
        ): void {
            const urlStr = typeof url === "string" ? url : String(url);
            if (isDouyinAwemeEndpoint(urlStr)) {
                xhrUrls.set(this, urlStr);
            }
            origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
        };

        XMLHttpRequest.prototype.send = function (
            this: XMLHttpRequest,
            body?: Document | XMLHttpRequestBodyInit | null
        ): void {
            const watchedUrl = xhrUrls.get(this);
            if (watchedUrl) {
                this.addEventListener(
                    "load",
                    () => {
                        try {
                            if (this.status >= 200 && this.status < 300) {
                                let json: unknown = null;
                                if (this.responseType === "json") {
                                    json = this.response;
                                } else if (this.responseType === "arraybuffer" && this.response instanceof ArrayBuffer) {
                                    json = JSON.parse(new TextDecoder().decode(this.response));
                                } else if (typeof this.responseText === "string" && this.responseText) {
                                    json = JSON.parse(this.responseText);
                                }
                                if (json) {
                                    recordDouyinPayload(json, origin);
                                }
                            }
                        } catch {
                            // Ignore malformed or non-JSON responses.
                        }
                    },
                    { once: true }
                );
            }
            origSend.call(this, body ?? null);
        };
    } catch {
        // Ignore if XHR prototype is non-configurable.
    }

    window.addEventListener("message", (event: MessageEvent) => {
        if (event.source !== window) return;
        const data = event.data as {
            source?: string;
            type?: string;
            responseType?: string;
            id?: string;
            payload?: { awemeId?: string };
        };
        if (!data || data.source !== sourceId || !data.responseType) return;
        if (data.type === "getCapturedDouyinAudio") {
            const awemeId = String(data.payload?.awemeId || "");
            window.postMessage(
                {
                    source: sourceId,
                    type: data.responseType,
                    id: data.id,
                    data: getCapturedDouyinAudio(awemeId),
                },
                "/"
            );
        } else if (data.type === "fetchDouyinAudio") {
            const awemeId = String(data.payload?.awemeId || "");
            void (async () => {
                let snap: CapturedAudioSnapshot | null = getCapturedDouyinAudio(awemeId);
                if (!snap && awemeId) {
                    try {
                        const resp = await window.fetch(buildDouyinDetailUrl(awemeId, origin), {
                            credentials: "include",
                        });
                        if (resp.ok) {
                            const json = (await resp.json()) as { aweme_detail?: unknown };
                            recordDouyinPayload(json, origin);
                            snap =
                                getCapturedDouyinAudio(awemeId) ??
                                selectDouyinAudioFromAweme(json?.aweme_detail, origin);
                        }
                    } catch {
                        // Fall through with null so isolated world can handle error reporting.
                    }
                }
                window.postMessage(
                    {
                        source: sourceId,
                        type: data.responseType,
                        id: data.id,
                        data: snap,
                    },
                    "/"
                );
            })();
        }
    });
}
