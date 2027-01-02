'use strict';
/**
 * 动作定义 · OA 单据与异常处置（backend/actions）
 * 2026-12-16 第二批迁移：从 routes.js / localwrite/index.js 手抄表收拢到此处。
 * 只放声明，不放业务逻辑；handler 仍指向 localwrite/* 既有实现（函数体未改）。
 */
const oa = require('../localwrite/oa');
const oaDecisions = require('../localwrite/oa_decisions');
const workbench = require('../localwrite/workbench');
const grab = require('../localwrite/oa_attach_grab');
const oaReceipt = require('../localwrite/oa_receipt');
const oaLoan = require('../localwrite/oa_loan');
const oaPrint = require('../localwrite/oa_print');
const oaInterest = require('../localwrite/oa_interest');
const oaWaiver = require('../localwrite/oa_waiver');
const oaOperatorA = require('../localwrite/oa_operator_a');
const oaReserve = require('../localwrite/oa_reserve');

module.exports = [
  {
    id: 'workbench.exceptionResolve', method: 'POST', path: '/api/workbench/exceptions/:id/resolve',
    kind: 'local', target: 'wb', v3: false, desc: '单条异常已核实/忽略（改库）',
    handler: workbench.resolveException,
  },
  {
    id: 'oa.setAmount', method: 'POST', path: '/api/oa/docs/:oaId/amount',
    kind: 'local', target: 'wb', v3: false, desc: '人工补录金额',
    handler: oa.setAmount,
  },
  {
    id: 'oa.needInvoice', method: 'POST', path: '/api/oa/docs/:oaId/need-invoice',
    kind: 'local', target: 'wb', v3: false, desc: '人工改判需票',
    handler: oa.setNeedInvoice,
  },
  {
    id: 'oa.markNotApplicable', method: 'POST', path: '/api/oa/docs/:oaId/mark-not-applicable',
    kind: 'local', target: 'wb', v3: false, desc: '标记不适用',
    handler: oa.markNotApplicable,
  },
  {
    id: 'oa.verifyAmount', method: 'POST', path: '/api/oa/docs/:oaId/verify-amount',
    kind: 'local', target: 'wb', v3: false, desc: '人工核实金额',
    handler: oaDecisions.verifyAmount,
  },
  {
    id: 'oa.exceptionResolve', method: 'POST', path: '/api/oa/docs/:oaId/exception-resolve',
    kind: 'local', target: 'wb', v3: false, desc: '票额差额定性',
    handler: oaDecisions.resolveException,
  },
  {
    id: 'oa.noAction', method: 'POST', path: '/api/oa/docs/:oaId/no-action',
    kind: 'local', target: 'wb', v3: true, desc: '人工结单（无需处理）',
    handler: oaDecisions.closeNoAction,
  },
  // 2026-12-23：人工核实统一入口——只读诊断上下文 + 多情形裁定（原 verify-amount / exception-resolve 合并）
  {
    id: 'oa.verifyContext', method: 'GET', path: '/api/oa/docs/:oaId/verify-context',
    kind: 'read', v3: true, desc: '人工核实：诊断上下文（只读）',
    handler: (ctx) => require('../app/queries').oaVerifyContext((ctx.params || {}).oaId),
  },
  {
    id: 'oa.manualDecide', method: 'POST', path: '/api/oa/docs/:oaId/manual-decide',
    kind: 'local', target: 'wb', v3: true, desc: '人工核实（统一裁定）',
    handler: oaDecisions.manualDecide,
  },
  {
    id: 'oa.grabTicket', method: 'POST', path: '/api/oa/docs/:oaId/grab-ticket',
    kind: 'local', target: 'wb', v3: true,
    desc: '抓取该单据表单内的发票文件（CDP 读 OA → 下载 → 上传易税 → 挂单据 → 重算）',
    handler: grab.grabDoc,
  },
  {
    id: 'oa.grabTickets', method: 'POST', path: '/api/oa/grab-tickets',
    kind: 'local', target: 'wb', v3: true,
    desc: '批量抓取待补票单据表单内的发票文件（默认材料采购，单次上限 20 张）',
    handler: grab.grabBatch,
  },
  // 2026-12-18：OA 流程板块「收款」页签——按当前账簿收款金额发起「公司内部资金转帐审批表」（只暂存 OA 草稿箱）。
  // 只读两条 + 发起一条（kind:'ops'，gate 要求 body.trigger==='ui'；gate 为假时落 writeDenied 403，
  // 保证 write403 通用测试循环不会真的 spawn 填表脚本去写 OA）。
  {
    id: 'oa.receiptContext', method: 'GET', path: '/api/v3/oa-receipt/context',
    kind: 'read', v3: true, desc: '收款：当前项目默认表单值（读本地最新同类单）+ 发起记录（只读）',
    handler: oaReceipt.context,
  },
  {
    id: 'oa.receiptList', method: 'GET', path: '/api/v3/oa-receipt/list',
    kind: 'read', v3: true, desc: '收款：发起记录列表（只读）',
    handler: oaReceipt.list,
  },
  {
    id: 'oa.receiptApply', method: 'POST', path: '/api/v3/oa-receipt/apply',
    kind: 'ops', target: 'oa', v3: true,
    desc: '收款：发起公司内部资金转账审批表（OA 填表并暂存草稿箱）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaReceipt.apply({ body: ctx.body, cfg: ctx.cfg }),
  },
  // 2026-12-23：OA 流程板块「借款」页签——按当前账簿借款金额发起「借款凭单（易税）」（只暂存 OA 草稿箱）。
  // 与收款同一套闸门：apply 是 kind:'ops'（target:'oa'），gate 要求 body.trigger==='ui'，
  // 保证 write403 通用测试循环不会真的 spawn 填表脚本去写 OA。
  {
    id: 'oa.loanContext', method: 'GET', path: '/api/v3/oa-loan/context',
    kind: 'read', v3: true, desc: '借款：当前项目默认表单值（规则配置）+ 发起记录（只读）',
    handler: oaLoan.context,
  },
  {
    id: 'oa.loanList', method: 'GET', path: '/api/v3/oa-loan/list',
    kind: 'read', v3: true, desc: '借款：发起记录列表（只读）',
    handler: oaLoan.list,
  },
  {
    id: 'oa.loanApply', method: 'POST', path: '/api/v3/oa-loan/apply',
    kind: 'ops', target: 'oa', v3: true,
    desc: '借款：发起借款凭单（易税）（OA 填表并暂存草稿箱）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaLoan.apply({ body: ctx.body, cfg: ctx.cfg }),
  },
  // 2026-12-25：审批视图打印（凭证附件用）——OA 流程「单据」列表「打印视图」列：导出该单据审批后的视图 PDF。
  // 只读 OA（不提交、不改数）；kind:'local' target:'wb' 走 localwrite 通用分流，dispatch 会把 __file 以 PDF 附件下发。
  {
    id: 'oa.printView', method: 'POST', path: '/api/oa/docs/:oaId/print-view',
    kind: 'local', target: 'wb', v3: true, desc: '审批视图打印（无头 Chrome 导出审批后视图 PDF，凭证附件用）',
    handler: oaPrint.printView,
  },
  // 2026-12-25：项目计息板块——项目借款计息表（XMJKJSB）审批视图打印（复用 oa_print 链路，只读）。
  {
    id: 'oa.interestPrint', method: 'POST', path: '/api/v3/oa-interest/docs/:id/print-view',
    kind: 'local', target: 'wb', v3: true, desc: '项目计息：项目借款计息表审批视图打印（无头 Chrome 导出 PDF）',
    handler: oaInterest.printView,
  },
  // 2026-12-28：项目计息生成凭证草稿（参考松岭 2026-09 第48号凭证：借 660399 / 贷 100501 客商 / 摘要 {quarter}季度项目借款计息）。
  // 只写本地 voucher_draft + v3_oa_interest_voucher，不写 NCC；已有 NCC 凭证或未作废草稿的行阻断。
  {
    id: 'oa.interestVoucher', method: 'POST', path: '/api/v3/oa-interest/voucher',
    kind: 'local', target: 'wb', v3: true, desc: '项目计息：按计息行生成凭证草稿（参考松岭 9期48号凭证口径）',
    handler: oaInterest.generateVoucher,
  },
  // 2026-12-31：OA 流程板块「豁免」页签（第 5 个页签）——针对未完结的自有 OA 流程，填 OA 单据编号 →
  //   抓 OA 详情写入工作台（oa_document + 表单字段）并按正常单据重算状态；不剔除任何统计口径。
  //   列表只读；add/revoke 为本地写（默认干跑，apply:true 落库，写 operation_log 留痕）。
  {
    id: 'oa.waiverList', method: 'GET', path: '/api/v3/oa-waiver/list',
    kind: 'read', v3: true, desc: '豁免：已登记豁免清单（只读，按当前账簿过滤）',
    handler: oaWaiver.list,
  },
  {
    id: 'oa.waiverAdd', method: 'POST', path: '/api/v3/oa-waiver/add',
    kind: 'local', target: 'wb', v3: true,
    desc: '豁免：按 OA 单据编号抓取未完结流程详情并写入工作台（默认干跑，apply:true 落库）',
    handler: oaWaiver.add,
  },
  {
    id: 'oa.waiverRevoke', method: 'POST', path: '/api/v3/oa-waiver/revoke',
    kind: 'local', target: 'wb', v3: true,
    desc: '豁免：撤销登记（仅限尚无下游的豁免单，默认干跑，apply:true 落库）',
    handler: oaWaiver.revoke,
  },
  // 2026-12-31：OA 流程板块「经办人甲」页签（第 6 个页签）——勾选经办人甲零星报销单 → 读单据表单里的发票文件
  //   解析发票明细 → 每行价税合计×1.5、数量不变、单价倒推 → 发起「开票申请表（经办人甲）」（只暂存 OA 草稿箱）。
  //   preview/apply 同为 ops（gate 要求 body.trigger==='ui'，测试循环不带 trigger 落 writeDenied 403）。
  {
    id: 'oa.operator_aContext', method: 'GET', path: '/api/v3/oa-operator_a/context',
    kind: 'read', v3: true, desc: '经办人甲：源单据清单（含发票解析缓存摘要）+ 发起记录（只读）',
    handler: oaOperatorA.context,
  },
  {
    id: 'oa.operator_aPreview', method: 'POST', path: '/api/v3/oa-operator_a/preview',
    kind: 'ops', target: 'oa', v3: true,
    desc: '经办人甲：解析勾选单据的发票文件并预览开票明细（×1.5、数量不变、单价倒推；不落库）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaOperatorA.preview({ body: ctx.body, cfg: ctx.cfg }),
  },
  {
    id: 'oa.operator_aApply', method: 'POST', path: '/api/v3/oa-operator_a/apply',
    kind: 'ops', target: 'oa', v3: true,
    desc: '经办人甲：发起开票申请表（经办人甲）（OA 填表 + 签章 + 暂存草稿箱）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaOperatorA.apply({ body: ctx.body, cfg: ctx.cfg }),
  },
  {
    id: 'oa.operator_aIssued', method: 'GET', path: '/api/v3/oa-operator_a/issued',
    kind: 'read', v3: true, desc: '经办人甲：已发开票清单（本地 KPSQ + 发起记录草稿 + OA 我的流程里审批未结束的；只读快照）',
    handler: oaOperatorA.issued,
  },
  {
    id: 'oa.operator_aIssuedRefresh', method: 'POST', path: '/api/v3/oa-operator_a/issued-refresh',
    kind: 'ops', target: 'oa', v3: true,
    desc: '经办人甲：刷新已发开票（刷 OA 我的流程快照 + 补抓审批中开票申请表金额，只读 OA）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaOperatorA.refreshIssued({ body: ctx.body, cfg: ctx.cfg }),
  },
  // 2026-12-31 晚：OA 流程板块「备用金补足」页签（第 7 个页签，与经办人甲同构）——勾选待补凭证 → 预览
  //   （主表 + 明细行按业务日期升序 + 警告）→ 发起「备用金补足表」（填表 + 关联文档 + 签章 + N4 处理人 + 暂存 OA 草稿箱）。
  //   preview/apply 同为 ops（gate 要求 body.trigger==='ui'，测试循环不带 trigger 落 writeDenied 403）。
  {
    id: 'oa.reserveContext', method: 'GET', path: '/api/v3/oa-reserve/context',
    kind: 'read', v3: true, desc: '备用金补足：候选单据行 + 发起记录 + 已发起（只读）',
    handler: oaReserve.context,
  },
  {
    id: 'oa.reservePreview', method: 'POST', path: '/api/v3/oa-reserve/preview',
    kind: 'ops', target: 'oa', v3: true,
    desc: '备用金补足：预览勾选凭证的补足表明细（主表 + 明细行 + 警告；不落库）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaReserve.preview({ body: ctx.body, cfg: ctx.cfg }),
  },
  {
    id: 'oa.reserveApply', method: 'POST', path: '/api/v3/oa-reserve/apply',
    kind: 'ops', target: 'oa', v3: true,
    desc: '备用金补足：发起备用金补足表（OA 填表 + 关联文档 + 签章 + 暂存草稿箱）',
    gate: (ctx) => !!(ctx && ctx.body && ctx.body.trigger === 'ui'),
    handler: (ctx) => oaReserve.apply({ body: ctx.body, cfg: ctx.cfg }),
  },
  {
    id: 'oa.reserveList', method: 'GET', path: '/api/v3/oa-reserve/list',
    kind: 'read', v3: true, desc: '备用金补足：发起记录（只读）',
    handler: oaReserve.list,
  },
  {
    id: 'oa.reserveIssued', method: 'GET', path: '/api/v3/oa-reserve/issued',
    kind: 'read', v3: true, desc: '备用金补足：已发起清单（历史 BYJBZ + 发起记录 + OA 我的流程；只读快照）',
    handler: oaReserve.issued,
  },
];
