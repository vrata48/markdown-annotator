const { chromium } = require('playwright-core');
const { createStaticServer, browserExecutable } = require('./lib/static-server.cjs');

const server = createStaticServer();

function assert(condition, message) { if (!condition) throw new Error(message); }

async function selectText(page, needle) {
  const rect = await page.evaluate((text) => {
    const walker = document.createTreeWalker(document.querySelector('#content'), NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const at = node.data.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      return range.getBoundingClientRect().toJSON();
    }
    throw new Error('Visible text not found: ' + text);
  }, needle);
  await page.mouse.move(rect.left + 1, rect.top + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.right - 1, rect.top + rect.height / 2, { steps: 8 });
  await page.mouse.up();
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({
    executablePath: browserExecutable(),
    headless: true,
    args: ['--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => typeof markdownit === 'function' && typeof window.AnnotatorCore === 'object' && typeof window.AnnotatorAppHelpers === 'object');

    await page.locator('#btn-sample').click();
    await page.locator('body.file-open').waitFor();
    assert(await page.locator('#rail-ann:not([hidden])').count() === 1, 'sample did not expose annotation navigator');
    assert((await page.locator('#ann-nav-count').textContent()).endsWith('/2'), 'sample annotation count is wrong');
    const sampleBrief = await page.evaluate(() => ({
      source: state.rawMarkdown.includes('<!-- markdown-annotator:review:start -->'),
      rendered: document.querySelector('#content').textContent.includes('Annotation review brief'),
    }));
    assert(sampleBrief.source && !sampleBrief.rendered, 'source review brief was missing or duplicated in the app view');

    await page.locator('#btn-raw-toggle').click();
    const rawMode = await page.evaluate(() => ({
      mode: state.mode,
      exact: document.querySelector('#raw-source').textContent === state.rawMarkdown,
      hasBrief: document.querySelector('#raw-source').textContent.includes('Annotation review brief'),
      renderedHidden: getComputedStyle(document.querySelector('#content')).display === 'none',
    }));
    assert(rawMode.mode === 'raw' && rawMode.exact && rawMode.hasBrief && rawMode.renderedHidden, 'raw source mode is incomplete');
    await page.keyboard.press('Control+Shift+E');
    assert(await page.evaluate(() => state.mode === 'annotate'), 'raw source toggle did not return to annotate mode');

    const comment = page.locator('.ann-wrap:not(.ann-edit)').first();
    await comment.focus();
    await comment.press('Enter');
    await page.locator('#edit-popup.visible').waitFor();
    await page.locator('#btn-edit-cancel').click();

    const suggestion = page.locator('.ann-edit').first();
    assert(await suggestion.locator('.ann-change-arrow').count() === 1, 'substitution lacks a visual separator');
    await suggestion.locator('.ann-accept').focus();
    await suggestion.locator('.ann-accept').press('Enter');
    assert(await page.evaluate(() => state.rawMarkdown.includes('run a small public beta first')), 'keyboard accept did not apply suggestion');

    const sampleSaved = await page.evaluate(async () => {
      const opfs = await navigator.storage.getDirectory();
      const handle = await opfs.getFileHandle('sample-e2e.md', { create: true });
      window.showSaveFilePicker = async () => handle;
      await saveFile();
      return {
        sample: state.sample,
        content: await (await handle.getFile()).text(),
      };
    });
    assert(!sampleSaved.sample && sampleSaved.content.includes('run a small public beta first'), 'sample did not save as a new local file');

    await page.evaluate(async () => {
      const opfs = await navigator.storage.getDirectory();
      const handle = await opfs.getFileHandle('browser-e2e.md', { create: true });
      const writable = await handle.createWritable();
      await writable.write('# Browser fixture\n\nThe quick brown fox jumps over the lazy dog.');
      await writable.close();
      window.__e2eHandle = handle;
      await openHandle(handle);
    });
    await selectText(page, 'fox');
    await page.locator('#annotation-popup.visible').waitFor();
    await page.locator('#annotation-input').fill('Check animal');
    await page.locator('#btn-ann-save').click();
    await page.evaluate(() => saveFile());
    const saved = await page.evaluate(async () => (await window.__e2eHandle.getFile()).text());
    assert(saved.includes('{== fox ==}{>> Check animal <<}'), 'physical selection/save did not persist CriticMarkup');
    assert(saved.startsWith('<!-- markdown-annotator:review:start -->') && saved.includes('Check animal'), 'saved file lacks the AI review brief');

    // Reply outside a session: the reply box asks for a name (remembered for
    // next time), the reply lands as its own "@Name:" line, and the card and
    // navigator show the thread.
    const foxWrap = page.locator('.ann-wrap[data-ann-group]').first();
    await foxWrap.hover();
    await foxWrap.locator('.ann-reply').click();
    await page.locator('#edit-popup.visible').waitFor();
    assert(await page.locator('#edit-name-row').isVisible() && (await page.locator('#btn-edit-save').textContent()) === 'Reply', 'reply mode did not show the name field');
    await page.locator('#edit-name').fill('Vrata');
    await page.locator('#edit-input').fill('It is a fox.');
    await page.locator('#btn-edit-save').click();
    assert(await page.evaluate(() => state.rawMarkdown.includes('{== fox ==}{>> Check animal\n@Vrata: It is a fox. <<}') && localStorage.getItem('share-name') === 'Vrata'),
      'offline reply was not appended as a signed line');
    const thread = await page.evaluate(() => ({
      authors: [...document.querySelectorAll('.ann-thread .ann-msg-author')].map(el => el.textContent),
      texts: [...document.querySelectorAll('.ann-thread .ann-msg-text')].map(el => el.textContent),
      nav: [...document.querySelectorAll('#ann-nav-list button')].map(b => b.textContent),
    }));
    assert(thread.authors.join() === 'Vrata' && thread.texts.join('|') === 'Check animal|It is a fox.' && thread.nav.join() === '1Check animal+1',
      'thread rendering is off: ' + JSON.stringify(thread));
    await page.keyboard.press('Control+z');
    assert(await page.evaluate(() => state.rawMarkdown.includes('{== fox ==}{>> Check animal <<}')), 'undo did not remove the reply');
    await page.evaluate(() => saveFile());

    await page.evaluate(() => {
      state.rawMarkdown += '\n\nUnsaved line.';
      markDirty();
      window.__closePromise = closeFile();
    });
    const confirmDialog = page.locator('#message-dialog.visible');
    await confirmDialog.waitFor();
    assert(await confirmDialog.getAttribute('role') === 'alertdialog', 'confirmation dialog lacks an accessible role');
    await page.locator('#message-cancel').click();
    assert(await page.evaluate(() => state.fileOpen && state.dirty), 'cancelling the close dialog discarded the document');

    // A comment in a table's first row: the card must not be clipped by the
    // table's scrolling wrapper (its text sits above the row).
    await page.evaluate(() => {
      state.rawMarkdown = '# Heading\n\n| Task | Owner |\n| --- | --- |\n| {== `DDE Tests` ==}{>> @Alex: It is important to communicate the farm type. <<} | Alex |\n| second | Bob |';
      state.dirty = false;
      clearUndo();
      render();
    });
    await page.locator('.table-wrap .ann-wrap').first().hover();
    const cardHit = await page.evaluate(() => {
      // A signed comment renders as a thread entry: author above the text.
      const text = document.querySelector('.table-wrap .ann-msg-text');
      const r = text.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { visible: !!hit && text.contains(hit) || hit === text, text: text.textContent,
        author: document.querySelector('.table-wrap .ann-msg-author').textContent };
    });
    assert(cardHit.visible && cardHit.author === 'Alex' && cardHit.text.startsWith('It is important'), 'comment card in a table is clipped: ' + JSON.stringify(cardHit));
    await page.mouse.move(5, 5);
    assert(await page.evaluate(() => getComputedStyle(document.querySelector('.table-wrap .ann-badge-card')).display === 'none'), 'table card stayed open after the pointer left');

    // A tall thread card on the first line of the view opens below its marker
    // instead of being clipped above the view's top edge; once the line is
    // scrolled to the middle, the card opens above again.
    await page.evaluate(() => {
      const thread = ['@Ann: first message', '@Bob: second message', '@Ann: third message', '@Bob: fourth message'].join('\n');
      state.rawMarkdown = 'Filler paragraph.\n\n'.repeat(40) + '{== Top ==}{>> ' + thread + ' <<} line of a long document.\n\n' + 'Filler paragraph.\n\n'.repeat(80) + 'Bottom.';
      state.dirty = false;
      clearUndo();
      render();
      // Scroll the annotated line to the very top of the view: no room above.
      document.querySelector('.ann-wrap[data-ann-group]').scrollIntoView({ block: 'start' });
    });
    const topWrap = page.locator('.ann-wrap[data-ann-group]').first();
    await topWrap.hover();
    const topCard = await page.evaluate(() => {
      const wrap = document.querySelector('.ann-wrap[data-ann-group]');
      const card = wrap.querySelector('.ann-badge-card').getBoundingClientRect();
      const view = document.querySelector('#rendered-view').getBoundingClientRect();
      const badge = wrap.querySelector('.ann-comment-badge').getBoundingClientRect();
      return { below: wrap.classList.contains('ann-card-below'), inView: card.top >= view.top, underBadge: card.top >= badge.bottom };
    });
    assert(topCard.below && topCard.inView && topCard.underBadge, 'card at the top of the view was not flipped below: ' + JSON.stringify(topCard));
    await page.mouse.move(5, 5);
    await page.evaluate(() => { document.querySelector('.ann-wrap[data-ann-group]').scrollIntoView({ block: 'center' }); });
    await topWrap.hover();
    assert(await page.evaluate(() => {
      const wrap = document.querySelector('.ann-wrap[data-ann-group]');
      return !wrap.classList.contains('ann-card-below') && wrap.querySelector('.ann-badge-card').getBoundingClientRect().bottom <= wrap.querySelector('.ann-comment-badge').getBoundingClientRect().top;
    }), 'card did not open above once there was room');
    await page.mouse.move(5, 5);

    // Changes since the last reload: annotate, an outside writer (an LLM)
    // rewrites the file, and the reload marks what is different — but a
    // comment that went away is not a change.
    const writeChanges = (text) => page.evaluate(async (content) => {
      const opfs = await navigator.storage.getDirectory();
      const handle = await opfs.getFileHandle('changes-e2e.md', { create: true });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return handle;
    }, text);
    await writeChanges('# Plan\n\nThe quick brown fox jumps over the {== lazy ==}{>> really? <<} dog.\n\nThis paragraph goes away.\n\n- one\n- two\n\nUntouched {>> note <<}tail.\n\n| a | b |\n|---|---|\n| Copy data | 3 hours |');
    await page.evaluate(async () => {
      state.dirty = false;
      const opfs = await navigator.storage.getDirectory();
      await openHandle(await opfs.getFileHandle('changes-e2e.md'));
    });
    assert(await page.locator('#rail-chg').isHidden(), 'a freshly opened file showed changes');
    await writeChanges('# Plan\n\nThe quick red fox jumps over the lazy dog.\n\n- one\n- two\n- three\n\nUntouched tail.\n\n| a | b |\n|---|---|\n| Copy data and indexes | 4 hours |\n\nA whole new ending.');
    await page.evaluate(() => reloadFromDisk());
    await page.locator('#rail-chg:not([hidden])').waitFor();
    // Off until asked for: the rail counts the changes, the document stays clean.
    assert(await page.locator('#rail-chg.off').count() === 1 && await page.locator('#btn-changes .rail-count').textContent() === '6' &&
      await page.locator('#content [class*="chg-"]').count() === 0, 'changes were marked before being asked for');
    await page.locator('#btn-changes').click();
    const marks = await page.evaluate(() => ({
      count: document.querySelector('#changes-count').textContent,
      changed: [...document.querySelectorAll('#content .chg-changed')].map(el => el.textContent),
      ins: [...document.querySelectorAll('#content .chg-ins')].map(el => el.textContent),
      del: [...document.querySelectorAll('#content .chg-del')].map(el => el.dataset.del),
      removed: [...document.querySelectorAll('#content .chg-removed')].map(el => el.dataset.del),
      added: [...document.querySelectorAll('#content .chg-added')].map(el => el.textContent.trim()),
      text: document.querySelector('#content').textContent, cells: [...document.querySelectorAll('#content tr')].map(tr => tr.children.length).join(),
    }));
    assert(marks.count === '6', 'change count is off: ' + marks.count);
    assert(marks.changed.join('|') === 'The quick red fox jumps over the lazy dog.|Copy data and indexes|4 hours' && marks.ins.join() === 'red,and indexes,4' && marks.del.join() === 'brown,3',
      'word-level marks are off: ' + JSON.stringify(marks));
    assert(marks.removed.join() === 'This paragraph goes away.' && marks.added.join('|') === 'three|A whole new ending.',
      'block-level marks are off: ' + JSON.stringify(marks));
    assert(marks.cells === '2,2', 'word marks broke the table: ' + marks.cells); assert(!marks.text.includes('brown') && !marks.text.includes('goes away'), 'removed text entered the DOM as text');
    // Annotating right beside a change still lands in the source.
    await selectText(page, 'fox');
    await page.locator('#annotation-popup.visible').waitFor();
    await page.locator('#annotation-input').fill('Still a fox');
    await page.locator('#btn-ann-save').click();
    assert(await page.evaluate(() => state.rawMarkdown.includes('red {== fox ==}{>> Still a fox <<} jumps')), 'annotation beside a change missed the source');
    assert(await page.locator('#content .chg-ins').count() === 3, 'marks did not survive a re-render');
    await page.locator('#changes-next').click();
    assert(await page.locator('#content .chg-current').count() === 1, 'next change was not focused');
    assert((await page.locator('#changes-count').textContent()) === '1/6', 'change position is off');
    // The rail toggle hides the marks and brings them back.
    await page.locator('#btn-changes').click();
    assert(await page.locator('#rail-chg').isVisible() && await page.locator('#changes-next').isHidden() &&
      await page.locator('#content [class*="chg-"]').count() === 0, 'hiding changes left marks behind');
    await page.locator('#btn-changes').click();
    assert(await page.locator('#content .chg-ins').count() === 3 && await page.locator('#btn-changes.on').count() === 1, 'changes did not come back');
    // A page refresh is a reload too: the rewrite that happened meanwhile is
    // marked against what the tab last had, and a second refresh keeps it.
    await page.evaluate(() => saveFile());
    await writeChanges('# Plan\n\nThe quick red fox leaps over the lazy dog.\n\nUntouched tail.');
    for (const round of ['first', 'second']) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#rail-chg:not([hidden])').waitFor();
      const afterRefresh = await page.evaluate(() => ({
        ins: [...document.querySelectorAll('#content .chg-ins')].map(el => el.textContent).join(),
        del: [...document.querySelectorAll('#content .chg-del')].map(el => el.dataset.del).join(),
      }));
      assert(afterRefresh.ins === 'leaps' && afterRefresh.del === 'jumps', 'changes were lost on the ' + round + ' page refresh: ' + JSON.stringify(afterRefresh));
    }

    // Raw HTML: a styled table row renders, hostile markup stays inert text,
    // nothing can pose as annotation markup, and a cell can still be annotated.
    await writeChanges('# Html\n\n<table>\n<tr style="background-color: rgb(255, 238, 238); position: fixed"><td onclick="window.__pwned = 1" class="ann-wrap" id="x">Alpha cell</td><td>Beta</td></tr>\n</table>\n\nText <span style="color: rgb(200, 0, 0)">red</span> <script>window.__pwned = 1</script><img src="x" onerror="window.__pwned = 1">\n\n<!-- a hidden note -->\n\nEnd.');
    await page.evaluate(() => reloadFromDisk());
    await page.locator('#content tr').waitFor();
    await page.waitForTimeout(300);  // the broken image has failed by now: its handler must not have run
    const rawHtml = await page.evaluate(() => {
      const row = document.querySelector('#content tr');
      return {
        rowColor: getComputedStyle(row).backgroundColor,
        rowPosition: getComputedStyle(row).position,
        spanColor: getComputedStyle(document.querySelector('#content p span')).color,
        pwned: window.__pwned,
        hostile: document.querySelectorAll('#content script, #content [onclick], #content [onerror], #content [id], #content td.ann-wrap, #content .ann-wrap').length,
        text: document.querySelector('#content').textContent,
      };
    });
    assert(rawHtml.rowColor === 'rgb(255, 238, 238)' && rawHtml.spanColor === 'rgb(200, 0, 0)', 'inline styles did not render: ' + JSON.stringify(rawHtml));
    assert(rawHtml.rowPosition !== 'fixed' && rawHtml.pwned === undefined && rawHtml.hostile === 0, 'hostile HTML got through: ' + JSON.stringify(rawHtml));
    assert(rawHtml.text.includes('<script>window.__pwned = 1</script>') && !rawHtml.text.includes('hidden note'), 'unlisted tags or comments rendered wrong: ' + JSON.stringify(rawHtml.text));
    await selectText(page, 'Alpha');
    await page.locator('#annotation-popup.visible').waitFor();
    await page.locator('#annotation-input').fill('Styled cell');
    await page.locator('#btn-ann-save').click();
    assert(await page.evaluate(() => state.rawMarkdown.includes('id="x">{== Alpha ==}{>> Styled cell <<} cell</td>')), 'annotation inside an HTML cell missed the source');
    assert(await page.evaluate(() => getComputedStyle(document.querySelector('#content tr')).backgroundColor === 'rgb(255, 238, 238)' &&
      document.querySelectorAll('#content td .ann-wrap').length === 1), 'annotating an HTML cell broke its row');

    // A word in an HTML cell maps to that cell — not to the same word in
    // prose, in an attribute or a link address — and identical sections are
    // told apart by which occurrence was selected.
    const section = (n) => '## [DEPM-' + n + '](https://x.test/DEPM-' + n + ') EPM plan\n\nJira: Open\n\n<table>\n<tr><th>Branch</th><th>Who</th></tr>\n' +
      '<tr style="background-color: #fee"><td><code title="dev/DEPM-7-rename">dev/DEPM-7</code></td><td><span title="EPM team">EPM</span></td></tr>\n' +
      '<tr><td><code title="dev/DEPM-7-rename">dev/DEPM-7</code></td><td><span title="EPM team">EPM</span></td></tr>\n</table>\n';
    await writeChanges('# EPM report\n\n' + section(1) + '\n' + section(1) + '\nEnd.');
    await page.evaluate(() => reloadFromDisk());
    await page.locator('#content table').first().waitFor();
    const mapped = await page.evaluate(() => {
      const walker = document.createTreeWalker(document.querySelector('#content'), NodeFilter.SHOW_TEXT);
      const out = [];
      let node;
      while ((node = walker.nextNode())) {
        for (const word of ['EPM', 'Open']) {
          for (let at = node.data.indexOf(word); at !== -1; at = node.data.indexOf(word, at + 1)) {
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + word.length);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
            const m = mapSelectionRange(getSelectionContext());
            const before = m ? state.rawMarkdown.slice(0, m.start) : '';
            out.push({ word, start: m ? m.start : -1, text: m ? state.rawMarkdown.slice(m.start, m.end) : null,
              hidden: before.lastIndexOf('<') > before.lastIndexOf('>') || before.lastIndexOf('](') > before.lastIndexOf(')') });
          }
        }
      }
      getSelection().removeAllRanges();
      return out;
    });
    for (const word of ['EPM', 'Open']) {
      const hits = mapped.filter(h => h.word === word);
      assert(hits.length === (word === 'EPM' ? 13 : 2), word + ': unexpected number of rendered occurrences: ' + hits.length);
      assert(hits.every((h, i) => h.text === word && !h.hidden && (i === 0 || h.start > hits[i - 1].start)),
        word + ' selections did not map to their own place in the source: ' + JSON.stringify(hits));
    }

    // Mermaid diagrams: a changed one lists its changed source lines above
    // the picture (its text is an SVG, there are no words to mark), a new and
    // a removed one are marked as blocks, and all of them still draw.
    await writeChanges('# Diagrams\n\n```mermaid\nflowchart LR\n  A --> B\n  B --> C\n```\n\nMiddle text.\n\n```mermaid\nflowchart TD\n  X --> Y\n```\n\nEnd.');
    await page.evaluate(() => reloadFromDisk());
    await writeChanges('# Diagrams\n\n```mermaid\nflowchart LR\n  A --> B\n  B --> D\n  D --> E\n```\n\nMiddle text.\n\nEnd.\n\n```mermaid\nflowchart LR\n  P --> Q\n```');
    await page.evaluate(() => reloadFromDisk());
    await page.locator('.mermaid.chg-changed svg').waitFor({ timeout: 15000 });
    await page.locator('.mermaid.chg-added svg').waitFor({ timeout: 15000 });
    const diagrams = await page.evaluate(() => ({
      count: document.querySelector('#changes-count').textContent,
      gone: [...document.querySelectorAll('#content .chg-source .chg-line-del')].map(el => el.dataset.del).join('|'),
      came: [...document.querySelectorAll('#content .chg-source .chg-line-add')].map(el => el.dataset.del).join('|'),
      sourceFirst: document.querySelector('#content .chg-source').nextElementSibling.matches('.mermaid.chg-changed'),
      removed: [...document.querySelectorAll('#content .chg-removed')].map(el => el.dataset.del).join('|'),
      wordMarks: document.querySelectorAll('#content .mermaid .chg-ins, #content .mermaid .chg-del').length,
      errors: document.querySelectorAll('#content .mermaid-error').length,
      drawn: document.querySelector('#content .mermaid.chg-changed svg').textContent.includes('E'),
      text: document.querySelector('#content').textContent,
    }));
    assert(diagrams.count === '3', 'diagram change count is off: ' + diagrams.count);
    assert(diagrams.gone === 'B --> C' && diagrams.came === 'B --> D|D --> E' && diagrams.sourceFirst, 'changed diagram source lines are off: ' + JSON.stringify(diagrams));
    assert(diagrams.removed === 'flowchart TD\n  X --> Y', 'removed diagram is off: ' + JSON.stringify(diagrams.removed));
    assert(diagrams.wordMarks === 0 && diagrams.errors === 0 && diagrams.drawn, 'a marked diagram did not draw cleanly: ' + JSON.stringify(diagrams));
    assert(!diagrams.text.includes('B --> C') && !diagrams.text.includes('X --> Y'), 'removed diagram source entered the DOM as text');
    // Still annotatable, and the marks follow the toggle.
    await page.locator('.mermaid.chg-changed').click();
    await page.locator('#annotation-popup.visible').waitFor();
    await page.locator('#btn-ann-cancel').click();
    await page.locator('#btn-changes').click();
    assert(await page.locator('#content .chg-source').count() === 0, 'hiding changes left the diagram source lines');
    await page.waitForFunction(() => document.querySelectorAll('#content .mermaid svg').length === 2, null, { timeout: 15000 });
    await page.locator('#btn-changes').click();
    await page.locator('.mermaid.chg-changed svg').waitFor({ timeout: 15000 });
    // A rewrite that breaks the diagram: the error shows, marked as changed.
    await writeChanges('# Diagrams\n\n```mermaid\nflowchart LR\n  A -->\n```\n\nMiddle text.\n\nEnd.\n\n```mermaid\nflowchart LR\n  P --> Q\n```');
    await page.evaluate(() => reloadFromDisk());
    await page.locator('.mermaid.mermaid-error.chg-changed').waitFor({ timeout: 15000 });
    assert(await page.locator('#content .chg-source .chg-line').count() === 4, 'broken diagram lost its source lines');

    await page.evaluate(() => {
      state.rawMarkdown = '```mermaid\nflowchart LR\n  A --> B\n```';
      state.dirty = false;
      clearUndo();
      render();
    });
    await page.locator('.mermaid svg').waitFor({ timeout: 15000 });
    await page.locator('.mermaid').click();
    await page.locator('#annotation-popup.visible').waitFor();

    assert(pageErrors.length === 0, 'page errors: ' + pageErrors.join('; '));
    console.log('Browser E2E: sample, navigator, raw source, keyboard annotation controls, PAT privacy, physical selection/save, and Mermaid passed.');
  } finally {
    await page.evaluate(async () => {
      try {
        const opfs = await navigator.storage.getDirectory();
        await opfs.removeEntry('browser-e2e.md');
        await opfs.removeEntry('sample-e2e.md');
        await opfs.removeEntry('changes-e2e.md');
      } catch (_) {}
      await new Promise(resolve => {
        const req = indexedDB.deleteDatabase('md-annotator');
        req.onsuccess = req.onerror = req.onblocked = resolve;
      });
    }).catch(() => {});
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
