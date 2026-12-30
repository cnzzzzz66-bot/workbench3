'use strict';
/**
 * 3.0 规则层入口（P2）。全部为纯函数：无 IO、不 require 配置文件，口径由调用方注入已校验的 cfg.rules（R）。
 * 用法：const rules = require('backend/domain/rules'); rules.status.compute(ctx, cfg.rules)
 */
module.exports = {
  kit: require('./_kit'),
  subjectRole: require('./subjectRole'),
  processClassify: require('./processClassify'),
  needInvoice: require('./needInvoice'),
  deduction: require('./deduction'),
  voucher: require('./voucher'),
  voucherRender: require('./voucherRender'),
  voucherSwitch: require('./voucherSwitch'),
  closingVoucher: require('./closingVoucher'),
  closure: require('./closure'),
  status: require('./status'),
  verdict: require('./verdict'),
  exceptions: require('./exceptions'),
  cashflow: require('./cashflow'),
  costAttribution: require('./costAttribution'),
  invoiceLedger: require('./invoiceLedger'),
  labels: require('./labels'),
  oaAmount: require('./oaAmount'),
  invoiceMatch: require('./invoiceMatch'),
  invoiceTickets: require('./invoiceTickets'),
  costType: require('./costType'),
  entrustPayMap: require('./entrustPayMap'),
  voucherNumberMap: require('./voucherNumberMap'),
  projectResolve: require('./projectResolve'),
};
