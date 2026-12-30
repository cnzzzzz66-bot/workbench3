// 列定义助手（列名是界面文字；状态文案一律走 StatusBadge → /api/meta/labels）
import { pick } from '../lib/pick.js';
import { yuan } from '../lib/format.js';
import { stepsOfRow, stepsOfTransferRow, needOfRow } from '../lib/steps.js';
import { app, flagsOf, label } from '../stores/app.js';

const g = keys => r => pick(r, ...keys);
export const rowNeed = row => needOfRow(row, app.labels?.status, r => flagsOf(r).some(f => label('flag', f).blocking));

export const col = {
  text: (key, lbl, keys, o = {}) => ({ key, label: lbl, get: g(keys || [key]), fields: keys || [key], ...o }),
  title: (key, lbl, keys, subKeys, o = {}) => ({ key, label: lbl, type: 'title', get: g(keys), fields: keys, sub: subKeys ? g(subKeys) : null, ...o }),
  money: (key, lbl, keys, o = {}) => ({ key, label: lbl, type: 'money', get: g(keys || [key]), fields: keys || [key], ...o }),
  date: (key, lbl, keys, o = {}) => ({ key, label: lbl, type: 'date', len: 10, get: g(keys || [key]), fields: keys || [key], ...o }),
  badge: (key, lbl, kind, keys, o = {}) => ({ key, label: lbl, type: 'badge', kind, get: g(keys || [key]), fields: keys || [key], ...o }),
  bool: (key, lbl, keys, o = {}) => ({ key, label: lbl, type: 'bool', get: g(keys || [key]), fields: keys || [key], ...o }),
  // 表头只写「进度」：凭证行是 3 段（OA·易税·回写）、其它行是 4 段（含 NCC），
  // 段名由 StatusSteps 逐段给出（aria/title 已写全），列名不能再钉死某一套。
  // 2026-12-09：列表默认带段名（labels:true）。此前 DataTable 一律 compact 渲染成三根无名竖条，
  //   用户看不出哪段是 OA 哪段是易税，也看不出"没做"和"不适用"的区别 —— 2.1 是 ✓OA ○易税 —回写。
  steps: (o = {}) => ({ key: '_steps', label: '进度', type: 'steps', labels: true, sort: false, get: r => stepsOfRow(r, (app.labels && app.labels.status) || {}), ...o }),
  /**
   * 状态列（2026-12-09）：替代原来平铺的「标记 / 票数 / 单据数」三列。
   * 文案取后端 chain.label（"待提交易税""待补关联""已闭环"，与 2.1 同一套 CHAIN_META），
   * 前端只做 block → 语义色调的映射（纯视觉，不落文案）。紧跟「进度」列，一眼看出卡在哪、下一步做什么。
   */
  state: (o = {}) => ({ key: '_state', label: '状态', type: 'state', sort: false, get: r => chainLabel(r), toneOf: r => chainTone(r), ...o }),
  flags: (o = {}) => ({ key: '_flags', label: '标记', type: 'flags', sort: false, get: r => flagsOf(r), ...o }),
  /** 待发转账的 6 段链路（候选→已发起→OA暂存→OA提交→凭证→NCC） */
  transferSteps: (o = {}) => ({ key: '_tsteps', label: '链路', type: 'steps', sort: false, get: r => stepsOfTransferRow(r), ...o }),
  /** 2026-12-03 §2.2 批准实施：置信度色点（绿=高/黄=中/红=低；null=已处置不显示） */
  conf: (o = {}) => ({ key: '_conf', label: '置信', type: 'conf', sort: false, get: r => r.confidence, ...o }),
  need: (o = {}) => ({
    key: '_need', label: '处理', type: 'need',
    // 2026-12-23：统一走 needOfRow —— 已终结（已闭环/无需处理）不再显示「需处理」，
    //   避免残留阻断标记（如历史 oa_amount_unsourced）与状态列「无需处理」自相矛盾。
    get: rowNeed,
    sortValue: r => { const v = rowNeed(r); return v === 'blocked' ? 3 : (v === 'wait' ? 2 : (v === 'unknown' ? 1 : 0)); },
    ...o,
  }),
};


