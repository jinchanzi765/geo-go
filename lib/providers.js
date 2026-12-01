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
  try { d = JSON.parse(txt); } catch { throw new Error(`HTTP ${r.status}：返回的不是 JSON`); }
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
    ...(String(model || '').startsWith('deepseek') ? {} : { thinking: { type: 'disabled' } }),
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
  // DeepSeek：DeepSeek 官方接口不带联网，这里用火山方舟托管的 DeepSeek 模型 + 火山联网搜索。搜索引擎是火山的，不是 DeepSeek App 自己的
  deepseek: { name: 'DeepSeek', fn: doubao, defaultModel: 'deepseek-v4-1-flash-261017', keyHint: '火山方舟 API Key（可以和豆包用同一个）', note: '模型是 DeepSeek，联网搜索用的是火山的，和 DeepSeek App 搜到的不一样' },
  yuanbao: { name: '元宝', fn: yuanbao, defaultModel: 'hy3', keyHint: '腾讯云 TokenHub API Key', note: '走混元接口。元宝 App 里还有 DeepSeek 和微信公众号搜索，接口搜到的不一样' },
  wenxin: { name: '文心', fn: qianfan, defaultModel: 'ernie-5.1', keyHint: '百度千帆 API Key', note: '模型自己判断要不要联网，个别回答可能没有信源' },
};

export async function ask(pid, cfg, q, opts = {}) {
  const p = PROVIDERS[pid];
  if (!p) throw new Error('未知平台 ' + pid);
  if (!cfg?.key) throw new Error(`${p.name}没填 Key`);
  return p.fn({ key: cfg.key, model: cfg.model || p.defaultModel, q, search: opts.search !== false });
}
