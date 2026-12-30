'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
// 凭证读模型：草稿 / 绑定 / NCC 凭证 / 分录 / 按凭证查单据
// 只读，不做业务判断
const { all, get } = require('../support/db');
const cfg = require('../support/config');
const labels = require('../support/rules').labels;
const { keywordClause } = require('../searchSql');
const N = require('../../../domain/rules');

function paging(q = {}) {
  const page = Math.max(1, Number(q.page) || 1);
  const raw = q.pageSize;
  // pageSize=0 表示「全部」（v2.1.50，用户第 36 条：凭证页取消分页）。
  // SQLite 里 LIMIT -1 等于不限制；返回 pageSize=0 是让前端知道"这是全部"，而不是 0 条。
  if (raw != null && String(raw).trim() !== '' && Number(raw) === 0) {
    return { page: 1, pageSize: 0, offset: 0, limit: -1 };
  }
  const pageSize = Math.min(200, Math.max(1, Number(raw) || 50));
  return { page, pageSize, offset: (page - 1) * pageSize, limit: pageSize };
}

/**
 * 期间筛选：支持单值（'10'）或逗号分隔多值（'07,08,09'）。
 * 前端月份条多选即传逗号串；值格式与 ncc_voucher.period 一致（两位月份）。
 */
function periodClause(col, val, where, args) {
  const ps = String(val).split(',').map(s => s.trim()).filter(Boolean);
  if (!ps.length) return;
  if (ps.length === 1) { where.push(col + '=?'); args.push(ps[0]); return; }
  where.push(col + ' IN (' + ps.map(() => '?').join(',') + ')');
  args.push(...ps);
}

/** 草稿列表 */
function drafts(q = {}) {
  const { page, pageSize, offset, limit } = paging(q);
  const where = ['1=1'], args = [];
  if (q.status) { where.push('d.status=?'); args.push(q.status); }
  if (q.book) { where.push('d.book=?'); args.push(q.book); }
  if (q.period) periodClause('d.period', q.period, where, args);
  // 2026-12-08：按单据反查草稿（单据详情抽屉用）。合并草稿的从单 oa_id 只存主单，
  // 用 json_each(oa_ids) 展开找回 —— 与 workbenchQuery.docDetail 同一口径，避免漏掉合并草稿。
  if (q.oaId != null && String(q.oaId).trim() !== '') {
    where.push('(d.oa_id=? OR EXISTS(SELECT 1 FROM json_each(d.oa_ids) je WHERE je.value=?))');
    args.push(Number(q.oaId), Number(q.oaId));
    // 单据详情只关心「现在还有没有可用的草稿」：作废的、已写入 NCC 被删的不再当成有效草稿展示
    //（作废记录留在凭证草稿页签里可查，不在这里刷屏）。显式传 status 时按传的来。
    if (!q.status) where.push("d.status <> 'cancelled'");
  }
  if (q.keyword) {
    const k = keywordClause(['d.draft_no', 'o.doc_no'], q.keyword, { amountCols: ['d.total_debit_cents'] });
    where.push(k.sql);
    args.push(...k.args);
  }
  const w = where.join(' AND ');
  const total = get(`SELECT COUNT(*) c FROM voucher_draft d
    LEFT JOIN oa_document o ON o.id=d.oa_id WHERE ${w}`, args).c;

  const items = all(`SELECT d.id, d.draft_no, d.book, d.fiscal_year, d.period, d.voucher_date,
      d.source_type, d.oa_id, d.status, d.template_version,
      d.total_debit_cents, d.total_credit_cents, d.ncc_pk_voucher, d.confirmed_at, d.created_at,
      d.ncc_num, d.ncc_vanished_at, d.ncc_vanish_note,
      o.doc_no, o.title, o.process_type, o.applicant,
      (SELECT COUNT(*) FROM voucher_bind b WHERE b.draft_id=d.id) bind_count,
      (SELECT COUNT(*) FROM oa_invoice_relation r WHERE r.oa_id=d.oa_id) invoice_count,
      (SELECT COUNT(*) FROM operation_log l WHERE l.object_type='voucher_draft'
         AND l.object_id=CAST(d.id AS TEXT) AND l.operation_type='draft.save') edit_count
    FROM voucher_draft d LEFT JOIN oa_document o ON o.id=d.oa_id
    WHERE ${w} ORDER BY d.id DESC LIMIT ? OFFSET ?`, [...args, limit, offset]);

  return {
    total, page, pageSize,
    items: items.map(x => ({ ...x, editCount: Number(x.edit_count || 0) })),
  };
}

/** 草稿详情：行 + 绑定 + 对应 NCC 凭证 */
function draftDetail(id) {
  const d = get(`SELECT * FROM voucher_draft WHERE id=?`, [id]);
  if (!d) return null;
  let lines = [];
  try { lines = JSON.parse(d.lines_json || '[]'); } catch (e) { lines = []; }
  let validation = null;
  try { validation = d.validation_json ? JSON.parse(d.validation_json) : null; } catch (e) { validation = null; }

  const binds = all(`SELECT b.*, v.posting_status, v.voucher_date, v.summary
    FROM voucher_bind b LEFT JOIN ncc_voucher v ON v.pk_voucher=b.pk_voucher
    WHERE b.draft_id=? ORDER BY b.id`, [id]);
  const oa = d.oa_id ? get(`SELECT id, doc_no, title, applicant, department, project, process_type,
      amount_cents, processing_status FROM oa_document WHERE id=?`, [d.oa_id]) : null;
  const invoices = all(`SELECT i.id, i.invoice_no, i.invoice_code, i.invoice_date, i.seller_name,
      i.total_cents, i.tax_cents, i.deductible_cents
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.voucher_id IN (SELECT voucher_id FROM voucher_bind WHERE draft_id=?)`, [id]);

  // 2026-12-08：弹窗要显示「这张草稿是哪几张单合出来的」。合并草稿只有 oa_ids，单张草稿只有 oa_id，
  //   这里统一展开成 docs（顺序按 oa_ids 原序，跟生成时的行序一致），前端直接铺 chips。
  let oaIds = [];
  try { oaIds = JSON.parse(d.oa_ids || '[]'); } catch (e) { oaIds = []; }
  if (!Array.isArray(oaIds) || !oaIds.length) oaIds = d.oa_id ? [d.oa_id] : [];
  oaIds = oaIds.map(Number).filter(Boolean);
  const docs = oaIds.length
    ? all(`SELECT id, doc_no, title, applicant, amount_cents, process_type FROM oa_document
        WHERE id IN (${oaIds.map(() => '?').join(',')})`, oaIds)
    : [];
  const byId = new Map(docs.map(x => [Number(x.id), x]));
  const docList = oaIds.map(x => byId.get(x)).filter(Boolean)
    .map(x => ({ id: x.id, docNo: x.doc_no, title: x.title, applicant: x.applicant, amountCents: x.amount_cents, processType: x.process_type }));

  return {
    id: d.id, draftNo: d.draft_no, book: d.book, fiscalYear: d.fiscal_year, period: d.period,
    voucherDate: d.voucher_date, sourceType: d.source_type, status: d.status,
    templateVersion: d.template_version,
    // 摘要 / 附单据数 / 合并单号 / NCC 写入状态：弹窗头部和草稿信息区都要用
    summary: d.summary, attachment: d.attachment, oaId: d.oa_id, oaIds,
    nccNum: d.ncc_num, nccVanishedAt: d.ncc_vanished_at, nccVanishNote: d.ncc_vanish_note,
    totalDebitCents: d.total_debit_cents, totalCreditCents: d.total_credit_cents,
    pkVoucher: d.ncc_pk_voucher, confirmedAt: d.confirmed_at,
    createdAt: d.created_at, updatedAt: d.updated_at,
    lines, validation, binds, oa, docs: docList, invoices,
  };
}

