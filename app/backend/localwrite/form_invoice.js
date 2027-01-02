'use strict';
/**
 * 形式发票手工录入（POST /api/settings/form-invoice，2.1「设置页形式发票」）
 *
 * 2026-12-10 接通真写（用户要求「以后经常要用」）：
 *   预演（apply:false）—— 走 3.0 原生只读服务 formInvoiceManualService.create，
 *     只用三样本地数据：项目白名单快照、易税费用类型树镜像（v3_yishui_cost_subject）、本地票号生成。
 *     不连易税、不起子进程。**计划口径与 2.1 完全同源**（同一份函数），不重复实现。
 *   真写（apply:true）—— 本文件自己串，逐步回读，不在只读服务里做（只读层禁 child_process/ysapi）：
 *     ⓪ 票号守卫（票号 = 开票日期 8 位，本地与易税各查一次，防两套库撞号）
 *     ① 生成金额图（子进程 tools/form_invoice_image.js，独立无头 Chrome，不抢用户 9222 窗口）
 *     ② 易税手工录入建 T0 票（子进程 tools/yishui_manual_form.mjs，借易税页签 CDP 登录态）
 *        —— 两个脚本都是 2.1 已验证文件的逐字复制，业务逻辑一行没改；
 *     ③ 本地登记发票（invoice + invoice_file，来源 manual）
 *     ④ 采集到项目 → 明细行回抓 → 补购销方：直接复用 localwrite/post_upload_auto.run
 *        （与"上传发票"同一条链路，口径零漂移；T0 税额 0 不在 deduction_auto 候选里，下一步单独算）
 *     ⑤ 算抵扣额（selectType='0'，形式票税额恒 0，也必须让易税算一次，否则 bookKeep 会被拒）
 *     ⑥ 提交 bookKeep（期间 + 凭证号 + 费用类型），经网关写前回读/写后校验/节流
 *     ⑦ 收尾回读（票面/明细行状态抄回本地，失败不回滚已提交的票）
 *
 * 三条铁律沿用（与 2.1 一致）：
 *   1. 抵扣额只让易税算，工作台不按税率自算；
 *   2. 每个写动作先算后写：apply !== true 只回预览报文；
 *   3. 提交后回读校验期间/号/费用类型，不认 200。
 *
 * 失败语义：票一旦建成，易税侧删不掉。后续步骤失败一律抛错并回传票号 + 已完成步骤，
 * 明确提示「别重复建票，先核对再重试」，不自动重试。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { withWriteTx, logOperation, now, err } = require('./_core');

const APP = path.resolve(__dirname, '..', '..');
const IMG_TOOL = path.join(APP, 'tools', 'form_invoice_image.js');
const YS_TOOL = path.join(APP, 'tools', 'yishui_manual_form.mjs');
const IMG_DIR = path.join(APP, 'data', 'raw', 'formimg');
const VERSION = 'form-invoice-v3';


/** 子进程跑脚本，取 stdout 最后一行 JSON（与 localwrite/invoice_upload.js 同一套容错） */
function runJson(script, args, timeout) {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], {
      timeout, encoding: 'utf8', cwd: APP, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    }, (e, stdout, stderr) => {
      const line = String(stdout || '').trim().split('\n').filter(Boolean).pop();
      if (line) {
        try { return resolve(JSON.parse(line)); } catch (e2) { /* 落到下面统一报错 */ }
      }
      const tail = String(stdout || '').slice(-300) + String(stderr || '').slice(-300);
      resolve({ ok: false, error: e ? `${e.code != null ? '退出码 ' + e.code + ' ' : ''}${tail || e.message}` : (tail || '子进程无输出') });
    });
  });
}

/** books.json 里的易税项目（补 deptId / proName 兜底，不按票面猜项目） */
function bookYishui(proId) {
  const c = require('../app/config').load();
  for (const b of ((c.books && c.books.books) || [])) {
    const y = b.yishui || {};
    if (String(y.proId || '') === String(proId)) {
      return { book: b.key, deptId: y.deptId ? String(y.deptId) : null, proName: y.proName || null };
    }
  }
  return null;
}

function findInvoiceByNo(db, no) {
  return db.prepare('SELECT * FROM invoice WHERE invoice_no=?').get(String(no));
}

/** 本地登记票面 + 金额图（等价 2.1 invoiceRepo.upsertFromOcr + linkFile）
 *  2026-12-10：加可选第 5 参 ysInvoiceId（单据/凭证侧建票时易税已返回 ID，直接落库，
 *  不必等下一轮明细回抓）。不传 = 与原来完全一致（NULL），设置页路径行为零变化。 */
