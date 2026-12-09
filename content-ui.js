// Shadow DOM UI：气泡、按钮、状态面板和整集字幕面板的宿主。
// 避免被页面 CSS 影响，也避免污染页面样式。
(() => {
  const app = globalThis.__aitranslate;
  const { state } = app;

  function ensureUI() {
    if (state.dom.box) return state.dom.box;

    const hostEl = document.createElement('div');
    hostEl.setAttribute('data-mytr-host', '');
    // 全屏时用 popover 进 top layer，覆盖原生全屏的 video。
    hostEl.setAttribute('popover', 'manual');
    // 全屏覆盖但不拦截鼠标，只有气泡本身可点击
    hostEl.style.cssText =
      'all:initial;position:fixed;display:block;left:0;top:0;right:0;bottom:0;pointer-events:none;z-index:2147483647';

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
        .s {
          position: fixed;
          display: none;
          box-sizing: border-box;
          max-width: min(85vw, 1000px);
          text-align: center;
          pointer-events: none;
        }
        .s .s-tran,
        .s .s-orig {
          display: -webkit-box;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
          overflow: hidden;
          color: #fff;
          font: 16px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          text-shadow: 0 0 2px #000, 0 0 4px #000, 0 1px 2px #000;
          -webkit-font-smoothing: antialiased;
        }
        .s .s-tran {
          margin-bottom: 3px;
        }
        .s .s-orig {
          font-size: 14px;
          color: rgba(255, 255, 255, .85);
        }
        .sp {
          position: fixed;
          display: flex;
          flex-direction: column;
          box-sizing: border-box;
          width: 320px;
          height: 420px;
          min-width: min(240px, calc(100vw - 16px));
          min-height: min(160px, calc(100vh - 16px));
          max-width: calc(100vw - 16px);
          max-height: calc(100vh - 16px);
          overflow: hidden;
          background: rgba(31, 36, 48, .96);
          color: #eef1f6;
          border-radius: 10px;
          font: 13px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          box-shadow: 0 8px 30px rgba(0, 0, 0, .4);
          pointer-events: auto;
        }
        .sp[hidden] { display: none; }
        .sp-hd {
          position: relative;
          z-index: 1;
          flex: 0 0 auto;
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 8px;
          padding: 8px 10px;
          background: #1f2430;
          border-bottom: 1px solid #343e52;
          cursor: move;
          user-select: none;
          touch-action: none;
        }
        .sp-list {
          position: relative;
          flex: 1 1 auto;
          min-height: 0;
          overflow-y: auto;
          scrollbar-width: thin;
        }
        .sp-resize {
          position: absolute;
          right: 0;
          bottom: 0;
          z-index: 2;
          width: 18px;
          height: 18px;
          cursor: nwse-resize;
          touch-action: none;
          background: linear-gradient(135deg, transparent 42%, #6f7c93 42%, #6f7c93 52%, transparent 52%),
            linear-gradient(135deg, transparent 62%, #6f7c93 62%, #6f7c93 72%, transparent 72%);
        }
        .sp-hd strong { font-weight: 600; }
        .sp-hd button {
          border: 0;
          padding: 0 4px;
          background: transparent;
          color: #eef1f6;
          font-size: 18px;
          line-height: 1;
          cursor: pointer;
        }
        .sp-row {
          margin: 2px 6px;
          padding: 6px 8px 6px 7px;
          border-radius: 6px;
          cursor: pointer;
          transition: background .15s ease, box-shadow .15s ease;
        }
        .sp-row:hover { background: rgba(255, 255, 255, .06); }
        .sp-row.active {
          background: linear-gradient(90deg, rgba(72, 133, 255, .42), rgba(72, 133, 255, .18));
          box-shadow: inset 0 0 0 1px rgba(188, 211, 255, .22);
        }
        .sp-row.active .tm { color: #cfe0ff; }
        .sp-row .tm { margin-right: 6px; color: #9aa5b8; font-size: 12px; }
        .sp-row .orig { display: block; color: #b8c0cc; }
        .sp-row .tran { display: block; color: #fff; }
        .sp-row .pending { color: #7d8798; font-style: italic; }
        .p {
          position: fixed;
          right: 16px;
          bottom: 16px;
          display: flex;
          flex-wrap: wrap;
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
        .t {
          position: fixed;
          display: none;
          padding: 5px 10px;
          border: 0;
          border-radius: 6px;
          background: #e8efff;
          color: #202a40;
          font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          cursor: pointer;
          box-shadow: 0 4px 16px rgba(0, 0, 0, .25);
          pointer-events: auto;
        }
        .p-modes { display: flex; flex-wrap: wrap; gap: 6px; width: 100%; }
        .p-modes[hidden] { display: none; }
        .p-modes button { background: #343e52; color: #eef1f6; }
        .p-modes button[aria-pressed="true"] { background: #bcd3ff; color: #202a40; }
      </style>
      <div class="b"></div>
      <button class="t" type="button">译</button>
      <div class="p" hidden>
        <span role="status"></span>
        <div class="p-modes" role="group" aria-label="网页翻译显示模式" hidden>
          <button type="button" data-mode="original" aria-pressed="false">显示原文</button>
          <button type="button" data-mode="translated" aria-pressed="true">显示译文</button>
          <button type="button" data-mode="bilingual" aria-pressed="false">双语对照</button>
        </div>
        <div class="p-actions">
          <button class="p-confirm" type="button" hidden>开始翻译</button>
          <button class="p-action" type="button"></button>
        </div>
      </div>
      <div class="s" aria-live="polite">
        <div class="s-tran"></div>
        <div class="s-orig"></div>
      </div>
      <div class="sp" hidden>
        <div class="sp-hd">
          <strong>整集字幕</strong>
          <button class="sp-close" type="button" title="关闭">×</button>
        </div>
        <div class="sp-list"></div>
        <div class="sp-resize" title="拖动调整大小"></div>
      </div>`;

    const dom = {
      box: root.querySelector('.b'),
      translateBtn: root.querySelector('.t'),
      pagePanel: root.querySelector('.p'),
      pageMessage: null,
      pageButton: null,
      pageConfirmButton: null,
      pageModes: null,
      subtitleEl: root.querySelector('.s'),
      subtitleTranEl: root.querySelector('.s-tran'),
      subtitleOrigEl: root.querySelector('.s-orig'),
      subtitlePanel: root.querySelector('.sp'),
      subtitlePanelHeader: null,
      subtitlePanelList: null,
      subtitlePanelGrip: null,
    };
    dom.pageMessage = dom.pagePanel.querySelector('span');
    dom.pageButton = dom.pagePanel.querySelector('.p-action');
    dom.pageConfirmButton = dom.pagePanel.querySelector('.p-confirm');
    dom.pageModes = dom.pagePanel.querySelector('.p-modes');
    dom.subtitlePanelHeader = dom.subtitlePanel.querySelector('.sp-hd');
    dom.subtitlePanelList = dom.subtitlePanel.querySelector('.sp-list');
    dom.subtitlePanelGrip = dom.subtitlePanel.querySelector('.sp-resize');

    state.hostEl = hostEl;
    state.dom = dom;
    document.documentElement.appendChild(hostEl);

    dom.subtitlePanel.querySelector('.sp-close').addEventListener('click', app.subtitle.closeSubtitlePanel);
    dom.subtitlePanelHeader.addEventListener('pointerdown', app.subtitle.startSubtitlePanelDrag);
    dom.subtitlePanelHeader.addEventListener('pointermove', app.subtitle.moveSubtitlePanel);
    dom.subtitlePanelHeader.addEventListener('pointerup', app.subtitle.endSubtitlePanelDrag);
    dom.subtitlePanelHeader.addEventListener('pointercancel', app.subtitle.endSubtitlePanelDrag);
    dom.subtitlePanelGrip.addEventListener('pointerdown', app.subtitle.startSubtitlePanelResize);
    dom.subtitlePanelGrip.addEventListener('pointermove', app.subtitle.resizeSubtitlePanel);
    dom.subtitlePanelGrip.addEventListener('pointerup', app.subtitle.endSubtitlePanelResize);
    dom.subtitlePanelGrip.addEventListener('pointercancel', app.subtitle.endSubtitlePanelResize);
    dom.subtitlePanelList.addEventListener('click', (event) => {
      const row = event.target.closest('.sp-row');
      if (!row || !state.subtitlePanelBinding) return;
      const index = Number(row.dataset.index);
      const group = state.subtitlePanelBinding.groups[index];
      if (!group || !state.subtitlePanelBinding.video.isConnected) return;
      try {
        state.subtitlePanelBinding.video.currentTime = group.startTime;
      } catch {}
    });
    dom.subtitlePanelList.addEventListener('scroll', () => {
      if (dom.subtitlePanelList.scrollTop + dom.subtitlePanelList.clientHeight >= dom.subtitlePanelList.scrollHeight - 40) {
        app.subtitle.translateMissingPanelRows();
      }
    });
    dom.pageModes.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-mode]');
      if (button && !dom.pageModes.hidden) app.page.setPageMode(button.dataset.mode);
    });
    dom.pageConfirmButton.addEventListener('click', (event) => {
      if (event.isTrusted) state.pageJob?.confirm?.(true);
    });
    dom.pageButton.addEventListener('click', () => {
      if (state.pageJob || state.pageChanges.length) app.page.stopPageTranslation();
      else {
        state.pageUsageJob = null;
        dom.pagePanel.hidden = true;
      }
    });
    dom.translateBtn.addEventListener('click', () => {
      if (!state.pendingSelection) return;
      const { text, rect } = state.pendingSelection;
      state.pendingSelection = null;
      dom.translateBtn.style.display = 'none';
      app.selection.requestTranslation(text, rect);
    });
    return dom.box;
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
    const { box, translateBtn } = state.dom;
    if (box) box.style.display = 'none';
    if (translateBtn) translateBtn.style.display = 'none';
  }

  function showPageStatus(message, button, canConfirm = false, canSwitchMode = false) {
    ensureUI();
    const { pageMessage, pageButton, pageConfirmButton, pageModes, pagePanel } = state.dom;
    pageMessage.textContent = message;
    pageButton.textContent = button;
    pageConfirmButton.hidden = !canConfirm;
    pageModes.hidden = !canSwitchMode;
    pagePanel.hidden = false;
  }

  app.ui = { ensureUI, show, hide, showPageStatus };
})();
