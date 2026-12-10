// 视频字幕：发现字幕轨、翻译当前 cue、预取后续内容、整集字幕面板。
(() => {
  const app = globalThis.__aitranslate;
  const { state, constants, util } = app;
  const { SUBTITLE_PREFETCH_CHARS, SUBTITLE_BOTTOM_OFFSET, SUBTITLE_CONTROL_LIFT, SUBTITLE_CONTROLS_IDLE_MS } = constants;
  const { clampNumber } = util;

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
    const activeVideo = [...state.subtitleVideos.entries()].find(([candidate]) => candidate.isConnected);
    return !activeVideo || activeVideo[0] === video;
  }

  function startSubtitlePrefetchPolling() {
    if (state.subtitlePrefetchTimer) return;
    state.subtitlePrefetchTimer = setInterval(() => {
      if (!state.subtitleEnabled) return;
      state.subtitleVideos.forEach((videoState, video) => {
        if (!video.isConnected) return;
        videoState.tracks.forEach(({ track }) => prefetchFollowingSubtitles(video, track, videoState));
      });
    }, 1500);
  }

  function stopSubtitlePrefetchPolling() {
    if (!state.subtitlePrefetchTimer) return;
    clearInterval(state.subtitlePrefetchTimer);
    state.subtitlePrefetchTimer = null;
  }

  function notifyVideoSubtitleState() {
    void chrome.runtime.sendMessage({ type: 'videoSubtitleStateChanged', enabled: state.subtitleEnabled }).catch(() => {});
  }

  function setSubtitleTranslation(enabled, silent = false) {
    if (state.subtitleEnabled === enabled) return;
    state.subtitleEnabled = enabled;
    notifyVideoSubtitleState();
    app.ui.ensureUI();
    if (!state.subtitleEnabled) {
      stopSubtitlePrefetchPolling();
      setNativeSubtitleHidden(false);
      state.subtitleDiscoveryObserver.disconnect();
      state.subtitleVideos.forEach((videoState, video) => {
        videoState.tracks.forEach(({ track, listener }) => track.removeEventListener('cuechange', listener));
        video.textTracks?.removeEventListener('addtrack', videoState.trackListListener);
        detachControlsTracking(video, videoState);
      });
      state.subtitleVideos.clear();
      state.subtitleCache.clear();
      closeSubtitlePanel();
      state.dom.subtitleEl.style.display = 'none';
      if (state.dom.subtitleTranEl) state.dom.subtitleTranEl.textContent = '';
      if (state.dom.subtitleOrigEl) state.dom.subtitleOrigEl.textContent = '';
      if (!silent) app.ui.showPageStatus('视频字幕翻译已关闭', '关闭');
      return;
    }
    setNativeSubtitleHidden(true);
    state.subtitleDiscoveryObserver.observe(document.documentElement, { childList: true, subtree: true });
    discoverSubtitleVideos();
    startSubtitlePrefetchPolling();
    if (!silent) {
      if (!state.subtitleVideos.size) app.ui.showPageStatus('视频字幕翻译已开启；请启用视频字幕轨道', '关闭');
      else app.ui.showPageStatus('视频字幕翻译已开启', '关闭');
      setTimeout(() => {
        if (state.dom.pagePanel && !state.pageJob && !state.pageChanges.length) state.dom.pagePanel.hidden = true;
      }, 2500);
    }
  }

  function toggleSubtitleTranslation() {
    setSubtitleTranslation(!state.subtitleEnabled);
  }

  function discoverSubtitleVideos() {
    if (!state.subtitleEnabled) return;
    document.querySelectorAll('video').forEach((video) => {
      const existingState = state.subtitleVideos.get(video);
      if (existingState) {
        existingState.attachTracks();
        return;
      }
      const videoState = {
        tracks: new Map(),
        requestId: 0,
        prefetchPending: new Set(),
        id: Math.random().toString(36).slice(2),
        controlsVisible: true,
        controlsHideTimer: null,
        controlListeners: null,
        currentOrig: '',
        currentTran: '',
      };
      state.subtitleVideos.set(video, videoState);
      attachControlsTracking(video, videoState);
      const attachTracks = () => {
        for (const track of video.textTracks || []) {
          if (videoState.tracks.has(track)) continue;
          const listener = () => {
            translateActiveSubtitle(video, track, videoState);
            prefetchFollowingSubtitles(video, track, videoState);
          };
          videoState.tracks.set(track, { track, listener });
          track.addEventListener('cuechange', listener);
          listener();
        }
      };
      videoState.attachTracks = attachTracks;
      videoState.trackListListener = attachTracks;
      video.textTracks?.addEventListener('addtrack', attachTracks);
      attachTracks();
    });
  }

  async function translateActiveSubtitle(video, track, videoState) {
    if (!state.subtitleEnabled || track.mode === 'disabled' || !isActiveSubtitleVideo(video)) return;
    const text = Array.from(track.activeCues || [], normalizeCueText)
      .filter(Boolean).join(' ');
    if (!text) {
      if (state.subtitleVideos.get(video) === videoState) {
        videoState.requestId++;
        videoState.currentOrig = '';
        videoState.currentTran = '';
        if (state.dom.subtitleEl.dataset.videoId === videoState.id) {
          state.dom.subtitleEl.style.display = 'none';
          if (state.dom.subtitleTranEl) state.dom.subtitleTranEl.textContent = '';
          if (state.dom.subtitleOrigEl) state.dom.subtitleOrigEl.textContent = '';
        }
      }
      return;
    }
    const requestId = ++videoState.requestId;
    videoState.currentOrig = text;
    const cacheKey = subtitleCacheKey(track, text);
    if (state.subtitleCache.has(cacheKey)) {
      videoState.currentTran = state.subtitleCache.get(cacheKey);
      renderSubtitle(video, text, videoState.currentTran);
      return;
    }
    renderSubtitle(video, text, '字幕翻译中…');
    try {
      const result = await chrome.runtime.sendMessage({ type: 'translate', text });
      if (!state.subtitleEnabled || state.subtitleVideos.get(video) !== videoState || videoState.requestId !== requestId) return;
      if (!result?.ok) throw new Error(result?.error || '未知错误');
      state.subtitleCache.set(cacheKey, result.text);
      videoState.currentTran = result.text;
      renderSubtitle(video, text, result.text);
    } catch (error) {
      if (!state.subtitleEnabled || state.subtitleVideos.get(video) !== videoState || videoState.requestId !== requestId) return;
      videoState.currentTran = `字幕翻译失败：${error?.message || String(error)}`;
      renderSubtitle(video, text, videoState.currentTran);
    }
  }

  function prefetchFollowingSubtitles(video, track, videoState) {
    const prefetch = state.subtitlePrefetch;
    if (!state.subtitleEnabled || !prefetch.batch || track.mode === 'disabled' || !isActiveSubtitleVideo(video)) return;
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
    for (let i = startIndex; i < list.length && remaining < prefetch.low; i++) {
      const text = subtitleGroupTextAt(list, i);
      if (!text) continue;
      const key = subtitleCacheKey(track, text);
      if (state.subtitleCache.has(key) || videoState.prefetchPending.has(key)) remaining++;
      else break;
    }
    if (remaining >= prefetch.low) return;

    const batch = [];
    let chars = 2;
    for (let i = startIndex; i < list.length && batch.length < prefetch.batch; i++) {
      const text = subtitleGroupTextAt(list, i);
      if (!text) continue;
      const key = subtitleCacheKey(track, text);
      if (state.subtitleCache.has(key) || videoState.prefetchPending.has(key)) continue;
      const size = JSON.stringify(text).length + 1;
      if (chars + size > SUBTITLE_PREFETCH_CHARS) break;
      chars += size;
      videoState.prefetchPending.add(key);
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
      batch.forEach((item) => videoState.prefetchPending.delete(item.key));
      return;
    }
    Promise.resolve(pending)
      .then((result) => {
        if (!state.subtitleEnabled || state.subtitleVideos.get(video) !== videoState) return;
        if (!result?.ok || !Array.isArray(result.texts) || result.texts.length !== batch.length) {
          console.warn('[字幕预取] 批量翻译失败：', result?.error || '返回数量不匹配');
          return;
        }
        batch.forEach((item, index) => {
          const translated = String(result.texts[index] || '').trim();
          if (translated) state.subtitleCache.set(item.key, translated);
        });
        refreshPanelTranslations();
      })
      .catch(() => {})
      .finally(() => {
        batch.forEach((item) => videoState.prefetchPending.delete(item.key));
      });
  }

  // 原生 <video controls> 的字幕由浏览器渲染，读不到其位置；据此近似推断控件是否显示，
  // 让译文在进度条出现时同步上移。暂停或鼠标活跃时认为控件显示，播放中静止一段时间后隐藏。
  function attachControlsTracking(video, videoState) {
    if (videoState.controlListeners) return;
    const liftChanged = () => {
      const subtitleEl = state.dom.subtitleEl;
      if (!subtitleEl || subtitleEl.style.display === 'none') return;
      if (subtitleEl.dataset.videoId !== videoState.id || !video.isConnected) return;
      renderSubtitle(video, videoState.currentOrig, videoState.currentTran);
    };
    const scheduleHide = () => {
      if (videoState.controlsHideTimer) clearTimeout(videoState.controlsHideTimer);
      videoState.controlsHideTimer = setTimeout(() => {
        if (video.paused || video.ended) return;
        if (videoState.controlsVisible) {
          videoState.controlsVisible = false;
          liftChanged();
        }
      }, SUBTITLE_CONTROLS_IDLE_MS);
    };
    const showControls = () => {
      if (!videoState.controlsVisible) {
        videoState.controlsVisible = true;
        liftChanged();
      }
      scheduleHide();
    };
    const onPlay = () => { videoState.controlsVisible = true; liftChanged(); scheduleHide(); };
    const onPause = () => {
      if (videoState.controlsHideTimer) { clearTimeout(videoState.controlsHideTimer); videoState.controlsHideTimer = null; }
      if (!videoState.controlsVisible) { videoState.controlsVisible = true; liftChanged(); }
    };
    const onLeave = () => {
      if (video.paused || video.ended) return;
      scheduleHide();
    };
    const listeners = [
      ['play', onPlay],
      ['playing', onPlay],
      ['pause', onPause],
      ['ended', onPause],
      ['pointermove', showControls],
      ['mousemove', showControls],
      ['pointerleave', onLeave],
      ['mouseleave', onLeave],
    ];
    listeners.forEach(([type, fn]) => video.addEventListener(type, fn, { passive: true }));
    videoState.controlListeners = listeners;
    if (!video.paused && !video.ended) scheduleHide();
  }

  function detachControlsTracking(video, videoState) {
    if (videoState.controlsHideTimer) { clearTimeout(videoState.controlsHideTimer); videoState.controlsHideTimer = null; }
    const listeners = videoState.controlListeners;
    if (listeners) {
      listeners.forEach(([type, fn]) => video.removeEventListener(type, fn));
      videoState.controlListeners = null;
    }
  }

  function renderSubtitle(video, orig, tran) {
    const subtitleEl = state.dom.subtitleEl;
    if (!subtitleEl || !video.isConnected) return;
    const rect = video.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      subtitleEl.style.display = 'none';
      return;
    }
    subtitleEl.dataset.videoId = state.subtitleVideos.get(video)?.id || '';
    if (state.dom.subtitleTranEl) state.dom.subtitleTranEl.textContent = tran || '';
    if (state.dom.subtitleOrigEl) state.dom.subtitleOrigEl.textContent = orig || '';
    subtitleEl.style.left = `${Math.max(8, rect.left + rect.width / 2)}px`;
    // 译文在上、原文在下，整体放在视频底部上方；控件（进度条）出现时整体上移。
    const lift = state.subtitleVideos.get(video)?.controlsVisible ? SUBTITLE_CONTROL_LIFT : 0;
    subtitleEl.style.top = `${Math.max(8, rect.top + 8, rect.bottom - SUBTITLE_BOTTOM_OFFSET - lift)}px`;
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
    const subtitlePanel = state.dom.subtitlePanel;
    if (!subtitlePanel || subtitlePanel.hidden) return;
    const rect = subtitlePanel.getBoundingClientRect();
    state.subtitlePanelGeometry = {
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    try {
      chrome.storage.local.set({ subtitlePanelGeometry: state.subtitlePanelGeometry }, () => void chrome.runtime.lastError);
    } catch {}
  }

  function applySubtitlePanelGeometry(geometry) {
    const subtitlePanel = state.dom.subtitlePanel;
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
    const subtitlePanel = state.dom.subtitlePanel;
    if (!subtitlePanel || subtitlePanel.hidden) return;
    const rect = subtitlePanel.getBoundingClientRect();
    const base = state.subtitlePanelGeometry || { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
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
    const subtitlePanel = state.dom.subtitlePanel;
    if (event.button !== 0 || !subtitlePanel || subtitlePanel.hidden || event.target.closest('.sp-close')) return;
    const rect = subtitlePanel.getBoundingClientRect();
    state.subtitlePanelDrag = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
    state.subtitlePanelUserAdjusted = true;
    try { state.dom.subtitlePanelHeader.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
  }

  function moveSubtitlePanel(event) {
    if (!state.subtitlePanelDrag || event.pointerId !== state.subtitlePanelDrag.pointerId) return;
    const subtitlePanel = state.dom.subtitlePanel;
    const width = subtitlePanel.offsetWidth;
    const height = subtitlePanel.offsetHeight;
    const left = clampNumber(event.clientX - state.subtitlePanelDrag.offsetX, 8, Math.max(8, window.innerWidth - width - 8));
    const top = clampNumber(event.clientY - state.subtitlePanelDrag.offsetY, 8, Math.max(8, window.innerHeight - height - 8));
    subtitlePanel.style.left = `${Math.round(left)}px`;
    subtitlePanel.style.top = `${Math.round(top)}px`;
    event.preventDefault();
  }

  function endSubtitlePanelDrag(event) {
    if (!state.subtitlePanelDrag || event.pointerId !== state.subtitlePanelDrag.pointerId) return;
    try { state.dom.subtitlePanelHeader.releasePointerCapture(event.pointerId); } catch {}
    state.subtitlePanelDrag = null;
    saveSubtitlePanelGeometry();
  }

  function startSubtitlePanelResize(event) {
    const subtitlePanel = state.dom.subtitlePanel;
    if (event.button !== 0 || !subtitlePanel || subtitlePanel.hidden) return;
    const rect = subtitlePanel.getBoundingClientRect();
    state.subtitlePanelResize = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      width: rect.width,
      height: rect.height,
    };
    state.subtitlePanelUserAdjusted = true;
    try { state.dom.subtitlePanelGrip.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
    event.stopPropagation();
  }

  function resizeSubtitlePanel(event) {
    if (!state.subtitlePanelResize || event.pointerId !== state.subtitlePanelResize.pointerId) return;
    const subtitlePanel = state.dom.subtitlePanel;
    const rect = subtitlePanel.getBoundingClientRect();
    const minWidth = Math.min(240, Math.max(160, window.innerWidth - 16));
    const minHeight = Math.min(160, Math.max(120, window.innerHeight - 16));
    const maxWidth = Math.max(minWidth, window.innerWidth - rect.left - 8);
    const maxHeight = Math.max(minHeight, window.innerHeight - rect.top - 8);
    const width = clampNumber(state.subtitlePanelResize.width + event.clientX - state.subtitlePanelResize.startX, minWidth, maxWidth);
    const height = clampNumber(state.subtitlePanelResize.height + event.clientY - state.subtitlePanelResize.startY, minHeight, maxHeight);
    subtitlePanel.style.width = `${Math.round(width)}px`;
    subtitlePanel.style.height = `${Math.round(height)}px`;
    event.preventDefault();
  }

  function endSubtitlePanelResize(event) {
    if (!state.subtitlePanelResize || event.pointerId !== state.subtitlePanelResize.pointerId) return;
    try { state.dom.subtitlePanelGrip.releasePointerCapture(event.pointerId); } catch {}
    state.subtitlePanelResize = null;
    saveSubtitlePanelGeometry();
  }

  function positionSubtitlePanel() {
    const subtitlePanel = state.dom.subtitlePanel;
    if (!subtitlePanel || subtitlePanel.hidden || !state.subtitlePanelBinding) return;
    if (state.subtitlePanelGeometry || state.subtitlePanelUserAdjusted) {
      clampSubtitlePanelToViewport();
      return;
    }
    const { video } = state.subtitlePanelBinding;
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
    const subtitlePanel = state.dom.subtitlePanel;
    if (!subtitlePanel || subtitlePanel.hidden) return;
    const binding = state.subtitlePanelBinding;
    if (binding?.timeListener) binding.video.removeEventListener('timeupdate', binding.timeListener);
    subtitlePanel.hidden = true;
    state.subtitlePanelBinding = null;
    state.subtitlePanelPending.clear();
    if (state.dom.subtitlePanelList) state.dom.subtitlePanelList.textContent = '';
  }

  function renderSubtitlePanelRows() {
    if (!state.subtitlePanelBinding || !state.dom.subtitlePanelList) return;
    const { track, groups } = state.subtitlePanelBinding;
    state.dom.subtitlePanelList.textContent = '';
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
      const cached = state.subtitleCache.get(subtitleCacheKey(track, group.text));
      translated.className = cached ? 'tran' : 'tran pending';
      translated.textContent = cached || '未翻译';
      row.append(translated);
      state.dom.subtitlePanelList.append(row);
    });
    state.subtitlePanelBinding.lastActive = -1;
    updateSubtitlePanelHighlight();
  }

  function refreshPanelTranslations() {
    if (!state.subtitlePanelBinding || !state.dom.subtitlePanelList) return;
    const { track, groups } = state.subtitlePanelBinding;
    const rows = state.dom.subtitlePanelList.children;
    groups.forEach((group, index) => {
      const cached = state.subtitleCache.get(subtitleCacheKey(track, group.text));
      if (!cached) return;
      const cell = rows[index]?.querySelector('.tran');
      if (!cell || (!cell.classList.contains('pending') && cell.textContent === cached)) return;
      cell.classList.remove('pending');
      cell.textContent = cached;
    });
  }

  function updateSubtitlePanelHighlight() {
    if (!state.subtitlePanelBinding || !state.dom.subtitlePanelList) return;
    const { video, groups } = state.subtitlePanelBinding;
    const now = Number(video.currentTime) || 0;
    let active = -1;
    for (let i = 0; i < groups.length; i++) {
      if (groups[i].startTime <= now && now < groups[i].endTime) {
        active = i;
        break;
      }
    }
    if (active === state.subtitlePanelBinding.lastActive) return;
    state.subtitlePanelBinding.lastActive = active;
    const rows = state.dom.subtitlePanelList.children;
    for (let i = 0; i < rows.length; i++) rows[i].classList.toggle('active', i === active);
    if (active >= 0) {
      const row = rows[active];
      if (row) state.dom.subtitlePanelList.scrollTop = Math.max(0, row.offsetTop - state.dom.subtitlePanelList.clientHeight / 2);
    }
  }

  function translateMissingPanelRows() {
    if (!state.subtitlePanelBinding) return;
    const { track, state: videoState, groups } = state.subtitlePanelBinding;
    const missing = [];
    let chars = 2;
    for (let i = 0; i < groups.length; i++) {
      const key = subtitleCacheKey(track, groups[i].text);
      if (state.subtitleCache.has(key) || state.subtitlePanelPending.has(key) || videoState.prefetchPending.has(key)) continue;
      const size = JSON.stringify(groups[i].text).length + 1;
      if (missing.length >= 24 || chars + size > SUBTITLE_PREFETCH_CHARS) break;
      chars += size;
      state.subtitlePanelPending.add(key);
      missing.push({ key, text: groups[i].text });
    }
    if (!missing.length) return;
    let pending;
    try {
      pending = chrome.runtime.sendMessage({ type: 'translatePageBatch', texts: missing.map((item) => item.text) });
    } catch {
      missing.forEach((item) => state.subtitlePanelPending.delete(item.key));
      return;
    }
    Promise.resolve(pending)
      .then((result) => {
        if (!result?.ok || !Array.isArray(result.texts) || result.texts.length !== missing.length) return;
        missing.forEach((item, index) => {
          const translated = String(result.texts[index] || '').trim();
          if (translated) state.subtitleCache.set(item.key, translated);
        });
        refreshPanelTranslations();
      })
      .catch(() => {})
      .finally(() => missing.forEach((item) => state.subtitlePanelPending.delete(item.key)));
  }

  function openSubtitlePanel() {
    app.ui.ensureUI();
    if (!state.subtitleEnabled) setSubtitleTranslation(true, true);
    let chosen = null;
    for (const [video, videoState] of state.subtitleVideos) {
      if (!video.isConnected) continue;
      const rect = video.getBoundingClientRect();
      const visible = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)) *
        Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
      if (!visible) continue;
      const playing = !video.paused && !video.ended;
      if (!chosen || (playing && !chosen.playing) || (playing === chosen.playing && visible > chosen.visible)) {
        chosen = { video, state: videoState, playing, visible };
      }
    }
    if (!chosen) {
      if (!state.pageJob && !state.pageChanges.length) app.ui.showPageStatus('没有找到可见的视频', '关闭');
      return false;
    }
    let chosenTrack = null;
    for (const { track } of chosen.state.tracks.values()) {
      if (track.mode === 'disabled') continue;
      const count = track.cues?.length || 0;
      if (!chosenTrack || count > chosenTrack.count) chosenTrack = { track, count };
    }
    if (!chosenTrack) {
      if (!state.pageJob && !state.pageChanges.length) app.ui.showPageStatus('没有找到已启用的字幕轨道', '关闭');
      return false;
    }
    const groups = subtitleGroupsForTrack(chosenTrack.track);
    if (!groups.length) {
      if (!state.pageJob && !state.pageChanges.length) app.ui.showPageStatus('字幕轨道还没有加载内容', '关闭');
      return false;
    }
    closeSubtitlePanel();
    const timeListener = () => updateSubtitlePanelHighlight();
    chosen.video.addEventListener('timeupdate', timeListener);
    state.subtitlePanelBinding = {
      video: chosen.video,
      track: chosenTrack.track,
      state: chosen.state,
      groups,
      timeListener,
      lastActive: -1,
    };
    renderSubtitlePanelRows();
    state.dom.subtitlePanel.hidden = false;
    if (state.subtitlePanelGeometry) applySubtitlePanelGeometry(state.subtitlePanelGeometry);
    positionSubtitlePanel();
    translateMissingPanelRows();
    return true;
  }

  function syncFullscreenHost() {
    if (!state.hostEl) return;
    // 全屏只渲染 fullscreenElement 子树；用 popover 让 hostEl 进 top layer，
    // 覆盖在全屏元素（含原生全屏的 <video>）之上，翻译字幕才能显示。
    const usePopover = state.hostEl.hasAttribute('popover') && typeof state.hostEl.showPopover === 'function';
    if (document.fullscreenElement) {
      if (usePopover) {
        if (!state.hostEl.matches(':popover-open')) {
          try { state.hostEl.showPopover(); } catch {}
        }
      } else if (state.hostEl.parentNode !== document.fullscreenElement) {
        document.fullscreenElement.appendChild(state.hostEl);
      }
    } else {
      if (usePopover && state.hostEl.matches(':popover-open')) {
        try { state.hostEl.hidePopover(); } catch {}
      } else if (!usePopover && state.hostEl.parentNode !== document.documentElement) {
        document.documentElement.appendChild(state.hostEl);
      }
    }
    positionSubtitlePanel();
    repositionOverlays();
  }

  function repositionOverlays() {
    positionSubtitlePanel();
    if (!state.subtitleEnabled || !state.dom.subtitleEl || state.dom.subtitleEl.style.display === 'none') return;
    const active = [...state.subtitleVideos.entries()].find(([video, videoState]) =>
      video.isConnected && videoState.id === state.dom.subtitleEl.dataset.videoId);
    if (active) renderSubtitle(active[0], active[1].currentOrig, active[1].currentTran);
  }

  // 隐藏/恢复浏览器原生字幕。不改 track.mode（保持 showing），避免站点检测到字幕关闭后 disable 字幕轨。
  function setNativeSubtitleHidden(hidden) {
    const style = document.getElementById('aitranslate-subtitle-style');
    if (hidden) {
      if (style) return;
      const el = document.createElement('style');
      el.id = 'aitranslate-subtitle-style';
      el.textContent = 'video::-webkit-media-text-track-display{display:none!important}video::cue{visibility:hidden!important}';
      document.documentElement.appendChild(el);
    } else if (style) {
      style.remove();
    }
  }

  state.subtitleDiscoveryObserver = new MutationObserver(discoverSubtitleVideos);

  app.subtitle = {
    notifyVideoSubtitleState,
    setSubtitleTranslation,
    toggleSubtitleTranslation,
    discoverSubtitleVideos,
    closeSubtitlePanel,
    startSubtitlePanelDrag,
    moveSubtitlePanel,
    endSubtitlePanelDrag,
    startSubtitlePanelResize,
    resizeSubtitlePanel,
    endSubtitlePanelResize,
    translateMissingPanelRows,
    openSubtitlePanel,
    syncFullscreenHost,
    repositionOverlays,
    applySubtitlePanelGeometry,
  };
})();
