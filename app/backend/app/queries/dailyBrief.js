'use strict';
/**
 * 今日简报（2026-12-07 新建）
 *
 * 目的：替换掉「总览」里那版以规则说明为主的三栏待办 —— 它答的是"规则怎么判的"，
 * 而不是"我现在该做什么"。本查询只做**聚合**：把散在 16 个页面里的待办，按
 * 「能不能今天清掉」排成一队，每条带去向，点一下就到能处理的地方。
 *
 * 严格只读、不起子进程、不连外部系统：
 *   数据来自现有表（fetch_run / job_run / voucher_draft / transfer_batch / v3_entrust_draft）
 *   + statusModel.exceptionModel（异常口径全站唯一源），待判单数直接复用既有 pendingPool 的口径，
 *   不在这里另立一套判定标准（口径必须唯一）。
 */

const { rt } = require('./_runtime');
const PEND = require('./services/pendingService');
const sm = require('./statusModel');

/** 距今小时（DB 里是本地时间字符串，用 sqlite 自己算，避免 JS 解析时区差异） */
function hoursSince(db, ts) {
  if (!ts) return null;
  const r = db.prepare("SELECT round((julianday('now','localtime') - julianday(?)) * 24, 1) h").get(String(ts));
  return r && r.h != null ? Number(r.h) : null;
}

const STALE_HOURS = 24;

