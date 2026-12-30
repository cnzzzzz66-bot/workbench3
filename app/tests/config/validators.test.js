'use strict';
/**
 * configValidators DB-free 正反例（issue #26 第 2 点）
 *   cd app && node --disable-warning=ExperimentalWarning --test-isolation=none --test tests/config/validators.test.js
 * 正例：真实配置（公开仓库内 JSON）跑各域代表 validator 不抛错。
 * 反例：在 structuredClone 的副本上改坏一条用户裁决，对应 req(...) 必须抛 ConfigError。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const conf = require('../../backend/app/config');
const core = require('../../backend/app/configValidators/core');
const invoice = require('../../backend/app/configValidators/invoice');
const finance = require('../../backend/app/configValidators/finance');
const voucher = require('../../backend/app/configValidators/voucher');
const oa = require('../../backend/app/configValidators/oa');
const { realCfg, cloneCfg } = require('../helpers/config');

test('真实配置通过 validateBase / validateP2 全部启动校验', () => {
  const cfg = realCfg();
  assert.doesNotThrow(() => conf.validate(cfg));
  assert.equal(cfg.rules.closure.toleranceCents, 0);
  assert.equal(cfg.app.thresholds.amountToleranceCents, 0);
});

test('正例：core/invoice/finance/voucher/oa 各域代表 validator 在真实配置上不抛错', () => {
  const cfg = realCfg();
  const cases = [
    ['core.app', () => core.app(cfg)],
    ['invoice.p2D2', () => invoice.p2D2(cfg)],
    ['finance.p2Tolerance', () => finance.p2Tolerance(cfg)],
    ['voucher.p2D6Loan', () => voucher.p2D6Loan(cfg)],
    ['oa.p2StatusExempt', () => oa.p2StatusExempt(cfg)],
  ];
  for (const [name, fn] of cases) assert.doesNotThrow(fn, name);
});

test('反例 core.app：金额容差改成 1 分被拦下', () => {
  const bad = cloneCfg();
  bad.app.thresholds.amountToleranceCents = 1;
  assert.throws(() => core.app(bad), /金额容差必须为 0/);
});

test('反例 invoice.p2D2：把 04（普票）列为可抵扣被拦下', () => {
  const bad = cloneCfg();
  bad.rules.deduction.deductibleTypes.push('04');
  assert.throws(() => invoice.p2D2(bad), /D2/);
});

test('反例 finance.p2Tolerance：closure.toleranceCents 改成 1 分被拦下', () => {
  const bad = cloneCfg();
  bad.rules.closure.toleranceCents = 1;
  assert.throws(() => finance.p2Tolerance(bad), /零容差/);
});

test('反例 voucher.p2D6Loan：loan.thresholdCents 改成 0 被拦下', () => {
  const bad = cloneCfg();
  bad.rules.loan.thresholdCents = 0;
  assert.throws(() => voucher.p2D6Loan(bad), /thresholdCents/);
});

test('反例 oa.p2StatusExempt：exemptStates 塞入未终结状态被拦下', () => {
  const bad = cloneCfg();
  bad.rules.status.exemptStates.push('new');
  assert.throws(() => oa.p2StatusExempt(bad), /exemptStates/);
});

test('validateP2 反例：坏配置在整体校验入口同样失败（不是只在单条 validator 上）', () => {
  const bad = cloneCfg();
  bad.rules.closure.toleranceCents = 1;
  assert.throws(() => conf.validateP2(bad), /零容差/);
});
