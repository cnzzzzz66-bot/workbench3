'use strict';
/**
 * sync.daily —— 每日抓取同步（OA / 易税 / NCC）在 3.0 独立实现（P8，2026-12-03）
 *
 * 用户裁决（2026-12-03）：「不要再提并行期，所有功能在 3.0 独立实现」。本模块因此：
 *   - 不再以「并行期由 2.1 执行」为由拒绝，直接承载 POST /api/sync/daily 的真实抓取与写库；
 *   - 不再依赖 2.1 的 services/syncService.js，逻辑按其原文等价移植（逐段注明对应关系）；
 *   - 底层抓取脚本一律复用 backend/fetchers/v1/*（3.0 自己的副本，不重写协议）：
 *       OA   ：tools/fetch_oa_myflow.js（2026-12-03 从 2.1 tools/ 原样复制，字节一致）
 *              + fetchers/v1/oa_form_fetch.js / oa_units_fetch.js（定向补抓）
 *       易税 ：fetchers/v1/yishui_invdetail.mjs
 *       NCC  ：fetchers/v1/ncc_pk_sync.js + ncc_cards_fill.js
 *
 * 等价移植对象：
 *   legacy/v2_workbench2/backend/services/syncService.js#syncOa / syncYishui / syncNcc / detectVanished
 *   legacy/v2_workbench2/backend/normalizers/{oa,invoice,ncc}.js
 *   legacy/v2_workbench2/backend/repositories/{oaRepo,invoiceRepo,voucherRepo,auditRepo,guard}.js
 *   legacy/v2_workbench2/backend/controllers/sync.js#daily（逐源执行 + 逐源计时 + 一路失败不影响其它路）
 *   legacy/v2_workbench2/backend/services/relationService.js#linkByDocNo（易税报账单号 ↔ OA 单号）
 *
 * 铁律（与任务书 §1 逐条对应）：
 *   1. 默认 dry-run：不传 apply 或 apply!==true → 只做本地预检（读快照/读表计数），不起子进程、不连外部、
 *      不写库。真正抓取必须 apply===true，且必须显式给出 sources（不勾的数据源不会被访问）。
 *   2. 熔断：抓取 0 行 → EMPTY_UNEXPECTED；本次条数较库内基线缩水 > 50% 且基线 ≥ 20 → SHRINK_SUSPECT。
 *      两条都拒绝写库，并把中文原因原样抛出，不吞细节。
 *   3. 写库走 localwrite/_core.js#withWriteTx（独立可写连接），审计写 operation_log；批次写 fetch_run
 *      （3.0 已有批次表，不新建表），原始报文写 raw_source_record（按 source_id+hash 去重）。
 *   4. 逐源执行 + 逐源计时：一个源失败只记在该源名下，其余源照常返回（2.1 2026-11-05 的既定行为）。
 *   5. 收尾调用 localwrite/sync.js#recalcAfterDailySync(docIds)：docIds 取「本次 OA 新增/变更的单据」
 *      与「易税本次新建了报账单号关联的单据」的并集；某路确实没有产生单据变化时，在返回体
 *      recalc.note 里明确写原因，不静默跳过。
 *   6. 人工层永不被覆盖：oa_document.needs_invoice_final / processing_status / next_action 不写；
 *      invoice.deduction_status='confirmed' 的票不改抵扣额；ncc_voucher 的 oa_exempt / manual_closed /
 *      oa_gap_* 不碰。
 *
 * 与任务书 / 2.1 的刻意差异（均已在报告 reports/sync_daily_实现_20261203.md 单列）：
 *   A. 路由接入方式：任务书说「在 localwrite/index.js 登记后 dispatch.js 第 89 行会自动命中」，
 *      实测不成立——该行的条件是 route.spec.target==='wb'，而 routes.js 里 /api/sync/daily 是
 *      target:'oa'，永远不会命中。因此改为 dispatch.js 里加一条专项分支（与 /api/v3/recalc 同一写法），
 *      条件包含「body.sources 为非空数组」：既保证前端一定会带勾选，也让共享测试
 *      tests/api/write403.test.js 的 {apply:true} 请求继续落回 writeDenied 403（该测试文件不允许改，
 *      更不能让它变成一次真实抓取的入口）。index.js 的 TABLE 仍按任务书登记，供路由归属查询。
 *   B. OA 金额：2.1 normalizers/oa.js 是「表单优先、标题兜底」；3.0 现行裁决（oa-amount.json，
 *      2026-11-26 11:45 + 13:38）是「标题优先、表单兜底，按单据种类覆盖」。本模块直接调用
 *      3.0 domain/rules/oaAmount.js#amountOf，与 3.0 读模型同一口径，避免同步写进去的金额
 *      与页面现算的金额两套值。
 *   C. yishui_invoice 表不写：3.0 这张表的字段（seller_tax_no / register_status / collect_status）
 *      来自易税「进项票台账」另一路数据，invdetail 输出里没有销方税号；用本路数据覆盖会把
 *      现有 871 行的销方税号/登记状态清空（invoice-match 的普通票口径要求销方税号，会直接断链）。
 *      2.1 的 syncYishui 本来也只写 invoice + yishui_invoice_line，不写这张镜像表。对应地，
 *      3.0 的 `invoice` 表（票面聚合）本模块照 2.1 invoiceRepo.upsertInvoices 的字段口径 upsert。
 *   D. 新增 linkByDocNo（2.1 在 daily 里紧接易税同步执行）：不做的后果是「新票入库但挂不到单据」，
 *      工作台仍显示待补票（2.1 2026-11-05 踩过的坑）。只写 oa_invoice_relation，不碰凭证关联，
 *      属任务书 §6「可选」范围内的增值步骤，已单独标注。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { spawnSync, spawn } = require('node:child_process');

const { cfg, withWriteTx, now, logOperation, err } = require('./_core');
const dbm = require('../repo/db');
const classify = require('../domain/rules/processClassify');
const oaAmount = require('../domain/rules/oaAmount');
const costAttribution = require('../domain/rules/costAttribution');
const runtime = require('../gateway/runtime');

const VERSION = 'sync-daily-v3';
const SOURCES = ['oa', 'yishui', 'ncc'];
const LABEL = { oa: 'OA 办公系统', yishui: '易税平台', ncc: 'NCC 用友' };
/** 单账簿消失比例阈值（2.1 syncService.js#VANISH_RATIO_LIMIT）：超过视为抓取不完整，不误标整簿 */
const VANISH_RATIO_LIMIT = 0.25;
/** 子进程超时（2.1 同值：易税 15 分钟 / OA 10 分钟 / NCC 索引 10 分钟 / 卡片 15 分钟） */
const TIMEOUT = { yishui: 900000, oa: 600000, oaFill: 420000, nccIndex: 600000, nccCards: 900000 };

// ────────────────────────────── 基础工具 ──────────────────────────────

const v1Dir = () => path.resolve(cfg().root, cfg().app.v1.dir);
const v1Data = () => path.resolve(cfg().root, cfg().app.v1.dataDir);
/** 2026-12-17 Phase 2：OA 表单/单位数据落点改为 3.0 原生目录 app/data/oa（与原生 form.js / units.js 同源） */
const oaData = () => path.join(cfg().root, 'data', 'oa');

function readJson(file, dft = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dft; }
}
/** 稳定序列化（键排序）—— 照抄 2.1 normalizers/hash.js#stableStringify */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
/** 变更判定用短哈希：sha1 前 16 位（与 2.1 normalizers/hash.js#sha1 逐字一致，否则每轮都会判定"全变了"） */
function sha1Short(v) {
  const s = typeof v === 'string' ? v : stableStringify(v);
  return crypto.createHash('sha1').update(s, 'utf8').digest('hex').slice(0, 16);
}
const squash = s => String(s == null ? '' : s).replace(/\s+/g, '');
const uniq = arr => [...new Set(arr)];
/** 目录/文件时间戳（本地时间 yyyymmdd-HHMMSS） */
function stampNow() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
/** 原子覆盖（同目录临时文件 + rename），避免写出半截 JSON */
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

/** 元 → 分（照抄 2.1 normalizers/money.js#toCents：容忍千分位/货币符号/空串，解析不了返回 null） */
function toCents(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  const s = String(v).replace(/[,，\s]/g, '').replace(/元$/, '').replace(/^¥|^￥/, '');
  if (!s || s === '-' || s === '—') return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

const pad = n => String(n).padStart(2, '0');

/** 取日期部分（照抄 2.1 normalizers/date.js#toDate） */
function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

/** 统一时间戳（照抄 2.1 normalizers/date.js#toDateTime，无 fallback） */
function toDateTime(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (!m) return null;
  return `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4] || 0)}:${pad(m[5] || 0)}:${pad(m[6] || 0)}`;
}

const invoiceNoOf = v => { const s = String(v == null ? '' : v).replace(/[\s\u3000]/g, '').trim(); return s || null; };
const docNoOf = v => { const s = String(v == null ? '' : v).replace(/[\s\u3000]/g, '').trim().toUpperCase(); return s || null; };

/** 账簿匹配：照抄 2.1 config/index.js#matchBook（关键词 → 项目全名，exclude 优先排除） */
function matchBook(name, books) {
  const s = squash(name);
  if (!s) return null;
  for (const b of books || []) {
    const ex = (b.exclude || []).map(squash).filter(Boolean);
    if (ex.some(x => s.includes(x))) continue;
    const kws = (b.keywords && b.keywords.length ? b.keywords : [b.label]).map(squash).filter(Boolean);
    if (kws.some(k => s.includes(k))) return b.key;
    const pn = squash(b.project);
    if (pn && (s.includes(pn) || pn.includes(s))) return b.key;
  }
  return null;
}

/** 项目 key → 账簿 key（照抄 2.1 config/index.js#bookOfProject：先 key，再 projectKeys 别名） */
function bookOfProject(project) {
  const s = String(project || '').trim();
  if (!s) return null;
  const books = cfg().books.books || [];
  const direct = books.find(b => b.key === s);
  if (direct) return direct.key;
  const low = s.toLowerCase();
  const alias = books.find(b => (b.projectKeys || []).some(k => String(k).toLowerCase() === low));
  return alias ? alias.key : null;
}

const scopeKeys = () => (cfg().books.books || []).filter(b => b.inScope).map(b => b.key);
const booksCfg = () => cfg().books.books || [];
const bookOf = key => booksCfg().find(b => b.key === key) || null;

/** 账簿期间起点（books.json#periodFrom，缺则取 fiscalYears 最早一年的 01 期）—— 照抄 2.1 normalizers/oa.js */
function periodFromOf(key) {
  const b = bookOf(key) || {};
  return b.periodFrom || ((b.fiscalYears && b.fiscalYears.length) ? `${b.fiscalYears[0]}-01` : null);
}

// ────────────────────────────── 熔断（2.1 repositories/guard.js） ──────────────────────────────

/** 空结果熔断：抓取返回 0 行拒绝写库（不"假装成功"） */
function assertNotEmpty(rows, source) {
  const n = Array.isArray(rows) ? rows.length : 0;
  if (n === 0) throw err('EMPTY_UNEXPECTED', `${source} 返回 0 行，已拒绝写入（防清库）`, { blockers: [`${source} 返回 0 行`] });
  return n;
}

/** 缩水熔断：基线 ≥ minRows 且降幅 > limit 时拒绝写库（2.1 assertNoShrink 语义，用普通 if + 自定义错误） */
function assertNoShrink(current, baseline, { source, limit, minRows }) {
  if (!baseline || baseline < minRows) return true;
  const drop = 1 - current / baseline;
  if (drop > limit) {
    throw err('SHRINK_SUSPECT',
      `${source} 条数异常缩水：本次 ${current}，基线 ${baseline}，降幅 ${(drop * 100).toFixed(1)}% > ${(limit * 100).toFixed(0)}%，已拒绝写入`,
      { blockers: [`${source} 缩水 ${(drop * 100).toFixed(1)}%`] });
  }
  return true;
}

// ────────────────────────────── 批次 / 原始报文 / 审计（2.1 auditRepo） ──────────────────────────────

// 2026-12-09：无界状态收尾。fetch_run.status 有 CHECK 约束只允许 running/ok/failed/aborted，
// 故用既有枚举 failed 而非新造 'timeout'（避免 CHECK 报错、且 syncQuery 的失败计数不会漏算）。
// 阈值 120 分钟：正常同步 32s，最长尾延迟（30 单首次解析）约 4.5 分钟，120 分钟纯属僵尸。
const STALE_RUN_MINUTES = 120;

function sweepStaleRuns(db) {
  const ts = now();
  const r = db.prepare(`UPDATE fetch_run
      SET status='failed', finished_at=?,
          error_message='超时未收尾（超过 ${STALE_RUN_MINUTES} 分钟仍为 running，由下次 startRun 自动关闭）'
    WHERE status='running' AND started_at < datetime(?, '-${STALE_RUN_MINUTES} minutes')`)
    .run(ts, ts);
  return Number(r.changes || 0);
}

function startRun(sourceSystem, fetchType, { rangeStart = null, rangeEnd = null } = {}) {
  return withWriteTx(db => {
    const swept = sweepStaleRuns(db);
    if (swept) console.log(`[wb3 sync] 关闭 ${swept} 条超时未收尾的 fetch_run`);
    if (sourceSystem === 'oa' && fetchType === 'done_list' &&
        db.prepare("SELECT 1 FROM fetch_run WHERE source_system=? AND fetch_type=? AND status='running' LIMIT 1")
          .get(sourceSystem, fetchType)) {
      throw err('SYNC_BUSY', '已有 OA 快照抓取正在进行，本次未启动');
    }
    return Number(db.prepare(`INSERT INTO fetch_run
      (source_system,fetch_type,range_start,range_end,status,started_at) VALUES (?,?,?,?, 'running', ?)`)
      .run(sourceSystem, fetchType, rangeStart, rangeEnd, now()).lastInsertRowid);
  });
}

function finishRun(runId, { status, total = 0, inserted = 0, updated = 0, failed = 0, error = null, detail = null }) {
  withWriteTx(db => db.prepare(`UPDATE fetch_run SET status=?,total_count=?,inserted_count=?,updated_count=?,
      failed_count=?,error_message=?,detail_json=?,finished_at=? WHERE id=?`)
    .run(status, total, inserted, updated, failed, error, detail ? JSON.stringify(detail) : null, now(), runId));
}

/** 原始报文：按 source_system+source_type 读已有 (source_id|hash)，只留变化版本（2.1 writeRaw 同口径） */
function loadRawSeen(db, sourceSystem, sourceType) {
  const rows = db.prepare(`SELECT source_id, payload_hash FROM raw_source_record
     WHERE source_system=? AND source_type=?`).all(sourceSystem, sourceType);
  return new Set(rows.map(r => `${r.source_id}|${r.payload_hash}`));
}

function writeRaw(db, { sourceSystem, sourceType, items, runId, seen }) {
  let inserted = 0, skipped = 0;
  const ins = db.prepare(`INSERT INTO raw_source_record
    (source_system,source_type,source_id,fetch_run_id,payload_json,payload_hash,fetched_at)
    VALUES (?,?,?,?,?,?,?)`);
  for (const it of items) {
    const payload = JSON.stringify(it.payload);
    const h = sha1Short(payload);
    const key = `${it.sourceId}|${h}`;
    if (seen.has(key)) { skipped++; continue; }
    ins.run(sourceSystem, sourceType, String(it.sourceId), runId, payload, h, now());
    seen.add(key);
    inserted++;
  }
  return { inserted, skipped };
}

/** 异常中心幂等写（照抄 2.1 auditRepo.upsertException：resolved/ignored 视为人工处置，不再复活） */
function upsertException(db, { type, objectType, objectId, reason, recommendedAction = null }) {
  const dk = `${type}|${objectType}|${objectId}`;
  const ex = db.prepare('SELECT id,status,reason,recommended_action FROM exception_item WHERE dedupe_key=?').get(dk);
  if (ex) {
    if (ex.status === 'resolved' || ex.status === 'ignored') return { id: ex.id, action: 'kept' };
    if (ex.reason === reason && ex.recommended_action === recommendedAction) return { id: ex.id, action: 'unchanged' };
    db.prepare('UPDATE exception_item SET reason=?, recommended_action=? WHERE id=?').run(reason, recommendedAction, ex.id);
    return { id: ex.id, action: 'updated' };
  }
  const r = db.prepare(`INSERT INTO exception_item
    (exception_type,object_type,object_id,reason,status,recommended_action,dedupe_key,created_at)
    VALUES (?,?,?,?,'open',?,?,?)`).run(type, objectType, String(objectId), reason, recommendedAction, dk, now());
  return { id: Number(r.lastInsertRowid), action: 'created' };
}

// ────────────────────────────── 预检 ──────────────────────────────

function probeTcp(host, port, timeoutMs = 2500) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const sock = new net.Socket();
    let done = false;
    const fin = ok => { if (done) return; done = true; try { sock.destroy(); } catch (e) { /* ignore */ } resolve({ ok, ms: Date.now() - t0 }); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
    sock.connect(port, host);
  });
}

