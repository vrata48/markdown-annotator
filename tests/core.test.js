// Unit tests for annotator-core.js (pure source-string logic).
// Run: node --test tests/
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../annotator-core.js');

// ── scanAnnotations: kinds and groups ───────────────────────
test('scan: pair, point, highlight-run grouping', () => {
  const src = 'a {==x==}{>> c1 <<} b {>> p <<} {==h1==} {==h2==}{>> c2 <<}';
  const items = Core.scanAnnotations(src);
  assert.deepEqual(items.map(i => i.kind), ['pair', 'point', 'highlight', 'pair']);
  // highlight binds to the following pair — one group
  assert.equal(items[2].group, items[3].group);
  // pair, point, and the bound run are three distinct groups
  assert.equal(new Set(items.map(i => i.group)).size, 3);
});

test('scan: del / ins / sub kinds', () => {
  const items = Core.scanAnnotations('x {--old--} y {++new++} z {~~a~>b~~}');
  assert.deepEqual(items.map(i => i.kind), ['del', 'ins', 'sub']);
  assert.equal(items[0].text, 'old');
  assert.equal(items[1].text, 'new');
  assert.equal(items[2].text, 'a');
  assert.equal(items[2].text2, 'b');
  assert.equal(new Set(items.map(i => i.group)).size, 3);
});

test('scan: sub arrow cannot leak across markers', () => {
  const items = Core.scanAnnotations('{~~one~>two~~} tail {--x--}');
  assert.equal(items[0].kind, 'sub');
  assert.equal(items[0].text2, 'two');
  assert.equal(items[1].kind, 'del');
});

// ── deleteGroup (reject) / acceptGroup semantics ────────────
test('reject: del keeps text, ins vanishes, sub reverts', () => {
  assert.equal(Core.deleteGroup('a {--gone--} b', 0), 'a gone b');
  assert.equal(Core.deleteGroup('a {++added++} b', 0), 'a  b');
  assert.equal(Core.deleteGroup('a {~~old~>new~~} b', 0), 'a old b');
});

test('accept: del removes text, ins keeps, sub takes new', () => {
  assert.equal(Core.acceptGroup('a {--gone--} b', 0), 'a  b');
  assert.equal(Core.acceptGroup('a {++added++} b', 0), 'a added b');
  assert.equal(Core.acceptGroup('a {~~old~>new~~} b', 0), 'a new b');
});

test('delete/accept comment kinds unwrap identically', () => {
  const src = 'a {==x==}{>> c <<} b {>> p <<}';
  assert.equal(Core.deleteGroup(src, 0), 'a x b {>> p <<}');
  assert.equal(Core.acceptGroup(src, 0), 'a x b {>> p <<}');
  assert.equal(Core.deleteGroup(src, 1), 'a {==x==}{>> c <<} b ');
});

test('deleteGroup removes whole multi-block group', () => {
  const src = '{==h1==} mid {==h2==}{>> c <<}';
  assert.equal(Core.deleteGroup(src, 0), 'h1 mid h2');
});

// ── updateGroup / getGroupComment ───────────────────────────
test('updateGroup rewrites only the comment', () => {
  const src = 'a {==x==}{>> old <<} b';
  assert.equal(Core.updateGroup(src, 0, 'new'), 'a {== x ==}{>> new <<} b');
  assert.equal(Core.getGroupComment(src, 0), 'old');
});

test('updateGroup leaves suggested edits untouched', () => {
  const src = 'a {--x--} b';
  assert.equal(Core.updateGroup(src, 0, 'nope'), src);
});

// ── stripAll (clean export) ─────────────────────────────────
test('stripAll cleans every annotation kind, reject semantics', () => {
  const src = '{>> doc <<}\n\nA {==hl==}{>> c <<} B {>> p <<} C {--del--} D {++ins++} E {~~old~>new~~} F';
  assert.equal(Core.stripAll(src), '\n\nA hl B  C del D  E old F');
});

test('stripAll leaves fenced CriticMarkup examples alone', () => {
  const src = '```\n{>> literal example <<}\n```\n{>> real <<}';
  assert.equal(Core.stripAll(src), '```\n{>> literal example <<}\n```\n');
});

