'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { handle, start } = require('../../tools/dev_preview');

// 直接调用请求处理器。测试不监听端口，也不发网络请求。
function request(url, method = 'GET', headers = {}) {
  const req = { method, url, socket: { localPort: 8899 }, headers: { host: '127.0.0.1:8899', ...headers } };
  const out = {};
  handle(req, {
    writeHead(status, responseHeaders) { out.status = status; out.headers = responseHeaders; },
    end(body) { out.body = body; },
  });
  return out;
}

test('仅绑定 IPv4 回环，默认使用 8899，拒绝无效参数并报告端口冲突', async t => {
  const calls = [];
  t.mock.method(http, 'createServer', handler => {
    assert.equal(handler, handle);
    const server = new EventEmitter();
    server.listen = (port, host, ready) => {
      calls.push([port, host]);
      if (port === 8999) server.emit('error', { code: 'EADDRINUSE' });
      else ready();
    };
    return server;
  });
  await start([]);
  await start(['--port', '8901']);
  await assert.rejects(start(['--port=8999']), /8999.*已被占用.*--port/);
  for (const args of [['--port'], ['--port=0'], ['--port', '65536'], ['--port=1e3'], ['--host', '0.0.0.0']]) {
    await assert.rejects(start(args), /用法/);
  }
  assert.deepEqual(calls, [[8899, '127.0.0.1'], [8901, '127.0.0.1'], [8999, '127.0.0.1']]);
});

test('主页标明演示，入口、运行时、路由与本地字体均在允许范围内', () => {
  const page = request('/');
  assert.equal(page.status, 200);
  assert.equal(request('/index.html?check').body, page.body);
  assert.match(page.body, /本地只读演示/);
  assert.match(page.body, /name="wb3-token" content=""/);
  assert.match(page.headers['Content-Security-Policy'], /connect-src 'self'/);
  assert.equal(request('/src/main.js', 'HEAD').body, undefined);
  for (const asset of ['/src/main.js', '/src/router.js', '/src/pages/Index.js', '/src/components/AppShell.js',
    '/src/lib/usePageQuery.js', '/src/stores/app.js', '/src/api/http.js', '/vendor/vue.esm-browser.prod.js']) {
    const r = request(asset);
    assert.equal(r.status, 200, asset);
    assert.match(r.headers['Content-Type'], /javascript/);
  }
  for (const asset of ['/src/styles/base.css', '/src/theme/mockup.css', '/vendor/fonts/fonts.css', '/favicon.svg',
    '/vendor/fonts/noto-sans-sc-chinese-simplified-400-normal.woff2']) {
    assert.equal(request(asset).status, 200, asset);
  }
});

test('只读接口按白名单响应，禁止业务写、跨源读取、路径越界和符号链接跳转', t => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const out = request('/api/sync/daily', method);
    assert.equal(out.status, 405);
    assert.equal(out.headers.Allow, 'GET, HEAD');
  }
  assert.equal(request('/api/health', 'GET', { host: 'other.local:8899' }).status, 403);
  assert.equal(request('/api/health', 'GET', { origin: 'https://example.invalid' }).status, 403);
  for (const url of ['/api/sync/daily', '/api/v3/gateway/submit', '/package.json', '/config/app.json',
    '/src/../../backend/server.js', '/src/%2E%2E/%2E%2E/backend/server.js', '/src/lib/..%5cmain.js', '/src/main.js%00',
    '//example.invalid/src/main.js', 'http://example.invalid/src/main.js', '/src/lib/auth.txt', '/frontend/']) {
    assert.equal(request(url).status, 404, url);
  }
  t.mock.method(fs, 'realpathSync', () => path.resolve('outside.js'));
  const reads = t.mock.method(fs, 'readFileSync', () => assert.fail('不应读取链接目标'));
  assert.equal(request('/src/main.js').status, 404);
  assert.equal(reads.mock.callCount(), 0);
});

test('真实前端使用离线响应完成启动，启用只读保护并能加载总览', async t => {
  const { api } = await import('../../frontend/src/api/endpoints.js');
  const { configure, setAvailable } = await import('../../frontend/src/api/http.js');
  const { boot, app, writeInfo } = await import('../../frontend/src/stores/app.js');
  const requests = [];
  configure({ token: '', fetchImpl: async (url, opts) => {
    const res = request(url, opts.method);
    requests.push([url, res.status]);
    return { ok: res.status === 200, status: res.status, json: async () => JSON.parse(res.body) };
  } });
  t.after(() => { configure({ token: null, fetchImpl: null }); setAvailable(null); });
  await boot();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.booted, true);
  assert.equal(app.bootError, null);
  assert.equal(app.health.preview, true);
  assert.ok(app.book);
  assert.equal(writeInfo.value.readOnly, true);
  assert.ok(Array.isArray((await api.v3.dailyBrief()).actions));
  assert.equal((await api.v3.todoBoard()).columns.length, 3);
  assert.ok((await api.v3.list('todos')).total >= 0);
  assert.deepEqual(requests.filter(([, status]) => status !== 200), []);
  await assert.rejects(api.v3.gatewayOutbox(), e => e.kind === 'not_ready');
});
