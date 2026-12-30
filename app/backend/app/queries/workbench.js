'use strict';
/**
 * 工作台 / OA 单据 / 闭环读模型（P3，状态类接口）
 *
 * 2.1 这些接口读 oa_document.processing_status（上次重算的快照），并在 GET 里“读时自愈”写库；
 * 3.0 改为每次按 P2 规则现算（statusModel，按库版本缓存），**绝不落库**：
 *   - status / nextAction / missingAction / amountCents（OA 金额只认表单）均为 3.0 现算值；
 *   - 存量快照值另附 stored* 字段，statusRefreshed 恒 0，statusStale 给出“存量与现算不一致”的行数；
 *   - 异常计数取 statusModel.exceptionModel（P2 派生 ∪ 非派生存量）。
 * 响应结构与 2.1 同名同形（新增字段只加不改）。
 */
const N = require('../../domain/rules');
const { rt } = require('./_runtime');
const sm = require('./statusModel');
const { keywordClause } = require('./searchSql');
const wbDocDetail = require('./docDetail');
const oaTimeline = require('./oaTimeline');

const meta = () => rt().R.status.states || {};
const actions = () => rt().R.status.actions || {};
/** 无现算上下文的存量状态也走同一入口，重载配置时换掉缓存。 */
let readerCache = null;
function statusViewOf(code) {
  const R = rt().R;
  if (!readerCache || readerCache.R !== R) readerCache = { R, reader: N.status.createStatusReader(R) };
  return readerCache.reader.viewOf(code);
}

/**
 * 2026-12-08：OA 单据「我发起的 / 我接收的」归类（用户口径：按申请人）
 *   申请人命中 config/rules/identity.json#me（姓名全称，OA 原值带前后空格要 trim）→ mine
 *   其余（别人发起、抄送/会签给我的）→ received
 * 只对「内部资金转账」出值：其他流程类型没有这两种方向的业务含义，返回 null，
 * 前端 chips 会因为值为空自动不出现（facets 统计跳过 null），不会给别的页面添噪。
 */
function meSet() { return new Set(((rt().R.identity || {}).me || []).map(x => String(x).trim())); }

/**
 * 2026-12-25：开票申请表 → 易税开票申请购买方（buyer_name）映射（列表「对方单位」兜底，唯一来源 v3_yishui_billing）。
 *   先按易税开票申请匹配的 oa_id；未匹配上的按 OA 表单自带的 yishui_billing_id / yishui_ref（= 易税开票申请 billingId）取。
 *   旧库/夹具没有该表时返回空映射，调用方回落原口径。
 */
