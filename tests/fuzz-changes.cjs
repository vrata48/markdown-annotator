/* Fuzz "changes since the last reload" in a real browser: random annotated
 * documents, random rewrites of them (words, blocks, list items, table cells
 * and rows, annotations coming and going), then the reload path the app takes
 * (noteReload + render) and these invariants, each a hard failure:
 *
 *  structure   with the marks stripped, the DOM is the unmarked render
 *  placement   no mark sits where HTML does not allow one (a span in a <tr>…)
 *  old-text    every reworded block reads as its old text once new words are
 *              dropped and removed ones put back; every removed block is one
 *              the old version had; and old words are neither lost nor doubled
 *  count       no text difference ⇔ no changes
 *  selection   a selection maps to the same source range with marks on and off
 *  toggle      hiding the marks leaves none behind
 *
 * Run: node tests/fuzz-changes.cjs [seed] [iterations] [samples] */
const { chromium } = require('playwright-core');
const { createStaticServer, browserExecutable } = require('./lib/static-server.cjs');

let seed = Number(process.argv[2] || 1);
const ITER = Number(process.argv[3] || 400);
const SAMPLES = Number(process.argv[4] || 3);
function rnd() { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let x = Math.imul(seed ^ seed >>> 15, 1 | seed); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296; }
const int = (n) => Math.floor(rnd() * n);
const pick = (arr) => arr[int(arr.length)];
const chance = (p) => rnd() < p;

const WORDS = ['fix', 'version', 'release', 'clone', 'the', 'repo', 'and', 'run', 'it', 'now', 'Harness', 'ticket', 'API', 'user', 'data', 'note', 'first', 'second', 'later', 'default', 'value', 'config', 'file', 'path', 'e.g.', 'v2', 'x86_64', 'don’t', 'naïve', 'čeština', 'žluťoučký', 'kůň', '日本語', '🙂', '12.26.10', '10', '2', '3', '2026', 'foo_bar', 'foo-bar', 'a/b', '50%', '$5', '#tag', '@name', 'x=y', '(paren)', '[sq]', '<angle>', 'semi;', 'colon:', "it's", 'dots...', 'http://example.com', 'hodiny', 'hodin', 'minut'];

function atom() {
  const r = rnd();
  const w = pick(WORDS);
  if (r < 0.05) return '**' + w + ' ' + pick(WORDS) + '**';
  if (r < 0.08) return '*' + w + '*';
  if (r < 0.11) return '`' + w + '`';
  if (r < 0.14) return '[' + w + '](http://x.y/z)';
  if (r < 0.16) return '~~' + w + '~~';
  if (r < 0.20) return '{>> ' + pick(WORDS) + ' ' + pick(WORDS) + ' <<}';
  if (r < 0.24) return '{== ' + w + ' ==}{>> ' + pick(WORDS) + ' <<}';
  if (r < 0.26) return '{~~' + w + '~>' + pick(WORDS) + '~~}';
  if (r < 0.27) return '{--' + w + '--}';
  if (r < 0.28) return '{++' + w + '++}';
  return w;
}
const atoms = (min, max) => Array.from({ length: min + int(max - min + 1) }, atom);

function block() {
  const r = rnd();
  if (r < 0.34) return { type: 'p', a: atoms(1, 14) };
  if (r < 0.44) return { type: 'h', level: 1 + int(3), a: atoms(1, 5) };
  if (r < 0.62) return { type: 'list', ordered: chance(0.3), items: Array.from({ length: 1 + int(5) }, item) };
  if (r < 0.70) return { type: 'quote', paras: Array.from({ length: 1 + int(2) }, () => atoms(1, 9)) };
  if (r < 0.86) { const cols = 2 + int(3); return { type: 'table', cols, head: Array.from({ length: cols }, () => atoms(1, 2)), rows: Array.from({ length: 1 + int(4) }, () => row(cols)) }; }
  if (r < 0.95) return { type: 'code', lang: pick(['', 'js', 'text']), lines: Array.from({ length: 1 + int(4) }, () => Array.from({ length: 1 + int(5) }, () => pick(WORDS))) };
  if (r < 0.975) return { type: 'html', rows: Array.from({ length: 1 + int(3) }, () => row(2)) };
  if (r < 0.99) return { type: 'mermaid', edges: Array.from({ length: 1 + int(4) }, edge) };
  return { type: 'hr' };
}
function edge() { return pick(['A', 'B', 'C', 'D', 'E']) + ' --> ' + pick(['F', 'G', 'H', 'I']); }
function item() { return { a: atoms(1, 7), kids: chance(0.25) ? Array.from({ length: 1 + int(3) }, () => ({ a: atoms(1, 5), kids: [] })) : [] }; }
function row(cols) { return Array.from({ length: cols }, () => atoms(1, 3)); }
const cell = (a) => a.join(' ').replace(/\|/g, '/');

