import {
    DEFAULT_WHISPER_MODEL_ID,
    estimateWhisperTranscribeSec,
    getWhisperDtypeForDevice,
    getWhisperOnnxFilesForDevice,
    normalizeWhisperModelId,
    resolveWhisperExecution,
    WHISPER_MODEL_ORDER,
    WHISPER_MODELS,
} from "../src/ai/whisper/models";
import { normalizeWhisperChunks } from "../src/ai/whisper/normalize";

describe("Whisper model registry & execution resolution", () => {
    test("all registered models have complete metadata and valid file paths", () => {
        expect(WHISPER_MODEL_ORDER).toHaveLength(4);
        for (const id of WHISPER_MODEL_ORDER) {
            const spec = WHISPER_MODELS[id];
            expect(spec).toBeDefined();
            expect(spec.id).toBe(id);
            expect(spec.webgpuBytes).toBeGreaterThan(0);
            expect(spec.sharedFiles.length).toBeGreaterThanOrEqual(spec.requiredSharedFiles.length);
            expect(getWhisperOnnxFilesForDevice(id, "webgpu")).toEqual([
                spec.encoderFp16File,
                spec.decoderQ4File,
            ]);
            if (spec.supportedDevices.includes("wasm")) {
                expect(spec.wasmBytes).toBeGreaterThan(0);
                expect(getWhisperOnnxFilesForDevice(id, "wasm")).toEqual([
                    spec.encoderQ8File,
                    spec.decoderQ8File,
                ]);
            } else {
                expect(spec.wasmBytes).toBe(0);
                expect(getWhisperOnnxFilesForDevice(id, "wasm")).toBeNull();
            }
        }
    });

    test("normalizeWhisperModelId falls back to whisper-base for unknown values", () => {
        expect(normalizeWhisperModelId("onnx-community/whisper-small")).toBe("onnx-community/whisper-small");
        expect(normalizeWhisperModelId("unknown/model")).toBe(DEFAULT_WHISPER_MODEL_ID);
        expect(normalizeWhisperModelId(undefined)).toBe(DEFAULT_WHISPER_MODEL_ID);
    });

    test("resolveWhisperExecution downgrades large-v3-turbo to small/wasm when WebGPU is unavailable", () => {
        const res = resolveWhisperExecution({
            modelId: "onnx-community/whisper-large-v3-turbo",
            devicePreference: "auto",
            caps: { webgpu: false },
            wasmAllowed: true,
        });
        expect(res).toEqual({
            modelId: "onnx-community/whisper-small",
            device: "wasm",
            downgradedFrom: "onnx-community/whisper-large-v3-turbo",
        });

        const webgpuRes = resolveWhisperExecution({
            modelId: "onnx-community/whisper-large-v3-turbo",
            devicePreference: "auto",
            caps: { webgpu: true },
            wasmAllowed: true,
        });
        expect(webgpuRes).toEqual({
            modelId: "onnx-community/whisper-large-v3-turbo",
            device: "webgpu",
        });
    });

    test("resolveWhisperExecution respects installedDevices in auto mode", () => {
        const res = resolveWhisperExecution({
            modelId: "onnx-community/whisper-base",
            devicePreference: "auto",
            caps: { webgpu: true },
            wasmAllowed: true,
            installedDevices: ["wasm"],
        });
        expect(res).toEqual({
            modelId: "onnx-community/whisper-base",
            device: "wasm",
        });
    });

    test("getWhisperDtypeForDevice and estimateWhisperTranscribeSec return expected values", () => {
        expect(getWhisperDtypeForDevice("webgpu")).toEqual({
            encoder_model: "fp16",
            decoder_model_merged: "q4",
        });
        expect(getWhisperDtypeForDevice("wasm")).toEqual({
            encoder_model: "q8",
            decoder_model_merged: "q8",
        });
        expect(estimateWhisperTranscribeSec(600, "onnx-community/whisper-base", "wasm")).toBeGreaterThan(30);
        expect(estimateWhisperTranscribeSec(0, "onnx-community/whisper-base", "webgpu")).toBe(0);
    });
});

describe("normalizeWhisperChunks", () => {
    test("keeps normal short cues intact and trims whitespace", () => {
        const cues = normalizeWhisperChunks(
            [
                { timestamp: [0, 3.5], text: "  大家好  " },
                { timestamp: [3.5, 7.2], text: "欢迎回到本期视频" },
                { timestamp: [7.2, 8.0], text: "   " },
            ],
            10
        );
        expect(cues).toEqual([
            { from: 0, to: 3.5, text: "大家好" },
            { from: 3.5, to: 7.2, text: "欢迎回到本期视频" },
        ]);
    });

    test("splits >10s punctuated chunk proportionally by sentence length", () => {
        const cues = normalizeWhisperChunks(
            [{ timestamp: [10, 30], text: "第一句话测试长度。第二句话测试长度更长一点！" }],
            40
        );
        expect(cues).toHaveLength(2);
        expect(cues[0].from).toBe(10);
        expect(cues[1].to).toBe(30);
        expect(cues[0].to).toBeCloseTo(cues[1].from, 3);
        expect(cues[0].text).toBe("第一句话测试长度。");
        expect(cues[1].text).toBe("第二句话测试长度更长一点！");
    });

    test("splits >10s unpunctuated chunk into <= ~8s segments", () => {
        const text = "这是一段没有任何标点符号的超长连续语音识别输出内容用于验证自动按长度均分逻辑";
        const cues = normalizeWhisperChunks([{ timestamp: [0, 24], text }], 30);
        expect(cues.length).toBeGreaterThanOrEqual(3);
        expect(cues[0].from).toBe(0);
        expect(cues[cues.length - 1].to).toBe(24);
        expect(cues.map((c) => c.text).join("")).toBe(text);
    });

    test("handles missing end timestamp and clamps overly wide short-text spans", () => {
        const cues = normalizeWhisperChunks(
            [
                { timestamp: [0, 20], text: "感谢赞助商" },
                { timestamp: [20, null], text: "结尾" },
            ],
            25
        );
        expect(cues[0]).toEqual({ from: 16, to: 20, text: "感谢赞助商" });
        expect(cues[1]).toEqual({ from: 20, to: 25, text: "结尾" });
    });
});
