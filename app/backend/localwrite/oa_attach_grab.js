'use strict';
/**
 * 表单内发票附件自动抓取（2026-12-08，用户第 3 条反馈）
 *
 * 问题：材料采购（settle）单据的发票是**表单里的文件字段**（「发票附件」上传控件），
 *      不是流程审批附件。2.1 的扫描逻辑（backend/fetchers/oaAttach.js#exprForDocs）扫的是
 *      整个详情页（含所有子 frame）的 `.upload_list_tr`，所以两种附件都能拿到；
 *      但那段代码从未移植到 3.0 → 3.0 里 11 月以后的材料采购单一张附件都没有，
 *      状态一律停在「待补票」，用户得自己从 OA 下载再手工上传。
 *
 * 做法（2026-12-15 起按用户裁决口径收窄：只抓表单字段内附件，不抓流程审批附言附件）：
 *   ① 列清单：CDP 借 9222 已登录 OA，在页面里建隐藏 iframe 渲染详情，递归扫
 *      `.upload_list_tr`，但只收表单字段节点（祖先 xformflag#_xform_extendDataFormInfo.value(fd_*)，
 *      见 exprForDocs 内注释）；
 *   ② 判类型：文件名白名单/黑名单走 config/rules/attach-non-invoice.json（唯一口径）；
 *   ③ 下载：GET /sys/attachment/sys_att_main/sysAttMain.do?method=download&fdId=<attFd>
 *      （带页面 cookie，重定向跟一次）；
 *   ④ 入库：oa_attachment 记一行（att_fd 去重），is_invoice=1，file_path 指向落盘文件；
 *   ⑤ 上传：交给 localwrite/invoice_upload#upload（PDF → 易税 OCR → 建票 → 挂本单据 → 重算），
 *      与页面上的「上传发票」按钮走同一条路，不另造一套。
 *
 * 边界：
 *   - 只处理「需要发票且还没挂票」的单据（settle 一类，2.1 默认口径就是 settle）；
 *   - 每次批量有上限（默认 20 张单），避免一次同步跑几十分钟；
 *   - 已挂票 / 已抓过的 attFd 直接跳过，可反复跑（幂等）；
 *   - apply !== true 只列清单不下载、不上传（POST 默认 dry-run，与全站一致）。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { withWriteTx, logOperation, now, err, cfg } = require('./_core');

const APP = path.resolve(__dirname, '..', '..');
const OA_HOST = 'www.oa.example.com';
const ATTACH_DIR = path.join(APP, 'data', 'raw', 'oa_attach');
const MAX_BYTES = 8 * 1024 * 1024;          // 与 invoice_upload 的 8MB 上限一致
const VERSION = 'oa-attach-grab-v1';
/** 需要发票的流程类型（2.1 scanAttachments 默认只抓 settle；这里按需可扩，但默认只 settle） */
const DEFAULT_TYPES = ['settle'];

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- CDP

function cdpJson(p) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: 9222, path: p }, r => {
      let d = ''; r.on('data', c => (d += c)); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

/** 在 OA 标签页里执行一段表达式（async / awaitPromise） */
async function cdpEval(expr, timeout = 90000) {
  const tabs = await cdpJson('/json');
  const tab = (tabs || []).find(t => t.type === 'page' && (t.url || '').includes(OA_HOST));
  if (!tab) throw err('AUTH_EXPIRED', '未找到已登录的 OA 标签页：请先在 Chrome 打开并登录 OA（www.oa.example.com）');
  if (typeof WebSocket !== 'function') throw err('INTERNAL', '当前 Node 不支持 WebSocket，无法读取 OA 页面');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(err('AUTH_EXPIRED', 'CDP 连接超时')), 15000);
    ws.onopen = () => { clearTimeout(t); res(); };
    ws.onerror = () => { clearTimeout(t); rej(err('AUTH_EXPIRED', 'CDP 连接失败')); };
  });
  try {
    let id = 0; const pend = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    const m = await Promise.race([
      send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      new Promise((_, rej) => setTimeout(() => rej(err('OA_SUMMARY_TIMEOUT', 'OA 页面执行超时')), timeout)),
    ]);
    if (!m || !m.result) throw err('OA_SUMMARY_FAILED', 'OA 页面无响应');
    if (m.result.exceptionDetails) throw err('OA_SUMMARY_FAILED', 'OA 页面执行出错：' + JSON.stringify(m.result.exceptionDetails.exception || {}).slice(0, 160));
    return m.result.result && m.result.result.value;
  } finally { try { ws.close(); } catch (e) { /* ignore */ } }
}

