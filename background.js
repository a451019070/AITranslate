// 后台 service worker：负责调 AI 接口。
// 统一走 OpenAI 兼容的 /chat/completions，换服务商只改设置里的 apiBase + model。
// 所有请求必须在这里发，不能放 content script：content script 的 fetch 受页面 CSP 限制。

const DEFAULTS = {
  apiBase: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-flash',
  target: '简体中文',
};

const TIMEOUT_MS = 30000;
const MAX_CHARS = 4000;

const systemPrompt = (target) => `你是专业翻译引擎。把用户发来的文本翻译成${target}。规则：
1. 只输出译文本身。不要解释、不要加引号、不要加“译文：”之类的前缀、不要复述原文。
2. 保留原文的换行结构、占位符（如 {0}、{/0}、%s、{{name}}）、代码片段、URL、专有名词的原始写法。
3. 原文如果已经是${target}，原样返回。
4. 不要输出任何道歉、说明或额外内容。`;

const pagePrompt = (target, sep) => `你是专业翻译引擎。下面给你多段待翻译的网页文本，各段之间用分隔符 ${sep} 隔开。
请把每一段分别翻译成${target}，然后按原顺序，每段译文之间也用完全相同的分隔符 ${sep} 隔开后输出。

规则：
1. 段数必须与输入完全一致，一段都不能少、不能多、不能合并。
2. 只输出译文本身：不要 JSON、不要编号、不要解释、不要 Markdown 代码块、不要加引号。
3. 每段内部保留原文的换行、占位符标记（形如 {0}、{/0}）、URL 和代码写法，不要改动。
4. 已经是${target}的片段原样返回。`;

const PAGE_MENU_ID = 'toggle-page-translation';
const VIDEO_MENU_ID = 'toggle-video-subtitles';
const PANEL_MENU_ID = 'show-subtitle-transcript';

let activeTabId = null;
let videoSubtitleMenuEnabled = null;

const videoSubtitleMenuTitle = (enabled) => enabled
  ? '关闭本页视频字幕翻译'
  : '开启本页视频字幕翻译';

function applyVideoSubtitleMenuTitle(enabled = videoSubtitleMenuEnabled === true) {
  videoSubtitleMenuEnabled = enabled;
  chrome.contextMenus.update(VIDEO_MENU_ID, { title: videoSubtitleMenuTitle(enabled) },
    () => void chrome.runtime.lastError);
}

async function syncVideoSubtitleMenu(tabId) {
  if (tabId == null) return;
  try {
    const result = await chrome.tabs.sendMessage(tabId, { type: 'getVideoSubtitleState' }, { frameId: 0 });
    if (result?.ok === true) applyVideoSubtitleMenuTitle(result.enabled === true);
  } catch {
    // 浏览器限制页面或尚未加载内容脚本的旧页面：保留上一次标题。
  }
}

function syncActiveTabSubtitleMenu() {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab?.id) return;
    activeTabId = tab.id;
    void syncVideoSubtitleMenu(tab.id);
  });
}

// 每次后台启动时都确保菜单存在：重新加载扩展代码时 onInstalled 不会触发。
function ensureContextMenus() {
  const menus = [
    { id: PAGE_MENU_ID, title: '翻译网页 / 恢复原文', contexts: ['all'], documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'] },
    { id: VIDEO_MENU_ID, title: videoSubtitleMenuTitle(false), contexts: ['all'], documentUrlPatterns: ['http://*/*', 'https://*/*'] },
    { id: PANEL_MENU_ID, title: '查看整集字幕（右侧面板）', contexts: ['all'], documentUrlPatterns: ['http://*/*', 'https://*/*'] },
  ];
  for (const options of menus) {
    chrome.contextMenus.create(options, () => {
      void chrome.runtime.lastError;
      if (options.id === VIDEO_MENU_ID) applyVideoSubtitleMenuTitle();
    });
  }
  syncActiveTabSubtitleMenu();
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => ensureContextMenus());
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  activeTabId = tabId;
  void syncVideoSubtitleMenu(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete' && tabId === activeTabId) void syncVideoSubtitleMenu(tabId);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) syncActiveTabSubtitleMenu();
});