function billingBuyerMap(repo, R, ids, fieldMap) {
  const out = {};
  if (!ids || !ids.length) return out;
  if (!repo.get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='v3_yishui_billing'")) return out;
  const ph = ids.map(() => '?').join(',');
  for (const r of repo.all(`SELECT oa_id, buyer_name FROM v3_yishui_billing WHERE oa_id IN (${ph}) AND TRIM(IFNULL(buyer_name,''))<>'' ORDER BY matched_at DESC, billing_id DESC`, ids)) {
    if (!(r.oa_id in out)) out[r.oa_id] = String(r.buyer_name).trim();
  }
  const keys = ((R.processClassify.counterparty || {}).billingRefFieldKeys || []).map(String);
  const refToOa = new Map();
  for (const id of ids) {
    const f = fieldMap[id] || {};
    for (const k of keys) { const v = String(f[k] == null ? '' : f[k]).trim(); if (v && !refToOa.has(v)) { refToOa.set(v, id); break; } }
  }
  const refs = [...refToOa.keys()];
  if (refs.length) {
    const byRef = new Map();
    const rph = refs.map(() => '?').join(',');
    for (const r of repo.all(`SELECT billing_id, buyer_name FROM v3_yishui_billing WHERE billing_id IN (${rph}) AND TRIM(IFNULL(buyer_name,''))<>''`, refs)) {
      if (!byRef.has(String(r.billing_id))) byRef.set(String(r.billing_id), String(r.buyer_name).trim());
    }
    for (const [ref, id] of refToOa) if (!out[id] && byRef.has(ref)) out[id] = byRef.get(ref);
  }
  return out;
}
function flowSideOf(processType, applicant, me) {
  if (processType !== 'transfer') return null;
  return me.has(String(applicant || '').trim()) ? 'mine' : 'received';
}

/** 单据行 + 3.0 现算状态（不在范围 / 无上下文的行按存量值兜底显示，但不参与状态筛选口径以外的计算） */
function live(r) {
  const c = sm.ctxOf(r.id);
  const a = sm.amountOf(r.id);
  const status = c ? c.status.status : r.processing_status;
  const statusView = c ? c.statusView : statusViewOf(status);
  // 2026-12-30（issue #26）：verdict = statusView + 阻断标记的单一四值投影；无 ctx 的存量行也走同一入口。
  const vd = c && c.verdict ? c.verdict : N.verdict.ofDoc({ status: { status } }, rt().R);
  return {
    status, statusView, verdict: vd.verdict, verdictCode: vd.code,
    nextAction: c ? (c.status.nextAction || null) : (r.next_action || null),
    // 需票且未补票时取 3.0 判定动作；否则沿用存量（2.1 里 not_applicable 等人工结论只存在这一列）
    missingAction: c && c.oa.missingAction ? c.oa.missingAction : r.missing_action,
    amountCents: a ? (a.ok ? a.amountCents : null) : r.amount_cents,
    amountSource: a ? (a.ok ? a.source : null) : r.amount_source,
    // 2026-11-26 13:38：其他类取不到金额 = 无需金额（不阻断）；其余取不到 = 阻断（oa_amount_unsourced）
    // 2026-12-23：已终结状态（closed/not_applicable/no_action）不再输出阻断标记，只保留无需金额提示
    amountFlags: a ? (a.notRequired ? [rt().R.oaAmount.notRequired.code] : (a.ok || statusView.terminal ? [] : [rt().R.oaAmount.blockCode])) : [],
    ctx: c,
  };
}

function openExceptionsByOa() {
  const m = new Map();
  for (const e of sm.exceptionModel().open) if (e.object_type === 'oa') m.set(String(e.object_id), (m.get(String(e.object_id)) || 0) + 1);
  return m;
}

function summary(opt = {}) {
  const { R, repo } = rt();
  const st = meta(); const project = opt.project || null;
  const docs = repo.all(`SELECT id, project, process_type, processing_status, next_action, missing_action, amount_cents, amount_source
    FROM v3_oa_document WHERE business_scope=?`, [R.status.inScopeCode]).map(r => ({ ...r, L: live(r) }));
  const scoped = project ? docs.filter(d => d.project === project) : docs;
  const byStatus = {};
  for (const d of scoped) byStatus[d.L.status] = (byStatus[d.L.status] || 0) + 1;
  // 2026-12-30：需处理/已终结/阻断/不可判定 的计数——由 verdict 单一入口派生（含 exception；不再手写状态键求和）。
  const byVerdict = { wait: 0, blocked: 0, done: 0, unknown: 0 };
  for (const d of scoped) byVerdict[d.L.verdict] = (byVerdict[d.L.verdict] || 0) + 1;
  const pj = new Map();
  for (const d of docs) {
    const k = d.project; const x = pj.get(k) || { project: k, total: 0, closed: 0, na: 0 };
    x.total++;
    if (d.L.statusView.exempt) x.na++;
    else if (d.L.statusView.terminal) x.closed++;
    pj.set(k, x);
  }
  const pt = new Map();
  for (const d of scoped) { const x = pt.get(d.process_type) || { c: 0, pending: 0 }; x.c++; if (d.L.statusView.todo) x.pending++; pt.set(d.process_type, x); }
  const byProcessType = Object.entries(R.processTypes.types || {}).map(([key, v]) => ({
    key, name: v.name, needsInvoice: v.needsInvoice, total: pt.get(key) ? pt.get(key).c : 0, pending: pt.get(key) ? pt.get(key).pending : 0,
  }));
  const ex = sm.exceptionModel();
  const sync = repo.get(`SELECT MAX(finished_at) lastAt, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed FROM v3_fetch_run`);
  const counts = {
    waitingInvoice: byStatus.waiting_invoice || 0, waitingCollection: byStatus.waiting_collection || 0, waitingDeduction: byStatus.waiting_deduction || 0,
    waitingVoucher: byStatus.waiting_voucher || 0, waitingNccEntry: byStatus.waiting_ncc_entry || 0, waitingNccPosting: 0,
    waitingWriteback: byStatus.waiting_writeback || 0, closed: byStatus.closed || 0, notApplicable: byStatus.not_applicable || 0,
    noAction: byStatus.no_action || 0, fresh: byStatus.new || 0,
  };
  counts.byVerdict = byVerdict;
  counts.pending = byVerdict.wait + byVerdict.blocked;
  return {
    project,
    total: Object.values(byStatus).reduce((s, n) => s + n, 0),
    counts, byStatus, byProcessType,
    statusLabels: Object.fromEntries(Object.entries(st).map(([k, v]) => [k, v.label])),
    projects: [...pj.values()].sort((a, b) => String(a.project).localeCompare(String(b.project))),
    exceptions: { open: ex.open.filter(x => x.status === 'open').length, handling: ex.open.filter(x => x.status === 'handling').length, total: ex.items.length },
    sync: { lastAt: sync.lastAt || null, failedRuns: sync.failed || 0 },
    builtAt: new Date().toISOString(),
    statusSource: '现算（不落库）',
  };
}

const SORTS = {
  completed: (a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || '')) || b.id - a.id,
  amount: (a, b) => (Number(b.L.amountCents || 0) - Number(a.L.amountCents || 0)) || a.id - b.id,
  status: (a, b) => String(a.L.status).localeCompare(String(b.L.status)) || String(b.completed_at || '').localeCompare(String(a.completed_at || '')) || a.id - b.id,
};

