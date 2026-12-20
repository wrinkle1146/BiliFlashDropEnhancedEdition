import { sourceId } from "../utils/injectedScriptMessageUtils";
import {
    getCapturedBilibiliAudio,
    isBilibiliPlayurlEndpoint,
    recordBilibiliPlayurlPayload,
} from "./audioCapture";

export interface CapturedBiliSubtitleTrack {
    lan?: string;
    lan_doc?: string;
    type?: number;
    subtitle_url?: string;
}

export interface CapturedSubtitleSnapshot {
    bvid: string;
    cid: string;
    subtitles: CapturedBiliSubtitleTrack[];
    isLogin: boolean | null;
    capturedAt: number;
}

const MAX_CACHE_ENTRIES = 24;
const capturedByKey = new Map<string, CapturedSubtitleSnapshot>();
const capturedByCid = new Map<string, CapturedSubtitleSnapshot>();
let installed = false;

function isPlayerV2Url(rawUrl: string): boolean {
    return rawUrl.includes("/x/player/wbi/v2") || rawUrl.includes("/x/player/v2");
}

function parseBvidAndCidFromUrl(rawUrl: string): { bvid: string; cid: string } {
    try {
        const resolved = new URL(rawUrl, window.location.href);
        return {
            bvid: resolved.searchParams.get("bvid") || "",
            cid: resolved.searchParams.get("cid") || "",
        };
    } catch {
        return { bvid: "", cid: "" };
    }
}

function recordPlayerV2Payload(rawUrl: string, payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const obj = payload as {
        code?: number;
        data?: {
            bvid?: string;
            cid?: number | string;
            login_mid?: number | string;
            subtitle?: { subtitles?: CapturedBiliSubtitleTrack[] };
        };
    };
    if (obj.code !== 0 || !obj.data) return;

    const fromUrl = parseBvidAndCidFromUrl(rawUrl);
    const bvid = String(obj.data.bvid || fromUrl.bvid || "");
    const cid = String(obj.data.cid || fromUrl.cid || "");
    if (!cid) return;

    const rawTracks = Array.isArray(obj.data.subtitle?.subtitles) ? obj.data.subtitle!.subtitles! : [];
    const subtitles: CapturedBiliSubtitleTrack[] = rawTracks.map((t) => ({
        lan: typeof t.lan === "string" ? t.lan : undefined,
        lan_doc: typeof t.lan_doc === "string" ? t.lan_doc : undefined,
        type: typeof t.type === "number" ? t.type : undefined,
        subtitle_url: typeof t.subtitle_url === "string" ? t.subtitle_url : undefined,
    }));

    const loginMid = Number(obj.data.login_mid);
    const isLogin = Number.isFinite(loginMid) ? loginMid > 0 : null;
    const snapshot: CapturedSubtitleSnapshot = {
        bvid,
        cid,
        subtitles,
        isLogin,
        capturedAt: Date.now(),
    };

    if (capturedByKey.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = capturedByKey.keys().next().value;
        if (oldestKey) capturedByKey.delete(oldestKey);
    }
    if (capturedByCid.size >= MAX_CACHE_ENTRIES) {
        const oldestCid = capturedByCid.keys().next().value;
        if (oldestCid) capturedByCid.delete(oldestCid);
    }

    if (bvid) {
        capturedByKey.set(`${bvid}:${cid}`, snapshot);
    }
    capturedByCid.set(cid, snapshot);
}

/**
 * Passively observe Bilibili's own `/x/player/wbi/v2` calls in MAIN world
 * so subtitle track URLs are captured with zero extra API traffic.
 */
export function installSubtitleCapture(): void {
    if (installed) return;
    installed = true;

    try {
        if (typeof window.fetch === "function") {
            const origFetch = window.fetch.bind(window);
            window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
                const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
                const promise = origFetch(input, init);
                if (url && isPlayerV2Url(url)) {
                    promise
                        .then((resp) => {
                            if (resp && resp.ok) {
                                return resp.clone().json().then((json) => recordPlayerV2Payload(url, json));
                            }
                            return undefined;
                        })
                        .catch(() => undefined);
                } else if (url && isBilibiliPlayurlEndpoint(url)) {
                    promise
                        .then((resp) => {
                            if (resp && resp.ok) {
                                return resp.clone().json().then((json) => recordBilibiliPlayurlPayload(url, json));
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
            if (isPlayerV2Url(urlStr) || isBilibiliPlayurlEndpoint(urlStr)) {
                xhrUrls.set(this, urlStr);
            }
            origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
        };

        XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
            const watchedUrl = xhrUrls.get(this);
            if (watchedUrl) {
                this.addEventListener(
                    "load",
                    () => {
                        try {
                            if (this.status >= 200 && this.status < 300) {
                                const json =
                                    this.responseType === "json"
                                        ? this.response
                                        : JSON.parse(this.responseText);
                                if (isPlayerV2Url(watchedUrl)) {
                                    recordPlayerV2Payload(watchedUrl, json);
                                } else {
                                    recordBilibiliPlayurlPayload(watchedUrl, json);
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

    // Serve captured Bilibili audio URLs over the existing postMessage bridge without modifying document.ts.
    window.addEventListener("message", (event: MessageEvent) => {
        if (event.source !== window) return;
        const data = event.data as {
            source?: string;
            type?: string;
            responseType?: string;
            id?: string;
            payload?: { bvid?: string; cid?: string };
        };
        if (!data || data.source !== sourceId || !data.responseType) return;
        if (data.type === "getCapturedBilibiliAudio") {
            window.postMessage(
                {
                    source: sourceId,
                    type: data.responseType,
                    id: data.id,
                    data: getCapturedBilibiliAudio(data.payload?.bvid, data.payload?.cid),
                },
                "/"
            );
        }
    });
}

export function getCapturedSubtitles(bvid?: string, cid?: string): CapturedSubtitleSnapshot | null {
    if (bvid && cid) {
        const exact = capturedByKey.get(`${bvid}:${cid}`);
        if (exact) return exact;
    }
    if (cid) {
        const byCid = capturedByCid.get(cid);
        if (byCid) return byCid;
    }
    return null;
}

export function readLocalWbiImgUrls(): string | null {
    try {
        return window.localStorage?.getItem("wbi_img_urls") ?? null;
    } catch {
        return null;
    }
}
