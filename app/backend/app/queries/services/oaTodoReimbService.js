'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
const fetch = require('../support/deny').fetch;
/**
 * OA「我的待办」里的报销流程（v2.1.57，2026-11-13 用户第 45 条）
 *
 * 用户原话：「在汇总里边显示，目前在我的待办中的项目报销流程（不是上边4个项目也要显示，
 *   剔除合作方甲、合作方乙），方便比对发起的汇总是否有遗漏，可以在汇总后，把这些流程已汇总、
 *   未汇总的单据做个标记」。
 *
 * 三件事：
 *   1) 抓：OA 待办 portlet（`kmReviewMainPortlet.do?method=listPortlet&myFlow=approval`），
 *      只留标题含「报销」的流程；命中去重名单（默认 合作方甲 / 合作方乙）的整条剔除，但保留计数；
 *      非四账簿项目照样列出（南区示例、示例客户D那些），就是要让用户看见"别的项目还有单没汇总"。
 *   2) 补单号：待办列表只有 fdId / 标题，没有单据编号；汇总排除要按编号，所以逐条取详情页
 *      `name="fdNumber"`。只对筛完的十几条取，不碰全量。
 *   3) 标记：已汇总 / 未汇总。判定顺序 = 人工标记（data/reimb_todo_marks.json）
 *      > 汇总运行快照推断（data/tmp/oa_summary_*.json 里的 dialog-rows 就是"当时未汇总候选"）
 *      > 未判定。推断是**参考值**，不是结论：批次没覆盖到的项目会落"未判定"，写明依据让人自己核。
 *
 * 铁律：整条链路只读 OA（fetch GET），不碰提交/暂存/签字任何一个写接口。
 */
const fs = require('../support/fs');
const path = require('node:path');
const cfgMod = require('../support/config');
const audit = require('../repositories/auditRepo');

const VERSION = 'oa-todo-reimb-v1';
const { SNAPSHOT, CONFIG } = require('../support/paths');
const CACHE_FILE = path.join(SNAPSHOT, 'oa_todo_reimb.json');
const MARK_FILE = path.join(SNAPSHOT, 'reimb_todo_marks.json');
const RULE_FILE = path.join(CONFIG, 'rules', 'reimb-summary.json');
const RUN_DIR = path.join(SNAPSHOT, 'tmp');

// ---------------- 配置 ----------------

