'use strict';
/**
 * 3.0 路由表（P3）：URL 与 2.1 backend/routes/index.js 逐条一致（顺序即匹配优先级），另加 3.0 自有接口。
 *   GET   → 只读查询（backend/app/queries），严格只读：不写库、不触发抓取、不调外部系统、不做状态自愈
 *   其余  → 一律经网关（backend/gateway/externalWrite），并行期返回 403 + 原因（dry-run，不真正写）
 * side21：2.1 同名 GET 的副作用（write=写库/写文件；external=调外部系统/子进程；null=无），供对比与兼容说明使用。
 */
const Q = require('../app/queries');
// 2026-12-16：声明式动作注册表（backend/actions）。已迁入的动作从此表同源生成路由行，不再手抄。
const actions = require('../actions');

const g = (h, side21 = null, note = null) => ({ h, side21, note });
const w = (target, desc) => ({ target, desc });
const q = c => c.query || {};
const p = (c, k) => (c.params || {})[k];

const ROUTES = [
  ['GET', '/api/health', g(() => Q.health())],
  ['GET', '/api/meta/projects', g(() => Q.metaProjects())],
  ['GET', '/api/workbench/summary', g(c => Q.workbenchSummary(q(c)))],
  ['GET', '/api/workbench/todos', g(c => Q.workbenchTodos(q(c)))],
  ['GET', '/api/workbench/closed', g(c => Q.workbenchClosed(q(c)))],
  ['GET', '/api/workbench/exceptions', g(c => Q.workbenchExceptions(q(c)))],
  actions.route('workbench.exceptionResolve'), // POST /api/workbench/exceptions/:id/resolve
  ['GET', '/api/workbench/docs/:oaId', g(c => Q.workbenchDoc(p(c, 'oaId')), 'write', '2.1 GET 内 refreshPage({apply:true}) 状态自愈写库（含 linkSync/抵扣状态重算）')],
  ['GET', '/api/finance/board', g(c => Q.financeBoard(q(c)))],
  actions.route('ops.financeRefresh'),
  ['GET', '/api/compare/overview', g(c => Q.compareOverview(q(c)))],
  ['GET', '/api/compare/drill', g(c => Q.compareDrill(q(c)))],
  ['POST', '/api/compare/refresh', w('yishui', '导入易税销项/成本快照（子进程写库）')],
  actions.route('ops.compareRefreshBalance'),
  ['GET', '/api/closing/board', g(c => Q.closingBoard(q(c)))],
  ['GET', '/api/closing/matrix', g(c => Q.closingMatrix(q(c)))],
  actions.route('ops.closingState'),
  ['GET', '/api/closing/exec/preflight', g(c => Q.closingExecPreflight(q(c)), 'external', '2.1 GET 起子进程驱动 NCC 页签（CDP auto.js + trans_preflight.js）')],
  ['GET', '/api/closing/exec/plan', g(c => Q.closingExecPlan(q(c)), 'external', '2.1 GET 起子进程读 NCC 转账方案（trans_query.js）')],
  ['GET', '/api/closing/exec/snapshot', g(c => Q.closingExecSnapshot(q(c)), 'external', '2.1 GET 起子进程连 NCC 读凭证清单（ncc_voucher_list.js）')],
  ['GET', '/api/closing/exec/runs', g(c => Q.closingExecRuns(q(c)))],
  ['GET', '/api/closing/exec/runs/:id', g(c => Q.closingExecRunDetail(p(c, 'id')))],
  ['POST', '/api/closing/exec/run', w('ncc', '执行结转（CDP 驱动 NCC 页面，写 NCC）')],
  ['GET', '/api/transfer/candidates', g(() => Q.transferCandidates())],
  actions.route('transfer.override'), // POST /api/transfer/override
  actions.route('ops.transferRefresh'),
  actions.route('transfer.batchCreate'), // POST /api/transfer/batch
  ['POST', '/api/transfer/batch/:id/run', w('oa', '执行批次：fill.js 暂存 OA 草稿（写 OA）')],
  ['GET', '/api/transfer/batch/:id', g(c => Q.transferBatch(p(c, 'id')))],
  ['GET', '/api/transfer/batches', g(() => Q.transferBatches())],
  actions.route('transfer.voucherPlan'), // POST /api/transfer/voucher-plan
  actions.route('transfer.voucherGenerate'), // POST /api/transfer/voucher
  actions.route('transfer.noFlow'), // POST /api/transfer/items/no-flow
  actions.route('transfer.linkDocs'), // POST /api/transfer/link-docs
  actions.route('transfer.manual'), // POST /api/transfer/manual
  actions.route('transfer.manualRemove'), // POST /api/transfer/manual/remove
  ['GET', '/api/transfer/source', g(c => Q.transferSource(q(c)))],
  ['GET', '/api/reserve/candidates', g(c => Q.reserveCandidates(q(c)))],
  actions.route('reserve.override'), // POST /api/reserve/override
  actions.route('ops.reserveRefresh'),
  actions.route('reserve.batchCreate'), // POST /api/reserve/batch
  ['POST', '/api/reserve/batch/:id/run', w('oa', 'reserve_fill 填 OA 表（写 OA）')],
  actions.route('reserve.batchVoid'), // POST /api/reserve/batch/:id/void
  ['GET', '/api/reserve/batch/:id', g(c => Q.reserveBatch(p(c, 'id')))],
  ['GET', '/api/reserve/batches', g(() => Q.reserveBatches())],
  ['GET', '/api/reserve/issued', g(() => Q.reserveIssued())],
  ['GET', '/api/pending/pool', g(() => Q.pendingPool(), 'write', '2.1 GET 读 OA 快照时 copyFileSync 落盘到 data/raw/oa/<日期>/（写文件）；?refresh=1 强制重算')],
  actions.route('pending.judge'), // POST /api/pending/judge
  actions.route('pending.ignore'), // POST /api/pending/ignore
  actions.route('pending.restore'), // POST /api/pending/restore
  ['GET', '/api/oa/docs', g(c => Q.oaList(q(c)), 'write', '2.1 GET 内 refreshPage({apply:true}) 状态自愈写库（含 linkSync/抵扣状态重算），最多两轮')],
  ['GET', '/api/oa/docs/:oaId', g(c => Q.oaDetail(p(c, 'oaId')), 'write', '2.1 GET 内 refreshPage({apply:true}) 状态自愈写库')],
  ['GET', '/api/oa/docs/:oaId/timeline', g(c => Q.oaTimeline(p(c, 'oaId')))],
  actions.route('oa.setAmount'), // POST /api/oa/docs/:oaId/amount
  actions.route('oa.markNotApplicable'), // POST /api/oa/docs/:oaId/mark-not-applicable
  actions.route('oa.verifyAmount'), // POST /api/oa/docs/:oaId/verify-amount
  actions.route('oa.needInvoice'), // POST /api/oa/docs/:oaId/need-invoice
  actions.route('ops.oaInvoiceUpload'),
  ['GET', '/api/oa/docs/:oaId/form-invoice-plan', g(c => Q.oaFormInvoicePlan(p(c, 'oaId')))],
  actions.route('oa.exceptionResolve'), // POST /api/oa/docs/:oaId/exception-resolve
  ['POST', '/api/oa/docs/:oaId/yishui-action', w('yishui', '采集/算抵扣（写易税）')],
  ['GET', '/api/invoices', g(c => Q.invoicesList(q(c)))],
  ['GET', '/api/invoices/uncertified', g(c => Q.invoicesUncertified(q(c)))],
  ['GET', '/api/invoices/uncertified/export', g(c => ({ __xlsx: Q.invoicesUncertifiedExport(q(c)) }))],
  actions.route('invoices.printTickets'), // POST /api/invoices/print-tickets
  ['GET', '/api/invoices/handover/batches', g(c => Q.invoicesHandoverBatches(q(c)))],
  actions.route('invoices.handover'), // POST /api/invoices/handover
  ['GET', '/api/invoices/accept/pending', g(c => Q.invoicesAcceptPending(q(c)))],
  ['POST', '/api/invoices/accept', w('yishui', '易税验收（写易税）')],
  ['POST', '/api/invoices/yishui-lookup', w('yishui', '按票号查易税全字段（连易税）')],
  ['POST', '/api/invoices/:id/yishui-collect', w('yishui', '单票采集（写易税）')],
  ['GET', '/api/invoices/pool/pending', g(c => Q.invoicesPoolPending(q(c)))],
  ['POST', '/api/invoices/pool/upload', w('yishui', '附件入池（写易税）')],
  ['GET', '/api/invoices/deduction/pending', g(c => Q.invoicesDeductionPending(q(c)))],
  ['GET', '/api/invoices/:id', g(c => Q.invoiceDetail(p(c, 'id')))],
  actions.route('invoices.confirmDeduction'), // POST /api/invoices/:id/deduction
  actions.route('invoices.link'), // POST /api/invoices/:id/link
  ['GET', '/api/vouchers', g(c => Q.vouchersList(q(c)))],
  ['GET', '/api/vouchers/pending', g(c => Q.vouchersPending(q(c)))],
  ['POST', '/api/vouchers/drafts/preview', w('yishui', '生成预检')],
  actions.route('vouchers.draftsGenerate'), // POST /api/vouchers/drafts/generate
  ['GET', '/api/vouchers/drafts', g(c => Q.vouchersDrafts(q(c)))],
  ['POST', '/api/vouchers/drafts', w('wb', '旧版生成草稿')],
  ['GET', '/api/vouchers/drafts/:id', g(c => Q.voucherDraftView(p(c, 'id')))],
  actions.route('vouchers.saveDraft'), // PUT /api/vouchers/drafts/:id
  ['POST', '/api/vouchers/drafts/:id/write', w('ncc', '写入 NCC（insert.do）')],
  actions.route('vouchers.regenerateDraft'), // POST /api/vouchers/drafts/:id/regenerate
  // 2026-12-27：草稿人工切换口径属 3.0 自有接口，放 ROUTES_V3（ROUTES 必须与 2.1 逐条同序）
  actions.route('vouchers.cancelDraft'), // POST /api/vouchers/drafts/:id/cancel
  actions.route('vouchers.bindDraft'), // POST /api/vouchers/drafts/:id/bind
  ['POST', '/api/vouchers/export', w('wb', '导出录入模板')],
  ['GET', '/api/vouchers/binds', g(c => Q.vouchersBinds(q(c)))],
  ['GET', '/api/vouchers/periods', g(c => Q.vouchersPeriods(q(c)))],
  ['GET', '/api/vouchers/chain-summary', g(c => Q.vouchersChainSummary(q(c)))],
  ['GET', '/api/vouchers/:id', g(c => Q.voucherDetail(p(c, 'id')), 'external', '2.1 GET 内 enrichCostCompare 连易税拉费用类型树（ysapi costtree）')],
  ['GET', '/api/vouchers/:id/docs', g(c => Q.voucherDocs(p(c, 'id')))],
  ['GET', '/api/vouchers/:id/link-candidates', g(c => Q.voucherLinkCandidates(p(c, 'id'), q(c)))],
  actions.route('vouchers.linkOa'), // POST /api/vouchers/:id/link-oa
  actions.route('vouchers.oaGap'), // POST /api/vouchers/:id/oa-gap
  ['POST', '/api/vouchers/:id/writeback', w('yishui', '回写易税 bookKeep（写易税）')],
  ['POST', '/api/vouchers/:id/submit-yishui', w('yishui', '提交易税（写易税）')],
  ['POST', '/api/vouchers/:id/rewrite', w('yishui', '重新回写（写易税多步）')],
  ['POST', '/api/vouchers/:id/refresh-yishui', w('yishui', '刷新易税现值（连易税）')],
  ['POST', '/api/vouchers/:id/refresh-lines', w('ncc', '从 NCC 刷新分录')],
  actions.route('vouchers.unlinkOa'), // POST /api/vouchers/:id/unlink-oa
  actions.route('vouchers.unlinkInvoice'), // POST /api/vouchers/:id/unlink-invoice
  actions.route('vouchers.oaExempt'), // POST /api/vouchers/:id/oa-exempt
  actions.route('vouchers.manualClose'), // POST /api/vouchers/:id/manual-close
  actions.route('ops.voucherInvoiceUpload'),
  ['GET', '/api/vouchers/:id/form-invoice-plan', g(c => Q.voucherFormInvoicePlan(p(c, 'id')))],
  ['GET', '/api/closure/matrix', g(c => Q.closureMatrix(q(c)))],
  ['GET', '/api/closure/:oaId', g(c => Q.closureOne(p(c, 'oaId')))],
  ['POST', '/api/closure/recheck', w('wb', '重算闭环')],
  ['GET', '/api/sync/runs', g(c => Q.syncRuns(q(c)))],
  ['GET', '/api/sync/precheck', g(() => Q.syncPrecheck(), 'external', '2.1 GET 探测 CDP 9222（OA/易税会话）与 NCC 内网 TCP')],
  actions.route('ops.syncDaily'),
  ['POST', '/api/sync/recalc', w('wb', '状态重算')],
  ['GET', '/api/jobs', g(() => Q.jobs())],
  ['GET', '/api/settings/rules', g(() => Q.settingsRules())],
  ['GET', '/api/settings/config', g(() => Q.settingsConfig())],
  ['GET', '/api/settings/health', g(() => Q.settingsHealth(), null, '2.1 ?probe=1 时 TCP 探测 NCC/易税/OA；3.0 忽略 probe')],
  ['GET', '/api/settings/backups', g(() => Q.settingsBackups())],
  ['GET', '/api/settings/books', g(() => Q.settingsBooks())],
  ['GET', '/api/settings/subjects', g(c => Q.settingsSubjects(q(c)))],
  ['GET', '/api/settings/ncc-session', g(() => Q.nccSessionInfo(), null, '读本机 ncc_api 共享的 ncc_session.json（env > 用户目录 > vendor 兜底），只读')],
  actions.route('ops.nccSessionRefresh'),
  ['POST', '/api/settings/refresh-voucher-lines', w('ncc', '批量刷新分录')],
  ['GET', '/api/settings/aux-health', g(c => Q.auxHealth(q(c)), 'external', '2.1 GET 对每个辅助值现查 NCC（refService.auxResolve → 子进程 ncc_ref_lookup）')],
  ['GET', '/api/settings/form-invoice/projects', g(() => Q.formInvoiceProjects(), 'external', '2.1 GET 每次连易税项目接口校验白名单（ysapi project/list）')],
  ['GET', '/api/settings/form-invoice/subjects', g(() => Q.formInvoiceSubjects())],
  actions.route('ops.formInvoice'),
  actions.route('settings.books.sync'), // POST /api/settings/books/sync
  ['GET', '/api/settings/rulelog', g(c => Q.ruleLog(q(c)))],
  ['GET', '/api/reimb/summary', g(c => Q.reimbSummary(q(c)))],
  actions.route('reimb.mark'), // POST /api/reimb/mark
  actions.route('ops.reimbStart'),
  actions.route('ops.reimbPrecheck'),
  actions.route('ops.reimbRunAll'),
  ['GET', '/api/reimb/run-all/:id', g(c => Q.reimbRunAllJob(p(c, 'id')))],
  ['GET', '/api/reimb/todo', g(() => Q.reimbTodo())],
  ['POST', '/api/reimb/todo/refresh', w('oa', '重抓 OA 待办（连 OA）')],
  actions.route('reimb.todoMark'), // POST /api/reimb/todo/mark
];

