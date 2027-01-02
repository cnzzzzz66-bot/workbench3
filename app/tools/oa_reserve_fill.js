'use strict';
/**
 * oa_reserve_fill.js — 备用金补足表 OA 填表脚本（填表 + 关联文档/摘要 + 回读校验 + 签章 + N4 处理人 + 暂存草稿箱）
 *
 * 调用方：backend/localwrite/oa_reserve.js#apply 生成输入 JSON 后 spawn：
 *   node tools/oa_reserve_fill.js <输入 JSON> [--dry]
 * 输入 JSON：{ id, templateId, addUrl, signFdAttId, resultFile, docNoPattern, handler, fields:{...}, rows:[...], meta:{...} }
 * 输出：写 resultFile（{ id, status:'saved'|'failed', fdId, docNo, error, verify, ... }），stdout 打日志。
 *   --dry：只填表+关联+回读校验，不点暂存、不写 resultFile（人工核对用）。
 *
 * 链路（oa_operator_a_fill.js 的 CDP 骨架 + oa-reserve-replenish 技能实测口径）：
 *   9222 新开标签页 → 打开 OA 备用金补足表新增页 → 等表单渲染
 *   → 主表：日期/支出期间起止（SetXFormFieldValueById）+ 报销单位/所属部门（label.xform_address 内 hidden id/name + mf_value + li.mf_item）
 *   → 明细行：DocList_AddRow(TABLE_DL_fd_3c61a2628ccf5c) 补足行数 → 逐行 SetXFormFieldValueById(表key.行号.字段)
 *   → XFom_RestValidationElements + XForm_CalculationDoExecutorAll 重算总金额（只读计算字段，坑 5）
 *   → 逐行对账（日期+经办人+金额 与输入逐行一致才写关联，防行序错位）
 *   → 写关联文档 JSON + 显示刷新（Relevance_FindObjByControlId / RelevanceDoc_Commom_ToJson / updateDataList）
 *   → 等 1.5s 后统一回写摘要（先关联后摘要：OA 会用单据标题覆盖摘要，坑 3）
 *   → 全量回读（日期/经办人/金额/付款日期/业务类别/关联 docId/摘要/合计；最多重试 3 次）
 *   → 签章（iframe 密码 → confirmSignature → save；密码默认 123456，WB_OA_SIGN_PW 可覆盖）
 *   → N4 mustModify 处理人（sysWfBusinessForm.fdAdditionsParameterJson，机制见 oa-base §5）
 *   → 首选用 CDP 真实鼠标点击「暂存」，点不到才退 _saveDoc → 轮询 fdId/编号 → 写结果 JSON → 关标签页
 *
 * 铁律：只点「暂存」进 OA 草稿箱，绝不点提交/发送。
 * 待实测：首次真实运行需核对 datetime 字段赋值格式、业务类别下拉写法、N4 处理人注入是否足够。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const CDP_PORT = Number(process.env.WB_OA_CDP_PORT || 9222);
const WAIT_PAGE_MS = 45000;
const WAIT_SAVE_MS = 20000;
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

/** 填表表达式：主表 + 明细行（关联/摘要在单独步骤写；字段 ID 全部来自 oa-reserve.json） */
function buildFillExpr(payload) {
  const F = payload.fields || {};
  const rows = payload.rows || [];
  return `(async function(){
  var out = { log: [] };
  var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
  var P = ${JSON.stringify(F)};
  var ROWS = ${JSON.stringify(rows)};
  var MAIN = P.main || {};
  var DETAIL = P.detail || {};
  var TBL = P.detailTable || '';
  var TKEY = P.detailTableKey || TBL.replace(/^TABLE_DL_/, '');
  function byName(fid){ return document.querySelector("input[name='extendDataFormInfo.value(" + fid + ")']"); }
  function valOf(fid){ var e = byName(fid); return e ? String(e.value == null ? '' : e.value) : null; }
  function setF(fid, v){
    try { SetXFormFieldValueById(fid, v == null ? '' : String(v)); } catch (e) { out.log.push('set-err:' + fid + ':' + (e && e.message)); }
    var e = byName(fid); if (e && String(e.value == null ? '' : e.value) !== String(v == null ? '' : v)) e.value = v == null ? '' : String(v);
  }
  function gf(fid){
    var v = undefined;
    try { v = GetXFormFieldValueById(fid); } catch (e) {}
    if (Array.isArray(v)) v = v.length ? v[0] : '';
    return v == null ? '' : String(v);
  }
  // 地址类字段（new_address）：hidden .id/.name + mf_value + li.mf_item 文本（同经办人甲脚本）
  function setAddress(baseId, nameId, obj){
    if (!baseId || !obj) return;
    var lbl = null;
    document.querySelectorAll('label.xform_address').forEach(function(l){
      if (!lbl && l.querySelector("input[name='extendDataFormInfo.value(" + baseId + ".id)']")) lbl = l;
    });
    if (lbl) {
      var idi = lbl.querySelector("input[name='extendDataFormInfo.value(" + baseId + ".id)']");
      var nmi = lbl.querySelector("input[name='extendDataFormInfo.value(" + nameId + ")']");
      if (idi) idi.value = obj.id;
      if (nmi) nmi.value = obj.name;
      lbl.querySelectorAll('input.mf_value').forEach(function(e){ e.value = obj.id; e.disabled = false; });
      lbl.querySelectorAll('li.mf_item').forEach(function(li){
        Array.prototype.slice.call(li.childNodes).forEach(function(n){
          if (n.nodeType === 3 && n.textContent.trim()) n.textContent = obj.name;
        });
        li.setAttribute('aria-selected', 'true');
      });
    } else out.log.push('miss:addr:' + baseId);
    try { SetXFormFieldValueById(baseId + '.id', obj.id); SetXFormFieldValueById(nameId, obj.name); } catch (e) {}
  }

  // 1) 主表：日期 / 支出期间起止
  setF(MAIN.date, P.values && P.values.date);
  setF(MAIN.periodFrom, P.values && P.values.periodFrom);
  setF(MAIN.periodTo, P.values && P.values.periodTo);
  // 2) 主表：报销单位 / 所属部门
  setAddress(String(MAIN.unitId || '').replace(/\\.id$/, ''), MAIN.unitName, P.unit);
  setAddress(String(MAIN.deptId || '').replace(/\\.id$/, ''), MAIN.deptName, P.dept);

  // 3) 明细行：DocList_AddRow 必须传表名（坑 4）；行数到 rows.length 为止
  function rowCount(){
    var t = document.getElementById(TBL);
    if (!t) return 0;
    return Array.prototype.filter.call(t.rows, function(r){ return r.querySelector("input[name*='.fd_']"); }).length;
  }
  var guard = 0;
  while (rowCount() < ROWS.length && guard++ < 240) {
    try { DocList_AddRow(TBL); } catch (e) { out.log.push('addrow-err:' + (e && e.message)); break; }
  }
  out.rowsInDom = rowCount();
  if (out.rowsInDom < ROWS.length) out.log.push('rows-not-enough:' + out.rowsInDom + '/' + ROWS.length);

  // 4) 明细字段（关联/摘要留到后面两步；这里只写 日期/经办人/付款日期/金额/业务类别）
  var ROWKEYS = ['date','person','payDate','amount','kind'];
  for (var i = 0; i < ROWS.length; i++) {
    for (var k = 0; k < ROWKEYS.length; k++) {
      var key = ROWKEYS[k];
      var fid = DETAIL[key];
      if (!fid) continue;
      setF(TKEY + '.' + i + '.' + fid, ROWS[i][key] == null ? '' : String(ROWS[i][key]));
    }
  }

  // 5) 重算只读总金额（坑 5：逐行赋值不派发事件，必须手动触发计算引擎）
  try { XFom_RestValidationElements(); } catch (e) { out.log.push('reval-err'); }
  try { XForm_CalculationDoExecutorAll(); } catch (e) { out.log.push('calc-err'); }
  await sleep(500);
  out.total = valOf(MAIN.total);
  out.rowCount = rowCount();
  return JSON.stringify(out);
})()`;
}

