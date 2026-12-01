/**
 * PDF Vector Graphics Extractor & Classifier (`src/core/layout/vectorGraphics.ts`)
 *
 * 1. Extracts horizontal lines down to `2.2pt` width (capturing `\frac{1}{2}`, `\sqrt{x}`,
 *    wide fraction bars, radical overbars, footnote rules, algorithm rules, and table rules).
 * 2. Eliminates the catastrophic full-page `tableRegions` wipeout bug (`AOT.pdf` p2-p5, `cycle.pdf` p6)
 *    by clustering ONLY aligned rules with bounded vertical spacing AND verifying tabular text geometry
 *    so prose paragraphs and display equations are NEVER deleted.
 */

import {
  ClassifiedPageVectors,
  DecodedGlyphItem,
  RawPageGraphics,
  TableRegionBox,
  VectorHLine,
  VectorRect,
  VectorVLine,
} from '../types';

export interface PdfJsOpsTable {
  save: number;
  restore: number;
  transform: number;
  moveTo: number;
  lineTo: number;
  rectangle: number;
  constructPath: number;
  curveTo?: number;
  closePath?: number;
  paintImageXObject?: number;
  paintInlineImageXObject?: number;
  paintImageMaskXObject?: number;
  paintImageXObjectRepeat?: number;
  paintFormXObjectBegin?: number;
  paintFormXObjectEnd?: number;
}

export interface PdfOperatorListLike {
  fnArray: number[];
  argsArray: unknown[][];
}

