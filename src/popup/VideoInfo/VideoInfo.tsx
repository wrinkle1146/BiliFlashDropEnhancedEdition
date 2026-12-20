import * as React from "react";
import { tLocalAi } from "../../ai/i18n";
import type { LocalAiVideoState } from "../../ai/types";
import { RefreshIcon } from "../../components/icon/refresh";
import Config from "../../config";
import { Message, RefreshSegmentsResponse } from "../../messageTypes";
import { SponsorTime } from "../../types";
import { exportTimes } from "../../utils/exporter";
import { PopupMessageApi } from "../popupMessage";
import PopupSegment from "./PopupSegment";

const BUTTON_REFRESH_DURATION = 349;

interface VideoInfoProps {
    messageApi: PopupMessageApi;
    sendTabMessage: (data: Message, callback?) => void;
    sendTabMessageAsync: (data: Message) => Promise<unknown>;
    copyToClipboard: (text: string) => void;
}

interface VideoInfoState {
    loading: boolean;
    videoFound: boolean;
    loadedMessage: string;
    importInputOpen: boolean;
    downloadedTimes: SponsorTime[];
    currentTime: number;
    localAiState?: LocalAiVideoState;
}

class VideoInfo extends React.Component<VideoInfoProps, VideoInfoState> {
    constructor(props: VideoInfoProps) {
        super(props);
        this.state = {
            loading: true,
            videoFound: false,
            loadedMessage: chrome.i18n.getMessage("sponsorFound"),
            importInputOpen: false,

            downloadedTimes: [],
            currentTime: 0,
            localAiState: undefined,
        };
    }

    private importTextRef = React.createRef<HTMLTextAreaElement>();
    private stopLoadingTimeout;
    private lastStartLoadingTime = performance.now();

    startLoading() {
        this.setState((prev) => ({...prev, loading: true}));
        this.lastStartLoadingTime = performance.now();
        if (this.stopLoadingTimeout) {
            clearTimeout(this.stopLoadingTimeout);
        }
    }

    stopLoading() {
        const timeSinceStart = performance.now() - this.lastStartLoadingTime;
        if (timeSinceStart < BUTTON_REFRESH_DURATION) {
            this.stopLoadingTimeout = setTimeout(() => {
                this.setState((prev) => ({...prev, loading: false}));
                this.stopLoadingTimeout = null;
            }, BUTTON_REFRESH_DURATION - timeSinceStart);
        } else {
            this.setState((prev) => ({...prev, loading: false}));
        }
    }

    displayNoVideo() {
        // 无法找到视频，不是播放页面
        this.setState(prev => ({...prev, videoFound: false}));
        this.stopLoading();
    }

    displayVideoWithMessage(message: string = chrome.i18n.getMessage("sponsorFound")) {
        // 可以找到视频ID
        this.setState(prev => ({...prev, videoFound: true, loadedMessage: message}));
        this.stopLoading();
    }

    async refreshSegments() {
        this.startLoading();
        const response = (await this.props.sendTabMessageAsync({
            message: "refreshSegments",
        })) as RefreshSegmentsResponse;

        if (response == null || !response.hasVideo) {
            this.displayNoVideo();
        }
    }

    private showExport() {
        return this.state.downloadedTimes?.length > 0;
    }

    private toggleImportInput() {
        this.setState(prev => ({...prev, importInputOpen: !this.state.importInputOpen}));
    }

    private async importSegments() {
        const text = this.importTextRef.current.value;

        this.props.sendTabMessage({
            message: "importSegments",
            data: text,
        });

        this.setState(prev => ({...prev, importInputOpen: false}));
    }

    private exportSegments() {
        this.props.copyToClipboard(exportTimes(this.state.downloadedTimes));
        void this.props.messageApi.success(chrome.i18n.getMessage(`CopiedExclamation`));
    }

    private computeIndicatorText() {
        let text: string;
        if (this.state.loading) {
            text = chrome.i18n.getMessage("Loading");
        } else if (this.state.videoFound) {
            text = this.state.loadedMessage;
        } else {
            text = chrome.i18n.getMessage("noVideoID");
        }

        return text.split("\n").map((str, index) => (
            <React.Fragment key={index}>
                {index > 0 && <br />}
                {str}
            </React.Fragment>
        ));
    }

    //display the video times from the array at the top, in a different section
    displayDownloadedSponsorTimes(sponsorTimes: SponsorTime[], time: number, localAiState?: LocalAiVideoState) {
        // Sort list by start time
        const downloadedTimes = sponsorTimes
            .sort((a, b) => a.segment[1] - b.segment[1])
            .sort((a, b) => a.segment[0] - b.segment[0]);

        this.setState(prev => ({ ...prev, downloadedTimes: downloadedTimes, currentTime: time, localAiState }));
    }