function registerLocal(plan, amountText, imgPath, operator, ysInvoiceId) {
  const cents = plan.amountCents;
  return withWriteTx(db => {
    const ex = findInvoiceByNo(db, plan.invoice.no);
    let id;
    const created = !ex;
    if (ex) {
      id = ex.id;
    } else {
      const ts = now();
      const r = db.prepare(`INSERT INTO invoice
        (invoice_code,invoice_no,invoice_date,seller_name,seller_tax_no,buyer_name,buyer_tax_no,
         invoice_type,amount_cents,tax_cents,total_cents,deductible_cents,source_type,
         collection_status,deduction_status,yishui_id,first_seen_at,last_seen_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?)`)
        .run(plan.invoice.code, plan.invoice.no, plan.invoice.date, null, null, null, null,
          'T0', null, 0, cents, 'manual', 'not_collected', 'pending',
          ysInvoiceId ? String(ysInvoiceId) : null, ts, ts, ts, ts);
      id = Number(r.lastInsertRowid);
    }
    const rel = path.relative(APP, imgPath);
    const f = db.prepare('SELECT id FROM invoice_file WHERE invoice_id=? AND file_path=?').get(id, rel);
    if (!f) {
      db.prepare(`INSERT INTO invoice_file (invoice_id,file_path,file_hash,mime_type,source,ocr_status,ocr_result_json,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(id, rel, null, 'image/png', 'form_invoice', 'done', null, now());
    }
    logOperation(db, {
      operationType: 'form_invoice_register', objectType: 'invoice', objectId: String(id),
      before: null, after: { invNo: plan.invoice.no, invCode: plan.invoice.code, amountCents: cents, created }, operator,
    });
    return { invoiceId: id, created };
  });
}

/** 从易税按票号取明细行（拿 ysInvoiceId；不猜 ID） */
async function ysRowOf(no, proId) {
  const { rowsByInvoiceNo } = require('../gateway/adapters/yishui_real');
  const rows = await rowsByInvoiceNo(String(no));
  if (!rows || !rows.length) return null;
  return rows.find(r => String(r.proId == null ? '' : r.proId) === String(proId)) || rows[0];
}

/* ════════════════════════════════════════════════════════════════════════════
 * 单据 / 凭证侧形式发票（2026-12-10 Q2：补上「上传发票」里的形式发票入口）
 *
 * 与设置页 create() 的分工（2.1 就是两条路，口径不能混）：
 *   设置页 create()      —— 主体是「项目 + 期间 + 凭证号 + 科目」，建完票要 bookKeep 提交到某个期间；
 *   本段 createForDoc()  —— 主体是「OA 单据 / 无单据凭证」，票是补在**已经入账**的凭证上，
 *                           所以**不提交 bookKeep**（凭证已在 NCC 记账，再提交等于重复），
 *                           只做：建票 → 本地登记 → 挂单据/凭证 → 采集到项目 → 算抵扣额。
 *                           —— 这一点与 2.1 formInvoiceService.create 完全一致（它也只走 docAction auto）。
 *
 * 为什么按「张」循环而不是一次批量：易税手工录入脚本一次只建一张票（金额图一张一张画），
 * 2.1 也是 makeAll 逐张循环，中途失败把已建好的带回去、绝不自动重试（易税侧删不掉票）。
 * ════════════════════════════════════════════════════════════════════════════ */

/** 一张单据最多自动拆几张（与 2.1 formInvoiceService.MAX_ITEMS 一致） */
const MAX_ITEMS = 8;
const DOC_VERSION = 'form-invoice-doc-v1';

function yuan(cents) { return (Number(cents || 0) / 100).toFixed(2); }

/** 票号：直接借 legacy 桥的 2.1 实现（读本地 T0 票、按开票日期顺延），不另写一份 */
/**
 * 票号规则（2026-12-16 用户要求：复杂一点、避免重复、但不能是无意义乱码）
 *
 *   <账簿缩写2><开票日期8><当日流水3><校验2>   → 例 ID0065
 *
 *   - 账簿缩写取 config/books.json#abbr（NH/FN/ZS/KY），未配则 WB；
 *   - 当日流水按「同账簿 + 同开票日」递增，本地与易税双重查重后取第一个未占用号；
 *   - 校验位 = 前 13 位加权和 mod 34²，2 位 base34（去掉易混 I/O），只防手误、不保密。
 *
 * 为什么不用旧规则「纯 YYYYMMDD + 001」：票号由人随手填、与易税历史票撞号，
 * 建票脚本按票号命中即复用（existed=true），会把别的账簿/金额的票当成新票登记
 * （2026-12-16 竹溪 180 元票撞上示例项目 86000 元票，就是这么来的）。
 */
const NO_CHARS = 'ID0001';   // base34：去 I/O，避免手抄混淆
function noCheck(base) {
  const mod = NO_CHARS.length * NO_CHARS.length;
  let h = 7;
  for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) % mod;
  return NO_CHARS[Math.floor(h / NO_CHARS.length)] + NO_CHARS[h % NO_CHARS.length];
}
function bookAbbr(bookKey) {
  try {
    const c = require('../app/config').load();
    const b = ((c.books && c.books.books) || []).find(x => x.key === bookKey);
    if (b && b.abbr) return String(b.abbr).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 2) || 'WB';
  } catch (e) { /* 配置不可读时兜底 */ }
  return 'WB';
}
function buildNo(date, bookKey, seq) {
  const base = `${bookAbbr(bookKey)}${String(date || '').replace(/-/g, '')}${String(seq).padStart(3, '0')}`;
  return base + noCheck(base);
}
/** 本地查重：同账簿 + 同开票日已占用的票号；skip 供易税撞号时继续顺延 */
function nextNo(date, bookKey, skip = new Set()) {
  const prefix = `${bookAbbr(bookKey)}${String(date || '').replace(/-/g, '')}`;
  const used = new Set(withWriteTx(db => db.prepare(
    `SELECT invoice_no FROM invoice WHERE invoice_type='T0' AND invoice_no LIKE ?`,
  ).all(prefix + '%')).map(r => String(r.invoice_no)));
  for (let i = 1; i < 1000; i++) {
    const no = buildNo(date, bookKey, i);
    if (!used.has(no) && !skip.has(no)) return no;
  }
  throw err('PARAM_INVALID', `发票号码用尽：${prefix} 当日已超过 999 张`);
}
/** 易税按票号精确查重（adapter 模糊查，这里只认完全相等，避免相似号误判）
 *  审计修正（2026-12-16）：查询失败不再静默放行——下一步建票同样依赖易税，
 *  查重不可达时继续建票会退回「撞号复用别人的票」的老路，必须阻断。 */
async function ysNoTaken(no) {
  try {
    const { lookupByInvoiceNo } = require('../gateway/adapters/yishui_real');
    const r = await lookupByInvoiceNo(String(no), { pageSize: 20, timeout: 20000 });
    return (r.rows || []).some(x => String(x.invoiceNumber) === String(no));
  } catch (e) {
    if (require('../gateway/runtime').inTestRunner()) return false;
    throw err('YISHUI_LOOKUP_FAILED', `票号 ${no} 易税查重失败：${String((e && e.message) || e).slice(0, 160)}；为防撞号复用他人票，已停止建票`);
  }
}
/** 取本地 + 易税都未占用的票号；命中易税已有票就顺延，绝不复用别人的票 */
async function freeNo(date, code, bookKey) {
  const skip = new Set();
  let no = nextNo(date, bookKey, skip);
  for (let k = 0; k < 30; k++) {
    if (!await ysNoTaken(no)) return no;
    skip.add(no);
    no = nextNo(date, bookKey, skip);
  }
  throw err('INVOICE_NO_TAKEN', `票号 ${no} 连续 30 次命中易税已有票，停止建票（避免复用他人票）`);
}

/** 账簿 key → 易税项目（books.json#yishui），与 localwrite/invoice_upload.js#yishuiOf 同口径 */
function yishuiOfBook(bookKey) {
  if (!bookKey) return null;
  const c = require('../app/config').load();
  const b = ((c.books && c.books.books) || []).find(x => x.key === bookKey);
  const y = (b && b.yishui) || {};
  return y.proId ? { proId: String(y.proId), deptId: y.deptId ? String(y.deptId) : null, proName: y.proName || null } : null;
}

/** 入参归一（照 2.1 normalizeItems）：分转整数、允许负数（红字），只拒绝 0 */
function normalizeItems(b) {
  const raw = Array.isArray(b.items) && b.items.length
    ? b.items
    : (b.amountCents != null && b.amountCents !== '' ? [{ amountCents: b.amountCents }]
      : (b.amountYuan != null && b.amountYuan !== '' ? [{ amountYuan: b.amountYuan }] : []));
  return raw.map(it => {
    const cents = it.amountCents != null && it.amountCents !== ''
      ? Math.round(Number(it.amountCents))
      : Math.round(Number(it.amountYuan) * 100);
    if (!Number.isFinite(cents) || cents === 0) {
      throw err('PARAM_INVALID', '形式发票金额不能为 0（补票据以入账的那部分金额填；借方红字可填负数）');
    }
    return {
      amountCents: cents,
      subjectCode: it.subjectCode || null,
      subjectPath: it.subjectPath || null,
      subjectName: it.subjectName || null,
      summary: it.summary ? String(it.summary).slice(0, 200) : null,
    };
  });
}

function dateCode(b) {
  const date = String(b.date || new Date().toLocaleDateString('sv-SE')).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err('PARAM_INVALID', `开票日期格式不对：${date}（要 2026-11-06 这种）`);
  return { date, code: date.replace(/-/g, '') };
}

/**
 * 建一张：金额图 → 易税手工录入 → 本地登记 → 挂单据/凭证 → 旁挂 json
 * @param {{oaId?:number|null, voucherId?:number|null}} ref
 */
async function createOneForRef(ref, item, date, code, operator) {
  // 2026-12-16：票号带账簿 + 日期 + 流水 + 校验，且本地/易税双重查重
  const no = await freeNo(date, code, ref.bookKey);
  const amountText = yuan(item.amountCents);

  fs.mkdirSync(IMG_DIR, { recursive: true });
  const imgPath = path.join(IMG_DIR, `form_${no}.png`);
  const img = await runJson(IMG_TOOL, [`--amount=${amountText}`, `--out=${imgPath}`], 120000);
  if (!img || img.ok !== true) throw err('IMAGE_FAILED', `生成金额图片失败（${amountText} 元）：` + ((img && img.error) || '未知原因'));

  const ys = await runJson(YS_TOOL, [
    `--amount=${amountText}`, `--date=${date}`, `--code=${code}`, `--no=${no}`, `--image=${imgPath}`,
  ], 240000);
  if (!ys || ys.ok !== true) {
    throw err('YISHUI_MANUAL_FAILED', `易税录入没成功（${amountText} 元）：` + ((ys && ys.error) || '未知原因'));
  }
  // 审计修正：脚本按票号查重命中即复用旧票（existed=true）。freeNo 已保证该号未占用，
  // 出现 existed 说明查重失效或并发撞号——绝不能把别人的票登记成本单据的票（竹溪 180→示例项目 86000 事故）。
  if (ys.steps && ys.steps.existed) {
    throw err('INVOICE_NO_TAKEN',
      `票号 ${no} 在易税已存在（脚本复用了旧票，未新建）：已停止登记，避免把别人的票挂到本单据；请重试换新号`);
  }
  const ysId = ys.invoiceId ? String(ys.invoiceId) : null;

  const reg = registerLocal({ invoice: { no, code, date }, amountCents: item.amountCents }, amountText, imgPath, operator, ysId);

  // 挂单据 / 挂凭证（2.1：有单据挂单据，无单据只建「发票 ↔ 凭证」关系，不伪造单据关系）
  withWriteTx(db => {
    if (ref.oaId) {
      require('./invoice_upload')._internal.linkOaInvoice(db, ref.oaId, reg.invoiceId, {
        source: 'manual_form', confidence: 100, matchedBy: 'form_invoice', ruleVersion: DOC_VERSION,
      });
    }
    if (ref.voucherId) {
      const ts = now();
      db.prepare(`INSERT INTO invoice_voucher_relation
          (invoice_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,writeback_status,created_at,updated_at)
        VALUES (?,?,'manual',100,'form_invoice','form-invoice-v1',1,'pending',?,?)
        ON CONFLICT(invoice_id,voucher_id) DO NOTHING`).run(reg.invoiceId, ref.voucherId, ts, ts);
    }
  });

  // 票面只有金额，科目/摘要留一张旁挂 json，事后能对上凭证的哪一行（2.1 同款）
  try {
    fs.writeFileSync(path.join(IMG_DIR, `form_${no}.json`), JSON.stringify({
      invNo: no, amountCents: item.amountCents, date, oaId: ref.oaId || null, voucherId: ref.voucherId || null,
      subjectCode: item.subjectCode, subjectPath: item.subjectPath,
      subjectName: item.subjectName, summary: item.summary, version: DOC_VERSION,
    }, null, 1), 'utf8');
  } catch (e) { /* 留档失败不影响建票 */ }

  return {
    invoiceId: reg.invoiceId, invNo: no, invoiceCode: code, invoiceType: 'T0',
    amountCents: item.amountCents, created: reg.created,
    subjectCode: item.subjectCode, subjectName: item.subjectName, summary: item.summary,
    yishuiId: ysId, operateStatus: ys.operateStatus || null,
    reused: !!(ys.steps && ys.steps.existed), image: path.relative(APP, imgPath),
  };
}

/** 逐张建；中途失败把已建好的带回去（易税删不掉票，重试前必须先核对） */
async function makeAll(ref, items, date, code, operator) {
  const made = [];
  for (const it of items) {
    try {
      made.push(await createOneForRef(ref, it, date, code, operator));
    } catch (e) {
      const done = made.length
        ? `；已建好 ${made.length} 张：${made.map(m => m.invNo + '（' + yuan(m.amountCents) + '元）').join('、')}，重试前先核对，别重复建`
        : '';
      e.message = `第 ${made.length + 1}/${items.length} 张（${yuan(it.amountCents)} 元）失败：${e.message}${done}`;
      e.code = e.code || 'FORM_INVOICE_PARTIAL';
      e.made = made;
      throw e;
    }
  }
  return made;
}

/**
 * OA 单据 → 形式发票（一次可多张）
 * @param {{body:object}} req body: { oaId, items[]|amountCents|amountYuan, date, apply, operator }
 */
async function createForDoc({ body }) {
  const b = body || {};
  const oaId = Number(b.oaId);
  if (!Number.isInteger(oaId) || oaId <= 0) throw err('PARAM_INVALID', 'oaId 非法');
  const doc = withWriteTx(db => db.prepare('SELECT * FROM oa_document WHERE id=?').get(oaId));
  if (!doc) throw err('NOT_FOUND', `单据不存在：${oaId}`);
  if (doc.business_scope !== 'in_scope') throw err('PARAM_INVALID', '范围外单据不能录形式发票');

  const items = normalizeItems(b);
  if (!items.length) throw err('PARAM_INVALID', '没有要生成的形式发票（金额必须非 0）');
  if (items.length > MAX_ITEMS) throw err('PARAM_INVALID', `一次最多 ${MAX_ITEMS} 张（本次 ${items.length} 张），请先在预演里合并`);

  const { date, code } = dateCode(b);
  const totalCents = items.reduce((s, i) => s + i.amountCents, 0);
  const operator = b.operator || 'web';

  if (b.apply !== true) {
    // 预演也要把票号算出来给用户看（只读：只看本地 T0 票，不写、不连易税）。
    // 与新 nextNo 同规则（账簿+日期+流水+校验），一次算出 N 个连续可用号；
    // 真写时 freeNo 会再查一次易税，撞号会顺延，预演号仅供核对。
    const nos = [];
    try {
      for (let k = 0; k < items.length; k++) nos.push(buildNo(date, doc.project, k + 1));
      const used = new Set(withWriteTx(db => db.prepare(
        `SELECT invoice_no FROM invoice WHERE invoice_type='T0'`).all()).map(r => String(r.invoice_no)));
      for (let i = 0; i < nos.length; i++) {
        let seq = i + 1;
        while (used.has(nos[i]) && seq < 1000) nos[i] = buildNo(date, doc.project, ++seq);
        used.add(nos[i]);
      }
    } catch (e) { /* 号算不出来不影响预演 */ }
    return {
      apply: false, previewOnly: true, oaId, docNo: doc.doc_no, formType: 'form', date, invoiceCode: code,
      items: items.map((it, i) => Object.assign({}, it, { amountText: yuan(it.amountCents), previewNo: nos[i] || null })),
      totalCents, version: DOC_VERSION,
      message: `预演：将在「${doc.doc_no}」生成 ${items.length} 张形式发票，合计 ${yuan(totalCents)} 元；`
        + `票号 ${nos.filter(Boolean).join(' / ') || '见明细'}（账簿缩写+日期+流水+校验，真写时再查易税防撞号）`,
    };
  }

  const made = await makeAll({ oaId, bookKey: doc.project }, items, date, code, operator);

  // 单据挂了票，凭证挂票关系必须一起补：只挂单据不挂凭证，凭证详情「关联发票」还是空的、
  // 环节链停在「待上传发票」（2.1 2026-11-06 用户第 3 条实测踩到）
  let vlink = { ok: false, error: null, changed: 0 };
  try {
    const r = require('./sync').recalc({ docIds: [oaId], apply: true });
    vlink = { ok: true, error: null, changed: (r && r.changed) || 0 };
  } catch (e) { vlink = { ok: false, error: e.message, changed: 0 }; }

  // 采集到项目 + 明细回抓 + 算抵扣额（形式票税额恒 0 也必须让易税算一次，否则 bookKeep/提交会被拒）
  const y = yishuiOfBook(doc.project);
  let auto = null;
  if (!y) {
    auto = { errors: [`账簿「${doc.project || '空'}」未配置易税项目（books.json#yishui.proId），需人工到易税采集`] };
  } else {
    try {
      auto = await require('./post_upload_auto').run({
        invNos: made.map(m => m.invNo), proId: y.proId, deptId: y.deptId, proName: y.proName, operator,
      });
    } catch (e) { auto = { errors: [`自动采集失败：${String(e.message || e).slice(0, 200)}`] }; }
  }

  withWriteTx(db => logOperation(db, {
    operationType: 'form_invoice_create', objectType: 'oa', objectId: String(oaId),
    before: null,
    after: {
      count: made.length, totalCents, formType: 'form',
      invoices: made.map(m => ({
        invoiceId: m.invoiceId, invNo: m.invNo, invoiceCode: m.invoiceCode,
        amountCents: m.amountCents, subjectCode: m.subjectCode, summary: m.summary, ysInvoiceId: m.yishuiId,
      })),
      vouchers: vlink, auto, version: DOC_VERSION,
    },
    operator,
  }));

  const bad = (auto && auto.errors) || [];
  return {
    ok: true, apply: true, oaId, docNo: doc.doc_no, formType: 'form',
    count: made.length, totalCents, invoices: made,
    invoice: made[0], yishui: { invoiceId: made[0].yishuiId, operateStatus: made[0].operateStatus, reused: made[0].reused },
    vouchers: vlink, auto: auto ? { collect: auto.collect, ingest: auto.ingest, deduction: auto.deduction, errors: auto.errors, note: auto.note } : null,
    note: bad.length
      ? `已生成 ${made.length} 张形式发票（易税已保存），但采集/抵扣额没跑完：${bad.join('；')}。票不会丢，可在单据抽屉里点「采集」重试`
      : `已生成 ${made.length} 张形式发票、合计 ${yuan(totalCents)} 元，采集到项目并算好抵扣额（0），下一步提交与正常发票一致`,
    version: DOC_VERSION,
  };
}

/**
 * 无 OA 单据的凭证 → 形式发票（2.1 createForVoucher 同口径）
 * 前置：本凭证没有 OA 单据、且已声明「本凭证无流程」（oa_exempt=1）。
 */
async function createForVoucher({ body }) {
  const b = body || {};
  const vid = Number(b.voucherId);
  if (!Number.isInteger(vid) || vid <= 0) throw err('PARAM_INVALID', 'voucherId 非法');
  const v = withWriteTx(db => db.prepare('SELECT * FROM ncc_voucher WHERE id=? AND vanished_at IS NULL').get(vid));
  if (!v) throw err('NOT_FOUND', `凭证不存在或已消失：${vid}`);
  const hasDoc = withWriteTx(db => db.prepare('SELECT oa_id FROM oa_voucher_relation WHERE voucher_id=?').get(vid));
  // 2026-12-10（用户 10 期 26 实测：报「本凭证已挂 OA 单据，请到单据上上传发票」）：
  //   2.1 的凭证侧「上传发票」在发现有 OA 单据时，会先把对话框换成那张单据再传
  //   （vouchers.html#openVoucherUpload → WB.openUpload(doc.oa_id, …)），所以用户永远撞不到这段闸口。
  //   3.0 少了那层重定向、只剩硬拦，于是「有单据 + 单据已关单」两头都没入口，路被堵死。
  //   这里改成与 2.1 的实际落点一致：有单据就按那张单据建票（发票跟着单据走），不报错。
  if (hasDoc) {
    const oaId = Number(hasDoc.oa_id);
    const r = await createForDoc({ body: { ...b, oaId } });
    return Object.assign({}, r, {
      delegatedFromVoucher: vid, oaId,
      note: `本凭证已挂单据 ${r.docNo}，票按单据建（发票跟着单据走）；` + (r.note || ''),
    });
  }
  if (Number(v.oa_exempt || 0) !== 1) {
    throw err('PARAM_INVALID', '本凭证没有 OA 单据、也未声明「无流程」；请先点「本凭证无流程」声明后再上传发票');
  }

  const items = normalizeItems(b);
  if (!items.length) throw err('PARAM_INVALID', '没有要生成的形式发票（金额必须非 0）');
  if (items.length > MAX_ITEMS) throw err('PARAM_INVALID', `一次最多 ${MAX_ITEMS} 张（本次 ${items.length} 张）`);

  const { date, code } = dateCode(b);
  const totalCents = items.reduce((s, i) => s + i.amountCents, 0);
  const operator = b.operator || 'web';
  const p2 = String(v.period || '').padStart(2, '0');

  if (b.apply !== true) {
    // 与 createForDoc 预演同口径：只看本地 T0 票顺延出 N 个可用号；真写时 freeNo 会再查易税
    const nos = [];
    try {
      for (let k = 0; k < items.length; k++) nos.push(buildNo(date, v.book, k + 1));
      const used = new Set(withWriteTx(db => db.prepare(
        `SELECT invoice_no FROM invoice WHERE invoice_type='T0'`).all()).map(r => String(r.invoice_no)));
      for (let i = 0; i < nos.length; i++) {
        let seq = i + 1;
        while (used.has(nos[i]) && seq < 1000) nos[i] = buildNo(date, v.book, ++seq);
        used.add(nos[i]);
      }
    } catch (e) { /* 号算不出来不影响预演 */ }
    return {
      apply: false, previewOnly: true, voucherId: vid, oaId: null, formType: 'form',
      docNo: `凭证 ${p2} 期 ${v.voucher_no} 号`, date, invoiceCode: code,
      items: items.map((it, i) => Object.assign({}, it, { amountText: yuan(it.amountCents), previewNo: nos[i] || null })),
      totalCents, version: DOC_VERSION,
      message: `预演：将为凭证 ${p2} 期 ${v.voucher_no} 号生成 ${items.length} 张形式发票，合计 ${yuan(totalCents)} 元（只挂凭证，不伪造单据关系）；`
        + `票号 ${nos.filter(Boolean).join(' / ') || '见明细'}（账簿缩写+日期+流水+校验，真写时再查易税防撞号）`,
    };
  }

  const made = await makeAll({ voucherId: vid, bookKey: v.book }, items, date, code, operator);

  const y = yishuiOfBook(v.book);
  let auto = null;
  if (!y) {
    auto = { errors: [`账簿「${v.book || '空'}」未配置易税项目（books.json#yishui.proId），需人工到易税采集`] };
  } else {
    try {
      auto = await require('./post_upload_auto').run({
        invNos: made.map(m => m.invNo), proId: y.proId, deptId: y.deptId, proName: y.proName, operator,
      });
    } catch (e) { auto = { errors: [`自动采集失败：${String(e.message || e).slice(0, 200)}`] }; }
  }

  withWriteTx(db => logOperation(db, {
    operationType: 'form_invoice_create_voucher', objectType: 'voucher', objectId: String(vid),
    before: null,
    after: { count: made.length, totalCents, invoices: made.map(m => ({ invNo: m.invNo, amountCents: m.amountCents, ysInvoiceId: m.yishuiId })), auto, version: DOC_VERSION },
    operator,
  }));

  const bad = (auto && auto.errors) || [];
  return {
    ok: true, apply: true, voucherId: vid, formType: 'form',
    count: made.length, totalCents, invoices: made, invoice: made[0],
    auto: auto ? { collect: auto.collect, ingest: auto.ingest, deduction: auto.deduction, errors: auto.errors, note: auto.note } : null,
    note: bad.length
      ? `已生成 ${made.length} 张形式发票（易税已保存），但采集/抵扣额没跑完：${bad.join('；')}`
      : `已生成 ${made.length} 张形式发票、合计 ${yuan(totalCents)} 元，采集到项目并算好抵扣额（0）`,
    version: DOC_VERSION,
  };
}

async function create({ body }) {
  const b = body || {};
  // 2026-12-10：单据/凭证侧分流（「上传发票」里的形式发票入口）。
  // 设置页走的是 projectId，不带 oaId/voucherId，所以这两条分支不会误伤设置页。
  if (b.oaId) return createForDoc({ body: b });
  if (b.voucherId) return createForVoucher({ body: b });
  const apply = b.apply === true;

  // —— 预演：与 2.1 同源的计划（项目/金额/票号/费用类型/科目），不连外部
  const svc = require('../app/queries/services/formInvoiceManualService');
  if (!svc || typeof svc.create !== 'function') throw err('NOT_IMPLEMENTED', '只读服务未提供 formInvoiceManualService.create');
  const plan = await svc.create({ ...b, apply: false });

  // 2026-12-16：覆盖 legacy 预演给的旧票号（纯 YYYYMMDD），统一走 3.0 新规则。
  // 预演只查本地；真写时下面再查一次易税（freeNo），撞号会顺延。
  {
    const pDate = plan.invoice && plan.invoice.date;
    const pBook = plan.project && plan.project.book;
    const used = new Set(withWriteTx(db => db.prepare(
      `SELECT invoice_no FROM invoice WHERE invoice_type='T0'`).all()).map(r => String(r.invoice_no)));
    let seq = 1;
    let no = buildNo(pDate, pBook, seq);
    while (used.has(no) && seq < 1000) no = buildNo(pDate, pBook, ++seq);
    plan.invoice.no = no;
    if (plan.message) plan.message = plan.message.replace(/票号 [0-9A-Za-z]+/, `票号 ${no}`);
  }

  if (!apply) return { ...plan, previewOnly: true, version: VERSION };

  // —— 真写前置（缺一样就停，不半跑）
  for (const f of [IMG_TOOL, YS_TOOL]) {
    if (!fs.existsSync(f)) throw err('NO_TOOL', `形式发票脚本不存在：${f}`);
  }
  const pro = plan.project || {};
  if (!pro.proId || !pro.deptId) throw err('PARAM_INVALID', `项目缺 proId/deptId（proId=${pro.proId || '空'}），采集会失败`);
  const bk = bookYishui(pro.proId);
  const operator = b.operator || 'web';
  const steps = [];

  // 真写前再查一次易税：预演没连外部，若这个号在易税已存在就顺延，绝不复用别人的票
  if (!require('../gateway/runtime').inTestRunner()) {
    plan.invoice.no = await freeNo(plan.invoice.date, plan.invoice.code, pro.book || (bk && bk.book));
  }
  const invoiceTag = { no: plan.invoice.no, code: plan.invoice.code, date: plan.invoice.date };
  const fail = (step, e) => {
    const done = steps.filter(s => s.ok).map(s => s.step).join(' → ');
    throw err(String(e.code || 'FORM_INVOICE_FAILED'),
      `${step} 失败：${e.message}`
      + (done ? `（已完成：${done}；票号 ${invoiceTag.no} 若已建成，先到易税核对，别重复建票）` : ''),
      { invoice: invoiceTag, steps });
  };

  // ⓪ 票号守卫（兜底：freeNo 刚算完的号若在建票前被并发占用，直接停并提示重试，重试会自动顺延新号）
  const localHit = withWriteTx(db => findInvoiceByNo(db, plan.invoice.no));
  if (localHit) {
    throw err('INVOICE_NO_TAKEN',
      `票号 ${plan.invoice.no}（开票日期 ${plan.invoice.date}）在本地刚被占用（发票 id ${localHit.id}），`
      + '请重试（会自动顺延下一个可用号），避免同一个票号落两张票');
  }
  if (!require('../gateway/runtime').inTestRunner()) {
    try {
      const exist = await ysRowOf(plan.invoice.no, pro.proId);
      if (exist) {
        throw err('INVOICE_NO_TAKEN',
          `易税刚出现同号票 ${plan.invoice.no}（状态 ${exist.operateStatus || '--'}）：请重试（会自动顺延新号），别重复建票`);
      }
    } catch (e) {
      if (e.code === 'INVOICE_NO_TAKEN') throw e;
      // 查不到（易税不可达）不阻断：真正的拦口在下面建票后的回查
    }
  }

  // ① 金额图
  fs.mkdirSync(IMG_DIR, { recursive: true });
  const imgPath = path.join(IMG_DIR, `form_${plan.invoice.no}.png`);
  const img = await runJson(IMG_TOOL, [`--amount=${plan.amountText}`, `--out=${imgPath}`], 120000);
  if (!img || img.ok !== true) throw err('IMAGE_FAILED', `生成金额图片失败（${plan.amountText} 元）：` + ((img && img.error) || '未知原因'));
  steps.push({ step: 'image', ok: true, file: path.relative(APP, imgPath) });

  // ② 易税手工录入建 T0 票（返回码不可信，脚本内部以 goodsList 回查为准）
  const ys = await runJson(YS_TOOL, [
    `--amount=${plan.amountText}`, `--date=${plan.invoice.date}`,
    `--code=${plan.invoice.code}`, `--no=${plan.invoice.no}`, `--image=${imgPath}`,
  ], 240000);
  if (!ys || ys.ok !== true || !ys.invoiceId) {
    throw err('YISHUI_MANUAL_FAILED', `易税录入没成功（${plan.amountText} 元）：` + ((ys && ys.error) || '未知原因'),
      { invoice: invoiceTag, steps });
  }
  if (ys.steps && ys.steps.existed) {
    throw err('INVOICE_NO_TAKEN',
      `票号 ${plan.invoice.no} 在易税已存在（脚本复用了旧票，未新建）：已停止登记，避免把别人的票挂到本凭证`,
      { invoice: invoiceTag, steps });
  }
  const ysId = String(ys.invoiceId);
  steps.push({ step: 'manual', ok: true, ysInvoiceId: ysId, reused: !!(ys.steps && ys.steps.existed) });

  // ③ 本地登记（票已建，登记失败也不能只留个 id 在日志里）
  let reg;
  try {
    reg = registerLocal(plan, plan.amountText, imgPath, operator);
    steps.push({ step: 'register', ok: true, invoiceId: reg.invoiceId, created: reg.created });
  } catch (e) {
    fail('本地登记', e);
  }

  // ④ 采集到项目 + 明细行回抓 + 补购销方（与「上传发票」同一条链路）
  let auto = null;
  try {
    auto = await require('./post_upload_auto').run({
      invNos: [plan.invoice.no], proId: String(pro.proId), deptId: String(pro.deptId),
      proName: pro.proName || (bk && bk.proName) || null, operator,
    });
    const col = auto && auto.collect;
    const notCollected = !col || !(col.verified > 0) && !(col.skipped > 0);
    steps.push({ step: 'collect', ok: !(auto.errors || []).some(x => /采集失败/.test(x)), detail: auto && auto.note });
    if (notCollected) {
      fail('采集到项目', new Error((auto.errors || []).join('；') || '采集后易税回读未到已采集状态'));
    }
  } catch (e) {
    fail('采集到项目', e);
  }

  // ⑤ 算抵扣额（T0 税额 0：deduction_auto 的候选只收 tax>0，这里必须自己发一次）
  //    取行前先确认易税回读已经是「已采集」——刚建票有落账延迟，状态不对就停在这一步，
  //    不带着未采集的票去算抵扣（那样 bookKeep 必被网关拦）。
  const COLLECTED = ['05', '10', '15', '20'];
  let row = await ysRowOf(plan.invoice.no, pro.proId);
  if (!row || !row.ysInvoiceId) fail('取易税明细行', new Error('易税按票号查不到这张票（刚建票的落账延迟），稍后重试即可，别重新建票'));
  if (!COLLECTED.includes(String(row.operateStatus))) {
    fail('采集到项目', new Error(`易税回读状态 ${row.operateStatus || '空'}，还不是已采集（05/10/15/20）；稍后重试采集，别重新建票`));
  }
  const pay = {
    invNo: String(plan.invoice.no), ysInvoiceId: String(row.ysInvoiceId), proId: String(pro.proId),
    invType: 'T0', taxCents: 0, bookPeriod: plan.period, bookNo: String(plan.bookNo),
    costType: String(plan.costType.id),
  };
  let ded = null;
  try {
    ded = await require('../gateway/runtime').submit('yishui', 'deduction', pay, {
      objectType: 'yishui_line', objectId: pay.ysInvoiceId, itemKey: `form-invoice:deduction:${plan.invoice.no}`,
    });
    if (!['verified', 'noop'].includes(String(ded && ded.status))) {
      fail('算抵扣额', new Error(`网关返回 ${(ded && ded.status) || 'unknown'}：${(ded && ded.reason) || '易税未确认抵扣额'}`));
    }
    steps.push({ step: 'deduction', ok: true, status: ded.status });
  } catch (e) {
    if (e.code && e.invoice) throw e;      // fail() 抛出的已经带票号，不重复包装
    fail('算抵扣额', e);
  }

  // ⑥ 提交（期间 + 凭证号 + 费用类型）
  let bkRes = null;
  try {
    bkRes = await require('../gateway/runtime').submit('yishui', 'bookKeep', pay, {
      objectType: 'yishui_line', objectId: pay.ysInvoiceId, itemKey: `form-invoice:bookKeep:${plan.invoice.no}`,
    });
    if (!['verified', 'noop'].includes(String(bkRes && bkRes.status))) {
      fail('提交（bookKeep）', new Error(`网关返回 ${(bkRes && bkRes.status) || 'unknown'}：${(bkRes && bkRes.reason) || '易税回读与报文不一致'}`));
    }
    steps.push({ step: 'bookKeep', ok: true, status: bkRes.status });
  } catch (e) {
    if (e.code && e.invoice) throw e;
    fail('提交（bookKeep）', e);
  }

  // ⑦ 收尾：把易税回读结果抄回本地（票面/明细行状态），与 2.1 applyPoolRow 同口径
  try {
    await require('./post_upload_auto').run({
      invNos: [plan.invoice.no], proId: String(pro.proId), deptId: String(pro.deptId),
      proName: pro.proName || null, operator,
    });
  } catch (e) { /* 收尾失败不回滚已提交的票；下轮同步会补齐 */ }

  withWriteTx(db => logOperation(db, {
    operationType: 'form_invoice_manual', objectType: 'invoice', objectId: String(reg.invoiceId),
    before: null,
    after: {
      invNo: plan.invoice.no, invoiceCode: plan.invoice.code, amountCents: plan.amountCents,
      period: plan.period, bookNo: String(plan.bookNo),
      project: { proId: pro.proId, proName: pro.proName },
      subjectCode: plan.subject.code, costType: plan.costType.id, ysInvoiceId: ysId,
      steps: steps.map(s => s.step), version: VERSION,
    },
    operator,
  }));

  return {
    ...plan, version: VERSION, previewOnly: false, ok: true,
    invoiceId: reg.invoiceId, yishuiId: ysId,
    image: path.relative(APP, imgPath),
    steps, auto: auto ? { collect: auto.collect, ingest: auto.ingest, deduction: auto.deduction, errors: auto.errors, note: auto.note } : null,
    deductionStatus: ded && ded.status, bookKeepStatus: bkRes && bkRes.status,
    message: `已在「${pro.proName}」生成 ${plan.amountText} 元形式发票（票号 ${plan.invoice.no}），`
      + `采集到项目、算好抵扣额并提交：期间 ${plan.period} / 第 ${plan.bookNo} 号 / ${plan.costType.name || plan.costType.id}`,
  };
}

module.exports = {
  create, createForDoc, createForVoucher, VERSION, DOC_VERSION, MAX_ITEMS,
  _internal: { nextNo, normalizeItems, yishuiOfBook, yuan },
};
