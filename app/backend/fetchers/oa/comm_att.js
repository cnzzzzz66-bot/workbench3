'use strict';
/**
 * 3.0 原生：下载「我的沟通」帖子的附件（只读 OA + 本地写缓存）
 *
 * 背景（2027-01-02 用户裁决 A+B）：沟通抓取原先只存列表，附件 manifest 是 legacy 时代
 * 手工补的（只有 4 条旧工资单）——「11月份工资结算汇总单-示例劳务」这类 GZ 沟通帖没有附件
 * 就没有 OCR 明细行，聚合层只能拿标题当唯一行，判不出项目 → 卡死在待判。
 * 沟通帖附件区是服务端渲染的 upload_list_tr 静态 HTML（fetchers/oa/comm.js#parseAttachments
 * 带 --att 时已把 [{name, fileId}] 写进 oa_comm.json 的 rows[].attachments），所以这里
 * 纯 HTTP 下载即可，不需要 review_att.js 那套 CDP 渲染。
 *
 * 输出：
 *   oa_comm_att/<docNumber>/<文件名>            附件本体
 *   oa_comm_att/_manifest.json                  {docNumber, files:[{file,name}]}（与 legacy 格式一致：
 *                                               f.file 形如 data\oa_comm_att\<docNumber>\<文件名>，
 *                                               build_candidates/transferDocs 按 docNumber 消费）
 *   oa_payroll/<pdf去扩展名>.json               工资结算汇总单 PDF 的 OCR 缓存（与 build_candidates
 *                                               第 2 步同口径：ocr_payroll.py --json）
 *
 * 用法：node backend/fetchers/oa/comm_att.js [--comm=<oa_comm.json>] [--att-dir=…] [--payroll-dir=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { OA_HOST, getOaCookie } = require('./client');
const selfpaths = require('../../lib/selfpaths');
const docRows = require('./doc_rows');

const OA_DATA = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_COMM = path.join(OA_DATA, 'oa_comm.json');
const DEFAULT_ATT_DIR = path.join(OA_DATA, 'oa_comm_att');
const DEFAULT_PAYROLL_DIR = path.join(OA_DATA, 'oa_payroll');
const MANIFEST = path.join(DEFAULT_ATT_DIR, '_manifest.json');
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

/** 附件下载（与 review_att.js#downloadBinary 同一 URL 模式：sys_att_main 按 fdId 下） */
function downloadBinary(pathUrl, cookie) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: OA_HOST, port: 80, path: pathUrl, headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie } }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ headers: res.headers, buf: Buffer.concat(ch) }));
    }).on('error', reject);
  });
}

