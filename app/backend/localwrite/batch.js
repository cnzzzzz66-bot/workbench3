'use strict';
/**
 * 批次生成（本地写）：POST /api/transfer/batch、POST /api/reserve/batch
 *
 * 2026-12-03 第 5 批接线修复。原状态有两个问题：
 *   ① 前端把这两条放在 GATEWAY_KEYS 里 → 经 /api/v3/gateway/submit 提交，而网关 MAP 的
 *      `transfer.batch` 生成的是 `oa:transfer.stage` 报文（往 OA 草稿箱写），与 2.1 语义相反：
 *      2.1 的「生成批次」只写本地 transfer_batch + CSV，**不碰 OA**（写 OA 是下一步
 *      `transfer.run` 即「执行写入 OA」）。用户以为在建批次，实际往 OA 落了草稿。
 *   ② 网关不写本地批次表 → 生成后「批次」页签里看不到任何新批次，等于白点。
 * 本模块按 2.1 语义实现：只写 3.0 自己的 transfer_batch/reserve_batch（v3_ 视图即指向这两张表）
 * 与本地文件（CSV/rows.json），不连 OA；真正暂存 OA 仍是 batch/:id/run（走 P5 网关）。
 *
 * 等价移植来源：legacy/v2_workbench2/backend/services/transferService.js#createBatch、
 * reserveService.js#createBatch。改动只有"落库用独立写连接"（2.1 走 shim db.run，3.0 只读运行时
 * 一律拒绝）与"产物目录"（2.1 在 workbench2/data，3.0 在 app/data）。校验规则、排序、CSV 列、
 * 确认文本口径一律照抄，不增不减——这些是用户逐条定过的。
 *
 * 护栏（与 2.1 一致，未放宽）：
 *   - 默认干跑：不带 apply 只返回预览（含 CSV 全文），不写文件、不写库
 *   - apply 必须逐字输入确认文本 = 该批次金额合计
 *   - 转账项目白名单：只发 books.json inScope 的账簿 label（电力板块同名项目必须拦住）
 *   - 备用金补足按账簿走：一个批次只能同一项目
 */
const fs = require('node:fs');
const path = require('node:path');
const { withWriteTx, now, logOperation, err } = require('./_core');

const APP_ROOT = path.resolve(__dirname, '..', '..');      // app/
const T_BATCH_DIR = path.join(APP_ROOT, 'data', 'transfer_batch');
const R_BATCH_DIR = path.join(APP_ROOT, 'data', 'reserve_batch');

const yuan = c => (Number(c || 0) / 100).toFixed(2);
/** 确认文本归一化（2027-01-02）：千位逗号/空格/¥ 可忽略、末尾 0 可省略；非法返回 null */
const normMoney = (s) => {
  const t = String(s == null ? '' : s).replace(/[,\s，¥￥]/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t).toFixed(2);
};

/** 只读查询层（候选来自 2.1 快照 JSON，经 legacy 服务读取；本模块不改它们） */
function Q() { return require('../app/queries'); }

/** 可发起的转账目标 = books.json 里 inScope 的账簿 label（+ 历史简写「枫林」） */
function issueableLabels() {
  const c = require('./_core').cfg();
  const s = new Set(['枫林']);
  for (const b of ((c.books && c.books.books) || [])) if (b.inScope && b.label) s.add(String(b.label).trim());
  return s;
}

