'use strict';
// 配置校验 · OA 与单据：OA 金额口径（标题→表单、按单据种类）、项目归属判定、状态免流程清单、身份名单
const { req, same } = require('./_util');

/**
 * OA 金额（2026-11-26 11:45 裁决，修改 11-25「只认表单」）：
 * 先标题金额，标题无金额再按配置从表单字段取；都取不到阻断，不人工兜底；
 * 按单据种类（2026-11-26 13:38 用户口径）：携程差旅=表单「总金额合计」；付款（资金计划）=表单「金额」；
 * 其他类=无需金额；经办人甲·公章使用审批表=无需金额（2026-12-23）；其余取不到阻断。
 */
function p2OaAmount(c) {
  const r = c.rules;
  const oa = r.oaAmount;
  req(Array.isArray(oa.sourceOrder) && oa.sourceOrder.length === 2, 'OA 金额（11-26 11:45）：oa-amount.json#sourceOrder 必须为 [标题, 表单] 两级');
  req(oa.title && typeof oa.title === 'object' && typeof oa.title.sourceCode === 'string' && oa.title.sourceCode, 'OA 金额（11-26 11:45）：oa-amount.json#title.sourceCode 必填');
  req(oa.sourceOrder[0] === oa.title.sourceCode, 'OA 金额（11-26 11:45）：标题金额必须排在首位（sourceOrder[0] = title.sourceCode）');
  req(Array.isArray(oa.formSourceCodes) && oa.formSourceCodes.length === 1 && oa.sourceOrder[1] === oa.formSourceCodes[0], 'OA 金额（11-26 11:45）：标题之后只能是表单（sourceOrder[1] = formSourceCodes[0]）');
  req(same([...oa.allowedSources].sort(), [...oa.sourceOrder].sort()), 'OA 金额（11-26 11:45）：allowedSources 必须与 sourceOrder 一致（只允许标题与表单，不得含人工 manual 等兜底来源）');
  req(oa.title.sourceCode !== oa.formSourceCodes[0], 'OA 金额：标题与表单来源码不得相同');
  req(!oa.allowedSources.some(s => /manual/i.test(s)), 'OA 金额：不得以人工补录作为金额来源');
  let titleRe = null;
  try { titleRe = new RegExp(oa.title.pattern, String(oa.title.flags || '')); } catch (e) { req(false, `OA 金额：oa-amount.json#title.pattern 不是合法正则：${e.message}`); }
  req(typeof oa.title.pattern === 'string' && oa.title.pattern && Number.isInteger(oa.title.group) && oa.title.group >= 1, 'OA 金额：title.pattern 必填、title.group 为正整数');
  req(new RegExp(`(?:${oa.title.pattern})|`).exec('').length - 1 >= oa.title.group, 'OA 金额：title.pattern 捕获组数不足 title.group');
  req(oa.title.pick === 'first', 'OA 金额：标题多处金额只取第一个（title.pick=first，同 F-282 正则口径）');
  req(titleRe.test('…-8974.40元-示例人员A'), 'OA 金额：title.pattern 须能识别「8974.40元」这类标题金额（F-282 用例）');
  req(oa.fieldPriority && typeof oa.fieldPriority === 'object' && !Array.isArray(oa.fieldPriority), 'OA 金额：fieldPriority 必须为对象（按 process_type 配置表单字段优先级）');
  for (const pt of Object.keys(r.processTypes.types || {})) req(Array.isArray(oa.fieldPriority[pt]), `OA 金额：fieldPriority 缺流程类型 ${pt}（标题无金额时的表单字段口径）`);
  for (const [pt, ks] of Object.entries(oa.fieldPriority)) {
    req(Array.isArray(ks) && ks.every(k => typeof k === 'string' && k && !/_cn$/.test(k)), `OA 金额：fieldPriority.${pt} 只能是规范 field_key，且大写金额（*_cn）不参与`);
  }
  req(typeof oa.blockCode === 'string' && oa.blockCode && r.exceptions.types[oa.blockCode], 'OA 金额：blockCode 必须在 exceptions.json#types 登记');
  for (const k of ['label']) req(typeof oa.title[k] === 'string' && oa.title[k], `OA 金额：title.${k} 必填`);
  req(typeof oa.formStoredLabel === 'string' && oa.formStoredLabel && typeof oa.formFieldLabel === 'string' && oa.formFieldLabel, 'OA 金额：formStoredLabel / formFieldLabel 必填');
  // OA 金额按单据种类（2026-11-26 13:38 用户口径）
  const K = oa.kinds;
  req(K && typeof K === 'object' && Array.isArray(K.list) && K.list.length, 'OA 金额（11-26 13:38）：oa-amount.json#kinds.list 必填（按单据种类的金额口径）');
  req(oa.notRequired && typeof oa.notRequired.code === 'string' && oa.notRequired.code && typeof oa.notRequired.label === 'string' && oa.notRequired.label, 'OA 金额（11-26 13:38）：oa-amount.json#notRequired.code / label 必填（无需金额）');
  req(oa.notRequired.code !== oa.blockCode, 'OA 金额：无需金额状态码不得与阻断码相同');
  const kindKeys = new Set();
  for (const k of K.list) {
    req(k && typeof k.key === 'string' && k.key && !kindKeys.has(k.key), `OA 金额：kinds.list 每项须有唯一 key（${k && k.key}）`); kindKeys.add(k.key);
    req(typeof k.label === 'string' && k.label, `OA 金额：kinds.${k.key}.label 必填`);
    req(k.match && Array.isArray(k.match.processTypes) && k.match.processTypes.length && k.match.processTypes.every(pt => r.processTypes.types[pt]), `OA 金额：kinds.${k.key}.match.processTypes 必须是已登记的流程类型`);
    for (const pk of ['docNoPattern', 'titlePattern']) if (k.match[pk] != null) { try { new RegExp(k.match[pk]); } catch (e) { req(false, `OA 金额：kinds.${k.key}.match.${pk} 不是合法正则`); } }
    req(['block', 'not_required'].includes(k.onMissing), `OA 金额：kinds.${k.key}.onMissing 只能是 block / not_required`);
    if (k.sourceOrder != null) req(Array.isArray(k.sourceOrder) && k.sourceOrder.length && k.sourceOrder.every(s => oa.allowedSources.includes(s)) && !k.sourceOrder.some(s => /manual/i.test(s)), `OA 金额：kinds.${k.key}.sourceOrder 只能取 allowedSources 子集，不得含人工`);
    if (k.fieldNames != null) {
      req(Array.isArray(k.fieldNames) && k.fieldNames.length && k.fieldNames.every(n => typeof n === 'string' && n.trim() === n && n && !/大写/.test(n)), `OA 金额：kinds.${k.key}.fieldNames 须为表单中文字段名（非空、无首尾空白、大写金额不参与）`);
      req(Array.isArray(k.sourceOrder) && k.sourceOrder.includes(oa.formSourceCodes[0]), `OA 金额：kinds.${k.key} 指定了表单字段，sourceOrder 必须含表单`);
    }
    req(k.useStored === undefined || typeof k.useStored === 'boolean', `OA 金额：kinds.${k.key}.useStored 必须为布尔`);
  }
  const kOf = key => K.list.find(k => k.key === key) || null;
  const ctrip = kOf('ctrip'); const fund = kOf('fund_plan'); const other = kOf('other');
  req(ctrip && same(ctrip.fieldNames, ['总金额合计']) && same(ctrip.sourceOrder, [oa.formSourceCodes[0]]) && ctrip.onMissing === 'block', '11-26 13:38：携程差旅（kinds.ctrip）只取表单「总金额合计」，取不到阻断');
  // 脱敏单号不能作为正则验收样本。金额取数和报销分类须认同一种单号。
  const classify = r.processClassify || {};
  const travel = (classify.reportTypes || []).find(t => t.label === classify.ctripReportType);
  req(travel && travel.docNo === '^CLSQD' && ctrip.match.docNoPattern === travel.docNo && same(ctrip.match.processTypes, ['report']),
    '11-26 13:38：携程差旅按 CLSQD 单号识别，且只在报销流程内，单号规则须与 process-classify.json 一致');
  req(fund && same(fund.fieldNames, ['金额']) && same(fund.sourceOrder, [oa.formSourceCodes[0]]) && fund.onMissing === 'block' && fund.useStored !== true, '11-26 13:38：付款（资金计划，kinds.fund_plan）只取表单「金额」，取不到阻断（不认已入库金额）');
  req(fund && fund.match.docNoPattern === r.processClassify.plate.paymentPlanDocNoPattern && same(fund.match.processTypes, ['payment']), '11-26 13:38：资金计划单号规则须与 process-classify.json#plate.paymentPlanDocNoPattern 一致');
  req(other && same(other.match.processTypes, ['other']) && other.onMissing === 'not_required' && !other.match.docNoPattern && !other.match.titlePattern, '11-26 13:38：其他类（kinds.other）不需要金额，取不到为「无需金额」，不阻断');
  const seal = kOf('operator_a_seal');
  req(seal && same(seal.match.processTypes, ['operator_a']) && seal.match.docNoPattern === '^GZSPBFQY' && seal.match.titlePattern === '公章使用审批表' && seal.onMissing === 'not_required', '12-23：经办人甲·公章使用审批表（kinds.operator_a_seal）不需要金额，取不到为「无需金额」');
  const bulk = kOf('bulk_material');
  req(bulk && same(bulk.match.processTypes, ['settle']) && bulk.match.docNoPattern === '^ZYDZCL' && bulk.match.titlePattern === '大宗材料验收单' && same(bulk.fieldNames, ['实际金额合计']) && bulk.onMissing === 'block', '12-25：大宗材料验收单（kinds.bulk_material）在材料采购下，只取表单「实际金额合计」，取不到阻断');
  req(K.list.filter(k => k.onMissing === 'not_required').every(k => same(k.match.processTypes, ['other']) || k.key === 'operator_a_seal'), '11-26 13:38：只有其他类（及经办人甲·公章使用审批表）可以「无需金额」，其余种类取不到金额必须阻断（等用户指定字段，不猜）');
}

