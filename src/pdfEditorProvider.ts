import * as vscode from 'vscode';
import * as path from 'path';
import { PaperTranslator, applyTermGlossary } from './translator';
import { LlmError, DEFAULT_TRANSLATION_MODEL } from './llmClient';
import { NotesStorageManager, PaperMetadata } from './notesStorage';
import { buildAnnotatedPdf } from './pdfExport';
import { mergeArchivedParagraphs } from './pageArchive';
import { ZoteroClient, ZoteroLink, ZoteroDetectResult, toViewerAnnotations, ViewerAnnotation } from './zoteroClient';
import { FormulaModelClient } from './formulaModel';
import {
  recognizeSnipRegion,
  resolveVisionProviderConfig,
  parseDataUrlToLlmImage,
  type SnipRecognitionMode
} from './visionService';

/**
 * 段落内容指纹：FNV-1a + 长度。
 * 旧版用「正文前 28 个字母数字」做键，同页两段开头相同的段落会互相串译文，这里彻底修掉。
 */
function hashText(text: string): string {
  const s = (text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}-${s.length}`;
}

export class PdfDualReaderProvider implements vscode.CustomReadonlyEditorProvider {
  public static readonly viewType = 'academicReader.pdfEditor';

  private translator: PaperTranslator;
  private storageManager: NotesStorageManager;
  private currentActiveDocUri: vscode.Uri | undefined;
  private currentActivePaperData: PaperMetadata | undefined;
  /** 当前激活阅读窗口的 webview：命令面板触发导出时需要它生成文稿 */
  private currentActiveWebview: vscode.Webview | undefined;

  /**
   * 所有已打开的阅读器（document uri → 文档数据/webview）。
   *
   * 开启 retainContextWhenHidden 后，切换标签**不会**重新走 resolveCustomEditor；
   * 再从别的 PDF 阅读器切回来时，命令面板（导出笔记/精读稿）必须能找回这个窗口的
   * paperData 与 webview，否则会拿成另一篇论文的数据。
   */
  private readers = new Map<string, { uri: vscode.Uri; paperData: PaperMetadata; webview: vscode.Webview }>();

  /**
   * 纸张主题联动：进入「暗夜」纸张前用户正在用的 VS Code 主题。
   * 切回白纸/羊皮/竹青、或关闭阅读器时恢复它；未进入过暗夜时为 undefined。
   */
  private paperThemeBeforeDark: string | undefined;
  private paperThemeDarkActive = false;

  /**
   * 翻译请求合并队列。
   * 免费档 API Key 的瓶颈是「每分钟请求数(RPM)」——逐段翻译时一页 20 段就是 20 次请求，
   * 必然 429，而重试退避又让每次慢几秒，于是用户感觉"越翻越慢"。
   * 这里把短时间内到达的多个段落合成一次请求（协议不变，仍逐段回包）。
   */
  private translateQueue: {
    page: number;
    paraIndex: number;
    cacheKey: string;
    text: string;
    sentences: string[];
    /** 标题/摘要等已确认可翻的段落：跳过 looksNonProse 短路 */
    forceTranslate?: boolean;
    /** 重译/重新对齐：绕过 translator 的段落内存缓存 */
    force?: boolean;
    webview: vscode.Webview;
  }[] = [];
  private translateTimer: NodeJS.Timeout | null = null;
  private static readonly BATCH_SIZE = 4;
  private static readonly BATCH_WINDOW_MS = 120;
  /**
   * 翻译提示词版本，参与缓存键计算。
   * 提示词/校验规则一改，旧译文就不该再命中缓存——否则用户永远看不到改进
   * （改提示词却不改这个版本号 = 改进对已翻译过的论文完全无效）。
   */
  /**
   * 翻译提示词 / 段落类型语义的版本号，参与缓存键计算。
   *
   * 提示词、校验规则，或**"哪些段落该翻"的语义**一改，旧译文就不该再命中缓存 ——
   * 否则用户永远看不到改进（改了却不改版本号 = 对已翻译过的论文完全无效）。
   *
   * p4（1.6.3）：视觉回包编号兜底修复后，标题/作者块/图内文字终于能被正确分类；
   * 同时标题类段落开了"强制翻译"直通路。这两件事都会改变已有段落的**处理方式**，
   * 所以必须换版本号让旧译文失效重来（旧缓存里那些"译文=英文原文"的标题就在此列）。
   */
  private static readonly PROMPT_VERSION = 'p6-v2-m1-math-no-nonprose-skip';
  private snipRequests = new Map<string, AbortController>();

  /**
   * Zotero 只读客户端（本文件生命周期内共用一个：条目列表与探测结果都在它里面缓存，
   * 每次打开论文都新建会重复打本地接口）。
   */
  private readonly zotero = new ZoteroClient();
  /** 当前阅读窗口认领到的 Zotero 论文（用于把 Zotero 全文喂给 AI 问答的上下文） */
  private zoteroLink: ZoteroLink | null = null;

  /**
   * 本地公式识别器（Python 旁路进程）。
   *
   * 它是**懒启动**的：没启用、或者这一篇压根没有公式时，进程根本不会起来——
   * plus-S 常驻约 900MB，不能因为用户装了这个扩展就白占着。
   */
  private readonly formulaModel: FormulaModelClient;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.translator = new PaperTranslator((msg) => console.log(`[AcademicReader] ${msg}`));
    this.storageManager = new NotesStorageManager(context);
    this.formulaModel = new FormulaModelClient((msg) => console.log(`[AcademicReader] ${msg}`));
  }

  dispose(): void {
    this.formulaModel.dispose();
    // 关扩展/窗口时别把用户永久留在暗夜主题里
    void this.restorePaperTheme();
  }

  /**
   * 根据当前激活标签同步"当前活动阅读器"。
   *
   * retainContextWhenHidden=true 后，切回已打开的 PDF **不会**重新执行 resolveCustomEditor，
   * 所以 currentActiveDocUri/paperData 必须靠标签切换事件更新；否则同时开着两篇 PDF 时，
   * 命令面板导出会用成上一篇的数据。
   */
  private syncActiveReaderFromTabs(): void {
    const group = vscode.window.tabGroups.activeTabGroup;
    const input: any = group && group.activeTab && group.activeTab.input;
    if (!input || !(input instanceof vscode.TabInputCustom)) return;
    if (input.viewType !== PdfDualReaderProvider.viewType) return;
    const entry = this.readers.get(input.uri.toString());
    if (!entry) return;
    this.currentActiveDocUri = entry.uri;
    this.currentActivePaperData = entry.paperData;
    this.currentActiveWebview = entry.webview;
  }

  /**
   * 纸张主题 → VS Code 主题联动。
   *
   * 用户的阅读习惯：白纸/羊皮/竹青这三档是"正常阅读"，暗夜纸张才是夜读。
   * 所以只在**进入暗夜**时把窗口切到深色主题，并记住进入前的主题；
   * 切回任意浅色纸张（或关闭阅读器）时恢复原主题。
   *
   * 不做"浅色纸张强制切白"：用户可能本来就用深色 VS Code，强行切白会把整个窗口闪一下，
   * 而且离开论文后还得再改回来。恢复原主题才是"正常"。
   */
  private async applyPaperTheme(paperTheme: string): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('academicReader');
    if (!cfg.get<boolean>('followPaperTheme', true)) return;
    const workbench = vscode.workspace.getConfiguration('workbench');
    const current = workbench.get<string>('colorTheme', '') || '';

    if (paperTheme === 'dark') {
      /*
       * 用户本来就是深色主题（Monokai/Dark+…）时不要强行换成 Default Dark Modern：
       * 暗夜纸张只要求"窗口是深色"，没必要改掉他习惯的配色。
       */
      const activeKind = vscode.window.activeColorTheme.kind;
      const alreadyDark =
        activeKind === vscode.ColorThemeKind.Dark || activeKind === vscode.ColorThemeKind.HighContrast;
      if (alreadyDark) {
        if (!this.paperThemeDarkActive) {
          this.paperThemeDarkActive = true;
          // 重载窗口/重开阅读器后，内存里的原主题丢了；用 globalState 里持久化的值恢复
          this.paperThemeBeforeDark = this.context.globalState.get<string>('paperThemeBeforeDark');
        }
        return;
      }
      if (!this.paperThemeDarkActive) {
        this.paperThemeDarkActive = true;
        const saved = this.context.globalState.get<string>('paperThemeBeforeDark');
        this.paperThemeBeforeDark = saved || current || undefined;
        if (!saved && current) await this.context.globalState.update('paperThemeBeforeDark', current);
      }
      const wanted = this.pickColorTheme(cfg.get<string>('paperThemeDark', 'Default Dark Modern'), 'dark');
      if (wanted && current !== wanted) {
        await workbench.update('colorTheme', wanted, vscode.ConfigurationTarget.Global);
      }
      return;
    }

    // 浅色纸张：只有我们真的改过主题才恢复，避免无意义地重写 settings.json
    if (this.paperThemeDarkActive) await this.restorePaperTheme();
  }

  /** 恢复进入暗夜前的主题（幂等） */
  private async restorePaperTheme(): Promise<void> {
    if (!this.paperThemeDarkActive) return;
    const saved = this.context.globalState.get<string>('paperThemeBeforeDark');
    const restore = this.paperThemeBeforeDark || saved;
    this.paperThemeDarkActive = false;
    this.paperThemeBeforeDark = undefined;
    await this.context.globalState.update('paperThemeBeforeDark', undefined);
    if (!restore) return;
    const workbench = vscode.workspace.getConfiguration('workbench');
    if (workbench.get<string>('colorTheme', '') === restore) return;
    await workbench.update('colorTheme', restore, vscode.ConfigurationTarget.Global);
  }

  /**
   * 按名称找已安装的颜色主题；设置里填的主题名不存在（换机器/卸载主题）时，
   * 退回到内置的深色/浅色主题，避免 `workbench.colorTheme` 被写成一个空主题名。
   */
  private pickColorTheme(wanted: string, kind: 'dark' | 'light'): string | undefined {
    const themes: any[] = [];
    vscode.extensions.all.forEach(ext => {
      const list = ext.packageJSON && ext.packageJSON.contributes && ext.packageJSON.contributes.themes;
      if (Array.isArray(list)) themes.push(...list);
    });
    const byName = new Map(themes.map(t => [String(t.label || '').toLowerCase(), t]));
    const hit = wanted ? byName.get(String(wanted).toLowerCase()) : undefined;
    if (hit && hit.label) return String(hit.label);
    const fallback = themes.find(t => (kind === 'dark' ? t.uiTheme === 'vs-dark' : t.uiTheme === 'vs'));
    return fallback && fallback.label ? String(fallback.label) : undefined;
  }

  /**
   * 把本地 PDF 认领到 Zotero 条目（只读）。
   *
   * 这些事都**不能**让它挡住阅读器打开：探测超时 4 秒、任何异常都吞掉并只记日志。
   * 认领成功后会做两件有实效的事：
   *   ① 把 Zotero 的**逐页全文**注册进 translator 的页面索引 —— AI 问答能引用用户还没翻到的页
   *      （Zotero 已经索引全书，等于白送一份全文上下文）；
   *   ② 把结果发给 webview 显示一行"已认领 + 元数据"。
   * 页数不一致时**只发提示、不注册全文** —— 错位的上下文比没有上下文更坏。
   */
  private async linkZoteroPaper(
    webview: vscode.Webview,
    document: vscode.Uri,
    expectedPages?: number,
    withFullText = true,
    pdfPageHeights?: Record<number, number>
  ): Promise<void> {
    const enabled = vscode.workspace.getConfiguration('academicReader').get<boolean>('zoteroIntegration', true);
    if (!enabled) return;
    try {
      const fileSize = await vscode.workspace.fs.stat(document).then(s => s.size, () => undefined);
      const { link, detect } = await this.zotero.linkPdf(document.fsPath, { fileSize, expectedPages, withFullText });
      this.zoteroLink = link;
      if (link?.fullText && !link.fullText.pageCountMismatch) {
        for (let i = 0; i < link.fullText.pages.length; i++) {
          const text = (link.fullText.pages[i] || '').trim();
          if (!text) continue;
          this.translator.registerPageText(i + 1, [{ type: 'body', text }]);
        }
        console.log(
          `[AcademicReader] Zotero 已认领《${link.meta.title}》，注册 ${link.fullText.pages.length} 页全文作为问答上下文`
        );
      } else if (link) {
        console.log('[AcademicReader] Zotero 认领成功，但没有可用的逐页全文（未索引或页数不一致）');
      }

      /*
       * 批注转换需要**每页的 PDF 高度**（Zotero 的 rects 是左下原点，要翻 y）。
       * 页高只有 webview 侧的 pdf.js 给得出来，所以第一趟（webviewReady，没有页高）不转换，
       * 等 pdfOpened 那一趟带着 pageHeights 回来再转 —— 没有页高就宁可不画。
       */
      const viewerAnnotations: ViewerAnnotation[] =
        link && pdfPageHeights && Object.keys(pdfPageHeights).length > 0
          ? toViewerAnnotations(link.annotations, pdfPageHeights, link.attachmentKey)
          : [];
      if (link && link.annotations.length > 0 && viewerAnnotations.length === 0) {
        console.log(
          `[AcademicReader] Zotero 有 ${link.annotations.length} 条批注，但这一趟拿不到页高（或坐标不可用），暂不导入`
        );
      }

      webview.postMessage({
        type: 'zoteroData',
        link: link
          ? {
              attachmentKey: link.attachmentKey,
              parentKey: link.parentKey,
              matchedBy: link.matchedBy,
              fileName: link.fileName,
              meta: link.meta,
              annotationCount: link.annotations.length,
              importedAnnotations: viewerAnnotations.length,
              annotations: viewerAnnotations,
              fullTextPages: link.fullText ? link.fullText.pages.length : 0,
              pageCountMismatch: link.fullText ? link.fullText.pageCountMismatch : false
            }
          : null,
        detect
      });
    } catch (err: any) {
      console.warn('[AcademicReader] Zotero 认领失败（不影响阅读）:', err?.message);
      webview.postMessage({
        type: 'zoteroData',
        link: null,
        detect: { available: false, reason: 'error', message: String(err?.message || err), prefsPath: null, baseUrl: '' } as ZoteroDetectResult
      });
    }
  }

  public static register(context: vscode.ExtensionContext): {
    provider: PdfDualReaderProvider;
    disposable: vscode.Disposable;
  } {
    const provider = new PdfDualReaderProvider(context);
    /*
     * 【切到别的文件再切回来不要重新加载】——用户反馈："每次从阅读器切到其他文件再回来
     * 就要重新加载一下"。旧配置 retainContextWhenHidden=false，VS Code 会把 webview 销毁，
     * 切回来时重新 resolveCustomEditor + 重新下载/解析 PDF，页码和滚动位置也丢。
     * 打开后保留 webview 上下文，切回即恢复原状；代价是每个打开过的阅读器常驻内存，
     * 所以留了 academicReader.retainPdfContext 开关（默认 true）。
     */
    const retainPdfContext = vscode.workspace
      .getConfiguration('academicReader')
      .get<boolean>('retainPdfContext', true);
    const disposable = vscode.window.registerCustomEditorProvider(
      PdfDualReaderProvider.viewType,
      provider,
      {
        webviewOptions: {
          retainContextWhenHidden: retainPdfContext,
          enableFindWidget: true
        },
        supportsMultipleEditorsPerDocument: false
      }
    );
    // 切换标签/打开另一篇 PDF 时，同步"当前活动阅读器"（命令面板导出用）
    context.subscriptions.push(
      vscode.window.tabGroups.onDidChangeTabs(() => provider.syncActiveReaderFromTabs())
    );
    return { provider, disposable };
  }

  public async openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): Promise<vscode.CustomDocument> {
    return { uri, dispose: () => {} };
  }

  public async resolveCustomEditor(
    document: vscode.CustomDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    this.currentActiveDocUri = document.uri;
    // 每个阅读窗口的 Zotero 认领从零开始：换论文时必须清掉上一篇的引用，
    // 否则"这篇没认领成功"时会残留上一篇的全文上下文（AI 会拿 A 论文的原文回答 B 论文的问题）。
    this.zoteroLink = null;
    // 记住当前 webview：命令面板的「导出笔记」也要能触达它（精读稿由 webview 侧生成，
    // 因为只有它手里有段落切分、句级译文和 AI 答疑上下文）
    this.currentActiveWebview = webviewPanel.webview;
    /*
     * 设置面板里直接改字号时也要立刻生效（不必重开论文）：
     * webview 侧改字号会写回这个设置，宿主这里再把它推回去 —— 属于"设置 ↔ 界面"双向同步。
     * 只监听这一个键，回调里判一下没变就不发消息（避免自己写自己读的抖动）。
     */
    let lastPushedTransFont = NaN;
    const configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('academicReader.translationFontSize')) return;
      const px = vscode.workspace.getConfiguration('academicReader').get<number>('translationFontSize', 13.5);
      if (Math.abs(Number(px) - lastPushedTransFont) < 0.001) return;
      lastPushedTransFont = Number(px);
      void webviewPanel.webview.postMessage({ type: 'transFontSizeChanged', px: Number(px) });
    });
    webviewPanel.onDidDispose(() => {
      configSub.dispose();
      if (this.currentActiveWebview === webviewPanel.webview) {
        this.currentActiveWebview = undefined;
      }
      this.readers.delete(document.uri.toString());
      // 关掉阅读器：把进入暗夜纸张前的 VS Code 主题恢复回来
      void this.restorePaperTheme();
    });

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(path.join(this.context.extensionPath, 'media')),
        vscode.Uri.file(path.dirname(document.uri.fsPath))
      ]
    };

    // 加载已有的批注和翻译数据
    const paperData = await this.storageManager.loadPaperData(document.uri);
    this.currentActivePaperData = paperData;
    this.readers.set(document.uri.toString(), {
      uri: document.uri,
      paperData,
      webview: webviewPanel.webview
    });

    /**
     * 一次性清理历史遗留的"假译文"。
     *
     * 1.3.0 及以前的 looksNonProse() 会把"以冒号/逗号结尾的正文片段"误判成图表标签，
     * 于是把**原文本身**当译文写进缓存（alignment 里留着"已原样保留（未调用翻译接口）"）。
     * 判据修好之后，这些旧条目仍会按内容指纹命中缓存 —— 用户会一直看到"这段没翻译"，
     * 除非手动逐页重译。所以每次打开论文时做一次**定向**清理：
     * 只有"note 写着原样保留"且"内容确实像在叙述"的条目才删；
     * 真正的标题/机构/图注/公式残渣一个字都不动。幂等，不写盘也没关系（下次再算一遍）。
     */
    try {
      const pruned = this.translator.pruneStaleNonProseCache(paperData as any);
      let cleanedArchive = false;
      if (paperData.pageArchive && typeof paperData.pageArchive === 'object') {
        for (const [k, paras] of Object.entries(paperData.pageArchive)) {
          if (Array.isArray(paras)) {
            const hasCorrupt = paras.some(
              (p: any) =>
                p &&
                p.type === 'formula' &&
                typeof p.cleanText === 'string' &&
                p.cleanText.length > 250 &&
                /\(\d+\)[\s\S]*\(\d+\)/.test(p.cleanText)
            );
            if (hasCorrupt) {
              delete paperData.pageArchive[k];
              cleanedArchive = true;
            }
          }
        }
      }
      if (pruned > 0 || cleanedArchive) {
        console.log(`[AcademicReader] 自动自愈历史缓存: 移除了 ${pruned} 条失效译文与失效公式段落`);
        await this.storageManager.savePaperData(document.uri, paperData);
      }
    } catch (err: any) {
      console.warn('[AcademicReader] 清理历史假译文失败（不影响阅读）:', err?.message);
    }

    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview, document.uri);

    // 处理来自 Webview 的交互消息
    webviewPanel.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case 'paperThemeChanged': {
          // 纸张底色切换（default/sepia/green/dark）：按需联动 VS Code 颜色主题
          try {
            await this.applyPaperTheme(String(message.theme || 'default'));
          } catch (err: any) {
            console.warn('[AcademicReader] 切换 VS Code 主题失败（不影响阅读）:', err?.message);
          }
          break;
        }

        /**
         * 译文卡片字号：webview 里 Ctrl+滚轮 / Ctrl+Alt+= / A−A+ 调完之后写回设置。
         *
         * 【为什么写用户设置而不是每篇论文各存一份】字号是**读者视力/屏幕**层面的偏好，
         * 读第二篇论文时不该再调一遍。写 Global 目标（不是 workspace），换工作区也保持。
         * 失败只记日志：改字号不影响阅读，绝不弹错误。
         */
        case 'saveTransFontSize': {
          const px = Number(message.px);
          if (Number.isFinite(px) && px >= 11 && px <= 24) {
            try {
              const cfg = vscode.workspace.getConfiguration('academicReader');
              if (Math.abs(Number(cfg.get<number>('translationFontSize', 13.5)) - px) > 0.001) {
                await cfg.update('translationFontSize', Math.round(px * 10) / 10, vscode.ConfigurationTarget.Global);
              }
            } catch (err: any) {
              console.warn('[AcademicReader] 保存译文卡片字号失败:', err?.message);
            }
          }
          break;
        }

        case 'webviewReady': {          try {
            const fileData = await vscode.workspace.fs.readFile(document.uri);
            webviewPanel.webview.postMessage({
              type: 'initPdfData',
              data: Array.from(fileData),
              fileName: path.basename(document.uri.fsPath),
              paperData: paperData,
              // 版面分割引擎：**按用户配置走**。此前这里把 visionSurgery / visionModel 写死成
              // false / ''，于是用户设了 segmentationEngine=vision 也没用——视觉请求带着空模型名
              // 退回文本模型，必然失败，整页又回到本地启发式切分（实测 Xu 2020 第 4 页：
              // 式(5) 与后面的 "where L is ..." 被并成一段，正文里 20 处行内公式重排成符号汤）。
              segmentationEngine: vscode.workspace
                .getConfiguration('academicReader')
                .get<string>('segmentationEngine', 'local'),
              visionSurgery: vscode.workspace
                .getConfiguration('academicReader')
                .get<boolean>('visionSurgery', true),
              visionModel: vscode.workspace
                .getConfiguration('academicReader')
                .get<string>('visionModel', ''),
              // 公式卡片直接显示页面裁图（默认关：视觉模型能给出规范 LaTeX 时，KaTeX 更好；
              // 它只在"拿不到可用 LaTeX"时当兜底）
              formulaAsImage: vscode.workspace
                .getConfiguration('academicReader')
                .get<boolean>('formulaAsImage', false),
              // 本地公式识别器：开启后，公式裁图会额外送本机模型转 LaTeX，
              // 供精读稿导出 / 问 AI / 公式索引使用（界面上行间公式仍是裁图，最保真）
              formulaModel: vscode.workspace
                .getConfiguration('academicReader')
                .get<boolean>('formulaModel.enabled', false),
              formulaModelName: vscode.workspace
                .getConfiguration('academicReader')
                .get<string>('formulaModel.model', 'PP-FormulaNet_plus-S'),
              // 译文卡片字号：webview 侧 Ctrl+滚轮 / Ctrl+Alt+= / A−A+ 改完之后写回这个设置，
              // 重开论文/重启窗口都保持
              transFontSize: vscode.workspace
                .getConfiguration('academicReader')
                .get<number>('translationFontSize', 13.5),
              // 图表 AI 自动解读开关 & 视觉精准定位开关 & 模型就绪状态
              autoExplainCharts: vscode.workspace
                .getConfiguration('academicReader')
                .get<boolean>('autoExplainCharts', true),
              visionChartLocate: vscode.workspace
                .getConfiguration('academicReader')
                .get<boolean>('visionChartLocate', true),
              visionConfigured: resolveVisionProviderConfig().isConfigured,
              llmConfigured:
                Boolean((vscode.workspace.getConfiguration('academicReader').get<string>('apiKey', '') || '').trim()) ||
                resolveVisionProviderConfig().isConfigured
            });
            // Zotero 认领是"锦上添花"，绝不 await 在这个分支里：
            // 本地接口探测最长 4 秒，放在这里会让首屏白屏 4 秒。
            // 这一趟**只取元数据、不取全文**：此时还不知道 PDF 真实页数，
            // 没有页数就没法校验 Zotero 全文有没有错位，取了也可能白取。
            // 真正的全文注册在 pdfOpened 那一趟（带着真实页数）。
            void this.linkZoteroPaper(webviewPanel.webview, document.uri, undefined, false);
          } catch (err: any) {
            vscode.window.showErrorMessage(`加载 PDF 失败: ${err.message}`);
          }
          break;
        }

        /**
         * webview 加载完 PDF 后会把真实页数报上来。
         * 为什么要它：Zotero 全文按页存，只有拿真实页数比才能发现"只索引了前 N 页"，
         * 否则按页码取上下文会**静默错位**。宿主侧不去自己解析 PDF（多一份解析器就多一处不一致）。
         */
        case 'pdfOpened': {
          const pages = Number(message.pageCount) || 0;
          // pageHeights 由 webview 从 pdf.js 的 viewport 里取（键是 1 基页码）。
          // 没有它就无法把 Zotero 的批注坐标从"左下原点"翻成"左上原点"，所以这一趟才做批注导入。
          const heights: Record<number, number> = {};
          if (message.pageHeights && typeof message.pageHeights === 'object') {
            for (const [k, v] of Object.entries(message.pageHeights as Record<string, unknown>)) {
              const page = Number(k);
              const h = Number(v);
              if (Number.isFinite(page) && page > 0 && Number.isFinite(h) && h > 0) heights[page] = h;
            }
          }
          void this.linkZoteroPaper(
            webviewPanel.webview,
            document.uri,
            pages > 0 ? pages : undefined,
            true,
            heights
          );
          break;
        }

        case 'requestPageStructure': {
          const { page, rawText } = message;
          try {
            console.log(`[AcademicReader] Requesting LLM page ${page} structure parsing...`);
            const paragraphs = await this.translator.parseAndTranslatePage(rawText, page);
            console.log(`[AcademicReader] LLM page ${page} structure parsing succeeded with ${paragraphs.length} paragraphs.`);
            paragraphs.forEach((p, idx) => {
              const sig = hashText(p.original || '');
              if (sig) paperData.translations[`${page}_${sig}`] = p.translation;
            });
            await this.storageManager.savePaperData(document.uri, paperData);

            webviewPanel.webview.postMessage({
              type: 'pageStructureResult',
              page,
              paragraphs
            });
          } catch (err: any) {
            console.warn(`[AcademicReader] LLM page ${page} structure parsing failed:`, err.message);
            webviewPanel.webview.postMessage({
              type: 'pageStructureError',
              page,
              message: err.message
            });
          }
          break;
        }

        case 'requestPageVisionStructure': {
          const { page, rawText, imageBase64 } = message;
          try {
            console.log(`[AcademicReader] Requesting LLM Vision structure parsing for page ${page}...`);
            const paragraphs = await this.translator.parseAndTranslatePageVision(imageBase64, rawText, page);
            console.log(`[AcademicReader] LLM Vision page ${page} returned ${paragraphs.length} paragraphs.`);
            paragraphs.forEach((p, idx) => {
              if (p.translation) {
                const sig = (p.original || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 28);
                if (sig) paperData.translations[`${page}_${sig}`] = p.translation;
                paperData.translations[`${page}_${idx}`] = p.translation;
              }
            });
            await this.storageManager.savePaperData(document.uri, paperData);

            webviewPanel.webview.postMessage({
              type: 'pageVisionStructureResult',
              page,
              paragraphs
            });
          } catch (err: any) {
            console.warn(`[AcademicReader] LLM Vision structure parsing failed:`, err.message);
            webviewPanel.webview.postMessage({
              type: 'pageVisionStructureError',
              page,
              message: err.message
            });
          }
          break;
        }

        case 'requestVisualLocate': {
          const { page, paraId, text, imageBase64 } = message;
          try {
            const boxes = await this.translator.locateParagraphVisual(imageBase64, text, page);
            webviewPanel.webview.postMessage({
              type: 'visualLocateResult',
              page,
              paraId,
              boxes
            });
          } catch (err: any) {
            console.warn(`[AcademicReader] locateParagraphVisual failed:`, err.message);
            webviewPanel.webview.postMessage({
              type: 'visualLocateError',
              page,
              paraId,
              message: err.message
            });
          }
          break;
        }

        case 'requestTranslate': {
          const { page, paraIndex, cacheKey, text, sentences, forceTranslate, force } = message;
          this.enqueueTranslate(webviewPanel.webview, document.uri, paperData, {
            page,
            paraIndex,
            cacheKey: cacheKey || `${page}_${hashText(text || '')}`,
            text: text || '',
            sentences: sentences || [],
            // 标题/摘要/章节标题即使很短也必须翻 —— 否则会被"非叙述内容原样保留"短路成英文
            forceTranslate: forceTranslate === true,
            // 「重译 / 重新尝试逐句对齐」必须绕过宿主内存缓存
            force: force === true
          });
          break;
        }

        case 'requestTranslateSelection': {
          const { text } = message;
          try {
            const translated = await this.translator.translateText(text);
            webviewPanel.webview.postMessage({
              type: 'selectionTranslateResult',
              text,
              translated
            });
          } catch (err: any) {
            webviewPanel.webview.postMessage({
              type: 'selectionTranslateResult',
              text,
              translated: '',
              errorText: this.describeError(err),
              isError: true
            });
          }
          break;
        }

        /**
         * 视觉版面判断结果落盘：同一页只花一次钱。
         * （visionModel 变了或页面内容变了才会重新请求，判断逻辑在 webview 侧。）
         */
        case 'syncVisionStructure': {
          if (message.page && message.structure) {
            const anyData = paperData as any;
            anyData.visionStructure = anyData.visionStructure || {};
            anyData.visionStructure[String(message.page)] = message.structure;
            try {
              await this.storageManager.savePaperData(document.uri, paperData);
            } catch (err: any) {
              console.warn('[AcademicReader] 保存视觉结构失败:', err?.message);
            }
          }
          break;
        }

        /**
         * 视觉版面判断：webview 把当前页渲成图，连同本地分段编号一起发来，
         * 由支持图片的模型判断「每段是什么类型、阅读顺序、该合该拆」。
         * 坐标不经过视觉模型 —— 划线高亮仍用本地文本层，见 segmentPageWithVision 的注释。
         */
        case 'requestVisionSegmentation': {
          /*
           * 【这里曾经是个桩】"视觉重排已停用，直接返回本地分段，不发起大模型调用"。
           * 于是用户把 segmentationEngine 设成 vision、visionModel 填成 deepseek-flash，
           * 每页都只是把本地的分段原样回传（action 恒为 keep）——看起来"开了视觉"，
           * 实际一次模型都没调过，分段错误照旧（实测 Xu 2020 第 4 页式(5) 与正文并成一段）。
           */
          const { page, imageBase64, mimeType, segments } = message;
          try {
            const result = await this.translator.segmentPageWithVision({
              imageBase64,
              mimeType,
              pageNum: page,
              segments: Array.isArray(segments) ? segments : []
            });
            webviewPanel.webview.postMessage({ type: 'visionSegmentationResult', page, result });
            vscode.window.setStatusBarMessage(
              `$(eye) 视觉分割：第 ${page} 页 ${result.segments.length} 段 · ${result.model} · ${(result.totalMs / 1000).toFixed(1)}s`,
              4000
            );
          } catch (err: any) {
            const errorText = this.describeError(err);
            console.warn('[AcademicReader] 视觉分割失败:', errorText);
            webviewPanel.webview.postMessage({ type: 'visionSegmentationError', page, errorText });
          }
          break;
        }

        // 让 AI 问答能拿到全文上下文：webview 每解析完一页就同步一次
        case 'syncPageText': {
          this.translator.registerPageText(message.page, message.paragraphs || []);
          break;
        }

        /**
         * 本地公式识别：webview 把**已经裁好的**公式图发来，交给 Python 旁路进程转 LaTeX。
         *
         * 边界刻意划在"图 → 文本"：**找框与裁图全部在前端**，因为只有那里有 PDF 文本层
         * （字体名 + 逐 item 的精确坐标）。让模型自己找框就是实测里"框歪 → 编造"的来源，
         * 所以这一层不接受任何"整页图，你自己找公式"的请求。
         */
        case 'requestFormulaRecognize': {
          const requestId = message.requestId;
          const rawItems = Array.isArray(message.items) ? message.items : [];
          if (rawItems.length === 0) {
            webviewPanel.webview.postMessage({ type: 'formulaRecognizeResult', requestId, results: [] });
            break;
          }
          const results = await this.formulaModel.recognizeBatch(
            rawItems.map((it: any) => ({
              key: String(it && it.key ? it.key : ''),
              imageBase64: String(it && it.imageBase64 ? it.imageBase64 : ''),
              mime: String((it && it.mime) || 'image/png')
            }))
          );
          webviewPanel.webview.postMessage({ type: 'formulaRecognizeResult', requestId, results });
          const ok = results.filter(r => r.latex).length;
          const avg = ok > 0 ? Math.round(results.filter(r => r.latex).reduce((a, b) => a + (b.ms || 0), 0) / ok) : 0;
          const firstErr = results.find(r => r.error)?.error;
          vscode.window.setStatusBarMessage(
            ok > 0
              ? `$(symbol-operator) 本地公式识别 ${ok}/${results.length} 条 · ${avg}ms/条`
              : `$(warning) 本地公式识别失败：${firstErr || '无结果'}`,
            4000
          );
          break;
        }

        /** 状态查询：设置页/状态栏想知道"进程起来了没、用的哪个模型、平均多快" */
        case 'requestFormulaModelStatus': {
          webviewPanel.webview.postMessage({
            type: 'formulaModelStatus',
            requestId: message.requestId,
            status: this.formulaModel.getStatus()
          });
          break;
        }

        // 流式 AI 问答：先 start，再若干 delta，最后 done / error（支持多模态带图提问！）
        case 'requestAiQuestion': {
          const { requestId, question, selectedText, contextText, page, history, answerStyle, fullText, focusMath, images } = message;
          const aiAnswerStyle =
            answerStyle || vscode.workspace.getConfiguration('academicReader').get<string>('aiAnswerStyle', 'standard');
          const parsedImages = Array.isArray(images)
            ? images
                .map((im: any) =>
                  typeof im === 'string'
                    ? parseDataUrlToLlmImage(im)
                    : im && typeof im.base64 === 'string'
                    ? { mimeType: im.mimeType || 'image/png', base64: im.base64 }
                    : null
                )
                .filter((im): im is { mimeType: string; base64: string } => Boolean(im && im.base64))
            : undefined;
          try {
            webviewPanel.webview.postMessage({ type: 'aiQuestionStart', requestId });
            const result = await this.translator.streamAcademicAnswer(
              {
                requestId,
                question,
                selectedText,
                contextParagraph: contextText,
                page,
                noteType: message.noteType,
                history: Array.isArray(history) ? history : [],
                answerStyle: aiAnswerStyle,
                focusMath: typeof focusMath === 'string' ? focusMath : '',
                fullText: typeof fullText === 'string' ? fullText : '',
                images: parsedImages && parsedImages.length > 0 ? parsedImages : undefined
              },
              (chunk) => {
                webviewPanel.webview.postMessage({ type: 'aiQuestionDelta', requestId, chunk });
              }
            );
            webviewPanel.webview.postMessage({
              type: 'aiQuestionDone',
              requestId,
              answer: result.answer,
              model: result.model,
              ttftMs: result.ttftMs,
              totalMs: result.totalMs,
              note: result.note,
              success: true
            });
          } catch (err: any) {
            webviewPanel.webview.postMessage({
              type: 'aiQuestionError',
              requestId,
              kind: err && err.kind ? err.kind : 'unknown',
              errorText: this.describeError(err),
              success: false
            });
          }
          break;
        }

        case 'cancelAiQuestion': {
          this.translator.cancelAiRequest(message.requestId);
          break;
        }

        // 流式 AI 图表/表格解读（替代右侧鸡肋的 Excel 表格与干瘪图注直译）
        case 'requestChartExplain': {
          const {
            requestId,
            page,
            paraIndex,
            cacheKey,
            kind,
            label,
            captionText,
            tableMarkdown,
            figureLabels,
            pageContext,
            fullText,
            imageDataUrl,
            force
          } = message;
          const key = String(cacheKey || '');
          const existing = !force && key && paperData.chartExplanations ? paperData.chartExplanations[key] : undefined;
          if (existing && existing.text && existing.text.trim()) {
            webviewPanel.webview.postMessage({
              type: 'chartExplainDone',
              requestId,
              page,
              paraIndex,
              cacheKey: key,
              explanation: existing.text,
              model: existing.model || '',
              usedVision: Boolean(existing.usedVision),
              fromCache: true
            });
            break;
          }
          try {
            const result = await this.translator.streamChartExplanation(
              {
                requestId: String(requestId || ''),
                kind: kind === 'table' ? 'table' : 'figure',
                label: String(label || ''),
                captionText: typeof captionText === 'string' ? captionText : '',
                tableMarkdown: typeof tableMarkdown === 'string' ? tableMarkdown : '',
                figureLabels: Array.isArray(figureLabels) ? figureLabels : [],
                pageContext: typeof pageContext === 'string' ? pageContext : '',
                fullText: typeof fullText === 'string' ? fullText : '',
                page: Number(page) || undefined,
                imageDataUrl: typeof imageDataUrl === 'string' ? imageDataUrl : ''
              },
              (chunk) => {
                webviewPanel.webview.postMessage({
                  type: 'chartExplainDelta',
                  requestId,
                  page,
                  paraIndex,
                  cacheKey: key,
                  chunk
                });
              },
              (meta) => {
                webviewPanel.webview.postMessage({
                  type: 'chartExplainStart',
                  requestId,
                  page,
                  paraIndex,
                  cacheKey: key,
                  usedVision: meta.usedVision,
                  model: meta.model
                });
              }
            );
            if (key) {
              paperData.chartExplanations = paperData.chartExplanations || {};
              paperData.chartExplanations[key] = {
                text: result.explanation,
                model: result.model,
                usedVision: result.usedVision,
                at: Date.now()
              };
              try {
                await this.storageManager.savePaperData(document.uri, paperData);
              } catch (saveErr: any) {
                console.warn('[AcademicReader] 保存图表解读缓存失败:', saveErr?.message);
              }
            }
            webviewPanel.webview.postMessage({
              type: 'chartExplainDone',
              requestId,
              page,
              paraIndex,
              cacheKey: key,
              explanation: result.explanation,
              model: result.model,
              usedVision: result.usedVision,
              ttftMs: result.ttftMs,
              totalMs: result.totalMs
            });
          } catch (err: any) {
            if (err && err.kind === 'aborted') break;
            const errKind = err && err.kind ? String(err.kind) : 'unknown';
            webviewPanel.webview.postMessage({
              type: 'chartExplainError',
              requestId,
              page,
              paraIndex,
              cacheKey: key,
              kind: errKind,
              needsConfig: errKind === 'no-key',
              errorText: this.describeError(err)
            });
          }
          break;
        }

        case 'cancelChartExplain': {
          this.translator.cancelChartExplain(String(message.requestId || ''));
          break;
        }

        // 视觉模型精准定位整页图表/表格区域（0..1000 标尺坐标对齐 + 按页落盘缓存）
        case 'requestVisionChartLocate': {
          const { requestId, page, imageDataUrl, hintLabels, force } = message;
          const pageKey = String(Number(page) || 0);
          const cached =
            !force && pageKey !== '0' && paperData.visionCharts && paperData.visionCharts[pageKey]
              ? paperData.visionCharts[pageKey]
              : undefined;
          if (cached && Array.isArray(cached.charts)) {
            webviewPanel.webview.postMessage({
              type: 'visionChartLocateResult',
              requestId,
              page,
              charts: cached.charts,
              model: cached.model || '',
              fromCache: true
            });
            break;
          }
          try {
            const result = await this.translator.locatePageCharts({
              requestId: String(requestId || ''),
              page: Number(page) || 1,
              imageDataUrl: String(imageDataUrl || ''),
              hintLabels: Array.isArray(hintLabels) ? hintLabels : []
            });
            if (pageKey !== '0') {
              paperData.visionCharts = paperData.visionCharts || {};
              paperData.visionCharts[pageKey] = {
                charts: result.charts,
                model: result.model,
                at: Date.now()
              };
              try {
                await this.storageManager.savePaperData(document.uri, paperData);
              } catch (saveErr: any) {
                console.warn('[AcademicReader] 保存视觉图表定位缓存失败:', saveErr?.message);
              }
            }
            webviewPanel.webview.postMessage({
              type: 'visionChartLocateResult',
              requestId,
              page,
              charts: result.charts,
              model: result.model,
              totalMs: result.totalMs
            });
          } catch (err: any) {
            if (err && err.kind === 'aborted') break;
            webviewPanel.webview.postMessage({
              type: 'visionChartLocateError',
              requestId,
              page,
              errorText: this.describeError(err)
            });
          }
          break;
        }

        case 'cancelVisionChartLocate': {
          this.translator.cancelChartLocate(String(message.requestId || ''));
          break;
        }

        // 框选区域 / 公式卡片多模态视觉识别（公式转 LaTeX / 区域视觉翻译 / 截图讲解）
        case 'requestSnipRecognition': {
          const { requestId, mode, imageDataUrl, localHintLatex, localHintText, page, paraIndex } = message;
          const ctrl = new AbortController();
          if (requestId) this.snipRequests.set(String(requestId), ctrl);
          try {
            const vcfg = resolveVisionProviderConfig();
            if (!vcfg.isConfigured) {
              webviewPanel.webview.postMessage({
                type: 'snipRecognitionError',
                requestId,
                mode,
                page,
                paraIndex,
                needsVisionConfig: true,
                errorText: vcfg.reason || '未配置支持图片输入的视觉模型。可点击「配置视觉引擎」单独配置 Qwen-VL / Gemini / GPT-4o。'
              });
              break;
            }
            const recMode: SnipRecognitionMode =
              mode === 'translate' || mode === 'explain' ? mode : 'latex';
            const res = await recognizeSnipRegion({
              mode: recMode,
              imageDataUrl: String(imageDataUrl || ''),
              localHintLatex: typeof localHintLatex === 'string' ? localHintLatex : undefined,
              localHintText: typeof localHintText === 'string' ? localHintText : undefined,
              signal: ctrl.signal,
              onDelta: recMode !== 'latex'
                ? (chunk) => {
                    webviewPanel.webview.postMessage({
                      type: 'snipRecognitionDelta',
                      requestId,
                      mode: recMode,
                      chunk
                    });
                  }
                : undefined
            });
            webviewPanel.webview.postMessage({
              type: 'snipRecognitionResult',
              requestId,
              mode: recMode,
              page,
              paraIndex,
              text: res.text,
              latex: res.latex,
              model: res.model
            });
          } catch (err: any) {
            webviewPanel.webview.postMessage({
              type: 'snipRecognitionError',
              requestId,
              mode,
              page,
              paraIndex,
              needsVisionConfig: !resolveVisionProviderConfig().isConfigured,
              errorText: this.describeError(err)
            });
          } finally {
            if (requestId) this.snipRequests.delete(String(requestId));
          }
          break;
        }

        case 'cancelSnipRecognition': {
          const ctrl = this.snipRequests.get(String(message.requestId || ''));
          if (ctrl) {
            ctrl.abort();
            this.snipRequests.delete(String(message.requestId || ''));
          }
          break;
        }

        case 'openVisionSettings': {
          await vscode.commands.executeCommand('academicReader.configureVision');
          break;
        }

        case 'requestModelInfo': {
          const cfg = vscode.workspace.getConfiguration('academicReader');
          const service = cfg.get<string>('translationService', 'openai-compatible');
          const isOpenAI = service === 'openai-compatible';
          const configuredModel = (cfg.get<string>('modelName', 'deepseek-chat') || 'deepseek-chat').trim();
          const apiKey = (cfg.get<string>('apiKey', '') || '').trim();
          const hasKey = isOpenAI ? !!apiKey : true;
          const vcfg = resolveVisionProviderConfig();
          webviewPanel.webview.postMessage({
            type: 'modelInfo',
            service,
            isOpenAI,
            configuredModel,
            configuredAiModel: cfg.get<string>('aiModel', ''),
            answerStyle: cfg.get<string>('aiAnswerStyle', 'standard'),
            segmentationEngine: cfg.get<string>('segmentationEngine', 'local'),
            visionSurgery: cfg.get<boolean>('visionSurgery', true),
            visionModel: cfg.get<string>('visionModel', ''),
            visionConfigured: vcfg.isConfigured,
            visionModelResolved: vcfg.model,
            visionReason: vcfg.reason || '',
            autoExplainCharts: cfg.get<boolean>('autoExplainCharts', true),
            visionChartLocate: cfg.get<boolean>('visionChartLocate', true),
            llmConfigured: Boolean(apiKey) || vcfg.isConfigured,
            engineTag: this.engineTag(),
            available: [configuredModel],
            listError: '',
            extensionVersion: (this.context?.extension?.packageJSON?.version as string) || '',
            hasKey
          });
          break;
        }

        case 'setAnswerStyle': {
          // 弹窗里一键切换回答风格 → 写回用户设置，重载或换论文后依然生效
          // 'reviewer'（审稿）是旧档位名，写回时统一成 'expert'（专家），免得设置里留着一个不存在的档位
          const raw = message.style === 'reviewer' ? 'expert' : message.style;
          const style = ['concise', 'standard', 'expert'].includes(raw) ? raw : 'standard';
          await vscode.workspace
            .getConfiguration('academicReader')
            .update('aiAnswerStyle', style, vscode.ConfigurationTarget.Global);
          break;
        }

        case 'openModelPicker': {
          await vscode.commands.executeCommand('academicReader.pickModel');
          break;
        }

        case 'saveAnnotations': {
          paperData.annotations = message.annotations || [];
          await this.storageManager.savePaperData(document.uri, paperData);
          break;
        }

        /**
         * AI 答疑记录落盘。
         * webview 每完成一次回答就发一条；以前问答只活在 webview 内存里，关窗即失。
         */
        case 'recordAiQa': {
          if (message.item && message.item.answer) {
            await this.storageManager.appendAiQa(document.uri, paperData, message.item);
          }
          break;
        }

        /**
         * 导出「全文双语精读稿」。
         * 文稿由 webview 侧生成（只有它手里有段落切分、句级译文与答疑上下文），
         * 宿主只负责问路径、写文件、打开。按钮与命令面板走的是同一条路。
         */
        case 'exportMarkdown': {
          // 兼容：旧版 webview 的按钮发的是这个消息，仍然走 Markdown 文稿
          this.requestReadingDoc(webviewPanel.webview);
          break;
        }

        /** 「导出笔记」按钮：让用户挑 Markdown 精读稿 还是 高光批注 PDF */
        case 'exportNotes': {
          await this.showExportMenu(webviewPanel.webview);
          break;
        }

        /** 命令面板触发的 PDF 导出 */
        case 'exportPdf': {
          await this.exportAnnotatedPdf();
          break;
        }

        case 'saveReadingDoc': {
          if (message.errorText) {
            vscode.window.showErrorMessage(`生成精读稿失败：${message.errorText}`);
            break;
          }
          await this.saveReadingDoc(document.uri, String(message.markdown || ''), message.suggestedName);
          break;
        }

        /**
         * 段落快照落盘（webview 每解析完一页发一次）。
         * 有了它，下次打开插件直接导出精读稿也仍然是"整篇"，而不是只剩最后一页。
         */
        case 'syncPageArchive': {
          if (message.page && Array.isArray(message.paragraphs) && message.paragraphs.length > 0) {
            paperData.pageArchive = paperData.pageArchive || {};
            const key = String(message.page);
            // 合并而不是覆盖：重开插件重读同一页时，新快照可能还没回填译文，
            // 直接替换会把之前存好的译文抹掉（导出 PDF 就只剩"（本段尚未翻译）"）。
            paperData.pageArchive[key] = mergeArchivedParagraphs(paperData.pageArchive[key], message.paragraphs);
            try {
              await this.storageManager.savePaperData(document.uri, paperData);
            } catch (err: any) {
              console.warn('[AcademicReader] 保存段落快照失败:', err?.message);
            }
          }
          break;
        }

        case 'configureGeminiKey': {
          await vscode.commands.executeCommand('academicReader.openSettings');
          break;
        }

        case 'openSettings': {
          await vscode.commands.executeCommand('academicReader.openSettings');
          break;
        }

        case 'showInfo': {
          // 不再用 VS Code 原生通知：它不会自动消失，用户必须手动点叉，
          // 而加高亮/加批注这类高频操作会迅速堆一串通知。
          // 改为在 webview 内自绘提示条（见 viewer.js 的 showReaderToast）。
          webviewPanel.webview.postMessage({ type: 'showToast', message: message.message, level: 'info' });
          break;
        }

        case 'showError': {
          vscode.window.showErrorMessage(message.message);
          break;
        }

        case 'webviewFatal': {
          // webview 侧发生未捕获异常：它会把错误画在界面上，这里再写一份到扩展日志，
          // 便于事后排查（命令面板 → Developer: Show Logs → Extension Host）。
          const text = String(message.message || '未知错误');
          console.error('[Bilingual Paper Reader] webview fatal:', text);
          vscode.window.showErrorMessage(
            '阅读器初始化出错，界面右下角有详细信息；也可在「Developer: Show Logs → Extension Host」查看日志。'
          );
          break;
        }
      }
    });

    webviewPanel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        this.currentActiveDocUri = document.uri;
        this.currentActivePaperData = paperData;
      }
    });
  }

  /** 把翻译请求压入合并队列；凑满一批或静默 120ms 后统一发出 */
  private enqueueTranslate(
    webview: vscode.Webview,
    uri: vscode.Uri,
    paperData: PaperMetadata,
    item: {
      page: number;
      paraIndex: number;
      cacheKey: string;
      text: string;
      sentences: string[];
      forceTranslate?: boolean;
      force?: boolean;
    }
  ): void {
    if (!item.text.trim()) return;
    this.translateQueue.push({ ...item, webview });

    if (this.translateQueue.length >= PdfDualReaderProvider.BATCH_SIZE) {
      void this.flushTranslateQueue(uri, paperData);
      return;
    }
    if (this.translateTimer) clearTimeout(this.translateTimer);
    this.translateTimer = setTimeout(() => {
      void this.flushTranslateQueue(uri, paperData);
    }, PdfDualReaderProvider.BATCH_WINDOW_MS);
  }

  /** 取出一批请求 → 合并成一次 API 调用 → 按原协议逐段回包 */
  private async flushTranslateQueue(uri: vscode.Uri, paperData: PaperMetadata): Promise<void> {
    if (this.translateTimer) {
      clearTimeout(this.translateTimer);
      this.translateTimer = null;
    }
    const batch = this.translateQueue.splice(0, PdfDualReaderProvider.BATCH_SIZE);
    if (batch.length === 0) return;

    // 还有积压就立刻安排下一批
    if (this.translateQueue.length > 0) {
      this.translateTimer = setTimeout(() => {
        void this.flushTranslateQueue(uri, paperData);
      }, 0);
    }

    const webview = batch[0].webview;
    let results: (import('./translator').ParagraphTranslation | Error)[];
    try {
      results = await this.translator.translateParagraphsBatch(
        // forceTranslate 必须逐项透传：标题/摘要即使很短也不能被"非叙述内容"短路成英文
        batch.map(b => ({
          text: b.text,
          sentences: b.sentences,
          forceTranslate: b.forceTranslate,
          force: b.force
        }))
      );
    } catch (err: any) {
      const e = err instanceof Error ? err : new Error(String(err));
      results = batch.map(() => e);
    }

    for (let i = 0; i < batch.length; i++) {
      const it = batch[i];
      const r = results[i];

      if (!r || r instanceof Error) {
        webview.postMessage({
          type: 'translateResult',
          page: it.page,
          paraIndex: it.paraIndex,
          cacheKey: it.cacheKey,
          translated: '',
          errorText: this.describeError(r),
          isError: true
        });
        continue;
      }

      // 术语兜底（出站前统一处理，覆盖 JSON 路径与各条降级路径）：
      // 模型把 object-agnostic 硬译成"对象无关"且拒绝附英文原词时，这里补上，
      // 保证读者既读得懂、也能拿英文原词去查证。
      const glossed = applyTermGlossary(it.text, r.translation, it.sentences, r.sentences);
      r.translation = glossed.translation;
      if (glossed.sentences) r.sentences = glossed.sentences;

      paperData.translations[it.cacheKey] = r.translation;
      if (r.sentences && r.sentences.length > 0) {
        (paperData as any).sentenceTranslations = (paperData as any).sentenceTranslations || {};
        (paperData as any).sentenceTranslations[it.cacheKey] = r.sentences;
      }
      (paperData as any).alignment = (paperData as any).alignment || {};
      (paperData as any).alignment[it.cacheKey] = {
        aligned: r.aligned,
        mode: r.mode,
        note: r.note,
        model: r.model,
        at: Date.now()
      };

      webview.postMessage({
        type: 'translateResult',
        page: it.page,
        paraIndex: it.paraIndex,
        cacheKey: it.cacheKey,
        translated: r.translation,
        sentenceTranslations: r.sentences,
        aligned: r.aligned,
        mode: r.mode,
        note: r.note,
        model: r.model
      });
    }

    try {
      await this.storageManager.savePaperData(uri, paperData);
    } catch (err: any) {
      console.warn('[AcademicReader] 保存翻译缓存失败:', err?.message);
    }
  }

  /**
   * 当前翻译引擎的短标识（服务 + 模型名的哈希）。
   * 前端会把它并入段落缓存键：换模型后旧译文自动失效，避免命中旧缓存。
   */
  private engineTag(): string {
    const cfg = vscode.workspace.getConfiguration('academicReader');
    const service = cfg.get<string>('translationService', 'openai-compatible');
    const model = (cfg.get<string>('modelName', 'deepseek-chat') || 'deepseek-chat').trim();
    const raw = `${service}|${model}|${PdfDualReaderProvider.PROMPT_VERSION}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16);
  }

  public listModels(force = false): Promise<string[]> {
    return this.translator.listModels(force);
  }

  /** 设置模型名（写入 academicReader.modelName） */
  public async pickModel(): Promise<void> {
    const config = vscode.workspace.getConfiguration('academicReader');
    const currentName = (config.get<string>('modelName', 'deepseek-chat') || '').trim();
    const pickedName = await vscode.window.showInputBox({
      title: '设置翻译与 AI 问答使用的模型名',
      prompt: '翻译与 AI 问答都会使用这个模型（端点由 academicReader.apiEndpoint 决定）',
      value: currentName || 'deepseek-chat',
      placeHolder: 'deepseek-chat / deepseek-reasoner / qwen-plus / moonshot-v1-8k …',
      validateInput: v =>
        !v || !v.trim() ? '模型名不能为空' : /\s/.test(v.trim()) ? '模型名里不应包含空格' : undefined
    });
    if (pickedName === undefined) return;
    const name = pickedName.trim();
    if (!name) return;
    await config.update('modelName', name, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(
      `已把模型设为 ${name}。当前页翻译会重新计算，请回到阅读器点击右上角的重新翻译按钮。`
    );
  }

  /** 把任意异常翻译成用户能看懂、且不掺假的中文说明 */
  private describeError(err: any): string {
    if (err instanceof LlmError) return err.toUserMessage();
    const msg = (err && err.message) ? String(err.message) : String(err || '未知错误');
    return `调用失败：${msg}`;
  }

  /**
   * 导出当前文献的「全文双语精读稿」。
   *
   * 真正生成文稿的是 webview（见 viewer.js 的 buildReadingDocMarkdown）：
   * 段落切分、句级译文对齐、批注挂段落、AI 答疑挂句子，这些信息只有它手里有。
   * 宿主这里只负责转发请求，收到 markdown 后再问路径写盘。
   * 命令面板（academicReader.exportNotesMarkdown）与阅读器里的「导出笔记」按钮共用它。
   */
  public async exportCurrentNotes(): Promise<void> {
    if (!this.currentActiveDocUri || !this.currentActiveWebview) {
      vscode.window.showWarningMessage('当前没有处于激活状态的文献阅读窗口，请先打开一篇 PDF。');
      return;
    }
    this.requestReadingDoc(this.currentActiveWebview);
  }

  /**
   * 询问这一次导出要不要「高光译文」，并把选择记忆到设置里。
   * 默认问一次而不是写死：有人要的是"我标注过的原文"（更小、更接近原论文），
   * 有人要的是"每条高光都配中文"。两者差别很大，交给用户自己决定。
   */
  private async askPdfTranslationMode(): Promise<boolean | undefined> {
    const cfg = vscode.workspace.getConfiguration('academicReader');
    const current = cfg.get<boolean>('pdfExportIncludeTranslation', true);
    const withTrans = {
      label: `$(book) 原文 + 高光译文${current ? '（上次的选择）' : ''}`,
      detail: '每条高光在左页边距标序号，紧跟一页给出 原文摘录 / 译文 / 我的批注 / AI 答疑',
      value: true
    };
    const withoutTrans = {
      label: `$(file-pdf) 只要高光后的原文${current ? '' : '（上次的选择）'}`,
      detail: '只保留原样原文页 + 高亮，体积更小；不需要中文字体，任何机器都能导',
      value: false
    };
    const items = current ? [withTrans, withoutTrans] : [withoutTrans, withTrans];
    const pick = await vscode.window.showQuickPick(items, {
      title: '导出高光批注 PDF',
      placeHolder: '要不要把高光对应的译文也放进 PDF？'
    });
    if (!pick) return undefined;
    if (pick.value !== current) {
      // 记住这次的选择，下次把它排在第一位
      await cfg.update('pdfExportIncludeTranslation', pick.value, vscode.ConfigurationTarget.Global);
    }
    return pick.value;
  }

  /**
   * 导出「高光批注 PDF」。
   *
   * 形态：**原封不动的全部原文页**（高亮按原坐标画回原位，颜色/透明度/混合模式与阅读器一致）；
   * 选"带高光译文"时，另外给每条高光在左页边距标序号，并在该原文页**紧跟一页**逐条给出
   * 原文摘录 → 译文 → 我的批注 → AI 答疑；末尾一页是导出说明。
   * 原文页用 copyPages 原样搬运，所以是矢量的、可搜索的，体积也小。
   */
  public async exportAnnotatedPdf(): Promise<void> {
    const uri = this.currentActiveDocUri;
    const paperData = this.currentActivePaperData;
    if (!uri || !paperData) {
      vscode.window.showWarningMessage('当前没有处于激活状态的文献阅读窗口，请先打开一篇 PDF。');
      return;
    }

    const includeTranslation = await this.askPdfTranslationMode();
    if (includeTranslation === undefined) return;

    try {
      const done = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: '正在生成高光批注 PDF…', cancellable: false },
        async () => {
          const originalBytes = await vscode.workspace.fs.readFile(uri);
          const cfg = vscode.workspace.getConfiguration('academicReader');
          const result = await buildAnnotatedPdf({
            originalBytes,
            paperData,
            paperName: path.basename(uri.fsPath),
            fontPathOverride: cfg.get<string>('pdfExportFontPath', ''),
            includeAllPages: true,
            includeTranslation,
            // 译文缓存键里带着引擎标识；不传的话，重开插件后（段落快照里没有译文时）
            // 就查不到 `${page}_${引擎标识}_${指纹}` 的译文 —— 用户看到的就是"译文没同步"
            engineTag: this.engineTag()
          });

          const baseName = path.basename(uri.fsPath, path.extname(uri.fsPath));
          const defaultUri = vscode.Uri.file(path.join(path.dirname(uri.fsPath), `${baseName}-高光批注.pdf`));
          const target = await vscode.window.showSaveDialog({
            defaultUri,
            saveLabel: '导出 PDF',
            filters: { PDF: ['pdf'] }
          });
          if (!target) return;

          await vscode.workspace.fs.writeFile(target, result.bytes);
          const summary = [
            `原文 ${result.sourcePages} 页`,
            includeTranslation
              ? result.appendixPages > 0
                ? `高光译文 ${result.appendixPages} 页`
                : '未附译文'
              : '仅原文与高亮',
            `高亮 ${result.drawnAnnotations} 条`,
            // 让"译文只覆盖了一部分"这件事一眼可见，而不是让用户翻到译文页才发现
            includeTranslation && result.sourcePages > 0
              ? `译文覆盖 ${result.translatedPages.length}/${result.sourcePages} 页`
              : ''
          ]
            .filter(Boolean)
            .join(' · ');
          // 【不要自动用系统程序打开】用户机器上 .pdf 可能根本没有关联程序，
          // openExternal 失败时 VS Code 会自己弹一个"打开外部程序时出错"的对话框，
          // 我们的 try/catch 拦不住它（实测：0x2 系统找不到指定的文件）。
          // 改成给按钮，由用户自己决定。
          const action = await vscode.window.showInformationMessage(
            `高光批注 PDF 已导出：${path.basename(target.fsPath)}（${summary}）`,
            '在文件夹中显示',
            '打开 PDF'
          );
          if (action === '在文件夹中显示') {
            try {
              await vscode.commands.executeCommand('revealFileInOS', target);
            } catch (e: any) {
              vscode.window.showWarningMessage(`打开文件夹失败：${e?.message || e}`);
            }
          } else if (action === '打开 PDF') {
            // 用户明确要求打开才尝试；失败与否交给 VS Code 自己提示
            await vscode.env.openExternal(target);
          }
          result.warnings.forEach(w => vscode.window.showWarningMessage(w));
        }
      );
      void done;
    } catch (e: any) {
      vscode.window.showErrorMessage(`导出高光批注 PDF 失败：${e?.message || e}`);
    }
  }

  /**
   * 「导出笔记」按钮的菜单：两条出口（Markdown 精读稿 / 高光批注 PDF）。
   * 这两个功能形态差别很大，用菜单比塞两个工具栏按钮清楚。
   */
  private async showExportMenu(webview: vscode.Webview): Promise<void> {
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: '$(markdown) 全文双语精读稿（Markdown）',
          detail: '原文 / 译文 / 我的批注 / AI 答疑 按段落交织，Obsidian 友好',
          key: 'md'
        },
        {
          label: '$(file-pdf) 高光批注 PDF（全篇原文 + 译文附录）',
          detail: '原文页原样保留、高亮画回原位；后面附逐页译文与笔记',
          key: 'pdf'
        }
      ],
      { title: '导出笔记', placeHolder: '选择导出格式' }
    );
    if (!pick) return;
    if (pick.key === 'pdf') {
      await this.exportAnnotatedPdf();
    } else {
      this.requestReadingDoc(webview);
    }
  }

  /** 请 webview 生成精读稿（结果通过 saveReadingDoc 消息回来） */
  private requestReadingDoc(webview: vscode.Webview): void {
    webview.postMessage({ type: 'buildReadingDoc' });
  }

  /**
   * 把 webview 生成好的精读稿写盘。
   * 用「另存为」对话框而不是直接写到 PDF 旁边：文献目录通常是要保持干净的，
   * 用户也可能想把精读稿放进自己的笔记库。
   */
  private async saveReadingDoc(pdfUri: vscode.Uri, markdown: string, suggestedName?: string): Promise<void> {
    if (!markdown.trim()) {
      vscode.window.showWarningMessage('精读稿是空的：请先翻阅几页，让插件解析并翻译段落。');
      return;
    }
    const baseName = path.basename(pdfUri.fsPath, path.extname(pdfUri.fsPath));
    const defaultUri = vscode.Uri.file(
      path.join(path.dirname(pdfUri.fsPath), suggestedName || `${baseName}-双语精读稿.md`)
    );
    const target = await vscode.window.showSaveDialog({
      defaultUri,
      saveLabel: '导出精读稿',
      filters: { Markdown: ['md'] }
    });
    if (!target) return;

    try {
      await vscode.workspace.fs.writeFile(target, Buffer.from(markdown, 'utf8'));
      const doc = await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(doc, { preview: false });
      vscode.window.showInformationMessage(`双语精读稿已导出：${path.basename(target.fsPath)}`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`导出精读稿失败：${e?.message || e}`);
    }
  }

  private getHtmlForWebview(webview: vscode.Webview, docUri: vscode.Uri): string {
    const extensionUri = this.context.extensionUri;

    const pdfJsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'pdfjs', 'pdf.min.js')
    );
    const pdfWorkerUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'pdfjs', 'pdf.worker.min.js')
    );
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'viewer.css')
    );
    const v2EngineUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'v2-engine.js')
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'viewer.js')
    );
    // KaTeX：本地打包（含字体），不走 CDN —— 论文里的公式必须离线可渲染
    const katexCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'katex', 'katex.min.css')
    );
    const katexJsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, 'media', 'katex', 'katex.min.js')
    );

    const nonce = getNonce();
    const v = Date.now();
    // 把扩展版本号直接注入页面（不走消息，避免"消息没到 → 看不出跑的哪一版"）。
    // webview 会把它显示在 AI 弹窗标题旁，用户截图即可确认实际运行的版本。
    const extVersion = String(this.context?.extension?.packageJSON?.version || '');

    return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource} data:; connect-src ${webview.cspSource} blob: data: https:; img-src ${webview.cspSource} data: blob:;">
  <title>双栏文献阅读器</title>
  <link rel="stylesheet" href="${cssUri}?v=${v}">
  <link rel="stylesheet" href="${katexCssUri}?v=${v}">
  <script nonce="${nonce}">window.__EXT_VERSION__ = ${JSON.stringify(extVersion)};</script>
  <script nonce="${nonce}" src="${katexJsUri}?v=${v}"></script>
