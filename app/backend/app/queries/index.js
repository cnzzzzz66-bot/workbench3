/**
 * 3.0 读模型总入口（P3）：每个 2.1 GET 接口对应一个只读查询函数。
 *   - 状态类（待办/总览/单据/闭环/异常）：./workbench（P2 规则现算，不落库）
 *   - 其余：3.0 原生查询模块（services/ 业务服务、repositories/ 仓储、read-models/ 读模型、support/ 只读支持层）
 * 约定：参数校验错误抛 {code:'PARAM_INVALID'}，查无抛 {code:'NOT_FOUND'}；金额一律整数分。
 */
const { rt } = require('./_runtime');
const W = require('./workbench');
const IM = require('./invoiceMatch');
const CFG = require('./support/config');
const TR = require('./services/transferService');
const RS = require('./services/reserveService');
const PEND = require('./services/pendingService');
const FIS = require('./services/formInvoiceService');
const FIMS = require('./services/formInvoiceManualService');
const INVQ = require('./read-models/invoiceQuery');
const ACC = require('./services/acceptService');
const PUL = require('./services/poolUploadService');
const VQ = require('./read-models/voucherQuery');
const VDS = require('./services/voucherDraftService');
const YAS = require('./services/yishuiActionService');
const OTR = require('./services/oaTodoReimbService');
const NSV = require('./services/nccSessionService');
const AH = require('./services/auxHealthService');
const AUD = require('./repositories/auditRepo');
const DATE = require('./support/date');
const XLSX = require('./support/xlsx');
const YCM = require('./support/yishuiCostMap');
const SET = require('./settings');
const SYNC = require('./sync');
const PRE = require('./precheck');
const FIN = require('./finance');
const CMP = require('./compare');
const CLO = require('./closing');
const dbm = require('../../repo/db');
const N = require('../../domain/rules');

const err = (code, message, extra) => Object.assign(new Error(message), { code }, extra || {});
const cfg21 = () => CFG;
const defBook = () => cfg21().defaultBook();
const inScopeBook = (b) => cfg21().assertInScope(b || defBook());
const posId = (v, name) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw err('PARAM_INVALID', `${name} 非法`); return n; };
const READONLY_NOTE = '此查询只返回本地已有数据，不连接 NCC / 易税 / OA' ;

// ---------------- 健康 / 元数据 ----------------
function health() {
  const h = SET.health({ probe: false });
  h.readOnly = true; h.network = null; h.networkNote = '不探测外部网络（仅返回本地状态）';
  // 2026-12-03 P8：前端 lib/guard.js#writeState 需要 health.externalWrite 判定写权。
  // 此前这里没有该字段 → writeState 把 hRO 恒判为 true → 全站写按钮（含「立即同步」）恒 disabled，
  // performWrite 直接抛 blocked_local。外部写配置本就由 config/app.json#externalWrite 唯一决定，
  // 这里原样透出（不改其值），只补齐前端早就依赖的字段。
  h.externalWrite = rt().cfg.app.externalWrite;
  return h;
}
function metaProjects() {
  const items = (rt().cfg.books.books || []).filter(b => b.inScope).map(b => ({ key: b.key, label: b.label, fullName: b.project || b.label, fiscalYears: b.fiscalYears || [] }));
  return { items, total: items.length, defaultKey: items.length ? items[0].key : null };
}

/**
 * 2026-12-02：transfer/reserve 候选 GET 展示合并（db/migrations/0005_transfer_reserve_override.sql
 * 顶部注释登记的遗留缺口）。
 *
 * 背景：legacy/services/transferService.js#candidates / reserveService.js#candidates
 * 是只读移植层（勿手改），它们读的 override/manual 仍是旧的 workbench2/data/*.json 文件；
 * 但 localwrite/transfer.js / reserve.js 的写接口（前端"确认提交"按钮真正落地的路径）
 * 写的是 3.0 自己的 v3_transfer_override / v3_transfer_manual / v3_reserve_override 表
 * （见 0005 迁移）。两边物理不通——写了新表、候选列表却还在读旧 JSON，等于白写。
 *
 * 修法：不碰移植层文件，在这层（3.0 改写层）对移植层返回结果做二次合并，3.0 新表
 * 优先于旧 JSON 覆盖结果（因为新表是当前真正生效的写路径）。
 *
 * 这三张表不登记在 repo/readRepo.js 的 v3_ 只读视图白名单里（和 v3_write_batch /
 * v3_write_throttle 同类——写层自己的内部状态，不是给只读查询层统一暴露的对象），
 * 所以不用 rt().repo，另开一个短生命周期只读连接查完即关，与 localwrite/_core.js
 * 的连接方式对等但只读。
 */
function withTransferReserveDb(fn) {
  const db = dbm.open(rt().cfg, { write: false });
  try { return fn(db); } finally { try { db.close(); } catch (e) { /* ignore */ } }
}

/** 用 v3_transfer_manual 补齐移植层旧 JSON 没有的手工候选行（按 id 去重，新表优先） */
function mergeTransferManual(items, db) {
  const rows = db.prepare('SELECT * FROM v3_transfer_manual').all();
  if (!rows.length) return items;
  const have = new Set(items.map(x => x.id));
  const extra = rows.filter(r => !have.has(r.id)).map(r => ({
    id: r.id, sourceType: r.source_type, sourceDoc: r.source_doc, sourceUnit: r.source_unit, sourceCreate: r.source_create,
    period: r.period, project: null, projectLabel: r.project_label, projectRowName: '', kind: r.kind,
    amountCents: r.amount_cents, baseCents: r.base_cents, taxCents: r.tax_cents, formula: r.formula, summary: r.summary,
    depositMonth: r.deposit_month, detail: r.detail_json ? JSON.parse(r.detail_json) : {}, alreadyIssued: null,
    month: String(r.deposit_month || ''), status: 'pending', issuedDocNo: null, suspectNote: null, manual: false, skipped: false, voucherDraftId: null,
  }));
  return items.concat(extra);
}

/** 用 v3_transfer_override 覆盖候选的月份/摘要/状态（新表优先于移植层旧 JSON 的覆盖结果） */
function mergeTransferOverride(items, db) {
  const rows = db.prepare('SELECT * FROM v3_transfer_override').all();
  if (!rows.length) return items;
  const ov = new Map(rows.map(r => [r.candidate_id, r]));
  return items.map(it => {
    const o = ov.get(it.id);
    if (!o) return it;
    const status = o.status || it.status;
    return {
      ...it,
      month: o.month != null ? String(o.month) : it.month,
      summary: o.summary || it.summary,
      status,
      issuedDocNo: status === 'issued' ? (o.doc_no || it.issuedDocNo || '人工确认') : it.issuedDocNo,
      manual: status === 'issued',
      skipped: status === 'skip',
      // 2026-12-03 P9 §2.3：人工处置的理由也要能展示（表里本来就有 note 列，之前没透传）。
      // suspectNote 来自候选文件的自动判重（同期同项目金额不等），overrideNote 来自人工标记，
      // 两者分开保留，前端按状态决定显示哪条。
      overrideNote: o.note || null,
      // 2026-12-03 §2.2 清理：这里原来写过一份 confidence 赋值，但会被 transferCandidates()
      // 主函数最后统一的 .map() 完全覆盖（那里才是真正生效的压制逻辑，见该函数内注释）。
      // 两处结果本来就一致，这份是死代码，审计后删除，不改变任何行为。
    };
  });
}

/** 用 v3_reserve_override 覆盖备用金候选的状态/备注（按 candidate_id + doc_no，新表优先） */
function mergeReserveOverride(c, db) {
  const rows = db.prepare('SELECT * FROM v3_reserve_override').all();
  if (!rows.length || c.empty) return c;
  const byCand = new Map();
  for (const r of rows) {
    if (!byCand.has(r.candidate_id)) byCand.set(r.candidate_id, []);
    byCand.get(r.candidate_id).push(r);
  }
  const items = c.items.map(v => {
    const ovRows = byCand.get(v.id);
    if (!ovRows || !ovRows.length) return v;
    const whole = ovRows.find(r => !r.doc_no);
    if (whole && whole.status) {
      const status = whole.status;
      return { ...v, status, skipped: status === 'skip', note: whole.note || v.note };
    }
    const skipDocs = new Set(ovRows.filter(r => r.doc_no && r.status === 'skip').map(r => r.doc_no));
    if (!skipDocs.size) return v;
    const docs = (v.docs || []).filter(d => !skipDocs.has(d.docNo));
    if (docs.length === (v.docs || []).length) return v;
    const total = docs.reduce((s, x) => s + x.amountCents, 0);
    return { ...v, docs, docCount: docs.length, totalCents: total, amountCents: total };
  });
  const pending = items.filter(x => x.status === 'pending');
  return { ...c, items, counts: { ...c.counts, pending: pending.length, pendingDocs: pending.reduce((s, x) => s + x.docCount, 0), pendingCents: pending.reduce((s, x) => s + x.totalCents, 0) } };
}

