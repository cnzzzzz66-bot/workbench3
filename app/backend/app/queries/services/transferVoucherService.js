'use strict';
/**
 * 待发转账 → 凭证（v2.1.35，用户第 18 条）
 *
 * 背景：转账通知单（ZZTZD…）发起时只产生 OA 草稿与单据编号；流程走完后单据被抓进
 * oa_document（process_type='transfer'，fd_id = transfer_batch_item.draft_no）。
 * 用户要求：① 发起后就能在待发转账里直接「生成凭证」；② 单据抓到后自动与 NCC 凭证关联；
 * ③ 模板取自松岭/竹溪历史凭证（社保/工资/示例劳务工资/车辆燃油/高速费/携程差旅）。
 *
 * 设计取舍：
 *   - 只对**本期范围内账簿**（books.json → inScope：松岭/竹溪/梅园/枫林43MW）生成草稿；
 *     范围外账簿明确阻断不硬造（2026-11-11 扩围后四本都可生成）。
 *   - 一条转账单 = 一张凭证（历史 1:1），不合并不拆分。
 *   - 记账期间跟着**制单日期（生成当天）**走，制单日期一律取生成当天（2026-11-12 用户第 1 条）；
 *     发起日期只留在 meta 里备查，需要记账到别的月份由用户在草稿里改「制单日期」。
 *   - 社保三分项（养老/医保/其他）在 OA 表单里没有明细，只能按历史同类凭证比例分摊，
 *     尾差落最后一项，并在草稿 warnings/备注里写清楚「比例来自哪张凭证、请核对社保明细」。
 */
// 2026-12-03 第 7 批：从 legacy/v2_workbench2/backend/services/transferVoucherService.js 移植。
// 依赖适配（3.0 只读边界）：../repositories/db → ../_shim/db；../config → ../_shim/config；
// 配置/快照路径改到 3.0 的 config/rules 与 2.1 快照目录。
// 业务口径改动只有一处：社保三分项由"按历史比例分摊"改为 D5/F-242 的"只认源明细"
// （docs/P2_实施说明_20261125.md §134：splitLines 从候选 detail 组装），详见 buildLines 内注释。
// generate/linkDocs/markNoFlow 仍按 2.1 原样保留，但写库走 shim（run/tx 会抛 ReadOnlyViolation）——
// 3.0 的落库由 backend/localwrite/transfer_voucher.js 用独立写连接实现。
// 读候选快照必须经只读 shim（2.1 路径在 3.0 是虚拟根 data/v21root → data/v21_snapshot）
const fs = require('../support/fs');
const path = require('node:path');
const { get, all, run, tx } = require('../support/db');
const draftRepo = require('../repositories/draftRepo');
const refs = require('./refService');
const cfgMod = require('../support/config');
const { now } = require('../support/date');
const { todayLocal } = require('../support/libDate');
const { CONFIG, OA_DATA } = require('../support/paths');

const TPL_FILE = path.join(CONFIG, 'rules', 'transfer-voucher.json');
const TPL = JSON.parse(fs.readFileSync(TPL_FILE, 'utf8'));
const CAND = path.join(OA_DATA, 'transfer_candidates.json');

function err(code, message) { return Object.assign(new Error(message), { code }); }
const yuan = (c) => (Number(c || 0) / 100).toFixed(2);

/**
 * 科目名一律取 NCC 档案的全名（2026-11-11 用户第 26 条）
 *
 * 模板里写的是末级名（「代扣个人负担养老统筹」），NCC 档案里是带层级的全名
 * （「其他应付款\代扣款\代扣个人负担养老统筹」）。草稿要显示完整，方便核对挂在哪一级；
 * 档案里没有该科目时退回模板名，不编造。
 */
function subjName(book, code, fallback) {
  const n = book && code ? refs.subjectName(book, String(code)) : null;
  return (n && String(n).trim()) || fallback || null;
}

/**
 * 工资单明细（代扣拆分依据）
 *
 * 来源优先级：批次明细的 detail_json 快照 → 候选 JSON 按 candidate_id 回查。
 * 候选 JSON 每月重跑会整体覆盖，所以建批次时必须快照；老批次（0014 之前）只能回查。
 * detail 字段单位是**元**（候选数据原是解析结果的元值），这里统一转分。
 */
