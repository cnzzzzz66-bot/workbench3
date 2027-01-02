'use strict';
// 本地演示的写入模拟器（只读演示扩展）：接收前端发来的写请求，按接口家族返回合成结果。
// 边界：不访问网络、不读写业务文件、不连接 OA/NCC/易税；所有返回都是演示数据。
// 由 dev_preview.js 在回环地址上调用，响应统一包成 { ok:true, data }。

const arr = v => (Array.isArray(v) ? v : (v == null ? [] : [v]));
const str = v => String(v == null ? '' : v);
const idsOf = b => [...arr(b.ids), ...arr(b.docIds), ...arr(b.voucherKeys), ...arr(b.oaIds), ...arr(b.rowIds)].map(String);

function demoWrite(method, path, body) {
  const b = body && typeof body === 'object' ? body : {};
  const ids = idsOf(b);
  const note = label => `演示环境：已模拟「${label}」，未写入任何真实系统`;
  const generic = label => ({ apply: b.apply !== false, local: true, simulated: true, blockers: [], warnings: [], note: note(label) });
  const submittedOk = (key, label) => ({
    key, ids: ids.length ? ids : ['demo'], local: false, blockers: [],
    submitted: (ids.length ? ids : ['demo']).map(id => ({
      ok: true, status: 'verified', id, label: label || `${key} #${id}`, localStatus: 'ok',
    })),
  });

  // ── 同步 / 重算 / 余额 ───────────────────────────────────────────────
  if (path === '/api/sync/daily') {
    const sources = arr(b.sources).length ? arr(b.sources).map(String) : ['oa', 'ncc', 'yishui'];
    const results = {};
    for (const s of sources) results[s] = { ok: true, source: s, ms: 1200, runId: 'DEMO-RUN', fetched: 12, items: 12, message: '演示环境：模拟同步完成' };
    return {
      apply: true, key: 'sync.daily', local: false, sources, results, blockers: [],
      submitted: [{ ok: true, label: `同步 ${sources.join('/')}`, ms: 1200 }],
      note: note('每日同步'),
    };
  }
  if (path === '/api/v3/recalc' || path === '/api/sync/recalc') {
    return { apply: true, changed: 5, scanned: 20, stat: { changed: 5, scanned: 20 }, note: note('重算状态') };
  }
  if (path === '/api/finance/refresh') {
    const books = arr(b.books).length ? arr(b.books) : ['proj_a'];
    return {
      data: { period: '2026-12', books, results: books.map(book => ({ ok: true, book })) },
      note: note('抓取 NCC 余额'),
    };
  }
  if (path === '/api/compare/refresh') return generic('重新导入易税快照');
  if (path === '/api/compare/refresh-balance') return { data: { period: '2026-12', results: [{ ok: true, book: 'proj_a' }] }, note: note('刷新余额') };

  // ── 外部写网关：统一提交 / 回读 ─────────────────────────────────────
  if (path === '/api/v3/gateway/submit') {
    return submittedOk(str(b.key) || 'demo.submit');
  }
  if (/^\/api\/v3\/gateway\/dangling\/[^/]+\/readback$/.test(path)) {
    return { status: 'verified', reason: '演示环境：模拟回读核实通过' };
  }
  if (path === '/api/v3/consistency/repair') return generic('一致性质检修复');

  // ── 报销汇总 ────────────────────────────────────────────────────────
  if (path === '/api/reimb/run-all') {
    return {
      job: {
        id: 1, state: 'done', dept: '演示项目',
        items: [
          { name: '零星', dept: '演示项目', state: 'ok', fdId: 'DEMO-FD-001', docs: 2 },
          { name: '差旅', dept: '演示项目', state: 'ok', fdId: 'DEMO-FD-002', docs: 1 },
          { name: '招待', dept: '演示项目', state: 'skip', skipReason: '本轮无待汇总子单' },
          { name: '车辆', dept: '演示项目', state: 'ok', fdId: 'DEMO-FD-003', docs: 1 },
        ],
      },
    };
  }
  if (path === '/api/reimb/mark' || path === '/api/reimb/precheck') return generic('报销汇总动作');

  // ── 发票 / 完税证明上传与登记 ───────────────────────────────────────
  if (/^\/api\/(?:oa\/docs|vouchers)\/[^/]+\/invoice-upload$/.test(path)) {
    if (b.formType === 'form') {
      return {
        invoices: [{ invNo: 'DEMO-FORM-001', amountCents: 100000, yishuiId: 'YS-DEMO-001' }],
        auto: { errors: [] }, conflicts: [], note: '演示环境：已模拟形式发票建票（未提交易税）',
      };
    }
    return {
      invoices: [{ invNo: 'DEMO-INV-001', amountCents: 100000, yishuiId: 'YS-DEMO-001' }],
      conflicts: [], note: '演示环境：已模拟上传识别 1 张发票（未连接易税）',
    };
  }
  if (path === '/api/tax/prepay/upload') {
    return {
      saved: { id: 1 }, header: { period: '2026-12' }, totalText: '100.00',
      rows: [{ tax: '增值税', amountCents: 10000 }], note: '演示环境：已模拟完税证明登记',
    };
  }
  if (path === '/api/tax/prepay/generate') {
    return {
      apply: true, draftNo: 'DR-TAX-DEMO-001', draftId: 201, period: '2026-12',
      lines: [{ summary: '预缴增值税', debitCents: 10000, creditCents: 0 }, { summary: '银行存款', debitCents: 0, creditCents: 10000 }],
      totalDebitCents: 10000, note: note('生成预缴凭证草稿'),
    };
  }
  if (/^\/api\/tax\/prepay\/[^/]+\/(?:void|rows)$/.test(path)) return generic('完税登记调整');

  // ── 凭证草稿 ────────────────────────────────────────────────────────
  if (path === '/api/vouchers/drafts/generate') {
    const draft = { id: 201, draftNo: 'DR-DEMO-001', status: 'draft', period: '2026-12' };
    return { apply: b.apply !== false, count: 1, draftNos: ['DR-DEMO-001'], drafts: [draft], draftId: 201, warnings: [], note: note('生成凭证草稿') };
  }
  if (path === '/api/vouchers/drafts/preview') {
    return { apply: b.apply === true, ok: true, blockers: [], warnings: [], count: 0, drafts: [], note: '演示环境：预检通过（未写入）' };
  }
  if (/^\/api\/vouchers\/drafts\/[^/]+\/(?:bind|cancel|regenerate|switch)$/.test(path)) return generic('凭证草稿处理');

  // ── OA 经办人甲（开票申请表） ───────────────────────────────────────
  if (path === '/api/v3/oa-operator_a/preview') {
    const docIds = arr(b.docIds).map(String);
    return {
      ok: true,
      docs: docIds.map(id => ({ id: Number(id) || id })),
      rows: [], warnings: [],
      totals: { rows: 0, count: 0, amountCents: 0, taxCents: 0, totalCents: 0, amountText: '0.00', totalText: '0.00' },
      note: '演示环境：未读取真实发票，明细为空',
    };
  }
  if (path === '/api/v3/oa-operator_a/apply') {
    return {
      record: {
        id: 9001, status: 'saved', rowCount: Math.max(1, arr(b.docIds).length), totalCents: 0, totalText: '0.00',
        docNos: [], oaDocNo: 'DEMO-OA-0001', oaFdId: 'OAID-DEMO', createdAt: '2027-01-02 22:00',
        note: note('发起开票申请表'),
      },
    };
  }
  if (path === '/api/v3/oa-operator_a/issued-refresh') return { refreshed: true, items: null, note: note('刷新已发起记录') };

  // ── OA 备用金补足 ───────────────────────────────────────────────────
  if (path === '/api/v3/oa-reserve/preview') {
    const keys = arr(b.voucherKeys).map(String);
    return {
      ok: true, voucherKeys: keys, docs: keys.map(k => ({ voucherKey: k })), rows: [], warnings: [],
      main: { rows: 0, totalCents: 0, totalText: '0.00' }, totals: { rows: 0, totalCents: 0, totalText: '0.00' },
      note: '演示环境：预览为合成数据',
    };
  }
  if (path === '/api/v3/oa-reserve/apply') {
    return {
      record: {
        id: 9002, status: 'saved', rowCount: Math.max(1, arr(b.voucherKeys).length), totalCents: 0, totalText: '0.00',
        docNos: [], oaDocNo: 'DEMO-OA-0002', oaFdId: 'OAID-DEMO', createdAt: '2027-01-02 22:00',
        note: note('发起备用金补足表'),
      },
    };
  }
  if (/^\/api\/reserve\/batch\/[^/]+\/(?:run|void|override)$/.test(path)) return generic('备用金批次动作');

  // ── OA 借款 / 收款 / 豁免 / 委托付款 ────────────────────────────────
  if (path === '/api/v3/oa-loan/apply') {
    return { record: { id: 9003, status: 'saved', amountCents: Number(b.amountCents) || 0, docNos: [], oaDocNo: 'DEMO-OA-0003', createdAt: '2027-01-02 22:00', note: note('发起借款单') } };
  }
  if (path === '/api/v3/oa-receipt/apply') {
    const gross = Number(b.grossCents) || 0;
    return {
      record: {
        id: 9004, status: 'saved', grossCents: gross, feeRate: Number(b.feeRate) || 0, feeCents: 0,
        transferCents: gross, docNos: [], oaDocNo: 'DEMO-OA-0004', createdAt: '2027-01-02 22:00', note: note('发起收款单'),
      },
    };
  }
  if (path === '/api/v3/oa-waiver/add') {
    return { id: 9005, docNo: str(b.docNo) || 'DEMO001', title: '演示豁免单', amountCents: 0, invoiceSync: { invoiceRows: 0 }, note: note('新增豁免') };
  }
  if (path === '/api/v3/oa-waiver/revoke') return { apply: true, revoked: 1, note: note('撤销豁免') };

  // ── 待发转账 / 待判单据 / 手工行 ────────────────────────────────────
  if (path === '/api/transfer/docs/manual-rows') {
    const item = { id: 9001, summary: str(b.summary) || '演示手工行', amountCents: Number(b.amountCents) || 123400, period: str(b.period) || '2026-12' };
    return b.dryRun === true ? { dryRun: true, item } : { apply: true, item, note: note('添加手工行') };
  }
  if (path === '/api/transfer/manual/remove' || path === '/api/transfer/manual') {
    return { found: true, dryRun: b.dryRun === true, note: note('删除手工行') };
  }
  if (path === '/api/transfer/docs/decide') return generic('处置待判单据');
  if (path === '/api/transfer/docs/voucher' || path === '/api/transfer/voucher' || path === '/api/transfer/voucher-plan') return generic('转账凭证动作');
  if (['/api/transfer/batch', '/api/reserve/batch', '/api/transfer/docs/batch'].includes(path)) {
    return { apply: true, batchId: 5, itemCount: Math.max(1, ids.length), docCount: Math.max(1, ids.length), totalText: '1,234.00', rows: [], note: note('生成批次') };
  }
  if (path === '/api/v3/entrust-pay/batch') {
    const items = arr(b.items);
    return { batchId: 1, count: Math.max(1, items.length), totalCents: 100000, totalText: '1,000.00', problems: [], note: note('生成委托付款批次') };
  }
  if (/^\/api\/(?:transfer|reserve)\/(?:batch|docs\/batch)\/[^/]+\/(?:run|verify)$/.test(path) || /^\/api\/reserve\/batch\/[^/]+\/void$/.test(path)) {
    return generic('批次执行');
  }
  if (['/api/transfer/refresh', '/api/transfer/comm-refresh', '/api/transfer/comm', '/api/transfer/items/no-flow'].includes(path)) {
    return { started: true, hint: '演示环境：已模拟触发后台任务（不会真正执行）' };
  }

  // ── 月结流程：返回当前流程视图（保持前端视图结构） ─────────────────
  if (/^\/api\/closing\/flow\/(?:generate|cancel|refresh|transfer|complete|unlock)$/.test(path)) {
    return { applied: true, generated: [], note: note('月结流程动作') };
  }
  if (path === '/api/closing/exec/run') return { started: true, state: 'done', hint: '演示环境：已模拟月结执行' };
  if (path === '/api/closing/matrix' || path === '/api/closing/state') return generic('月结状态');

  // ── 同步/刷新类后台动作 ─────────────────────────────────────────────
  if ([
    '/api/oa/grab-tickets', '/api/transfer/docs/manual-rows', '/api/v3/entrust-plan/refresh', '/api/v3/entrust-hist/refresh',
    '/api/settings/ncc-seq/refresh', '/api/settings/ncc-session/refresh', '/api/v3/vouchers/refresh-period',
    '/api/v3/project-profile/safety-fill', '/api/settings/books/discover', '/api/settings/books/reload', '/api/settings/books/verify',
  ].includes(path)) {
    if (path === '/api/settings/ncc-session/refresh') return { ok: true, log: '演示环境：模拟刷新 NCC 会话成功' };
    if (path === '/api/settings/books/verify') return { ok: true, issues: [], note: '演示环境：账簿校验通过' };
    if (path === '/api/settings/books/reload') return { ok: true, reloaded: 1, note: '演示环境：模拟重载账簿' };
    if (path === '/api/settings/books/discover') return { found: [{ key: 'proj_a', label: '演示项目', source: 'demo' }], note: '演示环境：模拟发现账簿' };
    return { started: true, hint: '演示环境：已模拟触发（不会真正执行）' };
  }
  if (path === '/api/settings/aux-fill') {
    return { results: [{ ok: true, label: '部门', name: '演示部门', pk: 'DEMO001', source: 'live' }], summary: { ok: 1, failed: 0 }, message: '演示环境：模拟补档 1 条' };
  }
  if (path === '/api/settings/loan-payee') {
    return { hit: 1, results: [{ ok: true, docNo: 'DEMO0001', rows: [{ company: '示例合作方', amount: '100.00' }] }], message: '演示环境：模拟补抓 1 条' };
  }
  if (path === '/api/settings/form-invoice') {
    return {
      previewOnly: b.apply !== true, project: { proName: '演示项目' }, amountText: '100.00',
      invoice: { no: 'DEMO-FORM-001' }, costType: { name: '演示费用类型' }, subject: { code: '6601' },
      period: '2026-12', bookNo: '1', yishuiId: 'YS-DEMO-001', deductionStatus: 'ok', bookKeepStatus: 'ok',
      steps: [{ step: '预演' }], message: note('形式发票录入'),
    };
  }
  if (path === '/api/settings/subjects/disabled') return { ok: true, note: note('科目停用设置') };
  if (path === '/api/v3/project-profile' || path === '/api/v3/project-profile/copy' || path === '/api/v3/project-profile/restore') {
    return { apply: true, ok: true, note: note('项目档案') };
  }

  // ── 其它本地写：统一返回模拟成功 ────────────────────────────────────
  const seg = path.split('/').filter(Boolean);
  const label = seg.slice(-2).join('/');
  return generic(label);
}

module.exports = { demoWrite };
