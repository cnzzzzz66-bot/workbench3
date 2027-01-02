'use strict';
/**
 * 发票上传（待补票 → 直接传票）· 2026-12-07 P5
 *
 * 等价移植：legacy/v2_workbench2/backend/services/invoiceUploadService.js
 *           （upload / uploadToVoucher / recognizePdf 三个动作，逐字对齐口径）。
 *
 * 用户口径（2026-11-04 起，一直没变）：
 *   正式发票 —— 上传到易税，OCR 自动识别并保存入池；识别结果回写本地库并建立单据关系
 *   形式发票 —— 易税不做 OCR，本地按 T0 形式发票登记，文件留档，界面提示需在易税手工录入
 *
 * 为什么必须起子进程：易税 token 只在易税页面的 document.cookie（Admin-Token）里，且文件上传
 * 受同源限制，只能在 CDP 页面内构造 FormData —— 见 tools/yishui_upload.mjs（从 2.1 逐字复制，
 * 一个字符没改）。
 *
 * 写操作遵守「POST 默认 dry-run」：apply !== true 时只校验 + 回预览，不入库、不上传。
 *
 * 与 2.1 的三处适配（不改业务口径）：
 *   ① 所有库写在一个 withWriteTx 里完成（2.1 是自动提交逐条写）；子进程 OCR 在事务外先跑，
 *      避免「易税已经建票、本地事务回滚」时长事务挂住写锁；
 *   ② 上传后的状态重算直接调 3.0 的 localwrite/sync.recalc（2.1 调 sync.recalc({apply:true}) 全量，
 *      3.0 只重算本单据，等价且更快）；
 *   ③ 审计走 _core.logOperation（字段与 2.1 auditRepo 逐字段一致）。
 *
 * 未落地（本批不做，真跑会明确报错、不假成功）：
 *   形式发票真写 —— 需要起子进程画金额图 + 已登录易税页签调 imgsocr/saveallcacheimg，
 *   且 2.1 注释写明 saveallcacheimg 返 500 但票已建好、只能以 goodsList 回查为判据，必须联调。
 *   现转 localwrite/form_invoice.js，真写返回 501（预演可用）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { withWriteTx, logOperation, now, err } = require('./_core');

const APP = path.resolve(__dirname, '..', '..');
const UPLOAD_DIR = path.join(APP, 'data', 'raw', 'upload');
const UPLOAD_SCRIPT = path.join(APP, 'tools', 'yishui_upload.mjs');
const MAX_BYTES = 8 * 1024 * 1024;
const SOURCE_TYPES = new Set(['attachment', 'upload', 'manual', 'yishui']);

/** 测试可替换（默认真起子进程） */
let execFileImpl = execFile;
function _setExecFileForTest(fn) { execFileImpl = fn || execFile; }

/** 文件名只留安全字符，避免中文名导致易税 nginx 404 */
function safeName(name) {
  const ext = (path.extname(String(name || '')) || '.pdf').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.pdf';
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `wb_${stamp}${ext}`;
}

/**
 * 账簿 key → 易税项目（books.json#yishui）。
 * 返回 null = 该账簿没配易税项目，上传后只能人工去易税采集（绝不按票面猜项目）。
 */
function yishuiOf(bookKey) {
  if (!bookKey) return null;
  const cfgMod = require('../app/config').load();
  const list = (cfgMod.books && cfgMod.books.books) || [];
  const b = list.find(x => x.key === bookKey && x.inScope);
  const y = (b && b.yishui) || {};
  return y.proId ? { proId: String(y.proId), deptId: y.deptId ? String(y.deptId) : null, proName: y.proName || null } : null;
}

// 保存关联时一并登记待办。旧库没有新表时保留原有内存队列，并在上传结果中明确提示。
function prepareAuto(db, book, rows, operator) {
  const invNos = rows.map(s => s.invNo).filter(Boolean);
  if (!invNos.length) return { reason: '本次没有可处理的票' };
  const target = yishuiOf(book);
  if (!target) return { reason: '账簿未启用或未配置易税项目，请人工核对' };
  const tasks = require('./upload_tasks');
  const opt = { invNos, ...target, operator: operator || 'web' };
  if (!tasks.installed(db)) return { opt };
  return { opt, recorded: tasks.record(db, rows, { book, ...target }, operator) };
}

