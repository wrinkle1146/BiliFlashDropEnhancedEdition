export const WHISPER_TARGET_SAMPLE_RATE = 16_000;
export const DEFAULT_AUDIO_FETCH_TIMEOUT_MS = 30_000;
export const MAX_AUDIO_BYTES = 32 * 1024 * 1024;

export type AudioDecodeOutcome =
    | { readonly ok: true; readonly pcm: Float32Array; readonly audioSec: number }
    | { readonly ok: false; readonly code: "audio-fetch-failed" | "audio-decode-failed"; readonly message: string };

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
        parts.push(String.fromCharCode(...sub));
    }
    return btoa(parts.join(""));
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
}

/**
 * Decode an encoded audio buffer (e.g. AAC-in-MP4 from Bilibili/Douyin) into a 16 kHz mono
 * Float32Array using Web Audio `OfflineAudioContext`.
 * Must execute in a DOM/Window context (offscreen document, background page, or content script).
 */
export async function decodeAudioBufferTo16kMono(
    arrayBuffer: ArrayBuffer
): Promise<{ pcm: Float32Array; audioSec: number }> {
    const OfflineCtx =
        (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext ||
        (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (typeof OfflineCtx !== "function") {
        throw new Error("OfflineAudioContext is unavailable in this context.");
    }

    const probeCtx = new OfflineCtx(1, 1, WHISPER_TARGET_SAMPLE_RATE);
    // Copy before decodeAudioData because Chromium detaches the passed ArrayBuffer.
    const decoded = await probeCtx.decodeAudioData(arrayBuffer.slice(0));
    const audioSec = decoded.duration;
    if (!Number.isFinite(audioSec) || audioSec <= 0) {
        throw new Error("Decoded audio has zero duration.");
    }

    const targetFrames = Math.max(1, Math.ceil(audioSec * WHISPER_TARGET_SAMPLE_RATE));
    const renderCtx = new OfflineCtx(1, targetFrames, WHISPER_TARGET_SAMPLE_RATE);
    const source = renderCtx.createBufferSource();
    source.buffer = decoded;
    source.connect(renderCtx.destination);
    source.start(0);
    const rendered = await renderCtx.startRendering();
    // Clone channel data so ownership is detached cleanly from AudioBuffer for postMessage transfer.
    const pcm = new Float32Array(rendered.getChannelData(0));
    return { pcm, audioSec };
}

export async function fetchAudioArrayBuffer(
    urls: readonly string[],
    options?: {
        signal?: AbortSignal;
        timeoutMs?: number;
        maxBytes?: number;
        fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
    }
): Promise<{ ok: true; buffer: ArrayBuffer; url: string } | { ok: false; message: string }> {
    const fetchImpl = options?.fetchImpl ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    const timeoutMs = options?.timeoutMs ?? DEFAULT_AUDIO_FETCH_TIMEOUT_MS;
    const maxBytes = options?.maxBytes ?? MAX_AUDIO_BYTES;
    const validUrls = urls.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
    if (validUrls.length === 0) {
        return { ok: false, message: "No valid audio URLs provided." };
    }

    let lastError = "Audio fetch failed.";
    for (const url of validUrls) {
        const controller = new AbortController();
        const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
        const onOuterAbort = () => controller.abort();
        options?.signal?.addEventListener("abort", onOuterAbort, { once: true });
        try {
            const resp = await fetchImpl(url, { signal: controller.signal });
            if (!resp.ok) {
                lastError = `HTTP ${resp.status} for audio stream`;
                continue;
            }
            const contentType = (resp.headers?.get?.("content-type") || "").toLowerCase();
            if (contentType.includes("text/html")) {
                lastError = "Unexpected HTML response for audio stream";
                continue;
            }
            const contentLength = Number(resp.headers?.get?.("content-length") || 0);
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                lastError = `Audio stream exceeds size limit (${Math.round(contentLength / (1024 * 1024))} MB)`;
                continue;
            }
            const buffer = await resp.arrayBuffer();
            if (!buffer || buffer.byteLength === 0) {
                lastError = "Empty audio stream response";
                continue;
            }
            if (buffer.byteLength > maxBytes) {
                lastError = `Audio stream exceeds size limit (${Math.round(buffer.byteLength / (1024 * 1024))} MB)`;
                continue;
            }
            return { ok: true, buffer, url };
        } catch (err) {
            if (options?.signal?.aborted) {
                return { ok: false, message: "Audio fetch aborted." };
            }
            lastError = controller.signal.aborted
                ? `Audio fetch timed out after ${timeoutMs}ms`
                : err instanceof Error
                    ? err.message
                    : String(err);
        } finally {
            if (timer !== null) clearTimeout(timer);
            options?.signal?.removeEventListener("abort", onOuterAbort);
        }
    }
    return { ok: false, message: lastError };
}

export async function resolveAudioInputToPcm16k(input: {
    audioUrls?: readonly string[];
    audioBase64?: string;
    signal?: AbortSignal;
}): Promise<AudioDecodeOutcome> {
    let buffer: ArrayBuffer;
    if (typeof input.audioBase64 === "string" && input.audioBase64.length > 0) {
        try {
            buffer = base64ToArrayBuffer(input.audioBase64);
        } catch (err) {
            return {
                ok: false,
                code: "audio-decode-failed",
                message: err instanceof Error ? err.message : String(err),
            };
        }
    } else if (Array.isArray(input.audioUrls) && input.audioUrls.length > 0) {
        const fetched = await fetchAudioArrayBuffer(input.audioUrls, { signal: input.signal });
        if (fetched.ok === false) {
            return { ok: false, code: "audio-fetch-failed", message: fetched.message };
        }
        buffer = fetched.buffer;
    } else {
        return { ok: false, code: "audio-fetch-failed", message: "No audio input provided." };
    }

    try {
        const { pcm, audioSec } = await decodeAudioBufferTo16kMono(buffer);
        return { ok: true, pcm, audioSec };
    } catch (err) {
        return {
            ok: false,
            code: "audio-decode-failed",
            message: err instanceof Error ? err.message : String(err),
        };
    }
}
