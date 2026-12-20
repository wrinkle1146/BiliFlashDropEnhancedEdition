import * as React from "react";
import { tLocalAi } from "../../ai/i18n";
import type { TransferProgress } from "../../ai/modelStore";

export type AcquireTab = "download" | "import";

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${Math.round(bytes)} B`;
}

export interface InstalledWeightChip {
    readonly key: string;
    readonly label: string;
    readonly sizeBytes: number;
    readonly removeTitle: string;
    readonly onRemove: () => void;
}

export const InstalledWeightChipsBar: React.FC<{
    readonly chips: readonly InstalledWeightChip[];
    readonly emptyText: string;
    readonly disabled?: boolean;
}> = ({ chips, emptyText, disabled }) => (
    <div className="local-ai-installed-bar">
        {chips.length > 0 ? (
            <div className="local-ai-installed-list">
                <span className="local-ai-installed-label">
                    {tLocalAi("installedVariantsLabel")}
                </span>
                {chips.map((chip) => (
                    <span key={chip.key} className="local-ai-variant-chip">
                        <strong>{chip.label}</strong>
                        <span className="local-ai-variant-size">
                            {formatBytes(chip.sizeBytes)}
                        </span>
                        <button
                            type="button"
                            className="local-ai-chip-remove"
                            disabled={disabled}
                            onClick={chip.onRemove}
                            title={chip.removeTitle}
                            aria-label={chip.removeTitle}
                        >
                            ×
                        </button>
                    </span>
                ))}
            </div>
        ) : (
            <span className="local-ai-empty-weights">{emptyText}</span>
        )}
    </div>
);

export const ModelAcquireTabs: React.FC<{
    readonly value: AcquireTab;
    readonly onChange: (next: AcquireTab) => void;
    readonly downloadTabId: string;
    readonly importTabId: string;
    readonly downloadPanelId: string;
    readonly importPanelId: string;
}> = ({
    value,
    onChange,
    downloadTabId,
    importTabId,
    downloadPanelId,
    importPanelId,
}) => {
    const downloadRef = React.useRef<HTMLButtonElement | null>(null);
    const importRef = React.useRef<HTMLButtonElement | null>(null);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
            return;
        }
        e.preventDefault();
        const next: AcquireTab =
            e.key === "Home"
                ? "download"
                : e.key === "End"
                    ? "import"
                    : value === "download"
                        ? "import"
                        : "download";
        onChange(next);
        (next === "download" ? downloadRef.current : importRef.current)?.focus();
    };

    return (
        <div className="local-ai-segmented-tabs" role="tablist">
            <button
                ref={downloadRef}
                type="button"
                role="tab"
                id={downloadTabId}
                aria-selected={value === "download"}
                aria-controls={downloadPanelId}
                tabIndex={value === "download" ? 0 : -1}
                className="local-ai-tab-btn"
                onClick={() => onChange("download")}
                onKeyDown={handleKeyDown}
            >
                {tLocalAi("tabDownload")}
            </button>
            <button
                ref={importRef}
                type="button"
                role="tab"
                id={importTabId}
                aria-selected={value === "import"}
                aria-controls={importPanelId}
                tabIndex={value === "import" ? 0 : -1}
                className="local-ai-tab-btn"
                onClick={() => onChange("import")}
                onKeyDown={handleKeyDown}
            >
                {tLocalAi("tabImport")}
            </button>
        </div>
    );
};

export const ModelTransferProgressCard: React.FC<{
    readonly progress: TransferProgress;
    readonly onCancel: () => void;
}> = ({ progress, onCancel }) => {
    const pct =
        progress.totalBytes > 0
            ? Math.min(100, Math.round((progress.bytes / progress.totalBytes) * 100))
            : 0;
    return (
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
                    onClick={onCancel}
                >
                    {tLocalAi("cancelBtn")}
                </button>
            </div>
        </div>
    );
};

export const LocalImportControls: React.FC<{
    readonly description: string;
    readonly folderButtonId: string;
    readonly filesButtonId: string;
    readonly busy: boolean;
    readonly showInlineCancel: boolean;
    readonly onFilesSelected: (files: FileList | null) => void;
    readonly onCancel: () => void;
}> = ({
    description,
    folderButtonId,
    filesButtonId,
    busy,
    showInlineCancel,
    onFilesSelected,
    onCancel,
}) => {
    const dirInputRef = React.useRef<HTMLInputElement | null>(null);
    const filesInputRef = React.useRef<HTMLInputElement | null>(null);

    const bindDirInput = React.useCallback((el: HTMLInputElement | null) => {
        dirInputRef.current = el;
        if (el) {
            el.setAttribute("webkitdirectory", "");
            el.setAttribute("directory", "");
        }
    }, []);

    return (
        <>
            <p className="small-description">{description}</p>
            <input
                ref={bindDirInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                    onFilesSelected(e.target.files);
                    e.currentTarget.value = "";
                }}
            />
            <input
                ref={filesInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                    onFilesSelected(e.target.files);
                    e.currentTarget.value = "";
                }}
            />
            <div className="local-ai-actions-row">
                <button
                    type="button"
                    id={folderButtonId}
                    className="local-ai-btn is-primary"
                    disabled={busy}
                    onClick={() => dirInputRef.current?.click()}
                >
                    {tLocalAi("importFolderBtn")}
                </button>
                <button
                    type="button"
                    id={filesButtonId}
                    className="local-ai-btn"
                    disabled={busy}
                    onClick={() => filesInputRef.current?.click()}
                >
                    {tLocalAi("importFilesBtn")}
                </button>
                {showInlineCancel && (
                    <button
                        type="button"
                        className="local-ai-btn is-danger"
                        onClick={onCancel}
                    >
                        {tLocalAi("cancelBtn")}
                    </button>
                )}
            </div>
        </>
    );
};

export function sendRuntimeMessage<T>(payload: Record<string, unknown>): Promise<T> {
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
