// SPDX-License-Identifier: AGPL-3.0-only
// 各 AI 平台的联网问答接口。统一返回 { text, sources:[{i,site,title,url,cited}], usage }
const T = 180000;

async function postJSON(url, key, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(T),
  });
  const txt = await r.text();
  let d;
  try { d = JSON.parse(txt); } catch { throw Object.assign(new Error(`HTTP ${r.status}：返回的不是 JSON`), { status: r.status }); }
  return { ok: r.ok, status: r.status, d };
}

// 千问：阿里云百炼原生接口，开联网 + 返回信源 + 正文标注引用编号
async function qwen({ key, model, q, search = true }) {
  const { ok, status, d } = await postJSON(
    'https://dashscope.aliyuncs.com/api/v1/services/aigc/text-generation/generation', key, {
      model: model || 'qwen-plus',
      input: { messages: [{ role: 'user', content: q }] },
      parameters: search ? {
        result_format: 'message',
        enable_search: true,
        search_options: { forced_search: true, enable_source: true, enable_citation: true, citation_format: '[ref_<number>]' },
      } : { result_format: 'message' },
    });
  if (!ok || d.code) {
    if (d.code === 'Arrearage') throw new Error('Arrearage：百炼账户欠费或免费额度用完，去阿里云充值后再跑');
    throw new Error(`${d.code || status}：${d.message || '请求失败'}`);
  }
  const text = d.output?.choices?.[0]?.message?.content || '';
  const cited = new Set([...text.matchAll(/\[ref_(\d+)\]/g)].map((m) => +m[1]));
  const sources = (d.output?.search_info?.search_results || []).map((s) => ({
    i: s.index, site: s.site_name, title: s.title, url: s.url, cited: cited.has(s.index),
  }));
  return { text: text.replace(/\[ref_\d+\]/g, ''), sources, usage: d.usage };
}

// 豆包：火山方舟 Responses 接口 + web_search 工具（需要先在火山控制台开通「联网内容插件」）
async function doubao({ key, model, q, search = true }) {
  const { ok, status, d } = await postJSON('https://ark.cn-beijing.volces.com/api/v3/responses', key, {
    model: model || 'doubao-seed-2-1-lite-260915',
    input: q,
    ...(search ? { tools: [{ type: 'web_search' }] } : {}),
    thinking: { type: 'disabled' },
  });
  if (!ok || d.error) {
    const c = d.error?.code || status;
    if (c === 'ToolNotOpen') throw new Error('ToolNotOpen：火山账号还没开通联网搜索（联网内容插件）');
    throw new Error(`${c}：${d.error?.message || '请求失败'}`);
  }
  let text = '';
  const sources = [];
  for (const o of d.output || []) {
    if (o.type !== 'message') continue;
    for (const c of o.content || []) {
      text += c.text || '';
      for (const a of c.annotations || []) {
        if (!a.url || sources.some((s) => s.url === a.url)) continue;
        const m = (a.title || '').match(/\s[-–—|_]\s*([^-–—|_]{2,20})\s*$/);
        sources.push({ i: sources.length + 1, site: a.site_name || (m ? m[1].trim() : ''), title: a.title || '', url: a.url, cited: true });
      }
    }
  }
  return { text, sources, usage: d.usage };
}

// 旧版 deepseek.key 属于火山方舟，即使没有保存模型名也不能拿它请求 DeepSeek。
export const DEEPSEEK_KEY_REQUIRED = '请在第 1 步填写 DeepSeek 官方 API Key，不能沿用火山方舟 Key。';
const deepseekError = (message, retryable = false) => Object.assign(new Error('DeepSeek ' + message), { retryable });

