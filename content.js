// 入口：集中读取配置、分发扩展消息和全局事件。
// 实际功能按职责拆到 content-core/ui/selection/subtitle/page 中。
(() => {
  const app = globalThis.__aitranslate;
  const { state, constants, util } = app;
  const { SUBTITLE_PRESETS } = constants;
  const { normalizePrefetchScreens, normalizeSubtitlePanelGeometry } = util;

  void chrome.storage.local.get({ autoSubtitle: true, subtitlePreset: 'balanced', pageFetchMode: 'scroll', pagePrefetchScreens: '1', selectionButtonMode: true, subtitlePanelGeometry: null }).then((cfg) => {
    state.subtitlePrefetch = SUBTITLE_PRESETS[cfg.subtitlePreset] || SUBTITLE_PRESETS.balanced;
    state.pageFetchMode = cfg.pageFetchMode === 'all' ? 'all' : 'scroll';
    state.pagePrefetchScreens = normalizePrefetchScreens(cfg.pagePrefetchScreens);
    state.selectionButtonMode = cfg.selectionButtonMode !== false;
    state.autoSubtitle = cfg.autoSubtitle !== false;
    state.subtitlePanelGeometry = normalizeSubtitlePanelGeometry(cfg.subtitlePanelGeometry);
    if (state.subtitlePanelGeometry && state.dom.subtitlePanel && !state.dom.subtitlePanel.hidden) {
      app.subtitle.applySubtitlePanelGeometry(state.subtitlePanelGeometry);
    }
    if (state.autoSubtitle) app.subtitle.setSubtitleTranslation(true, true);
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.autoSubtitle) {
      state.autoSubtitle = changes.autoSubtitle.newValue !== false;
      app.subtitle.setSubtitleTranslation(state.autoSubtitle, true);
    }
    if (changes.subtitlePreset) {
      state.subtitlePrefetch = SUBTITLE_PRESETS[changes.subtitlePreset.newValue] || SUBTITLE_PRESETS.balanced;
    }
    if (changes.pageFetchMode) {
      state.pageFetchMode = changes.pageFetchMode.newValue === 'all' ? 'all' : 'scroll';
    }
    if (changes.pagePrefetchScreens) {
      state.pagePrefetchScreens = normalizePrefetchScreens(changes.pagePrefetchScreens.newValue);
    }
    if (changes.selectionButtonMode) {
      state.selectionButtonMode = changes.selectionButtonMode.newValue !== false;
    }
    if (changes.subtitlePanelGeometry) {
      state.subtitlePanelGeometry = normalizeSubtitlePanelGeometry(changes.subtitlePanelGeometry.newValue);
      if (state.subtitlePanelGeometry && state.dom.subtitlePanel && !state.dom.subtitlePanel.hidden) {
        app.subtitle.applySubtitlePanelGeometry(state.subtitlePanelGeometry);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'getVideoSubtitleState') {
      sendResponse({ ok: true, enabled: state.subtitleEnabled });
      return;
    }
    if (msg?.type === 'toggleVideoSubtitleTranslation') {
      app.subtitle.toggleSubtitleTranslation();
      sendResponse({ ok: true, enabled: state.subtitleEnabled });
      return;
    }
    if (msg?.type === 'showSubtitlePanel') {
      const opened = app.subtitle.openSubtitlePanel();
      sendResponse({ ok: opened });
      return;
    }
    if (msg?.type !== 'togglePageTranslation') return;
    if (state.pageJob || state.pageChanges.length) app.page.stopPageTranslation();
    else void app.page.translatePage();
    sendResponse({ ok: true });
  });

  document.addEventListener('fullscreenchange', app.subtitle.syncFullscreenHost);
  document.addEventListener('contextmenu', app.subtitle.notifyVideoSubtitleState, true);
  window.addEventListener('scroll', app.subtitle.repositionOverlays, { passive: true });
  window.addEventListener('resize', app.subtitle.repositionOverlays);
})();