// ---------------- 财务看板 / 比对 / 结转 ----------------
/**
 * 2026-12-02：financeQuery.board（只读移植层，勿手改）里固定科目（640301/6602/6603/6801）的
 * 分组标签直接用了原始 subject_name（形如"税金及附加\主营业务税金及附加"，反斜杠是 NCC 科目路径
 * 的原始分隔符），没有像 5501 开头的科目那样做层级切分或调用 domain/rules/subjectRole#subjectLabel
 * 格式化。apDetail（应付账款明细）的 name 同样直接取自 subject_name，有同样的问题。
 * 在这层（3.0 改写层）统一清理，不碰移植层文件。
 */
function cleanCostGroupLabel(label) {
  const s = String(label || '');
  if (!s.includes('\\')) return s;
  return N.subjectRole.subjectLabel(s, s, rt().cfg.rules) || s;
}
/**
 * 2026-12-08 财务看板 v2（一屏多卡）：在 financeQuery.board 的 5 个余额卡之外，补齐
 * 资金 / 应收 / 应付汇总 / 税金结构 / 已承担税金 / 预缴 / 待认证 / 待办风险 / 数据体检。
 *
 * 约束：
 *   1. 只读 v3_ncc_balance / v3_ncc_balance_aux / v3_ncc_voucher_(active|line_active) /
 *      v3_invoice / v3_voucher_draft / v3_exception_item，不写库、不连外部系统；
 *   2. 不新增口径函数、不改 config/rules/*.json —— 这里只做「取数 + 归集」，口径与旧卡片同源；
 *   3. 旧字段（cards/cost/apDetail/apList/staffList/asOf…）原样保留，前端 ?tab=apDetail 等
 *      表格视图继续可用；新增内容挂 out.dashboard，互不影响；
 *   4. 金额一律整数分，借正贷负（与余额表一致），方向由前端按 signs 展示。
 */
function boardBal(book, period, code) {
  const r = rt().repo.get(`SELECT subject_name, end_debit_cents d, end_credit_cents c
    FROM v3_ncc_balance WHERE book=? AND period=? AND subject_code=?`, [book, period, code]);
  if (!r) return { code, name: null, debitCents: 0, creditCents: 0, cents: 0, missing: true };
  const d = Number(r.d || 0); const c = Number(r.c || 0);
  return { code, name: r.subject_name, debitCents: d, creditCents: c, cents: d - c, missing: false };
}
function boardPrevPeriod(book, period) {
  const r = rt().repo.get(`SELECT MAX(period) p FROM v3_ncc_balance WHERE book=? AND period<?`, [book, period]);
  return r && r.p ? r.p : null;
}
/** 税金子科目（顺序即前端展示顺序）；附加税三项合并成一格 */
const BOARD_TAX_CODES = [
  { code: '22211107', label: '销项税额' },
  { code: '222115', label: '待认证进项' },
  { code: '222112', label: '未交增值税' },
  { code: '222113', label: '预交增值税' },
  { code: '222109', label: '企业所得税' },
  { code: '222105', label: '印花税' },
];
const BOARD_SURTAX_CODES = ['222102', '222103', '222104'];
/**
 * 已承担税金（甲方代开发票、税金由我方承担并实付）：
 * NCC 摘要含「应承担」的凭证里，2221* 科目的借方发生额。
 * 222112 未交增值税 = 增值税本体；222102/03/04 = 城建税与两项附加。
 * 按「凭证所属期间」归集，只取该账簿当年、不晚于当前期间的凭证。
 */
function boardTaxBurden(book, period) {
  const year = Number(period.slice(0, 4)); const mm = period.slice(5);
  const rows = rt().repo.all(`SELECT v.period AS period, v.voucher_no AS voucher_no,
      l.subject_code AS subject_code, l.debit_cents AS debit_cents
    FROM v3_ncc_voucher_active v JOIN v3_ncc_voucher_line_active l ON l.voucher_id = v.id
    WHERE v.book=? AND v.fiscal_year=? AND v.period<=? AND v.summary LIKE '%应承担%' AND l.subject_code LIKE '2221%'`,
    [book, year, mm]);
  const by = new Map();
  for (const r of rows) {
    const k = String(r.period || '');
    if (!by.has(k)) by.set(k, { period: k, vatCents: 0, surtaxCents: 0, totalCents: 0, vouchers: [] });
    const o = by.get(k);
    const v = Number(r.debit_cents || 0);
    if (String(r.subject_code || '').indexOf('222112') === 0) o.vatCents += v; else o.surtaxCents += v;
    o.totalCents += v;
    const vn = String(r.voucher_no || '');
    if (vn && o.vouchers.indexOf(vn) < 0) o.vouchers.push(vn);
  }
  const list = [...by.values()].sort((a, b) => String(a.period).localeCompare(String(b.period)));
  const sum = k => list.reduce((s, x) => s + x[k], 0);
  return {
    list,
    current: list.find(x => x.period === mm) || null,
    ytdVatCents: sum('vatCents'),
    ytdSurtaxCents: sum('surtaxCents'),
    ytdTotalCents: sum('totalCents'),
  };
}
function boardDashboard(out, book) {
  const period = out.period;
  const prev = boardPrevPeriod(book, period);
  const bal = (c) => boardBal(book, period, c);
  const balPrev = (c) => (prev ? boardBal(book, prev, c) : null);

  // 1 资金头寸
  const bank = bal('100501'); const reserve = bal('101201'); const bankPrev = balPrev('100501');
  const funds = {
    bank, reserve, totalCents: bank.cents + reserve.cents,
    prevBankCents: bankPrev ? bankPrev.cents : null, prevPeriod: prev,
  };

  // 2 应收账款（净）= 112201 借 − 112203 贷；11220307 代付款单列
  const arMain = bal('112201'); const arRecv = bal('112203'); const arPre = bal('11220307');
  const ar = {
    grossCents: arMain.debitCents,
    receivedCents: arRecv.creditCents,
    prepayCents: arPre.creditCents,
    netCents: arMain.debitCents - arRecv.creditCents,
    rate: arMain.debitCents ? Math.round(arRecv.creditCents * 1000 / arMain.debitCents) / 10 : null,
    missing: !!(arMain.missing || arRecv.missing),
  };

  // 3 应付汇总（明细/清单沿用旧字段，这里只补合计与环比）
  const apMain = bal('2202'); const apPrev = balPrev('2202');
  const suppliers = Array.isArray(out.apList) ? out.apList : [];
  const ap = {
    cents: apMain.cents,
    prevCents: apPrev ? apPrev.cents : null,
    detail: Array.isArray(out.apDetail) ? out.apDetail : [],
    suppliers,
    supplierCount: suppliers.length,
    supplierTotalCents: suppliers.reduce((s, x) => s + Number(x.cents || 0), 0),
  };

  // 4 应交税费结构
  const taxTotal = bal('2221');
  const items = [];
  const surtax = BOARD_SURTAX_CODES.reduce((s, c) => { const b = bal(c); return s + (b.cents || 0); }, 0);
  for (const d of BOARD_TAX_CODES) {
    const b = bal(d.code);
    if (b.cents) items.push({ code: d.code, label: d.label, cents: b.cents, direction: b.cents < 0 ? 'credit' : 'debit' });
  }
  if (surtax) items.push({ code: '222102-04', label: '附加税费', cents: surtax, direction: surtax < 0 ? 'credit' : 'debit' });
  items.sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents));
  const tax = { totalCents: taxTotal.cents, items, surtaxCents: surtax, missing: !!taxTotal.missing };

  // 5 已承担税金 / 6 预缴（预交增值税余额与未交对照）
  const burden = boardTaxBurden(book, period);
  const prepay = {
    prepaidCents: bal('222113').cents,
    unpaidCents: bal('222112').cents,
    surtaxCents: surtax,
  };

  // 7 待认证进项：账面 + 发票池（发票池无 book 维度，全集团口径）
  const inputPending = bal('222115');
  const inv = rt().repo.get(`SELECT COUNT(*) n, IFNULL(SUM(total_cents),0) s FROM v3_invoice
    WHERE deduction_status IS NULL OR deduction_status<>'done'`);
  const deduct = {
    accountCents: inputPending.cents,
    pendingCount: inv ? Number(inv.n || 0) : 0,
    pendingCents: inv ? Number(inv.s || 0) : 0,
    scoped: false,   // 发票池暂不能按项目过滤
  };

  // 8 待办与风险（异常/草稿按全集团，库表暂无 book 维度）
  const ex = rt().repo.get(`SELECT COUNT(*) n FROM v3_exception_item WHERE status='open'`);
  const dr = rt().repo.get(`SELECT COUNT(*) n FROM v3_voucher_draft WHERE status='draft'`);
  const risk = {
    exceptionCount: ex ? Number(ex.n || 0) : 0,
    draftCount: dr ? Number(dr.n || 0) : 0,
    invoicePendingCount: deduct.pendingCount,
    scoped: false,
  };

  // 9 数据体检
  const rows = rt().repo.get(`SELECT COUNT(*) n FROM v3_ncc_balance WHERE book=? AND period=?`, [book, period]);
  const freshness = {
    period, prevPeriod: prev, asOf: out.asOf || null, pulledAt: out.pulledAt || null,
    subjectRows: rows ? Number(rows.n || 0) : 0,
    missing: [
      ...(Array.isArray(out.warnings) ? out.warnings : []),
      ar.missing ? '应收账款科目无余额' : null,
      tax.missing ? '应交税费(2221)无余额' : null,
    ].filter(Boolean),
    notAvailable: [
      { key: 'arAging', label: '应收账龄', reason: '需 OA 结算单/收款单，余额表出不了' },
      { key: 'invoiceByBook', label: '发票池按项目', reason: 'v3_invoice 无 book 维度' },
    ],
  };

  return { funds, ar, ap, tax, burden, prepay, deduct, risk, freshness };
}
function financeBoard(q) {
  const book = inScopeBook(q.book);
  const out = FIN.board({ book, period: q.period || null });
  if (out) {
    if (Array.isArray(out.cost)) out.cost = out.cost.map(c => ({ ...c, group: cleanCostGroupLabel(c.group) }));
    if (Array.isArray(out.apDetail)) out.apDetail = out.apDetail.map(a => ({ ...a, name: cleanCostGroupLabel(a.name) }));
    // 看板 v2：无期间数据（未抓余额）时不出 dashboard，前端按空态处理
    if (out.period) { try { out.dashboard = boardDashboard(out, book); } catch (e) { out.dashboard = null; out.dashboardError = String(e && e.message || e); } }
  }
  return out;
}
function compareOverview(q) { const book = inScopeBook(q.book); return CMP.overview(book, q.period || null); }
function compareDrill(q) { const book = inScopeBook(q.book); return CMP.drill({ book, period: q.period || null, code: q.code, limit: q.limit }); }
function closingBoard(q) {
  const book = inScopeBook(q.book); const cq = CLO;
  const ps = cq.periods(book); const period = q.period || ps[0] || null;
  if (!period) return { book, label: cq.bookLabel(book), period: null, empty: true, items: [], periods: [] };
  return Object.assign({ periods: ps }, cq.checks(book, period));
}
function closingMatrix(q) { const book = inScopeBook(q.book); return CLO.matrix(book, q.from || null, q.to || null); }

