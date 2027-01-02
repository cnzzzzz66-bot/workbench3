'use strict';
/**
 * OA 流程「备用金补足」页签（2026-12-31 晚用户拍板，与经办人甲同构）
 *
 * 用户口径：
 *   ① 备用金补足从左侧「项目资金」迁入 OA 流程，成为第 7 个页签（单据 / 税金 / 收款 / 借款 / 豁免 / 经办人甲 / 备用金补足）；
 *   ② 候选口径不变（reserveCandidates：凭证贷方含 101201 外埠存款 + 关联 OA 单据，剔除预缴税款凭证与历史 BYJBZ 已补单据）；
 *      保留人工处置：忽略 / 标记已补（v3_reserve_override，查询层 mergeReserveOverride 已合并）、未关联单据提示；
 *   ③ 按凭证勾选（同凭证单据整体进一张补足表），勾选 → 预览（主表 + 明细行按业务日期升序 + 警告）→ 发起；
 *   ④ 点发起 → spawn tools/oa_reserve_fill.js（CDP 新开标签页 → 填主表+明细行 → 写关联文档+摘要 → 逐行对账+全量回读
 *      → 签章 → N4 处理人 → 暂存 OA 草稿箱），只暂存不提交；
 *   ⑤ 发起记录落 v3_oa_reserve（pending → saved/failed）；pending 超过 oa-reserve.json#staleMinutes 判失败；
 *   ⑥ 已发起清单 = 历史 reserve_issued.json 的 BYJBZ 补足表 + 本表发起记录 + OA 我的流程里的 BYJBZ。
 *
 * 写接口默认受 action gate 保护（body.trigger==='ui' 才执行）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');

const APP = path.resolve(__dirname, '..', '..');
const FILL_TOOL = path.join(APP, 'tools', 'oa_reserve_fill.js');

let spawnImpl = spawn;
function _setSpawnForTest(fn) { spawnImpl = fn || spawn; }
let candHook = null;
/** 测试注入：候选替身（不读库/不连查询层）；返回 reserveCandidates 同构对象 */
function _setCandidatesForTest(fn) { candHook = fn || null; }
let issuedPathsHook = null;
function _setIssuedPathsForTest(p) { issuedPathsHook = p || null; }

function issuedPaths(cfg) {
  const c = cfg || load();
  const base = c.root || APP;
  const p = issuedPathsHook || {};
  return {
    issued: p.issued || path.join(base, 'data', 'oa', 'reserve_issued.json'),
    myflow: p.myflow || path.join(base, 'data', 'oa_myflow.json'),
  };
}

function dirs() {
  const base = process.env.WB_OA_RESERVE_DIR || path.join(APP, 'data', 'oa_reserve');
  return { base, in: path.join(base, 'in'), results: path.join(base, 'results') };
}

function readJsonSafe(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } }

const yuan = (cents) => (Number(cents || 0) / 100).toFixed(2);
const yuan2 = (v) => (Number(v) || 0).toFixed(2);
const yuanText = (cents) => yuan(cents).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const text = (v) => String(v == null ? '' : v).trim();
const today = () => now().slice(0, 10);
const pad2 = (n) => String(n).padStart(2, '0');

function R(cfg) {
  const c = cfg || load();
  const r = c.rules && c.rules.oaReserve;
  if (!r) throw err('INTERNAL', '缺少配置 rules/oa-reserve.json');
  return r;
}

function resolveBook(qBook, cfg) {
  const k = text(qBook);
  if (!k) return null;
  const books = (cfg.books && cfg.books.books) || [];
  return books.some((b) => b.key === k) ? k : null;
}

function normalizeKeys(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',');
  const out = [];
  for (const x of arr) {
    const k = text(x);
    if (/^V\d+$/.test(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

/** 候选（查询层 reserveCandidates：已合并 v3_reserve_override 人工处置） */
function candidatesOf(book) {
  if (candHook) return candHook({ book: book || null });
  return require('../app/queries').reserveCandidates({ book: book || null });
}

function docRow(v, d) {
  return {
    rowKey: v.id + ':' + (d.docNo || d.fdId || ''),
    voucherKey: v.id, voucherId: v.voucherId, voucherNo: v.voucherNo, voucherDate: v.voucherDate || '',
    period: v.period || '', book: v.book || null, bookLabel: v.bookLabel || '',
    docNo: d.docNo || '', fdId: d.fdId || '', title: d.title || '', person: d.person || '',
    date: d.date || '', payDate: d.payDate || '',
    amountCents: Number(d.amountCents || 0), amountText: yuanText(d.amountCents),
    docCents: Number(d.docCents || 0), kind: d.kind || '', summary: d.summary || '',
  };
}

/** 明细行排序：业务日期升序 → 付款日期 → 单号（沿用 2026-11-10 补足表明细行口径） */
function sortRows(rows) {
  return rows.slice().sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))
    || String(a.payDate || '').localeCompare(String(b.payDate || ''))
    || String(a.docNo || '').localeCompare(String(b.docNo || '')));
}

