'use strict';
// 状态计算 status.js：纯函数，不读库；状态/动作码全部来自 config/rules/status.json。
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const status = require('../../backend/domain/rules/status');
const { realR, cloneR } = require('../helpers/config');
const { throwsRuleConfig } = require('../helpers/errors');

const { compute, collectionState, isZeroAmountCtrip, doneStates, exemptStates, VERSION } = status;
const R = realR();

/** 一张已采集、抵扣额齐全的可抵扣票 */
const goodInvoice = (extra = {}) => ({
  invoiceNo: 'INV-001', invoiceType: '01', taxCents: 1300, deductibleCents: 1300,
  totalCents: 11300, amountCents: 10000, collectionStatus: 'collected', ...extra,
});

/** 全链路走完、应当已闭环的上下文 */
const baseCtx = () => ({
  oa: { processType: 'report', need: true, amountCents: 11300, businessScope: 'in_scope' },
  invoices: [goodInvoice()],
  voucher: { hasDraft: true, draftStatus: 'exported', boundCount: 1, postedCount: 1 },
  writeback: { required: true, ok: true, pendingCount: 0 },
  closure: { closed: true, failed: [] },
});

describe('基础导出与状态清单', () => {
  test('VERSION 为 status-v3.0', () => {
    assert.equal(VERSION, 'status-v3.0');
  });

  test('doneStates：取 states 中 group=done 的键（closed / not_applicable / no_action）', () => {
    assert.deepEqual(doneStates(R), ['closed', 'not_applicable', 'no_action']);
  });

  test('exemptStates：读 status.json#exemptStates', () => {
    assert.deepEqual(exemptStates(R), ['not_applicable', 'no_action']);
  });

  test('doneStates / exemptStates 由配置驱动；缺配置直接抛 RuleConfigError', () => {
    const r2 = cloneR();
    r2.status.states.extra_done = { label: '新增终态', group: 'done' };
    r2.status.states.closed.group = 'pending';
    assert.deepEqual(doneStates(r2), ['not_applicable', 'no_action', 'extra_done']);
    assert.deepEqual(exemptStates(r2), ['not_applicable', 'no_action']);

    const bad = cloneR();
    delete bad.status.states;
    throwsRuleConfig(() => doneStates(bad), /^缺少配置 status\.json:status\.states$/);
    delete bad.status.exemptStates;
    throwsRuleConfig(() => exemptStates(bad), /^缺少配置 status\.json:status\.exemptStates$/);
  });
});

describe('collectionState / isZeroAmountCtrip 单个判定', () => {
  test('collectionState：全部 collectedCode 才 ok；坏票前 10 个票号', () => {
    assert.deepEqual(collectionState([], R), { ok: true, badCount: 0, nos: [] });
    assert.deepEqual(collectionState(null, R), { ok: true, badCount: 0, nos: [] });
    assert.deepEqual(collectionState([goodInvoice(), goodInvoice({ invoiceNo: 'INV-002' })], R), { ok: true, badCount: 0, nos: [] });

    const bad = Array.from({ length: 12 }, (_, i) => ({ invoiceNo: `BAD-${i + 1}`, collectionStatus: 'pending' }));
    const st = collectionState([...bad, goodInvoice()], R);
    assert.equal(st.ok, false);
    assert.equal(st.badCount, 12);
    assert.deepEqual(st.nos, ['BAD-1', 'BAD-2', 'BAD-3', 'BAD-4', 'BAD-5', 'BAD-6', 'BAD-7', 'BAD-8', 'BAD-9', 'BAD-10']);
  });

  test('collectionState 缺 collectedCode 配置直接抛错', () => {
    const bad = cloneR();
    delete bad.status.collection;
    throwsRuleConfig(() => collectionState([], bad), /^缺少配置 status\.json:status\.collection\.collectedCode$/);
  });

  test('isZeroAmountCtrip：只对 report + 携程差旅 + 金额 0/空 生效', () => {
    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅', amountCents: 0 }, R), true);
    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅', amountCents: null }, R), true);
    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅' }, R), true);
    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅', amountCents: '0' }, R), true);

    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅', amountCents: 1 }, R), false);
    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅', amountCents: '1' }, R), false);
    assert.equal(isZeroAmountCtrip({ processType: 'report', reportType: '其他报销', amountCents: 0 }, R), false);
    assert.equal(isZeroAmountCtrip({ processType: 'payment', reportType: '携程差旅', amountCents: 0 }, R), false);
    assert.equal(isZeroAmountCtrip(null, R), false);
  });

  test('isZeroAmountCtrip 缺配置抛 RuleConfigError', () => {
    const bad = cloneR();
    delete bad.processClassify.ctripReportType;
    throwsRuleConfig(() => isZeroAmountCtrip({ processType: 'report', reportType: '携程差旅', amountCents: 0 }, bad),
      /^缺少配置 process-classify\.json:processClassify\.ctripReportType$/);
    const bad2 = cloneR();
    delete bad2.status.processTypeKeys;
    throwsRuleConfig(() => isZeroAmountCtrip({ processType: 'report' }, bad2), /^缺少配置 status\.json:status\.processTypeKeys\.report$/);
  });
});

