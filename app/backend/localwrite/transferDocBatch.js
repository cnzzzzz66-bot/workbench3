'use strict';
/**
 * 待发转账 · 单据化批次（P10 §2.4，2026-12-06）
 *
 * 背景：现有 createBatch（P3 只读移植层，legacy/v2_workbench2/backend/services/
 * transferService.js）认的是候选表 id（如 SBFL|docNo|proj_a），而本次聚合层
 * （queries/transferDocs.js）新纳入的材料（以前因为项目匹配失败被跳过的电力/机关行、
 * 以及"我的沟通"渠道的新材料）在候选表里根本没有对应的候选记录——两套标识体系不通，
 * 不是改改参数格式就能衔接的。
 *
 * 方案：不碰 P3 层、不碰候选表，新开一套完全独立的 v3_ 前缀批次表，直接用聚合层给的行
 * 信息（docKey/rowIndex/boardKey/payeeName/amountCents/summary/month）发起。CSV 格式、
 * fill.js 调用方式与 2.1 旧批次（buildCsv）保持一致——两边共用同一个
 * <本地路径>，它只认 CSV 列，不关心数据来源，所以"底层写入机制不变"这句话
 * 在这里的真实含义是：CSV 格式和 fill.js 本身不变，批次表和发起入口是新的。
 *
 * 边界（与现有候选批次一致）：
 *   - 只暂存不提交；默认 dry-run，apply===true 才真正落库+生成 CSV。
 *   - 执行必须逐字输入确认文本（= 本批金额合计），与月结/候选批次同一套护栏。
 *   - 同一 (docKey,rowIndex,amountCents) 防重复发起。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withWriteTx, logOperation, now, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');

const APP = path.resolve(__dirname, '..', '..');
const ROOT = path.resolve(APP, '..');
const ZZZTD = process.env.WB_ZZTZD_DIR || '<本地路径>';
const BATCH_DIR = process.env.WB_TRANSFER_DOC_BATCH_DIR || path.join(APP, 'data', 'transfer_doc_batch');

const yuan = (c) => (Number(c || 0) / 100).toFixed(2);

/** 确认文本归一化（2027-01-02 用户反馈）：千位逗号、空格、¥ 符号、末尾 0 都可忽略——
 *  「5,880.21」「5880.21」「5880.2」「￥5,880.2」都等价于 5880.20 这一类写法。非法返回 null。 */
function normMoney(s) {
  const t = String(s == null ? '' : s).replace(/[,\s，¥￥]/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t).toFixed(2);
}