function candidateMap() {
  try {
    const j = JSON.parse(fs.readFileSync(CAND, 'utf8'));
    const arr = Array.isArray(j) ? j : (j.items || j.candidates || []);
    const m = new Map();
    for (const x of arr) if (x && x.id) m.set(String(x.id), x);
    return m;
  } catch (e) { return new Map(); }
}

function detailOf(item, cands) {
  if (item && item.detail_json) {
    try {
      const d = JSON.parse(item.detail_json);
      if (d && typeof d === 'object') return d;
    } catch (e) { /* 坏快照回落候选 */ }
  }
  const c = cands ? cands.get(String(item.candidate_id || '')) : null;
  return (c && c.detail) || null;
}

/** 表达式求值：支持 "fund"、"fund+unemployment"、"gross-tx"、"-life"（单位元 → 分） */
function evalSrc(src, d) {
  const num = (k) => {
    const v = d[k];
    if (v == null || v === '') return 0;
    const n = Number(String(v).replace(/[^\d.\-]/g, ''));
    return Number.isFinite(n) ? n : 0;
  };
  let total = 0;
  for (const raw of String(src || '').split('+')) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith('-')) total -= num(t.slice(1));
    else if (t.includes('-')) {
      const [a, b] = t.split('-');
      total += num(a) - num(b);
    } else total += num(t);
  }
  return Math.round(total * 100);   // 元 → 分
}

/** 工资「发工资」形态分录：借方221101＋通讯费−生活费，贷方拆代扣＋实付（松岭09期62号口径） */
function salaryLines(sal, d, item, warnings, book) {
  const lines = [];
  const push = (side, spec) => {
    const amt = evalSrc(spec.src, d);
    if (spec.skipZero && amt === 0) return;
    lines.push(applyAux({
      side, subjectCode: spec.code, subjectName: subjName(book, spec.code, spec.name),
      amountCents: amt, kind: '工资', summary: item.summary, label: spec.label || null,
    }, spec, book, warnings));
  };
  for (const s of sal.debit || []) push('debit', s);
  for (const s of sal.credit || []) push('credit', s);
  const debit = lines.filter(l => l.side === 'debit').reduce((a, l) => a + l.amountCents, 0);
  const credit = lines.filter(l => l.side === 'credit').reduce((a, l) => a + l.amountCents, 0);
  warnings.push({
    code: 'salary_breakdown',
    message: `工资代扣按工资结算汇总单明细拆行：应发 ${yuan(evalSrc('gross', d))}、通讯费 ${yuan(evalSrc('tx', d))}、`
      + `代扣养老 ${yuan(evalSrc('pension', d))}/医保 ${yuan(evalSrc('medical', d))}/其他社保 ${yuan(evalSrc('fund+unemployment', d))}/`
      + `个税 ${yuan(evalSrc('tax', d))}、银行实付 ${yuan(evalSrc('net', d))}（模板 ${TPL.kinds.find(k => k.mode === 'salary').histRef.slice(0, 12)}…）`,
  });
  return { lines, debit, credit };
}


/** 项目 → 账簿：口径唯一在 books.json（projectKeys，枫林项目 key=proj_e43、账簿=proj_d） */
function bookOf(project) { return cfgMod.bookOfProject(project); }

function bookInfo(book) {
  const b = (require('../support/config').load().books.books || []).find(x => x.key === book);
  return b || null;
}

/** 摘要 / 款项类别 / 款项内容 命中模板（按 kinds 顺序，先命中先用） */
function classify(item) {
  const text = [item.summary, item.kind, item.transfer_content].filter(Boolean).join(' ');
  for (const k of TPL.kinds) {
    if ((k.matchAny || []).some(w => text.includes(w))) return k;
  }
  return null;
}

