'use strict';
// 发票匹配 invoiceMatch.js：普通票三项严格匹配 / T0 形式票（票号+金额，proId 取命中行）
// / 缺销方税号阻断与免降级票种 / 账簿起始期间范围外 / 去重取最新 / 子表逐行配对 / 老表单兜底。
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const invoiceMatch = require('../../backend/domain/rules/invoiceMatch');
const { realCfg, realR, cloneR } = require('../helpers/config');
const { throwsRuleConfig, throwsRuleInput } = require('../helpers/errors');

const {
  VERSION, isFormal, keyOf, formalKeyOf, degradeKeyOf, proIdWhitelist, dedupeLatest,
  bookStarts, invoicePeriod, scopeCheck, matchFormal, matchFormalMulti, parseSubRows, match, buyerCheck,
} = invoiceMatch;

const R = realR();
const CFG = realCfg();
const BOOKS = CFG.books;
const OPT = { books: BOOKS };

const sc = (extra = {}) => ({
  known: true, bookFrom: 'hit', bookKey: 'proj_a', bookLabel: '松岭', start: '2026-01', startFrom: 'fiscalYears.min-01',
  period: '2026-09', periodFrom: 'candidate.bookPeriod', inScope: true, ...extra,
});

describe('基础判定：VERSION / isFormal / formalNo', () => {
  test('VERSION 为 invoice-match-v3.5', () => {
    assert.equal(VERSION, 'invoice-match-v3.5');
  });

  test('isFormal：只看票种是否在 formal.invoiceTypes（T0），归一化大小写与空白', () => {
    assert.equal(isFormal({ invoiceType: 'T0' }, R), true);
    assert.equal(isFormal({ typeCode: 'T0' }, R), true);
    assert.equal(isFormal({ invoiceType: ' t0 ' }, R), true);
    assert.equal(isFormal({ invoiceType: '01' }, R), false);
    // invoiceType 有值就以它为准（即使 typeCode 是 T0，也不走形式票口径）
    assert.equal(isFormal({ invoiceType: '01', typeCode: 'T0' }, R), false, 'invoiceType 优先于 typeCode');
    assert.equal(isFormal(null, R), false);
    const bad = cloneR();
    delete bad.invoiceMatch.formal.invoiceTypes;
    throwsRuleConfig(() => isFormal({ invoiceType: 'T0' }, bad), /^缺少配置 invoice-match\.json:invoiceMatch\.formal\.invoiceTypes$/);
  });
});

describe('keyOf 普通票三项键', () => {
  test('完整三项：去空白、票号/税号大写、日期取前 10 位，用 | 连接', () => {
    const r = keyOf({ invoiceNo: ' 123abc ', invoiceDate: '2026-10-01 12:00:00', sellerTaxNo: ' id0045 ' }, R);
    assert.deepEqual(r, {
      ok: true, key: '123ABC|2026-10-01|ID0045', missing: [], reason: 'ok',
      vals: { invoiceNo: '123ABC', invoiceDate: '2026-10-01', sellerTaxNo: 'ID0045' },
    });
  });

  test('日期不足 10 位原样保留；中间空白被去掉', () => {
    const r = keyOf({ invoiceNo: 'A 1', invoiceDate: '2026-10', sellerTaxNo: 'T 1' }, R);
    assert.equal(r.ok, true);
    assert.equal(r.key, 'A1|2026-10|T1');
  });

  test('票号 "0"（含空白变体）直接不可匹配：invoice_no_invalid', () => {
    assert.deepEqual(keyOf({ invoiceNo: ' 0 ', invoiceDate: '2026-10-01', sellerTaxNo: 'ID0045' }, R),
      { ok: false, key: null, missing: [], reason: 'invoice_no_invalid' });
    // 非法票号优先于缺键判断
    assert.deepEqual(keyOf({ invoiceNo: '0', invoiceDate: '', sellerTaxNo: '' }, R),
      { ok: false, key: null, missing: ['invoiceDate', 'sellerTaxNo'], reason: 'invoice_no_invalid' });
  });

  test('票号等于 OA 单号（opt.docNos 归一化后比较）：invoice_no_is_doc_no', () => {
    const r = keyOf({ invoiceNo: 'OA001', invoiceDate: '2026-10-01', sellerTaxNo: 'ID0045' }, R, { docNos: [' oa001 '] });
    assert.deepEqual(r, { ok: false, key: null, missing: [], reason: 'invoice_no_is_doc_no' });
    // 与单号比较先于缺键
    const r2 = keyOf({ invoiceNo: 'OA001', invoiceDate: '', sellerTaxNo: '' }, R, { docNos: ['oa001'] });
    assert.equal(r2.reason, 'invoice_no_is_doc_no');
    assert.deepEqual(r2.missing, ['invoiceDate', 'sellerTaxNo']);
  });

  test('缺任一键：key_incomplete，missing 只列缺的键，vals 回传已归一化的值', () => {
    assert.deepEqual(keyOf({ invoiceNo: 'A1', invoiceDate: '2026-10-01', sellerTaxNo: '' }, R), {
      ok: false, key: null, missing: ['sellerTaxNo'], reason: 'key_incomplete',
      vals: { invoiceNo: 'A1', invoiceDate: '2026-10-01', sellerTaxNo: '' },
    });
    const r2 = keyOf({ invoiceDate: '2026-10-01', sellerTaxNo: 'ID0045' }, R);
    assert.deepEqual(r2.missing, ['invoiceNo']);
    assert.equal(r2.reason, 'key_incomplete');
    const r3 = keyOf({ invoiceNo: 'A1', sellerTaxNo: 'ID0045' }, R);
    assert.deepEqual(r3.missing, ['invoiceDate']);
    assert.equal(r3.reason, 'key_incomplete');
  });
});

describe('formalKeyOf 形式发票键（票号 + 金额整数分）', () => {
  test('票号只去首尾空白（保留中间空格与大小写），金额转整数分', () => {
    assert.deepEqual(formalKeyOf({ invoiceNo: ' CLFYBX(YS)-001 ', amountCents: '48000' }, R), {
      ok: true, missing: [], reason: 'ok', vals: { invoiceNo: 'CLFYBX(YS)-001', amountCents: 48000 },
    });
    assert.equal(formalKeyOf({ invoiceNo: 'Ab 01', amountCents: 0 }, R).vals.invoiceNo, 'Ab 01');
  });

  test('金额 0 是合法金额（非 null 即可）；金额缺省/空串/null 算缺键', () => {
    assert.equal(formalKeyOf({ invoiceNo: 'A1', amountCents: 0 }, R).ok, true);
    for (const amountCents of [undefined, null, '']) {
      const k = formalKeyOf({ invoiceNo: 'A1', amountCents }, R);
      assert.equal(k.ok, false);
      assert.equal(k.reason, 'key_incomplete');
      assert.deepEqual(k.missing, ['amountCents']);
      assert.equal(k.vals.amountCents, null);
    }
  });

  test('黑名单票号（0 / 空串 / - / / / 无）：invoice_no_invalid（优先于缺金额）', () => {
    for (const invoiceNo of ['0', ' 0 ', '', '   ', '-', '/', '无']) {
      const k = formalKeyOf({ invoiceNo, amountCents: 100 }, R);
      assert.equal(k.ok, false);
      assert.equal(k.reason, 'invoice_no_invalid', JSON.stringify(invoiceNo));
      // 实现口径：missing 只列归一化后为空的键；黑名单命中但非空的票号（'0'、'无' 等）不算 missing。
      // 空串/空白票号既命中黑名单、也会把 invoiceNo 记进 missing（reason 仍为 invoice_no_invalid）。
      assert.deepEqual(k.missing, invoiceNo.trim() ? [] : ['invoiceNo'], JSON.stringify(invoiceNo));
    }
    const both = formalKeyOf({ invoiceNo: '0' }, R);
    assert.equal(both.reason, 'invoice_no_invalid');
    assert.deepEqual(both.missing, ['amountCents']);
  });

  test('不再做格式限制：任意文本（含空格/符号）逐字相同即可', () => {
    assert.equal(formalKeyOf({ invoiceNo: ' 任意-票号 #1 ', amountCents: 1 }, R).vals.invoiceNo, '任意-票号 #1');
  });

  test('金额非整数分抛 RuleInputError', () => {
    throwsRuleInput(() => formalKeyOf({ invoiceNo: 'A1', amountCents: '12.5' }, R), /^amountCents 必须是整数分，收到 "12\.5"$/);
  });
});

