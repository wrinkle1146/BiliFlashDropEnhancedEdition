import * as React from "react";
import { createRoot } from "react-dom/client";
import Config from "../config";
import { duration, number } from "../contributions/model";
import { ct, uiLocaleTag } from "../contributions/i18n";
import { asyncRequestToServer } from "../requests/requests";
import { shortCategoryName } from "../utils/categoryUtils";
import { initI18n } from "../utils/i18n";
import { parseWrapped, parseWrappedYear, Wrapped, videoUrl } from "./model";

type State =
    | { kind: "loading" }
    | { kind: "noUser" }
    | { kind: "error" }
    | { kind: "ready"; data: Wrapped };

const categoryLabel = (category: string): string => shortCategoryName(category) || category;

function formatDate(value: string): string {
    const [year, month, day] = value.split("-").map(Number);
    return new Intl.DateTimeFormat(uiLocaleTag(), { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })
        .format(new Date(Date.UTC(year, month - 1, day)));
}

function selectableYears(now = Date.now()): number[] {
    const current = new Date(now + 8 * 3600 * 1000).getUTCFullYear();
    const years: number[] = [];
    for (let year = current; year >= 2020; year--) years.push(year);
    return years;
}

function SummaryCard({ label, value, hint, accent }: { label: string; value: string; hint?: string; accent?: boolean }) {
    return <div className={"summary-card" + (accent ? " accent" : "")}>
        <span>{label}</span>
        <strong>{value}</strong>
        {hint && <small>{hint}</small>}
    </div>;
}

function Months({ data }: { data: Wrapped }) {
    const max = Math.max(1, ...data.months);
    return <section className="panel">
        <div className="section-head"><h2>{ct("wrappedMonthsTitle", "每月提交")}</h2></div>
        <div className="wrapped-months" role="list">
            {data.months.map((value, index) => <div key={index} className="wrapped-month" role="listitem"
                aria-label={`${ct("wrappedMonth", `${index + 1}月`, String(index + 1))}: ${number(value)}`}>
                <span className="wrapped-month__value">{value > 0 ? number(value) : ""}</span>
                <span className="wrapped-month__bar" style={{ height: `${Math.round((value / max) * 100)}%` }}
                    data-empty={value === 0 || undefined} />
                <span className="wrapped-month__label">{index + 1}</span>
            </div>)}
        </div>
        <ul className="wrapped-facts">
            {data.busiestDay && <li>{ct("wrappedBusiestDay", "", [formatDate(data.busiestDay.date), number(data.busiestDay.submissions)])}</li>}
            {data.firstSubmission && <li>{ct("wrappedFirstSubmission", "", formatDate(data.firstSubmission))}</li>}
        </ul>
    </section>;
}

function Categories({ data }: { data: Wrapped }) {
    const total = Math.max(1, data.categories.reduce((sum, item) => sum + item.segments, 0));
    return <section className="panel">
        <div className="section-head"><h2>{ct("wrappedCategoriesTitle", "你最常标记的类别")}</h2></div>
        <ul className="wrapped-bars">
            {data.categories.slice(0, 6).map(item => <li key={item.category}>
                <span className="wrapped-bars__label">{categoryLabel(item.category)}</span>
                <span className="wrapped-bars__track">
                    <span className="wrapped-bars__fill" style={{
                        width: `${Math.max(2, Math.round((item.segments / total) * 100))}%`,
                        background: (Config.config.barTypes as unknown as Record<string, { color?: string } | undefined>)?.[item.category]?.color,
                    }} />
                </span>
                <span className="wrapped-bars__value">{number(item.segments)}</span>
            </li>)}
        </ul>
    </section>;
}

function VideoLink({ videoID, title }: { videoID: string; title: string | null }) {
    const url = videoUrl(videoID);
    const label = title || ct("wrappedUntitled", "（暂无标题）");
    return <span className="wrapped-video">
        {url ? <a href={url} target="_blank" rel="noreferrer">{label}</a> : label}
        <small>{videoID}</small>
    </span>;
}

