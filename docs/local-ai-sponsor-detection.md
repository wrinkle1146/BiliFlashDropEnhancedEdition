# 端侧 AI 字幕恰饭检测（Local AI Sponsor Detection）设计与实现

> 环境基线：2026-12 · Chrome 153 / Edge / Firefox 162.0 / Safari 27.2（macOS）；iOS / iPadOS 不支持。

---

## 1. 目标、边界与隔离原则

基于本地微调完成的 `jhu-clsp/mmBERT-small`（0.14B 双向 ModernBERT Token Classification，`hidden_size=384`，22 层），在桌面端浏览器扩展（Chrome / Edge / Chromium、Firefox、macOS Safari）内实现**纯端侧、离线可用的 B 站字幕恰饭片段检测**：

- **字幕覆盖**：优先读取 B 站官方中文字幕（人工上传 `zh-CN` / `zh-Hans` > 官方 AI 字幕 `ai-zh`），零音频解码延迟。
- **独立隔离**：端侧检测产物标记为 `SponsorSourceType.LocalAI = 4`，与社区服务器片段严格隔离——拥有独立总开关（默认关闭）、触发模式（`fallback` / `always` / `offlineOnly`）、跳过方式、灵敏度阈值、切窗重叠长度与 UI 标识，**绝不触发社区投票接口**。

---

## 2. 硬件实测基线与决策依据

### 2.1 模型变体、评测与后端基线

**主模型为 `mmBERT-small`（26,911 条视频训练，含 `22,619` `bili_cc` + `7,018` `faster-whisper large-v3-turbo` 重转录；相对早期 `mmBERT-base` 体积缩小约 55%，1,363 条测试集 `@thr=0.90`、`merge_gap=6.0s` 下 `Span F1@0.50 = 0.9267`、`bili_cc` `0.9323`、`whisper` `0.9087`，`Span F1@0.75 = 0.8872`，边界 MAE `1.905 s`（`bili_cc` `1.838 s`），干净视频误报 `4/314 = 1.27%`（`@thr=0.95` 为 `3/314 = 0.96%`），`Cue F1 = 0.9432`）**：

| 变体 | 打包体积 | 适用后端 | Chrome 50 视频验收（RTX 4070 Ti） | `mean \|Δp\|` vs PyTorch | Cue / Span F1@0.5 |
| --- | ---: | --- | --- | ---: | ---: |
| `q4f16` | **102.6 MB** | 仅 WebGPU | 首次 2.44 s · `seq=1024` **`24.5 ms`** p50 / `27.9 ms` p95 | `0.00074` | `0.9770 / 0.9859` |
| `fp16` | **282.0 MB** | WebGPU + WASM | 首次 3.13 s · `seq=1024` **`23.9 ms`** p50 / `28.3 ms` p95 | `0.00020` | `0.9753 / 0.9444` |
| `int8` | **171.2 MB** | WASM SIMD 4T + WebGPU | 首次 2.89 s · 动态长 **`894.5 ms`** p50 / `952.8 ms` p95 | `0.00072` | `0.9757 / 0.9444` |
| `fp32` | **563.1 MB** | WASM + WebGPU | 全精度基准权重 | — | — |

架构级策略沿自前代 `mmBERT-base`（`0.31B`）在 RTX 5070 Ti 与 Apple M5 上的多后端横向实测基线（同架构/同量化算子特征不变，`mmBERT-small` 在其基础上体积与延迟再降约一半）：

| 设备 & 后端（`mmBERT-base` 基线） | 模型变体（约计体积） | 首次加载 | `seq=1024` | `seq=432` (动态) | `seq=317` (动态) | 中位视频 (3 窗) | `mean \|Δp\|` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5070 Ti · WebGPU | `q4f16` (221 MB) | 2.07 s | 43.9 ms | ~25 ms | ~20 ms | ~0.12 s | 0.00165 |
| Apple M5 · WebGPU (Metal-3) | `fp16` (587 MB) | 1.71 s | 182.5 ms | 156.8 ms | 49.9 ms | ~0.52 s | 0.00068 |
| Apple M5 · WebGPU (Metal-3) | `q4f16` (221 MB) | 1.22 s *(缓存 0.36 s)* | 1,462.7 ms | 661.2 ms | 562.0 ms | ~3.6 s | 0.00250 |
| Apple M5 · WASM SIMD 4T (COOP/COEP) | `fp32` (1.1 GB) | 2.69 s | 1,539.5 ms | 562.5 ms | 390.7 ms | ~3.6 s | 0.00042 |
| Apple M5 · WASM SIMD 4T (COOP/COEP) | `fp16` (587 MB) | 1.76 s | 1,820.6 ms | 628.8 ms | 440.0 ms | ~4.3 s | 0.00039 |
| Apple M5 · WASM SIMD 1T (无 COOP/COEP) | `fp32` (1.1 GB) | 2.49 s | 5,430.2 ms | 1,919.3 ms | 1,384.5 ms | ~12.8 s | 0.00042 |
| WASM（任意线程） | `q4f16` | ❌ 不支持 `GatherBlockQuantized` | — | — | — | — | — |

