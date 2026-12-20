import {
    DouyinTriggerPolicy,
    evaluateBilibiliWhisperTrigger,
} from "../src/ai/whisper/triggerPolicy";

describe("DouyinTriggerPolicy", () => {
    test("skips videos shorter than minVideoDurationSec", () => {
        let now = 1000;
        const triggered: string[] = [];
        const policy = new DouyinTriggerPolicy(
            "7719803219974638867",
            { triggerDelaySec: 8, minVideoDurationSec: 20, minPlayRatioPct: 10 },
            { onTrigger: (id) => triggered.push(id) },
            () => now
        );

        expect(policy.onTimeUpdate(15)).toBe("skipped-too-short");
        now += 1000;
        expect(policy.onTimeUpdate(15)).toBe("skipped-too-short");
        expect(triggered).toEqual([]);
    });

    test("triggers only once both triggerDelaySec and minPlayRatioPct are satisfied", () => {
        let now = 10_000;
        const triggered: string[] = [];
        // 120s video with minPlayRatioPct=10% requires 12s played (> 8s triggerDelaySec)
        const policy = new DouyinTriggerPolicy(
            "vid-120",
            { triggerDelaySec: 8, minVideoDurationSec: 20, minPlayRatioPct: 10 },
            { onTrigger: (id) => triggered.push(id) },
            () => now
        );

        // Initial tick sets lastTickAt
        expect(policy.onTimeUpdate(120)).toBe("waiting");
        for (let i = 1; i <= 11; i++) {
            now += 1000;
            expect(policy.onTimeUpdate(120)).toBe("waiting");
        }
        expect(triggered).toEqual([]);

        // 12th second reaches 12s / 120s = 10%
        now += 1000;
        expect(policy.onTimeUpdate(120)).toBe("triggered");
        expect(triggered).toEqual(["vid-120"]);

        // Subsequent ticks do not re-trigger
        now += 1000;
        expect(policy.onTimeUpdate(120)).toBe("already-triggered");
        expect(triggered).toEqual(["vid-120"]);
    });

    test("ignores pauses and seek/background gaps >= 2000ms", () => {
        let now = 0;
        const policy = new DouyinTriggerPolicy(
            "vid-40",
            { triggerDelaySec: 4, minVideoDurationSec: 20, minPlayRatioPct: 10 },
            undefined,
            () => now
        );

        expect(policy.onTimeUpdate(40)).toBe("waiting");
        now += 1000;
        expect(policy.onTimeUpdate(40)).toBe("waiting"); // 1s
        policy.onPause();
        now += 5000; // paused for 5s
        expect(policy.onTimeUpdate(40)).toBe("waiting"); // still 1s (resets lastTickAt)
        now += 3500; // >=2000ms gap (tab switch/seek) ignored
        expect(policy.onTimeUpdate(40)).toBe("waiting"); // still 1s
        expect(policy.getSnapshot().accPlayedSec).toBe(1);

        now += 1500;
        expect(policy.onTimeUpdate(40)).toBe("waiting"); // 2.5s
        now += 1500;
        expect(policy.onTimeUpdate(40)).toBe("triggered"); // 4.0s >= 4s and 10% of 40s
    });

    test("cancel stops future ticks and fires onCancel once", () => {
        let now = 0;
        const cancelled: string[] = [];
        const policy = new DouyinTriggerPolicy(
            "vid-switch",
            { triggerDelaySec: 4, minVideoDurationSec: 20, minPlayRatioPct: 10 },
            { onCancel: (id) => cancelled.push(id) },
            () => now
        );

        policy.onTimeUpdate(30);
        policy.cancel();
        policy.cancel();
        expect(cancelled).toEqual(["vid-switch"]);
        now += 1000;
        expect(policy.onTimeUpdate(30)).toBe("cancelled");
    });

    test("markTriggered suppresses subsequent automatic dwell triggers", () => {
        let now = 0;
        const triggered: string[] = [];
        const policy = new DouyinTriggerPolicy(
            "vid-manual",
            { triggerDelaySec: 4, minVideoDurationSec: 20, minPlayRatioPct: 10 },
            { onTrigger: (id) => triggered.push(id) },
            () => now
        );

        expect(policy.onTimeUpdate(60)).toBe("waiting");
        policy.markTriggered();

        for (let i = 0; i < 10; i++) {
            now += 1000;
            expect(policy.onTimeUpdate(60)).toBe("already-triggered");
        }
        expect(triggered).toEqual([]);
        expect(policy.getSnapshot().triggered).toBe(true);
    });
});

describe("evaluateBilibiliWhisperTrigger", () => {
    test("uses thresholdSec=600 (10 min) default semantics", () => {
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 300, thresholdSec: 600 })
        ).toBe("auto");
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 599, thresholdSec: 600 })
        ).toBe("auto");
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 600, thresholdSec: 600 })
        ).toBe("confirm");
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 2700, thresholdSec: 600 })
        ).toBe("confirm");
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 0, thresholdSec: 600 })
        ).toBe("auto");
    });

    test("supports 0=always auto, -1=always confirm, and session suppression", () => {
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 3600, thresholdSec: 0 })
        ).toBe("auto");
        expect(
            evaluateBilibiliWhisperTrigger({ bvid: "BV1", durationSec: 30, thresholdSec: -1 })
        ).toBe("confirm");
        expect(
            evaluateBilibiliWhisperTrigger({
                bvid: "BV1",
                durationSec: 3600,
                thresholdSec: 600,
                suppressedBvids: new Set(["BV1"]),
            })
        ).toBe("suppressed");
    });
});
