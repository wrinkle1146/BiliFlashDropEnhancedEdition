import * as React from "react";
import { createRoot } from "react-dom/client";

import CompileConfig from "../config.json";
import Config from "./config";
import {
    normalizeServerAddress,
    SERVER_ROUTER_STORAGE_KEY,
} from "./config/serverConfig";

import {
    getEffectiveServers, getOfficialServers, getServerMetadata, promoteMirrorToPrimary,
    setPrimaryServer, addServer as addConfiguredServer, removeServer, resetServerList, applyImportedServers,
} from "./config/serverPreferences";
import {
    COMMUNITY_SERVER_CONFIG_URL,
    isServerConfigUrl,
    parseServerImportText,
    ParsedServerImport,
    ServerNodeMetadata,
    ServerNodeMode,
    SERVER_IMPORT_MAX_BYTES,
    SERVER_IMPORT_TIMEOUT_MS,
} from "./config/serverImport";

import { getServerKind, SERVER_KIND_MESSAGE } from "./config/officialServers";

// Make the config public for debugging purposes
window.SB = Config;

import ExtensionUpdate from "./components/ExtensionUpdate";
import KeybindComponent from "./components/options/KeybindComponent";
import { StorageChangesObject } from "./config/config";
import { CategoryChooser, DynamicSponsorChooser } from "./render/CategoryChooser";
import DynamicSponsorRegexManager from "./render/DynamicSponsorRegexManager";
import { setMessageNotice, showMessage } from "./render/MessageNotice";
import UnsubmittedVideos from "./render/UnsubmittedVideos";
import WhitelistManager from "./render/WhitelistManager";
import UploaderSkipRules from "./render/UploaderSkipRules";
import { asyncRequestToServer } from "./requests/requests";
import { readResponseText } from "./requests/readResponseText";
import type { ServerAddressCheckResult, ServerRouterStatus } from "./requests/serverRouter";
import { CacheStats } from "./types";
import { waitFor } from "./utils/";
import { getHash } from "./utils/hash";
import { localizeHtmlPage } from "./utils/setup";
import { applyLanguageSetting, initI18n, normalizeLanguageSetting } from "./utils/i18n";
import { applyFadeOut, clamp01 } from "./utils/soundFade";

import { refreshNoticeAppearance, setupNoticeAppearance } from "./options/noticeAppearance";
import { mountRulesPage } from "./options/rules/RulesPage";
import { setupSyncStorageWarning } from "./options/syncStorageWarning";
import { setupWebDavBackup } from "./options/webdavBackup";
import { omitCloudBackupSecrets } from "./backup/webdav";
import { PURIFY_CONFIG_KEYS, PurifyConfigKey, RECOMMENDED_PURIFY_CONFIG_KEYS } from "./config/purifyKeys";
import { requestServerPermissions } from "./options/serverPermissions";
import { mountLocalAiSettings } from "./options/localAi/LocalAiSettings";

let embed = false;

const categoryChoosers: CategoryChooser[] = [];
const unsubmittedVideos: UnsubmittedVideos[] = [];
const whitelistManagers: WhitelistManager[] = [];
const dependentOptionTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
const dynamicSponsorRegexManagers: DynamicSponsorRegexManager[] = [];
const uploaderSkipRulesEditors: UploaderSkipRules[] = [];

window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    for (const editor of uploaderSkipRulesEditors.splice(0)) editor.destroy();
});

if (document.readyState === "complete") {
    init();
} else {
    document.addEventListener("DOMContentLoaded", init);
}

