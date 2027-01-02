// 财务看板：卡片总览（一屏多卡）+ 旧四个表格视图（保留可回退）
//   卡片总览读 /api/finance/board 的 dashboard 字段（后端 boardDashboard 组装），
//   明细/占比等完整清单在卡片浮层里看，不跳页；旧 tab 仍按原样渲染 DataTable。
import { definePage } from './_page.js';
import { api } from '../api/endpoints.js';
import { col } from './_cols.js';
import BoardGrid from '../components/BoardGrid.js';
import Cockpit from '../components/Cockpit.js';
import ProjectProfile from '../components/ProjectProfile.js';

const load = ctx => api.finance.board(ctx);
const cards = d => (d.cards || []).map(c => ({ key: c.key, label: c.label, value: c.cents, money: true, hint: c.note, tone: c.missing ? 'warn' : null }));
const lead = d => { const c = (d.cards || [])[0]; return c ? { label: c.label + (d.period ? '（' + d.period + '）' : ''), value: c.cents, money: true, tone: c.cents < 0 ? 'danger' : 'ok', hint: d.asOf ? '余额截至 ' + d.asOf : (d.message || null) } : (d.message ? { label: d.message, value: null } : null); };
const balCols = [col.text('code', '科目编码', ['code']), col.text('name', '科目', ['name'], { max: 40 }), col.money('cents', '金额', ['cents'])];
const base = { source: 'board', load, lead, kpis: cards };
const refresh = { writes: [{ key: 'finance.refresh', scope: 'page' }] };

export default definePage({
  name: 'board',
  title: '财务看板',
  period: true,   // 余额 / 发生额按期间
  tabs: [
    // 2026-12-20 阶段 4：默认视图改为单项目驾驶舱（五区 + 每个数字点开看构成）；旧卡片总览保留为第二个页签
    { key: 'cockpit', label: '驾驶舱', component: Cockpit, period: false, load: () => Promise.resolve({}) },
    // 11 张卡一屏，明细在浮层里（2026-12-08 重构）
    { key: 'grid', label: '卡片总览', component: BoardGrid, source: 'board', load, period: true, ...refresh },
    { key: 'cost', label: '成本费用构成', ...base, rows: d => d.cost || [], columns: [col.text('group', '成本费用分组', ['group', 'name']), col.money('cents', '金额', ['cents'])] },
    { key: 'apDetail', label: '应付明细', ...base, rows: d => d.apDetail || [], columns: balCols },
    { key: 'apList', label: '应付清单', ...base, rows: d => d.apList || [], columns: [col.text('name', '往来单位', ['name'], { max: 40 }), col.money('cents', '余额', ['cents'])] },
    { key: 'staff', label: '职工借款', ...base, rows: d => d.staffList || [], columns: [col.text('name', '人员', ['name']), col.money('cents', '余额', ['cents'])] },
    // 2026-12-31 晚：项目维护（合同档案）从左侧「项目资金 · 项目维护」并入财务看板页签（原 pages/Project.js 下线）
    { key: 'project', label: '项目维护', component: ProjectProfile, period: false, load: () => Promise.resolve({}) },
  ].map(t => ({ ...t, writes: t.writes || refresh.writes })),
});
