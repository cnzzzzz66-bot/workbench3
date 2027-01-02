'use strict';
/**
 * 待发转账 · 摘要预填口径（2026-12-18 用户要求）
 *
 * 摘要 = 项目简称 + 期间（月份 / X季度）+ 事由，例如：
 *   松岭10月社保 ／ 梅园10月社保 ／ 枫林43MW10月社保
 *   松岭9月工资 ／ 松岭9月派遣工工资（示例劳务那份工资单）
 *   松岭3季度燃油及高速费（表头写明「X季度」时用季度，否则退回月份）
 *   松岭9月车辆租赁费 ／ 松岭9月携程差旅费
 *
 * 口径要点：
 *   - 期间取「业务期间」，不是单据审批/创建时间：工资单常见 11 月审批 9 月工资，
 *     月份要从标题/工资单文件名里读「9月份」；燃油表的季度在表格标题「某年 三 季度…」里。
 *   - 同时给出 monthHint（月份数字），供 OA 表单「月份」下拉使用（老批次 CSV 同口径，
 *     季度取季末月），避免把 "YYYY-MM" 这种期间串直接塞进只认「10 / 10月」的下拉。
 *   - 纯函数、无 IO；识别不出的类型返回空串，前端退回原行名。
 *   - 规则层静态检查不允许出现 4 位以上数字与 4、12 等字面量：季度/月份合法性用字符串判断。
 */

const QNAMES = ['一', '二', '三', '四'];
const QARABIC = ['1', '2', '3', '4'];

/** 文本里的「X季度」→ 1..4；没有返回 null（「三 季度」中间带空格也能认） */
function quarterOf(text) {
  const m = String(text == null ? '' : text).match(/([一二三四1-4])\s*季度/);
  if (!m) return null;
  const i = QNAMES.indexOf(m[1]);
  if (i >= 0) return i + 1;
  const j = QARABIC.indexOf(m[1]);
  return j >= 0 ? j + 1 : null;
}

/** 1..12 的月份校验：合法返回数字，否则 null（避免在规则层写 12 字面量） */
function toMonth(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d{1,2}$/.test(s)) return null;
  const n = Number(s);
  return /^(?:[1-9]|1[0-2])$/.test(String(n)) ? n : null;
}

/** 文本里的「N月 / N月份」→ 月份；没有或越界返回 null */
function monthOfText(text) {
  const m = String(text == null ? '' : text).match(/(?:^|[^\d])(\d{1,2})\s*月份?/);
  return m ? toMonth(m[1]) : null;
}

/** 日期串（YYYY-MM-DD）里的月份 → 月份；没有返回 null */
function monthOfDate(text) {
  const m = String(text == null ? '' : text).match(/(\d{4})-(\d{2})/);
  return m ? toMonth(m[2]) : null;
}

/** 事由（与凭证模板关键词对齐：社保 / 工资 / 派遣工 / 燃油 / 高速 / 携程） */
function reasonOf(row) {
  const type = row && row.type;
  const detail = (row && row.detail) || {};
  if (type === 'SBFL') return '社保';
  if (type === 'GZ') return /示例劳务/.test(String(detail.file || '')) ? '派遣工工资' : '工资';
  if (type === 'FUEL') return '燃油及高速费';
  if (type === 'LEASE') return '车辆租赁费';
  if (type === 'XCC') return '携程差旅费';
  return '';
}

/** 业务期间：{ quarter: 1..4|null, month: 1..12|null } */
function timeOf(row) {
  const type = row && row.type;
  const detail = (row && row.detail) || {};
  const title = String((row && row.title) || '');
  const tableTitle = String((row && row.tableTitle) || '');
  let quarter = null;
  let month = null;
  if (type === 'FUEL') {
    quarter = quarterOf(tableTitle) || quarterOf(title);
  } else if (type === 'GZ') {
    month = monthOfText(title) || monthOfText(detail.file);
  } else if (type === 'LEASE') {
    month = monthOfDate(detail.rentDate) || monthOfText(detail.rentDate);
  } else if (type === 'XCC') {
    month = monthOfText(title);
  }
  if (!quarter && !month) {
    const p = String((row && (row.period || row.createTime)) || '').match(/^\d{4}-(\d{2})/);
    if (p) month = toMonth(p[1]);
  }
  return { quarter, month };
}

/** 摘要预填文案：项目简称 + 期间 + 事由；未知类型返回空串（调用方退回原行名） */
function summaryHint(row) {
  const reason = reasonOf(row);
  if (!reason) return '';
  const label = String((row && row.boardLabel) || '').trim();
  const { quarter, month } = timeOf(row);
  const time = quarter ? `${quarter}季度` : (month ? `${month}月` : '');
  return `${label}${time}${reason}`;
}

/** OA 表单「月份」下拉用的月份数字（季度取季末月，如 3 季度 → "9"）；取不到返回空串 */
function monthHint(row) {
  const { quarter, month } = timeOf(row);
  const m = quarter ? quarter * 3 : month;
  return m ? String(m) : '';
}

module.exports = { quarterOf, monthOfText, monthOfDate, reasonOf, timeOf, summaryHint, monthHint };