/**
 * 详情页附件清单表达式（照抄 2.1 backend/fetchers/oaAttach.js#exprForDocs）
 * 稳定性要点沿用 2.1 实测结论：附件节点在嵌套 frame 里、并发会互相拖慢、未渲染完的 0 附件不可信。
 */
function exprForDocs(fdIds, waitMs, onloadMs) {
  return `(async function(){
    var ids=${JSON.stringify(fdIds)};
    function sleep(ms){return new Promise(function(r){setTimeout(r,ms)});}
    function scan(w, acc){
      try{
        var dd=w.document; if(!dd) return;
        var nodes=dd.querySelectorAll('.upload_list_tr');
        for(var i=0;i<nodes.length;i++){
          var n=nodes[i];
          var id=(n.id||'').trim();
          if(!/^[0-9a-fA-F]{16,40}$/.test(id)) continue;
          // 2026-12-15 用户裁决口径落地：只认表单字段内的附件（祖先为 xformflag[id^="_xform_extendDataFormInfo.value(fd_"]）。
          // 审批记录/流程沟通（historyInfoTableIframe → lbpmAuditNote.do、communicateContent）里的附件不抓，
          // 否则流程审批附言里的无关图片会被当发票送 OCR（ERP-ID0062 实测 6 张哈希名 jpg）。
          if(!n.closest('xformflag[id^="_xform_extendDataFormInfo.value(fd_"]')) continue;
          var t=n.querySelector('.upload_list_filename_view');
          var name=t?(t.getAttribute('title')||(t.innerText||'').replace(/\\s+/g,'')):'';
          var sz=n.querySelector('.upload_list_size');
          if(!name) continue;
          acc.push({attFd:id, name:name.trim(), size:(sz?sz.innerText:'').trim()});
        }
        for(var j=0;j<w.frames.length;j++) scan(w.frames[j], acc);
      }catch(e){}
    }
    function one(fd){
      return (async function(){
        var f=document.createElement('iframe');
        f.style.cssText='position:fixed;left:-9999px;top:0;width:1400px;height:1000px;border:0';
        f.src='/km/review/km_review_main/kmReviewMain.do?method=view&fdId='+fd;
        document.body.appendChild(f);
        var loaded=false;
        await new Promise(function(res){ f.onload=function(){loaded=true;res();}; setTimeout(res, ${onloadMs}); });
        await sleep(${waitMs});
        var acc=[], title='', frames=0;
        try{
          title=(f.contentWindow.document.title||'');
          frames=f.contentWindow.frames.length;
          scan(f.contentWindow, acc);
          if(!acc.length){
            await sleep(${Math.max(3000, waitMs)});
            title=(f.contentWindow.document.title||'');
            frames=f.contentWindow.frames.length;
            scan(f.contentWindow, acc);
          }
        }catch(e){}
        var seen={}, out=[];
        for(var k=0;k<acc.length;k++){ if(seen[acc[k].attFd]) continue; seen[acc[k].attFd]=1; out.push(acc[k]); }
        try{f.remove();}catch(e){}
        var verified = !!String(title).trim() && frames>0;
        return {fd:fd, files:out, loaded:loaded, verified:verified, title:String(title).slice(0,40), frames:frames};
      })();
    }
    return await Promise.all(ids.map(one));
  })()`;
}

/** 批量取附件清单（串行；并发在 OA 详情页上会互相拖慢，2.1 实测） */
async function listAttachments(fdIds, opt = {}) {
  const wait = Math.max(2500, Number(opt.waitMs) || 3500);
  const onloadMs = Math.max(15000, Number(opt.onloadMs) || 25000);
  const out = {};
  for (const fd of fdIds) {
    let res;
    try { res = await cdpEval(exprForDocs([fd], wait, onloadMs), onloadMs + wait + 20000); }
    catch (e) { out[fd] = { error: e.message, files: [] }; continue; }
    const r = (res || [])[0];
    out[fd] = r ? { files: r.files || [], verified: !!r.verified, title: r.title, frames: r.frames } : { error: '未返回结果', files: [] };
  }
  return out;
}

// ---------------------------------------------------------------- 下载

