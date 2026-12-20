import type { LocalAiBenchmarkRowResult } from "../benchmark";
import type { WhisperModelId, WhisperTranscribeResult } from "../whisper/types";
import {
    CachedModelStatus,
    DeviceCaps,
    LocalAiDetectFailure,
    LocalAiDetectResult,
    LocalAiDevice,
    LocalAiDevicePreference,
    LocalAiSensitivity,
    ModelVariant,
    PostprocessConfig,
    SubtitleCue,
} from "../types";

export const OFFSCREEN_DOCUMENT_PATH = "offscreen.html";
export const OFFSCREEN_TARGET = "bsb-local-ai-offscreen";
export const LOCAL_AI_PROTOCOL = 2;

export function validateProtocolVersion(protocol: number | undefined): LocalAiDetectFailure | null {
    if (protocol !== undefined && protocol !== LOCAL_AI_PROTOCOL) {
        return { ok: false, code: "invalid-input", message: `Protocol version mismatch: ${protocol}` };
    }
    return null;
}

export interface WindowPartial {
    readonly start: number;
    readonly validLen: number;
    readonly probs: number[];
}

export interface DetectWindowsSuccess {
    readonly ok: true;
    readonly totalWindows: number;
    readonly tokenCount: number;
    readonly cueSpans: Array<[number, number]>;
    readonly postprocessConfig: PostprocessConfig;
    readonly partials: WindowPartial[];
    readonly device: LocalAiDevice;
    readonly actualDevice: LocalAiDevice;
    readonly variant: ModelVariant;
    readonly threads: number;
    readonly loadMs: number;
    readonly inferMs: number;
}

export type DetectWindowsResult = DetectWindowsSuccess | LocalAiDetectFailure;

export interface OffscreenDetectCommand {
    readonly target: typeof OFFSCREEN_TARGET;
    readonly command: "detect";
    readonly protocol?: number;
    readonly requestId: string;
    readonly repo: string;
    readonly cues: SubtitleCue[];
    readonly sensitivity: LocalAiSensitivity;
    readonly windowOverlap?: number;
    readonly devicePreference: LocalAiDevicePreference;
    readonly preferredVariant: ModelVariant | "auto";
    readonly ortMjsUrl: string;
    readonly ortWasmUrl: string;
}

export interface OffscreenProbeCommand {
    readonly target: typeof OFFSCREEN_TARGET;
    readonly command: "probe";
    readonly requestId: string;
    readonly repo: string;
}

export interface OffscreenBenchmarkCommand {
    readonly target: typeof OFFSCREEN_TARGET;
    readonly command: "benchmark";
    readonly requestId: string;
    readonly repo: string;
    readonly variant: ModelVariant;
    readonly device: LocalAiDevice;
    readonly sensitivity: LocalAiSensitivity;
    readonly ortMjsUrl: string;
    readonly ortWasmUrl: string;
}

export interface OffscreenWhisperTranscribeCommand {
    readonly target: typeof OFFSCREEN_TARGET;
    readonly command: "whisperTranscribe";
    readonly protocol?: number;
    readonly requestId: string;
    readonly audioUrls?: string[];
    readonly audioBase64?: string;
    readonly modelId: WhisperModelId;
    readonly devicePreference: LocalAiDevicePreference;
    readonly language: string;
    readonly maxNewTokens: number;
    readonly chunkLengthSec: number;
    readonly strideLengthSec: number;
    readonly ortMjsUrl: string;
    readonly ortWasmUrl: string;
}

export interface OffscreenDisposeCommand {
    readonly target: typeof OFFSCREEN_TARGET;
    readonly command: "dispose";
    readonly requestId: string;
}

export type OffscreenCommand =
    | OffscreenDetectCommand
    | OffscreenWhisperTranscribeCommand
    | OffscreenProbeCommand
    | OffscreenBenchmarkCommand
    | OffscreenDisposeCommand;

export interface OffscreenProbeReply {
    readonly ok: true;
    readonly caps: DeviceCaps;
    readonly cache: CachedModelStatus;
}

export interface OffscreenDisposeReply {
    readonly ok: true;
}

export type OffscreenReply =
    | LocalAiDetectResult
    | DetectWindowsResult
    | WhisperTranscribeResult
    | OffscreenProbeReply
    | OffscreenDisposeReply
    | LocalAiBenchmarkRowResult;