describe('degradeKeyOf 票种豁免降级键（票号 + 开票日期 + 金额）', () => {
  test('金额取 amountKey 或候选侧字段；日期截 10 位；票号仅去首尾空白', () => {
    assert.deepEqual(degradeKeyOf({ invoiceNo: ' 51-001 ', invoiceDate: '2026-10-02 09:00', amountCents: '5000' }, R), {
      ok: true, missing: [], reason: 'ok', key: '51-001|2026-10-02|5000',
      vals: { invoiceNo: '51-001', invoiceDate: '2026-10-02', amountCents: 5000 },
    });
  });

  test('候选侧金额字段由 candidateAmountField 指定', () => {
    const r2 = cloneR();
    r2.invoiceMatch.sellerTaxMissing.degrade.candidateAmountField = 'amountTaxCents';
    const k = degradeKeyOf({ invoiceNo: '51-001', invoiceDate: '2026-10-02', amountTaxCents: 5000 }, r2);
    assert.equal(k.ok, true);
    assert.equal(k.vals.amountCents, 5000);
    assert.equal(k.key, '51-001|2026-10-02|5000');
  });

  test('黑名单票号 → invoice_no_invalid；缺键 → key_incomplete', () => {
    assert.equal(degradeKeyOf({ invoiceNo: '0', invoiceDate: '2026-10-02', amountCents: 1 }, R).reason, 'invoice_no_invalid');
    assert.equal(degradeKeyOf({ invoiceNo: '', invoiceDate: '2026-10-02', amountCents: 1 }, R).reason, 'invoice_no_invalid');
    const miss = degradeKeyOf({ invoiceNo: '51-1', invoiceDate: '', amountCents: null }, R);
    assert.equal(miss.ok, false);
    assert.equal(miss.reason, 'key_incomplete');
    assert.deepEqual(miss.missing, ['invoiceDate', 'amountCents']);
  });

  test('票号不做大小写归一：大小写不同是不同键', () => {
    const a = degradeKeyOf({ invoiceNo: 'AbC-1', invoiceDate: '2026-10-02', amountCents: 1 }, R);
    const b = degradeKeyOf({ invoiceNo: 'abc-1', invoiceDate: '2026-10-02', amountCents: 1 }, R);
    assert.notEqual(a.key, b.key);
  });
});

