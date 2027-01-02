'use strict';
/**
 * 3.0 原生：待发起转账通知单候选生成（纯规则层）
 *
 * 原实现：legacy/v2_workbench2/tools/build_transfer_candidates.js（2026-12-17 Phase 3 原生化）
 * 口径逐字照搬，只把 IO 剥离到 backend/fetchers/oa/build_candidates.js：
 *   1. 社保分流情况表 SBFL        金额 = 该行「费用合计」；明细 = 各险种
 *   2. 工资结算汇总单（集团机关）   金额 = 「实发金额」
 *   3. 工资结算汇总单（示例劳务）   金额 = round(实发 × 1.0404, 2) + 个税
 *   4. 车辆燃油及高速费用统计表    金额 = 该行「消费共计」
 *   5. 车辆租赁费结算汇总表        金额 = 该行「金额」
 *   6. 差旅费用报销单 CLFYBX(YS)   金额 = 报销单总额（项目归属需人工确认）
 *   7. 携程对公差旅 XCCLRZBX       附件分摊表按项目拆
 * 已发起判定：项目 + 业务期间 + 金额 + 类别全一致（exact）→ 疑似（suspect）→ 人工 overrides 覆盖。
 */
const path = require('node:path');

const { createClassifier } = require('./rules/transferCandidates');
const classifiers = new WeakMap();

// 独立抓取脚本只加载配置，无需初始化查询连接。配置热重载后重新编译。
function classifier(cfg = require('../app/config').load()) {
  if (!classifiers.has(cfg)) classifiers.set(cfg, createClassifier(cfg.rules, cfg.books));
  return classifiers.get(cfg);
}

function projects() { return classifier().projects.slice(); }
function projectOf(text) { return classifier().projectOf(text); }

const numOf = (s) => {
  const t = String(s == null ? '' : s).replace(/[,，\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};
const toCents = (x) => Math.round(Number(x) * 100);
const yuan = (c) => (c == null ? '' : (c / 100).toFixed(2));
const isWithdrawn = t => classifier().patterns.withdrawn.test(String(t || ''));

/** 社保分流表：一行一个项目 */
function parseSbflRows(tables, rules = classifier()) {
  let rows = tables || [];
  if (Array.isArray(rows) && rows.length && Array.isArray(rows[0]) && typeof rows[0][0] === 'string') rows = [rows];
  const out = [];
  for (const t of rows) {
    if (!Array.isArray(t)) continue;
    for (const cells of t) {
      if (!Array.isArray(cells) || cells.length < 5) continue;
      if (numOf(cells[0]) === null) continue;
      const name = String(cells[1] || '').trim();
      if (!name || rules.patterns.socialHeader.test(name)) continue;
      const nums = cells.slice(2).map(numOf);
      if (nums.filter((x) => x !== null).length < 3) continue;
      out.push({
        name,
        detail: {
          pension: nums[0], medical: nums[1], unemployment: nums[2],
          injury: nums[3], maternity: nums[4], fund: nums[5], serious: nums[6],
        },
        total: nums[nums.length - 1],
      });
    }
  }
  return out;
}

/** 车辆燃油表：序号|车辆所在地|车牌号|驾驶员|车型|燃油合计|ETC合计|消费共计|备注 */
function parseFuelRows(tables) {
  const rows = Array.isArray(tables) ? tables : [];
  const out = [];
  const head = rows.find((r) => Array.isArray(r) && r.join('|').includes('消费共计'));
  if (!head) return out;
  const iTot = head.findIndex((x) => /消费共计/.test(x));
  const iFuel = head.findIndex((x) => /燃油/.test(x));
  const iEtc = head.findIndex((x) => /ETC/i.test(x));
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 5) continue;
    if (numOf(r[0]) === null) continue;
    const total = numOf(r[iTot]);
    if (total == null) continue;
    out.push({
      name: r[1] || '',
      plate: r[2] || '', driver: r[3] || '', model: r[4] || '',
      detail: { fuel: numOf(r[iFuel]), etc: numOf(r[iEtc]), total },
      total,
    });
  }
  return out;
}

