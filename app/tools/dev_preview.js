'use strict';
// 公开版离线预览。只依赖 Node 标准库和 frontend，不加载正式配置、数据库、网关或调度器。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8899;
const FRONTEND = path.resolve(__dirname, '..', 'frontend');
const READ_ONLY = '演示环境仅提供只读合成数据，已禁用同步与写入。';
const empty = { items: [], total: 0, facets: {}, page: 1, pages: 1 };
// 与 /api/meta/labels 同形的演示字典：只覆盖演示列表里会渲染到的状态与凭证环节名，
// 否则前端拿不到字典会把状态码原样显示给用户（如凭证页 KPI 的 invoice / yishui / closed）。
const demoStatus = {
  new: ['新抓取', 'muted', null, true],
  waiting_invoice: ['待补票', 'warn', null, true],
  waiting_collection: ['待采集易税', 'warn', null, true],
  waiting_deduction: ['缺抵扣额', 'warn', null, true],
  waiting_voucher: ['待生成凭证', 'warn', null, true],
  waiting_ncc_entry: ['待录入 NCC', 'warn', null, true],
  waiting_writeback: ['待回写易税', 'warn', null, true],
  closed: ['已闭环', 'ok', 'done', false],
  exception: ['异常', 'danger', 'exception', true],
  not_applicable: ['无需处理', 'muted', 'done', false],
  no_action: ['无需处理', 'muted', 'done', false],
};
const demoLabels = {
  ui: { readOnly: true, readOnlyHint: READ_ONLY },
  status: Object.fromEntries(Object.entries(demoStatus).map(([code, [label, severity, group, todo]]) => [code, { label, severity, group, todo, exempt: group === 'done' && code !== 'closed' }])),
  chain: {
    closed: { label: '已闭环' },
    oa: { label: '待关联单据' },
    mislink: { label: '关联有误' },
    invoice: { label: '待上传发票' },
    yishui: { label: '待提交易税' },
    writeback: { label: '待回写易税' },
  },
  defaults: { empty: '--' },
};

// 页面会根据 /api/meta/endpoints 限制可用功能。仅列出在本进程内提供的静态响应。
const api = new Map([
  ['/api/health', { ok: true, preview: true, externalWrite: { enabled: false } }],
  ['/api/meta/labels', demoLabels],
  ['/api/meta/projects', { items: [{ key: 'demo', label: '演示项目' }], defaultKey: 'demo' }],
  ['/api/meta/fix-hints', { hints: {} }],
  ['/api/v3/periods', { items: [], range: null }],
  ['/api/jobs', { items: [], freshness: [] }],
  ['/api/v3/job-alerts', { items: [] }],
  ['/api/v3/sources/health', { items: ['oa', 'yishui', 'ncc'].map(source => ({ source, health: 'unknown' })) }],
  ['/api/workbench/summary', { counts: {} }],
  ['/api/v3/reasons', empty],
  ['/api/v3/daily-brief', { actions: [], eod: [], monthEnd: null }],
  ['/api/v3/todo-board', { columns: [
    { key: 'decide', label: '需要你决定', items: [] },
    { key: 'wait', label: '等数据', items: [] },
    { key: 'auto', label: '自动处理', items: [] },
  ] }],
  ['/api/v3/list/todos', empty],
  ['/api/v3/list/oa-docs', empty],
  ['/api/v3/list/invoices', empty],
  ['/api/vouchers', empty],
]);
// 合成演示数据集（全部为脱敏/合成值，与真实业务数据无关）：覆盖 13 个页面首次加载的列表与看板接口。
const DEMO = JSON.parse(fs.readFileSync(path.join(__dirname, 'demo_fixtures.json'), 'utf8'));
for (const [url, data] of Object.entries(DEMO)) api.set(url, { ok: true, data });
// 详情类接口按单个样本 ID 录制（如 /api/oa/docs/891）；把路径里的数字 ID 统一映射到该样本，
// 这样列表任意一行都能打开只读详情抽屉（返回体中的 id 类字段同步改为请求的 ID）。
const DETAIL = [];
for (const [url, data] of Object.entries(DEMO)) {
  const hit = url.match(/\/(\d+)(?=\/|$)/);
  if (!hit) continue;
  const seg = '/' + hit[1];
  const esc = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const at = esc.indexOf(seg);
  DETAIL.push({
    re: new RegExp('^' + esc.slice(0, at) + '/(\\d+)' + esc.slice(at + seg.length) + '$'),
    body: JSON.stringify({ ok: true, data }),
    sampleId: hit[1],
  });
}
api.set('/api/meta/endpoints', { items: ['/api/meta/endpoints', ...api.keys()].map(url => 'GET ' + url) });

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};
const files = new Set([
  '/index.html', '/favicon.svg', '/src/main.js', '/src/vue.js', '/src/router.js',
  '/src/styles/base.css', '/src/theme/mockup.css', '/vendor/fonts/fonts.css', '/vendor/vue.esm-browser.prod.js',
]);
function assetAllowed(url) {
  return files.has(url) || /^\/src\/(api|components|lib|pages|stores)\/[a-zA-Z0-9_-]+\.js$/.test(url)
    || /^\/vendor\/fonts\/[a-z0-9-]+\.woff2$/.test(url);
}

