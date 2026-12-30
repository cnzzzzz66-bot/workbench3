#!/usr/bin/env node
'use strict';
/**
 * scan_hardcode.js — 存量硬编码只读扫描器（issue #26 交付物，零依赖）
 *
 * 与 tools/check_rules.js --staged 互补：check_rules 只扫「暂存新增行」且跳过
 * domain/rules、configValidators、tools、config，因此存量不会暴露；本脚本扫
 * 已有源码（默认 app/backend + app/tools），把写死的项目号/项目名/账簿 key/
 * NCC org 主键/科目码/状态码/中文正则/中文候选词清单列出来，供人工判定。
 *
 * ◇ 只读：除 stdout 外不写任何文件（不建报告、不改源码）。
 * ◇ 词表不写死在脚本里：项目号、账簿 key、项目名、单位名/人名、科目码、状态词
 *   全部从 app/config/**.json 派生，配置改了扫描结果自动跟着变。
 * ◇ 启发式：行内注释、块注释、整行注释已被剥掉；但字符串里的说明文字、工具日志、
 *   报错文案仍可能被命中——每条都要人工过一遍，不要直接当违规数量上报。
 *
 * 用法（cwd 任意，路径相对 app/ 根；也可传绝对路径）：
 *   node tools/scan_hardcode.js                          # 默认扫 backend、tools
 *   node tools/scan_hardcode.js backend/domain/rules     # 限定目录（可多个，或 --root）
 *   node tools/scan_hardcode.js --json                   # 机器可读
 *   node tools/scan_hardcode.js --rule HC-PROJECT-ID,HC-STATUS-LITERAL
 *   node tools/scan_hardcode.js --severity high --exempt # 附带 hardcode-guard: allow 行
 *   node tools/scan_hardcode.js --help
 *
 * 退出码：0 正常（有命中也是 0，便于在 CI 里先做趋势统计）；2 参数/执行错误。
 * 规则 ID：
 *   HC-PROJECT-ID      写死易税项目号（books.json#books[].yishui.proId）
 *   HC-BOOK-KEY        写死账簿 key / projectKeys
 *   HC-PROJECT-NAME    写死项目名关键词（books.json#books[].keywords/label）
 *   HC-ORG-OR-PERSON   写死公司名/人名（invoice-buyer、loan、pending-judge、identity、cost-attribution）
 *   HC-NCC-ID          写死 NCC/易税 的 ID 主键（ID00xx，books.json 各 pk/orgPk/deptId/税号）
 *   HC-SUBJECT-CODE    写死科目码（config/rules/**.json 里出现过的 4+ 位数字码）
 *   HC-SUBJECT-UNLISTED 疑似未登记科目码（startsWith/LIKE/code:/含数字正则里不在码表的 4+ 位数字）
 *   HC-STATUS-LITERAL  字面量状态码比较/集合（status.json#states + 草稿状态 + 处理状态）
 *   HC-CN-REGEX        含中文候选词的正则字面量（| 或字符类）
 *   HC-CN-ALTERNATION  含中文候选词的「a|b」字符串（常被 new RegExp 或 split 使用）
 *   HC-CN-LIST         ≥3 个中文项的数组/Set 字面量
 */
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..');
const SELF = path.resolve(__filename);
const SCAN_EXT = new Set(['.js', '.mjs', '.cjs', '.py', '.ps1']);
const SKIP_DIR = new Set(['node_modules', 'vendor', '.git', 'data', 'reports', 'backup', 'bin']);

