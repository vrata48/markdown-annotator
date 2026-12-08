/* Browser-independent application helpers. Kept as a classic UMD script so
 * the static app can load it directly and Node can exercise it in CI. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AnnotatorAppHelpers = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function decodePart(value) {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  }

  function normalizeTypography(str) {
    const out = [];
    const map = [];
    let inSpace = false;
    let last = '';
    for (let i = 0; i < str.length; i++) {
      let c = str[i];
      if (c === '\u2018' || c === '\u2019' || c === '\u02bc') c = "'";
      else if (c === '\u201c' || c === '\u201d') c = '"';
      else if (c === '\u2013' || c === '\u2014') c = '-';
      else if (c === '\u2026') c = '.';
      else if (c === '\u00a0') c = ' ';
      if (/\s/.test(c)) {
        if (!inSpace) { out.push(' '); map.push(i); }
        inSpace = true;
        last = ' ';
        continue;
      }
      inSpace = false;
      if ((c === '-' || c === '.') && last === c) continue;
      out.push(c);
      map.push(i);
      last = c;
    }
    return { norm: out.join(''), map };
  }

  // The source as the reader sees it: inline markers, link syntax, escapes
  // and block prefixes removed, with map[i] = source index of output char i.
  // A selection such as "do planning sheetu." must match "do **planning
  // sheetu**." — the rendered text has no markers, the source does.
  function stripInlineMarkup(str) {
    const out = [];
    const map = [];
    const isWordChar = (c) => !!c && /[\p{L}\p{N}]/u.test(c);
    let i = 0;
    let lineStart = true;
    while (i < str.length) {
      const c = str[i];
      let skip = 0;
      if (lineStart) {
        const m = str.slice(i, i + 24).match(/^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|>[ \t]?|#{1,6}[ \t]+)/);
        if (m) skip = m[0].length;
      }
      if (!skip) {
        if (c === '\\' && i + 1 < str.length && /[\\`*_{}\[\]()#+\-.!~>|"']/.test(str[i + 1])) {
          // An escaped character is literal text: keep it, drop the backslash.
          out.push(str[i + 1]);
          map.push(i + 1);
          lineStart = false;
          i += 2;
          continue;
        }
        if (c === '*' || c === '`' || c === '~') {
          let j = i;
          while (j < str.length && str[j] === c) j++;
          if (c !== '~' || j - i >= 2) skip = j - i;
        } else if (c === '_') {
          let j = i;
          while (j < str.length && str[j] === '_') j++;
          // Intraword underscores (x86_64, foo_bar) are text, not emphasis.
          if (!(isWordChar(str[i - 1]) && isWordChar(str[j]))) skip = j - i;
        } else if (c === '!' && str[i + 1] === '[') skip = 2;
        else if (c === '[') skip = 1;
        else if (c === ']') {
          const m = str.slice(i, i + 400).match(/^\]\([^)\n]*\)|^\]\[[^\]\n]*\]/);
          skip = m ? m[0].length : 1;
        }
      }
      if (skip) {
        lineStart = false;
        i += skip;
        continue;
      }
      out.push(c);
      map.push(i);
      lineStart = c === '\n';
      i++;
    }
    return { text: out.join(''), map };
  }

  // Markup stripped, then typography normalized, with one map back to source.
  function matchView(source) {
    const stripped = stripInlineMarkup(source);
    const normalized = normalizeTypography(stripped.text);
    return { norm: normalized.norm, map: normalized.map.map(i => stripped.map[i]) };
  }

  function stripMarkdownInline(value) {
    return value
      .replace(/\*\*\*(.*?)\*\*\*/g, '$1')
      .replace(/\*\*(.*?)\*\*/g, '$1')
      .replace(/\*(.*?)\*/g, '$1')
      .replace(/~~(.*?)~~/g, '$1')
      .replace(/`(.*?)`/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '');
  }

  function lcsLength(a, b) {
    if (!a || !b) return 0;
    const prev = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      let prevDiag = 0;
      for (let j = 1; j <= b.length; j++) {
        const temp = prev[j];
        if (a[i - 1] === b[j - 1]) prev[j] = prevDiag + 1;
        else prev[j] = Math.max(prev[j], prev[j - 1]);
        prevDiag = temp;
      }
    }
    return prev[b.length];
  }

  // `hidden`: sorted [start, end) source ranges the reader never sees (HTML
  // tags, comments — Core.hiddenRanges). A match inside one is no match (it
  // would annotate an attribute value), and they are left out of the text
  // around a candidate: a table row is mostly tags, and counted as context
  // they made every cell lose to a same-worded passage in plain prose.
  // `nth`: how many times the selected text occurs in the rendered document
  // before the selection. It only settles what the context cannot: the same
  // words in identical surroundings (repeated sections of a report).
  function findInSource(source, selectedText, beforeCtx, afterCtx, hidden, nth) {
    hidden = hidden || [];
    // Index of the first hidden range that ends after pos.
    const firstAfter = (pos) => {
      let lo = 0, hi = hidden.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (hidden[mid][1] > pos) hi = mid; else lo = mid + 1; }
      return lo;
    };
    const isHidden = (start, end) => { const r = hidden[firstAfter(start)]; return !!r && r[0] < end; };
    const visibleBefore = (pos, n) => {
      let out = '', to = pos;
      for (let k = firstAfter(pos) - 1; out.length < n && to > 0; k--) {
        const floor = k >= 0 ? hidden[k][1] : 0;
        const from = Math.max(floor, to - (n - out.length));
        out = source.slice(from, to) + out;
        if (k < 0 || from > floor) break;
        to = hidden[k][0];
      }
      return out;
    };
    const visibleAfter = (pos, n) => {
      let out = '', from = pos;
      for (let k = firstAfter(pos); out.length < n && from < source.length; k++) {
        const ceil = k < hidden.length ? hidden[k][0] : source.length;
        const to = Math.min(ceil, from + (n - out.length));
        out += source.slice(from, to);
        if (k >= hidden.length || to < ceil) break;
        from = hidden[k][1];
      }
      return out;
    };
    const normalizedSel = selectedText.replace(/\r\n/g, '\n');
    let candidates = [];
    let pos = -1;
    while ((pos = source.indexOf(normalizedSel, pos + 1)) !== -1) {
      candidates.push({ start: pos, end: pos + normalizedSel.length, score: 0 });
    }
    const wrappers = [['**', '**'], ['*', '*'], ['__', '__'], ['_', '_'], ['`', '`'], ['~~', '~~'], ['***', '***']];
    for (const [open, close] of wrappers) {
      let at = -1;
      const wrapped = open + normalizedSel + close;
      while ((at = source.indexOf(wrapped, at + 1)) !== -1) {
        candidates.push({ start: at + open.length, end: at + open.length + normalizedSel.length, score: 1 });
      }
    }
    candidates = candidates.filter(c => !isHidden(c.start, c.end));
    if (!candidates.length) {
      // Neither a literal nor a wholly wrapped occurrence: compare against the
      // reader's view of the source (markers removed, typography normalized).
      const selNorm = normalizeTypography(normalizedSel).norm.trim();  // rendered text carries no markers
      const view = matchView(source);
      if (selNorm) {
        let at = -1;
        while ((at = view.norm.indexOf(selNorm, at + 1)) !== -1) {
          // End right after the last matched character, so a marker that
          // follows it (the closing ** of a bold run) stays outside — but a
          // run the normalization collapsed ("..." → ".") is taken whole.
          let end = view.map[at + selNorm.length - 1] + 1;
          const last = source[end - 1];
          if (last === '.' || last === '-') while (source[end] === last) end++;
          candidates.push({ start: view.map[at], end, score: -1 });
        }
      }
      candidates = candidates.filter(c => !isHidden(c.start, c.end));
    }
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    const before = stripMarkdownInline(beforeCtx).slice(-40);
    const after = stripMarkdownInline(afterCtx).slice(0, 40);
    for (const candidate of candidates) {
      const sourceBefore = stripMarkdownInline(visibleBefore(candidate.start, 80)).slice(-40);
      const sourceAfter = stripMarkdownInline(visibleAfter(candidate.end, 80)).slice(0, 40);
      candidate.score += lcsLength(before, sourceBefore) + lcsLength(after, sourceAfter);
    }
    candidates.sort((a, b) => b.score - a.score);
    // Near-identical neighbours (table rows that differ in one far cell) tie
    // on 40 characters: let all the context the caller gave settle it.
    const tied = candidates.filter(c => c.score === candidates[0].score);
    if (tied.length > 1) {
      const wideBefore = stripMarkdownInline(beforeCtx);
      const wideAfter = stripMarkdownInline(afterCtx);
      for (const c of tied) {
        c.wide = lcsLength(wideBefore, stripMarkdownInline(visibleBefore(c.start, wideBefore.length + 40)).slice(-wideBefore.length)) +
          lcsLength(wideAfter, stripMarkdownInline(visibleAfter(c.end, wideAfter.length + 40)).slice(0, wideAfter.length));
      }
      tied.sort((a, b) => b.wide - a.wide);
      const same = tied.filter(c => c.wide === tied[0].wide);
      if (same.length > 1 && nth != null) {
        const starts = [...new Set(candidates.map(c => c.start))].sort((a, b) => a - b);
        const off = (c) => Math.abs(starts.indexOf(c.start) - nth);
        same.sort((a, b) => off(a) - off(b));
        return same[0];
      }
      return tied[0];
    }
    return candidates[0];
  }

  function folderChildren(entries) {
    const byName = (a, b) =>
      String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' }) ||
      String(a.name).localeCompare(String(b.name));
    const kept = (entries || []).filter(e => e && e.name &&
      !String(e.name).startsWith('.') && e.name !== 'node_modules' &&
      (e.kind === 'directory' || /\.(md|markdown|mdx|txt)$/i.test(e.name)));
    return kept.filter(e => e.kind === 'directory').sort(byName)
      .concat(kept.filter(e => e.kind !== 'directory').sort(byName));
  }

  function annotationGroups(items) {
    const byGroup = new Map();
    const groups = [];
    for (const item of items || []) {
      const label = item.comment || item.text2 || item.text || 'Annotation';
      const normalized = String(label).replace(/\s+/g, ' ').trim();
      if (byGroup.has(item.group)) {
        const existing = byGroup.get(item.group);
        if (item.comment) { existing.label = normalized; existing.comment = item.comment; }
        continue;
      }
      // `comment` keeps the raw text (line breaks intact) so the navigator can
      // read a thread's messages; `label` is the one-line form for display.
      const group = { group: item.group, kind: item.kind, label: normalized, comment: item.comment || '' };
      byGroup.set(item.group, group);
      groups.push(group);
    }
    return groups;
  }

  // ── Changes since the last reload ────────────────────────────────────────

  // Longest-common-subsequence diff of two string arrays as an ordered list of
  // {type: 'same'|'del'|'add', a, b} (a = index in `before`, b = in `after`).
  // The shared head and tail are skipped first, so the quadratic table only
  // covers the part that differs; past SEQ_DIFF_CELLS that part is reported
  // as wholly replaced instead of freezing the page.
  const SEQ_DIFF_CELLS = 6e6;
  function seqDiff(before, after) {
    const ops = [];
    let head = 0;
    const max = Math.min(before.length, after.length);
    while (head < max && before[head] === after[head]) { ops.push({ type: 'same', a: head, b: head }); head++; }
    let tail = 0;
    while (tail < max - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    const n = before.length - head - tail, m = after.length - head - tail;
    if (n && m && (n + 1) * (m + 1) <= SEQ_DIFF_CELLS) {
      const w = m + 1;
      const table = new Uint32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          table[i * w + j] = before[head + i] === after[head + j]
            ? table[(i + 1) * w + j + 1] + 1
            : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
        }
      }
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (before[head + i] === after[head + j]) { ops.push({ type: 'same', a: head + i, b: head + j }); i++; j++; }
        else if (table[(i + 1) * w + j] >= table[i * w + j + 1]) { ops.push({ type: 'del', a: head + i }); i++; }
        else { ops.push({ type: 'add', b: head + j }); j++; }
      }
      for (; i < n; i++) ops.push({ type: 'del', a: head + i });
      for (; j < m; j++) ops.push({ type: 'add', b: head + j });
    } else {
      for (let i = 0; i < n; i++) ops.push({ type: 'del', a: head + i });
      for (let j = 0; j < m; j++) ops.push({ type: 'add', b: head + j });
    }
    for (let k = tail; k > 0; k--) ops.push({ type: 'same', a: before.length - k, b: after.length - k });
    return ops;
  }

  // Words and single punctuation marks with their offsets; whitespace is not a
  // token, so re-wrapped text compares equal.
  function diffTokens(text) {
    const out = [];
    const re = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
    let m;
    while ((m = re.exec(text))) out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
    return out;
  }

  function similarity(a, b) {
    const ta = diffTokens(a).map(t => t.text), tb = diffTokens(b).map(t => t.text);
    if (!ta.length || !tb.length) return 0;
    const same = seqDiff(ta, tb).filter(op => op.type === 'same').length;
    return 2 * same / (ta.length + tb.length);
  }

  // Block-level changes between two lists of block texts, in document order:
  // {type: 'change', a, b} for a block that was reworded, 'add' {b} for a new
  // one, 'del' {a} for one that is gone. Unchanged blocks are left out. Within
  // a run of differences a new block is first paired with the removed block
  // it still resembles. What lies between two such pairs is paired in order
  // when it swaps N blocks for N others (a table cell going from "4 hours" to
  // "5 days" shares no word, but it is that cell, changed); otherwise it is
  // removals followed by additions.
  function blockChanges(before, after) {
    const out = [];
    let dels = [], adds = [];
    const flush = () => {
      const anchors = [];  // [index in dels, index in adds] of resembling pairs
      let d = 0;
      adds.forEach((b, ai) => {
        for (let k = d; k < dels.length; k++) {
          if (similarity(before[dels[k]], after[b]) >= 0.4) { anchors.push([k, ai]); d = k + 1; break; }
        }
      });
      anchors.push([dels.length, adds.length]);
      let d0 = 0, a0 = 0;
      for (const [dk, ak] of anchors) {
        const gone = dels.slice(d0, dk), fresh = adds.slice(a0, ak);
        if (gone.length === fresh.length) {
          gone.forEach((a, i) => out.push({ type: 'change', a, b: fresh[i] }));
        } else {
          const at = fresh.length ? fresh[0] : (ak < adds.length ? adds[ak] : nextB);
          for (const a of gone) out.push({ type: 'del', a, before: at });
          for (const b of fresh) out.push({ type: 'add', b });
        }
        if (dk < dels.length) out.push({ type: 'change', a: dels[dk], b: adds[ak] });
        d0 = dk + 1; a0 = ak + 1;
      }
      dels = []; adds = [];
    };
    // `before` on a removal = index of the new block it sat in front of
    // (after.length when it was at the end).
    let nextB = after.length;
    const ops = seqDiff(before, after);
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.type === 'del') dels.push(op.a);
      else if (op.type === 'add') adds.push(op.b);
      else { nextB = op.b; flush(); }
    }
    nextB = after.length;
    flush();
    return out;
  }

  // Word-level changes inside one reworded block, as offsets into `after`:
  // `ins` = [start, end) ranges of new text, `del` = {at, text} removed text
  // and the offset it sat in front of.
  function wordChanges(before, after) {
    const ta = diffTokens(before), tb = diffTokens(after);
    const ops = seqDiff(ta.map(t => t.text), tb.map(t => t.text));
    const ins = [], del = [];
    let i = 0;
    while (i < ops.length) {
      if (ops[i].type === 'same') { i++; continue; }
      const type = ops[i].type;
      let j = i;
      while (j + 1 < ops.length && ops[j + 1].type === type) j++;
      if (type === 'add') {
        ins.push([tb[ops[i].b].start, tb[ops[j].b].end]);
      } else {
        // Sits before the next token of `after` that follows in the op list.
        let at = after.length;
        for (let k = j + 1; k < ops.length; k++) {
          if (ops[k].type !== 'del') { at = tb[ops[k].b].start; break; }
        }
        del.push({ at, text: before.slice(ta[ops[i].a].start, ta[ops[j].a].end) });
      }
      i = j + 1;
    }
    return { ins, del };
  }

  // ── Shared sessions (collab.js) ──────────────────────────────────────────

  // The single contiguous edit turning `before` into `after`, or null when
  // they are equal: {index, remove, insert} in UTF-16 code units, which is
  // also how Y.Text counts. Every app mutation is one localized splice
  // (an annotation inserted, a group removed or accepted), so the
  // common-prefix/common-suffix span is exactly that splice. The span is
  // widened so it never starts or ends between the halves of a surrogate
  // pair: a lone surrogate would not survive the UTF-8 encoding of an update.
  function textDiff(before, after) {
    if (before === after) return null;
    const max = Math.min(before.length, after.length);
    let start = 0;
    while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
    if (start > 0 && isHighSurrogate(before.charCodeAt(start - 1))) start--;
    let endBefore = before.length, endAfter = after.length;
    while (endBefore > start && endAfter > start &&
      before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)) { endBefore--; endAfter--; }
    if (endBefore < before.length && isLowSurrogate(before.charCodeAt(endBefore))) { endBefore++; endAfter++; }
    return { index: start, remove: endBefore - start, insert: after.slice(start, endAfter) };
  }
  function isHighSurrogate(code) { return code >= 0xD800 && code <= 0xDBFF; }
  function isLowSurrogate(code) { return code >= 0xDC00 && code <= 0xDFFF; }

  // A share link carries the room id and the encryption key in the URL
  // fragment (never sent to any server): "#share=<room>.<key>", both base64url.
  const SHARE_PART = /^[A-Za-z0-9_-]{16,64}$/;
  function shareHash(room, key) { return '#share=' + room + '.' + key; }
  function parseShareHash(hash) {
    const m = /(?:^|[#&])share=([^&.]+)\.([^&]+)/.exec(String(hash || ''));
    if (!m || !SHARE_PART.test(m[1]) || !SHARE_PART.test(m[2])) return null;
    return { room: m[1], key: m[2] };
  }

  // Comments made in a shared session carry their author as plain text so the
  // file stays readable anywhere: "@Name: comment".
  function tagAuthor(name, comment) {
    const who = String(name || '').replace(/\s+/g, ' ').trim();
    const text = String(comment || '');
    if (!who) return text;
    return '@' + who + ': ' + text;
  }

  return {
    normalizeTypography,
    stripMarkdownInline,
    lcsLength,
    findInSource,
    stripInlineMarkup,
    annotationGroups,
    folderChildren,
    textDiff,
    seqDiff,
    blockChanges,
    wordChanges,
    shareHash,
    parseShareHash,
    tagAuthor,
  };
});
