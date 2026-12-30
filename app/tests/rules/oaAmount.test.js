'use strict';
// OA 金额口径 oaAmount.js：标题 → 表单（已入库 / fieldPriority），按单据种类（kinds）覆盖；取不到即阻断，不人工兜底。
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const oaAmount = require('../../backend/domain/rules/oaAmount');
const { realCfg, realR, cloneR } = require('../helpers/config');
const { throwsRuleConfig } = require('../helpers/errors');

const { VERSION, amountOf, fieldValues, fieldValuesByName, titleAmount, docOf, kindOf } = oaAmount;
const R = realR();
const LABEL_MAP = realCfg().oaFieldMap.map;
const OPT = { labelMap: LABEL_MAP };

describe('VERSION / titleAmount / docOf / 表单字段归一化', () => {
  test('VERSION 为 oa-amount-v5', () => {
    assert.equal(VERSION, 'oa-amount-v5');
  });

  test('titleAmount：取标题里第一个「数字+元」，支持小数与千分位；没有或解析不了返回 null', () => {
    assert.equal(titleAmount('报销差旅费-8974.40元-示例人员A', R), 897440);
    assert.equal(titleAmount('费用报销 12,345.67元', R), 1234567);
    assert.equal(titleAmount('报销100元，另付50.5元', R), 10000);
    assert.equal(titleAmount('报销100.5元', R), 10050);
    assert.equal(titleAmount('付款-2026-09-82,536', R), null);
    assert.equal(titleAmount('无金额标题', R), null);
    assert.equal(titleAmount(null, R), null);
    assert.equal(titleAmount(undefined, R), null);
  });

  test('titleAmount 缺配置抛 RuleConfigError', () => {
    throwsRuleConfig(() => titleAmount('100元', {}), /^缺少配置 oa-amount\.json:oaAmount\.title\.pattern$/);
    const bad = cloneR();
    delete bad.oaAmount.title.group;
    throwsRuleConfig(() => titleAmount('100元', bad), /^缺少配置 oa-amount\.json:oaAmount\.title\.group$/);
  });

  test('docOf：数据库行 → amountOf 入参（snake_case → camelCase）', () => {
    const row = { process_type: 'report', title: '差旅-100元', amount_cents: 10000, amount_source: 'form', doc_no: 'CLSQD1', extra: 'ignored' };
    assert.deepEqual(docOf(row), { processType: 'report', title: '差旅-100元', amountCents: 10000, amountSource: 'form', docNo: 'CLSQD1' });
  });

  test('fieldValues：对象 / 数组（field_key / key / 中文标签→labelMap）都能归一化成 Map<key, values[]>', () => {
    const m1 = fieldValues({ receipt_total: '100.00', total_amount: ['a', 'b'] });
    assert.deepEqual([...m1.keys()], ['receipt_total', 'total_amount']);
    // 对象入参：每个 key 的值原样入列表（数组值不会再展开）
    assert.deepEqual(m1.get('total_amount'), [['a', 'b']]);

    const arr = [
      { field_key: 'receipt_total', field_value: '100.00' },
      { key: 'receipt_total', value: '200.00' },
      { field_name: '收款总金额', field_value: '300.00' },
      { field_key: 'ignored_no_value' },
      { field_name: '未登记标签', field_value: '9' },
    ];
    const m2 = fieldValues(arr, LABEL_MAP);
    assert.deepEqual(m2.get('receipt_total'), ['100.00', '200.00', '300.00']);
    assert.equal(m2.has('ignored_no_value'), true);
    assert.equal(m2.get('ignored_no_value')[0], undefined);
    assert.equal(m2.size, 2);

    // 不传 labelMap 时，仅 field_name 的行取不到规范键
    const m3 = fieldValues([{ field_name: '收款总金额', field_value: '1' }]);
    assert.equal(m3.size, 0);
    assert.equal(fieldValues(null).size, 0);
  });

  test('fieldValuesByName：按表单中文字段名分组（去首尾空白；对象入参按键名）', () => {
    const m1 = fieldValuesByName([
      { field_name: ' 总金额合计 ', field_value: '480.00' },
      { name: '总金额合计', value: '500.00' },
      { field_name: '其他字段', field_value: 0 },
    ]);
    assert.deepEqual(m1.get('总金额合计'), ['480.00', '500.00']);
    assert.deepEqual(m1.get('其他字段'), [0]);

    const m2 = fieldValuesByName({ 金额: '1,000.00' });
    assert.deepEqual(m2.get('金额'), ['1,000.00']);
    assert.equal(fieldValuesByName(null).size, 0);
  });
});