const BOOK_LABEL_CLOSING = () => Object.fromEntries((rt().cfg.books.books || []).map(b => [b.key, b.label]));
function normPeriod(period) {
  const m = String(period || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) throw err('PARAM_INVALID', '期间格式应为 YYYY-MM，例如 2026-10');
  return { p: `${m[1]}-${m[2]}`, year: m[1], mm: m[2] };
}
const TRANSFER_RE = /合同履约成本转主营业务成本|收入结转本年利润|成本费用税金结转本年利润/;   // 与 2.1 closingExecService / trans_preflight 判定关键词一致
function dbTransferVouchers(book, p) {
  const [y, m] = p.split('-');
  return rt().repo.all(`SELECT id, voucher_no, summary, voucher_date FROM v3_ncc_voucher_active WHERE book=? AND fiscal_year=? AND period=?`, [book, Number(y), m])
    .filter(r => TRANSFER_RE.test(String(r.summary || ''))).map(r => ({ id: r.id, num: r.voucher_no, summary: r.summary, date: r.voucher_date }));
}
const requirePeriod = q => { if (!q.period) throw err('PARAM_INVALID', '缺少期间（YYYY-MM）'); return q.period; };
function closingExecPreflight(q) {
  const book = inScopeBook(q.book); const { p } = normPeriod(requirePeriod(q));
  const host = { ok: false, readOnly: true, reason: '当前未连接 NCC 页面，无法自动执行', advice: READONLY_NOTE };
  return { book, label: BOOK_LABEL_CLOSING()[book] || book, period: p, ok: false, exit: null, hostTabReady: false, hostTab: host,
    conclusion: 'readonly', steps: [], existing: [], covered: false, canRun: false, advice: READONLY_NOTE, dbExisting: dbTransferVouchers(book, p), raw: '', readOnly: true };
}
function closingExecPlan(q) {
  const book = inScopeBook(q.book); const { p } = normPeriod(requirePeriod(q));
  return { book, label: BOOK_LABEL_CLOSING()[book] || book, period: p, ok: false, hostTabReady: false, hostTab: { ok: false, readOnly: true, reason: '当前未连接 NCC 页面' },
    plans: [], steps: [], excluded: null, advice: READONLY_NOTE, raw: '', readOnly: true };
}
function closingExecSnapshot(q) {
  const book = inScopeBook(q.book); const { p, year, mm } = normPeriod(requirePeriod(q));
  const rows = rt().repo.all(`SELECT pk_voucher, voucher_no, voucher_date, summary, debit_cents FROM v3_ncc_voucher_active WHERE book=? AND fiscal_year=? AND period=? ORDER BY CAST(voucher_no AS INTEGER)`, [book, Number(year), mm])
    .map(r => ({ pk: r.pk_voucher, num: r.voucher_no, date: r.voucher_date, summary: r.summary, debitCents: r.debit_cents }));
  return { ok: false, readOnly: true, source: 'local_db', err: '当前不连 NCC，下面是本地保存的同期凭证（已排除 NCC 已删除的）', rows, count: rows.length, period: p };
}
function closingExecRuns(q) { return { items: CLO.execRuns(q.book || null, q.period || null, q.limit) }; }
function closingExecRunDetail(id) { const r = CLO.readExecRun(Number(id)); if (!r) throw err('NOT_FOUND', '没有这条执行记录'); return r; }

// ---------------- 转账 / 备用金 / 待判 ----------------
const notFoundBatch = { ok: false, error: { code: 'NOT_FOUND', message: '批次不存在' } };
/**
 * 候选刷新任务状态（只读文件，不写库）：transfer/reserve 各自的 state/上次结果。
 * 延迟 require —— localwrite/candidates 里又反向 require 本模块（transferCounts），
 * 顶部互相引用会形成循环；查询路径只在 GET 时触发，延迟加载最安全。
 */
function candidateRefreshStatus() { return require('../../localwrite/candidates').statusAll(); }
/**
 * 可发起转账的项目标签（2026-12-03 P9 §3）
 * 与 transferService#issueableLabels 同源同口径：books.json 里 inScope 的账簿标签 + 历史简写「枫林」。
 * 为什么在这里重算而不去 import 那个函数：它是 P3 只读移植层的内部函数、没导出，
 * 任务书要求不碰移植层；口径很短（两行），重复一份比破坏边界划算，且本函数只用于展示标记。
 */
function issueableSet() {
  const s = new Set(['枫林']);
  for (const k of ((rt().cfg.books && rt().cfg.books.books) || [])) {
    if (k.inScope && k.label) s.add(String(k.label).trim());
  }
  return s;
}

/**
 * 候选行的链路状态（2026-12-03 P9 §2.5）
 * 候选 → 批次 → OA 暂存 → OA 已提交 → 凭证草稿 → 写入 NCC，全部按已有表读出来，
 * 不新增字段、不改任何写入逻辑。批量取（三张表各一次），避免每行一次查询。
 */
