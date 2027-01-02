// 设置 →「账簿」页签（2026-12-20 阶段 7）：已配置账套一览 + 「新建账套」向导入口
import { ref, computed, onMounted } from '../vue.js';
import { api } from '../api/endpoints.js';
import { app, setBook, toast, friendlyError } from '../stores/app.js';
import BookWizard from './BookWizard.js';

export default {
  name: 'BooksPanel',
  components: { BookWizard },
  props: { data: { default: null }, ctx: { type: Object, default: () => ({}) } },
  setup(props) {
    const st = ref(props.data || null);
    const loading = ref(false);
    const err = ref('');
    const open = ref(false);

    async function load() {
      loading.value = true; err.value = '';
      try { st.value = await api.settings.books(); }
      catch (e) { err.value = friendlyError(e) || '加载失败'; }
      finally { loading.value = false; }
    }
    function onSaved() { load(); }
    function onCreated(key) {
      setBook(key);
      toast('已切换到新账套，请到「财务看板 · 项目维护」填写项目档案', 'info');
    }
    const configBooks = computed(() => (st.value && st.value.configBooks) || []);
    const scopeText = computed(() => {
      const s = (st.value && st.value.scope) || {};
      return (s.books || []).join('、') || '未设置';
    });
    const mirror = computed(() => (st.value && st.value.books) || []);
    onMounted(() => { if (!st.value) load(); });

    return { st, loading, err, open, load, onSaved, onCreated, configBooks, scopeText, mirror, app };
  },
  template: `<div class="wb-bw__panel" data-books-panel>
    <div class="wb-bw__pbar">
      <span class="wb-bw__note">配置文件：{{ (st && st.configFile) || '配置目录' }} · 纳入范围：{{ scopeText }}</span>
      <span class="wb-bw__pacts">
        <button type="button" class="wb-btn" :disabled="loading" @click="load">{{ loading ? '刷新中…' : '刷新' }}</button>
        <button type="button" class="wb-btn" data-variant="primary" @click="open = true">＋ 新建账套</button>
      </span>
    </div>
    <p v-if="err" class="wb-bw__err">{{ err }}</p>
    <table class="wb-bw__table">
      <thead><tr><th>编码</th><th>简称</th><th>项目</th><th>NCC 主键</th><th>易税项目 ID</th><th>范围</th><th>年度</th><th>起始期间</th></tr></thead>
      <tbody>
        <tr v-for="b in configBooks" :key="b.key">
          <td>{{ b.key }}</td><td>{{ b.label }}</td><td>{{ b.project || '--' }}</td>
          <td class="wb-bw__mono">{{ b.pk || '--' }}</td><td>{{ b.yishuiProId || '--' }}</td>
          <td>{{ b.inScope ? '纳入' : '不纳入' }}</td>
          <td>{{ (b.fiscalYears || []).join('、') || '--' }}</td>
          <td>{{ b.periodFrom || '--' }}</td>
        </tr>
        <tr v-if="!configBooks.length"><td colspan="8">暂无账套配置</td></tr>
      </tbody>
    </table>
    <h4 class="wb-bw__sub">库内镜像（账簿缓存表）</h4>
    <table class="wb-bw__table">
      <thead><tr><th>编码</th><th>简称</th><th>主键</th><th>项目</th><th>纳入</th><th>更新时间</th></tr></thead>
      <tbody>
        <tr v-for="b in mirror" :key="b.key">
          <td>{{ b.key }}</td><td>{{ b.label }}</td><td class="wb-bw__mono">{{ b.pk || '--' }}</td>
          <td>{{ b.project_name || '--' }}</td><td>{{ b.in_scope ? '纳入' : '不纳入' }}</td><td>{{ b.updated_at || '--' }}</td>
        </tr>
        <tr v-if="!mirror.length"><td colspan="6">库内还没有账簿镜像</td></tr>
      </tbody>
    </table>
    <BookWizard :open="open" @close="open = false" @saved="onSaved" @created="onCreated" />
  </div>`,
};
