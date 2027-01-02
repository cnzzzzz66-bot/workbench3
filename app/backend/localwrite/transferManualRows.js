'use strict';
/**
 * 工资社保单据 · 手动明细行（2027-01-02 用户反馈：刷新网页后手动添加的明细行消失了）
 *
 * 存储：app/data/oa/transfer_manual_rows.json = { [docKey]: [{boardKey,boardLabel,name,amountCents,summary,monthHint}] }
 * 聚合层 transferDocs.js 读同一文件，把手动行追加到对应单据 rows 末尾（manual:true，rowIndex=数组下标），
 * 所以主视图展示、勾选、发起批次、生成凭证、taken 锁定、刷新恢复全链路一致。
 * 保存接口按单据整表替换（前端每次增删改提交该单据全部手动行，顺序即顺序）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { err } = require('./_core');

const APP = path.resolve(__dirname, '..', '..');
const FILE = process.env.WB_TRANSFER_MANUAL_ROWS || path.join(APP, 'data', 'oa', 'transfer_manual_rows.json');

function readAll() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (e) { return {}; }
}

function boardsOf() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(APP, 'config', 'rules', 'transfer-boards.json'), 'utf8'));
    return Array.isArray(cfg.boards) ? cfg.boards : [];
  } catch (e) { return []; }
}

/** POST /api/transfer/docs/manual-rows  body: { docKey, rows:[{boardKey,name,amountCents,summary,monthHint}] } */
function save({ body = {} } = {}) {
  const b = body || {};
  const docKey = String(b.docKey || '').trim();
  if (!docKey) throw err('BAD_INPUT', '缺 docKey');
  const rowsIn = Array.isArray(b.rows) ? b.rows : [];
  if (rowsIn.length > 50) throw err('BAD_INPUT', '手动明细行最多 50 行');
  const boards = boardsOf();
  const clean = rowsIn.map((r, i) => {
    const boardKey = String((r && r.boardKey) || '').trim();
    if (boardKey && !boards.some((x) => x.key === boardKey)) throw err('BAD_INPUT', `第 ${i + 1} 行项目未知：${boardKey}`);
    const amountCents = Math.round(Number(r && r.amountCents) || 0);
    if (!Number.isFinite(amountCents) || amountCents < 0) throw err('BAD_INPUT', `第 ${i + 1} 行金额不能为负`);
    const boardLabel = (boards.find((x) => x.key === boardKey) || {}).label || '';
    const mh = String((r && r.monthHint) || '');
    return {
      boardKey, boardLabel,
      name: String((r && r.name) || '').slice(0, 100),
      amountCents,
      summary: String((r && r.summary) || '').slice(0, 200),
      monthHint: /^([1-9]|1[0-2])$/.test(mh) ? mh : '',
    };
  });
  const all = readAll();
  if (clean.length) all[docKey] = clean; else delete all[docKey];
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
  return { ok: true, docKey, count: clean.length, rows: clean };
}

module.exports = { save, readAll, FILE };