/** 日期校验：空→null（用今天）；非法直接报错，不悄悄变成今天 */
function validDate(d) {
  const s = String(d || '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw err('BAD_INPUT', `发起日期应为 YYYY-MM-DD：${s}`);
  return s;
}

/** CSV 格式与 2.1 buildCsv 一致（项目,金额,摘要,款项类别,月份,日期），供同一个 fill.js 吃 */
function buildCsv(items, issueDate) {
  const head = '项目,金额,摘要,款项类别,月份,日期';
  const today = issueDate || new Date().toLocaleDateString('sv-SE');
  const escape = (s) => (/[",\n]/.test(s) ? '"' + String(s).replace(/"/g, '""') + '"' : s);
  const lines = items.map((it) => [
    String(it.boardLabel || it.boardKey || '').replace('枫林43MW', '枫林'),
    yuan(it.amountCents), escape(it.summary || ''), it.kind || '其他', it.month || '', today,
  ].join(','));
  return '\ufeff' + head + '\n' + lines.join('\n') + '\n';
}

/**
 * POST /api/transfer/docs/batch
 * body: { apply, confirm, date, items: [{docKey,rowIndex,boardKey,boardLabel,payeeName,
 *         amountCents,summary,month,kind}] }
 */
function createBatch({ body = {} } = {}) {
  const b = body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) throw err('BAD_INPUT', '没有勾选任何行');
  const issueDate = validDate(b.date);

  const checked = items.map((it, i) => {
    const docKey = String(it.docKey || '').trim();
    const rowIndex = Number(it.rowIndex);
    const amountCents = Math.round(Number(it.amountCents));
    if (!docKey) throw err('BAD_INPUT', `第 ${i + 1} 条缺少 docKey`);
    if (!Number.isInteger(rowIndex) || rowIndex < 0) throw err('BAD_INPUT', `第 ${i + 1} 条 rowIndex 非法`);
    if (!Number.isFinite(amountCents) || amountCents <= 0) throw err('BAD_INPUT', `第 ${i + 1} 条金额必须为正数`);
    if (!it.payeeName) throw err('BAD_INPUT', `第 ${i + 1} 条缺少收款单位`);
    // 2027-01-02 合并发起：同项目多行合成 1 条，mergedFrom 记全部来源行（含第一行），
    // 前端 loadTaken 据此把来源行一并锁定；CSV 仍是一行（fill.js 只认 CSV 行）
    const mergedFrom = Array.isArray(it.mergedFrom)
      ? it.mergedFrom.filter((m) => m && m.docKey).map((m) => ({ docKey: String(m.docKey), rowIndex: Number(m.rowIndex) }))
      : [];
    return {
      docKey, rowIndex, amountCents,
      boardKey: it.boardKey || null, boardLabel: it.boardLabel || null,
      payeeName: String(it.payeeName), summary: it.summary ? String(it.summary) : `${it.payeeName}`,
      month: it.month || null, kind: it.kind || null,
      mergedFrom,
    };
  });

  const totalCents = checked.reduce((s, x) => s + x.amountCents, 0);
  const csv = buildCsv(checked, issueDate);

  if (b.apply !== true) {
    return {
      apply: false, itemCount: checked.length, totalCents, totalText: yuan(totalCents), csv,
      items: checked.map((x) => ({ docKey: x.docKey, rowIndex: x.rowIndex, payeeName: x.payeeName, amount: yuan(x.amountCents), mergedCount: x.mergedFrom.length || 1 })),
    };
  }
  if (normMoney(b.confirm) !== yuan(totalCents)) {
    throw err('CONFIRM_MISMATCH', `确认文本不符：请输入本批金额合计 ${yuan(totalCents)}`);
  }

  fs.mkdirSync(BATCH_DIR, { recursive: true });
  const stamp = now().replace(/[^0-9]/g, '').slice(0, 14);
  const csvPath = path.join(BATCH_DIR, `batch_${stamp}.csv`);
  fs.writeFileSync(csvPath, csv, 'utf8');

  const at = now();
  const batchId = withWriteTx((db) => {
    const info = db.prepare(`INSERT INTO v3_transfer_doc_batch
      (csv_path,total_cents,item_count,confirm_text,issue_date,status,started_at)
      VALUES (?,?,?,?,?,'pending',?)`).run(csvPath, totalCents, checked.length, String(b.confirm).trim(), issueDate, at);
    const id = info.lastInsertRowid;
    const ins = db.prepare(`INSERT INTO v3_transfer_doc_batch_item
      (batch_id,doc_key,row_index,board_key,payee_name,amount_cents,summary,month,detail_json,status)
      VALUES (?,?,?,?,?,?,?,?,?,'pending')`);
    for (const x of checked) {
      ins.run(id, x.docKey, x.rowIndex, x.boardKey, x.payeeName, x.amountCents, x.summary, x.month,
        JSON.stringify({ boardLabel: x.boardLabel, kind: x.kind, ...(x.mergedFrom.length ? { mergedFrom: x.mergedFrom } : {}) }));
    }
    logOperation(db, { operationType: 'transfer_doc_batch_create', objectType: 'transfer_doc_batch', objectId: String(id),
      before: null, after: { count: checked.length, totalCents, at } });
    return id;
  });

  return { apply: true, batchId, itemCount: checked.length, totalCents, totalText: yuan(totalCents), csvPath };
}

/** 执行批次：调 2.1 遗留的 <本地路径> CSV，与 2.1 旧批次同一个脚本） */
function runBatch({ params = {} } = {}) {
  const batchId = Number(params.id);
  if (!batchId) throw err('BAD_INPUT', '缺批次号');
  const fill = path.join(ZZZTD, 'fill.js');
  if (!fs.existsSync(fill)) throw err('NO_TOOL', `找不到发起脚本 ${fill}（先双击"2.批量发起.bat"确认脚本可用）`);

  const db0 = dbm.open(load(), { write: false });
  let b;
  try { b = db0.prepare('SELECT * FROM v3_transfer_doc_batch WHERE id=?').get(batchId); }
  finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!b) throw err('NOT_FOUND', '批次不存在');
  if (b.status === 'running') throw err('BUSY', '该批次正在执行');
  if (b.status === 'done') throw err('DONE', '该批次已完成，如需重发请新建批次（避免重复暂存）');

  withWriteTx((db) => {
    db.prepare(`UPDATE v3_transfer_doc_batch SET status='running', started_at=? WHERE id=?`).run(now(), batchId);
    db.prepare(`UPDATE v3_transfer_doc_batch_item SET status='pending', result_json=NULL, draft_no=NULL WHERE batch_id=?`).run(batchId);
  });

  // 子进程只认 CSV 路径；回执解析沿用 2.1 runBatch 同一套"按 results/结果_*.json 匹配 + 1 小时内按
  // mtime 新→旧遍历"的容错逻辑（历史踩坑：按目录序遍历会把上次失败的旧结果当权威，这里照抄顺序）。
  const child = spawn(process.execPath, [fill, b.csv_path], { cwd: ZZZTD, timeout: 1800000 });
  let outBuf = '';
  child.stdout && child.stdout.on('data', (d) => { outBuf += d; });
  child.stderr && child.stderr.on('data', (d) => { outBuf += d; });
  child.on('close', () => {
    try { finishBatch(batchId, outBuf); }
    catch (e) { console.error('[wb3 transferDocBatch] 批次收尾失败：', e.message); }
  });

  return { ok: true, batchId, pid: child.pid, hint: 'fill.js 已在后台启动（逐条开 OA 页面填表，每条约 30-60 秒）。请保持 Chrome 开着 OA。页面会轮询进度。' };
}

/** 批次明细的本地 key（v3 自有格式：docKey|rowIndex|金额） */
const itemKeyOf = (it) => `${it.doc_key}|${it.row_index}|${(it.amount_cents / 100).toFixed(2)}`;
/** fill.js 结果里的 key 是「项目简称-金额」（lib_data.js：`${projKey}-${amt}`）——
 *  2027-01-02 实测发现与 v3 的 docKey|rowIndex|金额 完全对不上，导致 fill.js 明明暂存成功
 *  （结果文件 ok:true + fdId）批次明细却被判 failed「结果文件里没有这条」。
 *  项目简称与 buildCsv 同口径：boardLabel（缺省 boardKey），枫林43MW → 枫林。 */
const fillKeyOf = (it) => {
  let label = String(it.board_key || '').trim();
  try {
    const d = it.detail_json ? JSON.parse(it.detail_json) : {};
    if (d.boardLabel) label = String(d.boardLabel);
  } catch (e) { /* detail_json 解析失败就退回 board_key */ }
  return `${label.replace('枫林43MW', '枫林')}-${(it.amount_cents / 100).toFixed(2)}`;
};
/** 先按 fill.js 的「项目-金额」key 匹配，再兼容旧的 docKey|rowIndex|金额 格式 */
const recOf = (it, recs) => {
  if (!recs) return null;
  const fk = fillKeyOf(it);
  const byFill = recs.find((x) => x && x.key === fk);
  if (byFill) return byFill;
  const ik = itemKeyOf(it);
  return recs.find((x) => x && x.key === ik) || null;
};

function finishBatch(batchId, out) {
  const items = withWriteTx((db) => db.prepare('SELECT * FROM v3_transfer_doc_batch_item WHERE batch_id=?').all(batchId));
  const rdir = path.join(ZZZTD, 'results');
  let recs = null;
  try {
    const files = fs.readdirSync(rdir)
      .filter((f) => /^结果_\d+\.json$/.test(f))
      .map((f) => path.join(rdir, f))
      .filter((fp) => { try { return Date.now() - fs.statSync(fp).mtimeMs <= 3600e3; } catch (e) { return false; } })
      .sort((a, b2) => fs.statSync(b2).mtimeMs - fs.statSync(a).mtimeMs);
    let best = null; let bestHits = -1;
    for (const fp of files) {
      let j; try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { continue; }
      const arr = Array.isArray(j) ? j : (j.results || j.items || []);
      const hits = items.filter((it) => recOf(it, arr)).length;
      if (hits > bestHits) { bestHits = hits; best = arr; }
    }
    recs = best;
  } catch (e) { /* 结果目录读不到，走下面的兜底 */ }

  withWriteTx((db) => {
    for (const it of items) {
      const key = itemKeyOf(it);
      const r = recOf(it, recs);
      if (r && r.ok && r.fdId) {
        db.prepare(`UPDATE v3_transfer_doc_batch_item SET status='ok', draft_no=?, result_json=? WHERE id=?`)
          .run(r.fdId, JSON.stringify({ key, fillKey: fillKeyOf(it), fdId: r.fdId, at: now() }), it.id);
      } else if (r) {
        const detail = Array.isArray(r.bad) ? r.bad.join(',') : (r.save && r.save.error) || 'fill.js 未成功暂存该条';
        db.prepare(`UPDATE v3_transfer_doc_batch_item SET status='failed', result_json=? WHERE id=?`)
          .run(JSON.stringify({ key, fillKey: fillKeyOf(it), detail: String(detail).slice(0, 300), at: now() }), it.id);
      } else {
        db.prepare(`UPDATE v3_transfer_doc_batch_item SET status='failed', result_json=? WHERE id=?`)
          .run(JSON.stringify({ key, fillKey: fillKeyOf(it), detail: '结果文件里没有这条（fill.js 中断或未执行到）', at: now() }), it.id);
      }
    }
    const failed = db.prepare(`SELECT COUNT(*) n FROM v3_transfer_doc_batch_item WHERE batch_id=? AND status='failed'`).get(batchId).n;
    const okN = db.prepare(`SELECT COUNT(*) n FROM v3_transfer_doc_batch_item WHERE batch_id=? AND status='ok'`).get(batchId).n;
    db.prepare(`UPDATE v3_transfer_doc_batch SET status=?, message=?, finished_at=? WHERE id=?`)
      .run(failed && !okN ? 'failed' : 'done', `暂存完成：成功 ${okN}，失败 ${failed}（草稿在 OA 草稿箱，请人工审核后提交）`, now(), batchId);
  });
}

function batchDetail({ params = {} } = {}) {
  const batchId = Number(params.id);
  const db = dbm.open(load(), { write: false });
  let b; let items;
  try {
    b = db.prepare('SELECT * FROM v3_transfer_doc_batch WHERE id=?').get(batchId);
    items = b ? db.prepare('SELECT * FROM v3_transfer_doc_batch_item WHERE batch_id=? ORDER BY id').all(batchId) : [];
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  if (!b) throw err('NOT_FOUND', '批次不存在');
  return { ...b, totalText: yuan(b.total_cents), items: items.map((x) => ({ ...x, amountText: yuan(x.amount_cents) })) };
}

function batches() {
  const db = dbm.open(load(), { write: false });
  let rows;
  try {
    rows = db.prepare('SELECT * FROM v3_transfer_doc_batch ORDER BY id DESC LIMIT 30').all().map((b) => {
      const c = db.prepare(`SELECT COUNT(*) n, SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END) ok, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed
        FROM v3_transfer_doc_batch_item WHERE batch_id=?`).get(b.id);
      return { ...b, totalText: yuan(b.total_cents), okCount: c.ok || 0, failedCount: c.failed || 0 };
    });
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  return { items: rows };
}

/** 金额在 OA 标题里的几种写法：1234.56 / 1,234 / 1,234.00 / 1234.56（去尾零） */
function amountForms(cents) {
  const yuan0 = (Number(cents || 0) / 100);
  const plain = String(Math.round(yuan0));
  const comma = plain.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return [...new Set([yuan0.toFixed(2), comma, comma + '.00', String(yuan0)])];
}

/**
 * 核对批次明细是否真的在 OA 草稿箱里（2026-12-07 P3）。
 *
 * 为什么要这一步：item.status='ok' 只是 fill.js 的页面内自检回执，不代表 OA 真的存下了草稿。
 * 用户在 OA 里删了草稿，3.0 仍按「已发起」把那一行锁住（勾选框置灰），只能回 2.1 处理。
 *
 * 做法与委托付款 entrust.js#verifyBatch 完全同一套（复用它的 _fetchDocList，不另写抓取）：
 *   item.draft_no 存的是 fill.js 回执的 OA fdId → 回读「我发起的」列表按 fdId 精确比对
 *   → 再核标题里的金额与收款单位 → 写 verify_status。
 * 结果：ok 一致 / mismatch 对不上 / missing 草稿箱里没有（前端据此回收成可重新勾选）。
 */
async function verifyBatch({ params = {}, body = {} } = {}) {
  const batchId = Number(params && params.id);
  if (!Number.isInteger(batchId) || batchId <= 0) throw err('BAD_INPUT', '缺批次号');
  const cfg = load();

  const db0 = dbm.open(cfg, { write: false });
  let list;
  try {
    list = db0.prepare('SELECT * FROM v3_transfer_doc_batch_item WHERE batch_id=? ORDER BY id').all(batchId);
  } finally { try { db0.close(); } catch (e) { /* ignore */ } }
  if (!list.length) throw err('NOT_FOUND', `批次 ${batchId} 没有明细`);

  const pages = Number.isInteger(body.pages) ? body.pages : 2;
  // 草稿还没单号，不能按单号前缀筛；取「我发起的」全量，按 fdId 比对
  const docs = await require('./entrust')._fetchDocList('draft', pages, []);
  const byFd = new Map(docs.map(d => [d.fdId, d]));

  const at = now();
  const items = list.map((x) => {
    const found = x.draft_no ? byFd.get(x.draft_no) : null;
    if (!found) {
      return { id: x.id, draftNo: x.draft_no || null, verifyStatus: 'missing', verifyTitle: null,
        note: x.status === 'ok' ? 'fill.js 说存了，但草稿箱里找不到（可能在 OA 被删除/撤回）' : '这一条本来就没执行成功' };
    }
    const title = found.title || '';
    const amtOk = amountForms(x.amount_cents).some(a => title.includes(a));
    const payeeOk = x.payee_name ? title.includes(String(x.payee_name).trim()) : true;
    return { id: x.id, draftNo: x.draft_no, verifyStatus: (amtOk && payeeOk) ? 'ok' : 'mismatch', verifyTitle: title,
      note: (amtOk && payeeOk) ? '标题与金额核对一致'
        : `标题不符（金额${amtOk ? '对' : '不对'}、收款单位${payeeOk ? '对' : '不对'}）：${title}` };
  });

  withWriteTx((db) => {
    const up = db.prepare('UPDATE v3_transfer_doc_batch_item SET verify_status=?, verify_title=?, verify_at=? WHERE id=?');
    for (const it of items) up.run(it.verifyStatus, it.verifyTitle, at, it.id);
    logOperation(db, { operationType: 'transfer_doc_batch.verify', objectType: 'transfer_doc_batch', objectId: batchId,
      before: null, after: { ok: items.filter(i => i.verifyStatus === 'ok').length, mismatch: items.filter(i => i.verifyStatus === 'mismatch').length, missing: items.filter(i => i.verifyStatus === 'missing').length, scanned: docs.length, at } });
  });

  return {
    batchId, checkedAt: at, scanned: docs.length,
    ok: items.filter(i => i.verifyStatus === 'ok').length,
    mismatch: items.filter(i => i.verifyStatus === 'mismatch').length,
    missing: items.filter(i => i.verifyStatus === 'missing').length,
    items,
    hint: 'missing 的行会重新变成可勾选（说明 OA 里确实没有草稿）；mismatch 请到 OA 核对标题金额与收款单位后再决定。',
  };
}

module.exports = { createBatch, runBatch, batchDetail, batches, verifyBatch, normMoney, finishBatch, fillKeyOf };
