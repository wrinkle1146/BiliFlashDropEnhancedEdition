import { LocalAiEngine } from "../src/ai/engine";
import { isLocalAiRuntimeSupported, selectHost } from "../src/ai/host";
import { ComputeHost, HostTimeoutError } from "../src/ai/host/types";
import type { WorkerRequest } from "../src/ai/offscreen/protocol";

function installRuntimeUrlMock(): void {
    (globalThis as unknown as { chrome: unknown }).chrome = {
        runtime: {
            getURL: (p: string) => `chrome-extension://test-ext-id/${p}`,
        },
    };
}

function makeFakeHost(overrides?: Partial<ComputeHost>): ComputeHost & {
    requests: Array<{ req: WorkerRequest; timeoutMs: number }>;
    disposeCalls: number;
} {
    const requests: Array<{ req: WorkerRequest; timeoutMs: number }> = [];
    const host: ComputeHost & {
        requests: Array<{ req: WorkerRequest; timeoutMs: number }>;
        disposeCalls: number;
    } = {
        kind: "offscreen",
        ephemeral: false,
        requests,
        disposeCalls: 0,
        ensure: jest.fn(async () => undefined),
        request: jest.fn(async (req: WorkerRequest, timeoutMs: number) => {
            requests.push({ req, timeoutMs });
            if (req.type === "probe") {
                return {
                    ok: true,
                    caps: {
                        webgpu: true,
                        isAppleGpu: true,
                        wasmMultiThread: true,
                        hardwareConcurrency: 8,
                        recommendedWasmThreads: 4,
                    },
                    cache: {
                        repo: req.repo,
                        ready: true,
                        missingShared: [],
                        installedVariants: ["fp16"],
                        variantBytes: { fp16: 615_000_000 },
                        sharedBytes: 34_000_000,
                        totalBytes: 649_000_000,
                        postprocessConfig: {
                            cue_aggregation: "mean",
                            threshold_target: "cue",
                            merge_gap_seconds: 6,
                            min_duration_seconds: 5,
                            window_size: 1024,
                            window_overlap: 128,
                            cue_separator: "\n",
                            stitch_policy: "bidirectional_max_margin",
                            recommended_threshold: 0.9,
                            conservative_threshold: 0.95,
                            max_span_f1_threshold: 0.85,
                        },
                    },
                } as never;
            }
            if (req.type === "benchmark") {
                return {
                    key: `${req.variant}:${req.device}`,
                    ok: true,
                    variant: req.variant,
                    device: req.device,
                    threads: req.device === "wasm" ? 4 : 1,
                    loadMs: 100,
                    warmupMs: 20,
                    shortMs: 15,
                    shortTokens: 128,
                    full1024Ms: 200,
                    full1024Tokens: 1024,
                    estimatedMedianVideoMs: 415,
                    detectedSpans: 1,
                    topConfidence: 0.97,
                    sanityPassed: true,
                } as never;
            }
            return {
                ok: true,
                spans: [],
                device: "webgpu",
                variant: "fp16",
                threads: 1,
                latencyMs: 50,
                loadMs: 10,
                windowCount: 1,
            } as never;
        }),
        dispose: jest.fn(async () => {
            host.disposeCalls += 1;
        }),
        ...overrides,
    };
    return host;
}

