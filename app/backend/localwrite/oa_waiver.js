'use strict';
/**
 * OA 流程「豁免」页签（2026-12-31 用户拍板新建）
 *
 * 用户口径（2026-12-31）：
 *   ① 入口：OA 流程第 5 个页签「豁免」（单据 / 税金 / 收款 / 借款 / 豁免）；
 *   ② 针对**未完结**的自有 OA 流程（待审等，OA「我的流程」快照里还没办结的），填写 OA 单据编号
 *      → 后端按单号找到 fdId → 抓 OA 单据详情（表单 / 转账单单位，只读 OA）→ 写入工作台
 *      oa_document（+ 表单字段 / 子表）+ 重算状态，像正常完结单据一样显示与处理；
 *   ③ 豁免单**不剔除任何统计口径**（照常计入未记账 / 未闭环 / 待办 / 月结等计数），不另造状态；
 *   ④ 登记记录落 v3_oa_waiver（doc_no 唯一），撤销只在单据尚无下游（发票 / 凭证 / 草稿 / 人工裁定 / 附件）时允许，
 *      同时清理该单据及其表单字段并写 operation_log 审计。
 *
 * 口径参数全部在 config/rules/oa-waiver.json（单号格式、流程状态判定正则、快照与工具路径、超时）。
 * 写接口默认干跑（apply !== true 只返回预览）；apply === true 才真正抓取并落库。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');

let fetchHook = null;
let pathsHook = null;
let reimbHook = null;
/** 测试注入：抓 OA 详情的替身（不连 CDP）；快照路径替身（不写 app/data）；发票明细补抓替身 */
function _setFetchForTest(fn) { fetchHook = fn || null; }
function _setPathsForTest(p) { pathsHook = p || null; }
function _setReimbSyncForTest(fn) { reimbHook = fn || null; }

const W = () => cfg().rules.oaWaiver;
const text = s => String(s == null ? '' : s).trim();

function paths() {
  const w = W();
  const base = cfg().root;
  const pick = (k) => (pathsHook && pathsHook[k]) || path.resolve(base, w.snapshot[k]);
  return { myflow: pick('myflow'), form: pick('form'), units: pick('units') };
}

function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; }
}

function statusLabelOf(code) {
  if (!code) return null;
  const st = (cfg().rules.status && cfg().rules.status.states) || {};
  return (st[code] && st[code].label) || code;
}

/** 单号格式（配置正则）：返回规范化后的单号；不合法抛 BAD_INPUT */
function assertDocNo(raw) {
  const w = W();
  const docNo = text(raw);
  if (!docNo) throw err('BAD_INPUT', `请填写${w.docNo.label}`);
  if (!new RegExp(w.docNo.pattern).test(docNo)) throw err('BAD_INPUT', `${w.docNo.label}格式不对：${docNo}`);
  return docNo;
}

/**
 * OA 流程状态归类（唯一口径：oa-waiver.json#flowStatus）：
 *   'done' 已办结（有结束时间 + 状态命中 donePattern）
 *   'dead' 废弃/草稿/驳回类（命中 deadPattern）
 *   'open' 未完结（其余：待审等）
 */
function flowStateOf(row) {
  const w = W();
  const st = text(row && row.status);
  const end = text(row && row.endTime);
  if (end && new RegExp(w.flowStatus.donePattern).test(st)) return 'done';
  if (new RegExp(w.flowStatus.deadPattern).test(st)) return 'dead';
  return 'open';
}

/** v1 原始类目（仅核对用）：配置正则 → 标签 */
function categoryOf(title) {
  const w = W();
  const t = String(title || '');
  const hit = (w.category.rules || []).find(r => new RegExp(r.pattern).test(t));
  return hit ? hit.label : w.category.defaultLabel;
}