function cfg() {
  let t = {};
  try { t = (JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')) || {}).todoSource || {}; } catch (e) { t = {}; }
  const skipTitle = Array.isArray(t.skipTitle)
    ? t.skipTitle.filter(x => x && x.keyword)
    : DEFAULT_SKIP_TITLE;
  return {
    url: t.url || '/km/review/km_review_main/kmReviewMainPortlet.do?method=listPortlet&rowsize=500&myFlow=approval&scope=no',
    keyword: t.keyword || '报销',
    exclude: Array.isArray(t.exclude) ? t.exclude : ['合作方甲', '合作方乙'],
    skipTitle,
    detailLimit: Number(t.detailLimit || 40),
    maxAgeMinutes: Number(t.maxAgeMinutes || 30),
  };
}

/**
 * 单据类型级剔除（v2.1.58 用户第 46 条）：
 *  - 「汇总」命中的是「费用报销汇总单」本身，它已经是汇总的结果，不该跟子单混在一张表里；
 *  - 「携程」差旅按业务口径不并入汇总（车辆类规则里也写着「不含携程、安措费」）。
 * 这两类是**不参与汇总**，与 exclude（合作方甲/合作方乙：整条业务都不看）不是一回事，分开计数好让人核对。
 */
const DEFAULT_SKIP_TITLE = [
  { keyword: '汇总', label: '汇总单本身' },
  { keyword: '携程', label: '携程（不参与汇总）' },
];

// ---------------- CDP：借已登录的 OA 标签页 fetch ----------------

const CDP = 'http://127.0.0.1:9222';

async function cdpEval(expression, { timeoutMs = 90000 } = {}) {
  let tabs;
  try {
    tabs = await (await fetch(CDP + '/json')).json();
  } catch (e) {
    throw Object.assign(new Error('连不上本机 Chrome（请先把用于自动化的 Chrome 打开并登录 OA）'), { code: 'OA_TODO_NO_CDP' });
  }
  const tab = (tabs || []).filter(t => t.type === 'page').find(t => String(t.url || '').includes('oa-example'));
  if (!tab) {
    throw Object.assign(new Error('Chrome 里没有打开 OA 页面（请打开 www.oa.example.com 并保持登录）'), { code: 'OA_TODO_NO_TAB' });
  }
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  const pend = new Map();
  let seq = 0;
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('CDP WebSocket 连接超时')), 10000);
    ws.onopen = () => { clearTimeout(timer); res(); };
    ws.onerror = () => { clearTimeout(timer); rej(new Error('CDP WebSocket 连接失败')); };
  });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  const send = (method, params) => new Promise(r => {
    const id = ++seq;
    pend.set(id, r);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  try {
    await send('Runtime.enable');
    const r = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs,
    });
    const res = r && r.result;
    if (res && res.exceptionDetails) {
      throw new Error('页面内执行报错：' + (res.exceptionDetails.exception && res.exceptionDetails.exception.description || res.exceptionDetails.text || ''));
    }
    const v = res && res.result && res.result.value;
    if (typeof v !== 'string') throw new Error('页面内没有返回字符串结果（OA 会话可能掉了）');
    return v;
  } finally {
    try { ws.close(); } catch (e) { /* ignore */ }
  }
}

// ---------------- 列表抓取 ----------------

const STRIP_JS = `const strip = s => String(s == null ? '' : s)
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\\s+/g, ' ').trim();`;

/** 抓待办列表原始行（不过滤） */
async function fetchTodoRows(c) {
  const expr = `(async () => {
    ${STRIP_JS}
    const r = await fetch(${JSON.stringify(c.url)}, { credentials: 'include' });
    if (r.status === 302 || r.redirected) return JSON.stringify({ err: 'session', status: r.status });
    const t = await r.text();
    let j = null;
    try { j = JSON.parse(t); } catch (e) { return JSON.stringify({ err: 'not-json', status: r.status, head: t.slice(0, 160) }); }
    const v = (row, col) => { const h = (row || []).find(x => x.col === col); return h ? h.value : ''; };
    const rows = (j.datas || []).map(row => ({
      fdId: strip(v(row, 'fdId')),
      title: strip(v(row, 'docSubject')),
      date: strip(v(row, 'docCreateTime')),
      status: strip(v(row, 'docStatus')),
      creator: strip(v(row, 'docCreator.fdName')),
      handler: strip(v(row, 'handlerName')),
    })).filter(x => x.fdId);
    return JSON.stringify({ rows, total: rows.length });
  })()`;
  const raw = await cdpEval(expr);
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error('待办接口返回无法解析：' + raw.slice(0, 160)); }
  if (j.err === 'session') throw Object.assign(new Error('OA 会话已失效（被重定向到登录页），在 Chrome 里重新登录一次'), { code: 'OA_TODO_SESSION' });
  if (j.err) throw new Error('待办接口异常：' + (j.head || j.err));
  return j.rows || [];
}

