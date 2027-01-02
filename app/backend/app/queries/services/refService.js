'use strict';
// 3.0 原生模块（2026-12-17 Phase 5：自 queries/legacy 原生化，口径不变）
/**
 * NCC 参照解析（科目 PK / 辅助核算档案）
 *
 * 两条铁律：
 *   1 **科目 PK 不跨账簿通用**（实测松岭 100501 与梅园同码不同 PK），必须按 book 取 ncc_ref。
 *   2 客商/人员档案 PK 是集团级的，跨账簿可复用，因此缓存在 ncc_ref(book=NULL 或任一 book) 即可。
 *
 * 取数顺序：本地 ncc_ref → skill 的 subjects.json（只含松岭用过的）→ 现查 NCC（仅显式 live=true）。
 * 查不到就返回 null，由上层阻断（绝不猜 PK：错了会保存成功但成孤儿行、不入余额）。
 */
const fs = require('../support/fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('../support/deny').child_process;
const { get, all, run } = require('../support/db');
const { now } = require('../support/date');
const { defaultBook } = require('../support/config');

const { V21_TOOLS } = require('../support/paths');
const API_DIR = require('../../../lib/selfpaths').nccApiDir(process.env.NCC_API);

let _skill = null;
function skill() {
  if (_skill !== null) return _skill;
  try {
    _skill = JSON.parse(fs.readFileSync(path.join(API_DIR, 'subjects.json'), 'utf8'));
  } catch (e) { _skill = { subjects: {}, aux: {} }; }
  return _skill;
}

/** 科目 PK（账簿级）。ncc_ref/skill 都未命中时现查 NCC 兜底（命中即写缓存） */
function subjectPk(book, code) {
  if (!book || !code) return null;
  const c = String(code);
  const r = get("SELECT pk FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?", [book, c]);
  if (r && r.pk) return r.pk;
  // 兜底：skill 的 subjects.json 只有松岭一套
  if (book === 'proj_a' && skill().subjects[c]) return skill().subjects[c].pk;
  // 按需补抓：实时问一次参照接口（2026-11-12 加，草稿 34 缺 100502 教训）
  return liveSubjectPk(book, c);
}

function subjectName(book, code) {
  const r = get("SELECT name FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?", [book, String(code)]);
  if (r && r.name) return r.name;
  const s = skill().subjects[String(code)];
  return s ? s.name : null;
}

/** 账簿内是否存在该科目（不依赖余额表：本期没余额的科目也要能记账） */
function hasSubject(book, code) {
  return !!subjectPk(book, code);
}

/**
 * 按需补抓：ncc_ref/skill 都没有时，子进程现查 NCC 科目参照，命中即写 ncc_ref。
 * 同 book+code 查无此码的结果做 60 秒进程内负缓存，防止校验循环里反复打接口。
 */
const _subjMiss = new Map();   // 'book|code' -> ts(ms)
/** 科目现查的「会话过期」记录：'book|code' -> ts(ms)。校验据此区分「账簿没这个科目」和「查不动」 */
const _subjSessionErr = new Map();
function subjectLookupSessionStale(book, code) {
  const ts = _subjSessionErr.get(`${book}|${String(code)}`);
  return !!ts && Date.now() - ts < 5 * 60 * 1000;
}
function liveSubjectPk(book, code) {
  const key = `${book}|${code}`;
  const lastMiss = _subjMiss.get(key);
  if (lastMiss && Date.now() - lastMiss < 60000) return null;
  const script = path.join(V21_TOOLS, 'ncc_subject_lookup.js');
  if (!fs.existsSync(script)) return null;
  ensureSessionFresh(book);
  const res = spawnSync(process.execPath, [script, book, String(code)],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const out = JSON.parse(String(res.stdout).trim().split('\n').pop());
    if (!out || !out.ok || !out.pk) {
      // 会话过期：不是「本账簿无此科目」，记下来让校验说人话（否则用户会去改科目码）
      if (out && out.code === 'NCC_SESSION') _subjSessionErr.set(key, Date.now());
      else _subjSessionErr.delete(key);
      _subjMiss.set(key, Date.now());
      // 会话过期时顺手刷新一次，下次校验就能命中（限流在 ensureSessionFresh / forceRefresh 里）
      if (out && out.code === 'NCC_SESSION' && forceRefresh(book)) {
        const res2 = spawnSync(process.execPath, [script, book, String(code)],
          { encoding: 'utf8', timeout: 30000, windowsHide: true });
        if (res2.status === 0 && res2.stdout) {
          const o2 = JSON.parse(String(res2.stdout).trim().split('\n').pop());
          if (o2 && o2.ok && o2.pk) { _subjSessionErr.delete(key); _subjMiss.delete(key); cacheSubject(book, o2); return o2.pk; }
        }
      }
      return null;
    }
    _subjSessionErr.delete(key);
    cacheSubject(book, out);
    return out.pk;
  } catch (e) { return null; }
}

/**
 * 缓存回写是「加速」不是「必需」：3.0 的校验/预检跑在只读查询层（support/db 的 run 直接抛 READ_ONLY），
 * 这里把缓存写失败吞掉即可 —— 报文/PK 照常返回，下次仍能从 skill 或现查拿到。
 * 2026-12-18：生成 799（示例金租首次出现、仅在 skill 档案里）时 validateLines → cacheAux → 拒绝 db.run，
 * 整单生成 403；只读路径不该因写缓存失败而失败。（可写路径如 localwrite/aux_lookup 仍正常落缓存）
 */
function tryCacheWrite(fn) {
  try { fn(); } catch (e) { if (!e || e.code !== 'READ_ONLY') throw e; }
}

/** 写/更 ncc_ref 科目行（与 tools/fetch_book_subjects.js --apply 同款落库口径） */
function cacheSubject(book, v) {
  tryCacheWrite(() => {
    const ts = now();
    const row = get("SELECT id FROM ncc_ref WHERE ref_type='subject' AND book=? AND code=?", [book, String(v.code)]);
    if (row) {
      run('UPDATE ncc_ref SET pk=?, name=?, path=?, updated_at=? WHERE id=?', [v.pk, v.name || null, v.path || null, ts, row.id]);
    } else {
      run(`INSERT INTO ncc_ref (ref_type, book, pk, code, name, path, updated_at)
           VALUES ('subject',?,?,?,?,?,?)`, [book, v.pk, String(v.code), v.name || null, v.path || null, ts]);
    }
  });
}

/** 缓存辅助档案报文 */function cacheAux(kind, name, payload) {
  tryCacheWrite(() => {
    const refType = kind === 'person' ? 'staff'
      : (kind === 'team' ? 'team' : (kind === 'project' ? 'project' : 'customer'));
    const ts = now();
    const row = get('SELECT id FROM ncc_ref WHERE ref_type=? AND code=?', [refType, name]);
    const json = JSON.stringify(payload);
    if (row) {
      run('UPDATE ncc_ref SET payload_json=?, name=?, pk=?, updated_at=? WHERE id=?',
        [json, name, payload.m_pk_checkvalue, ts, row.id]);
    } else {
      run(`INSERT INTO ncc_ref (ref_type, book, pk, code, name, path, payload_json, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`, [refType, null, payload.m_pk_checkvalue, name, name, null, json, ts]);
    }
  });
}

/**
 * 辅助核算报文。kind: person | counterparty | team（班组，defdoc 类辅助）
 * @param {object} opt { live:boolean, subjectPk:string }
 */
function auxPayload(book, kind, name, opt = {}) {
  return auxResolve(book, kind, name, opt).payload;
}

/**
 * 同 auxPayload，但把「为什么查不到」也带出来（2026-11-16 修 ERP-ID0059）。
 *
 * 事故：ncc_session.json 72 小时没刷新 → 现查客商返空 → 上层只拿到 null →
 * 报「辅助核算不可用：客商 XXX（请核对名称是否与 NCC 档案完全一致）」，
 * 实际档案一直都在，刷新会话后一次命中。名称提示把用户引到完全错的方向。
 *
 * @returns {{payload:object|null, error:{code:string,message:string,candidates?:Array}|null, source:string}}
 *   error.code: NCC_NO_RESULT（真没有这个档案）| NCC_NO_EXACT（只有近似，candidates 带候选）
 *             | NCC_SESSION（会话过期，要刷新）| NCC_API
 */
/** 名称归一化（判定同名用，不改写档案）：NFKC 转半角 + 去空白 */
function normName(s) {
  return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '');
}

