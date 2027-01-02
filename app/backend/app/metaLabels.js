'use strict';
/**
 * P4：前端文案字典（GET /api/meta/labels 的数据）。
 *   唯一来源是 config/（status.json / exceptions.json / yishui-status.json / labels.json /
 *   process-types.json / deduction.json / invoice-match.json / oa-amount.json / app.json），
 *   前端不再保存第二份状态文案。缺配置直接抛错（启动失败），不兜底。
 */
const fs = require('fs');
const path = require('path');
const { createStatusReader } = require('../domain/rules/status');

/** P4 二次修订（11-26 11:45）：界面字段名 / 代码值中文字典（config/ui-field-names.json）+ 账簿名，前端据此把接口字段名、代码值显示成中文 */
function loadFieldNames(cfg) {
  const f = path.join(cfg.root, 'config', 'ui-field-names.json');
  if (!fs.existsSync(f)) throw new Error('metaLabels：缺配置 config/ui-field-names.json');
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const k of ['fields', 'tokens', 'codes', 'unknownField']) if (c[k] === undefined) throw new Error(`metaLabels：ui-field-names.json 缺 ${k}`);
  const books = Object.fromEntries((cfg.books.books || []).map(b => [b.key, b.label || b.key]));
  // P4 三次修订（11-26 13:38）：codeKinds = 字段键 → 代码字典种类（易税状态等显示中文名、悬停看原码）
  const codeKinds = Object.fromEntries(Object.entries(c.codeKinds || {}).filter(([k]) => !k.startsWith('_')));
  return { fields: c.fields, tokens: c.tokens, codes: c.codes, unknownField: c.unknownField, books, codeKinds };
}

function need(v, where) {
  if (v === undefined || v === null) throw new Error(`metaLabels：缺配置 ${where}`);
  return v;
}
const mapObj = (o, f) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, f(v, k)]));

