-- 2026-12-31：OA 流程「豁免」页签 —— 未完结流程按 OA 单据编号登记，抓 OA 详情写入工作台
--
-- 用户拍板（2026-12-31）：
--   ① 入口：OA 流程第 5 个页签「豁免」（单据 / 税金 / 收款 / 借款 / 豁免）；
--   ② 登记时按单号抓 OA 单据详情（表单/单位），写入 oa_document，像正常完结单据一样显示与处理；
--   ③ 豁免单不剔除任何统计口径（照常计入未记账 / 未闭环 / 待办 / 月结等计数）；
--   ④ 撤销只在单据尚无任何下游（发票 / 凭证 / 草稿 / 人工裁定）时允许。
-- 本表只记「哪张单被豁免登记过」及登记时的 OA 流程状态与备注；单据本体在 oa_document（oa_id 指回）。
-- 一个单号只允许登记一次（doc_no UNIQUE）；撤销即删本行 + 清理未使用的单据（operation_log 留审计）。
CREATE TABLE IF NOT EXISTS v3_oa_waiver (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_no       TEXT NOT NULL UNIQUE,          -- OA 单据编号（用户输入，去首尾空白）
  fd_id        TEXT NOT NULL,                 -- OA 流程 fdId（抓详情 / 对账用）
  oa_id        INTEGER,                       -- 工作台 oa_document.id（登记成功后回填）
  oa_status    TEXT,                          -- 登记时 OA 流程状态（如：待审）
  oa_title     TEXT,                          -- 登记时 OA 流程标题
  note         TEXT,                          -- 登记备注（用户填写，可空）
  operator     TEXT NOT NULL DEFAULT 'web',
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS v3_oa_waiver_oa ON v3_oa_waiver(oa_id);
CREATE INDEX IF NOT EXISTS v3_oa_waiver_created ON v3_oa_waiver(created_at);
