<div align="center">
  <a href="https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition">
    <img src="public/icons/LogoSponsorBlocker.svg" width="180" height="180" alt="BiliFlashDropEnhancedEdition Logo" />
  </a>

  <h1>BiliFlashDropEnhancedEdition</h1>
  <p><strong>我将如闪电般空降 · 端侧 AI 增强版</strong></p>

  <p>
    <strong>恰饭？桌子都给你掀了 (/= _ =)/~┴┴</strong><br />
    在 BiliFlashDrop 社区众包精准空降的基础上，内置纯本地浏览器端侧 AI 字幕恰饭检测、无字幕 Whisper 语音转写兜底与可选的抖音网页版支持——即使新视频、冷门视频或无字幕视频尚无社区标注，也能离线识别并自动跳过推广片段。
  </p>

  <p>
    <a href="https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/wrinkle1146/BiliFlashDropEnhancedEdition/ci.yml?style=flat-square&label=CI" alt="CI Status" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/github/license/wrinkle1146/BiliFlashDropEnhancedEdition?style=flat-square&label=LICENSE" alt="LICENSE" />
    </a>
    <a href="https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases">
      <img src="https://img.shields.io/github/v/release/wrinkle1146/BiliFlashDropEnhancedEdition?include_prereleases&style=flat-square&label=Release" alt="Release" />
    </a>
  </p>

  <p>
    <a href="#核心能力">核心能力</a> ·
    <a href="#端侧-ai-恰饭检测增强版特性">端侧 AI 特性</a> ·
    <a href="#安装与浏览器兼容性">安装与兼容性</a> ·
    <a href="#从源码构建与测试">源码构建</a> ·
    <a href="#api-与隐私说明">节点与隐私</a> ·
    <a href="#致谢与声明">致谢与声明</a>
  </p>

  <sub>Logo based on <a href="https://github.com/munadikieh">@munadikieh</a></sub>
</div>

## 简介

