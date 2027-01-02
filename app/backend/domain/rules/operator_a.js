'use strict';
/**
 * 经办人甲开票申请：源发票明细行 → 开票申请明细行（纯函数，口径参数由调用方经 cfg 注入）
 *
 * 口径（用户 2026-11-10 定，2026-12-31 经办人甲页签沿用）：
 *   ① 行含税金额 = 源发票行价税合计（金额+税额）× 上浮倍数（1.5），四舍五入到分，金额先定死；
 *   ② 数量不变；③ 单价(含税) = 行含税金额 ÷ 数量，截断到配置小数位（2 位，OA 硬校验小数位 ≤ 2）；
 *   ④ 不含税 = round(行含税金额 / (1 + 税率), 2)；⑤ 税额 = 行含税金额 − 不含税；
 *   ⑥ 单价截断产生的尾差不回调金额（用户 2026-11-10 定）。
 * 只做纯计算：不 require 配置、不读写文件、不取系统时间。
 */

const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

/** 截断到指定小数位（不四舍五入） */
function truncTo(x, decimals) {
  const p = Math.pow(10, decimals);
  const n = Number(x) * p;
  return Math.floor(n + Number.EPSILON * Math.abs(n)) / p;
}

/** 单行换算（口径全部来自 cfg：upliftRate / taxRate / priceDecimals / taxRateText） */
function calcLine(row, cfg) {
  const qty = Number(row.qty);
  if (!(qty > 0)) {
    const e = new Error(`明细数量无效：${row.qty}`);
    e.code = 'BAD_INPUT';
    throw e;
  }
  const srcTotal = round2(Number(row.amountNet) + Number(row.taxAmount || 0));
  if (!(srcTotal > 0)) {
    const e = new Error('明细价税合计无效');
    e.code = 'BAD_INPUT';
    throw e;
  }
  const amountWithTax = round2(srcTotal * Number(cfg.upliftRate));
  const priceWithTax = truncTo(amountWithTax / qty, Number(cfg.priceDecimals));
  const amountNet = round2(amountWithTax / (1 + Number(cfg.taxRate)));
  const taxAmount = round2(amountWithTax - amountNet);
  return { sourceTotalWithTax: srcTotal, qty, priceWithTax, amountWithTax, amountNet, taxAmount };
}

/**
 * 多行换算
 * @param {Array<{sourceDocNo?:string,itemName?:string,spec?:string,unit?:string,qty:number,amountNet:number,taxAmount?:number}>} rows
 * @param {{upliftRate:number,taxRate:number,priceDecimals:number,taxRateText:string}} cfg
 */
function calcLines(rows, cfg) {
  const list = Array.isArray(rows) ? rows : [];
  const out = list.map((row, i) => {
    const c = calcLine(row, cfg);
    return {
      seq: i + 1,
      sourceDocNo: String(row.sourceDocNo || ''),
      itemName: String(row.itemName || '').trim(),
      spec: String(row.spec || '').trim(),
      unit: String(row.unit || '').trim(),
      taxRateText: String(cfg.taxRateText || ''),
      ...c,
    };
  });
  const totals = {
    count: out.length,
    sourceTotalWithTax: round2(out.reduce((s, r) => s + r.sourceTotalWithTax, 0)),
    amountWithTax: round2(out.reduce((s, r) => s + r.amountWithTax, 0)),
    amountNet: round2(out.reduce((s, r) => s + r.amountNet, 0)),
    taxAmount: round2(out.reduce((s, r) => s + r.taxAmount, 0)),
  };
  // 单价截断尾差提示（不回调金额）：数量×单价 与 行含税金额 不一致的行
  const priceGap = out
    .filter((r) => round2(r.qty * r.priceWithTax) !== r.amountWithTax)
    .map((r) => ({ seq: r.seq, itemName: r.itemName, qtyTimesPrice: round2(r.qty * r.priceWithTax), amountWithTax: r.amountWithTax }));
  const tol = Number(cfg.checkTolerance || 0);
  const reNet = round2(totals.amountWithTax / (1 + Number(cfg.taxRate)));
  const checks = [
    { name: '含税合计 = 不含税合计 + 税额合计', pass: Math.abs(totals.amountWithTax - round2(totals.amountNet + totals.taxAmount)) <= tol, detail: `${totals.amountWithTax} vs ${round2(totals.amountNet + totals.taxAmount)}` },
    { name: '不含税合计 ≈ 含税合计/(1+税率)', pass: Math.abs(totals.amountNet - reNet) <= tol, detail: `${totals.amountNet} vs ${reNet}` },
    { name: '每行单价小数位不超过配置位数', pass: out.every((r) => String(r.priceWithTax).split('.')[1] === undefined || String(r.priceWithTax).split('.')[1].length <= Number(cfg.priceDecimals)), detail: '全部合规' },
  ];
  return { rows: out, totals, priceGap, checks, ok: checks.every((c) => c.pass) };
}

module.exports = { calcLine, calcLines, round2, truncTo };
