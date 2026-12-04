// 划词翻译气泡。整块 UI 放在 Shadow DOM 里，避免被页面 CSS 影响，也避免污染页面样式。
(() => {
  const MAX_CHARS = 4000;
  const PAGE_CHUNK_CHARS = 1500;
  const PAGE_BATCH_CHARS = 3000;
  const PAGE_BATCH_ITEMS = 24;
  const PAGE_CONFIRM_CHARS = 10000;
  const PAGE_CONFIRM_BATCHES = 6;
  const SUBTITLE_PRESETS = {
    off: { batch: 0, low: 0 },
    fast: { batch: 5, low: 3 },
    balanced: { batch: 10, low: 6 },
    safe: { batch: 12, low: 8 },
  };
  const SUBTITLE_PREFETCH_CHARS = 3000;
  const PAGE_SKIP_SELECTOR = 'script, style, noscript, template, iframe, svg, math, canvas, pre, code, textarea, input, select, [hidden], [aria-hidden="true"], [translate="no"], .notranslate';
  const HAS_LETTER = /\p{L}/u;

  let hostEl = null;
  let box = null;
  let translateBtn = null;
  let pendingSelection = null;
  let selectionButtonMode = true;
  let reqId = 0;
  let pagePanel = null;
  let pageMessage = null;
  let pageButton = null;
  let pageConfirmButton = null;
  let pageModes = null;
  let pageMode = 'translated';
  let pageFetchMode = 'scroll';
  let pagePrefetchScreens = 1;
  let pageJob = null;
  let pageUsageJob = null;
  let pageChanges = [];
  let subtitleEl = null;
  let subtitlePanel = null;
  let subtitlePanelHeader = null;
  let subtitlePanelList = null;
  let subtitlePanelGrip = null;
  let subtitlePanelBinding = null;
  let subtitlePanelPending = new Set();
  let subtitlePanelGeometry = null;
  let subtitlePanelUserAdjusted = false;
  let subtitlePanelDrag = null;
  let subtitlePanelResize = null;
  let subtitleObserver = null;
  let autoSubtitle = true;
  let subtitleEnabled = false;
  let subtitleVideos = new Map();
  let subtitleCache = new Map();
  let subtitlePrefetch = SUBTITLE_PRESETS.balanced;
  let subtitlePrefetchTimer = null;

  const normalizePrefetchScreens = (value) => Math.min(3, Math.max(1, Number(value) || 1));
  const clampNumber = (value, min, max) => Math.min(Math.max(value, min), max);

  function normalizeSubtitlePanelGeometry(value) {
    if (!value || typeof value !== 'object') return null;
    const geometry = {
      left: Number(value.left),
      top: Number(value.top),
      width: Number(value.width),
      height: Number(value.height),
    };
    return Object.values(geometry).every(Number.isFinite) ? geometry : null;
  }

  void chrome.storage.local.get({ autoSubtitle: true, subtitlePreset: 'balanced', pageFetchMode: 'scroll', pagePrefetchScreens: '1', selectionButtonMode: true, subtitlePanelGeometry: null }).then((cfg) => {
    subtitlePrefetch = SUBTITLE_PRESETS[cfg.subtitlePreset] || SUBTITLE_PRESETS.balanced;
    pageFetchMode = cfg.pageFetchMode === 'all' ? 'all' : 'scroll';
    pagePrefetchScreens = normalizePrefetchScreens(cfg.pagePrefetchScreens);
    selectionButtonMode = cfg.selectionButtonMode !== false;
    autoSubtitle = cfg.autoSubtitle !== false;
    subtitlePanelGeometry = normalizeSubtitlePanelGeometry(cfg.subtitlePanelGeometry);
    if (subtitlePanelGeometry && subtitlePanel && !subtitlePanel.hidden) applySubtitlePanelGeometry(subtitlePanelGeometry);
    if (autoSubtitle) setSubtitleTranslation(true, true);
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.autoSubtitle) {
      autoSubtitle = changes.autoSubtitle.newValue !== false;
      setSubtitleTranslation(autoSubtitle, true);
    }
    if (changes.subtitlePreset) {
      subtitlePrefetch = SUBTITLE_PRESETS[changes.subtitlePreset.newValue] || SUBTITLE_PRESETS.balanced;
    }
    if (changes.pageFetchMode) {
      pageFetchMode = changes.pageFetchMode.newValue === 'all' ? 'all' : 'scroll';
    }
    if (changes.pagePrefetchScreens) {
      pagePrefetchScreens = normalizePrefetchScreens(changes.pagePrefetchScreens.newValue);
    }
    if (changes.selectionButtonMode) {
      selectionButtonMode = changes.selectionButtonMode.newValue !== false;
    }
    if (changes.subtitlePanelGeometry) {
      subtitlePanelGeometry = normalizeSubtitlePanelGeometry(changes.subtitlePanelGeometry.newValue);
      if (subtitlePanelGeometry && subtitlePanel && !subtitlePanel.hidden) applySubtitlePanelGeometry(subtitlePanelGeometry);
    }
  });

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
        .s {
          position: fixed;
          display: none;
          box-sizing: border-box;
          max-width: min(85vw, 1000px);
          padding: 4px 10px;
          border-radius: 4px;
          background: rgba(0, 0, 0, .78);
          color: #fff;
          font: 22px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          text-align: center;
          white-space: pre-wrap;
          text-shadow: 0 1px 2px #000;
          pointer-events: none;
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
      <div class="s" aria-live="polite"></div>
      <div class="sp" hidden>
        <div class="sp-hd">
          <strong>整集字幕</strong>
          <button class="sp-close" type="button" title="关闭">×</button>
        </div>
        <div class="sp-list"></div>
        <div class="sp-resize" title="拖动调整大小"></div>
      </div>`;

    document.documentElement.appendChild(hostEl);
    box = root.querySelector('.b');
    translateBtn = root.querySelector('.t');
    pagePanel = root.querySelector('.p');
    pageMessage = pagePanel.querySelector('span');
    pageButton = pagePanel.querySelector('.p-action');
    pageConfirmButton = pagePanel.querySelector('.p-confirm');
    pageModes = pagePanel.querySelector('.p-modes');
    subtitleEl = root.querySelector('.s');
    subtitlePanel = root.querySelector('.sp');
    subtitlePanelHeader = subtitlePanel.querySelector('.sp-hd');
    subtitlePanelList = subtitlePanel.querySelector('.sp-list');
    subtitlePanelGrip = subtitlePanel.querySelector('.sp-resize');
    subtitlePanel.querySelector('.sp-close').addEventListener('click', closeSubtitlePanel);
    subtitlePanelHeader.addEventListener('pointerdown', startSubtitlePanelDrag);
    subtitlePanelHeader.addEventListener('pointermove', moveSubtitlePanel);
    subtitlePanelHeader.addEventListener('pointerup', endSubtitlePanelDrag);
    subtitlePanelHeader.addEventListener('pointercancel', endSubtitlePanelDrag);
    subtitlePanelGrip.addEventListener('pointerdown', startSubtitlePanelResize);
    subtitlePanelGrip.addEventListener('pointermove', resizeSubtitlePanel);
    subtitlePanelGrip.addEventListener('pointerup', endSubtitlePanelResize);
    subtitlePanelGrip.addEventListener('pointercancel', endSubtitlePanelResize);
    subtitlePanelList.addEventListener('click', (event) => {
      const row = event.target.closest('.sp-row');
      if (!row || !subtitlePanelBinding) return;
      const index = Number(row.dataset.index);
      const group = subtitlePanelBinding.groups[index];
      if (!group || !subtitlePanelBinding.video.isConnected) return;
      try {
        subtitlePanelBinding.video.currentTime = group.startTime;
      } catch {}
    });
    subtitlePanelList.addEventListener('scroll', () => {
      if (subtitlePanelList.scrollTop + subtitlePanelList.clientHeight >= subtitlePanelList.scrollHeight - 40) {
        translateMissingPanelRows();
      }
    });
    pageModes.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-mode]');
      if (button && !pageModes.hidden) setPageMode(button.dataset.mode);
    });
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
    translateBtn.addEventListener('click', () => {
      if (!pendingSelection) return;
      const { text, rect } = pendingSelection;
      pendingSelection = null;
      translateBtn.style.display = 'none';
      requestTranslation(text, rect);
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

  function showTranslateButton(rect, text) {
    ensureUI();
    const btn = translateBtn;
    pendingSelection = { text, rect };
    reqId++;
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

  function hide() {
    if (box) box.style.display = 'none';
    if (translateBtn) translateBtn.style.display = 'none';
  }

  function requestTranslation(text, rect) {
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

      if (selectionButtonMode) showTranslateButton(rect, text);
      else requestTranslation(text, rect);
    }, 0);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'getVideoSubtitleState') {
      sendResponse({ ok: true, enabled: subtitleEnabled });
      return;
    }
    if (msg?.type === 'toggleVideoSubtitleTranslation') {
      toggleSubtitleTranslation();
      sendResponse({ ok: true, enabled: subtitleEnabled });
      return;
    }
    if (msg?.type === 'showSubtitlePanel') {
      const opened = openSubtitlePanel();
      sendResponse({ ok: opened });
      return;
    }
    if (msg?.type !== 'togglePageTranslation') return;
    if (pageJob || pageChanges.length) stopPageTranslation();
    else void translatePage();
    sendResponse({ ok: true });
  });

  function normalizeCueText(cue) {
    return String(cue?.text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function subtitleCacheKey(track, text) {
    return `${track.language || ''}:${text}`;
  }

  // 在同一个 cue 的开始时刻采样 active 集合，拼接文本与浏览器实际显示一致。
  // 预取和整集面板必须共用这套规则，否则缓存 key 对不上。
  function subtitleGroupTextAt(list, index) {
    const t = Number(list[index].startTime) || 0;
    return list.filter((cue) => (Number(cue.startTime) || 0) <= t && t < (Number(cue.endTime) || 0))
      .map(normalizeCueText).filter(Boolean).join(' ');
  }

  function isActiveSubtitleVideo(video) {
    const activeVideo = [...subtitleVideos.entries()].find(([candidate]) => candidate.isConnected);
    return !activeVideo || activeVideo[0] === video;
  }

  function startSubtitlePrefetchPolling() {
    if (subtitlePrefetchTimer) return;
    subtitlePrefetchTimer = setInterval(() => {
      if (!subtitleEnabled) return;
      subtitleVideos.forEach((state, video) => {
        if (!video.isConnected) return;
        state.tracks.forEach(({ track }) => prefetchFollowingSubtitles(video, track, state));
      });
    }, 1500);
  }

  function stopSubtitlePrefetchPolling() {
    if (!subtitlePrefetchTimer) return;
    clearInterval(subtitlePrefetchTimer);
    subtitlePrefetchTimer = null;
  }

  function notifyVideoSubtitleState() {
    void chrome.runtime.sendMessage({ type: 'videoSubtitleStateChanged', enabled: subtitleEnabled }).catch(() => {});
  }

  function setSubtitleTranslation(enabled, silent = false) {
    if (subtitleEnabled === enabled) return;
    subtitleEnabled = enabled;
    notifyVideoSubtitleState();
    ensureUI();
    if (!subtitleEnabled) {
      stopSubtitlePrefetchPolling();
      subtitleDiscoveryObserver.disconnect();
      subtitleVideos.forEach((state, video) => {
        state.tracks.forEach(({ track, listener }) => track.removeEventListener('cuechange', listener));
        video.textTracks?.removeEventListener('addtrack', state.trackListListener);
      });
      subtitleVideos.clear();
      subtitleCache.clear();
      closeSubtitlePanel();
      subtitleEl.style.display = 'none';
      subtitleEl.textContent = '';
      if (!silent) showPageStatus('视频字幕翻译已关闭', '关闭');
      return;
    }
    subtitleDiscoveryObserver.observe(document.documentElement, { childList: true, subtree: true });
    discoverSubtitleVideos();
    startSubtitlePrefetchPolling();
    if (!silent) {
      if (!subtitleVideos.size) showPageStatus('视频字幕翻译已开启；请启用视频字幕轨道', '关闭');
      else showPageStatus('视频字幕翻译已开启', '关闭');
      setTimeout(() => {
        if (pagePanel && !pageJob && !pageChanges.length) pagePanel.hidden = true;
      }, 2500);
    }
  }

  function toggleSubtitleTranslation() {
    setSubtitleTranslation(!subtitleEnabled);
  }

  function discoverSubtitleVideos() {
    if (!subtitleEnabled) return;
    document.querySelectorAll('video').forEach((video) => {
      const existingState = subtitleVideos.get(video);
      if (existingState) {
        existingState.attachTracks();
        return;
      }
      const state = { tracks: new Map(), requestId: 0, prefetchPending: new Set(), id: Math.random().toString(36).slice(2) };
      subtitleVideos.set(video, state);
      const attachTracks = () => {
        for (const track of video.textTracks || []) {
          if (state.tracks.has(track)) continue;
          const listener = () => {
            translateActiveSubtitle(video, track, state);
            prefetchFollowingSubtitles(video, track, state);
          };
          state.tracks.set(track, { track, listener });
          track.addEventListener('cuechange', listener);
          listener();
        }
      };
      state.attachTracks = attachTracks;
      state.trackListListener = attachTracks;
      video.textTracks?.addEventListener('addtrack', attachTracks);
      attachTracks();
    });
  }

  async function translateActiveSubtitle(video, track, state) {
    if (!subtitleEnabled || track.mode === 'disabled' || !isActiveSubtitleVideo(video)) return;
    const text = Array.from(track.activeCues || [], normalizeCueText)
      .filter(Boolean).join(' ');
    if (!text) {
      if (subtitleVideos.get(video) === state) {
        state.requestId++;
        if (subtitleEl.dataset.videoId === state.id) {
          subtitleEl.style.display = 'none';
          subtitleEl.textContent = '';
        }
      }
      return;
    }
    const requestId = ++state.requestId;
    const cacheKey = subtitleCacheKey(track, text);
    if (subtitleCache.has(cacheKey)) {
      renderSubtitle(video, subtitleCache.get(cacheKey));
      return;
    }
    renderSubtitle(video, '字幕翻译中…');
    try {
      const result = await chrome.runtime.sendMessage({ type: 'translate', text });
      if (!subtitleEnabled || subtitleVideos.get(video) !== state || state.requestId !== requestId) return;
      if (!result?.ok) throw new Error(result?.error || '未知错误');
      subtitleCache.set(cacheKey, result.text);
      renderSubtitle(video, result.text);
    } catch (error) {
      if (!subtitleEnabled || subtitleVideos.get(video) !== state || state.requestId !== requestId) return;
      renderSubtitle(video, `字幕翻译失败：${error?.message || String(error)}`);
    }
  }

  function prefetchFollowingSubtitles(video, track, state) {
    if (!subtitleEnabled || !subtitlePrefetch.batch || track.mode === 'disabled' || !isActiveSubtitleVideo(video)) return;
    const cues = track.cues;
    if (!cues || !cues.length) return;
    const list = Array.from(cues);
    const active = Array.from(track.activeCues || []);
    const now = Number(video.currentTime) || 0;
    const isActiveNow = (cue) => (Number(cue.startTime) || 0) <= now && now < (Number(cue.endTime) || 0);
    let startIndex;
    if (active.length) {
      // 对象身份或时间区间双重匹配，避免某些站点 activeCues 与 cues 不是同一批对象。
      const activeIndices = list.reduce((indices, cue, index) => {
        if (active.includes(cue) || isActiveNow(cue)) indices.push(index);
        return indices;
      }, []);
      if (!activeIndices.length) return;
      startIndex = Math.max(...activeIndices) + 1;
    } else {
      startIndex = list.findIndex((cue) => (Number(cue.startTime) || 0) >= now - 0.05);
      if (startIndex < 0) return;
    }
    // 低水位：剩余未缓存/在飞的句数够用就不发新请求，避免每句都调用 API。
    let remaining = 0;
    for (let i = startIndex; i < list.length && remaining < subtitlePrefetch.low; i++) {
      const text = subtitleGroupTextAt(list, i);
      if (!text) continue;
      const key = subtitleCacheKey(track, text);
      if (subtitleCache.has(key) || state.prefetchPending.has(key)) remaining++;
      else break;
    }
    if (remaining >= subtitlePrefetch.low) return;

    const batch = [];
    let chars = 2;
    for (let i = startIndex; i < list.length && batch.length < subtitlePrefetch.batch; i++) {
      const text = subtitleGroupTextAt(list, i);
      if (!text) continue;
      const key = subtitleCacheKey(track, text);
      if (subtitleCache.has(key) || state.prefetchPending.has(key)) continue;
      const size = JSON.stringify(text).length + 1;
      if (chars + size > SUBTITLE_PREFETCH_CHARS) break;
      chars += size;
      state.prefetchPending.add(key);
      batch.push({ key, text });
    }
    if (!batch.length) return;

    let pending;
    try {
      pending = chrome.runtime.sendMessage({
        type: 'translatePageBatch',
        texts: batch.map((item) => item.text),
      });
    } catch {
      batch.forEach((item) => state.prefetchPending.delete(item.key));
      return;
    }
    Promise.resolve(pending)
      .then((result) => {
        if (!subtitleEnabled || subtitleVideos.get(video) !== state) return;
        if (!result?.ok || !Array.isArray(result.texts) || result.texts.length !== batch.length) {
          console.warn('[字幕预取] 批量翻译失败：', result?.error || '返回数量不匹配');
          return;
        }
        batch.forEach((item, index) => {
          const translated = String(result.texts[index] || '').trim();
          if (translated) subtitleCache.set(item.key, translated);
        });
        refreshPanelTranslations();
      })
      .catch(() => {})
      .finally(() => {
        batch.forEach((item) => state.prefetchPending.delete(item.key));
      });
  }

  function renderSubtitle(video, text) {
    if (!subtitleEl || !video.isConnected) return;
    const rect = video.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      subtitleEl.style.display = 'none';
      return;
    }
    subtitleEl.dataset.videoId = subtitleVideos.get(video)?.id || '';
    subtitleEl.textContent = text;
    subtitleEl.style.left = `${Math.max(8, rect.left + rect.width / 2)}px`;
    // 译文上移，与画面底部的原文字幕错开；同时不超出视频宽度，避免盖住右侧面板。
    subtitleEl.style.top = `${Math.max(8, rect.top + 8, rect.bottom - 150)}px`;
    subtitleEl.style.maxWidth = `${Math.max(240, Math.min(window.innerWidth * 0.85, 1000, rect.width - 24))}px`;
    subtitleEl.style.transform = 'translateX(-50%)';
    subtitleEl.style.display = 'block';
  }

  function subtitleGroupsForTrack(track) {
    const cues = track.cues;
    if (!cues || !cues.length) return [];
    const list = Array.from(cues);
    const groups = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const startTime = Number(list[i].startTime) || 0;
      if (seen.has(startTime)) continue;
      seen.add(startTime);
      const text = subtitleGroupTextAt(list, i);
      if (!text) continue;
      const endTime = list.reduce((max, cue) => {
        const s = Number(cue.startTime) || 0;
        return s <= startTime && startTime < (Number(cue.endTime) || 0) ? Math.max(max, Number(cue.endTime) || 0) : max;
      }, startTime);
      groups.push({ startTime, endTime, text });
    }
    return groups;
  }

  function formatSubtitleTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  function saveSubtitlePanelGeometry() {
    if (!subtitlePanel || subtitlePanel.hidden) return;
    const rect = subtitlePanel.getBoundingClientRect();
    subtitlePanelGeometry = {
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    try {
      chrome.storage.local.set({ subtitlePanelGeometry }, () => void chrome.runtime.lastError);
    } catch {}
  }

  function applySubtitlePanelGeometry(geometry) {
    if (!subtitlePanel) return;
    const maxWidth = Math.max(160, window.innerWidth - 16);
    const maxHeight = Math.max(120, window.innerHeight - 16);
    const width = clampNumber(geometry.width, Math.min(240, maxWidth), maxWidth);
    const height = clampNumber(geometry.height, Math.min(160, maxHeight), maxHeight);
    subtitlePanel.style.width = `${Math.round(width)}px`;
    subtitlePanel.style.height = `${Math.round(height)}px`;
    subtitlePanel.style.left = `${Math.round(clampNumber(geometry.left, 8, Math.max(8, window.innerWidth - width - 8)))}px`;
    subtitlePanel.style.top = `${Math.round(clampNumber(geometry.top, 8, Math.max(8, window.innerHeight - height - 8)))}px`;
  }

  function clampSubtitlePanelToViewport() {
    if (!subtitlePanel || subtitlePanel.hidden) return;
    const rect = subtitlePanel.getBoundingClientRect();
    const base = subtitlePanelGeometry || { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    const maxWidth = Math.max(160, window.innerWidth - 16);
    const maxHeight = Math.max(120, window.innerHeight - 16);
    const width = Math.min(base.width, maxWidth);
    const height = Math.min(base.height, maxHeight);
    subtitlePanel.style.width = `${Math.round(width)}px`;
    subtitlePanel.style.height = `${Math.round(height)}px`;
    subtitlePanel.style.left = `${Math.round(clampNumber(base.left, 8, Math.max(8, window.innerWidth - width - 8)))}px`;
    subtitlePanel.style.top = `${Math.round(clampNumber(base.top, 8, Math.max(8, window.innerHeight - height - 8)))}px`;
  }

  function startSubtitlePanelDrag(event) {
    if (event.button !== 0 || !subtitlePanel || subtitlePanel.hidden || event.target.closest('.sp-close')) return;
    const rect = subtitlePanel.getBoundingClientRect();
    subtitlePanelDrag = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
    subtitlePanelUserAdjusted = true;
    try { subtitlePanelHeader.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
  }

  function moveSubtitlePanel(event) {
    if (!subtitlePanelDrag || event.pointerId !== subtitlePanelDrag.pointerId) return;
    const width = subtitlePanel.offsetWidth;
    const height = subtitlePanel.offsetHeight;
    const left = clampNumber(event.clientX - subtitlePanelDrag.offsetX, 8, Math.max(8, window.innerWidth - width - 8));
    const top = clampNumber(event.clientY - subtitlePanelDrag.offsetY, 8, Math.max(8, window.innerHeight - height - 8));
    subtitlePanel.style.left = `${Math.round(left)}px`;
    subtitlePanel.style.top = `${Math.round(top)}px`;
    event.preventDefault();
  }

  function endSubtitlePanelDrag(event) {
    if (!subtitlePanelDrag || event.pointerId !== subtitlePanelDrag.pointerId) return;
    try { subtitlePanelHeader.releasePointerCapture(event.pointerId); } catch {}
    subtitlePanelDrag = null;
    saveSubtitlePanelGeometry();
  }

  function startSubtitlePanelResize(event) {
    if (event.button !== 0 || !subtitlePanel || subtitlePanel.hidden) return;
    const rect = subtitlePanel.getBoundingClientRect();
    subtitlePanelResize = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      width: rect.width,
      height: rect.height,
    };
    subtitlePanelUserAdjusted = true;
    try { subtitlePanelGrip.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
    event.stopPropagation();
  }

  function resizeSubtitlePanel(event) {
    if (!subtitlePanelResize || event.pointerId !== subtitlePanelResize.pointerId) return;
    const rect = subtitlePanel.getBoundingClientRect();
    const minWidth = Math.min(240, Math.max(160, window.innerWidth - 16));
    const minHeight = Math.min(160, Math.max(120, window.innerHeight - 16));
    const maxWidth = Math.max(minWidth, window.innerWidth - rect.left - 8);
    const maxHeight = Math.max(minHeight, window.innerHeight - rect.top - 8);
    const width = clampNumber(subtitlePanelResize.width + event.clientX - subtitlePanelResize.startX, minWidth, maxWidth);
    const height = clampNumber(subtitlePanelResize.height + event.clientY - subtitlePanelResize.startY, minHeight, maxHeight);
    subtitlePanel.style.width = `${Math.round(width)}px`;
    subtitlePanel.style.height = `${Math.round(height)}px`;
    event.preventDefault();
  }

  function endSubtitlePanelResize(event) {
    if (!subtitlePanelResize || event.pointerId !== subtitlePanelResize.pointerId) return;
    try { subtitlePanelGrip.releasePointerCapture(event.pointerId); } catch {}
    subtitlePanelResize = null;
    saveSubtitlePanelGeometry();
  }

  function positionSubtitlePanel() {
    if (!subtitlePanel || subtitlePanel.hidden || !subtitlePanelBinding) return;
    if (subtitlePanelGeometry || subtitlePanelUserAdjusted) {
      clampSubtitlePanelToViewport();
      return;
    }
    const { video } = subtitlePanelBinding;
    if (!video.isConnected) return;
    const rect = video.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const width = subtitlePanel.offsetWidth || 320;
    let left = rect.right + 12;
    if (left + width > window.innerWidth - 8) left = rect.left - width - 12;
    if (left < 8) left = Math.max(8, window.innerWidth - width - 8);
    const top = Math.max(8, Math.min(rect.top, window.innerHeight - 80));
    subtitlePanel.style.left = `${Math.round(left)}px`;
    subtitlePanel.style.top = `${Math.round(top)}px`;
    subtitlePanel.style.height = `${Math.round(Math.max(120, Math.min(window.innerHeight - top - 16, rect.height)))}px`;
  }

  function closeSubtitlePanel() {
    if (!subtitlePanel || subtitlePanel.hidden) return;
    const binding = subtitlePanelBinding;
    if (binding?.timeListener) binding.video.removeEventListener('timeupdate', binding.timeListener);
    subtitlePanel.hidden = true;
    subtitlePanelBinding = null;
    subtitlePanelPending.clear();
    if (subtitlePanelList) subtitlePanelList.textContent = '';
  }

  function renderSubtitlePanelRows() {
    if (!subtitlePanelBinding || !subtitlePanelList) return;
    const { track, groups } = subtitlePanelBinding;
    subtitlePanelList.textContent = '';
    groups.forEach((group, index) => {
      const row = document.createElement('div');
      row.className = 'sp-row';
      row.dataset.index = String(index);
      const time = document.createElement('span');
      time.className = 'tm';
      time.textContent = formatSubtitleTime(group.startTime);
      row.append(time);
      const original = document.createElement('span');
      original.className = 'orig';
      original.textContent = group.text;
      row.append(original);
      const translated = document.createElement('span');
      const cached = subtitleCache.get(subtitleCacheKey(track, group.text));
      translated.className = cached ? 'tran' : 'tran pending';
      translated.textContent = cached || '未翻译';
      row.append(translated);
      subtitlePanelList.append(row);
    });
    subtitlePanelBinding.lastActive = -1;
    updateSubtitlePanelHighlight();
  }

  function refreshPanelTranslations() {
    if (!subtitlePanelBinding || !subtitlePanelList) return;
    const { track, groups } = subtitlePanelBinding;
    const rows = subtitlePanelList.children;
    groups.forEach((group, index) => {
      const cached = subtitleCache.get(subtitleCacheKey(track, group.text));
      if (!cached) return;
      const cell = rows[index]?.querySelector('.tran');
      if (!cell || (!cell.classList.contains('pending') && cell.textContent === cached)) return;
      cell.classList.remove('pending');
      cell.textContent = cached;
    });
  }

  function updateSubtitlePanelHighlight() {
    if (!subtitlePanelBinding || !subtitlePanelList) return;
    const { video, groups } = subtitlePanelBinding;
    const now = Number(video.currentTime) || 0;
    let active = -1;
    for (let i = 0; i < groups.length; i++) {
      if (groups[i].startTime <= now && now < groups[i].endTime) {
        active = i;
        break;
      }
    }
    if (active === subtitlePanelBinding.lastActive) return;
    subtitlePanelBinding.lastActive = active;
    const rows = subtitlePanelList.children;
    for (let i = 0; i < rows.length; i++) rows[i].classList.toggle('active', i === active);
    if (active >= 0) {
      const row = rows[active];
      if (row) subtitlePanelList.scrollTop = Math.max(0, row.offsetTop - subtitlePanelList.clientHeight / 2);
    }
  }

  function translateMissingPanelRows() {
    if (!subtitlePanelBinding) return;
    const { track, state, groups } = subtitlePanelBinding;
    const missing = [];
    let chars = 2;
    for (let i = 0; i < groups.length; i++) {
      const key = subtitleCacheKey(track, groups[i].text);
      if (subtitleCache.has(key) || subtitlePanelPending.has(key) || state.prefetchPending.has(key)) continue;
      const size = JSON.stringify(groups[i].text).length + 1;
      if (missing.length >= 24 || chars + size > SUBTITLE_PREFETCH_CHARS) break;
      chars += size;
      subtitlePanelPending.add(key);
      missing.push({ key, text: groups[i].text });
    }
    if (!missing.length) return;
    let pending;
    try {
      pending = chrome.runtime.sendMessage({ type: 'translatePageBatch', texts: missing.map((item) => item.text) });
    } catch {
      missing.forEach((item) => subtitlePanelPending.delete(item.key));
      return;
    }
    Promise.resolve(pending)
      .then((result) => {
        if (!result?.ok || !Array.isArray(result.texts) || result.texts.length !== missing.length) return;
        missing.forEach((item, index) => {
          const translated = String(result.texts[index] || '').trim();
          if (translated) subtitleCache.set(item.key, translated);
        });
        refreshPanelTranslations();
      })
      .catch(() => {})
      .finally(() => missing.forEach((item) => subtitlePanelPending.delete(item.key)));
  }

  function openSubtitlePanel() {
    ensureUI();
    if (!subtitleEnabled) setSubtitleTranslation(true, true);
    let chosen = null;
    for (const [video, state] of subtitleVideos) {
      if (!video.isConnected) continue;
      const rect = video.getBoundingClientRect();
      const visible = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)) *
        Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
      if (!visible) continue;
      const playing = !video.paused && !video.ended;
      if (!chosen || (playing && !chosen.playing) || (playing === chosen.playing && visible > chosen.visible)) {
        chosen = { video, state, playing, visible };
      }
    }
    if (!chosen) {
      if (!pageJob && !pageChanges.length) showPageStatus('没有找到可见的视频', '关闭');
      return false;
    }
    let chosenTrack = null;
    for (const { track } of chosen.state.tracks.values()) {
      if (track.mode === 'disabled') continue;
      const count = track.cues?.length || 0;
      if (!chosenTrack || count > chosenTrack.count) chosenTrack = { track, count };
    }
    if (!chosenTrack) {
      if (!pageJob && !pageChanges.length) showPageStatus('没有找到已启用的字幕轨道', '关闭');
      return false;
    }
    const groups = subtitleGroupsForTrack(chosenTrack.track);
    if (!groups.length) {
      if (!pageJob && !pageChanges.length) showPageStatus('字幕轨道还没有加载内容', '关闭');
      return false;
    }
    closeSubtitlePanel();
    const timeListener = () => updateSubtitlePanelHighlight();
    chosen.video.addEventListener('timeupdate', timeListener);
    subtitlePanelBinding = {
      video: chosen.video,
      track: chosenTrack.track,
      state: chosen.state,
      groups,
      timeListener,
      lastActive: -1,
    };
    renderSubtitlePanelRows();
    subtitlePanel.hidden = false;
    if (subtitlePanelGeometry) applySubtitlePanelGeometry(subtitlePanelGeometry);
    positionSubtitlePanel();
    translateMissingPanelRows();
    return true;
  }

  function syncFullscreenHost() {
    if (!hostEl) return;
    const target = document.fullscreenElement || document.documentElement;
    if (hostEl.parentNode !== target) target.appendChild(hostEl);
    positionSubtitlePanel();
  }

  document.addEventListener('fullscreenchange', syncFullscreenHost);
  document.addEventListener('contextmenu', notifyVideoSubtitleState, true);
  const subtitleDiscoveryObserver = new MutationObserver(discoverSubtitleVideos);
  window.addEventListener('scroll', () => {
    positionSubtitlePanel();
    if (!subtitleEnabled || !subtitleEl || subtitleEl.style.display === 'none') return;
    const activeVideo = [...subtitleVideos.entries()].find(([video, state]) => video.isConnected && state.id === subtitleEl.dataset.videoId)?.[0];
    if (activeVideo) renderSubtitle(activeVideo, subtitleEl.textContent);
  }, { passive: true });
  window.addEventListener('resize', () => {
    positionSubtitlePanel();
    if (!subtitleEnabled || !subtitleEl || subtitleEl.style.display === 'none') return;
    const activeVideo = [...subtitleVideos.entries()].find(([video, state]) => video.isConnected && state.id === subtitleEl.dataset.videoId)?.[0];
    if (activeVideo) renderSubtitle(activeVideo, subtitleEl.textContent);
  });

  function showPageStatus(message, button, canConfirm = false, canSwitchMode = false) {
    ensureUI();
    pageMessage.textContent = message;
    pageButton.textContent = button;
    pageConfirmButton.hidden = !canConfirm;
    pageModes.hidden = !canSwitchMode;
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

  async function confirmPageTranslation(job, scopeEntries, isScroll) {
    const batches = [...pageBatches(scopeEntries)];
    const chars = scopeEntries.reduce((total, { text }) => total + text.length, 0);
    let message;
    if (isScroll) {
      const [low, high] = estimatePageTokens(scopeEntries, batches.length);
      message = `先翻译当前视口及下方约 ${pagePrefetchScreens} 屏：约 ${chars.toLocaleString()} 字符 / ${scopeEntries.length} 段，预计 ${batches.length} 批。\n` +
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
      showPageStatus(message, '取消', true, true);
      setPageMode(pageMode);
    });
    job.confirm = null;
    return confirmed;
  }

  function showPageFailure(job, err, partial = false) {
    const message = err?.message || String(err);
    const status = message.includes('Extension context invalidated') ? '扩展已更新，请刷新页面后重试' :
      `${partial ? '部分翻译失败' : '网页翻译失败'}：${message}`;
    const suffix = pageChanges.length ? '（已翻内容已保留）' : '';
    showPageStatus(`${status} · ${formatPageUsage(job)}${suffix}`, pageChanges.length ? '恢复原文' : '关闭', false, true);
  }

  function setPageMode(mode) {
    if (!['original', 'translated', 'bilingual'].includes(mode)) return;
    pageMode = mode;
    for (const change of pageChanges) renderPageChange(change, mode);
    for (const button of pageModes?.querySelectorAll('button[data-mode]') || []) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === pageMode));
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
    output.textContent = translation;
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

  function isPageEntryCurrent({ nodes, sourceText }) {
    const parent = nodes[0].parentNode;
    return nodes.every((node, index) => node.isConnected && node.parentNode === parent &&
      (index === 0 || nodes[index - 1].nextSibling === node)) &&
      nodes.map((node) => node.nodeType === Node.COMMENT_NODE ? '' : node.textContent).join('') === sourceText;
  }

  function restorePageText() {
    for (const change of pageChanges) renderPageChange(change, 'original');
    pageChanges = [];
  }

  function stopPageTranslation() {
    const job = pageJob;
    pageJob = null;
    if (job) {
      job.running = false;
      removePageScrollListeners(job);
    }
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
    let entryId = 0;
    const body = document.body;
    if (!body || body.closest(PAGE_SKIP_SELECTOR)) return entries;

    const skipElement = (el) => {
      if (el === hostEl || el.matches(PAGE_SKIP_SELECTOR) || el.isContentEditable) return true;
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
    const paragraphText = (node) => {
      if (node.nodeType === Node.TEXT_NODE) return node.data;
      if (node.nodeType === Node.COMMENT_NODE) return '';
      if (node.nodeName === 'BR') return '\n';
      return Array.from(node.childNodes, paragraphText).join('');
    };
    const addParagraph = (nodes) => {
      const sourceText = nodes.map((node) => node.nodeType === Node.COMMENT_NODE ? '' : node.textContent).join('');
      const original = nodes.map(paragraphText).join('');
      if (!HAS_LETTER.test(original)) return;
      const parts = [];
      const entry = { id: entryId++, nodes, sourceText, original, parts, remaining: 0 };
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
      if (pageUsageJob === job) {
        pageUsageJob = null;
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
      const change = { nodes: entry.nodes, sourceText: entry.sourceText, translation };
      pageChanges.push(change);
      renderPageChange(change, pageMode);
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
    const screens = Math.max(1, Number(pagePrefetchScreens) || 1);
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
    if (!job.running || job.failed || job.finished || pageJob !== job) return;
    showPageStatus(`滚动继续翻译 · 已翻 ${job.done} 段 · ${formatPageUsage(job)}`, '结束翻译', false, true);
  }

  function failScrollJob(job, err) {
    if (job.failed || job.finished) return;
    job.failed = true;
    job.running = false;
    removePageScrollListeners(job);
    if (pageJob === job) pageJob = null;
    showPageFailure(job, err, true);
  }

  function finishScrollJob(job) {
    if (job.failed || job.finished) return;
    job.finished = true;
    job.running = false;
    removePageScrollListeners(job);
    if (pageJob === job) pageJob = null;
    const usage = formatPageUsage(job);
    if (pageChanges.length) {
      showPageStatus(`网页翻译完成 · ${usage}`, '结束翻译', false, true);
    } else {
      showPageStatus(`未替换网页文字：译文相同或页面内容已变化 · ${usage}`, '关闭');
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
        if (!job.running || job.failed || job.finished || pageJob !== job) return;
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
    if (!job.running || job.failed || job.finished || job.inFlight || pageJob !== job) return;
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
    showPageStatus(`网页翻译中… 已翻 ${job.done} 段 · ${formatPageUsage(job)}`, '取消', false, true);
    try {
      const result = await requestPageBatch(job, batch);
      if (!job.running || job.failed || job.finished || pageJob !== job) return;
      if (!result?.ok) {
        failScrollJob(job, result?.error || '未收到译文');
        return;
      }
      applyBatchResult(job, batch, result);
      if (job.done >= job.total) finishScrollJob(job);
    } catch (err) {
      if (!job.running || job.failed || pageJob !== job) return;
      failScrollJob(job, err?.message || String(err));
    } finally {
      job.inFlight--;
      if (job.running && !job.failed && !job.finished && pageJob === job) {
        if (job.done >= job.total) finishScrollJob(job);
        else void pump(job);
      }
    }
  }

  async function runAllPageBatches(job, entries) {
    try {
      for (const batch of pageBatches(entries)) {
        showPageStatus(`网页翻译中… ${Math.floor(job.done * 100 / job.total)}% · ${formatPageUsage(job)}`, '取消', false, true);
        const result = await requestPageBatch(job, batch);
        if (pageJob !== job) return;
        if (!result?.ok) throw new Error(result?.error || '未收到译文');
        applyBatchResult(job, batch, result);
      }
      const usage = formatPageUsage(job);
      if (pageChanges.length) {
        showPageStatus(`网页翻译完成 · ${usage}`, '结束翻译', false, true);
      } else {
        showPageStatus(`未替换网页文字：译文相同或页面内容已变化 · ${usage}`, '关闭');
      }
    } catch (err) {
      if (pageJob === job) showPageFailure(job, err);
    } finally {
      if (pageJob === job) pageJob = null;
    }
  }

  async function translatePage() {
    const job = { tokens: 0, reported: false, missing: false, pending: false, confirm: null, done: 0, total: 0 };
    const fetchMode = pageFetchMode;
    pageJob = job;
    pageUsageJob = null;
    reqId++;
    hide();

    try {
      const entries = collectPageEntries();
      if (!entries.length) {
        showPageStatus('没有找到可翻译的网页文字', '关闭');
        pageJob = null;
        return;
      }
      job.total = entries.length;

      if (fetchMode === 'scroll') {
        const scope = entriesInPrefetchRange(entries);
        if (!scope.length) {
          showPageStatus('当前视口附近没有可翻译的网页文字，请滚动后再试', '关闭');
          pageJob = null;
          return;
        }
        const confirmed = await confirmPageTranslation(job, scope, true);
        if (!confirmed || pageJob !== job) {
          if (pageJob === job) pageJob = null;
          return;
        }
        startScrollPrefetch(job, entries, entriesInPrefetchRange(entries));
        return;
      }

      const confirmed = await confirmPageTranslation(job, entries, false);
      if (!confirmed || pageJob !== job) {
        if (pageJob === job) pageJob = null;
        return;
      }
      await runAllPageBatches(job, entries);
    } catch (err) {
      if (pageJob !== job) return;
      showPageFailure(job, err);
      pageJob = null;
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