function todos(opt = {}) {
  const { R, repo } = rt();
  const st = meta(); const act = actions();
  const where = ['d.business_scope=?']; const args = [R.status.inScopeCode];
  if (opt.project) { where.push('d.project=?'); args.push(opt.project); }
  if (opt.processType) { where.push('d.process_type=?'); args.push(opt.processType); }
  // 2026-12-06：资金计划单从「OA 流程」移出（改由 资金 → 委托付款 按项目展示）。
  // 在 SQL 层排除，分页/计数/筛选片才不会与列表口径打架；只作用于显式传 excludePrefixes 的调用方。
  for (const p of (opt.excludePrefixes || [])) { where.push('d.doc_no NOT LIKE ?'); args.push(p + '%'); }
  if (opt.keyword) {
    const k = keywordClause(['d.doc_no', 'd.title', 'd.applicant'], opt.keyword, { amountCols: ['d.amount_cents'] });
    where.push(k.sql); args.push(...k.args);
  }
  let rows = repo.all(`SELECT d.id, d.doc_no, d.title, d.process_type, d.applicant, d.department, d.project, d.amount_cents, d.amount_source,
      d.completed_at, d.business_date, d.processing_status, d.next_action, d.missing_action
    FROM v3_oa_document d WHERE ${where.join(' AND ')}`, args).map(r => ({ ...r, L: live(r) }));
  let want = null;
  if (opt.status) want = [opt.status];
  else if (opt.group) { const g = (R.status.todoGroups || []).find(x => x.key === opt.group); if (g && g.states.length) want = g.states; }
  else if (opt.onlyTodo !== false) rows = rows.filter(r => r.L.statusView.todo);
  if (want) { const s = new Set(want); rows = rows.filter(r => s.has(r.L.status)); }
  rows.sort(SORTS[opt.sort] || SORTS.completed);
  const total = rows.length;
  const page = Math.max(1, Number(opt.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(opt.pageSize) || 50));
  const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);
  const ids = pageRows.map(r => r.id);
  const fieldMap = {}; const sellerMap = {}; const invCnt = {}; const vchCnt = {};
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    // 2026-12-08：同一 field_key 在 OA 表单里有多行（档案 PK / 「(显示值)」/ 标签文案）。
    // 原先「末行覆盖」会取到 32 位 PK 或「未确定」，把真名冲掉（如 乙方(显示值)=示例吊装有限公司 → 被 未确定 覆盖）。
    // 改为按 ranks 取值：显示值(3) > 普通文本(1) > PK/未确定/不需映射(0)，高 rank 优先、同 rank 先到先得。
    const VAL_PK = /^[0-9a-f]{32}$/i;
    const VAL_UNK = new RegExp((R.processClassify.counterparty || {}).unknownValuePattern || '未确定|未确认|待定');
    const fieldRank = {};
    for (const r of repo.all(`SELECT oa_id, field_key, field_name, field_value FROM v3_oa_document_field WHERE oa_id IN (${ph}) AND field_key IS NOT NULL`, ids)) {
      if (!fieldMap[r.oa_id]) { fieldMap[r.oa_id] = {}; fieldRank[r.oa_id] = {}; }
      const v = String(r.field_value == null ? '' : r.field_value).trim();
      if (!v) continue;
      const nm = String(r.field_name || '');
      let rk = 1;
      if (/\(显示值\)/.test(nm)) rk = 3;
      else if (VAL_PK.test(v) || VAL_UNK.test(v) || /不需映射/.test(nm)) rk = 0;
      const prev = fieldRank[r.oa_id][r.field_key];
      if (prev === undefined || rk > prev) { fieldMap[r.oa_id][r.field_key] = v; fieldRank[r.oa_id][r.field_key] = rk; }
    }
    for (const r of repo.all(`SELECT rel.oa_id, i.seller_name FROM v3_oa_invoice_relation rel JOIN v3_invoice i ON i.id = rel.invoice_id
        WHERE rel.oa_id IN (${ph}) AND IFNULL(i.seller_name,'') <> '' GROUP BY rel.oa_id`, ids)) { if (!sellerMap[r.oa_id]) sellerMap[r.oa_id] = r.seller_name; }
    for (const r of repo.all(`SELECT oa_id, COUNT(*) c FROM v3_oa_invoice_relation WHERE oa_id IN (${ph}) GROUP BY oa_id`, ids)) invCnt[r.oa_id] = r.c;
    for (const r of repo.all(`SELECT oa_id, COUNT(*) c FROM v3_oa_voucher_relation_active WHERE oa_id IN (${ph}) GROUP BY oa_id`, ids)) vchCnt[r.oa_id] = r.c;
  }
  // 2026-12-25：开票申请表的对方单位（购买方）取易税开票申请 buyer_name（OA 表单无此字段）
  const billingBuyer = billingBuyerMap(repo, R, ids, fieldMap);
  const exc = openExceptionsByOa();
  const catName = Object.fromEntries(R.processClassify.cats.map(c => [c.key, c.name]));
  const me = meSet();
  // 2026-12-25 用户裁决：非账务类流程（合同评审/经办人甲/其他，走 oa-flow-layout.json#documentTypes）列表改显示业务信息
  const docTypes = new Set(((R.oaFlowLayout || {}).documentTypes || []).map(String));
  const items = pageRows.map(r => {
    const s = st[r.L.status] || {}; const am = act[r.L.missingAction] || null;
    const fm = fieldMap[r.id] || {};
    return {
      oaId: r.id, docNo: r.doc_no, title: r.title, processType: r.process_type,
      processLabel: catName[r.process_type] || r.process_type,
      reportType: r.process_type === 'report' ? N.processClassify.reportType(r.title, r.doc_no, R) : null,
      // 2026-12-08：改走 counterpartyOf（OA 字段优先 + 发票销方兜底 + 边界锚定），修长公司名被 {2,10} 上限切掉首字
      // 2026-12-14：传 processType，付款单（payment）改取「收款方单位名称」payee_company
      counterparty: N.processClassify.counterpartyOf({ title: r.title, processType: r.process_type }, fm, R, sellerMap[r.id] || null, billingBuyer[r.id] || null),
      // 2026-12-25：非账务类流程（合同评审等）走「业务信息」呈现（oa-flow-layout.json）
      flowKind: docTypes.has(r.process_type) ? 'document' : 'accounting',
      contractNo: fm.contract_no || null,
      contractName: fm.contract_name || null,
      contractType: fm.contract_type || null,
      payee: r.process_type === 'loan' ? (r.applicant || null) : null,
      plate: N.processClassify.plateOf({ processType: r.process_type, title: r.title, docNo: r.doc_no, applicant: r.applicant, project: r.project },
        !!opt.processType, { fields: fieldMap[r.id] || {}, invoiceSeller: sellerMap[r.id] || null }, R),
      display: N.processClassify.displayOf(r.process_type, r.doc_no, R),
      applicant: r.applicant, department: r.department, project: r.project,
      // 2026-12-08：内部资金转账按申请人分「我发起的 / 我接收的」（其余类型为 null，不展示）
      flowSide: flowSideOf(r.process_type, r.applicant, me),
      flowSideLabel: flowSideOf(r.process_type, r.applicant, me) === 'mine' ? '我发起的' : (flowSideOf(r.process_type, r.applicant, me) === 'received' ? '我接收的' : null),
      amountCents: r.L.amountCents, amountSource: r.L.amountSource, flags: r.L.amountFlags || [],
      completedAt: r.completed_at, businessDate: r.business_date,
      status: r.L.status, statusView: r.L.statusView, verdict: r.L.verdict, verdictCode: r.L.verdictCode, statusLabel: s.label || r.L.status,
      nextAction: r.L.nextAction || null, nextActionLabel: (act[r.L.nextAction] || {}).label || null,
      missingAction: r.L.missingAction, missingActionLabel: am ? am.label : null,
      invoiceCount: invCnt[r.id] || 0, voucherCount: vchCnt[r.id] || 0, exceptionCount: r.L.statusView.terminal ? 0 : (exc.get(String(r.id)) || 0),
      severity: s.severity || 'muted',
      stored: { status: r.processing_status, nextAction: r.next_action || null, amountCents: r.amount_cents, amountSource: r.amount_source },
    };
  });
  return { items, total, page, pageSize, groups: R.status.todoGroups || [] };
}

