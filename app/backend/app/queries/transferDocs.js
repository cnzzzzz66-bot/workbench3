'use strict';
/**
 * 待发转账 · 单据聚合（P10 §2.3 第一层，2026-12-04）
 *
 * 目标：把「我的流程」单据与「我的沟通」帖子合成一张**单据 + 展开行**的清单，行级套用
 * config/rules/transfer-boards.json 的项目识别规则（§2.2 已批准），并按 D1/D2 去重。
 * 这一步只做"看得见的聚合"，不生成候选、不建批次、不写任何文件/库。
 *
 * 数据来源（全部只读，2026-12-17 Phase 2/3 起统一在 3.0 原生目录 app/data/oa）：
 *   ① 流程清单   <oa>/oa_done.json（原生 fetchers/oa/done.js 抓取）
 *   ② 表格缓存   <oa>/oa_doc_rows/<docNo>.json（SBFL / CLRYJGSFTJB / CLZLFYHZ 三类的解析输入）
 *   ③ 工资单     <oa>/oa_comm_att/_manifest.json → PDF → <oa>/oa_payroll/*.json（OCR 缓存）
 *   ④ 我的沟通   <oa>/oa_comm.json（原生 fetchers/oa/comm.js 抓取）
 *   （单测夹具可直接传 dirs:{v1,r21,snap} 兼容旧布局；生产由 queries/index.js 传 oa/snap）
 *
 * 为什么表格解析函数在这里又写了一份：2.1 的 parseSbflRows/parseFuelRows/parseLeaseRows 在
 * build_transfer_candidates.js 内部、未导出；按铁律不能改那个脚本。这里逐字照搬其判定条件
 * （列数≥5、首列必须是数字、name 不能是合计/单位名称、数值列≥3），并由 tests 里的对照用例守住
 * "同一份缓存两边解析出的行数与金额一致"。
 */
const fs = require('node:fs');
const path = require('node:path');
const { summaryHint, monthHint } = require('../../domain/rules/transferSummary');

const numOf = (s) => {
  const t = String(s == null ? '' : s).replace(/[,，\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};
const toCents = (x) => (x == null ? null : Math.round(Number(x) * 100));

function parseSbflRows(tables) {
  let rows = tables || [];
  if (Array.isArray(rows) && rows.length && Array.isArray(rows[0]) && typeof rows[0][0] === 'string') rows = [rows];
  const out = [];
  for (const t of rows) {
    if (!Array.isArray(t)) continue;
    for (const cells of t) {
      if (!Array.isArray(cells) || cells.length < 5) continue;
      if (numOf(cells[0]) === null) continue;
      const name = String(cells[1] || '').trim();
      if (!name || /合计|单位名称/.test(name)) continue;
      const nums = cells.slice(2).map(numOf);
      if (nums.filter((x) => x !== null).length < 3) continue;
      out.push({ name, amountCents: toCents(nums[nums.length - 1]), detail: {
        pension: nums[0], medical: nums[1], unemployment: nums[2], injury: nums[3],
        maternity: nums[4], fund: nums[5], serious: nums[6],
      } });
    }
  }
  return out;
}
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
    out.push({ name: r[1] || '', amountCents: toCents(total), detail: { fuel: numOf(r[iFuel]), etc: numOf(r[iEtc]), plate: r[2] || '', driver: r[3] || '' } });
  }
  return out;
}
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
    out.push({ name: r[iProj] || '', amountCents: toCents(amt), detail: { mgr: r[iMgr] || '', rentDate: r[3] || '' } });
  }
  return out;
}

function readJsonSafe(p, fb) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fb; }
}

/**
 * @param {object} opt { since:'2026-09-01', cfg: transfer-boards 配置, dirs:{v1,r21,snap}, rules }
 */