describe('proIdWhitelist / bookStarts / invoicePeriod / scopeCheck', () => {
  test('proIdWhitelist：白名单只来自 books.json#books[].yishui.proId', () => {
    assert.deepEqual(proIdWhitelist(R, OPT), new Set(['9001', '9004', '9002', '9003']));
    throwsRuleConfig(() => proIdWhitelist(R, {}), /^缺少配置 invoice-match\.json#formal\.proId\.whitelist（需传入 books\.json）:books$/);
    throwsRuleConfig(() => proIdWhitelist(R), /需传入 books\.json/);
  });

  test('bookStarts：periodFrom 优先，缺则 fiscalYears 最小年份的 01 期', () => {
    assert.deepEqual(bookStarts(R, OPT), [
      { key: 'proj_a', label: '松岭', proId: '9001', start: '2026-01', from: 'fiscalYears.min-01' },
      { key: 'proj_b', label: '竹溪', proId: '9004', start: '2026-01', from: 'fiscalYears.min-01' },
      { key: 'proj_c', label: '梅园', proId: '9002', start: '2025-01', from: 'periodFrom' },
      { key: 'proj_d', label: '枫林43MW', proId: '9003', start: '2026-07', from: 'periodFrom' },
    ]);
  });

  test('bookStarts：label 为空回退 key；fiscalYears 取最小年（数字字符串也接受）', () => {
    const books = { books: [
      { key: 'b1', label: '', yishui: { proId: '9101' }, fiscalYears: ['2025', '2024'] },
      { key: 'b2', label: '乙', yishui: { proId: '9102' }, fiscalYears: [2027, 2026], periodFrom: '2023-05' },
    ] };
    assert.deepEqual(bookStarts(R, { books }), [
      { key: 'b1', label: 'b1', proId: '9101', start: '2024-01', from: 'fiscalYears.min-01' },
      { key: 'b2', label: '乙', proId: '9102', start: '2023-05', from: 'periodFrom' },
    ]);
  });

  test('bookStarts：缺 books / 不支持的 pick / 解析不出起始期间 都抛 RuleConfigError', () => {
    throwsRuleConfig(() => bookStarts(R, {}), /需传入 books\.json/);
    const r2 = cloneR();
    r2.invoiceMatch.formal.periodScope.start.fallback.pick = 'max';
    throwsRuleConfig(() => bookStarts(r2, OPT), /start\.fallback\.pick 不支持 max$/);
    const badBook = { books: [{ key: 'b1', yishui: { proId: '9101' }, periodFrom: '2026/01' }] };
    throwsRuleConfig(() => bookStarts(R, { books: badBook }), /账簿 b1 无法解析起始期间/);
    const noStart = { books: [{ key: 'b2', yishui: { proId: '9102' } }] };
    throwsRuleConfig(() => bookStarts(R, { books: noStart }), /账簿 b2 无法解析起始期间/);
    const emptyYears = { books: [{ key: 'b3', yishui: { proId: '9103' }, fiscalYears: [] }] };
    throwsRuleConfig(() => bookStarts(R, { books: emptyYears }), /账簿 b3 无法解析起始期间/);
  });

  test('invoicePeriod：先取命中行 bookPeriod，缺/非法再取开票日期所在月', () => {
    assert.deepEqual(invoicePeriod({}, { bookPeriod: '2026-09-01' }, R), { period: '2026-09', periodFrom: 'candidate.bookPeriod' });
    assert.deepEqual(invoicePeriod({ invoiceDate: '2026-10-05' }, { bookPeriod: '2026-9' }, R), { period: '2026-10', periodFrom: 'invoice.invoiceDate' });
    assert.deepEqual(invoicePeriod({ invoiceDate: '2026-10-05' }, null, R), { period: '2026-10', periodFrom: 'invoice.invoiceDate' });
    assert.deepEqual(invoicePeriod({}, {}, R), { period: null, periodFrom: null });
    assert.deepEqual(invoicePeriod({ invoiceDate: '2026-13-01' }, {}, R), { period: null, periodFrom: null });
  });

  test('invoicePeriod：不支持的 side 抛 RuleConfigError', () => {
    const r2 = cloneR();
    r2.invoiceMatch.formal.periodScope.invoicePeriod[0].side = 'bogus';
    throwsRuleConfig(() => invoicePeriod({}, {}, r2), /不支持 side=bogus$/);
  });

  test('scopeCheck：命中行 proId 定账簿，bookPeriod 定期间；早于账簿起点 → inScope=false', () => {
    assert.deepEqual(scopeCheck({}, { proId: '9001', bookPeriod: '2026-09' }, R, OPT), sc());
    assert.deepEqual(scopeCheck({}, { proId: '9002', bookPeriod: '2024-12' }, R, OPT), sc({
      bookKey: 'proj_c', bookLabel: '梅园', start: '2025-01', startFrom: 'periodFrom', period: '2024-12', inScope: false,
    }));
    assert.equal(scopeCheck({}, { proId: '9002', bookPeriod: '2025-01' }, R, OPT).inScope, true);
    assert.deepEqual(scopeCheck({}, { proId: '9003', bookPeriod: '2026-06' }, R, OPT), sc({
      bookKey: 'proj_d', bookLabel: '枫林43MW', start: '2026-07', startFrom: 'periodFrom', period: '2026-06', inScope: false,
    }));
    assert.equal(scopeCheck({}, { proId: '9003', bookPeriod: '2026-07' }, R, OPT).inScope, true);
  });

  test('scopeCheck：命中行无 proId 时可由唯一关联 proId 定账簿，取开票日期所在月', () => {
    assert.deepEqual(scopeCheck({ invoiceDate: '2026-10-01', linkedProIds: [' 9004 '] }, null, R, OPT), sc({
      bookFrom: 'linked', bookKey: 'proj_b', bookLabel: '竹溪', period: '2026-10', periodFrom: 'invoice.invoiceDate', inScope: true,
    }));
  });

  test('scopeCheck：关联 proId 不唯一 / 不在账簿表 / 缺命中行且无关联 → known=false；命中行白名单优先于关联', () => {
    assert.deepEqual(scopeCheck({ linkedProIds: ['9001', '9002'] }, null, R, OPT), { known: false, inScope: null });
    assert.deepEqual(scopeCheck({ linkedProIds: ['9999'] }, null, R, OPT), { known: false, inScope: null });
    assert.deepEqual(scopeCheck({}, null, R, OPT), { known: false, inScope: null });
    assert.deepEqual(scopeCheck({ linkedProIds: ['9002'] }, { proId: '9999' }, R, OPT), {
      known: true, bookFrom: 'linked', bookKey: 'proj_c', bookLabel: '梅园', start: '2025-01', startFrom: 'periodFrom',
      period: null, periodFrom: null, inScope: null,
    });
    assert.equal(scopeCheck({ linkedProIds: ['9002'] }, { proId: '9001', bookPeriod: '2026-09' }, R, OPT).bookKey, 'proj_a');
  });

  test('scopeCheck：账簿可知但期间不可知 → known=true、period=null、inScope=null', () => {
    const r = scopeCheck({}, { proId: '9001' }, R, OPT);
    assert.equal(r.known, true);
    assert.equal(r.period, null);
    assert.equal(r.periodFrom, null);
    assert.equal(r.inScope, null);
  });
});

describe('dedupeLatest：同键多份抓取取 fetchedAt 最新', () => {
  const h = (extra = {}) => ({ proId: '9001', keepNo: 'K1', invoiceNo: 'INV-1', amountCents: 48000, fetchedAt: '2026-12-01T10:00:00', ...extra });

  test('单条：原样保留', () => {
    const a = h();
    assert.deepEqual(dedupeLatest([a], R), { kept: [a], stale: [], ties: [], groups: 1 });
  });

  test('同键多条：留 fetchedAt 最新，其余进 stale（按时间倒序），groups 为组数', () => {
    const a = h({ id: 'a', fetchedAt: '2026-12-01T10:00:00' });
    const b = h({ id: 'b', fetchedAt: '2026-12-03T10:00:00' });
    const c = h({ id: 'c', fetchedAt: '2026-12-02T10:00:00' });
    const d = dedupeLatest([a, b, c], R);
    assert.deepEqual(d.kept, [b]);
    assert.deepEqual(d.stale, [c, a]);
    assert.deepEqual(d.ties, []);
    assert.equal(d.groups, 1);
  });

  test('keepNo 缺/空时回退 invoiceNo 分组；amountCents 数字与整数字符串同组；proId/keepNo 归一化', () => {
    const a = h({ keepNo: '', invoiceNo: 'INV-9', amountCents: '48000', fetchedAt: '2026-12-01T10:00:00' });
    const b = h({ keepNo: 'INV-9', proId: ' 9001 ', invoiceNo: 'INV-9', amountCents: 48000, fetchedAt: '2026-12-02T10:00:00' });
    const d = dedupeLatest([a, b], R);
    assert.deepEqual(d.kept, [b]);
    assert.deepEqual(d.stale, [a]);
    assert.equal(d.groups, 1);
    assert.equal(d.stale[0], a);
  });

  test('不同 proId / keepNo / 金额分组互不影响，全部保留', () => {
    const a = h({ id: 'a' });
    const b = h({ id: 'b', proId: '9002' });
    const c = h({ id: 'c', keepNo: 'K2' });
    const d = h({ id: 'd', amountCents: 48001 });
    const r = dedupeLatest([a, b, c, d], R);
    assert.deepEqual(r.kept, [a, b, c, d]);
    assert.deepEqual(r.stale, []);
    assert.equal(r.groups, 4);
  });

  test('fetchedAt 并列 → ties（why=manual），不猜', () => {
    const a = h({ id: 'a', fetchedAt: '2026-12-01T10:00:00' });
    const b = h({ id: 'b', fetchedAt: '2026-12-01T10:00:00' });
    const d = dedupeLatest([a, b], R);
    assert.deepEqual(d.kept, []);
    assert.deepEqual(d.stale, []);
    assert.equal(d.ties.length, 1);
    assert.deepEqual(d.ties[0], { key: '9001|K1|48000', rows: [a, b], why: 'manual' });
    assert.equal(d.groups, 1);
  });

  test('组内任一条缺 fetchedAt → ties（why=manual，不当作最新）', () => {
    const a = h({ id: 'a', fetchedAt: '' });
    const b = h({ id: 'b', fetchedAt: '2026-12-02T10:00:00' });
    const d = dedupeLatest([a, b], R);
    assert.deepEqual(d.kept, []);
    assert.equal(d.ties.length, 1);
    assert.deepEqual(d.ties[0].rows, [a, b]);
    // 单条缺 fetchedAt 不需要排序，直接保留
    const single = dedupeLatest([h({ fetchedAt: undefined })], R);
    assert.equal(single.kept.length, 1);
    assert.deepEqual(single.ties, []);
  });

  test('金额非整数分抛 RuleInputError', () => {
    throwsRuleInput(() => dedupeLatest([h({ amountCents: 1.5 }), h({ amountCents: 2 })], R), /^amountCents 必须是整数分/);
  });
});

describe('matchFormal：T0 形式发票匹配', () => {
  const fInv = (extra = {}) => ({ invoiceType: 'T0', invoiceNo: 'T0-001', amountCents: 48000, linkedProIds: ['9001'], ...extra });
  const fCand = (extra = {}) => ({
    invoiceNo: 'T0-001', keepNo: 'KEEP-1', proId: '9001', amountCents: 48000, bookPeriod: '2026-09',
    fetchedAt: '2026-12-01T10:00:00', id: 'L1', ysId: 101, ...extra,
  });

  test('唯一命中 + 关联 proId 一致 + 期间在范围内 → matched（给出完整结构）', () => {
    const c1 = fCand();
    const inv = fInv();
    const r = matchFormal(inv, [c1], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [],
      near: { otherAmount: [], outOfWhitelist: [] }, rawCount: 1, stale: [],
      hit: c1, count: 1, proId: '9001', proIdFrom: 'candidate', linkedChecked: true,
      status: 'matched', reason: 'ok', scope: sc(),
    });
  });

  test('候选侧 keepNo 可当票号；发票票号首尾空白被裁掉；无关联 proId 时 linkedChecked=false', () => {
    const c1 = fCand({ invoiceNo: 'OTHER-NO', keepNo: 'CLFYBX(YS)-001', bookPeriod: '2026-10' });
    const r = matchFormal({ invoiceType: 'T0', invoiceNo: ' CLFYBX(YS)-001 ', amountCents: 48000 }, [c1], R, OPT);
    assert.equal(r.status, 'matched');
    assert.equal(r.hit, c1);
    assert.equal(r.linkedChecked, false);
    assert.deepEqual(r.scope, sc({ period: '2026-10' }));
  });

  test('票号逐字比对（区分大小写、不去中间空白）：大小写不同即无候选', () => {
    const c1 = fCand({ invoiceNo: 'CAND-X', keepNo: 'T0-LOWER' });
    const r = matchFormal(fInv({ invoiceNo: 't0-lower' }), [c1], R, OPT);
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'no_candidate');
    assert.equal(r.hit, null);
    assert.equal(r.count, 0);
    // 未传 subRows：先判子表 → no_subtable（子表 ok 但同号无候选才是 no_lines）
    assert.deepEqual(r.multiLine, { why: 'no_subtable' });
    // 发票关联了账簿（linkedProIds）→ 账簿可知、但无命中行/开票日期 → 期间未知、范围不可判
    assert.deepEqual(r.scope, sc({ bookFrom: 'linked', period: null, periodFrom: null, inScope: null }));
  });

  test('黑名单票号 → manual/invoice_no_invalid；缺金额 → manual/key_incomplete', () => {
    assert.deepEqual(matchFormal({ invoiceType: 'T0', invoiceNo: ' 0 ', amountCents: 100 }, [], R, OPT), {
      rule: 'formal', missing: [], status: 'manual', reason: 'invoice_no_invalid', hit: null,
      near: { otherAmount: [], outOfWhitelist: [] },
    });
    assert.deepEqual(matchFormal({ invoiceType: 'T0', invoiceNo: 'T0-X' }, [], R, OPT), {
      rule: 'formal', missing: ['amountCents'], status: 'manual', reason: 'key_incomplete', hit: null,
      near: { otherAmount: [], outOfWhitelist: [] },
    });
  });

  test('零候选：按关联账簿 + 开票日期判范围；范围内 → manual/no_candidate 并带 multiLine.why', () => {
    const inv = fInv({ invoiceNo: 'T0-NONE', invoiceDate: '2026-09-10' });
    const r = matchFormal(inv, [], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [], status: 'manual', reason: 'no_candidate', hit: null, count: 0,
      near: { otherAmount: [], outOfWhitelist: [] }, multiLine: { why: 'no_subtable' },
      scope: {
        known: true, bookFrom: 'linked', bookKey: 'proj_a', bookLabel: '松岭', start: '2026-01', startFrom: 'fiscalYears.min-01',
        period: '2026-09', periodFrom: 'invoice.invoiceDate', inScope: true,
      },
    });
  });

  test('零候选且票期间早于关联账簿起点 → out_of_scope（不是阻断、不计转人工、不进异常中心）', () => {
    const inv = fInv({ invoiceNo: 'T0-OLD', invoiceDate: '2026-06-10', linkedProIds: ['9003'] });
    const r = matchFormal(inv, [], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [], status: 'out_of_scope', reason: 'before_book_start',
      hit: null, count: 0, near: { otherAmount: [], outOfWhitelist: [] },
      multiLine: { why: 'no_subtable' }, manualReason: 'no_candidate',
      label: '范围外·不处理', blocking: false, countAsManual: false, exceptionCenter: false,
      scope: {
        known: true, bookFrom: 'linked', bookKey: 'proj_d', bookLabel: '枫林43MW', start: '2026-07', startFrom: 'periodFrom',
        period: '2026-06', periodFrom: 'invoice.invoiceDate', inScope: false,
      },
    });
  });

  test('near：同号但金额不等 → otherAmount；金额相等但 proId 不在白名单 → outOfWhitelist', () => {
    const wrongAmount = fCand({ invoiceNo: 'T0-001', amountCents: 47000, id: 'W' });
    const outWl = fCand({ invoiceNo: 'T0-001', amountCents: 48000, proId: '9999', id: 'O' });
    const otherNo = fCand({ invoiceNo: 'T0-002', amountCents: 48000, id: 'X' });
    const r = matchFormal(fInv({ invoiceDate: undefined }), [wrongAmount, outWl, otherNo], R, OPT);
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'no_candidate');
    assert.deepEqual(r.near, { otherAmount: [wrongAmount], outOfWhitelist: [outWl] });
    // 该用例未传 subRows，multiLine 的 why 停在子表判定（子表 ok 时才是 line_out_of_whitelist）
    assert.equal(r.multiLine.why, 'no_subtable');
  });

  test('多个白名单内候选（不同 proId 或不同 keepNo）→ multi_match 转人工', () => {
    const c1 = fCand({ proId: '9001', keepNo: 'K1' });
    const c2 = fCand({ proId: '9004', keepNo: 'K2' });
    const r = matchFormal(fInv({ linkedProIds: [] }), [c1, c2], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [], near: { otherAmount: [], outOfWhitelist: [] }, rawCount: 2, stale: [],
      status: 'manual', reason: 'multi_match', hit: null, count: 2, hits: [c1, c2],
      scope: { known: false, inScope: null },
    });

    // 同 proId 但 keepNo 不同 → 去重键不同 → 仍多候选
    const c3 = fCand({ proId: '9001', keepNo: 'K1' });
    const c4 = fCand({ proId: '9001', keepNo: 'K2' });
    const r2 = matchFormal(fInv({ linkedProIds: [] }), [c3, c4], R, OPT);
    assert.equal(r2.status, 'manual');
    assert.equal(r2.reason, 'multi_match');
    assert.equal(r2.count, 2);
  });

  test('同键多份抓取：取 fetchedAt 最新为 hit，旧份进 stale', () => {
    const old = fCand({ id: 'OLD', fetchedAt: '2026-12-01T10:00:00' });
    const latest = fCand({ id: 'NEW', fetchedAt: '2026-12-03T10:00:00' });
    const r = matchFormal(fInv({ linkedProIds: [] }), [old, latest], R, OPT);
    assert.equal(r.status, 'matched');
    assert.equal(r.hit, latest);
    assert.equal(r.rawCount, 2);
    assert.deepEqual(r.stale, [old]);
    assert.equal(r.linkedChecked, false);
  });

  test('同键 fetchedAt 并列/缺失 → dedupe_tie 转人工（就地判范围前先看关联账簿）', () => {
    const c1 = fCand({ id: 'a' });
    const c2 = fCand({ id: 'b' });
    const r = matchFormal(fInv({ linkedProIds: [] }), [c1, c2], R, OPT);
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'dedupe_tie');
    assert.equal(r.hit, null);
    assert.equal(r.count, 2);
    assert.deepEqual(r.hits, [c1, c2]);
    assert.deepEqual(r.stale, []);
    assert.equal(r.rawCount, 2);
    assert.equal(r.ties.length, 1);
    assert.deepEqual(r.ties[0].rows, [c1, c2]);
    assert.deepEqual(r.scope, { known: false, inScope: null });

    // 关联账簿开票月早于起点 → 仍按范围外处理
    const old = matchFormal(fInv({ linkedProIds: ['9003'], invoiceDate: '2026-06-01' }), [c1, c2], R, OPT);
    assert.equal(old.status, 'out_of_scope');
    assert.equal(old.reason, 'before_book_start');
    assert.equal(old.manualReason, 'dedupe_tie');
    assert.equal(old.scope.inScope, false);
  });

  test('关联 proId 与命中行不一致 → pro_id_conflict 转人工', () => {
    const c1 = fCand();
    const r = matchFormal(fInv({ linkedProIds: ['9002'] }), [c1], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [], near: { otherAmount: [], outOfWhitelist: [] }, rawCount: 1, stale: [],
      status: 'manual', reason: 'pro_id_conflict', hit: null, candidate: c1, proId: '9001', linkedProIds: ['9002'], count: 1,
      proIdFrom: 'candidate',
    });
    // 关联多个、其中任一不同都算冲突
    const r2 = matchFormal(fInv({ linkedProIds: ['9001', '9002'] }), [c1], R, OPT);
    assert.equal(r2.reason, 'pro_id_conflict');
  });

  test('命中行账簿已知但期间取不到 → period_unknown 转人工（hit=null，candidate 留痕）', () => {
    const c1 = fCand({ bookPeriod: '' });
    const r = matchFormal(fInv({ linkedProIds: [], invoiceDate: undefined }), [c1], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [], near: { otherAmount: [], outOfWhitelist: [] }, rawCount: 1, stale: [],
      hit: null, count: 1, proId: '9001', proIdFrom: 'candidate', linkedChecked: false,
      status: 'manual', reason: 'period_unknown', candidate: c1,
      scope: {
        known: true, bookFrom: 'hit', bookKey: 'proj_a', bookLabel: '松岭', start: '2026-01', startFrom: 'fiscalYears.min-01',
        period: null, periodFrom: null, inScope: null,
      },
    });
  });

  test('命中行属于账簿但期间早于起点 → out_of_scope（带命中信息，不阻断）', () => {
    const c1 = fCand({ proId: '9003', bookPeriod: '2026-06' });
    const r = matchFormal(fInv({ linkedProIds: [] }), [c1], R, OPT);
    assert.deepEqual(r, {
      rule: 'formal', missing: [], near: { otherAmount: [], outOfWhitelist: [] }, rawCount: 1, stale: [],
      hit: c1, count: 1, proId: '9003', proIdFrom: 'candidate', linkedChecked: false,
      status: 'out_of_scope', reason: 'before_book_start', label: '范围外·不处理',
      blocking: false, countAsManual: false, exceptionCenter: false,
      scope: {
        known: true, bookFrom: 'hit', bookKey: 'proj_d', bookLabel: '枫林43MW', start: '2026-07', startFrom: 'periodFrom',
        period: '2026-06', periodFrom: 'candidate.bookPeriod', inScope: false,
      },
    });
  });
});

