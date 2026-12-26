/** @jest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import PopupFooter from "../src/popup/PopupFooter";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        config: {
            dontShowNotice: false,
        },
    },
}));

test("PopupFooter links only to current project resources with no retired upstream or donation links", async () => {
    const globalScope = globalThis as unknown as {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
        chrome?: unknown;
    };
    globalScope.IS_REACT_ACT_ENVIRONMENT = true;
    globalScope.chrome = {
        i18n: {
            getMessage: (key: string) => key,
        },
        runtime: {
            sendMessage: jest.fn(),
        },
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root;
    try {
        await act(async () => {
            root = createRoot(container);
            root.render(<PopupFooter copyPageLogs={jest.fn().mockResolvedValue(undefined)} />);
        });

        const hrefs = [...container.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
        expect(hrefs).toEqual([
            "https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition",
            "https://wiki.sponsor.ajay.app/w/Guidelines",
        ]);
        expect(hrefs.some((href) => /bsbsb\.top|hanyd|donate/i.test(href))).toBe(false);
    } finally {
        await act(async () => root?.unmount());
        container.remove();
        delete globalScope.IS_REACT_ACT_ENVIRONMENT;
        delete globalScope.chrome;
    }
});