/** 项目归属判定配置（project-resolve.json）：表单字段清单 + 项目名/噪声/单据名正则 */
function p2ProjectResolve(c) {
  const pr = c.rules.projectResolve;
  req(pr && pr.fields && typeof pr.fields.projectName === 'string' && pr.fields.projectName
    && Array.isArray(pr.fields.org) && pr.fields.org.length > 0
    && pr.fields.org.every(x => typeof x === 'string' && x.trim() === x && x && x !== pr.fields.projectName),
  'project-resolve.json：fields.projectName 必填，fields.org 须为非空字段名数组且不含重复的项目名称字段');
  req(pr.fields.org.includes('部门名称'), '12-23：项目归属表单字段须包含「部门名称」（经办人甲等项目名写在此字段）');
  req(pr.title && typeof pr.title === 'object', 'project-resolve.json：title 段必填');
  for (const k of ['projectPattern', 'noiseOrgPattern', 'docNamePattern', 'genericOnlyPattern', 'excludePattern', 'companyPattern', 'stripCharsPattern']) {
    let ok = false;
    try { ok = typeof pr.title[k] === 'string' && !!pr.title[k] && !!new RegExp(pr.title[k], k === 'projectPattern' ? String(pr.title.projectFlags || '') : ''); } catch (e) { ok = false; }
    req(ok, `project-resolve.json：title.${k} 必须为合法正则`);
  }
  req(Number.isInteger(pr.title.maxSegmentLength) && pr.title.maxSegmentLength > 0, 'project-resolve.json：title.maxSegmentLength 必须为正整数');
  req(new RegExp(pr.title.projectPattern, String(pr.title.projectFlags || '')).test('松岭项目'), 'project-resolve.json：title.projectPattern 须能识别「松岭项目」这类项目名');
}

/** 免票/免流程（无需处理）状态清单：必须是 states 里 group=done 的已终结状态 */
function p2StatusExempt(c) {
  const st = c.rules.status;
  req(Array.isArray(st.exemptStates) && st.exemptStates.length > 0
    && st.exemptStates.every(k => st.states && st.states[k] && st.states[k].group === 'done'),
  'status.json#exemptStates 必须列出已终结（group=done）的免票/免流程状态');
}