describe('子表逐行配对：parseSubRows', () => {
  const row = (category, amount) => ({ 补助分类: category, 补助金额: amount });
  const ML = () => cloneR();

  test('未启用 → disabled；matchBy / minLines 配置非法直接抛 RuleConfigError', () => {
    const r2 = ML();
    r2.invoiceMatch.formal.multiLine.enabled = false;
    assert.deepEqual(parseSubRows([row('A', '1'), row('B', '2')], r2), { ok: false, reason: 'disabled', rows: [] });

    const r3 = ML();
    r3.invoiceMatch.formal.multiLine.matchBy = 'keepNo';
    throwsRuleConfig(() => parseSubRows([], r3), /^invoice-match\.json#formal\.multiLine\.matchBy 不支持 keepNo$/);
    const r4 = ML();
    r4.invoiceMatch.formal.multiLine.minLines = 1;
    throwsRuleConfig(() => parseSubRows([], r4), /^invoice-match\.json#formal\.multiLine\.minLines 必须 >= 2$/);
  });

  test('无子表 / 行数不足 → no_subtable / subtable_too_small', () => {
    for (const rows of [undefined, null, [], 'x', 5]) {
      assert.deepEqual(parseSubRows(rows, R), { ok: false, reason: 'no_subtable', rows: [] });
    }
    assert.deepEqual(parseSubRows([row('A', '1')], R), { ok: false, reason: 'subtable_too_small', rows: [] });
  });

  test('行非法 / 分类空 / 分类重复 / 金额非法 各有明确原因', () => {
    assert.deepEqual(parseSubRows(['x', row('B', '2')], R), { ok: false, reason: 'subtable_row_invalid', rows: [] });
    assert.deepEqual(parseSubRows([[], row('B', '2')], R), { ok: false, reason: 'subtable_row_invalid', rows: [] });
    assert.deepEqual(parseSubRows([row('   ', '1'), row('B', '2')], R), { ok: false, reason: 'subtable_category_missing', rows: [] });
    assert.deepEqual(parseSubRows([row(undefined, '1'), row('B', '2')], R), { ok: false, reason: 'subtable_category_missing', rows: [] });
    assert.deepEqual(parseSubRows([row('A', '1'), row(' A ', '2')], R), { ok: false, reason: 'subtable_category_duplicate', rows: [] });
    for (const bad of ['abc', '0', '0.00', '-1', '1.234', '', null, undefined, '1,000.001']) {
      assert.deepEqual(parseSubRows([row('A', bad), row('B', '2')], R), { ok: false, reason: 'subtable_amount_invalid', rows: [] }, String(bad));
    }
  });

  test('合法子表：分类 trim；元 → 整数分（支持千分位/元/空格，一位小数补齐）', () => {
    const r = parseSubRows([
      { 补助分类: ' A ', 补助金额: '100.00' },
      { 补助分类: 'B', 补助金额: '200.5' },
      { 补助分类: 'C', 补助金额: '1,234.56元' },
      { 补助分类: 'D', 补助金额: '￥ 0.01 ' },
    ], R);
    assert.deepEqual(r, {
      ok: true, reason: 'ok',
      rows: [
        { category: 'A', amountCents: 10000 },
        { category: 'B', amountCents: 20050 },
        { category: 'C', amountCents: 123456 },
        { category: 'D', amountCents: 1 },
      ],
      amountField: '补助金额', subTable: '补助明细表', categoryField: '补助分类',
    });
  });
});

describe('matchFormal：T0 一票多明细行（子表逐行配对 / 老表单兜底）', () => {
  const SUB = [{ 补助分类: 'A', 补助金额: '100.00' }, { 补助分类: 'B', 补助金额: '200.00' }];
  const mlInv = (extra = {}) => ({ invoiceType: 'T0', invoiceNo: 'T0-ML', amountCents: 30000, linkedProIds: ['9001'], ...extra });
  const mlCand = (amountCents, extra = {}) => ({
    invoiceNo: 'T0-ML', proId: '9001', amountCents, bookPeriod: '2026-09',
    fetchedAt: '2026-12-01T10:00:00', id: `L-${amountCents}`, ysId: amountCents, keepNo: null, ...extra,
  });
  const pair = (category, amount, id, ysId) => ({ category, amountCents: amount, lineId: id, ysId, invoiceNo: 'T0-ML', keepNo: null });
  const optWith = subRows => ({ books: BOOKS, subRows });

  test('子表两行 ↔ 易税两行金额多重集相等、合计=票面 → matched（multi=true，逐行配对带 out 行 id）', () => {
    const c1 = mlCand(10000, { id: 'L-A', ysId: 11 });
    const c2 = mlCand(20000, { id: 'L-B', ysId: 12 });
    const r = matchFormal(mlInv(), [c1, c2], R, optWith(SUB));
    assert.deepEqual(r, {
      // near.otherAmount 按「单行金额 == 票面总额」判：多明细票的行金额天然不等于票面总额，会全部列在这里（口径与单行命中时一致）。
      rule: 'formal', missing: [], near: { otherAmount: [c1, c2], outOfWhitelist: [] }, rawCount: 2, stale: [],
      hit: c1, hits: [c1, c2], count: 2, proId: '9001', proIdFrom: 'candidate', linkedChecked: true,
      multi: true,
      multiRows: [pair('A', 10000, 'L-A', 11), pair('B', 20000, 'L-B', 12)],
      multiSubTable: '补助明细表', multiRowsCount: 2, legacyFallback: false,
      status: 'matched', reason: 'ok', scope: sc(),
    });
  });

  test('子表行数多/少 → row_count_mismatch；金额多重集不等（即使合计相等）→ row_amount_mismatch', () => {
    const three = [mlCand(10000, { id: 'L1' }), mlCand(15000, { id: 'L2' }), mlCand(5000, { id: 'L3' })];
    const r = matchFormal(mlInv({ amountCents: 35000 }), three, R, optWith(SUB));
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'no_candidate');
    assert.equal(r.hit, null);
    assert.equal(r.count, 0);
    assert.deepEqual(r.multiLine, { why: 'row_count_mismatch' });

    const mismatch = [mlCand(12000, { id: 'L1' }), mlCand(13000, { id: 'L2' })];
    const r2 = matchFormal(mlInv({ amountCents: 25000 }), mismatch, R, optWith(SUB));
    assert.equal(r2.status, 'manual');
    assert.equal(r2.reason, 'no_candidate');
    assert.deepEqual(r2.multiLine, { why: 'row_amount_mismatch' });
  });

  test('明细合计 ≠ 票面金额 → sum_mismatch', () => {
    const cands = [mlCand(10000), mlCand(20000)];
    const r = matchFormal(mlInv({ amountCents: 30001 }), cands, R, optWith(SUB));
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'no_candidate');
    assert.deepEqual(r.multiLine, { why: 'sum_mismatch' });
  });

  test('同票号跨项目 → mixed_pro；命中行不在白名单 → line_out_of_whitelist', () => {
    const mixed = [mlCand(10000, { proId: '9001' }), mlCand(20000, { proId: '9004' })];
    const r = matchFormal(mlInv(), mixed, R, optWith(SUB));
    assert.equal(r.status, 'manual');
    assert.deepEqual(r.multiLine, { why: 'mixed_pro' });

    const out = [mlCand(10000, { proId: '9999' }), mlCand(20000, { proId: '9999' })];
    const r2 = matchFormal(mlInv(), out, R, optWith(SUB));
    assert.equal(r2.status, 'manual');
    assert.equal(r2.reason, 'no_candidate');
    assert.deepEqual(r2.multiLine, { why: 'line_out_of_whitelist' });
  });

  test('去重后不足 minLines → too_few_lines；并列 → dedupe_tie；金额 <= 0 / 非整数 → line_amount_invalid', () => {
    const dup = [mlCand(10000, { id: 'a', fetchedAt: '2026-12-01T10:00:00' }), mlCand(10000, { id: 'b', fetchedAt: '2026-12-02T10:00:00' })];
    const tooFew = matchFormal(mlInv(), dup, R, optWith(SUB));
    assert.deepEqual(tooFew.multiLine, { why: 'too_few_lines' });

    const tie = [mlCand(10000, { id: 'a', fetchedAt: '2026-12-01T10:00:00' }), mlCand(10000, { id: 'b', fetchedAt: '2026-12-01T10:00:00' })];
    const tied = matchFormal(mlInv(), tie, R, optWith(SUB));
    assert.deepEqual(tied.multiLine, { why: 'dedupe_tie' });

    const zero = [mlCand(0, { id: 'z' }), mlCand(30000, { id: 'big' })];
    const badAmt = matchFormal(mlInv({ amountCents: 30001 }), zero, R, optWith(SUB));
    assert.deepEqual(badAmt.multiLine, { why: 'line_amount_invalid' });
  });

  test('明细行跨期间 → mixed_period', () => {
    const cands = [mlCand(10000, { bookPeriod: '2026-09' }), mlCand(20000, { bookPeriod: '2026-10' })];
    const r = matchFormal(mlInv(), cands, R, optWith(SUB));
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'no_candidate');
    assert.deepEqual(r.multiLine, { why: 'mixed_period' });
  });

  test('多行匹配成功但关联 proId 不一致 → pro_id_conflict（multi=true 留痕）', () => {
    const c1 = mlCand(10000, { id: 'L-A', ysId: 11 });
    const c2 = mlCand(20000, { id: 'L-B', ysId: 12 });
    const r = matchFormal(mlInv({ linkedProIds: ['9002'] }), [c1, c2], R, optWith(SUB));
    assert.deepEqual(r, {
      rule: 'formal', missing: [], near: { otherAmount: [c1, c2], outOfWhitelist: [] }, rawCount: 2, stale: [],
      status: 'manual', reason: 'pro_id_conflict', hit: null, candidate: c1, hits: [c1, c2], proId: '9001',
      linkedProIds: ['9002'], count: 2, proIdFrom: 'candidate', multi: true,
      multiRows: [pair('A', 10000, 'L-A', 11), pair('B', 20000, 'L-B', 12)], linkedChecked: true,
    });
  });

  test('多行匹配成功但期间早于账簿起点 → out_of_scope（带 multi 信息）', () => {
    const c1 = mlCand(10000, { id: 'L-A', ysId: 11, proId: '9003', bookPeriod: '2026-06' });
    const c2 = mlCand(20000, { id: 'L-B', ysId: 12, proId: '9003', bookPeriod: '2026-06' });
    const r = matchFormal(mlInv({ linkedProIds: ['9003'] }), [c1, c2], R, optWith(SUB));
    assert.equal(r.status, 'out_of_scope');
    assert.equal(r.reason, 'before_book_start');
    assert.equal(r.label, '范围外·不处理');
    assert.equal(r.blocking, false);
    assert.equal(r.countAsManual, false);
    assert.equal(r.exceptionCenter, false);
    assert.equal(r.hit, c1);
    assert.equal(r.hits[1], c2);
    assert.equal(r.count, 2);
    assert.equal(r.proId, '9003');
    assert.equal(r.multi, true);
    assert.equal(r.multiRows.length, 2);
    assert.equal(r.multiSubTable, '补助明细表');
    assert.equal(r.multiRowsCount, 2);
    assert.equal(r.legacyFallback, false);
    assert.equal(r.scope.inScope, false);
    assert.equal(r.scope.bookKey, 'proj_d');
  });

  test('多行匹配成功但期间不可知 → manual/period_unknown（hit=null，candidate 留痕）', () => {
    const c1 = mlCand(10000, { id: 'L-A', bookPeriod: '' });
    const c2 = mlCand(20000, { id: 'L-B', bookPeriod: '' });
    const r = matchFormal(mlInv({ invoiceDate: undefined }), [c1, c2], R, optWith(SUB));
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'period_unknown');
    assert.equal(r.hit, null);
    assert.equal(r.candidate, c1);
    assert.equal(r.multi, true);
    assert.equal(r.multiRowsCount, 2);
    assert.equal(r.scope.known, true);
    assert.equal(r.scope.period, null);
    assert.equal(r.scope.inScope, null);
  });

  test('老表单兜底：无子表但票号前缀命中 + 已关联单据 → 只核明细合计=票面，不逐行对分类', () => {
    const invNo = 'CLFYBX(YS)-L001';
    const c1 = { invoiceNo: invNo, proId: '9001', amountCents: 10000, bookPeriod: '2026-09', fetchedAt: '2026-12-01T10:00:00', id: 'LA', ysId: 11 };
    const c2 = { invoiceNo: invNo, proId: '9001', amountCents: 30000, bookPeriod: '2026-09', fetchedAt: '2026-12-01T10:00:00', id: 'LC', ysId: 13 };
    const inv = { invoiceType: 'T0', invoiceNo: invNo, amountCents: 40000, linkedProIds: ['9001'] };
    const r = matchFormal(inv, [c1, c2], R, { books: BOOKS, subRows: [] });
    assert.equal(r.status, 'matched');
    assert.equal(r.reason, 'ok');
    assert.equal(r.multi, true);
    assert.equal(r.legacyFallback, true);
    assert.equal(r.multiSubTable, null);
    assert.equal(r.multiRowsCount, 0);
    assert.equal(r.hit, c1);
    assert.equal(r.count, 2);
    assert.deepEqual(r.rawCount, 2);
    assert.deepEqual(r.linkedChecked, true);
    assert.deepEqual(r.multiRows, [
      { category: null, amountCents: 10000, lineId: 'LA', ysId: 11, invoiceNo: invNo, keepNo: null },
      { category: null, amountCents: 30000, lineId: 'LC', ysId: 13, invoiceNo: invNo, keepNo: null },
    ]);
    assert.deepEqual(r.scope, sc());
  });

  test('老表单兜底：同金额并列去重组内各行 ysId 都存在且互不相同 → 视为易税真实多条明细，不判 tie', () => {
    const invNo = 'CLFYBX(YS)-L002';
    const base = { invoiceNo: invNo, proId: '9001', bookPeriod: '2026-09', fetchedAt: '2026-12-01T10:00:00' };
    const la = { ...base, amountCents: 10000, id: 'LA', ysId: 11 };
    const lb = { ...base, amountCents: 10000, id: 'LB', ysId: 12 };
    const lc = { ...base, amountCents: 20000, id: 'LC', ysId: 13 };
    const inv = { invoiceType: 'T0', invoiceNo: invNo, amountCents: 40000, linkedProIds: ['9001'] };
    const r = matchFormal(inv, [la, lb, lc], R, { books: BOOKS, subRows: [] });
    assert.equal(r.status, 'matched');
    assert.equal(r.legacyFallback, true);
    assert.equal(r.count, 3);
    assert.deepEqual(r.hits, [lc, la, lb]);
    assert.equal(r.hit, lc);
    assert.deepEqual(r.multiRows.map(p => p.lineId), ['LC', 'LA', 'LB']);
    assert.deepEqual(r.stale, []);
  });

  test('老表单兜底：并列但 ysId 缺失/重复 → dedupe_tie；未关联单据或前缀不命中 → 不走兜底', () => {
    const invNo = 'CLFYBX(YS)-L003';
    const base = { invoiceNo: invNo, proId: '9001', bookPeriod: '2026-09', fetchedAt: '2026-12-01T10:00:00' };
    const a = { ...base, amountCents: 10000, id: 'A' };
    const b = { ...base, amountCents: 10000, id: 'B' };
    const c = { ...base, amountCents: 20000, id: 'C', ysId: 13 };
    const inv = { invoiceType: 'T0', invoiceNo: invNo, amountCents: 30000, linkedProIds: ['9001'] };
    const tie = matchFormal(inv, [a, b, c], R, { books: BOOKS, subRows: [] });
    assert.equal(tie.status, 'manual');
    assert.equal(tie.reason, 'no_candidate');
    assert.deepEqual(tie.multiLine, { why: 'dedupe_tie' });

    const noLinked = matchFormal({ ...inv, linkedProIds: [] }, [a, b, c], R, { books: BOOKS, subRows: [] });
    assert.deepEqual(noLinked.multiLine, { why: 'no_subtable' });
    assert.equal(noLinked.reason, 'no_candidate');

    const otherPrefix = matchFormal({ invoiceType: 'T0', invoiceNo: 'OTHER-1', amountCents: 30000, linkedProIds: ['9001'] },
      [{ ...a, invoiceNo: 'OTHER-1' }, { ...c, invoiceNo: 'OTHER-1' }], R, { books: BOOKS, subRows: [] });
    assert.deepEqual(otherPrefix.multiLine, { why: 'no_subtable' });
  });

  test('老表单兜底：去重后不足 minLines → too_few_lines；prefixes 配空 → RuleConfigError', () => {
    const invNo = 'CLFYBX(YS)-L004';
    const base = { invoiceNo: invNo, proId: '9001', bookPeriod: '2026-09' };
    const dup = [{ ...base, amountCents: 10000, id: 'a', fetchedAt: '2026-12-01T10:00:00' }, { ...base, amountCents: 10000, id: 'b', fetchedAt: '2026-12-02T10:00:00' }];
    const inv = { invoiceType: 'T0', invoiceNo: invNo, amountCents: 20000, linkedProIds: ['9001'] };
    const r = matchFormal(inv, dup, R, { books: BOOKS, subRows: [] });
    assert.deepEqual(r.multiLine, { why: 'too_few_lines' });

    const bad = cloneR();
    bad.invoiceMatch.formal.multiLine.legacyFallback.invoicePrefixes = [];
    throwsRuleConfig(() => matchFormal(inv, dup, bad, { books: BOOKS, subRows: [] }),
      /^invoice-match\.json#formal\.multiLine\.legacyFallback\.invoicePrefixes 不能为空$/);

    const off = cloneR();
    off.invoiceMatch.formal.multiLine.legacyFallback.enabled = false;
    const offResult = matchFormal(inv, dup, off, { books: BOOKS, subRows: [] });
    assert.deepEqual(offResult.multiLine, { why: 'no_subtable' });
  });
});