function transferChainOf(db, items) {
  const byCand = new Map();
  for (const r of db.prepare(`SELECT candidate_id, batch_id, status, oa_doc_id, voucher_draft_id, draft_no FROM transfer_batch_item
      WHERE candidate_id IS NOT NULL AND candidate_id <> ''`).all()) {
    const prev = byCand.get(r.candidate_id);
    // 同一候选可能被多次建批次（作废后重来）：取 batch_id 最大的那次
    if (!prev || Number(r.batch_id) > Number(prev.batch_id)) byCand.set(r.candidate_id, r);
  }
  const batches = new Map(db.prepare('SELECT id, status, started_at FROM transfer_batch').all().map(b => [Number(b.id), b]));
  const drafts = new Map(db.prepare('SELECT id, draft_no, status, ncc_pk_voucher, ncc_num, written_at, ncc_vanished_at FROM voucher_draft').all().map(d => [Number(d.id), d]));
  return d => {
    const bi = byCand.get(String(d.id)) || null;
    const draftId = d.voucherDraftId || (bi && bi.voucher_draft_id) || null;
    const dr = draftId ? drafts.get(Number(draftId)) || null : null;
    const batch = bi ? batches.get(Number(bi.batch_id)) || null : null;
    const entered = !!(dr && (dr.status === 'entered' || dr.ncc_pk_voucher) && !dr.ncc_vanished_at);
    return {
      batched: !!bi, batchId: bi ? bi.batch_id : null, batchStatus: batch ? batch.status : null,
      staged: !!(bi && (bi.status === 'ok' || bi.oa_doc_id)) || !!(batch && batch.status === 'done'),
      submitted: d.status === 'issued' && !!d.issuedDocNo,
      issuedDocNo: d.issuedDocNo || null,
      voucher: !!dr, draftNo: dr ? dr.draft_no : (bi ? bi.draft_no : null), draftStatus: dr ? dr.status : null,
      ncc: entered, nccNum: dr ? (dr.ncc_num || null) : null,
    };
  };
}

function transferCandidates() {
  const c = TR.candidates();
  if (c.empty) return c;
  const issueable = issueableSet();
  return withTransferReserveDb(db => {
    let items = mergeTransferManual(c.items, db);
    items = mergeTransferOverride(items, db);
    const chainOf = transferChainOf(db, items);
    items = items.map(it => ({
      ...it,
      // 2026-12-03 §2.2 批准实施：置信度透传；历史快照/手工行没有该字段 → 缺省"中"（清单 §3 第 1 条）
      // 2026-12-03 §2.2：置信度展示规则（批准书 §批准范围 2）——
      //   已发起/已跳过（人工 override 或生成器 exact 判重）→ null =「已处置」，不显示色点：
      //   人工判断盖过系统推断；exact 判重的已发行同理（都不是"待发起"）。
      //   suspect（同期同项目金额不等）→ 强制 'low'：判重机制本身就是低置信来源（清单低置信第 2 条），
      //   旧快照没有 confidence 字段也不能缺省成"中"误导人。
      //   其余（待发起）→ 生成器算的 confidence；undefined 缺省"中"（清单 §3 第 1 条）。
      confidence: (it.status === 'issued' || it.skipped) ? null
        : (it.status === 'suspect' ? 'low'
          : (it.confidence === undefined ? 'medium' : it.confidence)),
      // 电力板块项目不在可发起白名单里 → 前端不给勾选框，直接标"不可发起"
      issueable: issueable.has(String(it.projectLabel || '').replace('枫林43MW', '枫林')),
      chain: chainOf(it),
    }));
    const pending = items.filter(x => x.status === 'pending' && !x.skipped);
    const counts = { ...c.counts, total: items.length, pending: pending.length,
      issued: items.filter(x => x.status === 'issued').length, suspect: items.filter(x => x.status === 'suspect').length,
      skipped: items.filter(x => x.skipped).length, pendingCents: pending.reduce((s, x) => s + x.amountCents, 0) };
    return { ...c, items, counts };
  });
}
/**
 * 待发转账 · 单据聚合（P10 §2.3 第一层，只读）
 *
 * 把「我的流程」单据与「我的沟通」帖子合成单据+行清单，行级套 config/rules/transfer-boards.json
 * 的项目识别规则（§2.2 已批准），按 D1/D2 去重。**不生成候选、不建批次、不写文件/库**。
 * 三个目录与 localwrite/candidates.js 同源（同一个 2.1 副本 + 同一份 v1 清单），保证"刷新完就能看到新单"。
 */
function transferDocs(q) {
  const path = require('node:path');
  const root = rt().root;
  const dirs = {
    // 2026-12-17 Phase 2/3：OA 数据统一读 3.0 原生目录 app/data/oa
    // （oa_done / oa_comm / oa_comm_att / oa_payroll / oa_doc_rows / transfer_*）
    oa: path.join(root, 'data', 'oa'),
    snap: rt().snapshotDir,
  };
  // 2026-12-06 P10 §2.3 第二层：人工处置（v3_transfer_doc_decision）读一次，传给聚合层按
  // (docKey,rowIndex) 覆盖自动判定结果。走独立只读连接，不占用 rt().db 那条只读运行时连接。
  // 2027-01-02：工资社保参与「未记账/未闭环/全部」范围筛选——同一次只读连接里取
  //   ① 已成功暂存 OA 草稿的行（batch_item status='ok' 且未被核对判 missing；含合并发起的 mergedFrom 来源行）
  //   ② 已生成凭证的行（v3_transfer_doc_voucher 关联 voucher_draft 的 status/ncc_pk_voucher → posted）
  const view = ['unposted', 'open', 'all'].includes(q && q.view) ? q.view : 'all';
  const ctx = withTransferReserveDb(db => {
    const decisions = require('../../localwrite/transferDecision').latestDecisions(db);
    const oaDrafts = new Map();
    const items = db.prepare("SELECT doc_key, row_index, draft_no, detail_json, result_json FROM v3_transfer_doc_batch_item WHERE status='ok' AND IFNULL(verify_status,'')<>'missing'").all();
    for (const it of items) {
      let at = '';
      try { const rj = it.result_json ? JSON.parse(it.result_json) : null; at = (rj && rj.at) || ''; } catch (e) { at = ''; }
      const rec = { draftNo: it.draft_no || '', at };
      oaDrafts.set(`${it.doc_key}#${it.row_index}`, rec);
      try {
        const dj = it.detail_json ? JSON.parse(it.detail_json) : null;
        if (dj && Array.isArray(dj.mergedFrom)) for (const m of dj.mergedFrom) oaDrafts.set(`${m.docKey}#${m.rowIndex}`, rec);
      } catch (e) { /* 旧记录没有 mergedFrom */ }
    }
    const vouchers = new Map();
    const vrows = db.prepare(`SELECT v.doc_key, v.row_index, v.draft_id, v.draft_no, v.board_key, v.amount_cents,
        d.status AS draft_status, d.ncc_pk_voucher, d.ncc_num, d.period AS draft_period
      FROM v3_transfer_doc_voucher v LEFT JOIN voucher_draft d ON d.id = v.draft_id`).all();
    for (const v of vrows) {
      const posted = !!(v.draft_status === 'entered' && v.ncc_pk_voucher);
      vouchers.set(`${v.doc_key}#${v.row_index}`, {
        draftId: v.draft_id, draftNo: v.draft_no, boardKey: v.board_key, amountCents: v.amount_cents,
        draftStatus: v.draft_status || null, nccPk: v.ncc_pk_voucher || null, period: v.draft_period || null, posted,
      });
    }
    return { decisions, oaDrafts, vouchers };
  });
  return require('./transferDocs').build({ cfg: rt().cfg.rules.transferBoards, since: (q && q.since) || null, dirs, decisions: ctx.decisions, oaDrafts: ctx.oaDrafts, vouchers: ctx.vouchers, view });
}

function transferBatch(id) { return TR.batchDetail(Number(id)) || notFoundBatch; }
function transferBatches() { return TR.batches(); }
function transferSource(q) { return TR.sourceOf(q.id); }
// 2026-12-06 P10 §2.4：单据化批次只读查询，转发到独立的 localwrite/transferDocBatch.js
// （不是 P3 层的 transferService，两套批次表完全分开，见该模块头注释）。
function transferDocBatchDetail(id) { return require('../../localwrite/transferDocBatch').batchDetail({ params: { id } }); }
function transferDocBatches() { return require('../../localwrite/transferDocBatch').batches(); }
// 2026-12-06：已生成凭证的 (docKey,rowIndex) → draft 映射（只读，供前端禁用按钮/展示状态）。
function transferDocVouchers() {
  const db = withTransferReserveDb(d => d.prepare('SELECT doc_key, row_index, draft_id, draft_no FROM v3_transfer_doc_voucher').all());
  return { items: db };
}

/**
 * 我的沟通（我参与）快照（P10 §2.1）
 *
 * 只读 app/data/oa/oa_comm.json（由 localwrite/candidates.js#comm 调原生 fetcher 抓取后原子写入）。
 * 这一步**不做任何分类/判定**：原样返回 fdId/docSubject/docNumber/category/createTime/status 等，
 * 项目识别规则要等 §2.2 清单批准后才写（架构铁律 7）。
 * 用真实 fs 而不是 legacy 的只读 shim：本函数是 3.0 自有查询，不移植 2.1 代码。
 */
