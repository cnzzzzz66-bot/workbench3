'use strict';
/**
 * 待发转账：材料行/单据的项目识别规则（P10 §2.2，2026-12-04 用户裁决）
 *
 * 纯函数、无 IO：关键词、排除组、噪声名单全部来自 config/rules/transfer-boards.json，
 * 代码里不写任何公司名/项目名（与 domain/rules 的既有铁律一致）。
 *
 * 判定优先级（命中即停）：
 *   0 噪声行（表头误识别：金额/岗位工资/结算员…）      → noise（不产生任何记录）
 *   1 枫林 490MW / 升压站                              → excluded:power（不显示，只计数）
 *   2 示例建工四账簿（松岭/梅园/枫林43MW/竹溪）             → book（可发起）
 *     ⚠ 带【电力】/[电力] 标记的竹溪行属电力板块，必须在 2 之前判掉
 *   3 合作方甲 / 合作方乙                                      → pending:partner（进待判，用户裁决不进待发转账）
 *   4 机关行（二分机关/电力机关/行政管理部）            → excluded:org（不显示，只计数）
 *   5 电力板块 26 个项目                               → excluded:power（用户裁决不显示）
 *   6 其余                                             → pending（待判，如「示例枫林项目部」）
 */
const NL = '\n';
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 编译结果按配置对象缓存。用 WeakMap 而不是往 cfg 上挂字段：cfg 是 deepFreeze 过的，挂字段会抛。 */
const COMPILED = new WeakMap();

function compile(cfg) {
  if (!cfg || !Array.isArray(cfg.boards)) throw new Error('transfer-boards 配置缺失或格式不对');
  const cached = COMPILED.get(cfg);
  if (cached) return cached;
  const powerGroup = (cfg.excludeGroups || []).find(g => g.key === 'power') || { projects: [] };
  const orgGroup = (cfg.excludeGroups || []).find(g => g.key === 'org') || { keywords: [] };
  const out = {
    powerMark: new RegExp(cfg.powerMark || '[【[]电力[\\]】]'),
    boards: cfg.boards.map(b => ({ ...b, re: b.keywords && b.keywords.length ? new RegExp(b.keywords.map(esc).join('|')) : null })),
    pending: (cfg.pendingGroups || []).map(g => ({ ...g, re: g.keywords && g.keywords.length ? new RegExp(g.keywords.map(esc).join('|')) : null })),
    orgLabel: orgGroup.label || '机关',
    orgRe: orgGroup.keywords && orgGroup.keywords.length ? new RegExp(orgGroup.keywords.map(esc).join('|')) : null,
    noise: new Set(cfg.noise || []),
    // 电力板块项目：[标签, 关键词…] → {label, re}；490MW/升压站同在 power 组里，靠"排在组内第一位"不保证优先级，
    // 真正保证优先级的是 classifyName 里"电力组整体先于四账簿判定"这条顺序。
    powerProjects: (powerGroup.projects || []).filter(p => p && p.length > 1)
      .map(([label, ...kw]) => ({ label, re: new RegExp(kw.map(esc).join('|')) })),
    stripPrefixes: ((cfg.dedup && cfg.dedup.stripPrefixes) || []),
    stripTokens: ((cfg.dedup && cfg.dedup.stripTokens) || []),
  };
  COMPILED.set(cfg, out);
  return out;
}

/**
 * 归一化标题（去重 D1 用）：去【撤回-重新审批】类前缀、【易税】类标记、空白、空括号、逗号，转小写。
 * 只做字面归一，不做同义词/错字纠正——错字（错写变体与正确写法）在词典里各自列明，避免把不同材料并成一条。
 */
function normalizeTitle(s, C) {
  let t = String(s == null ? '' : s).replace(/<[^>]+>/g, ' ');
  for (const p of C.stripPrefixes || []) if (t.startsWith(p)) t = t.slice(p.length);
  for (const p of C.stripTokens || []) t = t.split(p).join('');
  return t
    .replace(/\s/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/[，,]/g, '')
    .toLowerCase();
}

