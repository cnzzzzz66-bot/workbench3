'use strict';
/**
 * 内部资金转账（OA 转账通知单）拆行源明细解析（2026-12-18 新建）
 *
 * 背景：F-242/D5 要求社保/工资类转账必须按源明细拆行，不按历史比例分摊。
 * 3.0 的 renderTransfer 只认 doc.splitLines，但 loadDoc 此前从未装配 → 所有含
 * 「工资/社保」的 OA 转账通知单都报 transfer_split_required（569/587/595/696）。
 *
 * 源明细本来就在本地 OA 缓存里（只读，不联网）：
 *   - 社保：data/oa/oa_doc_rows/SBFL*.json（社保分流情况表）→ 养老/医疗/失业/工伤/生育/公积金/大病
 *   - 工资：data/oa/oa_payroll/*.json（工资结算汇总单 OCR）→ 应发/实发/代扣养老/医疗/失业/公积金/个税
 * 匹配口径：项目（账簿 projectKeys）+ 款项内容里的月份 + 转账金额，三者同时命中且唯一才采用；
 * 命中多份且明细不同 → 视为歧义不拆（宁可阻断，不拿错的明细生成凭证）。
 */
const path = require('node:path');
const fs = require('../support/fs');
const { OA_DATA, CONFIG } = require('../support/paths');
const cfgMod = require('../support/config');
const cand = require('../../../domain/transferCandidates');

let _tpl = null;
function tpl() {
  if (_tpl !== null) return _tpl;
  try { _tpl = JSON.parse(fs.readFileSync(path.join(CONFIG, 'rules', 'transfer-voucher.json'), 'utf8')); }
  catch (e) { _tpl = { kinds: [] }; }
  return _tpl;
}

const centsOf = v => (v == null || v === '' ? 0 : Math.round(Number(v) * 100));

function bookProjectKeys(book) {
  const keys = new Set([String(book || '')]);
  try {
    const b = (cfgMod.load().books.books || []).find(x => x.key === book);
    for (const k of (b && b.projectKeys) || []) keys.add(String(k));
    // 2026-12-18：工资单上的单位名常是简称（如「示例枫林项目部」不含「43MW」），
    // 把账簿 label 去掉数字/字母后的中文核心（枫林43MW → 枫林）也作为别名
    const core = String((b && b.label) || '').replace(/[0-9A-Za-z\s]+/g, '');
    if (core.length >= 2) keys.add(core);
  } catch (e) { /* 配置读不到就只按账簿 key 匹配 */ }
  return keys;
}

function projectMatches(book, rowName) {
  const name = String(rowName || '');
  const keys = bookProjectKeys(book);
  const p = cand.projectOf(name);
  if (p && (keys.has(p.key) || keys.has(String(book || '')))) return true;
  if (!name) return false;
  for (const k of keys) if (k && k.length >= 2 && name.includes(k)) return true;
  return false;
}

/** 从「款项内容」取月份；年份取单据业务日期，跨年（内容月份 > 业务月份+1）回退一年 */
function periodOf(content, businessDate) {
  const m = String(content || '').match(/(\d{1,2})\s*月/);
  if (!m) return null;
  const month = Number(m[1]);
  if (!(month >= 1 && month <= 12)) return null;
  let year = Number(String(businessDate || '').slice(0, 4));
  if (!Number.isInteger(year) || year < 2000) year = new Date().getFullYear();
  const bm = Number(String(businessDate || '').slice(5, 7));
  if (bm && month > bm + 1) year -= 1;
  return { year, month, period: `${year}-${String(month).padStart(2, '0')}` };
}

/** 读所有社保分流表（按文件缓存结构解析，取「分流所属年月份」或文件名 SBFLYYYYMM） */
function sbflRows() {
  const dir = path.join(OA_DATA, 'oa_doc_rows');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^SBFL\d{6,}\.json$/i.test(f)); } catch (e) { return []; }
  const out = [];
  for (const fn of files) {
    let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, fn), 'utf8')); } catch (e) { continue; }
    let period = null;
    const mm = fn.match(/^SBFL(\d{4})(\d{2})/i);
    if (mm) period = `${mm[1]}-${mm[2]}`;
    const tables = Array.isArray(j && j.tables) ? j.tables : [];
    let rows;
    try { rows = cand.parseSbflRows(tables); } catch (e) { continue; }
    if (!rows.length) continue;
    for (const r of rows) {
      const totalCents = r.total == null ? null : centsOf(r.total);
      if (totalCents == null) continue;
      out.push({ docNo: j.docNo || fn.replace(/\.json$/i, ''), period, name: r.name, totalCents, detail: r.detail });
    }
  }
  return out;
}