</head>
<body>
  <!-- 顶部工具栏 -->
  <header class="app-header">
    <div class="header-left">
      <span class="paper-title" id="paperTitle" title="文献标题">加载中...</span>
      <!-- 当前实际加载的扩展版本号：由宿主 HTML 直接渲染（不依赖 viewer.js），
           因此它能可靠地回答"VS Code 到底加载了哪一版扩展"。
           若这里显示的不是刚安装的版本，说明 VS Code 尚未重新加载扩展（需完全退出后重开）。 -->
      <span class="ext-version-badge" id="extVersionBadge" title="当前加载的扩展版本；若与刚安装的版本不符，说明 VS Code 还没有重新加载扩展">v${extVersion || '?'}</span>
    </div>

    <div class="header-center">
      <div class="toolbar-group">
        <button id="prevPageBtn" class="btn-tool" title="上一页 (PageUp)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <span class="page-indicator">
          第 <input type="number" id="pageNumberInput" value="1" min="1" /> / <span id="pageCount">--</span> 页
        </span>
        <button id="nextPageBtn" class="btn-tool" title="下一页 (PageDown)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg>
        </button>
      </div>

      <div class="toolbar-divider"></div>

      <div class="toolbar-group">
        <button id="zoomOutBtn" class="btn-tool" title="缩小 (-)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
        </button>
        <span id="zoomPercent" class="zoom-label">125%</span>
        <button id="zoomInBtn" class="btn-tool" title="放大 (+)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
        </button>
        <button id="zoomFitBtn" class="btn-tool" title="适合宽度">适合宽度</button>
      </div>

      <div class="toolbar-divider"></div>

      <div class="toolbar-group">
        <button id="snipToolBtn" class="btn-tool btn-snip-tool" type="button" title="框选识别：在 PDF 上框选任意公式转 LaTeX、视觉翻译复杂图表、或带截图问 AI（快捷键 Alt+S，或随时按住 Shift + 左键拖拽）">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/></svg>
          <span>框选识别</span>
        </button>
      </div>

      <div class="toolbar-divider"></div>

      <div class="theme-pill-group" title="切换文献纸张护眼底色">
        <span class="theme-pill-title">护眼纸张:</span>
        <button class="btn-theme-pill active" data-theme="default" title="默认白纸">白纸</button>
        <button class="btn-theme-pill" data-theme="sepia" title="护眼暖色">羊皮</button>
        <button class="btn-theme-pill" data-theme="green" title="冷色防眩光">竹青</button>
        <button class="btn-theme-pill" data-theme="dark" title="夜读黑底">暗夜</button>
      </div>
    </div>

    <div class="header-right">
      <div class="tab-switch">
        <button id="tabTransBtn" class="tab-btn active" title="段落双语对照">对照翻译</button>
        <button id="tabNotesBtn" class="tab-btn" title="查看文献高亮与批注">
          批注笔记 (<span id="notesCount">0</span>)
        </button>
      </div>
      <button id="translateAllBtn" class="btn-primary" title="使用大模型整页翻译">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>
        整页翻译
      </button>
      <button id="exportNotesBtn" class="btn-secondary" title="导出文献笔记为 Markdown 文件">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        导出笔记
      </button>
      <button id="openSettingsBtn" class="btn-secondary" title="配置学术翻译大模型 (DeepSeek / OpenAI / 内置引擎) 与 API Key">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
        翻译设置
      </button>
    </div>
    <div id="readingProgressBar" class="reading-progress-bar" style="width: 0%;"></div>
  </header>

  <!-- 主双栏工作区 -->
  <main class="main-container">
    <!-- 左栏：PDF 原文阅读区 -->
    <section class="left-pane" id="pdfPane">
      <div id="pdfViewerContainer" class="pdf-viewer-container">
        <div id="loadingOverlay" class="loading-overlay">
          <div class="spinner"></div>
          <p>正在解析文献 PDF，请稍候...</p>
        </div>
      </div>


    </section>

    <!-- 可拖动分割线 (Splitter) -->
    <div class="pane-splitter" id="splitter">
      <div class="splitter-handle"></div>
    </div>

    <!-- 右栏：双语对照翻译 & 批注笔记区 -->
    <section class="right-pane" id="rightPane">
      <!-- 视图 1: 双语段落对照 -->
      <div id="transView" class="pane-view active">
        <div class="pane-view-header">
          <div class="header-info">
            <span class="badge badge-primary">对照翻译</span>
            <span class="subtitle">划选即译</span>
          </div>
          <div class="view-switch-tools">
            <button id="btnViewCards" class="view-toggle-btn active" title="段落卡片对照视图">卡片对照</button>
            <button id="btnViewArticle" class="view-toggle-btn" title="沉浸式全文双语排版视图">全文精读</button>
          </div>
          <div style="display: flex; align-items: center; gap: 4px;">
            <!-- 译文卡片字号：只缩放右侧卡片正文（段落编号/标签/按钮不跟着变）。
                 三种入口：鼠标在右栏时 Ctrl+滚轮、Ctrl+Alt+= / - / 0、这里的 A− / A+。
                 值会写回设置 academicReader.translationFontSize，重开论文仍然生效。 -->
            <div class="trans-font-ctl" title="译文卡片字号（Ctrl+滚轮 / Ctrl+Alt+= 放大 / Ctrl+Alt+- 缩小 / Ctrl+Alt+0 复位）">
              <button id="transFontDownBtn" class="icon-btn trans-font-btn" title="缩小译文卡片字号 (Ctrl+Alt+-)">A−</button>
              <span id="transFontLabel" class="trans-font-label">13.5</span>
              <button id="transFontUpBtn" class="icon-btn trans-font-btn" title="放大译文卡片字号 (Ctrl+Alt+=)">A+</button>
            </div>
            <!-- 【没有「视觉重排」按钮】视觉判断是每一页渲染时默认就做的（见 buildAcademicLayout 的调度），
                 不需要手动触发；想重判某一页就换一个视觉模型，或关掉/打开 academicReader.visionSurgery。 -->
            <button id="refreshTransBtn" class="icon-btn" title="重新获取当前页翻译">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
            </button>
          </div>
        </div>

        <!-- 视图 A: 卡片对照容器 -->
        <div id="transListContainer" class="trans-list-container">
          <div class="empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18M9 21V9"/></svg>
            <p>正在解析文献段落与学术排版...</p>
          </div>
        </div>

        <!-- 视图 B: 沉浸全文对照容器 -->
        <div id="articleFlowContainer" class="article-flow-container" style="display: none;">
        </div>
      </div>

      <!-- 视图 2: 文献批注与笔记列表 -->
      <div id="notesView" class="pane-view">        <div class="pane-view-header">
          <div class="header-info">
            <span class="badge badge-accent">文献批注库</span>
            <span class="subtitle">点击批注卡片即可跳回左侧原段落</span>
          </div>
        </div>

        <!-- 批注搜索与筛选栏 -->
        <div class="notes-filter-bar">
          <div class="notes-search-box">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input type="text" id="notesSearchInput" placeholder="搜索批注心得或原文摘录..." />
            <button id="clearNotesSearch" class="btn-clear-search" style="display: none;" title="清空搜索">&times;</button>
          </div>
          <div class="notes-filter-row">
            <div class="notes-filter-chips">
              <button class="filter-chip active" data-color="all">全部 (<span id="filterCountAll">0</span>)</button>
              <button class="filter-chip chip-yellow" data-color="yellow">要点</button>
              <button class="filter-chip chip-green" data-color="green">数据</button>
              <button class="filter-chip chip-blue" data-color="blue">方法</button>
              <button class="filter-chip chip-pink" data-color="pink">疑难</button>
            </div>
            <button id="btnAddPageNoteQuick" class="btn-mini-add-note" title="记录当前页面的阅读心得或总结">记本页心得</button>
          </div>
        </div>

        <div id="notesListContainer" class="notes-list-container">
          <div class="empty-state">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            <p>还没有添加批注哦。<br>在左侧 PDF 划选文字后点击【高亮】或【批注】即可保存！</p>
          </div>
        </div>
      </div>
    </section>
  </main>

  <!-- 鼠标划词快捷悬浮菜单 (Floating Action Bar - 顶层视口固定定位) -->
  <div id="selectionToolbar" class="selection-floating-bar" style="display: none;">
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
  </div>

  <!-- 核心：段落/句子点击聚焦快捷工具条 (无需手动拖选，点击段落即可操作) -->
  <div id="paraFocusBar" class="para-focus-bar" style="display: none;">
    <span class="focus-bar-label" id="focusBarLabel">当前段落</span>
    <button id="btnFocusHighlight" class="focus-action-btn" title="为此段落/句子添加高亮 (快捷键: H)">
      高亮
    </button>
    <button id="btnFocusNote" class="focus-action-btn" title="为此段落添加批注心得 (快捷键: N)">
      批注
    </button>
    <button id="btnFocusTranslate" class="focus-action-btn" title="查看对应中文译文 (快捷键: T)">
      翻译
    </button>
    <button id="btnFocusCopy" class="focus-action-btn" title="复制当前段落文本 (快捷键: C)">
      复制
    </button>
    <button id="btnFocusAi" class="focus-action-btn focus-ai-btn" title="向 AI 咨询此句疑点与深度解析 (快捷键: Q)">
      问AI
    </button>
    <button id="btnCloseFocusBar" class="focus-close-btn" title="关闭">&times;</button>
  </div>

  <!-- 核心：就近批注便签编辑气泡 (Inline Annotation Editor Popover) -->
  <div id="annotationPopover" class="annotation-editor-popover" style="display: none;">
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
    <div class="annot-input-wrapper">
      <textarea id="annotTextInput" placeholder="记录你的文献理解、公式推导、实验疑点或创新灵感..." rows="4"></textarea>
    </div>
    <div class="annot-ai-bar">
      <button id="btnAskAiPopover" class="btn-ask-ai" type="button" title="结合选句与论文上下文，向 AI 请教解答疑难">
        AI 提问
      </button>
      <span id="annotAiStatusHint" class="ai-status-hint"></span>
    </div>
    <div id="annotAiAnswerBox" class="annot-ai-answer-box" style="display: none;">
      <div class="ai-answer-header">
        <span class="ai-answer-badge">AI 解答</span>
        <div class="ai-answer-actions">
          <button id="btnAdoptAiToNote" class="btn-mini-adopt" type="button" title="将 AI 解答追加进批注输入框">采纳进批注</button>
          <button id="btnCloseAiAnswer" class="btn-mini-close" type="button" title="收起解答">&times;</button>
        </div>
      </div>
      <div id="annotAiAnswerContent" class="ai-answer-content markdown-body"></div>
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
  </div>

  <!-- 核心：AI 问答弹窗 (AI Assistant Dialog)
       ⚠️ 这里的结构必须与 media/viewer.js 的 ensureAiModalControls() 保持一致：
       所有「问AI」入口（划词浮条 / 右键菜单 / 段落聚焦条 / 译文卡片 / 笔记卡片 / 快捷键 Q）
       最终都打开这一个弹窗，**回答风格切换必须出现在它的固定头部里**，
       否则用户会以为"功能没做"。两条路径都有回归测试：
       scratch/host_html_smoke.js（真实宿主 HTML）与 scratch/smoke_init.js（viewer 自建弹窗）。 -->
  <div id="aiAssistantModal" class="ai-assistant-modal" style="display: none;">
    <div class="ai-modal-card">
      <div class="ai-modal-header">
        <div class="ai-modal-title">
          <span>AI 问答</span>
          <span class="ai-model-tag" id="aiModalModelTag">未连接</span>
          <!-- 扩展版本号：打开即显示（由 viewer.js 依据 window.__EXT_VERSION__ 填值），截图即可确认跑的哪一版 -->
          <span class="ai-modal-version" id="aiModalVersion"></span>
        </div>
        <div class="ai-modal-header-actions">
          <!-- 回答风格切换放在**固定头部**：弹窗主体是滚动区域，
               此前放在主体底部/输入框上方都会被长对话滚出视野（用户反馈"有代码但看不到"）。 -->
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
          <!-- 框选截图或公式原图附件预览（多模态带图提问） -->
          <div class="ai-image-preview" id="aiModalImagePreview" style="display: none;"></div>
        </div>
        <div class="ai-prompt-chips" style="display: none;"></div>
        <div id="aiModalTranscript" class="ai-transcript">
          <div class="ai-transcript-empty">输入您的问题并按 Enter 或点击「发送」开始与 AI 对话。</div>
        </div>
        <div id="aiModalLoading" class="ai-modal-loading" style="display: none;">
          <span class="ai-loading-text">正在连接...</span>
        </div>
        <div class="ai-question-input-wrapper">
          <textarea id="aiModalQuestionInput" placeholder="输入你的疑问，回车发送（Shift+回车换行）；支持连续多轮追问" rows="2"></textarea>
          <div class="ai-send-group">
            <button id="btnStopAiModalQuestion" class="btn-stop-ai" type="button" style="display: none;">停止</button>
            <button id="btnSendAiModalQuestion" class="btn-send-ai">发送</button>
          </div>
        </div>
        <div class="ai-scope-hint">文档全文已载入，所有问答共享同一对话上下文；支持连续多轮交流。</div>
      </div>
    </div>
  </div>

  <!-- 原文高亮批注悬停预览卡片 (Note Hover Tooltip) -->
  <div id="noteHoverTooltip" class="note-hover-tooltip" style="display: none;">
    <div class="tooltip-header">
      <span class="tooltip-badge" id="tooltipBadge">核心要点</span>
      <span class="tooltip-time" id="tooltipTime">刚刚</span>
    </div>
    <div class="tooltip-quote" id="tooltipQuote"></div>
    <div class="tooltip-content" id="tooltipContent"></div>
    <div class="tooltip-actions">
      <button id="tooltipBtnEdit" class="btn-tooltip-act">编辑批注</button>
      <button id="tooltipBtnJump" class="btn-tooltip-act">笔记库</button>
      <button id="tooltipBtnDelete" class="btn-tooltip-act text-danger">删除</button>
    </div>
  </div>

  <!-- 快速划词翻译弹出气泡 -->
  <div id="quickTranslatePopover" class="popover-card" style="display: none;">
    <div class="popover-header">
      <span class="popover-tag">即时译文</span>
      <button id="closePopoverBtn" class="btn-close">&times;</button>
    </div>
    <div class="popover-source" id="popoverSourceText"></div>
    <div class="popover-result" id="popoverResultText">
      <div class="mini-spinner"></div> 正在翻译中...
    </div>
  </div>

  <!-- 自定义学术 PDF 右键快捷上下文菜单 (Custom Context Menu) -->
  <div id="pdfContextMenu" class="pdf-context-menu" style="display: none;">
    <!-- 针对已有批注/高亮的操作区域 -->
    <div id="ctxAnnotSection" style="display: none;">
      <div class="context-menu-header">
        <span class="context-menu-label">已有批注操作</span>
        <div class="color-picker-mini" id="ctxAnnotColorPicker">
          <span class="ctx-color-dot yellow" data-color="yellow" title="修改为核心要点 (黄色)"></span>
          <span class="ctx-color-dot green" data-color="green" title="修改为论据数据 (绿色)"></span>
          <span class="ctx-color-dot blue" data-color="blue" title="修改为公式方法 (蓝色)"></span>
          <span class="ctx-color-dot pink" data-color="pink" title="修改为疑难待查 (粉色)"></span>
        </div>
      </div>
      <div class="context-menu-divider"></div>
      <div class="context-menu-item" id="ctxBtnEditAnnot">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
        <span>编辑此条批注</span>
        <span class="context-shortcut">E</span>
      </div>
      <div class="context-menu-item" id="ctxBtnCopyAnnot">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
        <span>复制批注与引文</span>
      </div>
      <div class="context-menu-item" id="ctxBtnFocusAnnot">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>
        <span>在右侧笔记列表中定位</span>
      </div>
      <div class="context-menu-item" id="ctxBtnDeleteAnnot">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
        <span style="color: #ff6b6b;">删除此条批注/高亮</span>
        <span class="context-shortcut">Del</span>
      </div>
      <div class="context-menu-divider"></div>
    </div>

    <!-- 针对选区/段落文本的操作区域 -->
    <div id="ctxTextSection">
      <div class="context-menu-header">
        <span class="context-menu-label">高亮荧光笔</span>
        <div class="color-picker-mini">
          <span class="ctx-color-dot yellow active" data-color="yellow" title="核心要点 (黄色)"></span>
          <span class="ctx-color-dot green" data-color="green" title="论据数据 (绿色)"></span>
          <span class="ctx-color-dot blue" data-color="blue" title="公式方法 (蓝色)"></span>
          <span class="ctx-color-dot pink" data-color="pink" title="疑难待查 (粉色)"></span>
        </div>
      </div>
      <div class="context-menu-divider"></div>
      <div class="context-menu-item" id="ctxBtnHighlight">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 11-6 6v3h3l6-6"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L15 4a2 2 0 0 1 2.8 0l4.2 4.2a2 2 0 0 1 0 2.8z"/></svg>
        <span>荧光笔高亮</span>
        <span class="context-shortcut">H</span>
      </div>
      <div class="context-menu-item" id="ctxBtnAddNote">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
        <span id="ctxBtnAddNoteLabel">添加批注便签</span>
        <span class="context-shortcut">N</span>
      </div>
      <div class="context-menu-item" id="ctxBtnAskAi">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2 2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><rect width="18" height="12" x="3" y="6" rx="2"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><path d="M9 15h6"/></svg>
        <span style="color: #6366f1; font-weight: 500;">AI 答疑</span>
        <span class="context-shortcut">Q</span>
      </div>
      <div class="context-menu-item" id="ctxBtnTranslate">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>
        <span>即时翻译</span>
        <span class="context-shortcut">T</span>
      </div>
      <div class="context-menu-item" id="ctxBtnCopy">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
        <span>复制英文原文</span>
        <span class="context-shortcut">Ctrl+C</span>
      </div>
      <div class="context-menu-item" id="ctxBtnLocate">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M22 12h-4"/><path d="M6 12H2"/><path d="M12 6V2"/><path d="M12 22v-4"/></svg>
        <span>定位翻译卡片</span>
      </div>
      <div class="context-menu-divider"></div>
    </div>

    <!-- 全局快捷操作 (无论是否有选区均可使用) -->
    <div class="context-menu-item" id="ctxBtnAddPageNote">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>
      <span>记录本页心得</span>
    </div>
    <div class="context-menu-item" id="ctxBtnTranslatePage">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>
      <span>整页翻译</span>
    </div>
    <div class="context-menu-item" id="ctxBtnFitWidth">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
      <span>适合页面宽度</span>
    </div>
    <div class="context-menu-item" id="ctxBtnPrevPage">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6"/></svg>
      <span>上一页</span>
      <span class="context-shortcut">PgUp</span>
    </div>
    <div class="context-menu-item" id="ctxBtnNextPage">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg>
      <span>下一页</span>
      <span class="context-shortcut">PgDn</span>
    </div>
    <div class="context-menu-divider"></div>
    <div class="context-menu-item" id="ctxBtnExportNotes">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
      <span>导出笔记</span>
    </div>
  </div>

  <!-- 便签编辑弹窗 (Modal 备用/全屏模式) -->
  <div id="noteModal" class="modal-overlay" style="display: none;">
    <div class="modal-card">
      <div class="modal-header">
        <h3>添加批注</h3>
        <button id="closeModalBtn" class="btn-close">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-quote">
          <span class="quote-label">原文摘录：</span>
          <p id="modalQuoteText"></p>
        </div>
        <textarea id="modalNoteInput" placeholder="写下你的理解、推导、疑问或与其它论文的关联思考..." rows="5"></textarea>
      </div>
      <div class="modal-footer">
        <button id="cancelNoteBtn" class="btn-secondary">取消</button>
        <button id="saveNoteBtn" class="btn-primary">保存批注</button>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    window.PDF_WORKER_URL = "${pdfWorkerUri}";
  </script>
  <script nonce="${nonce}" src="${pdfJsUri}"></script>
  <script nonce="${nonce}" src="${v2EngineUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
