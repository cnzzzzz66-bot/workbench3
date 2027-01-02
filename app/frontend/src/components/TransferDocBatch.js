// 待发转账 · 单据化批次发起（P10 §2.4，2026-12-06，v2 按用户反馈重做）：以单据为主体
// （和委托付款 EntrustPay.js 同一个模式：点单据主行展开，看到的是这张单据内部拆给各个项目的
// 明细行），不是先按板块分组再看单据——同一张「社保分流情况表」常常同时含松岭/梅园/枫林/竹溪
// 多个项目的分项数据，拆散分组看会把本该一起核对的东西拆到四处。
// 结构：单据列表（去重，不分板块）→ 点开展开行（归类到板块的行，按板块标签标注项目归属，
// 月份、摘要可见）→ 勾选 → 底部悬浮工具条 → 确认框逐字输入合计 → 批次结果区。
// 挂载方式：Transfer.js 的 tab.component，data/ctx 由 _page.js 框架传入（load: () =>
// api.transfer.docs()），reload 事件触发父级刷新。
// 2026-12-18 用户第 2 条：页面骨架改成与 DataTable 页面同款——.wb-table-wrap /
// .wb-table-tools / .wb-table-scroll 包住表格（圆角边框、表头吸顶、横向滚动只发生在框内），
// 展开行不再被 .wb-table td 的 nowrap/overflow 裁掉，展开/折叠两态用底色+箭头+内嵌面板区分。
import { reactive, computed, onMounted, onBeforeUnmount, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, toast, notify } from '../stores/app.js';
import BatchConfirm from './BatchConfirm.js';

const money = (c) => (c == null ? '--' : (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));
// 确认文本归一化（2027-01-02 用户反馈）：千位逗号、空格、¥ 符号、末尾 0 都可忽略；
// 后端用 toFixed(2) 无千位符比较，这里两边统一成同一种写法再比，非法返回 null
const normMoney = (s) => {
  const t = String(s == null ? '' : s).replace(/[,\s，¥￥]/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t).toFixed(2);
};

// 2.1 buildCsv 的「款项类别」口径：按单据类型推一个默认值，人工可在明细行改摘要但类别不单独改
// （和旧候选批次一致，类别只影响 OA 表单的下拉选项，不是财务口径的强约束）。
const KIND_OF = { SBFL: '社保费', GZ: '工资', 'GZ-LABOR': '工资', FUEL: '车辆燃油', LEASE: '车辆租赁', TRAVEL: '差旅', XCC: '差旅' };
// 合并发起时可选款项类别（OA 表单下拉；默认取所选第一行的类别）
const KIND_LIST = ['社保费', '工资', '车辆燃油', '车辆租赁', '差旅', '其他'];
// 凭证草稿状态文案走状态字典（不写死）；未知状态退回「已生成凭证」
const draftWord = v => ((app.labels && app.labels.draftStatus && app.labels.draftStatus[v && v.draftStatus]) || '已生成凭证');

// 2027-01-02：工资社保筛选片（与 OA 单据页签的流程类型筛选片同款）——按单据类型归四类：
// 工资 = 工资单；社保 = 社保分流表；车辆 = 车辆燃油 + 车辆租赁；携程对公 = 携程对公分摊表。
export const TRANSFER_TYPE_CHIPS = [
  { key: 'tt:gz', label: '工资', types: ['GZ', 'GZ-LABOR'] },
  { key: 'tt:sbfl', label: '社保', types: ['SBFL'] },
  { key: 'tt:vehicle', label: '车辆', types: ['FUEL', 'LEASE'] },
  { key: 'tt:xcc', label: '携程对公', types: ['XCC'] },
];

// 2026-12-06 用户反馈：展开明细行不能只显示合计金额，分项数据也要体现（如社保分流表的
// 养老/医疗/公积金/失业/工伤）。detail 字段的真实形状来自 transferDocs.js 的
// parseSbflRows/parseFuelRows/parseLeaseRows（单位是元，这里转成分再统一用 money() 格式化）。
function extOf(r) {
  const d = (r && r.detail) || {};
  const f = (x) => (x == null ? '--' : money(Math.round(Number(x) * 100)));
  switch (r && r.type) {
    case 'SBFL': return `养老 ${f(d.pension)} ｜ 医疗 ${f(d.medical)} ｜ 公积金 ${f(d.fund)} ｜ 失业 ${f(d.unemployment)} ｜ 工伤 ${f(d.injury)}${d.maternity != null ? ' ｜ 生育 ' + f(d.maternity) : ''}`;
    case 'GZ': {
      // 2027-01-02 用户口径：工资单第二行显示记账所需数据（同社保行），应发/实发/代扣各项
      const bits = [
        `应发 ${f(d.gross)}`, `实发 ${f(d.net)}`,
        `养老 ${f(d.pension)}`, `医疗 ${f(d.medical)}`, `失业 ${f(d.unemp)}`,
        `公积金 ${f(d.fund)}`, `个税 ${f(d.tax)}`,
      ];
      if (d.tx) bits.push(`通讯 ${f(d.tx)}`);
      if (d.life) bits.push(`生活费 ${f(d.life)}`);
      if (d.bt) bits.push(`电脑补助 ${f(d.bt)}`);
      if (d.gross == null && d.net == null && d.pension == null) return `发工资单（${d.file || '明细见原表'}）`;
      return bits.join(' ｜ ');
    }
    case 'FUEL': return `${d.plate || ''} ${d.driver || ''} 燃油 ${f(d.fuel)} ＋ 通行 ${f(d.etc)}`;
    case 'LEASE': return `${d.mgr || ''} ${d.rentDate || ''}`;
    default: return '';
  }
}

