// 纯函数：进度映射，替代多个状态标签
//   段状态：done 完成 / current 当前 / todo 未到 / blocked 阻断 / skip 不适用 / unknown 不明
//   只用状态码（接口原值）映射进度，不涉及任何显示文案
//   两种行两套段数：凭证行按 chain 走 3 段（OA·易税·回写，与 2.1 一致）；
//   其它行（OA 单据/待办）按状态码走 4 段（OA·NCC·易税·回写）。

export const STEP_KEYS = ['oa', 'ncc', 'yishui', 'writeback'];
/** 凭证链的三段（2026-12-07 起与 2.1 同口径）：NCC 记账不是门槛，不占段 */
const VOUCHER_STEP_KEYS = ['oa', 'yishui', 'writeback'];

const D = 'done', C = 'current', T = 'todo', S = 'skip';
// 只定位进行中的步骤。终态、跳过、是否待办统一读状态视图。
const BY_STATUS = {
  new: [C, T, T, T],
  waiting_invoice: [C, T, T, T],
  waiting_collection: [D, T, C, T],
  waiting_deduction: [D, T, C, T],
  waiting_voucher: [D, C, D, T],
  waiting_ncc_entry: [D, C, D, T],
  waiting_writeback: [D, D, D, C],
};

const build = arr => STEP_KEYS.map((key, i) => ({ key, state: arr[i] }));

/** 单据行优先用同一响应中的 statusView。旧接口及分面计数只有状态码，回退到 labels.status。 */
export function statusOfRow(row, statusMeta = {}) {
  const code = row?.status || row?.processing_status || row?.processingStatus;
  const meta = code && Object.hasOwn(statusMeta || {}, code) ? statusMeta[code] : null;
  const view = row?.statusView;
  const known = view?.known ?? !!meta;
  const terminal = known && (view?.terminal ?? isTerminalStatus(code, statusMeta));
  return {
    code, known, terminal, group: known ? meta?.group : null,
    exempt: terminal && (view?.exempt ?? !!meta?.exempt),
    todo: known && !terminal && (view?.todo ?? !!meta?.todo),
  };
}

/**
 * @param {object} row 列表行（OA 单据含 status；凭证行含 chain）
 * @param {object} [statusMeta] /api/meta/labels#status（用 group 判异常）
 */
export function stepsOfRow(row, statusMeta = {}) {
  if (!row || typeof row !== 'object') return build([T, T, T, T]);
  const ch = row.chain;
  if (ch && typeof ch === 'object') {
    // 2026-12-30（issue #26 口径收敛）：人工核实 / 结转等 chain.closed=true 的凭证已是闭环，
    //   不再按 oa/yishui/writeback 三个布尔推成「待处理」「未闭环」（与 voucherQuery.chainOf / verdict 同口径）。
    if (ch.closed === true) return VOUCHER_STEP_KEYS.map(key => ({ key, state: D }));
    // 2026-12-07：凭证进度回到 2.1 的三段（OA · 易税 · 回写），不再在中间插 NCC 段。
    // 2.1 口径见 workbench2/frontend/vouchers.html#chainCell：三段都是 chain 事实直读，
    //   true=✓(done) / false=○(todo) / null=—(skip 不适用)；不做状态码推演。
    // 修掉的两个老问题：① OA 未挂时"第一个未完成段"原来是 NCC，视觉上像跳过 OA 直接记账；
    // ② null（无票/结转无需回写）原来渲染成 todo 红点，实际应为不适用。
    // OA 段按占用金额判，oaState='partial'（挂了但没挂满）后端已给 oa=false，自然不算完成。
    const tri = v => (v === true ? D : v === false ? T : S);
    const out = [ch.oa === true || ch.oaExempt === true ? D : T, tri(ch.yishui), tri(ch.writeback)];
    const first = out.indexOf(T);
    if (first >= 0) out[first] = C;
    return VOUCHER_STEP_KEYS.map((key, i) => ({ key, state: out[i] }));
  }
  const { code, terminal, exempt, group } = statusOfRow(row, statusMeta);
  if (terminal) return build(STEP_KEYS.map(() => exempt ? S : D));
  if (group === 'exception') return build(['blocked', T, T, T]);
  if (row.statusView?.known !== false && code && Object.hasOwn(BY_STATUS, code)) return build(BY_STATUS[code]);
  return build(['unknown', 'unknown', 'unknown', 'unknown']);
}

