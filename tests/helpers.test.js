const test = require('node:test');
const assert = require('node:assert/strict');
const Helpers = require('../app-helpers.js');

test('source mapping handles typography and repeated text context', () => {
  const source = 'First "launch" is early. Second "launch" is final.';
  const result = Helpers.findInSource(source, '“launch”', 'Second ', ' is final.');
  assert.equal(source.slice(result.start, result.end), '"launch"');
  assert.equal(result.start, source.lastIndexOf('"launch"'));
});

test('folderChildren filters and orders one directory level', () => {
  const entries = [
    { name: 'zeta.md', kind: 'file' },
    { name: 'image.png', kind: 'file' },        // not markdown — dropped
    { name: '.git', kind: 'directory' },        // hidden — dropped
    { name: 'node_modules', kind: 'directory' },// dropped
    { name: 'Notes', kind: 'directory' },
    { name: 'archive', kind: 'directory' },
    { name: 'Alpha.MD', kind: 'file' },
  ];
  assert.deepEqual(Helpers.folderChildren(entries).map(e => e.name),
    ['archive', 'Notes', 'Alpha.MD', 'zeta.md']);  // dirs first, case-insensitive
});

test('folderChildren passes entries through unchanged and handles empty input', () => {
  assert.deepEqual(Helpers.folderChildren([]), []);
  assert.deepEqual(Helpers.folderChildren(null), []);
  const entry = { name: 'a.md', kind: 'file', handle: { fake: true } };
  assert.equal(Helpers.folderChildren([entry])[0], entry);  // same object, handle intact
});

test('annotationGroups returns one compact entry per logical group', () => {
  const items = [
    { group: 0, kind: 'highlight', text: 'first' },
    { group: 0, kind: 'pair', comment: 'One\ncomment' },
    { group: 1, kind: 'sub', text: 'old', text2: 'new' },
  ];
  assert.deepEqual(Helpers.annotationGroups(items), [
    { group: 0, kind: 'highlight', label: 'One comment', comment: 'One\ncomment' },
    { group: 1, kind: 'sub', label: 'new', comment: '' },
  ]);
});


test('textDiff finds the one splice between two sources', () => {
  assert.equal(Helpers.textDiff('same', 'same'), null);
  assert.deepEqual(Helpers.textDiff('a fox jumps', 'a {== fox ==}{>> hm <<} jumps'),
    { index: 2, remove: 3, insert: '{== fox ==}{>> hm <<}' });
  assert.deepEqual(Helpers.textDiff('keep {>> note <<}this', 'keep this'), { index: 5, remove: 12, insert: '' });
  assert.deepEqual(Helpers.textDiff('', 'new'), { index: 0, remove: 0, insert: 'new' });
  assert.deepEqual(Helpers.textDiff('old', ''), { index: 0, remove: 3, insert: '' });
  // Applying the diff reproduces the target.
  const before = 'x'.repeat(10) + 'MIDDLE' + 'y'.repeat(10);
  const after = 'x'.repeat(10) + 'CENTER' + 'y'.repeat(10);
  const d = Helpers.textDiff(before, after);
  assert.equal(before.slice(0, d.index) + d.insert + before.slice(d.index + d.remove), after);
});

test('textDiff never splits a surrogate pair', () => {
  // U+1F600 and U+1F601 share their high surrogate; the naive prefix would
  // stop between the halves and push a lone surrogate into the shared text.
  const d = Helpers.textDiff('a\u{1F600}b', 'a\u{1F601}b');
  assert.deepEqual(d, { index: 1, remove: 2, insert: '\u{1F601}' });
  const e = Helpers.textDiff('\u{1F600}', '\u{1F601}\u{1F600}');
  assert.equal('\u{1F600}'.slice(0, e.index) + e.insert + '\u{1F600}'.slice(e.index + e.remove), '\u{1F601}\u{1F600}');
  assert.equal(e.insert.length % 2, 0);
});

