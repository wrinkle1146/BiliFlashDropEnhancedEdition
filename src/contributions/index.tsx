import * as React from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import Config from "../config";
import { getEffectiveServers } from "../config/serverPreferences";
import { asyncRequestToServer } from "../requests/requests";
import { setUsername } from "../requests/user";
import { shortCategoryName } from "../utils/categoryUtils";
import { getHash } from "../utils/hash";
import { applyLanguageSetting, initI18n } from "../utils/i18n";
import CommunityPanel from "./CommunityPanel";
import { RecentFeedback } from "./ContributionOverview";
import ContributionTrend from "./ContributionTrend";
import { ct, uiLocaleTag } from "./i18n";
import {
    calendarRangeLabel,
    contributionCalendarDates,
    ContributionStats,
    duration,
    intensity,
    isContributionCalendar,
    number,
    segmentTime,
    segmentVideoUrl,
} from "./model";
import { ContributionDashboardData, loadContributionDashboard } from "./serverAdapter";
import {
    AccountStandingPanel,
    CategoryBreakdownPanel,
    NoServerSetup,
    ProfileSummaryGrid,
} from "./StandardPanels";

const categoryLabel = (category: string): string => shortCategoryName(category) || category;
const localToday = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

function serverHostLabel(address: string): string {
    if (!address) return "";
    try {
        return new URL(address).host;
    } catch {
        return address.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    }
}