/** NCC 凭证列表（含挂账单据数、关联发票数） */
/**
 * 期间分布：月份条用它标出"哪些月有数据"，未选期间时也能显示总数。
 * period 存的是两位月份（'05'），fiscal_year 单独一列。
 */
function periods(q = {}) {
  const where = ['1=1'], args = [];
  if (q.book) { where.push('book=?'); args.push(q.book); }
  // NCC 侧已删除的凭证不参与月份条统计（0016），否则会显示「9 月 30 张」但点进去只有 28 张
  if (!q.includeVanished) where.push('vanished_at IS NULL');
  const rows = all(`SELECT fiscal_year, period, COUNT(*) count
    FROM ncc_voucher WHERE ${where.join(' AND ')}
    GROUP BY fiscal_year, period ORDER BY fiscal_year, period`, args);
  const total = rows.reduce((n, r) => n + Number(r.count || 0), 0);
  const years = [...new Set(rows.map(r => r.fiscal_year))];
  return {
    total,
    years,
    items: rows.map(r => ({ year: r.fiscal_year, period: r.period, count: r.count })),
  };
}

/**
 * 凭证环节链（2026-11-04 新增，11-04 第二版改为科目驱动）
 *
 * 起因：259 张凭证 posting_status 全是 posted，「记账」列全显示"已记账"，
 * 用户看不出这张凭证还差什么（OA 有没有挂上、票有没有提交易税、期间和号有没有回写）。
 *
 * 三段口径（全部只读，不重算业务）：
 *   OA   已关联：oa_voucher_relation 有行，或已声明「本凭证无流程」（oa_exempt=1）
 *   易税 已提交：该凭证关联的发票全部在易税 operate_status ∈ (10,15,20)
 *      —— 这里判的是「提交」（bookKeep 写完期间+号），不是「认证」；认证是 20/25，见 rules/yishui-status.json
 *   回写 已回写：该凭证关联的发票在易税明细里有 book_period = 本期 且 book_no = 本号
 *   无票凭证（借款/结转/收付）易税与回写两段不适用，记 null，不参与闭环判定
 *
 * ⚠️ 11-04 修正（用户指出 06-19 判错）：**"无票"不能一律当"不适用"。**
 *   旧口径是 inv_n===0 → 易税段不适用 → 直接闭环，于是「付保函手续费」这种
 *   借 合同履约成本 却一张票都没有的凭证被判成了闭环。
 *   现在由 rules/subjectRole 按借方科目判 needInvoice：
 *     借方含成本费用 → 必须有票；没有票 → 待上传发票（不是"不适用"）
 *     借方只有应付/资金 → 付款凭证，确实不需要票，才记不适用
 *   反向也判：付款凭证（借方是应付）却挂了发票 → 关联有误，同样不算闭环。
 *
 * 闭环 = OA（关联或无流程）&& 非关联有误 &&（不需票 或 （易税已提交且已回写））
 *
 * ⚠️ 2026-11-09 用户裁决：**「已记账」不再参与闭环。** 凭证写进 NCC 就算干完，
 *   不再要求回 NCC 审核记账后刷新。posting_status 仍从 NCC 同步进库并随行返回（posted 字段），
 *   仅供查询/对账，不阻断、不显示为待办。
 */
const YS_SUBMITTED = labels.yishuiStatuses('submitted');
const YS_SUBMITTED_PH = YS_SUBMITTED.map(() => '?').join(',');
const subjRole = require('../support/rules').subjectRole;
const closingVoucher = require('../support/rules').closingVoucher;

/**
 * 「这张凭证按科目应该有多少票」的金额（含税口径），2026-11-12 用户第 37 条新增。
 *
 * 起因：梅园 01 期 1 号（借 140301 主要材料 28,495,434.87 + 借 22211101 进项 3,704,406.53，
 *   贷 应付 32,199,841.40）声明无流程后只传了 1 张 3,158,400 的票，
 *   因为闭环只判「关联票是否都已提交」（张数），没判金额，凭证直接绿了，差 29,041,441.40 没人发现。
 *
 * 口径：借方 role='cost'（成本费用/存货，含原材料、合同履约成本）+ 进项税科目（22211101/222115）
 *   = 该凭证应有的含税票额。与 subjectRole 同一套判定，不另立口径。
 */
const IN_TAX_CODE = /^(22211101|222115)/;
const INV_TOL_CENTS = 0;   /* 3.0 零容差（F-336），原 200 */   // 2 元容差，与 OA 段 short > 2 一致

function needInvoiceCentsOfLines(lines) {
  let need = 0;
  for (const l of lines || []) {
    const d = Number(l.debit_cents == null ? l.debitCents : l.debit_cents) || 0;
    // 2026-11-12：红字借方（负数）必须参与 —— 调整凭证会「先冲后补」：
    //   松岭 07-21 借 140302 −6,500（冲 6 月 31# 含税入库）+5,752.21 + 借 222115 747.79，
    //   该凭证实际新增票额 3,682 = 挂票，按 `d<=0 跳过` 算成 10,182，白报 6,500 缺口。
    //   口径与 form-v4 的形式发票推导一致（那里也是 debit_cents <> 0）。
    if (d === 0) continue;
    const r = subjRole.roleOf(l);
    if (r === 'cost') need += d;
    else if (r === 'tax' && IN_TAX_CODE.test(String(l.subject_code == null ? l.subjectCode : l.subject_code))) need += d;
  }
  return need;
}

/** 同上，但入参是 SQL 拼的 `code~path~cents,...`（列表/汇总一次算完，不再逐张回查分录） */
function needInvoiceCentsOfConcat(s) {
  if (!s) return 0;
  let need = 0;
  for (const seg of String(s).split(',')) {
    const i = seg.lastIndexOf('~');
    if (i < 0) continue;
    const d = Number(seg.slice(i + 1)) || 0;
    // 红字借方参与（同 needInvoiceCentsOfLines，2026-11-12）
    if (d === 0) continue;
    const rest = seg.slice(0, i);
    const j = rest.indexOf('~');
    const code = j < 0 ? rest : rest.slice(0, j);
    const p = j < 0 ? '' : rest.slice(j + 1);
    const r = subjRole.roleOf({ subject_code: code, subject_path: p });
    if (r === 'cost') need += d;
    else if (r === 'tax' && IN_TAX_CODE.test(String(code))) need += d;
  }
  return need;
}

