// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask } from '../lib/providers.js';
import { analyze } from '../lib/analyze.js';

const cfg = { officialKey: 'official-placeholder' };
const url = 'https://example.com/post';
const candidate = 'https://example.com/other';
const usage = { prompt_tokens: 20, completion_tokens: 4, server_tool_use: { tool_search: 1 } };
const completion = (message, finish_reason = 'stop') => ({ choices: [{ finish_reason, message }], usage });
const search = { type: 'deepseek_web_search', kind: 'search', action: { type: 'search', queries: ['示例'] }, status: 'completed' };
const failed = { ...search, status: 'failed', error: { code: 'unavailable' } };

function mockAPI(t, ...responses) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, method: options.method, headers: options.headers, body: JSON.parse(options.body) });
    const result = responses.shift();
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json(result);
  });
  return requests;
}

test('DeepSeek 只发一次官方请求，跨步骤按 URL 合并来源，只有嵌套引用算 cited', async (t) => {
  const message = {
    role: 'assistant', content: '示例回答 [2]', reasoning_content: '不应当作正文',
    annotations: [
      { type: 'url_citation', url_citation: { url, title: url, start_index: 0, end_index: 4 } },
      { type: 'url_citation', url_citation: { url } },
      { type: 'url_citation', url: candidate }, null, { type: 'url_citation', url_citation: {} },
      { type: 'url_citation', url_citation: { url: 'javascript:void(0)' } },
    ],
    server_tool_calls: [
      { index: 0, calls: [{ ...search, sources: [{ type: 'url', url: candidate, title: '候选' }, null, {}] }] },
      null, { index: 1, calls: [
        { ...search, sources: [{ type: 'url', url, site_name: '示例站' }, { url: candidate }] },
        { ...search, kind: 'deep_search', action: { type: 'open_page', url }, page: { url, title: '示例文章' } },
      ] },
    ],
  };
  const requests = mockAPI(t, completion(message));
  const answer = await ask('deepseek', cfg, '示例问题');
  assert.deepEqual(requests, [{
    url: 'https://api.deepseek.com/chat/completions', method: 'POST',
    headers: { Authorization: 'Bearer official-placeholder', 'Content-Type': 'application/json' },
    body: { model: 'deepseek-flash', messages: [{ role: 'user', content: '示例问题' }],
      thinking: { type: 'disabled' }, tools: [{ type: 'deepseek_web_search' }] },
  }]);
  assert.equal(answer.text, message.content);
  assert.deepEqual(answer.usage, usage);
  assert.equal(answer.searched, true);
  assert.deepEqual(answer.sources, [
    { i: 1, site: '示例站', title: '示例文章', url, cited: true },
    { i: 2, site: '', title: '候选', url: candidate, cited: false },
  ]);
});

test('未搜索、仅有引用、已搜索无引用和部分失败分别处理，诊断不把候选当作引用', async (t) => {
  const calls = [{ ...search, sources: [{ url: candidate }] }];
  mockAPI(t, completion({ content: '普通回答 [1]' }),
    completion({ content: '正文', annotations: [{ type: 'url_citation', url_citation: { url } }] }),
    completion({ content: '无引用', server_tool_calls: [{ calls }] }),
    completion({ content: '部分失败', server_tool_calls: [{ calls: [...calls, { ...failed, sources: [{ url }] }] }] }));
  const plain = await ask('deepseek', cfg, '问题');
  assert.equal(plain.searched, false);
  assert.deepEqual(plain.sources, []);
  const citation = await ask('deepseek', cfg, '问题');
  assert.equal(citation.searched, false);
  assert.equal(citation.sources[0].cited, true);
  const uncited = await ask('deepseek', cfg, '问题');
  assert.equal(uncited.searched, true);
  assert.equal(uncited.sources[0].cited, false);
  const partial = await ask('deepseek', cfg, '问题');
  assert.match(partial.searchWarning, /部分/);
  assert.deepEqual(partial.sources, uncited.sources);
  const row = { provider: 'deepseek', ok: true, intent: '品类推荐' };
  const report = analyze({ brand: '示例' }, [plain, uncited].map((a) => ({ ...row, ...a }))).providers.deepseek;
  assert.equal(report.sourceTotal, 0);
  assert.equal(report.citedOnly, true);
  assert.equal(report.searched, 1);
});

