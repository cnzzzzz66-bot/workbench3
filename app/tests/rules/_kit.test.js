'use strict';
// 规则层公用小工具 _kit.js：纯函数、无 IO。
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const kit = require('../../backend/domain/rules/_kit');
const { throwsRuleConfig, throwsRuleInput } = require('../helpers/errors');

const {
  RuleConfigError, RuleInputError,
  need, needArr, needObj, needStr, needInt, re,
  cents, cmp, sum, fmt, yuanText, yuan2, parseCents, CENTS_PER_YUAN,
  uniq, str, startsAny, includesAny,
} = kit;

describe('错误类型', () => {
  test('RuleConfigError / RuleInputError 是带 name 的 Error 子类，互不混淆', () => {
    const a = new RuleConfigError('缺配置');
    const b = new RuleInputError('金额不对');
    assert.ok(a instanceof Error);
    assert.ok(b instanceof Error);
    assert.equal(a.name, 'RuleConfigError');
    assert.equal(b.name, 'RuleInputError');
    assert.equal(a.message, '缺配置');
    assert.equal(b.message, '金额不对');
    assert.ok(!(a instanceof RuleInputError));
    assert.ok(!(b instanceof RuleConfigError));
  });
});

describe('need / needArr / needObj / needStr / needInt', () => {
  test('need 按 a.b.c 取值，显式 null 原样返回（不兜底）', () => {
    assert.equal(need({ a: { b: { c: 0 } } }, 'a.b.c', 'w'), 0);
    assert.equal(need({ a: { b: null } }, 'a.b', 'w'), null);
    assert.equal(need({ a: { b: false } }, 'a.b'), false);
    assert.equal(need({ a: { b: '' } }, 'a.b'), '');
  });

  test('need 缺键 / 中间为 null / 值为 undefined 都抛 RuleConfigError，并带 where 与完整路径', () => {
    throwsRuleConfig(() => need({ a: {} }, 'a.b.c', 'w'), /^缺少配置 w:a\.b\.c$/);
    throwsRuleConfig(() => need({ a: null }, 'a.b'), /^缺少配置 a\.b$/);
    throwsRuleConfig(() => need({ a: undefined }, 'a'), /^缺少配置 a$/);
    throwsRuleConfig(() => need(null, 'a', 'x'), /^缺少配置 x:a$/);
  });

  test('needArr 只接受数组，缺失走 need 的缺配置错误', () => {
    assert.deepEqual(needArr({ a: [1, 2] }, 'a'), [1, 2]);
    throwsRuleConfig(() => needArr({ a: 'x' }, 'a', 'w'), /^配置 w:a 必须为数组$/);
    throwsRuleConfig(() => needArr({ a: {} }, 'a'), /^配置 a 必须为数组$/);
    throwsRuleConfig(() => needArr({}, 'a', 'w'), /^缺少配置 w:a$/);
  });

  test('needObj 只接受普通对象：null、数组、字符串都算错', () => {
    const o = { x: 1 };
    assert.equal(needObj({ a: o }, 'a'), o);
    throwsRuleConfig(() => needObj({ a: null }, 'a', 'w'), /^配置 w:a 必须为对象$/);
    throwsRuleConfig(() => needObj({ a: [] }, 'a', 'w'), /^配置 w:a 必须为对象$/);
    throwsRuleConfig(() => needObj({ a: 's' }, 'a', 'w'), /^配置 w:a 必须为对象$/);
    throwsRuleConfig(() => needObj({}, 'a', 'w'), /^缺少配置 w:a$/);
  });

  test('needStr 只接受字符串', () => {
    assert.equal(needStr({ a: '' }, 'a'), '');
    throwsRuleConfig(() => needStr({ a: 1 }, 'a', 'w'), /^配置 w:a 必须为字符串$/);
    throwsRuleConfig(() => needStr({ a: null }, 'a', 'w'), /^配置 w:a 必须为字符串$/);
  });

  test('needInt 只接受整数（字符串数字、小数都不算）', () => {
    assert.equal(needInt({ a: 3 }, 'a'), 3);
    assert.equal(needInt({ a: -2 }, 'a'), -2);
    throwsRuleConfig(() => needInt({ a: 3.5 }, 'a', 'w'), /^配置 w:a 必须为整数$/);
    throwsRuleConfig(() => needInt({ a: '3' }, 'a', 'w'), /^配置 w:a 必须为整数$/);
  });
});

