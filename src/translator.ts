import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import {
  generate,
  callOpenAICompatStream,
  LlmError,
  listAvailableModels,
  DEFAULT_TRANSLATION_MODEL,
  DEFAULT_ASSISTANT_MODEL,
  filterUsableModel,
  KNOWN_GOOD_MODELS,
  type LlmImage,
  type LlmTurn
} from './llmClient';
import { parseDataUrlToLlmImage, resolveVisionProviderConfig } from './visionService';
import type { VisionChartBox } from './notesStorage';

export type { VisionChartBox } from './notesStorage';

export interface StructuredParagraph {
  type: 'title' | 'abstract' | 'keywords' | 'significance' | 'body' | string;
  original: string;
  translation: string;
  boxes?: number[][];
}

/** 逐句对齐的取得方式——UI 需要如实告知用户，不能假装对齐成功 */
export type AlignmentMode = 'sentence-json' | 'per-sentence' | 'paragraph-split' | 'unaligned';

/**
 * 容易被硬译成中文生造词的英文构词后缀（如 object-agnostic → "对象无关"）。
 * 这类词硬译后读者既无法理解、也无法拿去查证原文，必须保留英文原词。
 */
const RISKY_TERM_RE = /-(\s*)(agnostic|free|invariant|aware|based|driven|guided|specific|conditional|dependent|independent)\b/gi;

/** 找出源文本里"必须保留英文原词"、但译文里缺失的术语 */
export function missingRiskyTerms(source: string, out: string): string[] {
  const src = source || '';
  const terms = new Set<string>();
  RISKY_TERM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RISKY_TERM_RE.exec(src)) !== null) {
    // 取整个连字符词组（object-agnostic / category-specific）
    const head = src.slice(0, m.index).match(/[A-Za-z]+$/);
    terms.add(`${head ? head[0] : ''}${m[0]}`.replace(/\s+/g, ''));
  }
  if (terms.size === 0) return [];
  const lower = (out || '').toLowerCase();
  return [...terms].filter(t => !lower.includes(t.toLowerCase()));
}

/**
 * 术语兜底：模型拒绝在译文里保留英文原术语时，在**出站前**补上英文原词。
 *
 * 为什么放在这里而不是只靠提示词：实测 DeepSeek 即使被明确要求"必须用括号附英文原词"，
 * 仍会写成"与对象无关"；而且在 JSON 路径失败退化为逐句翻译后，提示词的约束还会进一步变弱。
 * 出站前统一兜底可以覆盖所有翻译路径，保证读者至少能查到原术语。
 */
export function applyTermGlossary(
  source: string,
  translation: string,
  sourceSentences?: string[],
  translatedSentences?: string[]
): { translation: string; sentences?: string[] } {
  let out = translation || '';
  const missingInWhole = missingRiskyTerms(source, out);
  if (missingInWhole.length > 0) {
    out = `${out}\n\n（术语原文：${missingInWhole.join('、')}）`;
  }

  let sentences = translatedSentences;
  if (sentences && sentences.length > 0 && sourceSentences && sourceSentences.length > 0) {
    sentences = sentences.map((zh, i) => {
      const en = sourceSentences[Math.min(i, sourceSentences.length - 1)] || '';
      const miss = missingRiskyTerms(en, zh);
      if (miss.length === 0) return zh;
      // 逐句译文结尾补上英文原词，读者一眼能看到该查什么
      return `${String(zh).replace(/\s+$/, '')}（${miss.join('、')}）`;
    });
  }

  return { translation: out, sentences };
}

export interface ParagraphTranslation {
  translation: string;
  sentences: string[];
  /** true 表示 sentences[i] 确实对应第 i 句英文 */
  aligned: boolean;
  mode: AlignmentMode;
  model?: string;
  /** 非致命异常的说明（模型回退、对齐重试等），UI 可直接展示 */
  note?: string;
}

/** `action=split` 时：拆出来的**每一片**（顺序即阅读顺序） */
export interface VisionPart {
  /** 这一片的真实类型 */
  type: string;
  /** 这一片开头的原文文字（**按文本层残渣写法**给出，webview 据此在 cleanText 上定位切点；第一片可省） */
  at?: string;
  /** 这一片是公式时，看图转写的 LaTeX */
  latex?: string;
}

/** 正文里夹着的行内公式：把文本层残渣替换成可渲染的 LaTeX（只影响显示） */
export interface VisionInlineMath {
  /** 必须在该段 cleanText 里**逐字出现**的残渣子串 */
  find: string;
  /** 可渲染的 LaTeX */
  latex: string;
}

/** 视觉模型对"本地某一段"的判断 */
export interface VisionSegment {
  /** 与请求里 segments[].id 对应的编号 */
  index: number;
  /** 模型判断的真实类型 */
  type: string;
  /** 阅读顺序（1 起） */
  order?: number;
  /**
   * 图块编号：同一张图/表的**图内文字与它的图注**共享同一个正整数。
   * webview 据此把图注留成一张卡片、把图内文字整片丢掉，并让它们排在一起。
   */
  group?: number;
  /** 建议动作：保留 / 与**紧随其后的那一段**合并 / 需要拆分 / 丢弃（页眉页脚页码等） */
  action?: 'keep' | 'merge_next' | 'split' | 'drop';
  /** 一句话理由（模型给的） */
  why?: string;
  /** 公式的 LaTeX 转写（模型看图写的；文本层抽不出可渲染的 LaTeX） */
  latex?: string;
  /** action=split 时：拆出来的每一片（含各自的类型与 LaTeX） */
  parts?: VisionPart[];
  /** action=split 时：新片段开头的原文文字（旧协议字段，仍解析；无 parts 时按它兜底拆分） */
  splitAt?: string[];
  /** 段内行内公式的替换表（显示层渲染，不动坐标、不改送翻译的原文） */
  inline?: VisionInlineMath[];
}

export interface VisionSegmentationResult {
  /** 协议版本：2 起才有 parts/group/inline（旧缓存据此判废，见 webview 的 isUsableVisionCache） */
  version: number;
  /** 模型判断的栏数（1/2/3…） */
  columns?: number;
  segments: VisionSegment[];
  /** 一句话总结改了什么 */
  fixes?: string;
  model: string;
  totalMs: number;
  usage?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
}

/** 视觉协议版本（升协议必须同时升它，否则旧缓存会被当成新结果用） */
export const VISION_PROTOCOL_VERSION = 2;

export interface AcademicAnswer {
  answer: string;
  model: string;
  ttftMs?: number;
  totalMs: number;
  note?: string;
}

export interface ChartExplainOptions {
  requestId: string;
  kind: 'figure' | 'table';
  label: string;
  captionText?: string;
  tableMarkdown?: string;
  figureLabels?: string[];
  pageContext?: string;
  fullText?: string;
  page?: number;
  imageDataUrl?: string;
  targetLang?: string;
}

export interface ChartExplainResult {
  explanation: string;
  model: string;
  usedVision: boolean;
  ttftMs?: number;
  totalMs: number;
}

/**
 * 公式输出格式的统一要求（所有翻译提示词共用这一份，避免六处提示词各写一句、以后改漏）。
 *
 * 【为什么必须写死 LaTeX】PDF 文本层抽出来的公式是 "Y ̂ t = S θ (X t)" 这种残渣：
 * 上下标全丢、希腊字母变普通字符。若只要求"原样保留"，模型就把残渣抄进中文译文——
 * 那种文本 KaTeX 无从渲染，界面上怎么都排不出公式（用户实测反馈的原话：
 * "右边应该还是有 latex 渲染"）。
 *
 * 【1.5.2 起：不让模型转写公式了】旧规则要求模型"把公式转写成 LaTeX 并用 $...$ 包起来"。
 * 实测这是**错的**：模型看的是自己那份残渣文本（`X l t`），转写出来的 LaTeX 经常是错的——
 * 真实回包里有 `$X_{Tl}$`（原文是 `X_l^t`）、`$tHW \times CEq$`（原文是 `X_l^t \in R^{HW\times C}`）。
 * 而 KaTeX 对错式子照样渲染，**用户看到的是一个漂亮但内容错误的公式**，比残渣更危险。
 *
 * 现在我们自己已经能确定性抽出正确 LaTeX（本地数学层，用 PDF 字体族+几何还原），
 * 所以译文侧改成：模型**照抄原文里的公式残渣**并用 `⟦…⟧` 括起来，括号里的文字原样保留、
 * 一个字都不要改；渲染时由客户端把括号内的残渣配上本地抽出的规范 LaTeX。
 */
const FORMULA_LATEX_RULE =
  '原文中形如 ⟦M1⟧、⟦M2⟧（或 ⟦…⟧）的标记是数学公式占位符，必须在译文对应的语义位置**原封不动保留**（包括两侧的 ⟦ 和 ⟧ 括号与内部编号，绝不可漏掉、改写、拆分、替换成 $ 号，也不要自己转写 LaTeX）；' +
  '其余未加占位符的变量符号、模型缩写、文献引用编号（如 [12]）也保持原样';

/**
 * AI 回答里的数学写法要求。
 *
 * 【为什么必须单独写一条】翻译侧早就有 FORMULA_LATEX_RULE，但**问答侧三个档位的提示词里
 * 一个字都没提数学**，于是模型按自己的习惯用 Markdown 反引号包符号。实测某篇论文的 4 条真实
 * 回答里 `$...$` 是 **0 个**、反引号片段 33~129 个且 65~100 个是数学
 * （`W_K`、`X^l W^l`、`Q ∈ R^{HW×C}`…），界面上全成了灰底代码块——
 * 用户原话："我现在读人工智能的文章最重要的就是理解公式，你公式都搞不好我怎么读的好？"
 *
 * 渲染侧虽然加了"像数学的反引号片段按公式渲染"的兜底（管住历史回答），
 * 但**提示词才是正路**：反引号的语义是代码，数学就该写 `$...$`。
 */
const ANSWER_MATH_RULE =
  '**数学写法（重要）**：变量、符号、公式一律写成 LaTeX 行内公式 $...$（独立成行用 $$...$$），' +
  '例如 $W_K$、$X^l W^l$、$\\hat{Y}_t$、$Q \\in \\mathbb{R}^{HW\\times C}$、$\\mathrm{AttID}(Q,K,V,Y \\mid D)$；' +
  '**不要用反引号包变量或公式**（反引号只留给真正的代码、命令与文件名）。' +
  '这是硬要求：读者就是靠排版好的公式读论文的。';

/**
 * Construct natural, concise prompts for Chart / Table Explanation cards.
 * Avoids rigid section templates so explanations read like a knowledgeable peer helping the reader understand the chart.
 */
export function buildChartExplainPrompt(
  options: Omit<ChartExplainOptions, 'requestId'>,
  usedVision: boolean,
  targetLangName: string
): { systemInstruction: string; userPrompt: string } {
  const kind = options.kind === 'table' ? 'table' : 'figure';
  const label = String(options.label || (kind === 'table' ? '表格' : '图表')).trim();
  const lang = targetLangName || '简体中文';

  const systemInstruction = [
    `读者正在对照左侧原版 PDF 读论文，请用自然流畅的${lang}直接帮读者看懂这张${kind === 'table' ? '表格' : '图表'}。`,
    kind === 'table'
      ? '不需要逐字翻译表注，也不要把原表整张照抄成大表格；把表注意思、表头与指标含义（含数值高低方向）、表内符号/缩写标注以及最值得关注的结论自然讲清楚即可。'
      : '不需要逐字翻译图注；结合图面内容与图注，把这张图在展示什么、结构/坐标轴或子图关系、关键符号与缩写，以及读懂它的要点自然讲清楚即可。',
    '像懂行的同行当面讲解一样娓娓道来，不必套用死板的分节模板，不要开场寒暄；言简意赅、重点突出，篇幅控制在 250~450 字左右方便快速扫读。',
    ANSWER_MATH_RULE,
    '代码函数名或含下划线的程序标识符（如 `open_gripper()`、`best_grasp_cam`）必须用反引号 `...`，切勿写成 `$...$`。'
  ].join('\n');

  const userParts: string[] = [];
  userParts.push(
    usedVision
      ? `请结合截图帮我看懂第 ${options.page || '?'} 页的 ${label}（下方附有文本层提取的辅助信息，若有差异以图片为准）。`
      : `请帮我看懂第 ${options.page || '?'} 页的 ${label}。`
  );

  const cap = String(options.captionText || '').trim();
  if (cap) {
    userParts.push(`图注/表注：\n${cap.slice(0, 1800)}`);
  }

  const md = String(options.tableMarkdown || '').trim();
  if (md) {
    // 已附带原图截图时只需提供精简表头与前几行参考，避免上万字符拖慢首字响应
    userParts.push(`提取的表格文本参考：\n${md.slice(0, usedVision ? 2000 : 5500)}`);
  }

  const labels = Array.isArray(options.figureLabels)
    ? options.figureLabels.map(s => String(s || '').trim()).filter(Boolean)
    : [];
  if (labels.length > 0) {
    userParts.push(`图内提取标签：${labels.slice(0, usedVision ? 30 : 60).join(' | ').slice(0, usedVision ? 1200 : 2500)}`);
  }

  const pageCtx = String(options.pageContext || '').trim();
  if (pageCtx) {
    userParts.push(`同页正文上下文：\n${pageCtx.slice(0, usedVision ? 1600 : 3200)}`);
  }

  return {
    systemInstruction,
    userPrompt: userParts.join('\n\n')
  };
}

/**
 * 解析视觉模型返回的整页图表/表格包围框 JSON（0..1000 归一化左上原点坐标 [x0, y0, x1, y1]）。
 * 容忍 ```json 围栏、0..1 小数坐标、颠倒坐标以及近乎重复的框，确保不会把脏框传回前端。
 */
export function parseVisionChartLocateResponse(raw: string): VisionChartBox[] {
  let text = String(raw || '').trim();
  if (!text) return [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    const objStart = text.indexOf('{');
    const objEnd = text.lastIndexOf('}');
    const arrStart = text.indexOf('[');
    const arrEnd = text.lastIndexOf(']');
    if (objStart >= 0 && objEnd > objStart) {
      try {
        parsed = JSON.parse(text.slice(objStart, objEnd + 1));
      } catch {}
    }
    if (!parsed && arrStart >= 0 && arrEnd > arrStart) {
      try {
        parsed = JSON.parse(text.slice(arrStart, arrEnd + 1));
      } catch {}
    }
  }
  if (!parsed) return [];
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.charts)
    ? parsed.charts
    : Array.isArray(parsed.items)
    ? parsed.items
    : Array.isArray(parsed.regions)
    ? parsed.regions
    : [];

  const clamp = (n: number) => Math.max(0, Math.min(1000, Math.round(n)));
  const iou = (a: [number, number, number, number], b: [number, number, number, number]): number => {
    const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
    const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
    const inter = ix * iy;
    if (inter <= 0) return 0;
    const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
    const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
    return inter / Math.max(1, areaA + areaB - inter);
  };

  const out: VisionChartBox[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawBox = Array.isArray(item.box) ? item.box : Array.isArray(item.bbox) ? item.bbox : null;
    if (!rawBox || rawBox.length < 4) continue;
    let nums = rawBox.slice(0, 4).map((v: any) => Number(v));
    if (!nums.every((n: number) => Number.isFinite(n))) continue;
    // 兼容模型偶发输出 0..1 归一化浮点坐标
    if (Math.max(...nums) <= 1.05 && Math.min(...nums) >= 0) {
      nums = nums.map((n: number) => n * 1000);
    }
    const x0 = clamp(Math.min(nums[0], nums[2]));
    const x1 = clamp(Math.max(nums[0], nums[2]));
    const y0 = clamp(Math.min(nums[1], nums[3]));
    const y1 = clamp(Math.max(nums[1], nums[3]));
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 35 || h < 20) continue;
    if (w > 995 && h > 960) continue;

    const rawLabel = String(item.label || item.name || item.title || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    const rawKind = String(item.kind || item.type || '').toLowerCase().trim();
    const isTable =
      rawKind === 'table' ||
      /^(?:(?:extended\s+data|supplement(?:ary|al)?|si)\s+)?(?:tab(?:le)?s?\.?|表)\b/i.test(rawLabel);
    const kind: 'figure' | 'table' = isTable ? 'table' : 'figure';
    const label = rawLabel || (kind === 'table' ? 'Table' : 'Figure');
    const box: [number, number, number, number] = [x0, y0, x1, y1];

    const dupIdx = out.findIndex((existing) => iou(existing.box, box) >= 0.85);
    if (dupIdx >= 0) {
      if (label.length > out[dupIdx].label.length) {
        out[dupIdx] = { kind, label, box };
      }
      continue;
    }
    out.push({ kind, label, box });
    if (out.length >= 12) break;
  }
  return out;
}