function closed(opt = {}) {
  const { repo, R } = rt();
  const where = ['d.business_scope=?']; const args = [R.status.inScopeCode];
  if (opt.project) { where.push('d.project=?'); args.push(opt.project); }
  if (opt.keyword) { const k = keywordClause(['d.doc_no', 'd.title'], opt.keyword, { amountCols: ['d.amount_cents'] }); where.push(k.sql); args.push(...k.args); }
  const rows = repo.all(`SELECT d.id, d.doc_no, d.title, d.process_type, d.project, d.amount_cents, d.amount_source, d.completed_at,
      d.processing_status, d.next_action, d.missing_action FROM v3_oa_document d WHERE ${where.join(' AND ')}`, args)
    .map(r => ({ ...r, L: live(r) })).filter(r => r.L.statusView.terminal && !r.L.statusView.exempt)
    .sort((a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || '')) || a.id - b.id);
  const pageSize = Math.min(500, Math.max(1, Number(opt.pageSize) || 50));
  const page = Math.max(1, Number(opt.page) || 1);
  const items = rows.slice((page - 1) * pageSize, page * pageSize).map(r => ({
    id: r.id, doc_no: r.doc_no, title: r.title, process_type: r.process_type, project: r.project, amount_cents: r.L.amountCents, completed_at: r.completed_at,
  }));
  return { items, total: rows.length, page, pageSize };
}