function auxResolve(book, kind, name, opt = {}) {
  const nm = String(name || '').trim();
  if (!nm) return { payload: null, error: null, source: 'empty' };

  // 1) 本地缓存（必须核对档案名：历史「近似即采用」可能把 A 的报文存在 B 的键下）
  const refType = kind === 'person' ? 'staff'
    : (kind === 'team' ? 'team' : (kind === 'project' ? 'project' : 'customer'));
  const cached = get('SELECT payload_json FROM ncc_ref WHERE ref_type=? AND code=?', [refType, nm]);
  if (cached && cached.payload_json) {
    try {
      const p = JSON.parse(cached.payload_json);
      if (p && normName(p.m_checkvaluename) === normName(nm)) {
        return { payload: p, error: null, source: 'cache' };
      }
      // 键是 nm、档案名却不是 nm → 错挂的旧缓存，跳过，走现查纠正
    } catch (e) { /* 落坏则继续往下 */ }
  }
  // 2) skill 已用过的档案（松岭口径）
  const s = skill().aux || {};
  // 人员 0002 / 客商 0004 / 班组 bz（defdoc 类，如「未确认」9999）/ 项目 0010
  const want = kind === 'person' ? '0002'
    : (kind === 'team' ? 'bz' : (kind === 'project' ? '0010' : '0004'));
  const cand = [];
  for (const [k, v] of Object.entries(s)) {
    if (v && v.m_checktypecode === want && normName(v.m_checkvaluename) === normName(nm)) cand.push(v);
  }
  if (cand.length) { cacheAux(kind, nm, cand[0]); return { payload: cand[0], error: null, source: 'skill' }; }

  // 3) 现查 NCC（仅显式开启）
  if (!opt.live) return { payload: null, error: null, source: 'skipped' };
  // 班组（bz 自定义档案）没有可用的现查接口，查不到 ≠ 档案不存在，不能报成「缺档」
  if (kind === 'team') {
    return { payload: null, error: { code: 'NCC_UNSUPPORTED', message: '班组属于 NCC 自定义档案，参照接口暂未打通，无法现查' }, source: 'unsupported' };
  }
  // 3a 会话文件年龄超 8 小时 → 先刷一次（限流 5 分钟，避免每次保存都卡 CDP）
  book = book || defaultBook();
  if (!book) return { payload: null, error: { code: 'PARAM_INVALID', message: '没有启用的默认账簿' }, source: 'skipped' };
  ensureSessionFresh(book);
  let r = syncCall(kind, { name: nm, book, subjectPk: opt.subjectPk || null });
  if (r.payload) { cacheAux(kind, nm, r.payload); return { payload: r.payload, error: null, source: 'live' }; }
  // 3b 报的是会话错误 → 强制再刷一次会话重查（限流 60 秒），把「过期」和「没这个档案」彻底分开
  if (r.error && r.error.code === 'NCC_SESSION' && forceRefresh(book)) {
    r = syncCall(kind, { name: nm, book, subjectPk: opt.subjectPk || null });
    if (r.payload) { cacheAux(kind, nm, r.payload); return { payload: r.payload, error: null, source: 'live-after-refresh' }; }
  }
  return { payload: null, error: r.error || { code: 'NCC_API', message: '现查未返回结果' }, source: 'live' };
}

