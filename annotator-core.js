/*
 * annotator-core.js — source-level annotation logic shared by the browser app
 * (index.html) and the headless test harness (.lab/workspace/harness).
 *
 * Pure functions over markdown *source strings* — no DOM. The browser handles
 * DOM selection → source range/offset; this module decides whether a target is
 * annotatable, builds the annotated source, and renders for structural compare.
 *
 * Works as a <script> global (window.AnnotatorCore) and as a CommonJS module.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AnnotatorCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // CriticMarkup forms, tried in this order at each position:
  //   1) paired highlight+comment {== text ==}{>> comment <<}  (groups 1,2)
  //   2) standalone highlight      {== text ==}                (group 3)
  //   3) standalone point comment  {>> comment <<}             (group 4)
  //   4) deletion                  {-- text --}                (group 5)
  //   5) insertion                 {++ text ++}                (group 6)
  //   6) substitution              {~~ old ~> new ~~}          (groups 7,8)
  // Standalone highlights are used for the non-last blocks of a multi-block
  // annotation, which all share the single trailing comment (one "group").
  // Text/comment groups are "tempered" so they cannot span across their own
  // closer (==} / <<} / --} / ++} / ~~}); otherwise a standalone highlight
  // between a {==…==} and a later {>>…<<} would be swallowed into one giant
  // pair match.
  const CM_ANY = /\{==\s*((?:(?!==\})[\s\S])*?)\s*==\}\{>>\s*((?:(?!<<\})[\s\S])*?)\s*<<\}|\{==\s*((?:(?!==\})[\s\S])*?)\s*==\}|\{>>\s*((?:(?!<<\})[\s\S])*?)\s*<<\}|\{--((?:(?!--\})[\s\S])*?)--\}|\{\+\+((?:(?!\+\+\})[\s\S])*?)\+\+\}|\{~~((?:(?!~>|~~\})[\s\S])*?)~>((?:(?!~~\})[\s\S])*?)~~\}/g;

  // Generated, source-visible briefing for people and LLMs consuming an
  // annotated file outside the app. Exact boundary markers let the app refresh
  // or remove the block without ever guessing which user-authored text it owns.
  const REVIEW_START = '<!-- markdown-annotator:review:start -->';
  const REVIEW_END = '<!-- markdown-annotator:review:end -->';

  function preambleEnd(src) {
    let pos = src.charCodeAt(0) === 0xFEFF ? 1 : 0;
    const fm = src.slice(pos).match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
    if (fm) pos += fm[0].length;
    return pos;
  }

  function reviewBriefRange(src) {
    // Current files place the brief after an optional BOM/frontmatter. Accept
    // position zero too so an older/plain brief can still be cleaned up if a
    // frontmatter block is later added underneath it.
    const expected = preambleEnd(src);
    const start = src.startsWith(REVIEW_START, expected) ? expected
      : src.startsWith(REVIEW_START, 0) ? 0 : -1;
    if (start < 0) return null;
    const markerEnd = src.indexOf(REVIEW_END, start + REVIEW_START.length);
    if (markerEnd < 0) return null; // malformed/user text: preserve it
    let end = markerEnd + REVIEW_END.length;
    // syncReviewBrief always owns exactly two separator newlines after its
    // block. Removing them restores the pre-brief source byte-for-byte.
    for (let i = 0; i < 2; i++) {
      if (src.startsWith('\r\n', end)) end += 2;
      else if (src.startsWith('\n', end)) end += 1;
      else break;
    }
    return { start, end, markdownStart: start + REVIEW_START.length, markdownEnd: markerEnd };
  }

  function removeReviewBrief(src) {
    const range = reviewBriefRange(src);
    return range ? src.slice(0, range.start) + src.slice(range.end) : src;
  }

  function briefText(value, max) {
    let text = String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .replace(/markdown-annotator:review:(?:start|end)/gi, 'markdown-annotator review marker')
      .trim();
    if (max && text.length > max) text = text.slice(0, Math.max(1, max - 1)).trimEnd() + '…';
    return text;
  }

  // Markdown code span with a delimiter longer than any backtick run in the
  // value. Besides being readable/copyable, this keeps CriticMarkup-looking
  // examples in comments literal to scanAnnotations.
  function briefCode(value, max) {
    const text = briefText(value, max) || 'empty';
    const runs = text.match(/`+/g) || [];
    const width = runs.reduce((n, run) => Math.max(n, run.length), 0) + 1;
    const ticks = '`'.repeat(width);
    const pad = /^[ `]|[ `]$/.test(text) ? ' ' : '';
    return ticks + pad + text + pad + ticks;
  }

  function nearbyText(src, pos) {
    const before = briefText(src.slice(Math.max(0, pos - 55), pos), 55);
    const after = briefText(src.slice(pos, Math.min(src.length, pos + 55)), 55);
    const joined = (before ? '…' + before : '') + (after ? after + '…' : '');
    return joined || 'document position';
  }

  function reviewGroups(src, items) {
    const groups = [];
    const byId = new Map();
    for (const item of items) {
      let group = byId.get(item.group);
      if (!group) {
        group = { group: item.group, items: [], first: item };
        byId.set(item.group, group);
        groups.push(group);
      }
      group.items.push(item);
      if (item.comment) group.comment = item.comment;
    }
    for (const group of groups) {
      const first = group.first;
      group.bodyLine = 1 + (src.slice(0, first.mStart).match(/\n/g) || []).length;
      if (first.kind === 'point') {
        group.entry = '**Point comment** near ' + briefCode(nearbyText(src, first.mStart), 110) +
          ' — ' + briefCode(group.comment, 180);
      } else if (first.kind === 'del') {
        group.entry = '**Suggested deletion** ' + briefCode(first.text, 120);
      } else if (first.kind === 'ins') {
        group.entry = '**Suggested insertion** ' + briefCode(first.text, 120) +
          ' near ' + briefCode(nearbyText(src, first.mStart), 90);
      } else if (first.kind === 'sub') {
        group.entry = '**Suggested replacement** ' + briefCode(first.text, 100) +
          ' → ' + briefCode(first.text2, 100);
      } else {
        const passages = group.items.filter(item => item.text).map(item => briefText(item.text, 90));
        const target = passages.length > 1 ? passages.join(' … ') : passages[0] || 'passage';
        group.entry = '**Comment** on ' + briefCode(target, 180) + ' — ' + briefCode(group.comment, 180);
      }
    }
    return groups;
  }

  // Regenerate the AI-facing brief from the actual CriticMarkup. The block is
  // absent when there are no unresolved annotations, so resolving the last one
  // restores the original document (apart from that resolved mutation itself).
  function syncReviewBrief(src) {
    const body = removeReviewBrief(src);
    const items = scanAnnotations(body);
    if (!items.length) return body;

    const groups = reviewGroups(body, items);
    const nl = body.includes('\r\n') ? '\r\n' : '\n';
    const insertAt = preambleEnd(body);
    const lines = [
      REVIEW_START,
      '> **Annotation review brief (generated)**',
      '>',
      '> This document contains **' + groups.length + ' unresolved annotation' + (groups.length === 1 ? '' : 's') +
        '** in CriticMarkup. Start with this index, then go directly to the listed source line or search for the quoted passage. Address comments beside highlighted passages; accept or reject suggested edits. This block is maintained by Markdown Annotator.',
      '>',
      '> Passage comments use `{==passage==}{>>comment<<}` and point comments use `{>>comment<<}`. Suggested changes use `{--old--}`, `{++new++}`, or `{~~old~>new~~}`. Keep proposed changes in CriticMarkup for human review, and remove a comment only after addressing it.',
      '>',
      '> **Annotation index**',
    ];
    // Every entry occupies one source line; adding the block plus its two owned
    // separator newlines shifts all body annotations by a stable line count.
    const shiftedBy = lines.length + groups.length + 2;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const line = group.first.mStart >= insertAt ? group.bodyLine + shiftedBy : group.bodyLine;
      lines.push('> ' + (i + 1) + '. **Line ' + line + ':** ' + group.entry);
    }
    lines.push(REVIEW_END);
    const block = lines.join(nl) + nl + nl;
    return body.slice(0, insertAt) + block + body.slice(insertAt);
  }

  // Parse all annotations in document order, assigning a GROUP id: a run of
  // standalone highlights binds to the following paired comment (they form one
  // logical annotation); a lone pair or point is its own group.
  function scanAnnotations(src) {
    const items = [];
    let gid = 0, pending = [], pos = 0, fenceIndex = 0;
    // CriticMarkup-looking text inside a fence is source code/documentation,
    // not an annotation. Excluding it here (not only during rendering) prevents
    // a literal standalone highlight from binding to a real pair after the
    // fence and being rewritten when that visible annotation is deleted.
    const fences = protectedCodeRanges(src);
    // Never use CM_ANY to scan untrusted documents. With a long run of an
    // unclosed opener (for example `{==` repeated thousands of times), the
    // tempered alternatives re-scan the rest of the string at every opener.
    // This single-pass parser keeps the same CriticMarkup grammar without the
    // quadratic worst case that could freeze the browser on a remote document.
    const last = {
      highlight: src.lastIndexOf('==}'),
      point: src.lastIndexOf('<<}'),
      del: src.lastIndexOf('--}'),
      ins: src.lastIndexOf('++}'),
      sub: src.lastIndexOf('~~}'),
      arrow: src.lastIndexOf('~>'),
    };
    while (pos < src.length) {
      const start = src.indexOf('{', pos);
      if (start < 0 || start + 2 >= src.length) break;
      while (fenceIndex < fences.length && start >= fences[fenceIndex][1]) fenceIndex++;
      const fence = fences[fenceIndex];
      if (fence && start >= fence[0]) { pos = fence[1]; continue; }
      let it = null, close, next;
      if (src.startsWith('{==', start) && last.highlight >= start + 3) {
        close = src.indexOf('==}', start + 3);
        if (close >= 0) {
          const text = src.slice(start + 3, close).trim();
          next = close + 3;
          if (src.startsWith('{>>', next) && last.point >= next + 3) {
            const commentClose = src.indexOf('<<}', next + 3);
            if (commentClose >= 0) {
              it = { kind: 'pair', text, comment: src.slice(next + 3, commentClose).trim(), mStart: start, mEnd: commentClose + 3 };
            }
          }
          if (!it) it = { kind: 'highlight', text, comment: '', mStart: start, mEnd: close + 3 };
        }
      } else if (src.startsWith('{>>', start) && last.point >= start + 3) {
        close = src.indexOf('<<}', start + 3);
        if (close >= 0) it = { kind: 'point', text: '', comment: src.slice(start + 3, close).trim(), mStart: start, mEnd: close + 3 };
      } else if (src.startsWith('{--', start) && last.del >= start + 3) {
        close = src.indexOf('--}', start + 3);
        if (close >= 0) it = { kind: 'del', text: src.slice(start + 3, close), comment: '', mStart: start, mEnd: close + 3 };
      } else if (src.startsWith('{++', start) && last.ins >= start + 3) {
        close = src.indexOf('++}', start + 3);
        if (close >= 0) it = { kind: 'ins', text: src.slice(start + 3, close), comment: '', mStart: start, mEnd: close + 3 };
      } else if (src.startsWith('{~~', start) && last.sub >= start + 3 && last.arrow >= start + 3) {
        // The old side of a substitution cannot contain either delimiter. Its
        // first `~~}` therefore wins: a later `~>` must not resurrect an
        // otherwise malformed substitution.
        close = src.indexOf('~~}', start + 3);
        const arrow = src.indexOf('~>', start + 3);
        if (close >= 0 && arrow >= 0 && arrow < close) it = { kind: 'sub', text: src.slice(start + 3, arrow), text2: src.slice(arrow + 2, close), comment: '', mStart: start, mEnd: close + 3 };
      }
      if (!it) { pos = start + 1; continue; }
      if (it.kind === 'highlight') { it.group = -1; pending.push(it); }
      else if (it.kind === 'pair') { const g = gid++; pending.forEach(p => p.group = g); pending = []; it.group = g; }
      else { pending.forEach(p => p.group = gid++); pending = []; it.group = gid++; }
      items.push(it);
      pos = it.mEnd;
    }
    pending.forEach(p => { if (p.group < 0) p.group = gid++; });
    return items;
  }

  // Rewrite the source by replacing every annotation in `group`. Highlights and
  // pairs unwrap to their text; points vanish. For suggested edits this is the
  // REJECT action: deletion keeps the original text, insertion vanishes, and a
  // substitution reverts to the old text. Right-to-left to keep offsets valid.
  function deleteGroup(src, group) {
    return replaceGroup(src, group, function (it) {
      if (it.kind === 'point' || it.kind === 'ins') return '';
      if (it.kind === 'del') return it.text;
      if (it.kind === 'sub') return it.text;
      return it.text.trim();
    });
  }

  // ACCEPT a suggested edit: deletion removes the text, insertion keeps it,
  // substitution takes the new text. Comment kinds unwrap like deleteGroup.
  function acceptGroup(src, group) {
    return replaceGroup(src, group, function (it) {
      if (it.kind === 'point' || it.kind === 'del') return '';
      if (it.kind === 'ins') return it.text;
      if (it.kind === 'sub') return it.text2;
      return it.text.trim();
    });
  }

  function replaceGroup(src, group, replacement) {
    let out = src;
    const items = scanAnnotations(src);
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k];
      if (it.group !== group) continue;
      out = out.slice(0, it.mStart) + replacement(it) + out.slice(it.mEnd);
    }
    return out;
  }

  // Strip ALL annotations for a clean export: comments unwrap/vanish and
  // suggested edits revert to the original text (reject semantics). Literal
  // CriticMarkup inside code fences is documentation, not markup — kept as-is.
  function stripAll(src) {
    src = removeReviewBrief(src);
    let out = src;
    const fences = codeFenceRanges(src);
    const items = scanAnnotations(src);
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k];
      if (inAnyRange(it.mStart, fences)) continue;
      let rep;
      if (it.kind === 'point' || it.kind === 'ins') rep = '';
      else if (it.kind === 'del' || it.kind === 'sub') rep = it.text;
      else rep = it.text.trim();
      out = out.slice(0, it.mStart) + rep + out.slice(it.mEnd);
    }
    return out;
  }

  // A comment is embedded verbatim between {>> and <<}, so a literal "<<}" in
  // the user's text would close the annotation early and spill the remainder
  // into the document as body text. Break the token with a space — the comment
  // stays readable to both humans and LLMs, and the file stays parseable.
  function safeComment(s) {
    return String(s == null ? '' : s).replace(/<<\}/g, '<< }');
  }

  // Wrap [start,end) in a substitution suggestion {~~old~>new~~}.
  function suggestEdit(src, start, end, replacement) {
    const old = src.slice(start, end);
    return src.slice(0, start) + '{~~' + old + '~>' + replacement + '~~}' + src.slice(end);
  }

  // Change a group's comment (only its pair/point member carries the comment).
  // Suggested edits (del/ins/sub) carry no comment and are left untouched.
  function updateGroup(src, group, newComment) {
    newComment = safeComment(newComment);
    let out = src;
    const items = scanAnnotations(src);
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k];
      if (it.group !== group) continue;
      if (it.kind === 'del' || it.kind === 'ins' || it.kind === 'sub') continue;
      let rep;
      if (it.kind === 'point') rep = '{>> ' + newComment + ' <<}';
      else if (it.kind === 'pair') rep = '{== ' + it.text.trim() + ' ==}{>> ' + newComment + ' <<}';
      else rep = '{== ' + it.text.trim() + ' ==}';
      out = out.slice(0, it.mStart) + rep + out.slice(it.mEnd);
    }
    return out;
  }

  function getGroupComment(src, group) {
    for (const it of scanAnnotations(src)) {
      if (it.group === group && (it.kind === 'pair' || it.kind === 'point')) return it.comment.trim();
    }
    return '';
  }

  // A comment is a thread of messages, one per line signed "@Name: text" (the
  // form shared sessions already write). Any other line continues the previous
  // message; text before the first signed line is one unsigned message. A
  // plain old comment is a thread of one.
  const THREAD_LINE = /^@([^:\n]{1,60}):(?:[ \t]|$)/;
  function parseThread(comment) {
    const messages = [];
    let current = null;
    for (const line of String(comment == null ? '' : comment).split(/\r?\n/)) {
      const m = THREAD_LINE.exec(line);
      if (m) {
        current = { author: m[1].trim(), text: line.slice(m[0].length) };
        messages.push(current);
      } else if (current) {
        current.text += '\n' + line;
      } else {
        current = { author: '', text: line };
        messages.push(current);
      }
    }
    for (const msg of messages) msg.text = msg.text.trim();
    return messages.filter(msg => msg.text || msg.author);
  }

  // Append a reply to a group's comment as ONE insertion (never a rewrite):
  // shared sessions push a prefix/suffix diff, and Yjs keeps both of two
  // concurrent insertions at the same spot, so two people replying to the
  // same comment at once both keep their reply. A rewrite would duplicate
  // the original text when two rewrites collided.
  function replyToGroup(src, group, name, text) {
    const who = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
    const body = safeComment(String(text == null ? '' : text).trim());
    if (!body) return src;
    const line = (who ? '@' + who + ': ' : '') + body;
    for (const it of scanAnnotations(src)) {
      if (it.group !== group || (it.kind !== 'pair' && it.kind !== 'point')) continue;
      // The comment body sits between the last "{>>" of the marker and its
      // closing "<<}"; insert after its last non-whitespace character so the
      // marker keeps whatever padding it had.
      const close = it.mEnd - 3;
      const open = src.lastIndexOf('{>>', close) + 3;
      let at = close;
      while (at > open && /\s/.test(src[at - 1])) at--;
      const sep = at === open ? '' : '\n';
      return src.slice(0, at) + sep + line + src.slice(at);
    }
    return src;
  }

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Document-comment zone: optional YAML frontmatter, then a run of standalone
  // point comments separated only by whitespace. Returns { end, items } where
  // `end` is the offset new doc comments insert at and `items` are the
  // scanAnnotations entries living in the zone.
  function docZone(src) {
    let pos = 0;
    const fm = src.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/);
    if (fm) pos = fm[0].length;
    const items = [];
    for (const it of scanAnnotations(src)) {
      if (it.kind !== 'point') break;
      if (it.mStart < pos) continue;                      // inside frontmatter text
      if (src.slice(pos, it.mStart).trim() !== '') break;  // real content before it
      items.push(it);
      pos = it.mEnd;
    }
    return { end: pos, items };
  }

  // Find [start,end) ranges of fenced code blocks in the source.
  // CRLF-aware: JS `.` does not match `\r`, so the old `.*\n` pattern silently
  // matched nothing on Windows (CRLF) files. Use `[^\r\n]*` + `\r?\n` and allow
  // indentation/trailing space around the closing fence. The opening fence may
  // itself be indented up to 3 spaces (CommonMark) — missing those made
  // annotations inside such a fence "live" and shifted the mermaid fence index.
  function codeFenceRanges(src) {
    const ranges = [];
    let pos = 0;
    while (pos < src.length) {
      const lineEnd = src.indexOf('\n', pos);
      const end = lineEnd < 0 ? src.length : lineEnd;
      const rawLine = src.slice(pos, end);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      // Allow a fence inside list/blockquote indentation as well as a top-level
      // fence. A false positive merely uses a safe block-comment fallback;
      // missing a real fence lets a literal CriticMarkup example mutate source.
      const opening = line.match(/^(?:[ \t]*>\s*)*[ \t]*(`{3,}|~{3,})[^\r\n]*$/);
      if (!opening) {
        pos = lineEnd < 0 ? src.length : lineEnd + 1;
        continue;
      }
      const fence = opening[1];
      const char = fence[0] === '`' ? '`' : '~';
      const closing = new RegExp('^(?:[ \\t]*>\\s*)*[ \\t]*' + (char === '`' ? '`' : '~') + '{' + fence.length + ',}[ \\t]*$');
      let scan = lineEnd < 0 ? src.length : lineEnd + 1;
      let closed = false;
      while (scan < src.length) {
        const closeLineEnd = src.indexOf('\n', scan);
        const closeEnd = closeLineEnd < 0 ? src.length : closeLineEnd;
        const closeRaw = src.slice(scan, closeEnd);
        const closeLine = closeRaw.endsWith('\r') ? closeRaw.slice(0, -1) : closeRaw;
        if (closing.test(closeLine)) {
          ranges.push([pos, closeEnd]);
          pos = closeLineEnd < 0 ? src.length : closeLineEnd + 1;
          closed = true;
          break;
        }
        scan = closeLineEnd < 0 ? src.length : closeLineEnd + 1;
      }
      // CommonMark treats an unclosed fence as code through EOF. Preserve its
      // literal CriticMarkup too, rather than allowing an annotation mutation.
      if (!closed) {
        ranges.push([pos, src.length]);
        break;
      }
    }
    return ranges;
  }

  // Inline and indented code are literal too. Keep these separate from
  // codeFenceRanges: annotation targeting uses fenced blocks as a meaningful
  // whole-block target, while these ranges only prevent existing literal
  // CriticMarkup examples from being parsed or rewritten.
  function protectedCodeRanges(src) {
    const ranges = codeFenceRanges(src);
    const inline = /(`+)([\s\S]*?)\1(?!`)/g;
    let m;
    while ((m = inline.exec(src)) !== null) {
      if (!inAnyRange(m.index, ranges)) ranges.push([m.index, m.index + m[0].length]);
    }
    // Indented code (CommonMark): at least 4 columns beyond the enclosing
    // list item's content, and only after a blank line — it never interrupts
    // a paragraph. A four-space line under "- item" is a nested item or a
    // continuation, which generated markdown uses constantly.
    const lines = [];
    let pos = 0;
    while (pos < src.length) {
      const lineEnd = src.indexOf('\n', pos);
      const end = lineEnd < 0 ? src.length : lineEnd;
      lines.push({ start: pos, end, text: src.slice(pos, end).replace(/\r$/, '') });
      pos = lineEnd < 0 ? src.length : lineEnd + 1;
    }
    const blank = (l) => !/\S/.test(l.text);
    const indentOf = (text) => text.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
    // Columns the nearest enclosing list item reserves for its content.
    const listContentIndent = (i, indent) => {
      for (let k = i - 1; k >= 0; k--) {
        const l = lines[k];
        if (blank(l)) continue;
        const ind = indentOf(l.text);
        if (ind >= indent) continue;
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l.text)) return 0;  // a thematic break, not "* item"
        const item = l.text.match(/^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)/);
        if (item) return ind + item[2].length + Math.min(4, item[3].replace(/\t/g, '    ').length);
        if (ind === 0) return 0;  // a top-level paragraph/heading ends any list context
      }
      return 0;
    };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (blank(l) || inAnyRange(l.start, ranges)) continue;
      const indent = indentOf(l.text);
      if (indent < 4) continue;
      if (i > 0 && !blank(lines[i - 1])) continue;  // paragraph continuation
      if (indent < listContentIndent(i, indent) + 4) continue;
      let j = i;
      while (j + 1 < lines.length && (blank(lines[j + 1]) || indentOf(lines[j + 1].text) >= 4)) j++;
      while (j > i && blank(lines[j])) j--;
      ranges.push([l.start, lines[j].end]);
      i = j;
    }
    return ranges.sort((a, b) => a[0] - b[0]);
  }

  function inAnyRange(pos, ranges) {
    return ranges.some(([s, e]) => pos >= s && pos < e);
  }

  // Convert source containing CriticMarkup into HTML-ready text with annotation
  // markup replaced by placeholder tokens (so md parsing isn't disturbed by the
  // markup's pipes/braces). Annotations inside code fences are left literal.
  // Returns { preprocessed, count, placeholders }, each placeholder carrying both
  // the rendered HTML (for the app) and the plain text (for structural compare).
  function preprocessCriticMarkup(src) {
    const placeholders = [];
    const fences = protectedCodeRanges(src);
    const items = scanAnnotations(src);
    let out = '', last = 0, i = 0, nonce = 0;
    // Comment groups are numbered 1..n in document order; the rendered marker
    // shows the number in place of the comment text.
    const numByGroup = new Map();
    for (const it of items) {
      if (inAnyRange(it.mStart, fences)) continue; // leave literal inside code fences
      if ((it.kind === 'pair' || it.kind === 'point') && !numByGroup.has(it.group)) numByGroup.set(it.group, numByGroup.size + 1);
      // Fixed tokens can collide with literal document text, which would make
      // the later split/join render one annotation in multiple locations.
      // Include a nonce and guarantee the token is absent from the source.
      let placeholder;
      do { placeholder = '​ANN' + i + '_' + nonce++ + '​'; }
      while (src.includes(placeholder));
      placeholders.push({ placeholder, i, kind: it.kind, text: it.text, text2: it.text2, comment: (it.comment || '').trim(), group: it.group, num: numByGroup.get(it.group) });
      out += src.slice(last, it.mStart) + placeholder;
      last = it.mEnd;
      i++;
    }
    out += src.slice(last);
    return { preprocessed: out, count: i, placeholders };
  }

  // Build the HTML for one annotation placeholder. Highlighted text is rendered
  // as inline markdown (so **bold**/`code`/[links] inside a highlight keep their
  // formatting). data-ann-group links the blocks of a multi-block annotation so
  // edit/delete act on the whole group.
  // The card body: a single unsigned comment stays the plain text span it
  // always was; anything signed renders as a thread, one author + message per
  // entry. Text is plain (escaped), not markdown.
  function threadHtml(comment) {
    const msgs = parseThread(comment);
    if (!msgs.length || (msgs.length === 1 && !msgs[0].author)) {
      return '<span class="ann-badge-text">' + escapeHtml(String(comment == null ? '' : comment).trim()) + '</span>';
    }
    return '<span class="ann-thread">' + msgs.map(m =>
      '<span class="ann-msg">' +
      (m.author ? '<span class="ann-msg-author">' + escapeHtml(m.author) + '</span>' : '') +
      '<span class="ann-msg-text">' + escapeHtml(m.text) + '</span></span>').join('') + '</span>';
  }

  function annHtml(md, e) {
    const c = escapeHtml(e.comment);
    const g = e.group;
    const attrs = 'data-ann-idx="' + e.i + '" data-ann-group="' + g + '"';
    const editAttrs = attrs + ' tabindex="0" role="group" aria-label="Comment: ' + c + '. Press Enter to edit"';
    // Marker: a small numbered ring in the line; the comment text lives in a
    // card that CSS floats above the line on hover/focus (with the delete
    // control), so a long comment never sits inside the sentence.
    const delBtn = '<button class="ann-delete" data-ann-group="' + g + '" aria-label="Delete comment" title="Delete comment">Delete</button>';
    const replyBtn = '<button class="ann-reply" data-ann-group="' + g + '" aria-label="Reply to comment" title="Reply">Reply</button>';
    const badge = '<span class="ann-comment-badge" ' + attrs + '>' +
      '<span class="ann-badge-num">' + (e.num || '') + '</span>' +
      '<span class="ann-badge-card">' + threadHtml(e.comment) +
      '<span class="ann-badge-actions">' + replyBtn + delBtn + '</span></span></span>';
    if (e.kind === 'point') {
      return '<span class="ann-wrap ann-point" ' + editAttrs + '>' + badge + '</span>';
    }
    if (e.kind === 'del' || e.kind === 'ins' || e.kind === 'sub') {
      // Suggested edit: strike the old text, underline the new; hover reveals
      // accept (✓) / reject (✗) controls.
      const inline = function (t) { return (md && md.renderInline) ? md.renderInline(t) : escapeHtml(t); };
      let body = '';
      if (e.kind !== 'ins') body += '<del class="ann-del">' + inline(e.text) + '</del>';
      if (e.kind === 'ins') body += '<ins class="ann-ins">' + inline(e.text) + '</ins>';
      if (e.kind === 'sub') body += '<span class="ann-change-arrow" aria-hidden="true">&rarr;</span><ins class="ann-ins">' + inline(e.text2 || '') + '</ins>';
      const controls = '<span class="ann-edit-controls">' +
        '<button class="ann-accept" data-ann-group="' + g + '" title="Accept suggestion" aria-label="Accept suggestion">&#10003;</button>' +
        '<button class="ann-reject" data-ann-group="' + g + '" title="Reject suggestion" aria-label="Reject suggestion">&#10005;</button></span>';
      return '<span class="ann-wrap ann-edit" ' + attrs + '>' + body + controls + '</span>';
    }
    const inner = (md && md.renderInline) ? md.renderInline(e.text) : escapeHtml(e.text);
    const mark = '<mark class="ann-highlight">' + inner + '</mark>';
    if (e.kind === 'highlight') {
      // Part of a multi-block group — highlight only, no badge (the comment lives
      // on the group's last block); still offer a hover-× that deletes the group.
      return '<span class="ann-wrap ann-hl" ' + editAttrs + '>' + mark + '<button class="ann-delete ann-delete-hl" data-ann-group="' + g + '" aria-label="Delete comment" title="Delete comment">&times;</button></span>';
    }
    return '<span class="ann-wrap" ' + editAttrs + '>' + mark + badge + '</span>';
  }

  // ── Raw HTML in the document ────────────────────────────────────────────────
  // Rendered content goes in with innerHTML, in the app's origin, and in a
  // shared session it is someone else's text. So HTML is never passed through:
  // a tag is re-emitted only when its name is on the list, rebuilt from the
  // attributes on the list (never class, id or data-*: annotation markup must
  // not be forgeable), and everything else comes out as visible text. Comments
  // are dropped. Styles are limited to look (colour, type, spacing, borders) —
  // nothing that positions an element over the app or loads a resource.
  const HTML_TAGS = new Set(('table thead tbody tfoot tr td th caption colgroup col div span p br hr ' +
    'b i u s strong em mark small sub sup del ins kbd code pre blockquote abbr center ' +
    'ul ol li dl dt dd h1 h2 h3 h4 h5 h6 details summary a img').split(' '));
  const HTML_TAG_RE = new RegExp('<!--[\\s\\S]*?-->' +
    '|<\\/([A-Za-z][A-Za-z0-9]*)\\s*>' +
    '|<([A-Za-z][A-Za-z0-9]*)((?:\\s+[^\\s"\'=<>`\\/]+(?:\\s*=\\s*(?:[^\\s"\'=<>`]+|\'[^\']*\'|"[^"]*"))?)*)\\s*\\/?>', 'g');
  const HTML_ATTR_RE = new RegExp('([^\\s"\'=<>`\\/]+)(?:\\s*=\\s*(?:([^\\s"\'=<>`]+)|\'([^\']*)\'|"([^"]*)"))?', 'g');
  const STYLE_PROP_RE = new RegExp('^(?:color|background|background-color|opacity|' +
    'font-weight|font-style|font-size|font-family|font-variant|line-height|letter-spacing|' +
    'text-align|text-decoration|text-transform|text-indent|vertical-align|white-space|word-break|' +
    'width|min-width|max-width|height|min-height|max-height|' +
    'padding(?:-(?:top|right|bottom|left))?|margin(?:-(?:top|right|bottom|left))?|' +
    'border(?:-(?:top|right|bottom|left))?(?:-(?:color|style|width))?|border-radius|border-collapse|border-spacing)$');
  // No resource loads, no escapes, no negative lengths (pulling content out of the sheet).
  const STYLE_VALUE_BAD = new RegExp('url\\s*\\(|image\\s*\\(|image-set|element\\s*\\(|expression|\\/\\*|[&\\\\<>{}@]|(?:^|[\\s,(])-[\\d.]', 'i');

  function sanitizeStyle(value) {
    const out = [];
    for (const decl of String(value).split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) continue;
      const prop = decl.slice(0, at).trim().toLowerCase();
      const val = decl.slice(at + 1).trim();
      if (!val || val.length > 200 || !STYLE_PROP_RE.test(prop) || STYLE_VALUE_BAD.test(val)) continue;
      out.push(prop + ': ' + val);
    }
    return out.join('; ');
  }

  // http(s), mailto, or a relative address. An entity or a colon before the
  // first / ? # could spell another scheme once the browser decodes it.
  function safeUrl(value) {
    const url = String(value).replace(/[\u0000- \u007f]/g, '');
    const head = url.split(/[\/?#]/)[0];
    if (head.includes('&')) return null;
    if (head.includes(':') && !/^(?:https?|mailto):$/i.test(head.slice(0, head.indexOf(':') + 1))) return null;
    return url;
  }

  function sanitizeAttr(tag, name, value) {
    // An annotation placeholder inside an attribute would be swapped for markup there.
    if (value.includes('​')) return null;
    switch (name) {
      case 'style': return sanitizeStyle(value) || null;
      case 'title': case 'alt': return value;
      case 'align': case 'valign': return /^(?:left|right|center|justify|top|middle|bottom)$/i.test(value) ? value : null;
      case 'width': case 'height': return /^\d{1,4}%?$/.test(value) ? value : null;
      case 'colspan': case 'rowspan': case 'span': case 'start': return /^\d{1,3}$/.test(value) ? value : null;
      case 'dir': return /^(?:ltr|rtl)$/i.test(value) ? value : null;
      case 'lang': return /^[A-Za-z-]{1,20}$/.test(value) ? value : null;
      case 'open': return tag === 'details' ? '' : null;
      case 'href': return tag === 'a' ? safeUrl(value) : null;
      case 'src': return tag === 'img' ? safeUrl(value) : null;
      default: return null;
    }
  }

  function sanitizeHtml(html) {
    const text = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let out = '', last = 0, m;
    HTML_TAG_RE.lastIndex = 0;
    while ((m = HTML_TAG_RE.exec(html))) {
      out += text(html.slice(last, m.index));
      last = m.index + m[0].length;
      const name = (m[1] || m[2] || '').toLowerCase();
      if (!name) continue;  // a comment
      if (!HTML_TAGS.has(name)) { out += text(m[0]); continue; }
      if (m[1]) { out += '</' + name + '>'; continue; }
      let tag = '<' + name, a;
      const seen = new Set();
      HTML_ATTR_RE.lastIndex = 0;
      while ((a = HTML_ATTR_RE.exec(m[3] || ''))) {
        const attr = a[1].toLowerCase();
        if (seen.has(attr)) continue;  // the browser keeps the first of a repeated attribute
        seen.add(attr);
        const value = sanitizeAttr(name, attr, a[2] != null ? a[2] : a[3] != null ? a[3] : a[4] != null ? a[4] : '');
        if (value == null) continue;
        tag += ' ' + attr + (value === '' ? '' : '="' + value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '"');
      }
      out += tag + '>';
    }
    return out + text(html.slice(last));
  }

  // Where the source holds markup the reader never sees: comments, listed
  // tags and link addresses, as sorted [start, end) pairs. Selection→source
  // matching must neither land inside one (an attribute value, a URL) nor
  // count it as surrounding text.
  function hiddenRanges(source) {
    const ranges = [];
    let m;
    HTML_TAG_RE.lastIndex = 0;
    while ((m = HTML_TAG_RE.exec(source))) {
      const name = (m[1] || m[2] || '').toLowerCase();
      if (!name || HTML_TAGS.has(name)) ranges.push([m.index, m.index + m[0].length]);
    }
    const link = /]\((?:[^()\n]|\([^()\n]*\))*\)/g;
    while ((m = link.exec(source))) ranges.push([m.index + 1, m.index + m[0].length]);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) {
      const top = merged[merged.length - 1];
      if (top && r[0] < top[1]) top[1] = Math.max(top[1], r[1]);
      else merged.push(r);
    }
    return merged;
  }

  // Shared renderer config: the mermaid fence, and raw HTML through sanitizeHtml
  // (only reached when the instance was created with html: true).
  function configureMd(md) {
    const defaultFence = md.renderer.rules.fence ||
      ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.fence = function (tokens, idx, options, env, self) {
      const token = tokens[idx];
      const info = (token.info || '').trim().toLowerCase();
      if (info === 'mermaid') {
        return '<div class="mermaid">' + escapeHtml(token.content) + '</div>';
      }
      return defaultFence(tokens, idx, options, env, self);
    };
    md.renderer.rules.html_block = md.renderer.rules.html_inline =
      function (tokens, idx) { return sanitizeHtml(tokens[idx].content); };
    return md;
  }

  // Full render pipeline as the browser does it: CriticMarkup → placeholders →
  // md.render → swap placeholders back to real annotation HTML.
  function renderAnnotated(md, src) {
    const { preprocessed, placeholders } = preprocessCriticMarkup(src);
    let html = md.render(preprocessed);
    for (const e of placeholders) {
      html = html.split(e.placeholder).join(annHtml(md, e));
    }
    return html;
  }

  // Remove an annotation's OWN contribution from rendered HTML, leaving the
  // original content. Paired → keep the highlighted text; point → remove
  // entirely; then drop any block wrapper the annotation left empty. What
  // remains must equal the un-annotated render iff formatting wasn't broken.
  function stripAnnotationHtml(html) {
    let h = html;
    // Innermost first — every regex is lazy, so nested spans must be gone
    // before their parent is matched or the parent stops at the wrong </span>.
    h = h.replace(/<button class="ann-(?:delete|accept|reject|reply)[^"]*"[^>]*>[\s\S]*?<\/button>/g, '');
    h = h.replace(/<span class="ann-badge-actions">\s*<\/span>/g, '');
    h = h.replace(/<span class="ann-badge-text">([\s\S]*?)<\/span>/g, '$1');
    h = h.replace(/<span class="ann-msg-(?:author|text)">([\s\S]*?)<\/span>/g, '$1 ');
    h = h.replace(/<span class="ann-msg">([\s\S]*?)<\/span>/g, '$1');
    h = h.replace(/<span class="ann-thread">([\s\S]*?)<\/span>/g, '$1');
    h = h.replace(/<span class="ann-badge-num">[\s\S]*?<\/span>/g, '');
    h = h.replace(/<span class="ann-badge-card">([\s\S]*?)<\/span>/g, '$1');
    h = h.replace(/<span class="ann-edit-controls">\s*<\/span>/g, '');
    h = h.replace(/<span class="ann-comment-badge[^"]*"[^>]*>[\s\S]*?<\/span>/g, '');
    h = h.replace(/<mark class="ann-highlight">([\s\S]*?)<\/mark>/g, '$1');
    h = h.replace(/<del class="ann-del">([\s\S]*?)<\/del>/g, '$1');
    h = h.replace(/<ins class="ann-ins">([\s\S]*?)<\/ins>/g, '$1');
    h = h.replace(/<span class="ann-wrap[^"]*"[^>]*>([\s\S]*?)<\/span>/g, '$1');
    h = h.replace(/[​]/g, '');
    h = h.replace(/<p>\s*<\/p>/g, '');
    return h;
  }

  // Normalize for structural comparison. Cosmetic typography (smart quotes,
  // dashes, ellipsis produced by markdown-it's typographer) is folded to a
  // canonical form: an annotated word whose apostrophe renders straight instead
  // of curly is not "breaking the document", so it must stay annotatable.
  function normalizeHtml(html) {
    return html
      .replace(/[​]/g, '')
      .replace(/[‘’ʼ']/g, "'")
      .replace(/[“”"]/g, '"')
      .replace(/[–—]/g, '-')
      .replace(/…/g, '...')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Does annotating produce a doc whose ORIGINAL content still renders
  // identically? (The annotation's own badge/markup is excluded — adding a
  // comment is the intended effect, not "breaking formatting".)
  // Compare the ORIGINAL doc and the candidate with BOTH rendered through the
  // annotation pipeline and stripped — so any annotations ALREADY in the doc are
  // handled identically on both sides, and only the new annotation's effect is
  // tested. (Using md.render(originalSrc) directly would render existing
  // CriticMarkup as literal text and wrongly reject every further annotation.)
  function isStructurePreserved(md, originalSrc, annotatedSrc) {
    const base = normalizeHtml(stripAnnotationHtml(renderAnnotated(md, originalSrc)));
    const stripped = normalizeHtml(stripAnnotationHtml(renderAnnotated(md, annotatedSrc)));
    return base === stripped;
  }

  // ── Targeting / classification ─────────────────────────────────────────────
  // target: { type:'range', start, end }  |  { type:'point', pos }
  // Returns: { supported, kind, inserts:[...], reason }
  //   insert types: {type:'pair',start,end} | {type:'point',pos} | {type:'blockComment',pos}
  //
  // Builds candidate insertions in priority order and returns the first one that
  // PRESERVES the document's rendered structure (validated with `md`). If none
  // does, the target is unsupported — the caller must notify and NOT open the
  // dialog. With validation, supported insertions never break formatting.
  function fenceContaining(pos, fences) {
    return fences.find(([s, e]) => pos >= s && pos < e) || null;
  }

  function trimToContent(src, s, e) {
    const lead = src.slice(s, e).match(/^(\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)*)/);
    let a = s + (lead ? lead[0].length : 0);
    let b = e;
    // An unescaped | at either edge is table-row structure, not content —
    // wrapping it in {==…==} would break the table into different columns.
    while (b > a && (/\s/.test(src[b - 1]) || (src[b - 1] === '|' && src[b - 2] !== '\\'))) b--;
    while (a < b && (/\s/.test(src[a]) || (src[a] === '|' && src[a - 1] !== '\\'))) a++;
    return [a, b];
  }

  // Split a range into per-BLOCK content segments. Consecutive soft-wrapped
  // paragraph lines merge into one segment (so a multi-line paragraph is ONE
  // annotation); headings, list items and blockquote lines are each their own
  // segment; blank lines, thematic breaks and code-fence interiors are skipped.
  // Inline markdown inside a segment is preserved (the highlight renders it),
  // so a segment can safely span **bold**/links/`code`.
  function splitRangeIntoSegments(src, start, end, fences) {
    const segs = [];
    let cur = null;
    const flush = () => { if (cur && cur[1] > cur[0]) segs.push(cur); cur = null; };
    let off = start;
    for (const piece of src.slice(start, end).split('\n')) {
      const ps = off, pe = off + piece.length;
      off = pe + 1; // for the consumed '\n'
      const interiorFence = inAnyRange(ps, fences) && inAnyRange(Math.max(ps, pe - 1), fences);
      const blank = !/\S/.test(piece);
      const hr = /^\s*([-*_])(\s*\1){2,}\s*$/.test(piece);
      if (interiorFence || blank || hr) { flush(); continue; }
      const t = trimToContent(src, ps, pe);
      if (!t || t[1] <= t[0] || !/[\p{L}\p{N}\p{M}]/u.test(src.slice(t[0], t[1]))) { flush(); continue; }
      const ownBlock = /^\s*(#{1,6}\s|[-*+]\s|\d+\.\s|>)/.test(piece); // heading/list/quote
      if (ownBlock) { flush(); segs.push(t); continue; }
      if (cur) cur[1] = t[1]; else cur = [t[0], t[1]]; // merge paragraph line
    }
    flush();
    return segs;
  }

  // Split a range into individual word runs (outside code fences). Wrapping each
  // word separately leaves inline markers (**, *, `, [], ()) outside the wraps,
  // so emphasis/links/code spans survive — the robust fallback for selections
  // that cross inline formatting or block boundaries.
  function splitRangeIntoWords(src, start, end, fences) {
    const inserts = [];
    const re = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’\-]*/gu;
    const sub = src.slice(start, end);
    let m;
    while ((m = re.exec(sub)) !== null) {
      const s = start + m.index, e = s + m[0].length;
      if (!inAnyRange(s, fences)) inserts.push({ type: 'pair', start: s, end: e });
    }
    return inserts;
  }

  // The block (paragraph) containing [start,end], bounded by blank lines.
  function blockBounds(src, start, end) {
    let bs = src.lastIndexOf('\n\n', start);
    bs = bs < 0 ? 0 : bs + 2;
    let be = src.indexOf('\n\n', end);
    be = be < 0 ? src.length : be;
    return [bs, be];
  }

  // Inline emphasis/code/strike spans in a block (approximate; common cases).
  function emphasisSpans(src, bs, be) {
    // Blank line-leading list markers ("* item") so they cannot pair with a
    // real emphasis opener; offsets stay put.
    const text = src.slice(bs, be).replace(/^([ \t]*)([-*+])([ \t])/gm, (m, a, b, c) => a + ' ' + c);
    const spans = [];
    const pats = [/\*\*\*[\s\S]+?\*\*\*/g, /\*\*[\s\S]+?\*\*/g, /(?<!\*)\*(?!\*)[^*\n]+?\*/g, /__[\s\S]+?__/g, /(?<!_)_(?!_)[^_\n]+?_/g, /`[^`\n]+?`/g, /~~[\s\S]+?~~/g];
    for (const re of pats) { let m; while ((m = re.exec(text)) !== null) spans.push([bs + m.index, bs + m.index + m[0].length]); }
    return spans;
  }

  // If a selection boundary falls INSIDE an emphasis span (e.g. selecting the
  // visible word "Harness" lands inside `**Harness**`), expand it outward to the
  // span edges so the highlighted text has balanced markup and can be rendered
  // as one contiguous highlight instead of fragmenting into words.
  function expandToBalanced(src, start, end) {
    const [bs, be] = blockBounds(src, start, end);
    const spans = emphasisSpans(src, bs, be);
    let s = start, e = end;
    for (const [ss, se] of spans) {
      if (ss < s && s < se) s = ss;
      if (ss < e && e < se) e = se;
    }
    return [s, e];
  }

  // A selection that drags in one quote of a "…" pair splits the smart-quote
  // pairing, so the plain highlight changes the rendering. Offer the range
  // without the lone edge quote, then the range widened to its partner.
  function quoteVariants(src, s, e) {
    const out = [];
    const text = src.slice(s, e);
    for (const q of ['"', "'"]) {
      if ((text.split(q).length - 1) % 2 === 0) continue;
      let a = s, b = e;
      if (src[a] === q) a++;
      else if (src[b - 1] === q) b--;
      if (a !== s || b !== e) {
        const [ta, tb] = trimToContent(src, a, b);
        if (tb > ta) out.push([ta, tb]);
      }
      const lineStart = src.lastIndexOf('\n', s - 1) + 1;
      const lineEndAt = src.indexOf('\n', e);
      const lineEnd = lineEndAt < 0 ? src.length : lineEndAt;
      const after = src.indexOf(q, e);
      if (after >= 0 && after < lineEnd) out.push([s, after + 1]);
      const before = src.lastIndexOf(q, s - 1);
      if (before >= lineStart) out.push([before, e]);
    }
    return out;
  }

  function buildCandidates(src, target, fences) {
    const cands = [];
    if (target.type === 'point') {
      const f = fenceContaining(target.pos, fences);
      if (f) {
        cands.push({ kind: 'block', inserts: [{ type: 'blockComment', pos: f[0] }] });
      } else {
        cands.push({ kind: 'point', inserts: [{ type: 'point', pos: target.pos }] });
        // fallback: if the exact caret would break (e.g. inside a list marker),
        // attach the comment to the start of the caret's line.
        const ls = src.lastIndexOf('\n', target.pos - 1) + 1;
        cands.push({ kind: 'line', inserts: [{ type: 'blockComment', pos: ls }] });
      }
      return cands;
    }
    const touched = fences.filter(([s, e]) => target.start < e && target.end > s);
    // Expand each block segment's boundaries out of any emphasis they bisect.
    const blockSegs = splitRangeIntoSegments(src, target.start, target.end, fences)
      .map(([s, e]) => expandToBalanced(src, s, e))
      .map(([s, e]) => ({ type: 'pair', start: s, end: e }));
    const wordSegs = splitRangeIntoWords(src, target.start, target.end, fences);
    if (touched.length) {
      // Prose in the selection carries the comment alone. Adding a block
      // comment before each touched fence as well would write the comment
      // twice (a pair group + a point group) — one action, two markers.
      // Fence-only selections still get the block comment.
      const blocks = touched.map(([s]) => ({ type: 'blockComment', pos: s }));
      if (blockSegs.length) cands.push({ kind: 'split', inserts: blockSegs });
      if (wordSegs.length) cands.push({ kind: 'word-split', inserts: wordSegs });
      cands.push({ kind: 'block', inserts: blocks });
    } else {
      // Contiguous whole-range first (nicest) — boundaries trimmed of block
      // and table chrome (a sloppy boundary match can include a cell's ` | `).
      // The exact trimmed range goes first: a selection inside *emphasis*
      // stays inside it (`*a {==b==} c*` renders fine). Only when that breaks
      // the structure (the selection crosses a marker, or sits in a code
      // span) is the range snapped out to the span edges — then per-block,
      // then per-word as a last resort.
      const [ts, te] = trimToContent(src, target.start, target.end);
      const [es, ee] = te > ts ? expandToBalanced(src, ts, te) : [target.start, target.end];
      if (es !== ts || ee !== te) {
        cands.push({ kind: 'inline', inserts: [{ type: 'pair', start: ts, end: te }] });
      }
      cands.push({ kind: 'inline', inserts: [{ type: 'pair', start: es, end: ee }] });
      if (es !== target.start || ee !== target.end) {
        cands.push({ kind: 'inline', inserts: [{ type: 'pair', start: target.start, end: target.end }] });
      }
      for (const [qs, qe] of quoteVariants(src, es, ee)) {
        cands.push({ kind: 'inline', inserts: [{ type: 'pair', start: qs, end: qe }] });
      }
      // A selection starting right after a backslash escape ("\#tag") must
      // carry the backslash, or the highlight boundary un-escapes the character.
      if (es > 0 && src[es - 1] === '\\') {
        cands.push({ kind: 'inline', inserts: [{ type: 'pair', start: es - 1, end: ee }] });
      }
      const trimmedOrMulti = blockSegs.length > 1 ||
        (blockSegs.length === 1 && (blockSegs[0].start !== target.start || blockSegs[0].end !== target.end));
      if (trimmedOrMulti) cands.push({ kind: 'split', inserts: blockSegs });
      if (wordSegs.length) cands.push({ kind: 'word-split', inserts: wordSegs });
    }
    return cands;
  }

  function analyzeTarget(src, target, md) {
    const fences = codeFenceRanges(src);
    const candidates = buildCandidates(src, target, fences);
    for (const c of candidates) {
      if (!c.inserts || !c.inserts.length) continue;
      if (!md) return { supported: true, kind: c.kind, inserts: c.inserts, reason: '' };
      const annotated = applyInserts(src, c.inserts, 'x');
      if (isStructurePreserved(md, src, annotated)) {
        return { supported: true, kind: c.kind, inserts: c.inserts, reason: '' };
      }
    }
    // Last resort for ranges: partial per-word — keep only the word runs that
    // individually preserve structure (drops tokens like a list ordinal that
    // can't be wrapped), so a messy selection still annotates what it can.
    if (md && target.type === 'range') {
      const words = splitRangeIntoWords(src, target.start, target.end, fences);
      const okWords = words.filter(w => isStructurePreserved(md, src, applyInserts(src, [w], 'x')));
      if (okWords.length && isStructurePreserved(md, src, applyInserts(src, okWords, 'x'))) {
        return { supported: true, kind: 'word-partial', inserts: okWords, reason: '' };
      }
    }
    return { supported: false, kind: 'unsupported', inserts: [], reason: 'Annotating here would break the document formatting.' };
  }

  // Build annotated source from inserts. The 'pair' inserts form ONE group that
  // shares a single comment: every pair becomes a highlight {== text ==}, and the
  // LAST one (rightmost) also gets the {>> comment <<} badge. point/blockComment
  // inserts each emit their own comment. Applied right-to-left so offsets stay valid.
  function applyInserts(src, inserts, comment) {
    comment = safeComment(comment);
    const pairs = inserts.filter(i => i.type === 'pair');
    const lastPairStart = pairs.length ? Math.max.apply(null, pairs.map(p => p.start)) : -1;
    const ordered = inserts.slice().sort((a, b) => posOf(b) - posOf(a));
    let out = src;
    for (const ins of ordered) {
      if (ins.type === 'pair') {
        const text = out.slice(ins.start, ins.end);
        const rep = ins.start === lastPairStart
          ? '{== ' + text + ' ==}{>> ' + comment + ' <<}'
          : '{== ' + text + ' ==}';
        out = out.slice(0, ins.start) + rep + out.slice(ins.end);
      } else if (ins.type === 'blockComment') {
        out = out.slice(0, ins.pos) + '{>> ' + comment + ' <<}\n' + out.slice(ins.pos);
      } else {
        out = out.slice(0, ins.pos) + '{>> ' + comment + ' <<}' + out.slice(ins.pos);
      }
    }
    return out;
  }

  function posOf(ins) {
    return ins.type === 'pair' ? ins.start : ins.pos;
  }

  function applyAnnotation(src, target, comment, md) {
    const r = analyzeTarget(src, target, md);
    if (!r.supported) return null;
    return applyInserts(src, r.inserts, comment);
  }

  return {
    CM_ANY,
    escapeHtml,
    codeFenceRanges,
    inAnyRange,
    scanAnnotations,
    reviewBriefRange,
    removeReviewBrief,
    syncReviewBrief,
    deleteGroup,
    acceptGroup,
    stripAll,
    suggestEdit,
    safeComment,
    docZone,
    updateGroup,
    getGroupComment,
    parseThread,
    replyToGroup,
    preprocessCriticMarkup,
    annHtml,
    configureMd,
    sanitizeHtml,
    hiddenRanges,
    renderAnnotated,
    stripAnnotationHtml,
    normalizeHtml,
    isStructurePreserved,
    analyzeTarget,
    applyInserts,
    applyAnnotation,
  };
});
