// OA 流程：全部单据（或按 期末清单/原因 跳转来的筛选：?reason= / ?status=）；行点击看全链路
//   P4 修订：服务端分页（/api/v3/list/oa-docs、oa-items），KPI / 流程类型 / 仅看阻断 / 搜索 / 排序均在服务端
//   2026-12-08 用户三条反馈的落点：
//     ① 默认只看「未闭环」（视图切换 未闭环/全部），全部仍保留；
//     ② 详情按钮按当前状态只显示这一步要用的（原来一次摆 7 个，找不到该点哪个）；
//     ③ 内部资金转账加「我发起的 / 我接收的」二次分类筛选（申请人 = 我 → 我发起的）。
import { definePage } from './_page.js';
import { reactive } from '../vue.js';
import { api } from '../api/endpoints.js';
import { pick } from '../lib/pick.js';
import { app, label, toast } from '../stores/app.js';
import { col, chainTone } from './_cols.js';
import { docDetail, oaIdOf } from './_detail.js';
import { DOC_COLS } from './Index.js';
import { statusFacetKpis, processTypeChips, flowSideChips } from './_facets.js';
import { statusOfRow } from '../lib/steps.js';
import ReceiptApply from '../components/ReceiptApply.js';
import LoanApply from '../components/LoanApply.js';
import OaWaiver from '../components/OaWaiver.js';
import OperatorAApply from '../components/OperatorAApply.js';
import ReserveApply from '../components/ReserveApply.js';
import EntrustApply from '../components/EntrustApply.js';
import TransferDocBatch, { TRANSFER_TYPE_CHIPS } from '../components/TransferDocBatch.js';

const filtered = ctx => !!(ctx.query.reason || ctx.query.status);
const linkPeriod = ctx => (filtered(ctx) && ctx.query.period && ctx.query.period !== 'all' ? String(ctx.query.period) : null);

/* ── 2026-12-25：审批视图打印（凭证附件用）──
 * 用户口径（10:00 反馈）：点「打印」要直接弹出浏览器打印对话框确认，不再下载 PDF 文件；点下去立刻有反馈，连点不重复生成。
 * 流程：同步开弹窗 /print-view.html（立刻显示「正在生成打印视图」进度）→ 弹窗换取一次性票据地址并跳到浏览器 PDF 查看器
 *   → 本页检测弹窗就绪后调 w.print() 弹打印对话框；同一时刻只允许一张单据在生成（按钮置灰 + 全局互斥）。
 * 只对五类单据显示按钮（清单来自 /api/meta/labels#oaPrint.docTypes，读 config/rules/oa-print.json）。 */
const printing = reactive({});
const printWins = {};
const printableTypes = () => ((app.labels && app.labels.oaPrint && app.labels.oaPrint.docTypes) || []);
const anyPrinting = () => Object.keys(printing).some(k => printing[k]);
function clearPrinting(oaId) { delete printing[oaId]; delete printWins[oaId]; }

/** 弹窗跳到 PDF 查看器后轮询就绪（同源 http PDF 文档可读 href / readyState），再调 w.print() 弹打印对话框 */
function armPrintDialog(oaId) {
  const w = printWins[oaId];
  if (!w) { clearPrinting(oaId); return; }
  const origin = window.location.origin;
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    let ready = false;
    try {
      if (w.closed) { clearInterval(timer); clearPrinting(oaId); return; }
      const href = String(w.location.href || '');
      const rs = w.document && w.document.readyState;
      ready = href.indexOf(origin + '/print-file/') === 0 && rs === 'complete';
    } catch (e) { ready = false; }
    if (!ready && tries < 50) return;   // 最多等约 7.5 秒
    clearInterval(timer);
    setTimeout(() => {
      try {
        if (!w.closed) { w.focus(); w.print(); }
        toast('审批视图已就绪，请在打印对话框确认打印', 'ok');
      } catch (e) {
        toast('审批视图已打开，请在弹出的窗口里按 Ctrl+P 打印', 'warn');
      }
      clearPrinting(oaId);
    }, 350);
  }, 150);
}

function onPrintMessage(ev) {
  if (typeof window === 'undefined' || !ev || ev.origin !== window.location.origin || !ev.data) return;
  const d = ev.data;
  if (!d || d.type !== 'wb-print') return;
  const oaId = Number(d.oaId);
  // 2026-12-25：项目计息板块的计息表打印（kind=interest），与 OA 单据主键分开防撞号
  const key = d.kind === 'interest' ? 'interest:' + oaId : oaId;
  if (!oaId || !printing[key]) return;
  if (d.stage === 'error') {
    clearPrinting(key);
    toast(d.message || '生成打印视图失败', 'danger');
  } else if (d.stage === 'navigating') {
    armPrintDialog(key);
  }
}
if (typeof window !== 'undefined') window.addEventListener('message', onPrintMessage);

/** 已闭环 / 无需处理（status.json#states 中 group=done）：这些状态下详情里不该再有操作按钮 */
const isDone = r => statusOfRow(r, app.labels?.status).terminal;

/* ── 2026-12-08：行级按钮按状态显隐 ──
 * 用户口径：「交互按钮只显示当前状态需要用到的即可」。每一步只留该步的动作（+ 必要纠错），
 * 不再把 7 个动作一次铺开。when(row) 读的是列表行上的现算状态/金额。 */
const IS = (...codes) => r => !!r && codes.includes(r.status);
const needAmount = r => !!r && !isDone(r) && (r.amountCents == null);          // 金额取不到才要补录
const needTicket = r => !!r && r.status === 'waiting_invoice';                          // 待补票 → 上传发票
/* 2026-12-10（用户 10 期 26 / ID0078 实测）：票是分多次传的，且存在「单据先闭环、
 * 凭证却仍待上传发票」的情况（转账通知单 needs_invoice_auto=0 → not_applicable → 强制关单 closed）。
 * 只在 waiting_invoice 显示 = 单据侧没有入口、凭证侧又被「发票跟着单据走」拦掉，两头堵死。
 * 照 2.1 2026-11-24 的口径放宽：已推进状态与 closed 也允许补传（后端 /invoice-upload 本就不校验状态）。 */
