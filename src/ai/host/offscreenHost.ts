import {
    OFFSCREEN_DOCUMENT_PATH,
    OFFSCREEN_TARGET,
    OffscreenCommand,
    OffscreenProbeReply,
    OffscreenReply,
    WhisperProgressPayload,
    WorkerRequest,
} from "../offscreen/protocol";
import { DEFAULT_LOCAL_AI_REPO } from "../types";
import { ComputeHost, HostTimeoutError } from "./types";

const SEND_RETRY_ATTEMPTS = 4;
const SEND_RETRY_DELAY_MS = 60;
const CONTROL_TIMEOUT_MS = 10 * 1000;
const DISPOSE_ON_TIMEOUT_MS = 1500;
const EXISTING_DOC_PING_TIMEOUT_MS = 1500;

interface ChromeOffscreenApi {
    createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
    closeDocument(): Promise<void>;
    hasDocument?: () => Promise<boolean>;
}

export function getOffscreenApi(): ChromeOffscreenApi | null {
    const api = (chrome as unknown as { offscreen?: ChromeOffscreenApi }).offscreen;
    return api && typeof api.createDocument === "function" ? api : null;
}

function isTransientMessagePortError(err: unknown): boolean {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    return (
        msg.includes("receiving end does not exist") ||
        msg.includes("could not establish connection") ||
        msg.includes("message port closed")
    );
}

function toOffscreenCommand(req: WorkerRequest): OffscreenCommand {
    switch (req.type) {
        case "detect":
            return {
                target: OFFSCREEN_TARGET,
                command: "detect",
                protocol: req.protocol,
                requestId: req.id,
                repo: req.repo,
                cues: req.cues,
                sensitivity: req.sensitivity,
                windowOverlap: req.windowOverlap,
                devicePreference: req.devicePreference,
                preferredVariant: req.preferredVariant,
                ortMjsUrl: req.ortMjsUrl,
                ortWasmUrl: req.ortWasmUrl,
            };
        case "detectWindows":
            throw new Error("OffscreenHost uses single-shot detect rather than detectWindows.");
        case "probe":
            return {
                target: OFFSCREEN_TARGET,
                command: "probe",
                requestId: req.id,
                repo: req.repo,
            };
        case "benchmark":
            return {
                target: OFFSCREEN_TARGET,
                command: "benchmark",
                requestId: req.id,
                repo: req.repo,
                variant: req.variant,
                device: req.device,
                sensitivity: req.sensitivity,
                ortMjsUrl: req.ortMjsUrl,
                ortWasmUrl: req.ortWasmUrl,
            };
        case "whisperTranscribe":
            return {
                target: OFFSCREEN_TARGET,
                command: "whisperTranscribe",
                protocol: req.protocol,
                requestId: req.id,
                audioUrls: req.audioUrls,
                audioBase64: req.audioBase64,
                modelId: req.modelId,
                devicePreference: req.devicePreference,
                language: req.language,
                maxNewTokens: req.maxNewTokens,
                chunkLengthSec: req.chunkLengthSec,
                strideLengthSec: req.strideLengthSec,
                ortMjsUrl: req.ortMjsUrl,
                ortWasmUrl: req.ortWasmUrl,
            };
        case "dispose":
            return {
                target: OFFSCREEN_TARGET,
                command: "dispose",
                requestId: req.id,
            };
    }
}

export class OffscreenHost implements ComputeHost {
    readonly kind = "offscreen" as const;
    readonly ephemeral = false;
    private creating: Promise<void> | null = null;
    private progressListeners = new Map<string, (progress: WhisperProgressPayload) => void>();
    private progressListenerInstalled = false;

    private ensureProgressListener(): void {
        if (this.progressListenerInstalled) return;
        if (typeof chrome === "undefined" || !chrome.runtime?.onMessage?.addListener) return;
        this.progressListenerInstalled = true;
        chrome.runtime.onMessage.addListener((message: unknown, sender) => {
            if (sender.id !== chrome.runtime.id || sender.tab) return false;
            if (!message || typeof message !== "object") return false;
            const msg = message as { message?: string; requestId?: string; done?: number; total?: number };
            if (msg.message === "whisperProgress" && typeof msg.requestId === "string") {
                const listener = this.progressListeners.get(msg.requestId);
                if (listener && typeof msg.done === "number" && typeof msg.total === "number") {
                    listener({ done: msg.done, total: msg.total });
                }
            }
            return false;
        });
    }