/** 跑一个只读抓取工具（settings 里只配相对 app 根的路径） */
function runTool(relTool, args, timeoutMs) {
  const file = path.resolve(cfg().root, relTool);
  if (!fs.existsSync(file)) return { ok: false, error: `抓取工具不存在：${file}` };
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: cfg().root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status === 0) return { ok: true, error: null };
  const tail = `${r.stderr || ''}${r.stdout || ''}`.trim().slice(-300);
  return { ok: false, error: tail || `抓取工具退出码 ${r.status}` };
}

/** 抓 OA 详情页表单（只读 OA，CDP 9222 借会话；约 6~10 秒/张） */
function fetchFormDetail(fdId) {
  const w = W();
  if (fetchHook) return fetchHook({ fdId, tool: w.fetch.formTool, timeoutMs: w.fetch.timeoutMs }) || { ok: false, error: '抓取替身未返回结果' };
  return runTool(w.fetch.formTool, [`--fd=${fdId}`, '--concurrency=1'], w.fetch.timeoutMs);
}

/** 转账通知单补抓「填制单位 / 往来单位 / 签发单位」（只读 OA；失败不阻断） */
function fetchUnitsDetail(fdId, title) {
  const w = W();
  if (!new RegExp(w.fetch.unitsTitlePattern).test(text(title))) return;
  if (fetchHook) { try { fetchHook({ fdId, tool: w.fetch.unitsTool, timeoutMs: w.fetch.timeoutMs }); } catch (e) { /* ignore */ } return; }
  try { runTool(w.fetch.unitsTool, [`--fd=${fdId}`], w.fetch.timeoutMs); } catch (e) { /* ignore */ }
}

function openRead() { return dbm.open(cfg()); }