const canUploadTicket = r => !!r && (r.status === 'waiting_invoice'
  || ['waiting_collection', 'waiting_deduction', 'waiting_voucher', 'waiting_ncc_entry',
    'waiting_writeback', 'exception', 'closed'].includes(r.status));
const needCollect = r => !!r && (r.status === 'waiting_collection' || r.status === 'waiting_deduction'); // 待采集/缺抵扣额 → 采集到易税
const needVoucher = r => !!r && r.status === 'waiting_voucher';                         // 待生成凭证 → 生成草稿
// 2026-12-08 用户第 1 条：草稿已生成（待录入 NCC）时，底部按钮换成「打开草稿」，
//   与上面 needVoucher 是互斥的两个状态，不会同时出现。
// 2026-12-28：限 OA 单据本身（计息明细行的草稿入口是详情 body 里的 draftOpen 区块，不挂这个行级动作）
const hasDraft = r => !!r && oaIdOf(r) != null && r.status === 'waiting_ncc_entry';
const isException = r => !!r && r.status === 'exception';                                // 异常 → 人工核实（多情形裁定）
const needClassify = r => !!r && r.status === 'new';                                     // 新抓取 → 判定需票 / 标记不适用
/* 2026-12-23：人工核实统一入口（把原「人工核实金额」与「定性差额」并成一个按钮）。
 * 可见性放宽：只要单据未终结、且存在未过校验/未决异常/票额差（含待补票、待回写、待生成等卡住的单）就给出口；
 * 面板里先看诊断再按诊断选裁定，不适用的选项置灰并说明原因。 */
const canVerify = r => !!r && !isDone(r) && (isException(r) || needTicket(r) || Number(r.exceptionCount || 0) > 0
  || ['waiting_collection', 'waiting_deduction', 'waiting_voucher', 'waiting_ncc_entry', 'waiting_writeback'].includes(r.status)
  || (Array.isArray(r.statusReasons) && r.statusReasons.length > 0));

/* ── 2026-12-09 税金板块：预缴税金（完税证明）──
 * 数据只来自 3.0 自己的 v3_tax_prepay（上传时解析完税证明 PDF 得到），与 OA 单据表无关，
 * 所以单独一个页签，不复用 DOC_COLS。
 * 状态三档不另造文案：映射到既有字典词条（待生成凭证 / 待录入 NCC / 已作废），
 * 遵守「状态文案不在前端写死」的约定（tests/frontend/static.test.js 守着）。 */
const TAX_STATUS_TO_LABEL = { recognized: ['status', 'waiting_voucher'], draft_generated: ['status', 'waiting_ncc_entry'], void: ['draftStatus', 'cancelled'] };
const taxStatusLabel = r => {
  const hit = TAX_STATUS_TO_LABEL[r && r.status];
  if (!hit) return (r && r.status) || '--';
  if (hit[0] === 'status') return label('status', hit[1]).label || (r && r.status);
  return (app.labels && app.labels.draftStatus && app.labels.draftStatus[hit[1]]) || (r && r.status);
};
const taxRowsOf = r => (r && Array.isArray(r.rows) ? r.rows : []);
/* 2026-12-25：税金页签按重点筛选——税种筛选片（服务端 facets.tax 分面计数，随范围/状态联动）；重点列保持 所属期/税种/实缴合计/入库日/状态/凭证草稿 */
const taxChips = d => {
  const f = (d && d.facets && d.facets.tax) || {};
  return Object.entries(f).filter(([, n]) => Number(n) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]) || String(a[0]).localeCompare(String(b[0])))
    .map(([t, n]) => ({ key: 'tax:' + t, label: t, count: Number(n), where: { 'f.tax': t } }));
};
/* 2026-12-09 所见即所得：本页签生成草稿后直接显示草稿号与草稿状态，
 *   用户不用跳「NCC 凭证」板块去猜哪张是刚生成的。 */
const draftColText = r => {
  if (!r || !r.draftId) return '未生成';
  const st = r.draftStatus || 'draft';
  // 状态词一律走字典（tests/frontend/static.test.js：状态文案不在前端写死）
  const word = (app.labels && app.labels.draftStatus && app.labels.draftStatus[st]) || st;
  return `${r.draftNo || ('#' + r.draftId)} · ${word}`;
};
const taxCols = [
  col.text('period', '所属期', ['period']),
  col.text('taxNames', '税种', ['taxNames'], { max: 28, format: v => (Array.isArray(v) ? v.join('、') : (v || '--')) }),
  col.money('totalCents', '实缴合计', ['totalCents']),
  col.date('payDate', '入库日期', ['payDate']),
  col.text('certNo', '完税证明号', ['certNo'], { max: 24 }),
  col.text('statusLabel', '状态', ['status'], { format: (v, r) => taxStatusLabel(r) }),
  col.text('draft', '凭证草稿', ['draftNo'], { format: (v, r) => draftColText(r), max: 30 }),
];

/* ── 2026-12-25 项目计息板块：项目借款计息表（XMJKJSB）──
 * 数据来自 v3_oa_interest_doc / v3_oa_interest_row（抓取口径见 config/rules/oa-interest.json），
 * 列表接口 /api/v3/list/oa-interest 已按当前账簿（book）只返回匹配该账簿的项目行：
 *   松岭显示松岭那一行、竹溪显示竹溪那一行。金额字段均为整数分，展示走 col.money。
 * 2026-12-28 用户口径（截图）：项目计息不再单独占一级页签，与单据的「筛选」片同一层级（筛选行里的「项目计息」片）；
 *   生成凭证按其他 OA 单据的方式：点行进详情抽屉，底部「生成凭证」按钮生成草稿（不再放筛选行右侧的批量按钮）；
 *   草稿口径参考松岭 2026-09 第48号凭证（摘要「N季度项目借款计息」，借 660399 财务费用\其他财务费用，
 *   贷 100501 内部往来\内行存款 + 客商辅助）。
 * 2026-12-28 用户口径（第二条）：删掉「凭证」列，改成像其他单据一样显示「进度 + 状态」（后端按 oa-interest.json#rowStatus
 *   把已匹配 NCC 凭证 / 草稿已写入 NCC / 有草稿 / 未生成 映射到状态字典；凭证号由用户自己关联，列表不再展示）。 */