/** 车辆租赁表：序号|关联单|项目名称|时间|金额|项目经理|备注 */
function parseLeaseRows(tables) {
  const rows = Array.isArray(tables) ? tables : [];
  const out = [];
  const head = rows.find((r) => Array.isArray(r) && r.join('|').includes('项目名称'));
  if (!head) return out;
  const iProj = head.findIndex((x) => /项目名称/.test(x));
  const iAmt = head.findIndex((x) => /^金额$/.test(x));
  const iMgr = head.findIndex((x) => /项目经理/.test(x));
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 5) continue;
    if (numOf(r[0]) === null) continue;
    const amt = numOf(r[iAmt]);
    if (amt == null) continue;
    out.push({
      name: r[iProj] || '', mgr: r[iMgr] || '', date: r[3] || '',
      detail: { amount: amt }, total: amt,
    });
  }
  return out;
}

const QMAP = { 一: 1, 二: 2, 三: 3, 四: 4, 1: 1, 2: 2, 3: 3, 4: 4 };

/** 已发起台账里这条单的「业务期间（月）」：只从摘要里读，读不到返回 null（不参与筛选） */
function bizMonth(x) {
  const c = String(x.contents || '');
  const m = c.match(/(\d{1,2})\s*月/);
  if (m) return Number(m[1]);
  const q = c.match(/([一二三四1-4])\s*季度/);
  if (q && QMAP[q[1]]) return QMAP[q[1]] * 3;
  return null;
}

const kindOk = (item, x) => classifier().kindOk(item, x);

/** 精确匹配：项目 + 业务期间 + 金额 + 类别 全一致 */
function matchExact(item, issued, used, rules = classifier()) {
  const { projectOf, kindOk } = rules;
  const p = projectOf(`${item.projectLabel} ${item.projectRowName}`);
  if (!p) return null;
  const hit = issued.find((x) => {
    if (used.has(x.docNo)) return false;
    const px = projectOf(`${x.signUnit} ${x.contents}`);
    if (!px || px.key !== p.key) return false;
    if (!kindOk(item, x)) return false;
    const bm = bizMonth(x);
    if (bm != null && item.depositMonth != null && bm !== Number(item.depositMonth)) return false;
    return Math.abs(Number(x.amount || 0) * 100 - item.amountCents) <= 1;
  });
  if (!hit) return null;
  used.add(hit.docNo);
  return { docNo: hit.docNo, date: hit.docDate, amount: hit.amount, mode: 'exact' };
}

/** 疑似匹配：同项目同期同类别，已发金额 >= 本次金额但数额不等 → 疑似多期合并转账 */
function matchSuspect(item, issued, used, rules = classifier()) {
  const { projectOf, kindOk } = rules;
  const p = projectOf(`${item.projectLabel} ${item.projectRowName}`);
  if (!p) return null;
  const amt = item.amountCents / 100;
  const list = issued.filter((x) => {
    if (used.has(x.docNo)) return false;
    if (x.voided) return false;
    const px = projectOf(`${x.signUnit} ${x.contents}`);
    if (!px || px.key !== p.key) return false;
    if (!kindOk(item, x)) return false;
    const bm = bizMonth(x);
    if (bm == null || item.depositMonth == null || bm !== Number(item.depositMonth)) return false;
    const y = Number(x.amount || 0);
    if (y < amt) return false;            // 已发 < 本次 → 不是合并转账
    if (y === amt) return false;          // 相等本该走精确匹配
    if ((y - amt) / amt > 3) return false; // 大出 3 倍以上是另一笔业务
    return true;
  });
  if (!list.length) return null;
  const x = list[0];
  return {
    docNo: x.docNo, date: x.docDate, amount: x.amount, mode: 'suspect',
    note: `同期同项目已有 ${x.docNo}（${yuan(toCents(x.amount))}，${x.contents}），金额与本次不等，疑似多期合并转账，请人工核对`,
  };
}

/** 人工标记：transfer_overrides.json，键 = 候选 id */
function applyOverrides(items, ov) {
  if (!ov || typeof ov !== 'object') return [];
  const applied = [];
  for (const it of items) {
    const o = ov[it.id];
    if (!o) continue;
    if (o.status === 'issued') it.alreadyIssued = { docNo: o.docNo || '人工标记', date: o.date || '', mode: 'exact', note: o.note || '人工确认已发起' };
    else if (o.status === 'skip') it.skipped = true;
    else if (o.status === 'pending') it.alreadyIssued = null;
    applied.push(it.id);
  }
  return applied;
}

const CONF_KEYS = {
  SBFL: ['pension', 'medical', 'unemployment', 'injury', 'maternity', 'fund', 'serious'],
  FUEL: ['fuel', 'etc'],
  XCC: ['hotel', 'rail', 'air'],
};