// ── generated annotation review brief ──────────────────────
test('review brief gives an LLM an intro and indexed annotation locations', () => {
  const src = '# Plan\n\nShip the {== public beta ==}{>> Define a success metric. <<}\n\n' +
    'Then {~~launch everywhere~>expand gradually~~}.\n\nFinish here.{>> Check ownership. <<}';
  const out = Core.syncReviewBrief(src);
  assert.ok(out.startsWith('<!-- markdown-annotator:review:start -->'));
  assert.match(out, /Annotation review brief \(generated\)/);
  assert.match(out, /3 unresolved annotations/);
  assert.match(out, /\*\*Comment\*\* on `public beta` — `Define a success metric\.`/);
  assert.match(out, /\*\*Suggested replacement\*\* `launch everywhere` → `expand gradually`/);
  assert.match(out, /\*\*Point comment\*\* near .*`Check ownership\.`/);
  assert.match(out, /> 1\. \*\*Line 16:\*\*/);
  assert.match(out, /> 2\. \*\*Line 18:\*\*/);
  assert.match(out, /> 3\. \*\*Line 20:\*\*/);
  assert.equal(Core.scanAnnotations(out).length, 3);
  assert.equal(Core.syncReviewBrief(out), out, 'brief regeneration must be idempotent');
});

test('review brief stays after YAML frontmatter and preserves CRLF', () => {
  const src = '---\r\ntitle: Plan\r\n---\r\n\r\nText {== here ==}{>> Review it. <<}\r\n';
  const out = Core.syncReviewBrief(src);
  assert.ok(out.startsWith('---\r\ntitle: Plan\r\n---\r\n<!-- markdown-annotator:review:start -->\r\n'));
  assert.equal(out.includes('\n') && !out.replace(/\r\n/g, '').includes('\n'), true);
  assert.equal(Core.removeReviewBrief(out), src);
});

test('review brief refreshes changed comments and vanishes with the last annotation', () => {
  const src = 'Text {== here ==}{>> Old note. <<}';
  const briefed = Core.syncReviewBrief(src);
  const updated = Core.syncReviewBrief(Core.updateGroup(briefed, 0, 'New note.'));
  assert.match(updated, /`New note\.`/);
  assert.doesNotMatch(updated, /`Old note\.`/);
  const resolved = Core.syncReviewBrief(Core.deleteGroup(updated, 0));
  assert.equal(resolved, 'Text here');
  assert.equal(Core.reviewBriefRange(resolved), null);
});

test('clean export removes the generated review brief', () => {
  const src = '# H\n\nA {== passage ==}{>> note <<}.';
  assert.equal(Core.stripAll(Core.syncReviewBrief(src)), '# H\n\nA passage.');
});

test('CriticMarkup-looking review text remains literal and cannot forge markers', () => {
  const src = 'A {== passage ==}{>> mention {==fake==} and markdown-annotator:review:end <<}.';
  const out = Core.syncReviewBrief(src);
  assert.equal(Core.scanAnnotations(out).length, 1);
  assert.equal(Core.syncReviewBrief(out), out);
  assert.match(out, /markdown-annotator review marker/);
});

// ── suggestEdit ─────────────────────────────────────────────
test('suggestEdit wraps range as substitution', () => {
  const src = 'hello world!';
  assert.equal(Core.suggestEdit(src, 6, 11, 'there'), 'hello {~~world~>there~~}!');
});

// ── docZone ─────────────────────────────────────────────────
test('docZone: plain comments at top', () => {
  const z = Core.docZone('{>> one <<}\n{>> two <<}\n\n# H\n{>> body <<}');
  assert.equal(z.items.length, 2);
  assert.deepEqual(z.items.map(i => i.comment.trim()), ['one', 'two']);
});

test('docZone: skips frontmatter', () => {
  const src = '---\ntitle: t\n---\n\n{>> doc <<}\n\n# H';
  const z = Core.docZone(src);
  assert.equal(z.items.length, 1);
  assert.equal(src.slice(z.end).trim().startsWith('# H'), true);
});

test('docZone: del/ins at top are not doc comments', () => {
  const z = Core.docZone('{--x--}\n{>> c <<}\n# H');
  assert.equal(z.items.length, 0);
});

test('docZone: empty when content first', () => {
  assert.equal(Core.docZone('# H\n{>> c <<}').items.length, 0);
});

// ── preprocess / fences ─────────────────────────────────────
test('annotations inside code fences stay literal', () => {
  const src = '```\n{>> not a comment <<}\n```\n{>> real <<}';
  const { placeholders } = Core.preprocessCriticMarkup(src);
  assert.equal(placeholders.length, 1);
  assert.equal(placeholders[0].comment, 'real');
});

test('code-fence literals cannot join or mutate a visible annotation group', () => {
  const src = '```\n{== literal example ==}\n```\n\n{== visible ==}{>> real comment <<}';
  const items = Core.scanAnnotations(src);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'pair');
  assert.equal(Core.deleteGroup(src, items[0].group), '```\n{== literal example ==}\n```\n\nvisible');
});

