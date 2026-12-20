import {
    buildDouyinDetailUrl,
    extractBilibiliAudioFromPlayinfo,
    extractDouyinAudioFromPlayer,
    extractDouyinAudiosFromPayload,
    isDouyinAwemeEndpoint,
    selectBilibiliDashAudio,
    selectDouyinAudioFromAweme,
} from "../src/document/audioCapture";

describe("Bilibili & Douyin audio URL extraction", () => {
    test("selectBilibiliDashAudio prefers AAC-LC (mp4a.40.2) lowest bandwidth", () => {
        const selected = selectBilibiliDashAudio([
            {
                id: 30216,
                codecs: "mp4a.40.5",
                bandwidth: 43_962,
                baseUrl: "https://cdn.bili/he-aac.m4s",
            },
            {
                id: 30280,
                codecs: "mp4a.40.2",
                bandwidth: 203_786,
                baseUrl: "https://cdn.bili/aac-high.m4s",
            },
            {
                id: 30232,
                codecs: "mp4a.40.2",
                bandwidth: 102_931,
                baseUrl: "https://cdn.bili/aac-mid.m4s",
                backupUrl: ["https://backup.bili/aac-mid.m4s", "https://cdn.bili/aac-mid.m4s"],
            },
        ]);

        expect(selected).not.toBeNull();
        expect(selected!.codecs).toBe("mp4a.40.2");
        expect(selected!.bandwidth).toBe(102_931);
        expect(selected!.urls).toEqual([
            "https://cdn.bili/aac-mid.m4s",
            "https://backup.bili/aac-mid.m4s",
        ]);
    });

    test("selectBilibiliDashAudio falls back to lowest bandwidth when no AAC-LC exists", () => {
        const selected = selectBilibiliDashAudio([
            { id: 30250, codecs: "ec-3", bandwidth: 300_000, baseUrl: "https://cdn.bili/dolby.m4s" },
            { id: 30216, codecs: "mp4a.40.5", bandwidth: 44_000, baseUrl: "https://cdn.bili/he.m4s" },
        ]);
        expect(selected?.urls).toEqual(["https://cdn.bili/he.m4s"]);
    });

    test("extractBilibiliAudioFromPlayinfo reads duration and dash audio", () => {
        const snap = extractBilibiliAudioFromPlayinfo(
            {
                data: {
                    timelength: 89048,
                    dash: {
                        duration: 89,
                        audio: [
                            {
                                codecs: "mp4a.40.2",
                                bandwidth: 100_000,
                                baseUrl: "https://cdn.bili/audio.m4s",
                            },
                        ],
                    },
                },
            },
            { bvid: "BV1q3keBwESG", cid: "1001" }
        );
        expect(snap).not.toBeNull();
        expect(snap!.platform).toBe("bilibili");
        expect(snap!.videoId).toBe("BV1q3keBwESG");
        expect(snap!.cid).toBe("1001");
        expect(snap!.durationSec).toBe(89);
        expect(snap!.urls).toEqual(["https://cdn.bili/audio.m4s"]);
    });

    test("selectDouyinAudioFromAweme prioritizes fallback_url and resolves relative path", () => {
        const snap = selectDouyinAudioFromAweme(
            {
                aweme_id: "7719803219974638867",
                video: {
                    duration: 175253,
                    bit_rate_audio: [
                        {
                            audio_meta: {
                                bitrate: 45600,
                                codec_type: "aac",
                                url_list: {
                                    main_url: "https://v26.douyinvod.com/main.m4a",
                                    backup_url: "https://v3.douyinvod.com/backup.m4a",
                                    fallback_url: "/aweme/v1/play/?video_id=abc123",
                                },
                            },
                        },
                    ],
                },
            },
            "https://www.douyin.com"
        );

        expect(snap).not.toBeNull();
        expect(snap!.platform).toBe("douyin");
        expect(snap!.videoId).toBe("7719803219974638867");
        expect(snap!.durationSec).toBeCloseTo(175.253, 3);
        expect(snap!.urls).toEqual([
            "https://www.douyin.com/aweme/v1/play/?video_id=abc123",
            "https://v26.douyinvod.com/main.m4a",
            "https://v3.douyinvod.com/backup.m4a",
        ]);
    });

    test("extractDouyinAudiosFromPayload handles aweme_detail and aweme_list", () => {
        const snaps = extractDouyinAudiosFromPayload({
            aweme_list: [
                {
                    aweme_id: "111",
                    video: {
                        duration: 30000,
                        bit_rate_audio: [
                            { audio_meta: { bitrate: 50000, url_list: { fallback_url: "https://www.douyin.com/a1" } } },
                        ],
                    },
                },
                {
                    aweme_id: "222",
                    video: { duration: 10000 }, // no bit_rate_audio
                },
            ],
        });
        expect(snaps).toHaveLength(1);
        expect(snaps[0].videoId).toBe("111");
    });

    test("buildDouyinDetailUrl includes required webapp params and backup_url supports arrays", () => {
        const url = buildDouyinDetailUrl("7719803219974638867");
        const parsed = new URL(url);
        expect(parsed.pathname).toBe("/aweme/v1/web/aweme/detail/");
        expect(parsed.searchParams.get("aweme_id")).toBe("7719803219974638867");
        expect(parsed.searchParams.get("device_platform")).toBe("webapp");
        expect(parsed.searchParams.get("aid")).toBe("6383");

        const snap = selectDouyinAudioFromAweme({
            aweme_id: "7719803219974638867",
            video: {
                duration: 175253,
                bit_rate_audio: [
                    {
                        audio_meta: {
                            bitrate: 45600,
                            url_list: {
                                fallback_url: "/aweme/v1/play/?video_id=abc",
                                main_url: "https://v26.douyinvod.com/main.m4a",
                                backup_url: ["https://v3.douyinvod.com/b1.m4a", "https://v9.douyinvod.com/b2.m4a"],
                            },
                        },
                    },
                ],
            },
        });
        expect(snap?.urls).toEqual([
            "https://www.douyin.com/aweme/v1/play/?video_id=abc",
            "https://v26.douyinvod.com/main.m4a",
            "https://v3.douyinvod.com/b1.m4a",
            "https://v9.douyinvod.com/b2.m4a",
        ]);
    });

    test("extractDouyinAudioFromPlayer extracts pure audio only and guards vid mismatch", () => {
        const player = {
            duration: 175.2,
            config: {
                vid: "7719803219974638867",
                DASHPlugin: {
                    dashOpts: {
                        dynamic_video: {
                            playInfoList: [
                                {
                                    bitrate: 920423,
                                    main_url: "https://v11.douyinvod.com/media-video-avc1/",
                                },
                                {
                                    bitrate: 45862,
                                    audioQuality: "normal",
                                    codec_type: "aac",
                                    fallback_url: "https://www.douyin.com/aweme/v1/play/?aid=6383&file_id=audio1",
                                    main_url: "https://v11.douyinvod.com/media-audio-und-mp4a/",
                                    backup_url_1: "https://v26.douyinvod.com/media-audio-und-mp4a/",
                                },
                            ],
                        },
                    },
                },
            },
        };

        const matched = extractDouyinAudioFromPlayer(player, "7719803219974638867");
        expect(matched).not.toBeNull();
        expect(matched!.urls).toEqual([
            "https://www.douyin.com/aweme/v1/play/?aid=6383&file_id=audio1",
            "https://v11.douyinvod.com/media-audio-und-mp4a/",
            "https://v26.douyinvod.com/media-audio-und-mp4a/",
        ]);
        expect(matched!.durationSec).toBe(175.2);
        expect(extractDouyinAudioFromPlayer(player, "999999")).toBeNull();

        expect(isDouyinAwemeEndpoint("https://www.douyin.com/aweme/v2/web/module/feed/?module_id=300310")).toBe(true);
        expect(isDouyinAwemeEndpoint("https://www.douyin.com/aweme/v1/web/aweme/related/?aweme_id=1")).toBe(true);
    });
});