function parseArgs(argv) {
  const opt = { roots: [], json: false, rules: null, severities: null, exempt: false, help: false, maxExcerpt: 170 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opt.json = true;
    else if (a === '--text') opt.json = false;
    else if (a === '--exempt' || a === '--all') opt.exempt = true;
    else if (a === '--help' || a === '-h') opt.help = true;
    else if (a === '--rule' || a === '--rules') opt.rules = String(argv[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--rule=')) opt.rules = a.slice(7).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--severity') opt.severities = String(argv[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--severity=')) opt.severities = a.slice(11).split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--root') opt.roots.push(...String(argv[++i] || '').split(',').filter(Boolean));
    else if (a.startsWith('--root=')) opt.roots.push(...a.slice(7).split(',').filter(Boolean));
    else if (a === '--max-excerpt') opt.maxExcerpt = Number(argv[++i]) || opt.maxExcerpt;
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}（--help 查看用法）`);
    else opt.roots.push(a);
  }
  if (!opt.roots.length) opt.roots = ['backend', 'tools'];
  return opt;
}

const HELP = fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '').trim();

/* ───────────────────────── 配置派生词表 ───────────────────────── */
function readJson(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(APP, rel), 'utf8')); }
  catch (e) { return null; }
}
const uniq = arr => [...new Set(arr.map(x => String(x == null ? '' : x).trim()).filter(Boolean))];
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildLexicon() {
  const L = { errors: [] };
  const books = readJson('config/books.json');
  const status = readJson('config/rules/status.json');
  const enums = readJson('config/rules/enums.json');
  const loan = readJson('config/rules/loan.json');
  const buyer = readJson('config/rules/invoice-buyer.json');
  const pending = readJson('config/rules/pending-judge.json');
  const attr = readJson('config/rules/cost-attribution.json');
  const identity = readJson('config/rules/identity.json');
  for (const [name, v] of [['books', books], ['status', status], ['enums', enums], ['loan', loan], ['invoice-buyer', buyer], ['pending-judge', pending], ['cost-attribution', attr], ['identity', identity]]) {
    if (!v) L.errors.push(`缺少或无法解析 config：${name}`);
  }

  const bs = (books && books.books) || [];
  L.projectIds = uniq(bs.map(b => b.yishui && b.yishui.proId));
  L.bookKeys = uniq(bs.flatMap(b => [b.key, ...(b.projectKeys || [])]));
  L.projectNames = uniq(bs.flatMap(b => [...(b.keywords || []), b.label]));
  const ids = new Set();
  const walkId = v => {
    if (typeof v === 'string') { for (const m of v.match(/\bID\d{4}\b/g) || []) ids.add(m); }
    else if (Array.isArray(v)) v.forEach(walkId);
    else if (v && typeof v === 'object') Object.values(v).forEach(walkId);
  };
  walkId(books);
  walkId(buyer);
  L.nccIds = [...ids];

  const orgSet = [
    ...((buyer && buyer.allowKeywords) || []),
    ...((loan && loan.knownPersons) || []),
    ...((loan && loan.staffOnlyKeywords) || []),
    ...((pending && pending.excludeCompanies && pending.excludeCompanies.keywords) || []),
    ...((identity && identity.me) || []),
  ];
  if (attr && Array.isArray(attr.order)) {
    for (const o of attr.order) {
      for (const p of String(o.pattern || '').split('|')) {
        const t = p.replace(/[【】\[\]()（）]/g, '').trim();
        if (t.length >= 3) orgSet.push(t);
      }
    }
  }
  L.orgTerms = uniq(orgSet).filter(t => t.length >= 2);

  // 状态词：status.json#states + 草稿状态 + enums 处理状态
  const sw = new Set(Object.keys((status && status.states) || {}));
  if (status) {
    for (const v of [status.draftExportedStatus, ...(status.draftPendingStatuses || [])]) if (v) sw.add(v);
  }
  const proc = enums && enums.oa_document && enums.oa_document.processing_status;
  for (const k of Object.keys(proc || {})) sw.add(k);
  const vd = enums && enums.voucher_draft && enums.voucher_draft.status;
  for (const k of Object.keys(vd || {})) sw.add(k);
  for (const k of ['draft', 'exported', 'entered', 'posted', 'cancelled', 'exception']) sw.add(k);
  // 过短/通用英文词不参与（避免 new/exception 等普通英文误报）
  L.statusWords = [...sw].filter(w => /^(new|closed|exception|waiting_[a-z_]+|not_applicable|no_action|draft|confirmed|exported|entered|posted|cancelled)$/.test(w));

  // 科目码：扫 config/rules/*.json 的 code/subjectCode、alias 键值、prefixes
  const codes = new Set();
  const rulesDir = path.join(APP, 'config', 'rules');
  const takeCode = v => { if (typeof v === 'string' && /^\d{4,}$/.test(v)) codes.add(v); };
  // 规则 JSON 里任何 4 位以上的纯数字字符串都视作候选科目码（排除 19xx/20xx 年份、年月、日期，避免把
  // fy=2026、period=202601 当科目码）。键名不限：code/subjectCode/prefix/debit/贷方 code/prefixes
  // 以及 closing-steps.json 的 targetDebit、inventoryDetails 等都要覆盖。
  const isYearLike = v => /^(19|20)\d{2}(0[1-9]|1[0-2])?(\d{2})?$/.test(v);
  const walk = (v, key) => {
    if (typeof v === 'string') { if (/^\d{4,}$/.test(v) && !isYearLike(v)) codes.add(v); return; }
    if (Array.isArray(v)) { v.forEach(x => walk(x, key)); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, val] of Object.entries(v)) {
      if (/^(code|subjectCode)$/.test(k)) takeCode(val);
      if (k === 'alias' && val && typeof val === 'object') { for (const [a, b] of Object.entries(val)) { takeCode(a); takeCode(b); } }
      if (k === 'prefixes' && Array.isArray(val)) val.forEach(takeCode);
      if (/^\d{4,}$/.test(k) && !isYearLike(k)) takeCode(k);
      walk(val, k);
    }
  };
  try {
    for (const f of fs.readdirSync(rulesDir).filter(f => f.endsWith('.json'))) {
      try { walk(JSON.parse(fs.readFileSync(path.join(rulesDir, f), 'utf8')), ''); } catch (e) { L.errors.push(`无法解析 rules/${f}`); }
    }
  } catch (e) { L.errors.push('缺少或无法读取 config/rules'); }
  L.subjectCodes = [...codes];
  return L;
}

/* ───────────────────────── 源码读取与注释剥离 ───────────────────────── */
function listFiles(rootAbs, out) {
  let st;
  try { st = fs.statSync(rootAbs); } catch (e) { return false; }
  if (st.isFile()) { if (SCAN_EXT.has(path.extname(rootAbs)) && path.resolve(rootAbs) !== SELF) out.push(rootAbs); return true; }
  let entries;
  try { entries = fs.readdirSync(rootAbs, { withFileTypes: true }); } catch (e) { return true; }
  for (const ent of entries) {
    const p = path.join(rootAbs, ent.name);
    if (ent.isDirectory()) { if (!SKIP_DIR.has(ent.name)) listFiles(p, out); }
    else if (ent.isFile() && SCAN_EXT.has(path.extname(ent.name)) && path.resolve(p) !== SELF) out.push(p);
  }
  return true;
}

/** 把注释替换为空格（保留换行与字符串），行号不变；字符串里 // /* 不动。 */
function stripComments(src) {
  const out = src.split('');
  let i = 0; const n = src.length; let mode = 'code'; // code | line | block | quote
  let quote = '';
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && d === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; mode = 'line'; continue; }
      if (c === '/' && d === '*') { out[i] = ' '; out[i + 1] = ' '; i += 2; mode = 'block'; continue; }
      if (c === '"' || c === "'" || c === '`') { mode = 'quote'; quote = c; }
      i++; continue;
    }
    if (mode === 'line') { if (c === '\n') mode = 'code'; else out[i] = ' '; i++; continue; }
    if (mode === 'block') {
      if (c === '*' && d === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; mode = 'code'; continue; }
      if (c !== '\n') out[i] = ' '; i++; continue;
    }
    // quote
    if (c === '\\') { i += 2; continue; }
    if (c === quote) mode = 'code';
    i++;
  }
  return out.join('');
}

