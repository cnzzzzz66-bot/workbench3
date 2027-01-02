'use strict';
/**
 * 经办人甲发票文件解析（零依赖：只用 node 内置 zlib；不引第三方 PDF 库）
 *
 * 用途：OA 经办人甲零星报销单表单里的发票 PDF → 文本行 → 发票明细表（项目名称/规格型号/单位/数量/
 *       单价/金额/税率/税额）。数电发票是文本型 PDF（CID/Identity-H + ToUnicode CMap），
 *       按 PDF 内容流的 cm/Tm/Td 定位每个文本块坐标，再按表头列中心做最近列归并：
 *       - 空白单元格（如部分行没有规格型号/单位）不影响其他列落位；
 *       - 表头与列标签（「项目名称/规格型号/单位/数量/单价/金额/税率/税额」等）来自
 *         config/rules/oa-operator_a.json#invoiceParse，本文件不写死中文关键词。
 * 解析不出表头/明细时抛 PARSE_FAILED，不猜、不默认。
 */
const zlib = require('node:zlib');

// ---------------------------------------------------------------- PDF 文本抽取

function extractText(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  const re = /(\d+)\s+0\s+obj([\s\S]*?)endobj/g;
  let m;
  while ((m = re.exec(s))) objs.set(Number(m[1]), m[2]);

  function inflateObj(id) {
    const body = objs.get(id);
    if (!body) return null;
    const i = body.indexOf('stream');
    if (i < 0) return null;
    let start = i + 6;
    if (body[start] === '\r') start++;
    if (body[start] === '\n') start++;
    const end = body.indexOf('endstream', start);
    const raw = Buffer.from(body.slice(start, end), 'latin1');
    try { return zlib.inflateSync(raw); } catch (e) { /* 非 Flate */ }
    try { return zlib.inflateRawSync(raw); } catch (e) { return null; }
  }

  function parseCMap(txt) {
    const map = {};
    const hex2u = (h) => {
      let out = '';
      for (let i = 0; i + 4 <= h.length; i += 4) out += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
      return out;
    };
    for (const blk of txt.match(/beginbfchar([\s\S]*?)endbfchar/g) || []) {
      const r = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let x;
      while ((x = r.exec(blk))) map[parseInt(x[1], 16)] = hex2u(x[2]);
    }
    for (const blk of txt.match(/beginbfrange([\s\S]*?)endbfrange/g) || []) {
      const r = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
      let x;
      while ((x = r.exec(blk))) {
        const a = parseInt(x[1], 16);
        const b = parseInt(x[2], 16);
        if (x[4]) {
          const c = parseInt(x[4], 16);
          for (let k = 0; a + k <= b; k++) map[a + k] = String.fromCharCode(c + k);
        } else if (x[5]) {
          (x[5].match(/<([0-9A-Fa-f]+)>/g) || []).forEach((h, k) => { map[a + k] = hex2u(h.slice(1, -1)); });
        }
      }
    }
    return map;
  }

  // 字体对象 id → cmap；按页面 Resources 作用域解析 /F1 → 对象 id（多资源字典同名不串）
  const cmapById = new Map();
  for (const [id, body] of objs) {
    if (!/\/Type\s*\/Font/.test(body)) continue;
    const tu = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
    if (!tu) continue;
    const st = inflateObj(Number(tu[1]));
    if (st) cmapById.set(id, parseCMap(st.toString('latin1')));
  }
  function fontMapOfResources(resId) {
    const map = new Map();
    let rb = objs.get(resId);
    if (!rb) return map;
    const ref = /\/Resources\s+(\d+)\s+0\s+R/.exec(rb);
    if (ref && objs.get(Number(ref[1]))) rb = objs.get(Number(ref[1]));
    const fm = /\/Font\s*<<([\s\S]*?)>>/.exec(rb);
    if (!fm) return map;
    const r = /\/([A-Za-z0-9_]+)\s+(\d+)\s+0\s+R/g;
    let x;
    while ((x = r.exec(fm[1]))) {
      const cm = cmapById.get(Number(x[2]));
      if (cm) map.set(x[1], cm);
    }
    return map;
  }

  function decodeHex(hex, cm) {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      const cid = parseInt(hex.slice(i, i + 4), 16);
      if (cm && cm[cid] != null) out += cm[cid];
    }
    return out;
  }

  const pages = [];
  for (const [id, body] of objs) {
    if (!/\/Type\s*\/Page\b/.test(body)) continue;
    let cids = [];
    const one = /\/Contents\s+(\d+)\s+0\s+R/.exec(body);
    if (one) cids = [Number(one[1])];
    else {
      const arr = /\/Contents\s*\[([^\]]+)\]/.exec(body);
      if (arr) cids = (arr[1].match(/(\d+)\s+0\s+R/g) || []).map((x) => parseInt(x, 10));
    }
    const resRef = /\/Resources\s+(\d+)\s+0\s+R/.exec(body);
    if (cids.length) pages.push({ id: Number(id), cids, resId: resRef ? Number(resRef[1]) : null });
  }
  pages.sort((a, b) => a.id - b.id);

  const items = [];
  const mul = (a, b) => [
    a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
  ];
  const TOK_RE = /\/[A-Za-z0-9_.]+\s+[\d.]+\s+Tf|[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+cm|[-0-9.]+\s+[-0-9.]+\s+(?:Td|TD)|[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+[-0-9.]+\s+Tm|\[[^\]]*\]\s*TJ|(?:<[0-9A-Fa-f]+>|\((?:[^()\\]|\\.)*\))\s*Tj|\bq\b|\bQ\b|\bBT\b|\bET\b|[T*]/g;

  for (const pg of pages) {
    const nameToCmap = fontMapOfResources(pg.resId);
    let content = '';
    for (const cid of pg.cids) { const st = inflateObj(cid); if (st) content += st.toString('latin1') + '\n'; }
    const toks = content.match(TOK_RE) || [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let tm = [1, 0, 0, 1, 0, 0];
    let tlm = [1, 0, 0, 1, 0, 0];
    let curFont = null;
    let fontSize = 10;
    let leading = 0;
    const emit = (txt) => {
      if (!txt) return;
      const m2 = mul(tm, ctm);
      items.push({ x: m2[4], y: m2[5], size: fontSize * Math.abs(m2[3] || m2[0] || 1), t: txt });
    };
    for (const t of toks) {
      let mm;
      if (t === 'q') { stack.push(ctm.slice()); continue; }
      if (t === 'Q') { if (stack.length) ctm = stack.pop(); continue; }
      if (t === 'BT') { tm = [1, 0, 0, 1, 0, 0]; tlm = tm.slice(); continue; }
      if (t === 'ET') continue;
      if ((mm = /^\/([A-Za-z0-9_]+)\s+([\d.]+)\s+Tf$/.exec(t))) { curFont = mm[1]; fontSize = parseFloat(mm[2]); continue; }
      if ((mm = /^([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+cm$/.exec(t))) { ctm = mul(mm.slice(1).map(Number), ctm); continue; }
      if ((mm = /^([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+Tm$/.exec(t))) { tm = mm.slice(1).map(Number); tlm = tm.slice(); continue; }
      if ((mm = /^([-0-9.]+)\s+([-0-9.]+)\s+(Td|TD)$/.exec(t))) {
        const dx = parseFloat(mm[1]);
        const dy = parseFloat(mm[2]);
        if (mm[3] === 'TD') leading = -dy;
        tlm = mul([1, 0, 0, 1, dx, dy], tlm);
        tm = tlm.slice();
        continue;
      }
      if ((mm = /^([-0-9.]+)\s+T\*$/.exec(t))) { tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm.slice(); continue; }
      const cm = nameToCmap.get(curFont);
      let txt = '';
      if ((mm = /^<([0-9A-Fa-f]+)>\s*Tj$/.exec(t))) txt = decodeHex(mm[1], cm);
      else if ((mm = /^\[([\s\S]*)\]\s*TJ$/.exec(t))) {
        const parts = mm[1].match(/<([0-9A-Fa-f]+)>|\((?:[^()\\]|\\.)*\)|\s-?[\d.]+\s/g) || [];
        for (const p of parts) {
          if (p[0] === '<') txt += decodeHex(p.slice(1, -1), cm);
          else if (p[0] === '(') txt += p.slice(1, -1).replace(/\\(.)/g, '$1');
          else if (parseFloat(p) < -100) txt += ' ';
        }
      } else if ((mm = /^\(((?:[^()\\]|\\.)*)\)\s*Tj$/.exec(t))) txt = mm[1].replace(/\\(.)/g, '$1');
      emit(txt);
    }
  }
  return items;
}

// ---------------------------------------------------------------- 文本块 → 行 → 发票明细

const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '');
const isWide = (ch) => ch.codePointAt(0) > 0x2e80;

/** 估算文本宽度（CJK 全角≈字号，ASCII≈半字号） */
function estWidth(text, size) {
  let w = 0;
  for (const ch of String(text)) w += isWide(ch) ? size : size * 0.5;
  return w;
}

/** 文本块按 y 聚行（从上到下），行内按 x 排序 */
function groupLines(items, yTol) {
  const sorted = items.slice().sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of sorted) {
    const g = lines.find((l) => Math.abs(l.y - it.y) <= yTol);
    if (g) g.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  lines.sort((a, b) => b.y - a.y);
  for (const l of lines) l.items.sort((a, b) => a.x - b.x);
  return lines;
}

function parseNum(s) {
  const t = String(s == null ? '' : s).replace(/[,，¥\s]/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * 从文本块解析发票（导出供测试直接喂坐标夹具）
 * @param {Array<{x:number,y:number,size:number,t:string}>} items
 * @param {{headers:Object,minHeaderHits:number,endMarkers:string[],invoiceNoLabel:string,dateLabel:string}} cfg
 */
function parseInvoiceItems(items, cfg) {
  const fail = (msg) => { const e = new Error(msg); e.code = 'PARSE_FAILED'; throw e; };
  if (!Array.isArray(items) || !items.length) fail('发票文件里没有可读文本（可能是图片扫描件），无法解析明细');
  const headers = cfg.headers || {};
  const keys = Object.keys(headers);
  const lines = groupLines(items, 2.5);

  // 1) 定位明细表头行（命中表头标签数 ≥ minHeaderHits）
  let head = null;
  let colCenters = null;
  for (const line of lines) {
    const centers = {};
    let hits = 0;
    for (const k of keys) {
      const label = norm(headers[k]);
      const hit = line.items.find((it) => norm(it.t).startsWith(label));
      if (hit) {
        hits++;
        centers[k] = hit.x + estWidth(hit.t, hit.size) / 2;
      }
    }
    if (hits >= Number(cfg.minHeaderHits || keys.length)) {
      head = line;
      colCenters = centers;
      // 未在表头行出现的列：用已识别列的相对顺序不好推，直接要求必需列都在
      break;
    }
  }
  if (!head) fail('发票文件里没有找到明细表头（项目名称/数量/金额等列），版式不支持或不是发票');

  // 2) 表底：表头下方最近一条含「合计 / 价税合计」的行
  const markers = (cfg.endMarkers || []).map(norm);
  let bottomY = null;
  for (const line of lines) {
    if (line.y >= head.y - 2.5) continue;
    const joined = line.items.map((it) => norm(it.t)).join('');
    if (markers.some((mk) => joined.includes(mk))) { bottomY = line.y; break; }
  }

  // 3) 表体行：表头与表底之间，按最近列中心归并
  const bodyLines = lines.filter((l) => l.y < head.y - 2.5 && (bottomY == null || l.y > bottomY + 2.5));
  const rows = [];
  for (const line of bodyLines) {
    const cols = {};
    for (const it of line.items) {
      const center = it.x + estWidth(it.t, it.size) / 2;
      let bestKey = null;
      let bestD = Infinity;
      for (const k of Object.keys(colCenters)) {
        const d = Math.abs(center - colCenters[k]);
        if (d < bestD) { bestD = d; bestKey = k; }
      }
      if (!bestKey || bestD > 80) continue;
      cols[bestKey] = cols[bestKey] ? cols[bestKey] + ' ' + it.t : String(it.t);
    }
    const itemName = String(cols.itemName || '').trim();
    const qty = parseNum(cols.qty);
    const amountNet = parseNum(cols.amount);
    if (!itemName || !(qty > 0) || amountNet == null) continue;
    const taxAmount = parseNum(cols.taxAmount);
    const taxRateText = String(cols.taxRate || '').trim();
    const tax = taxAmount == null ? 0 : taxAmount;
    rows.push({
      itemName,
      spec: String(cols.spec || '').trim(),
      unit: String(cols.unit || '').trim(),
      qty,
      priceNoTax: parseNum(cols.price),
      amountNet: Math.round(amountNet * 100) / 100,
      taxRateText,
      taxAmount: Math.round(tax * 100) / 100,
      amountWithTax: Math.round((amountNet + tax) * 100) / 100,
    });
  }
  if (!rows.length) fail('发票明细表里没有解析出有效行（项目名称/数量/金额）');

  // 4) 票头信息：发票号码 / 开票日期
  const allText = lines.map((l) => l.items.map((it) => it.t).join(' ')).join('\n');
  const noLine = lines.find((l) => l.items.some((it) => norm(it.t).includes(norm(cfg.invoiceNoLabel))));
  const noText = noLine ? noLine.items.map((it) => it.t).join(' ') : allText;
  const noMatch = noText.match(/[0-9]{8,}/);
  const dateLine = lines.find((l) => l.items.some((it) => norm(it.t).includes(norm(cfg.dateLabel))));
  let invoiceDate = null;
  if (dateLine) {
    const dm = dateLine.items.map((it) => it.t).join(' ').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (dm) invoiceDate = `${dm[1]}-${String(dm[2]).padStart(2, '0')}-${String(dm[3]).padStart(2, '0')}`;
  }
  const totals = {
    amountNet: Math.round(rows.reduce((s, r) => s + r.amountNet, 0) * 100) / 100,
    taxAmount: Math.round(rows.reduce((s, r) => s + r.taxAmount, 0) * 100) / 100,
    totalWithTax: Math.round(rows.reduce((s, r) => s + r.amountWithTax, 0) * 100) / 100,
  };
  return { invoiceNo: noMatch ? noMatch[0] : null, invoiceDate, rows, totals };
}

/** 发票 PDF Buffer → 解析结果（表头/明细解析失败抛 PARSE_FAILED） */
function parseInvoice(buffer, cfg) {
  const items = extractText(buffer);
  return parseInvoiceItems(items, cfg);
}

module.exports = { extractText, parseInvoice, parseInvoiceItems, estWidth, groupLines };