/** 3.0 自有接口（不在 2.1 清单内） */
const ROUTES_V3 = [
  ['GET', '/api/meta/books', g(c => c.cfg.books.books.map(b => ({ key: b.key, label: b.label, project: b.project, inScope: b.inScope })))],
  // 2026-12-07：总览改「今日简报」——把 16 个页面的待办聚合成一条行动队列。
  // 放 V3 而不是 ROUTES：2.1 无此接口，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  ['GET', '/api/v3/daily-brief', g(() => Q.dailyBrief())],
  // 2026-12-08：分录辅助核算的档案候选（人员/客商/班组/项目），只读本地 ncc_ref 缓存。
  // 放 V3 而不是 ROUTES：2.1 无此接口，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  ['GET', '/api/settings/aux-refs', g(c => Q.settingsAuxRefs(q(c)))],
  // 2026-12-11 科目启用/禁用（写 v3_subject_disabled）已于 2026-12-16 迁入 backend/actions，
  // 由下方 actions.routeEntriesV3() 同源生成（同时生成 localwrite#TABLE 行，单处定义）。
  // 2026-12-10 Q6：补辅助档案（现查 NCC 人员/客商/项目 → 回写本地 ncc_ref 缓存）。
  // 放 V3 而不是 ROUTES：2.1 无此接口，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  // 处理函数在 dispatch.js 专项分支（target 'ncc' 走不到 localwrite 的 'wb' 分流），要求 body.trigger==='ui'。
  actions.route('ops.auxFill'),
  // 2026-12-11 用户第 4 条：借款单「收款信息」子表补抓（71630/586910/50000 三单识别不到收款单位，
  // 草稿全落到职工借款）。移植 2.1 tools/fetch_loan_payee.js，默认干跑，body.apply:true 才落库。
  actions.route('settings.loanPayee'), // POST /api/settings/loan-payee
  ['GET', '/api/meta/yishui-status', g(c => c.cfg.rules.yishuiStatus.codes)],
  // 2026-12-03 P9：候选刷新任务状态（只读 data/candidate_refresh.json，返回 {transfer, reserve}）。
  // 放 V3 而不是 ROUTES：2.1 没有这条，ROUTES 必须保持与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  ['GET', '/api/transfer/refresh-status', g(() => Q.candidateRefreshStatus())],
  // P10 §2.1：我的沟通（我参与）接入。GET 只读快照；POST 起子进程抓取（dispatch 要求 trigger==='ui'）。
  ['GET', '/api/transfer/comm', g(() => Q.transferComm())],
  // P10 §2.3：单据聚合（流程单据 + 我的沟通，行级已按 §2.2 规则归类、已去重）。只读、不生成候选。
  ['GET', '/api/transfer/docs', g(c => Q.transferDocs(q(c)))],
  // 2026-12-06：待判单据行级处置（本地写，不碰 OA）。backend/localwrite/index.js#TABLE 早先已经
  // 登记了处理函数（transferDecision.decide），但路由表一直没登记路径——是真实的接线缺口，外部
  // 请求从未能到达它，前端按钮点了也只会落空（404）。本次把路径一并补上，函数本身未改。
  actions.route('transfer.docsDecide'), // POST /api/transfer/docs/decide
  // P10 §2.4：单据化批次——createBatch/batchDetail/batches 是纯本地写/读（target:'wb'，走
  // localwrite 分流）；run 要 spawn fill.js 真写 OA（target:'oa'，走 dispatch.js 专项分支，
  // 见该文件 transfer-docs-batch 注释）。
  actions.route('transfer.docsBatchCreate'), // POST /api/transfer/docs/batch
  actions.route('transfer.docsManualRows'), // POST /api/transfer/docs/manual-rows（手动明细行持久化）
  ['GET', '/api/transfer/docs/batch/:id', g(c => Q.transferDocBatchDetail(p(c, 'id')))],
  ['GET', '/api/transfer/docs/batches', g(() => Q.transferDocBatches())],
  actions.route('ops.transferDocsBatchRun'),
  actions.route('ops.transferDocsBatchVerify'),
  // 2026-12-06：单据化凭证生成（本地写 voucher_draft，不碰 NCC/OA；target:'wb' 走 localwrite 分流）
  ['GET', '/api/transfer/docs/vouchers', g(() => Q.transferDocVouchers())],
  actions.route('transfer.docsVoucherGenerate'), // POST /api/transfer/docs/voucher
  actions.route('ops.transferCommRefresh'),
  actions.route('ops.recalc'),
  // 2026-12-09 P1：同步收尾链（自动采集/算抵扣额/表单发票抓取）已转为后台任务，
  // 本接口只读 job_run（job_key='post_sync'）看进度。不传 jobId 返回最近一次。
  ['GET', '/api/v3/post-sync/status', g(c => require('../localwrite/post_sync').status(q(c)), null, '同步收尾链后台任务进度（只读 job_run）')],
  // 2026-12-11：定时任务失败/带告警的提醒（读 app/data/job_alerts.json，不查库、不联网、不写）
  ['GET', '/api/v3/job-alerts', g(c => {
    const hours = Number(q(c).hours) || 24;
    return { hours, items: require('../worker/alerts').recent(hours) };
  }, null, '定时任务提醒（scheduler 失败/告警时落盘的 JSON）')],
  // 2026-12-05：委托付款（资金计划 → OA 草稿）。实际处理在 api/dispatch.js 的专项分支
  // （GET 读本地 v3_entrust_* 表；POST 需 body.trigger==='ui' 才接管，否则落回 writeDenied，
  // 保证 write403 通用测试循环不会触发真实抓取/真实 OA 写）。
  actions.route('ops.entrustPlanDocs'),
  actions.route('ops.entrustPlanRows'),
  actions.route('ops.entrustPlanSource'),
  // 2026-12-08：材料采购表单内发票附件抓取（表单「发票附件」上传控件 → 下载 → 易税 OCR → 建票挂单）。
  // target 标 'wb' 是为了落进 dispatch 的本地写分流（它只接 target==='wb' 的 POST）；
  // 实际处理在 localwrite/oa_attach_grab.js（起 CDP 读 OA 页面，不是外部写网关的动作）。
  actions.route('oa.grabTicket'), // POST /api/oa/docs/:oaId/grab-ticket
  // 2026-12-14：人工结单「无需处理」——只写 manual_decision(manual_no_action) + 审计，可撤销；
  // 不改需票判定、不动金额/票/凭证（localwrite/oa_decisions.js#closeNoAction）。
  actions.route('oa.noAction'), // POST /api/oa/docs/:oaId/no-action
  actions.route('oa.grabTickets'), // POST /api/oa/grab-tickets
  actions.route('ops.entrustBatchDetail'),
  actions.route('ops.entrustPlanRefresh'),
  actions.route('ops.entrustBatchCreate'),
  actions.route('ops.entrustBatchRun'),
  actions.route('ops.entrustBatchVerify'),
  actions.route('ops.entrustHistRefresh'),
  // 2026-12-08：算抵扣额提前到同步之后（用户口径：不再等生成凭证预检）。
  // 日常由 syncDaily.daily 尾部自动跑；这条是手动补跑入口（body.apply=true 才真提交易税）。
  actions.route('invoices.deductionRun'), // POST /api/v3/invoices/deduction-run
  actions.route('invoices.collectRun'), // POST /api/v3/invoices/collect-run
  // 2026-12-09 税金板块（预缴完税证明上传/预演/生成草稿/修正明细/作废）+ 科目启用/禁用：
  // 2026-12-16 起迁入 backend/actions 声明式动作表——同一份定义同时生成本处路由行与
  // localwrite/index.js#TABLE 处理函数行，不再两处手抄。
  actions.route('settings.subjects.disabled'), // POST /api/settings/subjects/disabled
  actions.route('tax.prepay.upload'), // POST /api/tax/prepay/upload
  actions.route('tax.prepay.plan'), // POST /api/tax/prepay/plan
  actions.route('tax.prepay.generate'), // POST /api/tax/prepay/generate
  actions.route('tax.prepay.updateRows'), // PUT /api/tax/prepay/:id/rows
  actions.route('tax.prepay.void'), // POST /api/tax/prepay/:id/void
  // 2026-12-10：移交批次逐票明细（前端「发票中心 → 移交批次」点批次行时按需拉）。
  // 放 V3 而不是 ROUTES：2.1 只有批次汇总接口（/api/invoices/handover/batches），
  // 没有明细接口，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  ['GET', '/api/invoices/handover/batches/:batchNo', g(c => Q.invoicesHandoverBatchDetail(p(c, 'batchNo'), q(c)))],
  // 2026-12-14（用户第 1 条）：「从 NCC 重拉分录」（原「重拉本月」，2027-01-02 范围化）——
  // 按月份区间（可跨年）或全量，把本地凭证逐张从 NCC 重取分录并覆盖本地
  // （复用 p7/refresh_lines.js#doRefresh：PK 一致性 + 借贷平衡校验 + 审计日志）。
  // 放 V3 而不是 ROUTES：2.1 无此接口，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  ['POST', '/api/v3/vouchers/refresh-period', w('ncc', '从 NCC 重拉分录：按月份区间/全量把本地凭证逐张从 NCC 重取并覆盖本地分录')],
  // 2027-01-02：全量重拉的实时进度（进程内单例）——后台跑千张级时前端横幅轮询它展示「第 X/N 张 · 当前凭证」
  ['GET', '/api/v3/vouchers/refresh-period/status', g(() => require('../p7/refresh_lines').refreshPeriodStatus(), null, '从 NCC 重拉分录的后台进度（只读）')],
  // 2026-12-15：批量重新回写（凭证页勾选多张凭证，逐张走 p7/rewrite.js 同一套五步：退验收→取消提交→补算抵扣→重提→复验收，
  // 单张约 20 秒；放 V3 而不是 ROUTES：2.1 无此接口，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  ['POST', '/api/v3/vouchers/rewrite-batch', w('yishui', '批量重新回写易税（逐张五步，带补偿）')],
  // 2026-12-16 收口⑥：数据源健康度（只读 fetch_run + NCC 会话文件年龄，不联网不抓取）。
  // 第一条走声明式 actions 的 kind:'read' 动作（backend/actions/health.js），handler 即只读查询函数。
  actions.route('sources.health'), // GET /api/v3/sources/health
  // 2026-12-17：一致性质检明细 + 一键修复（tools/consistency_check.js / repair_drift.js）。
  // 放 V3：2.1 无这两条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  actions.route('consistency.check'), // GET /api/v3/consistency
  actions.route('consistency.repair'), // POST /api/v3/consistency/repair
  // 2026-12-18：OA 流程板块「收款」页签——按当前账簿收款金额发起「公司内部资金转帐审批表」（只暂存 OA 草稿箱）。
  // 放 V3：2.1 无这三条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  // 发起那条是 kind:'ops'（target 'oa'），gate 要求 body.trigger==='ui'，否则落 writeDenied 403。
  actions.route('oa.receiptContext'), // GET /api/v3/oa-receipt/context
  actions.route('oa.receiptList'), // GET /api/v3/oa-receipt/list
  actions.route('oa.receiptApply'), // POST /api/v3/oa-receipt/apply
  // 2026-12-20 阶段 0（A1/A3）：环境就绪后立即重试定时任务、悬挂写入清单与一键回读。
  actions.route('gateway.dangling'), // GET /api/v3/gateway/dangling
  actions.route('ops.jobRetry'), // POST /api/jobs/:jobKey/retry
  actions.route('ops.gatewayDanglingReadback'), // POST /api/v3/gateway/dangling/:id/readback
  // 2026-12-20 阶段 1：NCC 序时账摘要 + 刷新（落 v3_ncc_seq_line）。
  actions.route('ncc.seqSummary'), // GET /api/v3/ncc-seq/summary
  actions.route('ncc.seqLines'), // GET /api/v3/ncc-seq/lines（§3.8 序时账查询）
  actions.route('ncc.seqReconcile'), // GET /api/v3/ncc-seq/reconcile（勾稽）
  actions.route('ncc.seqRefresh'), // POST /api/settings/ncc-seq/refresh
  // 2026-12-20 阶段 3：项目档案（项目维护 / 合同档案）——只读两条 + 本地写四条。
  actions.route('project.profileGet'), // GET /api/v3/project-profile
  actions.route('project.profileSave'), // PUT /api/v3/project-profile
  actions.route('project.profileHistory'), // GET /api/v3/project-profile/history
  actions.route('project.profileHistoryOne'), // GET /api/v3/project-profile/history/:version
  actions.route('project.profileRestore'), // POST /api/v3/project-profile/restore
  actions.route('project.profileCopy'), // POST /api/v3/project-profile/copy
  actions.route('project.profileSafetyFill'), // POST /api/v3/project-profile/safety-fill
  // 2026-12-20 阶段 4：单项目驾驶舱（7 指标 + 构成）。
  actions.route('board.project'), // GET /api/v3/board/project
  actions.route('board.compose'), // GET /api/v3/board/compose
  // 2026-12-20 阶段 5：口径说明（只读 config/rules/calibers.json；列表 / 离线 Markdown / 单条）。
  actions.route('meta.calibers'), // GET /api/meta/calibers
  actions.route('meta.calibersMd'), // GET /api/meta/calibers.md
  actions.route('meta.caliber'), // GET /api/meta/calibers/:id
  // 2026-12-20 阶段 6：错误提示「怎么处理」（只读 config/fix-hints.json）。
  actions.route('meta.fixHints'), // GET /api/meta/fix-hints
  actions.route('meta.fixHint'), // GET /api/meta/fix-hints/:code

  // 2026-12-20 阶段 7：新建账套（发现/校验/保存/热重载）
  actions.route('settings.books.discover'), // POST /api/settings/books/discover
  actions.route('settings.books.verify'), // POST /api/settings/books/verify
  actions.route('settings.books.save'), // POST /api/settings/books
  actions.route('settings.books.reload'), // POST /api/settings/books/reload
  // 2026-12-21 B1/B2：购买方税号批量补全 + 免流程规则表（建议/批量声明/按规则撤销）
  actions.route('invoices.buyerTaxFill'), // POST /api/invoices/buyer-tax/fill
  actions.route('vouchers.oaExemptSuggestions'), // GET /api/v3/vouchers/exempt-suggestions
  actions.route('vouchers.oaExemptBatch'), // POST /api/vouchers/oa-exempt/batch
  actions.route('vouchers.oaExemptRuleUndo'), // POST /api/vouchers/oa-exempt/rule-undo
  // 2026-12-21 第四拨 B3/B5/C3：操作记录（按批）+ 模板改进榜（只读）
  actions.route('opsLog.recent'), // GET /api/v3/operation-log
  actions.route('opsLog.draftImprovement'), // GET /api/v3/drafts/improvement
  // 2026-12-22 月结办理（松岭先跑通）：视图 + 本地写 + 外部刷新/转账（trigger:ui）
  actions.route('closing.flow'), // GET /api/closing/flow
  actions.route('closing.flowGenerate'), // POST /api/closing/flow/generate
  actions.route('closing.flowCancel'), // POST /api/closing/flow/cancel
  actions.route('closing.flowRefresh'), // POST /api/closing/flow/refresh
  actions.route('closing.flowTransfer'), // POST /api/closing/flow/transfer
  actions.route('closing.flowComplete'), // POST /api/closing/flow/complete
  actions.route('closing.flowUnlock'), // POST /api/closing/flow/unlock
  // 2026-12-23：人工核实统一入口（诊断只读 + 多情形裁定），原 verify-amount / exception-resolve 保留兼容。
  // 放 V3：2.1 无这两条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  actions.route('oa.verifyContext'), // GET /api/oa/docs/:oaId/verify-context
  actions.route('oa.manualDecide'), // POST /api/oa/docs/:oaId/manual-decide
  // 2026-12-23：OA 流程板块「借款」页签——按当前账簿借款金额发起「借款凭单（易税）」（只暂存 OA 草稿箱）。
  // 放 V3：2.1 无这三条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  // 发起那条是 kind:'ops'（target 'oa'），gate 要求 body.trigger==='ui'，否则落 writeDenied 403。
  actions.route('oa.loanContext'), // GET /api/v3/oa-loan/context
  actions.route('oa.loanList'), // GET /api/v3/oa-loan/list
  actions.route('oa.loanApply'), // POST /api/v3/oa-loan/apply
  // 2026-12-25：审批视图打印（凭证附件用）——OA 流程「单据」列表「打印视图」列导出审批后视图 PDF（无头 Chrome，只读）。
  actions.route('oa.printView'), // POST /api/oa/docs/:oaId/print-view
  actions.route('oa.interestPrint'), // POST /api/v3/oa-interest/docs/:id/print-view
  // 2026-12-27：草稿人工切换口径（转账增减资金/材料结算样式/借款贷方/甲方代付；只改分录不改金额）
  actions.route('vouchers.switchDraft'), // POST /api/vouchers/drafts/:id/switch
  // 2026-12-28：项目计息生成凭证草稿（参考松岭 9期48号凭证；只写本地 voucher_draft，不写 NCC）
  actions.route('oa.interestVoucher'), // POST /api/v3/oa-interest/voucher
  // 2026-12-31：OA 流程板块「豁免」页签——未完结流程按 OA 单据编号抓详情写入工作台（第 5 个页签）。
  // 放 V3：2.1 无这三条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  actions.route('oa.waiverList'), // GET /api/v3/oa-waiver/list
  actions.route('oa.waiverAdd'), // POST /api/v3/oa-waiver/add
  actions.route('oa.waiverRevoke'), // POST /api/v3/oa-waiver/revoke
  // 2026-12-31：OA 流程板块「经办人甲」页签（单据/税金/收款/借款/豁免之后）——勾选经办人甲零星报销单 → 发票明细 ×1.5 → 发起开票申请表（只暂存 OA 草稿箱）。
  // 放 V3：2.1 无这三条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  actions.route('oa.operator_aContext'), // GET /api/v3/oa-operator_a/context
  actions.route('oa.operator_aPreview'), // POST /api/v3/oa-operator_a/preview
  actions.route('oa.operator_aApply'), // POST /api/v3/oa-operator_a/apply
  actions.route('oa.operator_aIssued'), // GET /api/v3/oa-operator_a/issued
  actions.route('oa.operator_aIssuedRefresh'), // POST /api/v3/oa-operator_a/issued-refresh
  // 2026-12-31 晚：OA 流程板块「备用金补足」页签（经办人甲之后，第 7 个页签）——勾选待补凭证 → 预览 → 发起备用金补足表（只暂存 OA 草稿箱）。
  // 放 V3：2.1 无这几条，ROUTES 必须与 2.1 逐条同序（tests/api/auth.test.js 守着）。
  actions.route('oa.reserveContext'), // GET /api/v3/oa-reserve/context
  actions.route('oa.reservePreview'), // POST /api/v3/oa-reserve/preview
  actions.route('oa.reserveApply'), // POST /api/v3/oa-reserve/apply
  actions.route('oa.reserveList'), // GET /api/v3/oa-reserve/list
  actions.route('oa.reserveIssued'), // GET /api/v3/oa-reserve/issued
];

function compile(pth) {
  const keys = [];
  const re = new RegExp('^' + pth.replace(/\/:([A-Za-z0-9_]+)/g, (_m, k) => { keys.push(k); return '/([^/]+)'; }) + '$');
  return { re, keys };
}
const COMPILED = [...ROUTES.map(r => [...r, false]), ...ROUTES_V3.map(r => [...r, true])]
  .map(([method, path, spec, v3]) => ({ method, path, spec, v3, ...compile(path) }));

function match(method, pathname) {
  for (const r of COMPILED) {
    if (r.method !== method) continue;
    const m = pathname.match(r.re);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    return { route: r, params };
  }
  return null;
}
function allowed(pathname) { return [...new Set(COMPILED.filter(r => r.re.test(pathname)).map(r => r.method))]; }

module.exports = { ROUTES, ROUTES_V3, COMPILED, match, allowed };