const CHAIN_LABEL = {
  closed: '已闭环',
  oa: '待关联单据',
  mislink: '关联有误',
  // posting 已于 2026-11-09 取消（用户裁决：凭证写入 NCC 即完成，不等审核/记账）
  invoice: '待上传发票',
  yishui: '待提交易税',
  writeback: '待回写易税',
};

/**
 * 凭证关联票的「逻辑行」计数 —— **与列表 SQL 完全同一口径**（INV_N / INV_SUB / INV_WB）。
 *
 * 2026-11-13：详情原来传 `invoices.length`（票级），列表传逻辑行数（一张票在易税拆成
 * 多行时 >1），于是同一张凭证「列表＝待提交易税、详情＝已闭环」（松岭 10 期 30 号实测）。
 * 明细行的存在是有意义的：易税把一张票拆成多行时，需要逐行提交/回写，票级计数会漏。
 * 所以把详情也改成行级，两条链路由同一段 SQL 决定。
 */
function invoiceCountsOf(voucherId, fiscalYear, period, voucherNo) {
  const n = get(`SELECT COALESCE(SUM(CASE WHEN c.n > 0 THEN c.n ELSE 1 END),0) c
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    LEFT JOIN (SELECT inv_no, COUNT(*) n FROM ${YS_LOGICAL} GROUP BY inv_no) c ON c.inv_no=i.invoice_no
    WHERE r.voucher_id=?`, [voucherId]).c;
  const sub = get(`SELECT COUNT(*) c FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    JOIN ${YS_LOGICAL} t ON t.inv_no=i.invoice_no JOIN yishui_invoice_line l ON l.id=t.lid
    WHERE r.voucher_id=? AND l.operate_status IN (${YS_SUBMITTED_PH})`, [voucherId, ...YS_SUBMITTED]).c;
  const wb = get(`SELECT COUNT(*) c FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    JOIN ${YS_LOGICAL} t ON t.inv_no=i.invoice_no JOIN yishui_invoice_line l ON l.id=t.lid
    WHERE r.voucher_id=?
      AND ((l.book_period = ? AND TRIM(IFNULL(l.book_no,'')) = ?)
        OR EXISTS (SELECT 1 FROM manual_decision md WHERE md.object_type='relation' AND md.decision_type='writeback_verified'
          AND md.dedupe_key='wbv|' || r.voucher_id || '|' || r.invoice_id))`,
  [voucherId, `${fiscalYear}-${period}`, String(voucherNo)]).c;
  return { n: Number(n || 0), sub: Number(sub || 0), wb: Number(wb || 0) };
}

/**
 * @param {object} v 行（oa_count / oa_exempt / inv_n / inv_sub / inv_wb / posting_status）
 * @param {object} role rules/subjectRole.voucherRole 的结果（缺省按无票不适用处理）
 * @param {object} closing rules/closingVoucher.classify 的结果（命中结转凭证时直接闭环）
 */
function chainOf(v, role, closing) {
  const invN = Number(v.inv_n || 0);
  const invSub = Number(v.inv_sub || 0);
  const invWb = Number(v.inv_wb || 0);
  const oaCount = Number(v.oa_count || 0);
  const exempt = Number(v.oa_exempt || 0) === 1;
  const postedOk = v.posting_status === 'posted';
  // 结转凭证（合同履约成本转主营业务成本 / 收入结转本年利润 / 成本费用结转本年利润）：
  // 月末结转天然没有 OA 单据、也没有发票，按科目判会永远挂在「待关联单据」「待上传发票」
  // （借方 6401 主营业务成本判 cost → needInvoice=true）。命中即闭环，见 rules/closingVoucher.js。
  const close = (closing && closing.closing) ? closing : null;

  // ---- OA 段：按「占用金额」判，不看「挂过几张」（2026-11-04 改） ----
  // 旧口径 oa_count>0 就绿：报销挂第一张单就变绿（其实还差 3 张），
  // 借款单 11,200 分两张凭证各付 5,600 时两处都显示"整单已挂"。
  const debit = Number(v.debit_cents || 0);
  const alloc = Number(v.oa_alloc == null ? -1 : v.oa_alloc);
  const gap = Number(v.oa_gap_cents || 0);
  const need = Math.max(0, debit - gap);          // 还应该由单据覆盖多少
  const short = Math.max(0, need - Math.max(0, alloc));
  let oaState;
  if (close) oaState = 'na';                      // 结转凭证：不需要单据，等同「无流程」
  else if (exempt) oaState = 'na';
  else if (oaCount === 0 || alloc <= 0) oaState = 'none';
  else if (short > 0) oaState = 'partial';   /* 3.0 零容差 */
  else oaState = 'full';
  const oaOk = oaState === 'na' || oaState === 'full';
  const needInv = close ? false : !!(role && role.needInvoice);
  const roleKey = (role && role.role) || null;

  // ---- 票额段：关联发票含税合计有没有覆盖「按科目应有的票额」（2026-11-12 加） ----
  // 旧口径只看张数（invSub === invN），挂 1 张小票就绿；现在补金额校验。
  // 调用方没传 need_inv_cents（例如历史调用）时不校验，保持原行为。
  const invTotal = v.inv_total_cents == null ? null : Number(v.inv_total_cents);
  const needInvCents = v.need_inv_cents == null ? null : Number(v.need_inv_cents);
  const invShort = (needInvCents != null && invTotal != null)
    ? Math.max(0, needInvCents - invTotal) : 0;
  let ysOk = null, wbOk = null;
  if (invN > 0) { ysOk = invSub === invN; wbOk = invWb === invN; }
  else if (needInv) { ysOk = false; wbOk = false; }   // 该有票却没有 → 卡在"待上传发票"
  // 票挂了但金额不够：哪怕都提交了，也不闭环，回去补票
  const invShortBlock = !close && needInv && invShort > INV_TOL_CENTS;
  if (invShortBlock) { ysOk = false; wbOk = false; }

  // 付款凭证挂了票：科目与票互相矛盾，先按关联有误处理，不硬判闭环
  //
  // ⚠️ 2026-11-09：本地还没有分录时不能判「关联有误」。
  //   刚写入 NCC 的凭证（分录要等同步/刷新才落到本地）role 判不出来 → roleKey 为 other，
  //   于是报销凭证被误标「关联有误」（11 期 5/6 号）。无分录只说明数据没到，不说明科目与票矛盾。
  //   real_line_count 由 SQL 现算；没提供时退回 line_count，两者都为 0 才认「没有分录」。
  const lineCount = v.real_line_count != null ? Number(v.real_line_count) : Number(v.line_count || 0);
  const linesKnown = lineCount > 0;
  const mislink = !close && invN > 0 && roleKey != null && roleKey !== 'expense' && linesKnown;

  // ---- 人工核实闭环（2026-11-12，0015_manual_close）----
  // 票额对不上但业务上已核清的凭证（用户第 38 条：松岭 07-21 是对 6 月 31# 漏记税额的调整，
  // 票随原凭证报过，本凭证不该再要求票）。人工确认后整链放行，优先级最高。
  // 只跳过判定：不解绑发票、不动 oa_gap_cents、不改金额。
  const manuallyClosed = Number(v.manual_closed || 0) === 1;

  let block = null;
  if (manuallyClosed) block = null;
  else if (!oaOk) block = 'oa';
  else if (mislink) block = 'mislink';
  else if (ysOk === false) block = (invN === 0 || invShortBlock) ? 'invoice' : 'yishui';
  else if (wbOk === false) block = 'writeback';

  return {
    oa: oaOk, oaExempt: exempt, posted: postedOk, yishui: ysOk, writeback: wbOk,
    oaState, oaCount,
    oaAllocCents: Math.max(0, alloc), oaNeedCents: need,
    oaShortCents: short, oaGapCents: gap,
    invoiceCount: invN, invoiceSubmitted: invSub, invoiceWrittenBack: invWb,
    invoiceTotalCents: invTotal, invoiceNeedCents: needInvCents,
    // 结转/出库凭证本来就不要票，缺口置 0，免得前端把「应计金额」当成欠票
    invoiceShortCents: close ? 0 : invShort,
    needInvoice: needInv, role: roleKey, roleVersion: (role && role.version) || null,
    expected: (role && role.expected) || [],
    costSubjects: close ? [] : ((role && role.costSubjects) || []),
    mislink,
    // 2026-12-10（方案 A）：关联票停在易税 15（已验收）且期间/号不是本凭证 → 「回写」会被 15 卡死，
    //   前端据此出「重新回写」按钮（p7 /api/vouchers/:id/rewrite 五步）。调用方不传就是 false，零影响。
    rewrite15: Number(v.rewrite15 || 0) > 0,
    // 结转凭证：kind 供筛选/统计，label 给人看，note 一句话解释为什么不用管
    closing: close ? { kind: close.kind, label: close.label, ruleVersion: close.version } : null,
    closingNote: close ? closingVoucher.note(close) : null,
    // 人工核实留痕（谁、什么时候、为什么）——前端要能看见是自己标的，也能撤销
    manualClosed: manuallyClosed ? {
      note: v.manual_close_note || null,
      by: v.manual_close_by || null,
      at: v.manual_close_at || null,
    } : null,
    closed: block === null, block,
    // 待关联（一张都没挂）与待补关联（挂了但金额没齐）分开说，用户才知道是"还没开始"还是"还差钱"
    label: manuallyClosed ? '已人工核实'
      : close ? '已闭环'
        : (block === 'oa' && oaState === 'partial' ? '待补关联'
          : (block === 'invoice' && invN > 0 ? '待补发票' : CHAIN_LABEL[block || 'closed'])),
  };
}