function Review({ data }: { data: Wrapped }) {
    return <>
        <div className="summary-grid">
            <SummaryCard label={ct("wrappedSubmissions", "提交片段")} value={number(data.submissions)} accent />
            <SummaryCard label={ct("wrappedVideos", "涉及视频")} value={number(data.videos)} />
            <SummaryCard label={ct("wrappedSkips", "被跳过次数")} value={number(data.skips)} />
            <SummaryCard label={ct("wrappedSaved", "为观众节省")} value={duration(data.savedMs)}
                hint={ct("wrappedSavedHint", "统计今年提交的片段至今被跳过的时间")} />
        </div>
        <Months data={data} />
        {data.categories.length > 0 && <Categories data={data} />}
        {data.topVideos.length > 0 && <section className="panel">
            <div className="section-head"><h2>{ct("wrappedTopVideosTitle", "被跳过最多的视频")}</h2></div>
            <ol className="wrapped-videos">
                {data.topVideos.map(video => <li key={video.videoID}>
                    <VideoLink videoID={video.videoID} title={video.title} />
                    <span className="wrapped-videos__skips">{ct("wrappedVideoSkips", "", number(video.skips))}</span>
                </li>)}
            </ol>
        </section>}
        {data.fastest && <section className="panel">
            <div className="section-head"><h2>{ct("wrappedFastestTitle", "手速最快的一次")}</h2></div>
            <p className="wrapped-fastest">
                <VideoLink videoID={data.fastest.videoID} title={data.fastest.title} />
                <span>{ct("wrappedFastestText", "", duration(data.fastest.afterPublishMs))}</span>
            </p>
        </section>}
    </>;
}

function App() {
    const [year, setYear] = React.useState(() => parseWrappedYear(new URLSearchParams(location.search).get("year")));
    const [state, setState] = React.useState<State>({ kind: "loading" });
    const [retry, setRetry] = React.useState(0);

    React.useEffect(() => {
        document.documentElement.dataset.theme = Config.config.darkMode ? "dark" : "light";
        document.documentElement.lang = uiLocaleTag();
    }, []);

    React.useEffect(() => {
        document.title = ct("wrappedPageTitle", `${year} 年度回顾`, String(year));
        const url = new URL(location.href);
        url.searchParams.set("year", String(year));
        history.replaceState(null, "", url);

        const userID = Config.config.userID;
        if (!userID) {
            setState({ kind: "noUser" });
            return undefined;
        }
        let active = true;
        setState({ kind: "loading" });
        asyncRequestToServer("GET", "/api/wrapped", { userID, year: String(year) })
            .then(response => {
                const data = response.ok ? parseWrapped(JSON.parse(response.responseText)) : null;
                if (active) setState(data ? { kind: "ready", data } : { kind: "error" });
            })
            .catch(() => { if (active) setState({ kind: "error" }); });
        return () => { active = false; };
    }, [year, retry]);

    const data = state.kind === "ready" ? state.data : null;
    return <main>
        <header className="topbar">
            <div className="brand">
                <img src="../icons/IconSponsorBlocker.svg" alt="" width="28" height="28" />
                <span>{ct("fullName", "我将如闪电般空降EE")}</span>
            </div>
            <label className="wrapped-year">
                <span>{ct("wrappedYearLabel", "年份")}</span>
                <select value={year} onChange={event => setYear(Number(event.target.value))}>
                    {selectableYears().map(value => <option key={value} value={value}>{value}</option>)}
                </select>
            </label>
        </header>

        <section className="intro wrapped-hero">
            <h1>{ct("wrappedHeading", `你的 ${year} 空降回顾`, String(year))}</h1>
            {data && data.submissions > 0 && <p>{data.userName
                ? ct("wrappedGreeting", "", data.userName)
                : ct("wrappedGreetingAnonymous", "谢谢你这一年为大家标记片段。")}</p>}
        </section>

        {state.kind === "loading" && <p className="wrapped-status" role="status">{ct("wrappedLoading", "正在生成年度回顾…")}</p>}
        {state.kind === "noUser" && <p className="wrapped-status">{ct("wrappedNoUser", "还没有用户 ID，提交过片段后再来看看吧。")}</p>}
        {state.kind === "error" && <p className="wrapped-status" role="alert">
            {ct("wrappedLoadFailed", "年度回顾加载失败，服务器可能尚未支持此功能。")}{" "}
            <button onClick={() => setRetry(value => value + 1)}>{ct("wrappedRetry", "重试")}</button>
        </p>}
        {data && data.submissions === 0 && <section className="panel wrapped-empty">
            <h2>{ct("wrappedEmptyTitle", "这一年还没有提交片段")}</h2>
            <p>{ct("wrappedEmptyText", "看视频时遇到恰饭或片头，按下标记按钮就能帮到下一位观众。")}</p>
        </section>}
        {data && data.submissions > 0 && <Review data={data} />}

        <footer>{ct("wrappedFooter", "每年 12 月 31 日至春节假期结束提供入口 · 时间以台北时间计算")}</footer>
    </main>;
}

void Config.ready
    .then(() => initI18n())
    .finally(() => {
        createRoot(document.getElementById("app")).render(<App />);
    });