function autoAfterUpload({ opt, recorded, reason }) {
  if (!opt) return { queued: false, reason };
  const queue = require('./post_upload_auto');
  try {
    if (recorded) {
      const { ids, review, done } = recorded;
      const queued = ids.length > 0;
      if (queued) queue.wake(ids);
      const note = `上传后任务共 ${ids.length + review + done} 张，其中待处理 ${ids.length} 张、需核对 ${review} 张、已完成 ${done} 张`;
      return { queued, durable: true, review, done, note, invNos: opt.invNos };
    }
    const result = queue.kick(opt);
    return { ...result, durable: false, note: (result.note || result.reason) + '（未迁移 0029，进程退出将丢失内存任务）' };
  } catch (e) {
    return { queued: !!recorded, durable: !!recorded, reason: '自动采集未启动：' + String(e.message || e).slice(0, 160) };
  }
}
// ---------------------------------------------------------------- 发票仓储（照抄 2.1 invoiceRepo）

function findByNo(db, no) {
  return db.prepare('SELECT * FROM invoice WHERE invoice_no=?').get(String(no));
}

function upsertFromOcr(db, rec) {
  const ts = now();
  const sourceType = rec.sourceType || 'attachment';
  if (!SOURCE_TYPES.has(sourceType)) {
    throw err('PARAM_INVALID', `发票来源「${sourceType}」不在允许范围（附件识别 / 手工上传 / 手工登记 / 易税同步）`);
  }
  const ex = findByNo(db, rec.invNo);
  if (ex) return { id: ex.id, created: false };
  // B1（2026-12-21）：购买方名称有了、税号空着 → 按名称从税号字典自动带出（学到的 + 白名单兜底）
  let autoBuyerTaxNo = null;
  try {
    const t = require('./buyer_tax').taxNoForName(rec.buyerName, db);
    if (t) autoBuyerTaxNo = t;
  } catch (e) { /* 带不出不影响建票 */ }
  const res = db.prepare(`INSERT INTO invoice
    (invoice_code,invoice_no,invoice_date,seller_name,seller_tax_no,buyer_name,buyer_tax_no,
     invoice_type,amount_cents,tax_cents,total_cents,deductible_cents,source_type,
     collection_status,deduction_status,yishui_id,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL,?,?,?,?)`)
    .run(rec.invCode || null, rec.invNo, rec.date || null, rec.seller || null, rec.sellerNo || null,
      rec.buyerName || null, autoBuyerTaxNo, rec.invType || null,
      rec.noTax == null ? null : Math.round(rec.noTax * 100),
      rec.tax == null ? null : Math.round(rec.tax * 100),
      rec.total == null ? null : Math.round(rec.total * 100),
      sourceType, 'not_collected', 'pending', ts, ts, ts, ts);
  return { id: Number(res.lastInsertRowid), created: true };
}

