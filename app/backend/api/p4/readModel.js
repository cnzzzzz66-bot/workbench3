'use strict';
/**
 * P4 只读读模型：在 db/test.db 上跑 P2 规则层（backend/domain/rules，3.0 口径），产出每张单据/发票/凭证的
 * 状态与阻断原因，供首页三栏、异常中心原因卡片、单据全链路、期末月结清单使用。
 *   - 口径与 tools/p2_compare.js 的 3.0 分支一致（amount/vch/ded 全取 3.0），不 require 任何 2.1 代码；
 *   - 只执行 SELECT；数据库由 server 以只读方式打开；结果进程内缓存，?refresh=1 重算。
 */
const fs = require('fs');
const path = require('path');
const N = require('../../domain/rules');
const { indexDrafts } = require('../../domain/rules/draftSelection');

function loadBoard(cfg) {
  const f = path.join(cfg.root, 'config', 'todo-board.json');
  if (!fs.existsSync(f)) throw new Error('缺少配置 config/todo-board.json');
  const b = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const k of ['columns', 'reasons', 'exceptionReason', 'autoCounts', 'closingChecklist', 'chainSteps']) if (!b[k]) throw new Error(`todo-board.json 缺 ${k}`);
  for (const [k, r] of Object.entries(b.reasons)) if (!b.columns[r.column]) throw new Error(`todo-board.json#reasons.${k}.column 未登记`);
  return b;
}

const pad2 = p => { const s = String(p == null ? '' : p); return s.length === 1 ? '0' + s : s; };
const monthOf = s => (s ? String(s).slice(0, 7) : null);
/** 整数分 → 元文本（千分位、2 位小数，纯整数运算；界面差额一律按元显示） */
const yuanText = c => { if (c == null) return '--'; const n = Math.round(Number(c)); const a = Math.abs(n); return (n < 0 ? '-' : '') + String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + String(a % 100).padStart(2, '0'); };