/** 调试 Chrome（CDP 9222）里是否已有指定站点的标签页 */
function probeCdp(urlFragment, timeoutMs = 2000) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: 9222, path: '/json', timeout: timeoutMs }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => {
        try {
          const tabs = JSON.parse(d);
          const hit = (tabs || []).find(t => t.type === 'page' && String(t.url || '').includes(urlFragment));
          resolve({ ok: !!hit, tab: hit ? String(hit.url).slice(0, 120) : null });
        } catch (e) { resolve({ ok: false, error: `CDP /json 解析失败：${e.message}` }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '本机 Chrome 无响应（Chrome 未打开或未开调试端口）' }); });
    req.on('error', e => resolve({ ok: false, error: `CDP 9222 不可达：${e.message}` }));
  });
}

/** 本地预检：只读快照与表计数，不连外部、不起子进程（dry-run 与 apply 都会先跑这一步） */
function precheckLocal(sources) {
  const c = cfg();
  const db = dbm.open(c);
  const items = [];
  try {
    const cnt = t => { try { return db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch (e) { return null; } };
    items.push({ key: 'db', label: '数据库', ok: true, detail: `单据 ${cnt('oa_document')}／易税明细 ${cnt('yishui_invoice_line')}／凭证 ${cnt('ncc_voucher')}` });

    if (sources.includes('oa')) {
      const f = path.join(c.root, 'data', 'oa_myflow.json');
      const snap = path.join(c.root, 'data', 'v21_snapshot', 'oa_myflow.json');
      const src = fs.existsSync(f) ? f : snap;
      const j = readJson(src, null);
      const rows = (j && Array.isArray(j.rows)) ? j.rows.length : null;
      const st = fs.existsSync(src) ? fs.statSync(src) : null;
      items.push({
        key: 'oa', label: 'OA 办公系统',
        ok: rows != null,
        detail: rows == null
          ? `本地快照缺失（${path.relative(c.root, src)}）`
          : `本地快照 ${rows} 条｜${st ? st.mtime.toISOString().slice(0, 16).replace('T', ' ') : '-'}（${src === f ? 'data/oa_myflow.json' : 'v21 快照'}）`,
        lastCapture: rows, baseline: cnt('oa_document'), requires: 'Chrome 9222 已登录 OA（www.oa.example.com）',
      });
    }
    if (sources.includes('yishui')) {
      const f = path.join(v1Data(), 'yishui_invdetail.json');
      const j = readJson(f, null);
      const rows = (j && Array.isArray(j.rows)) ? j.rows.length : null;
      const st = fs.existsSync(f) ? fs.statSync(f) : null;
      items.push({
        key: 'yishui', label: '易税平台',
        ok: rows != null,
        detail: rows == null ? `v1 快照缺失：${f}` : `本地快照 ${rows} 行｜抓取于 ${j.queriedAt || '-'}｜文件 ${st ? st.mtime.toISOString().slice(0, 16).replace('T', ' ') : '-'}`,
        lastCapture: rows, baseline: cnt('yishui_invoice_line'), requires: 'Chrome 9222 已登录易税（yishui.example.com:18080）',
      });
    }
    if (sources.includes('ncc')) {
      let ops = null;
      try { ops = require('../ops').sessionInfo(); } catch (e) { ops = null; }
      const perBook = {};
      for (const k of scopeKeys()) {
        const j = readJson(path.join(v1Data(), `ncc_index_${k}.json`), null);
        perBook[k] = j && Array.isArray(j.vouchers) ? j.vouchers.length : null;
      }
      items.push({
        key: 'ncc', label: 'NCC 用友',
        ok: true,
        detail: `索引快照 ${Object.entries(perBook).map(([k, n]) => `${k}:${n == null ? '缺' : n}`).join(' / ')}｜会话${ops ? (ops.exists ? (ops.stale ? '已过期（' + ops.ageMin + ' 分钟）' : '正常（' + ops.ageMin + ' 分钟）') : '文件缺失') : '未知'}`,
        lastCapture: perBook, baseline: cnt('ncc_voucher'), requires: '内网 ncc.example.internal:8088 可达 + NCC 会话有效',
      });
    }
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  return items;
}

// ────────────────────────────── 易税 ──────────────────────────────

const SIX_KEY = r => [r.invNo, r.proId || '', r.keepNo || '', r.bookPeriod || '', r.bookNo || '', r.amountTax || 0].join('|');

/** 单行标准化（照抄 2.1 normalizers/invoice.js#normalizeYishuiRow） */
function normalizeYishuiRow(r) {
  return {
    invoiceId: r.invoiceId == null || r.invoiceId === '' ? null : String(r.invoiceId),
    invNo: invoiceNoOf(r.invNo),
    proId: r.proId || null,
    proName: r.proName || null,
    keepNo: docNoOf(r.keepNo),
    book: r.book,
    bookPeriod: r.bookPeriod || null,
    bookNo: r.bookNo || null,
    amountTax: toCents(r.amountTax),
    noTax: toCents(r.noTax),
    tax: toCents(r.tax),
    deduction: r.deductionAmount != null ? toCents(r.deductionAmount) : null,
    operateStatus: r.operateStatus || null,
    billingDate: toDate(r.billingDate),
    seller: r.seller || null,
    commodity: r.commodity || null,
    invType: r.invType || null,
  };
}

const isRealInvoiceNo = k => /^\d{8,}$/.test(String(k || ''));
function invoiceKeyOf(rec) {
  if (isRealInvoiceNo(rec.invNo)) return 'NO:' + rec.invNo;
  if (rec.invType === 'T0') return 'T0:' + (rec.keepNo || rec.invNo || `${rec.bookPeriod || ''}|${rec.bookNo || ''}|${rec.amountTax || 0}`);
  return 'NO:' + rec.invNo;
}
function invoiceNoOfRec(rec) {
  if (isRealInvoiceNo(rec.invNo)) return rec.invNo;
  return rec.invType === 'T0' ? (rec.keepNo || rec.invNo) : rec.invNo;
}

/**
 * 易税明细标准化（照抄 2.1 normalizers/invoice.js#normalizeYishuiRows）
 * 关键规则：① 有 invoiceId 只按 ID 去重，无 ID 非 T0 按六元组，T0 全保留；② T0 按报账单号建票；
 * ③ 真票不以 keepNo 兜底（否则真票被并进同单号的形式票）。
 */
function normalizeYishuiRows(rows) {
  const stats = { input: rows.length, dupSource: 0, noInvNo: 0, groups: 0, dateConflict: 0, noKeepNoT0: 0, amountLikeNo: 0 };
  const warnings = [];
  const seen = new Set();
  const owners = new Map();
  const lines = [];
  const groups = new Map();
  for (const raw of rows) {
    const rec = normalizeYishuiRow(raw);
    if (!rec.invNo) { stats.noInvNo++; warnings.push({ code: 'no_inv_no', raw }); continue; }
    rec.invoiceId = rec.invoiceId?.trim() || null;
    if (rec.invoiceId) {
      // 去重前核对主体，否则首次同步遇到同 ID、不同项目的两行会静默保留第一行。
      const prev = owners.get(rec.invoiceId);
      if (prev && (String(prev.proId ?? '') !== String(rec.proId ?? '') || prev.book !== rec.book)) {
        throw err('YISHUI_LINE_SCOPE_CONFLICT', '易税同一源行 ID 对应多个项目或账簿，请核对上游调项记录');
      }
      owners.set(rec.invoiceId, rec);
    }
    const k6 = SIX_KEY(rec);
    const lineKey = rec.invoiceId ? `id:${rec.invoiceId}` : (rec.invType !== 'T0' ? `six:${k6}` : null);
    if (lineKey) { if (seen.has(lineKey)) { stats.dupSource++; continue; } seen.add(lineKey); }
    lines.push(rec);
    const k = invoiceKeyOf(rec);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(rec);
  }
  const invoices = [];
  for (const [key, list] of groups) {
    const dates = uniq(list.map(x => x.billingDate).filter(Boolean)).sort();
    const head = list[0];
    if (dates.length > 1) { stats.dateConflict++; warnings.push({ code: 'date_conflict', key, dates }); }
    if (head.invType === 'T0' && !head.keepNo) { stats.noKeepNoT0++; warnings.push({ code: 't0_no_keepno', key, invNo: head.invNo }); }
    if (/^\d+(\.\d+)?$/.test(String(head.invNo)) && Number(head.invNo) < 100000) {
      stats.amountLikeNo++;
      warnings.push({ code: 'invoice_no_is_amount', key, invNo: head.invNo, amountCents: head.amountTax });
    }
    invoices.push({
      key,
      invoiceNo: invoiceNoOfRec(head),
      invoiceCode: null,
      invoiceDate: dates[0] || null,
      sellerName: head.seller,
      invoiceType: head.invType,
      amountCents: list.reduce((s, x) => s + (x.noTax || 0), 0),
      taxCents: list.reduce((s, x) => s + (x.tax || 0), 0),
      totalCents: list.reduce((s, x) => s + (x.amountTax || 0), 0),
      bookPeriod: head.bookPeriod,
      bookNo: head.bookNo,
      operateStatus: head.operateStatus,
      lineCount: list.length,
    });
  }
  stats.groups = invoices.length;
  return { lines, invoices, stats, warnings };
}

/** 熔断告警 → 一句中文（照抄 2.1 syncService.js#warnReason，绝不回吐 JSON） */
const INV_TYPE_LABEL = {
  '01': '增值税专用发票', '04': '增值税普通发票', '08': '电子专用发票', '10': '电子普通发票',
  '31': '全电发票（专用）', '32': '全电发票（普通）', '51': '通行费电子发票', '61': '航空运输电子客票行程单',
  '88': '电子发票（铁路电子客票）', '90': '公路汽车客运票',
  M0: '其他抵扣凭证', T0: '形式发票', '95': '车辆通行费发票',
};
function warnReason(w) {
  const invNo = w.invNo || (w.key || '').replace(/^(T0|NO):/, '') || '（无票号）';
  if (w.code === 'date_conflict') {
    const ds = (w.dates || []).join(' 与 ');
    return `同一个票号「${invNo}」在易税里有两个开票日期：${ds}，需要核对票面后合并或保留其中一张`;
  }
  if (w.code === 't0_no_keepno') return `形式发票「${invNo}」在易税里没有填报账单号，无法对应到具体单据，需要到易税补关联`;
  if (w.code === 'invoice_no_is_amount') {
    const amt = w.amountCents == null ? '' : `（金额 ${(Number(w.amountCents) / 100).toFixed(2)} 元）`;
    return `票号「${invNo}」看起来是把金额当票号填了${amt}，需要到易税订正票号`;
  }
  return `易税同步发现异常（${INV_TYPE_LABEL[w.type] || '票面数据'}）：${invNo}`;
}

/** 易税明细行 upsert（照抄 2.1 invoiceRepo.upsertYishuiLines，含 0017 认领旧行逻辑） */
function upsertYishuiLines(db, lines) {
  let inserted = 0, existed = 0, adopted = 0;
  const ts = now();
  const getById = db.prepare('SELECT id, source_invoice_id, pro_id, book FROM yishui_invoice_line WHERE source_invoice_id=? LIMIT 2');
  const getBySix = db.prepare(`SELECT id, source_invoice_id, pro_id, book FROM yishui_invoice_line
    WHERE (source_invoice_id IS NULL OR source_invoice_id='')
      AND inv_no=? AND CAST(IFNULL(pro_id,'') AS TEXT)=? AND IFNULL(keep_no,'')=?
      AND IFNULL(book_period,'')=? AND CAST(IFNULL(book_no,'') AS TEXT)=? AND IFNULL(amount_tax_cents,0)=?
    LIMIT 2`);
  const getBySixAny = db.prepare(`SELECT id, source_invoice_id, pro_id, book FROM yishui_invoice_line
    WHERE inv_no=? AND CAST(IFNULL(pro_id,'') AS TEXT)=? AND IFNULL(keep_no,'')=?
      AND IFNULL(book_period,'')=? AND CAST(IFNULL(book_no,'') AS TEXT)=? AND IFNULL(amount_tax_cents,0)=? LIMIT 2`);
  const updById = db.prepare(`UPDATE yishui_invoice_line SET
      inv_no=?,pro_id=?,pro_name=?,keep_no=?,book=?,book_period=?,book_no=?,
      amount_tax_cents=?,no_tax_cents=?,tax_cents=?,deduction_cents=COALESCE(?,deduction_cents),
      operate_status=COALESCE(?,operate_status),billing_date=?,seller=?,commodity=?,inv_type=?,
      source_invoice_id=?,fetched_at=? WHERE id=? AND source_invoice_id IS ? AND pro_id IS ? AND book IS ?`);
  const updNoId = db.prepare(`UPDATE yishui_invoice_line SET
      operate_status=COALESCE(?,operate_status), deduction_cents=COALESCE(?,deduction_cents), fetched_at=?
    WHERE id=? AND source_invoice_id IS ? AND pro_id IS ? AND book IS ?`);
  const ins = db.prepare(`INSERT INTO yishui_invoice_line
    (source_invoice_id,inv_no,pro_id,pro_name,keep_no,book,book_period,book_no,amount_tax_cents,no_tax_cents,
     tax_cents,deduction_cents,operate_status,billing_date,seller,commodity,inv_type,fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const l of lines) {
    const sourceId = l.invoiceId == null ? '' : String(l.invoiceId).trim();
    const project = String(l.proId ?? '');
    const bookNo = l.bookNo == null ? null : String(l.bookNo);
    const sixArgs = [l.invNo, project, l.keepNo || '', l.bookPeriod || '', bookNo ?? '', l.amountTax ?? 0];
    const matchesById = sourceId ? getById.all(sourceId) : [];
    const hits = matchesById.length ? matchesById : (sourceId ? getBySix : getBySixAny).all(...sixArgs);
    if (hits.length > 1) throw err('YISHUI_LINE_AMBIGUOUS', '易税明细命中多行，请核对源行 ID 后再同步');
    const ex = hits[0];
    if (ex) {
      // 同一源行可以换期间和凭证号。真实调项须先核实上游记录并单独迁移，普通同步不变更项目归属。
      if (String(ex.pro_id ?? '') !== project || (ex.book && ex.book !== l.book)) {
        throw err('YISHUI_LINE_SCOPE_CONFLICT', `易税明细 ${ex.id} 项目或账簿不一致，请核对上游调项记录`);
      }
      const identity = [ex.id, ex.source_invoice_id, ex.pro_id, ex.book];
      let result;
      if (sourceId) {
        result = updById.run(l.invNo, project || null, l.proName, l.keepNo, l.book, l.bookPeriod, bookNo,
          l.amountTax, l.noTax, l.tax, l.deduction, l.operateStatus, l.billingDate,
          l.seller, l.commodity, l.invType, sourceId, ts, ...identity);
      } else {
        // 无 ID 的旧通道只补状态/抵扣额，保持 2.1 的兼容行为（不猜期间/号）
        result = updNoId.run(l.operateStatus, l.deduction, ts, ...identity);
      }
      if (result.changes !== 1) throw err('YISHUI_LINE_CHANGED', '易税明细归属已改变，请重新同步');
      if (sourceId && !matchesById.length) adopted++;
      existed++;
      continue;
    }
    ins.run(sourceId || null, l.invNo, project || null, l.proName, l.keepNo, l.book, l.bookPeriod, bookNo,
      l.amountTax, l.noTax, l.tax, l.deduction, l.operateStatus, l.billingDate,
      l.seller, l.commodity, l.invType, ts);
    inserted++;
  }
  return { inserted, existed, adopted };
}

/** 票面 upsert（照抄 2.1 invoiceRepo.upsertInvoices 的字段口径；不碰抵扣/人工字段） */
function upsertInvoices(db, invoices) {
  let inserted = 0, updated = 0, unchanged = 0;
  const ts = now();
  const idByNo = new Map();
  const touched = [];   // 本次新建/金额有变的票号：销方税号可能还空，由 daily 回读发票库补齐
  const byNoNoCode = db.prepare(`SELECT id, total_cents, tax_cents, amount_cents, deduction_status, deductible_cents, invoice_type
    FROM invoice WHERE invoice_no=? AND IFNULL(invoice_code,'')=''`);
  const byNoAny = db.prepare(`SELECT id, total_cents, tax_cents, amount_cents, deduction_status, deductible_cents, invoice_type
    FROM invoice WHERE invoice_no=? ORDER BY id LIMIT 1`);
  const ins = db.prepare(`INSERT INTO invoice
    (invoice_code,invoice_no,invoice_date,seller_name,seller_tax_no,buyer_name,buyer_tax_no,
     invoice_type,amount_cents,tax_cents,total_cents,deductible_cents,source_type,
     collection_status,deduction_status,yishui_id,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES (NULL,?,?,?,NULL,NULL,NULL,?,?,?,?,NULL,'yishui','collected','pending',NULL,?,?,?,?)`);
  const upd = db.prepare(`UPDATE invoice SET invoice_date=?,seller_name=?,invoice_type=COALESCE(NULLIF(?, ''), invoice_type),amount_cents=?,tax_cents=?,
      total_cents=?, collection_status='collected',last_seen_at=?,updated_at=? WHERE id=?`);
  for (const v of invoices) {
    let ex = byNoNoCode.get(v.invoiceNo);
    if (!ex) ex = byNoAny.get(v.invoiceNo);
    if (!ex) {
      const r = ins.run(v.invoiceNo, v.invoiceDate, v.sellerName, v.invoiceType,
        v.amountCents, v.taxCents, v.totalCents, ts, ts, ts, ts);
      idByNo.set(v.invoiceNo, Number(r.lastInsertRowid));
      touched.push(v.invoiceNo);
      inserted++;
      continue;
    }
    idByNo.set(v.invoiceNo, ex.id);
    const sameAmount = ex.total_cents === v.totalCents && ex.tax_cents === v.taxCents && ex.amount_cents === v.amountCents;
    if (sameAmount) {
      // 金额一致也要按易税真实票种纠正本地票种（如 OA 泛称落错 32、实际为专票 31）
      if (v.invoiceType && String(ex.invoice_type || '') !== String(v.invoiceType)) {
        db.prepare('UPDATE invoice SET invoice_type=?, updated_at=? WHERE id=?').run(v.invoiceType, ts, ex.id);
        updated++;
      } else unchanged++;
      continue;
    }
    upd.run(v.invoiceDate, v.sellerName, v.invoiceType, v.amountCents, v.taxCents, v.totalCents, ts, ts, ex.id);
    touched.push(v.invoiceNo);
    updated++;
  }
  return { inserted, updated, unchanged, idByNo, touched };
}

/**
 * 本次涉及票号里销方税号仍为空的（易税 invdetail 明细行不带税号，票面聚合行只能先天留空）。
 * 只读，按 200 个一批避免 SQL 变量过多。
 */
function findMissingTaxNo(db, invNos) {
  const nos = uniq((invNos || []).map(String).filter(Boolean));
  const out = [];
  for (let i = 0; i < nos.length; i += 200) {
    const chunk = nos.slice(i, i + 200);
    const ph = chunk.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT invoice_no FROM invoice
        WHERE invoice_no IN (${ph}) AND IFNULL(seller_tax_no,'')=''`).all(...chunk)) out.push(String(r.invoice_no));
  }
  return out;
}

/** 本次易税未返回的票（票号级判定，照抄 2.1 invoiceRepo.findVanished） */
function findVanished(db, lines) {
  const incoming = new Set(lines.map(l => String(l.invNo || '').trim()));
  const rows = db.prepare(`SELECT inv_no,pro_id,keep_no,book_period,book_no,amount_tax_cents,book
    FROM yishui_invoice_line`).all();
  const seen = new Set();
  return rows.filter(r => {
    const no = String(r.inv_no || '').trim();
    if (!no || incoming.has(no) || seen.has(no)) return false;
    seen.add(no);
    return true;
  });
}

/**
 * 腿2 关联（照抄 2.1 relationService.linkByDocNo）：易税报账单号 = OA 单据号 → oa_invoice_relation
 * 只在 apply 时写；confirmed=1 的关系不动；同一关系源已存在则跳过。
 */
function linkByDocNo(db, books, R) {
  const ph = books.map(() => '?').join(',');
  const rows = db.prepare(`SELECT DISTINCT d.id oa_id, d.doc_no, d.process_type, i.id invoice_id, i.invoice_no
    FROM yishui_invoice_line l
    JOIN oa_document d ON d.doc_no = l.keep_no AND d.business_scope='in_scope' AND d.project IN (${ph})
    JOIN invoice i ON i.invoice_no = l.inv_no
    WHERE IFNULL(l.keep_no,'') <> ''`).all(...books)
    .filter(r => {
      const pt = ((R.processTypes || {}).types || {})[r.process_type] || {};
      if (pt.poolEligible === false) return false;
      // 2026-12-23：无需发票的流程（借款/付款/转账/收款）只记资金往来，不进发票关联池；
      // 防止易税报账单号误填成借款单号时把票挂到借款单上（历史事故：附件误抓 526/414）。
      if (pt.needsInvoice === false) return false;
      try { return !classify.isFundPlan(r.process_type, r.doc_no, R); } catch (e) { return true; }
    });
  const getRel = db.prepare('SELECT id, relation_source, confirmed FROM oa_invoice_relation WHERE oa_id=? AND invoice_id=?');
  const ins = db.prepare(`INSERT INTO oa_invoice_relation
    (oa_id,invoice_id,relation_source,confidence,matched_by,rule_version,confirmed,created_at,updated_at)
    VALUES (?,?,'auto_docno',95,?,'p3-v1',0,?,?)`);
  const ts = now();
  let created = 0, kept = 0;
  const docIds = new Set();
  for (const r of rows) {
    const ex = getRel.get(r.oa_id, r.invoice_id);
    if (ex) {
      if (ex.confirmed || ex.relation_source === 'auto_docno') { kept++; continue; }
      db.prepare(`UPDATE oa_invoice_relation SET relation_source='auto_docno',confidence=95,matched_by=?,rule_version='p3-v1',updated_at=? WHERE id=?`)
        .run(`易税报账单号 ${r.doc_no} = OA 单据号`, ts, ex.id);
      docIds.add(r.oa_id);
      continue;
    }
    ins.run(r.oa_id, r.invoice_id, `易税报账单号 ${r.doc_no} = OA 单据号`, ts, ts);
    created++;
    docIds.add(r.oa_id);
  }
  return { candidates: rows.length, created, kept, docIds: [...docIds] };
}

/** 易税一路：抓取 → 熔断 → 标准化 → 事务 upsert → 批次（2.1 syncYishui 等价移植） */
function runYishui() {
  const c = cfg();
  const R = c.rules;
  const t0 = Date.now();
  const books = booksCfg().filter(b => b.inScope);
  const targets = books.map(b => ({ book: b.key, proName: (b.yishui || {}).proName, proId: String((b.yishui || {}).proId || '') }));
  const missCfg = targets.filter(t => !t.proName || !t.proId);
  if (missCfg.length) throw err('BOOK_UNKNOWN', `账簿 ${missCfg.map(t => t.book).join(',')} 未配置易税项目全名/ID，拒绝抓取`);

  const runId = startRun('yishui', 'invdetail');
  try {
    const script = path.join(v1Dir(), 'yishui_invdetail.mjs');
    if (!fs.existsSync(script)) throw err('PARSE_FAILED', `抓取脚本不存在：${script}`);
    // 输出目录按次隔离（2.1 fetchers/yishui.js 同做法：data/raw/yishui/<stamp>）。
    // 不能直接写 v1 共享目录：v1 脚本自带「较上次缩水 > 50% 拒绝覆盖」的守卫，而那份快照是
    // 2026-10-30 的老数据（还含 490MW/电力项目），比现在的白名单四项目大得多 → 每次都会被它自己拦下。
    // 本条同步真正该比的基线是「库内 yishui_invoice_line 行数」（下面的 assertNoShrink），不是旧快照。
    const runDir = path.join(c.root, 'data', 'raw', 'yishui', `${stampNow()}-${runId}`);
    fs.mkdirSync(runDir, { recursive: true });
    // 只传白名单项目全名（带【示例建工】前缀，脚本按全名相等匹配；带参数时不走脚本内置的四账簿表，
    // 避免内置表里那条 490MW 升压站（books.json 已 exclude）被一起抓进来）
    const r = spawnScript(process.execPath, [script, ...targets.map(t => t.proName)], {
      cwd: v1Dir(), env: { ...process.env, YISHUI_DATA_DIR: runDir },
      encoding: 'utf8', timeout: TIMEOUT.yishui, maxBuffer: 32 * 1024 * 1024,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (r.status !== 0) {
      const session = /标签页未找到|未取到 Admin-Token|登录态/.test(out);
      throw err(session ? 'AUTH_EXPIRED' : 'YISHUI_QUERY_FAILED',
        session ? `易税会话不可用：请先在 Chrome 打开并登录易税（yishui.example.com:18080）。脚本输出：${out.slice(-300)}`
          : (out.trim()
            ? `易税抓取失败（退出码 ${r.status}${diagOf(r)}）：${out.slice(-400)}`
            : `易税抓取没跑起来（退出码 ${r.status}${diagOf(r)}）${deniedHint(r)}`));
    }
    const file = path.join(runDir, 'yishui_invdetail.json');
    const j = readJson(file, null);
    if (!j || !Array.isArray(j.rows)) throw err('PARSE_FAILED', `易税输出结构异常（缺 rows）：${file}`);

    // 白名单守卫在前：抓错比抓少危险得多，出现白名单外项目整批拒收（2.1 fetchers/yishui.js#assertInScope）
    const byProId = new Map(targets.map(t => [t.proId, t.book]));
    const bad = [];
    for (const row of j.rows) {
      const pid = String(row.proId == null ? '' : row.proId);
      const book = byProId.get(pid);
      if (!book) { bad.push(`${pid || '空'}:${row.proName || '无项目名'}`); continue; }
      row.book = book;                       // book 只由 proId 决定，不靠名称猜
      if (/^【(?!示例建工)/.test(squash(row.proName))) bad.push(`主体不符:${row.proName}`);
    }
    if (bad.length) {
      const uq = uniq(bad).slice(0, 8);
      throw err('FOREIGN_ENTITY', `易税抓取熔断：${bad.length} 行来自白名单外项目（${uq.join('；')}${bad.length > uq.length ? ' …' : ''}），已整批拒绝入库`, { blockers: uq });
    }
    const rows = j.rows.filter(x => byProId.has(String(x.proId == null ? '' : x.proId)));
    const { lines, invoices, stats, warnings } = normalizeYishuiRows(rows);

    const dbR = dbm.open(c);
    let baseCount = 0;
    try { baseCount = dbR.prepare('SELECT COUNT(*) c FROM yishui_invoice_line').get().c; } finally { try { dbR.close(); } catch (e) { /* ignore */ } }
    assertNotEmpty(lines, '易税明细');
    assertNoShrink(lines.length, baseCount, { source: '易税明细行', limit: c.app.thresholds.shrinkLimit, minRows: c.app.thresholds.minRowsForShrink });

    const result = withWriteTx(db => {
      const line = upsertYishuiLines(db, lines);
      const inv = upsertInvoices(db, invoices);
      // 2026-12-27：上传/附件建票没带票种、易税明细已有 inv_type → 抄回空票种（只补空列）
      const tf = require('./sync').backfillInvoiceTypesFromYishui(db, now());
      // 2026-12-25：易税明细行已有抵扣额、票面还是 NULL 的票 → 立即抄回（先易税人工提交/验收、后补上传的票，
      // deduction_auto 只扫未提交的票补不到它）。受影响的单据并入 docIds → 收尾 recalc 把状态推到下一步。
      const bf = require('./sync').backfillDeductibleFromYishuiLines(db, now());
      let bfDocIds = [];
      const bfInvIds = uniq([...tf.invoiceIds, ...bf.invoiceIds]);
      if (bfInvIds.length) {
        const bph = bfInvIds.map(() => '?').join(',');
        bfDocIds = db.prepare(`SELECT DISTINCT oa_id FROM oa_invoice_relation WHERE invoice_id IN (${bph})`)
          .all(...bfInvIds).map(r => Number(r.oa_id)).filter(n => n > 0);
      }
      // 2026-12-10：扩展字段（tax_rate 反算 + 票面地址）必须在同一事务里补，
      // 否则新票的税率永远空、铁路票的乘车人也补不上（v3_invoice_ext / v3_invoice_face 此前无人维护）
      const ext = require('./invoice_ext').fillFromSync(db, { idByNo: inv.idByNo, invoices, rows, operator: 'sync' });
      // 本次新建/金额有变的票里，销方税号还空的（易税 invdetail 行不带税号）
      // → 交给 daily 用发票库（goodsList）回读补齐，再走状态重算（seller_tax_pending 要用到）
      const taxNoMissing = findMissingTaxNo(db, inv.touched);
      const seen = loadRawSeen(db, 'yishui', 'invdetail');
      const raw = writeRaw(db, {
        sourceSystem: 'yishui', sourceType: 'invdetail', runId, seen,
        items: rows.map(x => ({ sourceId: x.invoiceId || `${x.invNo}|${x.bookPeriod || ''}|${x.bookNo || ''}|${x.amountTax}`, payload: x })),
      });
      // 告警落异常（不阻断，2.1 TYPE_MAP 同口径）
      const TYPE_MAP = { t0_no_keepno: 'invoice_t0_no_keepno', invoice_no_is_amount: 'invoice_no_is_amount', date_conflict: 'invoice_date_conflict' };
      let exc = 0;
      for (const w of warnings) {
        if (!TYPE_MAP[w.code]) continue;
        // 2026-12-07 项目负责人拍板：T0 形式发票本来就没有报账单号，属正常业务形态，不再计入异常。
        // 此前累计 193 条 open 全靠人工逐条忽略，是纯噪音，把真正的异常埋掉了。
        // 本次有多少张形式发票无关联仍记在 stats.noKeepNoT0（见 finishRun detail），可查但不再报警。
        if (w.code === 't0_no_keepno') continue;
        upsertException(db, {
          type: TYPE_MAP[w.code], objectType: 'invoice', objectId: w.invNo || w.key,
          reason: warnReason(w),
          recommendedAction: w.code === 'invoice_no_is_amount' ? '到易税订正票号' : '人工确认后处理',
        });
        exc++;
      }
      // 外部消失行：不删除，转异常（2.1 同口径）
      const vanished = findVanished(db, lines);
      for (const v of vanished) {
        upsertException(db, {
          type: 'invoice_line_vanished', objectType: 'invoice', objectId: v.inv_no,
          reason: `本地有这张票，但这次易税没有返回（报账单号 ${v.keep_no || '无'}，记账期间 ${v.book_period || '未记账'}，易税金额 ${(Number(v.amount_tax_cents || 0) / 100).toFixed(2)} 元）`,
          recommendedAction: '确认该票是否作废或改挂项目；确认后人工标注关闭',
        });
      }
      // 本次出现过的票，历史上误报的「消失」一并关闭（2.1 2026-11-06）
      const appeared = new Set(lines.map(l => String(l.invNo || '').trim()));
      const openV = db.prepare(`SELECT id, object_id FROM exception_item
        WHERE exception_type='invoice_line_vanished' AND status IN ('open','handling')`).all();
      let vClosed = 0;
      for (const o of openV) {
        if (!appeared.has(String(o.object_id || '').trim())) continue;
        // 2026-12-09：加 'auto:' 前缀，与 sync.js#RESOLVE_NOTE 统一，供 v3_exception_item.resolved_by 精确判定
        db.prepare(`UPDATE exception_item SET status='resolved', resolved_at=?, resolution_note=?
          WHERE id=?`).run(now(), 'auto: 易税本次已返回该票，自动关闭（期间/号变更导致的误报）', o.id);
        vClosed++;
      }
      const link = linkByDocNo(db, scopeKeys(), R);
      logOperation(db, {
        operationType: 'sync_daily', objectType: 'fetch_run', objectId: runId,
        after: { source: 'yishui', lines: lines.length, invoices: invoices.length, ...line, inv, raw: raw.inserted, exceptions: exc, vanished: vanished.length, link: { created: link.created, kept: link.kept }, ext, deductBackfill: bf.updated, typeBackfill: tf.updated },
      });
      return { line, inv, ext, raw, exc, vanished: vanished.length, vanishedClosed: vClosed, link, taxNoMissing, deductBackfill: bf.updated, typeBackfill: tf.updated, bfDocIds };
    });

    finishRun(runId, {
      status: 'ok', total: rows.length,
      inserted: result.line.inserted + result.inv.inserted, updated: result.inv.updated,
      detail: { stats, warnings: warnings.length, exceptions: result.exc, raw: result.raw, link: { created: result.link.created, kept: result.link.kept }, deductBackfill: result.deductBackfill, typeBackfill: result.typeBackfill, ms: Date.now() - t0, version: VERSION, dir: runDir },
    });
    // 本次成功抓取的快照回写到 v1 数据目录（供 /api/sync/precheck、oa_form_fetch 的补抓判定读最近一次结果）
    try {
      writeJsonAtomic(path.join(v1Data(), 'yishui_invdetail.json'),
        { queriedAt: j.queriedAt || now(), count: rows.length, rows });
    } catch (e) { /* 快照回写失败不影响同步结果（DB 已落库） */ }
    // 2026-12-14：易税开票申请（附加税三项源明细）—— 独立 try/catch，失败不影响发票明细同步结论
    const billing = runBillingLeg(runDir, targets);
    // 2026-12-25：易税销项明细（开票单逐张发票的票源）—— 同上，独立腿、失败只留痕
    const sales = runSalesLeg(runDir, targets);
    return {
      source: 'yishui', ok: true, ms: Date.now() - t0, runId,
      fetched: rows.length, lines: lines.length, invoices: invoices.length,
      inserted: result.line.inserted + result.inv.inserted, updated: result.inv.updated, existed: result.line.existed,
      warnings: warnings.length, exceptions: result.exc, vanished: result.vanished, vanishedClosed: result.vanishedClosed,
      link: { candidates: result.link.candidates, created: result.link.created, kept: result.link.kept },
      taxNoMissing: result.taxNoMissing || [],
      ext: result.ext || null,
      billing,
      sales,
      deductBackfill: result.deductBackfill,
      typeBackfill: result.typeBackfill,
      stats, docIds: uniq([...(result.link.docIds || []), ...(result.bfDocIds || [])]),
    };
  } catch (e) {
    try { finishRun(runId, { status: e.code === 'EMPTY_UNEXPECTED' || e.code === 'SHRINK_SUSPECT' ? 'aborted' : 'failed', error: String(e.message).slice(0, 900), detail: { version: VERSION } }); }
    catch (e2) { /* 批次写失败不掩盖原始错误 */ }
    throw e;
  }
}

// ────────────────────────────── OA ──────────────────────────────

// 2026-12-23：项目名抽取/字段清单迁到 config/rules/project-resolve.json，
// 与读模型 oaNorm 共用 domain/rules/projectResolve.js（此前两处各自硬编码同一组正则）。
const projectResolve = require('../domain/rules/projectResolve');

function extractProjectName(s) {
  return projectResolve.extractProjectName(s, cfg().rules);
}

function projectNameFromTitle(title) {
  return projectResolve.projectNameFromTitle(title, cfg().rules);
}

/** 项目归属判定（照抄 2.1 normalizers/oa.js#resolveProject 的判定顺序） */
function resolveProject({ title, docNo = '', fields = {}, unit = {}, books = [], scope = null, rules = null } = {}) {
  const f = fields || {};
  const u = unit || {};
  // 主体前置闸门（2026-12-17）：携程单先按 cost-attribution.json 判示例建工/示例电力——
  // 成本归集部门优先于申请单位，电力先判；判为 out_of_scope 直接不进任何示例建工账簿，
  // 避免「【电力】竹溪/松岭」被账簿关键词吃掉（541/542：标题无项目名，项目名只在成本归集部门）。
  if (costAttribution.applies({ docNo, title }, rules || cfg().rules)) {
    const j = costAttribution.judge({ costDept: f['成本归集部门'], applyUnit: f['申请单位'] }, rules || cfg().rules);
    if (j.scope === 'out_of_scope') return { project: null, via: 'costAttribution' };
  }
  const pFields = projectResolve.fields(rules || cfg().rules);
  const steps = [['title', title], ['form.projectName', f[pFields[0]]]];
  for (const key of pFields.slice(1)) steps.push(['form.org', f[key]]);
  steps.push(['unit.fill', u.fill], ['unit.peer', u.peer], ['form.costDept', f['成本归集部门']]);
  for (const [via, val] of steps) {
    const k = matchBook(val, books);
    if (k && (!scope || scope.has(k))) return { project: k, via };
  }
  for (const [via, val] of steps) {
    if (via === 'title') continue;
    if (extractProjectName(val)) return { project: null, via };
  }
  return { project: null, via: null };
}

/** 待判池人工判定（项目 / 模块），照抄 2.1 syncService.js#projectOverrides / #processTypeOverrides */
function pendingOverrides(db) {
  const proj = new Map();
  const pt = new Map();
  try {
    for (const r of db.prepare(`SELECT doc_no, project, process_type FROM oa_pending_decision
      WHERE decision='judged'`).all()) {
      if (r.project) proj.set(r.doc_no, r.project);
      if (r.process_type) pt.set(r.doc_no, r.process_type);
    }
  } catch (e) { /* 表异常时按空处理，不影响同步（2.1 同口径） */ }
  return { proj, pt };
}

/** 转账通知单项目反查（照抄 2.1 services/transferProjectHint.js#projectHintsOf） */
function projectHintsOf(db, fdIds) {
  const ids = uniq((fdIds || []).map(x => String(x || '').trim()).filter(Boolean));
  const out = new Map();
  const CHUNK = 400;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const rows = db.prepare(`SELECT draft_no, project FROM transfer_batch_item
      WHERE IFNULL(project,'')<>'' AND draft_no IN (${part.map(() => '?').join(',')}) ORDER BY id`).all(...part);
    for (const r of rows) {
      const book = bookOfProject(r.project);
      if (book) out.set(String(r.draft_no), book);
    }
  }
  return out;
}

/**
 * 单据标准化（照抄 2.1 normalizers/oa.js#normalizeOaRows 的过滤/去重/项目判定/期间起点/剔除清单；
 * 金额来源改调 3.0 现行裁决 oaAmount.amountOf，见文件头差异 B）。
 */
function normalizeOaRows({ doneRows, forms = {}, units = {}, processTypes = {}, scope, books = [], projectOverrides = null, processTypeOverrides = null, projectHints = null, labelMap = null }) {
  const R = cfg().rules;
  const stats = {
    input: (doneRows || []).length, outOfScope: 0, dedupDocNo: 0, excluded: 0,
    noAmount: 0, amountFromForm: 0, amountFromTitle: 0, amountNotRequired: 0, amountBlocked: 0,
  };
  const BOOK_BY_KEY = Object.fromEntries((books || []).map(b => [b.key, b]));
  const seen = new Map();
  for (const r of doneRows || []) {
    const manual = projectOverrides && typeof projectOverrides.get === 'function' ? projectOverrides.get(r.docNo) : null;
    let proj = manual || r.project;
    if (manual) stats.projectManual = (stats.projectManual || 0) + 1;
    else if (!scope.has(proj)) {
      const u = units[r.fdId] || {};
      const f = forms[r.fdId] || {};
      const hit = resolveProject({ title: r.title, docNo: r.docNo, fields: f.fields, unit: u, books, scope, rules: R });
      if (hit.project) {
        proj = hit.project;
        stats.projectFixed = (stats.projectFixed || 0) + 1;
        stats.projectFixedBy = stats.projectFixedBy || {};
        stats.projectFixedBy[hit.via] = (stats.projectFixedBy[hit.via] || 0) + 1;
      } else if (projectHints && projectHints.get && scope.has(projectHints.get(r.fdId))) {
        proj = projectHints.get(r.fdId);
        stats.projectFixed = (stats.projectFixed || 0) + 1;
        stats.projectFixedBy = stats.projectFixedBy || {};
        stats.projectFixedBy.transfer_batch = (stats.projectFixedBy.transfer_batch || 0) + 1;
      }
    }
    if (!scope.has(proj)) { stats.outOfScope++; continue; }
    const b = BOOK_BY_KEY[proj] || {};
    const from = b.periodFrom || ((b.fiscalYears && b.fiscalYears.length) ? `${b.fiscalYears[0]}-01` : null);
    const ym = String(r.endTime || '').slice(0, 7);
    if (from && /^\d{4}-\d{2}$/.test(ym) && ym < from) {
      stats.beforePeriodStart = (stats.beforePeriodStart || 0) + 1;
      stats.beforePeriodStartBy = stats.beforePeriodStartBy || {};
      stats.beforePeriodStartBy[proj] = (stats.beforePeriodStartBy[proj] || 0) + 1;
      continue;
    }
    const row = proj === r.project ? r : Object.assign({}, r, { project: proj });
    const cur = seen.get(r.docNo);
    if (!cur) { seen.set(r.docNo, { rep: row, fds: [r.fdId] }); continue; }
    stats.dedupDocNo++;
    cur.fds.push(r.fdId);
    if (String(row.endTime || '') > String(cur.rep.endTime || '')) cur.rep = row;
  }

  const docs = [];
  for (const { rep: r, fds } of seen.values()) {
    const manualPt = processTypeOverrides && typeof processTypeOverrides.get === 'function' ? processTypeOverrides.get(r.docNo) : null;
    let processType;
    try { processType = manualPt || classify.classify(r.title, r.docNo, R); } catch (e) { processType = manualPt || null; }
    if (processType === null) { stats.excluded++; continue; }
    const pickFrom = map => { for (const fd of fds) if (map[fd]) return map[fd]; return null; };
    const f = pickFrom(forms);
    const unit = pickFrom(units);
    const pt = processTypes[processType] || {};
    // 金额：3.0 现行口径（标题优先 → 表单；携程/资金计划按种类；其他类无需金额）
    const fields = f && f.fields ? Object.entries(f.fields).map(([k, v]) => ({ field_name: k, field_value: v })) : [];
    const amt = oaAmount.amountOf({ processType, title: r.title, docNo: r.docNo, amountCents: null, amountSource: null }, fields, R, { labelMap });
    let amountCents = null, amountSource = null;
    if (amt && amt.ok && !amt.notRequired) {
      amountCents = amt.amountCents;
      // amount_source 只存两级来源码（title / form），与库内既有取值一致；
      // amountOf 的 source 可能带字段名（form:settle_total），那是给人看的原因，不进这一列。
      amountSource = amt.tier === 'title' ? 'title' : 'form';
      if (amt.tier === 'title') stats.amountFromTitle++; else stats.amountFromForm++;
    } else if (amt && amt.notRequired) stats.amountNotRequired++;
    else { stats.noAmount++; stats.amountBlocked++; }
    docs.push({
      docNo: r.docNo,
      fdId: r.fdId,
      processType,
      categoryV1: r.category || null,
      title: r.title || null,
      applicant: r.person || null,
      department: unit && unit.fill ? unit.fill : null,
      project: r.project,
      amountCents,
      amountSource,
      businessDate: toDate(r.createTime),
      completedAt: toDateTime(r.endTime),
      needsInvoiceAuto: pt.needsInvoice === true ? 1 : 0,
      missingAction: pt.missingAction || 'ask_manual',
      sourceUpdatedAt: toDateTime(r.endTime),
    });
  }
  stats.toSync = docs.length;
  return { docs, stats };
}

const EXTERNAL_FIELDS = ['docNo', 'processType', 'title', 'applicant', 'department', 'project',
  'amountCents', 'amountSource', 'businessDate', 'completedAt', 'needsInvoiceAuto', 'missingAction'];

function docSourceHash(d) {
  const sub = {};
  for (const f of EXTERNAL_FIELDS) sub[f] = d[f] === undefined ? null : d[f];
  return sha1Short(sub);
}

/** 单据 upsert（照抄 2.1 oaRepo.upsertDocs：人工字段永不覆盖；解析不到金额时保留旧值） */
function upsertDocs(db, docs) {
  let inserted = 0, updated = 0, unchanged = 0, amountChanged = 0, skippedScope = 0;
  const ts = now();
  const getEx = db.prepare(`SELECT id, source_hash, amount_cents, amount_source, needs_invoice_final, processing_status, business_scope
    FROM oa_document WHERE fd_id=?`);
  const ins = db.prepare(`INSERT INTO oa_document
    (doc_no,fd_id,process_type,category_v1,title,applicant,department,project,
     amount_cents,amount_source,business_date,completed_at,
     needs_invoice_auto,missing_action,business_scope,processing_status,
     source_updated_at,source_hash,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'in_scope','new',?,?,?,?,?,?)`);
  const touch = db.prepare('UPDATE oa_document SET last_seen_at=? WHERE id=?');
  const upd = db.prepare(`UPDATE oa_document SET doc_no=?,process_type=?,category_v1=?,title=?,applicant=?,department=?,
     project=?,amount_cents=?,amount_source=?,business_date=?,completed_at=?,needs_invoice_auto=?,
     missing_action=?,source_updated_at=?,source_hash=?,last_seen_at=?,updated_at=? WHERE id=?`);
  const ids = [];
  for (const d of docs) {
    const ex = getEx.get(d.fdId);
    const keepAmount = !!ex && d.amountCents === null && ex.amount_cents !== null;
    const amt = keepAmount ? ex.amount_cents : d.amountCents;
    const amtSrc = keepAmount ? ex.amount_source : d.amountSource;
    const h = docSourceHash({ ...d, amountCents: amt, amountSource: amtSrc });
    if (!ex) {
      const r = ins.run(d.docNo, d.fdId, d.processType, d.categoryV1, d.title, d.applicant, d.department, d.project,
        amt, amtSrc, d.businessDate, d.completedAt, d.needsInvoiceAuto, d.missingAction,
        d.sourceUpdatedAt, h, ts, ts, ts, ts);
      ids.push(Number(r.lastInsertRowid));
      inserted++;
      continue;
    }
    if (ex.source_hash === h) { touch.run(ts, ex.id); unchanged++; continue; }
    if (ex.amount_cents !== null && amt !== null && ex.amount_cents !== amt) amountChanged++;
    upd.run(d.docNo, d.processType, d.categoryV1, d.title, d.applicant, d.department, d.project,
      amt, amtSrc, d.businessDate, d.completedAt, d.needsInvoiceAuto, d.missingAction,
      d.sourceUpdatedAt, h, ts, ts, ex.id);
    // 只有仍在业务范围内的行才交给状态重算：business_scope 是人工/口径结论（如"范围外·不处理"），
    // 同步不改它（2.1 oaRepo 同样只更新外部字段、不动 scope）。把范围外 id 传给 recalc 会整批被拒
    // （sync.js#assertInScope 保守拒绝），所以这里按 scope 过滤并计数说明。
    if (ex.business_scope === 'in_scope') ids.push(ex.id); else skippedScope++;
    updated++;
  }
  return { inserted, updated, unchanged, amountChanged, skippedScope, ids };
}

/**
 * 金额回填（2026-12-03 新增）：把本地已有表单字段但 amount_cents 仍为空的单据补上金额。
 *
 * 为什么需要：`normalizeOaRows` 只对**本次抓到表单**的单据算金额。新单归档时表单常晚到，
 * 等表单进了本地库，单据往往已经超出 3 天回看窗口，之后再也不会重抓 → 金额永久为 null。
 * 实测样本：ID0054（11-23 携程单，表单「总金额合计=320.00」，库内 amount_cents=null）。
 *
 * 口径：与同步主流程完全一致（oaAmount.amountOf，标题优先→表单；携程/资金计划按种类；其他类无需金额）。
 * 只补 null，不改已有值 —— 已有值可能是"当时表单有、现在 OA 被改小/改 0"的历史值，
 * 那种情况属于数据漂移，由读模型/异常中心暴露，不能在这里静默覆盖（样本 ID0051）。
 * 不联网、只读本地表，纯本地写。
 */
function backfillMissingAmounts(db, { labelMap = null, limit = 500 } = {}) {
  const R = cfg().rules;
  const rows = db.prepare(`SELECT id, doc_no, process_type, title, amount_cents, amount_source, source_hash,
      business_date, completed_at, applicant, department, project, needs_invoice_auto, missing_action
    FROM oa_document WHERE amount_cents IS NULL AND business_scope='in_scope' ORDER BY id LIMIT ?`).all(limit);
  if (!rows.length) return { candidates: 0, filled: 0, skipped: 0, items: [] };
  const fld = db.prepare('SELECT field_name, field_value FROM oa_document_field WHERE oa_id=? ORDER BY id');
  const upd = db.prepare('UPDATE oa_document SET amount_cents=?, amount_source=?, source_hash=?, updated_at=? WHERE id=?');
  const ts = now();
  let filled = 0, skipped = 0;
  const items = [];
  const skippedItems = [];
  for (const r of rows) {
    const fields = fld.all(r.id).map(x => ({ field_name: x.field_name, field_value: x.field_value }));
    if (!fields.length) { skipped++; skippedItems.push({ docNo: r.doc_no, why: '本地无表单字段' }); continue; }
    let amt;
    try { amt = oaAmount.amountOf({ processType: r.process_type, title: r.title, docNo: r.doc_no, amountCents: null, amountSource: null }, fields, R, { labelMap }); }
    catch (e) { skipped++; skippedItems.push({ docNo: r.doc_no, why: `amountOf 抛错：${e.message}` }); continue; }
    if (!amt || !amt.ok) { skipped++; skippedItems.push({ docNo: r.doc_no, why: (amt && (amt.reason || amt.code)) || '取不到金额' }); continue; }
    if (amt.notRequired) { skipped++; skippedItems.push({ docNo: r.doc_no, why: '按种类无需金额' }); continue; }
    // source_hash 必须跟着金额一起改，否则下一轮同步会把"金额已补"当成"外部字段变了"再刷一次
    const h = docSourceHash({
      docNo: r.doc_no, processType: r.process_type, title: r.title, applicant: r.applicant,
      department: r.department, project: r.project, amountCents: amt.amountCents,
      amountSource: amt.tier === 'title' ? 'title' : 'form', businessDate: r.business_date,
      completedAt: r.completed_at, needsInvoiceAuto: r.needs_invoice_auto, missingAction: r.missing_action,
    });
    upd.run(amt.amountCents, amt.tier === 'title' ? 'title' : 'form', h, ts, r.id);
    filled++;
    items.push({ docNo: r.doc_no, amountCents: amt.amountCents, fieldKey: amt.fieldKey || null, tier: amt.tier || null });
  }
  return { candidates: rows.length, filled, skipped, items, skippedItems: skippedItems.slice(0, 50) };
}

/** 进程根本没起来时的诊断尾巴（写进错误文案，便于事后判断是会话问题还是系统拒绝） */
function diagOf(r) {
  const bits = [];
  if (r.__firstTry) bits.push(`首次${r.__firstTry}后重试`);
  if (r.error) bits.push(String(r.error.code || r.error.message || r.error));
  if (r.signal) bits.push(`signal=${r.signal}`);
  if (r.__diag) bits.push(Object.entries(r.__diag).map(([k, v]) => `${k}=${v}`).join(' '));
  return bits.length ? `；${bits.join('；')}` : '';
}

/**
 * 子进程「根本没起来」时的错误尾巴：stdout/stderr 全空 ⇒ 启动阶段被系统/安全软件拒绝，
 * 不是业务失败。给可操作提示，别让用户对着一句「退出码 5」干瞪眼。
 */
function deniedHint(r) {
  const n = Number(r.__tries || 1);
  return n > 1 ? `；已自动重试 ${n - 1} 次仍被拒，请 1 分钟后再点一次（不是数据问题）`
    : '；请 1 分钟后再点一次（不是数据问题）';
}

/** 重试退避（第 n 次重试前等待的毫秒数）；总跨度约 52s，覆盖实测 30s 量级的拒绝窗口 */
const RETRY_WAIT_MS = [2000, 5000, 15000, 30000];

/**
 * 起外部抓取脚本：只在「退出码非 0 且 stdout/stderr 全空」时重试。
 * 2026-12-09：出现过「退出码 5」且输出完全为空的情况（Windows 的 ACCESS_DENIED，进程启动阶段
 * 就被系统/安全软件拒掉，脚本一行都没跑、连一行日志都没打），同一脚本手动跑 100% 成功，
 * 说明不是业务错误。脚本自身的业务失败一律 exit 1 且打印中文提示/FAILED，输出不为空 → 永不命中这里。
 * 2026-12-09 二次：实测拒绝窗口可到 30s 量级（run 358 连试 3 次共 6s 全被拒，31s 后手动即成），
 * 故退避拉到 2s/5s/15s/30s 共 5 次（总跨度约 52s），仍失败才报错并提示稍后手动重试。
 */
function spawnScript(cmd, args, opt) {
  const run = () => spawnSync(cmd, args, opt);
  let r = run(), first = null, tries = 0;
  const started = () => r.status === 0 || String(r.stdout || '').trim() || String(r.stderr || '').trim();
  const retriable = () => !started() && r.status !== null && r.status !== 0 && !(r.error && r.error.code === 'ETIMEDOUT');
  while (retriable() && tries < RETRY_WAIT_MS.length) {
    if (!first) first = `退出码 ${r.status}`;
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_WAIT_MS[tries]); } catch (e) { /* 不支持就立即重试 */ }
    tries++;
    r = run();
  }
  r.__tries = tries + 1;
  if (first && r.status !== 0) {
    r.__firstTry = `${first}（共试 ${tries + 1} 次）`;
    r.__diag = {
      exec: process.execPath,
      cwdOk: opt && opt.cwd ? fs.existsSync(opt.cwd) : null,
      envKeys: Object.keys(process.env).length,
      envKB: Math.round(Buffer.byteLength(JSON.stringify(process.env)) / 1024),
    };
  }
  return r;
}