/** 批量取单据编号（详情页 name="fdNumber"）；取不到的留空，不阻断 */
async function fetchDocNos(fdIds) {
  const ids = (fdIds || []).filter(Boolean);
  if (!ids.length) return {};
  const expr = `(async () => {
    const ids = ${JSON.stringify(ids)};
    const out = {};
    const one = async (id) => {
      try {
        const r = await fetch('/km/review/km_review_main/kmReviewMain.do?method=view&fdId=' + id, { credentials: 'include' });
        const t = await r.text();
        let m = t.match(/name="fdNumber"[^>]*value="([^"]*)"/);
        if (!m) m = t.match(/"fdNumber"\\s*[:=]\\s*"([^"]+)"/);
        out[id] = m ? String(m[1]).trim() : '';
      } catch (e) { out[id] = ''; }
    };
    for (let i = 0; i < ids.length; i += 6) await Promise.all(ids.slice(i, i + 6).map(one));
    return JSON.stringify(out);
  })()`;
  const raw = await cdpEval(expr, { timeoutMs: 120000 });
  try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}

// ---------------- 解析辅助 ----------------

function moneyOf(title) {
  const s = String(title || '');
  const all = [...s.matchAll(/([\d,]+(?:\.\d{1,2})?)\s*元/g)];
  if (!all.length) return null;
  const last = all[all.length - 1][1].replace(/,/g, '');
  const v = Number(last);
  return Number.isFinite(v) ? Math.round(v * 100) : null;
}

/** 四账簿之外的项目名：从标题里截「××项目 / ××工程」，排除「××工程有限公司」这类公司名 */
function guessProjectName(title) {
  const s = String(title || '');
  const out = [];
  for (const m of s.matchAll(/([\u4e00-\u9fa5A-Za-z0-9（）()·]{2,40}?(?:项目|工程))/g)) {
    const name = m[1];
    const tail = s.slice(m.index + name.length, m.index + name.length + 6);
    if (/^(有限)?(责任)?公司|^分公司|^集团/.test(tail)) continue;   // 公司名不是项目
    if (/公司|分公司|集团/.test(name)) continue;
    out.push(name);
  }
  return out.length ? out[out.length - 1] : '未标项目';
}

function books() {
  try { return cfgMod.load().books.books || []; } catch (e) { return []; }
}

/** 这条流程该不该列（keyword 命中 + 没被 exclude / skipTitle 命中） */
function isListed(title, c) {
  const s = String(title || '');
  if (c.keyword && !s.includes(c.keyword)) return false;
  if ((c.skipTitle || []).some(x => x && x.keyword && s.includes(x.keyword))) return false;
  if ((c.exclude || []).some(k => k && s.includes(k))) return false;
  return true;
}

function decorate(rows, docNos, c) {
  const bs = books();
  const inScope = new Map();   // booksInScope() 返回的是 key 数组，label 再从 bookOf 取
  try {
    for (const k of cfgMod.booksInScope()) {
      const b = cfgMod.bookOf(k);
      if (b) inScope.set(k, b);
    }
  } catch (e) { /* ignore */ }

  const kept = [];
  const excluded = [];
  const skipped = [];
  for (const r of rows) {
    if (c.keyword && !String(r.title).includes(c.keyword)) continue;
    const skip = (c.skipTitle || []).find(x => x && x.keyword && String(r.title).includes(x.keyword));
    const hit = (c.exclude || []).find(k => k && String(r.title).includes(k));
    const bookKey = cfgMod.matchBook(r.title, bs) || null;
    const item = {
      fdId: r.fdId,
      title: r.title,
      docNo: docNos[r.fdId] || '',
      date: r.date,
      status: r.status || '待审',
      creator: r.creator,
      handler: r.handler,
      amountCents: moneyOf(r.title),
      book: bookKey,
      bookLabel: bookKey && inScope.get(bookKey) ? inScope.get(bookKey).label : null,
      project: bookKey ? null : guessProjectName(r.title),
    };
    if (skip) skipped.push(Object.assign({ skipBy: skip.label || skip.keyword }, item));
    else if (hit) excluded.push(Object.assign({ excludeBy: hit }, item));
    else kept.push(item);
  }
  return { kept, excluded, skipped };
}

// ---------------- 汇总运行快照（"当时未汇总候选"） ----------------

