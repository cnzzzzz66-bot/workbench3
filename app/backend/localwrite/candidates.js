'use strict';
/**
 * 候选刷新（2026-12-03 第 8 批；2026-12-17 原生化）：接 transfer.refresh / reserve.refresh / comm.refresh。
 *
 * 三条动作都会**起子进程抓 OA**（分钟级）：
 *   - transfer：① 刷新 OA 已办清单（backend/fetchers/oa/done.js → app/data/oa/oa_done.json）
 *               ② 重算候选（backend/fetchers/oa/build_candidates.js --fetch → app/data/oa/transfer_candidates.json）
 *   - reserve ：抓备用金已发起台账（backend/fetchers/oa/reserve_issued.js）
 *   - comm    ：抓我的沟通（backend/fetchers/oa/comm.js）
 * 全部是 3.0 原生脚本，输入输出统一落在 app/data/oa；transfer 跑完再原子复制一份到
 * data/v21_snapshot/transfer_candidates.json（只读移植层的 _shim/fs 映射）。
 *
 * 守卫：与 sync.daily / balance 一致——**必须有显式的前端标记 body.trigger==='ui'**。
 * 前端 performWrite 会带上；测试循环不带，请求照旧落回 writeDenied 403，不会误触发抓取。
 *
 * 另一个前提判断：**reserve 候选在 3.0 是每次请求实时算的**（reserveService.candidates 头注释
 * "每次请求都实时算…不再等重新生成"），所以 reserve.refresh 不带 withIssued 时不需要抓 OA，
 * 直接回一份当前统计即可；只有 withIssued=true（回 OA 抓历史补足表）才起子进程。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withWriteTx, logOperation, now, err } = require('./_core');

const APP = path.resolve(__dirname, '..', '..');                 // app/

/**
 * 目录集中在这里取，且支持环境变量覆盖 —— 唯一的理由是测试隔离：
 * 刷新会覆盖 data/v21_snapshot/transfer_candidates.json（3.0 读侧的权威快照）并写审计，
 * 单测若直接跑真实路径就会把生产快照改成假数据。测试通过 WB3_SNAP_DIR/WB3_OA_DIR/
 * WB3_REFRESH_LOG_DIR/WB3_CANDIDATE_STATUS 指到临时目录，业务代码无需感知。
 */
function dirs() {
  return {
    // 2026-12-17 Phase 3 起：OA 数据统一在 3.0 原生目录 app/data/oa
    // （oa_done / oa_comm / reserve_issued / transfer_issued / transfer_overrides / transfer_candidates /
    //  oa_doc_rows / oa_payroll / oa_comm_att / review_att），不再读写 legacy 目录
    oa: process.env.WB3_OA_DIR || path.join(APP, 'data', 'oa'),
    snap: process.env.WB3_SNAP_DIR || path.join(APP, 'data', 'v21_snapshot'),
    logs: process.env.WB3_REFRESH_LOG_DIR || path.join(APP, 'data', 'logs'),
    status: process.env.WB3_CANDIDATE_STATUS || path.join(APP, 'data', 'candidate_refresh.json'),
  };
}

/** 测试可替换（默认真起子进程） */
let spawnImpl = spawn;
function _setSpawnForTest(fn) { spawnImpl = fn || spawn; }

// ---------------------------------------------------------------- 状态文件

function atomicWrite(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, p);
}

function readStatus() {
  try { return JSON.parse(fs.readFileSync(dirs().status, 'utf8')); } catch (e) { return {}; }
}

