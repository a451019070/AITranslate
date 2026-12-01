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
2. 保留原文的换行结构、占位符（如 {0}、%s、{{name}}）、代码片段、URL、专有名词的原始写法。
3. 原文如果已经是${target}，原样返回。
4. 不要输出任何道歉、说明或额外内容。`;

// 点击工具栏图标 → 打开设置页
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'translate') {
    translate(msg.text)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: toMessage(err) }));
    return true; // 保持通道开启，异步响应
  }
});

async function translate(text) {
  const input = String(text || '').trim();
  if (!input) return { ok: false, error: '没有选中文字' };
  if (input.length > MAX_CHARS) return { ok: false, error: `选中内容太长（${input.length} 字符），上限 ${MAX_CHARS}` };

  const cfg = await chrome.storage.local.get(DEFAULTS);
  if (!cfg.apiKey) return { ok: false, error: '还没填 API Key，点浏览器右上角的扩展图标进设置页' };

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
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt(cfg.target) },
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

  const out = data?.choices?.[0]?.message?.content;
  if (!out || !String(out).trim()) {
    return { ok: false, error: '模型返回了空内容' };
  }

  return { ok: true, text: String(out).trim() };
}

function toMessage(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}