/**
 * 关联发票数 / 已提交易税数 / 已回写数 —— 行级口径（2026-11-12 用户裁定）。
 * 旧口径按「票」计：EXISTS 任一行已提交即整票算提交。但易税同一 T0 会按费用性质拆行
 * （实例：ID0047 = 720 差旅已提交 + 120 未提交），未提交的行被整票盖住，
 * 凭证一直显示「已提交」，120 躺了三个月没人发现。
 * 0017 新口径：有源端 invoiceId 时一行一号，同额拆行也分别计；旧快照只在整票
 * 都没有源端 ID 时按「票号+金额」折叠，避免新旧历史行混算两遍。分母 = 关联票的
 * 逻辑行总数（票还没采集进易税时按 1 行计，保持"没提交"可见），分子 = 状态/回写
 * 命中的行数。submitYishui 动作路径仍是票级，留给 2C 按行改造。
 */
// 0017：有源端 invoiceId 时一行一号，同额拆行也分别计；旧快照只在整票都没有
// 源端 ID 时按「票号+金额」兜底，避免新旧历史行混算两遍。
const YS_LOGICAL = `(SELECT inv_no, MAX(id) lid
  FROM yishui_invoice_line l
  WHERE IFNULL(l.source_invoice_id,'') <> ''
     OR NOT EXISTS (SELECT 1 FROM yishui_invoice_line x
                    WHERE x.inv_no=l.inv_no AND IFNULL(x.source_invoice_id,'') <> '')
  GROUP BY inv_no,
    CASE WHEN IFNULL(l.source_invoice_id,'') <> ''
      THEN 'id:' || l.source_invoice_id
      ELSE 'legacy:' || IFNULL(l.amount_tax_cents,0) END)`;
const INV_N = `(SELECT COALESCE(SUM(CASE WHEN c.n > 0 THEN c.n ELSE 1 END), 0)
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    LEFT JOIN (SELECT inv_no, COUNT(*) n FROM ${YS_LOGICAL} GROUP BY inv_no) c ON c.inv_no=i.invoice_no
    WHERE r.voucher_id=v.id)`;
const INV_SUB = `(SELECT COUNT(*) FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    JOIN ${YS_LOGICAL} t ON t.inv_no=i.invoice_no JOIN yishui_invoice_line l ON l.id=t.lid
    WHERE r.voucher_id=v.id AND l.operate_status IN (${YS_SUBMITTED_PH}))`;
const INV_WB = `(SELECT COUNT(*) FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    JOIN ${YS_LOGICAL} t ON t.inv_no=i.invoice_no JOIN yishui_invoice_line l ON l.id=t.lid
    WHERE r.voucher_id=v.id
      AND ((l.book_period = v.fiscal_year || '-' || v.period
            AND TRIM(IFNULL(l.book_no,'')) = CAST(v.voucher_no AS TEXT))
        OR EXISTS (SELECT 1 FROM manual_decision md WHERE md.object_type='relation' AND md.decision_type='writeback_verified'
          AND md.dedupe_key='wbv|' || r.voucher_id || '|' || r.invoice_id)))`;

/** 关联发票含税合计（票额校验用，2026-11-12）
 *  只算正数票：红字票（负数）是对某行的冲减，不应抵掉别的科目的应计票额，
 *  否则「办公费 600 + 食堂红字 −300」这类工资凭证会被误判少票 300。 */
const INV_TOTAL = `(SELECT IFNULL(SUM(CASE WHEN i.total_cents>0 THEN i.total_cents ELSE 0 END),0)
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id WHERE r.voucher_id=v.id)`;

/** 借方分录 `code~path~cents`，供 needInvoiceCentsOfConcat 算应计票额 */
const DEBIT_LINES = `(SELECT GROUP_CONCAT(l.subject_code || '~' || IFNULL(l.subject_path,'') || '~' || l.debit_cents, ',')
    FROM ncc_voucher_line l WHERE l.voucher_id=v.id AND l.debit_cents<>0)`;

/**
 * 整张凭证的分录（借/贷两方都要）—— 结转凭证识别用（rules/closingVoucher）。
 * 只拼 direction~code~path，单张凭证最多百来行，几 KB，列表页可接受。
 * `debit_paths` 只有借方，判不出「借主营业务成本 / 贷合同履约成本」这种形态。
 */
const ALL_LINES = `(SELECT GROUP_CONCAT(l.direction || '~' || l.subject_code || '~' || IFNULL(l.subject_path,''), ',')
    FROM ncc_voucher_line l WHERE l.voucher_id=v.id)`;