function dailyBrief() {
  const db = rt().db;
  const notes = [];

  // ── 1. 数据新鲜度：各源最后一次成功抓取（2026-12-16：附带 sourceHealth 健康度/原因）
  let hBy = {};
  try { hBy = Object.fromEntries(require('./sourceHealth').health().items.map(x => [x.source, x])); } catch (e) { hBy = {}; }
  const HM = { ok: '', degraded: '异常', down: '不可用', unknown: '未运行' };
  const bySource = db.prepare(
    "SELECT source_system, MAX(finished_at) AS at FROM fetch_run WHERE status = 'ok' GROUP BY source_system"
  ).all().map(r => {
    const h = hBy[r.source_system];
    return {
      source: r.source_system,
      at: r.at,
      hoursAgo: hoursSince(db, r.at),
      health: h ? h.health : null,
      healthText: h ? (HM[h.health] == null ? '异常' : HM[h.health]) : '',
      reasons: h ? h.reasons : [],
    };
  }).sort((a, b) => (a.hoursAgo == null ? 999 : a.hoursAgo) - (b.hoursAgo == null ? 999 : b.hoursAgo));

  const latest = bySource.reduce((m, x) => (x.at && (!m.at || x.at > m.at) ? x : m), { at: null });
  const stale = latest.at == null || (hoursSince(db, latest.at) || 0) > STALE_HOURS;

  // ── 2. 今天自动跑了什么（调度器上线后才有数据；之前手动跑的不在 job_run 里）
  const todayRuns = db.prepare(
    `SELECT job_key, trigger, status, started_at, finished_at
       FROM job_run
      WHERE substr(started_at, 1, 10) = date('now','localtime')
      ORDER BY id DESC LIMIT 20`
  ).all().map(r => ({
    jobKey: r.job_key, trigger: r.trigger, status: r.status,
    startedAt: r.started_at, finishedAt: r.finished_at,
  }));

  // ── 3. 异常：按类型汇总
  // 2026-12-07 统一口径：不再直接读 exception_item 原始行，改用 statusModel.exceptionModel().open
  // （= P2 派生 ∪ 存量的去重结果，与异常中心两个页签、侧栏角标同一个数）。原始表里有已不派生、
  // 对象已出范围的存量行，直接数会多算。这里只做分组，不另立判定标准。
  const excOpen = sm.exceptionModel().open;
  const excMap = new Map();
  for (const x of excOpen) {
    const cur = excMap.get(x.exception_type) || { type: x.exception_type, count: 0, oldest: null };
    cur.count++;
    if (x.created_at && (!cur.oldest || x.created_at < cur.oldest)) cur.oldest = x.created_at;
    excMap.set(x.exception_type, cur);
  }
  const excRows = [...excMap.values()]
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
    .map(x => ({ type: x.type, count: x.count, oldest: x.oldest, ageDays: x.oldest ? Math.round((hoursSince(db, x.oldest) || 0) / 24) : null }));
  const excTotal = excOpen.length;

  // ── 4. 凭证草稿待写入 NCC
  const draftN = db.prepare("SELECT COUNT(*) n FROM voucher_draft WHERE status = 'draft'").get().n;

  // ── 5. 失败批次：转账 / 委托付款（失败是真要人看的，成功的不占位置）
  const tfFail = db.prepare("SELECT COUNT(*) n FROM transfer_batch WHERE status = 'failed'").get().n;
  const entFail = db.prepare("SELECT COUNT(*) n FROM v3_entrust_draft WHERE status = 'failed'").get().n;

  // ── 6. 待判单据：直接复用既有池子口径，不自己数
  let pendingN = null;
  let pendingErr = null;
  try {
    // 与 GET /api/pending/pool 完全同一口径（PEND.pool），refresh:false 不触发重抓
    const pool = PEND.pool({ refresh: false });
    if (pool && Array.isArray(pool.needing)) pendingN = pool.needing.length;
  } catch (e) {
    pendingErr = e.message;
    notes.push(`待判单据统计失败：${e.message}`);
  }

  // ── 7. 悬挂写入（A3）与易税已提交待验收（C1 早间简报必列）
  let danglingN = 0;
  try {
    const dg = require('./writeDangling').dangling({ db });
    danglingN = Number(dg.count || 0);
  } catch (e) { danglingN = 0; }
  let acceptN = 0;
  try {
    const ac = require('./services/acceptService').pending({ limit: 1 });
    acceptN = Number(ac.total || 0);
  } catch (e) { acceptN = 0; }

  // ── 8. 离月结还有几天（当月最后一天）
  const nowD = new Date();
  const y = nowD.getFullYear(), m = nowD.getMonth();
  const lastD = new Date(y, m + 1, 0);
  const pad2 = n => String(n).padStart(2, '0');
  const monthEnd = {
    date: `${y}-${pad2(m + 1)}-${pad2(lastD.getDate())}`,
    daysLeft: Math.max(0, Math.ceil((new Date(y, m, lastD.getDate()) - new Date(y, m, nowD.getDate())) / 86400000)),
    month: `${y}-${pad2(m + 1)}`,
  };

  // ── 行动队列：priority 越小越该先做
  const actions = [];
  const push = a => actions.push(a);

  if (stale) {
    push({
      key: 'stale_sync', priority: 0, label: '数据已过期，先同步',
      count: latest.at ? Math.round(hoursSince(db, latest.at)) : null, unit: '小时',
      tone: 'danger', target: 'sync',
      hint: latest.at ? `最后一次成功抓取在 ${latest.at}` : '还没有任何成功抓取记录',
    });
  }
  if (tfFail + entFail > 0) {
    push({
      key: 'batch_failed', priority: 1, label: '资金批次失败待处理',
      count: tfFail + entFail, unit: '批', tone: 'danger',
      target: 'oa', targetQuery: { tab: 'transfer' },
      hint: `转账 ${tfFail} 批、委托付款 ${entFail} 行失败，需重试或核因`,
    });
  }
  if (pendingN) {
    push({
      key: 'pending_docs', priority: 1, label: '待判单据（未定项目/模块）',
      count: pendingN, unit: '单', tone: 'danger',
      target: 'pending',
      hint: '不判定就无法进入后续记账和抵扣链路',
    });
  }
  if (draftN) {
    push({
      key: 'draft_pending', priority: 2, label: '凭证草稿待写入 NCC',
      count: draftN, unit: '张', tone: 'warn',
      target: 'vouchers', targetQuery: { tab: 'drafts' },
      hint: '已生成草稿但还没提交，写之前可改分录',
    });
  }
  if (danglingN) {
    push({
      key: 'dangling_writes', priority: 1, label: '悬挂写入待核实',
      count: danglingN, unit: '条', tone: 'danger',
      target: 'sync',
      hint: '外部写入结果没核实（可能写进去了也可能没写），去核实避免重复写',
    });
  }
  if (acceptN) {
    push({
      key: 'accept_pending', priority: 2, label: '易税已提交待验收',
      count: acceptN, unit: '行', tone: 'warn',
      target: 'invoices', targetQuery: { tab: 'accept' },
      hint: '易税里状态 10 已提交待验收，验收后才会进入认证环节',
    });
  }
  if (excTotal) {
    push({
      key: 'exceptions', priority: 2, label: '异常待处理',
      count: excTotal, unit: '条', tone: 'warn',
      target: 'exceptions',
      hint: excRows.slice(0, 3).map(x => `${x.type} ${x.count}`).join('、'),
    });
  }

  actions.sort((a, b) => a.priority - b.priority || b.count - a.count);

  // ── 9. C2「收工前 30 秒」：把今天还没收口的事项一次列全（每项带去向）
  const eod = [];
  for (const a of actions) {
    eod.push({ key: a.key, label: a.label, count: a.count, unit: a.unit, tone: a.tone, target: a.target, targetQuery: a.targetQuery || null, hint: a.hint || '' });
  }
  // 待关联凭证（既没关联单据、也没免流程/人工结单）
  try {
    const cs = require('./read-models/voucherQuery').chainSummary({});
    if (cs && cs.open) eod.push({ key: 'open_vouchers', label: '待关联凭证（未关联也未免流程）', count: cs.open, unit: '张', tone: 'warn', target: 'vouchers', targetQuery: { tab: 'list' }, hint: '未闭环：缺 OA 关联或未标无流程' });
  } catch (e) { /* 单项失败不影响其余清单 */ }
  // 断号 / 结转检查未处理项（各账套最新一期）
  try {
    const closing = require('./closing');
    const books = ((rt().cfg.books && rt().cfg.books.books) || []).filter(b => b.inScope !== false);
    let issueN = 0;
    const names = [];
    for (const b of books) {
      const ps = closing.periods(b.key);
      if (!ps.length) continue;
      const r = closing.checks(b.key, ps[0]);
      const bad = (r.items || []).filter(it => it.severity !== 'info' && !(it.state && it.state.done));
      if (bad.length) { issueN += bad.length; names.push(`${b.label || b.key} ${bad.length}`); }
    }
    if (issueN) eod.push({ key: 'closing_issues', label: '结转检查未处理（含断号/不平）', count: issueN, unit: '项', tone: 'warn', target: 'closing', hint: names.slice(0, 4).join('、') });
  } catch (e) { /* 单项失败忽略 */ }
  // 待发转账（候选池里还待发起的）
  try {
    const td = require('./index').transferDocs({});
    const pn = td && td.counts ? Number(td.counts.pending || 0) : 0;
    if (pn) eod.push({ key: 'transfer_pending', label: '工资社保（候选待发起）', count: pn, unit: '条', tone: 'warn', target: 'oa', targetQuery: { tab: 'transfer' }, hint: '候选已生成但还没发起 OA 付款' });
  } catch (e) { /* 单项失败忽略 */ }

  return {
    generatedAt: new Date().toISOString(),
    freshness: {
      latestAt: latest.at,
      hoursAgo: latest.at ? hoursSince(db, latest.at) : null,
      stale,
      staleThresholdHours: STALE_HOURS,
      bySource,
    },
    todayRuns,
    actions,
    eod,
    monthEnd,
    exceptions: excRows,
    exceptionTotal: excTotal,
    counts: {
      draftPending: Number(draftN),
      pendingDocs: pendingN,
      batchFailed: Number(tfFail + entFail),
      transferFailed: Number(tfFail),
      entrustFailed: Number(entFail),
      dangling: danglingN,
      acceptPending: acceptN,
    },
    pendingError: pendingErr,
    notes,
  };
}

module.exports = { dailyBrief };