function transferComm() {
  const fs = require('node:fs');
  const path = require('node:path');
  const f = path.join(rt().root, 'data', 'oa', 'oa_comm.json');
  if (!fs.existsSync(f)) {
    return { empty: true, message: '「我的沟通」还没抓过：点页面上的「抓取我的沟通」（需 Chrome 已登录 OA）', items: [], counts: { total: 0 } };
  }
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { empty: true, message: 'oa_comm.json 损坏，请重新抓取', items: [], counts: { total: 0 } }; }
  const items = (j.rows || []).map(r => ({
    fdId: r.fdId || '', docSubject: r.docSubject || '', docNumber: r.docNumber || '',
    category: r.category || '', creator: r.creator || '', createTime: r.createTime || '',
    status: r.status || '', readCount: r.readCount || '', replyCount: r.replyCount || '',
  }));
  return {
    empty: false,
    fetchedAt: j.fetchedAt || null, since: j.since || null, totalAll: j.totalAll != null ? j.totalAll : null,
    counts: { total: items.length, totalAll: j.totalAll != null ? j.totalAll : items.length },
    items,
  };
}
function reserveCandidates(q) {
  const c = RS.candidates({ book: q.book || null });
  if (c.empty) return c;
  return withTransferReserveDb(db => mergeReserveOverride(c, db));
}
function reserveBatch(id) { return RS.batchDetail(Number(id)) || notFoundBatch; }
function reserveBatches() { return RS.batches(); }
function reserveIssued() { return RS.issued(); }
function pendingPool() { const r = PEND.pool({ refresh: false }); return r; }

// ---------------- OA 单据 ----------------
function oaList(q) {
  const ex = (((rt().R || {}).entrustPay || {}).source || {}).excludeFromOaFlow || [];
  return W.oaList({ status: q.status || null, group: q.group || null, project: q.project || null, processType: q.processType || null, keyword: q.keyword || null,
    excludePrefixes: ex,
    onlyTodo: q.onlyTodo === '1', page: Number(q.page || 1), pageSize: Number(q.pageSize || 50), sort: q.sort || null });
}
function oaDetail(oaId) { const d = W.docDetail(Number(oaId)); if (!d) throw err('NOT_FOUND', `单据不存在：${oaId}`); return d; }
function oaTimeline(oaId) { const t = W.timeline(Number(oaId)); if (!t) throw err('NOT_FOUND', `单据不存在：${oaId}`); return t; }
function loadDoc(oaId) {
  const id = posId(oaId, 'oaId');
  const d = rt().repo.get('SELECT id FROM v3_oa_document WHERE id=?', [id]);
  if (!d) throw err('NOT_FOUND', `单据不存在：${id}`);
  return d;
}
function oaFormInvoicePlan(oaId) { const d = loadDoc(oaId); return FIS.plan(d.id); }
// 2026-12-23：人工核实诊断上下文（只读：单据金额/发票/凭证/差额/未过校验/未决异常/共票组 + 可用裁定与影响预览）
function oaVerifyContext(oaId) { return require('./oaVerifyContext').context(oaId); }

// ---------------- 工作台 ----------------
function workbenchTodos(q) {
  return W.todos({ status: q.status || null, group: q.group || null, project: q.project || null, processType: q.processType || null, keyword: q.keyword || null,
    onlyTodo: q.onlyTodo === '0' ? false : true, page: Number(q.page || 1), pageSize: Number(q.pageSize || 50), sort: q.sort || null });
}
function workbenchClosed(q) { return W.closed({ project: q.project || null, keyword: q.keyword || null, page: Number(q.page || 1), pageSize: Number(q.pageSize || 50) }); }
function workbenchExceptions(q) { return W.exceptions({ type: q.type || null, pageSize: Number(q.pageSize || 100) }); }
function workbenchDoc(oaId) { const id = posId(oaId, 'oaId'); const d = W.docDetail(id); if (!d) throw err('NOT_FOUND', `单据不存在：${id}`); return d; }

// ---------------- 发票 ----------------
const withMatch = (x, id) => Object.assign(x, { matchV3: IM.of(id) });
function invoicesList(q) {
  const r = INVQ.list({ collectionStatus: q.collectionStatus || null, deductionStatus: q.deductionStatus || null, type: q.type || null, keyword: q.keyword || null,
    book: q.book || null, onlyMissingDeduction: q.onlyMissingDeduction || null, page: Number(q.page || 1), pageSize: Number(q.pageSize || 50) });
  r.items = r.items.map(x => withMatch(x, x.id));
  return r;
}
const invQueryOf = q => ({ book: q.book || null, voucher: q.voucher ? Number(q.voucher) : null, handed: q.handed || null, keyword: q.keyword || null });
function invoicesUncertified(q) { return INVQ.uncertified(invQueryOf(q)); }
/**
 * 未认证台账 xlsx（口径同 uncertified）→ {buffer, fileName, asciiName}
 * P6 簇A同步（2026-12-01）：版式切到 2.1 当前的 xlsx.buildLedger()——只有「标题+表头+数据」，
 * 无副标题/合计行/表尾说明，黑色细边框；列宽用 2.1 controllers/invoices.js 的定稿值（不取
 * config/rules/ledger.json 的列宽，那是旧的窄表值）。passenger/tax_rate 已随 invoiceQuery.uncertified()
 * 的新口径（见 read-models/invoiceQuery.js）纳入 sellerName / rate 两列。
 */
const LEDGER_WIDTHS = [6, 34, 18, 26, 13, 12, 32, 8, 16, 14, 17];
function invoicesUncertifiedExport(q) {
  const d = INVQ.uncertified(invQueryOf(q));
  const bookLabel = q.book ? ((rt().cfg.books.books || []).find(b => b.key === q.book) || {}).label || q.book : '全部';
  const rows = d.items.map(x => ([x.seq, x.company, x.voucherNo || '', x.invoiceNo, x.invoiceDate || '', '', x.sellerName || '', x.rate || '',
    x.amountCents == null ? null : x.amountCents / 100, x.taxCents == null ? null : x.taxCents / 100, x.totalCents == null ? null : x.totalCents / 100]));
  const now = DATE.now();
  const buf = XLSX.buildLedger({
    sheetName: '未认证台账', title: '增值税进项税票统计台账',
    columns: [
      { label: '序号' }, { label: '所属单位' }, { label: '凭证号码' }, { label: '发票号码' },
      { label: '开票日期' }, { label: '认证日期' }, { label: '对方单位名称' }, { label: '税率' },
      { label: '不含税金额' }, { label: '税额' }, { label: '进项价税合计' },
    ].map((c, i) => ({ label: c.label, width: LEDGER_WIDTHS[i] })),
    leftColumn: 6,
    rows,
  });
  const stamp = String(now).replace(/[-: ]/g, '').slice(0, 12);
  return { buffer: buf, asciiName: `unverified-invoices-${stamp}.xlsx`, fileName: `未认证发票台账_${bookLabel}_${stamp}.xlsx`, total: d.total };
}
function invoicesHandoverBatches(q) {
  const items = INVQ.handoverBatches({ book: q.book || null });
  // 2026-12-10：给批次行补「认证进度」和备注/移交人（legacy 只读层只聚合了批次/时间/张数/金额，
  // 不手改移植层，在这层补）。直接复用明细函数取数，保证批次行上的数（汇总）与展开后的明细口径一致；
  // 批次量很小（当前 1 个），不值得为省一次查询另写一套聚合 SQL。
  for (const it of items) {
    try {
      const d = invoicesHandoverBatchDetail(it.batch_no, q);
      it.certified_count = d.certifiedCount;
      it.total_count = d.batchCount;
      it.note = d.note;
      it.handed_by = d.handed_by;
    } catch (e) { it.certified_count = null; it.total_count = null; }
  }
  return { items };
}

/**
 * 2026-12-10：移交批次明细（前端「发票中心 → 移交批次」点开批次行时按需拉）。
 *
 * 为什么放在这层而不改 legacy/read-models/invoiceQuery.js：那个文件是 p3_port_legacy 机械移植层
 * （文件头注明「勿手改；改动走 PATCHES 补丁表」），PATCHES 只能做「原文→替换」，不能新增函数。
 * 这里照 withTransferReserveDb 的既有范式：短生命周期只读连接，查完即关。
 *
 * 口径与 order 和 handoverBatches / uncertified 保持一致：
 *   - 账簿归属两条路（挂在本账簿单据上 / 易税明细行标的就是本账簿），只认一条会漏「还没挂单的票」
 *   - 认证状态 = 易税 operate_status ∈ certified（20/25），永远由易税推导，不落库
 *   - 金额一律整数分，容差 0
 */
