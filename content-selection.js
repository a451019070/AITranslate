// 划词翻译：选中文字后显示“译”按钮，或直接请求翻译并展示气泡。
(() => {
  const app = globalThis.__aitranslate;
  const { state, constants, util } = app;
  const { MAX_CHARS } = constants;

  function showTranslateButton(rect, text) {
    app.ui.ensureUI();
    const btn = state.dom.translateBtn;
    state.pendingSelection = { text, rect };
    state.reqId++;
    btn.style.display = 'block';

    const size = btn.getBoundingClientRect();
    const gap = 10;
    let top = rect.bottom + gap;
    if (top + size.height > window.innerHeight - 8) top = rect.top - size.height - gap;
    if (top < 8) top = 8;
    let left = rect.left;
    if (left + size.width > window.innerWidth - 8) left = window.innerWidth - size.width - 8;
    if (left < 8) left = 8;

    btn.style.top = Math.round(top) + 'px';
    btn.style.left = Math.round(left) + 'px';
  }

  function requestTranslation(text, rect) {
    const id = ++state.reqId;
    app.ui.show(rect, '翻译中…');

    // 扩展重新加载后，旧页面里的 content script 已失去运行上下文：
    // 此时 sendMessage 是「同步抛错」而不是返回一个 rejected Promise，
    // 不 try/catch 兜住就不会走到 .catch，气泡会永远停在「翻译中…」。
    let pending;
    try {
      pending = chrome.runtime.sendMessage({ type: 'translate', text });
    } catch {
      app.ui.show(rect, '扩展已更新，请刷新页面（F5）后再试', true);
      return;
    }

    pending
      .then((res) => {
        if (id !== state.reqId) return; // 已被更新的请求覆盖
        if (res && res.ok) app.ui.show(rect, res.text);
        else app.ui.show(rect, '翻译失败：' + ((res && res.error) || '未知错误'), true);
      })
      .catch((err) => {
        if (id !== state.reqId) return;
        const m = (err && err.message) || String(err);
        app.ui.show(rect, m.includes('Extension context invalidated') ? '扩展已更新，请刷新页面（F5）后再试' : '翻译失败：' + m, true);
      });
  }

  // 点别处关掉
  document.addEventListener(
    'mousedown',
    (event) => {
      if (!util.inside(event)) app.ui.hide();
    },
    true
  );

  // 滚动时坐标会错位，直接关掉（capture 才能收到内部容器的滚动）
  document.addEventListener('scroll', app.ui.hide, { passive: true, capture: true });

  document.addEventListener('mouseup', (event) => {
    if (util.inside(event)) return;

    const el = event.target;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;

    // 让浏览器先完成选区更新
    setTimeout(() => {
      const selection = window.getSelection();
      const text = selection ? selection.toString().trim() : '';
      if (!text) return;
      if (text.length > MAX_CHARS) {
        app.ui.show(event.target ? util.smallRect(event) : { top: event.clientY, bottom: event.clientY, left: event.clientX }, `选中内容太长（${text.length} 字），上限 ${MAX_CHARS}`, true);
        return;
      }

      let rect = null;
      try {
        rect = selection.getRangeAt(0).getBoundingClientRect();
      } catch {
        return;
      }
      if (!rect || (!rect.width && !rect.height)) return;

      if (state.selectionButtonMode) showTranslateButton(rect, text);
      else requestTranslation(text, rect);
    }, 0);
  });

  app.selection = { showTranslateButton, requestTranslation };
})();