function buildSocialSplit(doc, period) {
  const matches = sbflRows().filter(r => r.period === period && r.totalCents === doc.amountCents && projectMatches(doc.book, r.name));
  if (!matches.length) return null;
  const uniq = new Map();
  for (const m of matches) uniq.set(JSON.stringify(m.detail), m);
  if (uniq.size !== 1) return null;   // 同月同项目同金额多份且明细不同 → 歧义，不猜
  const d = [...uniq.values()][0].detail || {};
  const kind = (tpl().kinds || []).find(k => k.key === '社保');
  const split = (kind && kind.split) || [];
  if (split.length < 3) return null;
  const parts = [
    centsOf(d.pension),
    centsOf(d.medical),
    ['unemployment', 'injury', 'maternity', 'fund', 'serious'].reduce((s, k) => s + centsOf(d[k]), 0),
  ];
  const lines = [];
  split.slice(0, 3).forEach((sp, i) => {
    if (!parts[i]) return;
    lines.push({ side: 'debit', code: String(sp.code), name: sp.name || '', amountCents: parts[i] });
  });
  return lines.length ? lines : null;
}

/** 与 transferVoucherService#evalSrc 同口径：detail 单位元 → 分 */
function evalSrc(src, d) {
  const num = (k) => {
    const v = d[k];
    if (v == null || v === '') return 0;
    const n = Number(String(v).replace(/[^\d.\-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  };
  let total = 0;
  for (const raw of String(src || '').split('+')) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith('-')) total -= num(t.slice(1));
    else if (t.includes('-')) {
      const [a, b] = t.split('-');
      total += num(a) - num(b);
    } else total += num(t);
  }
  return Math.round(total * 100);
}

function payrollRows() {
  const dir = path.join(OA_DATA, 'oa_payroll');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /\.json$/i.test(f)); } catch (e) { return []; }
  const out = [];
  for (const fn of files) {
    const mm = fn.match(/^(\d{1,2})月份/);
    if (!mm) continue;
    let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, fn), 'utf8')); } catch (e) { continue; }
    const isLabor = /示例劳务/.test(fn);
    for (const r of (j && j.rows) || []) {
      const unit = String(r.unit || '').trim();
      if (!unit || /^(金额|序号|岗位工资|人数合计|结算员|合计)$/.test(unit)) continue;
      if (r.net == null || r.net === '') continue;
      const base = centsOf(r.net);
      const tax = centsOf(r.tax);
      const chargeCents = isLabor ? Math.round(Number(r.net) * 1.0404 * 100) + tax : base;
      out.push({
        file: fn, month: Number(mm[1]), isLabor, unit, chargeCents,
        detail: {
          gross: r.gross, net: r.net, tax: r.tax, bt: r.bt, tx: r.tx, life: r.life,
          pension: r.pension, medical: r.medical, unemployment: r.unemp, fund: r.fund,
        },
      });
    }
  }
  return out;
}

function buildSalarySplit(doc, period) {
  const rows = payrollRows().filter(r => r.month === period.month && r.chargeCents === doc.amountCents && projectMatches(doc.book, r.unit));
  if (!rows.length) return null;
  const uniq = new Map();
  for (const r of rows) uniq.set(JSON.stringify(r.detail), r);
  if (uniq.size !== 1) return null;
  const detail = [...uniq.values()][0].detail || {};
  const kind = (tpl().kinds || []).find(k => k.mode === 'salary');
  const sal = kind && kind.salary;
  if (!sal) return null;
  const lines = [];
  for (const s of sal.debit || []) {
    const amt = evalSrc(s.src, detail);
    if (s.skipZero && amt === 0) continue;
    lines.push({ side: 'debit', code: String(s.code), name: s.name || '', amountCents: amt });
  }
  for (const s of sal.credit || []) {
    if (String(s.code) === '100501') continue;   // 银行实付行由 renderTransfer 统一追加
    const amt = evalSrc(s.src, detail);
    if (s.skipZero && amt === 0) continue;
    lines.push({ side: 'credit', code: String(s.code), name: s.name || '', amountCents: amt });
  }
  return lines.length ? lines : null;
}

/**
 * 为 OA 转账通知单解析拆行源明细。
 * @param {{book:string, businessDate:string, transferContent:string, amountCents:number}} doc
 * @returns {Array|null} splitLines（side/code/name/amountCents），解析不到返回 null
 */
function resolveTransferSplit(doc) {
  const content = String((doc && doc.transferContent) || '');
  if (!content) return null;
  const period = periodOf(content, doc && doc.businessDate);
  if (!period) return null;
  if (/社保/.test(content)) return buildSocialSplit(doc, period.period);
  if (/工资/.test(content)) return buildSalarySplit(doc, period);
  return null;
}

module.exports = { resolveTransferSplit, periodOf, projectMatches, sbflRows, payrollRows, evalSrc };