function mulMatrix(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyPt(m: number[], x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/**
 * Extract raw vector lines and rectangles from a PDF.js `getOperatorList()` result.
 * Captures horizontal segments down to `2.2pt` so short fraction/radical bars are preserved.
 */
export function extractRawPageVectors(
  opList: PdfOperatorListLike | null | undefined,
  ops: PdfJsOpsTable | null | undefined,
  pageW: number,
  pageH: number
): RawPageGraphics {
  if (!opList || !Array.isArray(opList.fnArray) || !ops) {
    return { hLines: [], vLines: [], rects: [], images: [] };
  }

  const hLines: VectorHLine[] = [];
  const vLines: VectorVLine[] = [];
  const rects: VectorRect[] = [];
  const images: VectorRect[] = [];

  const addSeg = (x1: number, y1: number, x2: number, y2: number) => {
    const dx = Math.abs(x2 - x1);
    const dy = Math.abs(y2 - y1);
    if (dy <= 1.2 && dx >= 2.2) {
      hLines.push({
        x1: Math.min(x1, x2),
        x2: Math.max(x1, x2),
        y: (y1 + y2) / 2,
        thickness: Math.max(0.4, dy),
      });
    } else if (dx <= 1.2 && dy >= 4.0) {
      vLines.push({
        x: (x1 + x2) / 2,
        y1: Math.min(y1, y2),
        y2: Math.max(y1, y2),
        thickness: Math.max(0.4, dx),
      });
    }
  };

  const addRect = (x: number, y: number, w: number, h: number) => {
    if (!(w > 0) || !(h > 0)) return;
    // Many TeX engines (`pdftex` / `dvips` / `xelatex`) draw `\frac` & `\sqrt` bars as filled thin rectangles!
    if (h <= 2.6 && w >= 2.2) {
      hLines.push({ x1: x, x2: x + w, y: y + h / 2, thickness: h });
    } else if (w <= 2.6 && h >= 4.0) {
      vLines.push({ x: x + w / 2, y1: y, y2: y + h, thickness: w });
    } else if (w >= 14 && h >= 12) {
      rects.push({ x, y, w, h });
    }
  };

  let ctm = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  let last: [number, number] | null = null;

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];
    if (fn === ops.save) {
      stack.push(ctm.slice());
    } else if (fn === ops.restore) {
      ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    } else if (fn === ops.transform && Array.isArray(args) && args.length >= 6) {
      ctm = mulMatrix(ctm, args.map(Number));
    } else if (fn === ops.moveTo && Array.isArray(args)) {
      last = applyPt(ctm, Number(args[0]) || 0, Number(args[1]) || 0);
    } else if (fn === ops.lineTo && Array.isArray(args)) {
      const p = applyPt(ctm, Number(args[0]) || 0, Number(args[1]) || 0);
      if (last) addSeg(last[0], last[1], p[0], p[1]);
      last = p;
    } else if (fn === ops.rectangle && Array.isArray(args)) {
      const rx = Number(args[0]) || 0;
      const ry = Number(args[1]) || 0;
      const rw = Number(args[2]) || 0;
      const rh = Number(args[3]) || 0;
      const p = applyPt(ctm, rx, ry);
      const q = applyPt(ctm, rx + rw, ry + rh);
      addRect(Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]));
      last = null;
    } else if (ops.paintFormXObjectBegin !== undefined && fn === ops.paintFormXObjectBegin) {
      stack.push(ctm.slice());
      if (Array.isArray(args) && Array.isArray(args[0]) && (args[0] as unknown[]).length >= 6) {
        ctm = mulMatrix(ctm, (args[0] as unknown[]).map(Number));
      }
      last = null;
    } else if (ops.paintFormXObjectEnd !== undefined && fn === ops.paintFormXObjectEnd) {
      ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      last = null;
    } else if (
      (ops.paintImageXObject !== undefined && fn === ops.paintImageXObject) ||
      (ops.paintInlineImageXObject !== undefined && fn === ops.paintInlineImageXObject) ||
      (ops.paintImageMaskXObject !== undefined && fn === ops.paintImageMaskXObject)
    ) {
      const p0 = applyPt(ctm, 0, 0);
      const p1 = applyPt(ctm, 1, 0);
      const p2 = applyPt(ctm, 0, 1);
      const p3 = applyPt(ctm, 1, 1);
      const ix1 = Math.min(p0[0], p1[0], p2[0], p3[0]);
      const ix2 = Math.max(p0[0], p1[0], p2[0], p3[0]);
      const iy1 = Math.min(p0[1], p1[1], p2[1], p3[1]);
      const iy2 = Math.max(p0[1], p1[1], p2[1], p3[1]);
      const iw = ix2 - ix1;
      const ih = iy2 - iy1;
      // Ignore tiny 1-15pt inline bullet icons or full-page scan background (>96% page area)
      if (iw >= 16 && ih >= 16 && !(iw >= pageW * 0.96 && ih >= pageH * 0.96)) {
        images.push({ x: ix1, y: iy1, w: iw, h: ih });
      }
      last = null;
    } else if (fn === ops.constructPath && Array.isArray(args) && args[0] && args[1]) {
      const subOps = args[0] as ArrayLike<number>;
      const coords = args[1] as ArrayLike<number>;
      let k = 0;
      last = null;
      for (let j = 0; j < subOps.length; j++) {
        const op = subOps[j];
        if (op === ops.moveTo) {
          last = applyPt(ctm, Number(coords[k++]) || 0, Number(coords[k++]) || 0);
        } else if (op === ops.lineTo) {
          const p = applyPt(ctm, Number(coords[k++]) || 0, Number(coords[k++]) || 0);
          if (last) addSeg(last[0], last[1], p[0], p[1]);
          last = p;
        } else if (op === ops.rectangle) {
          const rx = Number(coords[k++]) || 0;
          const ry = Number(coords[k++]) || 0;
          const rw = Number(coords[k++]) || 0;
          const rh = Number(coords[k++]) || 0;
          const p = applyPt(ctm, rx, ry);
          const q = applyPt(ctm, rx + rw, ry + rh);
          addRect(Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]));
          last = null;
        } else if (ops.curveTo !== undefined && op === ops.curveTo) {
          k += 6;
          last = null;
        } else if (ops.closePath !== undefined && op === ops.closePath) {
          last = null;
        }
      }
    }
  }

  const inPage = (x: number, y: number) => x >= -8 && x <= pageW + 8 && y >= -8 && y <= pageH + 8;

  // Deduplicate within 0.5pt precision so short adjacent math bars are never collided
  const seenH = new Set<string>();
  const dedupH: VectorHLine[] = [];
  hLines.sort((a, b) => b.y - a.y || a.x1 - b.x1);
  for (const h of hLines) {
    if (!inPage(h.x1, h.y) || !inPage(h.x2, h.y)) continue;
    const key = `${Math.round(h.y * 2)}:${Math.round(h.x1 * 2)}:${Math.round(h.x2 * 2)}`;
    if (!seenH.has(key)) {
      seenH.add(key);
      dedupH.push(h);
    }
    if (dedupH.length >= 2500) break;
  }

  const seenV = new Set<string>();
  const dedupV: VectorVLine[] = [];
  vLines.sort((a, b) => a.x - b.x || b.y2 - a.y2);
  for (const v of vLines) {
    if (!inPage(v.x, v.y1) || !inPage(v.x, v.y2)) continue;
    const key = `${Math.round(v.x * 2)}:${Math.round(v.y1 * 2)}:${Math.round(v.y2 * 2)}`;
    if (!seenV.has(key)) {
      seenV.add(key);
      dedupV.push(v);
    }
    if (dedupV.length >= 1800) break;
  }

  const dedupImgs: VectorRect[] = [];
  const seenImg = new Set<string>();
  for (const im of images) {
    if (!inPage(im.x, im.y) && !inPage(im.x + im.w, im.y + im.h)) continue;
    const key = `${Math.round(im.x)}:${Math.round(im.y)}:${Math.round(im.w)}:${Math.round(im.h)}`;
    if (!seenImg.has(key)) {
      seenImg.add(key);
      dedupImgs.push(im);
    }
    if (dedupImgs.length >= 240) break;
  }

  return {
    hLines: dedupH,
    vLines: dedupV,
    rects: rects.slice(0, 600),
    images: dedupImgs,
  };
}

/**
 * Detect conference/journal running header lines (`Published as a conference paper at ICLR 2025`,
 * `Preprint`, `Proceedings of...`, `arXiv:...`) so top header rules and text are never absorbed into tables.
 */