/** 关联文档 + 显示刷新（第 i 行）；摘要另起一遍 */
function buildRelationExpr(relFid, tkey, i, relJson) {
  return `(function(){
  try {
    SetXFormFieldValueById(${esc(tkey + '.' + i + '.' + relFid)}, ${esc(relJson)});
    var cid = ${esc(tkey + '.' + i + '.' + relFid)};
    var wgt = Relevance_FindObjByControlId(cid.replace(/\\./g, '_'));
    var disp = 'no-wgt';
    if (wgt) {
      var raw = wgt.domValNode ? wgt.domValNode.value : '';
      if (raw) { wgt.value = RelevanceDoc_Commom_ToJson(raw); wgt.updateDataList(true); }
      disp = wgt.$displayUl ? wgt.$displayUl.find('a.relevance_main_url').length + '-link' : 'no-ul';
    }
    var back = GetXFormFieldValueById(cid);
    if (Array.isArray(back)) back = back.length ? back[0] : '';
    return JSON.stringify({ back: back ? 'Y' : 'N', disp: disp });
  } catch (e) { return JSON.stringify({ err: String((e && e.message) || e).slice(0, 160) }); }
})()`;
}

/** 全量回读（逐行所有列 + 关联 + 摘要 + links + 合计） */
function buildVerifyExpr(payload) {
  const F = payload.fields || {};
  const rows = payload.rows || [];
  return `(function(){
  var P = ${JSON.stringify(F)};
  var ROWS = ${JSON.stringify(rows)};
  var MAIN = P.main || {};
  var DETAIL = P.detail || {};
  var TBL = P.detailTable || '';
  var TKEY = P.detailTableKey || TBL.replace(/^TABLE_DL_/, '');
  function byName(fid){ return document.querySelector("input[name='extendDataFormInfo.value(" + fid + ")']"); }
  function gf(fid){
    var v = undefined;
    try { v = GetXFormFieldValueById(fid); } catch (e) {}
    if (Array.isArray(v)) v = v.length ? v[0] : '';
    return v == null ? '' : String(v);
  }
  var out = { total: byName(MAIN.total) ? String(byName(MAIN.total).value == null ? '' : byName(MAIN.total).value) : gf(MAIN.total), rows: [], bad: [] };
  for (var i = 0; i < ROWS.length; i++) {
    var got = {};
    var keys = Object.keys(DETAIL);
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      got[key] = gf(TKEY + '.' + i + '.' + DETAIL[key]);
    }
    var flag = document.querySelector('xformflag[flagid="' + TKEY + '.' + i + '.' + DETAIL.relation + '"]');
    got.links = flag ? flag.querySelectorAll('a.relevance_main_url').length : 0;
    out.rows.push(got);
  }
  return JSON.stringify(out);
})()`;
}

