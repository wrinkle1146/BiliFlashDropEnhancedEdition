/** @jest-environment node */

const mockCallAPI = jest.fn();
const mockGetVideoIDHash = jest.fn();
const mockSegmentsCacheGet = jest.fn();
const mockVideoLabelCacheGet = jest.fn();

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        config: {
            categorySelections: [{ name: "sponsor", option: 2 }],
            muteSegments: true,
            fullVideoSegments: true,
        },
    },
}));

jest.mock("../src/requests/background-request-proxy", () => ({
    callAPI: (...args: unknown[]) => mockCallAPI(...args),
}));

jest.mock("../src/utils/hash", () => ({
    getVideoIDHash: (...args: unknown[]) => mockGetVideoIDHash(...args),
}));

jest.mock("../src/requests/background/backgroundCache", () => ({
    segmentsCache: {
        get: (...args: unknown[]) => mockSegmentsCacheGet(...args),
        set: jest.fn(),
        delete: jest.fn(),
    },
    videoLabelCache: {
        get: (...args: unknown[]) => mockVideoLabelCacheGet(...args),
        set: jest.fn(),
    },
}));

import { getSegmentsBackground } from "../src/requests/background/segmentRequest";
import { getVideoLabelBackground } from "../src/requests/background/videoLabelRequest";
import { NewVideoID } from "../src/types";
import { isDouyinVideoId } from "../src/utils/videoIdUtils";

describe("Douyin videos never query SponsorBlock servers", () => {
    beforeEach(() => {
        mockCallAPI.mockReset();
        mockGetVideoIDHash.mockReset();
        mockSegmentsCacheGet.mockReset();
        mockVideoLabelCacheGet.mockReset();
    });

    test("isDouyinVideoId accurately distinguishes Douyin IDs from Bilibili IDs", () => {
        expect(isDouyinVideoId("douyin:7719803219974638867")).toBe(true);
        expect(isDouyinVideoId("BV1q3keBwESG")).toBe(false);
        expect(isDouyinVideoId("BV1q3keBwESG+12345")).toBe(false);
        expect(isDouyinVideoId(null)).toBe(false);
        expect(isDouyinVideoId(undefined)).toBe(false);
    });

    test("getSegmentsBackground short-circuits Douyin video IDs with zero hash/cache/API traffic", async () => {
        const res = await getSegmentsBackground("douyin:7719803219974638867" as NewVideoID, true);
        expect(res).toEqual({ segments: null, status: 404 });
        expect(mockGetVideoIDHash).not.toHaveBeenCalled();
        expect(mockSegmentsCacheGet).not.toHaveBeenCalled();
        expect(mockCallAPI).not.toHaveBeenCalled();
    });

    test("getVideoLabelBackground short-circuits Douyin video IDs with zero hash/cache/API traffic", async () => {
        const res = await getVideoLabelBackground("douyin:7719803219974638867" as NewVideoID, true);
        expect(res).toBeNull();
        expect(mockGetVideoIDHash).not.toHaveBeenCalled();
        expect(mockVideoLabelCacheGet).not.toHaveBeenCalled();
        expect(mockCallAPI).not.toHaveBeenCalled();
    });
});
