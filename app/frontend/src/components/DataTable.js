// 数据表：排序（asc→desc→无；服务端分页时交给服务端）、多选（批量操作插槽）、固定表头、列显隐本地保存、J/K/Enter 键盘（只在当前页签）
//   progressive：全量数据分批渲染（每帧追加一批，不截断，NCC 凭证用）；否则超过 pageSize 显示「显示更多」
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from '../vue.js';
import { useTableColumns } from '../lib/useTableColumns.js';
import { useTableSelection } from '../lib/useTableSelection.js';
import { keyAction, moveIndex } from '../lib/keys.js';
import { textOf } from '../lib/pick.js';
import { displayText, objectText, codeLabel, sellerText } from '../lib/labels.js';
import { dateText, yuan } from '../lib/format.js';

const SELLER_COLS = new Set(['seller_name', 'sellerName', 'seller']);
import { storage, app } from '../stores/app.js';
import { useTab } from '../stores/tabctx.js';
import Money from './Money.js';
import StatusBadge from './StatusBadge.js';
import StatusSteps from './StatusSteps.js';
import FlagList from './FlagList.js';
import Badge from './Badge.js';

export default {
  name: 'DataTable',
  components: { Money, StatusBadge, StatusSteps, FlagList, Badge },
  props: {
    rows: { type: Array, default: () => [] },
    columns: { type: Array, default: () => [] },
    rowKey: { type: [String, Function], default: null },
    tableId: { type: String, default: '' },
    selectable: { type: Boolean, default: false },
    keyboard: { type: Boolean, default: false },
    activeKey: { type: [String, Number], default: null },
    pageSize: { type: Number, default: 200 },
    emptyText: { type: String, default: '没有符合条件的记录' },
    emptyHint: { type: String, default: '' },
    dense: { type: Boolean, default: false },
    serverSort: { type: Boolean, default: false },
    progressive: { type: Boolean, default: false },
    chunk: { type: Number, default: 120 },
    countText: { type: String, default: '' },
    loading: { type: Boolean, default: false },
    // 2026-12-03 P9：行内理由（返回 { text, tone } 或字符串）。用于候选的判重理由/置信度说明，
    // 目的是一眼看到"为什么这行要人核对"，不必点开详情。
    rowNote: { type: Function, default: null },
    // 2026-12-03 P9：行级是否可选（转账候选里电力板块项目不能发起，勾选框直接置灰）
    rowSelectable: { type: Function, default: null },
    // 2026-12-14（用户第 1 条）：勾选后显示合计金额。sumOf(row) → 整数分；不给＝不显示合计（默认，行为不变）。
    //   只在批量条里多一段文字，不参与筛选/写路径，取不到数的行按 0 计并单独标出条数。
    sumOf: { type: Function, default: null },
    sumLabel: { type: String, default: '合计金额' },
  },
  emits: ['open', 'focus-row', 'selection', 'sort'],
  setup(props, { emit }) {
    const T = useTab();
    const columns = useTableColumns(props, storage, emit);
    const { sorted, valueOf } = columns;
    const limit = ref(props.pageSize);
    const active = ref(-1);
    const scroller = ref(null);

    let raf = 0;
    const firstLimit = () => (props.progressive ? Math.min(props.chunk, props.rows.length) : props.pageSize);
    const grow = () => {   // 分批渲染：每帧追加 chunk 行，直到全部渲染
      cancelAnimationFrame(raf);
      if (!props.progressive) return;
      const step = () => { if (limit.value < sorted.value.length) { limit.value = Math.min(sorted.value.length, limit.value + props.chunk); raf = requestAnimationFrame(step); } };
      raf = requestAnimationFrame(step);
    };
    watch(() => props.rows, () => { limit.value = firstLimit(); grow(); });

    const keyOf = (r, i) => {
      if (typeof props.rowKey === 'function') return String(props.rowKey(r));
      if (props.rowKey && r && r[props.rowKey] != null) return String(r[props.rowKey]);
      return 'i' + i;
    };
    const shown = computed(() => sorted.value.slice(0, limit.value));
    const rowKeys = computed(() => new Map(props.rows.map((r, i) => [r, keyOf(r, i)])));
    const keyList = computed(() => sorted.value.map(r => rowKeys.value.get(r)));
    const selection = useTableSelection(props, sorted, keyList, shown, emit);
    /** 勾选合计：整数分求和（全整数运算）；无金额的行不计入，单独报条数 */
    const selSum = computed(() => {
      if (!props.sumOf) return null;
      let cents = 0, noAmount = 0;
      for (const r of selection.selectedRows.value) {
        let v = null;
        try { v = props.sumOf(r); } catch (e) { v = null; }
        const n = v == null || v === '' ? NaN : Number(v);
        if (Number.isFinite(n)) cents += Math.round(n); else noAmount += 1;
      }
      return { cents, noAmount };
    });

    watch(() => props.activeKey, k => { if (k == null) return; const i = keyList.value.indexOf(String(k)); if (i >= 0) active.value = i; });

    const toggleSort = key => {
      columns.toggleSort(key);
      if (!props.serverSort && props.progressive) { limit.value = firstLimit(); grow(); }
    };

    const scrollActive = () => nextTick(() => {
      const el = scroller.value && scroller.value.querySelector('tr[data-active="1"]');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    });
    const onRow = (r, i) => { active.value = i; emit('open', r, i); };
    // 2026-12-09：行内动作按钮只广播事件（带行数据），实际写动作由页面统一走 WriteButton 确认框
    // 2026-12-25：link 列扩展（模板里用）：c.when(row) 按行显隐；c.variant 按钮样式（默认 ghost 文字链）；
    //   c.busyOf(row)/c.busyLabel 进行中禁用并换文案（如「生成中…」）。
    const onLink = (r, c) => window.dispatchEvent(new CustomEvent('wb:cell-link', { detail: { linkKey: c.linkKey, row: r } }));

    function onKey(e) {
      if (!props.keyboard || app.palette || !T.active.value) return;
      const a = keyAction(e);
      if (a === 'next' || a === 'prev') {
        e.preventDefault();
        active.value = moveIndex(active.value, shown.value.length, a);
        if (active.value >= 0) { emit('focus-row', shown.value[active.value], active.value); scrollActive(); }
      } else if (a === 'open' && active.value >= 0 && shown.value[active.value]) {
        e.preventDefault();
        emit('open', shown.value[active.value], active.value);
      }
    }
    onMounted(() => { if (props.keyboard) window.addEventListener('keydown', onKey); limit.value = firstLimit(); grow(); });
    onBeforeUnmount(() => { window.removeEventListener('keydown', onKey); cancelAnimationFrame(raf); });

    const alignOf = c => c.align || (c.type === 'money' || c.type === 'number' ? 'right' : null);
    const textCell = (r, c) => {
      const v = valueOf(r, c);
      if (c.format) return c.format(v, r);
      if (c.type === 'date') return dateText(v, c.len || 16);
      if (c.type === 'bool') return v === null || v === undefined ? '--' : (v ? '是' : '否');
      if (SELLER_COLS.has(c.key)) return textOf(sellerText(app.labels, r), c.max || 120);   // 形式发票（T0）销方为空 →「无销方（形式发票）」
      const cl = codeLabel(app.labels, c.key, v); if (cl) return cl.text;   // P4 三次修订：易税状态等代码值显示中文名（悬停看原码）
      if (v !== null && typeof v === 'object') return objectText(app.labels, v, 0, c.max || 120);
      return textOf(displayText(app.labels, v), c.max || 120);   // 代码值显示中文（P4 二次修订）
    };
    const subOf = (r, c) => (c.sub ? textOf(c.sub(r), 80) : null);
    /** 2026-12-26 A+C：标题列副行支持分段（例如 单据号 · 申请人 · 日期 + 标签）；c.sub 返回数组时逐段渲染 */
    const subParts = (r, c) => {
      if (!c.sub) return [];
      let v = null; try { v = c.sub(r); } catch (e) { v = null; }
      if (!Array.isArray(v)) return [];
      return v.map(x => (x && typeof x === 'object' ? x : { text: textOf(x, 80) })).filter(x => x && (x.sep || (x.text != null && x.text !== '')));
    };
    /** 置信度色点的悬停/无障碍文案（2026-12-03 §2.2 批准实施） */
    const confTitle = v => ({
      high: '置信度：高——明细与金额分毫不差，可直接发起',
      medium: '置信度：中——推算金额或舍入边界，发起前建议扫一眼',
      low: '置信度：低——明细缺失、疑似重复或项目待确认，请人工核对后再发起',
    }[v] || '');
    const noteOf = (r) => {
      if (!props.rowNote) return null;
      let v = null;
      try { v = props.rowNote(r); } catch (e) { return null; }
      if (!v) return null;
      return typeof v === 'string' ? { text: v, tone: 'info' } : v;
    };
    const titleOf = (r, c) => { if (c.format) return textCell(r, c); const cl = codeLabel(app.labels, c.key, valueOf(r, c)); return cl ? cl.title : textCell(r, c); };
    const needLabel = computed(() => (app.labels && app.labels.ui && app.labels.ui.needActionLabel) || '');
    const needUndecidedLabel = computed(() => (app.labels && app.labels.ui && app.labels.ui.undecidedLabel) || '未判定');
    const countText = computed(() => {
      if (props.countText) return props.countText + (props.progressive && shown.value.length < sorted.value.length ? `（渲染中 ${shown.value.length}/${sorted.value.length}）` : '');
      if (props.progressive) return `共 ${props.rows.length} 条（全部显示）` + (shown.value.length < sorted.value.length ? `，渲染中 ${shown.value.length}/${sorted.value.length}` : '');
      return `共 ${props.rows.length} 条` + (sorted.value.length > shown.value.length ? `，显示前 ${shown.value.length} 条` : '');
    });

    return { ...columns, ...selection, limit, active, scroller, shown, selSum,
      keyOf, toggleSort, onRow, onLink, alignOf, textCell, titleOf, subOf, subParts, confTitle, noteOf, needLabel, needUndecidedLabel, countText, yuanText: yuan };
  },
  template: `<div class="wb-table-wrap" :data-dense="dense ? '1' : null" :data-loading="loading ? '1' : null">
    <div class="wb-table-tools">
      <span class="wb-table-count">{{ countText }}</span>
      <div v-if="selectable && selected.length" class="wb-table-batch" data-slot="batch">
        <span class="wb-table-batch__n">已选 {{ selected.length }} 条<template v-if="selSum">，{{ sumLabel }} {{ yuanText(selSum.cents) }} 元<template v-if="selSum.noAmount">（{{ selSum.noAmount }} 条无金额）</template></template></span>
        <slot name="batch" :selected="selectedRows"></slot>
        <button type="button" class="wb-btn" data-variant="ghost" @click="clearSel">取消选择</button>
      </div>
      <div class="wb-table-colcfg">
        <button type="button" class="wb-btn" data-variant="ghost" :aria-expanded="cfgOpen ? 'true' : 'false'" @click="cfgOpen = !cfgOpen">列设置</button>
        <div v-if="cfgOpen" class="wb-popover" role="menu">
          <label v-for="c in columns" :key="c.key" class="wb-check"><input type="checkbox" :checked="!hidden.includes(c.key)" @change="toggleCol(c.key)"> {{ c.label || c.key }}</label>
          <button type="button" class="wb-btn" data-variant="ghost" @click="resetCols">恢复默认</button>
        </div>
      </div>
    </div>
    <div class="wb-table-scroll" ref="scroller">
      <table class="wb-table" :data-fixed="fixedCols ? '1' : null">
        <colgroup v-if="fixedCols">
          <col v-if="selectable" class="wb-col-check">
          <col v-for="c in visCols" :key="c.key" :class="c.cls || null">
        </colgroup>
        <thead><tr>
          <th v-if="selectable" class="wb-col-check"><input type="checkbox" aria-label="全选" :checked="allChecked" :indeterminate.prop="someChecked" @change="toggleAll"></th>
          <th v-for="c in visCols" :key="c.key" :data-align="alignOf(c)" :aria-sort="ariaSort(c)" :data-type="c.type || 'text'" :class="c.cls || null">
            <button v-if="sortable(c)" type="button" class="wb-th-sort" @click="toggleSort(c.key)">{{ c.label }}<span class="wb-sort-ind" :data-dir="sortKey === c.key ? sortDir : null" aria-hidden="true"></span></button>
            <span v-else>{{ c.label }}</span>
          </th>
        </tr></thead>
        <tbody>
          <template v-for="(r, i) in shown" :key="keyOf(r, i)">
          <tr class="wb-row" :data-active="i === active ? '1' : null" :data-selected="isSel(i) ? '1' : null" @click="onRow(r, i)">
            <td v-if="selectable" class="wb-col-check" @click.stop><input type="checkbox" :aria-label="'选择第 ' + (i + 1) + ' 行'" :checked="isSel(i)" :disabled="!rowOk(r)" :title="!rowOk(r) ? '该行不可发起' : null" @change="toggleSel(i)"></td>
            <td v-for="c in visCols" :key="c.key" :data-align="alignOf(c)" :data-type="c.type || 'text'" :class="c.cls || null">
              <slot :name="'cell-' + c.key" :row="r" :value="valueOf(r, c)">
                <Money v-if="c.type === 'money'" :cents="valueOf(r, c)" :side="c.side || ''" />
                <StatusBadge v-else-if="c.type === 'badge'" :kind="c.kind || 'status'" :code="valueOf(r, c)" :label="c.labelOf ? c.labelOf(r) : null" />
                <StatusSteps v-else-if="c.type === 'steps'" :steps="valueOf(r, c)" :compact="!c.labels" />
                <!-- 2026-12-09：状态列（文案与语义色都由列定义给，不查字典）；悬停显示"缺多少、下一步点哪个" -->
                <span v-else-if="c.type === 'state'" :title="c.hintOf ? c.hintOf(r) : null"><Badge :label="valueOf(r, c) || '--'" :tone="c.toneOf ? c.toneOf(r) : 'muted'" /></span>
                <!-- 2026-12-09：行内动作列（详情抽屉里的「解绑」）。不是写路径，只广播一个事件给页面，
                     由页面决定开哪个写确认框 —— 写按钮仍然只走统一的那一套组件（静态检查要求）。 -->
                <template v-else-if="c.type === 'link'">
                  <button v-if="!c.when || c.when(r)" type="button" class="wb-btn" :data-variant="c.variant || 'ghost'"
                    :disabled="!!(c.busyOf && c.busyOf(r))" :title="c.title || null"
                    @click.stop="onLink(r, c)">{{ c.busyOf && c.busyOf(r) ? (c.busyLabel || '处理中…') : (c.linkLabel || '操作') }}</button>
                  <span v-else-if="c.dash" class="wb-dash">—</span>
                </template>
                <FlagList v-else-if="c.type === 'flags'" :codes="valueOf(r, c)" />
                <span v-else-if="c.type === 'conf' && valueOf(r, c)" class="wb-conf" :data-level="valueOf(r, c)" role="img"
                  :aria-label="confTitle(valueOf(r, c))" :title="confTitle(valueOf(r, c))"></span>
                <Badge v-else-if="c.type === 'need'" v-show="valueOf(r, c)" :label="valueOf(r, c) === 'unknown' ? needUndecidedLabel : needLabel" :tone="valueOf(r, c) === 'blocked' ? 'danger' : (valueOf(r, c) === 'unknown' ? 'muted' : 'warn')" />
                <template v-else-if="c.type === 'title'">
                  <div class="wb-cell-main">{{ textCell(r, c) }}</div>
                  <div v-if="subParts(r, c).length" class="wb-cell-sub wb-docsub">
                    <template v-for="(p, j) in subParts(r, c)" :key="j">
                      <span v-if="p.sep" class="wb-docsub__sep">·</span>
                      <span v-else :class="p.cls || null" :data-tone="p.tone || null">{{ p.text }}</span>
                    </template>
                  </div>
                  <div v-else-if="subOf(r, c)" class="wb-cell-sub">{{ subOf(r, c) }}</div>
                </template>
                <span v-else :title="c.type === 'text' || !c.type ? titleOf(r, c) : null">{{ textCell(r, c) }}</span>
              </slot>
            </td>
          </tr>
          <tr v-if="noteOf(r)" class="wb-row-note" :data-tone="noteOf(r).tone" @click="onRow(r, i)">
            <td :colspan="visCols.length + (selectable ? 1 : 0)">{{ noteOf(r).text }}</td>
          </tr>
          </template>
          <tr v-if="!shown.length"><td :colspan="visCols.length + (selectable ? 1 : 0)" class="wb-table-empty"><span>{{ emptyText }}</span><small v-if="emptyHint" class="wb-table-empty__hint">{{ emptyHint }}</small></td></tr>
        </tbody>
      </table>
    </div>
    <div v-if="!progressive && sorted.length > shown.length" class="wb-table-more"><button type="button" class="wb-btn" data-variant="ghost" @click="limit += pageSize">显示更多（{{ shown.length }}/{{ sorted.length }}）</button></div>
  </div>`,
};
