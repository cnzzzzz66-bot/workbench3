'use strict';
/**
 * 3.0 原生：抓流程单据（kmReviewMain）的表单表格行，用于取「按项目拆分」的金额（只读）
 *
 * 原实现：legacy/v2_workbench2/tools/oa_doc_rows.js（2026-12-17 Phase 3 原生化）
 * 输出：app/data/oa/oa_doc_rows/<docNo>.json { docNo, subject, tables: 主表 }
 *
 * 用法：node backend/fetchers/oa/doc_rows.js <docNo...> [--json] [--out-dir=…] [--done=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const { getOaCookie, oaGet } = require('./client');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_DONE = path.join(OA_DATA, 'oa_done.json');
const DEFAULT_DIR = path.join(OA_DATA, 'oa_doc_rows');

const clean = (s) => String(s == null ? '' : s)
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/Com_IncludeFile\([^)]*\)/g, ' ')
  .replace(/typeof RestXForm[^;]*;/g, ' ')
  .replace(/\s+/g, ' ').trim();

const num = (s) => {
  const t = String(s || '').replace(/[,，\s]/g, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** 详情页 HTML → 表格数组（每个表格是「非空行数组」，行是单元格文本数组） */
function parseTables(html) {
  const out = [];
  const tre = /<table[\s\S]*?<\/table>/gi;
  let m;
  while ((m = tre.exec(String(html || '')))) {
    const rows = [];
    const rre = /<tr[\s\S]*?<\/tr>/gi;
    let r;
    while ((r = rre.exec(m[0]))) {
      const cells = [];
      const cre = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let c;
      while ((c = cre.exec(r[0]))) cells.push(clean(c[1]));
      if (cells.filter((x) => x).length) rows.push(cells);
    }
    if (rows.length > 1) out.push(rows);
  }
  return out;
}

/** 主表 = 含「费用合计」的那张；否则取行数 >5 中行数最多的那张 */
function pickMainTable(tables) {
  return tables.find((t) => t.some((r) => r.join('').includes('费用合计')))
    || tables.filter((t) => t.length > 5).sort((a, b) => b.length - a.length)[0]
    || [];
}

/** 抽出「序号 | 名称 | 金额...」的数据行（--json 输出 / 日志用） */
function buildDataRows(main) {
  return main.map((cells) => {
    const name = (num(cells[0]) !== null ? cells[1] : cells[0]) || '';
    const vals = (num(cells[0]) !== null ? cells.slice(2) : cells.slice(1)).map(num).filter((x) => x !== null);
    return { name, amounts: vals, total: vals.length ? vals.reduce((a, b) => a + b, 0) : null, raw: cells };
  }).filter((r) => r.name && r.amounts.length >= 3);
}

/**
 * 抓取并落盘指定单号的表格行
 * @param {{docNos:string[], done?:string, doneData?:object, outDir?:string, cookie?:string, get?:Function, log?:Function}} opt
 */
async function fetchDocRows(opt = {}) {
  const log = opt.log || (() => {});
  const docNos = opt.docNos || [];
  if (!docNos.length) return [];
  const done = opt.doneData || JSON.parse(fs.readFileSync(opt.done || DEFAULT_DONE, 'utf-8'));
  const outDir = opt.outDir || DEFAULT_DIR;
  const getImpl = opt.get || oaGet;
  const cookie = opt.cookie || await getOaCookie();
  fs.mkdirSync(outDir, { recursive: true });
  const result = [];
  for (const no of docNos) {
    const row = (done.rows || []).find((r) => r.docNo === no);
    if (!row) { log(`${no} ⚠️ 已办列表里没有这个单号`); continue; }
    const html = (await getImpl(`/km/review/km_review_main/kmReviewMain.do?method=view&fdId=${row.fdId}`, cookie)).body;
    const tables = parseTables(html);
    const main = pickMainTable(tables);
    const dataRows = buildDataRows(main);
    const rec = JSON.stringify({ docNo: no, fdId: row.fdId || '', subject: row.title, tables: main }, null, 1);
    // 2027-01-02：OA 存在同单号复用的两张单（SBFL202612001 同时是 12 月机关与 11 月行政管理部），
    // 只按 docNo 存会互相覆盖 → 有 fdId 时额外落一份 `<fdId>.json`，聚合层优先读它；
    // `<docNo>.json` 仍保留（build_candidates 等老消费者按单号读），传 writeDocNoFile:false 可跳过。
    if (row.fdId) store.atomicWrite(path.join(outDir, `${row.fdId}.json`), rec);
    if (opt.writeDocNoFile !== false) store.atomicWrite(path.join(outDir, `${no}.json`), rec);
    result.push({ docNo: no, subject: row.title, fdId: row.fdId, createTime: row.createTime, rows: dataRows });
    log(`===== ${no} ${String(row.title).slice(0, 60)}`);
    for (const r of dataRows) log(`  ${String(r.name).slice(0, 40).padEnd(42)} 合计 ${r.total == null ? '-' : r.total.toFixed(2)}`);
  }
  return result;
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return {
    quiet: args.includes('--json'),
    docNos: args.filter((a) => !a.startsWith('--')),
    outDir: val('out-dir'), done: val('done'),
  };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.docNos.length) { console.log('用法: node backend/fetchers/oa/doc_rows.js <docNo...> [--json]'); process.exit(0); }
  fetchDocRows({ ...a, log: a.quiet ? () => {} : (m) => console.log(m) })
    .then((result) => { if (a.quiet) console.log(JSON.stringify(result)); })
    .catch((e) => { console.error('❌', e.message); process.exit(1); });
}

module.exports = { clean, num, parseTables, pickMainTable, buildDataRows, fetchDocRows, parseArgs, DEFAULT_DIR, DEFAULT_DONE };