function source(blocks, nl) {
  return blocks.map((b) => {
    if (b.type === 'p') return b.a.join(' ');
    if (b.type === 'h') return '#'.repeat(b.level) + ' ' + b.a.join(' ');
    if (b.type === 'quote') return b.paras.map(p => '> ' + p.join(' ')).join(nl + '>' + nl);
    if (b.type === 'hr') return '---';
    if (b.type === 'html') return '<table>' + nl + b.rows.map(r => '<tr style="background: #fee" onclick="x()">' + r.map(c => '<td class="ann-wrap">' + c.join(' ') + '</td>').join('') + '</tr>').join(nl) + nl + '</table>';
    if (b.type === 'mermaid') return '```mermaid' + nl + 'flowchart LR' + nl + b.edges.map(e => '  ' + e).join(nl) + nl + '```';
    if (b.type === 'code') return '```' + b.lang + nl + b.lines.map(l => l.join(' ')).join(nl) + nl + '```';
    if (b.type === 'list') {
      return b.items.map((it, i) => (b.ordered ? (i + 1) + '.' : '-') + ' ' + it.a.join(' ') +
        it.kids.map(k => nl + '   - ' + k.a.join(' ')).join('')).join(nl);
    }
    const line = (cells) => '| ' + cells.map(cell).join(' | ') + ' |';
    return [line(b.head), '| ' + b.head.map(() => '---').join(' | ') + ' |'].concat(b.rows.map(line)).join(nl);
  }).join(nl + nl) + nl;
}