export function isRunningHeaderText(text: string): boolean {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 140) return false;
  return (
    /^(?:Published\s+as\s+a\s+conference\s+paper|Under\s+review\s+as\s+a\s+conference\s+paper|Submitted\s+to|Accepted\s+(?:at|to|by)|Preprint\b|Proceedings\s+of\s+the\b|IEEE(?:\s*\/\s*ACM)?\s+Transactions\s+on\b|Transactions\s+on\b|Journal\s+of\b|arXiv:\s*\d{4}\.\d+)/i.test(
      t
    ) ||
    /^(?:CVPR|ICCV|ECCV|NeurIPS|ICML|ICLR|AAAI|ACL|EMNLP|NAACL|SIGGRAPH|SIGIR|KDD|WWW|IJCAI)\b.*\b(?:19|20)\d{2}\b/i.test(
      t
    )
  );
}

export interface CaptionContext {
  hasFigureCaptionBelow: boolean;
  hasTableCaptionAdjacent: boolean;
}

const CAPTION_INLINE_REF_RE =
  /^(?:Fig(?:ure)?s?\.?\s*\d+|Tab(?:le)?s?\.?\s*[IVX\d]+)\s+(?:shows?|compares?|illustrates?|presents?|lists?|reports?|summarizes?|demonstrates?|depicts?|visualizes?|gives?|provides?|contains?|is|are|was|were|can|also|and|in|on|with|to|for|we|has|have)\b/;

/**
 * Inspect nearby `Figure N:` / `Table N:` caption lines around a candidate region `box`.
 */
export function inspectCaptionContext(
  box: TableRegionBox,
  glyphs: DecodedGlyphItem[],
  bodyFontSize: number
): CaptionContext {
  const yTol = Math.max(2.5, bodyFontSize * 0.32);
  const aboveLim = Math.max(85, bodyFontSize * 8.5);
  const belowLim = Math.max(80, bodyFontSize * 7.5);
  const nearby = glyphs.filter(
    (g) => g.text.trim() && g.y >= box.minY - belowLim && g.y <= box.maxY + aboveLim
  );
  const rows: Array<{ y: number; x1: number; x2: number; items: DecodedGlyphItem[] }> = [];
  for (const g of nearby) {
    let r = rows.find((row) => Math.abs(row.y - g.y) <= yTol);
    if (!r) {
      r = { y: g.y, x1: g.x, x2: g.right, items: [] };
      rows.push(r);
    }
    r.items.push(g);
    r.x1 = Math.min(r.x1, g.x);
    r.x2 = Math.max(r.x2, g.right);
  }

  const annotated = rows
    .map((r) => {
      r.items.sort((a, b) => a.x - b.x);
      let txt = '';
      for (let i = 0; i < r.items.length; i++) {
        if (i > 0 && r.items[i].x - r.items[i - 1].right > bodyFontSize * 0.12 && !/\s$/.test(txt)) {
          txt += ' ';
        }
        txt += r.items[i].text;
      }
      const clean = txt.replace(/\s+/g, ' ').trim();
      const overlapsBoxX = Math.min(r.x2, box.x2 + 16) > Math.max(r.x1, box.x1 - 16);
      const isTableCap =
        /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Tab(?:le)?s?\.?\s*[A-Za-z]?[IVX\d]+(?:\.\d+)?|表\s*[A-Za-z]?\d+(?:\.\d+)?)\b[\s.:：—–\-]/i.test(clean) && !CAPTION_INLINE_REF_RE.test(clean);
      const isFigCap =
        /^(?:(?:Extended\s+Data|Supplement(?:ary|al)?|SI)\s+)?(?:Fig(?:ure)?s?\.?\s*[A-Za-z]?\d+(?:\.\d+)?|Chart\s*[A-Za-z]?\d+|Scheme\s*[A-Za-z]?\d+|Diagram\s*[A-Za-z]?\d+|图\s*[A-Za-z]?\d+(?:\.\d+)?)\b[\s.:：—–\-]/i.test(clean) && !CAPTION_INLINE_REF_RE.test(clean);
      const words = (clean.match(/[A-Za-z]{2,}/g) || []).length;
      const isProse = words >= 8 && !isTableCap && !isFigCap && r.x2 - r.x1 > (box.x2 - box.x1) * 0.45;
      return { y: r.y, overlapsBoxX, isTableCap, isFigCap, isProse };
    })
    .sort((a, b) => b.y - a.y);

  let hasTableCaptionAdjacent = false;
  let hasFigureCaptionBelow = false;

  for (const r of annotated) {
    if (!r.overlapsBoxX) continue;
    if (r.isTableCap && ((r.y >= box.maxY - 4 && r.y - box.maxY <= aboveLim) || (r.y <= box.minY + 4 && box.minY - r.y <= belowLim))) {
      hasTableCaptionAdjacent = true;
    }
    if (r.isFigCap && r.y <= box.minY + 6 && box.minY - r.y <= belowLim) {
      const proseBetween = annotated.filter(
        (mid) => mid.overlapsBoxX && mid.y < box.minY - 2 && mid.y > r.y + 2 && mid.isProse
      ).length;
      if (proseBetween < 2) {
        hasFigureCaptionBelow = true;
      }
    }
  }

  return { hasFigureCaptionBelow, hasTableCaptionAdjacent };
}