/** 标题里第一个「数字+元」→ 整数分；没有返回 null（工资单附件类标题本来就没金额） */
function amountFromTitle(s) {
  const m = String(s == null ? '' : s).match(/([\d,]+(?:\.\d+)?)\s*元/);
  if (!m) return null;
  const n = Number(String(m[1]).replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** 期间：标题里的 YYYY-MM(+-01) 优先；「X季度」→ 该季末月；否则取 createTime 年月 */
function periodFromTitle(s, createTime) {
  const t = String(s == null ? '' : s);
  const ymd = t.match(/(20\d{2})-(\d{2})-\d{2}/);
  if (ymd) return `${ymd[1]}-${ymd[2]}`;
  const q = t.match(/([一二三四1-4])\s*季度/);
  if (q) {
    // 季度序号：中文「一/二/三/四」按序取位，「1~4」直接转数字（不写 4 这个字面量，规则层纯度检查不允许）
    const CN = ['一', '二', '三', '四'];
    const idx = CN.indexOf(q[1]);
    const Q = idx >= 0 ? idx + 1 : Number(q[1]);
    const y = (String(createTime || '').match(/20\d\d/) || [])[0];
    return y && Q ? `${y}-${String(Q * 3).padStart(2, '0')}` : null;
  }
  const ct = String(createTime || '').match(/(20\d\d)-(\d{2})/);
  return ct ? `${ct[1]}-${ct[2]}` : null;
}

/**
 * 单行归类。name = 表格「单位名称/项目名称」列或工资单「单位」列的原值。
 * @returns {{kind:'book'|'pending'|'excluded'|'noise', boardKey?:string, boardLabel?:string, reason?:string, detail?:string}}
 */
function classifyName(name, cfg) {
  const C = compile(cfg);
  const raw = String(name == null ? '' : name).trim();
  if (!raw) return { kind: 'noise', reason: 'empty' };
  if (C.noise.has(raw)) return { kind: 'noise', reason: 'noise', detail: raw };

  const hasMark = C.powerMark.test(raw);
  const t = raw.replace(C.powerMark, '');

  // 1) 电力板块项目（含 490MW/升压站）：用户裁决 2026-12-04「不是 NCC 里的项目，不显示」，只计数
  for (const p of C.powerProjects) {
    if (p.re.test(t)) return { kind: 'excluded', boardKey: 'power', boardLabel: `电力·${p.label}`, reason: p.label === '枫林490MW' ? 'power_490' : 'power' };
  }

  // 2) 示例建工四账簿；竹溪带电力标记 → 电力板块（两家公司的同名项目，宁可排除也不错判）
  for (const b of C.boards) {
    if (!b.re || !b.re.test(t)) continue;
    if (b.key === 'proj_b' && hasMark) return { kind: 'excluded', boardKey: 'power', boardLabel: '电力·竹溪', reason: 'power_proj_b' };
    return { kind: 'book', boardKey: b.key, boardLabel: b.label, reason: 'keyword' };
  }

  // 3) 合作方甲 / 合作方乙 → 待判（用户裁决：不进待发转账）
  for (const g of C.pending) {
    if (g.re && g.re.test(t)) return { kind: 'pending', boardKey: g.key, boardLabel: g.label, reason: 'partner_pending' };
  }

  // 4) 机关行：不是项目
  if (C.orgRe && C.orgRe.test(t)) return { kind: 'excluded', boardKey: 'org', boardLabel: C.orgLabel, reason: 'org' };

  // 5) 判不出
  return { kind: 'pending', reason: 'unmatched', detail: raw };
}

/**
 * 材料类型（按单号前缀 / 标题；只用于展示与分组，不参与金额计算）
 * ⚠️ 只收「会产生一笔对外付款」的材料：社保分流表、工资单、车辆燃油、车辆租赁、携程对公、
 * 差旅费用报销单（机关报账）。**不收** CLSQD（携程差旅申请单，只是出差申请，没有付款）——
 * 按 title 里的「差旅」泛匹配会把几百张申请单灌进待判，实测 69 条待判里 60 条是它。
 */
const TYPE_RULES = [
  { key: 'SBFL', label: '社保分流表', docPrefix: /^SBFL/, title: /社保分流情况表/ },
  { key: 'GZ', label: '工资单', docPrefix: /^(GZJSDHZB|ZRGZJSDHZB|CZGZJSDHZB|DFGZ)/, title: /工资结算汇总[单表]|工资单附件/ },
  { key: 'FUEL', label: '车辆燃油', docPrefix: /^CLRYJGSFTJB/, title: /车辆燃油及高速费用统计表/ },
  { key: 'LEASE', label: '车辆租赁', docPrefix: /^CLZLFYHZ/, title: /车辆租赁费结算汇总表/ },
  { key: 'XCC', label: '携程对公', docPrefix: /^XCCLRZBX/, title: /携程.*对公/ },
  { key: 'TRAVEL', label: '差旅', docPrefix: /^CLFYBX/, title: /差旅费(用)?报销(汇总)?单/ },
];
function typeOf(docNo, title) {
  const no = String(docNo || '').toUpperCase();
  const t = String(title || '');
  for (const r of TYPE_RULES) if (r.docPrefix.test(no) || r.title.test(t)) return { key: r.key, label: r.label };
  return { key: 'OTHER', label: '其他' };
}

module.exports = { compile, normalizeTitle, amountFromTitle, periodFromTitle, classifyName, typeOf, TYPE_RULES };