/**
 * 扫 data/tmp/oa_summary_<type>_<yyyyMMddHHmmss>.json，**按类型**归并 dialog-rows。
 * dialog-rows 就是汇总单新建页弹窗里的「未汇总子单」清单，也就是 OA 当时的真实口径。
 *
 * 为什么按类型而不是按批次：四类是一次 run-all 里的四次独立抓取，落在不同分钟；
 * 某一类失败/跳过时最后一次只剩别的类型。按全局"最新批次"比会把没跑的类型误判成"已收走"。
 * 按类型取"最近一次"，才等于"这一类现在还有哪些未汇总"。
 */
const TYPE_LABEL = { lx: '零星', cl: '差旅', zd: '招待', hc: '车辆' };
const TYPE_ORDER = ['lx', 'cl', 'zd', 'hc'];

function typeRuns() {
  let files = [];
  try { files = fs.readdirSync(RUN_DIR); } catch (e) { return {}; }
  const map = {};
  for (const f of files) {
    const m = f.match(/^oa_summary_(lx|cl|zd|hc)_(\d{14})\.json$/);
    if (!m) continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(RUN_DIR, f), 'utf8')); } catch (e) { continue; }
    const st = (j.steps || []).find(s => s.step === 'dialog-rows');
    const rows = (st && st.rows) || [];
    const docs = new Map();
    for (const r of rows) {
      const no = String(r.docno || '').trim();
      if (no) docs.set(no, { amt: r.amt || null });
    }
    (map[m[1]] = map[m[1]] || []).push({ ts: m[2], docs });
  }
  for (const k of Object.keys(map)) map[k].sort((a, b) => b.ts.localeCompare(a.ts));
  return map;
}

function fmtStamp(ts) {
  if (!ts || ts.length < 12) return '';
  return ts.slice(4, 6) + '-' + ts.slice(6, 8) + ' ' + ts.slice(8, 10) + ':' + ts.slice(10, 12);
}

/**
 * 用快照推断单号状态（参考值，不是结论）。
 *  - 在任一类型「最近一次」候选里 → 未汇总
 *  - 只在更早的候选里出现 → 已汇总（被后面的汇总单收走了）
 *  - 从没出现过 → 未判定（多半是审批没走完，本来就进不了候选）
 */
function inferFromBatches(docNo) {
  const no = String(docNo || '').trim();
  if (!no) return { state: 'unknown', note: '没取到单据编号，无法比对' };
  const runs = typeRuns();
  const types = Object.keys(runs);
  if (!types.length) return { state: 'unknown', note: '还没有汇总运行记录可比对' };

  for (const t of types) {
    if (runs[t][0] && runs[t][0].docs.has(no)) {
      return { state: 'unsummed', note: '在 ' + fmtStamp(runs[t][0].ts) + ' 抓的「' + (TYPE_LABEL[t] || t) + '」未汇总候选里' };
    }
  }
  for (const t of types) {
    for (let i = 1; i < runs[t].length; i++) {
      if (runs[t][i].docs.has(no)) {
        return {
          state: 'summed',
          note: '在 ' + fmtStamp(runs[t][i].ts) + ' 的「' + (TYPE_LABEL[t] || t) + '」候选里，最近一次（' +
            fmtStamp(runs[t][0].ts) + '）已不在 → 已被汇总单收走',
        };
      }
    }
  }
  return { state: 'unknown', note: '未出现在任何一轮未汇总候选里（多半是审批还没走完，进不了汇总）' };
}

// ---------------- 人工标记 ----------------

let MARK_CACHE = null;
let MARK_MTIME = 0;

function readMarks() {
  try {
    const st = fs.statSync(MARK_FILE);
    if (!MARK_CACHE || st.mtimeMs !== MARK_MTIME) {
      MARK_CACHE = JSON.parse(fs.readFileSync(MARK_FILE, 'utf8')) || {};
      MARK_MTIME = st.mtimeMs;
    }
  } catch (e) {
    if (!MARK_CACHE) MARK_CACHE = {};
  }
  if (!MARK_CACHE.marks) MARK_CACHE.marks = {};
  return MARK_CACHE;
}