/**
 * Verify whether a cluster of aligned horizontal rules actually bounds a tabular data region
 * (vs architecture diagram boxes or rules spanning over normal body prose / display formulas).
 */
function isGenuineTableRegion(
  box: TableRegionBox,
  glyphs: DecodedGlyphItem[],
  bodyFontSize: number,
  pageW: number,
  pageH: number,
  vLines: VectorVLine[] = [],
  rects: VectorRect[] = [],
  images: VectorRect[] = []
): boolean {
  const height = box.maxY - box.minY;
  const maxTableH = Math.max(520, pageH * 0.90);
  if (height < bodyFontSize * 2.5 || height > maxTableH) return false;

  const captionCtx = inspectCaptionContext(box, glyphs, bodyFontSize);
  // A box sitting immediately above a `Figure N:` caption without an adjacent `Table N:` caption is a Figure!
  if (captionCtx.hasFigureCaptionBelow && !captionCtx.hasTableCaptionAdjacent) {
    return false;
  }

  // A candidate region without an adjacent Table caption that overlaps substantial embedded bitmap figures is a Figure/Chart, not a Table!
  if (!captionCtx.hasTableCaptionAdjacent && images.length > 0) {
    const boxArea = Math.max(1, (box.x2 - box.x1) * height);
    let overlapArea = 0;
    let overlappingImgs = 0;
    for (const im of images) {
      const ox = Math.min(box.x2, im.x + im.w) - Math.max(box.x1, im.x);
      const oy = Math.min(box.maxY, im.y + im.h) - Math.max(box.minY, im.y);
      if (ox > 8 && oy > 8) {
        overlapArea += ox * oy;
        overlappingImgs++;
      }
    }
    if (overlappingImgs >= 2 || overlapArea / boxArea >= 0.14) {
      return false;
    }
  }

  const rawInside = glyphs.filter((g) => {
    if (!g.text.trim() || g.isDelimiterExt) return false;
    const cx = g.x + g.w / 2;
    return cx >= box.x1 - 4 && cx <= box.x2 + 4 && g.y >= box.minY - 4 && g.y <= box.maxY + 4;
  });

  // Group into baseline rows first so running-header text near page top can be excluded cleanly
  const topHeaderFloor = pageH - Math.max(92, bodyFontSize * 9.0);
  const candidateRows: Array<{ y: number; items: DecodedGlyphItem[] }> = [];
  for (const g of rawInside) {
    let row = candidateRows.find((r) => Math.abs(r.y - g.y) <= Math.max(2.5, bodyFontSize * 0.32));
    if (!row) {
      row = { y: g.y, items: [] };
      candidateRows.push(row);
    }
    row.items.push(g);
  }
  const rows = candidateRows.filter((r) => {
    if (r.y <= topHeaderFloor) return true;
    const rowStr = r.items
      .slice()
      .sort((a, b) => a.x - b.x)
      .map((it) => it.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    return !isRunningHeaderText(rowStr);
  });

  const insideCount = rows.reduce((s, r) => s + r.items.length, 0);
  if (insideCount < 4 || rows.length < 2) return false;

  const insideVLines = vLines.filter(
    (v) => v.x >= box.x1 - 4 && v.x <= box.x2 + 4 && v.y2 - v.y1 >= Math.min(height * 0.45, bodyFontSize * 2.5)
      && v.y1 <= box.maxY + 4 && v.y2 >= box.minY - 4
  );
  const boxW = box.x2 - box.x1;
  const isSingleColBox = boxW < pageW * 0.55;

  const smallNodeRects = rects.filter((r) => {
    const rcx = r.x + r.w / 2;
    const rcy = r.y + r.h / 2;
    return (
      rcx >= box.x1 - 4 &&
      rcx <= box.x2 + 4 &&
      rcy >= box.minY - 4 &&
      rcy <= box.maxY + 4 &&
      r.w < boxW * 0.45 &&
      r.h < height * 0.45 &&
      r.h >= bodyFontSize * 0.8
    );
  }).length;

  let tabularRows = 0;
  let continuousProseRows = 0;
  let totalNumbers = 0;
  let multiColGap2Rows = 0;
  const colGapThreshold = Math.max(10, bodyFontSize * 1.15);

  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x);
    let largeGaps = 0;
    let rowText = '';
    for (let i = 0; i < r.items.length; i++) {
      rowText += ' ' + r.items[i].text;
      if (i > 0) {
        const gap = r.items[i].x - r.items[i - 1].right;
        if (gap >= colGapThreshold) largeGaps++;
      }
    }
    const cleanRow = rowText.trim();
    // Equation numbered lines `(1)` inside region -> NOT a table! Never wipe out equations!
    if (/\(\s*\d{1,3}[a-z]?\s*\)\s*$/.test(cleanRow) && /[=+\-−∑∏∫≤≥≈∈]/.test(cleanRow)) {
      return false;
    }
    // Multi-subfigure row inside diagram (`(a) SAM-based OOD (b) Prior-based WOOD`) -> Figure, not Table!
    const subfigMatches = cleanRow.match(/\(\s*[a-f]\s*\)\s+[A-Z]/g) || [];
    if (!captionCtx.hasTableCaptionAdjacent && subfigMatches.length >= 2) {
      return false;
    }

    const words = (cleanRow.match(/[A-Za-z]{2,}/g) || []).length;
    const numbers = (cleanRow.match(/\b\d+(?:\.\d+)?%?\b/g) || []).length;
    totalNumbers += numbers;
    if (largeGaps >= 2) multiColGap2Rows++;
    const rowSpanW = r.items[r.items.length - 1].right - r.items[0].x;

    // Recognize both numeric tables and survey/comparison prose-cell tables (2+ columns)
    if (
      largeGaps >= 2 ||
      (largeGaps >= 1 && numbers >= 1) ||
      numbers >= 3 ||
      (largeGaps >= 1 && (isSingleColBox || insideVLines.length >= 1 || words <= 10))
    ) {
      tabularRows++;
    } else if (words >= 9 && largeGaps === 0 && rowSpanW > boxW * 0.65) {
      continuousProseRows++;
    }
  }

  // Flowchart / architecture diagrams contain >= 4 small node boxes and sparse/zero numbers
  if (!captionCtx.hasTableCaptionAdjacent && smallNodeRects >= 4 && totalNumbers < rows.length * 0.4) {
    return false;
  }

  // Wide multi-row zero-number region without a Table caption needs vertical column guides or >=3-col alignment
  const hasSpanningVLines = insideVLines.some((v) => v.y2 - v.y1 >= height * 0.55);
  if (
    !captionCtx.hasTableCaptionAdjacent &&
    totalNumbers === 0 &&
    rows.length >= 6 &&
    !isSingleColBox &&
    !hasSpanningVLines &&
    multiColGap2Rows < Math.ceil(rows.length * 0.45)
  ) {
    return false;
  }

  // If continuous prose lines dominate or >= 3 prose lines exist without vertical column guides, NOT a table
  if (insideVLines.length === 0 && (continuousProseRows >= 3 || continuousProseRows > tabularRows)) {
    return false;
  }
  return tabularRows >= Math.max(2, Math.floor(rows.length * 0.35));
}