const INTEREST_CHIP = 'pt:interest';
const interestActive = ctx => !!(ctx && ctx.query && ctx.query.chip === INTEREST_CHIP);
const interestPending = r => !!(r && r.rowId != null && !r.postedVoucher && !r.draftId);
const interestChipOf = count => ({ key: INTEREST_CHIP, label: '项目计息', count: Number(count) || 0, where: { 'f.processType': 'interest' } });
const interestYuan = c => (c == null ? '—' : (Number(c) / 100).toFixed(2));
// 进度/状态同其他 OA 单据：OA(计息表) → NCC(凭证) → 易税(形式发票) → 回写，四段都有效（2026-12-28 项目负责人：计息涉及发票，用形式发票）；
// 有 NCC 凭证（r.voucher，后端按 voucherQuery 凭证链给）时，易税/回写取凭证链实况、状态文案取凭证链 label；
// 没有 NCC 凭证时，NCC 段进行中、易税/回写未到，状态文案取状态字典（waiting_voucher / waiting_ncc_entry）。
const interestSteps = r => {
  const v = r && r.voucher;
  const tri = x => (x === true ? 'done' : (x === false ? 'todo' : 'skip'));
  const out = v
    ? [{ key: 'oa', state: 'done' }, { key: 'ncc', state: 'done' }, { key: 'yishui', state: tri(v.yishui) }, { key: 'writeback', state: tri(v.writeback) }]
    : [{ key: 'oa', state: 'done' }, { key: 'ncc', state: 'current' }, { key: 'yishui', state: 'todo' }, { key: 'writeback', state: 'todo' }];
  if (v) { const first = out.findIndex(s => s.state === 'todo'); if (first >= 0) out[first].state = 'current'; }
  return out;
};
const interestStatusText = r => (r && r.voucher ? (r.voucher.label || '') : label('status', r && r.status).label) || '';
const interestStatusTone = r => (r && r.voucher ? chainTone({ chain: r.voucher }) : (label('status', r && r.status).tone || 'muted'));
const interestCols = [
  col.date('date', '日期', ['date']),
  col.text('docNo', '编号', ['docNo'], { max: 20 }),
  col.text('projectName', '项目名称', ['projectName'], { max: 30 }),
  col.money('loanBalanceCents', '借款余额', ['loanBalanceCents']),
  col.text('rate', '借款利率', ['rate']),
  col.date('startDate', '起息日', ['startDate']),
  col.date('endDate', '截止日', ['endDate']),
  col.money('interestCents', '计息金额', ['interestCents']),
  col.text('remark', '备注', ['remark'], { max: 24 }),
  col.steps({ get: r => interestSteps(r) }),
  { ...col.state(), get: r => interestStatusText(r), toneOf: r => interestStatusTone(r) },
  { key: '_print', label: '打印视图', type: 'link', linkKey: 'oa.interestPrintView', linkLabel: '打印', variant: 'default',
    busyOf: r => !!printing['interest:' + r.docId], busyLabel: '生成中…',
    title: '打印审批视图（凭证附件用）', sort: false },
];
const interestDetail = {
  title: r => r.title || r.docNo || '项目计息',
  code: r => r.docNo || '',
  sections: r => [
    ...(r.draftId ? [{ type: 'draftOpen', draftId: r.draftId }] : []),
    {
      type: 'kv', title: '计息明细（当前账簿）',
      data: {
        日期: r.date || '—', 编号: r.docCode || r.docNo || '—', 项目名称: r.projectName || '—',
        借款余额: interestYuan(r.loanBalanceCents), 借款利率: r.rate || '—',
        起息日: r.startDate || '—', 截止日: r.endDate || '—', 计息金额: interestYuan(r.interestCents),
        备注: r.remark || '—', 发起人: r.applicant || '—', OA状态: r.oaStatus || '—',
        表单合计: interestYuan(r.totalCents), 状态: interestStatusText(r),
      },
    },
    { type: 'steps', title: '进度', steps: interestSteps(r) },
  ],
};

/* ── 2026-12-25 按流程类型差异化（用户裁决）──
 * 每种单据重点不同：非账务类流程（合同评审/经办人甲/其他，清单来自后端 labels.oaLayout.documentTypes，
 * 口径在 config/rules/oa-flow-layout.json）不走进账/凭证，选中这类流程时列表切换为「业务信息列」
 * （合同编号/合同名称/合同类型/对方单位/金额/申请人/日期，清单来自 labels.oaLayout.documentColumns）；
 * 详情里也不再显示凭证草稿/处理进度/挂票（见 _detail.js + DocInfo）。
 * 2026-12-28 形态 C（项目负责人拍板）：账务类流程选中某流程片时，改用该流程自己的业务列
 *   （labels.oaLayout.listColumns；值取接口行 listFields，后端按 domain/rules/oaListFields.js 清洗）：
 *   前置列 日期 + 单号 [+ 发起人]（口径 labels.oaLayout.listIdentity，来自 oa-flow-layout.json#listIdentity；
 *   去副行改单行，与项目计息同款；报销人=发起人不显示发起人，开票/收工程款也不显示） + 业务列 + 金额 + 进度 + 状态 + [操作/打印]。
 *   「全部」混合视图：单据列 = 流程类型 · 关键字段摘要（行 listSummary，原标题只进详情抽屉），同样去副行（日期 / 单号 / 发起人 / 单据）。 */
