/**
 * XY-Cut Zone + Column + Bilingual Academic Layout & 2D Math Solver
 * (`src/core/layout/academicLayoutEngine.ts`)
 *
 * Guarantees:
 * - Strict 1:1 `cleanText.length === charMap.length` invariant by construction (`TextBufferBuilder`).
 * - Zero span wipeouts from figure/diagram vector lines (`classifyPageVectors`).
 * - True 2D spatial math reconstruction (`\frac`, `\sqrt`, `\sum`, scripts, `aligned`/`cases`)
 *   + smart neighbor-masked `formulaCropRect` + `⟦M1⟧` inline math token registry.
 * - Full English + Chinese (CJK) academic paper support + safe handling of 0-text/image pages.
 */

import {
  AcademicParagraph,
  CharMapEntry,
  ChartMeta,
  ClassifiedPageVectors,
  DecodedGlyphItem,
  InlineMathToken,
  ParagraphSegment,
  ParagraphType,
  PdfTextItemLike,
  RawPageGraphics,
  SentenceSpan,
  TableRegionBox,
  TopDownRect,
  VectorHLine,
  VectorRect,
} from '../types';
import { decodePageGlyphs } from '../glyphs/fontDecoder';
import { classifyPageVectors, inspectCaptionContext, isRunningHeaderText } from './vectorGraphics';
import {
  buildInlineMathRegistry,
  computeFormulaCropBox,
  evaluateDisplayFormulaLine,
  isEquationTagText,
  MATH_OPERATOR_WORDS,
  reconstructMath2D,
} from '../math/mathEngine2D';

const COMPOUND_HYPHEN_PREFIXES = new Set([
  'self', 'cross', 'multi', 'pre', 'post', 'co', 'non', 'anti', 'sub', 'super', 'semi',
  'pseudo', 'meta', 'inter', 'intra', 'over', 'under', 're', 'two', 'three', 'four', 'five',
  'six', 'zero', 'one', 'single', 'dual', 'double', 'triple', 'full', 'half', 'high', 'low',
  'long', 'short', 'large', 'small', 'real', 'fine', 'coarse', 'open', 'closed', 'end',
  'first', 'second', 'third', 'top', 'bottom', 'up', 'down', 'out', 'in', 'well', 'so',
  'step', 'layer', 'token', 'feature', 'image', 'text', 'pixel', 'object', 'point', 'patch',
  'task', 'class', 'label', 'loss', 'weight', 'batch', 'time', 'scale', 'free', 'based',
  'driven', 'aware', 'wise', 'like', 'level', 'order', 'shot', 'way', 'fold', 'bit', 'dim',
  'view', 'pass', 'stage', 'head', 'block', 'hop', 'edge', 'grid', 'pose', 'frame', 'video',
  'audio', 'vision', 'language', 'domain', 'source', 'target', 'zero', 'few', 'many', 'mid',
  'fast', 'slow', 'hard', 'soft', 'auto', 'semi', 'quasi', 'ultra', 'hyper', 'mini', 'micro',
  'macro', 'all', 'best', 'worst', 'nearest', 'global', 'local', 'joint', 'pair', 'channel',
  'spatial', 'temporal', 'depth', 'width', 'height', 'aspect', 'anchor', 'box', 'region',
  'mask', 'query', 'key', 'value', 'graph', 'tree', 'node', 'state', 'policy', 'reward',
  'gradient', 'back', 'forward', 'feed', 'ground', 'pseudo', 'weakly', 'strongly', 'fully',
  'partly', 'newly', 'hand', 'user', 'human', 'data', 'model', 'test', 'train', 'zero',
]);

const COMPOUND_HYPHEN_SUFFIXES = new Set([
  'based', 'free', 'aware', 'wise', 'like', 'driven', 'level', 'levels', 'order', 'shot',
  'way', 'stage', 'stages', 'step', 'steps', 'head', 'heads', 'scale', 'scaled', 'time',
  'trained', 'tuned', 'tuning', 'training', 'attention', 'dimensional', 'fold', 'olds',
  'side', 'end', 'to', 'of', 'the', 'in', 'on', 'by', 'up', 'down', 'out', 'net', 'network',
  'loss', 'map', 'maps', 'norm', 'pooling', 'encoder', 'decoder', 'supervised', 'labeled',
]);

/**
 * Determine whether a trailing hyphen at a line break joins a genuine compound word
 * (e.g. `self-attention`, `end-to-end`, `k-shot`) vs a soft syllable wrap (`optimiza-` + `tion`).
 */
export function isProtectedCompoundHyphen(prevWord: string, nextWord = ''): boolean {
  const prev = String(prevWord || '').trim();
  const next = String(nextWord || '').trim();
  if (!prev) return false;
  // Already contains an internal hyphen (`state-of-the-`, `end-to-`) -> compound phrase
  if (prev.includes('-')) return true;
  // Single letter prefix (`k-shot`, `n-gram`, `x-axis`, `t-test`) is never a syllable split
  if (/^[A-Za-z]$/.test(prev)) return true;
  const prevLow = prev.toLowerCase();
  const nextLow = next.toLowerCase();
  if (COMPOUND_HYPHEN_PREFIXES.has(prevLow)) return true;
  if (nextLow && COMPOUND_HYPHEN_SUFFIXES.has(nextLow)) return true;
  return false;
}

/**
 * Atomic 1:1 builder for `cleanText` and `charMap`.
 * Every character push, pop, or trim mutates BOTH arrays in lockstep so desynchronization is impossible.
 */
export class TextBufferBuilder<TSpan = unknown> {
  private chars: string[] = [];
  private map: Array<CharMapEntry<TSpan>> = [];

  get length(): number {
    return this.chars.length;
  }

  lastChar(): string {
    return this.chars.length > 0 ? this.chars[this.chars.length - 1] : '';
  }

  secondLastChar(): string {
    return this.chars.length > 1 ? this.chars[this.chars.length - 2] : '';
  }

  sliceText(start = 0, end = this.chars.length): string {
    return this.chars.slice(start, end).join('');
  }

