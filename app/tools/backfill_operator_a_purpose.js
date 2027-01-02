'use strict';
/**
 * 经办人甲零星报销单「事由」补抓（2026-12-31）
 *
 * 原因：老模板把「事由」渲染成只读表格文本（td.td_normal_title + 相邻 td），不是 input/[flagid]，
 *   原 OA 表单抓取只读 [flagid] 节点，导致 LFRLXFYBXD(ACF)202611003 / 202611004 两张单缺「事由」。
 * 做法：按 fdId 打开 OA 详情页（新标签页只读，不改 OA），读 事由 标签右邻 td 文本 →
 *   写 oa_document_field（已存在则跳过）+ 回填 data/oa/oa_form.json 快照 + operation_log 审计。
 * 用法：node tools/backfill_operator_a_purpose.js [--apply]
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { load } = require('../backend/app/config');
const dbm = require('../backend/repo/db');
const { withWriteTx, now, logOperation } = require('../backend/localwrite/_core');

const APP = path.resolve(__dirname, '..');
const cdpp = () => require('../backend/fetchers/oa/client');

function cdpJsonReq(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 9222, path: p, method }, (r) => {
      let d = ''; r.on('data', (c) => { d += c; }); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchPurpose(fdId) {
  const t = await cdpJsonReq('PUT', '/json/new?about:blank').catch(() => cdpJsonReq('GET', '/json/new?about:blank'));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP ws 失败')); });
  let seq = 0; const pend = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  const send = (method, params) => new Promise((r) => { const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result && r.result.result ? r.result.result.value : null;
  };
  try {
    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: 'http://www.oa.example.com/km/review/km_review_main/kmReviewMain.do?method=view&fdId=' + fdId });
    await sleep(7000);
    const v = await ev(`(function(){
      var tds = Array.prototype.slice.call(document.querySelectorAll('td.td_normal_title'));
      for (var i = 0; i < tds.length; i++) {
        if ((tds[i].innerText || '').trim() === '事由') {
          var n = tds[i].nextElementSibling;
          return n ? (n.innerText || '').trim() : '';
        }
      }
      return '';
    })()`);
    return v || '';
  } finally {
    try { ws.close(); } catch (e) { /* ignore */ }
    await cdpJsonReq('GET', '/json/close/' + t.id).catch(() => null);
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const cfg = load();
  const R = cfg.rules.oaOperatorA;
  const re = new RegExp(R.docNo.pattern);
  const scope = cfg.rules.status.inScopeCode;
  const db = dbm.open(cfg, { write: false });
  let docs;
  try {
    docs = db.prepare(`SELECT d.id, d.doc_no, d.fd_id FROM oa_document d
      WHERE d.process_type = ? AND d.business_scope = ? AND IFNULL(d.fd_id,'') <> ''
        AND NOT EXISTS (SELECT 1 FROM oa_document_field f WHERE f.oa_id = d.id AND f.field_name = ?)
      ORDER BY d.id DESC`).all(R.processType, scope, R.purposeField);
  } finally { db.close(); }
  const targets = docs.filter((d) => re.test(String(d.doc_no || '')));
  console.log('待补抓事由的单据：', targets.length);
  if (!targets.length) return;
  const snapFile = path.join(cfg.root, 'data', 'oa', 'oa_form.json');
  let snap = { forms: {} };
  try { snap = JSON.parse(fs.readFileSync(snapFile, 'utf8')); } catch (e) { /* ignore */ }
  const results = [];
  for (const d of targets) {
    let v = '';
    try { v = await fetchPurpose(d.fd_id); } catch (e) { console.log('  ✗', d.doc_no, e.message); continue; }
    console.log('  ', d.doc_no, '←', v || '(空)');
    if (!v) continue;
    results.push({ ...d, purpose: v });
    if (!apply) continue;
    if (!snap.forms) snap.forms = {};
    if (!snap.forms[d.fd_id]) snap.forms[d.fd_id] = { docNo: d.doc_no, fields: {} };
    if (!snap.forms[d.fd_id].fields) snap.forms[d.fd_id].fields = {};
    if (!snap.forms[d.fd_id].fields[R.purposeField]) snap.forms[d.fd_id].fields[R.purposeField] = v;
  }
  if (!apply || !results.length) { console.log('预演完成（加 --apply 才落库/回填快照）'); return; }
  withWriteTx((dbw) => {
    const ts = now();
    for (const r of results) {
      const ex = dbw.prepare('SELECT id FROM oa_document_field WHERE oa_id = ? AND field_name = ? LIMIT 1').get(r.id, R.purposeField);
      if (ex) continue;
      dbw.prepare(`INSERT INTO oa_document_field (oa_id, field_name, field_value, fetched_at, field_key, is_manual, source)
        VALUES (?,?,?,?,NULL,0,'oa_operator_a_backfill')`).run(r.id, R.purposeField, r.purpose, ts);
      logOperation(dbw, { operationType: 'backfill_operator_a_purpose', objectType: 'oa_document', objectId: String(r.id), before: null, after: { docNo: r.doc_no, field: R.purposeField, value: r.purpose }, operator: 'tool' });
    }
  });
  try {
    fs.writeFileSync(snapFile, JSON.stringify(snap, null, 1), 'utf8');
  } catch (e) { console.log('快照回填失败（不影响库表）：', e.message); }
  console.log('已补抓并回填：', results.length, '张');
}

main().catch((e) => { console.error('ERR:', e && e.message); process.exit(1); });
