-- 2026-12-31 晚：OA 流程「备用金补足」页签（与经办人甲同构：勾选 → 预览 → 一键发起 → 状态回执 → 已发起清单）
--
-- 用户拍板（2026-12-31）：
--   ① 收尾动作：填完 + 签章 + 暂存 OA 草稿箱（只暂存不提交，与经办人甲一致）；
--   ② 保留「忽略 / 标记已补 / 未关联提示」（人工处置仍落 v3_reserve_override 表，迁移 0005）；
--   ③ 旧「备用金补足」页（候选/批次/历史已补）下线，备份金补足改为 OA 流程第 7 个页签。
--
-- 发起记录表：点「发起备用金补足表」→ 本表落 pending → spawn tools/oa_reserve_fill.js
--   （CDP 打开补足表新增页 → 填主表+明细行 → 写关联文档+摘要 → 逐行对账+全量回读
--    → 签章 → N4 处理人 → 暂存草稿箱）→ 回执文件驱动 saved/failed。
CREATE TABLE IF NOT EXISTS v3_oa_reserve (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  book             TEXT,                       -- 顶栏账簿（如 proj_a，可空=全部）
  voucher_keys     TEXT NOT NULL,              -- 勾选的候选凭证 key 列表（JSON 数组，如 ["V32","V65"]）
  voucher_nos      TEXT NOT NULL,              -- 凭证号标签列表（JSON 数组，如 ["2026-12 记-12"]）
  doc_nos          TEXT NOT NULL,              -- 进补足表的源单据编号（JSON 数组）
  total_cents      INTEGER NOT NULL,           -- 补足金额合计（分）
  row_count        INTEGER NOT NULL,           -- 明细行数
  payload_json     TEXT,                       -- 发给填表脚本的完整输入（字段映射+明细行）
  status           TEXT NOT NULL DEFAULT 'pending',  -- pending 发起中 | saved 已暂存 | failed 未成功
  oa_fd_id         TEXT,                       -- OA 暂存成功后的 fdId
  oa_doc_no        TEXT,                       -- OA 备用金补足表编号（BYJBZ...）
  error            TEXT,
  created_at       TEXT NOT NULL,
  finished_at      TEXT
);
CREATE INDEX IF NOT EXISTS v3_oa_reserve_status ON v3_oa_reserve(status);
CREATE INDEX IF NOT EXISTS v3_oa_reserve_created ON v3_oa_reserve(created_at);