/** 2026-12-08：「我」的名单（OA 单据归类用）必须非空，且不能写别名/简称（OA applicant 是姓名全称） */
function p2Identity(c) {
  const r = c.rules;
  req(r.identity && Array.isArray(r.identity.me) && r.identity.me.length && r.identity.me.every(x => typeof x === 'string' && x.trim()),
    'identity.json#me 必须给出至少一个姓名全称（OA 单据归类「我发起的 / 我接收的」依赖它）');
}

/** 项目借款计息表（项目计息板块）：字段映射 / 明细列 / 单据正则必须齐全合法 */
function p2OaInterest(c) {
  const it = c.rules.oaInterest;
  req(it && typeof it === 'object', 'oa-interest.json：缺少配置');
  req(typeof it.label === 'string' && it.label, 'oa-interest.json：label 必填');
  req(typeof it.processType === 'string' && it.processType, 'oa-interest.json：processType 必填（打印/类型标识，须与 oa-print.json#docTypes 一致）');
  for (const k of ['docNoPattern', 'titlePattern', 'excludeStatusPattern', 'tableNamePattern']) {
    let ok = false;
    try { ok = typeof it[k] === 'string' && !!it[k] && !!new RegExp(it[k]); } catch (e) { ok = false; }
    req(ok, `oa-interest.json：${k} 必须为合法正则`);
  }
  req(it.fields && typeof it.fields === 'object', 'oa-interest.json：fields 必填');
  for (const k of ['date', 'code', 'total']) req(typeof it.fields[k] === 'string' && it.fields[k].trim() === it.fields[k] && !!it.fields[k], `oa-interest.json：fields.${k} 必须为非空字段名`);
  req(it.columns && typeof it.columns === 'object', 'oa-interest.json：columns 必填');
  for (const k of ['project', 'loanBalance', 'rate', 'startDate', 'endDate', 'interest', 'remark']) req(typeof it.columns[k] === 'string' && it.columns[k].trim() === it.columns[k] && !!it.columns[k], `oa-interest.json：columns.${k} 必须为非空列名`);
  // 2026-12-28 用户口径：项目计息生成凭证参考松岭 2026-09 第48号凭证（借 660399 / 贷 100501 客商 / 摘要 {quarter}季度项目借款计息）
  const V = it.voucher;
  req(V && typeof V === 'object', 'oa-interest.json：voucher 必填（项目计息生成凭证口径）');
  req(typeof V.summaryTemplate === 'string' && /\{quarter\}/.test(V.summaryTemplate), 'oa-interest.json#voucher：summaryTemplate 必须含 {quarter}');
  for (const side of ['debit', 'credit']) {
    req(V[side] && typeof V[side] === 'object' && typeof V[side].code === 'string' && V[side].code.trim() && typeof V[side].name === 'string' && V[side].name.trim(),
      `oa-interest.json#voucher：${side}.code / ${side}.name 必填`);
  }
  req(V.credit.aux && typeof V.credit.aux === 'object' && typeof V.credit.aux.counterparty === 'string' && V.credit.aux.counterparty.trim(),
    'oa-interest.json#voucher：credit.aux.counterparty 必填（贷方 100501 的客商辅助）');
  req(V.existingVoucher && typeof V.existingVoucher.summaryKeyword === 'string' && V.existingVoucher.summaryKeyword.trim(),
    'oa-interest.json#voucher：existingVoucher.summaryKeyword 必填（判已有 NCC 凭证用）');
  // 2026-12-28 项目负责人：计息草稿写入 NCC 自动声明「本凭证无流程」（oa_exempt=1）
  const AE = V.autoOaExempt;
  req(AE && typeof AE === 'object' && typeof AE.enabled === 'boolean', 'oa-interest.json#voucher.autoOaExempt 必填（enabled 布尔：计息草稿写 NCC 自动声明无流程）');
  req(typeof AE.sourceType === 'string' && !!AE.sourceType.trim(), 'oa-interest.json#voucher.autoOaExempt.sourceType 必填（自动声明无流程的草稿 source_type）');
  req(typeof AE.note === 'string' && !!AE.note.trim(), 'oa-interest.json#voucher.autoOaExempt.note 必填（自动声明无流程的备注）');
  // 2026-12-28 项目负责人口径：计息明细列表「进度/状态」沿用 OA 单据状态字典，不新造状态码（列表不再单列凭证号）
  const RS = it.rowStatus;
  req(RS && typeof RS === 'object', 'oa-interest.json：rowStatus 必填（计息明细行进度/状态映射）');
  for (const k of ['pending', 'draft', 'posted']) {
    req(typeof RS[k] === 'string' && !!(c.rules.status.states || {})[RS[k]],
      `oa-interest.json#rowStatus.${k} 必须为 status.json#states 中登记的状态码`);
  }
  req(Array.isArray(RS.draftWrittenStatuses) && RS.draftWrittenStatuses.length > 0 && RS.draftWrittenStatuses.every(x => typeof x === 'string' && x),
    'oa-interest.json#rowStatus.draftWrittenStatuses 必须为非空字符串数组（草稿已写入 NCC 的状态）');
}

/**
 * 2026-12-25 用户裁决：OA 流程差异化呈现（oa-flow-layout.json）
 *   非账务类流程（documentTypes）只能是不进凭证、不需要发票的类型（process-types.json#types[].voucherTemplate=null 且 needsInvoice=false）；
 *   每类流程都要登记「主要信息」字段表（summaryFields，@ 开头为派生项，必须在 summaryLabels 有文案）；列表业务列（documentColumns）非空。
 */
