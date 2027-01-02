'use strict';
/**
 * 3.0 原生：抓取 OA「我的沟通 → 我参与」列表（只读）
 *
 * 原实现：legacy/v2_workbench2/tools/fetch_oa_comm.js（2026-12-17 原生化，输出结构与字段逐项保持一致）
 * 接口：POST /km/collaborate/km_collaborate_main/kmCollaborateMainIndex.do?method=list&type=person
 *       body: myCollaborate=participate&pageno=N&rowsize=50 → { page:{totalSize}, datas:[[{col,value},…],…] }
 * 输出：<snapshot>/oa_comm.json      窗口内（默认近 1 个月）
 *       <snapshot>/oa_comm_full.json 始终全量（下游按历史单号取附件仍能找到）
 *
 * 用法：node backend/fetchers/oa/comm.js [--since=YYYY-MM-DD] [--all] [--att] [--out=…] [--full-out=…]
 */
const fs = require('node:fs');
const path = require('node:path');
const { getOaCookie, oaGet, oaPost } = require('./client');

const LIST_URL = '/km/collaborate/km_collaborate_main/kmCollaborateMainIndex.do?method=list&type=person';
const PAGE_SIZE = 50;
const MAX_PAGES = 60;
const SNAP_DIR = path.resolve(__dirname, '..', '..', '..', 'data', 'oa');
const DEFAULT_OUT = path.join(SNAP_DIR, 'oa_comm.json');
const DEFAULT_FULL_OUT = path.join(SNAP_DIR, 'oa_comm_full.json');

const strip = (s) => String(s == null ? '' : s)
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/\s+/g, ' ').trim();

/** 近 1 个月（按日历月回退，不按 30 天，避免月底差一两天） */
function oneMonthAgo(now = new Date()) {
  const d = new Date(now.getTime());
  d.setMonth(d.getMonth() - 1);
  return d.toLocaleDateString('sv-SE');
}

/** 列表接口一页 JSON → 行数组（字段与旧脚本一致） */
function mapRows(payload) {
  const datas = (payload && payload.datas) || [];
  return datas.map((row) => {
    const o = {};
    for (const c of row || []) o[c.col] = strip(c.value);
    return {
      fdId: o.fdId || '',
      docSubject: o.docSubject || '',
      docNumber: o.fdNumber || '',
      category: o['fdCategory.fdName'] || '',
      creator: o['docCreator.fdName'] || '',
      createTime: o.docCreateTime || '',
      status: o.docStatus || '',
      hasAttachment: String(o.fdHasAttachment || ''),
      readCount: o.docReadCount || '',
      replyCount: o.docReplyCount || '',
    };
  });
}

function filterSince(rows, since) {
  return since ? rows.filter((r) => String(r.createTime || '') >= since) : rows;
}

/**
 * 详情页 HTML → 附件清单
 * 2027-01-02 实测修正：沟通详情页的附件区是 JS 渲染的 Swf_AttachmentObject，不是静态
 * upload_list_tr 表格——页面里只有
 *   attachmentObject_xxx.addDoc("文件名","fdId",true,"mime","size",…)
 * 原正则只认 upload_list_tr 行，永远匹配不到 → attachments 恒空 → 附件下载/OCR/XCC 分摊表
 * 整条链都没跑起来。这里以 addDoc 为主，旧静态表格形态保留兼容。
 */
