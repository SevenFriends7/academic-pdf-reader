/**
 * End-to-end verification suite for all improvements implemented in Batches 1-6.
 * Usage: node scratch/verify_fixes.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const esbuild = require('esbuild');
const katex = require('katex');

const ROOT = path.join(__dirname, '..');
const BUILD_DIR = path.join(ROOT, 'scratch', '.build');
fs.mkdirSync(BUILD_DIR, { recursive: true });

let pass = 0;
let fail = 0;
const failures = [];

function check(label, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ✅ ${label}${detail ? `  (${detail})` : ''}`);
  } else {
    fail++;
    failures.push(`${label}${detail ? ` (${detail})` : ''}`);
    console.log(`  ❌ ${label}${detail ? `  (${detail})` : ''}`);
  }
}

function compileTs(entryRel, outName) {
  const outfile = path.join(BUILD_DIR, outName);
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, entryRel)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile,
    external: ['vscode'],
    logLevel: 'error',
  });
  return outfile;
}

const origLoad = Module._load;
const vscodeStub = {
  workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
  window: {},
  Uri: {},
  ProgressLocation: { Notification: 15 },
};
function loadWithVscodeStub(cjsPath) {
  Module._load = function (request) {
    if (request === 'vscode') return vscodeStub;
    return origLoad.apply(this, arguments);
  };
  try {
    return require(cjsPath);
  } finally {
    Module._load = origLoad;
  }
}

const fontMod = require(compileTs('src/core/glyphs/fontDecoder.ts', 'verify_font.cjs'));
const vecMod = require(compileTs('src/core/layout/vectorGraphics.ts', 'verify_vec.cjs'));
const mathMod = require(compileTs('src/core/math/mathEngine2D.ts', 'verify_math.cjs'));
const layoutMod = require(compileTs('src/core/layout/academicLayoutEngine.ts', 'verify_layout.cjs'));
const translatorMod = loadWithVscodeStub(compileTs('src/translator.ts', 'verify_translator.cjs'));
const archiveMod = loadWithVscodeStub(compileTs('src/pageArchive.ts', 'verify_archive.cjs'));
const exportMod = loadWithVscodeStub(compileTs('src/pdfExport.ts', 'verify_export.cjs'));

function mkGlyph(text, x, y, fsSize = 9.5, extra = {}) {
  const w = extra.w ?? Math.max(4, text.length * fsSize * 0.5);
  return {
    index: extra.index ?? 0,
    spanOffset: extra.spanOffset ?? 0,
    rawStr: text,
    text,
    latex: extra.latex ?? text,
    fontKey: extra.fontKey ?? 'F1',
    realFontName: extra.realFontName ?? 'Times',
    fontRole: extra.fontRole ?? 'text',
    isItalic: extra.isItalic ?? false,
    isBold: extra.isBold ?? false,
    isRotated: false,
    isMathFont: extra.isMathFont ?? false,
    isMathToken: extra.isMathToken ?? false,
    isBigOp: false,
    isDelimiterExt: false,
    isTallDelim: false,
    isAccent: false,
    isRadicalSign: false,
    x,
    y,
    w,
    h: fsSize,
    fontSize: fsSize,
    top: y + fsSize * 0.8,
    bottom: y - fsSize * 0.2,
    right: x + w,
  };
}

// ---------------------------------------------------------------------------
// 1. Font Decoder (Batch 1)
// ---------------------------------------------------------------------------
console.log('\n[1] Batch 1 — Font Decoder & Page Prose Guard');
{
  const dPlain = fontMod.decodeGlyphString('hello+world', 'math-symbol', 'CMSY10', false, { skipOmsAsciiPunct: true });
  check('skipOmsAsciiPunct preserves ASCII + in OMS/text', dPlain.text === 'hello+world', dPlain.text);

  const pageItems = [
    {
      str: 'This normal prose sentence with bracket [a+b]',
      dir: 'ltr',
      transform: [10, 0, 0, 10, 72, 700],
      width: 220,
      height: 10,
      fontName: 'OMS_text_font',
    },
    {
      str: '= min x',
      dir: 'ltr',
      transform: [10, 0, 0, 10, 72, 680],
      width: 60,
      height: 10,
      fontName: 'Times-Roman',
    },
  ];
  const { glyphs } = fontMod.decodePageGlyphs(pageItems, k => k, 10);
  const textCombined = glyphs.map(g => g.text).join('');
  check('Page prose guard preserves [a+b] on proseRemapped font', textCombined.includes('[a+b]'), textCombined);
  const mathGlyphs = glyphs.filter(g => g.index === 1);
  check(
    'Glyphs carry monotonic spanOffset on split items',
    mathGlyphs.length === 3 && mathGlyphs[0].spanOffset === 0 && mathGlyphs[1].spanOffset === 2 && mathGlyphs[2].spanOffset === 5,
    JSON.stringify(mathGlyphs.map(g => ({ t: g.text, off: g.spanOffset })))
  );
}

// ---------------------------------------------------------------------------
// 2. Vector Graphics & Table Detection (Batch 2)
// ---------------------------------------------------------------------------
console.log('\n[2] Batch 2 — Vector Graphics, Tall/Rects Tables, cmidrule & Right Footnote Rule');
{
  const mkH = (y, x1 = 60, x2 = 540) => ({ x1, x2, y, thickness: 0.6 });
  // Tall table > 520pt (height = 600pt on 792pt page < 0.90 * 792 = 712.8pt)
  const tallLines = [mkH(680), mkH(650), mkH(80)];
  const tallGlyphs = [];
  for (let row = 0; row < 8; row++) {
    const y = 665 - row * 72;
    tallGlyphs.push(
      mkGlyph('ModelA', 70, y, 9, { index: row * 3 }),
      mkGlyph('84.2', 240, y, 9, { index: row * 3 + 1 }),
      mkGlyph('91.5', 400, y, 9, { index: row * 3 + 2 })
    );
  }
  const vecTall = vecMod.classifyPageVectors({ hLines: tallLines, vLines: [], rects: [] }, tallGlyphs, 612, 792, 9.5);
  check(
    'Tall booktabs table (600pt > old 520pt cap) detected',
    vecTall.tableRegions.length === 1 && vecTall.tableRegions[0].maxY - vecTall.tableRegions[0].minY >= 599,
    JSON.stringify(vecTall.tableRegions)
  );

  // Stacked tables separated by continuous prose -> 2 separate table boxes
  const stackedLines = [mkH(680), mkH(655), mkH(560), mkH(320), mkH(295), mkH(200)];
  const stackedGlyphs = [
    mkGlyph('Col1', 70, 668, 9),
    mkGlyph('12.3', 250, 668, 9),
    mkGlyph('Row1', 70, 600, 9),
    mkGlyph('99.1', 250, 600, 9),
    mkGlyph('This is a long continuous prose paragraph between the two tables explaining our experimental results in detail across multiple benchmarks.', 60, 440, 9.5, { w: 460 }),
    mkGlyph('Moreover we observe that the proposed method converges rapidly when trained with cosine annealing learning schedules.', 60, 420, 9.5, { w: 450 }),
    mkGlyph('ColA', 70, 308, 9),
    mkGlyph('45.6', 250, 308, 9),
    mkGlyph('RowA', 70, 240, 9),
    mkGlyph('78.9', 250, 240, 9),
  ];
  const vecStacked = vecMod.classifyPageVectors({ hLines: stackedLines, vLines: [], rects: [] }, stackedGlyphs, 612, 792, 9.5);
  check('Stacked tables separated by continuous prose stay split (2 boxes)', vecStacked.tableRegions.length === 2, `count=${vecStacked.tableRegions.length}`);

  // Alternating shaded rects -> source === 'rects'
  const shadedRects = [
    { x: 60, y: 500, w: 480, h: 16 },
    { x: 60, y: 468, w: 480, h: 16 },
    { x: 60, y: 436, w: 480, h: 16 },
  ];
  const rectGlyphs = [505, 488, 472, 456, 440].flatMap((y, r) => [
    mkGlyph(`Row${r}`, 75, y, 9, { index: r * 2 }),
    mkGlyph(`${(80 + r * 1.1).toFixed(1)}`, 260, y, 9, { index: r * 2 + 1 }),
  ]);
  const vecRects = vecMod.classifyPageVectors({ hLines: [], vLines: [], rects: shadedRects }, rectGlyphs, 612, 792, 9.5);
  check(
    'Alternating shaded rects form source="rects" table box',
    vecRects.tableRegions.length === 1 && vecRects.tableRegions[0].source === 'rects',
    JSON.stringify(vecRects.tableRegions)
  );

  // Right-column footnote rule + cmidrule
  const rightRule = mkH(110, 312, 420);
  const topR = mkH(680);
  const cmid = mkH(662, 200, 320);
  const midR = mkH(644);
  const botR = mkH(560);
  const cmidGlyphs = [
    mkGlyph('Header', 70, 670, 9),
    mkGlyph('A', 220, 670, 9),
    mkGlyph('B', 280, 650, 9),
    mkGlyph('Metric', 70, 600, 9),
    mkGlyph('84.1', 220, 600, 9),
    mkGlyph('Right footnote text', 315, 95, 8),
  ];
  const vecMix = vecMod.classifyPageVectors({ hLines: [topR, cmid, midR, botR, rightRule], vLines: [], rects: [] }, cmidGlyphs, 612, 792, 9.5);
  check('Right-column footnote rule recognized', vecMix.footnoteRules.length === 1, `footnoteRules=${vecMix.footnoteRules.length}`);
  check(
    'cmidrule attached to subRulesY and excluded from mathBars',
    vecMix.tableRegions.length === 1 && (vecMix.tableRegions[0].subRulesY || []).includes(662) && vecMix.mathBars.length === 0,
    JSON.stringify({ sub: vecMix.tableRegions[0] && vecMix.tableRegions[0].subRulesY, bars: vecMix.mathBars.length })
  );
}

// ---------------------------------------------------------------------------
// 3. 2D Math Engine (Batch 3)
// ---------------------------------------------------------------------------
console.log('\n[3] Batch 3 — 2D Math Engine (Nested Scripts, Roman Tag Guard, Exact Inline Offsets)');
{
  const fiRes = mathMod.reconstructMath2D(
    [
      mkGlyph('f', 100, 200, 10, { isMathFont: true, fontRole: 'math-italic' }),
      mkGlyph('(i)', 106, 200, 10, { isMathFont: false, fontRole: 'text' }),
    ],
    [],
    10
  );
  check('Function call f(i) does NOT strip (i) as Roman tag', fiRes.latex.includes('(i)') && !fiRes.equationTag, JSON.stringify(fiRes));

  const romRes = mathMod.reconstructMath2D(
    [
      mkGlyph('x', 100, 200, 10, { isMathFont: true, fontRole: 'math-italic' }),
      mkGlyph('=', 110, 200, 10),
      mkGlyph('y', 120, 200, 10, { isMathFont: true, fontRole: 'math-italic' }),
      mkGlyph('(iv)', 450, 200, 10),
    ],
    [],
    10
  );
  check('Flush-right Roman tag (iv) stripped to equationTag', romRes.equationTag === '(iv)' && !romRes.latex.includes('(iv)'), JSON.stringify(romRes));

  const nestedRes = mathMod.reconstructMath2D(
    [
      mkGlyph('x', 100, 200, 10, { isMathFont: true, fontRole: 'math-italic' }),
      mkGlyph('i', 106, 197, 7, { isMathFont: true, fontRole: 'math-italic' }),
      mkGlyph('k', 110.5, 194.5, 5, { isMathFont: true, fontRole: 'math-italic' }),
    ],
    [],
    10
  );
  let katexNestedOk = false;
  try {
    const html = katex.renderToString(nestedRes.latex, { throwOnError: true });
    katexNestedOk = !!html && !nestedRes.latex.includes('x_{ik}') && /_\{[^}]*_\{k\}/.test(nestedRes.latex);
  } catch {}
  check('Nested subscripts x_{i_{k}} reconstruct & compile in KaTeX', katexNestedOk, nestedRes.latex);

  const cleanText = 'Let x and x be vectors.';
  const segs = [
    { kind: 'body', text: 'Let ', spans: [] },
    { kind: 'math', text: 'x', latex: 'x', spans: [], __bufStart: 4, __bufEnd: 5, cropRect: { x0: 10, y0: 20, x1: 18, y1: 30 } },
    { kind: 'body', text: ' and ', spans: [] },
    { kind: 'math', text: 'x', latex: '\\mathbf{x}', spans: [], __bufStart: 10, __bufEnd: 11, cropRect: { x0: 40, y0: 20, x1: 48, y1: 30 } },
    { kind: 'body', text: ' be vectors.', spans: [] },
  ];
  const reg = mathMod.buildInlineMathRegistry(cleanText, segs);
  check(
    'buildInlineMathRegistry isolates duplicate occurrences & copies cropRect',
    reg.inlineMathTokens.length === 2 &&
      reg.inlineMathTokens[0].startIdx === 4 &&
      reg.inlineMathTokens[1].startIdx === 10 &&
      reg.inlineMathTokens[1].cropRect &&
      reg.inlineMathTokens[1].cropRect.x0 === 40 &&
      reg.translationText === 'Let ⟦M1⟧ and ⟦M2⟧ be vectors.',
    JSON.stringify(reg.inlineMathTokens)
  );
}

// ---------------------------------------------------------------------------
// 4. Academic Layout Engine (Batch 4)
// ---------------------------------------------------------------------------
console.log('\n[4] Batch 4 — Hyphens, Sentences, Metadata, Borderless Tables & Column Merge');
{
  check('isProtectedCompoundHyphen keeps self-attention', layoutMod.isProtectedCompoundHyphen('self', 'attention') === true);
  check('isProtectedCompoundHyphen keeps multi-head', layoutMod.isProtectedCompoundHyphen('multi', 'head') === true);
  check('isProtectedCompoundHyphen keeps 3D-aware', layoutMod.isProtectedCompoundHyphen('3D', 'aware') === true);
  check('isProtectedCompoundHyphen merges optimi-zation', layoutMod.isProtectedCompoundHyphen('optimi', 'zation') === false);

  const s1Text = 'We prove convergence.1 Next, we test "our method." Another sentence.';
  const sents = layoutMod.splitSentencesBilingual(s1Text);
  check(
    'splitSentencesBilingual handles .1 footnote & closing quote with exact slices',
    sents.length === 3 && sents.every(s => s1Text.slice(s.startIdx, s.endIdx) === s.text),
    JSON.stringify(sents.map(s => s.text))
  );

  const pageH = 792;
  const pageW = 612;
  const items = [];
  const addItem = (str, x, topY, w, h = 9.5, fn = 'Times') => {
    items.push({ str, dir: 'ltr', transform: [h, 0, 0, h, x, pageH - topY], width: w, height: h, fontName: fn });
  };
  addItem('Unified Transformer Architecture for Science', 80, 70, 440, 15, 'TimesBold');
  addItem('Alice Smith, Bob Jones  alice@university.edu', 120, 96, 360, 9.5, 'Times');
  // Left col (x: 54..285) -> 5 lines with self- / attention, optimi- / zation, ending mid-sentence at bottom
  addItem('In this section we investigate', 54, 150, 220, 9.5);
  addItem('the representation power of self-', 54, 163, 220, 9.5);
  addItem('attention and numerical optimi-', 54, 176, 220, 9.5);
  addItem('zation over large visual', 54, 189, 220, 9.5);
  addItem('graphs across benchmarks and', 54, 202, 220, 9.5);
  // Right col (x: 326..558) -> 4 lines starting with lowercase continuation of left col bottom
  addItem('evaluate transfer performance carefully.', 326, 150, 220, 9.5);
  addItem('Next we measure convergence speed', 326, 163, 220, 9.5);
  addItem('and ablation sensitivity across datasets', 326, 176, 220, 9.5);
  addItem('to confirm robust scaling behavior.', 326, 189, 220, 9.5);

  // Borderless 3x4 table at lower region (y = 320..375)
  const tblY = [320, 336, 352, 368];
  const tblRows = [
    ['Method', 'Param', 'Score'],
    ['Baseline', '12.4M', '78.2'],
    ['Ours-S', '14.1M', '84.9'],
    ['Ours-L', '28.5M', '88.3'],
  ];
  tblRows.forEach((r, ri) => {
    addItem(r[0], 70, tblY[ri], 60, 9);
    addItem(r[1], 220, tblY[ri], 50, 9);
    addItem(r[2], 380, tblY[ri], 45, 9);
  });

  const out = layoutMod.solveAcademicPageLayout({
    pageNum: 1,
    pageW,
    pageH,
    items,
  });
  const bodyJoined = out.paras.filter(p => p.type === 'body').map(p => p.cleanText).join(' ');
  const metaParas = out.paras.filter(p => p.type === 'metadata');
  const tblParas = out.paras.filter(p => p.type === 'table');
  const charMapOk = out.paras.every(p => p.cleanText.length === p.charMap.length);
  check('Metadata front matter author/email classified on page 1', metaParas.length >= 1, metaParas.map(p => p.cleanText).join(' | '));
  check('Wrapped compound keeps self-attention while de-hyphenating optimization', bodyJoined.includes('self-attention') && bodyJoined.includes('optimization'), bodyJoined);
  check('Left-to-right cross-column merge joins graphs across benchmarks and evaluate', bodyJoined.includes('benchmarks and evaluate transfer'), bodyJoined);
  check('Borderless table extracted as type=table GFM Markdown with headers & rows', tblParas.length === 1 && /\| --- \|/.test(tblParas[0].tableMarkdown || '') && (tblParas[0].tableRows || []).length === 3, tblParas[0] && tblParas[0].tableMarkdown);
  check('charMap 1:1 parity holds across all paragraphs including table', charMapOk);

  // Full-table-only page
  const tableOnlyItems = [];
  tblRows.forEach((r, ri) => {
    tableOnlyItems.push({ str: r[0], dir: 'ltr', transform: [9, 0, 0, 9, 70, pageH - tblY[ri]], width: 60, height: 9, fontName: 'Times' });
    tableOnlyItems.push({ str: r[1], dir: 'ltr', transform: [9, 0, 0, 9, 220, pageH - tblY[ri]], width: 50, height: 9, fontName: 'Times' });
    tableOnlyItems.push({ str: r[2], dir: 'ltr', transform: [9, 0, 0, 9, 380, pageH - tblY[ri]], width: 45, height: 9, fontName: 'Times' });
  });
  const outTableOnly = layoutMod.solveAcademicPageLayout({ pageNum: 2, pageW, pageH, items: tableOnlyItems });
  check('Full-table page emits type=table even when activeGlyphs is empty', outTableOnly.paras.some(p => p.type === 'table'), JSON.stringify(outTableOnly.paras.map(p => p.type)));
}

// ---------------------------------------------------------------------------
// 5. Translator, PageArchive & PdfExport (Batch 5)
// ---------------------------------------------------------------------------
console.log('\n[5] Batch 5 — Translator, PageArchive & PdfExport');
{
  const trSrc = fs.readFileSync(path.join(ROOT, 'src', 'translator.ts'), 'utf8');
  const sentFnMatch = trSrc.match(/private async translateSentenceBySentence[\s\S]{0,1600}/);
  check('translateSentenceBySentence injects FORMULA_LATEX_RULE & term preservation', !!(sentFnMatch && sentFnMatch[0].includes('${FORMULA_LATEX_RULE}') && /英文原词/.test(sentFnMatch[0])));

  const translator = new translatorMod.PaperTranslator(() => {});
  const pagesText = Array.from({ length: 18 }, (_, i) => {
    const p = i + 1;
    const filler = p === 11 ? `KeyTableTag | Metric |\n| --- | --- |\nAblation data ` : `Page ${p} standard narrative text `;
    return `【第 ${p} 页】\n${filler.repeat(180)}`;
  }).join('\n\n');
  const ctx = translator.buildWholePaperContext(pagesText, 11, 'What does KeyTableTag ablation show?');
  check(
    'Smart >60K paper context keeps Page 1, focusPage 11, keyword/table hit, and indicates skipped gaps',
    ctx.length <= 60000 && ctx.includes('【第 1 页】') && ctx.includes('【第 11 页】') && /KeyTableTag/.test(ctx) && /已略去|已截断/.test(ctx),
    `len=${ctx.length}`
  );
  const plainLong = translator.buildWholePaperContext('X'.repeat(70000));
  check('Plain >60K paper context truncates with 已截断 and keeps head+tail', plainLong.length < 70000 && /已截断/.test(plainLong) && plainLong.startsWith('X') && plainLong.endsWith('X'));

  const merged = archiveMod.mergeArchivedParagraphs(
    [{ id: 0, type: 'body', cleanText: 'x', sentencesEn: [], translation: '', inlineMathTokens: [], tableMarkdown: '' }],
    [{ id: 0, type: 'table', cleanText: 'A B', sentencesEn: [], translation: '', inlineMathTokens: [{ id: 'M1', placeholder: '⟦M1⟧', startIdx: 0, endIdx: 1, rawText: 'x', latex: 'x^{2}' }], tableMarkdown: '| A | B |\n| --- | --- |\n| 1 | 2 |' }]
  );
  check('mergeArchivedParagraphs preserves inlineMathTokens & tableMarkdown', merged[0].inlineMathTokens.length === 1 && /\| A \| B \|/.test(merged[0].tableMarkdown || ''));

  const restored = archiveMod.restoreArchivedInlineMath('已知 ⟦M1⟧ 且 【M2】 成立。', {
    inlineMathTokens: [
      { id: 'M1', placeholder: '⟦M1⟧', startIdx: 0, endIdx: 1, rawText: 'x', latex: 'x^{2}' },
      { id: 'M2', placeholder: '⟦M2⟧', startIdx: 2, endIdx: 3, rawText: 'y', latex: '\\alpha_t' },
    ],
  });
  const exportSrc = fs.readFileSync(path.join(ROOT, 'src', 'pdfExport.ts'), 'utf8');
  check('pdfExport wires restoreArchivedInlineMath & skips table missing warnings', restored === '已知 $x^{2}$ 且 $\\alpha_t$ 成立。' && /restoreArchivedInlineMath\(/.test(exportSrc) && /type === 'table'/.test(exportSrc), restored);
}

// ---------------------------------------------------------------------------
// 6. Viewer.js & Viewer.css Wiring Checks (Batch 6)
// ---------------------------------------------------------------------------
console.log('\n[6] Batch 6 — Viewer UI/CSS Wiring');
{
  const viewerSrc = fs.readFileSync(path.join(ROOT, 'media', 'viewer.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'media', 'viewer.css'), 'utf8');
  check('DOM sync aggregates multi-glyph g.index spans safely', /divTextAgg\.set\(g\.index,\s*\(divTextAgg\.get\(g\.index\)\s*\|\|\s*''\)\s*\+\s*g\.text\)/.test(viewerSrc));
  check('Card renders btn-formula-vlm-ocr and data-formula-para', /class="btn-formula-vlm-ocr"/.test(viewerSrc) && /data-formula-para=/.test(viewerSrc) && /function getCanonicalBlockLatex\(/.test(viewerSrc));
  check('Table & Algorithm card renderers and click handlers exist', /function renderCardTableHtml\(/.test(viewerSrc) && /function renderCardAlgorithmHtml\(/.test(viewerSrc) && /\.btn-table-copy-md/.test(viewerSrc) && /\.btn-algo-copy/.test(viewerSrc));
  check('Empty state provides VLM full-page & snip buttons', /id="btnEmptyVlmOcr"/.test(viewerSrc) && /id="btnEmptySnipMode"/.test(viewerSrc));
  check('viewer.css defines table, algorithm, vlm-ocr & empty-vlm-ocr styles', /\.card-structured-table/.test(cssSrc) && /\.algo-code-block/.test(cssSrc) && /\.btn-formula-vlm-ocr/.test(cssSrc) && /\.btn-empty-vlm-ocr/.test(cssSrc));
}

// ---------------------------------------------------------------------------
// 7. 1312.6114v11 Page 3 Regressions (Batch 7: Columns, CMEX/CMSY, Nested Scripts, Multi-row & CSS)
// ---------------------------------------------------------------------------
console.log('\n[7] Batch 7 — 1312.6114v11 Page 3 Regressions');
{
  // 7.1 Single-column page with display equations & short clause must NOT split into 2 columns
  const pageW = 612;
  const pageH = 792;
  const singleColItems = [];
  const addS = (str, x, topY, w, h = 10, fn = 'Times') => {
    singleColItems.push({ str, dir: 'ltr', transform: [h, 0, 0, h, x, pageH - topY], width: w, height: h, fontName: fn });
  };
  addS('Author A, Author B  author@example.edu', 150, 70, 260, 10);
  addS('In this section we introduce a practical estimator of the lower bound and its derivatives wrt the', 72, 110, 468, 10);
  addS('parameters. Consider an approximate posterior and a differentiable transformation of noise variables', 72, 124, 468, 10);
  addS('over the full dataset so that the variational bound decomposes cleanly as follows:', 72, 138, 410, 10);
  // Display equation (1) split left/right across x=306
  addS('L(theta, phi; x)', 180, 165, 95, 10, 'CMMI10');
  addS('=', 285, 165, 10, 10, 'CMR10');
  addS('E_q [ log p(x, z) ]', 310, 165, 130, 10, 'CMMI10');
  addS('(1)', 520, 165, 18, 10, 'CMR10');
  addS('which can also be written in closed-form divergence notation for each datapoint:', 72, 192, 430, 10);
  addS('- D_KL(q(z|x) || p(z))', 175, 218, 115, 10, 'CMSY10');
  addS('+', 298, 218, 10, 10, 'CMR10');
  addS('E_q [ log p(x|z) ]', 316, 218, 135, 10, 'CMMI10');
  addS('(2)', 520, 218, 18, 10, 'CMR10');
  const singleOut = layoutMod.solveAcademicPageLayout({ pageNum: 3, pageW, pageH, items: singleColItems });
  check('Single-column page with equations stays twoColumn=false', singleOut.twoColumn === false, `twoColumn=${singleOut.twoColumn}, gutterX=${singleOut.gutterX}`);

  // 7.2 CMEX10 ToUnicode delimiters & raw BigOp + CMSY10 wide "'" -> \simeq
  const fontItems = [
    { str: '\u02dc', dir: 'ltr', transform: [10, 0, 0, 10, 100, 500], width: 6, height: 10, fontName: 'F_CMEX_UNI' },
    { str: '[', dir: 'ltr', transform: [10, 0, 0, 10, 110, 500], width: 5, height: 10, fontName: 'F_CMEX_UNI' },
    { str: ']', dir: 'ltr', transform: [10, 0, 0, 10, 180, 500], width: 5, height: 10, fontName: 'F_CMEX_UNI' },
    { str: '\u0050', dir: 'ltr', transform: [10, 0, 0, 10, 220, 500], width: 10, height: 10, fontName: 'F_CMEX_RAW' },
    { str: '\u223c', dir: 'ltr', transform: [10, 0, 0, 10, 260, 500], width: 7.7, height: 10, fontName: 'F_CMSY_MIX' },
    { str: "'", dir: 'ltr', transform: [10, 0, 0, 10, 280, 500], width: 7.7, height: 10, fontName: 'F_CMSY_MIX' },
  ];
  const decodedFont = fontMod.decodePageGlyphs(
    fontItems,
    fk => (fk === 'F_CMSY_MIX' ? 'CMSY10' : 'CMEX10'),
    10
  );
  const cmexOpen = decodedFont.glyphs.find(g => g.index === 1);
  const cmexSum = decodedFont.glyphs.find(g => g.index === 3);
  const cmsySimeq = decodedFont.glyphs.find(g => g.index === 5);
  check(
    'CMEX10 ToUnicode [ stays tall delimiter & raw 0x50 becomes \\sum',
    !!(cmexOpen && cmexOpen.text === '[' && cmexOpen.isTallDelim && cmexSum && cmexSum.latex.includes('\\sum')),
    JSON.stringify({ cmexOpen: cmexOpen && { t: cmexOpen.text, l: cmexOpen.latex, td: cmexOpen.isTallDelim }, cmexSum: cmexSum && cmexSum.latex })
  );
  check(
    'CMSY10 wide "\'" alongside Unicode math decodes as \\simeq',
    !!(cmsySimeq && cmsySimeq.latex.includes('\\simeq')),
    JSON.stringify(cmsySimeq && { t: cmsySimeq.text, l: cmsySimeq.latex })
  );

  // 7.3 Nested superscript inside subscripted parenthesized expression: E_{q_phi(z|x^{(i)})}[f(z)]
  const expGlyphs = [
    mkGlyph('E', 100, 300, 10, { isMathFont: true, fontRole: 'math-italic', latex: '\\mathbb{E}', w: 7 }),
    mkGlyph('q', 107.5, 297, 7, { isMathFont: true, fontRole: 'math-italic', w: 4 }),
    mkGlyph('φ', 111.5, 295.5, 5, { isMathFont: true, fontRole: 'math-italic', latex: '\\varphi', w: 4 }),
    mkGlyph('(', 116, 297, 7, { isMathFont: false, fontRole: 'text', w: 3 }),
    mkGlyph('z', 119, 297, 7, { isMathFont: true, fontRole: 'math-italic', w: 4 }),
    mkGlyph('|', 123, 297, 7, { isMathFont: true, fontRole: 'math-symbol', w: 2 }),
    mkGlyph('x', 125, 297, 7, { isMathFont: true, fontRole: 'math-italic', w: 4 }),
    mkGlyph('(i)', 129, 299.5, 5, { isMathFont: false, fontRole: 'text', w: 6 }),
    mkGlyph(')', 135, 297, 7, { isMathFont: false, fontRole: 'text', w: 3 }),
    mkGlyph('[f(z)]', 139, 300, 10, { isMathFont: false, fontRole: 'text', w: 20 }),
  ];
  const expRes = mathMod.reconstructMath2D(expGlyphs, [], 10);
  let katexExpOk = false;
  try {
    katex.renderToString(expRes.latex, { throwOnError: true });
    katexExpOk = true;
  } catch {}
  check(
    'Nested superscript (i) inside subscript q_phi(z|x^{(i)}) stays in _{...}',
    katexExpOk && expRes.latex.startsWith('\\mathbb{E}_{') && /x\^\{\(i\)\}\s*\)\}/.test(expRes.latex) && !/\}\s*\(i\)/.test(expRes.latex),
    expRes.latex
  );

  // 7.4 evaluateDisplayFormulaLine keeps tagged "where ... and ... (6)" clause & multi-row isolation
  const clauseGlyphs = [
    mkGlyph('where', 130, 200, 10, { w: 26 }),
    mkGlyph('z', 162, 200, 10, { isMathFont: true, fontRole: 'math-italic', w: 5 }),
    mkGlyph('=', 176, 200, 10, { w: 7 }),
    mkGlyph('g', 188, 200, 10, { isMathFont: true, fontRole: 'math-italic', w: 5 }),
    mkGlyph('and', 235, 200, 10, { w: 16 }),
    mkGlyph('ϵ', 256, 200, 10, { isMathFont: true, fontRole: 'math-italic', latex: '\\epsilon', w: 5 }),
    mkGlyph('∼', 268, 200, 10, { isMathFont: true, fontRole: 'math-symbol', latex: '\\sim', w: 7 }),
    mkGlyph('p(ϵ)', 280, 200, 10, { isMathFont: true, fontRole: 'math-italic', w: 18 }),
    mkGlyph('(6)', 490, 200, 10, { w: 14 }),
  ];
  const evalClause = mathMod.evaluateDisplayFormulaLine(clauseGlyphs, [], 72, 540, 10);
  check(
    'evaluateDisplayFormulaLine accepts tagged "where ... and ... (6)" math clause',
    evalClause.isDisplayMath === true && evalClause.hasEquationTag === true,
    JSON.stringify(evalClause)
  );

  const twoRowGlyphs = [
    // Row 1 (y=240)
    mkGlyph('L', 140, 240, 10, { isMathFont: true, fontRole: 'math-italic', w: 7 }),
    mkGlyph('=', 152, 240, 10, { w: 8 }),
    mkGlyph('log', 165, 240, 10, { w: 14 }),
    mkGlyph('p(x', 184, 240, 10, { isMathFont: true, fontRole: 'math-italic', w: 16 }),
    mkGlyph('(i)', 200, 244, 7, { w: 8 }),
    mkGlyph(')', 209, 240, 10, { w: 4 }),
    // Row 2 (y=218): below-baseline equation with superscript (i,l) right under Row 1
    mkGlyph('where', 140, 218, 10, { w: 26 }),
    mkGlyph('z', 170, 218, 10, { isMathFont: true, fontRole: 'math-italic', w: 5 }),
    mkGlyph('(i,l)', 175.5, 222, 7, { w: 12 }),
    mkGlyph('=', 191, 218, 10, { w: 8 }),
    mkGlyph('g(ϵ)', 204, 218, 10, { isMathFont: true, fontRole: 'math-italic', w: 18 }),
    mkGlyph('(6)', 480, 218, 10, { w: 14 }),
  ];
  const twoRowRes = mathMod.reconstructMath2D(twoRowGlyphs, [], 10);
  const rowsSplit = twoRowRes.latex.split('\\\\');
  check(
    'Multi-row math isolation prevents Row 2 superscripts bleeding into Row 1',
    rowsSplit.length === 2 && !rowsSplit[0].includes('(i,l)') && rowsSplit[1].includes('(i,l)') && twoRowRes.equationTag === '(6)',
    twoRowRes.latex
  );

  // 7.5 viewer.css formula sizing & overflow-safe width
  const cssSrc = fs.readFileSync(path.join(ROOT, 'media', 'viewer.css'), 'utf8');
  const katexDisplayMatch = cssSrc.match(/\.card-formula-body\s+\.katex-display\s*\{[^}]*\}/);
  const katexBaseMatch = cssSrc.match(/\.card-formula-body\s+\.katex\s*\{[^}]*\}/);
  check(
    'viewer.css prevents 1.25em compounding and uses width: max-content on .katex-display',
    !!(katexBaseMatch && /font-size:\s*1\.15em/.test(katexBaseMatch[0]) && katexDisplayMatch && /font-size:\s*1em/.test(katexDisplayMatch[0]) && /width:\s*max-content/.test(katexDisplayMatch[0])),
    (katexDisplayMatch && katexDisplayMatch[0]) || 'missing rule'
  );
}

// ---------------------------------------------------------------------------
// 8. Batch 8 — Author/Metadata, Translator Gate, Math Sanitization, Figures & Tables
// ---------------------------------------------------------------------------
console.log('\n[8] Batch 8 — Author/Metadata, Translator Gate, Math Sanitization, Figures & Tables');
{
  const pt = new translatorMod.PaperTranslator(() => {});

  // 8.1 Translator proper-noun & citation gate: authors/affiliations/refs preserved without "照搬原文" failure
  const authorLine = 'Zongxin Yang1,2, Yunchao Wei3,4, Yi Yang1';
  const affilLine = 'Yuxi Li∗ Ning Xu∗ Jinlong Peng∗ Shanghai Jiao Tong University Adobe Research';
  const refLine = '[12] S. W. Oh, J.-Y. Lee, N. Xu, and S. J. Kim. Video object segmentation using space-time memory networks. In ICCV, 2019.';
  const subfigLine = '(a) YouTube-VOS (b) DAVIS 2017';
  const realProse = 'We propose a novel solution for semi-supervised video object segmentation across long video sequences.';

  check('Translator allows unchanged author names', pt.checkTranslationSanity(authorLine, authorLine, 'zh-CN') === null);
  check('Translator allows unchanged author+affiliation line', pt.checkTranslationSanity(affilLine, affilLine, 'zh-CN') === null);
  check('Translator allows unchanged bibliography entry', pt.checkTranslationSanity(refLine, refLine, 'zh-CN') === null);
  check('Translator allows unchanged subfigure label', pt.checkTranslationSanity(subfigLine, subfigLine, 'zh-CN') === null);
  check('Translator still blocks real prose copy-paste', /疑似照搬原文/.test(String(pt.checkTranslationSanity(realProse, realProse, 'zh-CN'))));

  // 8.2 Math LaTeX sanitization & placeholder variants
  const dirtyTex = 'f(k_i \\circ k_j) = sof tmax(\\sqrt \\quad) + ◦ + †';
  const cleanTex = mathMod.sanitizeMathLatex(dirtyTex);
  let katexCleanOk = false;
  try {
    katex.renderToString(cleanTex, { displayMode: false, throwOnError: true, strict: 'ignore' });
    katexCleanOk = true;
  } catch {}
  check('sanitizeMathLatex repairs softmax, bare sqrt, and unicode symbols for KaTeX', katexCleanOk && cleanTex.includes('\\operatorname{softmax}') && !cleanTex.includes('\\sqrt \\quad'), cleanTex);

  // Unmatched brace / isolated closing brace does not generate broken token
  const braceSegs = [
    { kind: 'body', text: 'where ', spans: [], items: [], __bufStart: 0, __bufEnd: 6 },
    { kind: 'math', text: '}', latex: '}', spans: [], items: [], __bufStart: 6, __bufEnd: 7 },
    { kind: 'body', text: ' and ', spans: [], items: [], __bufStart: 7, __bufEnd: 12 },
    { kind: 'math', text: 'l ∈ {1', latex: 'l \\in \\{ 1', spans: [], items: [], __bufStart: 12, __bufEnd: 18 },
  ];
  const regOut = mathMod.buildInlineMathRegistry('where } and l ∈ {1', braceSegs);
  let regKatexOk = true;
  for (const tok of regOut.inlineMathTokens) {
    try { katex.renderToString(tok.latex, { throwOnError: true, strict: 'ignore' }); } catch { regKatexOk = false; }
  }
  check('buildInlineMathRegistry skips bare "}" and balances LaTeX tokens', regKatexOk && regOut.inlineMathTokens.length === 1, JSON.stringify(regOut.inlineMathTokens));

  const restoredVariants = mathMod.resolveInlineMathPlaceholders('其中 【M1】、$M_1$、⟨M1⟩ 与 \\(M1\\) 成立', regOut.inlineMathTokens);
  check('resolveInlineMathPlaceholders handles LLM bracket/dollar variants', !/[【⟨\\(]M/.test(restoredVariants) && restoredVariants.split('$').length >= 9, restoredVariants);

  // 8.3 Evaluate display formula rejects isolated `+`, `LN`, axis ticks, and table rows
  const plusEval = mathMod.evaluateDisplayFormulaLine([mkGlyph('+', 300, 400, 10, { isMathFont: true, isMathToken: true, w: 6 })], [], 50, 540, 10);
  const axisEval = mathMod.evaluateDisplayFormulaLine(
    ['0.00', '10', '20', '30', '40', '50', '60', '70', '80', '90', '100', 'Percentile'].map((t, idx) => mkGlyph(t, 320 + idx * 18, 400, 8, { w: 12 })),
    [], 310, 545, 10
  );
  const tableRowEval = mathMod.evaluateDisplayFormulaLine(
    [mkGlyph('Ours (+YV)', 325, 400, 9, { w: 45 }), mkGlyph('79.2', 460, 400, 9, { w: 18 }), mkGlyph('84.3', 505, 400, 9, { w: 18 })],
    [], 310, 545, 10
  );
  check('evaluateDisplayFormulaLine rejects "+", axis ticks, and numeric table rows', !plusEval.isDisplayMath && !axisEval.isDisplayMath && !tableRowEval.isDisplayMath);

  // 8.4 Viewer wiring checks for metadata card & soft untranslated preservation
  const viewerSrc = fs.readFileSync(path.join(ROOT, 'media', 'viewer.js'), 'utf8');
  check('viewer.js skips auto-translate for metadata & renders read-only metadata card', viewerSrc.includes("para.type === 'metadata'") && viewerSrc.includes('function renderCardMetadataHtml(') && viewerSrc.includes('function isProperNounOrRefPara('));
}

// ---------------------------------------------------------------------------
// 9. Batch 9 — Screenshot Regressions (Dimension Inline Math Leakage & ICLR Figure-as-Table)
// ---------------------------------------------------------------------------
console.log('\n[9] Batch 9 — Prose Inline Math Leakage & Header/Figure-as-Table Regression');
{
  const pageH = 792;
  const pageW = 612;

  // 9.1 Screenshot 1: plain dimensions ("800×800", "to 4,000×4,000 pixels and exhibit...") stay translatable body text
  const shot1Items = [
    { str: 'The images range from ', dir: 'ltr', transform: [9.5, 0, 0, 9.5, 54, 620], width: 102, height: 9.5, fontName: 'Times' },
    { str: '800×800', dir: 'ltr', transform: [9.5, 0, 0, 9.5, 158, 620], width: 38, height: 9.5, fontName: 'Times' },
    { str: 'to 4,000×4,000 pixels and exhibit significant variation in scale and orientation.', dir: 'ltr', transform: [9.5, 0, 0, 9.5, 54, 607], width: 320, height: 9.5, fontName: 'Times' },
  ];
  const shot1Out = layoutMod.solveAcademicPageLayout({ pageNum: 2, pageW, pageH, items: shot1Items });
  const shot1Body = shot1Out.paras.find(p => p.type === 'body');
  check(
    'Screenshot 1: "to 4,000×4,000 pixels..." stays body prose with 0 inline math tokens',
    Boolean(
      shot1Body &&
      shot1Body.cleanText.includes('to 4,000×4,000 pixels and exhibit significant variation in scale and orientation.') &&
      shot1Body.inlineMathTokens.length === 0 &&
      shot1Body.translationText.includes('to 4,000×4,000 pixels and exhibit significant variation')
    ),
    shot1Body ? JSON.stringify({ tokens: shot1Body.inlineMathTokens, transText: shot1Body.translationText }) : 'no body'
  );

  // 9.2 Mixed prose with genuine Unicode math symbols + relation lookahead guard
  const mixedItems = [
    { str: 'We evaluate with α = 0.5 and β = 0.2 in all experiments.', dir: 'ltr', transform: [9.5, 0, 0, 9.5, 54, 570], width: 260, height: 9.5, fontName: 'Times' },
    { str: 'Furthermore, for x ≤ 10 pixels and y ≥ 20 regions we observe gains.', dir: 'ltr', transform: [9.5, 0, 0, 9.5, 54, 557], width: 290, height: 9.5, fontName: 'Times' },
  ];
  const mixedOut = layoutMod.solveAcademicPageLayout({ pageNum: 2, pageW, pageH, items: mixedItems });
  const mixedJoined = mixedOut.paras.filter(p => p.type === 'body').map(p => p.translationText).join(' ');
  const allToks = mixedOut.paras.flatMap(p => p.inlineMathTokens || []);
  const subHits = mathMod.findInlineMathSubstrings('Furthermore, for x ≤ 10 pixels and y ≥ 20 regions we observe gains.');
  check(
    'Embedded Unicode math extracts only math expressions without swallowing English words',
    subHits.length === 2 &&
      subHits[0].raw === 'x ≤ 10' &&
      subHits[1].raw === 'y ≥ 20' &&
      mixedJoined.includes('in all experiments.') &&
      mixedJoined.includes('pixels and') &&
      mixedJoined.includes('regions we observe gains.') &&
      allToks.length >= 4,
    JSON.stringify({ subHits, mixedJoined })
  );

  // 9.3 buildInlineMathRegistry anti-leak fallback when an accidental math segment holds long prose
  const leakedClean = 'The images to 4,000×4,000 pixels and exhibit significant variation in scale.';
  const leakedSegs = [
    { kind: 'body', text: 'The images ', spans: [], __bufStart: 0, __bufEnd: 11 },
    { kind: 'math', text: 'to 4,000×4,000 pixels and exhibit significant variation in scale.', latex: 'to 4,000 \\times 4,000 pixels and exhibit significant variation in scale.', spans: [], __bufStart: 11, __bufEnd: leakedClean.length },
  ];
  const antiLeakReg = mathMod.buildInlineMathRegistry(leakedClean, leakedSegs);
  check(
    'buildInlineMathRegistry downgrades leaked prose-in-math segment back to translatable prose',
    antiLeakReg.inlineMathTokens.length === 0 && antiLeakReg.translationText === leakedClean,
    JSON.stringify(antiLeakReg)
  );

  // 9.4 Screenshot 2: ICLR running header + top rule + Figure 1 flowchart/legend (both with & without node rects)
  const buildShot2Layout = (withNodeRects) => {
    const iclrItems = [];
    const addIclr = (str, x, yPdf, w, h = 8.0, fn = 'Times') => {
      iclrItems.push({ str, dir: 'ltr', transform: [h, 0, 0, h, x, yPdf], width: w, height: h, fontName: fn });
    };
    addIclr('Published as a conference paper at ICLR 2025', 108, 744, 190, 8.5, 'Times');
    // Diagram labels across main canvas + sparse right legend column
    addIclr('Flexible:', 115, 705, 36, 7.5);
    addIclr('Flexible:', 215, 705, 36, 7.5);
    addIclr('Flexible:', 315, 705, 36, 7.5);
    addIclr('Prior:', 395, 705, 25, 7.5);
    addIclr('Prior:', 115, 688, 25, 7.5);
    addIclr('Prior:', 215, 688, 25, 7.5);
    addIclr('Speed:', 115, 671, 28, 7.5);
    addIclr('Speed:', 215, 671, 28, 7.5);
    addIclr('Trainable', 478, 665, 42, 7.5);
    addIclr('Result', 130, 650, 28, 7.5);
    addIclr('Result', 330, 650, 28, 7.5);
    addIclr('OBB Detector', 120, 632, 55, 7.5);
    addIclr('OBB Detector', 310, 632, 55, 7.5);
    addIclr('Fixed', 478, 615, 25, 7.5);
    addIclr('Pseudo RBox', 315, 598, 52, 7.5);
    addIclr('Multi-View', 315, 578, 46, 7.5);
    addIclr('Slow', 478, 578, 22, 7.5);
    addIclr('CPM+PCA', 405, 565, 42, 7.5);
    addIclr('Fast', 478, 550, 20, 7.5);
    addIclr('e.g., PointOBB', 200, 535, 65, 7.2);
    addIclr('e.g., PointOBB-v2 (Ours).', 345, 535, 95, 7.2);
    addIclr('(a) SAM-based OOD', 105, 515, 85, 8.0);
    addIclr('(b) Prior-based WOOD', 210, 515, 95, 8.0);
    addIclr('(c) Modular WOOD', 345, 515, 90, 8.0);
    // Figure 1 Caption
    addIclr('Figure 1: Compare with existing point supervised methods, including (a) Prompt OOD (i.e. SAM', 108, 488, 396, 8.5);
    addIclr('based); (b-c) Weakly OOD: Prior-based and Modular. OOD means Oriented Object Detection.', 108, 476, 360, 8.5);
    // Genuine body prose below Figure 1
    addIclr('priors and offer greater flexibility by decoupling pseudo-label generation from the detector, making', 108, 440, 396, 9.5);
    addIclr('them more suitable for efficient and scalable detection tasks in complex aerial scenarios.', 108, 427, 355, 9.5);

    const rawG = {
      hLines: [
        { x1: 108, x2: 504, y: 740, thickness: 0.7 }, // ICLR running header divider
        { x1: 108, x2: 504, y: 716, thickness: 0.7 }, // diagram horizontal span 1
        { x1: 108, x2: 504, y: 525, thickness: 0.7 }, // diagram horizontal span 2
      ],
      vLines: [],
      rects: withNodeRects
        ? [
            { x: 116, y: 624, w: 62, h: 18 },
            { x: 306, y: 624, w: 62, h: 18 },
            { x: 308, y: 570, w: 60, h: 16 },
            { x: 400, y: 558, w: 50, h: 16 },
            { x: 472, y: 658, w: 46, h: 14 },
          ]
        : [],
    };
    return layoutMod.solveAcademicPageLayout({ pageNum: 2, pageW, pageH, items: iclrItems, rawGraphics: rawG });
  };

  for (const useRects of [true, false]) {
    const out2 = buildShot2Layout(useRects);
    const tables = out2.paras.filter(p => p.type === 'table');
    const bodyTexts = out2.paras.filter(p => p.type === 'body').map(p => p.cleanText).join(' ');
    const capTexts = out2.paras.filter(p => p.type === 'caption').map(p => p.cleanText).join(' ');
    const figLabels = out2.paras.filter(p => p.type === 'figure-label');
    check(
      `Screenshot 2 (rects=${useRects}): Figure 1 never emits table; running header excluded; caption & body preserved`,
      tables.length === 0 &&
        !bodyTexts.includes('Published as a conference paper') &&
        !bodyTexts.includes('OBB Detector') &&
        !bodyTexts.includes('SAM-based OOD') &&
        !bodyTexts.includes('Trainable') &&
        capTexts.startsWith('Figure 1: Compare with existing point supervised methods') &&
        bodyTexts.includes('priors and offer greater flexibility') &&
        figLabels.length >= 3,
      JSON.stringify({ tables: tables.length, body: bodyTexts.slice(0, 120), cap: capTexts.slice(0, 80), figLabels: figLabels.length })
    );
  }
}

console.log('\n[8b] Batch 8 Continued — Real PDF Audits (AOT, cycle, STM)');
{
  // 8.5 Real PDF assertions (AOT.pdf, cycle.pdf, STM.pdf)
  const pdfjsPath = path.join(ROOT, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.js');
  const aotPath = path.join(ROOT, 'test-papers', 'AOT.pdf');
  const stmPath = path.join(ROOT, 'test-papers', 'STM.pdf');
  const cycPath = path.join(ROOT, 'test-papers', 'cycle.pdf');
  if (fs.existsSync(pdfjsPath) && fs.existsSync(aotPath) && fs.existsSync(stmPath) && fs.existsSync(cycPath)) {
    const pdfjs = require(pdfjsPath);
    const runRealSync = async () => {
      const solveReal = async (fp, pNum) => {
        const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(fp)), verbosity: 0 }).promise;
        const page = await doc.getPage(pNum);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const opList = await page.getOperatorList();
        const fontNames = {};
        for (const k of Object.keys(tc.styles || {})) {
          try { if (page.commonObjs.has(k)) { const fo = page.commonObjs.get(k); if (fo?.name) fontNames[k] = fo.name; } } catch {}
        }
        const rawG = vecMod.extractRawPageVectors(opList, pdfjs.OPS, vp.width, vp.height);
        return layoutMod.solveAcademicPageLayout({ pageNum: pNum, items: tc.items, spans: tc.items.map((_, i) => ({ i })), pageW: vp.width, pageH: vp.height, fontNames, rawGraphics: rawG, splitBlockFormula: true });
      };
      const aot1 = await solveReal(aotPath, 1);
      const cyc1 = await solveReal(cycPath, 1);
      const stm1 = await solveReal(stmPath, 1);
      check('Real PDFs p1 front-matter authors/affiliations all tagged metadata (AOT/cycle/STM)',
        aot1.paras.some(p => p.type === 'metadata' && p.cleanText.includes('Zongxin Yang')) &&
        cyc1.paras.some(p => p.type === 'metadata' && p.cleanText.includes('Yuxi Li')) &&
        stm1.paras.some(p => p.type === 'metadata' && p.cleanText.includes('Seoung Wug Oh'))
      );

      const aot4 = await solveReal(aotPath, 4);
      const aotEq2 = aot4.paras.find(p => p.type === 'formula' && (p.visionLatex || '').includes('Corr'));
      check('AOT p4 isolates diagram labels & normalizes softmax in eq(2)',
        aot4.paras.filter(p => p.type === 'figure-label').length >= 4 &&
        aot4.paras.filter(p => p.type === 'formula').length === 1 &&
        Boolean(aotEq2 && aotEq2.visionLatex.includes('\\operatorname{softmax}')),
        aotEq2 && aotEq2.visionLatex
      );

      const aot7 = await solveReal(aotPath, 7);
      const aot7Tables = aot7.paras.filter(p => p.type === 'table');
      check('AOT p7 tables keep multi-column grid (no cols=1 collapse)',
        aot7Tables.length === 2 && aot7Tables.every(t => (t.tableHeaders || []).length >= 5),
        JSON.stringify(aot7Tables.map(t => (t.tableHeaders || []).length))
      );

      const stm6 = await solveReal(stmPath, 6);
      const stm6Tables = stm6.paras.filter(p => p.type === 'table');
      check('STM p6 splits stacked tables across Table 1 caption into >=3 multi-col tables',
        stm6Tables.length >= 3 && stm6Tables.every(t => (t.tableHeaders || []).length >= 4),
        JSON.stringify(stm6Tables.map(t => (t.tableHeaders || []).length))
      );

      const stm7 = await solveReal(stmPath, 7);
      check('STM p7 preserves "Fig. 4 shows..." as body and "4.3. Qualitative Results." as heading',
        stm7.paras.some(p => p.type === 'body' && p.cleanText.startsWith('Fig. 4 shows')) &&
        stm7.paras.some(p => p.type === 'heading' && p.cleanText.includes('4.3. Qualitative Results'))
      );
    };
    Promise.resolve(runRealSync()).then(() => {
      console.log(`\n===== verify_fixes.js 总结: ${pass} 通过 / ${fail} 失败 =====`);
      if (failures.length > 0) console.log('失败详情:\n  - ' + failures.join('\n  - '));
      process.exit(fail > 0 ? 1 : 0);
    }).catch((err) => {
      console.error(err);
      process.exit(1);
    });
    return;
  }
}

console.log(`\n===== verify_fixes.js 总结: ${pass} 通过 / ${fail} 失败 =====`);
if (failures.length > 0) {
  console.log('失败详情:\n  - ' + failures.join('\n  - '));
}
process.exit(fail > 0 ? 1 : 0);