describe('compute：范围 / 人工结单 / 携程零金额 / 免票', () => {
  test('businessScope 不是 inScopeCode：not_applicable + out_of_scope（优先级最高）', () => {
    const r = compute({ oa: { businessScope: 'out_of_focus', manualNoAction: { by: 'u' }, need: null } }, R);
    assert.deepEqual(r, { status: 'not_applicable', nextAction: 'none', blockers: ['out_of_scope'], detail: {}, version: VERSION });
  });

  test('businessScope 为 in_scope 或缺失：继续往下走', () => {
    assert.equal(compute(baseCtx(), R).status, 'closed');
    const ctx = baseCtx();
    delete ctx.oa.businessScope;
    assert.equal(compute(ctx, R).status, 'closed');
  });

  test('manualNoAction：no_action，不参与任何金额/票/凭证闸门，detail 记录人工结单', () => {
    const manual = { by: 'finance', at: '2026-12-01', reason: '人工确认无需处理' };
    const r = compute({ oa: { businessScope: 'in_scope', manualNoAction: manual, need: null, amountCents: null }, invoices: [] }, R);
    assert.deepEqual(r, { status: 'no_action', nextAction: 'none', blockers: [], detail: { manualNoAction: manual }, version: VERSION });
  });

  test('不在范围优先于人工结单', () => {
    const r = compute({ oa: { businessScope: 'out_of_focus', manualNoAction: { by: 'u' } } }, R);
    assert.equal(r.status, 'not_applicable');
    assert.deepEqual(r.blockers, ['out_of_scope']);
  });

  test('携程零金额且无票：no_action + ctrip_zero_amount，detail.zeroAmount 记录原值', () => {
    const ctx = { oa: { processType: 'report', reportType: '携程差旅', amountCents: 0, need: true }, invoices: [] };
    const r = compute(ctx, R);
    assert.deepEqual(r, {
      status: 'no_action', nextAction: 'none', blockers: ['ctrip_zero_amount'],
      detail: { zeroAmount: { reportType: '携程差旅', amountCents: 0 } }, version: VERSION,
    });
    const rNull = compute({ oa: { processType: 'report', reportType: '携程差旅', amountCents: null, need: true }, invoices: [] }, R);
    assert.deepEqual(rNull.detail.zeroAmount, { reportType: '携程差旅', amountCents: null });
    assert.equal(rNull.status, 'no_action');
  });

  test('携程零金额但有票：不判零金额，照常走票/凭证链路', () => {
    const ctx = baseCtx();
    ctx.oa = { ...ctx.oa, reportType: '携程差旅', amountCents: 0 };
    const r = compute(ctx, R);
    assert.equal(r.status, 'closed');
    assert.equal(r.detail.zeroAmount, undefined);
  });

  test('携程非零金额无票：仍进补票分支（ask_* 动作）', () => {
    const ctx = { oa: { processType: 'report', reportType: '携程差旅', amountCents: 1, need: true, missingAction: 'ask_employee' }, invoices: [] };
    const r = compute(ctx, R);
    assert.equal(r.status, 'waiting_invoice');
    assert.equal(r.nextAction, 'ask_employee');
    assert.deepEqual(r.blockers, ['invoice_absent']);
  });

  test('need=false 且非“免票但要记账”：not_applicable', () => {
    const r = compute({ oa: { need: false } }, R);
    assert.deepEqual(r, { status: 'not_applicable', nextAction: 'none', blockers: [], detail: {}, version: VERSION });
  });

  test('need=false 且 needVoucher=true（免票要记账）：跳过全部发票闸门，直接看凭证', () => {
    const r = compute({ oa: { need: false, needVoucher: true } }, R);
    assert.equal(r.status, 'waiting_voucher');
    assert.equal(r.nextAction, 'generate_voucher');
    assert.deepEqual(r.blockers, ['voucher_absent']);
    assert.equal(r.detail.deduction, undefined, '免票流程不应计算抵扣额');
    assert.equal(r.detail.invoiceCount, undefined);
  });

  test('need 为 null/undefined：waiting_invoice + need_invoice_unknown；needAction=classify_manual 才回传 classify_manual', () => {
    const r1 = compute({ oa: { need: null, needAction: 'classify_manual' } }, R);
    assert.deepEqual(r1, { status: 'waiting_invoice', nextAction: 'classify_manual', blockers: ['need_invoice_unknown'], detail: {}, version: VERSION });
    const r2 = compute({ oa: { need: undefined, needAction: 'ask_employee' } }, R);
    assert.equal(r2.nextAction, 'ask_manual');
    assert.deepEqual(r2.blockers, ['need_invoice_unknown']);
    const r3 = compute({ oa: {} }, R);
    assert.equal(r3.nextAction, 'ask_manual');
  });
});

