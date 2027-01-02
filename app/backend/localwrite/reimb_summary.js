'use strict';
/**
 * 报销汇总「发起 / 一键四类」（2026-12-07 P5）
 *
 * 等价移植：legacy/v2_workbench2/backend/services/reimbSummaryService.js#start / startAll /
 *           bulkPrecheck / jobOf。
 *
 * 为什么这次才落地（P0 时只做了止血）：
 *   本模块会**起子进程真点 OA 建单**，属于"连外部系统"的写。routes.js 里三条路径 target 都是
 *   'oa'，dispatch 的 localwrite 分流只认 target==='wb'，所以必须像 candidates / transferDocBatch
 *   那样在 dispatch 里专项接管，并且和它们同一道闸门：**body.trigger==='ui' 才接管**，
 *   否则落 writeDenied 403 —— write403 的通用循环会带 {apply:true} 打每条写路径，若无条件接管，
 *   "跑一次测试"就变成一次真实 OA 建单（4 类 × 1–2 分钟）。
 *
 * 执行链没有重写，照 2.1 打通的方式走：
 *   tools/oa_summary_start.js（从 2.1 逐字复制，只有 TMP_DIR 因 __dirname 变化落到 app/data/tmp）
 *   → spawn ~/.workbuddy/skills/oa-summary-expense/scripts/auto_hzd.js | cl_v6.js | auto_zs.js
 *   → CDP 9222 共享 Chrome 预填 / 选未汇总子单 / 完整性审核 / **暂存**
 * 铁律仍是「暂存即止」：提交由用户在 OA 里审核后自己点。
 *
 * 与 2.1 的三处差异（都是 3.0 侧适配，不改业务口径）：
 *   ① mark 打卡走本目录 reimb.js（同一份 data/v21_snapshot/reimb_summary_log.json），不再另写一份；
 *   ② 审计走 _core.withWriteTx + logOperation，与 3.0 其他本地写一致；
 *   ③ jobOf 读本进程内存队列 —— 原来 queries 层转调 legacy 副本的 jobOf，那份 Map 永远是空的
 *      （BULK_JOBS 是 2.1 进程的内存），轮询必然 REIMB_JOB_NOT_FOUND。
 *   任务队列只活在本进程，重启即丢 —— 与 2.1 一致，前端如实提示"去 OA 看已建暂存单，别重复发"。
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { withWriteTx, logOperation, now, err } = require('./_core');
const reimb = require('./reimb');

const APP = path.resolve(__dirname, '..', '..');                 // app/
const RULE_FILE = path.join(APP, 'config', 'rules', 'reimb-summary.json');

function rules() { return JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')); }

/**
 * 2026-12-14：项目清单要能「只留档、不发起」。
 * proj_b（示例客户A竹溪100MW风电项目）挂在「示例建工集团第二分公司(项目)」部门下，
 * 是示例电力主体，不由本人处理；但条目必须保留 —— otherPending() 靠 st.projects 的 dept
 * 把「规则外项目」排除掉，一删掉竹溪的单就会反过来涌进「其他项目待汇总」页签。
 * 所以约定：enabled === false 表示「只作排除清单，不进一键四类、不上面板」。
 */
function activeProjects(st) {
  return (st && st.projects ? st.projects : []).filter(p => p && p.enabled !== false);
}
function disabledProjects(st) {
  return (st && st.projects ? st.projects : []).filter(p => p && p.enabled === false);
}
function isDisabled(st, name) {
  const k = String(name || '').trim();
  return disabledProjects(st).find(p => p.dept === k || p.key === k || p.name === k) || null;
}

/** 技能脚本目录（OA_SUMMARY_SKILL 可覆盖，与 2.1 同一环境变量名） */
function skillDir() {
  return require('../lib/selfpaths').skillScripts('oa-summary-expense', process.env.OA_SUMMARY_SKILL);
}

/** 测试可替换（默认真起子进程）——沿用 candidates.js 的 _setSpawnForTest 约定 */
let execFileImpl = execFile;
function _setExecFileForTest(fn) { execFileImpl = fn || execFile; }

/**
 * 执行 tools/oa_summary_start.js（异步，不阻塞事件循环：脚本最长十几分钟）
 * @returns {Promise<object>} 脚本最后一行 JSON
 */
