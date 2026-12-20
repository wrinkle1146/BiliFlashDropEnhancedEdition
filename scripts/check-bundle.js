/* eslint-disable @typescript-eslint/no-var-requires */
/**
 * Post-build compliance guard:
 * 1. Fails if any JS/HTML/CSS/JSON file in dist/ references cdn.jsdelivr.net or unpkg.com,
 *    or if any bundle in dist/js/ contains dynamic import("http...").
 * 2. Validates Local AI bundle artifacts, CSP, protocol guards, size limits, and
 *    host isolation (`offscreen` vs `inline-worker`) per target browser.
 */
const fs = require("fs");
const path = require("path");

const FORBIDDEN_URLS = ["cdn.jsdelivr.net", "unpkg.com"];
const TEXT_EXTS = new Set([".js", ".mjs", ".html", ".css", ".json"]);
const FIREFOX_MAX_BYTES = 45 * 1024 * 1024;

const TARGET_INFO = {
    chrome: { host: "offscreen", protocol: "chrome-extension:", coopCoep: true },
    chromium: { host: "offscreen", protocol: "chrome-extension:", coopCoep: true },
    edge: { host: "offscreen", protocol: "chrome-extension:", coopCoep: true },
    firefox: { host: "inline-worker", protocol: "moz-extension:", coopCoep: false },
    safari: { host: "inline-worker", protocol: "safari-web-extension:", coopCoep: false },
};

function walk(dir, results = []) {
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, results);
        else results.push(full);
    }
    return results;
}

function getManifestCsp(manifest) {
    if (!manifest || !manifest.content_security_policy) return "";
    if (typeof manifest.content_security_policy === "string") {
        return manifest.content_security_policy;
    }
    if (typeof manifest.content_security_policy === "object") {
        return String(manifest.content_security_policy.extension_pages || "");
    }
    return "";
}