/**
 * 异常对象展示字段（单号 / 标题或销方 / 金额），用于异常中心卡片与明细。
 * 2026-12-07：异常记录本身不带金额，原「按原因」卡片金额来自规则层对象清单（另一套口径），
 * 统一按记录条数后改为从对象反查；查不到就留空，不猜、不兜底。
 */
function exceptionObjects(open) {
  const { repo: q } = rt();
  const oaIds = [...new Set(open.filter(x => x.object_type === 'oa').map(x => String(x.object_id)))];
  const invNos = [...new Set(open.filter(x => x.object_type === 'invoice').map(x => String(x.object_id)))];
  const oaMap = new Map();
  for (const id of oaIds) {
    const c = sm.ctxOf(Number(id));
    if (c) oaMap.set(id, {
      docNo: c.oa.docNo, title: c.oa.title, sellerName: null,
      amountCents: c.oa.amountCents == null ? null : Number(c.oa.amountCents),
      books: c.oa.project ? [c.oa.project] : [], month: c.oa.completedAt ? String(c.oa.completedAt).slice(0, 7) : null,
    });
  }
  const invMap = new Map();
  if (invNos.length) {
    const rows = q.all(`SELECT invoice_no, seller_name, total_cents FROM v3_invoice WHERE invoice_no IN (${invNos.map(() => '?').join(',')})`, invNos);
    for (const r of rows) invMap.set(String(r.invoice_no), {
      docNo: r.invoice_no, title: r.seller_name, sellerName: r.seller_name,
      amountCents: r.total_cents == null ? null : Number(r.total_cents), books: [], month: null,
    });
  }
  return x => (x.object_type === 'oa' ? oaMap.get(String(x.object_id)) : x.object_type === 'invoice' ? invMap.get(String(x.object_id)) : null) || {};
}