/** NCC 凭证列表（含首行科目/辅助核算、挂账单据数、关联发票数、环节链） */
function vouchers(q = {}) {
  const { page, pageSize, offset, limit } = paging(q);
  const where = ['1=1'], args = [];
  // NCC 侧已删除的凭证默认不显示（0016_voucher_vanished）：同步比对发现 NCC 没有它了就软标记；
  // 传 includeVanished=1 才列出来（排查/核对用），详情页始终可按 id 打开。
  if (!q.includeVanished) where.push('v.vanished_at IS NULL');
  if (q.book) { where.push('v.book=?'); args.push(q.book); }
  if (q.period) periodClause('v.period', q.period, where, args);
  if (q.posting) { where.push('v.posting_status=?'); args.push(q.posting); }
  if (q.keyword) {
    const k = keywordClause(['v.pk_voucher', 'v.summary', 'CAST(v.voucher_no AS TEXT)'], q.keyword,
      { amountCols: ['v.debit_cents'] });
    where.push(k.sql);
    args.push(...k.args);
  }
  const w = where.join(' AND ');
  const total = get(`SELECT COUNT(*) c FROM ncc_voucher v WHERE ${w}`, args).c;

  const items = all(`SELECT v.id, v.pk_voucher, v.book, v.fiscal_year, v.period, v.voucher_no,
      v.voucher_date, v.summary, v.debit_cents, v.credit_cents, v.line_count, v.posting_status,
      v.oa_exempt, v.oa_exempt_note, v.oa_gap_cents, v.oa_gap_note,
      v.manual_closed, v.manual_close_note, v.manual_close_by, v.manual_close_at,
      v.vanished_at, v.vanish_note,
      (SELECT COUNT(*) FROM oa_voucher_relation r WHERE r.voucher_id=v.id) oa_count,
      (SELECT IFNULL(SUM(IFNULL(r2.allocation_cents, o2.amount_cents)),0)
         FROM oa_voucher_relation r2 JOIN oa_document o2 ON o2.id=r2.oa_id
        WHERE r2.voucher_id=v.id) oa_alloc,
      (SELECT COUNT(*) FROM invoice_voucher_relation r WHERE r.voucher_id=v.id) invoice_count,
      (SELECT l.subject_code FROM ncc_voucher_line l WHERE l.voucher_id=v.id
         ORDER BY l.line_no LIMIT 1) first_subject_code,
      (SELECT l.subject_name FROM ncc_voucher_line l WHERE l.voucher_id=v.id
         ORDER BY l.line_no LIMIT 1) first_subject_name,
      (SELECT l.subject_path FROM ncc_voucher_line l WHERE l.voucher_id=v.id
         ORDER BY l.line_no LIMIT 1) first_subject_path,
      (SELECT l.aux_json FROM ncc_voucher_line l WHERE l.voucher_id=v.id
         ORDER BY l.line_no LIMIT 1) first_aux_json,
      (SELECT l.aux_json FROM ncc_voucher_line l WHERE l.voucher_id=v.id
         AND l.aux_json LIKE '%班组%' LIMIT 1) team_aux_json,
      (SELECT GROUP_CONCAT(l.subject_code || '|' || IFNULL(l.subject_path,'')) FROM ncc_voucher_line l
         WHERE l.voucher_id=v.id AND l.debit_cents>0) debit_paths,
      ${ALL_LINES} all_lines,
      ${INV_N} inv_n, ${INV_SUB} inv_sub, ${INV_WB} inv_wb,
      ${INV_TOTAL} inv_total, ${DEBIT_LINES} debit_lines,
      (SELECT COUNT(*) FROM ncc_voucher_line l WHERE l.voucher_id=v.id) real_line_count,
      -- 2026-12-10（方案 A）：有票停在易税「已验收(15)」且期间/号不是本凭证 → 回写会被 15 卡死，
      --   凭证页据此出「重新回写」按钮（五步：退验收→取消提交→补算抵扣→重提→恢复验收，经网关带补偿）。
      -- 2026-12-15（号段映射 + F-382 分流）： widened 到全部「已提交（10/15）」且期间/号不是本凭证的行 ——
      --   重排后易税留旧号（10 也能被 F-378 noop 跳过，普通回写改不了号）、或易税现值指向别证（F-382，36 号是 10）都在此列。
      (SELECT COUNT(*) FROM invoice_voucher_relation r3 JOIN invoice i3 ON i3.id=r3.invoice_id
         JOIN ${YS_LOGICAL} t3 ON t3.inv_no=i3.invoice_no JOIN yishui_invoice_line l3 ON l3.id=t3.lid
        WHERE r3.voucher_id=v.id AND l3.operate_status IN (${YS_SUBMITTED_PH})
          AND (IFNULL(l3.book_period,'') != v.fiscal_year || '-' || v.period
               OR TRIM(IFNULL(l3.book_no,'')) != CAST(v.voucher_no AS TEXT))
          AND NOT EXISTS (SELECT 1 FROM manual_decision md WHERE md.object_type='relation' AND md.decision_type='writeback_verified'
            AND md.dedupe_key='wbv|' || r3.voucher_id || '|' || r3.invoice_id)) rewrite15
    FROM ncc_voucher v WHERE ${w}
    ORDER BY v.period DESC, v.voucher_no DESC, v.id DESC LIMIT ? OFFSET ?`,
  [...YS_SUBMITTED, ...YS_SUBMITTED, ...args, limit, offset]);

  const R = cfg.load().rules;
  return {
    total, page, pageSize,
    items: items.map(v => {
      let aux = null;
      try { aux = v.first_aux_json ? JSON.parse(v.first_aux_json) : null; } catch (e) { aux = null; }
      let team = null;
      try { team = v.team_aux_json ? JSON.parse(v.team_aux_json) : null; } catch (e) { team = null; }

      // 科目的中文全名（去编码、去"结算额/付款额"这类计量尾缀）；编码只在 title 里出现
      const label = subjectLabelOf(v.first_subject_path, v.first_subject_name, v.first_subject_code);
      const role = subjRole.roleOfPaths(v.debit_paths, v.first_subject_code);
      const chain = chainOf(Object.assign({}, v, {
        inv_total_cents: v.inv_total,
        need_inv_cents: needInvoiceCentsOfConcat(v.debit_lines),
      }), role, closingVoucher.classifyConcat(v.all_lines));
      const vd = N.verdict.ofVoucher({ chain }, R);

      return {
        ...v,
        vanished: !!v.vanished_at,
        firstSubject: label || null,
        firstSubjectPath: v.first_subject_path || null,
        firstSubjectCode: v.first_subject_code || null,
        // 辅助核算按「客商 / 班组 / 人员档案 / 项目」顺序拼，同一项只留一次
        firstAux: mergeAux(Array.isArray(aux) ? aux : (aux ? [String(aux)] : []),
          Array.isArray(team) ? team : (team ? [String(team)] : [])),
        chain,
        verdict: vd.verdict,
        verdictCode: vd.code,
      };
    }),
  };
}

