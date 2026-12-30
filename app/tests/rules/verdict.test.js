'use strict';
/**
 * issue #26 口径收敛 · verdict 单一判定入口 回归测试（DB-free，clone 后可直接跑）
 *   cd app && node --disable-warning=ExperimentalWarning --test tests/rules/verdict.test.js
 *   （受限沙箱/无子进程环境用 --test-isolation=none）
 *
 * 覆盖：verdict.ofDoc 全状态矩阵 / 阻断标记优先 / 未知不沉默 / 新增 pending 状态 / verdict.ofVoucher /
 *       前端 steps.js 的 chain.closed 与 needOfRow(verdict) / 配置 validator 正反例。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP = path.resolve(__dirname, '..', '..');
const conf = require(path.join(APP, 'backend/app/config.js'));
const N = require(path.join(APP, 'backend/domain/rules'));
const { p2Verdict } = require(path.join(APP, 'backend/app/configValidators/oa.js'));
const { realCfg, cloneCfg, realR, cloneR } = require('../helpers/config.js');

const stepsUrl = pathToFileURL(path.join(APP, 'frontend/src/lib/steps.js')).href;
const importSteps = () => import(stepsUrl);

test('config.load() 通过全部启动校验（含 status.json#verdict）', () => {
  const cfg = realCfg();
  assert.equal(cfg.rules.status.verdict.version, 'verdict-v1.0');
  assert.equal(cfg.rules.status.verdict.groupVerdict.done, 'done');
});

test('ofDoc 覆盖全部状态：done → done，pending → wait，exception → blocked', () => {
  const R = realR();
  const exp = { done: 'done', pending: 'wait', exception: 'blocked' };
  for (const [code, meta] of Object.entries(R.status.states)) {
    const v = N.verdict.ofDoc({ status: { status: code, nextAction: 'next' }, oa: {} }, R);
    assert.equal(v.verdict, exp[meta.group], `${code} (${meta.group})`);
  }
});

test('ofDoc 阻断标记优先于 wait，且终态不挂阻断标记（done 优先）', () => {
  const R = realR();
  const flagged = N.verdict.ofDoc({ status: { status: 'waiting_invoice', nextAction: 'ask_employee' }, oa: { amountUnsourced: true } }, R);
  assert.equal(flagged.verdict, 'blocked');
  assert.equal(flagged.code, `flag:${R.oaAmount.blockCode}`);
  assert.deepEqual(flagged.flags, [R.oaAmount.blockCode]);

  // 无需金额（notRequired）不阻断
  const notReq = N.verdict.ofDoc({ status: { status: 'waiting_invoice' }, oa: { amountUnsourced: true, amountNotRequired: true } }, R);
  assert.equal(notReq.verdict, 'wait');

  // 已终结优先于阻断标记：closed 上即使 amountUnsourced 也算 done
  const done = N.verdict.ofDoc({ status: { status: 'closed' }, oa: { amountUnsourced: true } }, R);
  assert.equal(done.verdict, 'done');
});

test('ofDoc 未知状态 / 缺 todo 的 pending → unknown（不静默当作无需处理）', () => {
  const R = realR();
  assert.equal(N.verdict.ofDoc({ status: { status: 'not_registered' } }, R).verdict, 'unknown');

  const R2 = cloneR();
  R2.status.states.waiting_x = { group: 'pending', todo: false };
  assert.equal(N.verdict.ofDoc({ status: { status: 'waiting_x' } }, R2).verdict, 'unknown');

  const R3 = cloneR();
  R3.status.states.waiting_x = { group: 'pending', todo: true };
  assert.equal(N.verdict.ofDoc({ status: { status: 'waiting_x' } }, R3).verdict, 'wait');
});

test('ofVoucher：closed → done（closing/manual_closed/closed），block → 配置映射，无 chain → unknown', () => {
  const R = realR();
  assert.equal(N.verdict.ofVoucher({ chain: { closed: true, block: null } }, R).verdict, 'done');
  assert.equal(N.verdict.ofVoucher({ chain: { closed: true, closing: { kind: 'x' } } }, R).code, 'closing');
  assert.equal(N.verdict.ofVoucher({ chain: { closed: true, manualClosed: { note: 'x' } } }, R).code, 'manual_closed');
  assert.equal(N.verdict.ofVoucher({ chain: { closed: false, block: 'invoice' } }, R).verdict, 'wait');
  assert.equal(N.verdict.ofVoucher({ chain: { closed: false, block: 'mislink' } }, R).verdict, 'blocked');
  assert.equal(N.verdict.ofVoucher({ chain: { closed: false, block: 'unknown_block' } }, R).verdict, 'unknown');
  assert.equal(N.verdict.ofVoucher({}, R).verdict, 'unknown');
});

test('前端 steps.js：chain.closed=true 的凭证三段全 done，needOfRow 返回 null（不再「未闭环」）', async () => {
  const S = await importSteps();
  const meta = realR().status.states;
  const manual = { closed: true, block: null, label: '已人工核实', manualClosed: { note: 'x' }, oa: false, oaExempt: false, yishui: false, writeback: false };
  assert.deepEqual(S.stepsOfRow({ chain: manual }, meta).map(x => x.state), ['done', 'done', 'done']);
  assert.equal(S.needOfRow({ chain: manual }, meta), null);
});

test('前端 needOfRow 优先消费 verdict：done→null, wait→wait, blocked→blocked, unknown→unknown', async () => {
  const S = await importSteps();
  assert.equal(S.needOfRow({ verdict: 'done' }), null);
  assert.equal(S.needOfRow({ verdict: 'wait' }), 'wait');
  assert.equal(S.needOfRow({ verdict: 'blocked' }), 'blocked');
  assert.equal(S.needOfRow({ verdict: 'unknown' }), 'unknown');
  // verdict 优先于旧 status 推断（老逻辑 closed 会被判 null；显式 wait 必须尊重后端）
  assert.equal(S.needOfRow({ status: 'closed', verdict: 'wait' }, realR().status.states), 'wait');
});

test('前端 needOfRow 旧 status 口径回归（无 verdict 时 legacy fallback 不变）', async () => {
  const S = await importSteps();
  const meta = realR().status.states;
  for (const [code, m] of Object.entries(meta)) {
    const want = m.group === 'done' ? null : (m.group === 'exception' ? 'blocked' : 'wait');
    assert.equal(S.needOfRow({ status: code }, meta), want, code);
  }
});

test('p2Verdict 正例：加载到的真实配置通过', () => {
  p2Verdict({ rules: realR() });
});

test('p2Verdict 反例：groupVerdict 缺组 / done 被改判 / blockingFlagCodes 非 blocking / chain 缺键', () => {
  const mk = () => ({ rules: cloneR() });
  const a = mk(); delete a.rules.status.verdict.groupVerdict.pending;
  assert.throws(() => p2Verdict(a), /groupVerdict/);

  const b = mk(); b.rules.status.verdict.groupVerdict.done = 'wait';
  assert.throws(() => p2Verdict(b), /groupVerdict\.done/);

  const c = mk(); c.rules.status.verdict.blockingFlagCodes.push('oa_amount_not_required');
  assert.throws(() => p2Verdict(c), /blockingFlagCodes/);

  const d = mk(); delete d.rules.status.verdict.chainBlockVerdict.mislink;
  assert.throws(() => p2Verdict(d), /chainBlockVerdict/);
});

test('validateP2 反例：done→wait 改判被启动校验拦下', () => {
  const bad = cloneCfg();
  bad.rules.status.verdict.groupVerdict.done = 'wait';
  assert.throws(() => conf.validateP2(bad), /groupVerdict\.done/);
});
