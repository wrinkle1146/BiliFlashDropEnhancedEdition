import * as React from "react";
import { createRoot } from "react-dom/client";
import {
    BenchmarkCandidate,
    buildBenchmarkCandidates,
    LocalAiBenchmarkRowResult,
    pickRecommendedBenchmark,
} from "../../ai/benchmark";
import { isWasmAllowed, resolveCapability } from "../../ai/capability";
import { probeDeviceCaps } from "../../ai/device";
import { tLocalAi } from "../../ai/i18n";
import { startLocalAiKeepalive } from "../../ai/keepalive";
import {
    clearCachedModel,
    downloadModelToCache,
    importLocalFilesToCache,
    inspectCachedModel,
    TransferProgress,
} from "../../ai/modelStore";
import {
    CachedModelStatus,
    DEFAULT_LOCAL_AI_REPO,
    DeviceCaps,
    LOCAL_AI_MODEL_VERSION,
    LocalAiDetectResult,
    LocalAiDevicePreference,
    LocalAiModelHost,
    LocalAiSensitivity,
    LocalAiTriggerMode,
    LocalAiWindowOverlap,
    MODEL_VARIANT_ORDER,
    MODEL_VARIANTS,
    ModelVariant,
} from "../../ai/types";
import { isValidMirrorUrl, normalizeModelHost } from "../../ai/urls";
import Config from "../../config";
import { CategorySkipOption } from "../../types";
import { WhisperSettingsSection } from "./WhisperSettingsSection";