function Calendar({ data, dates, loading = false }: { data: ContributionStats; dates: string[]; loading?: boolean }) {
    const submissions = data.submissions.filter((d) => d.date >= dates[0] && d.date <= dates[dates.length - 1]);
    const counts = new Map(submissions.map((d) => [d.date, d.count]));
    const initial = data.year === Number(data.today.slice(0, 4)) ? data.today : dates[dates.length - 1];
    const [selected, setSelected] = React.useState(initial);
    const buttons = React.useRef<Record<string, HTMLButtonElement>>({});
    const [hovered, setHovered] = React.useState<string | null>(null);
    const [focused, setFocused] = React.useState<string | null>(null);
    const tooltipDate = loading ? null : hovered ?? focused;
    const tooltipID = React.useId();
    const tooltip = React.useRef<HTMLDivElement>(null);
    const [position, setPosition] = React.useState<{ left: number; top: number } | null>(null);

    React.useLayoutEffect(() => {
        if (!tooltipDate) return undefined;
        const place = () => {
            const button = buttons.current[tooltipDate];
            if (!button || !tooltip.current) return;
            const anchor = button.getBoundingClientRect();
            const box = tooltip.current.getBoundingClientRect();
            const left = Math.max(8, Math.min(window.innerWidth - box.width - 8, anchor.left + anchor.width / 2 - box.width / 2));
            const above = anchor.top - box.height - 8;
            const top = Math.max(8, Math.min(window.innerHeight - box.height - 8, above >= 8 ? above : anchor.bottom + 8));
            setPosition({ left, top });
        };
        place();
        window.addEventListener("resize", place);
        window.addEventListener("scroll", place, true);
        return () => {
            window.removeEventListener("resize", place);
            window.removeEventListener("scroll", place, true);
        };
    }, [tooltipDate, data]);

    React.useEffect(() => {
        const button = buttons.current[selected];
        const scroller = button?.closest(".calendar-scroll") as HTMLElement | null;
        if (!button || !scroller) return undefined;
        const reveal = () => {
            if (selected === dates[dates.length - 1]) scroller.scrollLeft = scroller.scrollWidth;
            else if (scroller.scrollWidth > scroller.clientWidth) {
                scroller.scrollLeft +=
                    button.getBoundingClientRect().left - scroller.getBoundingClientRect().left - scroller.clientWidth / 2;
            }
        };
        reveal();
        const observer = new ResizeObserver(reveal);
        observer.observe(scroller);
        return () => observer.disconnect();
    }, [selected, dates[0], dates[dates.length - 1]]);

    const offset = (new Date(`${dates[0]}T00:00:00Z`).getUTCDay() + 6) % 7;
    const chosen = data.impact.find((d) => d.date === tooltipDate);
    const isEnglish = uiLocaleTag().startsWith("en");
    const monthNames = isEnglish
        ? ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        : null;
    const weekLabels = isEnglish ? ["Mon", "", "Wed", "", "Fri", "", "Sun"] : ["一", "", "三", "", "五", "", "日"];

    return (
        <>
            <div className="calendar-scroll">
                <div className="calendar-inner">
                    <div
                        className="month-row"
                        style={{ gridTemplateColumns: `repeat(${Math.ceil((offset + dates.length) / 7)}, minmax(0, 1fr))` }}
                    >
                        {dates
                            .map((date, index) => ({ date, index }))
                            .filter(({ date, index }) => date.endsWith("-01") || (index === 0 && Number(date.slice(8)) <= 21))
                            .map(({ date, index }) => {
                                const monthNum = Number(date.slice(5, 7));
                                const label = monthNames
                                    ? monthNames[monthNum - 1]
                                    : `${monthNum}${ct("contribCalendarMonthSuffix", "月")}`;
                                return (
                                    <span
                                        key={date}
                                        style={{
                                            gridColumn: `${Math.min(
                                                Math.floor((offset + index) / 7) + 1,
                                                Math.ceil((offset + dates.length) / 7) - 2
                                            )} / span 3`,
                                            textAlign: index > dates.length - 14 ? "right" : undefined,
                                        }}
                                    >
                                        {label}
                                    </span>
                                );
                            })}
                    </div>
                    <div className="calendar-body">
                        <div className="week-labels">
                            {weekLabels.map((v, i) => (
                                <span key={i}>{v}</span>
                            ))}
                        </div>
                        <div
                            className="heatmap"
                            style={{ gridTemplateColumns: `repeat(${Math.ceil((offset + dates.length) / 7)}, minmax(0, 1fr))` }}
                            aria-label={`${dates[0]} - ${dates[dates.length - 1]}`}
                        >
                            {Array.from({ length: offset }, (_, i) => (
                                <span key={`blank${i}`} />
                            ))}
                            {dates.map((date, i) => (
                                <button
                                    key={date}
                                    ref={(el) => {
                                        buttons.current[date] = el;
                                    }}
                                    className={`day level-${intensity(counts.get(date) ?? 0)} ${date === selected ? "selected" : ""}`}
                                    disabled={loading || date > data.today}
                                    tabIndex={date === selected ? 0 : -1}
                                    aria-label={
                                        loading
                                            ? date
                                            : `${date}: ${ct(
                                                  "contribCalendarTooltipSubmissions",
                                                  `提交 ${counts.get(date) ?? 0} 个片段`,
                                                  String(counts.get(date) ?? 0)
                                              )}`
                                    }
                                    aria-pressed={date === selected}
                                    aria-describedby={tooltipDate === date ? tooltipID : undefined}
                                    onMouseEnter={() => setHovered(date)}
                                    onMouseLeave={() => setHovered(null)}
                                    onFocus={() => setFocused(date)}
                                    onBlur={() => setFocused(null)}
                                    onClick={() => {
                                        setSelected(date);
                                        setFocused(date);
                                    }}
                                    onKeyDown={(event) => {
                                        if (event.key === "Escape") {
                                            setHovered(null);
                                            setFocused(null);
                                        }
                                        const delta = { ArrowRight: 7, ArrowLeft: -7, ArrowUp: -1, ArrowDown: 1 }[
                                            event.key
                                        ];
                                        if (delta !== undefined) {
                                            event.preventDefault();
                                            setHovered(null);
                                            const next = dates[i + delta];
                                            if (next && next <= data.today) {
                                                setSelected(next);
                                                buttons.current[next]?.focus();
                                            }
                                        }
                                    }}
                                />
                            ))}
                        </div>
                    </div>
                </div>
            </div>
            <div className="calendar-bottom">
                <div className="legend">
                    {ct("contribCalendarLess", "少")}{" "}
                    {[0, 1, 2, 3, 4].map((i) => (
                        <i key={i} className={`level-${i}`} title={["0", "1–2", "3–5", "6–9", "10+"][i]} />
                    ))}{" "}
                    {ct("contribCalendarMore", "多")}
                </div>
            </div>
            {tooltipDate &&
                createPortal(
                    <div
                        ref={tooltip}
                        id={tooltipID}
                        className="calendar-tooltip"
                        role="tooltip"
                        style={{ ...position, visibility: position ? "visible" : "hidden" }}
                    >
                        <strong>{tooltipDate}</strong>
                        <span>
                            {ct(
                                "contribCalendarTooltipSubmissions",
                                `提交 ${number(counts.get(tooltipDate) ?? 0)} 个片段`,
                                number(counts.get(tooltipDate) ?? 0)
                            )}
                        </span>
                        {chosen?.skips != null && chosen.savedMs != null && (
                            <span>
                                {ct(
                                    "contribCalendarTooltipDaySkips",
                                    `当天全部片段被跳过 ${number(chosen.skips)} 次 · ${duration(chosen.savedMs)}`,
                                    [number(chosen.skips), duration(chosen.savedMs)]
                                )}
                            </span>
                        )}
                    </div>,
                    document.body
                )}
        </>
    );
}

