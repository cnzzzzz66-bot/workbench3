'use strict';
/**
 * oa_operator_a_fill.js — 经办人甲「开票申请表（经办人甲）」OA 填表脚本（填表 + 回读校验 + 签章 + 暂存草稿箱）
 *
 * 调用方：backend/localwrite/oa_operator_a.js#apply 生成输入 JSON 后 spawn：
 *   node tools/oa_operator_a_fill.js <输入 JSON> [--dry]
 * 输入 JSON：{ id, templateId, addUrl, signFdAttId, resultFile, docNoPattern, fields:{...}, rows:[...], meta:{...} }
 * 输出：写 resultFile（{ id, status:'saved'|'failed', fdId, docNo, error, verify, ... }），stdout 打日志。
 *   --dry：只填表 + 回读校验，不点暂存、不写 resultFile（人工核对用）。
 *
 * 链路（沿用 tools/oa_loan_fill.js 的 CDP 方案 + oa-operator_a-invoice 技能实测五坑）：
 *   9222 新开标签页 → 打开 OA 新增页 → 等表单渲染
 *   → 申请开票类型（点自定义下拉 fs-option）→ 部门（label.xform_address 内 hidden id/name + mf_value + li.mf_item 文本）
 *   → 五项金额写 0.00 → DocList_AddRow(表名) 补足明细行
 *   → 明细字段必须用 SetXFormFieldValueById(TBL.i.fid, v)（直接改 DOM value 校验读不到）
 *   → XFom_RestValidationElements + XForm_CalculationDoExecutorAll 触发主表汇总
 *   → 校验器 #3（Com_Parameter.event["submit"][3]）返回 true 才继续
 *   → 签章（fileIds 为空先注兜底签章附件；被签章弹窗拦下时走 iframe 签章流程）
 *   → 暂存（_saveDoc；失败退路 CDP 真实鼠标点击「暂存」按钮）→ 轮询 URL fdId 与编号 → 写结果 JSON → 关标签页
 *
 * 铁律：只点「暂存」进 OA 草稿箱，绝不点提交/发送。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const CDP_PORT = Number(process.env.WB_OA_CDP_PORT || 9222);
const WAIT_PAGE_MS = 45000;
const WAIT_SAVE_MS = 20000;
const SAVE_ATTEMPTS = 2;
const SIGN_PW = process.env.WB_OA_SIGN_PW || '123456';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (v) => JSON.stringify(v == null ? '' : String(v));
function ts() { const d = new Date(); return d.toTimeString().slice(0, 8); }
function log(...a) { console.log(`[${ts()}]`, ...a); }

function httpJson(method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: CDP_PORT, path: p, method }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error(`CDP ${method} ${p} 返回非 JSON：${d.slice(0, 80)}`)); } });
    });
    req.on('error', (e) => reject(new Error(`连不上 Chrome 调试端口 ${CDP_PORT}：${e.message}`)));
    req.setTimeout(15000, () => req.destroy(new Error('CDP 请求超时')));
    req.end();
  });
}

async function openTab(url) {
  let t = null;
  try { t = await httpJson('PUT', '/json/new?about:blank'); }
  catch (e1) {
    try { t = await httpJson('GET', '/json/new?about:blank'); } catch (e2) { throw new Error(`无法新开标签页：${e2.message}`); }
  }
  if (!t || !t.webSocketDebuggerUrl) throw new Error('新开标签页失败：未返回 webSocketDebuggerUrl');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WebSocket 连接失败')); });
  let seq = 0; const pend = new Map(); const dialogs = [];
  ws.onmessage = (evm) => {
    let m; try { m = JSON.parse(evm.data); } catch (e) { return; }
    if (m.id && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error).slice(0, 200))) : p.res(m.result);
    }
    if (m.method === 'Page.javascriptDialogOpening') {
      dialogs.push({ type: m.params.type, msg: (m.params.message || '').slice(0, 160) });
      try { ws.send(JSON.stringify({ id: 99900 + dialogs.length, method: 'Page.handleJavaScriptDialog', params: { accept: true } })); } catch (e) { /* ignore */ }
    }
  };
  const send = (method, params) => new Promise((res, rej) => {
    const id = ++seq; pend.set(id, { res, rej });
    try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { pend.delete(id); rej(e); }
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, timeout: 60000 });
    if (r && r.exceptionDetails) return { __exc: JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails).slice(0, 300) };
    try { return JSON.parse(r.result.value); } catch (e) { return { __raw: String(r.result && r.result.value).slice(0, 300) }; }
  };
  const close = () => {
    try { ws.close(); } catch (e) { /* ignore */ }
    return httpJson('GET', `/json/close/${t.id}`).catch(() => null);
  };
  const detach = () => { try { ws.close(); } catch (e) { /* ignore */ } };
  await send('Page.enable');
  await send('Runtime.enable');
  if (url) await send('Page.navigate', { url });
  return { id: t.id, send, ev, dialogs, close, detach };
}