async function init() {
    await waitFor(() => Config.config !== null, 5000, 10);

    await Config.ready;
    await initI18n();
    localizeHtmlPage();
    createRoot(document.getElementById("extension-update-settings")).render(React.createElement(ExtensionUpdate));

    // setup message component
    void setMessageNotice(Config.config.darkMode);

    // Redirect retired #skip-rules links to the behavior tab.
    if (location.hash === "#skip-rules") {
        const url = new URL(location.href);
        url.hash = "behavior";
        window.history.replaceState(null, "", url.toString());
    }
    // selected tab
    if (location.hash != "") {
        const substr = location.hash.slice(1);
        let menuItem = document.querySelector(`[data-for='${substr}']`);
        if (menuItem == null) menuItem = document.querySelector(`[data-for='behavior']`);
        menuItem.classList.add("selected");
    } else {
        document.querySelector(`[data-for='behavior']`).classList.add("selected");
    }

    document.getElementById("version").innerText = "v" + chrome.runtime.getManifest().version;

    // Remove header if needed
    if (window.location.hash === "#embed") {
        embed = true;
        for (const element of document.getElementsByClassName("titleBar")) {
            element.classList.add("hidden");
        }

        document.getElementById("options").classList.add("embed");
        createStickyHeader();
    }

    if (!Config.configSyncListeners.includes(optionsConfigUpdateListener)) {
        Config.configSyncListeners.push(optionsConfigUpdateListener);
    }

    if (!Config.configLocalListeners.includes(optionsLocalConfigUpdateListener)) {
        Config.configLocalListeners.push(optionsLocalConfigUpdateListener);
    }

    await waitFor(() => Config.config !== null);

    if (!Config.config.darkMode) {
        document.documentElement.setAttribute("data-theme", "light");
    }

    // Set all of the toggle options to the correct option
    const optionsContainer = document.getElementById("options");
    const optionsElements = optionsContainer.querySelectorAll("*");

    for (let i = 0; i < optionsElements.length; i++) {
        const dependentOnName = optionsElements[i].getAttribute("data-dependent-on");
        const isDependentOnReversed = dependentOnName
            ? isDependentOptionReversed(optionsContainer, optionsElements[i], dependentOnName)
            : false;

        if (
            (await shouldHideOption(optionsElements[i])) ||
            (dependentOnName && (isDependentOnReversed ? Config.config[dependentOnName] : !Config.config[dependentOnName]))
        ) {
            optionsElements[i].classList.add("hidden", "hiding");
            if (!dependentOnName) continue;
        }

        const option = optionsElements[i].getAttribute("data-sync");

        switch (optionsElements[i].getAttribute("data-type")) {
            case "toggle": {
                const optionResult = Config.config[option];

                const checkbox = optionsElements[i].querySelector("input");
                const reverse = optionsElements[i].getAttribute("data-toggle-type") === "reverse";

                const confirmMessage = optionsElements[i].getAttribute("data-confirm-message");
                const confirmOnTrue = optionsElements[i].getAttribute("data-confirm-on") !== "false";

                if (optionResult != undefined) checkbox.checked = reverse ? !optionResult : optionResult;

                // Add click listener
                checkbox.addEventListener("click", async () => {
                    // Confirm if required
                    if (
                        confirmMessage &&
                        ((confirmOnTrue && checkbox.checked) || (!confirmOnTrue && !checkbox.checked)) &&
                        !confirm(chrome.i18n.getMessage(confirmMessage))
                    ) {
                        checkbox.checked = !checkbox.checked;
                        return;
                    }

                    Config.config[option] = reverse ? !checkbox.checked : checkbox.checked;

                    // See if anything extra must be run
                    switch (option) {
                        case "darkMode":
                            if (checkbox.checked) {
                                document.documentElement.setAttribute("data-theme", "dark");
                            } else {
                                document.documentElement.setAttribute("data-theme", "light");
                            }
                            break;
                        case "trackDownvotes":
                            if (!checkbox.checked) {
                                Config.local.downvotedSegments = {};
                            }
                            break;
                        case "enableCache":
                            if (checkbox.checked) {
                                refreshCacheStats();
                            } else {
                                chrome.runtime.sendMessage({ message: "clearAllCache" });
                            }
                            break;
                    }

                    // If other options depend on this, hide/show them
                    void updateDependentOptions(optionsContainer, option);
                });
                break;
            }
            case "text-change": {
                const textChangeInput = <HTMLInputElement>optionsElements[i].querySelector(".option-text-box");

                const textChangeSetButton = <HTMLButtonElement>optionsElements[i].querySelector(".text-change-set");

                textChangeInput.value = option === "serverAddress" ? getEffectiveServers().primary : Config.config[option];

                textChangeSetButton.addEventListener("click", async () => {
                    // See if anything extra must be done
                    switch (option) {
                        case "serverAddress": {
                            const result = validateServerAddress(textChangeInput.value);

                            if (result !== null) {
                                textChangeInput.value = result;
                            } else {
                                return;
                            }

                            if (!(await requestServerPermissions([textChangeInput.value]))) return;

                            break;
                        }
                    }

                    if (option === "serverAddress") setPrimaryServer(textChangeInput.value);
                    else Config.config[option] = textChangeInput.value;
                    if (option === "serverAddress") {
                        updatePrimaryServerSaveButton(textChangeInput, textChangeSetButton);
                    }
                });

                // Reset to the default if needed
                const textChangeResetButton = <HTMLElement>optionsElements[i].querySelector(".text-change-reset");
                textChangeResetButton.addEventListener("click", () => {
                    if (!confirm(chrome.i18n.getMessage("areYouSureReset"))) return;

                    if (option === "serverAddress") setPrimaryServer(null);
                    else Config.config[option] = Config.syncDefaults[option];

                    textChangeInput.value = option === "serverAddress" ? getEffectiveServers().primary : Config.config[option];
                    if (option === "serverAddress") {
                        updatePrimaryServerSaveButton(textChangeInput, textChangeSetButton);
                    }
                });

                if (option === "serverAddress") {
                    updatePrimaryServerSaveButton(textChangeInput, textChangeSetButton);
                    textChangeInput.addEventListener("input", () => {
                        updatePrimaryServerSaveButton(textChangeInput, textChangeSetButton);
                        if (isPrimaryServerAddressChanged(textChangeInput)) {
                            setPrimaryServerDisplayState(null, false);
                        } else {
                            refreshServerStatus();
                        }
                    });
                }

                break;
            }
            case "server-list": {
                setupServerList(optionsElements[i] as HTMLElement);
                break;
            }
            case "private-text-change": {
                const button = optionsElements[i].querySelector(".trigger-button");
                button.addEventListener("click", () => activatePrivateTextChange(<HTMLElement>optionsElements[i]));

                if (option == "*") {
                    const downloadButton = optionsElements[i].querySelector(".download-button");
                    downloadButton.addEventListener("click", () => downloadConfig(optionsElements[i]));

                    const uploadButton = optionsElements[i].querySelector(".upload-button");
                    uploadButton.addEventListener("change", (e) => uploadConfig(e, optionsElements[i] as HTMLElement));
                }

                break;
            }
            case "button-press": {
                const actionButton = optionsElements[i].querySelector(".trigger-button");
                const confirmMessage = optionsElements[i].getAttribute("data-confirm-message");

                actionButton.addEventListener("click", () => {
                    if (confirmMessage !== null && !confirm(chrome.i18n.getMessage(confirmMessage))) {
                        return;
                    }
                    switch (optionsElements[i].getAttribute("data-sync")) {
                        case "copyDebugInformation":
                            copyDebugOutputToClipboard();
                            break;
                        case "resetToDefault":
                            Config.resetToDefault();
                            setTimeout(() => window.location.reload(), 200);
                            break;
                    }
                });

                break;
            }
            case "keybind-change": {
                const root = createRoot(optionsElements[i].querySelector("div"));
                root.render(React.createElement(KeybindComponent, { option: option }));
                break;
            }
            case "custom-skip-sound": {
                setupCustomSkipSound(optionsElements[i] as HTMLElement);
                break;
            }
            case "skip-sound-volume": {
                setupSkipSoundVolume(optionsElements[i] as HTMLElement);
                break;
            }
            case "skip-sound-fade": {
                setupSkipSoundFade(optionsElements[i] as HTMLElement);
                break;
            }
            case "display": {
                updateDisplayElement(<HTMLElement>optionsElements[i]);
                break;
            }
            case "number-change": {
                const configValue = Config.config[option];
                const numberInput = optionsElements[i].querySelector("input");

                if (isNaN(configValue) || configValue < 0) {
                    numberInput.value = Config.syncDefaults[option];
                } else {
                    numberInput.value = configValue;
                }

                numberInput.addEventListener("input", () => {
                    Config.config[option] = numberInput.value;
                });

                break;
            }
            case "selector": {
                const configValue = Config.config[option];
                const selectorElement = optionsElements[i].querySelector(".selector-element") as HTMLSelectElement;
                selectorElement.value = option === "language" ? normalizeLanguageSetting(configValue) : configValue;

                selectorElement.addEventListener("change", async () => {
                    let value: string | number = selectorElement.value;
                    if (!isNaN(Number(value))) value = Number(value);

                    const selectedOption = selectorElement.selectedOptions[0];
                    const confirmMessage = selectedOption.getAttribute("data-confirm-message");

                    if (confirmMessage && !confirm(chrome.i18n.getMessage(confirmMessage))) {
                        selectorElement.value = Config.config[option];
                        return;
                    }

                    Config.config[option] = value;
                    if (option === "language") {
                        await applyLanguageSetting(value);
                        location.reload();
                    }
                });
                break;
            }
            case "notice-appearance":
                setupNoticeAppearance(optionsElements[i]);
                break;
            case "react-CategoryChooserComponent":
                categoryChoosers.push(new CategoryChooser(optionsElements[i]));
                break;
            case "react-UnsubmittedVideosComponent":
                unsubmittedVideos.push(new UnsubmittedVideos(optionsElements[i]));
                break;
            case "react-DynamicSponsorChooserComponent":
                categoryChoosers.push(new DynamicSponsorChooser(optionsElements[i]));
                break;
            case "react-WhitelistManagerComponent":
                whitelistManagers.push(new WhitelistManager(optionsElements[i]));
                break;
            case "react-DynamicSponsorRegexManagerComponent":
                dynamicSponsorRegexManagers.push(new DynamicSponsorRegexManager(optionsElements[i]));
                break;
            case "react-UploaderSkipRulesComponent":
                uploaderSkipRulesEditors.push(new UploaderSkipRules(optionsElements[i]));
                break;
            case "react-LocalAiSettingsComponent":
                mountLocalAiSettings(optionsElements[i]);
                break;
            case "cache-stats": {
                setupCacheManagement(optionsElements[i] as HTMLElement);
                break;
            }
            case "webdav-backup": {
                setupWebDavBackup(optionsElements[i] as HTMLElement);
                const syncWarning = optionsElements[i].querySelector<HTMLElement>(".sync-storage-warning");
                if (syncWarning) setupSyncStorageWarning(syncWarning);
                break;
            }
        }
    }

    mountRulesPage(document.getElementById("skip-rules-root"), document.getElementById("category-type"));
    setupPurifyQuickActions();
    // Tab interaction
    const tabElements = document.getElementsByClassName("tab-heading");
    for (let i = 0; i < tabElements.length; i++) {
        const tabFor = tabElements[i].getAttribute("data-for");

        if (tabElements[i].classList.contains("selected")) {
            document.getElementById(tabFor).classList.remove("hidden");
            tabElements[i].setAttribute("aria-current", "page");
        }

        tabElements[i].addEventListener("click", () => {
            if (!embed) location.hash = tabFor;

            createStickyHeader();

            document.querySelectorAll(".tab-heading").forEach((element) => {
                element.classList.remove("selected");
                element.removeAttribute("aria-current");
            });
            optionsContainer.querySelectorAll(".option-group").forEach((element) => {
                element.classList.add("hidden");
            });

            tabElements[i].classList.add("selected");
            tabElements[i].setAttribute("aria-current", "page");
            document.getElementById(tabFor).classList.remove("hidden");
            optionsContainer.scrollTop = 0;
        });
    }

    window.addEventListener("scroll", () => createStickyHeader());

    optionsContainer.classList.add("animated");
}

function setPurifyPreset(keys: readonly PurifyConfigKey[], value: boolean): void {
    for (const key of keys) {
        Config.config[key] = value;
        const checkbox = document.querySelector<HTMLInputElement>(`[data-sync='${key}'] input`);
        if (checkbox) checkbox.checked = value;
    }
}