function demoHtml(html) {
  return html.replace('<title>', '<title>只读演示 · ').replace('</head>', `<style>
    .dev-banner { background: var(--wb-warn-bg); color: var(--wb-warn); font-weight: 600;
      text-align: center; line-height: 20px; padding: 7px 8px; border-bottom: 1px solid var(--wb-warn-line); }
    #app .wb-shell { height: calc(100vh - 35px); }
  </style></head>`).replace('<body>', '<body><div class="dev-banner" role="note">本地只读演示 · 数据为合成演示数据 · 未连接业务系统</div>');
}

function handle(req, res) {
  const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    // 仓库自带 Vue 浏览器版运行时编译模板需要 unsafe-eval。所有脚本与数据请求均限同源。
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  function send(status, type, body) {
    res.writeHead(status, { ...headers, 'Content-Type': type });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  const json = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value));
  const deny = (status, message) => json(status, { ok: false, error: { message } });
  const host = req.socket.localPort === 80 ? HOST : HOST + ':' + req.socket.localPort;
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
    return deny(403, '请使用本地预览地址');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    headers.Allow = 'GET, HEAD';
    return deny(405, READ_ONLY);
  }
  // 仅按原始路径精确匹配。拒绝编码路径和目录跳转，不把未知接口代理到其他服务。
  const raw = req.url.split('?', 1)[0];
  const url = raw === '/' ? '/index.html' : raw;
  if (api.has(url)) return json(200, api.get(url));
  for (const d of DETAIL) {
    const m = url.match(d.re);
    if (!m) continue;
    const id = m[1];
    const body = id === d.sampleId ? d.body
      : d.body.replace(new RegExp('"(id|oaId|oa_id|docId|voucherId|invoiceId)":' + d.sampleId + '(?=[,}])', 'g'), '"$1":' + id);
    return send(200, 'application/json; charset=utf-8', body);
  }
  if (!assetAllowed(url)) return deny(404, '本地演示未提供此资源');
  const file = path.join(FRONTEND, url.slice(1));
  let data;
  try {
    if (path.relative(file, fs.realpathSync(file))) return deny(404, '资源路径无效');
    data = fs.readFileSync(file);
  } catch (_) { return deny(404, '未找到前端资源'); }
  if (url === '/index.html') data = demoHtml(data.toString('utf8'));
  return send(200, types[path.extname(file)], data);
}

function parsePort(args) {
  if (!args.length) return DEFAULT_PORT;
  const value = args.length === 2 && args[0] === '--port' ? args[1]
    : args.length === 1 && args[0].startsWith('--port=') ? args[0].slice(7) : '';
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) {
    throw new Error('用法为 node tools/dev_preview.js [--port 8899]，端口范围为 1 至 65535');
  }
  return Number(value);
}

async function start(args = []) {
  const port = parsePort(args);
  const server = http.createServer(handle);
  await new Promise((resolve, reject) => {
    server.once('error', e => reject(e.code === 'EADDRINUSE'
      ? new Error(`本地预览端口 ${port} 已被占用，请用 --port 指定其他端口`) : e));
    server.listen(port, HOST, resolve);
  });
  return server;
}

if (require.main === module) {
  start(process.argv.slice(2)).then(server => {
    console.log(`只读演示已启动 http://${HOST}:${server.address().port}/  按 Ctrl+C 退出`);
  }).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { handle, start };