const docTypesOf = () => ((app.labels && app.labels.oaLayout && app.labels.oaLayout.documentTypes) || []);
const listColsDef = () => ((app.labels && app.labels.oaLayout && app.labels.oaLayout.listColumns) || {});
const listIdentityDef = () => ((app.labels && app.labels.oaLayout && app.labels.oaLayout.listIdentity) || {});
const chipTypeOf = ctx => {
  const chip = ctx && ctx.query && ctx.query.chip;
  return (chip && chip.indexOf('pt:') === 0) ? chip.slice(3) : null;
};
const docViewColumns = () => {
  const cols = (app.labels && app.labels.oaLayout && app.labels.oaLayout.documentColumns) || [];
  return [
    { ...col.title('title', '单据', ['title'], ['docNo', 'doc_no']), get: r => (r && (r.cleanTitle || r.title)) || '' },
    ...cols.map(c => (c.type === 'money' ? col.money(c.key, c.label, [c.key], { cls: 'wb-col-amt' })
      : c.type === 'date' ? col.date(c.key, c.label, [c.key])
        : col.text(c.key, c.label, [c.key], { max: 36 }))),
  ];
};
/* 2026-12-28 去副行（单行显示）的前置列：日期 / 单号 / 发起人。
 *   日期取单据时间（与列表默认排序、详情页 meta 一致：completedAt 优先，缺则 businessDate）；
 *   顺序与是否带发起人由 oa-flow-layout.json#listIdentity 决定。 */
const identityColDefs = () => ({
  dateCol: { key: 'date', label: '日期', type: 'date', len: 10, cls: 'wb-col-date',
    get: r => pick(r, 'completedAt', 'completed_at', 'businessDate', 'business_date'),
    fields: ['completedAt', 'completed_at', 'businessDate', 'business_date'] },
  docNoCol: col.text('docNo', '单号', ['docNo', 'doc_no'], { max: 28, cls: 'wb-col-docno' }),
  applicantCol: col.text('applicant', '发起人', ['applicant'], { max: 12, cls: 'wb-col-person' }),
});
/* 形态 C：该流程自己的业务列（列清单来自 oa-flow-layout.json#listColumns，值取 row.listFields） */
const typeListColumns = pt => {
  const defs = listColsDef()[pt];
  if (!defs || !defs.length) return null;
  const li = listIdentityDef();
  const { dateCol, docNoCol, applicantCol } = identityColDefs();
  const lead = li.dateFirst === false ? [docNoCol, dateCol] : [dateCol, docNoCol];
  if ((li.applicantTypes || []).includes(pt)) lead.push(applicantCol);
  const cols = [
    ...lead,
    ...defs.map(c => ({
      key: 'lf_' + c.key, label: c.label, type: c.type === 'money' ? 'money' : 'text',
      cls: c.type === 'money' ? 'wb-col-amt' : null,
      get: r => (r && r.listFields ? r.listFields[c.key] : null),
      fields: ['listFields.' + c.key], max: c.max || 24,
    })),
    col.money('amountCents', '金额', ['amountCents', 'amount_cents'], { cls: 'wb-col-amt' }),
    { ...col.steps(), cls: 'wb-col-steps' },
    { ...col.badge('status', '状态', 'status', ['status', 'processing_status'], { labelOf: r => r.statusLabel || null }), cls: 'wb-col-status' },
  ];
  if (printableTypes().includes(pt)) cols.push(printCol);
  return cols;
};
/* 2026-12-25 用户口径：打印视图列只对可打印类型有意义；筛选为报销流程/分包结算这类不可打印流程时整列不显示
 *   （原来列头一直在、每行空白）。「全部」是混合列表，保留该列，行内仍按 when 只给可打印类型按钮。 */
const showPrintCol = ctx => {
  const chip = ctx && ctx.query && ctx.query.chip;
  if (!chip || chip.indexOf('pt:') !== 0) return true;
  return printableTypes().includes(chip.slice(3));
};
const printCol = { key: '_print', label: '操作', type: 'link', linkKey: 'oa.printView', linkLabel: '打印', variant: 'default', cls: 'wb-col-act', dash: true,
  busyOf: r => { const id = oaIdOf(r); return id != null && !!printing[id]; }, busyLabel: '生成中…',
  title: '打印审批视图（凭证附件用）', sort: false,
  when: r => printableTypes().includes(r && r.processType) };
/* 全部视图（混合类型）：去副行单行——日期 / 单号 / 发起人 / 单据摘要（listSummary，接口没带时退回原标题）+ 金额/进度/状态/[打印] */
const allDocsColumns = ctx => {
  const { dateCol, docNoCol, applicantCol } = identityColDefs();
  const li = listIdentityDef();
  const lead = li.dateFirst === false ? [docNoCol, dateCol, applicantCol] : [dateCol, docNoCol, applicantCol];
  const titleCol = { ...col.title('title', '单据', ['listSummary', 'title'], null, { max: 80 }), get: r => (r && (r.listSummary || r.cleanTitle || pick(r, 'title'))) || '', fields: ['listSummary', 'title'], cls: 'wb-col-doc' };
  const cols = [...lead, titleCol, ...DOC_COLS.slice(1)];
  if (showPrintCol(ctx)) cols.push(printCol);
  return cols.filter(Boolean);
};