/** 发起日期：批次列 → CSV 的「日期」列 → 批次开始时间 */
function issueDateOf(batch) {
  if (batch && batch.issue_date) return String(batch.issue_date).slice(0, 10);
  try {
    const csv = fs.readFileSync(batch.csv_path, 'utf8').replace(/^\uFEFF/, '');
    const rows = csv.trim().split(/\r?\n/);
    if (rows.length > 1) {
      const cells = rows[1].split(',');
      const d = (cells[5] || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
    }
  } catch (e) { /* 读不到就退回批次时间 */ }
  return String(batch.started_at || now()).slice(0, 10);
}

/**
 * 行级辅助核算（2026-11-12 用户第 3 条）
 *
 * 历史凭证逐行实抓（NCC 卡片）：
 *   - 100501 内行存款：4 本账簿 184 行 **全部** 挂「客商：示例建工集团第二分公司」
 *   - 22020202 应付账款\劳务费\付款额：挂「客商：示例劳务有限公司」+「班组：未确认」
 * 模板里按行写 aux（counterparty / person / team），这里原样搬到分录，档案解析不了就告警不阻断。
 */
function auxOf(book, aux, warnings, where) {
  if (!aux || !Object.keys(aux).length) return {};
  const out = {};
  for (const [kind, name] of Object.entries(aux)) {
    if (!name) continue;
    out[kind] = name;
    if (!refs.auxPayload(book || cfgMod.booksInScope()[0], kind, name, { live: false })) {
      const label = kind === 'person' ? '人员' : (kind === 'team' ? '班组' : '客商');
      warnings.push({
        code: 'aux_unverified',
        message: `${where}${label}「${name}」本地无档案，写入 NCC 前请先在草稿里核对${label}辅助`,
      });
    }
  }
  return out;
}

/** 把 spec.aux（或老字段 auxCounterparty）挂到分录上 */
function applyAux(line, spec, book, warnings) {
  const aux = (spec && spec.aux) || (spec && spec.auxCounterparty ? { counterparty: spec.auxCounterparty } : null);
  if (aux) line.aux = auxOf(book, aux, warnings, `${spec.code} `);
  if (spec && spec.cf) line.cf = spec.cf;
  return line;
}

/**
 * 现金流必须挂**借方科目行**，按付款金额（贷方 100501）逐行分摊。
 *
 * 口径是实测出来的，不是猜的（2026-11-12，松岭 11 期 15/16 号测试凭证，写完即删）：
 *   ① 借方挂法 occ 正数 → 保存成功，卡片上能看见现金流项目；
 *   ② 贷方 100501 挂法 occ 负数 → NCC 直接报「现金流量本币金额分析错误！」；
 *   ③ 分析金额可以小于行金额（部分分析）：工资凭证借 221101 应发 52,925，只按银行实发 48,544 分析，NCC 放行。
 * 所以工资这类「借≠贷」的凭证，现金流依然挂借方，只是分析额取实付额（cfAmountCents），
 * 差额（代扣社保/个税）等实际付款时再分析 —— 与报销凭证「借方费用行挂 QAW」完全一致。
 */
function applyCashflow(lines, tpl, warnings) {
  if (!tpl || !tpl.cashFlow) return lines;
  const code = String(TPL.credit.code);
  const pay = lines
    .filter(l => l.side === 'credit' && String(l.subjectCode) === code)
    .reduce((s, l) => s + Math.abs(Number(l.amountCents || 0)), 0);
  if (!pay) return lines;

  let left = pay;
  for (const l of lines) {
    if (left <= 0) break;
    if (l.side !== 'debit') continue;
    const cap = Number(l.amountCents || 0);
    if (cap <= 0) continue; // 红字行不承载现金流
    const take = Math.min(left, cap);
    l.cf = tpl.cashFlow;
    l.cfAmountCents = take;
    left -= take;
  }
  if (left > 0 && warnings) {
    warnings.push({
      code: 'cashflow_unallocated',
      message: `现金流还有 ${(left / 100).toFixed(2)} 元没分摊到借方科目（借方可用金额不足），写入 NCC 会报现金流量分析错误，请先核对分录`,
    });
  }
  return lines;
}

/** 按模板生成分录（金额单位：分） */
function buildLines(tpl, amountCents, item, detail, book) {
  const warnings = [];
  const lines = [];
  const total = Number(amountCents || 0);
  if (tpl.mode === 'salary') {
    const r = salaryLines(tpl.salary, detail || {}, item, warnings, book);
    applyCashflow(r.lines, tpl, warnings);
    return { lines: r.lines, warnings, blockers: [], debit: r.debit, credit: r.credit, balanced: r.debit === r.credit, salary: true };
  }
  if (tpl.split) {
    /**
     * 2026-12-03 第 7 批：社保三分项改按 D5 / F-242 口径，**只认源明细**。
     *
     * 2.1 是"按历史比例分摊、尾差落第三项"（0.5308/0.1990/0.2702）。3.0 的规则层
     * 2026-11-25 已废止该做法（config/rules/transfer-voucher.json 里 ratio 已删除，
     * 改为 splitFrom:"source"；docs/P2_实施说明_20261125.md §134 明确"splitLines 需在
     * 服务层从候选 detail 组装"）。所以这里不能再算比例，必须拿明细金额：
     *   养老 = pension；医保 = medical；其他社保 = 失业+工伤+生育+公积金+大额。
     * 明细缺失 → transfer_split_required；明细合计 ≠ 转账金额 → transfer_split_mismatch。
     * 两者都阻断，不出"看起来平衡但金额是编的"分录。
     */
    const SRC_OF = [['pension'], ['medical'], ['unemployment', 'injury', 'maternity', 'fund', 'serious']];
    const d0 = detail || {};
    const parts = tpl.split.map((sp, i) => ({
      spec: sp,
      keys: SRC_OF[i] || [],
      cents: (SRC_OF[i] || []).reduce((sum, k) => sum + evalSrc(k, d0), 0),
    }));
    const sum = parts.reduce((a, x) => a + x.cents, 0);
    if (!sum) {
      return { lines: [], warnings, blockers: [{ code: 'transfer_split_required',
        message: `「${item.summary || ''}」需按源明细拆行（社保三分项/工资代扣），候选明细里没有险种金额，不按比例拆（F-242/D5）` }],
      debit: 0, credit: 0, balanced: false };
    }
    if (sum !== total) {
      return { lines: [], warnings, blockers: [{ code: 'transfer_split_mismatch',
        message: `源明细合计 ${yuan(sum)} 与转账单金额 ${yuan(total)} 不一致，先核对社保/工资明细再生成` }],
      debit: 0, credit: 0, balanced: false };
    }
    for (const part of parts) {
      if (!part.cents) continue;   // 该险种本月为 0：不出 0 元行（NCC 不接受 0 金额分录）
      lines.push(applyAux({ side: 'debit', subjectCode: part.spec.code, subjectName: subjName(book, part.spec.code, part.spec.name),
        amountCents: part.cents, kind: tpl.key, summary: item.summary }, part.spec, book, warnings));
    }
    warnings.push({ code: 'split_from_source', message: `社保三分项按源明细记账（养老 ${yuan(parts[0].cents)} / 医保 ${yuan(parts[1].cents)} / 其他 ${yuan(parts[2].cents)}），与转账金额一致` });
  } else {
    const d = tpl.singleDebit || {};
    const line = applyAux({ side: 'debit', subjectCode: d.code, subjectName: subjName(book, d.code, d.name), amountCents: total, kind: tpl.key, summary: item.summary }, d, book, warnings);
    lines.push(line);
    if (tpl.note) warnings.push({ code: 'template_note', message: tpl.note });
  }
  lines.push(applyAux({ side: 'credit', subjectCode: TPL.credit.code, subjectName: subjName(book, TPL.credit.code, TPL.credit.name), amountCents: total, kind: tpl.key, summary: item.summary }, TPL.credit, book, warnings));
  applyCashflow(lines, tpl, warnings);
  return { lines, warnings, blockers: [], debit: total, credit: total, balanced: true };
}

/** 单条计划（纯计算，不落库） */
function planOne(item, batch, cands) {
  const blockers = [];
  const warnings = [];
  const book = bookOf(item.project);
  const bi = book ? bookInfo(book) : null;
  if (!book) blockers.push({ code: 'project_unknown', message: `项目「${item.project_label || item.project}」没有对应账簿` });
  else if (!bi || !bi.inScope) blockers.push({ code: 'book_out_of_scope', message: `「${(bi && bi.label) || item.project_label}」账簿未纳入本期范围（见 config/books.json 的 inScope），不生成凭证` });

  const tpl = classify(item);
  if (!tpl) blockers.push({ code: 'template_unmatched', message: `款项类别/摘要未命中模板（社保、工资、示例劳务工资、车辆燃油、高速费、携程差旅）：${item.summary || ''}` });
  if (!Number(item.amount_cents)) blockers.push({ code: 'amount_missing', message: '该行没有金额' });

  let exist = null;
  if (item.voucher_draft_id) {
    exist = draftRepo.getById(item.voucher_draft_id);
    if (exist && exist.status !== 'cancelled') {
      blockers.push({ code: 'draft_exists', message: `已生成草稿 ${exist.draft_no}（${exist.status}），请直接打开` });
    }
  }

  const issueDate = issueDateOf(batch);   // 转账发起日：只作查重/提示参考，**不再决定制单日期**
  // 铁律（2026-11-12 用户第 1 条）：制单日期＝生成当天，期间跟着当天走
  const voucherDate = todayLocal();
  const period = voucherDate.slice(0, 7);
  // 2026-12-03 第 7 批：社保也要明细（D5 只认源明细），不再只给 salary 取。
  // 工资分支对 detail 的完整性校验保持原样（salary_detail_missing / incomplete）。
  const detail = tpl ? detailOf(item, cands) : null;
  let lines = [];
  let payCents = null;      // 工资：银行实付（＝转账单金额，用于口径提示与比对）
  if (tpl && Number(item.amount_cents)) {
    if (tpl.mode === 'salary') {
      // 工资必须带工资单明细，否则无法拆代扣 —— 阻断而不是退回「全额 221101/100501」
      // （那样借方＝贷方＝实付，代扣凭空消失，生成的凭证与历史「发工资」凭证对不上）
      const need = ['gross', 'net'];
      const miss = need.filter(k => detail == null || detail[k] == null);
      if (!detail) {
        blockers.push({ code: 'salary_detail_missing', message: '缺工资单明细（应发/代扣/实发），无法按「发工资」形态拆代扣；请重新发起候选或手工补明细' });
      } else if (miss.length) {
        blockers.push({ code: 'salary_detail_incomplete', message: `工资单明细缺字段 ${miss.join('/')}，无法拆代扣` });
      } else {
        const r = buildLines(tpl, item.amount_cents, item, detail, book);
        lines = r.lines;
        warnings.push(...r.warnings);
        if (r.blockers) blockers.push(...r.blockers);
        payCents = evalSrc('net', detail);
        if (!r.balanced) {
          blockers.push({
            code: 'salary_unbalanced',
            message: `工资分录借贷不平（借 ${yuan(r.debit)} / 贷 ${yuan(r.credit)}），明细自相矛盾，先核对工资单`,
          });
        }
        if (payCents != null && payCents !== Number(item.amount_cents)) {
          warnings.push({
            code: 'amount_differs',
            message: `工资单实发 ${yuan(payCents)} 与转账单金额 ${yuan(item.amount_cents)} 不一致，凭证按工资单实发记账，请核对`,
          });
        }
      }
    } else {
      const r = buildLines(tpl, item.amount_cents, item, detail, book);
      lines = r.lines;
      warnings.push(...r.warnings);
      if (r.blockers) blockers.push(...r.blockers);
    }
  }
  // 免流程：人工判定这批工资不走 OA 转账单，直接生成凭证（标出来便于事后核账）
  if (Number(item.no_flow) === 1) {
    warnings.push({ code: 'no_flow', message: `已标记「无需发起流程」直接生成凭证${item.no_flow_note ? '：' + item.no_flow_note : ''}` });
  }
  // 日期口径统一后，别让人悄悄记错月：发起月 ≠ 生成月时明确提示
  if (issueDate && issueDate.slice(0, 7) !== period) {
    warnings.push({
      code: 'period_by_today',
      message: `转账发起日 ${issueDate}（${issueDate.slice(0, 7)}），制单日期按生成当天 ${voucherDate} 落在 ${period}；`
        + '要记到发起月，在草稿里改「制单日期」即可',
    });
  }

  return {
    itemId: item.id, batchId: item.batch_id,
    candidateId: item.candidate_id || null,
    project: item.project, projectLabel: item.project_label,
    book, bookLabel: (bi && bi.label) || null,
    summary: item.summary, kind: item.kind || null,
    templateKey: tpl ? tpl.key : null, templateLabel: tpl ? tpl.label : null,
    histRef: tpl ? tpl.histRef : null,
    amountCents: Number(item.amount_cents || 0), amountText: yuan(item.amount_cents),
    payCents, payText: payCents == null ? null : yuan(payCents),
    salaryDetail: detail,
    noFlow: Number(item.no_flow) === 1,
    issueDate, period, voucherDate,
    oaFdId: item.draft_no || null, oaDocId: item.oa_doc_id || null,
    existingDraft: exist ? { id: exist.id, draftNo: exist.draft_no, status: exist.status } : null,
    lines, warnings, blockers,
    ready: blockers.length === 0,
  };
}

function loadItems(itemIds) {
  const ids = (itemIds || []).map(Number).filter(Boolean);
  if (!ids.length) throw err('PARAM_INVALID', '需提供 itemIds');
  const items = all(`SELECT * FROM transfer_batch_item WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  if (items.length !== ids.length) throw err('NOT_FOUND', '有明细行不存在，请刷新批次');
  return items;
}

/**
 * 已发起候选 → 伪批次明细（v2.1.41，用户第 25 条）
 *
 * 「已发起」的行是拿 OA 已发台账比对出来的，从没走过暂存草稿流程，
 * transfer_batch_item 里没有它们 —— 但钱已经付了，凭证照样要做。
 * 这里把候选按 transfer_batch_item 的字段形状装一遍，planOne 不用改。
 */
function pseudoItemFromCandidate(c) {
  const docNo = String(c.issuedDocNo || '');
  const doc = docNo && docNo !== '人工确认'
    ? get('SELECT id FROM oa_document WHERE doc_no=?', [docNo]) : null;
  const existDraft = require('./transferService').draftIdOfCandidate(String(c.id));
  const issueDate = (c.alreadyIssued && c.alreadyIssued.date)
    || (c.period ? String(c.period).slice(0, 7) + '-01' : null);
  return {
    id: 'CAND|' + c.id,
    candidate_id: String(c.id),
    batch_id: null,
    project: c.project,
    project_label: c.projectLabel,
    period: c.period,
    month: c.month,
    summary: c.summary,
    kind: c.kind,
    amount_cents: Number(c.amountCents || 0),
    detail_json: c.detail ? JSON.stringify(c.detail) : null,
    draft_no: null,
    oa_doc_id: doc ? Number(doc.id) : null,
    no_flow: 0,
    no_flow_note: null,
    voucher_draft_id: existDraft || null,
    _issueDate: issueDate,
  };
}

/** 预演：逐行给账簿/模板/分录/阻断原因。支持 明细行 / 整批 / 已发起候选（v2.1.41） */
function plan({ itemIds, batchId, candidateIds } = {}) {
  let items;
  const byCandidate = Array.isArray(candidateIds) && candidateIds.length > 0;
  if (byCandidate) {
    const cands = require('./transferService').candidatesByIds(candidateIds);
    if (!cands.length) throw err('NOT_FOUND', '候选不存在（候选清单可能已重建），请刷新页面重试');
    items = cands.map(pseudoItemFromCandidate);
  } else if (batchId) {
    items = all('SELECT * FROM transfer_batch_item WHERE batch_id=? ORDER BY id', [Number(batchId)]);
  } else {
    items = loadItems(itemIds);
  }
  if (!items.length) throw err('NOT_FOUND', '没有可生成的明细行');
  const cands = candidateMap();
  const plans = items.map((it) => {
    if (byCandidate) return planOne(it, { issue_date: it._issueDate }, cands);
    const b = get('SELECT * FROM transfer_batch WHERE id=?', [it.batch_id]);
    return planOne(it, b || {}, cands);
  });
  return {
    ok: plans.every(p => p.ready),
    readyCount: plans.filter(p => p.ready).length,
    blockedCount: plans.filter(p => !p.ready).length,
    templateVersion: TPL.version,
    plans,
  };
}

/**
 * 生成凭证草稿（默认 dry-run）
 * 只落草稿，不写 NCC、不碰 OA；写 NCC 仍在凭证页按既有流程（预览→校验→写入）。
 */
function generate({ itemIds, batchId, candidateIds, apply, operator } = {}) {
  const r = plan({ itemIds, batchId, candidateIds });
  if (apply !== true) return { apply: false, ...r };

  const todo = r.plans.filter(p => p.ready);
  const created = [];
  const failed = r.plans.filter(p => !p.ready).map(p => ({ itemId: p.itemId, summary: p.summary, blockers: p.blockers }));

  tx(() => {
    for (const p of todo) {
      const lines = p.lines.map((l, i) => ({ ...l, no: i + 1 }));
      const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + l.amountCents, 0);
      const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + l.amountCents, 0);
      const fiscalYear = Number(p.period.slice(0, 4));
      const draftNo = draftRepo.nextDraftNo(p.book, p.period);
      const id = draftRepo.insertFull({
        draftNo, book: p.book, fiscalYear, period: p.period, voucherDate: p.voucherDate,
        sourceType: 'transfer',
        oaId: p.oaDocId || null,
        oaIds: p.oaDocId ? [p.oaDocId] : null,
        status: 'draft',
        templateVersion: TPL.version,
        templateSnapshot: { file: 'config/rules/transfer-voucher.json', template: 'transfer', variant: p.templateKey, label: p.templateLabel },
        summary: p.summary, attachment: 1,
        totalDebitCents: debit, totalCreditCents: credit, lines,
        meta: {
          transfer: {
            itemId: p.itemId, batchId: p.batchId, candidateId: p.candidateId || null,
            project: p.project, projectLabel: p.projectLabel,
            oaFdId: p.oaFdId, kind: p.kind, templateKey: p.templateKey, histRef: p.histRef, issueDate: p.issueDate,
          },
          ruleVersion: TPL.version, generatedAt: now(), operator: operator || 'web',
          docCount: p.oaDocId ? 1 : 0,
          warnings: p.warnings,
        },
      });
      // 明细行回填草稿号；按候选生成的没有批次行，改回填该候选在批次里的行（若有），
      // 一条都没命中也不报错 —— 查重靠 meta.candidateId（见 draftOfCandidate）
      if (typeof p.itemId === 'number') {
        run('UPDATE transfer_batch_item SET voucher_draft_id=?, oa_doc_id=COALESCE(oa_doc_id, ?) WHERE id=?',
          [id, p.oaDocId || null, p.itemId]);
      } else if (p.candidateId) {
        run('UPDATE transfer_batch_item SET voucher_draft_id=?, oa_doc_id=COALESCE(oa_doc_id, ?) WHERE candidate_id=?',
          [id, p.oaDocId || null, p.candidateId]);
      }
      created.push({ itemId: p.itemId, draftId: id, draftNo, summary: p.summary, book: p.book, period: p.period, amountText: p.amountText });
    }
  });

  // 生成后顺手做一次单据抓取/关联（单据可能已经在库里）
  const linked = linkDocs({ apply: true });
  return { apply: true, created, blocked: failed, linked };
}

/**
 * 单据抓取后自动关联（需求②）
 *
 * - 用 transfer_batch_item.draft_no（fill.js 回的 OA fdId）匹配 oa_document.fd_id；
 * - 命中则回填 oa_doc_id，并把凭证草稿绑到该单据（draft.oa_id / oa_ids）；
 * - 凭证已写入 NCC（ncc_pk_voucher 有值且本地有该凭证）→ 建 oa_voucher_relation（confirmed），
 *   这样「内部资金转账」板块的单据与凭证直接挂上，闭环第 5 项不用再等人工关联。
 */
function linkDocs({ apply } = {}) {
  const rows = all(`SELECT i.id,i.batch_id,i.project,i.project_label,i.amount_cents,i.draft_no,
      i.oa_doc_id,i.voucher_draft_id,b.issue_date
    FROM transfer_batch_item i JOIN transfer_batch b ON b.id=i.batch_id
    WHERE i.draft_no IS NOT NULL AND i.status='ok'`);
  const out = { scanned: rows.length, docLinked: [], voucherLinked: [], pendingVoucher: [], missingDoc: [] };
  const doApply = apply === true;

  for (const it of rows) {
    const doc = get('SELECT id,doc_no,title,processing_status FROM oa_document WHERE fd_id=?', [String(it.draft_no)]);
    if (!doc) { out.missingDoc.push({ itemId: it.id, summary: it.project_label }); continue; }
    if (Number(it.oa_doc_id) !== Number(doc.id)) {
      out.docLinked.push({ itemId: it.id, docId: doc.id, docNo: doc.doc_no, summary: it.project_label });
      if (doApply) run('UPDATE transfer_batch_item SET oa_doc_id=? WHERE id=?', [doc.id, it.id]);
    }
    if (!it.voucher_draft_id) continue;
    const d = draftRepo.getById(it.voucher_draft_id);
    if (!d) continue;
    if (!d.oa_id || !d.oa_ids) {
      if (doApply) run('UPDATE voucher_draft SET oa_id=COALESCE(oa_id,?), oa_ids=?, updated_at=? WHERE id=?',
        [doc.id, JSON.stringify([doc.id]), now(), d.id]);
    }
    if (!d.ncc_pk_voucher) { out.pendingVoucher.push({ itemId: it.id, draftNo: d.draft_no, docNo: doc.doc_no }); continue; }
    const v = get('SELECT id,book,period,voucher_no FROM ncc_voucher WHERE pk_voucher=?', [String(d.ncc_pk_voucher)]);
    if (!v) { out.pendingVoucher.push({ itemId: it.id, draftNo: d.draft_no, docNo: doc.doc_no, note: '凭证尚未同步到本地' }); continue; }
    const rel = get('SELECT id FROM oa_voucher_relation WHERE oa_id=? AND voucher_id=?', [doc.id, v.id]);
    if (!rel) {
      out.voucherLinked.push({ itemId: it.id, docNo: doc.doc_no, voucherId: v.id, voucherNo: `${v.period}期${v.voucher_no}号` });
      if (doApply) {
        run(`INSERT INTO oa_voucher_relation
            (oa_id,voucher_id,relation_source,confidence,matched_by,rule_version,confirmed,confirmed_by,confirmed_at,
             allocation_cents,allocation_mode,created_at,updated_at)
            VALUES (?,?,'transfer',100,'transfer_draft',?,1,'transfer',?,?, 'full', ?,?)`,
          [doc.id, v.id, TPL.version, now(), Number(it.amount_cents || 0) || null, now(), now()]);
      }
    }
  }
  if (doApply && (out.docLinked.length || out.voucherLinked.length)) {
    try {
      require('./statusService').recalc({ apply: true, docIds: [...new Set(out.docLinked.map(x => x.docId))] });
    } catch (e) { /* 状态重算失败不影响关联本身 */ }
  }
  return out;
}

/**
 * 人工判定「无需发起流程，直接生成凭证」（用户第 19 条 ②）
 *
 * 场景：工资这类无需走 OA 转账通知单的款项，批次明细里点一下即可去掉流程依赖，
 * 直接按工资单明细生成凭证。只改本地标记（no_flow），不动 OA、不动 NCC。
 * cancel=true 撤销判定。
 */
function markNoFlow({ itemIds, apply, note, cancel, operator } = {}) {
  const ids = (itemIds || []).map(Number).filter(Boolean);
  if (!ids.length) throw err('PARAM_INVALID', '需提供 itemIds');
  const items = all(`SELECT id,summary,kind,project_label,amount_cents,no_flow FROM transfer_batch_item
    WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  if (items.length !== ids.length) throw err('NOT_FOUND', '有明细行不存在，请刷新批次');
  const plan = items.map(it => ({
    itemId: it.id, summary: it.summary, projectLabel: it.project_label,
    amountText: yuan(it.amount_cents),
    from: Number(it.no_flow) === 1 ? 'no_flow' : 'flow',
    to: cancel ? 'flow' : 'no_flow',
    note: note ? String(note).trim() : null,
  }));
  if (apply !== true) return { apply: false, cancel: !!cancel, plan };
  tx(() => {
    for (const it of items) {
      if (cancel) {
        run('UPDATE transfer_batch_item SET no_flow=0, no_flow_note=NULL WHERE id=?', [it.id]);
      } else {
        run('UPDATE transfer_batch_item SET no_flow=1, no_flow_note=? WHERE id=?',
          [note ? String(note).trim() : null, it.id]);
      }
    }
  });
  try {
    const audit = require('../repositories/auditRepo');
    audit.logOperation({
      action: cancel ? 'transfer_no_flow_cancel' : 'transfer_no_flow',
      objectType: 'transfer_item', objectId: ids.join(','),
      detail: { plan, operator: operator || 'web' },
    });
  } catch (e) { /* 日志失败不影响标记 */ }
  return { apply: true, cancel: !!cancel, updated: items.length, plan };
}

// 2026-12-06：新增导出 buildLines——单据化凭证生成（P10 §2.4 后续）需要直接复用这套分录生成
// 算法（社保三分项拆分/工资代扣/单科目模板），不走这个文件的 itemIds/candidateIds 读库入口
// （那套 ID 体系认的是旧候选/批次表，和单据化的 docKey+rowIndex 不是一套）。只加导出，buildLines
// 本身的逻辑未改一行。
module.exports = { plan, generate, linkDocs, markNoFlow, classify, issueDateOf, detailOf, salaryLines, evalSrc, buildLines, TPL };