function setupPurifyQuickActions(): void {
    document.getElementById("purifyEnableRecommended")?.addEventListener("click", () => {
        setPurifyPreset(RECOMMENDED_PURIFY_CONFIG_KEYS, true);
    });
    document.getElementById("purifyDisableAll")?.addEventListener("click", () => {
        setPurifyPreset(PURIFY_CONFIG_KEYS, false);
    });
}

function createStickyHeader() {
    const container = document.getElementById("options-container");
    const options = document.getElementById("options");

    if (!embed && window.pageYOffset > 90 && (window.innerHeight <= 770 || window.innerWidth <= 1200)) {
        if (!container.classList.contains("sticky")) {
            options.style.marginTop = options.offsetTop.toString() + "px";
            container.classList.add("sticky");
        }
    } else {
        options.style.marginTop = "unset";
        container.classList.remove("sticky");
    }
}

/**
 * Handle special cases where an option shouldn't show
 *
 * @param {String} element
 */
async function shouldHideOption(element: Element): Promise<boolean> {
    return (
        (element.getAttribute("data-private-only") === "true" && !(await isIncognitoAllowed())) ||
        (element.getAttribute("data-no-safari") === "true" && navigator.vendor === "Apple Computer, Inc.")
    );
}

function isDependentOptionReversed(container: Element, dependent: Element, key: string): boolean {
    const source = container.querySelector(`[data-sync='${key}']`);
    return source?.getAttribute("data-toggle-type") === "reverse" ||
        dependent.getAttribute("data-dependent-on-inverted") === "true";
}

/** Local clicks and storage updates share one cancellable visibility transition. */
async function updateDependentOptions(container: Element, key: string): Promise<void> {
    for (const dependent of container.querySelectorAll(`[data-dependent-on='${key}']`)) {
        const forceHide = await shouldHideOption(dependent);
        const reverse = isDependentOptionReversed(container, dependent, key);
        // Read the current setting after the async check, including any intervening clicks.
        const hidden = forceHide || (reverse ? !!Config.config[key] : !Config.config[key]);
        clearTimeout(dependentOptionTimers.get(dependent));
        if (hidden) dependent.classList.add("hiding");
        else dependent.classList.remove("hidden");
        dependentOptionTimers.set(dependent, setTimeout(() => {
            if (hidden) dependent.classList.add("hidden");
            else dependent.classList.remove("hiding");
            dependentOptionTimers.delete(dependent);
        }, hidden ? 400 : 1));
    }
}

/**
 * Called when the config is updated
 */
function optionsConfigUpdateListener(changes: StorageChangesObject) {
    const optionsContainer = document.getElementById("options");
    const optionsElements = optionsContainer.querySelectorAll("*");

    for (let i = 0; i < optionsElements.length; i++) {
        const key = optionsElements[i].getAttribute("data-sync");
        if (key && key in changes) {
            const element = optionsElements[i];
            const type = element.getAttribute("data-type");
            if (type === "toggle") {
                const input = element.querySelector("input") as HTMLInputElement;
                if (input) input.checked = element.getAttribute("data-toggle-type") === "reverse" ? !Config.config[key] : !!Config.config[key];
            } else if (type === "selector") {
                const select = element.querySelector("select") as HTMLSelectElement;
                if (select) select.value = String(Config.config[key]);
            } else if (type === "notice-appearance") {
                refreshNoticeAppearance(element);
            } else if (type === "number-change") {
                const input = element.querySelector("input") as HTMLInputElement;
                if (input && document.activeElement !== input) input.value = String(Config.config[key]);
            }
        }
        switch (optionsElements[i].getAttribute("data-type")) {
            case "display":
                updateDisplayElement(<HTMLElement>optionsElements[i]);
                break;
        }
    }

    // Settings edited on the rules page must also update dependent native controls.
    for (const key of Object.keys(changes)) void updateDependentOptions(optionsContainer, key);

    if ("darkMode" in changes) {
        document.documentElement.setAttribute("data-theme", Config.config.darkMode ? "dark" : "light");
    }

    if (changes.categorySelections) {
        for (const chooser of categoryChoosers) {
            chooser.update();
        }
    }

    if (changes.whitelistedChannels) {
        for (const manager of whitelistManagers) {
            manager.update();
        }
    }

    if (changes.dynamicAndCommentSponsorRegexUserRules || changes.dynamicAndCommentSponsorRegexFlags) {
        for (const manager of dynamicSponsorRegexManagers) {
            manager.update();
        }
    }

    if (changes.serverPreferences || changes.serverAddress || changes.mirrorServerAddresses) {
        refreshServerStatus();
    }
}

function optionsLocalConfigUpdateListener(changes: StorageChangesObject) {
    if (changes[SERVER_ROUTER_STORAGE_KEY] || changes.officialServers || changes.serverMetadata) {
        refreshServerStatus();
    }

    if (changes.unsubmittedSegments) {
        for (const chooser of unsubmittedVideos) {
            chooser.update();
        }
    }

    // OTA 默认规则使用 local 存储，需独立于用户规则的 sync 事件刷新设置页。
    if (changes.sponsorRegexRemoteConfig) {
        for (const manager of dynamicSponsorRegexManagers) {
            manager.update();
        }
    }
}

/**
 * Will set display elements to the proper text
 *
 * @param element
 */
function updateDisplayElement(element: HTMLElement) {
    const displayOption = element.getAttribute("data-sync");
    const displayText = Config.config[displayOption];
    element.innerText = displayText;
}

/**
 * Will trigger the textbox to appear to be able to change an option's text.
 *
 * @param element
 */
function activatePrivateTextChange(element: HTMLElement) {
    const button = element.querySelector(".trigger-button");
    if (button.classList.contains("disabled")) return;

    button.classList.add("disabled");

    const textBox = <HTMLInputElement>element.querySelector(".option-text-box");
    const option = element.getAttribute("data-sync");
    const optionType = element.getAttribute("data-sync-type");

    let result = Config.config[option];
    // See if anything extra must be done
    switch (option) {
        case "*": {
            if (optionType === "local") {
                result = JSON.stringify(omitCloudBackupSecrets(Config.cachedLocalStorage as unknown as Record<string, unknown>));
            } else {
                result = JSON.stringify(Config.cachedSyncConfig);
            }
            break;
        }
    }

    textBox.value = result;

    const setButton = element.querySelector(".text-change-set");
    setButton.addEventListener("click", async () => {
        setTextOption(option, element, textBox.value);
    });

    // See if anything extra must be done
    switch (option) {
        case "userID":
            if (Config.config[option]) {
                asyncRequestToServer("GET", "/api/userInfo", {
                    publicUserID: getHash(Config.config[option]),
                    values: ["warnings", "banned"],
                }).then((result) => {
                    const userInfo = JSON.parse(result.responseText);
                    if (userInfo.warnings > 0 || userInfo.banned) {
                        setButton.classList.add("hidden");
                    }
                });
            }

            break;
    }

    element.querySelector(".option-hidden-section").classList.remove("hidden");
}

/**
 * Function to run when a textbox change is submitted
 *
 * @param option data-sync value
 * @param element main container div
 * @param value new text
 * @param callbackOnError function to run if confirmMessage was denied
 */
async function setTextOption(option: string, element: HTMLElement, value: string, callbackOnError?: () => void) {
    const confirmMessage = element.getAttribute("data-confirm-message");
    const optionType = element.getAttribute("data-sync-type");

    if (confirmMessage === null || confirm(chrome.i18n.getMessage(confirmMessage))) {
        // See if anything extra must be done
        switch (option) {
            case "*":
                try {
                    const newConfig = JSON.parse(value);
                    for (const key in newConfig) {
                        if (optionType === "local") {
                            Config.local[key] = newConfig[key];
                        } else {
                            Config.config[key] = newConfig[key];
                        }
                    }

                    setTimeout(() => window.location.reload(), 200);
                } catch (e) {
                    showMessage(chrome.i18n.getMessage("incorrectlyFormattedOptions", "error"));
                }

                break;
            default:
                Config.config[option] = value;
        }
    } else {
        if (typeof callbackOnError == "function") callbackOnError();
    }
}

