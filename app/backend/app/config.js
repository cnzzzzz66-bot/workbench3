'use strict';
// 配置加载：缺配置、口径违背用户裁决 → 启动失败（不兜底）
// 不变量校验已按域拆到 backend/app/configValidators/（core/invoice/finance/voucher/oa），
// 本文件只负责读文件、按 RULE_FILES 组装 cfg、调用校验并冻结。
const fs = require('fs');
const path = require('path');
const { ConfigError } = require('./configValidators/_util');
const { validateBase, validateP2: runValidateP2 } = require('./configValidators/registry');

const ROOT = path.resolve(__dirname, '..', '..');
const CFG = path.join(ROOT, 'config');

function readJson(rel) {
  const p = path.join(CFG, rel);
  if (!fs.existsSync(p)) throw new ConfigError(`缺少配置文件 config/${rel}`);
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { throw new ConfigError(`config/${rel} 不是合法 JSON：${e.message}`); }
}

/** 用户裁决（2026-11-25）作为不可违背的不变量 */
function validate(c) {
  validateBase(c);
  validateP2(c);
  return true;
}

/** P2 规则层不变量（用户裁决 2026-11-25）：违反即启动失败 */
function validateP2(c) {
  runValidateP2(c);
}

const RULE_FILES = {
  deduction: 'rules/deduction.json',
  yishuiStatus: 'rules/yishui-status.json',
  yishuiProjects: 'rules/yishui-projects.json',
  financeBoard: 'rules/finance-board.json',
  dashboard: 'rules/dashboard.json',
  invoiceBuyer: 'rules/invoice-buyer.json',
  processTypes: 'rules/process-types.json',
  status: 'rules/status.json',
  closure: 'rules/closure.json',
  exceptions: 'rules/exceptions.json',
  cashflow: 'rules/cashflow.json',
  ledger: 'rules/ledger.json',
  compare: 'rules/compare.json',
  matching: 'rules/matching.json',
  enums: 'rules/enums.json',
  attachNonInvoice: 'rules/attach-non-invoice.json',
  transferVoucher: 'rules/transfer-voucher.json',
  reimbSummary: 'rules/reimb-summary.json',
  subjectRole: 'rules/subject-role.json',
  processClassify: 'rules/process-classify.json',
  voucherCheck: 'rules/voucher-check.json',
  voucherRender: 'rules/voucher-render.json',
  loan: 'rules/loan.json',
  closingVoucher: 'rules/closing-voucher.json',
  costAttribution: 'rules/cost-attribution.json',
  invoiceMatch: 'rules/invoice-match.json',
  costType: 'rules/cost-type.json',
  oaAmount: 'rules/oa-amount.json',
  labels: 'rules/labels.json',
  // 2026-12-04 P10 §2.2：待发转账的项目识别词典（示例建工四账簿 / 合作方甲 / 电力板块 / 机关 / 噪声）
  transferBoards: 'rules/transfer-boards.json',
  transferCandidates: 'rules/transfer-candidates.json',
  // 2026-12-05：资金计划 → 委托付款申请（OA 草稿）字段口径
  entrustPay: 'rules/entrust-pay.json',
  // 2026-12-08：「我」= 登录使用者（OA 单据归类「我发起的 / 我接收的」用）
  identity: 'rules/identity.json',
  // 2026-12-09 税金板块：完税证明税种 → 科目映射、贷方科目、摘要口径
  taxPrepay: 'rules/tax-prepay.json',
  // 2026-12-21 B2：免流程规则表（保守：只列能明确判定的摘要/科目模式）
  oaExemptRules: 'rules/oa-exempt-rules.json',
  // 2026-12-22 月结办理：固定顺序、手工结转取数口径、遗留调平白名单
  closingSteps: 'rules/closing-steps.json',
  // 2026-12-23：项目归属判定（表单字段清单 + 项目名/噪声/单据名正则）
  projectResolve: 'rules/project-resolve.json',
  // 2026-12-25：项目借款计息表 → OA 流程「项目计息」板块（字段映射 / 明细列 / 单据正则）
  oaInterest: 'rules/oa-interest.json',
  // 2026-12-25：开票申请单逐张发票（票源/匹配窗口/票数上限；用户拍板 ID0068 等多票单不得合成一张）
  invoiceTickets: 'rules/invoice-ticket.json',
  // 2026-12-25：OA 流程差异化呈现（非账务类流程列表/详情改显示业务主要信息；各类型「主要信息」字段表）
  oaFlowLayout: 'rules/oa-flow-layout.json',
  // 2026-12-27：凭证草稿人工切换口径（转账增减/材料样式/借款内行外埠/甲方代付）
  voucherSwitch: 'rules/voucher-switch.json',
  // 2026-12-31：OA 流程「豁免」页签（未完结流程按单号抓进工作台；单号格式/流程状态正则/抓取超时）
  oaWaiver: 'rules/oa-waiver.json',
  // 2026-12-31：OA 流程「经办人甲」页签（勾选经办人甲零星报销单 → 发票明细 ×1.5 倒推单价 → 发起开票申请表）
  oaOperatorA: 'rules/oa-operator_a.json',
  // 2026-12-31 晚：OA 流程「备用金补足」页签（与经办人甲同构：勾选凭证 → 预览 → 发起备用金补足表，暂存草稿箱）
  oaReserve: 'rules/oa-reserve.json',
};
const TEMPLATE_NAMES = ['expense_invoice', 'invoice', 'loan', 'material_purchase', 'payment_invoice', 'receipt', 'subcontract_settlement', 'transfer'];

let cached = null;
function load({ fresh = false } = {}) {
  if (cached && !fresh) return cached;
  const rules = {};
  for (const [k, f] of Object.entries(RULE_FILES)) rules[k] = readJson(f);
  const templates = {};
  for (const n of TEMPLATE_NAMES) templates[n] = readJson(`voucher-templates/${n}.json`);
  const c = {
    root: ROOT,
    app: readJson('app.json'),
    books: readJson('books.json'),
    rules,
    templates,
    oaFieldMap: readJson('oa-field-map.json'),
    facts: readJson('external-facts.json'),
  };
  validate(c);
  cached = deepFreeze(c);
  return cached;
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

/** 2026-12-20 阶段 7：新建账套写入 books.json 后重载内存配置（失败则启动时报错，与冷启动同口径） */
function reload() { cached = null; return load(); }

module.exports = { load, reload, validate, validateP2, readJson, ConfigError, ROOT, RULE_FILES, TEMPLATE_NAMES };