function patchStatus(job, patch) {
  const all = readStatus();
  all[job] = { ...(all[job] || {}), ...patch };
  try { atomicWrite(dirs().status, JSON.stringify(all, null, 1)); } catch (e) { /* 状态文件写失败不影响业务 */ }
  return all[job];
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** 上次刷新结果（给前端在确认框里显示，避免"点了不知道跑没跑完"） */
function lastOf(job) {
  const s = readStatus()[job];
  if (!s) return null;
  return {
    state: s.state, startedAt: s.startedAt, endedAt: s.endedAt, ms: s.ms,
    exitCode: s.exitCode, log: s.log, result: s.result || null, error: s.error || null,
    currentStep: s.currentStep || null, stepIndex: s.stepIndex || null, stepCount: s.stepCount || null,
    running: s.state === 'running' && alive(s.pid),
  };
}

function statusAll() {
  return { transfer: lastOf('transfer'), reserve: lastOf('reserve'), comm: lastOf('comm') };
}

/** 近 1 个月（日历月回退）；与 legacy/v2_workbench2/tools/fetch_oa_comm.js 的默认窗口一致 */
function oneMonthAgo() {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return d.toLocaleDateString('sv-SE');
}

// ---------------------------------------------------------------- 跑子进程

const JOBS = {
  transfer: {
    label: '转账候选',
    // 两步串行：① 先刷 OA 已办清单（2026-12-17 原生化：backend/fetchers/oa/done.js → app/data/oa/oa_done.json）
    //           ② 再按清单重算候选（2026-12-17 Phase 3 原生化：backend/fetchers/oa/build_candidates.js；缺行/缺 OCR 现场抓）
    // 为什么必须加①：build_candidates 的输入清单就是 oa_done.json，
    // 不刷它，「重新生成候选」只是在旧清单上重算。
    // ① 带 --no-enrich：候选生成不读 oa_form/oa_units（3.0 的单位/表单由每日同步的 ensure* 链路补抓）。
    // ② 全部输入/输出都在 3.0 原生目录 app/data/oa，不再读写 legacy/v2_workbench2。
    steps: () => {
      const d = dirs();
      const oa = d.oa;
      return [
        { label: '刷新 OA 已办清单', script: path.join(APP, 'backend', 'fetchers', 'oa', 'done.js'), args: [`--out=${path.join(oa, 'oa_done.json')}`, '--no-enrich'], cwd: APP, timeoutMs: 1200000 },
        {
          label: '重算候选',
          script: path.join(APP, 'backend', 'fetchers', 'oa', 'build_candidates.js'),
          args: [
            '--fetch',
            `--done=${path.join(oa, 'oa_done.json')}`,
            `--issued=${path.join(oa, 'transfer_issued.json')}`,
            `--overrides=${path.join(oa, 'transfer_overrides.json')}`,
            `--rows-dir=${path.join(oa, 'oa_doc_rows')}`,
            `--payroll-dir=${path.join(oa, 'oa_payroll')}`,
            `--comm-att-dir=${path.join(oa, 'oa_comm_att')}`,
            `--review-att-dir=${path.join(oa, 'review_att')}`,
            `--out=${path.join(oa, 'transfer_candidates.json')}`,
            `--md=${path.join(oa, 'transfer_candidates_preview.md')}`,
          ],
          cwd: APP, timeoutMs: 900000,
        },
        // 2027-01-02 用户裁决：携程对公豁免「电力不显示」——分摊表 xls 按行解析进 xcc_rows 缓存，
        // 聚合层（transferDocs.js）按行挑在册账簿的行。缺 xls 的流程单现场走 CDP 下载（需 Chrome 已登录 OA）。
        {
          label: '解析携程分摊表',
          script: path.join(APP, 'backend', 'fetchers', 'oa', 'xcc_rows.js'),
          args: ['--mode=flow', '--fetch'],
          cwd: APP, timeoutMs: 1200000,
        },
      ];
    },
    // 跑完搬进 3.0 只读快照（transferService 的 _shim/fs 映射到 data/v21_snapshot）
    copies: () => {
      const d = dirs();
      return [{ from: path.join(d.oa, 'transfer_candidates.json'), to: path.join(d.snap, 'transfer_candidates.json'), name: 'transfer_candidates' }];
    },
    audit: 'transfer_refresh',
  },
  reserve: {
    label: '备用金已发起台账',
    // 2026-12-17 原生化：不再调 legacy/v2_workbench2 脚本，直接跑 3.0 原生 fetcher（产物写入 app/data/oa）
    steps: () => {
      const d = dirs();
      return [{
        label: '抓历史补足表',
        script: path.join(APP, 'backend', 'fetchers', 'oa', 'reserve_issued.js'),
        args: [`--done=${path.join(d.oa, 'oa_done.json')}`, `--out=${path.join(d.oa, 'reserve_issued.json')}`],
        cwd: APP, timeoutMs: 300000,
      }];
    },
    copies: () => [],
    audit: 'reserve_refresh',
  },
  /**
   * P10 §2.1：我的沟通（我参与）抓取。
   * 2026-12-17 原生化：直接跑 3.0 原生 fetcher（backend/fetchers/oa/comm.js），产物写入 app/data/oa。
   * 只把「沟通」这条独立数据源接进 3.0，不做任何分类/判定。
   * --since 由调用方传入（默认近 1 个月，用户要求）；脚本同时写 oa_comm_full.json，历史不丢。
   */
  comm: {
    label: '我的沟通',
    // 2027-01-02 用户裁决 A+B：三步串行——
    // ① comm.js --att：抓列表 + 附件清单（[{name,fileId}] 写进 rows[].attachments，纯 HTTP）
    // ② comm_att.js：按 fileId 下载附件 → oa_comm_att/<docNumber>/，维护 _manifest.json，
    //    工资结算汇总单 PDF 现场 OCR → oa_payroll/（GZ 沟通帖由此拿到明细行，不再 unmatched）
    // ③ xcc_rows.js --mode=comm：携程对公沟通帖的分摊表 xls 解析进 xcc_rows/C_<docNumber>.json
    steps: (opt = {}) => {
      const d = dirs();
      const since = (opt && opt.since) || oneMonthAgo();
      return [
        {
          label: '抓我的沟通',
          script: path.join(APP, 'backend', 'fetchers', 'oa', 'comm.js'),
          args: [`--since=${since}`, '--att', `--out=${path.join(d.oa, 'oa_comm.json')}`, `--full-out=${path.join(d.oa, 'oa_comm_full.json')}`],
          cwd: APP, timeoutMs: 600000,
        },
        {
          label: '下载沟通附件并 OCR 工资单',
          script: path.join(APP, 'backend', 'fetchers', 'oa', 'comm_att.js'),
          args: [`--comm=${path.join(d.oa, 'oa_comm.json')}`],
          cwd: APP, timeoutMs: 1800000,
        },
        {
          label: '解析携程分摊表（沟通帖）',
          script: path.join(APP, 'backend', 'fetchers', 'oa', 'xcc_rows.js'),
          args: ['--mode=comm'],
          cwd: APP, timeoutMs: 600000,
        },
      ];
    },
    copies: () => [],
    audit: 'comm_refresh',
  },
};

function copyInto({ from, to, name }) {
  if (!fs.existsSync(from)) throw err('NOT_FOUND', `抓取产物不存在：${path.basename(from)}`);
  const text = fs.readFileSync(from, 'utf8');
  let json = null;
  try { json = JSON.parse(text); } catch (e) { throw err('PARSE_FAILED', `抓取产物不是合法 JSON：${path.basename(from)}`); }
  atomicWrite(to, text);
  return { name, bytes: Buffer.byteLength(text), counts: (json && json.counts) || null, generatedAt: (json && json.generatedAt) || null };
}

function audit(operationType, after) {
  try {
    withWriteTx(db => logOperation(db, {
      operationType, objectType: 'candidates', objectId: 'candidates',
      after: { ...after, at: now() }, operator: 'api',
    }));
  } catch (e) { console.error('[wb3 candidates] 审计写入失败：', e.message); }
}

/**
 * 起一个后台任务。返回 {started,pid,...}；同一任务已在跑则 BUSY。
 * 关键两条：
 *   ① HTTP 只等 spawn 返回，不等子进程——抓 OA 是分钟级，不能吊住请求；
 *   ② 任务可以是多步（transfer 先刷 OA 已办清单再重算候选），任一步非 0 即整体失败，
 *     状态里记 currentStep，便于用户在前端看出是卡在哪一步。
 */
function runJob(jobKey, opt = {}) {
  const job = JOBS[jobKey];
  const st = readStatus()[jobKey];
  if (st && st.state === 'running' && alive(st.pid)) {
    throw err('BUSY', `${job.label}正在后台运行（进程 ${st.pid}，${st.startedAt} 开始，当前步骤「${st.currentStep || '—'}」）。跑完再点，或直接看页面数据是否已更新。`);
  }
  const steps = job.steps(opt);
  for (const s of steps) {
    if (!fs.existsSync(s.script)) throw err('NO_TOOL', `抓取脚本不存在：${s.script}`);
  }

  const d = dirs();
  fs.mkdirSync(d.logs, { recursive: true });
  const stamp = now().replace(/[^0-9]/g, '').slice(0, 14);
  const logPath = path.join(d.logs, `candidate_refresh_${jobKey}_${stamp}.log`);
  const fd = fs.openSync(logPath, 'a');
  const startedAt = now();
  const t0 = Date.now();
  let closed = false;
  const closeLog = () => { if (closed) return; closed = true; try { fs.closeSync(fd); } catch (e) { /* ignore */ } };
  const tailOf = (n = 2000) => { try { return fs.readFileSync(logPath, 'utf8').slice(-n); } catch (e) { return ''; } };

  const finish = (code, signal, failedStep) => {
    closeLog();
    const ms = Date.now() - t0;
    const endedAt = now();
    if (code !== 0) {
      const why = `${failedStep ? `步骤「${failedStep}」` : ''}${signal ? `被信号 ${signal} 终止` : `退出码 ${code}`}`;
      patchStatus(jobKey, { state: 'failed', endedAt, ms, exitCode: code, error: `${why}（详见日志）`, log: logPath, currentStep: null });
      audit(`${job.audit}_failed`, { ok: false, why, ms, output: tailOf(1200) });
      return;
    }
    // 全部步骤成功：把产物搬进 3.0 只读快照（搬运失败也算失败，不能"日志说成功、页面还是旧数据"）
    try {
      const copied = job.copies().map(copyInto);
      patchStatus(jobKey, { state: 'done', endedAt, ms, exitCode: 0, error: null, log: logPath, currentStep: null, result: { copied, output: tailOf(600) } });
      audit(job.audit, { ok: true, ms, copied });
    } catch (e) {
      patchStatus(jobKey, { state: 'failed', endedAt, ms, exitCode: 0, error: `产物落位失败：${e.message}`, log: logPath, currentStep: null });
      audit(`${job.audit}_failed`, { ok: false, why: `产物落位失败：${e.message}`, ms, output: tailOf(1200) });
    }
  };

  const runStep = (i, pid) => {
    if (i >= steps.length) { finish(0, null, null); return; }
    const step = steps[i];
    // 多步任务里，后续步骤的 pid 会覆盖状态里的 pid；用户看到的始终是"当前在跑的那个进程"
    let child;
    try {
      child = spawnImpl(process.execPath, [step.script, ...(step.args || [])], { cwd: step.cwd, stdio: ['ignore', fd, fd], timeout: step.timeoutMs, env: { ...process.env, OA_DONE_JSON: path.join(dirs().oa, 'oa_done.json') } });
    } catch (e) {
      patchStatus(jobKey, { state: 'failed', startedAt, endedAt: now(), error: `启动失败（${step.label}）：${e.message}`, log: logPath, currentStep: null });
      closeLog();
      throw err('SYNC_FAILED', `抓取脚本启动失败（${step.label}）：${e.message}`);
    }
    patchStatus(jobKey, {
      state: 'running', pid: child.pid || pid || null, startedAt, endedAt: null, exitCode: null, error: null,
      log: logPath, result: null, currentStep: step.label, stepIndex: i + 1, stepCount: steps.length,
    });
    let done = false;
    const onExit = (code, signal) => {
      if (done) return; done = true;
      if (code !== 0) { finish(code, signal, step.label); return; }
      runStep(i + 1, child.pid || pid);
    };
    if (typeof child.on === 'function') child.on('exit', onExit);
    else if (typeof child.once === 'function') child.once('exit', onExit);
    else finish(0, null, null);   // 极端兜底：拿不到事件就别把任务挂死在 running
    return child;
  };

  const first = runStep(0, null);
  return { started: true, pid: (first && first.pid) || null, log: logPath, job: jobKey, steps: steps.map(s => s.label) };
}

// ---------------------------------------------------------------- 对外 handler

/** 当前候选计数（干跑与"仅重算"都用它；transfer 走 3.0 查询层，reserve 实时算） */
function transferCounts() {
  const c = require('../app/queries').transferCandidates();
  return { counts: c.counts || null, generatedAt: c.generatedAt || null, empty: !!c.empty };
}

function reserveCounts() {
  const c = require('../app/queries').reserveCandidates({});
  return { counts: c.counts || null, empty: !!c.empty };
}

/**
 * POST /api/transfer/refresh
 * 干跑：说明 + 当前计数 + 上次刷新结果（不抓 OA、不写文件）
 * apply：起子进程 build_transfer_candidates.js --fetch（5–10 分钟，需 Chrome 已登录 OA）
 */
function transferRefresh({ body } = {}) {
  const b = body || {};
  if (b.apply !== true) {
    const cur = transferCounts();
    return {
      apply: false,
      hint: '预览：没有访问 OA、没有写文件。正式刷新分两步——先刷 OA 已办清单，再按清单重算候选（缺表单/工资单才现场抓），约 2–6 分钟，需要 Chrome 已登录 OA。',
      current: cur,
      last: lastOf('transfer'),
    };
  }
  const r = runJob('transfer');
  return {
    apply: true, ...r,
    hint: '候选刷新已在后台跑（先刷 OA 已办清单，再重算候选，约 2–6 分钟）。跑完再点一次「刷新」看新数据；期间可继续用旧候选，别同时点第二次。',
  };
}

/**
 * POST /api/reserve/refresh
 * 3.0 的备用金候选每次请求实时算，所以：
 *   - 不带 withIssued：只回当前统计（等同一次读取，秒回），不需要抓 OA
 *   - withIssued：回 OA 抓历史补足表（BYJBZ，约 10 秒）→ 搬进快照
 */
function reserveRefresh({ body } = {}) {
  const b = body || {};
  const withIssued = b.withIssued === true;
  if (b.apply !== true) {
    return {
      apply: false,
      withIssued,
      hint: withIssued
        ? '正式刷新会先回 OA 抓历史备用金补足表（3 张左右，约 10 秒），再按凭证重算候选。需 Chrome 已登录 OA。'
        : '备用金候选每次打开页面都实时重算（按凭证贷方含外埠存款），所以这一步不需要抓 OA；只有「抓历史表并重算」才回 OA 取已补记录。',
      current: reserveCounts(),
      last: lastOf('reserve'),
    };
  }
  if (!withIssued) {
    // 实时算 → 这里只是把"当前结果"再算一次并留审计，让用户点完能拿到确认
    const cur = reserveCounts();
    audit('reserve_recalc', { ok: true, counts: cur.counts });
    return {
      apply: true, recomputed: true, ...cur,
      hint: `已按当前库重算：待补足 ${(cur.counts && cur.counts.pending) || 0} 张凭证 / ${(cur.counts && cur.counts.pendingDocs) || 0} 张单据（不需要抓 OA）。`,
    };
  }
  const r = runJob('reserve');
  return {
    apply: true, ...r,
    hint: '已在后台回 OA 抓历史补足表（约 10 秒），完成后候选会剔除已补过的单据。',
  };
}

function commCounts() {
  const c = require('../app/queries').transferComm();
  return { counts: c.counts || null, generatedAt: c.fetchedAt || null, empty: !!c.empty };
}

/**
 * POST /api/transfer/comm-refresh（P10 §2.1）
 * 干跑：说明 + 当前快照条数 + 上次结果（不连 OA、不写文件）
 * apply：起子进程抓「我的沟通→我参与」（默认近 1 个月）→ 原子复制进 3.0 快照
 */
function commRefresh({ body } = {}) {
  const b = body || {};
  const since = String(b.since || '').trim() || oneMonthAgo();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw err('BAD_INPUT', `窗口起点格式应为 YYYY-MM-DD：${since}`);
  if (b.apply !== true) {
    return {
      apply: false,
      since,
      hint: `预览：没有访问 OA、没有写文件。正式刷新会回 OA 抓「我的沟通→我参与」列表（窗口 ${since} 起），约 10–40 秒，需要 Chrome 已登录 OA；抓完只更新只读快照，不做分类判定。`,
      current: commCounts(),
      last: lastOf('comm'),
    };
  }
  const r = runJob('comm', { since });
  return {
    apply: true, since, ...r,
    hint: `已在后台抓「我的沟通」（窗口 ${since} 起，约 10–40 秒）。完成后本页列表会自动刷新。`,
  };
}

module.exports = { transferRefresh, reserveRefresh, commRefresh, statusAll, lastOf, _setSpawnForTest };