describe('match 总入口：普通票三项匹配 / 缺销方税号阻断 / 豁免票种降级', () => {
  const ordInv = (extra = {}) => ({ invoiceType: '01', invoiceNo: ' A100 ', invoiceDate: '2026-10-01 08:00:00', sellerTaxNo: 'id0045', ...extra });
  const ordCand = (extra = {}) => ({ invoiceNo: 'a100', invoiceDate: '2026-10-01', sellerTaxNo: ' ID0045 ', ...extra });

  test('T0 走形式发票口径', () => {
    const c1 = { invoiceNo: 'T0-001', proId: '9001', amountCents: 48000, bookPeriod: '2026-09', fetchedAt: '2026-12-01T10:00:00' };
    const r = match({ invoiceType: 'T0', invoiceNo: 'T0-001', amountCents: 48000, linkedProIds: ['9001'] }, [c1], R, OPT);
    assert.equal(r.rule, 'formal');
    assert.equal(r.status, 'matched');
    assert.equal(r.hit, c1);
  });

  test('普通票：三项归一化后全等且唯一 → matched', () => {
    const c = ordCand();
    assert.deepEqual(match(ordInv(), [c], R, OPT), { rule: 'ordinary', status: 'matched', reason: 'ok', hit: c });
  });

  test('普通票缺销方税号：阻断待补抓（behavior=block），不降级', () => {
    const r = match(ordInv({ sellerTaxNo: '' }), [], R, OPT);
    assert.deepEqual(r, {
      rule: 'ordinary', status: 'blocked', reason: 'seller_tax_pending', missing: ['sellerTaxNo'], hit: null,
      pendingRefetch: true, pendingSide: 'invoice', label: '待补抓销方税号',
    });
    // 同时缺票号：仍按缺销方税号待补抓（pendingRefetch）处理
    const r2 = match(ordInv({ invoiceNo: '', sellerTaxNo: '' }), [], R, OPT);
    assert.equal(r2.reason, 'seller_tax_pending');
    assert.deepEqual(r2.missing, ['invoiceNo', 'sellerTaxNo']);
    assert.equal(r2.pendingRefetch, true);
    assert.equal(r2.pendingSide, 'invoice');
    // 票种不在 degrade.types 的票（如 04）不降级
    const r3 = match(ordInv({ invoiceType: '04', sellerTaxNo: '' }), [], R, OPT);
    assert.equal(r3.reason, 'seller_tax_pending');
    assert.equal(r3.degraded, undefined);
  });

  test('普通票缺票号（但销方税号在）→ key_incomplete，无待补抓标记', () => {
    const r = match(ordInv({ invoiceNo: '' }), [], R, OPT);
    assert.deepEqual(r, {
      rule: 'ordinary', status: 'blocked', reason: 'key_incomplete', missing: ['invoiceNo'], hit: null,
      pendingRefetch: false, pendingSide: null, label: null,
    });
  });

  test('票号 “0” → invoice_no_invalid；票号=OA 单号 → invoice_no_is_doc_no（都阻断且不待补抓）', () => {
    const r = match(ordInv({ invoiceNo: '0' }), [], R, OPT);
    assert.deepEqual(r, {
      rule: 'ordinary', status: 'blocked', reason: 'invoice_no_invalid', missing: [], hit: null,
      pendingRefetch: false, pendingSide: null, label: null,
    });
    const r2 = match(ordInv({ invoiceNo: 'BX001' }), [], R, { books: BOOKS, docNos: ['bx001'] });
    assert.equal(r2.status, 'blocked');
    assert.equal(r2.reason, 'invoice_no_is_doc_no');
    assert.equal(r2.pendingRefetch, false);
  });

  test('51/61/88/90/95 缺销方税号：按 票号+日期+金额 降级匹配，唯一命中 → matched(degraded)', () => {
    for (const invoiceType of ['51', '61', '88', '90', '95']) {
      const inv = { invoiceType, invoiceNo: `${invoiceType}-001`, invoiceDate: '2026-10-02', sellerTaxNo: '', amountCents: 5000 };
      const c1 = { invoiceNo: `${invoiceType}-001`, invoiceDate: '2026-10-02 09:00', amountCents: 5000, id: 'hit' };
      const r = match(inv, [c1], R, OPT);
      assert.deepEqual(r, {
        rule: 'ordinary', status: 'matched', reason: 'seller_tax_exempt_matched', hit: c1, count: 1,
        degraded: true, degradeType: invoiceType,
      }, invoiceType);
    }
  });

  test('降级匹配：多候选 → manual；零候选 → blocked + noCandidateReason；缺日期/金额 → 回普通待补抓', () => {
    const inv = { invoiceType: '51', invoiceNo: '51-001', invoiceDate: '2026-10-02', sellerTaxNo: '', amountCents: 5000 };
    const c1 = { invoiceNo: '51-001', invoiceDate: '2026-10-02', amountCents: 5000 };
    const c2 = { invoiceNo: '51-001', invoiceDate: '2026-10-02', amountCents: 5000 };

    const multi = match(inv, [c1, c2], R, OPT);
    assert.deepEqual(multi, { rule: 'ordinary', status: 'manual', reason: 'multi_match', hit: null, count: 2, degraded: true, degradeType: '51' });

    const none = match(inv, [{ invoiceNo: '51-001', invoiceDate: '2026-10-03', amountCents: 5000 }, { invoiceNo: '51-001', invoiceDate: '2026-10-02', amountCents: 5001 }], R, OPT);
    assert.deepEqual(none, {
      rule: 'ordinary', status: 'blocked', reason: 'seller_tax_pending', missing: ['sellerTaxNo'], hit: null,
      pendingRefetch: true, pendingSide: 'invoice', degraded: true, degradeType: '51',
      label: '票种无销方税号且易税无同号同日期同金额的票',
    });

    const noDate = match({ ...inv, invoiceDate: '' }, [c1], R, OPT);
    assert.deepEqual(noDate, {
      rule: 'ordinary', status: 'blocked', reason: 'seller_tax_pending', missing: ['invoiceDate', 'sellerTaxNo'], hit: null,
      pendingRefetch: true, pendingSide: 'invoice', label: '待补抓销方税号',
    });
  });

  test('降级候选金额字段可配（candidateAmountField）', () => {
    const r2 = cloneR();
    r2.invoiceMatch.sellerTaxMissing.degrade.candidateAmountField = 'taxCents';
    const inv = { invoiceType: '51', invoiceNo: '51-001', invoiceDate: '2026-10-02', sellerTaxNo: '', amountCents: 5000 };
    const cand = { invoiceNo: '51-001', invoiceDate: '2026-10-02', taxCents: 5000 };
    const r = match(inv, [cand], r2, OPT);
    assert.equal(r.status, 'matched');
    assert.equal(r.degraded, true);
    assert.equal(r.hit, cand);
  });

  test('普通票多候选 → manual/multi_match', () => {
    const c1 = ordCand({ id: 1 });
    const c2 = ordCand({ id: 2 });
    assert.deepEqual(match(ordInv(), [c1, c2], R, OPT), { rule: 'ordinary', status: 'manual', reason: 'multi_match', hit: null, count: 2 });
  });

  test('发票侧齐全、候选缺销方税号且同号同日期 → 阻断待补抓（pendingSide=candidate）', () => {
    const inv = ordInv();
    const pendCand = { invoiceNo: 'A100', invoiceDate: '2026-10-01', sellerTaxNo: '' };
    const otherNo = { invoiceNo: 'B200', invoiceDate: '2026-10-01', sellerTaxNo: '' };
    const otherDate = { invoiceNo: 'A100', invoiceDate: '2026-09-30', sellerTaxNo: '' };
    const r = match(inv, [pendCand, otherNo, otherDate], R, OPT);
    assert.deepEqual(r, {
      rule: 'ordinary', status: 'blocked', reason: 'candidate_seller_tax_pending', missing: ['sellerTaxNo'], hit: null,
      pendingRefetch: true, pendingSide: 'candidate', label: '待补抓销方税号', candidates: [pendCand],
    });
  });

  test('普通票无命中且无待补抓候选 → none/no_candidate；候选空/缺失同样', () => {
    const inv = ordInv();
    const cands = [{ invoiceNo: 'OTHER', invoiceDate: '2026-10-01', sellerTaxNo: 'ID0045' }, { invoiceNo: 'A100', invoiceDate: '2026-10-01', sellerTaxNo: 'OTHER-TAX' }];
    assert.deepEqual(match(inv, cands, R, OPT), { rule: 'ordinary', status: 'none', reason: 'no_candidate', hit: null });
    assert.deepEqual(match(inv, null, R, OPT), { rule: 'ordinary', status: 'none', reason: 'no_candidate', hit: null });
  });

  test('T0 缺金额按形式票口径返回 manual/key_incomplete（不落普通票分支）', () => {
    const r = match({ invoiceType: 'T0', invoiceNo: 'T0-1' }, [], R, OPT);
    assert.equal(r.rule, 'formal');
    assert.equal(r.status, 'manual');
    assert.equal(r.reason, 'key_incomplete');
  });
});

