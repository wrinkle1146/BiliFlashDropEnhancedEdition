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
export const MODELSCOPE_HOST = "https://modelscope.cn/models/";
export const MODELSCOPE_REVISION = "master";

export type WhisperModelHost = "auto" | "modelscope" | "hf-mirror" | "huggingface" | "custom";
export type AnyModelHost = LocalAiModelHost | WhisperModelHost;
export type ConcreteAnyModelHost = Exclude<AnyModelHost, "auto">;

export interface MirrorSourceConfig {
    readonly host: ConcreteAnyModelHost;
    readonly customHostUrl?: string;
    readonly revision?: string;
    readonly repoOverride?: string;
    /** "flat" fetches `{base}/{file}`, "hf" fetches `{base}/{repo}/resolve/{rev}/{file}`. */
    readonly customLayout?: "auto" | "flat" | "hf";
}

export const MODEL_HOST_OPTIONS: readonly LocalAiModelHost[] = [
    "auto",
    "hf-mirror",
    "huggingface",
    "custom",
];

export const WHISPER_MODEL_HOST_OPTIONS: readonly WhisperModelHost[] = [
    "auto",
    "modelscope",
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

export function normalizeWhisperModelHost(host: unknown): WhisperModelHost {
    if (typeof host === "string" && WHISPER_MODEL_HOST_OPTIONS.includes(host as WhisperModelHost)) {
        return host as WhisperModelHost;
    }
    return "auto";
}

/**
 * Resolve the ModelScope repository path for a canonical HF repo ID.
 * - Empty `namespaceOrRepo` -> keeps original `canonicalRepo` (e.g. `onnx-community/whisper-base`).
 * - Full repo (`owner/repo`) -> used directly.
 * - Bare namespace (`owner`) -> maps to `owner/{shortName}` (e.g. `wrinkle1146/whisper-base`).
 */
export function resolveModelScopeRepo(canonicalRepo: string, namespaceOrRepo?: string): string {
    const trimmed = (namespaceOrRepo ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (!trimmed) return canonicalRepo;
    if (trimmed.includes("/")) return trimmed;
    const shortName = canonicalRepo.split("/").pop() || canonicalRepo;
    return `${trimmed}/${shortName}`;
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
 * Supports HuggingFace, HF-Mirror, ModelScope (with optional `repoOverride`), and custom
 * HTTP mirrors (`flat`, `hf`, or `auto` layout probing both).
 */
export function resolveFetchCandidates(
    canonicalUrl: string,
    source: ModelSourceConfig | MirrorSourceConfig
): string[] {
    const parsed = parseCanonicalModelUrl(canonicalUrl);
    if (!parsed) return [canonicalUrl];
    const targetRepo = ("repoOverride" in source && source.repoOverride?.trim()) || parsed.repo;

    switch (source.host) {
        case "huggingface":
            return [`${HUGGINGFACE_HOST}${targetRepo}/resolve/${CANONICAL_REVISION}/${parsed.file}`];
        case "hf-mirror":
            return [`${HF_MIRROR_HOST}${targetRepo}/resolve/${CANONICAL_REVISION}/${parsed.file}`];
        case "modelscope": {
            const rev = source.revision?.trim() || MODELSCOPE_REVISION;
            if (!isSafePathSegment(rev)) {
                throw new Error(`Unsafe ModelScope revision: ${JSON.stringify(rev)}`);
            }
            return [`${MODELSCOPE_HOST}${targetRepo}/resolve/${rev}/${parsed.file}`];
        }
        case "custom": {
            const base = normalizeCustomBaseUrl(source.customHostUrl);
            const rev = source.revision?.trim() || CANONICAL_REVISION;
            if (!isSafePathSegment(rev)) {
                throw new Error(`Unsafe custom revision: ${JSON.stringify(rev)}`);
            }
            const flatUrl = `${base}/${parsed.file}`;
            const hfUrl = `${base}/${targetRepo}/resolve/${rev}/${parsed.file}`;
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

/**
 * Resolve mirror fallback chain for Whisper weights.
 * - When `host === "auto"` and a ModelScope namespace/repo is configured, tries ModelScope first,
 *   then HF-Mirror -> HuggingFace.
 * - When `host === "modelscope"`, uses ModelScope directly with `resolveModelScopeRepo(...)`.
 */
export function resolveWhisperHostChain(params: {
    host: WhisperModelHost;
    canonicalRepo: string;
    modelScopeRepo?: string;
    customHostUrl?: string;
}): MirrorSourceConfig[] {
    const normalized = normalizeWhisperModelHost(params.host);
    const msRepo = resolveModelScopeRepo(params.canonicalRepo, params.modelScopeRepo);
    const hasCustomMsRepo = Boolean((params.modelScopeRepo ?? "").trim());

    if (normalized === "auto") {
        if (hasCustomMsRepo) {
            return [
                { host: "modelscope", repoOverride: msRepo },
                { host: "hf-mirror" },
                { host: "huggingface" },
            ];
        }
        return [
            { host: "hf-mirror" },
            { host: "huggingface" },
        ];
    }
    if (normalized === "modelscope") {
        return [{ host: "modelscope", repoOverride: msRepo }];
    }
    if (normalized === "custom") {
        return [{ host: "custom", customHostUrl: params.customHostUrl, customLayout: "auto" }];
    }
    return [{ host: normalized }];
}