function exceptions(opt = {}) {
  let open = sm.exceptionModel().open;
  if (opt.type) open = open.filter(x => x.exception_type === opt.type);
  const objOf = exceptionObjects(open);
  const byTypeMap = new Map();
  for (const x of open) {
    const o = objOf(x);
    const cur = byTypeMap.get(x.exception_type) || { exception_type: x.exception_type, c: 0, amountCents: 0 };
    cur.c++; cur.amountCents += Number(o.amountCents) || 0;
    byTypeMap.set(x.exception_type, cur);
  }
  const byType = [...byTypeMap.values()].sort((a, b) => b.c - a.c || a.exception_type.localeCompare(b.exception_type));
  const pageSize = Math.min(500, Math.max(1, Number(opt.pageSize) || 100));
  const items = [...open].sort((a, b) => (b.id == null ? Infinity : b.id) - (a.id == null ? Infinity : a.id)).slice(0, pageSize)
    .map(x => {
      const o = objOf(x);
      return { id: x.id, exception_type: x.exception_type, object_type: x.object_type, object_id: x.object_id, reason: x.reason,
        recommended_action: x.recommended_action, status: x.status, created_at: x.created_at, source: x.source,
      auditAlert: !!x.auditAlert, docNo: o.docNo || null, title: o.title || null, amountCents: o.amountCents == null ? null : o.amountCents,
        books: o.books || [], month: o.month || null };
    });
  return { byType, items, total: open.length };
}

