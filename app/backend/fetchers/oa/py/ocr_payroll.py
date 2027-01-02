# -*- coding: utf-8 -*-
"""
工资结算汇总单 PDF → 按项目行拆分（OCR + 坐标分列）

背景：这类 PDF 是扫描件（pdfplumber 字符数 = 0），只能 OCR。
做法：先认表头（应得金额 / 实发金额 / 人数 的 x 坐标），再按 x 把每个数字归到最近的列，
      按 y 聚成行，最后输出「单位名称 / 人数 / 应得 / 实发 / 明细列」。

2027-01-02 单位名称重建：
  单位列很窄，长项目名在单元格里竖排折成多行（如「内蒙/古科/右项/目部」），OCR 按文本行
  输出会拆成多条「无金额碎片行」。现在以「有金额的数据行」为锚点：单位列的文本框按 y 归到
  最近的锚点，按 y 从上到下拼成完整单位名（示例枫林项目部 / 枫林旗升压站项目部…），
  无金额的碎片行不再单独输出。

用法：
  python tools/ocr_payroll.py <pdf> [--json]
输出：JSON 行数组（stdout）或可读表格
"""
import sys, json, re
from pathlib import Path
import fitz
from rapidocr_onnxruntime import RapidOCR

NUM = re.compile(r'^-?[\d,]+(\.\d+)?$')
NOISE_UNIT = re.compile(r'^(金额|序号|单位|人数|人数合计|岗位工资|绩效工资|年功工资|有资假|有资假工资|施工费|远征费|降温费|其它|其他|电脑|补助|电脑补助|通讯费|养老金|失业金|医疗金|住房金|专项扣|除合计|生活费|代扣税|本次|扣款|合计|结算员|岗位工作|工资|各种津贴、补贴|扣款金额|应得金额|实发金额|税基数|本次扣|工资单)$')


def to_num(s):
    t = str(s).replace(',', '').replace('，', '').replace(' ', '')
    if not NUM.match(t):
        return None
    try:
        return float(t)
    except ValueError:
        return None