/** 跑 v1 脚本（超时/退出码都换算成中文错误） */
function runScript(script, args, { timeoutMs, env = {} } = {}) {
  // 2026-12-17 Phase 2：OA 表单/单位抓取改跑 3.0 原生 fetcher；其余 v1 脚本（易税/ NCC）暂留 v1 目录
  const NATIVE = {
    'oa_form_fetch.js': path.join(__dirname, '..', 'fetchers', 'oa', 'form.js'),
    'oa_units_fetch.js': path.join(__dirname, '..', 'fetchers', 'oa', 'units.js'),
  };
  const native = NATIVE[script] || null;
  const file = native || path.join(v1Dir(), script);
  if (!fs.existsSync(file)) return { ok: false, code: -2, stdout: '', stderr: `脚本不存在：${file}` };
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: native ? path.resolve(__dirname, '..', '..') : v1Dir(), env: { ...process.env, ...env }, encoding: 'utf8',
    timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
  });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  return {
    ok: r.status === 0, code: r.status === null ? -1 : r.status, timedOut,
    stdout: (r.stdout || '').slice(-4000), stderr: ((r.stderr || '') + (r.error ? String(r.error.message) : '')).slice(-2000),
  };
}

/**
 * 三类定向补抓（2.1 syncService.js 的三个 ensure*：不是装饰，是历史踩坑的修复）
 *   ensureScopeForms     ：项目判不出但有票挂靠 → 补表单「成本归集部门」（携程差旅单的项目只在这里）
 *   ensureTransferUnits  ：转账通知单缺「填制/往来单位」缓存 → 新单一律判不出项目
 *   ensureTransferContent：转账单缺「款项内容」→ 凭证摘要与借方科目都靠它
 * 都不写 OA、只读；出问题只记 error，不阻断同步。
 */
