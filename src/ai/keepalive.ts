export const LOCAL_AI_KEEPALIVE_PORT = "bsb-local-ai-keepalive";
const KEEPALIVE_PING_INTERVAL_MS = 10_000;
const DEFAULT_MAX_IDLE_PINGS = 2;

export interface KeepalivePortLike {
    readonly name?: string;
    onMessage: {
        addListener(callback: () => void): void;
    };
    disconnect(): void;
}

/**
 * Tracks active background local-AI tasks and disconnects idle keepalive ports
 * once consecutive pings observe no active tasks.
 */
export class LocalAiKeepaliveTracker {
    private activeTasks = 0;

    constructor(private readonly maxIdlePings: number = DEFAULT_MAX_IDLE_PINGS) {}

    get activeCount(): number {
        return this.activeTasks;
    }

    async track<T>(fn: () => Promise<T>): Promise<T> {
        this.activeTasks += 1;
        try {
            return await fn();
        } finally {
            this.activeTasks = Math.max(0, this.activeTasks - 1);
        }
    }

    attachPort(port: KeepalivePortLike): void {
        let idlePings = 0;
        port.onMessage.addListener(() => {
            if (this.activeTasks > 0) {
                idlePings = 0;
                return;
            }
            idlePings += 1;
            if (idlePings >= this.maxIdlePings) {
                try {
                    port.disconnect();
                } catch {
                    // Ignore if already disconnected.
                }
            }
        });
    }
}

export function isEphemeralLocalAiHost(): boolean {
    return typeof __BSB_LOCAL_AI_HOST__ !== "undefined" && __BSB_LOCAL_AI_HOST__ === "inline-worker";
}

export function isLocalAiKeepaliveNeeded(): boolean {
    return (
        typeof __BSB_LOCAL_AI_HOST__ !== "undefined" &&
        (__BSB_LOCAL_AI_HOST__ === "inline-worker" || __BSB_LOCAL_AI_HOST__ === "offscreen")
    );
}

export interface LocalAiKeepaliveSession {
    stop: () => void;
    wasDisconnected: () => boolean;
}

/**
 * Keep background/SW hosts alive while an active inference or Whisper transcription request
 * is running (prevents MV3 30s idle termination on Chrome/Edge and MV2 background-page
 * eviction on Firefox/Safari), then immediately disconnect once idle.
 */
export function startLocalAiKeepaliveSession(): LocalAiKeepaliveSession {
    if (!isLocalAiKeepaliveNeeded()) {
        return {
            stop: () => undefined,
            wasDisconnected: () => false,
        };
    }
    if (typeof chrome === "undefined" || typeof chrome.runtime?.connect !== "function") {
        return {
            stop: () => undefined,
            wasDisconnected: () => false,
        };
    }

    let port: chrome.runtime.Port | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let stopped = false;
    let intentionallyStopped = false;
    let disconnectedBeforeStop = false;
    let connected = false;

    const cleanup = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== null) {
            clearInterval(timer);
            timer = null;
        }
        if (port) {
            try {
                port.disconnect();
            } catch {
                // Ignore if already disconnected.
            }
            port = null;
        }
    };

    try {
        port = chrome.runtime.connect({ name: LOCAL_AI_KEEPALIVE_PORT });
        connected = true;
        port.onDisconnect.addListener(() => {
            if (!intentionallyStopped) {
                disconnectedBeforeStop = true;
            }
            port = null;
            cleanup();
        });
        const sendPing = () => {
            if (!port || stopped) return;
            try {
                port.postMessage({ t: "ping" });
            } catch {
                if (connected && !intentionallyStopped) {
                    disconnectedBeforeStop = true;
                }
                cleanup();
            }
        };
        sendPing();
        timer = setInterval(sendPing, KEEPALIVE_PING_INTERVAL_MS);
    } catch {
        cleanup();
    }

    return {
        stop: () => {
            intentionallyStopped = true;
            cleanup();
        },
        wasDisconnected: () => disconnectedBeforeStop,
    };
}

export function startLocalAiKeepalive(): () => void {
    return startLocalAiKeepaliveSession().stop;
}