function downloadConfig(element: Element) {
    const optionType = element.getAttribute("data-sync-type");

    const file = document.createElement("a");
    const jsonData = JSON.parse(
        JSON.stringify(
            optionType === "local"
                ? omitCloudBackupSecrets(Config.cachedLocalStorage as unknown as Record<string, unknown>)
                : Config.cachedSyncConfig
        )
    );
    const dateTimeString = new Date().toJSON().replace("T", "_").replace(/:/g, ".").replace(/.\d+Z/g, "");
    file.setAttribute("href", `data:text/json;charset=utf-8,${encodeURIComponent(JSON.stringify(jsonData))}`);
    file.setAttribute(
        "download",
        `BilibiliSponsorBlock${optionType === "local" ? "OtherData" : "Config"}_${dateTimeString}.json`
    );
    document.body.append(file);
    file.click();
    file.remove();
}

function uploadConfig(e: Event, element: HTMLElement) {
    const target = e.target as HTMLInputElement;
    if (target.files.length == 1) {
        const file = target.files[0];
        const reader = new FileReader();
        reader.onload = function (ev) {
            setTextOption("*", element, ev.target.result as string, () => {
                target.value = null;
            });
        };
        reader.readAsText(file);
    }
}

/**
 * Validates the value used for the database server address.
 * Returns null and alerts the user if there is an issue.
 *
 * @param input Input server address
 */
function validateServerAddress(input: string): string {
    input = normalizeServerAddress(input);

    // If it isn't HTTP protocol
    if (!input.startsWith("https://") && !input.startsWith("http://")) {
        showMessage(chrome.i18n.getMessage("customAddressError", "error"));

        return null;
    }

    return input;
}

function setupServerList(element: HTMLElement): void {
    const input = element.querySelector(".server-new-address") as HTMLInputElement;
    const addButton = element.querySelector(".server-add-button") as HTMLButtonElement;
    const resetButton = element.querySelector(".server-list-reset") as HTMLButtonElement;
    const container = element.querySelector("#serverNodeList") as HTMLElement;
    const toggleButton = element.querySelector("#serverMirrorToggle") as HTMLButtonElement;
    const toggleCaret = toggleButton.querySelector(".server-mirror-caret") as HTMLElement;
    const mirrorContent = element.querySelector("#serverMirrorContent") as HTMLElement;

    const addServer = async (): Promise<void> => {
        const address = validateServerAddress(input.value);
        if (!address || !(await requestServerPermissions([address]))) return;

        addConfiguredServer(address);

        input.value = "";
        addButton.disabled = true;
        setTimeout(() => probeServerNode(address, addButton), 100);
    };

    addButton.addEventListener("click", addServer);
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") void addServer();
    });

    resetButton.addEventListener("click", () => {
        if (!confirm(chrome.i18n.getMessage("areYouSureReset"))) return;
        resetServerList();
    });

    toggleButton.addEventListener("click", () => {
        const expanded = toggleButton.getAttribute("aria-expanded") === "true";
        toggleButton.setAttribute("aria-expanded", String(!expanded));
        toggleButton.setAttribute(
            "aria-label",
            chrome.i18n.getMessage(expanded ? "expandMirrorServers" : "collapseMirrorServers")
        );
        toggleCaret.textContent = expanded ? "▶" : "▼";
        mirrorContent.hidden = expanded;
    });

    container.addEventListener("click", (event) => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-server-action]");
        const row = button?.closest<HTMLElement>(".server-node-row");
        const address = row?.dataset.serverAddress;
        if (!button || !address) return;

        if (button.dataset.serverAction === "promote") {
            void (async () => {
                if (!(await requestServerPermissions([address]))) return;
                promoteMirrorToPrimary(address);
                const primaryInput = document.querySelector<HTMLInputElement>("#primaryServerRow .server-address-input");
                const saveButton = document.querySelector<HTMLButtonElement>("#primaryServerRow .text-change-set");
                if (primaryInput) {
                    primaryInput.value = address;
                    primaryInput.dataset.resolvedAddress = address;
                    if (saveButton) updatePrimaryServerSaveButton(primaryInput, saveButton);
                }
                setTimeout(() => probeServerNode(address), 100);
            })();
        } else if (button.dataset.serverAction === "check") {
            void probeServerNode(address, button);
        } else if (button.dataset.serverAction === "remove") {
            removeServer(address);
        }
    });

    document.getElementById("refreshPrimaryServerStatus")?.addEventListener("click", async (event) => {
        const button = event.currentTarget as HTMLButtonElement;
        const primaryInput = document.querySelector<HTMLInputElement>("#primaryServerRow .server-address-input");
        if (!primaryInput) return;

        const address = validateServerAddress(primaryInput.value);
        if (!address || !(await requestServerPermissions([address]))) return;

        primaryInput.value = address;
        const saveButton = document.querySelector<HTMLButtonElement>("#primaryServerRow .text-change-set");
        if (saveButton) updatePrimaryServerSaveButton(primaryInput, saveButton);

        if (address === normalizeServerAddress(getEffectiveServers().primary)) {
            probeServerNode(address, button);
        } else {
            checkPrimaryServerAddress(address, primaryInput, button);
        }
    });

    setupServerImport();
    refreshServerStatus();
}

const SERVER_MODE_MESSAGE: Record<Exclude<ServerNodeMode, "">, string> = {
    "read-write": "serverModeReadWrite",
    "upstream-first": "serverModeUpstreamFirst",
    "read-only": "serverModeReadOnly",
};

function appendServerMetadataBadges(container: HTMLElement, meta?: ServerNodeMetadata): void {
    if (!meta) return;

    if (meta.region) {
        const brandIcon = { Cloudflare: "icons/cloudflare.svg", EdgeOne: "icons/edgeone.png" }[meta.region];
        if (brandIcon) {
            const badge = document.createElement("span");
            badge.className = "server-node-badge brand";
            badge.title = meta.region;
            const img = document.createElement("img");
            img.src = brandIcon;
            img.alt = meta.region;
            badge.append(img);
            container.append(badge);
        } else {
            const badge = document.createElement("span");
            badge.className = "server-node-badge";
            badge.textContent = meta.region;
            container.append(badge);
        }
    }

    if (meta.mode) {
        const badge = document.createElement("span");
        badge.className = `server-node-badge${meta.mode === "read-only" ? " readonly" : ""}`;
        badge.textContent = chrome.i18n.getMessage(SERVER_MODE_MESSAGE[meta.mode]);
        container.append(badge);
    }

    if (meta.providerName) {
        const badge = document.createElement("span");
        badge.className = "server-node-badge";
        badge.textContent = meta.providerName;
        container.append(badge);
    }

    if (meta.referenceLatency) {
        const badge = document.createElement("span");
        badge.className = "server-node-badge latency";
        badge.textContent = chrome.i18n.getMessage("serverReferenceLatency", [
            String(meta.referenceLatency.approxLatencyMs),
        ]);
        const details = [meta.referenceLatency.checkedAt, meta.referenceLatency.measuredFrom].filter(Boolean);
        if (details.length > 0) badge.title = details.join(" · ");
        container.append(badge);
    }
}