    private async hasOffscreenDocument(): Promise<boolean> {
        const offscreen = getOffscreenApi();
        if (!offscreen) return false;
        if (typeof offscreen.hasDocument === "function") {
            return offscreen.hasDocument();
        }
        const runtime = chrome.runtime as unknown as {
            getContexts?: (filter: { contextTypes: string[]; documentUrls?: string[] }) => Promise<unknown[]>;
        };
        if (typeof runtime.getContexts === "function") {
            const contexts = await runtime.getContexts({
                contextTypes: ["OFFSCREEN_DOCUMENT"],
                documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)],
            });
            return contexts.length > 0;
        }
        return false;
    }

    private sendMessageOnce<T extends OffscreenReply>(
        command: OffscreenCommand,
        timeoutMs: number
    ): Promise<T | undefined> {
        return new Promise<T | undefined>((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new HostTimeoutError(command.command, timeoutMs));
            }, timeoutMs);

            chrome.runtime.sendMessage(command, (response) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                const err = chrome.runtime.lastError;
                if (err) {
                    reject(new Error(err.message));
                    return;
                }
                resolve(response as T | undefined);
            });
        });
    }

    private async isOffscreenResponsive(): Promise<boolean> {
        try {
            const reply = await this.sendMessageOnce<OffscreenProbeReply>(
                {
                    target: OFFSCREEN_TARGET,
                    command: "probe",
                    requestId: `bsb-ai-ping-${Date.now()}`,
                    repo: DEFAULT_LOCAL_AI_REPO,
                },
                EXISTING_DOC_PING_TIMEOUT_MS
            );
            return Boolean(reply && "ok" in reply);
        } catch {
            return false;
        }
    }

    private async forceCloseDocument(): Promise<void> {
        const offscreen = getOffscreenApi();
        if (!offscreen) return;
        try {
            await offscreen.closeDocument();
        } catch {
            // Document may already be closed by the browser.
        }
    }

    async ensure(): Promise<void> {
        const offscreen = getOffscreenApi();
        if (!offscreen) {
            throw new Error("chrome.offscreen API is unavailable in this browser.");
        }
        if (this.creating) {
            await this.creating;
            return;
        }
        this.creating = (async () => {
            if (await this.hasOffscreenDocument()) return;
            try {
                await offscreen.createDocument({
                    url: OFFSCREEN_DOCUMENT_PATH,
                    reasons: ["WORKERS"],
                    justification: "Run on-device mmBERT-small subtitle sponsor detection in a dedicated WebGPU/WASM worker.",
                });
            } catch (err) {
                // On Chrome 113-115 (lacking hasDocument/getContexts), an existing offscreen
                // document may have survived a service worker restart. Confirm liveness via a
                // short probe rather than relying solely on Chrome's English error wording.
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.toLowerCase().includes("single offscreen document")) {
                    return;
                }
                if (await this.isOffscreenResponsive()) {
                    return;
                }
                throw err;
            }
        })().finally(() => {
            this.creating = null;
        });
        await this.creating;
    }

    async request<R extends OffscreenReply>(
        req: WorkerRequest,
        timeoutMs: number,
        onProgress?: (progress: WhisperProgressPayload) => void
    ): Promise<R> {
        const command = toOffscreenCommand(req);
        if (onProgress) {
            this.ensureProgressListener();
            this.progressListeners.set(req.id, onProgress);
        }
        try {
            await this.ensure();
            let lastError: unknown = null;
            for (let attempt = 0; attempt < SEND_RETRY_ATTEMPTS; attempt++) {
                try {
                    const reply = await this.sendMessageOnce<R>(command, timeoutMs);
                    if (reply !== undefined) {
                        return reply;
                    }
                } catch (err) {
                    if (err instanceof HostTimeoutError) {
                        // Terminate the stalled worker & close the offscreen document so subsequent calls recover.
                        try {
                            await this.sendMessageOnce(
                                {
                                    target: OFFSCREEN_TARGET,
                                    command: "dispose",
                                    requestId: `bsb-ai-dispose-${Date.now()}`,
                                },
                                DISPOSE_ON_TIMEOUT_MS
                            );
                        } catch {
                            // Ignore; closeDocument below forcibly tears down the offscreen context.
                        }
                        await this.forceCloseDocument();
                        throw err;
                    }
                    lastError = err;
                    if (!isTransientMessagePortError(err)) {
                        throw err;
                    }
                }
                await new Promise((r) => setTimeout(r, SEND_RETRY_DELAY_MS * (attempt + 1)));
            }
            throw lastError instanceof Error ? lastError : new Error("Offscreen document did not respond.");
        } finally {
            if (onProgress) {
                this.progressListeners.delete(req.id);
            }
        }
    }

    async dispose(): Promise<void> {
        const offscreen = getOffscreenApi();
        if (!offscreen) return;
        if (!(await this.hasOffscreenDocument())) return;

        try {
            await this.sendMessageOnce(
                {
                    target: OFFSCREEN_TARGET,
                    command: "dispose",
                    requestId: `bsb-ai-dispose-${Date.now()}`,
                },
                CONTROL_TIMEOUT_MS
            );
        } catch {
            // Best-effort cleanup before closing offscreen document.
        }
        await this.forceCloseDocument();
    }
}

export const offscreenHost = new OffscreenHost();
