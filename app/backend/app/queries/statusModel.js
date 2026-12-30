'use strict';
/**
 * 3.0 状态读模型（P3）：单据 + 发票 + 抵扣 + 凭证 + 回写 → P2 纯规则 → 状态 / 闭环 / 异常 / 原因。
 *
 * 与 2.1 statusService.buildContexts 输出同形（ctx.oa / invoices / voucher / writeback / closure / status / exceptions），
 * 但：①只读，绝不落库（2.1 的“读时自愈”在 3.0 改为纯计算，落库入口是 POST /api/v3/recalc，并行期经网关拒绝）；
 *     ②全部查询经 v3_ 视图（凭证 vanished 过滤）；③口径全部来自 P2 规则：OA 金额只认表单（oaAmount）、
 *     D1 凭证明细行比对（closure.voucherCheck）、合开票按单据组整体比对（sharedGroup）、D2 抵扣（deduction）、零容差。
 */
const N = require('../../domain/rules');
const { indexDrafts } = require('../../domain/rules/draftSelection');
const { rt, cached } = require('./_runtime');

const group = (rows, k) => { const m = new Map(); for (const r of rows) { const key = r[k]; if (!m.has(key)) m.set(key, []); m.get(key).push(r); } return m; };
const periodStr = (fy, p) => { const s = String(p); return `${fy}-${s.length === 1 ? '0' + s : s}`; };

/** 一次性装载（按库版本缓存） */
function load() {
  return cached('statusModel.data', () => {
    const { repo: q, cfg } = rt();
    const R = cfg.rules;
    const docsAll = q.all(`SELECT id, doc_no, fd_id, process_type, title, applicant, department, project, amount_cents, amount_source,
      business_date, completed_at, needs_invoice_auto, needs_invoice_final, missing_action, business_scope, processing_status, next_action
      FROM v3_oa_document`);
    const docById = new Map(docsAll.map(d => [d.id, d]));
    const fieldsByOa = group(q.all('SELECT oa_id, field_key, field_name, field_value FROM v3_oa_document_field ORDER BY id'), 'oa_id');
    const invRows = q.all(`SELECT r.oa_id, r.confirmed AS rel_confirmed, r.relation_source AS rel_source, r.cost_item,
        i.id, i.invoice_no, i.invoice_date, i.seller_name, i.seller_tax_no, i.invoice_type, i.amount_cents, i.tax_cents, i.total_cents,
        i.deductible_cents, i.collection_status, i.deduction_status, i.source_type, i.yishui_id,
        IFNULL(dc.checked, 0) AS ded_checked
      FROM v3_oa_invoice_relation r JOIN v3_invoice i ON i.id = r.invoice_id
      LEFT JOIN v3_deduction_check dc ON dc.invoice_id = i.id`);
    const invoicesAll = new Map(q.all('SELECT id, invoice_no, invoice_type, total_cents FROM v3_invoice').map(i => [i.id, i]));
    const vouRows = q.all(`SELECT r.oa_id, r.allocation_cents, v.id, v.pk_voucher, v.book, v.fiscal_year, v.period, v.voucher_no, v.posting_status, v.debit_cents
      FROM v3_oa_voucher_relation_active r JOIN v3_ncc_voucher_active v ON v.id = r.voucher_id`);
    const vrelAll = q.all(`SELECT r.voucher_id, r.oa_id, r.allocation_cents FROM v3_oa_voucher_relation_active r`);
    const lineRows = q.all(`SELECT voucher_id, line_no, subject_code, subject_name, summary, debit_cents, credit_cents
      FROM v3_ncc_voucher_line_active ORDER BY voucher_id, line_no`);
    const ivrRows = q.all(`SELECT ivr.invoice_id, ivr.voucher_id, v.fiscal_year, v.period, v.voucher_no, v.posting_status
      FROM v3_invoice_voucher_relation_active ivr JOIN v3_ncc_voucher_active v ON v.id = ivr.voucher_id`);
    const draftRows = q.all('SELECT oa_id, oa_ids, id, status, total_debit_cents FROM v3_voucher_draft ORDER BY id');
    const bindRows = q.all(`SELECT d.oa_id, d.oa_ids, b.pk_voucher, b.period, b.voucher_no, d.status
      FROM v3_voucher_bind_active b JOIN v3_voucher_draft d ON d.id = b.draft_id`);
    const mdRows = q.all(`SELECT object_id, decision_type, note, operator, decided_at FROM v3_manual_decision
      WHERE object_type='oa' AND decision_type IN ('amount_verified','invoice_short_waived','invoice_short_deferred','invoice_over_carry','manual_no_action')`);
    // 2026-12-17：易税已认证/已验收（改不了号）的票，重新回写时登记「已核实对应关系，按现有情况回写」
    const wbvRows = q.all(`SELECT dedupe_key FROM v3_manual_decision
      WHERE object_type='relation' AND decision_type='writeback_verified'`).map(r => r.dedupe_key);
    const yLines = q.all(`SELECT inv_no, book_period, book_no FROM v3_yishui_invoice_line WHERE book_no IS NOT NULL AND book_no <> ''`);
    const attRows = q.all(`SELECT id, oa_id, file_name, is_invoice, ocr_status FROM v3_oa_attachment WHERE ocr_status='failed'`);

    // OA 金额（2026-11-26 11:45：先标题金额，标题无金额再按 oa-amount.json#fieldPriority 取表单字段；人工不是来源）
    const amount = new Map();
    for (const d of docsAll) {
      amount.set(d.id, N.oaAmount.amountOf(N.oaAmount.docOf(d),
        fieldsByOa.get(d.id) || [], R, { labelMap: cfg.oaFieldMap.map }));
    }
    return { docsAll, docById, fieldsByOa, invRows, invoicesAll, vouRows, vrelAll, lineRows, ivrRows, draftRows, bindRows, mdRows, wbvRows: new Set(wbvRows), yLines, attRows, amount };
  });
}