const near = (a, b) => {
  const x = Number(String(a == null ? '' : a).replace(/[,，¥\s]/g, ''));
  const y = Number(String(b == null ? '' : b).replace(/[,，¥\s]/g, ''));
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= 0.005;
};
const s10 = (v) => String(v == null ? '' : v).slice(0, 10);
const trimS = (v) => String(v == null ? '' : v).replace(/\s+$/, '');

/** 逐行对账（写关联之前）：日期 + 经办人 + 金额 与输入逐行一致才允许写关联（防行序错位关联错单） */
async function checkRowOrder(c, payload) {
  const F = payload.fields || {};
  const rows = payload.rows || [];
  const r = await c.ev(`(function(){
    var P = ${JSON.stringify(F)};
    var D = P.detail || {};
    var TKEY = P.detailTableKey || '';
    function gf(fid){
      var v = undefined;
      try { v = GetXFormFieldValueById(fid); } catch (e) {}
      if (Array.isArray(v)) v = v.length ? v[0] : '';
      return v == null ? '' : String(v);
    }
    var out = [];
    for (var i = 0; i < ${rows.length}; i++) {
      out.push({
        date: gf(TKEY + '.' + i + '.' + D.date), person: gf(TKEY + '.' + i + '.' + D.person),
        amount: gf(TKEY + '.' + i + '.' + D.amount), payDate: gf(TKEY + '.' + i + '.' + D.payDate), kind: gf(TKEY + '.' + i + '.' + D.kind),
      });
    }
    return JSON.stringify(out);
  })()`);
  if (!Array.isArray(r)) return { ok: false, mismatch: [`对账表达式异常：${JSON.stringify(r).slice(0, 160)}`] };
  const mismatch = [];
  for (let i = 0; i < rows.length; i++) {
    const g = r[i] || {};
    const want = rows[i];
    const ok = s10(g.date) === s10(want.date) && String(g.person || '').trim() === String(want.person || '').trim() && near(g.amount, want.amount);
    if (!ok) mismatch.push(`行${i + 1} 页面[${s10(g.date)}|${g.person}|${g.amount}] ≠ 数据[${want.date}|${want.person}|${want.amount}]`);
  }
  return { ok: mismatch.length === 0, mismatch };
}