const EN_LANGS: Record<string, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文',
  'en': '英文',
  'ja': '日语',
  'ko': '韩语',
  'de': '德语',
  'fr': '法语'
};

function langName(code?: string): string {
  const c = (code || 'zh-CN').trim();
  return EN_LANGS[c] || c;
}

function isUsable(s: string | undefined): boolean {
  return !!s && !!s.trim() && !s.startsWith('[未能') && !s.startsWith('[翻译出错');
}

/** 极简并发闸门：把整页 30 个并行请求压到可控并发，避免触发 429 后整体退化 */
class ConcurrencyGate {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

/** 可被 AbortSignal 立即打断的等待 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new LlmError({ kind: 'aborted', apiMessage: '请求已取消' }));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmError({ kind: 'aborted', apiMessage: '请求已取消' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 对瞬时服务端过载（HTTP 503/502/500）、限流（429）或短暂网络抖动做退避重试。
 * 若流式响应已经开始吐字（canRetry 返回 false），则绝不重复重试以免内容重叠。
 */
export async function retryTransientLlm<T>(
  fn: (attempt: number) => Promise<T>,
  opts: {
    signal?: AbortSignal;
    maxRetries?: number;
    delaysMs?: number[];
    canRetry?: () => boolean;
    onRetry?: (attempt: number, err: LlmError, delayMs: number) => void;
  } = {}
): Promise<T> {
  const maxRetries = Math.max(0, opts.maxRetries ?? 2);
  const delays = opts.delaysMs && opts.delaysMs.length > 0 ? opts.delaysMs : [1200, 2500];
  let lastErr: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err: any) {
      lastErr = err;
      const errKind = err && (err instanceof LlmError || err.name === 'LlmError') ? String(err.kind || '') : '';
      const isTransient = errKind === 'server' || errKind === 'rate-limit' || errKind === 'network';
      const allowed = !opts.canRetry || opts.canRetry();
      if (!isTransient || !allowed || attempt >= maxRetries || opts.signal?.aborted) {
        throw err;
      }
      const delayMs = delays[Math.min(attempt, delays.length - 1)];
      opts.onRetry?.(attempt + 1, err, delayMs);
      await sleepAbortable(delayMs, opts.signal);
    }
  }
  throw lastErr;
}

/** 同内容去重：同一段落在多处同时触发翻译时只打一次 API */
function contentKey(text: string, lang: string, model: string): string {
  // FNV-1a 32bit + 长度，避免旧版"前 28 字符"签名导致的不同段落碰撞
  let h = 0x811c9dc5;
  const s = `${lang}|${model}|${text}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}-${s.length}`;
}

export class PaperTranslator {
  private cache: Map<string, string> = new Map();
  private paraCache: Map<string, ParagraphTranslation> = new Map();
  private inflight: Map<string, Promise<ParagraphTranslation>> = new Map();
  private gate: ConcurrencyGate;
  private log: (msg: string) => void;
  /** 页面文本索引（page -> 段落数组），用于 AI 问答注入全文上下文 */
  private pageTextIndex: Map<number, { type: string; text: string }[]> = new Map();
  /** 正在进行的 AI 问答，用于取消 */
  private aiRequests: Map<string, AbortController> = new Map();
  /** 正在进行的图表解读请求，用于取消 */
  private chartRequests: Map<string, AbortController> = new Map();
  /** 正在进行的图表视觉定位请求，用于取消 */
  private chartLocateRequests: Map<string, AbortController> = new Map();
  /** 图表解读并发闸门：2 路并行兼顾速度与 DeepSeek 并发稳定性（防 503 拥堵） */
  private chartGate: ConcurrencyGate = new ConcurrencyGate(2);
  /** 视觉图表定位并发闸门：单路串行避免并发打爆视觉端点 */
  private locateGate: ConcurrencyGate = new ConcurrencyGate(1);

  constructor(log?: (msg: string) => void) {
    this.log = log || ((m: string) => console.log(`[Translator] ${m}`));
    const cfg = vscode.workspace.getConfiguration('academicReader');
    const limit = Math.max(1, Math.min(8, cfg.get<number>('translateConcurrency', 3)));
    this.gate = new ConcurrencyGate(limit);
  }

  private cfg(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('academicReader');
  }

  public getGeminiKey(_config?: vscode.WorkspaceConfiguration): string {
    return '';
  }

  /** 用户配置的翻译模型 */
  private translationModel(): string {
    const raw = (this.cfg().get<string>('modelName', 'deepseek-chat') || '').trim();
    return raw || DEFAULT_TRANSLATION_MODEL;
  }

  private assistantModel(): string {
    const raw = (this.cfg().get<string>('aiModel', '') || '').trim();
    return raw || this.translationModel();
  }

  private thinkingConfig(): object | undefined {
    return undefined;
  }

  private assistantThinkingConfig(): object | undefined {
    return undefined;
  }

  private fallbackChain(): string[] {
    return KNOWN_GOOD_MODELS.slice();
  }

  public listModels(force = false): Promise<string[]> {
    return listAvailableModels(this.getGeminiKey(), force);
  }

  // ==========================================================================
  // 段落翻译：一次请求拿到「整段译文 + 严格逐句译文」
  // ==========================================================================

  public async translateParagraph(
    text: string,
    sentences: string[],
    targetLang?: string,
    opts?: {
      /**
       * 强制送翻，跳过 looksNonProse 短路。
       *
       * 【为什么需要】2026-10-04 实测：论文标题（"Associating Objects with Transformers for"，
       * 41 字符）与摘要标题（"Abstract"）都被 looksNonProse 判成"非叙述内容"原样保留，
       * 于是界面上的"译文"就是英文原文 —— 用户看到的就是"该翻的没翻"。
       * 判据本身是为"图表标签簇"设计的，而短字符串（<60 字符）在它眼里一律是标签，
       * 所以对**已经由版面/视觉确认是标题、摘要、章节标题**的段落，直接开这条路。
       */
      forceTranslate?: boolean;
      /**
       * 强制重新请求：点「重新翻译 / 重新尝试逐句对齐」时必须绕过 host 的内存缓存。
       * 旧实现只清了 webview 侧缓存，宿主 `paraCache` 仍返回上一次的未对齐结果，
       * 于是按钮点多少次都是同一张卡（用户反馈"怎么老是这样"）。
       */
      force?: boolean;
    }
  ): Promise<ParagraphTranslation> {
    const trimmed = (text || '').trim();
    if (!trimmed) {
      return { translation: '', sentences: [], aligned: true, mode: 'sentence-json' };
    }

    const cfg = this.cfg();
    const lang = targetLang || cfg.get<string>('targetLanguage', 'zh-CN');
    const service = cfg.get<string>('translationService', 'openai-compatible');

    // 仅当整段完全没有可翻译的自然语言词汇（如纯 URL/DOI、纯编号/子图符号 "(a) (b)"、纯公式占位符）时才原样保留；
    // 任何含真实英文词汇的短句、冒号引导句（"Specifically, the loss is:" / "where:"）、被公式切开的半句、
    // 含大写模型名/数据集名的短句，一律送去翻译，彻底杜绝"误判直接返回英文原文"！
    if (!opts?.forceTranslate && this.isPureUntranslatableToken(trimmed)) {
      return {
        translation: trimmed,
        sentences: sentences.length === 1 ? [trimmed] : [],
        aligned: true,
        mode: sentences.length === 1 ? 'sentence-json' : 'unaligned',
        note: '纯链接/编号/符号，原样保留'
      };
    }

    // 缓存与并发去重对所有引擎生效。
    const engineKey =
      service === 'openai-compatible' ? (cfg.get<string>('modelName', '') || 'default') : 'builtin';
    const key = contentKey(trimmed, lang, `${service}:${engineKey}`);

    const cached = this.paraCache.get(key);
    if (cached && !opts?.force) return cached;
    if (cached && opts?.force) {
      // 强制重译：连宿主内存缓存一起丢掉，否则点按钮只会拿回同一份旧结果
      this.paraCache.delete(key);
    }

    const running = this.inflight.get(key);
    if (running) return running;

    const task = this.gate.run(() =>
      this.translateWithService(trimmed, sentences || [], lang, service)
    );
    this.inflight.set(key, task);
    try {
      const result = await task;
      this.paraCache.set(key, result);
      return result;
    } finally {
      this.inflight.delete(key);
    }
  }