describe('kindOf：单据种类命中顺序与条件', () => {
  test('携程：report + 单号 ^CLSQD 或标题含「携程」（任一即可）', () => {
    assert.equal(kindOf({ processType: 'report', docNo: 'CLSQD0001', title: '任意标题' }, R).key, 'ctrip');
    assert.equal(kindOf({ processType: 'report', docNo: 'X', title: '携程差旅申请单' }, R).key, 'ctrip');
    assert.equal(kindOf({ processType: 'report', docNo: 'X', title: '差旅报销' }, R), null);
    assert.equal(kindOf({ processType: 'payment', docNo: 'CLSQD0001', title: '携程差旅申请单' }, R), null);
  });

  test('资金计划：payment + 单号 ^(XMBZJJHSQ|XMZJFPJHTZ)', () => {
    assert.equal(kindOf({ processType: 'payment', docNo: 'XMBZJJHSQ001' }, R).key, 'fund_plan');
    assert.equal(kindOf({ processType: 'payment', docNo: 'XMZJFPJHTZ001' }, R).key, 'fund_plan');
    assert.equal(kindOf({ processType: 'payment', docNo: 'PTWTFKSQ001' }, R), null);
    assert.equal(kindOf({ processType: 'report', docNo: 'XMBZJJHSQ001' }, R), null);
  });

  test('大宗材料验收单：settle + 单号 ^ZYDZCL 或标题「大宗材料验收单」', () => {
    assert.equal(kindOf({ processType: 'settle', docNo: 'ZYDZCL001', title: 'x' }, R).key, 'bulk_material');
    assert.equal(kindOf({ processType: 'settle', docNo: 'X', title: '大宗材料验收单' }, R).key, 'bulk_material');
    assert.equal(kindOf({ processType: 'report', docNo: 'ZYDZCL001', title: '大宗材料验收单' }, R), null);
  });

  test('公章使用审批表：operator_a + 单号 ^GZSPBFQY 或标题「公章使用审批表」', () => {
    assert.equal(kindOf({ processType: 'operator_a', docNo: 'GZSPBFQY001' }, R).key, 'operator_a_seal');
    assert.equal(kindOf({ processType: 'operator_a', docNo: 'X', title: '公章使用审批表' }, R).key, 'operator_a_seal');
    assert.equal(kindOf({ processType: 'operator_a', docNo: 'X', title: '其他经办事项' }, R), null);
  });

  test('其他类：processType=other 全部命中，不要求单号/标题', () => {
    assert.equal(kindOf({ processType: 'other', docNo: 'WLHSB001', title: '外来函' }, R).key, 'other');
    assert.equal(kindOf({ processType: 'other' }, R).key, 'other');
  });

  test('缺 kinds 配置：oaAmount 整体缺失/无 kinds 返回 null；kinds 在但 list 缺失抛 RuleConfigError', () => {
    assert.equal(kindOf({ processType: 'other' }, {}), null);
    assert.equal(kindOf({ processType: 'other' }, { oaAmount: {} }), null);
    throwsRuleConfig(() => kindOf({ processType: 'other' }, { oaAmount: { kinds: {} } }), /^缺少配置 oa-amount\.json:oaAmount\.kinds\.list$/);
  });
});

