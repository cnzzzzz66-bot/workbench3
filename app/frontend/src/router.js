// 极简 hash 路由 + 多页签（无构建、无 vue-router）：#/oa?status=waiting_invoice
//   参考 2.0 shell.js「已打开模块」：点侧栏打开新页签 / 已开则切换（保留该页签筛选）；深链（看板、清单跳转）才更新目标页签参数；
//   可关闭、关闭其他、关闭右侧、关闭全部；本地保存已打开页签，刷新恢复。地址栏 hash 始终对应当前页签。
import { reactive, defineAsyncComponent } from './vue.js';
import * as T from './lib/tabs.js';

/**
 * 信息架构：按流程分组（今日 / 单据处理 / 资金 / 期末 / 系统）；呈现形态由主题决定。
 * 2026-12-31 晚：资金计划迁入 OA 流程第 8 个页签、项目维护并入财务看板页签，左侧「项目资金」分组撤掉。
 *
 * 2026-12-14 用户裁决：资金板块里两类页面的数据粒度不同，拆成两组 ——
 *   资金（跨项目池）  ：待发转账（一张单含多项目明细）、报销汇总（一轮扫全部项目）
 *   项目资金（按项目）：资金计划（原委托付款，一张计划单属一个项目）、备用金补足
 * 硬塞一组会让人每次先猜"这页是不是按项目筛的"。委托付款同时改名资金计划 ——
 * 页面口径本来就叫资金计划，"委托付款"是 OA 流程名（NC-普通委托付款申请），两者混用易误读。
 */
export const GROUPS = [
  { key: 'today', label: '今日' },
  { key: 'docs', label: '单据处理' },
  { key: 'funds', label: '资金' },
  { key: 'period', label: '期末' },
  { key: 'system', label: '系统' },
];

const P = {
  index: () => import('./pages/Index.js'),
  board: () => import('./pages/Board.js'),
  exceptions: () => import('./pages/Exceptions.js'),
  oa: () => import('./pages/Oa.js'),
  pending: () => import('./pages/Pending.js'),
  invoices: () => import('./pages/Invoices.js'),
  vouchers: () => import('./pages/Vouchers.js'),
  closure: () => import('./pages/Closure.js'),
  reimb: () => import('./pages/Reimb.js'),
  compare: () => import('./pages/Compare.js'),
  closing: () => import('./pages/Closing.js'),
  sync: () => import('./pages/Sync.js'),
  settings: () => import('./pages/Settings.js'),
};

export const ROUTES = [
  { key: 'index', label: '总览', group: 'today' },
  { key: 'board', label: '财务看板', group: 'today' },
  { key: 'exceptions', label: '异常中心', group: 'today' },
  { key: 'oa', label: 'OA 流程', group: 'docs' },
  { key: 'pending', label: '待判单据', group: 'docs' },
  { key: 'invoices', label: '发票中心', group: 'docs' },
  { key: 'vouchers', label: 'NCC 凭证', group: 'docs' },
  { key: 'closure', label: '闭环', group: 'docs' },
  { key: 'reimb', label: '报销汇总', group: 'funds' },
  { key: 'compare', label: '易税比对', group: 'period' },
  { key: 'closing', label: '月度结转', group: 'period' },
  { key: 'sync', label: '同步与操作台', group: 'system' },
  { key: 'settings', label: '设置', group: 'system' },
].map(r => ({ ...r, component: defineAsyncComponent(P[r.key]) }));

const KEYS = new Set(ROUTES.map(r => r.key));
export const routeOf = key => ROUTES.find(r => r.key === key) || null;
export const TABS_KEY = 'wb3.tabs';
export const MAX_TABS = T.MAX_TABS;

/** 当前页签的镜像（外壳标题、命令面板等只读使用） */
export const route = reactive({ key: 'index', query: {} });
/** 多页签状态：{ tabs:[{key, query, search, seq}], active, seq }；notice = 最近一次因超限被关闭的页签（外壳提示用） */
export const tabs = reactive({ tabs: [], active: null, seq: 0, notice: null });