function renderServerImportPreview(
    previewList: HTMLElement,
    parsed: ParsedServerImport,
    applyButton: HTMLButtonElement,
    radioGroupName: string
): () => ParsedServerImport | null {
    previewList.replaceChildren();

    const addresses = [parsed.primary, ...parsed.mirrors];
    const selected = new Set<string>(addresses);
    let chosenPrimary = parsed.primary;

    const summary = document.createElement("div");
    const updateSummary = (): void => {
        summary.textContent = chrome.i18n.getMessage("serverImportPreviewSummary", [String(selected.size)]);
        applyButton.disabled = selected.size === 0;
    };
    previewList.append(summary);

    const rows = new Map<string, { row: HTMLElement; radio: HTMLInputElement }>();

    const syncSelectionUI = (): void => {
        if (!selected.has(chosenPrimary)) {
            chosenPrimary = addresses.find((address) => selected.has(address)) ?? "";
        }
        for (const [address, { row, radio }] of rows) {
            const isChecked = selected.has(address);
            row.classList.toggle("unchecked", !isChecked);
            radio.disabled = !isChecked;
            radio.checked = isChecked && address === chosenPrimary;
        }
        updateSummary();
    };

    for (const address of addresses) {
        const row = document.createElement("div");
        row.className = "server-import-preview-item";

        const checkLabel = document.createElement("label");
        checkLabel.className = "server-import-preview-check";

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = true;
        checkbox.addEventListener("change", () => {
            if (checkbox.checked) {
                selected.add(address);
            } else {
                selected.delete(address);
            }
            syncSelectionUI();
        });

        const body = document.createElement("div");
        body.className = "server-import-preview-body";

        const urlLine = document.createElement("span");
        urlLine.textContent = address;
        body.append(urlLine);

        const meta = parsed.metadata?.[address];
        const metaRow = document.createElement("div");
        metaRow.className = "server-node-meta";

        const roleBadge = document.createElement("span");
        roleBadge.className = "server-node-badge";
        const isCatalogPrimary = meta?.role ? meta.role === "primary" : address === parsed.primary;
        roleBadge.textContent = chrome.i18n.getMessage(
            isCatalogPrimary ? "serverNodePreferred" : "serverNodeFallback"
        );
        metaRow.append(roleBadge);
        appendServerMetadataBadges(metaRow, meta);
        body.append(metaRow);

        checkLabel.append(checkbox, body);

        const primaryLabel = document.createElement("label");
        primaryLabel.className = "server-import-preview-primary";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = radioGroupName;
        radio.checked = address === chosenPrimary;
        radio.addEventListener("change", () => {
            if (radio.checked) {
                chosenPrimary = address;
                syncSelectionUI();
            }
        });
        const radioText = document.createElement("span");
        radioText.textContent = chrome.i18n.getMessage("serverImportSelectPrimary");
        primaryLabel.append(radio, radioText);

        row.append(checkLabel, primaryLabel);
        previewList.append(row);
        rows.set(address, { row, radio });
    }

    syncSelectionUI();

    return () => {
        if (selected.size === 0 || !chosenPrimary) return null;
        const selectedMirrors = addresses.filter((address) => selected.has(address) && address !== chosenPrimary);
        let filteredMetadata: Record<string, ServerNodeMetadata> | undefined;
        if (parsed.metadata) {
            filteredMetadata = {};
            for (const address of [chosenPrimary, ...selectedMirrors]) {
                if (parsed.metadata[address]) filteredMetadata[address] = parsed.metadata[address];
            }
        }
        return {
            primary: chosenPrimary,
            mirrors: selectedMirrors,
            ...(filteredMetadata ? { metadata: filteredMetadata } : {}),
        };
    };
}

async function fetchRemoteServerConfig(
    configUrl: string,
    triggerButton: HTMLButtonElement
): Promise<ParsedServerImport | null> {
    if (!(await requestServerPermissions([configUrl]))) return null;
    triggerButton.disabled = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SERVER_IMPORT_TIMEOUT_MS);
    try {
        const response = await fetch(configUrl, {
            cache: "no-store",
            signal: controller.signal,
        });
        if (!response.ok) {
            showMessage(chrome.i18n.getMessage("serverImportFetchError"), "error");
            return null;
        }
        const text = await readResponseText(response, SERVER_IMPORT_MAX_BYTES);
        const parsed = parseServerImportText(text);
        if (!parsed) {
            showMessage(chrome.i18n.getMessage("serverImportInvalid"), "error");
            return null;
        }
        return parsed;
    } catch {
        showMessage(chrome.i18n.getMessage("serverImportFetchError"), "error");
        return null;
    } finally {
        clearTimeout(timer);
        triggerButton.disabled = false;
    }
}

async function applyServerImport(parsed: ParsedServerImport, onApplied?: () => void): Promise<void> {
    const granted = await requestServerPermissions([parsed.primary, ...parsed.mirrors]);
    if (!granted) return;

    applyImportedServers(parsed.primary, parsed.mirrors, parsed.metadata);
    onApplied?.();

    const primaryInput = document.querySelector<HTMLInputElement>("#primaryServerRow .server-address-input");
    const saveButton = document.querySelector<HTMLButtonElement>("#primaryServerRow .text-change-set");
    if (primaryInput) {
        primaryInput.value = parsed.primary;
        primaryInput.dataset.resolvedAddress = parsed.primary;
        if (saveButton) updatePrimaryServerSaveButton(primaryInput, saveButton);
    }

    if (parsed.mirrors.length > 0) {
        const toggleButton = document.getElementById("serverMirrorToggle");
        const mirrorContent = document.getElementById("serverMirrorContent");
        const toggleCaret = toggleButton?.querySelector<HTMLElement>(".server-mirror-caret");
        if (toggleButton && mirrorContent && mirrorContent.hidden) {
            toggleButton.setAttribute("aria-expanded", "true");
            toggleButton.setAttribute("aria-label", chrome.i18n.getMessage("collapseMirrorServers"));
            if (toggleCaret) toggleCaret.textContent = "▼";
            mirrorContent.hidden = false;
        }
    }

    showMessage(chrome.i18n.getMessage("serverImportSuccess"), "success");
    setTimeout(() => probeServerNode(parsed.primary), 100);
}

function setupServerImport(): void {
    const input = document.getElementById("serverImportInput") as HTMLInputElement | null;
    const importButton = document.getElementById("serverImportButton") as HTMLButtonElement | null;
    const nkbeButton = document.getElementById("serverImportNkbeButton") as HTMLButtonElement | null;
    const preview = document.getElementById("serverImportPreview");
    const previewList = document.getElementById("serverImportPreviewList");
    const applyButton = document.getElementById("serverImportApplyButton") as HTMLButtonElement | null;
    const cancelButton = document.getElementById("serverImportCancelButton") as HTMLButtonElement | null;
    if (!input || !importButton || !preview || !previewList || !applyButton || !cancelButton) return;

    let getPendingImport: (() => ParsedServerImport | null) | null = null;

    const clearPreview = (): void => {
        getPendingImport = null;
        applyButton.disabled = false;
        preview.hidden = true;
        previewList.replaceChildren();
    };

    const showPreview = (parsed: ParsedServerImport): void => {
        getPendingImport = renderServerImportPreview(previewList, parsed, applyButton, "serverImportPrimary");
        preview.hidden = false;
    };

    const handleImport = async (): Promise<void> => {
        const raw = input.value.trim();
        if (!raw) {
            showMessage(chrome.i18n.getMessage("serverImportInvalid"), "error");
            return;
        }

        const configUrl = isServerConfigUrl(raw);
        if (configUrl) {
            const parsed = await fetchRemoteServerConfig(configUrl, importButton);
            if (!parsed) return;
            showPreview(parsed);
            return;
        }

        const parsed = parseServerImportText(raw);
        if (!parsed) {
            showMessage(chrome.i18n.getMessage("serverImportInvalid"), "error");
            return;
        }

        if (parsed.metadata || parsed.mirrors.length > 0) {
            showPreview(parsed);
            return;
        }

        await applyServerImport(parsed, () => {
            input.value = "";
            clearPreview();
        });
    };

    importButton.addEventListener("click", () => {
        void handleImport();
    });
    nkbeButton?.addEventListener("click", async () => {
        input.value = COMMUNITY_SERVER_CONFIG_URL;
        const parsed = await fetchRemoteServerConfig(COMMUNITY_SERVER_CONFIG_URL, nkbeButton);
        if (!parsed) return;
        showPreview(parsed);
    });
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") void handleImport();
    });
    applyButton.addEventListener("click", () => {
        const selectedImport = getPendingImport?.();
        if (selectedImport) {
            void applyServerImport(selectedImport, () => {
                input.value = "";
                clearPreview();
            });
        }
    });
    cancelButton.addEventListener("click", clearPreview);
}