function p2OaFlowLayout(c) {
  const L = c.rules.oaFlowLayout; const T = c.rules.processTypes.types || {};
  req(L && typeof L === 'object', 'oa-flow-layout.json：缺少配置');
  req(Array.isArray(L.documentTypes) && L.documentTypes.length > 0, 'oa-flow-layout.json：documentTypes 必须为非空数组');
  for (const t of L.documentTypes) {
    const ty = T[t];
    req(!!ty, `oa-flow-layout.json：documentTypes 含未登记流程类型 ${t}`);
    req(ty.voucherTemplate == null && ty.needsInvoice === false, `oa-flow-layout.json：documentTypes 只能登记不走账不要求发票的类型（${t} 有凭证模板或需要发票）`);
  }
  req(Array.isArray(L.documentColumns) && L.documentColumns.length > 0, 'oa-flow-layout.json：documentColumns 必须为非空数组');
  const colKeys = new Set();
  for (const col of L.documentColumns) {
    req(col && typeof col.key === 'string' && col.key && typeof col.label === 'string' && col.label, 'oa-flow-layout.json：documentColumns 每项必须有 key 与中文 label');
    req(!colKeys.has(col.key), `oa-flow-layout.json：documentColumns.key 重复（${col.key}）`);
    colKeys.add(col.key);
  }
  req(L.summaryLabels && typeof L.summaryLabels === 'object' && Object.keys(L.summaryLabels).length > 0, 'oa-flow-layout.json：summaryLabels 必填');
  for (const [k, v] of Object.entries(L.summaryLabels)) req(k.startsWith('@') && typeof v === 'string' && !!v, `oa-flow-layout.json：summaryLabels.${k} 须为 @ 开头的派生项且文案非空`);
  req(L.summaryFields && typeof L.summaryFields === 'object', 'oa-flow-layout.json：summaryFields 必填');
  for (const t of Object.keys(T)) {
    const list = L.summaryFields[t];
    req(Array.isArray(list), `oa-flow-layout.json：summaryFields 缺流程类型 ${t}`);
    for (const f of list) {
      req(typeof f === 'string' && !!f, `oa-flow-layout.json：summaryFields.${t} 只能是非空字段 key`);
      if (f.startsWith('@')) req(!!L.summaryLabels[f], `oa-flow-layout.json：summaryFields.${t} 用了未登记的派生项 ${f}`);
    }
  }
  req(Array.isArray(L.formHideKeys) && L.formHideKeys.every(k => typeof k === 'string' && !!k), 'oa-flow-layout.json：formHideKeys 必须为字符串数组');
  req(Number.isInteger(L.formMaxFields) && L.formMaxFields > 0, 'oa-flow-layout.json：formMaxFields 必须为正整数');
  // 2026-12-28 项目负责人拍板形态 C：OA 列表按流程换列 + 关键字段清洗（listColumns / listValueClean / receiptFeeRules）
  const docTypeSet = new Set((L.documentTypes || []).map(String));
  const accounting = Object.keys(T).filter(k => T[k] && T[k].voucherTemplate != null && !docTypeSet.has(k));
  req(L.listColumns && typeof L.listColumns === 'object', 'oa-flow-layout.json：listColumns 必填（形态 C 各账务流程业务列）');
  const DERIVES = ['reportType', 'counterparty', 'invoiceSeller', 'receiptPlatformFee', 'receiptOrgFee',
    'reviewContractNo', 'subtableField', 'yearMonth', 'monthNumber'];
  for (const t of accounting) {
    const cols = L.listColumns[t];
    req(Array.isArray(cols) && cols.length > 0, `oa-flow-layout.json：listColumns 缺账务流程 ${t} 的列清单`);
    const seen = new Set();
    for (const c of cols) {
      req(c && typeof c.key === 'string' && c.key && typeof c.label === 'string' && c.label, `oa-flow-layout.json：listColumns.${t} 每列必须有 key 与中文 label`);
      req(!seen.has(c.key), `oa-flow-layout.json：listColumns.${t} 列 key 重复（${c.key}）`);
      seen.add(c.key);
      req(c.type === undefined || c.type === 'text' || c.type === 'money', `oa-flow-layout.json：listColumns.${t}.${c.key} type 只能是 text/money`);
      if (c.derive !== undefined) {
        req(DERIVES.includes(c.derive), `oa-flow-layout.json：listColumns.${t}.${c.key} derive 未登记（${c.derive}）`);
        if (c.derive === 'receiptPlatformFee' || c.derive === 'receiptOrgFee') req(c.type === 'money', `oa-flow-layout.json：listColumns.${t}.${c.key} 管理费列 type 必须为 money`);
        // 2026-12-29 补缺派生项的参数约束
        if (c.derive === 'reviewContractNo') req(typeof c.refField === 'string' && !!c.refField, `oa-flow-layout.json：listColumns.${t}.${c.key} derive=reviewContractNo 必须给 refField（引用的评审单标题字段名）`);
        if (c.derive === 'subtableField') req(typeof c.subtable === 'string' && !!c.subtable && typeof c.subtableField === 'string' && !!c.subtableField, `oa-flow-layout.json：listColumns.${t}.${c.key} derive=subtableField 必须给 subtable 与 subtableField`);
        if (c.derive === 'yearMonth' || c.derive === 'monthNumber') req(Array.isArray(c.dateFields) && c.dateFields.length > 0 && c.dateFields.every(x => typeof x === 'string' && !!x), `oa-flow-layout.json：listColumns.${t}.${c.key} derive=${c.derive} 必须给 dateFields（日期候选字段 key）`);
      } else {
        req(Array.isArray(c.fields) && c.fields.length > 0 && c.fields.every(x => typeof x === 'string' && !!x), `oa-flow-layout.json：listColumns.${t}.${c.key} 必须给 fields（候选字段 key）或 derive`);
      }
      if (c.fallback !== undefined) req(c.fallback === 'applicant', `oa-flow-layout.json：listColumns.${t}.${c.key} fallback 只能是 applicant`);
      if (c.fallbackField !== undefined) req(typeof c.fallbackField === 'string' && !!c.fallbackField, `oa-flow-layout.json：listColumns.${t}.${c.key} fallbackField 必须为非空字段 key`);
      if (c.max !== undefined) req(Number.isInteger(c.max) && c.max > 0, `oa-flow-layout.json：listColumns.${t}.${c.key} max 必须为正整数`);
      if (c.titlePattern !== undefined) {
        let ok = false; try { ok = typeof c.titlePattern === 'string' && !!c.titlePattern && !!new RegExp(c.titlePattern); } catch (e) { ok = false; }
        req(ok, `oa-flow-layout.json：listColumns.${t}.${c.key} titlePattern 必须为合法正则`);
      }
      if (c.titleKeywords !== undefined) {
        req(Array.isArray(c.titleKeywords) && c.titleKeywords.length > 0
          && c.titleKeywords.every(k => k && typeof k.contains === 'string' && !!k.contains && typeof k.value === 'string' && !!k.value),
        `oa-flow-layout.json：listColumns.${t}.${c.key} titleKeywords 必须为 [{contains,value}] 非空数组`);
      }
    }
  }
  for (const t of docTypeSet) req(L.listColumns[t] === undefined, `oa-flow-layout.json：listColumns 不得给非账务类流程 ${t} 配列（它们走 documentColumns）`);
  const LI = L.listIdentity;
  req(LI && typeof LI === 'object', 'oa-flow-layout.json：listIdentity 必填（列表日期/单号/发起人前置列口径）');
  req(typeof LI.dateFirst === 'boolean', 'oa-flow-layout.json：listIdentity.dateFirst 必须为布尔值');
  req(Array.isArray(LI.applicantTypes) && LI.applicantTypes.every(t => typeof t === 'string' && accounting.includes(t)),
    'oa-flow-layout.json：listIdentity.applicantTypes 只能列账务流程类型');
  const VC = L.listValueClean;
  req(VC && typeof VC === 'object', 'oa-flow-layout.json：listValueClean 必填（列表关键字段清洗口径）');
  for (const k of ['stripPrefixPattern', 'unknownPattern', 'pkPattern']) {
    let ok = false; try { ok = typeof VC[k] === 'string' && !!VC[k] && !!new RegExp(VC[k]); } catch (e) { ok = false; }
    req(ok, `oa-flow-layout.json：listValueClean.${k} 必须为合法正则`);
  }
  const RF = L.receiptFeeRules;
  req(RF && typeof RF === 'object' && typeof RF.platformFieldName === 'string' && !!RF.platformFieldName.trim(), 'oa-flow-layout.json：receiptFeeRules.platformFieldName 必填（收工程款「其他」列名）');
  req(RF.orgRatePctByBook && typeof RF.orgRatePctByBook === 'object', 'oa-flow-layout.json：receiptFeeRules.orgRatePctByBook 必填（按账簿的机关管理费费率%）');
  for (const [bk, v] of Object.entries(RF.orgRatePctByBook)) req(typeof v === 'number' && v > 0 && v <= 100, `oa-flow-layout.json：receiptFeeRules.orgRatePctByBook.${bk} 必须为 0–100 的费率（%）`);
  if (RF.platformRatePctByBook !== undefined) for (const [bk, v] of Object.entries(RF.platformRatePctByBook)) req(typeof v === 'number' && v > 0 && v <= 100, `oa-flow-layout.json：receiptFeeRules.platformRatePctByBook.${bk} 必须为 0–100 的费率（%）`);
}