/**
 * 科目中文名（去计量尾缀）；路径与名称都空时按科目码还原一级科目名。
 * 典型场景：结转凭证借方行 `6401 / null / null`（NCC 只给了科目码），
 * 以前列表「首行科目」显示 `--`，看不出这是「主营业务成本」。
 */
function subjectLabelOf(path, name, code) {
  return subjRole.subjectLabel(path, name)
    || closingVoucher.headOf({ subject_path: path, subject_code: code })
    || name || '';
}

/** 辅助核算合并：首行自带的为主，班组从凭证任意一行补（付款凭证的班组常挂在贷方行） */
const AUX_ORDER = ['客商', '班组', '人员档案', '项目', '部门'];
function mergeAux(base, extra) {
  const map = new Map();
  const put = s => {
    const k = String(s).split(/[：:]/)[0].trim();
    if (!map.has(k)) map.set(k, String(s));
  };
  base.forEach(put);
  extra.forEach(s => {
    const k = String(s).split(/[：:]/)[0].trim();
    if (k === '班组' && !map.has(k)) map.set(k, String(s));
  });
  return [...map.entries()]
    .sort((a, b) => {
      const ia = AUX_ORDER.indexOf(a[0]), ib = AUX_ORDER.indexOf(b[0]);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    })
    .map(x => x[1]);
}

/** 凭证详情：分录 + 关联单据 + 关联发票 + 绑定草稿 */
function voucherDetail(idOrPk) {
  const v = /^\d+$/.test(String(idOrPk))
    ? get('SELECT * FROM ncc_voucher WHERE id=?', [Number(idOrPk)])
    : get('SELECT * FROM ncc_voucher WHERE pk_voucher=?', [String(idOrPk)]);
  if (!v) return null;

  const lines = all(`SELECT line_no, direction, subject_path, subject_code, subject_name, summary,
      debit_cents, credit_cents, aux_json, line_date
    FROM ncc_voucher_line WHERE voucher_id=? ORDER BY line_no`, [v.id]).map(l => {
    let aux = null;
    try { aux = l.aux_json ? JSON.parse(l.aux_json) : null; } catch (e) { aux = null; }
    const list = Array.isArray(aux) ? aux.map(String) : (aux ? [String(aux)] : []);
    return {
      ...l, aux: list,
      // 辅助核算一条一行展示：客商：xxx / 班组：xxx（NCC 只给中文标签，不拆键值）
      auxText: list.join('；') || null,
      subjectFull: l.subject_path || [l.subject_code, l.subject_name].filter(Boolean).join(' '),
      // 中文科目名（去计量尾缀），列表与分录都以它为主显示，编码降为副信息
      subjectLabel: subjectLabelOf(l.subject_path, l.subject_name, l.subject_code) || l.subject_name || '',
    };
  });

  // 挂账单据带「本次占用」与该单在别处的占用：一张单可以分给多张凭证（借款分次支付）
  const docs = all(`SELECT o.id AS oa_id, o.doc_no, o.title, o.applicant, o.amount_cents,
      o.processing_status, o.process_type, r.matched_by, r.confidence,
      r.allocation_cents, r.allocation_mode,
      IFNULL(r.allocation_cents, o.amount_cents) AS alloc_cents,
      (SELECT IFNULL(SUM(IFNULL(r2.allocation_cents, o2.amount_cents)),0)
         FROM oa_voucher_relation r2 JOIN oa_document o2 ON o2.id=r2.oa_id
        WHERE r2.oa_id=o.id) doc_used_cents,
      (SELECT COUNT(*) FROM oa_voucher_relation r2 WHERE r2.oa_id=o.id) doc_voucher_count
    FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id
    WHERE r.voucher_id=? ORDER BY o.id`, [v.id]).map(d => ({
    ...d,
    docRemainCents: Math.max(0, Number(d.amount_cents || 0) - Number(d.doc_used_cents || 0)),
  }));

  const ysPeriod = v.fiscal_year && v.period ? `${v.fiscal_year}-${v.period}` : '\u0000';
  const invoices = all(`SELECT i.id, i.invoice_no, i.invoice_code, i.invoice_date, i.seller_name,
      i.total_cents, i.tax_cents, i.deductible_cents, r.writeback_status,
      IFNULL((SELECT MAX(l.operate_status) FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no),'') ys_status,
      -- 该票在易税有「已提交（10/15）」且期间/号不是本凭证的行（方案 A + 2026-12-15：重排旧号/F-382 也需五步重写入口，不再只认 15）
      (SELECT COUNT(*) FROM yishui_invoice_line l2 WHERE l2.inv_no=i.invoice_no AND l2.operate_status IN (${YS_SUBMITTED_PH})
         AND (IFNULL(l2.book_period,'') != ? OR TRIM(IFNULL(l2.book_no,'')) != ?)) ys15_stale,
      (SELECT MAX(CASE WHEN l.book_period=? AND TRIM(IFNULL(l.book_no,''))=? THEN 1 ELSE 0 END)
         FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no) wb_hit,
      -- 回写进易税的费用类型（0012_wb_cost 起由 applyRow 落库）：优先取与本凭证期间/号相符的行
      (SELECT l.cost_type FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.cost_type IS NOT NULL
         ORDER BY (l.book_period=? AND TRIM(IFNULL(l.book_no,''))=?) DESC, l.id DESC LIMIT 1) ys_cost_type,
      (SELECT l.cost_type_name FROM yishui_invoice_line l WHERE l.inv_no=i.invoice_no AND l.cost_type_name IS NOT NULL
         ORDER BY (l.book_period=? AND TRIM(IFNULL(l.book_no,''))=?) DESC, l.id DESC LIMIT 1) ys_cost_name,
      -- 2026-12-17：已按「核实对应关系」登记（发票已认证，易税改不了号）→ 该票回写按已核实放行
      (SELECT COUNT(*) FROM manual_decision md WHERE md.object_type='relation' AND md.decision_type='writeback_verified'
         AND md.dedupe_key='wbv|' || CAST(? AS TEXT) || '|' || i.id) wbv
    FROM invoice_voucher_relation r JOIN invoice i ON i.id=r.invoice_id
    WHERE r.voucher_id=? ORDER BY i.id`,
    [...YS_SUBMITTED, ysPeriod, String(v.voucher_no), ysPeriod, String(v.voucher_no), ysPeriod, String(v.voucher_no), ysPeriod, String(v.voucher_no), String(v.id), v.id]).map(i => {
    const wbv = Number(i.wbv || 0) > 0;
    return {
      ...i,
      ysSubmitted: YS_SUBMITTED.includes(String(i.ys_status)),
      ysWrittenBack: Number(i.wb_hit) === 1 || wbv,
      ys15_stale: wbv ? 0 : i.ys15_stale,
    };
  });

  const binds = all(`SELECT b.*, d.draft_no, d.status AS draft_status
    FROM voucher_bind b LEFT JOIN voucher_draft d ON d.id=b.draft_id
    WHERE b.pk_voucher=?`, [v.pk_voucher]);

  const history = all(`SELECT period, voucher_no, seen_at FROM ncc_voucher_history
    WHERE pk_voucher=? ORDER BY seen_at DESC LIMIT 10`, [v.pk_voucher]);

  const role = subjRole.voucherRole(lines);
  const invCounts = invoiceCountsOf(v.id, v.fiscal_year, v.period, v.voucher_no);
  // 占用合计（不是单据金额合计）：同一张单挂在多张凭证上时，只有 alloc 才算本凭证的
  const docsSumCents = docs.reduce((s, d) => s + Number(d.alloc_cents || 0), 0);
  const docsDiffCents = docs.length ? Number(v.debit_cents || 0) - docsSumCents : null;
  const chain = chainOf({
    oa_count: docs.length, oa_exempt: v.oa_exempt,
    debit_cents: v.debit_cents, oa_gap_cents: v.oa_gap_cents,
    // 人工核实闭环（0015）：详情是手工拼对象的，漏传就等于这条标记不生效
    manual_closed: v.manual_closed,
    manual_close_note: v.manual_close_note,
    manual_close_by: v.manual_close_by,
    manual_close_at: v.manual_close_at,
    oa_alloc: docsSumCents,
    // 票数按易税「逻辑行」算，与列表同一段 SQL（2026-11-13 统一口径）
    inv_n: invCounts.n,
    inv_sub: invCounts.sub,
    inv_wb: invCounts.wb,
    inv_total_cents: invoices.reduce((s, i) => s + (Number(i.total_cents || 0) > 0 ? Number(i.total_cents) : 0), 0),
    need_inv_cents: needInvoiceCentsOfLines(lines),
    // 2026-12-10（方案 A）：详情不另跑子查询，直接用发票行现算：有票停在易税 15 且
    //   期间/号不是本凭证 → 与列表 rewrite15 同口径，前端出「重新回写」按钮。
    rewrite15: invoices.some(i => Number(i.ys15_stale) > 0) ? 1 : 0,
    posting_status: v.posting_status,
    line_count: v.line_count, real_line_count: (lines || []).length,
  }, role, closingVoucher.classify(lines));
  const vd = N.verdict.ofVoucher({ chain }, cfg.load().rules);

  return {
    id: v.id, pkVoucher: v.pk_voucher, book: v.book, fiscalYear: v.fiscal_year, period: v.period,
    voucherNo: v.voucher_no, voucherDate: v.voucher_date, summary: v.summary,
    // NCC 侧已删除（0016）：详情仍可打开，前端顶部给红条，别让人拿它去报税/对账
    vanished: !!v.vanished_at,
    vanishedAt: v.vanished_at || null,
    vanishNote: v.vanish_note || null,
    debitCents: v.debit_cents, creditCents: v.credit_cents, lineCount: v.line_count,
    postingStatus: v.posting_status, firstSeenAt: v.first_seen_at, lastSeenAt: v.last_seen_at,
    oaExempt: Number(v.oa_exempt || 0) === 1, oaExemptNote: v.oa_exempt_note || null,
    lines, docs, invoices, binds, history, role,
    docsSumCents, docsDiffCents,
    chain, verdict: vd.verdict, verdictCode: vd.code,
  };
}