export default definePage({
  name: 'oa',
  title: 'OA 流程',
  // 11-26 13:38：本模块不再有期间选择器，数据不按期间过滤（按状态 / 流程类型 / 仅看阻断等原有筛选显示）；
  //   从月结清单「卡住 N」跳来时，链接里的期间只作为这次跳转的筛选条件（与清单条数一致），清掉筛选即回到全部
  // 2026-12-08：默认视图改为「未闭环」，切「全部」才带已闭环/无需处理的单（原来是默认全部）
  // 2026-12-15 层级修正：范围（未闭环/全部）从页面根挪到「单据」页签自己身上——
  //   模块(OA 流程) → 一级页签(单据 / 税金) → 二级范围(单据：未闭环|全部，税金：待生成|全部)
  //   → KPI 条(当前范围的汇总，数字随范围变) → 筛选片(流程类型 / 仅看阻断)。原来根级范围只对单据生效、税金另写一套，层级不清。
  tabs: [{
    key: 'docs', label: '单据', paged: true,
    // 2026-12-22：范围三档，未记账放最前做默认；未记账=未写入凭证，未闭环=已写入凭证但未提交易税/回写/验收
    // 2026-12-29：项目计息与范围联动（用户反馈：已经记账仍显示在未记账下）——范围开关对计息明细同样生效，
    //   不再因选中「项目计息」片而隐藏；后端 /api/v3/list/oa-interest 按同一套三档 viewFilter 过滤。
    view: { key: 'view', label: '范围', opts: [{ v: 'unposted', label: '未记账' }, { v: 'open', label: '未闭环' }, { v: 'all', label: '全部' }] },
    // 2026-12-28：选「项目计息」筛选片 → 列表走 /api/v3/list/oa-interest（当前账簿的计息明细行）；
    //   同时并行取一次 oa-docs 的分面（筛选片计数 / 流程类型片继续显示，便于在计息与单据之间切换）
    load: (ctx, pg) => {
      if (interestActive(ctx)) {
        const p2 = { ...(pg || {}) };
        if (p2['f.processType'] === 'interest') delete p2['f.processType'];
        return Promise.all([
          api.v3.list('oa-interest', ctx, pg),
          api.v3.list('oa-docs', ctx, p2).catch(() => null),
        ]).then(([it, docs]) => ({
          ...it,
          facets: (docs && docs.facets) || {},
          extra: { ...((it && it.extra) || {}), interestCount: Number((it && it.total) || 0) },
        }));
      }
      return (filtered(ctx)
        ? api.v3.list('oa-items', { ...ctx, book: ctx.query.book || ctx.book, period: linkPeriod(ctx) }, { reason: ctx.query.reason || null, status: ctx.query.status || null, open: ctx.query.open || null, ...pg }).then(v => ({ ...v, filtered: true, linkPeriod: linkPeriod(ctx) }))
        : api.v3.list('oa-docs', ctx, pg));
    },
    lead: (d, _rows, ctx) => (interestActive(ctx)
      ? (() => {
        // 2026-12-29：计息明细主导数字随范围变（与单据页签同一套三档文案口径）
        const view = (ctx && ctx.query && ctx.query.view) || 'unposted';
        const text = view === 'all'
          ? { label: '条计息明细（全部）' }
          : view === 'open'
            ? { label: '条计息明细未闭环（已写凭证）' }
            : { label: '条计息明细未记账（未写凭证）' };
        return { ...text, value: Number(d.total) || 0, tone: Number(d.total) ? 'warn' : 'ok' };
      })()
      : (d.filtered
        ? { label: '条按筛选条件卡住', value: d.total || 0, tone: d.total ? 'danger' : 'ok', hint: ((d.extra && d.extra.meta) || []).map(m => m.label).join('、') }
        : (() => {
          // 2026-12-15：主导数字 = 当前范围总数，与右侧状态卡合计严格相等（原来用 pendingOf，漏异常、且「全部」时只是待处理数）
          const view = (ctx && ctx.query && ctx.query.view) || 'unposted';
          const text = view === 'all'
            ? { label: '单（全部，含已闭环/无需处理）' }
            : view === 'open'
              ? { label: '单未闭环（已写凭证）' }
              : { label: '单未记账（未写凭证）' };
          return { ...text, value: d.total || 0, tone: d.total ? 'warn' : 'ok' };
        })())),
    kpis: (d, _rows, ctx) => (interestActive(ctx) || d.filtered ? [] : statusFacetKpis(d)),
    note: (d, ctx) => (interestActive(ctx)
      ? '按当前账簿只显示对应项目行；凭证口径参考松岭 2026-09 第48号凭证'
      : (d.filtered && d.linkPeriod ? `按期间 ${d.linkPeriod} 筛选` : '')),
    // 2026-12-28：流程类型筛选片 + 同层级的「项目计息」片（计数来自 oa-docs extra.interestCount / 当前计息列表 total）
    chips: (d, _rows, ctx) => {
      const base = processTypeChips(d);
      const ic = interestChipOf(interestActive(ctx) ? Number(d && d.total) : pick(d, 'extra.interestCount'));
      return [...base, ic];
    },
    // 2026-12-08：第二维——内部资金转账按「我发起的 / 我接收的」分类。
    //   用户 2026-12-08 反馈：这两个片原来在任何筛选下都显示（含「全部」），跟当前视图无关，
    //   容易误点成隐形筛选 → 只在第一维选中「内部资金转账」时才出现。
    chips2: (d, _rows, ctx) => ((ctx && ctx.query && ctx.query.chip === 'pt:transfer') ? flowSideChips(d) : []),
    columns: ctx => {
      if (interestActive(ctx)) return interestCols;
      const pt = chipTypeOf(ctx);
      if (pt && docTypesOf().includes(pt)) return docViewColumns();   // 非账务类：现有业务信息列
      const tc = pt ? typeListColumns(pt) : null;
      if (tc) return tc;                                              // 账务类：形态 C 各流程业务列
      return allDocsColumns(ctx);                                     // 全部：单据列换关键字段摘要
    },
    rowKey: r => (r && r.key != null ? String(r.key) : String(oaIdOf(r) ?? pick(r, 'objectType') + ':' + pick(r, 'objectId'))),
    // 2026-12-15：勾选后顶部显示「已选 N 条，单据合计 X 元」（与凭证页同口径，无金额单据单独报条数）
    // 2026-12-28：计息明细行按计息金额合计
    sumOf: r => pick(r, 'interestCents', 'amountCents', 'amount_cents'),
    sumLabel: ctx => (interestActive(ctx) ? '计息合计' : '单据合计金额'),
    detail: ctx => (interestActive(ctx) ? interestDetail : docDetail),
    // 2026-12-03 第 6 批：异常处置出口（人工核实金额 / 票额差额定性），写本地决策+审计
    // 2026-12-07 P2：补「生成凭证草稿」——2.1 的 OA 页勾选单据即可生成，3.0 之前只能去「凭证→待生成」
    // 2026-12-08：全部行级按钮加 when（按状态只留该步动作，用户反馈「按钮太多找不到」）
    // 2026-12-28：writes 改为按当前筛选片返回 —— 选「项目计息」时列表是计息明细行（不是 OA 单据），
    //   只在详情抽屉底部给「生成凭证」（和其他 OA 单据一样点进详情生成；不挂筛选行顶部按钮、不勾选批量、不挂 OA 单据的处置按钮）。
    writes: ctx => (interestActive(ctx)
      ? [{ key: 'oa.interestVoucher', scope: 'row', primary: true, when: interestPending }]
      : [
        // 待补票 → 直接传票（PDF → 易税 OCR → 建票 → 挂本单据 → 重算状态），仅范围内单据可用
        // 2026-12-10：放宽到 canUploadTicket（已推进/已闭环也能补传，见上方注释）
        { key: 'invoices.uploadOaTicket', scope: 'row', primary: true, when: canUploadTicket },
        // 待采集易税 / 缺抵扣额 → 采集到项目（易税算抵扣额）
        { key: 'oa.yishuiAction', scope: 'row', primary: true, when: needCollect },
        // 待生成凭证 → 生成凭证草稿（2026-12-08：这一步原来只能在「NCC 凭证 → 待生成」里点）
        { key: 'vouchers.generate', scope: 'row', primary: true, when: needVoucher },
        // 2026-12-23：人工核实统一入口（原「人工核实金额」「定性差额」并入同一面板：诊断 + 多情形裁定 + 影响预览 + 撤销）
        { key: 'oa.manualDecide', scope: 'row', when: canVerify },
        // 新抓取 → 人工判定需票（「无需发票（本就不该有票）」只在这一步有意义）
        { key: 'oa.needInvoice', scope: 'row', when: needClassify },
        { key: 'oa.markNotApplicable', scope: 'row', when: needClassify },
        // 2026-12-14：人工结单（无需处理）——终极兜底出口，任何没走完的单都能用；
        //   只写决策+审计，不动金额/发票/凭证，误点可撤销。
        { key: 'oa.noAction', scope: 'row', when: r => !!r && !isDone(r) },
        // 金额取不到（阻断金额口径）才需要补录，任何未闭环状态都可能遇到
        { key: 'oa.setAmount', scope: 'row', when: needAmount },
        // 批量：勾选多张待生成凭证的单一次性生成草稿
        { key: 'vouchers.generate', scope: 'batch', label: '生成凭证草稿' },
        { key: 'oa.markNotApplicable', scope: 'batch' },
        // 2026-12-08：手动补跑「表单内发票抓取」（同步末尾已全自动跑一次；这里用于刚补传了票不想等下一轮）
        { key: 'oa.grabTickets', scope: 'page' },
      ]),
    // 2026-12-08：草稿生成后，同一位置给「打开草稿」——弹窗显示草稿全貌，不跳 NCC 凭证模块。
    //   草稿区块本身在详情最上方也有按钮，这里只是让底部动作区跟着状态换，不用来回找。
    // 2026-12-25：行内「打印」链接（DataTable link 列 → wb:cell-link → _page.js#onCellLink）。不是写动作：
    //   同步开打印弹窗（立刻有进度反馈）→ 弹窗生成并打开审批视图 PDF → 本页调起打印对话框确认打印。
    cellLinks: {
      'oa.printView': {
        run: row => {
          const oaId = oaIdOf(row);
          if (oaId == null) return { text: '这一行没有单据主键，无法打印审批视图', kind: 'warn' };
          if (printing[oaId]) return { text: '正在生成打印视图，请稍候…', kind: 'info' };
          if (anyPrinting()) return { text: '有另一张单据正在生成打印视图，请稍候…', kind: 'warn' };
          const docNo = pick(row, 'docNo', 'doc_no') || '';
          const url = `/print-view.html?id=${encodeURIComponent(oaId)}&no=${encodeURIComponent(docNo)}`;
          let w = null;
          try { w = window.open(url, 'wb_print_' + oaId, 'width=1100,height=760'); } catch (e) { w = null; }
          if (!w) return { text: '浏览器拦截了打印窗口，请允许本站弹出窗口后重试', kind: 'warn' };
          printWins[oaId] = w;
          printing[oaId] = true;
          // 用户提前关掉弹窗时兜底清理进行中状态
          const watch = setInterval(() => { if (w.closed || !printing[oaId]) { clearInterval(watch); if (w.closed) clearPrinting(oaId); } }, 800);
          return { text: '正在生成打印视图，请稍候…', kind: 'info' };
        },
      },
      // 2026-12-28：计息明细行「打印」链接（原独立「项目计息」页签的 cellLink，随筛选片并入单据页签）
      'oa.interestPrintView': {
        run: row => {
          const docId = Number(row.docId);
          if (!docId) return { text: '这一行没有计息表主键，无法打印审批视图', kind: 'warn' };
          const key = 'interest:' + docId;
          if (printing[key]) return { text: '正在生成打印视图，请稍候…', kind: 'info' };
          if (anyPrinting()) return { text: '有另一张单据正在生成打印视图，请稍候…', kind: 'warn' };
          const docNo = pick(row, 'docNo', 'doc_no') || '';
          const url = `/print-view.html?id=${encodeURIComponent(docId)}&kind=interest&no=${encodeURIComponent(docNo)}`;
          let w = null;
          try { w = window.open(url, 'wb_print_i_' + docId, 'width=1100,height=760'); } catch (e) { w = null; }
          if (!w) return { text: '浏览器拦截了打印窗口，请允许本站弹出窗口后重试', kind: 'warn' };
          printWins[key] = w;
          printing[key] = true;
          const watch = setInterval(() => { if (w.closed || !printing[key]) { clearInterval(watch); if (w.closed) clearPrinting(key); } }, 800);
          return { text: '正在生成打印视图，请稍候…', kind: 'info' };
        },
      },
    },
    rowActions: [
      {
        key: 'openDraft', label: '打开草稿', when: hasDraft,
        run: r => {
          const oaId = oaIdOf(r);
          if (oaId == null) return;
          // 事件交给详情里的 VoucherDrafts（弹窗状态在组件内，页面层拿不到）
          try { window.dispatchEvent(new CustomEvent('wb:open-draft', { detail: { oaId } })); } catch (e) { /* ignore */ }
        },
      },
    ],
  },
  /* ── 2026-12-09 新增页签：税金（预缴完税证明）──
   * 用户口径：「OA 流程里加一个新板块，税金，上传预缴税金的完税证明 → OCR 读数据 → 点生成凭证草稿」。
   * 解析在服务端做（零依赖 PDF 文本提取，非 OCR；电子税务局导出的是文本型 PDF），
   * 这边只负责选文件/看解析结果/生成草稿。写 NCC 仍回「NCC 凭证」页。 */
  {
    key: 'tax', label: '税金', paged: true,
    // 2026-12-09：本页签有独立「范围」——根上的「未闭环/全部」是 OA 单据口径，套在完税证明上无意义
    view: { key: 'view', label: '范围', opts: [{ v: 'open', label: '待生成' }, { v: 'all', label: '全部' }] },
    load: (ctx, pg) => api.v3.list('tax-prepay', ctx, pg),
    // 2026-12-15：主导数字跟范围走（待生成 = 只算 recognized；全部 = 当前范围内份数），不再固定显示「待生成 N」
    lead: (d, _rows, ctx) => {
      const all = !!(ctx && ctx.query && ctx.query.view === 'all');
      const n = all ? (Number(d.total) || 0) : (Number(pick(d, 'facets.status.recognized')) || 0);
      return { label: all ? '份完税证明（全部）' : '份完税证明待生成凭证', value: n, tone: !all && n ? 'warn' : 'ok' };
    },
    chips: d => taxChips(d),
    columns: taxCols,
    rowKey: 'id',
    // 2026-12-15：税金页签同样显示勾选合计（实缴合计 totalCents）
    sumOf: r => pick(r, 'totalCents', 'total_cents'),
    sumLabel: '实缴合计',
    detail: {
      title: r => [r.period || '—', (r.taxNames || []).join('、')].join('　'),
      code: r => r.certNo || `#${r.id}`,
      sections: r => [
        // 2026-12-09 所见即所得：已生成草稿的，抽屉第一块就是「打开草稿」——核对分录/改科目/写入 NCC 全在弹窗里，
        //   不必再跳「NCC 凭证 → 凭证草稿」去找哪张是刚生成的。
        ...(r.draftId ? [{ type: 'draftOpen', draftId: r.draftId }] : []),
        {
          type: 'kv', title: '完税证明', data: {
            所属期: r.period || '—', 所属期起止: [r.periodFrom, r.periodTo].filter(Boolean).join(' 至 ') || '—',
            入库日期: r.payDate || '—', 填发日期: r.issueDate || '—',
            完税证明编号: r.certNo || '—', 原始凭证号: r.voucherNo || '—',
            纳税人: r.taxpayerName || '—', 税务机关: r.taxAuthority || '—',
            实缴合计: (Number(r.totalCents || 0) / 100).toFixed(2), 备注: r.remark || '—',
            状态: taxStatusLabel(r), 凭证草稿: draftColText(r),
            文件: r.filePath || '—',
          },
        },
        {
          type: 'table', title: '税种明细', rows: taxRowsOf(r),
          columns: [
            col.text('_no', '序号', null, { format: (v, x) => String(taxRowsOf(r).indexOf(x) + 1) }),
            col.text('taxName', '税种', ['taxName']), col.text('itemName', '品目', ['itemName']),
            col.text('periodFrom', '所属期起', ['periodFrom']), col.text('periodTo', '所属期止', ['periodTo']),
            col.date('payDate', '入库日期', ['payDate']), col.money('amountCents', '实缴金额', ['amountCents']),
            col.text('subject', '科目', ['subjectCode', 'subjectName'], { format: (v, x) => [x.subjectCode, x.subjectName].filter(Boolean).join(' ') || '未映射' }),
          ],
        },
      ],
    },
    writes: [
      // 页面级：选 PDF 上传（多文件逐个串行，只登记不生成）
      { key: 'tax.prepayUpload', scope: 'page', label: '上传完税证明' },
      // 2026-12-09：解析出的税种没配科目 / 金额读错时人工修正（只 recognized 可改）
      { key: 'tax.prepayRows', scope: 'row', when: r => !!r && r.status === 'recognized' },
      // 行级/批量：生成一张预缴凭证草稿（勾多份 = 合并一张，要求同账簿同期同日）
      { key: 'tax.prepayGenerate', scope: 'row', primary: true, when: r => !!r && r.status === 'recognized' },
      { key: 'tax.prepayGenerate', scope: 'batch', label: '生成预缴凭证（勾选合并）' },
      { key: 'tax.prepayVoid', scope: 'row', when: r => !!r && r.status !== 'void' },
    ],
  },
  /* ── 2026-12-18 新增页签：收款（发起公司内部资金转帐审批表，只暂存 OA 草稿箱）──
   * 用户口径：放在「单据」「税金」后边；按当前项目（顶栏账簿）填写收款金额，
   * 转出金额 = 收款金额 − 其他，其他 = 收款金额 × 比例（默认 1.5%，可改并记住上次），
   * 备注 = XX项目工程款；交互全部在 ReceiptApply.js（tab.component），
   * 默认表单值（账号/开户行/申请单位/日期/比例）由 load 取后端 context（读本地最新同类单 + 规则配置）。 */
  {
    key: 'receipt', label: '收款',
    load: ctx => api.receipt.context((ctx && ctx.book) || null),
    component: ReceiptApply,
  },
  /* ── 2026-12-23 新增页签：借款（发起借款凭单（易税），只暂存 OA 草稿箱，税金备用金借款用）──
   * 用户口径：放在「收款」后边；按当前项目（顶栏账簿）只填借款金额，
   * 机关/项目、借款用途（备用金借款）、公司名称/所属部门/财务组织、收款人/实际收款人全部自动带出；
   * 交互全部在 LoanApply.js（tab.component），默认表单值由 load 取后端 context（规则配置）。 */
  {
    key: 'loan', label: '借款',
    load: ctx => api.loan.context((ctx && ctx.book) || null),
    component: LoanApply,
  },
  /* ── 2026-12-31 新增页签：豁免（未完结的 OA 流程按单号抓进工作台）──
   * 用户拍板：第 5 个页签（单据 / 税金 / 收款 / 借款 / 豁免）。填 OA 单据编号 → 后端抓 OA 详情写入工作台，
   * 像正常完结单据一样显示与处理（不剔除任何统计口径）。交互全部在 OaWaiver.js（tab.component）。 */
  {
    key: 'waiver', label: '豁免',
    load: ctx => api.waiver.list((ctx && ctx.book) || null),
    component: OaWaiver,
  },
  /* ── 2026-12-31 新增页签：经办人甲（勾选经办人甲零星报销单 → 发票明细 ×1.5 倒推单价 → 发起开票申请表，只暂存 OA 草稿箱）──
   * 用户口径：经办人甲不再放流程类型筛选片，改为第 6 个页签（单据 / 税金 / 收款 / 借款 / 豁免 / 经办人甲）；
   * 勾选单据按单据表单里的发票文件解析明细，多张合并为一张开票申请表。交互在 OperatorAApply.js（tab.component）。 */
  {
    key: 'operator_a', label: '经办人甲',
    load: ctx => api.operator_a.context((ctx && ctx.book) || null),
    component: OperatorAApply,
  },
  /* ── 2026-12-31 晚新增页签：备用金补足（经办人甲同构：勾选待补凭证 → 预览 → 发起备用金补足表，只暂存 OA 草稿箱）──
   * 用户拍板：备用金补足从左侧「项目资金」迁入 OA 流程，成为第 7 个页签（单据/税金/收款/借款/豁免/经办人甲/备用金补足）；
   * 旧「备用金补足」页（候选/批次/历史已补）下线。交互在 ReserveApply.js（tab.component）。 */
  {
    key: 'reserve', label: '备用金补足',
    load: ctx => api.oaReserve.context((ctx && ctx.book) || null),
    component: ReserveApply,
  },
  /* ── 2026-12-31 晚新增页签：资金计划（原左侧「项目资金 · 资金计划」迁入 OA 流程，成为第 8 个页签）──
   * 用户拍板：资金计划、备用金补足全部迁到 OA 流程模块，与经办人甲同级；左侧「项目资金」分组撤掉。
   * 交互仍在 EntrustApply.js（tab.component，同经办人甲/备用金补足同构）：按当前项目列计划单/调整单，
   * 展开明细勾选发起 NC-普通委托付款申请 OA 草稿（只暂存不提交）；刷新资金计划 / 刷新历史付款按钮保留。 */
  {
    key: 'entrust', label: '资金计划',
    load: () => Promise.resolve({}),
    component: EntrustApply,
  },
  /* ── 2027-01-02 新增页签：工资社保（原独立「工资社保」页迁入 OA 流程，与资金计划同级）──
   * 原页的「工资社保」主视图 → 本页签；「待处理单据」→ 紧随其后的页签。
   * 参与「未记账 / 未闭环 / 全部」范围筛选，口径与「单据」页签一致：
   *   未记账 = 凭证尚未写入 NCC（未生成 / 仅草稿）；未闭环 = 凭证已写入 NCC 但 OA 流程尚未发起；全部 = 全部行。
   * 交互仍在 TransferDocBatch.js（tab.component）：单据展开看明细，行内「发起OA流程」「生成凭证」。 */
  {
    key: 'transfer', label: '工资社保',
    view: { key: 'view', label: '范围', opts: [{ v: 'unposted', label: '未记账' }, { v: 'open', label: '未闭环' }, { v: 'all', label: '全部' }] },
    load: ctx => api.transfer.docs({ view: (ctx && ctx.query && ctx.query.view) || 'unposted' }),
    note: (_d, ctx) => {
      const v = (ctx && ctx.query && ctx.query.view) || 'unposted';
      return v === 'open' ? '未闭环：凭证已写入 NCC，但 OA 流程尚未发起'
        : (v === 'all' ? '全部：不按范围过滤' : '未记账：凭证尚未写入 NCC（未生成或仅草稿）');
    },
    // 2027-01-02：筛选片格式同「单据」页签流程类型片——工资 / 社保 / 车辆 / 携程对公，计数 = 当前范围内该类单据张数
    chips: d => TRANSFER_TYPE_CHIPS.map(c => {
      const types = new Set(c.types);
      let n = 0;
      for (const doc of ((d && d.docs) || [])) {
        if (!types.has(doc.type)) continue;
        if ((doc.rows || []).some(r => r.kind === 'book' && !r.scopeOut)) n++;
      }
      return { key: c.key, label: c.label, count: n };
    }),
    // 2027-01-02：恢复「抓取我的沟通」页面按钮（原待处理单据页签上的写动作随页签删除后丢入口）；
    // 抓完增量沟通/附件后，点页面右上「刷新」重载本页数据。
    writes: [{ key: 'transfer.comm', scope: 'page' }],
    component: TransferDocBatch,
  },
  /* 2026-12-28：原独立页签「项目计息」已并入「单据」页签筛选行的「项目计息」片
   * （用户口径：项目计息与筛选为一个层级），列表/详情/打印链接/生成凭证见 docs 页签的 interestActive 分支。 */
  ],
});
