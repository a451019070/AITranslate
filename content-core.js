// 共享内核：常量、可变状态和工具函数。
// 由 manifest 中的 content script 按顺序最先注入，其他模块通过 globalThis.__aitranslate 访问。
(() => {
  const constants = {
    MAX_CHARS: 4000,
    PAGE_CHUNK_CHARS: 1500,
    PAGE_BATCH_CHARS: 3000,
    PAGE_BATCH_ITEMS: 12,
    PAGE_CONFIRM_CHARS: 10000,
    PAGE_CONFIRM_BATCHES: 6,
    SUBTITLE_PRESETS: {
      off: { batch: 0, low: 0 },
      fast: { batch: 5, low: 3 },
      balanced: { batch: 10, low: 6 },
      safe: { batch: 12, low: 8 },
    },
    SUBTITLE_PREFETCH_CHARS: 3000,
    // 译文距视频底部的基准距离，越小越靠近原文字幕。
    SUBTITLE_BOTTOM_OFFSET: 90,
    // 原生视频控件（进度条）出现时，浏览器会抬高原生字幕，译文据此额外上移以跟随。
    SUBTITLE_CONTROL_LIFT: 48,
    // 播放中鼠标静止多久后认为控件已隐藏。
    SUBTITLE_CONTROLS_IDLE_MS: 3000,
    PAGE_SKIP_SELECTOR: 'script, style, noscript, template, iframe, svg, math, canvas, pre, textarea, input, select, [hidden], [aria-hidden="true"], [translate="no"], .notranslate',
    PAGE_PRESERVED_SELECTOR: 'a',
    HAS_LETTER: /\p{L}/u,
  };

  const state = {
    hostEl: null,
    dom: {},
    pendingSelection: null,
    selectionButtonMode: true,
    reqId: 0,
    pageMode: 'translated',
    pageFetchMode: 'scroll',
    pagePrefetchScreens: 1,
    pageJob: null,
    pageUsageJob: null,
    pageChanges: [],
    subtitlePanelBinding: null,
    subtitlePanelPending: new Set(),
    subtitlePanelGeometry: null,
    subtitlePanelUserAdjusted: false,
    subtitlePanelDrag: null,
    subtitlePanelResize: null,
    autoSubtitle: true,
    subtitleEnabled: false,
    subtitleVideos: new Map(),
    subtitleCache: new Map(),
    subtitlePrefetch: constants.SUBTITLE_PRESETS.balanced,
    subtitlePrefetchTimer: null,
    subtitleDiscoveryObserver: null,
  };

  const util = {
    normalizePrefetchScreens: (value) => Math.min(3, Math.max(1, Number(value) || 1)),
    clampNumber: (value, min, max) => Math.min(Math.max(value, min), max),
    normalizeSubtitlePanelGeometry(value) {
      if (!value || typeof value !== 'object') return null;
      const geometry = {
        left: Number(value.left),
        top: Number(value.top),
        width: Number(value.width),
        height: Number(value.height),
      };
      return Object.values(geometry).every(Number.isFinite) ? geometry : null;
    },
    inside(event) {
      return !!(state.hostEl && event.composedPath().includes(state.hostEl));
    },
    smallRect(event) {
      return {
        top: event.clientY,
        bottom: event.clientY,
        left: event.clientX,
      };
    },
  };

  globalThis.__aitranslate = { constants, state, util };
})();
