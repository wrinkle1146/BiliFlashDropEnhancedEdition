/** @jest-environment jsdom */
import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import ExtensionUpdate from "../src/components/ExtensionUpdate";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const BuildManifest = require("../webpack/webpack.manifest");

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        config: {
            extensionUpdateChannel: "stable",
            extensionUpdateFrequency: "daily",
        },
        local: {
            extensionUpdate: {
                lastCheck: 0,
                status: "success",
                release: {
                    channel: "stable",
                    version: "9.9.9",
                    releaseUrl: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/9.9.9",
                    publishedAt: "2026-12-05T00:00:00Z",
                },
            },
        },
        configLocalListeners: [],
        configSyncListeners: [],
    },
}));

const distManifest = path.resolve(__dirname, "../dist/manifest.json");
let previousManifest: string | null = null;

beforeAll(() => {
    previousManifest = fs.existsSync(distManifest) ? fs.readFileSync(distManifest, "utf8") : null;
});

afterAll(() => {
    if (previousManifest !== null) {
        fs.writeFileSync(distManifest, previousManifest);
    }
});

function readGeneratedManifest(options: { browser: string; store?: boolean }) {
    new BuildManifest({ pretty: true, ...options }).apply();
    return JSON.parse(fs.readFileSync(distManifest, "utf8")) as {
        permissions: string[];
        optional_permissions?: string[];
        host_permissions?: string[];
        action?: { default_title?: string };
        browser_action?: { default_title?: string };
        browser_specific_settings?: {
            gecko?: {
                id?: string;
                strict_min_version?: string;
                data_collection_permissions?: {
                    required?: string[];
                };
            };
            gecko_android?: {
                strict_min_version?: string;
            };
        };
    };
}

test("store manifest matches sideload permissions on Chrome", () => {
    const sideload = readGeneratedManifest({ browser: "chrome", store: false });
    expect(sideload.permissions).toContain("alarms");
    expect(sideload.optional_permissions).toContain("webNavigation");
    expect(sideload.host_permissions).toEqual(["https://*.bilibili.com/*"]);

    const store = readGeneratedManifest({ browser: "chrome", store: true });
    expect(store).toEqual(sideload);
    expect(store.permissions).toContain("alarms");
    expect(store.optional_permissions).toContain("webNavigation");
    expect(store.host_permissions).toEqual(["https://*.bilibili.com/*"]);
    expect(store.action?.default_title).toBe("__MSG_fullName__");
});

test("Firefox store manifest matches sideload permissions and uses the independent Gecko add-on ID", () => {
    const sideload = readGeneratedManifest({ browser: "firefox", store: false });
    const store = readGeneratedManifest({ browser: "firefox", store: true });
    expect(store).toEqual(sideload);
    expect(store.permissions).toContain("alarms");
    expect(store.permissions).not.toContain("https://bsb.prts.cc/*");
    expect(store.permissions).not.toContain("https://bsb.mugendaimewtype.com/*");
    expect(store.browser_action?.default_title).toBe("__MSG_fullName__");
    expect(store.browser_specific_settings?.gecko?.id).toBe("biliflashdrop-ee@wrinkle1146.github.io");
    expect(store.browser_specific_settings?.gecko?.strict_min_version).toBe("140.0");
    expect(store.browser_specific_settings?.gecko?.data_collection_permissions?.required).toEqual(["none"]);
    expect(store.browser_specific_settings?.gecko_android?.strict_min_version).toBe("142.0");
});

test("ExtensionUpdate renders nothing when __STORE_BUILD__ is enabled", async () => {
    const globalScope = globalThis as unknown as {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
        __STORE_BUILD__?: boolean;
        chrome?: unknown;
    };
    globalScope.IS_REACT_ACT_ENVIRONMENT = true;
    globalScope.__STORE_BUILD__ = true;
    globalScope.chrome = {
        i18n: { getMessage: (key: string) => key },
        runtime: { getManifest: () => ({ version: "0.19.0" }), sendMessage: jest.fn() },
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root;
    try {
        await act(async () => {
            root = createRoot(container);
            root.render(React.createElement(ExtensionUpdate, { compact: true }));
        });
        expect(container.innerHTML).toBe("");

        await act(async () => {
            root.render(React.createElement(ExtensionUpdate));
        });
        expect(container.innerHTML).toBe("");
    } finally {
        await act(async () => root?.unmount());
        container.remove();
        delete globalScope.IS_REACT_ACT_ENVIRONMENT;
        delete globalScope.__STORE_BUILD__;
        delete globalScope.chrome;
    }
});