function linkFile(db, invoiceId, { filePath, fileHash = null, mime = null, source = 'oa_attachment', ocrStatus = 'done', ocrResult = null }) {
  const ex = db.prepare('SELECT id FROM invoice_file WHERE invoice_id=? AND file_path=?').get(invoiceId, filePath);
  if (ex) return { id: ex.id, existed: true };
  const res = db.prepare(`INSERT INTO invoice_file (invoice_id,file_path,file_hash,mime_type,source,ocr_status,ocr_result_json,created_at)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(invoiceId, filePath, fileHash, mime, source, ocrStatus,
      ocrResult == null ? null : JSON.stringify(ocrResult).slice(0, 20000), now());
  return { id: Number(res.lastInsertRowid), existed: false };
}

/** OA ↔ 发票关系（唯一键 oa_id+invoice_id；已存在则不动，人工确认的不覆盖） */
function linkOaInvoice(db, oaId, invoiceId, { source, confidence = null, matchedBy = null, ruleVersion = 'p3-v1' } = {}) {
  const ex = db.prepare('SELECT id, relation_source, confirmed FROM oa_invoice_relation WHERE oa_id=? AND invoice_id=?').get(oaId, invoiceId);
  if (ex) {
    if (ex.confirmed) return { id: ex.id, created: false, kept: true };
    if (ex.relation_source === source) return { id: ex.id, created: false, kept: true };
    db.prepare('UPDATE oa_invoice_relation SET relation_source=?,confidence=?,matched_by=?,rule_version=?,updated_at=? WHERE id=?')
      .run(source, confidence, matchedBy, ruleVersion, now(), ex.id);
    return { id: ex.id, created: false, kept: false };
  }
  const ts = now();
  const res = db.prepare(`INSERT INTO oa_invoice_relation
    (oa_id,invoice_id,relation_source,confidence,matched_by,rule_version,confirmed,created_at,updated_at)
    VALUES (?,?,?,?,?,?,0,?,?)`)
    .run(oaId, invoiceId, source, confidence, matchedBy, ruleVersion, ts, ts);
  return { id: Number(res.lastInsertRowid), created: true };
}

// ---------------------------------------------------------------- OCR（子进程）

/**
 * PDF → 易税 OCR → 本地建票（**不建任何关联**，由调用方决定挂单据还是挂凭证）
 * 2.1 抽这个函数的原因（v2.1.40 用户第 22 条）：已声明「本凭证无流程」的凭证没有 OA 单据，
 * 但借方可能是成本费用科目、仍然要票 —— 这时只能挂凭证本身上传。
 * @returns {{res:object, saved:Array, filePath:string, relPath:string}}
 */
async function recognizePdf({ buf, dir, fileName }) {
  if (!buf || !buf.length) throw err('PARAM_INVALID', '文件为空');
  if (buf.length > MAX_BYTES) throw err('PARAM_INVALID', `文件过大（上限 ${MAX_BYTES / 1024 / 1024}MB）`);
  if (buf.slice(0, 4).toString('latin1') !== '%PDF') {
    throw err('PARAM_INVALID', '只支持 PDF（电子发票请下载 PDF 后上传；图片格式易税识别不稳定）');
  }
  if (!fs.existsSync(UPLOAD_SCRIPT)) throw err('NO_TOOL', `易税上传脚本不存在：${UPLOAD_SCRIPT}`);

  const filePath = path.join(dir, fileName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, buf);
  const relPath = path.relative(APP, filePath);

  // 交给 CDP 脚本完成 OCR + 保存入池
  let res;
  try {
    const r = await new Promise((resolve, reject) => {
      execFileImpl(process.execPath, [UPLOAD_SCRIPT, `--file=${filePath}`], {
        timeout: 180000, encoding: 'utf8', cwd: APP, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      }, (e, stdout, stderr) => {
        if (e) return reject(Object.assign(new Error(e.message), { stdout, stderr }));
        resolve({ stdout, stderr });
      });
    });
    const line = String(r.stdout || '').trim().split('\n').filter(Boolean).pop();
    res = JSON.parse(line);
  } catch (e) {
    // 2026-12-08：子进程失败时 stdout/stderr 常因 process.exit 前未 flush 而全空，
    // 只看这两项会得到「Command failed: ...」这种没有信息的报错 —— 补退码与两侧输出尾巴。
    const tail = (e.stdout || e.stderr) ? String(e.stdout || '').slice(-400) + String(e.stderr || '').slice(-400) : '';
    const detail = [e.code != null ? `退出码 ${e.code}` : '', e.signal ? `信号 ${e.signal}` : '', tail]
      .filter(Boolean).join(' ') || String(e.message || '').slice(-600);
    throw err('YISHUI_UPLOAD_FAILED', '易税识别失败：' + detail);
  }

  if (!res || res.ok !== true) {
    throw err('YISHUI_UPLOAD_FAILED', '易税识别失败：' + ((res && res.error) || '未知原因'));
  }

  const list = (res.invoices || []).filter(x => x.invNo);
  if (!list.length) throw err('YISHUI_UPLOAD_FAILED', '未识别出票号（图片模糊或非发票文件？）');

  const saved = [];
  withWriteTx(db => {
    for (const it of list) {
      const inv = upsertFromOcr(db, {
        invNo: it.invNo, invType: it.invType,
        date: it.billingDate,
        noTax: it.noTax, tax: it.tax, total: it.totalAll,
        buyerName: it.buyer, seller: it.seller,
        sourceType: 'upload',
      });
      linkFile(db, inv.id, { filePath: relPath, mime: 'application/pdf', source: 'manual_upload', ocrResult: it.raw });
      saved.push({ id: inv.id, invNo: it.invNo, created: inv.created, total: it.totalAll, tax: it.tax });
    }
  });
  return { res, saved, filePath, relPath };
}

// ---------------------------------------------------------------- 挂 OA 单据

/**
 * @param {object} opt { oaId, fileName, contentBase64, formType:'normal'|'form', amountYuan, items, date, apply, operator }
 */
async function upload(opt) {
  const oaId = Number(opt.oaId);
  if (!Number.isInteger(oaId) || oaId <= 0) throw err('PARAM_INVALID', 'oaId 非法');

  const doc = withWriteTx(db => db.prepare('SELECT * FROM oa_document WHERE id=?').get(oaId));
  if (!doc) throw err('NOT_FOUND', `单据不存在：${oaId}`);
  if (doc.business_scope !== require('../app/config').load().rules.status.inScopeCode) throw err('PARAM_INVALID', '范围外单据不允许上传');

  const formType = opt.formType === 'form' ? 'form' : 'normal';

  if (formType === 'form') {
    // 2026-11-10 用户第 6 条：金额默认不取单据金额（收工程款单据是结算口径，与凭证里
    // 真正无票入账的成本费用金额不是一回事）。前端先用 form-invoice-plan 推导逐科目金额，
    // 用户确认后按 items 传进来；仍支持单张 amountYuan（手工改金额/兼容旧前端）。
    const formLocal = require('./form_invoice');
    if (Array.isArray(opt.items) && opt.items.length) {
      return await formLocal.create({ body: {
        oaId, items: opt.items, date: opt.date, apply: opt.apply === true, trigger: 'ui', operator: opt.operator || 'web',
      } });
    }
    const cents = opt.amountYuan != null && opt.amountYuan !== ''
      ? Math.round(Number(opt.amountYuan) * 100)
      : Number(doc.amount_cents || 0);
    return await formLocal.create({ body: {
      oaId, amountCents: cents, date: opt.date, apply: opt.apply === true, trigger: 'ui', operator: opt.operator || 'web',
    } });
  }

  const raw = String(opt.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!raw) throw err('PARAM_INVALID', '缺少文件内容（contentBase64）');

  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch (e) { throw err('PARAM_INVALID', 'base64 解码失败'); }

  const apply = opt.apply === true;
  const dir = path.join(UPLOAD_DIR, String(oaId));
  const fileName = safeName(opt.fileName);

  if (!apply) {
    return {
      apply: false, oaId, docNo: doc.doc_no, formType,
      sizeBytes: buf.length,
      willSaveTo: path.relative(APP, path.join(dir, fileName)),
      message: '预演：将上传易税做 OCR 识别并保存入池',
    };
  }

  const rec = await recognizePdf({ buf, dir, fileName });

  /**
   * 跨项目防呆（2026-11-12 用户第 42 条）—— 逐字保留 2.1 的判定：
   * 上传按票号复用已有 invoice（同票不重复建档），但必须拦住「这票已经是别的项目的」。
   * 松岭示例租赁 129 一次多选 3 个 PDF，其中 647/648 是梅园 01-1 已挂过的示例材料材料票，
   * 照样挂上单据，凭证凭空多出 3,158,400 + 29,041,441.40 的票额，易税提交直接失败。
   * 规则：票只要已经挂在**其他账簿**的凭证上，就不允许再挂到本项目单据（宁可报错让人看）。
   */
  const conflicts = [];
  const accepted = [];
  const pendingAuto = withWriteTx(db => {
    for (const s of rec.saved) {
      // vanished 凭证（NCC 已删）不算「已挂过」，否则票永远上不了车
      const others = doc.project ? db.prepare(`SELECT DISTINCT v.book, v.fiscal_year, v.period, v.voucher_no
        FROM invoice_voucher_relation r JOIN ncc_voucher v ON v.id=r.voucher_id
        WHERE r.invoice_id=? AND v.book<>? AND v.vanished_at IS NULL`).all(s.id, doc.project) : [];
      if (others.length) {
        conflicts.push({
          id: s.id, invNo: s.invNo, totalYuan: s.total,
          where: others.map(v => `${v.book} ${String(v.period).padStart(2, '0')}期${v.voucher_no}号`),
        });
      } else {
        accepted.push(s);
      }
    }
    if (conflicts.length && !accepted.length) {
      throw err('INVOICE_BOOK_CONFLICT',
        `这些票已挂在其他项目的凭证上，不能挂到「${doc.doc_no}」：`
        + conflicts.map(c => `${c.invNo}（${c.where.join('、')}）`).join('；'), { conflicts });
    }
    for (const s of accepted) {
      linkOaInvoice(db, oaId, s.id, {
        source: 'manual_upload', confidence: 100, matchedBy: 'upload_ocr', ruleVersion: 'upload-v1',
      });
    }
    logOperation(db, {
      operationType: 'invoice_upload', objectType: 'oa', objectId: String(oaId),
      before: null,
      after: { invoices: accepted, formType, yishuiSaved: !!rec.res.saved, conflicts },
      operator: opt.operator || 'web',
    });
    return prepareAuto(db, doc.project, accepted, opt.operator);
  });

  // 单据挂了票，凭证挂票关系同步补齐（否则凭证详情看不到票号、环节链停在「待上传发票」）。
  // 2.1 调 linkSync.syncByOa；3.0 的等价物是 sync.recalc 只重算这一张单据。
  let vlink = { ok: false, error: null, changed: 0 };
  try {
    const r = require('./sync').recalc({ docIds: [oaId], apply: true });
    vlink = { ok: true, error: null, changed: (r && r.changed) || 0 };
  } catch (e) {
    vlink = { ok: false, error: e.message, changed: 0 };
  }

  // 2026-12-08：票一入易税池就地自动「采集 → 抓明细 → 算抵扣额」（后台，不等下轮同步）
  const auto = autoAfterUpload(pendingAuto);

  return {
    apply: true, oaId, docNo: doc.doc_no, formType, sizeBytes: buf.length, file: rec.relPath,
    ok: true, invoices: accepted, yishuiSaved: !!rec.res.saved,
    conflicts,
    vouchers: vlink,
    auto,
    note: (conflicts.length
      ? `已跳过 ${conflicts.length} 张属于其他项目的票：` + conflicts.map(c => `${c.invNo}（${c.where.join('、')}）`).join('；') + '。'
      : '')
      + (rec.res.saved
        ? '已上传易税并保存入池'
        : '易税已识别但未保存入池（重复上传或接口限频），可稍后在易税「待保存」里确认')
      + '。' + (auto.note || auto.reason)
      + (vlink.ok ? '' : '（凭证挂票关系重算失败：' + vlink.error + '，可在凭证页点「重新核对」）'),
  };
}

// ---------------------------------------------------------------- 挂无流程凭证

/**
 * 无 OA 单据的凭证上传发票（v2.1.40 用户第 22 条；v2.1.41 放行形式发票）
 *
 * 场景：竹溪 09 期 7 号「3 季度借款计息」这类凭证，已经声明「本凭证无流程」，
 * 但用户仍要在它上面补票 —— 旧实现只认单据，于是永远弹「本凭证还没有挂 OA 单据」。
 *
 * 口径（逐字保留 2.1）：
 *   - 只接**已声明无流程**的凭证（没声明就先去声明，别绕过流程闸口）；
 *   - 正式发票照常 OCR 入池；形式发票按本凭证的成本费用分录推导金额；
 *   - 只建「发票 ↔ 凭证」关系（relation_source='manual'，重算/同步不会回收人工关系），
 *     **不造假单据关系**。
 */
async function uploadToVoucher(opt) {
  const vid = Number(opt.voucherId);
  if (!Number.isInteger(vid) || vid <= 0) throw err('PARAM_INVALID', 'voucherId 非法');

  const { v, docs } = withWriteTx(db => ({
    v: db.prepare('SELECT * FROM ncc_voucher WHERE id=?').get(vid),
    docs: db.prepare('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?').all(vid),
  }));
  if (!v) throw err('NOT_FOUND', `凭证不存在：${vid}`);
  if (v.vanished_at != null) throw err('VOUCHER_VANISHED', '该凭证已在 NCC 删除（vanished），不能再上传发票');
  const cfgMod = require('../app/config').load();
  const inScope = ((cfgMod.books && cfgMod.books.books) || []).some(b => b.key === v.book && b.inScope);
  if (!inScope) throw err('PARAM_INVALID', `凭证所属账簿「${v.book}」不在本期范围内`);

  // 2026-12-10（用户 10 期 26）：与 2.1 凭证侧「上传发票」同口径 —— 凭证已挂 OA 单据就按单据走，
  //   不再硬拦。硬拦 = 入口消失（单据已关单时单据侧也没按钮），而「发票跟着单据走」本来就该走单据链路。
  if (docs.length) {
    const oaId = Number(docs[0].oa_id);
    const r = await upload(Object.assign({}, opt, { oaId }));
    return Object.assign({}, r, {
      delegatedFromVoucher: vid, oaId,
      note: `本凭证已挂单据 ${r.docNo || oaId}，票按单据走（发票跟着单据走）；` + (r.note || ''),
    });
  }
  if (Number(v.oa_exempt || 0) !== 1) {
    throw err('PARAM_INVALID', '本凭证没有 OA 单据、也未声明「无流程」；请先点「本凭证无流程」声明后再上传发票');
  }

  if (opt.formType === 'form') {
    // v2.1.41（用户第 23 条）：无单据、已声明「本凭证无流程」、借方是成本费用科目的，
    // 也可以录形式发票 —— 金额按本凭证的成本费用分录推导。
    // 2026-12-10 接通：createForVoucher 已移植（见 localwrite/form_invoice.js），
    // 与 2.1 同口径 —— 只建「发票 ↔ 凭证」关系，不伪造单据关系，不提交 bookKeep。
    const formLocal = require('./form_invoice');
    const items = Array.isArray(opt.items) && opt.items.length ? opt.items
      : (opt.amountYuan != null && opt.amountYuan !== '' ? [{ amountYuan: opt.amountYuan }] : null);
    if (!items) {
      throw err('PARAM_INVALID',
        '无单据凭证的形式发票要按借方成本费用分录逐科目填金额：请先用 GET /api/vouchers/:id/form-invoice-plan '
        + '取预演（items），核对后把 items 传进来');
    }
    return await formLocal.createForVoucher({ body: {
      voucherId: vid, items, date: opt.date, apply: opt.apply === true, trigger: 'ui', operator: opt.operator || 'web',
    } });
  }

  const raw = String(opt.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!raw) throw err('PARAM_INVALID', '缺少文件内容（contentBase64）');
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch (e) { throw err('PARAM_INVALID', 'base64 解码失败'); }

  const apply = opt.apply === true;
  const dir = path.join(UPLOAD_DIR, `voucher_${vid}`);
  const fileName = safeName(opt.fileName);

  if (!apply) {
    return {
      apply: false, voucherId: vid, book: v.book, period: v.period, voucherNo: v.voucher_no,
      sizeBytes: buf.length, willSaveTo: path.relative(APP, path.join(dir, fileName)),
      message: '预演：将上传易税做 OCR 识别，识别出的票只挂本凭证（不建单据关系）',
    };
  }

  const rec = await recognizePdf({ buf, dir, fileName });

  // 跨账簿防呆（与 upload() 同一口径）：票已挂在别的账簿凭证上就不再挂第二次
  const wrongBook = rec.saved.filter(s => withWriteTx(db => db.prepare(`SELECT 1 FROM invoice_voucher_relation r
      JOIN ncc_voucher v ON v.id=r.voucher_id
      WHERE r.invoice_id=? AND v.book<>? LIMIT 1`).get(s.id, v.book)) != null);
  if (wrongBook.length) {
    throw err('INVOICE_BOOK_CONFLICT',
      `这些票已挂在其他项目的凭证上，不能挂到「${v.book} ${v.period}期${v.voucher_no}号」：`
      + wrongBook.map(s => s.invNo).join('、'),
      { conflicts: wrongBook.map(s => ({ id: s.id, invNo: s.invNo })) });
  }

  const ts = now();
  const linked = [];
  const pendingAuto = withWriteTx(db => {
    for (const s of rec.saved) {
      const r = db.prepare(`INSERT INTO invoice_voucher_relation
        (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,writeback_status,created_at,updated_at)
      VALUES (?,?,'manual',100,'voucher_upload','voucher-upload-v1',1,'pending',?,?)
      ON CONFLICT(invoice_id,voucher_id) DO NOTHING`).run(s.id, vid, ts, ts);
      if (r && r.changes) linked.push(s.id);
    }
    logOperation(db, {
      operationType: 'invoice_upload_voucher', objectType: 'voucher', objectId: String(vid),
      before: null, after: { invoices: rec.saved, linked, yishuiSaved: !!rec.res.saved }, operator: opt.operator || 'web',
    });
    return prepareAuto(db, v.book, rec.saved, opt.operator);
  });

  // 2026-12-08：无单据凭证上传的票同样自动「采集 → 抓明细 → 算抵扣额」（项目取凭证所属账簿）
  const auto = autoAfterUpload(pendingAuto);

  return {
    apply: true, ok: true,
    voucherId: vid, book: v.book, period: v.period, voucherNo: v.voucher_no,
    sizeBytes: buf.length, file: rec.relPath,
    invoices: rec.saved, linked, yishuiSaved: !!rec.res.saved,
    auto,
    note: (rec.res.saved ? '已上传易税并保存入池' : '易税已识别但未保存入池（重复上传或接口限频）') +
      '。发票只挂在凭证上（本凭证无单据）。' + (auto.note || auto.reason),
  };
}

module.exports = {
  upload, uploadToVoucher, MAX_BYTES,
  _internal: { recognizePdf, upsertFromOcr, linkFile, linkOaInvoice, prepareAuto, autoAfterUpload, _setExecFileForTest, UPLOAD_SCRIPT },
};
