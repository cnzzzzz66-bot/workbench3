'use strict';
/**
 * OA 流程「经办人甲」页签（2026-12-31 用户需求新建）
 *
 * 用户口径（2026-12-31）：
 *   ① 经办人甲从流程类型筛选片移到 OA 流程页签：单据 / 税金 / 收款 / 借款 / 豁免 / 经办人甲；
 *   ② 页签下列经办人甲零星报销单（安措费，LFRLXFYBXD(ACF) 系列，单号正则见 oa-operator_a.json#docNo）；
 *   ③ 勾选单据 → 读单据 OA 表单里的发票文件（附件）→ 解析发票明细；
 *   ④ 每行含税金额 = 源发票行价税合计(金额+税额) × 1.5（四舍五入到分）；数量不变；单价 = 金额÷数量 截断 2 位；
 *      不含税 = round(金额/1.13, 2)；税额 = 金额 − 不含税；税率固定 13%（口径见 oa-operator_a.json）；
 *   ⑤ 多张单据合并为一张「开票申请表（经办人甲）」，点发起 → spawn tools/oa_operator_a_fill.js
 *      （CDP 新开标签页 → 填表 → 回读校验 → 签章 → 暂存 OA 草稿箱），只暂存不提交；
 *   ⑥ 发起记录落 v3_oa_operator_a（pending → saved/failed）；pending 超过 oa-operator_a.json#staleMinutes 判失败。
 *
 * 纯计算在 domain/rules/operator_a.js；发票 PDF 解析在 lib/operator_a_invoice.js。
 * 写接口默认受 action gate 保护（body.trigger==='ui' 才执行）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { withWriteTx, now, logOperation, err, cfg: coreCfg } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');
const { calcLines } = require('../domain/rules/operator_a');
const { parseInvoice } = require('../lib/operator_a_invoice');

const APP = path.resolve(__dirname, '..', '..');
const FILL_TOOL = path.join(APP, 'tools', 'oa_operator_a_fill.js');

let spawnImpl = spawn;
function _setSpawnForTest(fn) { spawnImpl = fn || spawn; }
let fetchHook = null;
/** 测试注入：读单据发票文件（不连 CDP）；返回 { files: [{attFd,name,buffer}] } */
function _setFetchForTest(fn) { fetchHook = fn || null; }
let issuedPathsHook = null;
let issuedRefreshHook = null;
/** 测试注入：oa_myflow.json / oa_form.json 快照路径与刷新替身（不连 OA） */
function _setIssuedPathsForTest(p) { issuedPathsHook = p || null; }
function _setIssuedRefreshForTest(fn) { issuedRefreshHook = fn || null; }
function issuedPaths(cfg) {
  const c = cfg || load();
  const base = c.root || APP;
  const p = issuedPathsHook || {};
  return {
    myflow: p.myflow || path.join(base, 'data', 'oa_myflow.json'),
    form: p.form || path.join(base, 'data', 'oa', 'oa_form.json'),
  };
}
function readJsonSafe(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } }

function dirs() {
  const base = process.env.WB_OPERATOR_A_DIR || path.join(APP, 'data', 'oa_operator_a');
  return {
    base,
    files: path.join(base, 'files'),
    cache: path.join(base, 'cache'),
    in: path.join(base, 'in'),
    results: path.join(base, 'results'),
  };
}

const pad2 = (n) => String(n).padStart(2, '0');
const yuan2 = (v) => (Number(v) || 0).toFixed(2);
const yuan = (cents) => (Number(cents || 0) / 100).toFixed(2);
const yuanText = (cents) => yuan(cents).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const toCents = (v) => Math.round(Number(v || 0) * 100);
const text = (v) => String(v == null ? '' : v).trim();

function R(cfg) {
  const c = cfg || load();
  const r = c.rules && c.rules.oaOperatorA;
  if (!r) throw err('INTERNAL', '缺少配置 rules/oa-operator_a.json');
  return r;
}

