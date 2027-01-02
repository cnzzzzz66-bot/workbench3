// 页面骨架：页签（子视图）/ 主导数字 + KPI 筛选 / 筛选片 / 表格（服务端分页或全量分批渲染）/ 右侧抽屉 / 写操作确认（并行期禁用）
//   P4 修订：每个已打开模块是一个常驻页签实例——筛选、子视图、页码存在该页签自己的 query（useTab），选中行、抽屉、滚动随实例保留；
//   隐藏的页签不发请求，切回来时若期间/账簿已变再加载。
//   P4 二次修订（11-26 11:45）：期间选择器在本模块工具栏里（def.period / tab.period 声明该模块、该子视图有没有期间），
//   期间按模块独立保存（stores/app.js#setModulePeriod）；没有期间概念的子视图不显示选择器，请求也不带期间。
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from '../vue.js';
import { app, writeInfo, friendlyError, toast, notify, storage, beginTask, endTask, updateTask } from '../stores/app.js';
import { navigate } from '../router.js';
import { useTab } from '../stores/tabctx.js';
import { autoColumns, safe } from '../lib/pick.js';
import { fieldName } from '../lib/labels.js';
import { keyAction } from '../lib/keys.js';
import { applyChipOrder, moveChip, loadChipOrder, saveChipOrder } from '../lib/chipOrder.js';
import { usePageQuery } from '../lib/usePageQuery.js';
import { useRowDrawer } from '../lib/useRowDrawer.js';
import { api, performWrite, WRITES, previewBatch, BATCH_CONFIRM_KEYS, DECISION_CONFIRM, PREVIEW_CONFIRM_KEYS, previewTransferVoucher, INFO_CONFIRM_KEYS, previewRefresh, FORM_CONFIRM, FILE_CONFIRM_KEYS, setRunAllProgress, refreshPeriodStatus } from '../api/endpoints.js';
import DataTable from '../components/DataTable.js';
import KpiBar from '../components/KpiBar.js';
import DetailDrawer from '../components/DetailDrawer.js';
import DetailBody from '../components/DetailBody.js';
import ConfirmPanel from '../components/ConfirmPanel.js';
import SourceViewer from '../components/SourceViewer.js';
import DryRunPanel from '../components/DryRunPanel.js';
import ResultPanel from '../components/ResultPanel.js';
import WriteButton from '../components/WriteButton.js';
import PageState from '../components/PageState.js';
import KeyValue from '../components/KeyValue.js';
import Pager from '../components/Pager.js';
import PeriodBar from '../components/PeriodBar.js';
import DraftModal from '../components/DraftModal.js';
// 2026-12-14：分包「未归类」时后端回 needChoice，用这个框让用户自己指定成本科目
import CostChoiceModal from '../components/CostChoiceModal.js';
// 2026-12-11：候选很多、需要搜索的表单字段（如关联单据 300 张）用可搜索下拉，原生 select 只能滚
import SearchSelect from '../components/SearchSelect.js';

// 2027-01-02：确认金额文本归一化——千位逗号、空格、¥ 符号、末尾 0 都可忽略（后端同样归一化比较）
const normMoney = (s) => {
  const t = String(s == null ? '' : s).replace(/[,\s，¥￥]/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t).toFixed(2);
};

// 2026-12-21 F6：抽屉「去处理」跳转目标（按页面名）
// 2026-12-23 用户裁决：流程详情里的「去待判单据」按钮无意义、不会用到 → 删除（exceptions / oa 两项）。
const PAGE_NEXT = {
  pending: { label: '去凭证中心', target: 'vouchers' },
  invoices: { label: '去凭证中心', target: 'vouchers' },
  vouchers: { label: '去发票中心', target: 'invoices' },
  // 2026-12-31 晚：资金计划迁入 OA 流程页签（?tab=entrust），项目维护并入财务看板页签（?tab=project），旧路由 key 下线
  transfer: { label: '去资金计划', target: 'oa', query: { tab: 'entrust' } },
  reimb: { label: '去凭证中心', target: 'vouchers' },
  compare: { label: '去月度结转', target: 'closing' },
  closing: { label: '去凭证中心', target: 'vouchers' },
  closure: { label: '去凭证中心', target: 'vouchers' },
  board: { label: '去今日简报', target: 'index' },
};
// 2026-12-18：needChoice 两种形态——options 型（选成本科目）/ input 型（收工程款填上交公司管理费比例等）
const hasNeedChoice = (e) => !!(e && e.needChoice && (
  (Array.isArray(e.needChoice.options) && e.needChoice.options.length)
  || (e.needChoice.kind === 'input' && e.needChoice.input && e.needChoice.input.key)));

/**
 * @param {object} def { name, title, desc, period:boolean, tabs:[{ key, label, period:boolean, load(ctx, pg), rows(data), columns, rowKey, lead(data,rows), kpis(data,rows),
 *   chips, kind:'table'|'kv'|'custom', component, paged:boolean, progressive:boolean, countText(data,rows), note(data,ctx),
 *   detail:{ title(row), code(row), meta(row), load(row), sections(row,data) }, writes:[{key,scope}] }] }
 *   period：该模块 / 子视图是否有期间（子视图未写时取 def.period，都没写 = 没有期间，不显示选择器、ctx.period 为 null）
 *   paged：服务端分页，load 收到 pg = { page, pageSize, keyword, sort, dir, ...where }，KPI / 筛选片用 where（服务端维度）而不是 filter
 */
