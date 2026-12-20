export const DOUYIN_ORIGIN_PATTERN = "https://www.douyin.com/*";
export const DOUYIN_MAIN_SCRIPT_ID = "bsb-douyin-main";
export const DOUYIN_CONTENT_SCRIPT_ID = "bsb-douyin-content";

interface ScriptingApiLike {
    registerContentScripts?: (scripts: Array<Record<string, unknown>>) => Promise<void>;
    unregisterContentScripts?: (filter: { ids?: string[] }) => Promise<void>;
    getRegisteredContentScripts?: (filter?: { ids?: string[] }) => Promise<Array<{ id: string; css?: string[]; js?: string[] }>>;
}

function getScriptingApi(): ScriptingApiLike | null {
    const api = (chrome as unknown as { scripting?: ScriptingApiLike }).scripting;
    return api && typeof api.registerContentScripts === "function" ? api : null;
}

export async function hasDouyinHostPermission(): Promise<boolean> {
    if (typeof chrome === "undefined" || !chrome.permissions?.contains) return false;
    return new Promise((resolve) => {
        chrome.permissions.contains({ origins: [DOUYIN_ORIGIN_PATTERN] }, (granted) => {
            void chrome.runtime?.lastError;
            resolve(Boolean(granted));
        });
    });
}

/**
 * Must be called from a user gesture (e.g., Options checkbox click).
 */
export async function requestDouyinHostPermission(): Promise<boolean> {
    if (typeof chrome === "undefined" || !chrome.permissions?.request) return false;
    return new Promise((resolve) => {
        chrome.permissions.request({ origins: [DOUYIN_ORIGIN_PATTERN], permissions: [] }, (granted) => {
            void chrome.runtime?.lastError;
            resolve(Boolean(granted));
        });
    });
}

export async function revokeDouyinHostPermission(): Promise<boolean> {
    if (typeof chrome === "undefined" || !chrome.permissions?.remove) return false;
    return new Promise((resolve) => {
        chrome.permissions.remove({ origins: [DOUYIN_ORIGIN_PATTERN] }, (removed) => {
            void chrome.runtime?.lastError;
            resolve(Boolean(removed));
        });
    });
}

/**
 * Dynamically register or unregister Douyin MAIN + ISOLATED content scripts via
 * `chrome.scripting.registerContentScripts` so zero manifest changes are needed.
 */
export async function syncDouyinContentScripts(enabled: boolean): Promise<{ ok: boolean; reason?: string }> {
    const scripting = getScriptingApi();
    if (!scripting) {
        return { ok: false, reason: "scripting-api-unavailable" };
    }

    const ids = [DOUYIN_MAIN_SCRIPT_ID, DOUYIN_CONTENT_SCRIPT_ID];
    let existing: Array<{ id: string; css?: string[]; js?: string[] }> = [];
    try {
        existing = (await scripting.getRegisteredContentScripts?.({ ids })) ?? [];
    } catch {
        existing = [];
    }

    if (!enabled) {
        if (existing.length > 0) {
            try {
                await scripting.unregisterContentScripts?.({ ids: existing.map((s) => s.id) });
            } catch {
                // Ignore if already unregistered.
            }
        }
        return { ok: true };
    }

    const granted = await hasDouyinHostPermission();
    if (!granted) {
        if (existing.length > 0) {
            try {
                await scripting.unregisterContentScripts?.({ ids: existing.map((s) => s.id) });
            } catch {
                // Ignore cleanup failure.
            }
        }
        return { ok: false, reason: "permission-not-granted" };
    }

    // Idempotent guard: skip unregister/register churn on MV3 SW wakeups when already aligned.
    const mainScript = existing.find((s) => s.id === DOUYIN_MAIN_SCRIPT_ID);
    const contentScript = existing.find((s) => s.id === DOUYIN_CONTENT_SCRIPT_ID);
    const alreadyAligned =
        Boolean(mainScript?.js?.includes("js/document-douyin.js")) &&
        Boolean(contentScript?.js?.includes("js/content-douyin.js")) &&
        Boolean(contentScript?.css?.includes("content.css"));
    if (alreadyAligned) {
        return { ok: true };
    }

    if (existing.length > 0) {
        try {
            await scripting.unregisterContentScripts?.({ ids: existing.map((s) => s.id) });
        } catch {
            // Ignore if not previously registered.
        }
    }

    try {
        await scripting.registerContentScripts!([
            {
                id: DOUYIN_MAIN_SCRIPT_ID,
                matches: [DOUYIN_ORIGIN_PATTERN],
                js: ["js/document-douyin.js"],
                runAt: "document_start",
                world: "MAIN",
                persistAcrossSessions: true,
            },
            {
                id: DOUYIN_CONTENT_SCRIPT_ID,
                matches: [DOUYIN_ORIGIN_PATTERN],
                css: ["content.css"],
                js: ["js/content-douyin.js"],
                runAt: "document_idle",
                world: "ISOLATED",
                persistAcrossSessions: true,
            },
        ]);
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
        };
    }
}