**BiliFlashDropEnhancedEdition** 是基于开源社区项目 [BiliFlashDrop（BilibiliSponsorBlock/plugin）](https://github.com/BilibiliSponsorBlock/plugin) 独立维护的增强分支（追溯上游 [SponsorBlock](https://github.com/ajayyy/SponsorBlock)）。

在完整保留上游众包空降、规则引擎、搬运视频联动与 WebDAV 云备份等特性的同时，本分支新增了**纯端侧、离线可用的恰饭片段检测**功能（基于自微调 [`mmBERT-small`](https://huggingface.co/wrinkle1146/BSB-Subtitle-Sponsor-Detector) ONNX 模型），并支持在 B 站无字幕时通过本地 **Whisper 语音转写**兜底，以及可选启用**抖音网页版**端侧恰饭跳过：字幕解析、音频解码与神经网络推理**全部在你的本地浏览器完成**，不依赖云端推理接口。

> [!TIP]
> **立即体验**：
> - 众包空降：安装后前往[示例视频（BV1bY4y1v7Mb）](https://www.bilibili.com/video/BV1bY4y1v7Mb/)即可测试精准空降效果。
> - 端侧 AI：默认关闭；可在 **扩展设置 → 实验性功能 / 端侧 AI** 中下载或导入本地模型权重并启用。

## 核心能力

### 端侧 AI 恰饭检测（增强版特性）

- **100% 本地推理，零字幕上传**：使用本地微调的 `mmBERT-small`（0.14B）Token Classification 模型在浏览器 Dedicated Worker 内推理 B 站 CC / AI 字幕，支持完全离线检测。
- **多量化权重 & 硬件自适应**：
  - 支持 `q4f16`（~103 MB，独显 WebGPU 首选）、`fp16`（~282 MB，Apple Silicon Metal WebGPU 首选且兼顾 WASM）、`int8`（~171 MB，多线程 WASM SIMD 首选）与 `fp32`（~563 MB）。
  - **Chrome / Chromium / Edge（113+）**：通过 MV3 `offscreen` 配合 `COOP same-origin` + `COEP credentialless`，同时支持 **WebGPU** 与 **多线程 WASM SIMD（`SharedArrayBuffer`）** 推理回退。
  - **Firefox（桌面端 WebGPU）与 macOS Safari（实验性 WebGPU）**：基于 MV2 `inline-worker` 直驱 WebGPU，内置非持久后台长连保活（Keepalive）与分片断点续跑，遇到后台回收可自动恢复。
- **灵活策略与精细控制**：
  - 三种触发时机：**线上无赞助片段时兜底（`fallback`）**、**总是补充检测（`always`）**、**仅本地离线检测（`offlineOnly`）**；刷新优先尊重社区线上片段。
  - 可调灵敏度（保守 / 均衡 / 激进）、切窗重叠长度（`128 / 256 / 384 / 512`）、动态尾窗优化，以及独立于社区片段的跳过策略。
- **模型仓库与离线分发友好**：支持 `HF-Mirror`、`Hugging Face` 与自定义 HTTP 镜像流式下载到 Cache Storage，也支持本地目录 / 散文件离线导入导出、一键自检与多权重 × 多后端硬件跑分。
- **与社区数据严格隔离**：AI 生成的片段标记为 `SponsorSourceType.LocalAI`，带有专属进度条样式、置信度悬停提示与 `[AI]` 浮窗（支持一键忽略，禁止转为待提交或提交至服务器），**绝不触发社区投票、遥测上报或污染本地 downvote 记录**。

> 详细架构与实测数据请参阅 [docs/local-ai-sponsor-detection.md](docs/local-ai-sponsor-detection.md)。

### Whisper 端侧语音转写与抖音支持（增强版特性）

- **字幕优先，Whisper 兜底**：B 站按「人工 CC → AI 字幕 → Whisper」顺序获取文本；抖音网页版无字幕 API，直接走本地 Whisper → mmBERT 检测，且**不查询 SponsorBlock 服务端**。
- **4 档 Whisper ONNX 模型自选**（剔除较慢且 WASM 易 OOM 的 `medium`）：
  - `tiny`（WASM ~41 MB / WebGPU ~103 MB）：极速保底，中文易出现重复识别。
  - `base`（默认，WASM ~77 MB / WebGPU ~165 MB）：体积与速度均衡。
  - `small`（WASM ~249 MB / WebGPU ~410 MB）：中文识别质量与速度的推荐甜点。
  - `large-v3-turbo`（仅 WebGPU ~1.6 GB）：质量最高；无 WebGPU 时自动降级到 `small`。
  - 支持 `HF-Mirror` / `Hugging Face` 自动回退、`ModelScope`（需手动填写映射仓库）与自定义镜像下载，也支持本地目录 / 散文件离线导入。
- **纯音频流本地解码**：直接抓取纯音频流 URL（B 站 `playinfo`/`playurl`，抖音 `aweme/detail` `fallback_url`），在浏览器内解码并重采样至 16 kHz 单声道后分块转写；支持宿主拉流受阻时的页面侧回退（带 30s 超时与 32 MiB 体积保护）。
- **克制的触发与缓存优先策略**（均默认关闭，按需开启）：
  - **B 站长视频确认**：无字幕视频默认阈值 **10 分钟**（可配置：`0` 始终自动，`-1` 始终确认），超时长先弹确认条提示预计耗时。
  - **抖音播放停留触发**：仅在累计实际播放满足条件（默认播放 ≥ 8s、视频 ≥ 20s、已播 ≥ 10%）后才触发转写，避免快划浪费算力。
  - **动态权限注入**：启用抖音支持时才通过运行时 API 动态申请 `douyin.com` 权限并注册脚本与样式，不侵入扩展默认权限清单。
  - **缓存命中免静默**：Whisper 转写结果（默认 TTL 7 天，可配置或手动清除）与 mmBERT 检测结果分别缓存；命中有效 Whisper 缓存（及对应的精确 mmBERT 检测缓存）时直接跳过停留等待或确认条并立即显示。
- **统一跳过体验**：抖音网页版进度条注入与跳过提示完全复用 B 站同款 `[AI]` 跳过卡片（`StackNoticeComponent` + `SkipNoticeStack` + `content.css`），支持 `Shift+Click` 快跳、取消跳过、忽略片段及快捷键提示。

> 选型原因与落地细节请参阅 [docs/whisper-douyin-design.md](docs/whisper-douyin-design.md)。

### 继承自上游 BiliFlashDrop 的基础能力

- **多类型片段自动处理**：支持跳过赞助广告（恰饭）、开场/结尾动画、一键三连提醒等片段，或直接空降到高能时刻。
- **规则引擎驱动跳过**：内置规则引擎与可视化规则设置，精细控制不同类别片段的自动跳过、倍速快进、手动提示、静音或仅高亮行为。
- **搬运视频联动 SponsorBlock**：支持绑定原视频信息，自动从原版 SponsorBlock 数据库拉取对应片段。
- **快捷键与贡献统计**：支持自定义操作快捷键，并提供个人贡献统计面板，记录你为空降指挥部节省的时间。
- **WebDAV 云端备份**：支持将同步设置、本地 UP 主片头规则与自定义提示音备份至坚果云、Nextcloud、Alist、NAS 等 WebDAV 服务并预览恢复。
- **中文体验深度优化**：针对简体中文、繁体中文界面、弹幕空降及 B 站播放器交互深度适配。

## 安装与浏览器兼容性

> [!NOTE]
> 本分支由个人独立维护，原版上游扩展商店（Chrome Web Store / Edge Add-ons / AMO）不包含端侧 AI 增强能力；请通过本仓库 [GitHub Releases](https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases)（若有发布资产）或下方[源码构建](#从源码构建与测试)加载安装。

| 浏览器 | 基础空降支持 | 端侧 AI / Whisper 状态 | 安装与加载方式 |
| --- | --- | --- | --- |
| **Chrome / Chromium 系** | 113+ | **WebGPU + 多线程 WASM SIMD**（`offscreen` + COOP/COEP，支持端口保活） | 从 Release 或源码构建解压加载（`dist/`） |
| **Microsoft Edge** | 113+ | **WebGPU + 多线程 WASM SIMD**（`offscreen` + COOP/COEP，支持端口保活） | 从 Release 或源码构建解压加载（`dist/`） |
| **Firefox（桌面端）** | 140+ | **仅 WebGPU**（需 162+，禁用慢速单线程 WASM；无 WebGPU 时 Whisper 与抖音不可用） | 从源码构建加载临时/自签扩展包 |
| **Firefox Android** | 142+ | 不支持（自动禁用 WASM 门控，不阻塞基础功能） | 使用 `npm run build:firefox` 构建通过 `web-ext` 调试加载 |
| **Safari（macOS，实验性）** | macOS | **仅 WebGPU**（Safari 27.2+，禁用 WASM；抖音动态 `MAIN` 注册依赖浏览器支持） | 从 Release 下载 `Safari-macOS-universal.dmg` 或 `npm run build:safari:app` 构建 |

<details>
<summary><strong>Chrome / Edge 手动加载扩展步骤</strong></summary>

1. 获取扩展包：从 [GitHub Releases](https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/releases) 下载 `ChromeExtension.zip` 并解压，或在本地执行 `npm run build:chrome` 生成 `dist/` 目录（使用期间请勿删除该目录）。
2. 打开浏览器扩展管理页面（`chrome://extensions/` 或 `edge://extensions/`）。
3. 开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**（Edge 为 **加载解压缩的扩展**），选择解压目录或 `dist/`（包含 `manifest.json` 的文件夹）即可。

</details>

<details>
<summary><strong>Safari（macOS）手动启用步骤</strong></summary>

1. 打开 `Safari-macOS-universal.dmg`（或本地构建产物），将应用拖入 **Applications（应用程序）** 文件夹。
2. 打开 Safari，依次进入 **设置 → 高级**，勾选 **显示网页开发者功能**。
3. 进入 **开发者** 标签页，勾选 **允许未签名的扩展**。
4. 运行一次扩展容器 App，随后在 Safari 扩展设置中勾选启用。

</details>

## 从源码构建与测试

环境要求：Node.js `>= 20`。

```bash
# 1. 安装依赖并初始化本地配置文件
npm install
cp config.json.example config.json

# 2. 按目标浏览器构建生产产物（输出至 dist/）
npm run build:chrome   # 或 build:edge / build:firefox / build:safari

# 3. 校验多浏览器产物合规性（隔离红线、CSP、包体与 COOP/COEP）
npm run check:bundle:all

# 4. 代码检查与测试
npx tsc --noEmit --skipLibCheck
npm run lint
npx jest
```

常用开发调试脚本：

- `npm run dev` / `npm run dev:firefox` / `npm run dev:firefox-android`：开发构建并热加载运行。
- `npm run test:e2e`：运行 Playwright 端到端测试（首次需执行 `npx playwright install chromium`）。

## API 与隐私说明

- **社区服务端与隐私**：众包片段查询/提交、节点配置（`servers.v4.json`）及隐私政策沿用上游 [BilibiliSponsorBlock/server](https://github.com/BilibiliSponsorBlock/server/tree/master/doc) 规范。
- **端侧 AI 数据流**：模型权重仅在用户主动点击下载时从你选择的镜像站（`hf-mirror.com` / `huggingface.co` / `modelscope.cn` / 自定义镜像）拉取至本地 Cache Storage；音频流解码、Whisper 转写与 mmBERT 推理全部在本地浏览器完成，**不会上传视频音频、字幕、观看历史或 AI 检测结果到任何服务端**。抖音网页版不会向 SponsorBlock 服务器发起任何查询请求。

## 问题反馈

遇到问题或有功能建议，欢迎前往本仓库 [GitHub Issues](https://github.com/wrinkle1146/BiliFlashDropEnhancedEdition/issues) 提交，并在描述中附带：

- 浏览器名称与版本（含操作系统）
- 构建版本或 Git Commit / Release 版本
- 若涉及端侧 AI：所用量化变体（`q4f16` / `fp16` / `int8` / `fp32`）、运行后端（WebGPU / WASM）及控制台日志

## 致谢与声明

- 感谢 [BilibiliSponsorBlock/plugin（BiliFlashDrop）](https://github.com/BilibiliSponsorBlock/plugin) 及社区维护者提供上游扩展架构与众包生态。
- 感谢 [ajayyy](https://github.com/ajayyy) 创造并开源了 [SponsorBlock](https://github.com/ajayyy/SponsorBlock)。
- 感谢 [ONNX Runtime Web](https://onnxruntime.ai/)、[@huggingface/transformers](https://huggingface.co/docs/transformers.js)、[`jhu-clsp/mmBERT-small`](https://huggingface.co/jhu-clsp/mmBERT-small) 与 [Whisper（`onnx-community`）](https://huggingface.co/onnx-community/whisper-base) 开源生态支持端侧推理与语音转写。

> [!NOTE]
> 本仓库为独立维护的增强分支（**BiliFlashDropEnhancedEdition**）；与上游停更项目、各商业域名或捐赠渠道均无关联。

## 开源协议

本项目遵循 [GNU GPL v3](LICENSE) 开源协议。