function p2VoucherTodo(c) {
  const s = c.rules.status;
  req(typeof s.inScopeCode === 'string' && s.inScopeCode.trim(), 'status.json 须设置 inScopeCode');
  const groups = Array.isArray(s.todoGroups) ? s.todoGroups.filter(g => g?.key === 'voucher') : [];
  const states = groups[0]?.states;
  req(groups.length === 1 && Array.isArray(states) && states.length && new Set(states).size === states.length &&
    states.every(key => typeof key === 'string' && s.states[key]?.todo === true && s.states[key].group !== 'done'),
  'status.json 凭证待办须唯一分组，状态须为已登记、非终态且不重复的待办');
}

/**
 * verdict 单一判定入口配置（issue #26 口径收敛，2026-12-30）：
 *   group→verdict 全覆盖；pending 的 todo 必须显式布尔；blockingFlagCodes 必须是配置里 blocking 的 flag；
 *   chainBlockVerdict 覆盖 labels.json#chain 的全部 block 键。
 */
function p2Verdict(c) {
  const r = c.rules;
  const V = r.status && r.status.verdict;
  req(V && typeof V === 'object', 'status.json#verdict 必填（verdict 单一判定入口）');
  req(V.version === 'verdict-v1.0', 'status.json#verdict.version 必须为 verdict-v1.0');
  const allowed = ['done', 'wait', 'blocked', 'unknown'];
  req(allowed.includes(V.unknownVerdict), 'status.json#verdict.unknownVerdict 必须为 done/wait/blocked/unknown 之一');
  req(V.groupVerdict && typeof V.groupVerdict === 'object', 'status.json#verdict.groupVerdict 必填');
  req(V.groupVerdict.done === 'done', 'status.json#verdict.groupVerdict.done 必须为 done（终态优先，不得改判为需处理）');
  for (const g of Object.values(V.groupVerdict)) req(allowed.includes(g), `status.json#verdict.groupVerdict 值「${g}」非法`);
  for (const [k, s] of Object.entries(r.status.states || {})) {
    req(V.groupVerdict[s.group], `status.json#verdict.groupVerdict 缺 group=${s.group}（states.${k}）`);
    if (s.group === 'pending') req(s.todo === true || s.todo === false, `status.json#states.${k}.todo 必须显式布尔（verdict 投影依赖它）`);
  }
  const stm = (r.invoiceMatch || {}).sellerTaxMissing || {};
  const blocking = new Set([r.oaAmount.blockCode]);
  if (stm.behavior === 'block') { if (stm.flag) blocking.add(stm.flag); if (stm.candidateFlag) blocking.add(stm.candidateFlag); }
  req(Array.isArray(V.blockingFlagCodes), 'status.json#verdict.blockingFlagCodes 必须为数组');
  for (const f of V.blockingFlagCodes) req(blocking.has(f), `verdict.blockingFlagCodes「${f}」不是配置里 blocking 的 flag`);
  const chainKeys = Object.keys((r.labels || {}).chain || {}).filter(k => k !== 'closed');
  req(V.chainBlockVerdict && typeof V.chainBlockVerdict === 'object', 'status.json#verdict.chainBlockVerdict 必填');
  for (const k of chainKeys) req(V.chainBlockVerdict[k], `verdict.chainBlockVerdict 缺 labels.chain 的 block 键 ${k}`);
  for (const [k, v] of Object.entries(V.chainBlockVerdict)) req(['wait', 'blocked', 'unknown'].includes(v), `verdict.chainBlockVerdict.${k} 只能是 wait/blocked/unknown`);
}