export const docTitle = r => [pick(r, 'title'), pick(r, 'docNo', 'doc_no')].filter(Boolean).join(' · ');

/* ── 凭证链路状态（2026-12-09，与 2.1 vouchers.html#CHAIN_META 同一套口径） ──
 * block 由后端 read-models/voucherQuery#chainOf 算出（manuallyClosed > oa > mislink > invoice > yishui > writeback），
 * 前端不重算，只负责"用什么色"。文案一律取后端 chain.label（口径唯一来源，也避免状态文案在前端写死），
 * 前端只保留 block → 语义色调这一层纯视觉映射。 */
const CHAIN_TONE = { closed: 'ok', posting: 'warn', oa: 'danger', mislink: 'danger', invoice: 'danger', yishui: 'warn', writeback: 'warn' };
export const chainLabel = r => ((r && r.chain && r.chain.label) || null);
export const chainTone = r => {
  const c = (r && r.chain) || null;
  if (!c) return 'muted';
  if (c.manualClosed) return 'ok';
  return CHAIN_TONE[c.block] || 'ok';
};
/** 状态列的一句话解释（放 title，不占列宽）：说清"为什么卡在这、缺多少、下一步点哪个按钮" */
export const chainHint = r => {
  const c = (r && r.chain) || null;
  if (!c) return '';
  const yuan = n => (Number(n || 0) / 100).toFixed(2);
  if (c.closing) return (c.closingNote || '结转凭证：不需要单据与发票，直接判闭环');
  if (c.manualClosed) return '已人工核实闭环' + (c.manualClosed.note ? '（' + c.manualClosed.note + '）' : '') + '，票额未校验';
  if (c.block === 'oa') return c.oaState === 'partial'
    ? `已挂 ${yuan(c.oaAllocCents)} / 借方 ${yuan(c.oaNeedCents)}，还差 ${yuan(c.oaShortCents)}（继续关联，或核实为无单据差额）`
    : `尚未挂 OA 单据（借方 ${yuan(c.oaNeedCents)}）：点「关联单据」，确实无流程就点「本凭证无流程」`;
  if (c.block === 'mislink') return '付款/结算类凭证挂了不该挂的单据或发票：解绑后挂到报销单的凭证上';
  if (c.block === 'invoice') return Number(c.invoiceCount) > 0
    ? `已挂 ${c.invoiceCount} 行、合计 ${yuan(c.invoiceTotalCents)} / 按科目应计 ${yuan(c.invoiceNeedCents)}，还差 ${yuan(c.invoiceShortCents)}（补齐后再上传）`
    : `借方是成本费用科目${(c.costSubjects || []).length ? '（' + c.costSubjects.join('、') + '）' : ''}，一张票都没挂：点「上传发票」`;
  if (c.block === 'yishui') return `关联发票还有 ${Number(c.invoiceCount) - Number(c.invoiceSubmitted)} 行没在易税提交（已提交 ${c.invoiceSubmitted}/${c.invoiceCount}）：点「提交易税」`;
  if (c.block === 'writeback') return `凭证已记账，易税明细的期间/凭证号还没对上（已回写 ${c.invoiceWrittenBack}/${c.invoiceCount}）：点「回写易税」`;
  return '三段（OA · 易税 · 回写）均已通过';
};

/* ── 详情页「判断依据 / 下一步」（2026-12-09，用户第 3 条） ──
 * 文案逐条照 2.1 workbench2/frontend/vouchers.html#roleLabel(732) / #blockHint(758) 搬过来，
 * 只把 HTML 拼串换成纯文本 —— 3.0 详情走 DetailBody 的 sections 声明，禁止产出 HTML。
 * 口径仍由后端给（chain.needInvoice / chain.block / d.role.costSubjects），这里只负责"怎么说"。
 */
const ROLE_TEXT = {
  expense: '入账凭证（借方成本费用/存货）—— 必须有发票',
  payment: '付款凭证（借方应付/预付）—— 不需要发票，也不该挂票',
  loan: '借款出账（借方其他应收）—— 不需要发票',
  receipt: '收款凭证（借方应收）—— 不需要发票',
  fund: '资金调拨 —— 不需要发票',
  income: '收入结转（借方收入类）—— 不需要进项发票',
  tax: '缴税凭证（借方应交税费）—— 不需要发票',
  other: '其他 —— 按业务判断',
};