/** 置信度：low / medium / high（P9 §2.2 批准口径；只新增字段，不改解析/匹配逻辑） */
function confidenceOf(it) {
  if (it.alreadyIssued && it.alreadyIssued.mode === 'suspect') return 'low';
  if (it.sourceType === 'TRAVEL') return 'low';
  const d = it.detail || {};
  if (it.sourceType === 'LEASE') return d.mgr ? 'high' : 'low';
  if (it.sourceType === 'GZ-LABOR') return (d.net != null) ? 'medium' : 'low';
  if (it.sourceType === 'GZ') return (d.net != null) ? 'high' : 'low';
  const keys = CONF_KEYS[it.sourceType];
  if (!keys || keys.every((k) => d[k] == null)) return 'low';
  const sum = keys.reduce((acc, k) => acc + Math.round(Number(d[k] || 0) * 100), 0);
  const diff = Math.abs(sum - Number(it.amountCents || 0));
  if (diff === 0) return 'high';
  if (diff <= 100) return 'medium';
  return 'low';
}

/**
 * 计算候选清单（纯函数，不做任何 IO）
 * @param {object} opt
 *   done           oa_done.json 对象 { rows:[...] }
 *   issued         transfer_issued.json 的 items 数组
 *   overrides      transfer_overrides.json 对象
 *   rowsByDoc      { [docNo]: { tables } }            （缺省 = 未抓取）
 *   payrollByFile  { [pdfBase.json]: { rows:[...] } } （缺省 = 未 OCR）
 *   xccByDoc       { [docNo]: { file, rows } | { file:null } | { error:true } }
 *   since          默认 '2026-09-01'
 *   skipPeriods    默认 ['2026-07']
 *   problems       调用方预置的异常（如 OCR 失败），会与规则层异常合并
 *   generatedAt    可选，默认本地 sv-SE 时间
 */