/** 填表表达式：按 payload.fields / payload.rows 取值，全部字段 ID 来自 oa-operator_a.json */
function buildFillExpr(payload) {
  const F = payload.fields || {};
  const rows = payload.rows || [];
  return `(async function(){
  var out = { log: [] };
  var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
  var P = ${JSON.stringify(F)};
  var ROWS = ${JSON.stringify(rows)};
  var DETAIL = P.detail || {};
  var TBL = P.tableId || '';
  var TKEY = P.tableKey || TBL.replace(/^TABLE_DL_/, '');
  function byName(fid){ return document.querySelector("input[name='extendDataFormInfo.value(" + fid + ")']"); }
  function valOf(fid){ var e = byName(fid); return e ? String(e.value == null ? '' : e.value) : null; }

  // 1) 申请开票类型：自定义下拉，先展开再点选项
  var flag = document.querySelector("[flagid='" + P.invoiceType + "']");
  var wrap = flag ? flag.querySelector('.fs-label-wrap') : null;
  if (wrap) { try { wrap.click(); } catch (x) {} await sleep(180); }
  var sel = document.querySelector('div.fs-option[data-value=' + JSON.stringify(P.invoiceTypeText) + ']');
  if (!sel && flag) sel = flag.querySelector('.fs-option[data-value=' + JSON.stringify(P.invoiceTypeText) + ']');
  if (sel) { try { sel.click(); } catch (x) {} await sleep(180); }
  else out.log.push('miss:invoiceTypeOption');

  // 2) 部门名称（hidden .id/.name + macopolo 显示标签）
  var lbl = document.querySelector('label.xform_address');
  if (lbl) {
    var idi = lbl.querySelector("input[name='extendDataFormInfo.value(" + P.deptId + ")']");
    var nmi = lbl.querySelector("input[name='extendDataFormInfo.value(" + P.deptName + ")']");
    if (idi) idi.value = P.dept.id;
    if (nmi) nmi.value = P.dept.name;
    lbl.querySelectorAll('input.mf_value').forEach(function(e){ e.value = P.dept.id; e.disabled = false; });
    lbl.querySelectorAll('li.mf_item').forEach(function(li){
      Array.prototype.slice.call(li.childNodes).forEach(function(n){
        if (n.nodeType === 3 && n.textContent.trim()) n.textContent = P.dept.name;
      });
      li.setAttribute('aria-selected', 'true');
    });
  } else out.log.push('miss:deptLabel');

  // 3) 五项金额（本次预缴增值税 / 异地其他税费合计 / 本次分包扣除 / 累计已开票额 / 累计已开票税额）
  (P.zeroFields || []).forEach(function(fid){
    var e = byName(fid);
    if (e) e.value = P.zeroValue;
    else out.log.push('miss:' + fid);
  });

  // 4) 补足明细行（必须传表名）
  function rowCount(){
    var t = document.getElementById(TBL);
    if (!t) return 0;
    return Array.prototype.filter.call(t.rows, function(r){ return r.querySelector("input[name*='.fd_']"); }).length;
  }
  var guard = 0;
  while (rowCount() < ROWS.length && guard++ < 120) {
    try { DocList_AddRow(TBL); } catch (e) { out.log.push('addrow-err:' + (e && e.message)); break; }
  }
  out.rowsInDom = rowCount();
  if (out.rowsInDom < ROWS.length) out.log.push('rows-not-enough:' + out.rowsInDom + '/' + ROWS.length);

  // 5) 明细字段：必须 SetXFormFieldValueById 同步 XForm 数据模型
  var KEYS = Object.keys(DETAIL);
  var calls = 0;
  for (var i = 0; i < ROWS.length; i++) {
    for (var k = 0; k < KEYS.length; k++) {
      var key = KEYS[k];
      var fid = DETAIL[key];
      var v = ROWS[i][key] == null ? '' : String(ROWS[i][key]);
      SetXFormFieldValueById(TKEY + '.' + i + '.' + fid, v);
      calls++;
    }
  }
  out.calls = calls;

  // 6) 触发 XForm 重算（主表三项只读汇总刷新）
  try { XFom_RestValidationElements(); } catch (e) { out.log.push('reval-err'); }
  try { XForm_CalculationDoExecutorAll(); } catch (e) { out.log.push('calc-err'); }
  await sleep(400);
  out.totals = { withTax: valOf(P.totalWithTax), net: valOf(P.totalNet), tax: valOf(P.totalTax) };

  // 7) 表单校验器 #3 自检（返回 true 才可暂存）
  try { out.validate = String(Com_Parameter.event["submit"][3](document.kmReviewMainForm, "saveDraft", undefined, {})); }
  catch (e) { out.validate = "THROW:" + (e && e.message); }
  try { Com_Parameter.isSubmit = false; } catch (e) {}
  return JSON.stringify(out);
})()`;
}