test('仅阅读链接不能算搜索，缺少可选字段时保留有效来源', async (t) => {
  const link = { type: 'deepseek_read_url', action: { type: 'read_link', url }, status: 'completed', page: { url, title: '标题' } };
  mockAPI(t, completion({ content: '正文', annotations: [{ type: 'url_citation', url_citation: { url } }], server_tool_calls: [{ calls: [link] }] }),
    completion({ content: '正文', server_tool_calls: [{ calls: [{ type: 'deepseek_web_search', status: 'completed', sources: [{ url }] }] }] }));
  const read = await ask('deepseek', cfg, '问题');
  assert.equal(read.searched, false);
  assert.equal(read.sources[0].title, '标题');
  const result = await ask('deepseek', cfg, '问题');
  assert.deepEqual(result.sources, [{ i: 1, site: '', title: '', url, cited: false }]);
  assert.equal(result.searched, true);
});

test('无论有没有旧模型和测试状态，都不发送旧火山 Key。写稿不调用搜索', async (t) => {
  const requests = mockAPI(t, completion({ content: '稿件' }));
  for (const model of [undefined, 'deepseek-v4-1-flash-261017', 'deepseek-flash']) {
    const old = { key: 'ark-placeholder', model, status: { ok: true } };
    await assert.rejects(ask('deepseek', old, '问题'), /官方 API Key/);
    await assert.rejects(ask('deepseek', old, '写稿', { search: false }), /官方 API Key/);
  }
  assert.equal(requests.length, 0);
  const result = await ask('deepseek', cfg, '写稿', { search: false });
  assert.equal(result.text, '稿件');
  assert.equal(requests[0].body.tools, undefined);
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
});

test('鉴权、限流、超时、工具和生成错误均不回退，不在报错里回显凭据', async (t) => {
  const cases = [
    [new Response('unauthorized', { status: 401 }), /401/],
    [Response.json({ error: { message: cfg.officialKey } }, { status: 403 }), /403/],
    [new Response('', { status: 402 }), /余额不足/],
    [new Response('', { status: 429 }), /限流/],
    [new DOMException('超时', 'TimeoutError'), /超时/],
    [new TypeError(cfg.officialKey), /网络请求失败/],
    [new Response('invalid JSON'), /响应格式/],
    [{ error: { message: cfg.officialKey }, usage }, /生成回答失败/],
    [completion({ content: '未成功', server_tool_calls: [{ calls: [failed] }] }), /联网搜索失败/],
    [completion({ content: '' }, 'content_filter'), /内容审核/],
    [completion({ content: '半句' }, 'length'), /截断/],
    [completion({ reasoning_content: '没有正文' }), /未返回回答正文/],
    [{ choices: [] }, /未返回回答正文/],
  ];
  const requests = mockAPI(t, ...cases.map(([r]) => r));
  for (const [, pattern] of cases) {
    await assert.rejects(ask('deepseek', cfg, '问题'), (e) => pattern.test(e.message) && !e.message.includes(cfg.officialKey));
  }
  assert.equal(requests.length, cases.length);
  assert.ok(requests.every((r) => r.url === 'https://api.deepseek.com/chat/completions'));
});

test('豆包仍走火山方舟 Responses，千问、元宝和文心保留各自的联网参数', async (t) => {
  const requests = mockAPI(t, { output: [{ type: 'message', content: [{ text: '豆包回答', annotations: [{ url }] }] }] },
    { output: { choices: [{ message: { content: '千问回答' } }] } }, completion({ content: '元宝回答' }), completion({ content: '文心回答' }));
  const doubao = await ask('doubao', { key: 'ark-placeholder' }, '问题');
  assert.equal(doubao.sources[0].cited, true);
  assert.equal(requests[0].url, 'https://ark.cn-beijing.volces.com/api/v3/responses');
  assert.equal(requests[0].headers.Authorization, 'Bearer ark-placeholder');
  assert.deepEqual(requests[0].body, { model: 'doubao-seed-2-1-lite-260915', input: '问题', tools: [{ type: 'web_search' }], thinking: { type: 'disabled' } });
  for (const id of ['qwen', 'yuanbao', 'wenxin']) await ask(id, { key: 'placeholder' }, '问题');
  assert.equal(requests[1].body.parameters.enable_search, true);
  assert.equal(requests[2].body.web_search_options.enable, true);
  assert.equal(requests[3].body.web_search.enable, true);
  assert.equal(requests.length, 4);
});