    private formatLocalAiStatus(): string | null {
        const st = this.state.localAiState;
        if (!st || st.status === "idle" || st.status === "disabled") return null;
        switch (st.status) {
            case "skipped-has-server":
                return tLocalAi("statusSkippedHasServer");
            case "fetching-subtitle":
                return tLocalAi("statusFetchingSubtitle");
            case "transcribing":
                return st.progress && st.progress.total > 0
                    ? tLocalAi("statusTranscribingProgress", [String(st.progress.done), String(st.progress.total)])
                    : tLocalAi("statusTranscribing");
            case "waiting-confirm":
                return tLocalAi("statusWaitingConfirm");
            case "inferring":
                return st.progress && st.progress.total > 0
                    ? tLocalAi("statusInferringProgress", [String(st.progress.done), String(st.progress.total)])
                    : tLocalAi("statusInferring");
            case "resuming":
                return st.progress && st.progress.total > 0
                    ? tLocalAi("statusResumingProgress", [String(st.progress.done), String(st.progress.total)])
                    : tLocalAi("statusResuming");
            case "no-subtitle":
                return tLocalAi("statusNoSubtitle");
            case "login-required":
                return tLocalAi("statusLoginRequired");
            case "model-missing":
                return tLocalAi("statusModelMissing");
            case "incompatible-variant":
                return tLocalAi("statusIncompatibleVariant");
            case "unavailable":
                return tLocalAi("statusUnavailable");
            case "error":
                return st.errorMessage
                    ? tLocalAi("statusErrorWithDetail", st.errorMessage)
                    : tLocalAi("statusError");
            case "done": {
                const metaParts: string[] = [];
                if (st.subtitleSource === "whisper") {
                    metaParts.push(st.whisperCached ? tLocalAi("whisperCachedTag") : "Whisper");
                }
                const displayDevice = st.actualDevice ?? st.device;
                if (displayDevice) {
                    metaParts.push(`${displayDevice}/${st.variant ?? ""}`);
                }
                if (typeof st.latencyMs === "number") {
                    metaParts.push(`${st.latencyMs}ms`);
                }
                if (st.cached) {
                    metaParts.push(tLocalAi("cachedTag"));
                }
                const count = String(st.spanCount ?? 0);
                return metaParts.length > 0
                    ? tLocalAi("statusDoneWithMeta", [count, metaParts.join(" · ")])
                    : tLocalAi("statusDone", count);
            }
            default:
                return null;
        }
    }

    private redetectLocalAi() {
        this.props.sendTabMessage({ message: "redetectLocalAi" });
    }

    private SegmentList(): React.ReactNode[] {
        return this.state.downloadedTimes.map((seg) => (
            <PopupSegment
                segment={seg}
                time={this.state.currentTime}
                key={seg.UUID}
                messageApi={this.props.messageApi}
                sendTabMessage={this.props.sendTabMessage}
                sendTabMessageAsync={this.props.sendTabMessageAsync}
                copyToClipboard={this.props.copyToClipboard}
            ></PopupSegment>
        ));
    }

    render() {
        const localAiStatusText = this.formatLocalAiStatus();
        const nonRedetectableStatuses = new Set(["fetching-subtitle", "transcribing", "inferring", "resuming", "unavailable"]);
        const canRedetectLocalAi =
            this.state.videoFound &&
            !nonRedetectableStatuses.has(this.state.localAiState?.status ?? "");

        return (
            <section className="sbVideoCard" style={Config.config.cleanPopup ? { marginTop: 14 } : {}}>
                {/* Loading text */}
                <div className="sbVideoCardHeader">
                    <div className="sbVideoStatusCopy">
                        <p className="u-mZ sbVideoStatusText">{this.computeIndicatorText()}</p>
                        {localAiStatusText && (
                            <p className="u-mZ grey-text sbLocalAiStatusRow">
                                <span className="sbLocalAiStatusText">{localAiStatusText}</span>
                                {canRedetectLocalAi && (
                                    <button
                                        type="button"
                                        className="sbLocalAiRedetectBtn"
                                        onClick={() => this.redetectLocalAi()}
                                    >
                                        {tLocalAi("redetectButton")}
                                    </button>
                                )}
                            </p>
                        )}
                        <p className="videoListDisclaimer">{chrome.i18n.getMessage("disclaimer")}</p>
                    </div>
                    <button
                        type="button"
                        id="refreshSegmentsButton"
                        title={chrome.i18n.getMessage("refreshSegments")}
                        onClick={this.refreshSegments.bind(this)}
                    >
                        <RefreshIcon spin={this.state.loading} style={{ fontSize: 16, padding: 1 }} />
                    </button>
                </div>

                {/* Video Segments */}
                <div id="issueReporterContainer">
                    <div id="issueReporterTimeButtons">{this.SegmentList()}</div>
                    <div id="issueReporterImportExport" className={this.state.videoFound ? "" : "hidden"}>
                        <div>
                            <button
                                title={chrome.i18n.getMessage("importSegments")}
                                onClick={this.toggleImportInput.bind(this)}
                            >
                                <img src="/icons/import.svg" alt="Import icon" />
                            </button>
                            {this.showExport() && (
                                <button
                                    title={chrome.i18n.getMessage("exportSegments")}
                                    onClick={this.exportSegments.bind(this)}
                                >
                                    <img src="/icons/export.svg" alt="Export icon" />
                                </button>
                            )}
                        </div>

                        <span id="importSegmentsMenu" className={this.state.importInputOpen ? "" : "hidden"}>
                            <textarea ref={this.importTextRef} id="importSegmentsText" rows={5}></textarea>
                            <button
                                title={chrome.i18n.getMessage("importSegments")}
                                onClick={this.importSegments.bind(this)}
                            >
                                {chrome.i18n.getMessage("Import")}
                            </button>
                        </span>
                    </div>
                </div>
            </section>
        );
    }
}

export default VideoInfo;
