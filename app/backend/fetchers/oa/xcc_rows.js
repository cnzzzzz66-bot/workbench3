'use strict';
/**
 * 3.0 原生：携程对公差旅（XCCLRZBX）分摊表 xls → JSON 行缓存（只读 OA + 本地写缓存）
 *
 * 背景（2027-01-02 用户裁决）：携程差旅入账报销单对公豁免「电力不显示」裁决——要抓表单里
 * 的 EXCEL 附件、按「分摊费用明细」行分析、把属于在册账簿（松岭/梅园/枫林43MW/竹溪）的行挑出来。
 * 聚合层（app/queries/transferDocs.js）原先对 XCC 只有"标题当一行"，标题里的
 * 「行政管理部(电力)」会命中机关关键词被整单排除，单据静默消失。
 *
 * 数据源（两个进料路径）：
 *   ① 流程单据  oa_done.json 里 XCCLRZBX* → 附件在 review_att/<docNo>/（build_candidates --fetch
 *      已会下载；缺的加 --fetch 走 reviewAtt.fetchReviewAtt，需要 Chrome 已登录 OA）
 *   ② 沟通帖子  oa_comm.json 里 attachments 有 xls 的帖 → 附件在 oa_comm_att/<docNumber>/
 *      （comm.js --att + comm_att.js 下载）
 *
 * 解析：fetchers/oa/py/parse_xcc_xls.py（xlrd，只认 .xls）--json → {rows:[{unit,hotel,rail,air,total}]}
 * 缓存：data/oa/xcc_rows/<docNo>.json（流程）/ data/oa/xcc_rows/C_<docNumber>.json（沟通）
 *       xls 比缓存新时重解析，否则跳过。
 *
 * 用法：node backend/fetchers/oa/xcc_rows.js [--mode=flow|comm|all] [--fetch] [--out-dir=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const selfpaths = require('../../lib/selfpaths');
const reviewAtt = require('./review_att');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_OUT_DIR = path.join(OA_DATA, 'xcc_rows');
const PY_DIR = path.join(__dirname, 'py');

function pythonExe() {
  for (const c of selfpaths.pythonCandidates(process.env.WB3_PYTHON || process.env.WB_PY)) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; } else return c;
  }
  return 'python';
}

function readJson(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { return dft; }
}

const isXccFlow = (r) => /^XCCLRZBX/.test(String(r.docNo || '')) && !/撤回/.test(String(r.title || ''));
const isXccComm = (r) => /携程/.test(String(r.docSubject || '')) && /对公/.test(String(r.docSubject || ''));

/** 目录里最新的 .xls（parse_xcc_xls.py 用 xlrd，只认 .xls） */
function xlsOf(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => /\.xls$/i.test(n))
      .sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs)[0] || null;
  } catch (e) { return null; }
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * @param {{mode?:string, fetch?:boolean, done?:string, comm?:string, reviewAttDir?:string,
 *          commAttDir?:string, outDir?:string, log?:Function, runPy?:Function, pythonExe?:Function,
 *          fetchFlowAtt?:Function}} opt
 * @returns {{parsed:number, skipped:number, missing:number, problems:string[]}}
 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const mode = opt.mode || 'all';
  const outDir = opt.outDir || DEFAULT_OUT_DIR;
  const reviewAttDir = opt.reviewAttDir || path.join(OA_DATA, 'review_att');
  const commAttDir = opt.commAttDir || path.join(OA_DATA, 'oa_comm_att');
  const py = opt.pythonExe || pythonExe();
  const runPy = opt.runPy || ((script, args, timeoutMs) => require('node:child_process').spawnSync(py, [script, ...args], { encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }));
  const problems = [];
  let parsed = 0, skipped = 0, missing = 0;

  /** 解析一个 xls → 缓存。返回 'parsed'|'cached'|'error' */
  const parseOne = (key, title, xlsPath) => {
    const cache = path.join(outDir, `${key}.json`);
    const xlsMtime = fs.statSync(xlsPath).mtimeMs;
    const cached = readJson(cache, null);
    if (cached && cached.file === path.basename(xlsPath) && cached.xlsMtime === xlsMtime) { skipped++; return 'cached'; }
    const r = runPy(path.join(PY_DIR, 'parse_xcc_xls.py'), [xlsPath, '--json'], 120000);
    if (r.status !== 0 || r.error) { problems.push(`${key} xls 解析失败：${String((r.stderr || (r.error && r.error.message) || '')).slice(-150)}`); return 'error'; }
    let j;
    try { j = JSON.parse(String(r.stdout || '').trim()); } catch (e) { problems.push(`${key} 解析输出不是 JSON`); return 'error'; }
    if (j.error) { problems.push(`${key} ${j.error}`); return 'error'; }
    atomicWrite(cache, JSON.stringify({ key, title, file: path.basename(xlsPath), xlsMtime, rows: j.rows || [] }, null, 1));
    parsed++;
    log(`${key} ✅ ${path.basename(xlsPath)}（${(j.rows || []).length} 行）`);
    return 'parsed';
  };

  // ① 流程单据
  if (mode === 'flow' || mode === 'all') {
    const done = readJson(opt.done || path.join(OA_DATA, 'oa_done.json'), null);
    if (!done || !Array.isArray(done.rows)) throw new Error('oa_done.json 读不到或格式不对');
    const flowDocs = done.rows.filter(isXccFlow);
    const missingFlow = flowDocs.filter((d) => !xlsOf(path.join(reviewAttDir, d.docNo))).map((d) => d.docNo);
    if (missingFlow.length && opt.fetch) {
      try {
        const fetcher = opt.fetchFlowAtt || reviewAtt.fetchReviewAtt;
        await fetcher({ docNos: missingFlow, doneData: done, outDir: reviewAttDir, log });
      } catch (e) { problems.push(`流程附件下载失败：${e.message}`); }
    } else if (missingFlow.length) {
      log(`${missingFlow.length} 张流程单缺 xls（加 --fetch 下载，需要 Chrome 已登录 OA）`);
    }
    missing += flowDocs.filter((d) => !xlsOf(path.join(reviewAttDir, d.docNo))).length;
    for (const d of flowDocs) {
      const xls = xlsOf(path.join(reviewAttDir, d.docNo));
      if (xls) parseOne(d.docNo, d.title, path.join(reviewAttDir, d.docNo, xls));
    }
  }

  // ② 沟通帖子
  if (mode === 'comm' || mode === 'all') {
    const comm = readJson(opt.comm || path.join(OA_DATA, 'oa_comm.json'), null);
    if (!comm || !Array.isArray(comm.rows)) throw new Error('oa_comm.json 读不到或格式不对（先跑 comm.js --att）');
    for (const r of comm.rows.filter(isXccComm)) {
      const docNumber = String(r.docNumber || r.fdId || '').trim();
      if (!docNumber) continue;
      const key = `C_${docNumber}`;
      const xls = xlsOf(path.join(commAttDir, docNumber));
      if (!xls) { missing++; log(`${key} ⚠️ 沟通帖目录没有 xls（comm.js --att + comm_att.js 下载后重跑）`); continue; }
      parseOne(key, r.docSubject, path.join(commAttDir, docNumber, xls));
    }
  }

  log(`XCC 分摊表缓存：解析 ${parsed}、命中缓存 ${skipped}、缺附件 ${missing}${problems.length ? `；⚠️ ${problems.length} 项异常` : ''}`);
  return { parsed, skipped, missing, problems };
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { mode: val('mode') || 'all', fetch: args.includes('--fetch'), outDir: val('out-dir') };
}

if (require.main === module) {
  run({ ...parseArgs(process.argv.slice(2)), log: (m) => console.log(m) })
    .catch((e) => { console.error('❌ XCC 分摊表解析失败：', e.message); process.exit(1); });
}

module.exports = { run, isXccFlow, isXccComm, xlsOf, parseArgs, DEFAULT_OUT_DIR };