describe('amountOf：通用口径（标题 → 表单）', () => {
  const genericDoc = (extra = {}) => ({ processType: 'report', title: '差旅费报销', docNo: 'BX001', ...extra });

  test('标题有金额：直接用标题金额（在表单之前）', () => {
    const r = amountOf(genericDoc({ title: '差旅费报销-8974.40元' }), { receipt_total: '9999.00' }, R, OPT);
    assert.deepEqual(r, {
      ok: true, amountCents: 897440, source: 'title', fieldKey: null, tier: 'title', kind: null, reason: '标题金额',
    });
  });

  test('标题无金额：按 fieldPriority 顺序取表单字段（同 key 多值取第一个可解析）', () => {
    const r = amountOf(genericDoc(), [
      { field_key: 'receipt_total', field_value: 'abc' },
      { field_key: 'receipt_total', field_value: '100.00' },
      { field_key: 'total_amount', field_value: '200.00' },
    ], R, OPT);
    assert.deepEqual(r, {
      ok: true, amountCents: 10000, source: 'form:receipt_total', fieldKey: 'receipt_total', tier: 'form', kind: null, reason: '表单字段',
    });
  });

  test('fieldPriority 第一个字段解析不了时继续看后续字段', () => {
    const r = amountOf(genericDoc(), { receipt_total: 'abc', total_amount: '200.50' }, R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 20050);
    assert.equal(r.source, 'form:total_amount');
    assert.equal(r.fieldKey, 'total_amount');
  });

  test('form 数组里 field_key 为空时，按中文标签经 labelMap 换算规范键', () => {
    const fields = [{ field_name: '收款总金额', field_value: '321.00' }];
    const r = amountOf(genericDoc(), fields, R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 32100);
    assert.equal(r.source, 'form:receipt_total');
    assert.equal(r.fieldKey, 'receipt_total');
  });

  test('已入库表单金额（amountSource=form + amountCents 非空）直接采用，不再查字段', () => {
    const r = amountOf(genericDoc({ title: '差旅费报销', amountSource: 'form', amountCents: 555 }), {}, R, OPT);
    assert.deepEqual(r, {
      ok: true, amountCents: 555, source: 'form', fieldKey: null, tier: 'form', kind: null, reason: '表单金额（已入库）',
    });
    const zero = amountOf(genericDoc({ amountSource: 'form', amountCents: 0 }), {}, R, OPT);
    assert.equal(zero.ok, true);
    assert.equal(zero.amountCents, 0);
    assert.equal(zero.source, 'form');
  });

  test('已入库金额为 null 或 amountSource 不是 form：不认，继续按字段优先级取；仍没有则阻断', () => {
    const nullStored = amountOf(genericDoc({ amountSource: 'form', amountCents: null }), {}, R, OPT);
    assert.equal(nullStored.ok, false);
    assert.equal(nullStored.code, 'oa_amount_unsourced');
    assert.equal(nullStored.kind, null);
    assert.equal(nullStored.amountCents, null);
    assert.equal(nullStored.source, null);
    assert.equal(nullStored.fieldKey, null);
    assert.equal(nullStored.tier, null);

    const manualSource = amountOf(genericDoc({ amountSource: 'manual', amountCents: 555 }), {}, R, OPT);
    assert.equal(manualSource.ok, false);

    // 已入库金额为空但字段里有值 → 字段兜底
    const viaField = amountOf(genericDoc({ amountSource: 'form', amountCents: null }), { receipt_total: '100.00' }, R, OPT);
    assert.equal(viaField.ok, true);
    assert.equal(viaField.source, 'form:receipt_total');
  });

  test('标题与表单都取不到：ok=false + blockCode，不人工兜底', () => {
    const r = amountOf(genericDoc(), {}, R, OPT);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'oa_amount_unsourced');
    assert.equal(r.amountCents, null);
    assert.equal(r.source, null);
    assert.equal(r.fieldKey, null);
    assert.equal(r.tier, null);
    assert.equal(r.kind, null);
    // 原因文案用表单中文标签：每个规范键取 labelMap 中第一个对应标签（收款总金额→receipt_total、总金额合计→total_amount）
    assert.equal(r.reason, '标题无金额；表单缺金额字段（收款总金额 / 总金额合计），标题与表单均取不到金额即阻断');
  });

  test('流程类型未配置 fieldPriority：阻断原因说明流程类型', () => {
    const r = amountOf({ processType: 'mystery', title: '无金额', docNo: 'X' }, {}, R, OPT);
    assert.equal(r.ok, false);
    assert.match(r.reason, /流程类型 mystery 未配置表单金额字段优先级/);
    assert.match(r.reason, /标题与表单均取不到金额即阻断$/);
  });

  test('fieldPriority 配成空数组：原因文案为“该类目未配置表单金额字段”', () => {
    const r2 = cloneR();
    r2.oaAmount.fieldPriority.report = [];
    const r = amountOf(genericDoc(), {}, r2, OPT);
    assert.equal(r.ok, false);
    assert.match(r.reason, /该类目未配置表单金额字段/);
  });

  test('labelFallback=true 但未传 opt.labelMap 时抛错（不静默丢标签映射）', () => {
    assert.throws(() => amountOf(genericDoc(), { receipt_total: '100' }, R, {}),
      /oa-amount\.json#labelFallback=true 时须传入 oa-field-map\.json#map（opt\.labelMap）/);
  });

  test('labelFallback=false 时不要求 labelMap，且不按中文标签换算（只认 field_key/key）', () => {
    const r2 = cloneR();
    r2.oaAmount.labelFallback = false;
    const r = amountOf(genericDoc(), [{ field_name: '收款总金额', field_value: '123.00' }], r2, {});
    assert.equal(r.ok, false);
    const r3 = amountOf(genericDoc(), { receipt_total: '123.00' }, r2, {});
    assert.equal(r3.ok, true);
    assert.equal(r3.amountCents, 12300);
  });
});