test('inline and indented code keep CriticMarkup literal', () => {
  const inline = 'Inline `{== literal ==}` then {== visible ==}{>> real <<}';
  assert.equal(Core.preprocessCriticMarkup(inline).count, 1);
  assert.equal(Core.scanAnnotations(inline).length, 1);
  const indented = '    {>> literal code example <<}\n\n{>> real <<}';
  assert.equal(Core.preprocessCriticMarkup(indented).count, 1);
  assert.equal(Core.stripAll(indented), '    {>> literal code example <<}\n\n');
});

test('preprocess carries kind, group and text2', () => {
  const { placeholders } = Core.preprocessCriticMarkup('{~~a~>b~~} {==x==}{>> c <<}');
  assert.equal(placeholders[0].kind, 'sub');
  assert.equal(placeholders[0].text2, 'b');
  assert.equal(placeholders[1].kind, 'pair');
});

test('rendered annotations expose keyboard controls and separate substitutions', () => {
  const md = { renderInline: (s) => s };
  const pair = Core.annHtml(md, { i: 0, group: 0, kind: 'pair', text: 'text', comment: 'note' });
  assert.match(pair, /tabindex="0"/);
  assert.match(pair, /role="group"/);
  assert.match(pair, /aria-label="Comment: note\. Press Enter to edit"/);
  assert.match(pair, /aria-label="Delete comment"/);

  const sub = Core.annHtml(md, { i: 1, group: 1, kind: 'sub', text: 'old', text2: 'new', comment: '' });
  assert.match(sub, /class="ann-change-arrow"/);
  assert.match(sub, /aria-label="Accept suggestion"/);
  assert.match(sub, /aria-label="Reject suggestion"/);
});

test('comment groups are numbered in document order and render as markers', () => {
  const src = 'a {>> first <<} b {== x ==}{>> second <<} c {-- gone --} d {== y ==}{== z ==}{>> third <<}';
  const { placeholders } = Core.preprocessCriticMarkup(src);
  const nums = placeholders.map(p => p.num);
  assert.deepEqual(nums, [1, 2, undefined, undefined, 3]);
  const md = { render: (s) => s, renderInline: (s) => s };
  const html = Core.renderAnnotated(md, src);
  assert.match(html, /<span class="ann-badge-num">1<\/span>/);
  assert.match(html, /<span class="ann-badge-num">3<\/span>/);
  assert.equal((html.match(/ann-badge-num/g) || []).length, 3);
  assert.ok(!html.includes('&#128172;'));
  // The comment text lives in the floating card, and stripping the UI leaves the plain text.
  assert.match(html, /<span class="ann-badge-card"><span class="ann-badge-text">second<\/span>/);
  assert.equal(Core.stripAnnotationHtml(html).replace(/\s+/g, ' ').trim(), 'a b x c gone d yz');
});