  peekTrailingWordBeforeHyphen(): string {
    if (this.chars.length < 2) return '';
    let idx = this.chars.length - 1;
    while (idx > 0 && !/[\s(\["'“‘/\\]/.test(this.chars[idx - 1])) {
      idx--;
    }
    return this.chars.slice(idx, this.chars.length - 1).join('');
  }

  appendSpace(): void {
    if (this.chars.length === 0 || /\s/.test(this.lastChar())) return;
    this.chars.push(' ');
    this.map.push({ span: null, offset: 0 });
  }

  appendText(text: string, span: TSpan | null, startOffset = 0): void {
    for (let i = 0; i < text.length; i++) {
      this.chars.push(text[i]);
      this.map.push(span ? { span, offset: startOffset + i } : { span: null, offset: 0 });
    }
  }

  /** Atomically pop soft line-wrap hyphen unless it forms a protected compound word */
  stripTrailingWrapHyphen(nextFirstWord = ''): boolean {
    if (this.chars.length < 2) return false;
    const last = this.lastChar();
    if (last !== '-' && last !== '‐') return false;
    // Only strip hyphen if preceded by an ASCII letter (e.g. `optimiza-` + `tion`)
    const prev = this.secondLastChar();
    if (!/[A-Za-z]/.test(prev)) return false;
    const prevWord = this.peekTrailingWordBeforeHyphen();
    if (isProtectedCompoundHyphen(prevWord, nextFirstWord)) return false;
    this.chars.pop();
    this.map.pop();
    return true;
  }

  trim(): number {
    while (this.chars.length > 0 && /\s/.test(this.chars[this.chars.length - 1])) {
      this.chars.pop();
      this.map.pop();
    }
    let lead = 0;
    while (lead < this.chars.length && /\s/.test(this.chars[lead])) {
      lead++;
    }
    if (lead > 0) {
      this.chars.splice(0, lead);
      this.map.splice(0, lead);
    }
    return lead;
  }

  build(): { cleanText: string; charMap: Array<CharMapEntry<TSpan>>; leadingTrimmed: number } {
    const leadingTrimmed = this.trim();
    return {
      cleanText: this.chars.join(''),
      charMap: this.map.slice(),
      leadingTrimmed,
    };
  }
}

/** Bilingual (English + CJK) academic sentence splitter with exact `startIdx` / `endIdx` */
export function splitSentencesBilingual(text: string): SentenceSpan[] {
  if (!text) return [];

  // Check if paragraph is predominantly CJK (Chinese/Japanese)
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjkCount >= 6 && cjkCount >= text.length * 0.15) {
    const out: SentenceSpan[] = [];
    const re = /[^。！？；\n]+(?:[。！？；]+[”’」』）)】"'\]]*)?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const raw = m[0];
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lead = raw.length - raw.trimStart().length;
      const startIdx = m.index + lead;
      out.push({
        text: trimmed,
        startIdx,
        endIdx: startIdx + trimmed.length,
      });
    }
    return out.length > 0 ? out : [{ text: text.trim(), startIdx: 0, endIdx: text.length }];
  }

  const out: SentenceSpan[] = [];
  const endRegex =
    /([.?!]["'”’)\]]?(?:\s*\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\)|(?:\[\d{1,3}(?:[,–-]\d{1,3})*\]|\d{1,2})(?=\s|$))?|[,;]\s*\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\))(\s+|$)/g;
  const ABBREV_RE = new RegExp(
    '(?:\\b(?:et\\s+al|e\\.g|i\\.e|i\\.i\\.d|w\\.r\\.t|a\\.k\\.a|s\\.t|w\\.l\\.o\\.g|cf|vs|etc|fig|figs|tab|eq|eqs|ref|refs|no|vol|pp|sec|secs|ch|chap|' +
      'dr|mr|mrs|ms|prof|approx|ca|min|max|avg|std|ed|eds|al|inc|ltd|univ|dept|resp|suppl)\\.' +
      '|(?:^|[\\s(])(?:[A-Za-z]\\.){2,})$',
    'i'
  );
  const LIST_MARKER_RE =
    /^(?:[(\[]?\s*(?:\d{1,2}|[IVXLC]{1,6}|[a-z])\s*[)\].:：]|(?:\d{1,2}|[IVXLC]{1,6})\.\d+[.)])$/;

  let searchFrom = 0;
  let match: RegExpExecArray | null;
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
      // Preceded by dot (e.g. ".." or ". .")
      if (/(?:\.\s*|\.)$/.test(text.slice(0, match.index))) continue;
      // Followed by dot (e.g. "..", " .", " . .")
      if (/^\s*\./.test(text.slice(endPos))) continue;
    }

    const nextRaw = text.slice(endPos).replace(/^\s+/, '');
    if (/(?:^|:\s*)\d{1,2}\.$/.test(body) && /^[A-Z]/.test(nextRaw)) continue;
    if (/^[,;]/.test(match[1]) && /^[a-z]/.test(nextRaw)) continue;

    // Bare footnote superscript after period (`on ImageNet.1 Next...` or `work.[1] Next...`):
    // Only split if preceded by a non-digit (never split decimals like `v2.1 Next`) and next token starts a sentence
    const bareFootnoteMatch = match[1].match(/^([.?!]["'”’)\]]?)(\[\d{1,3}(?:[,–-]\d{1,3})*\]|\d{1,2})$/);
    if (bareFootnoteMatch) {
      const charBeforeDot = match.index > 0 ? text[match.index - 1] : '';
      if (/\d/.test(charBeforeDot)) continue;
      if (!nextRaw || !/^[A-Z\u4e00-\u9fff⟦"'“(]/.test(nextRaw)) continue;
      const beforeFootnote = body.slice(0, body.length - bareFootnoteMatch[2].length).trim();
      if (ABBREV_RE.test(beforeFootnote)) continue;
    }

    // 3. A sentence boundary cannot be directly followed by punctuation or lowercase letters
    if (nextRaw.length > 0) {
      if (/^[,;:)]/.test(nextRaw)) continue;
      if (isDot && /^[a-z]/.test(nextRaw)) continue;
    }

    const trailingEqMatch = body.match(/([.?!]["'”’)\]]?)\s*(\((?:[1-9]\d{0,2}|[A-Z]?\d+(?:\.\d+)*)\))$/);
    if (trailingEqMatch) {
      const mainSentence = body.slice(0, body.length - trailingEqMatch[0].length) + trailingEqMatch[1];
      if (ABBREV_RE.test(mainSentence.trim())) continue;
      const hasMathSymbol = /[-=+\\/_′'⊤√*^<>≈≤≥~·⟦]|Attention|softmax|MultiHead/i.test(mainSentence);
      const nextIsCapitalWord = /^[A-Z][a-z]/.test(nextRaw);
      if (!hasMathSymbol && nextIsCapitalWord) {
        endPos = match.index + trailingEqMatch[1].length;
        body = text.slice(searchFrom, endPos).trim();
      }
    } else if (!bareFootnoteMatch && ABBREV_RE.test(body)) {
      continue;
    }

    if (LIST_MARKER_RE.test(body)) continue;

    const raw = text.slice(searchFrom, endPos);
    const lead = raw.length - raw.trimStart().length;
    out.push({ text: body, startIdx: searchFrom + lead, endIdx: endPos });
    searchFrom = endPos;
    while (searchFrom < text.length && /\s/.test(text[searchFrom])) searchFrom++;
  }

  const tailRaw = text.slice(searchFrom);
  const tail = tailRaw.trim();
  if (tail) {
    const lead = tailRaw.length - tailRaw.trimStart().length;
    out.push({
      text: tail,
      startIdx: searchFrom + lead,
      endIdx: searchFrom + lead + tail.length,
    });
  }
  return out;
}

interface VisualLine<TSpan> {
  y: number;
  top: number;
  bottom: number;
  minX: number;
  maxX: number;
  h: number;
  section: string;
  colLeft: number;
  colRight: number;
  glyphs: DecodedGlyphItem[];
  spans: Array<TSpan | null>;
  bars: VectorHLine[];
  text: string;
  isDisplayMath: boolean;
  hasEquationTag: boolean;
  isFootnote: boolean;
  isAlgorithm: boolean;
  isMetadata?: boolean;
  isFigureLabel?: boolean;
}

export interface SolveAcademicPageOptions<TSpan = unknown> {
  pageNum: number;
  items: PdfTextItemLike[];
  spans?: Array<TSpan | null>;
  pageW: number;
  pageH: number;
  fontNames?: Record<string, string> | null;
  rawGraphics?: RawPageGraphics | null;
  splitBlockFormula?: boolean;
}

export interface SolvedAcademicPage<TSpan = unknown> {
  paras: Array<AcademicParagraph<TSpan>>;
  glyphs: DecodedGlyphItem[];
  vectors: ClassifiedPageVectors;
  bodyFontSize: number;
  twoColumn: boolean;
  gutterX: number;
  pageW: number;
  pageH: number;
}

/**
 * Detect whether a page uses a two-column academic grid (even if top/bottom has full-width title/abstract/figures).
 */
function detectPageColumns(
  glyphs: DecodedGlyphItem[],
  pageW: number,
  bodyFontSize: number
): {
  twoColumn: boolean;
  gutterX: number;
  leftMargin: number;
  rightMargin: number;
  leftColRight: number;
  rightColLeft: number;
} {
  const valid = glyphs.filter((g) => !g.isDelimiterExt && g.text.trim().length > 0);
  if (valid.length === 0) {
    return {
      twoColumn: false,
      gutterX: pageW * 0.5,
      leftMargin: pageW * 0.12,
      rightMargin: pageW * 0.88,
      leftColRight: pageW * 0.48,
      rightColLeft: pageW * 0.52,
    };
  }

  const xs = valid.map((g) => g.x).sort((a, b) => a - b);
  const rs = valid.map((g) => g.right).sort((a, b) => a - b);
  const leftMargin = xs[Math.floor(xs.length * 0.04)] ?? pageW * 0.1;
  const rightMargin = rs[Math.min(rs.length - 1, Math.floor(rs.length * 0.96))] ?? pageW * 0.9;

  // Group into visual y-rows and split across horizontal gaps >= 9pt
  const segGap = Math.max(8, bodyFontSize * 0.95);
  const rows: Array<{ y: number; segs: Array<{ minX: number; maxX: number; chars: number }> }> = [];
  for (const g of valid) {
    let row = rows.find((r) => Math.abs(r.y - g.y) <= Math.max(2.8, bodyFontSize * 0.32));
    if (!row) {
      row = { y: g.y, segs: [] };
      rows.push(row);
    }
    row.segs.push({ minX: g.x, maxX: g.right, chars: g.text.trim().length });
  }

  let dualColRows = 0;
  let leftOnlyLines = 0;
  let rightOnlyLines = 0;
  const dualPairs: Array<{ aMax: number; bMin: number; aChars: number; bChars: number }> = [];
  const singleWideSegs: Array<{ minX: number; maxX: number; chars: number }> = [];
  const leftEnds: number[] = [];
  const rightStarts: number[] = [];
  const midLo = pageW * 0.40;
  const midHi = pageW * 0.60;

  for (const r of rows) {
    r.segs.sort((a, b) => a.minX - b.minX);
    const merged: Array<{ minX: number; maxX: number; chars: number }> = [];
    for (const s of r.segs) {
      const prev = merged[merged.length - 1];
      if (prev && s.minX - prev.maxX <= segGap) {
        prev.maxX = Math.max(prev.maxX, s.maxX);
        prev.chars += s.chars;
      } else {
        merged.push({ ...s });
      }
    }
    if (merged.length === 2) {
      const [a, b] = merged;
      const gapMid = (a.maxX + b.minX) / 2;
      if (
        a.chars >= 10 &&
        b.chars >= 10 &&
        b.minX - a.maxX >= Math.max(11, bodyFontSize * 1.1) &&
        gapMid >= midLo &&
        gapMid <= midHi &&
        a.minX < pageW * 0.28 &&
        b.maxX > pageW * 0.65
      ) {
        dualColRows++;
        dualPairs.push({ aMax: a.maxX, bMin: b.minX, aChars: a.chars, bChars: b.chars });
        leftEnds.push(a.maxX);
        rightStarts.push(b.minX);
      }
    } else if (merged.length === 1) {
      const [s] = merged;
      if (s.chars >= 18) {
        singleWideSegs.push(s);
      }
      if (s.chars >= 15) {
        if (s.maxX < midHi && s.minX < pageW * 0.3) {
          leftOnlyLines++;
          leftEnds.push(s.maxX);
        } else if (s.minX > midLo && s.maxX > pageW * 0.7) {
          rightOnlyLines++;
          rightStarts.push(s.minX);
        }
      }
    }
  }

  const isTwoCol =
    dualColRows >= 3 ||
    (leftOnlyLines >= 5 && rightOnlyLines >= 5) ||
    (dualColRows >= 2 && (leftOnlyLines >= 3 || rightOnlyLines >= 3));

  if (isTwoCol && leftEnds.length > 0 && rightStarts.length > 0) {
    leftEnds.sort((a, b) => a - b);
    rightStarts.sort((a, b) => a - b);
    const leftColRight = leftEnds[Math.floor(leftEnds.length * 0.75)];
    const rightColLeft = rightStarts[Math.floor(rightStarts.length * 0.25)];
    const gutterX = (leftColRight + rightColLeft) / 2;

    // Verify gutter sits cleanly near page center and isn't dominated by full-width single-column prose!
    const tightDualRows = dualPairs.filter(
      (p) => p.aMax <= gutterX + 2 && p.bMin >= gutterX - 2
    ).length;
    const bridgingRows = singleWideSegs.filter(
      (s) => s.minX < gutterX - 24 && s.maxX > gutterX + 24 && s.chars >= 20
    ).length;
    const singleColDominates = bridgingRows > tightDualRows * 1.6 && tightDualRows < 10;
    const hasConsistentColumns =
      tightDualRows >= 4 || (leftOnlyLines >= 5 && rightOnlyLines >= 5 && bridgingRows <= 4);

    if (
      rightColLeft - leftColRight >= Math.max(8, bodyFontSize * 0.85) &&
      gutterX >= pageW * 0.41 &&
      gutterX <= pageW * 0.59 &&
      hasConsistentColumns &&
      !singleColDominates
    ) {
      return {
        twoColumn: true,
        gutterX,
        leftMargin,
        rightMargin,
        leftColRight,
        rightColLeft,
      };
    }
  }

  return {
    twoColumn: false,
    gutterX: pageW * 0.5,
    leftMargin,
    rightMargin,
    leftColRight: rightMargin,
    rightColLeft: leftMargin,
  };
}

function classifyHeadingOrSpecialType(
  lineText: string,
  lineFontSize: number,
  isBold: boolean,
  bodyFontSize: number,
  pageNum: number,
  yRatioFromTop: number
): ParagraphType | null {
  const t = lineText.trim();
  if (!t) return null;

  // Title on Page 1 top 35% with noticeably larger font
  if (pageNum === 1 && yRatioFromTop <= 0.36 && lineFontSize >= bodyFontSize * 1.32 && t.length >= 8 && t.length <= 240) {
    if (!/^(?:arXiv:|Proceedings|IEEE|ACM|CVPR|ICCV|ECCV|NeurIPS|ICML|ICLR)/i.test(t)) {
      return 'title';
    }
  }

  // Abstract / Keywords (English & Chinese)
  if (/^(?:Abstract|ABSTRACT|摘\s*要)\b[:：.—–\-]?/i.test(t)) {
    return t.length <= 16 ? 'heading' : 'abstract';
  }
  if (/^(?:Keywords?|Index\s+Terms|关\s*键\s*词)\b[:：.—–\-]?/i.test(t)) {
    return 'keywords';
  }

  // Front-matter metadata on Page 1 upper half (emails, affiliations, locations, authors, preprints, code/project links)
  if (pageNum === 1 && yRatioFromTop <= 0.56 && t.length <= 200) {
    const looksSentence =
      /[.!?]\s*$/.test(t) &&
      (t.match(/\b(?:the|a|an|is|are|was|were|we|our|this|that|which|in|for|with|and|to|of|by)\b/g) || []).length >= 3;
    if (!looksSentence) {
      const hasEmailOrUrl = /\S+@\S+\.\S+|https?:\/\/\S+/i.test(t);
      const hasFrontKeyword =
        /^(?:\*?\s*Equal\s+contribution|Corresponding\s+author|Preprint\.?|Under\s+review|Published\s+(?:as|in)|Accepted\s+(?:to|at)|Project\s+page\s*[:：]|Code\s*[:：]|ORCID\s*[:：])/i.test(
          t
        );
      const hasAffilKeyword =
        /\b(?:Department|School|College|Faculty|Institute|University|Laboratory|Lab|Center|Academy|Hospital|Research)\b/i.test(
          t
        ) && !/[.!?]\s*$/.test(t);
      const hasCityCountry =
        /^[A-Z][A-Za-z.\s-]+,\s*(?:China|USA|U\.S\.A\.|UK|Japan|Korea|Germany|France|Canada|Australia|Singapore|Malaysia|India|Switzerland|Netherlands|Italy|Spain|[A-Z]{2})(?:\s+[A-Z][A-Za-z.\s-]+,\s*(?:China|USA|UK|Malaysia|Singapore|Japan|Korea|[A-Z]{2}))*$/i.test(
          t
        );
      const stopCount = (t.match(/\b(?:the|a|an|is|are|was|were|we|our|this|that|which|in|for|with|to|of|by)\b/g) || []).length;
      const authorNames = t.match(/\b[A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z]+(?:[\d,*†‡∗]|\s)*\b/g) || [];
      const looksAuthorRow = authorNames.length >= 2 && stopCount <= 1 && !/[.!?]\s*$/.test(t) && !/^\d+\.\d+/.test(t);
      if (hasEmailOrUrl || hasFrontKeyword || hasAffilKeyword || hasCityCountry || looksAuthorRow) {
        return 'metadata';
      }
    }
  }

  // Captions (`Figure 1:`, `Fig. 2.`, `Table 1:`, `Extended Data Fig. 1:`, `Supplementary Table S1:`, `图 1`, `表 2`) — exclude inline prose references like `Fig. 4 shows...`
  if (
    /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Fig(?:ure)?s?\.?\s*[A-Za-z]?\d+(?:\.\d+)?|Tab(?:le)?s?\.?\s*[A-Za-z]?[IVX\d]+(?:\.\d+)?|Chart\s*[A-Za-z]?\d+|Scheme\s*[A-Za-z]?\d+|Diagram\s*[A-Za-z]?\d+|图\s*[A-Za-z]?\d+(?:\.\d+)?|表\s*[A-Za-z]?\d+(?:\.\d+)?)\b[\s.:：—–\-]/i.test(
      t
    )
  ) {
    const proseRefMatch =
      /^(?:Fig(?:ure)?s?\.?\s*[A-Za-z]?\d+|Tab(?:le)?s?\.?\s*[A-Za-z]?[IVX\d]+)\s+([a-z]{2,})\b/.exec(t);
    const isInlineProseRef =
      proseRefMatch &&
      /^(?:shows?|compares?|illustrates?|presents?|lists?|reports?|summarizes?|demonstrates?|depicts?|visualizes?|gives?|provides?|contains?|is|are|was|were|can|also|and|in|on|with|to|for|we|has|have)$/.test(
        proseRefMatch[1]
      );
    if (!isInlineProseRef) {
      return 'caption';
    }
  }

  // Section headings (English `1. Introduction`, `II. RELATED WORK`, `3.2. Two-stage Training` & Chinese `1 引言`, `一、引言`)
  // Title word MUST have at least 3 letters (e.g. `1. Introduction`, not `1 X` or `1 N` math fragments!)
  const bodyAfterNum = t.replace(/^\d+(?:\.\d+)*\.?\s*/, '').trim();
  const hasAllowedTrailingPeriod =
    /^\d+(?:\.\d+)*\.?\s+\S/.test(t) &&
    t.length <= 65 &&
    !/[,;]/.test(t) &&
    (isBold || lineFontSize >= bodyFontSize * 1.03);
  const endsSentence = /[.!?。！？]\s*$/.test(bodyAfterNum) && !hasAllowedTrailingPeriod;
  if (
    t.length <= 115 &&
    !endsSentence &&
    !/[∑∏∫√=+−/|<>≈≤≥]/.test(t) &&
    (/^(?:[IVX]{1,5}\.|[1-9]\d?(?:\.\d+){0,3}\.?)\s+([A-Z][A-Za-z-]{2,}|[\u4e00-\u9fff])/.test(t) ||
      /^[一二三四五六七八九十]+[、.]\s*[\u4e00-\u9fff]/.test(t) ||
      (/^(?:Introduction|Related\s+Work|Background|Preliminaries|Method(?:ology|s)?|Approach|Experiments?|Evaluation|Results?|Discussion|Conclusion(?:s)?|References|Acknowledg(?:e)?ments?|Appendix|参考文献|致\s*谢|结\s*论|引\s*言)$/i.test(
        t
      ) &&
        (isBold || lineFontSize >= bodyFontSize * 1.05)))
  ) {
    return 'heading';
  }

  return null;
}

function canContinueHeadingLine(
  curLines: Array<{ text: string; h: number; y: number; section: string; glyphs: DecodedGlyphItem[] }>,
  nextLn: { text: string; h: number; y: number; section: string; isDisplayMath: boolean; isFootnote: boolean; glyphs: DecodedGlyphItem[] } | undefined,
  bodyFontSize: number,
  pageNum: number,
  pageH: number
): boolean {
  if (!nextLn || curLines.length === 0) return false;
  if (nextLn.isDisplayMath || nextLn.isFootnote) return false;
  const last = curLines[curLines.length - 1];
  if (nextLn.section !== last.section) return false;
  if (last.y - nextLn.y > Math.max(last.h, bodyFontSize) * 1.72) return false;
  if (/[.!?。！？]\s*$/.test(last.text.trim())) return false;
  const nxtText = nextLn.text.trim();
  if (!nxtText || nxtText.length > 90 || /[.!?。！？]\s*$/.test(nxtText)) return false;
  if (/[∑∏∫√=<>]/.test(nxtText)) return false;

  const nxtBold = nextLn.glyphs.some((g) => g.isBold);
  const nxtYRatio = (pageH - nextLn.y) / Math.max(1, pageH);
  // Stop if next line starts a separate heading/caption/abstract/metadata block
  if (classifyHeadingOrSpecialType(nxtText, nextLn.h, nxtBold, bodyFontSize, pageNum, nxtYRatio)) {
    return false;
  }

  const headBold = curLines[0].glyphs.some((g) => g.isBold);
  const sameSize = Math.abs(nextLn.h - curLines[0].h) <= 1.1;
  const styledAsHeading = nextLn.h >= bodyFontSize * 1.08 || (headBold && nxtBold);
  return sameSize && styledAsHeading && curLines.length < 4;
}

function splitRowGlyphSegments(
  rowGlyphs: DecodedGlyphItem[],
  gapThreshold: number
): Array<{ x0: number; x1: number; glyphs: DecodedGlyphItem[] }> {
  const sorted = rowGlyphs.slice().sort((a, b) => a.x - b.x);
  const segs: Array<{ x0: number; x1: number; glyphs: DecodedGlyphItem[] }> = [];
  for (const g of sorted) {
    const prev = segs[segs.length - 1];
    if (prev && g.x - prev.x1 < gapThreshold) {
      prev.glyphs.push(g);
      prev.x1 = Math.max(prev.x1, g.right);
    } else {
      segs.push({ x0: g.x, x1: g.right, glyphs: [g] });
    }
  }
  return segs;
}

/**
 * Detect Page-1 author/affiliation grids (e.g. `Letian Fu* 1,2  Justin Yu* 2  ...` with superscript
 * affiliation numbers) so multi-column author rows are never misclassified as uncaptioned data tables.
 */
function looksLikeAuthorOrAffiliationBlock(cells: string[], fullText: string): boolean {
  const joined = String(fullText || '').replace(/\s+/g, ' ').trim();
  if (!joined) return false;
  const hasRealMetricNum = /\d+\.\d+|\d+\s*%|\b\d{3,}\b/.test(joined);
  if (hasRealMetricNum) return false;

  const hasAffilKw =
    /@|\b(?:University|Institute|Department|Dept\.?|Laboratory|School\s+of|Equal\s+contribution|Correspondence|NVIDIA|Google|Meta|Microsoft|Stanford|Berkeley|MIT|CMU|ETH\s+Zurich)\b/i.test(
      joined
    );
  const nonTrivial = cells
    .map((c) => String(c || '').replace(/\s+/g, ' ').trim())
    .filter((c) => c.length >= 2 && !/^[\d,\s*†‡∗§¶]+$/.test(c));
  if (nonTrivial.length === 0) return false;

  const personRe =
    /^[A-Z][a-zA-Z'""“”.\-]{1,20}(?:\s+[A-Z"“][a-zA-Z'""“”.\-]{1,20}){1,3}(?:\s*[*†‡∗§¶,\d\s]+)?$/;
  let personHits = 0;
  for (const c of nonTrivial) {
    if (personRe.test(c)) personHits++;
  }
  const hasAuthorMark = /[*†‡∗§¶]/.test(joined);
  if (hasAffilKw && (personHits >= 2 || nonTrivial.length <= 16)) return true;
  if (nonTrivial.length >= 3 && personHits / nonTrivial.length >= 0.45) return true;
  if (hasAuthorMark && personHits >= 2 && personHits / nonTrivial.length >= 0.3) return true;
  return false;
}

/**
 * Detect borderless / single-rule tables (multi-column numeric or caption-anchored tabular blocks)
 * without touching two-column prose (`gaps === 1`), display equations, or Page-1 author grids.
 */
function detectBorderlessTableRegions(
  glyphs: DecodedGlyphItem[],
  existingTables: TableRegionBox[],
  algoBoxes: TableRegionBox[],
  pageW: number,
  pageH: number,
  bodyFontSize: number,
  images: VectorRect[] = [],
  frontMatterFloorY = Infinity
): TableRegionBox[] {
  const gapThresh = Math.max(8, bodyFontSize * 0.95);
  const rows: Array<{ y: number; x1: number; x2: number; glyphs: DecodedGlyphItem[] }> = [];
  const yTol = Math.max(2.6, bodyFontSize * 0.32);

  for (const g of glyphs) {
    if (!g.text.trim() || g.isDelimiterExt) continue;
    const cx = g.x + g.w / 2;
    const covered =
      existingTables.some((t) => cx >= t.x1 - 4 && cx <= t.x2 + 4 && g.y >= t.minY - 4 && g.y <= t.maxY + 4) ||
      algoBoxes.some((a) => cx >= a.x1 - 4 && cx <= a.x2 + 4 && g.y >= a.minY - 4 && g.y <= a.maxY + 4);
    if (covered) continue;

    let row = rows.find((r) => Math.abs(r.y - g.y) <= yTol);
    if (!row) {
      row = { y: g.y, x1: g.x, x2: g.right, glyphs: [] };
      rows.push(row);
    }
    row.glyphs.push(g);
    row.x1 = Math.min(row.x1, g.x);
    row.x2 = Math.max(row.x2, g.right);
  }
  rows.sort((a, b) => b.y - a.y);

  // Merge tiny superscript-only rows (e.g. `* 1,2  * 2  3  4` floating 3..5pt above author lines) into the row below
  for (let ri = 0; ri < rows.length - 1; ri++) {
    const r = rows[ri];
    const nextR = rows[ri + 1];
    const maxFs = Math.max(...r.glyphs.map((g) => g.fontSize));
    const nextMaxFs = Math.max(...nextR.glyphs.map((g) => g.fontSize));
    const rawStr = r.glyphs.map((g) => g.text.trim()).join('');
    if (
      maxFs <= nextMaxFs * 0.80 &&
      r.y - nextR.y <= nextMaxFs * 0.95 &&
      /^[\d,\s*†‡∗§¶a-z]+$/i.test(rawStr)
    ) {
      nextR.glyphs.push(...r.glyphs);
      nextR.x1 = Math.min(nextR.x1, r.x1);
      nextR.x2 = Math.max(nextR.x2, r.x2);
      rows.splice(ri, 1);
      ri--;
    }
  }

  const capInlineRef =
    /^(?:Fig(?:ure)?s?\.?\s*\d+|Tab(?:le)?s?\.?\s*[IVX\d]+)\s+(?:shows?|compares?|illustrates?|presents?|lists?|reports?|summarizes?|demonstrates?|depicts?|visualizes?|gives?|provides?|contains?|is|are|was|were|can|also|and|in|on|with|to|for|we|has|have)\b/;
  const captionYs: Array<{ y: number; x1: number; x2: number }> = [];
  const figCaptionYs: Array<{ y: number; x1: number; x2: number }> = [];
  for (const r of rows) {
    const sorted = r.glyphs.slice().sort((a, b) => a.x - b.x);
    const txt = sorted.map((g) => g.text).join(' ').replace(/\s+/g, ' ').trim();
    if (/^(?:Tab(?:le)?\.?\s*[IVX\d]+|表\s*\d+)\b[\s.:：—–\-]/i.test(txt) && !capInlineRef.test(txt)) {
      captionYs.push({ y: r.y, x1: r.x1, x2: r.x2 });
    } else if (/^(?:Fig(?:ure)?s?\.?\s*\d+|图\s*\d+)\b[\s.:：—–\-]/i.test(txt) && !capInlineRef.test(txt)) {
      figCaptionYs.push({ y: r.y, x1: r.x1, x2: r.x2 });
    }
  }

  const annotated = rows.map((r) => {
    const segs = splitRowGlyphSegments(r.glyphs, gapThresh);
    const rowMaxFs = Math.max(...r.glyphs.map((g) => g.fontSize));
    const txt = segs.map((s) => s.glyphs.map((g) => g.text).join('')).join(' ');
    // Exclude tiny superscript affiliation digits when counting genuine tabular numeric values
    const nonSupTxt = segs
      .map((s) =>
        s.glyphs
          .filter((g) => !(rowMaxFs >= bodyFontSize * 0.85 && g.fontSize <= rowMaxFs * 0.78))
          .map((g) => g.text)
          .join('')
      )
      .join(' ');
    const words = (txt.match(/[A-Za-z]{2,}/g) || []).length;
    const nums = (nonSupTxt.match(/\b\d+(?:\.\d+)?%?\b/g) || []).length;
    const hasEqTag = /\(\s*\d{1,3}[a-z]?\s*\)\s*$/.test(txt.trim()) && /[=+\-−∑∏∫≤≥≈∈]/.test(txt);
    const isCaption = /^(?:Fig(?:ure)?\.?\s*\d+|Tab(?:le)?\.?\s*[IVX\d]+|图\s*\d+|表\s*\d+)\b/i.test(txt.trim());
    const isRefOrBullet = /^\[\d{1,3}\]\s/.test(txt.trim());
    const hasMultiSubfigRow = (txt.match(/\(\s*[a-f]\s*\)\s+[A-Z]/g) || []).length >= 2;
    const isProse = segs.length <= 2 && words >= 9;
    const isTabular = segs.length >= 3 && !hasEqTag && !isCaption && !isRefOrBullet && !isProse;
    return { ...r, segs, txt, words, nums, isTabular, hasMultiSubfigRow };
  });

  const out: TableRegionBox[] = [];
  let i = 0;
  while (i < annotated.length) {
    if (!annotated[i].isTabular) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < annotated.length) {
      const gapY = annotated[j - 1].y - annotated[j].y;
      if (gapY <= bodyFontSize * 2.8 && annotated[j].isTabular) {
        j++;
      } else {
        break;
      }
    }

    const block = annotated.slice(i, j);
    if (block.length >= 3) {
      const box: TableRegionBox = {
        x1: Math.min(...block.map((r) => r.x1)),
        x2: Math.max(...block.map((r) => r.x2)),
        minY: Math.min(...block.map((r) => Math.min(...r.glyphs.map((g) => g.bottom)))),
        maxY: Math.max(...block.map((r) => Math.max(...r.glyphs.map((g) => g.top)))),
        ruleCount: 0,
        source: 'borderless',
      };
      // Verify >= 3 aligned X column buckets hit across >= 60% of rows
      const colCenters: number[] = [];
      const rowHitSets: number[][] = [];
      for (const r of block) {
        const hitIdx: number[] = [];
        for (const seg of r.segs) {
          let cIdx = colCenters.findIndex((cx) => Math.abs(cx - seg.x0) <= Math.max(14, bodyFontSize * 1.8));
          if (cIdx < 0) {
            colCenters.push(seg.x0);
            cIdx = colCenters.length - 1;
          }
          if (!hitIdx.includes(cIdx)) hitIdx.push(cIdx);
        }
        rowHitSets.push(hitIdx);
      }
      const alignedCols = colCenters.filter(
        (_c, cIdx) => rowHitSets.filter((hs) => hs.includes(cIdx)).length >= Math.max(2, Math.ceil(block.length * 0.6))
      ).length;

      const totalNums = block.reduce((s, r) => s + r.nums, 0);
      const totalSegs = block.reduce((s, r) => s + r.segs.length, 0);
      const nearTableCaption = captionYs.some(
        (c) =>
          Math.min(c.x2, box.x2 + 24) > Math.max(c.x1, box.x1 - 24) &&
          ((c.y >= box.maxY - 4 && c.y - box.maxY <= Math.max(110, bodyFontSize * 9)) ||
            (c.y <= box.minY + 4 && box.minY - c.y <= Math.max(110, bodyFontSize * 9)))
      );
      const nearFigureCaptionBelow = figCaptionYs.some(
        (c) =>
          Math.min(c.x2, box.x2 + 24) > Math.max(c.x1, box.x1 - 24) &&
          c.y <= box.minY + 6 &&
          box.minY - c.y <= Math.max(85, bodyFontSize * 8)
      );
      const hasMultiSubfig = block.some((r) => r.hasMultiSubfigRow);
      const boxH = box.maxY - box.minY;
      const boxW = box.x2 - box.x1;
      const overlapsBitmapFigure =
        !nearTableCaption &&
        images.length > 0 &&
        (() => {
          const boxArea = Math.max(1, boxW * Math.max(1, boxH));
          let ovArea = 0;
          let ovCount = 0;
          for (const im of images) {
            const ox = Math.min(box.x2, im.x + im.w) - Math.max(box.x1, im.x);
            const oy = Math.min(box.maxY, im.y + im.h) - Math.max(box.minY, im.y);
            if (ox > 8 && oy > 8) {
              ovArea += ox * oy;
              ovCount++;
            }
          }
          return ovCount >= 2 || ovArea / boxArea >= 0.14;
        })();

      const isFrontMatterAboveAbstract = !nearTableCaption && box.minY >= frontMatterFloorY - 4;
      const blockSegTexts = block.flatMap((r) => r.segs.map((s) => s.glyphs.map((g) => g.text).join('')));
      const blockFullText = block.map((r) => r.txt).join(' ');
      const isAuthorBlock = !nearTableCaption && looksLikeAuthorOrAffiliationBlock(blockSegTexts, blockFullText);

      if (
        (nearTableCaption || (!nearFigureCaptionBelow && !hasMultiSubfig && !overlapsBitmapFigure && !isFrontMatterAboveAbstract && !isAuthorBlock)) &&
        alignedCols >= 3 &&
        boxH <= pageH * 0.72 &&
        boxW <= pageW * 0.94 &&
        (nearTableCaption || (block.length >= 4 && totalNums >= Math.max(4, Math.floor(totalSegs * 0.35))))
      ) {
        out.push(box);
      }
    }
    i = j;
  }
  return out;
}

/**
 * Reconstruct a table region into a structured GFM Markdown `AcademicParagraph` (`type: 'table'`)
 * while preserving strict 1:1 `cleanText.length === charMap.length` parity and crop box.
 */
function buildTableParagraph<TSpan>(
  box: TableRegionBox,
  glyphs: DecodedGlyphItem[],
  items: PdfTextItemLike[],
  spans: Array<TSpan | null>,
  bodyFontSize: number,
  pageW: number,
  pageH: number,
  pId: number,
  section: string,
  hasTableCaptionAdjacent = false,
  pageNum = 0,
  frontMatterFloorY = Infinity
): AcademicParagraph<TSpan> | null {
  if (!hasTableCaptionAdjacent && pageNum === 1 && box.minY >= frontMatterFloorY - 4) {
    return null;
  }
  const inside = glyphs
    .filter((g) => {
      if (!g.text.trim() || g.isDelimiterExt) return false;
      const cx = g.x + g.w / 2;
      return cx >= box.x1 - 4 && cx <= box.x2 + 4 && g.y >= box.minY - 4 && g.y <= box.maxY + 4;
    })
    .sort((a, b) => b.y - a.y || a.x - b.x);

  if (inside.length < 2) return null;

  const fsSorted = inside.map((g) => g.fontSize).sort((a, b) => a - b);
  const tableFontSize = fsSorted[Math.floor(fsSorted.length / 2)] || bodyFontSize;

  const yTol = Math.max(2.4, tableFontSize * 0.34);
  const rows: Array<{ y: number; glyphs: DecodedGlyphItem[] }> = [];
  for (const g of inside) {
    let r = rows.find((row) => Math.abs(row.y - g.y) <= yTol);
    if (!r) {
      r = { y: g.y, glyphs: [] };
      rows.push(r);
    }
    r.glyphs.push(g);
  }
  rows.sort((a, b) => b.y - a.y);

  // Merge isolated tiny superscript footnote marks (`‡`, `S`) sitting tightly above an adjacent table row
  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri];
    const rText = r.glyphs.map((g) => g.text.trim()).join('');
    const maxFs = Math.max(...r.glyphs.map((g) => g.fontSize));
    if (rText.length <= 2 && maxFs <= tableFontSize * 0.78 && ri + 1 < rows.length && r.y - rows[ri + 1].y <= tableFontSize * 0.72) {
      rows[ri + 1].glyphs.push(...r.glyphs);
      rows.splice(ri, 1);
      ri--;
    }
  }

  const cellGap = Math.max(3.6, tableFontSize * 0.48);
  const rowSegs = rows.map((r) => ({ y: r.y, segs: splitRowGlyphSegments(r.glyphs, cellGap) }));
  const boxW = Math.max(40, box.x2 - box.x1);

  // Build column X-intervals ONLY from dense multi-column rows so spanning banners (`Validation 2018 Split`)
  // or multi-col headers (`Seen` / `Unseen`) never bridge separate numeric columns into `cols=1`!
  const segCounts = rowSegs.map((rs) => rs.segs.length).sort((a, b) => a - b);
  const medianSegs = segCounts[Math.floor(segCounts.length / 2)] || 1;
  const denseMin = medianSegs >= 3 ? Math.max(2, Math.ceil(medianSegs * 0.65)) : 1;
  let seedRows = rowSegs.filter((rs) => rs.segs.length >= denseMin);
  if (seedRows.length === 0) {
    seedRows = rowSegs.length >= 3 ? rowSegs.slice(1) : rowSegs;
  }

  const allSegs = seedRows
    .flatMap((rs) => rs.segs)
    .filter((seg) => !(medianSegs >= 3 && seg.x1 - seg.x0 > boxW * 0.46 && seg.x0 > box.x1 + 24))
    .sort((a, b) => a.x0 - b.x0);
  const colIntervals: Array<{ x0: number; x1: number }> = [];
  for (const seg of allSegs) {
    const last = colIntervals[colIntervals.length - 1];
    if (last && seg.x0 <= last.x1 + Math.max(1.5, tableFontSize * 0.16)) {
      last.x1 = Math.max(last.x1, seg.x1);
    } else {
      colIntervals.push({ x0: seg.x0, x1: seg.x1 });
    }
  }
  // Ensure header segments that fall completely outside existing intervals get slotted cleanly
  for (const seg of rowSegs[0].segs) {
    const hits = colIntervals.some((c) => Math.min(c.x1, seg.x1) > Math.max(c.x0, seg.x0) - 2);
    if (!hits && !(medianSegs >= 3 && seg.x1 - seg.x0 > boxW * 0.46)) {
      colIntervals.push({ x0: seg.x0, x1: seg.x1 });
    }
  }
  colIntervals.sort((a, b) => a.x0 - b.x0);
  if (colIntervals.length === 0) return null;

  // Assign each row's segments to aligned column slots
  const rawTableGrid: Array<{ y: number; cells: DecodedGlyphItem[][] }> = rowSegs.map((rs) => {
    const cells: DecodedGlyphItem[][] = Array.from({ length: colIntervals.length }, () => []);
    for (const seg of rs.segs) {
      let bestCol = 0;
      let bestScore = -Infinity;
      for (let ci = 0; ci < colIntervals.length; ci++) {
        const c = colIntervals[ci];
        const overlap = Math.min(c.x1, seg.x1) - Math.max(c.x0, seg.x0);
        const dist = Math.abs((c.x0 + c.x1) / 2 - (seg.x0 + seg.x1) / 2);
        const score = overlap > -2 ? overlap + 1000 : -dist;
        if (score > bestScore) {
          bestScore = score;
          bestCol = ci;
        }
      }
      cells[bestCol].push(...seg.glyphs);
    }
    for (const c of cells) c.sort((a, b) => a.x - b.x);
    return { y: rs.y, cells };
  });

  // Drop ghost columns that are completely empty across EVERY row
  const activeColIndices: number[] = [];
  for (let ci = 0; ci < colIntervals.length; ci++) {
    if (rawTableGrid.some((r) => r.cells[ci].some((g) => g.text.trim().length > 0))) {
      activeColIndices.push(ci);
    }
  }
  if (activeColIndices.length === 0) return null;
  const tableGrid = rawTableGrid.map((r) => ({
    y: r.y,
    cells: activeColIndices.map((ci) => r.cells[ci]),
  }));
  const numCols = activeColIndices.length;

  // Determine header row boundary using first internal rule if present (`subRulesY[1]`), else row 0
  let headerRowCount = 1;
  if (Array.isArray(box.subRulesY) && box.subRulesY.length >= 3) {
    const midRuleY = box.subRulesY[1];
    const aboveCount = tableGrid.filter((r) => r.y > midRuleY).length;
    if (aboveCount >= 1 && aboveCount < tableGrid.length) {
      headerRowCount = aboveCount;
    }
  }

  const buf = new TextBufferBuilder<TSpan>();
  const rawSpans: TSpan[] = [];
  const rowStrings: string[][] = [];

  const appendCellGlyphs = (cellGlyphs: DecodedGlyphItem[]): string => {
    if (cellGlyphs.length === 0) return '';
    let cellText = '';
    for (let gi = 0; gi < cellGlyphs.length; gi++) {
      const g = cellGlyphs[gi];
      const sp = spans[g.index] !== undefined ? spans[g.index] : null;
      if (gi > 0) {
        const gap = g.x - cellGlyphs[gi - 1].right;
        const prevCh = cellText[cellText.length - 1] || '';
        const curCh = g.text[0] || '';
        const bothCjk = /[\u4e00-\u9fff]/.test(prevCh) && /[\u4e00-\u9fff]/.test(curCh);
        if (!bothCjk && gap >= tableFontSize * 0.12 && prevCh && !/\s/.test(prevCh)) {
          buf.appendText(' ', null, 0);
          cellText += ' ';
        }
      }
      const cleanG = g.text.replace(/[\r\n\t\u0000-\u001f]+/g, ' ');
      buf.appendText(cleanG, sp, g.spanOffset ?? 0);
      cellText += cleanG;
      if (sp && !rawSpans.includes(sp)) rawSpans.push(sp);
    }
    return cellText.trim();
  };

  for (let ri = 0; ri < tableGrid.length; ri++) {
    if (ri === headerRowCount) {
      buf.appendText(`\n| ${Array.from({ length: numCols }, () => '---').join(' | ')} |`, null, 0);
    }
    if (ri > 0) buf.appendText('\n', null, 0);
    buf.appendText('| ', null, 0);
    const cellsText: string[] = [];
    for (let ci = 0; ci < numCols; ci++) {
      if (ci > 0) buf.appendText(' | ', null, 0);
      cellsText.push(appendCellGlyphs(tableGrid[ri].cells[ci]));
    }
    buf.appendText(' |', null, 0);
    rowStrings.push(cellsText);
  }

  const { cleanText, charMap } = buf.build();
  if (!cleanText) return null;

  // Merge multi-line headers cleanly for metadata `tableHeaders`, keep `tableRows` as data rows
  const tableHeaders = Array.from({ length: numCols }, (_, ci) =>
    rowStrings.slice(0, headerRowCount).map((r) => r[ci]).filter(Boolean).join(' ').trim()
  );
  const tableRows = rowStrings.slice(headerRowCount);

  // Post-construction quality gate: reject pseudo-tables (Page-1 author grids, architecture diagrams + sparse legends)
  if (numCols < 2) return null;
  const allCellTexts = rowStrings.flat();
  if (!hasTableCaptionAdjacent && looksLikeAuthorOrAffiliationBlock(allCellTexts, allCellTexts.join(' '))) {
    return null;
  }
  const measureRows = tableRows.length > 0 ? tableRows : rowStrings;
  const totalMeasRows = Math.max(1, measureRows.length);
  const colNonEmptyCounts = Array.from({ length: numCols }, (_, ci) =>
    measureRows.filter((r) => String(r[ci] || '').trim().length > 0).length
  );
  const colFillRates = colNonEmptyCounts.map((cnt) => cnt / totalMeasRows);
  const sparserColFillRate = Math.min(...colFillRates);
  const avgFillRate = colFillRates.reduce((s, v) => s + v, 0) / numCols;
  let numericCells = 0;
  for (const r of measureRows) {
    for (const cell of r) {
      const cellStr = String(cell || '').trim();
      if (
        !(/^[A-Z][a-zA-Z'""“”.\-]+\s+[A-Z"“][a-zA-Z'""“”.\-]+.*[*†‡∗\d]$/.test(cellStr)) &&
        /(?:^|[\s(±+\-])\d+(?:\.\d+)?%?(?:[\s),*†‡]|$)/.test(cellStr)
      ) {
        numericCells++;
      }
    }
  }
  if (numCols === 2 && !hasTableCaptionAdjacent && sparserColFillRate < 0.25 && numericCells < 3) {
    return null;
  }
  if (tableRows.length >= 10 && numericCells === 0 && !hasTableCaptionAdjacent && avgFillRate < 0.55) {
    return null;
  }
  const mdEscape = (s: string) => s.replace(/\|/g, '\\|');
  const mdLines = [
    `| ${tableHeaders.map(mdEscape).join(' | ')} |`,
    `| ${tableHeaders.map(() => '---').join(' | ')} |`,
    ...tableRows.map((r) => `| ${r.map(mdEscape).join(' | ')} |`),
  ];
  const tableMarkdown = mdLines.join('\n');

  const minX = Math.min(box.x1, ...inside.map((g) => g.x));
  const maxX = Math.max(box.x2, ...inside.map((g) => g.right));
  const minY = Math.min(box.minY, ...inside.map((g) => g.bottom));
  const maxY = Math.max(box.maxY, ...inside.map((g) => g.top));
  const cropRect: TopDownRect = {
    x0: Math.max(0, minX - 6),
    y0: Math.max(0, pageH - maxY - 8),
    x1: Math.min(pageW, maxX + 6),
    y1: Math.min(pageH, pageH - minY + 8),
  };

  return {
    id: pId,
    type: 'table',
    section,
    cleanText,
    translationText: '',
    inlineMathTokens: [],
    charMap,
    rawSpans,
    segments: [
      {
        kind: 'body',
        text: cleanText,
        spans: rawSpans,
        items: inside.map((g) => items[g.index]).filter(Boolean),
        __bufStart: 0,
        __bufEnd: cleanText.length,
      },
    ],
    sentencesEn: [],
    translation: '',
    sentenceTranslations: [],
    tableMarkdown,
    tableHeaders,
    tableRows,
    minX,
    maxX,
    minY,
    maxY,
    formulaCropRect: cropRect,
  };
}

/**
 * Main entry point: Solve complete academic page layout, 2D formulas, crops, and `⟦M1⟧` inline tokens.
 * Safe on empty / scanned / pure-image pages (`items.length === 0` -> returns `{ paras: [], ... }`).
 */
export function solveAcademicPageLayout<TSpan = unknown>(
  opts: SolveAcademicPageOptions<TSpan>
): SolvedAcademicPage<TSpan> {
  const {
    pageNum,
    items,
    spans = [],
    pageW = 612,
    pageH = 792,
    fontNames = null,
    rawGraphics = null,
    splitBlockFormula = true,
  } = opts;

  const resolveFont = (k: string) => (fontNames && fontNames[k]) || k || '';
  const { glyphs, bodyFontSize } = decodePageGlyphs(items || [], resolveFont, 10);
  const vectors = classifyPageVectors(rawGraphics, glyphs, pageW, pageH, bodyFontSize);

  if (glyphs.length === 0) {
    return {
      paras: [],
      glyphs: [],
      vectors,
      bodyFontSize,
      twoColumn: false,
      gutterX: pageW * 0.5,
      pageW,
      pageH,
    };
  }

  // Exclude running header rows near the top margin (e.g. `Published as a conference paper at ICLR 2025` + header rule)
  const topZoneFloor = pageH - Math.max(92, bodyFontSize * 9.0);
  const topRules = vectors.hLines.filter(
    (ln) =>
      ln.y > topZoneFloor &&
      ln.x2 - ln.x1 >= pageW * 0.45 &&
      !vectors.tableRegions.some((tr) => ln.y <= tr.maxY + 2 && ln.y >= tr.minY - 2)
  );
  const topRows: Array<{ y: number; glyphs: DecodedGlyphItem[] }> = [];
  for (const g of glyphs) {
    if (!g.text.trim() || g.y <= topZoneFloor) continue;
    let row = topRows.find((r) => Math.abs(r.y - g.y) <= Math.max(2.6, bodyFontSize * 0.34));
    if (!row) {
      row = { y: g.y, glyphs: [] };
      topRows.push(row);
    }
    row.glyphs.push(g);
  }
  const runningHeaderGlyphs = new Set<DecodedGlyphItem>();
  for (const row of topRows) {
    row.glyphs.sort((a, b) => a.x - b.x);
    let rowStr = '';
    for (let gi = 0; gi < row.glyphs.length; gi++) {
      if (gi > 0 && row.glyphs[gi].x - row.glyphs[gi - 1].right > bodyFontSize * 0.12 && !/\s$/.test(rowStr)) {
        rowStr += ' ';
      }
      rowStr += row.glyphs[gi].text;
    }
    const maxFs = Math.max(...row.glyphs.map((g) => g.fontSize));
    const isSmallHeader = maxFs <= bodyFontSize * 1.18;
    const sitsOnTopRule = topRules.some((ln) => row.y >= ln.y - 2 && row.y <= ln.y + bodyFontSize * 2.5);
    const isHeaderText = isRunningHeaderText(rowStr);
    if (
      isSmallHeader &&
      (isHeaderText || sitsOnTopRule) &&
      !/^(?:Tab(?:le)?s?\.?\s*[IVX\d]+|Fig(?:ure)?s?\.?\s*\d+|表\s*\d+|图\s*\d+|1\s+|Abstract)\b/i.test(rowStr.trim())
    ) {
      for (const g of row.glyphs) runningHeaderGlyphs.add(g);
    }
  }
  const layoutGlyphs = runningHeaderGlyphs.size > 0 ? glyphs.filter((g) => !runningHeaderGlyphs.has(g)) : glyphs;

  // On Page 1, locate `Abstract` / `1. Introduction` floor so title/author/affiliation blocks above it are never treated as tables
  let frontMatterFloorY = Infinity;
  if (pageNum === 1) {
    const p1Rows: Array<{ y: number; glyphs: DecodedGlyphItem[] }> = [];
    const fmYTol = Math.max(2.5, bodyFontSize * 0.34);
    for (const g of layoutGlyphs) {
      if (!g.text.trim()) continue;
      let r = p1Rows.find((row) => Math.abs(row.y - g.y) <= fmYTol);
      if (!r) {
        r = { y: g.y, glyphs: [] };
        p1Rows.push(r);
      }
      r.glyphs.push(g);
    }
    p1Rows.sort((a, b) => b.y - a.y);
    for (const r of p1Rows) {
      const rowTxt = r.glyphs
        .slice()
        .sort((a, b) => a.x - b.x)
        .map((g) => g.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (/^(?:Abstract|摘要|1\.?\s+Introduction|I\.?\s+INTRODUCTION)\b/i.test(rowTxt)) {
        frontMatterFloorY = r.y;
        break;
      }
    }
  }

  // 1. Identify borderless tables in addition to ruled vector tables, then build & validate `type: 'table'` paragraphs FIRST
  const nonRuledGlyphs = layoutGlyphs.filter((g) => {
    if (g.y < bodyFontSize * 4.4 || g.y > pageH - bodyFontSize * 4.0) return false;
    const cx = g.x + g.w / 2;
    return !vectors.tableRegions.some(
      (tr) => cx >= tr.x1 - 4 && cx <= tr.x2 + 4 && g.y >= tr.minY - 4 && g.y <= tr.maxY + 4
    );
  });
  const borderlessTables = detectBorderlessTableRegions(
    nonRuledGlyphs,
    vectors.tableRegions,
    vectors.algoBoxes,
    pageW,
    pageH,
    bodyFontSize,
    vectors.images,
    frontMatterFloorY
  );
  // On two-column pages, also scan each column separately so opposite-column prose cannot mask a single-column borderless table
  const preCol = detectPageColumns(nonRuledGlyphs, pageW, bodyFontSize);
  if (preCol.twoColumn) {
    const knownTables = [...vectors.tableRegions, ...borderlessTables];
    const leftGlyphs = nonRuledGlyphs.filter((g) => g.right <= preCol.gutterX + 6);
    const leftBorderless = detectBorderlessTableRegions(
      leftGlyphs,
      knownTables,
      vectors.algoBoxes,
      pageW,
      pageH,
      bodyFontSize,
      vectors.images,
      frontMatterFloorY
    );
    borderlessTables.push(...leftBorderless);
    const rightGlyphs = nonRuledGlyphs.filter((g) => g.x >= preCol.gutterX - 6);
    const rightBorderless = detectBorderlessTableRegions(
      rightGlyphs,
      [...knownTables, ...leftBorderless],
      vectors.algoBoxes,
      pageW,
      pageH,
      bodyFontSize,
      vectors.images,
      frontMatterFloorY
    );
    borderlessTables.push(...rightBorderless);
  }
  const allTableRegions: TableRegionBox[] = [...vectors.tableRegions, ...borderlessTables];

  const sortedTableBoxes = allTableRegions.slice().sort((a, b) => b.maxY - a.maxY || a.x1 - b.x1);
  const validTableRegions: TableRegionBox[] = [];
  const tableParas: Array<AcademicParagraph<TSpan>> = [];
  for (const box of sortedTableBoxes) {
    const capCtx = inspectCaptionContext(box, layoutGlyphs, bodyFontSize);
    const tp = buildTableParagraph(
      box,
      layoutGlyphs,
      items,
      spans,
      bodyFontSize,
      pageW,
      pageH,
      tableParas.length,
      'table',
      capCtx.hasTableCaptionAdjacent,
      pageNum,
      frontMatterFloorY
    );
    if (tp) {
      validTableRegions.push(box);
      tableParas.push(tp);
    }
  }

  // 2. Filter running headers, footers, page numbers, rotated margin watermarks, and validated table glyphs from prose flow
  const activeGlyphs = layoutGlyphs.filter((g) => {
    if (g.isDelimiterExt) return false;
    const t = g.text.trim();
    if (!t && !g.isRadicalSign) return false;

    // Header / footer vertical margins scaled to bodyFontSize
    if (g.y < bodyFontSize * 4.4 || g.y > pageH - bodyFontSize * 4.0) return false;
    if (g.y < bodyFontSize * 6.2) {
      if (/^\d+(\s+of\s+\d+)?$/i.test(t) || /^[-—–]\s*\d+\s*[-—–]$/.test(t)) {
        // Genuine page number is an isolated digit block near horizontal center or outer margins,
        // and NOT immediately adjacent to other text/math glyphs on the same baseline!
        const hasAdjacentNonPageGlyph = layoutGlyphs.some(
          (other) =>
            other !== g &&
            Math.abs(other.y - g.y) <= bodyFontSize * 0.45 &&
            Math.abs(other.x - g.x) <= bodyFontSize * 2.5 &&
            !/^\d+$/.test(other.text.trim())
        );
        if (!hasAdjacentNonPageGlyph) return false;
      }
      if (/^(?:Authorized licensed use|Downloaded on|Copyright|All rights reserved|©|978-\d)/i.test(t)) return false;
    }
    if (g.y > pageH - bodyFontSize * 5.6) {
      if (/^\d+$/.test(t) && g.fontSize < 12) return false;
      if (/www\.pnas\.org|^\d+\s*\|\s*www\./i.test(t)) return false;
    }
    if (g.isRotated) {
      if (g.x < 48 || g.x > pageW - 48 || /arxiv|doi|copyright|licensed|ieee/i.test(t)) return false;
    }

    // Exclude validated table glyphs from prose column clustering (rejected pseudo-tables fall back to figure-label sweep)
    if (validTableRegions.length > 0) {
      const cx = g.x + g.w / 2;
      const inTable = validTableRegions.some(
        (tr) => cx >= tr.x1 - 4 && cx <= tr.x2 + 4 && g.y >= tr.minY - 4 && g.y <= tr.maxY + 4
      );
      if (inTable) return false;
    }
    return true;
  });

  if (activeGlyphs.length === 0) {
    tableParas.forEach((tp, idx) => { tp.id = idx; });
    linkChartsAndTables(tableParas, vectors, pageW, pageH, bodyFontSize);
    return {
      paras: tableParas,
      glyphs,
      vectors,
      bodyFontSize,
      twoColumn: false,
      gutterX: pageW * 0.5,
      pageW,
      pageH,
    };
  }

  // 2. Column grid detection
  const colGrid = detectPageColumns(activeGlyphs, pageW, bodyFontSize);

  // 3. XY-Cut Horizontal Band + Column Partitioning into Visual Lines
  // First cluster glyphs that share a visual baseline AND do not cross the column gutter!
  const yTol = Math.max(3.6, bodyFontSize * 0.38);
  const rawRows: Array<{ y: number; glyphs: DecodedGlyphItem[] }> = [];
  const glyphTier = (g: DecodedGlyphItem): number => {
    if (g.fontSize < bodyFontSize * 0.85) return 0;
    if (g.fontRole === 'math-ext' && (g.isBigOp || g.isTallDelim || g.isDelimiterExt)) return 1;
    return 2;
  };
  const isDownwardHangingOmx = (g: DecodedGlyphItem): boolean =>
    g.fontRole === 'math-ext' && (g.isBigOp || g.isTallDelim || g.isDelimiterExt);
  const sortedGlyphs = activeGlyphs.slice().sort((a, b) => {
    const aTier = glyphTier(a);
    const bTier = glyphTier(b);
    if (aTier !== bTier) return bTier - aTier;
    return b.y - a.y || a.x - b.x;
  });
  for (const g of sortedGlyphs) {
    let row: { y: number; glyphs: DecodedGlyphItem[] } | undefined;
    let bestDiff = Infinity;
    for (const r of rawRows) {
      // In a two-column grid, prevent left-column glyphs from clustering into right-column-only rows,
      // and right-column glyphs from clustering into left-column-only rows!
      if (colGrid.twoColumn) {
        const gLeft = g.right < colGrid.gutterX - 4;
        const gRight = g.x > colGrid.gutterX + 4;
        const rMinX = Math.min(...r.glyphs.map((gl) => gl.x));
        const rMaxX = Math.max(...r.glyphs.map((gl) => gl.right));
        const rOnlyLeft = rMaxX < colGrid.gutterX - 4;
        const rOnlyRight = rMinX > colGrid.gutterX + 4;
        if (gLeft && rOnlyRight) continue;
        if (gRight && rOnlyLeft) continue;
      }

      const baseDiff = Math.abs(r.y - g.y);
      if (baseDiff <= yTol && baseDiff < bestDiff) {
        bestDiff = baseDiff;
        row = r;
        continue;
      }
      // TeX CMEX glyphs place their PDF origin at top/axis, +0.5..1.35em ABOVE the line baseline below them
      if (isDownwardHangingOmx(g) && g.y > r.y && g.y - r.y <= bodyFontSize * 1.35) {
        const horizNear = r.glyphs.some((gl) => Math.max(gl.x - g.right, g.x - gl.right) <= bodyFontSize * 2.5);
        if (horizNear && bestDiff > yTol) {
          const score = Math.abs(g.y - bodyFontSize * 0.85 - r.y);
          if (score < bestDiff) {
            bestDiff = score;
            row = r;
          }
          continue;
        }
      }
      // If g is a subscript, superscript, big-op limit, or fraction numerator/denominator embedded in r's X span:
      if (g.fontSize <= bodyFontSize * 0.85 && baseDiff <= bodyFontSize * 1.65) {
        const rMinX = Math.min(...r.glyphs.map((gl) => gl.x));
        const rMaxX = Math.max(...r.glyphs.map((gl) => gl.right));
        const inRowSpan = g.x >= rMinX - 8 && g.right <= rMaxX + 8;
        if (
          inRowSpan &&
          (baseDiff <= bodyFontSize * 0.58 ||
            r.glyphs.some((gl) => gl.isBigOp && g.x >= gl.x - 14 && g.right <= gl.right + 14))
        ) {
          if (baseDiff < bestDiff) {
            bestDiff = baseDiff;
            row = r;
          }
        }
      }
    }
    if (!row) {
      row = { y: g.y, glyphs: [] };
      rawRows.push(row);
    }
    row.glyphs.push(g);
  }
  rawRows.sort((a, b) => b.y - a.y);

  // Split each row into full-width vs left-col vs right-col segments
  type BandItem = {
    bandKind: 'full' | 'cols';
    col: 'full' | 'left' | 'right';
    y: number;
    glyphs: DecodedGlyphItem[];
  };
  const bandItems: BandItem[] = [];

  for (const r of rawRows) {
    r.glyphs.sort((a, b) => a.x - b.x);
    if (!colGrid.twoColumn) {
      bandItems.push({ bandKind: 'full', col: 'full', y: r.y, glyphs: r.glyphs });
      continue;
    }

    // Check if genuine text or wide multi-char span bridges across `gutterX` -> genuinely full-width line!
    // Ignore isolated tiny narrow glyphs or symbols sitting near the gutter.
    const minX = r.glyphs[0].x;
    const maxR = r.glyphs[r.glyphs.length - 1].right;
    let crossesGutterTight = false;
    const FULL_SPAN_TOKEN_RE = /[A-Za-z0-9\u4e00-\u9fff=+−×÷±∓≤≥≠≈≡∼∈∉()[\],;|]/;
    for (let i = 0; i < r.glyphs.length; i++) {
      const g = r.glyphs[i];
      if (
        g.x < colGrid.gutterX - 4 &&
        g.right > colGrid.gutterX + 4 &&
        g.w >= bodyFontSize * 1.5 &&
        FULL_SPAN_TOKEN_RE.test(g.text)
      ) {
        crossesGutterTight = true;
        break;
      }
      if (i > 0) {
        const prev = r.glyphs[i - 1];
        if (
          !prev.isDelimiterExt &&
          !g.isDelimiterExt &&
          FULL_SPAN_TOKEN_RE.test(prev.text) &&
          FULL_SPAN_TOKEN_RE.test(g.text) &&
          prev.right <= colGrid.gutterX + 4 &&
          g.x >= colGrid.gutterX - 4 &&
          g.x - prev.right < Math.max(6, bodyFontSize * 0.72)
        ) {
          crossesGutterTight = true;
          break;
        }
      }
    }

    const spansBothSides = minX < colGrid.gutterX - 35 && maxR > colGrid.gutterX + 35;
    if (crossesGutterTight && spansBothSides) {
      bandItems.push({ bandKind: 'full', col: 'full', y: r.y, glyphs: r.glyphs });
    } else {
      const leftG = r.glyphs.filter((g) => g.x + g.w * 0.5 <= colGrid.gutterX + 2);
      const rightG = r.glyphs.filter((g) => g.x + g.w * 0.5 > colGrid.gutterX + 2);
      if (leftG.length > 0) bandItems.push({ bandKind: 'cols', col: 'left', y: r.y, glyphs: leftG });
      if (rightG.length > 0) bandItems.push({ bandKind: 'cols', col: 'right', y: r.y, glyphs: rightG });
    }
  }

  // Order bands in true reading order: full-width band -> (all left-col lines, then all right-col lines) -> next full-width band
  const orderedLineGroups: Array<{ section: string; colLeft: number; colRight: number; glyphs: DecodedGlyphItem[] }> = [];
  let zoneIdx = 0;
  let idx = 0;
  while (idx < bandItems.length) {
    if (bandItems[idx].bandKind === 'full') {
      const fullSection = `zone_${zoneIdx}_full`;
      while (idx < bandItems.length && bandItems[idx].bandKind === 'full') {
        orderedLineGroups.push({
          section: fullSection,
          colLeft: colGrid.leftMargin,
          colRight: colGrid.rightMargin,
          glyphs: bandItems[idx].glyphs,
        });
        idx++;
      }
      zoneIdx++;
    } else {
      const leftLines: BandItem[] = [];
      const rightLines: BandItem[] = [];
      while (idx < bandItems.length && bandItems[idx].bandKind === 'cols') {
        if (bandItems[idx].col === 'left') leftLines.push(bandItems[idx]);
        else rightLines.push(bandItems[idx]);
        idx++;
      }
      leftLines.sort((a, b) => b.y - a.y);
      rightLines.sort((a, b) => b.y - a.y);
      const pushLineGroup = (section: string, colLeft: number, colRight: number, glyphs: DecodedGlyphItem[]) => {
        const sorted = glyphs.slice().sort((a, b) => a.x - b.x);
        if (sorted.length >= 2) {
          const first = sorted[0];
          const firstTxt = first.text.trim();
          if (
            first.x <= colLeft + 8 &&
            /^(?:where|with|for|and)\b/i.test(firstTxt) &&
            !first.isMathFont &&
            first.fontRole === 'body-serif'
          ) {
            const next = sorted[1];
            if (next.x - first.right >= bodyFontSize * 2.0 && next.x >= colLeft + bodyFontSize * 3.0) {
              orderedLineGroups.push({ section, colLeft, colRight, glyphs: [first] });
              orderedLineGroups.push({ section, colLeft, colRight, glyphs: sorted.slice(1) });
              return;
            }
          }
        }
        orderedLineGroups.push({ section, colLeft, colRight, glyphs });
      };

      for (const l of leftLines) {
        pushLineGroup(`zone_${zoneIdx}_left`, colGrid.leftMargin, colGrid.leftColRight, l.glyphs);
      }
      for (const r of rightLines) {
        pushLineGroup(`zone_${zoneIdx}_right`, colGrid.rightColLeft, colGrid.rightMargin, r.glyphs);
      }
      zoneIdx++;
    }
  }

  // 4. Build VisualLine objects & merge vertically stacked 2D math rows (fractions, limits, subscripts/superscripts)
  const rawVisualLines: VisualLine<TSpan>[] = orderedLineGroups.map((grp) => {
    const gs = grp.glyphs.slice().sort((a, b) => a.x - b.x);
    const minX = Math.min(...gs.map((g) => g.x));
    const maxX = Math.max(...gs.map((g) => g.right));
    const top = Math.max(...gs.map((g) => g.top));
    const bottom = Math.min(...gs.map((g) => g.bottom));
    const y = gs.reduce((s, g) => s + g.y, 0) / gs.length;
    const h = Math.max(...gs.map((g) => g.fontSize));
    const lineBars = vectors.mathBars.filter(
      (b) => b.x2 >= minX - 4 && b.x1 <= maxX + 4 && b.y >= bottom - bodyFontSize * 0.8 && b.y <= top + bodyFontSize * 0.8
    );

    const isFootnote = vectors.footnoteRules.some(
      (fr) => y < fr.y + 1 && minX >= fr.x1 - 15 && minX <= fr.x2 + 60 && h <= bodyFontSize * 0.96
    );
    const isAlgorithm = vectors.algoBoxes.some(
      (ab) => minX >= ab.x1 - 6 && maxX <= ab.x2 + 6 && y >= ab.minY - 4 && y <= ab.maxY + 4
    );

    const eqEval =
      splitBlockFormula && !isFootnote && !isAlgorithm
        ? evaluateDisplayFormulaLine(gs, lineBars, grp.colLeft, grp.colRight, bodyFontSize)
        : { isDisplayMath: false, hasEquationTag: false, score: 0 };

    return {
      y,
      top,
      bottom,
      minX,
      maxX,
      h,
      section: isFootnote ? `${grp.section}_footnote` : isAlgorithm ? `${grp.section}_algo` : grp.section,
      colLeft: grp.colLeft,
      colRight: grp.colRight,
      glyphs: gs,
      spans: gs.map((g) => (spans[g.index] !== undefined ? spans[g.index] : null)),
      bars: lineBars,
      text: gs.map((g) => g.text).join(' ').replace(/\s+/g, ' ').trim(),
      isDisplayMath: eqEval.isDisplayMath,
      hasEquationTag: eqEval.hasEquationTag,
      isFootnote,
      isAlgorithm,
    };
  });

  const isProseLine = (l: VisualLine<TSpan>) =>
    !l.isDisplayMath &&
    (l.text.includes(' ') &&
      (/[a-zA-Z]{3,}\s+[a-zA-Z]{3,}/.test(l.text) ||
        /^(?:where|with|for|and|as|based|the|in|at)\b/i.test(l.text) ||
        /[:.]$/.test(l.text.trim())));

  const COMMON_MATH_ABBREVIATIONS = new Set([
    'aug', 'nn', 'cls', 'reg', 'box', 'rot', 'ang', 'loss', 'det', 'pos', 'neg', 'feat', 'pred',
    'tgt', 'src', 'att', 'dim', 'avg', 'cov', 'std', 'min', 'max', 'init', 'out', 'in', 'opt',
    'res', 'loc', 'val', 'ref', 'pts', 'obj', 'enc', 'dec', 'emb', 'raw', 'gwd', 'iou', 'giou',
    'diou', 'ciou', 'bg', 'fg', 'gt', 'ss', 'sim', 'cos', 'sin', 'tan', 'exp', 'log',
    'norm', 'diff', 'dist', 'top', 'bot', 'left', 'right', 'mid', 'trans', 'proj', 'idx', 'step',
    'positive', 'negative', 'true', 'false', 'otherwise', 'const', 'constant'
  ]);

  const isPureMathLine = (l: VisualLine<TSpan>) =>
    l.glyphs.length > 0 &&
    l.glyphs.every(
      (g) =>
        g.isMathToken ||
        g.isMathFont ||
        g.fontSize <= bodyFontSize * 0.88 ||
        /^[0-9+\-−=/().,θ\[\]{}|\\_′'~^$]+$/.test(g.text.trim()) ||
        MATH_OPERATOR_WORDS.has(g.text.trim()) ||
        MATH_OPERATOR_WORDS.has(g.text.trim().toLowerCase()) ||
        COMMON_MATH_ABBREVIATIONS.has(g.text.trim().toLowerCase())
    );

  // Coalesce vertically split 2D math fragments (e.g. numerator row + fraction bar + denominator row, or `\sum` limits)
  const visualLines: VisualLine<TSpan>[] = [];
  for (const ln of rawVisualLines) {
    const prev = visualLines[visualLines.length - 1];
    if (prev && prev.section === ln.section && !ln.isFootnote && !ln.isAlgorithm) {
      const dy = prev.y - ln.y;
      const prevIsProse = isProseLine(prev);
      const lnIsProse = isProseLine(ln);

      // Fraction bar strictly between numerator row and denominator row
      const sharesFractionBar =
        dy > 0 &&
        !prevIsProse &&
        !lnIsProse &&
        (prev.isDisplayMath || ln.isDisplayMath || (isPureMathLine(prev) && isPureMathLine(ln))) &&
        vectors.mathBars.some(
          (b) =>
            b.y <= prev.top + 2 &&
            b.y >= ln.bottom - 2 &&
            b.x1 <= Math.max(prev.maxX, ln.maxX) + 4 &&
            b.x2 >= Math.min(prev.minX, ln.minX) - 4 &&
            prev.glyphs.some((g) => g.bottom >= b.y - 3 && g.x <= b.x2 + 2 && g.right >= b.x1 - 2) &&
            ln.glyphs.some((g) => g.top <= b.y + 3 && g.x <= b.x2 + 2 && g.right >= b.x1 - 2)
        );

      // Two close display math rows of the same equation (e.g. multi-line equation)
      const bothDisplayMathClose =
        prev.isDisplayMath &&
        ln.isDisplayMath &&
        !(prev.hasEquationTag && ln.hasEquationTag) &&
        !prevIsProse &&
        !lnIsProse &&
        dy > 0 &&
        (dy <= bodyFontSize * 2.9 || prev.bottom - ln.top <= bodyFontSize * 1.4);

      // Small script, superscript, subscript, or bigop limit fragment
      const isScriptOrLimitFragment =
        !prev.hasEquationTag &&
        !prevIsProse &&
        !lnIsProse &&
        dy > 0 &&
        dy <= bodyFontSize * 1.4 &&
        ((prev.isDisplayMath && isPureMathLine(ln)) ||
          (ln.isDisplayMath && isPureMathLine(prev)));

      // Matrix bottom row, or lower limit continuation (e.g. Row 2 of [w/2 0; 0 h/2], or \sum lower limit `i \neq j`, denominator `N`)
      // Crucial: Matrix/limit continuation is allowed even if prev has tag (since equation tag is on the baseline row),
      // as long as ln is pure math, NOT prose, has no equation tag of its own, is tightly adjacent to prev.bottom,
      // and does not have a fraction bar below it connecting downwards into prose!
      const lnHasBarBelow = vectors.mathBars.some(
        (b) => b.y < ln.y && b.y >= ln.y - bodyFontSize * 0.55 && b.x1 <= ln.maxX && b.x2 >= ln.minX
      );
      const isMathMatrixOrContinuation =
        prev.isDisplayMath &&
        !ln.hasEquationTag &&
        !lnIsProse &&
        isPureMathLine(ln) &&
        dy > 0 &&
        (!prev.hasEquationTag
          ? prev.bottom - ln.y <= bodyFontSize * 1.35 || dy <= bodyFontSize * 2.2
          : !lnHasBarBelow &&
            (prev.bottom - ln.y <= bodyFontSize * 1.25 || dy <= bodyFontSize * 2.2) &&
            ln.minX >= prev.colLeft + 8) &&
        ln.minX >= prev.colLeft - 4 &&
        ln.maxX <= prev.colRight + 4;

      // Cases system with opening brace `{` or tall delimiter:
      // Even if the first line has an equation tag `(18)`, the lines inside the cases system belong together!
      const hasLeftBrace =
        prev.glyphs.some((g) => g.text.trim() === '{' || g.isTallDelim || g.fontRole === 'math-ext') ||
        ln.glyphs.some((g) => g.text.trim() === '{' || g.isTallDelim || g.fontRole === 'math-ext');
      const isCasesContinuation =
        hasLeftBrace &&
        !prevIsProse &&
        !lnIsProse &&
        dy > 0 &&
        dy <= bodyFontSize * 2.8 &&
        !lnHasBarBelow &&
        ln.minX >= prev.colLeft - 4 &&
        ln.maxX <= prev.colRight + 4;

      // Multi-line display equation continuation (split, align, multline, etc.):
      // E.g. Row 1: ∀GT_i ..., (4)
      //      Row 2: ∧ cls(GT_i) = cls(GT_j) ∧ d(...) < b_2 ⇒ p is negative.
      // or Row 1: ∃GT_i ..., (2)
      //    Row 2: ⇒ p is positive, cls(p) = cls(GT_i).
      const lnStartsMathOp =
        /^[∧∨⇒⇐⇔=+\-−×·≈≤≥∼≡→/\\()[\]|]/.test(ln.text.trim()) ||
        /^(?:\\wedge|\\vee|\\Rightarrow|\\Leftarrow|\\Leftrightarrow|\\approx|\\leq|\\geq)\b/.test(ln.text.trim());
      const lnHasMathRelation = /[=≈≤≥∼≡→<>∈∧∨⇒⇐⇔]/.test(ln.text);
      const lnHasProseStarter =
        /^(?:where|with|for|and|as|based|the|in|at|specifically|let|here|we|this|that|such|note|by|if|when)\s+[a-zA-Z]{3,}/i.test(ln.text.trim()) ||
        /^[A-Z][a-z]{2,}\s+[a-z]{3,}\s+[a-z]{3,}/.test(ln.text.trim());

      const isMultiLineEquationContinuation =
        prev.isDisplayMath &&
        !(prev.hasEquationTag && ln.hasEquationTag) &&
        !lnHasProseStarter &&
        dy > 0 &&
        dy <= bodyFontSize * 2.6 &&
        ln.minX >= prev.colLeft - 4 &&
        ln.maxX <= prev.colRight + 4 &&
        (ln.isDisplayMath ||
          lnStartsMathOp ||
          (lnHasMathRelation && (isPureMathLine(ln) || !lnIsProse || ln.minX >= prev.colLeft + 8)));

      if (
        sharesFractionBar ||
        bothDisplayMathClose ||
        isScriptOrLimitFragment ||
        isMathMatrixOrContinuation ||
        isCasesContinuation ||
        isMultiLineEquationContinuation
      ) {
        prev.glyphs.push(...ln.glyphs);
        prev.spans.push(...ln.spans);
        prev.top = Math.max(prev.top, ln.top);
        prev.bottom = Math.min(prev.bottom, ln.bottom);
        prev.minX = Math.min(prev.minX, ln.minX);
        prev.maxX = Math.max(prev.maxX, ln.maxX);
        prev.y = (prev.top + prev.bottom) / 2;
        prev.bars = vectors.mathBars.filter(
          (b) =>
            b.x2 >= prev.minX - 4 &&
            b.x1 <= prev.maxX + 4 &&
            b.y >= prev.bottom - bodyFontSize * 0.6 &&
            b.y <= prev.top + bodyFontSize * 0.6
        );
        prev.text = prev.glyphs.map((g) => g.text).join(' ').replace(/\s+/g, ' ').trim();
        prev.isDisplayMath = true;
        prev.hasEquationTag = prev.hasEquationTag || ln.hasEquationTag;
        continue;
      }
    }
    visualLines.push(ln);
  }

  // 4b. Page 1 Front-Matter Metadata Zone (authors, affiliations, locations, emails between title and abstract/prose)
  if (pageNum === 1 && visualLines.length > 0) {
    let titleIdx = -1;
    for (let vi = 0; vi < visualLines.length; vi++) {
      const l = visualLines[vi];
      const yRatio = (pageH - l.y) / Math.max(1, pageH);
      if (yRatio > 0.36) break;
      const t = l.text.trim();
      if (
        l.h >= bodyFontSize * 1.32 &&
        t.length >= 8 &&
        t.length <= 240 &&
        !/^(?:arXiv:|Proceedings|IEEE|ACM|CVPR|ICCV|ECCV|NeurIPS|ICML|ICLR)/i.test(t)
      ) {
        titleIdx = vi;
        break;
      }
    }
    if (titleIdx >= 0) {
      const titleH = visualLines[titleIdx].h;
      let vi = titleIdx + 1;
      // Skip continuation lines of multi-line title
      while (vi < visualLines.length && Math.abs(visualLines[vi].h - titleH) <= 1.2 && visualLines[vi - 1].y - visualLines[vi].y <= titleH * 1.6) {
        vi++;
      }
      const FRONT_AFFIL_RE =
        /\b(?:Department|Dept\.?|School|College|Faculty|Institute|University|Laboratory|Lab|Center|Academy|Hospital|Research|Engineering|Science|Technology|Corp|Inc|Google|Meta|Adobe|Microsoft|Baidu|Tencent|Alibaba|Huawei|ByteDance|NVIDIA)\b|@/i;
      const FRONT_CITY_RE =
        /^[A-Z][A-Za-z.\s-]+,\s*(?:China|USA|U\.S\.A\.|UK|Japan|Korea|Germany|France|Canada|Australia|Singapore|Malaysia|India|Switzerland|Netherlands|Italy|Spain|[A-Z]{2})(?:\s+[A-Z][A-Za-z.\s-]+,\s*(?:China|USA|UK|Malaysia|Singapore|Japan|Korea|[A-Z]{2}))*$/i;
      const FRONT_STOP_RE =
        /\b(?:the|a|an|is|are|was|were|be|been|we|our|this|that|these|those|which|in|for|with|and|to|of|by|on|from|as)\b/gi;
      let prevFrontY = visualLines[Math.max(0, vi - 1)].y;
      for (; vi < visualLines.length; vi++) {
        const l = visualLines[vi];
        const yRatio = (pageH - l.y) / Math.max(1, pageH);
        if (yRatio > 0.56) break;
        const t = l.text.trim();
        if (!t) continue;
        if (/^(?:Abstract|ABSTRACT|摘\s*要|Keywords?|Index\s+Terms|关\s*键\s*词|Introduction|1\.?\s+Introduction|I\.?\s+Introduction|1\s+引言|一、引言)\b/i.test(t)) {
          break;
        }
        if (/^(?:Fig(?:ure)?s?\.?\s*\d+|Tab(?:le)?s?\.?\s*[IVX\d]+|图\s*\d+|表\s*\d+)\b[\s.:：—–\-]/i.test(t)) {
          break;
        }
        const stopHits = (t.match(FRONT_STOP_RE) || []).length;
        const hasAffil = FRONT_AFFIL_RE.test(t);
        const hasCity = FRONT_CITY_RE.test(t);
        const authorTokens = t.match(/\b[A-Z][a-z]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-z]+(?:[\d,*†‡∗]|\s)*\b/g) || [];
        const looksAuthor = authorTokens.length >= 2 && stopHits <= 1 && !/[.!?]\s*$/.test(t);
        const hasFrontCue = hasAffil || hasCity || looksAuthor || /^(?:\*?\s*Equal|Corresponding|Preprint|Under\s+review|Project|Code|ORCID|https?:)/i.test(t);
        if (!hasFrontCue && (stopHits >= 2 || (/[.!?]\s*$/.test(t) && t.length >= 35) || prevFrontY - l.y > bodyFontSize * 3.8)) {
          break;
        }
        if (/^\d+\.\d+\s+[A-Z]/.test(t) && !hasAffil) break;
        if (l.isDisplayMath && /[=<>≤≥]/.test(t)) continue;
        l.isMetadata = true;
        l.isDisplayMath = false;
        prevFrontY = l.y;
      }
    }
  }

  // 4c. Figure-Region Backward Sweep: mark scattered diagram labels, axis ticks & chart legends above Figure captions as `figure-label`
  {
    const PROSE_STOP_RE =
      /\b(?:the|a|an|is|are|was|were|be|been|have|has|had|we|our|this|that|these|those|which|where|when|while|in|for|with|and|or|to|of|by|on|from|as|into|between|through)\b/g;
    const DIAGRAM_TOKEN_RE =
      /(?:\b(?:Encoder|Decoder|Query|Key|Value|Memory|Feed\s+Forward|Self-Attention|LayerNorm|BatchNorm|Skip-connections|Embedding|Identification|Identity\s+Bank|Prediction|Overview|Percentile|Jaccard|First\s+only|Previous\s+only|Every\s+\d+\s+frames|concat\.?|frame\s+\d+|Flexible|Prior|Speed|Result|Trainable|Fixed|Slow|Fast|Detector|Pseudo|RBox|Backbone|Prompt|Modular|Stage|Branch|Module|Ours|e\.g\.|w\/o)\b|[×⊗⊕]|!\s*"\s*#|^\(\s*[a-z]\s*\)\s+[A-Z]|\bLN\b|\bw\/)/i;

    for (let ci = 0; ci < visualLines.length; ci++) {
      const cap = visualLines[ci];
      const capText = cap.text.trim();
      const capIsFigure =
        /^(?:Fig(?:ure)?s?\.?\s*\d+|图\s*\d+)\b[\s.:：—–\-]/i.test(capText) &&
        !/^(?:Fig(?:ure)?s?\.?\s*\d+)\s+(?:shows?|compares?|illustrates?|presents?|lists?|reports?|summarizes?|demonstrates?|depicts?|visualizes?|gives?|provides?|contains?|is|are|was|were|can|also|and|in|on|with|to|for|we|has|have)\b/.test(
          capText
        );
      if (!capIsFigure) continue;

      const capFull = cap.section.endsWith('_full');
      const capColSide = cap.section.endsWith('_left') ? '_left' : cap.section.endsWith('_right') ? '_right' : '';
      const capSpanX1 = capFull ? 0 : Math.max(0, cap.minX - 36);
      const capSpanX2 = capFull ? pageW : Math.min(pageW, cap.maxX + 36);

      // Enclosing figure frames & bitmaps above this caption (code boxes, bordered subfigures, diagrams)
      const enclosingFrames = (Array.isArray(vectors?.rects) ? vectors.rects : []).filter((r) => {
        if (r.w < 55 || r.h < 36 || r.w >= pageW * 0.95 || r.h >= pageH * 0.85) return false;
        if (r.y + r.h < cap.top - 8 || r.y > cap.top + 540) return false;
        const xOv = Math.min(r.x + r.w, capSpanX2 + 24) - Math.max(r.x, capSpanX1 - 24);
        return capFull ? xOv > 20 : xOv > Math.min(r.w, capSpanX2 - capSpanX1) * 0.25;
      });
      const enclosingImages = (Array.isArray(vectors?.images) ? vectors.images : []).filter((im) => {
        if (im.w < 45 || im.h < 32) return false;
        if (im.y + im.h < cap.top - 8 || im.y > cap.top + 540) return false;
        const xOv = Math.min(im.x + im.w, capSpanX2 + 24) - Math.max(im.x, capSpanX1 - 24);
        return capFull ? xOv > 16 : xOv > 16;
      });

      const isCodeOrFrameLine = (ln: VisualLine<TSpan>, t: string): boolean => {
        const lnCx = (ln.minX + ln.maxX) / 2;
        const lnCy = (ln.y + ln.top) / 2;
        if (
          enclosingFrames.some(
            (r) => lnCx >= r.x - 4 && lnCx <= r.x + r.w + 4 && lnCy >= r.y - 4 && lnCy <= r.y + r.h + 4
          ) ||
          enclosingImages.some(
            (im) => lnCx >= im.x - 4 && lnCx <= im.x + im.w + 4 && lnCy >= im.y - 4 && lnCy <= im.y + im.h + 4
          )
        ) {
          return true;
        }
        const monoCount = ln.glyphs.filter((g) => g.fontRole === 'mono').length;
        if (ln.glyphs.length > 0 && monoCount / ln.glyphs.length >= 0.45) return true;
        if (
          /^(?:#\s|\/\/\s|import\s+[A-Za-z_]\w*|from\s+[A-Za-z_.]+\s+import\b|def\s+[A-Za-z_]\w*\s*\(|class\s+[A-Za-z_]\w*\s*[:(]|elif\s+.*:|else\s*:|for\s+[A-Za-z_]\w*\s+in\s+.*:|while\s+.*:|print\s*\()/.test(
            t
          )
        ) {
          return true;
        }
        if (/[a-z]{2,}_[a-z]{2,}\s*(?:\(|=|\.|\[)/.test(t)) return true;
        if (/^[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s*=\s*(?:[A-Za-z_]\w*\s*[.(\[]|\[|\{|["'])/.test(t)) return true;
        return false;
      };

      // Collect lines geometrically above this Figure caption in the matching horizontal span, sorted bottom-up (closest to caption first)
      const aboveCands = visualLines
        .map((ln, idx) => ({ ln, idx }))
        .filter(({ ln, idx }) => {
          if (idx === ci) return false;
          if (ln.y <= cap.top - 2 || ln.y > cap.top + 540) return false;
          if (ln.isFootnote || ln.isAlgorithm || ln.isMetadata) return false;
          if (capFull) return true;
          if (ln.section.endsWith('_full')) return false;
          return capColSide ? ln.section.endsWith(capColSide) : ln.section === cap.section;
        })
        .sort((a, b) => a.ln.y - b.ln.y); // ascending Y: bottom-most (closest above caption) first

      const lookaheadIsLongProse = (pos: number): boolean => {
        for (let k = pos + 1; k < Math.min(aboveCands.length, pos + 4); k++) {
          const nxt = aboveCands[k].ln;
          if (nxt.y - aboveCands[pos].ln.y > bodyFontSize * 2.2) break;
          const nt = nxt.text.trim();
          if (isCodeOrFrameLine(nxt, nt)) continue;
          const nStops = (nt.match(PROSE_STOP_RE) || []).length;
          if (nt.length >= 48 && nStops >= 3 && !DIAGRAM_TOKEN_RE.test(nt)) return true;
        }
        return false;
      };

      let lastCodeOrFrameY = -Infinity;

      for (let pos = 0; pos < aboveCands.length; pos++) {
        const { ln } = aboveCands[pos];
        const t = ln.text.trim();
        if (!t) continue;
        const yRatio = (pageH - ln.y) / Math.max(1, pageH);
        const isBoldLine = ln.glyphs.some((g) => g.isBold);
        const spType = classifyHeadingOrSpecialType(t, ln.h, isBoldLine, bodyFontSize, pageNum, yRatio);
        const inCodeOrFrame = isCodeOrFrameLine(ln, t);

        if (spType === 'caption') {
          break;
        }
        if (
          !inCodeOrFrame &&
          (spType === 'heading' || spType === 'title' || spType === 'abstract' || spType === 'keywords' || spType === 'metadata')
        ) {
          break;
        }
        if (!inCodeOrFrame && ln.hasEquationTag && /[=<>≤≥]/.test(t)) {
          break;
        }

        const stops = (t.match(PROSE_STOP_RE) || []).length;
        const lnCx = (ln.minX + ln.maxX) / 2;
        const isFrameTitleAbove =
          t.length <= 75 &&
          stops <= 3 &&
          !/[.!?]\s*$/.test(t) &&
          (enclosingFrames.some(
            (r) => ln.y >= r.y + r.h - 4 && ln.y <= r.y + r.h + 44 && lnCx >= r.x - 40 && lnCx <= r.x + r.w + 40
          ) ||
            (lastCodeOrFrameY > 0 && ln.y >= lastCodeOrFrameY - 4 && ln.y <= lastCodeOrFrameY + 44));

        if (inCodeOrFrame || isFrameTitleAbove) {
          ln.isFigureLabel = true;
          ln.isDisplayMath = false;
          if (inCodeOrFrame) lastCodeOrFrameY = Math.max(lastCodeOrFrameY, ln.top);
          continue;
        }

        const isDiagramToken = DIAGRAM_TOKEN_RE.test(t);
        const isSubfigRow = (t.match(/\(\s*[a-f]\s*\)\s+[A-Z]/g) || []).length >= 2 && stops <= 2 && t.length <= 130;
        const isNumericTickRow = /^[\d.\s,%+\-−]+(?:\s+[A-Za-z]{2,15})?$/.test(t) && (t.match(/\b\d+(?:\.\d+)?\b/g) || []).length >= 2;
        const isRotatedAxis = ln.glyphs.length > 0 && ln.glyphs.every((g) => g.isRotated);
        const isSmallFontLabel = ln.h <= bodyFontSize * 0.88 && stops <= 2 && t.length <= 70;
        const isTrailingProseLine =
          !isDiagramToken &&
          !isSubfigRow &&
          !isSmallFontLabel &&
          !isNumericTickRow &&
          !isRotatedAxis &&
          /[.!?]\s*$/.test(t) &&
          !/^(?:concat\.|etc\.)$/i.test(t) &&
          (/[a-z]{3,}/.test(t) && (stops >= 2 || lookaheadIsLongProse(pos)));

        // Stop climbing as soon as we hit genuine body prose above the figure
        if ((t.length >= 50 && stops >= 3 && !isDiagramToken && !isSubfigRow) || isTrailingProseLine) {
          break;
        }

        const isShortLabel = t.length <= 58 && stops <= 1 && !/[.!?]\s*$/.test(t);
        if (isDiagramToken || isSubfigRow || isNumericTickRow || isRotatedAxis || isShortLabel || isSmallFontLabel) {
          ln.isFigureLabel = true;
          ln.isDisplayMath = false;
        }
      }
    }
  }

  // 5. Group VisualLines into Semantic Paragraphs (`title`, `abstract`, `heading`, `body`, `formula`, `caption`, `footnote`)
  const proseSteps: number[] = [];
  for (let i = 1; i < visualLines.length; i++) {
    if (visualLines[i].section === visualLines[i - 1].section && !visualLines[i].isDisplayMath && !visualLines[i - 1].isDisplayMath) {
      const dy = visualLines[i - 1].y - visualLines[i].y;
      if (dy >= bodyFontSize * 0.85 && dy <= bodyFontSize * 2.0) proseSteps.push(dy);
    }
  }
  proseSteps.sort((a, b) => a - b);
  const medianLineStep = proseSteps.length > 0 ? proseSteps[Math.floor(proseSteps.length / 2)] : bodyFontSize * 1.22;

  const paras: Array<AcademicParagraph<TSpan>> = [];
  let curLines: VisualLine<TSpan>[] = [];
  let curType: ParagraphType = 'body';

  // All non-formula glyphs on page for neighbor-masked formula cropping
  const proseGlyphPool = visualLines.filter((l) => !l.isDisplayMath).flatMap((l) => l.glyphs);

  const flushParagraph = () => {
    if (curLines.length === 0) return;

    const pId = paras.length;
    const isFormulaPara = curType === 'formula' || curLines.every((l) => l.isDisplayMath);
    const finalType: ParagraphType = isFormulaPara ? 'formula' : curType;

    const allGlyphs = curLines.flatMap((l) => l.glyphs);
    const minX = Math.min(...curLines.map((l) => l.minX));
    const maxX = Math.max(...curLines.map((l) => l.maxX));
    const minY = Math.min(...curLines.map((l) => l.bottom));
    const maxY = Math.max(...curLines.map((l) => l.top));

    if (finalType === 'formula') {
      const eqBars = vectors.mathBars.filter(
        (b) => b.x2 >= minX - 6 && b.x1 <= maxX + 6 && b.y >= minY - bodyFontSize && b.y <= maxY + bodyFontSize
      );
      const { latex, equationTag } = reconstructMath2D(allGlyphs, eqBars, bodyFontSize);
      const fullLatex = equationTag && latex ? `${latex} \\qquad ${equationTag}` : latex || equationTag || '';

      const buf = new TextBufferBuilder<TSpan>();
      const rawSpans: TSpan[] = [];
      for (const ln of curLines) {
        if (buf.length > 0) buf.appendSpace();
        for (let gi = 0; gi < ln.glyphs.length; gi++) {
          const g = ln.glyphs[gi];
          const sp = ln.spans[gi];
          if (gi > 0 && g.x - ln.glyphs[gi - 1].right > bodyFontSize * 0.16) buf.appendSpace();
          buf.appendText(g.text, sp, g.spanOffset ?? 0);
          if (sp && !rawSpans.includes(sp)) rawSpans.push(sp);
        }
      }
      const { cleanText, charMap } = buf.build();
      if (!cleanText && !fullLatex) {
        curLines = [];
        curType = 'body';
        return;
      }

      const cropRect = computeFormulaCropBox(
        allGlyphs,
        eqBars,
        proseGlyphPool,
        pageW,
        pageH,
        bodyFontSize,
        curLines[0].colLeft,
        curLines[0].colRight
      );

      paras.push({
        id: pId,
        type: 'formula',
        section: curLines[0].section,
        cleanText: cleanText || fullLatex,
        translationText: cleanText || fullLatex,
        inlineMathTokens: [],
        charMap,
        rawSpans,
        segments: [
          {
            kind: 'math',
            text: cleanText || fullLatex,
            latex: fullLatex,
            spans: rawSpans,
            items: allGlyphs.map((g) => items[g.index]).filter(Boolean),
          },
        ],
        sentencesEn: cleanText ? [{ text: cleanText, startIdx: 0, endIdx: cleanText.length }] : [],
        translation: '',
        sentenceTranslations: [],
        visionLatex: fullLatex,
        equationTag,
        localMath: fullLatex ? [{ text: cleanText || fullLatex, latex: fullLatex }] : [],
        minX,
        maxX,
        minY,
        maxY,
        formulaCropRect: cropRect,
        formulaByMergedRows: curLines.length > 1,
      });

      curLines = [];
      curType = 'body';
      return;
    }

    // Build Prose / Heading / Abstract / Caption / Footnote paragraph with strict 1:1 `TextBufferBuilder`
    // and inline math segments (`⟦M1⟧`, `⟦M2⟧`, ...)
    const buf = new TextBufferBuilder<TSpan>();
    const rawSpans: TSpan[] = [];
    const segments: Array<ParagraphSegment<TSpan>> = [];

    for (let li = 0; li < curLines.length; li++) {
      const ln = curLines[li];
      const gs = ln.glyphs.slice().sort((a, b) => a.x - b.x);
      if (gs.length === 0) continue;

      let wrapHyphenStripped = false;
      let compoundHyphenKept = false;
      if (li > 0) {
        // Soft line-wrap hyphen join (`optimiza-` + `tion` -> `optimization`) while preserving compound words (`self-attention`)
        const firstCh = gs[0].text[0] || '';
        const nextWord = (gs.slice(0, 4).map((x) => x.text).join('').match(/^[A-Za-z-]+/) || [''])[0];
        if (/[a-z]/.test(firstCh) && buf.stripTrailingWrapHyphen(nextWord)) {
          wrapHyphenStripped = true;
          // Joined directly without space! Also trim trailing `-` from last body segment
          const lastSeg = segments[segments.length - 1];
          if (lastSeg && lastSeg.kind === 'body' && /[-‐]$/.test(lastSeg.text)) {
            lastSeg.text = lastSeg.text.slice(0, -1);
            if (typeof lastSeg.__bufEnd === 'number' && lastSeg.__bufEnd > 0) lastSeg.__bufEnd--;
          }
        } else if (
          /[A-Za-z0-9]/.test(firstCh) &&
          (buf.lastChar() === '-' || buf.lastChar() === '‐') &&
          /[A-Za-z0-9]/.test(buf.secondLastChar())
        ) {
          compoundHyphenKept = true;
        } else {
          // CJK line wrap does NOT insert an ASCII space between two CJK characters!
          const prevCh = buf.lastChar();
          const bothCjk = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(prevCh) && /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(firstCh);
          if (!bothCjk) {
            buf.appendSpace();
          }
        }
      }

      // Partition line glyphs into contiguous prose runs vs inline 2D math runs
      let gi = 0;
      while (gi < gs.length) {
        const g = gs[gi];
        const sp = spans[g.index] !== undefined ? spans[g.index] : null;
        if (sp && !rawSpans.includes(sp)) rawSpans.push(sp);

        const isGlyphAtMathBar = (item: DecodedGlyphItem) =>
          (/^[0-9A-Za-z+\-−=().,θ_]+$/.test(item.text.trim()) || item.isMathFont || item.isMathToken) &&
          vectors.mathBars.some(
            (b) =>
              item.w <= Math.max(16, (b.x2 - b.x1) * 2.5) &&
              Math.abs((item.x + item.right) / 2 - (b.x1 + b.x2) / 2) <= Math.max(6, (b.x2 - b.x1) * 0.8) &&
              Math.abs(item.y - b.y) <= bodyFontSize * 0.65
          );

        if (g.isMathFont || g.isMathToken || isGlyphAtMathBar(g)) {
          // Group contiguous inline math glyphs (including subscripts/superscripts/operators like `x_i \in \mathbb{R}^d`)
          const mathRun: DecodedGlyphItem[] = [g];
          const mathSpans: TSpan[] = sp ? [sp] : [];
          let mj = gi + 1;
          while (mj < gs.length) {
            const nxt = gs[mj];
            const prevG = mathRun[mathRun.length - 1];
            const gap = nxt.x - prevG.right;
            const isTightScript =
              gap <= bodyFontSize * 0.45 &&
              (Math.abs(nxt.y - ln.y) >= bodyFontSize * 0.16 || nxt.fontSize <= bodyFontSize * 0.86) &&
              /^[A-Za-z0-9+\-−(),′']+$/.test(nxt.text.trim());
            const isMathContinuation =
              gap <= bodyFontSize * 0.85 &&
              (nxt.isMathFont ||
                nxt.isMathToken ||
                isGlyphAtMathBar(nxt) ||
                isTightScript ||
                (/^[0-9(),+\-−=/|]+$/.test(nxt.text.trim()) && gap <= bodyFontSize * 0.65));

            if (isMathContinuation) {
              mathRun.push(nxt);
              const nsp = spans[nxt.index] !== undefined ? spans[nxt.index] : null;
              if (nsp) {
                if (!mathSpans.includes(nsp)) mathSpans.push(nsp);
                if (!rawSpans.includes(nsp)) rawSpans.push(nsp);
              }
              mj++;
            } else {
              break;
            }
          }

          // Space before inline math if needed
          if (gi > 0) {
            const prevG = gs[gi - 1];
            const gap = g.x - prevG.right;
            const prevLast = buf.lastChar();
            if (gap >= bodyFontSize * 0.11 && prevLast && !/[\s(\[“"'\u4e00-\u9fff]/.test(prevLast)) {
              buf.appendSpace();
            }
          }

          const startLen = buf.length;
          for (let k = 0; k < mathRun.length; k++) {
            const mg = mathRun[k];
            const msp = spans[mg.index] !== undefined ? spans[mg.index] : null;
            if (k > 0 && mg.x - mathRun[k - 1].right >= bodyFontSize * 0.22) {
              buf.appendSpace();
            }
            buf.appendText(mg.text, msp, mg.spanOffset ?? 0);
          }
          const bufEnd = buf.length;
          const runRawText = buf.sliceText(startLen) || mathRun.map((m) => m.text).join('');
          const inlineBars = vectors.mathBars.filter(
            (b) =>
              b.x1 >= mathRun[0].x - 2 &&
              b.x2 <= mathRun[mathRun.length - 1].right + 2 &&
              b.y >= ln.bottom - 2 &&
              b.y <= ln.top + 2
          );
          const { latex } = reconstructMath2D(mathRun, inlineBars, bodyFontSize);
          const mMinX = Math.min(...mathRun.map((m) => m.x));
          const mMaxX = Math.max(...mathRun.map((m) => m.right));
          const mMinY = Math.min(...mathRun.map((m) => m.bottom), ...inlineBars.map((b) => b.y - 2));
          const mMaxY = Math.max(...mathRun.map((m) => m.top), ...inlineBars.map((b) => b.y + 4));
          const inlineCropRect: TopDownRect = {
            x0: Math.max(0, mMinX - 2),
            y0: Math.max(0, pageH - mMaxY - 2),
            x1: Math.min(pageW, mMaxX + 2),
            y1: Math.min(pageH, pageH - mMinY + 2),
          };

          segments.push({
            kind: 'math',
            text: runRawText.trim(),
            latex: latex || runRawText.trim(),
            cropRect: inlineCropRect,
            spans: mathSpans,
            items: mathRun.map((m) => items[m.index]).filter(Boolean),
            __bufStart: startLen,
            __bufEnd: bufEnd,
          });
          gi = mj;
        } else {
          // Regular prose glyph
          if (gi > 0) {
            const prevG = gs[gi - 1];
            const gap = g.x - prevG.right;
            const prevCh = buf.lastChar();
            const curFirst = g.text[0] || '';
            const bothCjk = /[\u4e00-\u9fff]/.test(prevCh) && /[\u4e00-\u9fff]/.test(curFirst);
            if (
              !bothCjk &&
              gap >= bodyFontSize * 0.10 &&
              prevCh &&
              !/\s/.test(prevCh) &&
              !/^[,.;:!?’”')\]]/.test(curFirst) &&
              !/[“'(\[]$/.test(prevCh)
            ) {
              buf.appendSpace();
            }
          }
          const bodyStart = buf.length;
          buf.appendText(g.text, sp, g.spanOffset ?? 0);
          const bodyEnd = buf.length;
          const lastSeg = segments[segments.length - 1];
          if (lastSeg && lastSeg.kind === 'body') {
            const needGap =
              (gi > 0 ? g.x - gs[gi - 1].right >= bodyFontSize * 0.10 : (li > 0 && !wrapHyphenStripped && !compoundHyphenKept)) &&
              !/\s$/.test(lastSeg.text) &&
              !/^\s/.test(g.text);
            lastSeg.text += (needGap ? ' ' : '') + g.text;
            lastSeg.__bufEnd = bodyEnd;
            if (sp && !lastSeg.spans.includes(sp)) lastSeg.spans.push(sp);
            if (items[g.index]) lastSeg.items.push(items[g.index]);
          } else {
            segments.push({
              kind: 'body',
              text: g.text,
              spanRef: sp,
              spans: sp ? [sp] : [],
              items: items[g.index] ? [items[g.index]] : [],
              __bufStart: bodyStart,
              __bufEnd: bodyEnd,
            });
          }
          gi++;
        }
      }
    }

    const { cleanText, charMap, leadingTrimmed } = buf.build();
    if (!cleanText || /^\d{1,4}$/.test(cleanText)) {
      curLines = [];
      curType = 'body';
      return;
    }
    if (leadingTrimmed > 0) {
      for (const s of segments) {
        if (typeof s.__bufStart === 'number') s.__bufStart = Math.max(0, s.__bufStart - leadingTrimmed);
        if (typeof s.__bufEnd === 'number') s.__bufEnd = Math.max(0, Math.min(cleanText.length, s.__bufEnd - leadingTrimmed));
      }
    } else {
      for (const s of segments) {
        if (typeof s.__bufEnd === 'number' && s.__bufEnd > cleanText.length) {
          s.__bufEnd = cleanText.length;
        }
      }
    }

    const { translationText, inlineMathTokens } =
      finalType === 'metadata' || finalType === 'figure-label'
        ? { translationText: cleanText, inlineMathTokens: [] as InlineMathToken[] }
        : buildInlineMathRegistry(cleanText, segments);
    const localMath = inlineMathTokens.map((t) => ({ id: t.id, text: t.rawText, latex: t.latex }));

    paras.push({
      id: pId,
      type: finalType,
      section: curLines[0].section,
      cleanText,
      translationText,
      inlineMathTokens,
      charMap,
      rawSpans,
      segments,
      sentencesEn: splitSentencesBilingual(cleanText),
      translation: '',
      sentenceTranslations: [],
      localMath: localMath.length > 0 ? localMath : undefined,
      minX,
      maxX,
      minY,
      maxY,
      algorithm: curLines.some((l) => l.isAlgorithm) || undefined,
    });

    curLines = [];
    curType = 'body';
  };

  for (let i = 0; i < visualLines.length; i++) {
    const ln = visualLines[i];
    if (!ln.text) continue;

    const yRatioFromTop = (pageH - ln.y) / Math.max(1, pageH);
    const isBoldLine = ln.glyphs.some((g) => g.isBold);
    const specialType = ln.isFootnote
      ? 'footnote'
      : ln.isFigureLabel
      ? 'figure-label'
      : ln.isMetadata
      ? 'metadata'
      : ln.isDisplayMath
      ? 'formula'
      : classifyHeadingOrSpecialType(ln.text, ln.h, isBoldLine, bodyFontSize, pageNum, yRatioFromTop);

    if (curLines.length === 0) {
      curType = specialType || 'body';
      curLines.push(ln);
      if (curType === 'keywords') {
        flushParagraph();
      } else if (curType === 'title') {
        const nxt = visualLines[i + 1];
        if (!(nxt && Math.abs(nxt.h - ln.h) <= 1.2 && ln.y - nxt.y <= ln.h * 1.6)) {
          flushParagraph();
        }
      } else if (curType === 'heading') {
        if (!canContinueHeadingLine(curLines, visualLines[i + 1], bodyFontSize, pageNum, pageH)) {
          flushParagraph();
        }
      }
      continue;
    }

    const prev = curLines[curLines.length - 1];
    let mustBreak = false;

    // 1. Section / column / zone boundary (allow a spanning Figure/Table caption to absorb its trailing short last line in `zone_{K+1}_left`)
    const prevZoneMatch = /^zone_(\d+)_full$/.exec(prev.section);
    const lnLeftMatch = /^zone_(\d+)_left$/.exec(ln.section);
    const captionTailWrap =
      curType === 'caption' &&
      !specialType &&
      !ln.isDisplayMath &&
      prevZoneMatch &&
      lnLeftMatch &&
      Number(lnLeftMatch[1]) === Number(prevZoneMatch[1]) + 1 &&
      !/[.!?。！？]\s*$/.test(prev.text.trim()) &&
      prev.y - ln.y >= 0 &&
      prev.y - ln.y <= Math.max(medianLineStep * 1.65, prev.h * 1.8);
    if (prev.section !== ln.section && !captionTailWrap) mustBreak = true;
    // 2. Display formula boundary (both entering & leaving a display equation!)
    if (prev.isDisplayMath !== ln.isDisplayMath) mustBreak = true;
    // 3. Equation tag completed previous display formula (`(1)` followed by `(2)`)
    if (prev.isDisplayMath && prev.hasEquationTag && ln.isDisplayMath) mustBreak = true;
    // 4. Special semantic block start (`heading`, `caption`, `abstract`, `keywords`, `metadata`, `[1]` reference)
    if (curType === 'heading' && !canContinueHeadingLine(curLines, ln, bodyFontSize, pageNum, pageH)) {
      mustBreak = true;
    } else if (specialType && specialType !== 'formula' && specialType !== curType) {
      mustBreak = true;
    }
    if (specialType === 'heading' || specialType === 'caption' || specialType === 'keywords') mustBreak = true;
    if (/^\[\d{1,3}\]\s*\S/.test(ln.text)) mustBreak = true;

    // 5. Geometric paragraph break (vertical spacing jump, indented new line after sentence end, or short previous line)
    if (!mustBreak && !ln.isDisplayMath && !ln.isAlgorithm && curType !== 'heading' && curType !== 'title') {
      const dy = prev.y - ln.y;
      if (dy > Math.max(medianLineStep * 1.42, prev.h * 1.65)) {
        mustBreak = true;
      } else {
        const colW = Math.max(100, ln.colRight - ln.colLeft);
        const prevShortRight = prev.maxX < prev.colRight - Math.max(bodyFontSize * 2.2, colW * 0.12);
        const curIndented = ln.minX > ln.colLeft + bodyFontSize * 0.85 && ln.minX - prev.minX > bodyFontSize * 0.65;
        const prevEndsSentence = /[.!?:。！？；”"']\s*$/.test(prev.text);

        if (prevShortRight && prevEndsSentence) mustBreak = true;
        else if (curIndented && (prevEndsSentence || prevShortRight)) mustBreak = true;
      }
    }

    // 6. Title completion
    if (!mustBreak && curType === 'title' && Math.abs(ln.h - prev.h) > 1.5) {
      mustBreak = true;
    }

    if (mustBreak) {
      flushParagraph();
      curType = specialType || 'body';
      curLines.push(ln);
      if (curType === 'keywords') {
        flushParagraph();
      } else if (curType === 'heading' && !canContinueHeadingLine(curLines, visualLines[i + 1], bodyFontSize, pageNum, pageH)) {
        flushParagraph();
      }
    } else {
      curLines.push(ln);
      if (curType === 'heading' && !canContinueHeadingLine(curLines, visualLines[i + 1], bodyFontSize, pageNum, pageH)) {
        flushParagraph();
      }
    }
  }
  flushParagraph();

  // Merge same-page left-column -> right-column prose continuations within the same zone
  const isCrossColSkippableFloat = (p: AcademicParagraph<TSpan>) =>
    p.type === 'footnote' ||
    p.type === 'figure-label' ||
    p.type === 'caption' ||
    p.type === 'formula' ||
    p.type === 'table' ||
    p.type === 'metadata';

  for (let pi = 0; pi < paras.length; pi++) {
    const pRight = paras[pi];
    const mRight = /^zone_(\d+)_right$/.exec(String(pRight.section || ''));
    if (!mRight || pRight.type !== 'body' || pRight.algorithm) continue;
    const zonePrefix = `zone_${mRight[1]}_`;
    // Only consider the first genuine prose/heading block in zone_K_right (skipping floating figures/captions/footnotes)
    const earlierInRight = paras.slice(0, pi).some((x) => x.section === pRight.section && !isCrossColSkippableFloat(x));
    if (earlierInRight) continue;

    // Locate the immediate preceding prose paragraph in zone_K_left (skipping floating blocks)
    let leftIdx = -1;
    for (let li = pi - 1; li >= 0; li--) {
      const cand = paras[li];
      if (isCrossColSkippableFloat(cand) || cand.section === pRight.section) continue;
      if (cand.section === `${zonePrefix}left`) leftIdx = li;
      break;
    }
    if (leftIdx < 0) continue;
    const pLeft = paras[leftIdx];
    if (pLeft.type !== 'body' || pLeft.algorithm) continue;

    const leftTrim = pLeft.cleanText.trim();
    const rightTrim = pRight.cleanText.trim();
    if (leftTrim.length < 20 || !rightTrim) continue;
    if (/^(?:[IVX]{1,5}\.|[1-9]\d?(?:\.\d+)*\.|\[\d{1,3}\])\s/.test(rightTrim)) continue;
    const endsTerminal =
      /[.!?。！？:：]\s*$/.test(leftTrim) &&
      !/\b(?:et\s+al|e\.g|i\.e|Fig|Figs|Tab|Eq|Eqs|Sec|vs)\.\s*$/i.test(leftTrim);
    if (endsTerminal) continue;

    // Perform lossless 1:1 merge preserving charMap, segments, and inlineMathTokens
    let glue = ' ';
    const hasTrailingHyphen = /[A-Za-z][-‐]$/.test(pLeft.cleanText) && /^[a-z]/.test(rightTrim);
    if (hasTrailingHyphen) {
      const prevWord = (pLeft.cleanText.match(/([A-Za-z-]+)[-‐]$/) || ['', ''])[1];
      const nextWord = (rightTrim.match(/^[A-Za-z-]+/) || [''])[0];
      if (isProtectedCompoundHyphen(prevWord, nextWord)) {
        glue = '';
      } else {
        pLeft.cleanText = pLeft.cleanText.slice(0, -1);
        pLeft.charMap.pop();
        const lSeg = pLeft.segments[pLeft.segments.length - 1];
        if (lSeg && lSeg.kind === 'body' && /[-‐]$/.test(lSeg.text)) {
          lSeg.text = lSeg.text.slice(0, -1);
          if (typeof lSeg.__bufEnd === 'number' && lSeg.__bufEnd > 0) lSeg.__bufEnd--;
        }
        glue = '';
      }
    } else if (/[-‐]$/.test(pLeft.cleanText) && /[A-Za-z0-9]$/.test(pLeft.cleanText.slice(0, -1)) && /^[A-Za-z0-9]/.test(rightTrim)) {
      glue = '';
    } else if (/[\u4e00-\u9fff]$/.test(pLeft.cleanText) && /^[\u4e00-\u9fff]/.test(rightTrim)) {
      glue = '';
    }

    const shift = pLeft.cleanText.length + glue.length;
    pLeft.cleanText = pLeft.cleanText + glue + pRight.cleanText;
    if (glue) pLeft.charMap.push({ span: null, offset: 0 });
    pLeft.charMap.push(...pRight.charMap);
    for (const sp of pRight.rawSpans) {
      if (!pLeft.rawSpans.includes(sp)) pLeft.rawSpans.push(sp);
    }
    for (const seg of pRight.segments) {
      const cloned = { ...seg };
      if (typeof cloned.__bufStart === 'number') cloned.__bufStart += shift;
      if (typeof cloned.__bufEnd === 'number') cloned.__bufEnd += shift;
      pLeft.segments.push(cloned);
    }
    const rebuilt = buildInlineMathRegistry(pLeft.cleanText, pLeft.segments);
    pLeft.translationText = rebuilt.translationText;
    pLeft.inlineMathTokens = rebuilt.inlineMathTokens;
    const mergedLocal = rebuilt.inlineMathTokens.map((t) => ({ id: t.id, text: t.rawText, latex: t.latex }));
    pLeft.localMath = mergedLocal.length > 0 ? mergedLocal : undefined;
    pLeft.sentencesEn = splitSentencesBilingual(pLeft.cleanText);
    pLeft.minX = Math.min(pLeft.minX, pRight.minX);
    pLeft.maxX = Math.max(pLeft.maxX, pRight.maxX);
    pLeft.minY = Math.min(pLeft.minY, pRight.minY);
    pLeft.maxY = Math.max(pLeft.maxY, pRight.maxY);

    paras.splice(pi, 1);
    pi--;
  }

  // Insert structured `type: 'table'` paragraphs at their natural Y/column reading position
  if (tableParas.length > 0) {
    for (const tp of tableParas) {
      const isLeftCol = colGrid.twoColumn && tp.maxX <= colGrid.gutterX + 20;
      const isRightCol = colGrid.twoColumn && tp.minX >= colGrid.gutterX - 20;
      let insertAt = -1;
      for (let pi = 0; pi < paras.length; pi++) {
        const cur = paras[pi];
        if (cur.type === 'footnote') continue;
        if (isLeftCol && cur.section?.endsWith('_right')) {
          insertAt = pi;
          break;
        }
        if (isRightCol && !cur.section?.endsWith('_right') && cur.maxY < tp.maxY) continue;
        if (!isLeftCol && !isRightCol) {
          if (cur.maxY <= tp.maxY + 6) {
            insertAt = pi;
            break;
          }
        } else if (cur.maxY <= tp.maxY + 6) {
          insertAt = pi;
          break;
        }
      }
      if (insertAt < 0) {
        // Place before trailing footnotes if any exist at the end
        const firstTrailingFootnote = paras.findIndex((x, idx) => x.type === 'footnote' && paras.slice(idx).every((y) => y.type === 'footnote' || y.type === 'table'));
        insertAt = firstTrailingFootnote >= 0 ? firstTrailingFootnote : paras.length;
      }
      paras.splice(insertAt, 0, tp);
    }
  }

  // Re-index `id` and `bodyIndex` sequentially after merges & table interleaving
  let bodyCount = 0;
  for (let idx = 0; idx < paras.length; idx++) {
    const p = paras[idx];
    p.id = idx;
    if (p.type === 'body') {
      bodyCount++;
      p.bodyIndex = bodyCount;
    }
  }

  // Link figures/tables with their captions, internal labels, and full visual crop boxes
  linkChartsAndTables(paras, vectors, pageW, pageH, bodyFontSize);

  return {
    paras,
    glyphs,
    vectors,
    bodyFontSize,
    twoColumn: colGrid.twoColumn,
    gutterX: colGrid.gutterX,
    pageW,
    pageH,
  };
}

/**
 * Parse a caption string to determine whether it belongs to a Table or a Figure/Chart,
 * and extract a concise human-readable label (e.g. `Figure 2`, `Table 1`, `Table 3 / Table 4`, `图 1`).
 */
export function parseChartCaptionInfo(text: string): { kind: 'figure' | 'table'; label: string } | null {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return null;

  const tableMatch =
    /^((?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:le)?s?\.?\s*[A-Za-z]?[IVX\d]+(?:\.\d+)?|表\s*[A-Za-z]?\d+(?:\.\d+)?))\b/i.exec(
      t
    );
  if (tableMatch) {
    let label = tableMatch[1].replace(/\s+/g, ' ').trim();
    // Detect side-by-side dual captions on the same line (e.g. `Table 3: ... Table 4: ...`)
    const rest = t.slice(tableMatch[0].length);
    const secondTable =
      /\b((?:Tab(?:le)?s?\.?\s*[A-Za-z]?[IVX\d]+(?:\.\d+)?|表\s*[A-Za-z]?\d+(?:\.\d+)?))\s*[:：.—–\-]/i.exec(rest);
    if (secondTable && secondTable[1].toLowerCase() !== label.toLowerCase()) {
      label = `${label} / ${secondTable[1].replace(/\s+/g, ' ').trim()}`;
    }
    return { kind: 'table', label };
  }

  const figMatch =
    /^((?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Fig(?:ure)?s?\.?\s*[A-Za-z]?\d+(?:\.\d+)?|Chart\s*[A-Za-z]?\d+|Scheme\s*[A-Za-z]?\d+|Diagram\s*[A-Za-z]?\d+|图\s*[A-Za-z]?\d+(?:\.\d+)?))\b/i.exec(
      t
    );
  if (figMatch) {
    const label = figMatch[1].replace(/\s+/g, ' ').trim();
    return { kind: 'figure', label };
  }

  return null;
}

/**
 * Unify figures, tables, captions, figure-labels, and vector/bitmap regions into structured `chartMeta`
 * so the right-side reading pane renders ONE clean AI Chart/Table Explanation card per figure or table
 * (eliminating fragmented Excel-style grids and separate dry caption translations).
 */
export function linkChartsAndTables<TSpan>(
  paras: Array<AcademicParagraph<TSpan>>,
  vectors: ClassifiedPageVectors,
  pageW: number,
  pageH: number,
  bodyFontSize: number
): void {
  if (!Array.isArray(paras) || paras.length === 0) return;

  const toTopDown = (minX: number, maxX: number, minY: number, maxY: number, pad = 8): TopDownRect => ({
    x0: Math.max(0, Math.min(pageW, minX - pad)),
    y0: Math.max(0, Math.min(pageH, pageH - maxY - pad)),
    x1: Math.max(0, Math.min(pageW, maxX + pad)),
    y1: Math.max(0, Math.min(pageH, pageH - minY + pad)),
  });

  const isSubTableLabel = (p: AcademicParagraph<TSpan>) => {
    const t = String(p.cleanText || '').trim();
    if (!t || t.length > 90) return false;
    if (/[.!?。！？]\s*$/.test(t)) return false;
    const subMatches = t.match(/\(\s*[a-f]\s*\)\s+\S/gi) || [];
    if (subMatches.length >= 1 && t.length <= 75) return true;
    const stopWords = (t.match(/\b(?:the|a|an|is|are|was|were|we|our|this|that|which|in|for|with|and|to|of)\b/gi) || []).length;
    return t.length <= 45 && stopWords <= 1;
  };

  const isObstruction = (p: AcademicParagraph<TSpan>) =>
    (p.type === 'body' && !isSubTableLabel(p)) ||
    p.type === 'heading' ||
    p.type === 'title' ||
    p.type === 'abstract' ||
    p.type === 'keywords';

  const hasObstructionBetween = (
    lowY: number,
    highY: number,
    x1: number,
    x2: number,
    excludeIds: Set<number>
  ): boolean => {
    if (highY <= lowY + 4) return false;
    return paras.some((p) => {
      if (excludeIds.has(p.id) || !isObstruction(p)) return false;
      const xOv = Math.min(p.maxX, x2 + 12) - Math.max(p.minX, x1 - 12);
      if (xOv <= Math.max(18, (x2 - x1) * 0.15)) return false;
      const midY = (p.minY + p.maxY) / 2;
      return midY > lowY + 2 && midY < highY - 2;
    });
  };

  const tableCaptions: Array<{ para: AcademicParagraph<TSpan>; label: string }> = [];
  const figureCaptions: Array<{ para: AcademicParagraph<TSpan>; label: string }> = [];

  for (const p of paras) {
    if (p.type !== 'caption') continue;
    const info = parseChartCaptionInfo(p.cleanText);
    if (!info) continue;
    if (info.kind === 'table') tableCaptions.push({ para: p, label: info.label });
    else figureCaptions.push({ para: p, label: info.label });
  }

  // 1. Match each `type === 'table'` paragraph to its closest unobstructed Table caption
  const tablesByCapId = new Map<number, Array<AcademicParagraph<TSpan>>>();
  const tableParas = paras.filter((p) => p.type === 'table');

  for (const tp of tableParas) {
    let bestCap: { para: AcademicParagraph<TSpan>; label: string } | null = null;
    let bestScore = Infinity;

    for (const tc of tableCaptions) {
      const cap = tc.para;
      const capW = cap.maxX - cap.minX;
      const isWideCap = capW >= pageW * 0.52 || Boolean(cap.section && cap.section.endsWith('_full'));
      const xOv = Math.min(cap.maxX + 32, tp.maxX + 16) - Math.max(cap.minX - 32, tp.minX - 16);
      const horizOk = xOv > 12 || (isWideCap && tp.minX >= cap.minX - 48 && tp.maxX <= cap.maxX + 48);
      if (!horizOk) continue;

      const capAboveDist = cap.minY >= tp.maxY - 16 ? Math.max(0, cap.minY - tp.maxY) : Infinity;
      const capBelowDist = tp.minY >= cap.maxY - 16 ? Math.max(0, tp.minY - cap.maxY) : Infinity;
      const maxAbove = Math.max(125, bodyFontSize * 12);
      const maxBelow = Math.max(115, bodyFontSize * 11);

      let vDist = Infinity;
      let lowY = 0;
      let highY = 0;
      if (capAboveDist <= maxAbove && capAboveDist <= capBelowDist) {
        vDist = capAboveDist;
        lowY = tp.maxY;
        highY = cap.minY;
      } else if (capBelowDist <= maxBelow) {
        vDist = capBelowDist;
        lowY = cap.maxY;
        highY = tp.minY;
      } else {
        continue;
      }

      if (hasObstructionBetween(lowY, highY, tp.minX, tp.maxX, new Set([tp.id, cap.id]))) {
        continue;
      }

      // Slight preference for tighter horizontal alignment on ties
      const centerDiff = Math.abs((cap.minX + cap.maxX) / 2 - (tp.minX + tp.maxX) / 2);
      const score = vDist + centerDiff * 0.08;
      if (score < bestScore) {
        bestScore = score;
        bestCap = tc;
      }
    }

    if (bestCap) {
      const list = tablesByCapId.get(bestCap.para.id) || [];
      list.push(tp);
      tablesByCapId.set(bestCap.para.id, list);
      tp.chartMeta = {
        kind: 'table',
        label: bestCap.label,
        captionText: bestCap.para.cleanText,
        absorbedIntoParaId: bestCap.para.id,
        tableMarkdown: tp.tableMarkdown || '',
        tableHeaders: Array.isArray(tp.tableHeaders) ? tp.tableHeaders.slice() : [],
        tableRowCount: Array.isArray(tp.tableRows) ? tp.tableRows.length : 0,
        cropRect: tp.formulaCropRect || toTopDown(tp.minX, tp.maxX, tp.minY, tp.maxY, 6),
      };
    } else {
      // Uncaptioned standalone table (e.g. continuation table or sub-table without caption on this page)
      tp.chartMeta = {
        kind: 'table',
        label: '数据表格',
        captionText: '',
        tableMarkdown: tp.tableMarkdown || '',
        tableHeaders: Array.isArray(tp.tableHeaders) ? tp.tableHeaders.slice() : [],
        tableRowCount: Array.isArray(tp.tableRows) ? tp.tableRows.length : 0,
        cropRect: tp.formulaCropRect || toTopDown(tp.minX, tp.maxX, tp.minY, tp.maxY, 6),
      };
    }
  }

  // 2. Finalize unified Table Caption `chartMeta` (absorbing 0, 1, or multiple sub-tables)
  for (const tc of tableCaptions) {
    const cap = tc.para;
    const matched = (tablesByCapId.get(cap.id) || []).slice().sort((a, b) => b.maxY - a.maxY || a.minX - b.minX);
    const mdParts = matched.map((t) => String(t.tableMarkdown || '').trim()).filter(Boolean);
    const allHeaders: string[] = [];
    const seenH = new Set<string>();
    let totalRows = 0;
    for (const t of matched) {
      totalRows += Array.isArray(t.tableRows) ? t.tableRows.length : 0;
      for (const h of t.tableHeaders || []) {
        const cleanH = String(h || '').trim();
        if (cleanH && !seenH.has(cleanH)) {
          seenH.add(cleanH);
          allHeaders.push(cleanH);
        }
      }
    }
    const minX = Math.min(cap.minX, ...matched.map((t) => t.minX));
    const maxX = Math.max(cap.maxX, ...matched.map((t) => t.maxX));
    const minY = Math.min(cap.minY, ...matched.map((t) => t.minY));
    const maxY = Math.max(cap.maxY, ...matched.map((t) => t.maxY));

    // Absorb short sub-table header lines like `(a) YouTube-VOS (b) DAVIS 2017` sitting strictly between caption and matched tables
    const subLabels: string[] = [];
    if (matched.length > 0) {
      for (const p of paras) {
        if (p.id === cap.id || p.type !== 'body' || p.chartMeta || !isSubTableLabel(p)) continue;
        const xOv = Math.min(p.maxX, maxX + 12) - Math.max(p.minX, minX - 12);
        if (xOv > 12 && p.minY >= minY - 4 && p.maxY <= maxY + 4) {
          subLabels.push(p.cleanText.trim());
          p.chartMeta = {
            kind: 'table',
            label: tc.label,
            captionText: cap.cleanText,
            absorbedIntoParaId: cap.id,
          };
        }
      }
    }

    const meta: ChartMeta = {
      kind: 'table',
      label: tc.label,
      captionText: subLabels.length > 0 ? `${cap.cleanText}\n${subLabels.join(' | ')}` : cap.cleanText,
      absorbedTableIds: matched.map((t) => t.id),
      tableMarkdown: mdParts.join('\n\n'),
      tableHeaders: allHeaders,
      tableRowCount: totalRows,
      cropRect: toTopDown(minX, maxX, minY, maxY, 8),
    };
    cap.chartMeta = meta;
  }

  // 3. Enrich every Figure/Chart Caption with internal `figure-label`s + bitmap/vector visual region `cropRect`
  const figLabelsAll = paras.filter((p) => p.type === 'figure-label');
  const pageImages = Array.isArray(vectors?.images) ? vectors.images : [];
  const pageRects = (Array.isArray(vectors?.rects) ? vectors.rects : []).filter(
    (r) => r.w < pageW * 0.95 && r.h < pageH * 0.88 && r.w >= 14 && r.h >= 12
  );
  const pageLinesH = (Array.isArray(vectors?.hLines) ? vectors.hLines : []).filter(
    (ln) => ln.x2 - ln.x1 >= 18 && ln.y > bodyFontSize * 4.5 && ln.y < pageH - bodyFontSize * 4.2
  );
  const pageLinesV = (Array.isArray(vectors?.vLines) ? vectors.vLines : []).filter(
    (ln) => ln.y2 - ln.y1 >= 18 && ln.y1 > bodyFontSize * 4.2 && ln.y2 < pageH - bodyFontSize * 4.0
  );

  for (const fc of figureCaptions) {
    const cap = fc.para;
    const capW = cap.maxX - cap.minX;
    const isWide = capW >= pageW * 0.50 || Boolean(cap.section && cap.section.endsWith('_full'));
    const bandX1 = isWide ? Math.min(cap.minX, 36) : Math.max(0, cap.minX - 28);
    const bandX2 = isWide ? Math.max(cap.maxX, pageW - 36) : Math.min(pageW, cap.maxX + 28);

    // Enclosing vector frames directly above the caption (e.g. side-by-side code/prompt boxes)
    const figureFramesAbove = pageRects.filter(
      (r) =>
        r.w >= 55 &&
        r.h >= 36 &&
        r.x >= bandX1 - 24 &&
        r.x + r.w <= bandX2 + 24 &&
        r.y >= cap.maxY - 10 &&
        r.y + r.h <= Math.min(pageH - 20, cap.maxY + 540)
    );
    const isInsideFigureFrame = (p: AcademicParagraph<TSpan>): boolean => {
      const cx = (p.minX + p.maxX) / 2;
      const cy = (p.minY + p.maxY) / 2;
      return figureFramesAbove.some(
        (r) => cx >= r.x - 4 && cx <= r.x + r.w + 4 && cy >= r.y - 4 && cy <= r.y + r.h + 4
      );
    };

    // Ceiling above the figure caption: stop at the nearest obstructing prose/heading/title/caption/table/formula above
    let ceilY = Math.min(pageH - 28, cap.maxY + 540);
    for (const other of paras) {
      if (
        other.id === cap.id ||
        other.type === 'figure-label' ||
        other.type === 'noise' ||
        other.type === 'footnote' ||
        (other.type === 'metadata' && other.minY < pageH * 0.72) ||
        (other.type === 'body' && isSubTableLabel(other)) ||
        (other.type !== 'caption' && isInsideFigureFrame(other))
      ) {
        continue;
      }
      if (other.minY <= cap.maxY + 2) continue;
      const xOv = Math.min(other.maxX, bandX2) - Math.max(other.minX, bandX1);
      if (xOv <= Math.max(16, (bandX2 - bandX1) * 0.12)) continue;
      if (other.minY < ceilY) ceilY = other.minY;
    }

    const collectInBand = (lowY: number, highY: number) => {
      const matchedLabels = figLabelsAll
        .filter((fl) => {
          const xOv = Math.min(fl.maxX, bandX2 + 12) - Math.max(fl.minX, bandX1 - 12);
          return xOv > 4 && fl.minY >= lowY - 6 && fl.maxY <= highY + 8;
        })
        .sort((a, b) => b.maxY - a.maxY || a.minX - b.minX);

      const matchedImages = pageImages.filter((im) => {
        const xOv = Math.min(im.x + im.w, bandX2 + 14) - Math.max(im.x, bandX1 - 14);
        return xOv > 8 && im.y >= lowY - 12 && im.y + im.h <= highY + 12;
      });

      const matchedRects = pageRects.filter((r) => {
        const xOv = Math.min(r.x + r.w, bandX2 + 10) - Math.max(r.x, bandX1 - 10);
        // Reject invisible clip/form boxes extending far outside [lowY, highY] or bleeding past page margin
        const withinBandX = r.x >= bandX1 - 24 && r.x + r.w <= bandX2 + 24;
        return xOv > 8 && withinBandX && r.y >= lowY - 10 && r.y + r.h <= highY + 10;
      });

      const matchedH = pageLinesH.filter(
        (ln) =>
          ln.x1 >= bandX1 - 20 &&
          ln.x2 <= bandX2 + 20 &&
          Math.min(ln.x2, bandX2 + 8) - Math.max(ln.x1, bandX1 - 8) > 12 &&
          ln.y >= lowY &&
          ln.y <= highY
      );
      const matchedV = pageLinesV.filter(
        (ln) => ln.x >= bandX1 - 12 && ln.x <= bandX2 + 12 && ln.y1 >= lowY - 8 && ln.y2 <= highY + 8
      );

      return { matchedLabels, matchedImages, matchedRects, matchedH, matchedV };
    };

    let region = collectInBand(cap.maxY - 4, ceilY);
    const hasVisualAbove =
      region.matchedLabels.length > 0 ||
      region.matchedImages.length > 0 ||
      region.matchedRects.length > 0 ||
      region.matchedH.length + region.matchedV.length >= 2;

    // Fallback: if nothing visual above the caption, check directly below (rare caption-above-figure layout)
    if (!hasVisualAbove) {
      let floorY = Math.max(32, cap.minY - 380);
      for (const other of paras) {
        if (other.id === cap.id || other.type === 'figure-label' || other.type === 'noise' || other.type === 'footnote') {
          continue;
        }
        if (other.maxY >= cap.minY - 2) continue;
        const xOv = Math.min(other.maxX, bandX2) - Math.max(other.minX, bandX1);
        if (xOv <= Math.max(16, (bandX2 - bandX1) * 0.12)) continue;
        if (other.maxY > floorY) floorY = other.maxY;
      }
      const below = collectInBand(floorY, cap.minY + 4);
      if (below.matchedImages.length > 0 || below.matchedLabels.length > 0 || below.matchedRects.length > 0) {
        region = below;
      }
    }

    let minX = cap.minX;
    let maxX = cap.maxX;
    let minY = cap.minY;
    let maxY = cap.maxY;

    for (const fl of region.matchedLabels) {
      minX = Math.min(minX, fl.minX);
      maxX = Math.max(maxX, fl.maxX);
      minY = Math.min(minY, fl.minY);
      maxY = Math.max(maxY, fl.maxY);
    }
    for (const im of region.matchedImages) {
      minX = Math.min(minX, im.x);
      maxX = Math.max(maxX, im.x + im.w);
      minY = Math.min(minY, im.y);
      maxY = Math.max(maxY, im.y + im.h);
    }
    for (const r of region.matchedRects) {
      minX = Math.min(minX, r.x);
      maxX = Math.max(maxX, r.x + r.w);
      minY = Math.min(minY, r.y);
      maxY = Math.max(maxY, r.y + r.h);
    }
    for (const ln of region.matchedH) {
      minX = Math.min(minX, ln.x1);
      maxX = Math.max(maxX, ln.x2);
      minY = Math.min(minY, ln.y);
      maxY = Math.max(maxY, ln.y);
    }
    for (const ln of region.matchedV) {
      minX = Math.min(minX, ln.x);
      maxX = Math.max(maxX, ln.x);
      minY = Math.min(minY, ln.y1);
      maxY = Math.max(maxY, ln.y2);
    }

    // Deduplicate extracted figure-label texts in top-down reading order
    const dedupLabels: string[] = [];
    const seenLab = new Set<string>();
    for (const fl of region.matchedLabels) {
      const txt = String(fl.cleanText || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length < 2) continue;
      // Skip pure garbage control/punctuation strings
      if (!/[\p{L}\p{N}]/u.test(txt)) continue;
      if (!seenLab.has(txt)) {
        seenLab.add(txt);
        dedupLabels.push(txt);
        if (dedupLabels.length >= 60) break;
      }
    }

    // Absorb stray short diagram labels or framed figure paragraphs sitting strictly inside the figure visual span
    if (maxY > cap.maxY + 24) {
      for (const other of paras) {
        if (other.id === cap.id || other.chartMeta) continue;
        if (
          (other.type === 'metadata' && other.minY < pageH * 0.72 && !/@|University|Institute|Research|Lab|Department/i.test(other.cleanText)) ||
          (other.type === 'body' && isSubTableLabel(other)) ||
          (other.type !== 'caption' && isInsideFigureFrame(other))
        ) {
          const xOv = Math.min(other.maxX, maxX + 12) - Math.max(other.minX, minX - 12);
          if (xOv > 8 && other.minY >= cap.maxY - 4 && other.maxY <= maxY + 4) {
            const txt = String(other.cleanText || '').replace(/\s+/g, ' ').trim();
            if (txt && !seenLab.has(txt)) {
              seenLab.add(txt);
              dedupLabels.push(txt);
            }
            other.chartMeta = {
              kind: 'figure',
              label: fc.label,
              captionText: cap.cleanText,
              absorbedIntoParaId: cap.id,
            };
          }
        }
      }
    }

    cap.chartMeta = {
      kind: 'figure',
      label: fc.label,
      captionText: cap.cleanText,
      figureLabels: dedupLabels,
      cropRect: toTopDown(minX, maxX, minY, maxY, 8),
    };
  }
}
