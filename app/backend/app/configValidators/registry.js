'use strict';
// 配置不变量校验编排：按固定顺序跑各域校验器（顺序与原 config.js 一致，保证同一份坏配置报同一条错）。
//   1) 启动期基础校验（app/路径边界 → 发票基础 → 账簿 → 外部事实）
//   2) P2 规则层不变量（用户裁决 2026-11-25）：违反即启动失败
const core = require('./core');
const invoice = require('./invoice');
const finance = require('./finance');
const voucher = require('./voucher');
const oa = require('./oa');

const VALIDATE = [core.app, invoice.validate, core.books, core.facts];
const VALIDATE_P2 = [
  finance.p2Tolerance,
  finance.p2FinanceBoard,
  finance.p2Dashboard,
  invoice.p2D2,
  invoice.p2D3,
  invoice.p2D5Template,
  voucher.p2D5Transfer,
  voucher.p2D6Loan,
  oa.p2OaAmount,
  invoice.p2InvoiceMatch,
  invoice.p2YishuiProjects,
  invoice.p2SellerTax,
  voucher.p2CostTypeAndReimb,
  voucher.p2Attachment,
  voucher.p2AuxCounterparty,
  voucher.p2SettleShared,
  finance.p2Cashflow,
  finance.p2Exceptions,
  finance.p2ClosingSteps,
  oa.p2ProjectResolve,
  oa.p2StatusExempt,
  oa.p2VoucherTodo,
  oa.p2VoucherPrecheck,
  oa.p2TransferCandidates,
  oa.p2Verdict,
  oa.p2Identity,
  oa.p2OaInterest,
  oa.p2DraftSelection,
  oa.p2OaFlowLayout,
  oa.p2OaWaiver,
  oa.p2OaOperatorA,
  oa.p2OaReserve,
  invoice.p2InvoiceTickets,
  voucher.p2VoucherSwitch,
  voucher.p2ExpenseDocAggregate,
  voucher.p2LeafSideRule,
];

function validateBase(c) { for (const f of VALIDATE) f(c); }
function validateP2(c) { for (const f of VALIDATE_P2) f(c); }

module.exports = { validateBase, validateP2, VALIDATE, VALIDATE_P2 };