/** 会话文件过期就先借一次；限流 5 分钟（refresh 要走 CDP，无 Chrome 时会失败但很快返回） */
let _sessTriedAt = 0;
function ensureSessionFresh(book) {
  if (Date.now() - _sessTriedAt < 5 * 60 * 1000) return false;
  let sess; try { sess = require('./nccSessionService'); } catch (e) { return false; }
  let st; try { st = sess.info(); } catch (e) { return false; }
  if (!st.stale) return false;
  _sessTriedAt = Date.now();
  try {
    const target = book || defaultBook();
    return !!target && !!sess.refresh({ book: target, timeoutMs: 25000 }).ok;
  } catch (e) { return false; }
}

/** 明确报「会话错」时强制重借，按账簿限流 60 秒 */
const _forceAt = new Map();
function forceRefresh(book) {
  const k = book || defaultBook();
  if (!k) return false;
  const last = _forceAt.get(k) || 0;
  if (Date.now() - last < 60 * 1000) return false;
  _forceAt.set(k, Date.now());
  let sess; try { sess = require('./nccSessionService'); } catch (e) { return false; }
  try { return !!sess.refresh({ book: k, timeoutMs: 25000 }).ok; } catch (e) { return false; }
}

/**
 * client.js 是 async 的，这里用子进程桥接（tools/ncc_ref_lookup.js），
 * 保持本模块同步语义，调用方不需要改造。
 *
 * @returns {{payload:object|null, error:{code,message}|null}}
 *   错误码来自 ncc_ref_lookup：NCC_NO_RESULT / NCC_SESSION / NCC_API
 */