const stripTrailing = s => s.replace(/\s+$/, '');

/* ───────────────────────── 规则 ───────────────────────── */
const RULES = [
  { id: 'HC-PROJECT-ID', severity: 'high', title: '写死易税项目号 → config/books.json#books[].yishui.proId（经 books 查询）' },
  { id: 'HC-BOOK-KEY', severity: 'high', title: '写死账簿 key → config/books.json#books[].key（经 books 查询/映射）' },
  { id: 'HC-PROJECT-NAME', severity: 'high', title: '写死项目名关键词 → config/books.json#books[].keywords' },
  { id: 'HC-ORG-OR-PERSON', severity: 'high', title: '写死单位/人员名 → config/rules 对应词表（identity/loan/invoice-buyer/pending-judge/cost-attribution）' },
  { id: 'HC-NCC-ID', severity: 'high', title: '写死 NCC/易税 ID 主键 → config/books.json#books[].{pk,ncc,yishui} 等' },
  { id: 'HC-SUBJECT-CODE', severity: 'high', title: '写死科目码 → config/rules/subject-role.json、cost-type.json、loan.json 等' },
  { id: 'HC-SUBJECT-UNLISTED', severity: 'medium', title: '疑似未登记的科目码字面量（startsWith/LIKE/code:/正则内 4+ 位数字，不在任何 rules 码表）→ 先补登记到 rules，再改读配置' },
  { id: 'HC-STATUS-LITERAL', severity: 'high', title: '写死状态码比较/集合 → config/rules/status.json#states 等（经 rules 读取）' },
  { id: 'HC-CN-REGEX', severity: 'high', title: '含中文候选词的正则字面量 → config/rules 关键词并配 patternFlags/组合方式' },
  { id: 'HC-CN-ALTERNATION', severity: 'medium', title: '含中文候选词的 a|b 字符串 → config/rules 数组（由纯函数 join）' },
  { id: 'HC-CN-LIST', severity: 'medium', title: '中文候选词内联数组/Set（≥3 项）→ config/rules 数组' },
];
const RULE_BY_ID = Object.fromEntries(RULES.map(r => [r.id, r]));

