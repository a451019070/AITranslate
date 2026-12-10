// 网页翻译：收集正文、分批请求、按视口滚动补翻、切换显示模式与恢复原文。
(() => {
  const app = globalThis.__aitranslate;
  const { state, constants } = app;
  const {
    PAGE_CHUNK_CHARS,
    PAGE_BATCH_CHARS,
    PAGE_BATCH_ITEMS,
    PAGE_CONFIRM_CHARS,
    PAGE_CONFIRM_BATCHES,
    PAGE_SKIP_SELECTOR,
    PAGE_PRESERVED_SELECTOR,
    HAS_LETTER,
  } = constants;

  function formatPageUsage(job) {
    if (job.missing || job.pending) {
      return job.reported ? `已报告 ${job.tokens.toLocaleString()} Token（总用量未知）` : '用量未知';
    }
    return `已用 ${job.tokens.toLocaleString()} Token`;
  }

  function showCancelledUsage(job) {
    app.ui.showPageStatus(`已取消 · ${formatPageUsage(job)}。已发送的请求仍可能计费。`, '关闭');
  }

  async function confirmPageTranslation(job, scopeEntries, isScroll) {
    const batches = [...pageBatches(scopeEntries)];
    const chars = scopeEntries.reduce((total, { text }) => total + text.length, 0);
    let message;
    if (isScroll) {
      const [low, high] = estimatePageTokens(scopeEntries, batches.length);
      message = `先翻译当前视口及下方约 ${state.pagePrefetchScreens} 屏：约 ${chars.toLocaleString()} 字符 / ${scopeEntries.length} 段，预计 ${batches.length} 批。\n` +
        `预计用量：${low.toLocaleString()}–${high.toLocaleString()} Token（仅供参考）。\n` +
        '向下滚动会继续按需补翻。请选择显示模式，点击“开始翻译”后发送正文。';
    } else {
      message = '请选择显示模式，点击“开始翻译”后发送正文。';
      if (chars > PAGE_CONFIRM_CHARS || batches.length >= PAGE_CONFIRM_BATCHES) {
        const [low, high] = estimatePageTokens(scopeEntries, batches.length);
        message = `网页较长：约 ${chars.toLocaleString()} 字符，预计分 ${batches.length} 批。\n` +
          `预计用量：${low.toLocaleString()}–${high.toLocaleString()} Token（含输入和译文，仅供参考）。\n` + message;
      }
    }
    const confirmed = await new Promise((resolve) => {
      job.confirm = resolve;
      app.ui.showPageStatus(message, '取消', true, true);
      setPageMode(state.pageMode);
    });
    job.confirm = null;
    return confirmed;
  }

  function showPageFailure(job, err, partial = false) {
    const message = err?.message || String(err);
    const status = message.includes('Extension context invalidated') ? '扩展已更新，请刷新页面后重试' :
      `${partial ? '部分翻译失败' : '网页翻译失败'}：${message}`;
    const suffix = state.pageChanges.length ? '（已翻内容已保留）' : '';
    app.ui.showPageStatus(`${status} · ${formatPageUsage(job)}${suffix}`, state.pageChanges.length ? '恢复原文' : '关闭', false, true);
  }

  function setPageMode(mode) {
    if (!['original', 'translated', 'bilingual'].includes(mode)) return;
    state.pageMode = mode;
    for (const change of state.pageChanges) renderPageChange(change, mode);
    for (const button of state.dom.pageModes?.querySelectorAll('button[data-mode]') || []) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === state.pageMode));
    }
  }

  function renderPageChange(change, mode) {
    const { nodes, translation } = change;
    change.output?.remove();
    change.output = null;
    if (change.originalHost) {
      change.originalHost.replaceWith(...change.originalHost.childNodes);
      change.originalHost = null;
    }
    if (mode === 'original' || !isPageEntryCurrent(change)) return;

    const output = document.createElement('span');
    output.setAttribute('translate', 'no');
    output.setAttribute('data-mytr-translation', '');
    output.style.cssText = 'display:block;white-space:pre-wrap;margin:0.25em 0;color:inherit;font:inherit;';
    appendTranslatedContent(output, translation, change.links);
    nodes[nodes.length - 1].after(output);
    change.output = output;

    if (mode === 'translated') {
      const originalHost = document.createElement('span');
      originalHost.setAttribute('translate', 'no');
      originalHost.style.setProperty('display', 'none', 'important');
      nodes[0].before(originalHost);
      originalHost.append(...nodes);
      change.originalHost = originalHost;
    }
  }

  function appendTranslatedContent(container, translation, links) {
    const re = /\{(\d+)\}|\{\/(\d+)\}/g;
    let last = 0;
    let match;
    let open = null;
    const appendText = (text) => {
      if (text) (open ? open.el : container).appendChild(document.createTextNode(text));
    };
    while ((match = re.exec(translation)) !== null) {
      appendText(translation.slice(last, match.index));
      if (match[1] !== undefined) {
        const link = links && links[Number(match[1])];
        if (link) {
          const el = link.cloneNode(true);
          el.textContent = '';
          (open ? open.el : container).appendChild(el);
          open = { el, index: Number(match[1]) };
        }
      } else if (match[2] !== undefined && open && Number(match[2]) === open.index) {
        open = null;
      }
      last = re.lastIndex;
    }
    appendText(translation.slice(last));
  }

  function isPageEntryCurrent({ nodes, sourceText }) {
    const parent = nodes[0].parentNode;
    return nodes.every((node, index) => node.isConnected && node.parentNode === parent &&
      (index === 0 || nodes[index - 1].nextSibling === node)) &&
      nodes.map((node) => node.nodeType === Node.COMMENT_NODE ? '' : node.textContent).join('') === sourceText;
  }

  function restorePageText() {
    for (const change of state.pageChanges) renderPageChange(change, 'original');
    state.pageChanges = [];
  }

  function stopPageTranslation() {
    const job = state.pageJob;
    state.pageJob = null;
    if (job) {
      job.running = false;
      removePageScrollListeners(job);
    }
    job?.confirm?.(false);
    restorePageText();
    if (job?.pending) {
      state.pageUsageJob = job;
      showCancelledUsage(job);
    } else if (state.dom.pagePanel) {
      state.dom.pagePanel.hidden = true;
    }
  }

  function collectPageEntries() {
    const entries = [];
    let entryId = 0;
    const body = document.body;
    if (!body || body.closest(PAGE_SKIP_SELECTOR)) return entries;

    const skipElement = (el) => {
      if (el === state.hostEl || el.matches(PAGE_SKIP_SELECTOR) || el.isContentEditable) return true;
      const style = getComputedStyle(el);
      return style.display === 'none' || style.contentVisibility === 'hidden' || style.opacity === '0';
    };
    const inlineCache = new WeakMap();
    const isInlineContent = (node) => {
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.COMMENT_NODE) return true;
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      if (inlineCache.has(node)) return inlineCache.get(node);
      const style = getComputedStyle(node);
      const inline = !skipElement(node) && style.visibility === 'visible' &&
        (style.display === 'inline' || style.display === 'inline-block' || style.display === 'contents') &&
        !node.matches('img, picture, video, audio, object, embed, button') &&
        Array.from(node.childNodes).every(isInlineContent);
      inlineCache.set(node, inline);
      return inline;
    };
    const paragraphText = (node, links) => {
      if (node.nodeType === Node.TEXT_NODE) return node.data;
      if (node.nodeType === Node.COMMENT_NODE) return '';
      if (node.nodeName === 'BR') return '\n';
      if (links && node.nodeType === Node.ELEMENT_NODE && node.matches(PAGE_PRESERVED_SELECTOR)) {
        const index = links.push(node) - 1;
        const inner = Array.from(node.childNodes, (child) => paragraphText(child, links)).join('');
        return `{${index}}${inner}{/${index}}`;
      }
      return Array.from(node.childNodes, (child) => paragraphText(child, links)).join('');
    };
    const addParagraph = (nodes) => {
      const sourceText = nodes.map((node) => node.nodeType === Node.COMMENT_NODE ? '' : node.textContent).join('');
      // 若原文本身含 {数字} 或 {/数字}（如格式化字符串），占位符方案会冲突，退回纯文本（不保留链接）。
      const links = /\{\/?\d+\}/.test(sourceText) ? null : [];
      const original = nodes.map((node) => paragraphText(node, links)).join('');
      if (!HAS_LETTER.test(original)) return;
      const parts = [];
      const entry = { id: entryId++, nodes, sourceText, original, parts, remaining: 0, links };
      for (const part of splitPageText(original)) {
        const index = parts.push(part) - 1;
        const text = part.trim();
        if (!HAS_LETTER.test(text)) continue;
        const start = part.length - part.trimStart().length;
        entries.push({ entry, index, text, start });
        entry.remaining++;
      }
    };
    const visit = (element) => {
      if (skipElement(element)) return;
      let nodes = [];
      for (const child of element.childNodes) {
        if (isInlineContent(child) && getComputedStyle(element).visibility === 'visible') {
          nodes.push(child);
        } else {
          addParagraph(nodes);
          nodes = [];
          if (child.nodeType === Node.ELEMENT_NODE) visit(child);
        }
      }
      addParagraph(nodes);
    };
    visit(body);
    return entries;
  }

  function* splitPageText(text) {
    const points = Array.from(text);
    for (let start = 0; start < points.length;) {
      let end = Math.min(start + PAGE_CHUNK_CHARS, points.length);
      while (end < points.length && end > start + PAGE_CHUNK_CHARS / 2 && !/\s/.test(points[end - 1])) end--;
      let part = points.slice(start, end).join('');
      while (JSON.stringify(part.trim()).length > PAGE_BATCH_CHARS - 2) {
        end = start + Math.floor((end - start) / 2);
        part = points.slice(start, end).join('');
      }
      yield part;
      start = end;
    }
  }

  function* pageBatches(entries) {
    let batch = [];
    let chars = 2;
    for (const item of entries) {
      const size = JSON.stringify(item.text).length;
      if (batch.length === PAGE_BATCH_ITEMS || chars + size + (batch.length ? 1 : 0) > PAGE_BATCH_CHARS) {
        yield batch;
        batch = [];
        chars = 2;
      }
      chars += size + (batch.length ? 1 : 0);
      batch.push(item);
    }
    if (batch.length) yield batch;
  }

  function estimatePageTokens(entries, batchCount) {
    let ascii = 0;
    let nonAscii = 0;
    for (const { text } of entries) {
      for (const char of text) {
        if (char.codePointAt(0) < 128) ascii++;
        else nonAscii++;
      }
    }
    const inputLow = ascii / 5 + nonAscii * 0.5;
    const inputHigh = ascii / 3 + nonAscii * 2;
    const outputLow = ascii / 5 + nonAscii * 0.4;
    const outputHigh = ascii * 0.8 + nonAscii * 2;
    const low = inputLow + outputLow + batchCount * 100 + entries.length * 2;
    const high = inputHigh + outputHigh + batchCount * 220 + entries.length * 6;
    return [Math.floor(low / 100) * 100, Math.ceil(high / 100) * 100];
  }

  async function requestPageBatch(job, batch) {
    job.pending = true;
    let result;
    try {
      result = await chrome.runtime.sendMessage({ type: 'translatePageBatch', texts: batch.map((item) => item.text) });
      return result;
    } finally {
      job.pending = false;
      if (Number.isSafeInteger(result?.tokensUsed) && result.tokensUsed >= 0) {
        job.tokens += result.tokensUsed;
        job.reported = true;
      } else {
        job.missing = true;
      }
      if (state.pageUsageJob === job) {
        state.pageUsageJob = null;
        showCancelledUsage(job);
      }
    }
  }

  function applyBatchResult(job, batch, result) {
    if (!Array.isArray(result?.texts) || result.texts.length !== batch.length) {
      throw new Error('译文数量不匹配');
    }
    batch.forEach(({ entry, index, text, start }, i) => {
      const part = entry.parts[index];
      entry.parts[index] = part.slice(0, start) + result.texts[i] + part.slice(start + text.length);
      if (--entry.remaining !== 0) return;
      const translation = entry.parts.join('');
      if (translation === entry.original || !isPageEntryCurrent(entry)) return;
      const change = { nodes: entry.nodes, sourceText: entry.sourceText, translation, links: entry.links };
      state.pageChanges.push(change);
      renderPageChange(change, state.pageMode);
    });
    job.done += batch.length;
  }

  function pageEntryRect(entry) {
    const node = entry.nodes[0];
    let el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    while (el) {
      const rect = el.getBoundingClientRect();
      if (rect.width || rect.height) {
        return { top: rect.top + window.scrollY, bottom: rect.bottom + window.scrollY };
      }
      el = el.parentElement;
    }
    return null;
  }

  function prefetchRange() {
    const screens = Math.max(1, Number(state.pagePrefetchScreens) || 1);
    return {
      top: window.scrollY - window.innerHeight * 0.25,
      bottom: window.scrollY + (1 + screens) * window.innerHeight,
    };
  }

  function entriesInPrefetchRange(entries) {
    const range = prefetchRange();
    return entries.filter((item) => {
      const rect = pageEntryRect(item.entry);
      return rect && rect.bottom >= range.top && rect.top < range.bottom;
    });
  }

  function removePageScrollListeners(job) {
    if (job.raf) {
      cancelAnimationFrame(job.raf);
      job.raf = 0;
    }
    if (!job.scrollListener) return;
    window.removeEventListener('scroll', job.scrollListener);
    window.removeEventListener('resize', job.scrollListener);
    job.scrollListener = null;
  }

  function showIdleScrollStatus(job) {
    if (!job.running || job.failed || job.finished || state.pageJob !== job) return;
    app.ui.showPageStatus(`滚动继续翻译 · 已翻 ${job.done} 段 · ${formatPageUsage(job)}`, '结束翻译', false, true);
  }

  function failScrollJob(job, err) {
    if (job.failed || job.finished) return;
    job.failed = true;
    job.running = false;
    removePageScrollListeners(job);
    if (state.pageJob === job) state.pageJob = null;
    showPageFailure(job, err, true);
  }

  function finishScrollJob(job) {
    if (job.failed || job.finished) return;
    job.finished = true;
    job.running = false;
    removePageScrollListeners(job);
    if (state.pageJob === job) state.pageJob = null;
    const usage = formatPageUsage(job);
    if (state.pageChanges.length) {
      app.ui.showPageStatus(`网页翻译完成 · ${usage}`, '结束翻译', false, true);
    } else {
      app.ui.showPageStatus(`未替换网页文字：译文相同或页面内容已变化 · ${usage}`, '关闭');
    }
  }

  function scheduleVisibleEntries(job) {
    const range = prefetchRange();
    for (const entry of job.entryList) {
      if (job.scheduled.has(entry.id)) continue;
      const rect = pageEntryRect(entry);
      if (!rect || rect.bottom < range.top || rect.top >= range.bottom) continue;
      job.scheduled.add(entry.id);
      job.queue.push(...(job.itemsByEntry.get(entry.id) || []));
    }
  }

  function startScrollPrefetch(job, entries, initial) {
    job.scheduled = new Set();
    job.queue = [];
    job.inFlight = 0;
    job.running = true;
    job.failed = false;
    job.finished = false;
    job.entryList = [];
    job.itemsByEntry = new Map();
    for (const item of entries) {
      let items = job.itemsByEntry.get(item.entry.id);
      if (!items) {
        items = [];
        job.itemsByEntry.set(item.entry.id, items);
        job.entryList.push(item.entry);
      }
      items.push(item);
    }
    const initialIds = new Set();
    for (const item of initial) {
      job.queue.push(item);
      initialIds.add(item.entry.id);
    }
    for (const id of initialIds) job.scheduled.add(id);

    job.scrollListener = () => {
      if (job.raf) return;
      job.raf = requestAnimationFrame(() => {
        job.raf = 0;
        if (!job.running || job.failed || job.finished || state.pageJob !== job) return;
        scheduleVisibleEntries(job);
        void pump(job);
      });
    };
    window.addEventListener('scroll', job.scrollListener, { passive: true });
    window.addEventListener('resize', job.scrollListener, { passive: true });
    scheduleVisibleEntries(job);
    void pump(job);
  }

  async function pump(job) {
    if (!job.running || job.failed || job.finished || job.inFlight || state.pageJob !== job) return;
    if (!job.queue.length) {
      showIdleScrollStatus(job);
      return;
    }
    const batch = [...pageBatches(job.queue)][0];
    if (!batch?.length) {
      showIdleScrollStatus(job);
      return;
    }
    job.queue.splice(0, batch.length);
    job.inFlight++;
    app.ui.showPageStatus(`网页翻译中… 已翻 ${job.done} 段 · ${formatPageUsage(job)}`, '取消', false, true);
    try {
      const result = await requestPageBatch(job, batch);
      if (!job.running || job.failed || job.finished || state.pageJob !== job) return;
      if (!result?.ok) {
        failScrollJob(job, result?.error || '未收到译文');
        return;
      }
      applyBatchResult(job, batch, result);
      if (job.done >= job.total) finishScrollJob(job);
    } catch (err) {
      if (!job.running || job.failed || state.pageJob !== job) return;
      failScrollJob(job, err?.message || String(err));
    } finally {
      job.inFlight--;
      if (job.running && !job.failed && !job.finished && state.pageJob === job) {
        if (job.done >= job.total) finishScrollJob(job);
        else void pump(job);
      }
    }
  }

  async function runAllPageBatches(job, entries) {
    try {
      for (const batch of pageBatches(entries)) {
        app.ui.showPageStatus(`网页翻译中… ${Math.floor(job.done * 100 / job.total)}% · ${formatPageUsage(job)}`, '取消', false, true);
        const result = await requestPageBatch(job, batch);
        if (state.pageJob !== job) return;
        if (!result?.ok) throw new Error(result?.error || '未收到译文');
        applyBatchResult(job, batch, result);
      }
      const usage = formatPageUsage(job);
      if (state.pageChanges.length) {
        app.ui.showPageStatus(`网页翻译完成 · ${usage}`, '结束翻译', false, true);
      } else {
        app.ui.showPageStatus(`未替换网页文字：译文相同或页面内容已变化 · ${usage}`, '关闭');
      }
    } catch (err) {
      if (state.pageJob === job) showPageFailure(job, err);
    } finally {
      if (state.pageJob === job) state.pageJob = null;
    }
  }

  async function translatePage() {
    const job = { tokens: 0, reported: false, missing: false, pending: false, confirm: null, done: 0, total: 0 };
    const fetchMode = state.pageFetchMode;
    state.pageJob = job;
    state.pageUsageJob = null;
    state.reqId++;
    app.ui.hide();

    try {
      const entries = collectPageEntries();
      if (!entries.length) {
        app.ui.showPageStatus('没有找到可翻译的网页文字', '关闭');
        state.pageJob = null;
        return;
      }
      job.total = entries.length;

      if (fetchMode === 'scroll') {
        const scope = entriesInPrefetchRange(entries);
        if (!scope.length) {
          app.ui.showPageStatus('当前视口附近没有可翻译的网页文字，请滚动后再试', '关闭');
          state.pageJob = null;
          return;
        }
        const confirmed = await confirmPageTranslation(job, scope, true);
        if (!confirmed || state.pageJob !== job) {
          if (state.pageJob === job) state.pageJob = null;
          return;
        }
        startScrollPrefetch(job, entries, entriesInPrefetchRange(entries));
        return;
      }

      const confirmed = await confirmPageTranslation(job, entries, false);
      if (!confirmed || state.pageJob !== job) {
        if (state.pageJob === job) state.pageJob = null;
        return;
      }
      await runAllPageBatches(job, entries);
    } catch (err) {
      if (state.pageJob !== job) return;
      showPageFailure(job, err);
      state.pageJob = null;
    }
  }

  app.page = { setPageMode, stopPageTranslation, translatePage };
})();