/** 按凭证查单据（手册 §7.5） */
function docsOfVoucher(id) {
  const v = get('SELECT id FROM ncc_voucher WHERE id=?', [Number(id)]);
  if (!v) return null;
  const rows = all(`SELECT o.id AS oa_id, o.doc_no, o.title, o.applicant, o.project,
      o.amount_cents, o.processing_status, r.matched_by, r.confidence
    FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id
    WHERE r.voucher_id=? ORDER BY o.id`, [v.id]);
  return { voucherId: v.id, total: rows.length, items: rows,
    amountCents: rows.reduce((s, r) => s + Number(r.amount_cents || 0), 0) };
}

/** 绑定清单 */
function binds(q = {}) {
  const { page, pageSize, offset } = paging(q);
  const total = get('SELECT COUNT(*) c FROM voucher_bind').c;
  const items = all(`SELECT b.id, b.draft_id, b.pk_voucher, b.book, b.period, b.voucher_no,
      b.bound_by, b.bound_at, d.draft_no, d.status AS draft_status,
      v.posting_status, v.debit_cents
    FROM voucher_bind b
    LEFT JOIN voucher_draft d ON d.id=b.draft_id
    LEFT JOIN ncc_voucher v ON v.pk_voucher=b.pk_voucher
    ORDER BY b.id DESC LIMIT ? OFFSET ?`, [pageSize, offset]);
  return { total, page, pageSize, items };
}

/**
 * 环节状态分布（KPI 用）
 * 与列表同口径：复用 chainOf，不另算一套，避免"上面写 100、列表数 102"。
 */
function chainSummary(q = {}) {
  const where = ['1=1'], args = [];
  if (!q.includeVanished) where.push('v.vanished_at IS NULL');
  if (q.book) { where.push('v.book=?'); args.push(q.book); }
  if (q.period) periodClause('v.period', q.period, where, args);
  const rows = all(`SELECT v.posting_status, v.oa_exempt, v.debit_cents, v.oa_gap_cents, v.manual_closed,
      (SELECT COUNT(*) FROM oa_voucher_relation r WHERE r.voucher_id=v.id) oa_count,
      (SELECT IFNULL(SUM(IFNULL(r2.allocation_cents, o2.amount_cents)),0)
         FROM oa_voucher_relation r2 JOIN oa_document o2 ON o2.id=r2.oa_id
        WHERE r2.voucher_id=v.id) oa_alloc,
      (SELECT GROUP_CONCAT(l.subject_code || '|' || IFNULL(l.subject_path,'')) FROM ncc_voucher_line l
         WHERE l.voucher_id=v.id AND l.debit_cents>0) debit_paths,
      ${ALL_LINES} all_lines,
      ${INV_N} inv_n, ${INV_SUB} inv_sub, ${INV_WB} inv_wb,
      ${INV_TOTAL} inv_total, ${DEBIT_LINES} debit_lines,
      (SELECT COUNT(*) FROM ncc_voucher_line l WHERE l.voucher_id=v.id) real_line_count
    FROM ncc_voucher v WHERE ${where.join(' AND ')}`, [...YS_SUBMITTED, ...args]);
  const by = { closed: 0, oa: 0, mislink: 0, posting: 0, invoice: 0, yishui: 0, writeback: 0 };
  for (const r of rows) {
    const c = chainOf(Object.assign({}, r, {
      inv_total_cents: r.inv_total,
      need_inv_cents: needInvoiceCentsOfConcat(r.debit_lines),
    }), subjRole.roleOfPaths(r.debit_paths, null), closingVoucher.classifyConcat(r.all_lines));
    by[c.block || 'closed'] = (by[c.block || 'closed'] || 0) + 1;
  }
  return { total: rows.length, by, closed: by.closed || 0, open: rows.length - (by.closed || 0) };
}

