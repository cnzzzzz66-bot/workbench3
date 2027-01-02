// 公共：服务端分页列表的 KPI / 筛选片（维度计数来自 /api/v3/list 的 facets，点击即发 f.<维度> 参数）
import { label, app } from '../stores/app.js';
import { isTerminalStatus, statusOfRow } from '../lib/steps.js';

export const facet = (d, k) => (d && d.facets && d.facets[k]) || {};

/** 状态分布卡（当前范围 facets.status 计数；点卡片按状态下钻筛选）。
 *  合计 = 当前范围单据总数；字典同名的两个状态（not_applicable / no_action 都叫「无需处理」）合成一张卡，where 走多值。 */
export function statusFacetKpis(d, _map, field = 'status') {
  const f = facet(d, field);
  // 沿用字典顺序，终态放到其他已知状态之后。未知状态保留原码和数量。
  const meta = app.labels?.status || {};
  const order = Object.keys(meta).sort((a, b) => Number(isTerminalStatus(a, meta)) - Number(isTerminalStatus(b, meta)));
  const codes = [...new Set([...order, ...Object.keys(f)])].filter(c => Number(f[c]) > 0);
  const out = [];
  for (const code of codes) {
    const l = label('status', code);
    const hit = out.find(k => k.label === l.label && k.tone === l.tone);
    if (hit) {
      hit.value += Number(f[code]) || 0;
      hit.codes.push(code);
      hit.where = { ['f.' + field]: hit.codes.join(',') };
      continue;
    }
    out.push({ key: code, codes: [code], label: l.label, value: Number(f[code]) || 0, tone: l.tone, where: { ['f.' + field]: code } });
  }
  return out;
}

/** 流程类型筛选片：固定顺序（后端 labels.processTypeOrder，来自 process-types.json#order），不按数量排序。
 *  2026-12-25 用户裁决：删掉「仅看阻断」筛选片（旧口径只是 status=exception，常年 0~1 条，顶部「异常」状态卡已覆盖）。
 *  计数来自服务端分面：已随其他已选维度（状态卡等）联动，筛选片上的数字 = 点进去的条数。 */
export function processTypeChips(d) {
  const f = facet(d, 'processType');
  const order = (app.labels && app.labels.processTypeOrder) || [];
  const hidden = new Set((app.labels && app.labels.processTypeHidden) || []);
  const rank = t => { const i = order.indexOf(t); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  return Object.entries(f)
    .filter(([t]) => !hidden.has(t))
    .sort((a, b) => rank(a[0]) - rank(b[0]) || String(a[0]).localeCompare(String(b[0])))
    .map(([t, n]) => ({ key: 'pt:' + t, label: label('processType', t).label, count: n, where: { 'f.processType': t } }));
}

/** 单待处理（含异常，与 status.json#states[].todo 同口径；异常也是要人处理的） */
export function pendingOf(d) {
  const meta = app.labels?.status;
  return Object.entries(facet(d, 'status')).reduce((sum, [status, n]) =>
    statusOfRow({ status }, meta).todo ? sum + (Number(n) || 0) : sum, 0);
}

/**
 * 2026-12-08：内部资金转账的「我发起的 / 我接收的」分类筛选片（第二维）
 * 口径：申请人命中 identity.json#me = 我发起的，否则 = 我接收的（服务端 flowSide 维度）。
 * 只有 transfer 类型才有该值；没有值时返回空数组，这一行筛选片就不出现。
 */
export function flowSideChips(d) {
  const f = facet(d, 'flowSide');
  const LABEL = { mine: '我发起的', received: '我接收的' };
  return ['mine', 'received'].filter(k => Number(f[k]) > 0)
    .map(k => ({ key: 'fs:' + k, label: LABEL[k], count: Number(f[k]), where: { 'f.flowSide': k } }));
}
