'use strict';
/**
 * 每日同步结果定性（2026-12-20，阶段 0 · A1/A2）
 *
 * 把 runDailySync 的原始返回归一成四态，供调度器（退避/不重试）与前端（三灯/结果框）共用：
 *   ok       选中的源全部成功
 *   partial  有源成功、有源失败 —— 页面不能显示为"全绿"，但今天不用再重跑
 *   blocked  一个源都没跑起来，且原因全是"环境未就绪"（Chrome 9222 没开 / 没登录 / 未连内网）
 *            —— 不算失败、不自动重试；等用户点「我已就绪，立即重试」或次日 cron
 *   failed   有源跑了但全失败（真失败，按退避重试）
 *
 * 纯函数、无 IO，便于单测直接覆盖。
 */

const LABELS = { oa: 'OA', yishui: '易税', ncc: 'NCC' };
const PRECHECK_RE = /前置检查未通过/;

/** 单条错误是否属于「前置检查未通过」（环境未就绪），而不是业务失败 */
function isPrecheckError(e) {
  if (!e) return false;
  if (e.code === 'OFFLINE_REQUIRED' || e.code === 'SKIPPED') return true;
  if (PRECHECK_RE.test(String(e.message || ''))) return true;
  // 同步入口在预检阶段就把不可达的源记为 ms=0 的 AUTH_EXPIRED
  if (e.code === 'AUTH_EXPIRED' && e.ms === 0) return true;
  return false;
}

/** 从错误列表推出「哪类环境没就绪」：chrome（本机调试 Chrome / 登录态）或 intranet（内网） */
function envOf(errors) {
  const env = new Set();
  for (const e of errors || []) {
    const msg = String((e && e.message) || '');
    if (e && e.source === 'ncc') env.add('intranet');
    else if (e && (e.source === 'oa' || e.source === 'yishui')) env.add('chrome');
    else if (/NCC/.test(msg)) env.add('intranet');
    else if (/OA|易税/.test(msg)) env.add('chrome');
  }
  return [...env];
}

function envText(env) {
  const list = env || [];
  const parts = [];
  if (list.includes('chrome')) parts.push('本机 Chrome 未开或未登录 OA / 易税');
  if (list.includes('intranet')) parts.push('未连内网（办公WiFi 或 VPN）');
  return parts.join('；') || '运行环境未就绪';
}

/**
 * @param {{results?:object, errors?:Array, elapsedMs?:number}} out syncDaily.daily() 的正常返回
 * @returns {{status:'ok'|'partial'|'blocked'|'failed', warn:string|null, notice:string|null, env:string[], failed:Array, skipped:Array}}
 */
function classifyOutcome(out) {
  const results = (out && out.results) || {};
  const errors = Array.isArray(out && out.errors) ? out.errors : [];
  const ran = Object.keys(results).length;
  const brief = e => ({ source: e.source || null, label: e.label || LABELS[e.source] || e.source || null, code: e.code || null, message: String(e.message || '').slice(0, 300) });
  if (!ran) {
    const pre = errors.length > 0 && errors.every(isPrecheckError);
    if (pre) {
      const env = envOf(errors);
      return { status: 'blocked', warn: null, notice: `环境未就绪：${envText(env)}`, env, failed: [], skipped: errors.map(brief) };
    }
    return { status: 'failed', warn: errors.length ? `${errors.length} 个数据源失败` : '同步未成功', notice: null, env: [], failed: errors.map(brief), skipped: [] };
  }
  const failed = errors.filter(e => !isPrecheckError(e));
  const skipped = errors.filter(isPrecheckError);
  if (failed.length) {
    return { status: 'partial', warn: `${failed.length} 个数据源失败`, notice: skipped.length ? `${skipped.length} 个数据源环境未就绪，本轮已跳过` : null, env: envOf(skipped), failed: failed.map(brief), skipped: skipped.map(brief) };
  }
  if (skipped.length) {
    const env = envOf(skipped);
    return { status: 'partial', warn: `${skipped.length} 个数据源未就绪，本轮已跳过`, notice: `环境未就绪：${envText(env)}`, env, failed: [], skipped: skipped.map(brief) };
  }
  return { status: 'ok', warn: null, notice: null, env: [], failed: [], skipped: [] };
}

/**
 * syncDaily.daily() 在一个源都没跑起来时直接抛 SYNC_FAILED；消息里带「前置检查未通过」= 环境未就绪。
 * 返回 {blocked, env, notice, errors}；不是环境问题返回 {blocked:false}。
 */
function classifyThrown(e) {
  const msg = String((e && e.message) || '');
  if (!PRECHECK_RE.test(msg)) return { blocked: false };
  const env = new Set();
  if (/NCC\s*前置检查未通过/.test(msg)) env.add('intranet');
  if (/(OA|易税)\s*前置检查未通过/.test(msg)) env.add('chrome');
  const list = env.size ? [...env] : (msg.includes('NCC') ? ['intranet'] : ['chrome']);
  return {
    blocked: true,
    env: list,
    notice: `环境未就绪：${envText(list)}`,
    errors: (e && e.blockers) || [],
    reason: msg.slice(0, 300),
  };
}

module.exports = { LABELS, isPrecheckError, envOf, envText, classifyOutcome, classifyThrown };