describe('amountOf：按单据种类覆盖（kinds）', () => {
  test('携程：只取表单「总金额合计」，忽略标题金额；source/fieldKey/fieldName 正确', () => {
    const doc = { processType: 'report', docNo: 'CLSQD0001', title: '携程差旅-480.00元' };
    const r = amountOf(doc, [{ field_name: '总金额合计', field_value: '480.00' }], R, OPT);
    assert.deepEqual(r, {
      ok: true, amountCents: 48000, source: 'form:总金额合计', fieldKey: '总金额合计', fieldName: '总金额合计',
      tier: 'form', kind: 'ctrip', reason: '表单字段',
    });
  });

  test('携程：字段名带首尾空白仍逐字匹配（去空白后）；值支持千分位/元', () => {
    const doc = { processType: 'report', docNo: 'X', title: '携程差旅申请单' };
    const r = amountOf(doc, [{ field_name: ' 总金额合计 ', field_value: '1,234.50元' }], R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 123450);
    assert.equal(r.fieldKey, '总金额合计');
  });

  test('携程 useStored=true：指定字段取不到时再认已入库表单金额', () => {
    const doc = { processType: 'report', docNo: 'CLSQD0002', title: '携程差旅', amountSource: 'form', amountCents: 48000 };
    const r = amountOf(doc, {}, R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 48000);
    assert.equal(r.source, 'form');
    assert.equal(r.kind, 'ctrip');
    assert.equal(r.reason, '表单金额（已入库）');
    // 指定字段有可用值则字段优先于已入库金额
    const rField = amountOf(doc, { 总金额合计: '500.00' }, R, OPT);
    assert.equal(rField.amountCents, 50000);
    assert.equal(rField.fieldKey, '总金额合计');
  });

  test('携程：字段与已入库都没有 → 阻断，原因带种类与字段名', () => {
    const r = amountOf({ processType: 'report', docNo: 'CLSQD0003', title: '携程差旅' }, {}, R, OPT);
    assert.deepEqual(r, {
      ok: false, amountCents: null, source: null, fieldKey: null, tier: null, kind: 'ctrip', code: 'oa_amount_unsourced',
      reason: '携程差旅取表单「总金额合计」，表单里没有该字段或值不可解析，取不到金额即阻断',
    });
  });

  test('资金计划（fund_plan）：只取表单「金额」，忽略标题，不认已入库金额', () => {
    const base = { processType: 'payment', docNo: 'XMBZJJHSQ001', title: '付款-1000.00元' };
    const r = amountOf(base, [{ field_name: '金额', field_value: '88.80' }], R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 8880);
    assert.equal(r.source, 'form:金额');
    assert.equal(r.fieldKey, '金额');
    assert.equal(r.fieldName, '金额');
    assert.equal(r.kind, 'fund_plan');

    // 只有近似字段「已发计划金额合计(含调整计划)」不算
    const onlyNear = amountOf(base, { '已发计划金额合计(含调整计划)': '88.80' }, R, OPT);
    assert.equal(onlyNear.ok, false);
    assert.equal(onlyNear.kind, 'fund_plan');
    // 不认已入库金额（useStored=false）
    const stored = amountOf({ ...base, amountSource: 'form', amountCents: 100000 }, {}, R, OPT);
    assert.equal(stored.ok, false);
    assert.match(stored.reason, /付款（资金计划）取表单「金额」/);
    // 另一资金计划单号前缀同样命中
    assert.equal(amountOf({ ...base, docNo: 'XMZJFPJHTZ001' }, { 金额: '1.00' }, R, OPT).amountCents, 100);
  });

  test('资金计划之外的一般付款（PTWTFKSQ）：不强绑表单「金额」，走通用 fieldPriority', () => {
    const doc = { processType: 'payment', docNo: 'PTWTFKSQ001', title: '付款-1000.00元' };
    const r = amountOf(doc, {}, R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 100000);
    assert.equal(r.source, 'title');
    assert.equal(r.kind, null);
    const viaForm = amountOf({ processType: 'payment', docNo: 'PTWTFKSQ001', title: '付款' }, { amount_num: '123.45' }, R, OPT);
    assert.equal(viaForm.amountCents, 12345);
    assert.equal(viaForm.source, 'form:amount_num');
    assert.equal(viaForm.kind, null);
  });

  test('大宗材料验收单：取表单「实际金额合计」（含千分位）；useStored=true 时退已入库金额', () => {
    const doc = { processType: 'settle', docNo: 'ZYDZCL001', title: '大宗材料验收单' };
    const r = amountOf(doc, [{ field_name: '实际金额合计', field_value: '29,041,441.38' }], R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.amountCents, 2904144138);
    assert.equal(r.source, 'form:实际金额合计');
    assert.equal(r.fieldKey, '实际金额合计');
    assert.equal(r.kind, 'bulk_material');

    const stored = amountOf({ ...doc, amountSource: 'form', amountCents: 123456 }, {}, R, OPT);
    assert.equal(stored.ok, true);
    assert.equal(stored.amountCents, 123456);
    assert.equal(stored.source, 'form');
    assert.equal(stored.kind, 'bulk_material');

    const badFieldThenStored = amountOf({ ...doc, amountSource: 'form', amountCents: 123456 }, { 实际金额合计: '无' }, R, OPT);
    assert.equal(badFieldThenStored.amountCents, 123456);
    assert.equal(badFieldThenStored.source, 'form');

    const none = amountOf(doc, {}, R, OPT);
    assert.equal(none.ok, false);
    assert.equal(none.kind, 'bulk_material');
  });

  test('经办人甲·公章使用审批表：取不到金额 → 无需金额（notRequired），不阻断', () => {
    const doc = { processType: 'operator_a', docNo: 'GZSPBFQY001', title: '公章使用审批表' };
    const r = amountOf(doc, {}, R, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.notRequired, true);
    assert.equal(r.amountCents, null);
    assert.equal(r.source, null);
    assert.equal(r.fieldKey, null);
    assert.equal(r.tier, 'oa_amount_not_required');
    assert.equal(r.code, 'oa_amount_not_required');
    assert.equal(r.kind, 'operator_a_seal');
    assert.match(r.reason, /^无需金额：经办人甲·公章使用审批表不需要金额（/);
    assert.match(r.reason, /不阻断）$/);
  });

  test('经办人甲·公章使用审批表：有金额字段/标题金额时照常取值（notRequired 只在取不到时生效）', () => {
    const doc = { processType: 'operator_a', title: '公章使用审批表-10.00元', docNo: 'GZSPBFQY001' };
    const byTitle = amountOf(doc, {}, R, OPT);
    assert.equal(byTitle.ok, true);
    assert.equal(byTitle.amountCents, 1000);
    assert.equal(byTitle.notRequired, undefined);
    assert.equal(byTitle.source, 'title');

    const byForm = amountOf({ processType: 'operator_a', docNo: 'GZSPBFQY001', title: '公章使用审批表' }, { amount_num: '12.00' }, R, OPT);
    assert.equal(byForm.amountCents, 1200);
    assert.equal(byForm.source, 'form:amount_num');
    assert.equal(byForm.kind, 'operator_a_seal');
  });

  test('其他类（other）：取不到金额 → 无需金额；标题/表单取到时照常给数', () => {
    const none = amountOf({ processType: 'other', docNo: 'WLHSB001', title: '外来函' }, {}, R, OPT);
    assert.equal(none.ok, true);
    assert.equal(none.notRequired, true);
    assert.equal(none.kind, 'other');
    assert.equal(none.code, 'oa_amount_not_required');
    assert.equal(none.tier, 'oa_amount_not_required');
    assert.match(none.reason, /^无需金额：其他（盘点、外来函等）不需要金额（标题无金额；该类目未配置表单金额字段，不阻断）$/);

    const byTitle = amountOf({ processType: 'other', title: '盘点-12.50元', docNo: 'X' }, {}, R, OPT);
    assert.equal(byTitle.ok, true);
    assert.equal(byTitle.notRequired, undefined);
    assert.equal(byTitle.amountCents, 1250);
    assert.equal(byTitle.source, 'title');
    assert.equal(byTitle.kind, 'other');
  });

  test('非 other 的自定义 kind 配 onMissing=not_required 时按字段名/原因走 notRequired（配置驱动）', () => {
    const r2 = cloneR();
    r2.oaAmount.kinds.list.push({ key: 'special', label: '特殊单', match: { processTypes: ['report'], titlePattern: '特殊' }, onMissing: 'not_required' });
    const r = amountOf({ processType: 'report', title: '特殊单', docNo: 'X' }, {}, r2, OPT);
    assert.equal(r.ok, true);
    assert.equal(r.notRequired, true);
    assert.equal(r.kind, 'special');
    assert.match(r.reason, /^无需金额：特殊单不需要金额（/);
  });
});