function ensureScopeForms(db, doneRows) {
  try {
    const known = new Set(db.prepare('SELECT doc_no FROM oa_document').all().map(r => String(r.doc_no || '').trim()));
    const keepNos = new Set(db.prepare(`SELECT DISTINCT keep_no FROM yishui_invoice_line WHERE IFNULL(keep_no,'')<>''`)
      .all().map(r => String(r.keep_no || '').trim()).filter(Boolean));
    if (!keepNos.size) return { step: 'ensureScopeForms', candidates: 0, filled: 0, note: '易税无报账单号，无需补抓' };
    const snap = readJson(path.join(oaData(), 'oa_form.json'), { forms: {} });
    const missing = [];
    for (const r of doneRows || []) {
      const no = String(r.docNo || '').trim();
      if (!no || known.has(no) || !keepNos.has(no)) continue;
      const f = snap.forms && snap.forms[r.fdId];
      if (f && f.fields && Object.keys(f.fields).length) continue;
      missing.push(r);
    }
    if (!missing.length) return { step: 'ensureScopeForms', candidates: 0, filled: 0 };
    const pick = missing.slice(0, 40);
    const res = runScript('oa_form_fetch.js', [`--fd=${pick.map(x => x.fdId).join(',')}`, '--concurrency=4'], { timeoutMs: TIMEOUT.oaFill });
    return { step: 'ensureScopeForms', candidates: missing.length, filled: res.ok ? pick.length : 0, ok: res.ok, error: res.ok ? null : (res.stderr || '').slice(-300) };
  } catch (e) {
    return { step: 'ensureScopeForms', candidates: 0, filled: 0, error: e.message };
  }
}

