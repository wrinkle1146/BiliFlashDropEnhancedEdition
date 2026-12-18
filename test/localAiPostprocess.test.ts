import {
    aggregateCueProbs,
    buildSlidingWindows,
    computeIntervalIoU,
    decodeFloat16,
    filterNonOverlappingAiSpans,
    logitsToSponsorProbs,
    mergeAndFilterCues,
    normalizeWindowOverlap,
    sanitizeCueText,
    sensitivityToThreshold,
    stitchBidirectionalTokenProbs,
    tokenizeCuesWithSpans,
} from "../src/ai/postprocess";
import { DEFAULT_POSTPROCESS_CONFIG } from "../src/ai/types";

describe("localAi postprocess", () => {
    test("decodeFloat16 handles positive, negative, zero, subnormal, infinity, and NaN", () => {
        expect(decodeFloat16(0x0000)).toBe(0);
        expect(decodeFloat16(0x3c00)).toBeCloseTo(1.0, 6);
        expect(decodeFloat16(0xbc00)).toBeCloseTo(-1.0, 6);
        expect(decodeFloat16(0x4000)).toBeCloseTo(2.0, 6);
        expect(decodeFloat16(0xc200)).toBeCloseTo(-3.0, 6);
        expect(decodeFloat16(0x0001)).toBeCloseTo(Math.pow(2, -24), 12);
        expect(decodeFloat16(0x8001)).toBeCloseTo(-Math.pow(2, -24), 12);
        expect(decodeFloat16(0x7c00)).toBe(Infinity);
        expect(decodeFloat16(0xfc00)).toBe(-Infinity);
        expect(Number.isNaN(decodeFloat16(0x7e00))).toBe(true);
    });

    test("logitsToSponsorProbs matches numerically stable 2-class softmax for fp32 and fp16", () => {
        // [0, 0] -> 0.5, [-2, 2] -> sigmoid(4) ~= 0.98201379, [3, -1] -> sigmoid(-4) ~= 0.01798621
        const fp32 = new Float32Array([0, 0, -2, 2, 3, -1]);
        const probs32 = logitsToSponsorProbs(fp32, 3, false);
        expect(probs32[0]).toBeCloseTo(0.5, 5);
        expect(probs32[1]).toBeCloseTo(1 / (1 + Math.exp(-4)), 5);
        expect(probs32[2]).toBeCloseTo(1 / (1 + Math.exp(4)), 5);

        // fp16: 0=0x0000, -2=0xc000, 2=0x4000, NaN=0x7e00
        const fp16 = new Uint16Array([0x0000, 0x0000, 0xc000, 0x4000, 0x7e00, 0x3c00]);
        const probs16 = logitsToSponsorProbs(fp16, 3, true);
        expect(probs16[0]).toBeCloseTo(0.5, 5);
        expect(probs16[1]).toBeCloseTo(1 / (1 + Math.exp(-4)), 5);
        expect(probs16[2]).toBe(0);
    });

    test("tokenizeCuesWithSpans joins with separator and sanitizes embedded newlines", () => {
        const cues = [
            { from: 0, to: 2, text: "第一句\n换行" },
            { from: 2, to: 4, text: "   " },
            { from: 4, to: 6, text: "第二句" },
        ];
        const fakeEncode = (t: string) => Array.from(t).map((ch) => ch.charCodeAt(0));
        const res = tokenizeCuesWithSpans(cues, fakeEncode, [108]);
        expect(sanitizeCueText("a\r\nb\nc")).toBe("a b c");
        // cue0: "第一句 换行" (6 tokens) -> [0, 6), sep 108 at 6, cue1 empty -> [0, 0), sep 108 at 7, cue2 "第二句" -> [8, 11)
        expect(res.cueSpans).toEqual([[0, 6], [0, 0], [8, 11]]);
        expect(res.tokenIds[6]).toBe(108);
        expect(res.tokenIds[7]).toBe(108);
        expect(res.tokenIds.length).toBe(11);
    });

    test("buildSlidingWindows matches prepare_windows.py start indices and dynamic tail length", () => {
        // Short sequence (<= 1024): single dynamic window
        const shortIds = Array.from({ length: 300 }, (_, i) => i + 1);
        const shortWins = buildSlidingWindows(shortIds);
        expect(shortWins).toHaveLength(1);
        expect(shortWins[0].start).toBe(0);
        expect(shortWins[0].validLen).toBe(300);
        expect(shortWins[0].seqLen).toBe(300);

        // Fixed padding mode pads tail to windowSize
        const paddedWins = buildSlidingWindows(shortIds, { padToWindowSize: true, padTokenId: 0 });
        expect(paddedWins[0].seqLen).toBe(1024);
        expect(paddedWins[0].attentionMask[299]).toBe(1);
        expect(paddedWins[0].attentionMask[300]).toBe(0);
        expect(paddedWins[0].inputIds[300]).toBe(0);

        // Exact boundary where penultimate window already reaches T (e.g. T=1024 -> 1 window; T=1920 -> 2 windows)
        const exact2 = buildSlidingWindows(Array.from({ length: 1920 }, (_, i) => i + 1));
        expect(exact2.map((w) => [w.start, w.validLen])).toEqual([
            [0, 1024],
            [896, 1024],
        ]);

        // T=1921 needs 3 windows: [0, 1024], [896, 1024], [1792, 129]
        const three = buildSlidingWindows(Array.from({ length: 1921 }, (_, i) => i + 1));
        expect(three.map((w) => [w.start, w.validLen, w.seqLen])).toEqual([
            [0, 1024, 1024],
            [896, 1024, 1024],
            [1792, 129, 129],
        ]);
    });

    test("stitchBidirectionalTokenProbs prefers interior tokens farthest from window edges", () => {
        // Window 0: [0..6) len=6, margins = [0, 1, 2, 2, 1, 0]
        // Window 1: [4..10) len=6, margins at pos 4..9 = [0, 1, 2, 2, 1, 0]
        // At pos=4: win0 has margin 1 > win1 margin 0 -> picks win0 (0.1)
        // At pos=5: win0 has margin 0 < win1 margin 1 -> picks win1 (0.9)
        const w0 = [0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
        const w1 = [0.9, 0.9, 0.9, 0.9, 0.9, 0.9];
        const stitched = stitchBidirectionalTokenProbs([w0, w1], [0, 4], [6, 6], 10);
        expect(Array.from(stitched).map((v) => +v.toFixed(2))).toEqual([
            0.1, 0.1, 0.1, 0.1, 0.1, 0.9, 0.9, 0.9, 0.9, 0.9,
        ]);
    });

    test("aggregateCueProbs + mergeAndFilterCues obey gap merge and minDuration contract", () => {
        const tokenProbs = new Float32Array([0.1, 0.2, 0.95, 0.93, 0.91, 0.97, 0.92, 0.96, 0.95, 0.95, 0.1]);
        const cueSpans: Array<[number, number]> = [
            [0, 2], // 0.15
            [2, 4], // 0.94
            [4, 6], // 0.94
            [6, 8], // 0.94
            [8, 10], // 0.95
            [10, 11], // 0.10
        ];
        const cueProbs = aggregateCueProbs(tokenProbs, cueSpans);
        expect(cueProbs[0]).toBeCloseTo(0.15, 5);
        expect(cueProbs[1]).toBeCloseTo(0.94, 5);

        const cues = [
            { from: 0, to: 5, text: "intro" },
            { from: 10, to: 13, text: "ad1" },
            { from: 17.5, to: 21, text: "ad2" }, // gap 4.5s <= 6.0s -> merges with ad1 (10..21 = 11s >= 5s)
            { from: 28, to: 34, text: "ad3" }, // gap 7.0s > 6.0s -> stays separate (28..34 = 6s >= 5s)
            { from: 50, to: 53, text: "short_fp" }, // duration 3s < 5s -> dropped
            { from: 60, to: 65, text: "outro" },
        ];
        const spans = mergeAndFilterCues(cues, cueProbs, {
            threshold: sensitivityToThreshold("balanced", DEFAULT_POSTPROCESS_CONFIG),
        });
        expect(spans).toEqual([
            {
                start: 10,
                end: 21,
                confidence: 0.94,
                cueCount: 2,
            },
            {
                start: 28,
                end: 34,
                confidence: 0.94,
                cueCount: 1,
            },
        ]);
    });

    test("filterNonOverlappingAiSpans suppresses spans already covered by server segments", () => {
        const aiSpans = [
            { start: 100, end: 130, confidence: 0.96, cueCount: 10 },
            { start: 200, end: 240, confidence: 0.94, cueCount: 12 },
        ];
        const serverRanges: Array<[number, number]> = [[98, 128]];
        expect(computeIntervalIoU([100, 130], [98, 128])).toBeGreaterThan(0.8);
        const kept = filterNonOverlappingAiSpans(aiSpans, serverRanges, 0.5);
        expect(kept).toHaveLength(1);
        expect(kept[0].start).toBe(200);
    });

    test("normalizeWindowOverlap accepts allowed presets and falls back safely", () => {
        expect(normalizeWindowOverlap(128)).toBe(128);
        expect(normalizeWindowOverlap("384")).toBe(384);
        expect(normalizeWindowOverlap(512)).toBe(512);
        expect(normalizeWindowOverlap(200)).toBe(128);
        expect(normalizeWindowOverlap(undefined, 384)).toBe(384);
    });
});
