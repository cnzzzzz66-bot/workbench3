'use strict';
/**
 * 单据化凭证生成（P10 §2.4 延续，2026-12-06）
 *
 * 背景：现有 /api/transfer/voucher（localwrite/transfer_voucher.js）认的是旧候选/批次体系的
 * itemIds/candidateIds/batchId，和单据化聚合层（docKey+rowIndex）不是一套标识，不能直接复用
 * 入口；但真正算分录的核心算法（classify 匹配模板、buildLines 拆分录）是纯函数，和 ID 体系
 * 无关，这里复用同一套算法，只重新写了"组装 item → 落 voucher_draft"这一层。
 *
 * 职责边界：
 *   - 不碰 P3 只读移植层的候选/批次表（transfer_batch_item 等）。
 *   - 和 transfer_voucher.js 共用同一张业务表 voucher_draft（草稿号规则 nextDraftNo 完全照搬，
 *     保证两套入口生成的草稿号不冲突、格式一致）。
 *   - 新增 v3_transfer_doc_voucher 做 (docKey,rowIndex) → draft 的索引，用于查重和前端展示。
 *   - 默认 dry-run，apply===true 才真正落库。
 */
const { withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const { load } = require('../app/config');

let _svc = null;
function svc() { return _svc || (_svc = require('../app/queries/services/transferVoucherService')); }
let _cfgMod = null;
function cfgMod() { return _cfgMod || (_cfgMod = require('../app/queries/support/config')); }

function bookAbbr(book) { return cfgMod().bookAbbr(book) || String(book || '').toUpperCase(); }

/** 草稿号：DR-<账本缩写>-<YYYYMM>-<3位序号>，与 transfer_voucher.js#nextDraftNo 逐字一致
 *  （两套入口共用同一张 voucher_draft 表，草稿号必须同一套规则，否则会撞号或跳号）。 */
function nextDraftNo(db, book, period) {
  const prefix = `DR-${bookAbbr(book)}-${String(period || '').replace('-', '')}`;
  const row = db.prepare('SELECT draft_no FROM voucher_draft WHERE draft_no LIKE ? ORDER BY draft_no DESC LIMIT 1').get(`${prefix}-%`);
  const seq = row ? Number(String(row.draft_no).split('-').pop()) + 1 : 1;
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}

function insertDraft(db, d, draftNo) {
  const ts = now();
  const res = db.prepare(`INSERT INTO voucher_draft
    (draft_no,book,fiscal_year,period,voucher_date,source_type,oa_id,oa_ids,status,template_version,template_json,
     summary,attachment,meta_json,
     total_debit_cents,total_credit_cents,lines_json,validation_json,confirmed_by,confirmed_at,
     ncc_pk_voucher,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    draftNo, d.book, d.fiscalYear, d.period, d.voucherDate || null, d.sourceType, d.oaId || null,
    d.oaIds ? JSON.stringify(d.oaIds) : null, d.status || 'draft', d.templateVersion || null,
    d.templateSnapshot ? JSON.stringify(d.templateSnapshot) : null,
    d.summary || null, d.attachment == null ? null : Number(d.attachment),
    d.meta ? JSON.stringify(d.meta) : null,
    d.totalDebitCents || 0, d.totalCreditCents || 0, JSON.stringify(d.lines || []),
    null, null, null, null, ts, ts,
  );
  return Number(res.lastInsertRowid);
}

/** 读 (docKey,rowIndex) → 已生成凭证的映射，查重用（只读独立连接，和 withTransferReserveDb 同一模式） */
function existingVouchers(db) {
  const rows = db.prepare('SELECT doc_key, row_index, draft_id, draft_no FROM v3_transfer_doc_voucher').all();
  const m = new Map();
  for (const r of rows) m.set(`${r.doc_key}#${r.row_index}`, r);
  return m;
}

/** 单条计划（纯计算，不落库）：复用 classify/buildLines，不走 transferVoucherService.plan 的
 *  itemIds 读库入口——那套入口认旧表，这里的 item 来自单据化聚合层传入的行信息。 */
function planOne(row, existing) {
  const key = `${row.docKey}#${row.rowIndex}`;
  const exist = existing.get(key);
  const blockers = [];
  const warnings = [];
  const book = row.boardKey ? cfgMod().bookOfProject(row.boardKey) : null;
  if (!book) blockers.push({ code: 'project_unknown', message: `板块「${row.boardLabel || row.boardKey}」没有对应账本` });
  const bi = book ? (cfgMod().bookOf(book) || null) : null;
  if (book && (!bi || !bi.inScope)) blockers.push({ code: 'book_out_of_scope', message: `「${(bi && bi.label) || row.boardLabel}」账本未纳入本期范围，不生成凭证` });
  if (exist) blockers.push({ code: 'draft_exists', message: `已生成草稿 ${exist.draft_no}，请直接打开` });

  const item = { summary: row.summary || row.name, kind: row.kind || null, amount_cents: Number(row.amountCents || 0) };
  const tpl = svc().classify(item);
  if (!tpl) blockers.push({ code: 'template_unmatched', message: `款项类别/摘要未命中模板（社保、工资、荷和工资、车辆燃油、高速费、携程差旅）：${item.summary || ''}` });
  if (!item.amount_cents) blockers.push({ code: 'amount_missing', message: '该行没有金额' });

  const today = new Date().toLocaleDateString('sv-SE');
  const period = today.slice(0, 7);
  let lines = [];
  if (tpl && item.amount_cents && book) {
    const r = svc().buildLines(tpl, item.amount_cents, item, row.detail || null, book);
    lines = r.lines;
    warnings.push(...r.warnings);
    if (r.blockers) blockers.push(...r.blockers);
  }

  return {
    docKey: row.docKey, rowIndex: row.rowIndex, boardKey: row.boardKey, boardLabel: row.boardLabel,
    book, bookLabel: (bi && bi.label) || null,
    summary: item.summary, kind: item.kind,
    templateKey: tpl ? tpl.key : null, templateLabel: tpl ? tpl.label : null,
    amountCents: item.amount_cents, amountText: (item.amount_cents / 100).toFixed(2),
    voucherDate: today, period,
    existingDraft: exist ? { id: exist.draft_id, draftNo: exist.draft_no } : null,
    lines, warnings, blockers,
    ready: blockers.length === 0,
  };
}

/** 2027-01-02：合并生成凭证——把所选的同项目多行合并成 1 张凭证草稿（多行分录汇总）。
 *  限制：至少 2 行、同一项目（同一账簿）；任一行有阻断（已生成过/模板未命中/缺明细等）整张阻断。 */
function mergePlans(rows, plans) {
  const blockers = [];
  const warnings = [];
  const boards = [...new Set(rows.map(r => r.boardKey || ''))];
  const labels = [...new Set(rows.map(r => r.boardLabel || r.boardKey || ''))];
  if (rows.length < 2) blockers.push({ code: 'merge_min_rows', message: '合并生成凭证至少需要 2 行' });
  if (boards.length > 1) blockers.push({ code: 'merge_multi_project', message: `合并生成凭证要求同一个项目，当前包含：${labels.join('、')}` });
  const summaries = [];
  plans.forEach((p, i) => {
    if (p.summary && !summaries.includes(p.summary)) summaries.push(p.summary);
    for (const bl of (p.blockers || [])) blockers.push({ code: bl.code, message: `${rows[i].boardLabel || ''}·${rows[i].summary || ''}：${bl.message}` });
    for (const w of (p.warnings || [])) if (!warnings.some(x => x.message === w.message)) warnings.push(w);
  });
  // 同一账簿才合并分录：按（方向 + 科目 + 辅助 + 现金流项目）汇总金额，借贷各自合计后校验平衡
  const lines = [];
  if (boards.length <= 1) {
    const idx = new Map();
    for (const p of plans) {
      for (const l of (p.lines || [])) {
        const key = [l.side, l.subjectCode, JSON.stringify(l.aux || null), l.cf || ''].join('|');
        const hit = idx.get(key);
        if (hit) {
          hit.amountCents += Number(l.amountCents || 0);
          if (l.cf) hit.cfAmountCents = Number(hit.cfAmountCents || 0) + Number(l.cfAmountCents || 0);
        } else {
          const copy = { ...l };
          if (l.aux) copy.aux = { ...l.aux };
          if (l.cf) copy.cfAmountCents = Number(l.cfAmountCents || 0);
          idx.set(key, copy);
          lines.push(copy);
        }
      }
    }
  }
  const summary = summaries.join('；') || '合并凭证';
  for (const l of lines) l.summary = summary;
  const total = rows.reduce((s, r) => s + Number(r.amountCents || 0), 0);
  const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
  const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
  if (lines.length && debit !== credit) {
    blockers.push({ code: 'merged_unbalanced', message: `合并分录借贷不平（借 ${(debit / 100).toFixed(2)} / 贷 ${(credit / 100).toFixed(2)}），不生成` });
  }
  const first = plans[0];
  const today = new Date().toLocaleDateString('sv-SE');
  const period = today.slice(0, 7);
  return {
    merge: true,
    mergedFrom: rows.map(r => ({ docKey: r.docKey, rowIndex: r.rowIndex })),
    docKey: first.docKey, rowIndex: first.rowIndex, boardKey: first.boardKey, boardLabel: first.boardLabel,
    book: first.book, bookLabel: first.bookLabel, summary, kind: '合并',
    templateKey: 'merged', templateLabel: `合并凭证（${rows.length} 行）`,
    amountCents: total, amountText: (total / 100).toFixed(2), voucherDate: today, period,
    existingDraft: null,
    lines, warnings, blockers,
    ready: blockers.length === 0,
  };
}

/**
 * POST /api/transfer/docs/voucher
 * body: { apply, merge?, items: [{docKey,rowIndex,boardKey,boardLabel,summary,kind,amountCents,detail}] }
 *   merge=true 时把 items 合并成 1 张凭证草稿（同一项目、至少 2 行），否则每行各生成 1 张。
 */
function generate({ body } = {}) {
  const b = body || {};
  const rows = Array.isArray(b.items) ? b.items : [];
  if (!rows.length) throw err('PARAM_INVALID', '缺少 items（待生成凭证的行清单）');

  const roDb = dbm.open(load(), { write: false });
  let existing;
  try { existing = existingVouchers(roDb); } finally { try { roDb.close(); } catch (e) { /* ignore */ } }

  const plans = rows.map(r => planOne(r, existing));
  const briefLines = p => p.lines.map(l => ({ side: l.side, subjectCode: l.subjectCode, subjectName: l.subjectName, amountCents: l.amountCents }));
  if (b.apply !== true) {
    if (b.merge === true) {
      const merged = mergePlans(rows, plans);
      return { apply: false, merge: true, plans: [{ ...merged, lines: briefLines(merged) }], hint: '预览：不写库。确认无误后再生成。' };
    }
    return { apply: false, plans: plans.map(p => ({ ...p, lines: briefLines(p) })), hint: '预览：不写库。确认无误后再生成。' };
  }

  const operator = b.operator || 'web';
  const created = [];
  const at = now();

  if (b.merge === true) {
    const merged = mergePlans(rows, plans);
    if (!merged.ready) {
      return { apply: true, merge: true, created: [], blocked: merged.blockers, count: 0, hint: '没有可生成的合并凭证（被阻断，见明细）' };
    }
    withWriteTx((db) => {
      const lines = (merged.lines || []).map((l, i) => ({ ...l, no: i + 1 }));
      const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      if (debit !== credit) throw err('DRAFT_INVALID', `${merged.boardLabel || merged.book} ${merged.summary}：借贷不平（借 ${debit} / 贷 ${credit}），不落库`);
      const draftNo = nextDraftNo(db, merged.book, merged.period);
      const sources = rows.map(r => ({ docKey: r.docKey, rowIndex: r.rowIndex, boardKey: r.boardKey, boardLabel: r.boardLabel, amountCents: Number(r.amountCents || 0) }));
      const id = insertDraft(db, {
        draftNo, book: merged.book, fiscalYear: Number(String(merged.period).slice(0, 4)), period: merged.period,
        voucherDate: merged.voucherDate, sourceType: 'transfer',
        status: 'draft', templateVersion: null,
        templateSnapshot: { file: 'config/rules/transfer-voucher.json', template: 'transfer', variant: 'merged', label: merged.templateLabel },
        summary: merged.summary, attachment: 1,
        totalDebitCents: debit, totalCreditCents: credit, lines,
        meta: {
          transferDoc: { merged: true, docKey: merged.docKey, rowIndex: merged.rowIndex, boardKey: merged.boardKey, boardLabel: merged.boardLabel, sources },
          ruleVersion: null, generatedAt: at, operator,
          warnings: (merged.warnings || []).map(w => w.message),
        },
      }, draftNo);
      const ins = db.prepare(`INSERT OR REPLACE INTO v3_transfer_doc_voucher
        (doc_key,row_index,draft_id,draft_no,board_key,amount_cents,generated_at,operator)
        VALUES (?,?,?,?,?,?,?,?)`);
      for (const r of rows) ins.run(r.docKey, r.rowIndex, id, draftNo, r.boardKey, Number(r.amountCents) || 0, at, operator);
      created.push({ docKey: merged.docKey, rowIndex: merged.rowIndex, draftId: id, draftNo, summary: merged.summary, book: merged.book, period: merged.period, amountText: merged.amountText, lineCount: lines.length, merged: true, sourceCount: rows.length });
      logOperation(db, {
        operationType: 'transfer_doc_voucher_generate', objectType: 'voucher_draft',
        objectId: String(id),
        before: null, after: { count: 1, merged: true, draftNos: [draftNo], sourceCount: rows.length, sources, at },
      });
    });
    return { apply: true, merge: true, created, blocked: [], count: 1, draftNos: [created[0].draftNo],
      hint: `已生成 1 张合并凭证草稿（合并 ${rows.length} 行）。下一步在凭证页核对后写入 NCC。` };
  }

  const todo = plans.filter(p => p.ready);
  const blocked = plans.filter(p => !p.ready).map(p => ({ docKey: p.docKey, rowIndex: p.rowIndex, summary: p.summary, blockers: p.blockers }));
  if (!todo.length) return { apply: true, created: [], blocked, count: 0, hint: '没有可生成的凭证（全部被阻断，见明细）' };

  withWriteTx((db) => {
    for (const p of todo) {
      const lines = (p.lines || []).map((l, i) => ({ ...l, no: i + 1 }));
      const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + Number(l.amountCents || 0), 0);
      if (debit !== credit) throw err('DRAFT_INVALID', `${p.boardLabel || p.book} ${p.summary}：借贷不平（借 ${debit} / 贷 ${credit}），不落库`);
      const draftNo = nextDraftNo(db, p.book, p.period);
      const id = insertDraft(db, {
        draftNo, book: p.book, fiscalYear: Number(String(p.period).slice(0, 4)), period: p.period,
        voucherDate: p.voucherDate, sourceType: 'transfer',
        status: 'draft', templateVersion: null,
        templateSnapshot: { file: 'config/rules/transfer-voucher.json', template: 'transfer', variant: p.templateKey, label: p.templateLabel },
        summary: p.summary, attachment: 1,
        totalDebitCents: debit, totalCreditCents: credit, lines,
        meta: {
          transferDoc: { docKey: p.docKey, rowIndex: p.rowIndex, boardKey: p.boardKey, boardLabel: p.boardLabel },
          ruleVersion: null, generatedAt: at, operator,
          warnings: (p.warnings || []).map(w => w.message),
        },
      }, draftNo);
      db.prepare(`INSERT OR REPLACE INTO v3_transfer_doc_voucher
        (doc_key,row_index,draft_id,draft_no,board_key,amount_cents,generated_at,operator)
        VALUES (?,?,?,?,?,?,?,?)`).run(p.docKey, p.rowIndex, id, draftNo, p.boardKey, p.amountCents, at, operator);
      created.push({ docKey: p.docKey, rowIndex: p.rowIndex, draftId: id, draftNo, summary: p.summary, book: p.book, period: p.period, amountText: p.amountText, lineCount: lines.length });
    }
    logOperation(db, {
      operationType: 'transfer_doc_voucher_generate', objectType: 'voucher_draft',
      objectId: created.map(x => x.draftId).join(','),
      before: null, after: { count: created.length, draftNos: created.map(x => x.draftNo), blocked: blocked.length, at },
    });
  });

  return { apply: true, created, blocked, count: created.length, draftNos: created.map(x => x.draftNo),
    hint: `已生成 ${created.length} 张凭证草稿${blocked.length ? `，${blocked.length} 条阻断（见明细）` : ''}。下一步在凭证页核对后写入 NCC。` };
}

module.exports = { generate, existingVouchers };