function normalizeIds(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',');
  const out = [];
  for (const x of arr) {
    const n = Number(x);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** 校验并取源单据（顺序与入参一致） */
function resolveDocs(db, docIds, cfg) {
  const r = R(cfg);
  const scope = (cfg.rules.status && cfg.rules.status.inScopeCode) || 'in_scope';
  const re = new RegExp(r.docNo.pattern);
  const rows = [];
  for (const id of docIds) {
    const d = db.prepare('SELECT id, doc_no, title, project, business_date, amount_cents, fd_id, process_type, business_scope FROM oa_document WHERE id = ?').get(id);
    if (!d) throw err('BAD_INPUT', `单据不存在：${id}`);
    if (d.process_type !== r.processType || !re.test(String(d.doc_no || ''))) {
      throw err('BAD_INPUT', `${d.doc_no || id} 不是经办人甲零星报销单，不能发起开票申请`);
    }
    if (d.business_scope !== scope) throw err('BAD_INPUT', `${d.doc_no} 不在范围内，不能发起开票申请`);
    if (!text(d.fd_id)) throw err('BAD_INPUT', `${d.doc_no} 缺少 OA 流程主键，无法读取发票文件`);
    rows.push(d);
  }
  return rows;
}

function recordOut(row) {
  const parseList = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
  const docNos = parseList(row.doc_nos);
  return {
    id: row.id, book: row.book || null,
    docIds: parseList(row.doc_ids), docNos, docCount: docNos.length,
    rowCount: row.row_count,
    sourceTotalCents: row.source_total_cents, amountCents: row.amount_cents, netCents: row.net_cents, taxCents: row.tax_cents,
    sourceTotalText: yuanText(row.source_total_cents), amountText: yuanText(row.amount_cents), netText: yuanText(row.net_cents), taxText: yuanText(row.tax_cents),
    status: row.status, oaFdId: row.oa_fd_id || null, oaDocNo: row.oa_doc_no || null, error: row.error || null,
    createdAt: row.created_at, finishedAt: row.finished_at || null,
  };
}

function listRecords(db, book, limit) {
  const rows = book
    ? db.prepare('SELECT * FROM v3_oa_operator_a WHERE book = ? ORDER BY id DESC LIMIT ?').all(book, limit)
    : db.prepare('SELECT * FROM v3_oa_operator_a ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(recordOut);
}

const parseCentsText = (v) => {
  const n = Number(String(v == null ? '' : v).replace(/[,，¥\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};

/** 发起记录（草稿，无 oa_doc_no）→ OA 我的流程里同金额的审批中开票申请表编号（唯一候选才认，避免误配） */
function inferRecordFlows(r, recs, myflow, forms) {
  const I = r.issued || {};
  const out = new Map();
  const reK = new RegExp(r.resultDocNoPattern);
  const doneRe = new RegExp(I.statusDonePattern || '$^');
  const used = new Set(Object.keys(I.links || {}));
  const flows = (myflow.rows || []).filter((f) => f && (reK.test(String(f.docNo || '')) || String(f.title || '').indexOf(I.titlePattern || '') >= 0));
  for (const rec of (recs || [])) {
    if (rec.oa_doc_no) continue;
    if (rec.status !== 'saved' && rec.status !== 'pending') continue;
    const amt = Number(rec.amount_cents);
    const cands = flows.filter((f) => {
      const no = String(f.docNo || '');
      if (!no || used.has(no)) return false;
      if (doneRe.test(String(f.status || ''))) return false;
      const fm = forms[f.fdId];
      const raw = fm && fm.fields ? fm.fields[I.amountFieldLabel] : null;
      return parseCentsText(raw) === amt;
    });
    if (cands.length === 1) { out.set(rec.id, String(cands[0].docNo)); used.add(String(cands[0].docNo)); }
  }
  return out;
}

/** 源单据编号 → 对应开票申请表编号（历史映射见 oa-operator_a.json#issued.links；本次已发起的取发起记录/审批中单） */
function linkMapOf(db, cfg) {
  const r = R(cfg);
  const map = new Map();
  const I = r.issued || {};
  for (const [kpsq, arr] of Object.entries(I.links || {})) for (const dn of arr) map.set(String(dn), kpsq);
  const paths = issuedPaths(cfg);
  const myflow = readJsonSafe(paths.myflow, { rows: [] });
  const forms = (readJsonSafe(paths.form, { forms: {} }).forms) || {};
  const recs = db.prepare("SELECT id, doc_nos, oa_doc_no, amount_cents, status FROM v3_oa_operator_a WHERE status IN ('saved','pending') ORDER BY id").all();
  const inferred = inferRecordFlows(r, recs, myflow, forms);
  for (const rec of recs) {
    let arr = [];
    try { arr = JSON.parse(rec.doc_nos) || []; } catch (e) { /* ignore */ }
    const label = rec.oa_doc_no || inferred.get(rec.id) || I.draftLabel || '';
    for (const dn of arr) map.set(String(dn), label);
  }
  return map;
}

/** 开票申请表编号 → 源单据编号（反向映射） */
function inverseLinks(r, recs, inferred) {
  const inv = new Map();
  const I = r.issued || {};
  for (const [kpsq, arr] of Object.entries(I.links || {})) inv.set(kpsq, arr.slice());
  for (const rec of recs || []) {
    const no = rec.oa_doc_no || (inferred && inferred.get(rec.id));
    if (!no) continue;
    let arr = [];
    try { arr = JSON.parse(rec.doc_nos) || []; } catch (e) { /* ignore */ }
    if (arr.length) inv.set(no, arr);
  }
  return inv;
}

function issuedList({ query = {}, cfg, db } = {}) {
  const c = cfg || load();
  const r = R(c);
  const I = r.issued || {};
  const own = !db;
  const d = db || dbm.open(c, { write: false });
  try {
    const scope = (c.rules.status && c.rules.status.inScopeCode) || 'in_scope';
    const book = resolveBook(query.book, c);
    const reK = new RegExp(r.resultDocNoPattern);
    const doneRe = new RegExp(I.statusDonePattern || '$^');
    const paths = issuedPaths(c);
    const myflow = readJsonSafe(paths.myflow, { rows: [] });
    const forms = (readJsonSafe(paths.form, { forms: {} }).forms) || {};
    const flowByNo = new Map();
    for (const x of (myflow.rows || [])) if (x && x.docNo) flowByNo.set(String(x.docNo), x);
    const recRows = d.prepare("SELECT * FROM v3_oa_operator_a WHERE status IN ('pending','saved') ORDER BY id DESC").all();
    const recByFd = new Map();
    const recByNo = new Map();
    for (const rec of recRows) {
      if (rec.oa_fd_id) recByFd.set(String(rec.oa_fd_id), rec);
      if (rec.oa_doc_no) recByNo.set(String(rec.oa_doc_no), rec);
    }
    const inferred = inferRecordFlows(r, recRows, myflow, forms);
    const inv = inverseLinks(r, recRows, inferred);
    const items = [];
    const seenNos = new Set();
    const seenFd = new Set();
    const kpsqDocs = book
      ? d.prepare('SELECT id, doc_no, title, project, business_date, amount_cents, fd_id FROM oa_document WHERE process_type = ? AND business_scope = ? AND project = ? ORDER BY business_date DESC, id DESC').all(r.processType, scope, book)
      : d.prepare('SELECT id, doc_no, title, project, business_date, amount_cents, fd_id FROM oa_document WHERE process_type = ? AND business_scope = ? ORDER BY business_date DESC, id DESC').all(r.processType, scope);
    for (const doc of kpsqDocs) {
      if (!reK.test(String(doc.doc_no || ''))) continue;
      const rec = recByNo.get(doc.doc_no) || recByFd.get(String(doc.fd_id || ''));
      const flow = flowByNo.get(doc.doc_no);
      let srcs = inv.get(doc.doc_no) || [];
      if (rec) { try { const a = JSON.parse(rec.doc_nos) || []; if (a.length) srcs = a; } catch (e) { /* ignore */ } }
      items.push({
        key: 'doc:' + doc.id, docNo: doc.doc_no, displayNo: doc.doc_no,
        date: doc.business_date || (flow && String(flow.createTime || '').slice(0, 10)) || null,
        amountCents: doc.amount_cents, amountText: doc.amount_cents == null ? '--' : yuanText(doc.amount_cents),
        sourceDocNos: srcs, statusText: (flow && flow.status) || I.doneStatusLabel || '', from: 'local', fdId: doc.fd_id || null,
      });
      seenNos.add(doc.doc_no);
      if (doc.fd_id) seenFd.add(String(doc.fd_id));
    }
    for (const rec of recRows) {
      if (rec.oa_doc_no && seenNos.has(rec.oa_doc_no)) continue;
      if (rec.oa_fd_id && seenFd.has(String(rec.oa_fd_id))) continue;
      if (!rec.oa_doc_no && inferred.get(rec.id)) continue;   // 草稿已提交成审批中的单 → 由 flow 项代表（含来源单据）
      if (book && rec.book && rec.book !== book) continue;
      let srcs = [];
      try { srcs = JSON.parse(rec.doc_nos) || []; } catch (e) { /* ignore */ }
      const flow = rec.oa_doc_no ? flowByNo.get(rec.oa_doc_no) : null;
      items.push({
        key: 'rec:' + rec.id, docNo: rec.oa_doc_no || '', displayNo: rec.oa_doc_no || I.draftLabel || '',
        date: String(rec.created_at || '').slice(0, 10) || null,
        amountCents: rec.amount_cents, amountText: yuanText(rec.amount_cents), sourceDocNos: srcs,
        statusText: (flow && flow.status) || (rec.status === 'pending' ? '发起中' : (I.draftStatusLabel || '')), from: 'record', fdId: rec.oa_fd_id || null,
      });
      if (rec.oa_doc_no) seenNos.add(rec.oa_doc_no);
      if (rec.oa_fd_id) seenFd.add(String(rec.oa_fd_id));
    }
    for (const flow of (myflow.rows || [])) {
      if (!flow) continue;
      const no = String(flow.docNo || '');
      const title = String(flow.title || '');
      if (!reK.test(no) && title.indexOf(I.titlePattern || '') < 0) continue;
      const status = String(flow.status || '');
      if (doneRe.test(status)) continue;
      if (no && seenNos.has(no)) continue;
      if (flow.fdId && seenFd.has(String(flow.fdId))) continue;
      const f = forms[flow.fdId] || null;
      const amtRaw = f && f.fields ? f.fields[I.amountFieldLabel] : null;
      const cents = parseCentsText(amtRaw);
      const srcs = inv.get(no) || [];
      items.push({
        key: 'flow:' + (flow.fdId || no), docNo: no, displayNo: no || I.draftLabel || '',
        date: String(flow.createTime || flow.createdTime || '').slice(0, 10) || (f && f.fields && f.fields['日期']) || null,
        amountCents: cents, amountText: cents == null ? '--' : yuanText(cents), sourceDocNos: srcs,
        statusText: status || '审批中', from: 'flow', fdId: flow.fdId || null,
      });
      if (no) seenNos.add(no);
    }
    items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return { book, items };
  } finally { if (own) try { d.close(); } catch (e) { /* ignore */ } }
}

/** POST /api/v3/oa-operator_a/issued-refresh —— 刷新 OA 我的流程快照，抓审批中（未结束）的开票申请表金额 */
async function refreshIssued({ body = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  const b = body || {};
  if (issuedRefreshHook) return issuedRefreshHook({ body: b, cfg: c });
  require('../gateway/runtime').assertNoExternal();
  const I = r.issued || {};
  const paths = issuedPaths(c);
  let myflowOk = false;
  try {
    const tool1 = path.join(APP, 'tools', 'fetch_oa_myflow.js');
    const a1 = spawnSync(process.execPath, [tool1, '--apply', '--pages=2', '--merge'], { cwd: APP, encoding: 'utf8', timeout: 90000, maxBuffer: 8 * 1024 * 1024 });
    myflowOk = a1.status === 0;
  } catch (e) { /* 快照刷新失败时沿用旧快照 */ }
  const myflow = readJsonSafe(paths.myflow, { rows: [] });
  const forms = (readJsonSafe(paths.form, { forms: {} }).forms) || {};
  const doneRe = new RegExp(I.statusDonePattern || '$^');
  const reK = new RegExp(r.resultDocNoPattern);
  const want = [];
  for (const flow of (myflow.rows || [])) {
    if (!flow || !flow.fdId) continue;
    const no = String(flow.docNo || '');
    const title = String(flow.title || '');
    if (!reK.test(no) && title.indexOf(I.titlePattern || '') < 0) continue;
    if (doneRe.test(String(flow.status || ''))) continue;
    const f = forms[flow.fdId];
    if (!f || !(f.fields && f.fields[I.amountFieldLabel])) want.push(flow.fdId);
  }
  let formsFetched = 0;
  if (want.length) {
    try {
      const tool2 = path.join(APP, 'backend', 'fetchers', 'oa', 'form.js');
      const a2 = spawnSync(process.execPath, [tool2, '--fd=' + want.join(','), '--force'], { cwd: APP, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      formsFetched = a2.status === 0 ? want.length : 0;
    } catch (e) { /* 抓取失败不阻断列表 */ }
  }
  const out = issuedList({ query: b, cfg: c });
  return { ...out, refreshed: { myflowOk, formsFetched } };
}

function cachePathOf(fdId) { return path.join(dirs().cache, `${fdId}.json`); }

function readCache(fdId) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePathOf(fdId), 'utf8'));
    return j && Array.isArray(j.rows) && j.rows.length ? j : null;
  } catch (e) { return null; }
}

/** 源单据清单（按当前账簿过滤；带缓存摘要与是否已发起） */
function listSourceDocs(db, book, cfg) {
  const r = R(cfg);
  const scope = (cfg.rules.status && cfg.rules.status.inScopeCode) || 'in_scope';
  const re = new RegExp(r.docNo.pattern);
  const rows = book
    ? db.prepare(`SELECT id, doc_no, title, project, business_date, amount_cents, fd_id,
        (SELECT field_value FROM oa_document_field f WHERE f.oa_id = oa_document.id AND f.field_name = ? LIMIT 1) AS purpose
        FROM oa_document WHERE process_type = ? AND business_scope = ? AND project = ? ORDER BY business_date DESC, id DESC`).all(r.purposeField, r.processType, scope, book)
    : db.prepare(`SELECT id, doc_no, title, project, business_date, amount_cents, fd_id,
        (SELECT field_value FROM oa_document_field f WHERE f.oa_id = oa_document.id AND f.field_name = ? LIMIT 1) AS purpose
        FROM oa_document WHERE process_type = ? AND business_scope = ? ORDER BY business_date DESC, id DESC`).all(r.purposeField, r.processType, scope);
  const links = linkMapOf(db, cfg);
  return rows
    .filter((d) => re.test(String(d.doc_no || '')) && text(d.fd_id))
    .slice(0, r.list.limit)
    .map((d) => {
      const cached = readCache(d.fd_id);
      const issuedDocNo = links.get(String(d.doc_no)) || null;
      return {
        id: d.id, docNo: d.doc_no, title: d.title || '', date: d.business_date || null,
        amountCents: d.amount_cents, amountText: yuanText(d.amount_cents),
        purpose: d.purpose || '', project: d.project || null, fdId: d.fd_id,
        issuedDocNo,
        initiated: !!issuedDocNo,
        cache: cached ? {
          rows: cached.rows.length, invoiceCount: (cached.invoices || []).length,
          totalWithTax: cached.totalWithTax, fetchedAt: cached.fetchedAt || null,
          docAmountMatches: cached.docAmountMatches !== false,
        } : null,
      };
    });
}

/** 把 OA 附件读取结果换成发票文件列表（CDP 或测试替身） */
async function readInvoiceFiles(doc, cfg) {
  const r = R(cfg);
  if (fetchHook) {
    const got = await fetchHook({ doc });
    const files = (got && got.files) || [];
    if (!files.length) throw err('NO_INVOICE_FILE', `单据 ${doc.doc_no} 的表单里没有找到发票文件`);
    return files;
  }
  require('../gateway/runtime').assertNoExternal();
  const G = require('./oa_attach_grab');
  const listed = (await G._internals.listAttachments([doc.fd_id], { waitMs: r.fetch.waitMs, onloadMs: r.fetch.onloadMs }))[doc.fd_id];
  if (!listed || listed.error) {
    throw err('OA_SUMMARY_FAILED', `读取单据 ${doc.doc_no} 的 OA 表单附件失败：${(listed && listed.error) || '无返回'}`);
  }
  const all = listed.files || [];
  if (listed.verified === false && !all.length) throw err('OA_SUMMARY_FAILED', `单据 ${doc.doc_no} 的 OA 详情页未渲染出附件，请稍后重试`);
  const judge = G._internals.invoiceJudge();
  const invs = all.filter((f) => judge(f.name).isInvoice);
  if (!invs.length) throw err('NO_INVOICE_FILE', `单据 ${doc.doc_no} 的表单里没有找到发票文件`);
  const out = [];
  for (const f of invs) {
    const got = await G._internals.downloadAttachment(f.attFd);
    out.push({ attFd: f.attFd, name: f.name, buffer: got.buffer });
  }
  return out;
}

/** 解析某张源单据表单里的发票文件（带文件缓存：cache/<fdId>.json）；返回合并后的发票明细 */
async function ensureDocParsed(doc, cfg, opt = {}) {
  const r = R(cfg);
  const d = dirs();
  const cp = cachePathOf(doc.fd_id);
  if (!opt.refresh) {
    const hit = readCache(doc.fd_id);
    if (hit && hit.docNo === doc.doc_no) return hit;
  }
  const files = await readInvoiceFiles(doc, cfg);
  fs.mkdirSync(d.files, { recursive: true });
  fs.mkdirSync(d.cache, { recursive: true });
  const invoices = [];
  const allRows = [];
  for (const f of files) {
    const buf = f.buffer;
    if (!buf || !buf.length) throw err('PARSE_FAILED', `单据 ${doc.doc_no} 的发票文件为空：${f.name || f.attFd}`);
    if (buf.slice(0, 4).toString('latin1') !== '%PDF') throw err('PARSE_FAILED', `单据 ${doc.doc_no} 的发票文件不是 PDF（图片发票暂不支持自动解析明细）：${f.name || f.attFd}`);
    const attFd = String(f.attFd || ('f' + invoices.length));
    const dirFile = path.join(d.files, String(doc.fd_id));
    fs.mkdirSync(dirFile, { recursive: true });
    const filePath = path.join(dirFile, `${attFd}.pdf`);
    try { fs.writeFileSync(filePath, buf); } catch (e) { /* 落盘失败不影响解析 */ }
    let parsed;
    try {
      parsed = parseInvoice(buf, r.invoiceParse);
    } catch (e) {
      throw err(e.code || 'PARSE_FAILED', `单据 ${doc.doc_no} 的发票文件解析失败（${f.name || attFd}）：${e.message}`);
    }
    const rows = parsed.rows.map((x) => ({ ...x, sourceDocNo: doc.doc_no }));
    invoices.push({
      attFd, fileName: f.name || '', invoiceNo: parsed.invoiceNo || null, invoiceDate: parsed.invoiceDate || null,
      rowCount: rows.length, totals: parsed.totals,
    });
    allRows.push(...rows);
  }
  if (!allRows.length) throw err('PARSE_FAILED', `单据 ${doc.doc_no} 的发票明细为空`);
  const totalWithTax = Math.round(allRows.reduce((s, x) => s + Number(x.amountWithTax || 0), 0) * 100) / 100;
  const totalCents = toCents(totalWithTax);
  const docAmountCents = doc.amount_cents == null ? null : Number(doc.amount_cents);
  const tol = Number(r.amountToleranceCents || 0);
  const docAmountMatches = docAmountCents == null ? true : Math.abs(totalCents - docAmountCents) <= tol;
  const out = {
    docId: doc.id, docNo: doc.doc_no, fdId: doc.fd_id,
    fetchedAt: now(), invoices, rows: allRows,
    totalWithTax, totalWithTaxCents: totalCents, docAmountCents, docAmountMatches,
  };
  try {
    const tmp = cp + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 1), 'utf8');
    fs.renameSync(tmp, cp);
  } catch (e) { /* 缓存写失败不影响本次结果 */ }
  return out;
}

/** 汇总预览（不落库）：勾选单据 → 发票明细 → 开票申请明细（含税 ×1.5、数量不变、单价倒推） */
async function buildPreview(body, cfg) {
  const r = R(cfg);
  const ids = normalizeIds(body && body.docIds);
  if (!ids.length) throw err('BAD_INPUT', '请先勾选至少一张经办人甲单据');
  const db = dbm.open(cfg, { write: false });
  let docs;
  try { docs = resolveDocs(db, ids, cfg); } finally { try { db.close(); } catch (e) { /* ignore */ } }
  const outDocs = [];
  const allRows = [];
  const warnings = [];
  for (const doc of docs) {
    const parsed = await ensureDocParsed(doc, cfg, { refresh: !!(body && body.refresh === true) });
    allRows.push(...parsed.rows.map((x) => ({ ...x, sourceDocNo: doc.doc_no })));
    if (!parsed.docAmountMatches) {
      warnings.push(`单据 ${doc.doc_no} 金额 ${yuanText(doc.amount_cents)} 与发票价税合计 ${yuanText(parsed.totalWithTaxCents)} 不一致（差 ${yuanText((parsed.totalWithTaxCents || 0) - Number(doc.amount_cents || 0))}），请人工核对`);
    }
    outDocs.push({
      id: doc.id, docNo: doc.doc_no, title: doc.title || '', date: doc.business_date || null,
      amountCents: doc.amount_cents, amountText: yuanText(doc.amount_cents),
      purpose: dbPurpose(doc.id, cfg) || '', fdId: doc.fd_id,
      invoices: parsed.invoices, rows: parsed.rows.length,
      totalWithTax: parsed.totalWithTax, totalWithTaxCents: parsed.totalWithTaxCents,
      docAmountMatches: parsed.docAmountMatches, fetchedAt: parsed.fetchedAt || null,
    });
  }
  const calc = calcLines(allRows, r);
  const hardBlock = outDocs.some((d) => !d.docAmountMatches);
  return {
    docs: outDocs, rows: calc.rows, totals: calc.totals, checks: calc.checks, priceGap: calc.priceGap,
    warnings, ok: calc.ok && !hardBlock,
    rate: { upliftRate: r.upliftRate, taxRate: r.taxRate, taxRateText: r.taxRateText, priceDecimals: r.priceDecimals },
  };
}

function dbPurpose(oaId, cfg) {
  try {
    const db = dbm.open(cfg, { write: false });
    try {
      const row = db.prepare('SELECT field_value FROM oa_document_field WHERE oa_id = ? AND field_name = ? LIMIT 1').get(oaId, R(cfg).purposeField);
      return row ? row.field_value : '';
    } finally { db.close(); }
  } catch (e) { return ''; }
}

/** 读结果文件把 pending 收尾（saved/failed），超时未回执标记 failed */
function reconcile(cfg) {
  const c = cfg || load();
  const r = R(c);
  const d = dirs();
  let pend = [];
  const db0 = dbm.open(c, { write: false });
  try { pend = db0.prepare("SELECT id, created_at FROM v3_oa_operator_a WHERE status = 'pending' ORDER BY id").all(); }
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
    const staleMs = Number(r.staleMinutes || 10) * 60000;
    if (Number.isFinite(t0) && nowMs - t0 > staleMs) {
      ups.push({ id: row.id, status: 'failed', fdId: null, docNo: null, error: `发起超时：${r.staleMinutes} 分钟内没有收到填表结果（脚本可能中断，请先到 OA 草稿箱核对再决定是否重发）` });
    }
  }
  if (!ups.length) return;
  withWriteTx((db) => {
    const up = db.prepare("UPDATE v3_oa_operator_a SET status=?, oa_fd_id=COALESCE(?, oa_fd_id), oa_doc_no=COALESCE(?, oa_doc_no), error=?, finished_at=? WHERE id=? AND status='pending'");
    const at = now();
    for (const u of ups) {
      up.run(u.status, u.fdId, u.docNo, u.error, at, u.id);
      logOperation(db, { operationType: 'oa_operator_a.result', objectType: 'oa_operator_a', objectId: String(u.id), before: { status: 'pending' }, after: u });
    }
  });
}

function resolveBook(qBook, cfg) {
  const k = text(qBook);
  if (!k) return null;
  const books = (cfg.books && cfg.books.books) || [];
  return books.some((b) => b.key === k) ? k : null;
}

/** GET /api/v3/oa-operator_a/context —— 源单据清单 + 发起记录（当前账簿） */
function context({ query = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  reconcile(c);
  const book = resolveBook(query.book, c);
  const db = dbm.open(c, { write: false });
  try {
    const bk = book ? ((c.books.books || []).find((b) => b.key === book) || null) : null;
    return {
      book, bookLabel: (bk && (bk.label || bk.short)) || null,
      docs: listSourceDocs(db, book, c),
      records: listRecords(db, book, r.list.recordsLimit),
      issued: issuedList({ query: { book }, cfg: c, db }).items,
      rate: { upliftRate: r.upliftRate, taxRate: r.taxRate, taxRateText: r.taxRateText },
    };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** GET /api/v3/oa-operator_a/list —— 发起记录（可按 book 过滤） */
function list({ query = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  reconcile(c);
  const book = resolveBook(query.book, c);
  const db = dbm.open(c, { write: false });
  try { return { items: listRecords(db, book, r.list.recordsLimit) }; }
  finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** POST /api/v3/oa-operator_a/preview —— 解析发票并返回预览（不落库、不写 OA） */
async function preview({ body = {}, cfg } = {}) {
  const c = cfg || load();
  reconcile(c);
  return buildPreview(body || {}, c);
}

function markFailed(cfg, id, message) {
  try {
    withWriteTx((db) => {
      db.prepare("UPDATE v3_oa_operator_a SET status='failed', error=?, finished_at=? WHERE id=? AND status='pending'").run(String(message).slice(0, 500), now(), id);
      logOperation(db, { operationType: 'oa_operator_a.failed', objectType: 'oa_operator_a', objectId: String(id), before: { status: 'pending' }, after: { status: 'failed', error: message } });
    });
  } catch (e) { /* 标记失败本身出错不掩盖原始异常 */ }
}

/** POST /api/v3/oa-operator_a/apply —— 发起开票申请表（经办人甲）：填表 + 签章 + 暂存 OA 草稿箱 */
async function apply({ body = {}, cfg } = {}) {
  const c = cfg || load();
  const r = R(c);
  const b = body || {};
  const view = await buildPreview(b, c);
  if (!view.ok) {
    const reasons = [...view.warnings];
    for (const ck of view.checks || []) if (!ck.pass) reasons.push(`${ck.name}（${ck.detail}）`);
    throw err('BAD_INPUT', '明细校验未通过，不能发起：' + (reasons.join('；') || '请核对发票明细'));
  }
  reconcile(c);
  const book = resolveBook(b.book, c);

  const db0 = dbm.open(c, { write: false });
  let busy;
  try { busy = db0.prepare("SELECT id FROM v3_oa_operator_a WHERE status = 'pending' ORDER BY id DESC LIMIT 1").get() || null; }
  finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (busy) throw err('BUSY', `上一张开票申请表（#${busy.id}）还在发起中，请等它完成后刷新再看`);

  const docIds = view.docs.map((d) => d.id);
  const docNos = view.docs.map((d) => d.docNo);
  const sourceTotalCents = view.docs.reduce((s, d) => s + Number(d.amountCents || 0), 0);
  const amountCents = toCents(view.totals.amountWithTax);
  const netCents = toCents(view.totals.amountNet);
  const taxCents = toCents(view.totals.taxAmount);
  const F = r.fields;
  const at = now();

  const rowsPayload = view.rows.map((x) => ({
    itemName: x.itemName, spec: x.spec || '', unit: x.unit || '',
    qty: String(x.qty), priceWithTax: String(x.priceWithTax), amountWithTax: yuan2(x.amountWithTax),
    taxRateText: r.taxRateText, taxAmount: yuan2(x.taxAmount), amountNet: yuan2(x.amountNet),
    sourceDocNo: x.sourceDocNo || '',
  }));

  const id = withWriteTx((db) => {
    const info = db.prepare(`INSERT INTO v3_oa_operator_a
      (book, doc_ids, doc_nos, source_total_cents, amount_cents, net_cents, tax_cents, row_count, status, created_at)
      VALUES (?,?,?,?,?,?,?,?,'pending',?)`)
      .run(book, JSON.stringify(docIds), JSON.stringify(docNos), sourceTotalCents, amountCents, netCents, taxCents, rowsPayload.length, at);
    const rid = Number(info.lastInsertRowid);
    logOperation(db, {
      operationType: 'oa_operator_a.apply', objectType: 'oa_operator_a', objectId: String(rid), before: null,
      after: { book, docNos, rowCount: rowsPayload.length, sourceTotalCents, amountCents, netCents, taxCents },
    });
    return rid;
  });

  const d = dirs();
  fs.mkdirSync(d.in, { recursive: true });
  fs.mkdirSync(d.results, { recursive: true });
  const inFile = path.join(d.in, `${id}.json`);
  const resultFile = path.join(d.results, `result_${id}.json`);
  const payload = {
    id, templateId: r.templateId, addUrl: r.addUrl, signFdAttId: r.signFdAttId || '',
    resultFile, docNoPattern: r.resultDocNoPattern,
    fields: {
      deptId: F.deptId, deptName: F.deptName, invoiceType: F.invoiceType, invoiceTypeText: r.invoiceTypeText,
      zeroFields: F.zeroFields, zeroValue: r.zeroValue,
      tableId: F.detailTable, tableKey: F.detailTableKey, detail: F.detail,
      totalWithTax: F.totalWithTax, totalNet: F.totalNet, totalTax: F.totalTax,
      totals: { withTax: yuan2(view.totals.amountWithTax), net: yuan2(view.totals.amountNet), tax: yuan2(view.totals.taxAmount) },
      dept: { id: r.department.id, name: r.department.name },
    },
    rows: rowsPayload,
    meta: {
      book, docIds, docNos, sourceTotalCents, amountCents, netCents, taxCents, rowCount: rowsPayload.length,
      amountText: yuanText(amountCents), netText: yuanText(netCents), taxText: yuanText(taxCents),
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
      id, book, doc_ids: JSON.stringify(docIds), doc_nos: JSON.stringify(docNos), row_count: rowsPayload.length,
      source_total_cents: sourceTotalCents, amount_cents: amountCents, net_cents: netCents, tax_cents: taxCents,
      status: 'pending', created_at: at,
    }),
    hint: '填表脚本已在后台启动（打开 OA 新增页填表 → 签章 → 暂存草稿箱，约 20–40 秒）。请保持 Chrome 开着 OA，页面会自动刷新结果。',
  };
}

module.exports = {
  context, list, preview, apply, reconcile, buildPreview, issued: issuedList, refreshIssued,
  _internals: { dirs, normalizeIds, resolveDocs, listSourceDocs, ensureDocParsed, resolveBook, recordOut, issuedList, linkMapOf, issuedPaths },
  _setSpawnForTest, _setFetchForTest, _setIssuedPathsForTest, _setIssuedRefreshForTest,
};
