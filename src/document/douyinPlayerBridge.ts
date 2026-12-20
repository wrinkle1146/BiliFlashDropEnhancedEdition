import { sourceId } from "../utils/injectedScriptMessageUtils";

export interface DouyinPlayerState {
    readonly awemeId: string;
    readonly duration: number;
    readonly currentTime: number;
    readonly isPlaying: boolean;
    readonly hasSeekMethod: boolean;
}

export interface DouyinPlayerSeekReply {
    readonly ok: boolean;
    readonly usedPlayerApi: boolean;
    readonly currentTime: number;
}

interface XgPlayerLike {
    config?: { awemeId?: string | number };
    duration?: number;
    currentTime?: number;
    isPlaying?: boolean;
    paused?: boolean;
    video?: HTMLVideoElement;
    root?: HTMLElement;
    seek?: (time: number) => void;
    play?: () => Promise<void> | void;
    pause?: () => void;
}

let bridgeInstalled = false;

function findActiveVideo(): HTMLVideoElement | null {
    return (
        document.querySelector<HTMLVideoElement>('[data-e2e="feed-active-video"] video') ||
        document.querySelector<HTMLVideoElement>("video")
    );
}

function getMatchingPlayer(awemeId?: string): XgPlayerLike | null {
    const player = (window as unknown as { player?: XgPlayerLike }).player;
    if (!player || typeof player !== "object") return null;
    const playerAwemeId = player.config?.awemeId != null ? String(player.config.awemeId) : "";
    if (awemeId && playerAwemeId && playerAwemeId !== awemeId) {
        return null;
    }
    return player;
}

export function readDouyinPlayerState(awemeId?: string): DouyinPlayerState | null {
    const player = getMatchingPlayer(awemeId);
    const video = player?.video ?? findActiveVideo();
    if (!player && !video) return null;

    const resolvedId =
        (player?.config?.awemeId != null ? String(player.config.awemeId) : "") ||
        document.querySelector<HTMLElement>('[data-e2e="feed-active-video"]')?.getAttribute("data-e2e-vid") ||
        awemeId ||
        "";
    const rawDuration =
        typeof video?.duration === "number" && Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : typeof player?.duration === "number" && Number.isFinite(player.duration)
                ? player.duration
                : 0;
    const rawCurrentTime =
        typeof video?.currentTime === "number" && Number.isFinite(video.currentTime)
            ? video.currentTime
            : typeof player?.currentTime === "number" && Number.isFinite(player.currentTime)
                ? player.currentTime
                : 0;
    const isPlaying = video ? !video.paused : Boolean(player?.isPlaying);

    return {
        awemeId: resolvedId,
        duration: rawDuration,
        currentTime: rawCurrentTime,
        isPlaying,
        hasSeekMethod: typeof player?.seek === "function",
    };
}

export function seekDouyinMainPlayer(awemeId: string | undefined, targetTime: number): DouyinPlayerSeekReply {
    const clamped = Math.max(0, Number(targetTime) || 0);
    const player = getMatchingPlayer(awemeId);
    const video = player?.video ?? findActiveVideo();

    if (player && typeof player.seek === "function") {
        try {
            player.seek(clamped);
            const after =
                typeof video?.currentTime === "number" && Number.isFinite(video.currentTime)
                    ? video.currentTime
                    : typeof player.currentTime === "number"
                        ? player.currentTime
                        : clamped;
            return { ok: true, usedPlayerApi: true, currentTime: after };
        } catch {
            // Fall through to video.currentTime fallback.
        }
    }

    if (video) {
        video.currentTime = clamped;
        return { ok: true, usedPlayerApi: false, currentTime: video.currentTime };
    }

    return { ok: false, usedPlayerApi: false, currentTime: 0 };
}

export function setDouyinMainPlayback(
    awemeId: string | undefined,
    action: "play" | "pause"
): boolean {
    const player = getMatchingPlayer(awemeId);
    const video = player?.video ?? findActiveVideo();

    if (action === "play") {
        if (player && typeof player.play === "function") {
            try {
                void Promise.resolve(player.play()).catch(() => undefined);
                return true;
            } catch {
                // Fall back to video.play()
            }
        }
        if (video) {
            void video.play().catch(() => undefined);
            return true;
        }
        return false;
    }

    if (player && typeof player.pause === "function") {
        try {
            player.pause();
            return true;
        } catch {
            // Fall back to video.pause()
        }
    }
    if (video) {
        video.pause();
        return true;
    }
    return false;
}

export function installDouyinPlayerBridge(): void {
    if (bridgeInstalled || typeof window === "undefined") return;
    bridgeInstalled = true;

    window.addEventListener("message", (event: MessageEvent) => {
        if (event.source !== window) return;
        const data = event.data as {
            source?: string;
            type?: string;
            responseType?: string;
            id?: string;
            payload?: { awemeId?: string; time?: number; action?: "play" | "pause" };
        };
        if (!data || data.source !== sourceId || !data.responseType) return;

        if (data.type === "douyinGetPlayerState") {
            window.postMessage(
                {
                    source: sourceId,
                    type: data.responseType,
                    id: data.id,
                    data: readDouyinPlayerState(data.payload?.awemeId),
                },
                "/"
            );
        } else if (data.type === "douyinSeekPlayer") {
            window.postMessage(
                {
                    source: sourceId,
                    type: data.responseType,
                    id: data.id,
                    data: seekDouyinMainPlayer(data.payload?.awemeId, data.payload?.time ?? 0),
                },
                "/"
            );
        } else if (data.type === "douyinSetPlayback") {
            window.postMessage(
                {
                    source: sourceId,
                    type: data.responseType,
                    id: data.id,
                    data: setDouyinMainPlayback(data.payload?.awemeId, data.payload?.action ?? "play"),
                },
                "/"
            );
        }
    });
}
