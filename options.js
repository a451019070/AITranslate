// 设置页逻辑：读写 chrome.storage.local，并提供一键测试
const DEFAULTS = {
  apiBase: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-flash',
  target: '简体中文',
  selectionButtonMode: true,
  autoSubtitle: true,
  subtitlePreset: 'balanced',
  pageFetchMode: 'scroll',
  pagePrefetchScreens: '1',
  apiKeys: {},
};

const PRESETS = {
  deepseek: { apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  zhipu: { apiBase: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.7-flash' },
  kimi: { apiBase: 'https://api.moonshot.cn/v1', model: 'kimi-k2.6' },
  hunyuan: { apiBase: 'https://tokenhub.tencentmaas.com/v1', model: 'hy4-flash' },
  ollama: { apiBase: 'http://localhost:11434/v1', model: 'translategemma:4b' },
  // openrouter: { apiBase: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat' },
};

const KEYS = ['apiBase', 'apiKey', 'model', 'target', 'selectionButtonMode', 'autoSubtitle', 'subtitlePreset', 'pageFetchMode', 'pagePrefetchScreens'];
const $ = (id) => document.getElementById(id);

function setMsg(text, cls) {
  $('msg').textContent = text;
  $('msg').className = cls || '';
}

// 每个接口地址各存一个 Key，切预设时按地址取回。
const baseId = (apiBase) => String(apiBase || '').trim().replace(/\/+$/, '').toLowerCase();
// 按已保存的接口地址恢复上次选中的服务商预设。
const presetIdForBase = (apiBase) =>
  Object.keys(PRESETS).find((key) => baseId(PRESETS[key].apiBase) === baseId(apiBase)) || '';
let apiKeys = {};

const ready = chrome.storage.local.get(DEFAULTS).then((cfg) => {
  apiKeys = { ...(cfg.apiKeys || {}) };
  // 兼容旧配置：把原来的单个 Key 归到当前接口名下。
  const id = baseId(cfg.apiBase);
  if (id && cfg.apiKey && apiKeys[id] === undefined) apiKeys[id] = cfg.apiKey;
  for (const k of KEYS) $(k).value = cfg[k] ?? '';
  $('preset').value = presetIdForBase(cfg.apiBase);
  if (id && apiKeys[id] !== undefined) $('apiKey').value = apiKeys[id];
});

$('preset').addEventListener('change', async (event) => {
  const select = event.target;
  const preset = PRESETS[select.value];
  if (!preset) return;
  await ready;

  const oldId = baseId($('apiBase').value);
  if (oldId) apiKeys[oldId] = $('apiKey').value.trim();

  $('apiBase').value = preset.apiBase;
  $('model').value = preset.model;
  $('apiKey').value = apiKeys[baseId(preset.apiBase)] ?? '';

  if (await save()) {
    const name = select.options[select.selectedIndex]?.textContent || '预设';
    setMsg(`已切换到 ${name} ✓`, 'ok');
  }
});

async function save() {
  await ready;
  const cfg = {};
  for (const k of KEYS) cfg[k] = $(k).value.trim();
  cfg.selectionButtonMode = String(cfg.selectionButtonMode) === 'true';
  cfg.autoSubtitle = String(cfg.autoSubtitle) === 'true';

  if (cfg.apiBase && !/^https?:\/\//i.test(cfg.apiBase)) {
    setMsg('接口地址要以 http:// 或 https:// 开头', 'err');
    return false;
  }
  if (!cfg.model) {
    setMsg('模型名不能为空', 'err');
    return false;
  }

  const id = baseId(cfg.apiBase);
  if (id) apiKeys = { ...apiKeys, [id]: cfg.apiKey };
  cfg.apiKeys = apiKeys;

  await chrome.storage.local.set(cfg);
  setMsg('已保存 ✓', 'ok');
  return true;
}

$('save').addEventListener('click', save);

$('test').addEventListener('click', async () => {
  const out = $('out');
  if (!(await save())) return;

  out.style.display = 'none';
  setMsg('测试中…');

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'translate',
      text: 'Hello, world. This is a quick test of the translation extension.',
    });
    if (res && res.ok) {
      setMsg('成功 ✓', 'ok');
      out.textContent = res.text;
    } else {
      setMsg('失败', 'err');
      out.textContent = (res && res.error) || '未知错误';
    }
  } catch (err) {
    setMsg('失败', 'err');
    out.textContent = (err && err.message) || String(err);
  }
  out.style.display = 'block';
});