  /**
   * 严格判定：是否**完全不含可翻译的自然语言单词**（仅纯 URL/DOI、纯数字标点、纯 `⟦M1⟧` 占位符或 `(a) (b)`）。
   * 绝不再按 `< 60 字符`、`无句号`、`大写词占比 > 0.5` 拦截正常学术短句！
   */
  public isPureUntranslatableToken(text: string): boolean {
    const t = (text || '').trim();
    if (!t) return true;
    // 纯 URL 或纯 DOI
    if (/^(?:https?:\/\/\S+|www\.\S+|doi:\s*10\.\d{4,}\/\S+|10\.\d{4,}\/\S+)$/i.test(t)) {
      return true;
    }
    // 剥除公式占位符 ⟦M1⟧ / ⟦...⟧、URL、引用编号 [1, 2]、子图编号 (a) (b) 后检查是否还有自然语言单词
    const stripped = t
      .replace(/⟦[^⟧]*⟧/g, ' ')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\[\s*\d+(?:\s*[,–\-]\s*\d+)*\s*\]/g, ' ')
      .replace(/\(\s*[a-z0-9]{1,3}\s*\)/gi, ' ');
    if (this.countCjk(stripped) > 0) return false;
    const realWords = (stripped.match(/[A-Za-z]{2,}/g) || []).filter(
      w => !/^(?:px|pt|cm|mm|ms|hz|khz|mhz|ghz|gb|mb|kb|fps)$/i.test(w)
    );
    return realWords.length === 0;
  }

  /**
   * 判断一段内容是否"不是叙述性正文"——人名名单、机构、图表标签、公式片段。
   * 这类内容翻不翻都一样，送去翻译只会换来一句"照抄原文"和一次红色报错。
   */
  public looksNonProse(text: string): boolean {
    const t = (text || '').trim();
    if (!t) return false;
    // 以句末标点收尾 → 当作正文，照常翻译
    if (/[.!?。！？]["'”’)\]]?\s*$/.test(t)) return false;
    // 章节标题（"2. Related Work" / "III. Method"）照常翻译
    if (/^(\d+(\.\d+)*\.?|[IVXLC]+\.)\s+\S/.test(t)) return false;
    if (t.length > 60 && !/[.!?。！？]/.test(t)) return !this.looksLikeClauseRun(t);
    if (t.length > 200) return false;

    const words = (t.match(/[A-Za-z][A-Za-z'\-]*/g) || []).length;
    if (words < 3) return true; // "Figure 2"、"(a) (b)" 这类
    const proper = (t.match(/\b[A-Z][a-z]+\b/g) || []).length;
    if (proper / Math.max(1, words) > 0.5) return true; // 大写词占多数 → 名单/机构
    return t.length < 60; // 短且无句末标点 → 标签
  }

  private looksLikeClauseRun(text: string): boolean {
    const t = (text || '').trim().toLowerCase();
    if (!t.includes(',') && !t.includes(';') && !t.includes(':')) return false;
    const count = (t.match(/\b(the|a|an|in|on|at|of|for|with|by|from|to|as|we|can|is|are|was|were|be|this|that|which|where)\b/g) || []).length;
    return count >= 2;
  }

  /**
   * 自愈清理历史遗留的"假译文"缓存（旧版 `looksNonProse` 误判把英文原文写进 `paperData.translations` 的条目）。
   *
   * 覆盖：
   *   ① alignment.note 含 "未调用翻译接口" 的所有历史短路条目（无论长短，包括 <60 字的引导句）；
   *   ② 目标语言是中文（`zh*`），但缓存译文里 **0 个汉字** 且含有 >=2 个真实英文单词（排除纯 URL/DOI）。
   */
  public pruneStaleNonProseCache(data: {
    translations?: Record<string, string>;
    sentenceTranslations?: Record<string, string[]>;
    alignment?: Record<string, { note?: string }>;
  }): number {
    if (!data || typeof data !== 'object') return 0;
    let lang = 'zh-CN';
    try {
      lang = this.cfg().get<string>('targetLanguage', 'zh-CN') || 'zh-CN';
    } catch {
      /* 配置读不到就按默认的中文处理 */
    }
    if (!lang.startsWith('zh')) return 0;

    const align = data.alignment || {};
    const allKeys = new Set<string>([
      ...Object.keys(data.translations || {}),
      ...Object.keys(align)
    ]);
    const stale = Array.from(allKeys).filter(k => {
      const note = String((align[k] && align[k].note) || '');
      const whole = (data.translations && data.translations[k]) || '';
      const perSentence = ((data.sentenceTranslations && data.sentenceTranslations[k]) || []).join(' ');
      const text = (whole || perSentence).trim();
      if (!text) return false;
      if (this.isPureUntranslatableToken(text)) return false;

      const stripped = this.stripLatexForCounting(text);
      if (this.countCjk(stripped) > 0) return false;
      // 曾被旧版误判"未调用翻译接口"而直接缓存原文的条目（包含 <60 字引导句与小标题）必须清除重翻
      if (note.includes('未调用翻译接口')) return true;
      const enWords = (stripped.match(/[A-Za-z]{2,}/g) || []).length;
      // 仅清理确实是叙述性散文/从句却被存成纯英文的假译文；合法保留的纯表头/标题不予误删
      return !this.looksNonProse(text) && (this.looksLikeClauseRun(text) || (/[.!?]\s*$/.test(text) && enWords >= 4));
    });
    stale.forEach(k => {
      if (data.translations) delete data.translations[k];
      if (data.sentenceTranslations) delete data.sentenceTranslations[k];
      if (data.alignment) delete data.alignment[k];
    });
    return stale.length;
  }

  /**
   * 批量翻译：把同一页的多个段落合并成**一次** API 请求。
   *
   * 为什么需要它：免费档 API Key 的真正瓶颈是「每分钟请求数(RPM)」。
   * 逐段翻译时一页 20 段就是 20 次请求，必然触发 429，而重试退避又把每次都拖慢几秒——
   * 用户感受到的就是"越翻越慢"。合并成 4 段一次请求，请求数直接降到 1/4。
   *
   * 返回数组与 inputs 一一对应；某一项是 Error 表示该段需要单独重试/上报。
   */
  public async translateParagraphsBatch(
    inputs: { text: string; sentences: string[]; forceTranslate?: boolean; force?: boolean }[],
    targetLang?: string
  ): Promise<(ParagraphTranslation | Error)[]> {
    const cfg = this.cfg();
    const lang = targetLang || cfg.get<string>('targetLanguage', 'zh-CN');

    const results: (ParagraphTranslation | Error | null)[] = inputs.map(() => null);

    const CONCURRENCY = 3;
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= inputs.length) return;
        try {
          results[i] = await this.translateParagraph(inputs[i].text, inputs[i].sentences, lang, {
            forceTranslate: inputs[i].forceTranslate,
            force: inputs[i].force
          });
        } catch (e: any) {
          results[i] = e instanceof Error ? e : new Error(String(e));
        }
      }
    };
    await Promise.all(new Array(Math.min(CONCURRENCY, inputs.length)).fill(0).map(() => worker()));
    return results as (ParagraphTranslation | Error)[];
  }

  /** 一次请求翻译多个段落；返回 null 表示该段需要单独重试 */
  private async doTranslateBatch(
    batch: { text: string; sentences: string[] }[],
    lang: string,
    apiKey: string,
    model: string
  ): Promise<(ParagraphTranslation | null)[]> {
    const target = langName(lang);
    const K = batch.length;
    const expected = batch.map(b => (b.sentences || []).length);

    const body = batch
      .map((b, i) => {
        const list = (b.sentences || []).map((s, j) => `[${i + 1}.${j + 1}] ${s}`).join('\n');
        return `【第 ${i + 1} 段】共 ${expected[i]} 句\n${list}`;
      })
      .join('\n\n');

    const prompt = `下面是一篇学术论文同一页的 ${K} 个段落。请逐段翻译为${target}，并给出每段的逐句译文。

${body}

【输出要求】
返回一个 JSON 对象，形如 {"items":[ … ]}。
"items" 数组**必须恰好 ${K} 个元素**，顺序与上面段落顺序一致。每项包含：
- "index"：段号，从 1 开始
- "translation"：该段整段连贯、严谨的中文学术译文
- "sentences"：该段逐句译文数组，**长度必须等于该段标注的句数**，第 j 项只对应第 j 句，不得合并或拆分

【翻译铁律】（逐条遵守，违反任何一条都算不合格）
1. **忠实优先于流畅**：不得增删原意，不得省略限定词（all / only / not / may / must 等），
   不得改变逻辑关系（因果、转折、条件、让步）。宁可句子长一点，也不要漏掉信息。
2. **必须换成中文语序，禁止照搬英文语序**。典型错误：把英语的后置状语原样拖到句尾，
   写出「……，给定引导信息。」这种悬空状语。时间/条件/方式/伴随状语要按中文习惯前置，
   长句按中文习惯拆分重组。
3. **术语不得生造直译**。带连字符、或含 -agnostic / -free / -invariant / -aware / -based 等构词的专业术语，
   中文译法后**必须用括号附上英文原词**（例：与目标类别无关（object-agnostic））。
   拿不准中文译法时就直接保留英文原词，**不要硬译成中文生造词**。
   反例：把 object-agnostic 单独译成"对象无关"——中文没有这个说法，读者既无法理解也无法查证原文。
   有通行译法的术语（如 key-value addressing → 键值寻址）用通行译法，并同样附一次原文。
4. ${FORMULA_LATEX_RULE}；必须输出中文译文，绝对不要复制英文原文；
   只输出 JSON，不要任何解释。`;

    let res;
    try {
      res = await generate(
        apiKey,
        {
          model,
          fallbackModels: this.fallbackChain(),
          systemInstruction:
            '你是世界顶尖学术期刊的专业文献翻译专家，输出必须是严格合法的 JSON，且逐句译文与原文严格一一对应。',
          turns: [{ role: 'user', text: prompt }],
          temperature: 0.2,
          maxOutputTokens: 16384,
          jsonSchema: this.batchSchema(K),
          thinkingConfig: this.thinkingConfig(),
          idleTimeoutMs: 60000,
          totalTimeoutMs: 240000
        },
        this.log
      );
    } catch (err: any) {
      // schema 不被支持时降级为纯提示词约束
      if (err instanceof LlmError && err.kind === 'invalid-request') {
        this.log(`批量 JSON schema 被拒绝（${err.apiMessage}），改用宽松模式重试`);
        res = await generate(
          apiKey,
          {
            model,
            fallbackModels: this.fallbackChain(),
            systemInstruction: '你是学术翻译专家，只输出严格合法的 JSON 对象。',
            turns: [{ role: 'user', text: prompt }],
            temperature: 0.2,
            maxOutputTokens: 16384,
            thinkingConfig: this.thinkingConfig(),
            idleTimeoutMs: 60000,
            totalTimeoutMs: 240000
          },
          this.log
        );
      } else {
        throw err;
      }
    }

    const note = this.fallbackNote(res);
    const raw = (res.text || '').trim();
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim());
    } catch {
      const a = raw.indexOf('{');
      const b = raw.lastIndexOf('}');
      if (a >= 0 && b > a) {
        try {
          parsed = JSON.parse(raw.slice(a, b + 1));
        } catch {}
      }
    }

    const out: (ParagraphTranslation | null)[] = batch.map(() => null);
    const items = parsed && Array.isArray(parsed.items) ? parsed.items : null;
    if (!items) {
      this.log('批量返回无法解析为 {items:[…]}，整批转逐段重试');
      return out;
    }

    items.forEach((item: any) => {
      const idx = Number(item && item.index) - 1;
      if (!(idx >= 0 && idx < K)) return;
      const n = expected[idx];
      const translation = typeof item.translation === 'string' ? item.translation.trim() : '';
      const sentences = Array.isArray(item.sentences)
        ? item.sentences.map((v: any) => String(v == null ? '' : v).trim())
        : [];

      if (n <= 1) {
        if (!isUsable(translation)) return;
        if (this.checkTranslationSanity(batch[idx].text, translation, lang)) return;
        const key = contentKey(batch[idx].text.trim(), lang, res.model);
        const r: ParagraphTranslation = {
          translation,
          sentences: n === 1 ? [translation] : [],
          aligned: true,
          mode: n === 1 ? 'sentence-json' : 'unaligned',
          model: res.model,
          note
        };
        this.paraCache.set(key, r);
        out[idx] = r;
        return;
      }

      if (sentences.length !== n || !sentences.every(isUsable)) return;
      if (!isUsable(translation)) return;
      if (
        this.checkTranslationSanity(batch[idx].text, translation, lang) ||
        this.checkTranslationSanity(batch[idx].text, sentences.join(' '), lang)
      ) {
        return;
      }
      const key = contentKey(batch[idx].text.trim(), lang, res.model);
      const r: ParagraphTranslation = {
        translation,
        sentences,
        aligned: true,
        mode: 'sentence-json',
        model: res.model,
        note
      };
      this.paraCache.set(key, r);
      out[idx] = r;
    });

    const okCount = out.filter(Boolean).length;
    this.log(`批量翻译：${K} 段中 ${okCount} 段一次成功，其余将逐段重试`);
    return out;
  }

  private batchSchema(k: number): object {
    return {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              index: { type: 'integer' },
              translation: { type: 'string' },
              sentences: { type: 'array', items: { type: 'string' } }
            },
            required: ['index', 'translation', 'sentences']
          },
          minItems: k,
          maxItems: k
        }
      },
      required: ['items']
    };
  }

  private async doTranslateParagraph(
    text: string,
    sentences: string[],
    lang: string
  ): Promise<ParagraphTranslation> {
    const apiKey = this.getGeminiKey();
    if (!apiKey) throw new LlmError({ kind: 'no-key' });

    const model = this.translationModel();
    const target = langName(lang);
    const N = sentences.length;

    // 无句子信息（极短段落或切句失败）：只求整段译文
    if (N <= 1) {
      const res = await generate(
        apiKey,
        {
          model,
          fallbackModels: this.fallbackChain(),
          systemInstruction: `你是世界顶尖学术期刊的专业文献翻译专家。只输出译文正文，不要输出任何解释、备选或引用块。`,
          turns: [
            {
              role: 'user',
              text: `请将下面的学术英文内容翻译为${target}，保持术语准确、符合中文学术写作规范；${FORMULA_LATEX_RULE}；文献引用编号（如 [1]、Smith et al.）原样保留：\n\n${text}`
            }
          ],
          temperature: 0.2,
          maxOutputTokens: 8192,
          thinkingConfig: this.thinkingConfig(),
          idleTimeoutMs: 60000,
          totalTimeoutMs: 180000
        },
        this.log
      );
      const t = this.cleanTranslation(res.text);
      if (!t) throw new LlmError({ kind: 'empty', model: res.model, apiMessage: '整段翻译返回空' });
      return {
        translation: t,
        sentences: N === 1 ? [t] : [],
        aligned: true,
        mode: N === 1 ? 'sentence-json' : 'unaligned',
        model: res.model,
        note: this.fallbackNote(res)
      };
    }

    // 主路径：JSON schema 强约束，一次拿到整段 + 严格 N 条逐句译文
    let mismatch: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const schema = attempt === 0 ? this.sentenceSchema(N) : this.sentenceSchemaLoose(N);
      const correction =
        attempt === 0
          ? ''
          : `\n\n注意：上一次输出不合格（${mismatch}）。这一次请务必让 "sentences" 数组恰好包含 ${N} 个元素，每个元素对应下面一句英文，不得合并、不得拆分、不得遗漏；并且必须输出**中文译文**，绝对不要把英文原文复制回来。`;

      let res;
      try {
        res = await generate(
          apiKey,
          {
            model,
            fallbackModels: this.attemptFallback(attempt),
            systemInstruction: `你是世界顶尖学术期刊的专业文献翻译专家。你的输出必须是严格合法的 JSON，且逐句译文与原文句子严格一一对应。`,
            turns: [
              {
                role: 'user',
                text: `请把下面这段英文学术论文内容翻译为${target}。

【英文原句，共 ${N} 句】
${sentences.map((s, i) => `[${i + 1}] ${s}`).join('\n')}

【输出要求】
1. "translation"：整段连贯、严谨的中文学术译文（不要逐句拼贴，要通顺）。
2. "sentences"：逐句译文数组，长度**必须恰好为 ${N}**。第 i 项只能对应第 i 句英文，一句对一句，不得合并或拆分。
3. 同一段落内的人称代词、术语译法保持前后一致（如 "the model" 统一译法）。
4. ${FORMULA_LATEX_RULE}。
5. 只输出 JSON，不要任何解释。

【翻译铁律】
- **忠实优先于流畅**：不增删原意，不漏掉限定词（all / only / not / may / must 等），不改变逻辑关系。
- **必须换成中文语序，禁止照搬英文语序**：不要把英语的后置状语原样拖到句尾，
  写出「……，给定引导信息。」这类悬空状语；状语按中文习惯前置，长句按中文习惯重组。
- **术语不得生造直译**：带连字符、或含 -agnostic / -free / -invariant / -aware / -based 等构词的专业术语，
  中文译法后**必须用括号附上英文原词**（例：与目标类别无关（object-agnostic））。
  拿不准中文译法时直接保留英文原词，不要硬译成中文生造词。
  反例：把 object-agnostic 单独译成"对象无关"（中文无此说法，读者无法理解也无法查证）。${correction}`
              }
            ],
            temperature: 0.2,
            maxOutputTokens: 8192,
            jsonSchema: schema,
            thinkingConfig: this.thinkingConfig(),
            idleTimeoutMs: 60000,
            totalTimeoutMs: 180000
          },
          this.log
        );
      } catch (err: any) {
        // schema 不被支持（部分模型对 minItems/propertyOrdering 挑剔）→ 降级重试
        if (attempt === 0 && err instanceof LlmError && err.kind === 'invalid-request') {
          this.log(`JSON schema 被拒绝（${err.apiMessage}），改用宽松 schema 重试`);
          mismatch = 'JSON schema 不被该模型支持';
          continue;
        }
        throw err;
      }

      const parsed = this.parseSentenceJson(res.text, N);
      if (parsed.ok) {
        // 旧版只校验句数，模型把英文原样吐回来也会被当成"翻译成功"直接显示。
        // 这里补上语言/照搬校验，不合格就带着原因重试。
        const bad =
          this.checkTranslationSanity(text, parsed.translation, lang) ||
          this.checkTranslationSanity(text, parsed.sentences.join(' '), lang) ||
          // 术语硬译校验：object-agnostic 被译成"对象无关"这类生造词，读者既读不懂也查不到原文。
          // 提示词压不住（实测反复重试仍会硬译），所以用代码定向校验 + 带原因的定向重试。
          this.checkTermFidelity(text, `${parsed.translation} ${parsed.sentences.join(' ')}`);
        if (!bad) {
          return {
            translation: parsed.translation,
            sentences: parsed.sentences,
            aligned: true,
            mode: 'sentence-json',
            model: res.model,
            note: this.fallbackNote(res)
          };
        }
        mismatch = bad;
        this.log(`译文质量校验未通过：${bad}，准备重试`);
      } else {
        mismatch = parsed.reason;
      }

      this.log(`段落逐句翻译不合格：${mismatch}，准备重试`);
    }

    // 降级 1：逐句独立翻译（把整段作为上下文喂进去，保住指代与术语，同时保证 1:1 对齐）
    this.log('JSON 逐句对齐两次均失败，降级为「带段落上下文的逐句翻译」');
    const perSentence = await this.translateSentenceBySentence(sentences, text, lang, apiKey, model);
    if (perSentence) {
      const bad = this.checkTranslationSanity(text, perSentence.join(' '), lang);
      if (!bad) {
        return {
          translation: perSentence.join(' '),
          sentences: perSentence,
          aligned: true,
          mode: 'per-sentence',
          model,
          note: '整段 JSON 对齐未成功，已改用逐句翻译（每句都带整段上下文，仍严格一一对应）'
        };
      }
      this.log(`逐句译文质量校验未通过：${bad}`);
    }

    // 降级 2：只给整段译文，如实标记未对齐——绝不用"按标点猜切分"的方式伪造句对。
    // translateText 内部同样会做语言校验：若整段译文也是照搬原文，它会抛错如实上报，
    // 而不是把英文当成"中文译文"显示出来。
    const whole = await this.translateText(text, lang);
    const bySentenceCount = this.alignBySentenceCount(whole, N);
    if (bySentenceCount) {
      return {
        translation: whole,
        sentences: bySentenceCount,
        aligned: true,
        mode: 'paragraph-split',
        model,
        note: '逐句 JSON 未对齐，已按整段译文的中文句数与英文一一对应'
      };
    }
    return {
      translation: whole,
      sentences: [],
      aligned: false,
      mode: 'unaligned',
      model,
      note: '逐句对齐失败，仅提供整段译文（不再用标点猜测拆分，避免出现张冠李戴的句对）'
    };
  }

  private attemptFallback(attempt: number): string[] {
    // 第一次尝试不额外扩散候选（避免一次重试放大成多次调用）
    return attempt === 0 ? this.fallbackChain() : [];
  }

  private fallbackNote(res: { model: string; fellBackFrom?: { model: string; reason: string }[] }): string | undefined {
    if (!res.fellBackFrom || res.fellBackFrom.length === 0) return undefined;
    const detail = res.fellBackFrom.map(f => `${f.model}（${f.reason}）`).join('、');
    return `已回退到 ${res.model}；跳过：${detail}`;
  }

  private sentenceSchema(n: number): object {
    return {
      type: 'object',
      properties: {
        translation: { type: 'string' },
        sentences: {
          type: 'array',
          items: { type: 'string' },
          minItems: n,
          maxItems: n
        }
      },
      required: ['translation', 'sentences'],
      propertyOrdering: ['translation', 'sentences']
    };
  }

  private sentenceSchemaLoose(n: number): object {
    return {
      type: 'object',
      properties: {
        translation: { type: 'string' },
        sentences: { type: 'array', items: { type: 'string' } }
      },
      required: ['translation', 'sentences']
    };
  }

  /**
   * 解析逐句 JSON。ok:false 时给出人话原因（用于重试提示）。
   */
  private parseSentenceJson(
    raw: string,
    n: number
  ): { ok: true; translation: string; sentences: string[] } | { ok: false; reason: string } {
    let text = (raw || '').trim();
    if (!text) return { ok: false, reason: '返回内容为空' };

    // 容错：剥掉模型可能套上的 ```json 围栏
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) text = fence[1].trim();

    let obj: any;
    try {
      obj = JSON.parse(text);
    } catch {
      const first = text.indexOf('{');
      const last = text.lastIndexOf('}');
      if (first >= 0 && last > first) {
        try {
          obj = JSON.parse(text.slice(first, last + 1));
        } catch {
          return { ok: false, reason: 'JSON 解析失败' };
        }
      } else {
        return { ok: false, reason: 'JSON 解析失败' };
      }
    }

    // 模型偶尔直接返回数组
    if (Array.isArray(obj)) {
      const arr: string[] = obj.map((v: any) => String(v == null ? '' : v).trim());
      if (arr.length !== n) return { ok: false, reason: `返回了 ${arr.length} 句译文，应为 ${n} 句` };
      if (!arr.every(isUsable)) return { ok: false, reason: '存在空白或失败的句子译文' };
      return { ok: true, translation: arr.join(' '), sentences: arr };
    }

    if (!obj || typeof obj !== 'object') return { ok: false, reason: '返回的不是 JSON 对象' };

    const translation = typeof obj.translation === 'string' ? obj.translation.trim() : '';
    if (!Array.isArray(obj.sentences)) return { ok: false, reason: '缺少 sentences 数组' };

    const arr: string[] = obj.sentences.map((v: any) => String(v == null ? '' : v).trim());
    if (arr.length !== n) return { ok: false, reason: `返回了 ${arr.length} 句译文，应为 ${n} 句` };
    if (!arr.every(isUsable)) return { ok: false, reason: '存在空白或失败的句子译文' };

    // 整段译文缺失但有逐句译文：用逐句拼接兜底（仍是真实译文）
    return { ok: true, translation: translation || arr.join(' '), sentences: arr };
  }

  /**
   * 逐句翻译，但每句都把整段原文作为上下文一起发送：
   * 既保证严格 1:1 对齐，又不会丢掉跨句指代与术语一致性。
   */
  private async translateSentenceBySentence(
    sentences: string[],
    fullParagraph: string,
    lang: string,
    apiKey: string,
    model: string
  ): Promise<string[] | null> {
    const target = langName(lang);
    const out: string[] = [];
    try {
      for (let i = 0; i < sentences.length; i++) {
        const res = await this.gate.run(() =>
          generate(
            apiKey,
            {
              model,
              fallbackModels: this.fallbackChain(),
              systemInstruction: `你是世界顶尖学术期刊的专业文献翻译专家。只输出要求的那一句${target}译文，不要输出解释、编号或多余引号。${FORMULA_LATEX_RULE}`,
              turns: [
                {
                  role: 'user',
                  text: `下面是该句所在段落的完整原文（仅供你理解上下文与指代关系，**不要翻译它**）：

${fullParagraph}

现在只翻译该段落中的第 ${i + 1} 句，输出${target}译文（只输出这一句，不要编号）：
${sentences[i]}

【严格约束】
1. ${FORMULA_LATEX_RULE}。
2. 带连字符或含 -agnostic / -free / -invariant / -aware / -based 的专业术语，中文译名后必须用括号保留英文原词。
3. 只输出第 ${i + 1} 句的中文译文，不要复制英文原文，不要漏掉任何限定词或数字。`
                }
              ],
              temperature: 0.2,
              maxOutputTokens: 2048,
              thinkingConfig: this.thinkingConfig(),
              idleTimeoutMs: 45000,
              totalTimeoutMs: 120000
            },
            this.log
          )
        );
        const t = this.cleanTranslation(res.text);
        if (!isUsable(t)) return null;
        out.push(t);
      }
      return out.length === sentences.length ? out : null;
    } catch (err: any) {
      this.log(`逐句翻译失败：${err?.message}`);
      return null;
    }
  }

  private cleanTranslation(raw: string): string {
    let t = (raw || '').trim();
    if (t.startsWith('>')) t = t.replace(/^>\s*/gm, '').trim();
    if ((t.startsWith('“') && t.endsWith('”')) || (t.startsWith('"') && t.endsWith('"'))) {
      t = t.slice(1, -1).trim();
    }
    return t;
  }

  // ==========================================================================
  // 译文质量校验：防止模型把原文照抄回来（旧版只校验句数，直接照单全收）
  // ==========================================================================

  private countCjk(s: string): number {
    const m = (s || '').match(/[\u3400-\u4dbf\u4e00-\u9fff]/g);
    return m ? m.length : 0;
  }

  /**
   * 粗粒度相似度：用来抓"整段照搬原文"。
   * 注意：这个函数只在**低中文占比**的分支里被调用（见 checkTranslationSanity）。
   * 它按 [a-z0-9] 归一化，因此"中文译文"归一化后往往只剩零星几个拉丁/数字片段，
   * 极短片段一旦恰好出现在原文里（例如 "2"、"ai"），就会假阳性命中——
   * 所以这里要求最短可比长度，低于该长度直接判为"无法判断"。
   */
  private similarity(a: string, b: string): number {
    const norm = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const x = norm(a);
    const y = norm(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    const shortS = x.length <= y.length ? x : y;
    const longS = x.length <= y.length ? y : x;
    // 太短不足以判断（"2"、"ai" 这类片段几乎必然出现在任何英文里）
    if (shortS.length < 12) return 0;
    if (longS.includes(shortS)) return 1;
    let hit = 0;
    let total = 0;
    for (let i = 0; i + 12 <= shortS.length; i += 12) {
      total++;
      if (longS.includes(shortS.slice(i, i + 12))) hit++;
    }
    return total > 0 ? hit / total : 0;
  }

  /**
   * 译文是否可疑（未翻译/照搬原文/语言不符）。
   * 返回字符串表示可疑原因，返回 null 表示通过。
   */
  /**
   * 术语硬译校验：这类"英文构词 + 形容词后缀"的术语一旦被硬译成中文生造词，
   * 读者既无法理解、也无法拿去查证原文。
   * 实测（DeepSeek）即使提示词明确要求"必须附英文原词"，模型依然会写成"与对象无关"，
   * 所以这里用确定性校验兜底：译文里必须出现原术语本身（可带括号）。
   * @returns 不合格原因；合格返回 null
   */
  private checkTermFidelity(source: string, out: string): string | null {
    if (this.isProperNounOrCitationLike(source)) return null;
    const missing = missingRiskyTerms(source, out);
    if (missing.length === 0) return null;
    return `术语必须保留英文原词，但译文里缺少：${missing.join('、')}。请在中文译法后用括号附上该英文术语`;
  }

  /**
   * 判定文本是否属于「作者人名、机构地址、邮箱、参考文献或子图标签」等无需硬要求中文占比的内容。
   * 对此类内容，大模型原样保留或仅翻部分词属于正常行为，绝不能标为"疑似照搬原文 / 翻译失败"。
   */
  public isProperNounOrCitationLike(source: string): boolean {
    const s = (source || '').trim();
    if (!s) return false;
    const plain = this.stripLatexForCounting(s).trim();
    if (!plain) return true;

    const hasUrl = /https?:\/\/\S+|www\.\S+/i.test(s);
    const hasYear = /\b(?:19|20)\d{2}[a-d]?\b/.test(s);
    const hasVenueCue =
      /\b(?:et\s+al\.?|In\s+(?:CVPR|ICCV|ECCV|NeurIPS|ICML|ICLR|CoRL|RSS|ICRA|IROS|AAAI|ACL|EMNLP|IEEE|ACM|Conference|Proceedings|Advances\s+in)|arXiv(?:\s+preprint)?|Proc(?:eedings)?\s+of|Journal\s+of|Trans(?:actions)?\s+on|Advances\s+in\s+Neural|URL\b|pp\.|vol\.|revision\s+[0-9a-f]{5,})\b/i.test(
        s
      );
    const authorInitPairs = (
      s.match(/(?:^|[\s,(;])[A-Z][A-Za-z'\-]{1,22},\s+(?:[A-Z]\.(?:\s*-\s*[A-Z]\.|\s+[A-Z]\.)?)/g) || []
    ).length;

    // 1. 邮箱、纯 URL / DOI 行
    if (/\S+@\S+\.\S+/.test(s) && (plain.match(/\b(?:the|is|are|was|were|we|our|this|that|which)\b/g) || []).length <= 1) {
      return true;
    }
    if (/^(?:URL\s+)?(?:https?:\/\/\S+|www\.\S+|doi:\s*\S+)\.?$/i.test(s)) {
      return true;
    }

    // 2. 参考文献条目：编号式 (`[12] S. W. Oh, ...`)、作者-年份式 (`Ahn, M., Dwibedi, D., ...`, `AI, M. Kimi-k2-instruct ..., 2025. URL ...`)、
    //    跨栏/跨页文献残片 (`H., Vanhoucke, V., Vega, S., ... CoRL, 2022.`) 及带 URL/年份的机构技术报告 (`Anthropic. ... https://..., Oct 2025a.`)
    if (
      /^\[\d{1,3}\]\s+[A-Z]/.test(plain) &&
      (hasYear || hasVenueCue || authorInitPairs >= 1 || /[A-Z]\.\s*[A-Z]\./.test(s))
    ) {
      return true;
    }
    if (authorInitPairs >= 3) {
      return true;
    }
    if (authorInitPairs >= 1 && (hasUrl || hasVenueCue || (hasYear && s.length <= 450))) {
      return true;
    }
    if (
      hasUrl &&
      (hasYear || hasVenueCue) &&
      /^(?:URL\s+|[A-Z][A-Za-z0-9&.\-]{1,24}(?:\s+[A-Z][A-Za-z0-9&.\-]{1,20}){0,3}\.\s+)/.test(s)
    ) {
      return true;
    }

    const stopWords = (
      plain.match(
        /\b(?:the|a|an|is|are|was|were|be|been|being|we|our|this|that|these|those|which|with|for|from|into|over|under|between|can|could|will|would|should|may|might|have|has|had)\b/g
      ) || []
    ).length;

    // 3. 机构 / 院系 / 实验室 / 城市国家行（不含完整叙述句结构）
    const hasAffil =
      /\b(?:Department|Dept\.?|School|College|Faculty|Institute|University|Laboratory|Lab|Center|Academy|Hospital|Research|Google|Meta|Adobe|Microsoft|Baidu|Tencent|Alibaba|Huawei|ByteDance|NVIDIA)\b/i.test(
        plain
      );
    if (hasAffil && stopWords <= 2 && !/[.!?]\s*$/.test(plain)) {
      return true;
    }
    if (
      /^[A-Z][A-Za-z.\s-]+,\s*(?:China|USA|U\.S\.A\.|UK|Japan|Korea|Germany|France|Canada|Australia|Singapore|Malaysia|India|Switzerland|Netherlands|Italy|Spain|[A-Z]{2})(?:[\s,;]+[A-Z][A-Za-z.\s-]+,\s*(?:China|USA|UK|Malaysia|Singapore|Japan|Korea|[A-Z]{2}))*$/i.test(
        plain
      )
    ) {
      return true;
    }

    // 4. 作者人名名单 (`Zongxin Yang1,2, Yunchao Wei3,4`, `Seoung Wug Oh* Joon-Young Lee`, `Yuxi Li∗ Ning Xu∗`)
    const words = plain.match(/[A-Za-z][A-Za-z'\-]*/g) || [];
    const capWords = words.filter(w => /^[A-Z]/.test(w)).length;
    const hasAuthorMarkers = /[*†‡∗]|\b[A-Z][a-z]+\d+(?:,\d+)*\b/.test(s);
    if (
      words.length >= 2 &&
      stopWords <= 1 &&
      !/[.!?]\s*$/.test(plain) &&
      (hasAuthorMarkers || (capWords / Math.max(1, words.length) >= 0.75 && words.length <= 14))
    ) {
      return true;
    }

    // 5. 纯子图/数据集/模型标签 (`(a) YouTube-VOS (b) DAVIS 2017`)
    if (
      /^\([a-z0-9]\)\s+\S+/i.test(plain) &&
      stopWords === 0 &&
      words.length <= 12 &&
      !/[.!?]\s*$/.test(plain)
    ) {
      return true;
    }

    return false;
  }

  private checkTranslationSanity(source: string, out: string, targetLang: string): string | null {
    const o = (out || '').trim();
    if (!o) return '译文为空';

    // 只对"译成中文"做检查，且源文本本身不是中文（否则中→中或中→英会被误判）
    if (!targetLang.startsWith('zh')) return null;
    const sourceHasCjk = this.countCjk(source) > 0;
    if (sourceHasCjk) return null;

    // 作者人名、机构地址、邮箱、参考文献、子图编号等专有名词允许原样保留
    if (this.isProperNounOrCitationLike(source)) return null;

    // 太短的内容（公式、编号、纯缩写）不做语言判断，避免误报（先剥掉 ⟦M1⟧ / LaTeX 再计真实拉丁字母）
    const sPlain = this.stripLatexForCounting(source);
    const latinLetters = ((sPlain || '').match(/[A-Za-z]/g) || []).length;
    if (latinLetters < 8) return null;

    /**
     * 【必须先剥掉 LaTeX 再数】译文里的公式现在是 $...$ 形式的 LaTeX，
     * 而 `\hat`、`\mathcal`、`Y`、`t` 全是拉丁字母 —— 不剥的话，一段"中文 + 公式"的译文
     * 中文占比会被公式字母硬生生拉到阈值以下，然后弹出"疑似照搬原文"的假报错。
     * 剥掉之后剩下的才是"真正的文字"（中文散文 + 少量必须保留的英文术语）。
     */
    const oPlain = this.stripLatexForCounting(o);

    const cjk = this.countCjk(oPlain);
    const outLatin = ((oPlain || '').match(/[A-Za-z]/g) || []).length;
    if (cjk + outLatin === 0) return '译文为空';

    /**
     * 【公平分母】只看"汉字 vs 拉丁字母"，**不把公式符号/数字/标点算进分母**。
     *
     * 旧判据是 `汉字 / 非空字符总数`。对公式密集的段落这是结构性不公平：
     * 数学符号在译文里本来就原样保留（`Ŷ t ⊂ {Y i | i ∈ [2, t]}` 之类），
     * 分母被符号撑大，中文占比永远上不去 —— 真实案例：模型其实译对了一半，
     * 却因"中文字符仅占 21%"被判未翻译。
     * 用"汉字/(汉字+字母)"衡量，正常译文会更高（实测同一段 47% → 73%），
     * 而照搬原文仍然是 0%，该拦的照样拦得住。
     */
    const ratio = cjk / (cjk + outLatin);

    // 公式密集的段落，模型保留大量原文是合理的（术语、变量、集合记号都该原样留），
    // 因此阈值放宽；非公式段落维持原来的严格标准。
    const mathHeavy = this.mathDensity(source) >= 0.25;
    const threshold = mathHeavy ? 0.12 : 0.25;
    if (ratio >= threshold) return null;

    // 中文占比过低：这时才值得判断"是不是直接把原文抄回来了"。
    // 相似度也要拿**剥掉 LaTeX 之后**的译文比，否则"抄一遍原文再补两个 $x$"就能绕过这道闸门。
    if (this.similarity(source, oPlain) > 0.9) {
      // 公式为主的段落，原样返回本来就是正常结果（没什么可翻的），不该报成失败
      if (mathHeavy) return null;
      return '译文与原文几乎完全相同（疑似照搬原文）';
    }
    return `译文疑似未翻译（汉字占字母+汉字的比例仅 ${Math.round(ratio * 100)}%）`;
  }

  /**
   * 剥掉 LaTeX 片段、`⟦M1⟧`/`⟦…⟧` 公式占位符以及 URL/DOI/arXiv/版本哈希等不可翻译标识，
   * 只留"真正的文字"（用于语言判断与相似度比较，避免长 URL 把中文占比拉到阈值以下）。
   */
  private stripLatexForCounting(s: string): string {
    return String(s || '')
      .replace(/⟦[^⟧\n]*⟧/g, ' ')
      .replace(/(?:【|〖|⟪|\[)\s*M\d{1,3}\s*(?:】|〗|⟫|\])/gi, ' ')
      .replace(/\$\$[\s\S]*?\$\$/g, ' ')
      .replace(/\\\[[\s\S]*?\\\]/g, ' ')
      .replace(/\\\([\s\S]*?\\\)/g, ' ')
      .replace(/\$[^$\n]*?\$/g, ' ')
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/https?:\/\/[^\s)）\]}>]+/gi, ' ')
      .replace(/\bwww\.[^\s)）\]}>]+/gi, ' ')
      .replace(/\bdoi:\s*[^\s)）\]}>]+/gi, ' ')
      .replace(/\barXiv(?:\s+preprint)?\s*(?:arXiv:)?\d{4}\.\d+(?:v\d+)?/gi, ' ')
      .replace(/\b(?:revision|rev\.?|commit)\s+[0-9a-f]{5,}\b/gi, ' ');
  }

  /**
   * 数学/符号密度：判断一段是不是"公式为主"。
   * 只数符号与数字，字母与汉字都算"有内容的字符"。
   */
  private mathDensity(s: string): number {
    const str = s || '';
    const letters = (str.match(/[A-Za-z]/g) || []).length;
    const cjk = this.countCjk(str);
    const symbols = (str.match(/[=+\-*/^_{}[\]()<>≤≥≈≠∈∑∫∂∇×·|\\]/g) || []).length;
    const digits = (str.match(/\d/g) || []).length;
    const denom = letters + cjk + symbols + digits;
    if (denom === 0) return 0;
    return (symbols + digits) / denom;
  }

  // ==========================================================================
  // 翻译引擎分支（自定义 OpenAI 兼容接口 / 内置免费翻译）
  // ==========================================================================

  /**
   * 兜底对齐：模型没有按 N 条返回逐句数组时，把**整段中文译文**按中文句末标点切开。
   *
   * 只接受"切出来的句数**恰好等于**英文句数"这一种情况——顺序天然一致，
   * 数量严格相等，不是按标点比例硬切，也不会把两句并成一句 / 一句拆成两句。
   * 实测 1312.6114（VAE）第 2 页：模型 JSON 只回了 4/8 条，但整段译文本身
   * 正好是 5/8 个中文句子，按句数对齐后每句都能一一对应。
   */
  private splitChineseSentencesForAlign(text: string): string[] {
    const src = String(text || '').trim();
    if (!src) return [];
    return (src.match(/[^。！？!?]+[。！？!?]?/g) || [])
      .map(s => s.trim())
      .filter(Boolean);
  }

  private alignBySentenceCount(translation: string, n: number): string[] | null {
    if (n < 2) return null;
    const parts = this.splitChineseSentencesForAlign(translation);
    if (parts.length !== n) return null;
    if (parts.some(s => !isUsable(s))) return null;
    return parts;
  }

  private async translateWithService(
    text: string,
    sentences: string[],
    lang: string,
    service: string
  ): Promise<ParagraphTranslation> {
    if (service === 'openai-compatible') {
      return this.translateParagraphWithOpenAI(text, sentences, lang);
    }

    const whole = await this.translateWithBuiltin(text, lang);
    return {
      translation: whole,
      sentences: [],
      aligned: false,
      mode: 'unaligned',
      note: '内置免费翻译引擎只能提供整段译文，不提供逐句对齐'
    };
  }

  /**
   * OpenAI 兼容接口（DeepSeek / Kimi / OpenAI 等）的段落翻译。
   * 一次请求拿「整段 + 严格逐句」，做译文质量校验，
   * 不合格就带着原因重试一次，最后才退化为整段译文。
   * （旧版这里是「整段一次 + 每句各一次」的 N+1 次请求，既慢又丢上下文。）
   */
  private async translateParagraphWithOpenAI(
    text: string,
    sentences: string[],
    lang: string
  ): Promise<ParagraphTranslation> {
    const cfg = this.cfg();
    const modelName = (cfg.get<string>('modelName', 'deepseek-chat') || '').trim();
    const N = sentences.length;
    const target = langName(lang);

    if (N <= 1) {
      const whole = await this.translateWithOpenAICompatible(text, lang, cfg);
      return {
        translation: whole,
        sentences: N === 1 ? [whole] : [],
        aligned: true,
        mode: N === 1 ? 'sentence-json' : 'unaligned',
        model: modelName
      };
    }

    let mismatch = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const correction =
        attempt === 0
          ? ''
          : `\n\n注意：上一次输出不合格（${mismatch}）。sentences 必须恰好 ${N} 个，且必须输出中文译文，不要复制英文原文。`;

      const prompt = `请把下面这段英文学术论文内容翻译为${target}。

【英文原句，共 ${N} 句】
${sentences.map((s, i) => `[${i + 1}] ${s}`).join('\n')}

【输出要求】
1. "translation"：整段连贯、地道、严谨的中文学术译文。
2. "sentences"：逐句译文数组，长度**必须恰好为 ${N}**，第 i 项只对应第 i 句，不得合并或拆分。
3. ${FORMULA_LATEX_RULE}。
4. 只输出 JSON 对象，形如 {"translation":"…","sentences":["…","…"]}，不要任何解释。${correction}`;

      let raw: string;
      try {
        raw = await this.callOpenAIChat(
          '你是一名专业的学术论文翻译专家，只输出严格合法的 JSON 对象。',
          prompt,
          cfg,
          true
        );
      } catch (err: any) {
        // 部分兼容接口不认 response_format，去掉再试一次
        if (attempt === 0 && err instanceof LlmError && err.kind === 'invalid-request') {
          this.log('该接口不支持 response_format: json_object，改为纯提示词约束重试');
          mismatch = '该接口不支持 JSON 模式';
          raw = await this.callOpenAIChat(
            '你是一名专业的学术论文翻译专家，只输出严格合法的 JSON 对象，不要输出任何解释或代码围栏。',
            prompt,
            cfg,
            false
          );
        } else {
          throw err;
        }
      }

      const parsed = this.parseSentenceJson(raw, N);
      if (parsed.ok) {
        const bad =
          this.checkTranslationSanity(text, parsed.translation, lang) ||
          this.checkTranslationSanity(text, parsed.sentences.join(' '), lang);
        if (!bad) {
          return {
            translation: parsed.translation,
            sentences: parsed.sentences,
            aligned: true,
            mode: 'sentence-json',
            model: modelName
          };
        }
        mismatch = bad;
      } else {
        mismatch = parsed.reason;
      }
      this.log(`[OpenAI兼容] 逐句翻译不合格：${mismatch}`);
    }

    const whole = await this.translateWithOpenAICompatible(text, lang, cfg);
    /*
     * 最后一道兜底：整段译文的中文句数若与英文句数严格相等，按句数 1:1 对齐。
     * 这比"整段译文 + 英文单列 + 红色失败提示"对读者有用得多，且没有猜切分
     * （顺序与数量都严格一致才采用）。
     */
    const bySentenceCount = this.alignBySentenceCount(whole, N);
    if (bySentenceCount) {
      return {
        translation: whole,
        sentences: bySentenceCount,
        aligned: true,
        mode: 'paragraph-split',
        model: modelName,
        note: `逐句 JSON 未对齐（${mismatch}），已按整段译文的中文句数与英文一一对应`
      };
    }
    return {
      translation: whole,
      sentences: [],
      aligned: false,
      mode: 'unaligned',
      model: modelName,
      note: `逐句对齐未成功（${mismatch}），仅提供整段译文`
    };
  }

  public async translateText(text: string, targetLang?: string): Promise<string> {
    const trimmed = (text || '').trim();
    if (!trimmed) return '';

    const cfg = this.cfg();
    const lang = targetLang || cfg.get<string>('targetLanguage', 'zh-CN');
    const service = cfg.get<string>('translationService', 'openai-compatible');

    const cacheKey = `${service}:${lang}:${trimmed}`;
    const hit = this.cache.get(cacheKey);
    if (isUsable(hit)) return hit!;
    if (hit) this.cache.delete(cacheKey);

    let result: string;
    if (service === 'openai-compatible') {
      result = await this.translateWithOpenAICompatible(trimmed, lang, cfg);
    } else {
      result = await this.translateWithBuiltin(trimmed, lang);
    }

    // LLM 路径做语言校验（内置免费引擎返回的是词典释义/机翻短句，不做此校验）
    if (service === 'openai-compatible') {
      const bad = this.checkTranslationSanity(trimmed, result, lang);
      if (bad) {
        throw new LlmError({
          kind: 'parse',
          apiMessage: `译文质量校验未通过：${bad}`,
          tip: '该段可能主要是图表/公式/参考文献等非叙述性内容；可点重试，或在设置里更换模型/引擎。'
        });
      }
    }

    if (isUsable(result)) this.cache.set(cacheKey, result);
    return result;
  }

  /** 统一的 OpenAI 兼容接口调用（返回 message.content） */
  private async callOpenAIChat(
    systemContent: string,
    userContent: string,
    config: vscode.WorkspaceConfiguration,
    jsonMode = false
  ): Promise<string> {
    const endpoint = (config.get<string>('apiEndpoint', 'https://api.deepseek.com/v1') || '').replace(/\/+$/, '');
    const apiKey = (config.get<string>('apiKey', '') || '').trim();
    const modelName = (config.get<string>('modelName', 'deepseek-chat') || '').trim();
    if (!apiKey) throw new LlmError({ kind: 'no-key', apiMessage: '未配置自定义大模型 API Key' });
    if (!endpoint) throw new LlmError({ kind: 'invalid-request', apiMessage: '未配置自定义大模型端点' });

    const bodyObj: any = {
      model: modelName,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: userContent }
      ],
      temperature: 0.2,
      stream: false,
      // 显式给足输出上限：DeepSeek 默认 max_tokens 只有 4096，
      // 长段落 + 逐句 JSON 有被截断的风险（截断后 JSON 解析必失败）。
      max_tokens: 8192
    };
    if (jsonMode) bodyObj.response_format = { type: 'json_object' };

    const doPost = async (payload: any): Promise<string> => {
      let res: string;
      try {
        res = await this.httpPost(
          `${endpoint}/chat/completions`,
          JSON.stringify(payload),
          { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          120000
        );
      } catch (err: any) {
        const msg = String(err && err.message ? err.message : err);
        const m = msg.match(/HTTP (\d{3})/);
        const status = m ? Number(m[1]) : 0;
        if (status === 401 || status === 403) {
          throw new LlmError({ kind: 'auth', status, model: modelName, apiMessage: '自定义大模型鉴权失败' });
        }
        if (status === 429) {
          throw new LlmError({ kind: 'rate-limit', status, model: modelName, apiMessage: '自定义大模型限流' });
        }
        if (status >= 400 && status < 500) {
          throw new LlmError({ kind: 'invalid-request', status, model: modelName, apiMessage: msg.slice(0, 300) });
        }
        throw new LlmError({ kind: 'network', model: modelName, apiMessage: msg.slice(0, 300) });
      }
      let json: any;
      try {
        json = JSON.parse(res);
      } catch {
        throw new LlmError({ kind: 'parse', model: modelName, apiMessage: '自定义大模型返回的不是 JSON' });
      }
      if (json.error) {
        throw new LlmError({
          kind: 'invalid-request',
          model: modelName,
          apiMessage: json.error.message || '自定义模型返回错误'
        });
      }
      const content =
        json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new LlmError({ kind: 'empty', model: modelName, apiMessage: '自定义模型返回空内容' });
      }
      return content.trim();
    };

    try {
      return await doPost(bodyObj);
    } catch (err: any) {
      // 有些兼容接口不认 max_tokens / response_format，摘掉再试一次
      if (err instanceof LlmError && err.kind === 'invalid-request') {
        const relaxed: any = { ...bodyObj };
        let dropped = false;
        if (relaxed.max_tokens) {
          delete relaxed.max_tokens;
          dropped = true;
        }
        if (relaxed.response_format) {
          delete relaxed.response_format;
          dropped = true;
        }
        if (dropped) {
          this.log(`该接口拒绝了参数（${err.apiMessage}），摘掉 max_tokens/response_format 重试`);
          return await doPost(relaxed);
        }
      }
      throw err;
    }
  }

  private async translateWithOpenAICompatible(
    text: string,
    targetLang: string,
    config: vscode.WorkspaceConfiguration
  ): Promise<string> {
    const modelName = (config.get<string>('modelName', 'deepseek-chat') || '').trim();
    const prompt = `你是一名精通各学科前沿学术论文的专业科研翻译专家。请把下面内容翻译为${langName(
      targetLang
    )}，术语专业准确、句式符合中文学术写作习惯；${FORMULA_LATEX_RULE}；文献引用编号与代码保留原样；直接输出译文，不要任何前言或解释。\n\n${text}`;

    const content = await this.callOpenAIChat(
      'You are a professional academic paper translation assistant.',
      prompt,
      config,
      false
    );

    const bad = this.checkTranslationSanity(text, content, targetLang);
    if (bad) {
      throw new LlmError({
        kind: 'parse',
        model: modelName,
        apiMessage: `译文质量校验未通过：${bad}`,
        tip: '该段可能主要是图表/公式/参考文献等非叙述性内容；可点重试，或更换模型。'
      });
    }
    return content;
  }

  /** 内置免费翻译：仅当用户显式选择 translationService=built-in 时使用 */
  private async translateWithBuiltin(text: string, targetLang?: string): Promise<string> {
    const cleanText = (text || '').trim();
    if (!cleanText) return '';

    const hasChinese = /[\u4e00-\u9fa5]/.test(cleanText);
    const sourceLang = hasChinese ? 'zh' : 'en';
    const lang = targetLang || 'zh-CN';
    const targetLangCode = hasChinese ? 'en' : lang.startsWith('zh') ? lang : lang.split('-')[0];

    if (!hasChinese && cleanText.length <= 80 && !cleanText.includes('\n')) {
      try {
        const icibaUrl = `https://dict-mobile.iciba.com/interface/index.php?c=word&m=getsuggest&nums=1&client=6&is_need_mean=1&word=${encodeURIComponent(
          cleanText
        )}`;
        const res = await this.httpGet(icibaUrl, 2500);
        const data = JSON.parse(res);
        if (data && Array.isArray(data.message) && data.message.length > 0 && data.message[0].paraphrase) {
          return `${data.message[0].key}: ${data.message[0].paraphrase}`;
        }
      } catch {}
    }

    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sourceLang}&tl=${encodeURIComponent(
        targetLangCode
      )}&dt=t&q=${encodeURIComponent(cleanText)}`;
      const res = await this.httpGet(url, 3500);
      const data = JSON.parse(res);
      if (Array.isArray(data) && Array.isArray(data[0])) {
        const full = data[0].map((item: any) => item[0]).join('');
        if (full.trim() && !full.includes('DOCTYPE html')) return full.trim();
      }
    } catch {}

    throw new LlmError({
      kind: 'network',
      apiMessage: '内置免费翻译引擎不可用（网络受限）',
      tip: '请在设置中配置可直连的大模型接口'
    });
  }

  // ==========================================================================
  // AI 学术问答（流式 + 多轮 + 全文文档级会话）
  // ==========================================================================

  private cachedWholePaperText: string = '';

  public registerPageText(page: number, paragraphs: { type: string; text: string }[]): void {
    this.pageTextIndex.set(page, paragraphs || []);
  }

  public clearPageText(): void {
    this.pageTextIndex.clear();
    this.cachedWholePaperText = '';
  }

  public cancelAiRequest(requestId: string): boolean {
    const ctrl = this.aiRequests.get(requestId);
    if (ctrl) {
      ctrl.abort();
      this.aiRequests.delete(requestId);
      return true;
    }
    return false;
  }

  public cancelChartExplain(requestId: string): boolean {
    const ctrl = this.chartRequests.get(requestId);
    if (ctrl) {
      ctrl.abort();
      this.chartRequests.delete(requestId);
      return true;
    }
    return false;
  }

  public cancelChartLocate(requestId: string): boolean {
    const ctrl = this.chartLocateRequests.get(requestId);
    if (ctrl) {
      ctrl.abort();
      this.chartLocateRequests.delete(requestId);
      return true;
    }
    return false;
  }

  /**
   * AI 回答的输出上限（token）——按回答长短分档。
   * 简短：1024 token；适中：3072 token；详尽：16384 token（不限篇幅）。
   */
  private assistantMaxTokens(style: string): number {
    const norm = this.normalizeAnswerStyle(style);
    if (norm === 'concise') return 1024;
    if (norm === 'expert') return 16384;
    return 3072;
  }

  /**
   * 回答长短归一：concise（简短）、standard（适中）、expert/detailed（详尽）。
   */
  private normalizeAnswerStyle(style?: string): string {
    const v = String(style || '').trim();
    if (v === 'reviewer' || v === 'detailed') return 'expert';
    if (v === 'concise' || v === 'standard' || v === 'expert') return v;
    return 'standard';
  }

  /**
   * 文档全文上下文：优先用 webview 提取并传入的完整文本；未传入时退回逐页文本拼接。
   * 当论文超过 MAX 字符预算时，按「首页摘要引言 + 当前所在页 + 提问关键词/表格命中页 + 末尾结论」智能分配预算，避免盲目截断中后段内容。
   */
  private buildWholePaperContext(fullText?: string, focusPage?: number, question?: string): string {
    let text = String(fullText || '').trim();
    if (!text) {
      const pages: number[] = [];
      this.pageTextIndex.forEach((_v, page) => pages.push(page));
      pages.sort((a, b) => a - b);
      text = pages
        .map(p => `【第 ${p} 页】\n${(this.pageTextIndex.get(p) || []).map(x => x.text).join('\n\n')}`)
        .join('\n\n')
        .trim();
    }
    if (!text) return '';
    const MAX = 60000;
    if (text.length <= MAX) return text;

    // 尝试按【第 N 页】分段智能裁剪，保留头尾与当前页/命中页
    const pageBlocks = text.split(/(?=【第\s*\d+\s*页】)/g).filter(b => b.trim());
    if (pageBlocks.length >= 3) {
      const parsed = pageBlocks.map((block, idx) => {
        const m = /^【第\s*(\d+)\s*页】/.exec(block);
        return { page: m ? Number(m[1]) : idx + 1, block };
      });
      const qWords = Array.from(
        new Set(
          String(question || '')
            .toLowerCase()
            .match(/[a-z0-9_]{3,}|[\u4e00-\u9fff]{2,}/g) || []
        )
      ).slice(0, 12);

      const priority = new Map<number, number>();
      parsed.forEach((p, idx) => {
        let score = 0;
        if (idx <= 1) score += 100; // 首页标题/摘要/引言
        if (idx >= parsed.length - 2) score += 60; // 结论/附录页
        if (focusPage && Math.abs(p.page - focusPage) <= 1) {
          score += p.page === focusPage ? 120 : 80; // 用户当前阅读页及邻页
        }
        if (qWords.length > 0) {
          const low = p.block.toLowerCase();
          for (const w of qWords) {
            if (low.includes(w)) score += 25;
          }
        }
        if (/\|\s*---/.test(p.block) && /table|表|对比|消融|ablation|result/i.test(question || '')) {
          score += 30;
        }
        priority.set(idx, score);
      });

      const budget = MAX - 1200;
      let used = 0;
      const chosen = new Set<number>();
      const order = parsed.map((_p, idx) => idx).sort((a, b) => (priority.get(b)! - priority.get(a)!) || (a - b));
      for (const idx of order) {
        const len = parsed[idx].block.length;
        if (used + len <= budget || chosen.size === 0) {
          chosen.add(idx);
          used += len + 2;
        }
      }

      const chunks: string[] = [];
      let lastIncluded = -1;
      for (let i = 0; i < parsed.length; i++) {
        if (!chosen.has(i)) continue;
        if (lastIncluded >= 0 && i > lastIncluded + 1) {
          chunks.push(`（已略去第 ${parsed[lastIncluded + 1].page}–${parsed[i - 1].page} 页以适应上下文长度）`);
        }
        chunks.push(parsed[i].block.slice(0, budget));
        lastIncluded = i;
      }
      if (lastIncluded < parsed.length - 1) {
        chunks.push(`（末尾第 ${parsed[lastIncluded + 1].page}–${parsed[parsed.length - 1].page} 页已略去）`);
      }
      const joined = chunks.join('\n\n').slice(0, MAX);
      return joined;
    }

    const headLen = Math.floor(MAX * 0.6);
    const tailLen = MAX - headLen - 48;
    return `${text.slice(0, headLen)}\n\n（文档过长，中段内容已截断以适应上下文长度；已保留首尾部分）\n\n${text.slice(text.length - tailLen)}`;
  }

  private buildAssistantPrompt(options: {
    question: string;
    selectedText: string;
    contextParagraph?: string;
    page?: number;
    answerStyle?: string;
    focusMath?: string;
    wholePaper?: string;
  }): string {
    const parts: string[] = [];

    if (options.wholePaper && options.wholePaper.trim()) {
      parts.push(`【论文全文】\n${options.wholePaper.trim()}`);
    }

    if (options.selectedText && options.selectedText.trim()) {
      parts.push(`【参考原文】\n${options.selectedText.trim()}`);
    } else if (options.contextParagraph && options.contextParagraph.trim()) {
      parts.push(`【参考段落】\n${options.contextParagraph.trim().slice(0, 3000)}`);
    }

    const focusMath = String(options.focusMath || '').trim();
    if (focusMath) {
      parts.push(`【参考规范公式（规范写法：${focusMath}）】\n$$${focusMath}$$`);
    }

    const style = this.normalizeAnswerStyle(options.answerStyle);
    if (style === 'concise') {
      parts.push(`【回答长短要求】：简短（请简明扼要，直接回答核心要点，控制篇幅）`);
    } else if (style === 'expert') {
      parts.push(`【回答长短要求】：详尽（深度优先、不限篇幅，请全面深入地充分展开解答。涉及本文事实只能依据全文、严禁编造）`);
    } else {
      parts.push(`【回答长短要求】：适中（清晰全面，详略得当）`);
    }

    parts.push(options.question.trim());
    return parts.join('\n\n');
  }

  /**
   * 流式学术问答。整个文档共享统一对话上下文，文档全文最开始即喂入模型。
   */
  public async streamAcademicAnswer(
    options: {
      requestId: string;
      question: string;
      selectedText: string;
      contextParagraph?: string;
      page?: number;
      noteType?: string;
      history?: LlmTurn[];
      answerStyle?: string;
      fullText?: string;
      focusMath?: string;
      images?: LlmImage[];
    },
    onDelta: (chunk: string) => void
  ): Promise<AcademicAnswer> {
    const cfg = this.cfg();
    const hasImages = Array.isArray(options.images) && options.images.length > 0;
    const visionCfg = hasImages ? resolveVisionProviderConfig() : null;

    if (hasImages && visionCfg && !visionCfg.isConfigured) {
      throw new LlmError({
        kind: visionCfg.apiKey ? 'invalid-request' : 'no-key',
        apiMessage: visionCfg.reason || '带图问 AI 需要配置支持图片输入的视觉模型（如 Qwen-VL / Gemini / GPT-4o）。'
      });
    }

    const service = cfg.get<string>('translationService', 'openai-compatible');
    if (!hasImages && service === 'built-in') {
      throw new LlmError({
        kind: 'invalid-request',
        apiMessage: 'AI 问答需要配置大模型接口，请在设置中配置自定义大模型（如 DeepSeek / Kimi / 通义等）。'
      });
    }

    const apiKey = hasImages && visionCfg ? visionCfg.apiKey : (cfg.get<string>('apiKey', '') || '').trim();
    if (!apiKey) throw new LlmError({ kind: 'no-key', apiMessage: '未配置大模型 API Key（academicReader.apiKey）' });

    const ctrl = new AbortController();
    this.aiRequests.set(options.requestId, ctrl);

    const answerStyle = this.normalizeAnswerStyle(options.answerStyle || cfg.get<string>('aiAnswerStyle', 'standard'));

    // 全文文档上下文：从最开始就完整喂入，避免每次提问都要重新检索上下文
    const wholePaper = this.buildWholePaperContext(options.fullText || this.cachedWholePaperText, options.page, options.question);
    if (options.fullText && options.fullText.trim()) {
      this.cachedWholePaperText = options.fullText.trim();
    }

    const prompt = this.buildAssistantPrompt({
      ...options,
      answerStyle
    });

    const docText = wholePaper ? `\n\n【文档全文】\n${wholePaper}` : '';
    const systemInstruction = `你是一名专业严谨的技术与学术文档助手。当前文档的所有问答都在本同一个对话中进行。请根据提供的文档全文及上下文，自然、准确、客观地回答用户的问题。数学公式使用 LaTeX 规范排版（行内 $...$，独立行 $$...$$）。${docText}`;

    // 多轮对话：保留前序历史，支持连续追问
    const turns: LlmTurn[] = [];
    (options.history || [])
      .slice(-20)
      .forEach(h => turns.push({ role: h.role, text: (h.text || '').slice(0, 4000) }));
    turns.push({ role: 'user', text: prompt });

    try {
      const endpoint = (
        hasImages && visionCfg
          ? visionCfg.endpoint
          : cfg.get<string>('apiEndpoint', 'https://api.deepseek.com/v1') || ''
      ).replace(/\/+$/, '');
      const model =
        hasImages && visionCfg
          ? visionCfg.model
          : (cfg.get<string>('aiModel', '') || '').trim() ||
            (cfg.get<string>('modelName', 'deepseek-chat') || '').trim() ||
            'deepseek-chat';
      const startedAt = Date.now();
      const res = await callOpenAICompatStream({
        endpoint,
        apiKey,
        model,
        systemInstruction,
        turns,
        images: hasImages ? options.images : undefined,
        temperature: cfg.get<number>('aiTemperature', 0.4),
        maxOutputTokens: this.assistantMaxTokens(answerStyle),
        signal: ctrl.signal,
        onDelta,
        idleTimeoutMs: 90000,
        totalTimeoutMs: 420000
      });

      const answer = (res.text || '').trim();
      if (!answer) throw new LlmError({ kind: 'empty', model, apiMessage: 'AI 返回空回答' });

      return {
        answer,
        model,
        ttftMs: res.ttftMs,
        totalMs: Date.now() - startedAt
      };
    } finally {
      this.aiRequests.delete(options.requestId);
    }
  }

  /**
   * 流式 AI 图表/表格解读（替代右侧鸡肋的 Excel 风格表格和生硬图注直译）。
   * 双模自适应：
   *   1. 若已配置视觉多模态模型且附带图表裁图 → 自动走多模态看图解读（精度最高）；
   *   2. 若仅配置文本大模型（如 DeepSeek）→ 自动无缝降级为文本增强解读（结合图注 + 表头/数据 + 图内标签 + 全文引用上下文）。
   */
  public async streamChartExplanation(
    options: ChartExplainOptions,
    onDelta?: (chunk: string) => void,
    onMeta?: (meta: { usedVision: boolean; model: string }) => void
  ): Promise<ChartExplainResult> {
    const cfg = this.cfg();
    const rawImg = String(options.imageDataUrl || '').trim();
    const visionCfg = resolveVisionProviderConfig();
    const canUseVision = Boolean(rawImg && visionCfg.isConfigured);

    let endpoint = '';
    let apiKey = '';
    let model = '';
    let usedVision = false;

    if (canUseVision) {
      endpoint = visionCfg.endpoint.replace(/\/+$/, '');
      apiKey = visionCfg.apiKey;
      model = visionCfg.model;
      usedVision = true;
    } else {
      const service = cfg.get<string>('translationService', 'openai-compatible');
      apiKey = (cfg.get<string>('apiKey', '') || '').trim();
      if (!apiKey) {
        throw new LlmError({
          kind: 'no-key',
          apiMessage:
            service === 'built-in'
              ? '图表解读需要配置大模型 API Key（当前为内置免费翻译模式）。点击「配置 API」填入 DeepSeek 或其他兼容接口即可开启。'
              : '尚未配置大模型 API Key（academicReader.apiKey），配置后即可自动生成图表解读。'
        });
      }
      endpoint = (cfg.get<string>('apiEndpoint', 'https://api.deepseek.com/v1') || '').replace(/\/+$/, '');
      const configuredAi = (cfg.get<string>('aiModel', '') || '').trim();
      const configuredMain = (cfg.get<string>('modelName', 'deepseek-flash') || '').trim();
      const isDeepSeek = /deepseek\.com/i.test(endpoint) || /^deepseek-/i.test(configuredMain);
      // DeepSeek 端点默认优先使用 DeepSeek V4.1 Flash (`deepseek-flash`)
      model = configuredAi || (isDeepSeek ? 'deepseek-flash' : configuredMain) || 'deepseek-flash';
      usedVision = false;
    }

    const ctrl = new AbortController();
    this.chartRequests.set(options.requestId, ctrl);

    const targetLang = langName(options.targetLang || cfg.get<string>('targetLanguage', 'zh-CN'));
    const { systemInstruction: baseSystem, userPrompt } = buildChartExplainPrompt(options, usedVision, targetLang);

    // 看图模式下模型已直接读取高清原图，仅补充精简的跨页相关上下文，避免把整篇论文灌入导致首字延迟暴涨
    const pageCtxLen = String(options.pageContext || '').trim().length;
    let paperCtxSlice = '';
    if (!usedVision || pageCtxLen < 600) {
      const queryHint = `${options.label || ''} ${(options.captionText || '').slice(0, 120)}`.trim();
      const wholePaper = this.buildWholePaperContext(
        options.fullText || this.cachedWholePaperText,
        options.page,
        queryHint
      );
      if (options.fullText && options.fullText.trim()) {
        this.cachedWholePaperText = options.fullText.trim();
      }
      paperCtxSlice = wholePaper ? wholePaper.slice(0, usedVision ? 2400 : 9000) : '';
    }
    const systemInstruction = paperCtxSlice
      ? `${baseSystem}\n\n论文参考上下文：\n${paperCtxSlice}`
      : baseSystem;

    const images: LlmImage[] | undefined = usedVision ? [parseDataUrlToLlmImage(rawImg, 'image/jpeg')] : undefined;
    // 对 DeepSeek V4.1 Flash 关闭思考链（thinking: disabled），保留完整识图能力的同时把首字延迟从 15~30s 压低到 1~2s
    const disableThinking = /deepseek-flash/i.test(model);
    const initialMaxTokens = disableThinking ? 2048 : (/deepseek-reasoner|thinking|r1/i.test(model) ? 8192 : 2048);

    try {
      return await this.chartGate.run(async () => {
        if (ctrl.signal.aborted) {
          throw new LlmError({ kind: 'aborted', model, apiMessage: '图表解读已取消' });
        }
        onMeta?.({ usedVision, model });
        const startedAt = Date.now();
        let streamedAny = false;
        const safeDelta = onDelta
          ? (chunk: string) => {
              if (chunk) streamedAny = true;
              onDelta(chunk);
            }
          : undefined;
        const runOnce = (
          ep: string,
          key: string,
          mdl: string,
          sys: string,
          usr: string,
          imgs: LlmImage[] | undefined,
          noThink: boolean,
          maxOut: number
        ) =>
          callOpenAICompatStream({
            endpoint: ep,
            apiKey: key,
            model: mdl,
            systemInstruction: sys,
            turns: [{ role: 'user', text: usr }],
            images: imgs,
            temperature: 0.35,
            maxOutputTokens: maxOut,
            disableThinking: noThink,
            signal: ctrl.signal,
            onDelta: safeDelta,
            idleTimeoutMs: 60000,
            totalTimeoutMs: 180000
          });

        const executePrimary = async () => {
          try {
            return await runOnce(endpoint, apiKey, model, systemInstruction, userPrompt, images, disableThinking, initialMaxTokens);
          } catch (err: any) {
            if (!streamedAny && err instanceof LlmError && err.kind === 'empty' && initialMaxTokens < 16000) {
              return await runOnce(
                endpoint,
                apiKey,
                model,
                systemInstruction,
                userPrompt,
                images,
                disableThinking,
                Math.min(16000, initialMaxTokens * 2)
              );
            }
            throw err;
          }
        };

        let res: { text: string; ttftMs?: number };
        let finalModel = model;
        let finalUsedVision = usedVision;
        try {
          res = await retryTransientLlm(() => executePrimary(), {
            signal: ctrl.signal,
            maxRetries: 2,
            delaysMs: [1200, 2500],
            canRetry: () => !streamedAny,
            onRetry: (n, err, d) => this.log(`图表解读遇到瞬时错误 (${err.kind} ${err.status || ''})，${d}ms 后第 ${n} 次重试`)
          });
        } catch (err: any) {
          // 视觉集群持续 503/502 时，若有图注或表格文本且配置了不同文本模型（如 deepseek-chat），自动平滑降级确保不报红框
          const textApiKey = (cfg.get<string>('apiKey', '') || '').trim();
          const textEndpoint = (cfg.get<string>('apiEndpoint', 'https://api.deepseek.com/v1') || '').replace(/\/+$/, '');
          const textModel =
            (cfg.get<string>('aiModel', '') || '').trim() ||
            (cfg.get<string>('modelName', 'deepseek-chat') || '').trim();
          const hasTextContext =
            String(options.captionText || '').trim().length >= 16 ||
            String(options.tableMarkdown || '').trim().length >= 24 ||
            (Array.isArray(options.figureLabels) && options.figureLabels.length >= 2);
          if (
            !streamedAny &&
            usedVision &&
            err instanceof LlmError &&
            err.kind === 'server' &&
            textApiKey &&
            textModel &&
            textModel !== model &&
            hasTextContext
          ) {
            this.log(`视觉模型 ${model} 持续服务端故障 (${err.status || err.kind})，自动降级至 ${textModel} 结合图注/表头解读`);
            const fbPrompt = buildChartExplainPrompt(options, false, targetLang);
            const fbSys = paperCtxSlice ? `${fbPrompt.systemInstruction}\n\n论文参考上下文：\n${paperCtxSlice}` : fbPrompt.systemInstruction;
            finalModel = textModel;
            finalUsedVision = false;
            onMeta?.({ usedVision: false, model: textModel });
            res = await retryTransientLlm(
              () => runOnce(textEndpoint, textApiKey, textModel, fbSys, fbPrompt.userPrompt, undefined, /deepseek-flash/i.test(textModel), 2048),
              { signal: ctrl.signal, maxRetries: 1, delaysMs: [1000], canRetry: () => !streamedAny }
            );
          } else {
            throw err;
          }
        }
        const explanation = (res.text || '').trim();
        if (!explanation) {
          throw new LlmError({ kind: 'empty', model: finalModel, apiMessage: '图表解读返回空内容' });
        }
        return {
          explanation,
          model: finalModel,
          usedVision: finalUsedVision,
          ttftMs: res.ttftMs,
          totalMs: Date.now() - startedAt
        };
      });
    } finally {
      this.chartRequests.delete(options.requestId);
    }
  }

  /**
   * 视觉模型整页图表/表格精准定位（0..1000 标尺坐标对齐）。
   * 解决纯几何启发式在代码对比图、无边框多子图、跨栏复杂架构图上容易半截切断的问题；
   * 仅对可能含图的页调用一次并按页落盘缓存，后续翻页/重开零额外延迟。
   */
  public async locatePageCharts(options: {
    requestId: string;
    page: number;
    imageDataUrl: string;
    hintLabels?: string[];
  }): Promise<{ charts: VisionChartBox[]; model: string; totalMs: number }> {
    const rawImg = String(options.imageDataUrl || '').trim();
    if (!rawImg) {
      return { charts: [], model: '', totalMs: 0 };
    }
    const visionCfg = resolveVisionProviderConfig();
    if (!visionCfg.isConfigured) {
      throw new LlmError({
        kind: visionCfg.apiKey ? 'invalid-request' : 'no-key',
        apiMessage: visionCfg.reason || '视觉图表定位需要支持读图的视觉模型（如 deepseek-flash / qwen-vl / gpt-4o）。'
      });
    }

    const endpoint = visionCfg.endpoint.replace(/\/+$/, '');
    const apiKey = visionCfg.apiKey;
    const model = visionCfg.model;
    const ctrl = new AbortController();
    this.chartLocateRequests.set(options.requestId, ctrl);

    const systemInstruction = [
      'You are an exact academic PDF visual layout detector. Locate every Figure (including architecture diagrams, plots, visual comparisons, and framed code/prompt comparison figures) and every Table on the given page image.',
      'The page image has a 0-1000 horizontal X coordinate ruler along the top edge (0 = left, 1000 = right) and a 0-1000 vertical Y coordinate ruler along the left edge (0 = top, 1000 = bottom).',
      'Read the rulers carefully and return tight bounding boxes [x0, y0, x1, y1] (integers in 0..1000) in JSON.',
      'CRITICAL RULES:',
      '1. Each box MUST enclose the ENTIRE figure/table visual area — including any top title (e.g. "Task: ..."), framed code/prompt boxes, subfigure labels ("High-Level", "Low-Level", "(a)", "(b)"), legends, axes, callouts — PLUS its caption ("Figure N..." / "Table N...").',
      '2. For tables, ALWAYS include the bottom-most data row and bottom horizontal rule (never cut off the last row), and stay strictly within the table column on two-column pages without bleeding into the adjacent column.',
      '3. NEVER chop off the top half of multi-panel or framed code figures.',
      '4. NEVER include surrounding body prose paragraphs, section headings, running headers, or page numbers.',
      '5. If the page has no figures or tables, return {"charts":[]}.',
      'Respond with ONLY valid JSON matching: {"charts":[{"kind":"figure"|"table","label":"Figure 2","box":[x0,y0,x1,y1]}]}.'
    ].join('\n');

    const hints = Array.isArray(options.hintLabels)
      ? options.hintLabels.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12)
      : [];
    const userPrompt = hints.length > 0
      ? `Locate all figures and tables on page ${options.page}. Local caption hints detected on this page: ${hints.join(', ')}. Include any additional uncaptioned figures/tables if visible. Return JSON only.`
      : `Locate all figures and tables on page ${options.page}. Return JSON only.`;

    const images: LlmImage[] = [parseDataUrlToLlmImage(rawImg, 'image/jpeg')];
    const disableThinking = /deepseek-flash/i.test(model);

    try {
      return await this.locateGate.run(async () => {
        if (ctrl.signal.aborted) {
          throw new LlmError({ kind: 'aborted', model, apiMessage: '图表定位已取消' });
        }
        const startedAt = Date.now();
        const callOnce = (jsonMode: boolean) =>
          callOpenAICompatStream({
            endpoint,
            apiKey,
            model,
            systemInstruction,
            turns: [{ role: 'user', text: userPrompt }],
            images,
            jsonMode,
            temperature: 0.1,
            maxOutputTokens: 800,
            disableThinking,
            signal: ctrl.signal,
            idleTimeoutMs: 45000,
            totalTimeoutMs: 90000
          });
        let res: { text: string };
        try {
          res = await retryTransientLlm(() => callOnce(true), {
            signal: ctrl.signal,
            maxRetries: 1,
            delaysMs: [1200],
            onRetry: (n, err, d) => this.log(`视觉图表定位遇到瞬时错误 (${err.kind} ${err.status || ''})，${d}ms 后第 ${n} 次重试`)
          });
        } catch (err: any) {
          if (err instanceof LlmError && err.kind === 'invalid-request') {
            res = await retryTransientLlm(() => callOnce(false), {
              signal: ctrl.signal,
              maxRetries: 1,
              delaysMs: [1200]
            });
          } else {
            throw err;
          }
        }
        const charts = parseVisionChartLocateResponse(res.text);
        return {
          charts,
          model,
          totalMs: Date.now() - startedAt
        };
      });
    } finally {
      this.chartLocateRequests.delete(options.requestId);
    }
  }

  // ==========================================================================
  // 兼容旧接口（当前 webview 已不再主动调用，保留以免破坏其它入口）
  // ==========================================================================

  public async parseAndTranslatePage(
    _rawText: string,
    _pageNum: number,
    _targetLang?: string
  ): Promise<StructuredParagraph[]> {
    throw new LlmError({
      kind: 'invalid-request',
      apiMessage: '结构化解析已废弃，请使用 translateParagraph'
    });
  }

  /**
   * 视觉版面纠错（全面视觉分割的主入口）。
   *
   * 为什么是"纠错"而不是"从零分割"：让多模态模型直接给**坐标**不可靠（实测过，
   * 见下方 parseAndTranslatePageVision 的历史注记）；而它的强项是看懂版面——
   * 哪块是正文/图注/公式、阅读顺序、哪句被拦腰切断、哪块该合该拆。
   * 所以我们把**本地文本层的分段编号**一起给它，让它按编号回答；
   * 坐标依旧由本地文本层（charMap/spans）提供 —— 于是既拿到了视觉的理解力，
   * 又不牺牲划线高亮所需的像素级精度。
   */
  public async segmentPageWithVision(opts: {
    imageBase64: string;
    mimeType?: string;
    pageNum: number;
    /** 本地分段（编号必须与回包里的 i 对应） */
    segments: Array<{ id: number; type: string; text: string }>;
  }): Promise<VisionSegmentationResult> {
    const cfg = this.cfg();
    const service = (cfg.get<string>('translationService', 'gemini') || 'gemini').trim();
    const useOpenAI = service === 'openai-compatible';
    const startedAt = Date.now();

    const numbered = opts.segments
      .map(s => `[${s.id}] (${s.type}) ${String(s.text || '').replace(/\s+/g, ' ').trim()}`)
      .join('\n');

    const prompt =
      `这是论文第 ${opts.pageNum} 页的图像，下面还有一份程序给出的分段结果（顺序与类型可能有错）。\n` +
      `请结合图像判断，只输出 JSON：\n` +
      `{"segments":[{"i":0,"type":"figure|table|figure_caption|caption|body|heading|title|abstract|keywords|metadata|significance|formula|formula_inline|reference|footnote|header|footer|page_number|noise","order":1,"group":null,"action":"keep|merge_next|split|drop","why":"10 字内","latex":"仅公式类需要","parts":[{"type":"这一片的类型","at":"这一片开头的原文文字","latex":"仅公式片需要"}],"inline":[{"find":"文本层里逐字出现的残渣子串（≤20 字）","latex":"可渲染的 LaTeX"}]}],"fixes":"一句话总结你改了什么"}\n` +
      `规则：\n` +
      `- **segments 数组请按你判断的阅读顺序排列**；每个 i 都必须恰好出现一次，不要新增、不要漏掉，i 必须与下面列表的编号一致。\n` +
      `- type 按你判断的**真实**类型（列表里给的是程序的判断，可能错）。图像/表格**内部**的文字标 figure/table；图注、表注那一块标 figure_caption。\n` +
      `- 页眉、页脚、页码标 header/footer/page_number，并给 action "drop"。\n` +
      `- action 只在确实需要动分段时给，其余一律 "keep"：\n` +
      `  · **续句**：只有当**本段与紧随其后的那一段本是一段**（本段被从中间切开）时才给 "merge_next"。判据：\n` +
      `    **下一段的开头是小写字母、数字或左括号**（新段落不会从半句中间接续），且本段结尾没有句末标点。\n` +
      `    · 下一段以**大写字母**开头，或它是标题/图注/表格/元信息 → **不得给 merge_next**（那是新段落）。\n` +
      `    · 若只是"本段续自上一段"（例如跨页续接、上页末尾的半句续到本页），**不要**在本段给 merge_next：\n` +
      `      方向反了会把两段正常正文粘在一起，而且上一段根本不在这份列表里、本来就合不了。\n` +
      `  · 这一段里混了多种内容（典型："正文 + 独立公式 + 正文"）→ "split"，并在 parts 里**按阅读顺序**列出每一片：\n` +
      `    type 是这一片的真实类型；at 是这一片开头在**本地文本层里的原文文字**（照抄下面列表的写法，不要按你在图像上看到的排版写法写），10~40 字，第一片可以不给；\n` +
      `    是公式的那一片还要给 latex。\n` +
      `  · 同一段不要同时给 merge_next 和 split。\n` +
      `- group：同一张图/表的**图内文字与它的图注**给同一个正整数（同一页内唯一），不同图块用不同数字；独立成段的内容给 null。\n` +
      `- **公式一定要给 latex**：图片是唯一可靠的来源，程序从文本层抽出的是 "Y ̂ t" 这种残渣，无法渲染。\n` +
      `  例如图像上的 Ŷ_t = L(Ŷ_t, Y_t) + L(Ŷ_1, Y_1) 要写成 \\hat{Y}_t = \\mathcal{L}(\\hat{Y}_t, Y_t) + \\mathcal{L}(\\hat{Y}_1, Y_1)。\n` +
      `- inline：该段里的**每一个公式残渣都要给条目**（不要只给一部分，漏掉的就没法渲染了）。\n` +
      `  常见残渣形态：带组合抑扬符的 "Y ̂ t"、裸下标 "Y 1" / "Y t"、"S θ"、"L cycle,t"、"Y^t"。\n` +
      `  find 必须是该段文本里**逐字出现**的子串（照抄下面列表）、**不超过 20 个字符**，latex 是可渲染的 LaTeX。\n` +
      `  **不要给整句或整段公式**（那是 split 该做的事），该段确实没有残渣就给 []。\n` +
      `- 不要翻译，不要复述原文，不要解释。\n\n` +
      `程序的分段结果：\n${numbered}`;

    const systemInstruction =
      '你是学术论文版面分析器。只输出 JSON，不要 markdown 代码块，不要解释，不翻译原文。';

    const images = [{ mimeType: opts.mimeType || 'image/jpeg', base64: opts.imageBase64 }];
    // 默认 16000：实测 deepseek-flash 这类推理型视觉模型在 8000 时会把预算全花在推理上、
    // 正文 0 字符（那 8000 token 照样计费），加倍重试是必然的第二次往返 —— 不如一开始就够。
    const budget = Math.max(1500, Math.min(16000, cfg.get<number>('visionMaxTokens', 16000)));

    /**
     * 空回答自动加倍重试。
     *
     * 推理型视觉模型（如 deepseek-flash）会把 max_tokens 先花在推理上；
     * 预算不够时 finish_reason=length、content 为空，看起来像"模型没回答"。
     * 实测该模型在同一页给 8000 时依然**全是 reasoning、正文 0 字符**（那 8000 token 照样计费），
     * 16000 才稳定给出结果 —— 所以默认预算已经是 16000，这里再兜一层"加倍重试一次"，
     * 免得把这个坑甩给用户（他还得自己进设置改数字）。
     */
    const callWithBudget = async (maxOut: number) => {
      const vcfg = resolveVisionProviderConfig();
      if (!vcfg.isConfigured) {
        throw new LlmError({
          kind: vcfg.apiKey ? 'invalid-request' : 'no-key',
          model: vcfg.model,
          apiMessage: vcfg.reason || '视觉功能需要配置支持图片输入的视觉模型（如 Qwen-VL / Gemini / GPT-4o）。'
        });
      }
      const res = await callOpenAICompatStream({
        endpoint: vcfg.endpoint.replace(/\/+$/, ''),
        apiKey: vcfg.apiKey,
        model: vcfg.model,
        systemInstruction,
        turns: [{ role: 'user', text: prompt }],
        images,
        temperature: 0,
        maxOutputTokens: maxOut,
        jsonMode: true,
        idleTimeoutMs: 180000,
        totalTimeoutMs: 420000
      });
      return { text: res.text, model: vcfg.model, usage: res.usage as VisionSegmentationResult['usage'] };
    };

    let res: { text: string; model: string; usage?: VisionSegmentationResult['usage'] };
    try {
      res = await callWithBudget(budget);
    } catch (e: any) {
      const isEmpty = e instanceof LlmError && e.kind === 'empty';
      if (!isEmpty) throw e;
      const bigger = Math.min(16000, budget * 2);
      // 已经是上限就不再原样重发一次（同一提示、温度 0，结果只会一样，还多烧一次 token）
      if (bigger <= budget) {
        throw new LlmError({
          kind: 'empty',
          apiMessage: `视觉模型在 ${budget} token 预算下没有给出任何内容（推理型模型可能把预算全花在推理上）。请在设置里换一个视觉模型，或把「视觉最大输出 token」调到更高。`
        });
      }
      this.log(`视觉分割返回空（多半是推理吃光了 ${budget} token），加倍到 ${bigger} 重试一次`);
      res = await callWithBudget(bigger);
    }
    return this.toVisionResult(res.text, res.model, Date.now() - startedAt, res.usage, opts.segments.length);
  }

  /**
   * 视觉这一步用哪个模型。
   *
   * 单独一个设置项而不是沿用翻译模型：翻译用纯文本模型（便宜、快）就够，
   * 只有版面判断需要视觉。缺省时沿用问答模型（用户可能已经填了视觉模型）。
   * 另外对"明显不支持图片"的常见组合直接给出可操作的报错，而不是等 API 返回 400。
   */
  private visionModel(cfg: vscode.WorkspaceConfiguration, endpoint: string): string {
    const explicit = (cfg.get<string>('visionModel', '') || '').trim();
    if (explicit) return explicit;

    const inherited = (
      (cfg.get<string>('aiModel', '') || '').trim() ||
      (cfg.get<string>('modelName', '') || '').trim() ||
      ''
    ).trim();

    const looksTextOnly = /deepseek-(chat|reasoner)/i.test(inherited) || /^moonshot-v1-(8k|32k|128k)$/i.test(inherited);
    const isDeepSeek = /deepseek\.com/i.test(endpoint) || /deepseek/i.test(inherited);
    if (!inherited || looksTextOnly) {
      throw new LlmError({
        kind: 'invalid-request',
        apiMessage:
          `视觉分割需要一个能读图的模型，当前配置的「${inherited || '（空）'}」不支持图片。` +
          (isDeepSeek ? '请在设置里把「视觉模型」填成 deepseek-flash（DeepSeek 的视觉模型）。' : '请在设置里填写一个支持图片的模型（如 qwen-vl-max / glm-4v / gpt-4o 等）。')
      });
    }
    return inherited;
  }

  /** 解析视觉回包：容忍 ```json 围栏、校验编号、收敛类型取值 */
  private toVisionResult(
    raw: string,
    model: string,
    totalMs: number,
    usage?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number },
    /**
     * 请求时下发的分段条数。用于**按位置兜底对齐**（见下方 index 兜底那段的注释）：
     * 只有"回包条数与请求条数完全一致"时才敢按位置对齐，否则宁可不改。
     */
    expectedSegmentCount?: number
  ): VisionSegmentationResult {
    const text = (raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch (e: any) {
      throw new LlmError({
        kind: 'invalid-request',
        model,
        apiMessage: `视觉回包不是合法 JSON：${String(text).slice(0, 120)}`
      });
    }
    const allowed = new Set([
      'figure',
      'table',
      'figure_caption',
      'caption',
      'body',
      'heading',
      'formula',
      'formula_inline',
      'header',
      'footer',
      'reference',
      'page_number',
      'noise',
      'title',
      'abstract',
      'keywords',
      'metadata',
      'footnote',
      'significance'
    ]);
    /** 一部分一段的 LaTeX 与类型 —— 拆分点由 webview 在文本层里定位，这里只做形状与取值校验 */
    const cleanParts = (raw: any): VisionPart[] | undefined => {
      if (!Array.isArray(raw)) return undefined;
      const parts: VisionPart[] = [];
      for (const p of raw) {
        if (!p) continue;
        const t = String(p?.type || '');
        parts.push({
          type: allowed.has(t) ? t : 'body',
          at: typeof p?.at === 'string' && p.at.trim() ? p.at.trim().slice(0, 200) : undefined,
          latex: typeof p?.latex === 'string' && p.latex.trim() ? p.latex.trim().slice(0, 600) : undefined
        });
      }
      return parts.length >= 2 ? parts : undefined;
    };
    /** 行内公式替换表：find 必须足够长才可能定位得到，太短的（如单个字符）直接丢 */
    const cleanInline = (raw: any): VisionInlineMath[] | undefined => {
      if (!Array.isArray(raw)) return undefined;
      const list: VisionInlineMath[] = [];
      for (const it of raw) {
        const find = typeof it?.find === 'string' ? it.find.trim() : '';
        const latex = typeof it?.latex === 'string' ? it.latex.trim() : '';
        if (find.length < 2 || !latex) continue;
        list.push({ find: find.slice(0, 120), latex: latex.slice(0, 600) });
        if (list.length >= 8) break;
      }
      return list.length > 0 ? list : undefined;
    };
    const rawSegs = Array.isArray(parsed?.segments) ? parsed.segments : [];
    /*
     * 段落编号的兜底（2026-10-04 实测抓到的真 bug）。
     *
     * 【症状】用户真实数据里，整页视觉纠错**完全没生效**：论文标题、作者块始终是 body，
     * 于是被 looksNonProse 当成"非叙述内容"原样保留 → 界面上"译文"就是英文原文。
     * 而视觉模型其实判对了（缓存里 8 条全是 title/title/metadata/abstract/heading/body）。
     *
     * 【根因】模型回来的 segment 里**没有 `i`**（也没有 `index`），
     * 而旧代码 `Number(s?.i ?? s?.index)` 拿不到编号就 `continue` —— 8 条全被丢掉，
     * 类型纠错落不到任何段落上。提示词里虽然要求 `"i"`，但模型并不保证给。
     *
     * 【为什么能安全兜底】提示词明确要求"segments 请按你判断的阅读顺序排列，
     * 每个 i 必须恰好出现一次，不要新增、不要漏掉"。所以当**回包条数与请求条数完全相等**
     * 时，数组下标就是段落编号（prompt 的第 i 条 = 回包的第 i 条），这是提示词本身给出的契约。
     * 条数不等时**绝不按位置猜**：那会把 A 段的类型安到 B 段上，比不纠错更坏（会误折叠真正文）。
     */
    const anyExplicitIndex = rawSegs.some((s: any) => Number.isFinite(Number(s?.i ?? s?.index)));
    const positionalOk =
      !anyExplicitIndex &&
      typeof expectedSegmentCount === 'number' &&
      expectedSegmentCount > 0 &&
      rawSegs.length === expectedSegmentCount;
    if (!anyExplicitIndex && !positionalOk) {
      this.log(
        `[Vision] 回包既没有段落编号 i，条数(${rawSegs.length})又与请求(${expectedSegmentCount ?? '?'})不一致 —— 放弃本次纠错（宁可不改，也不按位置猜）`
      );
    }
    const segments: VisionSegment[] = [];
    for (let si = 0; si < rawSegs.length; si++) {
      const s = rawSegs[si];
      const explicit = Number(s?.i ?? s?.index);
      const i = Number.isFinite(explicit) ? explicit : positionalOk ? si : NaN;
      if (!Number.isFinite(i)) continue;
      const type = String(s?.type || '');
      const action = String(s?.action || 'keep');
      const group = Number(s?.group);
      segments.push({
        index: i,
        type: allowed.has(type) ? type : 'body',
        order: Number.isFinite(Number(s?.order)) ? Number(s.order) : undefined,
        // 图块编号：只接受正整数（模型偶尔给 "1a" / 0 / null，一律当"没有分组"）
        group: Number.isInteger(group) && group > 0 ? group : undefined,
        action: (['keep', 'merge_next', 'split', 'drop'].includes(action) ? action : 'keep') as VisionSegment['action'],
        why: typeof s?.why === 'string' ? s.why.slice(0, 60) : undefined,
        // 公式的 LaTeX 转写：文本层给不出（抽出来是 "Y ̂ t" 这种残渣），只有图像可靠
        latex: typeof s?.latex === 'string' && s.latex.trim() ? s.latex.trim().slice(0, 600) : undefined,
        // 拆分：优先用 v2 的 parts（每片自带类型与 LaTeX）；只有老式 splitAt 时留空，由 webview 兜底
        parts: cleanParts(s?.parts),
        // 拆分点：新片段开头的原文文字，webview 据此在 charMap 上找切点
        splitAt: Array.isArray(s?.splitAt)
          ? s.splitAt
              .filter((t: any) => typeof t === 'string' && t.trim())
              .map((t: string) => t.trim().slice(0, 200))
          : undefined,
        inline: cleanInline(s?.inline)
      });
    }
    if (segments.length === 0) {
      throw new LlmError({ kind: 'empty', model, apiMessage: '视觉回包里没有任何分段（segments 为空）' });
    }
    return {
      version: VISION_PROTOCOL_VERSION,
      columns: Number.isFinite(Number(parsed?.columns)) ? Number(parsed.columns) : undefined,
      segments,
      fixes: typeof parsed?.fixes === 'string' ? parsed.fixes.slice(0, 200) : undefined,
      model,
      totalMs,
      usage
    };
  }

  public async parseAndTranslatePageVision(
    _pageImageBase64: string,
    _rawText: string,
    _pageNum: number,
    _targetLang?: string
  ): Promise<StructuredParagraph[]> {
    // 【历史注记】这里曾经让视觉模型直接给"结构化段落 + 坐标"，结果证明坐标不可靠，
    // 于是停用。现在的做法见 segmentPageWithVision()：视觉只判断结构与类型，
    // 坐标继续由本地文本层给出（charMap/spans 精确到字符）。
    throw new LlmError({
      kind: 'invalid-request',
      apiMessage: '视觉结构化解析（带坐标）已废弃，请使用 segmentPageWithVision()'
    });
  }

  public async locateParagraphVisual(
    _pageImageBase64?: string,
    _text?: string,
    _pageNum?: number
  ): Promise<number[][]> {
    // 同上：视觉给的框不够精确，划线高亮一律用本地 DOM/文本层坐标。
    throw new LlmError({
      kind: 'invalid-request',
      apiMessage: '视觉定位已废弃（本地 DOM 高亮更精确），请使用文本层坐标'
    });
  }

  private toStructured(raw: string, withBoxes: boolean): StructuredParagraph[] {
    let text = (raw || '').trim();
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) text = fence[1].trim();
    let arr: any;
    try {
      arr = JSON.parse(text);
    } catch {
      const a = text.indexOf('[');
      const b = text.lastIndexOf(']');
      if (a < 0 || b <= a) throw new LlmError({ kind: 'parse', apiMessage: '结构化解析返回非 JSON' });
      arr = JSON.parse(text.slice(a, b + 1));
    }
    if (!Array.isArray(arr)) throw new LlmError({ kind: 'parse', apiMessage: '结构化解析返回的不是数组' });
    return arr
      .map((it: any) => ({
        type: it.type || 'body',
        original: String(it.original || '').replace(/\s+/g, ' ').trim(),
        translation: String(it.translation || '').trim(),
        boxes: withBoxes && Array.isArray(it.boxes) ? it.boxes : undefined
      }))
      .filter(p => p.original.length > 0);
  }

  // ==========================================================================
  // 低层 HTTP（仅内置免费翻译使用；大模型走 llmClient）
  // ==========================================================================

  private httpGet(targetUrl: string, timeoutMs = 8000): Promise<string> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.get(
        targetUrl,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          },
          timeout: timeoutMs
        },
        res => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP error ${res.statusCode}`));
            return;
          }
          let data = '';
          res.setEncoding('utf8');
          res.on('data', chunk => (data += chunk));
          res.on('end', () => resolve(data));
        }
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });
    });
  }

  private httpPost(
    targetUrl: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs = 60000
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'https:' ? https : http;
      const options = {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs
      };

      const req = client.request(targetUrl, options, res => {
        if (res.statusCode && res.statusCode >= 400) {
          let errData = '';
          res.on('data', chunk => (errData += chunk));
          res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${errData}`)));
          return;
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (data += chunk));
        res.on('end', () => resolve(data));
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('LLM Request timeout'));
      });
      req.write(body);
      req.end();
    });
  }
}