async function requestCalendar(publicUserID: string, year: number): Promise<Pick<ContributionStats, "submissions">> {
    const response = await asyncRequestToServer("GET", "/api/contributionStats", {
        publicUserID,
        year,
        fields: "calendar",
    });
    if (response.status !== 200) throw new Error(ct("contribCalendarRetryFail", "日历加载失败，请重试。"));
    const value: unknown = JSON.parse(response.responseText);
    if (!isContributionCalendar(value, publicUserID, year)) {
        throw new Error(ct("contribCalendarBadFormat", "日历数据格式不正确。"));
    }
    return value;
}

function CalendarPanel({ data, refreshing }: { data: ContributionStats; refreshing: boolean }) {
    const currentYear = Number(data.today.slice(0, 4));
    const [historicalYear, setHistoricalYear] = React.useState<number | null>(null);
    const year = historicalYear ?? currentYear;
    const [view, setView] = React.useState<{ data: ContributionStats; dates: string[] } | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState("");
    const [retry, setRetry] = React.useState(0);

    React.useEffect(() => {
        let active = true;
        setLoading(true);
        setError("");
        const dates = contributionCalendarDates(year, data.today);
        const years = [...new Set(dates.map((date) => Number(date.slice(0, 4))))];
        void Promise.all(
            years.map((partYear) =>
                partYear === data.year ? Promise.resolve(data) : requestCalendar(data.publicUserID, partYear)
            )
        )
            .then((parts) => {
                if (active) {
                    setView({ data: { ...data, year, submissions: parts.flatMap((part) => part.submissions) }, dates });
                }
            })
            .catch((reason) => {
                if (active) {
                    setError(
                        reason instanceof Error
                            ? reason.message
                            : ct("contribCalendarRetryFail", "日历加载失败，请重试。")
                    );
                }
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, [data, year, retry]);

    const dates = view?.dates ?? contributionCalendarDates(year, data.today);
    const calendarData = view?.data ?? { ...data, year, submissions: [] };
    const pending = loading || refreshing;
    const submissions = calendarData.submissions.filter(
        (day) => day.date >= dates[0] && day.date <= dates[dates.length - 1]
    );
    const total = submissions.reduce((sum, day) => sum + day.count, 0);

    return (
        <section className="panel calendar-panel" aria-busy={pending}>
            <div className="calendar-layout">
                <div className="calendar-content">
                    <div className="section-head">
                        <div className="calendar-title">
                            <h2>{ct("contribCalendarTitle", "提交日历")}</h2>
                            <span className="calendar-range">{calendarRangeLabel(dates)}</span>
                            <div className="calendar-summary">
                                <strong>
                                    {pending ? "—" : number(total)}{" "}
                                    <span>{ct("contribCalendarSummaryUnit", "个片段")}</span>
                                </strong>
                            </div>
                        </div>
                    </div>
                    {error && (
                        <div className="calendar-feedback" role="alert">
                            {error}
                            <button onClick={() => setRetry((n) => n + 1)}>
                                {ct("contribCalendarRetry", "重试日历")}
                            </button>
                        </div>
                    )}
                    <Calendar key={`${dates[0]}:${dates[dates.length - 1]}`} data={calendarData} dates={dates} loading={pending} />
                </div>
                <nav className="calendar-years" aria-label={ct("contribCalendarYearsAria", "日历年份")}>
                    {Array.from({ length: Math.max(0, currentYear - 2023) }, (_, i) => currentYear - i).map((option) => (
                        <button
                            key={option}
                            aria-pressed={year === option}
                            onClick={() => setHistoricalYear(option === currentYear ? null : option)}
                        >
                            {option}
                        </button>
                    ))}
                </nav>
            </div>
        </section>
    );
}

function LoadingDashboard({ loading }: { loading: boolean }) {
    return (
        <div
            className="loading-dashboard"
            aria-busy={loading}
            aria-label={
                loading
                    ? ct("contribLoadingAria", "正在加载贡献数据")
                    : ct("contribNotLoadedAria", "贡献数据尚未加载")
            }
        >
            <section className="summary-grid four-col" aria-label={ct("contribLifetimeAria", "累计贡献")}>
                {[
                    ct("contribTotalSkips", "累计被跳过"),
                    ct("contribSavedForOthers", "累计为大家节省"),
                    ct("contribTotalSubmissions", "累计提交"),
                    ct("contribLocalSavedTitle", "自己已节省"),
                ].map((label) => (
                    <article className="summary-card" key={label}>
                        <span>{label}</span>
                        <div className="skeleton skeleton-number" />
                    </article>
                ))}
            </section>
            <section className="details-grid standard-grid">
                <div className="panel">
                    <div className="section-head">
                        <h2>{ct("contribCategoryBreakdownTitle", "提交分类分布")}</h2>
                    </div>
                    {Array.from({ length: 5 }, (_, i) => (
                        <div className="skeleton skeleton-row" key={i} />
                    ))}
                </div>
                <div className="panel">
                    <div className="section-head">
                        <h2>{ct("contribAccountStandingTitle", "账户状态与权限")}</h2>
                    </div>
                    {Array.from({ length: 5 }, (_, i) => (
                        <div className="skeleton skeleton-row" key={i} />
                    ))}
                </div>
            </section>
        </div>
    );
}

function App() {
    const [configReady, setConfigReady] = React.useState(false);
    const [data, setData] = React.useState<ContributionDashboardData | null>(null);
    const [error, setError] = React.useState("");
    const [loading, setLoading] = React.useState(true);
    const [retry, setRetry] = React.useState(0);
    const [, setLangTick] = React.useState(0);
    const [hasServer, setHasServer] = React.useState(false);
    const [serverAddress, setServerAddress] = React.useState("");
    const [isTestingServer, setIsTestingServer] = React.useState(false);
    const [localStats, setLocalStats] = React.useState({ skips: 0, minutesSaved: 0 });
    const [barColors, setBarColors] = React.useState<typeof Config.config.barTypes | undefined>(undefined);

    const [rankingRange, setRankingRange] = React.useState<"lifetime" | "week">("lifetime");
    const [calendarMounted, setCalendarMounted] = React.useState(false);
    const [topMetric, setTopMetric] = React.useState<"bySkips" | "bySavedMs">("bySkips");

    const [editingUsername, setEditingUsername] = React.useState(false);
    const [usernameDraft, setUsernameDraft] = React.useState("");
    const [usernameError, setUsernameError] = React.useState("");
    const [savingUsername, setSavingUsername] = React.useState(false);
    const [copiedId, setCopiedId] = React.useState(false);

    const syncConfigSnapshot = React.useCallback(() => {
        const testing = Boolean(Config.config.testingServer);
        const primary = getEffectiveServers().primary;
        setIsTestingServer(testing);
        setServerAddress(primary);
        setHasServer(testing || Boolean(primary));
        setLocalStats({
            skips: Config.config.skipCount ?? 0,
            minutesSaved: Config.config.minutesSaved ?? 0,
        });
        setBarColors(Config.config.barTypes);
        document.documentElement.dataset.theme = Config.config.darkMode ? "dark" : "light";
        document.documentElement.lang = uiLocaleTag();
        document.title = ct("contribPageTitle", "我的贡献 · 我将如闪电般空降EE");
    }, []);

    React.useEffect(() => {
        let active = true;
        const onSyncChange = (changes: Record<string, unknown>) => {
            if (!active) return;
            if ("language" in changes) {
                void applyLanguageSetting(Config.config.language).then(() => {
                    if (!active) return;
                    syncConfigSnapshot();
                    setLangTick((n) => n + 1);
                });
            }
            if (
                ["darkMode", "skipCount", "minutesSaved", "barTypes", "testingServer", "serverPreferences"].some(
                    (key) => key in changes
                )
            ) {
                syncConfigSnapshot();
            }
            if (["userID", "serverPreferences", "testingServer", "officialServers"].some((key) => key in changes)) {
                setData(null);
                setRetry((n) => n + 1);
            }
        };
        const onLocalChange = (changes: Record<string, unknown>) => {
            if (!active) return;
            if ("officialServers" in changes) {
                syncConfigSnapshot();
                setData(null);
                setRetry((n) => n + 1);
            }
        };

        void Config.ready.then(() => {
            if (!active) return;
            syncConfigSnapshot();
            setConfigReady(true);
            Config.configSyncListeners.push(onSyncChange);
            Config.configLocalListeners.push(onLocalChange);
        });

        return () => {
            active = false;
            const syncIndex = Config.configSyncListeners.indexOf(onSyncChange);
            if (syncIndex >= 0) Config.configSyncListeners.splice(syncIndex, 1);
            const localIndex = Config.configLocalListeners.indexOf(onLocalChange);
            if (localIndex >= 0) Config.configLocalListeners.splice(localIndex, 1);
        };
    }, [syncConfigSnapshot]);

    React.useEffect(() => {
        if (!configReady) return undefined;
        if (!hasServer) {
            setData(null);
            setError("");
            setLoading(false);
            return undefined;
        }

        let active = true;
        setLoading(true);
        setError("");
        (async () => {
            if (!Config.config.userID) {
                throw new Error(
                    ct("contribNoUserId", "还没有贡献身份。请先在视频页使用空降助手，再打开此页。")
                );
            }
            const publicUserID = await getHash(Config.config.userID);
            const result = await loadContributionDashboard(
                publicUserID,
                Number(localToday().slice(0, 4)),
                serverAddress,
                isTestingServer
            );
            if (active) {
                setData(result);
                Config.config.isVip = result.profile.vip;
                Config.config.permissions = result.profile.permissions as typeof Config.config.permissions;
                Config.config.sponsorTimesContributed = result.profile.segmentCount;
            }
        })()
            .catch((e) => {
                if (active) {
                    setError(
                        e instanceof Error ? e.message : ct("contribNetworkError", "网络连接失败，请稍后重试。")
                    );
                }
            })
            .finally(() => {
                if (active) setLoading(false);
            });

        return () => {
            active = false;
        };
    }, [configReady, hasServer, serverAddress, isTestingServer, retry]);

    React.useEffect(() => {
        if (!data || loading) return undefined;
        const refresh = () => {
            setRetry((n) => n + 1);
        };
        const onVisible = () => {
            if (
                document.visibilityState === "visible" &&
                (localToday() !== (data.extended?.today ?? localToday()) ||
                    Date.now() - Date.parse(data.fetchedAt) >= 300000)
            ) {
                refresh();
            }
        };
        const nextDay = Date.parse(`${localToday()}T00:00:00+08:00`) + 86400000;
        const timer = window.setTimeout(() => {
            if (document.visibilityState === "visible") refresh();
        }, Math.max(50, nextDay - Date.now() + 50));
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [data, loading]);

    const handleCopyPublicId = async () => {
        if (!data?.publicUserID) return;
        try {
            await navigator.clipboard.writeText(data.publicUserID);
            setCopiedId(true);
            window.setTimeout(() => setCopiedId(false), 1800);
        } catch {
            // Clipboard access may be unavailable in restricted contexts.
        }
    };

    const handleUsernameSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        const trimmed = usernameDraft.trim();
        if (!trimmed) {
            setUsernameError(ct("contribUsernameEmpty", "用户名不能为空"));
            return;
        }
        if (trimmed.length > 64) {
            setUsernameError(ct("contribUsernameTooLong", "用户名长度不能超过 64 个字符"));
            return;
        }
        if (data && trimmed === data.profile.userName) {
            setEditingUsername(false);
            setUsernameError("");
            return;
        }

        setSavingUsername(true);
        setUsernameError("");
        try {
            const response = await setUsername(trimmed);
            if (response.status === 200) {
                setEditingUsername(false);
                setData((prev) =>
                    prev ? { ...prev, profile: { ...prev.profile, userName: trimmed } } : prev
                );
            } else if (response.status === 429) {
                setUsernameError(ct("contribUsernameRateLimited", "修改过于频繁，每分钟只能修改一次"));
            } else if (response.status === 400) {
                setUsernameError(ct("contribUsernameInvalid", "用户名不符合服务器规范"));
            } else {
                setUsernameError(ct("contribUsernameSaveFailed", "用户名保存失败，请稍后重试"));
            }
        } catch {
            setUsernameError(ct("contribUsernameSaveFailed", "用户名保存失败，请稍后重试"));
        } finally {
            setSavingUsername(false);
        }
    };

    const serverBadge = !hasServer
        ? { className: "server-badge offline", text: ct("contribServerNotConfigured", "未配置服务器") }
        : isTestingServer
          ? { className: "server-badge testing", text: ct("contribServerTesting", "测试服务器") }
          : data?.capabilities?.readOnly
            ? {
                  className: "server-badge readonly",
                  text: `${serverHostLabel(serverAddress)} · ${ct("contribServerReadOnly", "只读节点")}`,
              }
            : {
                  className: "server-badge online",
                  text: serverHostLabel(serverAddress) || ct("contribServerConnected", "已连接"),
              };

    const extended = data?.extended ?? null;
    const topSegments =
        (rankingRange === "lifetime" ? extended?.historicalTopSegments : extended?.topSegments)?.[topMetric] ?? [];

    const formattedUpdated = data
        ? new Date(data.extended?.generatedAt ?? data.fetchedAt).toLocaleTimeString(uiLocaleTag(), {
              timeZone: "Asia/Shanghai",
              hour12: false,
          })
        : "";

    return (
        <main>
            <header className="topbar">
                <div className="brand">
                    <img src="../icons/IconSponsorBlocker64px.png" alt="" />
                    <span>{ct("contribBrandName", "我将如闪电般空降EE")}</span>
                    <span className={serverBadge.className}>{serverBadge.text}</span>
                </div>
                <nav className="page-links" aria-label={ct("contribNavAria", "页面导航")}>
                    <a href="../options/options.html">{ct("contribNavOptions", "设置")}</a>
                    <a
                        href="https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition"
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        {ct("contribNavSource", "项目代码")} <span aria-hidden="true">↗</span>
                    </a>
                </nav>
            </header>

            <section className="intro">
                <div>
                    <h1>{ct("contribTitle", "我的贡献")}</h1>
                    {!data ? (
                        <p>{ct("contribSubtitleDefault", "查看提交记录、累计跳过与节省时长。")}</p>
                    ) : editingUsername ? (
                        <form className="username-editor" onSubmit={(e) => void handleUsernameSubmit(e)}>
                            <input
                                type="text"
                                maxLength={64}
                                value={usernameDraft}
                                placeholder={ct("contribUsernamePlaceholder", "输入新用户名（最多 64 字符）")}
                                onChange={(e) => setUsernameDraft(e.target.value)}
                                disabled={savingUsername}
                                autoFocus
                            />
                            <button type="submit" disabled={savingUsername}>
                                {ct("contribSaveUsername", "保存")}
                            </button>
                            <button
                                type="button"
                                disabled={savingUsername}
                                onClick={() => {
                                    setEditingUsername(false);
                                    setUsernameError("");
                                }}
                            >
                                {ct("contribCancelEdit", "取消")}
                            </button>
                            {usernameError && (
                                <span className="username-error" role="alert">
                                    {usernameError}
                                </span>
                            )}
                        </form>
                    ) : (
                        <div className="identity-row">
                            <span className="identity-name" title={data.profile.userName}>
                                {ct("contribUserPrefix", `用户：${data.profile.userName}`, data.profile.userName)}
                            </span>
                            <button
                                type="button"
                                className="inline-action-btn"
                                onClick={() => {
                                    setUsernameDraft(
                                        data.profile.userName === data.publicUserID ? "" : data.profile.userName
                                    );
                                    setUsernameError("");
                                    setEditingUsername(true);
                                }}
                            >
                                {ct("contribEditUsername", "修改用户名")}
                            </button>
                            <button
                                type="button"
                                className="inline-action-btn copy-id-btn"
                                title={data.publicUserID}
                                onClick={() => void handleCopyPublicId()}
                            >
                                {copiedId
                                    ? ct("contribCopiedPublicId", "已复制")
                                    : ct("contribCopyPublicId", "复制公开 ID")}
                            </button>
                            {data.profile.vip && (
                                <span className="status-badge vip">{ct("contribVipBadge", "VIP 贡献者")}</span>
                            )}
                            {data.profile.warnings > 0 && (
                                <span className="status-badge warn">
                                    {ct(
                                        "contribWarningsBadge",
                                        `${number(data.profile.warnings)} 条警告`,
                                        number(data.profile.warnings)
                                    )}
                                </span>
                            )}
                            {data.profile.banned && (
                                <span className="status-badge danger">
                                    {ct("contribBannedBadge", "受限账户")}
                                </span>
                            )}
                        </div>
                    )}
                </div>

                {hasServer && (
                    <div className="updated">
                        <span>
                            {data
                                ? ct("contribUpdatedAt", `更新于 ${formattedUpdated}`, formattedUpdated)
                                : "—"}
                        </span>
                        <button disabled={loading} onClick={() => setRetry((n) => n + 1)}>
                            {ct("contribRefreshData", "刷新数据")}
                        </button>
                        <div className="load-feedback" aria-live="polite" hidden={!error}>
                            {error ? (
                                <div role="alert">
                                    <span>
                                        {error}
                                        {data ? ` ${ct("contribShowingCached", "当前显示上次加载的数据。")}` : ""}
                                    </span>
                                    <button onClick={() => setRetry((n) => n + 1)}>
                                        {ct("contribReload", "重新加载")}
                                    </button>
                                </div>
                            ) : null}
                        </div>
                    </div>
                )}
            </section>

            {configReady && !hasServer && (
                <NoServerSetup localSkips={localStats.skips} localMinutesSaved={localStats.minutesSaved} />
            )}

            {configReady && hasServer && !data && <LoadingDashboard loading={loading} />}

            {data && (
                <div className="dashboard" aria-busy={loading}>
                    <ProfileSummaryGrid
                        data={data}
                        localSkips={localStats.skips}
                        localMinutesSaved={localStats.minutesSaved}
                    />

                    {extended ? (
                        <>
                            <RecentFeedback key={data.publicUserID} data={extended} />
                            <ContributionTrend data={extended} />
                            <section className="details-grid standard-grid">
                                <CategoryBreakdownPanel breakdown={data.breakdown} categoryColors={barColors} />
                                <AccountStandingPanel
                                    profile={data.profile}
                                    latestSegment={data.latestSegment}
                                    showLatestSegment={false}
                                />
                            </section>
                            <section className="details-grid">
                                <div className="panel segment-ranking">
                                    <div className="section-head">
                                        <div>
                                            <h2>{ct("contribMySegmentsTitle", "我的片段")}</h2>
                                        </div>
                                        <div className="ranking-controls">
                                            <select
                                                aria-label={ct("contribRankingRangeAria", "片段排行范围")}
                                                value={rankingRange}
                                                onChange={(event) =>
                                                    setRankingRange(event.target.value as "lifetime" | "week")
                                                }
                                            >
                                                <option value="lifetime">
                                                    {ct("contribRangeLifetime", "累计")}
                                                </option>
                                                <option value="week">{ct("contribRangeWeek", "近 7 日")}</option>
                                            </select>
                                            <select
                                                aria-label={ct("contribRankingSortAria", "片段排行排序")}
                                                value={topMetric}
                                                onChange={(e) =>
                                                    setTopMetric(e.target.value as "bySkips" | "bySavedMs")
                                                }
                                            >
                                                <option value="bySkips">
                                                    {ct("contribSortBySkips", "跳过次数从高到低")}
                                                </option>
                                                <option value="bySavedMs">
                                                    {ct("contribSortBySaved", "节省时长从高到低")}
                                                </option>
                                            </select>
                                        </div>
                                    </div>
                                    <div className="ranking-scroll">
                                        <table
                                            aria-label={
                                                rankingRange === "lifetime"
                                                    ? ct("contribRankingTableLifetimeAria", "累计片段排行")
                                                    : ct("contribRankingTableWeekAria", "近7日片段排行")
                                            }
                                        >
                                            <thead>
                                                <tr>
                                                    <th scope="col">{ct("contribColRank", "排名")}</th>
                                                    <th scope="col">{ct("contribColSegment", "片段")}</th>
                                                    <th
                                                        scope="col"
                                                        aria-sort={topMetric === "bySkips" ? "descending" : "none"}
                                                    >
                                                        {ct("contribColSkips", "被跳过")}
                                                    </th>
                                                    <th
                                                        scope="col"
                                                        aria-sort={topMetric === "bySavedMs" ? "descending" : "none"}
                                                    >
                                                        {ct("contribColSaved", "节省时长")}
                                                    </th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {topSegments.map((segment, index) => {
                                                    const url = segmentVideoUrl(
                                                        segment.videoID,
                                                        segment.startTime,
                                                        segment.part
                                                    );
                                                    return (
                                                        <tr key={segment.uuid}>
                                                            <td className="rank-number">{index + 1}</td>
                                                            <td className="segment-info">
                                                                {url ? (
                                                                    <a
                                                                        href={url}
                                                                        target="_blank"
                                                                        rel="noopener noreferrer"
                                                                        title={`${segment.title || segment.videoID} · ${
                                                                            segment.part
                                                                                ? ct(
                                                                                      "contribOpenPartTitle",
                                                                                      `打开第 ${segment.part} P`,
                                                                                      String(segment.part)
                                                                                  )
                                                                                : ct(
                                                                                      "contribOpenVideoHomeTitle",
                                                                                      "打开视频首页（缺少分P信息）"
                                                                                  )
                                                                        }`}
                                                                    >
                                                                        {segment.title || segment.videoID} ↗
                                                                    </a>
                                                                ) : (
                                                                    <span>{segment.videoID}</span>
                                                                )}
                                                                <small>
                                                                    {segment.part
                                                                        ? `P${segment.part} · `
                                                                        : ct("contribUnknownPart", "分P未知 · ")}
                                                                    {segmentTime(segment.startTime)}–
                                                                    {segmentTime(segment.endTime)} ·{" "}
                                                                    {categoryLabel(segment.category)}
                                                                </small>
                                                            </td>
                                                            <td>{number(segment.skips)}</td>
                                                            <td>{duration(segment.savedMs)}</td>
                                                        </tr>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                    {!topSegments.length && (
                                        <p className="ranking-empty">
                                            {rankingRange === "lifetime"
                                                ? ct("contribRankingEmptyLifetime", "还没有片段收获")
                                                : ct("contribRankingEmptyWeek", "近 7 日暂无片段收获")}
                                        </p>
                                    )}
                                </div>
                                <CommunityPanel refreshToken={retry} />
                            </section>
                            <details
                                className="panel contribution-disclosure calendar-disclosure"
                                onToggle={(event) => {
                                    if (event.currentTarget.open) setCalendarMounted(true);
                                }}
                            >
                                <summary>{ct("contribCalendarTitle", "提交日历")}</summary>
                                {calendarMounted && <CalendarPanel data={extended} refreshing={loading} />}
                            </details>
                        </>
                    ) : (
                        <>
                            <section className="details-grid standard-grid">
                                <CategoryBreakdownPanel breakdown={data.breakdown} categoryColors={barColors} />
                                <AccountStandingPanel
                                    profile={data.profile}
                                    latestSegment={data.latestSegment}
                                    showLatestSegment={true}
                                />
                            </section>
                            {data.extendedMessage && (
                                <p className="mode-notice">{data.extendedMessage}</p>
                            )}
                        </>
                    )}
                </div>
            )}

            <footer>{ct("contribFooterText", "我将如闪电般空降EE · 我的贡献")}</footer>
        </main>
    );
}

void Config.ready
    .then(() => initI18n())
    .finally(() => {
        createRoot(document.getElementById("app")).render(<App />);
    });
