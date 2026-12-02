// 设置页逻辑：读写 chrome.storage.local，并提供一键测试
const DEFAULTS = {
  apiBase: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-flash',
  target: '简体中文',
};

const PRESETS = {
  deepseek: { apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  ollama: { apiBase: 'http://localhost:11434/v1', model: 'translategemma:4b' },
  // openrouter: { apiBase: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat' },
};

const KEYS = ['apiBase', 'apiKey', 'model', 'target'];
const $ = (id) => document.getElementById(id);

function setMsg(text, cls) {
  $('msg').textContent = text;
  $('msg').className = cls || '';
}

chrome.storage.local.get(DEFAULTS).then((cfg) => {
  for (const k of KEYS) $(k).value = cfg[k] ?? '';
});

$('preset').addEventListener('change', (event) => {
  const preset = PRESETS[event.target.value];
  if (!preset) return;
  $('apiBase').value = preset.apiBase;
  $('model').value = preset.model;
});

async function save() {
  const cfg = {};
  for (const k of KEYS) cfg[k] = $(k).value.trim();

  if (cfg.apiBase && !/^https?:\/\//i.test(cfg.apiBase)) {
    setMsg('接口地址要以 http:// 或 https:// 开头', 'err');
    return false;
  }
  if (!cfg.model) {
    setMsg('模型名不能为空', 'err');
    return false;
  }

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
