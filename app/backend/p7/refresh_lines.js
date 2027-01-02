'use strict';
/**
 * P7-#9 / #13  从 NCC 刷新凭证分录
 *   #9  POST /api/vouchers/:id/refresh-lines        参数取自本地凭证（id → book/period/no）
 *   #13 POST /api/settings/refresh-voucher-lines    参数直接取请求体（book/period/no[/year]）
 *
 * 等价移植对象：
 *   - #9  2.1 controllers/vouchers.js#refreshLines → services/voucherDraftService.js#refreshLines
 *         → spawnSync tools/refresh_voucher_lines.js --book --period --no --year
 *   - #13 2.1 controllers/settings.js#refreshVoucherLines（同一个工具，参数来源不同）
 *
 * 实现选择（需审计确认，已记入报告）：
 *   任务书写"复用 ncc_real.js 的 voucherSearch/voucherByPk 读接口"。实测两者都**不是**卡片接口：
 *   voucherByPk 只回凭证头（期间/号/合计/摘要），voucherSearch 只回列表行，都拿不到分录明细。
 *   分录明细必须走 NCC 的卡片查询（`pageType:'card'` + `data.voucher.details`），这套解析在 3.0 自己
 *    vendored 的 `backend/fetchers/v1/ncc_query.js#voucherCards` 里（P0.5 迁入的 v1 副本，2.1 的
 *   refresh_voucher_lines.js 用的就是它）。因此这里**复用该函数**，不另写一份卡片解析——卡片布局会漂移
 *   （dir 从 [52] 漂到 [51]，负数金额踩过坑），重写一遍等于把坑再踩一遍。
 *   代价：它读的是 `~/.workbuddy/.../ncc_session.json`（共享会话文件），不是 ncc_real 的"当场借会话"。
 *   会话过期时的报错由 v1 客户端给出，本模块原样透出并提示"先点刷新 NCC 会话"。
 *
 * 安全阀（照抄 2.1 工具）：
 *   ① 写前按 pk 核对：本地 pk 与 NCC 卡片 pk 不同 → 拒绝写入（凭证号重排，必须先按 PK 定位）
 *   ② 借贷必须平衡且非空，否则拒绝写入
 *   ③ 只在 apply:true 时写；写前落 operation_log（before/after 全量分录摘要）
 */
const dbm = require('../repo/db');
const { cfg, withWriteTx, now, logOperation, err } = require('../localwrite/_core');

const S = v => (v == null ? '' : String(v));
const cents = (l, keys) => { for (const k of keys) if (l[k] != null && l[k] !== '') return Number(l[k]); return 0; };

function parseLines(card) {
  return (card.lines || []).map(l => {
    const drYuan = cents(l, ['debit']);
    const crYuan = cents(l, ['credit']);
    const dr = Math.round(drYuan * 100);
    const cr = Math.round(crYuan * 100);
    const dir = l.dir || (dr ? '借' : (cr ? '贷' : null));
    const code = S(l.code || l.subject || '');
    return {
      direction: dir, subject_code: code || null, subject_name: null,
      subject_path: l.subject_path || l.subject || null,
      summary: l.summary || null,
      debit_cents: dir === '借' ? dr : (dr || 0),
      credit_cents: dir === '贷' ? cr : (cr || 0),
      aux_json: l.auxList ? JSON.stringify(l.auxList) : null,
      line_date: l.date || null,
    };
  });
}

function brief(rows) {
  return rows.map(l => `${l.line_no}|${l.direction}|${l.subject_code}|借${l.debit_cents}|贷${l.credit_cents}`);
}

