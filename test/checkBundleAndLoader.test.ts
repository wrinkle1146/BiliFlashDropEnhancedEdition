/** @jest-environment node */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { checkBundle } = require("../scripts/check-bundle");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const stripCdnLoader = require("../webpack/stripCdnLoader");

function makeDist(browser: "chrome" | "firefox" | "safari"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bsb-check-${browser}-`));
    fs.mkdirSync(path.join(dir, "js"), { recursive: true });
    fs.mkdirSync(path.join(dir, "ort"), { recursive: true });

    fs.writeFileSync(path.join(dir, "ort/ort-wasm-simd-threaded.asyncify.mjs"), "export {};");
    fs.writeFileSync(path.join(dir, "ort/ort-wasm-simd-threaded.asyncify.wasm"), "wasm");
    fs.writeFileSync(path.join(dir, "js/background.js"), "console.log('bg');");
    fs.writeFileSync(path.join(dir, "js/content.js"), "console.log('content');");
    fs.writeFileSync(
        path.join(dir, "js/aiInferenceWorker.js"),
        '["chrome-extension:","moz-extension:","safari-web-extension:"].includes(location.protocol);'
    );

    if (browser === "chrome") {
        fs.writeFileSync(path.join(dir, "offscreen.html"), "<html></html>");
        fs.writeFileSync(path.join(dir, "js/offscreen.js"), "console.log('offscreen');");
        fs.writeFileSync(
            path.join(dir, "manifest.json"),
            JSON.stringify({
                manifest_version: 3,
                permissions: ["storage", "offscreen"],
                content_security_policy: {
                    extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
                },
                cross_origin_opener_policy: {
                    value: "same-origin",
                },
                cross_origin_embedder_policy: {
                    value: "credentialless",
                },
            })
        );
    } else {
        fs.writeFileSync(
            path.join(dir, "manifest.json"),
            JSON.stringify({
                manifest_version: 2,
                permissions: ["storage"],
                content_security_policy: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
            })
        );
    }
    return dir;
}

describe("check-bundle & stripCdnLoader", () => {
    test("stripCdnLoader injects all three extension protocols and strips CDN URLs", () => {
        const sample = `
const wasmPathPrefix = \`https://cdn.jsdelivr.net/npm/onnxruntime-web@\${v}/dist/\`;
const isChrome = typeof chrome !== "undefined" && typeof chrome.runtime !== "undefined" && typeof chrome.runtime.id === "string";
`;
        const out = stripCdnLoader.call({ resourcePath: "transformers.web.js" }, sample);
        expect(out).not.toContain("cdn.jsdelivr.net");
        expect(out).toContain("chrome-extension:");
        expect(out).toContain("moz-extension:");
        expect(out).toContain("safari-web-extension:");
    });

    test("checkBundle passes valid layouts and rejects violations", () => {
        for (const browser of ["chrome", "firefox", "safari"] as const) {
            const dir = makeDist(browser);
            try {
                expect(checkBundle(dir, browser).ok).toBe(true);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }

        const ffBad = makeDist("firefox");
        try {
            fs.writeFileSync(path.join(ffBad, "offscreen.html"), "stale");
            fs.writeFileSync(path.join(ffBad, "js/background.js"), "const x = 'onnxruntime';");
            const res = checkBundle(ffBad, "firefox");
            expect(res.ok).toBe(false);
            expect(res.violations.some((v: string) => v.includes("offscreen.html"))).toBe(true);
            expect(res.violations.some((v: string) => v.includes("onnxruntime"))).toBe(true);
        } finally {
            fs.rmSync(ffBad, { recursive: true, force: true });
        }

        const safBad = makeDist("safari");
        try {
            fs.writeFileSync(
                path.join(safBad, "manifest.json"),
                JSON.stringify({
                    manifest_version: 2,
                    permissions: ["storage"],
                    content_security_policy: "script-src 'self' 'unsafe-eval'; object-src 'self'",
                })
            );
            const res = checkBundle(safBad, "safari");
            expect(res.ok).toBe(false);
            expect(res.violations.some((v: string) => v.includes("wasm-unsafe-eval"))).toBe(true);
            expect(res.violations.some((v: string) => v.includes("unsafe-eval"))).toBe(true);
        } finally {
            fs.rmSync(safBad, { recursive: true, force: true });
        }

        const chromeNoCoop = makeDist("chrome");
        try {
            fs.writeFileSync(
                path.join(chromeNoCoop, "manifest.json"),
                JSON.stringify({
                    manifest_version: 3,
                    permissions: ["storage", "offscreen"],
                    content_security_policy: {
                        extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
                    },
                })
            );
            const res = checkBundle(chromeNoCoop, "chrome");
            expect(res.ok).toBe(false);
            expect(res.violations.some((v: string) => v.includes("cross_origin_opener_policy"))).toBe(true);
            expect(res.violations.some((v: string) => v.includes("cross_origin_embedder_policy"))).toBe(true);
        } finally {
            fs.rmSync(chromeNoCoop, { recursive: true, force: true });
        }
    });
});