function build(opt = {}) {
  const rules = require('../../domain/rules/transferBoards');
  const cfg = opt.cfg || {};
  const C = rules.compile(cfg);
  const d = opt.dirs;
  const since = opt.since || '2026-09-01';
  // 2027-01-02：范围三档（与 OA「单据」页签同一口径）——
  //   unposted 未记账 = 凭证尚未写入 NCC（未生成 / 仅草稿）；open 未闭环 = 凭证已写入 NCC 但 OA 流程尚未发起；all 全部。
  //   行不清除只标 scopeOut（保留 rowIndex 下标，docKey#rowIndex 与批次/凭证/手动行的 key 不漂移）。
  const view = ['unposted', 'open', 'all'].includes(opt.view) ? opt.view : 'all';
  const oaDrafts = opt.oaDrafts || new Map();   // "docKey#rowIndex" → { draftNo, at }
  const vouchers = opt.vouchers || new Map();   // "docKey#rowIndex" → { draftId, draftNo, posted, draftStatus, nccPk, period }
  // 2026-12-06 用户裁决：待发转账只抓社保/工资/车辆燃油/车辆租赁/携程对公 5 类，差旅（TRAVEL）
  // 整个排除——流程单据、沟通材料两条进料路径都按这份白名单过滤，不是只改一处。
  const ALLOWED_TYPES = new Set(['SBFL', 'GZ', 'FUEL', 'LEASE', 'XCC']);

  const flowRaw = readJsonSafe(path.join(d.oa || path.join(d.v1, 'data'), 'oa_done.json'), null);
  const flow = flowRaw ? (Array.isArray(flowRaw) ? flowRaw : (flowRaw.rows || [])) : [];
  const comm = readJsonSafe(path.join(d.oa || d.snap, 'oa_comm.json'), { rows: [] });
  // 2026-12-17 Phase 3：工资单/表格缓存统一读 3.0 原生目录 app/data/oa；测试夹具未给 d.oa 时回退 r21/data
  const dataDir = d.oa || path.join(d.r21, 'data');
  const manifest = readJsonSafe(path.join(dataDir, 'oa_comm_att', '_manifest.json'), []);

  // 工资单：沟通帖的 PDF → OCR 缓存（缓存名 = PDF 文件名去扩展名 + .json）
  const payrollRowsOf = (docNumber) => {
    const entries = (Array.isArray(manifest) ? manifest : []).filter((m) => String(m.docNumber) === String(docNumber));
    const out = [];
    for (const e of entries) {
      for (const f of (e.files || [])) {
        if (!/\.pdf$/i.test(f.file || '') || !/工资结算汇总单/.test(f.name || '')) continue;
        const cache = path.join(dataDir, 'oa_payroll', path.basename(f.file).replace(/\.pdf$/i, '.json'));
        const j = readJsonSafe(cache, null);
        if (!j) continue;
        const isLabor = /示例劳务/.test(f.name || '');
        // 2027-01-02 用户反馈：OCR 把窄单位列折成多行（如「梅园」「新岭」「农林」三行，金额在最后一行），
        // 逐行 push 会把碎片当独立单位——「梅园」「新岭」命中词典但金额为空（主视图显示 ¥--），
        // 其余碎片 unmatched。合并：无金额的碎片行作为前缀拼到下一个有金额行；表尾无金额碎片丢弃。
        let parts = [];
        for (const r of (j.rows || [])) {
          if (!r.unit || /^(金额|序号|岗位工资|人数合计|人数|结算员|合计)$/.test(r.unit)) { parts = []; continue; }
          if (r.net == null) { parts.push(String(r.unit)); continue; }
          let name = parts.join('') + r.unit;
          parts = [];
          name = name.replace(/项目项目/g, '项目'); // 「示例县」「项目」+「项目(金额)」→ 示例县项目
          const cents = isLabor ? Math.round(r.net * 1.0404 * 100) + toCents(r.tax || 0) : toCents(r.net);
          // 2027-01-02 用户口径：明细行第二行显示记账所需数据（与社保行一致）——应发/实发/代扣各项
          out.push({ name, amountCents: cents, detail: {
            net: r.net, tax: r.tax, gross: r.gross, tx: r.tx, bt: r.bt, life: r.life,
            pension: r.pension, medical: r.medical, unemp: r.unemp, fund: r.fund,
            check: r.check, file: path.basename(f.file),
          } });
        }
      }
    }
    return out;
  };

  const docs = [];
  const seenFlow = new Map();   // dedupKey → docKey（流程优先）
  const titleIndex = new Map(); // normTitle → docKey（软判重）

  // 携程对公分摊表缓存键：流程用单号，沟通帖用 C_<沟通单号>（fetchers/oa/xcc_rows.js 写入）
  const xccCacheKeyOf = (doc) => (doc.docNo ? String(doc.docNo) : `C_${doc.docNumber}`);

  const makeDoc = (title, createTime) => {
    const t = String(title || '');
    const period = rules.periodFromTitle(t, createTime);
    const amount = rules.amountFromTitle(t);
    const key = `${rules.normalizeTitle(t, C)}|${amount == null ? '' : amount}|${period || ''}`;
    return { key, period, amountCents: amount, norm: rules.normalizeTitle(t, C) };
  };

  /**
   * 单据的展开行：有表格缓存就解析表格；工资单读 OCR 缓存；
   * 都没有（携程对公/差旅/合作方甲工资单等标题自带项目名的单据）→ 用「标题」当唯一一行做单据级判定，
   * 否则这些单据会既进不了板块也不进待判，等于又静默消失一次（这正是 P10 要修的病）。
   */
  const rowsFor = (doc) => {
    const type = rules.typeOf(doc.docNo, doc.title);
    if (type.key === 'SBFL' || type.key === 'FUEL' || type.key === 'LEASE') {
      // 2027-01-02：键从 `doc.docNo` 改为 `doc.docNo || doc.docNumber`——沟通帖只带 docNumber，
      // 原先传空 docNo 拼出 `oa_doc_rows/.json` 永远 miss，沟通帖材料被无条件打成 needs_table
      // 2027-01-02 晚：OA 存在同单号复用的两张单（如 SBFL202612001 同时是 12 月机关与 11 月行政管理部），
      // 只按 docNo 读缓存会两张单拿到同一份表格 → 优先读 fdId 命名的缓存（doc_rows 现同时落两份），
      // 没抓到 fdId 缓存时再回落 docNo 文件（历史缓存兼容）。
      const byNo = readJsonSafe(path.join(dataDir, 'oa_doc_rows', `${doc.docNo || doc.docNumber}.json`), null);
      const byFd = doc.fdId ? readJsonSafe(path.join(dataDir, 'oa_doc_rows', `${doc.fdId}.json`), null) : null;
      const j = byFd || byNo;
      // 原表还没抓过：给一条"待抓原表"的占位行，保证它出现在待判里而不是消失
      if (!j) return { type, rows: [{ name: doc.title, amountCents: rules.amountFromTitle(doc.title), detail: { needsTable: true } }], cached: false };
      const rows = type.key === 'SBFL' ? parseSbflRows(j.tables) : (type.key === 'FUEL' ? parseFuelRows(j.tables) : parseLeaseRows(j.tables));
      // 表格标题（如「2026 年 三 季度公司车辆燃油及高速费用统计表」）：摘要预填要从中读「X季度」
      const tableTitle = (Array.isArray(j.tables) && Array.isArray(j.tables[0]) && typeof j.tables[0][0] === 'string') ? j.tables[0][0] : '';
      if (!rows.length) return { type, rows: [{ name: doc.title, amountCents: rules.amountFromTitle(doc.title), detail: { emptyTable: true } }], cached: true, tableTitle };
      return { type, rows, cached: true, tableTitle };
    }
    if (type.key === 'GZ') {
      const rows = payrollRowsOf(doc.docNumber || '');
      if (rows.length) return { type, rows, cached: true };
    }
    if (type.key === 'XCC') {
      // 2027-01-02 用户裁决：携程对公豁免「电力不显示」——分摊表（xcc_rows.js 缓存）按行判项目，
      // 挑出在册账簿（松岭/梅园/枫林/竹溪）的行；电力/机关行仍按行排除只计数。
      const j = readJsonSafe(path.join(dataDir, 'xcc_rows', `${xccCacheKeyOf(doc)}.json`), null);
      if (j && Array.isArray(j.rows) && j.rows.length) {
        return {
          type,
          rows: j.rows.map((r) => ({ name: r.unit, amountCents: toCents(r.total), detail: { hotel: r.hotel, rail: r.rail, air: r.air, file: j.file } })),
          cached: true,
        };
      }
      // 附件没抓到：不能拿标题跑 classifyName——标题里的「行政管理部(电力)」会命中机关关键词
      // 把整单判成 excluded 静默消失。直接预置 pending/needs_att 进待判，由人工处置或补抓附件。
      return {
        type,
        rows: [{ name: doc.title, amountCents: rules.amountFromTitle(doc.title), detail: { needsAtt: true }, kind: 'pending', reason: 'needs_att', boardKey: null, boardLabel: null, skipClassify: true }],
        cached: false,
      };
    }
    const amt = rules.amountFromTitle(doc.title);
    return { type, rows: [{ name: doc.title, amountCents: amt, detail: { titleOnly: true } }], cached: null };
  };

  // 2026-12-06 P10 §2.3 第二层：人工判定优先于系统自动判定（classifyName）——
  // 和 P9 §2.2 的 override 压制 confidence 是同一个优先级思路。decisions 是
  // Map<"docKey#rowIndex", {action,board_key,...}>，build() 顶层只读查一次，
  // 这里按行下标覆盖 kind/boardKey，不改变 classifyName 本身的判定逻辑。
  const decisions = opt.decisions || new Map();
  const applyDecision = (row, docKey, rowIndex) => {
    const d = decisions.get(`${docKey}#${rowIndex}`);
    if (!d) return row;
    if (d.action === 'board') return { ...row, kind: 'book', boardKey: d.board_key, boardLabel: null, reason: 'manual_decision', decidedAt: d.decided_at };
    if (d.action === 'transfer') return { ...row, manualTransfer: true, reason: 'manual_decision_transfer', decidedAt: d.decided_at };
    if (d.action === 'ignore') return { ...row, kind: 'excluded', boardKey: 'manual_ignore', boardLabel: '人工忽略', reason: 'manual_ignore', decidedAt: d.decided_at };
    return row;
  };
  const classifyRows = (rows, docKey) => rows.map((r, i) => {
    // 预置行（XCC 缺附件 needs_att）：不跑 classifyName（标题会被机关关键词误排除），只套人工判定。
    // skipClassify 标记保留到聚合层——cached:false 拦截分支靠它区分 needs_att / needs_table。
    if (r.skipClassify) return applyDecision(r, docKey, i);
    const c = rules.classifyName(r.name, cfg);
    return applyDecision({ ...r, kind: c.kind, boardKey: c.boardKey || null, boardLabel: c.boardLabel || null, reason: c.reason || null, unmatchedName: c.detail || null }, docKey, i);
  });

  const boardLabelOf = (r) => r.boardLabel || ((cfg.boards || []).find(b => b.key === r.boardKey) || {}).label || '';
  const pushDoc = (base, m, parsed) => {
    // 摘要预填（2026-12-18）：项目简称 + 月份/X季度 + 事由；monthHint 给 OA 月份下拉用
    const rows = classifyRows(parsed.rows, base.docKey).map((r) => {
      const ctx = { type: parsed.type.key, boardLabel: boardLabelOf(r), period: m.period, createTime: base.createTime, title: base.title, tableTitle: parsed.tableTitle || '', detail: r.detail };
      return { ...r, summaryHint: summaryHint(ctx), monthHint: monthHint(ctx) };
    });
    docs.push({ ...base, period: m.period, amountCents: m.amountCents, type: parsed.type.key, typeLabel: parsed.type.label, rows, cached: parsed.cached, duplicates: [] });
  };

  // 2027-01-02：撤回/驳回重审单不进待处理也不进主视图——与 build_candidates 的 isWithdrawn 同口径
  // （重审单已由新单体现；若保留会永远卡在 needs_table，因为候选侧不抓这类单的原表）。
  // 沟通帖标题带同前缀的（如 073 驳回-重新审批社保分流）同理跳过。
  const isWithdrawnTitle = (t) => /^【(撤回|驳回)/.test(String(t || '').trim());

  // ① 流程单据（流程优先：有正式单号，可被批次/凭证引用）
  // 2027-01-02：OA 存在同单号复用（SBFL202612001 两张不同 fdId 的单）→ docKey 只按 docNo 会撞车，
  // 前端展开状态/人工判定/批次行 key 全部共享，点一张另一张跟着展开。先预扫窗口内单号出现次数，
  // 重复的追加 fdId 后缀；唯一单保持原 `F:<docNo>`，不影响已有决策/批次/凭证的历史关联。
  const flowNoCount = new Map();
  for (const r of flow) {
    if ((r.createTime || '') < since) continue;
    if (isWithdrawnTitle(r.title)) continue;
    if (!ALLOWED_TYPES.has(rules.typeOf(r.docNo, r.title).key)) continue;
    flowNoCount.set(r.docNo, (flowNoCount.get(r.docNo) || 0) + 1);
  }
  for (const r of flow) {
    if ((r.createTime || '') < since) continue;
    if (isWithdrawnTitle(r.title)) continue;
    // 白名单过滤（见上方 ALLOWED_TYPES 注释）；顺带清掉了"车辆费用报销单"（CLFYBXD 前缀）
    // 之前被 docPrefix 正则 /^CLFYBX/ 误判成差旅（CLFYBX 前缀）一并抓进来的问题。
    if (!ALLOWED_TYPES.has(rules.typeOf(r.docNo, r.title).key)) continue;
    const m = makeDoc(r.title, r.createTime);
    const docKey = (flowNoCount.get(r.docNo) || 0) > 1 ? `F:${r.docNo}#${r.fdId || r.createTime || ''}` : `F:${r.docNo}`;
    const parsed = rowsFor({ docNo: r.docNo, fdId: r.fdId || '', title: r.title });
    const prev = seenFlow.get(m.key);
    if (prev) {
      // 同一材料在流程里重复出现（重复提交/重审）：保留第一条，第二条记为其重复
      const host = docs.find((x) => x.docKey === prev);
      if (host) host.duplicates.push({ docKey, source: 'flow', docNumber: r.docNo, createTime: r.createTime, how: 'title_amount_period' });
      continue;
    }
    seenFlow.set(m.key, docKey);
    titleIndex.set(m.norm, docKey);
    pushDoc({ docKey, source: 'flow', docNo: r.docNo, fdId: r.fdId || '', title: r.title, createTime: r.createTime || '' }, m, parsed);
  }

  // ② 沟通帖子
  // 2027-01-02 用户反馈「重抓我的沟通新增量没进来」：撤回/驳回重审的沟通帖本身就是撤回后
  // 重新提交的新版本（如 241 12月行政管理部(二分)社保——流程在办、未进 oa_done 已办清单），
  // 不能跳过；同名+同金额+同期间的流程单存在时，下方 D1 强判重会自动把它归并为重复。
  for (const c of (comm.rows || [])) {
    if ((c.createTime || '') < since) continue;
    if (!ALLOWED_TYPES.has(rules.typeOf('', c.docSubject).key)) continue;
    const m = makeDoc(c.docSubject, c.createTime);
    const docKey = `C:${c.fdId}`;
    const hitKey = seenFlow.get(m.key);
    if (hitKey) {                                             // D1 强判重：同一材料，流程优先
      const host = docs.find((x) => x.docKey === hitKey);
      if (host) host.duplicates.push({ docKey, source: 'comm', docNumber: c.docNumber, createTime: c.createTime, postedAt: c.postedAt || '', how: 'title_amount_period' });
      continue;
    }
    const parsed = rowsFor({ docNo: '', docNumber: c.docNumber, title: c.docSubject });
    // 2027-01-02：rowsFor 的缓存键已改为 docNo||docNumber，沟通帖不再恒 needs_table；
    // XCC 沟通帖读 xcc_rows/C_<docNumber>.json，SBFL 等仍以流程单缓存为准（D1 合并后拿行）。
    const sameTitle = titleIndex.get(m.norm) || null;
    pushDoc({ docKey, source: 'comm', docNo: c.docNumber, fdId: c.fdId, title: c.docSubject, createTime: c.createTime || '', postedAt: c.postedAt || '' }, m, parsed);
    if (sameTitle && m.amountCents == null) docs[docs.length - 1].suspectDuplicateOf = sameTitle;   // D2 软判重
    titleIndex.set(m.norm, docKey);
  }

  // ②.4 沟通日期（2027-01-02 用户反馈）：单据对应「沟通帖」的发表时间——合并进来的 D1 重复帖
  // （duplicates 里 source==='comm'）也算，如 10 月携程流程单发起于 11-09，沟通帖 231 发表于
  // 12-31 → 沟通日期应显示 12-31。没有沟通帖的纯流程单 commDate=null（列表显示 --）。
  // 2027-01-02 晚：列表接口只给日期，精确到分钟的发表时间从沟通详情页解析到 postedAt（comm.js），
  // 这里优先用它——前端只显示到日期，但排序按完整时间比较（同一天内先后不能丢）。
  for (const doc of docs) {
    const ts = [];
    if (doc.source === 'comm') { const t = doc.postedAt || doc.createTime; if (t) ts.push(t); }
    for (const dup of (doc.duplicates || [])) if (dup.source === 'comm') { const t = dup.postedAt || dup.createTime; if (t) ts.push(t); }
    doc.commDate = ts.sort().pop() || null;
  }

  // ②.5 排序：按沟通日期降序（2027-01-02 用户要求），没有沟通帖的用流程发起时间兜底，同日期按 docKey 稳定
  const dateOf = (x) => String(x.commDate || x.createTime || '');
  docs.sort((a, b) => dateOf(b).localeCompare(dateOf(a)) || String(a.docKey).localeCompare(String(b.docKey)));

  // ②.6 手动明细行（2027-01-02 用户要求持久化：刷新网页后手动添加的明细不丢）
  // data/oa/transfer_manual_rows.json = { [docKey]: [{boardKey,name,amountCents,summary,monthHint}] }
  // → 追加到对应单据 rows 末尾（manual:true；rowIndex 即数组下标，与前端 docViews 的 index 一致，
  //   勾选/发起批次/生成凭证/taken 锁定全链路通用）
  const manualAll = readJsonSafe(path.join(dataDir, 'transfer_manual_rows.json'), {}) || {};
  for (const doc of docs) {
    const list = manualAll[doc.docKey];
    if (!Array.isArray(list) || !list.length) continue;
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const bk = String(m.boardKey || '').trim();
      const bl = ((cfg.boards || []).find((b) => b.key === bk) || {}).label || '';
      doc.rows.push({
        name: String(m.name || ''), amountCents: Math.max(0, Math.round(Number(m.amountCents) || 0)),
        kind: 'book', boardKey: bk || null, boardLabel: bl, reason: 'manual_row', manual: true,
        summaryHint: String(m.summary || ''), monthHint: String(m.monthHint || ''), detail: null,
      });
    }
  }

  // ③ 汇总
  const boardOf = (doc) => {
    const keys = [...new Set(doc.rows.filter(r => r.kind === 'book' && r.boardKey && !r.scopeOut).map(r => r.boardKey))];
    return keys;
  };
  const books = (cfg.boards || []).map((b) => ({ key: b.key, label: b.label, issueable: b.issueable !== false, docs: [], totalCents: 0, pendingCents: 0 }));
  const pending = [];
  const excluded = { power: { rows: 0, cents: 0 }, org: { rows: 0, cents: 0 }, noise: { rows: 0 } };
  let rowCount = 0;

  for (const doc of docs) {
    // 2027-01-02：逐行标注 OA 草稿 / 凭证状态，并按当前范围 view 标 scopeOut（只影响 book 行，不影响待判队列）
    doc.rows.forEach((r, i) => {
      if (r.kind !== 'book') return;
      const key = `${doc.docKey}#${i}`;
      const oa = oaDrafts.get(key) || null;
      const v = vouchers.get(key) || null;
      r.oaDraft = oa;
      r.taken = !!oa;
      r.voucher = v;
      const posted = !!(v && v.posted);
      r.posted = posted;
      r.scopeOut = view === 'unposted' ? posted : (view === 'open' ? !(posted && !oa) : false);
    });
    for (const r of doc.rows) {
      if (r.scopeOut) continue;
      rowCount++;
      if (r.kind === 'excluded') {
        if (r.boardKey === 'org') { excluded.org.rows++; excluded.org.cents += (r.amountCents || 0); }
        else { excluded.power.rows++; excluded.power.cents += (r.amountCents || 0); }
      } else if (r.kind === 'noise') excluded.noise.rows++;
    }
    const bk = boardOf(doc);
    doc.boardKeys = bk;
    // 原表没抓到的表格类单据：不能按标题判（标题里的单位是「机关」，表内却可能是松岭/梅园的行）
    // → 一律进待判，理由 needs_table，由人决定「抓原表」或「忽略」。
    // 2026-12-06 P10 §2.3 第二层：人工判定（decisions）优先于这条拦截——人工已经明确判过
    // 归属（哪怕是在原表还没抓到的情况下，凭标题/业务常识判的），就不该再因为"没抓到原表"
    // 被打回待判，否则人工处置会被这条更早的拦截架空、形同无效。
    const hasManualDecision = doc.rows.some((r) => r.decidedAt);
    if (doc.cached === false && !hasManualDecision) {
      // XCC 缺附件的预置行自带 needs_att；其余（SBFL/FUEL/LEASE 缓存 miss）仍是 needs_table
      const preset = doc.rows.find((r) => r.skipClassify);
      pending.push({
        docKey: doc.docKey, source: doc.source, docNo: doc.docNo, title: doc.title, createTime: doc.createTime, commDate: doc.commDate || null,
        type: doc.type, typeLabel: doc.typeLabel, period: doc.period, reason: preset ? (preset.reason || 'needs_att') : 'needs_table', boardLabel: null,
        amountCents: doc.amountCents, rows: doc.rows,
      });
      continue;
    }
    if (bk.length) {
      for (const k of bk) {
        const b = books.find(x => x.key === k);
        if (!b) continue;
        b.docs.push(doc);
        for (const r of doc.rows) if (r.boardKey === k && !r.scopeOut && r.kind === 'book') b.totalCents += (r.amountCents || 0);
      }
    } else {
      // 2027-01-02：待判队列与范围筛选无关——有 book 行的单据只因当前范围把行标成 scopeOut 时，
      // 不能掉进待判（否则切「未闭环」会凭空冒出 9 条 unmatched）
      const hasBookRows = doc.rows.some(r => r.kind === 'book' && r.boardKey);
      const hasPendingRow = doc.rows.some(r => r.kind === 'pending');
      const first = doc.rows.find(r => r.kind === 'pending');
      // 单据级判定：全行被排除（电力/机关）→ 不进任何板块也不进待判；有一行判不出或命中合作方甲/合作方乙 → 待判
      if (hasPendingRow && !hasBookRows) {
        // 2027-01-02 用户裁决：合作方甲/合作方乙（partner_pending）不需要显示，不进待处理队列（也不显示在页面）
        if (first.reason === 'partner_pending') continue;
        pending.push({
          docKey: doc.docKey, source: doc.source, docNo: doc.docNo, title: doc.title, createTime: doc.createTime, commDate: doc.commDate || null,
          type: doc.type, typeLabel: doc.typeLabel, period: doc.period,
          reason: first.reason, boardLabel: first.boardLabel || null,
          amountCents: doc.amountCents,
          rows: doc.rows.filter(r => r.kind !== 'noise'),
        });
      }
    }
  }

  const counts = {
    docs: docs.length,
    flowDocs: docs.filter(x => x.source === 'flow').length,
    commDocs: docs.filter(x => x.source === 'comm').length,
    mergedComm: docs.reduce((s, x) => s + x.duplicates.length, 0),
    suspect: docs.filter(x => x.suspectDuplicateOf).length,
    rows: rowCount,
    books: docs.filter(x => (x.boardKeys || []).length).length,
    pending: pending.length,
    excludedRows: excluded.power.rows + excluded.org.rows,
    uncached: docs.filter(x => x.cached === false).length,
  };

  return {
    generatedAt: new Date().toLocaleString('sv-SE'),
    since,
    counts,
    books,
    pending,
    excluded,
    docs,
  };
}

module.exports = { build, parseSbflRows, parseFuelRows, parseLeaseRows };