describe('compute：缺票 / 采集 / 票额覆盖 / 抵扣', () => {
  test('无票且金额已知：invoiceAbsent，nextAction 取 oa.missingAction 或默认 ask_finance', () => {
    const r = compute({ oa: { need: true, amountCents: 11300, missingAction: 'ask_employee' }, invoices: [] }, R);
    assert.deepEqual(r, {
      status: 'waiting_invoice', nextAction: 'ask_employee', blockers: ['invoice_absent'],
      detail: { missingAction: 'ask_employee' }, version: VERSION,
    });
    const r2 = compute({ oa: { need: true, amountCents: 11300 }, invoices: [] }, R);
    assert.equal(r2.nextAction, 'ask_finance');
    assert.equal(r2.detail.missingAction, 'ask_finance');
  });

  test('无票且金额缺失：blockers 追加 amount_missing；amountNotRequired 时只留 invoice_absent', () => {
    const r = compute({ oa: { need: true, amountCents: null }, invoices: [] }, R);
    assert.equal(r.status, 'waiting_invoice');
    assert.deepEqual(r.blockers, ['invoice_absent', 'amount_missing']);
    assert.deepEqual(r.detail, { missingAction: 'ask_finance', amountMissing: true });

    const r2 = compute({ oa: { need: true, amountCents: null, amountNotRequired: true }, invoices: [] }, R);
    assert.deepEqual(r2.blockers, ['invoice_absent']);
    // 现状：amountMissing 只看 amountCents == null，与 amountNotRequired 无关（blockers 已按 amountNotRequired 区分）
    assert.deepEqual(r2.detail, { missingAction: 'ask_finance', amountMissing: true });
  });

  test('票未采集易税：waiting_collection / collect，detail 带坏票数与前 10 个票号', () => {
    const ctx = baseCtx();
    ctx.invoices = [goodInvoice({ collectionStatus: 'pending' })];
    const r = compute(ctx, R);
    assert.equal(r.status, 'waiting_collection');
    assert.equal(r.nextAction, 'collect');
    assert.deepEqual(r.blockers, ['invoice_not_collected']);
    assert.deepEqual(r.detail, { invoiceCount: 1, collectionBad: 1, collectionNos: ['INV-001'] });
  });

  test('ctx.collection 可注入：ok=true 绕过票面 collectionStatus；ok=false 用注入的计数', () => {
    const okCtx = baseCtx();
    okCtx.invoices = [goodInvoice({ collectionStatus: 'pending' })];
    okCtx.collection = { ok: true };
    assert.equal(compute(okCtx, R).status, 'closed');

    const badCtx = baseCtx();
    badCtx.collection = { ok: false, badCount: 3, nos: ['A', 'B', 'C'] };
    const r = compute(badCtx, R);
    assert.equal(r.status, 'waiting_collection');
    assert.deepEqual(r.detail, { invoiceCount: 1, collectionBad: 3, collectionNos: ['A', 'B', 'C'] });
  });

  test('票额覆盖闸门：票少于单据 1 分也停待补票（零容差）', () => {
    const ctx = baseCtx();
    ctx.coverage = { compared: true, diffCents: 1, invoiceCents: 11299, oaNetCents: 11300 };
    const r = compute(ctx, R);
    assert.equal(r.status, 'waiting_invoice');
    assert.equal(r.nextAction, 'upload_invoice');
    assert.deepEqual(r.blockers, ['invoice_amount_short']);
    assert.deepEqual(r.detail.coverage, ctx.coverage);
    assert.equal(r.detail.invoiceCount, 1);
  });

  test('票额覆盖：waived / deferred / amountVerified 任一豁免；diff<=0 或未比对不拦', () => {
    const run = (cov, oaExtra = {}) => {
      const ctx = baseCtx();
      ctx.oa = { ...ctx.oa, ...oaExtra };
      ctx.coverage = cov;
      return compute(ctx, R).status;
    };
    assert.equal(run({ compared: true, diffCents: 1, waived: true }), 'closed');
    assert.equal(run({ compared: true, diffCents: 1, deferred: true }), 'closed');
    assert.equal(run({ compared: true, diffCents: 1 }, { amountVerified: true }), 'closed');
    assert.equal(run({ compared: true, diffCents: 0 }), 'closed');
    assert.equal(run({ compared: true, diffCents: -1 }), 'closed');
    assert.equal(run({ compared: false, diffCents: 10 }), 'closed');
    assert.equal(run({ compared: true, diffCents: null }), 'closed');
    // 字符串整数分也按数值比较
    const ctx = baseCtx();
    ctx.coverage = { compared: true, diffCents: '5' };
    assert.deepEqual(compute(ctx, R).blockers, ['invoice_amount_short']);
  });

  test('抵扣环节未过：按缺抵扣额 / 票种冲突 / 未登记票种挂 barriers', () => {
    const mk = invoices => compute({ ...baseCtx(), invoices }, R);

    const miss = mk([goodInvoice({ deductibleCents: null })]);
    assert.equal(miss.status, 'waiting_deduction');
    assert.equal(miss.nextAction, 'confirm_deduction');
    assert.deepEqual(miss.blockers, ['deduction_missing']);
    assert.equal(miss.detail.deduction.missingCount, 1);

    const conflict = mk([goodInvoice({ invoiceNo: 'INV-04', invoiceType: '04', taxCents: 500, deductibleCents: 500 })]);
    assert.deepEqual(conflict.blockers, ['deduction_type_conflict']);
    assert.equal(conflict.status, 'waiting_deduction');
    assert.equal(conflict.detail.deduction.conflictCount, 1);

    const unk = mk([goodInvoice({ invoiceNo: 'INV-ZZ', invoiceType: 'ZZ' })]);
    assert.deepEqual(unk.blockers, ['invoice_type_unregistered']);
    assert.equal(unk.detail.deduction.unregisteredCount, 1);

    const both = mk([
      goodInvoice({ invoiceNo: 'INV-MISS', deductibleCents: null }),
      goodInvoice({ invoiceNo: 'INV-04', invoiceType: '04', taxCents: 500, deductibleCents: 500 }),
    ]);
    assert.deepEqual(both.blockers, ['deduction_missing', 'deduction_type_conflict']);
  });

  test('ctx.deduction 可注入（与状态机共用一次计算）', () => {
    const ctx = baseCtx();
    ctx.deduction = { ok: false, missingCount: 1, conflictCount: 1, unregisteredCount: 1 };
    const r = compute(ctx, R);
    assert.deepEqual(r.blockers, ['deduction_missing', 'deduction_type_conflict', 'invoice_type_unregistered']);
    assert.equal(r.detail.deduction, ctx.deduction);

    const okCtx = baseCtx();
    okCtx.invoices = [goodInvoice({ deductibleCents: null })];
    okCtx.deduction = { ok: true };
    assert.equal(compute(okCtx, R).status, 'closed');
  });
});

