import * as React from "react";
import { tLocalAi } from "../ai/i18n";
import Config from "../config";
import { keybindToString } from "../config/config";
import { primaryAction } from "../content/skipRules/intents";
import type { RuleCard, RuleEvent } from "../content/skipRules/types";
import type { NoticeClock } from "../notices/NoticeClock";
import {
    getMaxSkipNoticeCountdown,
    getSkipNoticeActionLabel,
    getSkipNoticeTitle,
    initialPlayback,
    isAutoSkipCard,
    isUpcomingCard,
    noticePresentation,
} from "../notices/SkipNoticeModel";
import { setStackCardExpanded, StackLayoutInfo } from "../render/SkipNoticeStack";
import { ActionType, SponsorTime } from "../types";
import StackNoticeComponent from "./StackNoticeComponent";

export interface LocalAiSkipNoticeCardProps {
    readonly id: string;
    readonly segment: SponsorTime;
    readonly ruleCard: RuleCard;
    readonly noticeClock?: NoticeClock;
    readonly showKeybindHint?: boolean;
    readonly getVideo: () => HTMLVideoElement | null;
    readonly getLayout: (host: HTMLElement) => StackLayoutInfo;
    readonly onAction: (event: RuleEvent) => void;
    readonly onDismissSegment?: (uuid: string) => void;
    readonly onClose: (uuid: string) => void;
    readonly onInteractionChange?: () => void;
}

interface LocalAiSkipNoticeCardState {
    compact: boolean;
}

/**
 * Shared LocalAI-only skip notice card built on top of Bilibili's `StackNoticeComponent`
 * and `SkipNoticeStack`, ensuring identical styling, animations, countdown behavior, and
 * controls on non-Bilibili players (such as Douyin XGPlayer).
 */
export class LocalAiSkipNoticeCard extends React.Component<
    LocalAiSkipNoticeCardProps,
    LocalAiSkipNoticeCardState
