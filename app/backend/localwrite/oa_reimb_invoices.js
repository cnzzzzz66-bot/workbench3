'use strict';
/**
 * OA 报销单「发票明细」入库（2026-12-09 新建，C 方案）
 *
 * 背景：3.0 挂票只有两条路——「易税 keep_no 关联」与「附件 OCR」。报销单的票通常
 * 既没在易税填单据号，附件名又常含「明细」被 attach-non-invoice 黑名单挡掉，
 * 于是永远 invoices=[]，状态机在 status.js:55 判 invoiceAbsent → 卡死在「待补票」。
 * 实测样本 LXFYBXD(YS)2026110039：OA 详情页 Service 端渲染的 fdInovices_Form 里
 * 有完整发票明细（顺丰电子发票 40.00 元），一次 GET 1.4s 即可拿到。
 *
 * 本模块只做三件事：
 *   1. 选「report 类 + 在范围内 + 还没有任何发票关联」的单据
 *   2. spawnSync 调 fetchers/v1/oa_reimb_inv_fetch.js 抓详情页明细
 *   3. 建票（未采集态）+ 挂 oa_invoice_relation
 *
 * 建票口径（刻意保守）：
 *   - source_type 只能是 'attachment'：invoice.source_type 有 CHECK 约束
 *     ('attachment','upload','manual','yishui')，不加迁移就不动核心表；
 *     来源细分写在 relation.matched_by / relation_source 里，不影响统计。
 *   - collection_status='not_collected'、deduction_status='pending'：
 *     票只是「OA 里登记过」，还没进易税采集流程。status.js#collectionState
 *     会把这种票判成「待采集易税」，随后 collect_auto 的候选 SQL
 *     （JOIN oa_invoice_relation + collection_status<>'collected'）会自动接住。
 *   - invoice_type：OA 只给「全电发票」这种泛称，分不清专票/普票，一律留空；
 *     下一轮易税同步（syncDaily.upsertInvoices）按易税真实 inv_type 回写纠正。
 *     只有 OA 明确写「全电发票（专用）」时才先落 31。
 *   - seller_name / seller_tax_no 留空：OA 明细不含销方，等易税同步补。
 *   - yishui_id 不写：OA 的 ysFdId 是 OA 自己发票库的主键，不是易税发票 ID，混用会造脏。
 *
 * 幂等：票按 invoice_no 去重；relation 有 UNIQUE(oa_id, invoice_id)，已存在则跳过。
 */

const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');

const VERSION = 'oa-reimb-inv-v2';
const DEFAULT_LIMIT = 20;

/** OA 票种文字 → deduction.json 的票种代码（只映射明确写了专票的；泛称「全电发票/电子发票」留空交给易税回写） */
const TYPE_MAP = { '全电发票（专用）': '31', '全电发票(专用)': '31' };

const toCents = v => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[,¥\s元]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};
const num = v => Number(String(v == null ? '' : v).replace(/[,¥\s]/g, '') || 0);

/**
 * 候选：
 *   a) 报销类 + 在范围内 + 还没有任何发票关联（原口径：建票 + 挂关系）
 *   b) 2026-12-15 新增：已有发票关联但 cost_item 为空的（易税 auto_docno 先挂上了票，
 *      relation 里没带费用明细 → 零星科目全部落兜底「其他」）→ 抓 OA 明细回填 cost_item
 */
function candidates(db, limit) {
  return db.prepare(`SELECT d.id, d.fd_id, d.doc_no, d.project, d.amount_cents
      FROM oa_document d
     WHERE d.business_scope='in_scope'
       AND d.process_type='report'
       AND IFNULL(d.fd_id,'')<>''
       AND (
         NOT EXISTS (SELECT 1 FROM oa_invoice_relation r WHERE r.oa_id = d.id)
         OR EXISTS (SELECT 1 FROM oa_invoice_relation r WHERE r.oa_id = d.id AND IFNULL(TRIM(r.cost_item),'')='')
       )
     ORDER BY d.id DESC
     LIMIT ?`).all(Math.max(1, Number(limit) || DEFAULT_LIMIT));
}