type AcquireTab = "download" | "import";

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${Math.round(bytes)} B`;
}

function formatMs(ms: number | undefined): string {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
    return `${ms.toFixed(1)} ms`;
}

function formatSec(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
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

function isSupportedRuntime(): boolean {
    return typeof __BSB_LOCAL_AI_SUPPORTED__ !== "undefined" ? __BSB_LOCAL_AI_SUPPORTED__ : false;
}

export const LocalAiSettings: React.FC = () => {
    const supported = isSupportedRuntime();
    const [enabled, setEnabled] = React.useState<boolean>(() => Boolean(Config.config.localAiEnabled));
    const [triggerMode, setTriggerMode] = React.useState<LocalAiTriggerMode>(() => Config.config.localAiTriggerMode);
    const [skipOption, setSkipOption] = React.useState<CategorySkipOption>(() => Config.config.localAiSkipOption);
    const [sensitivity, setSensitivity] = React.useState<LocalAiSensitivity>(() => Config.config.localAiSensitivity);
    const [windowOverlap, setWindowOverlap] = React.useState<LocalAiWindowOverlap>(
        () => Config.config.localAiWindowOverlap
    );
    const [overlapHelpOpen, setOverlapHelpOpen] = React.useState<boolean>(false);
    const [devicePref, setDevicePref] = React.useState<LocalAiDevicePreference>(() => Config.config.localAiDevicePreference);
    const [preferredVariant, setPreferredVariant] = React.useState<ModelVariant | "auto">(
        () => Config.config.localAiPreferredVariant
    );
    const [modelHost, setModelHost] = React.useState<LocalAiModelHost>(() =>
        normalizeModelHost(Config.config.localAiModelHost)
    );
    const [customUrl, setCustomUrl] = React.useState<string>(
        () => Config.config.localAiCustomMirrorUrl || "http://127.0.0.1:8780"
    );
    const [downloadVariant, setDownloadVariant] = React.useState<ModelVariant>("fp16");
    const [acquireTab, setAcquireTab] = React.useState<AcquireTab>("download");
    const [advancedOpen, setAdvancedOpen] = React.useState<boolean>(
        () =>
            Config.config.localAiDevicePreference !== "auto" ||
            Config.config.localAiPreferredVariant !== "auto"
    );

    const [caps, setCaps] = React.useState<DeviceCaps | null>(null);
    const [cacheStatus, setCacheStatus] = React.useState<CachedModelStatus | null>(null);
    const [busy, setBusy] = React.useState<boolean>(false);
    const [progress, setProgress] = React.useState<TransferProgress | null>(null);
    const [statusMessage, setStatusMessage] = React.useState<string>("");
    const [errorMessage, setErrorMessage] = React.useState<string>("");
    const [selfTestResult, setSelfTestResult] = React.useState<LocalAiDetectResult | null>(null);
    const [testing, setTesting] = React.useState<boolean>(false);
    const [benchmarking, setBenchmarking] = React.useState<boolean>(false);
    const [benchmarkStatus, setBenchmarkStatus] = React.useState<string>("");
    const [benchmarkResults, setBenchmarkResults] = React.useState<Record<string, LocalAiBenchmarkRowResult>>({});

    const abortRef = React.useRef<AbortController | null>(null);
    const benchmarkCancelRef = React.useRef<boolean>(false);
    const dirInputRef = React.useRef<HTMLInputElement | null>(null);
    const filesInputRef = React.useRef<HTMLInputElement | null>(null);
    const downloadTabRef = React.useRef<HTMLButtonElement | null>(null);
    const importTabRef = React.useRef<HTMLButtonElement | null>(null);

    const repo = DEFAULT_LOCAL_AI_REPO;

    const bindDirInput = React.useCallback((node: HTMLInputElement | null) => {
        dirInputRef.current = node;
        if (node) {
            node.setAttribute("webkitdirectory", "");
            node.setAttribute("directory", "");
        }
    }, []);

    React.useEffect(() => {
        if (dirInputRef.current) {
            dirInputRef.current.setAttribute("webkitdirectory", "");
            dirInputRef.current.setAttribute("directory", "");
        }
    }, []);

    React.useEffect(() => {
        const abortOngoing = () => {
            abortRef.current?.abort();
            benchmarkCancelRef.current = true;
        };
        window.addEventListener("beforeunload", abortOngoing);
        return () => {
            window.removeEventListener("beforeunload", abortOngoing);
            abortOngoing();
        };
    }, []);

    React.useEffect(() => {
        if (benchmarking || Object.keys(benchmarkResults).length > 0) {
            setAdvancedOpen(true);
        }
    }, [benchmarking, benchmarkResults]);

    const refreshStatus = React.useCallback(async () => {
        if (!supported) return;
        try {
            const [localCaps, cached] = await Promise.all([
                probeDeviceCaps(),
                inspectCachedModel(caches, repo),
            ]);
            setCaps(localCaps);
            setCacheStatus(cached);
            // Default download variant: fp16 on Apple Silicon or no WebGPU; q4f16 on discrete WebGPU.
            setDownloadVariant(localCaps.webgpu && !localCaps.isAppleGpu ? "q4f16" : "fp16");
        } catch (err) {
            setErrorMessage(err instanceof Error ? err.message : String(err));
        }

        // Also probe offscreen worker so we know real crossOriginIsolated & WebGPU status inside offscreen.
        try {
            const probe = await sendRuntimeMessage<{ ok: boolean; caps?: DeviceCaps; cache?: CachedModelStatus }>({
                message: "localAiProbe",
                repo,
            });
            if (probe?.ok && probe.caps) {
                setCaps(probe.caps);
                if (probe.cache) setCacheStatus(probe.cache);
            }
        } catch {
            // Options-local probe already populated fallback state.
        }
    }, [repo, supported]);

    React.useEffect(() => {
        void refreshStatus();
    }, [refreshStatus]);

    const invalidateRuntime = React.useCallback(async () => {
        try {
            await sendRuntimeMessage({ message: "localAiInvalidate" });
        } catch {
            // Best effort.
        }
    }, []);

    const handleLocalFiles = async (fileList: FileList | null) => {
        if (!fileList || fileList.length === 0) return;
        const controller = new AbortController();
        abortRef.current = controller;
        setBusy(true);
        setErrorMessage("");
        setStatusMessage("");
        setSelfTestResult(null);

        try {
            const res = await importLocalFilesToCache({
                files: Array.from(fileList),
                repo,
                signal: controller.signal,
                onProgress: (p) => setProgress(p),
            });
            await invalidateRuntime();
            await refreshStatus();
            setStatusMessage(
                tLocalAi("importSuccess", [
                    String(res.importedFiles.length),
                    formatBytes(res.totalBytes),
                    res.installedVariants.join(", "),
                ])
            );
        } catch (err) {
            if ((err as { name?: string })?.name === "AbortError") {
                setStatusMessage(tLocalAi("importCancelled"));
            } else {
                setErrorMessage(err instanceof Error ? err.message : String(err));
            }
        } finally {
            abortRef.current = null;
            setBusy(false);
            setProgress(null);
            if (dirInputRef.current) dirInputRef.current.value = "";
            if (filesInputRef.current) filesInputRef.current.value = "";
        }
    };

    const handleDownload = async (targetVariant: ModelVariant = downloadVariant, force = false) => {
        if (modelHost === "custom" && !isValidMirrorUrl(customUrl)) {
            setErrorMessage(tLocalAi("invalidCustomUrl"));
            return;
        }
        const normalizedHost = normalizeModelHost(modelHost);
        Config.config.localAiModelHost = normalizedHost;
        Config.config.localAiCustomMirrorUrl = customUrl.trim();

        const controller = new AbortController();
        abortRef.current = controller;
        setBusy(true);
        setErrorMessage("");
        setStatusMessage("");
        setSelfTestResult(null);

        try {
            if (navigator.storage?.estimate) {
                const est = await navigator.storage.estimate();
                const free = (est.quota ?? Infinity) - (est.usage ?? 0);
                const needed = MODEL_VARIANTS[targetVariant].approxBytes + 50_000_000;
                if (Number.isFinite(free) && free < needed) {
                    setErrorMessage(tLocalAi("insufficientStorage", [formatBytes(free), formatBytes(needed)]));
                    return;
                }
            }

            const res = await downloadModelToCache({
                variant: targetVariant,
                host: normalizedHost,
                customHostUrl: customUrl.trim(),
                repo,
                force,
                signal: controller.signal,
                onProgress: (p) => setProgress(p),
            });
            await invalidateRuntime();
            await refreshStatus();
            setStatusMessage(
                res.downloadedFiles.length > 0
                    ? tLocalAi("downloadDone", [
                        targetVariant,
                        String(res.downloadedFiles.length),
                        formatBytes(res.totalBytes),
                    ])
                    : tLocalAi("downloadAlreadyCached", targetVariant)
            );
        } catch (err) {
            if ((err as { name?: string })?.name === "AbortError") {
                setStatusMessage(tLocalAi("downloadCancelled"));
            } else {
                setErrorMessage(err instanceof Error ? err.message : String(err));
            }
        } finally {
            abortRef.current = null;
            setBusy(false);
            setProgress(null);
        }
    };

    const handleDeleteVariant = async (variant?: ModelVariant) => {
        setBusy(true);
        setErrorMessage("");
        setStatusMessage("");
        try {
            await clearCachedModel({ repo, variant });
            await invalidateRuntime();
            await refreshStatus();
            setStatusMessage(variant ? tLocalAi("deletedVariant", variant) : tLocalAi("clearedAllCache"));
        } catch (err) {
            setErrorMessage(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleSelfTest = async () => {
        setTesting(true);
        setErrorMessage("");
        setSelfTestResult(null);
        const stopKeepalive = startLocalAiKeepalive();
        try {
            const res = await sendRuntimeMessage<LocalAiDetectResult>({
                message: "localAiSelfTest",
                sensitivity,
                windowOverlap,
                devicePreference: devicePref,
                preferredVariant,
                repo,
            });
            setSelfTestResult(res);
            if (res.ok === false) {
                setErrorMessage(res.message);
            }
        } catch (err) {
            setErrorMessage(err instanceof Error ? err.message : String(err));
        } finally {
            stopKeepalive();
            setTesting(false);
        }
    };

    const wasmAllowed = isWasmAllowed();
    const benchmarkCandidates = React.useMemo(
        () => buildBenchmarkCandidates(cacheStatus?.installedVariants ?? [], caps, wasmAllowed),
        [cacheStatus, caps, wasmAllowed]
    );

    const runnableCandidates = React.useMemo(
        () => benchmarkCandidates.filter((c) => c.runnable),
        [benchmarkCandidates]
    );

    const recommendedBench = React.useMemo(
        () => pickRecommendedBenchmark(Object.values(benchmarkResults)),
        [benchmarkResults]
    );

    const formatSkipReason = (cand: BenchmarkCandidate): string => {
        if (cand.skipReasonCode === "no-webgpu") return tLocalAi("benchSkipNoWebGpu");
        if (cand.skipReasonCode === "wasm-disabled") return tLocalAi("benchSkipWasmDisabled");
        if (cand.skipReasonCode === "q4f16-no-wasm") return tLocalAi("benchSkipQ4f16Wasm");
        if (cand.skipReasonCode === "unsupported-device") {
            return tLocalAi("benchSkipUnsupportedDevice", [cand.variant, cand.device]);
        }
        return cand.skipReason ?? "";
    };

    const runBenchmarkTargets = async (targets: typeof runnableCandidates) => {
        if (targets.length === 0) return;
        benchmarkCancelRef.current = false;
        setAdvancedOpen(true);
        setBenchmarking(true);
        setErrorMessage("");
        setBenchmarkStatus("");
        const stopKeepalive = startLocalAiKeepalive();

        try {
            for (let i = 0; i < targets.length; i++) {
                if (benchmarkCancelRef.current) {
                    setBenchmarkStatus(tLocalAi("benchStopped"));
                    break;
                }
                const item = targets[i];
                const backendLabel =
                    item.device === "wasm"
                        ? tLocalAi("backendWasmThreads", String(item.threads))
                        : tLocalAi("backendWebGpu");
                setBenchmarkStatus(
                    tLocalAi("benchProgress", [String(i + 1), String(targets.length), item.variant, backendLabel])
                );
                try {
                    const res = await sendRuntimeMessage<LocalAiBenchmarkRowResult>({
                        message: "localAiBenchmark",
                        variant: item.variant,
                        device: item.device,
                        sensitivity,
                        repo,
                    });
                    setBenchmarkResults((prev) => ({ ...prev, [item.key]: res }));
                } catch (err) {
                    setBenchmarkResults((prev) => ({
                        ...prev,
                        [item.key]: {
                            key: item.key,
                            ok: false,
                            variant: item.variant,
                            device: item.device,
                            threads: item.threads,
                            error: err instanceof Error ? err.message : String(err),
                        },
                    }));
                }
            }

            if (!benchmarkCancelRef.current) {
                setBenchmarkStatus(tLocalAi("benchComplete"));
            }
        } finally {
            stopKeepalive();
            setBenchmarking(false);
        }
    };

    const applyBenchmarkChoice = (variant: ModelVariant, device: LocalAiDevicePreference) => {
        setDevicePref(device);
        setPreferredVariant(variant);
        Config.config.localAiDevicePreference = device;
        Config.config.localAiPreferredVariant = variant;
        setStatusMessage(tLocalAi("benchApplied", [device, variant]));
    };

    const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next: AcquireTab = acquireTab === "download" ? "import" : "download";
        setAcquireTab(next);
        if (next === "download") {
            downloadTabRef.current?.focus();
        } else {
            importTabRef.current?.focus();
        }
    };

    if (!supported) {
        return (
            <div className="local-ai-panel local-ai-unsupported">
                <h3 className="local-ai-title">{tLocalAi("unsupportedTitle")}</h3>
                <p className="small-description">{tLocalAi("unsupportedDesc")}</p>
            </div>
        );
    }

    const pct =
        progress && progress.totalBytes > 0
            ? Math.min(100, Math.round((progress.bytes / progress.totalBytes) * 100))
            : 0;

    const installedVariants = cacheStatus?.installedVariants ?? [];
    const outdatedVariants = cacheStatus?.outdatedVariants ?? [];
    const primaryUpdateVariant = outdatedVariants.includes(downloadVariant)
        ? downloadVariant
        : outdatedVariants[0];
    const capability = resolveCapability(caps, { wasmAllowed });
    const webgpuText = caps?.webgpu
        ? caps.adapterName
            ? tLocalAi("badgeWebGpuReadyWithName", caps.adapterName)
            : tLocalAi("badgeWebGpuReady")
        : tLocalAi("badgeWebGpuUnavailable");
    const wasmText = !wasmAllowed
        ? tLocalAi("badgeWasmDisabled")
        : caps?.wasmMultiThread
            ? tLocalAi("badgeWasmMulti", String(caps.recommendedWasmThreads))
            : tLocalAi("badgeWasmSingle");

    const deviceSummaryLabel =
        devicePref === "auto"
            ? tLocalAi("summaryAuto")
            : devicePref === "webgpu"
                ? tLocalAi("backendWebGpu")
                : tLocalAi("backendWasm");
    const variantSummaryLabel =
        preferredVariant === "auto" ? tLocalAi("summaryAuto") : preferredVariant;

    const gpuHintText = !wasmAllowed && caps && !caps.webgpu
        ? tLocalAi("gpuHintNeedWebGpuOnly")
        : caps?.isAppleGpu
            ? tLocalAi("gpuHintApple")
            : caps?.webgpu
                ? tLocalAi("gpuHintDiscrete")
                : tLocalAi("gpuHintNoWebGpu");

    return (
        <div id="local-ai-settings" className="local-ai-panel">
            {/* 1. Hero Header + Master Enable Switch */}
            <div className="local-ai-header">
                <div className="local-ai-header-copy">
                    <div className="local-ai-title-row">
                        <h2 className="local-ai-title">{tLocalAi("heading")}</h2>
                        <span className="local-ai-tag">{tLocalAi("tagExperimental")}</span>
                    </div>
                    <p className="local-ai-description">{tLocalAi("description")}</p>
                </div>

                <label
                    className={`local-ai-master-switch${enabled ? " is-enabled" : ""}`}
                    htmlFor="localAiEnabled"
                    title={tLocalAi("enableToggleLabel")}
                >
                    <span className="switch">
                        <input
                            id="localAiEnabled"
                            type="checkbox"
                            aria-label={tLocalAi("enableToggleLabel")}
                            checked={enabled}
                            onChange={(e) => {
                                const next = e.target.checked;
                                setEnabled(next);
                                Config.config.localAiEnabled = next;
                            }}
                        />
                        <span className="slider round"></span>
                    </span>
                    <span className="local-ai-master-switch-text">
                        {enabled ? tLocalAi("masterSwitchOn") : tLocalAi("masterSwitchOff")}
                    </span>
                </label>
            </div>

            {/* Calm Status Summary Strip */}
            <div className="local-ai-status-strip">
                <div
                    className="local-ai-status-item"
                    data-tone={cacheStatus?.ready ? "ok" : "warn"}
                >
                    <span className="local-ai-status-dot" aria-hidden="true" />
                    <span className="local-ai-status-text">
                        {cacheStatus?.ready ? tLocalAi("badgeModelReady") : tLocalAi("badgeModelMissing")}
                    </span>
                    {cacheStatus && cacheStatus.totalBytes > 0 && (
                        <span className="local-ai-status-meta">
                            · {tLocalAi("cacheUsage", formatBytes(cacheStatus.totalBytes))}
                        </span>
                    )}
                </div>

                <div
                    className="local-ai-status-item"
                    data-tone={caps?.webgpu ? "ok" : "neutral"}
                    title={webgpuText}
                >
                    <span className="local-ai-status-dot" aria-hidden="true" />
                    <span className="local-ai-status-text">{webgpuText}</span>
                </div>

                <div
                    className="local-ai-status-item"
                    data-tone={wasmAllowed && caps?.wasmMultiThread ? "ok" : "neutral"}
                >
                    <span className="local-ai-status-dot" aria-hidden="true" />
                    <span className="local-ai-status-text">{wasmText}</span>
                </div>
            </div>

            {caps && capability.tier === "unavailable" && (
                <div id="localAiCapabilityBanner" className="local-ai-feedback is-error" role="status">
                    {tLocalAi("gpuHintNeedWebGpuOnly")}
                </div>
            )}

            {/* 2. Primary Behavior Settings */}
            <section
                className="local-ai-section"
                data-inactive={!enabled || !cacheStatus?.ready ? "true" : "false"}
            >
                <div className="local-ai-section-header">
                    <div className="local-ai-section-title-group">
                        <h3 className="local-ai-section-title">
                            {tLocalAi("sectionBehaviorCleanTitle")}
                        </h3>
                        {!cacheStatus?.ready && (
                            <span className="local-ai-guide-pill">
                                {tLocalAi("behaviorNeedModelHint")}
                            </span>
                        )}
                    </div>
                </div>

                <div className="local-ai-form-grid">
                    <label className="local-ai-field is-wide" htmlFor="localAiTriggerMode">
                        <span className="local-ai-field-label">{tLocalAi("triggerModeLabel")}</span>
                        <select
                            id="localAiTriggerMode"
                            className="optionsSelector"
                            value={triggerMode}
                            onChange={(e) => {
                                const next = e.target.value as LocalAiTriggerMode;
                                setTriggerMode(next);
                                Config.config.localAiTriggerMode = next;
                            }}
                        >
                            <option value="fallback">{tLocalAi("triggerFallback")}</option>
                            <option value="always">{tLocalAi("triggerAlways")}</option>
                            <option value="offlineOnly">{tLocalAi("triggerOfflineOnly")}</option>
                        </select>
                    </label>

                    <label className="local-ai-field" htmlFor="localAiSkipOption">
                        <span className="local-ai-field-label">{tLocalAi("skipOptionLabel")}</span>
                        <select
                            id="localAiSkipOption"
                            className="optionsSelector"
                            value={String(skipOption)}
                            onChange={(e) => {
                                const next = Number(e.target.value) as CategorySkipOption;
                                setSkipOption(next);
                                Config.config.localAiSkipOption = next;
                            }}
                        >
                            <option value={String(CategorySkipOption.ManualSkip)}>{tLocalAi("skipManual")}</option>
                            <option value={String(CategorySkipOption.AutoSkip)}>{tLocalAi("skipAuto")}</option>
                            <option value={String(CategorySkipOption.ShowOverlay)}>{tLocalAi("skipOverlay")}</option>
                        </select>
                    </label>

                    <label className="local-ai-field" htmlFor="localAiSensitivity">
                        <span className="local-ai-field-label">{tLocalAi("sensitivityLabel")}</span>
                        <select
                            id="localAiSensitivity"
                            className="optionsSelector"
                            value={sensitivity}
                            onChange={(e) => {
                                const next = e.target.value as LocalAiSensitivity;
                                setSensitivity(next);
                                Config.config.localAiSensitivity = next;
                            }}
                        >
                            <option value="conservative">{tLocalAi("sensitivityConservative")}</option>
                            <option value="balanced">{tLocalAi("sensitivityBalanced")}</option>
                            <option value="aggressive">{tLocalAi("sensitivityAggressive")}</option>
                        </select>
                    </label>

                    <div className="local-ai-field is-wide">
                        <div className="local-ai-field-label-row">
                            <label className="local-ai-field-label" htmlFor="localAiWindowOverlap">
                                {tLocalAi("windowOverlapLabel")}
                            </label>
                            <button
                                type="button"
                                id="localAiWindowOverlapHelpBtn"
                                className="local-ai-help-btn"
                                aria-expanded={overlapHelpOpen}
                                aria-controls="localAiWindowOverlapHelp"
                                aria-label={tLocalAi("windowOverlapHelpBtnAria")}
                                title={tLocalAi("windowOverlapHelpBtnAria")}
                                onClick={() => setOverlapHelpOpen((prev) => !prev)}
                            >
                                ?
                            </button>
                        </div>
                        <select
                            id="localAiWindowOverlap"
                            className="optionsSelector"
                            value={String(windowOverlap)}
                            onChange={(e) => {
                                const next = Number(e.target.value) as LocalAiWindowOverlap;
                                setWindowOverlap(next);
                                Config.config.localAiWindowOverlap = next;
                            }}
                        >
                            <option value="128">{tLocalAi("windowOverlap128")}</option>
                            <option value="256">{tLocalAi("windowOverlap256")}</option>
                            <option value="384">{tLocalAi("windowOverlap384")}</option>
                            <option value="512">{tLocalAi("windowOverlap512")}</option>
                        </select>
                        {overlapHelpOpen && (
                            <div
                                id="localAiWindowOverlapHelp"
                                className="local-ai-hint-box local-ai-field-help"
                                role="note"
                            >
                                <div className="local-ai-hint-primary">
                                    {tLocalAi("windowOverlapHelpPurpose")}
                                </div>
                                <div>{tLocalAi("windowOverlapHelpRecommend")}</div>
                            </div>
                        )}
                    </div>
                </div>
            </section>

            {/* 3. Streamlined Model & Cache Management */}
            <section className="local-ai-section">
                <div className="local-ai-section-header">
                    <h3 className="local-ai-section-title">{tLocalAi("sectionModelTitle")}</h3>
                    <div className="local-ai-header-actions">
                        <button
                            type="button"
                            id="localAiSelfTestBtn"
                            className="local-ai-btn"
                            disabled={busy || testing || !cacheStatus?.ready}
                            onClick={() => void handleSelfTest()}
                        >
                            {testing ? tLocalAi("selfTestRunning") : tLocalAi("selfTestBtn")}
                        </button>
                        {installedVariants.length > 0 && (
                            <button
                                type="button"
                                className="local-ai-btn is-danger"
                                disabled={busy}
                                onClick={() => void handleDeleteVariant()}
                            >
                                {tLocalAi("clearCacheBtn")}
                            </button>
                        )}
                    </div>
                </div>

                {/* Installed weights shelf */}
                <div className="local-ai-installed-bar">
                    {installedVariants.length > 0 ? (
                        <div className="local-ai-installed-list">
                            <span className="local-ai-installed-label">
                                {tLocalAi("installedVariantsLabel")}
                            </span>
                            {installedVariants.map((v) => (
                                <span key={v} className="local-ai-variant-chip">
                                    <strong>{v}</strong>
                                    <span className="local-ai-variant-size">
                                        {formatBytes(cacheStatus?.variantBytes[v] ?? 0)}
                                    </span>
                                    <button
                                        type="button"
                                        className="local-ai-chip-remove"
                                        disabled={busy}
                                        onClick={() => void handleDeleteVariant(v)}
                                        title={tLocalAi("deleteVariantTitle", v)}
                                        aria-label={tLocalAi("deleteVariantTitle", v)}
                                    >
                                        ×
                                    </button>
                                </span>
                            ))}
                        </div>
                    ) : (
                        <span className="local-ai-empty-weights">
                            {tLocalAi("noWeightsInstalled")}
                        </span>
                    )}
                </div>

                {outdatedVariants.length > 0 && primaryUpdateVariant && (
                    <div id="localAiUpdateBanner" className="local-ai-feedback is-warn local-ai-update-banner" role="status">
                        <span>
                            {tLocalAi("modelUpdateAvailable", [
                                LOCAL_AI_MODEL_VERSION,
                                outdatedVariants.join(", "),
                            ])}
                        </span>
                        <button
                            type="button"
                            id="localAiUpdateModelBtn"
                            className="local-ai-btn is-compact is-primary"
                            disabled={busy}
                            onClick={() => {
                                setAcquireTab("download");
                                setDownloadVariant(primaryUpdateVariant);
                                void handleDownload(primaryUpdateVariant, true);
                            }}
                        >
                            {tLocalAi("updateModelBtn", primaryUpdateVariant)}
                        </button>
                    </div>
                )}

                {selfTestResult && selfTestResult.ok && (
                    <div id="localAiSelfTestOutput" className="local-ai-selftest-card">
                        {tLocalAi("selfTestPassed", [
                            selfTestResult.actualDevice ?? selfTestResult.device,
                            `${selfTestResult.variant}${
                                (selfTestResult.actualDevice ?? selfTestResult.device) === "wasm"
                                    ? tLocalAi("threadsSuffix", String(selfTestResult.threads))
                                    : ""
                            }`,
                            String(selfTestResult.loadMs),
                            String(selfTestResult.latencyMs),
                            String(selfTestResult.spans.length),
                            selfTestResult.spans.length > 0
                                ? `: ${selfTestResult.spans
                                    .map(
                                        (s) =>
                                            `${formatSec(s.start)}-${formatSec(s.end)} (${Math.round(
                                                s.confidence * 100
                                            )}%)`
                                    )
                                    .join(", ")}`
                                : "",
                        ])}
                    </div>
                )}

                {/* Segmented Tab Switcher: Online Download vs Local File Import */}
                <div className="local-ai-segmented-tabs" role="tablist">
                    <button
                        ref={downloadTabRef}
                        type="button"
                        role="tab"
                        id="localAiTabDownload"
                        aria-selected={acquireTab === "download"}
                        aria-controls="localAiTabPanelDownload"
                        tabIndex={acquireTab === "download" ? 0 : -1}
                        className="local-ai-tab-btn"
                        onClick={() => setAcquireTab("download")}
                        onKeyDown={handleTabKeyDown}
                    >
                        {tLocalAi("tabDownload")}
                    </button>
                    <button
                        ref={importTabRef}
                        type="button"
                        role="tab"
                        id="localAiTabImport"
                        aria-selected={acquireTab === "import"}
                        aria-controls="localAiTabPanelImport"
                        tabIndex={acquireTab === "import" ? 0 : -1}
                        className="local-ai-tab-btn"
                        onClick={() => setAcquireTab("import")}
                        onKeyDown={handleTabKeyDown}
                    >
                        {tLocalAi("tabImport")}
                    </button>
                </div>

                {/* Tab Panel 1: Online / HTTP Download (kept mounted for DOM stability) */}
                <div
                    id="localAiTabPanelDownload"
                    role="tabpanel"
                    aria-labelledby="localAiTabDownload"
                    className="local-ai-tabpanel"
                    hidden={acquireTab !== "download"}
                >
                    <div className="local-ai-form-grid">
                        <label className="local-ai-field" htmlFor="localAiModelHost">
                            <span className="local-ai-field-label">
                                {tLocalAi("downloadHostLabel")}
                            </span>
                            <select
                                id="localAiModelHost"
                                className="optionsSelector"
                                value={modelHost}
                                disabled={busy}
                                onChange={(e) => {
                                    const next = e.target.value as LocalAiModelHost;
                                    setModelHost(next);
                                    Config.config.localAiModelHost = next;
                                }}
                            >
                                <option value="auto">{tLocalAi("hostAuto")}</option>
                                <option value="hf-mirror">{tLocalAi("hostHfMirror")}</option>
                                <option value="huggingface">{tLocalAi("hostHuggingFace")}</option>
                                <option value="custom">{tLocalAi("hostCustom")}</option>
                            </select>
                        </label>

                        <label className="local-ai-field" htmlFor="localAiDownloadVariant">
                            <span className="local-ai-field-label">{tLocalAi("variantLabel")}</span>
                            <select
                                id="localAiDownloadVariant"
                                className="optionsSelector"
                                value={downloadVariant}
                                disabled={busy}
                                onChange={(e) => setDownloadVariant(e.target.value as ModelVariant)}
                            >
                                {MODEL_VARIANT_ORDER.map((v) => (
                                    <option key={v} value={v}>
                                        {tLocalAi(`variantOption_${v}`)}
                                    </option>
                                ))}
                            </select>
                        </label>

                        {modelHost === "custom" && (
                            <label className="local-ai-field is-wide" htmlFor="localAiCustomMirrorUrl">
                                <span className="local-ai-field-label">
                                    {tLocalAi("customUrlLabel")}
                                </span>
                                <input
                                    id="localAiCustomMirrorUrl"
                                    className="option-text-box"
                                    type="text"
                                    value={customUrl}
                                    disabled={busy}
                                    placeholder="http://127.0.0.1:8780"
                                    onChange={(e) => setCustomUrl(e.target.value)}
                                    onBlur={() => {
                                        Config.config.localAiCustomMirrorUrl = customUrl.trim();
                                    }}
                                />
                            </label>
                        )}
                    </div>

                    <div className="local-ai-hint-box">
                        <span className="local-ai-hint-primary">{gpuHintText}</span>
                        <span>{tLocalAi("sectionDownloadDevHint")}</span>
                    </div>

                    <div className="local-ai-actions-row">
                        <button
                            type="button"
                            id="localAiDownloadBtn"
                            className="local-ai-btn is-primary"
                            disabled={busy}
                            onClick={() => void handleDownload()}
                        >
                            {tLocalAi("downloadBtn", downloadVariant)}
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
                    </div>
                </div>

                {/* Tab Panel 2: Local File Import (kept mounted so webkitdirectory & IDs persist) */}
                <div
                    id="localAiTabPanelImport"
                    role="tabpanel"
                    aria-labelledby="localAiTabImport"
                    className="local-ai-tabpanel"
                    hidden={acquireTab !== "import"}
                >
                    <p className="small-description">{tLocalAi("sectionImportDesc")}</p>

                    <input
                        ref={bindDirInput}
                        type="file"
                        multiple
                        hidden
                        onChange={(e) => void handleLocalFiles(e.target.files)}
                    />
                    <input
                        ref={filesInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(e) => void handleLocalFiles(e.target.files)}
                    />

                    <div className="local-ai-actions-row">
                        <button
                            type="button"
                            id="localAiImportFolder"
                            className="local-ai-btn is-primary"
                            disabled={busy}
                            onClick={() => dirInputRef.current?.click()}
                        >
                            {tLocalAi("importFolderBtn")}
                        </button>
                        <button
                            type="button"
                            id="localAiImportFiles"
                            className="local-ai-btn"
                            disabled={busy}
                            onClick={() => filesInputRef.current?.click()}
                        >
                            {tLocalAi("importFilesBtn")}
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
                    </div>
                </div>

                {/* Shared Transfer Progress */}
                {progress && (
                    <div className="local-ai-progress-card">
                        <div className="local-ai-progress-meta">
                            <span className="local-ai-progress-path">
                                {progress.phase === "importing"
                                    ? tLocalAi("phaseImporting")
                                    : tLocalAi("phaseDownloading")}{" "}
                                ({progress.fileIndex}/{progress.fileCount}): {progress.path}
                            </span>
                            <span className="local-ai-progress-numbers">
                                {pct}% ({formatBytes(progress.bytes)} / {formatBytes(progress.totalBytes)})
                            </span>
                        </div>
                        <div className="local-ai-progress-track-row">
                            <progress value={pct} max={100} className="local-ai-progress-bar" />
                            <button
                                type="button"
                                className="local-ai-btn is-danger is-compact"
                                onClick={() => abortRef.current?.abort()}
                            >
                                {tLocalAi("cancelBtn")}
                            </button>
                        </div>
                    </div>
                )}

                {/* Shared Status / Error Feedback */}
                {statusMessage && (
                    <div className="local-ai-feedback is-success" role="status">
                        {statusMessage}
                    </div>
                )}
                {errorMessage && (
                    <div className="local-ai-feedback is-error" role="alert">
                        {tLocalAi("errorPrefix", errorMessage)}
                    </div>
                )}
            </section>

            {/* 4. Whisper On-Device ASR Fallback & Douyin Trigger Policy */}
            <WhisperSettingsSection
                caps={caps}
                modelHost={modelHost}
                customMirrorUrl={customUrl}
                parentDisabled={!enabled}
            />

            {/* 5. Progressive Disclosure: Hardware Overrides & Performance Benchmark */}
            <details
                id="localAiBenchmarkSection"
                className="local-ai-section local-ai-details"
                open={advancedOpen}
                onToggle={(e) => {
                    const nextOpen = e.currentTarget.open;
                    setAdvancedOpen((prev) => (prev === nextOpen ? prev : nextOpen));
                }}
            >
                <summary className="local-ai-details-summary">
                    <span className="local-ai-summary-left">
                        <span className="local-ai-chevron" aria-hidden="true">▶</span>
                        <span className="local-ai-section-title">
                            {tLocalAi("sectionAdvancedTitle")}
                        </span>
                    </span>
                    <span className="local-ai-summary-pill">
                        {tLocalAi("sectionAdvancedSummary", [deviceSummaryLabel, variantSummaryLabel])}
                    </span>
                </summary>

                <div className="local-ai-details-body">
                    {/* Runtime Overrides */}
                    <div className="local-ai-form-grid">
                        <label className="local-ai-field" htmlFor="localAiDevicePreference">
                            <span className="local-ai-field-label">
                                {tLocalAi("devicePrefLabel")}
                            </span>
                            <select
                                id="localAiDevicePreference"
                                className="optionsSelector"
                                value={devicePref}
                                onChange={(e) => {
                                    const next = e.target.value as LocalAiDevicePreference;
                                    setDevicePref(next);
                                    Config.config.localAiDevicePreference = next;
                                }}
                            >
                                <option value="auto">{tLocalAi("deviceAuto")}</option>
                                <option value="webgpu">{tLocalAi("deviceWebGpu")}</option>
                                <option value="wasm" disabled={!wasmAllowed}>
                                    {wasmAllowed ? tLocalAi("deviceWasm") : tLocalAi("deviceWasmDisabledOption")}
                                </option>
                            </select>
                        </label>

                        <label className="local-ai-field" htmlFor="localAiPreferredVariant">
                            <span className="local-ai-field-label">
                                {tLocalAi("preferredVariantLabel")}
                            </span>
                            <select
                                id="localAiPreferredVariant"
                                className="optionsSelector"
                                value={preferredVariant}
                                onChange={(e) => {
                                    const next = e.target.value as ModelVariant | "auto";
                                    setPreferredVariant(next);
                                    Config.config.localAiPreferredVariant = next;
                                }}
                            >
                                <option value="auto">{tLocalAi("preferredVariantAuto")}</option>
                                {MODEL_VARIANT_ORDER.map((v) => (
                                    <option key={v} value={v}>
                                        {v}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </div>

                    {/* Hardware Benchmark Suite */}
                    <div className="local-ai-bench-block">
                        <div className="local-ai-bench-header">
                            <h4 className="local-ai-bench-subheading">
                                {tLocalAi("benchSubheading")}
                            </h4>
                            <div className="local-ai-header-actions">
                                {recommendedBench && (
                                    <button
                                        type="button"
                                        id="localAiApplyRecommendedBtn"
                                        className="local-ai-btn is-success"
                                        disabled={benchmarking}
                                        onClick={() =>
                                            applyBenchmarkChoice(
                                                recommendedBench.variant,
                                                recommendedBench.device
                                            )
                                        }
                                    >
                                        {tLocalAi("benchApplyRecommended", [
                                            recommendedBench.variant,
                                            recommendedBench.device === "wasm"
                                                ? tLocalAi(
                                                    "backendWasmShort",
                                                    String(recommendedBench.threads)
                                                )
                                                : tLocalAi("backendWebGpu"),
                                        ])}
                                    </button>
                                )}
                                {benchmarking && (
                                    <button
                                        type="button"
                                        id="localAiBenchmarkStopBtn"
                                        className="local-ai-btn is-danger"
                                        onClick={() => {
                                            benchmarkCancelRef.current = true;
                                        }}
                                    >
                                        {tLocalAi("benchStopBtn")}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    id="localAiBenchmarkAllBtn"
                                    className="local-ai-btn is-primary"
                                    disabled={
                                        busy || testing || benchmarking || runnableCandidates.length === 0
                                    }
                                    onClick={() => void runBenchmarkTargets(runnableCandidates)}
                                >
                                    {benchmarking
                                        ? tLocalAi("benchRunning")
                                        : tLocalAi("benchRunAll", String(runnableCandidates.length))}
                                </button>
                            </div>
                        </div>

                        <p className="small-description">
                            {tLocalAi("sectionBenchDesc")}
                            {installedVariants.length <= 1 && (
                                <> {tLocalAi("sectionBenchMultiHint")}</>
                            )}
                        </p>

                        {benchmarkStatus && (
                            <p id="localAiBenchmarkStatus" className="local-ai-bench-status">
                                {benchmarkStatus}
                            </p>
                        )}

                        {benchmarkCandidates.length > 0 ? (
                            <div className="local-ai-table-wrap">
                                <table id="localAiBenchmarkTable" className="local-ai-bench-table">
                                    <thead>
                                        <tr>
                                            <th>{tLocalAi("benchColVariant")}</th>
                                            <th>{tLocalAi("benchColBackend")}</th>
                                            <th className="is-num">{tLocalAi("benchColLoad")}</th>
                                            <th className="is-num">{tLocalAi("benchColShort")}</th>
                                            <th className="is-num">{tLocalAi("benchColFull")}</th>
                                            <th className="is-num">{tLocalAi("benchColMedian")}</th>
                                            <th>{tLocalAi("benchColCheck")}</th>
                                            <th>{tLocalAi("benchColActions")}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {benchmarkCandidates.map((cand) => {
                                            const res = benchmarkResults[cand.key];
                                            const isBest = Boolean(
                                                recommendedBench && recommendedBench.key === cand.key
                                            );
                                            const isCurrent =
                                                devicePref === cand.device &&
                                                preferredVariant === cand.variant;
                                            const backendText =
                                                cand.device === "wasm"
                                                    ? tLocalAi("backendWasmThreads", String(cand.threads))
                                                    : tLocalAi("backendWebGpu");

                                            const rowClass = [
                                                isBest ? "is-best" : "",
                                                !cand.runnable ? "is-disabled" : "",
                                            ]
                                                .filter(Boolean)
                                                .join(" ");

                                            return (
                                                <tr
                                                    key={cand.key}
                                                    data-bench-key={cand.key}
                                                    className={rowClass || undefined}
                                                >
                                                    <td className="is-nowrap">
                                                        <span className="local-ai-variant-cell">
                                                            <strong>{cand.variant}</strong>
                                                            {isBest && (
                                                                <span className="local-ai-badge is-recommended">
                                                                    {tLocalAi("benchBadgeRecommended")}
                                                                </span>
                                                            )}
                                                            {isCurrent && (
                                                                <span className="local-ai-badge is-current">
                                                                    {tLocalAi("benchBadgeCurrent")}
                                                                </span>
                                                            )}
                                                        </span>
                                                    </td>
                                                    <td className="is-nowrap">{backendText}</td>
                                                    {!cand.runnable ? (
                                                        <td colSpan={6}>
                                                            {tLocalAi(
                                                                "benchUnavailable",
                                                                formatSkipReason(cand)
                                                            )}
                                                        </td>
                                                    ) : !res ? (
                                                        <>
                                                            <td className="is-num">—</td>
                                                            <td className="is-num">—</td>
                                                            <td className="is-num">—</td>
                                                            <td className="is-num">—</td>
                                                            <td>{tLocalAi("benchNotRun")}</td>
                                                            <td className="is-nowrap">
                                                                <button
                                                                    type="button"
                                                                    className="local-ai-btn is-compact"
                                                                    disabled={
                                                                        busy || testing || benchmarking
                                                                    }
                                                                    onClick={() =>
                                                                        void runBenchmarkTargets([cand])
                                                                    }
                                                                >
                                                                    {tLocalAi("benchRunSingleBtn")}
                                                                </button>
                                                            </td>
                                                        </>
                                                    ) : res.ok === false ? (
                                                        <>
                                                            <td
                                                                colSpan={5}
                                                                className="local-ai-bench-error"
                                                            >
                                                                {tLocalAi("benchFailed", res.error ?? "")}
                                                            </td>
                                                            <td className="is-nowrap">
                                                                <button
                                                                    type="button"
                                                                    className="local-ai-btn is-compact"
                                                                    disabled={
                                                                        busy || testing || benchmarking
                                                                    }
                                                                    onClick={() =>
                                                                        void runBenchmarkTargets([cand])
                                                                    }
                                                                >
                                                                    {tLocalAi("benchRetryBtn")}
                                                                </button>
                                                            </td>
                                                        </>
                                                    ) : (
                                                        <>
                                                            <td className="is-num">
                                                                {formatMs(res.loadMs)}
                                                            </td>
                                                            <td className="is-num">
                                                                {formatMs(res.shortMs)}
                                                                {res.shortTokens
                                                                    ? ` (${res.shortTokens}t)`
                                                                    : ""}
                                                            </td>
                                                            <td className="is-num">
                                                                <strong>{formatMs(res.full1024Ms)}</strong>
                                                            </td>
                                                            <td className="is-num">
                                                                <strong>
                                                                    {formatMs(res.estimatedMedianVideoMs)}
                                                                </strong>
                                                            </td>
                                                            <td>
                                                                {res.sanityPassed ? (
                                                                    <span className="local-ai-sanity-pass">
                                                                        {tLocalAi("benchSanityPass", [
                                                                            String(res.detectedSpans ?? 0),
                                                                            String(
                                                                                Math.round(
                                                                                    (res.topConfidence ??
                                                                                        0) * 100
                                                                                )
                                                                            ),
                                                                        ])}
                                                                    </span>
                                                                ) : (
                                                                    <span className="local-ai-sanity-miss">
                                                                        {tLocalAi("benchSanityMiss")}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            <td className="is-nowrap">
                                                                <span className="local-ai-table-actions">
                                                                    <button
                                                                        type="button"
                                                                        className="local-ai-btn is-compact is-primary"
                                                                        disabled={benchmarking}
                                                                        onClick={() =>
                                                                            applyBenchmarkChoice(
                                                                                cand.variant,
                                                                                cand.device
                                                                            )
                                                                        }
                                                                    >
                                                                        {tLocalAi("benchApplyBtn")}
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="local-ai-btn is-compact"
                                                                        disabled={
                                                                            busy ||
                                                                            testing ||
                                                                            benchmarking
                                                                        }
                                                                        onClick={() =>
                                                                            void runBenchmarkTargets([
                                                                                cand,
                                                                            ])
                                                                        }
                                                                    >
                                                                        {tLocalAi("benchRerunBtn")}
                                                                    </button>
                                                                </span>
                                                            </td>
                                                        </>
                                                    )}
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        ) : (
                            <div className="local-ai-bench-empty">
                                {tLocalAi("benchEmptyHint")}
                            </div>
                        )}
                    </div>
                </div>
            </details>
        </div>
    );
};

export function mountLocalAiSettings(container: Element): void {
    const root = createRoot(container);
    root.render(<LocalAiSettings />);
}