// One rewrite of a run of words: what an LLM does to a sentence.
function editAtoms(a) {
  const n = 1 + int(3);
  for (let k = 0; k < n; k++) {
    const r = rnd(), i = int(a.length);
    if (r < 0.35) a[i] = atom();
    else if (r < 0.60) a.splice(i, 0, atom());
    else if (r < 0.80 && a.length > 1) a.splice(i, 1);
    else if (r < 0.90) a.splice(i, 0, ...atoms(2, 6));
    else a.splice(0, a.length, ...atoms(1, 8));  // rewritten from scratch
  }
}
const isAnn = (s) => /^\{(>>|==)/.test(s);
// Every run of words in a block, so a mutation can pick one.
function runs(b) {
  if (b.type === 'p' || b.type === 'h') return [b.a];
  if (b.type === 'quote') return b.paras;
  if (b.type === 'list') return b.items.flatMap(it => [it.a].concat(it.kids.map(k => k.a)));
  if (b.type === 'table') return b.head.concat(b.rows.flat());
  if (b.type === 'html') return b.rows.flat();
  return [];
}

function mutate(blocks) {
  const out = JSON.parse(JSON.stringify(blocks));
  const ops = int(7);
  for (let k = 0; k < ops; k++) {
    const r = rnd();
    const i = int(out.length), b = out[i];
    if (r < 0.40) { const rs = runs(b); if (rs.length) editAtoms(pick(rs)); else if (b.type === 'code') pick(b.lines).splice(0, 1, pick(WORDS), pick(WORDS)); else if (b.type === 'mermaid') { if (chance(0.5) || b.edges.length < 2) b.edges.splice(int(b.edges.length + 1), 0, edge()); else b.edges.splice(int(b.edges.length), 1, ...(chance(0.5) ? [edge()] : [])); } }
    else if (r < 0.50) out.splice(i, 0, block());
    else if (r < 0.58 && out.length > 1) out.splice(i, 1);
    else if (r < 0.63 && out.length > 1) { out.splice(i, 1); out.splice(int(out.length + 1), 0, b); }
    else if (r < 0.73 && b.type === 'list') { if (chance(0.5) || b.items.length < 2) b.items.splice(int(b.items.length + 1), 0, item()); else b.items.splice(int(b.items.length), 1); }
    else if (r < 0.83 && b.type === 'table') { if (chance(0.5) || b.rows.length < 2) b.rows.splice(int(b.rows.length + 1), 0, row(b.cols)); else b.rows.splice(int(b.rows.length), 1); }
    else if (r < 0.87 && b.type === 'table') { b.cols++; b.head.push(atoms(1, 2)); b.rows.forEach(rw => rw.push(atoms(1, 3))); }
    else if (r < 0.93) {
      // The reviewer's comments were dealt with: they go, the words stay.
      for (const run of out.flatMap(runs)) {
        for (let j = run.length - 1; j >= 0; j--) {
          if (!isAnn(run[j])) continue;
          const kept = /^\{== (.*) ==\}/.exec(run[j]);
          if (kept) run[j] = kept[1]; else if (run.length > 1) run.splice(j, 1);
        }
      }
    } else { const rs = runs(b); if (rs.length) pick(rs).push('{>> ' + pick(WORDS) + ' <<}'); }
  }
  return out;
}

const server = createStaticServer();
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: browserExecutable(), headless: true, args: ['--disable-gpu'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const stats = {};
  const reports = [];
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => typeof markdownit === 'function' && typeof window.AnnotatorCore === 'object' && typeof render === 'function');
    await page.evaluate(() => { changesShown = true; });  // off by default in the app
    await page.evaluate(() => { state.fileOpen = true; document.body.classList.add('file-open'); });

    for (let it = 0; it < ITER; it++) {
      const nl = chance(0.15) ? '\r\n' : '\n';
      const blocks = Array.from({ length: 1 + int(8) }, block);
      const A = source(blocks, nl), B = source(mutate(blocks), nl);
      const picks = Array.from({ length: 4 }, () => [rnd(), rnd()]);
      const result = await page.evaluate(({ A, B, brief, picks }) => {
        const fails = [];
        const tokens = (t) => (t.match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || []);
        const SKIP = '.ann-comment-badge, .ann-edit-controls, button';
        const texts = () => { const out = []; const w = document.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT); while (w.nextNode()) out.push(w.currentNode); return out; };
        // A selection by character offsets into the content's text, which is
        // the same with marks on and off.
        const select = (from, to) => {
          const range = document.createRange();
          let pos = 0, set = false;
          for (const n of texts()) {
            const end = pos + n.data.length;
            if (!set && from < end) { range.setStart(n, from - pos); set = true; }
            if (set && to <= end) { range.setEnd(n, to - pos); break; }
            pos = end;
          }
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          const ctx = getSelectionContext();
          return JSON.stringify(ctx ? { text: ctx.text, before: ctx.beforeCtx, after: ctx.afterCtx, map: mapSelectionRange(ctx) } : null);
        };

        state.rawMarkdown = brief ? AnnotatorCore.syncReviewBrief(A) : A;
        render({ fresh: true });
        const before = state.rawMarkdown;
        state.rawMarkdown = B;
        noteReload(before);
        render();
        // The new version's blocks, taken the way the app takes the old one's.
        const unitsOf = (src) => changeUnits(new DOMParser().parseFromString(renderHtml(src), 'text/html').body)
          .map(el => tokens(unitTextNodes(el).map(n => n.data).join('')).join(' ')).filter(Boolean);
        const now = unitsOf(state.rawMarkdown);
        // An identical rewrite is no reload at all: nothing to compare against.
        const base = changeBaseUnits ? changeBaseUnits.map(u => tokens(u.text).join(' ')) : now;
        const baseSet = new Set(base);
        const count = changeCount;

        // placement
        contentEl.querySelectorAll('span.chg-ins, span.chg-del, div.chg-removed, tr.chg-removed').forEach((el) => {
          if (/^(TR|TBODY|THEAD|TABLE|UL|OL)$/.test(el.parentElement.tagName) && !(el.tagName === 'TR' && el.parentElement.tagName === 'TBODY')) fails.push('placement: ' + el.className + ' inside <' + el.parentElement.tagName + '>');
        });
        contentEl.querySelectorAll('li.chg-removed').forEach((el) => {
          if (!/^(UL|OL)$/.test(el.parentElement.tagName)) fails.push('placement: removed item outside a list');
        });
        contentEl.querySelectorAll('.chg-ins').forEach((el) => { if (!el.textContent) fails.push('placement: empty new-text mark'); });

        // old-text
        const oldOf = (unit) => {
          const parts = [];
          const w = document.createTreeWalker(unit, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
            acceptNode(n) {
              if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
              if (n.matches(SKIP) || n.matches('.chg-ins') || (unit.tagName === 'LI' && /^(UL|OL)$/.test(n.tagName))) return NodeFilter.FILTER_REJECT;
              return n.matches('.chg-del') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
            },
          });
          while (w.nextNode()) parts.push(w.currentNode.nodeType === Node.TEXT_NODE ? w.currentNode.data : ' ' + w.currentNode.dataset.del + ' ');
          return tokens(parts.join('')).join(' ');
        };
        const seenOld = [];
        // Everything the page shows of the old version: text that is not new
        // (outside new-word marks and outside added blocks) plus the removed text.
        const inAdded = (node) => {
          const added = node.parentElement.closest('.chg-added');
          if (!added) return false;
          return !(added.tagName === 'LI' && node.parentElement.closest('ul,ol') !== added.parentElement);
        };
        // A changed diagram shows its old source as lines: what it has now,
        // minus the lines listed as new, plus the lines listed as removed.
        const diagramOld = (unit) => {
          const box = unit.previousElementSibling;
          const lines = unit.textContent.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          if (!box || !box.matches('.chg-source')) { fails.push('old-text: a changed diagram lists no source lines'); return lines.join(' '); }
          for (const add of box.querySelectorAll('.chg-line-add')) {
            const i = lines.indexOf(add.dataset.del);
            if (i >= 0) lines.splice(i, 1); else fails.push('old-text: a line listed as new is not in the diagram: ' + add.dataset.del);
          }
          return lines.concat([...box.querySelectorAll('.chg-line-del')].map(el => el.dataset.del)).join(' ');
        };
        const sorted = (text) => tokens(text).sort().join(' ');
        const baseSorted = new Set(base.map(sorted));
        const changedDiagrams = [...contentEl.querySelectorAll('.mermaid.chg-changed')];
        const oldShown = texts().filter(n => !n.parentElement.closest(SKIP + ', .chg-ins, .mermaid.chg-changed') && !inAdded(n)).map(n => n.data)
          .concat(changedDiagrams.map(diagramOld))
          .concat([...contentEl.querySelectorAll('.chg-del, .chg-removed')].map(el => el.matches('.chg-removed') ? el.dataset.del.split(' | ').join(' ') : el.dataset.del));
        changedDiagrams.forEach((unit) => {
          if (!baseSorted.has(sorted(diagramOld(unit)))) fails.push('old-text: a changed diagram does not read as any old diagram: ' + JSON.stringify(diagramOld(unit)));
        });
        contentEl.querySelectorAll('.chg-changed:not(.mermaid)').forEach((unit) => {
          const old = oldOf(unit);
          seenOld.push(old);
          if (!baseSet.has(old)) fails.push('old-text: a reworded block does not read as any old block: ' + JSON.stringify(old));
        });
        contentEl.querySelectorAll('.chg-removed').forEach((ghost) => {
          // The cells of a removed table row are one mark, joined by " | ".
          const whole = tokens(ghost.dataset.del).join(' ');
          const olds = baseSet.has(whole) ? [whole] : ghost.dataset.del.split(' | ').map(t => tokens(t).join(' '));
          for (const old of olds) {
            seenOld.push(old);
            if (!baseSet.has(old)) fails.push('old-text: a removed block is not an old block: ' + JSON.stringify(old));
          }
        });
        const marked = contentEl.querySelectorAll('.chg-changed, .chg-added, .chg-removed').length;
        if (marked !== count) fails.push('count: ' + count + ' changes reported, ' + marked + ' marked');

        // structure: strip the marks and compare with the unmarked render
        const clone = contentEl.cloneNode(true);
        clone.querySelectorAll('.chg-del, .chg-removed, .chg-source').forEach(el => el.remove());
        clone.querySelectorAll('.chg-ins').forEach(el => el.replaceWith(...el.childNodes));
        clone.querySelectorAll('[class*="chg-"]').forEach((el) => {
          el.classList.remove('chg-added', 'chg-changed', 'chg-current');
          if (!el.getAttribute('class')) el.removeAttribute('class');
        });
        clone.normalize();
        const strippedHtml = clone.innerHTML;
        const total = contentEl.textContent.length;
        const ranges = picks.map(([a, b]) => { const from = Math.floor(a * total); return [from, Math.min(total, from + 1 + Math.floor(b * 60))]; });
        const withMarks = total ? ranges.map(([from, to]) => select(from, to)) : [];

        changesShown = false;
        render();
        if (contentEl.querySelector('[class*="chg-"]')) fails.push('toggle: marks left behind when hidden');
        if (contentEl.innerHTML !== strippedHtml) {
          const clean = contentEl.innerHTML;
          let d = 0; while (d < clean.length && clean[d] === strippedHtml[d]) d++;
          fails.push('structure: clean ' + JSON.stringify(clean.slice(Math.max(0, d - 80), d + 80)) + ' vs marked ' + JSON.stringify(strippedHtml.slice(Math.max(0, d - 80), d + 80)));
        } else if (total) {
          ranges.forEach(([from, to], i) => {
            const plain = select(from, to);
            if (plain !== withMarks[i]) fails.push('selection: ' + plain + ' without marks, ' + withMarks[i] + ' with');
          });
        }
        const same = JSON.stringify(base) === JSON.stringify(now);
        if (same !== (count === 0)) fails.push('count: text ' + (same ? 'unchanged' : 'changed') + ' but ' + count + ' changes');
        // old words neither lost nor doubled
        const multiset = (list) => tokens(list.join(' ')).sort().join(' ');
        if (multiset(oldShown) !== multiset(base)) {
          const tally = (list, sign, into) => { for (const t of tokens(list.join(' '))) into[t] = (into[t] || 0) + sign; return into; };
          const off = Object.entries(tally(base, -1, tally(oldShown, 1, {}))).filter(([, n]) => n).map(([t, n]) => (n > 0 ? '+' : '') + n + ' ' + t);
          fails.push('old-text: the old words do not add up (shown minus old: ' + off.join(', ') + ')');
        }
        changesShown = true;
        render();  // back on: must not throw
        getSelection().removeAllRanges();
        return { fails, count, diagrams: changedDiagrams.length };
      }, { A, B, brief: chance(0.3), picks });

      stats.cases = (stats.cases || 0) + 1;
      stats.changes = (stats.changes || 0) + result.count;
      if (!result.count) stats.unchanged = (stats.unchanged || 0) + 1;
      stats.diagrams = (stats.diagrams || 0) + result.diagrams;
      for (const fail of result.fails) {
        const kind = fail.split(':')[0];
        stats[kind] = (stats[kind] || 0) + 1;
        reports.push({ kind, fail, A, B });
      }
    }
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
  console.log(JSON.stringify(stats, null, 1));
  const byKind = {};
  for (const rep of reports) (byKind[rep.kind] = byKind[rep.kind] || []).push(rep);
  for (const [kind, list] of Object.entries(byKind)) {
    console.log('\n=== ' + kind + ' (' + list.length + ') ===');
    for (const rep of list.slice(0, SAMPLES)) console.log('--- ' + rep.fail + '\n  A ' + JSON.stringify(rep.A) + '\n  B ' + JSON.stringify(rep.B));
  }
  if (pageErrors.length) console.log('\npage errors: ' + [...new Set(pageErrors)].slice(0, 5).join(' | '));
  if (reports.length || pageErrors.length) process.exitCode = 1;
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
