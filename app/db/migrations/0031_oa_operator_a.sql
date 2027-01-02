-- 2026-12-31：OA 流程「经办人甲」页签 —— 勾选经办人甲零星报销单（安措费）→ 解析单据表单内发票明细
--   → 每行价税合计 ×1.5、数量不变、单价倒推 → 发起「开票申请表（经办人甲）」（只暂存 OA 草稿箱，不提交）。
--
-- 用户口径（2026-12-31）：
--   ① 经办人甲不再放流程类型筛选片，改成 OA 流程第 6 个页签（单据/税金/收款/借款/豁免/经办人甲）；
--   ② 页签下列 经办人甲零星报销单（LFRLXFYBXD(ACF) 系列），勾选单据 → 按单据表单里的发票文件解析发票明细；
--   ③ 多张单据合并为一张开票申请表（与历史单一致）；
--   ④ 金额口径：每行含税金额 = 源发票行价税合计 ×1.5（四舍五入到分），数量不变，单价 = 金额÷数量 截断 2 位；
--      不含税 = round(金额/1.13,2)，税额 = 金额−不含税，税率固定 13%；
--   ⑤ 点「发起」走 CDP 填表 + 签章 + 暂存 OA 草稿箱，本表记发起记录（pending → saved/failed）。
CREATE TABLE IF NOT EXISTS v3_oa_operator_a (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  book                 TEXT,                       -- 顶栏账簿（如 proj_a，可空=全部）
  doc_ids              TEXT NOT NULL,              -- 勾选的源单据 oa_document.id 列表（JSON 数组）
  doc_nos              TEXT NOT NULL,              -- 勾选的源单据编号列表（JSON 数组）
  source_total_cents   INTEGER NOT NULL,           -- 勾选单据金额合计（分）
  amount_cents         INTEGER NOT NULL,           -- 申请开票金额（含税，分）
  net_cents            INTEGER NOT NULL,           -- 不含税金额（分）
  tax_cents            INTEGER NOT NULL,           -- 税额（分）
  row_count            INTEGER NOT NULL,           -- 明细行数
  payload_json         TEXT,                       -- 发给填表脚本的完整输入（字段映射+明细行）
  status               TEXT NOT NULL DEFAULT 'pending',  -- pending 发起中 | saved 已暂存 | failed 未成功
  oa_fd_id             TEXT,                       -- OA 暂存成功后的 fdId
  oa_doc_no            TEXT,                       -- OA 开票申请表编号（KPSQ（FQY）YYYYMM00N）
  error                TEXT,
  created_at           TEXT NOT NULL,
  finished_at          TEXT
);
CREATE INDEX IF NOT EXISTS v3_oa_operator_a_status ON v3_oa_operator_a(status);
CREATE INDEX IF NOT EXISTS v3_oa_operator_a_created ON v3_oa_operator_a(created_at);
