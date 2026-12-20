import { AID, BVID, CID, NewVideoID } from "../types";
import { CalculateAvidToBvid } from "./bvidAvidUtils";

export interface VideoTargetFromUrl {
    bvid: BVID | null;
    page: number;
    hasExplicitPage: boolean;
    routeKey: string | null;
}

export interface VideoInfoQuery {
    expectedBvid?: BVID | null;
    expectedPage?: number;
    hasExplicitPage?: boolean;
    excludeVideoID?: NewVideoID | null;
}

const BVID_REGEX = /^(BV1[a-zA-Z0-9]{9})$/;
const VIDEO_PATH_REGEX = /^\/video\/((BV1[a-zA-Z0-9]{9})|(av\d+)|((ss\d+)|(ep\d+)))\/?/;
const BANGUMI_PATH_REGEX = /^\/bangumi\/play\/((ss\d+)|(ep\d+))\/?/;

export function isDouyinVideoId(videoId: string | null | undefined): boolean {
    return typeof videoId === "string" && videoId.startsWith("douyin:");
}

export function parseBvidAndCidFromVideoId(videoId: NewVideoID): { bvId: BVID; cid: CID | null } {
    if (!videoId) {
        return { bvId: null as unknown as BVID, cid: null };
    }
    const [bvId, cid = null] = videoId.split("+") as [BVID, CID?];
    return { bvId, cid };
}

export function parseVideoTargetFromUrl(
    url: string,
    baseOrigin = "https://www.bilibili.com"
): VideoTargetFromUrl {
    const empty: VideoTargetFromUrl = {
        bvid: null,
        page: 1,
        hasExplicitPage: false,
        routeKey: null,
    };

    if (!url) {
        return empty;
    }

    let urlObject: URL;
    try {
        urlObject = new URL(url.trim(), baseOrigin);
    } catch {
        return empty;
    }

    if (urlObject.hostname !== "www.bilibili.com") {
        return empty;
    }

    const hasExplicitPage = urlObject.searchParams.has("p");
    const rawPage = Number(urlObject.searchParams.get("p") ?? 1);
    const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;

    if (urlObject.pathname.startsWith("/video/")) {
        const match = urlObject.pathname.match(VIDEO_PATH_REGEX);
        if (match?.[2]) {
            const bvid = match[2] as BVID;
            return {
                bvid,
                page,
                hasExplicitPage,
                routeKey: `bvid:${bvid}:p${page}`,
            };
        }
        if (match?.[3]) {
            try {
                const bvid = CalculateAvidToBvid(match[3]);
                if (bvid && BVID_REGEX.test(bvid)) {
                    return {
                        bvid,
                        page,
                        hasExplicitPage,
                        routeKey: `bvid:${bvid}:p${page}`,
                    };
                }
            } catch {
                return empty;
            }
        }
        if (match?.[4]) {
            return {
                bvid: null,
                page,
                hasExplicitPage,
                routeKey: `bangumi:${match[4]}`,
            };
        }
        return empty;
    }

    if (urlObject.pathname.startsWith("/bangumi/")) {
        const match = urlObject.pathname.match(BANGUMI_PATH_REGEX);
        if (match?.[1]) {
            return {
                bvid: null,
                page,
                hasExplicitPage,
                routeKey: `bangumi:${match[1]}`,
            };
        }
        return empty;
    }

    if (urlObject.pathname.startsWith("/list/") || urlObject.pathname.startsWith("/festival/")) {
        const paramBvid = urlObject.searchParams.get("bvid");
        if (paramBvid && BVID_REGEX.test(paramBvid)) {
            const bvid = paramBvid as BVID;
            return {
                bvid,
                page,
                hasExplicitPage,
                routeKey: `bvid:${bvid}:p${page}`,
            };
        }
        if (urlObject.pathname.startsWith("/festival/")) {
            return {
                bvid: null,
                page,
                hasExplicitPage,
                routeKey: `festival:${urlObject.pathname}:${urlObject.searchParams.get("cid") ?? ""}`,
            };
        }
    }

    return empty;
}

export function getVideoRouteKey(url: string, baseOrigin = "https://www.bilibili.com"): string | null {
    return parseVideoTargetFromUrl(url, baseOrigin).routeKey;
}

export function normalizeBvidFromManifest(
    manifest?: { aid?: AID | null; bvid?: BVID | null } | null
): BVID | null {
    if (!manifest) {
        return null;
    }
    if (manifest.bvid && BVID_REGEX.test(manifest.bvid)) {
        return manifest.bvid;
    }
    if (manifest.aid !== null && manifest.aid !== undefined) {
        const aidNum = typeof manifest.aid === "number" ? manifest.aid : Number(String(manifest.aid).replace(/^av/i, ""));
        if (Number.isSafeInteger(aidNum) && aidNum > 0) {
            try {
                return CalculateAvidToBvid(aidNum);
            } catch {
                return null;
            }
        }
    }
    return null;
}

export function matchesVideoInfoQuery(
    candidate: { bvid: BVID | null; cid: CID | string | number | null; p?: number | null } | null,
    query?: VideoInfoQuery
): boolean {
    if (!candidate?.bvid || candidate.cid === null || candidate.cid === undefined || String(candidate.cid) === "") {
        return false;
    }

    const candidateVideoID = `${candidate.bvid}+${candidate.cid}` as NewVideoID;

    if (query?.excludeVideoID && candidateVideoID === query.excludeVideoID) {
        return false;
    }

    if (query?.expectedBvid && candidate.bvid !== query.expectedBvid) {
        return false;
    }

    if (query?.expectedPage !== undefined) {
        const excludedBvid = query.excludeVideoID ? parseBvidAndCidFromVideoId(query.excludeVideoID).bvId : null;
        const switchingSameBvidParts = Boolean(
            query.expectedBvid && excludedBvid && excludedBvid === query.expectedBvid
        );

        if (query.hasExplicitPage || switchingSameBvidParts) {
            const candidatePage = Number(candidate.p) > 0 ? Number(candidate.p) : 1;
            if (candidatePage !== query.expectedPage) {
                return false;
            }
        }
    }

    return true;
}