describe('compute：差额后补（invoiceShortDeferred）', () => {
  const deferredCtx = (deferred, oaExtra = {}, voucher = {}) => ({
    oa: { processType: 'report', need: true, amountCents: 11300, invoiceShortDeferred: true, ...oaExtra },
    invoices: [goodInvoice()],
    deferred,
    voucher,
  });

  test('无草稿、无未入账新票：deferredShort（等待补票）', () => {
    const dp = { remainingCents: 100, unbookedInvoiceCents: 0 };
    const r = compute(deferredCtx(dp), R);
    assert.equal(r.status, 'waiting_invoice');
    assert.equal(r.nextAction, 'upload_invoice');
    assert.deepEqual(r.blockers, ['deferred_invoice_short']);
    assert.deepEqual(r.detail.deferred, dp);
  });

  test('还有未入账新票：deferredVoucher（待生成补差凭证）', () => {
    const r = compute(deferredCtx({ remainingCents: 100, unbookedInvoiceCents: 60 }), R);
    assert.equal(r.status, 'waiting_voucher');
    assert.equal(r.nextAction, 'generate_voucher');
    assert.deepEqual(r.blockers, ['deferred_voucher_pending']);
    assert.deepEqual(r.detail.deferred, { remainingCents: 100, unbookedInvoiceCents: 60 });
  });

  test('草稿正在处理（draft/confirmed/exception）：照常显示草稿步骤，不被补票遮掉', () => {
    for (const activeDraftStatus of ['draft', 'confirmed', 'exception']) {
      const r = compute(deferredCtx({ remainingCents: 100, unbookedInvoiceCents: 60 }, {}, { activeDraftStatus }), R);
      assert.equal(r.status, 'waiting_ncc_entry', activeDraftStatus);
      assert.equal(r.nextAction, 'enter_ncc');
      assert.deepEqual(r.blockers, ['draft_not_exported']);
    }
  });

  test('草稿已导出 exported：draftNotBound；未知/已终结草稿状态则看未入账新票', () => {
    const exp = compute(deferredCtx({ remainingCents: 100, unbookedInvoiceCents: 60 }, {}, { activeDraftStatus: 'exported' }), R);
    assert.equal(exp.status, 'waiting_ncc_entry');
    assert.deepEqual(exp.blockers, ['draft_not_bound']);

    const posted = compute(deferredCtx({ remainingCents: 100, unbookedInvoiceCents: 60 }, {}, { activeDraftStatus: 'posted' }), R);
    assert.deepEqual(posted.blockers, ['deferred_voucher_pending']);
    assert.equal(posted.status, 'waiting_voucher');
  });

  test('remainingCents 不大于 0、缺 ctx.deferred 或未标记 invoiceShortDeferred：不走补差分支', () => {
    const zero = compute(deferredCtx({ remainingCents: 0, unbookedInvoiceCents: 60 }), R);
    assert.deepEqual(zero.blockers, ['voucher_absent']);
    assert.equal(zero.status, 'waiting_voucher');

    const noDeferred = compute({ ...baseCtx(), oa: { ...baseCtx().oa, invoiceShortDeferred: true } }, R);
    assert.equal(noDeferred.status, 'closed');

    const notMarked = compute({ ...deferredCtx({ remainingCents: 100, unbookedInvoiceCents: 0 }), oa: { processType: 'report', need: true, amountCents: 11300 } }, R);
    assert.deepEqual(notMarked.blockers, ['voucher_absent']);
    assert.equal(notMarked.detail.deferred, undefined);
  });
});