export function parseHash(hash) {
  const h = String(hash || '').replace(/^#\/?/, '');
  const [p, q] = h.split('?');
  const key = KEYS.has(p) ? p : 'index';
  const query = {};
  new URLSearchParams(q || '').forEach((v, k) => { query[k] = v; });
  return { key, query, explicit: KEYS.has(p) };
}

export function hrefOf(key, query) {
  const qs = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== null && v !== undefined && v !== '')).toString();
  return '#/' + (key === 'index' ? '' : key) + (qs ? '?' + qs : '');
}

const LS = (() => { try { return window.localStorage; } catch (e) { return null; } })();
function persist() { try { if (LS) LS.setItem(TABS_KEY, T.serialize(tabs)); } catch (e) { /* 存储不可用时忽略 */ } }
function apply(n) {
  tabs.tabs = n.tabs; tabs.active = n.active; tabs.seq = n.seq;
  const t = tabs.tabs.find(x => x.key === tabs.active);
  route.key = t ? t.key : 'index'; route.query = t ? { ...t.query } : {};
  try { const want = t ? hrefOf(t.key, t.query) : '#/'; if (location.hash !== want && !(want === '#/' && !location.hash)) history.replaceState(null, '', want); } catch (e) { /* 非浏览器环境 */ }
  persist();
}

/** 打开或切换（query 为 null 时保留该页签已有筛选；给出 query 视为深链，替换该页签参数） */
export function openTab(key, query = null) {
  if (!KEYS.has(key)) return;
  const r = T.openTab(tabs, key, query);
  apply(r.state);
  if (r.evicted) tabs.notice = { key: r.evicted, label: (routeOf(r.evicted) || {}).label || r.evicted, at: Date.now() };
}
export const navigate = (key, query) => openTab(key, query || {});
export function closeTab(key) { apply(T.closeTab(tabs, key || tabs.active)); }
export function closeOthers(key) { apply(T.closeOthers(tabs, key || tabs.active)); }
export function closeRight(key) { apply(T.closeRight(tabs, key || tabs.active)); }
export function closeAll() { apply(T.closeAll(tabs)); }
export function cycleTab(dir) { apply(T.cycleTab(tabs, dir)); }
export function tabOf(key) { return tabs.tabs.find(t => t.key === key) || null; }

/** 改某页签的查询参数（筛选/子页签/页码），不新增历史记录 */
export function setTabQuery(key, patch) { apply(T.patchQuery(tabs, key, patch)); }
/** 兼容旧调用：改当前页签 */
export function setQuery(patch) { if (tabs.active) setTabQuery(tabs.active, patch); }
export function setTabSearch(key, text) { const t = tabOf(key); if (t) { t.search = String(text || ''); persist(); } }

function onHash() {
  const r = parseHash(location.hash);
  const t = tabOf(r.key);
  const cur = t ? hrefOf(t.key, t.query) : null;
  if (cur === location.hash || (r.key === 'index' && t && !location.hash.replace(/^#\/?/, '') && !Object.keys(r.query).length)) { if (tabs.active !== r.key) openTab(r.key); return; }
  openTab(r.key, Object.keys(r.query).length ? r.query : null);
}

export function startRouter() {
  let saved = null;
  try { saved = LS ? LS.getItem(TABS_KEY) : null; } catch (e) { saved = null; }
  const s = T.deserialize(saved, [...KEYS], MAX_TABS);
  tabs.tabs = s.tabs; tabs.active = s.active; tabs.seq = s.seq;
  const h = parseHash(location.hash);
  if (h.explicit || !tabs.tabs.length) openTab(h.key, Object.keys(h.query).length ? h.query : null);
  else apply(tabs);
  window.addEventListener('hashchange', onHash);
}
