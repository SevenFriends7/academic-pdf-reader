# Bilingual Paper Reader (文献对照翻译阅读器)

专为学术论文研读设计的 **VS Code 双语阅读扩展**：**左侧原版 PDF、右侧对照翻译与图表视觉解读、公式矢量化/原图自适应展示、双向高光联动、划线便签批注、一键导出双语精读稿**。

[![VS Marketplace](https://vsmarketplacebadges.dev/version-short/paper-reader.academic-pdf-reader.svg)](https://marketplace.visualstudio.com/items?itemName=paper-reader.academic-pdf-reader)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/SevenFriends7/academic-pdf-reader/blob/main/LICENSE)

**VS Code 插件市场一键安装**：[Bilingual Paper Reader](https://marketplace.visualstudio.com/items?itemName=paper-reader.academic-pdf-reader)

---

<!-- 截图必须用绝对 HTTPS 地址：VS Code 扩展详情页的 sanitizer 不允许相对图片路径
     （allowRelativeMediaPaths=false，CSP 也只放行 https: / data:），
     图片即使放在扩展目录里也不会显示。 -->

## 🖼️ 界面预览

| 左右对照与高光联动 | 划线与便签批注 | AI 论文问答 |
| :---: | :---: | :---: |
| ![双栏阅读](https://fastly.jsdelivr.net/gh/SevenFriends7/academic-pdf-reader@main/media/screenshots/01-reading-highlights.jpg) | ![批注笔记](https://fastly.jsdelivr.net/gh/SevenFriends7/academic-pdf-reader@main/media/screenshots/02-annotations.jpg) | ![AI 问答](https://fastly.jsdelivr.net/gh/SevenFriends7/academic-pdf-reader@main/media/screenshots/03-ai-qa.jpg) |

---

## ✨ 核心功能

1. **📖 双栏阅读与 v2.0 2D 空间版面引擎**
   - **左栏原版渲染**：基于 PDF.js 完整渲染原版 PDF，保留矢量清晰度、原始排版与四套护眼纸张主题（白纸 / 羊皮 / 竹青 / 暗夜，自动联动 VS Code 主题）。
   - **智能分段与去噪**：自动识别单/双栏、修复跨栏/跨页续句与折行断词；首页作者/机构块自动归类为只读元信息，不误判为表格或正文；兼容编号式 `[12]` 与作者-年份式参考文献及长 URL 链接。
   - **公式碎片合并**：同一视觉行里的公式上下标与正文合并成一条段落，不再把一段解释拆成十几张顺序错乱的卡片。

2. **📊 图表与表格智能解读（视觉精准定位 + 极速流式讲解）**
   - **直接读懂图表，告别鸡肋 Excel 网格**：右侧不再把表格硬渲染成拥挤的 Excel 风格表格，也不做枯燥的图注逐字直译，而是自动将图/表、多子表与题注合为单张卡片，由视觉模型自然讲清核心结论、表头指标含义、符号缩写与读图要点。
   - **视觉模型精准找图 + PDF 几何对齐**：对含图页自动叠加 `0–1000` 外缘坐标标尺调用视觉模型框定整张图表（含代码对比图、无边框多子图与完整表尾行），并与 PDF 矢量底线、图框及双栏栏缝精准吸附对齐；按页持久化落盘缓存，二次翻页/重开秒出，纯文字页自动跳过。
   - **默认启用 DeepSeek V4.1 Flash 极速识图**：DeepSeek 端点自动解析至 `deepseek-flash`（关闭隐藏思考链，首字响应 1~2 秒），内置 `HTTP 503/429` 自动退避重试与文本模型平滑降级；原始图注、提取的 Markdown 数据与图内标签默认折叠收起备查。

3. **🧮 智能公式展示（矢量 KaTeX + 版面原图按需结合）**
   - **单行独立公式矢量化**：单行独立公式若能完整重建为规范 LaTeX 且通过 KaTeX 校验，直接以高清矢量 KaTeX 渲染（自动适配护眼/深色主题，支持复制 LaTeX 与「讲透这条公式」一键问 AI）。
   - **复杂多行结构版面裁图**：包含矩阵、多行优化方程、长求和积分等二维复杂结构的公式自动走版面原图裁切，保证排版 100% 不走样。
   - **行内公式与代码区分**：行内数学公式采用 KaTeX 排版，而程序代码标识符（如 `open_gripper()`、`best_grasp_cam`）保持清晰的行内代码样式，不被误渲染为数学下标。
   - **框选区域视觉识别**：工具栏内置「框选识别」，支持对 PDF 任意公式、图表或扫描区域拖框截图，一键转 LaTeX、视觉翻译或带图讲解。

4. **⚡ 鼠标划词双向高光联动**
   - **左选右亮 / 右点左闪**：在左侧 PDF 选中任意英文字句，右侧译文卡片立即高亮并自动滚动对齐；点击右侧卡片或句对，左侧 PDF 逐字符贴合高亮（图表卡片同步框选整块图表区域）。
   - **译文可调字号**：鼠标在右栏时 `Ctrl+滚轮`，或 `Ctrl+Alt+=` / `Ctrl+Alt+-` / `Ctrl+Alt+0`，或右栏标题栏的 `A−` / `A+`；只缩放正文，改完自动记住。

5. **✍️ 划线高亮、便签批注与 Zotero 联动**
   - **浮动工具条**：划选文字即弹出工具栏，提供 4 色荧光高亮（🟨核心要点 / 🟩实验数据 / 🟦方法公式 / 🟥疑难待查）、便签与即时翻译，永久保存在本机扩展存储目录。
   - **Zotero 只读联动**：打开论文时自动认领本机 Zotero 文献元数据、高亮批注与全文索引（只读不改库，可随时在设置中关闭）。

6. **📝 一键导出双语精读稿 & 论文级 AI 问答**
   - **Markdown / 高光批注 PDF**：按页生成「原文 → 双语对照 / 图表解读 → 我的批注 → AI 答疑」精读稿（带 YAML 头部，可直接导入 Obsidian / Notion），或导出带原文坐标高光与附录的批注 PDF。
   - **全局统一 AI 问答**：支持结合全文上下文、规范公式 LaTeX 或图表截图连续追问，支持简洁 / 标准 / 专家三种回答篇幅。

---

## 🆕 最近更新

- **2.1.0**：图表智能解读与视觉精准定位里程碑版本——
  - **视觉精准找图 + PDF 几何对齐**：含图页自动通过 `0–1000` 标尺截图调用 `deepseek-flash`（非思考极速模式）精准框定完整图表/表格（含代码对比图与表尾行），结合 PDF 矢量底线与双栏栏缝吸附对齐，按页持久化缓存；
  - **右侧全面升级为「图表/表格解读」卡片**：彻底移除鸡肋 Excel 网格样式与生硬图注直译，改用自然流畅的识图讲解，原始图注/Markdown 默认折叠备查；内置 `HTTP 503/429` 自动退避重试与平滑降级；
  - **版面与渲染精修**：首页多栏上标作者块不再被误判为「数据表格」；全面支持无编号作者-年份参考文献与长 URL 译文质量校验；修复 `snake_case` 代码标识符被误按 KaTeX 公式下标渲染的问题。
- **2.0.11**：全面增强版面、公式与表格识别稳定性——行内公式防正文泄漏、独立公式 LaTeX 清洗与 KaTeX 校验、无题注稀疏假表否决、首页作者/元信息自动只读归类。
- **2.0.9**：AI 问答全局统一会话优化与界面栏目精简（移除冗余「公式·符号」侧栏，聚焦对照阅读与问答）。
- **2.0.7**：推出 v2.0 2D 空间版面引擎（XY-Cut + 2D 数学 AST）、四大纸张主题高光联动、框选区域多模态视觉识别与 Zotero 只读联动。
- **1.8.8**：译文卡片字号可调（`Ctrl+滚轮` / `Ctrl+Alt+=` / `A−` `A+`），自动持久化记住偏好。
- 完整版本记录见 [CHANGELOG.md](https://github.com/SevenFriends7/academic-pdf-reader/blob/main/CHANGELOG.md)。

---

## 🔑 翻译与视觉引擎配置

插件支持两种模式，**选模型、填 Key 即可使用**：

### 1. DeepSeek / OpenAI 兼容大模型（推荐）
支持 DeepSeek（正文翻译 `deepseek-chat` + 识图定位与图表解读自动调用 **DeepSeek V4.1 Flash `deepseek-flash`**）、Kimi、通义千问（Qwen-VL）、智谱 GLM（GLM-4V）、OpenAI（GPT-4o）及任意 OpenAI 兼容端点。

1. 打开任意 PDF，点击右上角 **「设置」**；
2. 选择 **「配置模型 API (DeepSeek / Kimi / 通义 / OpenAI …)」**；
3. 从列表选择模型（会自动带出 API 端点 URL）；
4. 粘贴 API Key 保存。

> 💡 使用 DeepSeek 时只需填好主 API Key，图表识图与视觉找图会自动调用 `deepseek-flash`，无需额外配置；若想单独指定其他视觉模型，可在命令面板运行 **「配置视觉识别引擎」** 或设置 `academicReader.visionModel`。DeepSeek Key 可在 [platform.deepseek.com](https://platform.deepseek.com/) 创建。

### 2. 内置免费翻译（免 Key 开箱即用）
无需 API Key。打开 PDF 后点击右上角 **「设置」→「切换为内置免费翻译引擎」**（图表自动解读与 AI 问答仍需配置大模型 Key）。

> 💡 也可通过 `Ctrl+Shift+P` → `配置学术翻译引擎`，或在 VS Code 设置中搜索 `academicReader` 调整并发、目标语言、问答风格等。

---

## 🧠 本地公式识别（可选）

默认关闭，不影响正常阅读。开启后，插件会把**已经裁好的公式图**交给本机 PP-FormulaNet 识别成 LaTeX：

- 需要本机安装 Python + `paddleocr`（CPU 即可）；
- 命令面板搜索 **「启用本地公式识别」** 可自动探测并写入 `formulaModel.pythonPath`；
- 识别结果要过字符守恒校验（覆盖率、多余字符、结构合法性），不通过就保留原图；
- **不参与找框**：框仍由 PDF 文本层决定，模型只负责"框里是什么"。

安装与排错见 [py/README.md](https://github.com/SevenFriends7/academic-pdf-reader/blob/main/py/README.md) 与 [docs/formula-local-model.md](https://github.com/SevenFriends7/academic-pdf-reader/blob/main/docs/formula-local-model.md)。

---

## ⚙️ 常用设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `academicReader.autoExplainCharts` | `true` | 翻页时自动为图表/表格卡片生成易懂解读（自动调用 DeepSeek V4.1 Flash 等视觉模型识图） |
| `academicReader.visionChartLocate` | `true` | 对含图页启用视觉模型 + `0–1000` 标尺精准定位图表边框并按页落盘缓存；关闭则仅用本地启发式找图 |
| `academicReader.visionModel` | 空 | 视觉识图模型名（留空时 DeepSeek 端点自动使用 `deepseek-flash`；也可填 `qwen-vl-max`、`gpt-4o` 等） |
| `academicReader.formulaAsImage` | `true` | 复杂独立公式按版面原图裁切；关闭则全部用 KaTeX 重建 |
| `academicReader.translationFontSize` | `13.5` | 右侧译文卡片正文字号（px，11~24）。右栏 `Ctrl+滚轮` / `Ctrl+Alt+=` / 标题栏 `A−A+` 调整，自动写回 |
| `academicReader.followPaperTheme` | `true` | 选「暗夜」纸张时把 VS Code 切到深色主题；切回浅色纸张/关闭阅读器时恢复原主题 |
| `academicReader.retainPdfContext` | `true` | 切到其他文件再回来不重新加载 PDF（保留页码/滚动/译文）；关闭可省内存，需 Reload Window |
| `academicReader.zoteroIntegration` | `true` | 自动只读认领本机 Zotero 文献元数据、高亮批注与全文索引 |
| `academicReader.segmentationEngine` | `local` | 版面分段引擎：`local` 纯本地（推荐）；`auto` 可疑页请视觉模型；`vision` 每页请视觉模型 |
| `academicReader.formulaModel.enabled` | `false` | 启用本机 PP-FormulaNet 本地公式识别 |
| `academicReader.translateConcurrency` | `3` | 同时翻译请求数（1~8），遇到限流可调低 |
| `academicReader.targetLanguage` | `zh-CN` | 目标语言 |
| `academicReader.autoTranslate` | `true` | 翻页时自动翻译当前页 |

---

## 📦 安装方式

### 方式 1：VS Code 插件市场（推荐）
在扩展面板（`Ctrl+Shift+X`）搜索 **`Bilingual Paper Reader`**，点击安装。

### 方式 2：VSIX 离线安装
下载 `academic-pdf-reader-<version>.vsix`：
1. 打开 VS Code，按 `Ctrl+Shift+X`；
2. 点击右上角 **`...` → “从 VSIX 安装...”**；
3. 选择 `.vsix` 文件。

命令行安装：

```bash
code --install-extension academic-pdf-reader-<version>.vsix --force
```

---

## 🔒 数据与隐私

- 译文、批注、图表定位/解读缓存与精读稿归档全部保存在本机扩展私有存储目录，不上传第三方服务器。
- API Key 仅保存在本机 VS Code 设置中；只有翻译、AI 问答与图表解读/定位请求会发送到你配置的模型端点。
- 开启 `academicReader.visionChartLocate` 或 `academicReader.autoExplainCharts` 时，会将含图页的标尺缩略图或图表裁图发送到你配置的视觉模型（按页缓存，纯文字页不发送）；不需要时可在设置中随时关闭。

---

## 📄 许可证与开源声明

- 遵循 [MIT License](https://github.com/SevenFriends7/academic-pdf-reader/blob/main/LICENSE)。
- 内嵌 [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0) 与 [KaTeX](https://github.com/KaTeX/KaTeX) (MIT)，第三方声明详见 [THIRD-PARTY-NOTICES.md](https://github.com/SevenFriends7/academic-pdf-reader/blob/main/THIRD-PARTY-NOTICES.md)。
- 欢迎提交 [Issues](https://github.com/SevenFriends7/academic-pdf-reader/issues) 或 Pull Request。
