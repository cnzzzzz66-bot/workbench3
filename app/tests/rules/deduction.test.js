'use strict';
// 抵扣额口径 deduction.js（D2）：只认易税结果，工作台不自算；缺口径/缺抵扣额一律阻断。
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const deduction = require('../../backend/domain/rules/deduction');
const { realR, cloneR } = require('../helpers/config');
const { throwsRuleConfig, throwsRuleInput } = require('../helpers/errors');

const { VERSION, classOf, deductionOf, deductionState, typeOf, isPreferNonDeductible } = deduction;

const R = realR();

describe('票种与票种分类', () => {
  test('VERSION', () => {
    assert.equal(VERSION, 'deduction-v3');
  });

  test('typeOf：invoiceType 优先，缺省回退 typeCode；null 安全', () => {
    assert.equal(typeOf({ invoiceType: '01', typeCode: '32' }), '01');
    assert.equal(typeOf({ typeCode: '32' }), '32');
    assert.equal(typeOf({ invoiceType: null, typeCode: '32' }), '32');
    assert.equal(typeOf({ invoiceType: 0, typeCode: '32' }), '0');
    assert.equal(typeOf({ invoiceType: ' 01 ' }), '01');
    assert.equal(typeOf(null), '');
    assert.equal(typeOf(undefined), '');
  });

  test('classOf：可抵扣 01/08/31/51/61/88/M0；不可抵扣 32/T0/95/04/10/90；其余未登记', () => {
    for (const t of ['01', '08', '31', '51', '61', '88', 'M0']) assert.equal(classOf(t, R), 'deductible', t);
    for (const t of ['32', 'T0', '95', '04', '10', '90']) assert.equal(classOf(t, R), 'non_deductible', t);
    assert.equal(classOf('ZZ', R), 'unregistered');
    assert.equal(classOf('', R), 'unregistered');
    assert.equal(classOf(null, R), 'unregistered');
    // str 会 trim，因此带首尾空白仍按原票种识别
    assert.equal(classOf(' 01 ', R), 'deductible');
  });

  test('classOf：缺 deduction 配置直接抛 RuleConfigError，不兜底', () => {
    const bad = cloneR();
    delete bad.deduction;
    throwsRuleConfig(() => classOf('01', bad), /^缺少配置 deduction\.json:deduction\.deductibleTypes$/);
    const bad2 = cloneR();
    delete bad2.deduction.nonDeductibleTypes;
    throwsRuleConfig(() => classOf('32', bad2), /^缺少配置 deduction\.json:deduction\.nonDeductibleTypes$/);
  });

  test('isPreferNonDeductible：只认 90（配置里的优先不抵扣票种）', () => {
    assert.equal(isPreferNonDeductible('90', R), true);
    assert.equal(isPreferNonDeductible(' 90 ', R), true);
    assert.equal(isPreferNonDeductible('04', R), false);
    assert.equal(isPreferNonDeductible('01', R), false);
    assert.equal(isPreferNonDeductible('', R), false);
    // 缺配置时退化为“没有优先不抵扣票种”，不抛错
    assert.equal(isPreferNonDeductible('90', { deduction: {} }), false);
    assert.equal(isPreferNonDeductible('90', { deduction: { preferNonDeductibleTypes: '90' } }), false);
    assert.equal(isPreferNonDeductible('90', null), false);
  });
});

