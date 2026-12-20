# Whisper 端侧 ASR 与抖音支持：选型与落地

本文汇总端侧 Whisper 集成与抖音支持的技术选型原因及当前仓库的实际落地情况。

---

## 一、选型原因

### 1. ASR 引擎与模型路线

- **不采用浏览器原生 ASR**：
  - Web Speech API `SpeechRecognition` 面向实时音频流、无词级时间戳，跨浏览器差异大（Chrome 139+ 端侧语言包需用户手势安装且存在不返回结果的问题；Edge Canary 暂不支持中文；Firefox 160+ 仅桌面端侧且功能不完整；Safari 仍只有云端 `webkitSpeechRecognition`）。
  - Chrome Built-in AI Prompt API 硬件门槛高且语言列表不含中文。
- **不引入 whisper.cpp / Rust**：
  - 仓库已有 `@huggingface/transformers@4.3.2` + `onnxruntime-web@1.31.1` 及 offscreen / inline-worker / Cache Storage 全套基建，直接复用 Transformers.js 路线改造成本最低。
- **模型注册表（4 选 1，剔除 `medium`）**：

  | 模型 | WASM q8 | WebGPU fp16+q4 | 取舍原因 |
  | --- | ---: | ---: | --- |
  | `whisper-tiny` | 40.8 MB | 103.2 MB | 速度最快但中文易错字/重复循环，仅作保底 |
  | `whisper-base`（默认） | 76.9 MB | 164.9 MB | 体积与速度均衡（Chrome 159 实测 20.7s 音频 RTF 0.065–0.069） |
  | `whisper-small` | 249.1 MB | 409.8 MB | 中文准确率明显提升（公开基准 CER 11.7% vs base 20.7%），中端推荐 |
  | `whisper-large-v3-turbo` | 不支持 | 1,608.5 MB | 4 层 decoder、质量最好；WASM 会 `std::bad_alloc`，仅限 WebGPU，无 WebGPU 时自动降级到 `small` |

  - 刻意剔除 `whisper-medium`：24 层 decoder 比 `large-v3-turbo` 更慢且在 WASM q8 下 OOM。
  - 实测长音频下 WebGPU 与 WASM 的自动 chunk 合并行为不一致，因此引擎侧显式按窗口切块（默认 30s / stride 5s / `max_new_tokens: 440`）并对输出做 `normalizeWhisperChunks` 规范化。

### 2. 音频获取与解码

- **不 hook MSE / 不解析 `blob:` src**：`fetch(video.currentSrc)` 对 MediaSource blob 直接失败，但两站都在接口 JSON 中下发纯音频流 URL。
- **不把实时 `captureStream()` / `tabCapture` 作主路径**：离线下载解码快于实时、时间轴严格从 0 对齐且可缓存；`captureStream` / `tabCapture` 仅保留作理论兜底。
- **站点取流策略**：
  - **B 站**：优先读取 MAIN world 的 `window.__playinfo__.data.dash.audio[]`（优先 `codecs === "mp4a.40.2"` 最低码率 AAC-LC），缺失时被动拦截 `/x/player/wbi/playurl` 响应；CDN 返回 `ACAO: *`，实测约 1.17 MB / 212s。
  - **抖音**：被动拦截 `/aweme/v1/web/aweme/detail/` 响应（或 MAIN world 同源签名 fetch 兜底），取 `video.bit_rate_audio[0].audio_meta.url_list`，优先 `fallback_url`（同源 302 可绕过 `main_url` 无 Referer 403），实测约 1.00 MB / 175s。
- **解码与重采样**：`decodeAudioData` → `OfflineAudioContext` 重采样到 16 kHz 单声道 Float32（实测 B 站解码 210ms + 重采样 114ms；抖音解码 397ms + 重采样 40ms）。
- **传输策略**：只把音频 URL 传给计算宿主（offscreen / worker）由其 fetch 并解码，避免跨消息传递大块 PCM；宿主 fetch 失败（`audio-fetch-failed`）时回退到 content 侧 fetch 后以 base64 传回。

### 3. 抖音接入与零 manifest 侵入