/** 回读：主表三项 + 逐行明细（用于暂存前核对） */
function buildVerifyExpr(payload) {
  const F = payload.fields || {};
  const rows = payload.rows || [];
  return `(function(){
  var P = ${JSON.stringify(F)};
  var ROWS = ${JSON.stringify(rows)};
  var DETAIL = P.detail || {};
  var TBL = P.tableId || '';
  var TKEY = P.tableKey || TBL.replace(/^TABLE_DL_/, '');
  function byName(fid){ return document.querySelector("input[name='extendDataFormInfo.value(" + fid + ")']"); }
  function valOf(fid){ var e = byName(fid); return e ? String(e.value == null ? '' : e.value) : null; }
  var out = { totals: { withTax: valOf(P.totalWithTax), net: valOf(P.totalNet), tax: valOf(P.totalTax) }, rows: [], bad: [] };
  var KEYS = Object.keys(DETAIL);
  for (var i = 0; i < ROWS.length; i++) {
    var got = {};
    for (var k = 0; k < KEYS.length; k++) {
      var key = KEYS[k];
      var e = byName(TKEY + '.' + i + '.' + DETAIL[key]);
      got[key] = e ? String(e.value == null ? '' : e.value) : null;
      var want = ROWS[i][key] == null ? '' : String(ROWS[i][key]);
      if (got[key] !== want && out.bad.length < 12) out.bad.push('r' + (i + 1) + '.' + key + '=' + got[key] + '≠' + want);
    }
    out.rows.push(got);
  }
  return JSON.stringify(out);
})()`;
}

function near(a, b) {
  const x = Number(String(a == null ? '' : a).replace(/,/g, ''));
  const y = Number(String(b == null ? '' : b).replace(/,/g, ''));
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= 0.005;
}

