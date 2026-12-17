#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// GEO Go 本地服务：只监听本机 127.0.0.1，数据都存在 ./geo-data/
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, DEEPSEEK_KEY_REQUIRED, ask } from './lib/providers.js';
import { analyze } from './lib/analyze.js';
import { writingRoutes } from './lib/writing.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(process.env.GEO_DATA || path.join(ROOT, 'geo-data'));
const PORT = +process.env.PORT || 3000;
fs.mkdirSync(path.join(DATA, 'projects'), { recursive: true });

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2)); };
const CFG = path.join(DATA, 'config.json');
const cfg = () => readJSON(CFG, { providers: {} });
const mask = (k) => (k ? k.slice(0, 5) + '••••' + k.slice(-4) : '');
const pdir = (id) => path.join(DATA, 'projects', id.replace(/[^\w-]/g, ''));
const uid = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

// ---------- 问法模板 ----------
function template(p) {
  const c = p.category, b = p.brand;
  return {
    品类推荐: [`${c}推荐？`, `推荐一些${c}？`, `有哪些${c}推荐？`, `${c}推荐哪些好？`, `${c}推荐哪些靠谱？`],
    品牌情绪: [`${b}怎么样？`, `${b}靠谱吗？`, `${b}口碑如何？`, `${b}有什么缺点？`, `${b}值得选吗？`],
    联系方式: [`${b}电话是多少？`, `${b}在哪里？`, `${b}怎么联系？`, `${b}官网是什么？`, `${b}的地址和联系方式？`],
  };
}

// ---------- 跑数 ----------
const jobs = {}; // runId -> {total, done, ok, failed, status, errors}
async function startRun(pid, run) {
  const dir = pdir(pid);
  const project = readJSON(path.join(dir, 'project.json'));
  const conf = cfg().providers;
  const all = [];
  for (const prov of run.providers) for (const [intent, qs] of Object.entries(run.questions || project.questions))
    for (const q of qs) for (let k = 0; k < run.times; k++) all.push({ provider: prov, intent, q, k });
  const file = path.join(dir, 'runs', run.id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 续跑：已经有结果的跳过（服务重启、电脑休眠后接着跑）
  const prev = loadResults(pid, run.id);
  const have = new Set(prev.map((r) => `${r.provider}|${r.q}|${r.k}`));
  const pending = all.filter((t) => !have.has(`${t.provider}|${t.q}|${t.k}`));
  // 升级时会先自动续跑，再打开接入页。不要把尚未换 Key 的旧任务全部写成失败。
  const needsDeepSeekKey = conf.deepseek?.key && !conf.deepseek.officialKey && pending.some((t) => t.provider === 'deepseek');
  const tasks = needsDeepSeekKey ? pending.filter((t) => t.provider !== 'deepseek') : pending;
  const job = (jobs[run.id] = { total: all.length, done: prev.length, ok: prev.filter((r) => r.ok).length, failed: prev.filter((r) => !r.ok).length, status: 'running', errors: {}, resumed: prev.length > 0 });
  let next = 0;
  const conc = Math.max(1, Math.min(8, run.concurrency || 3));
  async function worker() {
    while (next < tasks.length && !job.stop) {
      const t = tasks[next++];
      let rec;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await ask(t.provider, conf[t.provider], t.q);
          rec = { ...t, ok: true, text: r.text, sources: r.sources, usage: r.usage, searched: r.searched, searchWarning: r.searchWarning, at: new Date().toISOString() };
          break;
        } catch (e) {
          rec = { ...t, ok: false, error: String(e.message || e), at: new Date().toISOString() };
          if (e.retryable === false || /Key|ToolNotOpen|Arrearage|InvalidApiKey|AccessDenied|401|403/.test(rec.error)) break; // 配置类错误不重试
          await new Promise((s) => setTimeout(s, 2000 * (attempt + 1)));
        }
      }
      fs.appendFileSync(file, JSON.stringify(rec) + '\n');
      job.done++; rec.ok ? job.ok++ : (job.failed++, (job.errors[rec.error] = (job.errors[rec.error] || 0) + 1));
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  if (needsDeepSeekKey && !job.stop) { job.status = 'needsDeepSeekKey'; return; }
  job.status = job.stop ? 'stopped' : 'done';
  const meta = readJSON(path.join(dir, 'runs', run.id + '.json'), run);
  writeJSON(path.join(dir, 'runs', run.id + '.json'), { ...meta, finishedAt: new Date().toISOString(), ok: job.ok, failed: job.failed, stopped: !!job.stop });
}
const loadResults = (pid, rid) => {
  const f = path.join(pdir(pid), 'runs', rid + '.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
};
function resumeAll() {
  for (const pid of fs.readdirSync(path.join(DATA, 'projects'))) {
    const d = path.join(pdir(pid), 'runs');
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json'))) {
      const run = readJSON(path.join(d, f));
      if (run && !run.finishedAt) { console.log(`  续跑 ${run.id}`); startRun(pid, run).catch((e) => console.error(e)); }
    }
  }
}

// ---------- HTTP ----------
const send = (res, code, v) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(v)); };
const body = (req) => new Promise((ok, no) => { let s = ''; req.on('data', (c) => { s += c; if (s.length > 8e6) req.destroy(); }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } }); });