ensureContextMenus();

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const tabId = tab?.id;
  if (![PAGE_MENU_ID, VIDEO_MENU_ID, PANEL_MENU_ID].includes(info.menuItemId) || tabId == null) return;

  let delivered = false;
  try {
    const type = info.menuItemId === PANEL_MENU_ID ? 'showSubtitlePanel'
      : info.menuItemId === VIDEO_MENU_ID ? 'toggleVideoSubtitleTranslation' : 'togglePageTranslation';
    const result = await chrome.tabs.sendMessage(tabId, { type }, { frameId: 0 });
    delivered = result?.ok === true;
    if (info.menuItemId === VIDEO_MENU_ID && delivered) applyVideoSubtitleMenuTitle(result.enabled === true);
  } catch {
    // 浏览器限制的页面或扩展重载前打开的页面可能没有内容脚本。
  }

  await Promise.allSettled([
    chrome.action.setBadgeText({ tabId, text: delivered ? '' : '!' }),
    chrome.action.setTitle({ tabId, title: delivered ? '划词翻译 · 设置' : '此页面无法翻译；如果刚重载扩展，请刷新网页后重试' }),
  ]);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'videoSubtitleStateChanged') {
    if (sender.tab?.id === activeTabId) applyVideoSubtitleMenuTitle(msg.enabled === true);
    return;
  }

  let pending;
  if (msg.type === 'translate') pending = translate(msg.text);
  else if (msg.type === 'translatePageBatch') pending = translatePageBatch(msg.texts);
  else return;

  pending.then(sendResponse).catch((err) => sendResponse({ ok: false, error: toMessage(err) }));
  return true; // 保持通道开启，异步响应
});

async function translate(text) {
  const input = String(text || '').trim();
  if (!input) return { ok: false, error: '没有选中文字' };
  if (input.length > MAX_CHARS) return { ok: false, error: `选中内容太长（${input.length} 字符），上限 ${MAX_CHARS}` };

  return requestTranslation(input, systemPrompt);
}

async function translatePageBatch(texts) {
  const invalid = { ok: false, error: '网页翻译批次无效' };
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > 24 ||
      texts.some((text) => typeof text !== 'string' || !text.trim())) return invalid;

  // 单段直接走普通翻译：分隔符协议对“1 段”有歧义，模型容易自行拆段。
  if (texts.length === 1) {
    const result = await requestTranslation(texts[0], systemPrompt);
    if (!result.ok) return result;
    return { ok: true, texts: [result.text], tokensUsed: result.tokensUsed };
  }

  const sep = makeSeparator();
  const input = texts.join(sep);
  if (input.length > MAX_CHARS) return invalid;

  const result = await requestTranslation(input, (target) => pagePrompt(target, sep));
  if (!result.ok) return result;

  let tokensUsed = result.tokensUsed;
  const first = parsePageTranslations(result.text, texts.length, sep);
  if (first) return { ok: true, texts: first, tokensUsed };

  // 第一次没过，用更明确的提示重试一次（云端也重试一次，失败才报错；重试可能多计一次费）。
  const strictPrompt = (target) => `把下面用 ${sep} 分隔的每一段文本翻译成${target}，其余逐字保持不变。保留 {0}、{/0} 这类成对占位符标记原样。只输出译文，各段之间用完全相同的一个 ${sep} 分隔，段数与顺序必须和输入一致。不要 JSON、不要编号、不要代码块、不要解释、不要引号。已经是${target}的原样返回。`;
  const retry = await requestTranslation(input, strictPrompt);
  if (retry.ok) {
    tokensUsed = (tokensUsed || 0) + (retry.tokensUsed || 0);
    const parts = parsePageTranslations(retry.text, texts.length, sep);
    if (parts) return { ok: true, texts: parts, tokensUsed };
  } else if (retry.error) {
    return { ok: false, error: `网页译文重试失败：${retry.error}`, tokensUsed };
  }

  // 不把无法对应原文的模型输出写回页面；附上原文片段便于定位。
  const preview = String(result.text || '').replace(/\s+/g, ' ').slice(0, 120);
  return { ok: false, error: `模型没有按要求返回网页译文（${texts.length} 段）。模型返回：${preview || '(空)'}`, tokensUsed };
}