/** 全量回读比对（页面 vs 输入） */
function compareVerify(v, payload) {
  const rows = payload.rows || [];
  const bad = [];
  if (!v || v.__exc) return ['回读表达式异常：' + JSON.stringify(v || {}).slice(0, 160)];
  if (!near(v.total, payload.meta && payload.meta.totalText)) bad.push(`主表总金额(${v.total}≠${payload.meta && payload.meta.totalText})`);
  if ((v.rows || []).length !== rows.length) bad.push(`明细行数(${(v.rows || []).length}≠${rows.length})`);
  for (let i = 0; i < rows.length; i++) {
    const g = (v.rows || [])[i];
    if (!g) { bad.push(`缺行${i + 1}`); continue; }
    const w = rows[i];
    const tag = `行${i + 1}(${w.docNo || w.person})`;
    if (s10(g.date) !== s10(w.date)) bad.push(`${tag}.日期=${s10(g.date)}≠${s10(w.date)}`);
    if (String(g.person || '').trim() !== String(w.person || '').trim()) bad.push(`${tag}.经办人=${g.person}≠${w.person}`);
    if (!near(g.amount, w.amount)) bad.push(`${tag}.金额=${g.amount}≠${w.amount}`);
    if (s10(g.payDate) !== s10(w.payDate)) bad.push(`${tag}.付款日期=${s10(g.payDate)}≠${s10(w.payDate)}`);
    if (String(g.kind || '').trim() !== String(w.kind || '').trim()) bad.push(`${tag}.业务类别=${g.kind}≠${w.kind}`);
    if (trimS(g.summary) !== trimS(w.summary)) bad.push(`${tag}.摘要=${String(g.summary || '').slice(0, 20)}≠${String(w.summary || '').slice(0, 20)}`);
    let relDoc = '';
    try { relDoc = (JSON.parse(g.relation || '[]')[0] || {}).docId || ''; } catch (e) { relDoc = ''; }
    if (relDoc !== String(w.fdId || '')) bad.push(`${tag}.关联docId=${relDoc || '空'}≠${w.fdId}`);
    if (!(Number(g.links) > 0)) bad.push(`${tag}.关联显示链接=0`);
    if (bad.length >= 16) break;
  }
  return bad;
}

/** 签章（iframe 内输入密码 → confirmSignature → save） */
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

