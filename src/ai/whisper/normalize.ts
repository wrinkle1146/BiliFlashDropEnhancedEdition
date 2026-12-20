import type { SubtitleCue } from "../types";

export interface RawWhisperChunk {
    readonly text?: string | null;
    readonly timestamp?: readonly [number | null | undefined, number | null | undefined] | null;
}

const PUNCT_SPLIT_RE = /(?<=[，。？！,.?!；;])/;

/**
 * Convert raw `@huggingface/transformers` Whisper timestamped chunks into clean `SubtitleCue[]`
 * suitable for mmBERT token classification.
 *
 * Long chunks (>10s) are split at sentence punctuation (weighted by character length) or,
 * when unpunctuated, split into ~8s segments so mmBERT sees sentence-scale cues instead of
 * one giant 25–30s span.
 */
export function normalizeWhisperChunks(
    chunks: readonly RawWhisperChunk[] | null | undefined,
    audioDurationSec?: number
): SubtitleCue[] {
    const cues: SubtitleCue[] = [];
    const list = Array.isArray(chunks) ? chunks : [];
    const duration =
        typeof audioDurationSec === "number" && Number.isFinite(audioDurationSec) && audioDurationSec > 0
            ? audioDurationSec
            : undefined;

    for (const ch of list) {
        const txt = String(ch?.text ?? "").trim();
        if (!txt) continue;

        let st = Array.isArray(ch.timestamp) ? ch.timestamp[0] : null;
        let en = Array.isArray(ch.timestamp) ? ch.timestamp[1] : null;

        if (st == null || !Number.isFinite(st)) {
            st = cues.length > 0 ? cues[cues.length - 1].to : 0;
        }
        if (en == null || !Number.isFinite(en)) {
            en = duration !== undefined && duration > st ? duration : st + 1;
        }
        if (en <= st) {
            en = st + 0.1;
        }
        if (en - st > 15.0 && txt.length <= 15) {
            st = Math.max(st, en - 4.0);
        }

        if (en - st > 10.0) {
            const parts = txt
                .split(PUNCT_SPLIT_RE)
                .map((p) => p.trim())
                .filter(Boolean);
            if (parts.length > 1) {
                const totalChars = parts.reduce((sum, p) => sum + p.length, 0);
                let cur = st;
                for (let i = 0; i < parts.length; i++) {
                    const part = parts[i];
                    const durPart = (en - st) * (part.length / Math.max(1, totalChars));
                    const next = i === parts.length - 1 ? en : cur + durPart;
                    cues.push({
                        from: Number(cur.toFixed(3)),
                        to: Number(next.toFixed(3)),
                        text: part,
                    });
                    cur = next;
                }
                continue;
            }

            const pieceCount = Math.max(2, Math.ceil((en - st) / 8));
            const pieceLen = Math.ceil(txt.length / pieceCount);
            const durPiece = (en - st) / pieceCount;
            for (let i = 0; i < pieceCount; i++) {
                const sub = txt.slice(i * pieceLen, (i + 1) * pieceLen).trim();
                if (!sub) continue;
                const pSt = st + i * durPiece;
                const pEn = i === pieceCount - 1 ? en : pSt + durPiece;
                cues.push({
                    from: Number(pSt.toFixed(3)),
                    to: Number(pEn.toFixed(3)),
                    text: sub,
                });
            }
            continue;
        }

        cues.push({
            from: Number(st.toFixed(3)),
            to: Number(en.toFixed(3)),
            text: txt,
        });
    }

    return cues;
}