/** 已登记豁免清单（按当前账簿过滤，倒序） */
function list({ query } = {}) {
  const q = query || {};
  const w = W();
  const book = text(q.book) || null;
  const db = openRead();
  try {
    const rows = db.prepare(`SELECT w.id, w.doc_no, w.fd_id, w.oa_id, w.oa_status, w.oa_title, w.note, w.operator, w.created_at,
        d.title AS d_title, d.project AS d_project, d.process_type AS d_process_type, d.amount_cents AS d_amount_cents,
        d.processing_status AS d_status, d.business_date AS d_business_date, d.completed_at AS d_completed_at
      FROM v3_oa_waiver w LEFT JOIN oa_document d ON d.id = w.oa_id
      ORDER BY w.id DESC LIMIT ?`).all(w.list.limit);
    const items = rows
      .filter(r => !book || r.d_project === book)
      .map(r => ({
        id: r.id, docNo: r.doc_no, fdId: r.fd_id, oaId: r.oa_id, oaStatus: r.oa_status,
        title: r.d_title || r.oa_title || '', project: r.d_project || null,
        processType: r.d_process_type || null,
        amountCents: r.d_amount_cents == null ? null : r.d_amount_cents,
        status: r.d_status || null, statusLabel: statusLabelOf(r.d_status),
        businessDate: r.d_business_date || null, completedAt: r.d_completed_at || null,
        note: r.note || null, operator: r.operator, createdAt: r.created_at,
        inWorkbench: r.oa_id != null && !!r.d_status,
      }));
    return { total: items.length, rows: items };
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/**
 * 登记豁免：POST /api/v3/oa-waiver/add
 * body: { docNo, note?, apply?, operator? }
 *   apply !== true → 只校验并返回预览（不抓 OA、不落库）
 */
function add({ body } = {}) {
  const b = body || {};
  const w = W();
  const apply = b.apply === true;
  const operator = text(b.operator) || 'web';
  const docNo = assertDocNo(b.docNo);
  const note = text(b.note).slice(0, w.noteMaxLen) || null;

  // ① 已有登记 / 已在工作台 → 拒绝（干跑也报，避免白等抓取）
  const dbR = openRead();
  let waiveRow = null, docRow = null;
  try {
    waiveRow = dbR.prepare('SELECT id, doc_no, created_at FROM v3_oa_waiver WHERE doc_no=?').get(docNo) || null;
    docRow = dbR.prepare('SELECT id, doc_no FROM oa_document WHERE doc_no=? ORDER BY id LIMIT 1').get(docNo) || null;
  } finally { try { dbR.close(); } catch (e) { /* ignore */ } }
  if (waiveRow) throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 已经登记过豁免（${waiveRow.created_at}），无需重复登记`);
  if (docRow) throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 已在工作台，不需要豁免`);

  // ② 在 OA「我的流程」快照里按单号找 fdId，并判定流程状态
  const snap = readJson(paths().myflow, null);
  const rows = snap && Array.isArray(snap.rows) ? snap.rows : [];
  const row = rows.find(r => text(r && r.docNo) === docNo) || null;
  if (!row) throw err('NOT_FOUND', `OA 流程清单（我发起的 / 我已审）里找不到单号 ${docNo}：请核对单号，或先刷新 OA 列表`);
  const flowState = flowStateOf(row);
  if (flowState === 'done') throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 在 OA 已办结，正常同步会进工作台，不需要豁免`);
  if (flowState === 'dead') throw err('BLOCKED_BY_CHECK', `单据 ${docNo}：${w.flowStatus.deadNote}`);

  const preview = {
    apply: false, docNo, fdId: text(row.fdId), oaStatus: text(row.status), title: text(row.title),
    applicant: text(row.person), docDate: text(row.createTime), flowState, note, operator,
    effect: '抓 OA 单据详情写入工作台，按正常单据处理（照常计入未记账 / 未闭环 / 待办 / 月结等全部统计）',
  };
  if (!apply) return preview;

  // ③ 抓 OA 详情（只读 OA；事务外慢操作，约 6~10 秒）
  const fr = fetchFormDetail(row.fdId);
  if (!fr || fr.ok !== true) {
    throw err('OA_SUMMARY_FAILED', `抓取 OA 单据详情失败：${(fr && fr.error) || '未知错误'}（需本机 Chrome 9222 已登录 OA）`);
  }
  fetchUnitsDetail(row.fdId, row.title);

  const formsSnap = readJson(paths().form, { forms: {} });
  const formObj = formsSnap && formsSnap.forms ? formsSnap.forms[row.fdId] : null;
  if (!formObj || !formObj.fields || !Object.keys(formObj.fields).length) {
    throw err('PARSE_FAILED', `没取到单据 ${docNo} 的 OA 表单详情（详情页可能渲染失败），请稍后重试`);
  }
  const unitsSnap = readJson(paths().units, { units: {} });
  const unitObj = (unitsSnap && unitsSnap.units && unitsSnap.units[row.fdId]) || {};

  // ④ 复用正常同步的标准化（流程分类 / 项目归属 / 金额口径）——结果与「已办结同步」同一套代码
  const c = cfg();
  const sd = require('./syncDaily');
  const books = c.books.books || [];
  const doneRows = [{
    fdId: row.fdId, title: text(row.title), docNo: row.docNo, person: text(row.person),
    createTime: text(row.createTime), endTime: '', status: text(row.status), node: text(row.node),
    project: sd._internals.matchBook(text(row.title), books) || null,
    category: categoryOf(row.title), mydoc: row.mydoc,
  }];
  const scope = new Set(books.filter(x => x.inScope).map(x => x.key));
  const norm = sd._internals.normalizeOaRows({
    doneRows, forms: { [row.fdId]: formObj }, units: { [row.fdId]: unitObj },
    processTypes: c.rules.processTypes.types, scope, books,
    projectOverrides: null, processTypeOverrides: null, projectHints: null,
    labelMap: c.oaFieldMap.map,
  });
  if (!norm.docs || !norm.docs.length) {
    const st = norm.stats || {};
    if (st.outOfScope) throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 的项目不在工作台账簿范围内（或识别不到项目），不能豁免`);
    if (st.excluded) throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 的流程类型不参与记账（无需记账），不需要豁免`);
    throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 未通过标准化（不在期间起点内或流程类型被剔除），不能豁免`);
  }
  const doc = norm.docs[0];

  // ⑤ 事务：upsert oa_document + 写豁免登记 + 审计
  const ts = now();
  const wr = withWriteTx(db => {
    const dup = db.prepare('SELECT id FROM v3_oa_waiver WHERE doc_no=?').get(docNo);
    if (dup) throw err('BLOCKED_BY_CHECK', `单据 ${docNo} 已经登记过豁免，无需重复登记`);
    const up = sd._internals.upsertDocs(db, [doc]);
    const oaId = up.ids && up.ids[0];
    if (!oaId) throw err('CANNOT_UPSERT', `单据 ${docNo} 写入工作台失败`);
    db.prepare(`INSERT INTO v3_oa_waiver (doc_no, fd_id, oa_id, oa_status, oa_title, note, operator, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(docNo, text(row.fdId), oaId, text(row.status), text(row.title), note, operator, ts);
    logOperation(db, {
      operationType: 'oa_waiver_add', objectType: 'oa', objectId: oaId,
      before: null,
      after: {
        docNo, fdId: text(row.fdId), oaStatus: text(row.status), title: doc.title, project: doc.project,
        processType: doc.processType, amountCents: doc.amountCents, note,
      },
      operator,
    });
    return { oaId, inserted: up.inserted };
  });

  // ⑥ 收尾（与正常单落地同口径）：表单字段 + 子表落表 → 按 docIds 增量重算状态
  let fieldsWritten = 0, subtableRows = 0;
  try {
    const ff = require('./form_fields');
    const plan = ff._internals.planRows({ [row.fdId]: formObj }, [{ id: wr.oaId, fd_id: row.fdId, doc_no: docNo }], {}, c.oaFieldMap.map);
    const sub = ff._internals.planSubtableRows({ [row.fdId]: formObj }, [{ id: wr.oaId, fd_id: row.fdId }]);
    withWriteTx(db => {
      if (plan.rows.length) fieldsWritten = ff._internals.applyRows(db, plan.rows, { fetchedAt: formObj.fetchedAt || ts, operator, snapshot: 'oa_waiver' }).written;
      if (sub.rows.length) subtableRows = ff._internals.applySubtableRows(db, sub.rows, { fetchedAt: formObj.fetchedAt || ts, operator, snapshot: 'oa_waiver' }).written;
    });
  } catch (e) { /* 字段落表失败不阻断：单据已入库，下次同步会补 */ }

  // ⑥-2 报销单发票明细补抓（2026-12-31 新增）：豁免单刚入库、早于次日 09:15 daily_sync，
  //      这里立即按 docIds 补抓 OA 详情页发票明细并挂票（只读 OA，约 1~2 秒）；失败不阻断。
  //      非报销类单 syncFromOa 候选为 0，直接空跑。
  let invoiceSync = null;
  try {
    const fn = reimbHook || (o => require('./oa_reimb_invoices').syncFromOa(o));
    const rr = fn({ docIds: [wr.oaId] }) || {};
    invoiceSync = {
      candidates: Number(rr.candidates || 0), invoiceRows: Number(rr.invoiceRows || 0),
      created: Number(rr.created || 0), linked: Number(rr.linked || 0), skipped: Number(rr.skipped || 0),
      error: rr.error ? String(rr.error).slice(0, 200) : null,
    };
  } catch (e) {
    invoiceSync = { candidates: 0, invoiceRows: 0, created: 0, linked: 0, skipped: 0, error: String(e.message || e).slice(0, 200) };
  }

  // ⑥-3 刚补抓到的票立即进入自动链（与上传后同一条：采集 → 抓明细 → 补购销方 → 算抵扣额 → 重算状态）。
  //      豁免单不走次日 09:15 daily_sync 的收尾链，这里不排任务就会一直停在「待采集易税」。
  let autoCollect = null;
  if (Number(invoiceSync.created || 0) + Number(invoiceSync.linked || 0) > 0) {
    try {
      const targetBooks = (c.books.books || []).filter(b => b.key === String(doc.project || '') && b.inScope && b.yishui && b.yishui.proId);
      const rows = withWriteTx(db => db.prepare(`SELECT i.id, i.invoice_no AS invNo FROM invoice i
        JOIN oa_invoice_relation r ON r.invoice_id=i.id
        WHERE r.oa_id=? AND IFNULL(i.collection_status,'')<>'collected'`).all(wr.oaId));
      if (!rows.length) autoCollect = { queued: 0, note: '没有待采集的票' };
      else if (targetBooks.length !== 1) autoCollect = { queued: 0, note: '账簿未启用或未配置易税项目，需人工采集' };
      else {
        const b0 = targetBooks[0];
        const target = { book: b0.key, proId: String(b0.yishui.proId), deptId: b0.yishui.deptId ? String(b0.yishui.deptId) : '', proName: b0.yishui.proName || null };
        const tasks = require('./upload_tasks');
        const rec = withWriteTx(db => tasks.installed(db) ? tasks.record(db, rows, target, operator) : null);
        if (rec) {
          if (rec.ids.length) require('./post_upload_auto').wake(rec.ids);
          autoCollect = { queued: rec.ids.length, review: rec.review, done: rec.done, durable: true, note: '已排入自动链：采集 → 抓明细 → 算抵扣额 → 重算状态' };
        } else {
          const k = require('./post_upload_auto').kick({ invNos: rows.map(x => String(x.invNo)), ...target, operator });
          autoCollect = { queued: k.queued ? rows.length : 0, durable: false, note: k.note || k.reason || null };
        }
      }
    } catch (e) { autoCollect = { queued: 0, note: '自动采集排队失败：' + String(e.message || e).slice(0, 160) }; }
  }

  let recalcOk = false, recalcError = null;
  try {
    const statusService = require('../app/queries/support/statusService');
    statusService.recalc({ docIds: [wr.oaId], apply: true });
    recalcOk = true;
  } catch (e) { recalcError = String(e.message || e).slice(0, 200); }

  const dbOut = openRead();
  let d = null;
  try {
    d = dbOut.prepare(`SELECT id, doc_no, fd_id, title, project, process_type, amount_cents, processing_status
      FROM oa_document WHERE id=?`).get(wr.oaId);
  } finally { try { dbOut.close(); } catch (e) { /* ignore */ } }

  return {
    ...preview, apply: true, oaId: wr.oaId,
    title: (d && d.title) || doc.title, project: (d && d.project) || doc.project,
    processType: (d && d.process_type) || doc.processType,
    amountCents: d ? d.amount_cents : doc.amountCents,
    status: d ? d.processing_status : null, statusLabel: statusLabelOf(d && d.processing_status),
    fieldsWritten, subtableRows, invoiceSync, autoCollect, recalcOk, recalcError,
    effect: '已写入工作台：按正常单据显示并参与全部统计与处理（不剔除任何计数）',
  };
}

/** 单据是否已有下游（有则不允许撤销豁免） */
function downstreamOf(db, oaId) {
  const hits = [];
  const n = (sql, ...args) => { try { return Number((db.prepare(sql).get(...args) || {}).c) || 0; } catch (e) { return 0; } };
  if (n('SELECT COUNT(*) c FROM oa_invoice_relation WHERE oa_id=?', oaId)) hits.push('发票关联');
  if (n('SELECT COUNT(*) c FROM oa_voucher_relation WHERE oa_id=?', oaId)) hits.push('凭证关联');
  if (n("SELECT COUNT(*) c FROM voucher_draft WHERE oa_id=? OR EXISTS (SELECT 1 FROM json_each(IFNULL(oa_ids,'[]')) j WHERE CAST(j.value AS INTEGER)=?)", oaId, oaId)) hits.push('凭证草稿');
  if (n("SELECT COUNT(*) c FROM manual_decision WHERE object_type='oa' AND object_id=?", oaId)) hits.push('人工裁定');
  if (n('SELECT COUNT(*) c FROM oa_attachment WHERE oa_id=?', oaId)) hits.push('单据附件');
  if (n('SELECT COUNT(*) c FROM v3_yishui_billing WHERE oa_id=?', oaId)) hits.push('开票申请');
  return hits;
}

/**
 * 撤销豁免：POST /api/v3/oa-waiver/revoke
 * body: { docNo? | id?, apply?, operator? }
 *   仅当被豁免单据尚无任何下游时允许；同时移除该单据及其表单字段/子表/状态历史，并留审计。
 */
function revoke({ body } = {}) {
  const b = body || {};
  const apply = b.apply === true;
  const operator = text(b.operator) || 'web';
  const docNo = text(b.docNo);
  const id = b.id != null ? Number(b.id) : null;
  if (!docNo && !id) throw err('BAD_INPUT', '请指定要撤销豁免的单据编号或记录 id');

  const db0 = openRead();
  let rec = null;
  try {
    rec = docNo
      ? (db0.prepare('SELECT * FROM v3_oa_waiver WHERE doc_no=?').get(docNo) || null)
      : (db0.prepare('SELECT * FROM v3_oa_waiver WHERE id=?').get(id) || null);
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!rec) throw err('NOT_FOUND', `没有找到 ${docNo || ('#' + id)} 的豁免登记记录`);

  const dbR = openRead();
  let doc = null, down = [];
  try {
    doc = rec.oa_id != null ? (dbR.prepare('SELECT id, doc_no, fd_id, title, project, processing_status FROM oa_document WHERE id=?').get(rec.oa_id) || null) : null;
    if (doc) down = downstreamOf(dbR, doc.id);
  } finally { try { dbR.close(); } catch (e) { /* ignore */ } }
  if (down.length) throw err('BLOCKED_BY_CHECK', `单据 ${rec.doc_no} 已在处理中（${down.join('、')}），不能撤销豁免`);

  const preview = {
    apply: false, id: rec.id, docNo: rec.doc_no, fdId: rec.fd_id, oaId: rec.oa_id, oaStatus: rec.oa_status,
    before: doc ? { title: doc.title, project: doc.project, status: doc.processing_status } : null,
    note: rec.note || null, operator,
    effect: doc
      ? '移除豁免登记，并同时从工作台移除该单据及其表单字段（该单尚无发票/凭证/草稿/人工裁定/附件）'
      : '移除豁免登记（工作台已无对应单据）',
  };
  if (!apply) return preview;

  withWriteTx(db => {
    if (doc) {
      const oaId = doc.id;
      const childTables = ['oa_document_field', 'v3_oa_document_subtable', 'oa_status_history'];
      for (const tbl of childTables) {
        try { db.prepare(`DELETE FROM ${tbl} WHERE oa_id=?`).run(oaId); } catch (e) { /* 表不存在则跳过 */ }
      }
      db.prepare('DELETE FROM oa_document WHERE id=?').run(oaId);
    }
    db.prepare('DELETE FROM v3_oa_waiver WHERE id=?').run(rec.id);
    logOperation(db, {
      operationType: 'oa_waiver_revoke', objectType: 'oa', objectId: rec.oa_id != null ? rec.oa_id : rec.doc_no,
      before: { docNo: rec.doc_no, fdId: rec.fd_id, oaStatus: rec.oa_status, note: rec.note || null, title: doc ? doc.title : null },
      after: null, operator,
    });
  });
  return { ...preview, apply: true, removed: true };
}

module.exports = {
  list, add, revoke,
  _setFetchForTest, _setPathsForTest, _setReimbSyncForTest,
  _internals: { flowStateOf, categoryOf, assertDocNo, statusLabelOf, paths },
};