/** 单据全景详情：2.1 docDetail 的行数据（经视图）+ 3.0 现算状态覆盖 + 3.0 异常 */
function docDetail(oaId) {
  const d = wbDocDetail.docDetail(oaId);
  if (!d) return null;
  const c = sm.ctxOf(d.oa.id); const a = sm.amountOf(d.oa.id);
  const stored = { processing_status: d.oa.processing_status, next_action: d.oa.next_action, amount_cents: d.oa.amount_cents, amount_source: d.oa.amount_source };
  if (c) { d.oa = { ...d.oa, processing_status: c.status.status, next_action: c.status.nextAction || null }; }
  if (a) d.oa = { ...d.oa, amount_cents: a.ok ? a.amountCents : null, amount_source: a.ok ? a.source : null };
  d.oa.stored = stored;
  const invNos = new Set(d.invoices.map(i => String(i.invoice_no))); const attIds = new Set(d.attachments.map(x => String(x.id)));
  const rank = { oa: 0, invoice: 1 };
  d.statusView = c ? c.statusView : statusViewOf(d.oa.processing_status);
  d.exceptions = d.statusView.terminal ? [] : sm.exceptionModel().open.filter(e => (e.object_type === 'oa' && String(e.object_id) === String(d.oa.id))
      || (e.object_type === 'invoice' && invNos.has(String(e.object_id))) || (e.object_type === 'attachment' && attIds.has(String(e.object_id))))
    .sort((x, y) => ((rank[x.object_type] ?? 2) - (rank[y.object_type] ?? 2)) || ((y.id || 0) - (x.id || 0)))
    .map(e => ({ exception_type: e.exception_type, reason: e.reason, recommended_action: e.recommended_action, status: e.status, object_type: e.object_type }));
  const s = (rt().R.status.states || {})[d.oa.processing_status] || {};
  d.statusLabel = s.label || d.oa.processing_status; d.severity = s.severity || 'muted'; d.nextAction = s.next;
  d.statusReasons = c ? sm.explain(c) : [];
  d.statusRefreshed = 0;
  d.statusStale = c ? (stored.processing_status !== c.status.status) : false;
  return d;
}

function oaList(params) {
  const r = todos(Object.assign({}, params, { onlyTodo: params.onlyTodo === true }));
  let stale = 0;
  for (const it of r.items) {
    const c = sm.ctxOf(it.oaId);
    it.statusReasons = c ? sm.explain(c) : [];
    if (it.stored.status !== it.status || (it.stored.nextAction || null) !== (it.nextAction || null)) stale++;
  }
  r.statusRefreshed = 0;
  r.statusStale = stale;
  return r;
}

// 2026-12-16：时间线回写段改读 outbox（v3_external_write 唯一真相；writeback_log 从 2.1 起就无写入点）
const OB_TARGET = { ncc: 'NCC 用友', yishui: '易税平台', oa: 'OA' };
const OB_ACT = { 'voucher.insert': '写入 NCC 凭证', bookKeep: '易税提交/回写（bookKeep）', deduction: '易税计算抵扣额', accept: '易税验收', collect: '易税采集', rewrite: '易税改票重提（rewrite）', cancelSubmit: '取消提交', acceptCancel: '取消验收', acceptAccept: '验收确认' };
const OB_ST = { verified: '成功', failed: '失败', rejected: '被拒绝', compensated: '已补偿', writing: '写入中', write_unknown: '结果未知', pending: '待写', 'dry-run': '预览' };
function outboxEventsForDoc(oaId, docNo) {
  const db = rt().db; const seen = new Set(); const rows = [];
  const take = list => { for (const r of list) { if (seen.has(r.id)) continue; seen.add(r.id); rows.push(r); } };
  const draftNos = db.prepare(`SELECT draft_no FROM voucher_draft WHERE oa_id=? UNION SELECT v.draft_no FROM voucher_draft v, json_each(v.oa_ids) je WHERE je.value=?`).all(oaId, oaId).map(x => x.draft_no).filter(Boolean);
  if (draftNos.length) take(db.prepare(`SELECT id, target, action, object_id, status, created_at, sent_at, updated_at, local_error, reason FROM v3_external_write WHERE object_type='voucher_draft' AND object_id IN (${draftNos.map(() => '?').join(',')}) ORDER BY id`).all(...draftNos));
  const sids = docNo ? db.prepare(`SELECT DISTINCT source_invoice_id AS sid FROM yishui_invoice_line WHERE keep_no=? AND source_invoice_id IS NOT NULL AND source_invoice_id<>''`).all(docNo).map(x => String(x.sid)) : [];
  if (sids.length) take(db.prepare(`SELECT id, target, action, object_id, status, created_at, sent_at, updated_at, local_error, reason FROM v3_external_write WHERE object_type='yishui_line' AND object_id IN (${sids.map(() => '?').join(',')}) ORDER BY id`).all(...sids));
  return rows.map(r => ({ at: r.sent_at || r.updated_at || r.created_at, target: r.target, action: r.action, objectId: r.object_id, status: r.status,
    label: `外部写操作：${OB_TARGET[r.target] || r.target}·${OB_ACT[r.action] || OB_ACT[String(r.action || '').replace(/^step\./, '')] || r.action}`,
    detail: `${r.object_id}（${OB_ST[r.status] || r.status}）${(r.local_error || r.reason) ? ' ' + String(r.local_error || r.reason).slice(0, 120) : ''}` }));
}