function tokenRe(term) { return new RegExp(`(?<![A-Za-z0-9_])${escapeRe(term)}(?![A-Za-z0-9_])`, 'g'); }

function scanFile(abs, rel, L, opt) {
  const findings = [];
  const exempt = [];
  let raw, src;
  try { raw = fs.readFileSync(abs, 'utf8'); } catch (e) { return { findings, exempt }; }
  src = stripComments(raw);
  const rawLines = raw.split(/\r?\n/);
  const lines = src.split(/\r?\n/);
  const add = (rule, lineNo, excerpt) => {
    if (!RULE_BY_ID[rule]) return;
    const ex = stripTrailing(String(excerpt || '').trim());
    findings.push({ rule, severity: RULE_BY_ID[rule].severity, file: rel, line: lineNo, excerpt: ex.length > opt.maxExcerpt ? ex.slice(0, opt.maxExcerpt) + '…' : ex });
  };

  // 0) 存量 allow 标注
  for (let i = 0; i < rawLines.length; i++) {
    if (/hardcode-guard:\s*allow/.test(rawLines[i])) exempt.push({ file: rel, line: i + 1, note: stripTrailing(rawLines[i].trim()).slice(0, opt.maxExcerpt + 30) });
  }

  // 词表类：逐行 token / contains
  const termRules = [
    ['HC-PROJECT-ID', L.projectIds.map(tokenRe)],
    ['HC-BOOK-KEY', L.bookKeys.map(k => new RegExp(`(?<![A-Za-z0-9_])${escapeRe(k)}(?![A-Za-z0-9_])`, 'g'))],
    ['HC-PROJECT-NAME', null],
    ['HC-ORG-OR-PERSON', null],
    ['HC-SUBJECT-CODE', L.subjectCodes.map(tokenRe)],
  ];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (rawLines[i].includes('hardcode-guard: allow')) continue;
    for (const [rule, res] of termRules) {
      if (res) {
        if (res.some(re => { re.lastIndex = 0; return re.test(line); })) add(rule, i + 1, rawLines[i]);
      } else if (rule === 'HC-PROJECT-NAME') {
        if (L.projectNames.some(t => t && line.includes(t))) add(rule, i + 1, rawLines[i]);
      } else if (rule === 'HC-ORG-OR-PERSON') {
        if (L.orgTerms.some(t => t && line.includes(t))) add(rule, i + 1, rawLines[i]);
      }
    }
    // NCC id
    const idm = line.match(/\bID\d{4}\b/);
    if (idm && L.nccIds.includes(idm[0])) add('HC-NCC-ID', i + 1, rawLines[i]);
  }

  // 状态码：单行比较 / includes / case / 单行数组
  const SW = L.statusWords;
  if (SW.length) {
    const alt = SW.map(escapeRe).join('|');
    const cmp = new RegExp(`(?:===|!==|==|!=|case)\\s*(['"\`])(?:${alt})\\1|(['"\`])(?:${alt})\\2\\s*(?:===|!==|==|!=)`);
    const coll = new RegExp(`\\.(?:includes|has|indexOf)\\(\\s*(['"\`])(?:${alt})\\1\\s*\\)`);
    const qword = new RegExp(`(['"\`])(?:${alt})\\1`, 'g');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || rawLines[i].includes('hardcode-guard: allow')) continue;
      if (cmp.test(line) || coll.test(line)) { add('HC-STATUS-LITERAL', i + 1, rawLines[i]); continue; }
      const ms = line.match(qword);
      if (ms && ms.length >= 2) add('HC-STATUS-LITERAL', i + 1, rawLines[i]);
    }
    // 跨行数组/Set：一个 [...] 区域里 ≥2 个状态词
    const lineAt = idx => src.slice(0, idx).split('\n').length;
    const arrRe = /\[[^\[\]{}]{0,900}\]/g;
    let m;
    while ((m = arrRe.exec(src))) {
      const words = m[0].match(qword) || [];
      const distinct = new Set(words.map(w => w.slice(1, -1)));
      if (distinct.size >= 2) {
        const ln = lineAt(m.index);
        if (!rawLines[ln - 1] || !rawLines[ln - 1].includes('hardcode-guard: allow')) add('HC-STATUS-LITERAL', ln, rawLines[ln - 1]);
      }
    }
  }

  // 疑似未登记科目码：startsWith('1234')、LIKE '1234%'、code: '1234'、含数字候选的正则
  {
    const known = new Set(L.subjectCodes);
    const isYearLike = v => /^(19|20)\d{2}(0[1-9]|1[0-2])?(\d{2})?$/.test(v);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || rawLines[i].includes('hardcode-guard: allow')) continue;
      const cands = new Set();
      let m;
      const sRe = /\.startsWith\(\s*(['"])(\d{4,})\1\s*\)/g;
      while ((m = sRe.exec(line))) cands.add(m[2]);
      const likeRe = /LIKE\s+['"](\d{4,})%['"]/gi;
      while ((m = likeRe.exec(line))) cands.add(m[1]);
      const codeRe = /\bcode\s*:\s*(['"])(\d{4,})\1/g;
      while ((m = codeRe.exec(line))) cands.add(m[2]);
      const reLit = /\/[^/\n]{1,160}\/[gimsuy]*/g;
      while ((m = reLit.exec(line))) {
        if (!/[\^|]/.test(m[0])) continue;
        for (const d of m[0].match(/\b\d{4,}\b/g) || []) cands.add(d);
      }
      const odd = [...cands].filter(v => !known.has(v) && !isYearLike(v));
      if (odd.length) add('HC-SUBJECT-UNLISTED', i + 1, rawLines[i]);
    }
  }

  // 中文正则 / 中文 alternation：逐行
  const regexLit = /\/[^/\n]{1,200}\/[gimsuy]*/g;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (rawLines[i].includes('hardcode-guard: allow')) continue;
    let m;
    regexLit.lastIndex = 0;
    while ((m = regexLit.exec(line))) {
      const lit = m[0];
      if (!/[\u3400-\u9fff]/.test(lit)) continue;
      if (!/[|[\]]/.test(lit)) continue;
      const before = line[m.index - 1];
      if (before && /[A-Za-z0-9_$\u3400-\u9fff]/.test(before)) continue; // 更像路径/注释残片
      add('HC-CN-REGEX', i + 1, rawLines[i]);
      break;
    }
    // 字符串里的中文 alternation：'甲|乙' 或 `甲|乙`
    const strLit = /(['"`])((?:\\.|(?!\1)[^\\\n]){1,300})\1/g;
    while ((m = strLit.exec(line))) {
      const body = m[2];
      if (!/[\u3400-\u9fff]/.test(body)) continue;
      if (/[\u3400-\u9fff][^|]*\|[^|]*[\u3400-\u9fff]/.test(body)) { add('HC-CN-ALTERNATION', i + 1, rawLines[i]); break; }
    }
  }

  // 中文清单：数组字面量里 ≥3 个含中文的引号字符串
  {
    const lineAt = idx => src.slice(0, idx).split('\n').length;
    const arrRe = /\[[^\[\]{}]{0,1200}\]/g;
    let m;
    while ((m = arrRe.exec(src))) {
      const region = m[0];
      const strs = region.match(/(['"`])(?:\\.|(?!\1)[^\\\n]){1,200}\1/g) || [];
      const cjk = strs.filter(x => /[\u3400-\u9fff]/.test(x));
      if (cjk.length >= 3) {
        const ln = lineAt(m.index);
        if (!rawLines[ln - 1] || !rawLines[ln - 1].includes('hardcode-guard: allow')) add('HC-CN-LIST', ln, rawLines[ln - 1]);
      }
    }
  }
  return { findings, exempt };
}

/* ───────────────────────── 主流程 ───────────────────────── */
function main() {
  let opt;
  try { opt = parseArgs(process.argv.slice(2)); } catch (e) { console.error(String(e.message || e)); return 2; }
  if (opt.help) { console.log(HELP); return 0; }
  const L = buildLexicon();
  const roots = opt.roots.map(r => {
    const abs = path.isAbsolute(r) ? r : path.join(APP, r);
    return { given: r, abs };
  });
  const files = [];
  const missing = [];
  for (const r of roots) {
    const got = [];
    listFiles(r.abs, got);
    if (!got.length) missing.push(r.given);
    files.push(...got);
  }
  const uniqFiles = [...new Set(files.map(f => path.resolve(f)))].sort();

  const all = []; const allExempt = [];
  for (const abs of uniqFiles) {
    let rel = path.relative(APP, abs).replace(/\\/g, '/');
    if (rel.startsWith('..')) rel = abs.replace(/\\/g, '/');
    const r = scanFile(abs, rel, L, opt);
    all.push(...r.findings);
    allExempt.push(...r.exempt);
  }
  let findings = all;
  if (opt.rules) findings = findings.filter(f => opt.rules.includes(f.rule));
  if (opt.severities) findings = findings.filter(f => opt.severities.includes(f.severity));

  const sevRank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => (sevRank[a.severity] - sevRank[b.severity]) || a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));

  const byRule = {}; const byDir = {}; const byFile = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] || 0) + 1;
    const d = f.file.split('/').slice(0, 2).join('/');
    byDir[d] = (byDir[d] || 0) + 1;
    byFile[f.file] = (byFile[f.file] || 0) + 1;
  }
  const summary = {
    scanned: uniqFiles.length,
    roots: roots.map(r => r.given),
    findings: findings.length,
    high: findings.filter(f => f.severity === 'high').length,
    medium: findings.filter(f => f.severity === 'medium').length,
    byRule, byDir,
    topFiles: Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([file, n]) => ({ file, n })),
    exemptLines: allExempt.length,
    lexicon: {
      projectIds: L.projectIds, bookKeys: L.bookKeys, projectNames: L.projectNames, orgTerms: L.orgTerms,
      nccIds: L.nccIds, subjectCodes: L.subjectCodes, statusWords: L.statusWords,
    },
    missingRoots: missing,
    lexiconErrors: L.errors,
  };

  if (opt.json) {
    console.log(JSON.stringify({ summary, findings, ...(opt.exempt ? { exempt: allExempt } : {}) }, null, 2));
    return 0;
  }
  console.log('── 硬编码存量扫描（只读，启发式）──');
  console.log(`扫描文件 ${uniqFiles.length} 个；目录：${roots.map(r => r.given).join(', ')}`);
  if (missing.length) console.log(`⚠ 目录不存在或无匹配源码：${missing.join(', ')}`);
  if (L.errors.length) console.log(`⚠ 词表：${L.errors.join('；')}`);
  console.log(`词表规模：项目号 ${L.projectIds.length}｜账簿 key ${L.bookKeys.length}｜项目名 ${L.projectNames.length}｜单位/人名 ${L.orgTerms.length}｜ID ${L.nccIds.length}｜科目码 ${L.subjectCodes.length}｜状态词 ${L.statusWords.length}`);
  console.log(`命中 ${findings.length} 条（high ${summary.high} / medium ${summary.medium}）；hardcode-guard: allow 存量 ${allExempt.length} 行`);
  console.log('按规则：' + Object.entries(byRule).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join('  '));
  console.log('');
  let lastSev = null;
  for (const f of findings) {
    if (f.severity !== lastSev) { console.log(`\n══ ${f.severity === 'high' ? '高' : f.severity === 'medium' ? '中' : '低'}优先级（${f.severity}） ══`); lastSev = f.severity; }
    console.log(`[${f.rule}] ${f.file}:${f.line}`);
    console.log(`    ${f.excerpt}`);
  }
  if (opt.exempt) {
    console.log('\n══ 存量 hardcode-guard: allow 标注 ══');
    for (const e of allExempt) console.log(`${e.file}:${e.line}\n    ${e.note}`);
  }
  console.log('\n规则说明：');
  for (const r of RULES) if (!opt.rules || opt.rules.includes(r.id)) console.log(`  ${r.id}（${r.severity}）${r.title}`);
  return 0;
}

if (require.main === module) {
  try { process.exit(main()); }
  catch (e) { console.error('扫描执行失败：' + (e && e.stack || e)); process.exit(2); }
}
module.exports = { main, stripComments, buildLexicon, RULES };