- **抖音无字幕 API**：实测网页版字幕仅随 `aweme/detail` 的 `cla_info` 下发，抽样 57 条全部缺失，无按需 ASR 接口 → 抖音直走 Whisper，B 站保持「CC → `ai-zh` → Whisper」优先级。
- **不查询 SponsorBlock 服务端**：后台 `getSegments` / 视频标签请求对 `douyin:` 前缀直接短路返回 404，仅走本地 Whisper + mmBERT。
- **稳定锚点**：抖音构建期类名哈希不稳定，只依赖 `data-e2e` 属性（`[data-e2e="feed-active-video"]`、`data-e2e-vid`）、自定义元素（`xg-progress`、`xg-controls`、`xg-icon.xgplayer-time`）和 MAIN world 的 `window.player`（`seek` / `play` / `pause` / `duration` / `currentTime`）。
- **动态注册内容脚本**：利用现有 manifest 的 `optional_host_permissions` / `optional_permissions`（`*://*/*`）和 `"scripting"` 权限，开启抖音开关时动态请求授权并通过 `chrome.scripting.registerContentScripts` 注册 MAIN 与 ISOLATED 脚本及 `content.css`，避免为抖音修改三端 manifest。
- **统一跳过卡片**：不维护独立抖音卡片 UI，直接复用 B 站的 `StackNoticeComponent` + `SkipNoticeStack` + `content.css`，保证样式、动效、倒计时、展开「忽略该片段」与快捷键行为一致。

### 4. 触发与缓存策略

- **opt-in**：`whisperEnabled`、`douyinEnabled` 默认均为 `false`。
- **抖音停留触发**：推荐流快速滑动场景下按累计实际播放时长触发（排除暂停与 seek 跳跃），默认播放 ≥ 8s、视频时长 ≥ 20s、播放比例 ≥ 10%。
- **B 站长视频确认**：无字幕视频默认阈值 10 分钟（`600s`），低于阈值自动转写，高于阈值弹确认条；`0` 为始终自动，`-1` 为始终确认。
- **结果缓存优先**：Whisper 转写结果与 mmBERT 检测结果各自缓存（不缓存会过期的签名音频 URL）；先查 Whisper 缓存，命中后再用其字幕指纹精确查 mmBERT 缓存，命中后直接跳过停留等待或长视频确认条并立即显示（保证切换 Whisper 模型/语言或清空转写缓存立即生效）。

---

## 二、具体落地

### 1. 数据流

```text
Content (ISOLATED)                       Background SW                  Offscreen / Inline Worker
──────────────────────────────────────   ────────────────────────────   ──────────────────────────
localAiManager.ts (B站无字幕兜底)         backgroundHandlers.ts          inference.worker.ts
douyinAdapter.ts  (抖音主路径)                 │                              │
  │                                            ├─ localAiCheckCache           │
  ├─ 1. 探测缓存 ─────────────────────────────→│  先查 Whisper，命中后再查精确 mmBERT │
  │     · 命中 Whisper + mmBERT → 直接显示     │                              │
  │     · 仅命中 Whisper → 跳过转写直跑 mmBERT │                              │
  ├─ 2. 音频 URL (audioCapture.ts)             │                              │
  ├─ 3. 触发策略 (triggerPolicy.ts)            ├─ whisperTranscribe ─────────→│ fetch → decodeAudioData
  │                                            │  (WhisperTranscribeCoordinator) → 16k mono resample
  │                                            │  写入 WhisperResultCache      │ → WhisperEngine.transcribe
  └─ 4. localAiDetect ────────────────────────→│  (LocalAiDetectCoordinator)  │ → normalizeWhisperChunks
        统一渲染跳过卡片与进度条覆盖层          │  写入 localAiResultCache     │ → mmBERT 推理
```

### 2. 模块布局