/** 签章（iframe 内输入密码 → confirmSignature → save）；fileIds 注入兜底在 buildSaveExpr */
function buildSignExpr() {
  return `(async function(){
  var out = { needSign: null, signed: false };
  var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
  try { out.needSign = (typeof getIsNeedPrivateSign === 'function') ? getIsNeedPrivateSign() : false; } catch (e) { out.needSign = 'ERR'; }
  try { out.fileIdsBefore = (typeof fileIds === 'undefined') ? 'undef' : fileIds.length; } catch (e) { out.fileIdsBefore = 'ERR'; }
  if (!out.needSign) return JSON.stringify(out);
  try { if (typeof fileIds !== 'undefined' && fileIds && fileIds.length > 0) { out.signed = true; out.skip = 'already'; return JSON.stringify(out); } } catch (e) {}
  try {
    signature();
    await sleep(2500);
    var f = Array.prototype.find.call(document.querySelectorAll('iframe'), function(x){ return /showSig/i.test(x.getAttribute('src') || ''); });
    if (!f) { out.err = 'no sign iframe'; return JSON.stringify(out); }
    var w = f.contentWindow, d = w.document;
    d.querySelector('input[name=checkPassword]').value = ${esc(SIGN_PW)};
    w.confirmSignature();
    await sleep(2200);
    w.save();
    await sleep(2500);
  } catch (e) { out.err = String((e && e.message) || e).slice(0, 160); }
  try { out.fileIdsAfter = (typeof fileIds === 'undefined') ? 'undef' : fileIds.length; } catch (e) { out.fileIdsAfter = 'ERR'; }
  out.signed = !!(typeof fileIds !== 'undefined' && fileIds && fileIds.length > 0);
  return JSON.stringify(out);
})()`;
}

/** 暂存：_saveDoc（Com_Parameter 兜底）；签章 fileIds 为空时注入固定签章附件 */
function buildSaveExpr(signFdAttId) {
  return `(function(){
  var out = {};
  try {
    if (typeof fileIds !== "undefined" && fileIds.length === 0) {
      ${signFdAttId ? `fileIds.push({ fdAttId: ${esc(signFdAttId)} }); out.sign = "injected";` : ''}
    }
  } catch (e) { out.signErr = e.message; }
  if (!window.__geeo_patched) {
    try {
      var origGeeo = Com_GetEventObject;
      Com_GetEventObject = function(){ try { return origGeeo.apply(this, arguments); } catch (e) { return null; } };
      window.__geeo_patched = true;
    } catch (e) { out.geeo = e.message; }
  }
  try {
    Com_Parameter.preOldSubmit = { type: "click", currentTarget: { title: "暂存" }, srcElement: { innerText: "暂存", title: "暂存" } };
    Com_Parameter.isSubmit = false;
  } catch (e) { out.param = e.message; }
  if (typeof _saveDoc === "function") {
    try { new Function('_saveDoc()')(); out.how = "_saveDoc"; return JSON.stringify(out); }
    catch (e) { out.saveErr = e.message; }
  }
  var cands = document.querySelectorAll(".lui_toolbar_btn_c, .lui_toolbar_btn, a, div, span, button");
  for (var i = 0; i < cands.length; i++) {
    var el = cands[i];
    var t = (el.innerText || el.textContent || "").replace(/\\s/g, "");
    if (t === "暂存" && el.offsetHeight > 0) { el.click(); out.how = "btn"; return JSON.stringify(out); }
  }
  out.err = "no-save-btn";
  return JSON.stringify(out);
})()`;
}

const EV_DOC_SRC = `(function(){
  var out = { fdId: null, docNo: null, url: location.href.slice(0, 240), onAdd: /method=add/.test(location.href), onSave: /method=saveDraft/.test(location.href) };
  var m = location.href.match(/[?&]fdId=([0-9a-f]{32})/);
  if (m) out.fdId = m[1];
  if (!out.fdId && !out.onAdd && !out.onSave) {
    var f = document.querySelector("input[name='fdId']");
    if (f && /^[0-9a-f]{32}$/.test(f.value || "")) out.fdId = f.value;
  }
  var n = document.querySelector("input[name='fdNumber'], #fdNumber, [name='fdNumber']");
  if (n) { var nv = n.value != null ? n.value : n.innerText; if (nv && String(nv).trim()) out.docNo = String(nv).trim(); }
  var bt = (document.body && document.body.innerText) || '';
  var fail = "操作失败";
  out.notFound = document.title === '系统提示' && (bt.indexOf('不存在') >= 0 || bt.indexOf(fail) >= 0);
  if (out.onSave) {
    out.onSaveFail = bt.indexOf(fail) >= 0 || bt.indexOf('很抱歉') >= 0;
    out.snippet = bt.replace(/\\s+/g, ' ').slice(0, 160);
  }
  if (document.title) out.title = String(document.title).slice(0, 60);
  return out;
})()`;
function evDocExpr(docNoPattern) {
  const pat = String(docNoPattern || '');
  return `(function(){
    var o = ${EV_DOC_SRC};
    if (!o.docNo) {
      var t = (document.body && document.body.innerText) || '';
      try { var mm = t.match(new RegExp(${JSON.stringify(pat)})); if (mm) o.docNo = mm[0]; } catch (e) {}
    }
    return JSON.stringify(o);
  })()`;
}