let COOKIE = '', COOKIE_AT = 0;
async function oaCookie(force) {
  if (!force && COOKIE && Date.now() - COOKIE_AT < 10 * 60 * 1000) return COOKIE;
  const c = await cdpEval('document.cookie', 15000);
  if (!c) throw err('AUTH_EXPIRED', 'OA 未登录：请在 Chrome 打开 OA 并登录');
  COOKIE = String(c); COOKIE_AT = Date.now();
  return COOKIE;
}

function httpGetBinary(urlPath, cookie, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: OA_HOST, port: 80, path: urlPath, method: 'GET', timeout,
      headers: { Cookie: cookie, 'User-Agent': 'Mozilla/5.0 (wb3 attach grab)' },
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const loc = res.headers.location;
        const p2 = /^https?:/.test(loc) ? loc.replace(/^https?:\/\/[^/]+/, '') : loc;
        return httpGetBinary(p2, cookie, timeout).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(err('OA_SUMMARY_FAILED', '附件下载失败 HTTP ' + res.statusCode)); }
      const chunks = []; let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(); reject(err('OA_SUMMARY_FAILED', '附件超过 8MB，未下载')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), type: String(res.headers['content-type'] || '') }));
    });
    req.on('timeout', () => req.destroy(err('OA_SUMMARY_TIMEOUT', '附件下载超时')));
    req.on('error', reject);
    req.end();
  });
}

async function downloadAttachment(attFd) {
  const p = `/sys/attachment/sys_att_main/sysAttMain.do?method=download&fdId=${encodeURIComponent(attFd)}&isSupportDirect=false`;
  try { return await httpGetBinary(p, await oaCookie()); }
  catch (e) { return await httpGetBinary(p, await oaCookie(true)); }
}

/** 落盘 data/raw/oa_attach/<fdId>/<attFd>.<ext>（与 2.1 同目录结构） */
function saveFile(fdId, attFd, name, buffer) {
  const dir = path.join(ATTACH_DIR, String(fdId));
  fs.mkdirSync(dir, { recursive: true });
  const ext = (String(name).match(/\.[a-z0-9]+$/i) || ['.bin'])[0].toLowerCase();
  const file = path.join(dir, attFd + ext);
  fs.writeFileSync(file, buffer);
  return file;
}

// ---------------------------------------------------------------- 是否发票

/**
 * 是否值得送易税 OCR：唯一口径 config/rules/attach-non-invoice.json
 * 结构与 2.1 oaAttach.isInvoiceFile 同一份配置（keepAsInvoice 白名单 → patterns 黑名单 → 默认按发票）。
 * 顺序不能反：白名单优先，否则「电子发票回单.pdf」这类会被黑名单的「回单」误杀。
 */
