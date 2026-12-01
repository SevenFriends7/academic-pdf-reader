/* global stubs:readonly */
// ↑ `stubs` 不是浏览器全局，也不是本文件的变量：`scratch/probe_para.js`、`scratch/layout_bench.js`
// 会把 `buildAcademicLayout` 切出来用 `new Function('stubs', …)` 跑，用它注入依赖
// （graphics 图元、上一页段落归档…）。浏览器里它永远是 undefined，所以调用处一律
// `typeof stubs !== 'undefined'` 守卫。这一行只是告诉 ESLint 这个探针契约，别报 no-undef
// （1.8.3 引入该钩子后 CI 的静态检查就一直红在 `stubs is not defined` 上）。
// 学术文献双栏阅读器客户端主交互逻辑 (高精度数学矢量高光 + 纸质级荧光笔质感 + 句子级双向对齐)
(function () {
  const vscode = acquireVsCodeApi();

  // ====================== 最外层错误可视化（必须放在最前面） ======================
  // 初始化一旦抛异常，用户看到的只是"PDF 空白"，而开发者拿不到任何信息——
  // 我们为此反复猜了好几轮。这里在任何业务代码之前注册兜底：
  // 把错误直接画在界面上，同时回报给扩展侧写进日志。
  function reportFatalError(kind, err) {
    try {
      const msg = (err && (err.message || (err.reason && err.reason.message))) || String(err);
      const stack = (err && err.stack) || '';
      let box = document.getElementById('fatalErrorBox');
      if (!box) {
        box = document.createElement('div');
        box.id = 'fatalErrorBox';
        box.style.cssText =
          'position:fixed;left:16px;right:16px;bottom:16px;z-index:2147483647;' +
          'background:#5a1d1d;color:#fff;border:1px solid #ff6b6b;border-radius:8px;padding:12px 14px;' +
          'font:12px/1.6 Consolas,Menlo,monospace;white-space:pre-wrap;max-height:40vh;overflow:auto;' +
          'box-shadow:0 8px 30px rgba(0,0,0,.45)';
        (document.body || document.documentElement).appendChild(box);
      }
      box.textContent =
        `[${kind}] ${msg}\n\n${stack}\n\n` +
        '请把上面这段内容发给开发者。\n' +
        '也可以在命令面板运行「Developer: Open Webview Developer Tools」查看 Console。';
      try {
        vscode.postMessage({ type: 'webviewFatal', message: `${kind}: ${msg}\n${stack}` });
      } catch {
        /* 极端情况下 vscode 可能还没准备好，忽略即可 */
      }
    } catch {
      /* 兜底里再出错就放弃，绝不因此再抛一次 */
    }
  }
  window.addEventListener('error', e => reportFatalError('error', e.error || e.message));
  window.addEventListener('unhandledrejection', e => reportFatalError('promise', e.reason));

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = window.PDF_WORKER_URL || './pdfjs/pdf.worker.min.js';
  }

  // 状态变量
  let pdfDoc = null;
  let currentPage = 1;
  let totalPages = 0;
  let currentScale = 1.25;
  let renderedScale = 1.25;
  let currentViewport = null;
  /**
   * 自动适应窗口宽度。
   * true  = 每次渲染都按左栏当前宽度贴合（默认）
   * false = 用户手动缩放过了，保持用户的比例，直到点「适合宽度」
   * 手动优先是关键：否则用户刚放大，窗口一变化就被自动比例冲掉。
   */
  let autoFitEnabled = true;
  /** 最近渲染的那一页在 scale=1 时的宽度，用于同步推算适应比例（避免每次 await getPage） */
  let renderedUnscaledWidth = 0;
  let autoFitResizeTimer = null;
  let currentTextContent = null;
  /**
   * 每页的数学 run（buildPageMathModel 的产物）。
   *
   * 【为什么留这一份】公式卡片不能再拿"段落 span 的并集"当裁图框：
   * PDF 文本层的内容顺序会把一条式子拆到好几个段落里（实测 Xu 2020 p4 式(5)
   * 被拆成 6 段），段落框只能裁到半条式子。数学 run 是**按字形几何**分组的，
   * 它的 box 才是"这条式子到底占哪一块"的可靠来源。
   */
  const pageMathRuns = new Map();
  /** 每页过滤后的文本 span（判断"这一行是不是夹着正文"用，见 formulaCropRectFromMathRuns） */
  const pageAllSpans = new Map();
  let paperData = { annotations: [], translations: {}, sentenceTranslations: {} };
  let currentParagraphs = [];
  /**
   * 当前论文在 Zotero 里的身份（宿主认领成功后才会有值）。
   * 声明必须放在这里（文件顶部）：`zoteroData` 消息可能在 initPdfData 之前到达，
   * 而 `let` 在声明前被访问会抛 ReferenceError —— 正是本仓库踩过的暂时性死区坑。
   */
  let zoteroInfo = null;

  /**
   * 每页段落快照 —— 「导出全文双语精读稿」的数据源。
   *
   * 为什么必须单独留一份：`currentParagraphs` 只保存**当前页**，一翻页就被整段替换。
   * 而导出要按页把「原文段 → 译文 → 我的批注 → AI 答疑」交织成一篇可读文稿，
   * 所以翻过的每一页都得留住。
   *
   * 只取轻量字段：**绝不保存 rawSpans / charMap**——那里是 DOM 元素，
   * 留着会把已经销毁页面的节点全部钉在内存里（读几十页就是明显的内存泄漏）。
   * 译文在快照时可能还没到，收到后由 updateArchivedParagraph() 回填。
   */
  const pageParaArchive = new Map();
  /** 正在等视觉结果的页（避免同一页重复发请求） */
  const visionPending = new Set();
  /**
   * 版面分割引擎：vision（每页问视觉）/ auto（只在本地可疑时问）/ local（从不问）。
   * 由宿主通过 initPdfData 与 modelInfo 下发。
   *
   * 【初值必须是 local】配置到达之前不许花钱：初值给 vision 的话，
   * 把引擎设成 local 的用户也会在首屏被发一次视觉请求（真实会踩到）。
   */
  let visionEngine = 'local';
  /**
   * 宿主当前配置的**视觉模型名**（academicReader.visionModel，可能为空 = 沿用问答模型）。
   *
   * 它的作用是给"想重判某一页"留一条干净的路：把名字记进每页的视觉缓存，
   * **换模型后该页缓存自动判废、下次渲染重新问一次**。
   * 之所以要这条，是因为移除了「视觉重排」按钮——否则遇到判歪的一页就再无手段重判。
   */
  let configuredVisionModel = '';
  /**
   * 是否允许视觉结果**真的改写分段**（合并/拆分），由宿主下发 academicReader.visionSurgery。
   * 关掉就退化成 1.2.0 的行为：只改类型/顺序/丢弃。
   */
  let visionSurgeryAllowed = true;
  /**
   * 公式卡片是否**直接显示页面裁图**（宿主下发 academicReader.formulaAsImage，默认开）。
   *
   * 【为什么要有这条路】`√` 的被开方数在哪结束、`tr` 是不是上标，这类**结构信息**
   * 逐字符查表永远拿不到（design-notes 根因四：`Q_{\sqrt{\,}}\cdot K^{⊤}` 就是这么来的）。
   * 页面上本来就印着答案——把那一块按 PDF 版式裁下来当图片显示，是"取样"而不是"重建"，
   * 错误率结构性为 0。KaTeX 那条路保留成**兜底**：裁图失败/关闭开关时照旧。
   */
  let formulaAsImageAllowed = true;
  /**
   * 是否启用**本地公式识别器**（宿主下发 academicReader.formulaModel.enabled，默认关）。
   *
   * 与 formulaAsImage 的关系是互补而不是替代：
   *   · 裁图解决"界面上显示得对不对"（取样，错误率 0）；
   *   · 本地模型解决"LaTeX 对不对"——精读稿导出、问 AI、公式索引要的是**文本**，
   *     而裁图给不了文本。以前这半边靠云端视觉模型，现在可以走本机。
   * 默认关是因为它要额外的 Python 环境（paddle + PP-FormulaNet），不是所有人都装了。
   */
  let formulaModelEnabled = false;
  /** 本地模型名（只用于标注与状态显示，识别本身在 sidecar 里） */
  let formulaModelName = 'PP-FormulaNet_plus-S';
  /** v2.0 独立多模态视觉接口是否已就绪（供框选识别、公式精校与视觉图表解读使用） */
  let visionConfigured = false;
  /** 是否已配置任意大模型 API Key（文本模型或视觉模型），用于判断是否可自动发起图表解读 */
  let llmConfigured = true;
  /** 翻页时是否自动为图/表卡片生成易懂解读（academicReader.autoExplainCharts，默认 true） */
  let autoExplainCharts = true;
  /** 是否对含图页启用视觉模型精准图表定位（academicReader.visionChartLocate，默认 true） */
  let visionChartLocateEnabled = true;
  /** 当前正在等待视觉图表定位返回的页码集合 */
  const visionChartLocatePending = new Set();
  /** 页码 → { requestId, timer, forceExplain } 用于超时兜底与强刷联动 */
  const visionChartLocateReqMap = new Map();
  /** v2.0 PDF 框选截图识别控制器实例 */
  let snipToolCtrl = null;
  /** v2.0 每页 2D 空间版面与数学 AST 解析缓存 */
  const pageV2SolvedCache = new Map();
  /** v2.0 公式卡片「视觉精校 LaTeX」在途请求表 */
  const cardFormulaOcrPending = new Map();
  /** v2.1 图表卡片「AI 流式解读」在途请求表与防重集合 */
  const chartExplainPending = new Map();
  const chartExplainInFlightKeys = new Set();
  /** 安全获取 window.AcademicV2（兼容 JSDOM 离线单测环境） */
  function getV2() {
    return typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null;
  }
  /**
   * 当前页**本地代码切出来的原件**（还没做过视觉手术的那一份）。
   *
   * 为什么必须留着它：视觉结果永远在它之上重放，所以翻页回来、缩放重渲染、
   * 手动点「视觉重排」都是幂等的 —— 否则第二次会把同一处合并/拆分再叠加一遍。
   */
  let localParagraphsSnapshot = null;
  let localParagraphsPage = 0;
  /** 待同步给宿主的段落快照（按页合并 + 节流，见 syncPageArchive） */
  const pendingArchiveSync = new Map();
  let archiveSyncTimer = null;
  let activeHighlightCard = null;
  let activeSentenceRow = null;
  let selectedHighlightColor = 'yellow';
  let currentSelectionInfo = null;
  let isRendering = false;
  let pendingRenderPage = null;
  let activeFocusPara = null;
  let activeFocusSentIdx = undefined;
  // 段落聚焦条的锚点上下文：记住"它跟着哪句话/哪一段"，滚动时重新定位
  let activeFocusAnchor = null;
  let focusBarRaf = 0;
  let focusFollowBound = false;
  // 右下角提示条：自动消失，鼠标悬停暂停计时
  let readerToastTimer = null;

  /**
   * 笔记卡片悬停提示的延时器。
   *
   * 【曾经是一个隐藏很久的 bug】这里一直**没有声明**：在非严格模式下
   * `hoverTooltipTimer = setTimeout(...)` 会隐式创建全局变量，于是"看起来能用"；
   * 一旦代码在严格模式下执行（ES module 或 'use strict'），
   * 赋值与读取都会抛 `ReferenceError: hoverTooltipTimer is not defined`。
   * 现在显式声明，并加入 eslint no-undef 静态检查防止同类问题再现。
   */
  let hoverTooltipTimer = null;

  /**
   * 回答风格三档的定义。
   *
   * 【必须放在最前面】这里是 const（存在暂时性死区），而创建批注卡片时会调用
   * createAiStyleSwitch() 读它——若把定义写在文件后部，初始化阶段就会抛
   * "Cannot access 'AI_STYLES' before initialization"，导致后续的 PDF 加载、
   * 翻译、主题应用全部中断（用户看到的现象：PDF 空白 + 无译文 + 主题错乱）。
   */
  const AI_STYLES = [
    { key: 'concise', label: '简短', tip: '简明扼要，直接回答核心要点' },
    { key: 'standard', label: '适中', tip: '篇幅适中，论述清晰，详略得当（默认）' },
    { key: 'expert', label: '详尽', tip: '充分展开，深入详细解析，不限篇幅' }
  ];

  /**
   * 当前回答风格（由设置同步进来）。
   *
   * 【同样必须放在最前面】初始化阶段创建批注卡片时会调用 createAiStyleSwitch()，
   * 其中的 syncAiStyleButtons() 会读这个变量；若声明晚于调用点就会抛
   * "Cannot access 'aiStyle' before initialization"，
   * 与 AI_STYLES 那次一样会让整个初始化中断（PDF 空白 / 无译文 / 主题错乱）。
   *
   * 取空串表示"由扩展侧读取 academicReader.aiAnswerStyle 设置"（用户设置优先）。
   */
  let aiStyle = '';
  let activeContextAnnot = null;
  let currentEditingAnnot = null;
  let currentNotesSearchQuery = '';
  let currentNotesColorFilter = 'all';
  // ====================== 自愈与强制补全工具栏 DOM 机制 (防止 Webview 历史缓存导致丢失工具栏) ======================
  /**
   * 补齐 AI 问答弹窗里"后来才加上的控制件"。
   *
   * 【真机的坑，四次修复都栽在这里】
   * `#aiAssistantModal` 本来就写在**宿主 HTML**（src/pdfEditorProvider.ts 的 getHtmlForWebview）里，
   * 于是 ensureAllToolbarsExist() 里 `if (!document.getElementById('aiAssistantModal'))`
   * 这个创建分支在真机上**从来不执行**：0.5.6 / 0.5.7 / 0.5.8 / 0.5.10 为
   * "回答风格切换 / 版本号 / 开始分析" 做的所有改动，全都落在死分支里，
   * 用户在界面上一个都看不到 —— 这正是"改了四次都没添加成功"的真正原因。
   * （本地冒烟测试当时故意让弹窗缺失，测的恰好是那条死分支，所以一路绿灯。）
   *
   * 现在无论弹窗由谁创建，缺什么补什么：
   *   · 标题旁的扩展版本号 #aiModalVersion（截图即可确认跑的是哪一版）
   *   · **固定头部**里的回答风格控件槽 #aiModalStyleSlot（头部不滚动，永远看得见）
   * 回归护栏：scratch/host_html_smoke.js 直接用宿主 HTML 跑真实路径。
   */
  function ensureAiModalControls(modal) {
    if (!modal) return;

    // 1) 标题旁的版本号（不等任何消息，打开即显示；取不到显示 v?）
    let verEl = modal.querySelector('#aiModalVersion');
    if (!verEl) {
      const titleEl = modal.querySelector('.ai-modal-title');
      if (titleEl) {
        verEl = document.createElement('span');
        verEl.className = 'ai-modal-version';
        verEl.id = 'aiModalVersion';
        titleEl.appendChild(verEl);
      }
    }
    if (verEl) {
      verEl.textContent =
        typeof window.__EXT_VERSION__ === 'string' && window.__EXT_VERSION__
          ? `v${window.__EXT_VERSION__}`
          : 'v?';
    }

    // 2) 回答风格切换：必须落在**固定头部**里（放主体里会被长对话滚出视野）
    let slot = modal.querySelector('#aiModalStyleSlot');
    if (!slot) {
      const headerActions = modal.querySelector('.ai-modal-header-actions');
      if (headerActions) {
        slot = document.createElement('div');
        slot.id = 'aiModalStyleSlot';
        headerActions.insertBefore(slot, headerActions.firstChild);
      }
    }
    if (slot && !slot.querySelector('.ai-style-switch')) {
      slot.appendChild(createAiStyleSwitch());
    }

    // 3) 老版本（≤0.5.17）的「开始分析」按钮及预置提示词芯片：直接删掉。
    const legacyAnalyzeBtn = modal.querySelector('#btnAnalyzeAiModal');
    if (legacyAnalyzeBtn) legacyAnalyzeBtn.remove();
    const promptChips = modal.querySelector('.ai-prompt-chips');
    if (promptChips) {
      promptChips.style.display = 'none';
      promptChips.innerHTML = '';
    }
  }

  function ensureAllToolbarsExist() {
    // 1. 确保 Header 护眼纸张胶囊存在
    const headerCenter = document.querySelector('.header-center');
    if (headerCenter && !document.querySelector('.theme-pill-group')) {
      const divider = document.createElement('div');
      divider.className = 'toolbar-divider';
      headerCenter.appendChild(divider);

      const pillGroup = document.createElement('div');
      pillGroup.className = 'theme-pill-group';
      pillGroup.title = '切换文献纸张护眼底色';
      pillGroup.innerHTML = `
        <span class="theme-pill-title">护眼纸张:</span>
        <button class="btn-theme-pill active" data-theme="default" title="默认白纸">白纸</button>
        <button class="btn-theme-pill" data-theme="sepia" title="护眼暖色">羊皮</button>
        <button class="btn-theme-pill" data-theme="green" title="冷色防眩光">竹青</button>
        <button class="btn-theme-pill" data-theme="dark" title="夜读黑底">暗夜</button>
      `;
      headerCenter.appendChild(pillGroup);
    }

    // 2. 彻底清理可能残留在 PDF 视图上的旧常驻工具栏 (pdfActionBar)
    const existingActionBar = document.getElementById('pdfActionBar');
    if (existingActionBar) {
      existingActionBar.remove();
    }

    // 3. 确保划词悬浮菜单存在 (Selection Floating Bar)
    if (!document.getElementById('selectionToolbar')) {
      const selBar = document.createElement('div');
      selBar.id = 'selectionToolbar';
      selBar.className = 'selection-floating-bar';
      selBar.style.display = 'none';
      selBar.innerHTML = `
        <div class="color-picker" title="选择高亮荧光笔颜色">
          <span class="color-dot yellow active" data-color="yellow" title="核心要点 (黄色)"></span>
          <span class="color-dot green" data-color="green" title="论据数据 (绿色)"></span>
          <span class="color-dot blue" data-color="blue" title="公式方法 (蓝色)"></span>
          <span class="color-dot pink" data-color="pink" title="疑难待查 (粉色)"></span>
        </div>
        <button id="btnHighlight" class="action-btn" title="划线高亮 (快捷键: H)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 11-6 6v3h3l6-6"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L15 4a2 2 0 0 1 2.8 0l4.2 4.2a2 2 0 0 1 0 2.8z"/></svg>
          高亮
          <kbd class="kbd-badge">H</kbd>
        </button>
        <button id="btnAddNote" class="action-btn" title="添加批注便签 (快捷键: N)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          批注
          <kbd class="kbd-badge">N</kbd>
        </button>
        <button id="btnSelectionAi" class="action-btn" style="color: #6366f1;" title="针对选中文本向 AI 问答提问 (快捷键: Q)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2 2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><rect width="18" height="12" x="3" y="6" rx="2"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><path d="M9 15h6"/></svg>
          问AI
          <kbd class="kbd-badge">Q</kbd>
        </button>
        <button id="btnQuickTranslate" class="action-btn" title="精细划词翻译 (快捷键: T)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>
          译句
          <kbd class="kbd-badge">T</kbd>
        </button>
        <button id="btnQuickCopy" class="action-btn" title="复制选中文本 (快捷键: C)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
          复制
          <kbd class="kbd-badge">C</kbd>
        </button>
      `;
      document.body.appendChild(selBar);
    }

    // 4. 确保段落聚焦快捷条存在 (Para Focus Bar)
    if (!document.getElementById('paraFocusBar')) {
      const focusBar = document.createElement('div');
      focusBar.id = 'paraFocusBar';
      focusBar.className = 'para-focus-bar';
      focusBar.style.display = 'none';
      /*
       * 竖条布局：标签与关闭按钮挤在头顶一行，动作按钮纵向排开。
       * 这样横向只占约 96px（页边距量级），不会再横着压住正文——见 viewer.css 里
       * `.para-focus-bar` 的注释（用户反馈"太长了、遮住左右两边的字"）。
       */
      focusBar.innerHTML = `
        <div class="focus-bar-head">
          <span class="focus-bar-label" id="focusBarLabel">当前段落</span>
          <button id="btnCloseFocusBar" class="focus-close-btn" title="关闭">&times;</button>
        </div>
        <button id="btnFocusHighlight" class="focus-action-btn" title="为此段落/句子添加高亮 (快捷键: H)">高亮</button>
        <button id="btnFocusNote" class="focus-action-btn" title="为此段落添加批注心得 (快捷键: N)">批注</button>
        <button id="btnFocusTranslate" class="focus-action-btn" title="查看对应中文译文 (快捷键: T)">翻译</button>
        <button id="btnFocusCopy" class="focus-action-btn" title="复制当前段落文本 (快捷键: C)">复制</button>
        <button id="btnFocusAi" class="focus-action-btn focus-ai-btn" title="就当前段落向 AI 提问 (快捷键: Q)">问AI</button>
      `;
      document.body.appendChild(focusBar);
    }

    // 5. 确保就近批注便签编辑气泡存在 (Annotation Editor Popover)
    if (!document.getElementById('annotationPopover')) {
      const annotPop = document.createElement('div');
      annotPop.id = 'annotationPopover';
      annotPop.className = 'annotation-editor-popover';
      annotPop.style.display = 'none';
      annotPop.innerHTML = `
        <div class="annot-popover-header">
          <div class="annot-popover-title">
                <span id="annotPopoverTitle">文献研读批注</span>
            <span class="annot-page-badge" id="annotPopoverPageBadge">第 1 页</span>
          </div>
          <div class="annot-color-picker">
            <span class="annot-color-btn yellow active" data-color="yellow" title="核心要点 (黄色)"></span>
            <span class="annot-color-btn green" data-color="green" title="论据数据 (绿色)"></span>
            <span class="annot-color-btn blue" data-color="blue" title="公式方法 (蓝色)"></span>
            <span class="annot-color-btn pink" data-color="pink" title="疑难待查 (粉色)"></span>
          </div>
          <button id="closeAnnotPopoverBtn" class="btn-close-mini" title="关闭 (Esc)">&times;</button>
        </div>
        <div class="annot-popover-quote">
          <span class="quote-tag">原文摘录</span>
          <p id="annotQuoteText"></p>
        </div>
        <div class="annot-quick-tags">
          <span class="quick-tag-label">快捷标签:</span>
          <button type="button" class="quick-tag-chip" data-tag="#核心结论">#核心结论</button>
          <button type="button" class="quick-tag-chip" data-tag="#实验数据">#实验数据</button>
          <button type="button" class="quick-tag-chip" data-tag="#研究方法">#研究方法</button>
          <button type="button" class="quick-tag-chip" data-tag="#疑点待查">#疑点待查</button>
          <button type="button" class="quick-tag-chip" data-tag="#灵感启发">#灵感启发</button>
        </div>
        <div class="annot-ai-bar">
          <button type="button" id="btnAskAiPopover" class="btn-ask-ai" title="结合选句与段落上下文向 AI 提问">AI 提问</button>
          <span class="annot-ai-hint" id="annotAiStatusHint"></span>
        </div>
        <div class="annot-ai-answer-box" id="annotAiAnswerBox" style="display: none;">
          <div class="annot-ai-answer-header">
            <span class="annot-ai-answer-title">AI 解答</span>
            <div class="annot-ai-actions">
              <button type="button" id="btnAdoptAiToNote" class="btn-adopt-ai" title="将 AI 解答追加到下方批注框">采纳进批注</button>
              <button type="button" id="btnCloseAiAnswer" class="btn-close-mini">&times;</button>
            </div>
          </div>
          <div class="annot-ai-answer-content markdown-body" id="annotAiAnswerContent"></div>
        </div>
        <div class="annot-input-wrapper">
          <textarea id="annotTextInput" placeholder="记录你的文献理解、公式推导、实验疑点或创新灵感..." rows="4"></textarea>
        </div>
        <div class="annot-popover-footer">
          <div class="annot-footer-hints">
            <span class="shortcut-tip">Ctrl+Enter 保存</span>
          </div>
          <div class="annot-footer-actions">
            <button id="deleteAnnotBtn" class="btn-mini-danger" style="display: none;" title="删除这条批注">删除</button>
            <button id="cancelAnnotBtn" class="btn-mini-secondary">取消</button>
            <button id="saveAnnotBtn" class="btn-mini-primary">保存批注</button>
          </div>
        </div>
      `;
      document.body.appendChild(annotPop);
    }

    // 批注卡片的「AI 提问」栏也要有回答风格切换：
    // 之前只把按钮硬编码在问答弹窗里，从批注入口点进去就没有这个控件。
    //
    // 【去重必须查 .annot-ai-bar 的**父节点**】控件是插在 .annot-ai-bar 的兄弟位置（不是内部），
    // 原先用 `!annotAiBar.querySelector('.ai-style-switch')` 判断永远为真：
    // ensureAllToolbarsExist() 每次打开问答弹窗都会被调用一次（见 openAiAssistantModal），
    // 于是每点一次「问AI」就往批注气泡里多塞一行风格切换。
    const annotAiBar = document.querySelector('.annot-ai-bar');
    const annotHost = annotAiBar && annotAiBar.parentNode;
    if (annotHost && !annotHost.querySelector('.ai-style-switch-annot')) {
      const switchEl = createAiStyleSwitch();
      switchEl.classList.add('ai-style-switch-annot');
      annotHost.insertBefore(switchEl, annotAiBar.nextSibling);
    }

    // 6. 确保 AI 学术问答助手弹窗存在 (AI Assistant Modal)
    if (!document.getElementById('aiAssistantModal')) {
      const aiModal = document.createElement('div');
      aiModal.id = 'aiAssistantModal';
      aiModal.className = 'ai-assistant-modal';
      aiModal.style.display = 'none';
      aiModal.innerHTML = `
        <div class="ai-modal-card">
          <div class="ai-modal-header">
            <div class="ai-modal-title">
              <span>AI 问答</span>
              <span class="ai-model-tag" id="aiModalModelTag">未连接</span>
              <span class="ai-modal-version" id="aiModalVersion"></span>
            </div>
            <div class="ai-modal-header-actions">
              <!-- 回答风格切换放在**固定头部**里：弹窗主体是滚动区域，
                   此前放在主体内（先在底部、后在输入框上方）都会被滚出视野，
                   用户反馈"代码在但看不见"。头部永不滚动，放这里必然可见。 -->
              <div id="aiModalStyleSlot"></div>
              <button id="btnClearAiConversation" class="ai-text-btn" type="button" title="清空对话，另起一个话题">新话题</button>
              <button id="btnCloseAiModal" class="btn-close-mini" title="关闭 (Esc)">&times;</button>
            </div>
          </div>
          <div class="ai-modal-body">
            <div class="ai-modal-context">
              <div class="ai-context-text" id="aiModalQuote"></div>
              <!-- 聚焦的公式会带上"规范 LaTeX"一起提问：这里让读者看得见这件事（默认隐藏） -->
              <div class="ai-math-badge" id="aiModalMathBadge" style="display: none;"></div>
              <!-- 规范公式本身就排版在弹窗里：读者聚焦的就是这条式子，别再让他看残渣 -->
              <div class="ai-math-preview" id="aiModalMathPreview" style="display: none;"></div>
            </div>
            <div class="ai-prompt-chips">
              <button type="button" class="ai-chip" data-q="这句话的真实技术意图与核心动机是什么？请用通俗中文讲透。">核心动机</button>
              <button type="button" class="ai-chip" data-q="作者在此处与以往前人方法有何本质区别？优势在哪里？">与前人区别</button>
              <button type="button" class="ai-chip" data-q="这句话里涉及的术语、公式或方法背后的数学原理是什么？">术语与公式</button>
              <!-- 公式专用：逐符号讲透（聚焦公式本身，不跑题到论文背景） -->
              <button type="button" class="ai-chip ai-chip-math" data-q="请把这条公式讲透：先用 $$...$$ 写出规范形式，再逐符号列表说明（符号、含义、形状或取值范围、在哪里定义），然后说清它在做什么，最后代一个具体的小例子走一遍。">讲透这条公式</button>
              <button type="button" class="ai-chip" data-q="我对这里的结论存有疑难，请结合上下文帮我深度剖析推导过程。">推导过程</button>
            </div>
            <div id="aiModalTranscript" class="ai-transcript">
              <div class="ai-transcript-empty">可直接提问，或点上面的快捷提问。有预设分析时已替你填进输入框，点「发送」才开始——打开本窗口不会自动发起提问。</div>
            </div>
            <div id="aiModalLoading" class="ai-modal-loading" style="display: none;">
              <span class="ai-loading-text">正在连接...</span>
            </div>
            <div class="ai-question-input-wrapper">
              <textarea id="aiModalQuestionInput" placeholder="输入你的疑问，回车发送（Shift+回车换行）；可继续追问" rows="2"></textarea>
              <div class="ai-send-group">
                <button id="btnStopAiModalQuestion" class="btn-stop-ai" type="button" style="display: none;">停止</button>
                <button id="btnSendAiModalQuestion" class="btn-send-ai">发送</button>
              </div>
            </div>
            <div class="ai-scope-hint">问本论文的内容会严格依据原文（查不到就说查不到）；问概念、术语或临时想到的问题，会直接用通用知识回答并标明不是论文结论。</div>
          </div>
        </div>
      `;
      document.body.appendChild(aiModal);
    }

    // 【必做】宿主 HTML 里本来就有 #aiAssistantModal，上面那个创建分支在真机上是死代码，
    // 所以对"已经存在的弹窗"也要补齐控制件，否则回答风格切换永远不出现。
    ensureAiModalControls(document.getElementById('aiAssistantModal'));
  }
  ensureAllToolbarsExist();

  // DOM 元素引用
  const dom = {
    paperTitle: document.getElementById('paperTitle'),
    prevPageBtn: document.getElementById('prevPageBtn'),
    nextPageBtn: document.getElementById('nextPageBtn'),
    pageNumberInput: document.getElementById('pageNumberInput'),
    pageCount: document.getElementById('pageCount'),
    zoomOutBtn: document.getElementById('zoomOutBtn'),
    zoomInBtn: document.getElementById('zoomInBtn'),
    zoomFitBtn: document.getElementById('zoomFitBtn'),
    zoomPercent: document.getElementById('zoomPercent'),
    transFontDownBtn: document.getElementById('transFontDownBtn'),
    transFontUpBtn: document.getElementById('transFontUpBtn'),
    transFontLabel: document.getElementById('transFontLabel'),
    tabTransBtn: document.getElementById('tabTransBtn'),
    tabIndexBtn: document.getElementById('tabIndexBtn'),
    tabNotesBtn: document.getElementById('tabNotesBtn'),
    indexView: document.getElementById('indexView'),
    indexListContainer: document.getElementById('indexListContainer'),
    indexSearchInput: document.getElementById('indexSearchInput'),
    indexFilterFormula: document.getElementById('indexFilterFormula'),
    indexFilterSymbol: document.getElementById('indexFilterSymbol'),
    notesCount: document.getElementById('notesCount'),
    translateAllBtn: document.getElementById('translateAllBtn'),
    exportNotesBtn: document.getElementById('exportNotesBtn'),
    openSettingsBtn: document.getElementById('openSettingsBtn'),
    btnSettingsRightPane: document.getElementById('btnSettingsRightPane'),
    refreshTransBtn: document.getElementById('refreshTransBtn'),

    pdfPane: document.getElementById('pdfPane'),
    pdfViewerContainer: document.getElementById('pdfViewerContainer'),
    loadingOverlay: document.getElementById('loadingOverlay'),
    splitter: document.getElementById('splitter'),
    rightPane: document.getElementById('rightPane'),

    transView: document.getElementById('transView'),
    notesView: document.getElementById('notesView'),
    transListContainer: document.getElementById('transListContainer'),
    notesListContainer: document.getElementById('notesListContainer'),

    // 视图切换与沉浸式阅读
    btnViewCards: document.getElementById('btnViewCards'),
    btnViewArticle: document.getElementById('btnViewArticle'),
    articleFlowContainer: document.getElementById('articleFlowContainer'),

    // 即时划词精译卡片
    instantTranslateCard: document.getElementById('instantTranslateCard'),
    instantOriginalText: document.getElementById('instantOriginalText'),
    instantTranslatedText: document.getElementById('instantTranslatedText'),
    btnCopyInstantZh: document.getElementById('btnCopyInstantZh'),
    btnNoteFromInstant: document.getElementById('btnNoteFromInstant'),
    btnCloseInstant: document.getElementById('btnCloseInstant'),

    // 划词浮条与卡片
    selectionToolbar: document.getElementById('selectionToolbar'),
    btnHighlight: document.getElementById('btnHighlight'),
    btnAddNote: document.getElementById('btnAddNote'),
    btnQuickTranslate: document.getElementById('btnQuickTranslate'),
    btnQuickCopy: document.getElementById('btnQuickCopy'),
    quickTranslatePopover: document.getElementById('quickTranslatePopover'),
    popoverSourceText: document.getElementById('popoverSourceText'),
    popoverResultText: document.getElementById('popoverResultText'),
    closePopoverBtn: document.getElementById('closePopoverBtn'),

    // 就近批注便签编辑气泡
    annotationPopover: document.getElementById('annotationPopover'),
    annotPopoverTitle: document.getElementById('annotPopoverTitle'),
    annotPopoverPageBadge: document.getElementById('annotPopoverPageBadge'),
    closeAnnotPopoverBtn: document.getElementById('closeAnnotPopoverBtn'),
    annotQuoteText: document.getElementById('annotQuoteText'),
    annotTextInput: document.getElementById('annotTextInput'),
    deleteAnnotBtn: document.getElementById('deleteAnnotBtn'),
    cancelAnnotBtn: document.getElementById('cancelAnnotBtn'),
    saveAnnotBtn: document.getElementById('saveAnnotBtn'),

    // 原文高亮批注悬停预览卡片
    noteHoverTooltip: document.getElementById('noteHoverTooltip'),
    tooltipBadge: document.getElementById('tooltipBadge'),
    tooltipTime: document.getElementById('tooltipTime'),
    tooltipQuote: document.getElementById('tooltipQuote'),
    tooltipContent: document.getElementById('tooltipContent'),
    tooltipBtnEdit: document.getElementById('tooltipBtnEdit'),
    tooltipBtnJump: document.getElementById('tooltipBtnJump'),
    tooltipBtnDelete: document.getElementById('tooltipBtnDelete'),

    // 批注笔记库搜索与筛选
    notesSearchInput: document.getElementById('notesSearchInput'),
    clearNotesSearch: document.getElementById('clearNotesSearch'),
    filterCountAll: document.getElementById('filterCountAll'),
    btnAddPageNoteQuick: document.getElementById('btnAddPageNoteQuick'),

    // 自定义学术右键快捷菜单
    pdfContextMenu: document.getElementById('pdfContextMenu'),
    ctxAnnotSection: document.getElementById('ctxAnnotSection'),
    ctxAnnotColorPicker: document.getElementById('ctxAnnotColorPicker'),
    ctxBtnEditAnnot: document.getElementById('ctxBtnEditAnnot'),
    ctxBtnCopyAnnot: document.getElementById('ctxBtnCopyAnnot'),
    ctxBtnFocusAnnot: document.getElementById('ctxBtnFocusAnnot'),
    ctxBtnDeleteAnnot: document.getElementById('ctxBtnDeleteAnnot'),
    ctxTextSection: document.getElementById('ctxTextSection'),
    ctxBtnHighlight: document.getElementById('ctxBtnHighlight'),
    ctxBtnAddNote: document.getElementById('ctxBtnAddNote'),
    ctxBtnAddNoteLabel: document.getElementById('ctxBtnAddNoteLabel'),
    ctxBtnTranslate: document.getElementById('ctxBtnTranslate'),
    ctxBtnCopy: document.getElementById('ctxBtnCopy'),
    ctxBtnLocate: document.getElementById('ctxBtnLocate'),
    ctxBtnAddPageNote: document.getElementById('ctxBtnAddPageNote'),
    ctxBtnTranslatePage: document.getElementById('ctxBtnTranslatePage'),
    ctxBtnFitWidth: document.getElementById('ctxBtnFitWidth'),
    ctxBtnPrevPage: document.getElementById('ctxBtnPrevPage'),
    ctxBtnNextPage: document.getElementById('ctxBtnNextPage'),
    ctxBtnExportNotes: document.getElementById('ctxBtnExportNotes'),

    // 便签模态框
    noteModal: document.getElementById('noteModal'),
    modalQuoteText: document.getElementById('modalQuoteText'),
    modalNoteInput: document.getElementById('modalNoteInput'),
    cancelNoteBtn: document.getElementById('cancelNoteBtn'),
    saveNoteBtn: document.getElementById('saveNoteBtn'),
    closeModalBtn: document.getElementById('closeModalBtn'),

    // 底部常驻智能速照栏
    dockedInspector: document.getElementById('dockedInspector'),
    dockedInspectorBadge: document.getElementById('dockedInspectorBadge'),
    dockedInspectorSub: document.getElementById('dockedInspectorSub'),
    dockedZhText: document.getElementById('dockedZhText'),
    dockedEnText: document.getElementById('dockedEnText'),
    btnCopyDockedZh: document.getElementById('btnCopyDockedZh'),
    btnCopyDockedEn: document.getElementById('btnCopyDockedEn'),
    btnNoteFromDocked: document.getElementById('btnNoteFromDocked'),
    btnCloseDocked: document.getElementById('btnCloseDocked'),
    readingProgressBar: document.getElementById('readingProgressBar'),
    // 段落聚焦快捷浮条
    paraFocusBar: document.getElementById('paraFocusBar'),
    focusBarLabel: document.getElementById('focusBarLabel'),
    btnFocusHighlight: document.getElementById('btnFocusHighlight'),
    btnFocusNote: document.getElementById('btnFocusNote'),
    btnFocusTranslate: document.getElementById('btnFocusTranslate'),
    btnFocusCopy: document.getElementById('btnFocusCopy'),
    btnCloseFocusBar: document.getElementById('btnCloseFocusBar'),
    btnFocusAi: document.getElementById('btnFocusAi'),

    // AI 学术问答元素
    btnAskAiPopover: document.getElementById('btnAskAiPopover'),
    annotAiStatusHint: document.getElementById('annotAiStatusHint'),
    annotAiAnswerBox: document.getElementById('annotAiAnswerBox'),
    annotAiAnswerContent: document.getElementById('annotAiAnswerContent'),
    btnAdoptAiToNote: document.getElementById('btnAdoptAiToNote'),
    btnCloseAiAnswer: document.getElementById('btnCloseAiAnswer'),

    aiAssistantModal: document.getElementById('aiAssistantModal'),
    btnCloseAiModal: document.getElementById('btnCloseAiModal'),
    aiModalQuote: document.getElementById('aiModalQuote'),
    aiModalQuestionInput: document.getElementById('aiModalQuestionInput'),
    btnSendAiModalQuestion: document.getElementById('btnSendAiModalQuestion'),
    btnStopAiModalQuestion: document.getElementById('btnStopAiModalQuestion'),
    btnClearAiConversation: document.getElementById('btnClearAiConversation'),
    aiModalTranscript: document.getElementById('aiModalTranscript'),
    aiModalModelTag: document.getElementById('aiModalModelTag'),
    aiModalLoading: document.getElementById('aiModalLoading')
  };

  // ====================== 护眼底色与夜读纸张主题 ======================
  let currentPaperTheme = 'default';
  try {
    currentPaperTheme = localStorage.getItem('academic_paper_theme') || 'default';
  } catch (e) {}

  function applyPaperTheme(theme) {
    currentPaperTheme = theme;
    document.body.classList.remove('theme-paper-default', 'theme-paper-sepia', 'theme-paper-green', 'theme-paper-dark');
    document.body.classList.add(`theme-paper-${theme}`);
    document.querySelectorAll('.btn-theme-pill').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-theme') === theme);
    });
    try {
      localStorage.setItem('academic_paper_theme', theme);
    } catch (e) {}
    /*
     * 纸张主题联动 VS Code 颜色主题：
     * 「暗夜」→ 宿主切到深色主题并记住原主题；切回 default/sepia/green → 恢复原主题。
     * 是否真的执行由设置 academicReader.followPaperTheme 控制（默认开）。
     */
    try {
      vscode.postMessage({ type: 'paperThemeChanged', theme });
    } catch (e) {}
  }
  applyPaperTheme(currentPaperTheme);

  document.querySelectorAll('.btn-theme-pill').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const theme = btn.getAttribute('data-theme') || 'default';
      applyPaperTheme(theme);
    });
  });

  // 顶部渐变进度条更新
  function updateReadingProgress() {
    if (dom.readingProgressBar && totalPages > 0) {
      const pct = Math.min(100, Math.max(0, Math.round((currentPage / totalPages) * 100)));
      dom.readingProgressBar.style.width = `${pct}%`;
      dom.readingProgressBar.title = `阅读进度: 第 ${currentPage}/${totalPages} 页 (${pct}%)`;
    }
  }

  function initV2SnipTool() {
    const v2 = getV2();
    if (!v2 || typeof v2.createSnipTool !== 'function' || snipToolCtrl) return;
    try {
      snipToolCtrl = v2.createSnipTool({
        postMessage: m => vscode.postMessage(m),
        getPdfDoc: () => pdfDoc,
        getCurrentPage: () => currentPage,
        getPageMathCache: p => pageV2SolvedCache.get(p) || undefined,
        renderKatexHtml: (latex, displayMode) => renderVisionMathHtml(latex, displayMode),
        renderMarkdownHtml: md => renderMarkdownToHtml(md),
        openAiWithImage: ({ imageDataUrl, selectedText, focusMath }) => {
          openAiAssistantModal({
            selectedText: selectedText || '',
            contextText: selectedText || '',
            page: currentPage,
            focusMath: focusMath || '',
            images: imageDataUrl ? [imageDataUrl] : [],
            noteType: '框选解析'
          });
        },
        isVisionConfigured: () => visionConfigured
      });
    } catch (e) {
      console.warn('[Viewer] 初始化框选识别控制器失败:', e);
    }
  }
  initV2SnipTool();

  vscode.postMessage({ type: 'webviewReady' });
  vscode.postMessage({ type: 'requestModelInfo' });

  window.addEventListener('message', async (event) => {
    const msg = event.data;
    switch (msg.type) {
      // 宿主转发来的操作提示：在 webview 内自绘提示条，几秒后自动消失
      case 'showToast': {
        showReaderToast(msg.message, msg.level);
        break;
      }

      /*
       * 设置面板里直接改 `academicReader.translationFontSize` → 立刻套用。
       * 与 webview 自己的 Ctrl+滚轮/A−A+ 是同一条通路（都走 applyTransFontSize），
       * 只是这里不再写回设置（避免"设置 → 界面 → 设置"来回打）。
       */
      case 'transFontSizeChanged': {
        applyTransFontSize(msg.px);
        break;
      }

      /**
       * 宿主请求生成「全文双语精读稿」。
       * 「导出笔记」按钮与命令面板命令都走这里，保证只有一条导出实现。
       */
      case 'buildReadingDoc': {
        let markdown = '';
        let errorText = '';
        try {
          markdown = buildReadingDocMarkdown();
        } catch (e) {
          errorText = (e && e.message) || String(e);
          console.error('[Viewer] 生成双语精读稿失败:', e);
        }
        try {
          vscode.postMessage({
            type: 'saveReadingDoc',
            markdown,
            errorText,
            suggestedName: suggestedReadingDocName()
          });
        } catch (e) {
          console.error('[Viewer] 回传精读稿失败:', e);
        }
        break;
      }
      /**
       * Zotero 认领结果（宿主在打开文档后异步去查，可能比 initPdfData 晚到）。
       *
       * 这里只做"让用户知道认领到了什么"，不参与排版：
       *   - 认领成功 → 一行提示带论文身份（标题/作者·年·会议），并写进标题栏 tooltip；
       *   - 没认领到 → 说明原因（Zotero 没开 / 本地接口没开），但**不报错、不挡阅读**；
       *   - 页数不一致 → 明确说"全文上下文已跳过"，因为错位的上下文比没有更坏（见宿主注释）。
       */
      case 'zoteroData': {
        const link = msg.link;
        const detect = msg.detect || {};
        if (link && link.meta) {
          zoteroInfo = { key: link.attachmentKey, meta: link.meta, matchedBy: link.matchedBy };
          // 把 Zotero 批注并进本地批注（只读导入，不回写）。失败不能影响认领提示本身。
          let imported = 0;
          try {
            imported = mergeZoteroAnnotations(Array.isArray(link.annotations) ? link.annotations : []);
          } catch (e) {
            console.warn('[Viewer] 导入 Zotero 批注失败:', e && e.message);
          }
          const bits = [link.meta.summary || link.meta.title].filter(Boolean).join(' · ');
          const extraBits = [];
          if (link.pageCountMismatch) {
            extraBits.push('Zotero 只索引了部分页，全文上下文已跳过');
          } else if (link.fullTextPages > 0) {
            extraBits.push(`全书 ${link.fullTextPages} 页已加入问答上下文`);
          }
          if (imported > 0) {
            extraBits.push(`导入 ${imported} 条 Zotero 批注`);
          } else if (link.annotationCount > 0 && imported === 0) {
            // 有批注但一条都没导入：说清是坐标用不了，而不是假装没有
            extraBits.push(`${link.annotationCount} 条 Zotero 批注坐标不可用，未导入`);
          }
          const extra = extraBits.length ? `（${extraBits.join('；')}）` : '';
          showReaderToast(`已认领 Zotero 论文：${bits}${extra}`, 'info');
          if (dom.paperTitle) {
            dom.paperTitle.title = `${dom.paperTitle.title || dom.paperTitle.textContent}\nZotero：${link.meta.title}${link.meta.summary ? `（${link.meta.summary}）` : ''}`;
          }
        } else if (detect && detect.available === false && detect.reason === 'api-disabled') {
          // 这一条要主动说：用户会以为"插件没反应"，其实只是 Zotero 里少勾了一个开关
          showReaderToast(detect.message, 'warn');
        }
        break;
      }

      case 'initPdfData': {
        if (msg.fileName) {
          dom.paperTitle.textContent = msg.fileName;
          dom.paperTitle.title = msg.fileName;
        }
        // 版面分割引擎要在第一次 renderPage 之前就位（renderPage 会据此决定是否请视觉）
        if (msg.segmentationEngine) visionEngine = msg.segmentationEngine;
        // 视觉结果能不能真的改写分段（合并/拆分）：默认允许，宿主可关
        visionSurgeryAllowed = msg.visionSurgery !== false;
        // 公式卡片显示页面裁图（默认开；关掉退回纯 KaTeX 渲染）
        formulaAsImageAllowed = msg.formulaAsImage !== false;
        // 本地公式识别器（默认关：需要本机装 Python + paddle，见 py/formula_sidecar.py）
        formulaModelEnabled = msg.formulaModel === true;
        if (msg.formulaModelName) formulaModelName = String(msg.formulaModelName);
        // 视觉模型名（换模型 → 每页视觉缓存判废重判，见 isUsableVisionCache）
        if (msg.visionModel !== undefined) configuredVisionModel = String(msg.visionModel || '');
        if (msg.visionConfigured !== undefined) visionConfigured = !!msg.visionConfigured;
        if (msg.llmConfigured !== undefined) llmConfigured = !!msg.llmConfigured;
        if (msg.autoExplainCharts !== undefined) autoExplainCharts = msg.autoExplainCharts !== false;
        if (msg.visionChartLocate !== undefined) visionChartLocateEnabled = msg.visionChartLocate !== false;
        // 译文卡片字号（用户设置 academicReader.translationFontSize）：首帧就按它渲染
        if (msg.transFontSize !== undefined) applyTransFontSize(msg.transFontSize);
        if (msg.paperData) {
          paperData = msg.paperData;
          // AI 答疑记录随论文数据一起回来（旧版没有这个字段）
          paperData.aiQa = Array.isArray(paperData.aiQa) ? paperData.aiQa : [];
          // 图表解读缓存（持久化落盘，翻页/重开秒出）
          paperData.chartExplanations =
            paperData.chartExplanations && typeof paperData.chartExplanations === 'object'
              ? paperData.chartExplanations
              : {};
          // 视觉图表精准定位缓存（按页持久化落盘）
          paperData.visionCharts =
            paperData.visionCharts && typeof paperData.visionCharts === 'object'
              ? paperData.visionCharts
              : {};
          // 恢复本文档历史 AI 问答为单一持续对话
          if (aiConversation.length === 0 && paperData.aiQa.length > 0) {
            paperData.aiQa.forEach(q => {
              if (q && q.question && q.answer) {
                aiConversation.push({
                  role: 'user',
                  text: q.question,
                  selectedText: q.selectedText || '',
                  page: q.page
                });
                aiConversation.push({
                  role: 'model',
                  text: q.answer,
                  meta: [q.model, q.style ? `篇幅: ${q.style}` : ''].filter(Boolean).join(' · '),
                  streaming: false
                });
              }
            });
          }
          // 以往翻过的页的段落也一起回来：导出全文精读稿不依赖"这次翻了哪些页"
          if (paperData.pageArchive && typeof paperData.pageArchive === 'object') {
            Object.keys(paperData.pageArchive).forEach(k => {
              const pageNum = Number(k);
              const archived = paperData.pageArchive[k];
              if (Number.isFinite(pageNum) && Array.isArray(archived) && archived.length > 0) {
                pageParaArchive.set(pageNum, archived);
              }
            });
          }
          // 引擎标识要在任何翻译查找之前就位，否则会命中上一个引擎的缓存
          if (msg.engineTag) currentEngineTag = msg.engineTag;
          updateNotesBadge();
          renderNotesList();
        }

        try {
          const loadingTask = window.pdfjsLib.getDocument({
            data: new Uint8Array(msg.data),
            cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/',
            cMapPacked: true
          });

          pdfDoc = await loadingTask.promise;
          totalPages = pdfDoc.numPages;
          dom.pageCount.textContent = totalPages;
          dom.pageNumberInput.max = totalPages;
          updateReadingProgress();

          // 文档加载后后台静默预抽取全文，确保 AI 问答从一开始就拥有全文上下文
          setTimeout(() => {
            collectWholePaperText(true).catch(e => console.warn('[Viewer] 后台预抽取文档全文异常:', e));
          }, 300);

          /*
           * 把**真实页数**与**每页 PDF 高度**报给宿主。
           *
           * 页数：Zotero 全文是按页存的，宿主只有拿到这个数字才能校验"Zotero 是不是只索引了前 N 页"。
           *   页数对不上就必须判废 Zotero 全文——按页码取上下文会静默错位（AI 会拿第 5 页的原文
           *   回答第 9 页的问题），比没有上下文更坏。
           * 页高：Zotero 批注的 rects 是 PDF 用户空间坐标（原点在**左下**），要翻成阅读器的
           *   左上原点必须知道每页高度；只有这里的 pdf.js viewport 给得出来。
           *   拿不到就宁可不导入批注（翻错 y 会把高亮画到无关段落上，用户会以为是自己标错的）。
           */
          try {
            /*
             * 逐页取**未缩放**高度。
             *
             * 【为什么是 N 次 await 也接受】getPage + getViewport 不解码页面内容、不渲染，
             * 实测每页是毫秒级；Zotero 的 rects 是 PDF 点坐标，翻 y 必须知道**那一页**的真实高度，
             * 不同尺寸混排（扫描件 + 附录）时用统一高度会整体偏移。
             * 【上限 400 页】再大的文件不值得为首屏付这个代价；超出的页不导入批注（会如实报数）。
             * 若将来这里成为瓶颈，改成"翻到哪页取哪页"的懒加载即可，别提前优化。
             */
            const heights = {};
            const limit = Math.min(totalPages, 400);
            for (let p = 1; p <= limit; p++) {
              const pg = await pdfDoc.getPage(p);
              heights[p] = pg.getViewport({ scale: 1 }).height;
            }
            vscode.postMessage({
              type: 'pdfOpened',
              pageCount: totalPages,
              fileName: msg.fileName || '',
              pageHeights: heights
            });
          } catch (e) {
            console.warn('[Viewer] 取页高失败（Zotero 批注将不导入）:', e && e.message);
            vscode.postMessage({ type: 'pdfOpened', pageCount: totalPages, fileName: msg.fileName || '' });
          }

          // 打开即"适合窗口宽度"，并开始监听左栏尺寸变化
          setupAutoFitResize();
          autoFitEnabled = true;
          updateFitButtonState();
          // 首次渲染前先算出贴合比例，避免先用 1.25 渲染一帧再跳变
          try {
            const firstPage = await pdfDoc.getPage(1);
            const firstWidth = firstPage.getViewport({ scale: 1.0 }).width;
            renderedUnscaledWidth = firstWidth;
            const fit = computeFitScaleFromWidth(firstWidth);
            if (fit !== null) {
              currentScale = fit;
              updateZoomLabel();
            }
          } catch (e) {
            console.warn('[Viewer] 初始适应宽度计算失败，回退默认比例:', e);
          }
          renderPage(1);
        } catch (err) {
          console.error('[Webview] Error loading PDF:', err);
          dom.loadingOverlay.innerHTML = `<p style="color: #ff6b6b;">加载 PDF 文件出错: ${err.message}</p>`;
        }
        break;
      }

      case 'pageStructureResult': {
        handlePageStructureResult(msg);
        break;
      }

      case 'pageStructureError': {
        console.warn('[Webview] Page structure error, keeping local cards:', msg.message);
        break;
      }


      case 'translateResult': {
        handleTranslateResult(msg);
        break;
      }

      case 'selectionTranslateResult': {
        handleSelectionTranslateResult(msg);
        break;
      }

      case 'aiQuestionStart': {
        handleAiQuestionStart(msg);
        break;
      }

      case 'aiQuestionDelta': {
        handleAiQuestionDelta(msg);
        break;
      }

      case 'aiQuestionDone': {
        handleAiQuestionDone(msg);
        break;
      }

      case 'aiQuestionError': {
        handleAiQuestionError(msg);
        break;
      }

      case 'chartExplainStart': {
        handleChartExplainStart(msg);
        break;
      }

      case 'chartExplainDelta': {
        handleChartExplainDelta(msg);
        break;
      }

      case 'chartExplainDone': {
        handleChartExplainDone(msg);
        break;
      }

      case 'chartExplainError': {
        handleChartExplainError(msg);
        break;
      }

      case 'visionChartLocateResult': {
        handleVisionChartLocateResult(msg);
        break;
      }

      case 'visionChartLocateError': {
        handleVisionChartLocateError(msg);
        break;
      }

      /** 视觉分割结果：把类型/顺序/丢弃应用到当前页（坐标不动） */
      case 'formulaRecognizeResult': {
        /*
         * 本地公式识别的回包。这里只负责把 Promise 收掉——校验、采纳、写回段落
         * 全在 runFormulaModel 里做（那里才拿得到对应的 para/seg 与原文）。
         */
        const pending = formulaModelPending.get(msg.requestId);
        if (pending) {
          formulaModelPending.delete(msg.requestId);
          pending(Array.isArray(msg.results) ? msg.results : []);
        }
        break;
      }

      case 'formulaModelStatus': {
        if (msg.status && msg.status.state === 'failed') {
          showReaderToast(`本地公式模型不可用：${msg.status.lastError || '未知原因'}`, 'warn');
        }
        break;
      }

      case 'visionSegmentationResult': {
        visionPending.delete(Number(msg.page));
        if (Number(msg.page) !== currentPage) {
          // 用户已经翻页了：结果仍缓存下来（钱已经花了），下次回到这页直接用
          if (msg.result) cacheVisionStructure(Number(msg.page), msg.result);
          break;
        }
        {
          const page = Number(msg.page);
          const result = msg.result || {};
          const model = result.model || '视觉模型';
          const fixes = result.fixes || '';
          // 视觉手术默认开：真的按模型的判断合并/拆分。关掉时退化成"只改类型/顺序/丢弃"。
          let applied;
          try {
            applied = visionSurgeryAllowed ? applyVisionStructure(page, result) : applyVisionSegments(page, result);
          } catch (e) {
            // 手术出任何异常都不能让用户只剩一屏半成品：退回"只改类型"的老路径再试一次
            console.error('[Viewer] 视觉手术失败，回退到只改类型:', e);
            try {
              applied = applyVisionSegments(page, result);
            } catch (e2) {
              showVisionBadge(`视觉结果应用失败：${(e2 && e2.message) || e2}`, 'error');
              break;
            }
          }
          const summary = applied.summary || `校正 ${applied.changed} 处`;
          showVisionBadge(
            `视觉重排完成：${model} 判断 ${applied.applied} 段 · ${summary}${fixes ? ` · ${fixes}` : ''}`
          );
          setTimeout(() => showVisionBadge(''), 8000);
          vscode.postMessage({
            type: 'showToast',
            message: `视觉重排：${summary}（${model}）`,
            level: 'info'
          });
          // 这一页的公式/符号刚判完 → 索引要重算（徽标数字与面板内容都跟着更新）
          invalidateMathIndex();
          if (dom.indexView && dom.indexView.classList.contains('active')) renderMathIndexPanel();
        }
        break;
      }

      case 'visionSegmentationError': {
        visionPending.delete(Number(msg.page));
        console.warn(`[Viewer] 视觉重排未执行 (page ${msg.page}):`, msg.errorText);
        break;
      }

      case 'modelInfo': {
        handleModelInfo(msg);
        break;
      }

      case 'snipRecognitionDelta': {
        if (snipToolCtrl && snipToolCtrl.handleHostMessage(msg)) break;
        break;
      }

      case 'snipRecognitionResult': {
        if (snipToolCtrl && snipToolCtrl.handleHostMessage(msg)) break;
        const pending = cardFormulaOcrPending.get(msg.requestId);
        if (pending) {
          cardFormulaOcrPending.delete(msg.requestId);
          const cleanTex = String(msg.latex || msg.text || '')
            .replace(/^\s*\$\$|\$\$\s*$/g, '')
            .replace(/^\s*\\\[|\\\]\s*$/g, '')
            .trim();
          if (cleanTex) {
            const targetList = pending.page === currentPage ? currentParagraphs : (pageParaArchive.get(pending.page) || []);
            const para = (targetList || []).find(p => p && Number(p.id) === Number(pending.paraId));
            if (para) {
              para.visionLatex = cleanTex;
              if (para.modelLatex) para.modelLatex = cleanTex;
              if (pending.page === currentPage) {
                const card = document.getElementById(`transCard_${pending.page}_${para.id}`);
                if (card) {
                  const body = card.querySelector('.card-formula-body');
                  if (body) body.innerHTML = renderVisionMathHtml(cleanTex, true);
                  const copyBtn = card.querySelector('.btn-formula-copy');
                  if (copyBtn) copyBtn.setAttribute('data-latex', cleanTex);
                  const label = card.querySelector('.card-formula-label');
                  if (label) label.textContent = `公式（已由视觉模型 ${msg.model || 'VLM'} 精校 LaTeX）`;
                }
                archivePageParagraphs(pending.page, currentParagraphs);
              }
              invalidateMathIndex();
              if (dom.indexView && dom.indexView.classList.contains('active')) renderMathIndexPanel();
              showReaderToast(`已由视觉模型 ${msg.model || 'VLM'} 精校 LaTeX`, 'info');
            }
          }
          if (pending.btn && pending.btn.isConnected) {
            pending.btn.disabled = false;
            if (pending.btn.classList && pending.btn.classList.contains('btn-formula-vlm-ocr')) {
              pending.btn.textContent = 'VLM 识别';
            }
          }
        }
        break;
      }

      case 'snipRecognitionError': {
        if (snipToolCtrl && snipToolCtrl.handleHostMessage(msg)) break;
        const pending = cardFormulaOcrPending.get(msg.requestId);
        if (pending) {
          cardFormulaOcrPending.delete(msg.requestId);
          if (pending.btn && pending.btn.isConnected) {
            pending.btn.disabled = false;
            if (pending.btn.classList && pending.btn.classList.contains('btn-formula-vlm-ocr')) {
              pending.btn.textContent = 'VLM 识别';
            }
          }
          showReaderToast(`识别未完成：${msg.errorText || '请检查网络或配置'}`, 'error');
        }
        break;
      }
    }
  });

  // ====================== 页面渲染逻辑 ======================
  async function renderPage(pageNum) {
    if (!pdfDoc) return;
    if (isRendering) {
      pendingRenderPage = pageNum;
      return;
    }

    isRendering = true;
    currentPage = pageNum;
    dom.pageNumberInput.value = pageNum;
    updateReadingProgress();

    hideSelectionToolbar();
    hideQuickTranslatePopover();

    // 零闪烁渲染架构：先在离线容器构建新页面，待 Canvas 与 TextLayer 完全准备就绪后再一次性无缝替换
    const newPageWrapper = document.createElement('div');
    newPageWrapper.className = 'pdf-page-wrapper';
    newPageWrapper.id = `pageWrapper_${pageNum}`;

    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-canvas';
    newPageWrapper.appendChild(canvas);

    // 覆盖在 Canvas 上的高精度荧光高光层
    const focusHighlightLayer = document.createElement('div');
    focusHighlightLayer.className = 'precision-highlight-overlay';
    focusHighlightLayer.id = `focusHighlightLayer_${pageNum}`;
    newPageWrapper.appendChild(focusHighlightLayer);

    const textLayerDiv = document.createElement('div');
    textLayerDiv.className = 'text-layer textLayer';
    textLayerDiv.id = `textLayer_${pageNum}`;
    newPageWrapper.appendChild(textLayerDiv);

    const annotLayerDiv = document.createElement('div');
    annotLayerDiv.className = 'annotation-layer-overlay';
    annotLayerDiv.id = `annotLayer_${pageNum}`;
    newPageWrapper.appendChild(annotLayerDiv);

    try {
      const page = await pdfDoc.getPage(pageNum);
      let viewport = page.getViewport({ scale: currentScale });

      // 自动适应：只要处于自动模式，每次渲染都按左栏当前宽度重算比例。
      // 放在渲染入口（而不是只挂在 resize 上）有个好处——翻页遇到不同尺寸的页面
      // （例如横向大图页）时也会自动贴合，不会横向溢出。
      const unscaledWidth = viewport.width / (currentScale || 1);
      if (autoFitEnabled && unscaledWidth > 0) {
        const fit = computeFitScaleFromWidth(unscaledWidth);
        if (fit !== null && Math.abs(fit - currentScale) > 0.003) {
          currentScale = fit;
          viewport = page.getViewport({ scale: currentScale });
          updateZoomLabel();
        }
      }
      renderedUnscaledWidth = unscaledWidth;
      currentViewport = viewport;

      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      newPageWrapper.style.width = `${Math.floor(viewport.width)}px`;
      newPageWrapper.style.height = `${Math.floor(viewport.height)}px`;
      newPageWrapper.style.setProperty('--scale-factor', `${viewport.scale}`);

      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;

      const textContent = await page.getTextContent();
      currentTextContent = textContent;
      textLayerDiv.style.width = `${Math.floor(viewport.width)}px`;
      textLayerDiv.style.height = `${Math.floor(viewport.height)}px`;
      textLayerDiv.style.setProperty('--scale-factor', `${viewport.scale}`);

      const textDivs = [];
      if (window.pdfjsLib.renderTextLayer) {
        await window.pdfjsLib.renderTextLayer({
          textContentSource: textContent,
          container: textLayerDiv,
          viewport: viewport,
          textDivs: textDivs
        }).promise;
      }

      /*
       * 取回**真实字体名**（数学层的命脉）。
       *
       * pdf.js 的 item 只有 loadedName（`g_d0_f1`），真名要靠 page.commonObjs 解析；
       * 而 commonObjs 里的字体对象**只有 getOperatorList() 跑过之后才在**（因为字体是随
       * 操作符流一起发到 worker 的）。这一步必须 await，否则会取到 loadedName、
       * 数学字体就认不出来——那正是"公式与正文混在一起"的根因。
       *
       * 另外两条兜底一起用（任一成功即算），保证任何 pdf.js 版本下都能拿到名字：
       *   ① 文本层 div 的 fontFamily（renderTextLayer 会写成真实字体名或 loadedName）；
       *   ② commonObjs 里对象上的 name。
       */
      const fontNames = {};
      let opList = null;
      try {
        opList = await page.getOperatorList();
      } catch (e) {
        console.warn('[Viewer] getOperatorList 失败，字体名可能取不全：', e && e.message);
      }
      (textContent.items || []).forEach((it, i) => {
        if (!it || !it.fontName) return;
        let name = '';
        try {
          const f = page.commonObjs.get(it.fontName);
          if (f && f.name) name = f.name;
        } catch { /* 没加载到就退回下面的兜底 */ }
        if (!name) {
          const div = textDivs[i];
          const fam = div && div.style && div.style.fontFamily;
          if (fam) name = String(fam).replace(/^["']|["']$/g, '').split(',')[0];
        }
        if (name) fontNames[it.fontName] = name;
      });

      // 将 PDF 几何点阵物理坐标准确绑定至每个 textDiv
      if (textContent && textContent.items && textDivs.length > 0) {
        textContent.items.forEach((it, i) => {
          const div = textDivs[i];
          if (div) {
            const m = it.transform || [1, 0, 0, 1, 0, 0];
            const isRotated = Math.abs(m[1]) > 1e-3 || Math.abs(m[2]) > 1e-3 || m[0] === 0;
            div._isRotated = isRotated;
            div._pdfX = m[4];
            div._pdfY = m[5];
            div._pdfH = it.height;
            div._pdfW = it.width;
            div._pdfIdx = i;
          }
        });
      }

      // 一次性无缝装载至主视口容器（彻底告别缩放与翻页白屏闪烁！）
      dom.pdfViewerContainer.innerHTML = '';
      dom.pdfViewerContainer.appendChild(newPageWrapper);

      // 提取文献学术段落结构（字符级映射引擎）
      const pdfH = viewport.viewBox ? viewport.viewBox[3] : viewport.height / (viewport.scale || 1);
      const pdfW = viewport.viewBox ? viewport.viewBox[2] : viewport.width / (viewport.scale || 1);
      buildAcademicLayout(pageNum, textContent, textDivs, viewport, fontNames, extractPageGraphics(opList, pdfH, pdfW));

      // 绑定 PDF 点击与段落高亮双向联动事件
      bindPdfClickAlignment(textLayerDiv);

      // 渲染用户保存的划线批注
      renderPageAnnotations(pageNum, annotLayerDiv);

      // 若当前已选定高亮段落/句子，在重绘/缩放后依据最新尺寸重新渲染高光矩形并同步恢复右侧卡片高亮
      if (activeFocusPara) {
        const match = currentParagraphs.find(p => p.id === activeFocusPara.id) || currentParagraphs[0];
        if (match) {
          focusParagraphOnPdf(match, activeFocusSentIdx);
          const card = document.getElementById(`transCard_${pageNum}_${match.id}`);
          if (card) {
            let targetRow = null;
            if (activeFocusSentIdx !== undefined) {
              targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${activeFocusSentIdx}"]`);
            }
            if (!targetRow && match.sentencesEn && match.sentencesEn.length > 0) {
              targetRow = card.querySelector('.sentence-pair-row[data-sent-idx="0"]') || card.querySelector('.sentence-pair-row');
            }
            if (targetRow) {
              highlightSentenceCard(targetRow);
            }
          }
        }
      }

      if (currentRightView === 'article') {
        renderArticleFlow(pageNum, currentParagraphs);
      }

      renderedScale = currentScale;
      newPageWrapper.style.transform = 'none';

    } catch (err) {
      console.error('[Webview] Render page error:', err);
    } finally {
      isRendering = false;
      if (pendingRenderPage !== null) {
        const next = pendingRenderPage;
        pendingRenderPage = null;
        renderPage(next);
      }
    }
  }

  // ====================== 数学层：按字体族 + 几何位置确定性切分公式 ======================
  /*
   * 【为什么必须有这一层】用户原话："公式或者符号识别不准确，老是会有残渣和正文其余字体混淆在一起"。
   *
   * 根因（本机实测复现，不是猜的）：
   *   ① PDF 里**公式用的是另一套字体**——Computer Modern 数学族（CMMI/CMSY/CMR/CMEX/CMSY7…）
   *      与正文字体（NimbusRomNo9L / Times / Cambria 正文等）在文本层里是**分开的 item**；
   *      而旧实现把一行里所有 span 用空格硬拼成 `cleanText`，这个字体边界信息被彻底丢掉，
   *      于是界面/译文里就是 "…where X t − 1 = { X 1 } , Y t − 1 = { Y 1 } ," 这种残渣，
   *      而且公式和正文之间**没有空格也没有标记**，视觉上完全糊在一起。
   *   ② 上下标在 PDF 里只是"字号更小、基线更高/更低"的独立 item：`Y t − 1` 其实是 Ŷ_{t−1}。
   *      没有位置信息就只能靠正则猜（旧代码那几条 RESIDUE_*_RE），必然漏、必然误伤。
   *
   * 本层用两个**确定性信号**解决，绝对不猜：
   *   · 字体族：pdf.js 的 page.commonObjs 里能拿到**真实字体名**（已在 sw 侧验证：
   *     `CAQTEU+NimbusRomNo9L-Regu` vs `TLRFGW+CMMI10`），数学族一个正则就能认全；
   *   · 几何：每个 item 带 transform（x/y）、字号、宽度，上下标按"基线偏移 + 字号比"判定。
   *
   * 产出三样东西（都不改变原有坐标映射，划线高亮/点词跳转照旧精确）：
   *   1) mathRuns：每个数学 item 归属哪一"条"公式（同一条内可能横跨多个 item 与多行）；
   *   2) runLatex：每条公式的**规范 LaTeX**（本地确定性生成，不依赖视觉模型）；
   *   3) 正文里的公式区间：正文 item 内部也能按字符标出公式片段（见 findMathRegions）。
   */

  /**
   * 判断字体名是不是"数学字体"。
   *
   * 覆盖实测出现的族（三篇论文 + 常见 LaTeX/Word 论文）：
   *   CM 系列：CMMI（数学斜体）、CMSY（符号）、CMR（正体数字/括号）、CMEX（大符号/帽子）、CMBX（粗体数学）
   *   MS 系列：MSAM / MSBM（AMS 符号、黑板粗体 ℝ）
   *   Word/其它：CambriaMath、Latin Modern Math、STIX/XITS、Asana、TeX Gyre、数学专用 Symbol
   * 子集前缀（六位大写字母 + 加号）必须先剥掉再判，否则命中不了。
   */
  const MATH_FONT_RE = /(^|[+\-])(CM(MI|SY|R|EX|BX|SS|TT|TI|U|Sans)|MS(AM|BM)|LatinModern(M|Math)?|LMMath|STIX|XITS|CambriaMath|AsanaMath|TeXGyre(Math|Pagella|Termes|Bonum|Schola)|EulerMath|MathJax|Symbol|MTExtra|MathematicalPi)/i;

  function isMathFontName(name) {
    const n = String(name == null ? '' : name).replace(/^[A-Z]{6}\+/, '');
    if (!n) return false;
    // 排除正文里常见的"看着像数学族"的误伤候选：
    //   CMR 系列在有些出版社是正文正体（Cambria/CMS 之类不会），这里只按族名判，不按前缀猜。
    return MATH_FONT_RE.test(n);
  }

  /**
   * 【数学字体里的「正文字体」】——这是纯 LaTeX 论文（ICLR/NeurIPS/arXiv 原版）的致命坑。
   *
   * 上面 MATH_FONT_RE 为了抓住公式里 CMR 的正体数字/括号，把 `CMR` 也算成数学族；
   * 但 LaTeX 排版的原版论文**正文本身就是 CMR**（标题 CMSSBX、作者 CMSS、正文 CMR9/CMR10，
   * 连 URL 都是 CMTT）。于是整页每一个字都命中 isMathFontName：
   *   · buildPageMathModel 把整页正文都当成公式字形；
   *   · 行间公式判据 mathRatio = 1.0、proseWords = 0 → 每一行都 __blockMath；
   *   · commitParagraph 的 hasBody 永远为 false → **整篇论文变成一堆公式卡**。
   * 实测 Point2RBox-v3（ICLR 2026）第 1 页 12 段里 9 段被判成 formula，标题/摘要都在内。
   *
   * 判据只认「既是数学族、又可能当正文」的族名，真正的数学族（CMMI/CMSY/CMEX/MSAM/MSBM/
   * CambriaMath/STIX/LMMath/TeXGyre*Math）**绝不**进这里：
   *   CM 正文族：CMR（衬线）、CMSS（无衬线）、CMTT（等宽）、CMBX（粗体）、CMTI（斜体）…
   *   Latin Modern 正文族：LatinModernRoman…（`LatinModernMath` 是数学，必须排除）
   *   TeX Gyre 正文族：Pagella/Termes/Bonum/Schola/Heros/Cursor（`…Math` 同样排除）
   *
   * 【绝不能只凭族名就把它们从数学层踢掉】Word/Elsevier 的论文正文是 Times/Nimbus，
   * CMR 只出现在公式里（cycle/AOT/STM 三篇实测都是这样）；那种页面上 CMR 必须继续算数学。
   * 所以真正决定「这一页的 CMR 是正文还是公式」的是 **detectBodyMathFonts 的整页统计**。
   */
  const MATH_TEXT_FONT_RE = /(^|[+\-])(CM(R|SS|TT|BX|TI|SL|U|Sans)|LatinModern(?!Math)|TeXGyre(Pagella|Termes|Bonum|Schola|Heros|Cursor)(?!Math))/i;

  function isMathTextFontName(name) {
    const n = String(name == null ? '' : name).replace(/^[A-Z]{6}\+/, '');
    if (!n || !isMathFontName(n)) return false;
    return MATH_TEXT_FONT_RE.test(n);
  }

  /**
   * 整页统计：哪些「数学族里的正文字体」这一页真的当正文在用。
   *
   * 两个信号任一成立（在 cycle/AOT/STM 与 Point2RBox 共 4 篇真实 PDF 上校准过）：
   *   ① 该字体占本页非空白字符 ≥22% —— LaTeX 正文字体一定是绝对多数（实测 CMR10 占 67%~97%）；
   *   ② 该字体累计字母 ≥24 且至少有一个 item 含 ≥2 个英文词 —— 标题/作者/单位/URL 这类
   *      只出现一两行的字体（CMSSBX10 / CMSS12 / CMTT9 / CMR9）靠这条兜住。
   *
   * 【为什么不能只看「含不含英文词」】AOT 第 5 页的 CMMI10 里就有 `sof tmax` 这种带空格的
   * 公式片段——所以这套统计只作用于 isMathTextFontName 的族，真正的数学族不参与。
   * 【为什么门槛是 22%】AOT/cycle/STM 每页正文占 84%~93%，公式里的 CMR 只占 0.2%~2.5%，
   * 两边差了一个数量级，留足余量；即使某页公式特别多也不会误把 CMR 当正文。
   */
  function detectBodyMathFonts(items) {
    const stats = new Map();
    let totalChars = 0;
    const sizeVotes = new Map();
    (items || []).forEach(it => {
      const t = String((it && it.str) || '');
      if (!t.trim()) return;
      const chars = t.replace(/\s+/g, '').length;
      totalChars += chars;
      const size = Math.abs((it && it.transform && it.transform[3]) || (it && it.height) || 0);
      if (isMathTextFontName(it.font)) {
        const rec = stats.get(it.font) || { letters: 0, chars: 0, multiWord: 0, minSize: Infinity };
        rec.letters += (t.match(/[A-Za-z]/g) || []).length;
        rec.chars += chars;
        if ((t.match(/[A-Za-z]{2,}/g) || []).length >= 2) rec.multiWord += 1;
        if (size > 0) rec.minSize = Math.min(rec.minSize, size);
        stats.set(it.font, rec);
      }
      // 正文基准字号（按字母数加权投票）——标题/章节标题通常比正文大一档
      if (size > 0 && /[A-Za-z]/.test(t)) {
        const key = Math.round(size * 2) / 2;
        sizeVotes.set(key, (sizeVotes.get(key) || 0) + chars);
      }
    });
    let bodySize = 0;
    let bestVote = -1;
    sizeVotes.forEach((vote, size) => {
      if (vote > bestVote) {
        bestVote = vote;
        bodySize = size;
      }
    });
    const bodyFonts = new Set();
    stats.forEach((rec, font) => {
      const share = totalChars > 0 ? rec.chars / totalChars : 0;
      const typewriter = /CMTT/i.test(font);
      const isHeading = bodySize > 0 && rec.letters >= 3 && rec.minSize >= bodySize * 1.1;
      if (
        share >= 0.22 ||
        (rec.letters >= 24 && rec.multiWord >= 1) ||
        // 等宽体正文（URL/DOI/代码）：字符少但一定是正文，门槛单独放宽
        (typewriter && rec.letters >= 6 && rec.multiWord >= 1) ||
        // 比正文大一档的字体（标题 CMSSBX17、章节标题 CMSSBX12）：11 个字母也可能只是 "Conclusion"
        isHeading
      ) {
        bodyFonts.add(font);
      }
    });
    return bodyFonts;
  }

  function isCombiningMark(ch) {
    const c = ch.codePointAt(0);
    return (
      (c >= 0x0300 && c <= 0x036f) ||
      (c >= 0x20d0 && c <= 0x20ff) ||
      c === 0xfe20 ||
      c === 0xfe21 ||
      c === 0x02c6 ||
      c === 0x02dc ||
      c === 0x02c9 ||
      c === 0x00af ||
      c === 0x02d9 ||
      c === 0x00a8 ||
      c === 0x02c7
    );
  }

  /**
   * 强数学信号字符（"只要出现就一定是公式"）。
   * 判据刻意收紧：只放行**在正文散文里不可能自然出现**的符号。
   * 例如 `′`（U+2032）不放进来——它可能是 "5′" 这种表示法；`( ) [ ] / = < >` 也不放，
   * 英文正文里到处都是，放了会把整句正文变成公式。
   */
  const STRONG_MATH_CH_RE = /[\u0300-\u036f\u20d0-\u20ff\u02c6\u02dc\u02c9\u00af\u02d9\u00a8\u02c7∈∉∋⊂⊃⊆⊇∪∩∅∀∃¬∧∨⇒⇔→←↔↦∑∏∫∮∂∇√∞≈≃≅≤≥≠≡∼∝±∓×÷⋅∘⊕⊗⊙⌈⌉⌊⌋⟨⟩∥⊥∠ℏℓℜℑℝℕℤℚℂαβγδεζηθικλμνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ]/;

  /** 弱数学字符（单独出现不算公式，必须与强信号/相邻字母数字组成"式子"） */
  const WEAK_MATH_CH_RE = /[A-Za-z0-9=+\-*/^_{}[\]()<>|.,′"']/;

  /** 数学模式里需要转义的字面字符（`\` 单独处理：它是命令前缀） */
  const MATH_ESCAPE_MAP = { '{': '\\{', '}': '\\}', '$': '\\$', '&': '\\&', '#': '\\#', '%': '\\%', '~': '\\sim', '^': '\\hat{\\,}' };

  /**
   * 单个字符 → LaTeX。
   *
   * 【为什么直接按 Unicode 映射就够了】实测三篇论文（cycle/AOT/STM）的数学字体字符总共只有 74 个，
   * 全部列在 scratch/_math_chars_agg.txt 里；pdf.js 已经把 CM 字体的字符按 ToUnicode 解成了
   * Unicode（`∈`、`⊂`、`⋃`、`λ`、`̂`），所以"逐字符查表 + 上下标由几何还原"就是精确的，
   * 不需要任何启发式猜测。
   *
   * 【`√` 为什么原样透传，不映射成 `\sqrt{}`】
   * 旧映射是 `'√': '\\sqrt{\\,} '`——**被开方数永远是空的**，因为"哪个字符是被开方数"
   * 需要结构信息，逐字符查表根本拿不到。实测后果（用户真实存档 pageArchive[2][12].localMath）：
   * 第 2 页 Attention 那条式子被切成多个 run，孤立的 `√` 被当成 `Q` 的下标，
   * 生成 `Q_{\sqrt{\,}}\cdot K^{⊤}` —— **渲染成功、内容全错**：
   * 屏幕上就是一个"套在 Q 右下角、里面只有一个空根号"的怪东西。
   * 而译文卡片里 `⟦√⟧` 找不到配对的规范 LaTeX 时，会退化成裸 `√` 直接贴在中文句子里
   * （「为梯度稳定性对得分进行归一化√，即…」），同样来自这条空被开方数映射。
   * 所以这里改成**原样透传**：`√` 作为普通数学字符参与渲染，
   * KaTeX 在数学模式里能正常显示它，但**不会再伪造一个"被开方数是对的"的假象**。
   * 真要还原 `√d_k`，必须等结构层把根号与它的被开方数配成一组（见 math layer 的 run 分组），
   * 那是另一处改动，不能靠在字符表里编一个 `\,` 冒充被开方数。
   */
  function mathCharToLatex(ch) {
    if (MATH_ESCAPE_MAP[ch]) return MATH_ESCAPE_MAP[ch];
    const map = mathCharToLatex._map || (mathCharToLatex._map = {
      '−': '-', '–': '-', '—': '-', '‐': '-',
      '∈': '\\in ', '∉': '\\notin ', '∋': '\\ni ', '⊂': '\\subset ', '⊃': '\\supset ',
      '⊆': '\\subseteq ', '⊇': '\\supseteq ', '∪': '\\cup ', '⋃': '\\bigcup ', '∩': '\\cap ', '⋂': '\\bigcap ', '∅': '\\emptyset ',
      '∀': '\\forall ', '∃': '\\exists ', '¬': '\\neg ', '∧': '\\wedge ', '∨': '\\vee ',
      '⇒': '\\Rightarrow ', '⇔': '\\Leftrightarrow ', '→': '\\to ', '←': '\\leftarrow ',
      '↔': '\\leftrightarrow ', '↦': '\\mapsto ',
      '∑': '\\sum ', '∏': '\\prod ', '∫': '\\int ', '∮': '\\oint ', '∂': '\\partial ',
      '∇': '\\nabla ', '√': '√', '∞': '\\infty ', '≈': '\\approx ', '≃': '\\simeq ',
      '≅': '\\cong ', '≤': '\\leq ', '≥': '\\geq ', '≠': '\\neq ', '≡': '\\equiv ',
      '∼': '\\sim ', '∝': '\\propto ', '±': '\\pm ', '∓': '\\mp ', '×': '\\times ', '÷': '\\div ',
      '⋅': '\\cdot ', '·': '\\cdot ', '∘': '\\circ ', '⊕': '\\oplus ', '⊗': '\\otimes ',
      '⊙': '\\odot ', '⌈': '\\lceil ', '⌉': '\\rceil ', '⌊': '\\lfloor ', '⌋': '\\rfloor ',
      '⟨': '\\langle ', '⟩': '\\rangle ', '∥': '\\parallel ', '⊥': '\\perp ', '∠': '\\angle ',
      'ℝ': '\\mathbb{R}', 'ℕ': '\\mathbb{N}', 'ℤ': '\\mathbb{Z}', 'ℚ': '\\mathbb{Q}', 'ℂ': '\\mathbb{C}',
      'ℓ': '\\ell ', 'ℏ': '\\hbar ', 'ℜ': '\\Re ', 'ℑ': '\\Im ',
      'α': '\\alpha ', 'β': '\\beta ', 'γ': '\\gamma ', 'δ': '\\delta ', 'ε': '\\epsilon ',
      'ζ': '\\zeta ', 'η': '\\eta ', 'θ': '\\theta ', 'ι': '\\iota ', 'κ': '\\kappa ',
      'λ': '\\lambda ', 'μ': '\\mu ', 'ν': '\\nu ', 'ξ': '\\xi ', 'π': '\\pi ', 'ρ': '\\rho ',
      'σ': '\\sigma ', 'τ': '\\tau ', 'υ': '\\upsilon ', 'φ': '\\phi ', 'χ': '\\chi ',
      'ψ': '\\psi ', 'ω': '\\omega ', 'Γ': '\\Gamma ', 'Δ': '\\Delta ', 'Θ': '\\Theta ',
      'Λ': '\\Lambda ', 'Ξ': '\\Xi ', 'Π': '\\Pi ', 'Σ': '\\Sigma ', 'Φ': '\\Phi ',
      'Ψ': '\\Psi ', 'Ω': '\\Omega ', '′': "'", '″': "''", '‴': "'''",
      '̂': '\\hat', '̃': '\\tilde', '̄': '\\bar', '̇': '\\dot', '̈': '\\ddot', '̌': '\\check',
      'ˆ': '\\hat', '˜': '\\tilde', 'ˉ': '\\bar', '¯': '\\bar', '˙': '\\dot', '¨': '\\ddot', 'ˇ': '\\check'
    });
    if (map[ch]) return map[ch];
    // 数学字母数字（U+1D400–U+1D7FF，Cambria Math 的斜体/粗体/黑板体等）：还原成基字母
    const cp = ch.codePointAt(0);
    if (cp >= 0x1d400 && cp <= 0x1d7ff) return mathAlnumBase(cp) || ch;
    return ch;
  }

  /** 数学字母数字 block → 基字母（只做"还原"，不做样式包装：样式交给 KaTeX 的数学斜体） */
  function mathAlnumBase(cp) {
    const blocks = [
      [0x1d400, 'A', 'Z'], [0x1d41a, 'a', 'z'], [0x1d434, 'A', 'Z'], [0x1d44e, 'a', 'z'],
      [0x1d468, 'A', 'Z'], [0x1d482, 'a', 'z'], [0x1d49c, 'A', 'Z'], [0x1d4b6, 'a', 'z'],
      [0x1d4d0, 'A', 'Z'], [0x1d4ea, 'a', 'z'], [0x1d504, 'A', 'Z'], [0x1d51e, 'a', 'z'],
      [0x1d538, 'A', 'Z'], [0x1d552, 'a', 'z'], [0x1d56c, 'A', 'Z'], [0x1d586, 'a', 'z'],
      [0x1d5a0, 'A', 'Z'], [0x1d5ba, 'a', 'z'], [0x1d5d4, 'A', 'Z'], [0x1d5ee, 'a', 'z'],
      [0x1d608, 'A', 'Z'], [0x1d622, 'a', 'z'], [0x1d63c, 'A', 'Z'], [0x1d656, 'a', 'z'],
      [0x1d670, 'A', 'Z'], [0x1d68a, 'a', 'z']
    ];
    for (const [start, lo] of blocks) {
      const base = lo.codePointAt(0);
      const off = cp - start;
      if (off >= 0 && off < 26) return String.fromCodePoint(base + off);
    }
    const digits = [[0x1d7ce, '0'], [0x1d7d8, '0'], [0x1d7e2, '0'], [0x1d7ec, '0'], [0x1d7f6, '0']];
    for (const [start, zero] of digits) {
      const off = cp - start;
      if (off >= 0 && off < 10) return String.fromCodePoint(zero.codePointAt(0) + off);
    }
    return '';
  }

  /** 转义"不是数学语义"的字面字符（用于数学模式里包住的正文片段） */
  function escapeLatexLiteral(s) {
    return String(s == null ? '' : s)
      .replace(/\\/g, '\\textbackslash{}')
      .replace(/([{}%$&#_])/g, '\\$1')
      .replace(/\^/g, '\\textasciicircum{}')
      .replace(/~/g, '\\textasciitilde{}');
  }

  /**
   * 把一条**数学 item 序列**转成 LaTeX。
   *
   * 算法（全部基于确定的几何量，没有阈值玄学）：
   *   1) 按 item 的 y 分层：y 差 < 0.6pt 视为同一层（同一层 = 同一基线）；
   *   2) 主层 = 最大字号那一层（公式主体）；更小字号且基线更高的层 = 上标，
   *      基线更低且 x 落在某个基字符跨度内的层 = 下标；
   *   3) 上下标的 x 归属：取"最靠右且起点不超过该层起点"的基字符（TeX 的写法就是 ^/_ 跟在基字符后面）；
   *   4) 组合抑扬符（U+0302/0303/0304…，实测是 CMEX10 的零宽 item）不是独立字符，
   *      它是**前面那个字符的帽子**：`Ŷ` 在文本层就是 `Y` + 零宽 `̂`（x 还落在 Y 的跨度内）。
   *
   * 产出示例（cycle 第 4 页真实数据）：
   *   X,^{t-1} = \{X,_{1}\}  →  `X^{t-1}=\{X_{1}\}`
   */
  function normaliseCmexItems(itemList) {
    const arr = itemList || [];
    arr.forEach(it => {
      if (!it || !/CMEX/i.test(it.font)) return;
      if (it.str && it.str.length > 1 && it.str.endsWith('∥')) {
        const below = arr.find(
          b =>
            b &&
            b !== it &&
            /CMEX/i.test(b.font) &&
            b.str === '∥' &&
            it.y - b.y > 0.5 &&
            it.y - b.y <= 15 &&
            Math.abs(it.x + (it.width || 0) - (b.width || 3.33) - b.x) <= 3.0
        );
        if (below) {
          it.str = it.str.slice(0, -1);
          it.normStr = it.str;
          it.width = Math.max(2, (it.width || 0) - (below.width || 3.33));
          below.extTop = Math.max(below.extTop || (below.y + (below.height || below.size)), it.y + (it.height || it.size));
        }
      }
    });
    arr
      .filter(it => it && /CMEX/i.test(it.font) && it.str === '∥')
      .sort((a, b) => b.y - a.y)
      .forEach(it => {
        const below = arr.find(
          b =>
            b &&
            b !== it &&
            /CMEX/i.test(b.font) &&
            b.str === '∥' &&
            Math.abs(it.x - b.x) <= 1.5 &&
            it.y - b.y > 0.5 &&
            it.y - b.y <= 15
        );
        if (below) {
          it.isDelimiterExt = true;
          below.extTop = Math.max(
            below.extTop || (below.y + (below.height || below.size)),
            it.extTop || (it.y + (it.height || it.size))
          );
        }
      });
    arr.forEach(it => {
      if (!it || !/CMEX/i.test(it.font) || it.isDelimiterExt || !(it.width > 0) || isCombiningMark(it.str)) return;
      let minDy = 0;
      let maxDy = 0;
      let filterX = null;
      if (it.str === '∥' || it.str === '|') {
        minDy = -1.5;
        maxDy = 4.0;
        filterX = o => Math.abs(o.x - it.x) <= 40;
      } else if (/^[()[\]{}⌈⌉⌊⌋⟨⟩]+$/.test(it.str)) {
        minDy = 7.5;
        maxDy = 15.0;
        const isOpen = /^[([{⌈⌊⟨]/.test(it.str);
        filterX = o => (isOpen ? o.x >= it.x - 2 && o.x <= it.x + 45 : o.x <= it.x + 2 && o.x >= it.x - 45);
      }
      if (!filterX) return;
      const cands = arr.filter(
        o =>
          o &&
          o !== it &&
          o.math !== false &&
          !/CMEX/i.test(o.font) &&
          o.width > 0 &&
          o.size >= it.size * 0.9 &&
          filterX(o) &&
          it.y - o.y >= minDy &&
          it.y - o.y <= maxDy
      );
      if (!cands.length) return;
      const votes = new Map();
      cands.forEach(o => {
        const ky = Math.round(o.y * 10) / 10;
        const rec = votes.get(ky) || { y: o.y, n: 0, minDx: Infinity };
        rec.n++;
        rec.minDx = Math.min(rec.minDx, Math.abs(o.x - it.x));
        votes.set(ky, rec);
      });
      let best = null;
      votes.forEach(v => {
        if (!best || v.n > best.n || (v.n === best.n && v.minDx < best.minDx)) best = v;
      });
      if (best) {
        const oldY = it.y;
        it.extTop = Math.max(it.extTop || 0, it.y + (it.height || it.size));
        it.y = best.y;
        it.normY = best.y;
        // 高定界符（如双竖线范数 ∥...∥^2、大括号 (...)_T）右上角的上标或右下角的下标，
        // TeX 会排在定界符顶端/底端附近（偏离主基线 6~9pt），容易串入相邻行。
        // 将其基线同步拉回当前公式行的标准上下标高度（best.y + 3.6pt / best.y - 2.5pt）。
        const delimRight = it.x + (it.width || 3.33);
        arr.forEach(s => {
          if (
            !s ||
            s === it ||
            s.isDelimiterExt ||
            !(s.size < it.size * 0.9) ||
            s.x < it.x - 0.5 ||
            s.x > delimRight + 3.0
          ) {
            return;
          }
          if (s.y - best.y >= 5.5 && s.y - best.y <= 10.5) {
            s.extTop = Math.max(s.extTop || 0, s.y + (s.height || s.size));
            s.y = best.y + 3.6;
            s.normY = best.y + 3.6;
          } else if (best.y - s.y >= 5.0 && best.y - s.y <= 9.5) {
            s.y = best.y - 2.5;
            s.normY = best.y - 2.5;
          }
        });
      }
    });
  }

  function mathItemsToLatex(items) {
    const rawList = (items || [])
      .filter(it => it && typeof it.str === 'string')
      .map(it => {
        const m = it.transform || [1, 0, 0, 1, 0, 0];
        const size = Math.abs(m[3]) || Math.abs(m[0]) || it.height || 0;
        return {
          str: it.str,
          x: m[4],
          y: m[5],
          size,
          width: it.width || 0,
          font: String(it.font || ''),
          isSpace: /^\s+$/.test(it.str),
          isAccent: it.str.length === 1 && isCombiningMark(it.str)
        };
      })
      .filter(it => it.size > 0 && !it.isSpace);
    normaliseCmexItems(rawList);
    const list = rawList.filter(it => !it.isDelimiterExt);
    if (list.length === 0) return '';

    /*
     * ① 主行 = **字号最大那一层里基线最高的一行**。
     *    理由：pdf.js 把一条式子的基字符与上下标给成不同的字号（`X`=9.96 / `t`=6.97），
     *    而同一基线上的 `{`(CMSY10) 与 `X`(CMMI10) 字号一致——所以"最大字号"就是主行字号。
     * ② 其余 item 全部是上下标候选：按 x 就近挂到某个基字符上，
     *    y 高于基线 → 上标（`^`），低于基线 → 下标（`_`），组合抑扬符 → 该基字符的帽子。
     * ③ 上下标内部递归同一套逻辑（`X^{t-1}`、`Y_{i}^{2}` 都对）。
     */
    const maxSize = Math.max(...list.map(i => i.size));
    /*
     * 【质量闸门】只有标点/帽子的片段不配当公式——它送到卡片上只是"一个孤零零的等号"
     * 或"一个孤零零的帽子"（用户看到的"公式识别不准、只剩残渣"就是这种）。
     * 判据：① 至少一个字母/数字/希腊字母；或 ② 至少两个"真符号"；或
     *      ③ 本身就是**独立可读的数学记号**（`∑`、`∫`、`∞`、`∀`… 单独出现也是有实义的算子/常量，
     *         实测 AOT 第 6 页就有孤立的 `∑`——它必须留下）。
     * 这样 `X`、`1`、`∑`、`λ`、`∈` 都保留，`=`、`{`、`̂` 单独出现时被丢掉。
     */
    const symbolCount = list.filter(i => /[=+\-*/^_{}[\]()<>|∈∉⊂⊃∪∩∑∏∫∂∇√≈≤≥≠×÷⋅]/.test(i.str)).length;
    const hasCore = list.some(i => /[A-Za-z0-9\u0370-\u03ff]/.test(i.str));
    const standaloneMeaningful = list.length === 1 && /^[∑∏∫∮∂∇√∞∀∃∅∈∉⊂⊃∪∩⋃⋂±×÷≈≤≥≠≡]/.test(list[0].str);
    if (!hasCore && symbolCount < 2 && !standaloneMeaningful) return '';
    /*
     * 【编码不可信的片段必须整条丢掉，绝不能"看着像公式就渲染出来"】
     *
     * 实测 STM.pdf 第 4 页：字体 `CambriaMath` 的 ToUnicode 映射是坏的，
     * `H×W×C` 被解成 `H×$×%`（`W`→`$`、`C`→`%`），`𝒗^Q` 被解成 `+^*`——
     * **PyMuPDF 读出同样的乱码**，说明坏在 PDF 自带的 ToUnicode 表里，任何提取器都拿不到真字母。
     * 这种式子渲染出来"看着挺像公式、内容全错"，比不显示危险得多（用户无从察觉）。
     * 判据（都在实测样本上验证过，不会误伤正常式子）：
     *   ① 出现 `%` 或 `$`——数学排版里几乎没有合法用法；
     *   ② 出现 `+*`、`)*`、`(*` 这种"算子紧跟上标符"的组合——正常式子不会是这种形态。
     */
    if (list.some(i => /[%$]/.test(i.str)) || /\+\*|\)\*|\(\*|\*\^/.test(list.map(i => i.str).join(''))) return '';
    /*
     * 撇号（`′` U+2032 / `″` / `‴`）**不是独立字符，也不是上下标**，它是"上一层的撇"。
     *
     * 【为什么必须在分层之前先折叠】实测 AOT 第 5 页的 `V′ = AttID(…)`：撇是 CMSY7 的小号 item
     * （字号 6.97 < 主体 9.96），因此它**既不在主行层、又被判成上下标候选**，
     * 结果后面那个真正的下标（`_{V=AttID(...)}`）挂到了这个撇身上，
     * 转出 `'_{V=AttID(...)}` 这种鬼式子——KaTeX 照样渲染，肉眼极难发现（最危险的一类错）。
     * 先把它折进左边最近的基字形，后面所有逻辑（分层/上下标/成组）都不必再特殊照顾它。
     */
    {
      let lastOne = null;
      const folded = [];
      list.slice().sort((a, b) => a.x - b.x || b.y - a.y).forEach(it => {
        if (/^[′″‴']+$/.test(String(it.str)) && lastOne) {
          lastOne.str += it.str;
          return;
        }
        folded.push(it);
        lastOne = it;
      });
      list.length = 0;
      folded.forEach(it => list.push(it));
    }
    const maxSize2 = Math.max(...list.map(i => i.size));

    /*
     * 帽子（零宽组合抑扬符）**永远不是主行字形**：它字号与主体一样大（CMEX10 也是 10pt），
     * 只有"宽度为 0"能把它认出来。若把它算进主行，主行基线会被顶到帽子的高度，
     * 转出来就是 `\hat_{Xt}` 这种既非法又难看的式子（实测）。
     */
    const isAccentItem = i => i.isAccent || (i.width <= 0 && isCombiningMark(i.str));
    const mainItems = list.filter(i => i.size >= maxSize2 * 0.92 && !isAccentItem(i));
    /*
     * 主行基线 = "同一字号里**字形最多**的那一行"，平手时取最高的那一行。
     *
     * 【为什么不能取 max(y)】一条式子可能同时含两个主级基线：实测 AOT 第 5 页的
     * `D ∈ R^{M×C}` 里，`D∈R` 在 y=562.69、指数 `M×C` 也是主级字号但基线更高（y=566.31）。
     * 早先取 max(y) 会把主行定到指数那一行，于是 `D∈R` 被当"上标"，
     * 转出主语倒置的 `M_{D\in R}\times C`（KaTeX 还照样渲染，肉眼很容易忽略）。
     * 按"字形数最多的行"取：`D∈R`（3 个）赢过 `M×C`（3 个？实为 2 个），
     * 而 `{X_{t-1}=\{X_1\}}` 这种全在同一行的式子也自然定对。
     */
    const mainY = (() => {
      const votes = new Map();
      mainItems.forEach(it => {
        const key = Math.round(it.y * 10) / 10;
        const rec = votes.get(key) || { y: key, n: 0 };
        rec.n++;
        votes.set(key, rec);
      });
      let best = null;
      votes.forEach(v => {
        // 平手时取**更低**的那一行：数学排版里主行在下面、上标在上面（取高会把上标当主行）
        if (!best || v.n > best.n || (v.n === best.n && v.y < best.y)) best = v;
      });
      return best ? best.y : (mainItems[0] ? mainItems[0].y : 0);
    })();
    /*
     * 基字符 = 主行上的字形 **+ 与主行同字号但位于同一条式子里的相邻上层/下层主级字形**。
     * 这里只取同一基线；`M×C` 那种"主级字号但基线更高"的字形留给 scriptItems，
     * 由 emit 决定它挂在哪个基字符上（结果是 `R^{M\times C}`，语义正确）。
     */
    const baseItems = mainItems.filter(i => Math.abs(i.y - mainY) <= 0.6).sort((a, b) => a.x - b.x);
    const baseSet = new Set(baseItems);
    const scriptItems = list.filter(it => !baseSet.has(it));

    const emit = (baseRow, allItems, depth) => {
      if (!baseRow.length || depth > 3) return '';
      // 统一到"以本层主行基线为 0"的局部坐标：递归下去的 sub/sup 也一样，判据不必改写
      const originX = Math.min(...baseRow.map(i => i.x));
      const originY = Math.max(...baseRow.map(i => i.y));      const chars = [];
      baseRow.slice().sort((a, b) => a.x - b.x).forEach(it => {
        const prev = chars[chars.length - 1];
        /*
         * 撇号（`′` U+2032 / `″` / `‴`）**不是独立字符**，它是"上一层的撇"：
         * 实测 AOT 第 5 页 `V′ = …` 的撇（CMSY7 小号 item）被排进主行后自己成了一个字符簇，
         * 随后真正的下标又挂到它身上，转出 `'_{V=AttID(...)}` 这种鬼式子。
         * 正确做法：直接并进**左边那个基字符**（TeX 里 `V'` 就是 `V^{\prime}`）。
         */
        if (/^[′″‴']+$/.test(String(it.str)) && prev) {
          prev.str += it.str;
          prev.xEnd = Math.max(prev.xEnd, it.x + Math.max(it.width, 0.6) - originX);
          return;
        }
        if (
          prev &&
          it.x - prev.xEnd <= 1.6 &&
          !/[()[\]{}⌈⌉⌊⌋⟨⟩∥|=+\-−<>≤≥≈≠∈⊂⊆∪∩×÷⋅,;:]/.test(prev.str) &&
          !/[()[\]{}⌈⌉⌊⌋⟨⟩∥|=+\-−<>≤≥≈≠∈⊂⊆∪∩×÷⋅,;:]/.test(it.str)
        ) {
          prev.str += it.str;
          prev.xEnd = Math.max(prev.xEnd, it.x + Math.max(it.width, 0.6) - originX);
          return;
        }
        chars.push({
          str: it.str,
          x: it.x - originX,
          xEnd: it.x + Math.max(it.width, 0.6) - originX,
          accent: null,
          preSup: [],
          preSub: [],
          sup: [],
          sub: []
        });
      });
      if (chars.length === 0) return '';
      // 没挂到基字符上的抑扬符：它前面（左）最近的字符就是它的基字符
      const orphans = [];
      allItems
        .filter(it => !baseRow.includes(it))
        .map(it => ({ ...it, lx: it.x - originX, ly: it.y - originY }))
        .sort((a, b) => a.lx - b.lx || b.ly - a.ly)
        .forEach(it => {
          /*
           * 找宿主：取 **x 最靠右且不越过 it** 的那个基字符。
           *
           * 【踩过的坑】兜底绝不能写成"取最后一个基字符"：实测 AOT 第 5 页的 `V′ = AttID(…)`，
           * 撇 `′`（x 比 `V` 大 7.6pt）会越过 `=`（x 大 10.7pt）匹配不上，于是落到数组**末尾**，
           * 挂到最后那个逗号上，转出 `'_{V=AttID(...)}` 这种鬼式子。
           * 正确兜底：取"起点不超过 it 的那些基字符里最靠右的一个"。
           */
          let host = null;
          let hostIdx = -1;
          let bestX = -Infinity;
          for (let i = 0; i < chars.length; i++) {
            if (chars[i].x <= it.lx + 0.9 && chars[i].x > bestX) {
              bestX = chars[i].x;
              host = chars[i];
              hostIdx = i;
            }
          }
          if (!host && chars.length > 0 && !it.isAccent && !/^[′″‴']+$/.test(String(it.str))) {
            const first = chars[0];
            if (it.ly > 0.6) first.preSup.push(it);
            else first.preSub.push(it);
            return;
          }
          if (!host) { host = chars[0]; hostIdx = 0; }
          if (!host) { orphans.push(it); return; }
          if (it.isAccent) { host.accent = mathCharToLatex(it.str); return; }
          /*
           * 撇号（`′` U+2032 / `″` / `‴`）**不是下标**，它是"上一层的撇"：
           * 实测 AOT 第 5 页的 `V′ = …` 里，撇是 CMSY7 的小号 item（基线比主体高 4.1pt、
           * 字号更小），早先被当成下标。正确做法：直接追加到**左边那个基字符**上
           * （TeX 里 `V'` 就是 `V^{\prime}`）。
           */
          if (/^[′″‴']+$/.test(String(it.str))) { host.str += it.str; return; }
          // 前置上下标（如 `∥ {}^{V_i}\hat{z}`、`- {}^{V_k}\hat{x}`、`(...)^{-1} {}^{V_k}\hat{P}`）
          const isOpenNorm =
            host.str === '∥' &&
            (hostIdx === 0 || /[+\-−=<>≤≥≈≠∈⊂⊆∪∩×÷⋅,;:(\[{⌈⌊⟨]$/.test(chars[hostIdx - 1].str));
          const isAfterClosedSup =
            /[)\]}⌉⌋⟩]$/.test(host.str) &&
            host.sup.length > 0 &&
            it.lx - host.xEnd >= 8.0;
          const nextHost = hostIdx >= 0 && hostIdx + 1 < chars.length ? chars[hostIdx + 1] : null;
          if (
            nextHost &&
            /^[A-Za-z\u0370-\u03ff]/.test(nextHost.str) &&
            nextHost.x - it.lx <= 12 &&
            (/[+\-−=<>≤≥≈≠∈⊂⊆∪∩×÷⋅,;:(\[{⌈⌊⟨]$/.test(host.str) ||
              isOpenNorm ||
              isAfterClosedSup ||
              nextHost.preSup.length > 0 ||
              nextHost.preSub.length > 0)
          ) {
            if (it.ly > 0.6) nextHost.preSup.push(it);
            else nextHost.preSub.push(it);
            return;
          }
          if (it.ly > 0.6) host.sup.push(it);
          else if (it.ly < -0.6) host.sub.push(it);
          else host.sub.push(it);
        });

      const emitGroup = (grp, d) => {
        if (!grp || !grp.length) return '';
        if (grp.length > 1) {
          const maxS = Math.max(...grp.map(i => i.size));
          const minS = Math.min(...grp.map(i => i.size));
          if (minS < maxS * 0.88) {
            const subMain = grp.filter(i => i.size >= maxS * 0.92 && !isAccentItem(i));
            if (subMain.length > 0 && subMain.length < grp.length) {
              return emit(subMain, grp, d);
            }
          }
          const maxY = Math.max(...grp.map(i => i.y));
          const minY = Math.min(...grp.map(i => i.y));
          if (maxY - minY >= 0.95) {
            const subMain = grp.filter(i => i.size >= maxS * 0.92 && !isAccentItem(i) && Math.abs(i.y - maxY) <= 0.55);
            if (subMain.length > 0 && subMain.length < grp.length) {
              return emit(subMain, grp, d);
            }
          }
        }
        return emit(grp, grp, d);
      };

      let out = '';
      chars.forEach(c => {
        let s = String(c.str).split('').map(mathCharToLatex).join('');
        if (c.accent) {
          if (c.str.length > 1) {
            const head = String(c.str.slice(0, -1)).split('').map(mathCharToLatex).join('');
            const tail = mathCharToLatex(c.str.slice(-1));
            s = `${head}${c.accent}{${tail}}`;
          } else {
            s = `${c.accent}{${s}}`;
          }
        }
        if (c.sub.length) s += `_{${emitGroup(c.sub, depth + 1)}}`;
        if (c.sup.length) s += `^{${emitGroup(c.sup, depth + 1)}}`;
        let pre = '';
        if (c.preSub && c.preSub.length) pre += `_{${emitGroup(c.preSub, depth + 1)}}`;
        if (c.preSup && c.preSup.length) pre += `^{${emitGroup(c.preSup, depth + 1)}}`;
        if (pre) s = `{}${pre}${s}`;
        /*
         * 【空白规范化】数学模式里空格对排版毫无影响，但会破坏"函数名/命令"的语义：
         *   · `max (` / `log (1 −` —— TeX 里 `\max` 与 `\log` 才是算子，`max` 只是三个斜体字母，
         *     而 `max (` 的多余空格会让它在界面上显得像"三个变量"；
         *   · `1.3 \times 480p` —— `\times` 吃到前一个空格没影响，但 `\theta ̂` 这种
         *     "命令 + 组合符"在 KaTeX 里可能把空格也带进 accent 的参数。
         * 规则：只在**数学符号（非字母数字、非反斜杠）**前删空格，字母前保留
         * （`\gamma \sum` 必须留着，否则 `\gamma\sum` 在某些宏下会粘连出错）。
         */
        out += s;
      });
      if (orphans.length && depth === 0) {
        // 极端兜底：连一个基字符都没有（只有孤立的抑扬符），不吞掉
        out = orphans.map(o => mathCharToLatex(o.str)).join('') + out;
      }
      return out;
    };

    /*
     * 收尾空白规范化（逐条都有实测原因）：
     *   ① 折叠多空格；
     *   ② 删掉数学符号前的空格（`max (` → `max(`、`1.3 \times` → `1.3\times`），
     *      字母前的空格保留（`\gamma \sum` 要分开）；
     *   ③ 删掉紧跟花括号/方括号后的空格；
     *   ④ 花括号/方括号后的空格也删（`{ X` → `{X`）。
     */
    return emit(baseItems, list, 0)
      .replace(/\s+/g, ' ')
      .replace(/([{(])\s+/g, '$1')
      /*
       * 空白规范化：数学模式里空格对排版毫无影响，而 PDF 文本层里的空格常常是"字体切换残留"——
       * 实测 AOT 第 5 页文本层把 `THW` 抽成 `T HW`，于是转出 `^{T HW\times N}`。
       * 规则：只删"紧邻命令或结构符（`\` / `_` / `^` / `{` / `}`）"的空格；
       * 字母数字之间的空格保留（`T H W` 这种真·分量写法不动它）。
       */
      .replace(/\s+(?=[_^{}\\]|\\[A-Za-z])/g, '')
      // 标点前的空格：文本层常在 `,` `;` `)` 前留一个空档（`C/8 ,`），数学里不需要
      .replace(/\s+(?=[,;)\]])/g, '')
      .trim();
  }
  /**
   * 上下标里的一串 item 文本 → LaTeX。
   * 上下标里也可能再带上标（实测 cycle 第 4 页 `X^{t-1}` 的 `-1` 是同层的），
   * 所以这里**递归**用同一个转换器；但简单的纯文本序列直接查表，避免无谓的递归开销。
   */
  function chainToLatex(str) {
    const s = String(str == null ? '' : str);
    if (!s) return '';
    // 单层（无换层结构）时的快路径：逐字符查表 + 归一化 ASCII 连字符
    if (!/[\u0300-\u036f]/.test(s) && s.length <= 40) {
      return s.split('').map(mathCharToLatex).join('').replace(/\s+/g, ' ').trim();
    }
    return s.split('').map(mathCharToLatex).join('').replace(/\s+/g, ' ').trim();
  }

  /**
   * 英文里的常见虚词/动词（全小写）。findMathRegions 用它判定"空格另一边是不是散文"。
   */
  const PROSE_WORD_RE = /^(?:a|an|and|are|as|at|be|but|by|can|do|for|from|had|has|have|he|her|his|if|in|into|is|it|its|may|more|most|no|not|of|on|or|our|out|she|so|such|than|that|the|their|them|then|there|these|they|this|those|to|up|us|use|used|was|we|were|what|when|which|who|will|with|would|you|your)$/;

  /**
   * 空白处"该不该继续扩"的判据（findMathRegions 用）。
   *
   * 本质：区分**散文里的空格**与**公式内部的空格**。可以跨空格连起来的是：
   *   · 含数字的记号（`10`、`H2`）；
   *   · 含大写的变量名/缩写（`HW`）；
   *   · **单字符 token，但它必须与符号相邻**——`Y ∈ {0,1}` 里的 Y 要留下，
   *     而 `T HW` 里的 T/HW 靠"另一侧是另一个公式 token"也算数。
   * 全小写多字母（`and`、`the`、`where`、`mask`）= 普通英文词，扩到它就停。
   */
  function mathContinuesAcrossSpace(word, other) {
    if (!word) return false;
    const wordKind = /[0-9]/.test(word) || /[A-Z]/.test(word) ? 'formula' : (word.length > 1 ? 'prose' : 'letter');
    const otherKind = !other ? 'none'
      : other.kind === 'sym' ? 'sym'
        : (/[0-9]/.test(other.text) || /[A-Z]/.test(other.text)) ? 'formula' : 'prose';
    if (wordKind === 'prose') return false;
    if (wordKind === 'formula') return true;
    // 单字符 token：仅当相邻的是符号或另一个公式 token 时才算公式的一部分
    return otherKind === 'sym' || otherKind === 'formula';
  }

  /**
   * 正文 item 内部的公式区间（同一个 span 里混排时用）。
   *
   * 算法（**分词 → 找核 → 扩边界 → 剪边缘**，每步只有一条判据）：
   *   ① 文本切成三类 token：字母数字连续段（`where`/`Y`/`10`）、空白段、其它符号段（`∈{`/`×`/`=`）；
   *   ② 含强数学符号的 token 就是**核**（∈ × √ ∑ 希腊字母 组合抑扬符…）。
   *      纯字母数字 token 永远不是核——这是"不把正文吞进公式"的根本保证；
   *   ③ 从核向两侧扩：紧邻的 token 一律吸收；跨一格空白时按 `mathContinuesAcrossSpace`
   *      决定（`T HW × N` 要连起来，`{0,1} and the mask` 必须在 `and` 前停下）；
   *   ④ 剪边缘：两端"独立的单字母"（两侧都是空白/边界）与"紧贴的散文词"都剪掉。
   *
   * 返回 [{start,end,latex}]（end 不含）。
   */
  function findMathRegions(text, opts) {
    const src = String(text == null ? '' : text);
    const runs = [];
    // ① 分词
    const tokens = [];
    {
      let i = 0;
      while (i < src.length) {
        let j = i;
        if (/\s/.test(src[i])) {
          while (j < src.length && /\s/.test(src[j])) j++;
          tokens.push({ kind: 'space', text: src.slice(i, j), start: i, end: j });
        } else if (/[A-Za-z0-9]/.test(src[i])) {
          while (j < src.length && /[A-Za-z0-9]/.test(src[j])) j++;
          tokens.push({ kind: 'word', text: src.slice(i, j), start: i, end: j });
        } else {
          while (j < src.length && !/[\sA-Za-z0-9]/.test(src[j])) j++;
          tokens.push({ kind: 'sym', text: src.slice(i, j), start: i, end: j });
        }
        i = j;
      }
    }
    const isMathToken = t => t.kind === 'sym' || t.kind === 'word';
    /** 单字母"独立"吗（两侧都是空白/边界） */
    const isolatedLetter = (t, idx) => {
      if (t.kind !== 'word' || t.text.length !== 1) return false;
      const soft = x => !x || x.kind === 'space';
      return soft(tokens[idx - 1]) && soft(tokens[idx + 1]);
    };
    tokens.forEach((seed, idx) => {
      if (seed.kind !== 'sym' || !STRONG_MATH_CH_RE.test(seed.text)) return;
      let lo = idx;
      let hi = idx;
      for (;;) {
        const prev = tokens[lo - 1];
        if (!prev) break;
        if (prev.kind === 'space') {
          const before = tokens[lo - 2];
          if (!before || !isMathToken(before)) break;
          if (before.kind === 'word' && !mathContinuesAcrossSpace(before.text, tokens[lo])) break;
          lo -= 2;
          continue;
        }
        if (!isMathToken(prev)) break;
        lo--;
      }
      for (;;) {
        const next = tokens[hi + 1];
        if (!next) break;
        if (next.kind === 'space') {
          const after = tokens[hi + 2];
          if (!after || !isMathToken(after)) break;
          if (after.kind === 'word' && !mathContinuesAcrossSpace(after.text, tokens[hi])) break;
          hi += 2;
          continue;
        }
        if (!isMathToken(next)) break;
        hi++;
      }
      while (lo <= hi && isolatedLetter(tokens[lo], lo)) lo++;
      while (hi >= lo && isolatedLetter(tokens[hi], hi)) hi--;
      if (lo > hi) return;
      let a = tokens[lo].start;
      let b = tokens[hi].end;
      const trimPunct = () => {
        while (a < b && /[\s.,;:]/.test(src[a])) a++;
        while (b > a && /[\s.,;:]/.test(src[b - 1])) b--;
      };
      trimPunct();
      // 剪掉两端**紧贴的散文词**（`where Y ∈ …` 里的 where）。判据：词边界 + 全小写 + ≥2 字母，
      // 含大写的变量名（`HW`）与单字母（`Y`）都不会被剪。
      for (;;) {
        const m = /^[a-z]{2,}\b/.exec(src.slice(a, b));
        if (!m || a + m[0].length >= b) break;
        a += m[0].length;
        trimPunct();
      }
      for (;;) {
        const m = /\b[a-z]{2,}$/.exec(src.slice(a, b));
        if (!m || b - m[0].length <= a) break;
        b -= m[0].length;
        trimPunct();
      }
      const seg = src.slice(a, b);
      if (!seg || (!/[A-Za-z0-9\u0370-\u03ff]/.test(seg) && !(opts && opts.allowBareSymbol))) return;
      /*
       * 【编码损坏的片段要在这里也拦一次】实测 STM.pdf 第 4 页的 CambriaMath 的 ToUnicode 是坏的，
       * `H×W×C` 被解成 `H×$×%`。这段文本常常**混在正文 span 里**（不是独立的数学 item），
       * 走的是本函数（findMathRegions）而不是 mathItemsToLatex，所以质量闸门必须在这里也有一份，
       * 否则界面上会渲染出 `H\times \$\times \%` 这种"看着像公式、内容全错"的东西。
       */
      if (/[%$]/.test(seg) || /\+\*|\)\*|\(\*/.test(seg)) return;
      runs.push({ start: a, end: b, text: seg });
    });
    // 合并相邻/重叠区间
    const merged = [];
    runs.forEach(r => {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
      else merged.push({ ...r });
    });
    return merged.map(r => ({
      start: r.start,
      end: r.end,
      latex: chainToLatex(src.slice(r.start, r.end).replace(/\s+/g, ' ').trim())
    }));
  }

  /**
   * 整页的"逐 item 数学归属"模型。
   *
   * 输入：pageTextItems（pdf.js 的 item，带 transform/width/str）、
   *      fontNameOf(key)（把 item.fontName 解析成真实字体名的函数）、
   *      fallbackSize（拿不到字号时的兜底，一般是 10）。
   *
   * 输出：{ items, runs, byIndex }，其中
   *   · byIndex[itemIdx] = { math, latex, runId, font }；
   *   · runs = [{ id, items, latex, box }]（按阅读顺序，上→下、左→右）。
   *
   * 【成组判据 · 四条，全是确定性的几何关系】
   *   A) 同基线的紧邻字形：`|Δy| ≤ vGap`、两侧相邻（间隙 |gap| ≤ hGap）、且字形含字母/数字。
   *      一条式子的字形间隙都 ≤0.15pt，必然粘住；而 `=` 两侧 4pt 的排版间距不会误粘，
   *      逗号因此自然成为**公式边界**（这正是"公式与正文不再糊在一起"的关键）。
   *   B) 上下标：x 与宿主跨度重叠 `≥ max(2pt, 0.25×自身宽)`，垂直偏移 ≤ `vAllow`。
   *   C) 帽子（零宽组合抑扬符）：x 落在宿主跨度内，或贴住右边缘。
   *   D) 相邻组按"正常词距"（`0.45×字号`）在**同一基线段**内合并——
   *      `X^{t-1}` 与 `={X_1}` 之间那 4pt 是 TeX 在 `=` 两侧加的间距，属于同一条式子。
   *
   * 【实测踩过的坑，全部写进注释，别再犯】
   *   · 不能按"同 y 行"分组：上下标的 y 与主体差 1.5~7.5pt，会被拆成 `t-1` 这种半条式子。
   *   · 不能只判"右边相邻"：`X` 与下标 `t` 的间隙恰好是 0，会被判成不相邻，然后 t 被 `=` 粘走。
   *   · 不能按行带（band）分组并在加入时生长半径：整页会被并成一个带、所有公式糊成一条。
   *   · 合并"同一行"必须按**基线分桶**，不能只按 x 排序：不同行的公式会被 x 交错排到一起。
   *   · 零宽的帽子**绝不能抬高组的 baseY**（它与主体同字号），否则下一行的字会被判成下标。
   */
  function buildPageMathModel(pageItems, fontNameOf, fallbackSize) {
    const items = (pageItems || []).map((it, idx) => {
      const m = it.transform || [1, 0, 0, 1, 0, 0];
      const size = Math.abs(m[3]) || Math.abs(m[0]) || fallbackSize || 10;
      const font = fontNameOf ? fontNameOf(it.fontName) : it.fontName;
      return {
        idx,
        str: typeof it.str === 'string' ? it.str : '',
        x: m[4],
        y: m[5],
        size,
        width: it.width || 0,
        height: Math.abs(it.height) || 0,
        font,
        math: !/^\s*$/.test(it.str || '') && isMathFontName(font)
      };
    });

    normaliseCmexItems(items);

    /*
     * 这一页里哪些「数学族」其实是正文字体（纯 LaTeX 论文的 CMR/CMSS/CMTT…）：
     * 它们不再作为公式种子；只有被式子夹住/紧贴的字形才会在下面被"吸收"回公式。
     */
    const bodyMathFonts = detectBodyMathFonts(items);

    const vGap = Math.max(1.2, (fallbackSize || 10) * 0.18);
    const hGap = 1.6;
    const visible = items.filter(
      it => it.str && it.str.trim() && it.math && !it.isDelimiterExt && !bodyMathFonts.has(it.font)
    );
    const byIndex = {};
    /** box -> 它所在的组（下标）；用于"找与 b 真正重叠的那个字形所在的组" */
    const boxGroup = new Map();

    /*
     * 字形的**实际推进宽度**（用于一切"间隙/重叠"判据）。
     *
     * 【为什么不能直接用 item.width】pdf.js 给的是"这一串字形的推进量，**含前导空白**"：
     * 实测 AOT 第 5 页的 `T HW`（CMMI7，w=20.33）前面有个多余空格，减去约 1 个空格宽后是 19.26，
     * 于是 `R`(右边缘 374.43) 与 `T`(起点 374.44) 本应"贴着"（间隙 0.01pt），
     * 用 20.33 算出来却是 1.08pt 的间隙——虽然还落在容差内，但同类情况一旦再大一点，
     * 上下标就会掉队成独立式子（`T HW` 与 `× N` 被拆开就是这么来的）。
     * 这里按"字号 × 0.5 × 前导空格数"估掉空白，宁可略保守也不要虚高。
     */
    const advanceOf = it => {
      const m = /^\s+/.exec(it.str);
      if (!m) return it.width || 0;
      return Math.max(0, (it.width || 0) - m[0].length * it.size * 0.5);
    };

    /** 一个 box 的左右边界（用实际推进宽度，避免空白造成的假间隙） */
    const boxLeft = b => b.x;
    const boxRight = b => b.x + advanceOf(b);

    const groups = [];
    visible
      .slice()
      .sort((a, b) => a.x - b.x || b.y - a.y)
      .forEach(b => {
        /*
         * 找与 b 横向真正重叠的**最靠右的字形**，把它的组当宿主。
         * 【为什么不能只看"组的整体 xEnd"】实测 `X^{t-1}`：`t` 与 `−1` 都归属 X 那一组，
         * 但 `−` 与 X 本身相距 10pt、只与 `t` 重叠——按组判重叠会算出 0，`−1` 就掉队，
         * 于是把 `X^{t-1}` 拆成 `X_{t}` + `-1`（实测）。按字形判才对。
         */
        /*
         * 选宿主：取"最近几个组里、与自己横向相邻 且 垂直上说得通"的**组内主行字形**当锚点，
         * 用锚点所在的组当宿主。
         *
         * 【为什么要按"字形"选锚点，而不是按"组的边界"】
         * 组一旦合并，边界会把上下标也算进去：`X` 与下标 `t` 合并后组跨度是 [383.2, 393.3]，
         * 于是 `−1` 与这个跨度的重叠算出来是 0（它只与 `t` 重叠），条件判不过就被拆出去
         * （实测：`X^{t-1}` 变成 `X_{t}` + `-1`）。按字形判重叠才是对的。
         *
         * 【为什么还要垂直条件】整页字形是按 x 排序处理的，别的行的组会插到中间：
         * 实测 `X`(x=383) 与 `t`(x=390.3) 之间夹着 235.6 那一行的 `γ`(x=386.9)，
         * 只按横向相邻会把 `t` 挂到 `γ` 上。
         */
        let host = null;
        let anchor = null;
        /*
         * 回扫窗口取 12：一条式子的字形在整页 x 序里可能被前面几行（同一段里更靠左的公式）
         * 插进十来个组，6 个不够用（实测 `X^{t-1}` 的 `−1` 就因为窗口太短找不到 `X` 那一组，
         * 被拆成独立的 `-1`）。窗口再大也没意义——垂直条件会把别的行挡掉。
         */
        for (let i = groups.length - 1; i >= 0 && i >= groups.length - 30; i--) {
          const g = groups[i];
          const rowMid = g.baseY - 0.5;
          const allow = Math.max(1.6, g.baseSize * 0.85 + 1.2);
          if (Math.abs(b.y - rowMid) > allow) continue;
          const isPreScriptAnchor =
            g.baseSize <= b.size * 0.92 && g.baseY - b.y > 0.5 && g.baseY - b.y <= b.size * 0.65;
          let best = null;
          let bestRight = -Infinity;
          g.items.forEach(o => {
            const isSubAnchor = b.size <= g.baseSize * 0.92 && Math.abs(b.y - o.y) <= 2.5;
            const isScriptAnchor =
              b.size <= g.baseSize * 0.92 &&
              o.size <= g.baseSize * 0.92 &&
              Math.abs(b.y - rowMid) <= allow;
            if (o.y < rowMid && !isSubAnchor && !isPreScriptAnchor && !isScriptAnchor) return; // 只认主行字形（或同层级下标/前置上标锚点/角标相邻锚点）
            const ov = Math.min(boxRight(b), boxRight(o)) - Math.max(boxLeft(b), boxLeft(o));
            const gap = ov > 0 ? 0 : Math.min(Math.abs(boxLeft(b) - boxRight(o)), Math.abs(boxLeft(o) - boxRight(b)));
            if (gap > hGap) return;
            if (o.x + o.width > bestRight) { bestRight = o.x + o.width; best = o; }
          });
          if (best) { host = g; anchor = best; break; }
        }

        if (host) {
          const dyUp = b.y - host.baseY;
          const vAllow = Math.max(1.6, host.baseSize * 0.85 + 1.2);
          const accent = !(b.width > 0) || (b.str.length === 1 && isCombiningMark(b.str));
          /*
           * 【判据一律以**锚点字形**为准，不要混用组的边界】
           * 组一旦合并，它的 x/xEnd 会把上下标也算进去（`X` 与 `t` 合并后 xEnd 是 `t` 的右边缘），
           * 于是 `−1` 用组边界算出来的间隙是 0（它只与 `t` 接上）、而锚点 `X` 的间隙是 1.89pt，
           * 两个数一混就把 `−1` 判出局（实测：`X^{t-1}` 被拆成 `X_{t}` + `-1`）。
           * 所以这里统一用"与锚点字形的重叠/间隙"来做全部横向判据。
           */
          const ov = anchor ? Math.min(boxRight(b), boxRight(anchor)) - Math.max(boxLeft(b), boxLeft(anchor)) : 0;
          const anchorGap = anchor
            ? Math.max(boxLeft(anchor) - boxRight(b), boxLeft(b) - boxRight(anchor))
            : Infinity; // >0 表示分离，<0 表示重叠
          const touching = ov > 0 || anchorGap <= hGap;
          /*
           * A) 同基线相邻 → 直接拼进主行。
           *    【必须要求"基线相同"】实测 AOT 第 5 页的 `D ∈ R^{M×C}`：`R`(9.96pt, y=562.69)
           *    与指数 `M`(6.97pt, y=566.31) 的横向间隙是 **0**，只看"相邻"会把它当主行字形拼上去，
           *    整条式子于是变成 `M_{D∈R}×C`（主语倒置，KaTeX 照样渲染，肉眼极易放过）。
           *    相邻但基线不同 → 一律走下面的"上下标"判定。
           */
          const sameRowAdjacent = Math.abs(dyUp) <= vGap * 0.5 && touching;
          const hatOn = accent && Math.abs(dyUp) <= b.size * 1.3 + 1 && dyUp >= -1 &&
            boxLeft(b) <= host.xEnd + host.baseSize * 0.6 && boxRight(b) >= host.x - 1;
          const smaller = b.size <= host.baseSize * 0.92;
          const needOv = Math.max(2, 0.25 * Math.max(0.6, b.width));
          /*
           * 上下标：基线明显偏高（上标）或偏低（下标），横向与锚点有重叠或紧邻。
           * 容差 0.6pt 是必需的：PDF 里紧挨着的下标与基字形常常只差 0.0003pt
           * （实测 `X` 右边缘 390.31432258 与下标 `t` 的 390.314），
           * 严格 `>= 0` 会把 `t` 判成"没贴上"，`X^{t-1}` 于是被拆成 `X` + `t-1`。
           */
          const scriptOn = !accent && Math.abs(dyUp) > vGap * 0.5 && Math.abs(dyUp) <= vAllow &&
            (ov >= needOv || (touching && smaller && anchorGap <= 0.6));
          const preScriptOn =
            !accent &&
            host.baseSize <= b.size * 0.92 &&
            host.baseY - b.y > 0.5 &&
            host.baseY - b.y <= b.size * 0.65 &&
            touching &&
            anchorGap <= 1.2;
          if (sameRowAdjacent || hatOn || scriptOn || preScriptOn) {
            host.items.push(b);
            host.x = Math.min(host.x, b.x);
            host.xEnd = Math.max(host.xEnd, b.x + b.width);
            host.absTop = Math.max(host.absTop, b.extTop || (b.y + (b.height || b.size)));
            // baseY / baseSize / rowY 只能被"主体级、且非零宽"的字形抬高（帽子同字号但零宽，必须排除）
            if (!accent && b.width > 0 && (preScriptOn || b.size > host.baseSize * 1.08)) {
              host.baseSize = b.size;
              host.baseY = b.y;
              host.rowY = b.y;
            } else if (!accent && b.width > 0 && b.size >= host.baseSize * 0.92) {
              host.baseSize = Math.max(host.baseSize, b.size);
              host.baseY = Math.max(host.baseY, b.y);
              host.rowY = Math.max(host.rowY === undefined ? b.y : host.rowY, b.y);
            }
            boxGroup.set(b, host);
            return;
          }
        }
        const g = {
          items: [b],
          x: b.x,
          xEnd: b.x + b.width,
          absTop: b.extTop || (b.y + (b.height || b.size)),
          baseY: b.y,
          // rowY = 主行基线（只被非零宽的主字形更新），专门用来分"行桶"：
          // 若用 baseY 分桶，`−1`（下标基线 536.87）会与 `Xt`（主体基线 538.36）落到不同桶里，
          // ④ 的合并就永远不会发生（实测 `X^{t-1}` 被拆成 `X_{t}` + `-1` 就是这个原因）。
          rowY: b.y,
          baseSize: b.size
        };
        groups.push(g);
        boxGroup.set(b, g);
      });

    /*
     * ⑤ 把「正文字体夹在式子中间的字形」吸收回公式 ——— 否则 CMR 里那些 `= Voronoi(`、
     *    括号、数字、`\mathrm` 词会留在正文侧，一条式子被拆成两半（实测式(1) 会变成
     *    `V` + `X,` 两个公式残片、中间夹一段正文）。
     *
     * 【判据】只吸收数学族里的正文字体（bodyMathFonts）；且必须
     *   ① 同一基线：|y − 组主行基线| ≤ max(2.5, 0.55×组字号)，10pt 时约 5.5pt
     *      （上下标基线偏移 2.5~3.6pt，正文行距 ≥11pt，两头都不误伤）；
     *   ② 横向与某一组重叠或间隙 ≤ max(1.0, 0.18×字号)：
     *      公式里的括号/逗号/数字是紧贴的（实测 `X` 右边缘 335.9、`)` 起点 336.7 → 0.8pt），
     *      而正文词与行内公式之间总有词距（本页实测 ≥2.5pt）。
     *   ③ 目标组里必须至少有一个**严格数学族**字形，防止把两段正文中间的短词吸收进来。
     *
     * 【宽度要去掉首尾空白】pdf.js 的 item.width 含尾随空格（`annotations ` 的宽度把词距
     * 也算进去了）；不减掉的话，紧跟在行内公式前的正文词会以"间隙 0"被吸收进公式。
     * 空格按 0.333em 估（CMR10 的空格宽就是 3.33pt）。
     *
     * 跑两轮：`= Voronoi(` 先贴到右侧的 `X` 组，组边界扩到 `=` 之后，左侧可能还有
     * 下标/括号能接上。两轮足够（真实式子最多三层），再多只会增加误吸收风险。
     */
    if (bodyMathFonts.size > 0) {
      const spaceEm = 0.333;
      const trimmedBox = b => {
        const s = String(b.str || '');
        const lead = (/^\s+/.exec(s) || [''])[0].length;
        const trail = (/\s+$/.exec(s) || [''])[0].length;
        const adv = (b.size || 10) * spaceEm;
        return { left: b.x + lead * adv, right: b.x + (b.width || 0) - trail * adv };
      };
      const absorbable = items.filter(
        it => it.str && it.str.trim() && it.math && !it.isDelimiterExt && bodyMathFonts.has(it.font)
      );
      const hasStrictGlyph = g => g.items.some(i => !bodyMathFonts.has(i.font));
      const looksLikeProseItem = b => {
        const t = String(b.str || '').trim();
        if (t.length < 25) return false;
        return (t.match(/[A-Za-z]{2,}/g) || []).length >= 3;
      };
      /*
       * 人名/机构名：纯字母 + 空格、且每个词都大写开头（`Teng Zhang` / `Shanghai Jiao Tong University`）。
       * 它们紧挨着上标数字（`Teng Zhang^1`），若按"贴着公式"吸收，整条作者行会被吞成一条公式
       * （实测：第 1 页作者栏 12 个人名全被并进 math run）。公式里的罗马字是
       * `= Voronoi(`（带运算符/括号）或 `arg max score`（全小写），不会命中这条。
       */
      const looksLikeNameItem = b => {
        const t = String(b.str || '').trim();
        if (!/^[A-Za-z][A-Za-z .'-]*$/.test(t)) return false;
        const words = t.match(/[A-Za-z]{2,}/g) || [];
        if (words.length < 2) return false;
        return words.every(w => /^[A-Z]/.test(w));
      };
      for (let pass = 0; pass < 2; pass++) {
        let absorbed = 0;
        absorbable.forEach(b => {
          if (b._absorbedToMath) return;
          /*
           * 长句绝不能吸收：表格单元格里的说明文字（实测 Point2RBox-v3 第 6 页
           * `simple prior knowledge (e.g., expected shape). A full description …`）
           * 会正好落在同一行两侧的数字中间，被"夹在式子里"的判据整段吞掉。
           * 真正的公式罗马字/括号都短（`= Voronoi(`、`,`、`(`），25 字符 + 3 个词足够区分。
           */
          if (looksLikeProseItem(b) || looksLikeNameItem(b)) return;
          const bb = trimmedBox(b);
          let host = null;
          let hostGap = Infinity;
          groups.forEach(g => {
            if (!hasStrictGlyph(g)) return;
            const gy = g.rowY === undefined ? g.baseY : g.rowY;
            if (Math.abs(b.y - gy) > Math.max(2.5, (g.baseSize || 10) * 0.55)) return;
            const overlap = Math.min(bb.right, g.xEnd) - Math.max(bb.left, g.x);
            const gap = overlap >= 0 ? 0 : Math.min(Math.abs(bb.left - g.xEnd), Math.abs(g.x - bb.right));
            const tol = Math.max(1.0, (b.size || 10) * 0.18);
            if (gap <= tol && gap < hostGap) {
              hostGap = gap;
              host = g;
            }
          });
          if (!host) return;
          host.items.push(b);
          host.x = Math.min(host.x, bb.left);
          host.xEnd = Math.max(host.xEnd, bb.right);
          host.absTop = Math.max(host.absTop || 0, b.y + (b.height || b.size));
          b._absorbedToMath = true;
          absorbed += 1;
        });
        if (absorbed === 0) break;
      }
    }

    /*
     * ④ 按基线分桶后，**在每一桶内部**按 x 顺序把"被排版间距分开的同一行片段"并起来。
     *
     * 【为什么必须"桶内按 x 顺序"，不能只用一个全局的 prev】
     * 实测踩过：`X^{t-1}` 的 `X`,`t` 在基线 538.36，而 `−1` 在 536.87（下标的基线），
     * 分属两个锚点桶（540 / 536）。若按"桶倒序 + 组内 x 序"遍历，`−1` 会排在
     * 538 那一行的所有组**之后**，此时全局 prev 已经是 `={Y_1}`，
     * 于是 `−1` 与 `X^{t}` 的 0.02pt 间距被"跨行"挡住，式子被拆成 `X_{t}` + `-1`。
     * 改成"每个桶各自维护一个 prev"，`−1` 就能紧跟 `Xt` 合并。
     */
    const rowAnchors = [...new Set(
      groups.filter(g => g.items.some(i => i.width > 2)).map(g => Math.round((g.rowY === undefined ? g.baseY : g.rowY) / 4) * 4)
    )].sort((a, b) => b - a);
    const rowOf = g => {
      let best = rowAnchors[0];
      let bestD = Infinity;
      rowAnchors.forEach(a => {
        const d = Math.abs(a - (g.rowY === undefined ? g.baseY : g.rowY));
        if (d < bestD) { bestD = d; best = a; }
      });
      return best;
    };
    const mergedGroups = [];
    const lastOfRow = new Map();
    groups
      .slice()
      .sort((a, b) => a.x - b.x)
      .forEach(g => {
        const row = rowOf(g);
        const prev = lastOfRow.get(row);
        if (prev) {
          const size = Math.max(prev.baseSize || 10, g.baseSize || 10);
          if (g.x - prev.xEnd <= size * 0.55 && g.xEnd >= prev.x - size * 0.55) {
            prev.items = prev.items.concat(g.items);
            prev.x = Math.min(prev.x, g.x);
            prev.xEnd = Math.max(prev.xEnd, g.xEnd);
            if ((g.baseSize || 0) > (prev.baseSize || 0) * 1.08) {
              prev.baseY = g.baseY;
              prev.rowY = g.rowY !== undefined ? g.rowY : g.baseY;
            } else if ((prev.baseSize || 0) <= (g.baseSize || 0) * 1.08) {
              prev.baseY = Math.max(prev.baseY || 0, g.baseY || 0);
              prev.rowY = Math.max(prev.rowY === undefined ? 0 : prev.rowY, g.rowY === undefined ? 0 : g.rowY);
            }
            prev.baseSize = size;
            prev.absTop = Math.max(prev.absTop || 0, g.absTop || 0);
            return;
          }
        }
        const copy = { ...g };
        mergedGroups.push(copy);
        lastOfRow.set(row, copy);
      });

    /*
     * ④b 收尾重扫：按**主体基线近邻池**（|ΔrowY| <= 3.5pt）分池，把同一行档里仍相邻的组再并一次。
     *
     * 【为什么用近邻池而不是 floor(maxY/8)】
     *   1) 旧写法取 `Math.max(...items.y)` 当主行基线，会把上标的 y（如 392.89）当成主行基线，
     *      而 392.0 恰好是 8 的整数倍分界线，导致同一行（388.76）上有上标的项落进 49 桶、
     *      无上标的算子（`−`）落进 48 桶，同一条行内公式被拦腰劈断；
     *   2) 用 `rowY`（主行基线）+ 3.5pt 近邻池：上下标组（差 1.5~2.5pt）能自然并入同行主池，
     *      而相邻两行正文（行距 ≥ 11pt）绝不会串池。
     */
    const finalGroups = [];
    const rowPools = [];
    const mainRowYOf = gg => (gg.rowY !== undefined ? gg.rowY : gg.baseY || 0);
    mergedGroups
      .slice()
      .sort((a, b) => {
        const ya = mainRowYOf(a);
        const yb = mainRowYOf(b);
        if (Math.abs(ya - yb) > 3.5) return yb - ya;
        return a.x - b.x;
      })
      .forEach(g => {
        const mainY = mainRowYOf(g);
        let poolObj = null;
        let bestDy = Infinity;
        for (const p of rowPools) {
          const dy = Math.abs(p.y - mainY);
          if (dy <= 3.5 && dy < bestDy) {
            bestDy = dy;
            poolObj = p;
          }
        }
        if (poolObj) {
          const prev = poolObj.list[poolObj.list.length - 1];
          const size = Math.max(prev.baseSize || 10, g.baseSize || 10);
          if (g.x - prev.xEnd <= size * 0.55 && g.xEnd >= prev.x - size * 0.55) {
            prev.items = prev.items.concat(g.items);
            prev.x = Math.min(prev.x, g.x);
            prev.xEnd = Math.max(prev.xEnd, g.xEnd);
            if ((g.baseSize || 0) > (prev.baseSize || 0) * 1.08) {
              prev.baseY = g.baseY;
              prev.rowY = mainY;
              poolObj.y = mainY;
            } else if ((prev.baseSize || 0) <= (g.baseSize || 0) * 1.08) {
              prev.baseY = Math.max(prev.baseY || 0, g.baseY || 0);
              prev.rowY = Math.max(prev.rowY === undefined ? 0 : prev.rowY, mainY);
            }
            prev.baseSize = size;
            prev.absTop = Math.max(prev.absTop || 0, g.absTop || 0);
            return;
          }
        } else {
          poolObj = { y: mainY, list: [] };
          rowPools.push(poolObj);
        }
        poolObj.list.push(g);
        finalGroups.push(g);
      });

    const runs = finalGroups
      .map((g, i) => {
        const its = g.items.slice().sort((a, b) => a.x - b.x || b.y - a.y);
        /*
         * 【transform 必须带上字号】这里以前传的是 `[1,0,0,1,x,y]`（单位矩阵），
         * 而 mathItemsToLatex 是用 `|transform[3]|` 当字号的——于是所有字形都被当成 1pt，
         * 再靠 `|| height` 兜底成同一个值，**上下标的字号信息就这么被抹掉了**。
         * 症状：`D ∈ R^{M×C}` 里 `D∈R`(9.96pt) 与指数 `M×C` 被当成同字号，
         * 主行基线按"字形最多的行"投票时投给了指数那一行，整条式子主语倒置成
         * `M_{D\in R}\times C`（KaTeX 照样渲染，肉眼极易放过）。
         * 正确写法：把字号写进 transform 的 [0]/[3]，height 与它保持一致。
         */
        const latex = mathItemsToLatex(its.map(it => ({
          str: it.str,
          transform: [it.size, 0, 0, it.size, it.x, it.y],
          width: it.width,
          height: it.size,
          font: it.font
        })));
        return { id: i, items: its, latex, box: { minX: g.x, maxX: g.xEnd, minY: g.baseY, maxY: g.absTop } };
      })
      .filter(r => r.latex)
      .sort((a, b) => b.box.maxY - a.box.maxY || a.box.minX - b.box.minX);

    runs.forEach((r, i) => {
      r.id = i;
      r.items.forEach(it => { byIndex[it.idx] = { math: true, latex: r.latex, runId: r.id, font: it.font }; });
    });

    return { items, runs, byIndex };
  }

  /*
   * ============ 段落形状判据（必须在 buildAcademicLayout **之前**）============
   *
   * 【为什么放在这里】这两条判据被 buildAcademicLayout 里的 commitParagraph /
   * joinAcrossColumnBreak 调用；而本仓库的单测是把 buildAcademicLayout 这一段
   * **单独抽出来跑**的（viewer-unit 的 T12/T12b），抽不到定义就会
   * `ReferenceError: looksLikeDisplayFormula is not defined`（实测踩过）。
   * 放在它前面，抽取范围自然带得上，函数声明也照样提升。
   */

  /** 数学符号（与 isFormulaLikePara 的口径一致，另加 ∑∏√∥∫） */
  const MATH_SYMBOL_RE = /[=+\-*/^_{}[\]()<>≤≥≈≠∈∑∏∫√∥∂∇×·|\\]/g;

  /**
   * 【连字符续写的"折半词"段】以「一个字母 + 连字符」或「一个字母 + 空格 + 一个小写字母」结尾的段落，
   * 是被排版折行切开的词：实测 Xu 2020 第 4 页左栏最后一行
   * `The optimization is expressed as the following formula-`
   * 与右栏首行 `tion:` 本是同一个词（formula|tion），跨栏续接把两半拼起来是对的。
   * 这类段落结尾本来就不会有句末标点，所以跨栏续接里"上一段已结束就不合并"的判据必须放行。
   */
  function endsWithSplitWord(text) {
    const t = String(text || '').replace(/\s+$/, '');
    return /[A-Za-z]-$/.test(t) || /\b[A-Za-z]\s+[a-z]$/.test(t);
  }

  /**
   * 【独立公式段（编号式子）】专治"公式被当散文送去翻译"：
   * 译文回来的是一坨「该优化问题表示为如下公式：⟦t k min ∥ x V z t …⟧ 其中 L 为所有距离测量的集合…」，
   * 卡片上中英与数学符号糊在一起 —— 用户截图里那个"明显有问题"就是它（Xu 2020 第 4 页式(5)）。
   *
   * 【为什么不能只靠字体层】式(5) 的字符来自 CMMI/CMSY/CMEX 这些数学字体，可数学层的字体名
   * **只有在真实渲染时才拿得到**（viewer 从 page.commonObjs 取）；拿不到时整页"没有公式"，
   * 于是这条式子退化成普通正文、被送进翻译队列。这里给一条**只看文本**的兜底判据。
   *
   * 三条信号任一成立即判为公式：
   *   ① 段落**从半个词开始**（本页是 "tion:"）—— 后半截词开头的段绝不可能是正常散文；
   *   ② 正文文字极少（字母数 − 数字数 ≤ 35）而数学符号很多（≥ 60）且符号/字母 ≥ 1.2；
   *   ③ 带式子编号 `(5)` / `[12]`，且符号 ≥ 25、字母 − 数字 ≤ 90。
   * ②③ 另加一条**数字闸门**：`数字 ≤ 12 或 数字/符号 ≤ 0.3`。
   *
   * 【数字闸门是被真实数据逼出来的】加它之前，数表的数据行被整片误判成公式
   * （实测 AOT 第 7 页 "(a) YouTube-VOS Seen Unseen Methods J & F …"、
   *   STM 第 6 页 "OL J Mean F Mean Time S2S (+YV) …"、cycle 第 6 页表格数据行），
   * 因为它们同样是"字母少、符号多"。区别在于**表格的数字又多又密**（一屏几十个），
   * 而编号式子的数字只有编号与少数下标（本页式(5)：数字 24、符号 372 → 24/372 = 0.06）。
   * 加上这条之后，上述三处全部回到原来的分类。
   *
   * 【阈值怎么来的】拿本页真实数据反推（把公式和它后面的解释并成一段时共 907 字）：
   *   字母 273、数字 24、符号 372 → ① 命中；符号/字母 = 372/(273−24) = 1.49，② 也命中。
   * 必须不能误伤的正文：
   *   `For drone k, a frame is selected to be a keyframe…` 字母 274、数字 2、符号 9 → ② 差得远；
   *   `Simply solving Eq. 5 can directly provide the result…` 字母 400+、符号 20 出头 → 也差得远。
   * 阈值因此留了很宽的余量：宁可漏判（退化成原来的行为），也不误伤正文与表格。
   */
  function looksLikeDisplayFormula(text) {
    const s = String(text || '');
    if (s.length < 30) return false;
    if (/[\u4e00-\u9fff]/.test(s)) return false; // 已经是中文（或译文），不参与判定
    if (/^[a-z]{1,10}[:：]/.test(s.trimStart())) return true; // ① 从半个词开始

    const letters = (s.match(/[A-Za-z]/g) || []).length;
    const digits = (s.match(/\d/g) || []).length;
    const symbols = (s.match(MATH_SYMBOL_RE) || []).length;
    const proseLetters = letters - digits; // 数字不是"正文文字"
    /** 数字太多 = 数表数据行，不是式子 */
    const tooNumeric = digits > 12 && digits / Math.max(1, symbols) > 0.3;

    if (!tooNumeric && proseLetters <= 35 && symbols >= 60 && symbols / Math.max(1, proseLetters) >= 1.2) return true; // ②
    if (!tooNumeric && /\(\s*\d{1,2}\s*\)|\[\s*\d{1,2}\s*\]/.test(s) && symbols >= 25 && proseLetters <= 90) return true; // ③
    return false;
  }

  // ====================== 核心：学术文献双栏高保真版面解析器 ======================

  /**
   * 从 PDF 操作符流提取"矢量结构"：横线、竖线、矩形。
   *
   * 这是版式判断里比"字符坐标 + 正则"更稳定的信号：
   *   · 页底脚注分隔线——一条很短的水平线；
   *   · Algorithm 框——上下两条通栏水平线（有时还有 caption 分隔线）；
   *   · 表格网格——成组的横/竖线；
   *   · 双栏沟槽——通常没有线，仍靠 x 投影，但有线时可直接确认。
   *
   * 不依赖具体论文：所有坐标都来自 PDF 自身的绘制指令，阈值用页面宽高/正文字号的比例。
   */
  function extractPageGraphics(opList, pageH, pageW) {
    const empty = { hLines: [], vLines: [], rects: [] };
    if (!opList || !Array.isArray(opList.fnArray) || !Array.isArray(opList.argsArray)) return empty;
    let OPS = null;
    try {
      if (typeof window !== 'undefined' && window.pdfjsLib && window.pdfjsLib.OPS) OPS = window.pdfjsLib.OPS;
    } catch { /* 离屏测试没有 window */ }
    if (!OPS) {
      OPS = {
        save: 10,
        restore: 11,
        transform: 12,
        moveTo: 13,
        lineTo: 14,
        curveTo: 15,
        closePath: 18,
        rectangle: 19,
        paintFormXObjectBegin: 74,
        paintFormXObjectEnd: 75,
        paintImageMaskXObject: 83,
        paintImageXObject: 85,
        paintInlineImageXObject: 86,
        constructPath: 91
      };
    }
    const v2 = typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null);
    if (v2 && typeof v2.extractRawPageVectors === 'function') {
      return v2.extractRawPageVectors(opList, OPS, pageW, pageH);
    }
    const mul = (m, n) => [
      m[0] * n[0] + m[2] * n[1],
      m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3],
      m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4],
      m[1] * n[4] + m[3] * n[5] + m[5]
    ];
    const pt = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    const hLines = [];
    const vLines = [];
    const rects = [];
    const addSeg = (x1, y1, x2, y2) => {
      if (Math.abs(y1 - y2) <= 1.4 && Math.abs(x1 - x2) >= 2.2) {
        hLines.push({ x1: Math.min(x1, x2), x2: Math.max(x1, x2), y: (y1 + y2) / 2 });
      } else if (Math.abs(x1 - x2) <= 1.4 && Math.abs(y1 - y2) >= 6) {
        vLines.push({ x: (x1 + x2) / 2, y1: Math.min(y1, y2), y2: Math.max(y1, y2) });
      }
    };
    const addRect = (x, y, w, h) => {
      if (!(w > 0) || !(h > 0)) return;
      // 细长矩形 = 一条线（包含短分式线 \frac{1}{2} 与根号顶线 \sqrt{x}，宽度可低至 2.2pt）
      if (h <= 2.4 && w >= 2.2) hLines.push({ x1: x, x2: x + w, y: y + h / 2 });
      else if (w <= 2.4 && h >= 6) vLines.push({ x: x + w / 2, y1: y, y2: y + h });
      else if (w >= 16 && h >= 16) rects.push({ x, y, w, h });
    };

    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let last = null;
    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];
      if (fn === OPS.save) stack.push(ctm.slice());
      else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      else if (fn === OPS.transform && args && args.length >= 6) ctm = mul(ctm, args);
      else if (fn === OPS.moveTo && args) {
        last = pt(ctm, Number(args[0]) || 0, Number(args[1]) || 0);
      } else if (fn === OPS.lineTo && args) {
        const p = pt(ctm, Number(args[0]) || 0, Number(args[1]) || 0);
        if (last) addSeg(last[0], last[1], p[0], p[1]);
        last = p;
      } else if (fn === OPS.rectangle && args) {
        const p = pt(ctm, Number(args[0]) || 0, Number(args[1]) || 0);
        const q = pt(ctm, (Number(args[0]) || 0) + (Number(args[2]) || 0), (Number(args[1]) || 0) + (Number(args[3]) || 0));
        const x = Math.min(p[0], q[0]);
        const y = Math.min(p[1], q[1]);
        addRect(x, y, Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]));
        last = null;
      } else if (fn === OPS.constructPath && args && args[0] && args[1] && typeof args[0].length === 'number' && typeof args[1].length === 'number') {
        const ops = args[0];
        const coords = args[1];
        let k = 0;
        last = null;
        for (const op of ops) {
          if (op === OPS.moveTo) {
            last = pt(ctm, Number(coords[k++]) || 0, Number(coords[k++]) || 0);
          } else if (op === OPS.lineTo) {
            const p = pt(ctm, Number(coords[k++]) || 0, Number(coords[k++]) || 0);
            if (last) addSeg(last[0], last[1], p[0], p[1]);
            last = p;
          } else if (op === OPS.rectangle) {
            const x = Number(coords[k++]) || 0;
            const y = Number(coords[k++]) || 0;
            const w = Number(coords[k++]) || 0;
            const h = Number(coords[k++]) || 0;
            const p = pt(ctm, x, y);
            const q = pt(ctm, x + w, y + h);
            addRect(Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]));
            last = null;
          } else if (op === OPS.curveTo) {
            k += 6;
            last = null;
          } else if (op === OPS.closePath) {
            last = null;
          }
        }
      }
    }

    const inPage = (x, y) => x >= -10 && x <= pageW + 10 && y >= -10 && y <= pageH + 10;
    const dedupe = (arr, keyOf) => {
      const out = [];
      for (const s of arr) {
        if (!inPage(s.x1 !== undefined ? s.x1 : s.x, s.y !== undefined ? s.y : s.y1)) continue;
        const k = keyOf(s);
        if (!out.some(o => keyOf(o) === k)) out.push(s);
      }
      return out.slice(0, 1500);
    };
    hLines.sort((a, b) => b.y - a.y || a.x1 - b.x1);
    vLines.sort((a, b) => b.x - a.x || a.y1 - b.y1);
    return {
      hLines: dedupe(hLines, s => `${Math.round(s.y)}:${Math.round(s.x1)}:${Math.round(s.x2)}`),
      vLines: dedupe(vLines, s => `${Math.round(s.x)}:${Math.round(s.y1)}:${Math.round(s.y2)}`),
      rects: rects.slice(0, 500)
    };
  }

  /**
   * 页面自适应统计：正文字号、左/右边距。
   *
   * 用"字号直方图按字符数加权"估计正文，而不是写死 10pt：
   * 双栏论文正文 9/10pt、Nature 8.5pt、预印本 11pt 都能落到自己的值上。
   */
  function estimatePageStats(spans, pageH, pageW) {
    const hist = new Map();
    let left = [];
    let right = [];
    (spans || []).forEach(s => {
      const t = String(s.textContent || '').trim();
      if (!t) return;
      const h = Number(s._pdfH);
      const x = Number(s._pdfX);
      const w = Number(s._pdfW);
      if (h >= 5 && h <= 22 && t.length >= 2) {
        const k = Math.round(h * 2) / 2;
        hist.set(k, (hist.get(k) || 0) + t.length);
      }
      if (x > 0) left.push(x);
      if (x > 0 && w > 0) right.push(x + w);
    });
    let bodyFontSize = 10;
    let best = 0;
    hist.forEach((n, h) => {
      if (n > best) { best = n; bodyFontSize = h; }
    });
    bodyFontSize = Math.max(7, Math.min(14, bodyFontSize));
    const pct = (arr, p) => {
      if (!arr.length) return 0;
      const a = [...arr].sort((x, y) => x - y);
      return a[Math.min(a.length - 1, Math.floor(a.length * p))];
    };
    return {
      bodyFontSize,
      leftMargin: pct(left, 0.05) || pageW * 0.15,
      rightMargin: pct(right, 0.95) || pageW * 0.85,
      pageH,
      pageW
    };
  }

  function buildAcademicLayout(pageNum, textContent, textDivs, viewport, fontNames) {
    // 第 6 个参数是矢量结构（横线/竖线/矩形），由 renderPage 传入；
    // 离屏探针只切这个函数体，保持原签名，从 arguments / stubs 取，避免切片锚点失效。
    const graphics = (typeof stubs !== 'undefined' && stubs.graphics) || (arguments.length > 5 ? arguments[5] : null);
    // 视觉状态条属于"这一帧的这一页"：换页或重渲染时先清掉旧的，
    // 否则翻页后还留着上一页的改动摘要（看起来像本页的结论）。
    // 视觉请求还在飞时保留进度提示；结果回来命中缓存/新结果时会重新显示。
    if (!visionPending.has(pageNum)) showVisionBadge('');

    if (!textContent || !textContent.items) {
      currentParagraphs = [];
      renderTranslationCards(pageNum, []);
      return { paras: [] };
    }

    const pagePdfH = (viewport && viewport.viewBox) ? viewport.viewBox[3] : ((viewport && viewport.height) ? viewport.height / (viewport.scale || 1) : 792);
    const pagePdfW = (viewport && viewport.viewBox) ? viewport.viewBox[2] : ((viewport && viewport.width) ? viewport.width / (viewport.scale || 1) : 612);

    function finalizeV2Paragraphs(paras) {
      if (pageNum > 1) {
        const prevParas = (() => {
          try {
            if (typeof stubs !== 'undefined' && stubs && stubs.pageParaArchive) {
              return stubs.pageParaArchive.get(pageNum - 1) || null;
            }
            if (typeof pageParaArchive !== 'undefined' && pageParaArchive && typeof pageParaArchive.get === 'function') {
              return pageParaArchive.get(pageNum - 1) || null;
            }
          } catch (e) {}
          return null;
        })();
        if (Array.isArray(prevParas) && prevParas.length > 0) {
          let tailPara = null;
          for (let i = prevParas.length - 1; i >= 0; i--) {
            const p = prevParas[i];
            if (!p) continue;
            if (p.type === 'heading' || p.type === 'title') break;
            if (p.type === 'body') {
              tailPara = p;
              break;
            }
          }
          const prevText = tailPara ? String(tailPara.cleanText || '').trim() : '';
          const affiliationHits = prevText
            ? (prevText.match(/(?:universit|institut|department|dept\.|college|academy|laborator|school of|e-?mail|correspond(?:ing)? author|@)/gi) || []).length
            : 0;
          const cleanedPrev = prevText
            ? prevText.replace(/[\u0000-\u001f]+/g, ' ').trim().replace(/[^\w\s,;:)\]}'"-]+$/u, '').trim()
            : '';
          if (
            cleanedPrev &&
            affiliationHits < 3 &&
            !/[.!?。！？]["'”’)\]]*$/.test(cleanedPrev) &&
            !/[:：;]\s*$/.test(cleanedPrev)
          ) {
            const lastBoundary = cleanedPrev.match(/[\s\S]*[.!?。！？]["'”’)\]]*\s+/);
            let tail = (lastBoundary ? cleanedPrev.slice(lastBoundary[0].length) : cleanedPrev).trim();
            if (tail && /[A-Za-z]/.test(tail)) {
              const TAIL_MAX = 240;
              if (tail.length > TAIL_MAX) {
                const cut = tail.slice(tail.length - TAIL_MAX);
                const spaceAt = cut.indexOf(' ');
                tail = `… ${spaceAt >= 0 ? cut.slice(spaceAt + 1) : cut}`;
              }
              const PROSE_WORD_RE = /\b(?:a|an|the|of|and|to|in|is|are|was|were|that|this|these|those|with|for|by|be|as|we|it|on|at|from|which|can|has|have|not|but|or|its|their|our)\b/i;
              let target = null;
              let headRaw = '';
              for (const cand of paras) {
                if (!cand || cand.type !== 'body') continue;
                if (cand.algorithm || cand.notationTable) continue;
                const raw = String(cand.cleanText || '');
                const text = raw.trim();
                if (!/^[a-z]/.test(text)) continue;
                if (/^(where|which|whom|whose|here|thereby|whereas)\b/i.test(text)) continue;
                if (!PROSE_WORD_RE.test(text.slice(0, 240))) continue;
                target = cand;
                headRaw = raw;
                break;
              }
              if (target) {
                const hasWrapHyphen = /[-‐]$/.test(tail);
                const tailPrevWord = hasWrapHyphen ? (tail.match(/([A-Za-z-]+)[-‐]$/) || ['', ''])[1] : '';
                const headNextWord = hasWrapHyphen ? (headRaw.trim().match(/^[A-Za-z-]+/) || [''])[0] : '';
                const v2Join = typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null);
                const keepCompound =
                  hasWrapHyphen &&
                  v2Join &&
                  typeof v2Join.isProtectedCompoundHyphen === 'function' &&
                  v2Join.isProtectedCompoundHyphen(tailPrevWord, headNextWord);
                const prefix = hasWrapHyphen ? (keepCompound ? tail : tail.slice(0, -1)) : `${tail} `;
                target.cleanText = prefix + headRaw;
                if (typeof target.translationText === 'string' && target.translationText) {
                  target.translationText = prefix + target.translationText;
                }
                if (Array.isArray(target.inlineMathTokens) && target.inlineMathTokens.length > 0) {
                  target.inlineMathTokens = target.inlineMathTokens.map(tok => Object.assign({}, tok, {
                    startIdx: tok.startIdx + prefix.length,
                    endIdx: tok.endIdx + prefix.length
                  }));
                }
                const pad = new Array(prefix.length);
                for (let i = 0; i < prefix.length; i++) pad[i] = { span: null, offset: 0 };
                target.charMap = pad.concat(target.charMap || []);
                target.sentencesEn = (v2Join && typeof v2Join.splitSentencesBilingual === 'function')
                  ? v2Join.splitSentencesBilingual(target.cleanText)
                  : splitEnglishSentencesSmart(target.cleanText);
                target.continuedFromPage = pageNum - 1;
                target.continuedText = tail;
              }
            }
          }
        }
      }

      let v2BodyCount = 0;
      paras.forEach(p => {
        if (p.type === 'body' && !isAbsorbedChartPara(p)) {
          v2BodyCount++;
          p.bodyIndex = v2BodyCount;
        }
      });

      localParagraphsSnapshot = cloneParagraphs(paras);
      localParagraphsPage = pageNum;

      const cachedVisionCharts =
        visionChartLocateEnabled &&
        paperData &&
        paperData.visionCharts &&
        paperData.visionCharts[String(pageNum)];
      if (cachedVisionCharts && Array.isArray(cachedVisionCharts.charts)) {
        if (cachedVisionCharts.charts.length > 0) {
          applyVisionChartBoxes(pageNum, paras, cachedVisionCharts.charts, { pageW: pagePdfW, pageH: pagePdfH });
          let reBody = 0;
          paras.forEach(p => {
            if (p.type === 'body' && !isAbsorbedChartPara(p)) {
              reBody++;
              p.bodyIndex = reBody;
            }
          });
        }
      } else if (
        visionChartLocateEnabled &&
        visionConfigured &&
        pageMayHaveCharts(pageNum, paras)
      ) {
        visionChartLocatePending.add(pageNum);
      }

      currentParagraphs = paras;
      renderTranslationCards(pageNum, currentParagraphs);
      if (visionChartLocatePending.has(pageNum)) {
        void requestVisionChartLocate(pageNum, currentParagraphs, false);
      }

      try {
        const engine = visionEngine;
        if (engine === 'vision' || (engine === 'auto' && looksLowConfidence(paras))) {
          setTimeout(() => {
            if (currentPage === pageNum) void requestVisionSegmentation(pageNum);
          }, 60);
        }
      } catch (e) {
        console.warn('[Viewer] 视觉分割调度失败:', e);
      }

      restoreModelMathFromArchive(pageNum, paras);
      archivePageParagraphs(pageNum, paras);
      if (typeof invalidateMathIndex === 'function') {
        invalidateMathIndex();
      }

      try {
        vscode.postMessage({
          type: 'syncPageText',
          page: pageNum,
          paragraphs: paras
            .filter(p => p.cleanText && p.cleanText.trim().length > 20)
            .map(p => ({ type: p.type, text: p.cleanText }))
        });
      } catch (e) {}
      return { paras };
    }

    // v2.0 XY-Cut + 2D 空间数学解析主引擎通道（0 Python 依赖，100% 保证 cleanText/charMap 1:1 严格对齐）
    const v2 = typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null);
    if (v2 && typeof v2.solveAcademicPageLayout === 'function') {
      const solved = v2.solveAcademicPageLayout({
        pageNum,
        items: textContent.items || [],
        spans: Array.from(textDivs || []),
        pageW: pagePdfW,
        pageH: pagePdfH,
        fontNames: fontNames || null,
        rawGraphics: graphics || null,
        splitBlockFormula: true
      });
      if (typeof pageV2SolvedCache !== 'undefined') {
        pageV2SolvedCache.set(pageNum, solved);
      }
      // 同步已解码的字形文本到 DOM textDivs（先按 g.index 聚合多段拆分的字形，避免后片覆盖前片），并写入 data-para-id
      const divTextAgg = new Map();
      (solved.glyphs || []).forEach(g => {
        const div = textDivs && textDivs[g.index];
        if (!div) return;
        if (g.isDelimiterExt) div._isDelimiterExt = true;
        if (typeof g.text === 'string') {
          divTextAgg.set(g.index, (divTextAgg.get(g.index) || '') + g.text);
        }
        if (Number.isFinite(g.y) && div._pdfY === undefined) div._pdfY = g.y;
      });
      divTextAgg.forEach((fullText, idx) => {
        const div = textDivs && textDivs[idx];
        if (div && div.textContent !== fullText) {
          div.textContent = fullText;
        }
      });
      const v2Paras = Array.isArray(solved.paras) ? solved.paras : [];
      v2Paras.forEach(p => {
        (p.rawSpans || []).forEach(sp => {
          if (sp && typeof sp.setAttribute === 'function') {
            sp.setAttribute('data-para-id', `${p.id}`);
          }
        });
      });
      if (typeof pageAllSpans !== 'undefined') {
        const activeSpans = [];
        const seenSpans = new Set();
        v2Paras.forEach(p => {
          (p.rawSpans || []).forEach(sp => {
            if (sp && !seenSpans.has(sp)) {
              seenSpans.add(sp);
              activeSpans.push(sp);
            }
          });
        });
        pageAllSpans.set(pageNum, activeSpans);
      }
      if (v2Paras.length === 0) {
        currentParagraphs = [];
        renderTranslationCards(pageNum, []);
        return { paras: [] };
      }
      return finalizeV2Paragraphs(v2Paras);
    }

    const rawSpans = Array.from(textDivs).filter(d => (d.textContent || '').trim());
    if (rawSpans.length === 0) {
      currentParagraphs = [];
      renderTranslationCards(pageNum, []);
      return { paras: [] };
    }

    /*
     * 数学层模型（每页算一次，段落切分时用）。
     *
     * 【为什么在段落聚合**之前**算】公式的边界必须先于正文拼接确定：
     * 旧实现先把一行里所有 span 用空格拼成 cleanText，字体边界信息就永久丢了，
     * 之后再怎么处理都只能猜（那几条 RESIDUE_* 正则就是这么来的）。
     *
     * fontNames 是 renderPage 里从 page.commonObjs 取回的真实字体名表
     * （键 = item.fontName，值 = `QZLXPR+CMSY10` 这样的真名）。取不到时退回 loadedName，
     * 此时数学字体认不出来 → 退化为"没有公式"，绝不会误判正文。
     */
    const nameOf = k => (fontNames && fontNames[k]) || String(k || '');
    const mathModel = buildPageMathModel(textContent.items || [], nameOf, 10);
    // 离屏单测只抽 buildAcademicLayout 这一段，拿不到顶部的 pageMathRuns；有则存、无则跳过
    if (typeof pageMathRuns !== 'undefined') pageMathRuns.set(pageNum, mathModel.runs || []);
    const mathInfoByIdx = mathModel.byIndex || {};
    const modelItems = mathModel.items || [];
    (textContent.items || []).forEach((it, i) => {
      if (textDivs[i]) {
        textDivs[i]._mathInfo = mathInfoByIdx[i] || null;
        // CMMIB 的 ε 被 ToUnicode 映射成 U+000F：在进入任何版面/渲染层之前先归一化，
        // 否则 cleanText 里会留不可见控制符（基准里的 ctrl-glyph）。
        if (textDivs[i].textContent) textDivs[i].textContent = String(textDivs[i].textContent).replace(/\u000f/g, 'ε');
        if (textDivs[i]._mathInfo && textDivs[i]._mathInfo.latex) {
          textDivs[i]._mathInfo.latex = String(textDivs[i]._mathInfo.latex).replace(/\u000f/g, '\\epsilon');
        }
        const mi = modelItems[i];
        if (mi) {
          if (mi.isDelimiterExt) textDivs[i]._isDelimiterExt = true;
          if (mi.normStr !== undefined) textDivs[i].textContent = String(mi.normStr).replace(/\u000f/g, 'ε');
          if (mi.normY !== undefined) textDivs[i]._pdfY = mi.normY;
        }
      }
    });

    const pageStats = typeof estimatePageStats === 'function'
      ? estimatePageStats(rawSpans, pagePdfH, pagePdfW)
      : { bodyFontSize: 10, leftMargin: pagePdfW * 0.15, rightMargin: pagePdfW * 0.85, pageH: pagePdfH, pageW: pagePdfW };
    const bodyFontSize = pageStats.bodyFontSize;

    // 1. 深度动态过滤页眉与页脚（彻底消除页码、DOI、出版版权及页底栏线串入正文）
    let spans = rawSpans.filter(span => {
      if (span._isDelimiterExt) return false;
      const sy = span._pdfY !== undefined ? span._pdfY : 0;
      const sh = span._pdfH !== undefined ? span._pdfH : 9;
      const t = (span.textContent || '').trim();

      // 页底/页眉过滤：按正文字号的比例，而不是写死 52/45pt（9pt 正文和 11pt 正文边距不同）
      if (sy < bodyFontSize * 5.2) return false;
      if (sy > pagePdfH - bodyFontSize * 4.5) return false;

      // 智能识别页脚常见模式（页码数字、DOI、期刊/会议版权信息、下载授权信息）
      if (sy < bodyFontSize * 6.5) {
        if (/^\d+(\s+of\s+\d+)?$/i.test(t)) return false;
        if (/^[-—–]\s*\d+\s*[-—–]$/.test(t)) return false;
        if (/^(https?:\/\/|doi:|10\.\d{4,}\/)/i.test(t)) return false;
        if (/^(IEEE|ACM|PNAS|Springer|Elsevier|Nature|Science|arXiv|CVPR|ICCV|ECCV|NeurIPS|ICML|AAAI)/i.test(t)) return false;
        if (/^(\d{4}[-—–]\d{4}|\d{3}[-—–]\d[-—–]\d+)/.test(t)) return false;
        if (/^(Authorized licensed use|Downloaded on|Copyright|All rights reserved|©)/i.test(t)) return false;
      }

      // 顶部特定栏名或标题过滤
      if (sy > pagePdfH - bodyFontSize * 6) {
        if (t === 'NEUROSCIENCE' || /^\d+\s*\|\s*www\.pnas/i.test(t) || /www\.pnas\.org/i.test(t)) return false;
        if (/^\d+$/.test(t) && sh < 12) return false;
      }

      // 过滤旋转/竖排文本（如 arXiv 边距水印、出版物边距标记，绝不能混入横排正文）
      if (span._isRotated) {
        const sx = span._pdfX !== undefined ? span._pdfX : 0;
        if (sx < 45 || sx > pagePdfW - 45 || /arxiv|doi|copyright|licensed|rights\s+reserved/i.test(t)) {
          return false;
        }
      }

      return true;
    });
    if (typeof pageAllSpans !== 'undefined') pageAllSpans.set(pageNum, spans);

    // 2. 版面结构判定：**从数据里检测分栏结构**，而不是写死"页宽 49.5%"。
    //
    // 判据用"行首 x 的聚类"（经典做法，比覆盖率直方图稳健）：
    //   双栏页面的文字行，行首会聚成两簇（左栏左边距、右栏左边距）；
    //   单栏页面只有一簇。通栏行（标题、大图注）的行首在左边界，只会加强左簇，不会干扰判定。
    // 分栏线取"左栏行右边缘的中位数"与"右栏行左边距"的中点——这是真正的沟槽位置，
    // 因此非对称双栏、A4/Letter/其它页宽都能自适应。
    /*
     * 表格区域（矢量规则版）：
     * 一篇论文的表格可能只有几条通栏横线（booktabs），但**≥4 条宽横线**聚在同一块区域时，
     * 基本就是表格。表格里的数字/行文字如果进入正文，一方面会被当散文翻译，
     * 另一方面通栏表格会把双栏正文的 x 投影搅成"单栏"，造成左右栏交错。
     *
     * 做法：把表格区域内的 span 从正文池里摘掉（左侧 PDF 仍显示表格），
     * 让后面的双栏检测只看真正的正文。没有规则线的表格仍走原来的文本启发式。
     */
    const tableRegions = (() => {
      const wide = ((graphics && graphics.hLines) || []).filter(r =>
        r.y > 30 && r.y < pagePdfH - 30 &&
        (r.x2 - r.x1) >= pagePdfW * 0.36 &&
        ((r.x1 < pagePdfW * 0.35 && r.x2 > pagePdfW * 0.65) || (r.x2 - r.x1) <= pagePdfW * 0.48)
      ).sort((a, b) => b.y - a.y);
      if (wide.length < 3) return [];
      // 按水平对齐 + 相邻间距 <= 110pt 聚类（绝不用全页 minY..maxY 吞掉夹在两幅图之间的整页正文与公式）
      const clusters = [];
      wide.forEach(r => {
        const hit = clusters.find(c =>
          Math.abs(c.x1 - r.x1) <= 18 &&
          Math.abs(c.x2 - r.x2) <= 18 &&
          (c.minY - r.y) <= 110 &&
          (c.minY - r.y) >= -4
        );
        if (hit) {
          hit.rules.push(r);
          hit.minY = Math.min(hit.minY, r.y);
          hit.maxY = Math.max(hit.maxY, r.y);
        } else {
          clusters.push({ x1: r.x1, x2: r.x2, minY: r.y, maxY: r.y, rules: [r] });
        }
      });
      return clusters.filter(c => {
        if (c.rules.length < 3) return false;
        const h = c.maxY - c.minY;
        if (h < bodyFontSize * 3.2 || h > pagePdfH * 0.62) return false;
        const inside = spans.filter(s => {
          const cx = (Number(s._pdfX) || 0) + (Number(s._pdfW) || 0) / 2;
          const cy = Number(s._pdfY) || 0;
          return cx >= c.x1 - 4 && cx <= c.x2 + 4 && cy >= c.minY - 4 && cy <= c.maxY + 4;
        });
        if (inside.length < 6) return false;
        // 若含公式编号或长散文段落，则绝不是表格
        const hasEqTag = inside.some(s => /^\(\s*(?:[1-9]\d{0,2}|[A-Z]\.\d+)\s*\)$/.test(String(s.textContent || '').trim()));
        if (hasEqTag) return false;
        const longProse = inside.filter(s => String(s.textContent || '').trim().length >= 52).length;
        return longProse / inside.length < 0.25;
      });
    })();
    if (tableRegions.length) {
      spans.forEach(s => {
        const cx = (Number(s._pdfX) || 0) + (Number(s._pdfW) || 0) / 2;
        const cy = Number(s._pdfY) || 0;
        s._tableRegion = tableRegions.some(r => cx >= r.x1 - 5 && cx <= r.x2 + 5 && cy >= r.minY - 5 && cy <= r.maxY + 5);
      });
      const before = spans.length;
      spans = spans.filter(s => !s._tableRegion);
      if (spans.length < before) {
        console.log(`[Viewer] 表格区域：跳过 ${before - spans.length} 个表格内文本片段`);
      }
    }

    const detectColumnStructure = (spanList, pageW) => {
      const FALLBACK = { twoColumn: false, gutterX: pageW * 0.495 };
      const SEG_GAP = Math.max(4, pageW * 0.01); // 行内片段切分间隙（约 6pt）

      // 1) 按 y 聚成视觉行，并在行内按横向间隙切成「片段」。
      // 关键：双栏论文左右两栏的文字**共享同一个 y**，如果只看整行行首，
      // 右栏行会被并进左栏行里、右栏行首直接消失 → 聚类失效。
      // 切成片段后，左栏片段行首在左边距、右栏片段行首在右栏左边距，两簇清晰可见。
      const rows = [];
      spanList.forEach(s => {
        const y = s._pdfY !== undefined ? s._pdfY : 0;
        const x = s._pdfX !== undefined ? s._pdfX : 0;
        const w = s._pdfW !== undefined ? s._pdfW : 0;
        const len = (s.textContent || '').trim().length;
        let r = null;
        for (const it of rows) {
          if (Math.abs(it.y - y) <= 3.5) {
            r = it;
            break;
          }
        }
        if (!r) {
          r = { y, segs: [], textLen: 0, text: '' };
          rows.push(r);
        }
        r.textLen += len;
        r.text += ' ' + (s.textContent || '');
        // 就近并入已有片段（间隙足够小）
        let placed = false;
        for (const sg of r.segs) {
          if (Math.min(sg.maxX, x + w) - Math.max(sg.minX, x) >= -SEG_GAP) {
            sg.minX = Math.min(sg.minX, x);
            sg.maxX = Math.max(sg.maxX, x + w);
            sg.text = (sg.text || '') + ' ' + (s.textContent || '');
            placed = true;
            break;
          }
        }
        if (!placed) r.segs.push({ minX: x, maxX: x + w, text: s.textContent || '' });
      });
      if (rows.length < 10) return FALLBACK;

      // 2) 片段行首 x 直方图 → 合并成簇
      const BIN = 4;
      const hist = new Map();
      rows.forEach(r => {
        r.segs.forEach(sg => {
          const b = Math.round(sg.minX / BIN) * BIN;
          hist.set(b, (hist.get(b) || 0) + 1);
        });
      });
      const peaks = [...hist.entries()]
        .filter(([, n]) => n >= Math.max(3, rows.length * 0.08))
        .sort((a, b) => a[0] - b[0]);
      const clusters = [];
      peaks.forEach(([x, n]) => {
        const last = clusters[clusters.length - 1];
        if (last && x - last.max <= BIN * 3) {
          last.max = x;
          last.count += n;
        } else {
          clusters.push({ min: x, max: x, count: n });
        }
      });
      if (clusters.length < 2) return FALLBACK;

      // 3) 枚举所有候选分割缝，选"最像双栏"的那一个。
      // 不能用"最大间隔"：以图/表为主的页面上，标签之间会出现比真正的沟槽更大的空隙
      // （实测 STM 第 7 页真正沟槽 24pt，而标签区空隙 64pt），最大间隔会把分栏线选错位置。
      const tightFraction = arr => {
        if (arr.length < 5) return 0;
        const s = [...arr].sort((a, b) => a - b);
        const med = s[Math.floor(s.length / 2)];
        const tfMed = med > 0 ? arr.filter(e => Math.abs(e - med) <= med * 0.08).length / arr.length : 0;
        const p80 = s[Math.floor(s.length * 0.8)];
        const tfP80 = p80 > 0 ? arr.filter(e => Math.abs(e - p80) <= p80 * 0.08).length / arr.length : 0;
        let peakCount = 0;
        for (let val of s) {
          const c = arr.filter(e => Math.abs(e - val) <= Math.max(3.0, val * 0.02)).length;
          if (c > peakCount) peakCount = c;
        }
        const tfPeak = peakCount >= 12 ? 0.65 : (peakCount / arr.length);
        return Math.max(tfMed, tfP80, tfPeak);
      };
      const median = arr => {
        const s = [...arr].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
      };

      let best = null;
      for (let i = 1; i < clusters.length; i++) {
        const leftClusterEnd = clusters[i - 1].max;
        const rightStart = clusters[i].min;
        const gap = rightStart - leftClusterEnd;
        if (gap < pageW * 0.02) continue; // 太窄，不可能是沟槽
        if (rightStart < pageW * 0.2 || leftClusterEnd > pageW * 0.8) continue; // 沟槽应在页面中段
        /*
         * 【挡掉"表格列冒充双栏"】——这是 Point2RBox-v3 第 8 页（整页大表 Table 1）的根因。
         *
         * 那一页真正的结构是：上半页一张通栏表，下半页通栏正文。表格内部"方法名列（x=76~197）"
         * 与"数字列（x=205~537）"之间恰好有一条 8pt 空白，两个簇的起点被当成了左右栏首，
         * 于是 page 被误判成双栏（分栏线 x=210）。
         * 后果：表格下半页的正文行按"行宽是否越过假分栏线"被劈开——
         *   `…improvement of 3.48%…by ` / `7.05%.`（短尾变独立一段），
         *   `…Point2RBox-v2 (56.86% / 41.`（数字被截断），读序也被打乱。
         *
         * 真双栏的每栏宽度约为半页（A4/Letter 实测 ~230~270pt）；表格列宽只有 ~130pt。
         * 用"右栏起点 − 左栏起点"占页宽的比例一刀切开，两边差一倍，留足余量。
         */
        const colSpan = rightStart - clusters[i - 1].min;
        if (colSpan < pageW * 0.28) continue;
        /*
         * 内容闸门：两侧都必须是"有正文的栏"。表格的一侧通常全是数字
         * （本页右栏 33 行里一个英文词都没有），真双栏两侧都有成句的正文。
         */
        const proseLines = side => rows.filter(r => {
          const letters = r.segs.reduce((sum, sg) => {
            const onSide = side === 'left'
              ? sg.minX <= leftClusterEnd + 8
              : sg.minX >= rightStart - 8;
            if (!onSide) return sum;
            return sum + ((String(sg.text || '').match(/[A-Za-z]/g) || []).length);
          }, 0);
          return letters >= 8;
        }).length;
        if (proseLines('left') < 4 || proseLines('right') < 4) continue;

        const leftEnds = [];
        const rightEnds = [];
        const leftWidths = [];
        const rightWidths = [];
        let leftN = 0;
        let rightN = 0;
        rows.forEach(r => {
          let leftMost = -1;
          let leftMin = Infinity;
          let rightMost = -1;
          let rightMin = Infinity;
          r.segs.forEach(sg => {
            if (sg.minX <= leftClusterEnd + 8 && sg.maxX < rightStart - 10) {
              leftMost = Math.max(leftMost, sg.maxX);
              leftMin = Math.min(leftMin, sg.minX);
            }
            if (sg.minX >= rightStart - 8) {
              rightMost = Math.max(rightMost, sg.maxX);
              rightMin = Math.min(rightMin, sg.minX);
            }
          });
          if (leftMost > 0) {
            leftN++;
            if (r.textLen >= 10) {
              leftEnds.push(leftMost);
              leftWidths.push(leftMost - leftMin);
            }
          }
          if (rightMost > 0) {
            rightN++;
            if (r.textLen >= 10) {
              rightEnds.push(rightMost);
              rightWidths.push(rightMost - rightMin);
            }
          }
        });

        if (leftN < 6 || rightN < 6) continue;
        // 两侧都要"像正文"：两端对齐的正文行外边缘高度集中，图内零散标签则不然
        if (tightFraction(leftEnds) < 0.5) continue;
        if (tightFraction(rightEnds) < 0.5) continue;

        // 两侧都必须存在"接近满栏宽的长行"。
        // 这一条专门挡掉"表格单元格被切成片段"造成的假双栏——那些片段都是短行，
        // 一旦误判成双栏，整页文字会被拆成"先左栏全部、再右栏全部"，读序彻底乱掉。
        const colWidth = colSpan;
        const longLine = w => w >= colWidth * 0.55;
        if (leftWidths.filter(longLine).length < 6) continue;
        if (rightWidths.filter(longLine).length < 6) continue;

        // 两侧正文行越均衡，越像真正的双栏
        const score = Math.min(leftN, rightN);
        if (score <= (best ? best.score : -1)) continue;

        /*
         * 【关键】把这个候选分栏点两侧**真实的空白带**量出来，而不是只记一个"分栏线"。
         *
         * 为什么必须量：分栏线 gutterX 是"左栏行尾中位数 与 右栏行首"的中点，
         * 但**栏内文字的实际起止边**并不等于那条线（实测本文左栏行尾在 x=300、
         * 右栏行首在 x=312，空白带只有 12pt；而 gutterX 算出来是 306，
         * 正落在这 12pt 里）。后续"判断两个 span 是否属于同一行"必须拿这条**空白带**
         * 去比：落在这条带子里的间隙才是"两栏之间的空白"。
         * 早先的写法是"间隙中心离 gutterX 不超过 0.04 页宽"——0.04*612=24.5pt，
         * 比真实的 12pt 空白带还宽，于是判据永远无法成立（改完毫无效果）。
         *
         * 【范围】必须和上面 leftEnds/rightEnds 用同一组判据：**只统计不跨越分割点的片段**。
         * 通栏的标题行、页脚行会横跨分割点，若把它们也算进来，
         * minStartRight 会被标题的左端（x≈97）拉低、maxEndLeft 被页脚右端（x≈511）抬高，
         * 于是"没有空白带"成立 → 整个候选被 continue 掉 → 双栏页被降级成单栏
         * （实测第 1 页因此变成"单栏 56 行"，整页文字被并成一段）。
         */
        let maxEndLeft = 0;   // 左栏文字的右边界（取所有行的最大行尾）
        let minStartRight = Infinity; // 右栏文字的左边界（取所有行的最小行首）
        rows.forEach(r => {
          r.segs.forEach(sg => {
            if (sg.minX <= leftClusterEnd + 8 && sg.maxX < rightStart - 10) {
              if (sg.maxX > maxEndLeft) maxEndLeft = sg.maxX;
            } else if (sg.minX >= rightStart - 8) {
              if (sg.minX < minStartRight) minStartRight = sg.minX;
            }
          });
        });
        if (!(minStartRight > maxEndLeft)) continue; // 两栏文字贴在一起 → 没有可用的空白带

        // 寻找 leftEnds 的强峰值（处理表格混排时 median 被稀释的情况）
        let peakLeftEnd = median(leftEnds);
        let bestPeakCount = 0;
        for (const val of leftEnds) {
          const c = leftEnds.filter(e => Math.abs(e - val) <= Math.max(3.0, val * 0.02)).length;
          if (c > bestPeakCount && c >= 10) {
            bestPeakCount = c;
            peakLeftEnd = val;
          }
        }
        best = {
          score, gutterX: (peakLeftEnd + rightStart) / 2, leftN, rightN,
          gutterStart: maxEndLeft, gutterEnd: minStartRight
        };
      }

      if (!best) return FALLBACK;
      return {
        twoColumn: true, gutterX: best.gutterX, leftN: best.leftN, rightN: best.rightN,
        gutterStart: best.gutterStart, gutterEnd: best.gutterEnd
      };
    };

    const colStruct = detectColumnStructure(spans, pagePdfW);
    const gutterX = colStruct.gutterX;
    const isTwoColumnPage = colStruct.twoColumn;
    const isSingleColumnPage = !isTwoColumnPage;
    // 单栏时把"分栏线"推到页面之外，使所有 span 都归入同一栏
    const effectiveGutterX = isSingleColumnPage ? pagePdfW * 2 : gutterX;
    /*
     * 两栏之间的**空白带**（量出来的实际间隙，见 detectColumnStructure 结尾的说明）。
     * 只有落在带子里的间隙才被认定为"这是左右栏各一行，不是同一行"。
     * 空白带缺失（单栏页、或两栏贴在一起）时退化成"不可用"，该判据自动失效。
     */
    const gutterBandStart = isSingleColumnPage ? Infinity : colStruct.gutterStart;
    const gutterBandEnd = isSingleColumnPage ? Infinity : colStruct.gutterEnd;
    /*
     * 页面基准字号（正文行高）——用**所有 span 高度的中位数**估计，取 5~13pt 的正文区间。
     * 【为什么要它】"这个字形属于哪一行"的容差必须跟着字号走，不能再写死 3.5pt（见 spansToLines）。
     */
    const baseFontSize = (() => {
      const hs = spans
        .map(s => (s._pdfH !== undefined ? s._pdfH : 0))
        .filter(h => h > 5 && h < 13)
        .sort((a, b) => a - b);
      return hs.length ? hs[Math.floor(hs.length / 2)] : 9.5;
    })();
    /**
     * 同一行的纵向容差。
     *
     * 【为什么必须放宽到 0.62em】`_pdfY` 是**基线**，而 pdf.js 给 `√`、`⊤` 这类字形的
     * y 是**外框底边**，天生比正文基线高 3.6~3.8pt（实测第 2 页：`√` 基线 237.27 对整行 241.08
     * 差 3.81pt；`⊤` 256.23 对 252.62 差 3.61pt）。旧容差写死 3.5pt，于是这些字形
     * **被判成独立的一行**，插在上下两行之间：
     *   `line y=256.23 : "⊤"` 夹在 `y=264.17` 与 `y=252.63` 之间。
     * 后果就是用户看到的 `…different input vectors ⊤ withS = Q · K` 与
     * `…stability of gradient √ withSn = S / dk`——公式的根号/转置符号漂到了正文行里。
     * 0.62em（9.5pt 字号 ≈5.9pt）能收下这些 3.6~3.8pt 的偏移，又远小于正文行距（实测 11.5~12pt），
     * 不会把相邻两行并起来。
     */
    const LINE_Y_TOL = Math.max(3.5, baseFontSize * 0.62);
    console.log(
      `[Viewer] 版面：${isSingleColumnPage ? '单栏' : `双栏(分栏线 x=${gutterX.toFixed(0)}` +
        ` 空白带 ${Number(gutterBandStart).toFixed(0)}~${Number(gutterBandEnd).toFixed(0)})`}` +
        `  左${colStruct.leftN || 0}/右${colStruct.rightN || 0}  页宽${pagePdfW.toFixed(0)}`
    );

    // 2.2 先把 span 聚成「物理行」(run)，再算每行的横向跨度。
    // 【关键修复】判断"是否通栏"和"属于哪一栏"必须看**整行**跨度，而不是单个 span。
    // PDF 常把一条图注拆成多个窄 span（"Figure 3." + "Overview of the" + "framework."），
    // 逐个 span 判断会把同一行文字劈进左右两栏——这正是图注被切成左右两截的原因。
    //
    // 【陷阱一】双栏论文里左右两栏的文字常常共享同一个 y 坐标！
    // 所以"同一 y"绝不等于"同一行"：还必须要求横向间隙足够小，
    // 且该间隙不能是那条分栏沟槽——否则左右栏会被并成整页宽的一行，
    // 每行都变成"通栏"，整页正文会被判成图表注并合并成一个巨大段落。
    // 【陷阱二】单栏页**没有沟槽**，此时必须关掉沟槽间隔规则，否则一行正文会被从中间劈成两段。
    const RUN_Y_TOL = 3.5; // 同一行的 y 容差（pt）
    const RUN_GAP_TOL = pagePdfW * 0.041; // 同一行内两个片段允许的最大横向间隙
    const GUTTER_GAP_MIN = pagePdfW * 0.02; // 间隙大于此值且跨越分栏线 → 认定为沟槽，不许并成一行

    const lineGroups = [];
    spans.forEach(s => {
      const y = s._pdfY !== undefined ? s._pdfY : 0;
      const x = s._pdfX !== undefined ? s._pdfX : 0;
      const w = s._pdfW !== undefined ? s._pdfW : 0;
      const sMin = x;
      const sMax = x + w;
      if (s._isRotated) {
        lineGroups.push({ y, minX: sMin, maxX: sMax, spans: [s], isRotated: true });
        return;
      }

      let host = null;
      for (const g of lineGroups) {
        if (g.isRotated) continue;
        if (Math.abs(g.y - y) > RUN_Y_TOL) continue;
        const adjacent = g.spans.some(o => {
          /*
           * 【同一行的两个 span 绝不能横跨两栏之间的空白——这是"左右栏串栏"的总根源】
           *
           * 双栏论文灌满版面后，**左右两栏逐行共享基线**（左栏第 1 行与右栏第 1 行同高，
           * 第 2 行同高……），所以"同 y"完全不足以判定"同一行"。
           * 于是一旦某行的左右两栏片段间隙落进 RUN_GAP_TOL(≈pageW*0.041) 以内，
           * 它就被并成一个 x=[48,564] 的通栏行；并完之后 lineCenterX≈307 正好压在
           * 分栏线 x=306 上，第 4 步"按 center 分左右栏"对整行只能二选一 →
           * **整页正文被切成左右交错的怪段**（实测 arXiv 2012.12556 第 1 页：
           * "1 INTRODUCTION" 的正文段一路吃到右栏，卡片里出现「Theseof networks.」这种残句）。
           *
           * 判据：**用"两栏之间那条空白带"本身**（见 detectColumnStructure 量出的 gutterStart/gutterEnd），
           * 而不是用"间隙宽度"。为什么不能用间隙宽度：
           *   · 本页真实空白带只有 12pt，而 RUN_GAP_TOL 是 25.1pt，靠它拦不住；
           *   · 正文里合法的大间隙反而能到 12.0pt（词距、公式与正文的分离）；
           * 任何"阈值"都夹在这两条之间，换一篇论文立刻失效。
           * 而"空白带落在哪"是**从本页文字的实际起止边量出来的**：真正的沟槽里一个字形都没有，
           * 表格列、公式、词距都不会刚好把整栏的边让开。
           * 单栏页 gutterBandStart/End 退化成 Infinity，此判据自动失效。
           */
          const oMin = o._pdfX !== undefined ? o._pdfX : 0;
          const oMax = oMin + (o._pdfW !== undefined ? o._pdfW : 0);
          const gapStart = Math.min(oMax, sMax);
          const gapEnd = Math.max(oMin, sMin);
          if (gapStart <= gutterBandEnd && gapEnd >= gutterBandStart) {
            return false; // 间隙落在两栏空白带上 → 这是左右栏各一行，不是同一行
          }
          const gap = gapEnd - gapStart;
          if (gap > RUN_GAP_TOL) return false;
          /*
           * 兜底：即使间隙很小，"同一行"也不该跨越超过一行行距的纵向距离。
           * g.y 只记录**建组时第一个 span** 的 y，与后续 span 可以差到 RUN_Y_TOL(3.5pt)，
           * 已足以跨过一条正文行的行距（实测本文 9.5pt 字号、11.5pt 行距），
           * 所以这里逐对比较基线，不能拿组首 y 代替。
           */
          const oy = o._pdfY !== undefined ? o._pdfY : 0;
          const oh = Math.max(o._pdfH !== undefined ? o._pdfH : 0, s._pdfH !== undefined ? s._pdfH : 0) || 9;
          if (Math.abs(oy - y) > Math.max(RUN_Y_TOL, oh * 0.5)) return false;
          return true;
        });
        if (adjacent) {
          host = g;
          break;
        }
      }

      if (!host) {
        host = { y, minX: sMin, maxX: sMax, spans: [] };
        lineGroups.push(host);
      }
      if (sMin < host.minX) host.minX = sMin;
      if (sMax > host.maxX) host.maxX = sMax;
      host.spans.push(s);
    });
    const lineGroupOf = new Map();
    lineGroups.forEach(g => g.spans.forEach(s => lineGroupOf.set(s, g)));

    // 3. 通用学术图表注起始标签正则
    // 覆盖更多期刊写法：Figure/Fig./FIGURE、Table/Tab./TABLE、Extended Data、Supplementary、
    // Box/Algorithm/Scheme/Chart，以及 "(a) Figure 2:" 这种带子图编号前缀的写法。
    // 注意：必须锚定在行首（正文里的 "as shown in Fig. 2" 不会命中，避免把正文误判成图注）。
    const captionLabelRegex =
      /^(?:[(\[](?:[a-h]|\d{1,2})[)\]]\s+)?(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Fig(?:\.|ure)?|Tab(?:\.|le)?|Box|Algorithm|Scheme|Chart|Exhibit|TABLE)(?:\.\s*|\s+)(?:\d+[A-Za-z]?|[IVXLCDM]+)\b(?:\s*[.:：)—–-])?/i;

    // 4. 将 spans 严格按物理分栏分流（先分栏！绝对禁止跨栏同行排序！）
    const topHeaders = [];
    const metadataSpans = [];
    const col1Spans = [];
    const col2Spans = [];
    const crossColumnCaptionSpans = [];
    const footnoteSpans = [];

    /** 分栏线两侧各需越过多少 pt 才算"通栏"（沟槽通常 15~25pt 宽） */
    const GUTTER_CLEARANCE = 15;

    spans.forEach(span => {
      const sx = span._pdfX !== undefined ? span._pdfX : 0;
      const sy = span._pdfY !== undefined ? span._pdfY : 0;
      const sh = span._pdfH !== undefined ? span._pdfH : 9;
      const sw = span._pdfW !== undefined ? span._pdfW : 0;
      const text = (span.textContent || '').trim();

      // 用「整行」的跨度来判定，保证同一行的所有 span 一定进同一栏
      const g = lineGroupOf.get(span);
      const lineMinX = g ? g.minX : sx;
      const lineMaxX = g ? g.maxX : sx + sw;
      const lineWidth = lineMaxX - lineMinX;
      const lineCenterX = (lineMinX + lineMaxX) / 2;

      // 判断是否为通栏大元素（整行横跨左右两栏）
      // 单栏版式下禁用该判定，否则整页正文都会被当成图表注
      const isCrossColumn =
        !isSingleColumnPage &&
        (lineWidth > 320 ||
          (lineMinX < gutterX - GUTTER_CLEARANCE && lineMaxX > gutterX + GUTTER_CLEARANCE));

      if (pageNum === 1 && sy > 660 && (sh > 14 || isCrossColumn)) {
        // 第一页大标题
        topHeaders.push(span);
      } else if (pageNum === 1 && sy >= 600 && (isCrossColumn || (sy > 610 && sh >= 11) || (sy > 620 && text === '*'))) {
        // 第一页作者姓名、所属机构、通栏居中元数据
        metadataSpans.push(span);
      } else if (((sh <= 6.8 && sy < 160) || (sy < 100 && (text.startsWith('*') || text.includes('internship') || text.includes('supported') || text.includes('Corresponding')))) && pageNum === 1) {
        // 第一页底部作者脚注 (Corresponding author / Equal contribution)
        footnoteSpans.push(span);
      } else if (isCrossColumn) {
        // 通栏跨双栏大图表注
        crossColumnCaptionSpans.push(span);
      } else if (lineCenterX < effectiveGutterX) {
        // 100% 纯左栏 (Column 1) - 绝不与右栏混淆！(单栏版式下即"唯一一栏")
        col1Spans.push(span);
      } else {
        // 100% 纯右栏 (Column 2) - 绝不与左栏混淆！
        col2Spans.push(span);
      }
    });

    // 5. 栏内单行组装函数 (按 Y 降序自上而下，同一行按 X 升序自左向右)
    // yTol 由调用方传入（= LINE_Y_TOL，按页面基准字号算），不再写死 3.5pt——原因见 LINE_Y_TOL 的注释
    function spansToLines(spanList, yTol) {
      const tol = yTol || 3.5;
      const sorted = [...spanList].sort((a, b) => {
        const ya = a._pdfY !== undefined ? a._pdfY : 0;
        const yb = b._pdfY !== undefined ? b._pdfY : 0;
        const ha = a._pdfH !== undefined ? a._pdfH : 9;
        const hb = b._pdfH !== undefined ? b._pdfH : 9;
        const effYa = (ha > 18 && (a.textContent || '').trim().length === 1) ? ya + ha - 9 : ya;
        const effYb = (hb > 18 && (b.textContent || '').trim().length === 1) ? yb + hb - 9 : yb;

        if (Math.abs(effYa - effYb) > tol) return effYb - effYa;
        const xa = a._pdfX !== undefined ? a._pdfX : 0;
        const xb = b._pdfX !== undefined ? b._pdfX : 0;
        return xa - xb;
      });

      const lines = [];
      let curLine = null;
      for (const span of sorted) {
        const sy = span._pdfY !== undefined ? span._pdfY : 0;
        const sx = span._pdfX !== undefined ? span._pdfX : 0;
        const sh = span._pdfH !== undefined ? span._pdfH : 9;
        const sw = span._pdfW !== undefined ? span._pdfW : 0;

        if (!curLine || Math.abs(curLine.y - sy) > tol) {
          curLine = { y: sy, h: sh, minX: sx, maxX: sx + sw, spans: [span] };
          lines.push(curLine);
        } else {
          curLine.spans.push(span);
          curLine.minX = Math.min(curLine.minX, sx);
          curLine.maxX = Math.max(curLine.maxX, sx + sw);
          curLine.h = Math.max(curLine.h, sh);
        }
      }
      lines.forEach(l => l.spans.sort((a, b) => (a._pdfX !== undefined ? a._pdfX : 0) - (b._pdfX !== undefined ? b._pdfX : 0)));
      return lines;
    }

    // 6. 分别独立对左栏和右栏组行（彻底杜绝左右栏同行被捏成一句话！）
    const headerLines = spansToLines(topHeaders, LINE_Y_TOL);
    const metadataLines = spansToLines(metadataSpans, LINE_Y_TOL);
    const col1LinesRaw = spansToLines(col1Spans, LINE_Y_TOL);
    const col2LinesRaw = spansToLines(col2Spans, LINE_Y_TOL);
    const crossCaptionLines = spansToLines(crossColumnCaptionSpans, LINE_Y_TOL);
    const footnoteLines = spansToLines(footnoteSpans, LINE_Y_TOL);

    headerLines.forEach(l => l.section = 'header');
    metadataLines.forEach(l => l.section = 'metadata');
    footnoteLines.forEach(l => l.section = 'footnote');

    // 通栏行不能一律当图注！
    // 旧版 `crossCaptionLines.forEach(l => l.section = 'caption')` 把整个通栏桶当成图注，
    // 于是通栏的图表内部文字（框架图里的 "Memory:Past frames…"、箭头乱码等）全被当成图注翻译了。
    // 现在只有"以图注标签开头"的行及其紧跟折行才算图注，其余先留作中性 'cross'，
    // 之后由图表区域后处理决定是图表标签还是正文。
    (function markCrossCaptionBlocks() {
      let inCaption = false;
      let lastY = null;
      let capH = 9;
      let isTableCap = false;
      crossCaptionLines.forEach(line => {
        const text = line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
        if (captionLabelRegex.test(text)) {
          line.section = 'caption';
          inCaption = true;
          isTableCap = /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:\.|le)?|TABLE|Box|Algorithm|Scheme)\b/i.test(text);
          lastY = line.y;
          capH = line.h;
          if (isTableCap && /[.!?。！？]\s*$/.test(text)) {
            inCaption = false;
          }
          return;
        }
        if (inCaption && lastY !== null && Math.abs(lastY - line.y) <= Math.max(capH, 9) * 1.8) {
          line.section = 'caption';
          lastY = line.y;
          if (isTableCap && /[.!?。！？]\s*$/.test(text)) {
            inCaption = false;
          }
          return;
        }
        inCaption = false;
        line.section = 'cross';
      });
    })();

    // 7. 在各自栏目内部，智能识别属于该栏的图表注与图表绘图标签
    function processColumnLines(linesRaw, colName) {
      const processed = [];
      for (let i = 0; i < linesRaw.length; i++) {
        const line = linesRaw[i];
        const lineText = line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();

        if (captionLabelRegex.test(lineText)) {
          /*
           * 【行首出现 "Fig. 3." 不等于它是图注】
           *
           * 正文里引用图号时，引用句正好在行尾折行，于是**下一行以 "Fig. 3." 开头**：
           *   "…An illustration of a sliding window is shown in"
           *   "Fig. 3. In practice, the maximum size of the sliding window…"
           * 旧逻辑只看行首标签，把第二行当成一条新图注，随后 extendCaptionBlocks 顺着
           * 正常行距把**左栏剩下的整块正文全吞进去**（实测 Xu 2020 第 4 页：4) Optimization…
           * 整段变成 caption 卡片，还被排到全页最后 —— 用户看到的就是"段与段的顺序乱"）。
           *
           * 【判据】真正的图注首行上方要么没有正文行（栏顶）、要么隔着图/表或较大的段间空隙。
           * 这里用两条都不用猜内容的条件：
           *   ① 上一行是**满栏正文行**（宽度 ≥ 本栏最宽行的 80%、≥6 个多字母词）；
           *   ② 它与本行只差一个正常行距，且**没有以句末/冒号收尾**（即句子还没说完）。
           * 同时满足 → 这一行是那句正文的续行，不是图注。
           */
          const prevLine = processed[processed.length - 1];
          if (prevLine) {
            const prevText = prevLine.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
            const colMaxW = Math.max(...linesRaw.map(l => l.maxX - l.minX), 0);
            const prevW = prevLine.maxX - prevLine.minX;
            const gapAbove = prevLine.y - line.y;
            const prevWordCount = (prevText.match(/[A-Za-z][A-Za-z'\-]*/g) || []).filter(w => w.length >= 2).length;
            const prevLooksBody = colMaxW > 0 && prevW >= colMaxW * 0.8 && prevWordCount >= 6;
            const prevEndsSentence = /[.!?。！？:：;；]\s*$/.test(prevText);
            // 只有"上一行明显停在半句中间"时才算正文续行（避免把真正的表注挡掉）
            const prevEndsMidSentence =
              /\b(?:in|of|to|on|at|for|from|with|by|as|and|or|the|a|an|is|are|was|were|be|been|being|that|which|this|these|those|shown|see|using|via|into|over|under|between|within|without)\s*$/i.test(
                prevText
              );
            if (
              prevLooksBody &&
              prevEndsMidSentence &&
              !prevEndsSentence &&
              gapAbove > 0 &&
              gapAbove <= Math.max(16, (line.h || 9) * 1.6)
            ) {
              line.section = colName;
              processed.push(line);
              continue;
            }
          }
          // 发现栏内图表注首行 (如 Figure 1: ...)
          /*
           * 【"Table 1 compares …" 是正文引用，不是表格注】——Point2RBox-v3 第 7 页实测：
           * 这一行 99 字、以冒号结尾，下一句延续到第 8 页；它只是正文在说"表 1 比较了…"。
           * 若当表注处理，会去扫描它**上方**的短行（`4.2 Main Results on DOTA-v1.0`），
           * 把章节标题标成 figure-label，标题卡片直接消失。
           */
          const isTableReference =
            /^(?:Tab(?:\.|le)?|TABLE)\s+\d+\s+(?:compares|shows|presents|summarizes|reports|lists|gives|provides)\b/i.test(lineText);
          if (isTableReference) {
            line.section = colName;
            processed.push(line);
            continue;
          }
          line.section = 'caption';
          processed.push(line);
          /*
           * 【表格注的折行吸收必须立刻停】——Point2RBox-v3 第 8 页 Table 1 的根因之一。
           *
           * 表格注 `Table 1 Detection … on the DOTA-v1.0.` 本身以句号结束，**已经完整**；
           * 旧逻辑仍按"行距 ≤ 1.8 倍行高"继续吸收折行，而表格数据行的行距只有 8.6pt，
           * 于是一路把 30 多行表数据全吞成一条 2645 字的 caption 段落
           * （卡片上是几千个数字，还会整段送去翻译）。
           * 表格注以句末标点结束 → 不再吸收；万一表格注是多行（第一行没有句号），
           * 遇到"一行里 3 个以上数字"的数据行也要停（与 extendCaptionBlocks 的口径一致）。
           */
          const isTableCap = /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:\.|le)?|TABLE)\b/i.test(lineText);
          let tableCapDone = isTableCap && /[.!?。！？]\s*$/.test(lineText);

          // 检查该图注上方的若干行是否为图表内部标签 (如 (d), Memory, Read, First 等)
          for (let prevIdx = processed.length - 2; prevIdx >= 0; prevIdx--) {
            const pLine = processed[prevIdx];
            if (pLine.section === 'caption' || pLine.section === 'figure-label') continue;
            const vDist = Math.abs(pLine.y - line.y);
            if (vDist > 260) break;
            const pText = pLine.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
            const isSubfig = /^\(?[a-zA-Z0-9]\)?$/.test(pText);
            const isShortLabel = pText.length <= 50 && !/[.!?。！？]$/.test(pText);
            if (isSubfig || isShortLabel) {
              pLine.section = 'figure-label';
            } else {
              break;
            }
          }

          // 收集后续紧跟的图注折行 (字号相近且行距紧凑)
          const capFontH = line.h;
          let lastCapY = line.y;
          while (i + 1 < linesRaw.length) {
            const nextL = linesRaw[i + 1];
            const nextText = nextL.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
            const vGap = Math.abs(lastCapY - nextL.y);

            if (tableCapDone) break;
            if (captionLabelRegex.test(nextText)) break;
            if (vGap > Math.max(capFontH, 9) * 1.8) break;
            if (Math.abs(nextL.h - capFontH) > 2.0 && nextL.h > capFontH + 1.0) break;
            /*
             * 图注折行里绝不会出现"一行 3 个以上数字"：那是表格数据行。
             * 不加这条时，只要某行被误认成图表注（如 `BoxInst-RBox…` 被 `Box+I` 这种
             * 罗马数字写法命中），后面 30 多行表数据都会以 8.6pt 行距被吞进同一条 caption。
             */
            {
              const numCount = (nextText.match(/(?:^|[^\w.])\d+(?:\.\d+)?/g) || []).length;
              if (numCount >= 3) break;
            }

            nextL.section = 'caption';
            processed.push(nextL);
            lastCapY = nextL.y;
            i++;
            if (isTableCap && /[.!?。！？]\s*$/.test(nextText)) tableCapDone = true;
          }
        } else {
          line.section = colName;
          processed.push(line);
        }
      }
      return processed;
    }

    const col1Lines = processColumnLines(col1LinesRaw, 'col1');
    const col2Lines = processColumnLines(col2LinesRaw, 'col2');

    // 8. 绝对学术双栏阅读顺序：
    // Top Headers -> 作者元信息 (Metadata) -> 通栏大图注 (如果有且靠顶) ->
    // 左栏全部内容从上到下 (Col1) ->
    // 右栏全部内容从上到下 (Col2) ->
    // 脚注与通栏注 (Footnotes)
    let orderedLines = [];
    if (crossCaptionLines.length > 0) {
      const crossY = crossCaptionLines[0].y;
      const colTopY = Math.max(
        col1Lines.length > 0 ? col1Lines[0].y : 0,
        col2Lines.length > 0 ? col2Lines[0].y : 0
      );
      if (crossY > colTopY) {
        orderedLines = [...headerLines, ...metadataLines, ...crossCaptionLines, ...col1Lines, ...col2Lines, ...footnoteLines];
      } else {
        orderedLines = [...headerLines, ...metadataLines, ...col1Lines, ...col2Lines, ...crossCaptionLines, ...footnoteLines];
      }
    } else {
      orderedLines = [...headerLines, ...metadataLines, ...col1Lines, ...col2Lines, ...footnoteLines];
    }

    // 8.4 图注折行补齐。
    // 图注的**最后一行**通常比前几行窄，会被分栏逻辑分进某一栏里，
    // 于是图注尾巴留在正文里（表现为"正文第一段其实是图注的一部分"）。
    // 这里从图注块往下按行距继续吸收折行，遇到行距变大或章节标题就停。
    (function extendCaptionBlocks() {
      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
      /*
       * 【栏宽】给"横向要在图注的范围内"这条判据补上**占比**口径。
       *
       * 【为什么必须有】只看"是否与图注头横向相交"对**通栏**图注毫无约束力：
       * 通栏图注的 minX/maxX 几乎就是整页宽度，于是页面上任何一行都"在范围内"。
       * 实测 Xu 2020 第 4 页（图 3 的图注在图上方、通栏两行，其下左栏是正文、
       * 右栏是**公式**）：
       *   图注头 x=[54,558] → 右栏的 "tion:" 片段（x=[313,331]，只占右栏 7%）被判为
       *   "图注折行"，于是图注吞下右栏公式残渣 `∥ ∑ ∥ ∥ 2 ∥ V`，
       *   而正文前半句（左栏 x=[64,299]）也被吞掉 —— 卡片上就是
       *   「图 3。…红色箭头… • 紧耦合 VIO 结果 ⟦Viz t Pi⟧ 来自自体的状态估计：{ 使用 ⟦∥ ∑ ∥ ∥ 2 ∥ V⟧…」
       *   一句完整的话被从中间劈开、前半句跑进图注（用户反馈的"图注吞正文+公式串进图注"）。
       *
       * 【判据】真正的图注折行会**占满它所在的栏**（图注是整段文字，不是碎片）。
       * 【口径必须是"分流后的栏"】栏宽只能从 col1Spans/col2Spans 量：
       * 行聚类（lineGroups）会把**同一 y 上的左右栏片段并成一条通栏行**（本页图注首行
       * "Fig. 3. An illustration…" 与右栏正文同高 → 并成 x=[54,558]），拿它当栏宽会得到
       * 504pt —— 于是左栏正文的占比算成 0.47（用的是通栏分母），判据完全失效（实测踩过）。
       * 所以下面用 col1Spans/col2Spans 的真实跨度当栏宽：
       *   · 占比 < 0.22 → 不是折行，跳过（`tion:` 18pt / 右栏 245pt = 7%；`{`、`∥`、`∑ ∥ ∥ 2` 同理）；
       *   · 占比够 → 交给上面那条"固定行距上限"决定吸收还是中止（见下）。
       * 单栏页、或某一栏量不到宽度时该判据自动失效（fill = 1）。
       */
      const spanExtent = (list) => {
        let w = 0;
        (Array.isArray(list) ? list : []).forEach(s => {
          const sw = (s._pdfW !== undefined ? s._pdfW : 0);
          if (sw > w) w = sw;
        });
        return w;
      };
      /*
       * 【取不到就退化成"判据失效"】col1Spans / col2Spans 是这一段的**前置变量**，
       * 而本仓库的单测是把这一个 IIFE 单独抽出来跑的（见 viewer-unit 的 T12）——
       * 那里没有这两个数组。所以：量不到栏宽时判据一律返回 1（= 不参与判定），
       * 而不是抛 ReferenceError（实测直接炸掉了整个测试文件）。
       */
      const colExtent = {
        col1: typeof col1Spans !== 'undefined' ? spanExtent(col1Spans) : 0,
        col2: typeof col2Spans !== 'undefined' ? spanExtent(col2Spans) : 0
      };
      /** 这一行占它所在栏宽的比例（取不到栏宽时返回 1 = 判据失效） */
      const fillRatioOf = (line) => {
        const colW = (line.section === 'col2' ? colExtent.col2 : colExtent.col1) || Math.max(colExtent.col1, colExtent.col2);
        if (!colW || !isFinite(colW) || colW <= 0) return 1;
        return (line.maxX - line.minX) / colW;
      };

      const heads = orderedLines.filter(l => l.section === 'caption' && captionLabelRegex.test(textOf(l)));
      heads.forEach(head => {
        const isTableHead = /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:\.|le)?|TABLE|Box|Algorithm|Scheme)\b/i.test(textOf(head));
        if (isTableHead) return; // 表格注下方是表格数据（由 markFigureRegions 识别为 figure-label），绝不能当成图注折行吞进 caption
        const below = orderedLines.filter(l => l !== head && l.y < head.y).sort((a, b) => b.y - a.y);
        let lastY = head.y;
        let capH = head.h;
        /*
         * 【图注折行的行距上限怎么定】老口径是 `prevGap * 1.6`（**连乘**）并且每吸收一行
         * 都把 capH 更新成"当前行的 h"。两个错误叠在一起，就是"通栏图注把下方正文整段吞掉"
         * 的直接原因（Xu 2020 第 4 页实测）：
         *   · 连乘：图注内部行距 8.9pt 一轮就把上限抬到 14.4pt，而"另起一段"的正文行只差 14.2pt
         *     —— 正好从门缝里挤进来；
         *   · capH 长大：这一行的 h 是**整行所有 span 的最大值**，同一条基线上右栏还有公式，
         *     于是 h 变成 10pt，上限跟着涨到 16pt，更深处的正文也被吞进来。
         * 现在上限取「本页行距中位数 × 1.1」与「图注头字号 × 1.5」的较大者：
         *   · 图注内部行距（实测本页 8.9 / 9.0pt）稳过；
         *   · 另起一段的正文行（14.2pt = 行距 + 一个段间空行）被拒；
         *   · 公式行里的极小间隙（实测 1.0pt）也不会把上限压塌 —— 老口径在 STM 第 6 页
         *     正是靠"连乘放大"与"塌缩"两种错误互相抵消才勉强通过，不能依赖。
         *
         * 【为什么自己算行距】normalLineHeight / baseFontSize 都定义在别处，
         * 单测把这一段单独抽出来跑时引用它们会直接 ReferenceError（实测连着踩两次）；
         * 而 orderedLines 本来就是这个函数要遍历的东西，自给自足。
         */
        const gapLimit = (() => {
          const pitch = (() => {
            const perCol = { col1: [], col2: [] };
            orderedLines.forEach(l => {
              if (l.section === 'col1' || l.section === 'col2') perCol[l.section].push(l.y);
            });
            const gaps = [];
            Object.keys(perCol).forEach(k => {
              const ys = perCol[k].sort((a, b) => b - a);
              for (let i = 1; i < ys.length; i++) {
                const d = ys[i - 1] - ys[i];
                if (d >= 4 && d <= 30) gaps.push(d); // 4pt 以下=同一行的碎片，30pt 以上=段落间隔
              }
            });
            if (!gaps.length) return 0;
            gaps.sort((a, b) => a - b);
            return gaps[Math.floor(gaps.length / 2)];
          })();
          return Math.max(Math.max(head.h, 9) * 1.5, pitch * 1.1);
        })();
        for (const line of below) {
          const gap = lastY - line.y;
          if (gap > gapLimit) break;
          if (line.section === 'caption') {
            lastY = line.y;
            continue;
          }
          if (line.section === 'header' || line.section === 'metadata') continue;
          /*
           * 【栏别判据】行已经在别的栏里 → 不可能是这条图注的折行。
           *
           * 为什么必须有：双栏页上，同一 y 附近左右栏各有文字是很正常的，
           * 而图注头只属于其中一栏。实测 Xu 2020 第 4 页第二个图注头
           * （"Fig. 3. In practice, the maximum size…"，x=[54,299]，左栏）：
           * 右栏同一高度上的正文 "represents the residual of VIO results, ensuring the local"
           * 与图注头的行距只有 3.9pt（比图注自身行距 12pt 还小），**行距判据拿它没办法**
           * —— 只看"横向是否相交"时它会连带后面几行一起被吞进图注，
           * 卡片上就出现「图 3。… and robust performance. represents the residual of VIO results…」。
           * 加上这条判据后：右栏的行一个都进不来，左栏的折行照旧被吸收。
           * 通栏图注（自己横跨分栏线）不受影响。
           */
          const headCross = head.maxX - head.minX > (typeof pagePdfW !== 'undefined' ? pagePdfW : 612) * 0.45;
          if (!headCross && line.section !== head.section) continue;
          // 横向要在图注的范围内
          if (line.maxX < head.minX - 10 || line.minX > head.maxX + 10) continue;
          const t = textOf(line);
          if (!t) continue;
          if (/^(\d+(\.\d+)*\.?|[IVXLC]+\.)\s+[A-Z]/.test(t)) break; // 章节标题 → 图注结束
          // 表格数据行（一行里三个以上数字）不是图注文字
          const numCount = (t.match(/(?:^|[^\w.])\d+(?:\.\d+)?/g) || []).length;
          if (numCount >= 3) break;
          /*
           * 占栏比例判据（见上方说明）：
           *   fill < 0.22 → **碎片**，不是折行，跳过。
           *
           * 【为什么只留这一条、不再加"满栏且像正文就 break"】试过，是错的：
           * 图注**尾行**本身常常就是满栏的完整句子——本页尾行
           * "the relative 3-D translation from the result of detection and tracking."
           * 占左栏 96%、71 字、10 个多字母词，任何"像正文"的词数门限都会把它判成正文，
           * 于是尾行被留在正文里（老 bug 的镜像，实测整整绕了两轮才定位）。
           * 真正把"尾行"和"另起一段的正文"分开的是上面那条**固定行距上限**：
           * 尾行与图注上一行只差 9.0pt（同一段的正常行距），而正文行差 14.2pt（跳过一整行）。
           */
          const fill = fillRatioOf(line);
          if (fill < 0.22) continue;
          line.section = 'caption';
          lastY = line.y;
        }
      });
    })();

    // 8.5 图表区域后处理：把图注上方的图表内部内容整片标成 figure-label。
    //
    // 为什么必须在这里做：图注往往是**通栏**的，上面那套 processColumnLines 只在单栏的
    // 行列表里跑，遇不到通栏图注；而图表标签（轴标签、图例、子图编号、乃至 PDF 提取出的
    // 箭头乱码）分散在各栏里，结果全留在正文里被翻译。
    //
    // 做法：以"以图注标签开头"的那一行为基准，往上扫一段带状区域，整片标为图表标签，
    // 一遇到"确定是正文"的行就停下——用"满行宽度"来识别正文，因为正文行是两端对齐的满行，
    // 而图表标签是零散的短行。这样既能整片吃掉图表区域，又不会误伤图注上方的正文段落。
    (function markFigureRegions() {
      const FIG_BAND = 360; // 从图注向外扫多远（pt）
      const pw = typeof pagePdfW !== 'undefined' ? pagePdfW : 612;
      const ph = typeof pagePdfH !== 'undefined' ? pagePdfH : 792;

      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();

      // 各栏的"满行宽度"基准：只用**确定是正文**的行（以句末标点收尾）来标定，
      // 否则图表里那些宽行会把基准抬高，反而让判定失效。
      const colMaxExtent = {};
      orderedLines.forEach(l => {
        if (l.section !== 'col1' && l.section !== 'col2') return;
        const t = textOf(l);
        if (!/[.!?。！？]\s*$/.test(t)) return;
        const w = l.maxX - l.minX;
        if (!colMaxExtent[l.section] || w > colMaxExtent[l.section]) colMaxExtent[l.section] = w;
      });

      /** 这一行能不能确定是正文？（能确定就停止扩展图表区域） */
      const definitelyBody = line => {
        const t = textOf(line);
        if (!t) return false;
        // 表格特征（会议、年份、多重引用、表格竖线）绝非正文句子
        if (/\b(ICLR|CVPR|ICCV|ECCV|NeurIPS|ICML|EMNLP|arXiv|AAAI|ACL)\b/i.test(t)) return false;
        if (/\[\d+\]\s+.*?\b20\d\d\b/.test(t) || t.includes('|')) return false;
        /*
         * 表格数据行：一行里 5 个以上数字、且字母占比很低（本页 Table 1 的数据行有 16 个数字、
         * 字母只占 ~10%）。旧口径用"长度 > 90 就算正文"的兜底，把这类行直接判成正文，
         * 于是 markFigureRegions 一遇到第一行数据就 break，后面 30 多行全都留在正文/图注里。
         * 先把它排除掉，表格区域才能整块标成 figure-label（不翻译、不出卡片）。
         */
        const numTokens = (t.match(/(?:^|[^\w.])\d+(?:\.\d+)?/g) || []).length;
        const lettersInT = (t.match(/[A-Za-z]/g) || []).length;
        if (numTokens >= 5 && lettersInT < t.replace(/\s+/g, '').length * 0.35) return false;

        if (/^(\d+(\.\d+)*\.?|[IVXLC]+\.)\s+[A-Z]/.test(t)) return true; // 章节标题
        if (
          /^(abstract|introduction|related work|background|method|methods|methodology|approach|experiments?|results?|discussion|conclusions?|references)\b/i.test(
            t
          )
        ) {
          return true;
        }
        // 正文行核心特征：栏对齐的满行（两端对齐），宽度接近栏宽（>=82%），且词数丰富
        const w = line.maxX - line.minX;
        const colWidth = (line.section === 'cross') ? (pw * 0.82) : (colMaxExtent[line.section] || pw * 0.42);
        const letters = (t.match(/[A-Za-z]/g) || []).length;
        const words = (t.match(/[A-Za-z][A-Za-z'\-]*/g) || []).length;
        if (w >= colWidth * 0.82 && words >= 8 && letters / Math.max(1, t.length) > 0.6) {
          const wordList = t.toLowerCase().match(/[a-z][a-z'\-]*/g) || [];
          const uniq = new Set(wordList).size;
          if (uniq / wordList.length >= 0.75) return true;
        }
        // 极长且非表格的段落行
        if (t.length > 90 && !t.includes('|')) return true;
        return false;
      };

      // 只把"图注的首行"当作扫描基准（续行不能当基准，否则会把图注自己吃掉）
      const captionHeads = orderedLines.filter(
        l => l.section === 'caption' && captionLabelRegex.test(textOf(l))
      );

      captionHeads.forEach(cap => {
        const capText = textOf(cap);
        const isTable = /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:\.|le)?|TABLE|Box|Algorithm|Scheme)\b/i.test(capText);
        const isTopCross = (cap.maxX - cap.minX > pw * 0.45 || cap.section === 'cross' || (cap.minX > pw * 0.25 && cap.maxX < pw * 0.75)) && cap.y > ph * 0.55;

        if (isTable) {
          // 表格注通常在表格上方：向下扫描表格内容行，标为 figure-label
          const below = orderedLines
            .filter(l => l !== cap && l.y < cap.y && cap.y - l.y <= (isTopCross ? ph : FIG_BAND))
            .filter(l => isTopCross || !(l.maxX < cap.minX - 25 || l.minX > cap.maxX + 25))
            .sort((a, b) => b.y - a.y); // 由近及远向下

          /*
           * 【表格区域的判据必须看内容，不能只看行距】——同一天踩过两次坑：
           *   · 只看"第一行是不是正文"：表头 100+ 字符会被旧 `definitelyBody` 判成正文，
           *     第一行就 break，后面 30 多行数据全留在正文（Point2RBox-v3 第 8 页）；
           *   · 只看"行距是否变大"：表格后面紧挨着的公式/正文（行距 11~14pt）会被整段吞成
           *     figure-label（实测 AOT 第 4 页 3 条式子、STM 第 4 页 3 条式子）。
           * 现在只把**确实是表格行**的行标成 figure-label：数字 >=3 个、或以数字为主、
           * 或表头/分组/表注行；遇到公式或正文立刻停。
           */
          const looksTableLine = t => {
            const nums = (t.match(/(?:^|[^\w.])\d+(?:\.\d+)?/g) || []).length;
            const letters = (t.match(/[A-Za-z]/g) || []).length;
            const nonSpace = t.replace(/\s+/g, '').length;
            if (nums >= 3) return true;
            if (nums >= 1 && letters < nonSpace * 0.45) return true;
            if (/^Methods\b/.test(t)) return true;
            if (/^[▼▽•·]/.test(t)) return true;
            if (/^\s*(?:[*∗†‡]|\d{1,2}\s+[A-Z]{1,3}\s*:)/.test(t)) return true;
            return false;
          };
          let prevY = cap.y;
          for (const line of below) {
            if (prevY - line.y > Math.max(18, (cap.h || 9) * 1.9)) break;
            prevY = line.y;
            const t = textOf(line);
            if (captionLabelRegex.test(t)) break;
            if (line.section === 'footnote' || line.section === 'header' || line.section === 'metadata') break;
            if (!looksTableLine(t)) break;
            line.section = 'figure-label';
          }
        } else {
          // 插图注通常在插图下方：向上扫描图形内部标签与流程图文字，标为 figure-label
          const above = orderedLines
            .filter(l => l !== cap && l.y > cap.y && l.y - cap.y <= (isTopCross ? ph : FIG_BAND))
            .filter(l => isTopCross || !(l.maxX < cap.minX - 25 || l.minX > cap.maxX + 25))
            .sort((a, b) => a.y - b.y); // 由近及远向上

          for (const line of above) {
            if (line.section === 'caption') continue;
            if (line.section === 'header' || line.section === 'metadata') break;
            if (!isTopCross && definitelyBody(line)) break;
            line.section = 'figure-label';
          }
        }
      });
    })();

    // 8.6 最终阅读顺序重排：把"同一条图注/同一张图"的行聚成块，再把块**回填进它所属的那一栏**，
    // 与该栏正文按 y 混排，最终形成"先左栏从上到下、再右栏从上到下"。
    //
    // 为什么必须重排：前面是按"桶"拼接顺序的（col1 → col2 → 通栏），
    // 而一条通栏图注常常只有前几行是通栏的、**最后一行较窄会被分进某一栏**——
    // 于是同一条图注被拆到页面两端，变成两张卡片（表现为"第一个图注和最后一个其实是同一段"）。
    //
    // 【旧实现错在哪】旧版拿"块的底边"与"整页正文的顶边（单一阈值 colTop）"做全局二分：
    //   ① colTop 是**全局单值**，而双栏页两栏正文起点常常不同（实测 STM 第 6 页左栏正文从
    //      y≈139 起、右栏从 y≈422 起），用一个阈值比两栏，必然误判其中一栏；
    //   ② 拿"块的底边"比"正文的顶边"：块越高（Table 2 在左栏从 y=460 一直延伸到 y=247）
    //      底边越低，就被判成"不在正文之上"→ 整块被搬到正文**之后**；
    //   ③ 块不分栏：右栏的 Table 3 底边高，被判成 topBlock 提到正文**之前**，
    //      于是右栏的图表跑到左栏的图表前面。
    //   三者叠加就是用户反馈的"有时候这个段的顺序是乱的"——实测 STM 第 6 页输出为
    //   表1 → 表3图注 → 标题 → 正文 → 表2 → 表2图注（表1、表3的数据行还被并成了同一段）。
    //
    // 【现在的做法】先把块聚成"图表单元"，判栏只用于**单元**，正文行用它自己的 section，
    // 然后**在栏内**按 y 混排。这样不再需要任何全局阈值，两栏的正文起点不同也各自成立；
    // 通栏单元仍按老规矩：真正在正文之上的排最前，其余排在两栏之后、脚注之前。
    (function reorderFigureBlocks() {
      const isColLine = l => (l.section === 'col1' || l.section === 'col2') && l.section !== 'figure-label';
      const colLines = orderedLines.filter(isColLine);
      const pageLines = orderedLines.filter(
        l => l.section === 'cross' || l.section === 'caption' || l.section === 'figure-label'
      );
      if (colLines.length === 0 || pageLines.length === 0) return;

      const heads = orderedLines.filter(l => l.section === 'header' || l.section === 'metadata');
      const feet = orderedLines.filter(l => l.section === 'footnote');

      // 按 y 相邻性聚成块；类型变化或**横向不重叠**就断开。
      // 横向重叠这一条很关键：左右两栏各有一张表的图注，y 往往彼此交错，
      // 若只按 y 聚块，两栏图注的行会被交错混排成一段（实测 STM 第 6 页 Table 1 / Table 3）。
      const sorted = [...pageLines].sort((a, b) => b.y - a.y);
      const blocks = [];
      sorted.forEach(l => {
        // 与**所有仍开放的块**匹配（不能只比最后一个块：左右两栏的图注 y 交错时，
        // 只比最后一个会让同一栏的残留行另开新块，最终两栏图注仍然交错混排）
        let host = null;
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i];
          if (b.section !== l.section) continue;
          if (Math.abs(b.bottomY - l.y) > 30) continue;
          if (!(b.minX <= l.maxX + 20 && l.minX <= b.maxX + 20)) continue;
          host = b;
          break;
        }
        if (host) {
          host.lines.push(l);
          host.bottomY = Math.min(host.bottomY, l.y);
          host.minX = Math.min(host.minX, l.minX);
          host.maxX = Math.max(host.maxX, l.maxX);
        } else {
          blocks.push({
            section: l.section,
            lines: [l],
            topY: l.y,
            bottomY: l.y,
            minX: l.minX,
            maxX: l.maxX
          });
        }
      });

      const colTop = Math.max(...colLines.map(l => l.y));
      const byY = lines => lines.slice().sort((x, y) => y.y - x.y);
      // 单元内的行：块按底边自上而下，块内行也自上而下（与旧的块展平顺序一致）
      const unitLines = u =>
        u.blocks
          .slice()
          .sort((a, b) => b.bottomY - a.bottomY)
          .reduce((acc, b) => acc.concat(byY(b.lines)), []);
      const hOverlap = (a, b) => a.minX <= b.maxX + 20 && b.minX <= a.maxX + 20;
      const straddlesGutter = b =>
        !isSingleColumnPage && b.minX < gutterX - GUTTER_CLEARANCE && b.maxX > gutterX + GUTTER_CLEARANCE;

      // ---- 先把"块"聚成"图表单元" ----
      // 【为什么块之上还要一层】一张横跨两栏的大图（实测 STM 第 3 页 Figure 2），
      // 它的标签会被分栏逻辑劈到左右两栏、图注又常常是通栏的，于是**同一张图**变成好几个块。
      // 若按块各自决定位置，左标签被当左栏块、右标签被当右栏块，图注被当通栏块排到最前——
      // 结果正文被插进图的中间（实测"标签 → 正文 → 标签"）。
      // 只有把属于同一张图表的块当成**一个整体**，才能既不被拆散、又能整体决定它排在正文之前还是之后。
      const FIG_UNIT_GAP = 120; // 约 10 行正文，够跨过图注与图之间的空隙

      /**
       * 两个块能不能算同一张图表？三条规矩，都是被真实页面逼出来的：
       *  ① 上块是图注 → 不与下块合并。这些论文的图注一律在内容**下方**，
       *     所以图注的下面是"另一张图表"。没有这条，STM 第 6 页 Table 2 的数据行
       *     会被并进 Table 1 的单元、STM 第 7 页整页的图表会被并成一个巨块拖到页尾。
       *  ② 下块是图注 → 合并（图注紧跟它的数据行/图）。
       *  ③ 两块都是图表内容 → 中间**夹着**图注就不能合并：
       *     实测 STM 第 7 页 Figure 4 的右半在 y≈534、Table 5 的数据行在 y≈460，
       *     两者只差 74pt，中间正好是 Figure 4 的图注——夹了图注就是两张不同的图表。
       */
      const sameFigureUnit = (a, b) => {
        const [upper, lower] = a.topY >= b.topY ? [a, b] : [b, a];
        const gap = upper.bottomY - lower.topY;
        if (gap < 0 || gap > FIG_UNIT_GAP) return false;
        if (!hOverlap(a, b)) return false;
        if (upper.section === 'caption') return false; // ①
        if (lower.section === 'caption') return true; // ②
        const x1 = Math.min(a.minX, b.minX); // ③
        const x2 = Math.max(a.maxX, b.maxX);
        return !blocks.some(
          c =>
            c.section === 'caption' &&
            hOverlap(c, { minX: x1, maxX: x2 }) &&
            c.topY <= upper.bottomY + 1 &&
            c.bottomY >= lower.topY - 1
        );
      };

      const parent = blocks.map((_, i) => i);
      const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      const union = (i, j) => {
        const a = find(i);
        const b = find(j);
        if (a !== b) parent[b] = a;
      };
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          if (sameFigureUnit(blocks[i], blocks[j])) union(i, j);
        }
      }
      const units = [];
      const unitOf = new Map();
      blocks.forEach((b, i) => {
        const root = find(i);
        if (!unitOf.has(root)) {
          const u = { blocks: [], minX: Infinity, maxX: -Infinity, topY: -Infinity, bottomY: Infinity };
          unitOf.set(root, u);
          units.push(u);
        }
        const u = unitOf.get(root);
        u.blocks.push(b);
        u.minX = Math.min(u.minX, b.minX);
        u.maxX = Math.max(u.maxX, b.maxX);
        u.topY = Math.max(u.topY, b.topY);
        u.bottomY = Math.min(u.bottomY, b.bottomY);
      });

      // 单元归栏：只要含"整个横跨分栏线"的块、或它的块分布在分栏线两侧，就算通栏单元。
      // 单栏页一律算 col1——否则一个整页宽单元的"中心"会正好贴着 gutterX 左右摇摆。
      const colOfUnit = u => {
        if (isSingleColumnPage) return 'col1';
        let left = false;
        let right = false;
        let cross = false;
        u.blocks.forEach(b => {
          if (straddlesGutter(b)) cross = true;
          else if ((b.minX + b.maxX) / 2 < gutterX) left = true;
          else right = true;
        });
        if (cross || (left && right)) return 'cross';
        return left ? 'col1' : 'col2';
      };

      // 栏内条目：正文行用自己参与排序；图表单元用它的**顶边**参与排序
      // （单元内保持自上而下），于是"表2数据行(460→247) → 表2图注(222) → 左栏正文(139)"能自然排对。
      const items = { col1: [], col2: [] };
      const crossUnits = [];
      units.forEach(u => {
        const c = colOfUnit(u);
        if (c === 'cross') {
          crossUnits.push(u);
          return;
        }
        items[c].push({ y: u.topY, lines: unitLines(u) });
      });
      colLines.forEach(l => items[l.section === 'col2' ? 'col2' : 'col1'].push({ y: l.y, lines: [l] }));

      // 整个单元都位于正文之上（比的是单元的**最下边**，留 8pt 容差：
      // 图注尾行常与正文首行齐平）→ 排在最前；
      // 其余通栏单元（页中、页底的通栏图注）排在两栏之后、脚注之前。
      const topCross = crossUnits.filter(u => u.bottomY > colTop - 8).sort((a, b) => b.topY - a.topY);
      const restCross = crossUnits.filter(u => u.bottomY <= colTop - 8).sort((a, b) => b.topY - a.topY);
      const flat = us => us.reduce((acc, u) => acc.concat(unitLines(u)), []);
      const emitCol = c =>
        items[c]
          .slice()
          .sort((a, b) => b.y - a.y)
          .reduce((acc, it) => acc.concat(it.lines), []);

      orderedLines = [
        ...heads,
        ...flat(topCross),
        ...emitCol('col1'),
        ...emitCol('col2'),
        ...flat(restCross),
        ...feet
      ];
    })();

    /*
     * ============ 8.7 把"同一视觉行上的公式碎片"并回正文行 ============
     *
     * 【为什么必须有这一步】PDF 文本层里，一行正文与它中间/旁边的公式**不是一条 line**：
     *   · 公式的分母比正文基线低 8pt、上标高 5pt，超出 LINE_Y_TOL，
     *     于是 `∥`、`z`、`t`、`i` 各自成"行"，按 y 排序后**插进正文行之间**；
     *   · 这些碎片又被行间公式判定交替标成 blockMath / 非 blockMath，
     *     段落主循环在每个交界处断段 —— 一段完整解释会变成十几张卡片，
     *     顺序还是按碎片基线排的（实测 Xu 2020 第 4 页：46 段里有 20 多段是公式碎片）。
     *
     * 【做法】只看几何：相邻（同栏）两条 line 的**纵向范围**有 ≥2pt 重叠，
     * 且其中至少一条是"公式行"（没有两个以上真词），就把它们并成一条视觉行；
     * 合并后 span 按**原始行序（上→下）→ 行内 x（左→右）**排列 —— 这个顺序就是
     * commitParagraph 拼 cleanText / charMap 的顺序，于是正文与公式的先后关系恢复正确。
     *
     * 整块公式（式(5)、矩阵）的碎片之间纵向范围同样重叠，会被并成**一条** line，
     * 段落主循环自然只产出一张公式卡片；下面的 __mathGroup 让它在行间公式判定里
     * 稳定判为公式（碎片里有 `min`、`elements` 这类单个词，旧判据会来回跳）。
     */
    (function mergeVisualMathRows() {
      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
      const realWords = t =>
        (t.match(/[A-Za-z][A-Za-z'\-]*/g) || []).filter(w => w.length >= 3 && /[a-z]/.test(w));

      /** 这一行像不像公式碎片？（真词 < 2 个，且有符号/零散字母） */
      const isMathish = line => {
        const t = textOf(line);
        if (!t) return false;
        // 以冒号收尾的是正文（如跨栏折词剩下的 `tion:`），不能被公式行"吸"过去
        if (/:\s*$/.test(t)) return false;
        const bare = t.replace(/\(\s*\d{1,3}\s*\)/g, ' ').replace(/\[\s*\d{1,3}\s*\]/g, ' ');
        if (realWords(bare).length >= 2) return false;
        const letters = (bare.match(/[A-Za-z]/g) || []).length;
        const symbols = (bare.match(/[^A-Za-z0-9\s]/g) || []).length;
        return symbols > 0 || letters <= 2;
      };

      const out = [];
      let group = null;
      const start = line => {
        group = {
          section: line.section,
          lines: [line],
          mathLines: isMathish(line) ? 1 : 0,
          top: line.y + (line.h || 0),
          bottom: line.y
        };
      };
      const flush = () => {
        if (!group) return;
        if (group.lines.length === 1) {
          out.push(group.lines[0]);
          group = null;
          return;
        }
        /*
         * 【组内顺序】原始行序是"按基线 y 排的碎片序"，公式的上标行会插到正文行前面，
         * 直接拼接会得到「‖z‖ 是距离残差 d k ij − x̂ …」这种符号与正文交错的结果。
         *
         * 做法：以**含 ≥2 个词的行**为视觉行锚点（它们是这段真正的正文行），
         * 其余碎片行按纵向重叠挂到最近的锚点；同一视觉行内再按 x 从左到右。
         * 公式碎片之间谁先谁后不影响阅读（它们会被裁图整块显示），
         * 但**正文必须排在它左边/右边的公式之后或之前**，这一步就是为此。
         */
        const wordCount = t => (t.match(/[A-Za-z]{2,}/g) || []).length;
        const proseTextOf = line =>
          line.spans
            .filter(s => !(s && s._mathInfo && s._mathInfo.math))
            .map(s => (s.textContent || '').trim())
            .join(' ')
            .trim();
        const mainBaselineOf = line => {
          const mainSpans = line.spans.filter(
            s => (s._pdfH || 0) >= 9 && !isCombiningMark((s.textContent || '').trim())
          );
          if (!mainSpans.length) return line.y;
          return mainSpans[0]._pdfY !== undefined ? mainSpans[0]._pdfY : line.y;
        };
        const proseAnchors = group.lines.filter(l => wordCount(proseTextOf(l)) >= 1);
        const anchors = [...proseAnchors];
        group.lines.forEach(l => {
          if (anchors.includes(l)) return;
          const hasMainSize = l.spans.some(
            s => (s._pdfH || 0) >= 9 && !isCombiningMark((s.textContent || '').trim())
          );
          if (hasMainSize && anchors.every(a => Math.abs(mainBaselineOf(a) - mainBaselineOf(l)) > 5.5)) {
            anchors.push(l);
          }
        });
        if (anchors.length === 0 && group.lines.length > 0) {
          anchors.push(group.lines[0]);
        }
        let spans = [];
        const rows = anchors
          .slice()
          .sort((a, b) => mainBaselineOf(b) - mainBaselineOf(a))
          .map(a => ({ y: mainBaselineOf(a), top: a.y + (a.h || 0), spans: [...a.spans] }));
        group.lines
          .filter(l => !anchors.includes(l))
          .slice()
          .sort((a, b) => {
            const da = Math.min(...rows.map(r => Math.abs(r.y - mainBaselineOf(a))));
            const db = Math.min(...rows.map(r => Math.abs(r.y - mainBaselineOf(b))));
            return da - db;
          })
          .forEach(l => {
            const lTop = l.y + (l.h || 0);
            const lBaseY = mainBaselineOf(l);
            const lRunIds = new Set(
              l.spans.map(s => s && s._mathInfo && s._mathInfo.runId).filter(id => id !== null && id !== undefined)
            );
            let best = null;
            let bestDist = Infinity;
            if (lRunIds.size > 0) {
              rows.forEach(r => {
                const d = Math.abs(r.y - lBaseY);
                if (d <= 7.0 && d < bestDist && r.spans.some(s => s && s._mathInfo && lRunIds.has(s._mathInfo.runId))) {
                  bestDist = d;
                  best = r;
                }
              });
            }
            if (!best) {
              rows.forEach(r => {
                const d = Math.abs(r.y - lBaseY);
                if (d <= 7.0 && d < bestDist) {
                  bestDist = d;
                  best = r;
                }
              });
            }
            if (best) {
              best.spans.push(...l.spans);
              best.top = Math.max(best.top, lTop);
            } else {
              rows.push({ y: lBaseY, top: lTop, spans: [...l.spans] });
            }
          });
        rows.sort((a, b) => b.y - a.y);
        rows.forEach(r => r.spans.sort((a, b) => (a._pdfX || 0) - (b._pdfX || 0)));
        rows.forEach(r => r.spans.forEach(s => spans.push(s)));
        const allText = group.lines.map(textOf).join(' ');
        const line = {
          // y 取**最后一行**：段落主循环只用它算与下一行的行距（取顶行会把行距算大，误断段）
          y: group.lines[group.lines.length - 1].y,
          h: Math.max(...group.lines.map(l => l.h || 0)),
          minX: Math.min(...group.lines.map(l => l.minX)),
          maxX: Math.max(...group.lines.map(l => l.maxX)),
          spans,
          section: group.section
        };
        // 整块都是公式（只有零星单个词，如 min / elements）→ 强制按公式行处理
        const eqNumberInText = /(?:^|\s)\(\s*\d{1,3}\s*\)(?:\s|$)/.test(allText);
        const endsWithEqNumber = /\(\s*\d{1,3}\s*\)\s*$/.test(allText);
        const rightEdge = Math.max(...group.lines.map(l => l.maxX));
        const fewWords =
          realWords(allText).length < 3 &&
          (allText.match(/[A-Za-z]{2,}/g) || []).length < 3 &&
          !/[.!?。！？]\s*$/.test(allText);
        /*
         * 编号式子的判据单独一条：式(3)/(4)/(5) 的碎片里有 `bi`、`zDT`、`det` 这些
         * 两三个字母的记号，`isMathish` 会把整条式子判成"有单词"，
         * 但它的编号贴在右栏边缘、整块没有成句正文 —— 证据足够，按公式段处理。
         */
        const numberedFormula =
          (endsWithEqNumber && realWords(allText).length < 6 && rightEdge > 500) ||
          // 式(5) 的编号在第二个 ∑ 行尾（不是整块最后一行），用"块内出现独立编号"兜住
          (eqNumberInText && realWords(allText).length < 8 && !/[.!?。！？]\s*$/.test(allText));
        if (group.mathLines > 0 && group.mathLines < group.lines.length) {
          line.__mergedMath = true;
        }
        if ((group.mathLines > 0 && fewWords) || numberedFormula) {
          line.__mathGroup = true;
          if (rows.length > 1) line.__mergedFormulaBlock = true;
        }
        out.push(line);
        group = null;
      };

      orderedLines.forEach(line => {
        // 8.65 拆出来的符号表行已经是一行一条，绝不能再被视觉行合并拆开/并走
        if (line.__noMerge) {
          flush();
          out.push(line);
          return;
        }
        const mergeable = line.section === 'col1' || line.section === 'col2';
        if (!mergeable) {
          flush();
          out.push(line);
          return;
        }
        if (!group || group.section !== line.section) {
          flush();
          start(line);
          return;
        }
        const top = line.y + (line.h || 0);
        const bottom = line.y;
        const overlap = Math.min(group.top, top) - Math.max(group.bottom, bottom);
        // 至少一条是公式行才合并：两行普通正文纵向"重叠"只可能是字高估计误差，不能并
        const mathLink = isMathish(line) || group.mathLines > 0;
        /*
         * 【下标/上标可以"够"过来】式(1) 的 `b_i` 在基线下 11.8pt（嵌套下标），
         * 与式子的行框没有重叠，只差一点空隙；但它是公式碎片（isMathish），
         * 且与式子底边只差 1.8pt。允许这种**公式碎片**跨过极小空隙并入，
         * 但下一行如果是正文（"Together with…"）则绝不并——否则会把正文吞进公式。
         */
        const bridgeGap = group.bottom - line.y;
        const canBridge = group.mathLines > 0 && isMathish(line) && bridgeGap > 0 && bridgeGap <= 13;
        if ((overlap >= 2 && mathLink) || canBridge) {
          group.lines.push(line);
          group.top = Math.max(group.top, top);
          group.bottom = Math.min(group.bottom, bottom);
          if (isMathish(line)) group.mathLines++;
        } else {
          flush();
          start(line);
        }
      });
      flush();
      orderedLines = out;
    })();

    /*
     * ============ 8.75 算法块 / 页底脚注 / 漂浮的行内公式碎片 ============
     *
     * 这三类都是 1312.6114（VAE）第 4–5 页暴露出来的真问题：
     *   · Algorithm 1 伪代码被当正文送翻译，模型吐回 `\leftarrow` / `\nabla…` 原样显示；
     *   · 页底脚注 `1 Note that … dz = ∏_i dz_i` 被并进上一段，成了句对里的第 5 句；
     *   · 行内公式的 `∫` / `∏` 基线比正文高 8pt，被切成独立一行，
     *     于是正文里公式位置错乱、译文里出现裸 `∫` / `p 0`。
     */
    (function markAlgorithmBlocks() {
      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
      const hRules = (graphics && Array.isArray(graphics.hLines)) ? graphics.hLines : [];
      const wideRule = r => (r.x2 - r.x1) >= pagePdfW * 0.45;
      const out = [];
      for (let i = 0; i < orderedLines.length; i++) {
        const line = orderedLines[i];
        if (!/^Algorithm\s+\d+/i.test(textOf(line))) {
          out.push(line);
          continue;
        }
        line.section = 'figure-label';
        line.__algorithm = true;
        out.push(line);

        // 1) 先按缩进/关键字收集伪代码行（阈值随正文字号走，不写死 22pt）
        const candidates = [];
        let lastY = line.y;
        let j = i + 1;
        for (; j < orderedLines.length; j++) {
          const next = orderedLines[j];
          const gap = lastY - next.y;
          if (gap <= 0 || gap > bodyFontSize * 2.2) break;
          const t = textOf(next);
          const indented = next.minX > line.minX + bodyFontSize * 0.35;
          const keyword = /^(repeat|until|return|for|if|else|then|end|Input:|Output:|\d+:)/i.test(t);
          const captionContinuation = gap <= bodyFontSize * 1.5 && Math.abs(next.minX - line.minX) < bodyFontSize * 0.6 && !/[.!?]\s*$/.test(textOf(line));
          if (!indented && !keyword && !captionContinuation) break;
          candidates.push(next);
          lastY = next.y;
        }

        /*
         * 2) 有矢量框时以框为准：Algorithm 框通常是"上横线 + 底部横线"，
         * 比缩进/关键字稳得多（跨模板、跨字号都成立）。
         * 上框线在表题上方 3 个字号内，下框线在最后一行伪代码下方 2 个字号内。
         */
        const topRule = hRules
          .filter(r => wideRule(r) && r.y >= line.y - 1 && r.y - line.y <= bodyFontSize * 3)
          .sort((a, b) => b.y - a.y)[0];
        const bottomRule = hRules
          .filter(r => wideRule(r) && r.y <= lastY + 1 && lastY - r.y <= bodyFontSize * 2)
          .sort((a, b) => b.y - a.y)[0];

        let endIdx = j - 1;
        if (topRule && bottomRule) {
          for (let k = i; k < orderedLines.length; k++) {
            const l = orderedLines[k];
            if (l.y > topRule.y + 1.2) continue;
            if (l.y < bottomRule.y - 1.2) break;
            l.section = 'figure-label';
            l.__algorithm = true;
            if (!out.includes(l)) out.push(l);
            endIdx = k;
          }
        } else {
          candidates.forEach(l => {
            l.section = 'figure-label';
            l.__algorithm = true;
            out.push(l);
          });
          endIdx = i + candidates.length;
        }
        i = endIdx;
      }
      orderedLines = out;
    })();

    (function markBottomFootnotes() {
      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
      const hRules = (graphics && Array.isArray(graphics.hLines)) ? graphics.hLines : [];
      /*
       * 脚注分隔线：页底、短、靠左，长度远小于通栏正文。
       * 这是期刊/LaTeX 模板里最稳定的脚注信号，比"y<96"通用得多。
       */
      const footRule = hRules
        .filter(r => {
          const w = r.x2 - r.x1;
          const nearLeft = Math.abs(r.x1 - pageStats.leftMargin) <= bodyFontSize * 3;
          const noGrid = !((graphics && graphics.vLines) || []).some(v =>
            v.y1 < r.y && v.y2 > r.y && v.x >= r.x1 - 2 && v.x <= r.x2 + 2
          );
          return r.y > 30 && r.y < pagePdfH * 0.22 && w >= 20 && w <= pagePdfW * 0.5 && nearLeft && noGrid;
        })
        .sort((a, b) => b.y - a.y)[0];
      const footTop = footRule ? footRule.y + 1.2 : pagePdfH * 0.15;
      const out = [];
      for (let i = 0; i < orderedLines.length; i++) {
        const line = orderedLines[i];
        const first = line.spans[0];
        const marker = first ? String(first.textContent || '').trim() : '';
        const markerH = Number(first && first._pdfH) || 0;
        const isMarker = /^(?:\d{1,2}|[*∗†‡])$/.test(marker) && (markerH <= bodyFontSize * 0.78 || /[*∗†‡]/.test(marker));
        const inZone = line.y < footTop;
        // 有分隔线：线下的文字就是脚注；没有线：才退回"上标数字 + 页底区域"
        if (!inZone || (!footRule && !isMarker)) {
          out.push(line);
          continue;
        }
        line.section = 'footnote';
        out.push(line);
        let j = i + 1;
        for (; j < orderedLines.length; j++) {
          const next = orderedLines[j];
          const gap = out[out.length - 1].y - next.y;
          if (gap <= 0 || gap > bodyFontSize * 1.35 || next.y < 30) break;
          if (next.maxX < line.minX - bodyFontSize * 1.5 || next.minX > line.maxX + bodyFontSize * 1.5) break;
          if (next.section === 'header' || next.section === 'metadata') break;
          next.section = 'footnote';
          out.push(next);
        }
        i = j - 1;
      }
      orderedLines = out;
    })();

    (function mergeDisplacedMathFragments() {
      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
      const isMathOnly = line => {
        const t = textOf(line);
        if (!t) return false;
        const letters = (t.match(/[A-Za-z]/g) || []).length;
        return letters <= 2 && line.spans.some(s => s && s._mathInfo && s._mathInfo.math);
      };
      const isProse = line => ((textOf(line).match(/[A-Za-z]{2,}/g) || []).length >= 3);
      const maxDy = bodyFontSize * 1.05;
      const removed = new Set();
      orderedLines.forEach(line => {
        if (!isProse(line)) return;
        if (!(line.section === 'col1' || line.section === 'col2')) return;
        // 只向上找"一个大字号以内"的纯数学碎片（∫ / ∏ / ∑ 的基线比正文高）
        const frags = orderedLines.filter(m =>
          m !== line &&
          !removed.has(m) &&
          m.section === line.section &&
          m.y > line.y && m.y - line.y <= maxDy &&
          isMathOnly(m) &&
          (m.maxX - m.minX) < pagePdfW * 0.7 &&
          m.minX <= line.maxX + bodyFontSize * 3 && line.minX <= m.maxX + bodyFontSize * 3
        );
        if (!frags.length) return;
        frags.forEach(m => removed.add(m));
        line.spans = line.spans
          .concat(...frags.map(m => m.spans))
          .sort((a, b) => (Number(a._pdfX) || 0) - (Number(b._pdfX) || 0));
        line.minX = Math.min(line.minX, ...frags.map(m => m.minX));
        line.maxX = Math.max(line.maxX, ...frags.map(m => m.maxX));
        line.h = Math.max(line.h || 0, ...frags.map(m => m.h || 0));
      });
      if (removed.size) orderedLines = orderedLines.filter(l => !removed.has(l));
    })();

    (function markInlineFootnoteRefs() {
      /*
       * 正文里的上标脚注引用（`Therefore^1,`）不是正文内容：字号约正文的 0.7，
       * 基线比本行高 2~5pt。阈值为正文比例，不写死 7.5pt。
       */
      orderedLines.forEach(line => {
        if (line.section !== 'col1' && line.section !== 'col2') return;
        line.spans.forEach(span => {
          const t = String(span.textContent || '').trim();
          if (!/^\d{1,2}$/.test(t)) return;
          if (span._mathInfo && span._mathInfo.math) return;
          const h = Number(span._pdfH) || 0;
          const dy = (Number(span._pdfY) || 0) - (Number(line.y) || 0);
          if (h > 0 && h <= bodyFontSize * 0.78 && dy >= bodyFontSize * 0.2 && dy <= bodyFontSize * 0.6) span._footnoteRef = true;
        });
      });
    })();

    /*
     * ============ 8.8 符号表 / 术语表（NOMENCLATURE）整块作为版面裁图 ============
     *
     * 【为什么不再逐行拆】符号表是"左列符号 + 右列多行解释"的隐式表格，符号的上下标
     * 会跨到上一行/下一行；按 y 或字符顺序硬拆，都会把矩阵/上下标劈开（实测拆出来的
     * 行首是 `(ˆ`、`·)` 这种半个符号）。这种表最可靠的呈现就是**按版面原样裁图**：
     * 一行不差，读者看原图即可；中文卡片只给一句说明，不再产出错位的译文。
     */
    (function mergeNotationTableBlocks() {
      const textOf = line => line.spans.map(s => (s.textContent || '').trim()).join(' ').trim();
      const isHead = t => /^(NOMENCLATURE|NOTATION|NOTATIONS|SYMBOLS|LISTOFSYMBOLS|LISTOFNOTATIONS|ABBREVIATIONS)$/i.test(t.replace(/\s+/g, ''));
      const isSection = t => /^[A-Z]\.\s+[A-Z]/.test(t) && t.length <= 90;
      const out = [];
      for (let idx = 0; idx < orderedLines.length; idx++) {
        const head = orderedLines[idx];
        out.push(head);
        if (!isHead(textOf(head))) continue;
        const body = [];
        let lastY = head.y;
        let j = idx + 1;
        for (; j < orderedLines.length; j++) {
          const l = orderedLines[j];
          if (l.section !== head.section) break;
          if (isSection(textOf(l))) break;
          if (lastY - l.y > 70) break;
          body.push(l);
          lastY = l.y;
        }
        if (body.length < 2) continue;
        const spans = [];
        body.forEach(l => {
          [...l.spans].sort((a, b) => (Number(a._pdfX) || 0) - (Number(b._pdfX) || 0)).forEach(s => spans.push(s));
        });
        out.push({
          y: body[body.length - 1].y,
          h: Math.max(...body.map(l => Number(l.h) || 0)),
          minX: Math.min(...body.map(l => l.minX)),
          maxX: Math.max(...body.map(l => l.maxX)),
          spans,
          section: head.section,
          __noMerge: true,
          __forceNewPara: true,
          __mergedMath: true,
          __notationTable: true
        });
        idx = j - 1;
      }
      orderedLines = out;
    })();

    /*
     * ============ 8.75 无规则线表格：靠"列网格 + 纯数字列"认出来 ============
     *
     * 【问题】`测试三 p5` 有一张评分表（评价维度 / 分值 / 关注点），既没有横线也没有竖线，
     * 更没有 "Table N" 图注 —— markFigureRegions 只从图注往下扫，于是 6 行表格被当成正文，
     * 还和后面的参考文献并在同一个 1402 字的段落里（基准里的 huge-body 就是这么来的）。
     *
     * 【判据】不猜"看起来像表格"，只认两条确定性信号（都不看具体论文）：
     *   ① **列网格**：同一栏里连续若干行，都在同一个 x 起点上有第二个单元格。
     *      单元格切分用"行内空隙 ≥1.1em"——正文两端对齐的词距只有 0.2~0.3em，
     *      永远切不出第二格；表格的列间距是 20pt 级别。
     *   ② **纯数字列**：那一列的大部分单元格是 `15` / `25` / `3.2` / `87%` 这种纯数字。
     *      这是"表格"最硬的语言学证据：散文里不会有一列对齐的数字。
     *      带括号的 `(3)` 是公式编号，不算数字（正则里不允许括号）。
     *
     * 命中的行改成 figure-label：不送翻译、不出卡片（左侧 PDF 照旧显示），
     * 段落聚合在这一段前后自然断开，表格后面的正文也不会再被并进同一段。
     *
     * 【为什么不会误伤】
     *   · 散文行切不出第二个单元格（行内没有 1.1em 的空隙）；
     *   · 公式行的第二格是 `(3)` 这种带括号的编号 → 不是数字列；
     *   · 列网格要求**连续 ≥3 行**同一锚点 + 数字占比 ≥60%，零星对齐（参考文献里
     *     的 `[n]` 与折行 URL）凑不成一列；
     *   · 算法块、符号表已经各自成段，直接跳过。
     */
    (function markBorderlessTables() {
      const X_TOL = bodyFontSize * 0.9; // 同一列的 x 抖动容差
      const NUM_RE = /^[-−+]?\d{1,6}(?:[.,]\d+)?\s*%?$/;
      const isNum = t => NUM_RE.test(String(t || '').trim());
      const textOfLine = l => l.spans.map(s => String(s.textContent || '')).join(' ').trim();

      /*
       * 候选行段：同一栏、纵向间隙不超过 MAX_GAP 的连续行。
       *
       * 【MAX_GAP 为什么必须是页面自适应】表格行距普遍是正文的 1.5~2.5 倍，
       * 而 `bodyFontSize` 估的是**字号**不是行距——中文 PDF 里 12pt 的表格行，
       * 字号统计出来常常只有 8（中文字体的 bbox 高度偏小）。实测这张评分表行距 26pt、
       * bodyFontSize 8，按 3.2em（25.6pt）切，每一行都会被切成独立行段，永远凑不够 3 行。
       * 所以取「本页同行区相邻行的间距中位数 × 2」与「3.4em」里更大的那个：
       * 行距正常的页用后者，行距偏大的页用前者。
       */
      const pageGaps = [];
      for (let i = 1; i < orderedLines.length; i++) {
        const a = orderedLines[i - 1];
        const b = orderedLines[i];
        if (!a || !b || a.section !== b.section) continue;
        const g = Math.abs((Number(a.y) || 0) - (Number(b.y) || 0));
        if (g > 1 && g < pagePdfH * 0.3) pageGaps.push(g);
      }
      pageGaps.sort((a, b) => a - b);
      const medianGap = pageGaps.length ? pageGaps[Math.floor(pageGaps.length / 2)] : bodyFontSize * 1.6;
      const MAX_GAP = Math.max(bodyFontSize * 3.4, medianGap * 2);

      const groups = [];
      let curGroup = null;
      orderedLines.forEach(line => {
        if (!line || !line.spans || line.spans.length === 0) {
          curGroup = null;
          return;
        }
        const sec = line.section;
        if (sec !== 'col1' && sec !== 'col2' && sec !== 'cross') {
          curGroup = null;
          return;
        }
        if (line.__notationTable || line.__algorithm || line.__forceNewPara) {
          curGroup = null;
          return;
        }
        const prev = curGroup ? curGroup[curGroup.length - 1] : null;
        if (!prev || Math.abs((Number(prev.y) || 0) - (Number(line.y) || 0)) > MAX_GAP) {
          curGroup = [line];
          groups.push(curGroup);
        } else {
          curGroup.push(line);
        }
      });

      let markedRows = 0;
      let markedTables = 0;
      groups.forEach(group => {
        if (group.length < 3) return;
        /*
         * 【列的判定不能用"行内空隙切单元格"】评分表里 `15` 只有 12pt 宽，
         * 与右边那列描述只隔 10pt —— 按空隙切会把数字和描述并成同一格，数字列就消失了。
         * 表格的稳定特征是**列的起点 x**：同一个 x 上有 ≥3 行都开始一个新片段。
         * 所以先按 x 聚类所有片段的起点，再看哪一簇的片段是纯数字。
         */
        const cols = [];
        group.forEach((line, li) => {
          const starts = [];
          [...line.spans]
            .sort((a, b) => (Number(a._pdfX) || 0) - (Number(b._pdfX) || 0))
            .forEach(s => {
              const x = Number(s._pdfX) || 0;
              starts.push(x);
              let col = cols.find(c => Math.abs(c.x - x) <= X_TOL);
              if (!col) {
                col = { x, rows: new Set(), numRows: new Set() };
                cols.push(col);
              }
              col.rows.add(li);
              if (isNum(s.textContent)) col.numRows.add(li);
            });
          line._colStarts = starts;
        });

        for (const col of cols) {
          /*
           * 数字列：≥3 行在同一 x 上有纯数字片段，且这一列里 ≥60% 的行是数字。
           * 表头那一行是文字（`分值`），所以不能要求 100%。
           */
          if (col.numRows.size < 3) continue;
          if (col.numRows.size / col.rows.size < 0.6) continue;

          // 该锚点上的**连续行段**：每行都得在锚点附近开始一个片段
          let runStart = -1;
          let best = null;
          for (let i = 0; i <= group.length; i++) {
            const hit = i < group.length && group[i]._colStarts.some(x => Math.abs(x - col.x) <= X_TOL);
            if (hit) {
              if (runStart < 0) runStart = i;
              continue;
            }
            if (runStart >= 0) {
              const len = i - runStart;
              if (len >= 3 && (!best || len > best.len)) best = { start: runStart, len };
              runStart = -1;
            }
          }
          if (!best) continue;

          let rows = group.slice(best.start, best.start + best.len);
          // 网格检验：至少要有 2 个"≥3 行都在同一 x 开始"的列，否则只是一列数字对齐
          const gridCols = cols.filter(c => {
            const inRun = rows.filter(l => l._colStarts.some(x => Math.abs(x - c.x) <= X_TOL)).length;
            return inRun >= 3;
          });
          if (gridCols.length < 2) continue;
          /*
           * 向上吸收表头：表头那一行的列起点常与数据行差几 pt
           * （实测 `分值` 在 x=158、数据 `15/25/10` 在 x=166，差 8pt > 容差 7.2），
           * 于是表头会被漏在外面、单独成一段被送去翻译。只要上一行与本网格共享 ≥2 个**不同列**、
           * 行距也还算表格行距，就并进来。
           *
           * 【必须是"不同列"】正文行里紧挨着的几个片段可能都落在同一列附近
           * （实测上一段收尾行有 3 个片段在 x≈157~170），按"命中片段数"数就会把它也吸进来，
           * 结果是**正文最后一行的半句被标成表格**、直接从译文里消失。
           */
          const SENTENCE_OR_HEADING = /^(?:\d+(?:\.\d+)*\.?|[一二三四五六七八九十]+[、.])\s*\S/;
          let start = best.start;
          while (start > 0) {
            const prevLine = group[start - 1];
            if ((Number(group[start].y) || 0) - (Number(prevLine.y) || 0) > MAX_GAP) break;
            const distinctCols = gridCols.filter(c =>
              (prevLine._colStarts || []).some(x => Math.abs(x - c.x) <= X_TOL)
            ).length;
            if (distinctCols < 2) break;
            const prevText = textOfLine(prevLine);
            if (prevText.length > 200) break;
            // 章节标题（`7.3 能力评价参考`）不是表头：它的 `7.3` 会碰巧对齐第一列
            if (SENTENCE_OR_HEADING.test(prevText)) break;
            start--;
          }
          if (start < best.start) rows = group.slice(start, best.start + best.len);
          // 表格行是短行：超过 200 字的行是散文，直接放弃
          if (rows.some(l => textOfLine(l).length > 200)) continue;
          // 句子以句末标点收尾 = 散文；表格行一般没有句末标点（允许 1 行例外）
          const sentenceRows = rows.filter(l => /[.!?。！？]\s*$/.test(textOfLine(l))).length;
          if (sentenceRows > 1) continue;

          rows.forEach(l => {
            if (l.section === 'figure-label') return;
            l.section = 'figure-label';
            l.__borderlessTable = true;
            markedRows++;
          });
          markedTables++;
          console.log(
            `[Viewer] 无规则线表格：${rows.length} 行，数字列 x≈${col.x.toFixed(0)}` +
              `（${col.numRows.size}/${col.rows.size} 行是数字，网格 ${gridCols.length} 列）`
          );
          break; // 一个行段只按最靠前的数字列标一次
        }
        group.forEach(l => {
          delete l._colStarts;
        });
      });
      if (markedTables > 0) {
        console.log(`[Viewer] 无规则线表格：共 ${markedTables} 张 / ${markedRows} 行（不送翻译）`);
      }
    })();

    // 9. 段落聚合并构建字符级精确映射表 (charMap)
    const paras = [];
    let curParaLines = [];
    let curParaType = 'body';

    /**
     * ============ 段落文本重建：公式与正文**精确分开** ============
     *
     * 【这是"残渣和正文混淆"的直接修复点】
     * 旧实现把一行里所有 span 用空格硬拼：
     *   `…where` + `X` + `t` + `−` + `1` + `=` + `{` … → `…where X t − 1 = { X 1 } ,`
     * 公式与正文之间既没有标记也没有正确的词距，界面上就是一坨（用户反馈的原话）。
     *
     * 现在：段落在**字符级**被切成"正文 / 公式"交替的片段（`para.segments`），
     * 每个片段都带自己的字符来源，于是
     *   · 原文卡片可以按片段渲染：正文照旧、公式就地交给 KaTeX；
     *   · 划线高亮/点中文跳英文照旧精确（`charMap` 与 cleanText 严格 1:1）。
     * 片段之间的词距按**几何**判定：两侧都是字母数字、横向间隙 ≥0.28em 才补一个空格
     * （`Ŷ` 与它的下标 `t` 之间是 0pt，不会插空格；`mask` 与 `Ŷ` 之间是排版空格，会插）。
     */
    function segmentGap(prevItems, nextItems) {
      const a = (prevItems || [])[(prevItems || []).length - 1];
      const b = (nextItems || [])[0];
      if (!a || !b || !a.transform || !b.transform) return null;
      return b.transform[4] - (a.transform[4] + (a.width || 0));
    }

    function commitParagraph() {
      if (curParaLines.length === 0) return;

      const pId = paras.length;
      const para = {
        id: pId,
        type: curParaType,
        cleanText: '',
        charMap: [],
        rawSpans: [],
        sentencesEn: [],
        translation: '',
        sentenceTranslations: [],
        // 正文/公式交替的片段（供原文侧按片段渲染）
        segments: []
      };
      para.minX = Math.min(...curParaLines.map(l => l.minX));
      para.maxX = Math.max(...curParaLines.map(l => l.maxX));
      /*
       * 8.7 合并出来的"正文 + 公式同排"段落：文本层里公式的上下标与正文交错，
       * 逐字符重排永远排不回版面顺序。标记下来，原文栏直接按版面裁图（见 renderSentencePairsHtml）。
       */
      if (curParaLines.some(l => l && l.__mergedMath)) para.mergedMath = true;
      if (curParaLines.some(l => l && l.__notationTable)) para.notationTable = true;
      if (curParaLines.some(l => l && l.__algorithm)) para.algorithm = true;

      const orderedSpans = [];
      curParaLines.forEach(line => line.spans.forEach(span => orderedSpans.push(span)));
      const itemOfSpan = span => (textContent.items && textContent.items[span._pdfIdx]) || null;

      /**
       * 每个 span 已经往 charMap 里追加了多少个字符 = 下一个片段该用的起始 offset。
       *
       * 【为什么不能用"该 span 已有片段的文本长度之和"】旧实现是这么算的，结果系统性错位：
       * `charMap` 的增长并不等于片段文本长度 —— 片段之间还会插**合成空格**（补词距）、
       * 插**公式文本**（行内公式，占 charMap 但不属于任何 span）、以及被 trim 掉的空白。
       * 于是只要一个 span 中途被别的内容打断（行内公式/补空格），它**第二次出现时起始偏移就错了**，
       * 从那里往后整段映射集体偏移 —— 这正是高光"整体漂移/重复"的来源。
       *
       * 【实测】旧口径下的对账结果（三篇论文 112 段）：偏移回退 84 处、
       * 逐字符比对 34.4% 对不上（如 cleanText[80]="-" 却指向 span[0]="i"）。
       *
       * 【新口径】每次真的把字符写进 charMap 时同步累加这个计数；
       * 删字符（折行连字符）时同步扣减，保证与实际 charMap 一一对应。
       */
      const spanCharsMapped = new Map();

      const pushBody = (text, span, item) => {
        if (!text) return;
        const last = para.segments[para.segments.length - 1];
        if (last && last.kind === 'body' && last.spanRef === span) {
          last.text += text;
          if (item) last.items.push(item);
          return;
        }
        // __off = 本片段在"该 span 原始文本"里的起始下标（以实际写入 charMap 的字符数为准）
        const consumed = spanCharsMapped.get(span) || 0;
        para.segments.push({ kind: 'body', text, spanRef: span, spans: [span], items: item ? [item] : [], __off: consumed });
      };
      const pushMath = (latex, text, itemsIn, spanRef, spanStart, spanEnd, spanLen, runId) => {
        /*
         * `spans` 与 `__spanStart/__spanEnd` 是给"本地模型识别"用的定位信息：
         * 模型要的是**这一小块公式**的像素，而不是整个段落。
         * 一个 span 里可能夹着正文（`where $x$ is`），所以还要记下公式占 span 内哪一段字符，
         * 再按比例把 span 的盒子切开（PDF 文本层没有字符级 x 坐标，这是能做到的最好近似）。
         */
        para.segments.push({
          kind: 'math',
          latex,
          text,
          spans: spanRef ? [spanRef] : [],
          items: itemsIn || [],
          __spanStart: spanStart,
          __spanEnd: spanEnd,
          __spanLen: spanLen,
          runId: runId !== undefined ? runId : null
        });
      };

      orderedSpans.forEach(span => {
        if (span._footnoteRef) return;
        const spanText = span.textContent || '';
        if (!spanText) return;
        const item = itemOfSpan(span);
        const info = item ? mathInfoByIdx[span._pdfIdx] : null;

        // ① span 完全落在一条公式里：整段交给公式
        if (info && info.math && info.latex) {
          pushMath(info.latex, spanText.replace(/\s+/g, ' ').trim(), item ? [item] : [], span, 0, spanText.length, spanText.length, info.runId);
          return;
        }
        // ② 普通正文 span：内部可能还夹着公式（行内公式）
        const regions = findMathRegions(spanText);
        if (regions.length === 0) {
          pushBody(spanText, span, item);
          return;
        }
        let cursor = 0;
        regions.forEach(r => {
          if (r.start > cursor) pushBody(spanText.slice(cursor, r.start), span, item);
          pushMath(r.latex, spanText.slice(r.start, r.end), item ? [item] : [], span, r.start, r.end, spanText.length);
          cursor = r.end;
        });
        if (cursor < spanText.length) pushBody(spanText.slice(cursor), span, item);
      });

      // 拼出 cleanText / charMap，并在片段之间按几何补词距
      para.segments.forEach((seg, si) => {
        if (si > 0) {
          const prevSeg = para.segments[si - 1];
          const prevLast = prevSeg.kind === 'body' ? prevSeg.text : prevSeg.text;
          const curText = seg.text;
          const prevLastChar = prevLast.slice(-1);
          const curFirstChar = curText[0] || '';
          let needSpace = false;
          if (prevLastChar && curFirstChar) {
            if (prevLastChar === '-' || prevLastChar === '‐') {
              /*
               * 连字符折行：去掉连字符、不加空格（保留原行为）。
               *
               * 【必须同步清掉 charMap 里的**相邻空格**】charMap 与 cleanText 是严格 1:1 的，
               * 而"切掉一个字符"只能 pop 一次：若实际切掉了 2 个字符（连字符 + 它前面的空格），
               * charMap 就会比 cleanText 短 1，后面所有划线高亮整体错位一位（实测 AOT 第 5 页差 1）。
               */
              if (prevSeg.kind === 'body' && prevSeg.text.length > 0) {
                // 补词距时会给这一段末尾塞一个**合成空格**，于是 cleanText 里是 "…compet- "（空格 + 连字符）。
                // 切掉连字符后必须**连空格一起切**，charMap 也要弹两次——只弹一次就会比 cleanText 短 1，
                // 后面所有字符的高亮整体错位一位（实测 AOT 第 5 页差 1、STM 差 16）。
                const beforeLast = prevSeg.text.length >= 2 ? prevSeg.text[prevSeg.text.length - 2] : '';
                prevSeg.text = prevSeg.text.slice(0, -1);
                if (para.cleanText.endsWith('-') || para.cleanText.endsWith('‐')) {
                  para.cleanText = para.cleanText.slice(0, -1);
                }
                if (para.charMap.length) para.charMap.pop();
                if (/\s/.test(beforeLast)) {
                  prevSeg.text = prevSeg.text.replace(/\s+$/, '');
                  if (/\s$/.test(para.cleanText)) {
                    para.cleanText = para.cleanText.slice(0, -1);
                  }
                  if (para.charMap.length) para.charMap.pop();
                }
              }
            } else if (
              !/\s$/.test(prevLast) &&
              !/^\s/.test(curText) &&
              !/^[,.;:!?’”')\]]/.test(curText) &&
              !/[“'(\[]$/.test(prevLastChar)
            ) {
              needSpace = true;
              const gap = segmentGap(prevSeg.items, seg.items);
              const prevItem = (prevSeg.items || [])[(prevSeg.items || []).length - 1];
              const curItem = (seg.items || [])[0];
              const size = (() => {
                const it2 = curItem || prevItem;
                return it2 && it2.transform ? Math.abs(it2.transform[3]) || 10 : 10;
              })();
              /*
               * 只有**在同一条基线上**才谈得上"这两个片段是不是同一个词"。
               *
               * 【必须的前提】segmentGap 只算 x 差（`b.x - (a.x + a.width)`），完全不看 y。
               * 于是**换行处**它给出一个恒为负的荒谬值：实测第 1 页左栏行尾 x=564、
               * 下一行行首 x=48 → gap = −516 ← 必然小于任何阈值，
               * 于是"同一串"成立 → **不插空格** → 每次折行都粘出一个词：
               * `Theseof`、`intothree`、`theattention`、`asfollows`、`softmaxfunctionP`、
               * `downstreamDDifferent`（这些串逐字出现在用户的真实存档
               * paper_827f0364…json 的 pageArchive[1]/[2] 里）。
               */
              const sameBaseline =
                !!prevItem && !!curItem && !!prevItem.transform && !!curItem.transform &&
                Math.abs(prevItem.transform[5] - curItem.transform[5]) <= Math.max(1.5, size * 0.3);
              /*
               * 同基线时的"紧贴"阈值取 0.10em，**不能取 0.28em**。
               *
               * 【实测】本页真实词距最小只有 2.11pt（"…query vector" + "q"）、
               * 2.66pt（"with" + "S"）、2.77pt（"softmax" 前），而 0.28em 在 9.5pt 字号下是 2.79pt
               * ——阈值比真实词距还大，方向就是反的（PDF 两端对齐会把词距压到 0.2em 出头）。
               * 0.10em ≈ 0.95pt，只兜住"真的贴在一起"（同一串被切成多个 item，间隙≈0）。
               */
              if (
                sameBaseline &&
                gap !== null &&
                /[A-Za-z0-9]/.test(prevLastChar) &&
                /[A-Za-z0-9]/.test(curFirstChar) &&
                gap < size * 0.10
              ) {
                needSpace = false;
              }
            }
          }
          if (needSpace) {
            seg._hadLeadingSpace = true;
            para.cleanText += ' ';
            /*
             * 合成空格挂 **span: null**，不挂真实 span。
             *
             * 【为什么】这个空格是代码补的词距，PDF 里没有对应字形。旧实现给它挂了
             * `{ span: 前一个span, offset: 0 }`，于是同一个 span 上出现"先 offset 58、后 offset 0"
             * 的**偏移回退**（对账时实测 84 处）——高光按这个映射去取区间，就会取到整段开头的字符，
             * 表现为"高光画到了别处/重复盖住一段"。
             * 本文件既有的口径就是：span=null 的字符是"安全垫"，不参与高光（见下方 1:1 兜底的注释）。
             */
            para.charMap.push({ span: null, offset: 0 });
          }
        }
        for (let c = 0; c < seg.text.length; c++) {
          para.cleanText += seg.text[c];
          const sp = seg.spans && seg.spans[0] ? seg.spans[0] : null;
          para.charMap.push(sp ? { span: sp, offset: (seg.__off || 0) + c } : { span: null, offset: 0 });
          // 同步记下"这个 span 已经被映射了多少字符"——下一个片段（同 span 被公式/空格打断后）
          // 的起始 offset 就靠它，否则整段会从错的地方开始映射（见 spanCharsMapped 的注释）
          if (sp) spanCharsMapped.set(sp, (spanCharsMapped.get(sp) || 0) + 1);
        }
        seg.spans.forEach(sp => para.rawSpans.push(sp));
        if (seg.kind === 'body' && seg.spans.length === 0 && seg.spanRef) para.rawSpans.push(seg.spanRef);
      });
      para.rawSpans.forEach(sp => { if (sp && sp.setAttribute) sp.setAttribute('data-para-id', `${pId}`); });
      para.segments.forEach(s => s.spans.forEach(sp => { if (sp && sp.setAttribute) sp.setAttribute('data-para-id', `${pId}`); }));

      while (para.cleanText.length > 0 && /\s$/.test(para.cleanText)) {
        para.cleanText = para.cleanText.slice(0, -1);
        para.charMap.pop();
      }
      while (para.cleanText.length > 0 && /^\s/.test(para.cleanText)) {
        para.cleanText = para.cleanText.slice(1);
        para.charMap.shift();
      }

      /*
       * 【合并同一条数学 run 的连续片段】
       * 放在 charMap 构建与 trim 完成之后，因此绝对不触碰 charMap 与 cleanText 的 1:1 映射；
       * 同时把同一个 runId 下被拆成多个单字形 span 的 math 片段合成一条完整公式片段，
       * 让 seg.text 与 cleanText 里的完整公式子串严格一致。
       */
      {
        const coalesced = [];
        para.segments.forEach(seg => {
          const prev = coalesced[coalesced.length - 1];
          if (
            prev &&
            prev.kind === 'math' &&
            seg.kind === 'math' &&
            prev.runId !== null &&
            prev.runId !== undefined &&
            prev.runId === seg.runId
          ) {
            prev.text += (seg._hadLeadingSpace ? ' ' : '') + seg.text;
            prev.spans = prev.spans.concat(seg.spans || []);
            prev.items = (prev.items || []).concat(seg.items || []);
            return;
          }
          coalesced.push(seg);
        });
        para.segments = coalesced;
      }

      /*
       * 【charMap 必须与 cleanText 严格 1:1——这是划线高亮不错位的唯一保证】
       * 上面那些"去掉连字符 / 补词距空格"的处理都会同时动 cleanText 与 charMap，
       * 只要有一处少弹/多弹一次，**后面所有字符的高亮都会整体错位一位**（用户看到"高亮偏了"）。
       * 与其逐个分支去证明，不如在这里兜底对齐：多则截断，少则以"无名片段"补齐
       * （span=null 的字符不参与高亮，只是安全垫，不会把高亮画到别的字上）。
       */
      if (para.charMap.length > para.cleanText.length) {
        para.charMap.length = para.cleanText.length;
      } else if (para.charMap.length < para.cleanText.length) {
        const missing = para.cleanText.length - para.charMap.length;
        console.warn(`[Viewer] charMap 比 cleanText 少 ${missing} 个字符（已用空片段补齐，避免整段高亮错位）`);
        for (let i = 0; i < missing; i++) para.charMap.push({ span: null, offset: 0 });
      }

      if (para.cleanText.length > 0) {
        // 纯数字（页码、脚注编号、"8"）不构成可翻译段落：
        // 它们在界面上只会变成一块没意义的噪声卡片（实测 AOT p8 出现了孤立的 "8"）。
        if (/^\d{1,4}$/.test(para.cleanText.trim())) {
          curParaLines = [];
          curParaType = 'body';
          return;
        }
        /*
         * 整段只有公式（公式片段 + 空白）：标成 formula，卡片直接渲染公式、不送翻译。
         * 正文里夹公式的情况则记下 localMath（逐条行内公式），供原文侧就地渲染与精读稿导出。
         */
        const isEqNumSeg = s =>
          s &&
          s.kind === 'body' &&
          /^\(\s*\d{1,3}(?:\.\d{1,3}|[a-z])?\s*\)$/i.test(String(s.text || '').trim());
        /*
         * 【正文片段必须含字母】只有 `0` / `=` / `,` / 控制符这类片段的段落仍是公式段。
         * 实测 Point2RBox-v3 第 7 页式(7)：公式被 CMR 正体数字切成 13 条 math 段 + 5 条
         * 单字符 body 段（`0`、`=`、`,`、`\u0012`），旧判据只要看到**任意** body 片段
         * 就判 hasBody=true → 整条式子降级成正文段，公式卡消失（用户看到的"公式被切走"）。
         * 真正的混排正文段一定有成词字母，不会只由标点/数字组成。
         */
        const hasBody = para.segments.some(
          s => s.kind === 'body' && /[A-Za-z\u4e00-\u9fff]/.test(s.text) && !isEqNumSeg(s)
        );
        const mathSegs = para.segments.filter(s => s.kind === 'math' && String(s.latex || '').trim());
        const eqNumSeg = para.segments.find(isEqNumSeg);
        /*
         * 【跨多行的公式块不能拼成一条 LaTeX】
         * 连续几条编号式子（实测 Point2RBox-v3 第 5 页式(1)(2)(3) 行距只有 15pt）会被 8.7
         * 的"视觉行合并"并成同一个 `__mergedFormulaBlock`。此时 mathSegs 有 3 条、分属 3 条基线，
         * `mathItemsToLatex(items)` 把三行的字形按 x 硬拼，产出
         * `{}^{S}P L^{{}_{= Watershed(}V}= minAreaRect(…` 这种**能渲染、内容全错**的式子
         * （比不显示危险）。这类段落一律标 formulaByMergedRows：卡片走整段版面裁图，
         * 三条式子按 PDF 原样显示，和 1.6.28 对矩阵/式(5) 的处理口径一致。
         * 单条式子里的上/下标最多让基线差 ~6pt，所以门槛取 0.8 倍行高（10pt 字 → 8pt）。
         */
        if (mathSegs.length > 1 && !para.formulaByMergedRows) {
          const ys = [];
          mathSegs.forEach(s => (s.items || []).forEach(it => {
            // seg.items 是 pdf.js 的原始 textContent item（基线在 transform[5]），不是 buildPageMathModel 的 {x,y}
            const y = Number(it && it.transform && it.transform[5]);
            if (Number.isFinite(y)) ys.push(y);
          }));
          const baseH = Math.max(6, (curParaLines[0] && curParaLines[0].h) || 10);
          if (ys.length > 1 && Math.max(...ys) - Math.min(...ys) > baseH * 0.8) {
            para.formulaByMergedRows = true;
          }
        }
        const buildBlockLatex = () => {
          let tex = mathSegs[0] ? mathSegs[0].latex : '';
          if (!para.formulaByMergedRows && mathSegs.length > 1) {
            const allItems = [];
            mathSegs.forEach(s => (s.items || []).forEach(it => allItems.push(it)));
            const comb = allItems.length > 0 ? mathItemsToLatex(allItems) : '';
            tex = comb || mathSegs.map(s => s.latex).join(' ');
          }
          if (tex && eqNumSeg && !para.formulaByMergedRows) {
            tex = `${tex} \\;\\; ${String(eqNumSeg.text || '').trim()}`;
          }
          return tex;
        };
        /*
         * 【整段都是"公式行"的兜底】数学层没认出字体（或 CMEX 定界符的 str 是控制符）时，
         * mathSegs 可能为空，但这一段的每一行都被 __blockMath 标记为公式行。
         * 这种段落如果还按 body 出卡片，就会把 `+ ∥`、`}` 送去翻译——宿主根本翻不出东西，
         * 前端就永远停在"正在翻译..."。按公式段落处理：不出翻译卡，只出裁图/公式卡。
         */
        const allBlockMath =
          curParaLines.length > 0 && curParaLines.every(l => l && l.__blockMath === true);
        /*
         * 8.7 合并出来的整块公式 / 右栏编号式子：即使夹着几个数学层没认出的普通字符
         * （`bi`、`zDT`、`det`），也必须是公式段 —— 否则整条式子会被送进翻译队列，
         * 回来的只能是一坨照抄符号的中文（实测式(3)/(5)）。
         */
        const forcedFormula = curParaLines.length > 0 && curParaLines.every(l => l && l.__mathGroup === true);
        if (forcedFormula && curParaLines.some(l => l && l.__mergedFormulaBlock)) {
          para.formulaByMergedRows = true;
        }
        /*
         * 【URL / DOI 折行绝不能变成公式卡】参考文献里的
         * `https://doi.org/` + `10.1145/116873.116880.` 是同一串链接被排版折成两行；
         * 第二行只有数字与标点、又贴着上一行，8.7 的"公式碎片"判据会把它并进视觉行，
         * 于是孤立成一个 formula 段（实测 Point2RBox-v3 第 12 页）。它不是式子，
         * 放回正文（不翻译时至少保留原文，不会冒出一张莫名其妙的公式图）。
         */
        const urlLikePara =
          !/[\u4e00-\u9fff]/.test(para.cleanText) &&
          /^(?:https?:\/\/|www\.|doi:\s*|10\.\d{4,}\/)/i.test(para.cleanText.trim());
        /*
         * 公式类型只允许把「正文段」升级成公式段。图注/表格行/章节标题这些**语义类型**必须保留：
         * 否则表格行（只有 `✓` / `×` 这种没有字母的 body 片段）会被判成公式卡
         * （实测 Point2RBox-v3 第 8 页 Table 1 的 `S²A-Net…` / `BoxInst-RBox…` 三行）。
         */
        const allowFormulaType = ![
          'figure-label', 'caption', 'heading', 'title', 'metadata', 'footnote', 'noise', 'keywords'
        ].includes(curParaType);
        if (allowFormulaType && !hasBody && mathSegs.length > 0) {
          para.type = 'formula';
          para.visionLatex = buildBlockLatex();
          para.localMath = mathSegs.map(s => ({ text: String(s.text || ''), latex: String(s.latex || '').trim() }));
        } else if (allowFormulaType && forcedFormula && !urlLikePara) {
          para.type = 'formula';
          if (mathSegs.length > 0) {
            para.visionLatex = buildBlockLatex();
            para.localMath = mathSegs.map(s => ({ text: String(s.text || ''), latex: String(s.latex || '').trim() }));
          } else {
            para.formulaByLayout = true;
          }
        } else if (mathSegs.length > 0) {
          para.localMath = mathSegs.map(s => ({ text: String(s.text || ''), latex: String(s.latex || '').trim() }));
        } else if (allowFormulaType && allBlockMath && !urlLikePara) {
          para.type = 'formula';
          para.formulaByLayout = true;
        }
        /*
         * 【字体层没认出公式时的兜底】见 looksLikeDisplayFormula 的注释：
         * 编号式子常常整段都是普通字符（数学层拿不到真实字体名时不认账），
         * 于是被当散文送进翻译队列，回来的译文是一坨符号与中文糊在一起的东西。
         * 这里按**文本形状**再兜一层：只把"明显是一条式子"的段落改成不可翻译。
         */
        if (allowFormulaType && para.type !== 'formula' && typeof looksLikeDisplayFormula === 'function' && looksLikeDisplayFormula(para.cleanText)) {
          para.type = 'formula';
          para.formulaByShape = true;
        }
        /*
         * 符号表整块：不做逐行文本重建（上下标跨行必然错位），改为
         * 「说明 + 按版面原样裁图」。翻译字段直接放说明，卡片会走 mergedMath 裁图路径，
         * 也不会再向翻译接口发这堆符号。
         */
        if (para.notationTable) {
          para.type = 'body';
          para.formulaByShape = false;
          para.mergedMath = true;
          para.translation = '符号表（按 PDF 版式原样显示，未翻译）';
        }
        para.sentencesEn = splitEnglishSentencesSmart(para.cleanText);
        paras.push(para);
      }

      curParaLines = [];
      curParaType = 'body';
    }

    let prevLine = null;
    let normalLineHeight = 9.5;
    const heights = orderedLines.map(l => l.h).filter(h => h > 5 && h < 13);
    if (heights.length > 0) normalLineHeight = heights.reduce((a, b) => a + b, 0) / heights.length;

    /*
     * ============ 行间公式「整行独立」判定 ============
     *
     * 【为什么必须有这一条】PDF 里没有"公式"这个概念，式(5) 那种"公式 + 紧接着的 where L is …"
     * 会被拼成一个段落（实测 Xu 2020 第 4 页：一段 875 字，公式和它后面的解释连在一起），
     * 于是要么整段被当公式、要么整段被当正文，两边都错。
     *
     * 【判据】一行里**数学字体字形的推进宽度**占该行总宽度 ≥55%，
     * 且除公式编号外几乎没有正文单词。
     *
     * 【为什么不能要求"整行不窄于 40pt、至少 2 个数学 span"】式(5) 的文本层不是
     * 一条完整的行，而是被 pdf.js 按内容流拆成几十个小片段：`∥`、`{`、`t`、`(5)`、
     * `(i,t)∈S` 各自成"行"，很多片段只有 1~2 个字形、宽 5~20pt。旧阈值把它们全部
     * 判成正文，于是公式片段和下面的 `where L is …` 被拼进同一个段落（用户截图里
     * "文字段落和公式的右中括号分到一起"）。现在窄片段也按"是不是数学字形"判定，
     * 连续公式片段会自己组成一个公式段，遇到 `where …` 这种正文行才断开。
     *
     * `min` 这类数学字体里的算子即使被误判成正文单词，也允许最多 1 个；
     * 真正的解释文字（`where` / `is` / `the` …）会远超 1 个。
     */
    orderedLines.forEach(ln => {
      // 脚注里的公式残片不能按"行间公式"断段：否则一条脚注会被劈成 `1 Note… dz = ∏` + `i dz i` 两段
      if (ln.section === 'footnote') {
        ln.__blockMath = false;
        return;
      }
      let mathW = 0;
      let totalW = 0;
      let bodyText = '';
      let visibleText = '';
      (ln.spans || []).forEach(sp => {
        const text = String(sp.textContent || '');
        visibleText += text;
        const w = Number(sp._pdfW);
        if (!(w > 0)) return;
        totalW += w;
        const info = sp._pdfIdx !== undefined ? mathInfoByIdx[sp._pdfIdx] : null;
        if (info && info.math) {
          mathW += w;
        } else {
          bodyText += ` ${text}`;
        }
      });
      // 公式编号 `(5)`/`[12]` 不算正文单词
      bodyText = bodyText.replace(/\(\s*\d{1,3}\s*\)/g, ' ').replace(/\[\s*\d{1,3}\s*\]/g, ' ');
      const proseWords = (bodyText.match(/[A-Za-z]{2,}/g) || []).length;
      const mathRatio = totalW > 0 ? mathW / totalW : 0;
      /*
       * 两个档：有 1 个数学算子词（min/sup）时仍要求数学占多数；一个正文单词都没有时，
       * 只要还有数学字形就算公式行——`+ ∥`、`( ) ∥`、`j ∥ (5)` 这类排版碎片
       * 正文占比可能很高（括号/加号是正文字体），但它们是公式的一部分，不能当正文。
       *
       * 最后一条兜底专门处理 CMEX10 的巨型定界符：pdf.js 给它的 str 是 `\r` 等控制符，
       * `_mathInfo.math` 为 false，但它是公式的括号/竖线，不能让这一行断成正文段。
       */
      const hasMathGlyph = /[=+\-−*/^_{}[\]()<>≤≥≈≠∈∑∏∫√∥∂∇×·|\\]/.test(visibleText);
      /*
       * 8.7 合并出来的"整块公式行"直接判成公式行：
       * 碎片里夹着 `min` / `elements` 这类单个词，按下面的比例判据会时真时假，
       * 一段式子在段落主循环里被反复切断（实测式(5) 的 20 多段就是这么来的）。
       */
      if (ln.__mathGroup) {
        ln.__blockMath = true;
        return;
      }
      /*
       * 【单行编号式子】`… + N (0, σ det) (3)` 本身已经是一整行（没有碎片可并），
       * 但它含 `bi`/`zDT`/`det` 这些记号，按"正文单词数 ≤1"的判据会落选，
       * 于是整条式子被当正文送去翻译。编号贴在栏尾、整行没有句末标点 → 就是公式行。
       */
      const eqNumberLine =
        /\(\s*\d{1,3}\s*\)\s*$/.test(visibleText.trim()) &&
        hasMathGlyph &&
        proseWords <= 8 &&
        !/[.!?。！？]\s*$/.test(visibleText.trim()) &&
        ln.maxX > 295;
      if (eqNumberLine) {
        ln.__blockMath = true;
        ln.__mathGroup = true;
        return;
      }
      ln.__blockMath =
        totalW > 0 &&
        ((mathRatio >= 0.55 && proseWords <= 1) ||
          (proseWords === 0 && (mathRatio >= 0.2 || hasMathGlyph)));
    });

    for (let i = 0; i < orderedLines.length; i++) {
      const line = orderedLines[i];
      const text = line.spans.map(s => s.textContent || '').join(' ').trim();
      if (!text) continue;

      let shouldStartNew = false;
      let nextType = 'body';

      // 跨区域强制换段 (栏间绝不粘连)
      if (prevLine && prevLine.section !== line.section) {
        shouldStartNew = true;
      }

      // 8.65 符号表：一行就是一条定义，必须单独成段
      if (line.__forceNewPara && curParaLines.length > 0) {
        shouldStartNew = true;
        nextType = 'body';
      }

      /*
       * 参考文献条目：`[12] Author, B., et al. Title. Venue, 2024.` 一条一段。
       *
       * 【为什么必须单独断段】参考文献没有句末标点、也没有首行缩进，段落聚合会把
       * **整页文献并成一张上千字的卡片**（实测 `测试三 p5` 的 1303 字，基准里的 huge-body），
       * 翻译回来是一整坨，点句子也没法逐条对应。条目编号 `[n]` 在行首是确定的界符：
       * 正文里的引用 `[3]` 出现在句中，不会单独占行首。
       * 折行的 URL / 作者续行不以 `[n]` 开头，所以仍旧留在同一条目里。
       */
      if (curParaLines.length > 0 && /^\[\d{1,3}\]\s*\S/.test(text)) {
        shouldStartNew = true;
        nextType = 'body';
      }

      /*
       * 行间公式的"整行"与正文行之间必须断段：公式自己成一段，前后正文各自成段。
       * 两个方向都要断（正文→公式、公式→正文），否则半句会粘在公式上。
       */
      if (curParaLines.length > 0 && prevLine) {
        const prevBlock = prevLine.__blockMath === true;
        const curBlock = line.__blockMath === true;
        if (prevBlock !== curBlock) shouldStartNew = true;
      }

      if (line.section === 'header') {
        nextType = 'title';
        if (curParaType !== 'title') shouldStartNew = true;
      } else if (line.section === 'metadata') {
        nextType = 'metadata';
        if (curParaType !== 'metadata') {
          shouldStartNew = true;
        } else if (prevLine && Math.abs(prevLine.y - line.y) > normalLineHeight * 1.35) {
          shouldStartNew = true;
        }
      } else if (line.section === 'caption') {
        nextType = 'caption';
        if (curParaType !== 'caption') {
          shouldStartNew = true;
        } else if (captionLabelRegex.test(text)) {
          shouldStartNew = true;
        }
      } else if (line.section === 'figure-label') {
        nextType = 'figure-label';
        if (curParaType !== 'figure-label') shouldStartNew = true;
      } else if (line.section === 'footnote') {
        nextType = 'footnote';
        if (curParaType !== 'footnote') shouldStartNew = true;
      } else {
        // 双栏正文区 (col1 / col2)
        if (curParaType !== 'body' && curParaType !== 'abstract' && curParaType !== 'significance' && curParaType !== 'keywords') {
          shouldStartNew = true;
          nextType = 'body';
        }

        // 通用规则：不再写死某篇论文的句子（旧版有 'Daily life requires' / 'Many routine, inwardly'，
        // 换一篇论文就完全失效，会把正文误判或漏判）
        const isAbstractStart = pageNum === 1 && /^abstract\b/i.test(text);
        const isKeywordLine =
          /^(keywords|index terms|key words)\b/i.test(text) ||
          /^(keywords|index terms)\s*[:：]/i.test(text) ||
          (pageNum === 1 && text.includes('|') && /keywords|index terms/i.test(text));
        const isSignificanceHeading = /^significance\b/i.test(text);

        const hasDropCap = line.spans.some(s => {
          const sh = s._pdfH !== undefined ? s._pdfH : 9;
          return sh > 18 && (s.textContent || '').trim().length === 1;
        });

        const isIndented = prevLine && (line.minX > prevLine.minX + 6);
        const prevEnded = curParaLines.length > 0 && /[.!?。！？]["'”)]?\s*$/.test(curParaLines[curParaLines.length - 1].spans.map(s => s.textContent || '').join(' ').trim());
        const isSameColumn = prevLine && prevLine.section === line.section;
        const largeVGap = isSameColumn && Math.abs(prevLine.y - line.y) > normalLineHeight * 1.45;

        // 【关键】标题必须同时满足两个条件，缺一不可：
        //   ① 上方是"段落边界"：本栏第一行，或上一行与本行之间有明显的段间空行；
        //   ② 上一行确实结束了一个句子（否则本行只是承接上一行的正文中段）。
        //
        // 为什么必须这么严：双栏排版里"一行的开头"根本不是句子/段落的开头——正文行经常以
        // method / methods / results / 数字+大写 这类词开头（因为它们承接上一行）。
        // 旧规则只看行首文本，于是把这类正文行判成章节标题 → 每行强行另起一段 →
        // 逐行翻译、译文碎片化（实测 STM 第 6 页右栏被切成 6 个单行"标题"、译文断成 7 截）。
        // 只加条件②还不够："2018 DAVIS challenge winner [20]. Our results…" 的上一行确实以句号结尾，
        // 但它与上一行行距正常（12pt，无段间空行）→ 靠条件① 才能挡住。
        const atParagraphBoundary = !isSameColumn || largeVGap;
        const prevEndedSentence = curParaLines.length > 0 && /[.!?。！？]["'”)]?\s*$/.test(curParaLines[curParaLines.length - 1].spans.map(s => s.textContent || '').join(' ').trim());

        // 以连字符结尾 = 这个词被折到下一行，说明本行是**换行后的正文**，不可能是标题。
        // 实测：致谢那一行 "Acknowledgment. This work is supported by the ICT R&D pro-" 长度 58 ≤ 60，
        // 靠行首关键词命中标题 → 把 "pro-gram" 从中间切开，剩下 "gram of MSIT/IITP…" 成了碎片卡片。
        const endsWithHyphen = /[-‐]\s*$/.test(text);

        const isHeading =
          atParagraphBoundary &&
          (curParaLines.length === 0 || prevEndedSentence) &&
          !hasDropCap &&
          !endsWithHyphen &&
          /*
           * 编号列表项不是章节标题：`2. Epochs: 12 for all datasets.` 这类行
           * 又短又以 `数字.` 开头，旧判据把它（和 `3. Augmentation: …`）当标题，
           * 于是实验设置被拆成一张张"核心章节"卡片。真正的章节标题是
           * `4.2 Main Results on DOTA-v1.0` / `4 Experiments`，**编号后没有冒号标签**。
           */
          !/^\d{1,2}\.\s+[^:]{0,40}:\s/.test(text) &&
          ((line.h > normalLineHeight * 1.28 && line.spans.length <= 5) ||
            (/^[0-9]+(\.[0-9]+)*\.?\s+[A-Z]/.test(text) && text.length <= 60) ||
            (/^(abstract|introduction|related work|background|method|methods|methodology|approach|experiments?|results?|discussion|conclusions?|references|acknowledg(e)?ments?|appendix)\b/i.test(
              text
            ) &&
              text.length <= 60));

        if (isAbstractStart) {
          shouldStartNew = true; nextType = 'abstract';
        } else if (isKeywordLine) {
          if (curParaType !== 'keywords') { shouldStartNew = true; nextType = 'keywords'; }
        } else if (isSignificanceHeading) {
          if (curParaType !== 'significance') { shouldStartNew = true; nextType = 'significance'; }
        } else if (isHeading) {
          shouldStartNew = true; nextType = 'heading';
        } else if (curParaType === 'abstract') {
          if (isKeywordLine || hasDropCap) {
            shouldStartNew = true;
            nextType = isKeywordLine ? 'keywords' : 'body';
          }
        } else if (curParaType === 'significance') {
          if (largeVGap && prevEnded) {
            shouldStartNew = true;
            nextType = 'body';
          }
        } else if (curParaType === 'keywords' && !isKeywordLine) {
          shouldStartNew = true; nextType = 'body';
        } else if (curParaType === 'body') {
          /*
           * 【编号列表项不能被"首行缩进"拆开】——Point2RBox-v3 第 8 页实测：
           *   `1. End-to-end training. These methods … test set.`
           *   `   Our method, demonstrates an improvement of 8.61% …`
           * 列表项的续行本来就比 `1.` 的左边距多缩进 ~13pt，旧判据把它当成"新段首行缩进"，
           * 于是同一项被劈成两张卡片（第二张从 "Our method," 开始，看着像丢了一半）。
           * 现在：段落首行是列表标记时，只有遇到**下一个列表编号**（且回到左边距）才断段；
           * 普通缩进续行一律留在本段。
           */
          const firstLineText = curParaLines.length > 0
            ? curParaLines[0].spans.map(s => s.textContent || '').join(' ').trim()
            : '';
          const paraList = /^(\d{1,2})[.)]\s+[A-Z]/.exec(firstLineText);
          const curList = /^(\d{1,2})[.)]\s+[A-Z]/.exec(text);
          const paraLeft = curParaLines.length > 0 ? (curParaLines[0].minX || 0) : line.minX;
          const backToLeftEdge = line.minX <= paraLeft + 2;
          const startsNextListItem = !!(paraList && curList && curList[1] !== paraList[1] && backToLeftEdge);
          /*
           * 列表项后面接普通正文段（如第 8 页 "2. Two-stage training…" 之后的
           * "Class-wise Analysis. …"）：没有编号标记、回到左边距、而且行距明显变大。
           * 这条必须保留，否则"列表项不按缩进断段"会把后面的正文整段并进最后一项。
           */
          const startsNewParagraphAfterList = !!(
            paraList && !curList && largeVGap && prevEnded && backToLeftEdge && /^[A-Z“"'(]/.test(text)
          );
          if (startsNextListItem || startsNewParagraphAfterList) {
            shouldStartNew = true;
            nextType = 'body';
          } else if (isSameColumn && !paraList && prevEnded && (isIndented || (largeVGap && /^[A-Z“"'(]/.test(text)))) {
            shouldStartNew = true; nextType = 'body';
          } else if (!isSameColumn && !paraList && prevEnded && isIndented && /^[A-Z“"'(]/.test(text)) {
            shouldStartNew = true; nextType = 'body';
          }
        }
      }

      if (shouldStartNew) {
        commitParagraph();
        curParaType = nextType;
      }

      curParaLines.push(line);
      prevLine = line;
    }
    commitParagraph();

    // 9.5 跨栏续接：双栏论文里一句话常被"栏底 / 栏顶"切断——
    // 左栏最后一段以半句结尾，右栏第一段以半句开头。
    // 不合并的话两半会各自送去翻译，产出让人读不懂的残句
    // （实测 STM 第 2 页右栏首段被译成「在测试时间的目标对象 [2,34,26,14,26,11,18]。」）。
    (function joinAcrossColumnBreak() {
      if (isSingleColumnPage || paras.length < 2) return;
      const endsSentence = t => /[.!?。！？]["'”’)\]]*\s*$/.test(t || '');
      // 续句特征：以小写字母、数字或左括号开头（新句子不会这样开头）
      const looksContinuation = t => /^[a-z0-9(“"'\[]/.test((t || '').trim());
      const colOf = p => ((p.minX + p.maxX) / 2 < gutterX ? 'col1' : 'col2');

      // 8.6 改成"图表块按栏内联"之后，**右栏顶部的图表会插在左栏尾段与右栏首段之间**：
      // 实测 STM 第 6 页左栏尾句 "…each for a single" 续到右栏 "target object."，
      // 中间隔着 Table 3 的数据行和图注；第 1 页 Figure 1 同理（"With deep learning" → "approaches, …"）。
      // 旧实现只比较相邻两段，于是这条跨栏句被图表切断，两半各自送去翻译 → 两张读不懂的残句卡片
      // （正是上面 9.5 注释里说的那种症状）。
      // 这里允许向后跳过"纯图表段落、页底脚注、行间公式"去找续句，但**一遇到正文/标题就停**，
      // 绝不把两段本来无关的正文粘起来。
      //
      // 【为什么脚注也要能跳过】脚注排在**栏底**，天然夹在"左栏最后一行"和"右栏第一行"之间：
      // 实测 Point2RBox-v2 第 1 页左栏尾行 `…Early research is often super-` 与右栏首行
      // `vised by rotated bounding boxes …` 之间就隔着 327 字的 `Equal contribution. …`，
      // 旧实现遇到脚注直接 -1，这个被折开的词永远拼不回去（它还因此成了 `lower-start`）。
      //
      // 【为什么行间公式也要能跳过】同一页那两半之间还夹着一行图内的上标数字 `4 3 4 4 4 † 4`
      // （被识别成 formula）。公式本来就插在句子中间——"…如下：" 后面跟一条式子、再跟 "其中…"，
      // 跳过它并不改变"这句话在哪继续"的判断；真正挡住误合并的是下面那几条续句判据。
      const FIGURE_TYPES = { caption: 1, 'figure-label': 1, cross: 1, footnote: 1, formula: 1 };
      const nextBodyIndex = start => {
        for (let j = start + 1; j < paras.length; j++) {
          if (paras[j].type === 'body') return j;
          if (!FIGURE_TYPES[paras[j].type]) return -1;
        }
        return -1;
      };

      for (let i = 0; i < paras.length - 1; i++) {
        const a = paras[i];
        if (a.type !== 'body') continue;
        const j = nextBodyIndex(i);
        if (j < 0) continue;
        const b = paras[j];
        if (colOf(a) !== 'col1' || colOf(b) !== 'col2') continue;
        /*
         * 【折半词必须放行】左栏尾段以「一个字母 + 连字符」（如 `…the following formula-`）
         * 或「一个字母 + 空格 + 一个小写字母」结尾时，右栏开头就是这个词的后半截。
         * 这种段落结尾**本来就不可能有句末标点**，若仍按 endsSentence(a) 拦下，
         * 那个词就会永远断在两栏之间（卡片上是「…as the following formula-」+「tion: …」两段）。
         * 实测 Xu 2020 第 4 页就是这个形状。
         *
         * 【为什么要 typeof 兜底】本仓库的单测会把这一段 IIFE **单独抽出来跑**
         * （viewer-unit 的 T14），那时 endsWithSplitWord 不在作用域里 ——
         * 直接调用会 `TypeError: endsWithSplitWord is not a function`（实测踩到）。
         * 兜底用同一个正则现场判，语义一致，只是少了提取范围耦合。
         */
        const isSplitWordTail = t => {
          const s = String(t || '').replace(/\s+$/, '');
          return /[A-Za-z]-$/.test(s) || /\b[A-Za-z]\s+[a-z]$/.test(s);
        };
        const tailIsSplitWord = typeof endsWithSplitWord === 'function'
          ? endsWithSplitWord(a.cleanText)
          : isSplitWordTail(a.cleanText);
        if (!tailIsSplitWord && (endsSentence(a.cleanText) || !looksContinuation(b.cleanText))) continue;
        if (tailIsSplitWord && !looksContinuation(b.cleanText)) continue;
        /*
         * 【折词续接的额外闸门】左栏**以连字符结尾**时，"续上"意味着要把右栏开头直接粘到词尾上。
         * 这一步比"续一句"激进得多（会真的改写词形），所以必须确认右栏开头**确实是那个词的后半截**。
         *
         * 【实测反例 Xu 2020 第 4 页】左栏最后一行是
         *   "The optimization is expressed as the following formula-"
         * 右栏开头是编号式子的尾巴（"tion:" 后面紧跟 `{ ∑ ∥ ∥ 2 ∥ V …`）。
         * 只看"小写开头"就合并，会把右栏那串公式残渣直接粘到 "formula" 后面：
         * 卡片上成了「The optimization is expressed as the following formulation: { ∥ ∑ ∥ ∥ 2 …」，
         * 右栏的正文解释也被并进这一段（整段横跨两栏）。
         *
         * 判据用两条都与内容有关的、不看字号/坐标的：
         *   ① 右栏开头的第一个字必须是**小写字母**（词的后半截一定是小写续写，不可能另起大写）；
         *   ② 再往后 36 个字符里**不能混进数学符号**（`∑ ∥ ∈ { }` 这类）——真词的后半截是纯字母，
         *      而拼接式子的开头一定是符号密度极高的残渣。
         * 第 ① 条其实已经被 looksContinuation 覆盖，这里显式写出来是为了读代码时不必回头查它。
         */
        if (/-$/.test(a.cleanText)) {
          const tailPiece = (b.cleanText || '').trim().slice(0, 36);
          if (!/^[a-z]/.test(tailPiece) || /[∑∏∫√≤≥≠≈∞∈∂∇∧∨{}∥]/.test(tailPiece)) continue;
        }

        // 合并：左栏尾部 + 右栏开头的续句
        if (/-$/.test(a.cleanText)) {
          a.cleanText = a.cleanText.slice(0, -1) + b.cleanText;
          a.charMap.pop();
        } else {
          a.cleanText = `${a.cleanText} ${b.cleanText}`;
        }
        a.charMap = (a.charMap || []).concat(b.charMap || []);
        b.rawSpans.forEach(span => {
          a.rawSpans.push(span);
          span.setAttribute('data-para-id', `${a.id}`);
        });
        a.maxX = Math.max(a.maxX, b.maxX);
        a.sentencesEn = splitEnglishSentencesSmart(a.cleanText);
        a.joinedAcrossColumn = true;
        paras.splice(j, 1);
        i--; // 合并后同一位置可能还要继续吃下一段
      }
    })();

    /*
     * ============ 9.6 跨页续接：上一页的残句并到本页首条正文上 ============
     *
     * 【问题】一页排不下的一句话被页边界切断后，两半各自成为"段落"：
     *   p4 末段 “… It follows”           → 单独送去翻译，译文停在半句上；
     *   p5 首段 “that a differentiable …” → 以小写字母开头，模型只能猜着翻，读起来是断句。
     * 基准里的 `lower-start` 一大半就是这种形状（VAE p4→p5、Point2RBox-v2 p2→p3 都是）。
     *
     * 【为什么是"并到本页首段"而不是"存一份 pending 状态等翻译"】
     * 本阅读器一次只装一页 DOM，译文卡片也只按当前页渲染；把上一页的残句拼进**本页首段的
     * cleanText**，翻译、逐句对齐、精读稿导出、AI 上下文全都是一条完整句子，不需要第二套状态机，
     * 也不会出现"两段各翻一遍、卡片里同一句话出现两次"。
     * 翻回上一页时那一段仍是原样（它自己就是残句，没有第二页的信息可用），所以合并是单向的、
     * 幂等的：本页重建多少次，拼出来的文本都完全一样。
     *
     * 【数据来源】pageParaArchive（每页渲染完就归档的轻量快照：type/cleanText/sentencesEn）。
     * 它**不含 DOM**、按页号索引、重开文档后还能从宿主回填，所以"直接跳到第 5 页"时
     * 只要第 4 页读过一次，照样能接上。
     *
     * 【只认"确实是残句"】宁可漏接，也绝不把两段无关的正文粘起来：
     *   · 只处理 type=body，且是本页**第一条正文**（标题/图注/公式/脚注/算法块一律不参与）；
     *   · 本页首段必须以**小写字母**开头（新句子不会这样开头）；
     *   · 上一页最后一条正文必须**没有收句**（句末无 `.!?`），也不是列表/公式引导（冒号结尾）；
     *   · 上一页末段与本页首段之间不能隔着章节标题（那说明已经另起一节了）；
     *   · `where/which/here…` 开头的是上式的解释子句，不是续句，明确排除。
     *
     * 【两类实测误粘，靠文本形状挡掉（都不看具体论文）】
     *   ① 上一页末段其实是**作者/机构块**（页 1 的 affiliation 常被归成 body，见 P2），
     *      末尾没有句号 → 会被当成残句。这类文本里机构名/邮箱密度极高，≥3 处直接放弃。
     *   ② 本页首段其实是**表格行**（`wO E2E DOTA FCOS …`），只是碰巧以小写字母开头。
     *      真散文一定含英文虚词，整行短标签/数字/大写缩写则没有 —— 用这一条挡。
     *      被挡掉的表格行不占位：继续看本页下一条正文（表格页的续句常在其后）。
     */
    (function joinAcrossPageBreak() {
      if (!(pageNum > 1)) return;

      const prevParas = (() => {
        try {
          if (typeof stubs !== 'undefined' && stubs && stubs.pageParaArchive) {
            return stubs.pageParaArchive.get(pageNum - 1) || null;
          }
          if (typeof pageParaArchive !== 'undefined' && pageParaArchive && typeof pageParaArchive.get === 'function') {
            return pageParaArchive.get(pageNum - 1) || null;
          }
        } catch (e) {
          /* 拿不到上一页就当没有跨页续接，绝不影响本页版面 */
        }
        return null;
      })();
      if (!Array.isArray(prevParas) || prevParas.length === 0) return;

      // 上一页最后一条正文；倒着找，但一遇到标题就说明这句已经在上一个章节里结束了
      let tailPara = null;
      for (let i = prevParas.length - 1; i >= 0; i--) {
        const p = prevParas[i];
        if (!p) continue;
        if (p.type === 'heading' || p.type === 'title') return;
        if (p.type === 'body') {
          tailPara = p;
          break;
        }
      }
      if (!tailPara) return;
      const prevText = String(tailPara.cleanText || '').trim();
      if (!prevText) return;
      /*
       * 作者/机构块不是句子：即便它没有句号，也不能拿它当前缀。
       * 判据是"机构名/邮箱的密度"，不是行数或长度（pointobb 第 1 页那块有 1583 字）。
       */
      const affiliationHits = (prevText.match(/(?:universit|institut|department|dept\.|college|academy|laborator|school of|e-?mail|correspond(?:ing)? author|@)/gi) || []).length;
      if (affiliationHits >= 3) return;
      /*
       * 去掉句末的公式/控制符碎片再判断：页底常挂着一条式子的半个字形
       * （实测 VAE p4 正文末尾是 `… A proof is as follows. ∏`，那个 ∏ 是下面式子的积分号），
       * 直接判"末尾不是句号"会把整段当成残句。
       * 结尾的 ASCII 连字符必须**保留**——`… Single Point Super-` 是折行断词，
       * 下面的折词拼接口径要靠它（去掉就会拼成 `Super vised`）。
       */
      const cleanedPrev = prevText.replace(/[\u0000-\u001f]+/g, ' ').trim().replace(/[^\w\s,;:)\]}'"-]+$/u, '').trim();
      if (!cleanedPrev) return;
      if (/[.!?。！？]["'”’)\]]*$/.test(cleanedPrev)) return; // 已经收句
      if (/[:：;]\s*$/.test(cleanedPrev)) return; // 列表/公式引导，不是半句

      /*
       * 残句 = 最后一个句末标点之后的那一截。
       * 没有句末标点（整段就是半句）时整段都算残句。
       */
      const lastBoundary = cleanedPrev.match(/[\s\S]*[.!?。！？]["'”’)\]]*\s+/);
      let tail = (lastBoundary ? cleanedPrev.slice(lastBoundary[0].length) : cleanedPrev).trim();
      if (!tail) return;
      // 纯公式/数字碎片（`(3)`、`∏`）没有可续的词，接上去只会更乱
      if (!/[A-Za-z]/.test(tail)) return;
      /*
       * 超过 240 字就不是"半句话"了：整段照搬过来会让本页卡片里重复一大段刚读过的内容。
       * 只截取尾部、在词边界处断开，并用 `… ` 明确标出省略。
       */
      const TAIL_MAX = 240;
      if (tail.length > TAIL_MAX) {
        const cut = tail.slice(tail.length - TAIL_MAX);
        const spaceAt = cut.indexOf(' ');
        tail = `… ${spaceAt >= 0 ? cut.slice(spaceAt + 1) : cut}`;
      }

      /*
       * 在本页的正文段里找"该接上这句"的那一段：按阅读顺序看，第一条合格的才接。
       * 表格行/公式碎片会被下面的虚词判据挡掉，于是续句落到它后面那段真正的散文上。
       */
      const PROSE_WORD_RE = /\b(?:a|an|the|of|and|to|in|is|are|was|were|that|this|these|those|with|for|by|be|as|we|it|on|at|from|which|can|has|have|not|but|or|its|their|our)\b/i;
      let target = null;
      let headRaw = '';
      for (const cand of paras) {
        if (!cand || cand.type !== 'body') continue;
        // 算法块/符号表整块是"按版面裁图 + 一句说明"，拼字进去只会打乱裁图范围
        if (cand.algorithm || cand.notationTable) continue;
        const raw = String(cand.cleanText || '');
        const text = raw.trim();
        if (!/^[a-z]/.test(text)) continue;
        // 上式解释子句（`where L is …`）：它承接的是一条公式，不是上一页的句子
        if (/^(where|which|whom|whose|here|thereby|whereas)\b/i.test(text)) continue;
        // 表格行/短标签不是散文：没有虚词就跳过（继续看下一条正文）
        if (!PROSE_WORD_RE.test(text.slice(0, 240))) continue;
        target = cand;
        headRaw = raw;
        break;
      }
      if (!target) return;

      /*
       * 折行连字符（`… Point Super-` + `vised …`）按跨栏续接的同一口径处理：
       * 去掉连字符、不加空格，拼回一个词。
       */
      const splitWord = /-$/.test(tail);
      const prefix = splitWord ? tail.slice(0, -1) : `${tail} `;

      target.cleanText = prefix + headRaw;
      if (typeof target.translationText === 'string' && target.translationText) {
        target.translationText = prefix + target.translationText;
      }
      if (Array.isArray(target.inlineMathTokens) && target.inlineMathTokens.length > 0) {
        target.inlineMathTokens = target.inlineMathTokens.map(tok => Object.assign({}, tok, {
          startIdx: tok.startIdx + prefix.length,
          endIdx: tok.endIdx + prefix.length
        }));
      }
      /*
       * charMap 必须与 cleanText 严格 1:1。前缀这些字**不在本页的文字层里**
       * （它们在上一页的 DOM 上，早已销毁），所以挂 span: null ——
       * 这正是本文件既有的"安全垫"口径：span 为 null 的字符不参与高亮，
       * 不会把高亮画到别的字上，也不会有跨页的悬空节点。
       */
      const pad = new Array(prefix.length);
      for (let i = 0; i < prefix.length; i++) pad[i] = { span: null, offset: 0 };
      target.charMap = pad.concat(target.charMap || []);
      // 句子的 startIdx/endIdx 必须按**拼好之后**的文本重算，否则首句高亮会整体偏移
      const v2Join = typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null);
      target.sentencesEn = (v2Join && typeof v2Join.splitSentencesBilingual === 'function')
        ? v2Join.splitSentencesBilingual(target.cleanText)
        : splitEnglishSentencesSmart(target.cleanText);
      target.continuedFromPage = pageNum - 1;
      target.continuedText = tail;
    })();

    let bodyCount = 0;
    paras.forEach(p => {
      if (p.type === 'body') {
        bodyCount++;
        p.bodyIndex = bodyCount;
      }
    });

    currentParagraphs = paras;
    // 本地原件留档：视觉手术每次都在它之上重放（幂等），所以同一份判断重放多少次结果都一样
    localParagraphsSnapshot = cloneParagraphs(paras);
    localParagraphsPage = pageNum;
    renderTranslationCards(pageNum, currentParagraphs);

    // 视觉分割：本地结果先显示，随后请视觉模型判断版面并校正（坐标不受影响）。
    // **默认每一页都问**（engine=vision）；auto 只在本地判据可疑时问；local 从不问。
    // 这里不再有任何"这一页被撤销过"的短路——撤销功能已移除，历史留下的 disabled 标记一律忽略。
    try {
      const engine = visionEngine;
      if (engine === 'vision' || (engine === 'auto' && looksLowConfidence(paras))) {
        // 用 setTimeout 让本页先画出来，避免请求把首屏拖慢
        setTimeout(() => {
          if (currentPage === pageNum) void requestVisionSegmentation(pageNum);
        }, 60);
      }
    } catch (e) {
      console.warn('[Viewer] 视觉分割调度失败:', e);
    }

    // 上一轮（或上次会话）已经用本地模型识别过的公式，先回填到刚解析出来的段落上。
    // 段落每次翻页都会重建，模型结果不能跟着丢——否则每次翻回来都要重新识别一遍（400ms × 几十条）。
    restoreModelMathFromArchive(pageNum, paras);

    // 【顺序很重要】归档必须在 renderTranslationCards 之后：
    // 卡片渲染时才会把缓存里的译文回填到段落上，先归档就会存下一堆"没有译文"的快照
    // （导出 PDF 时表现为整篇都是"（本段尚未翻译）"）。
    archivePageParagraphs(pageNum, paras);
    if (typeof invalidateMathIndex === 'function') {
      invalidateMathIndex();
    }

    // 把本页正文同步给扩展，供 AI 问答做全文检索（旧版问答只能看到一个段落）
    try {
      vscode.postMessage({
        type: 'syncPageText',
        page: pageNum,
        paragraphs: paras
          .filter(p => p.cleanText && p.cleanText.trim().length > 20)
          .map(p => ({ type: p.type, text: p.cleanText }))
      });
    } catch (e) {}
    return { paras };
  }

  // 严密保护学术缩写的句子拆分器 (杜绝 et al., e.g., Fig. 1 碎片化错误)
  // startIdx / endIdx 与 cleanText 严格自洽：不再出现「文本已 trim 但下标没跟着挪」的错位。
  function splitEnglishSentencesSmart(text) {
    if (!text) return [];
    const out = [];
    // 允许公式序号跟随在句号/标点或分号/逗号后，如 "V. (1)"、"Attention(...). (4)"、"; (2)"：序号属于公式，不漏到下一句
    const endRegex = /([.?!]["'”’)\]]?(?:\s*\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\))?|[,;]\s*\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\))(\s+|$)/g;
    // 注意：这里**故意不包含** "\b[A-Z]\.$"（单个大写字母 + 句号）。
    // 旧版把它当"作者姓名缩写"，但 ML/数学论文里 "the set S." / "denoted X." / "matrix W."
    // 极其常见，结果是整段被吞成一句、逐句对齐彻底失效。
    // 单字母缩写（J. Smith）在正文里远少于变量名后跟句号，两害相权取其轻。
    const ABBREV_RE = new RegExp(
      '(?:\\b(?:et\\s+al|e\\.g|i\\.e|i\\.i\\.d|w\\.r\\.t|a\\.k\\.a|s\\.t|w\\.l\\.o\\.g|cf|vs|etc|fig|figs|tab|eq|eqs|ref|refs|no|vol|pp|sec|secs|ch|chap|' +
        'dr|mr|mrs|ms|prof|approx|ca|min|max|avg|std|ed|eds|al|inc|ltd|univ|dept|resp|suppl)\\.' +
        // 任意 "i.i.d." / "w.r.t." / "U.S." 形式的点号缩写：至少两个"字母+点"
        '|(?:^|[\\s(])(?:[A-Za-z]\\.){2,})$',
      'i'
    );
    // 纯序号/列表标记："1." "2)" "(3)" "III." "a)" —— 它们不是句子，必须跟后面的文字在一起
    const LIST_MARKER_RE = /^(?:[(\[]?\s*(?:\d{1,2}|[IVXLC]{1,6}|[a-z])\s*[)\].:：]|(?:\d{1,2}|[IVXLC]{1,6})\.\d+[.)])$/;

    let searchFrom = 0;
    let match;
    while ((match = endRegex.exec(text)) !== null) {
      let endPos = match.index + match[1].length;
      let body = text.slice(searchFrom, endPos).trim();

      if (!body) {
        searchFrom = match.index + match[0].length;
        continue;
      }

      // 1. A sentence must contain at least one word character (letter, digit, or CJK)
      if (!/[a-zA-Z0-9\u4e00-\u9fff]/.test(body)) continue;

      // 2. Ellipsis protection: dots preceded or followed by another dot are part of an ellipsis, not sentence ends
      const isDot = match[1].startsWith('.');
      if (isDot) {
        if (/(?:\.\s*|\.)$/.test(text.slice(0, match.index))) continue;
        if (/^\s*\./.test(text.slice(endPos))) continue;
      }

      /*
       * 【列表编号不能当句末】——实测 1312.6114（VAE）第 2 页：
       *   `… three related problems in the above scenario: 1. Efficient approximate ML …`
       * 被切成「… scenario: 1.」+「Efficient approximate ML …」两句，整段逐句对齐因此错位。
       * 纯数字编号（`1.` / `2.`）后面紧跟大写正文时，它属于下一句的引导标记。
       */
      const nextRaw = text.slice(endPos).replace(/^\s+/, '');
      if (/(?:^|:\s*)\d{1,2}\.$/.test(body) && /^[A-Z]/.test(nextRaw)) continue;
      /*
       * 【分号后的 (2)/(3) 是列表枚举，不是公式编号】：
       *   `The process consists of two steps: (1) …; (2) a value x(i) is generated …`
       * 旧逻辑把 `; (2)` 当"公式编号收尾"，在 `(2)` 后断句，下一句以 `a value` 开头。
       * 下一句以小写开头时，保留在同一句里。
       */
      if (/^[,;]/.test(match[1]) && /^[a-z]/.test(nextRaw)) continue;

      // 3. A sentence boundary cannot be directly followed by punctuation or lowercase letters
      if (nextRaw.length > 0) {
        if (/^[,;:)]/.test(nextRaw)) continue;
        if (isDot && /^[a-z]/.test(nextRaw)) continue;
      }

      // 检查是否有公式序号被粘在末尾：形如 "... . (3)"
      const trailingEqMatch = body.match(/([.?!]["'”’)\]]?)\s*(\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\))$/);
      if (trailingEqMatch) {
        const mainSentence = body.slice(0, body.length - trailingEqMatch[0].length) + trailingEqMatch[1];

        // 1) 若主句末尾命中学术缩写（如 "Smith et al. (2020)"）→ (2020) 是年份非公式，且 et al. 不是句末，继续往后找
        if (ABBREV_RE.test(mainSentence.trim())) {
          continue;
        }

        // 2) 若主句不含数学公式特征（= / \approx 等），而后面紧跟大写字母，说明括号数字是后续列表编号（如 "(2) ... frames. (3) The..."）
        const hasMathSymbol = /[-=+\\/_′'⊤√*^<>≈≤≥~·]|Attention|softmax|MultiHead/i.test(mainSentence);
        const remaining = text.slice(endPos).trimStart();
        const nextIsCapitalWord = /^[A-Z][a-z]/.test(remaining);
        if (!hasMathSymbol && nextIsCapitalWord) {
          // 将 (3) 吐回给下一句，当前句截断在标点处
          endPos = match.index + trailingEqMatch[1].length;
          body = text.slice(searchFrom, endPos).trim();
        }
      } else {
        if (ABBREV_RE.test(body)) continue;
      }

      if (LIST_MARKER_RE.test(body)) continue;

      const raw = text.slice(searchFrom, endPos);
      const lead = raw.length - raw.trimStart().length;
      out.push({ text: body, startIdx: searchFrom + lead, endIdx: endPos });
      searchFrom = endPos;
      while (searchFrom < text.length && /\s/.test(text[searchFrom])) {
        searchFrom++;
      }
    }

    const tailRaw = text.slice(searchFrom);
    const tail = tailRaw.trim();
    if (tail) {
      const lead = tailRaw.length - tailRaw.trimStart().length;
      out.push({
        text: tail,
        startIdx: searchFrom + lead,
        endIdx: searchFrom + lead + tail.length
      });
    }

    // 二次清理：剥离句首残留的孤立公式标号与分母残渣（如 "(1) dk The logic..."、"(4) Here..."、"in which..." 前的公式片段）
    const finalOut = [];
    for (let i = 0; i < out.length; i++) {
      const cur = out[i];

      // 1) 句首带公式序号与残渣：如 "(1) dk The..."、"dk The..."
      // 仅当上一句是公式、或本句以公式编号+公式残渣开头，且后跟真正以大写字母开头的正文句时剥离，
      // 绝不误伤普通正文跨段碎片（如 "target object [2,34] ..."）或列表序号（如 "(2) The encoder ..."）。
      let leadEqMatch = null;
      if (finalOut.length > 0) {
        const prev = finalOut[finalOut.length - 1];
        const prevIsMath = /[-=+\\/_′'⊤√*^<>≈≤≥~·]|Attention|softmax|MultiHead|\([1-9]\d{0,2}\)$/i.test(prev.text);
        if (prevIsMath) {
          leadEqMatch = cur.text.match(/^((?:\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\)\s*)?(?:[-a-z0-9_′'⊤√+*^/]{1,5}\s+)+)([A-Z“"'].*)$/);
        }
      } else {
        // 第一句：若明确带 "(1) dk The..." 公式序号+残渣，且后跟大写正文单词
        leadEqMatch = cur.text.match(/^(\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\)\s*(?:[-a-z0-9_′'⊤√+*^/]{1,5}\s+)+)([A-Z“"'].*)$/);
      }
      if (leadEqMatch && leadEqMatch[1].trim() && leadEqMatch[2]) {
        const prefix = leadEqMatch[1];
        if (finalOut.length > 0) {
          const prev = finalOut[finalOut.length - 1];
          prev.endIdx = cur.startIdx + prefix.length;
          while (prev.endIdx > prev.startIdx && /\s/.test(text[prev.endIdx - 1])) {
            prev.endIdx--;
          }
          prev.text = text.slice(prev.startIdx, prev.endIdx);
        }
        cur.startIdx = cur.startIdx + prefix.length;
        while (cur.startIdx < cur.endIdx && /\s/.test(text[cur.startIdx])) {
          cur.startIdx++;
        }
        cur.text = text.slice(cur.startIdx, cur.endIdx);
      }

      // 2) 句首在公式分母等数字后紧接引导从句（如 "10000 d model in which pos denotes..."）
      const clauseSplit = cur.text.match(/^((?:.+?\s+)?(?:\d+\s+)?(?:d\s+model\s+)+)(in\s+which|where|with)\b(.*)$/i);
      if (clauseSplit && clauseSplit[1].trim()) {
        const mathPrefix = clauseSplit[1];
        if (finalOut.length > 0) {
          const prev = finalOut[finalOut.length - 1];
          prev.endIdx = cur.startIdx + mathPrefix.length;
          while (prev.endIdx > prev.startIdx && /\s/.test(text[prev.endIdx - 1])) {
            prev.endIdx--;
          }
          prev.text = text.slice(prev.startIdx, prev.endIdx);
        }
        cur.startIdx = cur.startIdx + mathPrefix.length;
        while (cur.startIdx < cur.endIdx && /\s/.test(text[cur.startIdx])) {
          cur.startIdx++;
        }
        cur.text = text.slice(cur.startIdx, cur.endIdx);
      }

      finalOut.push(cur);
    }

    return finalOut;
  }

  function splitChineseSentences(text) {
    if (!text) return [];
    const parts = text.match(/[^。！？；\n]+[。！？；\n]?/g);
    if (!parts) return [text];
    return parts.map(s => s.trim()).filter(Boolean);
  }

  // ====================== 核心：DOM Range 字符物理级精准高光引擎 ======================
  // 100% 贴合字符边缘，严格止于句号标点，绝不越界，绝不遮挡文字，按 span 隔离杜绝跨栏穿透
  function getSentenceHighlightRects(para, sentIdx, pageWrapper) {
    if (!para.sentencesEn || !para.sentencesEn[sentIdx] || !para.charMap || para.charMap.length === 0) return [];
    const sent = para.sentencesEn[sentIdx];

    const startIdx = Math.max(0, Math.min(sent.startIdx, para.charMap.length - 1));
    const endIdx = Math.max(0, Math.min(sent.endIdx - 1, para.charMap.length - 1));
    if (startIdx > endIdx) return [];

    // 按 span 分组提取每个 span 中该句子所占的真实字符切片
    const spanMap = new Map();
    for (let i = startIdx; i <= endIdx; i++) {
      const charInfo = para.charMap[i];
      if (!charInfo || !charInfo.span) continue;
      const { span, offset } = charInfo;
      if (!spanMap.has(span)) {
        spanMap.set(span, { minOffset: offset, maxOffset: offset });
      } else {
        const item = spanMap.get(span);
        if (offset < item.minOffset) item.minOffset = offset;
        if (offset > item.maxOffset) item.maxOffset = offset;
      }
    }

    const rects = [];
    const wrapperRect = pageWrapper.getBoundingClientRect();

    spanMap.forEach(({ minOffset, maxOffset }, span) => {
      const textNode = span.firstChild || span;
      const nodeLen = textNode.length !== undefined ? textNode.length : (textNode.textContent || '').length;
      // 公式 span 没有文本节点 → 用 span 自己的矩形整块高光（否则公式那块永远没有高光）
      if (nodeLen === 0) {
        const own = span.getBoundingClientRect ? span.getBoundingClientRect() : null;
        if (own && own.width > 1 && own.height > 1) {
          rects.push({
            left: Math.round(own.left - wrapperRect.left),
            top: Math.round(own.top - wrapperRect.top),
            width: Math.round(own.width),
            height: Math.round(own.height)
          });
        }
        return;
      }

      const safeStart = Math.min(Math.max(0, minOffset), nodeLen);
      const safeEnd = Math.min(Math.max(safeStart, maxOffset + 1), nodeLen);

      try {
        const range = document.createRange();
        range.setStart(textNode, safeStart);
        range.setEnd(textNode, safeEnd);

        const clientRects = Array.from(range.getClientRects());
        clientRects.forEach(r => {
          if (r.width > 1 && r.height > 1) {
            rects.push({
              left: Math.round(r.left - wrapperRect.left),
              top: Math.round(r.top - wrapperRect.top),
              width: Math.round(r.width),
              height: Math.round(r.height)
            });
          }
        });
      } catch (err) {
        console.warn('[Viewer] Span range rect error:', err);
      }
    });

    return mergeAdjacentLineRects(rects);
  }

  function getParagraphHighlightRects(para, pageWrapper) {
    if (!para.charMap || para.charMap.length === 0) return [];

    const spanMap = new Map();
    for (let i = 0; i < para.charMap.length; i++) {
      const charInfo = para.charMap[i];
      if (!charInfo || !charInfo.span) continue;
      const { span, offset } = charInfo;
      if (!spanMap.has(span)) {
        spanMap.set(span, { minOffset: offset, maxOffset: offset });
      } else {
        const item = spanMap.get(span);
        if (offset < item.minOffset) item.minOffset = offset;
        if (offset > item.maxOffset) item.maxOffset = offset;
      }
    }

    const rects = [];
    const wrapperRect = pageWrapper.getBoundingClientRect();

    spanMap.forEach(({ minOffset, maxOffset }, span) => {
      const textNode = span.firstChild || span;
      const nodeLen = textNode.length !== undefined ? textNode.length : (textNode.textContent || '').length;
      /*
       * 【公式 span 没有文本节点，必须整块高光】
       * 数学 item 在文本层里是**零宽字形**（帽子、上下标）甚至完全空的 div，
       * 于是 `nodeLen === 0` 直接 return —— 表现出来就是"公式那块没有高光"（用户反馈）。
       * 这里退化成"用这个 span 自己的矩形"，把整块公式一起盖上。
       */
      if (nodeLen === 0) {
        const own = span.getBoundingClientRect ? span.getBoundingClientRect() : null;
        if (own && own.width > 1 && own.height > 1) {
          rects.push({
            left: Math.round(own.left - wrapperRect.left),
            top: Math.round(own.top - wrapperRect.top),
            width: Math.round(own.width),
            height: Math.round(own.height)
          });
        }
        return;
      }

      const safeStart = Math.min(Math.max(0, minOffset), nodeLen);
      const safeEnd = Math.min(Math.max(safeStart, maxOffset + 1), nodeLen);

      try {
        const range = document.createRange();
        range.setStart(textNode, safeStart);
        range.setEnd(textNode, safeEnd);

        const clientRects = Array.from(range.getClientRects());
        clientRects.forEach(r => {
          if (r.width > 1 && r.height > 1) {
            rects.push({
              left: Math.round(r.left - wrapperRect.left),
              top: Math.round(r.top - wrapperRect.top),
              width: Math.round(r.width),
              height: Math.round(r.height)
            });
          }
        });
      } catch (err) {
        console.warn('[Viewer] Paragraph span range rect error:', err);
      }
    });

    return mergeAdjacentLineRects(rects);
  }

  // 智能合并同一视觉行内相邻或微重叠的字符碎片，形成连续优雅的荧光高光条
  function mergeAdjacentLineRects(rects) {
    if (rects.length <= 1) return rects;

    const sorted = [...rects].sort((a, b) => {
      if (Math.abs(a.top - b.top) > 4) return a.top - b.top;
      return a.left - b.left;
    });

    const merged = [];
    let cur = sorted[0];

    for (let i = 1; i < sorted.length; i++) {
      const next = sorted[i];
      const sameLine = Math.abs(cur.top - next.top) <= 4 && Math.abs(cur.height - next.height) <= 6;
      const curRight = cur.left + cur.width;
      const horizontalOverlap = next.left <= curRight + 8;

      if (sameLine && horizontalOverlap) {
        const newLeft = Math.min(cur.left, next.left);
        const newRight = Math.max(curRight, next.left + next.width);
        const newTop = Math.min(cur.top, next.top);
        const newBottom = Math.max(cur.top + cur.height, next.top + next.height);

        cur = {
          left: newLeft,
          top: newTop,
          width: newRight - newLeft,
          height: newBottom - newTop
        };
      } else {
        merged.push(cur);
        cur = next;
      }
    }
    merged.push(cur);

    // 二次聚合：行内公式的上下标（字号小、top 偏移 ±6px）以及 CMEX 定界符（top 偏高）
    // 在第一轮会留作独立碎片，导致公式区域叠出几十个带边框的小黄框。
    // 将同一视觉行内纵向重叠、横向相邻的碎片并入主行高光带（保持主行高度与上下边）。
    const byWidth = merged
      .map((r, idx) => ({ ...r, _idx: idx }))
      .sort((a, b) => b.width - a.width || b.height - a.height);
    const absorbed = new Set();
    const rowBars = [];
    for (const host of byWidth) {
      if (absorbed.has(host._idx)) continue;
      absorbed.add(host._idx);
      let left = host.left;
      let right = host.left + host.width;
      const top = host.top;
      const height = host.height;
      const centerY = top + height / 2;
      let changed = true;
      while (changed) {
        changed = false;
        for (const cand of byWidth) {
          if (absorbed.has(cand._idx)) continue;
          const candRight = cand.left + cand.width;
          const hNear = cand.left <= right + 12 && candRight >= left - 12;
          if (!hNear) continue;
          const candCenterY = cand.top + cand.height / 2;
          const vOverlap = Math.min(top + height, cand.top + cand.height) - Math.max(top, cand.top);
          const sameVisualRow =
            Math.abs(centerY - candCenterY) <= Math.max(height, cand.height) * 0.62 ||
            vOverlap >= Math.min(height, cand.height) * 0.45;
          if (sameVisualRow) {
            left = Math.min(left, cand.left);
            right = Math.max(right, candRight);
            absorbed.add(cand._idx);
            changed = true;
          }
        }
      }
      rowBars.push({ left, top, width: right - left, height });
    }
    rowBars.sort((a, b) => (Math.abs(a.top - b.top) > 4 ? a.top - b.top : a.left - b.left));
    return rowBars;
  }

  /**
   * 高光对齐诊断开关（排查"高光看起来偏移/盖错地方"时用）。
   *
   * 【为什么需要它】高光矩形是用 `range.getClientRects()` 从**真实渲染出来的文字**量的，
   * 所以"坐标算错"在原理上不成立。剩下的可能就是"量到的字符区间不对"——
   * 那必须把**被量的文字**显示出来才能判断：把文本层变成可见，
   * 高光块应当正好压在它所覆盖的那几个字上面（字被盖住就说明区间选对了）。
   *
   * 打开方式：在阅读器里按 Ctrl+Shift+D（或 F1 命令面板运行 Developer: Toggle Developer Tools
   * 后在 Console 里执行 __academicDebugTextLayer()）。
   * 也可以只开一次排查：控制台执行 __academicDebugTextLayer('pair') 会额外把
   * "高光块的 left/top/width/height"与"被量到的文字"一起打印出来。
   */
  function toggleTextLayerDebug(mode) {
    const on = document.body.classList.toggle('debug-text-layer');
    const report = [];
    const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
    const overlay = document.getElementById(`focusHighlightLayer_${currentPage}`);
    if (pageWrapper && overlay) {
      const wrapRect = pageWrapper.getBoundingClientRect();
      const rects = [...overlay.querySelectorAll('.focus-highlight-rect')].map(el => ({
        cls: el.className,
        left: Math.round(parseFloat(el.style.left) || 0),
        top: Math.round(parseFloat(el.style.top) || 0),
        w: Math.round(parseFloat(el.style.width) || 0),
        h: Math.round(parseFloat(el.style.height) || 0)
      }));
      report.push(`高光块 ${rects.length} 个（页码 ${currentPage}）：`);
      rects.forEach(r => report.push(`   ${r.cls} left=${r.left} top=${r.top} ${r.w}×${r.h}`));
      // 逐个高光块，把"它实际压住的文本"读出来——这是判断区间对错的直接证据
      const spans = [...pageWrapper.querySelectorAll('.text-layer span')];
      const probe = (cx, cy) => {
        let best = null, bestDist = Infinity;
        spans.forEach(sp => {
          const r = sp.getBoundingClientRect();
          if (cx >= r.left - 2 && cx <= r.right + 2 && cy >= r.top - 2 && cy <= r.bottom + 2) {
            const d = Math.abs(cy - (r.top + r.bottom) / 2);
            if (d < bestDist) { bestDist = d; best = sp; }
          }
        });
        return best ? String(best.textContent || '').slice(0, 60) : '(该点没有文字层 span)';
      };
      rects.slice(0, 6).forEach(r => {
        const cx = wrapRect.left + r.left + Math.min(12, r.w / 2);
        const cy = wrapRect.top + r.top + r.h / 2;
        report.push(`   块@(${r.left},${r.top}) 压住的文字：${JSON.stringify(probe(cx, cy))}`);
      });

      /*
       * 【决定性自检】文本层 span 的**实际渲染位置** vs **按 PDF 坐标推算的位置**。
       *
       * 为什么这条最关键：高光的矩形是用 `range.getClientRects()` 从文本层量出来的，
       * 所以"高光偏了"等价于"文本层本身没有落在 PDF 字形上"。
       * 两者一致 → 文本层是对的，问题在别处；两者差一个固定量 → 抓到现行（缩放/翻转/原点没对齐）。
       * 推算口径：pdf.js 的 y 向下翻转后，基线 = 页面高 - pdfY，再乘缩放。
       */
      const content = pageWrapper.querySelector('.text-layer') || pageWrapper;
      const contentRect = content.getBoundingClientRect();
      const pageH = (currentViewport && currentViewport.height) ? currentViewport.height : contentRect.height;
      const scale = currentScale || 1;
      const items = (currentTextContent && currentTextContent.items) || [];
      const diffs = [];
      spans.slice(0, 400).forEach((sp, idx) => {
        const it = items[sp._pdfIdx !== undefined ? sp._pdfIdx : idx];
        if (!it || !it.transform) return;
        const r = sp.getBoundingClientRect();
        if (!r.height) return;
        // 期望：该 span 的底部（基线附近）应落在 页面顶 + (页面高 - pdfY)*scale
        const expectedBaseline = contentRect.top + (pageH - it.transform[5]) * scale;
        // 实际：盒子的底边（近似基线下方一点）
        const actualBottom = r.bottom;
        diffs.push({ idx, d: actualBottom - expectedBaseline, txt: String(it.str || '').slice(0, 18), pdfY: it.transform[5] });
      });
      if (diffs.length) {
        const avg = diffs.reduce((n, x) => n + x.d, 0) / diffs.length;
        const min = Math.min(...diffs.map(x => x.d));
        const max = Math.max(...diffs.map(x => x.d));
        report.push(
          `文本层位置自检：对比 ${diffs.length} 个 span，偏差 平均 ${avg.toFixed(1)}px（最小 ${min.toFixed(1)} / 最大 ${max.toFixed(1)}）`
        );
        report.push(`   期望口径：基线 = 页面顶 + (页面高 ${pageH.toFixed(1)} − pdfY) × 缩放 ${scale.toFixed(3)}`);
        if (Math.abs(avg) > 2) {
          report.push('   ⚠️ 平均偏差超过 2px → 文本层没有落在 PDF 字形上，这就是高光偏移的根因');
          diffs.slice(0, 5).forEach(x => report.push(`      span#${x.idx} ${JSON.stringify(x.txt)} pdfY=${x.pdfY.toFixed(1)} 偏差 ${x.d.toFixed(1)}px`));
        } else {
          report.push('   ✅ 文本层与 PDF 字形对齐（偏差在 2px 内）');
        }
      }
    }
    report.push(`文本层可见化：${on ? '开' : '关'}（可见后，高光块应当正好盖住它对应的那几个字）`);
    report.forEach(line => console.log('[高光诊断] ' + line));
    showReaderToast(on ? '文本层已可见：看高光是否正好盖住它对应的文字' : '文本层已恢复隐藏', 'info');
    return report;
  }
  // 控制台/自动化可用
  window.__academicDebugTextLayer = toggleTextLayerDebug;

  // 快捷键入口：Ctrl+Shift+D 切换"文本层可见"（排查高光对齐时用；不影响其它快捷键）
  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || !e.shiftKey) return;
    const k = String(e.key || '').toLowerCase();
    if (k !== 'd') return;
    const tag = (e.target && e.target.tagName) || '';
    if (/^(INPUT|TEXTAREA)$/.test(tag)) return; // 输入框里按 Ctrl+Shift+D 不该被劫持
    e.preventDefault();
    toggleTextLayerDebug();
  });

  function clearAllHighlights() {
    const overlay = document.getElementById(`focusHighlightLayer_${currentPage}`);
    if (overlay) overlay.innerHTML = '';
  }

  function focusParagraphOnPdf(para, targetSentenceIdx) {
    activeFocusPara = para;
    activeFocusSentIdx = targetSentenceIdx;

    clearAllHighlights();

    const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
    const overlay = document.getElementById(`focusHighlightLayer_${currentPage}`);
    if (!pageWrapper || !overlay) return;

    overlay.innerHTML = '';

    let sentenceRects = [];
    let paraRects = [];

    if (targetSentenceIdx !== undefined && para.sentencesEn && para.sentencesEn[targetSentenceIdx]) {
      // 1. 获取目标句子的精准字符物理视口矩形
      sentenceRects = getSentenceHighlightRects(para, targetSentenceIdx, pageWrapper);
      // 2. 同时获取整个段落的弱背景矩形作为上下文烘托
      paraRects = getParagraphHighlightRects(para, pageWrapper);

      // 绘制段落浅底色
      paraRects.forEach(rect => {
        const bg = document.createElement('div');
        bg.className = 'focus-highlight-rect para-backdrop';
        bg.style.left = `${rect.left}px`;
        bg.style.top = `${rect.top + 1}px`;
        bg.style.width = `${rect.width}px`;
        bg.style.height = `${Math.max(6, rect.height - 2)}px`;
        overlay.appendChild(bg);
      });

      // 绘制句子的金黄色荧光高亮笔触（微调垂直内边距，两行以上绝不重叠）
      sentenceRects.forEach(rect => {
        const mark = document.createElement('div');
        mark.className = 'focus-highlight-rect sentence-active';
        mark.style.left = `${rect.left}px`;
        mark.style.top = `${rect.top + 1}px`;
        mark.style.width = `${rect.width}px`;
        mark.style.height = `${Math.max(6, rect.height - 2)}px`;
        overlay.appendChild(mark);
      });
    } else {
      // 图表/表格卡片优先按完整 chartMeta.cropRect 在左侧原件上绘制清晰区域框
      const chartMeta = isChartExplainPara(para) ? resolveChartMeta(para) : null;
      const chartCrop = chartMeta && chartMeta.cropRect ? chartMeta.cropRect : null;
      const canvasEl = pageWrapper.querySelector('canvas.pdf-canvas') || pageWrapper.querySelector('canvas');
      const solved = pageV2SolvedCache.get(currentPage);
      if (chartCrop && canvasEl && solved && solved.pageW > 0 && solved.pageH > 0) {
        const cssW = canvasEl.offsetWidth || canvasEl.getBoundingClientRect().width || 0;
        const cssH = canvasEl.offsetHeight || canvasEl.getBoundingClientRect().height || 0;
        if (cssW > 0 && cssH > 0) {
          const sx = cssW / solved.pageW;
          const sy = cssH / solved.pageH;
          const left = Math.max(0, chartCrop.x0 * sx);
          const top = Math.max(0, chartCrop.y0 * sy);
          const width = Math.max(24, (chartCrop.x1 - chartCrop.x0) * sx);
          const height = Math.max(24, (chartCrop.y1 - chartCrop.y0) * sy);
          const frame = document.createElement('div');
          frame.className = 'focus-highlight-rect chart-region-frame';
          frame.style.left = `${left}px`;
          frame.style.top = `${top}px`;
          frame.style.width = `${width}px`;
          frame.style.height = `${height}px`;
          overlay.appendChild(frame);
          paraRects = [{ left, top, width, height }];
        }
      }
      if (paraRects.length === 0) {
        // 聚焦整段
        paraRects = getParagraphHighlightRects(para, pageWrapper);
        paraRects.forEach(rect => {
          const mark = document.createElement('div');
          mark.className = 'focus-highlight-rect para-active';
          mark.style.left = `${rect.left}px`;
          mark.style.top = `${rect.top + 1}px`;
          mark.style.width = `${rect.width}px`;
          mark.style.height = `${Math.max(6, rect.height - 2)}px`;
          overlay.appendChild(mark);
        });
      }
    }

    // 绘制段落左侧指示色带
    if (paraRects.length > 0) {
      let minTop = Infinity;
      let maxBottom = -Infinity;
      let minLeft = Infinity;
      paraRects.forEach(r => {
        if (r.top < minTop) minTop = r.top;
        if (r.top + r.height > maxBottom) maxBottom = r.top + r.height;
        if (r.left < minLeft) minLeft = r.left;
      });

      if (minTop !== Infinity && maxBottom !== -Infinity) {
        const ribbon = document.createElement('div');
        ribbon.className = 'para-bracket-ribbon';
        ribbon.style.left = `${Math.max(4, minLeft - 10)}px`;
        ribbon.style.top = `${minTop - 2}px`;
        ribbon.style.height = `${maxBottom - minTop + 4}px`;
        overlay.appendChild(ribbon);
      }
    }

    // 平滑滚动居中聚焦视野
    const anchorRect = sentenceRects.length > 0 ? sentenceRects[0] : (paraRects.length > 0 ? paraRects[0] : null);
    if (anchorRect && dom.pdfViewerContainer) {
      const container = dom.pdfViewerContainer;
      const targetY = pageWrapper.offsetTop + anchorRect.top - 100;
      container.scrollTo({
        top: Math.max(0, targetY),
        behavior: 'smooth'
      });
    }

    // 唤醒段落聚焦灵动快捷条 (让用户点击段落后随时可用工具栏)
    showParaFocusBar(para, targetSentenceIdx, anchorRect, pageWrapper);

    // 联动右侧卡片与逐句高亮：在任何调用路径下（点击、定位、批注、选中），右侧对应的中文翻译卡片 100% 获得高光！
    const card = document.getElementById(`transCard_${currentPage}_${para.id}`);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      clearSentenceHighlights();

      let targetRow = null;
      if (targetSentenceIdx !== undefined && targetSentenceIdx >= 0) {
        targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${targetSentenceIdx}"]`);
      }
      if (!targetRow && para.sentencesEn && para.sentencesEn.length > 0) {
        targetRow = card.querySelector('.sentence-pair-row[data-sent-idx="0"]') || card.querySelector('.sentence-pair-row');
      }
      if (targetRow) {
        highlightSentenceCard(targetRow);
        targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        highlightCard(card);
      }

      if (targetSentenceIdx !== undefined && targetSentenceIdx >= 0) {
        const zhSpans = card.querySelectorAll('.zh-sentence');
        if (zhSpans.length > 0 && zhSpans[targetSentenceIdx]) {
          zhSpans[targetSentenceIdx].classList.add('sentence-matched');
        }
        const enSpans = card.querySelectorAll('.en-sentence');
        if (enSpans.length > 0 && enSpans[targetSentenceIdx]) {
          enSpans[targetSentenceIdx].classList.add('sentence-matched');
        }
      }
    }
  }

  /**
   * 重新计算聚焦条位置——它必须**跟着高亮的那句话走**。
   *
   * 旧实现只在弹出时算一次坐标（position: fixed），滚动后卡片就定在原地，
   * 而原 PDF 里的高亮笔触是画在页面坐标系里的、会跟着滚——两者当场脱节。
   * 现在滚动/缩放时都按同一套公式重算；锚点完全移出可视区则隐藏，滚回来自动恢复。
   */
  /**
   * 计算"点句子浮出的工具条"该停在哪。
   *
   * 【为什么不再默认停在句子正上方】用户反馈"点击句子弹出的卡片还是在上方"。
   * 旧规则是 `top = 句子顶部 - 条高 - 10`，即**故意压在选中句子的上一行**上；
   * 而这条工具条宽约 280px、含 6 个按钮，正文行距只有十几像素——
   * 无论怎么微调都会遮住上一行文字。
   *
   * 新规则：**贴到 PDF 阅读区的一侧边缘**，纵向对齐到这一句。
   * 选哪侧：先看哪边离阅读区边缘更近（句子偏左就靠左、偏右就靠右）；
   * 右侧还要避开译文/笔记面板（`.right-pane`），否则等于"跑到别的区域去压住译文"。
   *
   * 抽成纯函数是为了能写回归测试：这段逻辑只看数字，一旦被改回"压在正上方"，
   * 测试会立刻失败（真实 DOM 里的表现没法用 jsdom 量，只能把算法本身钉住）。
   *
   * @returns {{left:number, top:number}}
   */
  function computeFocusBarPlacement(geom) {
    const {
      anchorLeft, anchorWidth, anchorHeight, pageLeft, viewTop,
      paneLeft, paneRight, paneRightLimit, barW, barH,
      winW, winH
    } = geom;
    const anchorMid = pageLeft + anchorLeft + anchorWidth / 2;
    // 选中句在**视口坐标**下的左右边缘（pageLeft 是页面元素的视口 x）
    const anchorLeftView = pageLeft + anchorLeft;
    const anchorRight = anchorLeftView + anchorWidth;
    const EDGE = 12;
    const roomLeft = anchorMid - paneLeft;
    const roomRight = paneRightLimit - anchorMid;
    // 贴着某一侧时，整条能不能放下
    const fitsRight = (paneRightLimit - EDGE - barW) >= paneLeft;
    const fitsLeft = (paneLeft + EDGE + barW) <= paneRightLimit;
    /*
     * 选边：
     *   ① 只有一侧放得下 → 用那一侧；
     *   ② 两侧都放得下 → 用**离句子更近**的一侧；正好居中（两边一样宽）时取右侧，
     *      因为阅读区右缘本来就是空白，靠右边不会挡住正文行首。
     */
    let useRight;
    if (fitsRight && !fitsLeft) useRight = true;
    else if (fitsLeft && !fitsRight) useRight = false;
    else useRight = roomRight <= roomLeft;
    const GAP = 10; // 工具条与选中文字之间必须留出的空隙（不能贴着字）

    /*
     * 选定一侧之后，再按"别贴到字上"收敛一次：
     *   靠左 → 整条的右边缘必须在句子左边缘左侧 GAP 之外；
     *   靠右 → 整条的左边缘必须在句子右边缘右侧 GAP 之外。
     * 因为工具条已经改成 96px 的竖条，页边距通常放得下；
     * 实在放不下（极窄窗口）就让它稍微出界，也不许压字——
     * 与"按钮被裁掉一点点"相比，"压住用户正在读的字"是严重得多的体验问题。
     */
    let left = useRight ? (paneRightLimit - barW - EDGE) : (paneLeft + EDGE);
    if (useRight) {
      const minLeft = anchorRight + GAP;
      if (left < minLeft) left = minLeft;
    } else {
      const maxLeft = anchorLeftView - GAP - barW;
      if (left > maxLeft) left = maxLeft;
    }
    // 纵向对齐到这一句的中间（不再减去条高往上顶）
    let top = viewTop + anchorHeight / 2 - barH / 2;
    void paneRight;

    // 左右夹取：左边界允许贴近 4（竖条很窄，出界也只裁掉一点边），右侧不许溢出
    const clampedLeft = Math.max(4, Math.min(winW - barW - 20, left));
    const clampedTop = Math.max(50, Math.min(winH - barH - 12, top));
    return { left: Math.round(clampedLeft), top: Math.round(clampedTop) };
  }

  function positionParaFocusBar() {
    const a = activeFocusAnchor;
    const bar = dom.paraFocusBar;
    if (!a || !bar) return;
    const { para, targetSentenceIdx, pageWrapper } = a;
    if (!pageWrapper || !pageWrapper.isConnected) {
      hideParaFocusBar();
      return;
    }

    const rects =
      targetSentenceIdx !== undefined
        ? getSentenceHighlightRects(para, targetSentenceIdx, pageWrapper)
        : getParagraphHighlightRects(para, pageWrapper);
    const anchorRect = rects.length > 0 ? rects[0] : null;
    if (!anchorRect) {
      hideParaFocusBar();
      return;
    }

    const pageRect = pageWrapper.getBoundingClientRect();
    const viewTop = pageRect.top + anchorRect.top;
    const viewBottom = viewTop + anchorRect.height;

    // 可停靠范围：PDF 阅读区，右侧还要让开译文/笔记面板（否则会压住译文）
    const paneRect = dom.pdfViewerContainer
      ? dom.pdfViewerContainer.getBoundingClientRect()
      : { left: 0, right: window.innerWidth };
    const rpEl = document.querySelector('.right-pane');
    const rpRect = rpEl ? rpEl.getBoundingClientRect() : null;
    const paneRightLimit = rpRect && rpRect.width > 0 ? Math.min(paneRect.right, rpRect.left) : paneRect.right;

    // 可视区：优先用 PDF 滚动容器，拿不到就退回窗口
    const cRect = dom.pdfViewerContainer
      ? dom.pdfViewerContainer.getBoundingClientRect()
      : { top: 46, bottom: window.innerHeight };

    if (viewBottom < cRect.top + 4 || viewTop > cRect.bottom - 4) {
      // 高亮句已滚出可视区 → 收起卡片
      bar.style.display = 'none';
      bar.dataset.hiddenByScroll = '1';
      return;
    }

    const barW = bar.offsetWidth || 280;
    const barH = bar.offsetHeight || 34;

    const anchored = computeFocusBarPlacement({
      anchorLeft: anchorRect.left,
      anchorWidth: anchorRect.width,
      anchorHeight: anchorRect.height,
      pageLeft: pageRect.left,
      viewTop,
      paneLeft: paneRect.left,
      paneRight: paneRect.right,
      paneRightLimit,
      barW,
      barH,
      winW: window.innerWidth,
      winH: window.innerHeight
    });
    const left = anchored.left;
    const top = anchored.top;

    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
    bar.style.display = 'flex';
    bar.style.visibility = 'visible';
    bar.style.opacity = '1';
    bar.dataset.hiddenByScroll = '';
  }

  function requestFocusBarReposition() {
    if (!activeFocusAnchor || focusBarRaf) return;
    focusBarRaf = requestAnimationFrame(() => {
      focusBarRaf = 0;
      positionParaFocusBar();
    });
  }

  function bindFocusBarFollow() {
    if (focusFollowBound) return;
    focusFollowBound = true;
    const target = dom.pdfViewerContainer || window;
    target.addEventListener('scroll', requestFocusBarReposition, { passive: true });
    window.addEventListener('resize', requestFocusBarReposition);
    // 左右两侧的译文栏各自滚动时，PDF 区可能不动，但卡片仍需保持在原位
    document.querySelectorAll('.column-content, .translation-column, .pdf-pane').forEach(col => {
      col.addEventListener('scroll', requestFocusBarReposition, { passive: true });
    });
  }

  function showParaFocusBar(para, targetSentenceIdx, anchorRect, pageWrapper) {
    if (!dom.paraFocusBar || !anchorRect || !pageWrapper) return;
    activeFocusPara = para;
    activeFocusSentIdx = targetSentenceIdx;
    activeFocusAnchor = { para, targetSentenceIdx, pageWrapper };
    bindFocusBarFollow();

    let label = '当前段落';
    if (para.type === 'title') label = '论文标题';
    else if (para.type === 'abstract') label = '摘要';
    else if (para.type === 'keywords') label = '关键词';
    else if (targetSentenceIdx !== undefined) label = `句子 #${targetSentenceIdx + 1}`;

    if (dom.focusBarLabel) dom.focusBarLabel.textContent = label;

    dom.paraFocusBar.style.display = 'flex';
    dom.paraFocusBar.style.visibility = 'visible';
    dom.paraFocusBar.style.opacity = '1';

    // 统一走同一套定位逻辑（页面相对坐标 + 可视区判断）
    positionParaFocusBar();
  }

  function hideParaFocusBar() {
    if (dom.paraFocusBar) {
      dom.paraFocusBar.style.display = 'none';
    }
  }

  // 底部速照栏已按用户需求禁用
  function updateDockedInspector(para, targetSentenceIdx) {
    if (dom.dockedInspector) {
      dom.dockedInspector.style.display = 'none';
    }
  }

  // ====================== 核心：PDF 原件单击直接对齐右侧卡片与高亮 ======================
  function bindPdfClickAlignment(textLayerDiv) {
    textLayerDiv.addEventListener('click', (e) => {
      const sel = window.getSelection();
      if (sel && sel.toString().trim().length > 0) return;

      let node = e.target;
      if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
      let paraSpan = node.closest('[data-para-id]');

      if (!paraSpan) {
        const x = e.clientX;
        const y = e.clientY;
        const probes = [-4, 4, -8, 8, -12, 12, -18, 18, -25, 25];
        for (const dy of probes) {
          const el = document.elementFromPoint(x, y + dy);
          if (el && textLayerDiv.contains(el)) {
            const candidate = el.closest('[data-para-id]');
            if (candidate) {
              paraSpan = candidate;
              break;
            }
          }
        }
      }

      if (!paraSpan) return;

      const pId = parseInt(paraSpan.getAttribute('data-para-id'), 10);
      const para = currentParagraphs.find(p => p.id === pId);
      if (!para) return;

      // 找到点击的具体字符或句子
      let clickedSentIdx = undefined;
      if (para.sentencesEn && para.sentencesEn.length > 0 && para.charMap) {
        let offset = 0;
        if (document.caretRangeFromPoint) {
          const range = document.caretRangeFromPoint(e.clientX, e.clientY);
          if (range && (range.startContainer === paraSpan || range.startContainer.parentElement === paraSpan)) {
            offset = range.startOffset;
          }
        }

        const charIdx = para.charMap.findIndex(c => c.span === paraSpan && c.offset >= offset);
        const targetIdx = charIdx !== -1 ? charIdx : para.charMap.findIndex(c => c.span === paraSpan);

        if (targetIdx !== -1) {
          const found = para.sentencesEn.findIndex(s => targetIdx >= s.startIdx && targetIdx <= s.endIdx);
          if (found !== -1) clickedSentIdx = found;
        }
      }

      // 1. PDF 原件物理高亮该句/段
      focusParagraphOnPdf(para, clickedSentIdx);

      // 2. 更新当前选区元数据，使得快捷键与弹窗能够获取精准的句子文本与物理矩形
      const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
      const rawRects = (clickedSentIdx !== undefined)
        ? (pageWrapper ? getSentenceHighlightRects(para, clickedSentIdx, pageWrapper) : [])
        : (pageWrapper ? getParagraphHighlightRects(para, pageWrapper) : []);
      const targetText = (clickedSentIdx !== undefined && para.sentencesEn && para.sentencesEn[clickedSentIdx])
        ? para.sentencesEn[clickedSentIdx].text
        : para.cleanText;

      currentSelectionInfo = {
        text: targetText,
        page: currentPage,
        range: null,
        rawRects: rawRects,
        paraIndex: para.id
      };

      // 3. 右侧卡片联动聚焦并平滑滚动到视野
      const card = document.getElementById(`transCard_${currentPage}_${para.id}`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        clearSentenceHighlights();

        let targetRow = null;
        if (clickedSentIdx !== undefined) {
          targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${clickedSentIdx}"]`);
        }
        if (!targetRow && para.sentencesEn && para.sentencesEn.length > 0) {
          targetRow = card.querySelector('.sentence-pair-row[data-sent-idx="0"]') || card.querySelector('.sentence-pair-row');
        }
        if (targetRow) {
          highlightSentenceCard(targetRow);
          targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
          highlightCard(card);
        }

        if (clickedSentIdx !== undefined) {
          const zhSpans = card.querySelectorAll('.zh-sentence');
          if (zhSpans.length > 0 && zhSpans[clickedSentIdx]) {
            zhSpans[clickedSentIdx].classList.add('sentence-matched');
          }
          const enSpans = card.querySelectorAll('.en-sentence');
          if (enSpans.length > 0 && enSpans[clickedSentIdx]) {
            enSpans[clickedSentIdx].classList.add('sentence-matched');
          }
        }
      }
    });
  }

  // ====================== 渲染右侧对照翻译卡片 ======================
  /**
   * 段落内容指纹：FNV-1a 32 位 + 字符数。
   * 旧实现取「正文前 28 个字母数字」，同页里两段开头同为 "In this paper, we propose…"
   * 就会拿到同一个键，于是段落之间互相串译文——这是"翻译对不上"的一大元凶。
   */
  function getParaSig(text) {
    const s = (text || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `${h.toString(16)}-${s.length}`;
  }

  function getParaCacheKey(pageNum, para) {
    const sig = paraCacheSig(para);
    // 缓存键里带上引擎标识：换引擎后旧译文自动失效，
    // 否则会继续复用上一个引擎翻出来的结果，让人以为"换了引擎没用"。
    const tag = currentEngineTag ? `${currentEngineTag}_` : '';
    return sig ? `${pageNum}_${tag}${sig}` : `${pageNum}_${para.id}`;
  }

  /**
   * 段落内容指纹（译文缓存键的正文部分）。
   *
   * 【混排段落加版本前缀】8.7 合并出来的"正文 + 公式同排"段落，送翻译的文本
   * 从"文本层残渣"换成了"散文 + ⟦公式⟧"（buildMergedMathTranslateInput）。
   * 如果指纹不变，用户会继续命中旧译文缓存，界面上看到的还是那串
   * 「… is the residual of detection …」——等于这次修复对老用户不生效。
   */
  function paraCacheSig(para) {
    const sig = getParaSig((para && (para.cleanText || para.text)) || '');
    return sig && para && para.mergedMath ? `m2_${sig}` : sig;
  }

  function findCachedTranslation(pageNum, para) {
    if (!para) return '';
    if (para.translation) return para.translation;

    const sig = paraCacheSig(para);
    if (!sig) return '';
    // 只按内容指纹精确命中（不再做前缀模糊匹配——那会把别段的译文贴过来）
    //
    // 【必须查带引擎标识的键】缓存**写入**用的是 getParaCacheKey()（`${page}_${引擎标识}_${指纹}`），
    // 这里以前只查 `${page}_${指纹}`，于是重开插件后一律查不到——
    // 表现是每段都要再向宿主问一遍（宿主命中缓存才把译文送回来），
    // 而且导出用的段落快照在那之前生成，就全是"未翻译"（用户反馈的"译文没同步"）。
    // 无标识键保留做兜底：0.5.1 之前存下的缓存没有标识。
    const tagged = `${pageNum}_${currentEngineTag ? `${currentEngineTag}_` : ''}${sig}`;
    if (paperData.translations[tagged]) return paperData.translations[tagged];
    // 混排段落的旧键（无 m1_ 前缀）里存的是"公式残渣直译"，绝不能再兜底复用
    if (para.mergedMath) return '';
    const legacyKey = `${pageNum}_${sig}`;
    if (paperData.translations[legacyKey]) return paperData.translations[legacyKey];
    return '';
  }

  function findCachedSentences(pageNum, para) {
    if (!para) return null;
    let list = null;
    if (para.sentenceTranslations && Array.isArray(para.sentenceTranslations) && para.sentenceTranslations.length > 0) {
      list = para.sentenceTranslations;
    } else if (paperData.sentenceTranslations) {
      const sig = paraCacheSig(para);
      if (sig) {
        // 与 findCachedTranslation 同理：先查带引擎标识的键，再兜底无标识键
        const tagged = `${pageNum}_${currentEngineTag ? `${currentEngineTag}_` : ''}${sig}`;
        const legacyKey = `${pageNum}_${sig}`;
        list = paperData.sentenceTranslations[tagged] || paperData.sentenceTranslations[legacyKey] || null;
      }
    }

    if (!list || !Array.isArray(list) || list.length === 0) return null;

    // 只有与英文句数严格相等、且没有空项时才算"真的对齐了"
    const sentences = para.sentencesEn || [];
    if (list.length !== sentences.length) return null;
    if (list.some(s => !s || !s.trim())) return null;

    return list;
  }

  /** 图表标签 / 页眉页脚页码（视觉判为 noise 的）：连卡片都不生成 */
  function isFigureLabelPara(para) {
    return !!para && (para.type === 'figure-label' || para.type === 'noise');
  }

  /** 是否属于已被合并到父级图表卡片中的子表或子标题（避免右侧出现重复卡片） */
  function isAbsorbedChartPara(para) {
    return Boolean(
      para &&
      para.chartMeta &&
      para.chartMeta.absorbedIntoParaId !== undefined &&
      para.chartMeta.absorbedIntoParaId !== null
    );
  }

  /** 解析段落对应的统一图表/表格元数据（兼容 v2 引擎与兜底旧版/视觉路径） */
  function resolveChartMeta(para) {
    if (!para || para.algorithm) return null;
    if (para.chartMeta && typeof para.chartMeta === 'object') {
      return para.chartMeta;
    }
    if (para.type === 'table') {
      return {
        kind: 'table',
        label: '数据表格',
        captionText: '',
        tableMarkdown: String(para.tableMarkdown || '').trim(),
        tableHeaders: Array.isArray(para.tableHeaders) ? para.tableHeaders.slice() : [],
        tableRowCount: Array.isArray(para.tableRows) ? para.tableRows.length : 0,
        cropRect: para.formulaCropRect || null
      };
    }
    if (para.type === 'caption') {
      const v2 = getV2();
      let info = null;
      if (v2 && typeof v2.parseChartCaptionInfo === 'function') {
        info = v2.parseChartCaptionInfo(para.cleanText || '');
      } else {
        const txt = String(para.cleanText || '').replace(/\s+/g, ' ').trim();
        const tm = /^((?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:le)?s?\.?\s*[A-Za-z]?[IVX\d]+(?:\.\d+)?|表\s*[A-Za-z]?\d+(?:\.\d+)?))\b/i.exec(txt);
        if (tm) info = { kind: 'table', label: tm[1].trim() };
        else {
          const fm = /^((?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Fig(?:ure)?s?\.?\s*[A-Za-z]?\d+(?:\.\d+)?|Chart\s*[A-Za-z]?\d+|Scheme\s*[A-Za-z]?\d+|Diagram\s*[A-Za-z]?\d+|图\s*[A-Za-z]?\d+(?:\.\d+)?))\b/i.exec(txt);
          if (fm) info = { kind: 'figure', label: fm[1].trim() };
        }
      }
      if (info) {
        return {
          kind: info.kind,
          label: info.label,
          captionText: String(para.cleanText || '').trim(),
          figureLabels: [],
          cropRect: null
        };
      }
    }
    return null;
  }

  /** 是否在右侧渲染为「图表解读」卡片（不再做生硬表格渲染或枯燥图注翻译） */
  function isChartExplainPara(para) {
    if (!para || para.algorithm || isAbsorbedChartPara(para)) return false;
    return Boolean(resolveChartMeta(para));
  }

  /** 图表解读的内容指纹缓存键（视觉精准定位后使用 chart3vg 前缀，自动替换此前可能半截裁切生成的旧缓存） */
  function getChartCacheKey(pageNum, para) {
    const meta = resolveChartMeta(para);
    if (!meta) return `chart2_${pageNum}_${para ? para.id : 0}`;
    const prefix = meta.visionGrounded ? 'chart3vg' : 'chart2';
    const basis = [
      meta.kind,
      meta.label,
      meta.captionText || '',
      meta.tableMarkdown || '',
      Array.isArray(meta.figureLabels) ? meta.figureLabels.join('|') : ''
    ].join('\n');
    const sig = getParaSig(basis);
    return sig ? `${prefix}_${pageNum}_${sig}` : `${prefix}_${pageNum}_${para ? para.id : 0}`;
  }

  /** 判断当前页是否可能包含图表或表格（纯文字页与仅含小图标/装饰线的页面直接跳过视觉定位，零额外开销） */
  function pageMayHaveCharts(pageNum, paras) {
    const list = Array.isArray(paras) ? paras : [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p) continue;
      if (isChartExplainPara(p)) return true;
      if (p.type === 'caption' || p.type === 'table' || p.type === 'figure-label') return true;
    }
    const solved = pageV2SolvedCache.get(pageNum);
    if (solved && solved.vectors) {
      const pw = solved.pageW || 612;
      const ph = solved.pageH || 792;
      if (
        Array.isArray(solved.vectors.images) &&
        solved.vectors.images.some(im => im && im.w >= 55 && im.h >= 42)
      ) {
        return true;
      }
      if (
        Array.isArray(solved.vectors.rects) &&
        solved.vectors.rects.filter(r => r && r.w >= 70 && r.h >= 45 && r.w < pw * 0.94 && r.h < ph * 0.85).length >= 2
      ) {
        return true;
      }
    }
    return false;
  }

  /** 将图表编号归一化为可比对键，例如 "Fig. 2" / "Figure 2" / "图 2" → "figure:2" */
  function normalizeChartLabelKey(kind, label) {
    const s = String(label || '').trim().toLowerCase();
    const m = /(?:fig(?:ure)?s?\.?|图|tab(?:le)?s?\.?|表|chart|scheme|diagram)\s*([a-z]?(?:[ivx]+|\d+)(?:\.\d+)?)/i.exec(s);
    const k = kind === 'table' || /^(?:tab|表)/i.test(s) ? 'table' : 'figure';
    return m ? `${k}:${m[1].toLowerCase()}` : '';
  }

  /**
   * 离屏绘制带 0–1000 外缘坐标标尺的整页缩略图（零外边距偏移，像素与整页 1:1 线性对应）。
   * 供视觉模型读取精确图表/表格包围框，体积约 60~90KB，上传极快。
   */
  async function capturePageWithRulerDataUrl(pageNum) {
    const solved = pageV2SolvedCache.get(pageNum);
    let baseW = solved && solved.pageW > 0 ? solved.pageW : 0;
    let baseH = solved && solved.pageH > 0 ? solved.pageH : 0;
    let page = null;

    if ((!baseW || !baseH) && pdfDoc) {
      try {
        page = await pdfDoc.getPage(pageNum);
        const vp1 = page.getViewport({ scale: 1 });
        baseW = vp1.width;
        baseH = vp1.height;
      } catch (e) {
        return '';
      }
    }
    if (!baseW || !baseH) return '';

    const outW = 800;
    const outH = Math.max(120, Math.round(outW * (baseH / baseW)));
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);

    const wrap = document.getElementById(`pageWrapper_${pageNum}`);
    const visibleCanvas = wrap ? wrap.querySelector('canvas.pdf-canvas') || wrap.querySelector('canvas') : null;
    if (visibleCanvas && visibleCanvas.width >= 500 && visibleCanvas.height >= 500) {
      ctx.drawImage(visibleCanvas, 0, 0, outW, outH);
    } else if (pdfDoc) {
      try {
        if (!page) page = await pdfDoc.getPage(pageNum);
        const vp = page.getViewport({ scale: outW / baseW });
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
      } catch (e) {
        return '';
      }
    } else {
      return '';
    }

    // 叠加轻盈 0–1000 网格线与顶/左侧数字标尺（无边距偏移，直接读数即对应归一化坐标）
    ctx.save();
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.16)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    for (let t = 100; t <= 900; t += 100) {
      const gx = Math.round((t / 1000) * outW) + 0.5;
      const gy = Math.round((t / 1000) * outH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, outH);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(outW, gy);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.font = 'bold 10px sans-serif';
    ctx.textBaseline = 'top';
    for (let t = 100; t <= 900; t += 100) {
      const lbl = String(t);
      const gx = Math.round((t / 1000) * outW);
      const tw = ctx.measureText(lbl).width;
      const tx = Math.max(2, Math.min(outW - tw - 4, gx - tw / 2));
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.fillRect(tx - 2, 1, tw + 4, 12);
      ctx.fillStyle = '#0f172a';
      ctx.fillText(lbl, tx, 2);

      const gy = Math.round((t / 1000) * outH);
      const ty = Math.max(14, Math.min(outH - 13, gy - 6));
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.fillRect(1, ty - 1, tw + 4, 12);
      ctx.fillStyle = '#0f172a';
      ctx.fillText(lbl, 3, ty);
    }
    ctx.restore();

    try {
      return canvas.toDataURL('image/jpeg', 0.82);
    } catch (e) {
      return '';
    }
  }

  /**
   * 将视觉模型返回的整页图表/表格框（0..1000）与本地 PDF 段落几何对齐：
   * 1) 优先匹配已有图注/表格卡片，将其 cropRect 修正为完整覆盖视觉区域 + 图注；
   * 2) 吸收误漏成正文的图内代码框/图例段落，避免右侧出现碎片卡片；
   * 3) 若视觉发现本地漏掉的无图注图表，自动补建合成图表卡片。
   */
  function applyVisionChartBoxes(pageNum, paras, charts, pageDims) {
    const result = { updatedChartIds: [], absorbedIds: [], addedCharts: false };
    if (!Array.isArray(paras) || !Array.isArray(charts) || charts.length === 0) return result;

    const solved = pageV2SolvedCache.get(pageNum);
    const pageW = (pageDims && pageDims.pageW > 0) ? pageDims.pageW : (solved && solved.pageW > 0 ? solved.pageW : 612);
    const pageH = (pageDims && pageDims.pageH > 0) ? pageDims.pageH : (solved && solved.pageH > 0 ? solved.pageH : 792);

    const paraTopRect = (p) => {
      if (!p || !Number.isFinite(p.minX) || !Number.isFinite(p.maxX) || !Number.isFinite(p.minY) || !Number.isFinite(p.maxY)) {
        return null;
      }
      return {
        x0: Math.max(0, p.minX),
        y0: Math.max(0, pageH - p.maxY),
        x1: Math.min(pageW, p.maxX),
        y1: Math.min(pageH, pageH - p.minY)
      };
    };

    const rectOverlap = (a, b) => {
      const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
      const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
      return { ix, iy, area: ix * iy };
    };

    const matchedPrimaryIds = new Set();

    for (let ci = 0; ci < charts.length; ci++) {
      const vc = charts[ci];
      if (!vc || !Array.isArray(vc.box) || vc.box.length < 4) continue;
      const vx0 = Math.max(0, Math.min(pageW, (Number(vc.box[0]) / 1000) * pageW));
      const vy0 = Math.max(0, Math.min(pageH, (Number(vc.box[1]) / 1000) * pageH));
      const vx1 = Math.max(0, Math.min(pageW, (Number(vc.box[2]) / 1000) * pageW));
      const vy1 = Math.max(0, Math.min(pageH, (Number(vc.box[3]) / 1000) * pageH));
      if (vx1 - vx0 < 24 || vy1 - vy0 < 16) continue;
      const vRect = { x0: vx0, y0: vy0, x1: vx1, y1: vy1 };
      const vKey = normalizeChartLabelKey(vc.kind, vc.label);

      // 1. 查找最匹配的本地图表/图注/表格段落
      const candidates = paras.filter(
        p => p && !matchedPrimaryIds.has(p.id) && !isAbsorbedChartPara(p) && (isChartExplainPara(p) || p.type === 'caption' || p.type === 'table')
      );
      let primary = null;
      if (vKey) {
        primary = candidates.find(p => {
          const m = resolveChartMeta(p);
          const pKey = normalizeChartLabelKey(m ? m.kind : p.type, (m && m.label) || p.cleanText);
          return pKey && pKey === vKey;
        }) || null;
      }
      if (!primary) {
        let bestScore = 0;
        for (let i = 0; i < candidates.length; i++) {
          const p = candidates[i];
          const m = resolveChartMeta(p);
          const pRect = (m && m.cropRect) || paraTopRect(p);
          if (!pRect) continue;
          const ov = rectOverlap(pRect, vRect);
          const pW = Math.max(1, pRect.x1 - pRect.x0);
          const pH = Math.max(1, pRect.y1 - pRect.y0);
          const pArea = pW * pH;
          const vArea = Math.max(1, (vRect.x1 - vRect.x0) * (vRect.y1 - vRect.y0));
          const xFrac = ov.ix / Math.min(pW, vRect.x1 - vRect.x0);
          const vGap = pRect.y1 < vRect.y0 ? vRect.y0 - pRect.y1 : (pRect.y0 > vRect.y1 ? pRect.y0 - vRect.y1 : 0);
          let score = 0;
          if (ov.area > 0) {
            score = ov.area / Math.min(pArea, vArea) + ov.area / (pArea + vArea - ov.area);
          } else if (vGap <= 28 && xFrac >= 0.25) {
            score = 0.35 * xFrac * (1 - vGap / 32);
          }
          if (m && m.kind === vc.kind) score *= 1.15;
          if (score > bestScore && score >= 0.12) {
            bestScore = score;
            primary = p;
          }
        }
      }

      if (primary) {
        matchedPrimaryIds.add(primary.id);
        const existingMeta = resolveChartMeta(primary) || {
          kind: vc.kind === 'table' ? 'table' : 'figure',
          label: vc.label || (vc.kind === 'table' ? '数据表格' : '图表'),
          captionText: String(primary.cleanText || '').trim(),
          figureLabels: []
        };
        const meta = Object.assign({}, existingMeta, {
          figureLabels: Array.isArray(existingMeta.figureLabels) ? existingMeta.figureLabels.slice() : []
        });
        const capRect = paraTopRect(primary);

        // 1a. 收集本地已精确量测的图注/子表边界（PDF 文本层 + 矢量线 0.1pt 精度），防止 VLM 标尺 ±15pt 抖动截断尾行或图注
        const localRects = [];
        if (capRect) localRects.push(capRect);
        const absorbedIdSet = new Set(Array.isArray(existingMeta.absorbedTableIds) ? existingMeta.absorbedTableIds : []);
        for (let pi = 0; pi < paras.length; pi++) {
          const ap = paras[pi];
          if (!ap || ap.id === primary.id) continue;
          const belongsHere =
            absorbedIdSet.has(ap.id) ||
            (ap.chartMeta && ap.chartMeta.absorbedIntoParaId === primary.id);
          if (!belongsHere) continue;
          const ar = (ap.chartMeta && ap.chartMeta.cropRect) || ap.formulaCropRect || paraTopRect(ap);
          if (ar) localRects.push(ar);
        }
        if (existingMeta.cropRect && (meta.kind === 'table' || absorbedIdSet.size > 0)) {
          localRects.push(existingMeta.cropRect);
        }
        let localUnion = null;
        for (let li = 0; li < localRects.length; li++) {
          const lr = localRects[li];
          if (!localUnion) {
            localUnion = { x0: lr.x0, y0: lr.y0, x1: lr.x1, y1: lr.y1 };
          } else {
            localUnion.x0 = Math.min(localUnion.x0, lr.x0);
            localUnion.y0 = Math.min(localUnion.y0, lr.y0);
            localUnion.x1 = Math.max(localUnion.x1, lr.x1);
            localUnion.y1 = Math.max(localUnion.y1, lr.y1);
          }
        }

        let cx0 = vRect.x0;
        let cy0 = vRect.y0;
        let cx1 = vRect.x1;
        let cy1 = vRect.y1;

        if (localUnion) {
          const lXOv = Math.min(localUnion.x1, vRect.x1 + 32) - Math.max(localUnion.x0, vRect.x0 - 32);
          const lNearY = localUnion.y0 <= vRect.y1 + 48 && localUnion.y1 >= vRect.y0 - 48;
          if (lXOv > 12 && lNearY) {
            // 始终完整覆盖本地已验证的图注/表身/底线，绝不因视觉框偏短切掉表尾行（如 CaP-Agent0）
            cx0 = Math.min(cx0, localUnion.x0);
            cy0 = Math.min(cy0, localUnion.y0);
            cx1 = Math.max(cx1, localUnion.x1);
            cy1 = Math.max(cy1, localUnion.y1);
            // 对本地已精确量测子表的表格，若视觉框水平仅轻微越界（<=24pt），收齐回本地表宽避免侵占邻栏
            if (meta.kind === 'table' && absorbedIdSet.size > 0) {
              if (cx0 < localUnion.x0 && localUnion.x0 - cx0 <= 24) cx0 = localUnion.x0;
              if (cx1 > localUnion.x1 && cx1 - localUnion.x1 <= 24) cx1 = localUnion.x1;
            }
          }
        }

        // 1b. 双栏页单栏图表防跨栏溢出：若图注与本地表身均在单栏内，且视觉框仅轻微越过栏缝，紧贴栏缝收齐
        const isTwoCol = Boolean(solved && solved.twoColumn && solved.gutterX > 0);
        const gutterX = isTwoCol ? solved.gutterX : 0;
        const anchorRect = localUnion || capRect;
        if (isTwoCol && anchorRect) {
          const anchorLeftCol = anchorRect.x1 <= gutterX + 6;
          const anchorRightCol = anchorRect.x0 >= gutterX - 6;
          const vW = Math.max(1, vRect.x1 - vRect.x0);
          if (anchorLeftCol && cx1 > gutterX - 3 && (vRect.x1 - gutterX) / vW < 0.28) {
            cx1 = Math.max(anchorRect.x1, gutterX - 4);
          } else if (anchorRightCol && cx0 < gutterX + 3 && (gutterX - vRect.x0) / vW < 0.28) {
            cx0 = Math.min(anchorRect.x0, gutterX + 4);
          }
        }

        // 1c. 同栏相邻题注/标题硬边界：绝不侵入紧邻的另一张图表（如 Table 2 下方的 Table 3）
        let upperLimitY = 0;
        let lowerLimitY = pageH;
        const anchorMidY = anchorRect ? (anchorRect.y0 + anchorRect.y1) / 2 : (cy0 + cy1) / 2;
        for (let pi = 0; pi < paras.length; pi++) {
          const op = paras[pi];
          if (!op || op.id === primary.id || absorbedIdSet.has(op.id)) continue;
          if (op.chartMeta && op.chartMeta.absorbedIntoParaId === primary.id) continue;
          if (op.type !== 'caption' && op.type !== 'heading' && op.type !== 'title') continue;
          const opRect = paraTopRect(op);
          if (!opRect) continue;
          const xOv = Math.min(opRect.x1, cx1) - Math.max(opRect.x0, cx0);
          if (xOv <= Math.max(16, (cx1 - cx0) * 0.2)) continue;
          if (opRect.y1 <= anchorMidY && opRect.y1 > upperLimitY) {
            upperLimitY = Math.max(upperLimitY, opRect.y1 + 2);
          } else if (opRect.y0 >= anchorMidY && opRect.y0 < lowerLimitY) {
            lowerLimitY = Math.min(lowerLimitY, opRect.y0 - 2);
          }
        }

        // 1d. PDF 矢量横线/图框/位图吸附（0.5pt 精度）：表底线或图框在视觉边 24pt 内自动向外贴齐
        if (solved && solved.vectors) {
          const snapTol = 24;
          const hLines = Array.isArray(solved.vectors.hLines) ? solved.vectors.hLines : [];
          for (let hi = 0; hi < hLines.length; hi++) {
            const hl = hLines[hi];
            const hy = pageH - hl.y;
            const hlW = hl.x2 - hl.x1;
            const xOv = Math.min(hl.x2, cx1 + 12) - Math.max(hl.x1, cx0 - 12);
            if (hlW < 40 || xOv < Math.min(hlW, Math.max(1, cx1 - cx0)) * 0.5) continue;
            if (hy > cy1 && hy <= cy1 + snapTol && hy <= lowerLimitY) {
              cy1 = Math.max(cy1, hy + 1);
            } else if (hy < cy0 && hy >= cy0 - snapTol && hy >= upperLimitY) {
              cy0 = Math.min(cy0, hy - 1);
            }
          }
          const vRects = Array.isArray(solved.vectors.rects) ? solved.vectors.rects : [];
          const vImgs = Array.isArray(solved.vectors.images) ? solved.vectors.images : [];
          const vBoxes = vRects.concat(vImgs);
          for (let bi = 0; bi < vBoxes.length; bi++) {
            const vb = vBoxes[bi];
            if (!vb || vb.w < 40 || vb.h < 28 || vb.w >= pageW * 0.94 || vb.h >= pageH * 0.85) continue;
            const bx0 = vb.x;
            const bx1 = vb.x + vb.w;
            const by0 = pageH - (vb.y + vb.h);
            const by1 = pageH - vb.y;
            const ov = rectOverlap({ x0: bx0, y0: by0, x1: bx1, y1: by1 }, { x0: cx0, y0: cy0, x1: cx1, y1: cy1 });
            if (ov.area <= 0) continue;
            const bArea = Math.max(1, vb.w * vb.h);
            if (ov.area / bArea < 0.45) continue;
            if (by0 >= upperLimitY && cy0 - by0 <= snapTol) cy0 = Math.min(cy0, by0);
            if (by1 <= lowerLimitY && by1 - cy1 <= snapTol) cy1 = Math.max(cy1, by1);
          }
        }

        if (cy0 < upperLimitY && upperLimitY < (anchorRect ? anchorRect.y0 : cy1)) cy0 = upperLimitY;
        if (cy1 > lowerLimitY && lowerLimitY > (anchorRect ? anchorRect.y1 : cy0)) cy1 = lowerLimitY;

        meta.cropRect = {
          x0: Math.max(0, Math.floor(cx0 - 3)),
          y0: Math.max(0, Math.floor(cy0 - 3)),
          x1: Math.min(pageW, Math.ceil(cx1 + 3)),
          y1: Math.min(pageH, Math.ceil(cy1 + 3))
        };
        meta.visionGrounded = true;
        primary.chartMeta = meta;
        delete primary._lastChartCropDataUrl;
        result.updatedChartIds.push(primary.id);

        // 2. 吸收被本地启发式误漏成独立正文的图内代码框/图例段落（严格限制必须主体位于视觉框内部）
        const seenLabels = new Set(meta.figureLabels);
        for (let pi = 0; pi < paras.length; pi++) {
          const p = paras[pi];
          if (!p || p.id === primary.id || matchedPrimaryIds.has(p.id) || isAbsorbedChartPara(p)) continue;
          if (p.type === 'title' || p.type === 'abstract' || p.type === 'heading' || p.type === 'caption' || p.type === 'footnote') {
            continue;
          }
          const pRect = paraTopRect(p);
          if (!pRect) continue;
          const pW = Math.max(1, pRect.x1 - pRect.x0);
          const pH = Math.max(1, pRect.y1 - pRect.y0);
          const ov = rectOverlap(pRect, meta.cropRect);
          const yFrac = ov.iy / pH;
          const xFrac = ov.ix / pW;
          if (yFrac >= 0.62 && xFrac >= 0.55) {
            if (p.type === 'table' && p.tableMarkdown) {
              const md = String(p.tableMarkdown).trim();
              if (md && !(meta.tableMarkdown || '').includes(md.slice(0, 40))) {
                meta.tableMarkdown = meta.tableMarkdown ? `${meta.tableMarkdown}\n\n${md}` : md;
              }
            } else {
              const snippet = String(p.cleanText || '').replace(/\s+/g, ' ').trim();
              if (snippet && snippet.length >= 2 && !seenLabels.has(snippet) && meta.figureLabels.length < 60) {
                seenLabels.add(snippet);
                meta.figureLabels.push(snippet.slice(0, 140));
              }
            }
            p.chartMeta = {
              kind: meta.kind,
              label: meta.label,
              captionText: meta.captionText || '',
              absorbedIntoParaId: primary.id
            };
            result.absorbedIds.push(p.id);
          }
        }
      } else {
        // 3. 视觉发现本地漏掉的无图注图表：先防误把大段正文或首页标题/作者元信息包进来
        const coversProseOrMeta = paras.some(p => {
          if (!p || isAbsorbedChartPara(p)) return false;
          const isFrontMeta = p.type === 'title' || p.type === 'metadata' || p.type === 'abstract';
          const isLongBody = p.type === 'body' && String(p.cleanText || '').trim().length >= 220;
          if (!isFrontMeta && !isLongBody) return false;
          const pRect = paraTopRect(p);
          if (!pRect) return false;
          const ov = rectOverlap(pRect, vRect);
          const vArea = Math.max(1, (vRect.x1 - vRect.x0) * (vRect.y1 - vRect.y0));
          const pArea = Math.max(1, (pRect.x1 - pRect.x0) * (pRect.y1 - pRect.y0));
          return isFrontMeta ? ov.area / Math.min(vArea, pArea) >= 0.4 : ov.area / vArea >= 0.5;
        });
        if (coversProseOrMeta) continue;

        const maxId = paras.reduce((acc, p) => Math.max(acc, Number(p && p.id) || 0), -1);
        const synthId = maxId + 1;
        const synthCrop = {
          x0: Math.max(0, Math.floor(vRect.x0 - 4)),
          y0: Math.max(0, Math.floor(vRect.y0 - 4)),
          x1: Math.min(pageW, Math.ceil(vRect.x1 + 4)),
          y1: Math.min(pageH, Math.ceil(vRect.y1 + 4))
        };
        const synthMeta = {
          kind: vc.kind === 'table' ? 'table' : 'figure',
          label: vc.label || (vc.kind === 'table' ? '数据表格' : '图表'),
          captionText: '',
          figureLabels: [],
          cropRect: synthCrop,
          visionGrounded: true
        };
        const synthPara = {
          id: synthId,
          type: synthMeta.kind === 'table' ? 'table' : 'caption',
          cleanText: synthMeta.label,
          translationText: '',
          inlineMathTokens: [],
          charMap: [],
          rawSpans: [],
          segments: [],
          sentencesEn: [],
          translation: '',
          sentenceTranslations: [],
          minX: synthCrop.x0,
          maxX: synthCrop.x1,
          minY: Math.max(0, pageH - synthCrop.y1),
          maxY: Math.min(pageH, pageH - synthCrop.y0),
          chartMeta: synthMeta
        };

        for (let pi = 0; pi < paras.length; pi++) {
          const p = paras[pi];
          if (!p || isAbsorbedChartPara(p) || p.type === 'title' || p.type === 'abstract' || p.type === 'heading' || p.type === 'caption' || p.type === 'footnote') {
            continue;
          }
          const pRect = paraTopRect(p);
          if (!pRect) continue;
          const ov = rectOverlap(pRect, synthCrop);
          if (ov.iy / Math.max(1, pRect.y1 - pRect.y0) >= 0.7 && ov.ix / Math.max(1, pRect.x1 - pRect.x0) >= 0.6) {
            const snippet = String(p.cleanText || '').replace(/\s+/g, ' ').trim();
            if (snippet && synthMeta.figureLabels.length < 40) synthMeta.figureLabels.push(snippet.slice(0, 140));
            p.chartMeta = {
              kind: synthMeta.kind,
              label: synthMeta.label,
              captionText: '',
              absorbedIntoParaId: synthId
            };
            result.absorbedIds.push(p.id);
          }
        }

        // 按从上到下阅读位置插入
        let insertAt = paras.length;
        for (let pi = 0; pi < paras.length; pi++) {
          const p = paras[pi];
          if (p && Number.isFinite(p.maxY) && p.maxY < synthPara.maxY) {
            insertAt = pi;
            break;
          }
        }
        paras.splice(insertAt, 0, synthPara);
        matchedPrimaryIds.add(synthId);
        result.updatedChartIds.push(synthId);
        result.addedCharts = true;
      }
    }
    return result;
  }

  /** 启动当页未缓存的图表解读卡片（用于在视觉定位完成或失败后统一派发） */
  function dispatchPendingChartExplains(pageNum, force = false) {
    if (pageNum !== currentPage || !autoExplainCharts || !llmConfigured) return;
    const targets = (currentParagraphs || []).filter(
      p => isChartExplainPara(p) && (force || !findCachedChartExplanation(pageNum, p))
    );
    targets.forEach(cp => {
      triggerChartExplain(pageNum, cp, force);
    });
  }

  /** 发起视觉模型整页图表定位请求（带 14 秒安全超时，超时自动回退本地框绝不卡死） */
  async function requestVisionChartLocate(pageNum, paras, force = false) {
    const prev = visionChartLocateReqMap.get(pageNum);
    if (prev && prev.timer) clearTimeout(prev.timer);

    const requestId = `vloc_${pageNum}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    visionChartLocatePending.add(pageNum);

    const safetyTimer = setTimeout(() => {
      const cur = visionChartLocateReqMap.get(pageNum);
      if (!cur || cur.requestId !== requestId) return;
      visionChartLocateReqMap.delete(pageNum);
      visionChartLocatePending.delete(pageNum);
      dispatchPendingChartExplains(pageNum, cur.forceExplain);
    }, 14000);

    visionChartLocateReqMap.set(pageNum, { requestId, timer: safetyTimer, forceExplain: force === true });

    const imageDataUrl = await capturePageWithRulerDataUrl(pageNum);
    const curState = visionChartLocateReqMap.get(pageNum);
    if (!curState || curState.requestId !== requestId) return;
    if (!imageDataUrl) {
      clearTimeout(curState.timer);
      visionChartLocateReqMap.delete(pageNum);
      visionChartLocatePending.delete(pageNum);
      dispatchPendingChartExplains(pageNum, force === true);
      return;
    }

    const hintLabels = (Array.isArray(paras) ? paras : [])
      .filter(p => isChartExplainPara(p))
      .map(p => {
        const m = resolveChartMeta(p);
        return m && m.label ? m.label : '';
      })
      .filter(Boolean)
      .slice(0, 12);

    vscode.postMessage({
      type: 'requestVisionChartLocate',
      requestId,
      page: pageNum,
      imageDataUrl,
      hintLabels,
      force: force === true
    });
  }

  function handleVisionChartLocateResult(msg) {
    const pageNum = Number(msg && msg.page);
    if (!Number.isFinite(pageNum) || pageNum <= 0) return;
    const req = visionChartLocateReqMap.get(pageNum);
    const forceExplain = Boolean(req && req.forceExplain);
    if (req && (!msg.requestId || req.requestId === msg.requestId)) {
      if (req.timer) clearTimeout(req.timer);
      visionChartLocateReqMap.delete(pageNum);
    }
    visionChartLocatePending.delete(pageNum);

    const charts = Array.isArray(msg.charts) ? msg.charts : [];
    paperData.visionCharts = paperData.visionCharts || {};
    paperData.visionCharts[String(pageNum)] = {
      charts,
      model: String(msg.model || ''),
      at: Date.now()
    };

    if (pageNum !== currentPage) return;

    if (charts.length > 0 && Array.isArray(currentParagraphs) && currentParagraphs.length > 0) {
      const applied = applyVisionChartBoxes(pageNum, currentParagraphs, charts);
      if (applied.addedCharts) {
        let reBody = 0;
        currentParagraphs.forEach(p => {
          if (p.type === 'body' && !isAbsorbedChartPara(p)) {
            reBody++;
            p.bodyIndex = reBody;
          }
        });
        renderTranslationCards(pageNum, currentParagraphs);
      } else {
        if (applied.absorbedIds.length > 0) {
          applied.absorbedIds.forEach(absId => {
            const staleCard = document.getElementById(`transCard_${pageNum}_${absId}`);
            if (staleCard) staleCard.remove();
          });
        }
        // 同步刷新缓存命中或启动最新完整裁图的图表解读
        if (autoExplainCharts && llmConfigured) {
          currentParagraphs.forEach(cp => {
            if (!isChartExplainPara(cp)) return;
            const cached = !forceExplain ? findCachedChartExplanation(pageNum, cp) : null;
            if (cached && cached.text) {
              updateChartCardUi(pageNum, cp, { status: 'done', entry: cached });
            } else {
              triggerChartExplain(pageNum, cp, forceExplain);
            }
          });
        }
      }
      archivePageParagraphs(pageNum, currentParagraphs);
      // 若用户此刻正选中某张图表卡片，立即把左侧蓝框刷新为视觉修正后的完整边框
      if (activeFocusPara) {
        const focused = currentParagraphs.find(p => p && p.id === activeFocusPara.id);
        if (focused && isChartExplainPara(focused)) {
          focusParagraphOnPdf(focused);
        }
      }
      return;
    }

    dispatchPendingChartExplains(pageNum, forceExplain);
  }

  function handleVisionChartLocateError(msg) {
    const pageNum = Number(msg && msg.page);
    if (!Number.isFinite(pageNum) || pageNum <= 0) return;
    const req = visionChartLocateReqMap.get(pageNum);
    const forceExplain = Boolean(req && req.forceExplain);
    if (req && (!msg.requestId || req.requestId === msg.requestId)) {
      if (req.timer) clearTimeout(req.timer);
      visionChartLocateReqMap.delete(pageNum);
    }
    visionChartLocatePending.delete(pageNum);
    console.warn(`[Viewer] 视觉图表定位失败 (page ${pageNum})，已回退本地边界:`, msg && msg.errorText);
    dispatchPendingChartExplains(pageNum, forceExplain);
  }

  /** 查找当前图表的持久化 AI 解读缓存 */
  function findCachedChartExplanation(pageNum, para) {
    if (!paperData || !paperData.chartExplanations || typeof paperData.chartExplanations !== 'object') return null;
    const key = getChartCacheKey(pageNum, para);
    const entry = paperData.chartExplanations[key];
    if (entry && typeof entry.text === 'string' && entry.text.trim()) return entry;
    return null;
  }

  /**
   * 为视觉多模态模型快速裁切图表/表格原图（PNG dataURL）。
   * 优先直接从屏幕上已渲染的高清 PDF canvas 裁切（<5ms，零重渲染开销）；
   * 画布尚未就绪或分辨率偏低时才走离屏 2× 渲染兜底。
   */
  async function cropChartImageDataUrl(pageNum, para) {
    if (!para) return '';
    if (para._lastChartCropDataUrl) return para._lastChartCropDataUrl;
    const meta = resolveChartMeta(para);
    const rect = meta && meta.cropRect ? meta.cropRect : null;
    if (!rect || rect.x1 - rect.x0 < 12 || rect.y1 - rect.y0 < 12) return '';

    const solved = pageV2SolvedCache.get(pageNum);
    let baseW = solved && solved.pageW > 0 ? solved.pageW : 0;
    let baseH = solved && solved.pageH > 0 ? solved.pageH : 0;
    let page = null;
    if ((!baseW || !baseH) && pdfDoc) {
      try {
        page = await pdfDoc.getPage(pageNum);
        const vp1 = page.getViewport({ scale: 1 });
        baseW = vp1.width;
        baseH = vp1.height;
      } catch (e) {
        return '';
      }
    }
    if (!baseW || !baseH) return '';

    const cropFromSource = (srcCanvas) => {
      const scaleX = srcCanvas.width / baseW;
      const scaleY = srcCanvas.height / baseH;
      const sx = Math.max(0, Math.floor(rect.x0 * scaleX));
      const sy = Math.max(0, Math.floor(rect.y0 * scaleY));
      const sw = Math.min(srcCanvas.width - sx, Math.ceil((rect.x1 - rect.x0) * scaleX));
      const sh = Math.min(srcCanvas.height - sy, Math.ceil((rect.y1 - rect.y0) * scaleY));
      if (sw < 16 || sh < 16) return '';
      const maxDim = 1024;
      const ratio = Math.max(sw, sh) > maxDim ? maxDim / Math.max(sw, sh) : 1;
      const outW = Math.max(16, Math.round(sw * ratio));
      const outH = Math.max(16, Math.round(sh * ratio));
      const out = document.createElement('canvas');
      out.width = outW;
      out.height = outH;
      const ctx = out.getContext('2d');
      if (!ctx) return '';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, outW, outH);
      try {
        // JPEG 0.86 在 1024px 下对图表文字依然清晰，且体积仅为 PNG 的 1/8~1/12，显著加快识图上传与首字响应
        return out.toDataURL('image/jpeg', 0.86);
      } catch (e) {
        return '';
      }
    };

    const wrap = document.getElementById(`pageWrapper_${pageNum}`);
    const visibleCanvas = wrap ? wrap.querySelector('canvas.pdf-canvas') || wrap.querySelector('canvas') : null;
    if (visibleCanvas && visibleCanvas.width >= 700 && visibleCanvas.height >= 700) {
      const fastUrl = cropFromSource(visibleCanvas);
      if (fastUrl) {
        para._lastChartCropDataUrl = fastUrl;
        return fastUrl;
      }
    }

    if (!pdfDoc) return '';
    try {
      if (!page) page = await pdfDoc.getPage(pageNum);
      const longest = Math.max(baseW, baseH);
      const scale = Math.min(2.0, 1600 / Math.max(1, longest));
      const vp = page.getViewport({ scale });
      const off = document.createElement('canvas');
      off.width = Math.max(1, Math.ceil(vp.width));
      off.height = Math.max(1, Math.ceil(vp.height));
      const fctx = off.getContext('2d');
      if (!fctx) return '';
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, off.width, off.height);
      await page.render({ canvasContext: fctx, viewport: vp }).promise;
      const url = cropFromSource(off);
      if (url) para._lastChartCropDataUrl = url;
      return url;
    } catch (e) {
      return '';
    }
  }

  /** 收集同页与目标图表最相关的正文上下文（优先包含显式引用如 Fig. 2 / Table 1 的段落） */
  function collectChartPageContext(para) {
    const meta = resolveChartMeta(para);
    const numMatch = meta && meta.label ? /(\d+(?:\.\d+)?|[IVX]+)\s*$/i.exec(meta.label) : null;
    const refToken = numMatch ? numMatch[1] : '';
    const refRe = refToken
      ? new RegExp(`(?:Fig(?:ure)?s?\\.?|Tab(?:le)?s?\\.?|图|表)\\s*${refToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
      : null;

    const prose = (currentParagraphs || []).filter(
      p => p && p.id !== (para && para.id) && (p.type === 'body' || p.type === 'abstract' || p.type === 'heading') && !isAbsorbedChartPara(p) && p.cleanText
    );
    const prioritized = [];
    const others = [];
    prose.forEach(p => {
      const txt = String(p.cleanText || '').trim();
      if (!txt) return;
      if (refRe && refRe.test(txt)) prioritized.push(txt);
      else others.push(txt);
    });
    const combined = [...prioritized, ...others];
    let out = '';
    for (const chunk of combined) {
      if (out.length + chunk.length + 2 > 3800) break;
      out += (out ? '\n\n' : '') + chunk;
    }
    return out;
  }

  /** 发起单张图表的流式 AI 解读请求（自动复用缓存，支持多模态视觉或文本大模型无缝兜底） */
  async function triggerChartExplain(pageNum, para, force = false) {
    if (!para || !isChartExplainPara(para)) return;
    const meta = resolveChartMeta(para);
    if (!meta) return;
    const cacheKey = getChartCacheKey(pageNum, para);

    if (!force) {
      const cached = findCachedChartExplanation(pageNum, para);
      if (cached && cached.text) {
        updateChartCardUi(pageNum, para, { status: 'done', entry: cached });
        return;
      }
      if (chartExplainInFlightKeys.has(cacheKey)) return;
    } else if (paperData && paperData.chartExplanations) {
      delete paperData.chartExplanations[cacheKey];
    }

    const requestId = `chart_${pageNum}_${para.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    chartExplainInFlightKeys.add(cacheKey);
    chartExplainPending.set(requestId, {
      page: pageNum,
      paraId: para.id,
      cacheKey,
      acc: '',
      usedVision: false,
      model: '',
      renderTimer: null
    });

    updateChartCardUi(pageNum, para, { status: 'loading', label: meta.label });

    // 若已配置视觉模型，自动快速截取图表原图一起送入多模态模型
    let imageDataUrl = '';
    if (visionConfigured) {
      try {
        imageDataUrl = await cropChartImageDataUrl(pageNum, para);
      } catch (e) {
        imageDataUrl = '';
      }
    }

    const pageContext = collectChartPageContext(para);
    vscode.postMessage({
      type: 'requestChartExplain',
      requestId,
      page: pageNum,
      paraIndex: para.id,
      cacheKey,
      kind: meta.kind,
      label: meta.label,
      captionText: meta.captionText || '',
      tableMarkdown: meta.tableMarkdown || '',
      figureLabels: Array.isArray(meta.figureLabels) ? meta.figureLabels : [],
      pageContext,
      fullText: wholePaperTextCache || '',
      imageDataUrl,
      force: force === true
    });
  }

  /** 更新图表卡片状态栏与解读正文区（支持加载态、流式态、完成态、错误态） */
  function updateChartCardUi(pageNum, para, state) {
    if (!para || pageNum !== currentPage) return;
    const bodyEl = document.getElementById(`chartExplainBody_${pageNum}_${para.id}`);
    const statusEl = document.getElementById(`chartExplainStatus_${pageNum}_${para.id}`);
    const meta = resolveChartMeta(para);
    const label = (meta && meta.label) || '图表';

    if (state.status === 'loading') {
      if (statusEl) {
        statusEl.style.display = 'none';
        statusEl.innerHTML = '';
      }
      if (bodyEl) {
        bodyEl.innerHTML = `
          <div class="trans-skeleton-box active-loading">
            <div class="skeleton-shimmer-line title-line"></div>
            <div class="skeleton-shimmer-line text-line"></div>
            <div class="skeleton-shimmer-line text-line short"></div>
            <div class="skeleton-shimmer-tip"><span class="mini-spinner spinning"></span> 正在解读 ${escapeHtml(label)}...</div>
          </div>`;
      }
      return;
    }

    if (state.status === 'streaming') {
      if (statusEl) {
        statusEl.style.display = 'none';
        statusEl.innerHTML = '';
      }
      if (bodyEl && state.text) {
        bodyEl.innerHTML = renderMarkdownToHtml(state.text);
      }
      return;
    }

    if (state.status === 'done' && state.entry) {
      const entry = state.entry;
      if (statusEl) {
        statusEl.style.display = 'none';
        statusEl.innerHTML = '';
      }
      if (bodyEl) {
        bodyEl.innerHTML = renderMarkdownToHtml(entry.text);
      }
      const card = document.getElementById(`transCard_${pageNum}_${para.id}`);
      if (card) {
        card.querySelectorAll('.btn-chart-reexplain').forEach(b => {
          b.classList.remove('is-loading');
          b.disabled = false;
          const icon = b.querySelector('.retrans-icon');
          if (icon) icon.classList.remove('spinning');
        });
      }
      return;
    }

    if (state.status === 'error') {
      if (statusEl) {
        statusEl.style.display = 'none';
        statusEl.innerHTML = '';
      }
      if (bodyEl) {
        const capPreview = meta && meta.captionText
          ? `<div class="chart-fallback-caption">${escapeHtml(meta.captionText)}</div>`
          : '';
        const cfgBtn = state.needsConfig
          ? `<button class="btn-chart-open-settings" type="button">配置 API</button>`
          : '';
        bodyEl.innerHTML = `
          <div class="chart-explain-error-box">
            <div class="error-msg">⚠️ ${escapeHtml(state.errorText || '图表解读失败，请重试。')}</div>
            <div class="chart-explain-error-actions">
              ${cfgBtn}
              <button class="btn-chart-explain-now" data-para-id="${para.id}" type="button">重新解读</button>
            </div>
          </div>
          ${capPreview}`;
      }
      const card = document.getElementById(`transCard_${pageNum}_${para.id}`);
      if (card) {
        card.querySelectorAll('.btn-chart-reexplain').forEach(b => {
          b.classList.remove('is-loading');
          b.disabled = false;
          const icon = b.querySelector('.retrans-icon');
          if (icon) icon.classList.remove('spinning');
        });
      }
    }
  }

  function handleChartExplainStart(msg) {
    const pending = chartExplainPending.get(msg.requestId);
    if (!pending) return;
    pending.usedVision = !!msg.usedVision;
    pending.model = String(msg.model || '');
    if (pending.page !== currentPage) return;
    const para = (currentParagraphs || []).find(p => p && p.id === pending.paraId);
    if (!para) return;
    updateChartCardUi(pending.page, para, {
      status: 'streaming',
      text: pending.acc,
      usedVision: pending.usedVision,
      model: pending.model
    });
  }

  function handleChartExplainDelta(msg) {
    const pending = chartExplainPending.get(msg.requestId);
    if (!pending) return;
    pending.acc += String(msg.chunk || '');
    if (pending.page !== currentPage) return;
    if (pending.renderTimer) return;
    pending.renderTimer = setTimeout(() => {
      pending.renderTimer = null;
      if (pending.page !== currentPage) return;
      const para = (currentParagraphs || []).find(p => p && p.id === pending.paraId);
      if (!para) return;
      updateChartCardUi(pending.page, para, {
        status: 'streaming',
        text: pending.acc,
        usedVision: pending.usedVision,
        model: pending.model
      });
    }, 80);
  }

  function handleChartExplainDone(msg) {
    const pending = chartExplainPending.get(msg.requestId);
    if (pending) {
      if (pending.renderTimer) clearTimeout(pending.renderTimer);
      chartExplainPending.delete(msg.requestId);
    }
    const key = String(msg.cacheKey || (pending ? pending.cacheKey : ''));
    if (key) chartExplainInFlightKeys.delete(key);

    const text = String(msg.explanation || (pending ? pending.acc : '') || '').trim();
    const entry = {
      text,
      model: String(msg.model || (pending ? pending.model : '') || ''),
      usedVision: Boolean(msg.usedVision !== undefined ? msg.usedVision : pending && pending.usedVision),
      at: Date.now()
    };
    if (key && text) {
      paperData.chartExplanations = paperData.chartExplanations || {};
      paperData.chartExplanations[key] = entry;
    }

    const pageNum = Number(msg.page || (pending ? pending.page : 0));
    const paraId = msg.paraIndex !== undefined ? msg.paraIndex : (pending ? pending.paraId : -1);
    if (pageNum === currentPage) {
      const para = (currentParagraphs || []).find(p => p && p.id === paraId);
      if (para) {
        para.chartExplanation = text;
        updateChartCardUi(pageNum, para, { status: 'done', entry });
        archivePageParagraphs(pageNum, currentParagraphs);
        if (currentRightView === 'article') {
          const flowEl = document.getElementById(`flowTrans_${pageNum}_${para.id}`);
          if (flowEl && text) flowEl.innerHTML = `<div class="markdown-body">${renderMarkdownToHtml(text)}</div>`;
        }
      }
    }
  }

  function handleChartExplainError(msg) {
    const pending = chartExplainPending.get(msg.requestId);
    if (pending) {
      if (pending.renderTimer) clearTimeout(pending.renderTimer);
      chartExplainPending.delete(msg.requestId);
    }
    const key = String(msg.cacheKey || (pending ? pending.cacheKey : ''));
    if (key) chartExplainInFlightKeys.delete(key);

    const pageNum = Number(msg.page || (pending ? pending.page : 0));
    const paraId = msg.paraIndex !== undefined ? msg.paraIndex : (pending ? pending.paraId : -1);
    if (pageNum === currentPage) {
      const para = (currentParagraphs || []).find(p => p && p.id === paraId);
      if (para) {
        updateChartCardUi(pageNum, para, {
          status: 'error',
          errorText: msg.errorText,
          needsConfig: !!msg.needsConfig
        });
      }
    }
  }

  /**
   * 不需要走普通句子翻译的段落：图表标签、页眉页脚页码、独立公式块、以及**图表/表格解读卡片**。
   *
   * 图表/表格类不再走逐句直译或丑陋的 Excel 表格渲染，而是统一走图表解读（triggerChartExplain）。
   */
  function isUntranslatablePara(para) {
    return (
      isFigureLabelPara(para) ||
      isAbsorbedChartPara(para) ||
      isChartExplainPara(para) ||
      (!!para && (para.type === 'formula' || para.type === 'table' || para.type === 'metadata' || !!para.algorithm))
    );
  }

  function isProperNounOrRefPara(para) {
    if (!para) return false;
    if (para.type === 'metadata' || para.type === 'figure-label') return true;
    const t = String(para.cleanText || '').trim();
    if (!t) return false;
    if (/\S+@\S+\.\S+/.test(t)) return true;
    if (/^(?:URL\s+)?(?:https?:\/\/\S+|www\.\S+|doi:\s*\S+)\.?$/i.test(t)) return true;
    const hasUrl = /https?:\/\/\S+|www\.\S+/i.test(t);
    const hasYear = /\b(?:19|20)\d{2}[a-d]?\b/.test(t);
    const hasVenue =
      /\b(?:et\s+al\.?|arXiv|Proc(?:eedings)?|Conference|Advances\s+in\s+Neural|Journal|Trans(?:actions)?|URL\b|pp\.|vol\.|revision\s+[0-9a-f]{5,})\b/i.test(
        t
      );
    const authorInitPairs = (
      t.match(/(?:^|[\s,(;])[A-Z][A-Za-z'-]{1,22},\s+(?:[A-Z]\.(?:\s*-\s*[A-Z]\.|\s+[A-Z]\.)?)/g) || []
    ).length;
    if (/^\[\d{1,3}\]\s+[A-Z]/.test(t) && (hasYear || hasVenue || authorInitPairs >= 1 || /[A-Z]\.\s*[A-Z]\./.test(t))) return true;
    if (authorInitPairs >= 3) return true;
    if (authorInitPairs >= 1 && (hasUrl || hasVenue || (hasYear && t.length <= 450))) return true;
    if (hasUrl && (hasYear || hasVenue) && /^(?:URL\s+|[A-Z][A-Za-z0-9&.-]{1,24}(?:\s+[A-Z][A-Za-z0-9&.-]{1,20}){0,3}\.\s+)/.test(t)) return true;
    const stops = (t.match(/\b(?:the|a|an|is|are|was|were|be|been|we|our|this|that|these|those|which|with|for|from)\b/g) || []).length;
    const words = t.match(/[A-Za-z][A-Za-z'-]*/g) || [];
    const caps = words.filter(w => /^[A-Z]/.test(w)).length;
    if (stops <= 1 && !/[.!?]\s*$/.test(t) && (/[*†‡∗]|\b[A-Z][a-z]+\d+(?:,\d+)*\b/.test(t) || (words.length >= 2 && caps / Math.max(1, words.length) >= 0.72))) {
      return true;
    }
    return false;
  }

  /**
   * 纯公式/符号段落（集合记号、损失函数定义这类）：**不送翻译**。
   *
   * 它们是"公式行"而不是散文，本来就没有可翻译的文字；送过去只会拿到原样返回，
   * 然后被译文质量校验判成"疑似未翻译"而弹红框（用户真实反馈："公式它就识别为未翻译"）。
   *
   * 判据：符号/数字占主导，且拉丁字母很少、几乎没有成词内容。
   * 注意别把"散文里带公式"的段落误伤进来（例如 `mask. Hence, we have … ⊂ {…}`，
   * 它有 20+ 个字母、是完整句子）—— 所以同时要求字母数很少、成词数很少。
   */
  function isFormulaLikePara(para) {
    if (!para || para.type === 'table' || para.algorithm) return false;
    const text = (para && para.cleanText) || '';
    if (!text.trim()) return false;
    if (/[\u4e00-\u9fff]/.test(text)) return false; // 已经是中文，没什么可判的
    const letters = (text.match(/[A-Za-z]/g) || []).length;
    const symbols = (text.match(/[=+\-*/^_{}[\]()<>≤≥≈≠∈∑∫∂∇×·|\\∥⊥∘∗∼]/g) || []).length;
    const digits = (text.match(/\d/g) || []).length;
    const denom = letters + symbols + digits;
    if (denom === 0) return false;
    const density = (symbols + digits) / denom;
    const words = (text.match(/[A-Za-z]{2,}/g) || []).length;
    return density >= 0.35 && letters <= 20 && words <= 6;
  }

  /**
   * 更严格的"公式碎片"判据（用于**翻译入口**，不是显示分类）。
   *
   * `isFormulaLikePara` 对"字母很多但全是变量名/上下标"的碎片会漏判：
   * 例如 `Vk P ˆ tiT V ti +1 − T ...` 字母数超过 20，却被当成正文送去翻译；
   * 模型只能原样返回，翻译质量校验就报"译文与原文几乎完全相同（疑似照搬原文）"。
   *
   * 这里用一条更稳的语言学信号：**没有任何常见英文虚词**（the/is/of/and/…），
   * 且符号/数字密度够高、没有句末标点 → 它不可能是正常散文，直接按公式碎片处理。
   */
  function isFormulaResiduePara(para) {
    if (!para) return false;
    // 标题、章节、摘要、关键词、图注、表格、算法绝对不能被当成公式碎片跳过卡片渲染
    if (para.type === 'title' || para.type === 'heading' || para.type === 'abstract' || para.type === 'keywords' || para.type === 'caption' || para.type === 'table' || para.algorithm) {
      return false;
    }
    const text = String((para && para.cleanText) || '').replace(/\s+/g, ' ').trim();
    if (!text) return false;
    if (/[\u4e00-\u9fff]/.test(text)) return false;
    if (/[.!?。！？:：]["'”’)\]]?\s*$/.test(text)) return false;
    /*
     * 必须**区分大小写**：变量名 `iT` / `Vt` 在小写化后会命中 `it`，
     * 于是一整条公式被误判成"有英文虚词的散文"（实测式(5) 的矩阵行就是这样漏网的）。
     * 正常散文里总有至少一个小写虚词；纯公式里的 `iT` 是大小写混排的变量。
     */
    const funcWords = text.match(
      /\b(?:the|a|an|is|are|was|were|of|to|in|for|and|or|that|this|these|those|with|as|by|on|at|from|it|its|which|where|when|while|than|then|thus|hence|however|also|if|but|so|such|each|both|all|not|no|more|most|other|into|over|after|before|during|between|without|via|we|our|us|can|could|will|would|should|may|might|must)\b/g
    ) || [];
    if (funcWords.length > 0) return false;
    // 含 >= 3 个 4 字母以上英文词汇时，属于无虚词短语/小标题（如 "Iterative Pseudo-Label Optimization"），绝不能跳过
    const realWords = text.match(/\b[A-Za-z][a-z]{3,}\b/g) || [];
    if (realWords.length >= 3) return false;
    const symbols = text.match(/[=+\-−*/^_{}[\]()<>≤≥≈≠∈∑∫∂∇×·|\\∥⊥∘∗∼ˆ˜]/g) || [];
    const digits = text.match(/\d/g) || [];
    const nonSpace = text.replace(/\s+/g, '').length;
    const density = (symbols.length + digits.length) / Math.max(1, nonSpace);
    return density >= 0.12;
  }

  // ====================== 导出「全文双语精读稿」的数据准备 ======================
  /**
   * 从本页归档快照里恢复本地模型的识别结果。
   *
   * 为什么必须做：`paragraphs` 是**每次翻页重新解析**出来的新对象，
   * 模型识别的结果是挂在这些对象上的（`para.modelLatex` / `seg.modelLatex`），
   * 不恢复就等于"翻走再翻回来，识别白做了"——用户会看到同一条公式一会儿准一会儿不准。
   *
   * 只回填**空位**，绝不覆盖本次会话已有的结果：以本轮的为准（用户可能刚换了模型）。
   */
  function restoreModelMathFromArchive(pageNum, paragraphs) {
    const archived = pageParaArchive.get(pageNum);
    if (!Array.isArray(archived) || archived.length === 0) return;
    const byId = new Map(archived.map(p => [String(p && p.id), p]));
    let restored = 0;
    for (const para of paragraphs || []) {
      if (!para) continue;
      const a = byId.get(String(para.id));
      if (!a) continue;
      if (!String(para.modelLatex || '').trim() && a.modelLatex) {
        para.modelLatex = String(a.modelLatex);
        restored += 1;
      }
      const inline = Array.isArray(a.modelInline) ? a.modelInline : [];
      if (inline.length === 0 || !Array.isArray(para.segments)) continue;
      para.segments.forEach(s => {
        if (!s || s.kind !== 'math' || String(s.modelLatex || '').trim()) return;
        const key = normaliseMathText(s.text);
        if (!key) return;
        const hit = inline.find(x => normaliseMathText(x && x.text) === key);
        if (hit && String(hit.latex || '').trim()) {
          s.modelLatex = String(hit.latex);
          restored += 1;
        }
      });
    }
    if (restored > 0) console.log(`[Viewer] 第 ${pageNum} 页从归档恢复 ${restored} 条模型公式`);
  }

  /**
   * 归档一页的段落（renderPage 解析完就调用一次）。
   * 只留轻量字段，rawSpans/charMap 是 DOM 元素，绝不能留。
   */
  function archivePageParagraphs(pageNum, paras) {
    try {
      const snapshot = (paras || [])
        .filter(p => p && typeof p.cleanText === 'string' && p.cleanText.trim())
        .map(p => {
          const chartMeta = isChartExplainPara(p) ? resolveChartMeta(p) : null;
          const cachedChart = chartMeta ? findCachedChartExplanation(pageNum, p) : null;
          return {
          id: p.id,
          // 纯公式/符号段在快照里标成 formula：导出时据此写"（公式/符号段落，无需翻译）"，
          // 而不是含混的"（本段尚未翻译）"——后者会让人以为翻译失败了。
          type: p.type === 'table' ? 'table' : (isFormulaLikePara(p) ? 'formula' : p.type || 'body'),
          cleanText: p.cleanText,
          tableMarkdown: String((chartMeta && chartMeta.tableMarkdown) || p.tableMarkdown || '').trim(),
          chartExplanation: String((cachedChart && cachedChart.text) || p.chartExplanation || '').trim(),
          chartLabel: chartMeta ? String(chartMeta.label || '') : '',
          chartKind: chartMeta ? chartMeta.kind : undefined,
          chartAbsorbed: isAbsorbedChartPara(p) || undefined,
          sentencesEn: (p.sentencesEn || []).map(s => ({ text: s.text })),
          // 【必须在这里解析】段落对象上的 translation 只有在"本次会话刚翻好"时才有值；
          // 命中缓存（重开插件再导出）时它是空的，译文其实躺在 paperData.translations 里。
          // 只存 p.translation 就会出现"译文没同步到导出"——0.5.13 就是这样漏的。
          translation: findCachedTranslation(pageNum, p) || p.translation || '',
          sentenceTranslations: findCachedSentences(pageNum, p) || (Array.isArray(p.sentenceTranslations) ? p.sentenceTranslations.slice() : []),
          /*
           * 规范公式必须跟着快照一起走。
           *
           * 【踩过的坑】这里以前只存 cleanText/sentencesEn/translation，**把 visionLatex 与
           * visionInline 丢了**，于是导出的精读稿里公式永远是字符层残渣
           * （`AttLT (X l, X l, Y) = AttID (X | W l, …)`——上标丢失、`^` 变成 `|`）。
           * 读者把精读稿拿回 Obsidian 长期读，看到的公式全是错的。
           * 现在公式导出成 `$$...$$`、正文里的行内公式按替换表写成 `$...$`（见 buildReadingDocMarkdown）。
           */
          visionLatex: String(p.visionLatex || '').trim(),
          visionInline: Array.isArray(p.visionInline) ? p.visionInline.slice(0, 64) : [],
          inlineMathTokens: Array.isArray(p.inlineMathTokens) ? p.inlineMathTokens.slice(0, 96) : [],
          /*
           * 本地模型（sidecar）识别出来的 LaTeX。
           *
           * 与 visionLatex 分开放，不是冗余：visionLatex 来自**云端整页视觉模型**的判断，
           * 这条来自**本地识别器 + 字符守恒校验**。两者可信度不同，导出时优先级也不同
           * （modelLatex 更高：它有"裁图就是这段文字"的硬校验，而整页视觉模型只能靠肉眼）。
           * 只存 modelLatex 而不存原始 raw，是因为 raw 是中间产物，重放时没用。
           */
          modelLatex: String(p.modelLatex || '').trim().slice(0, 2000),
          modelInline: (() => {
            const seen = [];
            (p.segments || []).forEach(s => {
              if (!s || s.kind !== 'math') return;
              const tex = String(s.modelLatex || '').trim();
              if (!tex) return;
              const text = String(s.text || '').slice(0, 120);
              if (seen.some(y => y.text === text)) return;
              seen.push({ text, latex: tex.slice(0, 800) });
            });
            // p.localMath 里也可能挂着模型结果（老路径），一并收进来去重
            (p.localMath || []).forEach(x => {
              const tex = String(x && x.modelLatex ? x.modelLatex : '').trim();
              if (!tex) return;
              const text = String(x.text || '').slice(0, 120);
              if (seen.some(y => y.text === text)) return;
              seen.push({ text, latex: tex.slice(0, 800) });
            });
            return seen.slice(0, 64);
          })(),
          /*
           * 本地数学层的产物也要跟着快照走：
           *   localLatex —— 整段/整条公式的规范 LaTeX（由 PDF 字体+几何确定性生成）
           *   localMath  —— 正文里的行内公式区间（{text, latex}），导出时写成 `$...$`
           * 这样"界面上看到的公式"与"导出笔记里的公式"同源，不会一个对一个错。
           */
          localLatex: (() => {
            const segs = (p.segments || []).filter(s => s.kind === 'math' && String(s.latex || '').trim());
            if (Array.isArray(p.localMath) && p.localMath.length) return '';
            return segs.length ? String(segs[0].latex).trim() : '';
          })(),
          localMath: (() => {
            const seen = [];
            (p.localMath || []).forEach(x => {
              const tex = String(x && x.latex ? x.latex : '').trim();
              if (!tex) return;
              if (seen.some(y => y.text === x.text)) return;
              seen.push({ text: String(x.text || '').slice(0, 120), latex: tex.slice(0, 600) });
            });
            if (!seen.length) {
              (p.segments || []).forEach(s => {
                if (s.kind !== 'math') return;
                const tex = String(s.latex || '').trim();
                if (!tex || seen.some(y => y.text === s.text)) return;
                seen.push({ text: String(s.text || '').slice(0, 120), latex: tex.slice(0, 600) });
              });
            }
            /*
             * 【上限 8 条是错的，实测直接毁掉重开文档后的公式显示】
             * 第 2 页那段 Attention 正文活对象里有 39 条行内公式，落盘只留前 8 条；
             * 重开文档后 renderZhWithMath 拿这份**残缺表**去配 ⟦…⟧，
             * 于是 ⟦√⟧、⟦Sn = S / dk⟧ 全部匹配不到 → 退化成裸残渣贴在中文句子里
             * （用户真实存档中「为梯度稳定性对得分进行归一化√，即Sn = S / dk；」就是这样来的）。
             * 单条 Formula 已经被 text 120 字 / latex 600 字截断，整页 40 条也就几十 KB，
             * 与 pageArchive 里本来就存的 cleanText/sentencesEn 相比完全可以接受，所以放到 64 条。
             */
            return seen.slice(0, 64);
          })(),
          // 记下缓存键，宿主可以据此**精确**回查（不必重算指纹、猜引擎标识）
          cacheKey: getParaCacheKey(pageNum, p)
        };
        });
      if (snapshot.length === 0) return;
      pageParaArchive.set(pageNum, snapshot);
      syncPageArchive(pageNum, snapshot);
    } catch (e) {
      console.warn('[Viewer] 归档本页段落失败（只影响导出）:', e);
    }
  }

  /**
   * 把一页的段落快照交给宿主持久化。
   *
   * 合并节流：译文是一条条回来的，每来一条都整页同步会写很多次盘；
   * 但也不能不发——否则重开插件再导出时，宿主的快照里没有译文。
   */
  /** 立刻把待同步的段落快照发给宿主（节流到期或需要确定性时调用） */
  function flushPendingArchiveSync() {
    if (archiveSyncTimer) {
      clearTimeout(archiveSyncTimer);
      archiveSyncTimer = null;
    }
    if (pendingArchiveSync.size === 0) return;
    const batch = [...pendingArchiveSync.entries()];
    pendingArchiveSync.clear();
    batch.forEach(([page, paragraphs]) => {
      try {
        vscode.postMessage({ type: 'syncPageArchive', page, paragraphs });
      } catch (e) {
        /* 同步失败不影响本次会话内导出 */
      }
    });
  }

  function syncPageArchive(pageNum, snapshot) {
    pendingArchiveSync.set(pageNum, snapshot);
    if (archiveSyncTimer) return;
    archiveSyncTimer = setTimeout(flushPendingArchiveSync, 700);
  }

  /**
   * 译文到达后回填归档，否则导出时只会看到"未翻译"。
   *
   * @param {string} [expectCacheKey] 回包自带的内容指纹键。视觉手术会**重新编号**段落，
   *   在途回包可能落到"编号相同、其实是另一段"的归档项上——实测症状：某公式段拿到了
   *   隔壁小节标题的译文（"3.3 Gradient correction" → "3.3 梯度校正"）。给了这个键就核对
   *   归档项自己的指纹，核对不上**一个字都不写**。
   */
  function updateArchivedParagraph(pageNum, paraId, patch, expectCacheKey) {
    const list = pageParaArchive.get(pageNum);
    if (!list) return;
    const hit = list.find(p => p.id === paraId);
    if (!hit) return;
    if (expectCacheKey && hit.cacheKey && hit.cacheKey !== expectCacheKey) return;
    let changed = false;
    if (patch.translation && !hit.translation) {
      hit.translation = patch.translation;
      changed = true;
    }
    if (patch.sentenceTranslations && patch.sentenceTranslations.length > 0 && (!hit.sentenceTranslations || hit.sentenceTranslations.length === 0)) {
      hit.sentenceTranslations = patch.sentenceTranslations.slice();
      changed = true;
    }
    // 同步回宿主：不然宿主快照里这一页还是"没有译文"，导出 PDF 就缺中文
    if (changed) syncPageArchive(pageNum, list);
  }

  /**
   * 导出一段段落译文：依次尝试内存里的值 → 带引擎标识的缓存键 → 旧的无标识键。
   * 三种都试是有原因的：缓存写入用的是 getParaCacheKey()（含引擎标识），
   * 而 findCachedTranslation() 只查无标识键——只查一种就会漏掉刚翻好的段落。
   */
  function resolveArchivedTranslation(pageNum, para) {
    if (para.translation) return para.translation;
    const sig = getParaSig(para.cleanText || '');
    if (!sig) return '';
    const tagged = getParaCacheKey(pageNum, para);
    const untagged = para.mergedMath ? '' : `${pageNum}_${sig}`;
    return paperData.translations[tagged] || (untagged ? paperData.translations[untagged] : '') || '';
  }

  /** 句级对齐译文（只有句数严格相等且无空项才算数，与界面上的判据一致） */
  function resolveArchivedSentences(pageNum, para) {
    const en = para.sentencesEn || [];
    if (en.length === 0) return null;
    let list = para.sentenceTranslations && para.sentenceTranslations.length ? para.sentenceTranslations : null;
    if (!list) {
      const sig = getParaSig(para.cleanText || '');
      if (sig) {
        const tagged = getParaCacheKey(pageNum, para);
        const untagged = para.mergedMath ? '' : `${pageNum}_${sig}`;
        list =
          (paperData.sentenceTranslations && paperData.sentenceTranslations[tagged]) ||
          (untagged && paperData.sentenceTranslations && paperData.sentenceTranslations[untagged]) ||
          null;
      }
    }
    if (!Array.isArray(list) || list.length !== en.length) return null;
    if (list.some(s => !s || !String(s).trim())) return null;
    return list;
  }

  /**
   * 记录一条 AI 答疑。
   *
   * 由 handleAiQuestionDone() 统一调用——弹窗与批注气泡两条入口都经过它，
   * 所以不会漏记。落进 paperData.aiQa 后同步给宿主持久化（关窗不再丢）。
   */
  function recordAiQa(entry) {
    const answer = (entry && entry.answer) || '';
    if (!answer.trim()) return;
    paperData.aiQa = Array.isArray(paperData.aiQa) ? paperData.aiQa : [];
    const record = {
      id: `qa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      page: entry.page || currentPage,
      selectedText: entry.selectedText || '',
      question: entry.question || '',
      answer,
      style: entry.style || aiStyle || '',
      model: entry.model || '',
      at: Date.now()
    };
    paperData.aiQa.push(record);
    // 只留最近 200 条，避免论文 JSON 无限膨胀
    if (paperData.aiQa.length > 200) paperData.aiQa = paperData.aiQa.slice(-200);
    try {
      vscode.postMessage({ type: 'recordAiQa', item: record });
    } catch (e) {
      console.warn('[Viewer] 同步 AI 答疑失败（本次仍能导出）:', e);
    }
  }

  // ====================== 导出「全文双语精读稿」 ======================
  /** Markdown 引用块：逐行加 `> `，保留原文里的换行 */
  function mdQuote(text) {
    return String(text || '')
      .split('\n')
      .map(l => `> ${l}`.trimEnd())
      .join('\n');
  }

  /**
   * 多行引用：多句时用 `> - ` 列表项。
   *
   * 为什么不用 `> 句一\n> 句二`：Markdown 会把相邻的引用行当成**同一段**，
   * 渲染出来两个英文句子被粘成一行，逐句对照就废了。
   * 列表项天然各自成行，也可以和中文侧一一对上。
   */
  function mdQuoteLines(lines) {
    const arr = (lines || []).map(l => String(l || '').trim()).filter(Boolean);
    if (arr.length === 0) return '';
    if (arr.length === 1) return `> ${arr[0]}`;
    return arr.map(l => `> - ${l}`).join('\n');
  }

  /** 批次：把页码数组压成 "1–3, 7" 这种可读区间 */
  function formatPageRanges(pages) {
    const sorted = [...new Set(pages)].filter(n => Number.isFinite(n)).sort((a, b) => a - b);
    if (sorted.length === 0) return '（无）';
    const parts = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i <= sorted.length; i++) {
      const cur = sorted[i];
      if (cur === prev + 1) {
        prev = cur;
        continue;
      }
      parts.push(start === prev ? `${start}` : `${start}–${prev}`);
      start = cur;
      prev = cur;
    }
    return parts.join(', ');
  }

  const ANNOT_COLOR_LABEL = {
    yellow: '🟨 核心要点',
    green: '🟩 论据/数据',
    blue: '🟦 方法/公式',
    pink: '🟥 疑难/待查'
  };
  const PARA_TYPE_LABEL = {
    title: '文献标题',
    metadata: '作者信息',
    abstract: '摘要',
    keywords: '关键词',
    heading: '章节标题',
    caption: '图表题注',
    footnote: '脚注',
    significance: '意义声明',
    formula: '公式/符号',
    table: '数据表格'
  };

  /**
   * 把"预设分析问题"做成快捷提问芯片（和「核心动机 / 与前人区别」同一排）。
   *
   * 为什么不再做成第二个按钮：预设问题是**预填进输入框**的，所以旁边的「发送」
   * 发出去的就是它——两个按钮做同一件事，用户只会困惑（真实反馈："为啥会有两个按钮"）。
   * 而且旧按钮发送的是 `aiPresetQuestion` 原文，**无视用户在输入框里的修改**，是个坑。
   * 现在：主按钮只有「发送」；想一键发起预设分析，点这颗芯片。
   */
  function renderPresetChip(modal) {
    if (!modal) return;
    const chip = modal.querySelector('.ai-chip-preset');
    if (chip) chip.remove();
  }

  /** 导出文件名：<论文名>-双语精读稿.md（宿主只用它当默认名，用户可在另存为对话框里改） */
  function suggestedReadingDocName() {
    const t = (((dom.paperTitle && dom.paperTitle.textContent) || '论文').trim() || '论文').replace(/\.pdf$/i, '');
    return `${t.replace(/[\\/:*?"<>|]/g, '_')}-双语精读稿.md`;
  }

  // ====================== 视觉版面判断（视觉分割） ======================
  /**
   * 视觉分割：把当前页**图像** + 本地分段编号交给支持图片的模型，
   * 由它判断"每段是什么类型、阅读顺序、该合该拆"。
   *
   * 【铁律】坐标不经过视觉模型。划线高亮、"点中文跳英文"、导出 PDF 里把高亮画回原位，
   * 全都用本地文本层的 charMap/spans；视觉只负责"怎么切、切出来是什么"。
   * 这正是上一轮把视觉路线停用的原因（让模型给坐标不可靠），也是现在这条路能成立的前提。
   */

  /** 把某一页渲成 JPEG dataURL（优先用屏幕上已渲染好的 canvas，分辨率不够时离屏重渲） */
  async function capturePageImage(pageNum) {
    const onScreen = (() => {
      const wrap = document.getElementById(`pageWrapper_${pageNum}`);
      const cv = wrap ? wrap.querySelector('canvas.pdf-canvas') || wrap.querySelector('canvas') : null;
      return cv && cv.width > 0 ? cv : null;
    })();
    const longEdge = cv => Math.max(cv.width, cv.height);

    // 屏幕上这页已渲染且够清晰：直接用（零成本、所见即所得）
    if (onScreen && longEdge(onScreen) >= 1200) {
      return { dataUrl: onScreen.toDataURL('image/jpeg', 0.82), source: 'on-screen' };
    }
    // 否则离屏按目标分辨率重渲一版（缩放太小的时候，模型看不清小字）
    if (!pdfDoc) {
      return onScreen ? { dataUrl: onScreen.toDataURL('image/jpeg', 0.82), source: 'on-screen-low' } : null;
    }
    try {
      const page = await pdfDoc.getPage(pageNum);
      const base = page.getViewport({ scale: 1 });
      const target = 1600;
      const scale = Math.min(3.5, Math.max(1, target / Math.max(base.width, base.height)));
      const viewport = page.getViewport({ scale });
      const cv = document.createElement('canvas');
      cv.width = Math.floor(viewport.width);
      cv.height = Math.floor(viewport.height);
      const ctx = cv.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;
      return { dataUrl: cv.toDataURL('image/jpeg', 0.82), source: 'offscreen' };
    } catch (e) {
      console.warn('[Viewer] 生成页面图像失败:', e);
      return onScreen ? { dataUrl: onScreen.toDataURL('image/jpeg', 0.82), source: 'on-screen-low' } : null;
    }
  }

  /** auto 模式：这一页看起来"本地可能切错了"吗 */
  function looksLowConfidence(paragraphs) {
    const list = paragraphs || [];
    if (list.length === 0) return false;
    const body = list.filter(p => p.type === 'body');
    const captions = list.filter(p => p.type === 'caption');
    const figureLabels = list.filter(p => p.type === 'figure-label');
    if (figureLabels.length / list.length > 0.45) return true; // 多半把图内文字当成了正文
    if (captions.length >= 3 && body.length <= 2) return true; // 图注被切得很碎
    if (body.length > 40) return true; // 行被切成了大量碎片
    return false;
  }

  /**
   * 请求视觉判断（每一页渲染时默认调用一次，没有手动入口）。
   * @param {number} pageNum
   */
  async function requestVisionSegmentation(pageNum) {
    if (visionPending.has(pageNum)) return;
    // 【必须发"本地未手术的分段"】否则第二次判断看到的是上一次手术后的结果，
    // 编号与内容都对不上，合并/拆分会被重复叠加（旧版只改类型所以看不出来）。
    const paragraphs =
      localParagraphsPage === pageNum && localParagraphsSnapshot ? localParagraphsSnapshot : currentParagraphs || [];
    if (paragraphs.length === 0) return;

    const cached = paperData.visionStructure && paperData.visionStructure[String(pageNum)];
    if (isUsableVisionCache(cached)) {
      const applied = visionSurgeryAllowed ? applyVisionStructure(pageNum, cached) : applyVisionSegments(pageNum, cached);
      showVisionBadge(
        `已用缓存的视觉结果校正本页（${cached.model || '视觉模型'}）：${applied.summary || `校正 ${applied.changed} 处`}`
      );
      setTimeout(() => showVisionBadge(''), 6000);
      return;
    }

    const shot = await capturePageImage(pageNum);
    if (!shot) return;
    const base64 = String(shot.dataUrl).split(',')[1] || '';
    if (!base64) return;

    visionPending.add(pageNum);
    showVisionBadge('正在请视觉模型判断版面…（坐标仍来自文本层）');
    try {
      vscode.postMessage({
        type: 'requestVisionSegmentation',
        page: pageNum,
        imageBase64: base64,
        mimeType: 'image/jpeg',
        segments: paragraphs.map(p => ({
          id: p.id,
          type: p.type || 'body',
          text: (p.cleanText || '').slice(0, 1500)
        }))
      });
    } catch (e) {
      visionPending.delete(pageNum);
      showVisionBadge('视觉请求发送失败', 'error');
      vscode.postMessage({ type: 'showInfo', message: `视觉请求发送失败：${(e && e.message) || e}` });
    }
  }

  /**
   * 卡片区顶部的小状态条（视觉进度/结果提示）。
   *
   * 【为什么没有「撤销」按钮了】视觉重排是**默认每一页都做**的分段依据，撤销属于多余的岔路：
   * 留着它反而带来一个隐蔽的坏行为——撤销会往缓存里写 `disabled`，那页从此不再自动重排。
   * 现在一律默认套用视觉结果；不想要就整体关掉 `academicReader.visionSurgery`。
   *
   * @param {string} text 传空串即移除
   * @param {string} [level] 'error' 时标红
   */
  function showVisionBadge(text, level) {
    let el = document.getElementById('visionStatusBadge');
    if (!text) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'visionStatusBadge';
      el.className = 'vision-status-badge';
      const host = dom.transListContainer || document.getElementById('transListContainer');
      if (host && host.parentNode) host.parentNode.insertBefore(el, host);
      else document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle('vision-status-error', level === 'error');
  }

  // ============ 视觉手术：真的按模型的判断合并 / 拆分 / 改类型（坐标仍来自文本层） ============
  /**
   * 把视觉模型的类型收敛到阅读器自己的类型词汇。
   *
   * 【为什么必须收敛】旧版把模型给的 type 原样写进段落，而"不翻译"的判据只认
   * figure-label / noise —— 于是模型判成 figure / table 的**图内文字**照旧进了翻译队列，
   * "图内文字不翻译"这条其实从未真正生效（模型越准，这个漏洞越显眼）。
   */
  function normalizeVisionType(t) {
    const s = String(t == null ? '' : t).trim().toLowerCase();
    if (!s) return '';
    if (s === 'figure' || s === 'table' || s === 'figure-label' || s === 'table-label') return 'figure-label';
    if (s === 'figure_caption' || s === 'table_caption' || s === 'caption') return 'caption';
    if (s === 'header' || s === 'footer' || s === 'page_number' || s === 'noise') return 'noise';
    if (s === 'equation') return 'formula';
    const known = [
      'title',
      'abstract',
      'keywords',
      'significance',
      'heading',
      'footnote',
      'metadata',
      'body',
      'reference',
      'formula',
      'formula_inline'
    ];
    return known.indexOf(s) >= 0 ? s : '';
  }

  /** 归一化匹配时的等价字符表（排版上"看着一样、码位不同"的那些） */
  const VISION_CHAR_EQUIV = {
    '\u2212': '-',
    '\u2013': '-',
    '\u2014': '-',
    '\u2010': '-',
    '\u2011': '-',
    '\u2012': '-',
    '\u2018': "'",
    '\u2019': "'",
    '\u2032': "'",
    '\u201c': '"',
    '\u201d': '"',
    '\u00d7': '*',
    '\u00b7': '*',
    '\u22c5': '*',
    '\u2219': '*'
  };

  /**
   * 归一化：去掉所有空白、拆掉重音与组合符（NFD 去 combining marks：
   * 模型写的 "Ŷ" 与文本层抽出的 "Y" + U+0302 都会变成 "Y"）、统一等价字符、转小写。
   * 同时返回**下标映射表**（归一化后第 i 个字符在原文里的下标），定位结果据此换算回原文。
   */
  function normalizeForMatch(s) {
    const src = String(s == null ? '' : s);
    const norm = [];
    const map = [];
    for (let i = 0; i < src.length; ) {
      const cp = src.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      const at = i;
      i += ch.length;
      if (/\s/.test(ch)) continue;
      const eq = VISION_CHAR_EQUIV[ch];
      const base = (eq !== undefined ? eq : ch).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      for (const c of base) {
        norm.push(c);
        map.push(at);
      }
    }
    return { norm: norm.join(''), map };
  }

  /** 二元组 Dice 相似度（对"模型把残渣顺手写对"这类差异很宽容） */
  function bigramDice(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const bag = new Map();
    for (let i = 0; i < a.length - 1; i++) {
      const g = a.slice(i, i + 2);
      bag.set(g, (bag.get(g) || 0) + 1);
    }
    let hit = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const g = b.slice(i, i + 2);
      const c = bag.get(g) || 0;
      if (c > 0) {
        hit++;
        bag.set(g, c - 1);
      }
    }
    return (2 * hit) / (a.length - 1 + b.length - 1);
  }

  /**
   * 在 cleanText 里定位视觉模型给的"片段开头文字"，返回命中的**区间** [start, end)。
   *
   * 为什么不能只用 indexOf：模型是**看图**写的，常把残渣顺手写对——
   * 文本层是 "Y ̂ t = S θ (X t )"（带组合抑扬符），模型可能写 "Ŷt = Sθ(Xt)"；
   * 空白、上下标、连字符、全角字符也常有出入。所以三级降级：
   *   ① 原样 indexOf；② 归一化后 indexOf（带下标映射）；③ 滑窗 + 二元组 Dice ≥ 0.72。
   * 都失败返回 null —— 调用方**跳过这一处手术**，绝不猜一个位置去切。
   *
   * 【为什么必须返回 end】②③ 两级是**去掉空白/组合符之后**比的，命中片段的原文长度
   * 经常不等于 anchor 的长度。调用方若拿 `start + anchor.length` 当结尾就会**多吃字符**：
   * 实测中文译文里的 "Y ∈ {0, 1}" 比模型写的 find "Y ∈ { 0, 1 }" 短两个字，
   * 多吃的正好是后面那个上标的 `^{`，界面上于是留下悬空的 `}` 和一段重复的公式
   * （用户反馈的"翻译乱套了"）。
   */
  function locateAnchorRange(text, anchor, from) {
    const t = String(text == null ? '' : text);
    const a = String(anchor == null ? '' : anchor).trim();
    const start = Math.max(0, Number(from) || 0);
    if (!t || !a || start >= t.length) return null;

    const exact = t.indexOf(a, start);
    if (exact >= 0) return { start: exact, end: exact + a.length };

    const nt = normalizeForMatch(t);
    const na = normalizeForMatch(a);
    if (na.norm.length < 2) return null;

    let nFrom = nt.map.length;
    for (let i = 0; i < nt.map.length; i++) {
      if (nt.map[i] >= start) {
        nFrom = i;
        break;
      }
    }
    /** 归一化区间 [from, from+len) 换回原文区间（结尾取该字符在原文里的**结束**位置） */
    const toRange = (from, len) => {
      const s = nt.map[from];
      const lastAt = nt.map[Math.min(from + len - 1, nt.map.length - 1)];
      const cp = t.codePointAt(lastAt);
      return { start: s, end: lastAt + (cp === undefined ? 1 : String.fromCodePoint(cp).length) };
    };

    const at = nt.norm.indexOf(na.norm, nFrom);
    if (at >= 0) return toRange(at, na.norm.length);

    const lens = [na.norm.length, na.norm.length - 2, na.norm.length + 2].filter(
      n => n >= 4 && n <= nt.norm.length
    );
    let best = null;
    for (const len of lens) {
      const step = len > 40 ? 2 : 1;
      for (let i = nFrom; i + len <= nt.norm.length; i += step) {
        const score = bigramDice(nt.norm.slice(i, i + len), na.norm);
        if (!best || score > best.score) best = { start: i, len, score };
        if (score >= 0.985) break;
      }
    }
    if (best && best.score >= 0.72) return toRange(best.start, best.len);
    return null;
  }

  /**
   * 只要起点（老接口，行为一字未变）。要"命中的真实结尾"请用 locateAnchorRange。
   */
  function locateAnchorIndex(text, anchor, from) {
    const r = locateAnchorRange(text, anchor, from);
    return r ? r.start : -1;
  }

  /**
   * 这一段看起来是"整段散文"吗？
   *
   * 用在两道护栏上（模型把它判成 figure/table、或把它归进图块时）：
   * 图内文字、表格数据通常很短、也不以句末标点结尾。一旦把正文当图内文字剔掉，
   * 用户在阅读视图里就**看不到这段内容了**，代价远大于"少剔一段"（最多多翻译一次）。
   */
  function looksLikeProseParagraph(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return false;
    if (t.length > 120) return true;
    return t.length > 40 && /[.!?。！？]["'”’)\]]*$/.test(t);
  }

  /** 这一片字符映射涉及到的 span（去重、保持文档顺序） */
  function spansOfCharMap(charMap) {
    const out = [];
    const seen = new Set();
    (charMap || []).forEach(c => {
      if (c && c.span && !seen.has(c.span)) {
        seen.add(c.span);
        out.push(c.span);
      }
    });
    return out;
  }

  /** 校验句子下标与文本严格自洽（这个仓库被"下标错位"坑过多次，搬句子前一律验一遍） */
  function sentencesConsistent(text, sents) {
    if (!Array.isArray(sents) || sents.length === 0) return false;
    for (const s of sents) {
      if (!s || !Number.isFinite(s.startIdx) || !Number.isFinite(s.endIdx)) return false;
      if (s.startIdx < 0 || s.endIdx > text.length || s.startIdx >= s.endIdx) return false;
      if (text.slice(s.startIdx, s.endIdx) !== s.text) return false;
    }
    return true;
  }

  /** 切出一片：cleanText 与 charMap 严格 1:1，所以切片是精确的；首尾空白一起去掉（同步裁 charMap） */
  function sliceParaPart(para, start, end) {
    const text = (para && para.cleanText) || '';
    let s = Math.max(0, Math.min(start, text.length));
    let e = Math.max(s, Math.min(end, text.length));
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s$/.test(text[e - 1])) e--;
    return { start: s, end: e, text: text.slice(s, e), charMap: ((para && para.charMap) || []).slice(s, e) };
  }

  /**
   * 把切点从"公式内部"挪到公式边界。
   *
   * 【为什么必须有】视觉模型给的是**看图写出的锚点**，经常落在一条式子的中间
   * （实测 Xu 2020 p4：模型把 `is the residual …` 当成锚点，切点正好落在
   * `z^t_{d_ij} - ||V_k x_i` 和后半截 `- V_k x_j||^2` 之间）。
   * 切开之后，公式片只剩半条式子：裁图被切掉一截、页面上还露出一串字符层残渣。
   * 这里只做一件事：切点两侧只要有一侧是数学字形，就把它挪到这段连续数学字形的
   * **起点或终点**——宁可让相邻的正文片多带/少带一个字符，也绝不把公式劈成两半。
   */
  function snapCutOutsideMath(para, at, preferStart) {
    const text = String((para && para.cleanText) || '');
    if (!(at > 0 && at < text.length)) return at;
    const cm = (para && para.charMap) || [];
    const mathSpans = new Set();
    ((para && para.segments) || []).forEach(s => {
      if (s && s.kind === 'math') (s.spans || []).forEach(sp => sp && mathSpans.add(sp));
    });
    const spanIsMath = i => {
      const c = cm[i];
      const sp = c && c.span;
      if (!sp) return false;
      const mi = sp._mathInfo;
      return mathSpans.has(sp) || !!(mi && mi.math);
    };
    const isMath = i => {
      if (i < 0 || i >= text.length) return false;
      if (spanIsMath(i)) return true;
      // 公式里的空格/运算符常常落在正文 span 上：只要左右紧邻数学字形，也算公式内部
      if (!/[\s=+\-−*/^_{}[\]()<>≤≥≈≠∈∑∏∫√∥∂∇×·|\\]/.test(text[i])) return false;
      return spanIsMath(i - 1) || spanIsMath(i + 1);
    };
    const leftMath = isMath(at - 1);
    const rightMath = isMath(at);
    if (!leftMath && !rightMath) return at;
    let s = at;
    let e = at;
    while (s > 0 && isMath(s - 1)) s--;
    while (e < text.length && isMath(e)) e++;
    if (s === at && e === at) return at;
    return preferStart ? s : e;
  }

  /**
   * 造出拆分后的一片。句子与译文**从原段继承**：原段的句下标与 cleanText 严格对应，
   * 落在这一片范围内的句子连同译文一起搬过来——这是唯一不会猜错的做法。
   * 被切点劈成两半的句子两边都不留（宁缺毋滥），那一片会被重新翻译。
   */
  function buildSplitPiece(orig, slice, part, isFirst) {
    const type = normalizeVisionType(part && part.type) || (isFirst ? orig.type || 'body' : 'body');
    const pieceSpans = spansOfCharMap(slice.charMap);
    // 横向范围按**这一片自己的 span** 重算（不继承整段的范围），
    // 否则"在左侧 PDF 定位"会往整段中间跑偏。
    let minX = orig.minX;
    let maxX = orig.maxX;
    const xs = [];
    pieceSpans.forEach(sp => {
      if (sp && Number.isFinite(sp._pdfX)) xs.push([sp._pdfX, sp._pdfX + (Number(sp._pdfW) || 0)]);
    });
    if (xs.length) {
      minX = Math.min(...xs.map(x => x[0]));
      maxX = Math.max(...xs.map(x => x[1]));
    }
    const piece = {
      id: orig.id,
      type,
      cleanText: slice.text,
      charMap: slice.charMap,
      rawSpans: pieceSpans,
      sentencesEn: [],
      translation: '',
      sentenceTranslations: [],
      minX,
      maxX,
      visionFromSplit: true
    };
    if (part && part.latex) piece.visionLatex = String(part.latex).trim();
    if (part && part.at) piece.visionSplitAt = part.at;
    if (Array.isArray(orig.visionInline) && orig.visionInline.length) piece.visionInline = orig.visionInline.slice();
    /*
     * 8.7 的两个标记要跟着拆分走：否则视觉模型把"正文 + 公式同排"的段落拆开之后，
     * 新片段丢掉 mergedMath，原文栏又退回文本层残渣（用户截图里的那串符号）。
     */
    if (orig.mergedMath) piece.mergedMath = true;
    if (orig.formulaByMergedRows) piece.formulaByMergedRows = true;

    const srcSents = Array.isArray(orig.sentencesEn) ? orig.sentencesEn : [];
    const srcTrans = Array.isArray(orig.sentenceTranslations) ? orig.sentenceTranslations : [];
    const aligned =
      srcSents.length > 0 && srcTrans.length === srcSents.length && !srcTrans.some(t => !t || !t.trim());
    const kept = [];
    let straddler = false;
    srcSents.forEach((s, i) => {
      const sIdx = Number.isFinite(s.startIdx) ? s.startIdx : 0;
      const eIdx = Number.isFinite(s.endIdx) ? s.endIdx : sIdx + String(s.text || '').length;
      if (eIdx <= slice.start || sIdx >= slice.end) return;
      if (sIdx >= slice.start && eIdx <= slice.end) kept.push({ s, i });
      else straddler = true;
    });

    if (!straddler && kept.length > 0) {
      const moved = kept.map(({ s }) => ({
        text: s.text,
        startIdx: s.startIdx - slice.start,
        endIdx: s.endIdx - slice.start
      }));
      if (sentencesConsistent(piece.cleanText, moved)) {
        piece.sentencesEn = moved;
        if (aligned) {
          piece.sentenceTranslations = kept.map(({ i }) => srcTrans[i]);
          piece.translation = piece.sentenceTranslations.join(' ');
        }
        return piece;
      }
    }
    piece.sentencesEn = splitEnglishSentencesSmart(piece.cleanText);
    piece.needsRetranslate = true;
    return piece;
  }

  /**
   * 把两段合成一段（模型判为"被错误切开的同一段"）。
   *
   * 【译文的处理原则】不做"两半译文硬拼"：两半各自的逐句译文与合并后的切句无法保证严格 1:1，
   * 硬拼就会出现"看着对齐、其实错位"的假象（这个仓库最贵的一类 bug）。
   * 于是只有两边都完整对齐、且切点确实落在句末时才搬句子；切点落在句中时把
   * "a 的末句 + b 的首句"真正拼成一句（文本与译文一起拼）；其余情况清空译文交给队列重译。
   */
  function mergeParagraphs(a, b) {
    const aText = a.cleanText || '';
    const bText = b.cleanText || '';
    const hyphen = /[-‐]$/.test(aText);
    const sep = hyphen ? '' : ' ';
    const mergedText = hyphen ? aText.slice(0, -1) + bText : `${aText} ${bText}`;

    const charMap = (a.charMap || []).slice();
    if (hyphen) {
      charMap.pop(); // 去掉了末尾连字符，charMap 同步弹掉一个，保持 1:1
    } else if (bText) {
      // 合成出来的空格也要有字符映射（与 commitParagraph 的做法一致）
      charMap.push({ span: (b.rawSpans && b.rawSpans[0]) || null, offset: 0 });
    }
    charMap.push(...(b.charMap || []));

    const merged = Object.assign({}, a, {
      cleanText: mergedText,
      charMap,
      rawSpans: (a.rawSpans || []).concat(b.rawSpans || []),
      minX: Math.min(Number(a.minX) || 0, Number(b.minX) || 0),
      maxX: Math.max(Number(a.maxX) || 0, Number(b.maxX) || 0),
      sentencesEn: [],
      translation: '',
      sentenceTranslations: [],
      joinedByVision: true
    });
    // 行内公式替换表要**两段合起来**：模型常把公式的替换表给在下一段上，
    // 只留前一段的会导致合并后那条公式又变回残渣。
    const mergedInline = (a.visionInline || []).concat(b.visionInline || []);
    if (mergedInline.length) merged.visionInline = mergedInline.slice(0, 12);
    else delete merged.visionInline;
    if (a.mergedMath || b.mergedMath) merged.mergedMath = true;
    if (a.formulaByMergedRows || b.formulaByMergedRows) merged.formulaByMergedRows = true;

    const aSents = Array.isArray(a.sentencesEn) ? a.sentencesEn : [];
    const bSents = Array.isArray(b.sentencesEn) ? b.sentencesEn : [];
    const aTrans = Array.isArray(a.sentenceTranslations) ? a.sentenceTranslations : [];
    const bTrans = Array.isArray(b.sentenceTranslations) ? b.sentenceTranslations : [];
    const bothAligned =
      aSents.length > 0 &&
      bSents.length > 0 &&
      aTrans.length === aSents.length &&
      bTrans.length === bSents.length &&
      !aTrans.some(t => !t || !t.trim()) &&
      !bTrans.some(t => !t || !t.trim());
    const offset = hyphen ? Math.max(0, aText.length - 1) : aText.length + 1;

    if (bothAligned) {
      const aEndsSentence = /[.!?。！？]["'”’)\]]*\s*$/.test(aText);
      let sents;
      let trans;
      if (aEndsSentence) {
        sents = aSents
          .map(s => ({ text: s.text, startIdx: s.startIdx, endIdx: s.endIdx }))
          .concat(bSents.map(s => ({ text: s.text, startIdx: s.startIdx + offset, endIdx: s.endIdx + offset })));
        trans = aTrans.concat(bTrans);
      } else {
        const joinA = aSents[aSents.length - 1];
        const joinB = bSents[0];
        const glued = /[-‐]$/.test(joinA.text) ? joinA.text.slice(0, -1) + joinB.text : `${joinA.text} ${joinB.text}`;
        const gluedTrans = `${aTrans[aTrans.length - 1]}${bTrans[0]}`;
        sents = aSents
          .slice(0, -1)
          .map(s => ({ text: s.text, startIdx: s.startIdx, endIdx: s.endIdx }))
          .concat([{ text: glued, startIdx: joinA.startIdx, endIdx: joinB.endIdx + offset }])
          .concat(
            bSents.slice(1).map(s => ({ text: s.text, startIdx: s.startIdx + offset, endIdx: s.endIdx + offset }))
          );
        trans = aTrans.slice(0, -1).concat([gluedTrans]).concat(bTrans.slice(1));
      }
      if (sentencesConsistent(mergedText, sents)) {
        merged.sentencesEn = sents;
        merged.sentenceTranslations = trans;
        merged.translation = trans.join(' ');
        return merged;
      }
    }

    merged.sentencesEn = splitEnglishSentencesSmart(mergedText);
    merged.needsRetranslate = true;
    return merged;
  }

  /**
   * 视觉手术：按模型的判断在**本地未手术的分段**上真的做拆分/合并/改类型/改顺序/丢弃。
   *
   * 铁律不变：**坐标永远来自本地文本层**。这里只动 cleanText / charMap / rawSpans /
   * sentencesEn / translation —— span 引用原样搬过去，所以划线、点中文跳英文、
   * 导出 PDF 把高亮画回原位全部照旧精确（charMap 是逐字符的，切开后每片只覆盖自己的字符）。
   *
   * 传入的 list 会被**就地**修改（与 joinAcrossColumnBreak 的写法一致），调用方负责先克隆一份。
   * 任何一处判断无法安全落地（锚点定位不到、相邻关系不可信）都**跳过那一处**并记进 notes，
   * 绝不猜一个位置去切。
   */
  function visionSurgery(list, result) {
    const stats = {
      applied: 0,
      typeChanged: 0,
      orderChanged: 0,
      merged: 0,
      split: 0,
      dropped: 0,
      grouped: 0,
      anchored: 0,
      anchorMissed: 0,
      inline: 0,
      notes: []
    };
    const segsRaw = result && Array.isArray(result.segments) ? result.segments : [];
    if (!Array.isArray(list) || list.length === 0 || segsRaw.length === 0) return stats;

    const byId = new Map();
    list.forEach(p => byId.set(Number(p.id), p));
    const segs = segsRaw
      .filter(s => s && Number.isFinite(Number(s.index)) && byId.has(Number(s.index)))
      .map(s => Object.assign({}, s, { index: Number(s.index) }));
    if (segs.length === 0) return stats;
    stats.applied = segs.length;
    const segByIndex = new Map(segs.map(s => [s.index, s]));

    // ---- 1) 阅读顺序 ----
    // ① 每条都给了 order → 按 order 排（模型显式声明了顺序）；
    // ② 没给/给得不全 → 按回包里 segments 的**数组顺序**（提示词就要求它按阅读顺序列出，
    //    实测数组顺序确实等于阅读顺序）。全有或全无，避免"一半按 order、一半按原位置"的混乱排序。
    const allOrdered = segs.length > 1 && segs.every(s => Number.isFinite(Number(s.order)));
    if (segs.length > 1) {
      const pos = new Map();
      if (allOrdered) {
        segs
          .slice()
          .sort((a, b) => Number(a.order) - Number(b.order))
          .forEach((s, i) => pos.set(s.index, i));
      } else {
        segs.forEach((s, i) => pos.set(s.index, i));
      }
      const before = list.map(p => p.id).join(',');
      list.sort((x, y) => {
        const px = pos.has(Number(x.id)) ? pos.get(Number(x.id)) : Number.MAX_SAFE_INTEGER;
        const py = pos.has(Number(y.id)) ? pos.get(Number(y.id)) : Number.MAX_SAFE_INTEGER;
        return px - py;
      });
      if (list.map(p => p.id).join(',') !== before) stats.orderChanged = 1;
    }

    // ---- 1.5) 行内公式替换表先按编号挂到各段上 ----
    // 【为什么必须在合并之前】模型常把公式的替换表给在"被判 merge_next 的下一段"上；
    // 合并要把它和前一段的替换表**合起来**，否则后一段的会随合并一起丢掉——
    // 实测症状：合并后的正文里那条公式只剩残渣可看（用户看到的"没有 latex 渲染"）。
    segs.forEach(s => {
      if (!Array.isArray(s.inline) || s.inline.length === 0) return;
      const para = byId.get(s.index);
      if (!para) return;
      para.visionInline = s.inline.slice(0, 8);
      stats.inline++;
    });

    // ---- 2) 拆分：把"混了多种内容"的一段按锚点切开（锚点由模型按文本层残渣写法给出）----
    const out = [];

    /**
     * 把切点从"公式内部"挪到公式边界。
     *
     * 【为什么必须有】视觉模型给的是**看图写出的锚点**，经常落在一条式子的中间
     * （实测 Xu 2020 p4：模型把 `is the residual …` 当成锚点，切点正好落在
     * `z^t_{d_ij} - ||V_k x_i` 和后半截 `- V_k x_j||^2` 之间）。
     * 切开之后，公式片只剩半条式子：裁图被切掉一截、页面上还露出一串字符层残渣。
     * 这里只做一件事：切点两侧只要有一侧是数学字形，就把它挪到这段连续数学字形的
     * **起点或终点**——宁可让相邻的正文片多带/少带一个字符，也绝不把公式劈成两半。
     */
    /** 按 parts 的锚点把 para 切开；锚点定位不到、或切不出两片 → 返回 null */
    const trySplit = (para, parts) => {
      const cuts = [];
      let from = 0;
      for (let k = 1; k < parts.length; k++) {
        const anchor = parts[k] && parts[k].at;
        const rawAt = anchor ? locateAnchorIndex(para.cleanText, anchor, from) : -1;
        if (rawAt < 0) return null;
        const at = snapCutOutsideMath(para, rawAt, normalizeVisionType(parts[k] && parts[k].type) === 'formula');
        const len = String(para.cleanText || '').length;
        /*
         * 挪动后可能退到上一个切点：这种拆分落地不了，宁可跳过。
         * 但**段首的 0 是合法的**——模型常把 parts[1] 锚在公式段的第一字，
         * 此时第一片本来就是空片（sliceParaPart 会丢掉），不能因此把整处拆分判失败。
         */
        if (at < 0 || at > len) return null;
        if (cuts.length > 0 && at <= cuts[cuts.length - 1]) return null;
        cuts.push(at);
        from = at;
      }
      const bounds = [0].concat(cuts).concat([(para.cleanText || '').length]);
      const made = [];
      for (let k = 0; k < parts.length; k++) {
        const sl = sliceParaPart(para, bounds[k], bounds[k + 1]);
        if (!sl.text) continue;
        made.push(buildSplitPiece(para, sl, parts[k], k === 0));
      }
      return made.length >= 2 ? { cuts, made } : null;
    };

    // 被"跨段拆分"吸收掉的后一段（它不再单独出卡片）。
    // 声明放在 canAbsorb **之前**：本仓库被 const 暂时性死区坑过两次，顺序别省。
    const absorbed = new Set();

    /** 这一段是否适合被"跨段拆分"吸收（模型自己判过 split/drop 的段绝不碰） */
    const canAbsorb = next => {
      if (!next || absorbed.has(next)) return false;
      const s = segByIndex.get(Number(next.id));
      return !s || (s.action !== 'split' && s.action !== 'drop');
    };

    /**
     * 拆分被挪到**后面几段**时，片子要等循环走到那一段再输出（不能就地输出）：
     * 否则"公式片"会跑到它前面的正文之前，阅读顺序又被搞乱（实测 AOT 第 5 页：
     * 第 6 段的公式(5) 的锚点在第 9 段，就地输出会让公式排到第 7、8 段前面）。
     */
    const pendingSplits = new Map(); // 起始段对象 → 该处拆分切出来的片子

    list.forEach((p, listIdx) => {
      // 走到"被挪过来的拆分"的起点：先把它切出来的片子按顺序输出
      if (pendingSplits.has(p)) {
        pendingSplits.get(p).forEach(piece => out.push({ seg: null, para: piece }));
        return;
      }
      if (absorbed.has(p)) return;
      let deferred = false; // 本段只是"拆分起点在别处"的报告者，自己仍要出卡片
      const seg = segByIndex.get(Number(p.id));
      if (!seg) {
        out.push({ seg: null, para: p });
        return;
      }
      // parts 优先（每片自带类型与 LaTeX）；只有老式 splitAt 时按同样类型兜底拆
      let parts = Array.isArray(seg.parts) && seg.parts.length >= 2 ? seg.parts.slice() : null;
      if (!parts && seg.action === 'split' && Array.isArray(seg.splitAt) && seg.splitAt.length >= 1) {
        parts = [{ type: seg.type }].concat(seg.splitAt.map(at => ({ type: seg.type, at })));
      }
      if (!parts || seg.action !== 'split') {
        out.push({ seg, para: p });
        return;
      }

      let res = trySplit(p, parts);

      /*
       * 【实测的真 bug：拆分锚点根本不在本段里】
       * 模型是看图判断的，它给的 parts 锚点经常落在**别的段落**上。三种形态都实测到了：
       *   · AOT 第 3 页：parts[0] 在本段、"公式片"的锚点 "′ N t m m N t m m Y = A (F (I, I, Y 1)"
       *     落在**紧接着的下一段**（本地把这段切成了两段，模型看图认为它们是同一个块）；
       *   · AOT 第 4 页：连 parts[0] 都不在本段 —— 模型把 index 标成了第 7 段，
       *     而两个锚点分别在**第 10、11 段**里（第 11 段本来就是那条公式）；
       *   · AOT 第 5 页：parts[0] **没有锚点**（模型认为正文从本段开始），而 parts[1] 的锚点
       *     在第 9 段、parts[2] 的锚点在第 10 段 —— 这时"本段开始"这个前提本身就是错的。
       * 旧实现只在本段里找锚点，找不到就整段放弃 —— 模型给的公式 latex 被**静默丢掉**，
       * 那段（type=formula）于是没有任何 latex，公式整条不渲染
       * （用户看到的"段落内的公式提取不完整导致 latex 渲染失败"）。
       *
       * 兜底：按**锚点**重新解析这段拆分真正跨越的段落 ——
       *   ① 起点候选：含 parts[0] 锚点的那一段（不在本段时往后最多找 3 段）；
       *      parts[0] 没有锚点时，先用本段试，失败再用**含 parts[1] 锚点的那一段**当起点
       *      （锚点是唯一可信的信号，index 不可信）；
       *   ② 从起点往后逐段接起来重试，直到所有锚点都能定位（最多吃 3 段）；
       *   ③ 只接模型没单独判过 split/drop 的段，且**内容一字不改**（切点会原样分回各片）。
       * 起点不是本段时，本段自己照旧按它的判断出卡片，拆分作用在被挪到的那几段上。
       */
      if (!res) {
        const firstAt = parts[0] && parts[0].at;
        const secondAt = parts[1] && parts[1].at;
        // 这里只做**搜索**：已被别的拆分吸收掉的段要**跳过**（continue）而不是停下（break）——
        // 实测 AOT 第 5 页：第 6 段的拆分先吸收了第 9、10 段，第 7 段的锚点在第 12 段，
        // 若在这里 break 就永远搜不到，拆分又白丢一次。
        const findStart = (anchor, maxAhead) => {
          for (let s = listIdx + 1; s < list.length && s <= listIdx + maxAhead; s++) {
            if (absorbed.has(list[s])) continue;
            if (locateAnchorIndex(list[s].cleanText, anchor, 0) >= 0) return s;
          }
          return -1;
        };
        const starts = [];
        if (firstAt) {
          if (locateAnchorIndex(p.cleanText, firstAt, 0) >= 0) starts.push(listIdx);
          else {
            const at = findStart(firstAt, 3);
            if (at >= 0) starts.push(at);
          }
        } else {
          starts.push(listIdx); // 本段就是首片（绝大多数情况）
          if (secondAt) {
            const at = findStart(secondAt, 5);
            if (at >= 0) starts.push(at);
          }
        }
        for (const spanStart of starts) {
          if (res) break;
          const usedParts = [];
          let acc = spanStart === listIdx ? p : null;
          for (let s = spanStart; s < list.length && usedParts.length < 3; s++) {
            const cand = list[s];
            if (absorbed.has(cand)) break;
            if (s !== spanStart && !canAbsorb(cand)) break;
            acc = acc ? mergeParagraphs(acc, cand) : cand;
            usedParts.push(cand);
            if (usedParts.length < 2) continue;
            const retry = trySplit(acc, parts);
            if (!retry) continue;
            res = retry;
            usedParts.forEach(u => absorbed.add(u));
            if (spanStart === listIdx) {
              stats.notes.push('一处拆分点跨到了下一段（锚点落在下一段文本里），已先把两段接起来再拆');
            } else {
              // 本段没被卷进拆分：片子**等循环走到起点那一段**再输出（顺序才不乱），
              // 本段自己仍按它的判断出卡片 → 由下面的 deferred 分支负责。
              pendingSplits.set(list[spanStart], res.made);
              deferred = true;
              stats.notes.push('一处拆分被标到了别的段上（锚点其实在后面几段里），已按锚点挪到正确的段');
            }
            break;
          }
        }
      }

      if (!res) {
        stats.anchorMissed++;
        stats.notes.push(
          `一段的拆分点没能在文本层里定位（${String((parts[1] && parts[1].at) || '').slice(0, 30)}…），已跳过该处拆分`
        );
        out.push({ seg, para: p });
        return;
      }
      stats.split++;
      stats.anchored += res.cuts.length;
      if (deferred) {
        out.push({ seg, para: p });
        return;
      }
      res.made.forEach((piece, idx) => {
        // 模型偶尔把整段公式的 latex 放在顶层、只拆出正文片：兜底给第一片留住它，
        // 否则那条公式就只剩残渣可看了。
        if (idx === 0 && !piece.visionLatex && seg.latex) piece.visionLatex = String(seg.latex).trim();
        out.push({ seg: null, para: piece });
      });
    });

    // ---- 3) 合并：模型说"这一段与紧随其后的那一段本应是同一段" ----
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i];
      const b = out[i + 1];
      if (!a.seg || a.seg.action !== 'merge_next') continue;
      // 只合并模型明确判断过的相邻段：拆出来的片段、没被判断过的段落，邻接关系都不可信
      if (!b || !b.seg || b.seg.action === 'split' || b.seg.action === 'drop') continue;
      // 【护栏一：下一段必须"看起来像半句的续写"】以小写字母/数字/左括号/引号开头才算续句。
      // 实测模型有把"本段续上一段"错标成 merge_next 的倾向（方向搞反：下一段其实是
      // 大写开头的新段落）。本地跨栏合并一直用同一条保守判据——见 joinAcrossColumnBreak
      // 的 looksContinuation——这里照抄，宁可漏合一次，也不能把两段正常正文粘在一起。
      const nextText = String(b.para.cleanText || '').trim();
      if (!/^[a-z0-9(“"'\[]/.test(nextText)) continue;
      // 【护栏二：标题/图注/元信息不参与合并】"2 Related works" → "2.1 Semi-supervised…"
      // 这种字面看着像续句的，其实是小节标题，永远不该合并。
      const nextType = normalizeVisionType(b.seg.type) || b.para.type;
      if (['heading', 'title', 'caption', 'figure-label', 'noise', 'metadata'].indexOf(nextType) >= 0) continue;
      out.splice(i, 2, { seg: a.seg, para: mergeParagraphs(a.para, b.para) });
      stats.merged++;
      i--;
    }

    // ---- 4) 类型 / LaTeX / 行内公式 / 丢弃 ----
    out.forEach(ent => {
      const seg = ent.seg;
      const para = ent.para;
      if (!seg || !para) return;
      const type = normalizeVisionType(seg.type);
      if (type && para.type !== type) {
        // 【护栏】模型把一整段散文判成图内文字/页眉页脚 → 保留本地类型。
        // 正文被剔掉是不可逆的损失（阅读视图里直接看不到这段内容），而"少剔一段"最多多翻译一次。
        if ((type === 'figure-label' || type === 'noise') && looksLikeProseParagraph(para.cleanText)) {
          stats.notes.push(`模型把一段正文判成 ${type}（${String(para.cleanText || '').slice(0, 18)}…），已保留`);
        } else {
          para.type = type;
          para.visionType = type;
          stats.typeChanged++;
        }
      }
      if (seg.latex) para.visionLatex = String(seg.latex).trim();
      // 行内公式替换表在合并**之前**就按编号挂好了（见步骤 1.5）：这里绝不能再按本段的
      // inline 覆盖一次，否则合并时刚合起来的替换表会被覆盖回只剩前一段的。
      if (seg.why) para.visionWhy = seg.why;
      para.visionAction = seg.action || 'keep';
      if (seg.action === 'drop' && para.type !== 'noise') {
        // 同一条护栏：要丢的若是明显一整段正文，宁可多留一段也不删
        if (looksLikeProseParagraph(para.cleanText)) {
          stats.notes.push(`模型要丢弃一段明显是正文的内容（${String(para.cleanText || '').slice(0, 18)}…），已保留`);
        } else {
          para.type = 'noise';
          stats.dropped++;
        }
      }
      const g = Number(seg.group);
      if (Number.isInteger(g) && g > 0) para.visionGroup = g;
    });

    // ---- 5) 图块分组：同一 group 的成员收拢到一起，图注留成卡片、图内文字整片丢掉 ----
    const groupIds = [];
    out.forEach(ent => {
      const g = ent.para ? Number(ent.para.visionGroup) : NaN;
      if (Number.isInteger(g) && g > 0 && groupIds.indexOf(g) < 0) groupIds.push(g);
    });
    groupIds.forEach(g => {
      const members = out.filter(ent => ent.para && Number(ent.para.visionGroup) === g);
      if (members.length < 2) return;
      // 【必须有明确的图注才敢丢】没有图注做锚点时，把"哪个是图内文字"交给模型判断太危险——
      // 一旦把整块图注误判成图内文字就会被丢掉。所以这种情况只收拢顺序、不做任何丢弃。
      const capEnt = members.find(ent => ent.para.type === 'caption');
      if (!capEnt) {
        stats.notes.push('一处图块没有标出图注，已只收拢顺序、不丢弃任何内容');
        return;
      }
      members.forEach(ent => {
        if (ent === capEnt) return;
        const p = ent.para;
        // 【护栏】明显是整段散文的成员不丢：图内文字/表格数据通常很短、也不以句末标点结尾。
        // 万一模型把图下方/表下方的正文也归进同一个 group，这条能挡住"正文被当成图内文字丢掉"。
        const t = String(p.cleanText || '').trim();
        if (looksLikeProseParagraph(t)) {
          stats.notes.push(`图块里有一段明显是正文（${t.slice(0, 20)}…），已保留不丢`);
          return;
        }
        if (p.type !== 'figure-label' && p.type !== 'noise') {
          p.type = 'figure-label';
          p.visionType = 'figure-label';
          stats.typeChanged++;
        }
        // 图内文字本来就不该送翻译：连它的旧译文也清掉，免得精读稿里冒出图内文字的"译文"
        p.translation = '';
        p.sentenceTranslations = [];
      });
      stats.grouped++;
    });
    const regrouped = [];
    const done = new Set();
    out.forEach(ent => {
      const g = ent.para ? Number(ent.para.visionGroup) : NaN;
      if (!Number.isInteger(g) || g <= 0) {
        regrouped.push(ent);
        return;
      }
      if (done.has(g)) return;
      done.add(g);
      out.forEach(e2 => {
        if (e2.para && Number(e2.para.visionGroup) === g) regrouped.push(e2);
      });
    });

    // ---- 6) 重新编号 + 把 data-para-id 改到新编号（否则点左侧 PDF 会定位到别的段落）----
    list.length = 0;
    regrouped.forEach(ent => list.push(ent.para));
    let bodyCount = 0;
    list.forEach((p, idx) => {
      p.id = idx;
      p.bodyIndex = undefined;
      if (p.type === 'body') p.bodyIndex = ++bodyCount;
      (p.rawSpans || []).forEach(sp => {
        if (sp && typeof sp.setAttribute === 'function') sp.setAttribute('data-para-id', `${idx}`);
      });
    });
    return stats;
  }

  /**
   * 应用视觉判断结果（**只改类型 + 顺序 + 丢弃**，不动分段）。
   *
   * 这是"关闭视觉手术"时的路径（设置 academicReader.visionSurgery = false），
   * 也是 1.2.0 的行为。真的合并/拆分见 visionSurgery / applyVisionStructure。
   */
  function applyVisionSegments(pageNum, result) {
    if (!result || !Array.isArray(result.segments)) return { changed: 0, applied: 0 };
    const byId = new Map((currentParagraphs || []).map(p => [p.id, p]));
    const dropped = new Set();
    let changed = 0;
    let applied = 0;

    result.segments.forEach(s => {
      const para = byId.get(Number(s.index));
      if (!para) return;
      applied++;
      if (s.action === 'drop') {
        dropped.add(para.id);
        return;
      }
      if (s.type) {
        // 类型要收敛到阅读器自己的词汇：模型给的 figure / table（图内、表内文字）
        // 必须落到 figure-label，否则它们照旧会被送进翻译队列。
        const nt = normalizeVisionType(s.type);
        if (nt && para.type !== nt) {
          para.type = nt;
          para.visionType = nt;
          changed++;
        }
      }
      // 公式的 LaTeX（模型看图写的）——卡片里直接渲染成公式，不再显示 "Y ̂ t" 这种残渣
      if (s.latex) {
        para.visionLatex = s.latex;
        changed++;
      }
      if (Array.isArray(s.splitAt) && s.splitAt.length) para.visionSplitAt = s.splitAt;
      if (s.why) para.visionWhy = s.why;
      para.visionAction = s.action || 'keep';
    });

    // 顺序：模型给了 order 就按它排；没给的保持原相对位置（稳定排序）
    const ordered = result.segments
      .filter(s => Number.isFinite(Number(s.order)))
      .sort((a, b) => Number(a.order) - Number(b.order))
      .map(s => Number(s.index));
    if (ordered.length > 1) {
      const pos = new Map(ordered.map((id, i) => [id, i]));
      const before = (currentParagraphs || []).map(p => p.id).join(',');
      currentParagraphs.sort((a, b) => {
        const pa = pos.has(a.id) ? pos.get(a.id) : Number.MAX_SAFE_INTEGER;
        const pb = pos.has(b.id) ? pos.get(b.id) : Number.MAX_SAFE_INTEGER;
        return pa - pb;
      });
      if ((currentParagraphs || []).map(p => p.id).join(',') !== before) changed++;
    }

    // 丢弃：标成 noise —— 卡片、翻译队列、导出都会跳过它（像图表标签那样）
    dropped.forEach(id => {
      const para = byId.get(id);
      if (para && para.type !== 'noise') {
        para.type = 'noise';
        changed++;
      }
    });

    try {
      renderTranslationCards(pageNum, currentParagraphs);
      renderNotesList();
    } catch (e) {
      console.warn('[Viewer] 应用视觉结果后重绘失败:', e);
    }
    // 缓存到论文数据（同一页只花一次钱），由宿主持久化
    cacheVisionStructure(pageNum, result);
    return { changed, applied };
  }

  /** 克隆一份段落（视觉手术永远在本地原件上重放，所以每次都要一份互不污染的副本） */
  function cloneParagraphs(list) {
    return (list || []).map(p =>
      Object.assign({}, p, {
        charMap: (p.charMap || []).slice(),
        rawSpans: (p.rawSpans || []).slice(),
        sentencesEn: (p.sentencesEn || []).map(s => Object.assign({}, s)),
        sentenceTranslations: (p.sentenceTranslations || []).slice(),
        chartMeta: p.chartMeta
          ? Object.assign({}, p.chartMeta, {
              figureLabels: Array.isArray(p.chartMeta.figureLabels) ? p.chartMeta.figureLabels.slice() : undefined,
              cropRect: p.chartMeta.cropRect ? Object.assign({}, p.chartMeta.cropRect) : undefined
            })
          : undefined
      })
    );
  }

  /**
   * 视觉手术要作用的"原件"：**永远是本地代码切出来的那一份**，绝不是"已经手术过的当前结果"。
   * 这样翻页回来、缩放重渲染、手动点「视觉重排」都是幂等的 —— 同一份判断重放多少次结果都一样。
   */
  function visionBaseParagraphs() {
    if (localParagraphsPage === currentPage && localParagraphsSnapshot && localParagraphsSnapshot.length) {
      return localParagraphsSnapshot;
    }
    return currentParagraphs || [];
  }

  /**
   * 视觉缓存能不能直接用？
   * ① 协议版本必须 ≥2（v1 的回包里没有 parts/group/inline，套用只会得到"类型改了但没真的合并拆分"）；
   * ② **不能是"用另一个视觉模型判出来的"**：模型换了就重新问一次，这也是移除
   *    「视觉重排」按钮之后，用户唯一的"重判本页"手段（换模型即可）。
   *    新缓存记 `requested`（请求时配置的模型名）；老缓存没有这个字段，
   *    就退化成比较"实际服务的模型"——两者相同就不重问，避免升级后凭空多花钱。
   *
   * 历史遗留的 `disabled` 标记**一律忽略**：那是早期"本页别再自动套用"那个开关写下的，
   * 现在视觉重排是默认行为，不该有哪一页被永久排除在外。
   */
  function isUsableVisionCache(entry) {
    if (!entry) return false;
    if (!Array.isArray(entry.segments) || entry.segments.length === 0) return false;
    // 注意写成"不满足才拒"：v1 老缓存没有 version 字段，Number(undefined) 是 NaN，
    // 用 `NaN < 2` 判会漏过去（实测被冒烟测试抓到过一次）。
    if (!(Number(entry.version) >= 2)) return false;
    if (!configuredVisionModel) return true; // 没配具体模型名（沿用问答模型）→ 无从比较，照用
    if (entry.requested !== undefined) return entry.requested === configuredVisionModel;
    return !entry.model || entry.model === configuredVisionModel;
  }

  /** 把视觉结果写进论文数据（同一页只花一次钱），由宿主持久化 */
  function cacheVisionStructure(pageNum, result) {
    try {
      paperData.visionStructure = paperData.visionStructure || {};
      paperData.visionStructure[String(pageNum)] = {
        version: Number(result && result.version) || 2,
        model: (result && result.model) || '',
        // 记下"这次是拿哪个视觉模型判的"：换了模型，这页缓存就作废重判（见 isUsableVisionCache）
        requested: configuredVisionModel || '',
        at: Date.now(),
        columns: result && result.columns,
        fixes: (result && result.fixes) || '',
        segments: (result && result.segments) || []
      };
      vscode.postMessage({
        type: 'syncVisionStructure',
        page: pageNum,
        structure: paperData.visionStructure[String(pageNum)]
      });
    } catch (e) {
      /* 缓存失败不影响本次校正 */
    }
  }

  /** 改动摘要（卡片区那行提示用） */
  function summarizeVisionStats(stats) {
    const bits = [];
    if (stats.split) bits.push(`拆分 ${stats.split} 处`);
    if (stats.merged) bits.push(`合并 ${stats.merged} 处`);
    if (stats.typeChanged) bits.push(`改类型 ${stats.typeChanged} 处`);
    if (stats.dropped) bits.push(`丢弃 ${stats.dropped} 段`);
    if (bits.length === 0 && stats.orderChanged) bits.push('调整了阅读顺序');
    if (stats.anchorMissed) bits.push(`${stats.anchorMissed} 处拆分点没定位到`);
    return bits.length ? bits.join(' / ') : '无需改动';
  }

  /**
   * 应用视觉判断（**手术版**，设置 academicReader.visionSurgery 默认开）：
   * 真的按模型的判断合并/拆分，再改类型/顺序/丢弃，然后重绘卡片并缓存结果。
   */
  function applyVisionStructure(pageNum, result) {
    if (!result || !Array.isArray(result.segments)) return { changed: 0, applied: 0, stats: null, summary: '' };
    const list = cloneParagraphs(visionBaseParagraphs());
    if (list.length === 0) return { changed: 0, applied: 0, stats: null, summary: '' };

    const stats = visionSurgery(list, result);

    // 拆分时从原段继承过来的逐句译文要写进缓存：否则缩放/翻页重渲染后按新指纹查不到，
    // 这些片段会被重新翻译一遍（白花钱，而且用户会觉得"译文自己没了"）。
    list.forEach(p => {
      if (!p || !p.translation) return;
      try {
        const key = getParaCacheKey(pageNum, p);
        paperData.translations = paperData.translations || {};
        paperData.translations[key] = p.translation;
        if (Array.isArray(p.sentenceTranslations) && p.sentenceTranslations.length) {
          paperData.sentenceTranslations = paperData.sentenceTranslations || {};
          paperData.sentenceTranslations[key] = p.sentenceTranslations;
        }
      } catch (e) {
        /* 写缓存失败不影响本次手术 */
      }
    });

    currentParagraphs = list;
    try {
      renderTranslationCards(pageNum, currentParagraphs);
      renderNotesList();
    } catch (e) {
      console.warn('[Viewer] 视觉手术后重绘失败:', e);
    }
    cacheVisionStructure(pageNum, result);
    // 归档快照要跟着改，否则导出的「全文双语精读稿」里还是旧的分段
    try {
      archivePageParagraphs(pageNum, currentParagraphs);
    } catch (e) {
      /* 归档失败只影响导出 */
    }

    const changed = stats.typeChanged + stats.merged + stats.split + stats.dropped + stats.orderChanged;
    return { applied: stats.applied, changed, stats, summary: summarizeVisionStats(stats) };
  }

  /**
   * 生成全文双语精读稿。
   *
   * 与旧版"导出笔记"的根本区别：旧版只把 annotations 按页罗列，没批注就是空文件；
   * 这里以**你读过的每一页的段落**为骨架，把原文、译文、我的批注、AI 答疑
   * 交织在同一段之下，导出的是一份能直接读、能归档、能给别人的文稿。
   */
  /**
   * 导出用：把行内公式替换表应用到文本上，产出带 `$...$` 的 Markdown。
   *
   * 与界面显示（renderEnTextHtml）用**同一套定位逻辑**（locateAnchorRange 取真实命中区间），
   * 这样"界面上看到的公式"与"导出笔记里的公式"一致；定位不到就不动原文（绝不乱切）。
   * 导出里只用 `$...$`，不用 KaTeX：精读稿是给 Obsidian / Typora 这类工具读的。
   */
  function applyInlineMathToMarkdown(text, inline) {
    let out = String(text == null ? '' : text);
    (Array.isArray(inline) ? inline : []).forEach(item => {
      const find = String((item && item.find) || '').trim();
      const latex = String((item && item.latex) || '').trim();
      if (!find || !latex) return;
      const r = locateAnchorRange(out, find, 0);
      if (!r) return;
      out = out.slice(0, r.start) + `$${latex}$` + out.slice(r.end);
    });
    return out;
  }

  function buildReadingDocMarkdown() {
    const paperTitle = ((dom.paperTitle && dom.paperTitle.textContent) || '未命名文献').trim();
    const baseName = paperTitle.replace(/\.pdf$/i, '');
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const timeOf = t => {
      const d = new Date(t || Date.now());
      return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(
        d.getHours()
      ).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };

    const annotations = Array.isArray(paperData.annotations) ? paperData.annotations : [];
    const aiQa = Array.isArray(paperData.aiQa) ? paperData.aiQa : [];

    // 收录范围 = 翻阅过的页 ∪ 有批注/答疑的页（有后者但没译文时也要出，那是用户自己的东西）
    const pages = new Set([...pageParaArchive.keys()]);
    annotations.forEach(a => pages.add(a.page));
    aiQa.forEach(q => pages.add(q.page));
    const pageList = [...pages].filter(n => Number.isFinite(n)).sort((a, b) => a - b);

    const totalPagesText = Number.isFinite(totalPages) && totalPages > 0 ? `共 ${totalPages} 页` : '';
    const engineText = currentEngineTag ? `翻译引擎 ${currentEngineTag}` : '';

    let md = '---\n';
    md += `title: "${baseName}"\n`;
    md += `source: ${paperTitle}\n`;
    md += `generated: ${stamp}\n`;
    if (engineText) md += `engine: ${currentEngineTag}\n`;
    md += `pages: ${formatPageRanges(pageList)}${totalPagesText ? ` / ${totalPagesText}` : ''}\n`;
    md += `annotations: ${annotations.length}\n`;
    md += `ai_qa: ${aiQa.length}\n`;
    /*
     * Zotero 认领到的规范著录信息写进 frontmatter。
     * 为什么值得单独一段：导出稿本来只有 PDF 文件名（`Yang 等 - Associating….pdf`），
     * 拿去做文献管理还要手工补条目；Zotero 侧的标题/作者/年份/会议名/DOI 是用户已经整理过的那份。
     */
    if (zoteroInfo && zoteroInfo.meta) {
      const zm = zoteroInfo.meta;
      if (zm.title) md += `zotero_title: "${String(zm.title).replace(/"/g, "'")}"\n`;
      if (zm.creators) md += `zotero_authors: "${String(zm.creators).replace(/"/g, "'")}"\n`;
      if (zm.year) md += `zotero_year: ${zm.year}\n`;
      if (zm.venue) md += `zotero_venue: "${String(zm.venue).replace(/"/g, "'")}"\n`;
      if (zm.doi) md += `zotero_doi: ${zm.doi}\n`;
      md += `zotero_item: ${zoteroInfo.key}\n`;
    }
    md += '---\n\n';

    md += `# ${baseName} · 双语精读稿\n\n`;
    md += `> 由「文献对照翻译阅读器」导出 · ${stamp}\n`;
    if (zoteroInfo && zoteroInfo.meta && (zoteroInfo.meta.summary || zoteroInfo.meta.title)) {
      md += `> Zotero：${[zoteroInfo.meta.title, zoteroInfo.meta.summary].filter(Boolean).join(' · ')}${
        zoteroInfo.meta.doi ? ` · DOI ${zoteroInfo.meta.doi}` : ''
      }\n`;
    }
    md += `> 收录第 ${formatPageRanges(pageList)} 页${totalPagesText ? `（${totalPagesText}）` : ''}`;
    md += ` · 批注 ${annotations.length} 条 · AI 答疑 ${aiQa.length} 条`;
    md += engineText ? ` · ${engineText}\n` : '\n';
    md += `>\n> 未翻阅的页面不会自动翻译，因此不在本文档中；翻译与批注都会自动保存，下次继续读同一篇即可补齐。\n\n`;

    if (pageList.length === 0) {
      md += `*这份文稿还什么都没有：请先在左侧翻几页，让插件解析并翻译段落，再回来导出。*\n`;
      return md;
    }

    // 目录
    md += `## 目录\n\n`;
    pageList.forEach(p => {
      const paraCount = (pageParaArchive.get(p) || []).filter(x => x.type !== 'figure-label' && x.type !== 'noise').length;
      const notes = annotations.filter(a => a.page === p).length;
      const qas = aiQa.filter(q => q.page === p).length;
      const bits = [`${paraCount} 段`, notes ? `${notes} 批注` : '', qas ? `${qas} 答疑` : ''].filter(Boolean);
      md += `- [第 ${p} 页](#第-${p}-页) —— ${bits.join(' · ')}\n`;
    });
    md += `\n---\n\n`;

    /** 已挂到某个段落上的批注 / 答疑，避免重复输出 */
    const usedAnnotIds = new Set();
    const usedQaIds = new Set();

    pageList.forEach(pageNum => {
      const paras = (pageParaArchive.get(pageNum) || []).filter(p => p.type !== 'figure-label' && p.type !== 'noise');
      const pageAnnotations = annotations.filter(a => a.page === pageNum);
      const pageQa = aiQa.filter(q => q.page === pageNum);

      md += `## 第 ${pageNum} 页\n\n`;

      if (paras.length === 0) {
        md += `*（这一页没有留存段落：可能是只标了批注，或本页内容为图表）*\n\n`;
      }

      let ordinal = 0;
      paras.forEach(para => {
        const sourceText = (para.cleanText || '').trim();
        if (!sourceText) return;
        const translation = resolveArchivedTranslation(pageNum, para);
        const sentences = resolveArchivedSentences(pageNum, para);
        const label = PARA_TYPE_LABEL[para.type] || '';

        if (para.type === 'title') {
          md += `### ${sourceText}\n\n`;
        } else if (para.type === 'heading') {
          md += `### ${sourceText}\n\n`;
        } else {
          ordinal++;
          md += `#### ${label ? `${label} · ` : ''}¶${ordinal}\n\n`;
        }

        // 原文 / 译文：对齐时逐句成行（方便逐句精读对照），否则整段
        const enLines = para.sentencesEn && para.sentencesEn.length ? para.sentencesEn.map(s => s.text) : [sourceText];
        /*
         * 公式段落：导出**规范 LaTeX**，而不是字符层残渣。
         *
         * 【为什么必须改】精读稿是要拿回 Obsidian / Typora 里长期读的，而字符层抽出来的公式是残渣
         * （真实例子：`AttLT (X l, X l, Y) = AttID (X | W l, …)`——上标全丢、`^` 变成 `|`）。
         * 现在把规范式写成 `$$...$$`（Obsidian 直接排版），残渣降级成一行小字备查。
         *
         * 【1.4.0 起：本地数学层优先】`para.localMath` 是按 PDF 字体族与几何位置**确定性**抽出来的
         * 行内公式（不依赖模型），所以行内公式先用它；覆盖不到的地方才回落到视觉替换表。
         * 顺序不能反：本地是"从 PDF 字符与位置精确还原"，视觉只是"看图转写"。
         */
        const modelLatex = String(para.modelLatex || '').trim();
        const visionLatex = String(para.visionLatex || '').trim();
        /*
         * 【优先级：本地模型 > 本地数学层 > 视觉替换表】
         *
         * 本地模型（modelLatex）排第一，不是因为"模型更聪明"，而是因为它是**唯一有硬校验**的那条：
         * 它的输入是这一小块裁图，输出要和 PDF 文本层的字符做多重集比对，对不上就丢弃
         * （见 verifyLatexAgainstText）。没通过校验的压根不会出现在 para 上。
         * 而本地数学层是逐字符拼的，结构（分式/根号）永远拼不对；视觉表是整页顺手转写，无校验。
         */
        const canonLatex = modelLatex || visionLatex;
        const visionInline = Array.isArray(para.visionInline) ? para.visionInline : [];
        const modelInline = Array.isArray(para.modelInline) ? para.modelInline : [];
        const localMath = Array.isArray(para.localMath) ? para.localMath : [];
        const inlineTokens = Array.isArray(para.inlineMathTokens) ? para.inlineMathTokens : [];
        const v2Doc = getV2();
        const restoreZhMd = s => {
          const raw = String(s == null ? '' : s);
          if (v2Doc && inlineTokens.length > 0 && typeof v2Doc.restorePlaceholdersToMarkdownLatex === 'function') {
            return v2Doc.restorePlaceholdersToMarkdownLatex(raw, inlineTokens);
          }
          return raw;
        };
        const inlineMd = t => {
          const s0 = String(t == null ? '' : t);
          if (inlineTokens.length > 0) {
            const withTokens = applyInlineMathToMarkdown(
              s0,
              inlineTokens.map(tok => ({ find: tok.rawText, latex: tok.latex }))
            );
            if (withTokens !== s0) return withTokens;
          }
          if (modelInline.length) {
            const withModel = applyInlineMathToMarkdown(s0, modelInline.map(x => ({ find: x.text, latex: x.latex })));
            if (withModel !== s0) return withModel;
          }
          if (localMath.length) {
            const withLocal = applyInlineMathToMarkdown(s0, localMath.map(x => ({ find: x.text, latex: x.latex })));
            if (withLocal !== s0) return withLocal;
          }
          return visionInline.length ? applyInlineMathToMarkdown(s0, visionInline) : s0;
        };
        if (para.chartAbsorbed || isAbsorbedChartPara(para)) {
          return;
        }
        const chartExText = String(para.chartExplanation || '').trim();
        const chartLbl = String(para.chartLabel || (para.chartMeta && para.chartMeta.label) || '').trim();
        const tableMd = String(para.tableMarkdown || '').trim();
        if (chartExText) {
          md += `**图表解读${chartLbl ? `（${chartLbl}）` : ''}**\n\n${chartExText}\n\n`;
          if (sourceText) {
            md += `<details><summary>原图注/表注</summary>\n\n${mdQuote(sourceText)}\n\n</details>\n\n`;
          }
        } else if (para.type === 'table' && tableMd) {
          md += `**表格（结构化提取）**\n\n${tableMd}\n\n`;
        } else if (para.algorithm) {
          md += `**算法伪代码**\n\n\`\`\`text\n${sourceText}\n\`\`\`\n\n`;
        } else if (para.type === 'formula' && canonLatex) {
          const src = modelLatex ? '本地模型识别，已通过与文本层的字符守恒校验' : '由 PDF 字体与位置精确抽取';
          md += `**公式（${src}，可直接渲染）**\n\n$$\n${canonLatex}\n$$\n\n`;
          md += `<sub>公式不翻译；下面是字符层抽取结果（可能有误，仅备查）：${escapeHtml(sourceText)}</sub>\n\n`;
        } else if (para.type === 'title' || para.type === 'heading') {
          if (translation) md += `${mdQuote(restoreZhMd(translation))}\n\n`;
        } else {
          md += `**原文**\n\n${mdQuoteLines(enLines.map(inlineMd))}\n\n`;
          if (translation) {
            const zhLines = (sentences && sentences.length === enLines.length ? sentences : [translation]).map(restoreZhMd);
            md += `**译文**\n\n${mdQuoteLines(zhLines)}\n\n`;
          } else {
            // 公式/表格/符号段落本来就没有可翻译的文字，别说成"尚未翻译"（会被当成失败）
            md +=
              para.type === 'formula' || para.type === 'table'
                ? `**译文**\n\n*（${para.type === 'table' ? '表格' : '公式/符号'}段落，无需翻译）*\n\n`
                : `**译文**\n\n*（本段尚未翻译）*\n\n`;
          }
        }

        // 挂在这一段上的批注
        pageAnnotations
          .filter(a => a.paraIndex !== undefined && a.paraIndex === para.id)
          .forEach(a => {
            usedAnnotIds.add(a.id);
            md += `**📌 我的批注 · ${ANNOT_COLOR_LABEL[a.color] || '📌 高亮'} · ${timeOf(a.timestamp)}**\n\n`;
            if (a.note && a.note.trim()) {
              md += `${a.note.trim()}\n\n`;
            } else {
              md += `*（只有高亮，没有写批注）*\n\n`;
            }
          });

        // 挂在这一段上的 AI 答疑
        pageQa
          .filter(q => q.selectedText && sourceText.includes(q.selectedText.slice(0, 40)))
          .forEach(q => {
            usedQaIds.add(q.id);
            md += `**🤖 AI 答疑 · ${timeOf(q.at)}${q.model ? ` · ${q.model}` : ''}**\n\n`;
            md += `**问**：${q.question}\n\n`;
            md += `**答**：\n\n${q.answer}\n\n`;
          });
      });

      // 没挂上段落的批注 / 答疑（跨页、整页心得、手动改过段落切分等）
      const orphans = pageAnnotations.filter(a => !usedAnnotIds.has(a.id));
      const orphanQa = pageQa.filter(q => !usedQaIds.has(q.id));
      if (orphans.length || orphanQa.length) {
        md += `### 本页其它记录\n\n`;
        orphans.forEach(a => {
          usedAnnotIds.add(a.id);
          md += `**📌 我的批注 · ${ANNOT_COLOR_LABEL[a.color] || '📌 高亮'} · ${timeOf(a.timestamp)}**\n\n`;
          md += `> ${String(a.text || '').replace(/\n/g, '\n> ')}\n\n`;
          if (a.note && a.note.trim()) md += `${a.note.trim()}\n\n`;
        });
        orphanQa.forEach(q => {
          usedQaIds.add(q.id);
          md += `**🤖 AI 答疑 · ${timeOf(q.at)}${q.model ? ` · ${q.model}` : ''}**\n\n`;
          if (q.selectedText) md += `> 针对：${q.selectedText.replace(/\n/g, ' ').slice(0, 200)}\n\n`;
          md += `**问**：${q.question}\n\n`;
          md += `**答**：\n\n${q.answer}\n\n`;
        });
      }

      md += `---\n\n`;
    });

    return md;
  }

  /**
   * 图表内部标签（流程框、坐标轴、图例里的文字）：**默认折叠**，只留一行可展开的摘要。
   *
   * 【为什么要折叠】这些文字是图的一部分，不是可读正文：实测 AOT 第 2 页那段
   * `Reference Prediction Reference Separation 4 x Post -ensemble …` 是流程图框内文字，
   * 被拼成一段 357 字的"正文"，平铺在译文栏里会淹没真正的正文。
   * 【为什么保留可展开】读者有时就是想看图里写了什么（比如对照图例），直接删掉会变成"内容不见了"。
   */
  function renderFigureLabelNoticeHtml(para) {
    const text = (para && para.cleanText) || '';
    const chars = text.replace(/\s+/g, ' ').trim().length;
    const pid = para ? para.id : 0;
    const kind = para && para.algorithm ? '算法伪代码' : '图表内部标签';
    return `
      <div class="trans-skip-note figlabel-head" data-figlabel-head="${pid}">
        ${kind}，未翻译（${chars} 字）
        <button type="button" class="figlabel-toggle" data-figlabel-toggle="${pid}" aria-expanded="false">展开</button>
      </div>
      <div class="sentence-pair-row figlabel-body" data-figlabel-body="${pid}" style="display:none" title="点击在左侧 PDF 中高亮">
        <div class="sent-num">·</div>
        <div class="sent-content">
          <div class="sent-en">${renderParaEnHtml(text, para)}</div>
        </div>
      </div>`;
  }

  /**
   * 折叠/展开图表内部标签。
   *
   * 用**事件委托**挂在译文容器上，而不是给每个按钮单独 bind：
   *   ① 卡片会被反复重绘（翻页、重译、缩放后重建），单独 bind 的监听器会随 DOM 一起丢；
   *   ② 一页可能有十几个标签段，逐个 bind 是没必要的开销。
   * 这也是本仓库既有的做法（见译文容器上的其它委托监听）。
   */
  function toggleFigureLabel(btn) {
    if (!btn) return;
    const pid = btn.getAttribute('data-figlabel-toggle');
    const body = document.querySelector(`.figlabel-body[data-figlabel-body="${pid}"]`);
    if (!body) return;
    const hidden = body.style.display === 'none' || !body.style.display;
    body.style.display = hidden ? '' : 'none';
    btn.textContent = hidden ? '收起' : '展开';
    btn.setAttribute('aria-expanded', hidden ? 'true' : 'false');
  }

  /**
   * 公式卡片的正文：把视觉模型看图转写出来的 LaTeX 渲染成真正的公式。
   *
   * 为什么不直接渲染段落原文：PDF 文本层抽出来的公式是 "L cycle,t = L (Y ̂ t, Y t)" 这种残渣，
   * 上下标全丢、希腊字母变普通字符，KaTeX 也无从渲染。图像是唯一可靠的来源，
   * 所以让视觉模型把公式**转写成 LaTeX**（见 translator.segmentPageWithVision 的提示词）。
   */
  /* ============ 公式卡片：按 PDF 版式裁图（"取样"，而不是"重建"） ============
   *
   * 为什么不再只靠 KaTeX：`√` 的被开方数到哪结束、`tr` 是上标还是正文，
   * 这类**结构信息**逐字符查表拿不到（本轮实测：本地把式(2)渲染成
   * `sof tmax (√)`，根号下面是空的，而页面上印的是 `softmax(QK^tr/√C)`）。
   * 版面里本来就有答案 —— 把那一块按 PDF 坐标裁下来当图片显示即可。
   *
   * 为什么只用 span 的 style 而不用 getBoundingClientRect：
   * pdf.js 给每个 span 的 left/top/width/height 是**相对页面左上角的 CSS px**
   * （已经乘过 currentScale），除以 currentScale 就是 PDF 点坐标。这样卡片即使
   * 在隐藏容器里（display:none）也算得准，不依赖布局。
   */

  /**
   * 一段里有多少条行内公式。`localMath` 是 commitParagraph 逐条记下来的，
   * 比在 HTML 里数 `$` 可靠（正文里本来就没有 `$`）。
   */
  function mathRunCount(para) {
    return (para && Array.isArray(para.localMath) && para.localMath.length) || 0;
  }
  /**
   * ≥4 处行内公式就算"数学很密"。
   * 实测 Xu 2020 第 4 页：第 3 段 21 处、第 7 段 11 处、第 1 段 8 处；
   * 而普通正文段 0~2 处（KaTeX 那条路对它们是够用的）。
   */
  const MATH_HEAVY_RUNS = 4;
  /**
   * 只有**结构型**公式才值得把整段原文换成版面裁图。
   *
   * 反例（Xu 2020 p4 的 `Where td0 and td1 ...` 段）：11 处"行内公式"其实全是
   * `td_0`、`td_1`、`0 < td_1 < td_0` 这种简单上下标，KaTeX 排得很好；
   * 旧逻辑只看"公式条数 ≥4"，就把整段换成一张大图，结果图上只有一行
   * `td_0 and td_1`（段落 span 还混进了图的括号），又大又空——用户说的"好丑"。
   */
  const MATH_STRUCT_RE = /\\(?:frac|sqrt|sum|prod|int|iint|oint|hat|widehat|widetilde|overline|underline|overbrace|underbrace|overset|underset|begin|end|matrix|array|left|right|binom|partial|nabla)\b/;
  function hasStructuralLocalMath(para) {
    return ((para && para.localMath) || []).some(m => MATH_STRUCT_RE.test(String((m && m.latex) || '')));
  }

  /**
   * 把若干 span 的 CSS px 盒子并成**PDF 点**坐标的裁图矩形。
   * 纯函数（不碰 DOM），回归测试直接喂假数据，见 scratch/math_layer_test.js。
   */
  function formulaCropPdfRect(spanBoxes, scale, padX, padY, pageW, pageH) {
    const s = Number(scale) > 0 ? Number(scale) : 1;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const b of spanBoxes || []) {
      if (!b) continue;
      const l = Number(b.left);
      const t = Number(b.top);
      const w = Number(b.width);
      const h = Number(b.height);
      if (![l, t, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
      if (l < x0) x0 = l;
      if (t < y0) y0 = t;
      if (l + w > x1) x1 = l + w;
      if (t + h > y1) y1 = t + h;
    }
    if (!Number.isFinite(x0) || !Number.isFinite(x1) || x1 <= x0 || y1 <= y0) return null;
    // 留白：公式的下标/根号常常探出字形盒；给 2pt 上下、3pt 左右
    let r = { x0: x0 / s - padX, y0: y0 / s - padY, x1: x1 / s + padX, y1: y1 / s + padY };
    if (Number.isFinite(pageW)) {
      r.x0 = Math.max(0, r.x0);
      r.x1 = Math.min(pageW, r.x1);
    }
    if (Number.isFinite(pageH)) {
      r.y0 = Math.max(0, r.y0);
      r.y1 = Math.min(pageH, r.y1);
    }
    if (r.x1 - r.x0 < 2 || r.y1 - r.y0 < 2) return null;
    return r;
  }

  /**
   * 用**数学 run 的几何框**求公式裁图矩形。
   *
   * 【为什么不能再只用段落 span】PDF 文本层的内容顺序不等于阅读顺序：
   * 一条式子常被拆到好几个段落里（实测 Xu 2020 p4 式(5) 被拆成 6 段），
   * 拿其中一个段落的 span 并集去裁，只能裁到半条式子——用户看到的就是
   * “公式图右边被切掉一截 + 下面一串字符层残渣”。
   *
   * 数学 run 由 buildPageMathModel 按**字形几何**分组，box 就是每个字形簇的真实位置。
   * 这里以段落自己的数学 run 为种子，把**同一基线/紧邻的 run** 连成一个整体，
   * 再取并集。阈值刻意取得保守：
   *   · 行内公式：纵向 4.5pt（相邻两行公式的间隙实测约 7pt，不会被并进来）；
   *   · 整段公式：纵向 11pt（式(5) 的三行之间约 8pt，可以并成一条，
   *     而它和下面的 “where L is …” 相距 18pt，不会越界）。
   * 返回 null 时调用方退回原来的 span 并集，行为不会比现在更差。
   */
  function formulaCropRectFromMathRuns(para, runs, pageW, pageH, opts) {
    const o = opts || {};
    const isBlock = o.block === true || !!(para && para.type === 'formula');
    const maxGapX = isBlock ? 24 : 18;
    /*
     * 行内公式用"纵向中心差"而不是 bbox 的垂直间隙：上下标会让相邻两条式子的
     * bbox **重叠**（距离残差与检测残差实测重叠 4pt），按 bbox 间隙会被判成同一簇。
     * 中心差则稳定：同一条式子的 run 中心差 ≤12pt，相邻两条式子通常 ≥18pt。
     */
    const maxCenterDy = 12;
    /*
     * 整段公式改用"垂直间隙 + 这一行有没有正文"两条判据：
     * 式(5) 三行之间隔着大号 ∑/括号，中心差能到 30~40pt，用中心差会只裁到一行；
     * 而下面的 `where L is …` 与式(5) 只隔 8pt，单靠间隙又会把它并进来。
     * 真正的分界是：`where` 那一行**夹着正文**。所以候选 run 的同一行上只要
     * 有连续英文单词（且不是数学字体），就不许并进整段公式。
     */
    const maxGapY = 16;
    const allSpans = Array.isArray(o.allSpans) ? o.allSpans : [];

    const runIdOf = sp => {
      const mi = sp && sp._mathInfo;
      return mi && mi.math && Number.isFinite(mi.runId) ? Number(mi.runId) : null;
    };
    /*
     * 只拿**这段文字里最先出现的那条数学 run** 当种子，不能把整段里所有数学 run 全并起来：
     * 一个 body 段可能同时含"距离残差"和"检测残差"两条式子（Xu 2020 p4 的 where 段就是），
     * 全并起来会把两条式子裁进同一张图，等于从一个错误换成另一个错误。
     * charMap 是 cleanText 的逐字符映射，按它的顺序找到的第一条 run 就是这张卡片正文
     * 开头那条式子；再从它出发按几何邻近扩张，得到完整的一条。
     */
    let seedId = null;
    for (const c of (para && para.charMap) || []) {
      const id = runIdOf(c && c.span);
      if (id !== null) { seedId = id; break; }
    }
    if (seedId === null) {
      for (const sp of (para && para.rawSpans) || []) {
        const id = runIdOf(sp);
        if (id !== null) { seedId = id; break; }
      }
    }
    if (seedId === null) {
      // 拆分/合并后的段落 rawSpans 可能只覆盖一部分；segments 里的 math span 是最后一条线索
      for (const s of (para && para.segments) || []) {
        if (!s || s.kind !== 'math') continue;
        for (const sp of s.spans || []) {
          const id = runIdOf(sp);
          if (id !== null) { seedId = id; break; }
        }
        if (seedId !== null) break;
      }
    }
    if (seedId === null) return null;

    const byId = new Map();
    (runs || []).forEach((r, i) => byId.set(Number.isFinite(r && r.id) ? Number(r.id) : i, r));
    if (!byId.has(seedId)) return null;
    const picked = new Set([seedId]);

    const boxOf = r => {
      const b = r && r.box;
      if (!b) return null;
      const v = [b.minX, b.maxX, b.minY, b.maxY].map(Number);
      if (!v.every(Number.isFinite)) return null;
      return { x0: Math.min(v[0], v[1]), x1: Math.max(v[0], v[1]), y0: Math.min(v[2], v[3]), y1: Math.max(v[2], v[3]) };
    };
    const unionOf = (a, b) => ({
      x0: Math.min(a.x0, b.x0),
      x1: Math.max(a.x1, b.x1),
      y0: Math.min(a.y0, b.y0),
      y1: Math.max(a.y1, b.y1)
    });
    const gap = (a, b) => ({
      x: Math.max(0, Math.max(a.x0 - b.x1, b.x0 - a.x1)),
      y: Math.max(0, Math.max(a.y0 - b.y1, b.y0 - a.y1)),
      centerDy: Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2)
    });
    /*
     * 这个 run 所在的那一行有没有正文？
     * 只看**横向相邻**的 span（同一栏），并要求含连续英文单词；公式里的
     * `min`/`where` 若是数学字体会被 _mathInfo.math 排掉。
     */
    const proseOnLine = b => {
      if (allSpans.length === 0) return false;
      const cy = (b.y0 + b.y1) / 2;
      const half = Math.max(3, (b.y1 - b.y0) / 2 + 1.5);
      return allSpans.some(sp => {
        if (!sp || (sp._mathInfo && sp._mathInfo.math)) return false;
        const y = Number(sp._pdfY);
        const x = Number(sp._pdfX);
        const w = Number(sp._pdfW);
        if (![y, x, w].every(Number.isFinite)) return false;
        if (Math.abs(y - cy) > half) return false;
        const gx = Math.max(0, Math.max(x - b.x1, b.x0 - (x + w)));
        if (gx > 60) return false; // 另一栏/页面另一侧不算
        return /[A-Za-z]{2,}/.test(String(sp.textContent || ''));
      });
    };

    let bbox = null;
    picked.forEach(id => {
      const b = boxOf(byId.get(id));
      if (b) bbox = bbox ? unionOf(bbox, b) : b;
    });
    if (!bbox) return null;
    const seedBox = { ...bbox };

    // 反复吸收紧邻的 run，直到不再变大（一条式子的上下标/分式会分散在很多 run 里）
    let grew = true;
    while (grew) {
      grew = false;
      for (const [id, r] of byId) {
        if (picked.has(id)) continue;
        const b = boxOf(r);
        if (!b) continue;
        const g = gap(bbox, b);
        if (g.x > maxGapX) continue;
        if (isBlock) {
          if (g.y > maxGapY) continue;
          // 和种子 run 同一行的一定属于这条式子；正文判断只用于**跨行**扩张
          if (gap(seedBox, b).centerDy > 12 && proseOnLine(b)) continue;
        } else if (g.centerDy > maxCenterDy) {
          continue;
        }
        picked.add(id);
        bbox = unionOf(bbox, b);
        grew = true;
      }
    }

    /*
     * 坐标翻转：run.box 用的是 pdf.js 的 PDF 坐标（原点左下、y 向上），
     * 而 formulaCropPdfRect / canvas.drawImage 用的是**原点左上**的裁图像素坐标。
     * 不翻转会把公式上下搬十几到几十 pt，裁到相邻行——这是最容易静默错的一步。
     */
    const top = Number.isFinite(pageH) ? pageH - bbox.y1 : bbox.y1;
    const bottom = Number.isFinite(pageH) ? pageH - bbox.y0 : bbox.y0;
    // 留白：左右 3pt、上下 8pt（上下标/大括号的墨迹常探出 run 的字体盒，2pt 会切头切脚）
    let r = { x0: bbox.x0 - 3, x1: bbox.x1 + 3, y0: top - 8, y1: bottom + 8 };
    if (Number.isFinite(pageW)) {
      r.x0 = Math.max(0, r.x0);
      r.x1 = Math.min(pageW, r.x1);
    }
    if (Number.isFinite(pageH)) {
      r.y0 = Math.max(0, r.y0);
      r.y1 = Math.min(pageH, r.y1);
    }
    /*
     * 顶部再修一刀：run.box 的 maxY 是**字体行高**（baseline + 整个 em），
     * 比字形墨迹高，实测会把公式上面那行正文（`is the set of all VIO …`）带进裁图。
     * 这里只找"基线在公式主基线上方、且与公式横向相邻"的正文 span，把裁图顶边压到
     * 它的行底之下。公式自己的上标是数学字体，不会被当成正文。
     */
    if (allSpans.length && Number.isFinite(pageH)) {
      let proseBottom = -Infinity;
      for (const sp of allSpans) {
        if (!sp || (sp._mathInfo && sp._mathInfo.math)) continue;
        const y = Number(sp._pdfY);
        const x = Number(sp._pdfX);
        const w = Number(sp._pdfW);
        if (![y, x, w].every(Number.isFinite)) continue;
        if (y <= bbox.y0 + 2) continue; // 只看公式主基线上方的行
        // 必须和公式**横向重叠**：只隔着一条栏间距的左栏正文也可能落在 30pt 内，
        // 用它来压顶边会把公式裁得只剩一条线（实测 Xu p4 左栏 `certain threshold`）。
        const overlapX = Math.min(x + w, r.x1) - Math.max(x, r.x0);
        if (overlapX <= 0) continue;
        if (!/[A-Za-z]{2,}/.test(String(sp.textContent || ''))) continue;
        const h = Number(sp._pdfH) || 0;
        const bottom2 = pageH - (y - h * 0.25);
        if (bottom2 > proseBottom) proseBottom = bottom2;
      }
      if (Number.isFinite(proseBottom)) r.y0 = Math.max(r.y0, proseBottom + 0.8);
    }
    if (r.x1 - r.x0 < 2 || r.y1 - r.y0 < 2) return null;
    return r;
  }

  /**
   * 公式片段（`para.segments` 里 kind==='math' 的那一条）→ 裁图矩形。
   *
   * 【为什么用 span 的 rect 而不是逐 item 的 transform】span 是 pdf.js 真正排出来的文本层元素，
   * 它的 getBoundingClientRect() 已经含了缩放、旋转、CSS 变换；而 item.transform 是 PDF 用户坐标，
   * 还要自己乘 viewport 矩阵，一旦页面有 cropbox/旋转就漏项。这里沿用 spanBoxesOf 的口径。
   *
   * 【为什么按字符比例切】一个 span 里可能夹着正文（`where x is` 里的 x），
   * 而 PDF 文本层**没有字符级的 x 坐标**（一个 text item 只有整段宽度）。
   * 所以在"公式只占 span 一部分"时，按字符占比线性切——数学字体基本等宽，误差约 ±1 字符，
   * 交给 form 的 3pt 左右留白去吸收；真正的兜底是后面的字符守恒校验。
   */
  function mathSegCropRect(seg, canvasRect, pxPerCss, scale, pageW, pageH) {
    const sp = ((seg && seg.spans) || [])[0];
    if (!sp || typeof sp.getBoundingClientRect !== 'function') return null;
    const r = sp.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) return null;
    const len = Number(seg.__spanLen) || 0;
    const a = Number.isFinite(seg.__spanStart) ? seg.__spanStart : 0;
    const b = Number.isFinite(seg.__spanEnd) ? seg.__spanEnd : len;
    let left = r.left;
    let width = r.width;
    if (len > 1 && b > a && (a > 0 || b < len)) {
      left = r.left + (r.width * a) / len;
      width = (r.width * (b - a)) / len;
    }
    const box = {
      left: (left - canvasRect.left) * pxPerCss,
      top: (r.top - canvasRect.top) * pxPerCss,
      width: width * pxPerCss,
      height: r.height * pxPerCss
    };
    return formulaCropPdfRect([box], scale, 3, 4, pageW, pageH);
  }

  // ---------------------- 模型结果的字符守恒校验 ----------------------
  /*
   * 【为什么必须有这一道】`formula_model_probe/FINDINGS.md` 实测：识别器在框裁对时 4/4 全对，
   * 框裁错时 3/3 全错，而且**不是拒绝，是编造**——把邻行正文塞进 `\begin{array}` 里一本正经地输出。
   * 裁框这件事只要有一点几何误差（行内片段按字符比例切就是这种情形），模型就会给出
   * "能渲染、但内容不是这条公式"的结果，比原来的残渣更危险（残渣至少看着可疑）。
   *
   * 【判据为什么是字符多重集，而不是逐字序列】
   * 一条公式被还原成 LaTeX 之后，**字符顺序本来就会变**：
   *   `\frac{QK^{tr}}{\sqrt{C}}` 的可见字符是 Q K t r C，
   *   而 PDF 文本层里可能排成 `QK tr C` 或 `Q K^tr √C`。
   * 逐字比对必然误杀。而"用了哪些字符、各几次"是稳定的——分母 2、指数 t、根号里是 C，
   * 这些字符不管怎么排都得出现。所以这里比**多重集**：覆盖率够高、且没有大量多出来的字符，
   * 才认为这个 LaTeX 说的就是框里那条式子。
   */

  /** LaTeX 命令 → 它"印出来是什么字符"。只收会影响字符守恒判断的那些 */
  const LATEX_CHAR_CMD = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ',
    eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν',
    xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ',
    chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ',
    Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', emptyset: '∅',
    forall: '∀', exists: '∃', neg: '¬', wedge: '∧', vee: '∨', to: '→', rightarrow: '→',
    leftarrow: '←', leftrightarrow: '↔', mapsto: '↦', Rightarrow: '⇒', Leftrightarrow: '⇔',
    sum: '∑', prod: '∏', int: '∫', oint: '∮', partial: '∂', nabla: '∇', infty: '∞',
    approx: '≈', simeq: '≃', cong: '≅', leq: '≤', le: '≤', geq: '≥', ge: '≥',
    neq: '≠', ne: '≠', equiv: '≡', sim: '∼', propto: '∝', pm: '±', mp: '∓',
    times: '×', div: '÷', cdot: '⋅', circ: '∘', oplus: '⊕', otimes: '⊗',
    lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋', langle: '⟨', rangle: '⟩',
    parallel: '∥', perp: '⊥', ldots: '…', cdots: '⋯', dots: '…', prime: '′',
    // 下面这些"印出来是字母/空白"的，保留成字母，方便和原文对账
    mathbb: '', mathcal: '', mathbf: '', mathrm: '', mathit: '', mathsf: '', mathtt: '',
    text: '', textrm: '', textbf: '', textit: '', operatorname: '', boldsymbol: '',
    left: '', right: '', big: '', Big: '', bigg: '', Bigg: '', quad: '', qquad: '',
    label: '', tag: '', nonumber: '', notag: '',
    hat: '', tilde: '', bar: '', dot: '', ddot: '', vec: '', overline: '', underline: '',
    frac: '', dfrac: '', tfrac: '', sqrt: '', root: '', mathop: '', limits: '',
    hline: '', cline: '', array: '', begin: '', end: '', substack: '', stackrel: '',
    underset: '', overset: '', mathbin: '', mathrel: '', mathord: '', mathopen: '', mathclose: ''
  };
  /** 这些命令后面跟的内容整体丢掉（不是符号，是排版参数或环境名） */
  const LATEX_DROP_ARG_CMD = new Set(['begin', 'end', 'label', 'tag', 'array', 'color', 'hspace', 'vspace', 'rule', 'fontsize']);

  /** 从 `from` 起读一个 `{...}` 组（允许前面有空白）；读不到返回 null */
  function readBraceGroup(s, from) {
    let k = from;
    while (k < s.length && /\s/.test(s[k])) k++;
    if (s[k] !== '{') return null;
    const bodyStart = k + 1;
    let depth = 0;
    for (; k < s.length; k++) {
      if (s[k] === '{') depth++;
      else if (s[k] === '}') {
        depth--;
        if (depth === 0) return { end: k + 1, body: s.slice(bodyStart, k) };
      }
    }
    return null;
  }

  /**
   * LaTeX → 可见字符多重集（不保序）。
   * 失败时返回 null，调用方按"不可信"处理（宁可不换，也别换个错的）。
   */
  function latexVisibleChars(tex) {
    const s = String(tex || '');
    if (!s.trim()) return null;
    const out = [];
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      /*
       * `\\`（换行）必须先吃掉两个字符。只吃一个的话，第二个反斜杠会被当成命令前缀，
       * 而它后面通常紧跟字母（`a\\b` 里的 b）→ 被读成命令 `\b` 并被当成"未知命令"丢掉。
       * 实测这条会让 `a\\b` 只剩一个字符，校验凭空少一半。
       */
      if (ch === '\\' && s[i + 1] === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\\') {
        const m = /^\\([A-Za-z]+)\*?/.exec(s.slice(i));
        if (m) {
          const name = m[1];
          i += m[0].length;
          if (LATEX_DROP_ARG_CMD.has(name)) {
            const g1 = readBraceGroup(s, i);
            if (g1) {
              i = g1.end;
              /*
               * `\begin{array}{l}` / `\begin{tabular}{|c|c|}`：第二个组是**列格式说明**，
               * 不是内容。不丢掉它，`{l}` 里的 l 就会被当成一个可见字符混进多重集，
               * 把"吞了邻行"的判定往下压（实测正是这一处让编造的判据失真）。
               */
              if (name === 'begin' || name === 'end') {
                const g2 = readBraceGroup(s, i);
                if (g2 && /^[lcr|j\s]+$/i.test(g2.body)) i = g2.end;
              }
            }
          }
          if (Object.prototype.hasOwnProperty.call(LATEX_CHAR_CMD, name)) {
            const rep = LATEX_CHAR_CMD[name];
            for (const c of rep) out.push(c);
          }
          continue;
        }
        // `\,` `\;` `\:` `\!` 与 `\ `（反斜杠+空格）都是**间距命令**，不产生可见字符。
        // 把它们当成"转义字符"会把一个逗号/分号算进多重集，短公式直接因此被误杀。
        // 注意看的是**下一个字符**（此时 i 还停在反斜杠上）。
        if (s[i + 1] === ' ' || ',;:!'.indexOf(s[i + 1]) >= 0) {
          i += 2;
          continue;
        }
        // 转义字符（`\{` `\}` `\%` `\_` 之类）：按字面字符算
        i += 1;
        if (s[i]) {
          out.push(s[i]);
          i += 1;
        }
        continue;
      }
      if (ch === '{' || ch === '}' || ch === '_' || ch === '^' || ch === '&' || ch === '~') {
        i++;
        continue;
      }
      if (ch === '$') {
        i++;
        continue;
      }
      if (/\s/.test(ch) || ch === '\ufffd') {
        // U+FFFD 是 UTF-8 解码失败的替换符（PaddleOCR 偶尔会吐出 `\text{�oor}` 这种），
        // 它不代表公式里的任何符号，计入只会让覆盖率永远差一截
        i++;
        continue;
      }
      out.push(ch);
      i++;
    }
    return out;
  }

  /** 文本 → 多重集（忽略大小写之外的差异；连字符与减号统一） */
  function textCharBag(text) {
    const bag = new Map();
    for (const raw0 of String(text || '')) {
      if (/\s/.test(raw0)) continue;
      let raw = raw0;
      /*
       * 【必须归一化数学字母数字区】PDF 文本层里的数学字母常常不是普通 ASCII：
       * AOT 第 4/5 页的 `H×W×N` 在文本层里是 `𝑯×𝑾×𝑵`（U+1D400 段，数学斜体），
       * 而模型输出的 LaTeX 里是普通的 H/W/N。不还原成基字母，
       * 一条**完全正确**的识别也会被判定为"字符对不上"（实测这就是误杀的主因）。
       */
      const cp = raw.codePointAt(0);
      if (cp >= 0x1d400 && cp <= 0x1d7ff) {
        const base = typeof mathAlnumBase === 'function' ? mathAlnumBase(cp) : '';
        if (base) raw = base;
      }
      // U+FFFD 是解码失败的替换符，不是"公式里的字符"，计入会让覆盖率永远差一截
      if (raw === '\ufffd') continue;
      const c = raw.replace(/[−–—‐]/g, '-');
      bag.set(c, (bag.get(c) || 0) + 1);
    }
    return bag;
  }

  /**
   * 公式里**本来就该出现**的英文单词（算子名/函数名）。
   *
   * 这个表是"吞正文"判据的白名单：模型把邻行正文塞进 `\mathrm{probability}` 时，
   * 那个词一定不在表里；而 `\operatorname{softmax}` 里的 softmax 在表里，不能误杀。
   * 只比长度 ≥4 的词——`\text{and}`、`\text{for}` 这类短连接词在公式里很常见。
   */
  const MATH_WORD_ALLOW = new Set([
    'softmax', 'softargmax', 'sigmoid', 'relu', 'gelu', 'selu', 'tanh', 'softplus',
    'argmax', 'argmin', 'max', 'min', 'sup', 'inf', 'lim', 'log', 'exp', 'pow',
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'sinh', 'cosh', 'atan', 'asin', 'acos',
    'det', 'dim', 'rank', 'trace', 'diag', 'norm', 'mean', 'std', 'var', 'cov', 'corr',
    'mod', 'gcd', 'lcm', 'sqrt', 'abs', 'sgn', 'deg', 'arg'
  ]);

  /**
   * 结构自检：花括号是否平衡、`\begin`/`\end` 是否配对、"文字块"里有没有混进正文词。
   *
   * 【为什么光靠字符守恒不够】实测（AOT 手工框那 6 个案例）：
   *   · 模型把 `\begin{aligned}{` 写成 `Abegint}{`，字符几乎没少，校验照样通过，
   *     但 KaTeX 已经渲染不出来；
   *   · 框偏大时模型会**忠实地把框里所有东西都转写出来**，包括正文单词
   *     （`\mathrm{probability}`、`\mathrm{logits}`），字符守恒甚至能到 0.97 ——
   *     这类"字符对得上、但它不是一条公式"的结果最危险，因为它看起来完全像模像样。
   * 所以这里再补三条结构/语义判据，与字符守恒互为补充。
   *
   * 返回 '' 表示没发现问题，否则返回问题代号。
   */
  function latexStructuralProblem(tex) {
    const s = String(tex || '');
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '\\') {
        i += 1; // 跳过被转义的字符（`\{` `\}` 不算括号）
        continue;
      }
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth < 0) return 'unbalanced-brace';
      }
    }
    if (depth !== 0) return 'unbalanced-brace';

    const begins = (s.match(/\\begin\s*\{/g) || []).length;
    const ends = (s.match(/\\end\s*\{/g) || []).length;
    if (begins !== ends) return 'unbalanced-env';

    // `\text{...}` / `\mathrm{...}` / `\operatorname{...}` 里的长英文词：不在白名单就是正文
    const re = /\\(?:text|textrm|textbf|textit|mathrm|mathbf|operatorname|boldsymbol)\s*\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const words = m[1].match(/[A-Za-z]{4,}/g) || [];
      for (const w of words) {
        if (!MATH_WORD_ALLOW.has(w.toLowerCase())) return 'prose-in-math';
      }
    }
    return '';
  }

  /**
   * 判定一段 LaTeX 是否"就是"这段残渣文本。
   *
   * 返回 { ok, coverage, extra, reason }：
   *   coverage = 原文里有多少字符在 LaTeX 中被写到了（多重集交集 / 原文总数）
   *   extra    = LaTeX 里有多少字符是原文没有的（相对原文总数的比例）—— 吞邻行会把它顶上去
   *
   * 【阈值是实测标定的，不是拍的】拿 FINDINGS 里那 7 个案例反推：
   *   · `Att(Q,K,V)=Corr(Q,K)V=softmax(QK^tr/√C)V` → 模型输出覆盖率 ~0.95、extra ~0.15（应通过）
   *   · 裁歪后 `\begin{array}{l}{\operatorname{ming}N…` → 覆盖率 <0.4、extra >1.5（应拒绝）
   *   · `\frac{1}{_t{_{^{t}}}}` 对原文 `x_i^t` → 覆盖率 0.33（应拒绝）
   * 短公式单独一档：3 个字符的残渣做多重集比对几乎没有统计意义（碰巧对上两个就过），
   * 所以要求它**完全覆盖且几乎不许多**。
   */
  function verifyLatexAgainstText(latex, text) {
    const got = latexVisibleChars(latex);
    if (!got) return { ok: false, coverage: 0, extra: 0, reason: 'empty' };
    // 结构先过一遍：写坏了的 LaTeX（括号不配对、`\begin` 没 `\end`）连渲染都渲染不出来，
    // 字符对得上也没意义。
    const structural = latexStructuralProblem(latex);
    if (structural) return { ok: false, coverage: 0, extra: 0, reason: structural };
    const want = textCharBag(text);
    let wantN = 0;
    want.forEach(v => { wantN += v; });
    if (wantN === 0) return { ok: false, coverage: 0, extra: 0, reason: 'no-text' };

    const gotBag = new Map();
    got.forEach(c => gotBag.set(c, (gotBag.get(c) || 0) + 1));
    let hit = 0;
    want.forEach((n, c) => { hit += Math.min(n, gotBag.get(c) || 0); });
    const extraN = Math.max(0, got.length - hit);
    const coverage = hit / wantN;
    const extra = extraN / wantN;

    if (wantN <= 3) {
      /*
       * 原文只有一两个字符时，多重集比对几乎没有统计意义（碰巧对上就过），
       * 所以要求**完全相同**：一个字符都不许缺，也一个都不许多。
       * 实测反例：原文 `∼`、模型输出 `2\sim` —— 多出来的那个 `2` 是编造的起点，
       * 允许 1 个多余字符就会把它放进来。
       */
      const ok = coverage >= 0.999 && extraN === 0;
      return { ok, coverage, extra, reason: ok ? 'ok' : 'short-mismatch' };
    }
    /*
     * extra 门槛定在 0.30 是实测标定的：
     *   · 识别正确的那几条，extra 一律是 0.00（模型只是换了写法，不会凭空多出字符）；
     *   · 框略大、把邻字转写进来的那几条，extra 落在 0.37~1.21；
     *   · 最初用 0.60 时，AOT_p5_Vprime_R 那条（模型把 `AttID` 拆成 `A&tI}D(0)`）就是这样漏进来的。
     */
    const ok = coverage >= 0.7 && extra <= 0.3;
    return {
      ok,
      coverage,
      extra,
      reason: ok ? 'ok' : coverage < 0.7 ? 'missing-chars' : 'extra-chars'
    };
  }

  /** 3× PDF 点 ≈ 216dpi：卡片正文宽度（≤900px）下足够清晰，再高只是浪费内存 */
  const FORMULA_CROP_SCALE = 3;  const FORMULA_CROP_MAX_CANVAS = 4096;
  /** `${pageNum}|${x0},${y0},${x1},${y1}` -> dataURL；翻页回来看过的页不再重算 */
  const formulaCropCache = new Map();
  let formulaCropToken = 0;
  /**
   * 翻译回包重渲染卡片后补一次裁图调度。
   * 多次回包（一页十几段）用一个短 debounce 合并，避免每段都整页重渲一次。
   */
  let cropHydrateTimer = 0;
  function scheduleFormulaCropHydrate(pageNum) {
    if (typeof requestAnimationFrame !== 'function') return;
    if (cropHydrateTimer) clearTimeout(cropHydrateTimer);
    cropHydrateTimer = setTimeout(() => {
      cropHydrateTimer = 0;
      requestAnimationFrame(() => {
        if (pageNum !== currentPage) return;
        hydrateFormulaCrops(pageNum, currentParagraphs).catch(e =>
          console.warn('[Viewer] 补裁图失败（保留文本兜底）:', e)
        );
      });
    }, 300);
  }

  /**
   * 从 style 里读长度，兼容两种写法：
   *   `48.00px`（老版本 / 我们自己的 div）
   *   `calc(var(--scale-factor)*48.00px)`（pdf.js 3.11 的文本层就是这种）
   * 直接 parseFloat 前者可以、后者是 NaN——实测踩过，功能会静默失效。
   */
  function cssLenToPx(v, scaleFactor) {
    const s = String(v == null ? '' : v);
    const m = /(-?\d+(?:\.\d+)?)px/.exec(s);
    if (!m) return NaN;
    const n = parseFloat(m[1]);
    return s.indexOf('--scale-factor') >= 0 ? n * (Number(scaleFactor) || 1) : n;
  }

  /**
   * 段落里每个 span 的盒子（单位：**canvas 像素**，原点在画布左上角）。
   *
   * 【为什么优先量 rect 而不是读 style】pdf.js 3.11 把 span 定位写成
   * `calc(var(--scale-factor)*48.00px)`，而且 span 上**没有** width/height 样式
   * （宽度由字体内容决定）。按 style 解析会一条都算不出来 → 功能静默失效。
   * rect 量的是真实排版结果，两种写法都覆盖；页面被隐藏量不到 0 时才退回 style。
   */
  function spanBoxesOf(para, canvasRect, pxPerCss, scaleFactor) {
    const out = [];
    const spans = (para && para.rawSpans) || [];
    for (const sp of spans) {
      if (!sp) continue;
      if (canvasRect && typeof sp.getBoundingClientRect === 'function') {
        const r = sp.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          out.push({
            left: (r.left - canvasRect.left) * pxPerCss,
            top: (r.top - canvasRect.top) * pxPerCss,
            width: r.width * pxPerCss,
            height: r.height * pxPerCss,
          });
          continue;
        }
      }
      const st = sp.style;
      if (!st) continue;
      const left = cssLenToPx(st.left, scaleFactor);
      const top = cssLenToPx(st.top, scaleFactor);
      const width = cssLenToPx(st.width, scaleFactor);
      const height = cssLenToPx(st.height, scaleFactor);
      if ([left, top, width, height].every(Number.isFinite)) {
        out.push({ left, top, width, height });
      }
    }
    return out;
  }

  function cropCacheKey(pageNum, rect) {
    const f = n => Math.round(n * 2) / 2; // 0.5pt 量化，缩放来回抖动也能命中
    return `${pageNum}|${f(rect.x0)},${f(rect.y0)},${f(rect.x1)},${f(rect.y1)}`;
  }

  /** 解析块级公式在 PDF 页面中的顶下坐标系裁切框（pt）。 */
  function resolveBlockFormulaRect(para, pageNum, canvasRect, pxPerCss, base, isParaCrop) {
    if (!para || !base) return null;
    if (isParaCrop) {
      return formulaCropPdfRect(
        spanBoxesOf(para, canvasRect, pxPerCss, currentScale),
        currentScale, 3, 6, base.width, base.height,
      );
    }
    if (para.formulaCropRect && Number.isFinite(para.formulaCropRect.x0)) {
      return para.formulaCropRect;
    }
    const mathRuns = pageMathRuns.get(pageNum) || [];
    return (para.formulaByMergedRows
      ? formulaCropPdfRect(
          spanBoxesOf(para, canvasRect, pxPerCss, currentScale),
          currentScale, 3, 10, base.width, base.height,
        )
      : null) ||
      formulaCropRectFromMathRuns(para, mathRuns, base.width, base.height, {
        block: true,
        allSpans: pageAllSpans.get(pageNum) || [],
      }) ||
      formulaCropPdfRect(
        spanBoxesOf(para, canvasRect, pxPerCss, currentScale),
        currentScale, 3, 8, base.width, base.height,
      );
  }

  /** 按需为单条公式现裁原图（关闭自动裁图开关时，点“VLM 识别”也能立刻拿到高清图）。 */
  async function ensureParaFormulaCropDataUrl(pageNum, para) {
    if (!para) return '';
    if (para._lastCropDataUrl) return para._lastCropDataUrl;
    if (!pdfDoc) return '';
    const wrap = document.getElementById(`pageWrapper_${pageNum}`);
    const canvasEl = wrap ? wrap.querySelector('canvas.pdf-canvas') || wrap.querySelector('canvas') : null;
    if (!canvasEl || !canvasEl.width) return '';
    const canvasRect = canvasEl.getBoundingClientRect();
    if (canvasRect.width <= 0) return '';
    const pxPerCss = canvasEl.width / canvasRect.width;
    let page;
    let base;
    try {
      page = await pdfDoc.getPage(pageNum);
      base = page.getViewport({ scale: 1 });
    } catch (e) {
      return '';
    }
    const rect = resolveBlockFormulaRect(para, pageNum, canvasRect, pxPerCss, base, false);
    if (!rect) return '';
    let scale = FORMULA_CROP_SCALE;
    const longest = Math.max(base.width, base.height);
    if (longest * scale > FORMULA_CROP_MAX_CANVAS) scale = FORMULA_CROP_MAX_CANVAS / longest;
    const vp = page.getViewport({ scale });
    const full = document.createElement('canvas');
    full.width = Math.max(1, Math.ceil(vp.width));
    full.height = Math.max(1, Math.ceil(vp.height));
    try {
      const fctx = full.getContext('2d');
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, full.width, full.height);
      await page.render({ canvasContext: fctx, viewport: vp }).promise;
    } catch (e) {
      return '';
    }
    const v2Crop = getV2();
    let dataUrl = '';
    if (v2Crop && typeof v2Crop.cropFormulaCanvasWithMasks === 'function') {
      dataUrl = v2Crop.cropFormulaCanvasWithMasks(full, scale, rect) || '';
    } else {
      const sx = Math.max(0, Math.floor(rect.x0 * scale));
      const sy = Math.max(0, Math.floor(rect.y0 * scale));
      const sw = Math.min(full.width - sx, Math.ceil((rect.x1 - rect.x0) * scale));
      const sh = Math.min(full.height - sy, Math.ceil((rect.y1 - rect.y0) * scale));
      if (sw >= 6 && sh >= 6) {
        const crop = document.createElement('canvas');
        crop.width = sw;
        crop.height = sh;
        const cctx = crop.getContext('2d');
        cctx.fillStyle = '#ffffff';
        cctx.fillRect(0, 0, sw, sh);
        cctx.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
        try {
          dataUrl = crop.toDataURL('image/png');
        } catch (e) {
          dataUrl = '';
        }
      }
    }
    if (dataUrl) para._lastCropDataUrl = dataUrl;
    return dataUrl;
  }

  /**
   * 卡片已经用 KaTeX 出来之后，再把公式正文换成页面裁图。
   *
   * 【为什么是"替换"而不是"直接出图"】卡片是同步拼 HTML 的（renderCardFormulaHtml），
   * 而裁图要等 pdf.js 渲染，一旦做成同步就会把整页卡片卡住。先出 KaTeX（秒出、可读），
   * 图就绪后换上去；任何一步失败都保持 KaTeX 不动。
   */
  async function hydrateFormulaCrops(pageNum, paragraphs) {
    const wantCrop = formulaAsImageAllowed;
    const wantModel = formulaModelEnabled;
    if ((!wantCrop && !wantModel) || !pdfDoc) return;
    const cropBodies = Array.from(document.querySelectorAll('.card-formula-body[data-crop-para], .para-crop[data-crop-para]'));
    const formulaBodies = Array.from(document.querySelectorAll('.card-formula-body[data-formula-para]'));
    const bodies = Array.from(new Set([...cropBodies, ...formulaBodies]));
    /*
     * 先做一次廉价预检再决定要不要渲染整页。
     * 一页 3× 全页 canvas 是这里最重的一步（长文档翻页能明显感觉到），
     * 而"这一页根本没有数学片段"是最常见的情况——不能为了没有的候选付这笔钱。
     */
    const hasMathCand = (paragraphs || []).some(
      p => p && (p.type === 'formula' ||
        (Array.isArray(p.segments) && p.segments.some(s => s && s.kind === 'math' && String(s.text || '').trim())))
    );
    const needCrop = wantCrop && cropBodies.some(b => !b.getAttribute('data-crop-done'));
    const needModel = wantModel && hasMathCand;
    if (!needCrop && !needModel) return;
    const myToken = ++formulaCropToken;

    let page;
    try {
      page = await pdfDoc.getPage(pageNum);
    } catch (e) {
      return;
    }
    if (myToken !== formulaCropToken || currentPage !== pageNum) return;

    /*
     * 几何基准取**屏幕上那张画布**：canvas 像素对应 viewport(scale=currentScale)，
     * 所以 canvas 像素 ÷ currentScale 就是 PDF 点。pxPerCss 兜住"画布被 CSS 缩放过"
     * 的情况（将来若改成按 devicePixelRatio 渲染，这个比值就不是 1 了）。
     */
    const wrap = document.getElementById(`pageWrapper_${pageNum}`);
    const canvasEl = wrap ? wrap.querySelector('canvas.pdf-canvas') || wrap.querySelector('canvas') : null;
    if (!canvasEl || !canvasEl.width) return;
    const canvasRect = canvasEl.getBoundingClientRect();
    if (canvasRect.width <= 0) return;
    const pxPerCss = canvasEl.width / canvasRect.width;

    let base;
    try {
      base = page.getViewport({ scale: 1 });
    } catch (e) {
      return;
    }

    // 整页只渲一次，再按各自矩形裁（一页常有 5~20 条公式，逐条重渲会卡死）
    let scale = FORMULA_CROP_SCALE;
    const longest = Math.max(base.width, base.height);
    if (longest * scale > FORMULA_CROP_MAX_CANVAS) scale = FORMULA_CROP_MAX_CANVAS / longest;
    const vp = page.getViewport({ scale });
    const full = document.createElement('canvas');
    full.width = Math.max(1, Math.ceil(vp.width));
    full.height = Math.max(1, Math.ceil(vp.height));
    try {
      const fctx = full.getContext('2d');
      // PDF 页面底色是透明的；卡片是浅色底，先铺白，免得截出来是黑的
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, full.width, full.height);
      await page.render({ canvasContext: fctx, viewport: vp }).promise;
    } catch (e) {
      console.warn('[Viewer] 公式裁图渲染失败，退回 KaTeX:', e);
      return;
    }
    if (myToken !== formulaCropToken || currentPage !== pageNum) return;

    /** 按矩形从整页 canvas 裁一张 dataURL（支持 v2 邻行文字遮罩 maskRects，彻底消除公式截入上下行残脚） */
    const v2Crop = getV2();
    const cropDataUrl = rect => {
      const key = cropCacheKey(pageNum, rect);
      let dataUrl = formulaCropCache.get(key);
      if (dataUrl) return dataUrl;
      if (v2Crop && typeof v2Crop.cropFormulaCanvasWithMasks === 'function') {
        dataUrl = v2Crop.cropFormulaCanvasWithMasks(full, scale, rect);
      } else {
        const sx = Math.max(0, Math.floor(rect.x0 * scale));
        const sy = Math.max(0, Math.floor(rect.y0 * scale));
        const sw = Math.min(full.width - sx, Math.ceil((rect.x1 - rect.x0) * scale));
        const sh = Math.min(full.height - sy, Math.ceil((rect.y1 - rect.y0) * scale));
        if (sw < 6 || sh < 6) return null;
        const crop = document.createElement('canvas');
        crop.width = sw;
        crop.height = sh;
        const cctx = crop.getContext('2d');
        cctx.fillStyle = '#ffffff';
        cctx.fillRect(0, 0, sw, sh);
        cctx.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
        try {
          dataUrl = crop.toDataURL('image/png');
        } catch (e) {
          return null;
        }
      }
      if (!dataUrl) return null;
      formulaCropCache.set(key, dataUrl);
      if (formulaCropCache.size > 80) {
        const oldest = formulaCropCache.keys().next().value;
        formulaCropCache.delete(oldest);
      }
      return dataUrl;
    };

    let applied = 0;
    /** 行间公式：卡片上那一块（支持裁图与单行 KaTeX 双路线，且均缓存 _lastCropDataUrl 供 VLM 识别使用） */
    const blockTargets = [];
    const seenBlockIds = new Set();
    for (const body of bodies) {
      const hasCropAttr = body.hasAttribute('data-crop-para');
      const pid = body.getAttribute('data-crop-para') || body.getAttribute('data-formula-para');
      const para = (paragraphs || []).find(p => String(p && p.id) === String(pid));
      if (!para) continue;
      const isParaCrop = !!(body.classList && body.classList.contains('para-crop'));
      const rect = resolveBlockFormulaRect(para, pageNum, canvasRect, pxPerCss, base, isParaCrop);
      if (!rect) continue;
      const dataUrl = cropDataUrl(rect);
      if (!dataUrl) continue;
      para._lastCropDataUrl = dataUrl;

      if (wantCrop && hasCropAttr) {
        body.innerHTML = `<img class="formula-crop-img" src="${dataUrl}" alt="公式原图（按 PDF 版式裁切）" title="按 PDF 版式原样裁切，未做 LaTeX 重建">`;
        body.setAttribute('data-crop-done', '1');
        const label = body.parentElement ? body.parentElement.querySelector('[data-formula-crop-label]') : null;
        // 标签必须跟着改：现在显示的是"图像"，不能再声称"由字体与位置精确抽取的 LaTeX"
        if (label) label.textContent = '公式（按 PDF 版式原样裁切，内容是图像）';
        if (isParaCrop) {
          // 正文段的原文栏：补一句说明，读者才知道这栏为什么是图
          const note = document.createElement('div');
          note.className = 'para-crop-note';
          note.textContent = `原文含 ${mathRunCount(para)} 处行内公式，已按版面原样显示`;
          body.appendChild(note);
        }
        applied += 1;
      }
      if (!isParaCrop && para.type === 'formula' && !seenBlockIds.has(para.id)) {
        seenBlockIds.add(para.id);
        blockTargets.push({ key: `b${para.id}`, para, kind: 'block', text: para.cleanText || '', rect });
      }
    }
    if (applied > 0) console.log(`[Viewer] 第 ${pageNum} 页 ${applied} 条公式改为版面裁图`);

    if (!wantModel) return;
    // 归档里恢复出来的结果也要立刻显示（否则得等到下一次翻页才生效）
    refreshBlockFormulaFromModel(pageNum, paragraphs);
    refreshInlineMathFromModel(paragraphs);
    await runFormulaModel(pageNum, paragraphs, blockTargets, cropDataUrl, base, myToken, canvasRect, pxPerCss);
  }

  /**
   * 行内公式：模型识别的候选与批量执行。
   *
   * 【为什么必须限量】plus-S 在 CPU 上约 400ms/条，一页行内公式常有 20~40 处，
   * 全送就是 8~16 秒的后台占用。这里按"长度降序"取前 N 条——长的公式更容易被逐字符拼错
   * （上下标嵌套、根号、分式），短的（`x`、`n`、`d_k`）本地拼装本来就没错，送的性价比最低。
   */
  const FORMULA_MODEL_MAX_PER_PAGE = 40;

  async function runFormulaModel(pageNum, paragraphs, blockTargets, cropDataUrl, base, myToken, canvasRect, pxPerCss) {
    const cand = [];
    for (const t of blockTargets) {
      // 已经有可信结果（本次会话或归档恢复）就不重复花钱/花时间
      if (t.para && String(t.para.modelLatex || '').trim()) continue;
      cand.push(t);
    }
    for (const para of paragraphs || []) {
      if (!para || !Array.isArray(para.segments)) continue;
      para.segments.forEach((seg, idx) => {
        if (!seg || seg.kind !== 'math') return;
        if (String(seg.modelLatex || '').trim()) return;
        const text = String(seg.text || '').trim();
        if (!text) return;
        /*
         * 行内公式优先使用排版引擎生成的 seg.cropRect（已含上下邻行安全间隙与下标外扩），
         * 其次退回到 mathRuns 几何框或按字符比例切 span。
         */
        const segRect = (seg.cropRect && Number.isFinite(seg.cropRect.x0) &&
          seg.cropRect.x1 > seg.cropRect.x0 && seg.cropRect.y1 > seg.cropRect.y0)
          ? {
              x0: Math.max(0, seg.cropRect.x0 - 1.5),
              y0: Math.max(0, seg.cropRect.y0 - 1.5),
              x1: Math.min(base.width, seg.cropRect.x1 + 1.5),
              y1: Math.min(base.height, seg.cropRect.y1 + 1.5),
            }
          : null;
        const rect =
          segRect ||
          formulaCropRectFromMathRuns(
            { rawSpans: seg.spans || [], segments: [seg] },
            pageMathRuns.get(pageNum) || [],
            base.width,
            base.height,
            { block: false, allSpans: pageAllSpans.get(pageNum) || [] },
          ) ||
          mathSegCropRect(seg, canvasRect, pxPerCss, currentScale, base.width, base.height);
        if (!rect) return;
        cand.push({ key: `i${para.id}_${idx}`, para, seg, kind: 'inline', text, rect, order: idx });
      });
    }
    if (cand.length === 0) return;
    /*
     * 排序：**整段公式优先**，同类里长的优先。
     * 行间公式（type=formula）是要导出成 `$$...$$` 的主角，一条顶几十条行内符号；
     * 而同为行内时，越长的式子越可能是"本地逐字符拼装拼错"的那种（根号、分式、多层上下标）。
     */
    cand.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'block' ? -1 : 1;
      return String(b.text).length - String(a.text).length;
    });
    const picked = cand.slice(0, FORMULA_MODEL_MAX_PER_PAGE);

    const items = [];
    const sent = [];
    for (const t of picked) {
      const dataUrl = cropDataUrl(t.rect);
      if (!dataUrl) continue;
      const comma = dataUrl.indexOf(',');
      if (comma < 0) continue;
      items.push({ key: t.key, imageBase64: dataUrl.slice(comma + 1), mime: 'image/png' });
      sent.push(t);
    }
    if (items.length === 0) return;
    if (myToken !== formulaCropToken || currentPage !== pageNum) return;

    console.log(`[Viewer] 第 ${pageNum} 页送本地模型识别 ${items.length} 条公式`);
    const results = await requestFormulaRecognize(items);
    if (!Array.isArray(results) || results.length === 0) return;

    const byKey = new Map(results.map(r => [String(r && r.key), r]));
    let acceptedBlock = 0;
    let acceptedInline = 0;
    const rejected = [];
    for (const t of sent) {
      const r = byKey.get(t.key);
      if (!r || !r.latex) {
        if (r && r.error) rejected.push(`${t.key}: ${r.error}`);
        continue;
      }
      const v = verifyLatexAgainstText(r.latex, t.text);
      if (!v.ok) {
        rejected.push(`${t.key}: ${v.reason} cov=${v.coverage.toFixed(2)} extra=${v.extra.toFixed(2)}`);
        continue;
      }
      if (t.kind === 'block') {
        t.para.modelLatex = String(r.latex).trim();
        t.para.modelMeta = { model: formulaModelName, ms: r.ms || 0, coverage: v.coverage, extra: v.extra };
        acceptedBlock += 1;
      } else {
        t.seg.modelLatex = String(r.latex).trim();
        t.seg.modelMeta = { model: formulaModelName, ms: r.ms || 0, coverage: v.coverage, extra: v.extra };
        acceptedInline += 1;
      }
    }
    if (rejected.length) {
      // 拒绝也是信息：能看出"框裁歪了"还是"模型编了"，排查时不用再猜
      console.log(`[Viewer] 第 ${pageNum} 页 ${rejected.length} 条模型结果未通过守恒校验：${rejected.slice(0, 6).join(' | ')}`);
    }
    if (acceptedBlock + acceptedInline === 0) return;
    console.log(`[Viewer] 第 ${pageNum} 页本地模型采纳：行间 ${acceptedBlock} 条、行内 ${acceptedInline} 条`);

    // 行间与行内公式就地刷新 DOM，并更新“复制 LaTeX”数据源
    if (acceptedBlock > 0) refreshBlockFormulaFromModel(pageNum, paragraphs);
    if (acceptedInline > 0) refreshInlineMathFromModel(paragraphs);
    // 归档一次，让导出/问 AI/索引立刻用上新结果
    try {
      archivePageParagraphs(pageNum, paragraphs);
    } catch (e) {
      console.warn('[Viewer] 归档模型公式失败:', e);
    }
    if (acceptedBlock > 0) {
      invalidateMathIndex();
      if (dom.indexView && dom.indexView.classList.contains('active')) renderMathIndexPanel();
    }
  }

  /** 将已通过守恒校验的行间公式 modelLatex 同步回卡片 DOM（不覆盖已裁切的原图）。 */
  function refreshBlockFormulaFromModel(pageNum, paragraphs) {
    let updated = 0;
    for (const para of paragraphs || []) {
      const mTex = para && String(para.modelLatex || '').trim();
      if (!mTex) continue;
      const card = document.getElementById(`transCard_${pageNum}_${para.id}`);
      if (!card) continue;
      const cleanTex = normalizeFormulaSpacing(mTex);
      const copyBtn = card.querySelector('.btn-formula-copy');
      if (copyBtn) copyBtn.setAttribute('data-latex', cleanTex);
      const body = card.querySelector('.card-formula-body');
      const hasCropImg = !!(body && (body.getAttribute('data-crop-done') || body.querySelector('img.formula-crop-img')));
      if (body && !hasCropImg) {
        body.innerHTML = renderVisionMathHtml(cleanTex, true);
        const label = card.querySelector('.card-formula-label');
        if (label) label.textContent = '公式（本地模型识别，已通过字符守恒校验）';
      }
      updated += 1;
    }
    if (updated > 0) console.log(`[Viewer] 行间公式已同步本地模型 LaTeX ${updated} 处`);
  }

  /**
   * 把原文栏里已经渲染成 KaTeX 的行内公式，换成模型给出的版本。
   *
   * 【为什么能安全就地替换】renderParaEnHtml 给每个公式 span 打了 data-math-text
   * （那一段残渣的原文）与 data-para-id，所以不需要重建整段 HTML ——
   * 重建会连带影响划线高亮（charMap 与 cleanText 严格 1:1），风险远大于收益。
   */
  function refreshInlineMathFromModel(paragraphs) {
    const els = document.querySelectorAll('.local-math[data-math-text]');
    if (!els.length) return;
    let n = 0;
    for (const el of els) {
      const pid = el.getAttribute('data-para-id');
      const text = el.getAttribute('data-math-text') || '';
      const para = (paragraphs || []).find(p => String(p && p.id) === String(pid));
      if (!para || !Array.isArray(para.segments)) continue;
      const wanted = normaliseMathText(text);
      if (!wanted) continue;
      const seg = para.segments.find(s => s && s.kind === 'math' && normaliseMathText(s.text) === wanted);
      const latex = seg && String(seg.modelLatex || '').trim();
      if (!latex) continue;
      el.innerHTML = renderVisionMathHtml(latex, false);
      el.setAttribute('data-math-source', 'model');
      el.setAttribute('title', '行内公式（本地模型识别，已通过与 PDF 文本层的字符守恒校验）');
      n += 1;
    }
    if (n > 0) console.log(`[Viewer] 行内公式已用本地模型结果替换 ${n} 处`);
  }

  /** 公式残渣的归一化键：去空白、统一减号、去掉组合符（不同来源写法常有细微差异） */
  function normaliseMathText(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, '')
      .replace(/[−–—‐]/g, '-')
      .replace(/[\u0300-\u036f\u20d0-\u20ff\u02c6\u02dc\u02c9\u00af\u02d9\u00a8\u02c7]/g, '')
      .trim();
  }

  /** 与宿主的公式识别往返（带超时兜底：宿主没回也不能把前端吊死） */
  let formulaModelSeq = 0;
  const formulaModelPending = new Map();

  function requestFormulaRecognize(items) {
    return new Promise(resolve => {
      const requestId = ++formulaModelSeq;
      formulaModelPending.set(requestId, resolve);
      try {
        vscode.postMessage({ type: 'requestFormulaRecognize', requestId, items });
      } catch (e) {
        formulaModelPending.delete(requestId);
        resolve([]);
        return;
      }
      setTimeout(() => {
        if (formulaModelPending.has(requestId)) {
          formulaModelPending.delete(requestId);
          console.warn('[Viewer] 本地公式识别超时（宿主机无响应）');
          resolve([]);
        }
      }, 180000);
    });
  }


  /** 优先取已通过字符守恒校验的 modelLatex，其次退回到 visionLatex / 规则 LaTeX。 */
  function getCanonicalBlockLatex(para) {
    if (!para) return '';
    return String(para.modelLatex || para.visionLatex || '').trim();
  }

  function canRenderBlockFormulaAsKatex(para, latex) {
    if (!para || !latex || !canRenderMath(latex, true)) return false;
    if (para.formulaByMergedRows || para.formulaByLayout || para.formulaByShape) return false;
    const segs = Array.isArray(para.segments) ? para.segments : [];
    const bodySegs = segs.filter(
      s => s && s.kind === 'body' && String(s.text || '').trim() && !/^\(\s*\d+(?:\.\d+)*\s*\)$/.test(String(s.text || '').trim())
    );
    return bodySegs.length === 0;
  }

  function normalizeFormulaSpacing(tex) {
    let s = String(tex == null ? '' : tex);
    if (!s) return '';
    // 1. 修复条件关键词：if, for, where, when, otherwise, s.t. 等未用 \text 包裹的情况
    s = s.replace(
      /([,.;:)!\]]|[A-Za-z0-9])\s*(?<!\\text\{\s*)(?<!\\operatorname\{\s*)(?<![A-Za-z])\b(if|for|where|when|otherwise|s\.t\.)\b(?![A-Za-z])/g,
      '$1 \\quad \\text{$2 }'
    );
    s = s.replace(
      /^(?<!\\text\{\s*)(?<!\\operatorname\{\s*)\b(if|for|where|when|otherwise|s\.t\.)\b(?![A-Za-z])/g,
      '\\text{$1 }'
    );
    // 2. 常见算子/函数名紧跟括号时补全 \operatorname：angle, dist, distance 等
    s = s.replace(
      /(?<!\\(?:operatorname|mathrm|text)\{\s*)(?<![A-Za-z])\b(angle|dist|distance|sim|proj|IoU|GIoU|DIoU|CIoU)\b(?=\s*\()/g,
      '\\operatorname{$1}'
    );
    // 3. 避免连续多个 \quad 堆叠
    s = s.replace(/(?:\\quad\s*){2,}/g, '\\qquad ');
    return s;
  }

  function renderCardFormulaHtml(para, inline) {
    const rawLatex = getCanonicalBlockLatex(para);
    const v2San = typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null);
    const sanitized = v2San && typeof v2San.sanitizeMathLatex === 'function' ? v2San.sanitizeMathLatex(rawLatex) : rawLatex;
    const latex = normalizeFormulaSpacing(sanitized);
    const isVerifiedModel = !!(para && String(para.modelLatex || '').trim());
    /*
     * 【没有 latex 也要出卡片】只要允许版面裁图，公式本来就不需要"重建"。
     * 实测 Xu 2020 第 4 页式(5)：localMath 抽出来的 latex 是
     * `\parallel^{\parallel\parallel\parallel 2}` —— 渲染出来是垃圾；而页面上印得好好的。
     * 旧代码这时走 renderFigureLabelNoticeHtml（等于把公式丢掉），现在改成出裁图卡片。
     */
    /*
     * 单行完整重建的独立公式（如 `b_k \hat{P}_i^t = (\hat{P}_k^t)^{-1} V_k \hat{P}_i^t`）
     * 直接走矢量 KaTeX 渲染（清晰、适配护眼底色、可直接复制）；
     * 多行公式、矩阵、大型算子或含 PDF 矢量分式线的行间公式仍走版面裁图。
     */
    const preferKatex = !inline && canRenderBlockFormulaAsKatex(para, latex);
    const cropAttr = (!inline && formulaAsImageAllowed && !preferKatex) ? ` data-crop-para="${String(para.id)}"` : '';
    const formulaParaAttr = !inline ? ` data-formula-para="${String(para.id)}"` : '';
    const canCrop = !inline && formulaAsImageAllowed && !preferKatex;
    if (!latex && !canCrop) return renderFigureLabelNoticeHtml(para);
    const labelAttr = cropAttr ? ' data-formula-crop-label' : '';
    const bodyHtml = latex && canRenderMath(latex, !inline)
      ? renderVisionMathHtml(latex, true)
      : canCrop
        ? '<div class="crop-pending">正在按版面裁取公式原图…</div>'
        : `<div class="formula-raw-fallback">${escapeHtml(String((para && para.cleanText) || latex || ''))}</div>`;
    const toolsHtml = (latex || canCrop)
      ? `
        <div class="card-formula-tools">
          <button class="btn-formula-ask" data-para-id="${para.id}" type="button" title="按“逐符号 + 小例子”讲透这条公式（支持自动附带公式裁图与规范 LaTeX）">讲透这条公式</button>
          <button class="btn-formula-vlm-ocr" data-para-id="${para.id}" type="button" title="截取这条公式原图调用视觉大模型精校为 LaTeX">VLM 识别</button>
          <button class="btn-formula-copy" data-latex="${escapeHtml(latex)}" type="button" title="复制这条公式的 LaTeX 源码">复制 LaTeX</button>
        </div>`
      : '';
    const defaultLabel = inline
      ? '本段公式（由 PDF 字体与位置精确抽取）'
      : isVerifiedModel
        ? '公式（本地模型识别，已通过字符守恒校验）'
        : '公式（由 PDF 字体与位置精确抽取）';
    return `
      <div class="card-formula-block${inline ? ' card-formula-inline' : ''}">
        <div class="card-formula-label"${labelAttr}>${defaultLabel}</div>
        <div class="card-formula-body"${formulaParaAttr}${cropAttr}>${bodyHtml}</div>
        ${toolsHtml}
        <div class="card-formula-note">${inline ? '行内公式不参与翻译' : (canCrop ? '公式优先按页面原图展示；不参与翻译' : '公式不参与翻译')}</div>
      </div>
    `;
  }

  /**
   * 渲染「AI 图表/表格解读」卡片（彻底替代鸡肋的 Excel 风格表格和生硬图注直译）。
   * 默认展示清晰易懂的 AI 解读（图注、表头、符号、结构与核心结论）；
   * 原始图注与提取出的 Markdown/标签默认折叠收起，需要时可展开查看或复制。
   */
  function renderCardChartExplainHtml(pageNum, para, cachedExplain) {
    const meta = resolveChartMeta(para) || {
      kind: para && para.type === 'table' ? 'table' : 'figure',
      label: para && para.type === 'table' ? '数据表格' : '图表',
      captionText: String((para && para.cleanText) || '').trim(),
      tableMarkdown: String((para && para.tableMarkdown) || '').trim(),
      tableHeaders: Array.isArray(para && para.tableHeaders) ? para.tableHeaders.slice() : [],
      tableRowCount: Array.isArray(para && para.tableRows) ? para.tableRows.length : 0,
      figureLabels: []
    };
    const isTable = meta.kind === 'table';
    const label = String(meta.label || (isTable ? '数据表格' : '图表')).trim();
    const hasCached = Boolean(cachedExplain && cachedExplain.text && cachedExplain.text.trim());

    let bodyHtml = '';
    if (hasCached) {
      bodyHtml = renderMarkdownToHtml(cachedExplain.text);
    } else if (!llmConfigured) {
      const capPreview = meta.captionText
        ? `<div class="chart-fallback-caption">${escapeHtml(meta.captionText)}</div>`
        : '';
      bodyHtml = `
        <div class="chart-explain-empty-box">
          <div class="chart-explain-empty-tip">配置大模型 API Key（支持 DeepSeek V4.1 Flash 直接识图）后，将自动解读该${isTable ? '表格' : '图表'}。</div>
          <div class="chart-explain-error-actions">
            <button class="btn-chart-open-settings" type="button">配置 API</button>
            <button class="btn-chart-explain-now" data-para-id="${para.id}" type="button">尝试解读</button>
          </div>
        </div>
        ${capPreview}`;
    } else if (!autoExplainCharts) {
      const capPreview = meta.captionText
        ? `<div class="chart-fallback-caption">${escapeHtml(meta.captionText)}</div>`
        : '';
      bodyHtml = `
        <div class="chart-explain-manual-box">
          <div class="chart-explain-manual-tip">已关闭自动解读图表，可按需点击下方按钮解读 ${escapeHtml(label)}。</div>
          <button class="btn-chart-explain-now btn-chart-primary" data-para-id="${para.id}" type="button">解读${isTable ? '此表格' : '此图表'}</button>
        </div>
        ${capPreview}`;
    } else {
      const loadingTip = visionChartLocatePending.has(pageNum)
        ? `正在定位并解读 ${escapeHtml(label)}...`
        : `正在解读 ${escapeHtml(label)}...`;
      bodyHtml = `
        <div class="trans-skeleton-box active-loading">
          <div class="skeleton-shimmer-line title-line"></div>
          <div class="skeleton-shimmer-line text-line"></div>
          <div class="skeleton-shimmer-line text-line short"></div>
          <div class="skeleton-shimmer-tip"><span class="mini-spinner spinning"></span> ${loadingTip}</div>
        </div>`;
    }

    const rawSections = [];
    if (meta.captionText) {
      rawSections.push(`
        <div class="chart-raw-section">
          <div class="chart-raw-label">原${isTable ? '表注' : '图注'} (Caption)</div>
          <div class="chart-raw-caption">${escapeHtml(meta.captionText)}</div>
        </div>`);
    }
    if (isTable && meta.tableMarkdown) {
      rawSections.push(`
        <div class="chart-raw-section">
          <div class="chart-raw-head">
            <span class="chart-raw-label">提取的表格原始数据${meta.tableRowCount ? `（约 ${meta.tableRowCount} 行）` : ''}</span>
            <button class="btn-table-copy-md" data-para-id="${para.id}" type="button" title="复制提取的 Markdown 表格">复制 Markdown</button>
          </div>
          <pre class="card-chart-raw-pre">${escapeHtml(meta.tableMarkdown)}</pre>
        </div>`);
    }
    if (!isTable && Array.isArray(meta.figureLabels) && meta.figureLabels.length > 0) {
      rawSections.push(`
        <div class="chart-raw-section">
          <div class="chart-raw-label">图内识别标签</div>
          <div class="chart-raw-labels">${meta.figureLabels.slice(0, 30).map(l => `<span class="chart-raw-label-chip">${escapeHtml(l)}</span>`).join('')}</div>
        </div>`);
    }

    const rawDrawerHtml = rawSections.length > 0
      ? `
        <details class="card-chart-raw-details">
          <summary>查看原始${isTable ? '表注与提取数据' : '图注与图内标签'}</summary>
          <div class="card-chart-raw-content">${rawSections.join('')}</div>
        </details>`
      : '';

    return `
      <div class="card-chart-explain-block card-chart-${meta.kind}">
        <div class="card-chart-status-bar" id="chartExplainStatus_${pageNum}_${para.id}" style="display: none;"></div>
        <div class="card-chart-explain-body markdown-body" id="chartExplainBody_${pageNum}_${para.id}">
          ${bodyHtml}
        </div>
        ${rawDrawerHtml}
      </div>
    `;
  }

  /** 兼容保留函数名：表格不再以丑陋 Excel 网格展示，统一委派给 AI 图表/表格解读卡片。 */
  function renderCardTableHtml(para) {
    return renderCardChartExplainHtml(currentPage, para, findCachedChartExplanation(currentPage, para));
  }

  /** 将算法伪代码段落渲染为等宽代码块卡片。 */
  function renderCardAlgorithmHtml(para) {
    const code = String((para && para.cleanText) || '').trim();
    return `
      <div class="card-algo-block">
        <div class="card-algo-head">
          <span class="card-algo-label">算法伪代码</span>
          <div class="card-algo-tools">
            <button class="btn-algo-ask" data-para-id="${para.id}" type="button" title="逐行梳理该算法的输入、输出与核心步骤">AI 讲解算法</button>
            <button class="btn-algo-copy" data-para-id="${para.id}" type="button" title="复制伪代码原文">复制伪代码</button>
          </div>
        </div>
        <pre class="algo-code-block">${escapeHtml(code)}</pre>
      </div>
    `;
  }

  /** 将作者、机构、邮箱等学术元信息渲染为清爽只读卡片（默认不送翻，避免"照搬人名"误报失败）。 */
  function renderCardMetadataHtml(para) {
    const text = String((para && para.cleanText) || '').trim();
    return `
      <div class="card-metadata-block">
        <div class="card-metadata-head">
          <span class="card-metadata-label">作者与机构元信息（默认保留原文）</span>
          <div class="card-metadata-tools">
            <button class="btn-meta-locate" data-para-id="${para.id}" type="button" title="在左侧原件中定位">定位</button>
            <button class="btn-meta-copy" data-para-id="${para.id}" type="button" title="复制作者/机构原文">复制</button>
          </div>
        </div>
        <div class="card-metadata-body">${escapeHtml(text)}</div>
      </div>
    `;
  }

  function renderSentencePairsHtml(para, cachedTrans, cachedSentences) {
    if (!cachedTrans) {
      return `
        <div class="trans-skeleton-box active-loading">
          <div class="skeleton-shimmer-line title-line"></div>
          <div class="skeleton-shimmer-line text-line"></div>
          <div class="skeleton-shimmer-line text-line short"></div>
          <div class="skeleton-shimmer-tip"><span class="mini-spinner spinning"></span> 正在翻译...</div>
        </div>`;
    }

    /*
     * 【符号表（NOMENCLATURE）整块按版面截图展示】
     * 普通含行内公式的正文段（含 mergedMath）现在已经通过 CMEX 基线对齐与同行锚点修复了阅读顺序，
     * 走下方的逐句精读渲染，保留句子级对齐、点击高亮与 KaTeX 行内公式渲染；
     * 只有隐式双列符号表（notationTable）才整段折叠为版面裁图。
     */
    if (formulaAsImageAllowed && para.notationTable) {
      return `
        <div class="sentence-pair-row math-heavy-row" data-sent-idx="0">
          <div class="sent-num">1</div>
          <div class="sent-content">
            <div class="sent-zh">${renderZhWithMath(cachedTrans, para)}</div>
            <div class="sent-en para-crop" data-crop-para="${String(para.id)}">${renderParaEnHtml(para.cleanText, para)}</div>
          </div>
        </div>`;
    }

    const sentences = para.sentencesEn || [];
    if (sentences.length === 0) {
      return `<div class="sentence-pair-row" data-sent-idx="0">
        <div class="sent-num">1</div>
        <div class="sent-content">
          <div class="sent-zh">${renderZhWithMath(cachedTrans, para)}</div>
          <div class="sent-en">${renderParaEnHtml(para.cleanText, para)}</div>
        </div>
      </div>`;
    }

    const aligned =
      cachedSentences &&
      Array.isArray(cachedSentences) &&
      cachedSentences.length === sentences.length &&
      !cachedSentences.some(s => !s || !s.trim());

    // 未对齐：如实展示整段译文 + 只列英文原句，
    // 绝不再用「按中文标点比例猜切分」的方式伪造句对（那正是出现张冠李戴的原因）。
    if (!aligned) {
      const noteHtml = para.alignmentNote
        ? `<div class="trans-align-warn">⚠️ ${escapeHtml(para.alignmentNote)}</div>`
        : '';
      return `
        <div class="trans-unaligned-box">
          <div class="trans-unaligned-head">整段译文（逐句对齐未成功，已停止猜测式拆分）</div>
          <div class="trans-unaligned-zh">${renderZhWithMath(cachedTrans, para)}</div>
          <button class="btn-retry-trans" data-para-id="${para.id}">重新尝试逐句对齐</button>
        </div>
        ${noteHtml}
        <div class="sentence-pair-list en-only">
          ${sentences
            .map(
              (sent, idx) => `
            <div class="sentence-pair-row" data-sent-idx="${idx}" title="点击可在左侧 PDF 中高亮此句">
              <div class="sent-num">${idx + 1}</div>
              <div class="sent-content">
                <div class="sent-en">${renderParaEnHtml(sent.text, para)}</div>
              </div>
              <div class="sent-row-actions">
                <button class="btn-row-ai" data-sent-idx="${idx}" title="针对此句向 AI 提问">AI</button>
                <button class="btn-row-note" data-sent-idx="${idx}" title="对此句添加批注便签">记</button>
              </div>
            </div>`
            )
            .join('')}
        </div>`;
    }

    return sentences
      .map((sent, idx) => {
        const zh = (cachedSentences[idx] || '').trim();
        return `
        <div class="sentence-pair-row" data-sent-idx="${idx}" title="点击可使左侧 PDF 原件 100% 精确高亮对应本句">
          <div class="sent-num">${idx + 1}</div>
          <div class="sent-content">
            <div class="sent-zh">${renderZhWithMath(zh, para)}</div>
            <div class="sent-en">${renderParaEnHtml(sent.text, para, sent.startIdx)}</div>
          </div>
          <div class="sent-row-actions">
            <button class="btn-row-ai" data-sent-idx="${idx}" title="针对此句向 AI 提问">AI</button>
            <button class="btn-row-note" data-sent-idx="${idx}" title="对此句添加批注便签">记</button>
          </div>
        </div>
      `;
      })
      .join('');
  }

  function renderTranslationCards(pageNum, paragraphs) {
    dom.transListContainer.innerHTML = '';

    if (paragraphs.length === 0) {
      dom.transListContainer.innerHTML = `
        <div class="empty-state">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18M9 21V9"/></svg>
          <p>当前页面没有检测到可提取的文字段落（可能是扫描页、整页图片或纯图页）。</p>
          <div class="empty-state-actions">
            <button type="button" class="btn-empty-vlm-ocr" id="btnEmptyVlmOcr" title="截取当前页图像并调用多模态视觉模型提取文字或讲解">调用多模态视觉识别当前页</button>
            <button type="button" class="btn-empty-snip-mode" id="btnEmptySnipMode" title="进入框选识别模式，手动框选公式、表格或文字">框选区域识别</button>
          </div>
        </div>`;
      const vlmEmptyBtn = document.getElementById('btnEmptyVlmOcr');
      if (vlmEmptyBtn) {
        vlmEmptyBtn.addEventListener('click', async () => {
          vlmEmptyBtn.disabled = true;
          vlmEmptyBtn.textContent = '正在截取页面...';
          try {
            const shot = await capturePageImage(pageNum);
            if (!shot || !shot.dataUrl) {
              showReaderToast('当前页面图像尚未就绪，请稍候再试', 'warn');
              return;
            }
            openAiAssistantModal({
              selectedText: `第 ${pageNum} 页全页图像（无文本层扫描页）`,
              contextText: '',
              page: pageNum,
              images: [shot.dataUrl],
              noteType: '疑难待查'
            });
          } finally {
            vlmEmptyBtn.disabled = false;
            vlmEmptyBtn.textContent = '调用多模态视觉识别当前页';
          }
        });
      }
      const snipEmptyBtn = document.getElementById('btnEmptySnipMode');
      if (snipEmptyBtn) {
        snipEmptyBtn.addEventListener('click', () => {
          const toolBtn = document.getElementById('snipToolBtn');
          if (toolBtn) toolBtn.click();
          else showReaderToast('请点击顶部工具栏「框选识别」按钮框选目标区域', 'info');
        });
      }
      return;
    }

    const typeBadgeMap = {
      title: '<span class="para-type-tag type-title">论文大标题</span>',
      abstract: '<span class="para-type-tag type-abstract">核心摘要</span>',
      keywords: '<span class="para-type-tag type-keywords">关键词</span>',
      significance: '<span class="para-type-tag type-significance">研究意义</span>',
      heading: '<span class="para-type-tag type-heading">核心章节</span>',
      caption: '<span class="para-type-tag type-caption">图表说明</span>',
      'figure-label': '<span class="para-type-tag type-caption">图形标签</span>',
      table: '<span class="para-type-tag type-table">数据表格</span>',
      algorithm: '<span class="para-type-tag type-algorithm">算法伪代码</span>',
      footnote: '<span class="para-type-tag type-metadata">页面脚注</span>',
      metadata: '<span class="para-type-tag type-metadata">学术元信息</span>',
      body: '<span class="para-type-tag type-body">正文</span>'
    };

    // 图表内部标签（轴标签、图例、子图编号）不送翻译：
    // 模型只会把符号原样吐回来，既没有信息量，还会触发"照搬原文"的假报错。
    const isFigureLabelPara = para => para && (((para.type === 'figure-label') && !para.algorithm) || para.type === 'noise');
    /*
     * 装饰性碎片：只有制表符/控制符/括号装饰，没有任何字母或数字（如 `︷ ︸︸ ︷`、`}`）。
     * 它们是公式/图表的排版残片，既不是正文也没有可翻译内容；不拦掉就会变成一张张空卡片。
     */
    const isDecorativePara = para => {
      const t = String((para && para.cleanText) || '').replace(/\s+/g, '');
      return t.length > 0 && !/[\p{L}\p{N}]/u.test(t);
    };

    // 纯公式/符号段落也一起跳过（判据见 isFormulaLikePara）：
    // 它们是"公式行"不是散文，送翻译只会拿回原文，然后被质量校验判成"疑似未翻译"弹红框。
    // 例外：视觉模型/本地模型给了 LaTeX 的（type=formula）要**生成卡片**——卡片里渲染真公式。
    const hasLatex = p => !!getCanonicalBlockLatex(p);
    /*
     * 【公式卡片的第二条门槛：版面裁图】
     * 有些公式段的 localMath 是垃圾（Xu 2020 p4 式(5): `\parallel^{\parallel\parallel\parallel 2}`），
     * 但它确实是独立成段的公式——只要允许裁图，就不该因为"没有可用 LaTeX"把整段丢掉。
     */
    const canCropFormula = p => formulaAsImageAllowed && !!(p && p.type === 'formula');
    const showFormulaCard = p => hasLatex(p) || canCropFormula(p);
    const skippedFormula = paragraphs.filter(
      p => p && p.type !== 'table' && !p.algorithm &&
        !isFigureLabelPara(p) && !isDecorativePara(p) &&
        (isFormulaLikePara(p) || isFormulaResiduePara(p)) && !showFormulaCard(p)
    );

    // 这些段落**连卡片都不生成**：
    // 1. figure-label / noise / 装饰性碎片（其中 figure-label 已自动汇入对应图表卡片的 AI 解读上下文）
    // 2. 已被合并进父级图表卡片的子表 / 子标题（isAbsorbedChartPara），彻底避免出现重复卡片
    const skippedFigure = paragraphs.filter(p => isFigureLabelPara(p) || isDecorativePara(p));
    const translatableParas = paragraphs.filter(
      p => !isAbsorbedChartPara(p) && (
        isChartExplainPara(p) ||
        (p && !!p.algorithm) ||
        (!isFigureLabelPara(p) && !isDecorativePara(p) &&
        // 公式段本身要出公式卡片，不能被"公式碎片"翻译拦截误伤
        (p.type === 'formula' || !isFormulaResiduePara(p)) &&
        (!isFormulaLikePara(p) || showFormulaCard(p)))
      )
    );

    if (translatableParas.length === 0) {
      dom.transListContainer.innerHTML = `
        <div class="empty-state">
          <p>本页主要是图表/表格与公式内容，没有可对照翻译的正文。</p>
        </div>`;
      return;
    }

    if (skippedFigure.length > 0 || skippedFormula.length > 0) {
      const notice = document.createElement('div');
      notice.className = 'trans-skip-summary';
      const parts = [];
      if (skippedFigure.length > 0) parts.push(`${skippedFigure.length} 段图表/表格内容`);
      if (skippedFormula.length > 0) parts.push(`${skippedFormula.length} 段公式/符号`);
      notice.textContent = `已跳过本页 ${parts.join('、')}（不做翻译）`;
      notice.title = [...skippedFigure, ...skippedFormula]
        .map(p => (p.cleanText || '').slice(0, 40))
        .slice(0, 12)
        .join('\n');
      dom.transListContainer.appendChild(notice);
    }

    /*
     * 公式卡片先同步出 KaTeX（秒出、可读），再异步换成页面裁图。
     * 调度点特意放在 forEach **之前**：rAF 的回调一定跑在这一整段同步建 DOM 之后，
     * 于是既不用关心循环在哪结束，也不会因为中途 return 而漏掉。
     */
    /*
     * 两个开关共用同一个调度点：裁图要渲染整页，本地模型识别也要渲染整页，
     * 分开调度就是渲染两遍（一页 3× 全页 canvas 是很重的一步）。
     * 【必须是 "或" 不是 "与"】只开本地模型的用户（关掉了裁图）以前根本不会走到这里。
     */
    if ((formulaAsImageAllowed || formulaModelEnabled) && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        // 任何异常都只能退回 KaTeX，绝不能冒到 unhandledrejection 里把控制台刷满。
        // 传**全量** paragraphs 而不是 translatableParas：模型要识别的行内公式可能挂在
        // 被过滤掉的段落上（比如整段判成 figure 标签的），按 para.id 查找，多传不影响。
        hydrateFormulaCrops(pageNum, paragraphs)
          .catch(e => console.warn('[Viewer] 公式裁图/识别失败（已退回 KaTeX）:', e));
      });
    }

    translatableParas.forEach((para) => {
      const isChartCard = isChartExplainPara(para);
      const chartMeta = isChartCard ? resolveChartMeta(para) : null;
      const cachedChartExplain = isChartCard ? findCachedChartExplanation(pageNum, para) : null;
      const cachedTrans = isChartCard ? '' : findCachedTranslation(pageNum, para);
      const cachedSentences = isChartCard ? null : findCachedSentences(pageNum, para);

      const card = document.createElement('div');
      card.className = isChartCard ? `trans-card trans-card-chart trans-card-chart-${chartMeta.kind}` : 'trans-card';
      card.id = `transCard_${pageNum}_${para.id}`;
      card.setAttribute('data-para-id', para.id);

      let metaLabel = '';
      if (isChartCard && chartMeta) {
        metaLabel = `<span class="chart-id-chip">${escapeHtml(chartMeta.label)}</span>`;
      } else if (para.type === 'body' && !para.algorithm) {
        metaLabel = `<span class="para-index-tag">正文 第 ${para.bodyIndex || (para.id + 1)} 段</span>`;
      }
      const typeTag = isChartCard && chartMeta
        ? (chartMeta.kind === 'table'
            ? '<span class="para-type-tag type-chart-table">表格解读</span>'
            : '<span class="para-type-tag type-chart-figure">图表解读</span>')
        : (para.algorithm ? typeBadgeMap.algorithm : (typeBadgeMap[para.type] || ''));
      /*
       * 跨页续接标记。
       *
       * 这一段的首句开头那几个词是**上一页**的残句（见 buildAcademicLayout 的 9.6）：
       * 它们参与了翻译，所以必须显示出来，读者才知道中文为什么从半句中间开始讲；
       * 但它们不在本页的文字层里，点首句高亮时只有属于本页的后半截会被框住。
       * 不标出来，读者会以为卡片里的原文和左侧页面显示的不是同一段。
       */
      const continuedTag = !isChartCard && para.continuedFromPage
        ? `<span class="para-type-tag type-continued" title="句首承接第 ${para.continuedFromPage} 页末句；左侧本页只显示属于本页的那部分">⟵ 承接第 ${para.continuedFromPage} 页</span>`
        : '';

      if (isChartCard) {
        card.innerHTML = `
          <div class="trans-card-header trans-card-header-chart">
            <div class="para-meta">
              ${typeTag}
              ${metaLabel}
            </div>
            <div class="card-actions">
              <button class="btn-card-action btn-locate" title="在左侧原件中框选定位此图表">定位</button>
              <button class="btn-card-action btn-card-ai" title="结合此图表与全文上下文继续提问">提问</button>
              <button class="btn-card-action btn-card-note" title="为此图表添加文献笔记">笔记</button>
              <button class="btn-card-action btn-copy-chart-explain" title="复制解读内容">复制</button>
              <button class="btn-card-action btn-chart-reexplain" title="重新解读此图表"><span class="retrans-icon">↻</span> 重解</button>
            </div>
          </div>
          <div class="trans-sentence-pairs trans-chart-container" id="sentencePairs_${pageNum}_${para.id}">
            ${renderCardChartExplainHtml(pageNum, para, cachedChartExplain)}
          </div>
        `;
      } else {
        card.innerHTML = `
          <div class="trans-card-header">
            <div class="para-meta">
              ${metaLabel}
              ${typeTag}
              ${continuedTag}
            </div>
            <div class="card-actions">
              <div class="view-mode-pill">
                <button class="btn-card-mode btn-mode-sentence active" title="逐句双语对照精读模式">逐句精读</button>
                <button class="btn-card-mode btn-mode-paragraph" title="连贯全文通读模式">连贯段落</button>
              </div>
              <button class="btn-card-action btn-locate" title="在左侧原件中居中定位">定位</button>
              <button class="btn-card-action btn-card-ai" title="针对此段向 AI 提问 (快捷键: Q)">问AI</button>
              <button class="btn-card-action btn-card-note" title="为此段落添加文献笔记">笔记</button>
              <button class="btn-card-action btn-copy-card-zh" title="复制中文译文（未翻译时自动翻译）">译文</button>
              <button class="btn-card-action btn-copy-card-en" title="复制英文原文">原文</button>
              <button class="btn-card-action btn-retranslate" title="使用大模型重新翻译此段"><span class="retrans-icon">↻</span> 重译</button>
            </div>
          </div>

          <!-- 混排段落正文里的行内公式由 KaTeX 精准渲染，卡片中公式符号栏已按需去除 -->

          <!-- 模式 A: 逐句双语精读对照模式 (默认推荐，精准对齐) -->
          <div class="trans-sentence-pairs" id="sentencePairs_${pageNum}_${para.id}">
            ${
              para.algorithm
                ? renderCardAlgorithmHtml(para)
                : para.type === 'metadata'
                  ? renderCardMetadataHtml(para)
                  : isFigureLabelPara(para)
                    ? renderFigureLabelNoticeHtml(para)
                    : para.type === 'formula' && (hasLatex(para) || canCropFormula(para))
                      ? renderCardFormulaHtml(para)
                      : renderSentencePairsHtml(para, cachedTrans, cachedSentences)
            }
          </div>

          <!-- 模式 B: 连贯段落模式 (清晰区分英中双栏/双模块) -->
          <div class="trans-fluid-block" id="fluidBlock_${pageNum}_${para.id}" style="display: none;">
            <div class="fluid-section-panel fluid-panel-en">
              <div class="fluid-section-header">
                <div class="fluid-header-left">
                  <span class="fluid-badge fluid-badge-en">EN</span>
                  <span class="fluid-title">英文原文</span>
                </div>
                <div class="fluid-header-tools">
                  <button class="btn-mini-tool btn-fluid-copy-en" title="复制英文原文">复制</button>
                  <button class="btn-mini-tool btn-fluid-locate" title="在原件中定位此段">定位</button>
                </div>
              </div>
              <div class="trans-original" title="点击句子可单独在原件聚焦此句">${formatOriginalParagraph(para)}</div>
            </div>

            <div class="fluid-section-panel fluid-panel-zh">
              <div class="fluid-section-header">
                <div class="fluid-header-left">
                  <span class="fluid-badge fluid-badge-zh">CN</span>
                  <span class="fluid-title">中文学术精译</span>
                </div>
                <div class="fluid-header-tools">
                  <button class="btn-mini-tool btn-fluid-copy-zh" title="复制中文译文">复制</button>
                  <button class="btn-mini-tool btn-fluid-retrans" title="使用大模型重新翻译此段"><span class="retrans-icon">↻</span> 重译</button>
                </div>
              </div>
              <div class="trans-translated" id="transText_${pageNum}_${para.id}" title="点击任意中文句子可在原件精准聚焦对应英文原句">
                ${
                  isFigureLabelPara(para)
                    ? `<div class="trans-skip-note">图表内部标签，未翻译</div>`
                    : para.type === 'metadata' && !cachedTrans
                      ? `<div class="trans-skip-note">作者/机构元信息，保留原文（无需翻译）</div>`
                      : cachedTrans
                        ? formatTranslatedParagraph(cachedTrans, para)
                        : `
                  <div class="trans-skeleton-box active-loading">
                    <div class="skeleton-shimmer-line text-line"></div>
                    <div class="skeleton-shimmer-line text-line short"></div>
                    <div class="skeleton-shimmer-tip"><span class="mini-spinner spinning"></span> 正在翻译...</div>
                  </div>`
                }
              </div>
            </div>
          </div>
        `;
      }

      // 绑定视图模式切换（图表解读卡片不显示逐句/连贯切换）
      const btnModeSentence = card.querySelector('.btn-mode-sentence');
      const btnModeParagraph = card.querySelector('.btn-mode-paragraph');
      const sentencePairsView = card.querySelector('.trans-sentence-pairs');
      const fluidBlockView = card.querySelector('.trans-fluid-block');

      if (btnModeSentence && btnModeParagraph && sentencePairsView && fluidBlockView) {
        btnModeSentence.addEventListener('click', (e) => {
          e.stopPropagation();
          btnModeSentence.classList.add('active');
          btnModeParagraph.classList.remove('active');
          sentencePairsView.style.display = 'flex';
          fluidBlockView.style.display = 'none';
        });

        btnModeParagraph.addEventListener('click', (e) => {
          e.stopPropagation();
          btnModeParagraph.classList.add('active');
          btnModeSentence.classList.remove('active');
          sentencePairsView.style.display = 'none';
          fluidBlockView.style.display = 'flex';
        });
      }

      // 逐句精读行点击事件委托：点击任意句对（无论点中文还是英文），100% 精准高亮对应英文句！
      sentencePairsView.addEventListener('click', (e) => {
        // 图表解读卡片内部按钮、折叠抽屉（details/summary）不触发整卡跳转冲突
        if (e.target.closest('button, summary, details, a')) return;
        /*
         * 图表内部标签的"展开/收起"必须**先**处理并吃掉事件：
         * 否则会继续走到下面的句对高亮分支，点一下"展开"顺带在 PDF 上闪一次高亮（用户会以为点错了）。
         */
        const figToggle = e.target.closest('[data-figlabel-toggle]');
        if (figToggle) {
          e.stopPropagation();
          e.preventDefault();
          toggleFigureLabel(figToggle);
          return;
        }
        const btnRowAi = e.target.closest('.btn-row-ai');
        if (btnRowAi) {
          e.stopPropagation();
          const sentIdx = parseInt(btnRowAi.getAttribute('data-sent-idx'), 10);
          const row = btnRowAi.closest('.sentence-pair-row');
          if (row) {
            highlightSentenceCard(row);
          } else {
            highlightCard(card);
          }
          try {
            focusParagraphOnPdf(para, sentIdx);
          } catch (err) {
            console.warn('[Viewer] focusParagraphOnPdf failed:', err);
          }
          const sentText = (para.sentencesEn && para.sentencesEn[sentIdx]) ? para.sentencesEn[sentIdx].text : para.cleanText;
          openAiAssistantModal({
            selectedText: sentText,
            contextText: para.cleanText,
            page: currentPage,
            // 交出聚焦段落：若这句里含公式，collectFocusMath 会把对应的规范 LaTeX 一并送给模型
            focusPara: para
          });
          return;
        }

        const btnNote = e.target.closest('.btn-row-note');
        if (btnNote) {
          e.stopPropagation();
          const sentIdx = parseInt(btnNote.getAttribute('data-sent-idx'), 10);
          const row = btnNote.closest('.sentence-pair-row');
          if (row) {
            highlightSentenceCard(row);
          } else {
            highlightCard(card);
          }
          focusParagraphOnPdf(para, sentIdx);
          const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
          const rects = getSentenceHighlightRects(para, sentIdx, pageWrapper);
          const sentText = (para.sentencesEn && para.sentencesEn[sentIdx]) ? para.sentencesEn[sentIdx].text : para.cleanText;
          openAnnotationPopover({
            text: sentText,
            page: currentPage,
            rects: rects,
            paraId: para.id,
            anchorRect: btnNote.getBoundingClientRect()
          });
          return;
        }

        const row = e.target.closest('.sentence-pair-row');
        if (!row) {
          highlightCard(card);
          focusParagraphOnPdf(para);
          return;
        }

        e.stopPropagation();
        const sentIdx = parseInt(row.getAttribute('data-sent-idx'), 10);

        // 激活当前行视觉样式（高光选中句子对应的卡片，每次只能亮一个，绝不高亮整个段落）
        highlightSentenceCard(row);

        // 在 PDF 原件上精准绘制该句高光
        focusParagraphOnPdf(para, sentIdx);
      });

      // 连贯段落视图点击事件：点击中文或英文句子，双向 100% 精准联动对应原文与高亮！
      if (fluidBlockView) {
        fluidBlockView.addEventListener('click', (e) => {
          const enSpan = e.target.closest('.en-sentence');
          const zhSpan = e.target.closest('.zh-sentence');
          const targetSpan = enSpan || zhSpan;
          if (targetSpan) {
            e.stopPropagation();
            const sentIdx = parseInt(targetSpan.getAttribute('data-sent-idx'), 10);
            clearSentenceHighlights();
            if (activeHighlightCard) {
              activeHighlightCard.classList.remove('highlight-active');
              activeHighlightCard.classList.remove('trans-flash-highlight');
              activeHighlightCard = null;
            }
            targetSpan.classList.add('sentence-matched');
            const twin = enSpan
              ? card.querySelector(`.zh-sentence[data-sent-idx="${sentIdx}"]`)
              : card.querySelector(`.en-sentence[data-sent-idx="${sentIdx}"]`);
            if (twin) twin.classList.add('sentence-matched');

            focusParagraphOnPdf(para, sentIdx);
          } else {
            highlightCard(card);
            clearSentenceHighlights();
            focusParagraphOnPdf(para);
          }
        });
      }

      // 卡片通用定位按钮
      card.querySelector('.btn-locate').addEventListener('click', (e) => {
        e.stopPropagation();
        clearSentenceHighlights();
        highlightCard(card);
        focusParagraphOnPdf(para);
      });

      const btnCardNote = card.querySelector('.btn-card-note');
      if (btnCardNote) {
        btnCardNote.addEventListener('click', (e) => {
          e.stopPropagation();
          highlightCard(card);
          focusParagraphOnPdf(para);
          const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
          const rects = getParagraphHighlightRects(para, pageWrapper);
          openAnnotationPopover({
            text: para.cleanText,
            page: currentPage,
            rects: rects,
            paraId: para.id,
            anchorRect: btnCardNote.getBoundingClientRect()
          });
        });
      }

      // 复制英文原文通用函数
      const copyEnFn = (btn) => {
        navigator.clipboard.writeText(para.cleanText);
        const origText = btn.innerHTML;
        btn.innerHTML = '✅ 已复制';
        btn.classList.add('btn-copied-success');
        setTimeout(() => {
          btn.innerHTML = origText;
          btn.classList.remove('btn-copied-success');
        }, 1800);
        vscode.postMessage({ type: 'showInfo', message: `已复制第 ${para.bodyIndex || (para.id + 1)} 段英文原文到剪贴板` });
      };

      // 复制中文译文 / 快速查看或触发翻译
      const copyZhFn = (btn) => {
        const curTrans = findCachedTranslation(pageNum, para);
        if (curTrans && !curTrans.startsWith('[翻译出错') && !curTrans.startsWith('[暂无网络')) {
          const v2Copy = getV2();
          const cleanCopy = (v2Copy && Array.isArray(para.inlineMathTokens) && para.inlineMathTokens.length > 0)
            ? v2Copy.restorePlaceholdersToMarkdownLatex(curTrans, para.inlineMathTokens)
            : curTrans;
          navigator.clipboard.writeText(cleanCopy);
          const origText = btn.innerHTML;
          btn.innerHTML = '✅ 已复制';
          btn.classList.add('btn-copied-success');
          setTimeout(() => {
            btn.innerHTML = origText;
            btn.classList.remove('btn-copied-success');
          }, 1800);
          vscode.postMessage({ type: 'showInfo', message: `已复制第 ${para.bodyIndex || (para.id + 1)} 段中文译文到剪贴板` });

          // 连贯段落模式下，平滑滚动至译文并微光闪烁提示
          const transEl = document.getElementById(`transText_${pageNum}_${para.id}`);
          if (transEl) {
            transEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            transEl.classList.add('trans-flash-highlight');
            setTimeout(() => transEl.classList.remove('trans-flash-highlight'), 1200);
          }
        } else {
          // 尚未翻译或翻译错误：自动发起翻译并给用户反馈
          triggerParagraphTranslate(pageNum, para, false);
          vscode.postMessage({ type: 'showInfo', message: `正在为您请求翻译第 ${para.bodyIndex || (para.id + 1)} 段，请稍候...` });
          const transEl = document.getElementById(`transText_${pageNum}_${para.id}`);
          if (transEl) {
            transEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }
      };

      // 重新翻译处理
      const retransFn = (btn) => {
        card.querySelectorAll('.btn-retranslate, .btn-fluid-retrans').forEach(b => {
          b.classList.add('is-loading');
          b.disabled = true;
          const icon = b.querySelector('.retrans-icon') || b;
          icon.classList.add('spinning');
        });

        vscode.postMessage({
          type: 'showInfo',
          message: `正在使用大模型重新翻译第 ${para.bodyIndex || (para.id + 1)} 段，请稍候...`
        });

        triggerParagraphTranslate(pageNum, para, true);

        const transEl = document.getElementById(`transText_${pageNum}_${para.id}`);
        if (transEl) {
          transEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      };

      // 绑定头部按钮
      const btnAi = card.querySelector('.btn-card-ai');
      if (btnAi) {
        btnAi.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (isChartCard && chartMeta) {
            const cachedEx = findCachedChartExplanation(pageNum, para);
            let imgUrl = '';
            if (visionConfigured) {
              try {
                imgUrl = await cropChartImageDataUrl(pageNum, para);
              } catch (err) {
                imgUrl = '';
              }
            }
            const contextPieces = [
              `【${chartMeta.label}】`,
              chartMeta.captionText ? `原图注/表注：\n${chartMeta.captionText}` : '',
              chartMeta.tableMarkdown ? `表格数据：\n${chartMeta.tableMarkdown}` : '',
              Array.isArray(chartMeta.figureLabels) && chartMeta.figureLabels.length > 0
                ? `图内标签：${chartMeta.figureLabels.join(' | ')}`
                : '',
              cachedEx && cachedEx.text ? `已有解读：\n${cachedEx.text}` : ''
            ].filter(Boolean);
            openAiAssistantModal({
              selectedText: `${chartMeta.label}${chartMeta.captionText ? ` — ${chartMeta.captionText}` : ''}`.slice(0, 600),
              contextText: contextPieces.join('\n\n'),
              page: pageNum,
              focusPara: para,
              images: imgUrl && visionConfigured ? [imgUrl] : [],
              noteType: '疑难待查'
            });
            return;
          }
          // 公式段落的提问默认就聚焦公式本身：问题模板换成"逐符号 + 小例子"，
          // 并显式交出 focusPara，让 collectFocusMath 取到规范 LaTeX（modelLatex || visionLatex）。
          const isFormulaPara = para.type === 'formula' || !!getCanonicalBlockLatex(para);
          openAiAssistantModal({
            selectedText: (para.tableMarkdown || para.cleanText || '').slice(0, 600),
            contextText: para.tableMarkdown || para.cleanText,
            page: pageNum,
            focusPara: para,
            noteType: isFormulaPara ? '公式' : '疑难待查'
          });
        });
      }

      const btnCopyChartExplain = card.querySelector('.btn-copy-chart-explain');
      if (btnCopyChartExplain) {
        btnCopyChartExplain.addEventListener('click', (e) => {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const cachedEx = findCachedChartExplanation(pageNum, target);
          const copyText = (cachedEx && cachedEx.text) || (chartMeta && chartMeta.captionText) || target.cleanText || '';
          if (copyText) {
            navigator.clipboard
              .writeText(copyText)
              .then(() => showReaderToast(cachedEx && cachedEx.text ? '已复制图表解读' : '已复制原始图注'))
              .catch(() => showReaderToast('复制失败，请手动复制'));
          }
        });
      }

      const btnChartReexplain = card.querySelector('.btn-chart-reexplain');
      if (btnChartReexplain) {
        btnChartReexplain.addEventListener('click', (e) => {
          e.stopPropagation();
          btnChartReexplain.classList.add('is-loading');
          btnChartReexplain.disabled = true;
          const icon = btnChartReexplain.querySelector('.retrans-icon');
          if (icon) icon.classList.add('spinning');
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          delete target._lastChartCropDataUrl;
          triggerChartExplain(pageNum, target, true);
        });
      }

      const btnCopyZh = card.querySelector('.btn-copy-card-zh');
      if (btnCopyZh) btnCopyZh.addEventListener('click', (e) => { e.stopPropagation(); copyZhFn(btnCopyZh); });

      const btnCopyEn = card.querySelector('.btn-copy-card-en');
      if (btnCopyEn) btnCopyEn.addEventListener('click', (e) => { e.stopPropagation(); copyEnFn(btnCopyEn); });

      const btnRetrans = card.querySelector('.btn-retranslate');
      if (btnRetrans) btnRetrans.addEventListener('click', (e) => { e.stopPropagation(); retransFn(btnRetrans); });

      // 绑定内联按钮
      const btnFluidCopyEn = card.querySelector('.btn-fluid-copy-en');
      if (btnFluidCopyEn) btnFluidCopyEn.addEventListener('click', (e) => { e.stopPropagation(); copyEnFn(btnFluidCopyEn); });

      const btnFluidLocate = card.querySelector('.btn-fluid-locate');
      if (btnFluidLocate) btnFluidLocate.addEventListener('click', (e) => {
        e.stopPropagation();
        highlightCard(card);
        focusParagraphOnPdf(para);
      });

      const btnFluidCopyZh = card.querySelector('.btn-fluid-copy-zh');
      if (btnFluidCopyZh) btnFluidCopyZh.addEventListener('click', (e) => { e.stopPropagation(); copyZhFn(btnFluidCopyZh); });

      const btnFluidRetrans = card.querySelector('.btn-fluid-retrans');
      if (btnFluidRetrans) btnFluidRetrans.addEventListener('click', (e) => { e.stopPropagation(); retransFn(btnFluidRetrans); });

      // 绑定卡片内重试按钮委托
      card.addEventListener('click', async (e) => {
        const retryBtn = e.target.closest('.btn-retry-trans');
        if (retryBtn) {
          e.stopPropagation();
          retransFn(retryBtn);
        }

        /*
         * 公式卡片上的按钮：围绕"这条公式本身"。
         * · 讲透这条公式 → 带着**规范 LaTeX** 问 AI（focusPara 让 collectFocusMath 拿得到 modelLatex / visionLatex）；
         * · VLM 识别 → 若自动裁图未开启则现场现裁一次原图，送 VLM 精校 LaTeX；
         * · 复制 LaTeX → 复制规范 LaTeX 源码。
         */
        const askBtn = e.target.closest('.btn-formula-ask');
        if (askBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const imgEl = card.querySelector('img.formula-crop-img');
          let imgUrl = target._lastCropDataUrl || (imgEl && imgEl.src ? imgEl.src : '');
          if (!imgUrl && visionConfigured) {
            imgUrl = await ensureParaFormulaCropDataUrl(pageNum, target);
          }
          const canon = getCanonicalBlockLatex(target);
          openAiAssistantModal({
            selectedText: `${canon || target.cleanText || ''}`,
            contextText: target.cleanText || '',
            page: pageNum,
            focusPara: target,
            images: imgUrl && visionConfigured ? [imgUrl] : [],
            noteType: '公式'
          });
          return;
        }
        const vlmOcrBtn = e.target.closest('.btn-formula-vlm-ocr');
        if (vlmOcrBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const imgEl = card.querySelector('img.formula-crop-img');
          let imgUrl = target._lastCropDataUrl || (imgEl && imgEl.src ? imgEl.src : '');
          if (!imgUrl) {
            imgUrl = await ensureParaFormulaCropDataUrl(pageNum, target);
          }
          if (!imgUrl) {
            showReaderToast('公式原图裁切失败，请使用顶部「框选识别」手动框选', 'warn');
            return;
          }
          const reqId = `fcard_ocr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          vlmOcrBtn.disabled = true;
          vlmOcrBtn.textContent = '识别中...';
          cardFormulaOcrPending.set(reqId, { page: pageNum, paraId: target.id, btn: vlmOcrBtn });
          vscode.postMessage({
            type: 'requestSnipRecognition',
            requestId: reqId,
            mode: 'latex',
            imageDataUrl: imgUrl,
            localHintLatex: getCanonicalBlockLatex(target),
            page: pageNum,
            paraIndex: target.id
          });
          return;
        }
        const copyLatexBtn = e.target.closest('.btn-formula-copy');
        if (copyLatexBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const tex = copyLatexBtn.getAttribute('data-latex') || getCanonicalBlockLatex(target);
          if (tex) {
            navigator.clipboard
              .writeText(tex)
              .then(() => showReaderToast('已复制 LaTeX 源码'))
              .catch(() => showReaderToast('复制失败，请手动选中公式'));
          } else {
            showReaderToast('此公式尚未提取可复制的 LaTeX', 'info');
          }
          return;
        }
        const copyTableMdBtn = e.target.closest('.btn-table-copy-md');
        if (copyTableMdBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const targetMeta = resolveChartMeta(target);
          const md = String((targetMeta && targetMeta.tableMarkdown) || target.tableMarkdown || target.cleanText || '').trim();
          if (md) {
            navigator.clipboard
              .writeText(md)
              .then(() => showReaderToast('已复制 Markdown 表格'))
              .catch(() => showReaderToast('复制失败，请手动复制'));
          }
          return;
        }
        const explainNowBtn = e.target.closest('.btn-chart-explain-now');
        if (explainNowBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          delete target._lastChartCropDataUrl;
          triggerChartExplain(pageNum, target, true);
          return;
        }
        const visionUpgradeBtn = e.target.closest('.btn-chart-vision-upgrade');
        if (visionUpgradeBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          delete target._lastChartCropDataUrl;
          triggerChartExplain(pageNum, target, true);
          return;
        }
        const visionTipBtn = e.target.closest('.btn-chart-vision-tip');
        if (visionTipBtn) {
          e.stopPropagation();
          vscode.postMessage({ type: 'openVisionSettings' });
          return;
        }
        const chartOpenSettingsBtn = e.target.closest('.btn-chart-open-settings');
        if (chartOpenSettingsBtn) {
          e.stopPropagation();
          vscode.postMessage({ type: 'openSettings' });
          return;
        }
        const askTableBtn = e.target.closest('.btn-table-ask');
        if (askTableBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const targetMeta = resolveChartMeta(target);
          const md = String((targetMeta && targetMeta.tableMarkdown) || target.tableMarkdown || target.cleanText || '').trim();
          openAiAssistantModal({
            selectedText: md.slice(0, 1200),
            contextText: md,
            page: pageNum,
            focusPara: target,
            noteType: '疑难待查'
          });
          return;
        }
        const copyAlgoBtn = e.target.closest('.btn-algo-copy');
        if (copyAlgoBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const code = String(target.cleanText || '').trim();
          if (code) {
            navigator.clipboard
              .writeText(code)
              .then(() => showReaderToast('已复制算法伪代码'))
              .catch(() => showReaderToast('复制失败，请手动复制'));
          }
          return;
        }
        const askAlgoBtn = e.target.closest('.btn-algo-ask');
        if (askAlgoBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const code = String(target.cleanText || '').trim();
          openAiAssistantModal({
            selectedText: code.slice(0, 1200),
            contextText: code,
            page: pageNum,
            focusPara: target,
            noteType: '疑难待查'
          });
          return;
        }
        const copyMetaBtn = e.target.closest('.btn-meta-copy');
        if (copyMetaBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          const metaText = String(target.cleanText || '').trim();
          if (metaText) {
            navigator.clipboard
              .writeText(metaText)
              .then(() => showReaderToast('已复制作者与机构信息'))
              .catch(() => showReaderToast('复制失败，请手动复制'));
          }
          return;
        }
        const locateMetaBtn = e.target.closest('.btn-meta-locate');
        if (locateMetaBtn) {
          e.stopPropagation();
          const target = currentParagraphs.find(pp => pp && pp.id === para.id) || para;
          focusParagraphOnPdf(target);
          return;
        }
      });

      dom.transListContainer.appendChild(card);
    });

    // 自动并发触发本页未缓存的图表/表格解读卡片（若正在等待视觉定位图表框，则待定位回包后再用完整裁图派发）
    if (autoExplainCharts && llmConfigured && !visionChartLocatePending.has(pageNum)) {
      const unCachedCharts = translatableParas.filter(
        p => isChartExplainPara(p) && !findCachedChartExplanation(pageNum, p)
      );
      if (unCachedCharts.length > 0) {
        setTimeout(() => {
          if (currentPage !== pageNum || visionChartLocatePending.has(pageNum)) return;
          unCachedCharts.forEach(cp => {
            triggerChartExplain(pageNum, cp, false);
          });
        }, 60);
      }
    }

    // 智能并发平滑翻译队列
    // 这里放 6 路是为了让扩展侧有机会把请求合并成一次 API 调用
    // （免费档 Key 的瓶颈是每分钟请求数，逐段发必然 429，越翻越慢）。
    // 扩展侧仍有自己的并发闸门，真正同时打 API 的次数受 academicReader.translateConcurrency 控制。
    const unCachedParas = paragraphs.filter(
      // 图表标签、页眉页脚与**独立公式块**都不进翻译队列：送过去只会拿回原文残渣
      p => !findCachedTranslation(pageNum, p) && !isUntranslatablePara(p) && !isFormulaLikePara(p)
    );
    let qIdx = 0;
    let activeWorkers = 0;
    let lastQueueProgressAt = Date.now();
    const MAX_CONCURRENT = 6;

    window._academicTransNext = function() {
      lastQueueProgressAt = Date.now();
      activeWorkers = Math.max(0, activeWorkers - 1);
      while (activeWorkers < MAX_CONCURRENT && qIdx < unCachedParas.length) {
        const nextP = unCachedParas[qIdx++];
        activeWorkers++;
        triggerParagraphTranslate(pageNum, nextP);
      }
    };

    // 启动初始并发 (2 路)
    while (activeWorkers < MAX_CONCURRENT && qIdx < unCachedParas.length) {
      const nextP = unCachedParas[qIdx++];
      activeWorkers++;
      triggerParagraphTranslate(pageNum, nextP);
    }

    // 防卡死看门狗（已修复）：
    // 旧版每 8 秒无条件把 activeWorkers 清零再放 2 路请求，等于废掉 MAX_CONCURRENT 上限——
    // 池里旧请求还在飞，于是同一批段落被反复重复请求（重复计费），UI 上呈现"假进度"。
    // 现在只在"确实长时间毫无进展"时释放 1 个槽位，绝不清零。
    if (window._academicQueueWatchdog) clearInterval(window._academicQueueWatchdog);
    window._academicQueueWatchdog = setInterval(() => {
      if (qIdx >= unCachedParas.length && activeWorkers <= 0) {
        clearInterval(window._academicQueueWatchdog);
        window._academicQueueWatchdog = null;
        return;
      }
      if (qIdx >= unCachedParas.length) return;
      if (Date.now() - lastQueueProgressAt < 45000) return; // 45 秒内有过进展就不干预
      lastQueueProgressAt = Date.now();
      activeWorkers = Math.max(0, activeWorkers - 1);
      if (typeof window._academicTransNext === 'function') window._academicTransNext();
    }, 15000);

    if (currentRightView === 'article') {
      renderArticleFlow(pageNum, paragraphs);
    }
  }

  // ====================== 沉浸式全文对照流排版 (Nature/Web 级排版) ======================
  function renderArticleFlow(pageNum, paragraphs) {
    if (!dom.articleFlowContainer) return;
    dom.articleFlowContainer.innerHTML = '';

    if (!paragraphs || paragraphs.length === 0) {
      dom.articleFlowContainer.innerHTML = `
        <div class="empty-state">
          <p>当前页面没有可提取的正文段落。</p>
        </div>`;
      return;
    }

    const typeBadgeMap = {
      title: '论文标题',
      abstract: '摘要',
      keywords: '关键词',
      significance: '研究意义',
      heading: '章节',
      caption: '图表说明',
      metadata: '元信息',
      body: '正文'
    };

    paragraphs.forEach((para, idx) => {
      if (isFigureLabelPara(para) || isAbsorbedChartPara(para)) return;
      const isChart = isChartExplainPara(para);
      const chartMeta = isChart ? resolveChartMeta(para) : null;
      const cachedChart = isChart ? findCachedChartExplanation(pageNum, para) : null;
      const cachedTrans = isChart ? '' : findCachedTranslation(pageNum, para);

      const section = document.createElement('div');
      section.className = isChart ? 'article-section-card article-section-chart' : 'article-section-card';

      const tagLabel = isChart && chartMeta
        ? `${chartMeta.kind === 'table' ? '表格解读' : '图表解读'} · ${escapeHtml(chartMeta.label)}`
        : (typeBadgeMap[para.type] || `段落 #${idx + 1}`);
      const enHtml = isChart && chartMeta
        ? (chartMeta.captionText ? `<div class="chart-fallback-caption">${escapeHtml(chartMeta.captionText)}</div>` : '')
        : `<div class="article-section-en">${renderParaEnHtml(para.cleanText, para)}</div>`;
      const zhHtml = isChart
        ? (cachedChart && cachedChart.text
            ? `<div class="markdown-body">${renderMarkdownToHtml(cachedChart.text)}</div>`
            : `<span class="trans-loading"><span class="mini-spinner"></span> 正在解读...</span>`)
        : (cachedTrans
            ? renderZhWithMath(cachedTrans, para)
            : `<span class="trans-loading"><span class="mini-spinner"></span> 正在请求翻译...</span>`);

      section.innerHTML = `
        <div class="article-section-header">
          <span class="article-section-tag">${tagLabel}</span>
          <div class="card-actions">
            <button class="btn-card-action btn-locate-flow" title="在左侧原件中居中定位">定位</button>
            <button class="btn-card-action btn-copy-flow-en" title="复制英文">原文</button>
            <button class="btn-card-action btn-copy-flow-zh" title="${isChart ? '复制解读' : '复制中文'}">${isChart ? '解读' : '译文'}</button>
          </div>
        </div>
        ${enHtml}
        <div class="article-section-zh" id="flowTrans_${pageNum}_${para.id}">
          ${zhHtml}
        </div>
      `;

      section.querySelector('.btn-locate-flow').addEventListener('click', () => {
        focusParagraphOnPdf(para);
      });

      section.querySelector('.btn-copy-flow-en').addEventListener('click', () => {
        navigator.clipboard.writeText((chartMeta && chartMeta.captionText) || para.cleanText || '');
        vscode.postMessage({ type: 'showInfo', message: '已复制英文原文到剪贴板' });
      });

      section.querySelector('.btn-copy-flow-zh').addEventListener('click', () => {
        if (isChart) {
          const ex = findCachedChartExplanation(pageNum, para);
          if (ex && ex.text) {
            navigator.clipboard.writeText(ex.text);
            vscode.postMessage({ type: 'showInfo', message: '已复制图表解读到剪贴板' });
          }
          return;
        }
        const curTrans = findCachedTranslation(pageNum, para);
        if (curTrans) {
          const v2Copy = getV2();
          const cleanCopy = (v2Copy && Array.isArray(para.inlineMathTokens) && para.inlineMathTokens.length > 0)
            ? v2Copy.restorePlaceholdersToMarkdownLatex(curTrans, para.inlineMathTokens)
            : curTrans;
          navigator.clipboard.writeText(cleanCopy);
          vscode.postMessage({ type: 'showInfo', message: '已复制中文译文到剪贴板' });
        }
      });

      dom.articleFlowContainer.appendChild(section);
    });
  }

  function formatOriginalParagraph(para) {
    /*
     * 隐式双列符号表（8.8 合并出来的 NOMENCLATURE 块）：原文栏按版面裁图显示。
     * 普通正文与行内公式混排段保持按句切分与 KaTeX 行内公式渲染，确保点击句子高亮可用。
     */
    if (formulaAsImageAllowed && para.notationTable) {
      return `<div class="para-crop" data-crop-para="${String(para.id)}">${renderParaEnHtml(para.cleanText, para)}</div>`;
    }
    if (!para.sentencesEn || para.sentencesEn.length === 0) {
      return renderParaEnHtml(para.cleanText, para);
    }
    return para.sentencesEn
      .map(
        (s, idx) =>
          `<span class="en-sentence" data-sent-idx="${idx}" title="点击在原件中单独高亮此句">${renderParaEnHtml(
            s.text,
            para,
            s.startIdx
          )}</span>`
      )
      .join(' ');
  }

  function formatTranslatedParagraph(transText, para) {
    if (!transText) return '';

    const pageNum = currentPage;
    const cacheKey = getParaCacheKey(pageNum, para);
    const cached =
      (paperData.sentenceTranslations && paperData.sentenceTranslations[cacheKey]) || para.sentenceTranslations;
    const enSentences = para.sentencesEn || [];
    const aligned =
      Array.isArray(cached) &&
      enSentences.length > 0 &&
      cached.length === enSentences.length &&
      !cached.some(s => !s || !s.trim());

    // 只有真的逐句对齐了，才把中文切成可点击的句子。
    // 否则只渲染整段译文——不再用中文标点猜切分，然后让「点中文跳英文」跳到错误的句子。
    // 【译文也要走公式渲染】译文里的公式现在是 $...$ LaTeX 或 ⟦...⟧ 协议标记，
    // 统一走 renderZhWithMath 配对本地/视觉 LaTeX 并交由 KaTeX 渲染。
    if (!aligned) {
      return `<div class="zh-paragraph-plain">${renderZhWithMath(transText, para)}</div>`;
    }

    return cached
      .map(
        (s, idx) =>
          `<span class="zh-sentence" data-sent-idx="${idx}" title="点击在原件中单独高亮此句">${renderZhWithMath(
            s,
            para
          )}</span>`
      )
      .join(' ');
  }

  /**
   * 翻译看门狗：宿主端把空文本请求丢掉、或扩展宿主中途重启时，翻译回包永远不来，
   * 前端就会一直停在"正在翻译..."。超过这个时间还没有回包，就把骨架换成可重试的错误框。
   * 时间要比宿主的总超时（批量 240s）短，用户不必等四分钟才知道卡住了。
   */
  const TRANSLATION_WATCHDOG_MS = 30000;
  const TRANSLATION_MAX_RETRIES = 2;
  const translationWatchdogs = new Map();
  const translationRetryCount = new Map();

  function clearTranslationWatchdog(key) {
    const timer = translationWatchdogs.get(key);
    if (timer) {
      clearTimeout(timer);
      translationWatchdogs.delete(key);
    }
  }

  /**
   * 混排段落（正文 + 公式同排，8.7 合并出来的视觉行）送翻译前的清洗。
   *
   * 【为什么必须清洗】这类段落的 cleanText 是"文本层阅读顺序"：
   *   `…measurements. ∥ ∥ z t dij − ∥ ∥ Vk x ˆ t i … is the residual of distance …`
   * 模型会把公式和紧邻的英文一起括进 `⟦…⟧`（实测 Xu 2020 p4 的译文就变成
   * 「⟦… is the residual of detection …⟧」原样贴在中文里）。把公式片段换成
   * `⟦公式⟧` 后，模型只需要翻译剩下的散文，译文里也只剩一个干净的公式占位。
   *
   * 不参与任何坐标/高亮：只改**送翻译的文本**，cacheKey 仍按原始 cleanText 算。
   */
  /*
   * CMMIB10 等 LaTeX 数学字体的 ToUnicode 会把 ε 映射成控制字符 U+000F。
   * 不归一化的话：翻译模型会收到一个不可见控制符（实测译成 "p 0"），
   * 渲染端也无法把 ⟦p (ε)⟧ 匹配回 `p(\u000f)` 的 LaTeX。
   */
  function normalizeMathGlyphs(s) {
    return String(s == null ? '' : s).replace(/\u000f/g, 'ε');
  }
  function normalizeMathLatex(s) {
    return String(s == null ? '' : s).replace(/\u000f/g, '\\epsilon');
  }

  /*
   * 翻译模型偶尔会漏掉 ⟦…⟧ 占位符，直接把 `\leftarrow` / `\nabla_{\theta,\phi}`
   * 写进中文（实测 Algorithm 1 那一整段）。这些裸 LaTeX 命令进入 HTML 后
   * 既不会渲染、又极其扎眼，所以在渲染前做一次保守的"去命令化"。
   *
   * 只处理公式定界符**之外**的文字：⟦…⟧ 与 $…$ 里的内容交给 KaTeX，不能碰。
   */
  function sanitizeBareLatex(text) {
    const MAP = {
      leftarrow: '←', rightarrow: '→', to: '→', gets: '←', leftrightarrow: '↔',
      nabla: '∇', partial: '∂', int: '∫', iint: '∬', prod: '∏', sum: '∑',
      sqrt: '√', infty: '∞', pm: '±', mp: '∓', times: '×', cdot: '·',
      le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', approx: '≈', sim: '∼',
      theta: 'θ', phi: 'φ', varphi: 'φ', epsilon: 'ε', varepsilon: 'ε',
      mu: 'μ', sigma: 'σ', lambda: 'λ', alpha: 'α', beta: 'β', gamma: 'γ',
      delta: 'δ', omega: 'ω', pi: 'π', rho: 'ρ', tau: 'τ', psi: 'ψ',
      log: 'log', exp: 'exp', min: 'min', max: 'max',
      mathbb: '', mathcal: '', mathrm: '', text: '', left: '', right: '',
      big: '', Big: '', bigg: '', Bigg: '', displaystyle: ''
    };
    const mapRun = s => String(s || '').replace(/\\([A-Za-z]+)(?:\{([^{}]*)\})?/g, (m, cmd, arg) => {
      if (cmd === 'tilde' && arg) return arg + '\u0303';
      if (cmd === 'hat' && arg) return arg + '\u0302';
      if (cmd === 'bar' && arg) return arg + '\u0304';
      if (cmd === 'vec' && arg) return arg + '\u20d7';
      if (Object.prototype.hasOwnProperty.call(MAP, cmd)) return MAP[cmd] + (arg || '');
      // 不认识的命令：保留花括号里的内容（如 \mathrm{KL} → KL），命令名本身丢掉
      return arg || '';
    });
    let out = '';
    let last = 0;
    const re = /(\u27e6[\s\S]*?\u27e7|\$[^$]*\$)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      out += mapRun(text.slice(last, m.index)) + m[0];
      last = re.lastIndex;
    }
    return out + mapRun(text.slice(last));
  }

  function buildMergedMathTranslateInput(para) {
    if (!para || para.notationTable) return null;
    const stripFootnoteMarker = s =>
      para.type === 'footnote' ? String(s == null ? '' : s).replace(/^\s*\d{1,2}\s+/, '') : String(s == null ? '' : s);
    const raw = stripFootnoteMarker(normalizeMathGlyphs(para.cleanText)).trim();
    if (!raw) return null;
    /*
     * 将本段已由数学层精确定位的多字符复杂公式片段（含上下标或命令）预先用 `⟦...⟧` 包裹，
     * 内部保留公式原始文本（绝不再替换成无意义的 `⟦公式⟧` 占位词）：
     *   1) 翻译模型看到明确的 `⟦...⟧` 边界后，不会把紧邻的英文正文（如 is the residual of...）吞进括号；
     *   2) 单字母变量（L / D / S / i / j / k / t）保持原样，不再变成满屏的「⟨公式⟩」；
     *   3) 译文返回后，renderZhWithMath 能用括号内的原始公式文本 100% 精确命中 para.segments 的规范 LaTeX；
     *   4) 按 para.sentencesEn 逐句映射，严格保持句数一致，确保逐句对齐不失效。
     */
    const mathSegs = (Array.isArray(para.segments) ? para.segments : [])
      .filter(s => {
        if (!s || s.kind !== 'math') return false;
        const t = normalizeMathGlyphs(s.text).trim();
        const latex = normalizeMathLatex(s.latex).trim();
        if (!t) return false;
        /*
         * 旧规则只包"≥4 字符且含上下标/命令"的式子，于是 ∫ / ∏ / ∑ / p (ε) 这些
         * 短公式残渣原样喂给模型 —— 模型会把它们当正文改写（实测 `∫ z=g_{phi}(x)`、
         * `p 0` 全是这么来的）。这里补三类：
         *   · 大算子/数学符号（∫∏∑∇∂√…）；
         *   · 含控制字符（CMMIB 的 ε 被映射成 U+000F）；
         *   · latex 明确是 \int / \prod / \sum … 的。
         * 单字母变量（L / D / i / j / k / t）仍然不包，避免满屏 ⟦i⟧。
         */
        const OP_GLYPH_RE = /[∫∏∑∇∂√∞±×÷≤≥≈≠∼→←↔]/;
        return (
          ((t.length >= 4 || /[_^]/.test(latex)) && /[_^\\]/.test(latex)) ||
          OP_GLYPH_RE.test(t) ||
          /[\u0000-\u001f]/.test(String(s.text || '')) ||
          /^\\(int|prod|sum|nabla|partial|sqrt|infty|pm|times|cdot|leq|geq|approx|neq|sim|rightarrow|leftarrow)$/.test(latex)
        );
      })
      .map(s => normalizeMathGlyphs(s.text).trim())
      .sort((a, b) => b.length - a.length);
    if (mathSegs.length === 0) return null;
    const wrapOne = src => {
      let out = String(src || '');
      const stashed = [];
      mathSegs.forEach(m => {
        if (!m) return;
        let searchFrom = 0;
        for (;;) {
          const idx = out.indexOf(m, searchFrom);
          if (idx < 0) break;
          const token = `\u0000M${stashed.length}\u0000`;
          stashed.push(`⟦${m}⟧`);
          out = out.slice(0, idx) + token + out.slice(idx + m.length);
          searchFrom = idx + token.length;
        }
      });
      return out.replace(/\u0000M(\d+)\u0000/g, (_, i) => stashed[Number(i)]);
    };
    const baseSentences =
      Array.isArray(para.sentencesEn) && para.sentencesEn.length > 0
        ? para.sentencesEn.map(s => stripFootnoteMarker(normalizeMathGlyphs(s.text)))
        : splitEnglishSentencesSmart(raw).map(s => s.text);
    const sentences = baseSentences.map(wrapOne);
    const text = sentences.join(' ');
    return { text, sentences };
  }

  function triggerParagraphTranslate(pageNum, para, force = false) {
    if (!para) return;

    /*
     * 空文本 / 公式符号片段不送翻译。
     *
     * 宿主 enqueueTranslate 对 `!text.trim()` 是**直接 return**（不回包），
     * 公式片段送过去又会被宿主当成非叙述内容原样返回；前者会让卡片永远转圈。
     * 这里先挡掉，并给用户一个明确的"未翻译"说明。
     */
    // 图表/表格卡片改走 AI 深度解读，绝不进入普通翻译队列
    if (isAbsorbedChartPara(para) || isChartExplainPara(para)) {
      if (isChartExplainPara(para)) {
        triggerChartExplain(pageNum, para, force);
      }
      if (typeof window._academicTransNext === 'function') window._academicTransNext();
      return;
    }

    const translateText = String(para.cleanText || '').trim();
    if (!translateText || para.type === 'table' || para.algorithm || (para.type === 'metadata' && !force) || isFormulaLikePara(para) || isFormulaResiduePara(para)) {
      translationRetryCount.delete(getParaCacheKey(pageNum, para));
      const skipMsg = para.type === 'table'
        ? '图表/表格内容，已改由图表解读卡片展示（无需逐句翻译）'
        : para.algorithm
          ? '算法伪代码内容，已按代码块展示（无需翻译）'
          : para.type === 'metadata'
            ? '作者/机构元信息，保留原文（无需翻译）'
            : '公式/符号片段，未翻译';
      const skipHtml = `<div class="trans-skip-note">${skipMsg}</div>`;
      const pairsEl = document.getElementById(`sentencePairs_${pageNum}_${para.id}`);
      const textEl = document.getElementById(`transText_${pageNum}_${para.id}`);
      if (pairsEl && para.type !== 'table' && !para.algorithm && para.type !== 'metadata') pairsEl.innerHTML = skipHtml;
      if (textEl) textEl.innerHTML = skipHtml;
      if (typeof window._academicTransNext === 'function') window._academicTransNext();
      return;
    }

    // 图表内部标签不翻译（手动点"重译"也一样）：模型只会把符号原样返回
    if (para.type === 'figure-label') {
      const pairsEl = document.getElementById(`sentencePairs_${pageNum}_${para.id}`);
      if (pairsEl) pairsEl.innerHTML = renderFigureLabelNoticeHtml(para);
      const textEl = document.getElementById(`transText_${pageNum}_${para.id}`);
      if (textEl) textEl.innerHTML = `<div class="trans-skip-note">图表内部标签，未翻译</div>`;
      if (typeof window._academicTransNext === 'function') window._academicTransNext();
      return;
    }

    const cacheKey = getParaCacheKey(pageNum, para);

    if (force) {
      translationRetryCount.delete(cacheKey);
      // 只按内容指纹清除（旧版用「前 28 字符前缀」清理，会误删别的段落缓存）
      delete paperData.translations[cacheKey];
      if (paperData.sentenceTranslations) delete paperData.sentenceTranslations[cacheKey];
      if (paperData.alignment) delete paperData.alignment[cacheKey];
      para.translation = '';
      para.sentenceTranslations = [];
      para.alignmentNote = '';
    }

    const pairsEl = document.getElementById(`sentencePairs_${pageNum}_${para.id}`);
    if (pairsEl) {
      pairsEl.innerHTML = `
        <div class="trans-skeleton-box active-loading">
          <div class="skeleton-shimmer-line title-line"></div>
          <div class="skeleton-shimmer-line text-line"></div>
          <div class="skeleton-shimmer-line text-line short"></div>
          <div class="skeleton-shimmer-tip"><span class="mini-spinner spinning"></span> 正在翻译...</div>
        </div>`;
    }

    const textEl = document.getElementById(`transText_${pageNum}_${para.id}`);
    if (textEl) {
      textEl.innerHTML = `
        <div class="trans-skeleton-box active-loading">
          <div class="skeleton-shimmer-line text-line"></div>
          <div class="skeleton-shimmer-line text-line short"></div>
          <div class="skeleton-shimmer-tip"><span class="mini-spinner spinning"></span> 正在翻译...</div>
        </div>`;
    }

    const sentences = para.sentencesEn ? para.sentencesEn.map(s => s.text) : [];
    /*
     * 正文与公式同排的段落：只把**散文**送翻译，公式用 ⟦公式⟧ 占位。
     * 否则模型会把公式连同旁边的英文一起括进 ⟦⟧，中文卡片里就会出现
     * 「… is the residual of detection …」这种没翻译的原文（用户截图的第二处问题）。
     */
    let sendText = para.cleanText;
    let sendSentences = sentences;
    if (Array.isArray(para.inlineMathTokens) && para.inlineMathTokens.length > 0) {
      const toks = para.inlineMathTokens.slice().sort((a, b) => a.startIdx - b.startIdx);
      const replaceSliceWithTokens = (sliceText, sliceStart) => {
        const sliceEnd = sliceStart + sliceText.length;
        const hits = toks.filter(t => t.startIdx >= sliceStart && t.endIdx <= sliceEnd && t.endIdx > t.startIdx);
        if (hits.length === 0) return sliceText;
        let out = '';
        let rel = 0;
        for (const t of hits) {
          const rs = t.startIdx - sliceStart;
          const re = t.endIdx - sliceStart;
          if (rs < rel) continue;
          out += sliceText.slice(rel, rs) + t.placeholder;
          rel = re;
        }
        out += sliceText.slice(rel);
        return out;
      };
      sendText = para.translationText || replaceSliceWithTokens(para.cleanText, 0);
      if (Array.isArray(para.sentencesEn) && para.sentencesEn.length > 0) {
        sendSentences = para.sentencesEn.map(s =>
          replaceSliceWithTokens(
            s.text,
            Number.isFinite(s.startIdx) ? s.startIdx : para.cleanText.indexOf(s.text)
          )
        );
      }
    } else if (para.mergedMath) {
      const cleaned = buildMergedMathTranslateInput(para);
      if (cleaned) {
        sendText = cleaned.text;
        sendSentences = cleaned.sentences;
      }
    }

    /*
     * 标题/摘要/章节标题即使很短也必须真翻。
     *
     * 【为什么】宿主侧 looksNonProse() 会把"<60 字符且无句末标点"的段落判成
     * "人名/机构/图表标签"并**原样保留**——论文标题（"Associating Objects with Transformers for"，
     * 41 字符）和 "Abstract" 正好落在这个区间，用户看到的"译文"就是英文原文（实测数据确认）。
     * 判据本身是为图表标签簇设计的，所以对**已经被版面/视觉确认为标题类**的段落直接开直通路。
     * keywords 一并放行：关键词列表也是读者要中文的。
     */
    const forceTranslate =
      para.type === 'title' || para.type === 'abstract' || para.type === 'heading' || para.type === 'keywords';

    clearTranslationWatchdog(cacheKey);
    vscode.postMessage({
      type: 'requestTranslate',
      page: pageNum,
      paraIndex: para.id,
      cacheKey: cacheKey,
      text: sendText,
      sentences: sendSentences,
      forceTranslate: forceTranslate,
      // 重译 / 重新尝试逐句对齐：必须让宿主绕过它自己的内存缓存
      force: force === true
    });

    const watchdog = setTimeout(() => {
      translationWatchdogs.delete(cacheKey);
      const pairsEl = document.getElementById(`sentencePairs_${pageNum}_${para.id}`);
      // 已经出结果/已换页就不覆盖
      if (!pairsEl || !pairsEl.querySelector('.active-loading')) return;
      /*
       * 先自动重试：扩展宿主重启（VS Code 安装扩展/崩溃恢复）会把在途请求丢掉，
       * 这时重发一次通常 1~2 秒就能回来；不要一上来就让用户点按钮。
       */
      const tries = translationRetryCount.get(cacheKey) || 0;
      if (tries < TRANSLATION_MAX_RETRIES) {
        translationRetryCount.set(cacheKey, tries + 1);
        console.warn(`[Viewer] 翻译 ${tries + 1}/${TRANSLATION_MAX_RETRIES} 次无回包，自动重试`);
        triggerParagraphTranslate(pageNum, para, false);
        return;
      }
      translationRetryCount.delete(cacheKey);
      const timeoutHtml = `
        <div class="trans-error-box">
          <div class="error-msg">⚠️ 翻译请求超时：后台没有返回结果（可能是网络/API 卡住，或扩展宿主已重启）。</div>
          <button class="btn-retry-trans" data-para-id="${para.id}">点击重试</button>
        </div>`;
      pairsEl.innerHTML = timeoutHtml;
      const textEl = document.getElementById(`transText_${pageNum}_${para.id}`);
      if (textEl) textEl.innerHTML = timeoutHtml;
    }, TRANSLATION_WATCHDOG_MS);
    translationWatchdogs.set(cacheKey, watchdog);
  }

  function handleTranslateResult(msg) {
    try {
      const {
        page,
        paraIndex,
        cacheKey,
        translated,
        sentenceTranslations,
        isError,
        errorText,
        aligned,
        mode,
        note,
        model
      } = msg;
      // 防串段护栏：翻译在途时若用户翻页/缩放，currentParagraphs 已换成新页，
      // 同一个 paraIndex 可能落到"另一个段落"上。用内容指纹核对，核对不上就不动 DOM、不写真状态。
      const candidate = currentParagraphs.find(p => p.id === paraIndex);
      const para =
        candidate && (!cacheKey || getParaCacheKey(page, candidate) === cacheKey) ? candidate : null;
      const key = cacheKey || (para ? getParaCacheKey(page, para) : `${page}_${paraIndex}`);
      clearTranslationWatchdog(key);
      translationRetryCount.delete(key);

      // 只写内容指纹键。旧版同时写 `${page}_${paraIndex}`，段落切分一变就会指向别的段落。
      if (translated) paperData.translations[key] = translated;
      if (sentenceTranslations && sentenceTranslations.length > 0) {
        paperData.sentenceTranslations = paperData.sentenceTranslations || {};
        paperData.sentenceTranslations[key] = sentenceTranslations;
      }
      // 归档快照同步回填，否则导出精读稿时这些段落会显示"未翻译"。
      // 带上回包的内容指纹：手术重新编号后，在途回包不能落到身份已经变了的同一编号上。
      updateArchivedParagraph(page, paraIndex, { translation: translated, sentenceTranslations }, cacheKey);
      paperData.alignment = paperData.alignment || {};
      paperData.alignment[key] = { aligned: !!aligned, mode: mode || '', note: note || '', model: model || '' };

      // 恢复对应卡片上所有重译按钮的旋转与禁用状态
      const card = document.getElementById(`transCard_${page}_${paraIndex}`);
      if (card) {
        card.querySelectorAll('.btn-retranslate, .btn-fluid-retrans').forEach(b => {
          b.classList.remove('is-loading');
          b.disabled = false;
          const icon = b.querySelector('.retrans-icon') || b;
          icon.classList.remove('spinning');
        });
      }

      if (!para) return;

      if (isError || !translated) {
        /*
         * 公式碎片被误送翻译时，模型只能原样返回，质量校验会报“照搬原文”。
         * 这不是翻译失败，而是这段本来就没有可翻译的散文——显示“未翻译”，
         * 不要给用户一个红框和“重试”（重试多少次结果都一样）。
         */
        if (isFormulaResiduePara(para)) {
          const skipHtml = `<div class="trans-skip-note">公式/符号片段，未翻译</div>`;
          const pairsEl = document.getElementById(`sentencePairs_${page}_${paraIndex}`);
          const textEl = document.getElementById(`transText_${page}_${paraIndex}`);
          if (pairsEl) pairsEl.innerHTML = skipHtml;
          if (textEl) textEl.innerHTML = skipHtml;
          return;
        }
        if (/疑似照搬原文|疑似未翻译/.test(errorText || '') && isProperNounOrRefPara(para)) {
          const origHtml = escapeHtml(String(para.cleanText || '').trim());
          const softHtml = `
            <div class="trans-soft-preserved">
              <div class="trans-skip-note">保留原文（作者 / 机构 / 文献条目等专有信息） <button class="btn-retry-trans btn-retry-inline" data-para-id="${para.id}" type="button">仍要翻译</button></div>
              <div class="sent-en">${origHtml}</div>
            </div>`;
          const pairsEl = document.getElementById(`sentencePairs_${page}_${paraIndex}`);
          const textEl = document.getElementById(`transText_${page}_${paraIndex}`);
          if (pairsEl) pairsEl.innerHTML = softHtml;
          if (textEl) textEl.innerHTML = softHtml;
          return;
        }
        const errorHtml = `
          <div class="trans-error-box">
            <div class="error-msg">⚠️ 学术翻译未完成：${escapeHtml(
              errorText || '服务不可用，请检查 API Key 与网络'
            )}</div>
            <button class="btn-retry-trans" data-para-id="${para.id}">点击重试</button>
          </div>`;

        const pairsEl = document.getElementById(`sentencePairs_${page}_${paraIndex}`);
        if (pairsEl) pairsEl.innerHTML = errorHtml;

        const textEl = document.getElementById(`transText_${page}_${paraIndex}`);
        if (textEl) textEl.innerHTML = errorHtml;
        return;
      }

      para.alignmentNote = note || '';

      // 更新逐句精读视图（未对齐时如实展示整段译文，不再伪造句对）
      const pairsEl = document.getElementById(`sentencePairs_${page}_${paraIndex}`);
      if (pairsEl) {
        pairsEl.innerHTML = renderSentencePairsHtml(para, translated, sentenceTranslations);
        /*
         * 【翻译回包会重渲染卡片，裁图必须补一次】
         * 首屏渲染时若译文还没回来，卡片是骨架屏/纯文本；`hydrateFormulaCrops` 那时
         * 找不到 `.para-crop`。等译文回包后这里整块 innerHTML 换掉，新的 `.para-crop`
         * 没有 `data-crop-done`，如果不补调度，原文栏就永远是文本层那串错序的符号
         * （用户截图里"高光选中的地方，右边卡片还是乱码"就是这个时序造成的）。
         */
        scheduleFormulaCropHydrate(page);
        pairsEl.classList.add('trans-flash-highlight');
        setTimeout(() => pairsEl.classList.remove('trans-flash-highlight'), 1200);
      }

      // 更新连贯段落视图 (保持句子可点击高亮标记)
      const textEl = document.getElementById(`transText_${page}_${paraIndex}`);
      if (textEl) {
        textEl.innerHTML = formatTranslatedParagraph(translated, para);
        textEl.classList.add('trans-flash-highlight');
        setTimeout(() => textEl.classList.remove('trans-flash-highlight'), 1200);
      }

      const flowEl = document.getElementById(`flowTrans_${page}_${paraIndex}`);
      if (flowEl) {
        flowEl.textContent = translated;
      }

      // 若当前高亮的是该段落，同步更新底部速照栏
      if (activeFocusPara && activeFocusPara.id === paraIndex && page === currentPage) {
        updateDockedInspector(activeFocusPara, activeFocusSentIdx);
      }
    } finally {
      // 推进平滑翻译队列 (无论失败还是提前返回，必须调用以保证后续段落继续翻译)
      if (typeof window._academicTransNext === 'function') {
        window._academicTransNext();
      }
    }
  }

  function handlePageStructureResult(msg) {
    if (msg.page !== currentPage) return;
    const { paragraphs } = msg;
    if (!paragraphs || paragraphs.length === 0) return;

    paragraphs.forEach((p, idx) => {
      if (p.translation && currentParagraphs[idx]) {
        currentParagraphs[idx].translation = p.translation;
        const cacheKey = getParaCacheKey(msg.page, currentParagraphs[idx]);
        paperData.translations[cacheKey] = p.translation;
        // 同一段落可能已经被归档过（先渲染后解析），这里补上译文
        updateArchivedParagraph(msg.page, currentParagraphs[idx].id, { translation: p.translation }, cacheKey);
        const textEl = document.getElementById(`transText_${msg.page}_${currentParagraphs[idx].id}`);
        if (textEl) {
          textEl.innerHTML = formatTranslatedParagraph(p.translation, currentParagraphs[idx]);
        }
        const pairsEl = document.getElementById(`sentencePairs_${msg.page}_${currentParagraphs[idx].id}`);
        if (pairsEl) {
          pairsEl.innerHTML = renderSentencePairsHtml(currentParagraphs[idx], p.translation, null);
          scheduleFormulaCropHydrate(msg.page);
        }
      }
    });

    if (activeFocusPara && msg.page === currentPage) {
      updateDockedInspector(activeFocusPara, activeFocusSentIdx);
    }
  }


  // ====================== 核心：鼠标划词 & 句子级高光双向联动 ======================
  let currentNoteContext = null;
  let selectionDebounceTimer = null;
  let isPointerSelecting = false;

  function bindSelectionEvents() {
    window.addEventListener('mousedown', (e) => {
      if (e.button === 0) {
        isPointerSelecting = true;
      } else if (e.button === 2) {
        const sel = window.getSelection();
        if (sel && sel.toString().trim().length > 0) {
          // 保留选区
        }
      }
    }, true);

    const triggerSelection = (e) => {
      isPointerSelecting = false;
      clearTimeout(selectionDebounceTimer);
      selectionDebounceTimer = setTimeout(() => handleTextSelection(e), 20);
    };

    window.addEventListener('mouseup', triggerSelection);
    document.addEventListener('mouseup', triggerSelection);
    document.addEventListener('selectionchange', () => {
      if (isPointerSelecting) return;
      clearTimeout(selectionDebounceTimer);
      selectionDebounceTimer = setTimeout(() => handleTextSelection(), 80);
    });

    // 全局 capture 阶段捕获 contextmenu，确保 100% 触发我们的学术右键菜单
    window.addEventListener('contextmenu', handlePdfContextMenu, true);
    document.addEventListener('contextmenu', handlePdfContextMenu, true);

    if (dom.pdfPane) {
      dom.pdfPane.addEventListener('mouseup', triggerSelection);
    }
    if (dom.pdfViewerContainer) {
      dom.pdfViewerContainer.addEventListener('mouseup', triggerSelection);
      dom.pdfViewerContainer.addEventListener('scroll', () => {
        hideContextMenu();
        hideSelectionToolbar();
      }, { passive: true });
    }

    // 防止点击悬浮浮条或右键菜单时丢失选区
    if (dom.selectionToolbar) {
      dom.selectionToolbar.addEventListener('mousedown', (e) => e.preventDefault());
    }
    if (dom.pdfContextMenu) {
      dom.pdfContextMenu.addEventListener('mousedown', (e) => e.preventDefault());
    }
  }
  bindSelectionEvents();

  function handleTextSelection(e) {
    if (
      (dom.selectionToolbar && e && e.target && dom.selectionToolbar.contains(e.target)) ||
      (dom.annotationPopover && e && e.target && dom.annotationPopover.contains(e.target)) ||
      (dom.noteHoverTooltip && e && e.target && dom.noteHoverTooltip.contains(e.target)) ||
      (dom.pdfContextMenu && e && e.target && dom.pdfContextMenu.contains(e.target)) ||
      (dom.quickTranslatePopover && e && e.target && dom.quickTranslatePopover.contains(e.target)) ||
      (dom.noteModal && e && e.target && dom.noteModal.contains(e.target)) ||
      (dom.instantTranslateCard && e && e.target && dom.instantTranslateCard.contains(e.target)) ||
      (dom.dockedInspector && e && e.target && dom.dockedInspector.contains(e.target))
    ) {
      return;
    }

    const selection = window.getSelection();
    const selectedText = selection ? selection.toString().trim() : '';

    if (!selectedText || selection.rangeCount === 0) {
      hideSelectionToolbar();
      // 注意：不能在此处调用 clearSentenceHighlights()！
      // 用户在 PDF 上单击段落或句子时 selection 为空或折叠，若在此清除会在 20ms 后直接抹去刚高亮的句对卡片！
      return;
    }

    const range = selection.getRangeAt(0);

    // 检查选区是否在左侧 PDF 面板或右侧翻译面板中
    let inPdf = false;
    let inRight = false;
    try {
      const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
      const endEl = range.endContainer.nodeType === Node.ELEMENT_NODE ? range.endContainer : range.endContainer.parentElement;
      inPdf = !!(
        (dom.pdfPane && (dom.pdfPane.contains(startEl) || dom.pdfPane.contains(endEl))) ||
        (dom.pdfViewerContainer && (dom.pdfViewerContainer.contains(startEl) || dom.pdfViewerContainer.contains(endEl)))
      );
      inRight = !!(dom.rightPane && (dom.rightPane.contains(startEl) || dom.rightPane.contains(endEl)));
    } catch (err) {
      inPdf = true;
    }

    if (!inPdf && !inRight) {
      hideSelectionToolbar();
      return;
    }

    // 联合包围盒计算：解决跨 span 时 range.getBoundingClientRect() 宽高异常
    const rectList = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
    let bounding = null;
    if (rectList.length > 0) {
      const minLeft = Math.min(...rectList.map(r => r.left));
      const maxRight = Math.max(...rectList.map(r => r.right));
      const minTop = Math.min(...rectList.map(r => r.top));
      const maxBottom = Math.max(...rectList.map(r => r.bottom));
      bounding = {
        left: minLeft,
        top: minTop,
        right: maxRight,
        bottom: maxBottom,
        width: maxRight - minLeft,
        height: maxBottom - minTop
      };
    } else {
      bounding = range.getBoundingClientRect();
    }

    if (!bounding || bounding.width === 0) {
      bounding = {
        left: (e && e.clientX) ? e.clientX - 60 : 100,
        top: (e && e.clientY) ? e.clientY - 25 : 100,
        width: 120,
        height: 24,
        right: (e && e.clientX) ? e.clientX + 60 : 220,
        bottom: (e && e.clientY) ? e.clientY : 124
      };
    }

    // 自动清洗连字符与换行
    const cleanQuery = selectedText.replace(/(\w+)-\s*\n\s*(\w+)/g, '$1$2').replace(/\s+/g, ' ');

    const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
    const parentRect = pageWrapper ? pageWrapper.getBoundingClientRect() : { left: 0, top: 0 };
    const rawRects = inPdf ? rectList.map(r => ({
      left: Math.round(r.left - parentRect.left),
      top: Math.round(r.top - parentRect.top),
      width: Math.round(r.width),
      height: Math.round(r.height)
    })) : [];

    currentSelectionInfo = {
      text: cleanQuery,
      page: currentPage,
      range: range,
      rawRects: rawRects,
      bounding: bounding,
      inRight: inRight
    };

    // 核心：优先立即弹出悬浮工具条 (避免任何后续逻辑异常影响工具条显示)
    showSelectionToolbar(bounding);

    // 辅助联动 (句子定位)，以 try-catch 保护
    try {
      if (inPdf) {
        alignRightSentenceHighlight(range, cleanQuery);
      } else if (inRight) {
        const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
        const card = startEl ? startEl.closest('.trans-card') : null;
        if (card) {
          const row = startEl.closest('.sentence-pair-row');
          if (row) {
            highlightSentenceCard(row);
          } else {
            highlightCard(card);
          }
        }
      }
    } catch (err) {
      console.warn('Selection auxiliary action notice:', err);
    }
  }

  function alignRightSentenceHighlight(range, selectedText) {
    clearSentenceHighlights();

    let matchedPara = null;

    let node = range.startContainer;
    if (node.nodeType === Node.TEXT_NODE) {
      node = node.parentElement;
    }
    const paraSpan = node.closest('[data-para-id]');
    if (paraSpan) {
      const pId = parseInt(paraSpan.getAttribute('data-para-id'), 10);
      matchedPara = currentParagraphs.find((p) => p.id === pId);
    }

    if (!matchedPara && currentParagraphs.length > 0) {
      const normSelected = selectedText.replace(/\W+/g, '').toLowerCase().slice(0, 35);
      matchedPara = currentParagraphs.find((p) => (p.cleanText || '').replace(/\W+/g, '').toLowerCase().includes(normSelected));
      if (!matchedPara) {
        let maxOverlap = 0;
        currentParagraphs.forEach((p) => {
          const score = getOverlapScore(selectedText, p.cleanText || '');
          if (score > maxOverlap) {
            maxOverlap = score;
            matchedPara = p;
          }
        });
      }
    }

    if (!matchedPara) return;

    // 高亮右侧卡片与句子
    const card = document.getElementById(`transCard_${currentPage}_${matchedPara.id}`);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      clearSentenceHighlights();

      let targetRow = null;
      // 句子级精准匹配：逐句精读 + 连贯段落双视图同步高亮
      if (matchedPara.sentencesEn && matchedPara.sentencesEn.length > 0) {
        let bestSentenceIdx = 0;
        let maxOverlap = 0;

        matchedPara.sentencesEn.forEach((enSent, idx) => {
          const sentText = typeof enSent === 'string' ? enSent : (enSent ? enSent.text : '');
          const overlap = getOverlapScore(selectedText, sentText);
          if (overlap > maxOverlap) {
            maxOverlap = overlap;
            bestSentenceIdx = idx;
          }
        });

        // 逐句精读视图 (默认模式): 高亮选中句子对应的卡片并滚动定位
        targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${bestSentenceIdx}"]`);
        if (targetRow) {
          highlightSentenceCard(targetRow);
          targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        // 保持 PDF 页面高光与右侧卡片双向完全同步
        try {
          focusParagraphOnPdf(matchedPara, bestSentenceIdx);
        } catch (e) {}

        // 连贯段落视图: 高亮对应中文和英文
        const zhSpans = card.querySelectorAll('.zh-sentence');
        if (zhSpans.length > 0) {
          const targetZhIdx = Math.min(
            zhSpans.length - 1,
            Math.round((bestSentenceIdx / Math.max(1, matchedPara.sentencesEn.length - 1)) * (zhSpans.length - 1))
          );
          if (zhSpans[targetZhIdx]) {
            zhSpans[targetZhIdx].classList.add('sentence-matched');
          }
        }
        const enSpans = card.querySelectorAll('.en-sentence');
        if (enSpans.length > 0 && enSpans[bestSentenceIdx]) {
          enSpans[bestSentenceIdx].classList.add('sentence-matched');
        }
      }

      if (!targetRow) {
        highlightCard(card);
      }
    }
  }

  function getOverlapScore(strA, strB) {
    if (!strA || !strB) return 0;
    const a = typeof strA === 'string' ? strA : (strA.text || '');
    const b = typeof strB === 'string' ? strB : (strB.text || '');
    const wordsA = a.toLowerCase().split(/\W+/).filter(Boolean);
    const wordsB = b.toLowerCase().split(/\W+/).filter(Boolean);
    let count = 0;
    wordsA.forEach((w) => {
      if (wordsB.includes(w)) count++;
    });
    return count;
  }

  function clearSentenceHighlights() {
    document.querySelectorAll('.sentence-matched').forEach((el) => {
      el.classList.remove('sentence-matched');
    });
    document.querySelectorAll('.sentence-pair-row.active-sentence-row').forEach((el) => {
      el.classList.remove('active-sentence-row');
      el.classList.remove('sent-card-flash');
    });
    activeSentenceRow = null;
  }

  function highlightSentenceCard(row) {
    if (!row) return;
    clearSentenceHighlights();
    // 聚焦在句子卡片上，段落卡片不再保留高光边框和闪烁
    if (activeHighlightCard) {
      activeHighlightCard.classList.remove('highlight-active');
      activeHighlightCard.classList.remove('trans-flash-highlight');
      activeHighlightCard = null;
    }
    row.classList.add('active-sentence-row');
    row.classList.remove('sent-card-flash');
    void row.offsetWidth;
    row.classList.add('sent-card-flash');
    activeSentenceRow = row;
  }

  function highlightCard(card) {
    if (!card) return;
    clearSentenceHighlights();
    if (activeHighlightCard && activeHighlightCard !== card) {
      activeHighlightCard.classList.remove('highlight-active');
      activeHighlightCard.classList.remove('trans-flash-highlight');
    }
    card.classList.add('highlight-active');
    card.classList.remove('trans-flash-highlight');
    void card.offsetWidth;
    card.classList.add('trans-flash-highlight');
    activeHighlightCard = card;
  }

  // ====================== 划词悬浮菜单与即时翻译 ======================
  function showSelectionToolbar(bounding) {
    hideParaFocusBar();
    if (!dom.selectionToolbar) {
      dom.selectionToolbar = document.getElementById('selectionToolbar');
    }
    const bar = dom.selectionToolbar;
    if (!bar) return;

    bar.style.display = 'flex';
    bar.style.visibility = 'visible';
    bar.style.opacity = '1';
    bar.style.pointerEvents = 'auto';

    document.querySelectorAll('.color-dot').forEach((dot) => {
      dot.classList.toggle('active', dot.getAttribute('data-color') === selectedHighlightColor);
    });

    const barW = bar.offsetWidth || 340;
    const barH = bar.offsetHeight || 38;

    let left = bounding.left + bounding.width / 2 - barW / 2;
    let top = bounding.top - barH - 10;

    // 距顶部太近时（顶栏高度46px），翻转显示在选区文字下方
    if (top < 52) {
      top = bounding.bottom + 10;
    }

    // 视口边界碰撞防护
    left = Math.max(10, Math.min(window.innerWidth - barW - 16, left));
    top = Math.max(10, Math.min(window.innerHeight - barH - 10, top));

    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
  }

  function hideSelectionToolbar() {
    if (dom.selectionToolbar) {
      dom.selectionToolbar.style.display = 'none';
    }
  }

  // ====================== 自定义学术 PDF 右键快捷上下文菜单 ======================
  function handlePdfContextMenu(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
      return; // 允许输入框使用原生菜单
    }

    e.preventDefault();
    e.stopPropagation();

    if (dom.pdfContextMenu && dom.pdfContextMenu.contains(e.target)) {
      return;
    }

    let node = e.target;
    let hasText = false;
    let hasAnnot = false;
    activeContextAnnot = null;

    // 1. 优先检测是否右击在已有的高亮或批注徽章上
    let annotEl = node ? (node.closest('.note-pin-badge') || node.closest('.highlight-mark')) : null;
    if (annotEl) {
      const annotId = annotEl.getAttribute('data-annot-id') || (annotEl.id ? annotEl.id.replace('noteCard_', '') : null);
      if (annotId) {
        activeContextAnnot = paperData.annotations.find(a => a.id === annotId);
      }
      if (activeContextAnnot) {
        hasAnnot = true;
      }
    }

    const selection = window.getSelection();
    const selText = selection ? selection.toString().trim() : '';

    if (selText && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      const cleanText = selText.replace(/(\w+)-\s*\n\s*(\w+)/g, '$1$2').replace(/\s+/g, ' ');

      const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
      const parentRect = pageWrapper ? pageWrapper.getBoundingClientRect() : { left: 0, top: 0 };
      const clientRects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
      const rawRects = clientRects.map(r => ({
        left: Math.round(r.left - parentRect.left),
        top: Math.round(r.top - parentRect.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      }));

      currentSelectionInfo = {
        text: cleanText,
        page: currentPage,
        range: range,
        rawRects: rawRects,
        bounding: range.getBoundingClientRect()
      };
      hasText = true;
      if (dom.ctxBtnAddNoteLabel) dom.ctxBtnAddNoteLabel.textContent = '添加批注便签';
      alignRightSentenceHighlight(range, cleanText);
    } else if (!hasAnnot) {
      // 2. 检查右栏中的点击 (卡片或逐句行)
      const inRight = dom.rightPane && dom.rightPane.contains(node);
      if (inRight) {
        const sentRow = node.closest('.sentence-pair-row');
        if (sentRow) {
          const sentEn = sentRow.querySelector('.sent-en')?.textContent || '';
          const sentZh = sentRow.querySelector('.sent-zh')?.textContent || '';
          currentSelectionInfo = {
            text: sentEn || sentZh,
            page: currentPage,
            range: null,
            rawRects: [],
            paraIndex: undefined
          };
          hasText = true;
          if (dom.ctxBtnAddNoteLabel) dom.ctxBtnAddNoteLabel.textContent = '为此句添加批注便签';
        } else {
          const card = node.closest('.trans-card');
          if (card) {
            const pId = parseInt(card.getAttribute('data-para-id'), 10);
            const para = currentParagraphs.find(p => p.id === pId);
            if (para) {
              currentSelectionInfo = {
                text: para.cleanText,
                page: currentPage,
                range: null,
                rawRects: [],
                paraIndex: para.id
              };
              hasText = true;
              if (dom.ctxBtnAddNoteLabel) dom.ctxBtnAddNoteLabel.textContent = '为此段添加批注便签';
            }
          }
        }
      }

      // 3. 探针定位鼠标悬停下的 PDF 段落与句子
      if (!hasText) {
        let paraSpan = node ? node.closest('[data-para-id]') : null;

        if (!paraSpan) {
          const x = e.clientX;
          const y = e.clientY;
          // 水平与垂直多点探针，即使点在线间距或字符边缘也能精准拾取
          const probes = [
            [0, -4], [0, 4], [-8, 0], [8, 0],
            [0, -10], [0, 10], [-15, 0], [15, 0],
            [-20, 0], [20, 0], [0, -20], [0, 20]
          ];
          for (const [dx, dy] of probes) {
            const el = document.elementFromPoint(x + dx, y + dy);
            if (el && dom.pdfPane && dom.pdfPane.contains(el)) {
              const candidate = el.closest('[data-para-id]');
              if (candidate) {
                paraSpan = candidate;
                break;
              }
            }
          }
        }

        // 备用兜底：若在页面内但在空隙处，就近匹配当前列中垂直距离最近的段落
        if (!paraSpan && currentParagraphs.length > 0) {
          const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
          if (pageWrapper && pageWrapper.contains(node)) {
            const wrapperRect = pageWrapper.getBoundingClientRect();
            const clickRelY = e.clientY - wrapperRect.top;
            let closestPara = null;
            let minDist = 999999;
            currentParagraphs.forEach(p => {
              if (p.rawSpans && p.rawSpans.length > 0) {
                const firstSpan = p.rawSpans[0];
                const spanTop = firstSpan.offsetTop;
                const dist = Math.abs(spanTop - clickRelY);
                if (dist < minDist) {
                  minDist = dist;
                  closestPara = p;
                }
              }
            });
            if (closestPara && minDist < 120 && closestPara.rawSpans.length > 0) {
              paraSpan = closestPara.rawSpans[0];
            }
          }
        }

        if (paraSpan) {
          const pId = parseInt(paraSpan.getAttribute('data-para-id'), 10);
          const para = currentParagraphs.find(p => p.id === pId);
          if (para) {
            let clickedSentIdx = undefined;
            if (para.sentencesEn && para.sentencesEn.length > 0 && para.charMap) {
              let offset = 0;
              if (document.caretRangeFromPoint) {
                const r = document.caretRangeFromPoint(e.clientX, e.clientY);
                if (r && (r.startContainer === paraSpan || r.startContainer.parentElement === paraSpan)) {
                  offset = r.startOffset;
                }
              }
              const charIdx = para.charMap.findIndex(c => c.span === paraSpan && c.offset >= offset);
              const targetIdx = charIdx !== -1 ? charIdx : para.charMap.findIndex(c => c.span === paraSpan);
              if (targetIdx !== -1) {
                const found = para.sentencesEn.findIndex(s => targetIdx >= s.startIdx && targetIdx <= s.endIdx);
                if (found !== -1) clickedSentIdx = found;
              }
            }

            focusParagraphOnPdf(para, clickedSentIdx);

            let targetText = para.cleanText;
            if (clickedSentIdx !== undefined && para.sentencesEn && para.sentencesEn[clickedSentIdx]) {
              targetText = para.sentencesEn[clickedSentIdx].text;
            }

            const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
            const rawRects = (clickedSentIdx !== undefined)
              ? getSentenceHighlightRects(para, clickedSentIdx, pageWrapper)
              : getParagraphHighlightRects(para, pageWrapper);

            currentSelectionInfo = {
              text: targetText,
              page: currentPage,
              range: null,
              rawRects: rawRects,
              paraIndex: para.id
            };
            hasText = true;
            if (dom.ctxBtnAddNoteLabel) dom.ctxBtnAddNoteLabel.textContent = '对此句添加批注便签';

            const card = document.getElementById(`transCard_${currentPage}_${para.id}`);
            if (card) {
              card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              let targetRow = null;
              if (clickedSentIdx !== undefined) {
                targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${clickedSentIdx}"]`);
              }
              if (targetRow) {
                highlightSentenceCard(targetRow);
                targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              } else {
                highlightCard(card);
              }
            }
          }
        }
      }
    }

    if (!hasText && !hasAnnot) {
      currentSelectionInfo = null;
    }

    // 弹出右键菜单
    showContextMenu(e.clientX, e.clientY, hasText, hasAnnot);
  }

  function showContextMenu(clientX, clientY, hasText = true, hasAnnot = false) {
    const menu = dom.pdfContextMenu;
    if (!menu) return;

    hideSelectionToolbar();
    hideQuickTranslatePopover();
    hideHoverTooltip();

    if (dom.ctxAnnotSection) {
      dom.ctxAnnotSection.style.display = hasAnnot ? 'block' : 'none';
      if (hasAnnot && activeContextAnnot && dom.ctxAnnotColorPicker) {
        dom.ctxAnnotColorPicker.querySelectorAll('.ctx-color-dot').forEach(d => {
          d.classList.toggle('active', d.getAttribute('data-color') === activeContextAnnot.color);
        });
      }
    }

    if (dom.ctxTextSection) {
      dom.ctxTextSection.style.display = hasText ? 'block' : 'none';
    }

    menu.style.display = 'flex';
    menu.style.visibility = 'visible';
    menu.style.opacity = '1';

    const menuW = menu.offsetWidth || 230;
    const menuH = menu.offsetHeight || 280;

    let left = clientX;
    let top = clientY;

    if (left + menuW > window.innerWidth - 12) {
      left = window.innerWidth - menuW - 12;
    }
    if (top + menuH > window.innerHeight - 12) {
      top = window.innerHeight - menuH - 12;
    }
    if (left < 10) left = 10;
    if (top < 10) top = 10;

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function hideContextMenu() {
    if (dom.pdfContextMenu) {
      dom.pdfContextMenu.style.display = 'none';
    }
  }

  // ====================== 核心：就近批注编辑气泡 (Annotation Popover) ======================
  function openAnnotationPopover({
    text = '',
    page = currentPage,
    rects = [],
    paraId = undefined,
    existingAnnot = null,
    anchorRect = null,
    isPageNote = false
  }) {
    hideContextMenu();
    hideSelectionToolbar();
    hideHoverTooltip();

    let popover = dom.annotationPopover || document.getElementById('annotationPopover');
    if (!popover) {
      ensureAllToolbarsExist();
      popover = document.getElementById('annotationPopover');
      if (popover) {
        dom.annotationPopover = popover;
        dom.annotPopoverTitle = document.getElementById('annotPopoverTitle');
        dom.annotPopoverPageBadge = document.getElementById('annotPopoverPageBadge');
        dom.annotQuoteText = document.getElementById('annotQuoteText');
        dom.annotTextInput = document.getElementById('annotTextInput');
        dom.deleteAnnotBtn = document.getElementById('deleteAnnotBtn');
        dom.cancelAnnotBtn = document.getElementById('cancelAnnotBtn');
        dom.saveAnnotBtn = document.getElementById('saveAnnotBtn');
        dom.closeAnnotPopoverBtn = document.getElementById('closeAnnotPopoverBtn');
      }
    }

    if (!popover) {
      // 降级兜底方案：全屏弹窗 modal
      if (dom.noteModal) {
        dom.modalQuoteText.textContent = text || '';
        dom.modalNoteInput.value = existingAnnot ? (existingAnnot.note || '') : '';
        dom.noteModal.style.display = 'flex';
        dom.modalNoteInput.focus();
      }
      return;
    }

    bindAnnotationPopoverEvents();

    currentEditingAnnot = existingAnnot;
    const isEdit = !!existingAnnot;

    const targetText = isEdit ? existingAnnot.text : text;
    const targetPage = isEdit ? existingAnnot.page : page;
    const targetColor = isEdit ? existingAnnot.color : (selectedHighlightColor || 'yellow');
    const targetNote = isEdit ? (existingAnnot.note || '') : '';

    const titleEl = dom.annotPopoverTitle || document.getElementById('annotPopoverTitle');
    if (titleEl) {
      titleEl.textContent = isEdit ? '编辑文献批注' : (isPageNote ? '记录本页研读心得' : '文献研读批注');
    }
    const pageBadgeEl = dom.annotPopoverPageBadge || document.getElementById('annotPopoverPageBadge');
    if (pageBadgeEl) {
      pageBadgeEl.textContent = `第 ${targetPage} 页`;
    }
    const quoteTextEl = dom.annotQuoteText || document.getElementById('annotQuoteText');
    if (quoteTextEl) {
      quoteTextEl.textContent = targetText || '(本页全局研读批注)';
    }
    const textInputEl = dom.annotTextInput || document.getElementById('annotTextInput');
    if (textInputEl) {
      textInputEl.value = targetNote;
    }

    const delBtn = dom.deleteAnnotBtn || document.getElementById('deleteAnnotBtn');
    if (delBtn) {
      delBtn.style.display = isEdit ? 'inline-block' : 'none';
    }

    // 更新气泡内荧光颜色
    popover.querySelectorAll('.annot-color-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-color') === targetColor);
    });
    selectedHighlightColor = targetColor;

    const ansBox = document.getElementById('annotAiAnswerBox');
    if (ansBox) ansBox.style.display = 'none';
    const statusHint = document.getElementById('annotAiStatusHint');
    if (statusHint) statusHint.textContent = '';

    popover.style.display = 'flex';
    popover.style.visibility = 'hidden';

    requestAnimationFrame(() => {
      const popW = popover.offsetWidth || 380;
      const popH = popover.offsetHeight || 290;

      let left = window.innerWidth / 2 - popW / 2;
      let top = window.innerHeight / 2 - popH / 2;

      if (anchorRect && anchorRect.width > 0) {
        left = anchorRect.left + anchorRect.width / 2 - popW / 2;
        top = anchorRect.bottom + 8;
        if (top + popH > window.innerHeight - 16) {
          top = anchorRect.top - popH - 8;
        }
      }

      /*
       * 【优先停到右侧（译文/笔记）面板上，别压着正文】
       * 用户反馈"这个弹出的卡片能不能放在左右两边，现在这样有点遮挡上面的文字了"。
       * 旧逻辑只做"夹进视口"，宽屏下选中的正文在中间偏右，弹窗就正好盖在正文上。
       * 右侧面板本来就在看译文、且被弹窗遮住不影响阅读原文，所以：
       *   ① 有右侧面板且能放下 → 整块放到面板里（横向居中于面板）
       *   ② 放不下且选中块左边还有位置 → 停到选中块的左侧
       *   ③ 都不行 → 保持原来的居中/夹取行为
       */
      const rightPane = document.querySelector('.right-pane');
      const paneRect = rightPane ? rightPane.getBoundingClientRect() : null;
      const GAP = 8;
      if (paneRect && paneRect.width >= popW + 16) {
        left = paneRect.left + (paneRect.width - popW) / 2;
      } else if (anchorRect && anchorRect.width > 0 && anchorRect.left - popW - GAP >= 12) {
        left = anchorRect.left - popW - GAP;
        top = Math.max(52, Math.min(window.innerHeight - popH - 16, anchorRect.top - 24));
      }

      left = Math.max(16, Math.min(window.innerWidth - popW - 16, left));
      top = Math.max(52, Math.min(window.innerHeight - popH - 16, top));

      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
      popover.style.visibility = 'visible';

      const input = dom.annotTextInput || document.getElementById('annotTextInput');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });

    currentNoteContext = {
      text: targetText,
      page: targetPage,
      rects: isEdit ? (existingAnnot.rects || []) : rects,
      paraId: isEdit ? existingAnnot.paraIndex : paraId
    };
  }

  function hideAnnotationPopover() {
    const popover = dom.annotationPopover || document.getElementById('annotationPopover');
    if (popover) {
      popover.style.display = 'none';
    }
    currentEditingAnnot = null;
    currentNoteContext = null;
  }

  function saveCurrentAnnotation() {
    const input = dom.annotTextInput || document.getElementById('annotTextInput');
    const noteText = input ? input.value.trim() : '';

    if (currentEditingAnnot) {
      currentEditingAnnot.note = noteText;
      currentEditingAnnot.color = selectedHighlightColor;
      currentEditingAnnot.timestamp = Date.now();

      vscode.postMessage({
        type: 'saveAnnotations',
        annotations: paperData.annotations
      });

      const annotLayer = document.getElementById(`annotLayer_${currentPage}`);
      if (annotLayer) renderPageAnnotations(currentPage, annotLayer);
      renderNotesList();
      updateNotesBadge();
      vscode.postMessage({ type: 'showInfo', message: '批注已成功更新！' });
    } else {
      const ctx = currentNoteContext || currentSelectionInfo || {};
      const quoteEl = dom.annotQuoteText || document.getElementById('annotQuoteText');
      const quote = (ctx.text && ctx.text.trim()) ? ctx.text : (quoteEl ? quoteEl.textContent : '');
      addAnnotation({
        text: quote || `第 ${currentPage} 页批注`,
        color: selectedHighlightColor,
        note: noteText,
        page: ctx.page || currentPage,
        rawRects: ctx.rects || (currentSelectionInfo ? currentSelectionInfo.rawRects : []),
        paraIndex: ctx.paraId !== undefined ? ctx.paraId : (currentSelectionInfo ? currentSelectionInfo.paraIndex : undefined)
      });
    }

    hideAnnotationPopover();
    window.getSelection()?.removeAllRanges();
  }

  function bindAnnotationPopoverEvents() {
    const popover = dom.annotationPopover || document.getElementById('annotationPopover');
    if (!popover || popover._eventsBound) return;
    popover._eventsBound = true;

    // 防止在气泡内操作时事件冒泡导致关闭
    popover.addEventListener('mousedown', (e) => e.stopPropagation());
    popover.addEventListener('click', (e) => e.stopPropagation());

    // 快捷标签点击自动插入
    popover.querySelectorAll('.quick-tag-chip').forEach(chip => {
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        const tag = chip.getAttribute('data-tag');
        const input = dom.annotTextInput || document.getElementById('annotTextInput');
        if (!tag || !input) return;
        const cur = input.value;
        if (!cur.includes(tag)) {
          input.value = cur ? `${cur}\n${tag} ` : `${tag} `;
        }
        input.focus();
      });
    });

    // 气泡颜色选择
    popover.querySelectorAll('.annot-color-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        popover.querySelectorAll('.annot-color-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        selectedHighlightColor = btn.getAttribute('data-color') || 'yellow';
        const quoteBox = popover.querySelector('.annot-popover-quote');
        if (quoteBox) {
          const colorVarMap = {
            yellow: '#ffeb3b',
            green: '#00e676',
            blue: '#00b0ff',
            pink: '#ff4081'
          };
          quoteBox.style.borderLeftColor = colorVarMap[selectedHighlightColor] || '#ffeb3b';
        }
      });
    });

    const btnAskAi = document.getElementById('btnAskAiPopover');
    if (btnAskAi) btnAskAi.onclick = (e) => { e.stopPropagation(); askAiFromPopover(); };

    const btnAdoptAi = document.getElementById('btnAdoptAiToNote');
    if (btnAdoptAi) btnAdoptAi.onclick = (e) => { e.stopPropagation(); adoptAiAnswerToNote(); };

    const btnCloseAi = document.getElementById('btnCloseAiAnswer');
    if (btnCloseAi) btnCloseAi.onclick = (e) => {
      e.stopPropagation();
      const ansBox = document.getElementById('annotAiAnswerBox');
      if (ansBox) ansBox.style.display = 'none';
    };

    const saveBtn = dom.saveAnnotBtn || document.getElementById('saveAnnotBtn');
    if (saveBtn) saveBtn.onclick = saveCurrentAnnotation;

    const cancelBtn = dom.cancelAnnotBtn || document.getElementById('cancelAnnotBtn');
    if (cancelBtn) cancelBtn.onclick = hideAnnotationPopover;

    const closeBtn = dom.closeAnnotPopoverBtn || document.getElementById('closeAnnotPopoverBtn');
    if (closeBtn) closeBtn.onclick = hideAnnotationPopover;

    const delBtn = dom.deleteAnnotBtn || document.getElementById('deleteAnnotBtn');
    if (delBtn) {
      delBtn.onclick = () => {
        if (currentEditingAnnot) {
          deleteAnnotationById(currentEditingAnnot.id);
          hideAnnotationPopover();
        }
      };
    }

    const input = dom.annotTextInput || document.getElementById('annotTextInput');
    if (input) {
      input.onkeydown = (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          saveCurrentAnnotation();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          hideAnnotationPopover();
        }
      };
    }
  }
  bindAnnotationPopoverEvents();

  // ====================== 原文高亮批注悬停预览卡片 ======================
  function showHoverTooltip(annot, anchorRect) {
    clearTimeout(hoverTooltipTimer);
    const tip = dom.noteHoverTooltip;
    if (!tip || !annot) return;

    const colorNames = {
      yellow: '核心要点',
      green: '论据数据',
      blue: '公式方法',
      pink: '疑难待查'
    };

    if (dom.tooltipBadge) dom.tooltipBadge.textContent = colorNames[annot.color] || '文献高亮';
    if (dom.tooltipTime) dom.tooltipTime.textContent = new Date(annot.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (dom.tooltipQuote) dom.tooltipQuote.textContent = annot.text;
    if (dom.tooltipContent) dom.tooltipContent.textContent = annot.note || '(暂无文字批注，点击编辑补充)';

    tip.style.display = 'flex';
    tip.style.visibility = 'hidden';

    const tipW = tip.offsetWidth || 290;
    const tipH = tip.offsetHeight || 160;

    let left = anchorRect.left + anchorRect.width / 2 - tipW / 2;
    let top = anchorRect.top - tipH - 8;

    if (top < 50) {
      top = anchorRect.bottom + 8;
    }
    left = Math.max(12, Math.min(window.innerWidth - tipW - 12, left));

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.style.visibility = 'visible';

    if (dom.tooltipBtnEdit) {
      dom.tooltipBtnEdit.onclick = (e) => {
        e.stopPropagation();
        hideHoverTooltip();
        openAnnotationPopover({ existingAnnot: annot, anchorRect });
      };
    }

    if (dom.tooltipBtnJump) {
      dom.tooltipBtnJump.onclick = (e) => {
        e.stopPropagation();
        hideHoverTooltip();
        switchTab('notes');
        const card = document.getElementById(`noteCard_${annot.id}`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.style.borderColor = '#0098ff';
          setTimeout(() => card.style.borderColor = 'transparent', 2000);
        }
      };
    }

    if (dom.tooltipBtnDelete) {
      dom.tooltipBtnDelete.onclick = (e) => {
        e.stopPropagation();
        hideHoverTooltip();
        deleteAnnotationById(annot.id);
      };
    }
  }

  function scheduleHideHoverTooltip() {
    clearTimeout(hoverTooltipTimer);
    hoverTooltipTimer = setTimeout(() => {
      hideHoverTooltip();
    }, 280);
  }

  function hideHoverTooltip() {
    if (dom.noteHoverTooltip) {
      dom.noteHoverTooltip.style.display = 'none';
    }
  }

  if (dom.noteHoverTooltip) {
    dom.noteHoverTooltip.addEventListener('mouseenter', () => clearTimeout(hoverTooltipTimer));
    dom.noteHoverTooltip.addEventListener('mouseleave', scheduleHideHoverTooltip);
  }

  function deleteAnnotationById(id) {
    paperData.annotations = paperData.annotations.filter(a => a.id !== id);
    vscode.postMessage({
      type: 'saveAnnotations',
      annotations: paperData.annotations
    });
    updateNotesBadge();
    renderNotesList();
    const annotLayer = document.getElementById(`annotLayer_${currentPage}`);
    if (annotLayer) renderPageAnnotations(currentPage, annotLayer);
    vscode.postMessage({ type: 'showInfo', message: '已删除该条批注' });
  }

  // 浮条颜色选择器
  document.querySelectorAll('.color-dot').forEach((dot) => {
    dot.addEventListener('click', (e) => {
      e.stopPropagation();
      document.querySelectorAll('.color-dot').forEach((d) => d.classList.remove('active'));
      dot.classList.add('active');
      selectedHighlightColor = dot.getAttribute('data-color');
      document.querySelectorAll('.ctx-color-dot').forEach((d) => {
        d.classList.toggle('active', d.getAttribute('data-color') === selectedHighlightColor);
      });
    });
  });

  // 右键菜单文本颜色选择器 (点击即高亮)
  if (dom.ctxTextSection) {
    dom.ctxTextSection.querySelectorAll('.ctx-color-dot').forEach((dot) => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        dom.ctxTextSection.querySelectorAll('.ctx-color-dot').forEach((d) => d.classList.remove('active'));
        dot.classList.add('active');
        selectedHighlightColor = dot.getAttribute('data-color');
        document.querySelectorAll('.color-dot').forEach((d) => {
          d.classList.toggle('active', d.getAttribute('data-color') === selectedHighlightColor);
        });

        if (currentSelectionInfo && currentSelectionInfo.text) {
          addAnnotation({
            text: currentSelectionInfo.text,
            color: selectedHighlightColor,
            note: '',
            page: currentSelectionInfo.page,
            rawRects: currentSelectionInfo.rawRects,
            paraIndex: currentSelectionInfo.paraIndex
          });
          hideContextMenu();
          hideSelectionToolbar();
          window.getSelection()?.removeAllRanges();
        }
      });
    });
  }

  // 右键菜单已有批注改色选择器
  if (dom.ctxAnnotColorPicker) {
    dom.ctxAnnotColorPicker.querySelectorAll('.ctx-color-dot').forEach((dot) => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!activeContextAnnot) return;
        const color = dot.getAttribute('data-color');
        activeContextAnnot.color = color;
        activeContextAnnot.timestamp = Date.now();
        vscode.postMessage({ type: 'saveAnnotations', annotations: paperData.annotations });

        const layer = document.getElementById(`annotLayer_${currentPage}`);
        if (layer) renderPageAnnotations(currentPage, layer);
        renderNotesList();
        hideContextMenu();
        vscode.postMessage({ type: 'showInfo', message: '批注高亮颜色已更新' });
      });
    });
  }

  // 已有批注操作菜单项
  if (dom.ctxBtnEditAnnot) {
    dom.ctxBtnEditAnnot.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!activeContextAnnot) return;
      const annot = activeContextAnnot;
      hideContextMenu();
      openAnnotationPopover({ existingAnnot: annot });
    });
  }

  if (dom.ctxBtnCopyAnnot) {
    dom.ctxBtnCopyAnnot.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!activeContextAnnot) return;
      const annot = activeContextAnnot;
      const textToCopy = `【文献摘录 (P.${annot.page})】\n${annot.text}\n\n【我的批注】\n${annot.note || '(无)'}`;
      try {
        await navigator.clipboard.writeText(textToCopy);
        vscode.postMessage({ type: 'showInfo', message: '批注与原文已复制到剪贴板' });
      } catch (err) {}
      hideContextMenu();
    });
  }

  if (dom.ctxBtnFocusAnnot) {
    dom.ctxBtnFocusAnnot.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!activeContextAnnot) return;
      const annot = activeContextAnnot;
      hideContextMenu();
      switchTab('notes');
      const card = document.getElementById(`noteCard_${annot.id}`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.style.borderColor = '#0098ff';
        setTimeout(() => card.style.borderColor = 'transparent', 2000);
      }
    });
  }

  if (dom.ctxBtnDeleteAnnot) {
    dom.ctxBtnDeleteAnnot.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!activeContextAnnot) return;
      const id = activeContextAnnot.id;
      hideContextMenu();
      deleteAnnotationById(id);
    });
  }

  // 划线高亮按钮 (浮条)
  dom.btnHighlight.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentSelectionInfo || !currentSelectionInfo.text) return;
    addAnnotation({
      text: currentSelectionInfo.text,
      color: selectedHighlightColor,
      note: '',
      page: currentSelectionInfo.page,
      rawRects: currentSelectionInfo.rawRects,
      paraIndex: currentSelectionInfo.paraIndex
    });
    hideSelectionToolbar();
    hideContextMenu();
    window.getSelection()?.removeAllRanges();
  });

  // 右键菜单高亮按钮
  if (dom.ctxBtnHighlight) {
    dom.ctxBtnHighlight.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!currentSelectionInfo || !currentSelectionInfo.text) return;
      addAnnotation({
        text: currentSelectionInfo.text,
        color: selectedHighlightColor,
        note: '',
        page: currentSelectionInfo.page,
        rawRects: currentSelectionInfo.rawRects,
        paraIndex: currentSelectionInfo.paraIndex
      });
      hideContextMenu();
      hideSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    });
  }

  // 核心：触发为当前选区或聚焦段落添加批注便签
  function triggerAddNoteFromSelection(e) {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    let text = (currentSelectionInfo && currentSelectionInfo.text) ? currentSelectionInfo.text : '';
    let page = (currentSelectionInfo && currentSelectionInfo.page) ? currentSelectionInfo.page : currentPage;
    let rects = (currentSelectionInfo && currentSelectionInfo.rawRects) ? currentSelectionInfo.rawRects : [];
    let paraId = currentSelectionInfo ? currentSelectionInfo.paraIndex : undefined;
    let anchor = currentSelectionInfo ? currentSelectionInfo.bounding : null;

    if (!text) {
      const sel = window.getSelection();
      if (sel && sel.toString().trim()) {
        text = sel.toString().trim().replace(/(\w+)-\s*\n\s*(\w+)/g, '$1$2').replace(/\s+/g, ' ');
        if (sel.rangeCount > 0) {
          const r = sel.getRangeAt(0);
          anchor = r.getBoundingClientRect();
        }
      }
    }

    if (!text && activeFocusPara) {
      if (activeFocusSentIdx !== undefined && activeFocusPara.sentencesEn && activeFocusPara.sentencesEn[activeFocusSentIdx]) {
        text = activeFocusPara.sentencesEn[activeFocusSentIdx].text;
      } else {
        text = activeFocusPara.cleanText;
      }
      paraId = activeFocusPara.id;
      const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
      if (pageWrapper) {
        rects = (activeFocusSentIdx !== undefined)
          ? getSentenceHighlightRects(activeFocusPara, activeFocusSentIdx, pageWrapper)
          : getParagraphHighlightRects(activeFocusPara, pageWrapper);
      }
    }

    if (!text) {
      vscode.postMessage({ type: 'showInfo', message: '请先在原文中划选一段文字，或点击某段落后再点击【批注】' });
      return;
    }

    hideSelectionToolbar();
    hideContextMenu();
    openAnnotationPopover({
      text: text,
      page: page,
      rects: rects,
      paraId: paraId,
      anchorRect: anchor
    });
  }

  // 添加批注便签按钮 (浮条) -> 打开就近批注编辑气泡
  const noteBtnEl = dom.btnAddNote || document.getElementById('btnAddNote');
  if (noteBtnEl) {
    noteBtnEl.addEventListener('click', triggerAddNoteFromSelection);
  }

  // 浮条事件委托保证 100% 触发批注 (防止动态生成的节点未绑定独立事件)
  const selBarEl = dom.selectionToolbar || document.getElementById('selectionToolbar');
  if (selBarEl) {
    selBarEl.addEventListener('click', (e) => {
      const btn = e.target.closest('#btnAddNote');
      if (btn) {
        triggerAddNoteFromSelection(e);
      }
    });
  }

  function triggerAskAiFromSelection(e) {
    if (e) e.stopPropagation();
    if (!currentSelectionInfo || !currentSelectionInfo.text) return;
    const targetText = currentSelectionInfo.text;
    const contextText = (activeFocusPara ? activeFocusPara.cleanText : targetText);
    hideSelectionToolbar();
    hideContextMenu();
    openAiAssistantModal({
      selectedText: targetText,
      contextText: contextText,
      page: currentSelectionInfo.page || currentPage
    });
  }

  const btnSelAi = document.getElementById('btnSelectionAi');
  if (btnSelAi) {
    btnSelAi.addEventListener('click', triggerAskAiFromSelection);
  }
  const ctxAskAi = document.getElementById('ctxBtnAskAi');
  if (ctxAskAi) {
    ctxAskAi.addEventListener('click', triggerAskAiFromSelection);
  }

  // 浮条事件委托保证 100% 触发问AI
  if (selBarEl) {
    selBarEl.addEventListener('click', (e) => {
      const btn = e.target.closest('#btnSelectionAi');
      if (btn) {
        triggerAskAiFromSelection(e);
      }
    });
  }

  // 添加批注便签按钮 (右键菜单)
  if (dom.ctxBtnAddNote) {
    dom.ctxBtnAddNote.addEventListener('click', triggerAddNoteFromSelection);
  }

  // 记录本页研读心得 (右键菜单 & 批注栏快速按钮)
  if (dom.ctxBtnAddPageNote) {
    dom.ctxBtnAddPageNote.addEventListener('click', (e) => {
      e.stopPropagation();
      hideContextMenu();
      openAnnotationPopover({
        text: `第 ${currentPage} 页文献总结与研读心得`,
        page: currentPage,
        isPageNote: true,
        rects: []
      });
    });
  }

  if (dom.btnAddPageNoteQuick) {
    dom.btnAddPageNoteQuick.addEventListener('click', (e) => {
      e.stopPropagation();
      openAnnotationPopover({
        text: `第 ${currentPage} 页文献总结与研读心得`,
        page: currentPage,
        isPageNote: true,
        rects: []
      });
    });
  }

  // 划词快捷复制按钮 (浮条)
  if (dom.btnQuickCopy) {
    dom.btnQuickCopy.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!currentSelectionInfo || !currentSelectionInfo.text) return;
      try {
        await navigator.clipboard.writeText(currentSelectionInfo.text);
        vscode.postMessage({ type: 'showInfo', message: '原文已成功复制到剪贴板' });
      } catch (err) {
        console.warn('Clipboard write failed:', err);
      }
      hideSelectionToolbar();
    });
  }

  // 划词查词/译句按钮 (浮条)
  dom.btnQuickTranslate.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentSelectionInfo || !currentSelectionInfo.text) return;
    const info = currentSelectionInfo;
    hideSelectionToolbar();
    hideContextMenu();

    dom.popoverSourceText.textContent = info.text;
    dom.popoverResultText.innerHTML = `<span class="mini-spinner"></span> 正在翻译...`;
    dom.quickTranslatePopover.style.display = 'block';

    const b = info.range ? info.range.getBoundingClientRect() : {
      left: window.innerWidth / 3,
      bottom: window.innerHeight / 3,
      width: 100
    };

    let left = b.left + b.width / 2 - 160;
    let top = b.bottom + 8;
    left = Math.max(10, Math.min(window.innerWidth - 340, left));
    top = Math.max(10, Math.min(window.innerHeight - 200, top));
    dom.quickTranslatePopover.style.left = `${Math.round(left)}px`;
    dom.quickTranslatePopover.style.top = `${Math.round(top)}px`;

    vscode.postMessage({
      type: 'requestTranslateSelection',
      text: info.text
    });
  });

  // 即时学术精译按钮 (右键菜单)
  if (dom.ctxBtnTranslate) {
    dom.ctxBtnTranslate.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!currentSelectionInfo || !currentSelectionInfo.text) return;
      if (dom.btnQuickTranslate) {
        dom.btnQuickTranslate.click();
      }
    });
  }

  // 复制英文原文 (右键菜单)
  if (dom.ctxBtnCopy) {
    dom.ctxBtnCopy.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!currentSelectionInfo || !currentSelectionInfo.text) return;
      const text = currentSelectionInfo.text;
      try {
        await navigator.clipboard.writeText(text);
        vscode.postMessage({ type: 'showInfo', message: '原文已成功复制到剪贴板' });
      } catch (err) {
        console.warn('Clipboard write failed:', err);
      }
      hideContextMenu();
    });
  }

  // 定位对应翻译卡片 (右键菜单)
  if (dom.ctxBtnLocate) {
    dom.ctxBtnLocate.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!currentSelectionInfo) return;
      hideContextMenu();
      if (currentSelectionInfo.paraIndex !== undefined) {
        const card = document.getElementById(`transCard_${currentPage}_${currentSelectionInfo.paraIndex}`);
        if (card) {
          highlightCard(card);
          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      } else if (currentSelectionInfo.range) {
        alignRightSentenceHighlight(currentSelectionInfo.range, currentSelectionInfo.text);
      }
    });
  }

  // 全局菜单按钮 (整页翻译, 适合宽度, 上一页, 下一页, 导出笔记)
  if (dom.ctxBtnTranslatePage) {
    dom.ctxBtnTranslatePage.addEventListener('click', () => {
      hideContextMenu();
      if (dom.translateAllBtn) dom.translateAllBtn.click();
    });
  }

  if (dom.ctxBtnFitWidth) {
    dom.ctxBtnFitWidth.addEventListener('click', () => {
      hideContextMenu();
      if (dom.zoomFitBtn) dom.zoomFitBtn.click();
    });
  }

  if (dom.ctxBtnPrevPage) {
    dom.ctxBtnPrevPage.addEventListener('click', () => {
      hideContextMenu();
      if (dom.prevPageBtn) dom.prevPageBtn.click();
    });
  }

  if (dom.ctxBtnNextPage) {
    dom.ctxBtnNextPage.addEventListener('click', () => {
      hideContextMenu();
      if (dom.nextPageBtn) dom.nextPageBtn.click();
    });
  }

  if (dom.ctxBtnExportNotes) {
    dom.ctxBtnExportNotes.addEventListener('click', () => {
      hideContextMenu();
      if (dom.exportNotesBtn) dom.exportNotesBtn.click();
    });
  }

  // ====================== 段落聚焦快捷浮条事件绑定 ======================

  // 段落聚焦快捷浮条按钮
  if (dom.btnFocusHighlight) {
    dom.btnFocusHighlight.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!activeFocusPara) return;
      const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
      const rawRects = (activeFocusSentIdx !== undefined)
        ? (pageWrapper ? getSentenceHighlightRects(activeFocusPara, activeFocusSentIdx, pageWrapper) : [])
        : (pageWrapper ? getParagraphHighlightRects(activeFocusPara, pageWrapper) : []);
      const targetText = (activeFocusSentIdx !== undefined && activeFocusPara.sentencesEn && activeFocusPara.sentencesEn[activeFocusSentIdx])
        ? activeFocusPara.sentencesEn[activeFocusSentIdx].text
        : activeFocusPara.cleanText;

      addAnnotation({
        text: targetText,
        color: selectedHighlightColor,
        note: '',
        page: currentPage,
        rawRects: rawRects,
        paraIndex: activeFocusPara.id
      });
      hideParaFocusBar();
      vscode.postMessage({ type: 'showInfo', message: `已成功为此${activeFocusSentIdx !== undefined ? '句子' : '段落'}添加高亮` });
    });
  }

  if (dom.btnFocusAi || document.getElementById('btnFocusAi')) {
    const btn = dom.btnFocusAi || document.getElementById('btnFocusAi');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetPara = activeFocusPara || (currentParagraphs && currentParagraphs[0]);
      const targetText = (activeFocusSentIdx !== undefined && targetPara && targetPara.sentencesEn && targetPara.sentencesEn[activeFocusSentIdx])
        ? targetPara.sentencesEn[activeFocusSentIdx].text
        : (targetPara ? targetPara.cleanText : '');
      openAiAssistantModal({
        selectedText: targetText,
        contextText: targetPara ? targetPara.cleanText : targetText,
        page: currentPage
      });
      hideParaFocusBar();
    });
  }

  if (dom.btnFocusNote) {
    dom.btnFocusNote.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!activeFocusPara) return;
      const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
      const rawRects = (activeFocusSentIdx !== undefined)
        ? (pageWrapper ? getSentenceHighlightRects(activeFocusPara, activeFocusSentIdx, pageWrapper) : [])
        : (pageWrapper ? getParagraphHighlightRects(activeFocusPara, pageWrapper) : []);
      const targetText = (activeFocusSentIdx !== undefined && activeFocusPara.sentencesEn && activeFocusPara.sentencesEn[activeFocusSentIdx])
        ? activeFocusPara.sentencesEn[activeFocusSentIdx].text
        : activeFocusPara.cleanText;

      openAnnotationPopover({
        text: targetText,
        page: currentPage,
        rects: rawRects,
        paraId: activeFocusPara.id,
        anchorRect: dom.btnFocusNote.getBoundingClientRect()
      });
      hideParaFocusBar();
    });
  }

  if (dom.btnFocusTranslate) {
    dom.btnFocusTranslate.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!activeFocusPara) return;
      // 联动聚焦右侧卡片与该句子
      const card = document.getElementById(`transCard_${currentPage}_${activeFocusPara.id}`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        clearSentenceHighlights();
        let row = null;
        if (activeFocusSentIdx !== undefined) {
          row = card.querySelector(`.sentence-pair-row[data-sent-idx="${activeFocusSentIdx}"]`);
        }
        if (row) {
          highlightSentenceCard(row);
          row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
          highlightCard(card);
        }
      }
      triggerParagraphTranslate(currentPage, activeFocusPara, true);
    });
  }

  if (dom.btnFocusCopy) {
    dom.btnFocusCopy.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!activeFocusPara) return;
      const targetText = (activeFocusSentIdx !== undefined && activeFocusPara.sentencesEn && activeFocusPara.sentencesEn[activeFocusSentIdx])
        ? activeFocusPara.sentencesEn[activeFocusSentIdx].text
        : activeFocusPara.cleanText;
      try {
        await navigator.clipboard.writeText(targetText);
        vscode.postMessage({ type: 'showInfo', message: `已复制当前${activeFocusSentIdx !== undefined ? '句子' : '段落'}文本` });
      } catch (err) {}
      hideParaFocusBar();
    });
  }

  if (dom.btnCloseFocusBar) {
    dom.btnCloseFocusBar.addEventListener('click', (e) => {
      e.stopPropagation();
      hideParaFocusBar();
      clearAllHighlights();
      clearSentenceHighlights();
    });
  }

  // 点击外部收起右键菜单与气泡
  window.addEventListener('mousedown', (e) => {
    if (e.button === 0) {
      if (dom.paraFocusBar && dom.paraFocusBar.style.display !== 'none' && !dom.paraFocusBar.contains(e.target)) {
        if (!e.target.closest('[data-para-id]')) {
          hideParaFocusBar();
        }
      }
      if (dom.pdfContextMenu && dom.pdfContextMenu.style.display !== 'none' && !dom.pdfContextMenu.contains(e.target)) {
        hideContextMenu();
      }
      if (dom.annotationPopover && dom.annotationPopover.style.display !== 'none' && !dom.annotationPopover.contains(e.target)) {
        if (!e.target.closest('#btnAddNote') && !e.target.closest('#ctxBtnAddNote') && !e.target.closest('#ctxBtnEditAnnot') && !e.target.closest('.note-pin-badge') && !e.target.closest('.btn-row-note') && !e.target.closest('#btnFocusNote') && !e.target.closest('#btnAddPageNoteQuick')) {
          hideAnnotationPopover();
        }
      }
    }
  });
  window.addEventListener('click', (e) => {
    if (dom.pdfContextMenu && dom.pdfContextMenu.style.display !== 'none') {
      if (!dom.pdfContextMenu.contains(e.target)) {
        hideContextMenu();
      }
    }
  });

  // 全局快捷键监听 (H: 高亮, N: 笔记, T: 翻译, Esc: 关闭)
  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
      if (e.key === 'Escape') {
        if (dom.noteModal) dom.noteModal.style.display = 'none';
      }
      return;
    }

    if (e.key === 'Escape') {
      hideContextMenu();
      hideSelectionToolbar();
      hideQuickTranslatePopover();
      hideAnnotationPopover();
      hideHoverTooltip();
      if (dom.noteModal) dom.noteModal.style.display = 'none';
      return;
    }

    if (!currentSelectionInfo || !currentSelectionInfo.text) return;

    if (e.key === 'h' || e.key === 'H') {
      e.preventDefault();
      addAnnotation({
        text: currentSelectionInfo.text,
        color: selectedHighlightColor,
        note: '',
        page: currentSelectionInfo.page,
        rawRects: currentSelectionInfo.rawRects,
        paraIndex: currentSelectionInfo.paraIndex
      });
      hideContextMenu();
      hideSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      const info = currentSelectionInfo;
      hideContextMenu();
      hideSelectionToolbar();
      openAnnotationPopover({
        text: info.text,
        page: info.page || currentPage,
        rects: info.rawRects || [],
        paraId: info.paraIndex,
        anchorRect: info.bounding
      });
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      if (dom.btnQuickTranslate) {
        dom.btnQuickTranslate.click();
      }
    } else if ((e.key === 'q' || e.key === 'Q') && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const targetText = currentSelectionInfo ? currentSelectionInfo.text : (activeFocusPara ? activeFocusPara.cleanText : '');
      const contextText = activeFocusPara ? activeFocusPara.cleanText : targetText;
      openAiAssistantModal({
        selectedText: targetText,
        contextText: contextText,
        page: currentPage
      });
      hideContextMenu();
      hideSelectionToolbar();
      hideParaFocusBar();
    } else if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const text = currentSelectionInfo.text;
      navigator.clipboard.writeText(text).then(() => {
        vscode.postMessage({ type: 'showInfo', message: '原文已成功复制到剪贴板' });
      }).catch(() => {});
      hideContextMenu();
      hideSelectionToolbar();
    }
  });

  function handleSelectionTranslateResult(msg) {
    if (dom.popoverResultText) dom.popoverResultText.textContent = msg.translated;
    if (dom.instantTranslatedText) dom.instantTranslatedText.textContent = msg.translated;
  }

  // 视图切换：卡片对照 vs 沉浸全文精读
  let currentRightView = 'cards';

  if (dom.btnViewCards && dom.btnViewArticle) {
    dom.btnViewCards.addEventListener('click', () => {
      currentRightView = 'cards';
      dom.btnViewCards.classList.add('active');
      dom.btnViewArticle.classList.remove('active');
      dom.transListContainer.style.display = 'block';
      if (dom.articleFlowContainer) dom.articleFlowContainer.style.display = 'none';
    });

    dom.btnViewArticle.addEventListener('click', () => {
      currentRightView = 'article';
      dom.btnViewArticle.classList.add('active');
      dom.btnViewCards.classList.remove('active');
      dom.transListContainer.style.display = 'none';
      if (dom.articleFlowContainer) {
        dom.articleFlowContainer.style.display = 'block';
        renderArticleFlow(currentPage, currentParagraphs);
      }
    });
  }

  // 即时划词卡片按钮
  if (dom.btnCloseInstant) {
    dom.btnCloseInstant.addEventListener('click', () => {
      dom.instantTranslateCard.style.display = 'none';
    });
  }

  if (dom.btnCopyInstantZh) {
    dom.btnCopyInstantZh.addEventListener('click', () => {
      const text = dom.instantTranslatedText ? dom.instantTranslatedText.textContent : '';
      if (text) {
        navigator.clipboard.writeText(text);
        vscode.postMessage({ type: 'showInfo', message: '已复制译文到剪贴板' });
      }
    });
  }

  if (dom.btnNoteFromInstant) {
    dom.btnNoteFromInstant.addEventListener('click', () => {
      if (!currentSelectionInfo) return;
      openAnnotationPopover({
        text: currentSelectionInfo.text,
        page: currentSelectionInfo.page || currentPage,
        rects: currentSelectionInfo.rawRects || [],
        paraId: currentSelectionInfo.paraIndex,
        anchorRect: dom.btnNoteFromInstant.getBoundingClientRect()
      });
    });
  }

  // 底部速照栏操作按钮
  if (dom.btnCloseDocked) {
    dom.btnCloseDocked.addEventListener('click', () => {
      dom.dockedInspector.style.display = 'none';
    });
  }

  if (dom.btnCopyDockedZh) {
    dom.btnCopyDockedZh.addEventListener('click', () => {
      const text = dom.dockedZhText ? dom.dockedZhText.textContent : '';
      if (text) {
        navigator.clipboard.writeText(text);
        vscode.postMessage({ type: 'showInfo', message: '已复制中文译文到剪贴板' });
      }
    });
  }

  if (dom.btnCopyDockedEn) {
    dom.btnCopyDockedEn.addEventListener('click', () => {
      const text = dom.dockedEnText ? dom.dockedEnText.textContent : '';
      if (text) {
        navigator.clipboard.writeText(text);
        vscode.postMessage({ type: 'showInfo', message: '已复制英文原文到剪贴板' });
      }
    });
  }

  if (dom.btnNoteFromDocked) {
    dom.btnNoteFromDocked.addEventListener('click', (e) => {
      e.stopPropagation();
      const text = dom.dockedEnText ? dom.dockedEnText.textContent : '';
      if (!text) return;
      const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
      let rects = null;
      if (activeFocusPara) {
        if (activeFocusSentIdx !== undefined) {
          rects = getSentenceHighlightRects(activeFocusPara, activeFocusSentIdx, pageWrapper);
        } else {
          rects = getParagraphHighlightRects(activeFocusPara, pageWrapper);
        }
      }
      openAnnotationPopover({
        text: text,
        page: currentPage,
        rects: rects || [],
        paraId: activeFocusPara ? activeFocusPara.id : undefined,
        anchorRect: dom.btnNoteFromDocked.getBoundingClientRect()
      });
    });
  }

  function openNoteModal(quoteText, rects = null, paraId = undefined) {
    openAnnotationPopover({
      text: quoteText || (currentSelectionInfo ? currentSelectionInfo.text : ''),
      page: currentPage,
      rects: rects || (currentSelectionInfo ? currentSelectionInfo.rawRects : []),
      paraId: paraId
    });
  }

  dom.closePopoverBtn.addEventListener('click', hideQuickTranslatePopover);
  function hideQuickTranslatePopover() {
    dom.quickTranslatePopover.style.display = 'none';
  }

  // ====================== 批注管理与高亮渲染 ======================
  function addAnnotation({ text, color, note, page = currentPage, rawRects = null, paraIndex = undefined }) {
    if (!text) return;

    let targetParaId = paraIndex;
    if (targetParaId === undefined || targetParaId === -1) {
      for (const p of currentParagraphs) {
        if ((p.cleanText || '').includes(text)) {
          targetParaId = p.id;
          break;
        }
      }
    }

    let lineRects = [];
    if (rawRects && rawRects.length > 0) {
      lineRects = mergeAdjacentLineRects(rawRects);
    } else if (currentSelectionInfo && currentSelectionInfo.range) {
      const range = currentSelectionInfo.range;
      const clientRects = Array.from(range.getClientRects());
      const pageWrapper = document.getElementById(`pageWrapper_${page}`);
      const parentRect = pageWrapper ? pageWrapper.getBoundingClientRect() : { left: 0, top: 0 };
      const unmerged = clientRects.map(r => ({
        left: Math.round(r.left - parentRect.left),
        top: Math.round(r.top - parentRect.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      }));
      lineRects = mergeAdjacentLineRects(unmerged);
    }

    // 以缩放无损坐标归一化存储
    const normalizedRects = lineRects.map(r => ({
      left: r.left / currentScale,
      top: r.top / currentScale,
      width: r.width / currentScale,
      height: r.height / currentScale
    }));

    const annotation = {
      id: 'annot_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      page: page,
      text: text,
      color: color || selectedHighlightColor || 'yellow',
      note: note || '',
      paraIndex: targetParaId !== -1 ? targetParaId : undefined,
      timestamp: Date.now(),
      rects: normalizedRects
    };

    paperData.annotations.push(annotation);

    vscode.postMessage({
      type: 'saveAnnotations',
      annotations: paperData.annotations
    });

    if (currentPage === page) {
      const annotLayer = document.getElementById(`annotLayer_${currentPage}`);
      if (annotLayer) renderPageAnnotations(currentPage, annotLayer);
    }

    updateNotesBadge();
    renderNotesList();

    if (note) {
      switchTab('notes');
      vscode.postMessage({ type: 'showInfo', message: '已成功保存文献笔记！' });
    } else {
      vscode.postMessage({ type: 'showInfo', message: '已添加高亮标记' });
    }
  }

  /**
   * 批注 → 段落：**引文文字是稳定标识，段落编号只做兜底**。
   *
   * 为什么：视觉手术会合并/拆分段落并重新编号，历史批注里存的 paraIndex 很可能
   * 已经指到另一个段落上（症状是"点批注跳到别的段"）。引文文字不会因为重新编号而失效。
   */
  function findParaForAnnotation(annot) {
    const list = currentParagraphs || [];
    if (!annot) return null;
    const text = annot.text || '';
    const matches = para =>
      !!para && !!text && ((para.cleanText || '').includes(text) || text.includes(para.cleanText || ''));
    const byId = annot.paraIndex !== undefined ? list.find(p => p.id === annot.paraIndex) : null;
    if (byId && (!text || matches(byId))) return byId;
    if (text) {
      const byText = list.find(matches);
      if (byText) return byText;
    }
    return byId || null;
  }

  /**
   * 把宿主转换好的 Zotero 批注并进 `paperData.annotations`（只读导入）。
   *
   * 【为什么按 id 判重而不是整批覆盖】
   *   ① `zoteroData` 可能到两次（webviewReady 一趟只取元数据、pdfOpened 一趟带页高取批注），
   *      整批覆盖会把用户在两次之间加的本机批注冲掉；
   *   ② 用户可能对导入的批注改过颜色/补过笔记，下次打开时不能被 Zotero 原样覆盖回去。
   *   所以：id 已存在就整条跳过 —— 本机的永远是"更新的那份"。
   *
   * 【为什么只读】Zotero 9.0.6 的本地接口只有 GET（写接口是 Zotero 10+），
   * 直改它的库官方明确警告会损坏库；扩展这边也绝不回写。
   */
  function mergeZoteroAnnotations(incoming) {
    if (!Array.isArray(incoming) || incoming.length === 0) return 0;
    if (!Array.isArray(paperData.annotations)) paperData.annotations = [];
    const existing = new Set(paperData.annotations.map(a => a && a.id));
    let added = 0;
    incoming.forEach(a => {
      if (!a || !a.id || existing.has(a.id)) return;
      // 只认带有效矩形的：没有 rects 的批注在本机渲染路径里会被当成"待修复"去猜段落位置，
      // 那是给用户自己划的批注准备的分支，不该被外部数据触发
      if (!Array.isArray(a.rects) || a.rects.length === 0) return;
      paperData.annotations.push({
        id: a.id,
        zoteroKey: a.zoteroKey || '',
        page: a.page,
        text: a.text || '',
        color: a.color || 'yellow',
        note: a.note || '',
        rects: a.rects,
        paraIndex: undefined,
        createdAt: new Date().toISOString(),
        source: 'zotero',
        annotationType: a.annotationType || '',
        tags: Array.isArray(a.tags) ? a.tags : []
      });
      existing.add(a.id);
      added++;
    });
    if (added > 0) {
      try {
        vscode.postMessage({ type: 'saveAnnotations', annotations: paperData.annotations });
      } catch (e) {
        console.warn('[Viewer] 保存导入的 Zotero 批注失败:', e && e.message);
      }
      try {
        updateNotesBadge();
        renderNotesList();
        // 当前页重画一遍，导入的高亮立刻可见（其他页在翻到时按 paperData 渲染）。
        // 元素 id 口径与 deleteAnnotationById 等处一致：`annotLayer_<页码>`。
        const annotLayer = document.getElementById(`annotLayer_${currentPage}`);
        if (annotLayer) renderPageAnnotations(currentPage, annotLayer);
      } catch (e) {
        console.warn('[Viewer] 刷新区批注显示失败（数据已保存）:', e && e.message);
      }
    }
    return added;
  }

  function jumpToTranslationCardForAnnotation(annot) {
    if (!annot) return;
    switchTab('trans');
    if (currentRightView === 'article') {
      const btnCards = document.getElementById('btnViewCards');
      if (btnCards) btnCards.click();
    }

    const targetPara = findParaForAnnotation(annot);
    if (!targetPara) return;

    const card = document.getElementById(`transCard_${annot.page}_${targetPara.id}`);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      clearSentenceHighlights();

      let matchedSentIdx = -1;
      let maxOverlap = 0;
      if (targetPara.sentencesEn && targetPara.sentencesEn.length > 0) {
        // 1. 词重叠度打分匹配（有效抵御 PDF 换行连字符断字、标点与空白差异）
        targetPara.sentencesEn.forEach((enSent, idx) => {
          const sentText = typeof enSent === 'string' ? enSent : (enSent ? enSent.text : '');
          const score = getOverlapScore(annot.text || '', sentText);
          if (score > maxOverlap) {
            maxOverlap = score;
            matchedSentIdx = idx;
          }
        });
        // 2. 子串兜底匹配
        if (matchedSentIdx === -1) {
          matchedSentIdx = targetPara.sentencesEn.findIndex(s => {
            const st = (s && s.text) || '';
            const at = annot.text || '';
            return st === at || (st && at && (st.includes(at) || at.includes(st)));
          });
        }
        // 3. 兜底：如果存在句子结构但未精准匹配到（如短词注释），默认定位到首句
        if (matchedSentIdx === -1) {
          matchedSentIdx = 0;
        }
      }

      let targetRow = null;
      if (matchedSentIdx >= 0) {
        targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${matchedSentIdx}"]`);
      }
      if (!targetRow) {
        targetRow = card.querySelector('.sentence-pair-row');
      }

      if (targetRow) {
        highlightSentenceCard(targetRow);
        targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        highlightCard(card);
      }

      if (matchedSentIdx >= 0) {
        const zhSpans = card.querySelectorAll('.zh-sentence');
        if (zhSpans.length > 0 && zhSpans[matchedSentIdx]) {
          zhSpans[matchedSentIdx].classList.add('sentence-matched');
        }
        const enSpans = card.querySelectorAll('.en-sentence');
        if (enSpans.length > 0 && enSpans[matchedSentIdx]) {
          enSpans[matchedSentIdx].classList.add('sentence-matched');
        }
      }

      // 同时在 PDF 原件上精准聚焦该句高光
      focusParagraphOnPdf(targetPara, matchedSentIdx >= 0 ? matchedSentIdx : undefined);
    }
  }

  function renderPageAnnotations(pageNum, annotLayerDiv) {
    annotLayerDiv.innerHTML = '';
    const pageAnnots = paperData.annotations.filter((a) => a.page === pageNum);
    if (pageAnnots.length === 0) return;

    let hasRepaired = false;
    const pageWrapper = document.getElementById(`pageWrapper_${pageNum}`);

    pageAnnots.forEach((annot) => {
      // 自动修复：若缺少 rects，利用当前页面已解析的段落与句子自动补全物理高亮矩形
      if ((!annot.rects || annot.rects.length === 0) && pageWrapper && currentParagraphs && currentParagraphs.length > 0) {
        // 引文文字优先、编号兜底：视觉手术重新编号后，编号可能已经指到别的段（见 findParaForAnnotation）
        const matchedPara = findParaForAnnotation(annot);
        if (matchedPara) {
          let matchedSentIdx = undefined;
          if (matchedPara.sentencesEn) {
            const sIdx = matchedPara.sentencesEn.findIndex(s => s.text === annot.text || (s.text && annot.text && (s.text.includes(annot.text) || annot.text.includes(s.text))));
            if (sIdx !== -1) matchedSentIdx = sIdx;
          }
          const rawRects = (matchedSentIdx !== undefined)
            ? getSentenceHighlightRects(matchedPara, matchedSentIdx, pageWrapper)
            : getParagraphHighlightRects(matchedPara, pageWrapper);

          if (rawRects && rawRects.length > 0) {
            const merged = mergeAdjacentLineRects(rawRects);
            annot.rects = merged.map(r => ({
              left: r.left / currentScale,
              top: r.top / currentScale,
              width: r.width / currentScale,
              height: r.height / currentScale
            }));
            if (annot.paraIndex === undefined) {
              annot.paraIndex = matchedPara.id;
            }
            hasRepaired = true;
          }
        }
      }

      if (!annot.rects || annot.rects.length === 0) return;

      annot.rects.forEach(r => {
        const mark = document.createElement('div');
        mark.className = `highlight-mark ${annot.color}`;
        mark.dataset.annotId = annot.id;
        const baseH = Math.round(r.height * currentScale);
        const padY = Math.max(1, Math.round(baseH * 0.08));
        mark.style.left = `${Math.round(r.left * currentScale)}px`;
        mark.style.top = `${Math.round(r.top * currentScale) + padY}px`;
        mark.style.width = `${Math.round(r.width * currentScale)}px`;
        mark.style.height = `${Math.max(6, baseH - padY * 2)}px`;
        // 连原生 title 提示也不挂：鼠标滑过高亮句子时不应该有任何东西冒出来。
        // 需要看批注内容/编辑时，点击高亮即可打开批注卡片并联动跳转至对照翻译卡片。
        mark.addEventListener('click', (e) => {
          e.stopPropagation();
          openAnnotationPopover({ existingAnnot: annot, anchorRect: mark.getBoundingClientRect() });
          jumpToTranslationCardForAnnotation(annot);
        });

        annotLayerDiv.appendChild(mark);
      });

      // 如果包含批注便签文字，在最后一截高亮末端右上角绘制精致图钉徽章
      if (annot.note && annot.note.trim()) {
        const lastRect = annot.rects[annot.rects.length - 1];
        const pin = document.createElement('div');
        pin.className = `note-pin-badge ${annot.color}`;
        pin.dataset.annotId = annot.id;
        pin.title = '批注';
        pin.innerHTML = `✍️`;

        pin.style.left = `${Math.round((lastRect.left + lastRect.width) * currentScale) - 6}px`;
        pin.style.top = `${Math.round(lastRect.top * currentScale) - 8}px`;

        // 点击打开批注卡片并联动跳转至对应翻译卡片
        pin.addEventListener('click', (e) => {
          e.stopPropagation();
          openAnnotationPopover({ existingAnnot: annot, anchorRect: pin.getBoundingClientRect() });
          jumpToTranslationCardForAnnotation(annot);
        });

        annotLayerDiv.appendChild(pin);
      }
    });

    if (hasRepaired) {
      vscode.postMessage({
        type: 'saveAnnotations',
        annotations: paperData.annotations
      });
    }
  }

  function updateNotesBadge() {
    const count = paperData.annotations ? paperData.annotations.length : 0;
    if (dom.notesCount) dom.notesCount.textContent = count;
    if (dom.filterCountAll) dom.filterCountAll.textContent = count;
  }

  function renderNotesList() {
    dom.notesListContainer.innerHTML = '';

    const allAnnotations = paperData.annotations || [];
    updateNotesBadge();

    let filtered = allAnnotations;

    // 颜色筛选
    if (currentNotesColorFilter && currentNotesColorFilter !== 'all') {
      filtered = filtered.filter(a => a.color === currentNotesColorFilter);
    }

    // 关键词搜索筛选 (原文或批注)
    if (currentNotesSearchQuery && currentNotesSearchQuery.trim()) {
      const q = currentNotesSearchQuery.trim().toLowerCase();
      filtered = filtered.filter(a => {
        const matchText = (a.text || '').toLowerCase().includes(q);
        const matchNote = (a.note || '').toLowerCase().includes(q);
        return matchText || matchNote;
      });
    }

    if (filtered.length === 0) {
      if (allAnnotations.length === 0) {
        dom.notesListContainer.innerHTML = `
          <div class="empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            <p>暂无批注记录。<br>在左侧 PDF 划选文字后点击【高亮】或【批注】即可保存！</p>
          </div>`;
      } else {
        dom.notesListContainer.innerHTML = `
          <div class="empty-state">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <p>未找到符合条件的批注或笔记<br><span style="font-size: 11px; opacity: 0.7;">尝试清空搜索框或切换颜色分类</span></p>
          </div>`;
      }
      return;
    }

    const colorNames = {
      yellow: '核心要点',
      green: '论据数据',
      blue: '公式方法',
      pink: '疑难待查'
    };

    filtered.forEach((annot) => {
      const card = document.createElement('div');
      card.className = 'note-card';
      card.id = `noteCard_${annot.id}`;
      card.dataset.annotId = annot.id;

      card.innerHTML = `
        <div class="note-card-top">
          <div class="note-color-badge" title="点击切换高亮颜色">
            <span class="color-indicator ${annot.color}"></span>
            <span>第 ${annot.page} 页 · ${colorNames[annot.color] || '高亮'}</span>
          </div>
          <span class="note-time">${new Date(annot.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
        <div class="note-quote" title="双击快速复制原文">${renderEnTextHtml(annot.text)}</div>
        <div class="note-content-display">
          ${annot.note ? `<div class="note-content">${renderEnTextHtml(annot.note)}</div>` : `<div class="note-content empty-note" style="color: var(--text-secondary); font-style: italic; font-size: 11px; cursor: pointer;">+ 点击补充批注心得</div>`}
        </div>
        <div class="note-inline-editor" style="display: none; margin-top: 8px;">
          <textarea class="note-inline-textarea" style="width: 100%; box-sizing: border-box; background: var(--bg-primary); border: 1px solid var(--accent-color); border-radius: 6px; padding: 6px 8px; color: var(--text-primary); font-size: 12px; resize: vertical; min-height: 56px; outline: none;"></textarea>
          <div style="display: flex; justify-content: flex-end; gap: 6px; margin-top: 6px;">
            <button class="btn-cancel-inline" style="background: transparent; border: 1px solid var(--border-color); color: var(--text-secondary); border-radius: 4px; padding: 2px 8px; font-size: 11px; cursor: pointer;">取消</button>
            <button class="btn-save-inline" style="background: var(--accent-color); border: none; color: #fff; border-radius: 4px; padding: 2px 10px; font-size: 11px; cursor: pointer; font-weight: 500;">保存</button>
          </div>
        </div>
        <div class="note-card-bottom">
          <button class="btn-card-action btn-ask-ai-from-note" style="color: #6366f1; font-weight: 500;" title="针对此疑点向 AI 提问">
            问AI
          </button>
          <button class="btn-card-action btn-edit-note" title="编辑批注内容">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            编辑
          </button>
          <button class="btn-card-action btn-copy-annot" title="复制批注与引文">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
            复制
          </button>
          <button class="btn-card-action btn-jump" title="跳转到 PDF 原文位置">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6"/></svg>
            定位
          </button>
          <button class="btn-card-action btn-del" style="color: #ff6b6b;" title="删除这条批注">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
            删除
          </button>
        </div>
      `;

      // 绑定行内编辑
      const displayDiv = card.querySelector('.note-content-display');
      const editorDiv = card.querySelector('.note-inline-editor');
      const textarea = card.querySelector('.note-inline-textarea');
      const btnEdit = card.querySelector('.btn-edit-note');
      const btnCancel = card.querySelector('.btn-cancel-inline');
      const btnSave = card.querySelector('.btn-save-inline');

      const startEditing = () => {
        textarea.value = annot.note || '';
        displayDiv.style.display = 'none';
        editorDiv.style.display = 'block';
        textarea.focus();
      };

      const btnAskAi = card.querySelector('.btn-ask-ai-from-note');
      if (btnAskAi) {
        btnAskAi.addEventListener('click', (e) => {
          e.stopPropagation();
          let contextText = annot.text;
          if (annot.paraIndex !== undefined) {
            const matchP = currentParagraphs.find(p => p.id === annot.paraIndex);
            if (matchP) contextText = matchP.cleanText;
          }
          openAiAssistantModal({
            selectedText: annot.text,
            contextText: contextText,
            page: annot.page,
            noteType: '疑难待查'
          });
        });
      }

      btnEdit.addEventListener('click', (e) => {
        e.stopPropagation();
        startEditing();
      });

      const emptyNoteDiv = card.querySelector('.empty-note');
      if (emptyNoteDiv) {
        emptyNoteDiv.addEventListener('click', (e) => {
          e.stopPropagation();
          startEditing();
        });
      }

      btnCancel.addEventListener('click', (e) => {
        e.stopPropagation();
        editorDiv.style.display = 'none';
        displayDiv.style.display = 'block';
      });

      btnSave.addEventListener('click', (e) => {
        e.stopPropagation();
        annot.note = textarea.value.trim();
        annot.timestamp = Date.now();
        vscode.postMessage({
          type: 'saveAnnotations',
          annotations: paperData.annotations
        });
        editorDiv.style.display = 'none';
        displayDiv.style.display = 'block';
        renderNotesList();
        if (currentPage === annot.page) {
          const annotLayer = document.getElementById(`annotLayer_${currentPage}`);
          if (annotLayer) renderPageAnnotations(currentPage, annotLayer);
        }
        vscode.postMessage({ type: 'showInfo', message: '批注已更新' });
      });

      textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          btnSave.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          btnCancel.click();
        }
      });

      // 点击颜色标签快速轮换高亮色
      const colorBadge = card.querySelector('.note-color-badge');
      colorBadge.addEventListener('click', (e) => {
        e.stopPropagation();
        const colors = ['yellow', 'green', 'blue', 'pink'];
        const nextIdx = (colors.indexOf(annot.color) + 1) % colors.length;
        annot.color = colors[nextIdx];
        annot.timestamp = Date.now();
        vscode.postMessage({
          type: 'saveAnnotations',
          annotations: paperData.annotations
        });
        renderNotesList();
        if (currentPage === annot.page) {
          const annotLayer = document.getElementById(`annotLayer_${currentPage}`);
          if (annotLayer) renderPageAnnotations(currentPage, annotLayer);
        }
      });

      // 复制
      card.querySelector('.btn-copy-annot').addEventListener('click', async (e) => {
        e.stopPropagation();
        const textToCopy = `【文献引文 (P.${annot.page})】\n${annot.text}\n\n【我的批注】\n${annot.note || '(无)'}`;
        try {
          await navigator.clipboard.writeText(textToCopy);
          vscode.postMessage({ type: 'showInfo', message: '批注与原文已复制到剪贴板' });
        } catch (err) {}
      });

      // 双击引用快速复制原文
      card.querySelector('.note-quote').addEventListener('dblclick', async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(annot.text);
          vscode.postMessage({ type: 'showInfo', message: '原文已成功复制' });
        } catch (err) {}
      });

      // 定位跳转
      const jumpToAnnotation = async () => {
        if (currentPage !== annot.page) {
          await renderPage(annot.page);
          await new Promise(r => setTimeout(r, 60));
        }

        const pageWrapper = document.getElementById(`pageWrapper_${annot.page}`);
        if (!pageWrapper || !dom.pdfViewerContainer) return;

        // 1. 若批注有准确的矩形坐标，直接定位并闪烁高光
        if (annot.rects && annot.rects.length > 0) {
          const r = annot.rects[0];
          const targetY = pageWrapper.offsetTop + r.top * currentScale - 120;
          dom.pdfViewerContainer.scrollTo({ top: Math.max(0, targetY), behavior: 'smooth' });

          const marks = pageWrapper.querySelectorAll(`.highlight-mark[data-annot-id="${annot.id}"]`);
          marks.forEach(m => {
            m.classList.remove('annot-jump-flash');
            void m.offsetWidth;
            m.classList.add('annot-jump-flash');
            setTimeout(() => m.classList.remove('annot-jump-flash'), 2200);
          });
          jumpToTranslationCardForAnnotation(annot);
          return;
        }

        // 2. 若缺少 rects（如历史遗留数据），智能查找对应段落/句子并定位
        const matchedPara = findParaForAnnotation(annot);

        if (matchedPara) {
          let matchedSentIdx = undefined;
          if (matchedPara.sentencesEn) {
            let maxScore = 0;
            matchedPara.sentencesEn.forEach((enSent, idx) => {
              const sText = typeof enSent === 'string' ? enSent : (enSent ? enSent.text : '');
              const score = getOverlapScore(annot.text || '', sText);
              if (score > maxScore) {
                maxScore = score;
                matchedSentIdx = idx;
              }
            });
            if (matchedSentIdx === undefined) {
              const sIdx = matchedPara.sentencesEn.findIndex(s => s.text === annot.text || (s.text && annot.text && (s.text.includes(annot.text) || annot.text.includes(s.text))));
              if (sIdx !== -1) matchedSentIdx = sIdx;
            }
            if (matchedSentIdx === undefined && matchedPara.sentencesEn.length > 0) {
              matchedSentIdx = 0;
            }
          }

          focusParagraphOnPdf(matchedPara, matchedSentIdx);

          const pRects = (matchedSentIdx !== undefined)
            ? getSentenceHighlightRects(matchedPara, matchedSentIdx, pageWrapper)
            : getParagraphHighlightRects(matchedPara, pageWrapper);

          if (pRects && pRects.length > 0) {
            const targetY = pageWrapper.offsetTop + pRects[0].top - 120;
            dom.pdfViewerContainer.scrollTo({ top: Math.max(0, targetY), behavior: 'smooth' });
          } else {
            dom.pdfViewerContainer.scrollTo({ top: Math.max(0, pageWrapper.offsetTop - 50), behavior: 'smooth' });
          }

          // 联动聚焦右侧对照卡片
          const card = document.getElementById(`transCard_${annot.page}_${matchedPara.id}`);
          if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            clearSentenceHighlights();
            let targetRow = null;
            if (matchedSentIdx !== undefined) {
              targetRow = card.querySelector(`.sentence-pair-row[data-sent-idx="${matchedSentIdx}"]`);
            }
            if (!targetRow && matchedPara.sentencesEn && matchedPara.sentencesEn.length > 0) {
              targetRow = card.querySelector('.sentence-pair-row[data-sent-idx="0"]') || card.querySelector('.sentence-pair-row');
            }
            if (targetRow) {
              highlightSentenceCard(targetRow);
              targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            } else {
              highlightCard(card);
            }
          }
        } else {
          // 兜底直接滚到对应页面
          dom.pdfViewerContainer.scrollTo({ top: Math.max(0, pageWrapper.offsetTop - 50), behavior: 'smooth' });
        }
      };

      card.querySelector('.btn-jump').addEventListener('click', (e) => {
        e.stopPropagation();
        jumpToAnnotation();
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('.note-inline-editor') ||
            e.target.closest('.btn-card-action') ||
            e.target.closest('.note-color-badge') ||
            e.target.closest('.empty-note')) {
          return;
        }
        jumpToAnnotation();
      });

      // 删除
      card.querySelector('.btn-del').addEventListener('click', () => {
        deleteAnnotationById(annot.id);
      });

      dom.notesListContainer.appendChild(card);
    });
  }

  // 笔记搜索与筛选栏事件
  if (dom.notesSearchInput) {
    dom.notesSearchInput.addEventListener('input', (e) => {
      currentNotesSearchQuery = e.target.value;
      if (dom.clearNotesSearch) {
        dom.clearNotesSearch.style.display = currentNotesSearchQuery ? 'flex' : 'none';
      }
      renderNotesList();
    });
  }

  if (dom.clearNotesSearch) {
    dom.clearNotesSearch.addEventListener('click', () => {
      if (dom.notesSearchInput) dom.notesSearchInput.value = '';
      currentNotesSearchQuery = '';
      dom.clearNotesSearch.style.display = 'none';
      renderNotesList();
    });
  }

  document.querySelectorAll('.filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      currentNotesColorFilter = chip.getAttribute('data-color') || 'all';
      renderNotesList();
    });
  });

  // ====================== Tab 切换与工具栏控制 ======================
  // ====================== 全文公式与符号索引 ======================
  /*
   * 【为什么要做这个索引】读者（用户原话）"读人工智能的文章最重要的就是理解公式"，
   * 而论文的符号永远是"第一次出现时定义、之后到处用"——读到第 6 页忘了 $W^l$ 是什么，
   * 只能往回翻着找。索引把**全文符号**（含出现次数与首次出现页）与**全文公式**列在一起，
   * 点一下就能跳回原文/卡片，或者直接问 AI"逐符号讲透这条"。
   *
   * 【数据来源为什么是视觉回包】`visionStructure[page].segments[]` 是**按页持久化**的，
   * 里面就有规范 LaTeX（实测 15/15 片都带）；而页面卡片只在"当前页已渲染"时存在。
   * 所以索引覆盖的是"读过且视觉模型判过版式的所有页"，与翻到哪一页无关。
   */
  let mathIndexCache = null;
  let indexFilter = 'formula';
  let indexQuery = '';

  /** 结构性命令：排版指令/括号/运算号，不是"符号"（`\alpha`、`\partial` 这类是符号，保留） */
  const MATH_INDEX_SKIP_CMDS = new Set([
    'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'frac', 'dfrac', 'tfrac', 'sqrt', 'overline',
    'underline', 'mathrm', 'mathit', 'mathbf', 'mathcal', 'mathbb', 'mathfrak', 'mathsf', 'mathtt',
    'text', 'textbf', 'textit', 'operatorname', 'begin', 'end', 'array', 'matrix', 'pmatrix',
    'bmatrix', 'vmatrix', 'cases', 'aligned', 'align', 'split', 'quad', 'qquad', 'hspace', 'vspace',
    'cdot', 'cdots', 'ldots', 'dots', 'times', 'div', 'pm', 'mp', 'leq', 'geq', 'neq', 'approx',
    'equiv', 'sim', 'propto', 'to', 'rightarrow', 'leftarrow', 'Rightarrow', 'Leftarrow',
    'leftrightarrow', 'mid', 'vert', 'Vert', 'lvert', 'rvert', 'langle', 'rangle', 'colon',
    'label', 'tag', 'notag', 'nonumber', 'displaystyle', 'textstyle', 'limits', 'nolimits',
    'hat', 'widehat', 'tilde', 'widetilde', 'bar', 'vec', 'dot', 'ddot', 'overline',
    // 关系/集合/求和算子：写公式要用，但读者不会去"查 \in 是什么意思"，进符号索引只会是噪声
    'in', 'notin', 'ni', 'subset', 'subseteq', 'supset', 'supseteq', 'cup', 'cap', 'setminus',
    'forall', 'exists', 'nexists', 'infty', 'sum', 'prod', 'int', 'iint', 'oint', 'lim',
    'log', 'ln', 'lg', 'exp', 'sin', 'cos', 'tan', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh',
    'tanh', 'max', 'min', 'arg', 'det', 'dim', 'ker', 'deg', 'gcd', 'bmod', 'pmod', 'mod',
    'ast', 'star', 'circ', 'bullet', 'oplus', 'otimes', 'odot', 'wedge', 'vee', 'neg', 'land', 'lor',
    'left(', 'right)', 'text{', 'mathstrut', 'phantom', 'overset', 'underset', 'stackrel',
    'xrightarrow', 'xleftarrow', 'overbrace', 'underbrace', 'substack', 'binom', 'choose'
  ]);

  /**
   * 从 LaTeX 里抽出"符号"（变量名 + 上下标 + 希腊字母 + 算子名）。
   * 例：`\mathit{AttID}(X^l W^l, Y \mid D)` → `AttID`、`X^l`、`W^l`、`Y`、`D`
   */
  function extractMathSymbols(tex) {
    let s = String(tex == null ? '' : tex);
    // `\mathit{AttID}` / `\mathrm{ID}` / `\operatorname{softmax}` → 里面的名字才是符号
    s = s.replace(/\\(?:math(?:it|rm|bf|cal|bb|frak|sf|tt)|text(?:bf|it)?|operatorname)\s*\{([^{}]*)\}/g, ' $1 ');
    // 其余命令：结构性命令丢掉，`\alpha` 这类保留成符号
    s = s.replace(/\\([a-zA-Z]+)/g, (m, name) => (MATH_INDEX_SKIP_CMDS.has(name) ? ' ' : ` \\${name} `));
    s = s.replace(/[{}]/g, ' ');
    const tokens = s.match(/\\?[A-Za-z][A-Za-z0-9]*(?:\s*[_^]\s*(?:\{[^{}]{1,24}\}|[A-Za-z0-9\\]{1,6}))*/g) || [];
    const out = [];
    tokens.forEach(t => {
      const name = t.replace(/\s+/g, '').replace(/\{([^{}]*)\}/g, '$1');
      if (!name || name.length > 28) return;
      if (!/[A-Za-z\\]/.test(name)) return;
      if (!out.includes(name)) out.push(name);
    });
    return out;
  }

  /** 汇总全文公式与符号（按页从视觉回包 + 已归档段落里收集；带缓存） */
  function buildMathIndex() {
    if (mathIndexCache) return mathIndexCache;
    const formulas = [];
    const symbols = new Map();
    const seenTex = new Set();
    const pageKeys = Object.keys((paperData && paperData.visionStructure) || {})
      .map(Number)
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    pageKeys.forEach(page => {
      const vsAll = (paperData && paperData.visionStructure) || {};
      const entry = vsAll[String(page)] || vsAll[page] || {};
      const archive = (pageParaArchive.get(page) || []).slice();
      const paraOf = idx => archive.find(p => Number(p.id) === Number(idx));
      (entry.segments || []).forEach(seg => {
        const para = paraOf(seg.index);
        const add = (tex, kind) => {
          const t = String(tex || '').trim();
          if (!t || seenTex.has(t)) return;
          seenTex.add(t);
          const id = `f${formulas.length}`;
          formulas.push({
            id,
            tex: t,
            kind,
            page,
            paraId: para ? para.id : Number(seg.index),
            residue: para ? String(para.cleanText || '').slice(0, 160) : '',
            note: String(seg.why || '').slice(0, 40),
            symbols: extractMathSymbols(t)
          });
          formulas[formulas.length - 1].symbols.forEach(sym => {
            if (!symbols.has(sym)) symbols.set(sym, { name: sym, count: 0, firstPage: page, firstTex: t, formulas: [] });
            const rec = symbols.get(sym);
            rec.count++;
            if (rec.formulas.length < 40) rec.formulas.push({ page, tex: t, paraId: para ? para.id : Number(seg.index) });
          });
        };
        if (seg.latex) add(seg.latex, 'block');
        (seg.parts || []).forEach(part => {
          if (part && part.latex) add(part.latex, part.type === 'formula' ? 'block' : 'inline');
        });
        (seg.inline || []).forEach(item => {
          if (item && item.latex) add(item.latex, 'inline');
        });
      });
    });
    // v2.0 合并本机 2D 空间公式与行内符号索引（无需开启整页云端视觉，默认 local 模式开箱即填充「公式·符号」页签）
    const v2Idx = getV2();
    if (v2Idx && typeof v2Idx.collectUnifiedFormulas === 'function') {
      const unified = v2Idx.collectUnifiedFormulas(
        pageParaArchive,
        currentPage,
        currentParagraphs,
        paperData && paperData.visionStructure
      );
      unified.forEach(entry => {
        const t = String(entry.latex || '').trim();
        if (!t || seenTex.has(t)) return;
        seenTex.add(t);
        const page = Number(entry.page) || currentPage;
        const list = page === currentPage ? currentParagraphs : (pageParaArchive.get(page) || []);
        const para = (list || []).find(p => p && Number(p.id) === Number(entry.paraIndex));
        const id = `f${formulas.length}`;
        const syms = extractMathSymbols(t);
        formulas.push({
          id,
          tex: t,
          kind: entry.kind,
          page,
          paraId: para ? para.id : Number(entry.paraIndex || 0),
          residue: para ? String(para.cleanText || '').slice(0, 160) : '',
          note: entry.kind === 'block' ? '2D 空间重构行间公式' : '2D 行内数学符号',
          symbols: syms
        });
        syms.forEach(sym => {
          if (!symbols.has(sym)) symbols.set(sym, { name: sym, count: 0, firstPage: page, firstTex: t, formulas: [] });
          const rec = symbols.get(sym);
          rec.count++;
          if (rec.formulas.length < 40) rec.formulas.push({ page, tex: t, paraId: para ? para.id : Number(entry.paraIndex || 0) });
        });
      });
    }
    const symbolList = [...symbols.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    mathIndexCache = { formulas, symbols: symbolList };
    return mathIndexCache;
  }

  /** 索引失效（新的一页判完版式/换了文献时调用） */
  function invalidateMathIndex() {
    mathIndexCache = null;
    updateMathIndexBadge();
  }

  function updateMathIndexBadge() {
    const el = document.getElementById('indexCount');
    if (!el) return;
    const idx = mathIndexCache || buildMathIndex();
    el.textContent = String(idx.formulas.length);
  }

  /** 点索引条目：跳到对照翻译页签里的那张卡片，并在左侧 PDF 上高亮这一段 */
  function jumpToIndexEntry(page, paraId) {
    switchTab('trans');
    if (page !== currentPage) renderPage(page);
    setTimeout(() => {
      const card = document.getElementById(`transCard_${page}_${paraId}`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('index-flash');
        setTimeout(() => card.classList.remove('index-flash'), 1600);
      }
      const para = (Array.isArray(currentParagraphs) ? currentParagraphs : []).find(p => p && Number(p.id) === Number(paraId));
      if (para) {
        try {
          focusParagraphOnPdf(para);
        } catch (e) {
          console.warn('[Viewer] 索引跳转高亮失败:', e);
        }
      }
    }, page !== currentPage ? 260 : 60);
  }

  /** 直接针对索引里的这条公式问 AI（把规范 LaTeX 一起带上，见 collectFocusMath） */
  function askAiFromIndex(entry) {
    const synthetic = {
      id: entry.paraId,
      type: entry.kind === 'block' ? 'formula' : 'body',
      cleanText: entry.residue || entry.tex,
      visionLatex: entry.kind === 'block' ? entry.tex : '',
      visionInline: entry.kind === 'block' ? [] : [{ find: entry.residue || '', latex: entry.tex }]
    };
    openAiAssistantModal({
      selectedText: entry.residue || entry.tex,
      contextText: entry.residue || entry.tex,
      page: entry.page,
      focusPara: synthetic,
      noteType: '公式'
    });
  }

  function renderMathIndexPanel() {
    const host = document.getElementById('indexListContainer');
    if (!host) return;
    const idx = mathIndexCache || buildMathIndex();
    updateMathIndexBadge();
    const subtitle = document.getElementById('indexSubtitle');
    const q = indexQuery.trim().toLowerCase();
    const match = (hay, tex) => !q || String(hay || '').toLowerCase().includes(q) || String(tex || '').toLowerCase().includes(q);

    if (idx.formulas.length === 0) {
      host.innerHTML = `<div class="empty-state"><p>还没有可索引的公式。<br>翻过几页（视觉模型判过版式的页）就会自动收录在这里。</p></div>`;
      if (subtitle) subtitle.textContent = '读过的页会自动收录';
      return;
    }

    if (indexFilter === 'formula') {
      const list = idx.formulas.filter(f => match(f.tex, f.residue) || f.symbols.some(s => s.toLowerCase().includes(q)));
      if (subtitle) subtitle.textContent = `${idx.formulas.length} 条公式 · ${idx.symbols.length} 个符号`;
      host.innerHTML = list.length
        ? list
            .map(
              f => `
        <div class="index-entry" data-page="${f.page}" data-para-id="${f.paraId}">
          <div class="index-entry-head">
            <span class="index-page-tag">第 ${f.page} 页</span>
            ${f.kind === 'inline' ? '<span class="index-kind-tag">行内</span>' : ''}
            ${f.note ? `<span class="index-note">${escapeHtml(f.note)}</span>` : ''}
          </div>
          <div class="index-formula-body">${renderVisionMathHtml(f.tex, true)}</div>
          <div class="index-entry-symbols">${f.symbols.slice(0, 14).map(s => `<span class="index-sym-chip">${escapeHtml(s)}</span>`).join('')}</div>
          <div class="index-entry-actions">
            <button class="btn-index-locate" type="button">定位</button>
            <button class="btn-index-ask" type="button" data-page="${f.page}" data-para-id="${f.paraId}">讲透这条公式</button>
            <button class="btn-index-copy" type="button" data-latex="${escapeHtml(f.tex)}">复制 LaTeX</button>
          </div>
        </div>`
            )
            .join('')
        : `<div class="empty-state"><p>没有匹配的公式。</p></div>`;
      return;
    }

    // 符号视图：符号 + 出现次数 + 首次出现页（点一下跳到首次出现的那条公式）
    const symList = idx.symbols.filter(s => !q || s.name.toLowerCase().includes(q));
    if (subtitle) subtitle.textContent = `${idx.symbols.length} 个符号 · 来自 ${idx.formulas.length} 条公式`;
    host.innerHTML = symList.length
      ? `<div class="index-sym-table">${symList
          .map(
            s => `
        <div class="index-sym-row" data-page="${s.firstPage}" data-para-id="${s.formulas[0] ? s.formulas[0].paraId : ''}" title="首次出现在第 ${s.firstPage} 页">
          <span class="index-sym-name">${escapeHtml(s.name)}</span>
          <span class="index-sym-count">×${s.count}</span>
          <span class="index-sym-page">第 ${s.firstPage} 页</span>
        </div>`
          )
          .join('')}</div>`
      : `<div class="empty-state"><p>没有匹配的符号。</p></div>`;
  }

  function switchTab(tab) {
    const setActive = (btn, on) => {
      if (btn) btn.classList.toggle('active', !!on);
    };
    const setView = (view, on) => {
      if (view) view.classList.toggle('active', !!on);
    };
    setActive(dom.tabTransBtn, tab === 'trans');
    setActive(dom.tabIndexBtn, tab === 'index');
    setActive(dom.tabNotesBtn, tab === 'notes');
    setView(dom.transView, tab === 'trans');
    setView(dom.indexView, tab === 'index');
    setView(dom.notesView, tab === 'notes');
    if (tab === 'index') renderMathIndexPanel();
  }

  dom.tabTransBtn.addEventListener('click', () => switchTab('trans'));
  dom.tabNotesBtn.addEventListener('click', () => switchTab('notes'));
  if (dom.tabIndexBtn) dom.tabIndexBtn.addEventListener('click', () => switchTab('index'));
  if (dom.indexSearchInput) {
    dom.indexSearchInput.addEventListener('input', e => {
      indexQuery = e.target.value || '';
      renderMathIndexPanel();
    });
  }
  if (dom.indexFilterFormula) {
    dom.indexFilterFormula.addEventListener('click', () => {
      indexFilter = 'formula';
      dom.indexFilterFormula.classList.add('active');
      if (dom.indexFilterSymbol) dom.indexFilterSymbol.classList.remove('active');
      renderMathIndexPanel();
    });
  }
  if (dom.indexFilterSymbol) {
    dom.indexFilterSymbol.addEventListener('click', () => {
      indexFilter = 'symbol';
      dom.indexFilterSymbol.classList.add('active');
      if (dom.indexFilterFormula) dom.indexFilterFormula.classList.remove('active');
      renderMathIndexPanel();
    });
  }
  if (dom.indexListContainer) {
    dom.indexListContainer.addEventListener('click', async e => {
      const row = e.target.closest('.index-sym-row');
      if (row) {
        const pg = parseInt(row.getAttribute('data-page'), 10);
        const pid = parseInt(row.getAttribute('data-para-id'), 10);
        if (Number.isFinite(pg)) jumpToIndexEntry(pg, Number.isFinite(pid) ? pid : undefined);
        return;
      }
      const entry = e.target.closest('.index-entry');
      if (!entry) return;
      const page = parseInt(entry.getAttribute('data-page'), 10);
      const paraId = parseInt(entry.getAttribute('data-para-id'), 10);
      if (e.target.closest('.btn-index-copy')) {
        const tex = e.target.closest('.btn-index-copy').getAttribute('data-latex') || '';
        if (tex) {
          navigator.clipboard
            .writeText(tex)
            .then(() => showReaderToast('已复制 LaTeX 源码'))
            .catch(() => showReaderToast('复制失败，请手动选中公式'));
        }
        return;
      }
      if (e.target.closest('.btn-index-ask')) {
        const item = (mathIndexCache || buildMathIndex()).formulas.find(
          f => Number(f.page) === page && Number(f.paraId) === paraId && (!e.target.closest('.index-entry') || true)
        );
        if (item) askAiFromIndex(item);
        return;
      }
      // 点条目其它位置 = 定位（跳到对照翻译里的那张卡片 + 左侧高亮）
      if (Number.isFinite(page)) jumpToIndexEntry(page, Number.isFinite(paraId) ? paraId : undefined);
    });
  }

  dom.prevPageBtn.addEventListener('click', () => {
    if (currentPage > 1) renderPage(currentPage - 1);
  });
  dom.nextPageBtn.addEventListener('click', () => {
    if (currentPage < totalPages) renderPage(currentPage + 1);
  });
  dom.pageNumberInput.addEventListener('change', () => {
    let p = parseInt(dom.pageNumberInput.value, 10);
    if (!isNaN(p) && p >= 1 && p <= totalPages) {
      renderPage(p);
    } else {
      dom.pageNumberInput.value = currentPage;
    }
  });

  // ====================== 自动适应窗口宽度（手动缩放优先） ======================
  const FIT_MIN_SCALE = 0.3;
  const FIT_MAX_SCALE = 3.5;
  /** 页面与滚动条之间留一点呼吸空间（px） */
  const FIT_MARGIN = 8;
  /** 可用宽度低于此值就不强行缩放（极端窄栏） */
  const FIT_MIN_CONTENT_WIDTH = 120;

  function clampFitScale(s) {
    return Math.min(FIT_MAX_SCALE, Math.max(FIT_MIN_SCALE, Math.round(s * 1000) / 1000));
  }

  /**
   * 左栏中真正可用于放页面的宽度。
   * 用容器的 clientWidth（已排除竖直滚动条）减去其左右内边距，
   * 比旧代码写死的 -48 更准——否则会白白浪费三十多像素，页面贴不满窗口。
   */
  function getAvailablePaneWidth() {
    const container = (dom && dom.pdfViewerContainer) || (dom && dom.pdfPane);
    if (!container) return 0;
    let pad = 0;
    try {
      const gcs = typeof getComputedStyle === 'function' ? getComputedStyle : null;
      if (gcs) {
        const cs = gcs(container);
        if (cs) pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      }
    } catch (e) {}
    return Math.max(0, container.clientWidth - pad - FIT_MARGIN);
  }

  /** 由「页面在 scale=1 时的宽度」推算贴合左栏所需比例；容器过窄时返回 null（不强行缩放） */
  function computeFitScaleFromWidth(unscaledWidth) {
    if (!(unscaledWidth > 0)) return null;
    const avail = getAvailablePaneWidth();
    if (!(avail > FIT_MIN_CONTENT_WIDTH)) return null;
    return clampFitScale(avail / unscaledWidth);
  }

  function updateFitButtonState() {
    if (!dom.zoomFitBtn) return;
    dom.zoomFitBtn.classList.toggle('auto-fit-on', autoFitEnabled);
    dom.zoomFitBtn.title = autoFitEnabled
      ? '已开启：PDF 自动适应窗口宽度（可继续 Ctrl+滚轮手动缩放）'
      : '适合宽度：当前为手动缩放，点击恢复自动适应';
  }

  /** 用户手动缩放后关闭自动适应，否则下一次容器变化就会把手动比例冲掉 */
  function markManualZoom() {
    if (!autoFitEnabled) return;
    autoFitEnabled = false;
    updateFitButtonState();
  }

  /** 按当前容器宽度贴合一次（异步版：首次渲染前拿到未缩放宽度时用） */
  async function applyAutoFit() {
    if (!autoFitEnabled || !pdfDoc) return;
    let unscaledWidth = renderedUnscaledWidth;
    if (!(unscaledWidth > 0)) {
      try {
        const page = await pdfDoc.getPage(currentPage);
        unscaledWidth = page.getViewport({ scale: 1.0 }).width;
      } catch (e) {
        return;
      }
    }
    const fit = computeFitScaleFromWidth(unscaledWidth);
    if (fit === null) return;
    if (Math.abs(fit - currentScale) > 0.003) {
      currentScale = fit;
      updateZoomLabel();
    }
    renderPage(currentPage);
  }

  /** 监听左栏尺寸变化：拖分割线/改窗口/展开侧栏都会触发 */
  function setupAutoFitResize() {
    if (!dom.pdfPane || dom.pdfPane._autoFitObserved) return;
    dom.pdfPane._autoFitObserved = true;

    const onPaneResize = () => {
      // 手动缩放模式下不动用户的比例
      const fit = computeFitScaleFromWidth(renderedUnscaledWidth);
      if (autoFitEnabled && fit !== null) {
        // 拖动过程中先用 CSS transform 给即时视觉反馈（重渲染开销大，放到停稳之后）
        currentScale = fit;
        updateZoomLabel();
        const wrapper = document.getElementById(`pageWrapper_${currentPage}`);
        if (wrapper && renderedScale > 0) {
          wrapper.style.transform = `scale(${fit / renderedScale})`;
          wrapper.style.transformOrigin = 'top center';
          wrapper.style.transition = 'none';
        }
        clearTimeout(autoFitResizeTimer);
        autoFitResizeTimer = setTimeout(() => {
          if (autoFitEnabled) applyAutoFit();
        }, 220);
      }
      updateFitButtonState();
    };

    if (typeof ResizeObserver !== 'undefined') {
      // 用 ResizeObserver 而不是 window.resize：拖动分割线并不改变窗口尺寸，
      // 但它会改变左栏宽度，window.resize 完全收不到这个事件。
      const ro = new ResizeObserver(onPaneResize);
      ro.observe(dom.pdfPane);
      window._academicAutoFitObserver = ro;
    } else {
      window.addEventListener('resize', onPaneResize);
    }
    updateFitButtonState();
  }

  function zoomBy(step) {
    markManualZoom();
    const newScale = Math.min(3.5, Math.max(0.5, Math.round((currentScale + step) * 100) / 100));
    if (Math.abs(newScale - currentScale) < 0.01) return;
    currentScale = newScale;
    updateZoomLabel();

    const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);
    if (pageWrapper && renderedScale > 0) {
      const ratio = currentScale / renderedScale;
      pageWrapper.style.transform = `scale(${ratio})`;
      pageWrapper.style.transformOrigin = 'top center';
      pageWrapper.style.transition = 'none';
    }

    clearTimeout(wheelZoomTimer);
    wheelZoomTimer = setTimeout(() => {
      renderPage(currentPage);
    }, 160);
  }

  dom.zoomInBtn.addEventListener('click', () => {
    zoomBy(0.2);
  });
  dom.zoomOutBtn.addEventListener('click', () => {
    zoomBy(-0.2);
  });

  // ====================== 译文卡片字号（用户可调） ======================
  /*
   * 【为什么单独做一套，不复用 PDF 缩放】左侧 Ctrl+滚轮缩放的是**页面图像**，
   * 而右侧卡片是**文本**：把页面放大并不会让译文更好读（用户的诉求就是"译文看着累"）。
   * 所以字号是独立的一档用户设置 academicReader.translationFontSize，三个入口：
   *   · 鼠标在右栏时 Ctrl+滚轮（左栏仍然缩放页面，互不干扰）；
   *   · 键盘 Ctrl+Alt+= / Ctrl+Alt+- / Ctrl+Alt+0（Ctrl+= / Ctrl+- 仍归页面缩放）；
   *   · 右栏标题栏的 A− / A+ 按钮。
   *
   * 【实现为什么只写一个 CSS 变量】卡片里的字号全部改成
   * `calc(13.5px * var(--trans-font-scale))`（.sent-zh/.sent-en/.trans-original/
   * .trans-translated/.trans-unaligned-zh）。改一个变量，中西文一起缩放、行高按 em 跟着走，
   * 段号/类型标签/按钮保持原尺寸——不会整张卡片一起变形。
   */
  const TRANS_FONT_BASE = 13.5;
  const TRANS_FONT_MIN = 11;
  const TRANS_FONT_MAX = 24;
  const TRANS_FONT_STEP = 0.5;
  let transFontPx = TRANS_FONT_BASE;
  let transFontSaveTimer = null;

  /** 只保留一位小数，并去掉多余的 `.0`（13.5 / 14 / 14.5） */
  const formatTransFont = px => String(Math.round(px * 10) / 10);

  function refreshTransFontLabel() {
    if (dom.transFontLabel) dom.transFontLabel.textContent = formatTransFont(transFontPx);
    if (dom.transFontUpBtn) dom.transFontUpBtn.disabled = transFontPx >= TRANS_FONT_MAX - 0.001;
    if (dom.transFontDownBtn) dom.transFontDownBtn.disabled = transFontPx <= TRANS_FONT_MIN + 0.001;
  }

  function persistTransFontSize() {
    clearTimeout(transFontSaveTimer);
    transFontSaveTimer = setTimeout(() => {
      try {
        vscode.postMessage({ type: 'saveTransFontSize', px: transFontPx });
      } catch (e) {
        /* 宿主不可用就算了，本次会话内仍然生效 */
      }
    }, 400);
  }

  /**
   * 应用译文卡片字号（px，指中文正文那一档；英文=0.96×、整段译文=1.04×）。
   * @param {number} px 目标像素
   * @param {{persist?: boolean, toast?: boolean}} [opts] persist=写回设置；toast=弹一次提示
   */
  function applyTransFontSize(px, opts) {
    const options = opts || {};
    const num = Number(px);
    if (!Number.isFinite(num)) return transFontPx;
    const next = Math.min(TRANS_FONT_MAX, Math.max(TRANS_FONT_MIN, Math.round(num * 10) / 10));
    const changed = Math.abs(next - transFontPx) > 0.001;
    transFontPx = next;
    const root = document.documentElement;
    if (root && root.style && typeof root.style.setProperty === 'function') {
      root.style.setProperty('--trans-font-scale', String(Math.round((transFontPx / TRANS_FONT_BASE) * 1000) / 1000));
    }
    refreshTransFontLabel();
    if (options.toast && changed) showReaderToast(`译文卡片字号 ${formatTransFont(transFontPx)}px`, 'info');
    if (options.persist && changed) persistTransFontSize();
    return transFontPx;
  }

  /** Ctrl+滚轮落在右栏（译文卡片/全文精读）上 → 改字号；落在左栏 → 仍然缩放页面 */
  function isEventInTransPane(e) {
    const el = e && e.target;
    if (!el || typeof el.closest !== 'function' || typeof el.contains !== 'function') return false;
    if (dom.transListContainer && dom.transListContainer.contains(el)) return true;
    if (dom.articleFlowContainer && dom.articleFlowContainer.contains(el)) return true;
    // 兜底：整个右栏（标题栏、A−/A+ 按钮上滚轮也算）
    return !!(dom.rightPane && dom.rightPane.contains(el));
  }

  if (dom.transFontUpBtn) {
    dom.transFontUpBtn.addEventListener('click', () => applyTransFontSize(transFontPx + TRANS_FONT_STEP, { persist: true, toast: true }));
  }
  if (dom.transFontDownBtn) {
    dom.transFontDownBtn.addEventListener('click', () => applyTransFontSize(transFontPx - TRANS_FONT_STEP, { persist: true, toast: true }));
  }
  // 初始先按默认值刷新一次标签（真实值在 initPdfData 里到达后再覆盖）
  refreshTransFontLabel();

  dom.zoomFitBtn.addEventListener('click', () => {
    // 「适合宽度」= 重新进入自动适应模式，此后跟随左栏宽度
    autoFitEnabled = true;
    updateFitButtonState();
    applyAutoFit();
  });

  function updateZoomLabel() {
    dom.zoomPercent.textContent = `${Math.round(currentScale * 100)}%`;
  }

  // ====================== 支持按住 Ctrl 滚动鼠标滚轮平滑缩放 PDF ======================
  let wheelZoomTimer = null;
  const handleCtrlWheelZoom = (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    /*
     * 【鼠标在右侧译文区时，Ctrl+滚轮改的是**字号**】——右侧是文本，缩放页面图像对它没意义。
     * 两个区域互不干扰：左栏 Ctrl+滚轮照旧缩放 PDF，右栏 Ctrl+滚轮调卡片字号。
     * 这里必须自己 preventDefault：VS Code 的 webview 默认会把 Ctrl+滚轮当成"整页缩放"。
     */
    if (isEventInTransPane(e)) {
      e.preventDefault();
      e.stopPropagation();
      const up = e.deltaY < 0;
      // 触控板一次捏合会连发很多事件：大 delta（鼠标格档）走整步，小 delta 走半步
      const stepScale = Math.abs(e.deltaY) >= 40 ? 1 : 0.5;
      applyTransFontSize(transFontPx + (up ? 1 : -1) * TRANS_FONT_STEP * stepScale, { persist: true });
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    markManualZoom();

    // 缩放步长计算：传统滚轮向上滚动为负(放大)，向下滚动为正(缩小)
    let delta = 0;
    if (Math.abs(e.deltaY) >= 40) {
      // 鼠标格档滚动：固定 ±0.12 步长，保证滚轮来回滚动严格对称
      delta = e.deltaY < 0 ? 0.12 : -0.12;
    } else {
      // 笔记本触控板平滑捏合/捏放 (Pinch-to-zoom)
      delta = -e.deltaY * 0.008;
    }

    const newScale = Math.min(4.0, Math.max(0.4, Math.round((currentScale + delta) * 100) / 100));
    if (Math.abs(newScale - currentScale) < 0.01) return;

    const container = dom.pdfViewerContainer;
    const pageWrapper = document.getElementById(`pageWrapper_${currentPage}`);

    if (container && pageWrapper) {
      const containerRect = container.getBoundingClientRect();
      const mouseX = e.clientX - containerRect.left;
      const mouseY = e.clientY - containerRect.top;

      const scrollX = container.scrollLeft;
      const scrollY = container.scrollTop;

      const scaleRatio = newScale / currentScale;

      currentScale = newScale;
      updateZoomLabel();

      // 60fps 瞬间响应：通过 CSS transform 进行平滑视觉拉伸
      const visualRatio = currentScale / renderedScale;
      pageWrapper.style.transform = `scale(${visualRatio})`;
      pageWrapper.style.transformOrigin = 'top center';
      pageWrapper.style.transition = 'none';

      // 保持鼠标所指文档位置稳定不变
      container.scrollLeft = Math.max(0, (scrollX + mouseX) * scaleRatio - mouseX);
      container.scrollTop = Math.max(0, (scrollY + mouseY) * scaleRatio - mouseY);
    } else {
      currentScale = newScale;
      updateZoomLabel();
    }

    // 200ms 防抖重绘，高保真矢量重新栅格化并无缝替换
    clearTimeout(wheelZoomTimer);
    wheelZoomTimer = setTimeout(() => {
      renderPage(currentPage);
    }, 200);
  };

  // 全局捕获监听，防止 VSCode 拦截滚轮或页面默认缩放
  window.addEventListener('wheel', handleCtrlWheelZoom, { passive: false, capture: true });
  document.addEventListener('wheel', handleCtrlWheelZoom, { passive: false, capture: true });
  if (dom.pdfPane) dom.pdfPane.addEventListener('wheel', handleCtrlWheelZoom, { passive: false, capture: true });
  if (dom.pdfViewerContainer) dom.pdfViewerContainer.addEventListener('wheel', handleCtrlWheelZoom, { passive: false, capture: true });

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) {
      /*
       * 【Ctrl+Alt 归译文卡片字号】Ctrl+= / Ctrl+- / Ctrl+0 已经归页面缩放，
       * 再抢它们会和用户的肌肉记忆打架，所以字号用同形但多按一个 Alt 的键位：
       * Ctrl+Alt+= 放大、Ctrl+Alt+- 缩小、Ctrl+Alt+0 复位（回默认 13.5px）。
       */
      if (e.altKey) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          applyTransFontSize(transFontPx + TRANS_FONT_STEP, { persist: true, toast: true });
          return;
        }
        if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          applyTransFontSize(transFontPx - TRANS_FONT_STEP, { persist: true, toast: true });
          return;
        }
        if (e.key === '0') {
          e.preventDefault();
          applyTransFontSize(TRANS_FONT_BASE, { persist: true, toast: true });
          return;
        }
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        zoomBy(0.15);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomBy(-0.15);
      } else if (e.key === '0') {
        e.preventDefault();
        markManualZoom();
        currentScale = 1.0;
        updateZoomLabel();
        renderPage(currentPage);
      }
    }
  });

  dom.translateAllBtn.addEventListener('click', () => {
    switchTab('trans');
    if (!currentParagraphs || currentParagraphs.length === 0) return;
    vscode.postMessage({ type: 'showInfo', message: `正在使用大模型并行翻译正文并解读第 ${currentPage} 页图表...` });
    currentParagraphs.forEach((para) => {
      if (isChartExplainPara(para)) {
        triggerChartExplain(currentPage, para, false);
      } else if (!isUntranslatablePara(para) && !isFormulaLikePara(para)) {
        triggerParagraphTranslate(currentPage, para, false);
      }
    });
  });

  // 「视觉重排」手动按钮已移除：视觉判断在每一页渲染时默认就做（见 buildAcademicLayout 的调度）。
  // 想重判某一页 → 换一个视觉模型（设置 academicReader.visionModel），缓存会自动判废重判；
  // 想完全不要视觉改写分段 → 关掉 academicReader.visionSurgery。

  dom.refreshTransBtn.addEventListener('click', () => {
    switchTab('trans');
    if (!currentParagraphs || currentParagraphs.length === 0) return;
    vscode.postMessage({ type: 'showInfo', message: `正在重新翻译第 ${currentPage} 页正文并重解图表...` });
    const willRelocate =
      visionChartLocateEnabled &&
      visionConfigured &&
      pageMayHaveCharts(currentPage, currentParagraphs);
    if (willRelocate) {
      if (paperData && paperData.visionCharts) {
        delete paperData.visionCharts[String(currentPage)];
      }
      if (localParagraphsPage === currentPage && localParagraphsSnapshot && localParagraphsSnapshot.length > 0) {
        currentParagraphs = cloneParagraphs(localParagraphsSnapshot);
        visionChartLocatePending.add(currentPage);
        renderTranslationCards(currentPage, currentParagraphs);
      }
      void requestVisionChartLocate(currentPage, currentParagraphs, true);
    }
    currentParagraphs.forEach((para) => {
      if (isChartExplainPara(para)) {
        if (!willRelocate) {
          delete para._lastChartCropDataUrl;
          triggerChartExplain(currentPage, para, true);
        }
      } else if (!isUntranslatablePara(para) && !isFormulaLikePara(para)) {
        triggerParagraphTranslate(currentPage, para, true);
      }
    });
  });

  dom.exportNotesBtn.addEventListener('click', () => {
    // 交给宿主弹一个小菜单：① 全文双语精读稿（Markdown） ② 高光批注 PDF
    vscode.postMessage({ type: 'exportNotes' });
  });

  const handleOpenSettings = () => {
    vscode.postMessage({ type: 'openSettings' });
  };
  if (dom.openSettingsBtn) dom.openSettingsBtn.addEventListener('click', handleOpenSettings);
  if (dom.btnSettingsRightPane) dom.btnSettingsRightPane.addEventListener('click', handleOpenSettings);

  // ====================== 可拖拽分栏 (Splitter) ======================
  let isDraggingSplitter = false;
  dom.splitter.addEventListener('mousedown', () => {
    isDraggingSplitter = true;
    dom.splitter.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
  });

  document.addEventListener('mousemove', (e) => {
    if (!isDraggingSplitter) return;
    const containerWidth = document.querySelector('.main-container').clientWidth;
    const newRightWidth = containerWidth - e.clientX;
    if (newRightWidth > 260 && newRightWidth < containerWidth * 0.75) {
      dom.rightPane.style.width = `${newRightWidth}px`;
    }
  });

  document.addEventListener('mouseup', () => {
    if (isDraggingSplitter) {
      isDraggingSplitter = false;
      dom.splitter.classList.remove('dragging');
      document.body.style.cursor = 'default';
    }
  });

  function escapeHtml(text) {
    if (!text) return '';
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // ====================== AI 学术文献导师深度问答模块 (AI Assistant) ======================
  let currentAiContext = {
    selectedText: '',
    contextText: '',
    page: 1,
    noteType: '疑难待查'
  };

  /** 真·多轮对话历史：追问时会一并送给模型（旧版每次提问都是孤立的） */
  let aiConversation = [];
  /** 当前正在进行或已完成的请求：requestId -> 回调与累积文本 */
  const aiPending = new Map();
  let aiLastModel = '';
let aiEngineIsOpenAI = false;
/** 当前上下文的预设分析问题：只预填、不自动发送，由「开始分析」按钮触发 */
let aiPresetQuestion = '';
  /** 当前翻译引擎标识（扩展侧下发），参与段落缓存键，切换引擎即失效 */
  let currentEngineTag = '';

  /**
   * 行内 Markdown。关键点：**先转义纯文本、再插入标签**。
   * 旧实现是「先整体 escapeHtml 再正则替换」，导致 `>` 引用变成 &gt;、
   * 代码块里的 `**` 被误加粗、$公式$ 被吃掉。
   */
  /**
   * 把文里的数学片段渲染成真正的公式（KaTeX，本地打包）。
   *
   * 支持的写法：`$$...$$`（独立公式）、`$...$`（行内）、`\[...\]`、`\(...\)`。
   * 渲染失败**绝不吞掉**原文：退回等宽样式显示原始写法（旧行为），
   * 因为"公式看不见"比"公式没排版"严重得多。
   */
  /**
   * 数学片段里把 HTML 实体还原回字符。
   *
   * 【为什么必须做】Markdown 渲染的顺序是**先 escapeHtml、再匹配 `$...$`**
   * （顺序不能反：反过来 KaTeX 生成的 HTML 会被后面的转义/强调语法破坏）。
   * 于是模型写的 `$N(N<M)$` 到了 KaTeX 手里就成了 `N(N&lt;M)`，直接报
   * `Expected 'EOF', got '&'`——`throwOnError:false` 把它渲染成**一块红字**。
   * 实测三处：`N(N<M)`、`N<M`、`y > t`（`>` 会变成 `&gt;`），用户反馈的
   * "AI 输出的回答 latex 也渲染失败，看起来十分费劲"主要就是这个 + 行内 `\tag`。
   * `&` 放最后还原：`\&`（KaTeX 里表示字面 & ）在转义后是 `\&amp;`，先还原 `&amp;` 也能对，
   * 但它顺带会把 `&amp;lt;` 这种双重转义拆错，故最后处理。
   */
  function decodeMathEntities(tex) {
    return String(tex == null ? '' : tex)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function renderMathSpan(tex, displayMode) {
    function normalizeFormulaSpacing(s) {
      let str = String(s == null ? '' : s);
      if (!str) return '';
      str = str.replace(
        /([,.;:)!\]]|[A-Za-z0-9])\s*(?<!\\text\{\s*)(?<!\\operatorname\{\s*)(?<![A-Za-z])\b(if|for|where|when|otherwise|s\.t\.)\b(?![A-Za-z])/g,
        '$1 \\quad \\text{$2 }'
      );
      str = str.replace(
        /^(?<!\\text\{\s*)(?<!\\operatorname\{\s*)\b(if|for|where|when|otherwise|s\.t\.)\b(?![A-Za-z])/g,
        '\\text{$1 }'
      );
      str = str.replace(
        /(?<!\\(?:operatorname|mathrm|text)\{\s*)(?<![A-Za-z])\b(angle|dist|distance|sim|proj|IoU|GIoU|DIoU|CIoU)\b(?=\s*\()/g,
        '\\operatorname{$1}'
      );
      str = str.replace(/(?:\\quad\s*){2,}/g, '\\qquad ');
      return str;
    }
    let src = normalizeFormulaSpacing(decodeMathEntities(tex).trim());
    if (!src) return '';
    /*
     * 【行内公式里的 \tag】KaTeX 规定 `\tag` 只能用于 display 公式，否则直接报
     * "\tag works only in display equations"；而 `throwOnError:false` 不抛异常，
     * 它会渲染成**一块红色报错文本**——用户看到的就是"AI 回答里的公式渲染失败、看着费劲"。
     * 实测 AI 回答里很常见：`$E = ID(Y,D) = YPD, \tag{3}$`（单美元 = 行内）。
     * 这里把**行内**的 `\tag{X}` 改写成 `\quad\text{(X)}`：编号照旧显示在公式末尾，
     * 又不必把夹在文字中间的一段撑成 display 块。display 模式（公式卡片 / `$$...$$`）保持原样。
     */
    if (!displayMode && /\\tag\b/.test(src)) {
      src = src.replace(/\\tag\s*\{([^{}]*)\}/g, (m, n) => `\\quad\\text{(${String(n).trim()})}`);
    }
    const katex = typeof window !== 'undefined' ? window.katex : undefined;
    if (katex && typeof katex.renderToString === 'function') {
      try {
        const html = katex.renderToString(src, {
          displayMode: !!displayMode,
          throwOnError: false, // 语法有误也渲染出可读结果，而不是整块消失
          strict: false,
          trust: false,
          output: 'html'
        });
        return `<span class="md-math-rendered${displayMode ? ' md-math-display' : ''}">${html}</span>`;
      } catch (e) {
        /* 落到下面的原样显示 */
      }
    }
    const escaped = escapeHtml(displayMode ? `$$${src}$$` : `$${src}$`);
    return `<span class="md-math md-math-fallback">${escaped}</span>`;
  }

  /**
   * 文本层公式残渣的兜底识别与转写。
   *
   * 【为什么需要它】PDF 抽出来的公式永远是残渣形式（`Y ̂ t`、`Y 1`、`Y^t`），
   * 原文侧不可能有 `$...$`；视觉模型给的替换表只覆盖它标注到的那几处（实测第 5 页 8 段里
   * 只有 2 段给了表），老译文里抄下来的残渣同样没表可查。于是总有一些"漏掉"。
   * 而残渣的形态其实很规则，可以确定性转写，且**误伤风险极低**：
   *   · 组合抑扬符（U+0302/0303）出现在正文里，几乎只可能是公式残渣；
   *   · 单个大写字母 + 空格 + 1~2 位数字（`Y 1`）在学术中文/英文里就是下标写法；
   *   · ASCII 上标（`Y^t`、`x^2`）。
   * 所以这三类一律转成 LaTeX——比"等模型给表"可靠，也比"不渲染"好。
   */
  const RESIDUE_HAT_RE = /([A-Za-z])((?:\s*[\u0302\u0303\u02c6\u02dc])+)(\s*(?:[A-Za-z]|\d{1,2}))?/g;
  const RESIDUE_CARET_RE = /(?<![A-Za-z0-9\\])([A-Za-z])\^(\{[^}]{1,14}\}|[A-Za-z0-9]{1,4})/g;
  /*
   * 裸下标（`Y 1`、`X t`）的判据要**故意收紧**，否则会误伤普通英文：
   *   · 只认**大写**字母——"a 2-fold increase" 里的 "a 2" 不是变量；
   *   · 后面不许紧跟小数点/百分号/连字符——"A 2.5%"、"a 2-fold" 都不该转；
   *   · 下标只取一个 token（1~2 位数字或单个小写字母），
   *     不吞逗号列表：`Y ̂ 1, Y 1` 里的 "1, Y" 会被错当成下标（实测踩过 `_{1,Y}`）。
   */
  const RESIDUE_SUB_RE = /(?<![A-Za-z0-9])([A-Z])\s(\d{1,2}|[a-z])(?![A-Za-z0-9.%-])/g;

  /** 把残渣的各个片段拼成 LaTeX（帽子可能叠两层，实测出现过 "Y ̂ ̂"） */
  function residueToLatex(letter, hatCount, sub) {
    let core = letter;
    for (let i = 0; i < hatCount; i++) core = `\\hat{${core}}`;
    const token = String(sub || '').replace(/\s+/g, '');
    return token ? `${core}_{${token}}` : core;
  }

  /** 纯文本里夹 $...$ / $$...$$ / \(...\) / \[...\] 的渲染（先转义纯文本，再把公式塞回去） */
  function renderTextWithMath(text) {
    const maths = [];
    let s = escapeHtml(String(text == null ? '' : text));
    const stash = (tex, display) => {
      maths.push(renderMathSpan(tex, display));
      return `\u0000M${maths.length - 1}\u0000`;
    };
    s = s.replace(/\$\$([^$]+?)\$\$/g, (m, tex) => stash(tex, true));
    s = s.replace(/\\\[([\s\S]+?)\\\]/g, (m, tex) => stash(tex, true));
    s = s.replace(/\\\(([\s\S]+?)\\\)/g, (m, tex) => stash(tex, false));
    /*
     * 单个 $...$：必须成对、不跨行，**且内容确实像公式**（否则 "价格 $5 和 $6" 会被当成公式）。
     *
     * 这里还要处理两种"看起来像公式、其实不该/不该拆"的情况：
     *   ① 内容只是**一个字母**（`$N$`、`$t$`）：模型会把散文里的变量名也包起来，
     *      而 KaTeX 的斜体夹在中文里很扎眼，用户明确要求"单独的 N 就按文字处理"→ 去掉定界符、按普通文字显示。
     *   ② 公式后面紧跟着**上标写法**（`$\hat{Y}_t$^N`）：那是同一个符号被拆成了两半
     *      （模型只把主体包进 $...$），要**折进同一个公式**成 $\hat{Y}_t^{N}$，
     *      否则界面上会看到"一个排版好的 Ŷ_t"外加一个吊在外面的 N。
     */
    s = s.replace(
      /\$([^$\n]+?)\$(\s*\^\s*(?:\{[^}]{1,14}\}|[A-Za-z0-9]{1,3}))?/g,
      (m, tex, sup) => {
        if (!looksLikeInlineMath(tex)) return m;
        const bare = String(tex).trim();
        if (/^[A-Za-z]$/.test(bare) && !sup) return bare; // ① 单字母 → 普通文字
        if (sup) {
          const inner = String(sup).replace(/^\s*\^\s*/, '').replace(/^\{|\}$/g, '');
          return stash(`${bare}^{${inner}}`, false);
        }
        return stash(tex, false);
      }
    );

    /*
     * 兜底：文本层残渣（顺序很重要——帽子优先，它最不可能是普通文本；
     * 剩下的裸下标再处理，避免 "Y ̂ t" 被下标规则先吃掉一半）。
     */
    s = s.replace(RESIDUE_HAT_RE, (m, letter, hats, sub) => {
      const hatCount = (hats.match(/[\u0302\u0303\u02c6\u02dc]/g) || []).length || 1;
      return `<span class="vision-residue-math" title="按文本层残渣转写的公式（原文侧没有 LaTeX 写法）">${renderMathSpan(
        residueToLatex(letter, hatCount, sub),
        false
      )}</span>`;
    });
    s = s.replace(RESIDUE_CARET_RE, (m, letter, exp) =>
      `<span class="vision-residue-math" title="按文本层残渣转写的公式（原文侧没有 LaTeX 写法）">${renderMathSpan(
        `${letter}^{${String(exp).replace(/^\{|\}$/g, '')}}`,
        false
      )}</span>`
    );
    s = s.replace(RESIDUE_SUB_RE, (m, letter, sub) =>
      `<span class="vision-residue-math" title="按文本层残渣转写的公式（原文侧没有 LaTeX 写法）">${renderMathSpan(
        `${letter}_{${sub}}`,
        false
      )}</span>`
    );

    /*
     * 兜底的兜底：**没有基字母的孤儿组合符**。
     * 帽子规则要求"组合符前面是一个字母"，但 PDF 文本层确实会抽出没有基字母的帽子：
     * 实测 cycle 第 4 页的公式编号被抽成 "(̂)"（本该是 "(2)"）、第 5 页有 "| Ω | ̂" 这种
     * 断在行尾的残渣。它们没有任何内容，留在界面上就是一个漂在字外的重音符——
     * 用户看到的是"公式没渲染出来，剩个帽子"。直接去掉。
     * 必须放在三条规则**之后**：否则 "Y ̂ t" 里那个帽子会先被这里吃掉、公式就丢了。
     */
    s = s.replace(/(^|[^A-Za-z\u0302\u0303\u02c6\u02dc])([\u0302\u0303\u02c6\u02dc]+)/g, '$1');

    return s.replace(/\u0000M(\d+)\u0000/g, (m, i) => maths[Number(i)]);
  }

  /** 这段内容看起来像公式吗（用于行内 `$...$` 的取舍，避免把普通文本当公式） */
  function looksLikeMath(tex) {
    const t = String(tex == null ? '' : tex).trim();
    if (!t) return false;
    if (/[\\^_{}=]/.test(t)) return true;
    return /^[A-Za-z]{1,3}$/.test(t); // "$R$" / "$x$" 这种单字母变量
  }

  /**
   * 行内 `$...$` 的取舍（比 looksLikeMath 多一层"别把散文吞进去"的保护）。
   *
   * 【为什么需要】Markdown 渲染是**先把一个段落的多行 join(' ') 再**匹配 `$...$` 的，
   * 所以回答里只要有一个**落单的 `$`**，它就会和很远处的另一个 `$` 配成一对、把一大段散文
   * 当成公式塞给 KaTeX——`throwOnError:false` 于是渲染出**一整块红字报错**。
   * 实测被吞成公式的片段长这样：`"  （这是根据碎片中出现的符号顺序做的**合理还原**…"`、
   * `"：第 "`、`" 本身当作可迭代更新的变量。 - **上标 "`。
   *
   * 同时**不能把真公式拒掉**：实测还有 `$t+1$`、`$l+1$`、`$N < M$` 这种短式子
   * （looksLikeMath 认不出来，因为既没有 `\^_{}=` 也不是单个字母）。
   * 所以判据是：① 有数学标点就放行；② 太长 / 含中文（且没有数学符号）/ 含 markdown 或表格记号 /
   * 含 3 个以上连续字母（像单词）→ 判为散文，原样显示定界符。
   */
  function looksLikeInlineMath(tex) {
    const t = String(tex == null ? '' : tex).trim();
    if (!t) return false;
    if (looksLikeMath(t)) return true;
    if (t.length > 40) return false;
    if (/[\u4e00-\u9fff]/.test(t)) return false; // 中文（有数学符号的话上面已放行）
    if (/[*#|]|[。，、；：？！]/.test(t)) return false; // markdown 强调 / 标题 / 中文标点
    return !/[A-Za-z]{3,}/.test(t);
  }

  /**
   * 反引号片段"看起来是数学/符号"吗？
   *
   * 【实测】AI 回答里模型习惯用**反引号包变量/公式**：某篇论文的 4 条真实回答里
   * `$...$` 是 **0 个**、反引号片段 33~129 个，其中 65~100 个是数学
   * （`W_K`、`X^l W^l`、`Q ∈ R^{HW×C}`、`Y ∈ {0,1}^{THW×N}`、`V' = AttID(Q, K, V, Y | D)`…）。
   * 照 Markdown 渲染就成了一片灰底代码块，用户读公式极其费劲。
   *
   * 【判据方向很关键】这些片段里绝大多数是数学，所以"默认是数学、像代码才排除"才对：
   * 一开始我写成"必须命中数学特征才算数学"，结果 `X̂`、`Sθ`、`∂θ`、`V'`、`[0,1,0]`、
   * `T, H, W, C` 这些明明是公式的都被留成了代码块。排除项只看**确定的代码/散文特征**，
   * 能不能渲染再由 canRenderMath（真 KaTeX）兜底。
   */
  function looksLikeMathCodeSpan(raw) {
    const t = decodeMathEntities(raw).trim();
    if (!t || t.length > 90) return false; // 太长 → 多半是代码/引用
    if (/[\n\r]/.test(t)) return false; // 多行 → 代码块残留
    if (/\b(const|let|var|function|return|import|export|require|class|def|sudo|npm|npx|pip|conda|git|node|python|pwsh|powershell|bash|docker|curl|wget|json|yaml|http|https)\b/i.test(t)) {
      return false; // 关键字 / 命令 / 语言名
    }
    if (/\.(js|ts|json|py|md|ps1|cmd|exe|cpp|h|vsix|css|html|yml|yaml)\b/i.test(t)) return false; // 文件名
    if (/(^|\s)--?[a-z]/.test(t)) return false; // 命令行参数
    if (/(^|\s)(\.\/|\/\/|~\/|[A-Za-z]:\\)/.test(t)) return false; // 路径
    if (/[\u4e00-\u9fff]/.test(t)) return false; // 中文 → 是说明文字，不是公式
    if (/^[a-z]+( [a-z]+){1,}$/.test(t)) return false; // 连续小写单词 → 散文/命令
    if (/[a-z]{2,}_[a-z]{2,}/.test(t)) return false; // snake_case 程序标识符（open_gripper / lift_pos / best_grasp_cam）
    if (/[A-Za-z]_[a-z]{3,}/.test(t)) return false; // 无花括号长词下标实为变量名（z_approach），合法 LaTeX 写成 z_{approach}
    if (/[A-Za-z_]\w*\.[A-Za-z_]\w*/.test(t)) return false; // 属性/方法调用（np.argmax / R.from_matrix）
    if (/"[^"]*"/.test(t) || /(?:^|[\s(,=])'[^']{2,}'/.test(t)) return false; // 字符串字面量（"red cube"），不影响 V' 导数撇号
    if (/[a-z_]{3,}\s*\(\s*\)/.test(t)) return false; // 无参函数调用（open_gripper() / reset()）
    return true;
  }

  /**
   * 这段 tex 真能被 KaTeX 渲染出来吗？
   *
   * 用在"把反引号片段当公式渲染"这条兜底路上：反引号里也可能是 JSON / 命令行 / 别的代码，
   * 形状判据挡不干净，所以**最后一定真渲染一次**确认——渲染不出来就仍按代码显示。
   * 绝不能因为我们主动改了渲染方式，让用户看到报错红字（那是把体验改坏了）。
   * KaTeX 没加载时一律返回 false：没有渲染器就别改样式。
   */
  function canRenderMath(tex, displayMode) {
    const src = decodeMathEntities(tex).trim();
    if (!src) return false;
    const katex = typeof window !== 'undefined' ? window.katex : undefined;
    if (!katex || typeof katex.renderToString !== 'function') return false;
    try {
      katex.renderToString(src, {
        displayMode: !!displayMode,
        throwOnError: true,
        strict: false,
        trust: false,
        output: 'html'
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 这段文字像"公式残渣"（而不是一句散文）吗？判据与 isFormulaLikePara 同源：
   * 符号/数字占主导、字母很少。用于决定"很长的一条 find 要不要照渲染"。
   */
  function looksLikeMathResidue(s) {
    const t = String(s == null ? '' : s);
    const letters = (t.match(/[A-Za-z]/g) || []).length;
    const symbols = (t.match(/[=+\-*/^_{}[\]()<>≤≥≈≠∈∑∫∂∇×·|\\]/g) || []).length;
    const digits = (t.match(/\d/g) || []).length;
    const denom = letters + symbols + digits;
    if (denom === 0) return false;
    return (symbols + digits) / denom >= 0.35;
  }

  /**
   * 视觉模型给的 LaTeX 的渲染入口。
   *
   * 【为什么不能直接丢给 KaTeX】实测 cycle 第 6 页的替换表里有这么一条：
   *   `{"find":"learning rate 10","latex":"learning rate $10^{-5}$"}`
   * —— 模型把**整句连同 `$` 定界符**一起写进了 latex。直接丢给 `renderMathSpan` 会
   * `Can't use function '$' in math mode` 解析失败；而 `throwOnError:false` 并不抛异常，
   * KaTeX 会渲染成一块**红色的报错文本**（class=katex-error），用户看到的就是"公式渲染失败"。
   *
   * 带定界符（`$` / `\(` / `\[`）就说明它本质是"文字夹公式"，交给 renderTextWithMath
   * 按"转义文字 + 塞回公式"处理；只有纯公式才整条进数学模式。
   */
  function renderVisionMathHtml(tex, displayMode) {
    /*
     * 【必须先还原 HTML 实体，否则 KaTeX 会拒收、公式露出源码】
     * 实测用户截图：译文里的 `Y_1` 在渲染管线里被 escapeHtml 成了 `Y&#95;1`
     * （译文先进 AI 弹窗的 Markdown 转义再回填），KaTeX 不认 `&#95;`，
     * `throwOnError:false` 就把它当普通文本排出来——用户看到的是 `Y_1` 字面、
     * 以及 `Y\hat t` 这种"命令+变量"原样显示（同一个原因：`&#95;` 让整条式子解析失败）。
     * 所以进 KaTeX 之前先把实体还原回 `_ { } \ & % #` 这些真实字符。
     */
    const raw = String(tex == null ? '' : tex)
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
    const src = raw.trim();
    if (!src) return '';
    if (/\$|\\\(|\\\[/.test(src)) return renderTextWithMath(src);
    return renderMathSpan(src, displayMode);
  }

  /**
   * 原文侧渲染的**统一入口（本地公式优先）**。
   *
   * 【为什么要它】用户要求"公式与正文绝对精确、不许混在一起"。
   * 本地数学层已经用 PDF 字体族 + 几何把公式**确定性**切出来了（见 buildPageMathModel），
   * 所以显示时一律先走本地结果：对文本再跑一次 findMathRegions（与分段同一套判据）拿到公式区间，
   * 区间内交给 KaTeX、区间外用老路径渲染。
   *
   * 视觉替换表与本地区间重叠时**一律丢掉视觉那条**：视觉给的是"看图的转写"，
   * 本地给的是"PDF 里真实的字符与位置"，精度不在一个量级。
   */
  /**
   * 找"这段残渣"对应的**本地模型** LaTeX（`para.segments[*].modelLatex`）。
   *
   * 【为什么按残渣全文精确认领，而不是按位置】`renderParaEnHtml` 拿到的是
   * 一段文本（整段或一个句子），它自己用 `findMathRegions` 重算公式区间；
   * 而模型结果是挂在 `para.segments` 的 math 片段上的，两套切法不一定逐字对齐。
   * 归一化后完全一致才认领——认错比不认更糟（会把 A 公式的 LaTeX 贴到 B 公式上）。
   */
  function modelLatexFor(para, residue) {
    const segs = para && Array.isArray(para.segments) ? para.segments : [];
    const want = normaliseMathText(residue);
    if (!want) return '';
    if (segs.length) {
      const hitModel = segs.find(
        s => s && s.kind === 'math' && String(s.modelLatex || '').trim() && normaliseMathText(s.text) === want
      );
      if (hitModel) return String(hitModel.modelLatex).trim();
      const hitLocal = segs.find(
        s => s && s.kind === 'math' && String(s.latex || '').trim() && normaliseMathText(s.text) === want
      );
      if (hitLocal) return String(hitLocal.latex).trim();
    }
    const localList = para && Array.isArray(para.localMath) ? para.localMath : [];
    const hitLM = localList.find(
      x => x && String(x.latex || '').trim() && normaliseMathText(x.text) === want
    );
    return hitLM ? String(hitLM.latex).trim() : '';
  }

  function renderParaEnHtml(text, para) {
    const sentStartIdx = arguments.length > 2 ? arguments[2] : undefined;
    const src = String(text == null ? '' : text);
    if (!src) return '';
    const v2En = typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null);
    if (v2En && para && Array.isArray(para.inlineMathTokens) && para.inlineMathTokens.length > 0 && typeof v2En.renderSentenceEnWithMathTokens === 'function') {
      const fullClean = String(para.cleanText || '');
      const matchedSent = !Number.isFinite(sentStartIdx) && Array.isArray(para.sentencesEn)
        ? para.sentencesEn.find(s => s && s.text === src && Number.isFinite(s.startIdx))
        : null;
      const resolvedStart = Number.isFinite(sentStartIdx)
        ? sentStartIdx
        : (matchedSent ? matchedSent.startIdx : (src === fullClean ? 0 : fullClean.indexOf(src)));
      if (resolvedStart >= 0) {
        const v2Html = v2En.renderSentenceEnWithMathTokens(src, resolvedStart, para, tex => renderVisionMathHtml(tex, false));
        if (v2Html) return v2Html;
      }
    }
    const baseInline = para && Array.isArray(para.visionInline) ? para.visionInline : [];
    const segMath = [];
    (para && Array.isArray(para.segments) ? para.segments : []).forEach(s => {
      if (!s || s.kind !== 'math') return;
      const find = String(s.text || '').trim();
      const latex = String(s.modelLatex || s.latex || '').trim();
      if (find.length >= 2 && latex && /[_^\\]/.test(latex)) {
        segMath.push({ find, latex, isModel: !!String(s.modelLatex || '').trim() });
      }
    });
    (para && Array.isArray(para.localMath) ? para.localMath : []).forEach(x => {
      const find = String(x && x.text ? x.text : '').trim();
      const latex = String(x && x.latex ? x.latex : '').trim();
      if (find.length >= 2 && latex && /[_^\\]/.test(latex) && !segMath.some(p => p.find === find)) {
        segMath.push({ find, latex, isModel: false });
      }
    });
    const inline = [...segMath.map(x => ({ find: x.find, latex: x.latex })), ...baseInline];
    const rawRegions = findMathRegions(src);
    const segHits = [];
    segMath
      .slice()
      .sort((a, b) => b.find.length - a.find.length)
      .forEach(item => {
        let from = 0;
        for (;;) {
          const at = src.indexOf(item.find, from);
          if (at < 0) break;
          const end = at + item.find.length;
          if (!segHits.some(h => at < h.end && end > h.start)) {
            segHits.push({ start: at, end, latex: item.latex, isModel: item.isModel });
          }
          from = end;
        }
      });
    const regions = [...segHits];
    rawRegions.forEach(r => {
      if (!regions.some(h => r.start < h.end && r.end > h.start)) {
        regions.push(r);
      }
    });
    regions.sort((a, b) => a.start - b.start);
    if (regions.length === 0) return renderEnTextHtml(src, inline);
    const kept = inline.filter(it => {
      const find = it && it.find ? String(it.find) : '';
      if (!find) return false;
      const at = src.indexOf(find);
      if (at < 0) return true; // 定位不到就让老逻辑自己处理
      const end = at + find.length;
      return !regions.some(r => at < r.end && end > r.start);
    });
    let out = '';
    let cursor = 0;
    regions.forEach(r => {
      if (r.start > cursor) out += renderEnTextHtml(src.slice(cursor, r.start), kept);
      const residue = src.slice(r.start, r.end);
      const pidAttr = para && para.id != null ? String(para.id) : '';
      const modelTex = modelLatexFor(para, residue);
      const latex = modelTex || r.latex;
      const isModelSource =
        r.isModel ||
        !!(
          para &&
          Array.isArray(para.segments) &&
          para.segments.some(
            s => s && s.kind === 'math' && String(s.modelLatex || '').trim() && normaliseMathText(s.text) === normaliseMathText(residue)
          )
        );
      const sourceAttr = isModelSource ? 'model' : 'local';
      const title = isModelSource
        ? '公式（本地模型识别，已通过与 PDF 文本层的字符守恒校验）'
        : '公式（本机按 PDF 字体与位置精确抽取，非模型转写）';
      out += `<span class="local-math" data-math-source="${sourceAttr}" data-para-id="${escapeHtml(
        pidAttr
      )}" data-math-text="${escapeHtml(residue)}" title="${title}">${renderVisionMathHtml(latex, false)}</span>`;
      cursor = r.end;
    });
    if (cursor < src.length) out += renderEnTextHtml(src.slice(cursor), kept);
    return out;
  }

  /** 把一段残渣文本转成"字面 LaTeX"（原文/译文里的公式必须原样显示，不能被当成命令） */
  function residueToLiteralLatex(s) {
    return String(s == null ? '' : s)
      .replace(/\\/g, '\\textbackslash{}')
      .replace(/([{}%&#_$])/g, '\\$1')
      .replace(/\^/g, '\\textasciicircum{}')
      .replace(/~/g, '\\textasciitilde{}')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 归一化后比较两个"残渣写法"是否指同一条公式 */
  function residueKeyOf(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, '')
      .replace(/[̂̃̄̇̈̌ˆ˜ˉ¯˙¨ˇ]/g, '')
      .replace(/[−–—]/g, '-')
      .toLowerCase();
  }

  /**
   * 括号里的东西**看起来像不像一条公式残渣**。
   *
   * 【为什么需要它】`⟦…⟧` 是提示词约定给"公式"用的，但模型偶尔会把表格、整行数据
   * 也括起来（实测 cycle 第 6 页的整张表格）。若不加判断就按顺序给它配公式，
   * 会把一张表格变成一串乱码公式——**比不替换坏得多**。
   * 判据（都在真实样本上定过）：
   *   ① 长度：公式残渣通常很短（`Y ̂ t`、`∈ R HW × C`），超过 24 个字符的几乎都是表格/正文；
   *   ② 空格占比：表格是"每列一个值"，空格极密集；
   *   ③ 必须含有数学字符（字母/数字/希腊字母/常见算子或括号），纯标点不算。
   */
  function looksLikeFormulaResidue(s) {
    const t = String(s == null ? '' : s).trim();
    if (!t) return false;
    /*
     * 【长度不能是主判据】旧上限是 24 个字符，等于假设"公式都很短"。
     * 实测 Xu 2020 第 4 页：`j ‖ (5) (i,j,t) ∈ DT} ∑ ‖ () − 1() ‖ − Vt1 −` 有 45 个字符，
     * 直接被判成"不是公式"，于是**原样贴进译文**——中文句子中间硬插一串符号。
     * 这和 1.5 版 `⟦([^⟧]{1,200})⟧` 那个正则踩的是同一个坑：拿"公式不会太长"当前提。
     * 现在只留一个宽松的兜底上限（防止整页文本被误括进来）。
     */
    if (t.length > 600) return false;
    const spaces = (t.match(/\s/g) || []).length;
    if (spaces > t.length * 0.5) return false;
    /*
     * 长内容额外要求**符号密度**：`{ } | ‖ = ∈ ∑ √` 这类字符在公式里密集，
     * 在正文里几乎不出现。不加这一条，`S is // the set of ...`（含 `/`）也会被当成公式。
     */
    if (t.length > 30) {
      const heavy = (
        t.match(
          /[∈∉⊂⊃∪∩∑∏∫∂∇√≈≤≥≠‖∥={}|^_\u2212±∓×÷⋅∘⊗⊕\u02c6\u02dc\u02c9\u00af\u02d9\u00a8\u02c7\u0300-\u036f\u0370-\u03ff]/g
        ) || []
      ).length;
      if (heavy / t.length < 0.05) return false;
    }
    return /[A-Za-z0-9\u0370-\u03ff∈∉⊂⊃∪∩∑∏∫∂∇√≈≤≥≠×÷⋅+\-*/^_{}[\]()|<>′=‖∥]/.test(t);
  }

  /**
   * 译文里的公式：把模型抄下来的残渣换成**本地数学层抽出的规范 LaTeX**。
   *
   * 【为什么必须这么做】旧提示词要求模型"把公式转写成 LaTeX"，实测模型会转错——
   * 真实回包里有 `$X_{Tl}$`（原文是 `X_l^t`）、`$tHW \times CEq$`（原文是 `X_l^t \in R^{HW\times C}`）。
   * KaTeX 对错式子照样渲染，**用户看到一个漂亮但内容错误的公式**，比残渣更危险。
   *
   * 现在提示词改成"照抄残渣并用 ⟦…⟧ 括起来"（见 translator.ts 的 FORMULA_LATEX_RULE），
   * 这里负责配对：
   *   ① 先按"归一化残渣"精确匹配段落里的公式；
   *   ② 匹配不到再按**出现顺序**兜底取第 i 条（模型偶尔会抄错一两个字）；
   *   ③ 本地公式表为空时，退化成"把括号里的残渣原样排版"——绝不丢掉内容。
   */
  function renderZhWithMath(text, para, _skipV2) {
    const v2Zh = !_skipV2
      ? (typeof getV2 === 'function' ? getV2() : (typeof window !== 'undefined' && window.AcademicV2 ? window.AcademicV2 : null))
      : null;
    if (v2Zh && para && Array.isArray(para.inlineMathTokens) && para.inlineMathTokens.length > 0 && typeof v2Zh.renderZhWithMathTokens === 'function') {
      return v2Zh.renderZhWithMathTokens(
        String(text == null ? '' : text),
        para,
        tex => renderVisionMathHtml(tex, false),
        plain => renderZhWithMath(plain, para, true)
      );
    }
    /*
     * 测试脚本会把本函数单独切出来跑，切出来的作用域里没有 normalizeMathGlyphs /
     * sanitizeBareLatex；这里做一层本地兜底，保证单测与真实运行行为一致。
     */
    const normGlyph =
      typeof normalizeMathGlyphs === 'function'
        ? normalizeMathGlyphs
        : s => String(s == null ? '' : s).replace(/\u000f/g, 'ε');
    const normLatex =
      typeof normalizeMathLatex === 'function'
        ? normalizeMathLatex
        : s => String(s == null ? '' : s).replace(/\u000f/g, '\\epsilon');
    const sanitize = typeof sanitizeBareLatex === 'function' ? sanitizeBareLatex : s => String(s == null ? '' : s);
    const src = sanitize(normGlyph(text));
    if (!src) return '';
    const inline = para && Array.isArray(para.visionInline) ? para.visionInline : [];
    /*
     * 【两张表都要用，而且 visionInline 才是 ⟦…⟧ 的天然匹配项】
     * `localMath` 里存的是"从原段落切出来的字符"，而**视觉模型的 `find` 就是残渣写法本身**
     * （实测 `{find:"Y ̂ t", latex:"\\hat{Y}_t"}` 与模型抄进 ⟦…⟧ 的内容逐字一致）。
     * 只查 localMath 会漏掉这层——用户截图里的 `maskY\hat t` 就是这么来的：
     * 那一页段落 `localMath` 是空数组，于是退化成"把残渣当字面 LaTeX 渲染"，
     * 而 `\hat` 在文本模式里被 KaTeX 当成 `\h`（水平间距）+ "at"，渲染出 `maskY t`。
     */
    const pairs = [];
    /*
     * 【主序 = para.segments 里 math 片段的顺序】
     *
     * 这既是**原文的阅读顺序**，也是译文里 `⟦…⟧` 出现的顺序。
     * 翻译模型抄进 `⟦⟧` 的残渣常常和文本层差几个空格/标点（实测 Xu 2020 第 4 页：
     * 整段公式全退化成裸残渣，就是因为逐字比对一条都没命中），
     * 所以除了"精确匹配"，还需要一条"按顺序认领"的兜底——而顺序只能从 segments 拿。
     *
     * latex 取 `modelLatex || latex`：模型结果有字符守恒校验，比本地逐字符拼装可信。
     */
    const seqPairs = [];
    (para && Array.isArray(para.segments) ? para.segments : []).forEach(seg => {
      if (!seg || seg.kind !== 'math') return;
      const t = normGlyph(seg.text).trim();
      const tex = normLatex(seg.modelLatex || seg.latex || '').trim();
      if (t && tex) seqPairs.push({ raw: t, latex: tex });
    });
    seqPairs.forEach(x => pairs.push({ key: residueKeyOf(x.raw), raw: x.raw, latex: x.latex }));
    inline.forEach(x => {
      const f = normGlyph(x && x.find ? x.find : '').trim();
      const l = normLatex(x && x.latex ? x.latex : '').trim();
      // raw 保留**原始大小写**的残渣写法，供"精确匹配"这一档使用（见下面 k/exact 的注释）
      if (f && l && !pairs.some(p => p.raw === f)) pairs.push({ key: residueKeyOf(f), raw: f, latex: l });
    });
    (para && Array.isArray(para.localMath) ? para.localMath : []).forEach(x => {
      const t = normGlyph(x && x.text ? x.text : '').trim();
      const l = normLatex(x && x.latex ? x.latex : '').trim();
      // 与 segments 里同一条的重复项跳过：segments 那份的 latex 已经是"模型优先"，不该被本地的盖回去
      if (t && l && !pairs.some(p => p.raw === t)) pairs.push({ key: residueKeyOf(t), raw: t, latex: l });
    });
    /**
     * 字符多重集重叠度（Jaccard）。
     *
     * 顺序兜底必须配一道校验：模型偶尔漏括/多括，一旦错位就会把 A 公式的 LaTeX
     * 贴到 B 公式上——那比显示残渣更糟（残渣至少看着可疑，错配的渲染是"看起来对"）。
     * 用多重集而不是序列：同一条公式在两种写法里字符顺序本来就会变。
     */
    const charOverlap = (a, b) => {
      const bag = s => {
        const m = new Map();
        for (const c of String(s == null ? '' : s).replace(/\s+/g, '')) m.set(c, (m.get(c) || 0) + 1);
        return m;
      };
      const A = bag(a);
      const B = bag(b);
      let inter = 0;
      let union = 0;
      new Set([...A.keys(), ...B.keys()]).forEach(c => {
        const x = A.get(c) || 0;
        const y = B.get(c) || 0;
        inter += Math.min(x, y);
        union += Math.max(x, y);
      });
      return union ? inter / union : 0;
    };
    /*
     * 【绝不能把"已渲染好的公式 HTML"再喂回 renderEnTextHtml】
     * 那条路径会先 escapeHtml 再找 `$...$`，于是拼进去的 `<span class="katex">`
     * 会被转义成 `&lt;span…`，界面上直接显示一坨标签源码（实测第一版就是这么错的）。
     * 正确做法：**按公式边界切成片段**——纯文字片段走 renderEnTextHtml，
     * 公式片段直接把渲染结果拼进去，两者不再互相处理。
     */
    const pieces = [];
    let cursor = 0;
    const OPEN = '\u27e6';
    const CLOSE = '\u27e7';
    /*
     * 【为什么手写扫描而不是一条正则】旧实现用 `/⟦([^⟧]{1,200})⟧/g`，
     * 其中 200 是"公式不会太长"的假设——实测 cycle 第 6 页模型把整张表格括了起来
     * （远超 200 字），于是**正则压根不匹配**，两个括号原样留在界面上，
     * 用户看到的是 `⟦OL J (%) F (%) … 64.8 …⟧` 这么一坨协议符号。
     * 现在改成"只要有开括号就一定处理到"：
     *   找开括号 → 找它后面的闭括号；
     *   · 找不到闭括号 → 直接把开括号删掉（不让协议符号露出来）
     *   · 内容太短或长得不像公式 → 去掉括号、按原文文字显示（表格就是表格）
     *   · 否则按公式处理（精确匹配 → 唯一表项兜底 → 退化文字）
     */
    for (;;) {
      const start = src.indexOf(OPEN, cursor);
      if (start < 0) break;
      const end = src.indexOf(CLOSE, start + 1);
      if (start > cursor) pieces.push({ text: src.slice(cursor, start) });
      if (end < 0) {
        /*
         * 只有开括号、没有闭括号（模型把括号截断了）：**没法知道公式到哪儿结束**，
         * 所以不去猜内容——只把这个协议符号去掉，后面的文字照常显示。
         * 这里必须 push 已累积的文字（否则开括号前面那段会被吞掉）。
         */
        pieces.push({ text: src.slice(cursor, start) });
        cursor = start + 1;
        continue;
      }
      const inner = src.slice(start + 1, end);
      /*
       * 混排段落送翻译时用的是 ⟦公式⟧ 占位（见 buildMergedMathTranslateInput）。
       * 模型通常原样保留它；这里直接渲染成一个紧凑的公式标记，
       * 不能当成"表格/正文被误括"把「公式」两个字展开。
       */
      if (/^(?:公式|formula)$/i.test(inner.trim())) {
        pieces.push({
          html: `<span class="vision-residue-math" title="公式（原文见上方版面裁图）">⟨公式⟩</span>`
        });
        cursor = end + 1;
        continue;
      }
      const asPlainText = (txt, why) => {
        pieces.push({
          html: `<span class="vision-residue-math" title="${why}">${escHtml(txt).replace(/\s+/g, ' ')}</span>`
        });
      };
      if (!looksLikeFormulaResidue(inner)) {
        // 表格/正文被误括：去掉括号，原样显示文字（不要留给用户看 ⟦⟧）
        asPlainText(inner, '这段不是公式，按原文显示');
      } else {
        const k = residueKeyOf(inner);
        /*
         * 【必须先精确匹配，再"唯一候选"兜底——不能直接大小写不敏感地撞】
         *
         * residueKeyOf 末尾有 `.toLowerCase()`，把它直接当精确键用会出现**语义级误配**：
         * 模型把矩阵 `⟦Q⟧`/`⟦K⟧`/`⟦V⟧` 括起来，键变成 `q`/`k`/`v`，
         * 于是配到了向量 `q`/`k`/`v` 的 LaTeX（用户真实存档里译文就变成「即q、k和v。」）。
         * 大小写在数学里是有意义的（矩阵 vs 向量），不能抹掉。
         * 所以分两档：
         *   ① 精确（键含大小写）命中 → 用它，语义可靠；
         *   ② 否则只在**忽略大小写后唯一命中**时才用（例如 `√` 这类无大小写之分的记号），
         *      有歧义就老老实实按残渣显示，绝不猜。
         */
        const norm = s => String(s == null ? '' : s).replace(/\s+/g, '');
        const exact = pairs.find(x => norm(x.raw) === norm(inner));
        let latex = exact ? exact.latex : '';
        if (!latex) {
          const ci = pairs.filter(x => x.key === k);
          if (ci.length === 1) latex = ci[0].latex;
        }
        /*
         * ② 唯一候选兜底**必须带校验**。
         * 旧写法是 `if (!latex && pairs.length === 1) latex = pairs[0].latex`——
         * 只要这段里恰好只有一条公式，**任何**配不上的残渣都会被强行贴成它。
         * 实测（本文件的 zh_math_residue_test）：`⟦j ‖ (5)(i,j,t) ∈ DT} … Vt1 −⟧`
         * 被贴成 `\min\sum_{(i,j,t)\in DT}`，界面上是一条"看起来完全正确"的假公式。
         * 这比显示残渣更坏——残渣至少可疑。
         */
        if (!latex && pairs.length === 1 && charOverlap(pairs[0].raw, inner) >= 0.4) {
          latex = pairs[0].latex;
        }
        /*
         * ③ 重叠度兜底：前两档都落空时，取"字符重叠度最高"的那条公式。
         *
         * 【为什么不用序号】逐句对照渲染时 `renderZhWithMath` 是**每句单独调用**的
         * （`sent-zh` 一行一个），拿不到"这段里的第几个公式"这种段落级序号；
         * 用序号会从每句的 0 重新数，第二句就会认领到第一句的公式。
         *
         * 【为什么必须有这一档】`⟦…⟧` 里的内容是**翻译模型照抄的残渣**，它经常重排空格、
         * 把 `∥` 抄成 `//`、丢掉组合抑扬符，逐字比对一条都命中不了。实测 Xu 2020 第 4 页
         * 整段公式因此全部退化成裸残渣（`j ‖ (5) (i,j,t) ∈ DT} ∑ ‖ () − 1() ‖ − Vt1 −`）。
         *
         * 门槛 0.6：错配一位就会把 A 公式的 LaTeX 贴到 B 上，比显示残渣更坏。
         * 两个候选分数相同的（如 `Y_l^n` vs `Y_l^m`）取先出现的——宁可保守。
         */
        if (!latex && seqPairs.length) {
          let best = null;
          let bestScore = 0;
          for (const p of seqPairs) {
            const sc = charOverlap(p.raw, inner);
            if (sc > bestScore) {
              best = p;
              bestScore = sc;
            }
          }
          // 连续 2~3 条数学片段被模型括在同一个 ⟦...⟧ 里时，尝试组合匹配
          for (let i = 0; i < seqPairs.length; i++) {
            let combRaw = seqPairs[i].raw;
            let combTex = seqPairs[i].latex;
            for (let j = i + 1; j < seqPairs.length && j <= i + 3; j++) {
              combRaw += ' ' + seqPairs[j].raw;
              combTex += ' ' + seqPairs[j].latex;
              const sc = charOverlap(combRaw, inner);
              if (sc > bestScore) {
                best = { raw: combRaw, latex: combTex };
                bestScore = sc;
              }
            }
          }
          if (best && bestScore >= 0.6) latex = best.latex;
        }
        if (latex) {
          pieces.push({
            // data-math-text / data-para-id 是异步回填的抓手：模型结果比首屏渲染晚到，
            // 要能按"这段残渣 + 这个段落"找回对应的 span 再换内容（见 refreshInlineMathFromModel）
            html: `<span class="local-math" data-math-source="local-zh" data-para-id="${escHtml(
              para && para.id != null ? String(para.id) : ''
            )}" data-math-text="${escHtml(
              inner
            )}" title="公式（本机按 PDF 字体与位置精确抽取）">${renderVisionMathHtml(latex, false)}</span>`
          });
        } else if (String(inner).trim().length <= 24) {
          // 短行内符号/记号（如 ⟦Eq. 5⟧、⟦(i, j)⟧、⟦Q⟧、⟦Z z z⟧）：直接原样展示可读符号，绝不吞成「⟨公式⟩」
          asPlainText(inner.trim(), '行内符号（按原文记号显示）');
        } else {
          /*
           * 长串残渣且表里完全配不上（>24 字符的断裂行间式，如 `j ‖ (5) (i,j,t) ∈ DT} ∑ ‖ () − 1() ‖ − Vt1 −`）：
           * 译文里不要再贴一长串乱码符号，留紧凑占位并将完整残渣放进 title 供悬停查看。
           */
          pieces.push({
            html: `<span class="vision-residue-math" title="${escapeHtml(
              `这条公式没匹配到规范写法，原文残渣：${String(inner).slice(0, 200)}`
            )}">⟨公式⟩</span>`
          });
        }
      }
      cursor = end + 1;
    }
    if (cursor < src.length) pieces.push({ text: src.slice(cursor) });
    /*
     * 【必须用拼好的 pieces 拼回去，不能退回 renderEnTextHtml(src)】
     * 这里有分支会改动原文（去掉孤儿 `⟦`、拆出纯文字片段）。旧写法在"没有任何公式片段"时
     * 直接 `renderEnTextHtml(src, ...)`——那是**原始 src**，刚才去掉的协议符号又原样回来了
     * （实测 `这里 ⟦半截的公式 然后正常文字` 里的 `⟦` 就是这么漏出来的）。
     * 正确做法：pieces 拼起来就是结果；只要 pieces 非空就一定走拼接路径。
     */
    if (pieces.length === 0) return renderEnTextHtml(src, inline);
    return pieces.map(p => (p.html !== undefined ? p.html : renderEnTextHtml(p.text, inline))).join('');
  }

  /** 极简 HTML 转义（viewer 里已有多份同名实现，这里给本函数用一份局部的，避免依赖顺序） */
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  /**
   * 英文原文里的行内公式渲染（**只影响显示**：charMap 坐标与送翻译的原文都不变，
   * 所以划线高亮、点中文跳英文、逐句对齐一律不受影响）。
   *
   * 两个来源：① 视觉模型给的替换表（find = 文本层残渣写法，latex = 可渲染写法）；
   * ② 文本里本来就写成 $...$ / \(...\) 的。
   * 替换表是先按 find 在原文里定位、再按区间拼接，所以绝不会动到定位之外的字。
   */
  function renderEnTextHtml(text, inline) {
    const src = String(text == null ? '' : text);
    if (!src) return '';

    /*
     * 源文本里**已经写成 `$...$` / `\(...\)` / `\[...\]`** 的区间要先圈出来：
     * 那是模型自己转写好的 LaTeX（新式译文就是这样），替换表绝不能伸进去。
     * 替换表的 find 是"文本层残渣写法"（`T HW × N`、`Y ∈ { 0, 1 }`），
     * 而归一化 + 模糊匹配（Dice ≥ 0.72）很容易命中 `THW \times N` 这种已经正确的 LaTeX 里，
     * 一旦命中就会把一条完整的公式**从中间劈开**、拼出 `$...$` 里套 LaTeX 的怪东西。
     */
    const mathSpans = [];
    const collectMath = re => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src))) mathSpans.push([m.index, m.index + m[0].length]);
    };
    collectMath(/\$\$[^$]+\$\$/g);
    collectMath(/\$[^$\n]+\$/g);
    collectMath(/\\\[[\s\S]+?\\\]/g);
    collectMath(/\\\([\s\S]+?\\\)/g);
    const insideMath = (s, e) => mathSpans.some(([a, b]) => s < b && e > a);

    const cands = [];
    (Array.isArray(inline) ? inline : []).forEach(item => {
      const find = item && item.find ? String(item.find) : '';
      const latex = item && item.latex ? String(item.latex) : '';
      if (!find || !latex || find.length < 2) return;
      // 过长的 find 会把"逐字替换"变成"整句重排"（实测模型会这么标）→ 一般直接不采纳。
      // 但**纯公式残渣**是例外：模型常把一整条公式（如 "{ Y 1 } { Y i | i ∈ [2, t − 1] }"）
      // 当成一个 find 给出来 —— 那正是"该被渲染成公式"的东西，长度不该拦它。
      // 真正要拦的是"一句散文被整句替换成一条公式"。
      const maxFind = Math.min(30, Math.max(8, src.length * 0.5));
      if (find.length > maxFind && !(find.length <= 120 && looksLikeMathResidue(find))) return;
      const hit = locateAnchorRange(src, find, 0);
      if (!hit) return;
      // 【区间必须用真实命中长度】不能用 find.length：归一化匹配会把空白吃掉，
      // 中文译文里的命中片段往往比 find 短，多吃的字符就落在公式外/公式里，把文字切坏。
      if (insideMath(hit.start, hit.end)) return;
      cands.push({ start: hit.start, end: hit.end, latex, len: hit.end - hit.start });
    });

    /*
     * 替换区间后面**紧跟着裸上标**时（`Y ∈ {0,1}^{T HW × N}`、`$\hat{Y}_t$^N`），
     * 那个上标属于同一个符号，必须一起处理：
     *   · latex 里**已经有** `^`（`E \in \mathbb{R}^{THW \times C}`）→ 模型把上标一起转写了，
     *     源文本里这个是同一个东西 → **把区间吃到上标末尾，latex 不动**；
     *   · latex 里没有 `^`（`\hat{Y}_t` + `^N`）→ 那是同一个符号被拆成两半 → **并进 latex**。
     * 只认带 `^` 的写法，裸的 " N" 不碰（那更像散文里的变量名）。
     * 【为什么必须在去重之前做】吃掉上标会让区间变长，原本落在那个上标里面的短条目
     * （例如 `T HW × N`）就变成重叠、必须丢掉；若先按 find 去重，短条目会留下来，
     * 最后拼出"一条公式 + 一个悬空的 ^{...}"。
     */
    cands.forEach(c => {
      const m = /^\s*\^\s*(\{[^}]{1,14}\}|[A-Za-z0-9]{1,3})/.exec(src.slice(c.end));
      if (!m) return;
      c.end += m[0].length;
      c.sup = m[1].replace(/^\{|\}$/g, '');
    });

    /*
     * 【最长匹配优先】同一个位置经常有长短两条替换表——例如 "Y ̂ t"（来自上一段）
     * 与 "Y ̂ t − 1"（本段，更精确）。若按列表顺序取，短的那条会先命中、把更精确的长条目
     * 挤掉：实测 Ŷ_{t−1} 只渲染成了 Ŷ_t，后面还吊着一个裸的 "− 1"。
     * 所以先按"长的优先"接受，再按位置组装。
     */
    const reps = [];
    cands
      .slice()
      .sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start)
      .forEach(c => {
        if (reps.some(r => c.start < r.end && c.end > r.start)) return;
        reps.push(c);
      });
    reps.sort((a, b) => a.start - b.start);
    reps.forEach(r => {
      // latex 里没有上标才需要并（有就说明模型已经写进去了，吃掉即可）
      if (r.sup && !/\^/.test(String(r.latex))) r.latex = `${String(r.latex).trim()}^{${r.sup}}`;
    });
    if (reps.length === 0) return renderTextWithMath(src);

    let out = '';
    let cursor = 0;
    reps.forEach(r => {
      out += renderTextWithMath(src.slice(cursor, r.start));
      out += `<span class="vision-inline-math" title="行内公式（视觉模型从页面图像转写，仅影响显示）">${renderVisionMathHtml(
        r.latex,
        false
      )}</span>`;
      cursor = r.end;
    });
    out += renderTextWithMath(src.slice(cursor));
    return out;
  }

  function renderInlineMarkdown(text) {
    let s = escapeHtml(text || '');

    // 数学占位必须**先声明**：下面处理"反引号里的公式"时就要用它。
    // 本仓库被 const 暂时性死区坑过两次，声明顺序别省。
    const maths = [];
    const stashMath = (tex, displayMode) => {
      maths.push(renderMathSpan(tex, displayMode));
      return `\u0000M${maths.length - 1}\u0000`;
    };

    // 行内代码先抽出占位，避免其中的 * _ 被当作强调语法
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (m, c) => {
      /*
       * 【实测：模型爱用反引号包公式】见 looksLikeMathCodeSpan 的注释（真实回答里 `$...$` 是 0 个、
       * 反引号片段 129 个且大多是数学）。这里把"看起来是数学"的反引号片段直接按行内公式渲染，
       * 能不能渲染由 canRenderMath 兜底——渲染不出来就仍按代码显示，绝不出现报错红字。
       * 模型偶尔还写成 `` `$W_K$` ``，先把定界符剥掉再渲染。
       */
      const tex = String(c).replace(/^\$+|\$+$/g, '').trim();
      if (looksLikeMathCodeSpan(c) && canRenderMath(tex)) return stashMath(tex, false);
      codes.push(c);
      return `\u0000C${codes.length - 1}\u0000`;
    });

    // 数学公式也先抽成占位：① 避免 KaTeX 生成的 HTML 被后续转义/强调语法破坏
    // ② 顺序必须在 escapeHtml 之后（此时 $ 仍是原文的 $）
    s = s.replace(/\$\$([^$]+?)\$\$/g, (m, tex) => stashMath(tex, true));
    s = s.replace(/\\\[([\s\S]+?)\\\]/g, (m, tex) => stashMath(tex, true));
    s = s.replace(/\\\(([\s\S]+?)\\\)/g, (m, tex) => stashMath(tex, false));
    /*
     * 单个 $ 必须成对、不跨行，**且内容确实像公式**。
     *
     * 【为什么"像公式"这条不能省】renderMarkdownToHtml 是**先把一个段落的多行 join(' ') 再**
     * 交给这里渲染的，所以模型回答里只要有一个**落单的 `$`**（少写一个、或写在代码/表格里），
     * 它就会和很远处的另一个 `$` 配成一对，把**一大段散文**当成公式塞给 KaTeX：
     * `throwOnError:false` 于是渲染出**一整块红字报错**。实测真实回答里出现过
     * "| 身份库中身份向量总数（默认 10） | 标量 | ## 二、" 这种被吞掉的整段文字
     * （用户反馈："AI 输出的回答 latex 也渲染失败，看起来十分费劲"）。
     * 判据直接复用 renderTextWithMath 里的 looksLikeMath：有 `\ ^ _ { } =` 或就是个短变量名。
     */
    s = s.replace(/\$([^$\n]+?)\$/g, (m, tex) => {
      const dec = decodeMathEntities(tex).trim();
      if (!/\\/.test(dec) && (/[a-z]{2,}_[a-z]{2,}/.test(dec) || /[A-Za-z]_[a-z]{3,}/.test(dec) || /[a-z_]{3,}\s*\(\s*\)/.test(dec))) {
        codes.push(tex);
        return `\u0000C${codes.length - 1}\u0000`;
      }
      return looksLikeInlineMath(tex) ? stashMath(tex, false) : m;
    });

    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(
      /\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noreferrer">$1</a>'
    );

    s = s.replace(/\u0000M(\d+)\u0000/g, (m, i) => maths[Number(i)]);
    s = s.replace(/\u0000C(\d+)\u0000/g, (m, i) => `<code class="md-code">${codes[Number(i)]}</code>`);
    return s;
  }

  /** 表格分隔行：GFM 要求表头下一行形如 `|---|:--:|`（只有 | - : 和空格，且每格都是横线） */
  function isTableDelimiterRow(line) {
    const t = String(line || '').trim();
    if (!/^[|\s:-]+$/.test(t) || !/-/.test(t)) return false;
    const cells = splitTableRow(t);
    return cells.length > 0 && cells.every(c => /^:?-+:?$/.test(c.replace(/\s/g, '')));
  }

  /** 把 `| a | b |` 切成 ['a','b']（去掉首尾空单元；`\|` 视为字面竖线） */
  function splitTableRow(line) {
    const t = String(line == null ? '' : line).trim().replace(/^\|/, '').replace(/\|$/, '');
    const cells = [];
    let cur = '';
    for (let k = 0; k < t.length; k++) {
      if (t[k] === '\\' && t[k + 1] === '|') {
        cur += '|';
        k++;
        continue;
      }
      if (t[k] === '|') {
        cells.push(cur.trim());
        cur = '';
        continue;
      }
      cur += t[k];
    }
    cells.push(cur.trim());
    return cells;
  }

  /** 块级 Markdown 渲染（标题/列表/引用/代码块/表格/分隔线/段落） */
  function renderMarkdownToHtml(md) {
    if (!md) return '';
    const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    let listBuf = null;
    let paraBuf = [];

    const flushList = () => {
      if (!listBuf) return;
      out.push(
        `<${listBuf.type} class="md-list">` +
          listBuf.items.map(t => `<li>${renderInlineMarkdown(t)}</li>`).join('') +
          `</${listBuf.type}>`
      );
      listBuf = null;
    };
    const flushPara = () => {
      if (paraBuf.length === 0) return;
      out.push(`<p>${renderInlineMarkdown(paraBuf.join(' '))}</p>`);
      paraBuf = [];
    };
    const flushAll = () => {
      flushList();
      flushPara();
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      // 围栏代码块
      if (/^```/.test(trimmed)) {
        flushAll();
        const lang = trimmed.replace(/^```/, '').trim();
        const buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          buf.push(lines[i]);
          i++;
        }
        i++;
        out.push(
          `<pre class="md-pre"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}><code>${escapeHtml(
            buf.join('\n')
          )}</code></pre>`
        );
        continue;
      }

      if (!trimmed) {
        flushAll();
        i++;
        continue;
      }

      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        flushAll();
        out.push('<hr class="md-hr">');
        i++;
        continue;
      }

      /*
       * GFM 表格（`| 符号 | 含义 |` + 分隔行）。
       *
       * 【为什么必须支持】解释公式时最有用、模型也最常用的格式就是"逐符号表"——
       * 实测真实回答里就有 `| 符号 | 含义 |`（AOT #17 整段都是这种表）。
       * 不支持的话它会退化成一堆竖线和横线，读者明明要"理解公式"却看到一片乱码
       * （用户原话："我现在读人工智能的文章最重要的就是理解公式"）。
       * 表头/表体单元都走 renderInlineMarkdown，所以单元里的 `$...$`、`` `W_K` ``、`**加粗**` 照常渲染。
       */
      if (/^\|/.test(trimmed) && isTableDelimiterRow(lines[i + 1])) {
        flushAll();
        const header = splitTableRow(trimmed);
        i += 2; // 跳过分隔行
        const rows = [];
        while (i < lines.length && /^\|/.test(lines[i].trim())) {
          rows.push(splitTableRow(lines[i].trim()));
          i++;
        }
        const width = header.length;
        const fit = cells => {
          const c = cells.slice(0, width);
          while (c.length < width) c.push('');
          return c;
        };
        const cellHtml = (tag, txt) => `<${tag}>${renderInlineMarkdown(txt)}</${tag}>`;
        out.push(
          '<div class="md-table-wrap"><table class="md-table"><thead><tr>' +
            header.map(h => cellHtml('th', h)).join('') +
            '</tr></thead><tbody>' +
            rows.map(r => `<tr>${fit(r).map(c => cellHtml('td', c)).join('')}</tr>`).join('') +
            '</tbody></table></div>'
        );
        continue;
      }

      const h = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flushAll();
        const level = Math.min(6, h[1].length + 1);
        out.push(`<h${level} class="md-h${level}">${renderInlineMarkdown(h[2])}</h${level}>`);
        i++;
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        flushAll();
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          buf.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        out.push(`<blockquote class="md-quote">${renderMarkdownToHtml(buf.join('\n'))}</blockquote>`);
        continue;
      }

      const ol = trimmed.match(/^(\d+)[.)]\s+(.*)$/);
      const ul = trimmed.match(/^[-*+]\s+(.*)$/);
      if (ol || ul) {
        flushPara();
        const type = ol ? 'ol' : 'ul';
        if (!listBuf || listBuf.type !== type) {
          flushList();
          listBuf = { type, items: [] };
        }
        listBuf.items.push(ol ? ol[2] : ul[1]);
        i++;
        continue;
      }

      paraBuf.push(trimmed);
      i++;
    }

    flushAll();
    return out.join('');
  }

  /** 把对话历史整理成模型可接受的形式（合并连续同角色，避免请求被拒） */
  function buildAiHistory() {
    const turns = [];
    aiConversation.forEach(t => {
      if (!t || !t.text || t.error) return;
      const role = t.role === 'model' ? 'model' : 'user';
      const last = turns[turns.length - 1];
      if (last && last.role === role) last.text += `\n\n${t.text}`;
      else turns.push({ role, text: t.text });
    });
    while (turns.length && turns[0].role !== 'user') turns.shift();
    return turns.slice(-8);
  }

  function setAiLoading(on, text) {
    const loadingEl = dom.aiModalLoading || document.getElementById('aiModalLoading');
    if (!loadingEl) return;
    loadingEl.style.display = on ? 'flex' : 'none';
    const txt = loadingEl.querySelector('.ai-loading-text');
    if (txt && text) txt.textContent = text;
  }

  function setAiStreaming(on) {
    const sendBtn = dom.btnSendAiModalQuestion || document.getElementById('btnSendAiModalQuestion');
    const stopBtn = dom.btnStopAiModalQuestion || document.getElementById('btnStopAiModalQuestion');
    if (sendBtn) sendBtn.disabled = on;
    if (stopBtn) stopBtn.style.display = on ? 'inline-flex' : 'none';
  }

  /** 重新渲染整段对话（刻意保持朴素：无气泡、无 emoji、无配色强调） */
  function renderAiTranscript() {
    const wrap = dom.aiModalTranscript || document.getElementById('aiModalTranscript');
    if (!wrap) return;

    if (aiConversation.length === 0) {
      wrap.innerHTML =
        '<div class="ai-transcript-empty">输入您的问题并按 Enter 或点击「发送」开始与 AI 对话。</div>';
      return;
    }

    wrap.innerHTML = aiConversation
      .map((turn, idx) => {
        if (turn.role === 'user') {
          return `<div class="ai-turn ai-turn-user" data-turn-idx="${idx}">
            <div class="ai-turn-role">你</div>
            <div class="ai-turn-body">${renderInlineMarkdown(turn.text)}</div>
          </div>`;
        }
        const body = turn.error
          ? `<div class="ai-turn-body ai-turn-error">${escapeHtml(turn.text)}</div>`
          : `<div class="ai-turn-body markdown-body">${renderMarkdownToHtml(turn.text)}</div>`;
        const actions =
          turn.streaming || turn.error
            ? ''
            : `<div class="ai-turn-actions">
              <button type="button" data-ai-copy="${idx}" title="复制这条回答">复制</button>
              <button type="button" data-ai-note="${idx}" title="保存为聚焦原句的批注笔记">存为批注</button>
              <button type="button" data-ai-regen="${idx}" title="用同样的问题重新问一次">重答</button>
            </div>`;
        const note = turn.note ? `<div class="ai-turn-note">${escapeHtml(turn.note)}</div>` : '';
        const metaTitle = turn.meta ? ` title="${escapeHtml(turn.meta)}"` : '';
        return `<div class="ai-turn ai-turn-model${
          turn.streaming ? ' ai-turn-streaming' : ''
        }" data-turn-idx="${idx}"${metaTitle}>
          <div class="ai-turn-role">AI</div>
          ${body}
          ${note}
          ${actions}
        </div>`;
      })
      .join('');

    wrap.scrollTop = wrap.scrollHeight;
  }

  /**
   * "是否跟随回答自动滚动"。
   * 提问时按用户当时的位置决定（见发起提问处），流式过程中只要用户自己往上滚过就立刻停掉，
   * 滚回底部又会自动恢复——"想跟着看"和"想按住回看"两种情况都不会打架。
   * 声明放在 updateStreamingTurn 之前：`let` 不提升，放后面会命中 TDZ。
   */
  let aiStickToBottom = true;

  /**
   * 流式增量：只更新最后一条回答，避免整段对话重排 */
  function updateStreamingTurn() {
    const wrap = dom.aiModalTranscript || document.getElementById('aiModalTranscript');
    if (!wrap) return;
    const el = wrap.querySelector('.ai-turn-model.ai-turn-streaming');
    if (!el) return;
    const body = el.querySelector('.ai-turn-body');
    if (!body) return;
    const text = aiStreamingTurn ? aiStreamingTurn.text : '';
    /*
     * 【不要再无条件吸到底部】用户明确反馈"AI 回答问题的时候不要跟随回答滚动"。
     * 旧写法每次都 `scrollTop = scrollHeight`，回答一边生成一边把视口往下拽，
     * 用户想回看上面刚读过的内容根本按不住。
     * 现在的规矩（聊天界面的通行做法）：
     *   ① 提问时就记下用户当时是不是贴在底部（aiStickToBottom）；
     *   ② 流式过程中用户自己往上滚过 → 立刻不再跟随（阈值 120 给"差一点点"留余量）。
     * 所以要在改动内容**之前**测量"改前是不是在底部"。
     */
    const stick = aiStickToBottom && wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 120;
    body.innerHTML = text
      ? renderMarkdownToHtml(text)
      : '<span class="ai-typing"><span></span><span></span><span></span></span>';
    if (stick) wrap.scrollTop = wrap.scrollHeight;
  }

  let aiStreamingTurn = null;
  let aiCurrentRequestId = '';

  /**
   * 收集"聚焦对象里的规范公式"——视觉模型从**页面图像**转写出来的 LaTeX。
   *
   * 【为什么必须带上它】PDF 文本层抽出来的公式永远是残渣：`AttLT (X l, X l, Y) = AttID (X | W l, …)`
   * （上标掉了、`^` 变成了 `|`）。读者点着这条残渣去问 AI，模型只能**猜**记号是什么，
   * 于是答得含糊、符号对不上号——用户原话："问 AI 公式相关的东西，就要聚焦公式本身"。
   * 而我们在渲染时**已经**从视觉模型拿到了这条公式的规范写法（`visionLatex` / `visionInline`），
   * 之前却只用来画界面，从没喂给模型。这里把它收集起来，随提问一起送到宿主提示词。
   */
  function collectFocusMath(para, selectedText) {
    if (!para) return '';
    const out = [];
    const push = l => {
      const t = String(l == null ? '' : l).trim();
      if (t && !out.includes(t)) out.push(t);
    };
    push(para.modelLatex);
    push(para.visionLatex);
    const sel = String(selectedText || '').trim();
    const wholePara = !sel || sel === String(para.cleanText || '').trim();
    (para.inlineMathTokens || []).forEach(tok => {
      if (!tok || !tok.latex) return;
      const raw = String(tok.rawText || '').trim();
      if (wholePara || !raw || sel.includes(raw) || sel.includes(tok.placeholder)) push(tok.latex);
    });
    (para.visionInline || []).forEach(item => {
      if (!item || !item.latex) return;
      const find = String(item.find || '').trim();
      // 只带"确实出现在聚焦文本里"的那几条，避免把整段的公式一股脑塞给模型
      if (wholePara || !find || sel.includes(find)) push(item.latex);
    });
    return out.slice(0, 8).join('\n');
  }

  function renderAiModalImagePreview() {
    const box = document.getElementById('aiModalImagePreview');
    if (!box) return;
    const imgs = Array.isArray(currentAiContext.images) ? currentAiContext.images : [];
    if (imgs.length === 0) {
      box.innerHTML = '';
      box.style.display = 'none';
      return;
    }
    box.style.display = 'flex';
    box.innerHTML =
      `<div class="ai-img-preview-thumb-wrap">` +
      imgs.map(src => `<img class="ai-img-preview-thumb" src="${src}" alt="框选截图预览">`).join('') +
      `<span class="ai-img-preview-tip">已附带高清截图（将自动调用多模态视觉模型结合论文上下文解答）</span>` +
      `</div>` +
      `<button type="button" class="ai-img-preview-remove" id="btnRemoveAiImage">移除附图</button>`;
    const rmBtn = box.querySelector('#btnRemoveAiImage');
    if (rmBtn) {
      rmBtn.onclick = () => {
        currentAiContext.images = [];
        renderAiModalImagePreview();
      };
    }
  }

  function openAiAssistantModal(options = {}) {
    ensureAllToolbarsExist();
    const modal = dom.aiAssistantModal || document.getElementById('aiAssistantModal');
    if (!modal) return;

    // 聚焦段落：优先用调用方给的，其次按 id 在当前页段落里找（这样"规范公式"才拿得到）
    let focusPara = options.focusPara || null;
    if (!focusPara && options.paraId !== undefined && Array.isArray(currentParagraphs)) {
      focusPara = currentParagraphs.find(p => p && p.id === options.paraId) || null;
    }
    if (!focusPara && activeFocusPara && activeFocusPara.page === (options.page || currentPage)) {
      focusPara = currentParagraphs.find(p => p && p.id === activeFocusPara.id) || activeFocusPara;
    }
    const focusMath = options.focusMath || collectFocusMath(focusPara, options.selectedText);
    const incomingImages = Array.isArray(options.images) ? options.images.filter(Boolean) : [];

    const prevKey = `${currentAiContext.page}|${currentAiContext.selectedText}|${(currentAiContext.images || []).length}`;
    currentAiContext = {
      selectedText: options.selectedText || '',
      contextText: options.contextText || options.selectedText || '',
      page: options.page || currentPage,
      noteType: options.noteType || '疑难待查',
      focusMath,
      images: incomingImages
    };
    const newKey = `${currentAiContext.page}|${currentAiContext.selectedText}|${incomingImages.length}`;
    const contextChanged = prevKey !== newKey;
    renderAiModalImagePreview();

    // 每个文档的所有 AI 问答均为同一个会话，保留对话历史，支持多轮连续追问
    if (options.clearConversation) {
      aiConversation = [];
    }

    aiPresetQuestion = '';

    const quoteEl = dom.aiModalQuote || document.getElementById('aiModalQuote');
    if (quoteEl) {
      quoteEl.textContent =
        currentAiContext.selectedText ||
        currentAiContext.contextText ||
        '(未选定特定句子，将基于文档全文解答)';
    }

    // 带上规范公式时给读者一个明确信号：这次提问会把"从页面图像转写的规范 LaTeX"一起交给模型，
    // 否则用户不知道 AI 拿到的是残渣还是规范式（这条提示也让"聚焦公式"这件事可见）。
    const mathBadge = dom.aiModalMathBadge || document.getElementById('aiModalMathBadge');
    if (mathBadge) {
      if (focusMath) {
        mathBadge.style.display = '';
        mathBadge.textContent = '已附上规范 LaTeX';
        mathBadge.title = `本次提问会把下面这条规范写法一并交给模型：\n${focusMath}`;
      } else {
        mathBadge.style.display = 'none';
        mathBadge.textContent = '';
      }
    }

    /*
     * 弹窗里直接把规范公式排版出来。
     *
     * 【为什么值得单独做】读者点开弹窗时看到的"聚焦原文"是 PDF 文本层的残渣
     * （真实例子：`AttLT (X l, X l, Y) = AttID (X | W l, X | W l, X | W l, Y | D), (6)`——
     * 上标全掉了、`^` 变成了 `|`）。他明明要"理解公式"，却只能盯着一串错乱的字符。
     * 规范式我们手里就有（视觉模型转写），所以在这里把它**排版好**显示：
     * 读者一眼确认"我要问的是这条式子"，模型拿到的也是同一条。
     */
    const mathPreview = dom.aiModalMathPreview || document.getElementById('aiModalMathPreview');
    if (mathPreview) {
      if (focusMath) {
        const html = focusMath
          .split('\n')
          .map(tex => `<div class="ai-math-preview-line">${renderVisionMathHtml(tex, true)}</div>`)
          .join('');
        mathPreview.innerHTML = html;
        mathPreview.style.display = '';
      } else {
        mathPreview.innerHTML = '';
        mathPreview.style.display = 'none';
      }
    }

    const input = dom.aiModalQuestionInput || document.getElementById('aiModalQuestionInput');
    if (input) {
      if (!input.value) input.value = '';
    }
    renderPresetChip(dom.aiAssistantModal || document.getElementById('aiAssistantModal'));

    renderAiTranscript();
    setAiLoading(false);
    setAiStreaming(aiPending.size > 0);

    vscode.postMessage({ type: 'requestModelInfo' });

    modal.style.display = 'flex';
    modal.style.zIndex = '1000000';
    bindAiAssistantModalEvents();

    if (input) input.focus();
    if (options.autoSend === true) {
      sendAiModalQuestion(input ? input.value : '');
    }
  }

  // ====================== 回答风格切换（所有 AI 入口共用一份定义） ======================
  /**
   * 三档风格的**定义已前移到文件顶部**（AI_STYLES，必须早于任何调用点，
   * 否则初始化阶段会因暂时性死区报错）。这里只放行为函数。
   *
   * 为什么要共用：AI 提问有两个入口（问答弹窗、批注卡片的「AI 提问」栏），
   * 之前把按钮硬编码在弹窗 HTML 里，批注入口就漏掉了——用户从批注点进去没有切换控件。
   * 现在任何新增的 AI 入口只要 append 一个 createAiStyleSwitch() 即可，不会再漏。
   */

  /**
   * 回答风格归一：旧档位 `reviewer`（审稿）已改名为 `expert`（专家）。
   * 老设置里存的仍是 'reviewer'，不归一就会出现"三个按钮全不高亮、实际用的是别的档"。
   */
  function normalizeAiStyle(style) {
    const v = String(style || '').trim();
    if (v === 'reviewer') return 'expert';
    return AI_STYLES.some(s => s.key === v) ? v : 'standard';
  }

  /** 切换长短：立即生效（本地 aiStyle）+ 写回设置（重载后保留） */
  function applyAiStyle(style) {
    const next = normalizeAiStyle(style);
    aiStyle = next;
    syncAiStyleButtons();
    vscode.postMessage({ type: 'setAnswerStyle', style: next });
    const item = AI_STYLES.find(s => s.key === next) || AI_STYLES[1];
    showReaderToast(`回答长短：${item.label}（${item.tip}）`);
  }

  /** 生成一个「回答长短」切换控件；可反复调用，多处入口共用样式与逻辑 */
  function createAiStyleSwitch() {
    const wrap = document.createElement('div');
    wrap.className = 'ai-style-switch';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', '回答长短');
    wrap.innerHTML =
      '<span class="ai-style-label">回答长短</span>' +
      AI_STYLES.map(s => `<button type="button" class="ai-style-btn" data-style="${s.key}" title="${s.tip}">${s.label}</button>`).join('');
    wrap.querySelectorAll('.ai-style-btn').forEach(btn => {
      btn.onclick = () => applyAiStyle(btn.getAttribute('data-style'));
    });
    syncAiStyleButtons();
    return wrap;
  }

  /** 让所有入口的风格按钮都高亮当前档位 */
  function syncAiStyleButtons() {
    const cur = aiStyle || 'standard';
    document.querySelectorAll('.ai-style-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-style') === cur);
    });
  }

  // ====================== 右下角提示条（自动消失） ======================
  /**
   * 旧实现走宿主 vscode.window.showInformationMessage：VS Code 的原生通知
   * 不会自己消失，必须手动点叉，高频操作（加高亮、加批注）时很烦。
   * 现在改成 webview 内自绘的提示条：几秒后自动淡出，鼠标悬停暂停计时。
   */
  function ensureReaderToast() {
    if (dom.readerToast && dom.readerToast.isConnected) return dom.readerToast;
    const el = document.createElement('div');
    el.id = 'readerToast';
    el.className = 'reader-toast';
    document.body.appendChild(el);
    dom.readerToast = el;
    return el;
  }

  function hideReaderToast() {
    const box = dom.readerToast;
    if (!box) return;
    box.classList.remove('show');
    setTimeout(() => {
      if (box && !box.classList.contains('show')) box.style.display = 'none';
    }, 220);
  }

  function showReaderToast(text, level) {
    if (!text) return;
    const box = ensureReaderToast();
    box.textContent = text;
    box.className = `reader-toast show${level === 'error' ? ' error' : ''}`;
    box.style.display = 'block';
    // 强制回流，保证连续提示也能重放淡入动画
    void box.offsetWidth;
    box.classList.add('show');

    clearTimeout(readerToastTimer);
    const life = level === 'error' ? 6000 : 3600;
    readerToastTimer = setTimeout(hideReaderToast, life);

    box.onmouseenter = () => clearTimeout(readerToastTimer);
    box.onmouseleave = () => {
      clearTimeout(readerToastTimer);
      readerToastTimer = setTimeout(hideReaderToast, 1000);
    };
    box.onclick = () => {
      clearTimeout(readerToastTimer);
      hideReaderToast();
    };
  }

  function closeAiAssistantModal() {
    const modal = dom.aiAssistantModal || document.getElementById('aiAssistantModal');
    if (modal) modal.style.display = 'none';
  }

  /**
   * 把整篇文档的文本抽取出来，在对话最开始喂给模型。
   */
  let wholePaperTextCache = '';
  let wholePaperCollectingPromise = null;
  async function collectWholePaperText(silent = false) {
    if (wholePaperTextCache) return wholePaperTextCache;
    if (wholePaperCollectingPromise) return wholePaperCollectingPromise;
    if (!pdfDoc) return '';
    const n = Math.max(1, Math.min(Number(totalPages) || 0, 150));
    wholePaperCollectingPromise = (async () => {
      const chunks = [];
      for (let p = 1; p <= n; p++) {
        if (!silent && (p === 1 || p % 5 === 0)) setAiLoading(true, `正在读取文档全文…（${p}/${n} 页）`);
        try {
          const page = await pdfDoc.getPage(p);
          const tc = await page.getTextContent();
          const items = (tc.items || []).filter(it => it && typeof it.str === 'string' && it.str.trim());
          let out = '';
          let line = '';
          let lastY = null;
          items.forEach(it => {
            const y = Array.isArray(it.transform) ? Math.round(it.transform[5]) : null;
            if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5 && line) {
              out += `${line.trim()}\n`;
              line = '';
            }
            line += it.str;
            if (it.hasEOL && line) {
              out += `${line.trim()}\n`;
              line = '';
            }
            if (y !== null) lastY = y;
          });
          if (line.trim()) out += line.trim();
          if (out.trim()) chunks.push(`【第 ${p} 页】\n${out.trim()}`);
        } catch (e) {
          console.warn(`[Viewer] 抽取第 ${p} 页文本失败（跳过该页）:`, e);
        }
      }
      wholePaperTextCache = chunks.join('\n\n');
      return wholePaperTextCache;
    })();

    try {
      return await wholePaperCollectingPromise;
    } finally {
      wholePaperCollectingPromise = null;
    }
  }

  /** 统一的流式提问入口：弹窗与批注气泡共用同一套回调协议 */
  async function streamAiQuestion(opts) {
    aiPending.set(opts.requestId, opts);

    // 文档全文在最开始就完整喂入，避免每次提问都要重新检索上下文
    let fullText = wholePaperTextCache;
    if (!fullText) {
      try {
        fullText = await collectWholePaperText();
      } catch (e) {
        console.warn('[Viewer] 全文抽取失败:', e);
      }
    }

    vscode.postMessage({
      type: 'requestAiQuestion',
      requestId: opts.requestId,
      question: opts.question,
      selectedText: opts.selectedText || '',
      contextText: opts.contextText || '',
      page: opts.page || currentPage,
      noteType: opts.noteType || '疑难待查',
      answerStyle: aiStyle || '',
      fullText: fullText || '',
      // 规范公式（2D 空间引擎或视觉模型转写的 LaTeX）：模型据此讲符号，而不是照残渣猜（见 collectFocusMath）
      focusMath: opts.focusMath || currentAiContext.focusMath || '',
      images: Array.isArray(opts.images) ? opts.images : (Array.isArray(currentAiContext.images) ? currentAiContext.images : []),
      history: opts.history || []
    });
  }

  function sendAiModalQuestion(customQuestion) {
    const input = dom.aiModalQuestionInput || document.getElementById('aiModalQuestionInput');
    const question = ((customQuestion || (input ? input.value : '') || '') + '').trim();

    if (!question) {
      vscode.postMessage({ type: 'showInfo', message: '请输入你的学术疑问' });
      return;
    }
    if (aiPending.size > 0) {
      vscode.postMessage({ type: 'showInfo', message: '⏳ 上一条还在回答中，请先点「停止」再提问' });
      return;
    }

    if (input) input.value = '';

    /*
     * 记下"这次提问时用户是不是贴在对话底部"。
     * 有历史记录时，用户多半是在回看旧回答（不在底部）→ 这次回答就**不要**再跟着滚，
     * 否则会把他正在看的位置一路拽下去（用户反馈"不要跟随回答滚动"）。
     */
    {
      const wrap = dom.aiModalTranscript || document.getElementById('aiModalTranscript');
      aiStickToBottom = !wrap || wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 40;
    }

    const history = buildAiHistory();
    aiConversation.push({ role: 'user', text: question });
    const modelTurn = { role: 'model', text: '', streaming: true, meta: '' };
    aiConversation.push(modelTurn);
    aiStreamingTurn = modelTurn;
    renderAiTranscript();

    setAiLoading(true, '已发送，正在等待模型响应...');
    setAiStreaming(true);

    const requestId = 'ai_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    aiCurrentRequestId = requestId;

    void streamAiQuestion({
      requestId,
      question,
      selectedText: currentAiContext.selectedText,
      contextText: currentAiContext.contextText,
      page: currentAiContext.page,
      noteType: currentAiContext.noteType,
      history,
      onStart: () => {
        setAiStreaming(true);
        setAiLoading(true, '模型正在生成回答...');
      },
      onDelta: chunk => {
        setAiLoading(false);
        modelTurn.text += chunk;
        updateStreamingTurn();
      },
      onDone: msg => {
        aiCurrentRequestId = '';
        modelTurn.text = msg.answer || modelTurn.text;
        modelTurn.streaming = false;
        modelTurn.note = msg.note || '';
        const secs = msg.totalMs ? (msg.totalMs / 1000).toFixed(1) : '';
        modelTurn.meta = [
          msg.model,
          msg.ttftMs ? `首字 ${(msg.ttftMs / 1000).toFixed(1)}s` : '',
          secs ? `共 ${secs}s` : ''
        ]
          .filter(Boolean)
          .join(' · ');
        renderAiTranscript();
        setAiLoading(false);
        setAiStreaming(false);
        const tag = dom.aiModalModelTag || document.getElementById('aiModalModelTag');
        if (tag && msg.model) {
          tag.textContent = msg.model;
          tag.classList.remove('ai-model-tag-warn');
        }
      },
      onError: msg => {
        aiCurrentRequestId = '';
        modelTurn.streaming = false;
        modelTurn.error = true;
        modelTurn.text = `⚠️ ${msg.errorText || '回答失败'}`;
        renderAiTranscript();
        setAiLoading(false);
        setAiStreaming(false);
      }
    });
  }

  function stopAiModalQuestion() {
    if (!aiCurrentRequestId) return;
    vscode.postMessage({ type: 'cancelAiQuestion', requestId: aiCurrentRequestId });
    const turn = aiStreamingTurn;
    if (turn && turn.streaming) {
      turn.streaming = false;
      turn.note = '已被你停止（上面是已生成的部分内容）';
      if (!turn.text) turn.text = '_（已停止，未生成内容）_';
      renderAiTranscript();
    }
    aiCurrentRequestId = '';
    aiStreamingTurn = null;
    setAiLoading(false);
    setAiStreaming(false);
  }

  function handleAiQuestionStart(msg) {
    const req = aiPending.get(msg.requestId);
    if (req && req.onStart) req.onStart();
  }

  function handleAiQuestionDelta(msg) {
    const req = aiPending.get(msg.requestId);
    if (req && req.onDelta) req.onDelta(msg.chunk || '');
  }

  function handleAiQuestionDone(msg) {
    const req = aiPending.get(msg.requestId);
    aiPending.delete(msg.requestId);
    // 落盘一条答疑记录：以前 AI 讲解只活在内存里，关掉阅读器就没了。
    // 这里是**所有** AI 入口（问答弹窗 / 批注气泡）的唯一收口，所以不会漏。
    if (req && msg.answer && String(msg.answer).trim()) {
      recordAiQa({
        page: req.page,
        selectedText: req.selectedText || '',
        question: req.question || '',
        answer: msg.answer,
        model: msg.model || '',
        style: req.answerStyle || aiStyle || ''
      });
    }
    if (req && req.onDone) req.onDone(msg);
  }

  function handleAiQuestionError(msg) {
    const req = aiPending.get(msg.requestId);
    aiPending.delete(msg.requestId);
    if (req && req.onError) req.onError(msg);
  }

  function handleModelInfo(msg) {
    aiLastModel = msg.configuredAiModel || msg.configuredModel || '';
    aiEngineIsOpenAI = !!msg.isOpenAI;
    // 回答风格改为由设置项 academicReader.aiAnswerStyle 驱动，弹窗里不再放下拉框
    if (msg.answerStyle) aiStyle = normalizeAiStyle(msg.answerStyle);
    // 版面分割引擎（vision / auto / local）
    if (msg.segmentationEngine) visionEngine = msg.segmentationEngine;
    // 视觉手术开关（关掉 = 只改类型/顺序/丢弃，不动分段）
    if (msg.visionSurgery !== undefined) visionSurgeryAllowed = msg.visionSurgery !== false;
    if (msg.formulaAsImage !== undefined) formulaAsImageAllowed = msg.formulaAsImage !== false;
    if (msg.visionModel !== undefined) configuredVisionModel = String(msg.visionModel || '');
    if (msg.visionConfigured !== undefined) visionConfigured = !!msg.visionConfigured;
    if (msg.autoExplainCharts !== undefined) autoExplainCharts = msg.autoExplainCharts !== false;
    if (msg.visionChartLocate !== undefined) visionChartLocateEnabled = msg.visionChartLocate !== false;
    if (msg.llmConfigured !== undefined) llmConfigured = !!msg.llmConfigured;
    else if (msg.hasKey !== undefined) llmConfigured = Boolean(msg.hasKey) || visionConfigured;
    syncAiStyleButtons();
    // 引擎标识变化 → 此后段落用新引擎重新翻译（旧引擎的缓存键不再命中）
    if (msg.engineTag && msg.engineTag !== currentEngineTag) {
      currentEngineTag = msg.engineTag;
      console.log('[Viewer] 翻译引擎已变化，段落缓存键切换为', currentEngineTag);
    }
    const tag = dom.aiModalModelTag || document.getElementById('aiModalModelTag');
    // 在弹窗标题旁显示扩展版本号：用户截图时就能确认实际运行的是哪一版，
    // 避免"改了却没生效 / 跑的还是旧版"这类问题反复靠猜。
    // 版本号优先取宿主注入的 window.__EXT_VERSION__（不依赖消息到达），消息里的作为补充。
    const versionEl = document.getElementById('aiModalVersion');
    if (versionEl) {
      const injected = typeof window.__EXT_VERSION__ === 'string' ? window.__EXT_VERSION__ : '';
      const fromMsg = typeof msg.extensionVersion === 'string' ? msg.extensionVersion : '';
      const ver = injected || fromMsg;
      versionEl.textContent = ver ? `v${ver}` : 'v?';
    }
    if (!tag) return;
    // 提示文案跟随状态：提示配置 API Key
    const settingsCmd = '配置学术翻译引擎与 API Key';
    if (!msg.hasKey) {
      tag.textContent = '未配置 API Key';
      tag.classList.add('ai-model-tag-warn');
      tag.title = `请执行命令「${settingsCmd}」填入大模型 API Key（academicReader.apiKey）`;
    } else if (msg.listError) {
      tag.textContent = aiLastModel || '模型未知';
      tag.classList.add('ai-model-tag-warn');
      tag.title = `无法获取可用模型列表：${msg.listError}`;
    } else {
      tag.textContent = aiLastModel || '默认模型';
      tag.classList.remove('ai-model-tag-warn');
      tag.title = `当前使用模型 ${aiLastModel || '(未设置)'}（可在设置中配置）`;
    }
  }

  function regenerateAiAnswer(idx) {
    const turn = aiConversation[idx];
    if (!turn || turn.role !== 'model') return;
    let q = '';
    for (let i = idx - 1; i >= 0; i--) {
      if (aiConversation[i].role === 'user') {
        q = aiConversation[i].text;
        break;
      }
    }
    if (!q) return;
    if (aiPending.size > 0) {
      vscode.postMessage({ type: 'showInfo', message: '⏳ 上一条还在回答中，请先点「停止」' });
      return;
    }
    aiConversation = aiConversation.slice(0, Math.max(0, idx - 1));
    renderAiTranscript();
    sendAiModalQuestion(q);
  }

  function copyAiTurn(idx) {
    const turn = aiConversation[idx];
    if (!turn) return;
    navigator.clipboard
      .writeText(turn.text)
      .then(() => vscode.postMessage({ type: 'showInfo', message: '已复制该条解答' }))
      .catch(() => vscode.postMessage({ type: 'showInfo', message: '复制失败，请手动选择文本复制' }));
  }

  function saveAiTurnAsNote(idx) {
    const turn = aiConversation[idx];
    if (!turn || turn.role !== 'model' || !turn.text) return;
    const text =
      currentAiContext.selectedText ||
      currentAiContext.contextText ||
      `第 ${currentAiContext.page} 页疑难探究`;
    addAnnotation({
      text: text,
      color: 'pink',
      note: `【AI导师解答】\n${turn.text}`,
      page: currentAiContext.page,
      rawRects: [],
      paraIndex: activeFocusPara ? activeFocusPara.id : undefined
    });
    vscode.postMessage({ type: 'showInfo', message: '已保存为【疑难待查】批注笔记！' });
  }

  /** 批注气泡里的「疑点向 AI 提问」：与弹窗共用流式协议 */
  function askAiFromPopover() {
    const quoteEl = dom.annotQuoteText || document.getElementById('annotQuoteText');
    const quoteText = quoteEl ? quoteEl.textContent : '';
    const input = dom.annotTextInput || document.getElementById('annotTextInput');
    const noteText = input ? input.value.trim() : '';

    const hintEl = dom.annotAiStatusHint || document.getElementById('annotAiStatusHint');
    const askBtn = dom.btnAskAiPopover || document.getElementById('btnAskAiPopover');
    const answerBox = dom.annotAiAnswerBox || document.getElementById('annotAiAnswerBox');
    const answerContent = dom.annotAiAnswerContent || document.getElementById('annotAiAnswerContent');

    if (aiPending.size > 0) {
      vscode.postMessage({ type: 'showInfo', message: '⏳ 已有一条问答在进行中，请稍候' });
      return;
    }

    let contextText = quoteText;
    if (currentNoteContext && currentNoteContext.paraId !== undefined) {
      const matchP = currentParagraphs.find(p => p.id === currentNoteContext.paraId);
      if (matchP) contextText = matchP.cleanText;
    } else if (activeFocusPara) {
      contextText = activeFocusPara.cleanText;
    }

    const question = noteText || '请针对这段论文原句给出深度学术解析：核心逻辑、技术动机与关键概念。';
    const requestId = 'ai_popover_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

    let acc = '';
    if (hintEl) hintEl.textContent = '已发送，等待模型响应...';
    if (askBtn) askBtn.disabled = true;
    if (answerBox) answerBox.style.display = 'block';
    if (answerContent) {
      answerContent.innerHTML = '<div class="ai-typing"><span></span><span></span><span></span></div>';
      answerContent._rawAnswer = '';
    }

    void streamAiQuestion({
      requestId,
      question,
      selectedText: quoteText,
      contextText: contextText,
      page: (currentNoteContext && currentNoteContext.page) || currentPage,
      noteType: selectedHighlightColor === 'pink' ? '疑难待查' : '文献批注',
      history: [],
      onStart: () => {
        if (hintEl) hintEl.textContent = '模型正在生成...';
      },
      onDelta: chunk => {
        acc += chunk;
        if (hintEl) hintEl.textContent = '正在生成...';
        if (answerContent) {
          answerContent.innerHTML = renderMarkdownToHtml(acc);
          answerContent._rawAnswer = acc;
        }
      },
      onDone: msg => {
        acc = msg.answer || acc;
        if (hintEl) hintEl.textContent = msg.model ? `✅ ${msg.model}` : '完成';
        if (askBtn) askBtn.disabled = false;
        if (answerContent) {
          answerContent.innerHTML = renderMarkdownToHtml(acc);
          answerContent._rawAnswer = acc;
        }
      },
      onError: msg => {
        if (hintEl) hintEl.textContent = '';
        if (askBtn) askBtn.disabled = false;
        if (answerContent) {
          answerContent.innerHTML = `<p class="ai-turn-error">⚠️ 解答失败：${escapeHtml(
            msg.errorText || '未知错误'
          )}</p>`;
        }
      }
    });
  }

  function adoptAiAnswerToNote() {
    const answerContent = dom.annotAiAnswerContent || document.getElementById('annotAiAnswerContent');
    const rawAnswer = answerContent ? (answerContent._rawAnswer || answerContent.innerText) : '';
    if (!rawAnswer) return;

    const input = dom.annotTextInput || document.getElementById('annotTextInput');
    if (input) {
      const cur = input.value.trim();
      const aiSection = `\n\n【AI导师答疑】\n${rawAnswer}`;
      input.value = cur ? `${cur}${aiSection}` : `【AI导师答疑】\n${rawAnswer}`;
      input.focus();
    }

    const pinkBtn = document.querySelector('.annot-color-btn[data-color="pink"]');
    if (pinkBtn) pinkBtn.click();

    vscode.postMessage({ type: 'showInfo', message: '已将 AI 深度解析采纳到批注笔记框中！' });
  }

  function bindAiAssistantModalEvents() {
    const modal = dom.aiAssistantModal || document.getElementById('aiAssistantModal');
    if (!modal || modal._eventsBound) return;
    modal._eventsBound = true;

    modal.addEventListener('mousedown', (e) => {
      if (e.target === modal) closeAiAssistantModal();
    });

    const closeBtn = dom.btnCloseAiModal || document.getElementById('btnCloseAiModal');
    if (closeBtn) closeBtn.onclick = closeAiAssistantModal;

    const sendBtn = dom.btnSendAiModalQuestion || document.getElementById('btnSendAiModalQuestion');
    if (sendBtn) sendBtn.onclick = () => sendAiModalQuestion();

    // 「开始分析」按钮已移除（和「发送」重复、且无视输入框里的修改），
    // 预设分析问题改为 .ai-chip-preset 芯片，点击事件在 renderPresetChip 里绑定。

    // 回答风格切换控件（与批注入口共用同一份定义，见 createAiStyleSwitch）
    const styleSlot = document.getElementById('aiModalStyleSlot');
    if (styleSlot && !styleSlot.querySelector('.ai-style-switch')) {
      styleSlot.appendChild(createAiStyleSwitch());
    }
    syncAiStyleButtons();

    const stopBtn = dom.btnStopAiModalQuestion || document.getElementById('btnStopAiModalQuestion');
    if (stopBtn) stopBtn.onclick = stopAiModalQuestion;

    const clearBtn = dom.btnClearAiConversation || document.getElementById('btnClearAiConversation');
    if (clearBtn) {
      clearBtn.onclick = () => {
        if (aiPending.size > 0) {
          vscode.postMessage({ type: 'showInfo', message: '⏳ 请先点「停止」再开新话题' });
          return;
        }
        aiConversation = [];
        renderAiTranscript();
      };
    }

    const input = dom.aiModalQuestionInput || document.getElementById('aiModalQuestionInput');
    if (input) {
      input.onkeydown = e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendAiModalQuestion();
        } else if (e.key === 'Escape') {
          closeAiAssistantModal();
        }
      };
    }

    modal.querySelectorAll('.ai-chip').forEach(chip => {
      chip.onclick = e => {
        e.stopPropagation();
        const q = chip.getAttribute('data-q');
        if (input) input.value = q;
        sendAiModalQuestion(q);
      };
    });

    // 每条回答的「复制 / 存为批注 / 重答」用事件委托，避免重渲染后失效
    const transcript = dom.aiModalTranscript || document.getElementById('aiModalTranscript');
    if (transcript && !transcript._delegated) {
      transcript._delegated = true;
      transcript.addEventListener('click', e => {
        const copyBtn = e.target.closest('[data-ai-copy]');
        if (copyBtn) {
          copyAiTurn(Number(copyBtn.getAttribute('data-ai-copy')));
          return;
        }
        const noteBtn = e.target.closest('[data-ai-note]');
        if (noteBtn) {
          saveAiTurnAsNote(Number(noteBtn.getAttribute('data-ai-note')));
          return;
        }
        const regenBtn = e.target.closest('[data-ai-regen]');
        if (regenBtn) {
          regenerateAiAnswer(Number(regenBtn.getAttribute('data-ai-regen')));
          return;
        }
      });
    }
  }
})();
