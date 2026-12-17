// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

test('本机服务从旧配置迁移到官方 Key，连通、跑数、诊断和写稿共用同一配置', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'geo-go-test-'));
  const file = join(dir, 'config.json');
  const old = { key: 'old-ark-placeholder', model: 'deepseek-v4-1-flash-261017', status: { ok: true, sources: 3 } };
  const doubao = { key: 'doubao-placeholder', status: { ok: true } };
  writeFileSync(file, JSON.stringify({ providers: { deepseek: old, doubao } }));
  const history = join(dir, 'projects', 'old', 'runs', 'partial');
  mkdirSync(join(dir, 'projects', 'old', 'runs'), { recursive: true });
  const questions = { 品类推荐: ['已完成', '待续跑'] };
  writeFileSync(join(dir, 'projects', 'old', 'project.json'), JSON.stringify({ id: 'old', brand: '示例', questions }));
  writeFileSync(history + '.json', JSON.stringify({ id: 'partial', project: 'old', times: 1, providers: ['deepseek'], questions }));
  const previous = JSON.stringify({ provider: 'deepseek', intent: '品类推荐', q: '已完成', k: 0, ok: true, text: '历史回答', sources: [] }) + '\n';
  writeFileSync(history + '.jsonl', previous);
  const originalData = process.env.GEO_DATA;
  process.env.GEO_DATA = dir;
  let server;
  t.after(() => {
    server?.close();
    if (originalData === undefined) delete process.env.GEO_DATA;
    else process.env.GEO_DATA = originalData;
    rmSync(dir, { recursive: true, force: true });
  });

  // 本地请求走真实 HTTP 随机端口，所有出站请求只交给 mock。
  const listen = Server.prototype.listen, localFetch = globalThis.fetch;
  t.mock.method(Server.prototype, 'listen', function (_port, host, cb) {
    server = this;
    return listen.call(this, 0, host, cb);
  });
  t.mock.method(console, 'log', () => {});
  const requests = [];
  const url = 'https://example.com/article';
  const call = { type: 'deepseek_web_search', action: { type: 'search', queries: ['示例'] }, status: 'completed', sources: [{ url }] };
  let message = { content: '未搜索' };
  t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    requests.push({ endpoint, auth: options.headers.Authorization, body: JSON.parse(options.body) });
    return Response.json({ choices: [{ finish_reason: 'stop', message }] });
  });
  await import('../server.js');
  if (!server.listening) await once(server, 'listening');
  const api = async (path, data) => {
    const init = data ? { method: 'POST', body: JSON.stringify(data) } : {};
    const res = await localFetch(`http://127.0.0.1:${server.address().port}/api/${path}`, init);
    return res.json();
  };
  const provider = { id: 'deepseek' };
  const resume = 'run?project=old&id=partial';
  assert.equal((await api(resume)).live.status, 'needsDeepSeekKey');
  assert.equal(readFileSync(history + '.jsonl', 'utf8'), previous);
  const config = async () => (await api('config')).deepseek;
  const legacy = await config();
  assert.equal(legacy.model, 'deepseek-flash');
  assert.equal(legacy.key, '');
  assert.equal(legacy.status.ok, false);
  assert.match(legacy.status.error, /官方 API Key/);
  assert.equal((await api('config/test', provider)).ok, false);
  assert.match((await api('config', { ...provider, key: 'placeholder', model: old.model })).error, /刷新页面/);
  for (const key of ['', old.key, doubao.key]) {
    assert.match((await api('config', { ...provider, key, model: legacy.model })).error, /官方 API Key/);
  }
  const project = (await api('projects', { brand: '示例', category: '示例品类', questions: { 品类推荐: ['示例问题'] } })).id;
  assert.match((await api('runs', { project, providers: ['deepseek'], times: 1 })).error, /官方 API Key/);
  assert.deepEqual(await api(`runs?project=${project}`), []);
  await api('writing', { project, kb: '示例资料' });
  assert.match((await api('kb/organize', { project, provider: 'deepseek' })).error, /官方 API Key/);
  assert.equal(requests.length, 0);

  const key = 'official-placeholder';
  assert.equal((await api('config', { ...provider, key, model: legacy.model })).ok, true);
  const saved = JSON.parse(readFileSync(file, 'utf8')).providers;
  assert.deepEqual(saved.doubao, doubao);
  assert.deepEqual(saved.deepseek, { officialKey: key, model: 'deepseek-flash' });
  assert.equal((await config()).status, null);
  assert.ok(!JSON.stringify(await config()).includes(key));
  const plain = await api('config/test', provider);
  assert.equal(plain.ok, true);
  assert.equal(plain.searched, false);
  assert.equal(plain.sources, 0);
  message = { content: '示例回答', server_tool_calls: [{ index: 0, calls: [call] }] };
  const uncited = await api('config/test', provider);
  assert.equal(uncited.searched, true);
  assert.equal(uncited.sources, 0);

  const run = async () => {
    const { id } = await api('runs', { project, providers: ['deepseek'], times: 1 });
    for (let n = 0; n < 100; n++) {
      const result = await api(`run?project=${project}&id=${id}`);
      if (result.live?.status === 'done') return { ...result, id };
      await delay(10);
    }
    assert.fail('跑数未完成');
  };
  const first = await run();
  assert.equal(first.samples[0].searched, true);
  assert.equal(first.samples[0].sources[0].cited, false);
  assert.equal(first.report.providers.deepseek.sourceTotal, 0);
  assert.deepEqual((await api(`suggest?project=${project}&run=${first.id}`)).items, []);
  message.annotations = [{ type: 'url_citation', url_citation: { url, title: '示例文章' } }];
  const second = await run();
  assert.equal(second.report.providers.deepseek.sourceTotal, 1);
  assert.equal(second.samples[0].sources[0].cited, true);
  message = { content: '整理后的资料' };
  assert.equal((await api('kb/organize', { project, provider: 'deepseek' })).ok, true);
  assert.equal((await api(`writing?project=${project}`)).kb, message.content);
  assert.equal(requests.length, 5);
  assert.ok(requests.every((r) => r.endpoint === 'https://api.deepseek.com/chat/completions' && r.auth === 'Bearer ' + key));
  assert.ok(requests.slice(0, 4).every((r) => r.body.tools[0].type === 'deepseek_web_search'));
  assert.equal(requests[4].body.tools, undefined);

  // 模拟换 Key 后重启，保留旧回答，只发送未完成的问题。
  await new Promise((resolve) => server.close(resolve));
  message = { content: '续跑回答' };
  await import('../server.js?resume');
  if (!server.listening) await once(server, 'listening');
  const resumed = await api(resume);
  assert.equal(resumed.live.status, 'done');
  assert.deepEqual(resumed.samples.map((r) => r.text), ['历史回答', '续跑回答']);
  assert.equal(requests.length, 6);
  assert.equal(requests[5].auth, 'Bearer ' + key);
  assert.equal(requests[5].body.messages[0].content, '待续跑');

  message = { content: '工具报错', server_tool_calls: [{ calls: [{ ...call, status: 'failed', error: { code: 'unavailable' } }] }] };
  const failed = await run();
  assert.equal(failed.live.failed, 1);
  assert.equal(failed.samples.length, 0);
  assert.equal(requests.length, 7); // 不重复计费，不回退到火山
});