test('a selection spanning prose and a code fence comments the prose once', () => {
  const src = ['Intro line here.', '', '```js', 'const x = 1;', '```', ''].join('\n');
  const r = Core.analyzeTarget(src, { type: 'range', start: 0, end: src.length - 1 }, null);
  assert.equal(r.supported, true);
  assert.ok(r.inserts.every(i => i.type === 'pair'), 'fence should not add a blockComment when prose exists');
  const out = Core.applyInserts(src, r.inserts, 'note');
  assert.equal((out.match(/\{>>/g) || []).length, 1);
  // Fence-only selection still lands as a block comment before the fence.
  const fenceOnly = Core.analyzeTarget(src, { type: 'range', start: src.indexOf('const'), end: src.indexOf('= 1;') }, null);
  assert.equal(fenceOnly.supported, true);
  assert.deepEqual(fenceOnly.inserts.map(i => i.type), ['blockComment']);
});

test('preprocess: placeholder cannot collide with literal document text', () => {
  const literal = '​ANN0​';
  const src = literal + ' {== alpha ==}{>> note <<}';
  const { placeholders } = Core.preprocessCriticMarkup(src);
  assert.notEqual(placeholders[0].placeholder, literal);
  const md = { render: (s) => s, renderInline: (s) => s };
  const html = Core.renderAnnotated(md, src);
  assert.equal((html.match(/class="ann-wrap/g) || []).length, 1);
  assert.ok(html.includes(literal));
});

// ── isStructurePreserved (guards the whole annotate flow) ──
// Minimal markdown-it stand-in: enough for the render→strip→compare pipeline.
const fakeMd = { render: (s) => '<p>' + s + '</p>\n', renderInline: (s) => s };

test('clean pair wrap preserves structure (strip round-trip)', () => {
  const src = 'one two three';
  const annotated = Core.applyInserts(src, [{ type: 'pair', start: 4, end: 7 }], 'c');
  assert.equal(Core.isStructurePreserved(fakeMd, src, annotated), true);
});

test('annotating next to an existing suggestion still preserves structure', () => {
  const src = 'plan ships {~~next month~>in September~~} for beta users';
  const annotated = Core.applyInserts(src, [{ type: 'pair', start: 0, end: 4 }], 'c');
  assert.equal(Core.isStructurePreserved(fakeMd, src, annotated), true);
});

test('annotating next to existing del/ins still preserves structure', () => {
  const src = 'keep {--old--} and {++new++} words';
  const annotated = Core.applyInserts(src, [{ type: 'pair', start: 0, end: 4 }], 'c');
  assert.equal(Core.isStructurePreserved(fakeMd, src, annotated), true);
});

test('point comment preserves structure', () => {
  const src = 'one two three';
  const annotated = Core.applyInserts(src, [{ type: 'point', pos: 3 }], 'c');
  assert.equal(Core.isStructurePreserved(fakeMd, src, annotated), true);
});

// ── applyInserts ────────────────────────────────────────────
test('applyInserts: single pair', () => {
  const out = Core.applyInserts('one two three', [{ type: 'pair', start: 4, end: 7 }], 'c');
  assert.equal(out, 'one {== two ==}{>> c <<} three');
});

test('applyInserts: multi-pair shares one trailing comment', () => {
  const out = Core.applyInserts('aa bb cc', [
    { type: 'pair', start: 0, end: 2 },
    { type: 'pair', start: 6, end: 8 },
  ], 'c');
  assert.equal(out, '{== aa ==} bb {== cc ==}{>> c <<}');
});

test('applyInserts: point comment', () => {
  const out = Core.applyInserts('one two', [{ type: 'point', pos: 3 }], 'c');
  assert.equal(out, 'one{>> c <<} two');
});

// ── safeComment: a comment must not be able to close its own annotation ──
test('safeComment: breaks a literal <<} in the comment text', () => {
  assert.equal(Core.safeComment('use <<} to close'), 'use << } to close');
  assert.equal(Core.safeComment('plain text'), 'plain text');
  assert.equal(Core.safeComment(null), '');
});

test('scan: malformed opener flood stays fast and produces no annotations', () => {
  const src = '{=='.repeat(20000);
  const started = Date.now();
  assert.deepEqual(Core.scanAnnotations(src), []);
  // The old regex scanner takes well over a second here. This loose limit keeps
  // the regression test reliable on slower CI workers while catching a return
  // to quadratic behaviour.
  assert.ok(Date.now() - started < 500, 'malformed CriticMarkup scan was too slow');
});

test('applyInserts: comment containing <<} stays one annotation', () => {
  const out = Core.applyInserts('one two three', [{ type: 'pair', start: 4, end: 7 }], 'close with <<} here');
  const items = Core.scanAnnotations(out);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'pair');
  assert.equal(items[0].comment.trim(), 'close with << } here');
  // nothing leaked into the document body
  assert.equal(Core.stripAll(out), 'one two three');
});

test('updateGroup: comment containing <<} stays one annotation', () => {
  const src = 'one {== two ==}{>> old <<} three';
  const g = Core.scanAnnotations(src)[0].group;
  const out = Core.updateGroup(src, g, 'now with <<} inside');
  const items = Core.scanAnnotations(out);
  assert.equal(items.length, 1);
  assert.equal(items[0].comment.trim(), 'now with << } inside');
  assert.equal(Core.stripAll(out), 'one two three');
});

// ── codeFenceRanges: CommonMark allows the opening fence to be indented ──
test('codeFenceRanges: detects a fence indented up to 3 spaces', () => {
  const src = '# H\n\n   ```mermaid\n  graph TD\n   ```\n\ntail\n';
  const ranges = Core.codeFenceRanges(src);
  assert.equal(ranges.length, 1);
  assert.ok(src.slice(ranges[0][0], ranges[0][1]).includes('graph TD'));
});

test('preprocessCriticMarkup: annotations inside an indented fence stay literal', () => {
  const src = '# H\n\n  ```\n  {>> not an annotation <<}\n  ```\n\n{>> real one <<}\n';
  const { count } = Core.preprocessCriticMarkup(src);
  assert.equal(count, 1);
});

test('codeFenceRanges: longer closing fence and unclosed fence stay literal', () => {
  const longer = '```js\n{>> literal <<}\n````\n\n{>> real <<}';
  assert.equal(Core.preprocessCriticMarkup(longer).count, 1);
  const unclosed = '```js\n{>> literal through EOF <<}';
  assert.equal(Core.preprocessCriticMarkup(unclosed).count, 0);
});

test('codeFenceRanges: nested-list and blockquote fences stay literal', () => {
  const nestedList = '- outer\n  - inner\n    ```js\n    {>> literal <<}\n    ```\n\n{>> real <<}';
  assert.equal(Core.preprocessCriticMarkup(nestedList).count, 1);
  const quote = '> ```js\n> {>> literal <<}\n> ```\n\n{>> real <<}';
  assert.equal(Core.preprocessCriticMarkup(quote).count, 1);
});

test('analyzeTarget: Mermaid content becomes a block comment, not live markup', () => {
  const src = '```mermaid\nflowchart LR\n  A --> B\n```';
  const start = src.indexOf('flowchart');
  const result = Core.analyzeTarget(src, { type: 'range', start, end: start + 'flowchart'.length });
  assert.equal(result.supported, true);
  assert.equal(result.kind, 'block');
  assert.equal(Core.applyInserts(src, result.inserts, 'Review diagram'), '{>> Review diagram <<}\n' + src);
});

test('analyzeTarget: splits a multi-paragraph CJK selection', () => {
  const md = {
    render: (s) => s.split(/\n\n/).map(p => '<p>' + p + '</p>').join(''),
    renderInline: (s) => s,
  };
  const src = '第一段文字。\n\n第二段文字。';
  const result = Core.analyzeTarget(src, { type: 'range', start: 0, end: src.length }, md);
  assert.equal(result.supported, true);
  assert.equal(result.kind, 'split');
  assert.equal(result.inserts.length, 2);
});

test('analyzeTarget: table-cell range sheds edge pipes instead of fragmenting', () => {
  // A boundary-mapped selection can slop over a cell edge and include ` | `;
  // wrapping the pipe would break the table, and the old fallback chain then
  // fragmented the cell into per-word highlights.
  const src = '| a | b |\n| --- | --- |\n| -50 | **pozor: data** — zbytek poznámky |\n';
  const start = src.indexOf(' | **pozor');
  const end = src.indexOf('\n', start);  // range ends with the trailing ' |'
  const result = Core.analyzeTarget(src, { type: 'range', start, end });
  assert.equal(result.kind, 'inline');
  assert.equal(result.inserts.length, 1);
  assert.equal(src.slice(result.inserts[0].start, result.inserts[0].end),
    '**pozor: data** — zbytek poznámky');
});

test('trimToContent edges: escaped pipes are content, not table structure', () => {
  const src = '| x | a \\| b |\n| --- | --- |\n| 1 | c |\n';
  const start = src.indexOf('a \\|');
  const end = start + 'a \\| b'.length;
  const result = Core.analyzeTarget(src, { type: 'range', start, end });
  assert.equal(result.kind, 'inline');
  assert.equal(src.slice(result.inserts[0].start, result.inserts[0].end), 'a \\| b');
});

// The real renderer for behaviour that depends on markdown-it's parsing
// (smart quotes, list indentation). Installed with the browser test deps
// (see ci.yml); skipped when it is missing so `node --test` works bare.
let realMd = null;
try {
  realMd = require('markdown-it')({ html: false, linkify: true, typographer: true });
  Core.configureMd(realMd);
} catch (_) { /* not installed */ }
const withMd = { skip: !realMd && 'markdown-it is not installed' };

// ── Indented code vs. four-space nested lists ──
test('protectedCodeRanges: four-space nested list items are not code', () => {
  const nested = '- a\n    - intro, {== fix ==}{>> real <<}: clone.\n\n1. b\n    - {>> also real <<}\n\n- c\n\n    continuation {>> real too <<}';
  assert.equal(Core.scanAnnotations(nested).length, 3);
  assert.equal(Core.preprocessCriticMarkup(nested).count, 3);
  // Real indented code: top level after a blank line, or 4+ columns past a list item's content.
  const code = 'Para.\n\n    {>> literal <<}\n\n- item\n\n      {>> literal in list code <<}\n\n{>> real <<}';
  assert.equal(Core.scanAnnotations(code).length, 1);
  // Indented code never interrupts a paragraph.
  const lazy = 'Para line\n    {>> real, continuation <<}';
  assert.equal(Core.scanAnnotations(lazy).length, 1);
  // The old rule still holds for a document that starts with code.
  assert.equal(Core.scanAnnotations('    {>> literal <<}\n\n{>> real <<}').length, 1);
  // A thematic break is not a list item: code after "* * *" is still code.
  assert.equal(Core.scanAnnotations('* * *\n\n    {>> literal <<}\n\n{>> real <<}').length, 1);
});

test('analyzeTarget: a selection starting after a backslash escape keeps the escape', withMd, () => {
  const src = 'See \\#tag for details.';
  const start = src.indexOf('#tag'), end = start + 4;
  const r = Core.analyzeTarget(src, { type: 'range', start, end }, realMd);
  assert.equal(r.kind, 'inline');
  assert.equal(Core.applyInserts(src, r.inserts, 'x'), 'See {== \\#tag ==}{>> x <<} for details.');
});

test('analyzeTarget: a plain phrase in a four-space nested list is one highlight', withMd, () => {
  const src = '- a\n    - intro, fix version 12.26.10: clone the repo.';
  const start = src.indexOf('fix version'), end = start + 'fix version 12.26.10'.length;
  const r = Core.analyzeTarget(src, { type: 'range', start, end }, realMd);
  assert.equal(r.kind, 'inline');
  assert.equal(Core.applyInserts(src, r.inserts, 'x'), '- a\n    - intro, {== fix version 12.26.10 ==}{>> x <<}: clone the repo.');
});

// ── Smart quotes at a selection edge ──
test('analyzeTarget: a selection carrying one quote of a pair sheds it instead of splitting into words', withMd, () => {
  const src = 'Some intro, "fix version 12.26.10": clone the repo.';
  for (const sel of ['fix version 12.26.10"', '"fix version 12.26.10']) {
    const start = src.indexOf(sel), end = start + sel.length;
    const r = Core.analyzeTarget(src, { type: 'range', start, end }, realMd);
    assert.equal(r.kind, 'inline', sel);
    assert.equal(Core.applyInserts(src, r.inserts, 'x'), 'Some intro, "{== fix version 12.26.10 ==}{>> x <<}": clone the repo.', sel);
  }
  // Selecting both quotes keeps them inside the highlight.
  const both = '"fix version 12.26.10"';
  const r = Core.analyzeTarget(src, { type: 'range', start: src.indexOf(both), end: src.indexOf(both) + both.length }, realMd);
  assert.equal(r.kind, 'inline');
  assert.equal(Core.applyInserts(src, r.inserts, 'x'), 'Some intro, {== "fix version 12.26.10" ==}{>> x <<}: clone the repo.');
});

test('analyzeTarget: a "* " list marker does not pair with emphasis when balancing a selection', withMd, () => {
  const src = '* now Jira *čeština; (paren)!*\n  - next';
  const sel = 'now Jira *čeština;';  // ends inside the emphasis
  const start = src.indexOf(sel), end = start + sel.length;
  const r = Core.analyzeTarget(src, { type: 'range', start, end }, realMd);
  assert.equal(r.kind, 'inline');
  assert.equal(Core.applyInserts(src, r.inserts, 'x'), '* {== now Jira *čeština; (paren)!* ==}{>> x <<}\n  - next');
});

test('analyzeTarget: a selection inside emphasis stays inside it instead of taking the whole span', withMd, () => {
  const check = (src, sel, expected) => {
    const start = src.indexOf(sel), end = start + sel.length;
    const r = Core.analyzeTarget(src, { type: 'range', start, end }, realMd);
    assert.equal(r.kind, 'inline');
    assert.equal(Core.applyInserts(src, r.inserts, 'x'), expected);
  };
  check('Toto je *dlouhy kurzivni text* a dal.', 'kurzivni', 'Toto je *dlouhy {== kurzivni ==}{>> x <<} text* a dal.');
  check('Toto je _dlouhy kurzivni text_ a dal.', 'dlouhy', 'Toto je _{== dlouhy ==}{>> x <<} kurzivni text_ a dal.');
  check('Toto je **dlouhy tucny text** a dal.', 'text', 'Toto je **dlouhy tucny {== text ==}{>> x <<}** a dal.');
  // Crossing a marker or sitting in a code span still snaps out to the span.
  check('Toto je *dlouhy kurzivni text* a dal.', 'je *dlouhy', 'Toto {== je *dlouhy kurzivni text* ==}{>> x <<} a dal.');
  check('Toto je `kod uvnitr` a dal.', 'uvnitr', 'Toto je {== `kod uvnitr` ==}{>> x <<} a dal.');
});

// ── Comment threads: replies as "@Name: text" lines ──────────
test('parseThread splits a comment into signed messages', () => {
  assert.deepEqual(Core.parseThread('plain note'), [{ author: '', text: 'plain note' }]);
  assert.deepEqual(Core.parseThread('@Ann: first\n@Bob: second\nstill second\n@Ann: third'), [
    { author: 'Ann', text: 'first' },
    { author: 'Bob', text: 'second\nstill second' },
    { author: 'Ann', text: 'third' },
  ]);
  // Unsigned text before the first signed line is its own message; an email
  // address or a colon in the text does not start a message.
  assert.deepEqual(Core.parseThread('lead in\n@Ann Lee: see mail@x.org: yes'), [
    { author: '', text: 'lead in' },
    { author: 'Ann Lee', text: 'see mail@x.org: yes' },
  ]);
  assert.deepEqual(Core.parseThread(''), []);
});

test('replyToGroup appends one signed line as a single insertion', () => {
  const src = 'a {== x ==}{>> @Ann: hi <<} b {>> point <<} c {-- gone --}';
  const out = Core.replyToGroup(src, 0, 'Bob', 'yo');
  assert.equal(out, 'a {== x ==}{>> @Ann: hi\n@Bob: yo <<} b {>> point <<} c {-- gone --}');
  // Pure insertion: a common prefix and suffix cover everything but the reply.
  const at = src.indexOf(' <<}');
  assert.equal(out.slice(0, at), src.slice(0, at));
  assert.equal(out.slice(out.length - (src.length - at)), src.slice(at));
  // Points take replies; suggested edits carry no comment and are untouched.
  assert.equal(Core.replyToGroup(src, 1, 'Bob', 'ok'), src.replace('{>> point <<}', '{>> point\n@Bob: ok <<}'));
  assert.equal(Core.replyToGroup(src, 2, 'Bob', 'no'), src);
  // Unsigned reply, blank reply, and a reply that tries to close the marker.
  assert.equal(Core.replyToGroup('{>> a <<}', 0, '', 'b'), '{>> a\nb <<}');
  assert.equal(Core.replyToGroup('{>> a <<}', 0, 'Bob', '   '), '{>> a <<}');
  assert.equal(Core.replyToGroup('{>> a <<}', 0, 'Bob', 'x <<} y'), '{>> a\n@Bob: x << } y <<}');
  assert.equal(Core.replyToGroup('{>><<}', 0, 'Bob', 'first'), '{>>@Bob: first<<}');
  // A multi-block group replies on its trailing pair only.
  const multi = '{== p ==} {== q ==}{>> @Ann: both <<}';
  assert.equal(Core.replyToGroup(multi, 0, 'Bob', 'yes'), '{== p ==} {== q ==}{>> @Ann: both\n@Bob: yes <<}');
});

test('a thread renders as author + message entries and strips back to plain text', () => {
  const md = { render: (s) => s, renderInline: (s) => s };
  const src = 'a {== x ==}{>> @Ann: hi <b>\n@Bob: yo <<} b {>> plain <<}';
  const html = Core.renderAnnotated(md, src);
  assert.match(html, /<span class="ann-thread"><span class="ann-msg"><span class="ann-msg-author">Ann<\/span><span class="ann-msg-text">hi &lt;b&gt;<\/span><\/span><span class="ann-msg"><span class="ann-msg-author">Bob<\/span><span class="ann-msg-text">yo<\/span><\/span><\/span>/);
  // Reply sits before Delete in the card actions, on threads and single comments alike.
  assert.equal((html.match(/<button class="ann-reply" data-ann-group="\d+"[^>]*>Reply<\/button><button class="ann-delete"/g) || []).length, 2);
  // An unsigned single comment keeps the plain text span.
  assert.match(html, /<span class="ann-badge-card"><span class="ann-badge-text">plain<\/span>/);
  assert.equal(Core.stripAnnotationHtml(html).replace(/\s+/g, ' ').trim(), 'a x b');
});

test('the review brief folds a thread onto one index line', () => {
  const src = 'Intro\n\n{== x ==}{>> @Ann: hi\n@Bob: yo <<} rest\n';
  const out = Core.syncReviewBrief(src);
  const brief = out.slice(0, out.indexOf('markdown-annotator:review:end'));
  assert.match(brief, /\*\*Comment\*\* on `x` — `@Ann: hi @Bob: yo`/);
  assert.equal(brief.split('\n').filter(l => /^> \d+\. /.test(l)).length, 1);
});

// ── Raw HTML: only listed tags and attributes get through ──
test('sanitizeHtml keeps listed tags with listed attributes and look-only styles', () => {
  assert.equal(Core.sanitizeHtml('<tr style="background-color:#fee; color: red"><td colspan=2 align="center">hi</td></tr>'),
    '<tr style="background-color: #fee; color: red"><td colspan="2" align="center">hi</td></tr>');
  assert.equal(Core.sanitizeHtml('<SPAN STYLE="COLOR:RED">y</SPAN><br/><details open><summary>s</summary></details>'),
    '<span style="color: RED">y</span><br><details open><summary>s</summary></details>');
  assert.equal(Core.sanitizeHtml('<a href="https://a.b/c?x=1&y=2" title=\'say "hi"\'>ok</a>'),
    '<a href="https://a.b/c?x=1&y=2" title="say &quot;hi&quot;">ok</a>');
  assert.equal(Core.sanitizeHtml('a < b and <b>c</b> &amp; &nbsp;'), 'a &lt; b and <b>c</b> &amp; &nbsp;');
});

test('sanitizeHtml shows unlisted tags as text and drops comments', () => {
  assert.equal(Core.sanitizeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(Core.sanitizeHtml('<style>p{}</style><iframe src=x></iframe><form><input></form>'),
    '&lt;style&gt;p{}&lt;/style&gt;&lt;iframe src=x&gt;&lt;/iframe&gt;&lt;form&gt;&lt;input&gt;&lt;/form&gt;');
  assert.equal(Core.sanitizeHtml('<svg onload=x><math><base href=x><meta http-equiv=refresh><link rel=x><object>'),
    '&lt;svg onload=x&gt;&lt;math&gt;&lt;base href=x&gt;&lt;meta http-equiv=refresh&gt;&lt;link rel=x&gt;&lt;object&gt;');
  assert.equal(Core.sanitizeHtml('a<!-- hidden <b> -->b'), 'ab');
  assert.equal(Core.sanitizeHtml('<!-- never closed <b>x</b>'), '&lt;!-- never closed <b>x</b>');
});

test('sanitizeHtml drops handlers, identity attributes and anything that could forge annotation markup', () => {
  assert.equal(Core.sanitizeHtml('<td onclick="x()" class="ann-wrap" id=a name=b data-ann-group=1 tabindex=0 role=group>hi</td>'), '<td>hi</td>');
  assert.equal(Core.sanitizeHtml('<img src=x onerror=alert(1)>'), '<img src="x">');
  assert.equal(Core.sanitizeHtml('<span style="color:red" style="position:fixed">x</span>'), '<span style="color: red">x</span>');
  assert.equal(Core.sanitizeHtml('<span title="a​ANN0​b">x</span>'), '<span>x</span>');
  assert.equal(Core.sanitizeHtml('<td colspan=99999 width="100%" height=javascript:1>x</td>'), '<td width="100%">x</td>');
});

test('sanitizeHtml styles cannot position, load a resource or leave the sheet', () => {
  const style = (css) => Core.sanitizeHtml('<p style="' + css + '">x</p>');
  assert.equal(style('position:fixed; top:0; z-index:9; display:none; transform:scale(9); pointer-events:none; content:x'), '<p>x</p>');
  assert.equal(style('background:url(http://x/y.png); background-color: URL (x)'), '<p>x</p>');
  assert.equal(style('background:&#117;rl(x); color:u/**/rl(x); color:expression(1); x:red;}*{color:blue'), '<p>x</p>');
  assert.equal(style('margin-left:-50px; margin: 0 -4px; text-indent: -1em; padding: 4px 8px'), '<p style="padding: 4px 8px">x</p>');
  assert.equal(style('color: var(--ok); border: 1px solid rgb(1, 2, 3); font-weight:bold'), '<p style="color: var(--ok); border: 1px solid rgb(1, 2, 3); font-weight: bold">x</p>');
});

test('sanitizeHtml links and images take http(s), mailto and relative addresses only', () => {
  const href = (url) => Core.sanitizeHtml('<a href="' + url + '">x</a>');
  assert.equal(href('javascript:alert(1)'), '<a>x</a>');
  assert.equal(href('JaVa\tScRipt:alert(1)'), '<a>x</a>');
  assert.equal(href('jav&#x61;script:alert(1)'), '<a>x</a>');
  assert.equal(href('javascript&colon;alert(1)'), '<a>x</a>');
  assert.equal(href('data:text/html,x'), '<a>x</a>');
  assert.equal(href('vbscript:x'), '<a>x</a>');
  assert.equal(href('mailto:a@b.c'), '<a href="mailto:a@b.c">x</a>');
  assert.equal(href('../other.md#part'), '<a href="../other.md#part">x</a>');
  assert.equal(href('#part'), '<a href="#part">x</a>');
  assert.equal(Core.sanitizeHtml('<img src="javascript:alert(1)" alt="a"><img src="pic/a.png"><span href="http://x">y</span>'),
    '<img alt="a"><img src="pic/a.png"><span>y</span>');
});

test('raw HTML in a document renders through the sanitizer, annotations included', withMd, () => {
  const html = require('markdown-it')({ html: true, linkify: true, typographer: true });
  Core.configureMd(html);
  const src = '<table>\n<tr style="background:#fee" onclick="x()"><td>plain {== cell ==}{>> why <<}</td></tr>\n</table>\n\ntext <span style="color:red" class="ann-wrap">red</span> <script>x</script>';
  const out = Core.renderAnnotated(html, src);
  assert.ok(out.includes('<tr style="background: #fee"><td>plain <span class="ann-wrap"'), out);
  assert.ok(out.includes('<span style="color: red">red</span> &lt;script&gt;x&lt;/script&gt;'), out);
  assert.equal(out.split('class="ann-wrap"').length, 2, 'only the real annotation is annotation markup');
  const cell = src.indexOf('plain');
  const target = Core.analyzeTarget(src.replace('{== cell ==}{>> why <<}', 'cell'), { type: 'range', start: cell, end: cell + 5 }, html);
  assert.equal(target.kind, 'inline');
});