/** 进度是否需要人处理（有 current/blocked） */
export function needsAction(steps) {
  return (steps || []).some(s => s.state === 'current' || s.state === 'blocked');
}

/** 已终结状态：status.json#states 中 group=done 的（已闭环 / 无需处理）。
 *  2026-12-23 收口：状态码清单只来自 /api/meta/labels#status，前端不再写死。 */
export function doneStatuses(statusMeta = {}) {
  return Object.keys(statusMeta || {}).filter(k => isTerminalStatus(k, statusMeta));
}
export function isTerminalStatus(code, statusMeta = {}) {
  return !!code && Object.hasOwn(statusMeta || {}, code) && statusMeta[code]?.group === 'done';
}

/**
 * 「处理」列的统一口径（2026-12-23）：已终结状态一律不再提示需处理；
 * 其余按进度段 blocked / 阻断标记 / 有待办段判定。所有列表共用，避免各页各写一套。
 * @param {object} row
 * @param {object} [statusMeta] /api/meta/labels#status（group=done 即已终结）
 * @param {(row:object)=>boolean} [hasBlockingFlag]
 * @returns {'blocked'|'wait'|'unknown'|null}
 */
export function needOfRow(row, statusMeta = {}, hasBlockingFlag = () => false) {
  // 2026-12-30（issue #26 口径收敛）：后端 verdict 是单一判定入口；老接口没有 verdict 时走下面的 legacy 逻辑。
  if (row && typeof row.verdict === 'string') {
    const v = row.verdict;
    if (v === 'done') return null;
    if (v === 'blocked') return 'blocked';
    if (v === 'wait') return 'wait';
    return 'unknown';   // 不可判定不再静默当作「无需处理」
  }
  const status = statusOfRow(row, statusMeta);
  if (status.terminal) return null;
  if ((!row?.chain && status.group === 'exception') || hasBlockingFlag(row)) return 'blocked';
  if (!row?.chain && status.known) return status.todo ? 'wait' : null;
  return needsAction(stepsOfRow(row, statusMeta)) ? 'wait' : null;
}


/* ── 2026-12-03 P9 §2.5：待发转账的 6 段链路 ──
 * 候选生成 → 已勾选发起（建批次）→ OA 草稿已暂存 → 人工已在 OA 提交 → 凭证草稿已生成 → 已写入 NCC
 * 状态全部来自候选行上的 chain（backend/app/queries/index.js#transferChainOf 读三张表现算），
 * 这里只做"状态 → 6 段"的纯映射，与 stepsOfRow 同一套规则：第一个未完成的段标 current。
 * 电力板块（issueable=false）与人工跳过的行，除"候选"外全部 skip —— 它们本来就不会走后续链路。
 */
export const TRANSFER_STEPS = [
  ['candidate', '候选'], ['batch', '已发起'], ['staged', 'OA暂存'],
  ['submitted', 'OA提交'], ['voucher', '凭证'], ['ncc', 'NCC'],
];

export function stepsOfTransferRow(row) {
  const keys = TRANSFER_STEPS.map(x => x[0]);
  const names = Object.fromEntries(TRANSFER_STEPS);
  const mk = arr => keys.map((key, i) => ({ key, name: names[key], state: arr[i] }));
  if (row && (row.issueable === false || row.skipped)) {
    return mk(keys.map((key, i) => (i === 0 ? D : S)));
  }
  const c = (row && row.chain) || {};
  // 「已发起」但没走本系统批次的（历史台账比对出来的那批），批次两段标"不适用"而不是"卡住"——
  // 否则 24 条已发候选全都显示卡在第 2 段，看起来像系统漏了它们。
  const legacyIssued = c.submitted && !c.batched;
  const arr = [
    D,                            // 候选：能出现在这个列表里就是已生成
    c.batched ? D : (legacyIssued ? S : T),
    c.staged ? D : (legacyIssued ? S : T),
    c.submitted ? D : T,
    c.voucher ? D : T,
    c.ncc ? D : T,
  ];
  const first = arr.indexOf(T);
  if (first >= 0) arr[first] = C;
  return mk(arr);
}