/**
 * 关联单据候选（「待关联单据」的处置入口）
 *
 * 2026-11-04 改版（用户第 4 条）：
 *   旧版只回 12 条"金额最接近"的，等于替用户做了判断，真正的单据排在很后面就永远看不到。
 *   现在**列出该账簿全部未挂到本凭证的单据**，只把"金额一致 / 金额接近"的排在前面，
 *   并支持按单号、主题、申请人、金额搜索缩小范围。
 *
 * 排序：金额一致(0) → 金额接近(1) → 其余按业务日期倒序
 * 命中规则与闭环容差一致：≤2 分为"一致"，≤1% 或 100 元为"接近"
 * 类型匹配（roleHit）只打标不排序、不排除 —— 科目判定是参考，最终以业务判断为准。
 */
function linkCandidates(idOrPk, opt = {}) {
  const v = /^\d+$/.test(String(idOrPk))
    ? get('SELECT * FROM ncc_voucher WHERE id=?', [Number(idOrPk)])
    : get('SELECT * FROM ncc_voucher WHERE pk_voucher=?', [String(idOrPk)]);
  if (!v) return null;

  const lines = all(`SELECT subject_path, subject_code, debit_cents, credit_cents
    FROM ncc_voucher_line WHERE voucher_id=?`, [v.id]);
  const role = subjRole.voucherRole(lines);
  const debit = Number(v.debit_cents || 0);
  const nearTol = Math.max(10000, debit * 0.01);

  const limit = Math.min(500, Math.max(1, Number(opt.limit) || 300));
  const kw = String(opt.q || '').trim();
  const where = [`d.business_scope='in_scope'`, 'd.project=?',
    'NOT EXISTS (SELECT 1 FROM oa_voucher_relation r WHERE r.oa_id=d.id AND r.voucher_id=?)'];
  const args = [v.book, v.id];

  // 池外单据不进候选（2026-11-06 用户口径：合同评审 / 经办人甲 / 其他，以及资金计划单）。
  // 与 relationService.linkByDocNo、statusService 的 poolEligible 判定同源：
  // 类型清单读 config/rules/process-types.json 的 poolEligible:false，不在此另写一份。
  // ⚠️ 必须用 IFNULL 包住 process_type：process_type 为 NULL 时 `NOT IN` 得到 NULL，
  //    会把整张单据静默筛掉（历史上踩过一次）。
  const ptCfg = (cfg.load().rules.processTypes && cfg.load().rules.processTypes.types) || {};
  const outTypes = Object.keys(ptCfg).filter(k => ptCfg[k] && ptCfg[k].poolEligible === false);
  if (outTypes.length) {
    where.push(`IFNULL(d.process_type,'') NOT IN (${outTypes.map(() => '?').join(',')})`);
    args.push(...outTypes);
  }
  // 资金计划 / 资金调整计划：单号前缀判定，与 processClassify.isFundPlan 同规则
  where.push(`NOT (IFNULL(d.process_type,'')='payment'
    AND (d.doc_no LIKE 'XMBZJJHSQ%' OR d.doc_no LIKE 'XMZJFPJHTZ%'))`);

  // 一张单可以被多张凭证分次占用（借款分两次支付）：只剩「可挂余额」的才进候选，
  // 已经挂满（余额 0）的默认不出，除非显式 includeUsed=1。
  const includeUsed = opt.includeUsed === true || opt.includeUsed === '1';
  if (!includeUsed) {
    where.push(`IFNULL(d.amount_cents,0) - IFNULL((SELECT SUM(IFNULL(r3.allocation_cents, o3.amount_cents))
      FROM oa_voucher_relation r3 JOIN oa_document o3 ON o3.id=r3.oa_id WHERE r3.oa_id=d.id),0) > 0`);   /* 3.0 零容差 */
  }

  if (kw) {
    const k = keywordClause(['d.doc_no', 'd.title', 'd.applicant'], kw, { amountCols: ['d.amount_cents'] });
    where.push(k.sql);
    args.push(...k.args);
  }

  const rows = all(`SELECT * FROM (
      SELECT d.id oa_id, d.doc_no, d.title, d.applicant, d.project, d.amount_cents,
        d.business_date, d.completed_at, d.processing_status, d.process_type,
        ABS(IFNULL(d.amount_cents,0) - ?) diff,
        CASE WHEN ABS(IFNULL(d.amount_cents,0) - ?) = 0 THEN 0
             WHEN ABS(IFNULL(d.amount_cents,0) - ?) <= ? THEN 1 ELSE 2 END rank,
        (SELECT COUNT(*) FROM oa_voucher_relation r WHERE r.oa_id=d.id) vch_count,
        IFNULL((SELECT SUM(IFNULL(r4.allocation_cents, o4.amount_cents))
          FROM oa_voucher_relation r4 JOIN oa_document o4 ON o4.id=r4.oa_id
          WHERE r4.oa_id=d.id),0) doc_used_cents,
        MAX(0, IFNULL(d.amount_cents,0) - IFNULL((SELECT SUM(IFNULL(r5.allocation_cents, o5.amount_cents))
          FROM oa_voucher_relation r5 JOIN oa_document o5 ON o5.id=r5.oa_id
          WHERE r5.oa_id=d.id),0)) doc_remain_cents
      FROM oa_document d WHERE ${where.join(' AND ')}
    ) ORDER BY diff ASC, completed_at DESC, oa_id DESC
    LIMIT ?`, [debit, debit, debit, nearTol, ...args, limit]);

  const totalRow = get(`SELECT COUNT(*) c FROM oa_document d WHERE ${where.join(' AND ')}`, args);

  const linked = all(`SELECT IFNULL(r.allocation_cents, o.amount_cents) alloc
    FROM oa_voucher_relation r JOIN oa_document o ON o.id=r.oa_id WHERE r.voucher_id=?`, [v.id]);
  const linkedSum = linked.reduce((n, x) => n + Number(x.alloc || 0), 0);
  const gap = Number(v.oa_gap_cents || 0);

  return {
    voucherId: v.id, debitCents: debit, book: v.book,
    period: v.period, voucherNo: v.voucher_no, voucherDate: v.voucher_date,
    // 已声明「本凭证无流程」时，关联面板里的那个按钮要变成「撤销声明」（v2.1.49，用户第 35 条）
    oaExempt: Number(v.oa_exempt || 0) === 1,
    role: role.role, needInvoice: role.needInvoice, expected: role.expected,
    costSubjects: role.costSubjects,
    linkedCount: linked.length,
    linkedCents: linkedSum,
    gapCents: gap,
    // 还能挂多少：借方 − 已核实差额 − 已占用
    remainCents: Math.max(0, debit - gap - linkedSum),
    hint: { toleranceCents: 0, nearCents: nearTol },
    q: kw || null,
    total: totalRow ? totalRow.c : rows.length,
    items: rows.map(r => ({
      ...r,
      hit: r.rank === 0 ? 'amount' : (r.rank === 1 ? 'near' : null),
      roleHit: role.expected.length ? role.expected.includes(r.process_type) : null,
    })),
  };
}

module.exports = {
  drafts, draftDetail, vouchers, voucherDetail, docsOfVoucher, binds, periods, chainOf,
  chainSummary, linkCandidates,
};