| 模块 | 职责 |
| --- | --- |
| `src/ai/whisper/types.ts` | Whisper 模型规格、错误码、转写结果与缓存状态类型 |
| `src/ai/whisper/models.ts` | 4 个模型注册表（实测字节数、文件清单、WebGPU/WASM dtype 解析、自动降级与 ETA 估算） |
| `src/ai/whisper/cache.ts` | `WhisperResultCache`，底层 `PersistentTTLCache("whisper_transcripts")`，key 为 `whisper\|modelId\|videoId\|cid\|language`（不含设备），支持动态 TTL（默认 168h / 7 天，50 条，512 KB，`0` 为永不过期） |
| `src/ai/whisper/modelStore.ts` | Whisper 权重检查、下载、本地导入与清理，复用 `src/ai/cacheStore.ts` |
| `src/ai/whisper/audioDecode.ts` | 音频 fetch、base64 编解码与 16 kHz 单声道重采样 |
| `src/ai/whisper/normalize.ts` | 长 cue 按标点/时长切分及异常短文本时间帽收敛 |
| `src/ai/whisper/engine.ts` | offscreen/worker 内分块 Whisper 推理（`computeWhisperChunkOffsets`） |
| `src/ai/whisper/handler.ts` | `WhisperTranscribeCoordinator`，缓存查询、并发去重、进度扇出与 `cancelVideo` |
| `src/ai/whisper/triggerPolicy.ts` | `DouyinTriggerPolicy` 播放停留状态机与 `evaluateBilibiliWhisperTrigger` |
| `src/ai/whisper/douyinScripting.ts` | 抖音域名授权检查/申请/撤销，动态注册 `js/document-douyin.js`（MAIN）、`js/content-douyin.js` + `content.css`（ISOLATED） |
| `src/ai/runCoordinator.ts` | Background 共享 `KeyedRunCoordinator`（`inFlight` 去重、`generation` / `cacheEpoch` 防过期回写、`tabRefCounts` 进度扇出、`cancelGroup`），同时驱动 mmBERT 与 Whisper 协调器 |
| `src/content/aiRunGuard.ts` | Content 侧共享 `VideoRunGuard`（同视频在途忽略重复触发，配置变更传 `allowPreempt: true` 抢占，切视频/重置自动发取消） |
| `src/ai/detectCoordinator.ts` | 精确字幕指纹缓存查询 `lookupCachedByCues`（与 Whisper 缓存严格联动，避免切换模型/语言或清空转写缓存后命中旧结果） |
| `src/ai/backgroundHandlers.ts` | 路由 `localAiCheckCache`、`whisperTranscribe`、`whisperCancel`、`whisperClearCache`、`whisperSyncDouyinScripts`；`localAiInvalidate` 同步清理两层缓存；启动与配置变更时自动同步抖音脚本 |
| `src/ai/urls.ts` / `src/ai/cacheStore.ts` | 统一 canonical cache host（`https://model-cache.bsb.invalid/`）、ModelScope / 镜像源链与共享 Cache Storage 读写校验 |
| `src/document/audioCapture.ts` / `src/document/subtitleCapture.ts` | B 站 `__playinfo__` + playurl 拦截，抖音 `aweme/detail` 拦截与同源签名 fetch |
| `src/document/douyinDocument.ts` / `src/document/douyinPlayerBridge.ts` | 抖音 MAIN world 入口及 `window.player` 通信桥（读状态、`seek`、播放/暂停） |
| `src/content/aiMessaging.ts` | 共享 `sendAiMessage` / `sendCacheCheckMessage` / `runDetectWithAutoResume`（含 `host-evicted` 重试与 MV3 offscreen 端口保活，B 站与抖音复用）/ `runWhisperWithPageFetchFallback` / `buildLocalAiSegmentUuid` |
| `src/content/whisperManager.ts` / `src/content/localAiManager.ts` | B 站无字幕/需登录回退、缓存预查跳过确认条、长视频确认横幅与 `whisperCancel` |
| `src/content/douyinAdapter.ts` | 抖音 content 主控制器：监听滑块切换、立即查缓存跳过停留、调度流水线、处理 popup 消息与 `hideSegment` |
| `src/content/douyinSkipRunner.ts` | 复用 `skipRules` 引擎执行自动/手动跳过与倍速；`publish()` 仅在卡片集合实际变化时触发 `onCardsChanged`（避免每 120ms 重建 DOM 丢点击） |
| `src/content/douyinPlayerUi.ts` | 在 `xg-progress` 注入 `#douyinPreviewbar`、Tooltip、`Shift+Click` 快跳、控制栏按钮，并用 React Portal 挂载统一跳过卡片 |
| `src/notices/SkipNoticeModel.ts` / `src/render/SkipNoticeStack.ts` / `src/components/StackNoticeComponent.tsx` / `src/components/SkipNoticeComponent.tsx` | 抽离 `isLocalAiOnlySegments`、`getSkipNoticeTitle`、`getSkipNoticeActionLabel`、`getMaxSkipNoticeCountdown`；为栈和卡片增加可选 `getVideo`、`getLayout`、`getScreenContainer`、`stopHostPropagation` |
| `src/components/LocalAiSkipNoticeCard.tsx` | 基于 `StackNoticeComponent` 的共享 LocalAI 跳过卡片组件（当前用于抖音侧；B 站仍由 `SkipNoticeComponent` 内的 LocalAI 分支渲染） |
| `src/options/localAi/WhisperSettingsSection.tsx` / `ModelAcquireParts.tsx` / `src/popup/VideoInfo/VideoInfo.tsx` | 设置页 Whisper 与抖音配置、模型下载/导入管理；Popup 展示转写/确认/缓存命中状态 |
| `src/requests/background/segmentRequest.ts` / `videoLabelRequest.ts` | 对 `douyin:` 前缀短路，避免请求 SponsorBlock 服务端 |