function checkPrimaryServerAddress(
    address: string,
    input: HTMLInputElement,
    button: HTMLButtonElement
): void {
    button.disabled = true;
    setPrimaryServerDisplayState("checking", false);

    chrome.runtime.sendMessage({ message: "checkServerAddress", address }, (result: ServerAddressCheckResult) => {
        button.disabled = false;
        if (normalizeServerAddress(input.value) !== address) return;

        if (chrome.runtime.lastError || !result || result.address !== address) {
            setPrimaryServerDisplayState(null, false);
            return;
        }

        setPrimaryServerDisplayState(result.healthState, false);
    });
}

function probeServerNode(address: string, button?: HTMLButtonElement): void {
    if (button) button.disabled = true;
    setServerNodeChecking(address);

    chrome.runtime.sendMessage({ message: "probeServerNode", address }, (status: ServerRouterStatus) => {
        if (button) button.disabled = false;
        if (chrome.runtime.lastError || !status) {
            refreshServerStatus();
            return;
        }

        renderServerStatus(status);
    });
}

function setServerNodeChecking(address: string): void {
    if (address === getEffectiveServers().primary) {
        const primaryRow = document.getElementById("primaryServerRow");
        setPrimaryServerDisplayState("checking", Boolean(primaryRow?.classList.contains("active")));
    }

    const row = [...document.querySelectorAll<HTMLElement>(".server-node-row")].find(
        (element) => element.dataset.serverAddress === address
    );
    if (!row) return;

    setServerRowState(row, "checking");
    const state = row.querySelector(".server-node-state");
    if (state) setServerNodeState(state as HTMLElement, "checking");
}

function refreshServerStatus(): void {
    if (!document.getElementById("serverNodeList")) return;

    chrome.runtime.sendMessage({ message: "getServerStatus" }, (status: ServerRouterStatus) => {
        if (chrome.runtime.lastError || !status) return;
        renderServerStatus(status);
    });
}

function renderServerStatus(status: ServerRouterStatus): void {
    const container = document.getElementById("serverNodeList");
    const primaryRow = document.getElementById("primaryServerRow");
    const primaryHealth = document.getElementById("primaryServerHealth");
    const mirrorState = document.getElementById("serverMirrorState");
    const mirrorHeading = mirrorState?.closest<HTMLElement>(".server-mirror-heading");
    const count = document.getElementById("serverNodeCount");
    if (!container || !primaryRow || !primaryHealth || !mirrorState || !mirrorHeading || !count) {
        return;
    }

    const primaryInput = primaryRow.querySelector<HTMLInputElement>(".server-address-input");
    const primaryAddress = normalizeServerAddress(getEffectiveServers().primary);
    const primaryRole = primaryRow.querySelector<HTMLElement>(".server-node-role");
    const primaryKind = primaryAddress ? getServerKind(primaryAddress, getOfficialServers()) : "custom";
    primaryRow.dataset.serverKind = primaryKind;
    if (primaryRole) {
        primaryRole.textContent = chrome.i18n.getMessage(
            primaryAddress ? SERVER_KIND_MESSAGE[primaryKind] : "serverNodePreferred"
        );
    }
    const primarySource = document.getElementById("primaryServerSource");
    if (primarySource) {
        primarySource.textContent = chrome.i18n.getMessage(
            !primaryAddress
                ? "serverNotConfigured"
                : Config.config.serverPreferences.primary === null
                  ? "serverSourceOfficial"
                  : "serverSourceManual"
        );
    }
    const primaryMeta = document.getElementById("primaryServerMeta");
    if (primaryMeta) {
        primaryMeta.replaceChildren();
        if (primaryAddress) {
            appendServerMetadataBadges(primaryMeta, getServerMetadata(primaryAddress));
        }
        primaryMeta.hidden = primaryMeta.childElementCount === 0;
    }
    if (primaryInput && primaryInput.dataset.resolvedAddress !== primaryAddress &&
        document.activeElement !== primaryInput &&
        (!primaryInput.dataset.resolvedAddress || primaryInput.value === primaryInput.dataset.resolvedAddress)) {
        primaryInput.value = primaryAddress;
        const save = primaryRow.querySelector<HTMLButtonElement>(".text-change-set");
        if (save) updatePrimaryServerSaveButton(primaryInput, save);
    }
    const primary = primaryAddress ? status.nodes.find((node) => node.address === primaryAddress) : undefined;
    if (primaryInput) primaryInput.dataset.resolvedAddress = primaryAddress;
    if (!primaryAddress) {
        primaryHealth.className = "server-node-state";
        primaryHealth.textContent = chrome.i18n.getMessage("serverNotConfigured");
        setServerRowState(primaryRow, null);
        primaryRow.classList.remove("active");
    } else if (primaryInput && isPrimaryServerAddressChanged(primaryInput)) {
        setPrimaryServerDisplayState(null, false);
    } else if (primary) {
        setServerNodeState(primaryHealth, primary.healthState);
        setServerRowState(primaryRow, primary.healthState);
        primaryRow.classList.toggle("active", primary.active);
    } else {
        primaryHealth.className = "server-node-state";
        primaryHealth.textContent = chrome.i18n.getMessage("serverNodeUnknown");
        setServerRowState(primaryRow, null);
        primaryRow.classList.remove("active");
    }

    const mirrorAddresses = new Set(getEffectiveServers().mirrors.map(normalizeServerAddress));
    const mirrors = status.nodes.filter((node) => node.address !== primaryAddress && mirrorAddresses.has(node.address));
    count.textContent = chrome.i18n.getMessage("serverNodeCount", [String(mirrors.length)]);
    const mirrorHealth = getMirrorSummaryState(mirrors);
    mirrorState.hidden = mirrorHealth === null;
    setServerRowState(mirrorHeading, mirrorHealth);
    if (mirrorHealth) setServerNodeState(mirrorState, mirrorHealth);
    container.replaceChildren();

    if (mirrors.length === 0) {
        const empty = document.createElement("div");
        empty.className = "server-empty-state";
        empty.textContent = chrome.i18n.getMessage("serverNodeEmpty");
        container.append(empty);
        return;
    }

    for (const node of mirrors) {
        const row = document.createElement("div");
        row.className = `server-node-row ${node.healthState}${node.active ? " active" : ""}`;
        row.dataset.serverAddress = node.address;

        const copy = document.createElement("div");
        copy.className = "server-node-copy";

        const address = document.createElement("span");
        address.className = "server-node-address";
        address.textContent = node.address;

        const meta = document.createElement("div");
        meta.className = "server-node-meta";

        const kind = getServerKind(node.address, getOfficialServers());
        row.dataset.serverKind = kind;
        const badge = document.createElement("span");
        badge.className = `server-node-badge ${kind === "custom" ? "community" : "official"}`;
        badge.textContent = chrome.i18n.getMessage(SERVER_KIND_MESSAGE[kind]);
        meta.append(badge);
        const source = document.createElement("span");
        source.className = "server-node-badge";
        source.textContent = chrome.i18n.getMessage(Config.config.serverPreferences.added.includes(node.address)
            ? "serverSourceManual" : "serverSourceOfficial");
        meta.append(source);
        appendServerMetadataBadges(meta, getServerMetadata(node.address));

        copy.append(address, meta);

        const statusBlock = document.createElement("div");
        statusBlock.className = "server-node-status";

        const state = document.createElement("span");
        setServerNodeState(state, node.healthState);
        statusBlock.append(state);

        const nextProbeAt = node.openUntil > Date.now() ? node.openUntil : node.nextRecoveryProbeAt;
        if (nextProbeAt > Date.now()) {
            const retryTime = document.createElement("span");
            retryTime.className = "server-node-retry-time";
            retryTime.textContent = chrome.i18n.getMessage("serverNodeRetryAt", [
                new Date(nextProbeAt).toLocaleString(),
            ]);
            statusBlock.append(retryTime);
        }

        const actions = document.createElement("div");
        actions.className = "server-node-actions";
        actions.append(
            createServerNodeAction("serverPromotePrimary", "promote"),
            createServerNodeAction("checkServerStatus", "check"),
            createServerNodeAction("removeServer", "remove")
        );

        row.append(copy, statusBlock, actions);
        container.append(row);
    }
}

