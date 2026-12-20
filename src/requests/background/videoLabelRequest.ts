import Config from "../../config";
import { isCategoryEnabled } from "../../config/categoryConfig";
import { getCategoryRecordKey, pickPreferredFullVideoCategory } from "../../config/categoryGroups";
import { BVID, Category, NewVideoID } from "../../types";
import { getVideoIDHash } from "../../utils/hash";
import { isDouyinVideoId, parseBvidAndCidFromVideoId } from "../../utils/videoIdUtils";
import { callAPI } from "../background-request-proxy";
import { LabelBlock } from "../type/requestType";
import { videoLabelCache } from "./backgroundCache";

async function fetchLabelBlock(prefix: string, skipServerCache: boolean): Promise<LabelBlock | null> {
    const response = await callAPI("GET", `/api/videoLabels/${prefix}`, {}, skipServerCache);

    if (!response.ok || response.status !== 200) return null;

    const data = JSON.parse(response.responseText) as Array<{ videoID: BVID; segments: Array<{ category: Category }> }>;

    // 同一视频可能返回多条整片标签（每条一个），先按视频聚合，再按显示优先级挑一个：
    // 组内标签（AIGC 内容）让位给其它整片标签。
    const categoriesByVideo = new Map<string, string[]>();
    for (const video of data || []) {
        if (!video?.videoID) continue;
        const categories = categoriesByVideo.get(video.videoID) ?? [];
        for (const segment of video.segments ?? []) {
            if (segment?.category) categories.push(segment.category);
        }
        categoriesByVideo.set(video.videoID, categories);
    }

    const block: LabelBlock = {};
    for (const [videoID, categories] of categoriesByVideo) {
        const preferred = pickPreferredFullVideoCategory(categories);
        if (preferred) block[videoID as BVID] = preferred as Category;
    }
    return block;
}

async function getOrFetchLabelBlock(prefix: string, refreshCache: boolean): Promise<LabelBlock> {
    const cached = await videoLabelCache.get(prefix, true);
    if (cached && !refreshCache) return cached;

    const block = await fetchLabelBlock(prefix, refreshCache);
    if (block) {
        await videoLabelCache.set(prefix, block);
        return block;
    }
    return {} as LabelBlock;
}

export async function getVideoLabelBackground(videoID: NewVideoID, refreshCache: boolean): Promise<Category | null> {
    if (isDouyinVideoId(videoID)) return null;
    const { bvId } = parseBvidAndCidFromVideoId(videoID);
    if (!bvId) return null;

    const prefix = (await getVideoIDHash(bvId)).slice(0, 4);
    const block = await getOrFetchLabelBlock(prefix, refreshCache);
    const category = block?.[bvId];
    if (!category) return null;

    // 组内子项（如 aigc_voiceover）与组键共用启用状态
    const selection = Config?.config?.categorySelections?.find(
        (entry) => entry.name === getCategoryRecordKey(category)
    );
    return isCategoryEnabled(selection) ? category : null;
}
