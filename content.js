// 划词翻译气泡。整块 UI 放在 Shadow DOM 里，避免被页面 CSS 影响，也避免污染页面样式。
(() => {
  const MAX_CHARS = 4000;

  let hostEl = null;
  let box = null;
  let reqId = 0;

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
      </style>
      <div class="b"></div>`;

    document.documentElement.appendChild(hostEl);
    box = root.querySelector('.b');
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

  function smallRect(event) {
    return {
      top: event.clientY,
      bottom: event.clientY,
      left: event.clientX,
    };
  }
})();
