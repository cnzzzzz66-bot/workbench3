// NCC 凭证：凭证（4 段进度 + 分录预览，借贷差额 ≠ 0 即阻断）、待生成、凭证草稿、绑定
//   P4 修订：本模块不翻页——凭证全部显示（/api/vouchers?pageSize=0，取消 200 条上限），表格分批渲染保证性能，表头显示总条数
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { findArray, pick } from '../lib/pick.js';
import { stepsOfRow } from '../lib/steps.js';
import { col, chainHint, chainLabel, roleLine, stepsText, nextStepText } from './_cols.js';
import { docDetail } from './_detail.js';
import { app, label } from '../stores/app.js';
import { codeText } from '../lib/labels.js';
import { yuan } from '../lib/format.js';
import { numberGaps, gapSummary } from '../lib/gap.js';
import SeqLedger from '../components/SeqLedger.js';
import DraftImprovePanel from '../components/DraftImprovePanel.js';

const vno = r => `${codeText(app.labels, pick(r, 'book')) || pick(r, 'book') || ''} ${pick(r, 'fiscal_year', 'fiscalYear') || ''}-${pick(r, 'period') || ''} 第 ${pick(r, 'voucher_no', 'voucherNo') || '?'} 号`;
const done = r => r.verdict ? r.verdict === 'done' : stepsOfRow(r, (app.labels && app.labels.status) || {}).every(s => s.state === 'done' || s.state === 'skip');
const diffOf = r => { const d = pick(r, 'total_debit_cents', 'totalDebitCents', 'debitCents'); const c = pick(r, 'total_credit_cents', 'totalCreditCents', 'creditCents'); return d == null || c == null ? null : Number(d) - Number(c); };

/* ── 凭证号断号（2026-12-14 用户第 2 条：接在「借贷不平」后面） ──
 * 口径与文案都在 lib/gap.js（纯函数，已单测）：按 账簿+年度+期间 分组，从 1 号起算找缺号。
 * 这里只负责把列表行喂进去 —— 不新增接口，列表本来就全量加载（pageSize=0）。
 */
const gapKeyOf = r => `${pick(r, 'book') || ''}|${pick(r, 'fiscal_year', 'fiscalYear') ?? ''}|${Number(pick(r, 'period'))}`;
const gapsOf = rows => numberGaps((rows || []).map(r => ({
  book: pick(r, 'book'), fiscalYear: pick(r, 'fiscal_year', 'fiscalYear'), period: pick(r, 'period'),
  voucherNo: pick(r, 'voucher_no', 'voucherNo'), vanished: !!pick(r, 'vanished_at'),
})));

/* ── 详情页（2026-12-09，用户第 3 条：把 2.1 的直观搬进 3.0 的声明式架构） ──
 * 只加 sections 声明，不新增组件、不动后端：DetailBody 已支持 kv / text / steps / table。
 * 字段全部来自 GET /api/vouchers/:id（docs / invoices / history / role / chain 早就返回，此前没渲染）。
 */
const chOf = r => (r && r.chain) || {};
const blockOf = r => chOf(r).block || null;

/* 易税 operate_status 的人话只认后端字典（/api/meta/labels#yishui，源 config/rules/yishui-status.json）。
 * 前端不写死文案：这里只决定取不到字典时显示什么兜底符。 */
const ysStageOf = i => {
  const code = String((i && i.ysStatus) || '');
  if (!code) return (app.labels && app.labels.defaults && app.labels.defaults.yishuiNotInPool) || '--';
  const l = label('yishui', code);
  return (l && l.label) || code;
};
// 验收态（15/20/25）绿、10 待验收黄、其余灰 —— 只做视觉分档，不落文案
const ysToneOf = i => {
  const code = String((i && i.ysStatus) || '');
  if (!code) return 'muted';
  if ((app.labels && app.labels.yishuiCertified || []).includes(code)) return 'ok';
  if (code === '15') return 'ok';
  if (code === '10') return 'warn';
  return 'muted';
};

// 自定义 kv 键必须过 names 映射：KeyValue 查不到字典项会统一显示成「其他字段」
const KV_NAMES = { '科目口径': '科目口径', '环节状态': '环节状态', '金额': '金额', '凭证状态': '凭证状态', '无流程声明': '无流程声明', '人工核实': '人工核实' };