export default {
  name: 'TransferDocBatch',
  components: { BatchConfirm },
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      busy: false, confirmOpen: false, confirmText: '',
      // 2027-01-02 用户要求：多行可「分别发起」（每行一张单）或「合并发起」（同项目多行合成 1 张单）
      confirmRows: [], confirmMode: 'separate', mergeSummary: '', mergeMonth: '', mergeKind: '其他',
      voucherRows: [],   // 本次凭证预演对应的行快照（行内「生成凭证」与勾选批量共用）
      batch: null, polling: false, pollLeft: 0,
      issueDate: '', history: [], historyOpen: false, historyLoading: false,
      historyDetail: {}, historyDetailLoading: {},
      taken: new Set(),    // 已在某个批次里「成功暂存」过的行 key（docKey#rowIndex），不可再勾选
      verifyBusy: {},      // 批次 id → 正在核对 OA 草稿
      vouchered: new Map(), // 已生成凭证的行 key → {draftId, draftNo}（独立于 taken，发起转账和生成
      // 凭证是两件不冲突的事：一行可以先发起再生成凭证，也可以先生成凭证再发起，顺序不限）
      voucherBusy: false, voucherPreview: null, voucherPreviewOpen: false,
    });
    const sel = reactive({ keys: [] });            // 已勾选的行 key（docKey#rowIndex）
    const edit = reactive({ summary: {} });        // 行上可改的摘要文案
    const open = reactive({ docs: {}, inited: false });
    // 2027-01-02 用户要求：展开明细后可手动加一行（工作台没识别到的明细，如工资单 OCR 折行丢了/项目没进词典）。
    // 2027-01-02 晚用户反馈「刷新网页手动加的竹溪 1833.61 消失了」→ 改为后端持久化：
    // 后端 localwrite/transferManualRows.js 写 data/oa/transfer_manual_rows.json，聚合层 transferDocs.js
    // 把同一文件里的行追加到单据 rows 末尾（manual:true）；这里 manual.byDoc 只是可编辑副本，初始化自
    // props.data.docs[].rows（manual 行），每次增删改防抖保存回 POST /api/transfer/docs/manual-rows。
    const manual = reactive({ byDoc: {} });
    const savingDoc = reactive({});                // docKey → 正在保存手动行
    const saveTimers = {};
    const boards = computed(() => (((props.data && props.data.books) || []).filter(b => b.issueable !== false)));

    // 从后端聚合数据回填手动行（刷新页面 / 批次完成 reload 后恢复）；keep 里的单据本地正在保存中，
    // 保留本地副本，避免 reload 回来的旧数据把刚敲的最后一下盖掉
    function syncManual(keep) {
      const next = {};
      for (const d of ((props.data && props.data.docs) || [])) {
        const list = (d.rows || []).filter(r => r.manual).map(r => ({
          boardKey: r.boardKey || '', name: r.name || '',
          amountCents: Number(r.amountCents) || 0,
          amountYuan: r.amountCents ? String(Number(r.amountCents) / 100) : '',
          summary: r.summaryHint || '', monthHint: r.monthHint || '',
        }));
        if (list.length) next[d.docKey] = list;
      }
      if (keep) for (const k of keep) { if (manual.byDoc[k]) next[k] = manual.byDoc[k]; }
      manual.byDoc = next;
    }

    // 单据为主体：docs[] 本身就是去重后的单据清单（P10 §2.3 第一层已做过 D1/D2 去重），这里只
    // 挑出「至少有一行归到了板块」的单据，每张单据展开后看它自己的 rows（按 kind==='book' 过滤，
    // 一张单据的 rows 可能同时覆盖好几个项目——这正是用户要的「点开社保分流表看四个项目的数据」）。
    const chipKeyOf = () => String((props.ctx && props.ctx.query && props.ctx.query.chip) || '');
    const docViews = computed(() => {
      const cat = TRANSFER_TYPE_CHIPS.find(c => c.key === chipKeyOf()) || null;
      return ((props.data && props.data.docs) || [])
        .filter(d => !cat || cat.types.includes(d.type))
        .map(d => {
        const raw = d.rows || [];
        // 2027-01-02：行内动作列——把后端带回的 OA 草稿 / 凭证状态合并进每一行（范围外 scopeOut 行不显示，
        // 但 rowIndex 仍按原数组下标取，保证 docKey#rowIndex 与批次/凭证/手动行的 key 一致）
        const enrich = (r, rowIndex) => {
          const k = `${d.docKey}#${rowIndex}`;
          const lv = st.vouchered.get(k);
          const voucher = lv ? { ...(r.voucher || {}), ...lv } : (r.voucher || null);
          const oaDraft = r.oaDraft || (st.taken.has(k) ? { draftNo: '' } : null);
          return { ...r, taken: !!oaDraft || st.taken.has(k), oaDraft, voucher };
        };
        const auto = raw.map((r, i) => ({ ...r, docKey: d.docKey, rowIndex: i, period: d.period, type: d.type }))
          .filter(r => r.kind === 'book' && !r.manual && !r.scopeOut)
          .map(r => enrich(r, r.rowIndex));
        // 手动行：rowIndex = 自动行总数 + 手动行序号（与后端「追加到 rows 末尾」的下标一致，勾选/发起/
        // taken 锁定全链路通用）；mIdx 指向 manual.byDoc[docKey] 里的可编辑对象
        const baseLen = raw.filter(r => !r.manual).length;
        const added = (manual.byDoc[d.docKey] || []).map((m, idx) => {
          const rowIndex = baseLen + idx;
          const br = raw[rowIndex] || {};
          if (br.scopeOut) return null;   // 范围外的行（如未记账视图里已记账的）不显示
          const b = boards.value.find(x => x.key === m.boardKey) || null;
          return enrich({
            docKey: d.docKey, rowIndex, mIdx: idx, manual: true, kind: 'book',
            boardKey: m.boardKey || '', boardLabel: b ? b.label : '',
            name: m.name || '', amountCents: m.amountCents || 0,
            amountYuan: m.amountYuan !== undefined ? m.amountYuan : (m.amountCents ? String(Number(m.amountCents) / 100) : ''),
            summaryHint: m.summary || '', monthHint: m.monthHint || '',
            period: d.period, type: d.type, detail: null,
          }, rowIndex);
        }).filter(Boolean);
        return {
          docKey: d.docKey, title: d.title, period: d.period, typeLabel: d.typeLabel, createTime: d.createTime, commDate: d.commDate || null, type: d.type,
          rows: auto.concat(added),
        };
      })
      .filter(d => d.rows.length)
      // 2027-01-02 用户要求：按沟通日期（commDate，无沟通帖回落流程发起时间）降序，最新的单据排在最上面
      .sort((a, b) => String(b.commDate || b.createTime || '').localeCompare(String(a.commDate || a.createTime || '')) || String(a.docKey).localeCompare(String(b.docKey)));
    });

    const keyOf = r => `${r.docKey}#${r.rowIndex}`;
    const isSel = r => !r.taken && sel.keys.includes(keyOf(r));
    watch(() => st.taken, taken => { sel.keys = sel.keys.filter(key => !taken.has(key)); });
    const docOpen = d => !!open.docs[d.docKey];
    const rowCount = computed(() => docViews.value.reduce((s, d) => s + d.rows.length, 0));

    // 摘要预填（2026-12-18 用户要求）：项目简称 + 月份（或 X季度）+ 事由，口径由后端
    // domain/rules/transferSummary.js 算好放在 row.summaryHint 里（如「松岭10月社保」
    // 「松岭3季度燃油及高速费」「松岭9月派遣工工资」）；没有 hint 时退回原行名。
    const hintOf = r => String((r && (r.summaryHint || r.name)) || '').slice(0, 60);
    const sumVal = r => (edit.summary[keyOf(r)] !== undefined ? edit.summary[keyOf(r)] : hintOf(r));
    function ensureEdit(r) {
      const k = keyOf(r);
      if (edit.summary[k] === undefined) edit.summary[k] = hintOf(r);
    }

    const allRows = computed(() => docViews.value.flatMap(d => d.rows));
    const selectableRows = computed(() => allRows.value.filter(r => !r.taken));
    const selected = computed(() => allRows.value.filter(r => isSel(r)));
    const totalCents = computed(() => selected.value.reduce((s, r) => s + (Number(r.amountCents) || 0), 0));

    function toggleDoc(d) { if (!d.rows.length) return; open.docs[d.docKey] = !open.docs[d.docKey]; }

    // ── 手动添加明细行（2027-01-02 用户要求，已改后端持久化）────────────────────
    const payloadOf = docKey => (manual.byDoc[docKey] || []).map(m => ({
      boardKey: m.boardKey || '', name: m.name || '', amountCents: Number(m.amountCents) || 0,
      summary: m.summary || '', monthHint: m.monthHint || '',
    }));
    async function saveDoc(docKey) {
      const rows = payloadOf(docKey);
      savingDoc[docKey] = true;
      try { await api.transfer.docManualRows({ docKey, rows }); }
      catch (e) { toast('手动明细保存失败：' + (e.message || e), 'danger'); }
      finally { savingDoc[docKey] = false; }
    }
    function scheduleSave(docKey) {
      if (saveTimers[docKey]) clearTimeout(saveTimers[docKey]);
      saveTimers[docKey] = setTimeout(() => { delete saveTimers[docKey]; saveDoc(docKey); }, 400);
    }
    function flushSave(docKey) {
      if (saveTimers[docKey]) { clearTimeout(saveTimers[docKey]); delete saveTimers[docKey]; }
      return saveDoc(docKey);
    }
    function flushAll() { for (const k of Object.keys(saveTimers)) flushSave(k); }
    const mrow = r => ((manual.byDoc[r.docKey] || [])[r.mIdx]) || null;

    function addManualRow(d) {
      const list = manual.byDoc[d.docKey] || (manual.byDoc[d.docKey] = []);
      // 月份下拉（fill.js 要 "1".."12"）：从单据 period（如 2026-12）取月份，手动行不能把 "2026-12" 塞进月份列
      const pm = String(d.period || '').match(/^(\d{4})-(\d{2})$/);
      list.push({
        boardKey: '', name: '', amountYuan: '', amountCents: 0, summary: '',
        monthHint: pm ? String(Number(pm[2])) : '',
      });
      open.docs[d.docKey] = true;
      flushSave(d.docKey);
    }
    function setManualBoard(r, key) { const m = mrow(r); if (!m) return; m.boardKey = key || ''; flushSave(r.docKey); }
    function setManualName(r, v) { const m = mrow(r); if (!m) return; m.name = v; scheduleSave(r.docKey); }
    function setManualAmount(r, v) {
      const m = mrow(r); if (!m) return;
      m.amountYuan = v;
      const n = Number(String(v == null ? '' : v).replace(/[,，\s]/g, ''));
      m.amountCents = Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
      scheduleSave(r.docKey);
    }
    function setManualSummary(r, v) {
      const m = mrow(r); if (!m) return;
      m.summary = v; edit.summary[keyOf(r)] = v; scheduleSave(r.docKey);
    }
    /** 摘要输入：自动行只改本页文案（沿用旧行为）；手动行同步写进持久化字段 summary */
    function setSummary(r, v) {
      if (r.manual) { setManualSummary(r, v); return; }
      edit.summary[keyOf(r)] = v;
    }
    function removeManual(d, r) {
      const list = manual.byDoc[d.docKey] || [];
      if (!(r.mIdx >= 0 && r.mIdx < list.length)) return;
      list.splice(r.mIdx, 1);
      // 删除后同一单据里后面的手动行 rowIndex 前移一位：勾选 key 与摘要编辑 key 一起重映射
      const remap = (k) => {
        const m = /^(.*)#(\d+)$/.exec(k);
        if (!m || m[1] !== d.docKey) return k;
        const idx = Number(m[2]);
        return idx > r.rowIndex ? `${m[1]}#${idx - 1}` : k;
      };
      const k0 = keyOf(r);
      sel.keys = sel.keys.filter(k => k !== k0).map(remap);
      const nextEdit = {};
      for (const k of Object.keys(edit.summary)) { if (k !== k0) nextEdit[remap(k)] = edit.summary[k]; }
      edit.summary = nextEdit;
      flushSave(d.docKey);
    }
    /** 手动行的完整度检查：选项目、填行内容、金额 > 0 */
    const manualBad = r => r && r.manual && (!r.boardKey || !String(r.name || '').trim() || !(r.amountCents > 0));
    function toggleRow(r) {
      if (r.taken) return;   // 已暂存成功的行不可再勾选，避免重复发起撞后端唯一约束
      const k = keyOf(r);
      const i = sel.keys.indexOf(k);
      if (i >= 0) sel.keys.splice(i, 1); else { sel.keys.push(k); ensureEdit(r); }
    }
    function selectDoc(d) {
      const rows = d.rows.filter(r => !r.taken);
      const keys = rows.map(keyOf);
      const allIn = keys.every(k => sel.keys.includes(k));
      if (allIn) sel.keys = sel.keys.filter(k => !keys.includes(k));
      else { for (const r of rows) if (!isSel(r)) { sel.keys.push(keyOf(r)); ensureEdit(r); } }
    }
    function selectAll() {
      for (const r of selectableRows.value) if (!isSel(r)) { sel.keys.push(keyOf(r)); ensureEdit(r); }
    }
    function clearSel() { sel.keys = []; }

    /** 发起入口：merge=false 分别发起（每行一张单）；merge=true 合并发起（所选行必须是同一项目）
     *  2027-01-02：明细行内「发起OA流程」按钮 = askConfirmRows([r], false)；底部勾选批量仍走 selected。 */
    function askConfirmRows(rows, merge) {
      if (!rows.length) { toast('先勾选要发起的行', 'warn'); return; }
      const bad = rows.find(manualBad);
      if (bad) { toast('手动添加的行请先选项目、填写行内容，并填大于 0 的金额', 'warn'); return; }
      if (merge) {
        if (rows.length < 2) { toast('合并发起至少勾选 2 行', 'warn'); return; }
        const keys = [...new Set(rows.map(r => r.boardKey))];
        if (keys.length !== 1) {
          const names = [...new Set(rows.map(r => r.boardLabel || r.boardKey))].join('、');
          toast(`合并发起要求同一个项目，当前勾选了：${names}`, 'warn');
          return;
        }
        st.mergeSummary = rows.map(r => sumVal(r)).join('；');
        const months = [...new Set(rows.map(r => r.monthHint || '').filter(Boolean))];
        st.mergeMonth = months.length === 1 ? months[0] : (rows[0].monthHint || '');
        st.mergeKind = KIND_OF[rows[0].type] || '其他';
      }
      st.confirmRows = rows.slice();
      st.confirmMode = merge ? 'merge' : 'separate';
      st.confirmText = ''; st.confirmOpen = true;
    }
    function askConfirm(merge) { askConfirmRows(selected.value.filter(r => !r.taken), merge); }
    function askConfirmRow(r) { if (r && !r.taken) askConfirmRows([r], false); }
    const confirmTotal = computed(() => (st.confirmRows || []).reduce((s, r) => s + (Number(r.amountCents) || 0), 0));

    async function submit() {
      const rows0 = st.confirmRows || [];
      if (!st.confirmOpen || st.busy || !rows0.length) return;
      const expect = (Number(confirmTotal.value || 0) / 100).toFixed(2);
      if (normMoney(st.confirmText) !== expect) {
        toast(`确认金额不符：请输入本批合计 ${money(confirmTotal.value)}（千位逗号、末尾 0 可省略）`, 'warn');
        return;
      }
      let items;
      if (st.confirmMode === 'merge') {
        const rows = rows0;
        const first = rows[0];
        const sum = String(st.mergeSummary || '').trim();
        if (!sum) { toast('合并摘要不能为空', 'warn'); return; }
        if (!st.mergeMonth) { toast('请选择月份', 'warn'); return; }
        // 合并为 1 条批次项：金额取合计，docKey/rowIndex 记第一行，其余来源行放 mergedFrom
        // （后端存 detail_json.mergedFrom；loadTaken 据此把来源行一并标成已发起，避免重复发起）
        items = [{
          docKey: first.docKey, rowIndex: first.rowIndex, boardKey: first.boardKey, boardLabel: first.boardLabel,
          payeeName: sum, amountCents: confirmTotal.value, summary: sum, month: String(st.mergeMonth), kind: st.mergeKind,
          mergedFrom: rows.map(r => ({ docKey: r.docKey, rowIndex: r.rowIndex })),
        }];
      } else {
        items = rows0.map(r => ({
          docKey: r.docKey, rowIndex: r.rowIndex, boardKey: r.boardKey, boardLabel: r.boardLabel,
          payeeName: sumVal(r), amountCents: r.amountCents,
          summary: sumVal(r), month: r.monthHint || r.period, kind: KIND_OF[r.type] || '其他',
        }));
      }
      st.busy = true;
      try {
        const b = await api.transfer.docBatchCreate({ items, date: st.issueDate || null, confirm: expect });
        st.confirmOpen = false; sel.keys = []; st.confirmRows = [];
        st.batch = { id: b.batchId, status: 'pending', message: '已建立，正在接入执行…', items: [] };
        notify(`批次 ${b.batchId} 已建立（${b.itemCount} 张，合计 ¥${b.totalText}），正在接入发起…`, 'ok');
        await run(b.batchId);
      } catch (e) { toast('建批次失败：' + (e.message || e), 'danger'); }
      finally { st.busy = false; }
    }

    async function run(batchId) {
      try {
        await api.transfer.docBatchRun(batchId);
        notify(`批次 ${batchId} 已开始填表（后台跑，逐条约 30-60 秒），请保持 Chrome 开着 OA`, 'ok', 8000);
        poll(batchId);
      } catch (e) {
        toast('执行失败：' + (e.message || e), 'danger');
        if (st.batch && st.batch.id === batchId) st.batch.message = '执行未能启动：' + (e.message || e);
      }
    }

    let timer = 0;
    async function poll(batchId) {
      st.polling = true; st.pollLeft = 40;
      const tick = async () => {
        try {
          const d = await api.transfer.docBatchDetail(batchId);
          st.batch = d;
          if (d.status === 'done' || d.status === 'failed') {
            st.polling = false;
            await loadTaken();
            emit('reload');
            return;
          }
        } catch (e) { /* 批次还没收尾，继续等 */ }
        if (st.pollLeft <= 0) { st.polling = false; notify(`批次 ${batchId} 仍在执行，稍后看「历史批次」看结果`, 'warn'); return; }
        st.pollLeft -= 1;
        timer = setTimeout(tick, 4000);
      };
      timer = setTimeout(tick, 2000);
    }

    async function loadHistory() {
      st.historyLoading = true;
      try { const d = await api.transfer.docBatches(); st.history = d.items || []; }
      catch (e) { toast('历史批次读取失败：' + (e.message || e), 'danger'); }
      finally { st.historyLoading = false; }
    }
    function toggleHistory() { st.historyOpen = !st.historyOpen; if (st.historyOpen && !st.history.length) loadHistory(); }
    async function toggleHistoryDetail(h) {
      if (st.historyDetail[h.id] !== undefined) { delete st.historyDetail[h.id]; return; }
      st.historyDetailLoading[h.id] = true;
      try { st.historyDetail[h.id] = await api.transfer.docBatchDetail(h.id); }
      catch (e) { toast('批次明细读取失败：' + (e.message || e), 'danger'); }
      finally { st.historyDetailLoading[h.id] = false; }
    }
    function failReason(it) {
      if (!it.result_json) return '未知原因';
      try { return JSON.parse(it.result_json).detail || '未知原因'; } catch (e) { return '未知原因'; }
    }

    /** 汇总所有历史批次里「已成功暂存」（status==='ok'）的行 key——这些已经真实占了 OA 草稿箱
     *  的坑，不能再勾选发起；失败/待执行的行允许重新勾选（人工看过失败原因后自主决定重试）。
     *  2026-12-07 P3：status='ok' 只是 fill.js 的页面内自检回执，不等于 OA 真的存下了草稿。
     *  核对过且 verify_status='missing'（草稿箱里找不到）的行重新放开，否则用户在 OA 删掉草稿后
     *  这一行永远勾不回来，只能回 2.1 处理。未核对过（verify_status 为空）仍按已发起锁定，保守。*/
    async function loadTaken() {
      try {
        const list = await api.transfer.docBatches();
        const ids = (list.items || []).map(x => x.id);
        const taken = new Set();
        for (const id of ids) {
          try {
            const d = await api.transfer.docBatchDetail(id);
            for (const it of (d.items || [])) {
              if (it.status === 'ok' && it.verify_status !== 'missing') {
                taken.add(`${it.doc_key}#${it.row_index}`);
                // 合并发起的项：detail_json.mergedFrom 里记录的来源行也一并锁定（否则可重复发起）
                try {
                  const dj = it.detail_json ? JSON.parse(it.detail_json) : null;
                  if (dj && Array.isArray(dj.mergedFrom)) for (const m of dj.mergedFrom) taken.add(`${m.docKey}#${m.rowIndex}`);
                } catch (e) { /* 旧记录没有 mergedFrom */ }
              }
            }
          } catch (e) { /* 单个批次详情读不到不影响其它批次 */ }
        }
        st.taken = taken;
      } catch (e) { /* 读不到历史批次不影响当前页面主流程，taken 集合保持上次结果 */ }
    }

    /** 2026-12-07 P3：核对这一批的明细是不是真在 OA 草稿箱里（只读 OA，写本地核对结果）。
     *  核对完 missing 的行会重新变成可勾选 —— 这正是"删了草稿还能重发"的关键一步。 */
    async function askVerify(id) {
      st.verifyBusy[id] = true;
      try {
        const r = await api.transfer.docBatchVerify(id);
        notify(`核对完成：一致 ${r.ok} 条、对不上 ${r.mismatch} 条、草稿箱里没有 ${r.missing} 条（扫描 ${r.scanned} 条）`,
          (r.missing || r.mismatch) ? 'warn' : 'ok', 8000);
        st.historyDetail[id] = await api.transfer.docBatchDetail(id);
        await loadTaken();
        emit('reload');
      } catch (e) {
        toast('核对失败：' + (e.message || e), 'danger');
      } finally { st.verifyBusy[id] = false; }
    }

    /** 已生成凭证的行（独立于批次发起状态，GET /api/transfer/docs/vouchers 只读查重）。 */
    async function loadVouchered() {
      try {
        const d = await api.transfer.vouchers();
        const m = new Map();
        for (const it of (d.items || [])) m.set(`${it.doc_key}#${it.row_index}`, { draftId: it.draft_id, draftNo: it.draft_no });
        st.vouchered = m;
      } catch (e) { /* 读不到不影响主流程 */ }
    }

    /** 生成凭证：先预演看分录，确认无误再真正落库（不涉及外部系统，风险低于发起转账，
     *  不需要逐字输入合计那套仪式性确认，但仍要先看一眼分录再点确认，避免盲点）。
     *  2027-01-02：明细行内「生成凭证」按钮 = askVoucherRows([r])；底部勾选批量走 selected。 */
    async function askVoucherRows(rows, merge) {
      if (st.voucherBusy) return;
      if (!rows.length) { toast('先勾选要生成凭证的行', 'warn'); return; }
      const bad = rows.find(manualBad);
      if (bad) { toast('手动添加的行请先选项目、填写行内容，并填大于 0 的金额', 'warn'); return; }
      const source = props.data;
      const picked = rows.slice();
      const items = picked.map(r => ({
        docKey: r.docKey, rowIndex: r.rowIndex, boardKey: r.boardKey, boardLabel: r.boardLabel,
        summary: sumVal(r), kind: KIND_OF[r.type] || '其他', amountCents: r.amountCents, detail: r.detail || null,
      }));
      st.voucherBusy = true;
      try {
        const d = await api.transfer.voucherPreview(merge === true ? { items, merge: true } : { items });
        if (source !== props.data || picked.some((r, i) => items[i].docKey !== r.docKey || items[i].rowIndex !== r.rowIndex)) return;
        st.voucherPreview = d.plans || [];
        st.voucherRows = picked;
        st.voucherPreviewOpen = true;
      } catch (e) { toast('预演失败：' + (e.message || e), 'danger'); }
      finally { st.voucherBusy = false; }
    }
    async function askVoucher() { return askVoucherRows(selected.value.filter(r => !r.taken)); }
    async function askVoucherRow(r) { return askVoucherRows(r ? [r] : []); }
    /** 2027-01-02：合并生成凭证——所选同项目多行合并成 1 张凭证草稿（与合并发起同项目约束） */
    async function askVoucherMerged() {
      const rows = selected.value.filter(r => !r.taken);
      if (rows.length < 2) { toast('合并生成凭证至少勾选 2 行', 'warn'); return; }
      const keys = [...new Set(rows.map(r => r.boardKey))];
      if (keys.length !== 1) {
        const names = [...new Set(rows.map(r => r.boardLabel || r.boardKey))].join('、');
        toast(`合并生成凭证要求同一个项目，当前勾选了：${names}`, 'warn');
        return;
      }
      return askVoucherRows(rows, true);
    }
    const canGenerate = computed(() => {
      const keys = new Set((st.voucherRows || []).map(keyOf));
      const plans = st.voucherPreview || [];
      return plans.every(p => keys.has(keyOf(p))) && plans.some(p => !p.blockers || !p.blockers.length);
    });
    async function confirmVoucher() {
      if (!st.voucherPreviewOpen || st.voucherBusy || !canGenerate.value) return;
      const plans = st.voucherPreview || [];
      const rowsSrc = st.voucherRows || [];
      const findRow = (docKey, rowIndex) => rowsSrc.find(r => r.docKey === docKey && r.rowIndex === rowIndex) || {};
      const rowItem = r => ({
        docKey: r.docKey, rowIndex: r.rowIndex, boardKey: r.boardKey, boardLabel: r.boardLabel,
        summary: sumVal(r), kind: KIND_OF[r.type] || '其他', amountCents: r.amountCents, detail: r.detail || null,
      });
      const merged = plans.length === 1 && plans[0].merge === true;
      const items = merged
        ? (plans[0].mergedFrom || []).map(m => rowItem(findRow(m.docKey, m.rowIndex)))
        : plans.map(p => {
          const r = findRow(p.docKey, p.rowIndex);
          return { docKey: p.docKey, rowIndex: p.rowIndex, boardKey: p.boardKey, boardLabel: p.boardLabel, summary: p.summary, kind: p.kind, amountCents: p.amountCents, detail: r.detail || null };
        });
      st.voucherBusy = true;
      try {
        const d = await api.transfer.voucherGenerate(merged ? { items, merge: true } : { items });
        st.voucherPreviewOpen = false;
        notify(d.hint || `已生成 ${d.count} 张凭证草稿`, d.blocked && d.blocked.length ? 'warn' : 'ok');
        await loadVouchered();
      } catch (e) { toast('生成失败：' + (e.message || e), 'danger'); }
      finally { st.voucherBusy = false; }
    }

    /** 本单全选勾选态（表头复选框用） */
    function docAllSel(d) {
      const rows = (d && d.rows ? d.rows : []).filter(r => !r.taken);
      return rows.length > 0 && rows.every(r => isSel(r));
    }

    onBeforeUnmount(() => { if (timer) clearTimeout(timer); flushAll(); });
    watch(() => props.data, () => {
      sel.keys = []; edit.summary = {};
      if (!st.busy) st.confirmOpen = false;
      if (!st.voucherBusy) st.voucherPreviewOpen = false;
      const keep = new Set([...Object.keys(saveTimers), ...Object.keys(savingDoc).filter(k => savingDoc[k])]);
      flushAll();
      syncManual(keep);
    });
    // 2027-01-02：切换筛选片（工资/社保/车辆/携程对公）→ 清空勾选、收起已展开的明细（不默认展开）
    watch(chipKeyOf, () => {
      sel.keys = []; edit.summary = {}; open.docs = {};
      if (!st.busy) st.confirmOpen = false;
    });
    onMounted(() => { loadTaken(); loadVouchered(); syncManual(); st.issueDate = new Date().toLocaleDateString('sv-SE'); });

    return {
      docViews, keyOf, isSel, docAllSel, docOpen, toggleDoc, toggleRow, selectDoc, selectAll, selectableRows, clearSel,
      selected, totalCents, edit, st, askConfirm, askConfirmRow, confirmTotal, submit, run, toggleHistory, loadHistory, toggleHistoryDetail, failReason, money, extOf,
      askVoucher, askVoucherRow, askVoucherMerged, confirmVoucher, canGenerate, draftWord, askVerify, hintOf, sumVal, rowCount,
      boards, addManualRow, setManualBoard, setManualName, setManualAmount, removeManual, manualBad, KIND_LIST,
      setSummary, savingDoc, flushSave,
    };
  },
  template: `<div class="wb-ep-page" data-view="transfer-doc-batch">
  <div class="wb-table-wrap">
    <div class="wb-table-scroll wb-ep-scroll">
      <table class="wb-table wb-ep-docs">
        <thead>
          <tr>
            <th class="wb-ep-c-open"></th>
            <th class="wb-ep-c-month">月份</th>
            <th class="wb-ep-c-time">沟通日期</th>
            <th>单据标题</th>
            <th class="wb-ep-c-type">类型</th>
            <th class="wb-ep-c-rows wb-ep-r">行数</th>
            <th class="wb-ep-c-amt wb-ep-r">合计</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!docViews.length"><td colspan="7" class="wb-table-empty">当前没有已归类到板块的工资社保单据</td></tr>
          <template v-for="d in docViews" :key="d.docKey">
            <tr class="wb-row wb-ep-docrow" :data-open="docOpen(d) ? '1' : null" @click="toggleDoc(d)">
              <td class="wb-ep-c-open"><span class="wb-ep-caret" :data-open="docOpen(d) ? '1' : null"></span></td>
              <td class="wb-mono">{{ d.period || '--' }}</td>
              <td class="wb-mono" :title="d.commDate ? '沟通帖 ' + d.commDate : '无沟通帖，流程发起 ' + (d.createTime || '')">{{ (d.commDate || '').slice(0, 10) || '--' }}</td>
              <td :title="d.title"><div class="wb-cell-main">{{ d.title }}</div></td>
              <td>{{ d.typeLabel }}</td>
              <td class="wb-ep-r wb-mono">{{ d.rows.length }}</td>
              <td class="wb-money wb-ep-r">¥{{ money(d.rows.reduce((s,r)=>s+(r.amountCents||0),0)) }}</td>
            </tr>
            <tr v-if="docOpen(d)" :key="d.docKey + '-rows'">
              <td colspan="7" class="wb-ep-expandcell">
                <div class="wb-ep-panel">
                  <div class="wb-ep-panel__bar">
                    <span class="wb-ep-panel__title">单据明细 · {{ d.rows.length }} 行</span>
                    <span v-if="savingDoc[d.docKey]" class="wb-ep-muted">手动行保存中…</span>
                    <span class="wb-ep-grow"></span>
                    <button type="button" class="wb-ep-link" @click.stop="addManualRow(d)">＋ 添加明细行</button>
                  </div>
                  <div class="wb-ep-panel__scroll">
                    <table class="wb-table wb-ep-rows wb-ep-rows--transfer">
                      <thead><tr>
                        <th class="wb-ep-c-chk"><input type="checkbox" :checked="docAllSel(d)" :disabled="!d.rows.some(r => !r.taken)" @click.stop @change="selectDoc(d)" /></th>
                        <th class="wb-ep-c-proj">项目</th>
                        <th>行内容</th>
                        <th class="wb-ep-c-sum">摘要</th>
                        <th class="wb-ep-c-num wb-ep-r">金额</th>
                        <th class="wb-ep-c-act">发起OA流程</th>
                        <th class="wb-ep-c-act">生成凭证</th>
                      </tr></thead>
                      <tbody>
                        <tr v-for="r in d.rows" :key="keyOf(r)" :data-taken="r.taken ? '1' : null" :data-manual="r.manual ? '1' : null">
                          <td><input type="checkbox" :checked="isSel(r)" :disabled="r.taken" @change="toggleRow(r)" /></td>
                          <td class="wb-ep-proj">
                            <select v-if="r.manual" class="wb-ep-sum" :value="r.boardKey" @click.stop @change="setManualBoard(r, $event.target.value)">
                              <option value="">选项目…</option>
                              <option v-for="b in boards" :key="b.key" :value="b.key">{{ b.label }}</option>
                            </select>
                            <template v-else>{{ r.boardLabel }}</template>
                          </td>
                          <td class="wb-ep-name">
                            <template v-if="r.manual">
                              <input class="wb-ep-sum" :value="r.name" placeholder="行内容（如 浙江松岭项目部）" @click.stop @input="setManualName(r, $event.target.value)" @blur="flushSave(r.docKey)" />
                              <div class="wb-ep-sub">手动添加（工作台未识别到的明细）</div>
                            </template>
                            <template v-else>
                              {{ r.name }}
                              <div v-if="extOf(r)" class="wb-ep-sub">{{ extOf(r) }}</div>
                            </template>
                          </td>
                          <td class="wb-ep-sumcell wb-ep-c-sum">
                            <input class="wb-ep-sum" :value="sumVal(r)" :title="sumVal(r)" @click.stop @input="setSummary(r, $event.target.value)" @blur="r.manual && flushSave(r.docKey)" />
                            <button v-if="r.manual" type="button" class="wb-btn wb-ep-removebtn" @click.stop="removeManual(d, r)">删除此行</button>
                          </td>
                          <td class="wb-money wb-ep-r">
                            <input v-if="r.manual" class="wb-ep-sum wb-ep-amtinput" type="number" min="0" step="0.01" :value="r.amountYuan" placeholder="金额(元)" @click.stop @input="setManualAmount(r, $event.target.value)" @blur="flushSave(r.docKey)" />
                            <template v-else>¥{{ money(r.amountCents) }}</template>
                          </td>
                          <td class="wb-ep-c-act">
                            <template v-if="r.taken">
                              <span class="wb-ep-ok">已发起</span>
                              <div v-if="r.oaDraft && r.oaDraft.draftNo" class="wb-ep-sub">OA 单号 {{ r.oaDraft.draftNo }}</div>
                            </template>
                            <button v-else type="button" class="wb-ep-link" :disabled="st.busy || manualBad(r)" @click.stop="askConfirmRow(r)">发起OA流程</button>
                          </td>
                          <td class="wb-ep-c-act">
                            <template v-if="r.voucher">
                              <span class="wb-ep-ok">{{ draftWord(r.voucher) }}</span>
                              <div v-if="r.voucher.draftNo" class="wb-ep-sub">{{ r.voucher.draftNo }}</div>
                            </template>
                            <button v-else type="button" class="wb-ep-link" :disabled="st.voucherBusy || manualBad(r)" @click.stop="askVoucherRow(r)">生成凭证</button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </div>

  <div class="wb-ep-footbar wb-ep-actionbar">
    <div class="wb-ep-actionbar__info">
      <template v-if="selected.length">
        <span>已选 <b>{{ selected.length }}</b> 行 · 合计 <b class="wb-ep-total">¥{{ money(totalCents) }}</b></span>
        <button type="button" class="wb-ep-link" @click="clearSel">清空</button>
      </template>
      <span v-else class="wb-ep-muted">勾选明细行后可发起 OA 或生成凭证</span>
    </div>
    <label class="wb-ep-muted">发起日期 <input type="date" class="wb-confirm__input" v-model="st.issueDate" /></label>
    <span class="wb-ep-grow"></span>
    <div class="wb-ep-actgroup" role="group" aria-label="发起OA流程">
      <span class="wb-ep-actgroup__label">发起OA</span>
      <button type="button" class="wb-btn" :disabled="!selected.length || st.busy" @click="askConfirm(false)">分别发起</button>
      <button type="button" class="wb-btn" :disabled="selected.length < 2 || st.busy" @click="askConfirm(true)">合并发起</button>
    </div>
    <div class="wb-ep-actgroup" role="group" aria-label="生成凭证">
      <span class="wb-ep-actgroup__label">凭证</span>
      <button type="button" class="wb-btn" :disabled="!selected.length || st.voucherBusy" @click="askVoucher">分别生成</button>
      <button type="button" class="wb-btn" :disabled="selected.length < 2 || st.voucherBusy" @click="askVoucherMerged">合并生成凭证</button>
    </div>
  </div>

  <div v-if="st.batch" class="wb-ep-result">
    <div class="wb-ep-result__row">
      <b>批次 {{ st.batch.id }}</b>
      <span>{{ st.batch.status === 'done' ? '已完成' : (st.batch.status === 'failed' ? '失败' : '执行中') }}</span>
      <span v-if="st.batch.message">{{ st.batch.message }}</span>
      <span v-if="st.polling" class="wb-ep-muted">轮询中…（{{ st.pollLeft }}）</span>
    </div>
    <div v-for="it in (st.batch.items||[])" :key="it.id" class="wb-ep-result__row">
      <span class="wb-ep-muted">{{ it.payee_name }}</span>
      <span class="wb-money">¥{{ it.amountText }}</span>
      <span v-if="it.status === 'ok'" class="wb-ep-muted">已暂存 OA 单号 {{ it.draft_no }}</span>
      <span v-else-if="it.status === 'pending'" class="wb-ep-muted">执行中…</span>
      <span v-else class="wb-ep-block">失败：{{ failReason(it) }}</span>
    </div>
  </div>

  <BatchConfirm v-if="st.confirmOpen" :title="st.confirmMode === 'merge' ? '确认合并发起' : '确认发起'"
    :action-label="st.confirmMode === 'merge' ? '确认合并发起' : '确认发起'" :busy="st.busy"
    :disabled="!st.confirmRows.length" @cancel="st.confirmOpen = false" @confirm="submit">
    <template v-if="st.confirmMode === 'merge'">
      <p>将把 <b>{{ st.confirmRows.length }}</b> 行合并为 <b>1 张</b> 转账单暂存进 OA 草稿箱：项目 <b>{{ st.confirmRows[0].boardLabel }}</b>，金额合计 <b class="wb-ep-total">¥{{ money(confirmTotal) }}</b>。</p>
      <p class="wb-ep-warn">合并发起要求所选行是同一个项目；只暂存到草稿箱，不提交。</p>
      <label class="wb-confirm__field"><span>合并摘要（款项内容，可改）</span><input class="wb-confirm__input" v-model="st.mergeSummary" :disabled="st.busy" /></label>
      <label class="wb-confirm__field"><span>月份</span><select class="wb-confirm__input" v-model="st.mergeMonth" :disabled="st.busy"><option v-for="m in 12" :key="m" :value="String(m)">{{ m }} 月</option></select></label>
      <label class="wb-confirm__field"><span>款项类别</span><select class="wb-confirm__input" v-model="st.mergeKind" :disabled="st.busy"><option v-for="k in KIND_LIST" :key="k" :value="k">{{ k }}</option></select></label>
      <ul class="wb-ep-list">
        <li v-for="r in st.confirmRows" :key="'m' + keyOf(r)">{{ r.boardLabel }} · {{ sumVal(r) }} · ¥{{ money(r.amountCents) }}</li>
      </ul>
    </template>
    <template v-else>
      <p>将把 <b>{{ st.confirmRows.length }}</b> 行暂存进 OA 草稿箱（逐条自动填表），合计 <b class="wb-ep-total">¥{{ money(confirmTotal) }}</b>。</p>
      <p class="wb-ep-warn">只暂存到草稿箱，不提交。</p>
      <ul class="wb-ep-list">
        <li v-for="r in st.confirmRows" :key="'c' + keyOf(r)">{{ r.boardLabel }} · {{ sumVal(r) }} · ¥{{ money(r.amountCents) }}</li>
      </ul>
    </template>
    <label class="wb-confirm__field"><span>发起日期</span><input type="date" class="wb-confirm__input" v-model="st.issueDate" :disabled="st.busy" /></label>
    <label class="wb-confirm__field"><span>逐字输入本批合计（{{ money(confirmTotal) }}）确认，逗号/末尾 0 可省略</span><input class="wb-confirm__input" v-model="st.confirmText" :disabled="st.busy" /></label>
  </BatchConfirm>

  <BatchConfirm v-if="st.voucherPreviewOpen" title="生成凭证草稿" action-label="确认生成" busy-label="生成中…"
    :busy="st.voucherBusy" :disabled="!canGenerate" @cancel="st.voucherPreviewOpen = false" @confirm="confirmVoucher">
    <p class="wb-ep-warn">只生成草稿，不写 NCC。</p>
    <div v-for="p in (st.voucherPreview||[])" :key="p.docKey + '#' + p.rowIndex">
      <p><b>{{ p.boardLabel }}</b> · {{ p.summary }} · ¥{{ p.amountText }} ·
        模板：{{ p.templateLabel || '未命中' }}</p>
      <p v-if="p.blockers && p.blockers.length" class="wb-ep-block">{{ p.blockers.map(b => b.message).join('；') }}</p>
      <ul v-else class="wb-ep-list">
        <li v-for="(l, i) in (p.lines||[])" :key="i">{{ l.side === 'debit' ? '借' : '贷' }} {{ l.subjectCode }} {{ l.subjectName }} ¥{{ money(l.amountCents) }}</li>
      </ul>
      <p v-if="p.warnings && p.warnings.length" class="wb-ep-muted">{{ p.warnings.map(w => w.message).join('；') }}</p>
    </div>
  </BatchConfirm>
</div>`,
};