function makeSeparator() {
  return `<<<SEP${Math.random().toString(36).slice(2, 8)}>>>`;
}

function parsePageTranslations(raw, expected, sep) {
  if (typeof raw !== 'string' || !raw) return null;
  const candidates = [raw];
  const fenced = raw.match(/```(?:text|plain)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1]);
  for (const text of candidates) {
    const parts = text.split(sep).map((part) => part.trim());
    let start = 0;
    let end = parts.length;
    while (start < end && !parts[start]) start++;
    while (end > start && !parts[end - 1]) end--;
    const cleaned = parts.slice(start, end);
    if (cleaned.length === expected && cleaned.every(Boolean)) return cleaned;
  }
  return null;
}

// 翻译不需要深度思考；只对明确支持关闭的模型传这个参数。
function noThinkingFields(cfg) {
  const base = String(cfg.apiBase || '').toLowerCase();
  const model = String(cfg.model || '').toLowerCase();
  if (/tokenhub[^/]*\.(tencentmaas|tencentcloudmaas)\.(com|cn)/.test(base) &&
      ['hy4-flash', 'hy4', 'hy3'].includes(model)) return { thinking: { type: 'disabled' } };
  if (/api\.deepseek\.com/.test(base) && /^deepseek-(flash|v4-pro)/.test(model)) return { thinking: { type: 'disabled' } };
  if (/(api\.moonshot\.cn|api\.kimi\.com)/.test(base) && model === 'kimi-k2.6') return { thinking: { type: 'disabled' } };
  return {};
}

async function requestTranslation(input, makePrompt) {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  // 本地 Ollama 不需要 API Key，只有远程服务商才强制填写。
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(cfg.apiBase);
  // Kimi 各模型的 temperature 是固定值，显式传参会报错，所以不传。
  const isKimi = /^https?:\/\/(api\.moonshot\.cn|api\.kimi\.com)(:\d+)?(\/|$)/i.test(cfg.apiBase);
  // 翻译用不到深度思考，对支持的模型显式关闭，减少延迟和 token 消耗。
  const noThinking = noThinkingFields(cfg);
  if (!cfg.apiKey && !isLocal) return { ok: false, error: '还没填 API Key，点浏览器右上角的扩展图标进设置页' };

  const url = cfg.apiBase.replace(/\/+$/, '') + '/chat/completions';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res;
  let raw;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model,
        ...noThinking,
        ...(isKimi ? {} : { temperature: 0 }),
        stream: false,
        messages: [
          { role: 'system', content: makePrompt(cfg.target) },
          { role: 'user', content: input },
        ],
      }),
      signal: controller.signal,
    });
    raw = await res.text();
  } catch (err) {
    return { ok: false, error: err && err.name === 'AbortError' ? `请求超时（${TIMEOUT_MS / 1000}s）` : '网络错误：' + toMessage(err) };
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    return { ok: false, error: `HTTP ${res.status}：${raw.slice(0, 300)}` };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: '返回内容不是 JSON：' + raw.slice(0, 300) };
  }

  const tokensUsed = getTokenUsage(data?.usage);
  const out = data?.choices?.[0]?.message?.content;
  if (!out || !String(out).trim()) {
    return { ok: false, error: '模型返回了空内容', tokensUsed };
  }

  return { ok: true, text: String(out).trim(), tokensUsed };
}

function getTokenUsage(usage) {
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
  if (isCount(usage?.total_tokens)) return usage.total_tokens;
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  if (isCount(input) && isCount(output) && isCount(input + output)) return input + output;
  return null;
}

function toMessage(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}