// 760px 抽屉里只有 ~700px 给表：挂账单据 4 列、关联发票 6 列。
// 单据金额 = 本次占用 + 该单剩余，可反算，不再单独占一列；类型写上单据号副行；费用类型在 3.0 只有易税现值、
// 没有「按科目应为」的可比值（2.1 的 costMatch 后端没移植），放进来只会多一列 "--"，故不列。
const DOC_COLS = [
  col.title('doc_no', '单据号', ['doc_no', 'docNo'], ['process_type']),
  col.title('title', '主题', ['title'], ['applicant']),
  col.money('alloc_cents', '本次占用', ['alloc_cents', 'allocation_cents']),
  col.money('docRemainCents', '该单剩余', ['docRemainCents']),
  // 2026-12-09（用户第 3 条）：行内解绑，与 2.1 一致 —— 不用先到底栏下拉里再挑一遍
  { key: '_act', label: '', type: 'link', linkKey: 'v.unlinkOa', linkLabel: '解绑' },
];
const INV_COLS = [
  col.text('invoice_no', '票号', ['invoice_no'], { max: 22 }),
  col.text('seller_name', '销方', ['seller_name'], { max: 12 }),
  col.money('total_cents', '价税合计', ['total_cents']),
  col.money('deductible_cents', '可抵扣', ['deductible_cents']),
  // 2026-12-10（用户第 2 问：验收状态在哪看）：原来只写「已提交/待提交」，把「10 已提交待验收」
  //   和「15 已验收」混成一个绿点 —— 凭证闭环了却不知道票验收没验收。改为按易税阶段原样显示。
  { key: '_ys', label: '易税状态', type: 'state', sort: false,
    get: ysStageOf, toneOf: ysToneOf,
    hintOf: i => `易税现值：${ysStageOf(i)}`
      + (String(i.ysStatus) === '10' ? '　（10 只写回了期间/号，项目会计还没验收；点「提交易税/回写」会把验收一起做）' : '')
      + (String(i.ysStatus) === '15' ? '　（15 已验收，纸质清单要交税务会计勾选认证）' : '') },
  { key: '_wb', label: '回写', type: 'state', sort: false, get: i => (i.ysWrittenBack ? '已回写' : '待回写'), toneOf: i => (i.ysWrittenBack ? 'ok' : 'warn') },
  // 2026-12-09（用户第 4 条）：费用类型比对 —— 易税回写的费用类型 vs 按记账科目应选的费用类型。
  //   判定在后端（queries#voucherDetail 的 enrichCostCompare，与 2.1 同口径，读本地费用类型树镜像）；
  //   前端只显示结论，明细放 title：现值 → 应为（含记账科目）。
  // 2026-12-10（用户第 7 条）：比对基准改为「记账的事实」（草稿分录 / 形式发票 / 凭证唯一成本科目），
  //   单据模板降为参考值。凭证有多个成本科目时不猜 → 不判红绿；有模板参考就显示「参考：xxx」，
  //   让人一眼看出「这不是判定，只是按单据类型猜的」。
  { key: '_ct', label: '税目比对', type: 'state', sort: false,
    get: i => (i.costMatch === true ? (i.planCostName || '一致')
      : i.costMatch === false ? '不一致'
        : i.costMatch === 'locked' ? '已认证·不可改'
          : (i.suggestCostName ? `参考：${i.suggestCostName}` : '--')),
    toneOf: i => (i.costMatch === true ? 'ok' : i.costMatch === false ? 'danger' : i.costMatch === 'locked' ? 'warn' : 'muted'),
    hintOf: i => `易税现值：${i.ysCostName || i.ysCostType || '未选'} → 按记账科目应为：${i.planCostName || i.planCostType || '--'}`
      + (i.subjectName ? `（${String(i.subjectName).split(/[\\/]/).pop()}）` : '')
      + (i.costMatchBy === 'name' ? '　依据：易税费用类型 ID 不唯一，按名称比对' : '')
      + (!i.subjectCode && i.suggestCostName
        ? `　未判定：本凭证有多个成本科目，无法按票确定；单据模板参考为「${i.suggestCostName}」，仅供核对，不参与提交`
        : '')
      + (i.costMatch === 'locked' ? `　差异存在但费用类型已随认证固化（易税状态 ${i.ysStatus || '20'}），需退认证才能改；不影响抵扣额与申报表` : '') },
  { key: '_act', label: '', type: 'link', linkKey: 'v.unlinkInvoice', linkLabel: '解绑' },
];
const HIST_COLS = [
  col.text('period', '期间', ['period']),
  col.text('voucher_no', '号', ['voucher_no']),
  col.date('seen_at', '所见时间', ['seen_at']),
];