export type WorkerRequest =
    | {
        readonly type: "detect";
        readonly id: string;
        readonly protocol?: number;
        readonly repo: string;
        readonly cues: SubtitleCue[];
        readonly sensitivity: LocalAiSensitivity;
        readonly windowOverlap?: number;
        readonly devicePreference: LocalAiDevicePreference;
        readonly preferredVariant: ModelVariant | "auto";
        readonly ortMjsUrl: string;
        readonly ortWasmUrl: string;
    }
    | {
        readonly type: "detectWindows";
        readonly id: string;
        readonly protocol?: number;
        readonly repo: string;
        readonly cues: SubtitleCue[];
        readonly windowOverlap?: number;
        readonly windowRange: readonly [number, number];
        readonly devicePreference: LocalAiDevicePreference;
        readonly preferredVariant: ModelVariant | "auto";
        readonly ortMjsUrl: string;
        readonly ortWasmUrl: string;
    }
    | {
        readonly type: "probe";
        readonly id: string;
        readonly repo: string;
    }
    | {
        readonly type: "benchmark";
        readonly id: string;
        readonly repo: string;
        readonly variant: ModelVariant;
        readonly device: LocalAiDevice;
        readonly sensitivity: LocalAiSensitivity;
        readonly ortMjsUrl: string;
        readonly ortWasmUrl: string;
    }
    | {
        readonly type: "whisperTranscribe";
        readonly id: string;
        readonly protocol?: number;
        readonly audioUrls?: string[];
        readonly audioBase64?: string;
        readonly pcm?: Float32Array;
        readonly audioSec?: number;
        readonly modelId: WhisperModelId;
        readonly devicePreference: LocalAiDevicePreference;
        readonly language: string;
        readonly maxNewTokens: number;
        readonly chunkLengthSec: number;
        readonly strideLengthSec: number;
        readonly ortMjsUrl: string;
        readonly ortWasmUrl: string;
    }
    | {
        readonly type: "dispose";
        readonly id: string;
    };

export type WorkerProgressEvent = {
    readonly type: "whisperProgress";
    readonly id: string;
    readonly done: number;
    readonly total: number;
};

export type WhisperProgressPayload = {
    readonly done: number;
    readonly total: number;
};

export type WorkerReply =
    | { readonly type: "detect"; readonly id: string; readonly result: LocalAiDetectResult }
    | { readonly type: "detectWindows"; readonly id: string; readonly result: DetectWindowsResult }
    | { readonly type: "whisperTranscribe"; readonly id: string; readonly result: WhisperTranscribeResult }
    | { readonly type: "probe"; readonly id: string; readonly result: OffscreenProbeReply }
    | { readonly type: "benchmark"; readonly id: string; readonly result: LocalAiBenchmarkRowResult }
    | { readonly type: "dispose"; readonly id: string; readonly result: OffscreenDisposeReply };

/** Built-in self-test subtitle sample containing an embedded sponsor pitch (00:18-00:46). */
export const LOCAL_AI_SELF_TEST_CUES: readonly SubtitleCue[] = [
    { from: 0, to: 4, text: "大家好欢迎回到本期的开源项目评测" },
    { from: 4, to: 8, text: "今天我们来看一下浏览器端本地推理的实际表现" },
    { from: 8, to: 13, text: "前面我们已经完成了数据集清洗和模型量化验证" },
    { from: 13, to: 18, text: "在继续深入代码细节之前先感谢一下本期视频的赞助商" },
    { from: 18, to: 23, text: "很多粉丝问我平时熬夜写代码怎么保持精力充沛" },
    { from: 23, to: 28, text: "最近一直在用这款旗舰级护眼台灯和人体工学椅组合" },
    { from: 28, to: 34, text: "全光谱显色指数高达九十八长时间盯屏幕也不累眼" },
    { from: 34, to: 40, text: "现在点击视频下方评论区置顶链接就能领取粉丝专属大额优惠券" },
    { from: 40, to: 46, text: "限时立减三百元还送一年延保服务有需要的同学千万别错过" },
    { from: 46, to: 51, text: "好了话不多说我们马上回到正题继续看核心源码实现" },
    { from: 51, to: 56, text: "首先打开后处理模块检查滑动窗口的双向边缘权重拼接" },
    { from: 56, to: 62, text: "可以看到切分步长和最小片段长度过滤都和训练集保持一致" },
];