上述实测直接决定了执行策略：
1. **多变体自适应选择**：统一支持 `q4f16`（仅 WebGPU，独显首选，102.6 MB）、`fp16`（Apple Metal WebGPU 比 `q4f16` 快 ~8 倍，且兼顾 WASM，282.0 MB）、`int8`（`DynamicQuantizeLinear` + `MatMulInteger`，保留 `mlp/Wo` 与 `classifier` 为 `fp32`，171.2 MB）、`fp32`（兼容兜底，563.1 MB）；苹果 GPU 首选 `fp16`，独立 GPU 首选 `q4f16`。
2. **动态尾窗**：仅满窗为 1024 token，尾窗按实际 `seqLen` 传入（`padToWindowSize: false`，概率漂移 `< 0.0002`，耗时降低 60%–75%）。
3. **可配置切窗重叠**：支持 `localAiWindowOverlap` 配置 `128 / 256 / 384 / 512`（默认 `128`），全链路透传至推理 Worker 并纳入结果缓存键（与模型版本 `mmbert-small-v2`、仓库、视频 ID、cid、灵敏度、变体、字幕指纹联合构成缓存键）。

### 2.2 跨浏览器可行性与实测决策（macOS Apple Silicon，`seq=1024`，`mmBERT-base fp16` 基线）

