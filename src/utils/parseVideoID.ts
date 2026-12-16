import { BVID, NewVideoID } from "../types";
import { BILI_DOMAINS } from "./constants";
import {
    getBvidFromAidFromWindow,
    getCidFromBvidAndPageFromWindow,
    getPropertyFromWindow,
    getVideoInfoFromWindowOnplayerManifest,
} from "./injectedScriptMessageUtils";
import { CalculateAvidToBvid } from "./bvidAvidUtils";
import {
    matchesVideoInfoQuery,
    parseBvidAndCidFromVideoId,
    parseVideoTargetFromUrl,
    VideoInfoQuery,
} from "./videoIdUtils";

export interface VideoIDLookupOptions {
    excludeVideoID?: NewVideoID | null;
}

export async function getBilibiliVideoID(url?: string, options?: VideoIDLookupOptions): Promise<NewVideoID | null> {
    url ||= document?.URL;

    if (
        url.includes("www.bilibili.com/video/") ||
        url.includes("www.bilibili.com/list/") ||
        url.includes("www.bilibili.com/festival/") ||
        url.includes("www.bilibili.com/bangumi/") ||
        //漏网之鱼
        /www\.bilibili\.com.*((BV1[a-zA-Z0-9]{9})|(av\d+)|((ss\d+)|(ep\d+)))/.test(url)
    ) {
        const target = parseVideoTargetFromUrl(url, window?.location?.origin || "https://www.bilibili.com");
        const query: VideoInfoQuery = {
            expectedBvid: target.bvid,
            expectedPage: target.page,
            hasExplicitPage: target.hasExplicitPage,
            excludeVideoID: options?.excludeVideoID ?? null,
        };
        const isValidResult = (id: NewVideoID | null): id is NewVideoID => {
            if (!id) return false;
            const { bvId, cid } = parseBvidAndCidFromVideoId(id);
            return matchesVideoInfoQuery({ bvid: bvId, cid, p: target.page }, query);
        };

        const windowID = await getVideoIDFromWindow(query);
        if (isValidResult(windowID)) {
            return windowID;
        }

        const videoInfoID = await getVideoIDFromPlayerManifest(query);
        if (isValidResult(videoInfoID)) {
            return videoInfoID;
        }

        const urlID = await getVideoIDFromURL(url);
        if (isValidResult(urlID)) {
            return urlID;
        }
    }

    return null;
}

/**
 * communicate with the injected script via messages
 * get video info from `window.__INITIAL_STATE__` object
 */
export function getVideoIDFromWindow(query?: VideoInfoQuery, timeout = 200): Promise<NewVideoID | null> {
    return getPropertyFromWindow<NewVideoID>(
        {
            sendType: "getBvID",
            responseType: "returnBvID",
        },
        query,
        timeout,
    );
}

const BILIBILI_VIDEO_URL_REGEX = /^\/video\/((BV1[a-zA-Z0-9]{9})|(av\d+)|((ss\d+)|(ep\d+)))\/?/;
const BVID_REGEX = /^(BV1[a-zA-Z0-9]{9})$/;

/**
 * Parse without side effects
 */
// TODO get cid from cache
export async function getBvIDFromURL(url: string): Promise<BVID | null> {
    url = url.trim();
    // check if is bvid already
    if (BVID_REGEX.test(url)) {
        return url as BVID;
    }

    //Attempt to parse url
    let urlObject: URL | null = null;
    try {
        urlObject = new URL(url, window.location.origin);
    } catch (e) {
        console.error("[BSB] Unable to parse URL: " + url);
        return null;
    }

    // Check if valid hostname
    if (!BILI_DOMAINS.includes(urlObject.host)) {
        return null;
    }

    // Get ID from url
    // video page
    if (urlObject.host == "www.bilibili.com" && urlObject.pathname.startsWith("/video/")) {
        const idMatch = urlObject.pathname.match(BILIBILI_VIDEO_URL_REGEX);
        if (idMatch && idMatch[2]) {
            // BV id
            return idMatch[2] as BVID;
        } else if (idMatch && idMatch[3]) {
            // av id
            return await getBvidFromAidFromWindow(idMatch[3]);
        }
        return null;
    } else {
        const id = urlObject.searchParams.get("bvid");
        return (id as BVID) ?? null;
    }
}

export async function getVideoIDFromPlayerManifest(query?: VideoInfoQuery): Promise<NewVideoID | null> {
    let bvid: BVID | null = null;
    const videoInfo = await getVideoInfoFromWindowOnplayerManifest(query);
    if (!videoInfo) {
        return null;
    }

    if (!videoInfo.bvid) {
        bvid = videoInfo.aid ? CalculateAvidToBvid(videoInfo.aid) : null;
    } else {
        bvid = videoInfo.bvid;
    }
    if (!bvid || videoInfo.cid == null || String(videoInfo.cid) === "") return null;

    if (query && !matchesVideoInfoQuery({ bvid, cid: videoInfo.cid, p: videoInfo.p }, query)) {
        return null;
    }

    return (bvid + "+" + videoInfo.cid) as NewVideoID;
}

export async function getVideoIDFromURL(url: string): Promise<NewVideoID | null> {
    url = url.trim();

    //Attempt to parse url
    let urlObject: URL | null = null;
    try {
        urlObject = new URL(url, window.location.origin);
    } catch (e) {
        console.error("[BSB] Unable to parse URL: " + url);
        return null;
    }

    // Check if valid hostname
    if (!BILI_DOMAINS.includes(urlObject.host)) {
        return null;
    }

    // Get ID from url
    if (urlObject.host == "www.bilibili.com") {
        // Extract common parameters
        const page = Number(urlObject.searchParams.get("p") ?? 1);
        let bvid: BVID | null = null;

        // Video page
        if (urlObject.pathname.startsWith("/video/")) {
            const idMatch = urlObject.pathname.match(BILIBILI_VIDEO_URL_REGEX);
            if (idMatch && idMatch[2]) {
                // BV id
                bvid = idMatch[2] as BVID;
            } else if (idMatch && idMatch[3]) {
                // av id
                bvid = await getBvidFromAidFromWindow(idMatch[3]);
                if (!bvid) {
                    console.error("[BSB] Unable to convert av id to bv id: " + idMatch[3]);
                    return null;
                }
            }
        } else {
            // List video page
            bvid = urlObject.searchParams.get("bvid") as BVID;
        }

        // Return combined ID if bvid and cid were found
        if (bvid) {
            const cid = await getCidFromBvidAndPageFromWindow(bvid, page);
            if (!cid) {
                return null;
            }
            return (bvid + "+" + cid) as NewVideoID;
        }
    }

    return null;
}

export { validateYoutubeID, parseYoutubeID, parseYouTubeVideoIDFromURL } from "./parseYoutubeID";