function buildLabels(cfg) {
  const R = cfg.rules;
  const st = need(R.status && R.status.states, 'status.json#states');
  const reader = createStatusReader(R);
  const acts = need(R.status.actions, 'status.json#actions');
  const exc = need(R.exceptions && R.exceptions.types, 'exceptions.json#types');
  const ys = need(R.yishuiStatus && R.yishuiStatus.codes, 'yishui-status.json#codes');
  const lb = need(R.labels, 'labels.json');
  const pt = need(R.processTypes && R.processTypes.types, 'process-types.json#types');
  const ded = need(R.deduction && R.deduction.typeLabels, 'deduction.json#typeLabels');
  const ps = need(R.invoiceMatch && R.invoiceMatch.formal && R.invoiceMatch.formal.periodScope, 'invoice-match.json#formal.periodScope');
  const stm = need(R.invoiceMatch.sellerTaxMissing, 'invoice-match.json#sellerTaxMissing');
  const oaa = need(R.oaAmount, 'oa-amount.json');
  const ew = need(cfg.app.externalWrite, 'app.json#externalWrite');
  // 2026-12-25 项目计息/流程定序：审批视图打印口径（可打印单据类型）+ 筛选片固定顺序（来自 process-types.json#types[].order）
  const printRule = JSON.parse(fs.readFileSync(path.join(cfg.root, 'config', 'rules', 'oa-print.json'), 'utf8'));
  const printDocTypes = need(printRule.docTypes, 'oa-print.json#docTypes').map(String);
  // 2026-12-25 用户裁决：OA 流程筛选片固定顺序（不再按数量排），前端可拖动自定；顺序唯一来源 config/rules/process-types.json#types[].order
  const processTypeOrder = Object.entries(pt)
    .filter(([, v]) => v && Number.isFinite(Number(v.order)))
    .sort((a, b) => Number(a[1].order) - Number(b[1].order))
    .map(([k]) => k);
  const layoutRule = JSON.parse(fs.readFileSync(path.join(cfg.root, 'config', 'rules', 'oa-flow-layout.json'), 'utf8'));

  return {
    version: 'labels-p4-1',
    oaPrint: { docTypes: printDocTypes },
    status: mapObj(st, (v, code) => {
      const { todo, exempt } = reader.viewOf(code);
      return { label: v.label, severity: v.severity || 'muted', group: v.group || null, todo, exempt, next: v.next || null };
    }),
    actions: mapObj(acts, v => ({ label: v.label, role: v.role || null })),
    exceptionType: mapObj(exc, v => ({ label: v.label, action: v.action || null, owner: v.owner || null })),
    yishui: mapObj(ys, v => ({ label: v.label, stage: v.stage || null })),
    yishuiCertified: (R.yishuiStatus.certified || []).map(String),
    yishuiSubmitted: (R.yishuiStatus.submitted || []).map(String),
    draftStatus: lb.draftStatus || {},
    // 2026-12-09：凭证券三段链路的环节名（与 read-models/voucherQuery#CHAIN_LABEL 同值）。
    // 放进字典是为了前端 KPI / 提示语不必写死中文（静态检查也要求状态文案只来自这里）。
    chain: mapObj(need(lb.chain, 'labels.json#chain'), v => ({ label: need(v.label, 'labels.json#chain.label') })),
    roles: lb.roles || {},
    defaults: lb.defaults || {},
    processType: mapObj(pt, (v, k) => (v && (v.name || v.label)) || k),
    processTypeOrder,
    // 2026-12-31 用户口径：经办人甲不再放流程类型筛选片，改到 OA 流程页签（单据/税金/收款/借款/豁免/经办人甲）之后
    processTypeHidden: Object.keys(pt).filter(k => pt[k] && pt[k].hideInFilter === true),
    // 2026-12-25 用户裁决：非账务类流程（合同评审/经办人甲/其他）列表显示业务主要信息、详情只展示主要信息+OA 表单，不显示处理状态/进度/打印/凭证链
    oaLayout: {
      documentTypes: need(layoutRule.documentTypes, 'oa-flow-layout.json#documentTypes').map(String),
      documentColumns: need(layoutRule.documentColumns, 'oa-flow-layout.json#documentColumns').map(c => ({ key: need(c.key, 'oa-flow-layout.json#documentColumns.key'), label: need(c.label, 'oa-flow-layout.json#documentColumns.label'), type: c.type || 'text' })),
      // 2026-12-28 形态 C：各账务流程列表业务列定义（列的取值由接口行 listFields 给，列口径唯一来源仍是 oa-flow-layout.json#listColumns）
      listColumns: Object.fromEntries(Object.entries(layoutRule.listColumns || {}).filter(([k]) => !k.startsWith('_')).map(([pt, cols]) => [pt,
        (cols || []).map(c => ({ key: need(c.key, 'oa-flow-layout.json#listColumns.key'), label: need(c.label, 'oa-flow-layout.json#listColumns.label'), type: c.type || 'text', max: c.max || null }))])),
      // 2026-12-28 去副行改单行：前置列（日期/单号）顺序与是否追加「发起人」列（口径唯一来源 oa-flow-layout.json#listIdentity）
      listIdentity: (() => {
        const li = need(layoutRule.listIdentity, 'oa-flow-layout.json#listIdentity');
        return { dateFirst: li.dateFirst === true, applicantTypes: (li.applicantTypes || []).map(String) };
      })(),
    },
    invoiceType: { ...ded },
    // 2026-11-25 用户裁决新增的三种状态：界面须单独区分显示（不并入阻断/异常）
    flags: {
      [ps.status]: { label: need(ps.label, 'periodScope.label'), severity: 'muted', blocking: !!ps.blocking, kind: 'out_of_scope' },
      [stm.flag]: { label: need(stm.label, 'sellerTaxMissing.label'), severity: 'warn', blocking: stm.behavior === 'block', kind: 'seller_tax_pending' },
      [stm.candidateFlag]: { label: stm.label, severity: 'warn', blocking: stm.behavior === 'block', kind: 'seller_tax_pending' },
      [need(oaa.blockCode, 'oa-amount.json#blockCode')]: { label: need(oaa.blockLabel, 'oa-amount.json#blockLabel'), severity: 'danger', blocking: true, kind: 'oa_amount_pending' },
      // 2026-11-26 13:38：其他类取不到金额 = 无需金额（灰色，不阻断）
      [need(oaa.notRequired && oaa.notRequired.code, 'oa-amount.json#notRequired.code')]: { label: need(oaa.notRequired.label, 'oa-amount.json#notRequired.label'), severity: 'muted', blocking: false, kind: 'oa_amount_not_required' },
    },
    fieldNames: loadFieldNames(cfg),
    ui: {
      readOnly: !ew.enabled,
      writeOwner: ew.owner,
      // 2026-12-17 文案优化：对用户说人话，不暴露归属版本/并行期等内部状态。
      readOnlyHint: '当前为只读模式，写操作已暂停',
      toleranceCents: cfg.app.thresholds.amountToleranceCents,
      staleHours: 12,
      blockedLabel: '已阻断',
      balancedLabel: '借贷平衡',
      needActionLabel: '需处理',
      undecidedLabel: '未判定',
      tones: { blocked: 'danger', waiting: 'warn', done: 'ok', skip: 'muted' },
      // P4 三次修订（11-26 13:38）：形式发票（T0）销方为空 →「无销方（形式发票）」（invoice-match.json#formal.noSeller）
      formalInvoiceTypes: need(R.invoiceMatch.formal.invoiceTypes, 'invoice-match.json#formal.invoiceTypes').map(String),
      formalNoSellerLabel: need(R.invoiceMatch.formal.noSeller && R.invoiceMatch.formal.noSeller.label, 'invoice-match.json#formal.noSeller.label'),
      emptySellerValues: (R.invoiceMatch.formal.noSeller.emptyValues || []).map(String),
      // 写按钮旁的"预览"（仅看将要提交的内容，不发送）
      dryRunLabel: '预览',
      dryRunBanner: '仅预览·未发送',
      dryRunNote: '只显示将要提交的内容和检查结果，不会向 NCC / 易税 / OA 发送任何数据',
      readbackLabel: '核对内容（预览）',
    },
  };
}

module.exports = { buildLabels };