describe('re 配置正则', () => {
  test('字符串按给定 flags 编译，RegExp 原样透传', () => {
    assert.equal(re('^a+$').test('aaa'), true);
    assert.equal(re('^a+$').test('aab'), false);
    const flagsRe = re('abc', 'i');
    assert.equal(flagsRe.test('ABC'), true);
    const given = /x/g;
    assert.equal(re(given), given);
  });

  test('同 pattern+flags 命中缓存，不同 flags 分开缓存', () => {
    const a = re('cached-pattern');
    const b = re('cached-pattern');
    assert.equal(a, b);
    const g1 = re('cached-pattern', 'g');
    const g2 = re('cached-pattern', 'g');
    assert.equal(g1, g2);
    assert.notEqual(a, g1);
  });

  test('空 / 非字符串配置抛 RuleConfigError；非法正则抛原生 SyntaxError', () => {
    throwsRuleConfig(() => re(''), /^正则配置为空$/);
    throwsRuleConfig(() => re(null), /^正则配置为空$/);
    throwsRuleConfig(() => re(123), /^正则配置为空$/);
    assert.throws(() => re('['), { name: 'SyntaxError' });
  });
});

describe('cents 金额整数分', () => {
  test('null/undefined 原样返回 null，整数原样返回', () => {
    assert.equal(cents(null), null);
    assert.equal(cents(undefined), null);
    assert.equal(cents(0), 0);
    assert.equal(cents(123456), 123456);
    assert.equal(cents(-5), -5);
  });

  test('整数字符串（可带首尾空白 / 负号 / 前导零）转数字', () => {
    assert.equal(cents('42'), 42);
    assert.equal(cents(' 42 '), 42);
    assert.equal(cents('-120'), -120);
    assert.equal(cents('007'), 7);
  });

  test('小数、非数字、带正号、空串一律抛 RuleInputError，并带 what 与原文', () => {
    throwsRuleInput(() => cents(12.5), /^金额 必须是整数分，收到 12\.5$/);
    throwsRuleInput(() => cents('12.5', '税额'), /^税额 必须是整数分，收到 "12\.5"$/);
    throwsRuleInput(() => cents('abc'), /^金额 必须是整数分，收到 "abc"$/);
    throwsRuleInput(() => cents(''), /^金额 必须是整数分，收到 ""$/);
    throwsRuleInput(() => cents('+42'), /^金额 必须是整数分，收到 "\+42"$/);
    throwsRuleInput(() => cents(true), /^金额 必须是整数分，收到 true$/);
  });
});

describe('cmp / sum 严格相等与求和', () => {
  test('cmp：任一为 null 无法判定（equal=null, diff=null）', () => {
    assert.deepEqual(cmp(null, 1), { equal: null, diff: null });
    assert.deepEqual(cmp(1, undefined), { equal: null, diff: null });
    assert.deepEqual(cmp(null, null), { equal: null, diff: null });
  });

  test('cmp：容差 0，1 分也算不等；支持整数字符串', () => {
    assert.deepEqual(cmp(100, 100), { equal: true, diff: 0 });
    assert.deepEqual(cmp('100', 100), { equal: true, diff: 0 });
    assert.deepEqual(cmp(101, 100), { equal: false, diff: 1 });
    assert.deepEqual(cmp(99, 100), { equal: false, diff: -1 });
    throwsRuleInput(() => cmp(1.5, 1), /必须是整数分/);
  });

  test('sum：逐项取整分后求和，null/undefined 当 0，空数组为 0', () => {
    assert.equal(sum([1, 2, 3], x => x), 6);
    assert.equal(sum([1, 2], x => (x === 2 ? null : x)), 1);
    assert.equal(sum([], x => x), 0);
    assert.equal(sum(['10', 2, null], x => x), 12);
  });
});

describe('fmt 摘要模板', () => {
  test('{name} 替换；连续空白压缩、去首尾、删中文之间的空格', () => {
    assert.equal(fmt('付{a}报销{b}', { a: '张三', b: '差旅费' }), '付张三报销差旅费');
    assert.equal(fmt('付 {a} 报销 {b}', { a: ' 张三 ', b: '差旅 费' }), '付张三报销差旅费');
    assert.equal(fmt('  付 {a}  报销  ', { a: '张三' }), '付张三报销');
  });

  test('英文 / 数字之间的空格保留，不误删', () => {
    assert.equal(fmt('付{a} 报销差旅', { a: 'ACME Ltd' }), '付ACME Ltd 报销差旅');
    assert.equal(fmt('第{n}期', { n: 3 }), '第3期');
    assert.equal(fmt('没有变量', {}), '没有变量');
  });

  test('缺变量（缺键 / null / undefined）抛 RuleInputError，不拼半截摘要', () => {
    throwsRuleInput(() => fmt('{a}{b}', { a: 'X' }), /^摘要模板变量 b 缺失$/);
    throwsRuleInput(() => fmt('{a}', { a: null }), /^摘要模板变量 a 缺失$/);
    throwsRuleInput(() => fmt('{a}', { a: undefined }), /^摘要模板变量 a 缺失$/);
    throwsRuleInput(() => fmt('{a}', {}), /^摘要模板变量 a 缺失$/);
  });

  test('模板不是字符串抛 RuleConfigError', () => {
    throwsRuleConfig(() => fmt(123, {}), /^摘要模板必须为字符串$/);
    throwsRuleConfig(() => fmt(null, {}), /^摘要模板必须为字符串$/);
  });
});