def ocr_lines(pdf_path, dpi=200, max_pages=99):
    """返回 (lines, boxes)：lines 按 y 聚好的行；boxes 原始文本框（含 page / yc，用于重建单位名）"""
    doc = fitz.open(pdf_path)
    engine = RapidOCR()
    all_lines = []   # [{page, y, items:[(x, text)]}]
    all_boxes = []   # [{page, x0, x1, yc, h, t}]
    for pno in range(min(len(doc), max_pages)):
        pix = doc[pno].get_pixmap(dpi=dpi)
        img = Path(pdf_path).parent / f"__ocr_{Path(pdf_path).stem}_p{pno}.png"
        pix.save(img)
        res, _ = engine(str(img))
        try:
            img.unlink()
        except OSError:
            pass
        if not res:
            continue
        boxes = []
        for box, text, score in res:
            xs = [p[0] for p in box]
            ys = [p[1] for p in box]
            boxes.append({"x0": min(xs), "x1": max(xs), "yc": sum(ys) / 4, "h": max(ys) - min(ys), "t": text.strip()})
        boxes.sort(key=lambda b: b["yc"])
        if not boxes:
            continue
        for b in boxes:
            all_boxes.append({"page": pno, "x0": b["x0"], "x1": b["x1"], "yc": b["yc"], "h": b["h"], "t": b["t"]})
        h = sorted(b["h"] for b in boxes)[len(boxes) // 2] or 12
        rows, cur, cy = [], [], None
        for b in boxes:
            if cy is None or abs(b["yc"] - cy) <= h * 0.7:
                cur.append(b)
                cy = b["yc"] if cy is None else (cy + b["yc"]) / 2
            else:
                rows.append(cur)
                cur = [b]
                cy = b["yc"]
        if cur:
            rows.append(cur)
        for r in rows:
            r.sort(key=lambda b: b["x0"])
            all_lines.append({"page": pno, "y": r[0]["yc"], "items": [(round(b["x0"]), b["t"]) for b in r]})
    return all_lines, all_boxes


def find_header(lines):
    """找含 应得/实发/人数 的表头行，返回 {列名: x} 与行号"""
    for i, ln in enumerate(lines):
        joined = " ".join(t for _, t in ln["items"])
        if ("实发" in joined or "应得" in joined) and ("单位" in joined or "人数" in joined):
            return i, {t: x for x, t in ln["items"]}
    return None, None


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    as_json = '--json' in sys.argv
    if not args:
        print("用法: python ocr_payroll.py <pdf> [--json]")
        return
    pdf = args[0]
    lines, boxes = ocr_lines(pdf)
    hi, head = find_header(lines)
    if hi is None:
        print(json.dumps({"error": "没认出表头", "lines": [" ".join(t for _, t in ln["items"]) for ln in lines[:6]]}, ensure_ascii=False))
        return
    # 表头两行（有些表头折成两行），合并取列名位置
    head_all = []
    for ln in lines[max(0, hi - 1):hi + 2]:
        head_all.extend(ln["items"])
    def col_x(*names):
        for x, t in head_all:
            if any(n in t for n in names):
                return x
        return None
    cols = {
        "idx": col_x("序号"),
        "unit": col_x("单位"),
        "people": col_x("人数"),
        "bt": col_x("电脑"),          # 电脑补助（表头可能折行成「电脑」+「补助」）
        "tx": col_x("通讯费"),
        "gross": col_x("应得"),
        "net": col_x("实发"),
        "tax": col_x("代扣税"),
        "pension": col_x("养老金"),
        "medical": col_x("医疗金"),
        "unemp": col_x("失业金"),
        "fund": col_x("住房金"),
        "life": col_x("生活费"),
    }
    # ⚠️ 列间距只有约 72px，原来用固定 tol=90 会把数字吸到相邻列（养老取成应得、个税丢失）。
    #    改成：tol = 相邻列最小间距的一半（30~70），并按"最近且不重复"全局贪心配对。
    col_xs = sorted(v for v in cols.values() if v is not None)
    gaps = [b - a for a, b in zip(col_xs, col_xs[1:]) if b - a > 10]
    tol = max(30, min(70, (min(gaps) if gaps else 72) / 2))
    num_cols = [(k, v) for k, v in cols.items() if v is not None and k not in ("idx", "unit")]

    def assign(items):
        """把一行里的数字分配给各金额列：距离最近且一列只用一次"""
        vals = []
        for x, t in items:
            v = to_num(t)
            if v is not None:
                vals.append((x, v))
        out = {k: None for k, _ in num_cols}
        pairs = []
        for i, (x, v) in enumerate(vals):
            for name, cx in num_cols:
                pairs.append((abs(x - cx), i, name))
        pairs.sort()
        used_v, used_c = set(), set()
        for d, i, name in pairs:
            if d > tol:
                break
            if i in used_v or name in used_c:
                continue
            out[name] = vals[i][1]
            used_v.add(i)
            used_c.add(name)
        return out

    # ---- 1) 数据行锚点：有 gross 或 net 的行，同页 30px 内聚成同一条 ----
    # 表尾「人数合计 / 岗位工资合计 …」汇总区（含其后的总计数字行）不是项目行，整段跳过
    footer_y = {}
    for ln in lines[hi + 1:]:
        ftxt = " ".join(t for _, t in ln["items"])
        if "人数合计" in ftxt:
            if ln["page"] not in footer_y or ln["y"] < footer_y[ln["page"]]:
                footer_y[ln["page"]] = ln["y"]
    anchors = []   # [{page, y, lines:[{ln, v}]}]
    for ln in lines[hi + 1:]:
        if ln["page"] in footer_y and ln["y"] >= footer_y[ln["page"]] - 10:
            continue
        items = ln["items"]
        txt = " ".join(t for _, t in items)
        if "合计" in txt and len(items) < 6:
            continue
        v = assign(items)
        if v.get("gross") is None and v.get("net") is None:
            continue
        hit = None
        for a in anchors:
            if a["page"] == ln["page"] and abs(a["y"] - ln["y"]) <= 30:
                hit = a
                break
        if hit is None:
            anchors.append({"page": ln["page"], "y": ln["y"], "lines": [{"ln": ln, "v": v}]})
        else:
            hit["lines"].append({"ln": ln, "v": v})
            hit["y"] = sum(x["ln"]["y"] for x in hit["lines"]) / len(hit["lines"])

    # ---- 2) 单位列文本框按 y 归到最近锚点，从上到下拼出完整单位名 ----
    unit_x = cols["unit"]
    header_y = {}
    for ln in lines[:hi + 1]:
        header_y[ln["page"]] = max(header_y.get(ln["page"], 0), ln["y"])
    unit_parts = [[] for _ in anchors]
    if unit_x is not None:
        for b in boxes:
            t = b["t"]
            if not t or to_num(t) is not None:
                continue
            if b["x0"] > unit_x + 140 or b["x0"] < unit_x - 130:
                continue
            if b["yc"] <= header_y.get(b["page"], 0) + 10:
                continue
            if NOISE_UNIT.match(t.replace(" ", "")):
                continue
            if "合计" in t or re.search(r'岗位工资|绩效工资|年功工资|有资假|施工费|远征费|降温费|通讯费|电脑补助|专项扣|代扣税|生活费|应得金额|实发金额|税基数|结算员', t):
                continue
            best, bd = None, 1e9
            for i, a in enumerate(anchors):
                if a["page"] != b["page"]:
                    continue
                d = abs(a["y"] - b["yc"])
                if d < bd:
                    best, bd = i, d
            if best is not None and bd <= 80:
                unit_parts[best].append((b["yc"], b["x0"], t))
    unit_names = []
    for parts in unit_parts:
        parts.sort(key=lambda p: (p[0], p[1]))
        unit_names.append("".join(p[2] for p in parts))

    rows = []
    for ai, a in enumerate(anchors):
        # 同一锚点可能有多条数字折行：取字段最全的一条，缺的字段用同锚点其它行补
        def score(entry):
            v = entry["v"]
            return (1 if v.get("gross") is not None else 0) + (1 if v.get("net") is not None else 0), sum(1 for k in v if v[k] is not None)
        best_line = max(a["lines"], key=score)
        v = dict(best_line["v"])
        for entry in a["lines"]:
            for k, val in entry["v"].items():
                if v.get(k) is None and val is not None:
                    v[k] = val
        unit = unit_names[ai]
        if not unit:
            # 兜底：沿用旧逻辑，从数据行里取第一个单位列文本
            for x, t in best_line["ln"]["items"]:
                if unit_x is not None and abs(x - unit_x) < 260 and to_num(t) is None and len(t) > 1:
                    unit = t
                    break
        if not unit:
            continue
        # 自洽校验：应得 − 各扣款 = 实发（差 0.01 元内算平），不平则标记，供人工复核
        deducts = [v.get(k) for k in ("pension", "unemp", "medical", "fund", "life", "tax")]
        deducts = [x for x in deducts if x is not None]
        check = None
        if v.get("gross") is not None and v.get("net") is not None and deducts:
            check = round(v["gross"] - sum(deducts) - v["net"], 2)
        rows.append({
            "unit": unit,
            "people": v.get("people"),
            "bt": v.get("bt"),
            "tx": v.get("tx"),
            "gross": v.get("gross"),
            "net": v.get("net"),
            "tax": v.get("tax"),
            "pension": v.get("pension"),
            "medical": v.get("medical"),
            "unemp": v.get("unemp"),
            "fund": v.get("fund"),
            "life": v.get("life"),
            "check": check,
            "raw": " ".join(t for _, t in best_line["ln"]["items"])[:200],
        })
    out = {"pdf": str(pdf), "headerCols": cols, "rows": rows}
    if as_json:
        print(json.dumps(out, ensure_ascii=False))
    else:
        print("列坐标:", {k: v for k, v in cols.items() if v})
        for r in rows:
            print(f'{str(r["unit"])[:28]:30} 人数{r["people"] or "":>4} 应得{r["gross"] or 0:>12.2f} 实发{r["net"] or 0:>12.2f}')


if __name__ == '__main__':
    main()
