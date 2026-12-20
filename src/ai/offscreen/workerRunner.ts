import type { LocalAiBenchmarkRowResult } from "../benchmark";
import type { LocalAiDetectResult } from "../types";
import type { WhisperTranscribeResult } from "../whisper/types";
import type {
    DetectWindowsResult,
    OffscreenDisposeReply,
    OffscreenProbeReply,
    OffscreenReply,
    WhisperProgressPayload,
    WorkerProgressEvent,
    WorkerReply,
    WorkerRequest,
} from "./protocol";

export class WorkerRunner {
    private worker: Worker | null = null;
    private lastActualDevice: "webgpu" | "wasm" | null = null;
    private pending = new Map<string, (reply: OffscreenReply) => void>();
    private progressListeners = new Map<string, (progress: WhisperProgressPayload) => void>();
    // Serialize detect/benchmark calls so only one model run executes at a time.
    private queueTail: Promise<void> = Promise.resolve();

    constructor(private readonly getWorkerUrl: () => string) {}

    private resetWorker(reason: string): void {
        if (this.worker) {
            this.worker.terminate();
            this.worker = null;
        }
        this.lastActualDevice = null;
        for (const [, resolve] of this.pending) {
            resolve({
                ok: false,
                code: "worker-error",
                message: reason,
            });
        }
        this.pending.clear();
        this.progressListeners.clear();
    }

    private getWorker(): Worker {
        if (this.worker) return this.worker;
        const w = new Worker(this.getWorkerUrl());
        w.addEventListener("message", (event: MessageEvent<WorkerReply | WorkerProgressEvent>) => {
            const msg = event.data;
            if (!msg || typeof msg !== "object" || !msg.id) return;
            if (msg.type === "whisperProgress") {
                const listener = this.progressListeners.get(msg.id);
                listener?.({ done: msg.done, total: msg.total });
                return;
            }
            const resolve = this.pending.get(msg.id);
            if (!resolve) return;
            this.pending.delete(msg.id);
            this.progressListeners.delete(msg.id);
            resolve(msg.result);
        });
        w.addEventListener("error", (event: ErrorEvent) => {
            this.resetWorker(event.message || "Inference worker crashed.");
        });
        this.worker = w;
        return w;
    }

    private callWorker<R extends OffscreenReply>(
        req: WorkerRequest,
        onProgress?: (progress: WhisperProgressPayload) => void
    ): Promise<R> {
        return new Promise<R>((resolve) => {
            const w = this.getWorker();
            this.pending.set(req.id, resolve as (reply: OffscreenReply) => void);
            if (onProgress) {
                this.progressListeners.set(req.id, onProgress);
            }
            if (req.type === "whisperTranscribe" && req.pcm instanceof Float32Array) {
                w.postMessage(req, [req.pcm.buffer]);
            } else {
                w.postMessage(req);
            }
        });
    }

    private enqueue<T extends OffscreenReply>(task: () => Promise<T>): Promise<T> {
        const run = this.queueTail.then(task, task);
        this.queueTail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    ensure(): void {
        this.getWorker();
    }

    dispose(): void {
        // Bypass `queueTail` so a hung WebGPU/WASM worker can always be terminated immediately.
        this.resetWorker("Disposed");
    }

    async request<R extends OffscreenReply>(
        req: WorkerRequest,
        onProgress?: (progress: WhisperProgressPayload) => void
    ): Promise<R> {
        if (req.type === "dispose") {
            this.dispose();
            return { ok: true } as OffscreenDisposeReply as R;
        }
        if (req.type === "probe") {
            return this.callWorker<OffscreenProbeReply>(req) as Promise<R>;
        }
        if (req.type === "detect" || req.type === "detectWindows" || req.type === "whisperTranscribe") {
            return this.enqueue(async () => {
                // Only recreate the worker when an explicit concrete device preference flips
                // against the previously initialized runtime (e.g. webgpu <-> wasm). Avoid tearing
                // down GB-scale models when comparing unresolved "auto" vs concrete "webgpu".
                if (
                    this.lastActualDevice &&
                    (req.devicePreference === "webgpu" || req.devicePreference === "wasm") &&
                    req.devicePreference !== this.lastActualDevice
                ) {
                    this.resetWorker("Switching execution device");
                }
                const res =
                    req.type === "detect"
                        ? await this.callWorker<LocalAiDetectResult>(req)
                        : req.type === "detectWindows"
                            ? await this.callWorker<DetectWindowsResult>(req)
                            : await this.callWorker<WhisperTranscribeResult>(req, onProgress);
                if (res && typeof res === "object" && "ok" in res && res.ok) {
                    const resolved =
                        "actualDevice" in res && (res.actualDevice === "webgpu" || res.actualDevice === "wasm")
                            ? res.actualDevice
                            : "device" in res && (res.device === "webgpu" || res.device === "wasm")
                                ? res.device
                                : null;
                    if (resolved) this.lastActualDevice = resolved;
                }
                return res;
            }) as Promise<R>;
        }
        return this.enqueue(async () => {
            // Always start each benchmark cell in a fresh Worker so ORT WASM pthread pool
            // and WebGPU shader/memory caches don't leak across (variant, device) combinations.
            this.resetWorker("Fresh worker for benchmark");
            this.lastActualDevice = req.device;
            const res = await this.callWorker<LocalAiBenchmarkRowResult>(req);
            this.resetWorker("Benchmark cell complete");
            return res;
        }) as Promise<R>;
    }
}