describe('buyerCheck 购买方校验（F-333）', () => {
  test('有税号以税号为准：白名单内通过（大小写/空白不敏感），不在白名单则拒绝', () => {
    assert.deepEqual(buyerCheck({ buyerName: '任意名称', buyerTaxNo: ' id0045 ' }, R), { ok: true, by: 'tax_no' });
    assert.deepEqual(buyerCheck({ buyerName: '示例建工集团有限公司', buyerTaxNo: 'BAD999' }, R), {
      ok: false, code: 'buyer_rejected', by: 'tax_no', reason: '购买方税号 BAD999 不在白名单',
    });
  });

  test('无税号看名称：与白名单完全一致才通过（不做包含/模糊）', () => {
    assert.deepEqual(buyerCheck({ buyerName: ' 示例建工集团有限公司 ', buyerTaxNo: '' }, R), { ok: true, by: 'name' });
    assert.deepEqual(buyerCheck({ buyerName: '示例建工集团有限公司（分公司）', buyerTaxNo: '' }, R), {
      ok: false, code: 'buyer_rejected', by: 'name', reason: '购买方「示例建工集团有限公司（分公司）」不是白名单主体',
    });
    assert.deepEqual(buyerCheck({ buyerName: '示例科技有限公司' }, R), {
      ok: false, code: 'buyer_rejected', by: 'name', reason: '购买方「示例科技有限公司」不是白名单主体',
    });
  });

  test('名称与税号都为空：默认放行（F-310）；配置 missingBehavior=block 时阻断', () => {
    assert.deepEqual(buyerCheck({ buyerName: '', buyerTaxNo: '' }, R), { ok: true, by: null });
    assert.deepEqual(buyerCheck({}, R), { ok: true, by: null });

    const blockR = cloneR();
    blockR.invoiceMatch.buyer.missingBehavior = 'block';
    assert.deepEqual(buyerCheck({ buyerName: '', buyerTaxNo: '' }, blockR), {
      ok: false, code: 'buyer_missing', by: null, reason: '购买方名称与税号都为空（D5：缺源数据阻断）',
    });
    // 其余值按放行处理（只有显式 block 才阻断）
    blockR.invoiceMatch.buyer.missingBehavior = 'warn';
    assert.deepEqual(buyerCheck({}, blockR), { ok: true, by: null });
  });

  test('缺 invoiceBuyer 配置直接抛 RuleConfigError', () => {
    throwsRuleConfig(() => buyerCheck({ buyerName: 'x' }, {}), /^缺少配置 invoice-buyer\.json:invoiceBuyer\.allowKeywords$/);
  });
});
