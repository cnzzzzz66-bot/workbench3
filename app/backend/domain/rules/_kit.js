'use strict';
/**
 * 规则层公用小工具（纯函数，无 IO）
 *
 * 铁律（2026-11-25 用户裁决）：
 *   1. 金额一律整数分，比较一律严格相等（容差 0），差异 > 0 即转人工；
 *   2. 口径全部来自已校验的配置（cfg.rules / cfg.templates），缺配置直接抛 RuleConfigError，不兜底；
 *   3. 代码里不写科目码、状态码、人名、公司名、比例、阈值。
 */

class RuleConfigError extends Error {
  constructor(m) { super(m); this.name = 'RuleConfigError'; }
}
class RuleInputError extends Error {
  constructor(m) { super(m); this.name = 'RuleInputError'; }
}

/** 按 a.b.c 取配置；缺失（undefined）即抛错。null 视为“显式配置为空”，原样返回 */
function need(obj, dotted, where) {
  let cur = obj;
  for (const k of String(dotted).split('.')) {
    if (cur == null || typeof cur !== 'object' || !(k in cur) || cur[k] === undefined) {
      throw new RuleConfigError(`缺少配置 ${where ? where + ':' : ''}${dotted}`);
    }
    cur = cur[k];
  }
  return cur;
}
function needArr(obj, dotted, where) {
  const v = need(obj, dotted, where);
  if (!Array.isArray(v)) throw new RuleConfigError(`配置 ${where ? where + ':' : ''}${dotted} 必须为数组`);
  return v;
}
function needObj(obj, dotted, where) {
  const v = need(obj, dotted, where);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RuleConfigError(`配置 ${where ? where + ':' : ''}${dotted} 必须为对象`);
  return v;
}
function needStr(obj, dotted, where) {
  const v = need(obj, dotted, where);
  if (typeof v !== 'string') throw new RuleConfigError(`配置 ${where ? where + ':' : ''}${dotted} 必须为字符串`);
  return v;
}
function needInt(obj, dotted, where) {
  const v = need(obj, dotted, where);
  if (!Number.isInteger(v)) throw new RuleConfigError(`配置 ${where ? where + ':' : ''}${dotted} 必须为整数`);
  return v;
}

const RE_CACHE = new Map();
/** 配置里的正则（字符串）→ RegExp，带缓存 */
function re(pattern, flags = '') {
  if (pattern instanceof RegExp) return pattern;
  if (typeof pattern !== 'string' || !pattern) throw new RuleConfigError(`正则配置为空`);
  const key = flags + '\x01' + pattern;
  if (!RE_CACHE.has(key)) RE_CACHE.set(key, new RegExp(pattern, flags));
  return RE_CACHE.get(key);
}

/** 金额必须是整数分；null/undefined 原样返回 null；其余非整数直接抛错 */
function cents(v, what) {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'string' && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (!Number.isInteger(n)) throw new RuleInputError(`${what || '金额'} 必须是整数分，收到 ${JSON.stringify(v)}`);
  return n;
}
/** 严格相等比较（容差 0）。任一为 null → equal=null（无法判定）*/
function cmp(a, b) {
  if (a == null || b == null) return { equal: null, diff: null };
  const d = cents(a) - cents(b);
  return { equal: d === 0, diff: d };
}
function sum(list, fn) { return list.reduce((s, x) => s + (cents(fn(x)) || 0), 0); }

/** 模板替换：{name} → vars[name]；缺变量抛错（避免静默拼出半截摘要） */
function fmt(tpl, vars) {
  if (typeof tpl !== 'string') throw new RuleConfigError('摘要模板必须为字符串');
  const out = tpl.replace(/\{(\w+)\}/g, (_, k) => {
    if (!(k in vars) || vars[k] == null) throw new RuleInputError(`摘要模板变量 ${k} 缺失`);
    return String(vars[k]);
  });
  // 2026-12-08：OA 字段常带首尾/连续空格（申请人姓名前后带空格时），直接拼就是「付 某某 报销…」，
  //   NCC 凭证维护里会原样显示这些空格。摘要统一规范化：压缩连续空白 → 去首尾 → 删中文之间的空格。
  //   只处理空白，不改任何取值口径；英文/数字之间的空格保留（如「-示例金租」不受影响）。
  return out
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '$1');
}

/** 金额单位换算：分 ↔ 元（单位换算常量，不是业务口径） */
const CENTS_PER_YUAN = 100;
/** 摘要用金额：整数不带小数、不带千分位（F-222） */
function yuanText(c) {
  const v = cents(c, '金额') || 0;
  const neg = v < 0;
  const a = Math.abs(v);
  const y = Math.floor(a / CENTS_PER_YUAN);
  const f = a % CENTS_PER_YUAN;
  return (neg ? '-' : '') + (f === 0 ? String(y) : `${y}.${String(f).padStart(2, '0')}`);
}
/** 两位小数展示 */
function yuan2(c) {
  const v = cents(c, '金额') || 0;
  const neg = v < 0;
  const a = Math.abs(v);
  return `${neg ? '-' : ''}${Math.floor(a / CENTS_PER_YUAN)}.${String(a % CENTS_PER_YUAN).padStart(2, '0')}`;
}
/** 字符串金额 → 整数分（基于字符串解析，不走浮点）。解析不了返回 null */
function parseCents(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    raw = String(raw);
  }
  const s = String(raw).replace(/[,，\s元¥￥]/g, '');
  const m = s.match(/^(-)?(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const frac = (m[3] || '').padEnd(2, '0');
  const v = Number(m[2]) * CENTS_PER_YUAN + Number(frac || 0);
  return m[1] ? -v : v;
}

const uniq = (arr) => [...new Set(arr.filter(x => x !== null && x !== undefined && x !== ''))];
const str = (v) => (v === null || v === undefined ? '' : String(v)).trim();
const startsAny = (s, list) => list.some(p => p && String(s).startsWith(p));
const includesAny = (s, list) => list.some(p => p && String(s).includes(p));

module.exports = {
  RuleConfigError, RuleInputError,
  need, needArr, needObj, needStr, needInt, re,
  cents, cmp, sum, fmt, yuanText, yuan2, parseCents, CENTS_PER_YUAN,
  uniq, str, startsAny, includesAny,
};