function runTool(args, timeoutMs) {
  const tool = path.join(APP, 'tools', 'oa_summary_start.js');
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(tool)) {
      return reject(err('NO_TOOL', `发起脚本不存在：${tool}`));
    }
    execFileImpl(process.execPath, [tool, ...args], {
      cwd: APP, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8', windowsHide: true,
    }, (e, stdout, stderr) => {
      const line = String(stdout || '').trim().split('\n').filter(Boolean).pop();
      let j = null;
      try { j = JSON.parse(line); } catch (err2) { j = null; }
      if (j) return resolve(j);   // 脚本用 ok:false 表达业务失败，退出码非 0 也照样读 JSON
      if (e && e.killed) {
        return reject(err('OA_SUMMARY_TIMEOUT', `发起超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }
      return reject(err('OA_SUMMARY_FAILED',
        '发起脚本没有返回可解析结果：' + String(stderr || stdout || (e && e.message) || '').slice(-400)));
    });
  });
}

function audit(operationType, objectId, after, operator) {
  try {
    withWriteTx(db => logOperation(db, {
      operationType, objectType: 'reimb_summary', objectId,
      before: null, after: { ...after, at: now() }, operator: operator || 'api',
    }));
  } catch (e) { console.error('[wb3 reimb] 审计写入失败：', e.message); }
}

/**
 * 发起汇总单（2.1 v2.1.52）
 *
 * 三种 mode：
 *   check —— 只预检（9222 通不通、脚本在不在），面板打开时自动跑；
 *   open  —— 只开 OA 新建页，不填不存（脚本不可用时的兜底，用户自己录）；
 *   apply —— 真发起：预填 → 选未汇总子单 → 抬头/剔除复核 → 完整性审核 → **暂存**（不提交）。
 *
 * ⚠️ 用户口径「由我决定触发发起操作」：apply 必须显式传 apply:true 才会真跑，否则只回计划。
 * ⚠️ 成功（拿到 newFdId）后自动打卡，免得用户再点一次「标记已发起」。
 */
async function start(opt = {}) {
  const cfg = rules();
  const catKey = String(opt.category || '').trim();
  const cat = (cfg.categories || []).find(c => c.key === catKey || c.name === catKey);
  if (!cat) throw err('PARAM_INVALID', `未知的汇总类别：${catKey || '(空)'}`);

  const st = cfg.start || {};
  const projects = st.projects || [];
  const dept = String(opt.dept || st.defaultDept || '松岭');
  const proj = projects.find(p => p.dept === dept || p.key === dept || p.name === dept) || null;
  // 2026-12-14：停用项目（示例电力主体）单类也不许跑，否则跳开一键四类还能手动踩一次。
  const off = isDisabled(st, dept);
  if (off) throw err('PARAM_INVALID', `「${off.name}」已停用发起：${off.disabledReason || '不在本人处理范围'}`);
  const mode = ['check', 'open', 'apply'].includes(opt.mode) ? opt.mode : 'check';
  const exclude = String(opt.exclude || '').replace(/[，、\s]/g, ',').replace(/,+/g, ',').replace(/^,|,$/g, '');

  const args = ['--mode=' + mode, '--type=' + cat.oaType, '--dept=' + (proj ? proj.dept : dept)];
  if (exclude) args.push('--exclude=' + exclude);
  const reallyApply = mode === 'apply' && opt.apply === true;
  if (reallyApply) args.push('--apply');

  const timeout = reallyApply ? 13 * 60 * 1000 : 60000;
  let r = await runTool(args, timeout);

  // 2026-12-14（用户反馈「发起后什么提示都没有」第 3 条）：
  // 脚本只在选子单对话框有候选行时才走 dialog-rows 步骤；一张候选都没有时统一报
  // error='子单未填充'。这在业务上不是失败，是「本轮没有要汇总的单」（例如差旅只剩一张
  // 且已被 exclude 排除）。原样透传会被前端 summarizeSubmit 记成 fail（红字），
  // 还会让 job 停在 fail。这里归一化成 noRows：ok=true 但 newFdId=null，
  // 打卡记 skipped、前端记「跳过（无单）」，不产生"看起来发失败了"的误导。
  //   ⚠ 只认「从未打开过选单对话框」这一种形态；对话框弹出但勾选失败（无 dialog-ok）
  //   仍按真失败处理，不吞异常。
  const noRows = !!(r && r.ok === false && String(r.error || '') === '子单未填充'
    && !(Array.isArray(r.steps) ? r.steps : []).some(s => s && s.step === 'dialog-rows' && Array.isArray(s.rows) && s.rows.length));
  if (noRows) {
    r = Object.assign({}, r, {
      ok: true, noRows: true, subCount: 0, newFdId: null, error: null,
      note: '本轮无待汇总子单' + (exclude ? '（已排除 ' + exclude + '）' : ''),
    });
  }

  const out = Object.assign({}, r, {
    category: cat.key, categoryName: cat.name, docTitle: cat.docTitle, oaType: cat.oaType,
    dept: proj ? proj.dept : dept,
    projectName: proj ? proj.name : null,
    verified: proj ? !!proj.verified : false,
    projectNote: proj ? (proj.note || null) : null,
    exclude: exclude || null,
    applied: reallyApply,
    projects,
  });

  // 2026-12-14（用户反馈第 1 条）：前端一键四类从不传 cycleKey，这里按窗口规则兜底推导。
  // 只在真执行时推导 —— check/open 只是探测/开页，不该留下打卡痕迹。
  const cycleKeyEff = String(opt.cycleKey || '').trim()
    || (reallyApply ? (reimb.currentCycleKey(cfg) || '') : '');

  if (reallyApply && r.ok && cycleKeyEff) {
    try {
      const m = reimb.mark({ body: {
        cycleKey: cycleKeyEff, dept: out.dept, category: cat.key, state: r.noRows ? 'skipped' : 'done',
        note: r.noRows ? (r.note || '本轮无待汇总子单')
          : ('OA 暂存' + (r.newFdId ? ' ' + r.newFdId : '') + (r.subCount ? ' · ' + r.subCount + ' 张子单' : '')),
        operator: opt.operator || 'web',
      } });
      out.marked = true;
      out.status = m.status;
      out.cycle = m.cycle;
    } catch (e) {
      out.marked = false;
      out.markError = e.message;
    }
  }

  audit('reimb_summary_start', `${cycleKeyEff || '-'}|${cat.key}`, {
    mode, applied: reallyApply, dept: out.dept, exclude: out.exclude,
    ok: !!r.ok, noRows: !!r.noRows, newFdId: r.newFdId || null,
    subCount: r.subCount == null ? null : r.subCount,
    error: r.error || null,
  }, opt.operator);
  return out;
}

/* ============================================================================
 * 一键四类（2.1 v2.1.56）
 *   用户口径：「选择某个项目，直接跑 4 类汇总，不要一个一个点」。
 *
 * 为什么是一串而不是并行：四类共用同一个调试 Chrome，CDP 抢页面/焦点会互相踩；
 * 而且 OA 建单本来就是串行动作。所以队列串行跑，前端轮询看进度。
 *
 * 为什么用内存 job 而不是同步等：单类 1-2 分钟，四类 5-8 分钟，HTTP 直接等会超时，
 * 中途也看不到卡在哪一类。job 只活在本进程，服务重启即丢 —— 重启后前端提示
 * 「任务丢了，去 OA 看已建的暂存单」，不去猜。
 * ========================================================================== */
const BULK_JOBS = new Map();
const BULK_TTL = 2 * 3600 * 1000;          // 2 小时后回收，防内存泄漏
// 这几种错误是「环境没准备好」，后面三类必然同样失败 → 直接中断，别白跑 8 分钟
const FATAL_PRE = /CDP 9222|连不上|脚本不存在|技能目录不存在|EADDRINUSE|ENOENT/;

function nowStr() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function newJobId() {
  return 'rs-' + nowStr().replace(/[-: ]/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 6);
}

/** 扫描脚本源码里 require(path.join(__dirname, "…")) 形式的相对依赖，返回缺失项（相对路径） */
function missingLocalDeps(file) {
  let src = '';
  try { src = fs.readFileSync(file, 'utf8'); } catch (e) { return []; }
  const re = /require\(\s*path\.join\(\s*__dirname\s*,\s*["']([^"']+)["']\s*\)\s*\)/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    const rel = m[1];
    const abs = path.resolve(path.dirname(file), rel);
    if (!fs.existsSync(abs) && !fs.existsSync(abs + '.js')) out.push(rel);
  }
  return out;
}

/** 预检：9222 通不通 + 脚本齐不齐（同一个 Chrome 四类共用，只查一次） */
async function bulkPrecheck(dept) {
  const st = rules().start || {};
  const projects = st.projects || [];
  const deptIn = String(dept || st.defaultDept || '松岭');
  const proj = projects.find(p => p.dept === deptIn || p.key === deptIn || p.name === deptIn) || null;
  const keyword = proj ? proj.dept : deptIn;
  const proj_a = /松岭/.test(String(keyword || ''));
  const need = proj_a ? ['auto_hzd.js', 'cl_v6.js'] : ['auto_zs.js'];
  const dir = skillDir();
  const rows = [];

  const cdpOk = await probeCdp(9222);
  rows.push({
    ok: cdpOk, what: 'CDP 9222',
    text: cdpOk ? '已连接本机 Chrome' : '连不上本机 Chrome（请先启动用于自动化的 Chrome）',
  });

  const missing = need.filter(f => !fs.existsSync(path.join(dir, f)));
  rows.push({
    ok: missing.length === 0, what: '发起脚本',
    text: missing.length ? '缺 ' + missing.join('、') + '（' + dir + '）' : need.join(' + '),
  });

  // 2026-12-29：脚本「文件在」不等于「能跑」。技能脚本会 require 同级的 oa-base 等公共技能
  // （如 ../../oa-base/scripts/field_resolver），2026-12-17 迁到 runtime 副本时漏拷了 oa-base，
  // 预检却全绿，发起时 12 类全部秒败 MODULE_NOT_FOUND。这里静态核对脚本里 __dirname 相对
  // require 的目标是否存在，缺了就亮红灯。
  const depMissing = [];
  for (const f of need) {
    for (const rel of missingLocalDeps(path.join(dir, f))) depMissing.push(f + ' → ' + rel);
  }
  rows.push({
    ok: depMissing.length === 0, what: '脚本依赖',
    text: depMissing.length
      ? '脚本依赖缺失（require 不到）：' + depMissing.join('；')
      : '依赖模块齐全',
  });
  rows.push({
    ok: true, what: '项目口径',
    text: (proj_a ? '松岭专用（部门固定；差旅走 cl_v6 带处理人）' : '任意项目版（地址本搜部门）')
      + (proj && !proj.verified ? '　⚠ 该项目未实跑验证过' : ''),
  });

  return {
    ok: rows.every(r => r.ok), checks: rows, dept: keyword,
    projectName: proj ? proj.name : null, verified: proj ? !!proj.verified : false,
    note: proj ? (proj.note || null) : null,
    scriptDir: dir,
    // 2026-12-07 P5：前端确认框的项目下拉从这里取（原 2.1 是页面加载时单独拉一次配置，
    // 3.0 没有那个页面级初始化，预检本来就是"点按钮前必须走一次"的只读探测，顺手带上更省一轮请求）。
    // 2026-12-14：只给停用后的清单，确认框的「全部项目」自然少一个；停用的另附一栏说清原因。
    projects: activeProjects(st),
    disabledProjects: disabledProjects(st).map(p => ({ dept: p.dept, name: p.name, reason: p.disabledReason || null })),
  };
}

/** 真探一次 TCP，1.5 秒超时（比 XHR 轻，且能区分「端口没开」与「Chrome 开着没权限」） */
function probeCdp(port) {
  return new Promise(resolve => {
    let done = false;
    let s = null;
    const fin = ok => {
      if (done) return;
      done = true;
      try { if (s) s.destroy(); } catch (e) { /* ignore */ }
      resolve(ok);
    };
    s = net.connect({ host: '127.0.0.1', port });
    s.setTimeout(1500);
    s.on('connect', () => fin(true));
    s.on('error', () => fin(false));
    s.on('timeout', () => fin(false));
  });
}

function pruneJobs() {
  const t = Date.now();
  for (const [id, j] of BULK_JOBS) {
    if (j.state !== 'running' && j.finishedAtMs && t - j.finishedAtMs > BULK_TTL) BULK_JOBS.delete(id);
  }
}

/**
 * 一键发起四类
 * @param {object} opt { dept, exclude, cycleKey, categories?, apply, skipDone?, operator? }
 * @returns {object} apply 时回 job（含 items 供前端轮询）；否则回预演计划
 */
async function startAll(opt = {}) {
  const cfg = rules();
  const st = cfg.start || {};
  const allProj = st.projects || [];
  const projOf = d => allProj.find(p => p.dept === d || p.key === d || p.name === d) || null;
  // 2026-12-14：停用项目（竹溪/示例电力主体）从跨项目队列里剔除，别让「全部项目」默认带上它。
  const offs = [];
  const keepActive = d => {
    const off = isDisabled(st, d);
    if (off) { if (!offs.some(x => x.dept === off.dept)) offs.push({ dept: off.dept, name: off.name, reason: off.disabledReason || null }); return false; }
    return true;
  };

  // 2026-12-14（用户第 2 条）：一次点就跨项目跑 —— 不再只有一个 dept。
  // 入参优先级：depts[] > dept 单值 > 规则里的全部项目。未知 dept 保留（脚本按任意项目版走）。
  let depts;
  if (Array.isArray(opt.depts) && opt.depts.length) depts = opt.depts.map(x => String(x || '').trim()).filter(Boolean);
  else if (opt.dept) depts = [String(opt.dept).trim()];
  else depts = activeProjects(st).map(p => p.dept);
  depts = [...new Set(depts)].filter(keepActive);
  if (!depts.length) depts = [String(st.defaultDept || '松岭')];
  const projs = depts.map(d => {
    const p = projOf(d);
    return { dept: (p && p.dept) || d, name: (p && p.name) || d, verified: !!(p && p.verified) };
  });
  const deptLabel = projs.map(p => p.dept).join('、');

  const exclude = String(opt.exclude || '').replace(/[，、\s]/g, ',').replace(/,+/g, ',').replace(/^,|,$/g, '');
  let cycleKey = opt.cycleKey ? String(opt.cycleKey) : null;
  const operator = opt.operator || 'web';
  const reallyApply = opt.apply === true;
  // 2026-12-14：前端确认框没有周期选择器，一直不传 cycleKey → ①不打卡；②skipDone 失效
  // （同一轮重复点会重复建单）。真执行时按 cfg.windows 兜底推导，预演/预检不推导也不留痕。
  if (!cycleKey && reallyApply) {
    try { cycleKey = reimb.currentCycleKey(cfg); } catch (e) { cycleKey = null; }
  }

  const wantKeys = Array.isArray(opt.categories) && opt.categories.length
    ? opt.categories.map(String) : (cfg.categories || []).map(c => c.key);
  const cats = wantKeys
    .map(k => (cfg.categories || []).find(c => c.key === k || c.name === k || c.oaType === k))
    .filter(Boolean);
  if (!cats.length) throw err('PARAM_INVALID', `没有可执行的汇总类别：${wantKeys.join(',')}`);

  // 本轮已打卡：2026-12-14 起**默认不再跳过**。
  // 理由：OA 汇总选单本来就只列未汇总子单，已汇总的不会出现在候选里；前端这层
  // 「本轮已发起就跳过」纯属多余，且会漏掉打卡之后新增的单据（梅园 12-06 的
  // LXFYBXD(YS)2026120042 就是被 11-29 的打卡挡掉的）。需要旧行为时显式传 skipDone:true。
  // 打卡只用来在页面上显示「已发起」，不再阻断执行。
  const log = reimb._internal.readLog();
  const rec = (cycleKey && log.cycles && log.cycles[cycleKey]) || {};
  const skipDone = opt.skipDone === true;

  const items = [];
  for (const p of projs) {
    for (const c of cats) {
      const hit = skipDone ? (rec[reimb._internal.recKeyOf(p.dept, c.key)] || null) : null;
      const already = !!(hit && (hit.state === 'done' || hit.state === 'skipped'));
      items.push({
        key: `${p.dept}|${c.key}`, dept: p.dept, projectName: p.name,
        category: c.key, name: c.name, oaType: c.oaType, docTitle: c.docTitle,
        state: already ? 'skip' : 'pending',
        skipReason: already
          ? (hit.state === 'done' ? '本轮已发起（' + String(hit.at || '').slice(5, 16) + '）' : '本轮标记为无单')
          : null,
        fdId: null, subCount: null, marked: false, error: null, log: null, ms: null,
      });
    }
  }

  const todo = items.filter(x => x.state === 'pending');

  if (!reallyApply) {
    return {
      ok: true, mode: 'plan', applied: false, dept: deptLabel, depts: projs.map(p => p.dept), projects: projs,
      skippedProjects: offs,
      projectName: projs.map(p => p.name).join('、'), verified: projs.every(p => p.verified),
      exclude: exclude || null, cycleKey, items,
      message: '预演：将按顺序发起 ' + todo.length + ' 项（' + todo.map(x => x.dept + '·' + x.name).join(' / ')
        + '）' + (items.length - todo.length ? '，已跳 ' + (items.length - todo.length) + ' 项' : '')
        + (offs.length ? '；已停用项目不计入：' + offs.map(x => x.dept).join('、') : '')
        + '；加 apply:true 才真执行',
    };
  }

  if (!todo.length) {
    return {
      ok: true, mode: 'apply', applied: true, noop: true, dept: deptLabel, depts: projs.map(p => p.dept), projects: projs,
      skippedProjects: offs,
      items, message: '所选项目的四类本轮都已发起（或标记无单），没有要跑的任务',
    };
  }

  // 同一个调试 Chrome 只能有一个活任务，第二个进来必然互相踩
  for (const j of BULK_JOBS.values()) {
    if (j.state === 'running') {
      throw err('REIMB_JOB_RUNNING',
        '已有一个批量任务在跑（' + j.id + '，项目 ' + j.dept + '，当前 ' + (j.current || '-') + '）。等它结束再发。');
    }
  }
  pruneJobs();

  const job = {
    id: newJobId(), dept: deptLabel, depts: projs.map(p => p.dept), projects: projs,
    projectName: projs.map(p => p.name).join('、'),
    verified: projs.every(p => p.verified), exclude: exclude || null, cycleKey,
    items, state: 'running', current: null,
    skippedProjects: offs,
    startedAt: nowStr(), startedAtMs: Date.now(), finishedAt: null, finishedAtMs: null,
    operator,
  };
  BULK_JOBS.set(job.id, job);

  audit('reimb_summary_run_all', job.id, {
    dept: job.dept, depts: job.depts, exclude: job.exclude, cycleKey,
    categories: todo.map(x => x.key), skipped: items.length - todo.length,
  }, operator);

  runJobAsync(job);
  return { ok: true, mode: 'apply', applied: true, job: jobView(job) };
}

/** 串行跑队列：一类跑完再下一类，遇到环境级错误直接中断 */
function runJobAsync(job) {
  setImmediate(async () => {
    for (const it of job.items) {
      if (job.aborted) { if (it.state === 'pending') { it.state = 'aborted'; it.error = job.abortReason; } continue; }
      if (it.state !== 'pending') continue;
      job.current = it.dept + '·' + it.name;
      it.state = 'running';
      it.t0 = Date.now();
      try {
        const r = await start({
          category: it.category, mode: 'apply', dept: it.dept,
          exclude: job.exclude || undefined, apply: true,
          cycleKey: job.cycleKey || undefined, operator: job.operator,
        });
        it.ms = Date.now() - it.t0;
        it.fdId = r.newFdId || null;
        it.subCount = r.subCount == null ? null : r.subCount;
        it.marked = !!r.marked;
        it.markError = r.markError || null;
        // 2026-12-14：脚本已执行保存但没取到单号（OA 停在 saveDraft）——多半已生成草稿，
        // 不能报失败诱导重跑，标成「已暂存·待核对」让用户去 OA 确认。
        it.unverified = !!r.unverified;
        if (it.unverified) it.note = r.note || '已暂存但未取到单号，请到 OA 核对';
        if (r.ok) {
          // 2026-12-14：无待汇总子单（脚本报「子单未填充」且从未打开选单框）记 skip，不记 ok/fail
          it.state = r.noRows ? 'skip' : 'ok';
          if (r.noRows) it.skipReason = r.note || '本轮无待汇总子单';
        } else {
          it.state = 'fail';
          it.error = r.error || '未知原因';
          it.log = r.log ? String(r.log).slice(-600) : null;
          if (FATAL_PRE.test(String(it.error))) {
            job.aborted = true;
            job.abortReason = '前置中断：' + String(it.error).slice(0, 120);
          }
        }
      } catch (e) {
        it.ms = Date.now() - it.t0;
        it.state = 'fail';
        it.error = e.message || String(e);
        if (FATAL_PRE.test(it.error) || e.code === 'OA_SUMMARY_TIMEOUT') {
          job.aborted = true;
          job.abortReason = (e.code === 'OA_SUMMARY_TIMEOUT' ? '超时中断：' : '前置中断：') + it.error.slice(0, 120);
        }
      }
    }
    job.current = null;
    job.state = 'done';
    job.finishedAt = nowStr();
    job.finishedAtMs = Date.now();
  });
}

function jobView(job) {
  if (!job) return null;
  const counts = { ok: 0, fail: 0, skip: 0, aborted: 0, pending: 0, running: 0 };
  for (const it of job.items) counts[it.state] = (counts[it.state] || 0) + 1;
  return {
    id: job.id, dept: job.dept, depts: job.depts || null, projects: job.projects || null,
    skippedProjects: job.skippedProjects || [],
    projectName: job.projectName, verified: job.verified,
    exclude: job.exclude, cycleKey: job.cycleKey,
    state: job.state, current: job.current,
    startedAt: job.startedAt, finishedAt: job.finishedAt,
    aborted: !!job.aborted, abortReason: job.abortReason || null,
    counts, items: job.items.map(it => ({
      // 2026-12-14：items 从「4 类」变成「项目 × 类别」，三个字段缺一不可
      key: it.key, dept: it.dept, projectName: it.projectName, category: it.category,
      name: it.name, docTitle: it.docTitle, state: it.state,
      skipReason: it.skipReason || null, fdId: it.fdId, subCount: it.subCount,
      marked: it.marked, markError: it.markError || null,
      unverified: !!it.unverified, note: it.note || null,
      error: it.error || null, log: it.log || null, ms: it.ms,
    })),
  };
}

function jobOf(id) {
  const j = BULK_JOBS.get(String(id || ''));
  if (!j) {
    throw err('REIMB_JOB_NOT_FOUND',
      '任务不存在或已过期（服务重启会丢队列）。去 OA 看已建的暂存单，别重复发。');
  }
  return jobView(j);
}

/* ============================================================================
 * 面板数据（2026-12-14 起由 3.0 自己算）
 *
 * 原来 GET /api/reimb/summary 走 legacy 只读移植层（reimbSummaryService.summary），
 * 那份是 2.1 的全局口径：一张 4 类清单，不区分项目。跨项目发起落地后，
 * 「哪个项目的哪一类发过了」必须能分别看到，所以在这里按 rules.start.projects
 * 生成 项目 × 类别 矩阵，legacy 那份不再参与本面板。
 * ========================================================================== */

/** 报销类标题里取项目段：跳过「示例建工集团第二分公司」这种公司名 */
function projectOfTitle(title) {
  const segs = String(title || '').split(/[-－—]/);
  const seg = segs.find(s => /项目|工程/.test(s) && !/有限公司|分公司|有限责任公司/.test(s)) || '';
  return seg.replace(/^【.*?】/, '').replace(/^-+|-+$/g, '').trim();
}
function amountOfTitle(title) {
  const m = String(title || '').replace(/,/g, '').match(/([\d]+(?:\.\d+)?)\s*元/);
  return m ? Math.round(Number(m[1]) * 100) : null;
}

/**
 * 规则清单之外、我已审批但未结束的报销单 —— 用来提示「还有个没在管的项目有单」。
 * 数据源 data/oa_myflow.json（tools/fetch_oa_myflow.js 抓：mydoc=approved/create），
 * 纯本地文件读，不连 OA。口径与 rules.todoSource 一致：排除合作方甲/合作方乙、跳过汇总单与携程。
 */
function otherPending(st) {
  let rows = [];
  try {
    rows = JSON.parse(fs.readFileSync(path.join(APP, 'data', 'oa_myflow.json'), 'utf8')).rows || [];
  } catch (e) {
    return { ok: false, error: String(e.message || e), groups: [], count: 0 };
  }
  // 停用项目（竹溪/示例电力）也算「规则内」——它的单不该由本人做，不能反过来涌进「规则外待汇总」，
  // 所以 known 用全量 st.projects（含 enabled:false），只有 activeProjects 才用于发起与面板。
  const known = (st.projects || []).map(p => p.dept);
  // 标题兜底：单据标题里带停用项目名/部门名的一律排除（项目字段解析不到时靠这条）
  const offWords = disabledProjects(st).flatMap(p => [p.dept, p.name]).filter(Boolean);
  const groups = new Map();
  for (const r of rows) {
    const title = String(r.title || '');
    if (!/报销/.test(title)) continue;
    if (/汇总/.test(title)) continue;                 // 汇总单本身
    if (/携程/.test(title)) continue;                 // 携程不参与汇总
    if (/合作方甲|合作方乙/.test(title)) continue;            // 历史项目
    if (offWords.some(w => title.includes(w))) continue; // 停用项目（示例电力主体，不由本人处理）
    if (String(r.status || '') !== '待审') continue;   // 未结束
    if (String(r.mydoc || '') !== 'approved') continue; // 我已审批
    const proj = projectOfTitle(title) || '未识别项目';
    if (known.some(d => proj.includes(d) || d.includes(proj))) continue;  // 规则内项目另有面板
    const g = groups.get(proj) || { dept: proj, count: 0, totalCents: 0, docs: [] };
    const amt = amountOfTitle(title);
    g.count += 1;
    if (amt != null) g.totalCents += amt;
    g.docs.push({
      docNo: r.docNo || null, title, amountCents: amt,
      person: r.person || null, date: String(r.createTime || '').slice(0, 10),
      node: r.node || null, fdId: r.fdId || null,
    });
    groups.set(proj, g);
  }
  const list = [...groups.values()].sort((a, b) => b.count - a.count);
  return { ok: true, groups: list, count: list.reduce((s, g) => s + g.count, 0) };
}

function summary(opt = {}) {
  const cfg = rules();
  const st = cfg.start || {};
  const today = String(opt.today || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
  const cur = reimb.currentCycle(cfg, today);
  const log = reimb._internal.readLog();
  const projects = activeProjects(st).map(p => {
    const s = reimb.cycleStatus(cfg, cur.cycle, log, p.dept);
    return { dept: p.dept, name: p.name, key: p.key, verified: !!p.verified,
      items: s.items, doneCount: s.doneCount, skippedCount: s.skippedCount,
      total: s.total, complete: s.complete };
  });
  const flat = [];
  for (const p of projects) {
    // cycleKey 每行都带上：行级「标记已发起」的 BODY_OF 需要它（否则 mark 一定报缺少 cycleKey）
    for (const it of p.items) flat.push({ ...it, cycleKey: cur.cycle.key, dept: p.dept, projectName: p.name });
  }
  const other = otherPending(st);
  return {
    version: cfg.version, today, state: cur.state, cycle: cur.cycle,
    dayIndex: cur.dayIndex, daysLeft: cur.daysLeft,
    next: cur.next, daysToNext: cur.daysToNext,
    projects, current: { items: flat },
    // 停用项目：面板不列矩阵（不由本人发起），但要说清「为什么少了一个项目」，
    // 否则用户会以为竹溪消失了／以为漏抓了。
    excludedProjects: disabledProjects(st).map(p => ({ dept: p.dept, name: p.name, reason: p.disabledReason || null })),
    otherPending: other,
    rules: cfg.rules || null,
  };
}

module.exports = {
  start, startAll, bulkPrecheck, jobOf, summary,
  _internal: { rules, runTool, probeCdp, BULK_JOBS, _setExecFileForTest, skillDir },
};