### 3. 新增配置项（`src/config.ts`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `whisperEnabled` | `false` | 启用 Whisper 无字幕兜底 |
| `whisperModelId` | `"onnx-community/whisper-base"` | Whisper 模型 |
| `whisperDevicePreference` | `"auto"` | `auto` / `webgpu` / `wasm` |
| `whisperModelHost` | `"auto"` | 模型下载源（支持 HF / hf-mirror / ModelScope / 自定义） |
| `whisperModelScopeRepo` | `""` | 自定义 ModelScope 仓库 |
| `whisperCustomMirrorUrl` | `""` | 自定义镜像源 URL |
| `whisperLanguage` | `"zh"` | 转写语言 |
| `whisperCacheTTLHours` | `168` | 转写缓存 TTL（小时，`0` 永不过期） |
| `douyinEnabled` | `false` | 启用抖音支持（动态申请权限并注册脚本） |
| `douyinTriggerDelaySec` | `8` | 抖音累计播放触发延迟（秒） |
| `douyinMinVideoDurationSec` | `20` | 抖音最短参与分析时长（秒） |
| `douyinMinPlayRatioPct` | `10` | 抖音最小累计播放比例（%） |
| `bilibiliLongVideoThresholdSec` | `600` | B 站长视频确认阈值（秒；`0` 始终自动，`-1` 始终确认） |

### 4. 上游侵入控制

- Whisper 与抖音业务主体全部位于 fork 自有文件内；未新增三端 manifest 改动（抖音走运行时 `scripting.registerContentScripts` 注入 `js` + `css: ["content.css"]`）。
- 相关上游文件改动限于 `src/config.ts` 追加字段默认值、`src/content/messageHandler.ts` 路由消息、`webpack/webpack.common.js` 增加 `content-douyin` / `document-douyin` 入口，以及 `SkipNoticeStack` / `StackNoticeComponent` / `SkipNoticeComponent` / `SkipNoticeModel` 的可选宿主适配扩展。
- 跳过卡片在抖音侧替换掉原 `.bsb-douyin-notice-*` 后，通过 `css: ["content.css"]` 直接复用 B 站样式（代价是独立的 `content-douyin.js` 会打包一份 React 运行时）；替换 `closing` 态卡片时传入 `keepRoot = true` 并在 `flushNoticePortals` 前 `ensureNoticeRoot`，防止 `noticeRoot` 被提前卸载。
- 跨浏览器边界：Firefox / Safari 构建目标中 `wasmAllowed: false`（无 WebGPU 时 Whisper 与抖音端侧分析不可用）；抖音 MAIN-world 脚本动态注册依赖浏览器支持 `chrome.scripting.registerContentScripts({ world: "MAIN" })`。

### 5. 验证覆盖

- **单元测试**：`test/whisperModelsAndNormalize.test.ts`、`test/whisperAudioCapture.test.ts`、`test/whisperCacheAndHandler.test.ts`、`test/whisperTriggerPolicy.test.ts`、`test/aiRunGuard.test.ts`、`test/localAiDetectCoordinator.test.ts`、`test/douyinNoServer.test.ts`、`test/douyinPlayerAndSkip.test.ts`、`test/entryImports.test.ts`。
- **端到端测试**：
  - `e2e/whisper-bilibili.spec.ts`：CC 优先于 Whisper、短片无字幕回退与缓存复用、长视频确认条及缓存后重载直接显示。
  - `e2e/whisper-douyin.spec.ts`：动态脚本注册、停留触发、`xg-progress` 覆盖层与 `Shift+Click`、`douyin:` 服务端短路、统一 `.sponsorSkipStackCard` 跳过/取消跳过、切 slide 清理、切回已缓存视频（未播放）直接显示。
  - `e2e/player-surfaces.spec.ts`：验证 B 站 `inline-mini` 与 `document-pip` 共享卡片交互未受影响。
- **构建与校验**：`npm run lint` 与 `npm run check:bundle:all`（Chrome / Firefox / Safari 均 0 违规）。