function rowHasContinuousProseBetween(
  glyphs: DecodedGlyphItem[],
  x1: number,
  x2: number,
  lowY: number,
  highY: number,
  bodyFontSize: number
): boolean {
  const between = glyphs.filter(
    (g) => g.text.trim() && g.y > lowY + 3 && g.y < highY - 3 && g.x >= x1 - 12 && g.right <= x2 + 12
  );
  if (between.length === 0) return false;
  const rows: Array<{ y: number; items: DecodedGlyphItem[] }> = [];
  for (const g of between) {
    let r = rows.find((row) => Math.abs(row.y - g.y) <= Math.max(2.5, bodyFontSize * 0.32));
    if (!r) {
      r = { y: g.y, items: [] };
      rows.push(r);
    }
    r.items.push(g);
  }
  let proseRows = 0;
  const gapThresh = Math.max(12, bodyFontSize * 1.4);
  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x);
    let largeGaps = 0;
    let text = '';
    for (let i = 0; i < r.items.length; i++) {
      text += ' ' + r.items[i].text;
      if (i > 0 && r.items[i].x - r.items[i - 1].right >= gapThresh) largeGaps++;
    }
    const cleanRowText = text.trim();
    if (/^(?:Tab(?:le)?s?\.?\s*[IVX\d]+|Fig(?:ure)?s?\.?\s*\d+|表\s*\d+|图\s*\d+)\b[\s.:：—–\-]/i.test(cleanRowText)) {
      return true;
    }
    const words = (cleanRowText.match(/[A-Za-z]{2,}/g) || []).length;
    const spanW = r.items[r.items.length - 1].right - r.items[0].x;
    if (largeGaps === 0 && words >= 7 && spanW > (x2 - x1) * 0.58) {
      proseRows++;
      if (proseRows >= 2) return true;
    }
  }
  return false;
}

/**
 * Classify raw page vector graphics into:
 * - `tableRegions`: verified ruled tables (safe to exclude from prose column clustering)
 * - `algoBoxes`: ruled algorithm blocks (`Algorithm 1 ...`)
 * - `footnoteRules`: bottom-left footnote separator rules
 * - `mathBars`: horizontal fraction bars (`\frac`) and radical overbars (`\sqrt`)
 */