function writeMarks(obj) {
  fs.mkdirSync(path.dirname(MARK_FILE), { recursive: true });
  fs.writeFileSync(MARK_FILE, JSON.stringify(obj, null, 1), 'utf8');
  MARK_CACHE = obj;
  try { MARK_MTIME = fs.statSync(MARK_FILE).mtimeMs; } catch (e) { MARK_MTIME = Date.now(); }
}

const STATES = { summed: '已汇总', unsummed: '未汇总', ignore: '不在范围' };

function setMark(opt) {
  const b = opt || {};
  const fdId = String(b.fdId || '').trim();
  if (!fdId) throw Object.assign(new Error('缺 fdId'), { code: 'BAD_REQUEST' });
  const state = b.state == null ? null : String(b.state);
  if (state && !STATES[state]) throw Object.assign(new Error('state 只能是 summed / unsummed / ignore'), { code: 'BAD_REQUEST' });
  const log = readMarks();
  const before = log.marks[fdId] || null;
  if (!state) delete log.marks[fdId];
  else log.marks[fdId] = { state, note: b.note ? String(b.note).slice(0, 200) : null, at: new Date().toISOString(), by: b.operator || 'web' };
  writeMarks(log);
  audit.logOperation({
    operationType: state ? 'reimb_todo_mark' : 'reimb_todo_unmark',
    objectType: 'reimb_todo', objectId: fdId,
    before, after: state ? log.marks[fdId] : null,
    operator: b.operator || 'web',
  });
  return { ok: true, fdId, state: state || null, marks: log.marks[fdId] || null };
}

// ---------------- 对外：抓 / 列 ----------------

async function refresh(opt) {
  const c = cfg();
  const rows = await fetchTodoRows(c);
  // 只对「最终会列出」的那些取单号：汇总单/携程/合作方甲不必查，省一半请求
  const need = rows.filter(r => isListed(r.title, c)).slice(0, c.detailLimit);
  let docNos = {};
  let docNoError = null;
  try {
    docNos = await fetchDocNos(need.map(r => r.fdId));
  } catch (e) {
    docNoError = e.message;
  }
  const { kept, excluded, skipped } = decorate(rows, docNos, c);
  const out = {
    version: VERSION,
    fetchedAt: new Date().toISOString(),
    source: c.url,
    keyword: c.keyword,
    exclude: c.exclude,
    skipTitle: c.skipTitle,
    total: rows.length,
    kept,
    excluded,
    skipped,
    docNoError,
  };
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(out, null, 1), 'utf8');
  if (opt && opt.apply === false) return out;
  audit.logOperation({
    operationType: 'reimb_todo_fetch',
    objectType: 'reimb_todo', objectId: 'todo',
    before: null, after: { total: rows.length, kept: kept.length, excluded: excluded.length, skipped: skipped.length },
    operator: opt && opt.operator || 'web',
  });
  return out;
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (e) { return null; }
}

function cacheAgeMinutes(cache) {
  if (!cache || !cache.fetchedAt) return null;
  const t = Date.parse(cache.fetchedAt);
  if (!Number.isFinite(t)) return null;
  return Math.round((Date.now() - t) / 60000);
}