export function definePage(def) {
  const tabs = def.tabs || [{ key: 'main', ...def }];
  const customs = Object.fromEntries(tabs.filter(t => t.component).map(t => [t.key, t.component]));
  return {
    name: def.name,
    components: { DataTable, KpiBar, DetailDrawer, DetailBody, ConfirmPanel, DryRunPanel, ResultPanel, WriteButton, PageState, KeyValue, Pager, PeriodBar, SourceViewer, DraftModal, CostChoiceModal, SearchSelect, ...customs },
    setup() {
      const T = useTab();
      const {
        q, ctx, tabKey, tab, tableId, st, pg, hasPeriod, period, chosen, pickPeriod,
        kpiKey, chipKey, chip2Key, kpis, chipsRaw, chips2, allRowsRaw, rows, total, pages,
        viewDef, viewVal, selectTab, onView, onKpi, onChip, onChip2, onPage, onSize, onSort,
        load, clearCache,
      } = usePageQuery({ def, tabs, T, closeDrawer: () => closeDrawer() });
      const selectedRows = ref([]);
      const confirm = reactive({ open: false, key: null, rows: [], busy: false,
        // 2026-12-03 第 5 批：建批次要逐字输入合计金额（护栏与 2.1 一致）。打开确认框时先干跑
        // 一次拿 totalText 显示出来，用户照抄输入；干跑失败（未勾选/候选过期）就直接在框里报错。
        needText: false, totalText: '', text: '', previewError: '', itemText: '',
        // 2026-12-03 第 5 批：转账批次可指定发起日期（2.1 同）；留空 = 今天，由后端兜底
        date: '',
        // 2026-12-03 第 6 批：单据处置（核实金额/差额定性）要在确认框里填说明，定性类还要选口径
        needNote: false, note: '', noteHint: '', notePlaceholder: '', decisions: null, decision: '',
        // 2026-12-23：人工核实统一面板（oa.manualDecide）—— 先拉诊断上下文，再按诊断渲染可用裁定与影响预览
        needVerify: false,
        vc: { loading: false, error: '', ctx: null, kind: '', basis: 'approved', basisCents: '', amountYuan: '', decisionType: '' },
        // 2026-12-03 第 7 批：预演型动作（生成转账凭证）——先看分录再确认落库
        needPreview: false, plans: [], planReady: 0, planBlocked: 0, planError: '',
        // 2026-12-03 第 8 批：后台任务型（候选刷新）——先看说明/当前计数/上次结果
        needInfo: false, info: null, infoError: '', withIssued: false,
        // 2026-12-03 P9 §3：手工添加候选——确认框里直接填表单字段
        needForm: false, formReady: false, fields: [], formError: '',
        // 2026-12-07 P5：一键四类是多阶段后台任务（5–8 分钟），确认框里要能看到跑到第几类
        progress: '',
        // 2026-12-07 P5：发票上传要在确认框里选文件（PDF 多选）。File 对象不放进 reactive
        // （会被代理成 Proxy，FileReader 读不了），单独存 pickedFiles；框里只回显文件名。
        needFiles: false, fileText: '', fileError: '',
        // 2026-12-10 Q2：上传发票分「正式发票（PDF → 易税 OCR）」与「形式发票（按凭证成本费用科目推导金额）」
        //   fi = form invoice。type:'normal'|'form'；plan 来自 GET .../form-invoice-plan（只读预演）。
        fi: { type: 'normal', loading: false, error: '', plan: null, items: [], hint: '', date: '' } });

      // 同一动作可连续打开不同单据。每次打开或重新预演都要丢弃上一次的结果和错误。
      let previewVersion = 0;
      function beginPreview() {
        const version = ++previewVersion;
        return () => confirm.open && version === previewVersion;
      }

      /* 2026-12-07 P5：确认框里选中的 PDF（File 对象，刻意不进 reactive —— 代理后的 File
       * 交给 FileReader 会读失败）。只把文件名回显到 confirm.fileText。 */
      let pickedFiles = [];
      function onPickFiles(ev) {
        const fs2 = [].slice.call((ev && ev.target && ev.target.files) || []);
        confirm.fileError = '';
        if (!fs2.length) { pickedFiles = []; confirm.fileText = ''; return; }
        const bad = fs2.filter(f => !/\.pdf$/i.test(String(f.name || '')));
        if (bad.length) {
          pickedFiles = [];
          confirm.fileText = '';
          confirm.fileError = '只支持 PDF：' + bad.map(f => f.name).join('、');
          if (ev && ev.target) ev.target.value = '';
          return;
        }
        const big = fs2.filter(f => f.size > 8 * 1024 * 1024);
        if (big.length) {
          pickedFiles = [];
          confirm.fileText = '';
          confirm.fileError = big.length + ' 个文件超过 8MB：' + big.map(f => f.name).join('、') + '，请压缩后再传';
          if (ev && ev.target) ev.target.value = '';
          return;
        }
        pickedFiles = fs2;
        confirm.fileText = '已选 ' + fs2.length + ' 个：' + fs2.map(f => f.name).join('、')
          + (fs2.length > 1 ? '（逐个串行上传，每张约 5–20 秒）' : '');
      }

      /* 2026-12-10 Q2：形式发票——切类型、拉预演、改金额。
       * 金额默认取「按所挂凭证的成本费用科目推导」的缺口（不是单据金额：收工程款单据是结算口径，
       * 与凭证里真正无票入账的成本费用不是一回事，2.1 2026-11-10 用户第 6 条踩过）。 */
      function setInvoiceType(t) {
        confirm.fi.type = t === 'form' ? 'form' : 'normal';
        confirm.fi.error = '';
        if (confirm.fi.type === 'form' && !confirm.fi.plan) loadFormPlan();
      }
      async function loadFormPlan() {
        const current = beginPreview();
        const row = (confirm.rows || [])[0] || {};
        const id = (row && (row.oaId ?? row.oa_id ?? row.id ?? row.voucherId ?? row.draftId)) ?? null;
        const isOa = confirm.key === 'invoices.uploadOaTicket';
        confirm.fi.loading = true; confirm.fi.error = '';
        try {
          const d = isOa ? await api.oa.formInvoicePlan(id) : await api.vouchers.formInvoicePlan(id);
          if (!current()) return;
          const plan = (d && d.data) || d || {};
          confirm.fi.plan = plan;
          confirm.fi.hint = plan.hint || '';
          confirm.fi.date = plan.date || new Date().toLocaleDateString('sv-SE');
          confirm.fi.items = (plan.items || []).map(it => ({
            on: true,
            amountYuan: (Number(it.amountCents || 0) / 100).toFixed(2),
            subjectCode: it.subjectCode || '',
            subjectName: it.subjectName || '',
            subjectPath: it.subjectPath || '',
            summary: it.summary || '',
            lineCount: it.lineCount || 0,
          }));
          if (plan.formAllowed === false) confirm.fi.error = plan.formBlockedReason || '本凭证不能录形式发票';
        } catch (e) {
          if (!current()) return;
          confirm.fi.error = friendlyError(e);
          confirm.fi.plan = null; confirm.fi.items = [];
        } finally { if (current()) confirm.fi.loading = false; }
      }
      function fiTotal() {
        return (confirm.fi.items || []).filter(i => i.on)
          .reduce((s, i) => s + Math.round(Number(i.amountYuan || 0) * 100), 0);
      }
      function fiMoney(cents) {
        return (Number(cents || 0) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      }

      /* ── 2026-12-03 P9 §3：原始单据浮窗（看原表 / 看工资单 PDF） ──
       * 数据来自 GET /api/transfer/source?id=候选id；手工添加的行（MANUAL| 开头）没有原表。 */
      const sourceWin = reactive({ open: false, loading: false, title: '', type: '', docNo: '', name: '', tables: null, url: '', error: '' });
      async function openSource(id) {
        if (!id || /^MANUAL\|/.test(String(id))) { toast('手工添加的行没有原始单据', 'warn'); return; }
        sourceWin.open = true; sourceWin.loading = true; sourceWin.error = '';
        sourceWin.type = ''; sourceWin.tables = null; sourceWin.url = ''; sourceWin.title = '';
        try {
          const d = await api.transfer.source(id);
          Object.assign(sourceWin, { loading: false, type: d.type || 'table', docNo: d.docNo || '', name: d.name || '', tables: d.tables || [], url: d.url || '' });
          sourceWin.title = d.type === 'pdf' ? (d.name || '') : (d.docNo || '');
        } catch (e) {
          sourceWin.loading = false; sourceWin.error = friendlyError(e);
        }
      }
      const dry = reactive({ open: false, key: '', rows: [] });   // P5：写按钮"演练"→ 网关 dry-run 预览（只 GET）
      // 2026-12-03 第 2 批：有结果要看动作（预检/打印票面/查易税）→ 统一结果面板
      const result = reactive({ open: false, title: '', note: '', data: null, error: '', loading: false });
      // 2026-12-09 所见即所得：生成草稿类动作成功后，就地弹出草稿弹窗（核对分录 → 写入 NCC），
      //   用户不需要再从「NCC 凭证 → 凭证草稿」里翻出刚生成的那张。
      const draftPop = reactive({ open: false, id: null });
      function openDraftPop(id) { if (id == null) return; draftPop.id = Number(id); draftPop.open = true; }
      // 2026-12-14：分包「未归类」（专业分包/材料费/零星用工…）—— 后端 generate 返回 needChoice
      //   （合同履约成本 4 个末级科目），这里存下原请求，用户选完带 subjectChoice 原样重发。
      //   以前只把 needChoice 当一句错误提示丢掉，用户看到「请先选择成本科目」却无处可选。
      const costChoice = reactive({ open: false, nc: null, key: null, rows: [], body: null });
      // 2026-12-25：筛选片顺序 = 后端给的固定顺序（_facets 已按配置排），用户拖动调整后按本地保存的顺序重排
      const chipOrder = ref(loadChipOrder(storage, def.name));
      const chips = computed(() => applyChipOrder(chipsRaw.value, chipOrder.value));
      const chipDrag = ref(null);
      function onChipDragStart(c, ev) {
        chipDrag.value = c.key;
        try { if (ev && ev.dataTransfer) { ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', c.key); } } catch (e) { /* 忽略 */ }
      }
      function onChipDragOver(ev) { if (chipDrag.value && ev) ev.preventDefault(); }
      function onChipDrop(c, ev) {
        if (ev) ev.preventDefault();
        let from = chipDrag.value;
        try { if (!from && ev && ev.dataTransfer) from = ev.dataTransfer.getData('text/plain'); } catch (e) { from = from || null; }
        chipDrag.value = null;
        if (!from || from === c.key) return;
        const order = moveChip(chips.value, from, c.key);
        chipOrder.value = order;
        saveChipOrder(storage, def.name, order);
      }
      function onChipDragEnd() { chipDrag.value = null; }
      const lead = computed(() => (tab.value.lead ? safe(() => tab.value.lead(st.data || {}, allRowsRaw.value, ctx()), null) : null));
      const countText = computed(() => {
        if (tab.value.countText) return safe(() => tab.value.countText(st.data || {}, rows.value, ctx()), '');
        if (tab.value.paged) return `本页 ${rows.value.length} 条 / 共 ${total.value} 条`;
        return '';
      });
      const note = computed(() => (tab.value.note ? safe(() => tab.value.note(st.data || {}, ctx()), '') : (tab.value.paged && st.data && period.value && st.data.periodApplied === false ? '本列表为当前待办状态，不按期间筛选' : '')));
      // 2026-12-28：勾选合计列名也可按 ctx 变化（如单据页签选「项目计息」时叫「计息合计」）
      const sumLabel = computed(() => {
        const s = tab.value.sumLabel;
        if (typeof s === 'function') return safe(() => s(ctx()), '合计金额') || '合计金额';
        return s || '合计金额';
      });
      // 2026-12-25：columns 支持函数 (ctx, data, rows) —— 如 OA 单据页按当前流程筛选切换「账务列 / 业务信息列」
      const columns = computed(() => {
        const c = tab.value.columns;
        if (typeof c === 'function') { const out = safe(() => c(ctx(), st.data || {}, allRowsRaw.value), []); return Array.isArray(out) ? out : []; }
        return c || autoColumns(allRowsRaw.value, 8, k => fieldName(app.labels, k));
      });
      // 2026-12-28：writes 也可为函数 (ctx)=>数组 —— 同一页签内按筛选片切换列表时换行级/批量动作
      //   （如单据页签选「项目计息」时行级只给「生成凭证」，不再挂 OA 单据的处置按钮）
      const writesList = () => {
        const w = tab.value.writes;
        if (typeof w === 'function') return safe(() => w(ctx()), []) || [];
        return w || [];
      };
      const writesOf = scope => writesList().filter(w => (w.scope || 'row') === scope).map(w => ({ ...w, label: w.label || (WRITES[w.key] || {}).label || w.key }));
      const pageWrites = computed(() => writesOf('page'));
      // 2026-12-03 第 6 批：行级按钮可按行条件显隐（异常中心里非 OA 对象不能走单据处置）
      // 2026-12-09：label 支持 (row)=>string —— 凭证详情的主按钮要带数量（「继续关联（还差 12,000.00）」）
      // 2026-12-28：when 第二参传 ctx() —— 行级动作可按当前筛选片区分（项目计息行不显示单据处置按钮）
      const rowWrites = computed(() => writesOf('row').filter(w => !w.when || (drawer.row && safe(() => !!w.when(drawer.row, ctx()), false)))
        .map(w => (typeof w.label === 'function'
          ? { ...w, label: (drawer.row && safe(() => w.label(drawer.row), '')) || (WRITES[w.key] || {}).label || w.key }
          : w)));
      // 2026-12-08：行级「只读动作」（不是写路径，不进确认框）。典型用例：OA 详情生成草稿后，
      //   底部的「生成凭证草稿」按状态消失、同一位置换成「打开草稿」。
      const rowActions = computed(() => (tab.value.rowActions || []).filter(a => !a.when || (drawer.row && safe(() => !!a.when(drawer.row), false))));
      const batchWrites = computed(() => writesOf('batch'));
      /* 2026-12-28：与「筛选」片同一层级的行内写按钮（如单据页签选「项目计息」时，筛选行右侧的「生成凭证」）。
       * 声明在 tab.chipWrites：[{ key, label, primary, when(ctx,data,selected,rows), rows(ctx,data,selected,rows), emptyText }]
       * 点击仍走统一确认框 askWrite → performWrite；默认取勾选行，未勾选时由 rows() 给当前列表里待处理的行。 */
      const chipWrites = computed(() => (tab.value.chipWrites || [])
        .filter(w => !w.when || safe(() => !!w.when(ctx(), st.data || {}, selectedRows.value, rows.value), false))
        .map(w => ({ ...w, label: typeof w.label === 'function'
          ? safe(() => w.label(ctx(), st.data || {}, selectedRows.value, rows.value), '')
          : (w.label || (WRITES[w.key] || {}).label || w.key) })));
      function askChipWrite(w) {
        const list = safe(() => (w.rows ? w.rows(ctx(), st.data || {}, selectedRows.value, rows.value) : selectedRows.value), []) || [];
        if (!list.length) { toast(w.emptyText || '当前列表没有需要处理的行', 'warn'); return; }
        askWrite(w.key, list);
      }
      const errText = computed(() => (st.error ? friendlyError(st.error) : ''));
      const errState = computed(() => (st.error && st.error.kind === 'not_ready' ? 'not_ready' : 'error'));

      // 2026-12-28：detail 也可为函数 (ctx)=>detailDef —— 单据页签按筛选片切换列表（项目计息明细 / OA 单据）时换详情
      const detail = computed(() => {
        const d = tab.value.detail;
        if (typeof d === 'function') return safe(() => d(ctx()), null);
        return d || null;
      });
      const rowKeyOf = r => { const rk = tab.value.rowKey; return typeof rk === 'function' ? rk(r) : (rk ? r[rk] : null); };
      const { drawer, openRow, refreshDrawer, focusRow, closeDrawer } = useRowDrawer({ rows, rowKeyOf, detail, ctx });
      // 2026-12-21 F6：抽屉基础动作——去处理（按页面映射下一步）；「看口径」实测没必要已删
      const drawerNextLabel = computed(() => (PAGE_NEXT[def.name] ? PAGE_NEXT[def.name].label : ''));
      function goDrawerNext() { const n = PAGE_NEXT[def.name]; if (n) navigate(n.target, n.query || {}); }
      const sections = computed(() => {
        if (!drawer.row) return [];
        const d = detail.value;
        const raw = d && d.sections ? safe(() => d.sections(drawer.row, drawer.data, ctx()), []) : null;
        // 2026-12-03 第 2 批：可编辑区块保存后要重载抽屉，这里统一注入回调（页面声明处拿不到 openRow）
        if (raw) return (raw || []).map(s => {
          if (s && s.type === 'voucherEdit') return { ...s, onSaved: () => openRow(drawer.row) };
          // 2026-12-08：草稿区块带上数据版本号，写操作/重开抽屉后自动重新拉一次草稿列表
          if (s && s.type === 'drafts') return { ...s, stamp: drawer.stamp };
          return s;
        });
        const out = [{ type: 'kv', title: '字段', data: drawer.row }];
        if (drawer.data) out.push({ type: 'kv', title: '详情', data: drawer.data });
        return out;
      });
      const dTitle = computed(() => (drawer.row ? safe(() => (detail.value && detail.value.title ? detail.value.title(drawer.row, drawer.data) : def.title), def.title) : ''));
      const dCode = computed(() => (drawer.row && detail.value && detail.value.code ? safe(() => String(detail.value.code(drawer.row) || ''), '') : ''));
      const dMeta = computed(() => (drawer.row && detail.value && detail.value.meta ? safe(() => detail.value.meta(drawer.row, drawer.data).filter(Boolean), []) : []));

      // 2026-12-08：深链 ?open=<rowKey> —— 从单据详情「打开草稿」跳过来时，数据到位后自动展开该行抽屉。
      //   只尝试一次（openedByLink 记住已处理的值，避免用户手动关掉又被弹开）；参数留在 URL 里刷新可复原，
      //   切页签 / 切页 / 换筛选时由 selectTab / onPage 清掉。
      let openedByLink = null;
      watch([rows, () => q().open, () => st.loading], ([rs, openKey, loading]) => {
        if (!openKey || loading || openedByLink === openKey) return;
        const hit = (rs || []).find(r => String(rowKeyOf(r)) === String(openKey));
        if (!hit) return;
        openedByLink = openKey;
        openRow(hit);
      }, { immediate: true });

      // 批量动作可按行过滤，when 写在页面的 writes 里。
      async function askWrite(key, list, prefillArg) {
        if (confirm.busy) { toast('上一项操作仍在执行，请稍后再试', 'warn'); return; }
        let rowsIn = list || [];
        const bw = writesList().find(w => w.key === key && (w.scope || 'row') === 'batch' && typeof w.when === 'function');
        if (bw) {
          rowsIn = rowsIn.filter(r => safe(() => !!bw.when(r), false));
          if (!rowsIn.length) {
            toast('勾选的凭证里没有需要' + ((WRITES[key] && WRITES[key].label) || '此操作') + '的（易税已验收且号不是现号的才需要）', 'warn');
            return;
          }
        }
        confirm.key = key; confirm.rows = rowsIn; confirm.open = true;
        const current = beginPreview();
        // 2026-12-09：行内动作可带预填（如「解绑」点的是哪张票），第三参透传给 FORM_CONFIRM.load
        confirm.prefill = arguments.length > 2 ? arguments[2] : null;
        confirm.progress = '';
        // 2026-12-07 P5：选文件型动作（发票上传）
        confirm.needFiles = FILE_CONFIRM_KEYS.has(key);
        confirm.fileText = ''; confirm.fileError = ''; pickedFiles = [];
        // 2026-12-10 Q2：每次打开都从「正式发票」开始，预演清空（上一张单据的方案不能留）
        confirm.fi.type = 'normal'; confirm.fi.loading = false; confirm.fi.error = '';
        confirm.fi.plan = null; confirm.fi.items = []; confirm.fi.hint = ''; confirm.fi.date = '';
        confirm.needText = BATCH_CONFIRM_KEYS.has(key); confirm.totalText = ''; confirm.text = ''; confirm.previewError = ''; confirm.itemText = '';
        // 处置型动作：给说明输入，定性类再给定性选择
        const dc = DECISION_CONFIRM[key] || null;
        confirm.needNote = !!(dc && dc.note); confirm.note = ''; confirm.decisions = dc && dc.decisions ? dc.decisions : null;
        confirm.decision = confirm.decisions ? confirm.decisions[0].key : '';
        confirm.noteHint = (dc && dc.noteHint) || ''; confirm.notePlaceholder = (dc && dc.notePlaceholder) || '';
        // 2026-12-23：人工核实统一面板——打开即拉诊断上下文（只读），裁定项/输入项/影响预览由上下文驱动
        confirm.needVerify = key === 'oa.manualDecide';
        confirm.vc.loading = false; confirm.vc.error = ''; confirm.vc.ctx = null; confirm.vc.kind = '';
        confirm.vc.basis = 'approved'; confirm.vc.basisCents = ''; confirm.vc.amountYuan = ''; confirm.vc.decisionType = '';
        // 发起日期只对转账批次有意义（备用金补足表按付款日期取区间，没有发起日期）
        confirm.date = (key === 'transfer.batch' && !confirm.date) ? new Date().toLocaleDateString('sv-SE') : confirm.date;
        // 表单型（手工添加候选）：字段定义来自 endpoints 的 FORM_CONFIRM
        // 2026-12-07 P1：支持 fc.load —— 凭证关联动作的候选项要现查接口（候选单据/已挂单据），
        // 字段在此之前是未知的，所以先拿 fields 再显示表单；失败则把原因显示在表单区，不静默空表单。
        const fc = FORM_CONFIRM[key] || null;
        confirm.needForm = !!fc;
        confirm.formValues = null;
        confirm.fields = fc && Array.isArray(fc.fields) ? fc.fields.map(f => ({ ...f, v: '' })) : [];
        confirm.formError = '';
        confirm.formReady = typeof fc?.load !== 'function';
        confirm.needInfo = INFO_CONFIRM_KEYS.has(key); confirm.info = null; confirm.infoError = ''; confirm.withIssued = false;
        confirm.needPreview = PREVIEW_CONFIRM_KEYS.has(key); confirm.plans = []; confirm.planReady = 0; confirm.planBlocked = 0; confirm.planError = '';
        if (confirm.needVerify) { await loadVerifyContext(current); return; }
        if (fc && typeof fc.load === 'function') {
          try {
            // 2026-12-09 修既有 bug：这里原来传的是 detail.value（= tab.detail 配置对象，没有 .data），
            //   第二参永远是 undefined —— 解绑单据/解绑发票的候选下拉因此一直是空的。
            //   抽屉里的详情数据在 drawer.data（打开抽屉时 load 回来的对象）。
            const dyn = await fc.load(confirm.rows, drawer.data, confirm.prefill);
            if (!current()) return;
            if (Array.isArray(dyn)) confirm.fields = dyn.map(f => ({ ...f, v: f.v == null ? '' : f.v }));
            confirm.formReady = true;
          } catch (e) {
            if (current()) confirm.formError = '读取候选失败：' + friendlyError(e);
            return;
          }
        }
        // 后台任务型（候选刷新）：先干跑拿说明/当前计数/上次结果，让用户知道要等多久、上次跑成没成
        if (confirm.needInfo) {
          await loadInfo(current);
          if (!current()) return;
          // P9 §2.1：上一次还在跑就别再让他点第二次——后端会 BUSY 拒绝，但先说清楚在跑哪一步
          const last = confirm.info && confirm.info.last;
          if (last && last.running) {
            const p = last.stepCount ? `（第 ${last.stepIndex || 1}/${last.stepCount} 步：${last.currentStep || '准备中'}）` : '';
            toast(`任务进行中${p}，跑完会自动刷新列表，不用重复点`, 'warn', 10000);
            confirm.open = false;
          }
          return;
        }
        // 预演型：先跑一次 plan，把"可生成几张 + 每张分录"摆出来
        if (confirm.needPreview) {
          try {
            const d = await previewTransferVoucher(confirm.rows);
            if (!current()) return;
            const plans = Array.isArray(d && d.plans) ? d.plans : [];
            const money = c => (Number(c || 0) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            confirm.planReady = Number((d && d.readyCount) || 0);
            confirm.planBlocked = Number((d && d.blockedCount) || 0);
            confirm.plans = plans.map(p => ({
              ok: p.ready === true,
              title: `${p.projectLabel || ''} ${p.summary || ''}（${p.amountText || ''}）`.trim(),
              template: p.templateLabel || '未匹配模板',
              blockers: (p.blockers || []).map(b => b.message || b.code),
              lines: (p.lines || []).map(l => ({
                side: l.side === 'debit' ? '借' : '贷', subjectCode: l.subjectCode || '',
                subjectName: l.subjectName || '', amount: money(l.amountCents),
              })),
            }));
          } catch (e) {
            if (current()) confirm.planError = friendlyError(e);
          }
          return;
        }
        if (!confirm.needText) return;
        // 建批次：先干跑（后端 apply:false 只读推演，不写文件不写库），把合计金额摆出来
        try {
          const d = await previewBatch(key, confirm.rows, confirm.key === 'transfer.batch' && confirm.date ? { date: confirm.date } : null);
          if (!current()) return;
          confirm.totalText = String((d && d.totalText) || '');
          const n = d && (d.itemCount ?? d.docCount);
          confirm.itemText = n != null ? `${n} 条` : '';
        } catch (e) {
          if (current()) confirm.previewError = friendlyError(e);
        }
      }
      /* ── 2026-12-23：人工核实统一面板（oa.manualDecide）──
       * 打开确认框先拉 GET /api/oa/docs/:id/verify-context（只读）：
       *   诊断（金额/发票/差额/未过校验/未决异常/共票组）+ 按诊断过滤的可用裁定 + 每项裁定的影响预览。
       * 用户选定裁定后按类型补输入项（基准方与金额 / 修正金额 / 撤销对象 / 说明），确认才落库。 */
      async function loadVerifyContext(current) {
        const row = (confirm.rows || [])[0] || {};
        const id = row.oaId ?? row.oa_id ?? row.object_id ?? row.objectId ?? row.id ?? null;
        confirm.vc.loading = true; confirm.vc.error = ''; confirm.vc.ctx = null;
        try {
          const d = await api.oa.verifyContext(id);
          if (!current()) return;
          confirm.vc.ctx = d;
          const opts = (d && d.options) || [];
          const first = opts.find(o => o.available) || opts[0] || null;
          confirm.vc.kind = first ? first.kind : '';
          applyVerifyDefaults();
        } catch (e) {
          if (current()) confirm.vc.error = friendlyError(e);
        } finally {
          if (current()) confirm.vc.loading = false;
        }
      }
      const vcCurrent = computed(() => {
        const c = confirm.vc.ctx;
        if (!c) return null;
        return (c.options || []).find(o => o.kind === confirm.vc.kind) || null;
      });
      const vcNeedNote = computed(() => {
        const o = vcCurrent.value;
        return !!(o && o.needNote);
      });
      /** 切换裁定类型时，把基准金额/修正金额/撤销对象预填成该裁定的默认值（用户仍可改） */
      function applyVerifyDefaults() {
        const o = vcCurrent.value;
        if (!o) return;
        if (o.kind === 'verify_basis') {
          confirm.vc.basis = o.defaultBasis || 'approved';
          confirm.vc.basisCents = o.defaultBasisCents != null ? (Number(o.defaultBasisCents) / 100).toFixed(2) : '';
        }
        if (o.kind === 'fix_amount') {
          confirm.vc.amountYuan = o.suggestedAmountCents != null ? (Number(o.suggestedAmountCents) / 100).toFixed(2) : '';
        }
        if (o.kind === 'cancel') {
          const list = o.cancelTypes || [];
          confirm.vc.decisionType = list.length ? list[0].decisionType : '';
        }
      }
      function onVerifyKind() { applyVerifyDefaults(); }
      /** 切换基准方：带出该基准对应的金额（凭证分摊额 / 单据金额 / 发票合计），仍可手改 */
      function onVerifyBasis() {
        const c = confirm.vc.ctx; const o = vcCurrent.value;
        if (!c || !o) return;
        const amt = c.amount && c.amount.cents != null ? Number(c.amount.cents) : null;
        let cents = o.defaultBasisCents;
        if (confirm.vc.basis === 'invoice') cents = c.invoiceTotalCents != null ? Number(c.invoiceTotalCents) : cents;
        else if (confirm.vc.basis === 'approved') cents = amt != null ? amt : cents;
        confirm.vc.basisCents = cents != null ? (Number(cents) / 100).toFixed(2) : '';
      }
      function vcMoney(cents) {
        if (cents == null || !Number.isFinite(Number(cents))) return '—';
        return (Number(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      }
      function vcSignedMoney(cents) {
        if (cents == null || !Number.isFinite(Number(cents))) return '—';
        const n = Number(cents);
        return (n > 0 ? '+' : '') + (n / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      }
      /** 模板里显示计数：null/undefined 一律 0（Vue 模板不写 ??，避免不同构建的表达式差异） */
      function n0(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
      /** 2027-01-02：表单字段可带 showIf —— 按当前已填的值决定显隐（如全量重拉时隐藏起止月份）。
       *  showIf 接收 confirm.fields 数组，用 v-show 而不是 v-if：字段值保留，隐藏后提交不带错参数。 */
      function fieldVisible(f) {
        if (!f || typeof f.showIf !== 'function') return true;
        try { return !!f.showIf(confirm.fields || []); } catch (e) { return true; }
      }
      /** 2026-12-07 P5：一键四类的轮询进度写进确认框 note（全局单例，只认当前确认框的 key） */
      setRunAllProgress(job => {
        if (!job || confirm.key !== 'reimb.runAll') return;
        const its = job.items || [];
        const doneN = its.filter(x => x.state === 'ok' || x.state === 'fail' || x.state === 'skip' || x.state === 'aborted').length;
        const live = `进行中 ${doneN}/${its.length}${job.current ? ' · 当前：' + job.current : ''}`;
        confirm.progress = job.state === 'running'
          ? `${live}（每类 1–2 分钟，过程中请不要动浏览器）`
          : `已完成 ${doneN}/${its.length}（${its.filter(x => x.state === 'ok').length} 类已暂存｜${its.filter(x => x.state === 'skip').length} 类无单｜${its.filter(x => x.state === 'fail').length} 类失败）`;
        // 2026-12-14：进度同时打到外壳横幅 —— 确认框会在提交后立即关闭，只写 confirm.progress
        // 等于把 5–8 分钟的等待藏进一个看不见的地方（用户反馈「发起后什么提示都没有」）。
        try { updateTask('reimb.runAll', '一键发起四类 · ' + (job.state === 'running' ? live : '已完成，正在刷新列表')); } catch (e) { /* ignore */ }
      });
      /** 候选刷新的干跑：拉说明 + 当前计数 + 上次任务结果（中途换动作就丢弃结果） */
      async function loadInfo(current) {
        confirm.info = null; confirm.infoError = '';
        try {
          const d = await previewRefresh(confirm.key, confirm.withIssued);
          if (!current()) return;
          confirm.info = d;
        } catch (e) {
          if (current()) confirm.infoError = friendlyError(e);
        }
      }
      /** 勾/取消「同时回 OA 抓历史补足表」：说明文案与上次结果要跟着换，所以重新干跑 */
      async function toggleIssued() {
        if (confirm.busy) return;
        confirm.withIssued = !confirm.withIssued;
        await loadInfo(beginPreview());
      }
      function askPreview(key, list) { dry.key = key; dry.rows = (list || []).filter(Boolean); dry.open = true; }
      const dryTitle = computed(() => (dry.key && WRITES[dry.key] ? WRITES[dry.key].label : ''));
      const confirmLabel = computed(() => (confirm.key && WRITES[confirm.key] ? WRITES[confirm.key].label : ''));
      /** 2026-12-03：动作级说明（本地重算/运维动作不连外部系统，不能套用"将连接 NCC/易税/OA"的默认文案） */
      const confirmNote = computed(() => {
        const base = (confirm.key && WRITES[confirm.key] ? (WRITES[confirm.key].note || '') : '');
        // 2026-12-07 P5：一键四类的实时进度（轮询回调写入）—— 5–8 分钟的等待必须有可见反馈
        if (confirm.key === 'reimb.runAll' && confirm.progress) return confirm.progress + (base ? ' ' + base : '');
        // 2026-12-03 §2.2 批准实施：建批次勾选含低置信候选时提示（只提示不拦截，与 2.1 一致）
        if (confirm.key === 'transfer.batch' || confirm.key === 'reserve.batch') {
          const n = (confirm.rows || []).filter(r => r && r.confidence === 'low').length;
          if (n) return base + ` 含 ${n} 条低置信度候选（明细缺失/疑似重复/项目待确认），建议先核对再发起。`;
        }
        return base;
      });
      // 2026-12-09：加 certNo/cert_no——完税证明登记行的主键是纯数字 id，直接显示「2」没有意义
      const confirmTargets = computed(() => {
        // 2026-12-15：动作可带 target(row) 定制确认框里列的对象名（批量重新回写显示「账簿 年-期 第N号」）
        const tf = confirm.key && WRITES[confirm.key] && typeof WRITES[confirm.key].target === 'function' ? WRITES[confirm.key].target : null;
        return confirm.rows.map(r => String((tf && safe(() => tf(r), '')) || r.docNo || r.doc_no || r.invoice_no || r.voucher_no || r.certNo || r.cert_no || r.id || '')).filter(Boolean);
      });
      /** 2026-12-02：区分网关提交结果——submitted[].ok/skipped/error，不是简单的"成功/失败"二元状态 */
      function summarizeSubmit(results) {
        const r0 = results && results[0];
        if (!r0) return { text: '已提交', kind: 'ok' };
        // 2026-12-03 第 8 批修正：http.js#request 已经解包了信封（返回 j.data），所以本地写接口
        // 拿到的是业务对象本身、没有 .data；而网关提交返回的是 {data:{submitted:…}}。
        // 原来只认后者，导致本地动作一律落到"已提交"这句无信息量的兜底。
        const d = (r0.data && typeof r0.data === 'object') ? r0.data : r0;
        if (d.local) return { text: d.note || '本地动作已记录', kind: 'ok' };
        // 2026-12-07 P1：凭证关联动作返回的是 preview 形状（voucherId + blockers/written），
        // 没有 submitted 数组。blockers 非空＝后端明确判定"不能挂"、一次都没写，
        // 必须如实说"未写入 + 原因"，不能掉到下面的兜底分支报成功。
        if (d.voucherId != null && d.submitted === undefined) {
          const bs = (d.blockers || []).map(b => (b && (b.message || b.code)) || String(b)).filter(Boolean);
          if (d.written === true) return { text: d.unchanged ? '该单据已挂在本凭证上（未重复写入）' : '已保存到本工作台（未改动 NCC / 易税 / OA）', kind: 'ok' };
          if (d.unchanged === true) return { text: '状态未变：' + (bs.join('；') || '已经是目标状态'), kind: 'warn' };
          if (bs.length) return { text: '未写入：' + bs.join('；'), kind: 'warn' };
          return { text: '已保存到本工作台（未改动外部系统）', kind: 'ok' };
        }
        // 2026-12-14：本地「单据处置」返回体（verify-amount / exception-resolve / no-action）：
        //   { apply, oaId, docNo, label?, decision?, before, after, recalc|recalcPreview } —— 没有 submitted，
        //   落到最下面的通用分支会误报「未提交：没有可提交的目标」（用户 680 实测：定性其实已写库成功）。
        //   注意 exception-resolve 的预览只有 before、没有 after，别拿 after 当门 —— 用 before 判形。
        if (d.oaId != null && d.docNo && d.before && typeof d.before === 'object' && d.submitted === undefined) {
          const name = d.label || (WRITES[confirm.key] ? WRITES[confirm.key].label : '处置');
          if (d.apply === false) return { text: `检查通过（尚未保存）：${name}${d.note ? '｜' + d.note : ''}`, kind: 'warn' };
          //   优先 3.0 现算（recalcPreview）：legacy recalc 不认 carry/waived 的新放行口径，会显示成异常。
          const st = (d.recalcPreview && d.recalcPreview.byStatus) || (d.recalc && d.recalc.byStatus) || null;
          const stText = st
            ? '（状态重算：' + Object.keys(st).filter(k => st[k]).map(k => `${k} ×${st[k]}`).join('，') + '）'
            : '';
          const eff = (d.after && d.after.effect) ? '。' + d.after.effect : '';
          return { text: `已记录：${name}${d.note ? '｜' + d.note : ''}${stText}${eff}`, kind: 'ok' };
        }
        // 2026-12-03 第 8 批：候选刷新返回 {started:true,pid,hint} 或 {recomputed:true,counts,hint}
        if (d.started === true || d.recomputed === true) return { text: d.hint || '已开始', kind: 'ok' };
        // 2026-12-03 P9：手工添加候选返回 {apply,item,dryRun}；删除手工行返回 {removed,id}
        if (d.dryRun === true && d.item) return { text: `预演通过：${d.item.summary || ''}（未保存）`, kind: 'warn' };
        if (d.item && d.item.id) return { text: `已添加手工行：${d.item.summary || ''}（${(d.item.amountCents / 100).toFixed(2)} 元，${d.item.period || ''}）`, kind: 'ok' };
        if (d.found !== undefined && d.dryRun === true) return { text: '预演：该手工行存在，确认后删除', kind: 'warn' };
        if (d.found !== undefined && d.dryRun === false) return { text: d.found ? '已删除手工行（顺带清掉其人工标记）' : '该行不存在或已删除', kind: d.found ? 'ok' : 'warn' };
        // 2026-12-03 第 5 批：建批次返回 {apply,batchId,itemCount|docCount,totalText}，没有 submitted
        if (d.batchId != null && (d.itemCount != null || d.docCount != null)) {
          const n = d.itemCount != null ? d.itemCount : d.docCount;
          return { text: `已生成批次 ${d.batchId}：${n} 条，合计 ${d.totalText || ''}（下一步点「执行写入 OA」）`, kind: 'ok' };
        }
        // 2026-12-03 第 3 批：本地写（生成草稿）返回的是 {apply,count,draftNos,drafts}，没有 submitted，
        // 走下面的通用分支会误报"未提交：没有可提交的目标"，这里先按草稿形状认。
        if (Array.isArray(d.drafts) && d.count != null) {
          if (d.apply === false) return { text: `检查完成：${d.count} 张（尚未保存）`, kind: 'warn' };
          const nos = (d.draftNos || d.drafts.map(x => x && x.draftNo)).filter(Boolean);
          // 2026-12-23 一票多单（共票组）：后端自动并入同票组其他单据 → 提示里写明合并了哪几张
          const merged = (d.warnings || []).find(w => w && w.code === 'shared_invoice_merged');
          return { text: `已生成 ${d.count} 张草稿${nos.length ? '：' + nos.join('、') : ''}${merged ? '（' + merged.message + '）' : ''}`, kind: 'ok' };
        }
        // 2026-12-07 P5：发票上传——多文件逐个串行，结果按"识别出几张票"报，不是按"文件成功几个"
        if (d.key === 'invoices.uploadOaTicket' || d.key === 'invoices.uploadVoucherTicket') {
          const sub = d.submitted || [];
          const okN = sub.filter(s => s.ok).length;
          const bad = sub.filter(s => !s.ok);
          const head = `上传 ${d.files || sub.length} 个文件，成功 ${okN} 个，识别 ${d.invCount ?? 0} 张发票`;
          const conf = (d.conflicts || []).length ? '；已跳过 ' + (d.conflicts || []).length + ' 张属于其他项目的票' : '';
          const tail = (d.note ? '。' + d.note : '') + conf;
          if (bad.length) return { text: head + '；失败 ' + bad.map(x => x.label + '：' + (x.error || '')).join('；') + tail, kind: 'danger' };
          return { text: head + tail, kind: 'ok' };
        }
        // 2026-12-07 P5：一键四类——四类各自"已暂存/跳过/失败"，不能套用网关的「提交成功 N 条」，
        // 因为 OA 只暂存不提交（提交要用户自己核对大区经理/处理人后点）。
        if (d.key === 'reimb.runAll') {
          if (d.noop) return { text: d.note || '四类本轮都已发起，没有要跑的任务', kind: 'warn' };
          const sub = d.submitted || [];
          const oks = sub.filter(s => s.ok);
          const bad = sub.filter(s => !s.ok && !s.skipped);
          const sk = sub.filter(s => s.skipped);
          if (d.running) return { text: '任务仍在后台跑（超过 20 分钟未结束）。去 OA 看已建的暂存单，别重复发；本页刷新可继续看状态。', kind: 'warn' };
          const parts = [];
          if (oks.length) parts.push('已暂存 ' + oks.map(x => x.label + (x.pending
            ? '(待核对·未取到单号)'
            : (x.fdId ? `(fdId ${x.fdId}${x.docs != null ? '·' + x.docs + '张' : ''})` : ''))).join('、'));
          // 2026-12-14：跳过分两种——「本轮已发起」和「本轮无待汇总子单」，原因写出来，
          // 否则用户看到「跳过 差旅」还是不知道是已经发过还是根本没单。
          // 跨项目后一项可能 16 条，超过 4 条就折叠成「前 3 条 + 等 N 项」，别把 toast 撑爆。
          if (sk.length) {
            const one = x => x.label + (x.reason && x.reason !== '已跳过' ? '（' + x.reason + '）' : '');
            const txt = sk.length <= 4 ? sk.map(one).join('、') : sk.slice(0, 3).map(one).join('、') + ' 等 ' + sk.length + ' 项';
            parts.push('跳过 ' + txt);
          }
          if (bad.length) parts.push('失败 ' + bad.map(x => x.label + '：' + (x.error || '未知原因')).join('；'));
          const head = d.aborted ? '中途停了：' + (d.abortReason || '') + '；' : '';
          // 2026-12-14：有「已暂存但没取到单号」的项时，必须点名让人先去 OA 核对，
          // 否则光看「已暂存」会以为失败，再点一次就是重复建单。
          const pend = oks.filter(x => x.pending);
          const tail = pend.length
            ? '。注意：' + pend.map(x => x.label).join('、') + ' 已提交暂存但没取到单号（多半已生成草稿），先去 OA「我的流程」核对，别急着重发。'
            : (oks.length ? '。下一步：去 OA 逐个打开暂存单，核对大区经理/处理人后自己点提交。' : '');
          return { text: head + (parts.join('；') || '没有要跑的任务') + tail, kind: (bad.length || d.aborted) ? 'danger' : (pend.length ? 'warn' : 'ok') };
        }
        // 2026-12-09 税金板块：生成预缴草稿返回 {apply,draftNo,draftId,lines,…}、作废登记返回 {apply,id,changed}
        //   两者都没有 submitted，落到通用分支会被误报成「未提交：没有可提交的目标」。
        if (d.draftNo && d.draftId != null) {
          if (d.apply === false) return { text: `检查通过：将生成草稿（${(d.lines || []).length} 行，尚未保存）`, kind: 'warn' };
          const amt = d.totalDebitCents != null ? `（${(Number(d.totalDebitCents) / 100).toFixed(2)} 元）` : '';
          // 带上草稿期间：凭证草稿页签默认按业务期间落库，提示里点明期间可减少"找不到草稿"的困惑
          const per = d.period ? `，期间 ${d.period}` : '';
          return { text: `已生成草稿 ${d.draftNo}${amt}${per}，去「NCC 凭证 → 凭证草稿」核对后写入 NCC`, kind: 'ok' };
        }
        if (d.changed !== undefined && d.id != null && d.submitted === undefined) {
          if (d.apply === false) return { text: d.note || '检查通过：确认后才会作废（尚未保存）', kind: 'warn' };
          return { text: d.changed ? `已作废登记 #${d.id}` : (d.note || `登记 #${d.id} 未变化`), kind: d.changed ? 'ok' : 'warn' };
        }
        // 2026-12-10 形式发票真写：返回 {previewOnly:false, invoice, yishuiId, period, bookNo, costType, steps, …}
        //   票已建成并提交，按票号/易税 id/期间号/费用类型/各步状态回显，方便当场核对。
        if (d.previewOnly === false && d.invoice && d.yishuiId) {
          const ct = (d.costType && (d.costType.name || d.costType.id)) || '--';
          const steps = Array.isArray(d.steps) ? d.steps.map(s => s.step).join('→') : '';
          return { text: `已建票并提交：票号 ${d.invoice.no}｜易税编号 ${d.yishuiId}｜期间 ${d.period} 第 ${d.bookNo} 号｜费用类型 ${ct}｜抵扣额 ${d.deductionStatus || '--'} / 提交 ${d.bookKeepStatus || '--'}${steps ? '｜步骤 ' + steps : ''}`, kind: 'ok' };
        }
        // 2026-12-09 形式发票预演：返回 {previewOnly:true, project, amountText, invoice, costType, subject, period, bookNo, message}
        //   与上面同理，没有 submitted，落到通用分支会被误报"未提交"。
        if (d.previewOnly === true && d.invoice) {
          const ct = (d.costType && (d.costType.name || d.costType.id)) || '--';
          return { text: `检查通过（未建票）：${d.project && d.project.proName ? d.project.proName : ''} ${d.amountText} 元｜票号 ${d.invoice.no}｜期间 ${d.period} 第 ${d.bookNo} 号｜费用类型 ${ct}${d.subject && d.subject.code ? '｜科目 ' + d.subject.code : ''}`, kind: 'warn' };
        }
        const sub = d.submitted || [];
        // 2026-12-09：网关实时提交原本只回 status（verified/failed/…），没有 ok 字段，
        // 这里 filter(s=>s.ok) 恒为 0 → 「写入成功」也被报成「失败 1」。现在网关补了 ok，
        // 但前端仍按 status 兜一层，避免老网关/多步返回漏字段又误报失败。
        const isOk = s => s.ok === true || s.status === 'verified';
        const ok = sub.filter(isOk).length;
        const skipped = sub.filter(s => s.skipped).length;
        const failed = sub.length - ok - skipped;
        const blockerText = (d.blockers || []).length ? '；' + d.blockers.join('；') : '';
        if (!sub.length) return { text: '未提交：' + ((d.blockers || []).join('；') || '没有可提交的目标'), kind: 'warn' };
        if (ok && sub.filter(isOk).every(s => s.idempotent)) {
          return { text: `本次未发送：${ok} 条此前已写入成功（不会重复写入）`, kind: 'warn' };
        }
        if (ok && sub.filter(isOk).some(s => s.localStatus === 'failed')) {
          return { text: `已写入 ${ok} 条，但工作台本地记录没同步上（草稿 / NCC 号），请人工核对`, kind: 'danger' };
        }
        // 2026-12-11（用户：失败不能只报个数，要把原因写出来）：失败项逐条带 label + reason/error。
        if (failed > 0) {
          const reasons = sub.filter(s => !isOk(s) && !s.skipped)
            .map(s => (s.label ? s.label + '：' : '') + (s.error || s.reason || '没有返回原因（可在写入记录里查看）'))
            .filter(Boolean);
          return { text: '提交完成：成功 ' + ok + '，跳过 ' + skipped + '，失败 ' + failed + (reasons.length ? '。' + reasons.join('；') : '') + blockerText, kind: 'danger' };
        }
        // 全部被写前检查拦下：把网关给的具体原因原样说出（例：草稿已写入 NCC 不再重复写）
        if (!ok && skipped === sub.length) {
          const rs = sub.map(s => s.reason).filter(Boolean).join('；');
          return { text: '未写入：' + (rs || '写前检查未通过'), kind: 'warn' };
        }
        if (skipped > 0) return { text: '提交完成：成功 ' + ok + '，跳过 ' + skipped + '（见详情）' + blockerText, kind: 'warn' };
        return { text: '提交成功：' + ok + ' 条', kind: 'ok' };
      }
      async function doConfirm() {
        if (!confirm.open || confirm.busy) return;
        const w = WRITES[confirm.key] || {};
        // 建批次：金额必须逐字对上（后端也会拦，这里先拦一次避免无谓请求）
        if (confirm.needText && (!confirm.totalText || confirm.previewError || normMoney(confirm.text) !== normMoney(confirm.totalText))) {
          toast(`确认金额不符：请输入本批次合计 ${confirm.totalText || '（未取到，请取消后重试）'}（千位逗号、末尾 0 可省略）`, 'warn');
          return;
        }
        if (confirm.needInfo && confirm.infoError) { toast('读取刷新说明失败：' + confirm.infoError, 'danger'); return; }
        if (confirm.needInfo && !confirm.info) { toast('请先等待刷新说明加载完成', 'warn'); return; }
        if (confirm.needPreview) {
          if (confirm.planError) { toast('预演失败：' + confirm.planError, 'danger'); return; }
          if (!confirm.planReady) { toast('没有可生成的凭证（全部被阻断，见预演原因）', 'warn'); return; }
        }
        // 表单型（手工添加候选）：校验必须在 try 外——放在 try 里 return 时 finally 会把
        // confirm.open 关掉，错误提示根本来不及显示（2026-12-03 界面实测踩到）
        if (confirm.needForm) {
          if (!confirm.formReady) { toast(confirm.formError || '请先等待候选加载完成', 'warn'); return; }
          const cand = {};
          for (const f of confirm.fields) cand[f.k] = String(f.v || '').trim();
          confirm.formValues = cand;   // doConfirm 拼 body 时用（含 fc.body 类型映射）
          const miss = (FORM_CONFIRM[confirm.key].validate || (() => null))(cand);
          if (miss) { confirm.formError = miss; return; }
          confirm.formError = '';
        }
        // 处置型：核实必须写说明；定性里「无需发票/结转」必须写说明（ack 可空，与后端一致）
        if (confirm.needNote) {
          const mustNote = confirm.key === 'oa.verifyAmount' || !confirm.decisions || ['waived', 'deferred', 'carry'].includes(confirm.decision);
          if (mustNote && String(confirm.note || '').trim().length < 2) {
            toast('请填写说明（至少 2 个字）', 'warn');
            return;
          }
        }
        // 2026-12-23：人工核实统一面板校验（放在 try 外，否则 finally 关框看不到错误）
        if (confirm.needVerify) {
          const vc = confirm.vc; const o = vcCurrent.value;
          if (vc.error) { toast('读取诊断信息失败：' + vc.error, 'danger'); return; }
          if (!vc.ctx || !o) { toast('请先等待诊断信息加载完成', 'warn'); return; }
          if (!o.available) { toast(o.disabledReason || '当前裁定不适用', 'warn'); return; }
          if (o.needNote && String(confirm.note || '').trim().length < 2) {
            toast('请填写核实说明（至少 2 个字）', 'warn'); return;
          }
          if (vc.kind === 'verify_basis') {
            const cents = Math.round(Number(vc.basisCents) * 100);
            if (!(cents > 0)) { toast('请填写基准金额（大于 0，单位元）', 'warn'); return; }
          }
          if (vc.kind === 'fix_amount') {
            const cents = Math.round(Number(vc.amountYuan) * 100);
            if (!(cents > 0)) { toast('请填写修正后的单据金额（大于 0，单位元）', 'warn'); return; }
          }
          if (vc.kind === 'cancel' && !vc.decisionType) { toast('请选择要撤销的裁定', 'warn'); return; }
        }
        // 2026-12-07 P5：选文件型（发票上传）的校验也必须在 try 外——理由同上面 needForm：
        // finally 会关掉确认框，用户得重开重选（一选就是几十 MB 的文件，代价太大）。
        if (confirm.needFiles && confirm.fi.type !== 'form' && !pickedFiles.length) {
          toast(confirm.fileError || '请先选择 PDF 文件', 'warn');
          return;
        }
        // 2026-12-10 Q2：形式发票的校验也在 try 外（否则 finally 关框、错误看不见）
        if (confirm.needFiles && confirm.fi.type === 'form') {
          if (confirm.fi.error) { toast(confirm.fi.error, 'warn'); return; }
          const its = (confirm.fi.items || []).filter(i => i.on);
          if (!its.length) { toast('请至少勾选一张形式发票（或先在预演里核对金额）', 'warn'); return; }
          const zero = its.filter(i => !Number(i.amountYuan));
          if (zero.length) { toast('形式发票金额不能为 0（红字可填负数）', 'warn'); return; }
        }
        confirm.busy = true;
        // key0：await 期间用户可能又打开别的确认框，收尾提示/任务条必须认发起时的那个动作
        const key0 = confirm.key;
        // 2026-12-03 P9 §2.4：执行写入 OA / 填补足表是同步长请求（网关逐条回读+发送+校验），
        // 登记到全局，用户切走页签或关掉页签也能在外壳上看到"还在跑"。
        // 2026-12-08：表单发票抓取也是分钟级（每张 CDP 渲染 + 易税 OCR），登记到全局任务条
        // 2026-12-14：一键四类也是 5–8 分钟（四类串行跑 CDP），同样登记；key 固定，和
        //   setRunAllProgress 里的 updateTask('reimb.runAll') 对齐（该动作没有勾选行可拼）。
        const longKeys = new Set(['transfer.run', 'reserve.run', 'oa.grabTickets']);
        // 2027-01-02：全量重拉（从 NCC 重拉分录 · 全量）千张级约 10 分钟 —— 登记全局任务条（顶部横幅），
        // 确认框点完立即收起，完成时 toast + 弹结果面板；期间可继续用其他页面（与一键四类同一套体验）。
        const bgAllRefresh = key0 === 'vouchers.refreshPeriod' && String((confirm.formValues || {}).mode || '') === 'all';
        const taskKey = key0 === 'reimb.runAll' ? 'reimb.runAll'
          : (bgAllRefresh ? key0 : (longKeys.has(key0) ? `${key0}:${confirm.rows.map(r => r && r.id).join(',')}` : null));
        if (taskKey) {
          const n = confirm.rows.length;
          beginTask({ key: taskKey, label: key0 === 'reimb.runAll' ? '一键发起四类（准备中）'
            : (bgAllRefresh ? `${w.label || '执行'} · 全量（后台运行，完成后提示）`
              : `${w.label || '执行'}${n ? `（${n} 个批次）` : ''}`) });
          // 2027-01-02：全量重拉后台跑千张级，横幅只显示秒数等于看不见中间过程（用户实测反馈）——
          //   每 2 秒轮询后端进度接口，把「第 X/N 张 · 当前凭证」打进横幅；主请求返回后由 finally 清理。
          if (bgAllRefresh) {
            const timer = setInterval(async () => {
              if (confirm.busy !== true) { clearInterval(timer); return; }
              try {
                const s = await refreshPeriodStatus();
                if (!s || !s.running) return;   // 完成瞬间以 toast + 结果面板为准，横幅交给 finally 清
                updateTask(taskKey, `${w.label || '执行'} · ${Number(s.done) || 0}/${Number(s.total) || '?'} 张${s.current ? ' · 当前：' + s.current : ''}（已改 ${Number(s.changed) || 0}，失败 ${Number(s.failed) || 0}）`);
              } catch (e) { /* 轮询失败不打扰主流程 */ }
            }, 2000);
          }
        }
        // 2026-12-14：body 提到 try 外面 —— catch 里要拿它给「选成本科目后重发」留底，
        //   块级 let 在 catch 里访问不到（会 ReferenceError，选择框永远弹不出来）。
        let body = {};
        try {
          if (w.result === 'panel') { result.title = w.label || ''; result.note = w.note || ''; result.data = null; result.error = ''; result.loading = true; if (!bgAllRefresh) result.open = true; }
          body = confirm.needText ? { apply: true, confirm: String(confirm.text || '').trim(), ...(confirm.key === 'transfer.batch' && confirm.date ? { date: confirm.date } : {}) } : {};
          if (confirm.needForm) {
            // 表单型 = 用户已在确认框里核对过字段，直接 apply（后端默认干跑）
            // 2026-12-07 P1：字段交给 fc.body 做类型映射（金额元→分、下拉 '1'/'0'→布尔），
            // 不再一律转字符串——后端用 `b.exempt === false` 判撤销，传字符串 "false" 会被当成声明。
            const fc = FORM_CONFIRM[confirm.key] || {};
            const cand = confirm.formValues || {};
            body = { apply: true, ...(typeof fc.body === 'function' ? fc.body(cand) : cand) };
          }
          if (confirm.needPreview) body = { apply: true };
          // 2026-12-07 P5：选文件型（发票上传）—— files 原样传下去，base64 在发请求前才算
          if (confirm.needFiles) {
            body = confirm.fi.type === 'form'
              ? {
                apply: true, formType: 'form',
                ...(confirm.fi.date ? { date: confirm.fi.date } : {}),
                items: (confirm.fi.items || []).filter(i => i.on).map(i => ({
                  amountCents: Math.round(Number(i.amountYuan) * 100),
                  subjectCode: i.subjectCode || null, subjectName: i.subjectName || null,
                  subjectPath: i.subjectPath || null, summary: i.summary || null,
                })),
              }
              : { apply: true, files: pickedFiles };
          }
          // 2026-12-03 第 8 批：trigger:'ui' 是后端接管的闸门标记（缺它一律 403，防测试循环真抓 OA）
          if (confirm.needInfo) {
            body = { trigger: 'ui', apply: true };
            if (confirm.key === 'reserve.refresh' && confirm.withIssued) body.withIssued = true;
          }
          if (confirm.needNote) {
            body = { apply: true, note: String(confirm.note || '').trim() };
            if (confirm.decisions) body.decision = confirm.decision;
          }
          // 2026-12-23：人工核实统一裁定体（kind + 结构化依据；后端默认干跑，这里显式 apply）
          if (confirm.needVerify) {
            const vc = confirm.vc;
            body = { apply: true, kind: vc.kind, note: String(confirm.note || '').trim(), operator: 'web' };
            if (vc.kind === 'verify_basis') {
              body.basis = vc.basis || 'approved';
              body.basisCents = Math.round(Number(vc.basisCents) * 100);
              body.voucherNo = (vc.ctx && vc.ctx.vouchers && vc.ctx.vouchers[0] && vc.ctx.vouchers[0].voucherNo) || null;
            }
            if (vc.kind === 'fix_amount') body.amountCents = Math.round(Number(vc.amountYuan) * 100);
            if (vc.kind === 'cancel') body.decisionType = vc.decisionType;
          }
          // 2026-12-14：一键四类要等 5–8 分钟，确认框留着会像界面卡死。点确认即收起，
          // 进度改由顶部横幅（liveTasks）承载，结果以 toast 报 —— 面板关了也不丢反馈。
          if (key0 === 'reimb.runAll' || bgAllRefresh) confirm.open = false;
          const r = await performWrite(confirm.key, confirm.rows, body, writeInfo.value);
          if (w.result === 'panel') {
            result.data = (r && r[0]) || null; result.loading = false;
            const head0 = (r && r[0]) || {};
            if (bgAllRefresh) {
              // 2027-01-02：全量后台跑完 —— toast 通知（带后端汇总）+ 弹结果面板（改前/改后明细），不是干巴巴一句"已返回结果"
              result.open = true;
              const msg = String(head0.message || '');
              toast(`全量重拉完成${msg ? '：' + msg : ''}`, Number(head0.failed) ? 'warn' : 'ok', 30000);
            } else toast(String(w.label || '') + '：已返回结果', 'ok');
          }
          else {
            const s = summarizeSubmit(r);
            // 一键四类的结果是多行明细（哪类已暂存/无单/失败），5 秒看不完，给 30 秒
            const ms = key0 === 'reimb.runAll' ? 30000 : (s.kind === 'ok' ? 5000 : 12000);
            notify(s.text, s.kind, ms);
          }
          // 2026-12-09 所见即所得：生成草稿成功后就在当前页弹出这张草稿（分辨率单一：单张才弹，
          //   批量多张不打扰，提示里已列草稿号）。弹窗内可核对分录、改科目、点「写入 NCC」走同一确认框。
          const head = Array.isArray(r) ? r[0] : r;
          if (head && head.apply !== false) {
            const one = head.draftId || head.draft_id
              || (Array.isArray(head.drafts) && head.drafts.length === 1 ? (head.drafts[0] || {}).id : null);
            if (one) openDraftPop(one);
          }
          // P9 §2.1：候选刷新提交成功后通知进度条组件立即开始轮询（它自己会等到 done 再刷新列表）
          if (confirm.key === 'transfer.refresh') {
            try { window.dispatchEvent(new CustomEvent('wb:transfer-refresh-started')); } catch (e) { /* ignore */ }
            return;   // 后台任务：不等结果，列表等 done 事件再由组件触发 reload
          }
          // 2027-01-02：抓取我的沟通也是后台任务（抓 OA 列表→附件→OCR，约 4–40 秒）。提交返回时
          // 后台才刚开始跑，若立即 load 拿到的还是旧快照（用户反馈「重抓了我的沟通增量没进来」）。
          // 这里轮询后台状态，等 comm 任务结束再清缓存重载列表；期间用户点「刷新」也能立刻看到已写入的数据。
          if (confirm.key === 'transfer.comm') { pollCommRefresh(); return; }
          // 2026-12-10：写成功后先丢掉本模块所有缓存页签的数据，再强制重取当前页签。
          //   否则切回别的页签（load 走 cache 命中）看到的还是写之前的行 —— 典型表现就是
          //   「上传完发票，回凭证页那行还写着待上传发票」，非重开一次抽屉不可。
          clearCache();
          await load(true);
          // 2026-12-08：写成功后换掉抽屉里的行快照 —— 否则行级按钮的 when 用的还是旧状态，
          //   「生成凭证草稿」在已经生成过之后仍然挂着（用户反馈第 1 条）。
          refreshDrawer();
          // 2026-12-08：草稿弹窗在页面层之上，写成功后要让它自己重取（状态/NCC 号变了）。
          try { window.dispatchEvent(new CustomEvent('wb:write-done', { detail: { key: confirm.key } })); } catch (e) { /* ignore */ }
        } catch (e) {
          // 2026-12-14：分包「未归类」→ 不报错，弹成本科目选择框（选完 pickCost 带 subjectChoice 重发）
          // 2026-12-18：收工程款缺管理费比例 → needChoice.kind='input'，同样用这个框收集后重发
          if (hasNeedChoice(e)) {
            costChoice.open = true; costChoice.nc = e.needChoice;
            costChoice.key = key0; costChoice.rows = (confirm.rows || []).slice(); costChoice.body = body;
          } else if (w.result === 'panel') { result.error = friendlyError(e); result.loading = false; }
          else toast(friendlyError(e), e && (e.kind === 'readonly' || e.kind === 'blocked_local') ? 'warn' : 'danger');
        }
        finally {
          if (taskKey) endTask(taskKey);
          confirm.busy = false; confirm.open = false;
        }
      }

      // 2027-01-02：抓取我的沟通为后台任务。「抓取我的沟通」提交成功后轮询后台状态，
      // 等 comm 结束再清缓存重载本页（否则 POST 返回瞬间重载，后台还没抓完，看到的还是旧快照）。
      let commPollLeft = 0;
      function pollCommRefresh() {
        clearTimeout(commPollLeft);
        toast('已开始抓取我的沟通，完成后自动刷新本页…', 'info', 4000);
        let tries = 0;
        const tick = async () => {
          tries++;
          try {
            const d = await api.transfer.refreshStatus();
            const c = d && d.comm;
            if (c && c.running && tries < 240) { commPollLeft = setTimeout(tick, 1500); return; }
            if (c && c.state === 'failed') {
              toast('抓取我的沟通失败：' + (c.error || '原因见日志'), 'danger', 15000);
              return;
            }
            notify('我的沟通已更新，正在刷新列表…', 'ok', 5000);
            clearCache();
            await load(true);
            try { window.dispatchEvent(new CustomEvent('wb:write-done', { detail: { key: 'transfer.comm' } })); } catch (e) { /* ignore */ }
          } catch (e) {
            if (tries < 240) commPollLeft = setTimeout(tick, 1800);
          }
        };
        commPollLeft = setTimeout(tick, 1000);
      }

      /** 2026-12-14：分包「未归类」——用户选完成本科目后带 subjectChoice 重发生成。
       *  2026-12-18：input 型（如收工程款填上交公司管理费比例）→ 带 { [input.key]: 数值 } 重发。
       *  与 doConfirm 的成功收尾保持一致（提示 + 弹草稿 + 刷列表/抽屉），失败照实报。 */
      async function pickCost(value) {
        const c = { key: costChoice.key, rows: (costChoice.rows || []).slice(), body: costChoice.body || {} };
        const nc = costChoice.nc;
        costChoice.open = false; costChoice.nc = null;
        if (!c.key) return;
        const extra = (nc && nc.kind === 'input' && nc.input && nc.input.key)
          ? { [nc.input.key]: value }
          : { subjectChoice: value };
        try {
          const r = await performWrite(c.key, c.rows, { ...c.body, ...extra }, writeInfo.value);
          const s = summarizeSubmit(r);
          notify(s.text, s.kind, s.kind === 'ok' ? 6000 : 12000);
          const head = Array.isArray(r) ? r[0] : r;
          if (head && head.apply !== false) {
            const one = head.draftId || head.draft_id
              || (Array.isArray(head.drafts) && head.drafts.length === 1 ? (head.drafts[0] || {}).id : null);
            if (one) openDraftPop(one);
          }
          clearCache();
          await load(true);
          refreshDrawer();
          try { window.dispatchEvent(new CustomEvent('wb:write-done', { detail: { key: c.key } })); } catch (e) { /* ignore */ }
        } catch (e) {
          // 又回 needChoice（选项对不上/模板改过/比例仍缺）→ 重新弹出来，别静默吞掉
          if (hasNeedChoice(e)) {
            costChoice.open = true; costChoice.nc = e.needChoice;
            costChoice.key = c.key; costChoice.rows = c.rows; costChoice.body = c.body;
          }
          toast(friendlyError(e), 'danger');
        }
      }

      /** 2026-12-03 第 2 批：非写动作的页面按钮（如"导出未认证台账"），声明式注册，不新增写路径 */
      const pageActions = computed(() => (tab.value.actions || []).map(a => ({ ...a, label: a.label || '' })));
      async function runAction(a) {
        // 2026-12-07 P4：把当前勾选行一并交给动作（导出票面等按勾选范围执行）
        try { const out = await a.run(ctx(), selectedRows.value || []); if (out && out.text) toast(out.text, out.kind || 'ok'); }
        catch (e) { toast(friendlyError(e), 'danger'); }
      }

      /** 2026-12-08：抽屉底部只读动作（如「打开草稿」）——不走确认框、不写库，直接调页面声明的 run(row) */
      function runRowAction(a) {
        if (!drawer.row || !a) return;
        try { const out = a.run(drawer.row, ctx()); if (out && out.text) toast(out.text, out.kind || 'ok'); }
        catch (e) { toast(friendlyError(e), 'danger'); }
      }

      function onKey(e) {
        if (app.palette || !T.active.value) return;
        if (keyAction(e) === 'close') {
          if (dry.open) { dry.open = false; return; }
          if (confirm.open) { if (!confirm.busy) confirm.open = false; return; }
          if (drawer.open) closeDrawer();
        }
      }
      /** 2026-12-08：草稿弹窗里的「确认写入 NCC」派事件上来，走本页既有的确认框 + 网关。
       *  弹窗是组件自己的 DOM，拿不到这里的 askWrite，用事件解耦（与 wb:open-draft 同一套路）。 */
      function onWriteDraftEvent(e) {
        // 2026-12-10 修复（用户反馈）：window 级广播，每个常驻页签实例都挂着这个监听——
        // 在 OA 流程模块点「确认写入 NCC」时所有页签都会各自 askWrite 开确认框，非激活页签那份
        // 没人点也不会随写入关闭，切过去就是"写入弹窗还在"的幽灵框，再点还会重复写入。只认可见页签。
        if (!T.active.value) return;
        const id = e && e.detail && e.detail.id;
        if (id == null) return;
        askWrite('vouchers.writeDraft', [{ id, doc_no: (e.detail.draftNo || '') }]);
      }
      /** 2026-12-09：详情表里的行内动作（「解绑」）。DataTable 只广播行数据，
       *  映射写在 tab.cellLinks（write + 取参函数），这里负责开确认框并预选那一行。 */
      function onCellLink(e) {
        if (!T.active.value) return;   // 同上：窗口级广播只由可见页签处理
        const map = (tab.value && tab.value.cellLinks) || {};
        const l = e && e.detail ? map[e.detail.linkKey] : null;
        if (!l) return;
        // 2026-12-25：非写动作的行内链接（如「打印视图」下载 PDF）：映射里给 run(row, ctx)，直接执行、结果 toast 回显。
        if (l.run) {
          try {
            const out = l.run((e.detail && e.detail.row) || {}, ctx());
            if (out && typeof out.then === 'function') out.then(r => { if (r && r.text) toast(r.text, r.kind || 'ok'); }).catch(err => toast(friendlyError(err), 'danger'));
            else if (out && out.text) toast(out.text, out.kind || 'ok');
          } catch (err) { toast(friendlyError(err), 'danger'); }
          return;
        }
        if (!drawer.row) return;
        const row = e.detail.row || {};
        const val = l.arg ? l.arg(row) : null;
        if (val == null || val === '') { toast('这一行取不到要解绑的对象，请用底栏按钮手动选择', 'warn'); return; }
        askWrite(l.write, [drawer.row], { [l.argKey || 'id']: val });
      }
      // 2026-12-10：页签失活时收掉确认框 / 预演框（都是可重建的瞬态），
      // 避免切回来时看到上一轮残留的旧确认框；写入/草稿等业务数据不受影响。
      watch(() => T.active.value, on => { if (on) return; confirm.open = false; dry.open = false; });
      onMounted(() => window.addEventListener('keydown', onKey));
      onMounted(() => window.addEventListener('wb:write-draft', onWriteDraftEvent));
      onMounted(() => window.addEventListener('wb:cell-link', onCellLink));
      onBeforeUnmount(() => {
        closeDrawer();
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('wb:write-draft', onWriteDraftEvent);
        window.removeEventListener('wb:cell-link', onCellLink);
      });

      return { def, tabs, tabKey, tab, st, kpiKey, chipKey, chip2Key, kpis, lead, chips, chips2, rows, allRows: allRowsRaw, columns, pageWrites, rowWrites, rowActions, runRowAction, batchWrites, chipWrites, askChipWrite, sumLabel, errText, errState,
        viewDef, viewVal, onView, onChip2,
        drawer, detail, sections, dTitle, dCode, dMeta, openRow, focusRow, closeDrawer, drawerNextLabel, goDrawerNext, selectTab, onKpi, onChip, onChipDragStart, onChipDragOver, onChipDrop, onChipDragEnd, askWrite, askPreview, dry, dryTitle, confirm, confirmLabel, confirmNote, confirmTargets, doConfirm, toggleIssued, n0, fieldVisible, sourceWin, openSource, onPickFiles,
        vcCurrent, vcNeedNote, onVerifyKind, onVerifyBasis, vcMoney, vcSignedMoney,
        setInvoiceType, loadFormPlan, fiTotal, fiMoney,
        result, pageActions, runAction, draftPop, openDraftPop, costChoice, pickCost,
        load, selectedRows, ctx, app, pg, total, pages, countText, note, tableId, onPage, onSize, onSort, T, hasPeriod, period, chosen, pickPeriod };
    },
    template: `<div class="wb-page" :data-page="def.name" :data-drawer="drawer.open ? '1' : null" :data-drawer-wide="drawer.open && detail && detail.wide ? '1' : null" :data-period="hasPeriod ? '1' : null">
      <section class="wb-page__left">
        <div class="wb-page__bar">
          <nav v-if="tabs.length > 1" class="wb-tabs" role="tablist">
            <button v-for="t in tabs" :key="t.key" type="button" role="tab" class="wb-tab" :aria-selected="t.key === tabKey ? 'true' : 'false'" @click="selectTab(t.key)">{{ t.label }}</button>
          </nav>
          <p v-if="def.desc" class="wb-page__desc">{{ def.desc }}</p>
          <div class="wb-page__actions">
            <WriteButton v-for="w in pageWrites" :key="w.key" :label="w.label" @click="askWrite(w.key, [])" @preview="askPreview(w.key, [])" />
            <button v-for="a in pageActions" :key="a.label" type="button" class="wb-btn" @click="runAction(a)">{{ a.label }}</button>
            <button type="button" class="wb-btn" @click="load(true)">刷新</button>
          </div>
          <PeriodBar v-if="hasPeriod" class="wb-page__period" :value="period" :chosen="chosen" @pick="pickPeriod" />
        </div>
        <!-- 2026-12-03 P9：子视图可以带一条常驻横幅（候选生成进度条），组件对象直接挂在子视图的横幅字段上 -->
        <component v-if="tab.banner && st.data" :is="tab.banner" :data="st.data" @reload="load(true)" />
        <!-- 2026-12-15 层级：页签（一级·单据/税金）→ 范围（二级视图·未闭环/全部）→ 指标条（当前范围的汇总与状态分布）→ 筛选片。
             范围原先和流程类型筛选片挤在同一行、还排在指标条下面，分不清它是范围口径还是普通筛选；
             它决定指标条与列表的数据集，必须单独一行、在指标条之前。 -->
        <div v-if="viewDef" class="wb-scope" role="group" :aria-label="viewDef.label || '范围'">
          <span class="wb-scope__label">{{ viewDef.label || '范围' }}</span>
          <div class="wb-seg">
            <button v-for="o in viewDef.opts" :key="o.v" type="button" class="wb-seg__btn" :aria-pressed="viewVal === o.v ? 'true' : 'false'" @click="onView(o.v)">{{ o.label }}</button>
          </div>
        </div>
        <KpiBar v-if="st.data && (lead || kpis.length)" :lead="lead" :items="kpis" :active="kpiKey" @select="onKpi" />
        <div v-if="chips.length" class="wb-chips" role="group" aria-label="筛选">
          <span class="wb-chips__label">筛选</span>
          <button v-for="c in chips" :key="c.key" type="button" class="wb-chip" draggable="true" title="可拖动调整顺序" :aria-pressed="chipKey === c.key ? 'true' : 'false'" @click="onChip(c)" @dragstart="onChipDragStart(c, $event)" @dragover="onChipDragOver($event)" @drop="onChipDrop(c, $event)" @dragend="onChipDragEnd">{{ c.label }}<span v-if="c.count != null" class="wb-chip__n">{{ c.count }}</span></button>
          <span v-if="chipWrites.length" class="wb-chips__act">
            <WriteButton v-for="w in chipWrites" :key="w.key" :label="w.label" :primary="w.primary" @click="askChipWrite(w)" />
          </span>
        </div>
        <!-- 2026-12-08：第二维筛选片（与上面那行独立生效，例如 流程类型 × 我发起的/我接收的） -->
        <div v-if="chips2.length" class="wb-chips wb-chips--sub" role="group" aria-label="二次筛选">
          <button v-for="c in chips2" :key="c.key" type="button" class="wb-chip" :aria-pressed="chip2Key === c.key ? 'true' : 'false'" @click="onChip2(c)">{{ c.label }}<span v-if="c.count != null" class="wb-chip__n">{{ c.count }}</span></button>
        </div>
        <p v-if="note" class="wb-page__note">{{ note }}</p>
        <PageState v-if="st.loading && !st.data" state="loading" />
        <PageState v-else-if="st.error" :state="errState" :message="errText" :code="(st.error && st.error.code) || ''" :on-retry="() => load(true)" />
        <template v-else-if="st.data">
          <component v-if="tab.component" :is="tab.component" :data="st.data" :ctx="ctx()" @open="openRow" @reload="load(true)" />
          <template v-else-if="tab.kind === 'kv'"><KeyValue :data="tab.rows ? tab.rows(st.data) : st.data" :raw="!!tab.raw" /></template>
          <template v-else>
            <DataTable :rows="rows" :columns="columns" :row-key="tab.rowKey || null" :table-id="tableId" :selectable="batchWrites.length > 0"
              keyboard :active-key="drawer.key" :server-sort="!!tab.paged" :progressive="!!tab.progressive" :count-text="countText" :loading="st.loading"
              :row-note="tab.rowNote || null"
              :row-selectable="tab.rowSelectable || null"
              :sum-of="tab.sumOf || null" :sum-label="sumLabel"
              @open="openRow" @focus-row="focusRow" @selection="selectedRows = $event" @sort="onSort">
              <template #batch="{ selected }"><WriteButton v-for="w in batchWrites" :key="w.key" :label="w.label" @click="askWrite(w.key, selected)" @preview="askPreview(w.key, selected)" /></template>
            </DataTable>
            <Pager v-if="tab.paged" :page="pg.page" :page-size="pg.pageSize" :total="total" :pages="pages" :loading="st.loading" @page="onPage" @size="onSize" />
          </template>
        </template>
      </section>
      <DetailDrawer :open="drawer.open" :title="dTitle" :code="dCode" :meta="dMeta" :loading="drawer.loading" :error="drawer.error" :next-label="drawerNextLabel" @close="closeDrawer" @next="goDrawerNext">
        <DetailBody :sections="sections" />
        <template #actions><WriteButton v-for="w in rowWrites" :key="w.key" :label="w.label" :primary="w.primary" @click="askWrite(w.key, [drawer.row])" @preview="askPreview(w.key, [drawer.row])" /><button v-for="a in rowActions" :key="a.key" type="button" class="wb-btn" @click="runRowAction(a)">{{ a.label }}</button></template>
        <WriteButton v-if="tab.sourceOf && drawer.row" label="看原表" @click="openSource(drawer.row.id)" />
      </DetailDrawer>
      <ConfirmPanel :open="confirm.open" :title="confirmLabel" :action-label="confirmLabel" :targets="confirmTargets" :busy="confirm.busy" :note="confirmNote" @confirm="doConfirm" @cancel="confirm.open = false">
        <template #extra>
          <div v-if="confirm.needForm" class="wb-confirm__extra">
            <div class="wb-confirm__grid">
              <label v-for="f in confirm.fields" :key="f.k" v-show="fieldVisible(f)" class="wb-confirm__field" :class="{ 'wb-confirm__field--wide': f.searchable }">
                <span>{{ f.label }}</span>
                <!-- 2026-12-11：候选多且要能搜的字段走可搜索下拉（组件目录里的搜索选择器） -->
                <SearchSelect v-if="f.searchable" :model-value="f.v" :opts="f.opts || []" :remote="f.remote"
                  :placeholder="f.ph || '输入关键字搜索'" :empty-text="f.emptyText || '没有匹配的候选'"
                  @update:model-value="v => f.v = v" />
                <select v-else-if="f.opts" v-model="f.v" class="wb-confirm__input">
                  <option value="" disabled>{{ f.ph || '请选择' }}</option>
                  <option v-for="o in f.opts" :key="o.v" :value="o.v">{{ o.label }}</option>
                </select>
                <input v-else v-model="f.v" class="wb-confirm__input" :type="f.type || 'text'" autocomplete="off" :placeholder="f.ph">
              </label>
            </div>
            <p v-if="confirm.formError" class="wb-confirm__err">{{ confirm.formError }}</p>
          </div>
          <div v-if="confirm.needFiles" class="wb-confirm__extra">
            <!-- 2026-12-10 Q2：发票类型（正式 = 上传 PDF 走易税识别票面；形式 = 按凭证成本费用科目推导金额建 T0 票） -->
            <div class="wb-confirm__opts" role="radiogroup" aria-label="发票类型">
              <label class="wb-confirm__opt">
                <input type="radio" value="normal" :checked="confirm.fi.type === 'normal'" @change="setInvoiceType('normal')"> 正式发票（上传 PDF，易税识别票面）
              </label>
              <label class="wb-confirm__opt">
                <input type="radio" value="form" :checked="confirm.fi.type === 'form'" @change="setInvoiceType('form')"> 形式发票（按成本费用科目推算金额，在易税里建票）
              </label>
            </div>
            <template v-if="confirm.fi.type === 'normal'">
              <label class="wb-confirm__field">
                <span>选择 PDF 文件（可多选，一票一页）*</span>
                <input class="wb-confirm__input" type="file" accept="application/pdf,.pdf" multiple @change="onPickFiles">
              </label>
              <p v-if="confirm.fileText" class="wb-confirm__sum">{{ confirm.fileText }}</p>
              <p v-if="confirm.fileError" class="wb-confirm__err">{{ confirm.fileError }}</p>
            </template>
            <template v-else>
              <p v-if="confirm.fi.loading" class="wb-confirm__sum">正在按所挂凭证的成本费用科目推导补票方案…</p>
              <p v-else-if="confirm.fi.error" class="wb-confirm__err">{{ confirm.fi.error }}</p>
              <template v-else-if="confirm.fi.plan">
                <p class="wb-confirm__sum">{{ confirm.fi.hint }}</p>
                <p class="wb-confirm__sum">
                  开票日期 <input v-model="confirm.fi.date" class="wb-confirm__input wb-confirm__input--date-inline" type="date" aria-label="开票日期">
                  <span v-if="confirm.fi.plan.invoiceCode">　票号按 {{ confirm.fi.date }} 顺延（{{ confirm.fi.plan.invoiceCode }} 起）</span>
                </p>
                <table class="wb-confirm__lines">
                  <tbody>
                    <tr v-for="(it, i) in confirm.fi.items" :key="i">
                      <td><input type="checkbox" v-model="it.on" aria-label="是否生成"></td>
                      <td class="mono">{{ it.subjectCode }}</td>
                      <td>{{ it.subjectName }}</td>
                      <td><input v-model="it.amountYuan" class="wb-confirm__input wb-confirm__input--amount" inputmode="decimal" aria-label="金额（元）"></td>
                      <td>{{ it.summary }}</td>
                    </tr>
                  </tbody>
                </table>
                <p class="wb-confirm__sum">合计 <b>{{ fiMoney(fiTotal()) }}</b> 元（勾选 {{ confirm.fi.items.filter(i => i.on).length }} 张）</p>
                <p class="wb-confirm__sum">建票后会自动登记、挂到本单据、同步到项目并算抵扣额；形式发票税额为 0，抵扣额仍需在易税里计算一次。</p>
                <button type="button" class="wb-btn" @click="loadFormPlan">重新推导</button>
              </template>
            </template>
          </div>
          <div v-if="confirm.needInfo" class="wb-confirm__extra">
            <p v-if="confirm.infoError" class="wb-confirm__err">读取失败：{{ confirm.infoError }}</p>
            <template v-else-if="confirm.info">
              <p class="wb-confirm__sum">{{ confirm.info.hint }}</p>
              <p v-if="confirm.info.current && confirm.info.current.counts" class="wb-confirm__sum">
                当前：待发 <b>{{ n0(confirm.info.current.counts.pending) }}</b> / 已发起 {{ n0(confirm.info.current.counts.issued) }} / 跳过 {{ n0(confirm.info.current.counts.skipped) }}
                <span v-if="confirm.info.current.generatedAt">（候选生成于 {{ confirm.info.current.generatedAt }}）</span>
              </p>
              <label v-if="confirm.key === 'reserve.refresh'" class="wb-confirm__opt">
                <input type="checkbox" :checked="confirm.withIssued" @change="toggleIssued"> 同时回 OA 抓历史补足表（约 10 秒）
              </label>
              <p v-if="confirm.info.last" class="wb-confirm__plantitle">
                上次：<span class="wb-confirm__tag" :data-ok="confirm.info.last.state === 'done' ? '1' : '0'">{{ confirm.info.last.state === 'done' ? '成功' : confirm.info.last.state === 'running' ? '运行中' : '失败' }}</span>
                {{ confirm.info.last.startedAt }}<span v-if="confirm.info.last.ms">，耗时 {{ Math.round(confirm.info.last.ms / 1000) }} 秒</span>
                <span v-if="confirm.info.last.currentStep">（第 {{ confirm.info.last.stepIndex || 1 }}/{{ confirm.info.last.stepCount || 1 }} 步：{{ confirm.info.last.currentStep }}）</span>
                <span v-if="confirm.info.last.error">：{{ confirm.info.last.error }}</span>
                <span v-if="confirm.info.last.result && confirm.info.last.result.copied">；已更新 {{ confirm.info.last.result.copied.map(c => c.name).join('、') }}</span>
              </p>
              <p v-else class="wb-confirm__plantitle">上次：还没有刷新记录（本次是第一次）。</p>
            </template>
            <p v-else class="wb-confirm__sum">读取中…</p>
          </div>
          <div v-if="confirm.needPreview" class="wb-confirm__extra wb-confirm__extra--plan">
            <p v-if="confirm.planError" class="wb-confirm__err">检查失败：{{ confirm.planError }}</p>
            <template v-else>
              <p class="wb-confirm__sum">可生成 <b>{{ confirm.planReady }}</b> 张，阻断 <b>{{ confirm.planBlocked }}</b> 条。生成后只落凭证草稿，写 NCC 仍在凭证页操作。</p>
              <div v-for="(p, i) in confirm.plans" :key="i" class="wb-confirm__plan">
                <p class="wb-confirm__plantitle"><span class="wb-confirm__tag" :data-ok="p.ok ? '1' : '0'">{{ p.ok ? '可生成' : '阻断' }}</span>{{ p.title }} · {{ p.template }}</p>
                <ul v-if="!p.ok" class="wb-confirm__blockers"><li v-for="(b, j) in p.blockers" :key="j">{{ b }}</li></ul>
                <table v-else class="wb-confirm__lines">
                  <tbody><tr v-for="(l, j) in p.lines" :key="j">
                    <td class="wb-confirm__side">{{ l.side }}</td>
                    <td class="mono">{{ l.subjectCode }}</td>
                    <td>{{ l.subjectName }}</td>
                    <td class="num">{{ l.amount }}</td>
                  </tr></tbody>
                </table>
              </div>
            </template>
          </div>
          <div v-if="confirm.needVerify" class="wb-confirm__extra">
            <p v-if="confirm.vc.loading" class="wb-confirm__sum">正在读取单据诊断信息…</p>
            <p v-else-if="confirm.vc.error" class="wb-confirm__err">读取失败：{{ confirm.vc.error }}</p>
            <template v-else-if="confirm.vc.ctx">
              <div class="wb-confirm__sum">
                <b>{{ confirm.vc.ctx.docNo }}</b>　当前状态：{{ confirm.vc.ctx.statusLabel }}<br>
                单据金额：<b>{{ vcMoney(confirm.vc.ctx.amount.cents) }}</b> 元（来源：{{ confirm.vc.ctx.amount.sourceLabel }}）
                　发票 {{ confirm.vc.ctx.invoices.length }} 张，合计 <b>{{ vcMoney(confirm.vc.ctx.invoiceTotalCents) }}</b> 元
                　差额：<b>{{ vcSignedMoney(confirm.vc.ctx.diff.cents) }}</b> 元
                <span v-if="confirm.vc.ctx.diff.direction === 'short'">（票少于单据）</span>
                <span v-else-if="confirm.vc.ctx.diff.direction === 'over'">（票多于单据）</span>
                <span v-else-if="confirm.vc.ctx.diff.direction === 'equal'">（票单一致）</span>
              </div>
              <p v-if="confirm.vc.ctx.sharedGroup" class="wb-confirm__sum">
                共票组：{{ confirm.vc.ctx.sharedGroup.docs.length }} 张单据共用 {{ confirm.vc.ctx.sharedGroup.invoiceCount }} 张发票，按组合计比对（单据净额合计 {{ vcMoney(confirm.vc.ctx.sharedGroup.oaNetSumCents) }} 元，发票合计 {{ vcMoney(confirm.vc.ctx.sharedGroup.invoiceSumCents) }} 元）
              </p>
              <p v-if="confirm.vc.ctx.vouchers.length" class="wb-confirm__sum">
                凭证：<span v-for="(v, i) in confirm.vc.ctx.vouchers" :key="v.id">{{ i ? '、' : '' }}{{ v.fiscalYear }}-{{ v.period }} 第 {{ v.voucherNo }} 号（占用 {{ vcMoney(v.allocationCents != null ? v.allocationCents : v.debitCents) }} 元）</span>
              </p>
              <p v-if="confirm.vc.ctx.drafts.length" class="wb-confirm__sum">
                草稿：<span v-for="(d, i) in confirm.vc.ctx.drafts" :key="d.id">{{ i ? '、' : '' }}{{ d.draftNo }}（{{ vcMoney(d.totalDebitCents) }} 元）</span>
              </p>
              <p v-if="confirm.vc.ctx.failedChecks.length" class="wb-confirm__sum">
                未通过校验：{{ confirm.vc.ctx.failedChecks.map(x => x.label).join('、') }}
              </p>
              <p v-if="confirm.vc.ctx.exceptions.length" class="wb-confirm__sum">
                未决异常：{{ confirm.vc.ctx.exceptions.map(x => x.reason || x.type).join('；') }}
              </p>
              <div class="wb-confirm__opts" role="radiogroup" aria-label="核实结论">
                <label v-for="o in confirm.vc.ctx.options" :key="o.kind" class="wb-confirm__opt">
                  <input type="radio" :value="o.kind" v-model="confirm.vc.kind" :disabled="!o.available" @change="onVerifyKind">
                  {{ o.label }}<span v-if="!o.available">（{{ o.disabledReason }}）</span>
                </label>
              </div>
              <template v-if="vcCurrent">
                <p class="wb-confirm__sum">{{ vcCurrent.description }}</p>
                <template v-if="confirm.vc.kind === 'verify_basis'">
                  <label class="wb-confirm__field">
                    <span>以哪一方为准 *</span>
                    <select v-model="confirm.vc.basis" class="wb-confirm__input" @change="onVerifyBasis">
                      <option value="voucher">凭证（按凭证分摊 / 记账额）</option>
                      <option value="approved">实际批准额</option>
                      <option value="invoice">发票合计</option>
                    </select>
                  </label>
                  <label class="wb-confirm__field">
                    <span>基准金额（元）*</span>
                    <input v-model="confirm.vc.basisCents" class="wb-confirm__input" inputmode="decimal" autocomplete="off" aria-label="基准金额">
                  </label>
                </template>
                <label v-if="confirm.vc.kind === 'fix_amount'" class="wb-confirm__field">
                  <span>修正后的单据金额（元）*　当前 {{ vcMoney(confirm.vc.ctx.amount.cents) }} 元</span>
                  <input v-model="confirm.vc.amountYuan" class="wb-confirm__input" inputmode="decimal" autocomplete="off" aria-label="修正后单据金额">
                </label>
                <label v-if="confirm.vc.kind === 'cancel'" class="wb-confirm__field">
                  <span>撤销哪一条裁定 *</span>
                  <select v-model="confirm.vc.decisionType" class="wb-confirm__input">
                    <option v-for="d in vcCurrent.cancelTypes" :key="d.decisionType" :value="d.decisionType">{{ d.label }}{{ d.note ? '（' + d.note + '）' : '' }}</option>
                  </select>
                </label>
                <p v-if="vcCurrent.impact" class="wb-confirm__sum">
                  影响预览：{{ vcCurrent.impact.effect }}<span v-if="vcCurrent.impact.canGenerateVoucher">；处理后即可生成凭证草稿</span>
                </p>
                <p v-if="confirm.vc.ctx.decisions.length" class="wb-confirm__sum">
                  当前生效裁定：<span v-for="(d, i) in confirm.vc.ctx.decisions" :key="d.decisionType">{{ i ? '、' : '' }}{{ d.label }}{{ d.note ? '（' + d.note + '）' : '' }}</span>
                </p>
                <label v-if="vcNeedNote" class="wb-confirm__field">
                  <span>核实说明（必填，至少 2 个字）</span>
                  <input v-model="confirm.note" class="wb-confirm__input" autocomplete="off" placeholder="如：凭证按实际批准额记账无误；差额 0.01 为尾差" aria-label="核实说明">
                </label>
                <label v-if="!vcNeedNote" class="wb-confirm__field">
                  <span>备注（可空）</span>
                  <input v-model="confirm.note" class="wb-confirm__input" autocomplete="off" placeholder="可写一句依据备查" aria-label="备注">
                </label>
              </template>
            </template>
          </div>
          <div v-if="confirm.needNote" class="wb-confirm__extra">
            <div v-if="confirm.decisions" class="wb-confirm__opts" role="radiogroup" aria-label="处置口径">
              <label v-for="o in confirm.decisions" :key="o.key" class="wb-confirm__opt">
                <input type="radio" :value="o.key" v-model="confirm.decision"> {{ o.label }}
              </label>
            </div>
            <label class="wb-confirm__field">
              <span>{{ confirm.noteHint }}</span>
              <input v-model="confirm.note" class="wb-confirm__input" autocomplete="off" :placeholder="confirm.notePlaceholder" aria-label="说明">
            </label>
          </div>
          <div v-if="confirm.needText" class="wb-confirm__extra">
            <p v-if="confirm.previewError" class="wb-confirm__err">检查失败：{{ confirm.previewError }}</p>
            <template v-else>
              <label v-if="confirm.key === 'transfer.batch'" class="wb-confirm__field wb-confirm__field--date">
                <span>发起日期（默认今天；OA 表单会按它填）</span>
                <input v-model="confirm.date" class="wb-confirm__input" type="date" aria-label="发起日期">
              </label>
              <p class="wb-confirm__sum">本批次{{ confirm.itemText ? '共 ' + confirm.itemText + '，' : '' }}合计 <b>{{ confirm.totalText || '读取中…' }}</b>（尚未生成文件、尚未保存）</p>
              <label class="wb-confirm__field">
                <span>确认生成时请逐字输入上面的合计金额</span>
                <input v-model="confirm.text" class="wb-confirm__input" inputmode="decimal" autocomplete="off" placeholder="例如 12345.67" aria-label="本批次合计金额">
              </label>
            </template>
          </div>
        </template>
      </ConfirmPanel>
      <SourceViewer :win="sourceWin" @close="sourceWin.open = false" />
      <ResultPanel :open="result.open" :title="result.title" :note="result.note" :data="result.data" :error="result.error" :loading="result.loading" @close="result.open = false" />
      <DryRunPanel :open="dry.open" :write-key="dry.key" :title="dryTitle" :rows="dry.rows" @close="dry.open = false" />
      <!-- 生成草稿后就地弹出核对与写入 -->
      <DraftModal v-if="draftPop.open" :draft-id="draftPop.id" :on-close="() => (draftPop.open = false)" />
      <!-- 分包「未归类」：让用户指定成本科目后再生成（不替用户猜科目） -->
      <CostChoiceModal v-if="costChoice.open" :need-choice="costChoice.nc" :on-pick="pickCost" :on-close="() => (costChoice.open = false)" />
    </div>`,
  };
}