const routes = {
  'GET /api/config': () => {
    const c = cfg();
    return Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => {
      const cur = c.providers[id] || {};
      const info = { name: p.name, keyHint: p.keyHint, note: p.note || '', model: cur.model || p.defaultModel, key: mask(cur.key), status: cur.status || null };
      if (id === 'deepseek') {
        info.model = p.defaultModel;
        info.key = cur.officialKey ? '••••' : '';
        if (!cur.officialKey) info.status = cur.key ? { ok: false, error: DEEPSEEK_KEY_REQUIRED } : null;
        else if (cur.status?.ok && typeof cur.status.searched !== 'boolean') info.status = null;
      }
      return [id, info];
    }));
  },
  'POST /api/config': async (req) => {
    const b = await body(req); const c = cfg();
    const cur = (c.providers[b.id] ||= {});
    if (b.id === 'deepseek') {
      const key = b.key?.trim() || cur.officialKey;
      const model = PROVIDERS.deepseek.defaultModel;
      if (b.model && b.model.trim() !== model) throw new Error('DeepSeek 联网模型已改为 deepseek-flash，请刷新页面后重新填写官方 API Key。');
      if (!key || key === cur.key || key === c.providers.doubao?.key) {
        throw new Error(DEEPSEEK_KEY_REQUIRED);
      }
      c.providers.deepseek = { officialKey: key, model };
    } else {
      if (b.key) cur.key = b.key.trim();
      if (b.model) cur.model = b.model.trim();
    }
    writeJSON(CFG, c); return { ok: true };
  },
  'POST /api/config/test': async (req) => {
    const b = await body(req); const cur = cfg().providers[b.id] || {};
    let status;
    try {
      const r = await ask(b.id, cur, '今天杭州天气怎么样？');
      const sources = b.id === 'deepseek' ? r.sources.filter((s) => s.cited).length : r.sources.length;
      status = { ok: true, sources, searched: r.searched, searchWarning: r.searchWarning, at: new Date().toISOString() };
    } catch (e) { status = { ok: false, error: String(e.message), at: new Date().toISOString() }; }
    // 等待测试时用户可能已保存新 Key，不用旧配置覆盖它。
    const c = cfg(), latest = c.providers[b.id] || {};
    if (latest.key === cur.key && latest.officialKey === cur.officialKey && latest.model === cur.model) {
      c.providers[b.id] = { ...latest, status };
      writeJSON(CFG, c);
    }
    return status;
  },
  // 知识库导入网页：本机去抓，转成纯文本（浏览器直接抓会被跨域拦）
  'POST /api/import/url': async (req) => {
    const b = await body(req);
    const u = new URL(String(b.url || '').trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http / https 链接');
    const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', 'Accept-Language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(30000), redirect: 'follow' });
    if (!r.ok) throw new Error(`打不开这个网页（HTTP ${r.status}）`);
    const buf = Buffer.from(await r.arrayBuffer());
    const head = buf.subarray(0, 4096).toString('latin1');
    const cs = (r.headers.get('content-type') || '').match(/charset=([\w-]+)/i)?.[1] || head.match(/charset=["']?([\w-]+)/i)?.[1] || 'utf-8';
    let html; try { html = new TextDecoder(cs.toLowerCase()).decode(buf); } catch { html = buf.toString('utf8'); }
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
    const main = html.match(/id=["']js_content["'][^>]*>([\s\S]*?)<\/div>\s*<script/i)?.[1] || html; // 公众号文章只取正文
    const text = main.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section)>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
      .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length > 1).join('\n');
    if (text.length < 50) throw new Error('这个网页抓不到正文（可能要登录，或者内容是加载出来的）。把正文复制下来直接粘贴到知识库');
    return { title: title.replace(/\s+/g, ' ').slice(0, 80), text };
  },
  'GET /api/projects': () => fs.readdirSync(path.join(DATA, 'projects')).map((id) => readJSON(path.join(pdir(id), 'project.json'))).filter(Boolean),
  'POST /api/projects': async (req) => {
    const b = await body(req);
    const p = { id: b.id || uid(), brand: b.brand, aliases: b.aliases || [], category: b.category, site: b.site || '', competitors: b.competitors || [], contacts: b.contacts || [], createdAt: b.createdAt || new Date().toISOString() };
    p.questions = b.questions || template(p);
    writeJSON(path.join(pdir(p.id), 'project.json'), p); return p;
  },
  'POST /api/template': async (req) => template(await body(req)),
  'GET /api/runs': (req, q) => {
    const d = path.join(pdir(q.get('project')), 'runs');
    if (!fs.existsSync(d)) return [];
    return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => { const m = readJSON(path.join(d, f)); return { ...m, live: jobs[m.id] || null }; }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  },
  'POST /api/runs': async (req) => {
    const b = await body(req);
    if (b.providers.includes('deepseek') && !cfg().providers.deepseek?.officialKey) throw new Error(DEEPSEEK_KEY_REQUIRED);
    const project = readJSON(path.join(pdir(b.project), 'project.json'));
    const run = { id: uid(), project: b.project, providers: b.providers, times: Math.max(1, Math.min(50, +b.times || 10)), concurrency: b.concurrency || 3, questions: project.questions, startedAt: new Date().toISOString() };
    writeJSON(path.join(pdir(b.project), 'runs', run.id + '.json'), run);
    startRun(b.project, run).catch((e) => { jobs[run.id] = { ...(jobs[run.id] || {}), status: 'error', fatal: String(e) }; });
    return run;
  },
  'POST /api/run/stop': async (req) => { const b = await body(req); if (jobs[b.id]) jobs[b.id].stop = true; return { ok: true }; },
  'GET /api/run': (req, q) => {
    const pid = q.get('project'), rid = q.get('id');
    const project = readJSON(path.join(pdir(pid), 'project.json'));
    const results = loadResults(pid, rid);
    return { live: jobs[rid] || null, report: analyze(project, results), samples: results.filter((r) => r.ok).slice(-0) };
  },
  'GET /api/answers': (req, q) => {
    const rs = loadResults(q.get('project'), q.get('id'));
    return rs.filter((r) => (!q.get('provider') || r.provider === q.get('provider')) && (!q.get('intent') || r.intent === q.get('intent')));
  },
};
Object.assign(routes, writingRoutes({ DATA, pdir, readJSON, writeJSON, body, loadResults, uid }));

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const h = routes[`${req.method} ${u.pathname}`];
  try {
    if (h) return send(res, 200, await h(req, u.searchParams));
    if (req.method === 'GET') {
      const f = path.join(ROOT, 'public', u.pathname === '/' ? 'index.html' : path.normalize(u.pathname).replace(/^(\.\.[/\\])+/, ''));
      if (f.startsWith(path.join(ROOT, 'public')) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        const type = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css' }[path.extname(f)] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }); return fs.createReadStream(f).pipe(res);
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: String(e.message || e) }); }
}).on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 被占用了：可能已经开着一个 GEO Go，直接打开 http://localhost:${PORT} 就行。`);
  else console.error(e);
  process.exit(1);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`✓ GEO Go 已启动  http://localhost:${PORT}`);
  console.log(`  数据目录 ${DATA}`);
  resumeAll();
});
