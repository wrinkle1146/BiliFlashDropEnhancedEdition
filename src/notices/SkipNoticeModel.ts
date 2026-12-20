import type { RuleCard } from "../content/skipRules/types";
import { ActionType, NoticeVisibilityMode, SponsorSourceType, SponsorTime } from "../types";
import { getAdvanceSkipText, getSkippingText } from "../utils/categoryUtils";
import { getNoticeAppearance, NoticeAppearanceScope } from './noticeAppearance';

export enum SegmentPlaybackState {
    Skipped,
    Pending,
}

export function isUpcomingCard(card: Pick<RuleCard, "phase">): boolean {
    return card.phase === "preview";
}

export function isAutoSkipCard(card: Pick<RuleCard, "phase" | "automatic">): boolean {
    return card.phase === "completed" || card.phase === "muted" || (card.phase === "preview" && card.automatic);
}

/** Two actions only for mute segments: mute/unmute and optionally seek past them. */
export function initialPlayback(autoSkip: boolean, action: ActionType): SegmentPlaybackState[] {
    const primary = autoSkip ? SegmentPlaybackState.Skipped : SegmentPlaybackState.Pending;
    return [primary, action === ActionType.Mute ? SegmentPlaybackState.Pending : primary];
}

export function noticePresentation(mode: NoticeVisibilityMode, upcoming: boolean, playback: SegmentPlaybackState): { small: boolean; faded: boolean } {
    const skipped = !upcoming && playback === SegmentPlaybackState.Skipped;
    const appearance = getNoticeAppearance(mode);
    const applies = (scope: NoticeAppearanceScope) => scope === 'all' || scope === 'handled' && skipped;
    return {
        small: applies(appearance.collapse),
        faded: applies(appearance.fade),
    };
}

export function isLocalAiOnlySegments(segments: readonly SponsorTime[]): boolean {
    return segments.length > 0 && segments.every((s) => s.source === SponsorSourceType.LocalAI);
}

export function getSkipNoticeTitle(segments: SponsorTime[], card: Pick<RuleCard, "phase" | "automatic">): string {
    const upcoming = isUpcomingCard(card);
    const autoSkip = isAutoSkipCard(card);
    const baseTitle = upcoming
        ? getAdvanceSkipText(segments, autoSkip)
        : getSkippingText(segments, !upcoming && autoSkip);
    return isLocalAiOnlySegments(segments) ? `[AI] ${baseTitle}` : baseTitle;
}

export function getSkipNoticeActionLabel(
    actionType: ActionType,
    playbackState: SegmentPlaybackState,
    forceSeek = false
): string {
    const effective = forceSeek ? ActionType.Skip : actionType;
    if (playbackState === SegmentPlaybackState.Skipped) {
        return chrome.i18n.getMessage(effective === ActionType.Mute ? "unmute" : "unskip");
    }
    return chrome.i18n.getMessage(effective === ActionType.Mute ? "mute" : "skip");
}

export function getMaxSkipNoticeCountdown(
    segment: Pick<SponsorTime, "actionType" | "segment">,
    autoSkip: boolean,
    video: Pick<HTMLVideoElement, "currentTime" | "playbackRate"> | null | undefined,
    skipNoticeDuration: number
): number {
    if (segment.actionType !== ActionType.Mute && autoSkip) {
        return skipNoticeDuration;
    }
    if (!video) return skipNoticeDuration;
    const duration = Math.ceil((segment.segment[1] - video.currentTime) * (1 / Math.max(0.01, video.playbackRate)));
    return Math.max(duration, skipNoticeDuration);
}
