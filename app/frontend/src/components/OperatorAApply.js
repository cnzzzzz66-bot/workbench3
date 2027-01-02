// 经办人甲 → 二级筛选「发起开票 / 已发开票」（2026-12-31 用户需求）
//   发起开票：列经办人甲零星报销单（安措费），勾选 → 解析单据表单内发票明细 → 发起「开票申请表（经办人甲）」（只暂存 OA 草稿箱）；
//            已开过票的源单据状态直接显示对应的开票申请单据编号（不再显示待开票）；
//   已发开票：列已经发起的「开票申请表（经办人甲）」（本地 KPSQ + 本次发起记录 + OA 我的流程里审批未结束的），带勾选框，勾选后显示汇总金额；
//   金额口径：发票行价税合计 × 1.5、数量不变、单价倒推；税率 13%。
// 挂载方式：pages/Oa.js 的「经办人甲」页签（tab.component），data/ctx 由 _page.js 框架传入。
import { reactive, computed, watch, onBeforeUnmount } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify } from '../stores/app.js';

// 状态文案（不用字典里的状态词，避免与业务状态混淆）
const STATUS_TEXT = { pending: '发起中', saved: '已暂存', failed: '未成功' };

const fmtYuan = (cents) => (cents == null ? '--' : (Number(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

export default {
  name: 'OperatorAApply',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      book: '', bookLabel: '', docs: [], records: [], issued: [],
      sub: 'issue', issuedChecked: {}, issuedLoading: false, issuedLoaded: false, issuedErr: '',
      checked: {}, preview: null, errMsg: '',
      busy: false, previewing: false, applying: false, polling: false, pollLeft: 0, recordsLoading: false,
    });
    let timer = 0;

    function applyData(d) {
      if (!d) return;
      st.book = d.book || '';
      st.bookLabel = d.bookLabel || '';
      st.docs = Array.isArray(d.docs) ? d.docs : [];
      st.records = Array.isArray(d.records) ? d.records : [];
      st.issued = Array.isArray(d.issued) ? d.issued : [];
    }
    watch(() => props.data, (d) => {
      const prevBook = st.book;
      applyData(d);
      if (d && d.book !== prevBook) {
        st.checked = {}; st.preview = null; st.errMsg = '';
        st.issuedChecked = {}; st.issuedLoaded = false; st.issuedErr = '';
      }
      for (const k of Object.keys(st.checked)) {
        if (!st.docs.some((x) => String(x.id) === String(k))) delete st.checked[k];
      }
      for (const k of Object.keys(st.issuedChecked)) {
        if (!st.issued.some((x) => String(x.key) === String(k))) delete st.issuedChecked[k];
      }
    }, { immediate: true });

    const selectedIds = computed(() => st.docs.filter((d) => st.checked[String(d.id)]).map((d) => d.id));
    const selectedCount = computed(() => selectedIds.value.length);
    const pending = computed(() => st.records.find((r) => r && r.status === 'pending') || null);
    const previewRows = computed(() => (st.preview && Array.isArray(st.preview.rows) ? st.preview.rows : []));
    const previewDocs = computed(() => (st.preview && Array.isArray(st.preview.docs) ? st.preview.docs : []));
    const previewWarnings = computed(() => (st.preview && Array.isArray(st.preview.warnings) ? st.preview.warnings : []));
    const previewTotals = computed(() => (st.preview && st.preview.totals) || null);
    const previewStale = computed(() => {
      if (!st.preview) return false;
      const ids = previewDocs.value.map((d) => Number(d.id)).sort((a, b) => a - b).join(',');
      const cur = selectedIds.value.slice().sort((a, b) => a - b).join(',');
      return ids !== cur;
    });
    const issuedSelected = computed(() => st.issued.filter((x) => st.issuedChecked[String(x.key)]));
    const issuedCount = computed(() => st.issued.length);
    const issuedSumCents = computed(() => issuedSelected.value.reduce((s, x) => s + Number(x.amountCents || 0), 0));

    const canPreview = computed(() => selectedCount.value > 0 && !st.previewing && !st.applying);
    const canApply = computed(() => !!st.preview && !!st.preview.ok && !previewStale.value && !st.applying && !pending.value);

    function toggle(id) {
      const k = String(id);
      if (st.checked[k]) delete st.checked[k];
      else st.checked[k] = true;
    }
    function toggleIssued(key) {
      const k = String(key);
      if (st.issuedChecked[k]) delete st.issuedChecked[k];
      else st.issuedChecked[k] = true;
    }

    const statusText = (r) => (r && STATUS_TEXT[r.status]) || (r && r.status) || '--';
    const oaText = (r) => (r && (r.oaDocNo || r.oaFdId)) || '--';
    const rowNote = (r) => {
      if (!r) return '';
      if (r.status === 'failed') return r.error || '未成功';
      if (r.status === 'saved') return '待 OA 提交';
      return '填表暂存中';
    };
    const docNosText = (r) => (r && Array.isArray(r.docNos) ? r.docNos.join('、') : '--');
    const issuedSources = (it) => (it && Array.isArray(it.sourceDocNos) && it.sourceDocNos.length ? it.sourceDocNos.join('、') : '--');

    async function runPreview() {
      if (!canPreview.value) return;
      st.previewing = true; st.errMsg = ''; st.preview = null;
      try {
        const r = await api.operator_a.preview({ book: st.book || null, docIds: selectedIds.value });
        st.preview = r || null;
      } catch (e) {
        st.errMsg = (e && e.message) || String(e);
        toast('解析发票明细失败：' + st.errMsg, 'danger', 8000);
      } finally { st.previewing = false; }
    }

    function stopPoll() {
      if (timer) { clearTimeout(timer); timer = 0; }
      st.polling = false;
    }

    function startPoll() {
      stopPoll();
      st.polling = true; st.pollLeft = 40;
      const tick = async () => {
        try {
          const d = await api.operator_a.context(st.book || null);
          if (d) {
            st.docs = Array.isArray(d.docs) ? d.docs : [];
            st.records = Array.isArray(d.records) ? d.records : [];
            st.issued = Array.isArray(d.issued) ? d.issued : [];
          }
          if (!(d && (d.records || []).some((r) => r && r.status === 'pending'))) {
            stopPoll();
            emit('reload');
            return;
          }
        } catch (e) { /* 还没收尾，继续等 */ }
        if (st.pollLeft <= 0) {
          stopPoll();
          notify('填表仍在进行，稍后点「刷新记录」看结果', 'warn');
          return;
        }
        st.pollLeft -= 1;
        timer = setTimeout(tick, 3000);
      };
      timer = setTimeout(tick, 2500);
    }

    async function submit() {
      if (!canApply.value) return;
      st.applying = true; st.errMsg = '';
      try {
        const r = await api.operator_a.apply({ book: st.book || null, docIds: selectedIds.value });
        if (r && r.record) {
          const rec = r.record;
          st.records = [rec, ...st.records.filter((x) => x && x.id !== rec.id)];
          notify(`已开始发起：申请开票金额 ¥${rec.amountText || rec.amountCents}，含税金额已按 1.5 倍倒推单价（后台填表暂存，约 20–40 秒）`, 'ok', 8000);
        }
        startPoll();
      } catch (e) {
        st.errMsg = (e && e.message) || String(e);
        toast('发起失败：' + st.errMsg, 'danger', 8000);
      } finally { st.applying = false; }
    }

    async function refreshRecords() {
      if (st.recordsLoading) return;
      st.recordsLoading = true;
      try {
        const d = await api.operator_a.context(st.book || null);
        if (d) {
          st.docs = Array.isArray(d.docs) ? d.docs : [];
          st.records = Array.isArray(d.records) ? d.records : [];
          st.issued = Array.isArray(d.issued) ? d.issued : [];
        }
      } catch (e) { /* 刷新失败不打断页面 */ }
      finally { st.recordsLoading = false; }
    }

    async function loadIssued() {
      if (st.issuedLoading) return;
      st.issuedLoading = true; st.issuedErr = '';
      try {
        const r = await api.operator_a.issuedRefresh({ book: st.book || null });
        if (r && Array.isArray(r.items)) {
          st.issued = r.items;
          st.issuedLoaded = true;
          for (const k of Object.keys(st.issuedChecked)) {
            if (!st.issued.some((x) => String(x.key) === String(k))) delete st.issuedChecked[k];
          }
          // 审批中的单刷出来后，发起开票里对应源单据的「开票申请编号」也要跟着更新
          try {
            const d = await api.operator_a.context(st.book || null);
            if (d) {
              st.docs = Array.isArray(d.docs) ? d.docs : st.docs;
              st.records = Array.isArray(d.records) ? d.records : st.records;
            }
          } catch (e2) { /* 忽略 */ }
        }
      } catch (e) {
        st.issuedErr = (e && e.message) || String(e);
      } finally { st.issuedLoading = false; }
    }

    function setSub(k) {
      st.sub = k === 'issued' ? 'issued' : 'issue';
      if (st.sub === 'issued' && !st.issuedLoaded) loadIssued();
    }

    onBeforeUnmount(stopPoll);

    return {
      st, selectedIds, selectedCount, pending, previewRows, previewDocs, previewWarnings, previewTotals, previewStale,
      issuedSelected, issuedCount, issuedSumCents,
      canPreview, canApply, toggle, toggleIssued, statusText, oaText, rowNote, docNosText, issuedSources, fmtYuan,
      runPreview, submit, refreshRecords, loadIssued, setSub,
    };
  },
  template: `<div class="wb-ep-page wb-fqy" data-view="oa-operator_a">
  <div class="wb-chips wb-chips--sub" role="group" aria-label="二次筛选">
    <button type="button" class="wb-chip" :aria-pressed="st.sub === 'issue' ? 'true' : 'false'" @click="setSub('issue')">发起开票<span class="wb-chip__n">{{ st.docs.length }}</span></button>
    <button type="button" class="wb-chip" :aria-pressed="st.sub === 'issued' ? 'true' : 'false'" @click="setSub('issued')">已发开票<span class="wb-chip__n">{{ issuedCount }}</span></button>
  </div>

  <template v-if="st.sub === 'issue'">
    <div v-if="st.errMsg" class="wb-ep-hint" data-tone="danger" role="alert">{{ st.errMsg }}</div>

    <div class="wb-ep-subcard">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">经办人甲零星报销单{{ st.bookLabel ? ' · ' + st.bookLabel : '' }}</span>
        <span class="wb-ep-muted">勾选单据 → 解析单据里的发票明细 → 发起开票申请表（经办人甲，只暂存到 OA 草稿箱）</span>
        <span class="wb-ep-grow"></span>
        <span class="wb-ep-muted">口径：发票行价税合计 × 1.5、数量不变、单价倒推；税率 13%</span>
      </div>

      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-fqy__table">
          <thead>
            <tr>
              <th class="wb-fqy-c-check">勾选</th>
              <th class="wb-fqy-c-date">日期</th>
              <th class="wb-fqy-c-docno">单号</th>
              <th class="wb-fqy-c-purpose">事由</th>
              <th class="wb-fqy-c-money wb-ep-r">报销金额</th>
              <th class="wb-fqy-c-inv">发票文件</th>
              <th class="wb-fqy-c-issued">开票申请编号 / 状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!st.docs.length"><td colspan="7" class="wb-table-empty">当前项目没有经办人甲零星报销单</td></tr>
            <tr v-for="d in st.docs" :key="d.id">
              <td><input type="checkbox" :checked="!!st.checked[String(d.id)]" @change="toggle(d.id)" /></td>
              <td class="wb-mono">{{ d.date || '--' }}</td>
              <td class="wb-mono" :title="d.title">{{ d.docNo }}</td>
              <td :title="d.purpose || d.title">{{ d.purpose || '--' }}</td>
              <td class="wb-money wb-ep-r">¥{{ d.amountText || '--' }}</td>
              <td>
                <span v-if="d.cache">已解析 {{ d.cache.rows }} 行{{ d.cache.docAmountMatches ? '' : '（与单据金额不一致）' }}</span>
                <span v-else class="wb-ep-muted">未读取</span>
              </td>
              <td>
                <span v-if="d.issuedDocNo" class="wb-mono">{{ d.issuedDocNo }}</span>
                <span v-else class="wb-ep-muted">待开票</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="wb-receipt__actions">
        <button type="button" class="wb-btn" data-variant="primary" :disabled="!canPreview" @click="runPreview">{{ st.previewing ? '正在读取发票并解析…' : '解析所选单据发票并预览' }}</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="!canApply" @click="submit">{{ st.applying ? '提交中…' : '发起开票申请表（经办人甲）' }}</button>
        <span class="wb-ep-muted">已勾选 {{ selectedCount }} 张单据</span>
        <span v-if="st.previewing" class="wb-ep-muted">正在读取 OA 表单里的发票文件（每张约 5–8 秒）…</span>
        <span v-else-if="pending" class="wb-ep-muted">#{{ pending.id }} 填表暂存中（约 20–40 秒）</span>
        <span v-else-if="!st.preview" class="wb-ep-muted">先勾选单据 → 点「解析所选单据发票并预览」→ 再点「发起开票申请表（经办人甲）」</span>
        <span v-else-if="previewStale" class="wb-receipt__err">勾选已变化，请重新解析预览</span>
        <span v-else-if="!st.preview.ok" class="wb-receipt__err">明细校验未通过，请先处理预览区提示</span>
        <span class="wb-ep-grow"></span>
        <span v-if="st.polling" class="wb-ep-muted">结果轮询中…（{{ st.pollLeft }}）</span>
        <button type="button" class="wb-btn" :disabled="st.recordsLoading" @click="refreshRecords">{{ st.recordsLoading ? '刷新中…' : '刷新记录' }}</button>
      </div>
    </div>

    <div v-if="st.preview" class="wb-ep-panel">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">开票明细预览 · {{ previewRows.length }} 行</span>
        <span class="wb-ep-grow"></span>
        <span v-for="(d, i) in previewDocs" :key="d.id" class="wb-ep-muted">{{ i ? '；' : '' }}{{ d.docNo }}（发票 {{ d.rows }} 行）</span>
      </div>

      <div v-if="previewWarnings.length" class="wb-ep-hint" data-tone="danger" role="alert">
        <div v-for="(w, i) in previewWarnings" :key="i">{{ w }}</div>
      </div>
      <div v-if="previewStale" class="wb-ep-hint" data-tone="warn">勾选已变化，请重新点「解析所选单据发票并预览」</div>

      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-fqy__table">
          <thead>
            <tr>
              <th class="wb-fqy-c-seq">序号</th>
              <th class="wb-fqy-c-docno">来源单号</th>
              <th class="wb-fqy-c-item">物品名称</th>
              <th class="wb-fqy-c-spec">规格型号</th>
              <th class="wb-fqy-c-unit">单位</th>
              <th class="wb-fqy-c-num wb-ep-r">数量</th>
              <th class="wb-fqy-c-money wb-ep-r">单价(含税)</th>
              <th class="wb-fqy-c-money wb-ep-r">金额(含税)</th>
              <th class="wb-fqy-c-money wb-ep-r">金额(不含税)</th>
              <th class="wb-fqy-c-money wb-ep-r">税额</th>
              <th class="wb-fqy-c-rate">税率</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!previewRows.length"><td colspan="11" class="wb-table-empty">没有解析出明细行</td></tr>
            <tr v-for="r in previewRows" :key="r.seq">
              <td class="wb-mono">{{ r.seq }}</td>
              <td class="wb-mono">{{ r.sourceDocNo || '--' }}</td>
              <td :title="r.itemName">{{ r.itemName }}</td>
              <td :title="r.spec">{{ r.spec || '--' }}</td>
              <td>{{ r.unit || '--' }}</td>
              <td class="wb-ep-r wb-mono">{{ r.qty }}</td>
              <td class="wb-money wb-ep-r">{{ r.priceWithTax.toFixed(2) }}</td>
              <td class="wb-money wb-ep-r">{{ r.amountWithTax.toFixed(2) }}</td>
              <td class="wb-money wb-ep-r">{{ r.amountNet.toFixed(2) }}</td>
              <td class="wb-money wb-ep-r">{{ r.taxAmount.toFixed(2) }}</td>
              <td>{{ r.taxRateText }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="wb-receipt__sum">
        <div class="wb-receipt__sumcell">
          <span class="wb-receipt__sumlabel">申请开票金额（含税）</span>
          <span class="wb-receipt__sumval wb-ep-total">¥{{ previewTotals ? previewTotals.amountWithTax.toFixed(2) : '--' }}</span>
        </div>
        <div class="wb-receipt__sumcell">
          <span class="wb-receipt__sumlabel">不含税金额</span>
          <span class="wb-receipt__sumval">¥{{ previewTotals ? previewTotals.amountNet.toFixed(2) : '--' }}</span>
        </div>
        <div class="wb-receipt__sumcell">
          <span class="wb-receipt__sumlabel">税额</span>
          <span class="wb-receipt__sumval">¥{{ previewTotals ? previewTotals.taxAmount.toFixed(2) : '--' }}</span>
        </div>
      </div>
    </div>

    <div class="wb-ep-panel">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">发起记录 · {{ st.records.length }} 条</span>
      </div>
      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-fqy__table">
          <thead>
            <tr>
              <th class="wb-ep-c-time">发起时间</th>
              <th class="wb-ep-c-note">源单据</th>
              <th class="wb-ep-c-num wb-ep-r">行数</th>
              <th class="wb-ep-c-money wb-ep-r">申请开票金额</th>
              <th class="wb-ep-c-money wb-ep-r">不含税金额</th>
              <th class="wb-ep-c-money wb-ep-r">税额</th>
              <th class="wb-ep-c-state">状态</th>
              <th class="wb-ep-c-voucher">OA 编号</th>
              <th class="wb-ep-c-note">说明</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!st.records.length"><td colspan="9" class="wb-table-empty">当前项目还没有经办人甲开票发起记录</td></tr>
            <tr v-for="r in st.records" :key="r.id">
              <td class="wb-mono">{{ r.createdAt || '--' }}</td>
              <td :title="docNosText(r)">{{ docNosText(r) }}</td>
              <td class="wb-ep-r wb-mono">{{ r.rowCount }}</td>
              <td class="wb-money wb-ep-r">¥{{ r.amountText || '--' }}</td>
              <td class="wb-money wb-ep-r">¥{{ r.netText || '--' }}</td>
              <td class="wb-money wb-ep-r">¥{{ r.taxText || '--' }}</td>
              <td><span :data-status="r.status">{{ statusText(r) }}</span></td>
              <td class="wb-mono" :title="oaText(r)">{{ oaText(r) }}</td>
              <td :class="r.status === 'failed' ? 'wb-ep-block' : 'wb-ep-muted'" :title="rowNote(r)">{{ rowNote(r) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </template>

  <template v-else>
    <div v-if="st.issuedErr" class="wb-ep-hint" data-tone="danger" role="alert">{{ st.issuedErr }}</div>
    <div class="wb-ep-panel">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">已发开票 · 开票申请表（经办人甲）· {{ st.issued.length }} 条</span>
        <span class="wb-ep-muted">含历史已办结、本次发起的草稿，以及 OA 里审批未结束的（自动抓取）</span>
        <span class="wb-ep-grow"></span>
        <button type="button" class="wb-btn" :disabled="st.issuedLoading" @click="loadIssued">{{ st.issuedLoading ? '刷新中…' : '刷新' }}</button>
      </div>
      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-fqy__table">
          <thead>
            <tr>
              <th class="wb-fqy-c-check">勾选</th>
              <th class="wb-fqy-c-date">日期</th>
              <th class="wb-fqy-c-docno">开票申请编号</th>
              <th class="wb-fqy-c-purpose">来源单据</th>
              <th class="wb-fqy-c-money wb-ep-r">申请开票金额</th>
              <th class="wb-fqy-c-issued">审批状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!st.issued.length"><td colspan="6" class="wb-table-empty">{{ st.issuedLoading ? '正在抓取已发开票…' : '还没有已发起的开票申请表（经办人甲）' }}</td></tr>
            <tr v-for="it in st.issued" :key="it.key">
              <td><input type="checkbox" :checked="!!st.issuedChecked[String(it.key)]" @change="toggleIssued(it.key)" /></td>
              <td class="wb-mono">{{ it.date || '--' }}</td>
              <td class="wb-mono">{{ it.displayNo || it.docNo || '--' }}</td>
              <td :title="issuedSources(it)">{{ issuedSources(it) }}</td>
              <td class="wb-money wb-ep-r">{{ it.amountCents == null ? '--' : '¥' + fmtYuan(it.amountCents) }}</td>
              <td>{{ it.statusText || '--' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="wb-receipt__actions">
        <span class="wb-ep-muted">已选 {{ issuedSelected.length }} 张</span>
        <span class="wb-ep-total">申请开票金额合计：¥{{ fmtYuan(issuedSumCents) }}</span>
        <span class="wb-ep-grow"></span>
        <span v-if="st.issuedLoading" class="wb-ep-muted">正在刷新 OA 我的流程与审批中单据金额…</span>
      </div>
    </div>
  </template>
</div>`,
};
