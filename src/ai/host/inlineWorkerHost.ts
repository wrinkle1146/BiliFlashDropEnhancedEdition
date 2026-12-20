import type { OffscreenReply, WhisperProgressPayload, WorkerRequest } from "../offscreen/protocol";
import { WorkerRunner } from "../offscreen/workerRunner";
import { resolveAudioInputToPcm16k } from "../whisper/audioDecode";
import { ComputeHost, HostTimeoutError } from "./types";

export class InlineWorkerHost implements ComputeHost {
    readonly kind = "inline-worker" as const;
    readonly ephemeral = true;
    private readonly runner = new WorkerRunner(() => chrome.runtime.getURL("js/aiInferenceWorker.js"));

    async ensure(): Promise<void> {
        if (typeof Worker === "undefined") {
            throw new Error("Web Worker API is unavailable in this background context.");
        }
        this.runner.ensure();
    }

    async request<R extends OffscreenReply>(
        req: WorkerRequest,
        timeoutMs: number,
        onProgress?: (progress: WhisperProgressPayload) => void
    ): Promise<R> {
        await this.ensure();
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                reject(new HostTimeoutError(req.type, timeoutMs));
            }, timeoutMs);
        });

        try {
            let effectiveReq = req;
            if (req.type === "whisperTranscribe" && !req.pcm) {
                const decoded = await Promise.race([
                    resolveAudioInputToPcm16k({
                        audioUrls: req.audioUrls,
                        audioBase64: req.audioBase64,
                    }),
                    timeoutPromise,
                ]);
                if (decoded.ok === false) {
                    return decoded as unknown as R;
                }
                effectiveReq = {
                    ...req,
                    pcm: decoded.pcm,
                    audioSec: decoded.audioSec,
                };
            }
            return await Promise.race([this.runner.request<R>(effectiveReq, onProgress), timeoutPromise]);
        } catch (err) {
            if (err instanceof HostTimeoutError) {
                this.runner.dispose();
            }
            throw err;
        } finally {
            if (timer !== null) {
                clearTimeout(timer);
            }
        }
    }

    async dispose(): Promise<void> {
        this.runner.dispose();
    }
}

export const inlineWorkerHost = new InlineWorkerHost();