describe('yuanText / yuan2 金额展示', () => {
  test('yuanText：整数金额不带小数，非整数保留两位，负数带负号', () => {
    assert.equal(yuanText(0), '0');
    assert.equal(yuanText(null), '0');
    assert.equal(yuanText(100), '1');
    assert.equal(yuanText(10000), '100');
    assert.equal(yuanText(12345), '123.45');
    assert.equal(yuanText(5), '0.05');
    assert.equal(yuanText(-12345), '-123.45');
    assert.equal(yuanText(-5), '-0.05');
    assert.equal(yuanText(-100), '-1');
    throwsRuleInput(() => yuanText(1.5), /^金额 必须是整数分/);
  });

  test('yuan2：恒两位小数', () => {
    assert.equal(yuan2(0), '0.00');
    assert.equal(yuan2(100), '1.00');
    assert.equal(yuan2(12345), '123.45');
    assert.equal(yuan2(5), '0.05');
    assert.equal(yuan2(-5), '-0.05');
    assert.equal(yuan2(-12345), '-123.45');
    assert.equal(yuan2(null), '0.00');
    assert.equal(yuan2(1234567), '12345.67');
  });
});

describe('parseCents 字符串金额解析（不走浮点）', () => {
  test('整数 / 一位小数 / 两位小数 / 负数', () => {
    assert.equal(parseCents('123'), 12300);
    assert.equal(parseCents('123.4'), 12340);
    assert.equal(parseCents('123.45'), 12345);
    assert.equal(parseCents('0.05'), 5);
    assert.equal(parseCents('0'), 0);
    assert.equal(parseCents('-1.5'), -150);
    assert.equal(parseCents('-0.05'), -5);
  });

  test('千分位、空白、元/¥/￥ 被剥掉', () => {
    assert.equal(parseCents('1,234.56元'), 123456);
    assert.equal(parseCents('￥ 1，234.50'), 123450);
    assert.equal(parseCents('  ¥12 '), 1200);
    assert.equal(parseCents('2,000,000'), 200000000);
  });

  test('数字入参先转字符串再解析', () => {
    assert.equal(parseCents(12.34), 1234);
    assert.equal(parseCents(-12.5), -1250);
    assert.equal(parseCents(0), 0);
  });

  test('解析不了返回 null（不抛错）', () => {
    assert.equal(parseCents(null), null);
    assert.equal(parseCents(undefined), null);
    assert.equal(parseCents(''), null);
    assert.equal(parseCents('abc'), null);
    assert.equal(parseCents('12.345'), null);
    assert.equal(parseCents('12.'), null);
    assert.equal(parseCents('.5'), null);
    assert.equal(parseCents('12.3.4'), null);
    assert.equal(parseCents('1-2'), null);
    assert.equal(parseCents(NaN), null);
    assert.equal(parseCents(Infinity), null);
    assert.equal(parseCents(1e21), null);
  });
});

describe('uniq / str / startsAny / includesAny 与常量', () => {
  test('uniq 去重并过滤 null/undefined/空串，保留 0 与 false', () => {
    assert.deepEqual(uniq([1, 2, 2, null, undefined, '', 'a', 'a', 0, false]), [1, 2, 'a', 0, false]);
    assert.deepEqual(uniq([]), []);
  });

  test('str 统一 null/undefined → 空串，其余 String+trim', () => {
    assert.equal(str(null), '');
    assert.equal(str(undefined), '');
    assert.equal(str('  a '), 'a');
    assert.equal(str(0), '0');
    assert.equal(str(12), '12');
  });

  test('startsAny / includesAny 跳过空 pattern，非字符串入参被 String 化', () => {
    assert.equal(startsAny('abc', ['ab', 'x']), true);
    assert.equal(startsAny('abc', ['', 'x']), false);
    assert.equal(startsAny('abc', [null, 'a']), true);
    assert.equal(startsAny(123, ['12']), true);
    assert.equal(includesAny('abc', ['bc', 'x']), true);
    assert.equal(includesAny('abc', ['', 'x']), false);
    assert.equal(includesAny('abc', [null, 'c']), true);
    assert.equal(includesAny('abc', []), false);
  });

  test('CENTS_PER_YUAN 是单位换算常量 100', () => {
    assert.equal(CENTS_PER_YUAN, 100);
  });
});
