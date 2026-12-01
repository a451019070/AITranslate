// 划词翻译气泡。整块 UI 放在 Shadow DOM 里，避免被页面 CSS 影响，也避免污染页面样式。
(() => {
  const MAX_CHARS = 4000;
  const PAGE_CHUNK_CHARS = 1500;
  const PAGE_BATCH_CHARS = 3000;
  const PAGE_BATCH_ITEMS = 24;
  const PAGE_CONFIRM_CHARS = 10000;
  const PAGE_CONFIRM_BATCHES = 6;
  const PAGE_SKIP_SELECTOR = 'script, style, noscript, template, iframe, svg, math, canvas, pre, code, textarea, input, select, [hidden], [aria-hidden="true"], [translate="no"], .notranslate';
  const HAS_LETTER = /\p{L}/u;

  let hostEl = null;
  let box = null;
  let reqId = 0;
  let pagePanel = null;
  let pageMessage = null;
  let pageButton = null;
  let pageConfirmButton = null;
  let pageJob = null;
  let pageUsageJob = null;
  let pageChanges = [];

  function ensureUI() {
    if (box) return box;

    hostEl = document.createElement('div');
    hostEl.setAttribute('data-mytr-host', '');
    // 全屏覆盖但不拦截鼠标，只有气泡本身可点击
    hostEl.style.cssText =
      'all:initial;position:fixed;left:0;top:0;right:0;bottom:0;pointer-events:none;z-index:2147483647';

    const root = hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        .b {
          position: fixed;
          display: none;
          pointer-events: auto;
          max-width: 380px;
          padding: 10px 12px;
          border-radius: 10px;
          background: #1f2430;
          color: #eef1f6;
          font: 14px/1.65 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          white-space: pre-wrap;
          word-break: break-word;
          box-shadow: 0 8px 30px rgba(0, 0, 0, .3);
          -webkit-font-smoothing: antialiased;
        }
        .b.err { background: #3a1d20; color: #ffd9dc; }
        .p {
          position: fixed;
          right: 16px;
          bottom: 16px;
          display: flex;
          align-items: center;
          gap: 12px;
          box-sizing: border-box;
          max-width: min(420px, calc(100vw - 32px));
          padding: 10px 12px;
          border-radius: 10px;
          background: #1f2430;
          color: #eef1f6;
          font: 14px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          overflow-wrap: anywhere;
          box-shadow: 0 8px 30px rgba(0, 0, 0, .3);
          pointer-events: auto;
        }
        .p[hidden] { display: none; }
        .p [role="status"] { white-space: pre-line; }
        .p-actions { display: flex; flex: none; gap: 6px; }
        .p button {
          padding: 5px 9px;
          border: 0;
          border-radius: 6px;
          background: #e8efff;
          color: #202a40;
          font: inherit;
          cursor: pointer;
        }
        .p .p-confirm { background: #bcd3ff; }
      </style>
      <div class="b"></div>
      <div class="p" hidden>
        <span role="status"></span>
        <div class="p-actions">
          <button class="p-confirm" type="button" hidden>继续翻译</button>
          <button class="p-action" type="button"></button>
        </div>
      </div>`;

    document.documentElement.appendChild(hostEl);
    box = root.querySelector('.b');
    pagePanel = root.querySelector('.p');
    pageMessage = pagePanel.querySelector('span');
    pageButton = pagePanel.querySelector('.p-action');
    pageConfirmButton = pagePanel.querySelector('.p-confirm');
    pageConfirmButton.addEventListener('click', (event) => {
      if (event.isTrusted) pageJob?.confirm?.(true);
    });
    pageButton.addEventListener('click', () => {
      if (pageJob || pageChanges.length) stopPageTranslation();
      else {
        pageUsageJob = null;
        pagePanel.hidden = true;
      }
    });
    return box;
  }

  function show(rect, text, isError) {
    const b = ensureUI();
    b.textContent = text;
    b.classList.toggle('err', !!isError);
    b.style.display = 'block';

    // 先渲染再量尺寸，才能正确决定往上还是往下弹
    const size = b.getBoundingClientRect();
    const gap = 10;

    let top = rect.bottom + gap;
    if (top + size.height > window.innerHeight - 8) top = rect.top - size.height - gap;
    if (top < 8) top = 8;

    let left = rect.left;
    if (left + size.width > window.innerWidth - 8) left = window.innerWidth - size.width - 8;
    if (left < 8) left = 8;

    b.style.top = Math.round(top) + 'px';
    b.style.left = Math.round(left) + 'px';
  }

  function hide() {
    if (box) box.style.display = 'none';
  }

  const inside = (event) => !!(hostEl && event.composedPath().includes(hostEl));

  // 点别处关掉
  document.addEventListener(
    'mousedown',
    (event) => {
      if (!inside(event)) hide();
    },
    true
  );

  // 滚动时坐标会错位，直接关掉（capture 才能收到内部容器的滚动）
  document.addEventListener('scroll', hide, { passive: true, capture: true });

  document.addEventListener('mouseup', (event) => {
    if (inside(event)) return;

    const el = event.target;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;

    // 让浏览器先完成选区更新
    setTimeout(() => {
      const selection = window.getSelection();
      const text = selection ? selection.toString().trim() : '';
      if (!text) return;
      if (text.length > MAX_CHARS) {
        show(event.target ? smallRect(event) : { top: event.clientY, bottom: event.clientY, left: event.clientX }, `选中内容太长（${text.length} 字），上限 ${MAX_CHARS}`, true);
        return;
      }

      let rect = null;
      try {
        rect = selection.getRangeAt(0).getBoundingClientRect();
      } catch {
        return;
      }
      if (!rect || (!rect.width && !rect.height)) return;

      const id = ++reqId;
      show(rect, '翻译中…');

      // 扩展重新加载后，旧页面里的 content script 已失去运行上下文：
      // 此时 sendMessage 是「同步抛错」而不是返回一个 rejected Promise，
      // 不 try/catch 兜住就不会走到 .catch，气泡会永远停在「翻译中…」。
      let pending;
      try {
        pending = chrome.runtime.sendMessage({ type: 'translate', text });
      } catch {
        show(rect, '扩展已更新，请刷新页面（F5）后再试', true);
        return;
      }

      pending
        .then((res) => {
          if (id !== reqId) return; // 已被更新的请求覆盖
          if (res && res.ok) show(rect, res.text);
          else show(rect, '翻译失败：' + ((res && res.error) || '未知错误'), true);
        })
        .catch((err) => {
          if (id !== reqId) return;
          const m = (err && err.message) || String(err);
          show(rect, m.includes('Extension context invalidated') ? '扩展已更新，请刷新页面（F5）后再试' : '翻译失败：' + m, true);
        });
    }, 0);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'togglePageTranslation') return;
    if (pageJob || pageChanges.length) stopPageTranslation();
    else void translatePage();
    sendResponse({ ok: true });
  });

  function showPageStatus(message, button, canConfirm = false) {
    ensureUI();
    pageMessage.textContent = message;
    pageButton.textContent = button;
    pageConfirmButton.hidden = !canConfirm;
    pagePanel.hidden = false;
  }

  function formatPageUsage(job) {
    if (job.missing || job.pending) {
      return job.reported ? `已报告 ${job.tokens.toLocaleString()} Token（总用量未知）` : '用量未知';
    }
    return `已用 ${job.tokens.toLocaleString()} Token`;
  }

  function showCancelledUsage(job) {
    showPageStatus(`已取消 · ${formatPageUsage(job)}。已发送的请求仍可能计费。`, '关闭');
  }

  function restorePageText() {
    for (const { node, original, translation } of pageChanges) {
      if (node.isConnected && node.data === translation) node.data = original;
    }
    pageChanges = [];
  }

  function stopPageTranslation() {
    const job = pageJob;
    pageJob = null;
    job?.confirm?.(false);
    restorePageText();
    if (job?.pending) {
      pageUsageJob = job;
      showCancelledUsage(job);
    } else if (pagePanel) {
      pagePanel.hidden = true;
    }
  }

  function collectPageEntries() {
    const entries = [];
    const body = document.body;
    if (!body || body.closest(PAGE_SKIP_SELECTOR)) return entries;

    const skipElement = (el) => {
      if (el.matches(PAGE_SKIP_SELECTOR) || el.isContentEditable) return true;
      const style = getComputedStyle(el);
      return style.display === 'none' || style.contentVisibility === 'hidden' || style.opacity === '0';
    };
    if (skipElement(body)) return entries;

    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) return skipElement(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        const parent = node.parentElement;
        if (!parent || !HAS_LETTER.test(node.data)) return NodeFilter.FILTER_REJECT;
        return getComputedStyle(parent).visibility === 'visible' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });

    let node;
    while ((node = walker.nextNode())) {
      const original = node.data;
      const parts = [];
      const entry = { node, original, parts, remaining: 0 };
      for (const part of splitPageText(original)) {
        const index = parts.push(part) - 1;
        const text = part.trim();
        if (!HAS_LETTER.test(text)) continue;
        const start = part.length - part.trimStart().length;
        entries.push({ entry, index, text, start });
        entry.remaining++;
      }
    }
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
      if (pageUsageJob === job) {
        pageUsageJob = null;
        showCancelledUsage(job);
      }
    }
  }

  async function translatePage() {
    const job = { tokens: 0, reported: false, missing: false, pending: false, confirm: null };
    pageJob = job;
    pageUsageJob = null;
    reqId++;
    hide();

    try {
      const entries = collectPageEntries();
      if (!entries.length) {
        showPageStatus('没有找到可翻译的网页文字', '关闭');
        return;
      }
      const batches = [...pageBatches(entries)];
      const chars = entries.reduce((total, { text }) => total + text.length, 0);
      if (chars > PAGE_CONFIRM_CHARS || batches.length >= PAGE_CONFIRM_BATCHES) {
        const [low, high] = estimatePageTokens(entries, batches.length);
        const estimate = `${low.toLocaleString()}–${high.toLocaleString()} Token`;
        const confirmed = await new Promise((resolve) => {
          job.confirm = resolve;
          showPageStatus(
            `网页较长：约 ${chars.toLocaleString()} 字符，预计分 ${batches.length} 批。\n` +
            `预计用量：${estimate}（含输入和译文，仅供参考）。\n继续后才会发送正文。`,
            '取消',
            true
          );
        });
        job.confirm = null;
        if (!confirmed || pageJob !== job) return;
      }

      let done = 0;
      for (const batch of batches) {
        showPageStatus(`网页翻译中… ${Math.floor(done * 100 / entries.length)}% · ${formatPageUsage(job)}`, '取消');
        const result = await requestPageBatch(job, batch);
        if (pageJob !== job) return;
        if (!result?.ok) throw new Error(result?.error || '未收到译文');

        batch.forEach(({ entry, index, text, start }, i) => {
          const part = entry.parts[index];
          entry.parts[index] = part.slice(0, start) + result.texts[i] + part.slice(start + text.length);
          if (--entry.remaining !== 0) return;
          const { node, original } = entry;
          const translation = entry.parts.join('');
          if (translation === original || !node.isConnected || node.data !== original) return;
          node.data = translation;
          pageChanges.push({ node, original, translation });
        });
        done += batch.length;
      }
      const usage = formatPageUsage(job);
      if (pageChanges.length) showPageStatus(`网页翻译完成 · ${usage}`, '恢复原文');
      else showPageStatus(`未替换网页文字：译文相同或页面内容已变化 · ${usage}`, '关闭');
    } catch (err) {
      if (pageJob !== job) return;
      restorePageText();
      const message = err?.message || String(err);
      const status = message.includes('Extension context invalidated') ? '扩展已更新，请刷新页面后重试' : '网页翻译失败：' + message;
      showPageStatus(`${status} · ${formatPageUsage(job)}`, '关闭');
    } finally {
      if (pageJob === job) pageJob = null;
    }
  }

  function smallRect(event) {
    return {
      top: event.clientY,
      bottom: event.clientY,
      left: event.clientX,
    };
  }
})();
