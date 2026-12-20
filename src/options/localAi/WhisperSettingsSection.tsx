import * as React from "react";
import { isWasmAllowed } from "../../ai/capability";
import { tLocalAi } from "../../ai/i18n";
import type { TransferProgress } from "../../ai/modelStore";
import type { DeviceCaps, LocalAiDevice, LocalAiDevicePreference, LocalAiModelHost } from "../../ai/types";
import { isValidMirrorUrl, normalizeModelHost } from "../../ai/urls";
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
    inspectAllCachedWhisperModels,
} from "../../ai/whisper/modelStore";
import type { CachedWhisperModelStatus, WhisperModelId } from "../../ai/whisper/types";
import Config from "../../config";

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${Math.round(bytes)} B`;
}

function sendRuntimeMessage<T>(payload: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(payload, (resp) => {
            const err = chrome.runtime.lastError;
            if (err) {
                reject(new Error(err.message));
                return;
            }
            resolve(resp as T);
        });
    });
}

export interface WhisperSettingsSectionProps {
    readonly caps: DeviceCaps | null;
    readonly modelHost: LocalAiModelHost;
    readonly customMirrorUrl: string;
    readonly parentDisabled: boolean;
}

export const WhisperSettingsSection: React.FC<WhisperSettingsSectionProps> = ({
    caps,
    modelHost,
    customMirrorUrl,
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
    const [downloading, setDownloading] = React.useState<boolean>(false);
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
        void refreshCache();
        void hasDouyinHostPermission().then((granted) => {
            if (Config.config.douyinEnabled && !granted) {
                setDouyinEnabled(false);
                Config.config.douyinEnabled = false;
            }
        });
    }, [refreshCache]);

    const currentSpec = getWhisperModelSpec(modelId);
    const currentStatus = cacheMap?.[modelId] ?? null;
    const effectiveCaps = caps ?? { webgpu: false };
    const resolvedPlan = resolveWhisperExecution({
        modelId,
        devicePreference: devicePref,
        caps: effectiveCaps,
        wasmAllowed,
    });
    const downloadTargetDevice: LocalAiDevice = resolvedPlan?.device ?? (effectiveCaps.webgpu ? "webgpu" : "wasm");
    const downloadTargetModelId: WhisperModelId = resolvedPlan?.modelId ?? modelId;

    const handleDownloadWhisper = async () => {
        setErrorMsg("");
        setStatusMsg("");
        const normalizedHost = normalizeModelHost(modelHost);
        if (normalizedHost === "custom" && !isValidMirrorUrl(customMirrorUrl)) {
            setErrorMsg(tLocalAi("invalidCustomUrl"));
            return;
        }

        const targetSpec = getWhisperModelSpec(downloadTargetModelId);
        if (!targetSpec.supportedDevices.includes(downloadTargetDevice)) {
            setErrorMsg(tLocalAi("whisperDeviceUnsupported"));
            return;
        }

        const ac = new AbortController();
        abortRef.current = ac;
        setDownloading(true);
        setProgress(null);

        try {
            const res = await downloadWhisperModelToCache({
                modelId: downloadTargetModelId,
                device: downloadTargetDevice,
                host: normalizedHost,
                customHostUrl: customMirrorUrl.trim() || undefined,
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
                setErrorMsg(
                    tLocalAi("downloadFailed", err instanceof Error ? err.message : String(err))
                );
            }
        } finally {
            abortRef.current = null;
            setDownloading(false);
            setProgress(null);
        }
    };

    const handleDeleteWhisperWeights = async () => {
        setErrorMsg("");
        setStatusMsg("");
        try {
            await clearCachedWhisperModel({ modelId });
            await refreshCache();
            await sendRuntimeMessage({ message: "localAiInvalidate" }).catch(() => undefined);
            setStatusMsg(tLocalAi("whisperWeightsCleared", currentSpec.label));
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

    const progressPct =
        progress && progress.totalBytes > 0
            ? Math.min(100, Math.round((progress.bytes / progress.totalBytes) * 100))
            : 0;

    return (
        <section
            id="whisperSettingsSection"
            className={`local-ai-section${parentDisabled ? " is-muted" : ""}`}
        >
            <div className="local-ai-section-header">
                <div className="local-ai-section-title-group">
                    <h3 className="local-ai-section-title">{tLocalAi("whisperSectionTitle")}</h3>
                    <p className="local-ai-section-desc">{tLocalAi("whisperSectionDesc")}</p>
                </div>
                <label className="local-ai-toggle" htmlFor="whisperEnabled">
                    <input
                        id="whisperEnabled"
                        type="checkbox"
                        checked={whisperEnabled}
                        onChange={(e) => {
                            const next = e.target.checked;
                            setWhisperEnabled(next);
                            Config.config.whisperEnabled = next;
                        }}
                    />
                    <span className="local-ai-toggle-track" aria-hidden="true" />
                    <span className="local-ai-toggle-label">
                        {whisperEnabled ? tLocalAi("toggleOn") : tLocalAi("toggleOff")}
                    </span>
                </label>
            </div>

            {whisperEnabled && (
                <>
                    <div className="local-ai-form-grid">
                        <label className="local-ai-field is-wide" htmlFor="whisperModelId">
                            <span className="local-ai-field-label">{tLocalAi("whisperModelLabel")}</span>
                            <select
                                id="whisperModelId"
                                className="optionsSelector"
                                value={modelId}
                                disabled={downloading}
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
                            <span className="local-ai-field-hint">
                                {currentSpec.note}
                                {resolvedPlan?.downgradedFrom
                                    ? ` · ${tLocalAi("whisperTurboDowngradeHint")}`
                                    : ""}
                            </span>
                        </label>

                        <label className="local-ai-field" htmlFor="whisperDevicePreference">
                            <span className="local-ai-field-label">{tLocalAi("whisperDeviceLabel")}</span>
                            <select
                                id="whisperDevicePreference"
                                className="optionsSelector"
                                value={devicePref}
                                disabled={downloading}
                                onChange={(e) => {
                                    const next = e.target.value as LocalAiDevicePreference;
                                    setDevicePref(next);
                                    Config.config.whisperDevicePreference = next;
                                }}
                            >
                                <option value="auto">{tLocalAi("deviceAutoOption")}</option>
                                <option value="webgpu">{tLocalAi("deviceWebGpuOption")}</option>
                                <option value="wasm" disabled={!wasmAllowed}>
                                    {wasmAllowed
                                        ? tLocalAi("deviceWasmOption")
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

                        <label className="local-ai-field is-wide" htmlFor="bilibiliLongVideoThresholdMin">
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
                            <span className="local-ai-field-hint">
                                {tLocalAi("whisperBiliThresholdHint")}
                            </span>
                        </label>
                    </div>

                    <div className="local-ai-actions-row" style={{ marginTop: "12px", display: "flex", gap: "8px", flexWrap: "wrap" }}>
                        {!downloading ? (
                            <button
                                type="button"
                                id="whisperDownloadBtn"
                                className="local-ai-btn is-primary"
                                onClick={() => void handleDownloadWhisper()}
                            >
                                {tLocalAi("whisperDownloadBtn", [
                                    WHISPER_MODELS[downloadTargetModelId].shortName,
                                    downloadTargetDevice.toUpperCase(),
                                ])}
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="local-ai-btn is-danger"
                                onClick={() => abortRef.current?.abort()}
                            >
                                {tLocalAi("cancelBtn")}
                            </button>
                        )}
                        {currentStatus && currentStatus.totalBytes > 0 && (
                            <button
                                type="button"
                                className="local-ai-btn is-danger"
                                disabled={downloading}
                                onClick={() => void handleDeleteWhisperWeights()}
                            >
                                {tLocalAi("whisperDeleteWeightsBtn")}
                            </button>
                        )}
                        <button
                            type="button"
                            id="whisperClearCacheBtn"
                            className="local-ai-btn"
                            disabled={downloading}
                            onClick={() => void handleClearTranscriptCache()}
                        >
                            {tLocalAi("whisperClearTranscriptCacheBtn")}
                        </button>
                    </div>

                    {downloading && progress && (
                        <div className="local-ai-progress-wrap" style={{ marginTop: "10px" }}>
                            <div className="local-ai-progress-meta">
                                <span>
                                    {progress.path} ({progress.fileIndex}/{progress.fileCount})
                                </span>
                                <span>
                                    {formatBytes(progress.bytes)} / {formatBytes(progress.totalBytes)} ({progressPct}%)
                                </span>
                            </div>
                            <div className="local-ai-progress-bar">
                                <div className="local-ai-progress-fill" style={{ width: `${progressPct}%` }} />
                            </div>
                        </div>
                    )}

                    {/* Douyin Web Integration & Trigger Policy */}
                    <div style={{ marginTop: "16px", paddingTop: "12px", borderTop: "1px solid rgba(128,128,128,0.2)" }}>
                        <div className="local-ai-section-header" style={{ marginBottom: "8px" }}>
                            <div className="local-ai-section-title-group">
                                <h4 className="local-ai-section-title" style={{ fontSize: "14px" }}>
                                    {tLocalAi("whisperDouyinTitle")}
                                </h4>
                                <p className="local-ai-section-desc">{tLocalAi("whisperDouyinDesc")}</p>
                            </div>
                            <label className="local-ai-toggle" htmlFor="douyinEnabled">
                                <input
                                    id="douyinEnabled"
                                    type="checkbox"
                                    checked={douyinEnabled}
                                    onChange={(e) => void handleToggleDouyin(e.target.checked)}
                                />
                                <span className="local-ai-toggle-track" aria-hidden="true" />
                                <span className="local-ai-toggle-label">
                                    {douyinEnabled ? tLocalAi("toggleOn") : tLocalAi("toggleOff")}
                                </span>
                            </label>
                        </div>

                        {douyinEnabled && (
                            <div className="local-ai-form-grid">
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
                        <div className="local-ai-feedback is-success" role="status" style={{ marginTop: "10px" }}>
                            {statusMsg}
                        </div>
                    )}
                    {errorMsg && (
                        <div className="local-ai-feedback is-error" role="alert" style={{ marginTop: "10px" }}>
                            {errorMsg}
                        </div>
                    )}
                </>
            )}
        </section>
    );
};