/**
 * 经办人甲表单补抓（2026-12-23）：经办人甲不是单一项目（松岭/竹溪等都可能发生），标题只写
 * 「开票申请表（经办人甲）…」没有项目关键词，项目名只在表单「部门名称」字段（如
 * 「【示例建工】示例发电改造项目」）。不先补表单，resolveProject 三路全空 →
 * 新单会被当范围外丢掉（KPSQ（FQY）202611006 即如此）。
 * 只补「标题判不出项目 + 流程分类为 operator_a + 尚未入库 + 快照无表单」的单，不扩大抓取面。
 */
function ensureOperatorAForms(db, doneRows, scope) {
  try {
    const R = cfg().rules;
    const books = booksCfg();
    const sc = scope || new Set(scopeKeys());
    const known = new Set(db.prepare('SELECT doc_no FROM oa_document').all().map(r => String(r.doc_no || '').trim()));
    const snap = readJson(path.join(oaData(), 'oa_form.json'), { forms: {} });
    const forms = snap.forms || {};
    const missing = [];
    for (const r of doneRows || []) {
      const no = String(r.docNo || '').trim();
      if (!r.fdId || !no || known.has(no)) continue;
      const byTitle = matchBook(r.title, books);
      if (byTitle && sc.has(byTitle)) continue;          // 标题已能判出项目，无需为判项目补表单
      let pt = null;
      try { pt = classify.classify(r.title, r.docNo, R); } catch (e) { pt = null; }
      if (pt !== 'operator_a') continue;
      const f = forms[r.fdId];
      if (f && f.fields && Object.keys(f.fields).length) continue;
      missing.push(r);
    }
    if (!missing.length) return { step: 'ensureOperatorAForms', candidates: 0, filled: 0 };
    const pick = missing.slice(0, 40);
    const res = runScript('oa_form_fetch.js', [`--fd=${pick.map(x => x.fdId).join(',')}`, '--concurrency=4'], { timeoutMs: TIMEOUT.oaFill });
    return { step: 'ensureOperatorAForms', candidates: missing.length, filled: res.ok ? pick.length : 0, ok: res.ok, error: res.ok ? null : (res.stderr || '').slice(-300) };
  } catch (e) {
    return { step: 'ensureOperatorAForms', candidates: 0, filled: 0, error: e.message };
  }
}

function ensureTransferUnits(doneRows) {
  try {
    const snap = readJson(path.join(oaData(), 'oa_units.json'), { units: {} });
    const units = snap.units || {};
    const missing = (doneRows || []).filter(r => /转[帐账]通知单/.test(r.title || '') && !units[r.fdId]);
    if (!missing.length) return { step: 'ensureTransferUnits', candidates: 0, filled: 0 };
    const pick = missing.slice(0, 40);
    const res = runScript('oa_units_fetch.js', [`--fd=${pick.map(x => x.fdId).join(',')}`], { timeoutMs: TIMEOUT.oaFill });
    return { step: 'ensureTransferUnits', candidates: missing.length, filled: res.ok ? pick.length : 0, ok: res.ok, error: res.ok ? null : (res.stderr || '').slice(-300) };
  } catch (e) {
    return { step: 'ensureTransferUnits', candidates: 0, filled: 0, error: e.message };
  }
}

function ensureTransferContent(db, limit = 10) {
  try {
    const rows = db.prepare(`SELECT d.id, d.fd_id, d.doc_no FROM oa_document d
      WHERE d.process_type='transfer' AND d.fd_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM oa_document_field f
                        WHERE f.oa_id=d.id AND f.field_key='transfer_content' AND IFNULL(f.field_value,'')<>'')
      ORDER BY d.id DESC`).all();
    // 快照里已有该单字段的不用再渲染：2.1 判「缺」读的是 oa_document_field（由独立 import 工具写入），
    // 3.0 的同步不写字段表，若不看快照就会每次同步都重渲染这 10 单（iframe 渲染很慢）。
    const snap = readJson(path.join(oaData(), 'oa_form.json'), { forms: {} });
    const forms = snap.forms || {};
    const missing = rows.filter(r => {
      const f = forms[r.fd_id];
      return !(f && f.fields && Object.keys(f.fields).length);
    });
    if (!missing.length) return { step: 'ensureTransferContent', candidates: 0, filled: 0 };
    const pick = missing.slice(0, Number(limit) || 10);
    const res = runScript('oa_form_fetch.js', [`--fd=${pick.map(x => x.fd_id).join(',')}`, '--concurrency=4'], { timeoutMs: TIMEOUT.oaFill });
    return { step: 'ensureTransferContent', candidates: missing.length, filled: res.ok ? pick.length : 0, ok: res.ok, error: res.ok ? null : (res.stderr || '').slice(-300) };
  } catch (e) {
    return { step: 'ensureTransferContent', candidates: 0, filled: 0, error: e.message };
  }
}

/** 已办结过滤（照抄 2.1 fetchers/oa.js#fetchDone：收工程款/内部资金转账放行审批中，作废/草稿/驳回不算） */
function filterDoneRows(allRows) {
  const R = cfg().rules;
  const isDone = x => !!(x.endTime && /结束|归档/.test(x.status || ''));
  const OPEN_TYPES = new Set(['receipt', 'transfer']);
  const isOpenUsable = x => {
    const st = String(x.status || '');
    if (/废弃|作废|草稿|驳回|退回|终止/.test(st)) return false;
    try { return OPEN_TYPES.has(classify.classify(x.title, x.docNo, R)); } catch (e) { return false; }
  };
  const kept = (allRows || []).filter(x => isDone(x) || isOpenUsable(x));
  return { rows: kept, openInProgress: kept.filter(x => !isDone(x)).length, scanned: (allRows || []).length };
}

/** 距上次全量超过 N 天就自动回退全量（兜底窗口，env 可调） */
const OA_FULL_DAYS = (() => { const v = Number(process.env.WB3_OA_FULL_DAYS); return Number.isFinite(v) && v > 0 ? v : 7; })();

/**
 * 「立即同步」的 OA 水位（2026-12-21）：返回 'YYYY-MM-DD'（resolveTime 早停水位）或 null（跑全量）。
 * 依据：OA「我的流程」列表按 resolveTime（最后流转时间）降序——实测 1968 条 0 处逆序；
 *   任何流转（审批/结束/撤回/驳回/废弃）都会刷新 resolveTime 并把单排到列表最前面。
 * 按最近成功的完整或滚动扫描回退两天。首屏刷新不改变完整扫描和全量兜底的时间。
 */
const oaCheckpoint = require('./oa_checkpoint');
function oaSinceWatermark() {
  try {
    const snap = readJson(path.join(cfg().root, 'data', 'oa_myflow.json'), null);
    const db = dbm.open(cfg());
    try { return oaCheckpoint.sinceDate(db, snap, OA_FULL_DAYS); }
    finally { db.close(); }
  } catch (_) { return null; }
}

/** OA 一路：抓「我的流程」→ 三类定向补抓 → 标准化 → 熔断 → 事务 upsert → 批次
 *
 * 2026-12-21：支持两种少翻页模式（脚本端 --merge 合并进同一份完整快照，所以下面 rows 仍是完整快照，语义不变）：
 *   - opts.incremental=true：页签「刷新」→ 每类只抓第 1 页（--pages=1 --merge）
 *   - opts.since='YYYY-MM-DD'：「立即同步」滚动早停 → 翻到 resolveTime 早于水位即停（脚本端自动合并）
 */
