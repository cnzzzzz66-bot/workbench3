// 豁免 → 未完结 OA 流程按单号抓进工作台（2026-12-31 用户拍板）
// 用户口径：
//   ① OA 流程第 5 个页签「豁免」（单据 / 税金 / 收款 / 借款 / 豁免）；
//   ② 针对未完结的自有 OA 流程（审批中），填 OA 单据编号 → 后端抓 OA 详情 → 写入工作台，
//      像正常完结单据一样显示与处理（照常计入未记账 / 未闭环 / 待办 / 月结等全部统计，不剔除）；
//   ③ 已登记的豁免单列在下方，仅在尚未产生下游（发票 / 凭证 / 草稿 / 人工裁定 / 附件）时可撤销。
// 交互：填单号（+ 可选备注）→ 点「抓取并豁免」（后台抓 OA 详情约 6~10 秒）→ 成功后刷新清单。
// 挂载方式：pages/Oa.js 的「豁免」页签（tab.component），data/ctx 由 _page.js 框架传入。
import { reactive, computed, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { toast, notify } from '../stores/app.js';

const yuanText = (cents) => (cents == null ? '--' : (Number(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

export default {
  name: 'OaWaiver',
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  emits: ['reload'],
  setup(props, { emit }) {
    const st = reactive({
      docNo: '', note: '',
      rows: [], total: 0,
      busy: false, revokingId: null, confirmId: null,
      errMsg: '', last: null,
    });

    function applyData(d) {
      if (!d) return;
      st.rows = Array.isArray(d.rows) ? d.rows : [];
      st.total = Number(d.total || st.rows.length);
    }
    watch(() => props.data, (d) => applyData(d), { immediate: true });

    const docNoTrim = computed(() => String(st.docNo || '').trim());
    const canSubmit = computed(() => !!docNoTrim.value && !st.busy);

    async function submit() {
      if (!canSubmit.value) return;
      st.busy = true; st.errMsg = ''; st.last = null; st.confirmId = null;
      try {
        const r = await api.waiver.add({ docNo: docNoTrim.value, note: String(st.note || '').trim(), apply: true });
        st.last = r || null;
        st.docNo = ''; st.note = '';
        const invN = (r && r.invoiceSync && !r.invoiceSync.error) ? Number(r.invoiceSync.invoiceRows || 0) : 0;
        notify('已豁免并写入工作台：' + ((r && (r.title || r.docNo)) || docNoTrim.value)
          + (invN > 0 ? '（发票明细 ' + invN + ' 张已挂上）' : '') + '（按正常单据处理）', 'ok', 8000);
        emit('reload');
      } catch (e) {
        st.errMsg = (e && e.message) || String(e);
        toast('豁免失败：' + st.errMsg, 'danger', 8000);
      } finally { st.busy = false; }
    }

    async function doRevoke(r) {
      if (st.revokingId) return;
      if (st.confirmId !== r.id) { st.confirmId = r.id; return; }
      st.revokingId = r.id; st.errMsg = '';
      try {
        await api.waiver.revoke({ id: r.id, docNo: r.docNo, apply: true });
        st.confirmId = null;
        notify('已撤销豁免：' + r.docNo, 'ok', 6000);
        emit('reload');
      } catch (e) {
        st.errMsg = (e && e.message) || String(e);
        toast('撤销失败：' + st.errMsg, 'danger', 8000);
      } finally { st.revokingId = null; }
    }
    function cancelRevoke() { st.confirmId = null; }

    return { st, docNoTrim, canSubmit, submit, doRevoke, cancelRevoke, yuanText };
  },
  template: `<div class="wb-ep-page wb-waiver" data-view="oa-waiver">
  <div class="wb-ep-subcard">
    <div class="wb-ep-panel__bar">
      <span class="wb-ep-panel__title">豁免未完结 OA 流程</span>
      <span class="wb-ep-grow"></span>
      <span class="wb-ep-muted">只登记 OA 里还没办结的流程（审批中）；写入后按正常单据处理，照常计入全部统计</span>
    </div>

    <div class="wb-receipt__grid">
      <label class="wb-receipt__field">
        <span>OA 单据编号</span>
        <input class="wb-confirm__input" placeholder="从 OA 复制的单据编号" :value="st.docNo" :disabled="st.busy" @input="st.docNo = $event.target.value" @keyup.enter="submit" />
      </label>
      <label class="wb-receipt__field">
        <span>备注（可选）</span>
        <input class="wb-confirm__input" placeholder="为什么提前拉进工作台" :value="st.note" :disabled="st.busy" @input="st.note = $event.target.value" />
      </label>
    </div>

    <div v-if="st.errMsg" class="wb-ep-hint" data-tone="danger" role="alert">{{ st.errMsg }}</div>

    <div class="wb-receipt__actions">
      <button type="button" class="wb-btn" data-variant="primary" :disabled="!canSubmit" @click="submit">{{ st.busy ? '抓取 OA 详情并写入…（约 6–10 秒）' : '抓取并豁免' }}</button>
      <span v-if="st.last" class="wb-ep-muted">已写入：{{ st.last.title || st.last.docNo }} · {{ st.last.project || '--' }} · {{ st.last.statusLabel || st.last.status || '--' }}</span>
    </div>
  </div>

  <div class="wb-ep-panel">
    <div class="wb-ep-panel__bar">
      <span class="wb-ep-panel__title">已登记豁免 · {{ st.total }} 条</span>
    </div>
    <div class="wb-ep-panel__scroll">
      <table class="wb-table wb-receipt__table">
        <thead>
          <tr>
            <th class="wb-ep-c-time">登记时间</th>
            <th class="wb-ep-c-note">单据编号</th>
            <th class="wb-ep-c-note">标题</th>
            <th class="wb-ep-c-note">项目</th>
            <th class="wb-ep-c-money wb-ep-r">金额</th>
            <th class="wb-ep-c-state">状态</th>
            <th class="wb-ep-c-state">OA 流程状态</th>
            <th class="wb-ep-c-note">备注</th>
            <th class="wb-ep-c-state">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!st.rows.length"><td colspan="9" class="wb-table-empty">当前项目还没有豁免登记</td></tr>
          <tr v-for="r in st.rows" :key="r.id">
            <td class="wb-mono">{{ r.createdAt || '--' }}</td>
            <td class="wb-mono">{{ r.docNo || '--' }}</td>
            <td :title="r.title">{{ r.title || '--' }}</td>
            <td>{{ r.project || '--' }}</td>
            <td class="wb-money wb-ep-r">{{ r.amountCents == null ? '--' : '¥' + yuanText(r.amountCents) }}</td>
            <td><span :data-status="r.status || ''">{{ r.statusLabel || '--' }}</span></td>
            <td>{{ r.oaStatus || '--' }}</td>
            <td :title="r.note || ''">{{ r.note || '--' }}</td>
            <td>
              <template v-if="st.confirmId === r.id">
                <button type="button" class="wb-btn" data-variant="danger" :disabled="st.revokingId === r.id" @click="doRevoke(r)">{{ st.revokingId === r.id ? '撤销中…' : '确认撤销' }}</button>
                <button type="button" class="wb-btn" :disabled="st.revokingId === r.id" @click="cancelRevoke">取消</button>
              </template>
              <button v-else type="button" class="wb-btn" :disabled="!!st.revokingId" @click="doRevoke(r)">撤销</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</div>`,
};
