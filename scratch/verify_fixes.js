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

      // ---------------------------------------------------------------------------
      // 10. Batch 10 — Smart Chart/Table Unification & AI Chart Explanation Cards
      // ---------------------------------------------------------------------------
      console.log('\n[10] Batch 10 — Smart Chart/Table Unification & AI Chart Explanation Cards');

      // 10a. Caption parsing for English, Chinese, Extended Data, Supplementary, Dual captions
      const cap1 = layoutMod.parseChartCaptionInfo('Figure 2: Overview of our framework.');
      const cap2 = layoutMod.parseChartCaptionInfo('Table 3: Ablation study. Table 4: Comparison.');
      const cap3 = layoutMod.parseChartCaptionInfo('Extended Data Fig. S1: Additional curves.');
      const cap4 = layoutMod.parseChartCaptionInfo('表 2：各方法在基准上的精度对比');
      check('parseChartCaptionInfo classifies Figure/Table/Extended Data/Chinese/Dual captions',
        cap1?.kind === 'figure' && cap1.label === 'Figure 2' &&
        cap2?.kind === 'table' && cap2.label === 'Table 3 / Table 4' &&
        cap3?.kind === 'figure' && /Extended Data Fig\.\s*S1/i.test(cap3.label) &&
        cap4?.kind === 'table' && cap4.label === '表 2',
        JSON.stringify([cap1, cap2, cap3, cap4])
      );

      // 10b. Bitmap figure image extraction & false-table veto
      const fakeImgOps = { save: 10, restore: 11, transform: 12, moveTo: 13, lineTo: 14, rectangle: 19, constructPath: 91, paintImageXObject: 85, paintFormXObjectBegin: 74, paintFormXObjectEnd: 75 };
      const fakeOpList = {
        fnArray: [10, 12, 85, 11],
        argsArray: [[], [200, 0, 0, 140, 100, 420], ['img0'], []],
      };
      const extVec = vecMod.extractRawPageVectors(fakeOpList, fakeImgOps, 612, 792);
      check('extractRawPageVectors extracts embedded bitmap image bounding box',
        Array.isArray(extVec.images) && extVec.images.length === 1 &&
        extVec.images[0].x === 100 && extVec.images[0].y === 420 && extVec.images[0].w === 200 && extVec.images[0].h === 140,
        JSON.stringify(extVec.images)
      );

      const figWithImgLines = [
        { x1: 80, x2: 320, y: 560, thickness: 1 },
        { x1: 80, x2: 320, y: 520, thickness: 1 },
        { x1: 80, x2: 320, y: 420, thickness: 1 },
      ];
      const figWithImgGlyphs = [
        mkGlyph('A', 90, 540, 9), mkGlyph('10', 180, 540, 9), mkGlyph('20', 260, 540, 9),
        mkGlyph('B', 90, 480, 9), mkGlyph('30', 180, 480, 9), mkGlyph('40', 260, 480, 9),
        mkGlyph('C', 90, 440, 9), mkGlyph('50', 180, 440, 9), mkGlyph('60', 260, 440, 9),
      ];
      const vetoedCls = vecMod.classifyPageVectors(
        { hLines: figWithImgLines, vLines: [], rects: [], images: [{ x: 100, y: 430, w: 200, h: 120 }] },
        figWithImgGlyphs,
        612,
        792,
        10
      );
      check('Bitmap figure overlapping ruled box without Table caption is vetoed as table',
        vetoedCls.tableRegions.length === 0,
        `tableRegions=${vetoedCls.tableRegions.length}`
      );

      // 10c. Real-PDF unification checks (AOT p7, STM p1/p6, cycle p7)
      const aot7TableCards = aot7.paras.filter(p => p.chartMeta && p.chartMeta.absorbedIntoParaId === undefined);
      const aot7Absorbed = aot7.paras.filter(p => p.chartMeta && p.chartMeta.absorbedIntoParaId !== undefined);
      check('AOT p7 merges Table 1 caption + sub-title + both split sub-tables into 1 unified chart card',
        aot7TableCards.length === 1 &&
        aot7TableCards[0].chartMeta.label === 'Table 1' &&
        (aot7TableCards[0].chartMeta.absorbedTableIds || []).length === 2 &&
        aot7Absorbed.length === 3,
        JSON.stringify({ cards: aot7TableCards.length, absorbed: aot7Absorbed.length, ids: aot7TableCards[0]?.chartMeta?.absorbedTableIds })
      );

      const stm6TableCards = stm6.paras.filter(p => p.chartMeta && p.chartMeta.absorbedIntoParaId === undefined);
      const stm6Absorbed = stm6.paras.filter(p => p.chartMeta && p.chartMeta.absorbedIntoParaId !== undefined);
      check('STM p6 unifies 3 tables + 3 captions into exactly 3 table cards (0 orphan tables)',
        stm6TableCards.length === 3 && stm6Absorbed.length === 3 &&
        stm6TableCards.every(c => (c.chartMeta.absorbedTableIds || []).length === 1),
        JSON.stringify(stm6TableCards.map(c => c.chartMeta.label))
      );

      const stm1FigCard = stm1.paras.find(p => p.chartMeta && p.chartMeta.kind === 'figure' && p.chartMeta.absorbedIntoParaId === undefined);
      check('STM p1 Figure 1 extracts full bitmap cropRect & absorbs internal diagram label',
        Boolean(stm1FigCard && stm1FigCard.chartMeta.cropRect && stm1FigCard.chartMeta.cropRect.y0 < 240 &&
          (stm1FigCard.chartMeta.figureLabels || []).some(l => l.includes('First'))),
        JSON.stringify(stm1FigCard && { crop: stm1FigCard.chartMeta.cropRect, labels: stm1FigCard.chartMeta.figureLabels })
      );

      const cyc7 = await solveReal(cycPath, 7);
      const cyc7Cards = cyc7.paras.filter(p => p.chartMeta && p.chartMeta.absorbedIntoParaId === undefined);
      check('cycle p7 merges dual-caption Table 3 / Table 4 and Table 5 cleanly into 2 cards',
        cyc7Cards.length === 2 && cyc7Cards.some(c => c.chartMeta.label === 'Table 3 / Table 4' && (c.chartMeta.absorbedTableIds || []).length === 2),
        JSON.stringify(cyc7Cards.map(c => ({ label: c.chartMeta.label, absorbed: c.chartMeta.absorbedTableIds })))
      );

      // 10d. Backend Chart Prompt Quality (concise, natural, non-template, forbids raw table copy)
      const tblPrompt = translatorMod.buildChartExplainPrompt(
        { kind: 'table', label: 'Table 1', captionText: 'Table 1: Quantitative results on DAVIS.', tableMarkdown: '| Method | J&F |\n| --- | --- |\n| Ours | 85.4 |', page: 7 },
        true,
        '简体中文'
      );
      const figPrompt = translatorMod.buildChartExplainPrompt(
        { kind: 'figure', label: 'Figure 2', captionText: 'Figure 2: Architecture overview.', figureLabels: ['Encoder', 'Decoder', '(a) Overview'], page: 4 },
        true,
        '简体中文'
      );
      check('buildChartExplainPrompt is natural, concise, non-template and forbids raw table copy',
        tblPrompt.systemInstruction.includes('不要把原表整张照抄成大表格') &&
        tblPrompt.systemInstruction.includes('不必套用死板的分节模板') &&
        !tblPrompt.systemInstruction.includes('### 核心目的与结论') &&
        tblPrompt.userPrompt.includes('Table 1') &&
        figPrompt.systemInstruction.includes('图面内容与图注') &&
        figPrompt.userPrompt.includes('以图片为准') &&
        figPrompt.userPrompt.includes('Encoder')
      );

      // 10e. DeepSeek endpoint auto-resolves to deepseek-flash (V4.1 Flash) for vision
      const visionMod = loadWithVscodeStub(compileTs('src/visionService.ts', 'verify_vision.cjs'));
      const origGetCfg = vscodeStub.workspace.getConfiguration;
      vscodeStub.workspace.getConfiguration = () => ({
        get: (k, d) => ({
          apiEndpoint: 'https://api.deepseek.com/v1',
          apiKey: 'sk-test-ds',
          modelName: 'deepseek-chat',
          aiModel: '',
          visionApiEndpoint: '',
          visionApiKey: '',
          visionModel: ''
        })[k] ?? d
      });
      const dsVision = visionMod.resolveVisionProviderConfig();
      vscodeStub.workspace.getConfiguration = origGetCfg;
      check('DeepSeek endpoint automatically resolves vision/chart model to deepseek-flash (V4.1 Flash)',
        dsVision.isConfigured === true && dsVision.model === 'deepseek-flash',
        JSON.stringify({ ok: dsVision.isConfigured, model: dsVision.model })
      );

      // 10f. PageArchive & PdfExport preserve & export chartExplanation
      const mergedChartArch = archiveMod.mergeArchivedParagraphs(
        [{ id: 0, type: 'caption', cleanText: 'Table 1: Test', chartExplanation: 'Ours 在基准上提升 +4.2%', chartLabel: 'Table 1', chartKind: 'table' }],
        [{ id: 0, type: 'caption', cleanText: 'Table 1: Test' }]
      );
      check('mergeArchivedParagraphs preserves chartExplanation, chartLabel & chartKind',
        mergedChartArch[0].chartExplanation === 'Ours 在基准上提升 +4.2%' &&
        mergedChartArch[0].chartLabel === 'Table 1' &&
        mergedChartArch[0].chartKind === 'table'
      );

      // 10g. Viewer UI wiring: ZERO Excel table grid & ZERO noisy "AI 智能解读" badges
      const viewerSrc10 = fs.readFileSync(path.join(ROOT, 'media', 'viewer.js'), 'utf-8');
      const cssSrc10 = fs.readFileSync(path.join(ROOT, 'media', 'viewer.css'), 'utf-8');
      const providerSrc10 = fs.readFileSync(path.join(ROOT, 'src', 'pdfEditorProvider.ts'), 'utf-8');
      const pkgJson10 = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
      check('Viewer removes Excel table grid & noisy AI 智能 badges while rendering chart explanation cards',
        !viewerSrc10.includes('class="card-structured-table"') &&
        !viewerSrc10.includes('AI 智能解读') &&
        !viewerSrc10.includes('AI 表格解读') &&
        !viewerSrc10.includes('AI 图表解读') &&
        /function renderCardChartExplainHtml\(/.test(viewerSrc10) &&
        /function triggerChartExplain\(/.test(viewerSrc10) &&
        /type:\s*'requestChartExplain'/.test(viewerSrc10) &&
        /case\s+'requestChartExplain':/.test(providerSrc10) &&
        Boolean(pkgJson10.contributes.configuration.properties['academicReader.autoExplainCharts']) &&
        /\.trans-card-chart\b/.test(cssSrc10) &&
        /\.card-chart-explain-body\b/.test(cssSrc10) &&
        /\.chart-region-frame\b/.test(cssSrc10)
      );

      // ---------------------------------------------------------------------------
      // 11. Batch 11 — VLM Visual Chart Grounding, Framed Code Figure Sweep & Snake-Case Code Span Guard
      // ---------------------------------------------------------------------------
      console.log('\n[11] Batch 11 — VLM Visual Chart Grounding, Framed Code Figure Sweep & Snake-Case Code Span Guard');

      // 11a. Local framed code-comparison figure sweep (modeled after CaP-X Page 4 Figure 2)
      const mkPdfItem = (str, x, y, w, h, fontName) => ({
        str,
        width: w,
        height: h,
        fontName: fontName || 'F_BODY',
        transform: [h, 0, 0, h, x, y],
      });
      const codeFigItems = [
        mkPdfItem('Task: Lift the red cube', 235, 700, 140, 10, 'F_BODY'),
        mkPdfItem('# Code block 0', 85, 670, 90, 7.5, 'F_MONO'),
        mkPdfItem('import numpy as np', 85, 658, 105, 7.5, 'F_MONO'),
        mkPdfItem('# Step 1: Get a suitable grasp pose for the red cube.', 85, 640, 190, 7.5, 'F_MONO'),
        mkPdfItem('grasp_pos, grasp_quat = sample_grasp_pose("red cube")', 85, 628, 195, 7.5, 'F_MONO'),
        mkPdfItem('# Step 2: Open the gripper to prepare for grasping.', 85, 610, 185, 7.5, 'F_MONO'),
        mkPdfItem('open_gripper()', 85, 598, 80, 7.5, 'F_MONO'),
        mkPdfItem('# Step 4: Close the gripper to grasp the object.', 85, 550, 180, 7.5, 'F_MONO'),
        mkPdfItem('close_gripper()', 85, 538, 85, 7.5, 'F_MONO'),
        mkPdfItem('# Step 5: Lift the object up.', 85, 520, 120, 7.5, 'F_MONO'),
        mkPdfItem('High-Level', 155, 470, 50, 8.5, 'F_BODY'),
        mkPdfItem('# 1. Get current observation', 330, 670, 120, 7.5, 'F_MONO'),
        mkPdfItem('rgb, depth = get_observation()', 330, 658, 130, 7.5, 'F_MONO'),
        mkPdfItem('best_grasp_world = camera_pose @ best_grasp_cam', 330, 550, 175, 7.5, 'F_MONO'),
        mkPdfItem('Low-Level', 405, 470, 50, 8.5, 'F_BODY'),
        mkPdfItem('Figure 2. (Left) An example of code generated by Gemini-3-Pro for completing the task using high-level primitives.', 72, 446, 468, 8.5, 'F_BODY'),
        mkPdfItem('Pass@1 evaluates whether the agent successfully solves the robotic manipulation task within a single attempt.', 72, 405, 220, 9.5, 'F_BODY'),
        mkPdfItem('In these tiers, human-designed abstractions are replaced by their constituent low-level primitives in Python.', 320, 405, 220, 9.5, 'F_BODY'),
      ];
      const codeFigSolved = layoutMod.solveAcademicPageLayout({
        pageNum: 4,
        items: codeFigItems,
        spans: codeFigItems.map(() => null),
        pageW: 612,
        pageH: 792,
        fontNames: { F_BODY: 'Times-Roman', F_MONO: 'Courier-Regular' },
        rawGraphics: {
          hLines: [],
          vLines: [],
          rects: [
            { x: 75, y: 485, w: 220, h: 200 },
            { x: 315, y: 485, w: 220, h: 200 },
          ],
          images: [],
        },
        splitBlockFormula: true,
      });
      const fig2Card = codeFigSolved.paras.find((p) => p.chartMeta && p.chartMeta.kind === 'figure' && p.chartMeta.absorbedIntoParaId === undefined);
      const leakedCodeBody = codeFigSolved.paras.filter(
        (p) => p.type === 'body' && !(p.chartMeta && p.chartMeta.absorbedIntoParaId !== undefined) && /Step 1|Code block|open_gripper|best_grasp/i.test(p.cleanText)
      );
      check('Framed code figure (CaP-X p4 style) sweeps full top-to-bottom cropRect with 0 leaked code body paragraphs',
        Boolean(fig2Card && fig2Card.chartMeta.cropRect && fig2Card.chartMeta.cropRect.y0 <= 96 && fig2Card.chartMeta.cropRect.y1 >= 340 && leakedCodeBody.length === 0),
        JSON.stringify({ crop: fig2Card && fig2Card.chartMeta.cropRect, leaked: leakedCodeBody.map((p) => p.cleanText) })
      );

      // 11b. parseVisionChartLocateResponse parses clean, fenced, 0..1, inverted & deduplicates
      const parsedCharts1 = translatorMod.parseVisionChartLocateResponse(
        '```json\n{"charts":[{"kind":"figure","label":"Figure 2","box":[110,95,890,565]},{"kind":"figure","label":"Fig. 2","box":[112,96,888,564]},{"kind":"table","label":"Table 1","box":[0.1,0.6,0.9,0.88]},{"kind":"figure","label":"Noise","box":[10,10,25,18]}]}\n```'
      );
      const parsedCharts2 = translatorMod.parseVisionChartLocateResponse(
        '{"charts":[{"kind":"figure","label":"Figure 3","box":[880,550,120,100]}]}'
      );
      check('parseVisionChartLocateResponse handles fences, 0..1 scaling, inverted coords, noise filtering & IoU dedup',
        parsedCharts1.length === 2 &&
        parsedCharts1[0].kind === 'figure' && parsedCharts1[0].label === 'Figure 2' && parsedCharts1[0].box[1] === 95 &&
        parsedCharts1[1].kind === 'table' && parsedCharts1[1].box[0] === 100 && parsedCharts1[1].box[3] === 880 &&
        parsedCharts2.length === 1 && parsedCharts2[0].box[0] === 120 && parsedCharts2[0].box[1] === 100 && parsedCharts2[0].box[2] === 880 && parsedCharts2[0].box[3] === 550,
        JSON.stringify({ parsedCharts1, parsedCharts2 })
      );

      // 11c. notesStorage parseStoredData preserves chartExplanations & visionCharts across reload
      const osMod = require('os');
      const storageMod = loadWithVscodeStub(compileTs('src/notesStorage.ts', 'verify_storage.cjs'));
      const tmpStorageDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'apr-storage-'));
      const storageMgr = new storageMod.NotesStorageManager({ globalStorageUri: { fsPath: tmpStorageDir } });
      const fakePdfUri = { fsPath: path.join(tmpStorageDir, 'CaP-X.pdf') };
      fs.writeFileSync(fakePdfUri.fsPath, 'PDF');
      await storageMgr.savePaperData(fakePdfUri, {
        pdfPath: fakePdfUri.fsPath,
        pdfName: 'CaP-X.pdf',
        lastOpened: Date.now(),
        annotations: [],
        translations: {},
        chartExplanations: { chart3vg_4_abc: { text: '完整解读', model: 'deepseek-flash', usedVision: true, at: 123 } },
        visionCharts: { '4': { charts: [{ kind: 'figure', label: 'Figure 2', box: [110, 95, 890, 565] }], model: 'deepseek-flash', at: 123 } }
      });
      const reloadedData = await storageMgr.loadPaperData(fakePdfUri);
      fs.rmSync(tmpStorageDir, { recursive: true, force: true });
      check('NotesStorageManager persists & reloads both chartExplanations and visionCharts',
        Boolean(reloadedData.chartExplanations && reloadedData.chartExplanations.chart3vg_4_abc && reloadedData.chartExplanations.chart3vg_4_abc.text === '完整解读') &&
        Boolean(reloadedData.visionCharts && reloadedData.visionCharts['4'] && reloadedData.visionCharts['4'].charts.length === 1 && reloadedData.visionCharts['4'].charts[0].label === 'Figure 2'),
        JSON.stringify({ ce: reloadedData.chartExplanations, vc: reloadedData.visionCharts })
      );

      // 11d. Viewer applyVisionChartBoxes snapping, absorption & synthetic chart + snake_case code guard
      const vm = require('vm');
      const extractFn = (src, name) => {
        const idx = src.indexOf(`function ${name}(`);
        if (idx < 0) throw new Error(`Function ${name} not found in viewer.js`);
        let depth = 0;
        let started = false;
        for (let i = idx; i < src.length; i++) {
          if (src[i] === '{') { depth++; started = true; }
          else if (src[i] === '}') {
            depth--;
            if (started && depth === 0) return src.slice(idx, i + 1);
          }
        }
        throw new Error(`Unclosed function ${name}`);
      };
      const viewerSandbox = {
        pageV2SolvedCache: new Map([[4, { pageW: 612, pageH: 792 }]]),
        getV2: () => layoutMod,
      };
      const viewerFnsCode = [
        extractFn(viewerSrc10, 'isAbsorbedChartPara'),
        extractFn(viewerSrc10, 'resolveChartMeta'),
        extractFn(viewerSrc10, 'isChartExplainPara'),
        extractFn(viewerSrc10, 'normalizeChartLabelKey'),
        extractFn(viewerSrc10, 'applyVisionChartBoxes'),
        extractFn(viewerSrc10, 'decodeMathEntities'),
        extractFn(viewerSrc10, 'looksLikeMathCodeSpan'),
      ].join('\n\n');
      vm.runInNewContext(viewerFnsCode, viewerSandbox);

      const testParas = [
        { id: 0, type: 'body', cleanText: '# Code block 0\ngrasp_pos = sample_grasp_pose("red cube")', minX: 80, maxX: 280, minY: 560, maxY: 690 },
        { id: 1, type: 'caption', cleanText: 'Figure 2. Code comparison between high-level and low-level.', minX: 72, maxX: 540, minY: 420, maxY: 455, chartMeta: { kind: 'figure', label: 'Figure 2', captionText: 'Figure 2. Code comparison.', figureLabels: [], cropRect: { x0: 70, y0: 330, x1: 542, y1: 376 } } },
        { id: 2, type: 'body', cleanText: 'Pass@1 evaluates robotic manipulation across multiple benchmark tiers.', minX: 72, maxX: 295, minY: 220, maxY: 395 },
      ];
      const vApplied = viewerSandbox.applyVisionChartBoxes(
        4,
        testParas,
        [
          { kind: 'figure', label: 'Figure 2', box: [110, 95, 890, 475] },
          { kind: 'figure', label: 'Uncaptioned Diagram', box: [550, 520, 920, 720] },
        ],
        { pageW: 612, pageH: 792 }
      );
      const fig2After = testParas.find((p) => p.id === 1);
      const leakedAfter = testParas.find((p) => p.id === 0);
      const proseAfter = testParas.find((p) => p.id === 2);
      const synthAfter = testParas.find((p) => p.chartMeta && p.chartMeta.label === 'Uncaptioned Diagram');
      check('applyVisionChartBoxes expands Figure 2 cropRect, absorbs leaked code para, preserves prose & adds uncaptioned chart',
        vApplied.absorbedIds.includes(0) &&
        !vApplied.absorbedIds.includes(2) &&
        fig2After.chartMeta.visionGrounded === true &&
        fig2After.chartMeta.cropRect.y0 <= 78 &&
        fig2After.chartMeta.cropRect.y1 >= 372 &&
        leakedAfter.chartMeta.absorbedIntoParaId === 1 &&
        !proseAfter.chartMeta &&
        Boolean(synthAfter && synthAfter.chartMeta.visionGrounded === true),
        JSON.stringify({ vApplied, fig2Crop: fig2After.chartMeta.cropRect, leakedMeta: leakedAfter.chartMeta, hasSynth: Boolean(synthAfter) })
      );

      // 11e. looksLikeMathCodeSpan rejects snake_case code spans (including HTML-escaped quotes) while keeping real math
      const codeSpans = [
        'sample_grasp_pose(&quot;red cube&quot;)',
        'open_gripper()',
        'goto_pose(..., z_approach = 0.1)',
        'close_gripper()',
        'lift_pos',
        'get_observation()',
        'np.argmax(scores)',
        'best_grasp_world = camera_pose @ best_grasp_cam',
        'R.from_matrix(target_rot).as_quat()',
      ];
      const mathSpans = ['W_K', 'X^l W^l', 'Q ∈ R^{HW×C}', "V' = AttID(Q, K, V, Y | D)", 'x_{min}', '\\alpha_t'];
      const badCode = codeSpans.filter((s) => viewerSandbox.looksLikeMathCodeSpan(s));
      const badMath = mathSpans.filter((s) => !viewerSandbox.looksLikeMathCodeSpan(s));
      check('looksLikeMathCodeSpan keeps all snake_case/API code spans as code while preserving real math spans',
        badCode.length === 0 && badMath.length === 0 &&
        /case\s+'requestVisionChartLocate':/.test(providerSrc10) &&
        Boolean(pkgJson10.contributes.configuration.properties['academicReader.visionChartLocate']),
        JSON.stringify({ badCode, badMath })
      );

      // 11f. Page-1 multi-column superscript author list (CaP-X p1 style) is NEVER classified as a data table
      const capxP1Items = [
        mkPdfItem('CaP-X: A Framework for Benchmarking and', 150, 710, 310, 15, 'F_BOLD'),
        mkPdfItem('Improving Coding Agents for Robot Manipulation', 135, 690, 340, 15, 'F_BOLD'),
        // Row 1 authors + floating superscript affiliation numbers
        mkPdfItem('Letian Fu', 70, 640, 48, 9.5, 'F_BOLD'), mkPdfItem('*1,2', 118, 643.8, 16, 6.2, 'F_BODY'),
        mkPdfItem('Justin Yu', 148, 640, 46, 9.5, 'F_BOLD'), mkPdfItem('*2', 194, 643.8, 10, 6.2, 'F_BODY'),
        mkPdfItem('Karim El-Refai', 216, 640, 68, 9.5, 'F_BOLD'), mkPdfItem('*2', 284, 643.8, 10, 6.2, 'F_BODY'),
        mkPdfItem('Ethan Kou', 306, 640, 50, 9.5, 'F_BOLD'), mkPdfItem('*2', 356, 643.8, 10, 6.2, 'F_BODY'),
        mkPdfItem('Haoru Xue', 378, 640, 50, 9.5, 'F_BOLD'), mkPdfItem('*1,2', 428, 643.8, 16, 6.2, 'F_BODY'),
        mkPdfItem('Huang Huang', 456, 640, 62, 9.5, 'F_BOLD'), mkPdfItem('3', 518, 643.8, 6, 6.2, 'F_BODY'),
        // Row 2 authors + floating superscript affiliation numbers
        mkPdfItem('Guanzhi Wang', 70, 624, 64, 9.5, 'F_BOLD'), mkPdfItem('1', 134, 627.8, 6, 6.2, 'F_BODY'),
        mkPdfItem('Dantong Niu', 152, 624, 58, 9.5, 'F_BOLD'), mkPdfItem('1,2', 210, 627.8, 12, 6.2, 'F_BODY'),
        mkPdfItem('Fei-Fei Li', 236, 624, 46, 9.5, 'F_BOLD'), mkPdfItem('3', 282, 627.8, 6, 6.2, 'F_BODY'),
        mkPdfItem('Guanya Shi', 304, 624, 54, 9.5, 'F_BOLD'), mkPdfItem('4', 358, 627.8, 6, 6.2, 'F_BODY'),
        mkPdfItem('Jiajun Wu', 378, 624, 48, 9.5, 'F_BOLD'), mkPdfItem('3', 426, 627.8, 6, 6.2, 'F_BODY'),
        mkPdfItem('Shankar Sastry', 446, 624, 66, 9.5, 'F_BOLD'), mkPdfItem('2', 512, 627.8, 6, 6.2, 'F_BODY'),
        // Row 3 authors
        mkPdfItem('Ken Goldberg', 210, 608, 64, 9.5, 'F_BOLD'), mkPdfItem('†2', 274, 611.8, 10, 6.2, 'F_BODY'),
        mkPdfItem('Linxi "Jim" Fan', 298, 608, 76, 9.5, 'F_BOLD'), mkPdfItem('†1', 374, 611.8, 10, 6.2, 'F_BODY'),
        // Abstract below
        mkPdfItem('Abstract', 148, 560, 44, 11, 'F_BOLD'),
        mkPdfItem('Code-as-Policy (CaP) is a paradigm in which a language or vision-language model generates executable robot control programs.', 70, 542, 220, 9.5, 'F_BODY'),
        mkPdfItem('Together, CaP-X provides an open-access platform for advancing embodied coding agents.', 320, 542, 220, 9.5, 'F_BODY'),
      ];
      const capxP1Solved = layoutMod.solveAcademicPageLayout({
        pageNum: 1,
        items: capxP1Items,
        spans: capxP1Items.map(() => null),
        pageW: 612,
        pageH: 792,
        fontNames: { F_BODY: 'Times-Roman', F_BOLD: 'Times-Bold' },
        rawGraphics: {
          hLines: [{ x1: 70, x2: 540, y: 668, thickness: 1 }],
          vLines: [],
          rects: [],
          images: [],
        },
        splitBlockFormula: true,
      });
      const capxP1Tables = capxP1Solved.paras.filter((p) => p.type === 'table' || (p.chartMeta && p.chartMeta.kind === 'table'));
      const capxP1Meta = capxP1Solved.paras.filter((p) => p.type === 'metadata');
      check('Page-1 multi-column superscript author list (CaP-X p1 style) becomes metadata and NEVER a data table',
        capxP1Tables.length === 0 && capxP1Meta.some((p) => p.cleanText.includes('Letian Fu')),
        JSON.stringify({ tables: capxP1Tables.map((p) => p.cleanText), meta: capxP1Meta.map((p) => p.cleanText) })
      );

      // 11g. retryTransientLlm automatically retries HTTP 503 server error and succeeds
      const llmMod = loadWithVscodeStub(compileTs('src/llmClient.ts', 'verify_llm.cjs'));
      let retryTries = 0;
      const retryRes = await translatorMod.retryTransientLlm(
        async () => {
          retryTries++;
          if (retryTries < 2) {
            throw new llmMod.LlmError({ kind: 'server', status: 503, model: 'deepseek-flash', apiMessage: 'HTTP 503' });
          }
          return 'ok-after-503';
        },
        { maxRetries: 2, delaysMs: [10, 10] }
      );
      check('retryTransientLlm automatically retries transient HTTP 503 and recovers cleanly',
        retryRes === 'ok-after-503' && retryTries === 2,
        JSON.stringify({ retryRes, retryTries })
      );

      // ---------------------------------------------------------------------------
      // 12. Batch 12 — Author-Year References / URLs & Table Bottom-Row / Gutter Snapping (v2.1.0)
      // ---------------------------------------------------------------------------
      console.log('\n[12] Batch 12 — Author-Year References / URLs & Table Bottom-Row / Gutter Snapping');

      // 12a. Author-year bibliography entries & URL-heavy refs pass quality gate cleanly while untranslated prose is still caught
      const refTranslator = new translatorMod.PaperTranslator(() => {});
      const refSamples = [
        'AI, M. Kimi-k2-instruct (revision 2f7e011), 2025. URL https://huggingface.co/moonshotai/Kimi-K2-Instruct.',
        'Ahn, M., Dwibedi, D., Finn, C., Arenas, M. G., Gopalakrishnan, K., Hausman, K. AutoRT: Embodied foundation models for large scale orchestration of robotic agents. arXiv preprint arXiv:2401.12963, 2024. URL https://arxiv.org/abs/2401.12963.',
        'Anthropic. Introducing claude haiku 4.5. https://www.anthropic.com/news/claude-haiku-4-5, Oct 2025a. Announcement of Claude Haiku 4.5.',
        'H., Vanhoucke, V., Vega, S., Vuong, Q., Watkins, C., Welker, S. Do as I can, not as I say: Grounding language in robotic affordances. In Conference on Robot Learning (CoRL), 2022. URL https://arxiv.org/abs/2204.01691.',
        'Brown, T., Mann, B., Ryder, N., Subbiah, M., Kaplan, J. D., et al. Language models are few-shot learners. Advances in Neural Information Processing Systems, 33: 1877-1901, 2020.',
      ];
      const failedRefGate = refSamples.filter((src) => refTranslator.checkTranslationSanity(src, src, 'zh-CN') !== null);
      const urlZhOk =
        refTranslator.checkTranslationSanity(
          'Project page: https://capgym.github.io/long-path/to/benchmark-assets',
          '项目主页：https://capgym.github.io/long-path/to/benchmark-assets',
          'zh-CN'
        ) === null;
      const normalProseBlocked =
        refTranslator.checkTranslationSanity(
          'LIBERO-PRO (Zhou et al., 2025) evaluates performance of OpenVLA across multiple manipulation tasks under initial position perturbations.',
          'LIBERO-PRO (Zhou et al., 2025) evaluates performance of OpenVLA across multiple manipulation tasks under initial position perturbations.',
          'zh-CN'
        ) !== null;
      check('Author-year references & URLs pass translation sanity gate while untranslated body prose stays blocked',
        failedRefGate.length === 0 && urlZhOk && normalProseBlocked,
        JSON.stringify({ failedRefGate, urlZhOk, normalProseBlocked })
      );

      // 12b. applyVisionChartBoxes preserves absorbed table bottom row (CaP-Agent0), snaps to PDF hLine, clamps to two-column gutter & respects Table 3 below
      const twoColSandbox = {
        pageV2SolvedCache: new Map([[
          8,
          {
            pageW: 612,
            pageH: 792,
            twoColumn: true,
            gutterX: 306,
            vectors: {
              hLines: [
                { x1: 72, x2: 292, y: 792 - 220, thickness: 1 },
                { x1: 72, x2: 292, y: 792 - 310, thickness: 1 }, // bottom booktabs rule right under CaP-Agent0
              ],
              rects: [],
              images: [],
            },
          },
        ]]),
        getV2: () => layoutMod,
      };
      vm.runInNewContext(viewerFnsCode, twoColSandbox);
      const t2Paras = [
        {
          id: 10,
          type: 'caption',
          cleanText: 'Table 2. LIBERO-PRO performance of OpenVLA and CaP-Agent0.',
          minX: 72,
          maxX: 292,
          minY: 792 - 208,
          maxY: 792 - 120,
          chartMeta: {
            kind: 'table',
            label: 'Table 2',
            captionText: 'Table 2. LIBERO-PRO performance of OpenVLA and CaP-Agent0.',
            absorbedTableIds: [11],
            tableMarkdown: '| Method | Pos | Task |\n| --- | --- | --- |\n| CaP-Agent0 | 0.22 | 0.18 |',
            cropRect: { x0: 66, y0: 114, x1: 298, y1: 314 },
          },
        },
        {
          id: 11,
          type: 'table',
          cleanText: '| Method | Pos | Task |\n| CaP-Agent0 | 0.22 | 0.18 |',
          minX: 72,
          maxX: 292,
          minY: 792 - 308,
          maxY: 792 - 220,
          chartMeta: {
            kind: 'table',
            label: 'Table 2',
            captionText: 'Table 2. LIBERO-PRO performance of OpenVLA and CaP-Agent0.',
            absorbedIntoParaId: 10,
            cropRect: { x0: 68, y0: 216, x1: 296, y1: 312 },
          },
        },
        {
          id: 12,
          type: 'caption',
          cleanText: 'Table 3. Results on BEHAVIOR (Li et al., 2024) Tasks',
          minX: 72,
          maxX: 292,
          minY: 792 - 344,
          maxY: 792 - 328,
          chartMeta: { kind: 'table', label: 'Table 3', captionText: 'Table 3. Results on BEHAVIOR Tasks', cropRect: { x0: 68, y0: 324, x1: 296, y1: 420 } },
        },
      ];
      // Simulate VLM returning slightly short bottom (y1=292 cutting off CaP-Agent0) and slight right-column bleed (x1=316 > gutterX=306)
      twoColSandbox.applyVisionChartBoxes(
        8,
        t2Paras,
        [{ kind: 'table', label: 'Table 2', box: [110, 145, 516, 369] }], // x1≈316, y1≈292
        { pageW: 612, pageH: 792 }
      );
      const t2Crop = t2Paras[0].chartMeta.cropRect;
      check('Table 2 vision box keeps full absorbed bottom row (CaP-Agent0), snaps to gutter & never enters Table 3',
        t2Crop.y1 >= 310 && t2Crop.y1 <= 326 && t2Crop.x1 <= 305 && t2Crop.y0 <= 120,
        JSON.stringify(t2Crop)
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