/** 真实鼠标点击「暂存」工具栏按钮（_saveDoc 失败时的退路；el.click() 会卡死渲染进程） */
async function clickSaveButton(c) {
  const r = await c.ev(`(function(){
    var bs = Array.prototype.filter.call(document.querySelectorAll('div.lui_toolbar_btn'), function(b){ return (b.innerText || '').trim() === '暂存'; });
    if (!bs.length) return JSON.stringify({ err: 'NOBTN' });
    var r = bs[0].getBoundingClientRect();
    if (r.width < 5) return JSON.stringify({ err: 'INVISIBLE' });
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  })()`);
  if (!r || r.err) return r || { err: 'NO_RECT' };
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y, button: 'none' });
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  await sleep(90);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  return { clicked: true, x: r.x, y: r.y };
}

function writeResult(file, obj) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) { log('写结果文件失败：', e.message); }
}

async function waitPage(c, payload) {
  const F = payload.fields || {};
  const probe = `(function(){
    var P = ${JSON.stringify({ invoiceType: F.invoiceType, tableId: F.tableId, totalWithTax: F.totalWithTax })};
    var n = 0, miss = [];
    ['invoiceType', 'totalWithTax'].forEach(function(k){ var e = document.querySelector("input[name='extendDataFormInfo.value(" + P[k] + ")']"); var f = document.querySelector("[flagid='" + P[k] + "']"); if (e || f) n++; else miss.push(k); });
    var tbl = document.getElementById(P.tableId);
    if (tbl) n++; else miss.push('table');
    var lbl = document.querySelector('label.xform_address');
    if (lbl) n++; else miss.push('dept');
    return JSON.stringify({ ready: document.readyState, n: n, total: 4, miss: miss, url: location.href.slice(0, 160), title: document.title.slice(0, 60) });
  })()`;
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < WAIT_PAGE_MS) {
    await sleep(700);
    const r = await c.ev(probe);
    if (r && !r.__exc) {
      last = r;
      if (r.ready === 'complete' && r.n === r.total) return { ok: true, info: r };
    }
  }
  return { ok: false, info: last || {} };
}

