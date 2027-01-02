'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * 凭证草稿：生成 → 编辑 → 校验 → 写入 NCC
 *
 * 用户 2026-11-04 拍板（推翻原裁决 R-05「只出草稿不写 NCC」）：
 *   待生成凭证行 → 「生成凭证」→ 抽屉里出可编辑草稿 → 保存校验 → 「确认写入 NCC」→ 台账状态 entered。
 *   报销支持勾选多张合并；**同一张单允许混合支付**（冲借款 + 备用金并存），不要求支付方式唯一。
 *
 * 边界：
 *   - 判定与科目在 rules/voucherRender.js（纯函数），本文件只做组装/落库/调 NCC。
 *   - 写入走 tools/ncc_write.js 子进程（受控分支 backend/lib/ncc/insert.js），失败不落半张。
 *   - 元数据写 ncc_voucher 本地镜像 + oa_voucher_relation，写入后立刻能闭环，不必等下一次同步。
 */
const path = require('node:path');
const fs = require('../support/fs');
const { spawnSync } = require('../support/deny').child_process;
const { all, get, run, tx } = require('../support/db');
const draftRepo = require('../repositories/draftRepo');
const audit = require('../repositories/auditRepo');
const cfgMod = require('../support/config');
const rules = require('../support/rules').voucher;
const labels = require('../support/rules').labels;
const render = require('../support/rules').voucherRender;
const cashflow = require('../support/rules').cashflow;
const voucherSwitch = require('../support/rules').voucherSwitch;
const ticketRules = require('../support/rules').invoiceTickets;
const refs = require('./refService');
const transferSplitSource = require('./transferSplitSource');
const auxDef = require('./auxDefService');
const nccSession = require('./nccSessionService');
const statusService = require('../support/statusService');
const { now } = require('../support/date');

const { APP_ROOT, SNAPSHOT, CONFIG, V21_TOOLS } = require('../support/paths');
/** 现金流项目编码 → {item, pk}，配置在 config/rules/cashflow.json（PK 必须从 NCC 报文抄，不能猜） */
const CF_ITEMS = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(CONFIG, 'rules', 'cashflow.json'), 'utf8'));
    return j.items || {};
  } catch (e) { return {}; }
})();
/**
 * 客商辅助强制项（2026-11-13）：100501 内行存款、100502 内部借款 在 NCC 都设了「客商非空」，
 * 漏挂直接报 10022。历史 ncc_voucher_line 里 100501 188 行 / 100502 4 行 **100%** 是同一个主体，
 * 所以组装报文时兜底补，不指望每个模板都记得 companyAux。
 * （101201 外埠存款历史 90 行全无辅助，绝不要一起补。）
 */
/** 辅助档案现查的失败记忆（kind|name → 时间戳），60 秒内不重复打 NCC，避免每次保存卡超时 */
const AUX_LOOKUP_TRIED = new Map();

/**
 * 科目名称口径（2026-11-11 用户第 26 条：草稿里科目名要显示完整）
 *
 * NCC 的档案名是**带层级的全名**，形如「其他应付款\代扣款\代扣个人负担养老统筹」；
 * 模板里为了好认只写了末级（「代扣个人负担养老统筹」），草稿上就看不出挂在哪一级下面。
 * 这里统一以 ncc_ref 的全名为准，再拆出末级与父级路径给前端分别展示：
 *   subjectName  = 全名（写库、导出、核对都用它）
 *   subjectShort = 末级（表格主行）
 *   subjectPath  = 父级（表格次行，灰色小字）
 * 查不到档案（新科目还没同步）就沿用行里原有的名字，绝不编造。
 */
function fullSubjectName(book, code, fallback) {
  const n = code ? refs.subjectName(book, String(code)) : null;
  return (n && String(n).trim()) || fallback || null;
}
function subjectSegs(book, code, fallback) {
  const full = fullSubjectName(book, code, fallback) || '';
  return String(full).split(/[\\/]/).map(s => s.trim()).filter(Boolean);
}
function subjectLastSeg(book, code, fallback) {
  const seg = subjectSegs(book, code, fallback);
  return seg.length ? seg[seg.length - 1] : null;
}
function subjectParentPath(book, code, fallback) {
  const seg = subjectSegs(book, code, fallback);
  return seg.length > 1 ? seg.slice(0, -1).join('\\') : '';
}