async function doRefresh({ book, period, no, year, apply }) {
  require('../gateway/runtime').assertNoExternal();
  const p2 = String(period).padStart(2, '0');
  const yr = Number(year) || new Date().getFullYear();

  const dB = dbm.open(cfg());
  let v; let before;
  try {
    v = dB.prepare(`SELECT id, pk_voucher, book, fiscal_year, period, voucher_no, summary
      FROM v3_ncc_voucher_active WHERE book=? AND CAST(period AS INTEGER)=? AND CAST(voucher_no AS INTEGER)=?`)
      .get(book, Number(p2), Number(no));
    if (!v) throw err('NOT_FOUND', `本地找不到凭证：${book} ${yr}-${p2}/${no}`);
    before = dB.prepare(`SELECT line_no, direction, subject_code, subject_path, summary, debit_cents, credit_cents, aux_json
      FROM ncc_voucher_line WHERE voucher_id=? ORDER BY line_no`).all(v.id);
  } finally { dB.close(); }

  // NCC 卡片查询（v1 副本，2.1 同一工具用的就是它）
  const qNcc = require('../fetchers/v1/ncc_query');
  let r;
  try { r = await qNcc.voucherCards({ book, year: yr, period: p2, numStart: Number(no), numEnd: Number(no) }); }
  catch (e) {
    const m = String(e && e.message || e);
    throw err('NCC_QUERY_FAILED', /session|登录|401|会话/i.test(m)
      ? `NCC 会话不可用（先在设置页点「刷新 NCC 会话」）：${m}` : `NCC 卡片查询失败：${m}`);
  }
  const card = (r && r.vouchers || [])[0];
  if (!card) throw err('NCC_NO_RESULT', `NCC 未返回 ${book} ${yr}-${p2}/${no} 的凭证卡片（该期间/号在 NCC 侧可能不存在）`);
  if (S(card.pk) !== S(v.pk_voucher)) {
    throw err('CONFLICT_VERSION', `PK 不一致：本地 ${v.pk_voucher} / NCC ${card.pk}（凭证号已重排，需按 PK 定位后再刷新，不能按号覆盖）`);
  }

  const lines = parseLines(card);
  const sumDr = lines.reduce((n, l) => n + (l.debit_cents || 0), 0);
  const sumCr = lines.reduce((n, l) => n + (l.credit_cents || 0), 0);
  if (!lines.length) throw err('BLOCKED_BY_CHECK', 'NCC 卡片没有分录，拒绝写入（避免把本地分录清空）');
  if (sumDr !== sumCr) throw err('BLOCKED_BY_CHECK', `NCC 卡片借贷不平（借 ${sumDr} 分 / 贷 ${sumCr} 分），拒绝写入`);

  const out = {
    ok: true, apply, version: 'p7-refresh-lines-v1', action: 'refresh-voucher-lines',
    book, year: yr, period: p2, no: Number(no), voucherId: v.id, pk: v.pk_voucher,
    localBefore: brief(before), nccAfter: lines.map((l, i) => `${i + 1}|${l.direction}|${l.subject_code}|借${l.debit_cents}|贷${l.credit_cents}`),
    // 2026-12-14（用户第 3 批）：「重拉本月」要出变化前后对比，光有 brief 字符串没法比出"哪一行变了"。
    //   这里额外带出结构化分录行（纯附加字段，brief/原有字段一字不动，单张刷新的消费方不受影响）。
    localBeforeRows: before, nccRows: lines,
    counts: { localLines: before.length, nccLines: lines.length, sumDr, sumCr },
  };
  if (!apply) return out;

  withWriteTx((db) => {
    db.prepare('DELETE FROM ncc_voucher_line WHERE voucher_id=?').run(v.id);
    const ins = db.prepare(`INSERT INTO ncc_voucher_line (voucher_id,line_no,direction,subject_path,subject_code,subject_name,summary,debit_cents,credit_cents,aux_json,line_date)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    lines.forEach((l, i) => ins.run(v.id, i + 1, l.direction, l.subject_path, l.subject_code, l.subject_name, l.summary, l.debit_cents, l.credit_cents, l.aux_json, l.line_date));
    logOperation(db, {
      operationType: 'refresh_voucher_lines', objectType: 'voucher', objectId: v.id,
      before: { lines: brief(before) },
      after: { lines: out.nccAfter, at: now(), source: 'ncc voucherCards', pk: v.pk_voucher },
    });
  });
  const dB2 = dbm.open(cfg());
  try {
    const afterRows = dB2.prepare(`SELECT line_no, direction, subject_code, subject_path, summary, debit_cents, credit_cents, aux_json
      FROM ncc_voucher_line WHERE voucher_id=? ORDER BY line_no`).all(v.id);
    out.localAfterRows = afterRows;
    out.localAfter = brief(afterRows);
  } finally { dB2.close(); }
  return out;
}

async function refreshLines({ params, body }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) throw err('PARAM_INVALID', '凭证 id 非法');
  const dB = dbm.open(cfg());
  let v;
  try {
    v = dB.prepare('SELECT id, book, fiscal_year, period, voucher_no FROM v3_ncc_voucher_active WHERE id=?').get(id);
    if (!v) throw err('NOT_FOUND', `凭证不存在或已消失（vanished）：${id}`);
  } finally { dB.close(); }
  return doRefresh({ book: v.book, period: v.period, no: v.voucher_no, year: v.fiscal_year, apply: (body || {}).apply === true });
}

async function refreshVoucherLinesByParams({ body }) {
  const b = body || {};
  const book = String(b.book || '').trim();
  const period = String(b.period || '').trim();
  const no = String(b.no == null ? '' : b.no).trim();
  if (!require('../domain/rules/bookScope').scopeBooks(cfg().books).includes(book)) {
    throw err('PARAM_INVALID', 'book 应为范围内已登记的账簿 key');
  }
  if (!/^\d{1,2}$/.test(period)) throw err('PARAM_INVALID', 'period 应为 1-2 位数字');
  if (!/^\d{1,6}$/.test(no)) throw err('PARAM_INVALID', 'no 应为 1-6 位凭证号数字');
  const out = await doRefresh({ book, period, no: Number(no), year: b.year, apply: b.apply === true });
  // 路由中文标签叫"批量刷新"，实际一次只刷一张（2.1 也是如此，调研报告 §#13 已指出）
  out.note = '本接口一次只刷新一张凭证（路由标签"批量"有误导性，2.1 原实现同样是单张）';
  return out;
}

/** 单次「按期间重拉」的凭证张数上限：兜底防误点全库，超过就要求按账簿分批 */
const PERIOD_MAX = 300;
/** 2027-01-02 范围化：月份区间 / 全量是显式选择的操作，上限放宽到 2000（兜底防误点仍在，超了会提示收窄范围） */
const RANGE_MAX = 2000;

/**
 * 2026-12-14（用户第 1 条）POST /api/v3/vouchers/refresh-period —— 「重拉本月」按钮。
 *
 * 与逐张刷新**同一套实现**（复用 doRefresh：PK 一致性校验、借贷平衡校验、审计日志一条不少），
 * 只是把"该期间本地全部未消失凭证"排成队列逐张跑。用途：NCC 里改过分录/拆过行，或凭证号被重排。
 *
 * 参数（2027-01-02 范围化，原「重拉本月」升级为「从 NCC 重拉分录」）：
 *   { periodFrom: 'YYYY-MM', periodTo: 'YYYY-MM', book?: 'proj_a', all?: true, apply: true, trigger: 'ui' }
 *   - 区间含首尾、可跨年；all:true = 全量（本地全部期间）；旧的单月 period 仍兼容（等价 from=to=period）；
 *   - 不给 book = 范围内所有在库账簿；
 *   - apply:false 只比对不写（前端默认走 apply:true，因为动作就叫"重拉"）；
 *   - 必须带 trigger:'ui'：这条会真去翻 NCC，防测试/脚本误触。
 * 返回：{ ok, period, total, changed, unchanged, failed:[{book,period,no,code,message}], items:[...], sync:{...}, ms }
 *   2026-12-15：apply=true 时先自动执行 NCC 号段同步（syncDaily.daily sources:['ncc']），
 *   sync 字段为号段同步摘要（fetched/inserted/updated/vanishedMarked/ms）；同步失败直接 SYNC_FAILED 中止。
 *   changed 用「写前本地分录 vs 写后本地分录」比，口径与 operation_log 的 before/after 完全一致。
 *   2026-12-14 第 3 批：items 只放「有变化 + 失败」，未改动只进 unchanged 计数（116 张全列没人看）；
 *   有变化项带 changes:[{kind:'changed'|'added'|'removed', before, after}] 逐行对比，前端直接渲染两栏。
 */
/**
 * 2026-12-14（用户第 3 批）：分录行差异 —— 「重拉本月」结果面板只列有变化的凭证，
 * 且每张要把**改前 / 改后**逐行列出来，人不用自己开详情逐张对。
 *   比较键 = 方向 + 科目码 + 借贷金额 + **辅助核算**（line_no 由序号决定，不参与比较）。
 *   前四项与 brief() 同口径；辅助核算只在这里参与比较 —— 因为重拉是整行覆盖，辅助不同就是真不同，
 *   不比较它会出现「面板说没变、库里辅助其实被改了」。brief() 本身保持原样（审计日志/单张刷新消费方不变）。
 *   kind: changed（同行内容不同）/ added（NCC 多出来的行）/ removed（NCC 侧没了的行）。
 */
function money(cents) { return (Math.round(Number(cents) || 0) / 100).toFixed(2); }
/** 辅助核算归一化：库里是 JSON 字符串（["客商：X","项目：Y"]），NCC 卡片解析出的也是同一个数组。
 *  null / '' / '[]' / 解析失败统一当空；排序后比较与展示，避免只因顺序不同就报"有变化"。 */
function auxList(l) {
  const raw = l && l.aux_json;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(S).filter(Boolean).sort();
  try {
    const a = JSON.parse(String(raw));
    if (Array.isArray(a)) return a.map(x => S(x && (x.name || x.text) || x)).filter(Boolean).sort();
    if (a == null) return [];
  } catch (e) { /* 非 JSON 就当单条文本 */ }
  return [S(raw)].filter(Boolean);
}
const auxKey = l => auxList(l).join('\u0001');
const auxText = l => auxList(l).join('；');
function lineText(l) {
  const dir = S(l.direction) || (Number(l.debit_cents) ? '借' : '贷');
  const subj = S(l.subject_code) || S(l.subject_path) || '（无科目）';
  const amt = dir === '借' ? money(l.debit_cents) : money(l.credit_cents);
  const aux = auxText(l);
  const sm = S(l.summary) ? `｜${S(l.summary).slice(0, 24)}` : '';
  return `${dir} ${subj} ${amt}${sm}${aux ? `〔${aux}〕` : ''}`;
}
function diffLines(beforeRows, afterRows) {
  const b = beforeRows || [];
  const a = afterRows || [];
  const baseKey = l => `${S(l.direction)}|${S(l.subject_code)}|${Number(l.debit_cents) || 0}|${Number(l.credit_cents) || 0}`;
  const keyOf = l => `${baseKey(l)}|${auxKey(l)}`;
  const out = [];
  for (let i = 0, n = Math.max(b.length, a.length); i < n; i++) {
    const bl = b[i]; const al = a[i];
    if (!bl) { out.push({ kind: 'added', before: '', after: lineText(al) }); continue; }
    if (!al) { out.push({ kind: 'removed', before: lineText(bl), after: '' }); continue; }
    if (keyOf(bl) !== keyOf(al)) {
      // auxOnly：方向/科目/金额都一样，只有辅助核算变了 —— 面板上要能一眼看出来是"辅助"这一档
      out.push({ kind: 'changed', auxOnly: baseKey(bl) === baseKey(al), before: lineText(bl), after: lineText(al) });
    }
  }
  return out;
}

/**
 * 2026-12-15：重拉前先同步 NCC 凭证号段（按 PK 更新 voucher_no / 标 vanished）。
 *   为什么：NCC 删/插凭证会把同期间后续凭证号整体重排，本地仍按旧号段存；
 *   直接按 (book, period, no) 去刷会被 PK 一致性校验全拒（12-15 实测：删 12 期 11 号后
 *   39 张里 29 张 CONFLICT_VERSION，见 doRefresh 第 85 行）。
 *   复用现有「立即同步」的 NCC 源（localwrite/syncDaily.js#daily sources:['ncc']）：
 *   同一套 ncc_pk_sync + upsertVouchers（按 pk 改写 voucher_no）+ detectVanished，不另造逻辑。
 */
async function defaultNccSync({ year, trigger } = {}) {
  const syncDaily = require('../localwrite/syncDaily');
  return syncDaily.daily({ body: { apply: true, sources: ['ncc'], year, trigger: trigger || 'ui' } });
}

/** 把 daily({sources:['ncc']}) 的返回压成结果面板能显示的一行摘要（同步失败直接抛 SYNC_FAILED） */
function summarizeNccSync(r) {
  const res = r && r.results && r.results.ncc;
  if (!res) {
    const errs = ((r && r.errors) || []).map(e => `${(e && (e.label || e.source)) || ''}：${String((e && e.message) || e).slice(0, 200)}`);
    throw err('SYNC_FAILED', `NCC 号段同步未返回结果${errs.length ? '：' + errs.join('；') : ''}`);
  }
  return {
    ok: true,
    fetched: Number(res.fetched) || 0,
    inserted: Number(res.inserted) || 0,
    updated: Number(res.updated) || 0,
    vanishedMarked: Number((res.vanished && res.vanished.marked) || 0),
    vanishedRevived: Number((res.vanished && res.vanished.revived) || 0),
    indexFailed: (res.indexFailed || []).length,
    cardsFail: (res.cardsFail || []).length,
    ms: Number(res.ms) || 0,
  };
}

/**
 * 2027-01-02：全量/区间重拉的实时进度（进程内单例）。
 *   千张级后台跑的时候前端横幅轮询 GET /api/v3/vouchers/refresh-period/status 读它，
 *   展示「第 X/N 张 · 当前凭证」——之前只有已运行秒数，中间过程完全看不见（用户实测反馈）。
 *   只在 apply=true 且有清单时更新；running=false 后 finishedAt/message 保留最后一次结果。
 */
const refreshProgress = { running: false, done: 0, total: 0, current: '', changed: 0, failed: 0, startedAt: null, finishedAt: null, message: '' };
function refreshPeriodStatus() { return { ...refreshProgress, seconds: refreshProgress.running && refreshProgress.startedAt ? Math.round((Date.now() - refreshProgress.startedAt) / 1000) : null }; }

async function refreshPeriod({ body, _deps } = {}) {
  const b = body || {};
  const apply = b.apply === true;
  if (apply && b.trigger !== 'ui') throw err('FORBIDDEN', '强制重拉必须带 trigger:"ui"（防脚本误触）');
  const book = String(b.book || '').trim() || null;

  // 2027-01-02 范围化：periodFrom~periodTo（含首尾，可跨年）或 all:true 全量；旧单月 period 兼容（等价 from=to）
  const isAll = b.all === true || String(b.mode || '').trim() === 'all';
  const YM = s => /^(\d{4})-(\d{2})$/.exec(String(s || '').trim());
  const mf = YM(b.periodFrom), mt = YM(b.periodTo), legacy = YM(b.period);
  let rangeSql = null, rangeArgs = [], rangeText = '全量（本地全部期间）', legacySingle = false;
  const fromYm = mf || legacy, toYm = mt || legacy;
  if (!isAll) {
    if (!fromYm || !toYm) throw err('PARAM_INVALID', '期间范围应为 YYYY-MM（periodFrom / periodTo），或 all:true 表示全量');
    const ymk = ym => Number(ym[1]) * 100 + Number(ym[2]);
    if (ymk(fromYm) > ymk(toYm)) throw err('PARAM_INVALID', `起始期间 ${fromYm[0]} 不能晚于结束期间 ${toYm[0]}`);
    rangeSql = 'fiscal_year*100+CAST(period AS INTEGER) BETWEEN ? AND ?';
    rangeArgs = [ymk(fromYm), ymk(toYm)];
    rangeText = `${fromYm[0]} ~ ${toYm[0]}`;
    legacySingle = !mf && !mt && !!legacy;   // 旧调用方只传 period：沿用原 300 张上限
  }

  // 2026-12-15（用户要求，一步到位）：重拉前先自动同步 NCC 号段，再重拉分录。
  //   2027-01-02 范围化：同步可能给本地带入新凭证，所以要同步的年度按「所选范围」推、不按同步前的本地库推——
  //   区间 = 起止之间的每个自然年；全量 = 本地在库的全部年度（同步前）。旧单月行为等价（只涉及一个年度）。
  //   仅 apply=true 触发；apply=false 保持纯读。号段同步失败 → 直接 SYNC_FAILED 中止，不做任何分录写入。
  let sync = null;
  if (apply) {
    const syncer = (_deps && typeof _deps.syncNcc === 'function') ? _deps.syncNcc : defaultNccSync;
    let years, skippedYears = [];
    {
      // 2027-01-02 修正（11:13 全量实测 SHRINK_SUSPECT）：syncDaily 的缩水熔断基线是全表（ncc_voucher 总数），
      //   单年同步只对"占绝对多数的年"安全 —— 占比过低的年（如 2025 仅 56/695）逐簿索引一旦有簿查空，
      //   all 剧减必触熔断（SHRINK_SUSPECT 74.7%），整个重拉被误伤中止。
      //   口径：占比 < 50% 的年度跳过号段同步（历史年重排极罕见，靠 doRefresh 的 PK 一致性校验兜底，
      //   号真变了会明确报 CONFLICT_VERSION，不会静默写错）。占比达标才逐个同步。
      const dB0 = dbm.open(cfg());
      let byYear;
      try { byYear = dB0.prepare('SELECT fiscal_year y, COUNT(*) c FROM v3_ncc_voucher_active GROUP BY fiscal_year').all(); }
      finally { dB0.close(); }
      const totalActive = byYear.reduce((s, r) => s + Number(r.c), 0);
      const ratioOf = y => { const r = byYear.find(x => Number(x.y) === y); return r && totalActive ? Number(r.c) / totalActive : 0; };
      const want = isAll
        ? byYear.map(r => Number(r.y))
        : (() => { const out = []; for (let y = Number(fromYm[1]); y <= Number(toYm[1]); y++) out.push(y); return out; })();
      // 库全空（totalActive=0，如测试环境/新装）保持 2026-12-15 契约：先同步再列清单，无基线可缩水；
      // 库非空时，占比 < 50% 的年跳过（其索引一旦有簿查空必触全表基线熔断）
      years = want.filter(y => totalActive === 0 || ratioOf(y) >= 0.5).sort((a, b) => a - b);
      skippedYears = want.filter(y => !(totalActive === 0 || ratioOf(y) >= 0.5)).sort((a, b) => a - b);
    }
    const parts = [];
    for (const y of years) {
      let r;
      try { r = await syncer({ year: y, trigger: b.trigger || 'ui' }); }
      catch (e) {
        const code = e && e.code ? `${e.code}：` : '';
        throw err('SYNC_FAILED', `重拉前同步 NCC 凭证号段失败（${y} 年），未开始重拉分录（本地分录未改动）：${code}${String((e && e.message) || e).slice(0, 300)}`);
      }
      parts.push(summarizeNccSync(r));
    }
    sync = {
      ok: true, years, skippedYears,
      fetched: parts.reduce((s, p) => s + p.fetched, 0),
      inserted: parts.reduce((s, p) => s + p.inserted, 0),
      updated: parts.reduce((s, p) => s + p.updated, 0),
      vanishedMarked: parts.reduce((s, p) => s + p.vanishedMarked, 0),
      vanishedRevived: parts.reduce((s, p) => s + p.vanishedRevived, 0),
      indexFailed: parts.reduce((s, p) => s + p.indexFailed, 0),
      cardsFail: parts.reduce((s, p) => s + p.cardsFail, 0),
      ms: parts.reduce((s, p) => s + p.ms, 0),
    };
  }

  const dB = dbm.open(cfg());
  let list;
  try {
    const where = rangeSql ? `WHERE ${rangeSql}` : '';
    list = (book
      ? dB.prepare(`SELECT book, period, voucher_no, fiscal_year FROM v3_ncc_voucher_active
          ${where ? `${where} AND` : 'WHERE'} book=? ORDER BY fiscal_year, CAST(period AS INTEGER), book, CAST(voucher_no AS INTEGER)`).all(...rangeArgs, book)
      : dB.prepare(`SELECT book, period, voucher_no, fiscal_year FROM v3_ncc_voucher_active
          ${where} ORDER BY fiscal_year, CAST(period AS INTEGER), book, CAST(voucher_no AS INTEGER)`).all(...rangeArgs));
  } finally { dB.close(); }

  const head = { ok: true, apply, version: 'p7-refresh-period-v2', action: 'refresh-voucher-period', range: rangeText, book, sync };
  const syncNote = sync && sync.years && sync.years.length
    ? `；重拉前已同步 NCC 号段：查回 ${sync.fetched} 张、新增 ${sync.inserted}、更新号段/主数据 ${sync.updated}、标消失 ${sync.vanishedMarked}`
      + (sync.skippedYears && sync.skippedYears.length ? `；${sync.skippedYears.join('/')} 年在库占比过低，跳过号段同步（该年凭证号若在 NCC 侧被重排，重拉会以 PK 校验报错明确提示，不会写错）` : '')
    : '';
  const cap = legacySingle ? PERIOD_MAX : RANGE_MAX;
  if (!list.length) return { ...head, total: 0, changed: 0, unchanged: 0, failed: [], items: [], message: `${rangeText} 本地没有凭证，无需重拉${syncNote}` };
  if (list.length > cap) {
    throw err('PARAM_LIMIT', `${rangeText} 有 ${list.length} 张凭证，超过单次上限 ${cap} 张，请收窄期间范围或按账簿分批重拉`);
  }

  const t0 = Date.now();
  if (apply) Object.assign(refreshProgress, { running: true, done: 0, total: list.length, current: '', changed: 0, failed: 0, startedAt: t0, finishedAt: null, message: '' });
  let changed = 0, unchanged = 0;
  const failed = [];
  const items = [];
  for (const v of list) {
    const title = `${v.book} ${String(v.period).padStart(2, '0')} 期 第 ${v.voucher_no} 号`;
    if (apply) refreshProgress.current = title;
    try {
      const r = await doRefresh({ book: v.book, period: v.period, no: v.voucher_no, year: v.fiscal_year, apply });
      const beforeRows = r.localBeforeRows || [];
      const afterRows = apply ? (r.localAfterRows || []) : (r.nccRows || []);
      const changes = diffLines(beforeRows, afterRows);
      // 未改动的不再逐张列（116 张全列没人看），只进计数
      if (!changes.length) { unchanged++; continue; }
      changed++;
      const nChanged = changes.filter(c => c.kind === 'changed').length;
      const nAuxOnly = changes.filter(c => c.kind === 'changed' && c.auxOnly).length;
      const nAdded = changes.filter(c => c.kind === 'added').length;
      const nRemoved = changes.filter(c => c.kind === 'removed').length;
      const bits = [nChanged ? `${nChanged} 行内容不同${nAuxOnly ? `（其中 ${nAuxOnly} 行仅辅助核算不同）` : ''}` : '',
        nAdded ? `${nAdded} 行新增` : '', nRemoved ? `${nRemoved} 行作废` : ''].filter(Boolean);
      items.push({
        title, ready: true, stateText: apply ? '已重写' : '有差异',
        summary: `本地 ${beforeRows.length} 行 → ${apply ? '重写后' : 'NCC 现值'} ${afterRows.length} 行：${bits.join('、')}`,
        changes,
      });
    } catch (e) {
      const code = e.code || 'INTERNAL';
      const message = String(e.message || '').slice(0, 300);
      failed.push({ book: v.book, period: String(v.period), no: v.voucher_no, code, message });
      items.push({ title, ready: false, stateText: '失败', blockers: [`${code}：${message}`] });
    }
    if (apply) Object.assign(refreshProgress, { done: changed + unchanged + failed.length, changed, failed: failed.length });
  }
  const summary = { total: list.length, changed, unchanged, failed: failed.length, ms: Date.now() - t0 };
  if (apply) Object.assign(refreshProgress, {
    running: false, finishedAt: Date.now(),
    message: failed.length ? `${summary.total} 张：${changed} 张有变化、${unchanged} 张无变化、${failed.length} 张失败`
      : `${summary.total} 张：${changed} 张有变化、${unchanged} 张无变化`,
  });
  return {
    ...head, ok: failed.length === 0 || changed + unchanged > 0, ...summary, failed, items,
    message: failed.length ? `${summary.total} 张：${changed} 张分录有变化、${unchanged} 张无变化、${failed.length} 张失败（见下）`
      : `${summary.total} 张：${changed} 张分录有变化、${unchanged} 张与 NCC 一致`,
    note: apply ? `已按 NCC 现价重写本地分录（每张都记了 operation_log 的 before/after）${syncNote}` : '只比对，没有写任何数据',
  };
}

module.exports = {
  refreshLines, refreshVoucherLinesByParams, refreshPeriod, refreshPeriodStatus,
  _internal: { parseLines, diffLines, lineText, summarizeNccSync, refreshProgress },
};