/** 读缓存（过期不自动抓：抓要动 Chrome，交给用户点刷新），合并人工标记与快照推断 */
function list(opt) {
  const o = opt || {};
  const c = cfg();
  const cache = readCache();
  const age = cacheAgeMinutes(cache);
  const marks = readMarks().marks || {};

  // 旧缓存里可能还留着按新规则不该列的（改规则前抓的），这里按当前规则再筛一遍，
  // 免得「要么等刷新、要么看着脏数据」二选一。
  const rawKept = (cache && cache.kept) || [];
  const dropped = [];
  const listed = [];
  for (const it of rawKept) {
    if (!isListed(it.title, c)) {
      const hitSkip = (c.skipTitle || []).find(x => x && x.keyword && String(it.title).includes(x.keyword));
      const hitEx = (c.exclude || []).find(k => k && String(it.title).includes(k));
      const label = hitSkip ? (hitSkip.label || hitSkip.keyword) : (hitEx ? hitEx : '其他');
      dropped.push(Object.assign({ skipBy: label }, it));
      continue;
    }
    listed.push(it);
  }

  const items = listed.map(it => {
    const manual = marks[it.fdId] || null;
    const auto = inferFromBatches(it.docNo);
    const eff = manual ? manual.state : auto.state;
    return Object.assign({}, it, {
      manualState: manual ? manual.state : null,
      manualAt: manual ? manual.at : null,
      autoState: auto.state,
      autoNote: auto.note,
      state: eff,
      stateLabel: STATES[eff] || '未判定',
      stateSource: manual ? 'manual' : (auto.state === 'unknown' ? 'none' : 'auto'),
      stateNote: manual && manual.note ? manual.note : auto.note,
    });
  });

  // 分组：四账簿按 books.json 顺序，其余归「其他项目」
  const order = [];
  try {
    for (const k of cfgMod.booksInScope()) {
      const b = cfgMod.bookOf(k);
      order.push({ key: k, label: (b && b.label) || k });
    }
  } catch (e) { /* ignore */ }
  const groups = order.map(g => ({ key: g.key, label: g.label, items: [] }));
  const other = { key: 'other', label: '其他项目', items: [] };
  for (const it of items) {
    const g = it.book ? groups.find(x => x.key === it.book) : null;
    (g || other).items.push(it);
  }
  if (other.items.length) groups.push(other);

  const stat = { kept: items.length, summed: 0, unsummed: 0, ignore: 0, unknown: 0 };
  for (const it of items) {
    if (stat[it.state] == null) stat.unknown++;
    else stat[it.state]++;
  }
  const amount = items.reduce((s, x) => s + (x.amountCents || 0), 0);

  // 隐藏了什么、为什么隐藏 —— 分三类说清楚，免得用户以为漏抓了
  const skipRows = [].concat((cache && cache.skipped) || [], dropped);
  const skipMap = new Map();
  for (const x of skipRows) {
    const k = x.skipBy || '其他';
    skipMap.set(k, (skipMap.get(k) || 0) + 1);
  }
  const skippedBreakdown = [...skipMap.entries()].map(([label, n]) => ({ label, n }));

  return {
    version: VERSION,
    fetchedAt: (cache && cache.fetchedAt) || null,
    ageMinutes: age,
    stale: age == null ? true : age > c.maxAgeMinutes,
    neverFetched: !cache,
    keyword: c.keyword,
    exclude: c.exclude,
    skipTitle: c.skipTitle,
    total: (cache && cache.total) || 0,
    excludedCount: ((cache && cache.excluded) || []).length,
    excluded: (cache && cache.excluded) || [],
    skippedCount: skipRows.length,
    skippedBreakdown,
    skipped: skipRows,
    docNoError: (cache && cache.docNoError) || null,
    groups,
    items,
    stat,
    amountCents: amount,
    // 每类最近一次抓取的候选数：0 说明这一类此刻没有未汇总子单，也解释了为什么上面多判「已汇总」
    runs: TYPE_ORDER.filter(t => typeRuns()[t]).map(t => {
      const a = typeRuns()[t];
      return { type: t, label: TYPE_LABEL[t], at: a[0].ts, stamp: fmtStamp(a[0].ts), docs: a[0].docs.size, history: a.length };
    }),
  };
}

module.exports = {
  VERSION, list, refresh, setMark, STATES, cfg, typeRuns, inferFromBatches,
  moneyOf, guessProjectName, isListed,
};
