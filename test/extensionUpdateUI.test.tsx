/** @jest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import Config from "../src/config";
import ExtensionUpdate from "../src/components/ExtensionUpdate";

jest.mock("../src/config", () => ({ __esModule: true, default: {
    config: { extensionUpdateChannel: "stable", extensionUpdateFrequency: "daily" },
    local: {}, configLocalListeners: [], configSyncListeners: [],
} }));
const sendMessage = jest.fn();

const release = { channel: "stable" as const, version: "0.19.0", releaseUrl: "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases/tag/0.19.0", publishedAt: "2026-12-05T00:00:00Z" };
let host: HTMLDivElement;
let root: Root;
let version: string;
beforeEach(() => {
    version = "0.18.0";
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, chrome: {
        runtime: { getManifest: () => ({ version }), sendMessage }, i18n: { getMessage: (key: string) => key },
    } });
    Config.local.extensionUpdate = { lastCheck: 0, status: "never", release: null };
    Config.config.extensionUpdateFrequency = "daily";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    sendMessage.mockReset();
});
afterEach(() => {
    act(() => root.unmount());
    host.remove();
    expect(Config.configLocalListeners).toHaveLength(0);
    expect(Config.configSyncListeners).toHaveLength(0);
});

it("renders localized defaults and persists a changed frequency", () => {
    act(() => root.render(<ExtensionUpdate />));
    expect(host.textContent).toContain("extensionUpdateNever");
    expect(host.querySelector<HTMLSelectElement>("#extension-update-channel")!.value).toBe("stable");
    const select = host.querySelector<HTMLSelectElement>("#extension-update-frequency")!;
    expect(select.value).toBe("daily");
    act(() => { select.value = "monthly"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(Config.config.extensionUpdateFrequency).toBe("monthly");
});

it("shows manual request progress, then a validated download link and cached failure status", async () => {
    let finish: (value: unknown) => void;
    sendMessage.mockImplementation((_message, callback) => { finish = callback; });
    act(() => root.render(<ExtensionUpdate />));
    const button = host.querySelector<HTMLButtonElement>("#extension-update-check")!;
    act(() => button.click());
    expect(button.disabled).toBe(true);
    expect(host.querySelector("#extension-update-status")!.textContent).toBe("extensionUpdateChecking");
    expect(sendMessage).toHaveBeenCalledWith({ message: "checkExtensionUpdate" }, expect.any(Function));
    await act(async () => {
        Config.local.extensionUpdate = { lastCheck: Date.now(), status: "success", release };
        Config.configLocalListeners.forEach(listener => listener({ extensionUpdate: {} }));
        finish!({ status: "success" });
    });
    expect(button.disabled).toBe(false);
    expect(host.querySelector("#extension-update-download")!.getAttribute("href")).toBe(release.releaseUrl);
    act(() => {
        Config.local.extensionUpdate = { ...Config.local.extensionUpdate, status: "failed" };
        Config.configLocalListeners.forEach(listener => listener({ extensionUpdate: {} }));
    });
    expect(host.querySelector("#extension-update-status")!.textContent).toBe("extensionUpdateFailed");
    expect(host.querySelector("#extension-update-download")).not.toBeNull();
});

it("reports a failed background connection and allows another manual attempt", async () => {
    sendMessage.mockImplementation((_message, callback) => {
        Object.assign(chrome.runtime, { lastError: { message: "closed" } });
        callback(undefined);
        Object.assign(chrome.runtime, { lastError: undefined });
    });
    act(() => root.render(<ExtensionUpdate />));
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.querySelector("#extension-update-status")!.textContent).toBe("extensionUpdateFailed");
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
});

it("reports a background failure even when no storage state could be written", async () => {
    sendMessage.mockImplementation((_message, callback) => callback({ status: "failed" }));
    act(() => root.render(<ExtensionUpdate />));
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.querySelector("#extension-update-status")!.textContent).toBe("extensionUpdateFailed");
    expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
});

it("updates the compact popup from storage and hides its old notification after upgrade", () => {
    act(() => root.render(<ExtensionUpdate compact />));
    expect(host.textContent).toBe("");
    act(() => {
        Config.local.extensionUpdate = { lastCheck: Date.now(), status: "success", release };
        Config.configLocalListeners.forEach(listener => listener({ extensionUpdate: {} }));
    });
    expect(host.textContent).toContain("extensionUpdateAvailable");
    expect(host.textContent).toContain("0.19.0");
    version = "0.19.0.0";
    act(() => root.render(<ExtensionUpdate compact />));
    expect(host.textContent).toBe("");
});