type ServerNodeDisplayState = ServerRouterStatus["nodes"][number]["healthState"] | "checking";

function setServerNodeState(element: HTMLElement, state: ServerNodeDisplayState): void {
    element.className = `server-node-state ${state}`;
    element.textContent = chrome.i18n.getMessage(
        {
            available: "serverNodeAvailable",
            open: "serverNodeOpen",
            recovering: "serverNodeRecovering",
            checking: "serverNodeChecking",
        }[state]
    );
}

function setServerRowState(element: HTMLElement, state: ServerNodeDisplayState | null): void {
    element.classList.remove("available", "open", "recovering", "checking");
    if (state) element.classList.add(state);
}

function isPrimaryServerAddressChanged(input: HTMLInputElement): boolean {
    return normalizeServerAddress(input.value) !== normalizeServerAddress(getEffectiveServers().primary);
}

function updatePrimaryServerSaveButton(input: HTMLInputElement, button: HTMLButtonElement): void {
    button.disabled = !isPrimaryServerAddressChanged(input);
}

function setPrimaryServerDisplayState(state: ServerNodeDisplayState | null, active: boolean): void {
    const primaryHealth = document.getElementById("primaryServerHealth");
    const primaryRow = document.getElementById("primaryServerRow");
    if (!primaryHealth || !primaryRow) return;

    if (state) {
        setServerNodeState(primaryHealth, state);
    } else {
        primaryHealth.className = "server-node-state";
        primaryHealth.textContent = chrome.i18n.getMessage("serverNodeUnknown");
    }
    setServerRowState(primaryRow, state);
    primaryRow.classList.toggle("active", active);
}

function getMirrorSummaryState(
    mirrors: ServerRouterStatus["nodes"]
): ServerRouterStatus["nodes"][number]["healthState"] | null {
    if (mirrors.length === 0) return null;
    if (mirrors.some((node) => node.healthState === "available")) return "available";
    if (mirrors.some((node) => node.healthState === "recovering")) return "recovering";
    return "open";
}

function createServerNodeAction(message: string, action: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.className = "server-node-action";
    button.type = "button";
    button.dataset.serverAction = action;
    button.textContent = chrome.i18n.getMessage(message);
    return button;
}

function copyDebugOutputToClipboard() {
    // Build output debug information object
    const output = {
        debug: {
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            language: navigator.language,
            extensionVersion: chrome.runtime.getManifest().version,
        },
        config: JSON.parse(JSON.stringify(Config.cachedSyncConfig)), // Deep clone config object
    };

    // Sanitise sensitive user config values
    delete output.config.userID;
    output.config.serverAddress =
        output.config.serverAddress === CompileConfig.serverAddress
            ? "Default server address"
            : "Custom server address";
    output.config.mirrorServerAddresses = output.config.mirrorServerAddresses.length;
    output.config.serverPreferences = {
        ...output.config.serverPreferences,
        primary: output.config.serverPreferences.primary === null ? "Official feed" : "Manual address",
        added: output.config.serverPreferences.added.length,
    };
    output.config.whitelistedChannels = output.config.whitelistedChannels.length;

    // Copy object to clipboard
    navigator.clipboard
        .writeText(JSON.stringify(output, null, 4))
        .then(() => {
            showMessage(chrome.i18n.getMessage("copyDebugInformationComplete"), "success");
        })
        .catch(() => {
            showMessage(chrome.i18n.getMessage("copyDebugInformationFailed"), "error");
        });
}

function isIncognitoAllowed(): Promise<boolean> {
    return new Promise((resolve) => chrome.extension.isAllowedIncognitoAccess(resolve));
}

/**
 * Setup custom skip sound functionality
 */
const MAX_CUSTOM_SKIP_SOUND_SIZE = 2 * 1024 * 1024; // 2MB，base64 后约 2.7MB，低于 chrome.storage.local 默认 10MB 配额
const MAX_CUSTOM_SKIP_SOUND_DURATION = 10; // 秒，过长的音效会在每次自动跳过时持续打扰

class SoundTooLongError extends Error {}

function getSkipSoundVolume(): number {
    return clamp01(Config.config.skipSoundVolume, 0.1);
}

function getSkipSoundFadeStart(): number {
    return clamp01(Config.config.skipSoundFadeStart, 1);
}

function setupSkipSoundVolume(element: HTMLElement) {
    const slider = element.querySelector<HTMLInputElement>(".volume-slider");
    const valueDisplay = element.querySelector<HTMLElement>(".volume-value");

    const updateDisplay = () => {
        valueDisplay.innerText = `${Math.round(getSkipSoundVolume() * 100)}%`;
    };

    slider.value = String(Math.round(getSkipSoundVolume() * 100));
    updateDisplay();

    slider.addEventListener("input", () => {
        Config.config.skipSoundVolume = Number(slider.value) / 100;
        updateDisplay();
    });
    Config.configSyncListeners.push(changes => {
        if (!changes.skipSoundVolume) return;
        slider.value = String(Math.round(getSkipSoundVolume() * 100));
        updateDisplay();
    });
}

function setupSkipSoundFade(element: HTMLElement) {
    const slider = element.querySelector<HTMLInputElement>(".fade-slider");
    const valueDisplay = element.querySelector<HTMLElement>(".fade-value");

    const updateDisplay = () => {
        valueDisplay.innerText = `${Math.round(getSkipSoundFadeStart() * 100)}%`;
    };

    slider.value = String(Math.round(getSkipSoundFadeStart() * 100));
    updateDisplay();

    slider.addEventListener("input", () => {
        Config.config.skipSoundFadeStart = Number(slider.value) / 100;
        updateDisplay();
    });
    Config.configSyncListeners.push(changes => {
        if (!changes.skipSoundFadeStart) return;
        slider.value = String(Math.round(getSkipSoundFadeStart() * 100));
        updateDisplay();
    });
}