function err(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}
/** 本地「今天」：统一走 lib/date（2026-11-12 用户第 1 条，所有生成凭证的日期口径只在这里定义） */
const { todayLocal } = require('../support/libDate');
function yuan(c) { return (Number(c || 0) / 100).toFixed(2); }
function toCents(v) {
  const n = Number(String(v == null ? '' : v).replace(/[, ]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
/** 空/缺字段返回 null（不是 0）——D5 阻断依赖 null 与 0 的区分 */
function blankCents(v) {
  const s = String(v == null ? '' : v).replace(/[, ]/g, '').trim();
  return s === '' ? null : toCents(s);
}
function parseJson(s, dft) {
  if (!s) return dft;
  try { return JSON.parse(s); } catch (e) { return dft; }
}

/**
 * 一个模板只服务一个流程类型（用户 2026-11-06 第 3 条：需要记账的流程都要能生成，不只报销/材料）
 *   report     → expense（借成本+税 / 贷备用金或冲借款）
 *   settle     → settle （借成本+税 / 贷应付账款「结算额」）
 *   subcontract→ settle （分包结算与材料采购同构，只是科目与「结算额」子目不同）
 *   payment    → fund   （借应付账款… / 贷内行存款，无发票）
 *   loan       → loan   （2026-11-09 用户第 3 条：借款不要票但要记账，见 rules/voucherRender#renderLoan）
 *   receipt    → receipt     （2026-11-20 第 1 条：收工程款，发起即可生成）
 *   transfer   → transfer_oa （2026-11-20 第 2 条：内部资金转账，审批中即可生成）
 *   invoice    → invoice     （2026-11-20 第 3 条：开票，一次出两张凭证）
 *
 * ⚠️ transfer 的流程类型 → mode 叫 transfer_oa，不叫 transfer ——
 *    voucher_draft.source_type='transfer' 已经被「待发转账/工资代发」占用
 *    （transferVoucherService），重名会让草稿「重新生成」走错分支。
 */
function modeOf(processType) {
  if (processType === 'report') return 'expense';
  if (processType === 'settle') return 'settle';
  if (processType === 'subcontract') return 'settle';
  if (processType === 'payment') return 'fund';
  if (processType === 'loan') return 'loan';
  if (processType === 'receipt') return 'receipt';
  if (processType === 'transfer') return 'transfer_oa';
  if (processType === 'invoice') return 'invoice';
  return null;
}

/**
 * 付款单的借方科目：OA「普通委托付款申请表」每行会带一个科目（如 220202 应付账款/劳务费），
 * 但它常是 4~6 位的父科目，凭证要落到 8 位末级（…02 付款额 / …01 结算额）。
 *
 * 返回 {code, verified}：
 *   verified=true  该末级科目在本地科目表里有 PK，可写 NCC；
 *   verified=false 只能按表单推出来（内网没连、科目表没同步时会这样）——照样生成草稿，
 *                  但要在界面上说清楚"写入前先同步科目"，绝不能悄悄换成别的科目。
 */
function resolvePayableCode(book, base) {
  if (!base) return null;
  const b = String(base).replace(/[^\d]/g, '');
  if (!b) return null;
  if (b.length >= 8) return { code: b, verified: refs.hasSubject(book, b) };
  const cands = [b + '02', b + '01', b + '03'];
  for (const c of cands) if (refs.hasSubject(book, c)) return { code: c, verified: true };
  // 一位都不在本地科目表：按付款额口径（…02）推一个，标记未校验
  return b.length >= 6 ? { code: b + '02', verified: false } : null;
}

/**
 * 科目全名 → 科目编码（3.0 补，2026-12-14）
 *
 * 3.0 的 config/oa-field-map.json 没收录「计划科目 / 计划科目(显示值)」（2.1 有），
 * 且 3.0 的表单抓取只拿到选择器的**显示名**（如「应付账款/材料款」），拿不到编码，
 * 于是付款单借方科目一直取不到、退化成按「资金用途」猜模板兜底（材料款/专业分包/租赁费全落 22029902）。
 * 这里按全名反查科目表补回编码：命中率实测 14/14。查不到返回 null，由上层照旧兜底/阻断，绝不猜码。
 */
function subjectByDisplayName(book, display) {
  const raw = String(display || '').trim();
  if (!raw) return null;
  const cands = [...new Set([raw, raw.replace(/\//g, '\\'), raw.replace(/\\/g, '/')])];
  for (const c of cands) {
    const r = get("SELECT code FROM ncc_ref WHERE ref_type='subject' AND book=? AND name=?", [book, c]);
    if (r && r.code) return String(r.code);
  }
  return null;
}

/** 单据全量上下文（含冲借款金额、补助、客商） */
/**
 * OA「客商/供应商」类字段的取值清洗（2026-11-09 借款用）
 *
 * 同一字段在 OA 里两种形态：
 *   1) 纯文本：示例木业有限公司
 *   2) 有序表转义串：[{quot;itemValsquot;:[quot;示例木业有限公司quot;,...],quot;fdSubjectquot;:quot;…quot;}]
 * 第二种必须解出公司名，否则摘要里会带一整段 JSON。
 */
function cleanOrgName(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (s.startsWith('[') || s.startsWith('{')) {
    const un = s.replace(/&quot;/g, '"').replace(/\bquot;/g, '"').replace(/&amp;/g, '&');
    try {
      const j = JSON.parse(un);
      const first = Array.isArray(j) ? j[0] : j;
      if (first && typeof first === 'object') {
        if (first.fdSubject) return String(first.fdSubject).trim();
        if (Array.isArray(first.itemVals) && first.itemVals[0]) return String(first.itemVals[0]).trim();
      }
    } catch (e) { /* 解不出就落回原文 */ }
  }
  return s;
}

/**
 * 开票申请表「合同对方（甲方）」兜底来源（2026-12-18）：
 * OA 开票申请表详情不含「合同对方名称」字段（party_b 全库为空），松岭靠
 * invoice.json#counterpartyByBook 按账簿写死兜住；梅园新岭同一账簿下甲方按合同有两个
 * （示例金融租赁 / 示例融资租赁），不能按账簿写死。
 * 易税开票申请匹配（v3_yishui_billing.oa_id）自带 buyer_name（甲方 partyaName），
 * 按单据 id 取，非开票单直接返回 null，不猜不查。
 */
function invoicePartyFromBilling(oa, yishuiRef) {
  if (!oa || modeOf(oa.process_type) !== 'invoice') return null;
  // 迁移 0018 之前的库（含 golden 冻结快照）无此表：显式跳过，退回旧口径（party_b → counterpartyByBook → 阻断）
  if (!get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='v3_yishui_billing'")) return null;
  let r = get("SELECT buyer_name FROM v3_yishui_billing WHERE oa_id=? AND TRIM(IFNULL(buyer_name,''))<>'' ORDER BY matched_at DESC, billing_id DESC LIMIT 1", [Number(oa.id)]);
  // 2026-12-18：未匹配上 oa_id 时按 OA 表单自带的 yishui_ref（=易税开票申请 billingId）兜底取甲方；
  // 2369/2345/2332/2306 这类申请历史同步没抓到或金额拆分导致 unmatched，但购买方就是合同甲方。
  const ref = String(yishuiRef || '').trim();
  if (!r && ref) {
    r = get("SELECT buyer_name FROM v3_yishui_billing WHERE billing_id=? AND TRIM(IFNULL(buyer_name,''))<>'' LIMIT 1", [ref]);
  }
  return cleanOrgName(r && r.buyer_name) || null;
}

/**
 * 2026-12-25：全部开票单的销项票全局分配上下文（给 invoiceTickets.assignSales 用）
 *
 * 票不能既配给 A 单又配给 B 单：过期/作废申请单的金额可能恰好等于几张真票之和
 *   （ID0066 6700 万 = 744 的 1724.01 万 + 807 的 1120 万 + 838 的 1760 万 + 838 的 2095.99 万），
 *   单看一单会算出「唯一解」把别人的票抢走。所以带上全部开票单（含已闭环：票已归属它们）做统一分配。
 */
function invoiceTicketDocsFor() {
  const rows = all(`SELECT d.id, d.project, d.amount_cents, d.business_date,
      (SELECT f.field_value FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='invoice_apply_amount' ORDER BY f.id DESC LIMIT 1) AS apply_amt,
      (SELECT f.field_value FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='party_b' ORDER BY f.id DESC LIMIT 1) AS party_b,
      (SELECT f.field_value FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='yishui_billing_id' ORDER BY f.id DESC LIMIT 1) AS billing_id,
      (SELECT f.field_value FROM oa_document_field f WHERE f.oa_id=d.id AND f.field_key='yishui_ref' ORDER BY f.id DESC LIMIT 1) AS yishui_ref
    FROM oa_document d WHERE d.process_type='invoice' AND d.business_scope='in_scope'`);
  return rows.map(r => {
    const applyCents = blankCents(r.apply_amt);
    return {
      oaId: Number(r.id),
      amountCents: applyCents != null ? applyCents : Number(r.amount_cents || 0),
      book: r.project,
      buyerName: cleanOrgName(r.party_b) || invoicePartyFromBilling({ id: r.id, process_type: 'invoice' }, r.billing_id || r.yishui_ref) || null,
      businessDate: String(r.business_date || '').slice(0, 10) || null,
    };
  });
}

function loadDoc(oaId, opts = {}) {
  const oa = get('SELECT * FROM oa_document WHERE id=?', [Number(oaId)]);
  if (!oa) throw err('NOT_FOUND', `单据不存在：${oaId}`);

  const f = {};
  // OA 表单里有些列没有映射到标准键（field_key 为 NULL），付款单的科目就藏在那里，
  // 所以这里连 NULL 键一起读，按行序保留一份原始序列。
  const rawFields = [];
  for (const r of all(`SELECT field_name, field_key, field_value FROM oa_document_field
      WHERE oa_id=? AND (field_key IN ('reason','subsidy_total','offset_total','is_canteen',
        'usage_detail','payee_company','book_name','loan_purpose','payee_person',
        -- 2026-11-20：转账通知单「款项内容」、开票申请表的税额/应承担税金
        'transfer_content','transfer_kind',
        'amount_net','tax_amount','vat_burden','surtax','invoice_apply_amount','party_b','contract_name',
        -- 2026-12-14：附加税三项源明细（易税开票申请 internalPaymentForm 回填，D5 只认源明细）
        'surtax_city','surtax_edu','surtax_local_edu','yishui_billing_id','yishui_ref',
        -- 2026-11-30 方案 C：付款单「计划科目」（借方科目）正式映射，不再靠 NULL 键正则兜底
        'plan_subject','plan_subject_name','summary')
        OR field_key IS NULL)
      ORDER BY id`, [oa.id])) {
    if (r.field_key == null) {
      rawFields.push(String(r.field_value == null ? '' : r.field_value));
      // 收工程款表单「其他」列没有 field_key：它是上交平台管理费 1.5%，收款总额 = 转出金额 + 其他
      if (String(r.field_name || '').trim() === '其他') f.receipt_other = r.field_value;
      continue;
    }
    f[r.field_key] = r.field_value;
  }
  const codeVals = rawFields.filter(v => /^\d{4,8}$/.test(v));
  const pathVals = rawFields.filter(v => /\//.test(v) && /[\u4e00-\u9fa5]/.test(v));
  // 2026-11-30 方案 C：付款单借方科目优先取表单「计划科目」的正式映射键；
  // 老数据（映射前落库、field_key 仍为 NULL）继续走 rawFields 正则兜底，行为不变。
  const planSubject = String(f.plan_subject || '').trim();
  const planSubjectName = String(f.plan_subject_name || '').trim();
  // 2026-12-14 3.0 补：表单只有「计划科目」显示名、没有编码时，按全名反查科目表补回来。
  //   有编码（2.1 遗留单 plan_subject）时 rawPayableBase 非空，原有路径完全不变。
  const rawPayableBase = planSubject || codeVals[0] || null;
  const nameCode = rawPayableBase ? null : subjectByDisplayName(oa.project, planSubjectName || pathVals[0]);
  const payableBase = rawPayableBase || nameCode || null;
  const payable = resolvePayableCode(oa.project, payableBase);
  // 反查命中时科目名取末级全名（应付账款\材料款\付款额），否则沿用表单显示名/路径值
  const resolvedPayableName = (nameCode && payable) ? (refs.subjectName(oa.project, payable.code) || null) : null;

  let invoices = all(`SELECT i.id, i.invoice_no, i.invoice_type, i.amount_cents, i.tax_cents,
      i.total_cents, i.deductible_cents, i.seller_name, i.collection_status
    FROM oa_invoice_relation r JOIN invoice i ON i.id = r.invoice_id
    WHERE r.oa_id=? ORDER BY i.id`, [oa.id]).map(i => ({
    id: i.id, invoiceNo: i.invoice_no, typeCode: i.invoice_type,
    amountCents: i.amount_cents, taxCents: i.tax_cents, totalCents: i.total_cents,
    deductibleCents: i.deductible_cents, sellerName: i.seller_name, collectionStatus: i.collection_status,
  }));

  let amountCents = Number(oa.amount_cents || 0);
  const invoiceApplyCents = toCents(f.invoice_apply_amount);
  // 2026-12-18：红字发票（OA 金额列存了绝对值、表单三件套为负数）——开票单金额以表单
  // invoice_apply_amount 的带符号值为准，否则 票面价税合计(+2000万) ≠ 不含税+税额(-2000万) 误报 ticket_not_closed。
  if (modeOf(oa.process_type) === 'invoice' && invoiceApplyCents != null) amountCents = invoiceApplyCents;
  const originalAmountCents = amountCents;   // 后续补票分次入账：单据原始金额（每次生成可能只按本轮票面）
  // 冲借款金额唯一来源是 OA 表单「冲账金额」；事由里写"冲账"不可靠（有的只是"报账"），只作提示
  let offsetCents = 0;
  let offsetSource = 'none';
  if (opts.offsetCents != null) { offsetCents = Number(opts.offsetCents); offsetSource = 'manual'; }
  else {
    const fromField = toCents(f.offset_total);
    if (fromField && fromField > 0) { offsetCents = Math.min(fromField, amountCents); offsetSource = 'field'; }
  }
  offsetCents = Math.max(0, Math.min(offsetCents, amountCents));

  const reason = String(f.reason || '');
  const businessDate = String(oa.business_date || '').slice(0, 10)
    || (String(oa.title || '').match(/(20\d{2}-\d{2}-\d{2})/) || [])[1] || null;

  // 2026-12-16 用户裁决（票少三种情况）：人工定性标记透传给渲染层——
  //   ① 票少「不再补票」(invoice_short_waived) / 票多「结转下期」(invoice_over_carry)：凭证严格按发票合计入账；
  //   ② 票少「后续补票」(invoice_short_deferred)：本次按「未入账发票」票面额入账（部分占用），剩余留流程待补。
  // 2026-12-25：人工核实金额（amount_verified）同样透传——闭环第 7 项已豁免，渲染侧不再按零容差重复拦
  //   （ID0072：单据 29,041,441.38 vs 发票 29,041,441.40 差 0.02）。
  const waiverRows = all(`SELECT decision_type FROM manual_decision
    WHERE object_type='oa' AND object_id=? AND decision_type IN ('amount_verified','invoice_short_waived','invoice_short_deferred','invoice_over_carry')`, [String(oa.id)]);
  const amountVerified = waiverRows.some(w => w.decision_type === 'amount_verified');
  const invoiceShortWaived = waiverRows.some(w => w.decision_type === 'invoice_short_waived');
  const invoiceShortDeferred = waiverRows.some(w => w.decision_type === 'invoice_short_deferred');
  const invoiceOverCarry = waiverRows.some(w => w.decision_type === 'invoice_over_carry');

  // 2026-12-25 开票单逐张发票（用户拍板：不管流程抓取还是人工上传的票，都要逐张）：
  //   tickets = 渲染层逐张出三行（应收/合同结算/销项税）+ 整单两行结转的票源。
  //   票源① 单据挂的销项票（oa_invoice_relation：人工上传/流程关联）→ 票源② 易税销项明细（yishui_sales_line）匹配；
  //   只认唯一解，拿不到就 tickets=null（渲染层回退「整单当一张票」，原口径）。
  const invoiceParty = cleanOrgName(f.party_b) || invoicePartyFromBilling(oa, f.yishui_billing_id || f.yishui_ref) || null;
  let tickets = null;
  if (modeOf(oa.process_type) === 'invoice') {
    const td = { oaId: Number(oa.id), amountCents, book: oa.project, buyerName: invoiceParty, businessDate };
    let pick = ticketRules.pickUploaded(td, invoices);
    if (pick.status !== 'ok') {
      let sales = [];
      try {
        if (get("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='yishui_sales_line'")) {
          sales = all(`SELECT inv_no AS invNo, book, purchaser, billing_date AS billingDate, state,
              no_tax_cents AS netCents, tax_cents AS taxCents, amount_tax_cents AS totalCents
            FROM yishui_sales_line ORDER BY billing_date, inv_no`);
        }
      } catch (e) { sales = []; }
      // 全局分配（防同票被多单抢）：带上全部开票单，当前单以本次 loadDoc 的字段为准
      const allDocs = invoiceTicketDocsFor();
      const i = allDocs.findIndex(x => x.oaId === td.oaId);
      if (i >= 0) allDocs[i] = td; else allDocs.push(td);
      const assigned = ticketRules.assignSales(allDocs, sales);
      pick = assigned.get(td.oaId) || { status: 'none', tickets: [] };
    }
    if (pick.status === 'ok' && pick.tickets.length) tickets = pick.tickets;
  }

  // 后续补票分次入账：仅结算类（settle/subcontract）生效。
  //   allocatedCents = 本单已写入 NCC 的凭证累计占用（allocation_cents，缺省回退单据金额）
  //   unbooked        = 尚未挂过凭证的发票（invoice_voucher_relation）；本轮生成只取这些票，金额=其合计
  //   新到票超过剩余差额时不硬拆票，标记 over 由 generate 显式阻断。
  let deferredRound = null;
  if (invoiceShortDeferred && modeOf(oa.process_type) === 'settle' && invoices.length > 0) {
    const allocRows = all('SELECT allocation_cents FROM oa_voucher_relation WHERE oa_id=?', [oa.id]);
    const allocatedCents = allocRows.reduce((s, r) => s + (r.allocation_cents != null ? Number(r.allocation_cents) : originalAmountCents), 0);
    const remainingCents = Math.max(0, originalAmountCents - allocatedCents);
    if (remainingCents > 0) {
      const invIds = invoices.map(i => i.id);
      const booked = new Set(all(`SELECT invoice_id FROM invoice_voucher_relation WHERE invoice_id IN (${invIds.map(() => '?').join(',')})`, invIds)
        .map(r => Number(r.invoice_id)));
      const unbooked = invoices.filter(i => !booked.has(Number(i.id)));
      const unbookedCents = unbooked.reduce((s, i) => s + Number(i.totalCents || 0), 0);
      deferredRound = { allocatedCents, remainingCents, unbookedCount: unbooked.length, unbookedCents, over: false };
      if (unbooked.length && unbookedCents <= remainingCents) {
        invoices = unbooked;
        amountCents = unbookedCents;
      } else if (unbooked.length && unbookedCents > remainingCents) {
        deferredRound.over = true;
      }
    }
  }

  const sellers = [...new Set(invoices.map(i => i.sellerName).filter(Boolean))];
  const costItems = all(`SELECT DISTINCT cost_item FROM oa_invoice_relation
      WHERE oa_id=? AND cost_item IS NOT NULL AND cost_item<>''`, [oa.id]).map(r => r.cost_item);

  // 2026-12-18：收工程款（公司内部资金转帐审批表）
  //   「小写/转出金额」= OA 净额；「其他」= 上交平台管理费 1.5%；收款总额 = 转出金额 + 其他。
  //   表单不体现上交公司管理费，比例由生成时弹窗填写，金额 = 收款总额 × 比例（四舍五入到分）。
  let receiptGrossCents = null;
  let receiptFeeCents = null;
  const receiptOrgRate = (opts.receiptOrgFeeRate != null && opts.receiptOrgFeeRate !== '') ? Number(opts.receiptOrgFeeRate) : null;
  if (modeOf(oa.process_type) === 'receipt') {
    const otherCents = blankCents(f.receipt_other);
    if (otherCents != null) {
      receiptGrossCents = amountCents + otherCents;
      const orgCents = (receiptOrgRate != null && Number.isFinite(receiptOrgRate) && receiptOrgRate > 0 && receiptOrgRate <= 100)
        ? Math.round(receiptGrossCents * receiptOrgRate / 100) : null;
      receiptFeeCents = { platform: otherCents, org: orgCents };
    }
  }

  // 2026-12-18：内部资金转账（OA 转账通知单）工资/社保拆行源明细（本地 OA 缓存，只读）
  let splitLines = null;
  if (modeOf(oa.process_type) === 'transfer_oa') {
    try {
      splitLines = transferSplitSource.resolveTransferSplit({
        book: oa.project, businessDate, transferContent: String(f.transfer_content || '').trim(), amountCents,
      });
    } catch (e) { splitLines = null; }   // 源明细解析失败按缺明细阻断，不影响其他单据
  }

  return {
    amountVerified, invoiceShortWaived, invoiceShortDeferred, invoiceOverCarry, deferredRound,
    oaId: oa.id, docNo: oa.doc_no, title: oa.title, applicant: oa.applicant,
    book: oa.project, processType: oa.process_type, amountCents, businessDate,
    status: oa.processing_status, reason, costItems,
    splitLines,
    // renderReceipt 读 grossCents / feeCents；receipt* 是给 needChoice 载荷用的别名
    grossCents: receiptGrossCents, feeCents: receiptFeeCents,
    receiptGrossCents, receiptFeeCents, receiptOrgFeeRate: receiptOrgRate,
    subsidyCents: toCents(f.subsidy_total),
    offsetCents, offsetSource,
    offsetHint: offsetSource === 'none' && /冲(账|借款)/.test(reason),
    counterparty: sellers.length === 1 ? sellers[0] : null,
    sellers, invoices,
    // ---- 付款单专用（2026-11-06 第 3 条）----
    usage: String(f.usage_detail || '').trim(),
    payee: String(f.payee_company || '').trim() || null,
    payer: String(f.book_name || '').trim() || null,
    payableCode: payable ? payable.code : null,
    payableVerified: payable ? payable.verified : null,
    payableBase,
    payableName: resolvedPayableName
      || (planSubjectName ? planSubjectName.replace(/\//g, '\\')
        : (pathVals[0] ? pathVals[0].replace(/\//g, '\\') : null)),
    // 表单「摘要」原文（2026-12-14）：付款凭证摘要优先用它，不再一律按模板「付{收款单位}{用途}」拼
    formSummary: String(f.summary || '').trim() || null,
    // ---- 借款单专用（2026-11-09 第 3 条）----
    loanPurpose: String(f.loan_purpose || '').trim() || null,
    payeeCompany: cleanOrgName(f.payee_company) || null,
    payeePerson: cleanOrgName(f.payee_person) || null,
    // ---- 内部资金转账专用（2026-11-20 第 2 条）----
    // 摘要就取「款项内容」原文（历史 40 余张凭证的摘要全是这一栏），不加工
    transferContent: String(f.transfer_content || '').trim() || null,
    transferKind: String(f.transfer_kind || '').trim() || null,
    // ---- 开票专用（2026-11-20 第 3 条）----
    // 金额三件套 + 应承担增值税/附加税费，全部只认 OA 表单字段，缺就阻断，不按公式硬算
    invoiceApplyCents,
    amountNetCents: toCents(f.amount_net),
    taxAmountCents: toCents(f.tax_amount),
    vatBurdenCents: toCents(f.vat_burden),
    surtaxCents: toCents(f.surtax),
    // 2026-12-14：附加税三项源明细（来源字段 source='yishui_billing'，易税开票申请详情
    // internalPaymentForm 的 urbanConstructTaxAmount / eduAdditionTaxAmount / localEduAdditionTaxAmount）。
    // OA 表单只有合计，三项缺 → 仍按 D5 阻断，不由本层拆分。
    surtaxCityCents: blankCents(f.surtax_city),
    surtaxEduCents: blankCents(f.surtax_edu),
    surtaxLocalEduCents: blankCents(f.surtax_local_edu),
    yishuiBillingId: String(f.yishui_billing_id || '').trim() || null,
    // 2026-12-18：party_b 为空时按单取易税开票申请的购买方（仅开票单；松岭仍由 counterpartyByBook 兜底）
    // 未匹配到 oa_id 时用 OA 表单 yishui_ref / 已镜像 billing_id 兜底
    invoiceParty,
    contractName: String(f.contract_name || '').trim() || null,
    // 2026-12-25：销项票明细（逐张发票）——票源① 单据挂的票 / ② 易税销项明细匹配；null=回退整单当一张票
    tickets,
  };
}

/** 按单据选模板变体（与 errors/状态机同源：rules.pickVariant）
 *
 * choiceKey：用户在弹窗里手选的成本科目（仅分包「未归类」时用，见 render.variantFromChoice）。
 */
function pickFor(doc, cfg, choiceKey) {
  const tpl = cfgMod.templateFor(doc.processType, cfg);
  if (!tpl) return { tpl: null, variant: null };
  let variant = rules.pickVariant(tpl, {
    title: doc.title, docNo: doc.docNo, amountCents: doc.amountCents,
    reason: doc.reason, costItems: doc.costItems, usage: doc.usage,
  });
  if (choiceKey && render.isUnmatched(variant)) {
    const picked = render.variantFromChoice(tpl, choiceKey);
    if (picked) variant = picked;
  }
  return { tpl, variant };
}

/**
 * 「未归类」且模板配了可选科目 → 返回给前端的选项（科目名补全名，方便用户认）。
 * @returns {{title,hint,options:Array}|null}
 */
function choicePayload(book, cd) {
  if (!cd) return null;
  return {
    title: cd.title || '请选择成本科目',
    hint: cd.hint || '',
    options: (cd.options || []).map(o => ({
      key: o.key, label: o.label, word: o.word || o.label,
      subjectCode: String(o.subjectCode),
      subjectName: fullSubjectName(book, o.subjectCode, o.subjectName) || o.subjectName || '',
      creditCode: o.creditCode ? String(o.creditCode) : null,
      creditName: o.creditCode ? (fullSubjectName(book, o.creditCode, o.creditName) || o.creditName || '') : null,
    })),
  };
}

'use strict';
/**
 * 生成前预检（只读）：每张单命中的模板/科目/阻断原因，供前端勾选时提示。
 * 2026-12-16 收口（第二步）：阻断判定不再自写一遍 —— 每张单直接问 generate（纯算不落库），
 * blockers / ready / needChoice 与点「生成」完全是同一份判定；预检只额外负责展示字段
 * （科目、变体标签、提示），不再参与「能不能生成」的判断。
 */
function preview({ oaIds, offsets, receiptOrgFeeRate } = {}) {
  const cfg = cfgMod.load();
  const costMap = cfgMod.fieldMap().costItems;
  const exempt = (cfg.rules && cfg.rules.status && cfg.rules.status.deduction) || null;
  const ids = (oaIds || []).map(Number);
  const items = ids.map(id => {
    const doc = loadDoc(id, { offsetCents: offsets && offsets[id], receiptOrgFeeRate });
    const { tpl, variant } = pickFor(doc, cfg);
    const mode = modeOf(doc.processType);
    const lines = (variant && variant.lines) || [];
    const chooseDef = (mode === 'settle' && render.isUnmatched(variant)) ? render.chooseDebitOf(tpl, variant) : null;

    // 展示用：借方科目（不参与阻断判定）
    let subject = null;
    if (mode === 'expense' && lines.length) {
      subject = render.expenseSubject(doc, variant, costMap);
    } else if (mode === 'fund' && variant) {
      // 付款没有发票，预检里直接把借方科目摊开给用户看
      subject = {
        subjectCode: doc.payableCode || variant.debitCode || null,
        subjectName: doc.payableName || variant.debitName || null,
      };
    } else if (mode === 'loan') {
      // 借款同理：预演一遍，把「公司→应付账款 / 个人→职工借款」的结果直接摊给用户看
      try {
        const rr = render.render({ mode: 'loan', docs: [doc], tpl, today: todayLocal() });
        const dl = (rr.lines || []).find(l => l.side === 'debit');
        if (dl) subject = { subjectCode: dl.subjectCode, subjectName: dl.subjectName };
      } catch (e) { /* 预演失败不阻断，让真实生成时报明细 */ }
    } else if (mode === 'invoice' && tpl) {
      // 开票：跑开票组渲染取借方科目（与 generate 内部同一份 render）；失败不在这里报，阻断由 generate 给
      try {
        const rr = render.render({ mode: 'invoice', docs: [doc], variant, tpl, costMap, exempt, group: 'invoice', today: todayLocal() });
        if (rr.ok) {
          const dl = (rr.lines || []).find(l => l.side === 'debit');
          if (dl) subject = { subjectCode: dl.subjectCode, subjectName: dl.subjectName };
        }
      } catch (e) { /* ignore：展示字段拿不到不影响阻断判定 */ }
    }
    if (chooseDef && doc.invoices.length) subject = { subjectCode: null, subjectName: null, pendingChoice: true };

    // 唯一口径：与「生成」同一份判定（单张调用 generate 纯算，不落库）
    const gen = generate({ oaIds: [doc.oaId], offsets: offsets || null, receiptOrgFeeRate });
    const blockers = [];
    const seenCodes = new Set();
    for (const b of gen.blockers || []) {
      const code = (b && b.code) || 'blocked';
      if (seenCodes.has(code)) continue;
      seenCodes.add(code);
      blockers.push({ code, message: (b && b.message) || code });
    }
    const needChoice = gen.needChoice || null;

    // 易税未回抵扣额：generate 不因此阻断（保持既有行为，不改生成口径），预检以 warnings 提示保留
    const warnings = [];
    const missingDed = doc.invoices.filter(i => render.dedOf(i, exempt) == null);
    if (missingDed.length) warnings.push({ code: 'deduction_missing', message: `${missingDed.length} 张票易税未返回抵扣额` });

    // 制单日期取生成当天（2026-11-06 用户第 2 条），业务日期为空不再阻断生成
    const missingDateTip = !doc.businessDate ? '单据没有业务日期，制单日期按生成当天' : null;

    // 借款协议（JKXY）/ 备用金补足表（BYJBZ）方向与项目借款凭单不同，标签要分开说，免得用户误判科目
    let variantLabel = variant ? variant.label : null;
    if (mode === 'loan') {
      const ln = (tpl && tpl.loan) || {};
      const ag = ln.agreement || render.LOAN_CFG_DEFAULT.agreement;
      const rv = ln.reserve || render.LOAN_CFG_DEFAULT.reserve;
      if (ag && ag.docNoPattern && new RegExp(ag.docNoPattern).test(String(doc.docNo || ''))) {
        variantLabel = '借款协议（项目从机关借款）';
      } else if (rv && rv.docNoPattern && new RegExp(rv.docNoPattern).test(String(doc.docNo || ''))) {
        variantLabel = '备用金补足（内行存款划外埠存款）';
      } else {
        // 本人借款（项目负责人）＝内部调拨，不记职工借款，标签点明方向
        const st = ln.selfTransfer || render.LOAN_CFG_DEFAULT.selfTransfer;
        const hit = (st.applicants || []).some(n => n && String(doc.applicant || '').trim() === n);
        if (hit) variantLabel = '本人借款（内行存款划外埠存款）';
      }
    }
    return {
      oaId: doc.oaId, docNo: doc.docNo, title: doc.title, applicant: doc.applicant,
      amountCents: doc.amountCents, businessDate: doc.businessDate,
      processType: doc.processType, mode, template: tpl ? (tpl.template || tpl._file) : null,
      variant: variant ? variant.key : null, variantLabel,
      subject, invoiceCount: doc.invoices.length,
      offsetCents: doc.offsetCents, offsetSource: doc.offsetSource, offsetHint: doc.offsetHint,
      counterparty: doc.counterparty, ready: blockers.length === 0, blockers, warnings,
      // 未归类分包：把这 4 个可选成本科目带回前端，让用户点选后再生成（不猜科目）
      needChoice,
      tips: missingDateTip ? [missingDateTip] : [],
    };
  });

  // 合并可行性：账簿 + 流程类型 + 报销人（支付方式**不**要求一致 —— 用户 2026-11-04 定；
  // 期间也不再要求一致 —— 用户 2026-11-06 第 4 条；第 2 条后制单日期统一取生成当天）
  const groups = new Map();
  for (const it of items) {
    const key = [it.book || '', it.processType, it.applicant].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it.oaId);
  }
  return { items, groups: [...groups.entries()].map(([k, v]) => ({ key: k, oaIds: v })) };
}

/**
 * 内部资金转账的「选科目」载荷（2026-11-20 第 2 条）
 *
 * 转账通知单的借方五花八门（差旅/车辆/安措/管理费/工资/社保/借款…），「款项内容」认不出时
 * 把常用末级科目列给用户自己选 —— 复用前端分包那套 cost subject 弹窗（WB.chooseCostSubject），
 * 结构一致（title/hint/options[key,label,subjectCode,subjectName]）。
 */
function transferChoicePayload(tpl, book) {
  const cd = (tpl && tpl.chooseDebit) || null;
  if (!cd) return null;
  return {
    title: cd.title || '请选择这笔转账的借方科目',
    hint: cd.hint || '',
    options: (cd.options || []).map(o => ({
      key: o.key, label: o.label, word: o.word || o.label,
      subjectCode: String(o.subjectCode),
      subjectName: fullSubjectName(book, o.subjectCode, o.label) || o.label || '',
    })),
  };
}

function receiptRatePayload(docs) {
  const gross = (docs || []).reduce((s, d) => s + Number((d && d.receiptGrossCents) || 0), 0);
  return {
    kind: 'input',
    title: '填写上交公司管理费比例',
    hint: `该收款单表单不体现上交公司管理费。收款总额 ${yuan(gross)} 元（转出金额 + 其他），请填写上交公司管理费比例（%），系统按 收款总额 × 比例 四舍五入保留两位小数计算。`,
    input: {
      key: 'receiptOrgFeeRate',
      label: '上交公司管理费比例',
      unit: '%',
      placeholder: '如 4.5',
      step: '0.01',
      min: 0,
      max: 100,
      default: 4.5,
    },
    options: [],
  };
}

/**
 * 一票多单（共票组）扩组（2026-12-23）：
 *   同一张发票（oa_invoice_relation）挂在多张结算单上时，整票金额只等于组内单据合计；
 *   只拿其中一部分生成，单张金额 vs 整票金额零容差必然阻断。这里把组内其他未处理的单据一并纳入，
 *   整组生成一张合并凭证（renderSettle 按各单类别分行）。
 *   组内其他单据必须同账簿、同流程类型、同申请人（与合并约束一致），且没有未结束草稿 / 已关联凭证；
 *   否则不硬合并，返回明确 blocker 让人处理。
 * @returns {{added:number[], warnings:object[], blockers:object[]}}
 */
function expandSharedInvoiceGroup(docs, mode) {
  if (mode !== 'settle') return { added: [], warnings: [], blockers: [] };
  // 本次提交的单据里已有草稿/已关联凭证（历史已处理单，如 golden replay 逐张重算）→ 不扩组，
  //   保持原有生成路径与阻断口径不变（扩组只服务「还没入账的共票组」）。
  for (const d of docs) {
    const open = draftRepo.openByOa(d.oaId).filter(x => x.status !== 'cancelled');
    const b = get('SELECT COUNT(*) c FROM oa_voucher_relation WHERE oa_id=?', [d.oaId]);
    if (open.length || (b && Number(b.c) > 0)) return { added: [], warnings: [], blockers: [] };
  }
  const have = new Set(docs.map(d => Number(d.oaId)));
  const invIds = [...new Set(docs.flatMap(d => (d.invoices || []).map(i => Number(i.id)).filter(Boolean)))];
  if (!invIds.length) return { added: [], warnings: [], blockers: [] };
  const rows = all(`SELECT r.oa_id, r.invoice_id, d.doc_no, d.project, d.process_type, d.applicant, d.business_scope, d.processing_status
      FROM oa_invoice_relation r JOIN oa_document d ON d.id = r.oa_id
      WHERE r.invoice_id IN (${invIds.map(() => '?').join(',')})`, invIds);
  const others = new Map();
  for (const r of rows) { const id = Number(r.oa_id); if (!have.has(id)) others.set(id, r); }
  if (!others.size) return { added: [], warnings: [], blockers: [] };
  const first = docs[0];
  const blockers = []; const add = [];
  for (const [id, r] of others) {
    const why = [];
    if (r.project !== first.book) why.push(`账簿不同（${r.project}）`);
    if (r.process_type !== first.processType) why.push(`流程类型不同（${r.process_type}）`);
    if (r.applicant !== first.applicant) why.push(`报销人不同（${r.applicant}）`);
    const openDrafts = draftRepo.openByOa(id).filter(x => x.status !== 'cancelled');
    if (openDrafts.length) why.push(`已有草稿 ${openDrafts.map(x => x.draft_no).join(',')}`);
    const bound = get('SELECT COUNT(*) c FROM oa_voucher_relation WHERE oa_id=?', [id]);
    if (bound && Number(bound.c) > 0) why.push('已关联凭证');
    if (why.length) {
      blockers.push({ code: 'shared_invoice_group',
        message: `发票与单据 ${r.doc_no} 共用（共票组），但 ${r.doc_no} ${why.join('、')}，不能合并生成；请整组一起生成，或先解除发票共用关系` });
      continue;
    }
    add.push(id);
  }
  if (blockers.length) return { added: [], warnings: [], blockers };
  const allNos = docs.map(d => d.docNo).concat(add.map(id => (others.get(id) || {}).doc_no));
  return {
    added: add,
    warnings: [{ code: 'shared_invoice_merged', message: `发票由 ${allNos.length} 张单据共用（共票组），已合并生成一张凭证：${allNos.join('、')}` }],
    blockers: [],
  };
}

/**
 * 生成草稿（只算不落库）
 * @param {{oaIds:number[], offsets?:object, ignoreExisting?:boolean}} p
 *   ignoreExisting：跳过「同单据已有草稿」这条阻断。**只给预检与自测用** ——
 *   真实生成必须拦住，否则同一张单会有两张草稿、写入 NCC 时会重复记账。
 */
function generate(p = {}) {
  const oaIds = (p.oaIds || []).map(Number).filter(Boolean);
  if (!oaIds.length) throw err('PARAM_INVALID', '需提供 oaIds');
  const cfg = cfgMod.load();
  const costMap = cfgMod.fieldMap().costItems;
  const exempt = (cfg.rules && cfg.rules.status && cfg.rules.status.deduction) || null;
  let receiptOrgFeeRate = null;
  if (p.receiptOrgFeeRate != null && p.receiptOrgFeeRate !== '') {
    const rn = Number(String(p.receiptOrgFeeRate).replace('%', '').trim());
    if (!Number.isFinite(rn) || rn <= 0 || rn > 100) {
      return { ok: false, blockers: [{ code: 'receipt_org_rate_invalid', message: '上交公司管理费比例需为 0–100 之间的数字（%）' }], drafts: [] };
    }
    receiptOrgFeeRate = rn;
  }
  const docs = oaIds.map(id => loadDoc(id, { offsetCents: p.offsets && p.offsets[id], receiptOrgFeeRate }));

  // 2026-12-23 一票多单（共票组）：单张/部分单据提交时自动把同票组内其他未处理单据并入
  const expand = expandSharedInvoiceGroup(docs, modeOf(docs[0].processType));
  if (expand.blockers.length) return { ok: false, blockers: expand.blockers, drafts: [] };
  for (const id of expand.added) {
    if (!docs.some(d => Number(d.oaId) === id)) docs.push(loadDoc(id, { offsetCents: p.offsets && p.offsets[id], receiptOrgFeeRate }));
  }
  const sharedWarnings = expand.warnings;

  // 2026-12-16 后续补票（分次入账）：无新到发票 / 新票超过剩余差额 时显式阻断，不硬生成
  for (const d of docs) {
    if (!d.deferredRound) continue;
    if (d.deferredRound.over) {
      return { ok: false, blockers: [{ code: 'deferred_over_remaining',
        message: `单据 ${d.docNo} 后续补票：未入账发票合计 ${yuan(d.deferredRound.unbookedCents)} 超过剩余待补差额 ${yuan(d.deferredRound.remainingCents)}，不能直接生成补差凭证，请核对是否含多开票` }], drafts: [] };
    }
    if (!d.deferredRound.unbookedCount) {
      return { ok: false, blockers: [{ code: 'deferred_no_new_invoice',
        message: `单据 ${d.docNo} 后续补票：已入账 ${yuan(d.deferredRound.allocatedCents)}，剩余 ${yuan(d.deferredRound.remainingCents)} 待补票，当前没有新到发票，补票后再生成补差凭证` }], drafts: [] };
    }
  }

  // 合并分组约束（账簿 + 流程类型 + 报销人）；支付方式允许混合，期间允许跨月（用户 2026-11-06 第 4 条）
  const first = docs[0];
  const bad = [];
  for (const d of docs.slice(1)) {
    if (d.book !== first.book) bad.push(`${d.docNo} 账簿不同`);
    if (d.processType !== first.processType) bad.push(`${d.docNo} 流程类型不同`);
    if (d.applicant !== first.applicant) bad.push(`${d.docNo} 报销人不同（${d.applicant} ≠ ${first.applicant}）`);
  }
  if (bad.length) {
    return { ok: false, blockers: bad.map(m => ({ code: 'merge_conflict', message: m })), drafts: [] };
  }

  const mode = modeOf(first.processType);
  if (!mode) return { ok: false, blockers: [{ code: 'process_not_supported', message: `流程类型「${labels.processType(first.processType)}」暂不生成凭证` }], drafts: [] };

  // 2026-12-08：合并报销单逐单判定费用类型（招待 / 车辆 / 差旅 / 零星）。
  //   原来整张凭证共用 first 单的变体 → 13 单合并里 2 单「车辆费用报销单」（513/890）被记成
  //   「报销招待费」且借方挂 660223 业务招待费。合并约束只校验账簿/流程类型/报销人，
  //   费用类型本来就可以混，所以科目和摘要词必须按各自单据来。
  //   只挂最小信息（key + 首行科目），不把整份模板塞进 doc。
  if (mode === 'expense') {
    for (const d of docs) {
      const pv = pickFor(d, cfg);
      const ln = (pv.variant && (pv.variant.lines || [])[0]) || null;
      d.variantKey = pv.variant ? (pv.variant.key || null) : null;
      d.variantLabel = pv.variant ? (pv.variant.label || null) : null;
      d.variantLine = ln ? { subjectCode: ln.subjectCode || '', subjectName: ln.subjectName || '', subjectFrom: ln.subjectFrom || '' } : null;
    }
  }

  // 2026-12-23 一票多单（共票组）：结算单逐单按标题类别选变体（小型机具 / 辅材 / 主材 …），
  //   合并凭证按各单类别分别出借方成本行（此前整张凭证共用 first 单的变体 → 另一类别记错科目）。
  if (mode === 'settle') {
    for (const d of docs) {
      const pv = pickFor(d, cfg, d.oaId === first.oaId ? p.subjectChoice : undefined);
      const vl = (pv.variant && (pv.variant.lines || [])) || [];
      d.variantKey = pv.variant ? (pv.variant.key || null) : null;
      d.variantLabel = pv.variant ? (pv.variant.label || null) : null;
      d.variantCostLine = vl.find(l => l.amountFrom === 'cost_net') || null;
      d.variantCreditLine = vl.find(l => l.side === 'credit') || null;
    }
  }

  const { tpl, variant } = pickFor(first, cfg, p.subjectChoice);
  if (!tpl) return { ok: false, blockers: [{ code: 'template_missing', message: `流程类型「${labels.processType(first.processType)}」未配置模板` }], drafts: [] };
  // 付款模板用 debitCode/debitName 描述两行，不写 lines；只有报销/结算才要求变体里有 lines。
  // 收工程款/内部资金转账/开票三类的行由 render 里各自的函数生成，模板不写 lines（2026-11-20）。
  const needVariantLines = (mode === 'expense' || mode === 'settle');
  if (needVariantLines && (!variant || !(variant.lines || []).length)) {
    // 分包「未归类」：不阻断，也不猜科目 —— 把合同履约成本下各末级科目交给用户选（2026-11-16 用户第 1 条）
    if (mode === 'settle') {
      const cd = render.chooseDebitOf(tpl, variant);
      if (cd) {
        const payload = choicePayload(first.book, cd);
        // 用户给了 choice 还对不上（选项 key 写错/模板改过）→ 明确报错，不要悄悄退回
        if (p.subjectChoice) {
          return {
            ok: false,
            needChoice: payload,
            blockers: [{ code: 'subject_choice_invalid', message: `成本科目选项「${p.subjectChoice}」不在模板可选项内（${(payload.options || []).map(o => o.key).join('/')}）` }],
            drafts: [],
          };
        }
        return {
          ok: false, needChoice: payload,
          blockers: [{ code: 'subject_choice_required', message: '标题里认不出分包类型，请先选择这笔结算的成本科目（专业分包 / 材料费 / 劳务结算 / 机械租赁 / 周转材租赁）' }],
          drafts: [],
        };
      }
    }
    return { ok: false, blockers: [{ code: 'template_unmatched', message: `模板「${tpl.label || tpl.template || tpl._file}」未能按标题归类：${first.title}` }], drafts: [] };
  }
  if (mode === 'fund' && !variant) {
    return { ok: false, blockers: [{ code: 'template_unmatched', message: `模板「${tpl.label || tpl.template || tpl._file}」缺少兜底变体，无法定借方科目` }], drafts: [] };
  }

  // 内部资金转账：借方科目按「款项内容」映射不到时，前端弹科目选择（2026-11-20 第 2 条）
  let picked = null;
  if (mode === 'transfer_oa' && p.subjectChoice) {
    const cd = tpl.chooseDebit || null;
    const opt = ((cd && cd.options) || []).find(o => String(o.key) === String(p.subjectChoice));
    if (!opt) {
      return {
        ok: false,
        needChoice: transferChoicePayload(tpl, first.book),
        blockers: [{ code: 'subject_choice_invalid',
          message: `科目选项「${p.subjectChoice}」不在可选项内（${((cd && cd.options) || []).map(o => o.key).join('/')}）` }],
        drafts: [],
      };
    }
    picked = { key: opt.key, debitCode: opt.subjectCode, debitName: opt.label };
  }

  // 开票一次出两张：开票凭证 + 应承担税金凭证（2026-11-20 第 3 条）
  const groups = mode === 'invoice' ? ['invoice', 'tax'] : [null];
  const renders = [];
  for (const g of groups) {
    const r = render.render({
      mode, docs, variant: picked || variant, tpl, costMap, exempt,
      group: g || undefined, today: todayLocal(),
    });
    if (!r.ok) {
      const needChoice = mode === 'transfer_oa' && !picked ? transferChoicePayload(tpl, first.book) : null;
      // 收工程款：收款总额/平台管理费都有，只差表单不体现的「上交公司管理费」→ 弹窗让用户填比例
      const needRate = !needChoice && mode === 'receipt' && receiptOrgFeeRate == null
        && docs.some(d => d.receiptGrossCents != null && d.receiptFeeCents && d.receiptFeeCents.platform != null && d.receiptFeeCents.org == null)
        && (r.blockers || []).length > 0 && (r.blockers || []).every(b => b.code === 'receipt_source_missing');
      if (needRate) {
        return { ok: false, blockers: r.blockers, needChoice: receiptRatePayload(docs), warnings: r.warnings || [], drafts: [] };
      }
      return { ok: false, blockers: r.blockers, needChoice: needChoice || undefined, warnings: r.warnings || [], drafts: [] };
    }
    renders.push({ group: g, r });
  }
  const r = renders[0].r;

  // 同单据已有未结束草稿 → 阻断（规则第 7 项）
  // 但要**把已有草稿带回去**：用户关掉抽屉后再点"生成"，不该只看到一句"已有草稿"，
  // 应该直接把他送回那张草稿（2026-11-05 用户反馈）。
  const dup = [];
  const existing = [];
  for (const d of (p.ignoreExisting ? [] : docs)) {
    let open = draftRepo.openByOa(d.oaId).filter(x => x.status !== 'cancelled');
    // 2026-12-16 后续补票分次凭证：已写入 NCC 的旧草稿(status=entered)是上一轮已入账凭证，不阻断本轮补差凭证
    if (d.deferredRound) open = open.filter(x => x.status !== 'entered');
    if (!open.length) continue;
    dup.push(`${d.docNo} 已有草稿 ${open.map(x => x.draft_no).join(',')}`);
    for (const x of open) {
      if (existing.some(e => e.id === x.id)) continue;
      existing.push({
        id: x.id, draftNo: x.draft_no, status: x.status,
        oaIds: (() => { try { return JSON.parse(x.oa_ids || '[]'); } catch (e) { return []; } })(),
      });
    }
  }
  if (dup.length) return { ok: false, blockers: dup.map(m => ({ code: 'draft_duplicate', message: m })), existing, drafts: [] };

  // 科目全名统一以 ncc_ref 为准（模板手写的可能是简化名；手选科目根本没写名）——与 draftView 同口径
  // 顺带按 NCC 的科目辅助核算设置补齐（如 22020201 必须挂班组，班组从单据标题取）——
  // 2026-11-16 用户第 1 条：ERP-ID0059 就是缺班组被 NCC 用 10023 拒掉。
  //
  // 2026-11-20：开票一次出两张（开票凭证 + 应承担税金凭证），所以这里按组循环组装。
  // 现金流 autoFill：收工程款/内部资金转账都属于「内部划转或收款」，现有现金流项目只有支付类，
  // 自动补会挂成「购买商品支付的现金」——只清不补；开票税金凭证按 2221 前缀自动补 QAY。
  const noAutoCf = (mode === 'receipt' || mode === 'transfer_oa');
  const out = { ok: true, warnings: sharedWarnings.slice(), drafts: [], oaIds: docs.map(d => d.oaId) };
  for (const { group, r: rr } of renders) {
    const filled = auxDef.fill(first.book, rr.lines.map((l, i) => ({
      ...l, no: i + 1,
      subjectName: fullSubjectName(first.book, l.subjectCode, l.subjectName) || l.subjectName || '',
    })), docs);
    const lines = filled.lines;
    const auxNotes = filled.filled.map(x =>
      `第 ${x.line} 行 ${x.subjectCode} 自动补${auxDef.labelOf(x.kind)}辅助「${x.value}」`);
    const cfFix = cashflow.apply(lines, noAutoCf ? { autoFill: false } : {});
    const cfNotes = cfFix.messages.map(m => ({ code: 'cashflow_auto', message: m }));
    const allWarnings = (rr.warnings || []).concat(
      auxNotes.map(m => ({ code: 'aux_filled', message: m })), cfNotes);
    if (group === 'tax') {
      allWarnings.push({ code: 'invoice_tax_group',
        message: '这是开票配套的「应承担税金凭证」，与开票凭证是同一次开票的两张，请分别写入 NCC' });
    }
    out.warnings = out.warnings.concat(allWarnings);
    out.drafts.push({
      draftNo: draftRepo.nextDraftNo(first.book, rr.header.period),
      book: first.book, fiscalYear: rr.header.fiscalYear, period: rr.header.period,
      voucherDate: rr.header.voucherDate, summary: rr.header.summary, attachment: rr.header.attachment,
      sourceType: group === 'tax' ? 'invoice_tax' : (tpl.sourceType || mode),
      oaId: first.oaId, oaIds: docs.map(d => d.oaId),
      status: 'draft',
      templateVersion: tpl.version || null,
      templateSnapshot: {
        file: tpl._file || null, template: tpl.template || null,
        group: group || null,
        variant: (picked || variant) ? (picked || variant).key || null : null,
        label: group === 'tax' ? '应承担税金凭证'
          : ((picked || variant) ? (picked || variant).label : (tpl.label || null)) || null,
      },
      lines,
      totalDebitCents: rr.totals.debit, totalCreditCents: rr.totals.credit,
      totals: rr.totals,
      meta: {
        mode, group: group || null, ruleVersion: rules.VERSION, generatedAt: now(), operator: p.operator || 'web',
        docCount: docs.length,
        docs: docs.map(d => ({ oaId: d.oaId, docNo: d.docNo, applicant: d.applicant, amountCents: d.amountCents, offsetCents: d.offsetCents, offsetSource: d.offsetSource })),
        paySplit: { borrowCents: rr.totals.offset, reserveCents: rr.totals.reserve },
        warnings: allWarnings,
        auxFilled: filled.filled,
        cashflow: { need: cfFix.need, reason: cfFix.reason, cleared: cfFix.cleared, filled: cfFix.filled },
      },
    });
  }
  // draft 保留单张语义（老调用方与前端都读它），drafts 给开票两张用
  out.draft = out.drafts[0];
  return out;
}

/** 落库（生成 + 校验） */
function generateAndSave(p = {}) {
  const g = generate(p);
  if (!g.ok) return g;
  const list = (g.drafts && g.drafts.length) ? g.drafts : [g.draft];
  const saved = [];
  for (const d of list) {
    // 每张落库前重新取号：同一期间连出两张（开票凭证 + 税金凭证）必须拿到相邻的草稿号，
    // 一次性算好的号在第二张插入前还是同一个（nextDraftNo 查库），会撞号
    d.draftNo = draftRepo.nextDraftNo(d.book, d.period);
    const validation = validateLines({
      book: d.book, lines: d.lines, docs: d.meta.docs, draftId: null,
    });
    const id = tx(() => draftRepo.insertFull({ ...d, validation }));
    audit.logOperation({
      operationType: 'draft.generate', objectType: 'voucher_draft', objectId: String(id),
      after: { draftNo: d.draftNo, oaIds: d.oaIds, debit: d.totalDebitCents, group: d.meta.group || null, warnings: (g.warnings || []).length },
      operator: p.operator || 'web',
    });
    saved.push({ id, draftNo: d.draftNo, validation, draft: draftView(id) });
  }
  return {
    ok: true,
    id: saved[0].id, draftNo: saved[0].draftNo, validation: saved[0].validation,
    ids: saved.map(x => x.id), draftNos: saved.map(x => x.draftNo),
    // 两张时前端要能逐张打开/提示，单张时 drafts 只有一条，兼容老逻辑
    drafts: saved, warnings: g.warnings,
    draft: saved[0].draft,   // 兼容老调用方读 r.draft
  };
}

/** 草稿视图（可编辑）：行上补 debit/credit 元、科目 PK 是否可解析、辅助是否可解析 */
function draftView(id) {
  const d = draftRepo.getById(Number(id));
  if (!d) return null;
  const lines = parseJson(d.lines_json, []);
  const meta = parseJson(d.meta_json, {});
  const tplSnap = parseJson(d.template_json, null);
  const validator = parseJson(d.validation_json, null);
  const oaIds = parseJson(d.oa_ids, d.oa_id ? [d.oa_id] : []);
  const docs = all(`SELECT id, doc_no, title, applicant, amount_cents, business_date, processing_status
    FROM oa_document WHERE id IN (${oaIds.length ? oaIds.map(() => '?').join(',') : 'NULL'})`, oaIds);
  const defaultProject = refs.projectNameOf(d.book) || null;
  // 2026-12-27：人工切换按钮（转账增减资金 / 材料结算↔冲借款 / 借款内行↔外埠 / 借款甲方代付）
  //   口径在 config/rules/voucher-switch.json，由规则层按草稿现状算出当前可点的方向
  const switches = voucherSwitch.available({ lines, meta, templateSnapshot: tplSnap, book: d.book, summary: d.summary || '', defaultProject });
  return {
    id: d.id, draftNo: d.draft_no, book: d.book, fiscalYear: d.fiscal_year, period: d.period,
    // 2026-12-11 用户：松岭账簿里用松岭单据生成的草稿，项目辅助默认就该是松岭项目。
    // 一账簿一项目（books.json 的 auxProject / yishui.proName / ncc.name 去「-基准账簿」），
    // 前端换科目、加行时用这个当默认值，不用人再手打项目档案名。
    defaultProject,
    switches,
    voucherDate: d.voucher_date, summary: d.summary, attachment: d.attachment,
    status: d.status, sourceType: d.source_type, templateVersion: d.template_version,
    templateSnapshot: tplSnap,
    totalDebitCents: d.total_debit_cents, totalCreditCents: d.total_credit_cents,
    nccPkVoucher: d.ncc_pk_voucher, nccNum: d.ncc_num,
    // 0018：写入过的凭证在 NCC 被删 → 草稿已退回 draft，但原号还在。
    // 前端要显示「原 13 号已删除、可重新写入」，不能还当成"已写入不能改"。
    nccVanishedAt: d.ncc_vanished_at || null,
    nccVanishNote: d.ncc_vanish_note || null,
    writtenAt: d.written_at, writtenBy: d.written_by,
    createdAt: d.created_at, updatedAt: d.updated_at,
    oaIds, docs: docs.map(x => ({
      oaId: x.id, docNo: x.doc_no, title: x.title, applicant: x.applicant,
      amountCents: x.amount_cents, businessDate: x.business_date, status: x.processing_status,
    })),
    meta, warnings: meta.warnings || [],
    lines: lines.map((l, i) => ({
      no: i + 1, side: l.side, kind: l.kind || null,
      subjectCode: l.subjectCode, subjectName: fullSubjectName(d.book, l.subjectCode, l.subjectName),
      subjectShort: subjectLastSeg(d.book, l.subjectCode, l.subjectName),
      subjectPath: subjectParentPath(d.book, l.subjectCode, l.subjectName),
      subjectPk: refs.subjectPk(d.book, l.subjectCode),
      summary: l.summary || '', amountCents: Number(l.amountCents || 0),
      debitCents: l.side === 'debit' ? Number(l.amountCents || 0) : 0,
      creditCents: l.side === 'credit' ? Number(l.amountCents || 0) : 0,
      aux: l.aux || {}, cf: l.cf || null,
      // 该科目在 NCC 配了「班组」辅助吗（22020201 有；前端据此在该行显示班组输入框）
      needTeam: auxDef.requireFor(d.book, l.subjectCode).includes('team'),
      // 同理「项目」辅助（0010）：11220307 等应收账款科目配了项目+客商，前端要给项目输入框
      needProject: auxDef.requireFor(d.book, l.subjectCode).includes('project'),
      auxRequired: auxDef.defsOf(d.book, l.subjectCode).map(x => x.name),
      // 现金流的分析金额（部分分析用）：工资凭证按银行实发分析，可小于行金额；null=按整行金额
      cfAmountCents: l.cfAmountCents == null ? null : Number(l.cfAmountCents),
      oaId: l.oaId || null, invoiceIds: l.invoiceIds || [], manual: !!l.manual,
    })),
    validation: validator,
  };
}

/** 开票流程一单两张（group=invoice 开票 / tax 应承担税金）：查重按槽位分组，同槽才冲突 */
function invoiceGroupSlot(meta, sourceType) {
  if (!meta || meta.mode !== 'invoice') return null;
  if (meta.group === 'invoice' || meta.group === 'tax') return meta.group;
  if (sourceType === 'invoice_tax') return 'tax';
  if (sourceType === 'invoice_oa') return 'invoice';
  return 'invoice';
}

/**
 * 行级校验（7 项：平衡/科目/辅助/勾稽/抵扣/期间/重复）。
 * @param {object} p { book, lines, docs, draftId }
 */
function validateLines({ book, lines, docs = [], draftId = null }) {
  const checks = [];
  const blockers = [];
  const warnings = [];
  const L = lines || [];
  const debit = L.reduce((s, l) => s + (l.side === 'debit' ? Number(l.amountCents || 0) : 0), 0);
  const credit = L.reduce((s, l) => s + (l.side === 'credit' ? Number(l.amountCents || 0) : 0), 0);

  // 1 借贷平衡
  const balOk = debit === credit;   /* 3.0 零容差 */
  checks.push({ no: 1, code: 'not_balanced', label: '借贷平衡', pass: balOk, detail: `借 ${yuan(debit)} / 贷 ${yuan(credit)}` });
  if (!balOk) blockers.push({ code: 'not_balanced', message: `借贷不平衡：借 ${yuan(debit)} / 贷 ${yuan(credit)}` });

  // 2 科目在本账簿存在（PK 可解析）
  // 现查失败要分清「账簿真没这个科目」和「NCC 会话过期查不动」——后者不该让用户去改科目码
  const noPk = [...new Set(L.filter(l => !refs.subjectPk(book, l.subjectCode)).map(l => l.subjectCode))];
  const subjStale = noPk.filter(c => refs.subjectLookupSessionStale(book, c));
  const subjRealMiss = noPk.filter(c => !subjStale.includes(c));
  checks.push({
    no: 2, code: 'subject_not_in_book', label: '科目在本账簿存在',
    pass: noPk.length === 0,
    stale: subjStale.length > 0,
    // 全部缺 PK 都是「会话过期查不动」→ 这一项按跳过显示，别让用户以为科目配错
    skipped: noPk.length > 0 && subjRealMiss.length === 0,
    detail: noPk.length
      ? `缺科目 ${noPk.join(',')}` + (subjStale.length ? `（其中 ${subjStale.join(',')} 是 NCC 会话过期查不动）` : '')
      : '全部可解析',
  });
  if (subjRealMiss.length) blockers.push({ code: 'subject_not_in_book', message: `${labels.book(book)}账簿无此科目：${subjRealMiss.join('、')}（科目 PK 不跨账簿，需用本账簿科目）` });

  // 3 辅助核算完整 + 档案可解析
  //
  // 档案解析顺序：本地 ncc_ref → skill 已用过的档案 → **现查 NCC**（2026-11-13 用户：122111 示例人员E
  // 第一次用报「辅助核算不可用」，因为校验只查本地缓存 live:false，本地没有就一律拒）。
  // 现查成功会由 refService.cacheAux 落 ncc_ref，下次直接命中；同一名称 60 秒内失败过的不重复查，
  // 避免每次保存都卡 30 秒超时。
  //
  // 2026-11-16 再修：现查失败必须分清「真没有这个档案」和「会话过期查不动」。
  // ERP-ID0059 的客商一直都在，只是 ncc_session.json 72 小时没刷新，
  // 却报成「请核对名称是否与 NCC 档案完全一致」——把用户引到完全错的方向。
  const auxBad = [];
  // 「只近似、不同名」单独一类：不是名称打错一个字那么简单，而是要不要挂到某条近似档案上的判断题，
  // 必须人工认领（2026-11-16 用户第 2 条）。以前这里会静默取 rows[0]，挂错主体账面看不出来。
  const auxNear = [];
  const auxNotFound = [];   // NCC 真的没有这个档案（不是会话问题、也不是名称近似）
  const auxUnverified = []; // 班组等自定义档案无法现查：不阻断，写入时由 NCC 校验
  // 科目侧会话过期也汇进来：同一类问题（NCC 查不动），同一个按钮解决
  const auxSession = subjStale.map(c => ({ label: `科目 ${c} 取不到 PK`, message: 'NCC 会话过期' }));
  const resolveAux = (kind, name, subjectPk) => {
    if (!name) return { payload: null, error: null };
    const local = refs.auxPayload(book, kind, name, { live: false });
    if (local) return { payload: local, error: null };
    const key = kind + '|' + name;
    // 60 秒内同一档案查失败过：直接复用上次的错误，别把保存卡成 30 秒 × 行数
    const prev = AUX_LOOKUP_TRIED.get(key);
    if (prev && Date.now() - prev.at < 60 * 1000) {
      return { payload: null, error: prev.error || { code: 'NCC_NO_RESULT', message: '60 秒内已查过，未重复查询' } };
    }
    const r = refs.auxResolve(book, kind, name, { live: true, subjectPk: subjectPk || null });
    if (r.payload) AUX_LOOKUP_TRIED.delete(key);
    else AUX_LOOKUP_TRIED.set(key, { at: Date.now(), error: r.error });
    return r;
  };
  /** 收集一处「辅助档案解析不出」，按错误码分流 */
  const noteAuxFail = (label, r, kind, from) => {
    const code = (r && r.error && r.error.code) || 'NCC_NO_RESULT';
    if (code === 'NCC_SESSION') auxSession.push({ label, message: (r.error && r.error.message) || '' });
    else if (code === 'NCC_NO_EXACT') {
      auxNear.push({ label, kind: kind || '', from: from || '', candidates: (r.error && r.error.candidates) || [] });
    } else if (code === 'NCC_NO_RESULT') {
      // NCC 确实没有这个档案（含「长名称降级重查」之后仍没有）。
      // 以前和接口报错混在一条 aux_missing 里，文案一律「请核对名称是否完全一致」，
      // 遇到「名称本来就对」的情况（如 NCC 参照对 ≥17 字 keyword 返 0 条）就变成死循环。
      auxNotFound.push({ label, kind: kind || '', from: from || '', message: (r.error && r.error.message) || '' });
    } else if (code === 'NCC_UNSUPPORTED') {
      // 班组（自定义档案）没有现查接口：查不到不代表档案不存在，报缺档就是假警
      auxUnverified.push(label);
    } else auxBad.push(label + (code === 'NCC_API' ? '（NCC 接口报错）' : ''));
  };
  for (const l of L) {
    const aux = l.aux || {};
    if (aux.person) {
      const r = resolveAux('person', aux.person);
      if (!r.payload) noteAuxFail(`${l.subjectCode}人员 ${aux.person}`, r, 'person', aux.person);
    }
    if (aux.counterparty) {
      const r = resolveAux('counterparty', aux.counterparty, refs.subjectPk(book, l.subjectCode));
      if (!r.payload) noteAuxFail(`${l.subjectCode}客商 ${aux.counterparty}`, r, 'counterparty', aux.counterparty);
    }
    if (aux.team) {
      const r = resolveAux('team', aux.team, refs.subjectPk(book, l.subjectCode));
      if (!r.payload) noteAuxFail(`${l.subjectCode}班组 ${aux.team}`, r, 'team', aux.team);
    }
    // 项目辅助（0010，2026-11-17）：11220307 等「应收账款」科目普遍配「项目+客商」，
    // 以前没有这一支 → 掉进 unknown → 死锁。项目值来自账簿（一账簿一项目），可自动带。
    if (aux.project) {
      const r = resolveAux('project', aux.project, refs.subjectPk(book, l.subjectCode));
      if (!r.payload) noteAuxFail(`${l.subjectCode}项目 ${aux.project}`, r, 'project', aux.project);
    }
    if (aux.cashFlow && !CF_ITEMS[aux.cashFlow]) auxBad.push(`${l.subjectCode}现金流 ${aux.cashFlow} 未登记`);
    // 现金流挂法：支付类挂借方行（2026-11-12 实测贷方挂法被 NCC 拒）；收入类（inflow，如 QAS）相反，必须挂贷方行
    if (l.cf && !CF_ITEMS[l.cf]) auxBad.push(`${l.subjectCode}现金流 ${l.cf} 未登记`);
    if (l.cf && CF_ITEMS[l.cf] && (CF_ITEMS[l.cf].inflow === true ? l.side !== 'credit' : l.side !== 'debit')) {
      auxBad.push(CF_ITEMS[l.cf].inflow === true
        ? `${l.subjectCode} 现金流「${CF_ITEMS[l.cf].item}」是收到的现金，必须挂贷方行`
        : `${l.subjectCode} 现金流必须挂借方行，不能挂贷方`);
    }
    if (l.cf && l.cfAmountCents != null && Math.abs(l.cfAmountCents) > Math.abs(Number(l.amountCents || 0)) + 1) {
      auxBad.push(`${l.subjectCode} 现金流分析额超过行金额`);
    }
    // 需要辅助的科目必须有辅助（职工借款挂人、应付账款挂客商）
    if (String(l.subjectCode) === '122111' && !aux.person) auxBad.push(`${l.subjectCode} 缺人员辅助`);
    if (/^2202/.test(String(l.subjectCode)) && l.side === 'credit' && !aux.counterparty) auxBad.push(`${l.subjectCode} 缺客商辅助`);
  }
  // 3.4 现金流分析该不该挂（2026-11-16 用户第 3 条）：不涉及货币资金的凭证不该有分析。
  //     保存时会自动清空，这里只提示 —— 不阻断，因为生成时是模板挂错的，不是用户填错。
  const cfAudit = cashflow.audit(L);
  if (cfAudit.wrong) {
    warnings.push({
      code: 'cashflow_not_required',
      message: `凭证不涉及货币资金科目（${L.map(l => l.subjectCode).filter(Boolean).slice(0, 4).join('、')}…），`
        + `不需要现金流量分析；保存/写入时会自动清空这些行。`,
    });
  } else if (cfAudit.need && cfAudit.cfLines > 0) {
    // 2026-12-27：有货币资金收付但现金流净额≠货币资金净额（改科目/改方向/改金额后常见）→ 提示保存时自动重挂
    const moneyNet = L.reduce((s, l) => {
      if (!cashflow.isMoney(l.subjectCode)) return s;
      const a = Math.abs(Number(l.amountCents) || 0);
      return s + (l.side === 'debit' ? a : -a);
    }, 0);
    const cfNet = L.reduce((s, l) => {
      if (!l.cf) return s;
      const a = l.cfAmountCents != null ? Math.abs(Number(l.cfAmountCents) || 0) : Math.abs(Number(l.amountCents) || 0);
      return s + (l.side === 'credit' ? a : -a);
    }, 0);
    if (cfNet !== moneyNet) {
      warnings.push({
        code: 'cashflow_mismatch',
        message: `现金流分析净额 ${(cfNet / 100).toFixed(2)} 与货币资金净额 ${(moneyNet / 100).toFixed(2)} 不一致；保存时会按货币资金净额自动补齐/重挂（保留人工已选的合法项目）。`,
      });
    }
  }

  // 3.5 科目在 NCC 配的辅助核算必须挂全 —— 缺一个，写入时 NCC 就报
  //     「总账凭证内部错误号[10023] 辅助核算类型与科目的设置不符」（2026-11-16 第 3 条分录事故）。
  //     定义直接问 NCC（auxDefService），所以**第一次用的科目也能提前拦住**，不用等写入失败。
  const auxReqMissing = [];
  for (const l of L) {
    const need = auxDef.requireFor(book, l.subjectCode);
    if (!need.length) continue;
    const a = l.aux || {};
    for (const k of need) {
      if (a[k]) continue;
      if (k.startsWith('aux:')) {
        // 未知辅助类型：不是「这次没填」，而是**我们拿不到该类型的档案**。
        // 文案必须区分清楚，否则用户会在抽屉里找一个根本不存在的输入框（2026-11-17 第 53 条：
        // 11220307 的「0010 项目」当时就掉在这里，用户以为是自己没填）。
        const code = k.slice(4);
        const def = auxDef.defsOf(book, l.subjectCode).find(x => x.code === code);
        auxReqMissing.push(`${l.subjectCode} 需挂「${def ? def.name : '未知'}」辅助（类型码 ${code}，本系统暂不支持该类型的档案解析）`);
        continue;
      }
      // 下面两种已有专门提示（人员/客商），不重复报
      if (k === 'person' && String(l.subjectCode) === '122111') continue;
      if (k === 'counterparty' && /^2202/.test(String(l.subjectCode)) && l.side === 'credit') continue;
      const autoHint = k === 'project' ? '（点「重新生成」会自动按账簿项目带上，也可在「项目」框里手工填）'
        : (k === 'team' ? '（点「重新生成」按单据标题自动带，也可在「班组」框里填）' : '');
      auxReqMissing.push(`${l.subjectCode} 缺「${auxDef.labelOf(k)}」辅助${autoHint}（该科目配了 ${need.filter(x => !x.startsWith('aux:')).map(x => auxDef.labelOf(x)).join('+')}）`);
    }
  }

  // 会话过期单独成一项：不是数据问题，点一下「刷新 NCC 会话」就好，绝不能说成"名称不一致"
  if (auxSession.length) {
    checks.push({
      no: 3, code: 'aux_session_stale', label: '辅助核算档案可解析', pass: false, stale: true,
      detail: `NCC 会话已过期，档案查不动（${auxSession.slice(0, 3).map(x => x.label).join('；')}）`,
    });
    blockers.push({
      code: 'AUX_SESSION_STALE',
      message: `NCC 会话已过期，查不到辅助核算档案：${auxSession.slice(0, 3).map(x => x.label).join('；')}`
        + `。这不是名称写错，点右上角「刷新 NCC 会话」后重新校验即可（Chrome 里 NCC 需保持登录）。`,
      hint: nccSession.advice(),
    });
  } else if (auxNear.length) {
    // 近似不同名：列候选让人认领。改名称 or 确认真是别名，都行，但必须有人点头
    const fmt = (x) => {
      const cands = (x.candidates || []).slice(0, 4);
      return cands.length
        ? `${x.label}（NCC 只找到近似：${cands.map(c => c.name + (c.code ? ' / ' + c.code : '')).join('、')}）`
        : `${x.label}（NCC 无同名，也无近似）`;
    };
    checks.push({
      no: 3, code: 'aux_no_exact', label: '辅助核算档案可解析', pass: false,
      detail: `无精确同名，需人工确认：${auxNear.slice(0, 2).map(fmt).join('；')}`,
    });
    blockers.push({
      code: 'AUX_NO_EXACT',
      message: `辅助核算没有精确同名档案，已改为人工确认（以前会自动挂最相似的一条，容易挂错主体）：`
        + `${auxNear.slice(0, 3).map(fmt).join('；')}`
        + `。请把辅助核算名称改成与 NCC 完全一致后重试；确认确实是同一家的，去 NCC 里按该名称建档或核对全称。`,
      candidates: auxNear.map(x => ({
        label: x.label, kind: x.kind, from: x.from,
        candidates: (x.candidates || []).slice(0, 8),
      })),
    });
  } else if (auxNotFound.length) {
    // 档案真的不存在（不是会话、不是近似）。这类问题必须给「为什么 + 去哪解决」，
    // 不能再说「请核对名称是否完全一致」——名称可能本来就是对的（2026-11-16 ERP-ID0042）。
    const names = auxNotFound.slice(0, 4).map(x => x.label);
    // 项目类型单独说：它不是「客商档案」，而是 books.json 的账簿项目名与 NCC 项目档案对不上
    const projMiss = auxNotFound.filter(x => x.kind === 'project');
    const otherMiss = auxNotFound.filter(x => x.kind !== 'project');
    const projNote = projMiss.length
      ? `其中${projMiss.length} 处是**项目档案**（该账簿在 books.json 里配的项目名在 NCC 项目档案中查不到）：`
        + projMiss.map(x => x.from || x.label).join('；')
        + `。修法：在 books.json 对应账簿下加 "auxProject": "NCC 项目档案里的准确名称"（或核对 NCC 项目档案名），改完重跑一次即可，不用改代码。`
      : '';
    checks.push({
      no: 3, code: 'aux_not_found', label: '辅助核算档案可解析', pass: false,
      detail: `NCC 无此档案：${names.join('；')}`,
    });
    blockers.push({
      code: 'AUX_NOT_FOUND',
      message: `NCC 里查不到这些辅助核算主体：${otherMiss.length ? otherMiss.map(x => x.label).join('；') : names.join('；')}。`
        + `已现查 NCC（超过 16 字的名称会自动按片段重查），既不是会话过期，也不是近似不同名。`
        + `常见原因：① 这家单位尚未在 NCC 建档；② OA 里用的简称/旧名与 NCC 全称不同；`
        + `③ 档案建在别的组织或账簿下。请先在 NCC 建/核对档案，再点「重新校验」。`
        + projNote,
      hint: `${auxNotFound.length} 处待处理。可点右上角「辅助核算体检」一次查出所有查不到的档案，不必一单一单试。`,
      candidates: auxNotFound.map(x => ({ label: x.label, kind: x.kind, from: x.from, candidates: [] })),
    });
    if (auxBad.length) blockers.push({ code: 'aux_missing', message: `辅助核算不可用：${auxBad.slice(0, 4).join('；')}` });
    if (auxReqMissing.length) {
      blockers.push({
        code: 'AUX_REQUIRED',
        message: `科目辅助核算没挂全（NCC 会报 10023 辅助核算类型与科目设置不符）：${auxReqMissing.slice(0, 4).join('；')}。`
          + `能自动推断的（班组按单据标题、项目按账簿、人员按报销人）点「重新生成」会补齐，`
          + `也可在对应行的输入框里手工填；标「本系统暂不支持该类型」的辅助只能改科目或在 NCC 手工录入。`,
      });
    }
  } else {
    const bad3 = auxBad.concat(auxReqMissing);
    checks.push({ no: 3, code: 'aux_missing', label: '辅助核算可解析', pass: bad3.length === 0, detail: bad3.length ? bad3.slice(0, 4).join('；') : '全部可解析' });
    if (auxBad.length) blockers.push({ code: 'aux_missing', message: `辅助核算不可用：${auxBad.slice(0, 4).join('；')}` });
    if (auxReqMissing.length) {
      blockers.push({
        code: 'AUX_REQUIRED',
        message: `科目辅助核算没挂全（NCC 会报 10023 辅助核算类型与科目设置不符）：${auxReqMissing.slice(0, 4).join('；')}。`
          + `能自动推断的（班组按单据标题、项目按账簿、人员按报销人）点「重新生成」会补齐，`
          + `也可在对应行的输入框里手工填；标「本系统暂不支持该类型」的辅助只能改科目或在 NCC 手工录入。`,
      });
    }
  }

  // 3.9 无法现查的辅助（班组/自定义档案）：只提示不阻断。
  //     「查不到」不等于「不存在」——把它当缺档拦下来，用户只会被指去做无意义的事。
  if (auxUnverified.length) {
    warnings.push({
      code: 'aux_unverified',
      message: `以下辅助档案无法现查（NCC 自定义档案参照接口未打通），写入时以 NCC 校验为准：${auxUnverified.slice(0, 4).join('；')}`,
    });
    const c3 = checks.find(c => c.no === 3);
    if (c3 && c3.pass) c3.detail = `${c3.detail}；${auxUnverified.length} 处无法现查（班组）`;
  }

  // 4 金额勾稽（借合计 vs 单据金额，超差只提示不阻断）
  const docSum = docs.reduce((s, d) => s + Number(d.amountCents || 0), 0);
  const diff = debit - docSum;
  const tieOk = diff === 0;   /* 3.0 零容差 */
  checks.push({ no: 4, code: 'amount_tie', label: '金额与单据勾稽', pass: tieOk, skipped: !docs.length, detail: docs.length ? `借 ${yuan(debit)} vs 单据 ${yuan(docSum)}，差 ${yuan(diff)}` : '无单据信息' });
  if (docs.length && !tieOk) warnings.push({ code: 'amount_tie', message: `凭证借方比单据合计多/少 ${yuan(Math.abs(diff))}，请确认（补助、尾差或漏票）` });

  // 5 抵扣一致（222115 行 vs 易税抵扣额）
  const vatLine = L.filter(l => String(l.subjectCode) === '222115').reduce((s, l) => s + Number(l.amountCents || 0), 0);
  const invIds = [...new Set(L.flatMap(l => l.invoiceIds || []))].map(Number);
  let dedExpect = null;
  if (invIds.length) {
    const row = get(`SELECT SUM(deductible_cents) s, COUNT(*) c FROM invoice WHERE id IN (${invIds.map(() => '?').join(',')})`, invIds);
    dedExpect = row && row.s ? Number(row.s) : 0;
  }
  const dedOk = dedExpect == null ? null : vatLine === dedExpect;   /* 3.0 零容差 */
  checks.push({ no: 5, code: 'deduction_mismatch', label: '抵扣额一致', pass: dedOk === true, skipped: dedOk == null, detail: dedExpect == null ? '无发票信息' : `222115 ${yuan(vatLine)} vs 易税 ${yuan(dedExpect)}` });
  if (dedOk === false) blockers.push({ code: 'deduction_mismatch', message: `进项税行 ${yuan(vatLine)} ≠ 易税抵扣额合计 ${yuan(dedExpect)}（抵扣额只能来自易税，不许自算）` });

  // 6 期间可用（需 NCC 联机查结账，离线跳过）
  checks.push({ no: 6, code: 'period_open', label: '期间未结账', pass: false, skipped: true, detail: '写入时由 NCC 校验，离线不预判' });

  // 7 无重复（同单据其他未结束草稿）
  //   开票一单两张（group=invoice 开票 / tax 应承担税金），按槽位分组：同组才算重复（2026-12-15）
  const dupMsg = [];
  let curSlot = null;
  if (draftId != null) {
    const cd = draftRepo.getById(Number(draftId));
    if (cd) curSlot = invoiceGroupSlot(parseJson(cd.meta_json, {}), cd.source_type);
  }
  for (const d of docs) {
    const open = draftRepo.openByOa(d.oaId).filter(x => {
      if (x.status === 'cancelled' || Number(x.id) === Number(draftId)) return false;
      if (!curSlot) return true;
      const slot = invoiceGroupSlot(parseJson(x.meta_json, {}), x.source_type);
      return !slot || slot === curSlot;
    });
    if (open.length) dupMsg.push(`${d.docNo} → ${open.map(x => x.draft_no).join(',')}`);
  }
  checks.push({ no: 7, code: 'draft_duplicate', label: '无重复草稿', pass: dupMsg.length === 0, detail: dupMsg.join('；') || '无' });
  if (dupMsg.length) blockers.push({ code: 'draft_duplicate', message: `单据已有其他草稿：${dupMsg.join('；')}` });

  // 8 应付账款末级方向（2026-12-30）：借..02 付款额 / 贷..01 结算额，反向即串科目（voucher-check.json#leafSideRule）
  const leafBad = rules.leafSideIssues(L);
  if (leafBad.length) {
    const leafMsg = leafBad.slice(0, 4).map(x => `第 ${x.lineNo} 行 ${x.code} ${x.side === 'debit' ? '借方' : '贷方'}应为「${x.expectName}」(${x.expected})，实为「${x.actualName}」(${x.actual})`).join('；');
    blockers.push({ code: 'leaf_side_mismatch', message: `应付账款末级科目方向串了：${leafMsg}。付款凭证借方记付款额、结算凭证贷方记结算额，不能记到另一个末级；如确为退款/红字冲回，请在摘要注明。` });
    checks.push({ no: 8, code: 'leaf_side_mismatch', label: '应付账款末级方向正确', pass: false, detail: leafMsg });
  } else {
    checks.push({ no: 8, code: 'leaf_side_mismatch', label: '应付账款末级方向正确', pass: true, detail: '借付款额 / 贷结算额，无反向' });
  }

  return { ok: blockers.length === 0, checks, blockers, warnings, version: rules.VERSION, at: now() };
}

/**
 * 保存时归一化分录（纯函数，便于单测）
 *
 * 铁律：**金额允许为负**。工资凭证「代扣食堂生活费冲成本」就是借 5501070701 红字负数，
 * 冲回重记、调整凭证也常见。历史实现用 `Math.max(0, …)` 把负数压成 0，
 * 一保存红字行就消失、借贷立刻不平（2026-11-12 用户报「代发转账工资草稿食堂费用借方负数没有生成」）。
 */
function savedLines(incoming, book) {
  return (incoming || []).map((l, i) => {
    const amount = l.amountCents != null ? Number(l.amountCents)
      : (l.side === 'debit' ? Number(l.debitCents || l.debit || 0) : Number(l.creditCents || l.credit || 0));
    const side = l.side === 'credit' || (l.debitCents == null && l.creditCents != null && Number(l.creditCents) > 0) ? 'credit' : 'debit';
    return {
      no: i + 1, side,
      subjectCode: String(l.subjectCode || '').trim(),
      // 名字跟码走：用户改了科目码，名称必须同步成全名，否则草稿上留着上一个科目的名字
      subjectName: fullSubjectName(book, String(l.subjectCode || '').trim(), l.subjectName),
      summary: String(l.summary || ''),
      amountCents: Math.round(amount || 0),        // 负数照收，不截断
      aux: l.aux || {}, cf: l.cf || null,
      cfAmountCents: l.cfAmountCents == null ? null : Math.round(Number(l.cfAmountCents) || 0),
      oaId: l.oaId || null, invoiceIds: l.invoiceIds || [],
      kind: l.kind || null,
      manual: true,
    };
  // 空行（既没科目也没金额）才丢；金额为 0 但指定了科目的行保留，避免把红字/待补行悄悄吞掉
  }).filter(l => l.subjectCode || l.amountCents !== 0);
}

/** 保存手改 */
function save(id, body = {}, operator = 'web') {
  const d = draftRepo.getById(Number(id));
  if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
  if (!['draft', 'exported'].includes(d.status)) throw err('DRAFT_LOCKED', `草稿状态 ${d.status} 不允许编辑`);

  const meta = parseJson(d.meta_json, {});
  const incoming = Array.isArray(body.lines) ? body.lines : parseJson(d.lines_json, []);
  const lines = savedLines(incoming, d.book);

  // 日期优先级只有两级：用户手填的 > 库里原值；两级都空就落「生成当天」（绝不从期间/单据反推）
  const voucherDate = String(body.voucherDate || d.voucher_date || todayLocal()).slice(0, 10) || null;
  const mp = render.monthOf(voucherDate);
  const docs = meta.docs || [];
  // 用户手改科目后（如 22020202 → 11220307），新科目可能要挂「项目/班组/人员」。
  // 这几类都能从账簿/单据推出来，不必让他再点一次「重新生成」（2026-11-17 第 53 条：
  // 11220307 要项目辅助，用户看到「系统不支持自动填」以为必须去 NCC 手工做）。
  const fillSave = auxDef.fill(d.book, lines, docs);
  const filledInSave = fillSave.filled.slice();
  if (filledInSave.length) {
    lines.length = 0;
    for (const x of fillSave.lines) lines.push(x);
  }
  const validation = validateLines({ book: d.book, lines, docs, draftId: d.id });
  // 2026-12-27：保存时按货币资金净额重算/补齐现金流分析（不再只清不补）——改科目/改方向/改金额后
  //   cf 对不上会导致写入 NCC 报「现金流量本币金额分析错误」；保留人工合法编码，方向不对清除重挂。
  const cfFixSave = cashflow.apply(lines, {});
  if (Array.isArray(validation.warnings)) {
    for (const m of (cfFixSave.messages || [])) {
      validation.warnings.push({ code: 'cashflow_auto', message: m });
    }
  }
  if (filledInSave.length && Array.isArray(validation.warnings)) {
    for (const x of filledInSave) {
      validation.warnings.push({
        code: 'aux_filled',
        message: `第 ${x.line} 行 ${x.subjectCode} 自动补${auxDef.labelOf(x.kind)}辅助「${x.value}」`,
      });
    }
  }
  const debit = lines.reduce((s, l) => s + (l.side === 'debit' ? l.amountCents : 0), 0);
  const credit = lines.reduce((s, l) => s + (l.side === 'credit' ? l.amountCents : 0), 0);

  // 表头摘要：用户没主动改过、而分录摘要统一时，跟随第一条分录（2026-11-09 用户第 2 条）
  //
  // 起因：合并凭证的表头摘要是模板拼的「付示例人员A报销车辆费用等2笔」，
  //   用户在草稿里把每行摘要都改成「付示例人员A报销车辆费用」后，表头还是旧文案；
  //   写入 NCC 时 payload.voucher.summary 取表头 → NCC 表头有「等2笔」、分录没有，两处对不上。
  // 处理：body.summary 与库里原值相同（=用户没动表头）且分录摘要只有一个值时，表头取该值。
  const lineSummaries = [...new Set(lines.map(l => String(l.summary || '').trim()).filter(Boolean))];
  let summary = body.summary != null ? String(body.summary) : d.summary;
  if (String(summary) === String(d.summary || '') && lineSummaries.length === 1
    && lineSummaries[0] !== String(d.summary || '')) {
    summary = lineSummaries[0];
  }

  const patch = {
    voucherDate, period: mp ? mp.period : d.period, fiscalYear: mp ? mp.year : d.fiscal_year,
    summary,
    attachment: body.attachment != null ? Number(body.attachment) : d.attachment,
    totalDebitCents: debit, totalCreditCents: credit, lines, validation,
    meta: { ...meta, editedAt: now(), editedBy: operator, manual: true },
  };
  draftRepo.updateContent(d.id, patch);
  // 2026-12-21 B3：记下「改了哪些字段」（模板改进榜按月汇总），同时保留原 draft.save 日志
  const oldLines = parseJson(d.lines_json, []);
  const changed = diffSavedFields(d, patch, oldLines, lines);
  audit.logOperation({
    operationType: 'draft.save', objectType: 'voucher_draft', objectId: String(d.id),
    before: { summary: d.summary || '', voucherDate: d.voucher_date || null, lines: oldLines.length },
    after: {
      debit, credit, lines: lines.length, ok: validation.ok,
      changed, sourceType: d.source_type || null, templateVersion: d.template_version || null,
    },
    operator,
  });
  return { ok: validation.ok, validation, warnings: validation.warnings, draft: draftView(d.id) };
}

/** B3：对比保存前后的草稿内容，返回被用户改过的字段名（纯函数） */
function diffSavedFields(oldD, patch, oldLines, newLines) {
  const out = [];
  if (String(oldD.voucher_date || '') !== String(patch.voucherDate || '')) out.push('凭证日期');
  if (String(oldD.summary || '') !== String(patch.summary || '')) out.push('表头摘要');
  if (Number(oldD.attachment || 0) !== Number(patch.attachment || 0)) out.push('附单据数');
  const a = Array.isArray(oldLines) ? oldLines : [];
  const b = Array.isArray(newLines) ? newLines : [];
  if (a.length !== b.length) out.push('分录行数');
  const n = Math.min(a.length, b.length);
  let subject = false, amount = false, lineSummary = false, aux = false, cf = false;
  for (let i = 0; i < n; i++) {
    const x = a[i] || {}, y = b[i] || {};
    if (String(x.subjectCode || '') !== String(y.subjectCode || '') || String(x.side || '') !== String(y.side || '')) subject = true;
    if (Number(x.amountCents || 0) !== Number(y.amountCents || 0)) amount = true;
    if (String(x.summary || '') !== String(y.summary || '')) lineSummary = true;
    if (JSON.stringify(x.aux || {}) !== JSON.stringify(y.aux || {})) aux = true;
    if (String(x.cf || '') !== String(y.cf || '')) cf = true;
  }
  if (subject) out.push('科目/方向');
  if (amount) out.push('金额');
  if (lineSummary) out.push('分录摘要');
  if (aux) out.push('辅助核算');
  if (cf) out.push('现金流项目');
  return out;
}

/** 作废 */
function cancel(id, operator = 'web') {
  const d = draftRepo.getById(Number(id));
  if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
  if (d.status === 'entered') throw err('DRAFT_LOCKED', '已写入 NCC 的草稿不能作废（需先在 NCC 删除凭证）');
  draftRepo.setStatus(d.id, 'cancelled', {});
  audit.logOperation({ operationType: 'draft.cancel', objectType: 'voucher_draft', objectId: String(d.id), after: {}, operator });
  return { ok: true, id: d.id };
}

/** 组装 NCC 报文（纯数据，不联网） */
function buildPayload(draft, view) {
  const cfg = refs.bookWriteCfg(draft.book);
  if (!cfg) throw err('BOOK_UNKNOWN', `账簿 ${draft.book} 不在 books.json`);
  if (!cfg.ncc || !cfg.ncc.orgPk || !cfg.ncc.voucherTypePk) {
    throw err('BOOK_NCC_UNCONFIGURED', `账簿 ${draft.book} 未配置 NCC 写入参数（books.json → ncc.orgPk/orgPkV/voucherTypePk）`);
  }
  if (!view.voucherDate) throw err('DATE_MISSING', '缺少制单日期');

  // 2026-12-23 收口：客商辅助自动补全的名称/科目范围改读 config/rules/voucher-render.json（不再硬编码）
  const VR = cfgMod.load().rules.voucherRender;
  const auxName = VR.internalCounterparty;
  const auxSubjects = new Set(VR.auxCounterpartySubjects || []);

  const rows = [];
  const auxProblems = [];
  const auxAutoFilled = [];
  for (const l of view.lines) {
    const pk = refs.subjectPk(draft.book, l.subjectCode);
    if (!pk) throw err('SUBJECT_UNRESOLVED', `科目 ${l.subjectCode} 在账簿 ${draft.book} 无 PK`);
    const row = {
      summary: l.summary || draft.summary || '',
      code: String(l.subjectCode),
      pk,
      match: refs.subjectName(draft.book, l.subjectCode) || l.subjectName || '',
    };
    if (l.side === 'debit') row.debit = l.amountCents / 100; else row.credit = l.amountCents / 100;

    const auxNames = [], auxPayload = [];
    // 复制一份再改：兜底补客商不能回写 view.lines（前端展示的仍是草稿原值）
    const aux = Object.assign({}, l.aux || {});
    // 按 NCC 科目辅助核算设置补齐（旧草稿没有班组，这里补最后一层，避免 10023）
    for (const k of auxDef.requireFor(draft.book, l.subjectCode)) {
      if (k.startsWith('aux:') || aux[k]) continue;
      if (k === 'team') {
        const v = auxDef.teamFromDoc((view.docs || [])[0] || {});
        if (v) aux[k] = v;
      } else if (k === 'project') {
        // 项目辅助（0010）：账簿即项目，写入前最后补一层，避免「保存时通过、写入时报 10023」
        const v = refs.projectNameOf(draft.book);
        if (v) aux[k] = v;
      }
    }
    if (auxSubjects.has(String(l.subjectCode)) && !aux.counterparty) {
      aux.counterparty = auxName;
      if (!auxAutoFilled.includes(String(l.subjectCode))) auxAutoFilled.push(String(l.subjectCode));
    }
    // 辅助档案：失败要说清是「查不动」「只有近似」还是「真没有」，写库前绝不能含糊
    // （2026-11-16 用户第 2 条：近似不再自动采用）
    const auxFail = (what, name, r) => {
      const c = (r && r.error && r.error.code) || 'NCC_NO_RESULT';
      if (c === 'NCC_NO_EXACT') {
        const cs = ((r.error && r.error.candidates) || []).slice(0, 4).map(x => x.name).join('、');
        auxProblems.push(`${what}档案「${name}」在 NCC 无精确同名（近似：${cs || '无'}），请改成 NCC 全称`);
      } else if (c === 'NCC_SESSION') {
        auxProblems.push(`${what}档案「${name}」因 NCC 会话过期查不到（先刷新会话，不是名称问题）`);
      } else {
        auxProblems.push(`${what}档案「${name}」在 NCC 查不到`);
      }
    };
    if (aux.person) {
      const r = refs.auxResolve(draft.book, 'person', aux.person, { live: true });
      if (!r.payload) auxFail('人员', aux.person, r);
      else { auxNames.push(aux.person); auxPayload.push(r.payload); }
    }
    if (aux.counterparty) {
      const r = refs.auxResolve(draft.book, 'counterparty', aux.counterparty, { live: true, subjectPk: pk });
      if (!r.payload) auxFail('客商', aux.counterparty, r);
      else { auxNames.push(aux.counterparty); auxPayload.push(r.payload); }
    }
    if (aux.team) {
      const r = refs.auxResolve(draft.book, 'team', aux.team, { live: true, subjectPk: pk });
      if (!r.payload) auxFail('班组', aux.team, r);
      else { auxNames.push(aux.team); auxPayload.push(r.payload); }
    }
    if (aux.project) {
      const r = refs.auxResolve(draft.book, 'project', aux.project, { live: true, subjectPk: pk });
      if (!r.payload) auxFail('项目', aux.project, r);
      else { auxNames.push(aux.project); auxPayload.push(r.payload); }
    }
    if (auxNames.length) { row.aux = auxNames; row.auxPayload = auxPayload; }
    // 现金流：编码 → 档案（QAW 购买商品/劳务、QAY 支付的各项税费…见 config/rules/cashflow.json）
    const cfItem = l.cf ? CF_ITEMS[l.cf] : null;
    if (cfItem) {
      // 支付类现金流挂借方行（贷方挂法实测被 NCC 拒）；收入类（inflow，如 QAS 收工程款）挂贷方行
      const inflow = cfItem.inflow === true;
      if (inflow ? l.side !== 'credit' : l.side !== 'debit') {
        auxProblems.push(inflow
          ? `现金流「${cfItem.item}」是收到的现金，必须挂在贷方科目行，${l.subjectCode} 是借方`
          : `现金流「${cfItem.item}」只能挂在借方科目行，${l.subjectCode} 是贷方`);
      } else {
        row.cf = Object.assign({}, cfItem);
        // 部分分析：分析金额小于分录金额（工资按银行实发分析）
        if (l.cfAmountCents != null && Math.abs(l.cfAmountCents) !== Math.abs(l.amountCents)) {
          row.cf.amount = Math.abs(l.cfAmountCents) / 100;
        }
      }
    }
    else if (l.cf) auxProblems.push(`现金流项目「${l.cf}」未在 config/rules/cashflow.json 登记（PK 需从 NCC 报文取）`);
    rows.push(row);
  }

  // 现金流分摊自愈：NCC 只校验「全凭证现金流合计 = 现金科目发生额」，不要求逐行等额（2026-11-12 实测）。
  // 草稿里存的分析额可能因手工改金额、前端没回传而失真，写入前统一按银行实付重摊一次，
  // 否则 NCC 会直接报「现金流量本币金额分析错误！」。
  const cfCode = (view.lines.find(l => l.cf) || {}).cf || null;
  if (cfCode && CF_ITEMS[cfCode]) {
    const payCents = rows.filter(r => r.credit != null && String(r.code) === '100501')
      .reduce((s, r) => s + Math.round(Number(r.credit) * 100), 0);
    const curTotal = view.lines.reduce((s, l) => s
      + (l.cf ? (l.cfAmountCents != null ? Math.round(l.cfAmountCents) : (l.side === 'debit' ? Math.round(l.amountCents || 0) : 0)) : 0), 0);
    if (payCents > 0 && curTotal !== payCents) {
      let left = payCents;
      view.lines.forEach((l, i) => {
        const r = rows[i];
        if (!r || r.debit == null) return;
        const cap = Math.round(Number(r.debit) * 100);
        if (cap <= 0 || left <= 0) { delete r.cf; return; }
        const take = Math.min(left, cap);
        r.cf = Object.assign({}, CF_ITEMS[cfCode]);
        if (take !== cap) r.cf.amount = take / 100;
        left -= take;
      });
      if (left > 0) auxProblems.push(`现金流 ${(payCents / 100).toFixed(2)} 元无法全部分摊到借方科目（还差 ${(left / 100).toFixed(2)}），请先核对分录`);
    }
  }
  if (auxProblems.length) throw err('AUX_UNRESOLVED', auxProblems.join('；'));

  return {
    date: view.voucherDate,
    book: { pk: cfg.pk, name: cfg.ncc.name || cfg.label, orgPk: cfg.ncc.orgPk, orgPkV: cfg.ncc.orgPkV, voucherTypePk: cfg.ncc.voucherTypePk },
    voucher: {
      id: draft.draft_no,
      summary: draft.summary || view.lines[0].summary || '',
      att: draft.attachment == null ? null : Number(draft.attachment),
      rows,
    },
    /** 报文里被兜底补了客商辅助的科目码（空数组＝模板自己写全了） */
    auxAutoFilled,
  };
}

/**
 * 从脚本输出里取末尾的 JSON。
 * tools/refresh_voucher_lines.js 最后一句是 `JSON.stringify(obj, null, 2)`，**多行**——
 * 以前只 split('\n').pop() 取到的是 `}`，JSON.parse 必失败，结果每次写入都误报
 * 「分录没拉到本地」（2026-11-13 借款凭证 11 期 19 号实锤：手动跑同一脚本明明成功）。
 */
function parseTailJson(txt) {
  const s = String(txt || '');
  const i = s.lastIndexOf('\n{');
  const start = i >= 0 ? i + 1 : s.indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch (e) { return null; }
}

/** 调 NCC（子进程）。dry 时只返回报文。 */
function writeToNcc(payload) {
  const dir = path.join(SNAPSHOT, 'tmp');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `ncc_write_${payload.voucher.id}_${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 1), 'utf8');
  const res = spawnSync(process.execPath, [path.join(V21_TOOLS, 'ncc_write.js'), file],
    { encoding: 'utf8', timeout: 120000, windowsHide: true });
  const txt = String(res.stdout || '').trim();
  const last = txt.split('\n').filter(Boolean).pop() || '';
  let out;
  try { out = JSON.parse(last); } catch (e) {
    out = { ok: false, err: `写入进程无有效输出（exit=${res.status}）：${(res.stderr || txt).slice(0, 300)}` };
  }
  if (!out.ok) out.err = out.err || 'NCC 未返回成功';
  out.payloadFile = file;
  return out;
}

/**
 * 确认写入 NCC。
 * @param {object} p { id, apply, operator, confirm }
 *   apply=false → 只组报文并回显（默认），真实写入必须 apply=true
 */
function write(p = {}) {
  const id = Number(p.id);
  const d = draftRepo.getById(id);
  if (!d) throw err('NOT_FOUND', `草稿不存在：${id}`);
  if (!['draft', 'exported'].includes(d.status)) throw err('DRAFT_LOCKED', `草稿状态 ${d.status} 不允许写入`);
  const view = draftView(id);
  const validation = validateLines({ book: d.book, lines: view.lines, docs: view.meta.docs || [], draftId: id });
  if (!validation.ok) {
    return { ok: false, code: 'DRAFT_INVALID', message: '草稿校验未通过，不能写入 NCC', validation, draft: view };
  }
  const payload = buildPayload(d, view);
  // 表头摘要与分录摘要不一致：写下去 NCC 里就是「表头有等2笔、分录没有」这种错位（2026-11-09 用户第 2 条）
  const sumSet = [...new Set((view.lines || []).map(l => String(l.summary || '').trim()).filter(Boolean))];
  const summaryWarn = (sumSet.length === 1 && sumSet[0] !== String(view.summary || '').trim())
    ? { code: 'summary_mismatch',
      message: `表头摘要「${view.summary || ''}」与分录摘要「${sumSet[0]}」不一致，NCC 里两处会显示不同文案；要改成一致请在上方「摘要」框里改后保存` }
    : null;
  // 现金流项目 PK 未实抓验证过（config/rules/cashflow.json 里 verified=false）→ 写完必须回看卡片核对名称
  const cfWarn = [...new Set((view.lines || []).map(l => l.cf).filter(Boolean))]
    .filter(code => CF_ITEMS[code] && CF_ITEMS[code].verified === false)
    .map(code => ({
      code: 'cf_unverified',
      message: `现金流项目「${CF_ITEMS[code].item}」（${code}）的 PK 是按现金流量表行次推断的，写入后请到 NCC 凭证卡片核对现金流名称；不对就改 config/rules/cashflow.json`,
    }));
  const auxWarn = (payload.auxAutoFilled && payload.auxAutoFilled.length)
    ? { code: 'aux_autofilled',
      message: `科目 ${payload.auxAutoFilled.join(' / ')} 的客商辅助为空，已按历史口径自动补「${auxName}」；`
        + 'NCC 里这两个科目客商非空，不补会报 10022' }
    : null;
  const preWarnings = [summaryWarn, auxWarn, ...cfWarn].filter(Boolean);
  if (p.apply !== true) {
    return { ok: true, dry: true, payload, validation, draft: view, warnings: preWarnings };
  }

  // NCC 会话超过 8 小时没动基本已失效（client 拿到空 body 只会说"响应为空"，很容易误当成业务错误）。
  // 写入前先看一眼年龄，stale 就重借一次；借不到不阻断，让写入照常试，失败信息里带原因。
  let sessionNote = null;
  const sess = nccSession.info();
  if (sess.stale || !sess.exists) {
    const rf = nccSession.refresh({ book: d.book });
    sessionNote = { stale: true, ageMin: sess.ageMin, refreshed: rf.ok, ms: rf.ms, log: String(rf.log || '').slice(-400) };
  }

  let r = writeToNcc(payload);
  // 仍然失败的，若形态像会话问题（空响应/非加密响应/解密失败），重借一次再试一遍
  if (!r.ok && nccSession.looksLikeSessionError(r.err)) {
    const rf = nccSession.refresh({ book: d.book });
    sessionNote = Object.assign({ retried: true, refreshed: rf.ok, ms: rf.ms, log: String(rf.log || '').slice(-400) },
      sessionNote || {});
    if (rf.ok) r = writeToNcc(payload);
  }
  if (!r.ok) {
    run('UPDATE voucher_draft SET write_json=?, updated_at=? WHERE id=?',
      [JSON.stringify({ at: now(), by: p.operator || 'web', failed: true, err: r.err, payload, sessionNote }), now(), id]);
    audit.logOperation({ operationType: 'draft.write_failed', objectType: 'voucher_draft', objectId: String(id),
      after: { draftNo: d.draft_no, err: r.err, sessionNote }, operator: p.operator || 'web' });
    const sessionHint = nccSession.looksLikeSessionError(r.err)
      ? `\n${nccSession.advice()}${sessionNote ? `\n(会话：${sessionNote.refreshed ? '已重借' : '重借失败'}，年龄 ${sessionNote.ageMin == null ? '未知' : sessionNote.ageMin + ' 分钟'})` : ''}`
      : '';
    return {
      ok: false, code: 'NCC_WRITE_FAILED', message: `写入 NCC 失败：${r.err}${sessionHint}`,
      payload, draft: view, sessionNote, warnings: preWarnings,
    };
  }

  const ts = now();
  let voucherId = null;
  tx(() => {
    // 本地镜像刚创建的凭证（下次同步会按 pk upsert，不会重复）
    run(`INSERT OR IGNORE INTO ncc_voucher
      (pk_voucher,book,fiscal_year,period,voucher_no,voucher_date,summary,debit_cents,credit_cents,
       line_count,posting_status,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [r.pk_voucher, d.book, d.fiscal_year, r.period || d.period, Number(r.num),
        view.voucherDate, payload.voucher.summary, view.totalDebitCents, view.totalCreditCents,
        view.lines.length, 'unposted', ts, ts, ts, ts]);
    const v = get('SELECT id FROM ncc_voucher WHERE pk_voucher=?', [r.pk_voucher]);
    voucherId = v ? v.id : null;

    if (voucherId) {
      // 单据 ↔ 凭证：本次占用金额 = 该单金额（合并时每单各占各的）
      for (const doc of (view.meta.docs || [])) {
        run(`INSERT INTO oa_voucher_relation
          (oa_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,confirmed_by,confirmed_at,
           allocation_cents,allocation_mode,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(oa_id,voucher_id) DO UPDATE SET
            allocation_cents=excluded.allocation_cents, allocation_mode=excluded.allocation_mode,
            relation_source=excluded.relation_source, confirmed=1, confirmed_by=excluded.confirmed_by,
            confirmed_at=excluded.confirmed_at, updated_at=excluded.updated_at`,
          [doc.oaId, voucherId, 'draft_write', 100, `draft:${d.draft_no}`, rules.VERSION, 1,
            p.operator || 'web', ts, Number(doc.amountCents || 0), 'full', ts, ts]);
      }
      // 发票 ↔ 凭证（易税回写用；回写状态 pending，人工触发回写后才变 written）
      const invIds = [...new Set(view.lines.flatMap(l => l.invoiceIds || []))].map(Number);
      for (const iid of invIds) {
        run(`INSERT INTO invoice_voucher_relation
          (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,
           writeback_status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(invoice_id,voucher_id) DO NOTHING`,
          [iid, voucherId, 'draft_write', 100, `draft:${d.draft_no}`, rules.VERSION, 1, 'pending', ts, ts]);
      }
    }

    draftRepo.markWritten(id, {
      pkVoucher: r.pk_voucher, num: r.num, by: p.operator || 'web',
      writeJson: { at: ts, by: p.operator || 'web', ok: true, ncc: r, payload },
      validation,
    });
    draftRepo.insertBind({
      voucherId, draftId: id, pkVoucher: r.pk_voucher, book: d.book, period: r.period || d.period,
      voucherNo: Number(r.num), boundBy: p.operator || 'web',
      verify: { method: 'insert_return', at: ts, total: r.total },
    });
  });

  // 写入后立即把这张凭证的分录落到本地（2026-11-09 用户第 1 条）
  //
  // 原来分录只靠下一次 `sync --source=ncc` 补：ncc_pk_sync 重建索引 → ncc_cards_fill 抓缺的卡片。
  // 于是刚写入的凭证在本地 `line_count` 有值、`ncc_voucher_line` 是空的：
  //   · 凭证详情「分录」空白；
  //   · voucherRole(空数组) 判不出 expense，chainOf 里 `roleKey !== 'expense'` 成立 →
  //     明明是报销凭证却被标成「关联有误」（11 期 5/6 号就是这样）。
  // 这里复用已验证的 tools/refresh_voucher_lines.js（按 期间+号 直连 NCC 取卡片、校验 pk、写前备份），
  // 不改它的逻辑；失败不影响已写入的凭证，只回一条 warning 让用户知道要点「刷新分录」。
  let lineSync = null;
  try {
    const period2 = String(r.period || d.period || '').padStart(2, '0');
    const out2 = spawnSync(process.execPath, [
      path.join(V21_TOOLS, 'refresh_voucher_lines.js'),
      `--book=${d.book}`, `--period=${period2}`, `--no=${Number(r.num)}`, '--apply',
    ], { encoding: 'utf8', timeout: 120000, windowsHide: true });
    const txt2 = String(out2.stdout || '').trim();
    const parsed = parseTailJson(txt2);
    lineSync = {
      ok: out2.status === 0 && !!parsed,
      lines: parsed ? (parsed.localAfter || null) : null,
      error: out2.status === 0
        ? (parsed ? null : '分录脚本输出无法解析：' + txt2.slice(-200))
        : String(out2.stderr || txt2).slice(-300),
    };
  } catch (e) {
    lineSync = { ok: false, error: e.message };
  }

  // 重算受影响单据状态（写入后应转「待回写」）
  let recalc = null;
  try {
    recalc = statusService.recalc({ docIds: (view.meta.docs || []).map(x => x.oaId), apply: true });
  } catch (e) {
    recalc = { error: e.message };
  }
  audit.logOperation({ operationType: 'draft.write', objectType: 'voucher_draft', objectId: String(id),
    after: { draftNo: d.draft_no, pk: r.pk_voucher, num: r.num, period: r.period, total: r.total, lineSync: !!lineSync.ok },
    operator: p.operator || 'web' });

  return {
    ok: true, dry: false,
    ncc: { pk: r.pk_voucher, num: r.num, period: r.period, total: r.total },
    lineSync,
    warnings: [
      ...preWarnings,
      ...(lineSync && !lineSync.ok
        ? [{ code: 'line_sync_failed', message: `凭证已写入 NCC，但分录没拉到本地（${lineSync.error || '未知原因'}）；点凭证详情「刷新分录」可重试` }]
        : []),
    ],
    recalc, draft: draftView(id),
  };
}

/** 待生成凭证的候选单据（前端「待生成」页用）
 *  2026-11-06 用户第 3 条：不再只限报销/材料，凡是能做凭证的流程（含分包结算、付款）都列出来 */
function pending({ book = null, limit = 300 } = {}) {
  const { processTypes, status } = cfgMod.load().rules;
  const types = Object.keys(processTypes.types || {}).filter(t => modeOf(t));
  const states = status.todoGroups.find(g => g.key === 'voucher').states;
  const where = ['d.business_scope=?',
    `d.process_type IN (${types.map(() => '?').join(',') || 'NULL'})`,
    `d.processing_status IN (${states.map(() => '?').join(',')})`];
  const args = [status.inScopeCode, ...types, ...states];
  if (book) { where.push('d.project=?'); args.push(book); }
  args.push(limit);
  const rows = all(`SELECT d.id, d.doc_no, d.title, d.applicant, d.project, d.process_type,
      d.amount_cents, d.business_date, d.completed_at, d.processing_status,
      (SELECT COUNT(*) FROM oa_invoice_relation r WHERE r.oa_id=d.id) inv_count,
      (SELECT COUNT(*) FROM voucher_draft v WHERE v.oa_id=d.id AND v.status IN ('draft','exported','entered')) draft_count
    FROM oa_document d WHERE ${where.join(' AND ')}
    ORDER BY d.business_date DESC, d.id DESC LIMIT ?`, args);
  return { total: rows.length, items: rows.map(r => ({
    oaId: r.id, docNo: r.doc_no, title: r.title, applicant: r.applicant, book: r.project,
    processType: r.process_type, amountCents: r.amount_cents, businessDate: r.business_date,
    status: r.processing_status, invoiceCount: r.inv_count, draftCount: r.draft_count,
    mode: modeOf(r.process_type),
  })) };
}

/**
 * 刷新某张 NCC 凭证的本地分录（凭证详情「刷新分录」按钮）
 *
 * 何时用：NCC 里改过科目/摘要/金额，或刚写入的分录没拉到本地。
 * 实现：复用已验证的 tools/refresh_voucher_lines.js（按期间+号直连 NCC、校验 pk、写前备份），
 *       不改它的逻辑，只把 CLI 包成服务。
 */
function refreshLines(p = {}) {
  const id = Number(p.voucherId);
  const v = get(`SELECT id, pk_voucher, book, fiscal_year, period, voucher_no FROM ncc_voucher WHERE id=?`, [id]);
  if (!v) throw err('NOT_FOUND', `凭证不存在：${id}`);
  const period = String(v.period || '').padStart(2, '0');
  const args = [path.join(V21_TOOLS, 'refresh_voucher_lines.js'),
    `--book=${v.book}`, `--period=${period}`, `--no=${Number(v.voucher_no)}`, `--year=${v.fiscal_year}`];
  if (p.apply === true) args.push('--apply');
  const out = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, windowsHide: true });
  const txt = String(out.stdout || '').trim();
  const parsed = parseTailJson(txt);
  const ok = out.status === 0;
  if (ok && p.apply === true) {
    audit.logOperation({ operationType: 'voucher.refresh_lines', objectType: 'ncc_voucher', objectId: String(id),
      after: { pk: v.pk_voucher, period: v.period, no: v.voucher_no }, operator: p.operator || 'web' });
  }
  return {
    ok, apply: p.apply === true,
    voucher: `${v.fiscal_year}年${v.period}期第${v.voucher_no}号`,
    data: parsed,
    detail: ok ? null : String(out.stderr || txt).slice(-500),
  };
}

module.exports = {
  preview, generate, generateAndSave, draftView, validateLines, save, savedLines, cancel,
  buildPayload, write, pending, loadDoc, modeOf, refreshLines,
};