function p2VoucherPrecheck(c) {
  const s = c.rules.status;
  const pair = s.flow?.voucherAbsent;
  const group = s.todoGroups?.find(g => g.key === 'voucher');
  req(Array.isArray(pair) && pair.length === 2 && pair.every(x => typeof x === 'string' && x.trim()) &&
    group?.states?.includes(pair[0]) && s.actions?.[pair[1]]?.role &&
    [s.flow.draftNotExported, s.flow.draftNotBound].every(d => d?.[0] !== pair[0] && d?.[1] !== pair[1]),
  'status.json 的 flow.voucherAbsent 应为待生成状态与可执行动作，不能指向已有草稿的待录入环节');
}

function p2DraftSelection(c) {
  const { draftRank: rank, draftPendingStatuses: pending, draftExportedStatus: exported,
    draftCancelledStatus: cancelled } = c.rules.status;
  const written = c.rules.oaInterest?.rowStatus?.draftWrittenStatuses;
  const registered = c.rules.enums?.voucher_draft?.status;
  req(rank && typeof rank === 'object' && !Array.isArray(rank) && Array.isArray(pending) && pending.length &&
    Array.isArray(written) && registered,
    'status.json 须配置草稿优先级 draftRank 和待导出状态 draftPendingStatuses');
  const states = [...pending, exported, cancelled, ...written];
  const ranked = key => typeof key === 'string' && key.trim() && Object.hasOwn(rank, key)
    && Number.isSafeInteger(rank[key]) && rank[key] >= 0;
  req(new Set(states).size === states.length && states.every(ranked) &&
    Object.keys(registered).every(ranked) && Object.keys(rank).length === states.length,
    'status.json#draftRank 须完整覆盖草稿状态，待导出、已导出、作废和已写入状态不可重叠，优先级须为非负整数');
  req(rank[cancelled] === 0 && pending.every(key => rank[key] < rank[exported]) &&
    written.includes(c.rules.closure?.postedDraftStatus) && written.every(key => rank[key] > rank[exported]),
    'status.json#draftRank 须保留已写入历史优先于已导出、已导出优先于待导出，且作废优先级为零');
}

function p2TransferCandidates(c) {
  const spec = c.rules.transferCandidates;
  const text = s => typeof s === 'string' && s.trim().length > 0;
  function check(source, key) {
    let re;
    try { if (text(source)) re = new RegExp(source); } catch (_) { /* 统一报告配置字段 */ }
    req(re && !re.test(''), `transfer-candidates.json ${key} 正则缺失、无效或能匹配空文本`);
  }
  check(c.rules.transferBoards?.powerMark, 'transfer-boards.json#powerMark');
  req(Array.isArray(spec?.projects) && spec.projects.length, 'transfer-candidates.json 缺少候选项目');
  const keys = new Set(), patterns = new Set();
  for (const p of spec.projects) {
    req(text(p?.key) && text(p.label) && !keys.has(p.key) && (p.powerOnly === undefined || typeof p.powerOnly === 'boolean'),
      'transfer-candidates.json 项目键重复、缺少名称或主体标记错误');
    check(p.pattern, p.key);
    const id = JSON.stringify([!!p.powerOnly, p.pattern]);
    req(!patterns.has(id), 'transfer-candidates.json 同一主体的项目正则不能重复');
    patterns.add(id); keys.add(p.key);
  }
  const linked = new Set();
  for (const b of c.books.books) {
    for (const name of ['projectKeys', 'keywords', 'exclude']) {
      req(b[name] === undefined || (Array.isArray(b[name]) && b[name].every(text)),
        `transfer-candidates.json 账簿 ${b.key} 的 ${name} 须为非空文本列表`);
    }
    const hits = [b.key, ...(b.projectKeys || [])].filter(key => keys.has(key));
    req(hits.length <= 1 && !linked.has(hits[0]), 'transfer-candidates.json 账簿与候选项目存在重复关联');
    if (hits.length) linked.add(hits[0]);
  }
  for (const key of ['withdrawn', 'socialHeader', 'payrollFile', 'laborFile', 'payrollHeader',
    'travelTitle', 'travelDepartment', 'travelProject']) check(spec.patterns?.[key], key);
  const labels = new Set();
  for (const key of ['social', 'salary', 'fuel', 'lease', 'travel']) {
    const kind = spec.kinds?.[key];
    req(text(kind?.label) && !labels.has(kind.label), `transfer-candidates.json ${key} 分类名称缺失或重复`);
    labels.add(kind.label);
    check(kind.pattern, key);
  }
}

/**
 * OA 流程「豁免」页签配置（2026-12-31 用户拍板）：oa-waiver.json
 * 规则参数只放配置：单号格式、OA 流程状态判定正则（办结/废弃）、快照与抓取工具路径、超时、列表上限。
 */