function checkBundle(distDir, browserRaw = "chrome") {
    const browser = String(browserRaw || "chrome").toLowerCase();
    const files = walk(distDir);
    if (files.length === 0) {
        return { ok: false, browser, filesCount: 0, violations: ["dist/ is empty. Run build first."] };
    }

    const violations = [];
    let totalBytes = 0;

    for (const file of files) {
        totalBytes += fs.statSync(file).size;
        const ext = path.extname(file).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        const rel = path.relative(distDir, file).replace(/\\/g, "/");
        const content = fs.readFileSync(file, "utf8");
        for (const forbidden of FORBIDDEN_URLS) {
            if (content.includes(forbidden)) {
                violations.push(`${rel} contains forbidden CDN reference "${forbidden}"`);
            }
        }
        if (rel.startsWith("js/") && ext === ".js" && /import\(\s*["']https?:/i.test(content)) {
            violations.push(`${rel} contains forbidden remote dynamic import("http...")`);
        }
    }

    const target = TARGET_INFO[browser] || null;
    const ortDir = path.join(distDir, "ort");
    const hasOrtDir = fs.existsSync(ortDir);
    const hasOffscreenHtml = fs.existsSync(path.join(distDir, "offscreen.html"));
    const hasOffscreenJs = fs.existsSync(path.join(distDir, "js/offscreen.js"));
    const manifestPath = path.join(distDir, "manifest.json");
    const manifest = fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        : null;
    const permissions = Array.isArray(manifest?.permissions) ? manifest.permissions : [];

    if (target) {
        if (!hasOrtDir) {
            violations.push(`${browser} build is missing dist/ort/`);
        } else {
            const ortMjs = path.join(ortDir, "ort-wasm-simd-threaded.asyncify.mjs");
            const ortWasm = path.join(ortDir, "ort-wasm-simd-threaded.asyncify.wasm");
            if (!fs.existsSync(ortMjs) || !fs.existsSync(ortWasm)) {
                violations.push(`${browser} build is missing bundled ORT asyncify WASM runtime files in dist/ort/`);
            }
            for (const entry of fs.readdirSync(ortDir)) {
                if (entry.includes("jspi") || entry.includes("jsep")) {
                    violations.push(`${browser} dist/ort/ must not include unused variant "${entry}"`);
                }
            }
        }

        const workerBundle = path.join(distDir, "js/aiInferenceWorker.js");
        if (!fs.existsSync(workerBundle)) {
            violations.push(`${browser} build is missing dist/js/aiInferenceWorker.js`);
        } else {
            const workerJs = fs.readFileSync(workerBundle, "utf8");
            if (!workerJs.includes(target.protocol)) {
                violations.push(
                    `dist/js/aiInferenceWorker.js is missing the stripCdnLoader ${target.protocol} guard (prevents blob: CSP violations)`
                );
            }
        }

        if (target.host === "offscreen") {
            if (!hasOffscreenHtml || !hasOffscreenJs) {
                violations.push(`${browser} build is missing dist/offscreen.html or dist/js/offscreen.js`);
            }
            if (!permissions.includes("offscreen")) {
                violations.push(`${browser} manifest.json is missing "offscreen" permission`);
            }
        } else {
            if (hasOffscreenHtml || hasOffscreenJs) {
                violations.push(`${browser} build must not include dist/offscreen.html or dist/js/offscreen.js`);
            }
            if (permissions.includes("offscreen")) {
                violations.push(`${browser} manifest.json must not declare "offscreen" permission`);
            }
        }

        if (target.coopCoep) {
            if (manifest?.cross_origin_opener_policy?.value !== "same-origin") {
                violations.push(`${browser} manifest.json must declare cross_origin_opener_policy "same-origin" for multi-threaded WASM`);
            }
            if (manifest?.cross_origin_embedder_policy?.value !== "credentialless") {
                violations.push(`${browser} manifest.json must declare cross_origin_embedder_policy "credentialless" for multi-threaded WASM`);
            }
        }

        const csp = getManifestCsp(manifest);
        if (!csp.includes("'wasm-unsafe-eval'")) {
            violations.push(`${browser} manifest.json CSP must include 'wasm-unsafe-eval'`);
        }
        if (/(?<![\w-])'?unsafe-eval'?/i.test(csp)) {
            violations.push(`${browser} manifest.json CSP must not allow bare 'unsafe-eval'`);
        }
        if (/https?:/i.test(csp)) {
            violations.push(`${browser} manifest.json CSP must not reference remote http/https origins`);
        }

        if (browser === "firefox" && totalBytes >= FIREFOX_MAX_BYTES) {
            violations.push(
                `firefox dist/ size (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) exceeds 45 MB limit`
            );
        }

        for (const entryName of ["js/background.js", "js/content.js", "js/content-douyin.js", "js/document-douyin.js"]) {
            const entryPath = path.join(distDir, entryName);
            if (fs.existsSync(entryPath) && fs.readFileSync(entryPath, "utf8").includes("onnxruntime")) {
                violations.push(`${entryName} must not bundle onnxruntime`);
            }
        }
    } else {
        if (hasOrtDir || hasOffscreenHtml || hasOffscreenJs) {
            violations.push(`${browser} build must not include dist/ort/, dist/offscreen.html, or dist/js/offscreen.js`);
        }
    }

    return { ok: violations.length === 0, browser, filesCount: files.length, totalBytes, violations };
}

if (require.main === module) {
    const distDir = path.resolve(__dirname, "../dist");
    const browserArg = process.argv.find((a) => a.startsWith("--browser="));
    const browser = browserArg ? browserArg.split("=")[1].toLowerCase() : "chrome";
    const result = checkBundle(distDir, browser);
    if (!result.ok) {
        console.error("check-bundle FAILED:");
        for (const v of result.violations) console.error("  - " + v);
        process.exit(1);
    }
    const mb = (result.totalBytes / (1024 * 1024)).toFixed(1);
    console.log(`check-bundle OK (${result.browser}, ${result.filesCount} files scanned, ${mb} MB, 0 violations).`);
}

module.exports = { checkBundle, FIREFOX_MAX_BYTES };
