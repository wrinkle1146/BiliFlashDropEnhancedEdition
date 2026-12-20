import * as React from "react";
import { isWasmAllowed } from "../../ai/capability";
import { tLocalAi } from "../../ai/i18n";
import type { TransferProgress } from "../../ai/modelStore";
import type { DeviceCaps, LocalAiDevice, LocalAiDevicePreference } from "../../ai/types";
import {
    isValidMirrorUrl,
    MODELSCOPE_HOST,
    MODELSCOPE_REVISION,
    normalizeWhisperModelHost,
    resolveModelScopeRepo,
    WhisperModelHost,
} from "../../ai/urls";
import {
    hasDouyinHostPermission,
    requestDouyinHostPermission,
    revokeDouyinHostPermission,
} from "../../ai/whisper/douyinScripting";
import {
    getWhisperModelSpec,
    normalizeWhisperModelId,
    resolveWhisperExecution,
    WHISPER_MODEL_ORDER,
    WHISPER_MODELS,
} from "../../ai/whisper/models";
import {
    clearCachedWhisperModel,
    downloadWhisperModelToCache,
    importLocalWhisperFilesToCache,
    inspectAllCachedWhisperModels,
} from "../../ai/whisper/modelStore";
import type { CachedWhisperModelStatus, WhisperModelId } from "../../ai/whisper/types";
import Config from "../../config";
import {
    AcquireTab,
    formatBytes,
    InstalledWeightChip,
    InstalledWeightChipsBar,
    LocalImportControls,
    ModelAcquireTabs,
    ModelTransferProgressCard,
    sendRuntimeMessage,
} from "./ModelAcquireParts";

function getWhisperModelNote(modelId: WhisperModelId): string {
    switch (modelId) {
        case "onnx-community/whisper-tiny":
            return tLocalAi("whisperNoteTiny");
        case "onnx-community/whisper-base":
            return tLocalAi("whisperNoteBase");
        case "onnx-community/whisper-small":
            return tLocalAi("whisperNoteSmall");
        case "onnx-community/whisper-large-v3-turbo":
            return tLocalAi("whisperNoteLargeV3Turbo");
    }
}

export interface WhisperSettingsSectionProps {
    readonly caps: DeviceCaps | null;
    readonly parentDisabled: boolean;
}