function fieldOf(D, oaId, key) {
  const r = (D.fieldsByOa.get(oaId) || []).find(f => f.field_key === key && f.field_value != null && String(f.field_value).trim() !== '');
  return r ? String(r.field_value) : null;
}

/** 全部在范围内单据的上下文（按库版本缓存） */
function contexts() {
  return cached('statusModel.contexts', () => {
    const D = load();
    const { R } = rt();
    const invByOa = group(D.invRows, 'oa_id'); const vouByOa = group(D.vouRows, 'oa_id'); const vrelByV = group(D.vrelAll, 'voucher_id');
    const linesByV = group(D.lineRows, 'voucher_id'); const ivrByInv = new Map(D.ivrRows.map(r => [r.invoice_id, r]));
    const relByInv = group(D.invRows, 'id');
    const drafts = indexDrafts(D.draftRows, D.bindRows, R);
    const linesByNo = group(D.yLines, 'inv_no');
    const attByOa = group(D.attRows, 'oa_id');
    const avByOa = new Map(); const waiverByOa = new Map(); const noActionByOa = new Map();
    for (const r of D.mdRows) {
      const id = Number(r.object_id); const rec = { note: r.note, operator: r.operator, decidedAt: r.decided_at };
      if (r.decision_type === 'amount_verified') { avByOa.set(id, rec); continue; }
      // 2026-12-14：人工结单（「无需处理」）单独一张表——它不改需票判定，只让状态机早退到 no_action
      if (r.decision_type === 'manual_no_action') { noActionByOa.set(id, rec); continue; }
      const cur = waiverByOa.get(id) || {};
      if (r.decision_type === 'invoice_short_waived') cur.short = rec;
      else if (r.decision_type === 'invoice_short_deferred') cur.deferred = rec;
      else cur.carry = rec;
      waiverByOa.set(id, cur);
    }
    const amtOf = id => { const a = D.amount.get(id); return a && a.ok ? a.amountCents : null; };
    const sharedInv = new Set([...relByInv].filter(([, rs]) => rs.length > 1).map(([k]) => k));
    const groupOf = (oaId) => {
      const seenD = new Set([oaId]); const seenI = new Set(); const st = [oaId];
      while (st.length) { const d = st.pop(); for (const r of invByOa.get(d) || []) if (!seenI.has(r.id)) { seenI.add(r.id); for (const r2 of relByInv.get(r.id)) if (!seenD.has(r2.oa_id)) { seenD.add(r2.oa_id); st.push(r2.oa_id); } } }
      return { docIds: [...seenD], invIds: [...seenI] };
    };
    const subsidyOf = id => { const v = fieldOf(D, id, 'subsidy_total'); return v == null ? null : N.kit.parseCents(v); };

    const list = []; const byId = new Map();
    const reader = N.status.createStatusReader(R);
    const docs = D.docsAll.filter(d => d.business_scope === R.status.inScopeCode)
      .sort((a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || '')) || b.id - a.id);
    for (const d of docs) {
      const judged = N.needInvoice.judge({ processType: d.process_type, needsInvoiceFinal: d.needs_invoice_final }, R);
      const am = D.amount.get(d.id);
      let invoices = (invByOa.get(d.id) || []).map(r => ({
        id: r.id, invoiceNo: r.invoice_no, invoiceType: r.invoice_type, typeCode: r.invoice_type, amountCents: r.amount_cents, taxCents: r.tax_cents,
        totalCents: r.total_cents, allocatedCents: null, deductibleCents: r.deductible_cents, collectionStatus: r.collection_status,
        deductionStatus: r.deduction_status, sourceType: r.source_type, yishuiId: r.yishui_id, deductionChecked: Number(r.ded_checked) === 1,
        // 口径字段（deductionStatus 是 2.1 遗留列，不可抵扣票种恒 pending，不能当完成度用）
        deductionClass: N.deduction.classOf(r.invoice_type, R), deductionRequired: N.deduction.classOf(r.invoice_type, R) === 'deductible',
        relationConfirmed: Number(r.rel_confirmed) === 1, relationSource: r.rel_source, costItem: r.cost_item, sellerName: r.seller_name,
        shared: sharedInv.has(r.id),
      }));
      let sharedGroup = null;
      if (invoices.some(i => i.shared)) {
        const g = groupOf(d.id); const formal = R.closure.formalInvoiceTypes;
        const amts = g.docIds.map(id => { const a = amtOf(id); return a == null ? null : a - (subsidyOf(id) || 0); });
        const invSum = g.invIds.map(id => D.invoicesAll.get(id)).filter(i => i && !formal.includes(i.invoice_type)).reduce((x, i) => x + (i.total_cents || 0), 0);
        sharedGroup = { docIds: g.docIds, invoiceIds: g.invIds, oaNetSumCents: amts.some(a => a == null) ? null : amts.reduce((x, a) => x + a, 0), invoiceSumCents: invSum };
      }
      const vs = vouByOa.get(d.id) || [];
      const posted = vs.filter(v => v.posting_status === 'posted');
      const draft = drafts.draftByOa.get(d.id);
      const linked = invoices.filter(i => ivrByInv.has(i.id)); const pend = [];
      for (const i of linked) {
        const v = ivrByInv.get(i.id); const want = periodStr(v.fiscal_year, v.period);
        // 已登记「已核实对应关系」（发票已认证/已验收，按易税现有情况）→ 不再算待回写
        if (D.wbvRows.has('wbv|' + v.voucher_id + '|' + i.id)) continue;
        if (!(linesByNo.get(i.invoiceNo) || []).some(l => l.book_period === want && String(l.book_no || '').trim() === String(v.voucher_no))) pend.push(i.invoiceNo);
      }
      const checks = vs.map(v => {
        const rel = vrelByV.get(v.id) || [];
        const ds = rel.map(r => { const dd = D.docById.get(r.oa_id) || {}; return { oaId: r.oa_id, processType: dd.process_type, amountCents: r.allocation_cents != null ? r.allocation_cents : amtOf(r.oa_id) }; });
        const ls = (linesByV.get(v.id) || []).map(l => ({ lineNo: l.line_no, subjectCode: l.subject_code, summary: l.summary, debitCents: l.debit_cents, creditCents: l.credit_cents }));
        return N.closure.voucherCheck({ voucherId: v.id, voucherNo: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`, debitCents: v.debit_cents, lines: ls, docs: ds }, d.process_type, R);
      });
      const ctx = {
        oa: {
          id: d.id, docNo: d.doc_no, title: d.title, applicant: d.applicant, project: d.project, businessScope: d.business_scope,
          processType: d.process_type, reportType: d.process_type === 'report' ? N.processClassify.reportType(d.title, d.doc_no, R) : null,
          amountCents: am && am.ok ? am.amountCents : null, amountSource: am && am.ok ? am.source : null, amountUnsourced: !(am && am.ok), amountNotRequired: !!(am && am.notRequired),
          amountReason: am && !am.ok ? am.reason : null, storedAmountCents: d.amount_cents, storedAmountSource: d.amount_source,
          need: judged.need, needAction: judged.action, needSource: judged.source,
          needVoucher: N.needInvoice.needVoucher(d.process_type, R) && !N.processClassify.isFundPlan(d.process_type, d.doc_no, R),
          missingAction: judged.need === true ? judged.action : null, subsidyCents: subsidyOf(d.id) || null,
          completedAt: d.completed_at, prevStatus: d.processing_status, prevNextAction: d.next_action || null,
          amountVerified: avByOa.get(d.id) || null,
          manualNoAction: noActionByOa.get(d.id) || null,
          invoiceShortWaived: (waiverByOa.get(d.id) || {}).short || null,
          invoiceShortDeferred: (waiverByOa.get(d.id) || {}).deferred || null,
          invoiceOverCarry: (waiverByOa.get(d.id) || {}).carry || null,
          poolEligible: N.needInvoice.poolEligible(d.process_type, R) && !N.processClassify.isFundPlan(d.process_type, d.doc_no, R),
        },
        invoices, sharedGroup,
        voucher: {
          ...drafts.forOa(d.id), postedCount: posted.length,
          debitCents: (draft && draft.total_debit_cents) || (posted.length === 1 ? posted[0].debit_cents : null), checks,
          // 2026-12-15（3 处防重复拦截 ③）：本单在各现存凭证上的占用额（缺省回退单据金额），供「累计占用超过单据金额」异常派生
          allocations: N.status.voucherAllocations(vs, amtOf(d.id)),
        },
        // applicable=false 表示「没关联凭证 → 回写还没到」，与 2.1 voucherQuery 的 null（不适用/未到）同义；
        // required 保留 2.1 字段名供 status.js 判定（status.js 只认 required !== false && !ok → 待回写）。
        writeback: { required: linked.length > 0, applicable: linked.length > 0, ok: linked.length === 0 ? true : pend.length === 0, pendingCount: pend.length, pendingNos: pend.slice(0, 10) },
        attachments: (attByOa.get(d.id) || []).map(a => ({ id: a.id, fileName: a.file_name, isInvoice: a.is_invoice, ocrStatus: a.ocr_status })),
        needJudge: judged,
      };
      ctx.collection = N.status.collectionState(invoices, R);
      ctx.deduction = N.deduction.deductionState(invoices, R);
      ctx.closure = N.closure.evaluate(ctx, R);
      const c7 = (ctx.closure.checks || []).find(x => x.key === 'amount_consistent');
      const d7 = (c7 && c7.detail) || {};
      ctx.coverage = {
        compared: d7.invoiceCompared !== false && !d7.ctripSkip,
        invoiceCents: d7.invoiceTotalCents == null ? null : Number(d7.invoiceTotalCents),
        oaNetCents: d7.oaNetCents == null ? null : Number(d7.oaNetCents),
        diffCents: d7.diffOaInvoiceSigned == null ? null : Number(d7.diffOaInvoiceSigned),
        waived: !!ctx.oa.invoiceShortWaived, deferred: !!ctx.oa.invoiceShortDeferred, carry: !!ctx.oa.invoiceOverCarry, toleranceCents: R.closure.toleranceCents,
      };
      // 2026-12-16 后续补票进度：已占用（凭证分摊额，缺省回退单据金额）/ 剩余待补 / 未入账发票合计
      const oaAmtC = ctx.oa.amountCents == null ? 0 : Number(ctx.oa.amountCents);
      const allocatedCents = ctx.voucher.allocations.reduce((s, v) => s + Number(v.allocationCents), 0);
      const unbookedInvoiceCents = invoices.filter(i => !ivrByInv.has(i.id)).reduce((s, i) => s + (Number(i.totalCents) || 0), 0);
      ctx.deferred = { active: !!ctx.oa.invoiceShortDeferred, allocatedCents, remainingCents: Math.max(0, oaAmtC - allocatedCents), unbookedInvoiceCents };
      Object.assign(ctx, reader.evaluate(ctx));
      // 2026-12-30（issue #26 口径收敛）：verdict 是状态视图之上的四值投影（done/wait/blocked/unknown），只加字段不改状态机。
      ctx.verdict = N.verdict.ofDoc(ctx, R);
      list.push(ctx); byId.set(d.id, ctx);
    }
    return { list, byId };
  });
}

/** 与 2.1 buildContexts 同参：{docIds?, project?, limit?} → {list} */
function buildContexts(opt = {}) {
  const { list } = contexts();
  let out = list;
  if (opt.docIds && opt.docIds.length) { const s = new Set(opt.docIds.map(Number)); out = out.filter(c => s.has(c.oa.id)); }
  if (opt.project) out = out.filter(c => c.oa.project === opt.project);
  if (opt.limit) out = out.slice(0, Number(opt.limit));
  return { list: out };
}

function ctxOf(oaId) { return contexts().byId.get(Number(oaId)) || null; }
function amountOf(oaId) { return load().amount.get(Number(oaId)) || null; }

// ---------------- 「为什么是这个状态」（2.1 explain 同口径文案；零容差） ----------------
const CLOSURE_TEXT = {
  invoice_relation: '没有可用的发票', yishui_collected: '发票还没采集到易税', deduction_confirmed: '易税还没给出可抵扣额',
  voucher_bound: '还没有生成/关联 NCC 凭证', voucher_posted: 'NCC 凭证还没记账', yishui_written_back: '易税还没回写凭证号',
  amount_consistent: '单据、发票、凭证三方金额不一致',
};
const BLOCKER_TEXT = {
  out_of_scope: '不在本期范围', ctrip_zero_amount: '携程差旅金额为 0（公司直付，无个人垫付）', need_invoice_unknown: '是否需要发票还没判定',
  invoice_absent: '还没有挂发票', amount_missing: '单据金额缺失（OA 表单没有可用的金额字段）', invoice_not_collected: '发票还没采集到易税',
  invoice_amount_short: '发票合计少于单据金额（零容差）', deduction_missing: '易税还没给出可抵扣额', deduction_type_conflict: '票种不可抵扣但易税给了抵扣额（D2）',
  invoice_type_unregistered: '票种未登记抵扣口径（D2）', deduction_pending: '抵扣额待确认', voucher_absent: '还没有凭证', draft_not_exported: '凭证草稿还没写入 NCC',
  draft_not_bound: '凭证草稿还没绑定 NCC 凭证', voucher_not_posted: '凭证还没记账', writeback_pending: '易税还没回写凭证号',
  deferred_invoice_short: '差额后续补票：现票已入账，剩余差额待补票后生成补差凭证',
  deferred_voucher_pending: '差额后续补票：有未入账发票，待生成（补差）凭证',
};
const yuan = c => (Number(c || 0) / 100).toFixed(2);

function explain(ctx) {
  const out = [];
  const st = (ctx.status && ctx.status.status) || null;
  const det = (ctx.status && ctx.status.detail) || {};
  const blockerText = (code) => {
    const c = String(code).replace(/^closure:/, '');
    let text = BLOCKER_TEXT[c] || CLOSURE_TEXT[c] || c;
    if (c === 'invoice_not_collected' && det.collectionNos && det.collectionNos.length) text += `：${det.collectionNos.slice(0, 3).join('、')}`;
    if (c === 'deduction_missing' && det.deduction && (det.deduction.missingNos || []).length) text += `：${det.deduction.missingNos.slice(0, 3).join('、')}`;
    return { code: c, text };
  };
  if (st === 'not_applicable') return [{ code: 'not_applicable', text: '这类单据不需要发票（借款/转账/评审/计划等），或不在本期范围' }];
  if (st === 'no_action') {
    if (ctx.oa && ctx.oa.manualNoAction) {
      const nt = ctx.oa.manualNoAction.note ? `：${ctx.oa.manualNoAction.note}` : '';
      return [{ code: 'no_action', text: `无需处理：已人工结单${nt}（${ctx.oa.manualNoAction.operator || 'web'} / ${ctx.oa.manualNoAction.decidedAt || '—'}）` }];
    }
    return [{ code: 'no_action', text: '无需处理：携程差旅金额为 0，公司直付，没有可报销内容' }];
  }
  if (st === 'closed') {
    // 2026-12-14：票额差定性后单据闭环、但凭证侧还挂着差额（多出票额结转下期的正常形态）。
    //   闭环文案必须把这件事说清楚，否则用户看到「流程已走完」会以为凭证也齐了。
    const c7 = ((ctx.closure && ctx.closure.checks) || []).find(x => x.key === 'amount_consistent');
    const d7 = (c7 && c7.detail) || {};
    const out2 = [{ code: 'closed', text: '流程已走完' }];
    if (d7.voucherDiffWaivedBy) {
      const vm = (d7.voucherMismatch || [])[0];
      const kind = d7.voucherDiffWaivedBy === 'invoice_over_carry' ? '多出票额结转下期' : '差额无需发票';
      const tail = vm ? `凭证 ${vm.voucherNo} 仍挂 ${yuan(vm.diff)} 待关联（等下次结算/核对凭证时补）` : '凭证侧仍有差额待关联';
      out2.push({ code: 'carry_notice', text: `已定性「${kind}」：${tail}` });
    }
    return out2;
  }
  // 2026-12-16 票少场景②：差额后续补票（先按现票入账，剩余留流程）
  if (det.deferred && det.deferred.active && (st === 'waiting_invoice' || st === 'waiting_voucher')) {
    const dp = det.deferred;
    const total = (Number(dp.allocatedCents) || 0) + (Number(dp.remainingCents) || 0);
    const text = (Number(dp.unbookedInvoiceCents) || 0) > 0
      ? ((Number(dp.allocatedCents) || 0) > 0
        ? `差额后续补票：新到发票 ${yuan(dp.unbookedInvoiceCents)} 可生成补差凭证（已入账 ${yuan(dp.allocatedCents)} / 单据 ${yuan(total)}，剩余待补 ${yuan(dp.remainingCents)}）`
        : `差额后续补票：先按现票面 ${yuan(dp.unbookedInvoiceCents)} 生成凭证，剩余 ${yuan(Math.max(0, (Number(dp.remainingCents) || 0) - (Number(dp.unbookedInvoiceCents) || 0)))} 留流程待补票`)
      : `差额后续补票：已入账 ${yuan(dp.allocatedCents)} / 单据 ${yuan(total)}，待补差额 ${yuan(dp.remainingCents)}，补票到后再生成补差凭证`;
    return [{ code: ((ctx.status && ctx.status.blockers) || [])[0] || 'deferred', text }];
  }
  if (st === 'exception') {
    for (const e of (ctx.exceptions || [])) if (e.reason) out.push({ code: e.type, text: e.reason });
    for (const k of ((ctx.closure && ctx.closure.failed) || [])) {
      if (k !== 'amount_consistent') continue;
      const c7 = ((ctx.closure.checks || []).find(x => x.key === 'amount_consistent') || {}).detail || {};
      const bits = [];
      if (c7.diffOaInvoice != null && c7.diffOaInvoice > 0) bits.push(`单据 ${yuan(c7.oaAmountCents)} vs 发票合计 ${yuan(c7.invoiceTotalCents)}，差 ${yuan(c7.diffOaInvoice)}`);
      for (const m of (c7.voucherMismatch || [])) bits.push(`凭证 ${m.voucherNo} 借 ${yuan(m.debitCents)} vs 挂账单据 ${yuan(m.oaSumCents)}（${m.oaCount} 张），差 ${yuan(m.diff)}`);
      for (const u of (c7.voucherUnknown || [])) bits.push(`凭证 ${u.voucherNo} 上有 ${u.oaNullAmount} 张单据金额缺失，差额无法判定`);
      const dup = out.some(x => x.code === 'amount_mismatch' || x.code === 'amount_consistent');
      if (!dup && bits.length) out.push({ code: 'amount_consistent', text: CLOSURE_TEXT.amount_consistent + '：' + bits.join('；') });
    }
    if (out.length) return out.slice(0, 3);
  }
  const own = ((ctx.status && ctx.status.blockers) || []).map(blockerText).filter(x => x.code !== 'amount_consistent' && x.code !== 'closed');
  if (own.length) return own.slice(0, 2);
  for (const k of ((ctx.closure && ctx.closure.failed) || [])) { if (k === 'amount_consistent') continue; out.push(blockerText(k)); break; }
  if (out.length) return out.slice(0, 3);
  const e0 = (ctx.exceptions || [])[0];
  if (e0 && e0.reason) return [{ code: e0.type, text: e0.reason }];
  return st ? [{ code: st, text: (ctx.status && ctx.status.nextAction) || '待处理' }] : [];
}

/** 2.1 refreshPage 的只读替身：只算不落库（applied 恒 0；changed = 存量状态与 3.0 计算结果不同的行数） */
function refreshPage({ docIds } = {}) {
  const ids = (docIds || []).map(Number).filter(Boolean);
  if (!ids.length) return { checked: 0, changed: 0, applied: 0, items: [] };
  const { list } = buildContexts({ docIds: ids });
  const items = list.map(c => ({
    oaId: c.oa.id, status: c.status.status, nextAction: c.status.nextAction || null,
    changed: c.oa.prevStatus !== c.status.status || (c.oa.prevNextAction || null) !== (c.status.nextAction || null),
    reasons: explain(c),
  }));
  return { checked: items.length, changed: items.filter(x => x.changed).length, applied: 0, items };
}

// ---------------- 异常中心：派生（P2） + 存量（非派生 / 范围外 / 人工处置） ----------------
/**
 * 3.0 异常 = 在范围内单据按 P2 exceptions.derive 现算的异常 ∪ 存量 exception_item 中 3.0 不派生或对象不在本次范围的行。
 * 存量里已 resolved / ignored 的同键行视为人工处置，派生结果不再显示为 open。
 */
function exceptionModel() {
  return cached('statusModel.exceptions', () => {
    const { list } = contexts();
    const { repo: q, R } = rt();
    const derivable = new Set(R.exceptions.derivable);
    const stored = q.all(`SELECT id, exception_type, object_type, object_id, reason, recommended_action, status, created_at, resolved_at, resolution_note
      FROM v3_exception_item ORDER BY id`);
    const storedByKey = new Map(stored.map(o => [`${o.exception_type}|${o.object_type}|${o.object_id}`, o]));
    const scope = { oa: new Set(), invoice: new Set(), attachment: new Set() };
    const derived = new Map();
    for (const c of list) {
      scope.oa.add(String(c.oa.id));
      for (const i of c.invoices) scope.invoice.add(String(i.invoiceNo));
      for (const a of c.attachments) scope.attachment.add(String(a.id));
      for (const e of c.exceptions) {
        const k = `${e.type}|${e.objectType}|${e.objectId}`;
        // 共享票只计一次。优先关联仍需跟进的单据，独立核查提示只进异常中心。
        const prev = derived.get(k);
        if (!prev || (prev.terminalOnly && !c.statusView.terminal)) {
          derived.set(k, { ...e, oaId: c.oa.id, terminalOnly: c.statusView.terminal, auditAlert: c.auditAlerts.includes(e) });
        }
      }
    }
    const items = [];
    for (const [k, e] of derived) {
      const o = storedByKey.get(k);
      items.push({
        id: o ? o.id : null, exception_type: e.type, object_type: e.objectType, object_id: String(e.objectId), reason: e.reason,
        recommended_action: e.action || null, status: o && (o.status === 'resolved' || o.status === 'ignored') ? o.status : (o ? o.status : 'open'),
        created_at: o ? o.created_at : null, source: 'derived', oaId: e.oaId, terminalOnly: e.terminalOnly, auditAlert: e.auditAlert,
      });
    }
    const inScope = o => (o.object_type === 'oa' && scope.oa.has(String(o.object_id)))
      || (o.object_type === 'invoice' && scope.invoice.has(String(o.object_id)))
      || (o.object_type === 'attachment' && scope.attachment.has(String(o.object_id)));
    for (const o of stored) {
      const k = `${o.exception_type}|${o.object_type}|${o.object_id}`;
      if (derived.has(k)) continue;
      if (derivable.has(o.exception_type) && inScope(o) && o.exception_type !== 'oa_doc_not_found') continue;   // 3.0 已不再派生 = 条件已消除
      items.push({ ...o, source: 'stored' });
    }
    const open = items.filter(x => (!x.terminalOnly || x.auditAlert) && (x.status === 'open' || x.status === 'handling'));
    return { items, open, derivedCount: derived.size, storedKept: items.filter(x => x.source === 'stored').length };
  });
}

/** 2.1 recalc 的预演（不落库）：对比存量状态与 3.0 计算结果 */
function recalcPreview(opt = {}) {
  const { list } = buildContexts(opt);
  const stat = { docs: list.length, changed: 0, unchanged: 0, byStatus: {}, transitions: [], closed: 0 };
  for (const c of list) {
    const st = c.status.status;
    stat.byStatus[st] = (stat.byStatus[st] || 0) + 1;
    if (c.closure.closed) stat.closed++;
    if (c.oa.prevStatus === st) { stat.unchanged++; continue; }
    stat.changed++;
    if (stat.transitions.length < 20) stat.transitions.push({ docNo: c.oa.docNo, from: c.oa.prevStatus, to: st, next: c.status.nextAction });
  }
  return stat;
}

module.exports = { load, contexts, buildContexts, ctxOf, amountOf, explain, refreshPage, exceptionModel, recalcPreview, CLOSURE_TEXT, BLOCKER_TEXT };