/**
 * 建票 + 挂关联（在调用方事务内执行）
 * @returns {{created:number, linked:number, skipped:number, items:Array}}
 */
function applyItems(db, docs, items) {
  const ts = now();
  let created = 0, linked = 0, skipped = 0, costFilled = 0;
  const detail = [];
  const createdNos = [];   // 本次新建的票号：销方信息要由 daily 回读易税发票库补齐
  const findByNo = db.prepare('SELECT id FROM invoice WHERE invoice_no=? ORDER BY id LIMIT 1');
  const ins = db.prepare(`INSERT INTO invoice
    (invoice_code,invoice_no,invoice_date,seller_name,seller_tax_no,buyer_name,buyer_tax_no,
     invoice_type,amount_cents,tax_cents,total_cents,deductible_cents,source_type,
     collection_status,deduction_status,yishui_id,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES (NULL,?,?,NULL,NULL,NULL,NULL,?,?,?,?,NULL,'attachment','not_collected','pending',NULL,?,?,?,?)`);
  // 2026-12-15：insert 带上费用明细（accountDetailCostId）；已存在的关系只在 cost_item 为空时回填
  const link = db.prepare(`INSERT OR IGNORE INTO oa_invoice_relation
    (oa_id, invoice_id, relation_source, confidence, matched_by, rule_version, confirmed, created_at, updated_at, cost_item)
    VALUES (?,?,?,?,?,?,0,?,?,?)`);
  const fillCost = db.prepare(`UPDATE oa_invoice_relation SET cost_item=?, updated_at=?
    WHERE oa_id=? AND invoice_id=? AND IFNULL(TRIM(cost_item),'')=''`);

  for (const doc of docs) {
    const hit = items[doc.fd_id];
    if (!hit) { skipped++; detail.push({ oaId: doc.id, docNo: doc.doc_no, result: 'no-detail' }); continue; }
    const rows = Array.isArray(hit.invoices) ? hit.invoices : [];
    if (!rows.length) { skipped++; detail.push({ oaId: doc.id, docNo: doc.doc_no, result: 'no-invoice-row' }); continue; }
    let docCreated = 0, docLinked = 0, docCostFilled = 0;
    for (const r of rows) {
      const invNo = String(r.invoiceNumber || '').trim();
      if (!invNo) { skipped++; detail.push({ oaId: doc.id, docNo: doc.doc_no, result: 'empty-inv-no' }); continue; }
      const costItem = String(r.accountDetailCostId == null ? '' : r.accountDetailCostId).trim() || null;
      const total = toCents(r.amountTax) != null ? toCents(r.amountTax) : toCents(r.fdRealAmount);
      const noTax = toCents(r.totalAmount);
      const tax = toCents(r.totalTax);
      const typeCode = TYPE_MAP[String(r.invoiceType || '').trim()] || null;
      let ex = findByNo.get(invNo);
      let invId;
      if (ex) {
        invId = ex.id;
      } else {
        const res = ins.run(invNo, r.billingDate || null, typeCode, noTax, tax, total, ts, ts, ts, ts);
        invId = Number(res.lastInsertRowid);
        createdNos.push(invNo);
        created++; docCreated++;
      }
      const rel = link.run(doc.id, invId, 'auto_reimb_detail', 100,
        `oa_reimb_inv:${String(r.invoiceType || '').slice(0, 20)}`, VERSION, ts, ts, costItem);
      if (rel.changes > 0) { linked++; docLinked++; }
      else if (costItem) {
        const u = fillCost.run(costItem, ts, doc.id, invId);
        if (u.changes > 0) { costFilled++; docCostFilled++; }
      }
    }
    detail.push({ oaId: doc.id, docNo: doc.doc_no, result: docLinked ? 'linked' : (docCostFilled ? 'cost-filled' : 'already'),
      invoices: rows.length, created: docCreated, costFilled: docCostFilled });
  }
  return { created, linked, skipped, costFilled, detail, createdNos };
}

/**
 * 主入口（同步执行，供 syncDaily.runOa 在 upsert 之后直接调用）
 * @param {{limit?:number, docIds?:number[]}} opt
 */