describe("LocalAiEngine & host selection", () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    test("selectHost returns offscreen host only when chrome.offscreen is present", () => {
        installRuntimeUrlMock();
        expect(selectHost()).toBeNull();
        expect(isLocalAiRuntimeSupported()).toBe(false);

        (chrome as unknown as { offscreen: unknown }).offscreen = {
            createDocument: jest.fn(async () => undefined),
            closeDocument: jest.fn(async () => undefined),
        };
        const host = selectHost();
        expect(host).not.toBeNull();
        expect(host?.kind).toBe("offscreen");
        expect(isLocalAiRuntimeSupported()).toBe(true);
    });

    test("LocalAiEngine returns unsupported responses when host is null", async () => {
        const engine = new LocalAiEngine(null);

        const detectRes = await engine.detect({
            cues: [{ from: 0, to: 4, text: "hello" }],
            sensitivity: "balanced",
            devicePreference: "auto",
            preferredVariant: "auto",
        });
        expect(detectRes.ok).toBe(false);
        if (detectRes.ok === false) {
            expect(detectRes.code).toBe("unsupported-browser");
        }

        const probeRes = await engine.probe();
        expect(probeRes.ok).toBe(false);

        const benchRes = await engine.benchmark({
            variant: "fp16",
            device: "webgpu",
            sensitivity: "balanced",
        });
        expect(benchRes.ok).toBe(false);

        await expect(engine.disposeAndClose()).resolves.toBeUndefined();
    });

    test("LocalAiEngine forwards detect, probe, and benchmark with resolved ORT URLs", async () => {
        installRuntimeUrlMock();
        const host = makeFakeHost();
        const engine = new LocalAiEngine(host);

        const probeRes = await engine.probe("custom/repo");
        expect(probeRes.ok).toBe(true);
        expect(host.requests[0]).toEqual({
            req: {
                type: "probe",
                id: expect.stringMatching(/^bsb-ai-/),
                repo: "custom/repo",
            },
            timeoutMs: 10_000,
        });

        const detectRes = await engine.detect({
            cues: [{ from: 0, to: 5, text: "sponsor" }],
            sensitivity: "balanced",
            windowOverlap: 256,
            devicePreference: "auto",
            preferredVariant: "fp16",
            repo: "custom/repo",
        });
        expect(detectRes.ok).toBe(true);
        expect(host.requests[1].timeoutMs).toBe(120_000);
        expect(host.requests[1].req).toMatchObject({
            type: "detect",
            repo: "custom/repo",
            windowOverlap: 256,
            ortMjsUrl: "chrome-extension://test-ext-id/ort/ort-wasm-simd-threaded.asyncify.mjs",
            ortWasmUrl: "chrome-extension://test-ext-id/ort/ort-wasm-simd-threaded.asyncify.wasm",
        });

        const benchRes = await engine.benchmark({
            variant: "fp16",
            device: "webgpu",
            sensitivity: "balanced",
        });
        expect(benchRes.ok).toBe(true);
        expect(host.requests[2].req).toMatchObject({
            type: "benchmark",
            variant: "fp16",
            device: "webgpu",
            ortMjsUrl: "chrome-extension://test-ext-id/ort/ort-wasm-simd-threaded.asyncify.mjs",
            ortWasmUrl: "chrome-extension://test-ext-id/ort/ort-wasm-simd-threaded.asyncify.wasm",
        });

        await engine.disposeAndClose();
        expect(host.disposeCalls).toBe(1);
    });

    test("LocalAiEngine maps host errors/timeouts cleanly and clears pending idle timer", async () => {
        jest.useFakeTimers();
        installRuntimeUrlMock();
        const host = makeFakeHost({
            request: jest.fn(async () => {
                throw new HostTimeoutError("detect", 120_000);
            }),
        });
        const engine = new LocalAiEngine(host);

        const res = await engine.detect({
            cues: [{ from: 0, to: 5, text: "test" }],
            sensitivity: "balanced",
            devicePreference: "auto",
            preferredVariant: "auto",
        });
        expect(res.ok).toBe(false);
        if (res.ok === false) {
            expect(res.code).toBe("worker-error");
            expect(res.message).toMatch(/timed out/i);
        }

        await jest.advanceTimersByTimeAsync(6 * 60 * 1000);
        expect(host.disposeCalls).toBe(0);
    });

    test("LocalAiEngine disposes host after 5-minute idle period and resets timer on activity", async () => {
        jest.useFakeTimers();
        installRuntimeUrlMock();
        const host = makeFakeHost();
        const engine = new LocalAiEngine(host);

        await engine.probe();
        await jest.advanceTimersByTimeAsync(4 * 60 * 1000);
        expect(host.disposeCalls).toBe(0);

        // Activity resets the 5-minute idle timer.
        await engine.probe();
        await jest.advanceTimersByTimeAsync(4 * 60 * 1000);
        expect(host.disposeCalls).toBe(0);

        await jest.advanceTimersByTimeAsync(60 * 1000 + 100);
        expect(host.disposeCalls).toBe(1);
    });

    test("LocalAiEngine uses 60-second idle timeout for ephemeral inline-worker hosts", async () => {
        jest.useFakeTimers();
        installRuntimeUrlMock();
        const host = makeFakeHost({ kind: "inline-worker", ephemeral: true });
        const engine = new LocalAiEngine(host);

        await engine.probe();
        await jest.advanceTimersByTimeAsync(50 * 1000);
        expect(host.disposeCalls).toBe(0);

        await jest.advanceTimersByTimeAsync(11 * 1000);
        expect(host.disposeCalls).toBe(1);
    });
});