function parseList(s) { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch (e) { return []; } }

function recordOut(row) {
  const docNos = parseList(row.doc_nos);
  return {
    id: row.id, book: row.book || null,
    voucherKeys: parseList(row.voucher_keys), voucherNos: parseList(row.voucher_nos),
    docNos, docCount: docNos.length, rowCount: row.row_count,
    totalCents: row.total_cents, totalText: yuanText(row.total_cents),
    status: row.status, oaFdId: row.oa_fd_id || null, oaDocNo: row.oa_doc_no || null, error: row.error || null,
    createdAt: row.created_at, finishedAt: row.finished_at || null,
  };
}

function listRecords(db, book, limit) {
  const rows = book
    ? db.prepare('SELECT * FROM v3_oa_reserve WHERE book = ? ORDER BY id DESC LIMIT ?').all(book, limit)
    : db.prepare('SELECT * FROM v3_oa_reserve ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(recordOut);
}

/** 历史补足表金额（forms[].total 为元，字符串/数字均可） */
function formCents(f) {
  const n = Number(String(f && f.total != null ? f.total : '').replace(/[,，¥\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** 已发起清单：历史 reserve_issued.json + 本表发起记录 + OA 我的流程里的 BYJBZ（按 fdId/docNo 去重） */
function issuedList({ query = {}, cfg, db } = {}) {
  const c = cfg || load();
  const r = R(c);
  const I = r.issued || {};
  const own = !db;
  const d = db || dbm.open(c, { write: false });
  try {
    const book = resolveBook(query.book, c);
    const reK = new RegExp(r.resultDocNoPattern);
    const doneRe = new RegExp(I.statusDonePattern || '$^');
    const paths = issuedPaths(c);
    const hist = readJsonSafe(paths.issued, { forms: [] });
    const myflow = readJsonSafe(paths.myflow, { rows: [] });
    const flows = (myflow.rows || []).filter((f) => f && (reK.test(String(f.docNo || '')) || String(f.title || '').indexOf(I.titlePattern || '') >= 0));
    const flowByNo = new Map();
    const flowByFd = new Map();
    for (const f of flows) {
      if (f.docNo) flowByNo.set(String(f.docNo), f);
      if (f.fdId) flowByFd.set(String(f.fdId), f);
    }
    const recRows = d.prepare("SELECT * FROM v3_oa_reserve WHERE status IN ('pending','saved') ORDER BY id DESC").all();
    const recByFd = new Map();
    const recByNo = new Map();
    for (const rec of recRows) {
      if (rec.oa_fd_id) recByFd.set(String(rec.oa_fd_id), rec);
      if (rec.oa_doc_no) recByNo.set(String(rec.oa_doc_no), rec);
    }
    const items = [];
    const seenNos = new Set();
    const seenFd = new Set();

    // ① 历史已补（reserve_issued.json；状态优先取 OA 我的流程同名单据）
    for (const f of (hist.forms || [])) {
      const no = String(f.docNo || '');
      if (!no) continue;
      const flow = flowByNo.get(no);
      const rowCount = Number.isFinite(Number(f.itemCount)) ? Number(f.itemCount) : ((f.items || []).length || null);
      items.push({
        key: 'hist:' + no, docNo: no, displayNo: no,
        date: String(f.createTime || '').slice(0, 10) || null,
        amountCents: formCents(f), amountText: formCents(f) == null ? '--' : yuanText(formCents(f)),
        rowCount, sourceDocNos: [], sourceText: rowCount ? `历史已补 ${rowCount} 张单据` : '历史已补',
        statusText: (flow && flow.status) || f.status || I.doneStatusLabel || '',
        from: 'history', fdId: f.fdId || (flow && flow.fdId) || null,
      });
      seenNos.add(no);
      if (f.fdId) seenFd.add(String(f.fdId));
    }

    // ② 本表发起记录（pending / saved；saved 后若 OA 已有同 fdId 的流程则带上流程状态）
    for (const rec of recRows) {
      const flow = (rec.oa_fd_id && flowByFd.get(String(rec.oa_fd_id))) || (rec.oa_doc_no && flowByNo.get(String(rec.oa_doc_no))) || null;
      const no = rec.oa_doc_no || (flow && flow.docNo) || '';
      if (no && seenNos.has(no)) continue;
      if (rec.oa_fd_id && seenFd.has(String(rec.oa_fd_id))) continue;
      if (book && rec.book && rec.book !== book) continue;
      const srcs = parseList(rec.doc_nos);
      items.push({
        key: 'rec:' + rec.id, docNo: no, displayNo: no || I.draftLabel || '',
        date: String(rec.created_at || '').slice(0, 10) || null,
        amountCents: rec.total_cents, amountText: yuanText(rec.total_cents), rowCount: rec.row_count,
        sourceDocNos: srcs, sourceText: srcs.join('、'),
        statusText: (flow && flow.status) || (rec.status === 'pending' ? '发起中' : (I.draftStatusLabel || '')),
        from: 'record', fdId: rec.oa_fd_id || null,
      });
      if (no) seenNos.add(no);
      if (rec.oa_fd_id) seenFd.add(String(rec.oa_fd_id));
    }

    // ③ OA 我的流程里其余 BYJBZ（历史快照里有、reserve_issued.json 没有的；例如手工发起尚未抓回历史的）
    for (const flow of flows) {
      const no = String(flow.docNo || '');
      if (no && seenNos.has(no)) continue;
      if (flow.fdId && seenFd.has(String(flow.fdId))) continue;
      const rec = recByFd.get(String(flow.fdId || '')) || (no ? recByNo.get(no) : null);
      if (rec && rec.book && book && rec.book !== book) continue;
      if (rec && book && !rec.book) { /* 无账簿记录不按账簿过滤 */ }
      const tm = String(flow.title || '').match(/([\d,]+\.\d{2})元/);
      const cents = tm ? Math.round(Number(tm[1].replace(/,/g, '')) * 100) : null;
      const srcs = rec ? parseList(rec.doc_nos) : [];
      items.push({
        key: 'flow:' + (flow.fdId || no), docNo: no, displayNo: no || I.draftLabel || '',
        date: String(flow.createTime || '').slice(0, 10) || null,
        amountCents: cents, amountText: cents == null ? '--' : yuanText(cents), rowCount: rec ? rec.row_count : null,
        sourceDocNos: srcs, sourceText: srcs.length ? srcs.join('、') : '—',
        statusText: String(flow.status || '') || '审批中',
        from: 'flow', fdId: flow.fdId || null,
      });
      if (no) seenNos.add(no);
      if (flow.fdId) seenFd.add(String(flow.fdId));
    }

    items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return { book, items };
  } finally { if (own) try { d.close(); } catch (e) { /* ignore */ } }
}

function resolvePicked(cand, keys) {
  const items = (cand && cand.items) || [];
  const picked = [];
  for (const k of keys) {
    const v = items.find((x) => x.id === k);
    if (!v || v.status !== 'pending' || !(v.docs || []).length) {
      throw err('BAD_INPUT', `候选 ${k} 已失效或不在当前项目（可能已忽略/已补/状态变了），请刷新后重选`);
    }
    picked.push(v);
  }
  return picked;
}

/** 预览（不落库、不写 OA）：勾选凭证 → 主表 + 明细行（业务日期升序）+ 校验/警告 */
function buildPreview(body, cfg) {
  const r = R(cfg);
  const b = body || {};
  const keys = normalizeKeys(b.voucherKeys != null ? b.voucherKeys : b.ids);
  if (!keys.length) throw err('BAD_INPUT', '请先勾选至少一张待补凭证');
  const book = resolveBook(b.book, cfg);
  const cand = candidatesOf(book);
  const picked = resolvePicked(cand, keys);

  const bookSet = new Set(picked.map((v) => v.book).filter(Boolean));
  const bk = [...bookSet][0] || book || null;
  const warnings = [];
  const checks = [];
  let ok = true;
  checks.push({ name: '同一项目', pass: bookSet.size <= 1, detail: bookSet.size <= 1 ? (bk ? (picked[0].bookLabel || bk) : '—') : `勾选的凭证跨了 ${bookSet.size} 个项目` });
  if (bookSet.size > 1) { ok = false; warnings.push('备用金补足表按项目分开做：勾选的凭证跨了多个项目，请只选同一项目'); }

  const dept = (r.departments || {})[bk] || null;
  checks.push({ name: '所属部门映射', pass: !!dept, detail: dept ? dept.name : `账簿 ${bk || '（未指定）'} 未配置` });
  if (!dept) { ok = false; warnings.push(`账簿 ${bk || '（未指定）'} 还没有配置补足表的所属部门（config/rules/oa-reserve.json#departments）`); }

  let rows = [];
  for (const v of picked) for (const d of (v.docs || [])) rows.push(docRow(v, d));
  rows = sortRows(rows).map((x, i) => ({ ...x, seq: i + 1 }));

  const missingFd = rows.filter((x) => !x.fdId || !x.title);
  checks.push({ name: '单据可关联（有 fdId 与标题）', pass: missingFd.length === 0, detail: missingFd.length ? `${missingFd.length} 张缺失` : `${rows.length} 张齐全` });
  if (missingFd.length) { ok = false; warnings.push(`有 ${missingFd.length} 张单据缺少 OA 流程主键/标题，无法写关联文档：${missingFd.slice(0, 3).map((x) => x.docNo || x.fdId || '?').join('、')}${missingFd.length > 3 ? ' 等' : ''}`); }

  const badKind = rows.filter((x) => !x.kind);
  checks.push({ name: '业务类别', pass: badKind.length === 0, detail: badKind.length ? `${badKind.length} 行缺失` : '齐全' });
  if (badKind.length) { ok = false; warnings.push(`有 ${badKind.length} 张单据识别不出业务类别（差旅/招待/车辆/零星费用报销）：${badKind.slice(0, 3).map((x) => x.docNo).join('、')}${badKind.length > 3 ? ' 等' : ''}`); }

  const totalCents = rows.reduce((s, x) => s + Number(x.amountCents || 0), 0);
  checks.push({ name: '明细行', pass: rows.length > 0 && totalCents > 0, detail: `${rows.length} 行 / ¥${yuanText(totalCents)}` });
  if (!rows.length) { ok = false; warnings.push('勾选的凭证没有可发起的待补单据'); }
  if (rows.length && totalCents <= 0) { ok = false; warnings.push('明细金额合计为 0，不能发起'); }

  const payDates = rows.map((x) => x.payDate).filter(Boolean).sort();
  const periodFrom = payDates[0] || '';
  const periodTo = payDates[payDates.length - 1] || '';
  const missingPay = rows.filter((x) => !x.payDate || !x.date);
  checks.push({ name: '业务日期 / 付款日期', pass: missingPay.length === 0, detail: missingPay.length ? `${missingPay.length} 行缺失` : `${periodFrom} ~ ${periodTo}` });
  if (missingPay.length) warnings.push(`有 ${missingPay.length} 行缺少业务日期或付款日期，支出期间起止按已有日期取（${periodFrom || '--'} ~ ${periodTo || '--'}）`);

  const main = {
    date: today(), unit: r.unit, dept,
    periodFrom, periodTo, totalCents, totalText: yuanText(totalCents),
  };
  return {
    ok, book: bk, bookLabel: (picked[0] && picked[0].bookLabel) || bk,
    voucherKeys: picked.map((v) => v.id),
    voucherNos: picked.map((v) => `${v.period} 记-${v.voucherNo}`),
    voucherCount: picked.length, rowCount: rows.length,
    rows, totals: { amountCents: totalCents, amountText: yuanText(totalCents), rowCount: rows.length, voucherCount: picked.length },
    main, checks, warnings,
  };
}

/** 读结果文件把 pending 收尾（saved/failed），超时未回执标记 failed */
function reconcile(cfg) {
  const c = cfg || load();
  const r = R(c);
  const d = dirs();
  let pend = [];
  const db0 = dbm.open(c, { write: false });
  try { pend = db0.prepare("SELECT id, created_at FROM v3_oa_reserve WHERE status = 'pending' ORDER BY id").all(); }
  finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!pend.length) return;
  const ups = [];
  const nowMs = Date.now();
  for (const row of pend) {
    const file = path.join(d.results, `result_${row.id}.json`);
    let j = null;
    if (fs.existsSync(file)) {
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* 可能写到一半，下轮再读 */ }
    }
    if (j && (j.status === 'saved' || j.status === 'failed')) {
      ups.push({ id: row.id, status: j.status, fdId: j.fdId || null, docNo: j.docNo || null, error: j.error || null });
      continue;
    }
    const t0 = Date.parse(String(row.created_at || '').replace(' ', 'T'));
    const staleMs = Number(r.staleMinutes || 15) * 60000;
    if (Number.isFinite(t0) && nowMs - t0 > staleMs) {
      ups.push({ id: row.id, status: 'failed', fdId: null, docNo: null, error: `发起超时：${r.staleMinutes} 分钟内没有收到填表结果（脚本可能中断，请先到 OA 草稿箱核对再决定是否重发）` });
    }
  }
  if (!ups.length) return;
  withWriteTx((db) => {
    const up = db.prepare("UPDATE v3_oa_reserve SET status=?, oa_fd_id=COALESCE(?, oa_fd_id), oa_doc_no=COALESCE(?, oa_doc_no), error=?, finished_at=? WHERE id=? AND status='pending'");
    const at = now();
    for (const u of ups) {
      up.run(u.status, u.fdId, u.docNo, u.error, at, u.id);
      logOperation(db, { operationType: 'oa_reserve.result', objectType: 'oa_reserve', objectId: String(u.id), before: { status: 'pending' }, after: u });
    }
  });
}

function markFailed(cfg, id, message) {
  try {
    withWriteTx((db) => {
      db.prepare("UPDATE v3_oa_reserve SET status='failed', error=?, finished_at=? WHERE id=? AND status='pending'").run(String(message).slice(0, 500), now(), id);
      logOperation(db, { operationType: 'oa_reserve.failed', objectType: 'oa_reserve', objectId: String(id), before: { status: 'pending' }, after: { status: 'failed', error: message } });
    });
  } catch (e) { /* 标记失败本身出错不掩盖原始异常 */ }
}

/** GET /api/v3/oa-reserve/context —— 候选单据行 + 发起记录 + 已发起（当前账簿） */
function context({ query = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  reconcile(c);
  const book = resolveBook(query.book, c);
  const cand = candidatesOf(book);
  const items = (cand && cand.items) || [];
  const docs = [];
  for (const v of items) {
    if (v.status !== 'pending') continue;
    for (const d of (v.docs || [])) docs.push(docRow(v, d));
  }
  const pendingItems = items.filter((x) => x.status === 'pending');
  const counts = {
    vouchers: pendingItems.length,
    docs: docs.length,
    cents: pendingItems.reduce((s, x) => s + Number(x.totalCents || 0), 0),
    skipped: items.filter((x) => x.status === 'skip' || x.skipped).length,
    issued: items.filter((x) => x.status === 'issued').length,
    nolink: Number((cand && cand.counts && (cand.counts.unlinked || cand.counts.nolink)) || 0),
  };
  const db = dbm.open(c, { write: false });
  try {
    const bk = book ? ((c.books.books || []).find((b) => b.key === book) || null) : null;
    const dept = book ? ((r.departments || {})[book] || null) : null;
    return {
      book, bookLabel: (bk && (bk.label || bk.short)) || null,
      docs,
      counts: { ...counts, centsText: yuanText(counts.cents) },
      records: listRecords(db, book, r.list.recordsLimit),
      issued: issuedList({ query: { book }, cfg: c, db }).items,
      dept: dept ? { id: dept.id, name: dept.name } : null,
      deptReady: book ? !!dept : Object.keys(r.departments || {}).length > 0,
    };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** GET /api/v3/oa-reserve/list —— 发起记录（可按 book 过滤） */
function list({ query = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  reconcile(c);
  const book = resolveBook(query.book, c);
  const db = dbm.open(c, { write: false });
  try { return { items: listRecords(db, book, r.list.recordsLimit) }; }
  finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** POST /api/v3/oa-reserve/preview —— 预览（不落库、不写 OA） */
function preview({ body = {}, cfg } = {}) {
  const c = cfg || load();
  reconcile(c);
  return buildPreview(body || {}, c);
}

/** POST /api/v3/oa-reserve/apply —— 发起备用金补足表：填表 + 关联文档 + 签章 + 暂存 OA 草稿箱 */
async function apply({ body = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  const b = body || {};
  const view = buildPreview(b, c);
  if (!view.ok) {
    const reasons = [...view.warnings, ...(view.checks || []).filter((x) => !x.pass).map((x) => `${x.name}（${x.detail}）`)];
    throw err('BAD_INPUT', '明细校验未通过，不能发起：' + (Array.from(new Set(reasons)).join('；') || '请核对明细'));
  }
  reconcile(c);
  const book = view.book || resolveBook(b.book, c);

  const db0 = dbm.open(c, { write: false });
  let busy;
  try { busy = db0.prepare("SELECT id FROM v3_oa_reserve WHERE status = 'pending' ORDER BY id DESC LIMIT 1").get() || null; }
  finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (busy) throw err('BUSY', `上一张备用金补足表（#${busy.id}）还在发起中，请等它完成后刷新再看`);

  const at = now();
  const totalCents = view.totals.amountCents;
  const docNos = view.rows.map((x) => x.docNo);
  const voucherNos = view.voucherNos;

  const id = withWriteTx((db) => {
    const info = db.prepare(`INSERT INTO v3_oa_reserve
      (book, voucher_keys, voucher_nos, doc_nos, total_cents, row_count, status, created_at)
      VALUES (?,?,?,?,?,?,'pending',?)`)
      .run(book, JSON.stringify(view.voucherKeys), JSON.stringify(voucherNos), JSON.stringify(docNos), totalCents, view.rows.length, at);
    const rid = Number(info.lastInsertRowid);
    logOperation(db, {
      operationType: 'oa_reserve.apply', objectType: 'oa_reserve', objectId: String(rid), before: null,
      after: { book, voucherKeys: view.voucherKeys, docNos, rowCount: view.rows.length, totalCents },
    });
    return rid;
  });

  const d = dirs();
  fs.mkdirSync(d.in, { recursive: true });
  fs.mkdirSync(d.results, { recursive: true });
  const inFile = path.join(d.in, `${id}.json`);
  const resultFile = path.join(d.results, `result_${id}.json`);
  const F = r.fields;
  const payload = {
    id, templateId: r.templateId, addUrl: r.addUrl, signFdAttId: r.signFdAttId || '',
    resultFile, docNoPattern: r.resultDocNoPattern,
    handler: r.handler || null,
    fields: {
      main: F.main, detailTable: F.detailTable, detailTableKey: F.detailTableKey, detail: F.detail,
      unit: r.unit, dept: view.main.dept,
      values: { date: view.main.date, periodFrom: view.main.periodFrom, periodTo: view.main.periodTo },
      totalText: view.main.totalText,
    },
    rows: view.rows.map((x) => ({
      date: x.date || '', person: x.person || '', summary: x.summary || '', payDate: x.payDate || '',
      amount: yuan(x.amountCents), kind: x.kind || '', docNo: x.docNo || '', fdId: x.fdId || '', title: x.title || '',
    })),
    meta: {
      book, voucherKeys: view.voucherKeys, voucherNos, docNos,
      totalCents, rowCount: view.rows.length, totalText: view.main.totalText,
      periodFrom: view.main.periodFrom, periodTo: view.main.periodTo,
    },
  };
  fs.writeFileSync(inFile, JSON.stringify(payload, null, 1), 'utf8');
  const logFile = path.join(d.results, `run_${id}.log`);

  let pid = null;
  let outFd = null;
  try {
    outFd = fs.openSync(logFile, 'a');
    const child = spawnImpl(process.execPath, [FILL_TOOL, inFile], { cwd: APP, detached: true, stdio: ['ignore', outFd, outFd], windowsHide: true });
    if (child && typeof child.on === 'function') child.on('exit', () => { try { fs.closeSync(outFd); } catch (e) { /* ignore */ } });
    if (child && typeof child.unref === 'function') child.unref();
    pid = (child && child.pid) || null;
  } catch (e) {
    if (outFd != null) { try { fs.closeSync(outFd); } catch (e2) { /* ignore */ } }
    markFailed(c, id, '启动填表脚本失败：' + ((e && e.message) || e));
    throw err('NO_TOOL', '启动填表脚本失败：' + ((e && e.message) || e));
  }

  return {
    ok: true, id, status: 'pending', pid, logFile,
    record: recordOut({
      id, book, voucher_keys: JSON.stringify(view.voucherKeys), voucher_nos: JSON.stringify(voucherNos), doc_nos: JSON.stringify(docNos),
      total_cents: totalCents, row_count: view.rows.length, status: 'pending', created_at: at,
    }),
    hint: '填表脚本已在后台启动（打开 OA 补足表新增页 → 填表/关联 → 签章 → 暂存草稿箱，约 30–60 秒）。请保持 Chrome 开着 OA，页面会自动刷新结果。',
  };
}

module.exports = {
  context, list, preview, apply, reconcile, buildPreview, issued: issuedList,
  _internals: { dirs, normalizeKeys, resolvePicked, candidatesOf, issuedList, issuedPaths, recordOut, sortRows },
  _setSpawnForTest, _setCandidatesForTest, _setIssuedPathsForTest,
};