describe('amountOf：来源顺序配置不合法 / 缺配置', () => {
  const genericDoc = { processType: 'report', title: '差旅费报销', docNo: 'BX001' };

  test('sourceOrder 含未允许的来源：抛错（非兜底）', () => {
    const r2 = cloneR();
    r2.oaAmount.sourceOrder = ['title', 'manual'];
    assert.throws(() => amountOf(genericDoc, {}, r2, OPT), /oa-amount\.json#sourceOrder 含未允许的来源 manual/);
  });

  test('允许的来源但未定义取数方式：抛错', () => {
    const r2 = cloneR();
    r2.oaAmount.allowedSources = ['title', 'form', 'manual'];
    r2.oaAmount.sourceOrder = ['title', 'form', 'manual'];
    assert.throws(() => amountOf(genericDoc, {}, r2, OPT), /oa-amount\.json#sourceOrder 来源 manual 未定义取数方式/);
  });

  test('缺 oaAmount 配置抛 RuleConfigError', () => {
    throwsRuleConfig(() => amountOf(genericDoc, {}, {}), /^缺少配置 oa-amount\.json:oaAmount\.allowedSources$/);
    const bad = cloneR();
    delete bad.oaAmount.blockCode;
    throwsRuleConfig(() => amountOf(genericDoc, {}, bad), /^缺少配置 oa-amount\.json:oaAmount\.blockCode$/);
  });
});
