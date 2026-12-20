import type { LocalAiBenchmarkRowResult } from "../benchmark";
import type { LocalAiDetectResult } from "../types";
import type { WhisperTranscribeResult } from "../whisper/types";
import type {
    DetectWindowsResult,
    OffscreenDisposeReply,
    OffscreenProbeReply,
    OffscreenReply,
    WorkerReply,
    WorkerRequest,
} from "./protocol";

export class WorkerRunner {
    private worker: Worker | null = null;
    private lastWorkerDevice: string | null = null;
    private pending = new Map<string, (reply: OffscreenReply) => void>();
    // Serialize detect/benchmark calls so only one model run executes at a time.
    private queueTail: Promise<void> = Promise.resolve();

    constructor(private readonly getWorkerUrl: () => string) {}

    private resetWorker(reason: string): void {
        if (this.worker) {
            this.worker.terminate();
            this.worker = null;
        }
        this.lastWorkerDevice = null;
        for (const [, resolve] of this.pending) {
            resolve({
                ok: false,
                code: "worker-error",
                message: reason,
            });
        }
        this.pending.clear();
    }

    private getWorker(): Worker {
        if (this.worker) return this.worker;
        const w = new Worker(this.getWorkerUrl());
        w.addEventListener("message", (event: MessageEvent<WorkerReply>) => {
            const msg = event.data;
            if (!msg || typeof msg !== "object" || !msg.id) return;
            const resolve = this.pending.get(msg.id);
            if (!resolve) return;
            this.pending.delete(msg.id);
            resolve(msg.result);
        });
        w.addEventListener("error", (event: ErrorEvent) => {
            this.resetWorker(event.message || "Inference worker crashed.");
        });
        this.worker = w;
        return w;
    }

    private callWorker<R extends OffscreenReply>(req: WorkerRequest): Promise<R> {
        return new Promise<R>((resolve) => {
            const w = this.getWorker();
            this.pending.set(req.id, resolve as (reply: OffscreenReply) => void);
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

    async request<R extends OffscreenReply>(req: WorkerRequest): Promise<R> {
        if (req.type === "dispose") {
            this.dispose();
            return { ok: true } as OffscreenDisposeReply as R;
        }
        if (req.type === "probe") {
            return this.callWorker<OffscreenProbeReply>(req) as Promise<R>;
        }
        if (req.type === "detect" || req.type === "detectWindows" || req.type === "whisperTranscribe") {
            return this.enqueue(async () => {
                // Recreate worker when switching between webgpu (1T) and wasm (4T) so Emscripten
                // initializes its pthread pool cleanly for WASM multi-threading.
                if (this.lastWorkerDevice && this.lastWorkerDevice !== req.devicePreference) {
                    this.resetWorker("Switching execution device");
                }
                this.lastWorkerDevice = req.devicePreference;
                if (req.type === "detect") {
                    return this.callWorker<LocalAiDetectResult>(req);
                }
                if (req.type === "detectWindows") {
                    return this.callWorker<DetectWindowsResult>(req);
                }
                return this.callWorker<WhisperTranscribeResult>(req);
            }) as Promise<R>;
        }
        return this.enqueue(async () => {
            // Always start each benchmark cell in a fresh Worker so ORT WASM pthread pool
            // and WebGPU shader/memory caches don't leak across (variant, device) combinations.
            this.resetWorker("Fresh worker for benchmark");
            this.lastWorkerDevice = req.device;
            const res = await this.callWorker<LocalAiBenchmarkRowResult>(req);
            this.resetWorker("Benchmark cell complete");
            return res;
        }) as Promise<R>;
    }
}