// Chat Completions 非流式响应。引用只认 annotations，搜索结果和打开的页面仅提供候选及展示信息。
function deepseekSources(message) {
  const list = (v) => Array.isArray(v) ? v : [];
  const str = (v) => typeof v === 'string' ? v.trim() : '';
  const urls = new Map();
  function add(item, cited) {
    const url = str(item?.url);
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return;
    const s = urls.get(url) || { i: urls.size + 1, site: '', title: '', url, cited: false };
    s.cited ||= cited;
    s.site ||= str(item.site_name);
    if (!s.title || s.title === url) s.title = str(item.title) || s.title;
    urls.set(url, s);
  }
  for (const a of list(message.annotations)) {
    if (a?.type === 'url_citation') add(a.url_citation, true);
  }
  let searched = false, failed = false;
  for (const step of list(message.server_tool_calls)) for (const call of list(step?.calls)) {
    if (call?.type === 'deepseek_read_url' && call.status === 'completed' && urls.has(str(call.page?.url))) {
      add(call.page, false); // 只补充已有引用的标题，阅读链接不能证明发起过搜索
    }
    if (call?.type !== 'deepseek_web_search') continue;
    if (call.status === 'failed' || call.error) { failed = true; continue; }
    if (call.status !== 'completed') continue;
    if (call.action?.type === 'search' || (!call.action?.type && list(call.sources).length)) {
      searched = true;
      for (const source of list(call.sources)) add(source, false);
    } else if (call.action?.type === 'open_page' || call.action?.type === 'find_in_page') {
      add(call.page, false);
    }
  }
  if (failed && !searched) throw deepseekError('联网搜索失败，请稍后重试');
  return { sources: [...urls.values()], searched, searchWarning: failed ? '部分联网工具调用失败' : undefined };
}

async function deepseek({ key, q, search = true }) {
  const { ok, status, d } = await postJSON('https://api.deepseek.com/chat/completions', key, {
    model: PROVIDERS.deepseek.defaultModel,
    messages: [{ role: 'user', content: q }],
    thinking: { type: 'disabled' },
    ...(search ? { tools: [{ type: 'deepseek_web_search' }] } : {}),
  }).catch((e) => {
    if (e.status) return { ok: false, status: e.status };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw deepseekError('请求超时，请稍后重试', true);
    throw deepseekError('网络请求失败，请检查网络后重试', true);
  });
  // 不把上游错误原文写入配置或跑数记录，避免返回的鉴权信息泄露。
  if (!ok) {
    if (status === 401 || status === 403) throw deepseekError(`鉴权失败（HTTP ${status}），请检查官方 API Key`);
    if (status === 402) throw deepseekError('账户余额不足（HTTP 402）');
    if (status === 429) throw deepseekError('触发限流（HTTP 429），请降低并发或稍后重试', true);
    if (status === 408 || status === 504) throw deepseekError(`请求超时（HTTP ${status}）`, true);
    throw deepseekError(`请求失败或响应格式异常（HTTP ${status}）`, status >= 500);
  }
  if (d?.error) throw deepseekError('生成回答失败，请稍后重试');
  const choice = d?.choices?.[0], message = choice?.message;
  if (choice?.finish_reason === 'content_filter') throw deepseekError('回答被内容审核拦截');
  if (choice?.finish_reason && choice.finish_reason !== 'stop') throw deepseekError('回答未完成或被截断');
  if (typeof message?.content !== 'string' || !message.content.trim()) throw deepseekError('未返回回答正文');
  return { text: message.content, usage: d.usage, ...(search ? deepseekSources(message) : { sources: [] }) };
}

// 把各家返回的信源统一成 { i, site, title, url, cited }；正文里的角标格式各家不一样：[ref_1] / [^1] / [1] / ^[1][2]^
const MARK = /\^?\[(?:\^|ref_)?(\d+)\](?:\[(\d+)\])*\^?/g;
function citedSet(text) {
  const set = new Set();
  for (const m of String(text).matchAll(/\^?((?:\[(?:\^|ref_)?\d+\])+)\^?/g)) for (const n of m[1].matchAll(/\d+/g)) set.add(+n[0]);
  return set;
}
function normSources(list, text) {
  const cited = citedSet(text);
  const arr = (Array.isArray(list) ? list : []).map((s, k) => {
    const url = s.url || s.Url || s.link || '';
    const i = +(s.index ?? s.Index ?? s.id ?? k + 1);
    return { i, site: s.site_name || s.site || s.website || s.SiteName || s.source || '', title: s.title || s.Title || s.name || '', url };
  }).filter((s) => s.url);
  // 正文里一个角标都没有：说明这家不标引用，cited 全记 false，诊断时按「搜到的」算
  return arr.map((s) => ({ ...s, cited: cited.size ? cited.has(s.i) : false }));
}