async function saveAndWait(c, payload) {
  const out = { attempts: 0 };
  const saveExpr = buildSaveExpr(payload.signFdAttId || '');
  const evDoc = evDocExpr(payload.docNoPattern || '');

  // 0) 签章：开票申请表模板需要个人签章（getIsNeedPrivateSign=true）；fileIds 为空时先走 OA 签章流程
  const pre = await c.ev(`(function(){
    var need = false, n = -1;
    try { need = (typeof getIsNeedPrivateSign === 'function') ? !!getIsNeedPrivateSign() : false; } catch (e) {}
    try { n = (typeof fileIds !== 'undefined' && fileIds) ? fileIds.length : -1; } catch (e) {}
    return JSON.stringify({ need: need, files: n });
  })()`);
  out.preSign = pre;
  if (pre && pre.need && !(pre.files > 0)) {
    const sg = await c.ev(buildSignExpr());
    out.sign = sg;
    log('  签章流程：', JSON.stringify(sg));
    await sleep(600);
  }

  // 1) 首选：真实鼠标点击工具栏「暂存」（走 OA Com_Submit 完整链路，成功后落到编辑/查看页 method=edit&fdId=...）
  //    2026-12-31 实测：_saveDoc() 也能把草稿存进去，但随后 OA 会跳到 method=saveDraft 的「操作失败」提示页，
  //    容易误判成失败/重复触发；所以只在点不到按钮时才退到 _saveDoc，且绝不重复调用。
  const tryOnce = async (how) => {
    out.attempts += 1;
    const d0 = c.dialogs.length;
    if (how === 'click') {
      const click = await clickSaveButton(c);
      out.click = click;
      log('  真实鼠标点击暂存：', JSON.stringify(click));
      if (click && click.err) return { retryFallback: true };
    } else {
      const r = await c.ev(saveExpr);
      out.save = r;
      log('  退路 _saveDoc：', JSON.stringify(r));
    }
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < WAIT_SAVE_MS) {
      await sleep(900);
      let d = null;
      try { d = await c.ev(evDoc); } catch (e) { d = null; }
      if (!d || d.__exc) continue;
      last = d;
      out.doc = d;
      // 任何带 fdId 且不是新增页的地址（method=edit / method=view / method=saveDraft）都说明单已入库；
      // saveDraft 回执页即使写着「操作失败」，草稿其实已经保存（实测两次），这里按已保存处理并回读确认。
      if (d.fdId && !d.onAdd) {
        out.fdId = d.fdId;
        out.savedVia = how;
        if (d.onSave && d.onSaveFail) out.receiptNote = d.snippet || 'saveDraft 回执页提示操作失败（草稿已入库）';
        return { saved: true };
      }
      const nd = c.dialogs.slice(d0);
      if (nd.length && Date.now() - t0 > 2500) {
        const msgs = nd.map((x) => String(x.msg || '')).join('；');
        out.blocked = nd;
        log('  暂存被拦：', msgs);
        if (/签章/.test(msgs) && !out.sign) {
          const sg = await c.ev(buildSignExpr());
          out.sign = sg;
          log('  签章流程：', JSON.stringify(sg));
          return { retrySign: true };
        }
        return { blocked: true };
      }
    }
    out.lastDoc = last;
    return { timeout: true };
  };

  let r = await tryOnce('click');
  if (r.retrySign) r = await tryOnce('click');
  if (r.retryFallback) r = await tryOnce('saveDoc');
  if (!r.saved) out.failStage = Object.keys(r)[0];

  // 2) 已拿到 fdId 但页面停在 saveDraft 回执页/没读到编号：到查看页回读编号确认确实已保存
  if (r.saved && out.fdId && !(out.doc && out.doc.docNo)) {
    const viewUrl = String(payload.addUrl || '').replace(/method=add[^&]*&?/, 'method=view&') + (String(payload.addUrl || '').includes('fdTemplateId') ? '' : '');
    try {
      const base = String(payload.addUrl || '').split('?')[0];
      await c.send('Page.navigate', { url: base + '?method=view&fdId=' + out.fdId });
      await sleep(3500);
      let seen = null;
      for (let i = 0; i < 8; i++) {
        const d = await c.ev(evDoc);
        if (d && !d.__exc) {
          seen = d;
          if (d.notFound) {
            out.notFound = true;
            out.fdId = null;
            out.failReason = 'OA 查看页提示文档不存在（草稿未真正保存）';
            break;
          }
          if (d.docNo) { out.doc = Object.assign({}, out.doc || {}, d); break; }
        }
        await sleep(900);
      }
      if (out.fdId && seen && !seen.notFound) out.doc = Object.assign({}, out.doc || {}, seen);
    } catch (e) { log('  回读编号失败（不影响暂存结果）：', e.message); }
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const inFile = args.find((a) => !a.startsWith('--'));
  if (!inFile) throw new Error('用法：node tools/oa_operator_a_fill.js <输入 JSON> [--dry]');
  const payload = JSON.parse(fs.readFileSync(path.resolve(inFile), 'utf8'));
  const id = payload.id;
  const resultFile = dry ? null : payload.resultFile;
  log(`经办人甲开票申请填表开始：id=${id} 行数=${(payload.rows || []).length} 含税合计=${payload.fields && payload.fields.totals && payload.fields.totals.withTax}${dry ? ' [dry]' : ''}`);

  let c = null;
  const done = (obj) => { writeResult(resultFile, Object.assign({ id, at: new Date().toISOString() }, obj)); };
  try {
    const addUrl = payload.addUrl;
    if (!addUrl) throw new Error('输入缺少 addUrl');
    c = await openTab(null);
    log('已新开标签页并导航到 OA 新增页');
    await c.send('Page.navigate', { url: addUrl });

    const wp = await waitPage(c, payload);
    if (!wp.ok) throw new Error(`OA 新增页表单未加载出来（${JSON.stringify(wp.info)}）。请确认 Chrome 已登录 OA 且能打开开票申请表（经办人甲）新增页`);
    log(`表单已就绪（${wp.info.n}/${wp.info.total} 个控件）`);
    await sleep(600);

    const fill = await c.ev(buildFillExpr(payload));
    log('填表结果：', JSON.stringify(fill));
    if (fill && fill.__exc) throw new Error('填表脚本执行异常：' + fill.__exc);
    if (!fill || !fill.totals) throw new Error('填表脚本没有返回结果：' + JSON.stringify(fill || null).slice(0, 200));

    const verify = await c.ev(buildVerifyExpr(payload));
    const want = (payload.fields && payload.fields.totals) || {};
    const bad = [];
    if (verify && verify.__exc) bad.push('verify-exc:' + verify.__exc);
    else {
      if (!near(verify.totals.withTax, want.withTax)) bad.push(`主表申请开票金额(${verify.totals.withTax}≠${want.withTax})`);
      if (!near(verify.totals.net, want.net)) bad.push(`主表不含税金额(${verify.totals.net}≠${want.net})`);
      if (!near(verify.totals.tax, want.tax)) bad.push(`主表税额(${verify.totals.tax}≠${want.tax})`);
      for (const b of (verify.bad || [])) bad.push(b);
      if ((verify.rows || []).length !== (payload.rows || []).length) bad.push(`明细行数(${(verify.rows || []).length}≠${(payload.rows || []).length})`);
    }
    log('回读校验：', bad.length ? ('未通过 ' + bad.join('、')) : '通过');
    if (bad.length) {
      const msg = '填表校验未通过（未暂存）：' + bad.join('、');
      done({ status: 'failed', error: msg, verify, fill, dialogs: c.dialogs.slice(0) });
      log('✗ ' + msg);
      if (dry) await c.close().catch(() => null); else c.detach();
      process.exitCode = 1;
      return;
    }

    if (dry) {
      log('✓ [dry] 填表与回读校验通过，未点暂存、未写结果文件');
      await c.close().catch(() => null);
      return;
    }

    const sv = await saveAndWait(c, payload);
    const dialogs = c.dialogs.slice(0);
    if (sv.fdId) {
      const docNo = (sv.doc && sv.doc.docNo) || null;
      done({ status: 'saved', fdId: sv.fdId, docNo, verify, fill, dialogs, save: sv });
      log(`✓ 已暂存 OA 草稿：fdId=${sv.fdId} 编号=${docNo || '(未取到)'}`);
      await c.close().catch(() => null);
    } else {
      const blockMsgs = (sv.blocked || dialogs || []).map((d) => d.msg).filter(Boolean);
      const msg = (blockMsgs.length
        ? 'OA 弹窗拦下，未暂存：' + blockMsgs.join('；')
        : '点了暂存但没有拿到单据 fdId（页面仍停在新增页，未保存成功）')
        + '。已填内容仍留在打开的标签页里，可人工核对后处理';
      done({ status: 'failed', error: msg.slice(0, 400), verify, fill, dialogs, save: sv });
      log('✗ ' + msg);
      log('标签页保留供人工查看：' + ((sv.doc && sv.doc.url) || addUrl));
      c.detach();
      process.exitCode = 1;
    }
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('✗ 填表失败：' + msg);
    done({ status: 'failed', error: msg.slice(0, 400), dialogs: c ? c.dialogs.slice(0) : [] });
    if (c) { if (dry) await c.close().catch(() => null); else c.detach(); }
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('ERR:', (e && e.message) || e);
    process.exit(1);
  });
}

module.exports = { openTab, buildFillExpr, buildVerifyExpr, buildSignExpr, buildSaveExpr, clickSaveButton, evDocExpr };