/** mustModify 节点处理人（N4）：隐藏字段 sysWfBusinessForm.fdAdditionsParameterJson（oa-base §5） */
function buildHandlerExpr(handler) {
  return `(function(){
  var out = {};
  var H = ${JSON.stringify(handler || null)};
  if (!H || !H.nodeId) { out.skip = true; return JSON.stringify(out); }
  try { var n = lbpm.globals.getNodeObj(H.nodeId); n.handlerIds = H.id; n.handlerNames = H.name; out.node = 'set'; }
  catch (e) { out.nodeErr = String((e && e.message) || e).slice(0, 120); }
  try {
    var xml = '<process><nodes><reviewNode id="' + H.nodeId + '" handlerSelectType="org" handlerIds="' + H.id + '" orgAttributes="' + (H.orgAttributes || 'handlerIds:handlerNames') + '" handlerNames="' + H.name + '" /></nodes></process>';
    var val = JSON.stringify([{ param: { xml: xml }, type: 'additions_modifyNodeAttribute' }]);
    var fm = document.forms[0];
    var old = fm.querySelector("input[name='sysWfBusinessForm.fdAdditionsParameterJson']");
    if (!old) { old = document.createElement('input'); old.type = 'hidden'; old.name = 'sysWfBusinessForm.fdAdditionsParameterJson'; fm.appendChild(old); }
    old.value = val;
    out.additions = 'ok';
  } catch (e) { out.paramErr = String((e && e.message) || e).slice(0, 120); }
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
  return `(function(){
    var o = ${EV_DOC_SRC};
    if (!o.docNo) {
      var t = (document.body && document.body.innerText) || '';
      try { var mm = t.match(new RegExp(${JSON.stringify(String(docNoPattern || ''))})); if (mm) o.docNo = mm[0]; } catch (e) {}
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
  const M = F.main || {};
  const probe = `(function(){
    var P = ${JSON.stringify({ date: M.date, unitId: M.unitId, deptId: M.deptId, total: M.total, tableId: F.detailTable })};
    var n = 0, miss = [];
    ['date', 'unitId', 'deptId', 'total'].forEach(function(k){
      var e = document.querySelector("input[name='extendDataFormInfo.value(" + P[k] + ")']");
      if (e) n++; else miss.push(k);
    });
    var tbl = document.getElementById(P.tableId);
    if (tbl) n++; else miss.push('table');
    return JSON.stringify({ ready: document.readyState, n: n, total: 5, miss: miss, url: location.href.slice(0, 160), title: document.title.slice(0, 60) });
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

  // 0) 签章：模板需要个人签章（getIsNeedPrivateSign=true）；fileIds 为空时先走 OA 签章流程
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

  // 0-2) mustModify 节点处理人（N4 项目经理部主办会计员组 → 项目负责人）
  const hd = await c.ev(buildHandlerExpr(payload.handler));
  out.handler = hd;
  log('  处理人注入：', JSON.stringify(hd));

  // 1) 首选：真实鼠标点击工具栏「暂存」（走 OA Com_Submit 完整链路，成功后落到编辑/查看页 method=edit&fdId=...）
  //    只在点不到按钮时才退到 _saveDoc，且绝不重复调用。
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

  // 2) 已拿到 fdId 但没读到编号：到查看页回读编号确认确实已保存
  if (r.saved && out.fdId && !(out.doc && out.doc.docNo)) {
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
  if (!inFile) throw new Error('用法：node tools/oa_reserve_fill.js <输入 JSON> [--dry]');
  const payload = JSON.parse(fs.readFileSync(path.resolve(inFile), 'utf8'));
  const id = payload.id;
  const resultFile = dry ? null : payload.resultFile;
  log(`备用金补足表填表开始：id=${id} 行数=${(payload.rows || []).length} 合计=${(payload.meta && payload.meta.totalText) || ''}${dry ? ' [dry]' : ''}`);

  let c = null;
  const done = (obj) => { writeResult(resultFile, Object.assign({ id, at: new Date().toISOString() }, obj)); };
  try {
    const addUrl = payload.addUrl;
    if (!addUrl) throw new Error('输入缺少 addUrl');
    c = await openTab(null);
    log('已新开标签页并导航到 OA 备用金补足表新增页');
    await c.send('Page.navigate', { url: addUrl });

    const wp = await waitPage(c, payload);
    if (!wp.ok) throw new Error(`OA 备用金补足表新增页表单未加载出来（${JSON.stringify(wp.info)}）。请确认 Chrome 已登录 OA 且能打开备用金补足表新增页`);
    log(`表单已就绪（${wp.info.n}/${wp.info.total} 个控件）`);
    await sleep(600);

    const fill = await c.ev(buildFillExpr(payload));
    log('填表结果：', JSON.stringify(fill));
    if (fill && fill.__exc) throw new Error('填表脚本执行异常：' + fill.__exc);
    if (!fill || fill.total === undefined) throw new Error('填表脚本没有返回结果：' + JSON.stringify(fill || null).slice(0, 200));

    const wantTotal = String((payload.meta && payload.meta.totalText) || '').replace(/,/g, '');
    const fillBad = [];
    if ((fill.rowsInDom || 0) < (payload.rows || []).length) fillBad.push(`明细行数不足（${fill.rowsInDom}/${(payload.rows || []).length}）`);
    if (!near(fill.total, wantTotal)) fillBad.push(`主表总金额(${fill.total}≠${wantTotal})`);
    if (fillBad.length) {
      const msg = '填表校验未通过（未写关联、未暂存）：' + fillBad.join('、');
      done({ status: 'failed', error: msg, fill, dialogs: c.dialogs.slice(0) });
      log('✗ ' + msg);
      if (dry) await c.close().catch(() => null); else c.detach();
      process.exitCode = 1;
      return;
    }

    // 逐行对账（日期+经办人+金额）→ 才写关联
    const chk = await checkRowOrder(c, payload);
    if (!chk.ok) {
      const msg = '行序对账未通过（未写关联、未暂存）：' + chk.mismatch.slice(0, 6).join('；');
      done({ status: 'failed', error: msg.slice(0, 400), fill, dialogs: c.dialogs.slice(0) });
      log('✗ ' + msg);
      if (dry) await c.close().catch(() => null); else c.detach();
      process.exitCode = 1;
      return;
    }
    log('行序对账：全部一致 ✓');

    // 写关联文档（先全部关联 → 等 OA 异步回填 → 最后统一回写摘要）
    const F = payload.fields || {};
    const DETAIL = F.detail || {};
    const TKEY = F.detailTableKey || '';
    const rows = payload.rows || [];
    for (let i = 0; i < rows.length; i++) {
      const w = rows[i];
      const relJson = JSON.stringify([{
        docId: w.fdId, subject: w.title, isCreator: 'false', checked: true,
        isDrafterDoc: 'true', openRight: 'false', fdModelName: 'com.landray.kmss.km.review.model.KmReviewMain',
      }]);
      const rel = await c.ev(buildRelationExpr(DETAIL.relation, TKEY, i, relJson));
      if (!rel || rel.err || (rel.back !== 'Y')) log(`  行${i + 1} 关联写入异常：`, JSON.stringify(rel));
      await sleep(160);
    }
    await sleep(1500);

    // 统一回写摘要（单据事由 + \t）
    for (let i = 0; i < rows.length; i++) {
      const yssy = `${rows[i].summary || ''}\t`;
      await c.ev(`(function(){ try { SetXFormFieldValueById(${esc(TKEY + '.' + i + '.' + DETAIL.summary)}, ${esc(yssy)}); return JSON.stringify({ok:1}); } catch(e){ return JSON.stringify({err:String(e&&e.message)}); } })()`);
      await sleep(80);
    }
    await sleep(1500);
    // 摘要回写后重算一次（防止计算引擎被扰动）
    try { await c.ev(`(function(){ try { XFom_RestValidationElements(); XForm_CalculationDoExecutorAll(); } catch(e){} return JSON.stringify({ok:1}); })()`); } catch (e) { /* ignore */ }
    await sleep(400);

    // 全量回读（最多 3 次，1.5s 间隔，等 OA 异步回填稳定）
    let verify = null;
    let bad = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      verify = await c.ev(buildVerifyExpr(payload));
      bad = compareVerify(verify, payload);
      if (!bad.length) break;
      await sleep(1500);
    }
    log('回读校验：', bad.length ? ('未通过 ' + bad.join('、')) : '通过');
    if (bad.length) {
      const msg = '回读校验未通过（未暂存）：' + bad.join('、');
      done({ status: 'failed', error: msg.slice(0, 400), verify, fill, dialogs: c.dialogs.slice(0) });
      log('✗ ' + msg);
      if (dry) await c.close().catch(() => null); else c.detach();
      process.exitCode = 1;
      return;
    }

    if (dry) {
      log('✓ [dry] 填表、关联、回读校验通过，未点暂存、未写结果文件');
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

module.exports = { openTab, buildFillExpr, buildRelationExpr, buildVerifyExpr, buildSignExpr, buildHandlerExpr, buildSaveExpr, clickSaveButton, evDocExpr, compareVerify };