function invoiceJudge() {
  const c = cfg().rules.attachNonInvoice;
  const keep = (c.keepAsInvoice || []).map(s => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  const deny = (c.patterns || []).map(s => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  const ext = /\.(pdf|jpg|jpeg|png|bmp)$/i;
  return (name) => {
    const n = String(name || '');
    if (keep.some(re => re.test(n))) return { isInvoice: true, why: 'keepAsInvoice' };
    if (!ext.test(n)) return { isInvoice: false, why: '扩展名不是票面' };
    const hit = deny.find(re => re.test(n));
    if (hit) return { isInvoice: false, why: 'non-invoice:' + hit.source };
    return { isInvoice: true, why: '默认按发票' };
  };
}

// ---------------------------------------------------------------- 候选单据

function candidates(db, { docTypes = DEFAULT_TYPES, limit = 20, docIds = null } = {}) {
  // 2026-12-23：needsInvoice=false 的流程（借款/付款/转账/收款）不抓发票附件、不建关联
  const ptypes = ((cfg().rules || {}).processTypes || {}).types || {};
  docTypes = docTypes.filter(t => !(ptypes[t] && ptypes[t].needsInvoice === false));
  if (!docTypes.length) return [];
  const ph = docTypes.map(() => '?').join(',');
  const rows = db.prepare(`SELECT d.id, d.fd_id, d.doc_no, d.project
      FROM oa_document d
      WHERE d.business_scope='in_scope' AND d.process_type IN (${ph})
        ${docIds && docIds.length ? `AND d.id IN (${docIds.map(() => '?').join(',')})` : ''}
        AND NOT EXISTS (SELECT 1 FROM oa_invoice_relation r WHERE r.oa_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM oa_attachment a WHERE a.oa_id = d.id AND a.ocr_status='done' AND a.is_invoice=1 AND a.file_path IS NOT NULL)
      ORDER BY d.id DESC LIMIT ?`)
    .all(...docTypes, ...(docIds && docIds.length ? docIds : []), Math.max(1, Number(limit) || 20));
  return rows;
}

// ---------------------------------------------------------------- 主流程

/**
 * @param {object} opt { apply, limit, docIds, docTypes, operator, waitMs }
 * @returns {Promise<object>} 汇总（dry-run 时只列清单，不下载不上传）
 */
async function grab(opt = {}) {
  // 读附件清单就要连 OA（CDP），测试进程里一律拒绝（与 P7/syncDaily 同一道保险）
  require('../gateway/runtime').assertNoExternal();
  const apply = opt.apply === true;
  const limit = Math.min(50, Math.max(1, Number(opt.limit) || 20));
  const docTypes = Array.isArray(opt.docTypes) && opt.docTypes.length ? opt.docTypes : DEFAULT_TYPES;
  const docIds = Array.isArray(opt.docIds) ? opt.docIds.map(Number).filter(n => Number.isInteger(n) && n > 0) : null;
  const operator = opt.operator || 'sync';

  const cands = withWriteTx(db => candidates(db, { docTypes, limit, docIds }));
  if (!cands.length) return { apply, version: VERSION, docs: [], scanned: 0, files: 0, grabbed: 0, uploaded: 0, skipped: 0, errors: [], note: '没有待抓取的材料采购单据（都已挂票或已抓过）' };

  const judge = invoiceJudge();
  const out = { apply, version: VERSION, docs: [], scanned: 0, files: 0, grabbed: 0, uploaded: 0, skipped: 0, errors: [] };

  for (const doc of cands) {
    const rec = { oaId: doc.id, docNo: doc.doc_no, files: [], invoiceFiles: [], downloaded: [], uploaded: [], errors: [] };
    let listed;
    try { listed = (await listAttachments([doc.fd_id]))[doc.fd_id]; }
    catch (e) { rec.errors.push('列附件失败：' + e.message); out.errors.push({ docNo: doc.doc_no, message: e.message }); out.docs.push(rec); continue; }
    out.scanned++;
    if (!listed || listed.error) { rec.errors.push('列附件失败：' + (listed && listed.error) || '未返回'); out.docs.push(rec); continue; }
    if (listed.verified === false && !listed.files.length) {
      // 页面没渲染完，0 附件不可信：不落库、下次重试（2.1 同口径）
      rec.errors.push('详情页未渲染，跳过（下次同步重试）');
      out.docs.push(rec); continue;
    }
    rec.files = listed.files.map(f => f.name);
    const invFiles = listed.files.map(f => ({ ...f, judge: judge(f.name) })).filter(f => f.judge.isInvoice);
    rec.invoiceFiles = invFiles.map(f => f.name);
    out.files += listed.files.length;
    if (!invFiles.length) { out.docs.push(rec); continue; }

    if (!apply) { out.docs.push(rec); continue; }

    // 2026-12-08：去重不能只看「抓过没」，要看「识别成功没」——
    //   上一轮下载成功但易税识别失败（CDP 抖动）时 ocr_status 停在 pending，
    //   若按 att_fd 一律跳过，这张票就永远补不上（单据一直是待补票）。
    //   所以：已识别（done）才跳过；pending/failed 的复用本地文件重传，本地文件没了才重下。
    const had = new Map(withWriteTx(db => db.prepare('SELECT att_fd, ocr_status, file_path FROM oa_attachment WHERE oa_id=?').all(doc.id))
      .map(r => [String(r.att_fd), r]));
    for (const f of invFiles) {
      const pre = had.get(String(f.attFd));
      if (pre && pre.ocr_status === 'done') { out.skipped++; continue; }
      let buf = null, type = null, filePath = null;
      if (pre && pre.file_path && fs.existsSync(pre.file_path)) {
        // 复用已落盘文件（不重复下载一个几 MB 的 PDF）
        buf = fs.readFileSync(pre.file_path);
        type = pre.file_path.toLowerCase().endsWith('.pdf') ? 'application/pdf' : null;
        filePath = pre.file_path;
      } else {
        let got;
        try { got = await downloadAttachment(f.attFd); }
        catch (e) { rec.errors.push(`${f.name}：下载失败 ${e.message}`); out.errors.push({ docNo: doc.doc_no, file: f.name, message: e.message }); continue; }
        buf = got.buffer; type = got.type || null;
        try { filePath = saveFile(doc.fd_id, f.attFd, f.name, buf); }
        catch (e) { rec.errors.push(`${f.name}：落盘失败 ${e.message}`); continue; }
        rec.downloaded.push(f.name); out.grabbed++;
      }
      withWriteTx(db => {
        const ts = now();
        const ex = db.prepare('SELECT id FROM oa_attachment WHERE oa_id=? AND att_fd=?').get(doc.id, String(f.attFd));
        if (ex) {
          db.prepare('UPDATE oa_attachment SET file_name=?, file_path=?, mime_type=?, is_invoice=1, ocr_status=?, updated_at=? WHERE id=?')
            .run(f.name, filePath, type, 'pending', ts, ex.id);
        } else {
          db.prepare(`INSERT INTO oa_attachment (oa_id, att_fd, file_name, file_path, file_hash, mime_type, is_invoice, ocr_status, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run(doc.id, String(f.attFd), f.name, filePath, null, type, 1, 'pending', ts, ts);
        }
        db.prepare('UPDATE oa_document SET attach_checked_at=?, attach_count=?, updated_at=? WHERE id=?')
          .run(ts, listed.files.length, ts, doc.id);
      });
      // 上传易税：一条与页面「上传发票」完全相同的路径（失败重试一次：CDP 首次调起页面常抖）
      let up = null, lastErr = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          up = await require('./invoice_upload').upload({
            oaId: doc.id, fileName: f.name, contentBase64: buf.toString('base64'), apply: true, operator,
          });
          if (up && up.ok) break;
          lastErr = new Error((up && up.note) || '易税未入池');
        } catch (e) { up = null; lastErr = e; }
        if (attempt === 1) await sleep(2000);
      }
      if (up && up.ok) {
        rec.uploaded.push(f.name); out.uploaded++;
        withWriteTx(db => db.prepare('UPDATE oa_attachment SET ocr_status=?, updated_at=? WHERE oa_id=? AND att_fd=?')
          .run('done', now(), doc.id, String(f.attFd)));
      } else {
        withWriteTx(db => db.prepare('UPDATE oa_attachment SET ocr_status=?, updated_at=? WHERE oa_id=? AND att_fd=?')
          .run('failed', now(), doc.id, String(f.attFd)));
        rec.errors.push(`${f.name}：上传失败 ${lastErr ? lastErr.message : '未知'}`);
        out.errors.push({ docNo: doc.doc_no, file: f.name, message: lastErr ? lastErr.message : '未知', code: (lastErr && lastErr.code) || null });
      }
    }
    out.docs.push(rec);
    await sleep(300);
  }

  withWriteTx(db => logOperation(db, {
    operationType: 'oa_attach_grab', objectType: 'oa', objectId: String(cands.map(d => d.id).join(',')).slice(0, 200),
    after: { apply, docs: out.docs.length, grabbed: out.grabbed, uploaded: out.uploaded, skipped: out.skipped, version: VERSION },
    operator,
  }));

  out.note = apply
    ? `扫描 ${out.scanned} 张、下载 ${out.grabbed} 个、上传易税 ${out.uploaded} 个${out.skipped ? `、已抓过跳过 ${out.skipped} 个` : ''}`
    : `预演：扫描 ${out.scanned} 张，其中 ${out.docs.filter(d => d.invoiceFiles.length).length} 张表单里有发票文件（未下载、未上传）`;
  return out;
}

/** 单张单据（页面按钮用） */
async function grabDoc({ params, body } = {}) {
  const oaId = Number(params && params.oaId);
  if (!Number.isInteger(oaId) || oaId <= 0) throw err('PARAM_INVALID', 'oaId 非法');
  return grab({ apply: body && body.apply === true, docIds: [oaId], limit: 1, operator: 'web' });
}

/** 批量（同步末尾 / 页面批量按钮用） */
async function grabBatch({ body } = {}) {
  const b = body || {};
  return grab({
    apply: b.apply === true,
    limit: Number(b.limit) || 20,
    docIds: Array.isArray(b.oaIds) && b.oaIds.length ? b.oaIds.map(Number) : null,
    docTypes: Array.isArray(b.processTypes) && b.processTypes.length ? b.processTypes : DEFAULT_TYPES,
    operator: b.operator || 'web',
  });
}

module.exports = { grab, grabDoc, grabBatch, _internals: { exprForDocs, listAttachments, downloadAttachment, invoiceJudge, candidates, DEFAULT_TYPES, VERSION } };