function syncFromOa(opt = {}) {
  const c = cfg();
  const t0 = Date.now();
  const limit = Math.max(1, Math.min(100, Number(opt.limit) || DEFAULT_LIMIT));

  // 1. 选候选（只读）
  let cands = [];
  const dbR = dbm.open(c);
  try {
    cands = candidates(dbR, limit);
    if (Array.isArray(opt.docIds) && opt.docIds.length) {
      const keep = new Set(opt.docIds.map(Number));
      cands = cands.filter(x => keep.has(x.id));
    }
  } finally { try { dbR.close(); } catch (e) { /* ignore */ } }

  // 2026-12-09：剔除冷却期内的「确认无票」单（材料申请单这类表单没有发票块，抓多少次都是 0）。
  // 显式传 docIds 时不过滤——调用方点名要就照抓。缓存故障不影响同步，降级为全量抓。
  let cacheSkip = 0;
  if (!(Array.isArray(opt.docIds) && opt.docIds.length)) {
    try {
      const f = require('./reimb_skip_cache').filterCandidates(c.root, cands);
      cacheSkip = f.skipped;
      cands = f.keep;
    } catch (e) { /* 缓存不可用 → 全量抓 */ }
  }

  if (!cands.length) return { candidates: 0, fetched: 0, created: 0, linked: 0, skipped: 0, skippedByCache: cacheSkip, ms: Date.now() - t0, note: cacheSkip ? `候选中 ${cacheSkip} 单确认无票仍在冷却期，本轮跳过` : '没有待补发票明细的报销单' };

  // 2. 抓详情页（子进程，复用已验证解析；超时与其它 OA 补抓同量级）
  const tool = path.join(c.root, 'backend', 'fetchers', 'v1', 'oa_reimb_inv_fetch.js');
  if (!fs.existsSync(tool)) throw err('PARSE_FAILED', `报销发票明细抓取脚本缺失：${tool}`);
  const outFile = path.join(c.root, 'data', 'oa_reimb_inv.json');
  const r = spawnSync(process.execPath, [tool, `--fd=${cands.map(x => x.fd_id).join(',')}`, `--out=${outFile}`], {
    cwd: c.root, encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.status !== 0) {
    throw err('OA_REIMB_FETCH_FAILED', `报销发票明细抓取失败（退出码 ${r.status}）：${out.slice(-400)}`);
  }
  let payload = null;
  try { payload = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch (e) { /* 下面统一报 */ }
  if (!payload || !payload.items) throw err('PARSE_FAILED', `报销发票明细输出结构异常：${outFile}`);

  // 3. 建票 + 挂关联（独立事务）
  const applied = withWriteTx(db => {
    const a = applyItems(db, cands, payload.items);
    logOperation(db, {
      operationType: 'reimb_inv_sync', objectType: 'oa_document', objectId: String(cands.length),
      after: { version: VERSION, candidates: cands.length, fetched: payload.docs || 0, invoices: payload.count || 0,
        created: a.created, linked: a.linked, skipped: a.skipped, items: a.detail.slice(0, 20) },
      operator: 'sync',
    });
    return a;
  });

  // 2026-12-09：把「确认无票」的单记进冷却缓存，下次同步不再重抓（冷却期默认 7 天）
  try {
    const noInv = (applied.detail || []).filter(x => x.result === 'no-invoice-row').map(x => x.docNo);
    if (noInv.length) require('./reimb_skip_cache').rememberNoInvoice(c.root, noInv);
  } catch (e) { /* 缓存写失败不影响同步 */ }

  return {
    candidates: cands.length, fetched: payload.docs || 0, invoiceRows: payload.count || 0,
    created: applied.created, linked: applied.linked, skipped: applied.skipped, costFilled: applied.costFilled || 0,
    skippedByCache: cacheSkip,
    createdNos: applied.createdNos || [],
    errors: (payload.errors || []).slice(0, 5), items: applied.detail.slice(0, 20),
    ms: Date.now() - t0, version: VERSION,
  };
}

module.exports = { syncFromOa, _internals: { candidates, applyItems, TYPE_MAP, VERSION } };
