'use strict';
/**
 * verdict —— 「需处理 / 已终结 / 阻断 / 不可判定」单一判定入口（纯函数、无 IO）。
 *   输入是已由 statusModel 组装好的 ctx（或带 chain 的凭证行），不做任何数据访问。
 *   枚举：done 已终结（已闭环/无需处理）| wait 需处理（等数据/等动作）| blocked 明确阻断 | unknown 不可判定
 *   口径全部来自 config/rules/status.json#states / #verdict；本文件不写死状态码。
 *
 *   issue #26 口径收敛：status.compute 仍是唯一的状态码生成器，verdict 只是它的投影；
 *   后端各读模型/聚合/前端只消费 verdict，不再各自拿状态码 / 进度步段 / labels.blocking 二次推断。
 */
const { need, needArr, needObj } = require('./_kit');

const VERSION = 'verdict-v1.0';
const W = 'status.json';
const VERDICTS = ['done', 'wait', 'blocked', 'unknown'];

function meta(ctx) { return (ctx && ctx.status && ctx.status.status) || null; }

/**
 * 单据 verdict。
 * @param {object} ctx statusModel.contexts 组装出的单个 ctx（需含 status.status / oa）
 * @param {object} R   cfg.rules
 * @returns {{verdict:'done'|'wait'|'blocked'|'unknown', code:string, status:string|null, group?:string, flags?:string[], version:string}}
 */
function ofDoc(ctx, R) {
  const code = meta(ctx);
  const states = (R && R.status && R.status.states) || {};
  const st = code ? states[code] : null;
  if (!st) return { verdict: 'unknown', code: 'unclassified_status', status: code, group: null, version: VERSION };
  const base = { status: code, group: st.group || null, version: VERSION };
  // 终态优先：已终结不挂任何原因/阻断标记（AGENTS.md 2026-12-23 不变量）
  if (st.group === 'done') return Object.assign(base, { verdict: 'done', code });
  const V = needObj(R, 'status.verdict', W);
  const blocking = new Set(needArr(R, 'status.verdict.blockingFlagCodes', W));
  const oa = (ctx && ctx.oa) || {};
  const flags = [];
  if (oa.amountUnsourced && !oa.amountNotRequired && R && R.oaAmount && blocking.has(R.oaAmount.blockCode)) flags.push(R.oaAmount.blockCode);
  if (Array.isArray(ctx && ctx.flags)) for (const f of ctx.flags) if (blocking.has(f) && !flags.includes(f)) flags.push(f);
  // 阻断标记优先于 wait：如 waiting_* 同时挂 oa_amount_unsourced（未终结的金额阻断单必须挂出，审计 C）
  if (flags.length) return Object.assign(base, { verdict: 'blocked', code: 'flag:' + flags[0], flags });
  const gv = (V.groupVerdict || {})[st.group] || need(R, 'status.verdict.unknownVerdict', W);
  if (gv === 'wait') {
    // 配置自相矛盾（pending 但 todo 不是 true）不得静默变成「无需处理」：显式 unknown 暴露出来。
    if (st.todo !== true) return Object.assign(base, { verdict: 'unknown', code: 'todo_flag_missing' });
    return Object.assign(base, { verdict: 'wait', code: (ctx && ctx.status && ctx.status.nextAction) || code });
  }
  if (gv === 'blocked') return Object.assign(base, { verdict: 'blocked', code: 'status:' + code });
  if (VERDICTS.includes(gv)) return Object.assign(base, { verdict: gv, code: gv });
  return Object.assign(base, { verdict: need(R, 'status.verdict.unknownVerdict', W), code: 'invalid_group_verdict' });
}

/**
 * 凭证 verdict。行需带 chain（形状同 voucherQuery#chainOf 的返回值）。
 * @param {object} row { chain: {closed, block, closing, manualClosed} }
 * @param {object} R   cfg.rules
 */
function ofVoucher(row, R) {
  const ch = row && row.chain;
  if (!ch || typeof ch !== 'object') return { verdict: 'unknown', code: 'no_chain', version: VERSION };
  if (ch.closed === true) {
    return { verdict: 'done', code: ch.closing ? 'closing' : (ch.manualClosed ? 'manual_closed' : 'closed'), version: VERSION };
  }
  const map = needObj(R, 'status.verdict.chainBlockVerdict', W);
  const v = Object.prototype.hasOwnProperty.call(map, ch.block) ? map[ch.block] : need(R, 'status.verdict.unknownVerdict', W);
  return { verdict: VERDICTS.includes(v) ? v : need(R, 'status.verdict.unknownVerdict', W), code: 'chain:' + (ch.block || 'unknown'), block: ch.block || null, version: VERSION };
}

module.exports = { VERSION, VERDICTS, ofDoc, ofVoucher };