function computeCandidates(opt = {}) {
  const rules = classifier(opt.cfg);
  const { patterns, kinds } = rules;
  const isWithdrawn = title => patterns.withdrawn.test(String(title || ''));
  const done = opt.done || { rows: [] };
  const issued = opt.issued || [];
  const rowsByDoc = opt.rowsByDoc || {};
  const payrollByFile = opt.payrollByFile || {};
  const xccByDoc = opt.xccByDoc || {};
  const overrides = opt.overrides || {};
  const since = opt.since || '2026-09-01';
  const skipList = (opt.skipPeriods && opt.skipPeriods.length) ? opt.skipPeriods : ['2026-07'];
  const SKIP = new Set(skipList);
  const problems = Array.isArray(opt.problems) ? [...opt.problems] : [];
  const projectOf = text => rules.projectOf(text, name => problems.push(`项目归属不唯一，待人工确认：${name}`));
  const used = new Set();
  const raw = [];
  const skipped = [];

  const push = (it) => {
    if (SKIP.has(it.period)) { skipped.push(it); return; }
    raw.push({ ...it, confidence: confidenceOf(it) });
  };

  // ============ 1. 社保分流表 ============
  const sbfl = (done.rows || [])
    .filter((r) => /^SBFL/.test(r.docNo) && (r.createTime || '') >= since && !isWithdrawn(r.title))
    .sort((a, b) => (a.createTime || '').localeCompare(b.createTime || ''));
  for (const d of sbfl) {
    const j = rowsByDoc[d.docNo];
    if (!j) { problems.push(`社保表未抓取 ${d.docNo}`); continue; }
    const rows = parseSbflRows(j.tables, rules);
    const period = (String(d.title).match(/(\d{4}-\d{2})-\d{2}/) || [])[1] || (d.createTime || '').slice(0, 7);
    const unit = (String(d.title).match(/社保分流情况表-(.+?)-\d{4}-\d{2}/) || [])[1] || '';
    const seenP = new Set();
    for (const r of rows) {
      const p = projectOf(r.name);
      if (!p || seenP.has(p.key) || r.total == null) continue;
      seenP.add(p.key);
      const m = Number(period.slice(5));
      push({
        id: `SBFL|${d.docNo}|${p.key}`,
        sourceType: 'SBFL', sourceDoc: d.docNo, sourceUnit: unit, sourceCreate: d.createTime,
        period, project: p.key, projectLabel: p.label, projectRowName: r.name,
        kind: kinds.social.label,
        amountCents: toCents(r.total),
        baseCents: toCents(r.total), taxCents: 0,
        formula: '分流表该行「费用合计」',
        summary: `${p.label}项目${m}月社保`,
        depositMonth: m, detail: r.detail,
      });
    }
  }

  // ============ 2/3. 工资单（集团机关 + 示例劳务） ============
  if (opt.manifest) {
    for (const doc of opt.manifest) {
      const pdfs = (doc.files || []).filter((f) => f.file && /\.pdf$/i.test(f.file) && patterns.payrollFile.test(f.name || ''));
      for (const f of pdfs) {
        const cacheKey = path.basename(f.file).replace(/\.pdf$/i, '.json');
        const j = payrollByFile[cacheKey];
        if (!j) continue;
        const isLabor = patterns.laborFile.test(f.name || '');
        const mm = (String(doc.docSubject).match(/年(\d{1,2})月份/) || [])[1];
        const period = mm ? `2026-${String(mm).padStart(2, '0')}` : (doc.createTime || '').slice(0, 7);
        for (const row of j.rows || []) {
          if (!row.unit || patterns.payrollHeader.test(row.unit)) continue;
          const p = projectOf(row.unit);
          if (!p || row.net == null || row.net === 0) continue;
          const m = Number(period.slice(5));
          const base = toCents(row.net);
          const tax = toCents(row.tax || 0);
          const charge = isLabor ? Math.round(row.net * 1.0404 * 100) + tax : base;
          push({
            id: `GZ|${doc.docNumber}|${p.key}|${path.basename(f.file)}`,
            sourceType: isLabor ? 'GZ-LABOR' : 'GZ',
            sourceDoc: doc.docNumber,
            sourceUnit: isLabor ? '示例劳务（劳务）' : '集团机关',
            sourceCreate: doc.createTime, sourceFile: f.file,
            period, project: p.key, projectLabel: p.label, projectRowName: row.unit,
            kind: kinds.salary.label,
            amountCents: charge, baseCents: base, taxCents: tax,
            formula: isLabor ? `实发 ${yuan(base)} × 1.0404 + 个税 ${yuan(tax)}` : '工资单「实发金额」',
            summary: isLabor ? `${p.label}项目${m}月派遣工工资` : `${p.label}项目${m}月工资`,
            depositMonth: m,
            detail: {
              gross: row.gross, net: row.net, tax: row.tax,
              bt: row.bt, tx: row.tx, life: row.life,
              pension: row.pension, medical: row.medical,
              unemployment: row.unemp, fund: row.fund, check: row.check,
            },
          });
        }
      }
    }
  }

  // ============ 4. 车辆燃油及高速费 ============
  const fuel = (done.rows || [])
    .filter((r) => /^CLRYJGSFTJB/.test(r.docNo) && (r.createTime || '') >= since && !isWithdrawn(r.title));
  for (const d of fuel) {
    const j = rowsByDoc[d.docNo];
    if (!j) { problems.push(`燃油表未抓取 ${d.docNo}`); continue; }
    const rows = parseFuelRows(j.tables);
    const tableTitle = (Array.isArray(j.tables) && Array.isArray(j.tables[0]) && j.tables[0][0]) || '';
    const q = (String(tableTitle).match(/([一二三四1-4])\s*季度/) || [])[1]
      || (String(d.title).match(/([一二三四1-4])\s*季度/) || [])[1] || '';
    const qn = QMAP[q] || null;
    const year = (d.createTime || '').slice(0, 4);
    const period = qn ? `${year}-${String(qn * 3).padStart(2, '0')}` : (d.createTime || '').slice(0, 7);
    for (const row of rows) {
      const p = projectOf(row.name);
      if (!p) continue;
      push({
        id: `FUEL|${d.docNo}|${p.key}|${row.plate}`,
        sourceType: 'FUEL', sourceDoc: d.docNo, sourceUnit: `车辆燃油（${qn ? qn + '季度' : '本期'}）`,
        sourceCreate: d.createTime, period, project: p.key, projectLabel: p.label, projectRowName: row.name,
        kind: kinds.fuel.label, amountCents: toCents(row.total), baseCents: toCents(row.total), taxCents: 0,
        formula: '该车「消费共计」（燃油+ETC）',
        summary: `${p.label}项目${qn ? qn + '季度' : ''}车辆燃油、高速费`,
        depositMonth: qn ? qn * 3 : Number(period.slice(5)),
        detail: { fuel: row.detail.fuel, etc: row.detail.etc, plate: row.plate, driver: row.driver },
      });
    }
  }

  // ============ 5. 车辆租赁费 ============
  const lease = (done.rows || [])
    .filter((r) => /^CLZLFYHZ/.test(r.docNo) && (r.createTime || '') >= since && !isWithdrawn(r.title));
  for (const d of lease) {
    const j = rowsByDoc[d.docNo];
    if (!j) { problems.push(`租赁表未抓取 ${d.docNo}`); continue; }
    const rows = parseLeaseRows(j.tables);
    const period = (d.createTime || '').slice(0, 7);
    for (const row of rows) {
      const p = projectOf(row.name);
      if (!p) continue;
      push({
        id: `LEASE|${d.docNo}|${p.key}|${row.mgr}`,
        sourceType: 'LEASE', sourceDoc: d.docNo, sourceUnit: '车辆租赁费汇总',
        sourceCreate: d.createTime, period, project: p.key, projectLabel: p.label, projectRowName: row.name,
        kind: kinds.lease.label, amountCents: toCents(row.total), baseCents: toCents(row.total), taxCents: 0,
        formula: '该行「金额」',
        summary: `${p.label}项目车辆租赁费`,
        depositMonth: Number(period.slice(5)),
        detail: { mgr: row.mgr, rentDate: row.date },
      });
    }
  }

  // ============ 6. 差旅费（只列机关报账的，项目归属待确认） ============
  const travel = (done.rows || [])
    .filter((r) => /^CLFYBX\(YS\)/.test(r.docNo) && (r.createTime || '') >= since && !isWithdrawn(r.title));
  for (const d of travel) {
    const m = String(d.title).match(patterns.travelTitle);
    const dept = m ? m[1] : '';
    if (!patterns.travelDepartment.test(dept) || patterns.travelProject.test(dept) || rules.matches(dept).length) continue;
    const amt = m ? numOf(m[2]) : null;
    if (amt == null) continue;
    const period = (d.createTime || '').slice(0, 7);
    push({
      id: `TRAVEL|${d.docNo}`,
      sourceType: 'TRAVEL', sourceDoc: d.docNo, sourceUnit: dept,
      sourceCreate: d.createTime, period, project: null, projectLabel: '待确认',
      projectRowName: dept, kind: kinds.travel.label,
      amountCents: toCents(amt), baseCents: toCents(amt), taxCents: 0,
      formula: '报销单总额（项目归属需看单据成本部门，待人工确认）',
      summary: `${dept}差旅费转项目`,
      depositMonth: Number(period.slice(5)), detail: { dept },
    });
  }

  // ============ 7. 携程差旅对公（XCCLRZBX）：附件分摊表按项目拆 ============
  const xcc = (done.rows || [])
    .filter((r) => /^XCCLRZBX/.test(r.docNo) && (r.createTime || '') >= since && !isWithdrawn(r.title));
  for (const d of xcc) {
    const e = xccByDoc[d.docNo];
    if (!e || !e.file) { problems.push(`携程附件未下载 ${d.docNo}（加 --fetch）`); continue; }
    if (e.error) { problems.push(`携程 xls 解析失败 ${d.docNo}`); continue; }
    const period = (String(d.title).match(/(\d{4}-\d{2})-\d{2}/) || [])[1] || (d.createTime || '').slice(0, 7);
    const m = Number(period.slice(5));
    (e.rows || []).forEach((row, idx) => {
      const p = projectOf(row.unit);
      if (!p) return;
      push({
        id: `XCC|${d.docNo}|${p.key}|${idx}`,
        sourceType: 'XCC', sourceDoc: d.docNo, sourceUnit: '携程对公差旅',
        sourceCreate: d.createTime, period, project: p.key, projectLabel: p.label, projectRowName: row.unit,
        kind: kinds.travel.label,
        amountCents: toCents(row.total), baseCents: toCents(row.total), taxCents: 0,
        formula: '携程分摊表该行「合计」（酒店+高铁+飞机）',
        summary: `${p.label}项目${m}月携程差旅费`,
        depositMonth: m,
        detail: { hotel: row.hotel, rail: row.rail, air: row.air, file: `${d.docNo}/${e.file}` },
      });
    });
  }

  // ---- 已发起匹配：先全量精确匹配，剩下的再做疑似匹配 ----
  for (const it of raw) it.alreadyIssued = matchExact(it, issued, used, rules);
  for (const it of raw) if (!it.alreadyIssued) it.alreadyIssued = matchSuspect(it, issued, used, rules);
  applyOverrides(raw, overrides);

  const items = raw;
  const out = {
    generatedAt: opt.generatedAt || new Date().toLocaleString('sv-SE'),
    since,
    skipPeriods: [...SKIP],
    sources: ['社保分流表 SBFL', '工资单（集团机关/示例劳务）', '车辆燃油 CLRYJGSFTJB', '车辆租赁 CLZLFYHZ', '差旅报销单 CLFYBX', '携程对公差旅 XCCLRZBX'],
    projectScope: rules.projects.map((p) => p.label),
    counts: {
      items: items.length,
      pending: items.filter((x) => !x.alreadyIssued).length,
      done: items.filter((x) => x.alreadyIssued && x.alreadyIssued.mode === 'exact').length,
      suspect: items.filter((x) => x.alreadyIssued && x.alreadyIssued.mode === 'suspect').length,
      skipped: skipped.length,
      issuedPool: issued.length,
    },
    problems,
    items,
  };
  return { out, skipped };
}