/** 发起日期校验：空 → null（用今天）；非法直接报错，避免日期悄悄变成今天 */
function validDate(d) {
  const s = String(d || '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw err('BAD_REQUEST', `发起日期格式应为 YYYY-MM-DD：${s}`);
  return s;
}

function csvEscape(s) { return /[",\n]/.test(s) ? '"' + String(s).replace(/"/g, '""') + '"' : String(s); }

/** CSV（<本地路径> 的输入格式），列顺序是脚本约定，不能改 */
function buildTransferCsv(items, issueDate) {
  const head = '项目,金额,摘要,款项类别,月份,日期';
  const today = validDate(issueDate) || new Date().toLocaleDateString('sv-SE');
  const lines = items.map(it => [
    String(it.projectLabel || '').replace('枫林43MW', '枫林'),
    (it.amountCents / 100).toFixed(2),
    csvEscape(it.summary || ''),
    it.kind === '社保费' ? '社保费' : (it.kind || '其他'),
    it.month,
    today,
  ].join(','));
  return '\ufeff' + head + '\n' + lines.join('\n') + '\n';
}

/** 时间戳（用于产物文件名）：ID0073 */
function stamp() { return now().replace(/[-: ]/g, '').slice(0, 14); }

/* ───────────────────────── 转账批次 ───────────────────────── */

function transferBatch({ body }) {
  const b = body || {};
  const apply = b.apply === true;
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean);
  if (!ids.length) throw err('BAD_REQUEST', '未勾选任何候选');
  const issueDate = validDate(b.date);

  const c = Q().transferCandidates() || {};
  const list = Array.isArray(c.items) ? c.items : [];
  const idSet = new Set(ids);
  const picked = list.filter(x => idSet.has(String(x.id)));
  if (picked.length !== ids.length) throw err('BAD_REQUEST', '有候选不存在或已过期，请刷新后重选');

  const issued = picked.filter(x => x.status === 'issued');
  if (issued.length) throw err('ALREADY_ISSUED', `勾选中含已发起的：${issued.map(x => `${x.projectLabel} ${x.summary}`).join('、')}`);
  const badMonth = picked.filter(x => !/^\d{1,2}$/.test(String(x.month)));
  if (badMonth.length) throw err('BAD_MONTH', `月份必须是 1-12 数字：${badMonth.map(x => x.projectLabel).join('、')}`);
  // 电力板块同名项目硬拦截：宁可发起不了，也不能把钱打到错的项目
  const allow = issueableLabels();
  const notIssue = picked.filter(x => !allow.has(String(x.projectLabel || '').replace('枫林43MW', '枫林').trim()));
  if (notIssue.length) {
    throw err('NOT_ISSUEABLE', `以下候选不是示例建工转账目标（电力板块项目，请另行处理）：${notIssue.map(x => `${x.projectLabel} ${x.summary} ${yuan(x.amountCents)}`).join('、')}`);
  }

  const totalCents = picked.reduce((s, x) => s + Number(x.amountCents || 0), 0);
  const csv = buildTransferCsv(picked, issueDate);

  if (!apply) {
    return {
      apply: false, itemCount: picked.length, totalCents, totalText: yuan(totalCents), csv,
      items: picked.map(x => ({ id: x.id, project: x.projectLabel, month: x.month, summary: x.summary, amount: yuan(x.amountCents) })),
      hint: '预览：以上为将要写入批次的内容（未写文件、未写库）。确认合计金额无误后再提交，提交时需逐字输入合计金额。',
    };
  }
  if (normMoney(b.confirm) !== yuan(totalCents)) {
    throw err('CONFIRM_MISMATCH', `确认文本不符：请输入本批次金额合计 ${yuan(totalCents)}`);
  }

  fs.mkdirSync(T_BATCH_DIR, { recursive: true });
  const csvPath = path.join(T_BATCH_DIR, `batch_${stamp()}.csv`);
  fs.writeFileSync(csvPath, csv, 'utf8');

  const batchId = withWriteTx((db) => {
    const info = db.prepare(`INSERT INTO transfer_batch(status,csv_path,total_cents,item_count,confirm_text,started_at,issue_date)
      VALUES('pending',?,?,?,?,?,?)`).run(csvPath, totalCents, picked.length, String(b.confirm).trim(), now(), issueDate);
    const id = Number(info.lastInsertRowid);
    const ins = db.prepare(`INSERT INTO transfer_batch_item(batch_id,candidate_id,project,project_label,period,month,summary,kind,amount_cents,detail_json,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`);
    for (const x of picked) {
      // detail 快照：候选 JSON 每月重跑会覆盖，必须存进批次，否则生成凭证时取不到工资代扣/社保分项
      ins.run(id, String(x.id), x.project == null ? null : String(x.project), x.projectLabel == null ? null : String(x.projectLabel),
        x.period == null ? null : String(x.period), String(x.month), x.summary == null ? null : String(x.summary),
        x.kind == null ? null : String(x.kind), Number(x.amountCents || 0), x.detail ? JSON.stringify(x.detail) : null);
    }
    logOperation(db, {
      operationType: 'transfer.batch.create', objectType: 'transfer_batch', objectId: id,
      after: { batchId: id, itemCount: picked.length, totalCents, csvPath, candidateIds: ids },
    });
    return id;
  });

  return { apply: true, batchId, itemCount: picked.length, totalCents, totalText: yuan(totalCents), csvPath,
    hint: `已生成转账批次 ${batchId}（${picked.length} 条，合计 ${yuan(totalCents)}）。下一步在「批次」页签点「执行写入 OA」才会暂存到 OA 草稿箱。` };
}

/* ──────────────────────── 备用金补足批次 ──────────────────────── */

function reserveBatch({ body }) {
  const b = body || {};
  const apply = b.apply === true;
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean);
  if (!ids.length) throw err('BAD_REQUEST', '未勾选任何凭证');

  const c = Q().reserveCandidates({}) || {};
  const list = Array.isArray(c.items) ? c.items : [];
  const idSet = new Set(ids);

  const nolink = list.filter(x => idSet.has(String(x.id)) && x.status === 'nolink');
  if (nolink.length) throw err('BAD_REQUEST', `有 ${nolink.length} 张凭证还没关联 OA 单据（${nolink.map(x => `${x.period} 记-${x.voucherNo}`).join('、')}），先挂上单据`);
  const picked = list.filter(x => idSet.has(String(x.id)) && x.status === 'pending');
  if (!picked.length) throw err('BAD_REQUEST', '勾选的凭证没有可发起单据（可能已忽略/已发起），请刷新后重选');
  if (picked.length !== ids.length) throw err('BAD_REQUEST', '有凭证已失效（状态变了），请刷新后重选');
  const noDoc = picked.filter(x => !x.docCount);
  if (noDoc.length) throw err('BAD_REQUEST', `有 ${noDoc.length} 张凭证还没关联单据（${noDoc.map(x => `${x.period} 记-${x.voucherNo}`).join('、')}），先挂上单据`);
  // 补足表按账簿走：一个批次只能是同一项目
  const bookSet = new Set(picked.map(x => x.book));
  if (bookSet.size > 1) throw err('BAD_REQUEST', `勾选的凭证跨了 ${bookSet.size} 个账簿（${[...bookSet].map(k => x_label(k)).join('、')}），备用金补足表按项目分开做，请只选同一项目`);

  const docs = [];
  for (const v of picked) for (const d of (v.docs || [])) docs.push({ voucherId: v.id, book: v.book, bookLabel: v.bookLabel, ...d });
  // 明细按业务日期升序（同日期按付款日期、单号），不按付款时间也不按凭证顺序
  const cmp = (a, b2) => String(a.date || '').localeCompare(String(b2.date || ''))
    || String(a.payDate || '').localeCompare(String(b2.payDate || ''))
    || String(a.docNo || '').localeCompare(String(b2.docNo || ''));
  docs.sort(cmp);
  const totalCents = docs.reduce((s, x) => s + Number(x.amountCents || 0), 0);
  const payDates = docs.map(d => d.payDate).filter(Boolean).sort();
  const meta = {
    book: picked[0].book, bookLabel: picked[0].bookLabel,
    periodFrom: b.periodFrom || payDates[0] || '',
    periodTo: b.periodTo || payDates[payDates.length - 1] || '',
    total: yuan(totalCents),
  };

  if (!apply) {
    return {
      apply: false, docCount: docs.length, totalCents, totalText: yuan(totalCents), meta,
      items: docs.map(d => ({ docNo: d.docNo, date: d.date, person: d.person, kind: d.kind, amount: yuan(d.amountCents), summary: d.summary })),
      hint: '预览：以上为将要写入补足表的内容（未写文件、未写库）。提交时需逐字输入合计金额。',
    };
  }
  if (normMoney(b.confirm) !== yuan(totalCents)) {
    throw err('CONFIRM_MISMATCH', `确认文本不符：请输入本批合计 ${yuan(totalCents)}`);
  }

  fs.mkdirSync(R_BATCH_DIR, { recursive: true });
  const rowsPath = path.join(R_BATCH_DIR, `batch_${stamp()}.json`);
  fs.writeFileSync(rowsPath, JSON.stringify({ meta, docs: docs.map(d => ({
    voucherId: d.voucherId, docNo: d.docNo, fdId: d.fdId, title: d.title,
    date: d.date, person: d.person, payDate: d.payDate, amountCents: d.amountCents,
    kind: d.kind, summary: d.summary,
  })) }, null, 1), 'utf8');

  const batchId = withWriteTx((db) => {
    const info = db.prepare(`INSERT INTO reserve_batch(status,rows_path,total_cents,item_count,confirm_text,started_at)
      VALUES('pending',?,?,?,?,?)`).run(rowsPath, totalCents, docs.length, String(b.confirm).trim(), now());
    const id = Number(info.lastInsertRowid);
    const ins = db.prepare(`INSERT INTO reserve_batch_item(batch_id,voucher_id,doc_no,fd_id,kind,person,business_date,pay_date,summary,amount_cents,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending')`);
    for (const d of docs) {
      ins.run(id, d.voucherId == null ? null : String(d.voucherId), d.docNo == null ? null : String(d.docNo), d.fdId == null ? null : String(d.fdId),
        d.kind == null ? null : String(d.kind), d.person == null ? null : String(d.person),
        d.date == null ? null : String(d.date), d.payDate == null ? null : String(d.payDate),
        d.summary == null ? null : String(d.summary), Number(d.amountCents || 0));
    }
    logOperation(db, {
      operationType: 'reserve.batch.create', objectType: 'reserve_batch', objectId: id,
      after: { batchId: id, docCount: docs.length, totalCents, rowsPath, book: meta.book, voucherIds: ids },
    });
    return id;
  });

  return { apply: true, batchId, docCount: docs.length, totalCents, totalText: yuan(totalCents), rowsPath, meta,
    hint: `已生成补足批次 ${batchId}（${docs.length} 行，合计 ${yuan(totalCents)}）。下一步在「批次」页签点「执行写入 OA」才会填 OA 补足表（只填不提交）。` };
}

/** 账簿 key → label（错误提示用；取不到就回 key） */
function x_label(k) {
  try {
    const c = require('./_core').cfg();
    const b = ((c.books && c.books.books) || []).find(x => x.key === k);
    return (b && b.label) || k;
  } catch (e) { return k; }
}

module.exports = { transferBatch, reserveBatch };