describe('compute：凭证 / 回写 / 闭环', () => {
  test('无草稿、无绑定、无已入账凭证：voucherAbsent；detail.voucher 记四项', () => {
    const ctx = baseCtx();
    ctx.voucher = {};
    const r = compute(ctx, R);
    assert.equal(r.status, 'waiting_voucher');
    assert.equal(r.nextAction, 'generate_voucher');
    assert.deepEqual(r.blockers, ['voucher_absent']);
    assert.deepEqual(r.detail.voucher, { hasDraft: false, draftStatus: null, boundCount: 0, postedCount: 0 });
  });

  test('草稿未导出（draft/confirmed/exception）：draftNotExported', () => {
    for (const draftStatus of ['draft', 'confirmed', 'exception']) {
      const ctx = baseCtx();
      ctx.voucher = { hasDraft: true, draftStatus };
      const r = compute(ctx, R);
      assert.equal(r.status, 'waiting_ncc_entry', draftStatus);
      assert.equal(r.nextAction, 'enter_ncc');
      assert.deepEqual(r.blockers, ['draft_not_exported']);
      assert.deepEqual(r.detail.voucher, { hasDraft: true, draftStatus, boundCount: 0, postedCount: 0 });
    }
  });

  test('草稿已导出但未回绑 NCC：draftNotBound；已回绑（boundCount>0）则放行', () => {
    const ctx = baseCtx();
    ctx.voucher = { hasDraft: true, draftStatus: 'exported', boundCount: 0 };
    const r = compute(ctx, R);
    assert.equal(r.status, 'waiting_ncc_entry');
    assert.equal(r.nextAction, 'enter_ncc');
    assert.deepEqual(r.blockers, ['draft_not_bound']);

    const bound = baseCtx();
    bound.voucher = { hasDraft: true, draftStatus: 'exported', boundCount: 1 };
    assert.equal(compute(bound, R).status, 'closed');
  });

  test('无草稿但已有绑定或已入账凭证：放行', () => {
    const bound = baseCtx();
    bound.voucher = { hasDraft: false, boundCount: 1 };
    assert.equal(compute(bound, R).status, 'closed');

    const posted = baseCtx();
    posted.voucher = { hasDraft: false, postedCount: 2 };
    assert.equal(compute(posted, R).status, 'closed');
  });

  test('现状固化：hasDraft=true 但 draftStatus 缺失或不在约定枚举内时，不会被草稿闸门拦住（疑似缺陷）', () => {
    for (const draftStatus of [undefined, 'posted', 'something_else']) {
      const ctx = baseCtx();
      ctx.voucher = { hasDraft: true, draftStatus };
      const r = compute(ctx, R);
      assert.equal(r.status, 'closed', String(draftStatus));
      assert.deepEqual(r.blockers, []);
      assert.equal(r.detail.voucher.hasDraft, true);
      assert.equal(r.detail.voucher.draftStatus, draftStatus ?? null);
    }
  });

  test('回写未完成：waiting_writeback / writeback，detail 记录 pending 数与前几个票号', () => {
    const ctx = baseCtx();
    ctx.writeback = { required: true, ok: false, pendingCount: 2, pendingNos: ['A', 'B'] };
    const r = compute(ctx, R);
    assert.equal(r.status, 'waiting_writeback');
    assert.equal(r.nextAction, 'writeback');
    assert.deepEqual(r.blockers, ['writeback_pending']);
    assert.deepEqual(r.detail.writeback, { required: true, pending: 2, pendingNos: ['A', 'B'] });
  });

  test('回写 ok 缺失也当未完成；required=false 时即使 ok=false 也放行', () => {
    const noWb = baseCtx();
    delete noWb.writeback;
    const r = compute(noWb, R);
    assert.equal(r.status, 'waiting_writeback');
    assert.deepEqual(r.blockers, ['writeback_pending']);
    assert.deepEqual(r.detail.writeback, { required: true, pending: 0, pendingNos: [] });

    const skipWb = baseCtx();
    skipWb.writeback = { required: false, ok: false, pendingCount: 5, pendingNos: ['X'] };
    const ok = compute(skipWb, R);
    assert.equal(ok.status, 'closed');
    assert.deepEqual(ok.detail.writeback, { required: false, pending: 5 });
  });

  test('回写 ok=true 时 detail.writeback 不带 pendingNos', () => {
    const r = compute(baseCtx(), R);
    assert.deepEqual(r.detail.writeback, { required: true, pending: 0 });
  });

  test('闭环未过：第一个失败项决定状态/动作，blockers 列出全部失败项', () => {
    const cases = [
      ['invoice_relation', 'waiting_invoice', 'ask_finance'],
      ['yishui_collected', 'waiting_collection', 'collect'],
      ['deduction_confirmed', 'waiting_deduction', 'confirm_deduction'],
      ['voucher_bound', 'waiting_voucher', 'generate_voucher'],
      ['yishui_written_back', 'waiting_writeback', 'writeback'],
      ['amount_consistent', 'exception', 'check_amount'],
    ];
    for (const [key, st, act] of cases) {
      const ctx = baseCtx();
      ctx.closure = { closed: false, failed: [key] };
      const r = compute(ctx, R);
      assert.equal(r.status, st, key);
      assert.equal(r.nextAction, act, key);
      assert.deepEqual(r.blockers, [`closure:${key}`], key);
      assert.deepEqual(r.detail.closureFailed, [key]);
    }
  });

  test('闭环未知失败项走 closureFallback 缺省（exception / check_amount）；多项失败全部入 blockers', () => {
    const ctx = baseCtx();
    ctx.closure = { closed: false, failed: ['mystery', 'invoice_relation'] };
    const r = compute(ctx, R);
    assert.equal(r.status, 'exception');
    assert.equal(r.nextAction, 'check_amount');
    assert.deepEqual(r.blockers, ['closure:mystery', 'closure:invoice_relation']);

    const ctx2 = baseCtx();
    ctx2.closure = { closed: false, failed: ['yishui_collected', 'deduction_confirmed'] };
    const r2 = compute(ctx2, R);
    assert.equal(r2.status, 'waiting_collection');
    assert.deepEqual(r2.blockers, ['closure:yishui_collected', 'closure:deduction_confirmed']);
  });

  test('closure 缺失或 closed=true：不拦', () => {
    const noClosure = baseCtx();
    delete noClosure.closure;
    assert.equal(compute(noClosure, R).status, 'closed');
    const done = baseCtx();
    done.closure = { closed: true, failed: ['invoice_relation'] };
    const r = compute(done, R);
    assert.equal(r.status, 'closed');
    assert.equal(r.detail.closureFailed, undefined);
  });

  test('现状固化：closure.closed=false 且 failed 为空数组时返回 exception（无 blocker，疑似缺陷）', () => {
    const ctx = baseCtx();
    ctx.closure = { closed: false, failed: [] };
    const r = compute(ctx, R);
    assert.equal(r.status, 'exception');
    assert.equal(r.nextAction, 'check_amount');
    assert.deepEqual(r.blockers, []);
    assert.deepEqual(r.detail.closureFailed, []);
  });

  test('全链路走完：closed，detail 汇总票数/抵扣/凭证/回写', () => {
    const r = compute(baseCtx(), R);
    assert.equal(r.status, 'closed');
    assert.equal(r.nextAction, 'none');
    assert.deepEqual(r.blockers, []);
    assert.equal(r.version, VERSION);
    assert.deepEqual(r.detail, {
      invoiceCount: 1,
      deduction: {
        ok: true, needCount: 1, pendingCount: 0,
        missingCount: 0, conflictCount: 0, unregisteredCount: 0,
        pendingNos: [], missingNos: [], conflictNos: [], unregisteredNos: [],
        version: 'deduction-v3',
      },
      voucher: { hasDraft: true, draftStatus: 'exported', boundCount: 1, postedCount: 1 },
      writeback: { required: true, pending: 0 },
    });
  });
});