function setupCustomSkipSound(element: HTMLElement) {
    const fileInput = element.querySelector<HTMLInputElement>(".custom-sound-file-input");
    const chooseButton = element.querySelector<HTMLElement>(".custom-sound-choose");
    const playButton = element.querySelector<HTMLElement>(".custom-sound-play");
    const resetButton = element.querySelector<HTMLElement>(".custom-sound-reset");
    const status = element.querySelector<HTMLElement>(".custom-sound-status");

    const updateStatus = () => {
        const customSound = Config.local?.customSkipSound;
        status.innerText = customSound?.dataUrl
            ? chrome.i18n.getMessage("customSkipSoundEnabled", [customSound.name])
            : chrome.i18n.getMessage("customSkipSoundDefault");
        status.title = customSound?.dataUrl ? customSound.name : "";
    };

    let previewAudio: HTMLAudioElement | null = null;
    let stopPreviewFade: (() => void) | null = null;
    const stopPreview = () => {
        if (!previewAudio) return;
        stopPreviewFade?.();
        stopPreviewFade = null;
        previewAudio.pause();
        previewAudio.removeAttribute("src");
        previewAudio = null;
        playButton.innerText = chrome.i18n.getMessage("customSkipSoundPlay");
    };

    const preview = () => {
        if (previewAudio) {
            stopPreview();
            return;
        }

        const audio = new Audio(Config.local?.customSkipSound?.dataUrl || chrome.runtime.getURL("icons/beep.ogg"));
        // 试听与实际跳过播放使用同一音量和淡出配置
        const baseVolume = getSkipSoundVolume();
        audio.volume = baseVolume;
        stopPreviewFade = applyFadeOut(audio, baseVolume, getSkipSoundFadeStart());
        audio.addEventListener("ended", () => {
            if (previewAudio === audio) stopPreview();
        });
        previewAudio = audio;
        audio.play();
        playButton.innerText = chrome.i18n.getMessage("customSkipSoundStop");
    };

    // 解码校验并返回时长，超过时长上限或无法解码时拒绝
    const validateAudioDataUrl = (dataUrl: string) =>
        new Promise<number>((resolve, reject) => {
            const test = new Audio();
            test.preload = "auto";
            const cleanup = () => {
                clearTimeout(timeout);
                test.removeEventListener("loadedmetadata", onMetadata);
                test.removeEventListener("canplaythrough", onOk);
                test.removeEventListener("error", onFail);
                test.removeAttribute("src");
                test.load();
            };
            const onMetadata = () => {
                if (!isFinite(test.duration) || test.duration > MAX_CUSTOM_SKIP_SOUND_DURATION) {
                    cleanup();
                    reject(new SoundTooLongError(`audio duration ${test.duration}s`));
                }
            };
            const onOk = () => {
                cleanup();
                resolve(test.duration);
            };
            const onFail = () => {
                cleanup();
                reject(new Error("audio decode failed"));
            };
            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error("audio validation timed out"));
            }, 5000);
            test.addEventListener("loadedmetadata", onMetadata);
            test.addEventListener("canplaythrough", onOk);
            test.addEventListener("error", onFail);
            test.src = dataUrl;
        });

    const onFileChosen = async () => {
        const file = fileInput.files?.[0];
        if (!file) return;

        stopPreview();

        if (file.size > MAX_CUSTOM_SKIP_SOUND_SIZE) {
            alert(chrome.i18n.getMessage("customSkipSoundTooLarge"));
        } else {
            const dataUrl = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as string);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(file);
            });

            try {
                await validateAudioDataUrl(dataUrl);
                Config.local.customSkipSound = { dataUrl, name: file.name };
                updateStatus();
            } catch (error) {
                alert(
                    error instanceof SoundTooLongError
                        ? chrome.i18n.getMessage("customSkipSoundTooLong", [String(MAX_CUSTOM_SKIP_SOUND_DURATION)])
                        : chrome.i18n.getMessage("customSkipSoundInvalid")
                );
            }
        }

        // 允许再次选择同一个文件
        fileInput.value = "";
    };

    chooseButton.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => void onFileChosen());
    playButton.addEventListener("click", preview);
    resetButton.addEventListener("click", () => {
        stopPreview();
        Config.local.customSkipSound = null;
        updateStatus();
    });
    Config.configLocalListeners.push(changes => {
        if (!changes.customSkipSound) return;
        stopPreview();
        updateStatus();
    });
    Config.configSyncListeners.push(changes => {
        if (changes.audioNotificationOnSkip && !Config.config.audioNotificationOnSkip) stopPreview();
    });

    updateStatus();
}

/**
 * Setup cache management functionality
 */
function setupCacheManagement(element: HTMLElement) {
    const refreshButton = element.querySelector("#refreshCacheStats") as HTMLElement;
    const clearButton = element.querySelector("#clearAllCache") as HTMLElement;

    // Initial cache stats load
    refreshCacheStats();

    // Setup refresh button
    refreshButton?.addEventListener("click", refreshCacheStats);

    // Setup clear button with confirmation
    clearButton?.addEventListener("click", () => {
        const confirmMessage = clearButton.getAttribute("data-confirm-message");
        if (confirmMessage && !confirm(chrome.i18n.getMessage(confirmMessage))) {
            return;
        }
        clearAllCache();
    });
}

/**
 * Refresh cache statistics display
 */
function refreshCacheStats() {
    // Only refresh if cache is enabled
    if (!Config.config?.enableCache) {
        updateCacheStatsDisplay({
            segments: { entryCount: 0, sizeBytes: 0, dailyStats: { date: "", hits: 0, sizeBytes: 0 } },
            videoLabels: { entryCount: 0, sizeBytes: 0, dailyStats: { date: "", hits: 0, sizeBytes: 0 } },
        });
        return;
    }

    chrome.runtime.sendMessage({ message: "getCacheStats" }, (response) => {
        if (response?.stats) {
            updateCacheStatsDisplay(response.stats);
        } else {
            // Show error or default values
            updateCacheStatsDisplay({
                segments: {
                    entryCount: 0,
                    sizeBytes: 0,
                    dailyStats: { date: "", hits: 0, sizeBytes: 0 },
                },
                videoLabels: {
                    entryCount: 0,
                    sizeBytes: 0,
                    dailyStats: { date: "", hits: 0, sizeBytes: 0 },
                },
            });
        }
    });
}

/**
 * Clear all cache and refresh display
 */
function clearAllCache() {
    chrome.runtime.sendMessage({ message: "clearAllCache" }, (response) => {
        const error = chrome.runtime.lastError;
        if (response?.ok) {
            showMessage(chrome.i18n.getMessage("clearAllCacheSuccess"), "success");
            refreshCacheStats(); // Refresh display after clearing
        } else {
            const detail = error?.message || response?.error;
            showMessage(
                `${chrome.i18n.getMessage("clearAllCacheFailed")}${detail ? `: ${detail}` : ""}`,
                "error"
            );
        }
    });
}

/**
 * Update cache statistics in the UI
 */
function updateCacheStatsDisplay(stats: { segments: CacheStats; videoLabels: CacheStats }) {
    const segmentSizeElement = document.getElementById("segmentCacheSize");
    const segmentEntriesElement = document.getElementById("segmentCacheEntries");
    const segmentHitsElement = document.getElementById("segmentCacheHits");
    const segmentDataRetrievedElement = document.getElementById("segmentCacheDataRetrieved");

    const videoLabelSizeElement = document.getElementById("videoLabelCacheSize");
    const videoLabelEntriesElement = document.getElementById("videoLabelCacheEntries");
    const videoLabelHitsElement = document.getElementById("videoLabelCacheHits");
    const videoLabelDataRetrievedElement = document.getElementById("videoLabelCacheDataRetrieved");

    const totalSizeElement = document.getElementById("totalCacheSize");
    const totalEntriesElement = document.getElementById("totalCacheEntries");
    const totalHitsElement = document.getElementById("totalCacheHits");
    const totalDataRetrievedElement = document.getElementById("totalCacheDataRetrieved");

    if (segmentSizeElement) {
        const sizeKB = Math.round(stats.segments.sizeBytes / 1024);
        segmentSizeElement.textContent = sizeKB.toString();
    }

    if (segmentEntriesElement) {
        segmentEntriesElement.textContent = stats.segments.entryCount.toString();
    }

    if (segmentHitsElement) {
        segmentHitsElement.textContent = stats.segments.dailyStats?.hits.toString();
    }

    if (segmentDataRetrievedElement) {
        segmentDataRetrievedElement.textContent = Math.round(stats.segments.dailyStats?.sizeBytes / 1024).toString();
    }

    if (videoLabelEntriesElement) {
        videoLabelEntriesElement.textContent = stats.videoLabels.entryCount.toString();
    }

    if (videoLabelSizeElement) {
        const sizeKB = Math.round(stats.videoLabels.sizeBytes / 1024);
        videoLabelSizeElement.textContent = sizeKB.toString();
    }

    if (videoLabelHitsElement) {
        videoLabelHitsElement.textContent = stats.videoLabels.dailyStats?.hits.toString();
    }

    if (videoLabelDataRetrievedElement) {
        videoLabelDataRetrievedElement.textContent = Math.round(
            stats.videoLabels.dailyStats?.sizeBytes / 1024
        ).toString();
    }

    if (videoLabelEntriesElement) {
        videoLabelEntriesElement.textContent = stats.videoLabels.entryCount.toString();
    }

    if (totalSizeElement) {
        const totalKB = Math.round((stats.segments.sizeBytes + stats.videoLabels.sizeBytes) / 1024);
        totalSizeElement.textContent = totalKB.toString();
    }

    if (totalEntriesElement) {
        totalEntriesElement.textContent = (stats.segments.entryCount + stats.videoLabels.entryCount).toString();
    }

    if (totalHitsElement) {
        totalHitsElement.textContent = (
            stats.segments.dailyStats?.hits + stats.videoLabels.dailyStats?.hits
        ).toString();
    }

    if (totalDataRetrievedElement) {
        totalDataRetrievedElement.textContent = Math.round(
            (stats.segments.dailyStats?.sizeBytes + stats.videoLabels.dailyStats?.sizeBytes) / 1024
        ).toString();
    }
}
