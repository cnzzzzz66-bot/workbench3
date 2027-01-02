'use strict';
/** 动作定义 · 转账 / 备用金（backend/actions，2026-12-16 第二批迁移） */
const transfer = require('../localwrite/transfer');
const reserve = require('../localwrite/reserve');
const batch = require('../localwrite/batch');
const transferVoucher = require('../localwrite/transfer_voucher');
const transferDecision = require('../localwrite/transferDecision');
const transferDocBatch = require('../localwrite/transferDocBatch');
const transferDocVoucher = require('../localwrite/transferDocVoucher');
const transferManualRows = require('../localwrite/transferManualRows');

module.exports = [
  {
    id: 'transfer.override', method: 'POST', path: '/api/transfer/override',
    kind: 'local', target: 'wb', v3: false, desc: '候选覆写月份/摘要（写 JSON）',
    handler: transfer.override,
  },
  {
    id: 'transfer.manual', method: 'POST', path: '/api/transfer/manual',
    kind: 'local', target: 'wb', v3: false, desc: '手工加候选（写 JSON）',
    handler: transfer.manual,
  },
  {
    id: 'transfer.manualRemove', method: 'POST', path: '/api/transfer/manual/remove',
    kind: 'local', target: 'wb', v3: false, desc: '删手工候选（写 JSON）',
    handler: transfer.manualRemove,
  },
  {
    id: 'transfer.noFlow', method: 'POST', path: '/api/transfer/items/no-flow',
    kind: 'local', target: 'wb', v3: false, desc: '标记无需流程',
    handler: transfer.noFlow,
  },
  {
    id: 'transfer.linkDocs', method: 'POST', path: '/api/transfer/link-docs',
    kind: 'local', target: 'wb', v3: false, desc: '批次项回填 OA 单据并关联凭证',
    handler: transfer.linkDocs,
  },
  {
    id: 'reserve.override', method: 'POST', path: '/api/reserve/override',
    kind: 'local', target: 'wb', v3: false, desc: '候选状态覆写（写 JSON）',
    handler: reserve.override,
  },
  {
    id: 'reserve.batchVoid', method: 'POST', path: '/api/reserve/batch/:id/void',
    kind: 'local', target: 'wb', v3: false, desc: '作废批次',
    handler: reserve.voidBatch,
  },
  {
    id: 'transfer.batchCreate', method: 'POST', path: '/api/transfer/batch',
    kind: 'local', target: 'wb', v3: false, desc: '建转账批次',
    handler: batch.transferBatch,
  },
  {
    id: 'reserve.batchCreate', method: 'POST', path: '/api/reserve/batch',
    kind: 'local', target: 'wb', v3: false, desc: '建补足批次',
    handler: batch.reserveBatch,
  },
  {
    id: 'transfer.voucherPlan', method: 'POST', path: '/api/transfer/voucher-plan',
    kind: 'local', target: 'wb', v3: false, desc: '转账凭证预演',
    handler: transferVoucher.plan,
  },
  {
    id: 'transfer.voucherGenerate', method: 'POST', path: '/api/transfer/voucher',
    kind: 'local', target: 'wb', v3: false, desc: '生成转账/工资凭证草稿（写库）',
    handler: transferVoucher.generate,
  },
  {
    id: 'transfer.docsDecide', method: 'POST', path: '/api/transfer/docs/decide',
    kind: 'local', target: 'wb', v3: true, desc: '待判单据行级处置（归板块/直接发起/忽略，写 JSON）',
    handler: transferDecision.decide,
  },
  {
    id: 'transfer.docsBatchCreate', method: 'POST', path: '/api/transfer/docs/batch',
    kind: 'local', target: 'wb', v3: true, desc: '建单据化转账批次（本地写，不碰 OA）',
    handler: transferDocBatch.createBatch,
  },
  {
    id: 'transfer.docsVoucherGenerate', method: 'POST', path: '/api/transfer/docs/voucher',
    kind: 'local', target: 'wb', v3: true, desc: '单据化生成转账凭证草稿（写 voucher_draft，不写 NCC）',
    handler: transferDocVoucher.generate,
  },
  {
    id: 'transfer.docsManualRows', method: 'POST', path: '/api/transfer/docs/manual-rows',
    kind: 'local', target: 'wb', v3: true, desc: '工资社保单据手动明细行（按单据整表保存，写 JSON，刷新不丢）',
    handler: transferManualRows.save,
  },
];