export function classifyPageVectors(
  raw: RawPageGraphics | null | undefined,
  glyphs: DecodedGlyphItem[],
  pageW: number,
  pageH: number,
  bodyFontSize = 10
): ClassifiedPageVectors {
  const hLines = raw?.hLines || [];
  const vLines = raw?.vLines || [];
  const rects = raw?.rects || [];
  const images = raw?.images || [];

  if (hLines.length === 0 && rects.length === 0) {
    return {
      hLines: [],
      vLines,
      rects,
      images,
      mathBars: [],
      tableRegions: [],
      algoBoxes: [],
      footnoteRules: [],
    };
  }

  const usedLineIndices = new Set<number>();

  // 1. Footnote separator rules: bottom 34% of page, left-column or right-column aligned, width 28pt..200pt
  const footnoteRules: VectorHLine[] = [];
  hLines.forEach((ln, idx) => {
    const w = ln.x2 - ln.x1;
    const isLeftOrRightColRule = ln.x1 < pageW * 0.24 || Math.abs(ln.x1 - pageW * 0.5) <= pageW * 0.12;
    if (
      ln.y > bodyFontSize * 4.2 &&
      ln.y < pageH * 0.34 &&
      isLeftOrRightColRule &&
      w >= 28 &&
      w <= Math.min(200, pageW * 0.36)
    ) {
      // Check there isn't math immediately centered on this bar (fractions have items both closely above & below)
      const closeAbove = glyphs.some(
        (g) => g.x < ln.x2 && g.right > ln.x1 && g.bottom >= ln.y - 1.5 && g.bottom <= ln.y + bodyFontSize * 0.85
      );
      const closeBelow = glyphs.some(
        (g) => g.x < ln.x2 && g.right > ln.x1 && g.top <= ln.y + 1.5 && g.top >= ln.y - bodyFontSize * 0.85
      );
      if (!(closeAbove && closeBelow && w < 90)) {
        footnoteRules.push(ln);
        usedLineIndices.add(idx);
      }
    }
  });

  // 1b. Running header separator rules near top of page (e.g. ICLR/Preprint/Proceedings top rule)
  const headerTopFloor = pageH - Math.max(92, bodyFontSize * 9.0);
  const tightHeaderFloor = pageH - Math.max(76, bodyFontSize * 7.5);
  hLines.forEach((ln, idx) => {
    if (usedLineIndices.has(idx)) return;
    const w = ln.x2 - ln.x1;
    if (ln.y <= headerTopFloor || w < pageW * 0.45) return;
    const aboveGlyphs = glyphs.filter(
      (g) => g.text.trim() && g.y >= ln.y - 2 && g.y <= ln.y + bodyFontSize * 5.0 && g.x >= ln.x1 - 16 && g.right <= ln.x2 + 16
    );
    const aboveRows: Array<{ y: number; items: DecodedGlyphItem[] }> = [];
    for (const g of aboveGlyphs) {
      let row = aboveRows.find((r) => Math.abs(r.y - g.y) <= Math.max(2.5, bodyFontSize * 0.32));
      if (!row) {
        row = { y: g.y, items: [] };
        aboveRows.push(row);
      }
      row.items.push(g);
    }
    const rowTexts = aboveRows.map((r) =>
      r.items
        .slice()
        .sort((a, b) => a.x - b.x)
        .map((it) => it.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
    const hasTableCapAbove = rowTexts.some((txt) => /^(?:Tab(?:le)?s?\.?\s*[IVX\d]+|表\s*\d+)\b/i.test(txt));
    if (hasTableCapAbove) return;
    const hasHeaderAbove = aboveRows.some((r, rIdx) => r.y <= ln.y + bodyFontSize * 3.2 && isRunningHeaderText(rowTexts[rIdx]));
    if (hasHeaderAbove || ln.y > tightHeaderFloor) {
      usedLineIndices.add(idx);
    }
  });

  // 2. Cluster wide aligned horizontal rules into candidate Algorithm or Table boxes
  // Uses Math.min(pageW * 0.20, 118) to reliably catch single-column and multi-table ablation sub-tables (e.g. 150pt wide in CVPR/ICCV)
  const minTableRuleW = Math.min(pageW * 0.20, 118);
  const wideCandidates = hLines
    .map((ln, idx) => ({ ln, idx, w: ln.x2 - ln.x1 }))
    .filter(
      (c) =>
        !usedLineIndices.has(c.idx) &&
        c.ln.y > 28 &&
        c.ln.y < pageH - 28 &&
        c.w >= minTableRuleW
    )
    .sort((a, b) => b.ln.y - a.ln.y); // top-to-bottom in PDF y (high y -> low y)

  const clusters: Array<Array<{ ln: VectorHLine; idx: number }>> = [];
  for (const cand of wideCandidates) {
    let attached = false;
    for (const cl of clusters) {
      const last = cl[cl.length - 1];
      const sameSpan =
        Math.abs(cand.ln.x1 - last.ln.x1) <= 16 && Math.abs(cand.ln.x2 - last.ln.x2) <= 16;
      const gapY = last.ln.y - cand.ln.y;

      // Never merge separate vertically stacked sub-tables if a Table/Figure caption or prose sits between them
      const topClusterY = cl[0].ln.y;
      const hasCaptionBetween = glyphs.some(
        (g) =>
          g.y < topClusterY - 2 &&
          g.y > cand.ln.y - 2.5 &&
          g.x >= Math.min(last.ln.x1, cand.ln.x1) - 10 &&
          g.right <= Math.max(last.ln.x2, cand.ln.x2) + 10 &&
          /^(?:Tab(?:le)?s?\.?\s*[IVX\d]+|Fig(?:ure)?s?\.?\s*\d+|表\s*\d+|图\s*\d+)\b[\s.:：—–\-]/i.test(g.text.trim())
      );

      // Consecutive horizontal rules in a booktabs table can span up to ~85% pageH between midrule and bottomrule if no prose separates them
      const maxRuleGap = cl.length >= 2 ? Math.max(260, pageH * 0.85) : 160;
      if (sameSpan && gapY >= 0 && gapY <= maxRuleGap && !hasCaptionBetween) {
        if (gapY > 35 && rowHasContinuousProseBetween(glyphs, Math.min(last.ln.x1, cand.ln.x1), Math.max(last.ln.x2, cand.ln.x2), cand.ln.y, last.ln.y, bodyFontSize)) {
          continue;
        }
        cl.push({ ln: cand.ln, idx: cand.idx });
        attached = true;
        break;
      }
    }
    if (!attached) {
      clusters.push([{ ln: cand.ln, idx: cand.idx }]);
    }
  }

  const tableRegions: TableRegionBox[] = [];
  const algoBoxes: TableRegionBox[] = [];

  for (const cl of clusters) {
    // Deduplicate rules at virtually identical Y (e.g. double rules `\hline\hline`)
    const distinctY: VectorHLine[] = [];
    for (const item of cl) {
      if (!distinctY.some((d) => Math.abs(d.y - item.ln.y) <= 2.5)) {
        distinctY.push(item.ln);
      }
    }
    if (distinctY.length < 3) continue;

    const minY = Math.min(...cl.map((c) => c.ln.y));
    const maxY = Math.max(...cl.map((c) => c.ln.y));
    const x1 = Math.min(...cl.map((c) => c.ln.x1));
    const x2 = Math.max(...cl.map((c) => c.ln.x2));

    // Attach partial internal rules (`\cmidrule`) spanning inside this table's X-range
    const cmidIndices: number[] = [];
    const subRulesY = distinctY.map((d) => d.y);
    hLines.forEach((ln, idx) => {
      if (usedLineIndices.has(idx)) return;
      const w = ln.x2 - ln.x1;
      if (
        w >= Math.max(24, bodyFontSize * 2.5) &&
        ln.x1 >= x1 - 8 &&
        ln.x2 <= x2 + 8 &&
        ln.y > minY + 2 &&
        ln.y < maxY - 2
      ) {
        cmidIndices.push(idx);
        if (!subRulesY.some((ry) => Math.abs(ry - ln.y) <= 2.5)) {
          subRulesY.push(ln.y);
        }
      }
    });
    subRulesY.sort((a, b) => b - a);

    const box: TableRegionBox = {
      x1,
      x2,
      minY,
      maxY,
      ruleCount: distinctY.length,
      source: 'rules',
      subRulesY,
    };

    // Check if top band of this ruled box starts with `Algorithm N` / `Procedure N`
    const topBandText = glyphs
      .filter(
        (g) =>
          g.x >= box.x1 - 6 &&
          g.right <= box.x2 + 6 &&
          g.y <= box.maxY + 4 &&
          g.y >= box.maxY - bodyFontSize * 3.0
      )
      .sort((a, b) => b.y - a.y || a.x - b.x)
      .map((g) => g.text)
      .join(' ')
      .trim();

    if (/^(?:Algorithm|Procedure|Protocol)\s+\d+/i.test(topBandText)) {
      algoBoxes.push(box);
      cl.forEach((c) => usedLineIndices.add(c.idx));
      cmidIndices.forEach((i) => usedLineIndices.add(i));
      continue;
    }

    if (isGenuineTableRegion(box, glyphs, bodyFontSize, pageW, pageH, vLines, rects, images)) {
      tableRegions.push(box);
      cl.forEach((c) => usedLineIndices.add(c.idx));
      cmidIndices.forEach((i) => usedLineIndices.add(i));
    }
  }

  // 2b. Shaded/alternating-row `rects` tables (tables styled via background fills instead of booktabs hLines)
  const rectBands = rects
    .filter(
      (r) =>
        r.w >= minTableRuleW &&
        r.h >= bodyFontSize * 0.85 &&
        r.h <= bodyFontSize * 3.8 &&
        r.y > 28 &&
        r.y + r.h < pageH - 28
    )
    .sort((a, b) => (b.y + b.h) - (a.y + a.h));

  const rectClusters: VectorRect[][] = [];
  for (const rb of rectBands) {
    const insideExisting = tableRegions.some(
      (t) => rb.x + rb.w > t.x1 && rb.x < t.x2 && rb.y + rb.h > t.minY && rb.y < t.maxY
    ) || algoBoxes.some(
      (a) => rb.x + rb.w > a.x1 && rb.x < a.x2 && rb.y + rb.h > a.minY && rb.y < a.maxY
    );
    if (insideExisting) continue;
    let attached = false;
    for (const rc of rectClusters) {
      const prev = rc[rc.length - 1];
      const sameSpan = Math.abs(rb.x - prev.x) <= 20 && Math.abs((rb.x + rb.w) - (prev.x + prev.w)) <= 20;
      const gapY = prev.y - (rb.y + rb.h);
      if (sameSpan && gapY >= -2 && gapY <= bodyFontSize * 6.5) {
        rc.push(rb);
        attached = true;
        break;
      }
    }
    if (!attached) rectClusters.push([rb]);
  }
  for (const rc of rectClusters) {
    if (rc.length < 2) continue;
    const x1 = Math.min(...rc.map((r) => r.x));
    const x2 = Math.max(...rc.map((r) => r.x + r.w));
    const minY = Math.min(...rc.map((r) => r.y));
    const maxY = Math.max(...rc.map((r) => r.y + r.h));
    // Include one unshaded trailing row directly under alternating shaded rows if glyphs align with the table
    const rowStep = Math.max(bodyFontSize * 1.4, (maxY - minY) / Math.max(1, rc.length));
    const box: TableRegionBox = {
      x1,
      x2,
      minY: minY - rowStep * 1.2,
      maxY,
      ruleCount: rc.length,
      source: 'rects',
    };
    const overlapsExisting = tableRegions.some(
      (t) => Math.min(t.x2, box.x2) > Math.max(t.x1, box.x1) && Math.min(t.maxY, box.maxY) > Math.max(t.minY, box.minY)
    );
    if (!overlapsExisting && isGenuineTableRegion(box, glyphs, bodyFontSize, pageW, pageH, vLines, rects, images)) {
      tableRegions.push(box);
    }
  }

  // 3. Identify Math Fraction Bars & Radical Overbars!
  // A horizontal bar `2.2pt <= width <= 230pt` that is NOT part of a table/algo/footnote rule
  // AND has math/glyph content closely above (`\frac` numerator) and/or closely below (`\frac` denominator or `\sqrt` radicand).
  const mathBars: VectorHLine[] = [];
  hLines.forEach((ln, idx) => {
    if (usedLineIndices.has(idx)) return;
    const w = ln.x2 - ln.x1;
    if (w < 2.2 || w > Math.min(240, pageW * 0.46)) return;
    if ((ln.thickness ?? 0.6) > 2.4) return;
    if (ln.y < bodyFontSize * 4.5 || ln.y > pageH - bodyFontSize * 4.5) return;

    // Exclude bars inside verified table regions
    const inTable = tableRegions.some(
      (t) => ln.x1 >= t.x1 - 4 && ln.x2 <= t.x2 + 4 && ln.y >= t.minY - 4 && ln.y <= t.maxY + 4
    );
    if (inTable) return;

    // Exclude rectangle edges (e.g. diagram nodes where vertical lines meet both ends `[x1, x2]`)
    const hasLeftVert = vLines.some(
      (v) => Math.abs(v.x - ln.x1) <= 1.8 && ln.y >= v.y1 - 1.8 && ln.y <= v.y2 + 1.8 && v.y2 - v.y1 >= 8
    );
    const hasRightVert = vLines.some(
      (v) => Math.abs(v.x - ln.x2) <= 1.8 && ln.y >= v.y1 - 1.8 && ln.y <= v.y2 + 1.8 && v.y2 - v.y1 >= 8
    );
    if (hasLeftVert && hasRightVert) return;

    // Check nearby glyphs above or below within tight math vertical distance
    const maxSearchV = bodyFontSize * 1.9;
    let hasAbove = false;
    let hasBelow = false;
    let hasLeftRadical = false;

    for (const g of glyphs) {
      if (!g.text.trim() && !g.isRadicalSign) continue;
      if (g.isRadicalSign && Math.abs(g.right - ln.x1) <= bodyFontSize * 0.9 && Math.abs(g.top - ln.y) <= bodyFontSize * 1.2) {
        hasLeftRadical = true;
      }
      const xOverlap = Math.min(g.right, ln.x2 + 1.5) - Math.max(g.x, ln.x1 - 1.5);
      if (xOverlap <= 0) continue;
      // Numerator sits above bar: glyph baseline or bottom is >= ln.y - 1.5 and within maxSearchV
      if (g.y >= ln.y - 0.5 && g.y - ln.y <= maxSearchV) {
        hasAbove = true;
      }
      // Denominator or sqrt radicand sits below bar: glyph top/baseline is <= ln.y + 2.5 and within maxSearchV
      if (g.y < ln.y + 0.5 && ln.y - g.y <= maxSearchV * 1.15) {
        hasBelow = true;
      }
    }

    // Fraction bar has both numerator above AND denominator below; radical overbar has radical sign + radicand below
    if ((hasAbove && hasBelow) || (hasLeftRadical && hasBelow)) {
      mathBars.push(ln);
    }
  });

  return {
    hLines,
    vLines,
    rects,
    images,
    mathBars,
    tableRegions,
    algoBoxes,
    footnoteRules,
  };
}