function invoicesHandoverBatchDetail(batchNo, q) {
  const no = String(batchNo == null ? '' : batchNo).trim();
  if (!no) throw err('PARAM_INVALID', 'batchNo 必填');
  const book = q.book || null;
  const certified = ((rt().cfg.rules || {}).yishuiStatus || {}).certified || [];
  const certifiedSet = new Set((Array.isArray(certified) ? certified : []).map(String));

  return withTransferReserveDb((db) => {
    const where = ['h.batch_no = ?'];
    const args = [no];
    if (book) {
      where.push(`(EXISTS (SELECT 1 FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
          WHERE r.invoice_id=i.id AND d.project=?)
        OR EXISTS (SELECT 1 FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.book=?))`);
      args.push(book, book);
    }
    const rows = db.prepare(`SELECT h.batch_no, h.handed_at, h.handed_by, h.note,
        i.id, i.invoice_no, i.invoice_date, i.invoice_type, i.seller_name, e.passenger,
        i.amount_cents, i.tax_cents, i.total_cents, i.deductible_cents,
        IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no),'05') ys_status,
        (SELECT d.project FROM oa_invoice_relation r JOIN oa_document d ON d.id=r.oa_id
           WHERE r.invoice_id=i.id ORDER BY r.confidence DESC, r.id LIMIT 1) project,
        (SELECT l.book FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.book IS NOT NULL
           ORDER BY l.id LIMIT 1) ys_book,
        (SELECT v.voucher_no FROM invoice_voucher_relation ivr JOIN ncc_voucher v ON v.id=ivr.voucher_id
           WHERE ivr.invoice_id=i.id AND v.vanished_at IS NULL LIMIT 1) voucher_no,
        (SELECT v.fiscal_year FROM invoice_voucher_relation ivr JOIN ncc_voucher v ON v.id=ivr.voucher_id
           WHERE ivr.invoice_id=i.id AND v.vanished_at IS NULL LIMIT 1) v_year,
        (SELECT v.period FROM invoice_voucher_relation ivr JOIN ncc_voucher v ON v.id=ivr.voucher_id
           WHERE ivr.invoice_id=i.id AND v.vanished_at IS NULL LIMIT 1) v_period
      FROM invoice_handover h JOIN invoice i ON i.id = h.invoice_id
      LEFT JOIN v3_invoice_ext e ON e.invoice_id = i.id
      WHERE ${where.join(' AND ')}
      ORDER BY (voucher_no IS NULL), v_year, CAST(v_period AS INTEGER), CAST(voucher_no AS INTEGER), i.invoice_date, i.invoice_no`).all(...args);

    // 批次头：即使当前账簿过滤后为 0 张也要给出批次本身（说明「这个批次里没有本账簿的票」，
    // 而不是让前端以为批次不存在）
    const meta = db.prepare(`SELECT batch_no, MIN(handed_at) handed_at, MAX(handed_by) handed_by,
        MAX(note) note, COUNT(*) count, IFNULL(SUM(i.tax_cents),0) tax_cents, IFNULL(SUM(i.total_cents),0) total_cents
      FROM invoice_handover h JOIN invoice i ON i.id=h.invoice_id WHERE h.batch_no=? GROUP BY h.batch_no`).get(no);
    if (!meta) throw err('NOT_FOUND', `移交批次不存在：${no}`);

    const books = (rt().cfg.books.books || []);
    const nameOfBook = (k) => { const b = books.find(x => x.key === k); return b ? (b.project || b.label || k) : k; };
    const voucherText = (year, period, voucherNo) =>
      (year == null || period == null || voucherNo == null) ? null : `${year}-${String(period).padStart(2, '0')}期${voucherNo}号`;

    const items = rows.map(r => ({
      id: r.id, invoiceNo: r.invoice_no, invoiceDate: r.invoice_date, invoiceType: r.invoice_type,
      sellerName: r.seller_name, passenger: r.passenger,
      amountCents: r.amount_cents, taxCents: r.tax_cents, totalCents: r.total_cents,
      deductibleCents: r.deductible_cents,
      ysStatus: r.ys_status, certified: certifiedSet.has(String(r.ys_status)),
      project: r.project || null, projectName: r.project ? nameOfBook(r.project) : null,
      book: r.ys_book || null, bookName: r.ys_book ? nameOfBook(r.ys_book) : null,
      voucherText: voucherText(r.v_year, r.v_period, r.voucher_no),
    }));
    const sum = k => items.reduce((s, x) => s + (Number(x[k]) || 0), 0);
    return {
      batch_no: meta.batch_no, handed_at: meta.handed_at, handed_by: meta.handed_by, note: meta.note,
      count: items.length, batchCount: meta.count,
      amountCents: sum('amountCents'), taxCents: sum('taxCents'), totalCents: sum('totalCents'),
      certifiedCount: items.filter(x => x.certified).length,
      items,
    };
  });
}

function invoicesAcceptPending(q) { return ACC.pending({ book: q.book || null, limit: q.limit }); }
function invoicesPoolPending(q) {
  const P = PUL; const opt = { book: q.book || null, limit: Number(q.limit || 100) };
  return { ...P.stats(opt), items: P.listPending(opt), version: P.VERSION,
    note: '清单口径：本地已有票 + 有附件文件 + 已挂 OA 单据 + 易税「待采集池」里查不到这个票号。同步时自动比对易税池：池里已有的只标记 in_pool（下一步在易税采集到项目），池里没有的才用附件上传。' };
}
function invoicesDeductionPending(q) { return INVQ.deductionPending({ limit: Number(q.limit || 200) }); }
function invoiceDetail(id) { const d = INVQ.detail(Number(id)); if (!d) throw err('NOT_FOUND', `发票不存在：${id}`); return withMatch(d, d.id); }

// ---------------- 凭证 ----------------
const incV = v => v === '1' || v === 'true';
/**
 * NCC 凭证列表。P4 修订（2026-11-26，只读接口兼容扩展，2.1 原参数语义不变）：
 *   - period 兼容 YYYY-MM（3.0 前端口径）：拆成 fiscal_year + 两位月份过滤；两位月份（2.1 口径）照旧
 *   - 取消 200 条上限：pageSize=0 / all（2.1 已有的「全部」）或 >200 时一次取全量再按页切片，不再截断
 */