/** 科目口径：这张凭证该不该有票（看借方科目，不看流程类型） */
export function roleLine(d) {
  const ch = (d && d.chain) || null;
  const role = (d && d.role) || null;
  const key = (ch && ch.role) || (typeof role === 'string' ? role : (role && role.role)) || null;
  if (!key) return '--（本地还没有这张凭证的分录，暂判不出）';
  const need = ch ? !!ch.needInvoice : !!(role && role.needInvoice);
  const text = ROLE_TEXT[key] || key;
  // 需要票时把「—— 必须有发票」换成后缀「→ 需发票」，避免同一句话里说两遍、也免得抽屉里折行
  return (need ? text.split('——')[0].trim() + '　→ 需发票' : text);
}

/** 三段一句话：✓OA ○易税 —回写（与列表 chainCell 同一套符号/语义） */
export function stepsText(steps) {
  const mark = { done: '✓', current: '○', todo: '○', blocked: '✕', skip: '—', unknown: '?' };
  const name = { oa: 'OA', ncc: 'NCC', yishui: '易税', writeback: '回写' };
  return (steps || []).map(s => (mark[s.state] || '?') + (name[s.key] || s.key)).join('　');
}

/** 下一步处理的一句话：说清卡在哪、缺多少、点哪个按钮 */
export function nextStepText(c, d) {
  const ch = c || (d && d.chain) || null;
  if (!ch) return '';
  const costs = ((d && d.role && d.role.costSubjects) || ch.costSubjects || []);
  const costText = costs.length ? costs.join('、') : '成本费用';
  if (ch.manualClosed) return '已标记人工核实闭环（不校验票额）。若要回到按规则判定，点「人工核实闭环」选「撤销标记」。';
  if (ch.closing) return (ch.closingNote || '结转凭证：不需要 OA 单据与发票，直接判闭环。');
  if (ch.block === 'oa') {
    return ch.oaState === 'partial'
      ? `这张凭证的单据还没挂满：已挂 ${yuan(ch.oaAllocCents)} / 借方 ${yuan(ch.oaNeedCents)}，还差 ${yuan(ch.oaShortCents)}。继续关联，或把确实没有单据的部分登记为差额。`
      : '这张凭证还没挂 OA 单据 —— 挂上后才能核对金额、判闭环。确实没有 OA 流程的（银行结息、税单、结转）点「本凭证无流程」声明一次即可。';
  }
  if (ch.block === 'mislink') {
    return '关联有误：付款/结算凭证（借方是应付/往来/资金）挂了不该挂的单据或发票。付款凭证只该挂借款/付款申请这类资金单据；发票属于报销单，应该在报销单的凭证上。解绑后挂到正确的凭证上。';
  }
  if (ch.block === 'invoice') {
    return Number(ch.invoiceCount) > 0
      ? `票额不足：已挂 ${ch.invoiceCount} 行、合计 ${yuan(ch.invoiceTotalCents)}，按借方成本科目（${costText}）+ 进项税应计 ${yuan(ch.invoiceNeedCents)}，还差 ${yuan(ch.invoiceShortCents)}。补齐剩余发票后再点「上传发票」（支持一次选多个 PDF）。`
      : `借方是成本费用科目（${costText}），按科目应该有发票，但本凭证一张票都没挂。点「上传发票」，或把对应报销单挂上来。`;
  }
  if (ch.block === 'yishui') {
    return `关联发票还有 ${Number(ch.invoiceCount) - Number(ch.invoiceSubmitted)} 行没在易税提交（已提交 ${ch.invoiceSubmitted}/${ch.invoiceCount}）。点「提交易税」按本期期间和凭证号一次提交，提交后易税状态即变为已提交。`;
  }
  if (ch.block === 'writeback') {
    return `凭证已记账，但易税明细里的期间/记账凭证号还没对上（已回写 ${ch.invoiceWrittenBack}/${ch.invoiceCount}）。点「回写易税」执行，执行时需 NCC 内网复验号。`;
  }
  return '三段（OA · 易税 · 回写）均已通过，本凭证已闭环，无需再处理。';
}