function p2OaWaiver(c) {
  const w = c.rules.oaWaiver;
  const tag = 'oa-waiver.json';
  req(w && typeof w === 'object', `${tag} 缺失`);
  const isRe = (s) => { if (typeof s !== 'string' || !s) return false; try { new RegExp(s); return true; } catch (e) { return false; } };
  req(isRe(w.docNo && w.docNo.pattern), `${tag}：docNo.pattern 必须为合法正则`);
  req(new RegExp(w.docNo.pattern).test('TEST-DOC-0001'), `${tag}：docNo.pattern 须接受常规单号（字母数字与连字符）`);
  req(typeof w.docNo.label === 'string' && w.docNo.label.trim(), `${tag}：docNo.label 必填`);
  req(isRe(w.flowStatus && w.flowStatus.donePattern), `${tag}：flowStatus.donePattern 必须为合法正则`);
  req(isRe(w.flowStatus && w.flowStatus.deadPattern), `${tag}：flowStatus.deadPattern 必须为合法正则`);
  req(w.flowStatus.donePattern !== w.flowStatus.deadPattern, `${tag}：办结与废弃状态正则不得相同`);
  req(typeof w.flowStatus.deadNote === 'string' && w.flowStatus.deadNote.trim(), `${tag}：flowStatus.deadNote 必填`);
  for (const k of ['myflow', 'form', 'units']) req(typeof w.snapshot?.[k] === 'string' && w.snapshot[k].trim(), `${tag}：snapshot.${k} 必填`);
  req(typeof w.fetch?.formTool === 'string' && w.fetch.formTool.trim(), `${tag}：fetch.formTool 必填`);
  req(typeof w.fetch?.unitsTool === 'string' && w.fetch.unitsTool.trim(), `${tag}：fetch.unitsTool 必填`);
  req(Number.isInteger(w.fetch.timeoutMs) && w.fetch.timeoutMs >= 1000, `${tag}：fetch.timeoutMs 须为不小于 1000 的整数（毫秒）`);
  req(isRe(w.fetch.unitsTitlePattern), `${tag}：fetch.unitsTitlePattern 必须为合法正则`);
  req(Array.isArray(w.category?.rules) && w.category.rules.length > 0, `${tag}：category.rules 必填（标题分类正则→标签）`);
  for (const r of w.category.rules) {
    req(isRe(r && r.pattern) && typeof r.label === 'string' && r.label.trim(), `${tag}：category.rules 每项须有合法 pattern 与非空 label`);
  }
  req(typeof w.category?.defaultLabel === 'string' && w.category.defaultLabel.trim(), `${tag}：category.defaultLabel 必填`);
  req(Number.isInteger(w.list?.limit) && w.list.limit > 0, `${tag}：list.limit 须为正整数`);
  req(Number.isInteger(w.noteMaxLen) && w.noteMaxLen > 0, `${tag}：noteMaxLen 须为正整数`);
}

/**
 * OA 流程「经办人甲」页签配置（2026-12-31 用户需求）：oa-operator_a.json
 * 规则参数只放配置：源单据单号正则、OA 模板/字段映射、上浮倍数/税率/小数位、发票明细表头标签、发起超时。
 */
function p2OaOperatorA(c) {
  const f = c.rules.oaOperatorA;
  const tag = 'oa-operator_a.json';
  req(f && typeof f === 'object', `${tag} 缺失`);
  const isRe = (s) => { if (typeof s !== 'string' || !s) return false; try { new RegExp(s); return true; } catch (e) { return false; } };
  const text = (s) => typeof s === 'string' && s.trim().length > 0;
  req(text(f.processType), `${tag}：processType 必填`);
  req(c.rules.processTypes.types[f.processType], `${tag}：processType 必须在 process-types.json 登记`);
  req(isRe(f.docNo && f.docNo.pattern), `${tag}：docNo.pattern 必须为合法正则`);
  req(new RegExp(f.docNo.pattern).test('LFRLXFYBXD(ACF)202612001'), `${tag}：docNo.pattern 须匹配经办人甲零星报销单号`);
  req(!new RegExp(f.docNo.pattern).test('KPSQ（FQY）202611006'), `${tag}：docNo.pattern 不得把开票申请表当源单据`);
  req(text(f.docNo.label), `${tag}：docNo.label 必填`);
  req(/^(?:[0-9a-f]{32}|OAID\d+)$/.test(String(f.templateId || '')), `${tag}：templateId 须为 32 位十六进制`);
  req(text(f.addUrl) && f.addUrl.includes(f.templateId), `${tag}：addUrl 必填且须指向 templateId`);
  req(isRe(f.resultDocNoPattern) && new RegExp(f.resultDocNoPattern).test('KPSQ（FQY）202611006'), `${tag}：resultDocNoPattern 须能匹配开票申请表编号`);
  req(text(f.invoiceTypeText), `${tag}：invoiceTypeText 必填`);
  req(Number(f.upliftRate) > 1, `${tag}：upliftRate 须大于 1（当前 1.5）`);
  req(Number(f.taxRate) > 0 && Number(f.taxRate) < 1, `${tag}：taxRate 须在 0~1 之间（当前 0.13）`);
  req(text(f.taxRateText), `${tag}：taxRateText 必填`);
  req(Number.isInteger(f.priceDecimals) && f.priceDecimals >= 0 && f.priceDecimals <= 4, `${tag}：priceDecimals 须为 0~4 的整数`);
  req(text(f.zeroValue), `${tag}：zeroValue 必填`);
  req(Number.isInteger(f.amountToleranceCents) && f.amountToleranceCents >= 0, `${tag}：amountToleranceCents 须为非负整数`);
  const F = f.fields || {};
  for (const k of ['deptId', 'deptName', 'invoiceType', 'totalWithTax', 'totalNet', 'totalTax', 'detailTable', 'detailTableKey']) req(text(F[k]), `${tag}：fields.${k} 必填`);
  req(/^fd_[0-9a-f]+$/.test(String(F.detailTableKey || '')) && F.detailTable === 'TABLE_DL_' + F.detailTableKey, `${tag}：fields.detailTableKey 须为 fd_ 开头且与 detailTable 对应`);
  for (const k of ['itemName', 'spec', 'unit', 'qty', 'priceWithTax', 'amountWithTax', 'taxRate', 'taxAmount', 'amountNet']) req(text(F.detail && F.detail[k]), `${tag}：fields.detail.${k} 必填`);
  req(Array.isArray(F.zeroFields) && F.zeroFields.length > 0 && F.zeroFields.every(text), `${tag}：fields.zeroFields 须为非空列表`);
  req(text(f.department && f.department.id) && text(f.department && f.department.name), `${tag}：department.id / department.name 必填`);
  req(f.signFdAttId === '' || /^(?:[0-9a-f]{32}|OAID\d+)$/.test(String(f.signFdAttId || '')), `${tag}：signFdAttId 须为空或 32 位十六进制`);
  req(Number.isInteger(f.staleMinutes) && f.staleMinutes > 0, `${tag}：staleMinutes 须为正整数`);
  req(Number.isInteger(f.list && f.list.limit) && f.list.limit > 0, `${tag}：list.limit 须为正整数`);
  req(Number.isInteger(f.list.recordsLimit) && f.list.recordsLimit > 0, `${tag}：list.recordsLimit 须为正整数`);
  req(text(f.purposeField), `${tag}：purposeField 必填`);
  const P = f.invoiceParse || {};
  for (const k of ['itemName', 'spec', 'unit', 'qty', 'price', 'amount', 'taxRate', 'taxAmount']) req(text(P.headers && P.headers[k]), `${tag}：invoiceParse.headers.${k} 必填`);
  req(Number.isInteger(P.minHeaderHits) && P.minHeaderHits >= 4, `${tag}：invoiceParse.minHeaderHits 须为不小于 4 的整数`);
  req(Array.isArray(P.endMarkers) && P.endMarkers.length > 0 && P.endMarkers.every(text), `${tag}：invoiceParse.endMarkers 须为非空列表`);
  req(text(P.invoiceNoLabel) && text(P.dateLabel), `${tag}：invoiceParse.invoiceNoLabel / dateLabel 必填`);
  req(Number.isFinite(Number(f.fetch && f.fetch.waitMs)) && Number(f.fetch.waitMs) >= 0, `${tag}：fetch.waitMs 必填`);
  req(Number.isFinite(Number(f.fetch && f.fetch.onloadMs)) && Number(f.fetch.onloadMs) >= 1000, `${tag}：fetch.onloadMs 必填`);
  const I = f.issued || {};
  req(text(I.titlePattern) && text(I.draftLabel) && text(I.draftStatusLabel) && text(I.doneStatusLabel) && text(I.amountFieldLabel), `${tag}：issued 文案字段必填`);
  req(isRe(I.statusDonePattern), `${tag}：issued.statusDonePattern 必须为合法正则`);
  req(I.links && typeof I.links === 'object' && !Array.isArray(I.links) && Object.keys(I.links).length > 0, `${tag}：issued.links 必填且不能为空`);
  for (const [k, arr] of Object.entries(I.links)) {
    req(new RegExp(f.resultDocNoPattern).test(k), `${tag}：issued.links 键须为开票申请表编号：${k}`);
    req(Array.isArray(arr) && arr.length > 0 && arr.every((x) => text(x) && new RegExp(f.docNo.pattern).test(x)), `${tag}：issued.links.${k} 须列出源零星报销单编号`);
  }
}