| 目标浏览器 | 支持方案 | 允许后端 | 实测耗时（`seq=1024`） | 关键约束与决策原因 |
| --- | --- | --- | --- | --- |
| **Chrome / Edge / Chromium** | 支持（MV3 SW + `offscreen`） | WebGPU + WASM (4T/1T) | WebGPU **202 ms** / WASM 4T **1.5 s** | [chrome-manifest-extra.json](../manifest/chrome-manifest-extra.json#L13-L18) 开启 COOP `same-origin` + COEP `credentialless`（`minimum_chrome_version: "113"`）以启用 `SharedArrayBuffer` 与多线程 WASM SIMD（`recommendedWasmThreads` 上限 4）；SW 无 DOM，由离屏页托管 Worker |
| **Firefox 162+** | 支持（MV2 + `inline-worker`） | **仅允许 WebGPU**（禁用 WASM） | WebGPU **400 ms** / WASM 1T **5.6 s** | 不支持 manifest COOP/COEP（Bug 1673477 / 1750654），WASM 恒单线程且过慢；无 `chrome.offscreen` 但 background page 可直接 `new Worker`；`persistent: false` 空闲 ~29–30 s 被回收；`adapter.info` 三字段实测全空 `""`；`window.fetch` 受 expanded principal 限制需切到 `content.fetch` |
| **Safari 27.2（macOS）** | 支持（MV2 + `inline-worker`） | **仅允许 WebGPU**（禁用 WASM） | WebGPU **256 ms** / WASM 1T **25.6 s**（JSPI 27.0 s） | 无 `SharedArrayBuffer` 与 COOP/COEP；无 `chrome.offscreen`，可在 background page 直接 `new Worker`；`adapter.info` 含不可枚举原型 getter `"apple"`；扩展 Worker 内 Cache Storage 配额实测 82.5 GB；按非持久宿主兜底（`persistent: false` 时空闲 ~30–50 s 回收） |
| **iOS / iPadOS** | **不做** | — | — | 扩展原即 macOS-only，iOS 需独立容器 App 与审核链路，且 WebKit 加载大型 `.onnx_data` 内存翻倍 |

设计上的三条核心准则：
1. **Firefox / Safari 严禁退回单线程 WASM，Chrome / Edge 开启多线程 WASM**：Firefox/Safari 下 WebGPU 不可用时统一判为 `unavailable`（原因码 `wasm-disabled`），明确提示“需要 WebGPU”；Chrome/Edge 通过 COOP/COEP 解锁 `SharedArrayBuffer` 与多线程 WASM SIMD（无 WebGPU 时可自动回退 WASM，且 `int8` 单选或默认仅装 `int8` 时走多线程 WASM）。
2. **三端共用 ORT `webgpu` + `asyncify` 产物**：实测 `@huggingface/transformers` 经由 `onnxruntime-web/webgpu` 入口配合 `ort-wasm-simd-threaded.asyncify.{mjs,wasm}`（25.7 MiB）在 Firefox 为 **400 ms/窗**、Safari 为 **256 ms/窗**（321 / 259 / 256 ms）；裸 `ort.all.min.mjs` + `jsep` 在两浏览器均慢约一倍以上（FF 2.3 s / Safari 652 ms）。WebGPU 管线仍依赖 wasm 胶水处理 CPU 算子与会话初始化，不可省略；打包后 Firefox 全包体约 30.8 MB（低于 45 MB 上限）。
3. **统一绕过 `blob:` 动态 `import()` 拦截**：三浏览器扩展 CSP 均收口为 `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`。Firefox（`moz-extension:`）与 Safari（`safari-web-extension:`）的 Worker 因缺少 `chrome.runtime.id` 会使 `transformers.js` `loadWasmFactory()` 走 `blob:` 包装导致 `TypeError`。构建期必须将三条协议全部注入白名单并剥离远端 CDN 引用。

---

## 3. 模块架构与落地实现

### 3.1 目录拓扑与分层调用链

```text
Content Script (src/content/localAiManager.ts)
   ├── 字幕拉取 (src/ai/subtitleFetcher.ts + src/document/subtitleCapture.ts)
   ├── 按需保活 (src/ai/keepalive.ts -> "bsb-local-ai-keepalive")
   └── 自动续跑循环 (runDetectWithAutoResume, MAX_AUTO_RESUMES = 2)
          │
          ▼ runtime.sendMessage("localAiDetect" / "localAiProgress")
Background (src/background.ts -> src/ai/backgroundHandlers.ts)
   ├── 任务保活追踪 (LocalAiKeepaliveTracker, src/ai/keepalive.ts)
   ├── 缓存查重 + 在途合流 + 进度推送 (LocalAiDetectCoordinator, src/ai/detectCoordinator.ts)
   └── LocalAiEngine (src/ai/engine.ts)
          ├── 非持久宿主: runChunkedDetectJob (src/ai/job.ts -> chrome.storage.session)
          └── ComputeHost (src/ai/host/index.ts)
                 ├── OffscreenHost (src/ai/host/offscreenHost.ts -> offscreen.ts -> WorkerRunner)
                 └── InlineWorkerHost (src/ai/host/inlineWorkerHost.ts -> WorkerRunner)
                                                                      │
                                                                      ▼ Dedicated Worker
                                                           src/ai/offscreen/inference.worker.ts
```

全量端侧 AI 模块清单（入口隔离红线：`content.ts`、`popup`、`options.ts`、`background.ts` **绝不引入** `@huggingface/transformers` 或 `onnxruntime-web`，仅由 `inference.worker.ts` 独占引用）：

- [src/ai/types.ts](../src/ai/types.ts)：模型变体规格、默认值（`DEFAULT_LOCAL_AI_REPO = "wrinkle1146/BSB-Subtitle-Sponsor-Detector"`）、推理契约、错误码、状态与配置类型。
- [src/ai/postprocess.ts](../src/ai/postprocess.ts)：滑窗切分、动态尾窗、fp16 解码、`bidirectional_max_margin` 拼接、cue 概率聚合、区间合并过滤与重叠长度标准化。
- [src/ai/urls.ts](../src/ai/urls.ts)：RFC 2606 规范化 Cache Key（`https://model-cache.bsb.invalid/{repo}/resolve/main/{file}`）与镜像 URL 校验解析。
- [src/ai/modelStore.ts](../src/ai/modelStore.ts)：Cache Storage 管理（HTTP 多镜像流式下载与本地目录 `webkitdirectory`/多选文件 `file.stream()` 零峰值流式导入、损坏校验与删除）。
- [src/ai/subtitleFetcher.ts](../src/ai/subtitleFetcher.ts)：字幕选轨、清洗、WBI 签名兜底与 Firefox `content.fetch` 安全适配。
- [src/ai/capability.ts](../src/ai/capability.ts)：纯函数能力档位判定 `resolveCapability()`（`gpu` / `wasm-mt` / `wasm-1t` / `unavailable`）及构建策略开关 `isWasmAllowed()`。
- [src/ai/device.ts](../src/ai/device.ts)：WebGPU / WASM 能力探测（包含无 `adapter.info` 时的 macOS 兜底）、`resolveExecutionPlan()` 与 `wasmAllowed = false` 强拦截。
- [src/ai/benchmark.ts](../src/ai/benchmark.ts)：Options 硬件组合跑分候选列表与推荐排序（在 `wasmAllowed = false` 时跳过并标注 WASM 项）。
- [src/ai/host/](../src/ai/host/)：`ComputeHost` 接口（`types.ts`）、Chrome `OffscreenHost`（`offscreenHost.ts`）、Firefox/Safari `InlineWorkerHost`（`inlineWorkerHost.ts`）与构建选路（`index.ts`）。
- [src/ai/engine.ts](../src/ai/engine.ts)：`LocalAiEngine` 统一编排推理、探测、跑分与分宿主空闲回收（`offscreen` 5 分钟、`inline-worker` 60 秒）。
- [src/ai/backgroundHandlers.ts](../src/ai/backgroundHandlers.ts)：集中处理 `localAi*` 后台消息路由、配置默认值合并与本地结果缓存实例（`localAiResultCache`），使 `background.ts` 与 `backgroundCache.ts` 保持零逆向耦合。
- [src/ai/detectCoordinator.ts](../src/ai/detectCoordinator.ts)：`LocalAiDetectCoordinator` 统一管理后台冷缓存查重与在途 `cacheKey` 合流、按 run 隔离的多 tab 引用计数进度推送，以及 `invalidate()` / `onCacheCleared()` 写回防竞态。
- [src/ai/job.ts](../src/ai/job.ts)：`chrome.storage.session` 分片任务队列、断点续跑与清理（`clearAllLocalAiJobs()`）。
- [src/ai/keepalive.ts](../src/ai/keepalive.ts)：非持久后台长连端口心跳及断连识别（客户端 `startLocalAiKeepaliveSession()` 与后台端 `LocalAiKeepaliveTracker`）。
- [src/ai/offscreen/](../src/ai/offscreen/)：协议定义 `protocol.ts`（`LOCAL_AI_PROTOCOL = 2`）、可复用 `WorkerRunner`（`workerRunner.ts`）、Chromium 离屏页桥接 `offscreen.ts` 与纯推理 `inference.worker.ts`。

### 3.2 构建矩阵与合规守卫

- **Target 矩阵**（[webpack/webpack.common.js](../webpack/webpack.common.js#L105-L296) & [src/globals.d.ts](../src/globals.d.ts#L11-L17)）：
  - `chrome` / `chromium` / `edge`：`{ host: "offscreen", wasmAllowed: true }`，manifest 开启 `COOP same-origin` + `COEP credentialless`（`minimum_chrome_version: "113"`），打包 `offscreen.ts`、`offscreen.html`、`aiInferenceWorker.ts` 与 `dist/ort/`；
  - `firefox` / `safari`：`{ host: "inline-worker", wasmAllowed: false }`，打包 `aiInferenceWorker.ts` 与 `dist/ort/`，**不打包** `offscreen.html` 与 `js/offscreen.js`（`CleanStaleTargetArtifacts` 在切目标后清理残留）；
  - 统一 `DefinePlugin` 常量：`__BSB_LOCAL_AI_SUPPORTED__`、`__BSB_LOCAL_AI_HOST__`、`__BSB_LOCAL_AI_WASM_ALLOWED__`、`__BSB_ORT_ASSETS__`、`__BSB_LOCAL_AI_MOCK_HOST__`（仅 `development` 为 `true`）。
- **Loader 补丁**（[webpack/stripCdnLoader.js](../webpack/stripCdnLoader.js#L13-L55)）：
  - 清除 `@huggingface/transformers` 内置 `cdn.jsdelivr.net` 路径；
  - 将 `IS_CHROME_AVAILABLE` 扩展至 `location.protocol` 命中 `chrome-extension:` / `moz-extension:` / `safari-web-extension:`，阻止 `blob:` 包装；匹配失效时直接中断构建。
- **Manifest**（[manifest/firefox-manifest-extra.json](../manifest/firefox-manifest-extra.json#L2-L37)、[manifest/safari-manifest-extra.json](../manifest/safari-manifest-extra.json#L2-L36)）：
  - MV2 配置 `"content_security_policy": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"`，无 `offscreen` 权限；Firefox 保持 `"persistent": false`，Safari 保持 `"page": "background.html"`。
- **构建产物合规脚本**（[scripts/check-bundle.js](../scripts/check-bundle.js#L45-L172)、`npm run check:bundle:all`）：
  - 校验无 `cdn.jsdelivr.net` / `unpkg.com` 及 `import("http...")`；
  - 校验 `dist/ort/` 仅含 `asyncify` 文件（禁止 `jspi`/`jsep`）、`dist/js/aiInferenceWorker.js` 含对应 target 协议守卫、CSP 含 `'wasm-unsafe-eval'` 且无裸 `'unsafe-eval'` 与远端协议、`background.js`/`content.js` 不包含 `onnxruntime`、`firefox` 全包 `< 45 MB`，并按 `host` 类型断言 `offscreen` 产物与权限的存在或缺失。

### 3.3 宿主生命周期、后端回读与保活续跑

- **宿主与 Worker 隔离**：
  - `OffscreenHost` 处理 `chrome.offscreen` 并发创建竞态、Chrome 113–115 探活恢复、端口瞬断重试与超时强关文档；`offscreen.ts` 严格校验证件来源（`sender.id === chrome.runtime.id && !sender.tab`）。
  - `WorkerRunner` 用单槽 `queueTail` 串行化模型任务，`probe` 与 `dispose` 绕过队列避免阻塞；切换 `webgpu`/`wasm` 时重置 Worker 以重建 Emscripten pthread 池，每次 `benchmark` 前后强制重建/销毁。
- **实际后端回读**（[inference.worker.ts](../src/ai/offscreen/inference.worker.ts#L188-L423)）：
  - `handleDetect` 与 `handleDetectWindows` 共用 `runWindowInferenceBatch()` 与 `validateProtocolVersion()`；
  - 每次批推理后读取 `env.backends.onnx.webgpu.device` 确认 `actualDevice`，若在 `!isWasmAllowed()` 的宿主上回落到 WASM，立即释放运行时并回报 `"backend-mismatch"`。
- **按需心跳与强杀续跑**：
  - 仅在 `inline-worker`（`isEphemeralLocalAiHost()`）执行推理/自测/benchmark 期间打开 `"bsb-local-ai-keepalive"` 长连端口（每 10 s `ping`），退出即 `stop()`；Background 由 `LocalAiKeepaliveTracker`（`track()` / `attachPort()`）追踪活跃任务，连续 2 次空闲 ping 主动断开防泄漏。
  - `runChunkedDetectJob()` 按每批最多 16 窗（`computeWindowsPerBatch(500)`）推进并将部分 logits 存入 `chrome.storage.session`（`localAiJob:<cacheKey>`，TTL 10 分钟，`MAX_RESUME_ATTEMPTS = 3`）；请求前持久化 `inFlight: true`，若后台被浏览器硬杀导致 `catch` 未触发，下次恢复读到 `inFlight === true` 即计入 `attempts` 并标记 `resumed: true`。
  - Content 侧 `sendDetectMessage()` 结合 `keepalive.wasDisconnected()`、通道断连类 `lastError` 与空响应将真实后台回收映射为 `"host-evicted"`，进入 `"resuming"` 并在 1 s 后带 `isAutoResume: true` 续跑；`LocalAiDetectCoordinator` 对相同 `cacheKey` 且 `!ignoreCache` 的并发请求（含异步查缓存阶段）执行在途合流并按 run 隔离做多 tab 引用计数进度推送，`invalidate()` / `onCacheCleared()` 防止旧任务写回已失效或已清空的缓存，并与 `clearAllCacheBackground` 同步清理残留 job。

---

## 4. 模型获取、字幕抓取与 UI 隔离

- **模型下载与导入**：
  - HTTP 镜像支持 `auto`（HF-Mirror → Hugging Face 回退）、`hf-mirror`、`huggingface`、`custom`（开发期可指向 `http://127.0.0.1:xxxx`），并通过 `.bsb-model-meta.json` 追踪缓存权重版本、提示升级并支持覆盖重下。
  - Options 支持导入导出目录（`webkitdirectory`）或多选散文件，校验 `config.json`、`tokenizer.json`、`tokenizer_config.json`、`postprocess.json` 与 `onnx/model_*.onnx` + `.onnx_data` 配对，以 `new Response(file.stream(), ...)` 流式写入 `Cache Storage`（`transformers-cache`）。
- **字幕获取与跨源隔离**：
  - 主路径通过 `src/document/document.ts` + `subtitleCapture.ts` 在 `MAIN` world（`document_start`）被动拦截页面 `/x/player/wbi/v2` 响应，按 `${bvid}:${cid}` 缓存；漏截时通过 `localStorage.wbi_img_urls`（或 `/x/web-interface/nav`）执行 WBI 签名请求。
  - [subtitleFetcher.ts](../src/ai/subtitleFetcher.ts#L278-L335) 在 Firefox 优先使用 `content.fetch` 以遵循页面 CORS（绕过 expanded principal 拦截 `aisubtitle.hdslb.com`），通过 `Object.prototype.hasOwnProperty.call(globalThis, "content")` + `try/catch` 隔离跨源 `<iframe name="content">` 触发的同步 `SecurityError`，并在请求前验证字幕轨为 `https:` 协议。
- **跳过引擎与三端 UI**：
  - `SponsorSourceType.LocalAI = 4` 接入 `SkipRulesRuntime`；跳过与隐藏行为隔离本地统计/内存隐藏，不触发 `/api/viewedVideoSponsorTime`（`src/content/skipStats.ts`）与 `downvotedSegments`；默认配置见 [src/config.ts](../src/config.ts#L486-L494)。
  - 进度条渲染 `sbAiSegment` 样式，悬停提示携带 AI 置信度（[previewBar.ts](../src/js-components/previewBar.ts#L150-L156)）；跳过浮窗前缀显示 `[AI]`，隐藏投票并仅支持“忽略”（禁止转为待提交或提交至服务器，[SkipNoticeComponent.tsx](../src/components/SkipNoticeComponent.tsx)）。
  - Popup 卡片段落列表带 `.sbAiSegmentBadge`（`AI`）与置信度并隐藏投票图标（[PopupSegment.tsx](../src/popup/VideoInfo/PopupSegment.tsx#L130-L200)）；状态行采用左对齐 `.sbLocalAiStatusRow` 与不折行 `.sbLocalAiRedetectBtn`，展示实时推理窗进度、`resuming`、`actualDevice` 与 `unavailable`（[VideoInfo.tsx](../src/popup/VideoInfo/VideoInfo.tsx#L146-L242)、[public/popup.css](../public/popup.css#L319-L350)）。
  - Options 提供硬件能力状态条（`wasmAllowed=false` 显示 `localAi_badgeWasmDisabled`、置灰不可用后端选项并提示 `.local-ai-feedback.is-error` 横幅）、权重管理、一键自检（优先回显 `actualDevice`）、硬件组合跑分及策略配置（[LocalAiSettings.tsx](../src/options/localAi/LocalAiSettings.tsx)），三语 i18n（`en` / `zh_CN` / `zh_TW`）保持键位与占位符一致。

---

## 5. 测试与合规守卫覆盖

- **Jest 单元测试**：`localAiPostprocess`、`localAiModelStore`、`localAiCapability`、`localAiHost`、`localAiEngine`、`localAiDetectCoordinator`、`localAiKeepalive`、`localAiJob`、`localAiProtocol`、`localAiIntegration`、`checkBundleAndLoader`、`entryImports`，覆盖滑窗后处理、Cache 流式读写、能力/变体门控、Worker 生命周期、在途合流与保活追踪、分片与后台硬杀续跑、遥测/downvote/配置变更隔离、IPC 断连映射、跨源 `iframe[name="content"]` 隔离、loader 注入与多目标产物合规检查（共 103 套件 / 1004 用例）。
- **Playwright E2E & 构建检查**：`e2e/local-ai-host.spec.ts`（借由 `__BSB_LOCAL_AI_MOCK_HOST__` 验证宿主演进中被驱逐后的 `resuming` 与进度条 AI 片段渲染）、`e2e/popup.spec.ts`、`e2e/extension-options.spec.ts`（共 28 用例，含 Chromium MV3 `offscreen` 真实 `crossOriginIsolated` + 多线程 WASM 探针验证），配合 `npm run lint`、`npx tsc --noEmit --skipLibCheck` 与 `npm run check:bundle:all`（Chrome / Firefox / Safari 均 0 违规）。