describe('compute：缺配置即抛错（不兜底）', () => {
  test('缺 status.flow / actionDefaults 抛 RuleConfigError', () => {
    throwsRuleConfig(() => compute({}, {}), /^缺少配置 status\.json:status\.flow$/);
    throwsRuleConfig(() => compute({}, { status: { flow: {} } }), /^缺少配置 status\.json:status\.actionDefaults$/);
  });

  test('缺 status.closureFallback 时只在闭环失败分支抛错', () => {
    const noFallback = cloneR();
    delete noFallback.status.closureFallback;
    // 正常闭环不需要 closureFallback
    assert.equal(compute(baseCtx(), noFallback).status, 'closed');
    const ctx = baseCtx();
    ctx.closure = { closed: false, failed: ['invoice_relation'] };
    throwsRuleConfig(() => compute(ctx, noFallback), /^缺少配置 status\.json:status\.closureFallback$/);
  });

  test('缺 draftPendingStatuses / draftExportedStatus 时只在草稿分支抛错', () => {
    const bad = cloneR();
    delete bad.status.draftPendingStatuses;
    throwsRuleConfig(() => {
      const ctx = baseCtx();
      ctx.voucher = { hasDraft: true, draftStatus: 'draft' };
      return compute(ctx, bad);
    }, /^缺少配置 status\.json:status\.draftPendingStatuses$/);

    const bad2 = cloneR();
    delete bad2.status.draftExportedStatus;
    throwsRuleConfig(() => {
      const ctx = baseCtx();
      ctx.voucher = { hasDraft: true, draftStatus: 'exported', boundCount: 0 };
      return compute(ctx, bad2);
    }, /^缺少配置 status\.json:status\.draftExportedStatus$/);
  });
});