/** 人工核对清单（markdown，原 preview 的精简版：概览 + 按类型明细） */
function renderPreviewMd(out) {
  const items = out.items || [];
  const md = [];
  const statusOf = (i) => (!i.alreadyIssued ? '待发起'
    : (i.alreadyIssued.mode === 'exact' ? `已发起 ${i.alreadyIssued.docNo}` : `待核对 ${i.alreadyIssued.docNo}`));
  const sum = (arr) => arr.reduce((s, x) => s + x.amountCents, 0);
  md.push('# 待发起转账通知单 · 候选清单');
  md.push('');
  md.push(`生成 ${out.generatedAt}　范围 ${out.since} 起（${(out.skipPeriods || []).join('、')} 不发）　已发起台账 ${out.counts.issuedPool} 张`);
  md.push('');
  md.push('| 类型 | 条数 | 待发起 | 已发起 | 待核对 | 待发起金额 |');
  md.push('|---|---:|---:|---:|---:|---:|');
  const byType = {};
  items.forEach((i) => { (byType[i.sourceType] = byType[i.sourceType] || []).push(i); });
  const TYPE_LABEL = { SBFL: '社保', GZ: '工资（集团机关）', 'GZ-LABOR': '工资（示例劳务·劳务）', FUEL: '车辆燃油及高速费', LEASE: '车辆租赁费', TRAVEL: '差旅费', XCC: '携程对公差旅' };
  for (const k of Object.keys(byType)) {
    const a = byType[k];
    md.push(`| ${TYPE_LABEL[k] || k} | ${a.length} | ${a.filter((x) => !x.alreadyIssued).length} | ${a.filter((x) => x.alreadyIssued && x.alreadyIssued.mode === 'exact').length} | ${a.filter((x) => x.alreadyIssued && x.alreadyIssued.mode === 'suspect').length} | ${yuan(sum(a.filter((x) => !x.alreadyIssued)))} |`);
  }
  md.push(`| **合计** | **${items.length}** | **${out.counts.pending}** | **${out.counts.done}** | **${out.counts.suspect}** | **${yuan(sum(items.filter((x) => !x.alreadyIssued)))}** |`);
  md.push('');
  for (const k of Object.keys(byType)) {
    md.push(`## ${TYPE_LABEL[k] || k}（${byType[k].length} 条）`);
    md.push('');
    md.push('| 期间 | 项目 | 金额 | 摘要 | 来源单 | 状态 |');
    md.push('|---|---|---:|---|---|---|');
    for (const i of byType[k]) md.push(`| ${i.period} | ${i.projectLabel} | ${yuan(i.amountCents)} | ${i.summary} | ${i.sourceDoc} | ${statusOf(i)} |`);
    md.push('');
  }
  if ((out.problems || []).length) {
    md.push('## 异常');
    md.push('');
    for (const p of out.problems) md.push(`- ${p}`);
    md.push('');
  }
  return md.join('\n');
}

module.exports = {
  get PROJECTS() { return classifier().configured.slice(); },
  get DL_MARK() { return classifier().marker; },
  projects, projectOf, numOf, toCents, yuan, isWithdrawn,
  parseSbflRows, parseFuelRows, parseLeaseRows, QMAP, bizMonth, kindOk,
  matchExact, matchSuspect, applyOverrides, CONF_KEYS, confidenceOf,
  computeCandidates, renderPreviewMd,
};