function build(cfg, db) {
  const t0 = Date.now();
  const R = cfg.rules;
  const board = loadBoard(cfg);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const group = (rows, k) => { const m = new Map(); for (const r of rows) { const key = r[k]; if (!m.has(key)) m.set(key, []); m.get(key).push(r); } return m; };

  // ---------- 数据（只读） ----------
  const docs = all(`SELECT id, doc_no, process_type, project, amount_cents, amount_source, business_date, needs_invoice_final, business_scope,
    title, applicant, department, completed_at, processing_status FROM v3_oa_document ORDER BY id`);
  const fieldRows = all('SELECT oa_id, field_key, field_name, field_value FROM v3_oa_document_field ORDER BY id');
  const fieldsByOa = group(fieldRows, 'oa_id');
  const fv = (oaId, key) => { const r = (fieldsByOa.get(oaId) || []).find(f => f.field_key === key && f.field_value != null && String(f.field_value).trim() !== ''); return r ? String(r.field_value) : null; };
  const invRows = all(`SELECT r.oa_id, r.confirmed AS rel_confirmed, r.relation_source AS rel_source, r.cost_item,
    i.id, i.invoice_no, i.invoice_date, i.seller_name, i.seller_tax_no, i.buyer_name, i.buyer_tax_no, i.invoice_type, i.amount_cents, i.tax_cents, i.total_cents,
    i.deductible_cents, i.collection_status, i.deduction_status, i.source_type, i.yishui_id
    FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id = r.invoice_id`);
  const invoicesAll = all('SELECT * FROM v3_invoice ORDER BY id');
  const invById = new Map(invoicesAll.map(i => [i.id, i]));
  const vouRows = all(`SELECT r.oa_id, r.allocation_cents, v.id, v.book, v.fiscal_year, v.period, v.voucher_no, v.posting_status, v.debit_cents
    FROM v3_oa_voucher_relation_active r JOIN v3_ncc_voucher_active v ON v.id = r.voucher_id`);
  const vrelAll = all('SELECT r.voucher_id, r.oa_id, r.allocation_cents, d.process_type, d.amount_cents, d.amount_source FROM v3_oa_voucher_relation_active r JOIN v3_oa_document d ON d.id = r.oa_id');
  const lineRows = all('SELECT voucher_id, line_no, direction, subject_path, subject_code, subject_name, summary, debit_cents, credit_cents, aux_json FROM v3_ncc_voucher_line_active ORDER BY voucher_id, line_no');
  const vouchersAll = all('SELECT id, pk_voucher, book, fiscal_year, period, voucher_no, voucher_date, summary, debit_cents, credit_cents, posting_status, oa_exempt FROM v3_ncc_voucher_active');
  const ivrRows = all(`SELECT ivr.invoice_id, ivr.voucher_id, v.fiscal_year, v.period, v.voucher_no FROM v3_invoice_voucher_relation_active ivr
    JOIN v3_ncc_voucher_active v ON v.id = ivr.voucher_id`);
  const draftRows = all('SELECT oa_id, oa_ids, id, draft_no, book, fiscal_year, period, status, total_debit_cents, total_credit_cents FROM v3_voucher_draft ORDER BY id');
  const bindRows = all('SELECT d.oa_id, d.oa_ids, b.pk_voucher FROM v3_voucher_bind_active b JOIN v3_voucher_draft d ON d.id = b.draft_id');
  const mdRows = all(`SELECT object_id, decision_type, note, operator, decided_at FROM v3_manual_decision WHERE object_type='oa'
    AND decision_type IN ('amount_verified','invoice_short_waived','invoice_short_deferred','invoice_over_carry','manual_no_action')`);
  // 2026-12-22：与 statusModel 同口径——人工登记「已核实对应关系」（发票已认证/已验收）的票不再算待回写
  const wbvRows = all(`SELECT dedupe_key FROM v3_manual_decision WHERE object_type='relation' AND decision_type='writeback_verified'`);
  const wbvSet = new Set(wbvRows.map(r => r.dedupe_key));
  const yLines = all('SELECT id, inv_no, keep_no, pro_id, pro_name, amount_tax_cents, tax_cents, deduction_cents, source_invoice_id, inv_type, fetched_at, book_period, book_no, billing_date, operate_status, cost_type, cost_type_name, commodity FROM v3_yishui_invoice_line');
  const attRows = all("SELECT id, oa_id, file_name, is_invoice, ocr_status FROM v3_oa_attachment WHERE ocr_status='failed'");
  const yInv = all('SELECT id, ys_id, invoice_no, invoice_date, seller_tax_no, total_cents FROM v3_yishui_invoice');
  // 2026-12-22 F-374 四次修订（方案 B）：OA 表单子表（补助明细表）按单据分组，供 T0 一票多明细行逐行配对。
  //   旧库/测试夹具未跑迁移 0023 时没有该表 → 返回空子表（发票按原口径转人工，不崩服务）。
  const ML = R.invoiceMatch.formal && R.invoiceMatch.formal.multiLine;
  const subByOa = new Map();
  if (ML && ML.enabled) {
    try {
      for (const r of all('SELECT oa_id, table_name, row_no, row_json FROM v3_oa_document_subtable WHERE table_name=? ORDER BY oa_id, row_no', ML.subTable)) {
        let rec = null; try { rec = JSON.parse(r.row_json); } catch (e) { rec = null; }
        if (!rec) continue;
        if (!subByOa.has(r.oa_id)) subByOa.set(r.oa_id, []);
        subByOa.get(r.oa_id).push(rec);
      }
    } catch (e) { /* 未迁移 0023 的库：无子表 */ }
  }

  const docById = new Map(docs.map(d => [d.id, d]));
  const invByOa = group(invRows, 'oa_id'); const relByInv = group(invRows, 'id');
  const oasOfInv = new Map();
  for (const r of invRows) { if (!oasOfInv.has(r.id)) oasOfInv.set(r.id, new Set()); oasOfInv.get(r.id).add(Number(r.oa_id)); }
  const vouByOa = group(vouRows, 'oa_id'); const vrelByV = group(vrelAll, 'voucher_id');
  const linesByV = group(lineRows, 'voucher_id'); const ivrByInv = new Map(ivrRows.map(r => [r.invoice_id, r]));
  const yLinesByNo = group(yLines.filter(l => l.inv_no), 'inv_no');
  const drafts = indexDrafts(draftRows, bindRows, R);
  const attByOa = group(attRows, 'oa_id');
  const avByOa = new Map(); const waiverByOa = new Map(); const noActionByOa = new Map();
  for (const r of mdRows) {
    const id = Number(r.object_id); const rec = { note: r.note, operator: r.operator, decidedAt: r.decided_at };
    if (r.decision_type === 'amount_verified') { avByOa.set(id, rec); continue; }
    // 2026-12-14：人工结单（「无需处理」）——与 statusModel 同口径，让状态机早退到 no_action
    if (r.decision_type === 'manual_no_action') { noActionByOa.set(id, rec); continue; }
    const cur = waiverByOa.get(id) || {};
    if (r.decision_type === 'invoice_short_waived') cur.short = rec;
    else if (r.decision_type === 'invoice_short_deferred') cur.deferred = rec;
    else cur.carry = rec;
    waiverByOa.set(id, cur);
  }
  const proOfBook = new Map(cfg.books.books.map(b => [b.key, String(b.yishui.proId)]));
  const bookLabel = k => N.labels.book(k, cfg.books, R);
  const invBooks = new Map();
  for (const r of invRows) { const d = docById.get(r.oa_id); if (d && d.project) { if (!invBooks.has(r.id)) invBooks.set(r.id, new Set()); invBooks.get(r.id).add(d.project); } }
  for (const r of all('SELECT r.invoice_id, v.book FROM v3_invoice_voucher_relation_active r JOIN v3_ncc_voucher_active v ON v.id = r.voucher_id')) {
    if (!invBooks.has(r.invoice_id)) invBooks.set(r.invoice_id, new Set()); invBooks.get(r.invoice_id).add(r.book);
  }
  const booksOfInv = id => [...(invBooks.get(id) || [])];

  // ---------- 原因收集 ----------
  const reasons = new Map();   // key -> Map(objKey -> item)
  const put = (key, item) => {
    if (!reasons.has(key)) reasons.set(key, new Map());
    const m = reasons.get(key); const k = `${item.objectType}:${item.objectId}`;
    if (!m.has(k)) m.set(k, item); else if (item.reason && !m.get(k).reason.includes(item.reason)) m.get(k).reason += '；' + item.reason;
  };
  const docItem = (d, reason, extra = {}) => ({ objectType: 'oa', objectId: d.id, docNo: d.doc_no, title: d.title, books: d.project ? [d.project] : [], month: monthOf(d.business_date || d.completed_at), amountCents: d.amount_cents, reason: reason || '', ...extra });
  const invItem = (i, reason, extra = {}) => ({ objectType: 'invoice', objectId: i.id, docNo: i.invoice_no, title: i.seller_name || '', books: booksOfInv(i.id), month: monthOf(i.invoice_date), amountCents: i.total_cents, reason: reason || '', ...extra });
  const vouItem = (v, reason, extra = {}) => ({ objectType: 'voucher', objectId: v.id, docNo: `${v.book}-${v.fiscal_year}-${pad2(v.period)}-${v.voucher_no}`, title: v.summary || '', books: [v.book], month: `${v.fiscal_year}-${pad2(v.period)}`, amountCents: v.debit_cents, reason: reason || '', ...extra });

  // 发票级：匹配（T0 / 三项）、抵扣（D2/D5）、购买方（F-333/D5）
  const formalCands = yLines.map(l => ({ id: l.id, invoiceNo: l.inv_no, keepNo: l.keep_no, amountCents: l.amount_tax_cents, proId: l.pro_id, ysId: l.source_invoice_id,
    fetchedAt: l.fetched_at, proName: l.pro_name, bookPeriod: l.book_period, bookNo: l.book_no, billingDate: l.billing_date }));
  const ordCands = yInv.map(y => ({ id: y.id, invoiceNo: y.invoice_no, invoiceDate: y.invoice_date, sellerTaxNo: y.seller_tax_no, amountCents: y.total_cents }));
  const OOS = R.invoiceMatch.formal.periodScope.status;
  const invState = new Map();
  for (const i of invoicesAll) {
    const books = booksOfInv(i.id);
    const linkedProIds = books.map(b => proOfBook.get(b) || `?${b}`);
    const invIn = { invoiceType: i.invoice_type, invoiceNo: i.invoice_no, invoiceDate: i.invoice_date, sellerTaxNo: i.seller_tax_no, amountCents: i.total_cents, linkedProIds };
    const formal = N.invoiceMatch.isFormal(invIn, R);
    // 方案 B 上下文：发票必须只关联一张在范围 OA 单据，才拿它的补助明细子表做逐行配对（多张/未关联 → 空子表，按原口径转人工）
    const linkedOas = [...(oasOfInv.get(i.id) || [])];
    const subRows = formal && linkedOas.length === 1 ? (subByOa.get(linkedOas[0]) || []) : [];
    let m;
    try { m = N.invoiceMatch.match(invIn, formal ? formalCands : ordCands, R, { books: cfg.books, subRows }); } catch (e) { m = { status: 'error', reason: e.message }; }
    const ded = N.deduction.deductionOf({ invoiceNo: i.invoice_no, invoiceType: i.invoice_type, typeCode: i.invoice_type, taxCents: i.tax_cents, deductibleCents: i.deductible_cents, deductionStatus: i.deduction_status }, R);
    const buyer = N.invoiceMatch.buyerCheck({ buyerName: i.buyer_name, buyerTaxNo: i.buyer_tax_no }, R);
    const flags = [];
    if (m.status === OOS) { flags.push(OOS); put('out_of_scope', invItem(i, `票期间 ${m.scope ? m.scope.period : ''} 早于账簿起点 ${m.scope ? m.scope.start : ''}`)); }
    else if (formal && m.status !== 'matched') put('t0_manual', invItem(i, (board.t0ManualReasons || {})[m.reason] || m.reason || m.status, { reasonCode: m.reason || m.status }));
    else if (!formal && m.pendingRefetch) { flags.push(R.invoiceMatch.sellerTaxMissing.flag); put('seller_tax_pending', invItem(i, m.label || (m.pendingSide === 'invoice' ? '发票侧缺销方税号' : '易税候选缺销方税号'))); }
    else if (!formal && m.status === 'manual') put('relation_conflict', invItem(i, `同号命中 ${m.count || '多'} 条易税记录`));
    if (ded.state !== 'ok') put('d5_missing', invItem(i, ded.reason));
    if (!buyer.ok && buyer.code === 'buyer_missing') put('d5_missing', invItem(i, '购买方名称与税号均缺失'));
    invState.set(i.id, { match: m.status, formal, deduction: ded, buyer, flags });
  }

  // 凭证级：借贷平衡（容差 0）
  const tol = cfg.app.thresholds.amountToleranceCents;
  const vouState = new Map();
  for (const v of vouchersAll) {
    const ls = linesByV.get(v.id) || [];
    const dr = ls.reduce((s, l) => s + (Number(l.debit_cents) || 0), 0);
    const cr = ls.reduce((s, l) => s + (Number(l.credit_cents) || 0), 0);
    const diff = dr - cr;
    vouState.set(v.id, { debitCents: dr, creditCents: cr, diffCents: diff, blocked: ls.length > 0 && Math.abs(diff) > tol });
    if (ls.length && Math.abs(diff) > tol) put('voucher_unbalanced', vouItem(v, `借方 ${yuanText(dr)} 元 − 贷方 ${yuanText(cr)} 元 = 差额 ${yuanText(diff)} 元`, { diffCents: diff }));
  }
  for (const d of draftRows) {
    if (drafts.isCancelled(d)) continue;
    const diff = (Number(d.total_debit_cents) || 0) - (Number(d.total_credit_cents) || 0);
    if (Math.abs(diff) > tol) put('voucher_unbalanced', { objectType: 'draft', objectId: d.id, docNo: d.draft_no, title: '', books: d.book ? [d.book] : [], month: d.fiscal_year ? `${d.fiscal_year}-${pad2(d.period)}` : null, amountCents: d.total_debit_cents, reason: `草稿借贷差额 ${yuanText(diff)} 元`, diffCents: diff });
  }

  // 单据级：OA 金额（11-26 11:45：先标题金额，再按配置取表单字段）+ 状态机 / 闭环 / 异常（3.0）
  const amt3 = new Map();
  for (const d of docs) amt3.set(d.id, N.oaAmount.amountOf(N.oaAmount.docOf(d), fieldsByOa.get(d.id) || [], R, { labelMap: cfg.oaFieldMap.map }));
  const amtOf = d => amt3.get(d.id).amountCents;
  const sharedInv = new Set([...relByInv].filter(([, rs]) => rs.length > 1).map(([k]) => k));
  const groupOf = oaId => {
    const seenD = new Set([oaId]); const seenI = new Set(); const q = [oaId];
    while (q.length) { const d = q.pop(); for (const r of invByOa.get(d) || []) if (!seenI.has(r.id)) { seenI.add(r.id); for (const r2 of relByInv.get(r.id)) if (!seenD.has(r2.oa_id)) { seenD.add(r2.oa_id); q.push(r2.oa_id); } } }
    return { docIds: [...seenD], invIds: [...seenI] };
  };
  const subsidyOf = oaId => { const v = fv(oaId, 'subsidy_total'); return v == null ? null : N.kit.parseCents(v); };
  // deductionStatus 是 2.1 遗留列（CHECK 只允许 pending/confirmed/missing，不可抵扣票种永远停在 pending）；
  // 口径以 deduction.js 为准 → 同时给出 deductionClass / deductionRequired，任何展示不要直接读 deductionStatus。
  const baseInvoices = d => (invByOa.get(d.id) || []).map(r => ({ id: r.id, invoiceNo: r.invoice_no, invoiceType: r.invoice_type, typeCode: r.invoice_type, amountCents: r.amount_cents, taxCents: r.tax_cents,
    totalCents: r.total_cents, deductibleCents: r.deductible_cents, collectionStatus: r.collection_status, deductionStatus: r.deduction_status,
    deductionClass: N.deduction.classOf(r.invoice_type, R), deductionRequired: N.deduction.classOf(r.invoice_type, R) === 'deductible', sourceType: r.source_type,
    yishuiId: r.yishui_id, relationConfirmed: Number(r.rel_confirmed) === 1, relationSource: r.rel_source, costItem: r.cost_item, sellerName: r.seller_name, shared: sharedInv.has(r.id) }));
  const writebackOf = invs => {
    const linked = invs.filter(i => ivrByInv.has(i.id)); const pend = [];
    for (const i of linked) {
      const v = ivrByInv.get(i.id); const want = `${v.fiscal_year}-${pad2(v.period)}`;
      if (wbvSet.has('wbv|' + v.voucher_id + '|' + i.id)) continue;
      if (!(yLinesByNo.get(i.invoiceNo) || []).some(l => l.book_period === want && String(l.book_no || '').trim() === String(v.voucher_no))) pend.push(i.invoiceNo);
    }
    return { required: linked.length > 0, ok: linked.length === 0 ? true : pend.length === 0, pendingCount: pend.length, pendingNos: pend.slice(0, 10) };
  };
  const checks3 = d => (vouByOa.get(d.id) || []).map(v => {
    const rel = vrelByV.get(v.id) || [];
    const ds = rel.map(r => ({ processType: r.process_type, amountCents: r.allocation_cents != null ? r.allocation_cents : amtOf(docById.get(r.oa_id)) }));
    const ls = (linesByV.get(v.id) || []).map(l => ({ lineNo: l.line_no, subjectCode: l.subject_code, summary: l.summary, debitCents: l.debit_cents, creditCents: l.credit_cents }));
    return N.closure.voucherCheck({ voucherId: v.id, voucherNo: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`, debitCents: v.debit_cents, lines: ls, docs: ds }, d.process_type, R);
  });
  const voucherCtx = d => {
    const vs = vouByOa.get(d.id) || [];
    return { ...drafts.forOa(d.id), postedCount: vs.filter(v => v.posting_status === 'posted').length,
      allocations: N.status.voucherAllocations(vs, amt3.get(d.id).ok ? amtOf(d) : null) };
  };

  const docState = new Map();
  const reader = N.status.createStatusReader(R);
  for (const d of docs) {
    let result = null; let error = null; let ctx = null;
    try {
      const judged = N.needInvoice.judge({ processType: d.process_type, needsInvoiceFinal: d.needs_invoice_final }, R);
      const invoices = baseInvoices(d);
      let sharedGroup = null;
      if (invoices.some(i => i.shared)) {
        const g = groupOf(d.id); const formal = R.closure.formalInvoiceTypes;
        const amts = g.docIds.map(id => { const a = amtOf(docById.get(id)); return a == null ? null : a - (subsidyOf(id) || 0); });
        const invSum = g.invIds.map(id => invById.get(id)).filter(i => i && !formal.includes(i.invoice_type)).reduce((x, i) => x + (i.total_cents || 0), 0);
        sharedGroup = { oaNetSumCents: amts.some(a => a == null) ? null : amts.reduce((x, a) => x + a, 0), invoiceSumCents: invSum };
      }
      ctx = { oa: { id: d.id, docNo: d.doc_no, title: d.title, applicant: d.applicant, project: d.project, businessScope: d.business_scope, processType: d.process_type,
        reportType: d.process_type === 'report' ? N.processClassify.reportType(d.title, d.doc_no, R) : null, amountCents: amtOf(d), amountUnsourced: !amt3.get(d.id).ok, amountNotRequired: !!amt3.get(d.id).notRequired,
        need: judged.need, needAction: judged.action, needVoucher: N.needInvoice.needVoucher(d.process_type, R) && !N.processClassify.isFundPlan(d.process_type, d.doc_no, R),
        missingAction: judged.need === true ? judged.action : null, subsidyCents: subsidyOf(d.id) || null, amountVerified: avByOa.get(d.id) || null,
        manualNoAction: noActionByOa.get(d.id) || null,
        invoiceShortWaived: (waiverByOa.get(d.id) || {}).short || null,
        invoiceShortDeferred: (waiverByOa.get(d.id) || {}).deferred || null,
        invoiceOverCarry: (waiverByOa.get(d.id) || {}).carry || null,
        poolEligible: N.needInvoice.poolEligible(d.process_type, R) && !N.processClassify.isFundPlan(d.process_type, d.doc_no, R) },
      invoices, sharedGroup, writeback: writebackOf(invoices), voucher: { ...voucherCtx(d), checks: checks3(d) },
      attachments: (attByOa.get(d.id) || []).map(a => ({ id: a.id, fileName: a.file_name, isInvoice: a.is_invoice, ocrStatus: a.ocr_status })) };
      ctx.deduction = N.deduction.deductionState(invoices, R);
      ctx.collection = N.status.collectionState(invoices, R);
      // 2026-12-16 后续补票进度（与 statusModel 同口径）
      {
        const oaAmtC = ctx.oa.amountCents == null ? 0 : Number(ctx.oa.amountCents);
        const allocatedCents = ctx.voucher.allocations.reduce((s, v) => s + Number(v.allocationCents), 0);
        const unbookedInvoiceCents = invoices.filter(i => !ivrByInv.has(i.id)).reduce((s, i) => s + (Number(i.totalCents) || 0), 0);
        ctx.deferred = { active: !!ctx.oa.invoiceShortDeferred, allocatedCents, remainingCents: Math.max(0, oaAmtC - allocatedCents), unbookedInvoiceCents };
      }
      ctx.closure = N.closure.evaluate(ctx, R);
      // 2026-12-22：与 statusModel 同口径——票额覆盖闸门（待补票）依赖 closure 的 amount_consistent 明细，缺了会把待补票判成待生成凭证
      {
        const c7 = (ctx.closure.checks || []).find(x => x.key === 'amount_consistent');
        const d7 = (c7 && c7.detail) || {};
        ctx.coverage = {
          compared: d7.invoiceCompared !== false && !d7.ctripSkip,
          invoiceCents: d7.invoiceTotalCents == null ? null : Number(d7.invoiceTotalCents),
          oaNetCents: d7.oaNetCents == null ? null : Number(d7.oaNetCents),
          diffCents: d7.diffOaInvoiceSigned == null ? null : Number(d7.diffOaInvoiceSigned),
          waived: !!ctx.oa.invoiceShortWaived, deferred: !!ctx.oa.invoiceShortDeferred, carry: !!ctx.oa.invoiceOverCarry, toleranceCents: R.closure.toleranceCents,
        };
      }
      result = reader.evaluate(ctx);
    } catch (e) { error = e.message; }
    const inScope = d.business_scope === R.status.inScopeCode;
    // 2026-12-23 统一守卫（与 workbench.live / 前端 needOfRow 同口径）：已终结（group=done）单据不再挂
    //   原因/阻断标记 —— 否则历史残留（如 oa_amount_unsourced）会让「已闭环/无需处理」的单据继续出现在待办与异常里。
    const { status: st = null, statusView = reader.viewOf(null), exceptions = [], activeExceptions = [] } = result || {};
    // 2026-12-30（issue #26）：verdict 是 statusView 之上的四值投影（done/wait/blocked/unknown），与 statusModel 同一纯函数。
    const verdictInfo = st ? N.verdict.ofDoc({ status: st, oa: (ctx && ctx.oa) || {} }, R) : { verdict: 'unknown', code: 'no_ctx' };
    const terminal = statusView.terminal;
    const keys = new Set();
    if (inScope && !terminal && !amt3.get(d.id).ok) { put('oa_amount_unsourced', docItem(d, amt3.get(d.id).reason)); keys.add('oa_amount_unsourced'); }
    if (inScope && !terminal) {
      for (const x of activeExceptions) {
        const rk = board.exceptionReason[x.type] || `exc:${x.type}`;
        if (rk === 'd5_missing' || rk === 'relation_conflict') { keys.add(rk); continue; }   // 发票级已逐张登记，单据只记关联
        const label = R.exceptions.types[x.type] ? R.exceptions.types[x.type].label : x.type;
        put(rk, docItem(d, x.reason || label, { exceptionType: x.type }));
        keys.add(rk);
      }
      for (const r of invByOa.get(d.id) || []) {
        const s = invState.get(r.id); if (!s) continue;
        if (s.flags.length) s.flags.forEach(f => keys.add(f === OOS ? 'out_of_scope' : 'seller_tax_pending'));
        if (s.formal && s.match !== 'matched' && s.match !== OOS) keys.add('t0_manual');
        if (s.deduction.state !== 'ok') keys.add('d5_missing');
      }
      for (const v of vouByOa.get(d.id) || []) if ((vouState.get(v.id) || {}).blocked) keys.add('voucher_unbalanced');
    }
    docState.set(d.id, { status: st ? st.status : null, statusView, verdict: verdictInfo.verdict, verdictCode: verdictInfo.code, nextAction: st ? st.nextAction : null,
      closure: (ctx && ctx.closure) || null, rawExceptions: exceptions, exceptions: activeExceptions,
      error, inScope, reasonKeys: [...keys], amount: amt3.get(d.id) });
  }

  return {
    builtAt: new Date().toISOString(), ms: Date.now() - t0, board,
    docs, docById, docState, invoicesAll, invById, invState, invByOa, vouchersAll, vouState, vouByOa, linesByV, yLinesByNo, fieldsByOa, ivrByInv, draftByOa: drafts.draftByOa,
    reasons, bookLabel, monthOf, pad2,
    counts: { docs: docs.length, invoices: invoicesAll.length, vouchers: vouchersAll.length },
  };
}

let cache = null;
let cacheDb = null;
let cacheDv = null;
// 2026-12-16：原先只在 ?refresh=1 或进程重启时重建，跨天/隔次同步入库的新单（子进程或独立写连接提交）
//   在缓存里查不到，chain 会回 404 并被前端误显示成「接口未就绪」。用 SQLite data_version 检测其它连接
//   的提交，版本变了就重建；仍保留 ?refresh=1 强制重建。
function getModel(cfg, db, { refresh = false } = {}) {
  let dv = null;
  try { const r = db.prepare('PRAGMA data_version').get(); dv = r ? r.data_version : null; } catch (e) { dv = null; }
  if (!cache || refresh || cacheDb !== db || (dv !== null && dv !== cacheDv)) {
    cache = build(cfg, db);
    cacheDb = db; cacheDv = dv;
  }
  return cache;
}
function resetModel() { cache = null; cacheDb = null; cacheDv = null; }

module.exports = { build, getModel, resetModel, loadBoard };
