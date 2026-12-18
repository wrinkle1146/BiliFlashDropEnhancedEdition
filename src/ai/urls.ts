import {
    ConcreteLocalAiModelHost,
    LocalAiModelHost,
    ModelSourceConfig,
} from "./types";

/**
 * Canonical Cache Storage URL prefix (RFC 2606 `.invalid` TLD — never fetched directly).
 * Both the Options downloader/local-uploader and the offscreen worker resolve cache lookups
 * against this canonical key so switching mirrors or importing locally shares one cache.
 */
export const CANONICAL_MODEL_HOST = "https://model-cache.bsb.invalid/";
export const CANONICAL_REVISION = "main";

export const HUGGINGFACE_HOST = "https://huggingface.co/";
export const HF_MIRROR_HOST = "https://hf-mirror.com/";

export const MODEL_HOST_OPTIONS: readonly LocalAiModelHost[] = [
    "auto",
    "hf-mirror",
    "huggingface",
    "custom",
];

export function normalizeModelHost(host: unknown): LocalAiModelHost {
    if (typeof host === "string" && MODEL_HOST_OPTIONS.includes(host as LocalAiModelHost)) {
        return host as LocalAiModelHost;
    }
    return "auto";
}

export function isValidMirrorUrl(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    if (!/^https?:\/\//i.test(trimmed)) return false;
    try {
        const url = new URL(trimmed);
        return url.username === "" && url.password === "" && url.search === "" && url.hash === "";
    } catch {
        return false;
    }
}

export function isSafePathSegment(segment: string): boolean {
    const trimmed = segment.trim();
    return (
        trimmed.length > 0 &&
        trimmed !== "." &&
        !trimmed.includes("..") &&
        !trimmed.includes("/") &&
        !trimmed.includes("\\")
    );
}

export function isSafeRepoPath(file: string): boolean {
    return (
        file.length > 0 &&
        !file.includes("\\") &&
        file.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..")
    );
}

export function canonicalModelUrl(repo: string, file: string): string {
    if (!isSafeRepoPath(file)) {
        throw new Error(`Unsafe model file path: ${JSON.stringify(file)}`);
    }
    return `${CANONICAL_MODEL_HOST}${repo}/resolve/${CANONICAL_REVISION}/${file}`;
}

export function canonicalRepoPrefix(repo: string): string {
    return `${CANONICAL_MODEL_HOST}${repo}/resolve/${CANONICAL_REVISION}/`;
}

export interface ParsedCanonicalUrl {
    readonly repo: string;
    readonly revision: string;
    readonly file: string;
}

export function parseCanonicalModelUrl(url: string): ParsedCanonicalUrl | null {
    if (!url.startsWith(CANONICAL_MODEL_HOST)) return null;
    const rest = url.slice(CANONICAL_MODEL_HOST.length);
    const marker = "/resolve/";
    const at = rest.indexOf(marker);
    if (at <= 0) return null;
    const repo = rest.slice(0, at);
    const tail = rest.slice(at + marker.length);
    const slash = tail.indexOf("/");
    if (slash <= 0) return null;
    const revision = tail.slice(0, slash);
    const file = tail.slice(slash + 1);
    if (!revision || !file) return null;
    return { repo, revision, file };
}

export function normalizeCustomBaseUrl(raw: string | undefined): string {
    const base = (raw ?? "").trim().replace(/\/+$/, "");
    if (!isValidMirrorUrl(base)) {
        throw new Error("Custom model mirror URL must be a valid http(s) URL without query or credentials.");
    }
    return base;
}

/**
 * Resolve a canonical Cache Storage URL into one or more concrete fetch URLs.
 * For `custom` with `auto` layout, returns `[flatUrl, hfStyleUrl]` so a user can point
 * directly at either `python3 -m http.server -d export` OR an HF-compatible mirror.
 */
export function resolveFetchCandidates(
    canonicalUrl: string,
    source: ModelSourceConfig
): string[] {
    const parsed = parseCanonicalModelUrl(canonicalUrl);
    if (!parsed) return [canonicalUrl];

    switch (source.host) {
        case "huggingface":
            return [`${HUGGINGFACE_HOST}${parsed.repo}/resolve/${CANONICAL_REVISION}/${parsed.file}`];
        case "hf-mirror":
            return [`${HF_MIRROR_HOST}${parsed.repo}/resolve/${CANONICAL_REVISION}/${parsed.file}`];
        case "custom": {
            const base = normalizeCustomBaseUrl(source.customHostUrl);
            const rev = source.revision?.trim() || CANONICAL_REVISION;
            if (!isSafePathSegment(rev)) {
                throw new Error(`Unsafe custom revision: ${JSON.stringify(rev)}`);
            }
            const flatUrl = `${base}/${parsed.file}`;
            const hfUrl = `${base}/${parsed.repo}/resolve/${rev}/${parsed.file}`;
            if (source.customLayout === "flat") return [flatUrl];
            if (source.customLayout === "hf") return [hfUrl];
            return [flatUrl, hfUrl];
        }
    }
}

export function resolveHostChain(
    host: LocalAiModelHost,
    customHostUrl?: string
): ModelSourceConfig[] {
    const normalized = normalizeModelHost(host);
    if (normalized === "auto") {
        // Bilibili users are predominantly in mainland China: try HF-Mirror -> HuggingFace.
        return [
            { host: "hf-mirror" },
            { host: "huggingface" },
        ];
    }
    if (normalized === "custom") {
        return [{ host: "custom", customHostUrl, customLayout: "auto" }];
    }
    return [{ host: normalized as ConcreteLocalAiModelHost }];
}