export default definePage({
  name: 'vouchers',
  title: 'NCC 凭证',
  tabs: [
    {
      key: 'list', label: '凭证', progressive: true, period: true,
      load: ctx => api.vouchers.list(ctx, { pageSize: 0 }), rows: d => findArray(d),
      countText: (d, rows) => `共 ${d.total ?? rows.length} 张凭证（全部显示，未分页）` + (rows.length !== (d.total ?? rows.length) ? ` · 筛选后 ${rows.length} 张` : ''),
      lead: (d, rows) => { const n = rows.filter(r => !done(r)).length; return { label: '张凭证未闭环', value: n, tone: n ? 'warn' : 'ok' }; },
      kpis: (d, rows) => {
        const gap = gapsOf(rows);
        const gapKeys = new Set(gap.groups.map(g => g.key));
        return [
          { key: 'open', label: '未闭环', value: rows.filter(r => !done(r)).length, tone: 'warn', filter: r => !done(r) },
          // 2026-12-09（用户第 2 条）：2.1 顶部的「待上传发票 X · 待交票 Y · 待回写 Z · 关联有误 W」细分。
          //   不另起请求：列表已全量加载，chain.block 就是口径；文案走 /api/meta/labels#chain，前端不写死。
          //   直接读字典而不经 label()：resolveLabel 的 switch 只认固定几种 kind，未识别会回落到通用码表
          //   （'invoice' 会被译成「开票」），这里必须取 chain 段本值。
          ...['invoice', 'yishui', 'writeback', 'mislink'].map(b => ({
            key: b, label: ((app.labels && app.labels.chain && app.labels.chain[b]) || {}).label || b, value: rows.filter(r => blockOf(r) === b).length,
            tone: b === 'invoice' || b === 'mislink' ? 'danger' : 'warn', filter: r => blockOf(r) === b,
          })),
          { key: 'done', label: label('status', 'closed').label, value: rows.filter(done).length, tone: 'ok', filter: done },
          { key: 'unbal', label: '借贷不平', value: rows.filter(r => diffOf(r)).length, tone: 'danger', filter: r => !!diffOf(r) },
          // 2026-12-14（用户第 2 条）：断号检测，紧跟「借贷不平」。断号不是凭证行的问题（是期间级缺口），
          //   所以点它 = 只看有缺号的那几个期间的全部凭证，而不是筛出某几行。
          { key: 'gap', label: '凭证号断号', value: gap.count, tone: gap.count ? 'danger' : 'ok', hint: gapSummary(gap, b => codeText(app.labels, b)),
            ...(gap.count ? { filter: r => gapKeys.has(gapKeyOf(r)) } : {}) },
        ];
      },
      sumOf: r => pick(r, 'debit_cents', 'debitCents'),
      sumLabel: '借方合计',
      // 2026-12-09（用户第 2 条）：删掉「标记 / 票数 / 单据数」三列（2.1 没有，且票数取的是顶层
      //   invoiceCount，列表行里恒为 0，纯噪音）；改回 2.1 的列序：… 借方 → 进度 → 状态。
      //   状态列直接读 chain.label（"待提交易税""待补关联""已闭环"），title 里写"还差多少、点哪个按钮"。
      columns: [col.need(), col.title('summary', '凭证', ['summary'], ['_vno']), col.date('voucher_date', '制单日期', ['voucher_date', 'voucherDate']),
        col.text('firstSubject', '首行科目', ['firstSubject', 'first_subject_name'], { max: 30 }), col.money('debit', '借方', ['debitCents', 'debit_cents'], { side: 'dr' }),
        col.steps(), col.state({ hintOf: chainHint })].map(c => (c.key === 'summary' ? { ...c, sub: vno } : c)),
      rowKey: 'id',
      // 2026-12-09：详情表行内动作 → 写确认框的映射（DataTable 只广播行数据，写路径仍走统一确认框）
      cellLinks: {
        'v.unlinkOa': { write: 'vouchers.unlinkOa', argKey: 'oaId', arg: r => r.oa_id },
        'v.unlinkInvoice': { write: 'vouchers.unlinkInvoice', argKey: 'invoiceId', arg: r => r.id },
      },
      detail: {
        title: r => pick(r, 'summary') || vno(r), code: vno,
        // 2026-12-09：挂账单据/关联发票是核对表，6~7 列，540px 抽屉装不下 → 本页抽屉放宽
        wide: true,
        load: r => api.vouchers.detail(r.id || r.pk_voucher),
        sections: (r, d) => {
          const ch = (d && d.chain) || chOf(r);
          const steps = stepsOfRow(d || r, (app.labels && app.labels.status) || {});
          const docs = (d && Array.isArray(d.docs)) ? d.docs : [];
          const invs = (d && Array.isArray(d.invoices)) ? d.invoices : [];
          const hist = (d && Array.isArray(d.history)) ? d.history : [];
          const lines = (d && (d.lines || d.entries)) || [];
          const kv = {
            '科目口径': roleLine(d),
            '环节状态': (chainLabel({ chain: ch }) || '--') + '　' + stepsText(steps),
            '金额': d ? `借 ${yuan(d.debitCents)}　贷 ${yuan(d.creditCents)}` : '--',
          };
          if (d && d.vanished) kv['凭证状态'] = `NCC 侧已删除${d.vanishedAt ? '（' + String(d.vanishedAt).slice(0, 10) + '）' : ''}：不要再用它报税/对账${d.vanishNote ? '，' + d.vanishNote : ''}`;
          if (d && d.oaExempt) kv['无流程声明'] = `已声明「本凭证无流程」${d.oaExemptNote ? '（' + d.oaExemptNote + '）' : ''}；发票与已核实差额都不动，撤销后回到「待关联单据」`;
          if (ch.manualClosed) kv['人工核实'] = `已人工核实闭环${ch.manualClosed.note ? '（' + ch.manualClosed.note + '）' : ''}${ch.manualClosed.at ? '　' + String(ch.manualClosed.at).replace('T', ' ').slice(0, 16) : ''}；放行不校验票额，发票与金额都没动`;

          return [
            { type: 'kv', title: '判断依据', data: kv, names: KV_NAMES },
            { type: 'text', title: '下一步处理', text: nextStepText(ch, d) },
            { type: 'steps', title: '处理进度', steps },
            // 挂账单据：按「本次占用」核，一张单可被多张凭证分次占用，不能拿单据金额直接加总
            docs.length
              ? { type: 'table', title: `挂账单据（${docs.length}）　占用合计 ${yuan(d.docsSumCents)} / 凭证借方 ${yuan(d.debitCents)}`, rows: docs, columns: DOC_COLS, id: 'v.docs' }
              : { type: 'text', title: '挂账单据（0）', text: (d && d.oaExempt) ? '已声明「本凭证无流程」，不需要挂 OA 单据。' : '还没有挂账单据。' },
            invs.length
              ? { type: 'table', title: `关联发票（${invs.length} 张）　价税合计 ${yuan(ch.invoiceTotalCents)} / 按科目应计 ${yuan(ch.invoiceNeedCents)}`, rows: invs, columns: INV_COLS, id: 'v.invs' }
              : { type: 'text', title: '关联发票（0）', text: ch.needInvoice ? '借方是成本费用科目，按科目应该有发票 —— 点「上传发票」补一张。' : '该凭证未关联发票（付款/借款/结转等结算类凭证本来就不需要票）。' },
            { type: 'voucher', title: `凭证分录（${lines.length} 行）`, lines },
            ...(hist.length > 1 ? [{ type: 'table', title: '号变更历史', rows: hist, columns: HIST_COLS, id: 'v.hist' }] : []),
          ];
        },
      },
      // 2026-12-09（用户第 3 条）：8 个按钮原来平铺，"点哪个"全靠猜。改成 2.1 的口径：
      //   只出当前卡点那一个主按钮（when 读 chain.block），其余按钮跟随对应环节出现，
      //   解绑类在有挂账/挂票时才给。when 读的是列表行的 chain（列表与详情同一套 chainOf）。
      writes: [
        { key: 'vouchers.linkOa', scope: 'row', primary: true, when: r => blockOf(r) === 'oa',
          label: r => (chOf(r).oaState === 'partial' ? `继续关联（还差 ${yuan(chOf(r).oaShortCents)}）` : '关联单据（可多选）') },
        { key: 'vouchers.oaGap', scope: 'row', when: r => blockOf(r) === 'oa' && chOf(r).oaState === 'partial' },
        { key: 'vouchers.oaExempt', scope: 'row', when: r => blockOf(r) === 'oa' || !!chOf(r).oaExempt,
          label: r => (chOf(r).oaExempt ? '撤销「无流程」声明' : '本凭证无流程') },
        { key: 'invoices.uploadVoucherTicket', scope: 'row', primary: true, when: r => blockOf(r) === 'invoice' },
        { key: 'vouchers.manualClose', scope: 'row', when: r => blockOf(r) === 'invoice' || !!chOf(r).manualClosed,
          label: r => (chOf(r).manualClosed ? '撤销人工核实' : '人工核实闭环') },
        { key: 'vouchers.submitYishui', scope: 'row', primary: true, when: r => blockOf(r) === 'yishui' },
        // 回写：卡在回写时是主按钮；已提交但还差回写的，给次要入口（block=yishui 时不给，提交本身会一并回写）
        { key: 'vouchers.writeback', scope: 'row', when: r => blockOf(r) === 'writeback' || (blockOf(r) !== 'yishui' && chOf(r).writeback === false) },
        // 2026-12-10（方案 A）：票被易税「已验收(15)」锁住且期间/号不是本凭证（chain.rewrite15，
        //   后端列表/详情同口径现算）→ 普通回写发不出去，给五步重写入口（退验收→重提→复验收，带补偿）。
        { key: 'vouchers.rewrite', scope: 'row', when: r => !!chOf(r).rewrite15 },
        { key: 'vouchers.unlinkOa', scope: 'row', when: r => Number(chOf(r).oaCount || 0) > 0 },
        { key: 'vouchers.unlinkInvoice', scope: 'row', when: r => Number(chOf(r).invoiceCount || 0) > 0 },
        { key: 'vouchers.writeback', scope: 'batch' },
        // 2026-12-21 B2：按免流程规则表批量声明「本凭证无流程」（只处理命中规则的待关联凭证）
        { key: 'vouchers.oaExemptBatch', scope: 'batch' },
        // 2026-12-15：批量重新回写——勾选多张后只对其中 chain.rewrite15 的凭证逐张走五步重写（一张约 20 秒）
        { key: 'vouchers.rewriteBatch', scope: 'batch', when: r => !!chOf(r).rewrite15 },
        // 2026-12-14（用户第 1 条）：「重拉本月」放在页头「刷新」左边 —— 刷新只是重读本地库，
        //   这个才会去 NCC 把该期间凭证的分录重取一遍（NCC 里改过分录/号被重排时用）。
        { key: 'vouchers.refreshPeriod', scope: 'page' }],
      actions: [{ label: '查看规则命中', run: ctx => api.vouchers.exemptSuggestions(ctx).then(r => {
        const n = Number((r && r.total) || 0);
        if (!n) return { text: '当前没有命中免流程规则的待关联凭证', kind: 'warn' };
        return { text: `命中 ${n} 张：${(r.rules || []).map(g => `${g.label} ×${g.count}`).join('，')}；确认后勾选任意行点批量按钮「按规则批量免流程」写入`, kind: 'ok' };
      }) }],
    },
    {
      key: 'pending', label: '待生成', progressive: true,
      load: ctx => api.vouchers.pending(ctx, { limit: 100000 }), rows: d => findArray(d),
      lead: (d, rows) => ({ label: '单待生成凭证', value: d.total ?? rows.length, tone: 'warn' }),
      columns: [col.title('title', '单据', ['title'], ['docNo', 'doc_no']), col.badge('processType', '流程类型', 'processType', ['processType', 'process_type']), col.money('amountCents', '金额', ['amountCents', 'amount_cents']), col.text('applicant', '申请人', ['applicant']),
        // 2026-12-03 第 3 批：已有草稿的单据仍留在"待生成"里（后端 pending 不按 draft 过滤，与 2.1 一致），
        // 给一列明确的标记，避免重复点生成（后端会以 draft_duplicate 拒绝）。
        col.text('draftCount', '已有草稿', ['draftCount'], { format: v => (Number(v) > 0 ? `已有 ${v} 张` : '--') })],
      rowKey: r => r.oaId || r.id, detail: docDetail,
      // 2026-12-14（用户第 1 条）：勾选多张单据批量生成凭证时，顶部直接给「已选 N 条，单据合计 X 元」，
      //   不用自己加总；无金额单据（后端 amountCents 为空）单独报条数，不当 0 混进合计。
      sumOf: r => pick(r, 'amountCents', 'amount_cents'),
      sumLabel: '单据合计金额',
      // 2026-12-03 第 2 批：预检（只读推演，不落库、不写易税）——2.1 有、3.0 之前缺入口
      writes: [{ key: 'vouchers.preview', scope: 'row' }, { key: 'vouchers.generate', scope: 'row', primary: true },
        { key: 'vouchers.preview', scope: 'batch' }, { key: 'vouchers.generate', scope: 'batch' }],
    },
    {
      // 2026-12-09 修复（老问题：生成的草稿看不到）：草稿按业务期间落库（税金草稿会落在 10 月 / 11 月），
      //   本页签默认期间却是「当月」，之前直接把 ctx.period 传给后端 → 刚生成的草稿在当前月里看不见。
      //   现在未主动选期间时按「全部期间」显示（periodDefaultAll），点月份条才按期间筛。
      key: 'drafts', label: '凭证草稿', progressive: true, period: true, periodDefaultAll: true,   // 待生成、绑定记录不按期间
      // 2026-12-03 修复：原来传 ctx.period.slice(5) 只给"11"，后端按 d.period='2026-11' 精确比对，
      // 选中任何期间都返回 0 条（草稿页永远打不开）。期间参数用完整 YYYY-MM。
      // 2026-12-09 再次踩坑：草稿期间＝业务期间（税金草稿落 10/11 月），默认当月会把刚生成的草稿藏起来，
      // 故本页签 periodDefaultAll（未选＝全部期间），只有主动点月份条才按期间筛。
      load: ctx => api.vouchers.drafts(ctx, { pageSize: 0, period: ctx.period || null }), rows: d => findArray(d),
      countText: (d, rows) => `共 ${d.total ?? rows.length} 张草稿（全部显示，未分页）`,
      note: (d, ctx) => (ctx && ctx.period ? `仅显示 ${ctx.period} 期间的草稿` : '显示全部期间的草稿'),
      kpis: (d, rows) => [{ key: 'unbal', label: '借贷不平', value: rows.filter(r => diffOf(r)).length, tone: 'danger', filter: r => !!diffOf(r) }],
      columns: [col.text('draftNo', '草稿号', ['draftNo', 'draft_no']), col.text('book', '账簿', ['book'], { format: v => codeText(app.labels, v) || v || '--' }), col.text('period', '期间', ['period']), col.badge('status', '状态', 'draft', ['status']),
        col.money('debit', '借方合计', ['totalDebitCents', 'total_debit_cents'], { side: 'dr' }), col.money('credit', '贷方合计', ['totalCreditCents', 'total_credit_cents'], { side: 'cr' }),
        { key: 'diff', label: '差额', type: 'money', get: diffOf },
        { key: 'editCount', label: '生成后改动', type: 'text', get: r => (Number(pick(r, 'editCount')) ? '改了 ' + pick(r, 'editCount') + ' 次' : '未改') }],
      rowKey: 'id',
      // 2026-12-03 第 2 批：草稿分录改为可编辑（原只读预览）；编辑/选科目/保存/作废/绑定都在组件里
      // 2026-12-08：编辑入口改到弹窗（540px 抽屉装不下 10 列分录），抽屉只留草稿信息
      detail: { title: r => pick(r, 'summary') || pick(r, 'draftNo', 'draft_no'), code: r => pick(r, 'draftNo', 'draft_no'), load: r => api.vouchers.draft(r.id),
        sections: (r, d) => [{ type: 'draftOpen', draftId: (d && d.id) || r.id }, { type: 'kv', title: '草稿信息', data: d || r, exclude: ['lines', 'entries', 'lines_json', 'template_json', 'validation'] }] },
      writes: [{ key: 'vouchers.writeDraft', scope: 'row', primary: true }],
    },
    { key: 'binds', label: '绑定记录', progressive: true, load: ctx => api.vouchers.binds(ctx, { pageSize: 0 }), rows: d => findArray(d), rowKey: 'id', countText: (d, rows) => `共 ${d.total ?? rows.length} 条（全部显示，未分页）` },
    // 2026-12-21 B3：模板改进榜（草稿被改字段 / 模板汇总）
    { key: 'improve', label: '模板改进榜', component: DraftImprovePanel, period: false, load: () => Promise.resolve({}) },
    // 2026-12-20 阶段 2（§3.8）：序时账查询页（期间/科目/摘要/辅助核算/金额 五条件 AND + 合计 + 抽屉 + 导出），整块在 SeqLedger.js
    { key: 'seq', label: '序时账', component: SeqLedger, period: false, load: () => Promise.resolve({}) },
  ],
});
