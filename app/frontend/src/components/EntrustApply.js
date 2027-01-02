// 委托付款：资金计划（按当前项目）→ 展开明细 → 勾选发起 NC-普通委托付款申请 OA 草稿（只暂存，不提交）
//   2026-12-06 v2 口径：
//     ① 计划单在委托付款板块按项目列，OA 流程板块不再显示资金计划；
//     ② 计划单点开才显示明细（一行一张单），不做一锅粥的扁平列表；
//     ③ 「已发起」= 本工作台草稿 + 历史委托付款单（自动扣减，防重复发起）；
//     ④ 资金计划调整申请（XMZJFPJHTZ）2026-12-21 接入：明细行批准数 = 计划内批准数 + 计划外批准数，
//        与计划单同样可展开、勾选发起委托付款；
//     ⑤ 客商开户行/账号从历史单反查带出；
//     ⑥ 批量发起后自动回读草稿箱标题核对。
//   后端：GET /api/v3/entrust-plan/docs · POST /api/v3/entrust-plan/refresh · POST /api/v3/entrust-hist/refresh
//        POST /api/v3/entrust-pay/batch · POST /api/v3/entrust-pay/batch/:id/run · GET /api/v3/entrust-pay/batch/:id
//        POST /api/v3/entrust-pay/batch/:id/verify
//   2026-12-31 晚：从独立路由页（pages/EntrustPay.js）迁入 OA 流程第 8 个页签「资金计划」→ components/EntrustApply.js，
//   根节点改为 .wb-ep-page[data-view="oa-entrust"]（与经办人甲/备用金补足同构，挂 tab.component）。
//   2026-12-18 用户第 2 条：本页是独立路由组件（不经 _page.js），原来根节点直接是 .wb-page，
//   既没有 .wb-page__left 的内边距/滚动，表格也没有 .wb-table-scroll 容器，整页贴边、右侧被裁、
//   不能滚动。现改为与其它页面同一套骨架（.wb-page > .wb-page__left > .wb-table-wrap /
//   .wb-table-tools / .wb-table-scroll），展开行用整格 .wb-ep-expandcell + 内嵌面板，折叠/展开分明。
import { reactive, computed, onMounted, onBeforeUnmount, watch } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, toast, notify } from '../stores/app.js';
import BatchConfirm from './BatchConfirm.js';