// 元宝：腾讯混元。混元已迁到 TokenHub（新开通只能走这里），先走 TokenHub；Key 是旧混元平台的（401）再回落旧接口。
// 注意：元宝 App 背后还有 DeepSeek 和微信搜一搜，接口口径和 App 不同
async function yuanbao({ key, model, q, search = true }) {
  const legacy = /^hunyuan/.test(model || '');
  if (!legacy) {
    const { ok, status, d } = await postJSON('https://tokenhub.tencentmaas.com/v1/chat/completions', key, {
      model: model || 'hy3',
      messages: [{ role: 'user', content: q }],
      ...(search ? { web_search_options: { enable: true } } : {}),
    });
    if (ok && !d.error) {
      const msg = d.choices?.[0]?.message || {};
      const text = msg.content || '';
      return { text: text.replace(MARK, ''), sources: normSources(msg.search_results || d.search_results, text), usage: d.usage };
    }
    if (status !== 401) throw new Error(`${d.error?.code || status}：${d.error?.message || '请求失败'}${/plugin|tool|search|插件|搜索/i.test(d.error?.message || '') ? '（去 TokenHub「开通管理 → 插件」打开联网搜索）' : ''}`);
  }
  return hunyuan({ key, model: legacy ? model : undefined, q, search });
}

// 旧混元平台 OpenAI 兼容接口 + 搜索增强（已停止新开通，老账号还能用）
async function hunyuan({ key, model, q, search = true }) {
  const { ok, status, d } = await postJSON('https://api.hunyuan.cloud.tencent.com/v1/chat/completions', key, {
    model: model || 'hunyuan-turbos-latest',
    messages: [{ role: 'user', content: q }],
    ...(search ? { enable_enhancement: true, force_search_enhancement: true, search_info: true, citation: true } : { enable_enhancement: false }),
  });
  if (!ok || d.error) throw new Error(`${d.error?.code || status}：${d.error?.message || '请求失败'}`);
  const text = d.choices?.[0]?.message?.content || '';
  const si = d.search_info || d.choices?.[0]?.message?.search_info || {};
  const list = Array.isArray(si) ? si : si.search_results || si.SearchResults || [];
  return { text: text.replace(MARK, ''), sources: normSources(list, text), usage: d.usage };
}

// 文心：百度千帆 v2 接口 + 联网搜索（web_search）。ERNIE 5.1 是模型自己判断要不要搜
async function qianfan({ key, model, q, search = true }) {
  const { ok, status, d } = await postJSON('https://qianfan.baidubce.com/v2/chat/completions', key, {
    model: model || 'ernie-5.1',
    messages: [{ role: 'user', content: q }],
    ...(search ? { web_search: { enable: true, enable_citation: true, enable_trace: true } } : {}),
  });
  if (!ok || d.error) throw new Error(`${d.error?.code || status}：${d.error?.message || '请求失败'}`);
  const text = d.choices?.[0]?.message?.content || '';
  const list = d.search_results || d.choices?.[0]?.search_results || d.choices?.[0]?.message?.search_results || [];
  return { text: text.replace(MARK, ''), sources: normSources(list, text), usage: d.usage };
}

export const PROVIDERS = {
  qwen: { name: '千问', fn: qwen, defaultModel: 'qwen-plus', keyHint: '阿里云百炼 API Key' },
  doubao: { name: '豆包', fn: doubao, defaultModel: 'doubao-seed-2-1-lite-260915', keyHint: '火山方舟 API Key' },
  deepseek: { name: 'DeepSeek', fn: deepseek, defaultModel: 'deepseek-flash', keyHint: 'DeepSeek 官方 API Key', note: '直连 DeepSeek 官方接口。模型自行决定是否搜索，信源只统计回答中实际引用的网页。' },
  yuanbao: { name: '元宝', fn: yuanbao, defaultModel: 'hy3', keyHint: '腾讯云 TokenHub API Key', note: '走混元接口。元宝 App 里还有 DeepSeek 和微信公众号搜索，接口搜到的不一样' },
  wenxin: { name: '文心', fn: qianfan, defaultModel: 'ernie-5.1', keyHint: '百度千帆 API Key', note: '模型自己判断要不要联网，个别回答可能没有信源' },
};

export async function ask(pid, cfg, q, opts = {}) {
  const p = PROVIDERS[pid];
  if (!p) throw new Error('未知平台 ' + pid);
  const key = p === PROVIDERS.deepseek ? cfg?.officialKey : cfg?.key;
  if (!key) throw new Error(p === PROVIDERS.deepseek ? DEEPSEEK_KEY_REQUIRED : `${p.name}没填 Key`);
  return p.fn({ key, model: cfg.model || p.defaultModel, q, search: opts.search !== false });
}