function timeline(oaId) {
  const t = oaTimeline.timeline(oaId);
  if (!t) return null;
  const c = sm.ctxOf(t.oaId);
  t.storedStatus = t.currentStatus; t.storedNextAction = t.nextAction;
  if (c) { t.currentStatus = c.status.status; t.nextAction = c.status.nextAction || null; }
  try {
    for (const e of outboxEventsForDoc(t.oaId, t.docNo)) t.events.push({ at: e.at, stage: 'writeback', label: e.label, detail: e.detail });
    t.events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  } catch (e) { /* outbox 不可读时保留原时间线 */ }
  return t;
}

// ---------------- 闭环（2.1 closure 控制器 shape 同形） ----------------
function shape(c) {
  return {
    oaId: c.oa.id, docNo: c.oa.docNo, project: c.oa.project || null, processType: c.oa.processType || null,
    amountCents: c.oa.amountCents == null ? null : c.oa.amountCents, status: c.status.status, closed: !!c.closure.closed,
    statusView: c.statusView, exempt: c.statusView.exempt,
    failed: c.closure.failed || [], advisory: c.closure.advisory || [],
    checks: (c.closure.checks || []).map(x => ({ no: x.no, key: x.key, label: x.label, ok: x.ok, blocking: x.blocking !== false, detail: x.detail })),
  };
}
const exempt = r => r.exempt;

function closureMatrix(p = {}) {
  const opt = {}; if (p.project) opt.project = p.project; if (p.limit) opt.limit = Number(p.limit);
  let rows = sm.buildContexts(opt).list.map(shape);
  if (p.status) rows = rows.filter(r => r.status === p.status);
  if (p.onlyFailed === '1') rows = rows.filter(r => !r.closed && !r.statusView.terminal);
  const byCheck = {};
  for (const r of rows) {
    if (exempt(r)) continue;
    for (const c of r.checks) {
      if (!byCheck[c.key]) byCheck[c.key] = { key: c.key, label: c.label, pass: 0, fail: 0, blocking: c.blocking !== false };
      if (c.ok) byCheck[c.key].pass++; else byCheck[c.key].fail++;
    }
  }
  return { total: rows.length, closed: rows.filter(r => r.closed).length, exempt: rows.filter(exempt).length, open: rows.filter(r => !r.closed && !exempt(r)).length, byCheck: Object.values(byCheck), items: rows };
}

function closureOne(id) {
  const c = sm.ctxOf(id);
  if (!c) return null;
  return Object.assign(shape(c), {
    invoices: (c.invoices || []).map(i => ({ id: i.id, invoiceNo: i.invoiceNo, totalCents: i.totalCents, collectionStatus: i.collectionStatus, deductionStatus: i.deductionStatus, deductibleCents: i.deductibleCents })),
    voucher: c.voucher || null, writeback: c.writeback || null, nextAction: c.status.nextAction,
  });
}

module.exports = { summary, todos, closed, exceptions, docDetail, oaList, timeline, closureMatrix, closureOne, shape, billingBuyerMap };
