import type { OffscreenReply, WhisperProgressPayload, WorkerRequest } from "../offscreen/protocol";

export type HostKind = "offscreen" | "inline-worker";

export class HostTimeoutError extends Error {
    constructor(command: string, timeoutMs: number) {
        super(`Offscreen command "${command}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
        this.name = "HostTimeoutError";
    }
}

export interface ComputeHost {
    readonly kind: HostKind;
    /** Whether the browser may reclaim the host context when idle. */
    readonly ephemeral: boolean;
    /** Idempotently prepare the compute host (e.g. create offscreen document or inline worker). */
    ensure(): Promise<void>;
    /** Send one request and await one reply; throws HostTimeoutError if timeoutMs elapses. */
    request<R extends OffscreenReply>(
        req: WorkerRequest,
        timeoutMs: number,
        onProgress?: (progress: WhisperProgressPayload) => void
    ): Promise<R>;
    /** Tear down the host context and release its memory; must tolerate repeated calls. */
    dispose(): Promise<void>;
}