test('share links round-trip room and key through the fragment', () => {
  const room = 'AbCdEfGhIjKlMnOpQrStUv';
  const key = 'k-'.repeat(20) + 'kkk';
  const hash = Helpers.shareHash(room, key);
  assert.deepEqual(Helpers.parseShareHash(hash), { room, key });
  assert.deepEqual(Helpers.parseShareHash('#other=1&' + hash.slice(1)), { room, key });
  assert.equal(Helpers.parseShareHash(''), null);
  assert.equal(Helpers.parseShareHash('#share=short.short'), null);
  assert.equal(Helpers.parseShareHash('#share=' + room), null);
  assert.equal(Helpers.parseShareHash('#share=' + room + '.bad/chars+here+here+here+here'), null);
});

test('tagAuthor prefixes comments with a readable author tag', () => {
  assert.equal(Helpers.tagAuthor('Vrata', 'looks wrong'), '@Vrata: looks wrong');
  assert.equal(Helpers.tagAuthor('  Ada   Lovelace ', 'x'), '@Ada Lovelace: x');
  assert.equal(Helpers.tagAuthor('', 'plain'), 'plain');
  assert.equal(Helpers.tagAuthor(null, 'plain'), 'plain');
});

test('findInSource matches a phrase that contains inline markup in the source', () => {
  const src = [
    '- **Release každý měsíc.** Dvě z nich do roka — **duben a říjen** — smějí vézt disruptivní featuru',
    '  napřímo; ostatní měsíce musí být nedisruptivní, jinak featura jede za toggle (PB-WF-FEA-008).',
    '  Zda je featura disruptivní, se rozhoduje ve status callu a zapisuje do **planning sheetu**.',
    '- GA (general availability) je jednou měsíčně; datum je v Jira Fix Version (`releaseDate`) a v sheetu.',
  ].join('\n');
  const slice = (m) => src.slice(m.start, m.end);
  // Bold inside the phrase: the match ends after the period, not after the closing **.
  const sentence = 'Zda je featura disruptivní, se rozhoduje ve status callu a zapisuje do planning sheetu.';
  assert.equal(slice(Helpers.findInSource(src, sentence, 'toggle (PB-WF-FEA-008). ', '\nGA (general')),
    'Zda je featura disruptivní, se rozhoduje ve status callu a zapisuje do **planning sheetu**.');
  // Both bullets end in "sheetu." — the whole phrase pins the right one.
  assert.equal(slice(Helpers.findInSource(src, 'zapisuje do planning sheetu.', '', '')), 'zapisuje do **planning sheetu**.');
  // A code span inside the phrase.
  assert.equal(slice(Helpers.findInSource(src, 'Fix Version (releaseDate) a v sheetu', '', '')), 'Fix Version (`releaseDate`) a v sheetu');
  // Em dashes rendered as typography still match.
  assert.equal(slice(Helpers.findInSource(src, 'do roka - duben a říjen - smějí', '', '')), 'do roka — **duben a říjen** — smějí');
});

test('stripInlineMarkup keeps identifiers and maps offsets back to the source', () => {
  const src = 'see [the docs](http://x.y) on x86_64, _emph_ and \\*literal\\*\n- item **bold**';
  const { text, map } = Helpers.stripInlineMarkup(src);
  assert.equal(text, 'see the docs on x86_64, emph and *literal*\nitem bold');
  assert.equal(src[map[text.indexOf('docs')]], 'd');
  assert.equal(src.slice(map[text.indexOf('bold')], map[text.indexOf('bold') + 3] + 1), 'bold');
  const link = Helpers.findInSource(src, 'see the docs on', '', '');
  assert.equal(src.slice(link.start, link.end), 'see [the docs](http://x.y) on');
  // Starts inside the emphasis: the core's expandToBalanced widens it to the opening marker.
  const under = Helpers.findInSource(src, 'emph and', '', '');
  assert.equal(src.slice(under.start, under.end), 'emph_ and');
});

test('findInSource maps typographic ellipses and dashes back to the whole source run', () => {
  const src = 'x=y it dots... a+b -- done';
  const dots = Helpers.findInSource(src, 'it dots\u2026', '', '');
  assert.equal(src.slice(dots.start, dots.end), 'it dots...');
  const dash = Helpers.findInSource(src, 'a+b \u2014 done', '', '');
  assert.equal(src.slice(dash.start, dash.end), 'a+b -- done');
});

