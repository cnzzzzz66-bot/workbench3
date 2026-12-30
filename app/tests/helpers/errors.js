'use strict';
/**
 * 断言助手：校验抛出的错误类型 + 文案片段。
 *   - 配置校验器缺配置/违背裁决 → ConfigError
 *   - 规则层缺配置 → RuleConfigError；输入金额非整数分等 → RuleInputError
 */
const assert = require('node:assert/strict');
const { ConfigError } = require('../../backend/app/configValidators/_util');
const { RuleConfigError, RuleInputError } = require('../../backend/domain/rules/_kit');

function makeThrower(ErrorClass, label) {
  return function throws(fn, pattern) {
    assert.throws(fn, (err) => {
      assert.ok(err instanceof ErrorClass,
        `期望 ${label}，实际 ${err && err.name}: ${err && err.message}`);
      if (pattern !== undefined) assert.match(err.message, pattern);
      return true;
    });
  };
}

module.exports = {
  throwsConfig: makeThrower(ConfigError, 'ConfigError'),
  throwsRuleConfig: makeThrower(RuleConfigError, 'RuleConfigError'),
  throwsRuleInput: makeThrower(RuleInputError, 'RuleInputError'),
};
