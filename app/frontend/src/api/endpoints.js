// 接口清单：URL 与 2.1 路由表一致（P3 约定同 URL、同响应结构）。
//   读接口直接调用；写接口只登记描述，统一经 performWrite。
import { get, request, ApiError, authHeaders, queryString } from './http.js';
import { shouldSendWrite } from '../lib/guard.js';
import { downloadBlob } from '../lib/xls.js';

const e = encodeURIComponent;
/** 公共筛选：项目/账簁 + 期间（2.1 各模块分别读 project / book / period） */
export const scopeQuery = (ctx = {}, extra = {}) => ({ project: ctx.book || null, book: ctx.book || null, period: ctx.period || null, ...extra });

export const api = {
  meta: {
    health: () => request('/api/health', { raw: true }),
    labels: () => get('/api/meta/labels'),
    projects: () => get('/api/meta/projects'),
    books: () => get('/api/meta/books'),
    endpoints: () => get('/api/meta/endpoints'),
    // 2026-12-20 阶段 5：口径说明（列表搜索 / 单条；离线导出走 downloadFile('/api/meta/calibers.md')）
    calibers: q => get('/api/meta/calibers', q || {}),
    caliber: id => get(`/api/meta/calibers/${e(id)}`),
    // 2026-12-20 阶段 6：错误提示「怎么处理」词典
    fixHints: () => get('/api/meta/fix-hints'),
    fixHint: code => get(`/api/meta/fix-hints/${e(code)}`),
  },
  v3: {
    todoBoard: ctx => get('/api/v3/todo-board', scopeQuery(ctx)),
    // 2026-12-07：今日简报——总览改版的数据源，替代三栏待办成为默认视图
    dailyBrief: () => get('/api/v3/daily-brief'),
    reasons: ctx => get('/api/v3/reasons', scopeQuery(ctx)),
    // 2026-12-07：异常中心卡片按异常类型取记录清单（exKey），不传则沿用原因键口径
    reasonItems: (ctx, key, exKey) => get(`/api/v3/reasons/${e(key)}/items`, scopeQuery(ctx, exKey ? { exception: exKey } : null)),
    items: (ctx, q) => get('/api/v3/items', scopeQuery(ctx, q)),
    chain: id => get(`/api/v3/docs/${e(id)}/chain`),
    // 2026-12-25：单据详情「主要信息 + OA 表单」（按流程类型给重点字段；非账务类不显示凭证链）
    docForm: id => get(`/api/v3/docs/${e(id)}/form`),
    closingChecklist: ctx => get('/api/v3/closing-checklist', { period: (ctx && ctx.period) || null }),
    // 2026-12-22 月结检查（合并清单/矩阵/结转检查）：单项目按月网格 + 单元格真实明细
    closingGrid: ctx => get('/api/v3/closing-grid', { book: (ctx && ctx.book) || null }),
    closingGridCell: (book, period, step) => get('/api/v3/closing-grid/cell', { book: book || null, period: period || null, step: step || null }),
    fact: id => get(`/api/v3/facts/${e(id)}`),
    /** P4 修订：列表服务端分页（page/pageSize/keyword/sort/dir/f.<维度>） */
    list: (name, ctx, params) => get(`/api/v3/list/${e(name)}`, scopeQuery(ctx, params)),
    periods: ctx => get('/api/v3/periods', { book: (ctx && ctx.book) || null }),
    /** P5：外部写网关演练（只读 GET；不落库、不发送） */
    gatewayPreview: (key, ids) => get('/api/v3/gateway/preview', { key, ids: (ids || []).join(',') }),
    gatewayReadback: (key, ids) => get('/api/v3/gateway/readback-preview', { key, ids: (ids || []).join(',') }),
    gatewayActions: () => get('/api/v3/gateway/actions'),
    gatewayOutbox: q => get('/api/v3/gateway/outbox', q || {}),
    /** 2026-12-02：真正提交，经 P5 网关 outbox/状态机/回读校验（不是直接打 2.1 原 URL） */
    gatewaySubmit: (key, ids) => request('/api/v3/gateway/submit', { method: 'POST', body: { key, ids: ids || [] } }),
    /** 2026-12-11：定时任务失败/告警提醒（scheduler 落盘的 JSON，侧栏红字用） */
    jobAlerts: hours => get('/api/v3/job-alerts', hours ? { hours } : {}),
    /** 2026-12-17：一致性质检明细（只读重算 vs 库内派生，全量漂移项）；修复走 consistencyRepair（apply:true 才写） */
    consistency: () => get('/api/v3/consistency'),
    consistencyRepair: body => request('/api/v3/consistency/repair', { method: 'POST', body: body || {} }),
    /** 2026-12-20 阶段 0（A2/A3）：数据源三灯（含最近一次每日同步结论）+ 悬挂写入清单与一键回读 */
    sourcesHealth: () => get('/api/v3/sources/health'),
    gatewayDangling: () => get('/api/v3/gateway/dangling'),
    gatewayDanglingReadback: id => request(`/api/v3/gateway/dangling/${e(id)}/readback`, { method: 'POST', body: { trigger: 'ui' } }),
    /** 2026-12-21 第四拨：操作记录（按批）+ 重复操作提示 / 模板改进榜（只读） */
    operationLog: q => get('/api/v3/operation-log', q || {}),
    draftImprovement: q => get('/api/v3/drafts/improvement', q || {}),
  },
  workbench: {
    summary: ctx => get('/api/workbench/summary', scopeQuery(ctx)),
    todos: (ctx, q) => get('/api/workbench/todos', scopeQuery(ctx, q)),
    closed: (ctx, q) => get('/api/workbench/closed', scopeQuery(ctx, q)),
    exceptions: (ctx, q) => get('/api/workbench/exceptions', scopeQuery(ctx, q)),
    doc: id => get(`/api/workbench/docs/${e(id)}`),
  },
  finance: { board: ctx => get('/api/finance/board', scopeQuery(ctx)) },
  compare: {
    overview: ctx => get('/api/compare/overview', scopeQuery(ctx)),
    drill: (ctx, code) => get('/api/compare/drill', scopeQuery(ctx, { code })),
  },
  closing: {
    board: ctx => get('/api/closing/board', scopeQuery(ctx)),
    matrix: ctx => get('/api/closing/matrix', scopeQuery(ctx)),
    preflight: ctx => get('/api/closing/exec/preflight', scopeQuery(ctx)),
    plan: ctx => get('/api/closing/exec/plan', scopeQuery(ctx)),
    snapshot: ctx => get('/api/closing/exec/snapshot', scopeQuery(ctx)),
    runs: ctx => get('/api/closing/exec/runs', scopeQuery(ctx)),
    run: id => get(`/api/closing/exec/runs/${e(id)}`),
    // 2026-12-22 月结办理：GET 视图 + 本地写（generate/cancel/complete/unlock）+ 外部动作（refresh/transfer 带 trigger:'ui'）
    flow: (book, period) => get('/api/closing/flow', { book: book || null, period: period || null }),
    flowGenerate: body => request('/api/closing/flow/generate', { method: 'POST', body: body || {} }),
    flowCancel: body => request('/api/closing/flow/cancel', { method: 'POST', body: body || {} }),
    flowRefresh: body => request('/api/closing/flow/refresh', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    flowTransfer: body => request('/api/closing/flow/transfer', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    flowComplete: body => request('/api/closing/flow/complete', { method: 'POST', body: body || {} }),
    flowUnlock: body => request('/api/closing/flow/unlock', { method: 'POST', body: body || {} }),
  },
  // 2026-12-20 阶段 4：单项目驾驶舱（7 指标 + 构成）
  cockpit: {
    project: (book, asOf) => get('/api/v3/board/project', { book: book || null, asOf: asOf || null }),
    compose: params => get('/api/v3/board/compose', params || {}),
  },
  // 2026-12-20 阶段 3：项目档案（项目维护 / 合同档案）
  project: {
    get: book => get('/api/v3/project-profile', { book: book || null }),
    save: body => request('/api/v3/project-profile', { method: 'PUT', body: body || {} }),
    history: book => get('/api/v3/project-profile/history', { book: book || null }),
    restore: body => request('/api/v3/project-profile/restore', { method: 'POST', body: body || {} }),
    copy: body => request('/api/v3/project-profile/copy', { method: 'POST', body: body || {} }),
    safetyFill: body => request('/api/v3/project-profile/safety-fill', { method: 'POST', body: body || {} }),
  },
  // 2026-12-20 阶段 2：NCC 序时账（查询页 + 摘要/勾稽 + 手动刷新）
  seq: {
    summary: book => get('/api/v3/ncc-seq/summary', { book: book || null }),
    lines: params => get('/api/v3/ncc-seq/lines', params || {}),
    reconcile: book => get('/api/v3/ncc-seq/reconcile', { book: book || null }),
    refresh: body => request('/api/settings/ncc-seq/refresh', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
  },
  // 2026-12-18：OA 流程「收款」页签——按当前项目收款金额发起「公司内部资金转帐审批表」（只暂存 OA 草稿箱）。
  //   读两条只读本地库/规则；apply 带 trigger:'ui'（后端 ops 闸门只认页面发起，防测试循环误触真实 OA 写）。
  receipt: {
    context: book => get('/api/v3/oa-receipt/context', { book: book || null }),
    list: book => get('/api/v3/oa-receipt/list', { book: book || null }),
    apply: body => request('/api/v3/oa-receipt/apply', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
  },
  // 2026-12-23：OA 流程「借款」页签——按当前项目借款金额发起「借款凭单（易税）」（只暂存 OA 草稿箱）。
  //   读两条只读本地库/规则；apply 带 trigger:'ui'（后端 ops 闸门只认页面发起，防测试循环误触真实 OA 写）。
  loan: {
    context: book => get('/api/v3/oa-loan/context', { book: book || null }),
    list: book => get('/api/v3/oa-loan/list', { book: book || null }),
    apply: body => request('/api/v3/oa-loan/apply', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
  },
  // 2026-12-31：OA 流程「豁免」页签——未完结流程按 OA 单据编号抓详情写入工作台（按正常单据处理）。
  //   list 只读；add / revoke 为本地写（默认干跑，apply:true 才落库；revoke 只在无下游时允许）。
  waiver: {
    list: book => get('/api/v3/oa-waiver/list', { book: book || null }),
    add: body => request('/api/v3/oa-waiver/add', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    revoke: body => request('/api/v3/oa-waiver/revoke', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
  },
  // 2026-12-31：经办人甲页签（勾选经办人甲零星报销单 → 发票明细 ×1.5 倒推单价 → 发起开票申请表，只暂存 OA 草稿箱）
  operator_a: {
    context: book => get('/api/v3/oa-operator_a/context', { book: book || null }),
    preview: body => request('/api/v3/oa-operator_a/preview', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    apply: body => request('/api/v3/oa-operator_a/apply', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    issued: book => get('/api/v3/oa-operator_a/issued', { book: book || null }),
    issuedRefresh: body => request('/api/v3/oa-operator_a/issued-refresh', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
  },
  // 2026-12-31 晚：OA 流程「备用金补足」页签（与经办人甲同构：勾选待补凭证 → 预览 → 发起备用金补足表，只暂存 OA 草稿箱）
  oaReserve: {
    context: book => get('/api/v3/oa-reserve/context', { book: book || null }),
    preview: body => request('/api/v3/oa-reserve/preview', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    apply: body => request('/api/v3/oa-reserve/apply', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    issued: book => get('/api/v3/oa-reserve/issued', { book: book || null }),
    list: book => get('/api/v3/oa-reserve/list', { book: book || null }),
  },
  // 2026-12-05：委托付款（资金计划 → NC-普通委托付款申请 OA 草稿）
  //   POST 三个动作都带 trigger:'ui'：后端 dispatch 只在看到该标记时接管，避免测试循环误触发真实抓取/写 OA。
  entrust: {
    docs: q => get('/api/v3/entrust-plan/docs', q || {}),
    histRefresh: body => request('/api/v3/entrust-hist/refresh', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    verify: id => request(`/api/v3/entrust-pay/batch/${e(id)}/verify`, { method: 'POST', body: { trigger: 'ui' } }),
    rows: q => get('/api/v3/entrust-plan/rows', q || {}),
    source: planFdId => get('/api/v3/entrust-plan/source', { planFdId }),
    batch: id => get(`/api/v3/entrust-pay/batch/${e(id)}`),
    refresh: body => request('/api/v3/entrust-plan/refresh', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    createBatch: body => request('/api/v3/entrust-pay/batch', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
    run: id => request(`/api/v3/entrust-pay/batch/${e(id)}/run`, { method: 'POST', body: { trigger: 'ui' } }),
  },
  transfer: {
    candidates: ctx => get('/api/transfer/candidates', scopeQuery(ctx)),
    batches: ctx => get('/api/transfer/batches', scopeQuery(ctx)),
    batch: id => get(`/api/transfer/batch/${e(id)}`),
    source: id => get('/api/transfer/source', { id }),
    // 2026-12-03 P9：候选刷新的后台任务状态（只读，返回 {transfer, reserve}）
    refreshStatus: () => get('/api/transfer/refresh-status'),
    // 2026-12-04 P10 §2.1：我的沟通（我参与）快照，原样返回、未分类
    comm: () => get('/api/transfer/comm'),
    // 2026-12-06 P10 §2.3 第二层：单据聚合（含 books/pending/excluded），待判单据列表的数据源
    // 2027-01-02：可带 { view:'unposted'|'open'|'all' }（工资社保在 OA 流程页签内参与范围筛选）
    docs: (q) => get('/api/transfer/docs', q || {}),
    // 2027-01-02 A：待处理单据队列的行级处置（与 transfer.docs.decide 同一接口，批量 items 形状）
    docDecide: body => request('/api/transfer/docs/decide', { method: 'POST', body: { apply: true, ...(body || {}) } }),
    // 2026-12-06 P10 §2.4：单据化批次——createBatch/batchDetail/batches 本地写/读（target:'wb'）；
    // run 要 spawn fill.js 真写 OA（target:'oa'，dispatch 专项分支要 trigger:'ui'）。
    docBatchCreate: body => request('/api/transfer/docs/batch', { method: 'POST', body: { apply: true, ...(body || {}) } }),
    // 2027-01-02：手动明细行按单据整表保存（写 data/oa/transfer_manual_rows.json，刷新网页不丢）
    docManualRows: body => request('/api/transfer/docs/manual-rows', { method: 'POST', body: body || {} }),
    docBatchRun: id => request(`/api/transfer/docs/batch/${e(id)}/run`, { method: 'POST', body: { trigger: 'ui' } }),
    docBatchDetail: id => get(`/api/transfer/docs/batch/${e(id)}`),
    // 2026-12-07 P3：核对批次明细是否真在 OA 草稿箱（只读 OA + 写本地核对结果）。
    // trigger:'ui' 是后端接管的闸门（缺它一律 403，防测试循环真连 CDP）。
    docBatchVerify: id => request(`/api/transfer/docs/batch/${e(id)}/verify`, { method: 'POST', body: { trigger: 'ui' } }),
    docBatches: () => get('/api/transfer/docs/batches'),
    // 2026-12-06：单据化凭证生成——复用 transferVoucherService 的 classify/buildLines 纯函数，
    // 只写 voucher_draft（不碰 NCC/OA）。vouchers() 只读查重，voucherGenerate 真正落库。
    vouchers: () => get('/api/transfer/docs/vouchers'),
    voucherGenerate: body => request('/api/transfer/docs/voucher', { method: 'POST', body: { apply: true, ...(body || {}) } }),
    voucherPreview: body => request('/api/transfer/docs/voucher', { method: 'POST', body: { ...(body || {}), apply: false } }),
  },
  reserve: {
    candidates: ctx => get('/api/reserve/candidates', scopeQuery(ctx)),
    batches: ctx => get('/api/reserve/batches', scopeQuery(ctx)),
    batch: id => get(`/api/reserve/batch/${e(id)}`),
    issued: ctx => get('/api/reserve/issued', scopeQuery(ctx)),
    // 2026-12-31 晚：备用金补足页签的「忽略 / 标记已补 / 恢复」沿用 2026-12-02 的本地写接口（写 v3_reserve_override，查询层已合并）
    override: body => request('/api/reserve/override', { method: 'POST', body: body || {} }),
  },
  pending: { pool: ctx => get('/api/pending/pool', scopeQuery(ctx)) },
  oa: {
    docs: (ctx, q) => get('/api/oa/docs', scopeQuery(ctx, q)),
    doc: id => get(`/api/oa/docs/${e(id)}`),
    timeline: id => get(`/api/oa/docs/${e(id)}/timeline`),
    formInvoicePlan: id => get(`/api/oa/docs/${e(id)}/form-invoice-plan`),
    // 2026-12-23：人工核实诊断上下文（只读）：单据金额/发票/凭证/差额/未过校验/未决异常/共票组 + 可用裁定与影响预览
    verifyContext: id => get(`/api/oa/docs/${e(id)}/verify-context`),
  },
  invoices: {
    list: (ctx, q) => get('/api/invoices', scopeQuery(ctx, q)),
    uncertified: ctx => get('/api/invoices/uncertified', scopeQuery(ctx)),
    handoverBatches: ctx => get('/api/invoices/handover/batches', scopeQuery(ctx)),
    // 2026-12-10：移交批次明细（点开批次行时按需拉，不预取）
    handoverBatchDetail: (batchNo, ctx) => get(`/api/invoices/handover/batches/${e(batchNo)}`, scopeQuery(ctx)),
    acceptPending: ctx => get('/api/invoices/accept/pending', scopeQuery(ctx)),
    poolPending: ctx => get('/api/invoices/pool/pending', scopeQuery(ctx)),
    deductionPending: ctx => get('/api/invoices/deduction/pending', scopeQuery(ctx)),
    detail: id => get(`/api/invoices/${e(id)}`),
    // B1（2026-12-21）：按购买方名称分组的税号批量补全（只补空缺，写本地库）；预览不写库
    buyerTaxFill: () => request('/api/invoices/buyer-tax/fill', { method: 'POST', body: { apply: true, operator: 'web' } }),
    buyerTaxPreview: () => request('/api/invoices/buyer-tax/fill', { method: 'POST', body: { apply: false } }),
  },
  vouchers: {
    list: (ctx, q) => get('/api/vouchers', scopeQuery(ctx, q)),
    pending: (ctx, q) => get('/api/vouchers/pending', scopeQuery(ctx, q)),
    drafts: (ctx, q) => get('/api/vouchers/drafts', scopeQuery(ctx, q)),
    // 2026-12-08：按单据反查草稿（单据详情抽屉用）。不带 period —— 草稿期间可能不等于当前模块期间，
    //   带 period 会把跨期草稿过滤掉（合并草稿尤其常见）。合并草稿的从单由后端 json_each(oa_ids) 找回。
    draftsOfDoc: oaId => get('/api/vouchers/drafts', { oaId, pageSize: 0 }),
    draft: id => get(`/api/vouchers/drafts/${e(id)}`),
    binds: (ctx, q) => get('/api/vouchers/binds', scopeQuery(ctx, q)),
    periods: ctx => get('/api/vouchers/periods', scopeQuery(ctx)),
    chainSummary: ctx => get('/api/vouchers/chain-summary', scopeQuery(ctx)),
    detail: id => get(`/api/vouchers/${e(id)}`),
    docs: id => get(`/api/vouchers/${e(id)}/docs`),
    linkCandidates: (id, q) => get(`/api/vouchers/${e(id)}/link-candidates`, q || {}),
    formInvoicePlan: id => get(`/api/vouchers/${e(id)}/form-invoice-plan`),
    // B2（2026-12-21）：免流程规则命中建议（只读）
    exemptSuggestions: ctx => get('/api/v3/vouchers/exempt-suggestions', { book: (ctx && ctx.book) || null, period: (ctx && ctx.period) || null }),
  },
  closure: {
    matrix: ctx => get('/api/closure/matrix', scopeQuery(ctx)),
    one: oaId => get(`/api/closure/${e(oaId)}`),
  },
  sync: {
    runs: ctx => get('/api/sync/runs', scopeQuery(ctx)),
    precheck: ctx => get('/api/sync/precheck', scopeQuery(ctx)),
    jobs: () => get('/api/jobs'),
    /**
     * 2026-12-03 P8：每日同步（3.0 独立实现 backend/localwrite/syncDaily.js）。
     * 不属 GATEWAY_KEYS（不是网关的外部写动作），但也不便走 performWrite——performWrite 的调用方
     * 被 tests/frontend/static.test.js 限定为 pages/_page.js 的确认流程，而「立即同步」在外壳上。
     * 这里保留同一条安全前提：调用方必须先过 shouldSendWrite(writeInfo)。
     */
    daily: (body) => request('/api/sync/daily', { method: 'POST', body }),
    /**
     * 2026-12-21：页签右键「刷新」= 轻量增量抓取（只翻 OA 每类列表第 1 页 + 合并进完整快照 + 状态重算），
     * 不代表「立即同步」的全量/早停路径；同样须先过 shouldSendWrite(writeInfo)。
     */
    oaRefresh: () => request('/api/sync/daily', { method: 'POST', body: { apply: true, sources: ['oa'], incremental: true, trigger: 'ui' } }),
    /** 2026-12-20 阶段 0（A1）：环境就绪后立即重试某个定时任务（起子进程跑一次，结果写回任务记录） */
    retryJob: (jobKey) => request(`/api/jobs/${e(jobKey)}/retry`, { method: 'POST', body: { trigger: 'ui' } }),
  },
  settings: {
    rules: () => get('/api/settings/rules'),
    config: () => get('/api/settings/config'),
    health: () => get('/api/settings/health'),
    backups: () => get('/api/settings/backups'),
    books: () => get('/api/settings/books'),
    subjects: ctx => get('/api/settings/subjects', scopeQuery(ctx)),
    // 2026-12-08：分录辅助核算档案候选（kind: person/customer/team/project），只读本地缓存
    auxRefs: kind => get('/api/settings/aux-refs', { kind }),
    nccSession: () => get('/api/settings/ncc-session'),
    auxHealth: ctx => get('/api/settings/aux-health', scopeQuery(ctx)),
    formInvoiceProjects: () => get('/api/settings/form-invoice/projects'),
    formInvoiceSubjects: ctx => get('/api/settings/form-invoice/subjects', scopeQuery(ctx)),
    ruleLog: () => get('/api/settings/rulelog'),
    /**
     * 2026-12-11：科目启用/禁用（停用清单全量提交）。本地写，不走外部网关；
     * 与 Sync 的 daily 同理——调用方必须先过 shouldSendWrite(writeInfo)，只读期不发。
     */
    setSubjectsDisabled: body => request('/api/settings/subjects/disabled', { method: 'POST', body }),
    // 2026-12-20 阶段 7：新建账套（三源发现 / 校验草稿 / 保存（默认预演）/ 热重载）
    booksDiscover: body => request('/api/settings/books/discover', { method: 'POST', body }),
    booksVerify: body => request('/api/settings/books/verify', { method: 'POST', body }),
    booksSave: body => request('/api/settings/books', { method: 'POST', body }),
    booksReload: () => request('/api/settings/books/reload', { method: 'POST', body: {} }),
  },
  reimb: {
    summary: ctx => get('/api/reimb/summary', scopeQuery(ctx)),
    todo: ctx => get('/api/reimb/todo', scopeQuery(ctx)),
    runAllJob: id => get(`/api/reimb/run-all/${e(id)}`),
    // 2026-12-07 P5：预检探 9222 + 脚本齐不齐（只读，但后端要求 trigger:'ui' 才接管）
    precheck: body => request('/api/reimb/precheck', { method: 'POST', body: { trigger: 'ui', ...(body || {}) } }),
  },
};

const id = r => (r && (r.oaId ?? r.oa_id ?? r.id)) ?? '';
const vid = r => (r && (r.id ?? r.voucherId ?? r.pk_voucher)) ?? '';

/** 写动作登记（与 2.1 同 URL）。label 为按钮名；走网关的 key 不会用到 path（仅作兼容展示/兜底）。 */
export const WRITES = {
  'workbench.resolveException': { label: '标记已处理', method: 'POST', path: r => `/api/workbench/exceptions/${e(r.id)}/resolve` },
  'finance.refresh': { label: '刷新看板', method: 'POST', path: () => '/api/finance/refresh',
    note: '重新读取 NCC 的科目余额表并更新本工作台的余额数据（四本账簿、当前期间，每本约 1 秒）。哪本没读成功会逐本说明原因，不会悄悄跳过。' },
  'compare.refresh': { label: '重抓易税', method: 'POST', path: () => '/api/compare/refresh' },
  'compare.refreshBalance': { label: '重抓 NCC 余额', method: 'POST', path: () => '/api/compare/refresh-balance',
    note: '重新读取 NCC 科目余额表并更新本工作台（与「刷新看板」相同；只读 NCC，不改 NCC 数据）。' },
  'closing.setState': { label: '标记完成', method: 'POST', path: () => '/api/closing/state' },
  'closing.run': { label: '执行结转', method: 'POST', path: () => '/api/closing/exec/run' },
  // 2026-12-03 第 8 批：会起子进程回 OA 抓取（分钟级），提示语必须说清"后台跑、稍后看数据"
  'transfer.refresh': { label: '重新生成候选', method: 'POST', path: () => '/api/transfer/refresh',
    note: '分两步：① 到 OA 刷新已办清单（候选来自这份清单，不刷会拿旧数据）；② 按最新清单重算候选，缺少表单或工资单时才去补抓。约 2–6 分钟，需要 Chrome 已登录 OA。任务在后台运行，确认后过几分钟再回来看。' },
  'transfer.batch': { label: '生成转账批次', method: 'POST', path: () => '/api/transfer/batch',
    note: '只生成转账批次（保存在本工作台，不改 OA / NCC）。生成后要到「批次」页签点「执行写入 OA」，才会把草稿暂存到 OA 草稿箱（仍不提交）。' },
  'transfer.noFlow': { label: '标记无流程', method: 'POST', path: () => '/api/transfer/items/no-flow' },
  // 2026-12-04 P10 §2.1：抓「我的沟通→我参与」列表（只读 OA，只更新 3.0 快照，不做分类判定）
  'transfer.comm': { label: '抓取我的沟通', method: 'POST', path: () => '/api/transfer/comm-refresh',
    note: '到 OA 读取「我的沟通→我参与」列表，默认最近 1 个月。只更新本工作台保存的列表，不判定项目、不生成候选。约 10–40 秒，需要 Chrome 已登录 OA。' },
  // 2026-12-03 P9 §3：手工添加候选行（写 v3_transfer_manual）；只允许删 MANUAL| 开头的行
  'transfer.manual': { label: '手工添加行', method: 'POST', path: () => '/api/transfer/manual',
    note: '手工补一条系统没识别到的转账候选（只保存在本工作台，不写 OA）。加进来后和其他行一样可以勾选发起、标记已发起。' },
  'transfer.manualRemove': { label: '删除手工行', method: 'POST', path: () => '/api/transfer/manual/remove',
    note: '只删除手工添加的候选行和人工标记，不影响系统自动识别的行。' },
  // 2026-12-03 第 7 批：只落本地凭证草稿（不写 NCC、不碰 OA）；写入 NCC 仍在凭证页操作
  'transfer.voucher': { label: '生成转账凭证', method: 'POST', path: () => '/api/transfer/voucher',
    note: '只生成凭证草稿（保存在本工作台，不写 NCC、不改 OA）。社保三个分项按明细拆行，工资按「发工资」拆代扣；缺明细会直接拦截，不按比例估算。生成后请在凭证页核对分录，写入 NCC 仍在凭证页操作。' },
  'transfer.run': { label: '执行写入 OA', method: 'POST', path: r => `/api/transfer/batch/${e(id(r))}/run` },
  'reserve.refresh': { label: '重新计算候选', method: 'POST', path: () => '/api/reserve/refresh',
    note: '直接重算：备用金候选每次打开页面都会按凭证实时计算，不需要连 OA。勾选「同时回 OA 抓历史补足表」才会到 OA 补查（约 10 秒，需 Chrome 已登录 OA），用来排除已经补过的单据。' },
  'reserve.batch': { label: '生成补足批次', method: 'POST', path: () => '/api/reserve/batch',
    note: '只生成补足批次（保存在本工作台，不连 OA）。生成后要到「批次」页签点「执行写入 OA」，才会打开 OA 补足表填写（只填不提交，由你核对后再发起）。' },
  'reserve.run': { label: '执行写入 OA', method: 'POST', path: r => `/api/reserve/batch/${e(id(r))}/run` },
  // 2026-12-07 P2：作废批次（后端 localwrite/reserve.js#voidBatch 早已登记，前端原来 0 引用）
  'reserve.void': { label: '作废批次', method: 'POST', path: r => `/api/reserve/batch/${e(id(r))}/void`,
    note: '作废这一批：只是填表、还没在页面暂存就等于没发。作废后这些凭证会回到候选，可重新勾选。只改本工作台里的批次状态，不动 OA。' },
  'pending.judge': { label: '判定项目', method: 'POST', path: () => '/api/pending/judge' },
  'pending.ignore': { label: '忽略', method: 'POST', path: () => '/api/pending/ignore' },
  // 2026-12-07 P2：撤销判定（后端 localwrite/pending.js#restore 早已登记，前端原来 0 引用）
  'pending.restore': { label: '撤销判定', method: 'POST', path: () => '/api/pending/restore',
    note: '删除这张单的判定 / 忽略记录，让它回到「待判定」。只改本工作台，不动 OA 单据。' },
  'oa.setAmount': { label: '补录金额', method: 'POST', path: r => `/api/oa/docs/${e(id(r))}/amount` },
  'oa.needInvoice': { label: '改判是否需票', method: 'POST', path: r => `/api/oa/docs/${e(id(r))}/need-invoice` },
  // 2026-12-14：原来只叫「标记不适用」，用户看不出目的。它实际是「改需票判定」：把 needs_invoice_final 改成 0，
  //   等于告诉系统「这单按流程本来就不该有票」。想表达「这单我不管了」请用「无需处理」（oa.noAction）。
  'oa.markNotApplicable': { label: '无需发票（本就不该有票）', method: 'POST', path: r => `/api/oa/docs/${e(id(r))}/mark-not-applicable`,
    note: '把「是否需要发票」改为否：系统按「这类单本来就不该有票」处理，不再等票。如果只是想人工结单，请用「无需处理」。' },
  // 2026-12-14：人工结单（「无需处理」）——终极兜底出口。只写一条人工决策 + 审计，
  //   单据标「无需处理」不再出现在未闭环/异常里；不改需票判定、不动金额/发票/凭证任何数据，可撤销。
  'oa.noAction': { label: '人工结单（无需处理）', method: 'POST', path: r => `/api/oa/docs/${e(oaDocId(r))}/no-action`,
    note: '人工结单：这张单你已经自己处理完了，系统不再跟踪。只在本工作台留一条处理记录，不改金额 / 发票 / 凭证，撤销即可恢复。' },
  // 2026-12-03 第 6 批：异常处置出口（本地库写：manual_decision + 关异常 + 审计，不连外部系统）
  'oa.verifyAmount': { label: '人工核实金额', method: 'POST', path: r => `/api/oa/docs/${e(oaDocId(r))}/verify-amount`,
    note: '用于「借款申请额 ≠ 实际批准记账额」这类差异：确认凭证无误后，不再校验「三方金额一致」，单据不再挂异常。只保存处理记录，不改 NCC / OA。' },
  'oa.exceptionResolve': { label: '定性差额', method: 'POST', path: r => `/api/oa/docs/${e(oaDocId(r))}/exception-resolve`,
    note: '对票额差异下结论：差额不需要发票（按票面结单）/ 后续补票（先按现有票入账，剩余继续跟踪）/ 多出的票额结转下期 / 仅人工核实留痕 / 撤销。只在本工作台保存决定；撤销会把已关闭的票额异常重新打开。' },
  // 2026-12-23：人工核实统一入口（把「人工核实金额」与「定性差额」并成一个面板）：
  //   先看诊断（金额/发票/差额方向/未过校验/未决异常/共票组），再按诊断选裁定并看影响预览；
  //   旧的两个动作保留接口兼容，页面按钮已统一改为这一条。
  'oa.manualDecide': { label: '人工核实', method: 'POST', path: r => `/api/oa/docs/${e(oaDocId(r))}/manual-decide`,
    note: '按单据诊断结果选择处理方式：以凭证/批准额为准、差额无需发票、后续补票、多出票额结转下期、修正单据金额、仅留痕或撤销已有裁定。只在本工作台保存决定并留审计，不改 NCC / OA；每项选择都会先显示影响预览。' },
  'oa.yishuiAction': { label: '采集到易税', method: 'POST', path: r => `/api/oa/docs/${e(id(r))}/yishui-action` },
  'invoices.accept': { label: '易税验收', method: 'POST', path: () => '/api/invoices/accept' },
  'invoices.handover': { label: '移交税务会计', method: 'POST', path: () => '/api/invoices/handover' },
  // 2026-12-07 P4：撤销上交。2.1 与"移交"共用同一个接口，靠 action:'undo' 区分（见 BODY_OF）。
  'invoices.undoHandover': { label: '撤销上交', method: 'POST', path: () => '/api/invoices/handover',
    note: '删除这些发票的移交记录，把票退回「未移交」。只改本工作台的记录，不动易税。' },
  // 2026-12-03 第 2 批：结果要展示（不是二元成败），result:'panel' 由 _page.js 打开结果面板
  'invoices.printTickets': { label: '打印票面', method: 'POST', path: () => '/api/invoices/print-tickets', result: 'panel',
    note: '把勾选发票的票面文件生成到本机临时目录，不改业务数据；需要本机已安装票面生成环境。' },
  'invoices.yishuiLookup': { label: '查易税全字段', method: 'POST', path: () => '/api/invoices/yishui-lookup', result: 'panel',
    note: '按票号查询易税的全部字段，并与本地值并排显示。只看不写：不写易税、不写本地、不改任何数据。' },
  // B1（2026-12-21）：按购买方名称分组的税号批量补全（只补空缺，不覆盖已有税号；本地库写）
  'invoices.buyerTaxFill': { label: '补全购买方税号', method: 'POST', path: () => '/api/invoices/buyer-tax/fill',
    note: '按购买方名称分组，把空缺的税号按字典补上（只补空缺、不覆盖已有税号）。勾选任意一张或全选都可以，处理的是全部缺税号的票；每组记 1 条日志。' },
  // B2（2026-12-21）：按免流程规则表批量声明「本凭证无流程」（只处理命中规则的待关联凭证）
  'vouchers.oaExemptBatch': { label: '按规则批量免流程', method: 'POST', path: () => '/api/vouchers/oa-exempt/batch',
    note: '按免流程规则表，把命中规则的待关联凭证批量声明「本凭证无流程」；拿不准的凭证不会动，命中明细可先点「查看规则命中」。逐张撤销仍在凭证行上。' },
  'invoices.poolUpload': { label: '上传易税池', method: 'POST', path: () => '/api/invoices/pool/upload' },
  'invoices.collect': { label: '采集', method: 'POST', path: r => `/api/invoices/${e(r.id)}/yishui-collect` },
  /* ── 2026-12-09 税金板块（预缴完税证明 → 凭证草稿）──
   * 上传走 WIRED_LOCAL（多文件逐个串行、base64 在发请求前才算）；生成/作废走普通本地写。
   * 只写 3.0 自己的表与 voucher_draft，不连 NCC/易税/OA。 */
  'tax.prepayUpload': { label: '上传完税证明', method: 'POST', path: () => '/api/tax/prepay/upload',
    note: '上传电子税务局的完税证明 PDF（8MB 以内，可多选）：只在本地解析税种 / 所属期 / 实缴金额并登记，不上传易税、不写 NCC。同一账簿同一编号只登记一次。' },
  'tax.prepayGenerate': { label: '生成预缴凭证草稿', method: 'POST', path: () => '/api/tax/prepay/generate',
    note: '按勾选的完税证明生成凭证草稿：借 222113 / 222102 / 222103 / 222104 / 222109，贷 101201 外埠存款，期间取税款所属期。多份合并要求同账簿、同期、同日；只生成草稿，写入 NCC 仍在凭证页操作。' },
  'tax.prepayVoid': { label: '作废登记', method: 'POST', path: r => `/api/tax/prepay/${e(r.id)}/void`,
    note: '作废这条完税证明登记（已生成草稿的需先在凭证页作废草稿）。只改本地登记状态并留记录。' },
  // 2026-12-09：修正税种明细（解析出的税种名未配置科目、或金额读错时人工改）。
  // 只有 recognized 状态可改（后端硬拦）；改完再生成，composeLines 会采用人工指定的科目。
  'tax.prepayRows': { label: '修正税种', method: 'PUT', path: r => `/api/tax/prepay/${e(r.id)}/rows`,
    note: '修正这份完税证明里的税种 / 金额 / 科目，只改本地登记并留记录。税种没有对应科目时，在这里人工指定后就能生成草稿。' },
  /* ── 2026-12-28 项目计息生成凭证（参考松岭 2026-09 第48号凭证）──
   * 计息明细行（项目计息筛选片下的列表）同一行「生成凭证」：一行一张草稿，
   * 借 660399 财务费用\其他财务费用，贷 100501 内部往来\内行存款（客商辅助按配置），
   * 摘要「N季度项目借款计息」。只写本地 voucher_draft，不写 NCC。 */
  'oa.interestVoucher': { label: '生成凭证', method: 'POST', path: () => '/api/v3/oa-interest/voucher',
    target: r => `${(r && r.projectName) || ''} ${(r && r.date) || ''} 计息 ${(Number((r && r.interestCents) || 0) / 100).toFixed(2)} 元`.trim(),
    note: '按计息明细行生成凭证草稿（参考松岭 2026-09 第48号凭证）：摘要「N季度项目借款计息」，借 660399 财务费用\\其他财务费用，贷 100501 内部往来\\内行存款（客商辅助按规则配置）。一行一张草稿，只保存到本工作台、不写 NCC；已有 NCC 凭证或未作废草稿的行会被阻断。' },
  'vouchers.generate': { label: '生成凭证草稿', method: 'POST', path: () => '/api/vouchers/drafts/generate',
    note: '按勾选的单据生成凭证草稿（只保存到本工作台，不写 NCC）。如果发票缺少易税抵扣额，会先请易税算一次（会写入易税，并提供写入前后的核对记录）；同一单据已有未完成的草稿时会被拒绝。' },
  'vouchers.preview': { label: '预检', method: 'POST', path: () => '/api/vouchers/drafts/preview', result: 'panel',
    note: '只检查不改数据：在本工作台试算将要生成的草稿和校验结果，不保存、不写 NCC。默认也不会让易税算抵扣。' },
  'vouchers.writeDraft': { label: '写入 NCC', method: 'POST', path: r => `/api/vouchers/drafts/${e(r.id)}/write` },
  // 2026-12-10（审计 #4）：这个按钮现在会连打两次外部写（bookKeep 回写 + 验收 10→15），
  // 标签必须如实说明，否则用户以为只回写、不知道票已被推进"待认证/待打印上交"队列。
  'vouchers.writeback': { label: '回写易税（含验收）', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/writeback` },
  'vouchers.submitYishui': { label: '提交易税', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/submit-yishui` },
  // 2026-12-10（方案 A）：票停在易税「已验收(15)」且期间/号不是本凭证 → 普通回写被 15 卡死，
  //   走五步重写：取消验收→取消提交→补算抵扣→重提→恢复验收（经网关，步间 ≥4s，任一步失败自动补偿回写入前）。
  //   result:'panel'：返回每票的步骤结果/预演报文，二元成功失败装不下。
  'vouchers.rewrite': { label: '重新回写（退验收→重提→复验收）', method: 'POST', result: 'panel',
    path: r => `/api/vouchers/${e(vid(r))}/rewrite`,
    note: '把易税里的期间 / 凭证号改成这张凭证的当前编号：取消验收 → 取消提交 → 补算抵扣 → 重新提交 → 恢复验收。任一步失败会自动恢复到执行前的状态。发票已认证/已验收（易税状态 18/19/20/25，改不了）时不再阻断，直接登记「已核实对应关系，按现有情况回写」（只写本地备注，不改易税）。其余票若易税现值刚好等于同期间另一张凭证的号，确认无关时可勾「强制改回」。' },
  // 2026-12-15：批量重新回写——凭证列表勾选多张（只处理勾选里 chain.rewrite15 的凭证），一次请求逐张走同一套五步流程，
  //   按顺序串行（易税写间隔 ≥4s），每张独立、互不影响；结果合并到一个面板逐张显示已回写/已阻断/失败。
  'vouchers.rewriteBatch': { label: '批量重新回写（退验收→重提→复验收）', method: 'POST', path: () => '/api/v3/vouchers/rewrite-batch', result: 'panel',
    target: r => `${(r && r.book) || ''} ${(r && (r.fiscal_year ?? r.fiscalYear)) || ''}-${(r && r.period) || ''} 第${(r && (r.voucher_no ?? r.voucherNo ?? r.id)) ?? '?'}号`.trim(),
    note: '对勾选凭证里「易税已验收、但期间 / 凭证号不是当前编号」的凭证逐张重写：取消验收 → 取消提交 → 补算抵扣 → 重提 → 恢复验收。每张独立处理，失败自动恢复到该张写入前；每张约 20 秒，一次最多 20 张。发票已认证/已验收（易税锁定）的票不再阻断，直接登记「已核实对应关系，按现有情况回写」；其余票易税现值刚好等于同期间另一张凭证的号时，确认无关可勾「强制改回」。' },
  // 2026-12-14（用户第 1 条）｜2027-01-02 改名「从 NCC 重拉分录」并范围化——月份区间（可跨年）或全量，
  //   该范围凭证逐张从 NCC 重取分录覆盖本地。
  //   用途：NCC 里改过分录/拆过行、凭证号被重排后本地还留旧分录。每张都走单张重拉的同一套校验
  //   （PK 一致、借贷平衡），并逐张记 operation_log 的 before/after。
  'vouchers.refreshPeriod': { label: '从 NCC 重拉分录', method: 'POST', path: () => '/api/v3/vouchers/refresh-period', result: 'panel',
    note: '一步完成：先同步 NCC 的凭证编号（按凭证主键更新号码，并标出 NCC 已删除的凭证），再把所选范围（月份区间含首尾、可跨年，或全量）内每张本地凭证的分录更新为 NCC 当前内容（只改本地，不写 NCC / 易税）。逐张核对主键与借贷平衡，个别失败不影响其他凭证。结果只列出有变化的凭证，并给出改前 / 改后对比。选全量时后台运行（顶部横幅显示进度），完成后弹窗通知，期间可继续用其他页面。' },
  'closure.recheck': { label: '重新核对', method: 'POST', path: () => '/api/closure/recheck' },
  'sync.daily': { label: '每日同步', method: 'POST', path: () => '/api/sync/daily' },
  'sync.recalc': { label: '重算状态', method: 'POST', path: () => '/api/sync/recalc',
    note: '重新计算单据状态并保存到本工作台（状态 / 历史 / 异常），不连 NCC / 易税 / OA。按当前范围内的全部单据分批处理，只改状态和异常，不动凭证和发票金额。' },
  'settings.refreshNcc': { label: '刷新 NCC 会话', method: 'POST', path: () => '/api/settings/ncc-session/refresh',
    note: '从本机 Chrome 重新获取 NCC 登录会话，只更新会话信息，不改业务数据。Chrome 里没登录 NCC 时会直接说明原因。' },
  // 2026-12-10 Q6：补辅助档案（现查 NCC + 回写本地 ncc_ref）。
  //   3.0 组 NCC 报文只认本地缓存（客商仅 13 条），没见过的客商一律阻断；这条补上 2.1 的第二三级兜底。
  //   只写本地缓存表，不写 NCC、不写任何业务数据；dry-run（不带 apply）只回命中情况。
  'settings.auxFill': { label: '补辅助档案（现查 NCC）', method: 'POST', path: () => '/api/settings/aux-fill',
    note: '检查所有待写草稿里本地缺少的人员 / 客商 / 班组 / 项目，逐个到 NCC 查询并保存到本地档案。只认名称完全一致的档案；相近的会列出来让你确认，不会自动挑（挂错主体会让余额归错单位）。班组暂不支持实时查询，会明确提示。每次约 1–3 秒/条，需要 NCC 登录有效。' },
  // 2026-12-11 用户第 4 条：借款单「收款信息」子表补抓（移植 2.1 tools/fetch_loan_payee.js）。
  //   71630 / 586910 / 50000 三单草稿识别不到收款单位 → 全落「职工借款 122111 + 申请人」；
  //   数据在 OA 详情页的子表（收款信息），3.0 同步链路没抓这一步。只写本地 oa_document_field（source=oa_detail）。
  'settings.loanPayee': { label: '补抓借款单收款信息', method: 'POST', path: () => '/api/settings/loan-payee',
    note: '查找还没读取「收款信息」的借款单，从 OA 详情页读取供应商收款人 / 实际收款人 / 收款金额并保存到本地（人工填过的不覆盖）。完成后到凭证草稿点「重新生成」，借款分录才会按收款单位挂客商（应付账款）而不是职工借款。需要 Chrome 已登录 OA。' },
  // 2026-12-10：形式发票手工录入（2.1 设置页那条链路）。真写已接通：
  //   apply=true 时生成金额图 → 易税手工录入建 T0 票 → 本地登记 → 采集 → 算抵扣额 → bookKeep 提交。
  //   票建成易税侧删不掉，所以执行方式必须显式选「真建票并提交」，默认走预演。
  'settings.formInvoice': { label: '形式发票录入（预演 / 真建票）', method: 'POST', path: () => '/api/settings/form-invoice',
    note: '预演：按填写的项目 / 金额 / 期间 / 凭证号 / 科目算出完整计划（票号、易税费用类型、记账科目），不连易税。真建票：生成金额图 → 在易税手工录入 → 采集到项目 → 算抵扣额 → 提交（期间 / 凭证号 / 费用类型），每一步都会自动核对；需要 Chrome 已登录易税，单张约 20–40 秒，票建成后不可删。' },
  'reimb.runAll': { label: '一键发起四类', method: 'POST', path: () => '/api/reimb/run-all',
    note: '按「零星 → 差旅 → 招待 → 车辆」顺序在 OA 建汇总单，每类预填、选择未汇总子单、完整性审核后暂存——不提交，提交由你在 OA 里核对大区经理 / 处理人后自己点。会自动操作 Chrome，四类约 5–8 分钟，过程中请不要动浏览器。' },
  // 2026-12-07 P5：发票上传。path 带主键，前端按勾选行生成（OA 页用 oaId，凭证页用凭证 id）。
  'invoices.uploadOaTicket': { label: '上传发票', method: 'POST', path: r => `/api/oa/docs/${e(rowIdOf(r))}/invoice-upload`,
    note: '把 PDF 上传到易税做票面识别并保存到发票池，识别出的票会自动挂到这张单据，然后重新计算状态（待补票 → 待采集易税 / 待生成凭证）。一张约 5–20 秒，可一次选多个依次上传。只支持 PDF；需要 Chrome 已登录易税。' },
  'invoices.uploadVoucherTicket': { label: '上传发票', method: 'POST', path: r => `/api/vouchers/${e(rowIdOf(r))}/invoice-upload`,
    // 2026-12-10：本凭证已挂 OA 单据时不再报错，改为按那张单据走（与 2.1 凭证侧「上传发票」的实际落点一致）。
    note: '本凭证已挂 OA 单据时，发票按那张单据建（发票跟着单据走）；没有单据时需先声明「本凭证无流程」。PDF 上传易税识别并入池后，只建立「发票↔凭证」关系，不会伪造单据关系。' },
  'reimb.mark': { label: '标记已发起', method: 'POST', path: () => '/api/reimb/mark' },
  // 2026-12-08：材料采购表单内发票文件抓取（CDP 读 OA 详情页 → 下载 → 上传易税 → 建票挂单 → 重算）。
  // 每日同步末尾已自动跑一次，这里是手动补跑入口（例如刚在 OA 补传了发票、不想等下一次同步）。
  'oa.grabTickets': { label: '抓取表单发票', method: 'POST', path: () => '/api/oa/grab-tickets',
    note: '扫描「待补票」的材料采购单据详情页，把表单里的发票附件下载后上传易税做票面识别，并挂到这张单据。每轮最多 20 张，多的话多点几次；已经抓过的不会重复下载。' },
  /* ── 2026-12-07 P1：凭证详情页 6 个关联动作 ──
   * 后端 backend/localwrite/vouchers.js 早已实现并在 localwrite/index.js:76-81 登记（target:'wb'，
   * 由 dispatch 分流、不连外部系统、只写 3.0 自己的关系表 + 状态重算），但前端一直没登记 key，
   * 于是「OA 段红着」在 3.0 里没有任何办法转绿——只能回 2.1 操作。这里只补入口，不改后端逻辑。
   * 注意：这 6 个接口返回 preview 形状（voucherId + blockers/written），不是 submitted 数组，
   * 结果文案由 _page.js#summarizeSubmit 单独识别，避免"点成功其实没写"。
   */
  'vouchers.linkOa': { label: '关联单据', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/link-oa`,
    note: '把一张 OA 单据挂到这张凭证上，按「占用金额」计入覆盖。只改本工作台的凭证↔单据关系和单据状态，不连 OA / NCC，也不改单据本身。' },
  'vouchers.unlinkOa': { label: '解绑单据', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/unlink-oa`,
    note: '解除「凭证↔单据」关系并重新计算单据状态。只改本工作台的记录，不连 OA / NCC。' },
  'vouchers.unlinkInvoice': { label: '解绑发票', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/unlink-invoice`,
    note: '解除「发票↔凭证」关系；默认同时解除「单据↔发票」关系（否则重新计算状态时会自动补回）。只改本工作台的记录。' },
  'vouchers.oaGap': { label: '核实差额', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/oa-gap`,
    note: '把「借方金额里确实没有单据覆盖」的部分登记为已核实差额，OA 部分按剩余金额判定。只改本工作台的凭证记录，不连外部系统。' },
  'vouchers.oaExempt': { label: '本凭证无流程', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/oa-exempt`,
    note: '声明这张凭证不需要关联 OA 单据（OA 部分直接通过），也可以在这里撤销声明。只改本工作台的凭证记录，已挂的发票不受影响。' },
  'vouchers.manualClose': { label: '人工核实闭环', method: 'POST', path: r => `/api/vouchers/${e(vid(r))}/manual-close`,
    note: '人工核实后强制判定为已闭环（不再校验票额），必须填写核实说明；也可撤销。只改本工作台的凭证记录。' },
};
// 2026-12-06 P10 §2.3 第二层：待判单据行级处置（写 v3_transfer_doc_decision，不碰 P3 只读移植层）。
WRITES['transfer.docs.decide'] = { label: '处置', method: 'POST', path: () => '/api/transfer/docs/decide',
  note: '把这一行判给某个板块（归入工资社保）、判定无需走板块直接发起转账，或人工忽略。只改本工作台的判定记录，不影响原数据；下次读取时按这张单据和行号生效。' };
// 2026-12-08：材料采购表单内发票文件抓取（CDP 读 OA 详情页 → 下载 → 上传易税 → 建票挂单 → 重算）。
// 每日同步末尾已自动跑一次；手动补跑入口见上面 WRITES 里的 'oa.grabTickets'。


/**
 * 2026-12-02：这 16 个 key 是"外部写"（连 NCC/易税/OA），与 backend/api/p5/gateway.js#MAP
 * 的键名一一对应，真正提交经 P5 网关（outbox/状态机/写前写后回读），不直接打 2.1 原 URL。
 * （含新补的 transfer.run/reserve.run：批次详情页"执行写入 OA"，payload 是批次 id，
 * 真正暂存到 OA 草稿箱——生成批次本身是本地操作，不在这个集合里。）
 * 2026-12-03 P8：sync.daily 从本集合移出——它在 3.0 已独立实现（backend/localwrite/syncDaily.js），
 * 是"抓取外部系统 → 写 3.0 自己的业务表"，不是网关的外部写动作；经 /api/sync/daily 直调。
 * 2026-12-03 接线修复：settings.refreshNcc 移出本集合——它不是外部"业务写"，是运维动作，
 * 3.0 有独立 ops 通道（POST /api/settings/ncc-session/refresh）。留在这里会被网关判 local 空转。
 * WRITES 里剩下的 15 个 key 是"本地库写入"（标记状态、改字段值等，写的是 3.0 自己的业务表，
 * 不连外部系统）——3.0 目前没有实现这类写入（dispatch.js 对应路径仍 403），点击会得到
 * 诚实的"只读"错误，而不是假装能写。这是故意的边界，不要把它们也接到网关上：网关管外部写，
 * 本地库写入是另一类工作，要单独规划。
 */
const GATEWAY_KEYS = new Set([
  // 2026-12-03 第 4 批：compare.refreshBalance 已改为本地实现（抓 NCC 余额 + 写 3.0 余额表，
  // 不是网关的外部写），移出本集合；compare.refresh 仍是"导入易税快照"，暂留网关拒绝。
  // 2026-12-03 第 5 批：transfer.batch / reserve.batch 移出——建批次写的是 3.0 自己的
  // transfer_batch + CSV，**不碰 OA**（2.1 同一语义）。原经网关提交会变成往 OA 落草稿，
  // 且不写本地批次表（批次页看不到新批次）。现直连本地接口，见下方 BATCH_CONFIRM_KEYS。
  'compare.refresh', 'closing.run', 'transfer.run', 'reserve.run',
  'oa.yishuiAction', 'invoices.accept', 'invoices.poolUpload', 'invoices.collect',
  'vouchers.writeDraft', 'vouchers.writeback', 'vouchers.submitYishui',
  // 2026-12-07 P5：reimb.runAll 移出——3.0 已独立实现（backend/localwrite/reimb_summary.js，
  // 起子进程经 CDP 真点 OA）。留在网关会走 MAP 占位返 409 NO_ITEMS，永远发不出去。
  // 现由下方 WIRED_LOCAL['reimb.runAll'] 直连 POST /api/reimb/run-all 并轮询进度。
]);

/* ────────────────────────────────────────────────────────────────────────────
 * 2026-12-03 接线修复（审计报告 reports/3.0_vs_2.1_功能缺失审计_20261203.md §九 第 1 批）
 *
 * 有 3 个写动作在 3.0 后端已实现，但前端原来打的路径在 3.0 不存在（403）或被网关判 local 空转，
 * 表现为"点了没反应"或"假成功"。这里改接真实接口，**不动任何业务逻辑**：
 *   sync.recalc        → POST /api/v3/recalc（3.0 状态重算，apply:true，按 docIds 分批 200）
 *   compare.refresh    → POST /api/sync/daily {sources:['yishui'], apply:true}（重抓易税明细）
 *   settings.refreshNcc→ POST /api/settings/ncc-session/refresh（ops 运维通道，不改业务库）
 *
 * 注意：前两项走的是"抓取外部系统 → 写 3.0 业务表"，与 2.1 同一语义，只是从 2.1 的子进程换成
 * P8 的 Node 实现；recalc 只重算 in_scope 单据（后端会逐条校验，越界整体拒绝，不静默跳过）。
 * finance.refresh / compare.refreshBalance 需要 NCC 余额（ncc_balance），sync.daily 不含余额抓取，
 * 故本批不接（接了就是假成功），留给"补余额抓取"那一批。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 拉当前全部 in_scope 单据 id（/api/v3/list/oa-docs 单页上限 500，翻页取全） */
async function allOaDocIds() {
  const ids = new Set();
  let page = 1; let pages = 1;
  do {
    const d = await api.v3.list('oa-docs', {}, { page, pageSize: 500 });
    for (const r of ((d && d.items) || [])) {
      const n = Number(r.oaId ?? r.oa_id ?? r.id);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
    pages = Number(d && d.pages) || 1;
    page += 1;
  } while (page <= pages && page <= 20);   // 20 页封顶 = 10000 单，防止异常分页死循环
  return [...ids];
}

/** 状态重算：按 200 一批调 /api/v3/recalc。返回"网关形状"的结果，让页面提示复用 summarizeSubmit */
async function recalcAll() {
  const ids = await allOaDocIds();
  if (!ids.length) throw new ApiError('bad', 0, '当前没有可重算的单据（范围内 0 单）');
  const submitted = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const batch = Math.floor(i / 200) + 1;
    try {
      const r = await request('/api/v3/recalc', { method: 'POST', body: { apply: true, docIds: chunk, resolveExceptions: true } });
      submitted.push({ ok: true, label: `第 ${batch} 批`, docs: chunk.length, changed: (r && (r.changed ?? (r.stat && r.stat.changed))) ?? null });
    } catch (e) {
      submitted.push({ ok: false, label: `第 ${batch} 批`, error: e.message, code: e.code || null });
    }
  }
  return { data: { key: 'sync.recalc', ids: ids.length, local: false, blockers: [], submitted } };
}

/** 每日同步（P8）：sources 只放需要的那一路，绝不默认全抓 */
async function refreshDaily(sources) {
  const r = await request('/api/sync/daily', { method: 'POST', body: { apply: true, sources } });
  const ran = (r && Array.isArray(r.sources) ? r.sources : sources);
  // 返回结构：data.results 是按源键的对象（{yishui:{ok,ms,runId,...}}），不是数组
  const res = (r && r.results) || {};
  const list = Object.values(res);
  const fail = list.filter(x => x && x.ok === false);
  const ms = list.reduce((s, x) => s + (Number(x && x.ms) || 0), 0);
  const submitted = [{ ok: !fail.length, label: `同步 ${ran.join('/')}`, ms, ...(fail.length ? { error: fail.map(f => `${f.source}: ${f.error || '失败'}`).join('；') } : {}) }];
  return { data: { key: 'sync.daily', sources: ran, local: false, blockers: fail.length ? fail.map(f => `${f.source}: ${f.error || '失败'}`) : [], submitted } };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 2026-12-07 P5：报销汇总「一键发起四类」
 *
 * 后端是「起 job 立即返回 + GET /api/reimb/run-all/:id 轮询」，不是一次同步请求
 * （四类 5–8 分钟，同步等必超时，中途也看不到卡在哪一类）。这里把两条拼成一个动作，
 * 让上层 performWrite 的契约不变。
 *
 * 进度回调：轮询时把 job 快照交给 setRunAllProgress 注册的函数，_page.js 用它更新
 * 确认框的 note（"当前：差旅（2/4）"）。不直接 import stores/toast —— stores/app.js
 * 已经 import 本文件，反向引用会成循环依赖。
 * ──────────────────────────────────────────────────────────────────────────── */
let _runAllProgress = null;
export function setRunAllProgress(fn) { _runAllProgress = fn || null; }

async function runAllReimb(body) {
  const payload = { trigger: 'ui', apply: true, skipDone: true, operator: 'web', ...(body || {}) };
  const d = await request('/api/reimb/run-all', { method: 'POST', body: payload });
  const first = d && d.job;
  if (!first) {
    // 没有 job：预演（前端总带 apply，正常不会走到）或「四类本轮都已发起」的 noop
    const items = (d && d.items) || [];
    return { data: {
      key: 'reimb.runAll', local: false, noop: !!d.applied, note: (d && d.message) || null,
      dept: d && d.dept,
      submitted: items.map(x => ({ skipped: x.state === 'skip', label: (x.dept ? x.dept + '·' : '') + x.name, reason: x.skipReason || null })),
    } };
  }
  let job = first;
  const t0 = Date.now();
  while (job && job.state === 'running' && Date.now() - t0 < 20 * 60 * 1000) {
    await new Promise(r => setTimeout(r, 2500));
    job = await api.reimb.runAllJob(first.id);
    try { if (_runAllProgress) _runAllProgress(job); } catch (e) { /* 回调失败不影响轮询 */ }
  }
  const items = (job && job.items) || [];
  const oks = items.filter(x => x.state === 'ok');
  const bad = items.filter(x => x.state === 'fail' || x.state === 'aborted');
  const sk = items.filter(x => x.state === 'skip');
  // 2026-12-14：items 现在是「项目 × 类别」，提示里必须带项目前缀，否则 16 项全叫「零星」
  const lb = x => (x.dept ? x.dept + '·' : '') + x.name;
  return { data: {
    key: 'reimb.runAll', local: false, jobId: job && job.id,
    dept: (job && job.dept) || null, depts: (job && job.depts) || null,
    running: !!(job && job.state === 'running'),
    aborted: !!(job && job.aborted), abortReason: (job && job.abortReason) || null,
    blockers: bad.map(x => `${lb(x)}：${x.error || '失败'}`),
    submitted: [
      ...oks.map(x => ({ ok: true, label: lb(x), fdId: x.fdId || null, docs: x.subCount == null ? null : x.subCount, ms: x.ms,
        pending: !!x.unverified, why: x.unverified ? (x.note || '已暂存但未取到单号，请到 OA 核对') : null })),
      ...sk.map(x => ({ skipped: true, label: lb(x), reason: x.skipReason || '已跳过' })),
      ...bad.map(x => ({ ok: false, label: lb(x), error: x.error || '没有返回失败原因（可在任务记录里查看）' })),
    ],
  } };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 2026-12-07 P5：发票上传（待补票 → 直接传票）
 *
 * 后端 = 起子进程在已登录易税页签里构造 FormData 上传 → OCR → 建票 → 挂单据 → 重算状态，
 * 一张票 5–20 秒，**一次只处理一个文件**（2.1 前端也是逐个串行）。所以这里是 WIRED_LOCAL：
 * 自己循环文件、逐个 POST、汇总结果，而不是套用"一次请求一个 body"的 BODY_OF。
 *
 * 文件对象通过确认框传进来（body.files 是 File[]），在这里才转 base64 ——
 * 应用体积成本放在最后一步，用户取消确认框时一个字节都不会读。
 * ──────────────────────────────────────────────────────────────────────────── */
function fileToBase64(f) {
  return new Promise((res, rej) => {
    const rd = new FileReader();
    rd.onload = () => res(String(rd.result).split(',')[1] || '');
    rd.onerror = () => rej(new Error('读取文件失败：' + f.name));
    rd.readAsDataURL(f);
  });
}

async function uploadTickets(rows, body, kind) {
  const id = String((rows && rows[0] && rowIdOf(rows[0])) ?? '');
  const url = kind === 'oa' ? `/api/oa/docs/${e(id)}/invoice-upload` : `/api/vouchers/${e(id)}/invoice-upload`;

  // 2026-12-10 Q2：形式发票（易税不做 OCR，本地按 T0 建票 → 采集 → 算抵扣额）。
  // 不走文件：金额由「形式发票预演」逐科目推导，用户在确认框里核对/改完按 items 传进来。
  if (body && body.formType === 'form') {
    const items = (body.items || []).map(it => ({
      amountCents: it.amountCents, subjectCode: it.subjectCode || null,
      subjectName: it.subjectName || null, subjectPath: it.subjectPath || null,
      summary: it.summary || null,
    })).filter(it => Number(it.amountCents) !== 0);
    if (!items.length) throw new Error('形式发票金额不能为空（至少填一张、金额非 0）');
    const r = await request(url, { method: 'POST', body: {
      trigger: 'ui', apply: true, formType: 'form', items,
      ...(body.date ? { date: body.date } : {}), operator: 'web',
    } });
    const made = (r && r.invoices) || [];
    return { data: {
      key: kind === 'oa' ? 'invoices.uploadOaTicket' : 'invoices.uploadVoucherTicket',
      local: false, invCount: made.length, files: 0, formType: 'form',
      conflicts: [],
      note: (r && r.note) || null,
      blockers: (r && r.auto && r.auto.errors) || [],
      submitted: made.map(m => ({
        ok: true, label: `${m.invNo}（${(Number(m.amountCents) / 100).toFixed(2)} 元）`,
        docs: 1, detail: m.yishuiId ? `易税 #${m.yishuiId}` : '易税未返回 ID',
      })),
    } };
  }

  const files = (body && body.files) || [];
  if (!files.length) throw new Error('请先选择 PDF 文件');
  const bad = files.filter(f => !/\.pdf$/i.test(String(f.name || '')));
  if (bad.length) throw new Error('只支持 PDF：' + bad.map(f => f.name).join('、'));
  const big = files.filter(f => f.size > 8 * 1024 * 1024);
  if (big.length) throw new Error(big.length + ' 个文件超过 8MB：' + big.map(f => f.name).join('、') + '，请压缩后再传');

  const submitted = [];
  const blockers = [];
  let invCount = 0; let last = null; let conflicts = [];

  for (const f of files) {
    try {
      const b64 = await fileToBase64(f);
      const r = await request(url, { method: 'POST', body: {
        trigger: 'ui', apply: true, formType: 'normal', operator: 'web',
        fileName: f.name, contentBase64: b64,
      } });
      const n = ((r && r.invoices) || []).length;
      invCount += n;
      last = r;
      if (r && r.conflicts && r.conflicts.length) conflicts = conflicts.concat(r.conflicts);
      submitted.push({ ok: true, label: f.name, docs: n, detail: (r && r.note) || null });
    } catch (err) {
      const msg = (err && (err.message || String(err))) || '失败';
      blockers.push(f.name + '：' + msg);
      submitted.push({ ok: false, label: f.name, error: msg });
    }
  }
  return { data: {
    key: kind === 'oa' ? 'invoices.uploadOaTicket' : 'invoices.uploadVoucherTicket',
    local: false, invCount, files: files.length, conflicts,
    note: (last && last.note) || null, blockers, submitted,
  } };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 2026-12-09 税金板块：预缴税金完税证明上传
 *
 * 与发票上传的区别：**不走易税、不走 CDP**。完税证明是电子税务局导出的文本型 PDF，
 * 后端用零依赖解析器直接读税种/所属期/实缴金额（backend/lib/tax_prepay_pdf.js），
 * 所以这里只是「读文件 → base64 → POST 本地写接口」，秒级返回。
 * 账簿取当前全局账簿（顶栏选的那本），因为完税证明必须登记到具体账簿才能生成凭证。
 * ──────────────────────────────────────────────────────────────────────────── */
async function uploadTaxPrepay(body) {
  const files = (body && body.files) || [];
  if (!files.length) throw new Error('请先选择 PDF 文件');
  const bad = files.filter(f => !/\.pdf$/i.test(String(f.name || '')));
  if (bad.length) throw new Error('只支持 PDF：' + bad.map(f => f.name).join('、'));
  const big = files.filter(f => f.size > 8 * 1024 * 1024);
  if (big.length) throw new Error(big.length + ' 个文件超过 8MB：' + big.map(f => f.name).join('、') + '，请压缩后再传');
  // 循环依赖处理：stores/app.js 已静态 import 本模块，这里只能动态取（ESM 动态 import 在循环下安全）
  const { app } = await import('../stores/app.js');
  const book = String((app && app.book) || '').trim();
  if (!book) throw new Error('请先在顶栏选账簿（如松岭/梅园），完税证明要登记到具体账簿');

  const submitted = []; const blockers = [];
  for (const f of files) {
    try {
      const b64 = await fileToBase64(f);
      const r = await request('/api/tax/prepay/upload', { method: 'POST', body: {
        apply: true, book, operator: 'web', fileName: f.name, contentBase64: b64,
      } });
      if (r && r.saved && r.saved.id) {
        submitted.push({ ok: true, label: f.name, detail: `#${r.saved.id} ${r.header && r.header.period ? r.header.period : ''} 合计 ${r.totalText} 元（${r.rows.length} 个税种）` });
      } else {
        // 重复登记：后端如实返回 apply:false + note，不能报成功
        submitted.push({ ok: false, skipped: true, label: f.name, reason: (r && r.note) || '未登记' });
        blockers.push(f.name + '：' + ((r && r.note) || '未登记'));
      }
    } catch (err) {
      const msg = (err && (err.message || String(err))) || '失败';
      blockers.push(f.name + '：' + msg);
      submitted.push({ ok: false, label: f.name, error: msg });
    }
  }
  return { data: { key: 'tax.prepayUpload', local: false, files: files.length, blockers, submitted } };
}

/** 5 个已接真实实现的写动作（在 GATEWAY_KEYS 之前判定）。
 *  2026-12-03 实测修正：`finance.refresh` / `compare.refreshBalance` **不在**此列。
 *  二者要的是 NCC 余额（ncc_balance），而 P8 的 sync.daily 只抓凭证索引/分录，不含余额；
 *  接到 sync.daily 会变成"点了返回成功、余额没变"的新假成功。待补余额抓取（第 3 批）再接。
 */
const WIRED_LOCAL = {
  'sync.recalc': () => recalcAll(),
  'compare.refresh': () => refreshDaily(['yishui']),
  // 2026-12-03 第 4 批：余额刷新（抓 NCC 科目余额表 → 写 3.0 的 ncc_balance）。
  // mode:'balance' 是后端专用标记：没有它这两条路径仍走 403（防止误触发真实 NCC 抓取）。
  // 默认抓全部四本账簿的当前期间；单本抓取由后端 books 参数控制。
  'finance.refresh': () => refreshBalances(),
  'compare.refreshBalance': () => refreshBalances(),
  // 2026-12-07 P5：一键发起四类（真起子进程经 CDP 点 OA，暂存即止）
  'reimb.runAll': (rows, body) => runAllReimb(body),
  // 2026-12-07 P5：发票上传（PDF → 易税 OCR → 建票 → 挂单据）。多文件逐个串行。
  'invoices.uploadOaTicket': (rows, body) => uploadTickets(rows, body, 'oa'),
  'invoices.uploadVoucherTicket': (rows, body) => uploadTickets(rows, body, 'voucher'),
  // 2026-12-09 税金板块：完税证明 PDF → 本地解析登记（不经易税，完税证明不是发票）
  'tax.prepayUpload': (rows, body) => uploadTaxPrepay(body),
  'settings.refreshNcc': async () => {
    const r = await request('/api/settings/ncc-session/refresh', { method: 'POST', body: {} });
    const ok = !!(r && r.ok !== false);
    return { data: { key: 'settings.refreshNcc', local: false, blockers: ok ? [] : [String((r && (r.log || r.message)) || '会话未借到')], submitted: [{ ok, label: '刷新 NCC 会话' }] } };
  },
  // 2026-12-11 用户第 4 条：借款单收款信息补抓（CDP 9222 页面内 fetch → 写 oa_document_field）
  'settings.loanPayee': async () => {
    const r = await request('/api/settings/loan-payee', { method: 'POST', body: { trigger: 'ui', apply: true, operator: 'web' } });
    const d = r || {};
    const rs = d.results || [];
    const bad = rs.filter(x => !x.ok);
    const empty = rs.filter(x => x.ok && x.empty);
    return { data: {
      key: 'settings.loanPayee', local: false,
      invCount: d.hit || 0,
      blockers: bad.map(x => `${x.docNo || x.oaId}：${x.error || '现查失败'}`)
        .concat(empty.map(x => `${x.docNo}：收款信息为空（OA 里这张单没填收款方）`)),
      note: d.message || null,
      submitted: rs.filter(x => x.ok).map(x => ({
        ok: x.rows && x.rows.length > 0,
        label: x.docNo || ('OA ' + x.oaId),
        detail: x.rows && x.rows.length ? (x.rows[0].company || '-') + ' ' + (x.rows[0].amount || '') : '收款信息为空',
      })),
    } };
  },
  // 2026-12-10 Q6：补辅助档案（全量扫待写草稿 → 现查 NCC → 回写 ncc_ref）
  'settings.auxFill': async () => {
    const r = await request('/api/settings/aux-fill', { method: 'POST', body: { trigger: 'ui', apply: true, scan: true, operator: 'web' } });
    const d = r || {};
    const rs = d.results || [];
    const bad = rs.filter(x => !x.ok);
    return { data: {
      key: 'settings.auxFill', local: false,
      invCount: (d.summary && d.summary.ok) || 0,
      blockers: bad.map(x => `${x.label || ''}「${x.name}」：${(x.error && x.error.message) || '未命中'}${x.error && x.error.advice ? '（' + x.error.advice + '）' : ''}`),
      note: d.message || null,
      submitted: rs.map(x => ({
        ok: x.ok, label: `${x.label}「${x.name}」`,
        detail: x.ok ? `${x.pk}（${x.source === 'live' ? '现查' : x.source === 'skill' ? '已用档案' : '本地缓存'}）` : ((x.error && x.error.code) || '未命中'),
      })),
    } };
  },
};

/** 余额刷新：逐本抓取可能耗时（每本一次 NCC 查询，后端单本超时 180s），前端不设短超时 */
async function refreshBalances(books) {
  const body = { mode: 'balance' };
  if (Array.isArray(books) && books.length) body.books = books;
  const r = await request('/api/finance/refresh', { method: 'POST', body });
  const d = (r && r.data) || {};
  const bad = (d.results || []).filter(x => !x.ok);
  const okN = (d.results || []).filter(x => x.ok).length;
  const submitted = [{
    ok: bad.length === 0, label: `余额 ${d.period || ''}`,
    docs: okN,
    ...(bad.length ? { error: bad.map(x => `${x.book}: ${x.error}`).join('；') } : {}),
  }];
  return { data: { key: 'finance.refresh', local: false, period: d.period, books: d.books, blockers: bad.map(x => `${x.book}: ${x.error}`), submitted } };
}

/* ────────────────────────────────────────────────────────────────────────────
 * 2026-12-03 第 2 批：补前端入口（后端都已在，只缺 UI）
 *   vouchers.preview       → POST /api/vouchers/drafts/preview（P7，预检；默认 autoDeduction:false，
 *                            即"只看不写易税"。2.1 默认会顺手算抵扣，这里改由用户在确认框里决定）
 *   invoices.printTickets  → POST /api/invoices/print-tickets（localwrite，生成票面 PDF）
 *   invoices.yishuiLookup  → POST /api/invoices/yishui-lookup（P7，纯读，按票号查易税全字段）
 * 三者都要把结果展示出来（不是二元成功/失败），所以在 WRITES 里标 result:'panel'，
 * 由 _page.js 打开结果面板。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 按写动作从勾选行生成请求体（这些动作的入参不是简单 id 列表） */
const BODY_OF = {
  /* 2026-12-14：行级「标记已发起」原来没有 BODY_OF —— performWrite 一路落到最后分支发空 body，
   * 后端 mark 必然报「未知类别/缺少 cycleKey」，这个按钮从登记起就没真正工作过。
   * 打卡键已改成「项目|类别」，所以行里必须带 dept + cycleKey（后端 summary 的每行都带）。
   * state=done 是标记动作的语义，预演/撤销不走这里（撤销用 mark 的 state:null，前端暂无入口）。 */
  'reimb.mark': rows => {
    const r = rows[0] || {};
    return {
      apply: true, operator: 'web',
      cycleKey: r.cycleKey || null, dept: r.dept || null,
      category: r.key || r.category || r.name || null,
      state: 'done',
      note: '手工标记（' + (r.dept || '') + '·' + (r.name || '') + '）',
    };
  },
  'vouchers.preview': rows => ({ oaIds: rows.map(rowIdOf).map(Number).filter(n => Number.isInteger(n) && n > 0), autoDeduction: false }),
  // 2026-12-15：批量重新回写——凭证 id 列表（单次请求、后端逐张串行）；apply/confirmRelink 由 FORM_CONFIRM.body 合并进来
  'vouchers.rewriteBatch': rows => ({ ids: rows.map(vid).map(Number).filter(n => Number.isInteger(n) && n > 0) }),
  // 2026-12-03 第 3 批：生成草稿。apply:true 才落库；autoDeduction 不传 = 与 2.1 一致（缺抵扣额时
  // 先经网关让易税算一次）。前端默认传 false 会生成税额不准的凭证，所以这里刻意不传。
  'vouchers.generate': rows => ({ oaIds: rows.map(rowIdOf).map(Number).filter(n => Number.isInteger(n) && n > 0), apply: true }),
  // 2026-12-09 税金板块：勾选一份或多份完税证明生成一张预缴凭证草稿
  'tax.prepayGenerate': rows => ({ ids: rows.map(r => Number(r && r.id)).filter(n => Number.isInteger(n) && n > 0), apply: true, operator: 'web' }),
  // 2026-12-28 项目计息：勾选（或未勾选时取当前列表待生成）的计息行 → 每行一张凭证草稿
  'oa.interestVoucher': rows => ({ rowIds: rows.map(r => Number(r && (r.rowId != null ? r.rowId : r.id))).filter(n => Number.isInteger(n) && n > 0), apply: true, operator: 'web' }),
  // 2026-12-09：作废登记必须带 apply，否则后端只回「未落库」，界面看着像成功其实没动（同 reserve.void 口径）
  'tax.prepayVoid': () => ({ apply: true, operator: 'web' }),
  'invoices.printTickets': rows => ({ ids: rows.map(r => Number(r && r.id)).filter(n => Number.isInteger(n) && n > 0), apply: true }),
  'invoices.undoHandover': rows => ({ ids: rows.map(r => Number(r && r.id)).filter(n => Number.isInteger(n) && n > 0), action: 'undo', apply: true, operator: 'web' }),
  'invoices.yishuiLookup': rows => ({ no: String((rows[0] && (rows[0].invoice_no ?? rows[0].invoiceNo)) ?? '') }),
  'invoices.buyerTaxFill': () => ({ apply: true, operator: 'web' }),
  'vouchers.oaExemptBatch': () => ({ apply: true, operator: 'web' }),
  // 2026-12-03 第 5 批：建批次（本地写，不碰 OA）。后端默认干跑，apply:true 才落库，
  // 且必须逐字输入本批次合计金额（confirm）——护栏与 2.1 一致，不放宽。
  'transfer.batch': rows => ({ ids: rows.map(r => String((r && r.id) ?? '')).filter(Boolean), date: null, apply: false }),
  // 2026-12-23 候选行按单据展开（同一凭证多行）→ 凭证 id 去重后再提交（后端一条凭证只认一次）
  'reserve.batch': rows => ({ ids: [...new Set(rows.map(r => String((r && (r.candId || r.id)) ?? '')).filter(Boolean))], apply: false }),
  // 2026-12-03 第 7 批：生成转账/工资凭证。选择条件按行的形状判断——
  //   批次行（id 是数字）→ batchId；候选行（id 形如 SBFL|…|proj_a）→ candidateIds；批次明细行 → itemIds
  // 删除行：用户已确认，直接 apply（后端默认干跑）；id 取自行（body 覆盖不了时的兜底）
  'transfer.manualRemove': rows => ({ id: String((rows && rows[0] && rows[0].id) || ''), apply: true }),
  'transfer.voucher': rows => {
    const r = (rows && rows[0]) || {};
    const rid = r.id ?? null;
    if (typeof rid === 'number') return { batchId: rid, apply: false };
    const s = String(rid == null ? '' : rid);
    if (s.includes('|')) return { candidateIds: [s], apply: false };
    return { itemIds: [Number(s)].filter(Boolean), apply: false };
  },
  // 2026-12-06 待判单据行级处置：行上下文（docKey/rowIndex）来自勾选行本身，action/boardKey/note
  // 来自确认框表单字段（_page.js#needForm 原样拼进顶层 body，与此扁平合并）。
  'transfer.docs.decide': rows => {
    const r = (rows && rows[0]) || {};
    return { docKey: r.docKey || '', rowIndex: Number(r.rowIndex), rowName: r.rowName || r.name || null };
  },
  /* 2026-12-07 P2：这几个本地写的后端都要求 apply===true（不带就只干跑），
   * 而前端此前一个都没带 —— OA 页「补录金额 / 改判需票 / 标记不适用」、待判页「判定 / 忽略」
   * 点下去要么 400 缺参、要么静默干跑。这里补上 apply 与从勾选行推导的主键。
   * 待判池的行主键就是 docNo（Pending.js 的 rowKey）。
   */
  'pending.judge': rows => ({ docNo: String((rows[0] && (rows[0].docNo || rows[0].doc_no)) || ''), apply: true }),
  'pending.ignore': rows => ({ docNo: String((rows[0] && (rows[0].docNo || rows[0].doc_no)) || ''), apply: true }),
  'pending.restore': rows => ({ docNo: String((rows[0] && (rows[0].docNo || rows[0].doc_no)) || ''), apply: true }),
  // 作废批次：id 在 path 里，body 只带 apply
  'reserve.void': () => ({ apply: true }),
  // 2026-12-08：表单内发票抓取是"按批一次"的动作（后端自己挑候选、默认 20 张上限）。
  // 勾了行就只抓这几张，没勾就按后端口径扫待补票的材料采购单。
  'oa.grabTickets': rows => ({
    apply: true,
    oaIds: (rows || []).map(rowIdOf).map(Number).filter(n => Number.isInteger(n) && n > 0),
  }),
};

/** 建批次：必须先看到合计金额才能确认（页面确认框里显示 totalText 并要输入同一串） */
export const BATCH_CONFIRM_KEYS = new Set(['transfer.batch', 'reserve.batch']);

/* ── 2026-12-03 第 6 批：需要"填说明/选定性"的确认型动作 ──
 * 这些动作的入参不是勾选行能推导出来的（核实说明、差额定性），确认框里必须给输入区。
 *   oa.verifyAmount      → { note }（必填 ≥2 字）
 *   oa.exceptionResolve  → { decision, note }（waived/carry 必须给说明；ack 可空）
 */
/** 2026-12-03 P9 §3：表单型确认框（手工添加候选）。字段渲染在确认框里，validate 返回错误文案或 null */
export const FORM_CONFIRM = {
  'transfer.manual': {
    fields: [
      { k: 'sourceType', label: '来源类型 *', ph: '请选择', opts: [
        { v: 'SBFL', label: '社保' }, { v: 'GZ', label: '工资（机关）' }, { v: 'GZ-LABOR', label: '工资（劳务）' },
        { v: 'FUEL', label: '车辆燃油' }, { v: 'LEASE', label: '车辆租赁' }, { v: 'XCC', label: '携程对公' },
        { v: 'TRAVEL', label: '差旅' }, { v: 'OTHER', label: '其他' }] },
      { k: 'projectLabel', label: '项目 *', ph: '松岭 / 竹溪 / 梅园 / 枫林（可直接输入）' },
      { k: 'month', label: '月份（1-12）*', ph: '例：11', type: 'number' },
      { k: 'amount', label: '金额（元）*', ph: '0.00', type: 'number' },
      { k: 'summary', label: '摘要 *', ph: '例：松岭项目11月社保费' },
      { k: 'kind', label: '款项类别（可改，默认按来源类型）', ph: '社保费 / 工资 / 车辆燃油 / 车辆租赁 / 差旅 / 其他' },
    ],
    validate: b => {
      if (!b.sourceType) return '请选择来源类型';
      if (!b.projectLabel) return '项目必填';
      if (!/^[0-9]{1,2}$/.test(b.month) || Number(b.month) < 1 || Number(b.month) > 12) return '月份必须是 1-12 的数字';
      if (!(Number(b.amount) > 0)) return '金额必须大于 0';
      if (!b.summary) return '摘要必填';
      return null;
    },
  },
  // 2026-12-06 P10 §2.3 第二层：待判单据行级处置。boardKey 选项固定对应 config/rules/transfer-boards.json
  // 的 4 个板块（issueable:true），action=board 时必填；transfer/ignore 不需要 boardKey。
  'transfer.docs.decide': {
    fields: [
      { k: 'action', label: '处置方式 *', ph: '请选择', opts: [
        { v: 'board', label: '归入板块（进工资社保）' }, { v: 'transfer', label: '无需板块，直接发起转账' }, { v: 'ignore', label: '忽略' }] },
      { k: 'boardKey', label: '板块（仅"归入板块"需要）', ph: '请选择', opts: [
        { v: 'proj_a', label: '松岭' }, { v: 'proj_c', label: '梅园' }, { v: 'proj_e43', label: '枫林' }, { v: 'proj_b', label: '竹溪' }] },
      { k: 'note', label: '说明（可空）', ph: '如：标题里没写项目名，人工核对台账确认是松岭的' },
    ],
    validate: b => {
      if (!b.action) return '请选择处置方式';
      if (b.action === 'board' && !b.boardKey) return '归入板块时必须选板块';
      return null;
    },
  },
};

/* ── 2026-12-09 税金板块：修正税种明细（金额 / 科目）──
 * 解析走文本提取，税种名和金额一般准；出问题的只有两类：税种名没配科目（unknownTax），
 * 或金额读错。后端 PUT /api/tax/prepay/:id/rows 只允许 recognized 状态改，改完 composeLines
 * 直接采用人工指定的科目 —— 这里必须提供入口，否则「请人工指定后再生成」是个死胡同。
 * 字段按行展开（t0/a0/c0、t1/a1/c1…），原始行暂存在 _rowsByRecord 里，回传时保留品目/所属期等不改的列。 */
const TAX_SUBJECT_OPTS = [
  { v: '222113', label: '222113 预交增值税' },
  { v: '222102', label: '222102 城建税' },
  { v: '222103', label: '222103 教育费附加' },
  { v: '222104', label: '222104 地方教育附加' },
  { v: '222109', label: '222109 企业所得税' },
  { v: '222105', label: '222105 印花税' },
];
const _taxRowsByRecord = new Map();
let _taxRowsCurrent = null;   // 当前打开的那条登记（确认框同一时刻只有一个，load 之后紧接着 body）
FORM_CONFIRM['tax.prepayRows'] = {
  load: rows => {
    const r = (rows && rows[0]) || {};
    const list = Array.isArray(r.rows) ? r.rows : [];
    if (!list.length) throw new Error('这条登记没有税种明细，无法修正');
    _taxRowsCurrent = String(r.id);
    _taxRowsByRecord.set(_taxRowsCurrent, list);
    const yuan = c => (Number(c || 0) / 100).toFixed(2);
    const out = [];
    list.forEach((x, i) => {
      out.push({ k: `t${i}`, label: `税种 ${i + 1}`, v: x.taxName || '' });
      out.push({ k: `a${i}`, label: `实缴金额（元）${i + 1}`, type: 'number', v: yuan(x.amountCents) });
      // 未识别时 subjectCode 为空 → 必须在这里选；已识别也允许改写
      out.push({ k: `c${i}`, label: `科目 ${i + 1}（未识别税种必选）`, ph: '请选择', opts: TAX_SUBJECT_OPTS, v: x.subjectCode || '' });
    });
    return out;
  },
  body: b => {
    const src = _taxRowsByRecord.get(String(_taxRowsCurrent || '')) || [];
    const rows = [];
    for (let i = 0; b[`t${i}`] !== undefined; i++) {
      const o = src[i] || {};
      const code = b[`c${i}`] || null;
      const name = (TAX_SUBJECT_OPTS.find(x => x.v === code) || {}).label || o.subjectName || null;
      rows.push({
        taxName: b[`t${i}`],
        itemName: o.itemName || null,
        periodFrom: o.periodFrom || null, periodTo: o.periodTo || null, payDate: o.payDate || null,
        amountCents: Math.round(Number(b[`a${i}`] || 0) * 100),
        subjectCode: code, subjectName: name,
        auxProject: o.auxProject != null ? !!o.auxProject : undefined,
      });
    }
    return { rows };
  },
  validate: b => {
    let n = 0;
    for (; b[`t${n}`] !== undefined; n++) {
      if (!String(b[`t${n}`] || '').trim()) return `第 ${n + 1} 行税种不能为空`;
      if (!(Number(b[`a${n}`] || 0) > 0)) return `第 ${n + 1} 行金额必须大于 0`;
    }
    return n ? null : '没有可修正的税种行';
  },
};

/* ── 2026-12-07 P1：凭证详情页 6 个关联动作的表单（WRITES 侧已登记同名 key） ──
 * 必须写在 FORM_CONFIRM 声明之后（const 的 TDZ：写在前面运行时直接报错）。
 * 带 load 的字段是异步取选项：askWrite 会先调 load(rows, 抽屉详情) 拿到 fields 再显示表单。
 * 金额一律按"元"输入，body 映射里 ×100 转分（后端全部收分）。
 */
FORM_CONFIRM['vouchers.linkOa'] = {
  load: async rows => {
    const row = (rows && rows[0]) || {};
    const c = await api.vouchers.linkCandidates(vid(row));
    const money = n => (Number(n || 0) / 100).toFixed(2);
    const items = (c && c.items) || [];
    // 2026-12-11（用户第 1 条）：候选可达 300 张，原生 <select> 只能滚，改为可搜索下拉。
    //   本地过滤只能看已取回的这一批，所以再挂 remote —— 输入关键词时走接口 q 重查，
    //   后端 keywordClause 支持 单号/主题/申请人 + 金额（带不带千分位都能命中）。
    const toOpt = it => ({
      v: String(it.oa_id),
      label: `${it.doc_no}｜${String(it.title || '').slice(0, 26)}｜${money(it.amount_cents)}`
        + `${Number(it.doc_remain_cents) < Number(it.amount_cents) ? `（可挂 ${money(it.doc_remain_cents)}）` : ''}`
        // 2026-12-07：候选接口里 hit/roleHit 是后端加的**驼峰**字段（SQL 列才是 snake），
        // 原来写 role_hit 永远 undefined，"类型不符"标记从来没显示过。
        + `${it.roleHit === false ? '｜类型不符' : ''}`,
    });
    const total = Number(c && c.total) || items.length;
    return [
      { k: 'oaId', label: `单据（候选 ${total} 张，按金额接近度排序）*`,
        ph: '搜索：单号 / 主题 / 申请人 / 金额', searchable: true,
        opts: items.map(toOpt),
        remote: async kw => {
          const r = await api.vouchers.linkCandidates(vid(row), { q: kw, limit: 300 });
          return ((r && r.items) || []).map(toOpt);
        },
        emptyText: '没有匹配的单据（换个单号片段或金额试试）' },
      { k: 'allocationYuan', label: '本次占用金额（元，留空＝按该单据可挂余额）', ph: '0.00', type: 'number' },
    ];
  },
  body: b => ({
    oaId: Number(b.oaId),
    allocationCents: b.allocationYuan === '' ? null : Math.round(Number(b.allocationYuan) * 100),
  }),
  validate: b => (b.oaId ? null : '请选择要关联的单据'),
};
FORM_CONFIRM['vouchers.unlinkOa'] = {
  // 2026-12-09：第三参 prefill —— 详情表里点某一行的「解绑」时，直接选中那张单据（与 2.1 表内解绑一致）
  load: (rows, d, prefill) => {
    const docs = (d && d.docs) || [];
    const pre = prefill && prefill.oaId != null ? String(prefill.oaId) : '';
    return [{ k: 'oaId', label: '已挂单据 *', ph: '请选择', v: pre,
      opts: docs.map(x => ({ v: String(x.oa_id), label: `${x.doc_no}｜${String(x.title || '').slice(0, 26)}｜占用 ${(Number(x.alloc_cents || 0) / 100).toFixed(2)}` })) }];
  },
  body: b => ({ oaId: Number(b.oaId) }),
  validate: b => (b.oaId ? null : '请选择要解绑的单据（本凭证还没挂单据时无需解绑）'),
};
FORM_CONFIRM['vouchers.unlinkInvoice'] = {
  load: (rows, d, prefill) => {
    const invs = (d && d.invoices) || [];
    const pre = prefill && prefill.invoiceId != null ? String(prefill.invoiceId) : '';
    return [
      { k: 'invoiceId', label: '已挂发票 *', ph: '请选择', v: pre,
        opts: invs.map(x => ({ v: String(x.id), label: `${x.invoice_no}｜${String(x.seller_name || '').slice(0, 18)}｜${(Number(x.total_cents || 0) / 100).toFixed(2)}` })) },
      { k: 'detachDoc', label: '同时解除单据↔发票关系（推荐）', ph: '请选择', opts: [{ v: '1', label: '是（否则下次重算会被自动补回）' }, { v: '0', label: '否，只删凭证关系' }] },
    ];
  },
  body: b => ({ invoiceId: Number(b.invoiceId), detachDoc: b.detachDoc !== '0' }),
  validate: b => (b.invoiceId ? null : '请选择要解绑的发票'),
};
FORM_CONFIRM['vouchers.oaGap'] = {
  fields: [
    { k: 'gapYuan', label: '核实差额（元）*', ph: '0.00', type: 'number' },
    { k: 'note', label: '说明（可空）', ph: '如：分包管理费按合同无单' },
  ],
  body: b => ({ cents: Math.round(Number(b.gapYuan) * 100), note: b.note || null }),
  validate: b => (Number(b.gapYuan) > 0 ? null : '差额必须大于 0（没有差额就不用登记）'),
};
FORM_CONFIRM['vouchers.oaExempt'] = {
  fields: [
    { k: 'exempt', label: '操作 *', ph: '请选择', opts: [{ v: '1', label: '声明：本凭证无流程' }, { v: '0', label: '撤销声明' }] },
    { k: 'note', label: '说明（可空）', ph: '如：银行手续费凭证，无 OA 单据' },
  ],
  body: b => ({ exempt: b.exempt === '1', note: b.note || null }),
  validate: b => (b.exempt ? null : '请选择操作'),
};
FORM_CONFIRM['vouchers.manualClose'] = {
  fields: [
    { k: 'closed', label: '操作 *', ph: '请选择', opts: [{ v: '1', label: '标记人工核实闭环' }, { v: '0', label: '撤销标记' }] },
    { k: 'note', label: '核实说明（标记闭环时必填）', ph: '写明票与凭证为什么对不上、依据是什么' },
  ],
  body: b => ({ closed: b.closed === '1', note: b.note || '' }),
  validate: b => {
    if (!b.closed) return '请选择操作';
    if (b.closed === '1' && String(b.note || '').trim().length < 2) return '标记闭环必须填写核实说明（至少 2 个字）';
    return null;
  },
};

/* 2026-12-09：形式发票（设置页）。项目下拉取白名单快照（含工作台不跑的 5 个电力主体），
 * 科目下拉取本地 NCC 成本费用科目（348 个，末级才可选）；两者都不连易税（只读桥接已 deny 外部）。 */
// 2026-12-10（方案 A）：重新回写（五步，经网关带补偿）。
// 2026-12-14（用户第 2 条）：去掉「只预演 / 真执行」选择 —— 用户明确「重新回写取消选择，不需要只预演」。
//   确认框照旧弹（五步会真改易税，必须让人看到目标期间/号），但点「确认」就是真执行。
//   预演能力没丢：后端 apply:false 仍可用，只是界面上不再给这个岔路。
// 2026-12-14（用户第 3 条）：F-382 是启发式判断，两种真实情况它分不出来 ——
//   ① 发票真被改挂到另一张凭证（必须人工处理）；② 本凭证在 NCC 被重排过号，旧号恰好被另一张凭证占用（本票与它无关）。
//   ②只有人知道，所以给一档显式确认；默认仍阻断，勾了才把"那另一张凭证与本票无关"的判断传到后端。
FORM_CONFIRM['vouchers.rewrite'] = {
  fields: [
    { k: 'relink', label: '易税现值指向另一张现存凭证时', v: 'block', opts: [
      { v: 'block', label: '不改易税号（默认）：已认证/已验收票登记「已核实对应关系，按现有情况回写」；其余票照旧阻断' },
      { v: 'force', label: '我已核实与本票无关（仅凭证号历史变更），强制改回本票号' },
    ] },
  ],
  body: b => ({ apply: true, trigger: 'ui', confirmRelink: String(b.relink || 'block') === 'force' }),
  validate: b => (['block', 'force'].includes(String(b.relink || 'block')) ? null : '请选择易税现值指向另一张凭证时的处理方式'),
};
// 2026-12-15：批量重新回写沿用同一档确认（默认阻断 / 已核实与本票无关才能强制改回），勾选筛选与 id 列表见 Vouchers.js#
//   writes 与 BODY_OF['vouchers.rewriteBatch']。
FORM_CONFIRM['vouchers.rewriteBatch'] = FORM_CONFIRM['vouchers.rewrite'];

// 2027-01-02：全量重拉的后台进度（GET /api/v3/vouchers/refresh-period/status）——
//   _page.js 在全量后台运行期间每 2 秒轮询一次，把「第 X/N 张 · 当前凭证」打到顶部横幅。
export const refreshPeriodStatus = () => get('/api/v3/vouchers/refresh-period/status');

// 2026-12-14（用户第 1 条）｜2027-01-02 范围化：原「重拉本月」单月表单升级为区间/全量选择——
//   默认 上月 ~ 本月（月初补上月是最高频场景），可改成任意月份区间（含首尾、可跨年）、勾全量、
//   或只重拉某一个项目账簿。旧单月用法等价于把起止填成同一个月。
FORM_CONFIRM['vouchers.refreshPeriod'] = {
  load: () => {
    const d = new Date();
    const ym = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`;
    const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    return [
      { k: 'mode', label: '重拉范围 *', ph: '请选择',
        opts: [
          { v: 'range', label: '月份区间（含首尾，可跨年）' },
          { v: 'all', label: '全量（本地全部期间的凭证，后台运行约 10 分钟，完成会提示）' },
        ] },
      // 2027-01-02：选「全量」时起止月份没有意义，showIf 控制显隐（_page.js#fieldVisible）
      { k: 'periodFrom', label: '起始期间（年-月）', v: ym(prev), ph: '如 2026-12',
        showIf: fs => String((fs.find(x => x.k === 'mode') || {}).v || 'range') !== 'all' },
      { k: 'periodTo', label: '结束期间（年-月）', v: ym(d), ph: '如 2027-01',
        showIf: fs => String((fs.find(x => x.k === 'mode') || {}).v || 'range') !== 'all' },
      { k: 'book', label: '账簿（可空＝全部）', v: '', ph: '空＝范围内所有账簿；只重拉一个项目时填该账簿代号（见设置页账簿列表）' },
    ];
  },
  body: b => {
    const all = String(b.mode || 'range') === 'all';
    return { apply: true, trigger: 'ui', all,
      periodFrom: String(b.periodFrom || '').trim(), periodTo: String(b.periodTo || '').trim(),
      book: String(b.book || '').trim() || null };
  },
  validate: b => {
    if (String(b.mode || 'range') === 'all') return null;
    const ok = s => /^\d{4}-\d{2}$/.test(String(s || '').trim());
    if (!ok(b.periodFrom) || !ok(b.periodTo)) return '期间必须写成 年-月，如 2026-12';
    const n = s => Number(String(s).trim().slice(0, 4)) * 100 + Number(String(s).trim().slice(5, 7));
    if (n(b.periodFrom) > n(b.periodTo)) return '起始期间不能晚于结束期间';
    return null;
  },
};

FORM_CONFIRM['settings.formInvoice'] = {
  load: async () => {
    const [pj, sj] = await Promise.all([get('/api/settings/form-invoice/projects'), get('/api/settings/form-invoice/subjects')]);
    const projects = (pj && pj.common) || [];
    const subs = (sj && sj.items) || [];
    return [
      // 2026-12-10：真写接通。默认「只预演」，选真建票即视为已核对（票建成易税侧删不掉）
      { k: 'mode', label: '执行方式 *', ph: '请选择',
        opts: [
          { v: 'preview', label: '只预演（算计划，不写易税）' },
          { v: 'apply', label: '真建票并提交（写易税，票建成不可删：期间/凭证号/金额我先核对过）' },
        ] },
      { k: 'projectId', label: `易税项目 *（白名单 ${projects.length} 个）`, ph: '请选择',
        opts: projects.map(p => ({ v: String(p.proId), label: `${p.proName}${p.company ? '｜' + p.company : ''}${p.book ? '｜' + p.book : '（工作台不跑）'}` })) },
      { k: 'amountYuan', label: '形式发票金额（元，红字填负数）*', ph: '0.00', type: 'number' },
      { k: 'period', label: '期间（年-月，如 2026-11）*', ph: '2026-11' },
      { k: 'bookNo', label: '凭证号（数字）*', ph: '12', type: 'number' },
      { k: 'subjectCode', label: `成本费用科目 *（${subs.length} 个）`, ph: '请选择（可键盘输入筛选）',
        opts: subs.map(s => ({ v: String(s.code), label: `${s.code} ${s.path || s.name || ''}` })) },
      { k: 'date', label: '开票日期（如 2026-11-30，留空＝今天）', ph: '' },
    ];
  },
  // 2026-12-10：真写已接通（localwrite/form_invoice.js#create 的 apply 分支）。
  //   apply 只在选「真建票」时给 true；trigger:'ui' 是 dispatch.js 接管该路径的闸门（不带就落 403 writeDenied）。
  body: b => ({ projectId: b.projectId, amountYuan: b.amountYuan, period: b.period, bookNo: b.bookNo,
    subjectCode: b.subjectCode, date: b.date || null, apply: b.mode === 'apply', trigger: 'ui' }),
  validate: b => {
    if (!b.mode) return '请选择执行方式（只预演 / 真建票）';
    if (!b.projectId) return '请选择易税项目';
    if (!Number(b.amountYuan)) return '金额不能为 0（红字票填负数）';
    if (!/^\d{4}-\d{2}$/.test(String(b.period || '').trim())) return '期间要 2026-11 这种格式';
    if (!/^\d{1,6}$/.test(String(b.bookNo || '').trim())) return '凭证号填数字，如 12';
    if (!b.subjectCode) return '请选择成本费用科目';
    if (b.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date).trim())) return '日期要 2026-11-30 这种格式';
    return null;
  },
};

/* ── 2026-12-07 P2：OA / 待判页 5 个本地写的表单 ──
 * 后端 backend/localwrite/oa.js|pending.js 都要求 apply===true 且各自需要业务入参
 * （金额 / 是否需票 / 归属项目），前端原来既没表单也没 apply，点下去直接 400。
 * 这里补齐：表单字段 + body 映射（apply:true 在 fc.body 里给）。
 * 归属项目的 4 个可选项与 transfer.docs.decide 保持同一口径（config/rules 的 4 个在册账簿）。
 */
FORM_CONFIRM['oa.setAmount'] = {
  fields: [
    { k: 'amountYuan', label: '金额（元）*', ph: '0.00', type: 'number' },
    { k: 'force', label: '单据已有金额时', ph: '请选择', opts: [{ v: '0', label: '不改（已有金额会被拒绝）' }, { v: '1', label: '强行覆盖原金额' }] },
  ],
  body: b => ({ amountYuan: Number(b.amountYuan), force: b.force === '1', apply: true }),
  validate: b => (Number(b.amountYuan) > 0 ? null : '金额必须大于 0'),
};
FORM_CONFIRM['oa.needInvoice'] = {
  fields: [
    { k: 'need', label: '是否需要发票 *', ph: '请选择', opts: [{ v: 'true', label: '需要发票' }, { v: 'false', label: '不需要发票' }, { v: 'auto', label: '恢复按科目自动判定' }] },
    { k: 'note', label: '说明（可空）', ph: '如：工资表无票' },
  ],
  body: b => ({ need: b.need === 'auto' ? 'auto' : (b.need === 'true'), note: b.note || null, apply: true }),
  validate: b => (b.need ? null : '请选择是否需票'),
};
FORM_CONFIRM['oa.markNotApplicable'] = {
  fields: [{ k: 'reason', label: '原因（可空）', ph: '如：小额手续费，不入闭环' }],
  body: b => ({ reason: b.reason || null, apply: true }),
};
FORM_CONFIRM['oa.noAction'] = {
  fields: [{ k: 'note', label: '说明（可空，建议写一句）', ph: '如：金额 1 分尾差，已按发票 3131.77 记账，不再跟踪' }],
  body: b => ({ note: b.note || null, apply: true }),
};
FORM_CONFIRM['pending.judge'] = {
  fields: [
    { k: 'project', label: '归属项目 *', ph: '请选择', opts: [
      { v: 'proj_a', label: '松岭' }, { v: 'proj_c', label: '梅园' }, { v: 'proj_e43', label: '枫林' }, { v: 'proj_b', label: '竹溪' }] },
    { k: 'processType', label: '流程类型（可空，不填沿用原值）', ph: '' },
  ],
  body: b => ({ project: b.project, processType: b.processType || null, apply: true }),
  validate: b => (b.project ? null : '请选择归属项目'),
};
FORM_CONFIRM['pending.ignore'] = {
  fields: [{ k: 'note', label: '忽略原因（可空）', ph: '如：申请人误提交给我' }],
  body: b => ({ note: b.note || null, apply: true }),
};

/* 2026-12-07 P5：一键发起四类。
 * 项目下拉从 /api/reimb/precheck 现取（该接口同时真探 9222 + 查脚本齐不齐）——一次请求既建表单
 * 又完成预检，与 2.1「打开面板就自动预检」同一体验。预检不过不拦（用户可能正要启动 Chrome），
 * 只把结论写在确认框的错误行里，让他在点之前自己判断。
 * 类别默认四类全跑（2.1 顶部「一键发起 4 类」也是全勾）；本轮已打卡的类别由后端 skipDone:true 跳过。
 */
/* 2026-12-14（用户第 2 条）：一键四类改成跨项目 —— 一次点跑 N 个项目 × 4 类。
 * 项目清单来自 /api/reimb/precheck（同时真探 9222 + 查脚本齐不齐），缓存在 _runAllProjects
 * 供 body() 拼 depts；确认框只给三档范围，不做 16 个复选框（字段渲染只支持 select）。
 *   全部项目   ：rules.start.projects 全跑（含未实跑验证的泽林/竹溪，内部按任意项目版脚本）
 *   已验证项目 ：只跑 verified:true（松岭 / 梅园新岭）—— 想稳的时候用这档
 *   指定项目   ：单项目，兼容原来的一类一类补跑
 * skipDone 默认 false：OA 汇总选单本身就只列未汇总子单，前端再按「本轮已发起」跳过只会漏单
 * （2026-12-14 梅园 12-06 的 LXFYBXD(YS)2026120042 就是被 11-29 的打卡挡掉的）。
 */
let _runAllProjects = [];
FORM_CONFIRM['reimb.runAll'] = {
  fields: [
    { k: 'scope', label: '发起范围', ph: '请选择', opts: [] },
    { k: 'dept', label: '指定项目（范围=指定项目 时才用）', ph: '请选择', opts: [] },
    { k: 'exclude', label: '排除单据编号（可空，逗号分隔）', ph: '如 2026050041,2026050042' },
  ],
  body: b => {
    const scope = String(b.scope || 'all');
    const ps = _runAllProjects || [];
    let depts = [];
    if (scope === 'all') depts = ps.map(p => p.dept);
    else if (scope === 'verified') depts = ps.filter(p => p.verified).map(p => p.dept);
    else depts = [String(b.dept || '').trim()].filter(Boolean);
    return {
      trigger: 'ui', apply: true, skipDone: false, operator: 'web',
      depts, exclude: String(b.exclude || '').trim() || null,
    };
  },
  validate: b => {
    const scope = String(b.scope || 'all');
    if (scope === 'one' && !String(b.dept || '').trim()) return '范围选了「指定项目」，请选项目';
    if (scope !== 'one' && !(_runAllProjects || []).length) return '没读到项目清单，请先取消重开本框（会重新预检）';
    return null;
  },
  load: async () => {
    const d = await api.reimb.precheck({});
    const ps = Array.isArray(d && d.projects) ? d.projects : [];
    _runAllProjects = ps;
    const opts = ps.map(p => ({ v: p.dept, label: `${p.dept}｜${p.name || ''}${p.verified ? '' : '（未实跑验证）'}` }));
    const bad = ((d && d.checks) || []).filter(c => !c.ok).map(c => `${c.what}：${c.text}`);
    if (bad.length) {
      // 走 fields 的 label 太窄，借 ph 塞不下整段；直接抛出让 formError 显示完整原因
      throw new Error('检查没通过 —— ' + bad.join('；') + '。请先确认 Chrome 已启动并登录，再关闭重开本窗口。');
    }
    const def = (d && d.dept) || (opts[0] && opts[0].v) || '';
    const verifiedN = ps.filter(p => p.verified).length;
    return [
      { k: 'scope', label: '发起范围', ph: '请选择', v: 'all', opts: [
        { v: 'all', label: `全部项目（${ps.length} 个 × 4 类 = ${ps.length * 4} 项，串行约 ${ps.length * 4 * 1}-${ps.length * 4 * 2} 分钟）` },
        { v: 'verified', label: `仅已验证项目（${verifiedN} 个 × 4 类 = ${verifiedN * 4} 项）` },
        { v: 'one', label: '指定项目（1 个 × 4 类）' },
      ] },
      { k: 'dept', label: '指定项目（范围=指定项目 时才用）', ph: '请选择', opts, v: def },
      { k: 'exclude', label: '排除单据编号（可空，逗号分隔）', ph: '如 2026050041,2026050042', v: '' },
    ];
  },
};

export const DECISION_CONFIRM = {
  'oa.verifyAmount': { note: true, decisions: null, noteHint: '核实说明（必填，至少 2 个字）',
    notePlaceholder: '如：申请 2 万实批 1 万，凭证按批准额记账无误' },
  'oa.exceptionResolve': { note: true, decisions: [
    { key: 'waived', label: '差额无需发票（不再补票，按发票金额记账结单）' },
    { key: 'deferred', label: '后续补票（先按现票入账，剩余留流程待补）' },
    { key: 'carry', label: '多出票额结转下期（本期单据闭环，凭证挂待关联）' },
    { key: 'ack', label: '仅人工核实留痕（不改闭环）' }, { key: 'cancel', label: '撤销已有定性' },
  ], noteHint: '说明（选「差额无需发票 / 后续补票 / 结转下期」时必填）',
    notePlaceholder: '如：差额 0.01 为四舍五入尾差，按发票金额记账' },
};

/** OA 单据 id：OA 清单行 / 异常明细行（object_id）两种形状都认 */
function oaDocId(r) {
  return pickId(r, 'oaId', 'oa_id', 'object_id', 'objectId', 'id');
}
function pickId(r, ...keys) {
  for (const k of keys) { const v = r && r[k]; if (v != null && v !== '') return v; }
  return '';
}

/** 2026-12-03 第 7 批：先预演再确认的动作（当前只有生成转账凭证） */
export const PREVIEW_CONFIRM_KEYS = new Set(['transfer.voucher']);

/** 2026-12-07 P5：需要在确认框里选文件的动作（PDF 上传）。
 *  为什么不用 FORM_CONFIRM 描述：file input 不能 v-model，值是 File 对象数组而不是字符串，
 *  由 _page.js 单独收集（pickedFiles）并随 body.files 传给 WIRED_LOCAL。 */
export const FILE_CONFIRM_KEYS = new Set(['invoices.uploadOaTicket', 'invoices.uploadVoucherTicket', 'tax.prepayUpload']);

/** 生成转账凭证的预演（POST 同路径，apply 不传 = 只推演） */
export async function previewTransferVoucher(rows) {
  const body = BODY_OF['transfer.voucher'](rows || []);
  return request('/api/transfer/voucher-plan', { method: 'POST', body });
}

/* ── 2026-12-03 第 8 批：候选刷新（后台任务型） ──
 * 后端 api/dispatch.js 要求 body.trigger==='ui' 才接管这两条路径（否则一律 403）——这是防
 * "跑一次测试就真抓一次 OA"的闸门，前端必须带上。干跑不带 apply：只拿说明 + 当前计数 + 上次结果。
 */
export const INFO_CONFIRM_KEYS = new Set(['transfer.refresh', 'reserve.refresh', 'transfer.comm']);

/** 候选刷新干跑（不抓取、不写文件）：withIssued 只对 reserve.refresh 有意义 */
export async function previewRefresh(key, withIssued) {
  const d = WRITES[key];
  if (!d) throw new ApiError('bad', 0, `未登记的刷新动作：${key}`);
  const body = { trigger: 'ui' };
  if (key === 'reserve.refresh' && withIssued) body.withIssued = true;
  return request(d.path({}), { method: d.method, body });
}

/** 建批次干跑：拿明细与合计金额给确认框显示，避免用户盲输金额。extra 用于带上发起日期等可选入参 */
export async function previewBatch(key, rows, extra) {
  const d = WRITES[key];
  if (!d || !BODY_OF[key]) throw new ApiError('bad', 0, `未登记的批次动作：${key}`);
  const body = { ...BODY_OF[key](rows || []), ...(extra || {}) };
  return request(d.path((rows && rows[0]) || {}), { method: d.method, body });
}

/** 下载服务端生成的二进制文件（xlsx）。需要带 token，所以不能直接用 <a href>。 */
export async function downloadFile(path, query, fallbackName) {
  const url = path + queryString(query || {});
  let r;
  try { r = await fetch(url, { headers: authHeaders(), credentials: 'same-origin', cache: 'no-store' }); }
  catch (e) { throw new ApiError('network', 0, '连接不上工作台服务，请确认服务已启动', { path, method: 'GET' }); }
  if (!r.ok) throw new ApiError(r.status === 403 ? 'forbidden' : 'server', r.status, `导出失败（状态码 ${r.status}）`, { path, method: 'GET' });
  const blob = await r.blob();
  const cd = r.headers.get('content-disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  downloadBlob(m ? decodeURIComponent(m[1]) : (fallbackName || 'export.xlsx'), blob);
  return { ok: true, bytes: blob.size };
}

/* ── 2026-12-07 P4：导出发票票面 PDF ──
 * 2.1 是「台账里勾选 → 导出票面原件」，一票一页、240×140mm。后端 localwrite/invoices_misc
 * 生成后由 dispatch 直接以附件下发（响应体即 PDF），所以这里要绕过 JSON 解析走 blob。
 * 不传 ids 时按账簿导全部（2.1 同口径：没勾选就导当前账簿）。 */
export async function downloadTickets(ids, book) {
  const arr = (ids || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  const path = '/api/invoices/print-tickets';
  const body = arr.length ? { ids: arr, apply: true } : { book: book || null, apply: true };
  let r;
  try {
    r = await fetch(path, { method: 'POST', headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify(body), credentials: 'same-origin', cache: 'no-store' });
  } catch (e) {
    throw new ApiError('network', 0, '连接不上工作台服务，请确认服务已启动', { path, method: 'POST' });
  }
  if (!r.ok) {
    let msg = `生成票面失败（状态码 ${r.status}）`;
    try { const j = await r.json(); if (j && j.error && j.error.message) msg = j.error.message; } catch (e) { /* 非 JSON */ }
    throw new ApiError(r.status === 403 ? 'forbidden' : (r.status >= 500 ? 'server' : 'bad'), r.status, msg, { path, method: 'POST' });
  }
  const blob = await r.blob();
  const cd = r.headers.get('content-disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  downloadBlob(m ? decodeURIComponent(m[1]) : '发票票面', blob);
  return { ok: true, bytes: blob.size, count: arr.length || null };
}

/* ── 2026-12-25：审批视图打印（凭证附件用） ──
 * OA 流程「单据」列表「打印视图」列：点「打印」后新窗口打开 print-view.html，由它调用这里换取一次性票据地址
 * （POST /api/oa/docs/:oaId/print-view?ticket=1 → { url, fileName, pages, scale }）；弹窗跳到该地址用浏览器原生
 * PDF 查看器打开（241×139.7mm 横向，借款/转账/收工程款/付款自动缩放为 1 页，开票明细 ≤5 行 1 页、>5 行多页），
 * 随后由工作台页面调起打印对话框确认。后端用无头 Chrome 生成（不占用 9222 浏览器），不再下载 PDF 文件。 */
export async function createPrintViewTicket(oaId, kind) {
  const id = Number(oaId);
  // 2026-12-25：项目计息板块的计息表打印走专用接口（单据在 v3_oa_interest_doc，不在 oa_document）
  const path = kind === 'interest'
    ? `/api/v3/oa-interest/docs/${e(id)}/print-view?ticket=1`
    : `/api/oa/docs/${e(id)}/print-view?ticket=1`;
  if (!Number.isInteger(id) || id <= 0) throw new ApiError('bad', 400, '这一行没有单据主键，无法打印审批视图', { path, method: 'POST' });
  let r;
  try {
    r = await fetch(path, { method: 'POST', headers: { ...authHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({}), credentials: 'same-origin', cache: 'no-store' });
  } catch (err) {
    throw new ApiError('network', 0, '连接不上工作台服务，请确认服务已启动', { path, method: 'POST' });
  }
  if (!r.ok) {
    let msg = `生成打印视图失败（状态码 ${r.status}）`;
    try { const j = await r.json(); if (j && j.error && j.error.message) msg = j.error.message; } catch (err) { /* 非 JSON */ }
    throw new ApiError(r.status === 403 ? 'forbidden' : (r.status >= 500 ? 'server' : 'bad'), r.status, msg, { path, method: 'POST' });
  }
  let j = null;
  try { j = await r.json(); } catch (err) { j = null; }
  const data = j && j.ok === true && j.data ? j.data : j;
  if (!data || !data.url) throw new ApiError('server', 500, '生成打印视图失败：服务端没有返回打印地址', { path, method: 'POST' });
  return { url: data.url, fileName: data.fileName || '审批视图', pages: data.pages || null, scale: data.scale || null };
}

/* ── 2026-12-03 第 2 批：凭证草稿编辑（本地库写，不经网关；后端 localwrite/vouchers.js 已实现） ──
 * 这三个动作只改 3.0 自己的 voucher_draft / voucher_bind，不连 NCC/易税，和"外部写网关"是两类。
 * 调用方（VoucherEditor 组件）必须先看 writeInfo.readOnly，只读时按钮禁用。 */
export async function saveDraft(id, body) {
  return request(`/api/vouchers/drafts/${id}`, { method: 'PUT', body: { ...body, apply: true } });
}
export async function cancelDraft(id, reason) {
  return request(`/api/vouchers/drafts/${id}/cancel`, { method: 'POST', body: { apply: true, reason: reason || 'web' } });
}
export async function bindDraft(id, pk) {
  return request(`/api/vouchers/drafts/${id}/bind`, { method: 'POST', body: { pk: String(pk || ''), apply: true } });
}
/** 2026-12-07 P4：草稿重新生成（2.1 regenerateDraft）。apply=false 只算不动，用来先给用户看差异。 */
export async function regenerateDraft(id, apply) {
  return request(`/api/vouchers/drafts/${id}/regenerate`, { method: 'POST', body: { apply: apply === true } });
}
/**
 * 2026-12-27：草稿人工切换口径（转账增减资金 / 材料结算↔冲借款 / 借款内行↔外埠 / 借款甲方代付）。
 * 后端 localwrite/voucher_switch.js，规则在 config/rules/voucher-switch.json；apply:true 才落库。
 */
export async function switchDraft(id, kind, opts) {
  return request(`/api/vouchers/drafts/${id}/switch`, { method: 'POST', body: { kind, apply: true, ...(opts || {}) } });
}
/**
 * 2026-12-11：草稿辅助档案现查补档（照 2.1 的「保存时现查 + 近似候选人工认领」）。
 * 后端 localwrite/aux_lookup.js 三级兜底（本地 ncc_ref → skill 已用档案 → 现查 NCC 子进程），
 * apply:true 时精确同名才回写 ncc_ref；只有近似时返回 error.candidates，由人在抽屉里点选，绝不自动采用。
 * 传 { draftId } 只补这张草稿；传 { names:[{kind,name}] } 补指定档案。
 */
export async function auxFillDraft(draftId, body) {
  const b = { trigger: 'ui', apply: true, operator: 'web', ...(body || {}) };
  if (!b.names) b.draftId = draftId;
  return request('/api/settings/aux-fill', { method: 'POST', body: b });
}

export function writeDesc(key) {
  const d = WRITES[key];
  if (!d) throw new Error('未登记的写动作：' + key);
  return d;
}

const rowIdOf = r => (r && (r.oaId ?? r.oa_id ?? r.id ?? r.voucherId ?? r.draftId ?? r.pk_voucher)) ?? null;

/**
 * 执行写动作。
 * - 只读期（state.readOnly !== false）：直接抛 blocked_local，不发请求。
 * - GATEWAY_KEYS 里的 key：经 /api/v3/gateway/submit 真正提交（outbox/状态机/回读校验）。
 * - 其余 key（本地库写入）：按 2.1 原 URL 发请求；3.0 暂未实现，会被网关 403（诚实失败，不假装成功）。
 */
export async function performWrite(key, rows, body, state) {
  const d = writeDesc(key);
  if (!shouldSendWrite(state)) {
    throw new ApiError('blocked_local', 0, (state && state.hint) || '', { method: d.method, path: d.path((rows && rows[0]) || {}) });
  }
  // 2026-12-03：5 个"后端已实现、前端原路径不通"的动作改接真实接口（见 WIRED_LOCAL 上方说明）
  // 2026-12-07 P5：WIRED_LOCAL 的动作现在可以吃 (rows, body) —— 一键四类要带项目/排除单据。
  // 已有 5 个都不看参数，忽略多余实参不影响行为。
  if (WIRED_LOCAL[key]) return [await WIRED_LOCAL[key](rows, body)];
  if (GATEWAY_KEYS.has(key)) {
    const ids = (rows && rows.length ? rows : []).map(rowIdOf).filter(x => x != null && x !== '').map(String);
    const r = await api.v3.gatewaySubmit(key, ids);
    return [r];
  }
  // 入参由勾选行整体推导的动作（预检/批量打印/按票号查/建批次）：只发一次，不对每行重复发。
  // 2026-12-03 第 5 批：允许用 body 覆盖推导值——建批次要带 apply:true + confirm（合计金额），
  // 这两个值来自确认框，不能写死在 BODY_OF 里。
  if (BODY_OF[key]) {
    const payload = { ...BODY_OF[key](rows || []), ...(body || {}) };
    return [await request(d.path((rows && rows[0]) || {}), { method: d.method, body: payload })];
  }
  const targets = rows && rows.length ? rows : [{}];
  const results = [];
  for (const r of targets) results.push(await request(d.path(r), { method: d.method, body: body || {} }));
  return results;
}