function vouchersList(q) {
  const ym = String(q.period || '').match(/^(\d{4})-(\d{2})$/);
  const raw = q.pageSize == null ? '' : String(q.pageSize).trim();
  const all = raw === 'all' || (raw !== '' && Number(raw) === 0);
  const big = !all && Number(raw) > 200;
  const base = { book: q.book || null, period: ym ? ym[2] : (q.period || null), posting: q.posting || null, keyword: q.keyword || null, includeVanished: incV(q.includeVanished) };
  if (!ym && !all && !big) return VQ.vouchers({ ...base, page: Number(q.page || 1), pageSize: Number(q.pageSize || 50) });
  const r = VQ.vouchers({ ...base, page: 1, pageSize: 0 });
  let items = r.items;
  if (ym) items = items.filter(v => Number(v.fiscal_year != null ? v.fiscal_year : v.fiscalYear) === Number(ym[1]));
  const total = items.length;
  if (all) return { ...r, total, page: 1, pageSize: 0, items };
  const pageSize = Math.max(1, Number(raw) || 50); const page = Math.max(1, Number(q.page) || 1);
  return { ...r, total, page, pageSize, items: items.slice((page - 1) * pageSize, page * pageSize) };
}
function vouchersPending(q) { return VDS.pending({ book: q.book || null, limit: Number(q.limit || 300) }); }
function vouchersDrafts(q) {
  // 2026-12-08：新增 oaId —— 单据详情抽屉按单据反查草稿（含合并草稿，读模型里用 json_each(oa_ids) 展开）
  return VQ.drafts({ status: q.status || null, book: q.book || null, period: q.period || null, keyword: q.keyword || null, oaId: q.oaId || null, page: Number(q.page || 1), pageSize: Number(q.pageSize || 50) });
}
function voucherDraftView(id) { const d = VDS.draftView(Number(id)); if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`); return d; }
/** 绑定记录。P4 修订：pageSize=0 / all 返回全部（2.1 binds 的 LIMIT 用 pageSize，传 0 会得到 0 行，这里按 200 一页拼全量，不截断） */
function vouchersBinds(q) {
  const raw = q.pageSize == null ? '' : String(q.pageSize).trim();
  if (raw !== 'all' && !(raw !== '' && Number(raw) === 0)) return VQ.binds({ page: Number(q.page || 1), pageSize: Number(q.pageSize || 50) });
  const first = VQ.binds({ page: 1, pageSize: 200 });
  const items = [...first.items];
  for (let p = 2; items.length < first.total && p < 1000; p++) {
    const r = VQ.binds({ page: p, pageSize: 200 });
    if (!r.items.length) break; items.push(...r.items);
  }
  return { ...first, page: 1, pageSize: 0, items };
}
function vouchersPeriods(q) { return VQ.periods({ book: q.book || null, includeVanished: incV(q.includeVanished) }); }
function vouchersChainSummary(q) { return VQ.chainSummary({ book: q.book || null, period: q.period || null, includeVanished: incV(q.includeVanished) }); }

/** 凭证详情 + 回写科目比对（2.1 enrichCostCompare 同口径；费用类型树改读本地镜像，不连易税） */
async function voucherDetail(id) {
  const d = await Promise.resolve(VQ.voucherDetail(id));
  if (!d || !Array.isArray(d.invoices) || !d.invoices.length) return d;
  try {
    const costMap = YCM;
    const plans = YAS.subjectByInvoiceNo(d.id);
    const nameByCode = {};
    (d.lines || []).forEach(l => { if (l.subject_code && l.subject_name) nameByCode[String(l.subject_code)] = l.subject_name; });
    // 2026-12-10：把「单据模板参考值」也纳入映射范围，页面才能在「未判定」时给出参考而不判红绿
    const sugMap = plans.suggestByInvoice || new Map();
    const codes = [...new Set([...[...plans.byInvoice.values()].map(x => x.subjectCode),
      ...[...sugMap.values()].map(x => x.subjectCode), ...plans.costSubjects])].filter(Boolean);
    const byCode = {};
    for (const code of codes) { const picked = await costMap.forSubject(code); if (picked) byCode[code] = { costType: picked.costType == null ? null : String(picked.costType), name: picked.name || null }; }
    d.invoices = d.invoices.map(inv => {
      const plan = plans.byInvoice.get(String(inv.invoice_no)) || null;
      const sug = sugMap.get(String(inv.invoice_no)) || null;
      // 2026-12-10 用户第 7 条：基准只认「记账的事实」——草稿分录 / 形式发票 / 凭证唯一成本科目。
      //   单据模板降为参考值（suggestCode/suggestName），不再充当比对基准，也不再参与提交。
      //   起因见 yishuiActionService#subjectByInvoiceNo ③ 的注释（504 假红 / 120 假绿）。
      const code = plan ? plan.subjectCode : null;
      const want = code ? (byCode[code] || null) : null;
      const sugWant = (!plan && sug) ? (byCode[sug.subjectCode] || null) : null;
      const ysCt = inv.ys_cost_type || null;
      // 2026-12-10：费用类型名重名（易税树里「其他」有 55010699/55010799/660299 三个节点）时
      // costMap 拿不到唯一 ID，planCostType 为空，原来一律判 null（页面显示 --），
      // 明明两边都叫「其他」却像没比对。ID 推不出时退一步比名称，并标 matchBy 让人知道依据。
      const sameName = !!(want && want.name && inv.ys_cost_name
        && String(want.name).trim() === String(inv.ys_cost_name).trim());
      const byId = (want && want.costType && ysCt) ? String(ysCt) === String(want.costType) : null;
      // 2026-12-10：认证锁定。已认证(20)/已转出(25)/认证中(18/19) 的票，费用类型在易税侧
      // 已随认证固化，网关也硬拦（builders/yishui.js LOCKED），只能去勾选平台退认证才能改 ——
      // 为改一个不影响抵扣额与申报表的归集口径去动已申报的进项，风险不对等。
      // 所以这类差异不再判 false（红），单标 locked，页面显示「已认证·不可改」。
      const ysSt = inv.ys_status == null ? '' : String(inv.ys_status);
      const costLocked = ['18', '19', '20', '25'].includes(ysSt);
      const cm = byId != null ? byId : (sameName ? true : null);
      return { ...inv, subjectCode: code || null,
        subjectName: plan ? (plan.subjectName || nameByCode[String(code)] || null) : null,
        subjectSource: plan ? (plan.resolvedBy || 'voucher_single_cost') : null,
        // 未判定时给出模板参考（仅展示，不判定、不提交）
        suggestCode: (!plan && sug) ? sug.subjectCode : null,
        suggestName: (!plan && sug) ? (sug.subjectName || nameByCode[String(sug.subjectCode)] || null) : null,
        suggestCostType: sugWant ? sugWant.costType : null,
        suggestCostName: sugWant ? sugWant.name : null,
        planCostType: want ? want.costType : null, planCostName: want ? want.name : null, ysCostType: ysCt, ysCostName: inv.ys_cost_name || null,
        costMatch: (cm === false && costLocked) ? 'locked' : cm, costMatchBy: byId != null ? 'costType' : (sameName ? 'name' : null),
        costLocked, ysStatus: ysSt || null,
        costTreeSource: 'local' };
    });
  } catch (e) { d.costCompareError = e.message; }
  return d;
}
function voucherDocs(id) { const d = VQ.docsOfVoucher(Number(id)); if (!d) throw err('NOT_FOUND', `凭证不存在：${id}`); return d; }
function voucherLinkCandidates(id, q) { const d = VQ.linkCandidates(id, { limit: Number(q.limit || 300), q: q.q || '' }); if (!d) throw err('NOT_FOUND', `凭证不存在：${id}`); return d; }
/**
 * 凭证侧形式发票预演。
 * 2026-12-10（用户 10 期 26）：凭证已挂 OA 单据时，2.1 的凭证侧上传会先切到那张单据再推导
 * （vouchers.html#openVoucherUpload），所以这里也按单据推导，并回 oaId/docNo 让前端知道票落在哪张单上。
 * 没单据时仍走 2.1 的 planByVoucher（无流程声明 + 借方成本费用科目那套校验），口径不变。
 */
function voucherFormInvoicePlan(id) {
  const vid = Number(id);
  const rel = withTransferReserveDb(db => db.prepare('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=? LIMIT 1').get(vid));
  if (!rel) return FIS.planByVoucher(vid);
  const plan = FIS.plan(Number(rel.oa_id));
  return Object.assign({}, plan, {
    voucherId: vid, oaId: Number(rel.oa_id), delegatedFromVoucher: vid,
    hint: `本凭证已挂单据 ${plan.docNo}，票按单据推导；` + (plan.hint || ''),
  });
}

// ---------------- 闭环 ----------------
function closureMatrix(q) { return W.closureMatrix(q); }
function closureOne(oaId) { const id = posId(oaId, 'oaId'); const c = W.closureOne(id); if (!c) throw err('NOT_FOUND', `单据不存在或不在范围内：${id}`); return c; }

// ---------------- 同步 / 任务 ----------------
function syncRuns(q) { return SYNC.runs({ limit: Number(q.limit || 30), source: q.source || null, status: q.status || null }); }
async function syncPrecheck() {
  const arr = await PRE.runPrecheck();
  return { ok: arr.filter(x => !x.skipped).every(x => x.ok), checks: arr, byKey: Object.fromEntries(arr.map(x => [x.key, x])), readOnly: true, note: READONLY_NOTE };
}
function jobs() {
  // 2026-12-16 收口⑥：freshness 每项附带健康度（health/reasons/warns/lastRun/lastError；ncc 另带 nccSession），
  // 前端常驻条据此能直接说「哪个源为什么不行」；健康推导失败不拖垮 /api/jobs，退回原始 freshness。
  const fresh = SYNC.freshness();
  let bySrc = null;
  try {
    const h = require('./sourceHealth').health();
    bySrc = Object.fromEntries(h.items.map(x => [x.source, x]));
  } catch (e) { bySrc = null; }
  const freshness = bySrc ? fresh.map(x => {
    const h = bySrc[x.source];
    if (!h) return x;
    return Object.assign({}, x, {
      health: h.health, reasons: h.reasons, warns: h.warns,
      lastRun: h.lastRun, lastError: h.lastError,
      ...(x.source === 'ncc' ? { nccSession: h.nccSession } : {}),
    });
  }) : fresh;
  return { items: SYNC.jobs(), freshness };
}

// ---------------- 设置 ----------------
function settingsRules() { return SET.rules(); }
function settingsConfig() { return SET.config(); }
function settingsHealth() { return health(); }
function settingsBackups() { return SET.backups(); }
function settingsBooks() {
  const cfgB = rt().cfg.books || {};
  const configBooks = (cfgB.books || []).map(b => ({
    key: b.key, label: b.label, pk: b.pk || null, project: b.project || null,
    inScope: !!b.inScope, fiscalYears: b.fiscalYears || [], periodFrom: b.periodFrom || null,
    yishuiProId: (b.yishui && b.yishui.proId) || null, abbr: b.abbr || null,
  }));
  return {
    books: SET.listBooks(),
    configBooks,
    scope: { books: cfg21().booksInScope(), fiscalYears: (cfgB.scope && cfgB.scope.fiscalYears) || [] },
    defaultBook: defBook(),
    configFile: 'config/books.json',
  };
}
// NCC 辅助核算类别码 → 3.0 分录字段名（与 localwrite/vouchers.js#AUX_REF_TYPE 同一套键）
const AUX_KIND_OF_CODE = { '0004': 'counterparty', '0002': 'person', '0010': 'project', bz: 'team' };
function settingsSubjects(q) {
  const book = q.book || defBook();
  const items = rt().repo.all(`SELECT code, name, pk FROM v3_ncc_ref WHERE ref_type='subject' AND book=? ORDER BY code`, [book]);
  // 2026-12-08：带上该科目在 NCC 配的辅助核算（ncc_ref.auxdef），前端据此提示「必挂客商/人员/班组/项目」，
  //   避免改完科目到写入 NCC 才发现缺辅助。只读缓存，不联网现查。
  const req = new Map();
  for (const r of rt().repo.all(`SELECT code, payload_json FROM v3_ncc_ref WHERE ref_type='auxdef'`)) {
    let arr = [];
    try { arr = JSON.parse(r.payload_json || '[]'); } catch (e) { arr = []; }
    const kinds = [...new Set((Array.isArray(arr) ? arr : [])
      .map(a => AUX_KIND_OF_CODE[String((a && a.code) || '').trim()] || null).filter(Boolean))];
    if (kinds.length) req.set(String(r.code), kinds);
  }
  // 2026-12-11：带启用/禁用标记（v3_subject_disabled，迁移 0017）。disabled=true 的科目只在设置页可见，
  //   凭证「选科目」面板不再列出；不影响 ncc_ref 缓存与写入 NCC。
  //   只认本账簿科目集合里存在的 code，历史残留（科目已从 NCC 删除）不计入 disabledCount。
  const codesOf = new Set(items.map(s => String(s.code)));
  const dis = new Set(rt().repo.all(`SELECT code FROM v3_subject_disabled WHERE book=?`, [book])
    .map(r => String(r.code)).filter(c => codesOf.has(c)));
  return { book, items: items.map(s => ({ ...s, auxRequired: req.get(String(s.code)) || [], disabled: dis.has(String(s.code)) })),
    disabledCount: dis.size };
}
/** 辅助核算档案候选（只读本地 ncc_ref 缓存，供分录里的 人员/客商/班组/项目 输入提示） */
function settingsAuxRefs(q) {
  const kind = String(q.kind || '').trim();
  const refType = { customer: 'customer', counterparty: 'customer', person: 'staff', staff: 'staff', team: 'team', project: 'project' }[kind];
  if (!refType) return { kind, items: [] };
  return { kind, items: rt().repo.all(`SELECT code, name FROM v3_ncc_ref WHERE ref_type=? ORDER BY name`, [refType]) };
}
function nccSessionInfo() {
  // 2026-12-02：改为读真实会话文件。原来这里是硬编码 {exists:false, note:'会话由 8686 管理'}——
  // 2.1 已永久停机，这句话是错的，设置页会据此显示假状态（真实文件 2026-11-30 09:33 就存在，只是已过 8h 失效）。
  // 通过 ops/ncc-session 转发而不是直接调 NSV，是为了让 GET 与 refresh 用同一份
  // API_DIR 解析结果（ops 里是 env > 用户目录 > vendor 兜底），避免两处读到不同文件、自相矛盾。
  const ops = require('../../ops/ncc-session');
  return { session: ops.sessionInfo(), advice: NSV.advice() };
}
/** 辅助核算体检（只读化）：只盘点待写入草稿用到的辅助值，不逐个问 NCC（status=unchecked） */
function auxHealth(q) {
  const book = String(q.book || '').trim() || null;
  const S = AH;
  let items = S.collect({ book });
  const limit = Number(q.limit) > 0 ? Number(q.limit) : 80;
  const truncated = items.length > limit; if (truncated) items = items.slice(0, limit);
  const out = items.map(it => ({ book: it.book || book, kind: it.kind, kindLabel: S.LABEL[it.kind] || it.kind, name: it.name, drafts: it.drafts || [], subjects: it.subjects || [],
    status: 'unchecked', candidates: [], hit: null, note: '未实时查询 NCC（仅显示本地已有档案）' }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  return { book: book || 'all', items: out, summary: { ok: 0, no_exact: 0, not_found: 0, session: 0, unknown: 0, unchecked: out.length }, truncated, total: out.length,
    scannedAt: new Date().toISOString().slice(0, 19).replace('T', ' '), readOnly: true };
}
async function formInvoiceProjects() {
  const r = await FIMS.projects({ refresh: false });
  return { source: r.source, error: r.error || null, total: r.items.length, allTotal: r.allTotal == null ? null : r.allTotal, groups: r.groups || [], common: r.items, items: r.items };
}
function formInvoiceSubjects() { const items = FIMS.subjects(); return { total: items.length, items }; }
function ruleLog(q) { return { items: AUD.recentRules({ ruleName: q.rule || null, limit: Number(q.limit) || 50 }) }; }

// ---------------- 报销汇总 ----------------
// 2026-12-14：报销汇总面板改由 3.0 自己的实现提供「项目 × 类别」矩阵 + 其他项目待汇总提示。
// legacy 那份（reimbSummaryService.summary）是 2.1 的全局 4 类口径，不区分项目，跨项目发起后就对不上账了。
function reimbSummary(q) { return require('../../localwrite/reimb_summary').summary({ today: q.today || null }); }
// 2026-12-07 P5：批量任务队列（BULK_JOBS）是发起进程的内存 Map，必须读 3.0 自己那份。
// 原实现转调 legacy 副本的 jobOf —— 那份 Map 在 3.0 进程里永远是空的，轮询必然 NOT_FOUND。
function reimbRunAllJob(id) { return require('../../localwrite/reimb_summary').jobOf(id); }
function reimbTodo() { return OTR.list({}); }

module.exports = {
  health, metaProjects, financeBoard, compareOverview, compareDrill, closingBoard, closingMatrix,
  closingExecPreflight, closingExecPlan, closingExecSnapshot, closingExecRuns, closingExecRunDetail,
  transferCandidates, candidateRefreshStatus, transferBatch, transferBatches, transferSource, transferComm, transferDocs, transferDocBatchDetail, transferDocBatches, transferDocVouchers, reserveCandidates, reserveBatch, reserveBatches, reserveIssued, pendingPool,
  oaList, oaDetail, oaTimeline, oaFormInvoicePlan, oaVerifyContext,
  workbenchSummary: (q) => W.summary({ project: q.project || null }), workbenchTodos, workbenchClosed, workbenchExceptions, workbenchDoc,
  invoicesList, invoicesUncertified, invoicesUncertifiedExport, invoicesHandoverBatches, invoicesHandoverBatchDetail, invoicesAcceptPending, invoicesPoolPending, invoicesDeductionPending, invoiceDetail,
  vouchersList, vouchersPending, vouchersDrafts, voucherDraftView, vouchersBinds, vouchersPeriods, vouchersChainSummary, voucherDetail, voucherDocs, voucherLinkCandidates, voucherFormInvoicePlan,
  closureMatrix, closureOne, syncRuns, syncPrecheck, jobs,
  settingsRules, settingsConfig, settingsHealth, settingsBackups, settingsBooks, settingsSubjects, settingsAuxRefs, nccSessionInfo, auxHealth, formInvoiceProjects, formInvoiceSubjects, ruleLog,
  reimbSummary, reimbRunAllJob, reimbTodo,
  // 2026-12-07：今日简报（总览改版）——纯聚合只读，惰性 require 避免与 index 循环依赖
  dailyBrief: () => require('./dailyBrief').dailyBrief(),
  recalcPreview: (b) => require('./statusModel').recalcPreview({ project: b.project || null, limit: b.limit ? Number(b.limit) : null, docIds: Array.isArray(b.oaIds) && b.oaIds.length ? b.oaIds.map(Number) : null }),
};