function runOa(opts) {
  const o = opts || {};
  const incr = o.incremental === true;
  const safeSince = !incr && o.since && oaSinceWatermark();
  const since = safeSince && o.since <= safeSince ? o.since : null;
  const mode = incr ? 'incremental' : (since ? 'since' : 'full');
  const c = cfg();
  const t0 = Date.now();
  const runId = startRun('oa', 'done_list');
  try {
    const tool = path.join(c.root, 'tools', 'fetch_oa_myflow.js');
    if (!fs.existsSync(tool)) throw err('PARSE_FAILED', `OA 抓取脚本缺失：${tool}（应放入 tools/）`);
    const file = path.join(c.root, 'data', 'oa_myflow.json');
    const previous = readJson(file);
    const before = fs.statSync(file, { throwIfNoEntry: false });
    const args = [tool, '--apply'];
    if (incr) args.push('--pages=1', '--merge');
    else if (since) args.push(`--since=${since}`);
    const r = spawnScript(process.execPath, args, {
      cwd: c.root, encoding: 'utf8', timeout: TIMEOUT.oa, maxBuffer: 32 * 1024 * 1024,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (r.status !== 0) {
      const session = /未找到已登录的 OA 标签页|CDP/.test(out);
      throw err(session ? 'AUTH_EXPIRED' : 'OA_SUMMARY_FAILED',
        session ? `OA 会话不可用：请先在 Chrome 打开并登录 OA（www.oa.example.com）。脚本输出：${out.slice(-300)}`
          : (out.trim()
            ? `OA 抓取失败（退出码 ${r.status}${diagOf(r)}）：${out.slice(-400)}`
            : `OA 抓取没跑起来（退出码 ${r.status}${diagOf(r)}）${deniedHint(r)}`));
    }
    const after = fs.statSync(file, { throwIfNoEntry: false });
    if (!after || (before && before.mtimeMs === after.mtimeMs && before.size === after.size)) {
      throw err('PARSE_FAILED', 'OA 脚本未刷新快照，不推进扫描时间');
    }
    const j = readJson(file, null);
    if (!j || !Array.isArray(j.rows)) throw err('PARSE_FAILED', `OA 输出结构异常（缺 rows）：${file}`);
    const snapshotId = oaCheckpoint.validateSnapshot(j, previous, mode !== 'full');
    const all = j.rows;
    const f = filterDoneRows(all);
    const rows = f.rows.map(x => ({
      fdId: x.fdId, title: x.title, docNo: x.docNo, person: x.person,
      createTime: x.createTime, endTime: x.endTime, status: x.status, node: x.node,
      project: matchBook(x.title, booksCfg()) || '其他',
      category: /报销/.test(x.title || '') ? '报销' : (/合同结算|ERP-/.test(x.title || '') ? '合同结算' : '其他'),
      mydoc: x.mydoc,
    }));

    // 三类定向补抓必须在本轮 upsert 之前：表单/单位是判定项目与金额的输入
    const dbR = dbm.open(c);
    let preflight = [];
    try {
      preflight = [ensureScopeForms(dbR, rows), ensureOperatorAForms(dbR, rows), ensureTransferUnits(rows), ensureTransferContent(dbR, 10)];
    } finally { try { dbR.close(); } catch (e) { /* ignore */ } }

    // 表单与单位默认复用快照（金额一旦入库不能被"未加载表单"清空，2.1 同口径）
    const formsSnap = readJson(path.join(oaData(), 'oa_form.json'), { forms: {} });
    const unitsSnap = readJson(path.join(oaData(), 'oa_units.json'), { units: {} });
    const forms = formsSnap.forms || {};
    const units = unitsSnap.units || {};

    const db2 = dbm.open(c);
    let baseCount = 0, overrides = { proj: new Map(), pt: new Map() }, hints = new Map();
    try {
      baseCount = db2.prepare('SELECT COUNT(*) c FROM oa_document WHERE business_scope=?').get(c.rules.status.inScopeCode).c;
      overrides = pendingOverrides(db2);
      hints = projectHintsOf(db2, rows.map(x => x.fdId));
    } finally { try { db2.close(); } catch (e) { /* ignore */ } }

    const scope = new Set(scopeKeys());
    const { docs, stats } = normalizeOaRows({
      doneRows: rows, forms, units,
      processTypes: c.rules.processTypes.types,
      scope, books: booksCfg(),
      projectOverrides: overrides.proj,
      processTypeOverrides: overrides.pt,
      projectHints: hints,
      labelMap: c.oaFieldMap.map,
    });

    assertNotEmpty(rows, 'OA 已办结');
    assertNoShrink(docs.length, baseCount, { source: 'OA 单据', limit: c.app.thresholds.shrinkLimit, minRows: c.app.thresholds.minRowsForShrink });

    const result = withWriteTx(db => {
      const r1 = upsertDocs(db, docs);
      // 表单晚到导致的空金额，在本轮末尾用本地表单补一次（不联网、只补 null）
      const bf = backfillMissingAmounts(db, { labelMap: c.oaFieldMap.map });
      const fdSet = new Set(docs.map(d => d.fdId));
      const seen = loadRawSeen(db, 'oa', 'done_list');
      const raw = writeRaw(db, {
        sourceSystem: 'oa', sourceType: 'done_list', runId, seen,
        items: rows.filter(x => fdSet.has(x.fdId)).map(x => ({ sourceId: x.fdId, payload: x })),
      });
      logOperation(db, {
        operationType: 'sync_daily', objectType: 'fetch_run', objectId: runId,
        after: { source: 'oa', fetched: rows.length, docs: docs.length, inserted: r1.inserted, updated: r1.updated, raw: raw.inserted, amountBackfilled: bf.filled },
      });
      return { ...r1, raw, amountBackfill: bf };
    });

    /**
     * 报销单发票明细补抓（2026-12-09 C 方案，新增）。
     *
     * 为什么必须在本轮 upsert 之后：新单（如 LXFYBXD(YS)2026110039）是在上面 upsertDocs
     * 里才落库的，放 preflight 阶段候选查不到它，补抓永远轮空。
     *
     * 为什么加这一路：报销单的票既没在易税填单据号（auto_docno 挂不上），附件名又常含
     * 「明细」被 attach-non-invoice 黑名单挡掉（auto_attach 也挂不上），于是永远 invoices=[]
     * → status.js#invoiceAbsent → 卡死「待补票」。而 OA 详情页是服务端渲染的，一次 GET
     * 1.4s 就能拿到完整发票明细，比附件 OCR 快一个量级。
     *
     * 失败不影响同步结论（与 ensureScopeForms 等同口径）：只记在 detail 里如实返回。
     */
    let reimbInv = null;
    try {
      reimbInv = require('./oa_reimb_invoices').syncFromOa({ limit: Number(process.env.WB3_REIMB_INV_LIMIT) || 20 });
    } catch (e) {
      reimbInv = { error: String(e.message || e).slice(0, 300) };
    }

    /**
     * 表单字段落表（2026-12-09 新增，与 reimbInv 同位置、同口径）。
     *
     * 为什么必须在本轮 upsert 之后：候选是「零字段单据」，新单在上面的 upsertDocs 里才落库、
     * 才有 oa_id；放 preflight 阶段连候选都查不到（与报销发票明细同一坑）。
     *
     * 为什么需要这一路：本文件原有的三类定向补抓（ensureScopeForms/ensureTransferUnits/
     * ensureTransferContent）只写 oa_form.json 快照，从不写 oa_document_field，而下游
     * （凭证草稿 transfer_content/loan_purpose/subsidy_total、列表对方单位 party_b/builder、
     * 备用金候选 reason/usage_detail）读的全是字段表 —— 抓了不落表等于白抓。
     *
     * 只补缺、不清表（不碰 oa_detail 的 4586 行多行结构）；失败不阻断同步。
     */
    let formFields = null;
    try {
      formFields = require('./form_fields').syncFromOa({ limit: Number(process.env.WB3_FORM_FIELDS_LIMIT) || 40 });
    } catch (e) {
      formFields = { error: String(e.message || e).slice(0, 300) };
    }

    // 2026-12-22：T0 一票多明细行票据的表单补抓（CLSQD 等新表单缺补助明细表 / 老快照无子表 → 重抓一次并落子表）
    //   老表单（CLFYBX 等，legacyFallback.invoicePrefixes）不抓，走合计兜底
    let t0MultiForms = null;
    try {
      t0MultiForms = require('./form_fields').ensureT0MultiLineForms({ limit: Number(process.env.WB3_T0_FORM_LIMIT) || 10 });
    } catch (e) {
      t0MultiForms = { error: String(e.message || e).slice(0, 300) };
    }

    // 2026-12-25：项目借款计息表（XMJKJSB）抓取 → 项目计息板块专用表（不入 oa_document）；失败不阻断同步
    let oaInterest = null;
    try {
      oaInterest = require('./oa_interest').syncFromOa({ fetch: true, apply: true });
    } catch (e) {
      oaInterest = { error: String(e.message || e).slice(0, 300) };
    }

    finishRun(runId, {
      status: 'ok', total: rows.length, inserted: result.inserted, updated: result.updated,
      detail: { mode, since, snapshotId, stats, preflight, raw: result.raw, amountBackfill: result.amountBackfill, openInProgress: f.openInProgress, scanned: f.scanned, ms: Date.now() - t0, version: VERSION, reimbInv, formFields, t0MultiForms, oaInterest },
    });
    return {
      source: 'oa', ok: true, ms: Date.now() - t0, runId,
      mode, since,
      scanned: f.scanned, fetched: rows.length, openInProgress: f.openInProgress,
      inserted: result.inserted, updated: result.updated, unchanged: result.unchanged, amountChanged: result.amountChanged,
      reimbInv, formFields, t0MultiForms, oaInterest,
      skippedScope: result.skippedScope || 0,
      amountBackfilled: result.amountBackfill ? result.amountBackfill.filled : 0,
      docs: docs.length, stats, preflight, docIds: result.ids,
    };
  } catch (e) {
    try { finishRun(runId, { status: e.code === 'EMPTY_UNEXPECTED' || e.code === 'SHRINK_SUSPECT' ? 'aborted' : 'failed', error: String(e.message).slice(0, 900), detail: { version: VERSION } }); }
    catch (e2) { /* 不掩盖原始错误 */ }
    throw e;
  }
}

// ────────────────────────────── NCC ──────────────────────────────

const isPk = s => typeof s === 'string' && /^1001AS[0-9A-Z]{8,}$/.test(s.trim());

/**
 * ncc_api 目录解析（与 backend/ops/ncc-session.js#resolveApiDir 同一顺序）：
 * env > 用户目录 > 项目 vendor 副本，判定标准是「目录下有 session.js」。
 * 为什么必须显式传：v1 ncc_query.js 默认读项目 vendor 副本，那里**没有 ncc_session.json**
 * （会话文件在 ~/.workbuddy/... 共享），不传 NCC_API_DIR 会直接报「无 ncc_session.json」。
 */
function nccApiDir() {
  return require('../lib/selfpaths').nccApiDir(process.env.NCC_API_DIR);
}

/** 凭证索引标准化（照抄 2.1 normalizers/ncc.js#normalizeVoucherIndex） */
function normalizeVoucherIndex(idx, book) {
  const out = [], bad = [];
  for (const v of (idx && idx.vouchers) || []) {
    if (!isPk(v.pk)) { bad.push(v); continue; }
    const date = toDate(v.date);
    out.push({
      pkVoucher: v.pk, book,
      fiscalYear: date ? Number(date.slice(0, 4)) : null,
      period: v.period || null,
      voucherNo: v.num != null ? Number(v.num) : null,
      voucherDate: date,
      summary: v.explanation || null,
      debitCents: toCents(v.totaldebit),
      creditCents: toCents(v.totaldebit),
      postingStatus: 'posted',
    });
  }
  return { vouchers: out, invalid: bad };
}

/** 分录卡片标准化（照抄 2.1 normalizers/ncc.js#normalizeCard） */
function normalizeCard(rec) {
  const lines = [];
  let i = 0;
  for (const ln of rec.lines || []) {
    i++;
    lines.push({
      lineNo: i,
      direction: ln.dir || null,
      subjectPath: ln.subject || null,
      subjectCode: ln.code || null,
      subjectName: ln.subject ? String(ln.subject).split('\\').pop() : null,
      summary: ln.summary || null,
      debitCents: toCents(ln.debit) || 0,
      creditCents: toCents(ln.credit) || 0,
      auxJson: ln.auxList && ln.auxList.length ? JSON.stringify(ln.auxList) : null,
      lineDate: toDate(ln.date),
    });
  }
  return { pkVoucher: rec.pk, book: rec.book, lines };
}

/** 凭证 upsert（照抄 2.1 voucherRepo.upsertVouchers：号变更记历史，人工字段不动） */
function upsertVouchers(db, vouchers) {
  let inserted = 0, updated = 0, unchanged = 0;
  const ts = now();
  const idByPk = new Map();
  const getEx = db.prepare('SELECT id, period, voucher_no, debit_cents, summary FROM ncc_voucher WHERE pk_voucher=?');
  const ins = db.prepare(`INSERT INTO ncc_voucher
    (pk_voucher,book,fiscal_year,period,voucher_no,voucher_date,summary,debit_cents,credit_cents,
     line_count,posting_status,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?)`);
  const hist = db.prepare(`INSERT OR IGNORE INTO ncc_voucher_history (pk_voucher,book,fiscal_year,period,voucher_no,seen_at)
    VALUES (?,?,?,?,?,?)`);
  const upd = db.prepare(`UPDATE ncc_voucher SET book=?,fiscal_year=?,period=?,voucher_no=?,voucher_date=?,summary=?,
     debit_cents=?,credit_cents=?,last_seen_at=?,updated_at=? WHERE id=?`);
  for (const v of vouchers) {
    const ex = getEx.get(v.pkVoucher);
    if (!ex) {
      const r = ins.run(v.pkVoucher, v.book, v.fiscalYear, v.period, v.voucherNo, v.voucherDate, v.summary,
        v.debitCents, v.creditCents, v.postingStatus || 'posted', ts, ts, ts, ts);
      idByPk.set(v.pkVoucher, Number(r.lastInsertRowid));
      inserted++;
      continue;
    }
    idByPk.set(v.pkVoucher, ex.id);
    if (String(ex.period) !== String(v.period) || Number(ex.voucher_no) !== Number(v.voucherNo)) {
      hist.run(v.pkVoucher, v.book, v.fiscalYear, v.period, v.voucherNo, ts);
    }
    const same = String(ex.period) === String(v.period)
      && Number(ex.voucher_no) === Number(v.voucherNo)
      && Number(ex.debit_cents) === Number(v.debitCents)
      && String(ex.summary || '') === String(v.summary || '');
    if (same) { unchanged++; continue; }
    upd.run(v.book, v.fiscalYear, v.period, v.voucherNo, v.voucherDate, v.summary,
      v.debitCents, v.creditCents, ts, ts, ex.id);
    updated++;
  }
  return { inserted, updated, unchanged, idByPk };
}

/** 分录整体替换（照抄 2.1 voucherRepo.replaceLines） */
function replaceLines(db, voucherId, lines) {
  db.prepare('DELETE FROM ncc_voucher_line WHERE voucher_id=?').run(voucherId);
  const ins = db.prepare(`INSERT INTO ncc_voucher_line
    (voucher_id,line_no,direction,subject_path,subject_code,subject_name,summary,debit_cents,credit_cents,aux_json,line_date)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const l of lines) {
    ins.run(voucherId, l.lineNo, l.direction, l.subjectPath, l.subjectCode, l.subjectName, l.summary,
      l.debitCents, l.creditCents, l.auxJson, l.lineDate);
  }
  db.prepare('UPDATE ncc_voucher SET line_count=? WHERE id=?').run(lines.length, voucherId);
  return lines.length;
}

/**
 * NCC 侧删除检测（照抄 2.1 syncService.js#detectVanished，0016/0018 口径）
 * 软标记 vanished_at，不物理删；单簿本次 0 张或消失比例 > 25% 视为抓取不完整，跳过该簿。
 */
function detectVanished(db, books, year, seenVouchers) {
  const marked = [], revived = [], skipped = [];
  const ts = now();
  for (const book of books) {
    const seen = new Set((seenVouchers || []).filter(v => v.book === book).map(v => String(v.pkVoucher)));
    if (!seen.size) { skipped.push({ book, reason: '本次该账簿返回 0 张，按抓取异常跳过' }); continue; }
    const back = db.prepare(`SELECT id, pk_voucher FROM ncc_voucher
      WHERE book=? AND fiscal_year=? AND vanished_at IS NOT NULL`).all(book, year);
    for (const r of back) {
      if (!seen.has(String(r.pk_voucher))) continue;
      const ds = db.prepare(`SELECT id FROM voucher_draft WHERE ncc_pk_voucher=? AND ncc_vanished_at IS NOT NULL`).all(r.pk_voucher);
      db.prepare(`UPDATE ncc_voucher SET vanished_at=NULL, vanish_note=NULL, last_seen_at=?, updated_at=? WHERE id=?`).run(ts, ts, r.id);
      for (const d of ds) {
        db.prepare(`UPDATE voucher_draft SET status='entered', ncc_vanished_at=NULL, ncc_vanish_note=NULL, updated_at=? WHERE id=?`).run(ts, d.id);
      }
      revived.push({ book, pk: r.pk_voucher, draftIds: ds.map(x => x.id) });
    }
    const local = db.prepare(`SELECT id, pk_voucher, period, voucher_no, voucher_date, summary, debit_cents
      FROM ncc_voucher WHERE book=? AND fiscal_year=? AND vanished_at IS NULL`).all(book, year);
    if (!local.length) continue;
    const gone = local.filter(r => !seen.has(String(r.pk_voucher)));
    if (!gone.length) continue;
    const ratio = gone.length / local.length;
    if (ratio > VANISH_RATIO_LIMIT) {
      skipped.push({ book, reason: `${gone.length}/${local.length} 张消失（${(ratio * 100).toFixed(0)}%）超过阈值，按抓取不完整跳过` });
      continue;
    }
    for (const r of gone) {
      const note = `${r.period} 期 ${r.voucher_no} 号 ${r.voucher_date || ''} ${(Number(r.debit_cents || 0) / 100).toFixed(2)} 元 ${r.summary || ''}（NCC 已无此凭证，${ts} 同步发现）`;
      const binds = db.prepare('SELECT id FROM voucher_bind WHERE pk_voucher=?').all(r.pk_voucher);
      const ds = db.prepare(`SELECT id, draft_no FROM voucher_draft
        WHERE ncc_pk_voucher=? AND status IN ('entered','exported','posted')`).all(r.pk_voucher);
      db.prepare(`UPDATE ncc_voucher SET vanished_at=?, vanish_note=? WHERE id=?`).run(ts, note, r.id);
      for (const b of binds) db.prepare('DELETE FROM voucher_bind WHERE id=?').run(b.id);
      for (const d of ds) {
        // 保留 ncc_num / ncc_pk_voucher 作痕迹：前端显示「原写入 11 期 13 号（NCC 已删除）」
        db.prepare(`UPDATE voucher_draft SET status='draft', ncc_vanished_at=?, ncc_vanish_note=?, updated_at=? WHERE id=?`).run(ts, note, ts, d.id);
      }
      marked.push({ id: r.id, pk: r.pk_voucher, period: r.period, voucherNo: r.voucher_no, amountCents: r.debit_cents, summary: r.summary, binds: binds.length, drafts: ds.map(d => ({ id: d.id, draftNo: d.draft_no })) });
    }
  }
  return { marked, revived, skipped };
}

/** NCC 一路：逐簿索引 → 期间起点过滤 → 分录回填 → 熔断 → 事务 upsert → 消失检测 */
function runNcc(opt = {}) {
  const c = cfg();
  const t0 = Date.now();
  const year = Number(opt.year) || new Date().getFullYear();
  const books = scopeKeys();
  const apiDir = nccApiDir();
  const runId = startRun('ncc', 'voucher_index', { rangeStart: `${year}-01-01`, rangeEnd: `${year}-12-31` });
  try {
    const perBook = {};
    let indexFailed = [];
    // 索引：逐簿跑（2.1 fetchIndex 也是逐簿），单簿失败不影响其它簿
    for (const book of books) {
      const r = runScript('ncc_pk_sync.js', [String(year), book], { timeoutMs: TIMEOUT.nccIndex, env: { NCC_API_DIR: apiDir } });
      if (!r.ok) { indexFailed.push({ book, error: (r.stderr || r.stdout || '').slice(-300) }); }
    }
    if (indexFailed.length === books.length) {
      const detail = indexFailed.map(x => `${x.book}:${x.error}`).join('｜');
      const session = /会话|登录|解密|401/.test(detail);
      throw err(session ? 'AUTH_EXPIRED' : 'NCC_QUERY_FAILED',
        session ? `NCC 会话不可用：请先在设置页点「刷新 NCC 会话」（或确认 Chrome 已登录 NCC）。明细：${detail.slice(0, 400)}`
          : `NCC 凭证索引全部失败：${detail.slice(0, 500)}`);
    }

    const all = [];
    for (const book of books) {
      if (indexFailed.some(x => x.book === book)) { perBook[book] = { error: '索引抓取失败，本簿跳过' }; continue; }
      const idx = readJson(path.join(v1Data(), `ncc_index_${book}.json`), null);
      if (!idx || !Array.isArray(idx.vouchers)) { perBook[book] = { error: '索引文件缺失/结构异常，本簿跳过' }; continue; }
      const { vouchers, invalid } = normalizeVoucherIndex(idx, book);
      const from = periodFromOf(book);
      const kept = from ? vouchers.filter(v => { const p = v.fiscalYear && v.period ? `${v.fiscalYear}-${String(v.period).padStart(2, '0')}` : null; return !p || p >= from; }) : vouchers;
      const skippedBefore = vouchers.length - kept.length;
      all.push(...kept);
      perBook[book] = { fetched: idx.vouchers.length, valid: kept.length, invalid: invalid.length, ...(skippedBefore ? { skippedBefore, periodFrom: from } : {}) };
    }

    const dbR = dbm.open(c);
    let baseCount = 0;
    try { baseCount = dbR.prepare('SELECT COUNT(*) c FROM ncc_voucher').get().c; } finally { try { dbR.close(); } catch (e) { /* ignore */ } }
    assertNotEmpty(all, 'NCC 凭证');
    assertNoShrink(all.length, baseCount, { source: 'NCC 凭证', limit: c.app.thresholds.shrinkLimit, minRows: c.app.thresholds.minRowsForShrink });

    // 分录：多簿逐本补齐（脚本按索引补缺、幂等；单簿失败不影响凭证主数据）
    const cardsFail = [];
    for (const book of books) {
      if (perBook[book] && perBook[book].error) continue;
      const r = runScript('ncc_cards_fill.js', [book, '9999'], { timeoutMs: TIMEOUT.nccCards, env: { NCC_API_DIR: apiDir } });
      if (!r.ok) cardsFail.push({ book, error: (r.stderr || r.stdout || '').slice(-200) });
    }
    const cards = readJson(path.join(v1Data(), 'ncc_cards_cache.json'), { records: {} });

    const result = withWriteTx(db => {
      const r1 = upsertVouchers(db, all);
      let lines = 0, filled = 0;
      for (const [key, rec] of Object.entries((cards && cards.records) || {})) {
        const book = rec.book || String(key).split('|')[0];
        if (!books.includes(book)) continue;
        const vid = r1.idByPk.get(rec.pk);
        if (!vid) continue;
        if (db.prepare('SELECT 1 x FROM ncc_voucher_line WHERE voucher_id=? LIMIT 1').get(vid)) continue;
        const norm = normalizeCard(rec);
        if (!norm.lines.length) continue;
        lines += replaceLines(db, vid, norm.lines);
        filled++;
      }
      const seen = loadRawSeen(db, 'ncc', 'voucher_index');
      const raw = writeRaw(db, {
        sourceSystem: 'ncc', sourceType: 'voucher_index', runId, seen,
        items: all.map(v => ({ sourceId: v.pkVoucher, payload: v })),
      });
      logOperation(db, {
        operationType: 'sync_daily', objectType: 'fetch_run', objectId: runId,
        after: { source: 'ncc', vouchers: all.length, inserted: r1.inserted, updated: r1.updated, lines, filled, raw: raw.inserted, perBook },
      });
      return { ...r1, lines, filled, raw };
    });

    // 消失检测：独立事务（失败不影响同步结果，2.1 同口径）
    let vanish;
    try {
      vanish = withWriteTx(db => detectVanished(db, books.filter(b => !(perBook[b] && perBook[b].error)), year, all));
    } catch (e) {
      vanish = { marked: [], revived: [], skipped: [], error: e.message };
    }

    finishRun(runId, {
      status: 'ok', total: all.length, inserted: result.inserted, updated: result.updated,
      detail: { perBook, lines: result.lines, filledVouchers: result.filled, raw: result.raw, ms: Date.now() - t0, version: VERSION, vanished: vanish, cardsFail, indexFailed },
    });
    return {
      source: 'ncc', ok: true, ms: Date.now() - t0, runId, year,
      fetched: all.length, perBook,
      inserted: result.inserted, updated: result.updated, unchanged: result.unchanged,
      lines: result.lines, filledVouchers: result.filled,
      vanished: { marked: vanish.marked ? vanish.marked.length : 0, revived: vanish.revived ? vanish.revived.length : 0, skipped: vanish.skipped || [], error: vanish.error || null },
      indexFailed, cardsFail,
      docIds: [],
    };
  } catch (e) {
    try { finishRun(runId, { status: e.code === 'EMPTY_UNEXPECTED' || e.code === 'SHRINK_SUSPECT' ? 'aborted' : 'failed', error: String(e.message).slice(0, 900), detail: { version: VERSION } }); }
    catch (e2) { /* 不掩盖原始错误 */ }
    throw e;
  }
}

// ────────────────────────────── 易税开票申请（附加税三项） ──────────────────────────────

/**
 * 易税「项目开票申请」腿（2026-12-14，方案 1）
 *
 * 为什么单独一条腿：开票申请与发票明细是两套接口、两套口径，混进 runYishui 的同一个事务里
 * 会让主同步的成败被一个附属抓取拖累。这里自成 fetch_run（fetch_type='billing'），
 * 失败只留痕（billing.ok=false + error），不影响 yishui 明细同步结论。
 *
 * 与 OA 的匹配只作建议（见 localwrite/yishui_billing.js#matchBillings）：
 * 匹配到的单把城建/教育/地方教育三项 + billing_id 镜像进 oa_document_field（source='yishui_billing'），
 * 凭证草稿照旧读字段，不需要改渲染口径；匹配不上的申请只进 v3_yishui_billing，等人工或下轮再对。
 */
function runBillingLeg(runDir, targets) {
  const t0 = Date.now();
  const runId = startRun('yishui', 'billing');
  try {
    const script = path.join(v1Dir(), 'yishui_billing.mjs');
    if (!fs.existsSync(script)) throw err('PARSE_FAILED', `抓取脚本不存在：${script}`);
    const r = spawnScript(process.execPath, [script], {
      cwd: v1Dir(), env: { ...process.env, YISHUI_DATA_DIR: runDir },
      encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (r.status !== 0) {
      const session = /标签页未找到|未取到 Admin-Token|登录态/.test(out); // hardcode-guard: allow 与既有易税/OA 会话失效判定同正则口径（本文件 runYishuiQuery 既有行）
      throw err(session ? 'AUTH_EXPIRED' : 'YISHUI_QUERY_FAILED',
        session ? `易税会话不可用（开票申请）：${out.slice(-200)}` : `开票申请抓取失败（退出码 ${r.status}${diagOf(r)}）：${out.slice(-300)}`);
    }
    const file = path.join(runDir, 'yishui_billing.json');
    const j = readJson(file, null);
    if (!j || !Array.isArray(j.rows)) throw err('PARSE_FAILED', `开票申请输出结构异常（缺 rows）：${file}`);

    // 白名单守卫：proId 必须在本次纳入的账簿里，否则整批拒收（同 invdetail 口径）
    const bookOfProId = new Map(targets.map(t => [String(t.proId), t.book]));
    const bad = j.rows.filter(x => !bookOfProId.has(String(x.proId == null ? '' : x.proId)));
    if (bad.length) {
      throw err('FOREIGN_ENTITY', `开票申请熔断：${bad.length} 张来自白名单外项目（${uniq(bad.map(x => `${x.proId || '空'}:${x.proName || ''}`)).slice(0, 6).join('；')}），已整批拒绝入库`);
    }

    const res = withWriteTx(db => require('./yishui_billing').apply(db, j.rows, { bookOfProId, runId }));
    finishRun(runId, {
      status: 'ok', total: j.rows.length, inserted: res.matched, updated: res.kept,
      detail: { ...res, minPeriod: j.minPeriod || null, failed: (j.failed || []).length, ms: Date.now() - t0, version: VERSION, dir: runDir },
    });
    return { ok: true, fetched: j.rows.length, matched: res.matched, kept: res.kept, ambiguous: res.ambiguous, unmatched: res.unmatched, mirrored: res.mirrored, notes: res.notes, notesNote: null, ms: Date.now() - t0 };
  } catch (e) {
    try { finishRun(runId, { status: 'failed', error: String(e.message).slice(0, 600), detail: { version: VERSION, ms: Date.now() - t0 } }); }
    catch (e2) { /* 批次写失败不掩盖原始错误 */ }
    return { ok: false, error: { code: e.code || 'SYNC_FAILED', message: String(e.message).slice(0, 400) }, ms: Date.now() - t0 };
  }
}

// ────────────────────────────── 易税销项明细（开票单逐张发票票源） ──────────────────────────────

/**
 * 易税「销项发票明细」腿（2026-12-25，开票单逐张发票的票源）
 *
 * 开票单生成销项凭证要逐张发票出三行（应收/合同结算/销项税），票只能以真实销项发票为准。
 * 抓取器 fetchers/v1/yishui_sales.mjs 已在（调 /prod-api/invoice/invoiceReport/list，按开票日期区间）；
 * 本腿把结果镜像进 yishui_sales_line（UNIQUE(inv_no)），voucherDraftService#loadDoc 生成开票草稿时按
 * 账簿+购买方+开票日期窗+金额组合 唯一匹配取票。
 *
 * 同 billing 腿：自成 fetch_run（fetch_type='sales'），失败只留痕（sales.ok=false + error），
 * 不影响易税发票明细同步结论。
 */
function runSalesLeg(runDir, targets) {
  const t0 = Date.now();
  const runId = startRun('yishui', 'sales');
  try {
    const script = path.join(v1Dir(), 'yishui_sales.mjs');
    if (!fs.existsSync(script)) throw err('PARSE_FAILED', `抓取脚本不存在：${script}`);
    // 不带参数 = 当年 1 月 1 日至今天（脚本默认口径）
    const r = spawnScript(process.execPath, [script], {
      cwd: v1Dir(), env: { ...process.env, YISHUI_DATA_DIR: runDir },
      encoding: 'utf8', timeout: 300000, maxBuffer: 32 * 1024 * 1024,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (r.status !== 0) {
      const session = /标签页未找到|未取到 Admin-Token|登录态/.test(out);
 // hardcode-guard: allow 与既有易税/OA 会话失效判定同正则口径（本文件既有行）
      throw err(session ? 'AUTH_EXPIRED' : 'YISHUI_QUERY_FAILED',
        session ? `易税会话不可用（销项明细）：${out.slice(-200)}` : `销项明细抓取失败（退出码 ${r.status}${diagOf(r)}）：${out.slice(-300)}`);
    }
    const file = path.join(runDir, 'yishui_sales.json');
    const j = readJson(file, null);
    if (!j || !Array.isArray(j.rows)) throw err('PARSE_FAILED', `销项明细输出结构异常（缺 rows）：${file}`);

    // book 只按 books.json 易税项目全名精确匹配（匹配不上写 NULL，不猜）
    const bookOfProName = new Map(targets.map(t => [String(t.proName || '').trim(), t.book]));
    const res = withWriteTx(db => require('./yishui_sales').apply(db, j.rows, { bookOfProName, runId }));
    finishRun(runId, {
      status: 'ok', total: res.rows, inserted: res.inserted, updated: res.updated,
      detail: { ...res, ms: Date.now() - t0, version: VERSION, dir: runDir },
    });
    return { ok: true, fetched: res.rows, inserted: res.inserted, updated: res.updated, bookMatched: res.bookMatched, ms: Date.now() - t0 };
  } catch (e) {
    try { finishRun(runId, { status: 'failed', error: String(e.message).slice(0, 600), detail: { version: VERSION, ms: Date.now() - t0 } }); }
    catch (e2) { /* 批次写失败不掩盖原始错误 */ }
    return { ok: false, error: { code: e.code || 'SYNC_FAILED', message: String(e.message).slice(0, 400) }, ms: Date.now() - t0 };
  }
}

// ────────────────────────────── 主流程 ──────────────────────────────

function normalizeSources(src) {
  const arr = Array.isArray(src) ? src.map(x => String(x).trim()).filter(Boolean) : [];
  const out = [];
  for (const s of arr) {
    if (!SOURCES.includes(s)) throw err('PARAM_INVALID', `未知数据源：${s}（可用：${SOURCES.join(' / ')}）`);
    if (!out.includes(s)) out.push(s);
  }
  if (!out.length) throw err('PARAM_INVALID', '必须显式给出 sources（如 ["oa","yishui"]）：不勾选的数据源不会被访问');
  return out;
}

/**
 * 单源执行入口（2026-12-09 新增接缝）
 *
 * 三源并行要靠子进程，因为 runOa/runYishui/runNcc 内部大量 spawnSync，跑在主进程里
 * 会钉死事件循环、根本没有并行的可能。子进程与 daily 的顺序分支走的是**同一套函数**，
 * 所以两条路径的业务口径天然一致，不存在"并行版另写一份"的漂移风险。
 */
function runSource(name, opt = {}) {
  if (name === 'oa') return runOa({ since: opt.since || null, incremental: opt.incremental === true });
  if (name === 'yishui') return runYishui();
  if (name === 'ncc') return runNcc({ year: opt.year });
  throw err('PARAM_INVALID', `未知数据源：${name}（只支持 oa / yishui / ncc）`);
}

const RUNNER_FILE = path.join(__dirname, 'daily_source_runner.js');
const RESULT_MARK = '##WB3_JSON##';

/**
 * 起一个子进程跑单源抓取（非阻塞，供三源并行）。
 * stdout 只认最后一行 ##WB3_JSON##{...}；其余输出（业务日志）原样保留进 message，便于排错。
 * @returns {Promise<{ok:boolean, result?:object, error?:object, raw?:string}>}
 */
function spawnSourceAsync(name, opt = {}) {
  return new Promise((resolve) => {
    const args = [RUNNER_FILE, name];
    if (opt.year) args.push(String(opt.year));
    const timeoutMs = Number(opt.timeoutMs) || 15 * 60 * 1000;   // 兜底：与各源内部超时同量级，防子进程假死
    let stdout = '', stderr = '';
    let done = false, timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    let ch;
    // 2026-12-21：OA 少翻页参数经环境变量传给 runner（不动位置参数，兼容旧调用）
    const childEnv = { ...process.env };
    if (name === 'oa') {
      delete childEnv.WB3_OA_INCR;
      delete childEnv.WB3_OA_SINCE;
      if (opt.since) childEnv.WB3_OA_SINCE = String(opt.since);
      if (opt.incremental) childEnv.WB3_OA_INCR = '1';
    }
    try {
      ch = spawn(process.execPath, args, { cwd: cfg().root, env: childEnv, windowsHide: true });
    } catch (e) {
      return finish({ ok: false, error: { code: 'SYNC_FAILED', message: `子进程起不来：${e.message}` } });
    }
    timer = setTimeout(() => {
      try { ch.kill(); } catch (e) { /* ignore */ }
      finish({ ok: false, error: { code: 'TIMED_OUT', message: `${LABEL[name] || name} 抓取子进程超过 ${Math.round(timeoutMs / 1000)}s 未返回，已终止` } });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    ch.stdout.on('data', d => { stdout += d.toString('utf8'); });
    ch.stderr.on('data', d => { stderr += d.toString('utf8'); });
    ch.on('error', e => finish({ ok: false, error: { code: 'SYNC_FAILED', message: `子进程异常：${e.message}` } }));
    ch.on('close', (code) => {
      const raw = `${stdout}\n${stderr}`;
      const i = stdout.lastIndexOf(RESULT_MARK);
      if (i < 0) {
        return finish({ ok: false, error: {
          code: 'SYNC_FAILED',
          message: `抓取子进程没有返回结果（退出码 ${code}）：${raw.trim().slice(-400) || '无任何输出'}`,
        }, raw });
      }
      const line = stdout.slice(i + RESULT_MARK.length).split('\n')[0];
      let payload = null;
      try { payload = JSON.parse(line); } catch (e) { payload = null; }
      if (!payload || typeof payload !== 'object') {
        return finish({ ok: false, error: { code: 'PARSE_FAILED', message: `抓取子进程返回结果无法解析：${String(line).slice(0, 200)}` }, raw });
      }
      if (payload.ok) return finish({ ok: true, result: payload.result, raw });
      const er = payload.error || {};
      return finish({ ok: false, error: { code: er.code || 'SYNC_FAILED', message: String(er.message || '未知错误'), blockers: er.blockers || null }, raw });
    });
  });
}

/**
 * 并行跑多源：只做编排与结果归并，不碰业务。
 *
 * 抽成独立函数是为了可测——测试注入 spawnOne 假实现就能断言并发、合并顺序、错误映射，
 * 完全不需要连 OA / 易税 / NCC。
 */
async function runSourcesParallel(names, spawnOne, opt = {}) {
  const t1 = Date.now();
  const settled = await Promise.all(names.map(s => Promise.resolve()
    .then(() => spawnOne(s, s === 'oa'
      ? { year: opt.year, since: opt.since || null, incremental: opt.incremental === true }
      : { year: opt.year }))
    .catch(e => ({ ok: false, error: { code: e.code || 'SYNC_FAILED', message: String(e.message || e) } }))));
  const results = {}, errors = [], timings = [];
  names.forEach((s, i) => {
    const r = settled[i] || {};
    if (r.ok && r.result) {
      results[s] = r.result;
      timings.push({ source: s, ms: r.result.ms || (Date.now() - t1) });
    } else {
      const er = r.error || {};
      errors.push({
        source: s, label: LABEL[s], code: er.code || 'SYNC_FAILED',
        message: String(er.message || '子进程未返回结果'), blockers: er.blockers || null,
        ms: Date.now() - t1,
      });
      timings.push({ source: s, ms: Date.now() - t1, failed: true });
    }
  });
  return { results, errors, timings, elapsedMs: Date.now() - t1, parallel: true };
}

/**
 * POST /api/sync/daily
 * body: { apply?:boolean, sources?:['oa','yishui','ncc'], year?:number }
 */
async function daily({ body, _deps } = {}) {
  const b = body || {};
  const apply = b.apply === true;
  const sources = normalizeSources(b.sources);
  const precheck = precheckLocal(sources);

  if (!apply) {
    return {
      apply: false, version: VERSION, sources,
      message: '预演模式：未抓取、未写库、未连外部系统。确认后传 apply=true 才真正同步',
      precheck,
      willRun: sources.map(s => ({ source: s, label: LABEL[s], requires: (precheck.find(p => p.key === s) || {}).requires || null })),
      baseline: Object.fromEntries(precheck.filter(p => p.baseline != null).map(p => [p.key, p.baseline])),
      estimate: Object.fromEntries(precheck.filter(p => p.lastCapture != null).map(p => [p.key, p.lastCapture])),
      estimateNote: 'estimate 为上一次抓取快照的条数（不是实时值）；真正条数只有 apply=true 抓完才知道',
    };
  }

  // 测试进程内禁止连外部系统（与 P7 同一道保险；生产为 no-op）
  runtime.assertNoExternal();

  // 外部可达性预检：只对勾选的源做；不可达的源单独失败，不拖累其它源
  const reach = {};
  for (const s of sources) {
    if (s === 'oa' || s === 'yishui') {
      const frag = s === 'oa' ? 'oa.example.com' : 'yishui.example.com:18080/invoice';
      reach[s] = await probeCdp(frag);
    } else if (s === 'ncc') {
      const t = await probeTcp('ncc.example.internal', 8088);
      reach[s] = { ok: t.ok, detail: t.ok ? `内网可达（${t.ms}ms）` : '内网 ncc.example.internal:8088 不可达（未连 HNDEDL_5G 或 VPN）' };
    }
  }

  const t0 = Date.now();
  const results = {};
  const errors = [];
  const timings = [];

  // 前置检查未通过的源直接记错跳过（与顺序分支同口径，顺序在前保持稳定）
  const runnable = [];
  for (const s of sources) {
    if (reach[s] && reach[s].ok === false) {
      errors.push({
        source: s, label: LABEL[s], code: s === 'ncc' ? 'OFFLINE_REQUIRED' : 'AUTH_EXPIRED',
        message: s === 'ncc' ? `NCC 前置检查未通过：${reach[s].detail}，已跳过本路抓取`
          : `${LABEL[s]} 前置检查未通过：${reach[s].error || '用于自动化的 Chrome 里没有已登录的标签页'}，已跳过本路抓取`,
        ms: 0,
      });
      timings.push({ source: s, ms: 0, failed: true });
      continue;
    }
    runnable.push(s);
  }

  /**
   * 2026-12-09：三源并行（P2）
   *
   * 为什么必须用子进程：runOa/runYishui/runNcc 内部大量 spawnSync + 同步 HTTP 解析，
   * 放在主进程里 Promise.all 也还是硬串行。改成"每源一个子进程"后，总时长从
   * 各源相加变成取最大值（实测 OA 17.5s / 易税 7s / NCC 2s → 27s 变 17.5s）。
   *
   * 并行只重叠网络等待，不重叠写库：各源仍用自己的事务，SQLite 单写者由
   * busy_timeout=20s 兜住（transaction 都是短的，撞车即等待，不会失败）。
   *
   * 回退：WB3_DAILY_PARALLEL=0 → 走原顺序分支（同一套 runSource，口径不变）。
   * 接缝：_deps.spawnSource 可注入假实现，供测试断言并发、合并顺序与错误映射。
   */
  const wantParallel = String(process.env.WB3_DAILY_PARALLEL || '1') !== '0' && runnable.length > 1;
  // 2026-12-21：OA 少翻页（用户要求）：页签「刷新」body.incremental=true → 每类只抓第 1 页（--pages=1 --merge）；
  //   「立即同步」按上次成功时间水位滚动早停（超 OA_FULL_DAYS 天没全量则自动回退全量，见 oaSinceWatermark）。
  const oaIncr = b.incremental === true;
  const oaSince = (runnable.includes('oa') && !oaIncr) ? oaSinceWatermark() : null;
  if (wantParallel) {
    const spawnOne = (_deps && typeof _deps.spawnSource === 'function') ? _deps.spawnSource : spawnSourceAsync;
    const r = await runSourcesParallel(runnable, spawnOne, { year: b.year, since: oaSince, incremental: oaIncr });
    Object.assign(results, r.results);
    errors.push(...r.errors);
    timings.push(...r.timings);
  } else {
    for (const s of runnable) {
      const t1 = Date.now();
      try {
        results[s] = runSource(s, { year: b.year, since: s === 'oa' ? oaSince : null, incremental: s === 'oa' ? oaIncr : false });
        timings.push({ source: s, ms: results[s].ms || (Date.now() - t1) });
      } catch (e) {
        errors.push({ source: s, label: LABEL[s], code: e.code || 'SYNC_FAILED', message: String(e.message || e), blockers: e.blockers || null, ms: Date.now() - t1 });
        timings.push({ source: s, ms: Date.now() - t1, failed: true });
      }
    }
  }

  if (!Object.keys(results).length) {
    throw err('SYNC_FAILED', `同步全部失败：${errors.map(x => `${x.label} ${String(x.message).slice(0, 120)}`).join('；')}`, { blockers: errors.map(x => `${x.label}：${String(x.message).slice(0, 200)}`) });
  }

  /**
   * 2026-12-09：销方税号回读补齐（必须在状态重算之前）。
   *
   * 为什么需要：易税同步只写票面聚合行，而 invdetail 明细行不带销方税号
   * （字段只有 seller 名称），所以新票 seller_tax_no 先天为空；缺税号的票会在
   * 状态重算里判成 seller_tax_pending（待补销方税号），异常中心天天挂着一批假异常。
   * 而票面三要素在易税发票库（detailQuery/goodsList）里有，按票号只读回读即可（实测 52ms/票）。
   *
   * 范围：只补本轮新建/金额有变的票，且只填空列（invoice_parties 的既有原则，绝不覆盖已有值）。
   * 失败不影响同步结论（同步已落库），只在结果里如实列出。
   */
  let parties = null, partiesNote = null;
  // 2026-12-21：存量自愈——上传/附件抓取自动链（post_upload_auto）没补上销方税号的票也要能自动好，
  //   不能永远挂在「待补抓销方税号」等人工。每轮同步捞一批本地仍缺税号的上传/附件票补试
  //   （只补空列；T0 天然无销方、51/61/95 已按 degrade 豁免，不在此列；易税查不到的下轮再试）。
  let healNos = [];
  try {
    const hc = cfg();
    const hdb = dbm.open(hc);
    try {
      healNos = hdb.prepare(`SELECT invoice_no FROM invoice
          WHERE IFNULL(seller_tax_no,'')=''
            AND source_type IN ('upload','attachment')
            AND invoice_type NOT IN ('T0','51','61','88','90','95')
          ORDER BY id DESC LIMIT 20`).all().map(r => String(r.invoice_no));
    } finally { try { hdb.close(); } catch (e) { /* ignore */ } }
  } catch (e) { healNos = []; }
  const partyNos = uniq([
    ...((results.yishui && results.yishui.taxNoMissing) || []),
    // OA 报销建票（C 方案）同样不带销方：OA 明细只有销方名称、没有税号
    ...((results.oa && results.oa.reimbInv && results.oa.reimbInv.createdNos) || []),
    ...healNos,
  ]);
  if (partyNos.length) {
    try {
      const p = await require('./invoice_parties').fillByNos(partyNos, { operator: 'sync' });
      parties = { checked: p.invNos.length, filled: p.filled, unchanged: p.unchanged, missing: p.missing, failed: p.failed, healCandidates: healNos.length };
    } catch (e) {
      partiesNote = `销方税号补齐未执行：${e.message}（不影响同步结果，下一轮同步会再补）`;
    }
  }

  // 收尾：状态重算（任务书 §1.7 的既定钩子，不重写重算引擎）
  const docIdList = uniq(Object.values(results).flatMap(r => (r && r.docIds) || []).filter(n => Number.isInteger(n) && n > 0));
  let recalc = null, recalcNote = null;
  let staleExceptions = null, staleNote = null;
  if (docIdList.length) {
    try {
      const r = require('./sync').recalcAfterDailySync(docIdList);
      recalc = { docs: r.docs, changed: r.changed, closed: r.closed || 0, byStatus: r.byStatus, exceptions: r.exceptions || null };
      staleExceptions = (r.exceptions && r.exceptions.stale) || 0;
    } catch (e) {
      recalcNote = `状态重算失败（同步结果已落库，重算可单独重跑 POST /api/v3/recalc）：${e.message}`;
    }
  } else {
    recalcNote = `本路未触发状态重算：${sources.map(s => {
      if (results[s] && s === 'yishui') return '易税未新建任何报账单号关联（本次没有票挂到新单据）';
      if (results[s] && s === 'ncc') return 'NCC 只写凭证/分录，不产生 oa_document 行变化';
      if (results[s] && s === 'oa') return 'OA 本轮没有新增或变更单据';
      return `${LABEL[s]} 未成功执行`;
    }).join('；')}`;
  }
  // 2026-12-17：统一过期异常清理——即使本轮没触发状态重算（docIdList 为空），也按当前库事实关闭已过期的存量异常
  if (staleExceptions == null) {
    try { staleExceptions = require('./sync').cleanupStaleExceptions(); }
    catch (e) { staleNote = `过期异常清理失败：${e.message}`; }
  }

  /**
   * 收尾链（自动采集 / 算抵扣额 / 表单发票抓取）—— 2026-12-09 P1 异步化
   *
   * 为什么改：这三步合计约 52s（其中易税 4s 写节流是物理下限，压不下去），但它们不产出
   * "同步结果"，只是把票往前推一步。人点完同步只想看台账有没有更新，没必要为收尾链干等 ——
   * 台账与单据状态（上面的 recalc）在返回时已经是最新的。
   *
   * 怎么改：唯一执行体在 post_sync.runTail（前台 inline 与后台子进程共用同一份，避免两条路逻辑分叉）。
   * 默认提交后台任务、走子进程（collect/attach 内部有网关 IO 与 CDP，放主服务进程会拖慢页面响应）。
   * 退回旧语义：body.postSync='inline' 或环境变量 WB3_POST_SYNC=inline。
   *
   * 顺序不可换：采集 → 算抵扣额 → 表单发票抓取（依赖重算后的「待补票」状态）→ 附件上传后补算抵扣额。
   * 为什么采集在算抵扣之前：采集完当轮明细行可能还没抓回来，算抵扣走的是"本地已有明细行"的票，
   * 新采集的下一轮同步自然接上。
   * 失败不影响同步结论（同步已落库），后台链的结论在 job_run（job_key='post_sync'）里如实留痕。
   */
  // 调度与手动重试子进程的批次由父进程给定。普通页面请求没有 daily_sync 记录，不接受请求体伪造批次。
  const dailyRunId = process.env.WB3_SCHEDULER_CHILD === '1' ? Number(process.env.WB3_DAILY_SYNC_RUN_ID) : null;
  const tailOptions = {
    dailyRunId: Number.isSafeInteger(dailyRunId) && dailyRunId > 0 ? dailyRunId : null,
    trigger: b.trigger || 'manual',
    sources,
    collectLimit: Number(b.collectLimit) || null,
    deductionLimit: Number(b.deductionLimit) || null,
    attachLimit: Number(b.attachLimit) || null,
    // 2026-12-11：借款单收款信息补抓每轮上限（每单 1~2s，默认 30 单；幂等，抓过的下一轮不再打 OA）
    loanPayeeLimit: Number(b.loanPayeeLimit) || null,
    // 只传"本次跑了哪些源"，runTail 据此决定要不要跑 attach / collect（不传整份 results，避免大对象落库）
    results: { oa: results.oa ? {} : null, yishui: results.yishui ? {} : null },
  };
  const postSyncInline = b.postSync === 'inline' || process.env.WB3_POST_SYNC === 'inline';
  // 2026-12-10：body.postSync='skip' 只停在抓取+落库，不跑收尾链（自动采集/算抵扣额/附件抓取/乘车人提取）。
  // 用途：只验证抓取落库链路的排查场景，避免顺带触发对外部系统的写操作。默认行为不变。
  const postSyncSkip = b.postSync === 'skip';
  let postSync = null;
  let collectAuto = null, collectAutoNote = null;
  let deductionAuto = null, deductionAutoNote = null;
  let attachGrab = null, attachGrabNote = null;
  let loanPayee = null, loanPayeeNote = null;
  let passengerAuto = null, passengerAutoNote = null;
  if (!postSyncSkip && (results.yishui || results.oa)) {
    const tail = require('./post_sync');
    if (postSyncInline) {
      const reserved = tail.reserve(tailOptions);
      if (reserved.accepted) {
        const t = await tail.run(reserved.jobId);
        ({ collectAuto, collectAutoNote, deductionAuto, deductionAutoNote, attachGrab, attachGrabNote, loanPayee, loanPayeeNote, passengerAuto, passengerAutoNote } = t);
        if (t.status !== 'ok') collectAutoNote = t.detail.warn;
      } else postSync = reserved;
    } else postSync = tail.submit(tailOptions);
  }

  return {
    apply: true, version: VERSION, sources,
    precheck, reach,
    results, errors,
    timing: timings.sort((a, b2) => b2.ms - a.ms),
    recalc, recalcNote,
    staleExceptions, staleNote,
    parties, partiesNote,
    postSync,
    deductionAuto, deductionAutoNote, collectAuto, collectAutoNote,
    attachGrab, attachGrabNote,
    loanPayee, loanPayeeNote,
    passengerAuto, passengerAutoNote,
    elapsedMs: Date.now() - t0,
  };
}

module.exports = {
  daily,
  runSource,
  spawnSourceAsync,
  _internals: {
    runSourcesParallel, spawnSourceAsync, runSource, runBillingLeg, runSalesLeg,
    normalizeSources, normalizeYishuiRow, normalizeYishuiRows, upsertYishuiLines, upsertInvoices, findMissingTaxNo, findVanished, linkByDocNo,
    normalizeOaRows, upsertDocs, backfillMissingAmounts, filterDoneRows, resolveProject, extractProjectName,
    normalizeVoucherIndex, normalizeCard, upsertVouchers, replaceLines, detectVanished,
    assertNotEmpty, assertNoShrink, matchBook, bookOfProject, periodFromOf, toCents,
  },
};