const toCents = (s) => {
  const n = Number(String(s == null ? '' : s).replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};
const yuan2 = (c) => (c == null ? '--' : (c / 100).toFixed(2));
const money = (c) => (c == null ? '--' : (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

export default {
  name: 'EntrustApply',
  components: { BatchConfirm },
  // 2026-12-31 晚：挂 OA 页签后 _page.js 会传 data/ctx（tab.component），声明 props 避免 fallthrough 到根节点
  props: { data: { type: Object, default: null }, ctx: { type: Object, default: null } },
  setup() {
    const st = reactive({
      loading: false, error: '', fetchedAt: '', book: '', docs: [], unmatched: [], otherProjectDocs: 0,
      busy: false, refreshing: false, histRefreshing: false,
      confirmOpen: false, batch: null, verify: null, polling: false, pollLeft: 0,
    });
    const sel = reactive({ keys: [] });
    const edit = reactive({ amount: {}, summary: {} });
    const open = reactive({ ids: {} });

    const keyOf = (r) => `${r.planFdId}#${r.rowIndex}`;
    const isSel = (r) => sel.keys.includes(keyOf(r));
    const docOpen = (d) => !!open.ids[d.planFdId];

    const bookLabel = computed(() => {
      const p = app.projects.find(x => x.key === app.book);
      return p ? p.label : (app.book || '全部');
    });
    const allRows = computed(() => st.docs.reduce((s, d) => s.concat(d.rows || []), []));
    const selectable = computed(() => allRows.value.filter(r => !r.blocked && r.availableCents > 0));
    const selected = computed(() => allRows.value.filter(r => isSel(r)));
    const totalCents = computed(() => selected.value.reduce((s, r) => s + (toCents(edit.amount[keyOf(r)]) || 0), 0));
    const overLimit = computed(() => selected.value.some(r => (toCents(edit.amount[keyOf(r)]) || 0) > (r.availableCents || 0)));
    const adjustDocs = computed(() => st.docs.filter(d => d.isAdjust));
    const planDocs = computed(() => st.docs.filter(d => !d.isAdjust));
    const totals = computed(() => st.docs.reduce((a, d) => ({
      approved: a.approved + d.approvedCents, used: a.used + d.usedCents, available: a.available + d.availableCents,
      adjustApproved: a.adjustApproved + (d.isAdjust ? d.approvedCents : 0),
    }), { approved: 0, used: 0, available: 0, adjustApproved: 0 }));

    function ensureEdit(r) {
      const k = keyOf(r);
      if (edit.amount[k] === undefined) edit.amount[k] = yuan2(r.availableCents > 0 ? r.availableCents : r.approvedCents);
      if (edit.summary[k] === undefined) edit.summary[k] = `付${r.payeeName}${(r.subjectName || '').replace(/^应付账款\//, '')}`;
    }

    async function load() {
      st.loading = true; st.error = '';
      try {
        const d = await api.entrust.docs({ book: app.book || null, includeAdjust: 1 });
        st.docs = d.docs || [];
        st.unmatched = d.unmatched || [];
        st.otherProjectDocs = d.otherProjectDocs || 0;
        st.fetchedAt = d.fetchedAt || '';
        st.book = d.book || '';
        for (const doc of st.docs) {
          for (const r of (doc.rows || [])) ensureEdit(r);
        }
        // 默认展开最近一张有明细的单（计划单或调整单），避免进来一片折叠什么都看不到
        const first = st.docs.find(x => x.rows.length);
        if (first && !Object.keys(open.ids).length) open.ids[first.planFdId] = true;
      } catch (e) { st.error = e.message || String(e); }
      finally { st.loading = false; }
    }

    function toggleDoc(d) {
      if (!d.rows.length) return;
      open.ids[d.planFdId] = !open.ids[d.planFdId];
    }

    function toggleRow(r) {
      if (r.blocked || r.availableCents <= 0) return;
      const k = keyOf(r);
      const i = sel.keys.indexOf(k);
      if (i >= 0) sel.keys.splice(i, 1); else { sel.keys.push(k); ensureEdit(r); }
    }

    function selectAll() {
      sel.keys = selectable.value.map(keyOf);
      for (const r of selectable.value) ensureEdit(r);
    }

    function clearSel() { sel.keys = []; }

    async function refreshPlans() {
      if (st.refreshing) return;
      st.refreshing = true;
      try {
        const r = await api.entrust.refresh({ pages: 3, monthsBack: 6 });
        const gone = (r.reconciled && r.reconciled.vanished) || 0;
        const adj = r.adjustPlans ? `（含调整 ${r.adjustPlans} 张 / ${r.adjustRows} 行）` : '';
        toast(`资金计划：${r.plans} 张 / ${r.rows} 行${adj}${r.skipped && r.skipped.length ? `（跳过 ${r.skipped.length}）` : ''}${gone ? `；回收 OA 已删草稿 ${gone} 张，额度已释放` : ''}`, 'ok');
        // 抓完计划单顺手补历史付款，否则「已发起」扣减是空的
        const h = await api.entrust.histRefresh({ pages: 3 });
        toast(`历史付款单：${h.pays} 张（本地 ${h.local} 张，其余抓详情补齐）`, 'ok');
        await load();
      } catch (e) { toast('刷新失败：' + (e.message || e), 'danger'); }
      finally { st.refreshing = false; }
    }

    async function refreshHist() {
      if (st.histRefreshing) return;
      st.histRefreshing = true;
      try {
        const h = await api.entrust.histRefresh({ pages: 3 });
        toast(`历史付款单：${h.pays} 张${h.skipped && h.skipped.length ? `（跳过 ${h.skipped.length}）` : ''}`, 'ok');
        await load();
      } catch (e) { toast('刷新历史单失败：' + (e.message || e), 'danger'); }
      finally { st.histRefreshing = false; }
    }

    function askConfirm() {
      if (!selected.value.length) { toast('先勾选要发起的明细行', 'warn'); return; }
      const bad = selected.value.filter(r => !(toCents(edit.amount[keyOf(r)]) > 0));
      if (bad.length) { toast('有行的申请金额不是正数：' + bad.map(r => r.payeeName).join('、'), 'warn'); return; }
      st.confirmOpen = true;
    }

    async function submit() {
      if (!st.confirmOpen || st.busy || !selected.value.length) return;
      st.busy = true;
      try {
        const items = selected.value.map(r => ({
          planFdId: r.planFdId,
          rowIndex: r.rowIndex,
          amountCents: toCents(edit.amount[keyOf(r)]),
          summary: edit.summary[keyOf(r)] || null,
        }));
        const b = await api.entrust.createBatch({ items });
        if (b.problems && b.problems.length) notify(`有 ${b.problems.length} 条未生成：${b.problems.map(p => p.why).join('；')}`, 'warn');
        await api.entrust.run(b.batchId);
        st.confirmOpen = false;
        sel.keys = [];
        notify(`批次 ${b.batchId} 已启动（${b.count} 张，合计 ¥${money(b.totalCents)}），只暂存不提交`, 'ok');
        poll(b.batchId);
        await load();
      } catch (e) { toast('发起失败：' + (e.message || e), 'danger'); }
      finally { st.busy = false; }
    }

    let timer = 0;
    async function poll(batchId) {
      st.polling = true; st.pollLeft = 24;
      const tick = async () => {
        try {
          const d = await api.entrust.batch(batchId);
          st.batch = d;
          const done = d.counts.saved + d.counts.failed + d.counts.skipped;
          if (done >= d.counts.total) {
            st.polling = false;
            await verify(batchId);
            await load();
            return;
          }
        } catch (e) { /* 结果文件还没生成，继续等 */ }
        if (st.pollLeft <= 0) { st.polling = false; notify(`批次 ${batchId} 仍在执行，稍后点「核对草稿」看结果`, 'warn'); return; }
        st.pollLeft -= 1;
        timer = setTimeout(tick, 4000);
      };
      timer = setTimeout(tick, 3000);
    }

    /** 回读草稿箱标题核对（fill.js 的 ok 只是页面自检，不等于 OA 真存下） */
    async function verify(batchId) {
      try {
        const v = await api.entrust.verify(batchId);
        st.verify = v;
        notify(`草稿核对：一致 ${v.ok} / 不符 ${v.mismatch} / 未找到 ${v.missing}`, (v.mismatch || v.missing) ? 'warn' : 'ok');
        const d = await api.entrust.batch(batchId);
        st.batch = d;
      } catch (e) { toast('草稿核对失败：' + (e.message || e), 'danger'); }
    }

    onMounted(load);
    watch(() => app.book, () => { sel.keys = []; open.ids = {}; load(); });
    onBeforeUnmount(() => { if (timer) clearTimeout(timer); });

    return {
      st, sel, edit, keyOf, isSel, docOpen, toggleDoc, toggleRow, selectAll, clearSel,
      selected, selectable, totalCents, overLimit, totals, planDocs, adjustDocs, bookLabel,
      load, refreshPlans, refreshHist, askConfirm, submit, verify, money, yuan2, toCents,
    };
  },
  template: `<div class="wb-ep-page wb-entrust" data-view="oa-entrust">
    <div class="wb-page__bar">
      <div class="wb-page__actions">
        <button type="button" class="wb-btn" data-variant="primary" :disabled="st.refreshing || st.histRefreshing" @click="refreshPlans">{{ st.refreshing ? '抓取中…' : '刷新资金计划' }}</button>
        <button type="button" class="wb-btn" :disabled="st.histRefreshing || st.refreshing" @click="refreshHist">{{ st.histRefreshing ? '抓取中…' : '刷新历史付款' }}</button>
      </div>
    </div>

    <div v-if="st.error" class="wb-ep-hint" data-tone="danger" role="alert">{{ st.error }}</div>
    <div v-if="st.unmatched.length" class="wb-ep-hint" data-tone="warn" role="note">
      有 {{ st.unmatched.length }} 组历史付款单找不到对应计划明细（合计 ¥{{ money(st.unmatched.reduce((s, u) => s + u.restCents, 0)) }}），未参与扣减，请人工核对。
    </div>

    <div class="wb-table-wrap">
      <div class="wb-table-tools">
        <span class="wb-table-count">计划单 {{ planDocs.length }} 张<template v-if="adjustDocs.length"> · 调整单 {{ adjustDocs.length }} 张</template> · 批准 ¥{{ money(totals.approved) }}<template v-if="totals.adjustApproved">（含调整 ¥{{ money(totals.adjustApproved) }}）</template> · 可发 ¥{{ money(totals.available) }}</span>
        <button type="button" class="wb-btn" v-if="selectable.length" @click="selectAll">全选可发</button>
        <span class="wb-ep-grow"></span>
        <span class="wb-ep-muted" v-if="st.fetchedAt">数据抓取于 {{ st.fetchedAt }}</span>
      </div>
      <div class="wb-table-scroll wb-ep-scroll">
        <table class="wb-table wb-ep-docs">
          <thead>
            <tr>
              <th class="wb-ep-c-open"></th>
              <th class="wb-ep-c-month">计划年月</th>
              <th>计划单号</th>
              <th class="wb-ep-c-rows wb-ep-r">明细行</th>
              <th class="wb-ep-c-approved wb-ep-r">批准数</th>
              <th class="wb-ep-c-used wb-ep-r">已发起</th>
              <th class="wb-ep-c-avail wb-ep-r">可发</th>
              <th class="wb-ep-c-state">状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="st.loading"><td colspan="8" class="wb-table-empty">加载中…</td></tr>
            <tr v-else-if="!st.docs.length"><td colspan="8" class="wb-table-empty">当前项目还没有资金计划</td></tr>
            <template v-for="d in st.docs" :key="d.planFdId">
              <tr class="wb-row wb-ep-docrow" :data-adjust="d.isAdjust ? '1' : null" :data-open="docOpen(d) ? '1' : null" @click="toggleDoc(d)">
                <td class="wb-ep-c-open"><span v-if="d.rows.length" class="wb-ep-caret" :data-open="docOpen(d) ? '1' : null"></span></td>
                <td class="wb-mono">{{ d.planMonth || '--' }}</td>
                <td :title="d.docNo || d.planFdId">
                  <div class="wb-ep-docno">{{ d.docNo || d.planFdId }}<span v-if="d.isAdjust" class="wb-ep-tag" title="资金计划调整申请：批准数 = 计划内批准数 + 计划外批准数">调整</span></div>
                  <div class="wb-ep-sub" v-if="d.orgName">{{ d.orgName }}</div>
                </td>
                <td class="wb-ep-r wb-mono">{{ d.rowCount }}</td>
                <td class="wb-money wb-ep-r">{{ money(d.approvedCents) }}</td>
                <td class="wb-money wb-ep-r">
                  {{ money(d.usedCents) }}
                  <div class="wb-ep-sub" v-if="d.usedCents">工作台 {{ money(d.draftedCents) }} · 历史 {{ money(d.histUsedCents) }}</div>
                </td>
                <td class="wb-money wb-ep-r">{{ money(d.availableCents) }}</td>
                <td class="wb-ep-state">
                  <span v-if="d.skipReason" class="wb-ep-warn">{{ d.skipReason }}</span>
                  <span v-else-if="d.isAdjust && d.availableCents <= 0" class="wb-ep-muted">调整 · 已发完</span>
                  <span v-else-if="d.isAdjust" class="wb-ep-ok">调整 · 可发起</span>
                  <span v-else-if="d.availableCents <= 0" class="wb-ep-muted">已发完</span>
                  <span v-else class="wb-ep-muted">可发起</span>
                </td>
              </tr>
              <tr v-if="d.rows.length && docOpen(d)" :key="d.planFdId + '-rows'">
                <td colspan="8" class="wb-ep-expandcell">
                  <div class="wb-ep-panel">
                    <div class="wb-ep-panel__bar">
                      <span class="wb-ep-panel__title">{{ d.isAdjust ? '调整明细' : '计划明细' }} · {{ d.rows.length }} 行</span>
                      <span class="wb-ep-grow"></span>
                      <span class="wb-ep-muted" v-if="d.docNo">{{ d.docNo }}</span>
                    </div>
                    <div class="wb-ep-panel__scroll">
                      <table class="wb-table wb-ep-rows wb-ep-rows--entrust">
                        <thead>
                          <tr>
                            <th class="wb-ep-c-chk"></th>
                            <th class="wb-ep-c-subj">科目</th>
                            <th class="wb-ep-c-payee">收款单位</th>
                            <th class="wb-ep-c-approved wb-ep-r">批准数</th>
                            <th class="wb-ep-c-used wb-ep-r">已发起</th>
                            <th class="wb-ep-c-avail wb-ep-r">可发</th>
                            <th class="wb-ep-c-amt wb-ep-r">申请金额</th>
                            <th class="wb-ep-c-sum">摘要</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr v-for="r in d.rows" :key="keyOf(r)" :data-blocked="r.blocked ? '1' : null">
                            <td><input type="checkbox" :checked="isSel(r)" :disabled="r.blocked || r.availableCents <= 0" @change="toggleRow(r)" /></td>
                            <td class="wb-ep-c-subj">{{ r.subjectCode }} {{ r.subjectName }}</td>
                            <td class="wb-ep-c-payee">
                              {{ r.payeeName }}
                              <div class="wb-ep-sub" v-if="r.teamName && r.teamName !== '未确认'">班组：{{ r.teamName }}</div>
                            </td>
                            <td class="wb-money wb-ep-r">
                              {{ money(r.approvedCents) }}
                              <div class="wb-ep-sub" v-if="r.isAdjust">计划内 {{ money(r.approvedInCents || 0) }} · 计划外 {{ money(r.approvedOutCents || 0) }}</div>
                            </td>
                            <td class="wb-money wb-ep-r">
                              {{ money(r.usedCents) }}
                              <div class="wb-ep-sub" v-if="r.histCents">历史 {{ money(r.histCents) }}</div>
                            </td>
                            <td class="wb-money wb-ep-r">{{ money(r.availableCents) }}</td>
                            <td class="wb-ep-amtcell">
                              <input class="wb-ep-amt" :value="edit.amount[keyOf(r)]" :disabled="!isSel(r)" @click.stop @input="edit.amount[keyOf(r)] = $event.target.value" />
                            </td>
                            <td class="wb-ep-sumcell"><input class="wb-ep-sum" :value="edit.summary[keyOf(r)]" :disabled="!isSel(r)" :title="edit.summary[keyOf(r)]" @click.stop @input="edit.summary[keyOf(r)] = $event.target.value" /></td>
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

    <div class="wb-ep-footbar" v-if="selected.length">
      <span>已选 <b>{{ selected.length }}</b> 张</span>
      <span class="wb-ep-total" :data-tone="overLimit ? 'danger' : null">合计 ¥{{ money(totalCents) }}</span>
      <span v-if="overLimit" class="wb-ep-warn">有行超过可发额度</span>
      <span class="wb-ep-grow"></span>
      <button type="button" class="wb-btn" @click="clearSel">清空</button>
      <button type="button" class="wb-btn" data-variant="primary" :disabled="st.busy" @click="askConfirm">发起 {{ selected.length }} 张（暂存草稿）</button>
    </div>

    <div v-if="st.batch" class="wb-ep-result">
      <div class="wb-ep-result__row">
        <b>批次 {{ st.batch.batchId }}</b>
        <span>成功 {{ st.batch.counts.saved }}</span><span>失败 {{ st.batch.counts.failed }}</span>
        <span>跳过 {{ st.batch.counts.skipped }}</span><span>待执行 {{ st.batch.counts.pending }}</span>
        <span v-if="st.batch.counts.verified || st.batch.counts.verifyMismatch">草稿核对 一致 {{ st.batch.counts.verified }} / 不符 {{ st.batch.counts.verifyMismatch }}</span>
        <span v-if="st.polling" class="wb-ep-muted">执行中…（{{ st.pollLeft }}）</span>
        <span class="wb-ep-grow"></span>
        <button type="button" class="wb-btn" :disabled="st.polling" @click="verify(st.batch.batchId)">核对草稿</button>
      </div>
      <div v-for="it in st.batch.items" :key="it.key" class="wb-ep-result__row">
        <span class="wb-ep-muted">{{ it.key }}</span>
        <span class="wb-money">¥{{ money(it.amountCents) }}</span>
        <span v-if="it.status === 'saved'" class="wb-ep-muted">已暂存 OA 单号 {{ it.oaFdId }}</span>
        <span v-else-if="it.status === 'vanished'" class="wb-ep-warn">OA 草稿已删除，额度已释放</span>
        <span v-else-if="it.status === 'pending'" class="wb-ep-muted">执行中…</span>
        <span v-else class="wb-ep-block">{{ it.status }}：{{ it.error }}</span>
        <span v-if="it.verifyStatus === 'ok'" class="wb-ep-ok">草稿核对一致</span>
        <span v-else-if="it.verifyStatus === 'mismatch'" class="wb-ep-warn">草稿标题不符</span>
        <span v-else-if="it.verifyStatus === 'missing'" class="wb-ep-block">草稿箱未找到</span>
      </div>
    </div>

    <BatchConfirm v-if="st.confirmOpen" title="确认发起" action-label="确认发起" :busy="st.busy"
      :disabled="!selected.length" @cancel="st.confirmOpen = false" @confirm="submit">
      <p>将生成 <b>{{ selected.length }}</b> 张「NC-普通委托付款申请」OA 草稿，合计 <b class="wb-ep-total">¥{{ money(totalCents) }}</b>。</p>
      <p class="wb-ep-warn">只暂存到草稿箱，不提交审批。</p>
      <ul class="wb-ep-list">
        <li v-for="r in selected" :key="'c' + keyOf(r)">
          {{ r.payeeName }} · {{ r.subjectCode }} · ¥{{ money(toCents(edit.amount[keyOf(r)])) }}<span v-if="r.isAdjust" class="wb-ep-tag">调整</span>
        </li>
      </ul>
    </BatchConfirm>
</div>`,
};