/**
 * OA 流程「备用金补足」页签配置（2026-12-31 晚用户拍板）：oa-reserve.json
 * 规则参数只放配置：OA 模板/字段映射（主表+明细）、报销单位、账簿→部门映射、签章兜底附件、N4 处理人、已发起文案。
 */
function p2OaReserve(c) {
  const f = c.rules.oaReserve;
  const tag = 'oa-reserve.json';
  req(f && typeof f === 'object', `${tag} 缺失`);
  const isRe = (s) => { if (typeof s !== 'string' || !s) return false; try { new RegExp(s); return true; } catch (e) { return false; } };
  const text = (s) => typeof s === 'string' && s.trim().length > 0;
  const hex32 = (s) => /^(?:[0-9a-f]{32}|OAID\d+)$/.test(String(s || ''));
  req(/^(?:[0-9a-f]{32}|OAID\d+)$/.test(String(f.templateId || '')), `${tag}：templateId 须为 32 位十六进制`);
  req(text(f.addUrl) && f.addUrl.includes(f.templateId), `${tag}：addUrl 必填且须指向 templateId`);
  req(isRe(f.resultDocNoPattern) && new RegExp(f.resultDocNoPattern).test('BYJBZ000000000'), `${tag}：resultDocNoPattern 须能匹配备用金补足表编号`);
  req(!new RegExp(f.resultDocNoPattern).test('LFRLXFYBXD(YS)2026100049'), `${tag}：resultDocNoPattern 不得把报销单当补足表`);
  const F = f.fields || {};
  for (const k of ['date', 'unitId', 'unitName', 'deptId', 'deptName', 'periodFrom', 'periodTo', 'total']) req(text(F.main && F.main[k]), `${tag}：fields.main.${k} 必填`);
  req(text(F.detailTable) && /^TABLE_DL_fd_[0-9a-f]+$/.test(String(F.detailTable)) && F.detailTable === 'TABLE_DL_' + F.detailTableKey, `${tag}：fields.detailTable 须为 TABLE_DL_<detailTableKey>`);
  req(/^fd_[0-9a-f]+$/.test(String(F.detailTableKey || '')), `${tag}：fields.detailTableKey 须为 fd_ 开头`);
  for (const k of ['date', 'person', 'summary', 'payDate', 'amount', 'kind', 'relation']) req(text(F.detail && F.detail[k]), `${tag}：fields.detail.${k} 必填`);
  req(hex32(f.unit && f.unit.id) && text(f.unit && f.unit.name), `${tag}：unit.id / unit.name 必填`);
  const deps = f.departments || {};
  const depKeys = Object.keys(deps);
  req(depKeys.length > 0, `${tag}：departments 至少登记一个账簿的所属部门`);
  for (const k of depKeys) {
    req(hex32(deps[k] && deps[k].id) && text(deps[k] && deps[k].name), `${tag}：departments.${k} 须有 32 位十六进制 id 与 name`);
  }
  req(f.signFdAttId === '' || hex32(f.signFdAttId), `${tag}：signFdAttId 须为空或 32 位十六进制`);
  const H = f.handler || {};
  req(text(H.nodeId) && hex32(H.id) && text(H.name), `${tag}：handler.nodeId / id / name 必填（mustModify 节点处理人）`);
  req(Number.isInteger(f.staleMinutes) && f.staleMinutes > 0, `${tag}：staleMinutes 须为正整数`);
  req(Number.isInteger(f.list && f.list.limit) && f.list.limit > 0, `${tag}：list.limit 须为正整数`);
  req(Number.isInteger(f.list && f.list.recordsLimit) && f.list.recordsLimit > 0, `${tag}：list.recordsLimit 须为正整数`);
  const I = f.issued || {};
  req(text(I.titlePattern) && text(I.draftLabel) && text(I.draftStatusLabel) && text(I.doneStatusLabel), `${tag}：issued 文案字段必填`);
  req(isRe(I.statusDonePattern), `${tag}：issued.statusDonePattern 必须为合法正则`);
}

module.exports = { p2OaAmount, p2ProjectResolve, p2StatusExempt, p2VoucherTodo, p2VoucherPrecheck, p2DraftSelection, p2TransferCandidates, p2Identity, p2OaInterest, p2OaFlowLayout, p2OaWaiver, p2OaOperatorA, p2OaReserve, p2Verdict };