describe('deductionOf 单张票抵扣额', () => {
  test('可抵扣票种：易税给数（含 0）直接用', () => {
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: 1300, deductibleCents: 1300 }, R),
      { state: 'ok', cents: 1300, cls: 'deductible', reason: '易税抵扣额' });
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: 1300, deductibleCents: 0 }, R),
      { state: 'ok', cents: 0, cls: 'deductible', reason: '易税抵扣额' });
    // 抵扣额是整数字符串也可以
    assert.deepEqual(deductionOf({ invoiceType: '08', deductibleCents: '260' }, R),
      { state: 'ok', cents: 260, cls: 'deductible', reason: '易税抵扣额' });
  });

  test('可抵扣票种：易税没返回抵扣额时，零税额（skipZeroTax）按 0，否则缺抵扣额阻断', () => {
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: 1300, deductibleCents: null }, R),
      { state: 'missing', cents: null, cls: 'deductible', reason: '易税未返回抵扣额' });
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: 1300 }, R),
      { state: 'missing', cents: null, cls: 'deductible', reason: '易税未返回抵扣额' });
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: 0, deductibleCents: null }, R),
      { state: 'ok', cents: 0, cls: 'deductible', reason: '零税额' });
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: null }, R),
      { state: 'ok', cents: 0, cls: 'deductible', reason: '零税额' });
  });

  test('skipZeroTax 关闭后，零税额缺抵扣额也阻断（口径由配置控制）', () => {
    const noSkip = cloneR();
    noSkip.status.deduction.skipZeroTax = false;
    assert.deepEqual(deductionOf({ invoiceType: '01', taxCents: 0, deductibleCents: null }, noSkip),
      { state: 'missing', cents: null, cls: 'deductible', reason: '易税未返回抵扣额' });
  });

  test('不可抵扣票种：抵扣额恒 0；易税给了正数 → 冲突阻断', () => {
    for (const t of ['04', '10', '32', 'T0', '95']) {
      assert.deepEqual(deductionOf({ invoiceType: t, taxCents: 500, deductibleCents: null }, R),
        { state: 'ok', cents: 0, cls: 'non_deductible', reason: '不可抵扣票种' }, t);
      assert.deepEqual(deductionOf({ invoiceType: t, taxCents: 500, deductibleCents: 0 }, R),
        { state: 'ok', cents: 0, cls: 'non_deductible', reason: '不可抵扣票种' }, t);
      assert.deepEqual(deductionOf({ invoiceType: t, taxCents: 500, deductibleCents: 100 }, R),
        { state: 'conflict', cents: null, cls: 'non_deductible', reason: `票种 ${t} 不可抵扣，但易税给出抵扣额 100 分` }, t);
    }
  });

  test('90 优先不抵扣但必须先过易税：null → missing；0 → ok(0)；正数 → ok(按易税抵扣额，不判冲突)', () => {
    assert.deepEqual(deductionOf({ invoiceType: '90', taxCents: 100, deductibleCents: null }, R),
      { state: 'missing', cents: null, cls: 'non_deductible', reason: '票种 90 待易税计算抵扣额（先按不抵扣过易税，过不去按可抵扣）' });
    assert.deepEqual(deductionOf({ invoiceType: '90', taxCents: 100, deductibleCents: 0 }, R),
      { state: 'ok', cents: 0, cls: 'non_deductible', reason: '不可抵扣票种（易税按不抵扣通过）' });
    assert.deepEqual(deductionOf({ invoiceType: '90', taxCents: 100, deductibleCents: 100 }, R),
      { state: 'ok', cents: 100, cls: 'non_deductible', reason: '易税不抵扣未通过，按易税抵扣额' });
    // 即便抵扣额大于税额也按易税结果放行，不在本函数判冲突（异常派生另有 deduction_mismatch）
    assert.deepEqual(deductionOf({ invoiceType: '90', taxCents: 100, deductibleCents: 130 }, R),
      { state: 'ok', cents: 130, cls: 'non_deductible', reason: '易税不抵扣未通过，按易税抵扣额' });
  });

  test('未登记票种：阻断（口径缺失不猜）', () => {
    assert.deepEqual(deductionOf({ invoiceType: 'ZZ', taxCents: 100, deductibleCents: 50 }, R),
      { state: 'unregistered', cents: null, cls: 'unregistered', reason: '票种 ZZ 未登记可抵扣/不可抵扣口径' });
    assert.deepEqual(deductionOf({ taxCents: 100 }, R),
      { state: 'unregistered', cents: null, cls: 'unregistered', reason: '票种 空 未登记可抵扣/不可抵扣口径' });
  });

  test('非整数分抵扣额/税额抛 RuleInputError，不默默取整', () => {
    throwsRuleInput(() => deductionOf({ invoiceType: '01', taxCents: 100, deductibleCents: 12.5 }, R), /^抵扣额 必须是整数分，收到 12\.5$/);
    throwsRuleInput(() => deductionOf({ invoiceType: '01', taxCents: 1.5, deductibleCents: null }, R), /^税额 必须是整数分，收到 1\.5$/);
  });

  test('缺 status.deduction.skipZeroTax 配置直接抛 RuleConfigError', () => {
    const bad = cloneR();
    delete bad.status.deduction;
    throwsRuleConfig(() => deductionOf({ invoiceType: '01', taxCents: 0, deductibleCents: 0 }, bad), /^缺少配置 status\.json:status\.deduction\.skipZeroTax$/);
  });
});

describe('deductionState 一组票的抵扣环节', () => {
  const okInv = (invoiceType, deductibleCents, extra = {}) => ({ invoiceNo: `OK-${invoiceType}`, invoiceType, taxCents: 1300, deductibleCents, ...extra });

  test('全部通过：ok=true，各计数为 0，pendingCount 恒 0', () => {
    const st = deductionState([okInv('01', 1300), okInv('32', 0), okInv('90', 50), okInv('01', 0, { taxCents: 0, deductibleCents: null })], R);
    assert.deepEqual(st, {
      ok: true, needCount: 4, pendingCount: 0,
      missingCount: 0, conflictCount: 0, unregisteredCount: 0,
      pendingNos: [], missingNos: [], conflictNos: [], unregisteredNos: [],
      version: VERSION,
    });
  });

  test('missing / conflict / unregistered 三类同时存在：计数、票号分桶、ok=false', () => {
    const st = deductionState([
      okInv('01', 1300),
      { invoiceNo: 'INV-MISS', invoiceType: '01', taxCents: 1300, deductibleCents: null },
      { invoiceNo: 'INV-CONFLICT', invoiceType: '04', taxCents: 500, deductibleCents: 500 },
      { invoiceNo: 'INV-UNK', invoiceType: 'ZZ', taxCents: 100 },
      { invoiceNo: 'INV-90', invoiceType: '90', taxCents: 100, deductibleCents: null },
    ], R);
    assert.deepEqual(st, {
      ok: false, needCount: 5, pendingCount: 0,
      missingCount: 2, conflictCount: 1, unregisteredCount: 1,
      pendingNos: [], missingNos: ['INV-MISS', 'INV-90'], conflictNos: ['INV-CONFLICT'], unregisteredNos: ['INV-UNK'],
      version: VERSION,
    });
  });

  test('票号清单最多保留前 10 个（计数不截断）', () => {
    const invoices = Array.from({ length: 12 }, (_, i) => ({ invoiceNo: `M-${i + 1}`, invoiceType: '01', taxCents: 100, deductibleCents: null }));
    const st = deductionState(invoices, R);
    assert.equal(st.ok, false);
    assert.equal(st.needCount, 12);
    assert.equal(st.missingCount, 12);
    assert.deepEqual(st.missingNos, ['M-1', 'M-2', 'M-3', 'M-4', 'M-5', 'M-6', 'M-7', 'M-8', 'M-9', 'M-10']);
  });

  test('空数组 / null 视为没有票：ok=true', () => {
    assert.equal(deductionState([], R).ok, true);
    assert.equal(deductionState(null, R).ok, true);
    assert.equal(deductionState(null, R).needCount, 0);
  });
});