test('blockChanges reports reworded, new and removed blocks in document order', () => {
  const before = ['Title', 'The quick brown fox jumps over the dog.', 'Gone paragraph here.', 'Tail'];
  const after = ['Title', 'Brand new intro.', 'The quick red fox jumps over the lazy dog.', 'Tail'];
  assert.deepEqual(Helpers.blockChanges(before, after), [
    { type: 'add', b: 1 },
    { type: 'change', a: 1, b: 2 },
    { type: 'del', a: 2, before: 3 },
  ]);
  assert.deepEqual(Helpers.blockChanges(['a', 'b'], ['a', 'b']), []);
  assert.deepEqual(Helpers.blockChanges(['a', 'old one'], ['a']), [{ type: 'del', a: 1, before: 1 }]);
});

test('wordChanges gives inserted ranges and removed text as offsets into the new text', () => {
  const after = 'The quick red fox jumps.';
  const { ins, del } = Helpers.wordChanges('The quick brown fox really jumps.', after);
  assert.deepEqual(ins.map(r => after.slice(r[0], r[1])), ['red']);
  assert.deepEqual(del, [
    { at: after.indexOf('red'), text: 'brown' },
    { at: after.indexOf('jumps'), text: 'really' },
  ]);
  assert.deepEqual(Helpers.wordChanges('same  text', 'same text'), { ins: [], del: [] });
});

test('blockChanges pairs an equal run of unrelated blocks in order', () => {
  assert.deepEqual(Helpers.blockChanges(['Step', '2', 'ok'], ['Step', '3', 'ok']), [{ type: 'change', a: 1, b: 1 }]);
});

test('blockChanges pairs the unrelated block next to a resembling pair', () => {
  assert.deepEqual(Helpers.blockChanges(['Copy data and indexes', '4 hours', 'end'], ['Copy tables and indexes', '5 days', 'end']),
    [{ type: 'change', a: 0, b: 0 }, { type: 'change', a: 1, b: 1 }]);
});

test('source mapping skips hidden markup and ignores it as context', () => {
  const Core = require('../annotator-core.js');
  const src = '## Leveraging GenAI in EPM SDLC\n\n<table>\n' +
    '<tr style="background: #fee"><td><code title="dev/DEPM-1-olap">dev/DEPM-1</code></td><td><span title="EPM team">EPM</span></td></tr>\n' +
    '</table>\n\nSee [DEPM-1](https://x.test/DEPM-1) for more.';
  const hidden = Core.hiddenRanges(src);
  const at = (needle, from) => src.indexOf(needle, from || 0);
  // The reviewer cell: rendered context runs across cells, with no tags.
  const cell = Helpers.findInSource(src, 'EPM', 'dev/DEPM-1', '\n\nSee DEPM-1 for more.', hidden);
  assert.equal(cell.start, at('>EPM<') + 1);
  // Inside "dev/DEPM-1": the visible text, never the title attribute.
  const branch = Helpers.findInSource(src, 'EPM', 'dev/D', '-1EPM', hidden);
  assert.equal(branch.start, at('>dev/DEPM-1<') + 6);
  // Link text, never the address.
  const link = Helpers.findInSource(src, 'EPM', 'See D', '-1 for more.', hidden);
  assert.equal(link.start, at('[DEPM-1]') + 2);
  // Text that exists only inside hidden markup is not found at all.
  assert.equal(Helpers.findInSource(src, 'x.test', '', '', hidden), null);
  assert.equal(Helpers.findInSource(src, 'team', '', '', hidden), null);
});

test('source mapping tells identical sections apart by occurrence', () => {
  const block = 'Jira: Open\nFeature build: none since 13 Nov.\n\n';
  const src = block + block + block;
  const pick = (nth) => Helpers.findInSource(src, 'Nov', 'Feature build: none since 13 ', '.', [], nth).start;
  assert.deepEqual([pick(0), pick(1), pick(2)], [0, 1, 2].map(i => i * block.length + block.indexOf('Nov')));
});

test('hiddenRanges lists comments, listed tags and link addresses only', () => {
  const Core = require('../annotator-core.js');
  const src = 'a <b>x</b> <angle> <!-- c --> [t](http://u/(v)) end';
  assert.deepEqual(Core.hiddenRanges(src).map(r => src.slice(r[0], r[1])), ['<b>', '</b>', '<!-- c -->', '(http://u/(v))']);
});