export const WhisperSettingsSection: React.FC<WhisperSettingsSectionProps> = ({
    caps,
    parentDisabled,
}) => {
    const wasmAllowed = isWasmAllowed();
    const [whisperEnabled, setWhisperEnabled] = React.useState<boolean>(() =>
        Boolean(Config.config.whisperEnabled)
    );
    const [modelId, setModelId] = React.useState<WhisperModelId>(() =>
        normalizeWhisperModelId(Config.config.whisperModelId)
    );
    const [devicePref, setDevicePref] = React.useState<LocalAiDevicePreference>(
        () => Config.config.whisperDevicePreference || "auto"
    );
    const [modelHost, setModelHost] = React.useState<WhisperModelHost>(() =>
        normalizeWhisperModelHost(Config.config.whisperModelHost)
    );
    const [modelScopeRepo, setModelScopeRepo] = React.useState<string>(
        () => Config.config.whisperModelScopeRepo || ""
    );
    const [customUrl, setCustomUrl] = React.useState<string>(
        () => Config.config.whisperCustomMirrorUrl || "http://127.0.0.1:8780"
    );
    const [acquireTab, setAcquireTab] = React.useState<AcquireTab>("download");
    const [language, setLanguage] = React.useState<string>(() => Config.config.whisperLanguage || "zh");
    const [cacheTtlHours, setCacheTtlHours] = React.useState<number>(
        () => Config.config.whisperCacheTTLHours ?? 168
    );

    // Bilibili long video confirmation threshold (stored in seconds; UI edits minutes, or 0 / -1)
    const [biliThresholdMin, setBiliThresholdMin] = React.useState<string>(() => {
        const sec = Config.config.bilibiliLongVideoThresholdSec ?? 600;
        if (sec <= 0) return String(sec);
        return String(Math.round(sec / 60));
    });

    // Douyin support & trigger policy
    const [douyinEnabled, setDouyinEnabled] = React.useState<boolean>(() =>
        Boolean(Config.config.douyinEnabled)
    );
    const [douyinDelaySec, setDouyinDelaySec] = React.useState<number>(
        () => Config.config.douyinTriggerDelaySec ?? 8
    );
    const [douyinMinDurSec, setDouyinMinDurSec] = React.useState<number>(
        () => Config.config.douyinMinVideoDurationSec ?? 20
    );
    const [douyinMinRatioPct, setDouyinMinRatioPct] = React.useState<number>(
        () => Config.config.douyinMinPlayRatioPct ?? 10
    );

    const [cacheMap, setCacheMap] = React.useState<Record<WhisperModelId, CachedWhisperModelStatus> | null>(
        null
    );
    const [busy, setBusy] = React.useState<boolean>(false);
    const [progress, setProgress] = React.useState<TransferProgress | null>(null);
    const [statusMsg, setStatusMsg] = React.useState<string>("");
    const [errorMsg, setErrorMsg] = React.useState<string>("");
    const abortRef = React.useRef<AbortController | null>(null);

    const refreshCache = React.useCallback(async () => {
        try {
            const statuses = await inspectAllCachedWhisperModels(caches);
            setCacheMap(statuses);
        } catch {
            // Ignore in environments without Cache Storage.
        }
    }, []);

    React.useEffect(() => {
        const handleBeforeUnload = () => abortRef.current?.abort();
        window.addEventListener("beforeunload", handleBeforeUnload);
        return () => {
            window.removeEventListener("beforeunload", handleBeforeUnload);
            abortRef.current?.abort();
        };
    }, []);

    React.useEffect(() => {
        void refreshCache();
        void hasDouyinHostPermission().then((granted) => {
            if (Config.config.douyinEnabled && !granted) {
                setDouyinEnabled(false);
                Config.config.douyinEnabled = false;
            }
        });
    }, [refreshCache]);

    const effectiveCaps = caps ?? { webgpu: false };
    const resolvedPlan = resolveWhisperExecution({
        modelId,
        devicePreference: devicePref,
        caps: effectiveCaps,
        wasmAllowed,
    });
    const downloadTargetDevice: LocalAiDevice =
        resolvedPlan?.device ?? (effectiveCaps.webgpu ? "webgpu" : "wasm");
    const downloadTargetModelId: WhisperModelId = resolvedPlan?.modelId ?? modelId;

    const previewMsRepo = resolveModelScopeRepo(downloadTargetModelId, modelScopeRepo);

    const handleDownloadWhisper = async () => {
        setErrorMsg("");
        setStatusMsg("");
        const normalizedHost = normalizeWhisperModelHost(modelHost);
        if (normalizedHost === "custom" && !isValidMirrorUrl(customUrl)) {
            setErrorMsg(tLocalAi("invalidCustomUrl"));
            return;
        }

        const targetSpec = getWhisperModelSpec(downloadTargetModelId);
        if (!targetSpec.supportedDevices.includes(downloadTargetDevice)) {
            setErrorMsg(tLocalAi("whisperDeviceUnsupported"));
            return;
        }

        Config.config.whisperModelHost = normalizedHost;
        Config.config.whisperModelScopeRepo = modelScopeRepo.trim();
        Config.config.whisperCustomMirrorUrl = customUrl.trim();

        const ac = new AbortController();
        abortRef.current = ac;
        setBusy(true);
        setProgress(null);

        try {
            const res = await downloadWhisperModelToCache({
                modelId: downloadTargetModelId,
                device: downloadTargetDevice,
                host: normalizedHost,
                modelScopeRepo: modelScopeRepo.trim() || undefined,
                customHostUrl: customUrl.trim() || undefined,
                onProgress: (p) => setProgress(p),
                signal: ac.signal,
            });
            await refreshCache();
            setStatusMsg(
                tLocalAi("whisperDownloadSuccess", [
                    targetSpec.label,
                    downloadTargetDevice.toUpperCase(),
                    formatBytes(res.totalBytes),
                ])
            );
        } catch (err) {
            if ((err as { name?: string })?.name === "AbortError") {
                setStatusMsg(tLocalAi("downloadCancelled"));
            } else {
                setErrorMsg(err instanceof Error ? err.message : String(err));
            }
        } finally {
            abortRef.current = null;
            setBusy(false);
            setProgress(null);
        }
    };

    const handleLocalFiles = async (fileList: FileList | null) => {
        if (!fileList || fileList.length === 0) return;
        setErrorMsg("");
        setStatusMsg("");
        const ac = new AbortController();
        abortRef.current = ac;
        setBusy(true);
        setProgress(null);

        try {
            const res = await importLocalWhisperFilesToCache({
                modelId,
                files: Array.from(fileList),
                onProgress: (p) => setProgress(p),
                signal: ac.signal,
            });
            await refreshCache();
            setStatusMsg(
                tLocalAi("whisperImportSuccess", [
                    getWhisperModelSpec(modelId).label,
                    res.installedDevices.map((d) => d.toUpperCase()).join(" / "),
                    formatBytes(res.totalBytes),
                ])
            );
        } catch (err) {
            if ((err as { name?: string })?.name === "AbortError") {
                setStatusMsg(tLocalAi("importCancelled"));
            } else {
                setErrorMsg(err instanceof Error ? err.message : String(err));
            }
        } finally {
            abortRef.current = null;
            setBusy(false);
            setProgress(null);
        }
    };

    const handleDeleteWhisperWeights = async (targetModelId: WhisperModelId, device?: LocalAiDevice) => {
        setErrorMsg("");
        setStatusMsg("");
        try {
            await clearCachedWhisperModel({ modelId: targetModelId, device });
            await refreshCache();
            await sendRuntimeMessage({ message: "localAiInvalidate" }).catch(() => undefined);
            const label = device
                ? `${getWhisperModelSpec(targetModelId).shortName} (${device.toUpperCase()})`
                : getWhisperModelSpec(targetModelId).label;
            setStatusMsg(tLocalAi("whisperWeightsCleared", label));
        } catch (err) {
            setErrorMsg(err instanceof Error ? err.message : String(err));
        }
    };

    const handleClearTranscriptCache = async () => {
        setErrorMsg("");
        setStatusMsg("");
        try {
            await sendRuntimeMessage({ message: "whisperClearCache" });
            setStatusMsg(tLocalAi("whisperTranscriptCacheCleared"));
        } catch (err) {
            setErrorMsg(err instanceof Error ? err.message : String(err));
        }
    };

    const handleToggleDouyin = async (next: boolean) => {
        setErrorMsg("");
        setStatusMsg("");
        if (next) {
            const granted = await requestDouyinHostPermission();
            if (!granted) {
                setErrorMsg(tLocalAi("whisperDouyinPermissionDenied"));
                return;
            }
            setDouyinEnabled(true);
            Config.config.douyinEnabled = true;
            const res = await sendRuntimeMessage<{ ok: boolean; reason?: string }>({
                message: "whisperSyncDouyinScripts",
                enabled: true,
            }).catch(() => ({ ok: false, reason: "ipc-failed" }));
            if (!res.ok) {
                setErrorMsg(tLocalAi("whisperDouyinSyncFailed", res.reason || ""));
            } else {
                setStatusMsg(tLocalAi("whisperDouyinEnabledMsg"));
            }
        } else {
            setDouyinEnabled(false);
            Config.config.douyinEnabled = false;
            await sendRuntimeMessage({
                message: "whisperSyncDouyinScripts",
                enabled: false,
            }).catch(() => undefined);
            await revokeDouyinHostPermission().catch(() => undefined);
            setStatusMsg(tLocalAi("whisperDouyinDisabledMsg"));
        }
    };

    const handleBiliThresholdChange = (raw: string) => {
        setBiliThresholdMin(raw);
        const trimmed = raw.trim();
        if (trimmed === "" || trimmed === "-") return;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return;
        if (parsed < 0) {
            Config.config.bilibiliLongVideoThresholdSec = -1;
        } else if (parsed === 0) {
            Config.config.bilibiliLongVideoThresholdSec = 0;
        } else {
            Config.config.bilibiliLongVideoThresholdSec = Math.round(parsed * 60);
        }
    };

    const installedChips: InstalledWeightChip[] = [];
    if (cacheMap) {
        for (const id of WHISPER_MODEL_ORDER) {
            const status = cacheMap[id];
            if (!status?.ready) continue;
            const spec = WHISPER_MODELS[id];
            for (const dev of status.installedDevices) {
                const label = `${spec.shortName} · ${dev.toUpperCase()}`;
                installedChips.push({
                    key: `${id}:${dev}`,
                    label,
                    sizeBytes: status.deviceBytes[dev] ?? 0,
                    removeTitle: tLocalAi("deleteVariantTitle", label),
                    onRemove: () => void handleDeleteWhisperWeights(id, dev),
                });
            }
        }
    }

    return (
        <section
            id="whisperSettingsSection"
            className="local-ai-section"
            data-inactive={parentDisabled ? "true" : "false"}
        >
            <div className={`local-ai-section-header is-split${whisperEnabled ? "" : " is-flush"}`}>
                <div className="local-ai-section-copy">
                    <h3 className="local-ai-section-title">{tLocalAi("whisperSectionTitle")}</h3>
                    <p className="small-description">{tLocalAi("whisperSectionDesc")}</p>
                </div>
                <label
                    className={`local-ai-master-switch is-compact${whisperEnabled ? " is-enabled" : ""}`}
                    htmlFor="whisperEnabled"
                    title={tLocalAi("whisperSectionTitle")}
                >
                    <span className="switch">
                        <input
                            id="whisperEnabled"
                            type="checkbox"
                            aria-label={tLocalAi("whisperSectionTitle")}
                            checked={whisperEnabled}
                            onChange={(e) => {
                                const next = e.target.checked;
                                setWhisperEnabled(next);
                                Config.config.whisperEnabled = next;
                            }}
                        />
                        <span className="slider round"></span>
                    </span>
                    <span className="local-ai-master-switch-text">
                        {whisperEnabled ? tLocalAi("masterSwitchOn") : tLocalAi("masterSwitchOff")}
                    </span>
                </label>
            </div>

            {whisperEnabled && (
                <>
                    {/* Shared Installed Weights Shelf */}
                    <InstalledWeightChipsBar
                        chips={installedChips}
                        emptyText={tLocalAi("whisperNoWeightsInstalled")}
                        disabled={busy}
                    />

                    {/* Primary Whisper Preferences */}
                    <div className="local-ai-form-grid">
                        <div className="local-ai-field is-wide">
                            <label className="local-ai-field-label" htmlFor="whisperModelId">
                                {tLocalAi("whisperModelLabel")}
                            </label>
                            <select
                                id="whisperModelId"
                                className="optionsSelector"
                                value={modelId}
                                disabled={busy}
                                onChange={(e) => {
                                    const next = normalizeWhisperModelId(e.target.value);
                                    setModelId(next);
                                    Config.config.whisperModelId = next;
                                }}
                            >
                                {WHISPER_MODEL_ORDER.map((id) => {
                                    const spec = WHISPER_MODELS[id];
                                    const st = cacheMap?.[id];
                                    const installedTag =
                                        st?.ready && st.installedDevices.length > 0
                                            ? ` [${st.installedDevices.join("/")}]`
                                            : "";
                                    const sizeText =
                                        spec.wasmBytes > 0
                                            ? `${formatBytes(spec.wasmBytes)} WASM / ${formatBytes(spec.webgpuBytes)} WebGPU`
                                            : `${formatBytes(spec.webgpuBytes)} WebGPU only`;
                                    return (
                                        <option key={id} value={id}>
                                            {spec.label} ({sizeText}){installedTag}
                                        </option>
                                    );
                                })}
                            </select>
                            <div className="local-ai-hint-box local-ai-field-help">
                                <div className="local-ai-hint-primary">
                                    {getWhisperModelNote(modelId)}
                                </div>
                                {resolvedPlan?.downgradedFrom && (
                                    <div>{tLocalAi("whisperTurboDowngradeHint")}</div>
                                )}
                            </div>
                        </div>

                        <label className="local-ai-field" htmlFor="whisperDevicePreference">
                            <span className="local-ai-field-label">{tLocalAi("whisperDeviceLabel")}</span>
                            <select
                                id="whisperDevicePreference"
                                className="optionsSelector"
                                value={devicePref}
                                disabled={busy}
                                onChange={(e) => {
                                    const next = e.target.value as LocalAiDevicePreference;
                                    setDevicePref(next);
                                    Config.config.whisperDevicePreference = next;
                                }}
                            >
                                <option value="auto">{tLocalAi("deviceAuto")}</option>
                                <option value="webgpu">{tLocalAi("deviceWebGpu")}</option>
                                <option value="wasm" disabled={!wasmAllowed}>
                                    {wasmAllowed
                                        ? tLocalAi("deviceWasm")
                                        : tLocalAi("deviceWasmDisabledOption")}
                                </option>
                            </select>
                        </label>

                        <label className="local-ai-field" htmlFor="whisperLanguage">
                            <span className="local-ai-field-label">{tLocalAi("whisperLanguageLabel")}</span>
                            <select
                                id="whisperLanguage"
                                className="optionsSelector"
                                value={language}
                                onChange={(e) => {
                                    setLanguage(e.target.value);
                                    Config.config.whisperLanguage = e.target.value;
                                }}
                            >
                                <option value="zh">{tLocalAi("whisperLangZh")}</option>
                                <option value="en">{tLocalAi("whisperLangEn")}</option>
                                <option value="ja">{tLocalAi("whisperLangJa")}</option>
                            </select>
                        </label>

                        <label className="local-ai-field" htmlFor="whisperCacheTTLHours">
                            <span className="local-ai-field-label">{tLocalAi("whisperCacheTtlLabel")}</span>
                            <select
                                id="whisperCacheTTLHours"
                                className="optionsSelector"
                                value={String(cacheTtlHours)}
                                onChange={(e) => {
                                    const next = Number(e.target.value);
                                    setCacheTtlHours(next);
                                    Config.config.whisperCacheTTLHours = next;
                                }}
                            >
                                <option value="24">{tLocalAi("whisperCacheTtl1d")}</option>
                                <option value="168">{tLocalAi("whisperCacheTtl7d")}</option>
                                <option value="720">{tLocalAi("whisperCacheTtl30d")}</option>
                                <option value="0">{tLocalAi("whisperCacheTtlForever")}</option>
                            </select>
                        </label>

                        <label className="local-ai-field" htmlFor="bilibiliLongVideoThresholdMin">
                            <span className="local-ai-field-label">
                                {tLocalAi("whisperBiliThresholdLabel")}
                            </span>
                            <input
                                id="bilibiliLongVideoThresholdMin"
                                type="number"
                                min={-1}
                                max={600}
                                step={1}
                                className="option-text-box"
                                value={biliThresholdMin}
                                onChange={(e) => handleBiliThresholdChange(e.target.value)}
                            />
                        </label>

                        <p className="small-description local-ai-field is-wide">
                            {tLocalAi("whisperBiliThresholdHint")}
                        </p>
                    </div>

                    {/* Weight Acquisition: Online Download (incl. ModelScope) vs Local File Import */}
                    <div className="local-ai-subsection">
                        <ModelAcquireTabs
                            value={acquireTab}
                            onChange={setAcquireTab}
                            downloadTabId="whisperTabDownload"
                            importTabId="whisperTabImport"
                            downloadPanelId="whisperTabPanelDownload"
                            importPanelId="whisperTabPanelImport"
                        />

                        <div
                            id="whisperTabPanelDownload"
                            role="tabpanel"
                            aria-labelledby="whisperTabDownload"
                            className="local-ai-tabpanel"
                            hidden={acquireTab !== "download"}
                        >
                            <div className="local-ai-form-grid">
                                <label className="local-ai-field is-wide" htmlFor="whisperModelHost">
                                    <span className="local-ai-field-label">
                                        {tLocalAi("downloadHostLabel")}
                                    </span>
                                    <select
                                        id="whisperModelHost"
                                        className="optionsSelector"
                                        value={modelHost}
                                        disabled={busy}
                                        onChange={(e) => {
                                            const next = normalizeWhisperModelHost(e.target.value);
                                            setModelHost(next);
                                            Config.config.whisperModelHost = next;
                                        }}
                                    >
                                        <option value="auto">{tLocalAi("whisperHostAuto")}</option>
                                        <option value="modelscope">{tLocalAi("hostModelScope")}</option>
                                        <option value="hf-mirror">{tLocalAi("hostHfMirror")}</option>
                                        <option value="huggingface">{tLocalAi("hostHuggingFace")}</option>
                                        <option value="custom">{tLocalAi("hostCustom")}</option>
                                    </select>
                                </label>

                                {modelHost === "modelscope" && (
                                    <div className="local-ai-field is-wide">
                                        <label
                                            className="local-ai-field-label"
                                            htmlFor="whisperModelScopeRepo"
                                        >
                                            {tLocalAi("whisperModelScopeRepoLabel")}
                                        </label>
                                        <input
                                            id="whisperModelScopeRepo"
                                            className="option-text-box"
                                            type="text"
                                            value={modelScopeRepo}
                                            disabled={busy}
                                            placeholder="your-name"
                                            onChange={(e) => setModelScopeRepo(e.target.value)}
                                            onBlur={() => {
                                                Config.config.whisperModelScopeRepo = modelScopeRepo.trim();
                                            }}
                                        />
                                        <span className="small-description">
                                            {tLocalAi(
                                                "whisperModelScopeRepoHint",
                                                `${MODELSCOPE_HOST}${previewMsRepo}/resolve/${MODELSCOPE_REVISION}/`
                                            )}
                                        </span>
                                    </div>
                                )}

                                {modelHost === "custom" && (
                                    <label className="local-ai-field is-wide" htmlFor="whisperCustomMirrorUrl">
                                        <span className="local-ai-field-label">
                                            {tLocalAi("customUrlLabel")}
                                        </span>
                                        <input
                                            id="whisperCustomMirrorUrl"
                                            className="option-text-box"
                                            type="text"
                                            value={customUrl}
                                            disabled={busy}
                                            placeholder="http://127.0.0.1:8780"
                                            onChange={(e) => setCustomUrl(e.target.value)}
                                            onBlur={() => {
                                                Config.config.whisperCustomMirrorUrl = customUrl.trim();
                                            }}
                                        />
                                    </label>
                                )}
                            </div>

                            <div className="local-ai-actions-row">
                                <button
                                    type="button"
                                    id="whisperDownloadBtn"
                                    className="local-ai-btn is-primary"
                                    disabled={busy}
                                    onClick={() => void handleDownloadWhisper()}
                                >
                                    {tLocalAi("whisperDownloadBtn", [
                                        WHISPER_MODELS[downloadTargetModelId].shortName,
                                        downloadTargetDevice.toUpperCase(),
                                    ])}
                                </button>
                                {busy && !progress && (
                                    <button
                                        type="button"
                                        className="local-ai-btn is-danger"
                                        onClick={() => abortRef.current?.abort()}
                                    >
                                        {tLocalAi("cancelBtn")}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    id="whisperClearCacheBtn"
                                    className="local-ai-btn"
                                    disabled={busy}
                                    onClick={() => void handleClearTranscriptCache()}
                                >
                                    {tLocalAi("whisperClearTranscriptCacheBtn")}
                                </button>
                            </div>
                        </div>

                        <div
                            id="whisperTabPanelImport"
                            role="tabpanel"
                            aria-labelledby="whisperTabImport"
                            className="local-ai-tabpanel"
                            hidden={acquireTab !== "import"}
                        >
                            <LocalImportControls
                                description={tLocalAi("whisperImportDesc")}
                                folderButtonId="whisperImportFolder"
                                filesButtonId="whisperImportFiles"
                                busy={busy}
                                showInlineCancel={busy && !progress}
                                onFilesSelected={(files) => void handleLocalFiles(files)}
                                onCancel={() => abortRef.current?.abort()}
                            />
                        </div>

                        {progress && (
                            <ModelTransferProgressCard
                                progress={progress}
                                onCancel={() => abortRef.current?.abort()}
                            />
                        )}
                    </div>

                    {/* Douyin Web Integration & Trigger Policy */}
                    <div className="local-ai-subsection">
                        <div className={`local-ai-section-header is-split${douyinEnabled ? "" : " is-flush"}`}>
                            <div className="local-ai-section-copy">
                                <h4 className="local-ai-section-title">
                                    {tLocalAi("whisperDouyinTitle")}
                                </h4>
                                <p className="small-description">{tLocalAi("whisperDouyinDesc")}</p>
                            </div>
                            <label
                                className={`local-ai-master-switch is-compact${douyinEnabled ? " is-enabled" : ""}`}
                                htmlFor="douyinEnabled"
                                title={tLocalAi("whisperDouyinTitle")}
                            >
                                <span className="switch">
                                    <input
                                        id="douyinEnabled"
                                        type="checkbox"
                                        aria-label={tLocalAi("whisperDouyinTitle")}
                                        checked={douyinEnabled}
                                        onChange={(e) => void handleToggleDouyin(e.target.checked)}
                                    />
                                    <span className="slider round"></span>
                                </span>
                                <span className="local-ai-master-switch-text">
                                    {douyinEnabled ? tLocalAi("masterSwitchOn") : tLocalAi("masterSwitchOff")}
                                </span>
                            </label>
                        </div>

                        {douyinEnabled && (
                            <div className="local-ai-form-grid is-three-col">
                                <label className="local-ai-field" htmlFor="douyinTriggerDelaySec">
                                    <span className="local-ai-field-label">
                                        {tLocalAi("whisperDouyinDelayLabel")}
                                    </span>
                                    <select
                                        id="douyinTriggerDelaySec"
                                        className="optionsSelector"
                                        value={String(douyinDelaySec)}
                                        onChange={(e) => {
                                            const next = Number(e.target.value);
                                            setDouyinDelaySec(next);
                                            Config.config.douyinTriggerDelaySec = next;
                                        }}
                                    >
                                        <option value="4">4s</option>
                                        <option value="8">8s ({tLocalAi("whisperDefaultTag")})</option>
                                        <option value="15">15s</option>
                                        <option value="30">30s</option>
                                    </select>
                                </label>

                                <label className="local-ai-field" htmlFor="douyinMinVideoDurationSec">
                                    <span className="local-ai-field-label">
                                        {tLocalAi("whisperDouyinMinDurLabel")}
                                    </span>
                                    <select
                                        id="douyinMinVideoDurationSec"
                                        className="optionsSelector"
                                        value={String(douyinMinDurSec)}
                                        onChange={(e) => {
                                            const next = Number(e.target.value);
                                            setDouyinMinDurSec(next);
                                            Config.config.douyinMinVideoDurationSec = next;
                                        }}
                                    >
                                        <option value="15">15s</option>
                                        <option value="20">20s ({tLocalAi("whisperDefaultTag")})</option>
                                        <option value="30">30s</option>
                                        <option value="60">60s</option>
                                    </select>
                                </label>

                                <label className="local-ai-field" htmlFor="douyinMinPlayRatioPct">
                                    <span className="local-ai-field-label">
                                        {tLocalAi("whisperDouyinMinRatioLabel")}
                                    </span>
                                    <select
                                        id="douyinMinPlayRatioPct"
                                        className="optionsSelector"
                                        value={String(douyinMinRatioPct)}
                                        onChange={(e) => {
                                            const next = Number(e.target.value);
                                            setDouyinMinRatioPct(next);
                                            Config.config.douyinMinPlayRatioPct = next;
                                        }}
                                    >
                                        <option value="5">5%</option>
                                        <option value="10">10% ({tLocalAi("whisperDefaultTag")})</option>
                                        <option value="20">20%</option>
                                    </select>
                                </label>
                            </div>
                        )}
                    </div>

                    {statusMsg && (
                        <div className="local-ai-feedback is-success" role="status">
                            {statusMsg}
                        </div>
                    )}
                    {errorMsg && (
                        <div className="local-ai-feedback is-error" role="alert">
                            {tLocalAi("errorPrefix", errorMsg)}
                        </div>
                    )}
                </>
            )}
        </section>
    );
};