function syncCall(kind, params) {
  // 项目档案走独立端点（ProjectDefaultGridRef.do），参数形状也不同（book + 名称）
  if (kind === 'project') {
    const proj = path.join(V21_TOOLS, 'ncc_project_lookup.js');
    if (!fs.existsSync(proj)) return { payload: null, error: { code: 'NCC_API', message: `找不到 ${proj}` } };
    const rs = spawnSync(process.execPath, [proj, params.book, params.name],
      { encoding: 'utf8', timeout: 30000, windowsHide: true });
    return parseLookup(rs);
  }
  const script = path.join(V21_TOOLS, 'ncc_ref_lookup.js');
  if (!fs.existsSync(script)) return { payload: null, error: { code: 'NCC_API', message: `找不到 ${script}` } };
  const res = spawnSync(process.execPath, [script, kind, params.name, params.book, params.subjectPk || ''],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  return parseLookup(res);
}

/** 子进程输出（单行 JSON）→ {payload,error}；三个查询工具口径一致 */
function parseLookup(res) {
  if (res.status !== 0 || !res.stdout) {
    return { payload: null, error: { code: 'NCC_API', message: String(res.stderr || '现查进程失败').slice(0, 200) } };
  }
  try {
    const out = JSON.parse(String(res.stdout).trim().split('\n').pop());
    if (out && out.ok && out.payload) return { payload: out.payload, error: null };
    return {
      payload: null,
      error: {
        code: (out && out.code) || 'NCC_API',
        message: (out && out.err) || '现查失败',
        // 只近似不同名时把候选带上去，让人自己认领，绝不自动挑一条（2026-11-16 用户第 2 条）
        candidates: (out && Array.isArray(out.candidates)) ? out.candidates : null,
      },
    };
  } catch (e) {
    return { payload: null, error: { code: 'NCC_API', message: e.message } };
  }
}

/** 账簿是否有写入 NCC 的参数（org / vouchertype） */
function bookWriteCfg(book) {
  try {
    const cfg = require('../support/config').load();
    const b = (cfg.books.books || []).find(x => x.key === book);
    if (!b) return null;
    return { pk: b.pk, ncc: b.ncc || null, label: b.label };
  } catch (e) { return null; }
}

/**
 * 账簿对应的 NCC 项目档案名（「项目」辅助核算 0010 的值）。
 *
 * 四本账簿都是「一个账簿 = 一个项目」，所以这张凭证该挂哪个项目是确定的，不需要人填。
 * 取值优先级：books.json → auxProject（显式配置，查不到时用它纠偏）
 *           → yishui.proName（易税侧项目名，与 NCC 档案名一致的可能性最高）
 *           → ncc.name 去掉「-基准账簿」后缀。
 *
 * 注意：**不能假设一定对得上**。2026-11-17 实测：松岭/梅园/枫林三个名字在 NCC 项目档案里
 * 精确命中，竹溪那本查不到（NCC 项目档案里没有「竹溪」两字）。查不到时按「缺档」阻断，
 * 由人核对名称后在 books.json 里加 auxProject —— 宁可不填，也不能挂错项目。
 */
function projectNameOf(book) {
  try {
    const cfg = require('../support/config').load();
    const b = (cfg.books.books || []).find(x => x.key === book);
    if (!b) return null;
    if (b.auxProject) return String(b.auxProject).trim();
    if (b.yishui && b.yishui.proName) return String(b.yishui.proName).trim();
    if (b.ncc && b.ncc.name) return String(b.ncc.name).replace(/[-－]基准账簿$/, '').trim();
    return null;
  } catch (e) { return null; }
}

module.exports = {
  subjectPk, subjectName, hasSubject, auxPayload, auxResolve, cacheAux, bookWriteCfg, projectNameOf, API_DIR,
  ensureSessionFresh, subjectLookupSessionStale,
};