/** 附件文件名修正（照抄 review_att.js#fixName：Chrome 下载头的 ISO-8859-1 乱码转 UTF-8） */
function fixName(name, headers) {
  let n = name || 'attachment.bin';
  if (!name && headers && headers['content-disposition']) {
    try { n = decodeURIComponent(/filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(headers['content-disposition'])[1].replace(/"/g, '')); } catch (e) { /* keep */ }
  }
  if (/[\u0080-\u00FF]/.test(n)) {
    try {
      const fixed = Buffer.from(n, 'latin1').toString('utf8');
      if (fixed && !fixed.includes('\uFFFD') && Buffer.from(fixed, 'utf8').toString('latin1') === n) n = fixed;
    } catch (e) { /* keep */ }
  }
  return n;
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * @param {{comm?:string, attDir?:string, payrollDir?:string, cookie?:string, log?:Function,
 *          downloadImpl?:Function, runPy?:Function, pythonExe?:Function}} opt
 * @returns {{downloaded:number, skipped:number, ocr:number, problems:string[], manifest:object[]}}
 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const commFile = opt.comm || DEFAULT_COMM;
  const attDir = opt.attDir || DEFAULT_ATT_DIR;
  const payrollDir = opt.payrollDir || DEFAULT_PAYROLL_DIR;
  const dl = opt.downloadImpl || downloadBinary;
  const cookie = opt.cookie || await getOaCookie();
  const problems = [];

  const comm = readJson(commFile, null);
  if (!comm || !Array.isArray(comm.rows)) throw new Error(`沟通快照读不到或格式不对：${commFile}（先跑 comm.js --att 抓列表+附件清单）`);
  const rows = comm.rows.filter((r) => Array.isArray(r.attachments) && r.attachments.length);
  if (!rows.length) {
    log('沟通快照里没有任何附件清单（可能没带 --att 抓过），本次无事可做');
    return { downloaded: 0, skipped: 0, ocr: 0, problems: [], manifest: readJson(MANIFEST, []) || [] };
  }

  // manifest 按 docNumber 合并：保留旧条目（legacy 手工补的历史工资单仍能被下游按 docNumber 找到）
  const manifest = readJson(MANIFEST, []) || [];
  const byNo = new Map(manifest.map((e) => [String(e.docNumber), e]));

  const fsStat = (p) => { try { return fs.statSync(p); } catch (e) { return null; } };
  let downloaded = 0, skipped = 0;

  for (const r of rows) {
    const docNumber = String(r.docNumber || r.fdId || '').trim();
    if (!docNumber) { problems.push(`沟通帖缺单号：${(r.docSubject || '').slice(0, 40)}`); continue; }
    const dir = path.join(attDir, docNumber);
    fs.mkdirSync(dir, { recursive: true });
    const saved = [];
    for (const a of r.attachments) {
      if (!a.fileId) { problems.push(`${docNumber} 附件缺 fileId：${a.name || '?'}`); continue; }
      const target = path.join(dir, fixName(a.name, null));
      const st = fsStat(target);
      if (st && st.size > 0) { saved.push({ name: path.basename(target), bytes: st.size }); skipped++; continue; }
      try {
        const { headers, buf } = await dl(`/sys/attachment/sys_att_main/sysAttMain.do?method=download&fdId=${a.fileId}`, cookie);
        const name = fixName(a.name, headers);
        atomicWrite(path.join(dir, name), buf);
        saved.push({ name, bytes: buf.length });
        downloaded++;
        log(`${docNumber} ✅ ${name}（${buf.length} 字节）`);
      } catch (e) { problems.push(`${docNumber} 下载失败 ${a.name || '?'}：${e.message}`); }
    }
    if (!saved.length) continue;
    byNo.set(docNumber, {
      docNumber,
      files: saved.map((f) => ({ file: path.join('data', 'oa_comm_att', docNumber, f.name), name: f.name })),
      fetchedAt: new Date().toLocaleString('sv-SE'),
    });
  }

  const out = [...byNo.values()];
  atomicWrite(MANIFEST, JSON.stringify(out, null, 1));

  // 沟通帖「办理依据」关联流程原表（2027-01-02）：在办流程还没进已办清单（oa_done.json），
  // 用详情页解析出的 sourceFdId 直接打开流程视图抓表格 → oa_doc_rows/<沟通单号>.json。
  // transferDocs.js 对沟通帖按 docNo||docNumber 找缓存，键用沟通单号即可被消费。
  let rowsFetched = 0;
  const rowsDir = opt.rowsDir || path.join(OA_DATA, 'oa_doc_rows');
  for (const r of (comm.rows || [])) {
    if (!r.sourceFdId) continue;
    const docNumber = String(r.docNumber || r.fdId || '').trim();
    if (!docNumber) continue;
    if (fsStat(path.join(rowsDir, `${docNumber}.json`))) continue;
    try {
      const got = await docRows.fetchDocRows({
        docNos: [docNumber],
        doneData: { rows: [{ docNo: docNumber, fdId: r.sourceFdId, title: r.docSubject, createTime: r.createTime || '' }] },
        outDir: rowsDir, cookie,
      });
      if (got && got.length) {
        rowsFetched++;
        log(`原表 ✅ ${docNumber} ${String(r.docSubject || '').slice(0, 40)}（${(got[0].rows || []).length} 行）`);
      }
    } catch (e) { problems.push(`${docNumber} 原表抓取失败：${e.message}`); }
  }

  // 工资结算汇总单 PDF → OCR 缓存（口径与 build_candidates 第 2 步一致：缓存名 = PDF 文件名去扩展名）
  const py = opt.pythonExe || pythonExe();
  const runPy = opt.runPy || ((script, args, timeoutMs) => require('node:child_process').spawnSync(py, [script, ...args], { encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }));
  let ocr = 0;
  for (const e of out) {
    for (const f of (e.files || [])) {
      if (!/\.pdf$/i.test(f.file || '') || !/工资结算汇总单/.test(f.name || '')) continue;
      const abs = path.join(attDir, path.basename(path.dirname(f.file)), f.name);
      const st = fsStat(abs);
      if (!st || !st.size) continue;
      const cache = path.join(payrollDir, f.name.replace(/\.pdf$/i, '.json'));
      if (fsStat(cache)) continue;
      try {
        const r = runPy(path.join(PY_DIR, 'ocr_payroll.py'), [abs, '--json'], 600000);
        if (r.status !== 0 || r.error) throw new Error(String((r.stderr || (r.error && r.error.message) || '').slice(-200)));
        atomicWrite(cache, String(r.stdout || '').trim());
        ocr++;
        log(`OCR ✅ ${f.name}`);
      } catch (err2) { problems.push(`工资单 OCR 失败 ${f.name}：${err2.message}`); }
    }
  }

  log(`附件下载 ${downloaded} 个（跳过已存在 ${skipped}），manifest ${out.length} 条，原表 ${rowsFetched} 张，OCR ${ocr} 张${problems.length ? `；⚠️ ${problems.length} 项异常` : ''}`);
  return { downloaded, skipped, ocr, rowsFetched, problems, manifest: out };
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { comm: val('comm'), attDir: val('att-dir'), payrollDir: val('payroll-dir') };
}

if (require.main === module) {
  run({ ...parseArgs(process.argv.slice(2)), log: (m) => console.log(m) })
    .catch((e) => { console.error('❌ 沟通附件下载失败：', e.message); process.exit(1); });
}

module.exports = { run, fixName, parseArgs, MANIFEST };
