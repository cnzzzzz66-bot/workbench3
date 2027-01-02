// 备用金补足 → 二级筛选「发起补足 / 已发起」（2026-12-31 晚用户拍板，OA 流程第 7 个页签，与经办人甲同构）
//   发起补足：列待补足候选单据（凭证贷 101201 外埠存款 + 关联 OA 单据；已扣历史补足表与人工忽略/已补）。
//            勾选单据（同凭证自动联动：整张凭证的待补单据整体进一张补足表）→ 预览 → 发起「备用金补足表」（只暂存 OA 草稿箱）；
//            行内保留人工处置：忽略 / 标记已补（写 v3_reserve_override，候选立即消失）；未关联单据凭证只在提示里报张数。
//   已发起：历史 BYJBZ 补足表 + 本次发起记录（含草稿）+ OA 我的流程里的 BYJBZ，带勾选汇总金额。
// 挂载方式：pages/Oa.js 的「备用金补足」页签（tab.component），data/ctx 由 _page.js 框架传入。
import { reactive, computed, watch, onBeforeUnmount } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify } from '../stores/app.js';

const STATUS_TEXT = { pending: '发起中', saved: '已暂存', failed: '未成功' };

const fmtYuan = (cents) => (cents == null ? '--' : (Number(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

export default {
  name: 'ReserveApply',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      book: '', bookLabel: '', docs: [], counts: null, records: [], issued: [], dept: null, deptReady: true,
      sub: 'issue', checked: {}, preview: null, errMsg: '', busyKey: '',
      previewing: false, applying: false, polling: false, pollLeft: 0, recordsLoading: false,
      issuedChecked: {},
    });
    let timer = 0;

    function applyData(d) {
      if (!d) return;
      st.book = d.book || '';
      st.bookLabel = d.bookLabel || '';
      st.docs = Array.isArray(d.docs) ? d.docs : [];
      st.counts = d.counts || null;
      st.records = Array.isArray(d.records) ? d.records : [];
      st.issued = Array.isArray(d.issued) ? d.issued : [];
      st.dept = d.dept || null;
      st.deptReady = d.deptReady !== false;
    }
    watch(() => props.data, (d) => {
      const prevBook = st.book;
      applyData(d);
      if (d && d.book !== prevBook) {
        st.checked = {}; st.preview = null; st.errMsg = ''; st.issuedChecked = {};
      }
      for (const k of Object.keys(st.checked)) {
        if (!st.docs.some((x) => String(x.voucherKey) === String(k))) delete st.checked[k];
      }
      for (const k of Object.keys(st.issuedChecked)) {
        if (!st.issued.some((x) => String(x.key) === String(k))) delete st.issuedChecked[k];
      }
    }, { immediate: true });

    const selectedKeys = computed(() => {
      const out = [];
      for (const d of st.docs) {
        const k = String(d.voucherKey);
        if (st.checked[k] && !out.some((x) => String(x) === k)) out.push(d.voucherKey);
      }
      return out;
    });
    const selectedVoucherCount = computed(() => selectedKeys.value.length);
    const selectedDocCount = computed(() => st.docs.filter((d) => st.checked[String(d.voucherKey)]).length);
    const pending = computed(() => st.records.find((r) => r && r.status === 'pending') || null);
    const previewRows = computed(() => (st.preview && Array.isArray(st.preview.rows) ? st.preview.rows : []));
    const previewWarnings = computed(() => (st.preview && Array.isArray(st.preview.warnings) ? st.preview.warnings : []));
    const previewTotals = computed(() => (st.preview && st.preview.totals) || null);
    const previewMain = computed(() => (st.preview && st.preview.main) || null);
    const previewStale = computed(() => {
      if (!st.preview) return false;
      const a = (st.preview.voucherKeys || []).slice().sort().join(',');
      const b = selectedKeys.value.slice().sort().join(',');
      return a !== b;
    });
    const issuedSelected = computed(() => st.issued.filter((x) => st.issuedChecked[String(x.key)]));
    const issuedCount = computed(() => st.issued.length);
    const issuedSumCents = computed(() => issuedSelected.value.reduce((s, x) => s + Number(x.amountCents || 0), 0));

    const canPreview = computed(() => selectedVoucherCount.value > 0 && !st.previewing && !st.applying);
    const canApply = computed(() => !!st.preview && !!st.preview.ok && !previewStale.value && !st.applying && !pending.value);

    // 勾选按凭证联动：勾任一张单据 = 整张凭证的待补单据一起勾上（同凭证整体进一张补足表）
    function toggle(voucherKey) {
      const k = String(voucherKey);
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
    const issuedSources = (it) => (it && it.sourceText) || (it && Array.isArray(it.sourceDocNos) && it.sourceDocNos.length ? it.sourceDocNos.join('、') : '--');
    const voucherFirst = (d, idx) => st.docs.findIndex((x) => x.voucherKey === d.voucherKey) === idx;

    async function runPreview() {
      if (!canPreview.value) return;
      st.previewing = true; st.errMsg = ''; st.preview = null;
      try {
        const r = await api.oaReserve.preview({ book: st.book || null, voucherKeys: selectedKeys.value });
        st.preview = r || null;
      } catch (e) {
        st.errMsg = (e && e.message) || String(e);
        toast('预览失败：' + st.errMsg, 'danger', 8000);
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
          const d = await api.oaReserve.context(st.book || null);
          if (d) applyData(d);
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
        const r = await api.oaReserve.apply({ book: st.book || null, voucherKeys: selectedKeys.value });
        if (r && r.record) {
          const rec = r.record;
          st.records = [rec, ...st.records.filter((x) => x && x.id !== rec.id)];
          notify(`已开始发起：备用金补足表 ${rec.rowCount} 行，合计 ¥${rec.totalText || rec.totalCents}（后台填表/签章/暂存草稿箱，约 30–60 秒）`, 'ok', 8000);
        }
        startPoll();
      } catch (e) {
        st.errMsg = (e && e.message) || String(e);
        toast('发起失败：' + st.errMsg, 'danger', 8000);
      } finally { st.applying = false; }
    }

    async function refresh() {
      if (st.recordsLoading) return;
      st.recordsLoading = true;
      try {
        const d = await api.oaReserve.context(st.book || null);
        if (d) applyData(d);
      } catch (e) { /* 刷新失败不打断页面 */ }
      finally { st.recordsLoading = false; }
    }

    async function setOverride(voucherKey, status) {
      if (st.busyKey) return;
      st.busyKey = String(voucherKey);
      try {
        await api.reserve.override({ id: voucherKey, status, apply: true, operator: 'web' });
        delete st.checked[String(voucherKey)];
        if (st.preview && (st.preview.voucherKeys || []).some((k) => String(k) === String(voucherKey))) st.preview = null;
        notify(status === 'skip' ? '已忽略该凭证（不再列入候选）' : '已标记为已补（不再列入候选）', 'ok', 5000);
        await refresh();
      } catch (e) {
        toast('处置失败：' + ((e && e.message) || String(e)), 'danger', 7000);
      } finally { st.busyKey = ''; }
    }

    function setSub(k) { st.sub = k === 'issued' ? 'issued' : 'issue'; }

    onBeforeUnmount(stopPoll);

    return {
      st, selectedKeys, selectedVoucherCount, selectedDocCount, pending,
      previewRows, previewWarnings, previewTotals, previewMain, previewStale,
      issuedSelected, issuedCount, issuedSumCents,
      canPreview, canApply, toggle, toggleIssued, statusText, oaText, rowNote, docNosText, issuedSources, voucherFirst, fmtYuan,
      runPreview, submit, refresh, setOverride, setSub,
    };
  },
  template: `<div class="wb-ep-page wb-rsv" data-view="oa-reserve">
  <div class="wb-chips wb-chips--sub" role="group" aria-label="二次筛选">
    <button type="button" class="wb-chip" :aria-pressed="st.sub === 'issue' ? 'true' : 'false'" @click="setSub('issue')">发起补足<span class="wb-chip__n">{{ st.counts ? st.counts.vouchers : 0 }}</span></button>
    <button type="button" class="wb-chip" :aria-pressed="st.sub === 'issued' ? 'true' : 'false'" @click="setSub('issued')">已发起<span class="wb-chip__n">{{ issuedCount }}</span></button>
  </div>

  <template v-if="st.sub === 'issue'">
    <div v-if="st.errMsg" class="wb-ep-hint" data-tone="danger" role="alert">{{ st.errMsg }}</div>
    <div v-if="!st.deptReady" class="wb-ep-hint" data-tone="warn">当前项目还没有配置补足表的所属部门，暂不能发起</div>
    <div v-if="st.counts && st.counts.nolink" class="wb-ep-hint" data-tone="warn">另有 {{ st.counts.nolink }} 张凭证还没关联 OA 单据（未列入下方候选；请先在凭证/单据处补挂关联）</div>

    <div class="wb-ep-subcard">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">待补足候选{{ st.bookLabel ? ' · ' + st.bookLabel : '' }}</span>
        <span class="wb-ep-muted">勾选凭证（同凭证单据联动）→ 预览补足表 → 发起备用金补足表（只暂存到 OA 草稿箱，不提交）</span>
        <span class="wb-ep-grow"></span>
        <span class="wb-ep-muted">口径：NCC 凭证贷方含 101201 外埠存款 → 关联 OA 单据；已扣历史补足表与人工忽略/已补</span>
      </div>

      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-rsv__table">
          <thead>
            <tr>
              <th class="wb-rsv-c-check">勾选</th>
              <th class="wb-rsv-c-date">凭证日期</th>
              <th class="wb-rsv-c-vno">凭证号</th>
              <th class="wb-rsv-c-docno">单据</th>
              <th class="wb-rsv-c-person">人员</th>
              <th class="wb-rsv-c-kind">业务类别</th>
              <th class="wb-rsv-c-summary">摘要</th>
              <th class="wb-rsv-c-money wb-ep-r">金额</th>
              <th class="wb-rsv-c-act">处置</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!st.docs.length"><td colspan="9" class="wb-table-empty">当前项目没有待补足的候选单据</td></tr>
            <tr v-for="(d, idx) in st.docs" :key="d.rowKey">
              <td><input type="checkbox" :checked="!!st.checked[String(d.voucherKey)]" title="同凭证单据联动：勾选后整张凭证的待补单据一起进补足表" @change="toggle(d.voucherKey)" /></td>
              <td class="wb-mono">{{ d.voucherDate || '--' }}</td>
              <td class="wb-mono">{{ d.period }} 记-{{ d.voucherNo }}</td>
              <td class="wb-mono" :title="d.title">{{ d.docNo }}</td>
              <td>{{ d.person || '--' }}</td>
              <td>{{ d.kind || '--' }}</td>
              <td :title="d.summary">{{ d.summary || '--' }}</td>
              <td class="wb-money wb-ep-r">¥{{ d.amountText || '--' }}</td>
              <td>
                <template v-if="voucherFirst(d, idx)">
                  <button type="button" class="wb-btn" :disabled="st.busyKey === String(d.voucherKey)" @click="setOverride(d.voucherKey, 'skip')">忽略</button>
                  <button type="button" class="wb-btn" :disabled="st.busyKey === String(d.voucherKey)" @click="setOverride(d.voucherKey, 'issued')">标记已补</button>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="wb-receipt__actions">
        <button type="button" class="wb-btn" data-variant="primary" :disabled="!canPreview" @click="runPreview">{{ st.previewing ? '预览中…' : '预览补足表' }}</button>
        <button type="button" class="wb-btn" data-variant="primary" :disabled="!canApply" @click="submit">{{ st.applying ? '提交中…' : '发起备用金补足表' }}</button>
        <span class="wb-ep-muted">已勾选 {{ selectedVoucherCount }} 张凭证 / {{ selectedDocCount }} 张单据</span>
        <span v-if="pending" class="wb-ep-muted">#{{ pending.id }} 填表暂存中（约 30–60 秒）</span>
        <span v-else-if="!st.preview" class="wb-ep-muted">先勾选凭证 → 点「预览补足表」→ 再点「发起备用金补足表」</span>
        <span v-else-if="previewStale" class="wb-receipt__err">勾选已变化，请重新预览</span>
        <span v-else-if="!st.preview.ok" class="wb-receipt__err">校验未通过，请先处理预览区提示</span>
        <span class="wb-ep-grow"></span>
        <span v-if="st.polling" class="wb-ep-muted">结果轮询中…（{{ st.pollLeft }}）</span>
        <button type="button" class="wb-btn" :disabled="st.recordsLoading" @click="refresh">{{ st.recordsLoading ? '刷新中…' : '刷新记录' }}</button>
      </div>
    </div>

    <div v-if="st.preview" class="wb-ep-panel">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">补足表预览 · {{ previewRows.length }} 行</span>
        <span class="wb-ep-grow"></span>
        <span v-if="previewMain" class="wb-ep-muted">报销单位：{{ previewMain.unit ? previewMain.unit.name : '--' }}</span>
        <span v-if="previewMain" class="wb-ep-muted">所属部门：{{ previewMain.dept ? previewMain.dept.name : '--' }}</span>
        <span v-if="previewMain" class="wb-ep-muted">支出期间：{{ previewMain.periodFrom || '--' }} ~ {{ previewMain.periodTo || '--' }}</span>
      </div>

      <div v-if="previewWarnings.length" class="wb-ep-hint" data-tone="danger" role="alert">
        <div v-for="(w, i) in previewWarnings" :key="i">{{ w }}</div>
      </div>
      <div v-if="previewStale" class="wb-ep-hint" data-tone="warn">勾选已变化，请重新点「预览补足表」</div>

      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-rsv__table">
          <thead>
            <tr>
              <th class="wb-rsv-c-seq">序号</th>
              <th class="wb-rsv-c-vno">凭证号</th>
              <th class="wb-rsv-c-docno">单据编号</th>
              <th class="wb-rsv-c-person">经办人</th>
              <th class="wb-rsv-c-kind">业务类别</th>
              <th class="wb-rsv-c-summary">摘要</th>
              <th class="wb-rsv-c-date">业务日期</th>
              <th class="wb-rsv-c-date">付款日期</th>
              <th class="wb-rsv-c-money wb-ep-r">金额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!previewRows.length"><td colspan="9" class="wb-table-empty">没有可发起的明细行</td></tr>
            <tr v-for="r in previewRows" :key="r.seq">
              <td class="wb-mono">{{ r.seq }}</td>
              <td class="wb-mono">{{ r.period }} 记-{{ r.voucherNo }}</td>
              <td class="wb-mono" :title="r.title">{{ r.docNo }}</td>
              <td>{{ r.person || '--' }}</td>
              <td>{{ r.kind || '--' }}</td>
              <td :title="r.summary">{{ r.summary || '--' }}</td>
              <td class="wb-mono">{{ r.date || '--' }}</td>
              <td class="wb-mono">{{ r.payDate || '--' }}</td>
              <td class="wb-money wb-ep-r">¥{{ r.amountText }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="wb-receipt__sum">
        <div class="wb-receipt__sumcell">
          <span class="wb-receipt__sumlabel">补足金额合计</span>
          <span class="wb-receipt__sumval wb-ep-total">¥{{ previewTotals ? fmtYuan(previewTotals.amountCents) : '--' }}</span>
        </div>
        <div class="wb-receipt__sumcell">
          <span class="wb-receipt__sumlabel">明细行数</span>
          <span class="wb-receipt__sumval">{{ previewTotals ? previewTotals.rowCount : '--' }}</span>
        </div>
        <div class="wb-receipt__sumcell">
          <span class="wb-receipt__sumlabel">凭证张数</span>
          <span class="wb-receipt__sumval">{{ previewTotals ? previewTotals.voucherCount : '--' }}</span>
        </div>
      </div>
    </div>

    <div class="wb-ep-panel">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">发起记录 · {{ st.records.length }} 条</span>
      </div>
      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-rsv__table">
          <thead>
            <tr>
              <th class="wb-ep-c-time">发起时间</th>
              <th class="wb-ep-c-voucher">凭证</th>
              <th class="wb-ep-c-note">源单据</th>
              <th class="wb-ep-c-num wb-ep-r">行数</th>
              <th class="wb-ep-c-money wb-ep-r">补足金额</th>
              <th class="wb-ep-c-state">状态</th>
              <th class="wb-ep-c-voucher">OA 编号</th>
              <th class="wb-ep-c-note">说明</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!st.records.length"><td colspan="8" class="wb-table-empty">当前项目还没有备用金补足表发起记录</td></tr>
            <tr v-for="r in st.records" :key="r.id">
              <td class="wb-mono">{{ r.createdAt || '--' }}</td>
              <td :title="(r.voucherNos || []).join('、')">{{ (r.voucherNos || []).join('、') || '--' }}</td>
              <td :title="docNosText(r)">{{ docNosText(r) }}</td>
              <td class="wb-ep-r wb-mono">{{ r.rowCount }}</td>
              <td class="wb-money wb-ep-r">¥{{ r.totalText || '--' }}</td>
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
    <div class="wb-ep-panel">
      <div class="wb-ep-panel__bar">
        <span class="wb-ep-panel__title">已发起 · 备用金补足表 · {{ st.issued.length }} 条</span>
        <span class="wb-ep-muted">历史已补、本次发起的草稿，以及 OA 我的流程里的补足表</span>
        <span class="wb-ep-grow"></span>
        <button type="button" class="wb-btn" :disabled="st.recordsLoading" @click="refresh">{{ st.recordsLoading ? '刷新中…' : '刷新' }}</button>
      </div>
      <div class="wb-ep-panel__scroll">
        <table class="wb-table wb-rsv__table">
          <thead>
            <tr>
              <th class="wb-rsv-c-check">勾选</th>
              <th class="wb-rsv-c-date">日期</th>
              <th class="wb-rsv-c-docno">补足表编号</th>
              <th class="wb-rsv-c-summary">来源单据</th>
              <th class="wb-rsv-c-num wb-ep-r">行数</th>
              <th class="wb-rsv-c-money wb-ep-r">补足金额</th>
              <th class="wb-rsv-c-status">审批状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!st.issued.length"><td colspan="7" class="wb-table-empty">还没有已发起的备用金补足表</td></tr>
            <tr v-for="it in st.issued" :key="it.key">
              <td><input type="checkbox" :checked="!!st.issuedChecked[String(it.key)]" @change="toggleIssued(it.key)" /></td>
              <td class="wb-mono">{{ it.date || '--' }}</td>
              <td class="wb-mono">{{ it.displayNo || it.docNo || '--' }}</td>
              <td :title="issuedSources(it)">{{ issuedSources(it) }}</td>
              <td class="wb-ep-r wb-mono">{{ it.rowCount == null ? '--' : it.rowCount }}</td>
              <td class="wb-money wb-ep-r">{{ it.amountCents == null ? '--' : '¥' + fmtYuan(it.amountCents) }}</td>
              <td>{{ it.statusText || '--' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="wb-receipt__actions">
        <span class="wb-ep-muted">已选 {{ issuedSelected.length }} 张</span>
        <span class="wb-ep-total">补足金额合计：¥{{ fmtYuan(issuedSumCents) }}</span>
        <span class="wb-ep-grow"></span>
      </div>
    </div>
  </template>
</div>`,
};