> {
    private readonly noticeRef = React.createRef<StackNoticeComponent>();
    private resizeObserver?: ResizeObserver;
    private configListener?: (changes: Record<string, unknown>) => void;

    state: LocalAiSkipNoticeCardState = {
        compact: false,
    };

    private get upcoming(): boolean {
        return isUpcomingCard(this.props.ruleCard);
    }

    private get autoSkip(): boolean {
        return isAutoSkipCard(this.props.ruleCard);
    }

    private get playbackState() {
        return initialPlayback(this.autoSkip, this.props.segment.actionType)[0];
    }

    private get isSmall(): boolean {
        return noticePresentation(Config.config.noticeVisibilityMode, this.upcoming, this.playbackState).small;
    }

    private get isFaded(): boolean {
        return noticePresentation(Config.config.noticeVisibilityMode, this.upcoming, this.playbackState).faded;
    }

    private getMaxCountdownTime = (): number => {
        return getMaxSkipNoticeCountdown(
            this.props.segment,
            this.autoSkip,
            this.props.getVideo(),
            Config.config.skipNoticeDuration || 4
        );
    };

    componentDidMount(): void {
        this.configListener = (changes) => {
            if ("noticeVisibilityMode" in changes) {
                this.forceUpdate();
                const el = this.noticeRef.current?.getElement().current;
                if (el) setStackCardExpanded(el, !this.isSmall);
            }
            if ("barTypes" in changes) this.forceUpdate();
        };
        Config.configSyncListeners.push(this.configListener);

        const stackHost = this.noticeRef.current?.getElement().current?.closest<HTMLElement>(".sponsorSkipStack");
        const player = stackHost?.parentElement ?? this.noticeRef.current?.getElement().current?.parentElement;
        if (player && typeof ResizeObserver !== "undefined") {
            const updateLayout = () => {
                const { width, height } = player.getBoundingClientRect();
                if (width <= 0 || height <= 0) return;
                const { compact } = this.props.getLayout(player);
                if (compact !== this.state.compact) this.setState({ compact });
            };
            updateLayout();
            this.resizeObserver = new ResizeObserver(updateLayout);
            this.resizeObserver.observe(player);
        }
    }

    componentWillUnmount(): void {
        this.resizeObserver?.disconnect();
        if (this.configListener) {
            const idx = Config.configSyncListeners.indexOf(this.configListener);
            if (idx >= 0) Config.configSyncListeners.splice(idx, 1);
            this.configListener = undefined;
        }
    }

    private handlePrimaryAction = (): void => {
        const { segment, ruleCard } = this.props;
        const event = primaryAction(
            segment.UUID,
            { phase: ruleCard.phase, automatic: ruleCard.automatic },
            false
        );
        this.props.onAction(event);
    };

    private handleDismiss = (): void => {
        const { segment } = this.props;
        this.props.onAction({ kind: "dismiss", id: segment.UUID });
        this.props.onDismissSegment?.(segment.UUID);
    };

    render(): React.ReactElement {
        const { segment, ruleCard } = this.props;
        const speedUpActive = ruleCard.phase === "speeding";
        const speedUpPaused = ruleCard.phase === "speed-paused";
        const showActionButton = segment.actionType !== ActionType.Poi;
        const isCompletedOrMuted = ruleCard.phase === "completed" || ruleCard.phase === "muted";
        const actionDataset =
            !this.upcoming && isCompletedOrMuted
                ? "undo"
                : this.upcoming && ruleCard.automatic
                    ? "deny"
                    : "skip";
        const buttonLabel = getSkipNoticeActionLabel(segment.actionType, this.playbackState, false);
        const hint =
            !this.state.compact && this.props.showKeybindHint && Config.config.skipKeybind
                ? ` (${keybindToString(Config.config.skipKeybind)})`
                : "";

        const firstColumn = (
            <>
                {showActionButton && (
                    <span className="sponsorSkipNoticeUnskipSection">
                        <button
                            type="button"
                            className="sponsorSkipObject sponsorSkipNoticeButton"
                            data-bsb-action={actionDataset}
                            onClick={this.handlePrimaryAction}
                        >
                            {buttonLabel + hint}
                        </button>
                    </span>
                )}
                {(speedUpActive || speedUpPaused) && (
                    <span className="sponsorSkipNoticeUnskipSection" style={{ marginLeft: "4px" }}>
                        <button
                            type="button"
                            className="sponsorSkipObject sponsorSkipNoticeButton"
                            onClick={() =>
                                this.props.onAction({
                                    kind: speedUpPaused ? "resume-speed" : "pause-speed",
                                    id: segment.UUID,
                                })
                            }
                        >
                            {chrome.i18n.getMessage(speedUpPaused ? "resumeSpeedUp" : "pauseSpeedUp")}
                        </button>
                    </span>
                )}
            </>
        );

        const bottomRow = [
            <tr id={"sponsorSkipNoticeSecondRow" + this.props.id} key={0}>
                <td
                    id={"sponsorTimesVoteButtonsContainer" + this.props.id}
                    className="sponsorTimesVoteButtonsContainer"
                >
                    <button
                        type="button"
                        className="sponsorSkipObject sponsorSkipNoticeButton"
                        data-bsb-action="dismiss"
                        onClick={this.handleDismiss}
                    >
                        {tLocalAi("dismissSegment")}
                    </button>
                </td>
            </tr>,
        ];

        const logoFill = Config.config.barTypes?.[segment.category]?.color ?? "#00d400";

        return (
            <StackNoticeComponent
                ref={this.noticeRef}
                idSuffix={this.props.id}
                noticeTitle={getSkipNoticeTitle([segment], ruleCard)}
                smaller={this.isSmall}
                compact={this.state.compact}
                startFaded={this.isFaded}
                logoFill={logoFill}
                firstColumn={firstColumn}
                bottomRow={bottomRow}
                maxCountdownTime={this.getMaxCountdownTime}
                noticeClock={this.props.noticeClock}
                upcomingStart={this.upcoming ? segment.segment[0] : undefined}
                playbackEnd={ruleCard.clock.kind === "media" ? ruleCard.clock.deadline : undefined}
                dismissalPaused={speedUpPaused}
                closeListener={() => this.props.onClose(segment.UUID)}
                onDismiss={() => this.props.onAction({ kind: "dismiss", id: segment.UUID })}
                onInteractionChange={() => this.props.onInteractionChange?.()}
                getVideo={this.props.getVideo}
                getLayout={this.props.getLayout}
                stopHostPropagation={true}
            />
        );
    }
}

export default LocalAiSkipNoticeCard;