function parseAttachments(html) {
  const out = [];
  const seen = new Set();
  const push = (name, fileId) => {
    const n = strip(name || '');
    const id = String(fileId || '');
    if (!n) return;
    const k = `${id}|${n}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ name: n, fileId: id });
  };
  const src = String(html || '');
  let m;
  // ① 沟通详情页实际形态：addDoc("文件名(JSON 字符串，含 \uXXXX 转义)","32位 fdId",…)
  const addRe = /\.addDoc\(\s*("(?:[^"\\]|\\.)*")\s*,\s*["']([0-9a-f]{32})["']/g;
  while ((m = addRe.exec(src))) {
    let name = '';
    try { name = JSON.parse(m[1]); } catch (e) { name = String(m[1]).slice(1, -1); }
    push(name, m[2]);
  }
  // ② 兼容旧静态表格形态（upload_list_tr 行）
  const re = /<tr[^>]*id="upload_list_tr[^"]*"[^>]*>([\s\S]*?)<\/tr>/g;
  while ((m = re.exec(src))) {
    const block = m[1];
    const name = strip((block.match(/<a[^>]*>([\s\S]*?)<\/a>/) || [])[1] || '');
    const fileId = ((block.match(/fileId=([\w-]+)/) || block.match(/id="([\w]{20,})"/) || [])[1]) || '';
    if (name) push(name, fileId);
  }
  return out;
}

/**
 * 详情页 HTML → 「办理依据」关联流程 fdId（2027-01-02）
 * 沟通帖正文常带「办理依据：流程管理:车辆燃油及高速费用统计表…」链接（kmReviewMain.do?method=view&fdId=…）。
 * 在办流程还没进已办清单（oa_done.json）时，原表只能靠这个 fdId 直接抓——否则该帖会永远卡在 needs_table。
 */
function parseSourceFdId(html) {
  const m = String(html || '').match(/kmReviewMain\.do\?method=view&(?:amp;)?fdId=([0-9a-f]{32})/i);
  return m ? m[1] : '';
}

/**
 * 详情页 HTML → 沟通帖精确发表时间（2027-01-02 用户反馈：排序不能忽略时分）
 * 列表接口 docCreateTime 只有日期（2026-12-31），详情页正文才有「贾梦媛 发表于2026-12-31 15:51」。
 * 返回 "YYYY-MM-DD HH:MM"，解析不到返回 ''（下游回落列表日期）。
 */
function parsePostedAt(html) {
  const text = strip(String(html || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' '));
  const m = text.match(/发表于\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : '';
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 抓取「我的沟通→我参与」全量并按 since 截窗口（不写文件）
 * @param {{since?:string|null, all?:boolean, withAtt?:boolean, log?:Function, cookie?:string, http?:{get:Function,post:Function}}} opt
 * @returns {Promise<{windowed:object, full:object}>}
 */
async function fetchComm(opt = {}) {
  const log = opt.log || (() => {});
  const http = opt.http || { get: oaGet, post: oaPost };
  const cookie = opt.cookie || await getOaCookie();
  const all = [];
  let total = Infinity;
  let pageno = 1;
  while (all.length < total && pageno <= MAX_PAGES) {
    const r = await http.post(LIST_URL, `myCollaborate=participate&pageno=${pageno}&rowsize=${PAGE_SIZE}`, cookie);
    let j;
    try { j = JSON.parse(r.body); } catch (e) {
      throw new Error(`第 ${pageno} 页返回不是 JSON（status ${r.status}）：${String(r.body).slice(0, 200)}`);
    }
    total = parseInt((j.page && j.page.totalSize) || 0, 10);
    const rows = mapRows(j);
    if (!rows.length) break;
    all.push(...rows);
    log(`  第 ${pageno} 页：累计 ${all.length}/${total}`);
    pageno++;
  }
  const since = opt.all ? null : (opt.since || oneMonthAgo());
  const rows = filterSince(all, since);
  if (opt.withAtt) {
    log(`抓附件清单（${rows.length} 条）…`);
    let i = 0;
    for (const r of rows) {
      i++;
      try {
        const detail = await http.get(`/km/collaborate/km_collaborate_main/kmCollaborateMain.do?method=view&fdId=${r.fdId}`, cookie);
        r.attachments = parseAttachments(detail.body);
        r.sourceFdId = parseSourceFdId(detail.body);
        r.postedAt = parsePostedAt(detail.body) || r.postedAt || '';
      } catch (e) { r.attachments = []; r.attError = e.message; }
      if (i % 10 === 0) log(`  ${i}/${rows.length}`);
    }
  }
  const fetchedAt = new Date().toLocaleString('sv-SE');
  return {
    windowed: { fetchedAt, total: rows.length, totalAll: all.length, since, rows },
    full: { fetchedAt, total: all.length, since: null, rows: all },
  };
}

/** 抓取并原子写入输出文件 */
async function run(opt = {}) {
  const log = opt.log || (() => {});
  const out = opt.out || DEFAULT_OUT;
  const fullOut = opt.fullOut || DEFAULT_FULL_OUT;
  const r = await fetchComm(opt);
  writeJsonAtomic(out, r.windowed);
  writeJsonAtomic(fullOut, r.full);
  log(`全量 ${r.full.total} 条，窗口 ${r.windowed.since || '不限'} 之后 ${r.windowed.total} 条 → ${out}`);
  return r;
}

function parseArgs(argv) {
  const args = argv || [];
  const val = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  return { since: val('since'), all: args.includes('--all'), withAtt: args.includes('--att'), out: val('out'), fullOut: val('full-out') };
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  run({ ...a, log: (m) => console.log(m) })
    .then((r) => {
      const byCat = {};
      r.windowed.rows.forEach((x) => { const k = x.category || '（无）'; byCat[k] = (byCat[k] || 0) + 1; });
      console.log('类型分布：', JSON.stringify(byCat));
    })
    .catch((e) => { console.error('抓取我的沟通失败：', e.message); process.exit(1); });
}

module.exports = { strip, oneMonthAgo, mapRows, filterSince, parseAttachments, parseSourceFdId, parsePostedAt, fetchComm, run, parseArgs, LIST_URL, DEFAULT_OUT, DEFAULT_FULL_OUT };
