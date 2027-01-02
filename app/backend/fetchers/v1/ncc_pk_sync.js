#!/usr/bin/env node
/* P0-4 凭证身份同步：查询 NCC 凭证列表，按 pk_voucher 落库，并重建带 pk 的索引
 * 用法：node ncc_pk_sync.js [year] [book...]
 *   例：node ncc_pk_sync.js 2026
 *       node ncc_pk_sync.js 2026 proj_a proj_c
 * 产物：data/ncc_pk_map.json（pk ↔ 期间+号 + 号变更历史）
 *       data/ncc_index_<book>.json（补 pk 字段，其余字段不变）
 * 只读 NCC，不写任何源系统；失败时不覆盖旧文件
 */
const fs = require("fs");
const path = require("path");
const q = require("./ncc_query.js");
const pk = require("./lib/pk.cjs");
const core = require("./lib/core.cjs");

const DATA = path.join(__dirname, "data");
const year = /^20\d{2}$/.test(process.argv[2] || "") ? Number(process.argv[2]) : new Date().getFullYear();
const argBooks = process.argv.slice(3).filter(Boolean);
const books = (argBooks.length ? argBooks : q.books().map(b => b.key));

(async () => {
  const t0 = Date.now();
  const db = pk.load();
  let totalReq = 0, totalRows = 0;
  const summary = [];

  for (const key of books) {
    const b = q.books().find(x => x.key === key);
    if (!b) { console.log(`⚠ 未知账簿 ${key}，跳过`); continue; }
    try {
      const r = await q.queryVouchers({
        book: key,
        start: `${year}-01-01`,
        end: `${year}-12-31`,
        pageSize: 5000,
      });
      totalReq++;
      const vouchers = (r.vouchers || []).map(v => ({
        pk: v.pk_voucher,
        year,
        period: String(v.period).padStart(2, "0"),
        num: Number(v.num),
        date: (v.prepareddate || "").slice(0, 10),
        explanation: v.explanation || "",
        totalDebit: v.totaldebit,
      })).filter(v => v.pk);
      if (!vouchers.length) {
        // 年度切换：当前年暂无新凭证属正常（如 1 月初），保留旧索引，不视为失败；历史年 0 张仍报错
        if (year === new Date().getFullYear()) {
          console.log(`⚠ ${b.label} ${year}: 0 张（年度切换后暂无新凭证，保留旧索引）`);
          summary.push({ book: key, label: b.label, rows: 0, skipped: true, created: 0, changed: 0, deleted: 0 });
          continue;
        }
        throw new core.ExtError("EMPTY_UNEXPECTED", `${b.label} ${year} 年凭证为 0，拒绝更新索引`);
      }

      const s = pk.syncBook(db, key, year, vouchers);
      pk.save(db);

      // 只对当年重建索引；历史年只入 pk 映射库（索引文件只保存当年，避免被覆盖）
      if (year !== new Date().getFullYear()) {
        totalRows += vouchers.length;
        summary.push({ book: key, label: b.label, rows: vouchers.length, created: s.created, changed: s.changed, deleted: s.deleted, index: false });
        console.log(`✅ ${b.label} ${year}: ${vouchers.length} 张（仅入 pk 库，不改索引）`);
        continue;
      }

      // 重建索引（保留原有字段形状，仅增加 pk）
      const idx = vouchers.map(v => ({
        pk: v.pk, period: v.period, num: String(v.num),
        totaldebit: v.totalDebit == null ? "" : String(v.totalDebit),
        date: v.date, explanation: v.explanation,
      })).sort((a, b2) => (a.period === b2.period ? Number(a.num) - Number(b2.num) : a.period.localeCompare(b2.period)));

      const w = core.writeJsonGuarded(path.join(DATA, `ncc_index_${key}.json`),
        { builtAt: core.nowLocal(), count: idx.length, vouchers: idx },
        { label: `ncc_index_${key}.json`, maxShrink: 0.2 });

      totalRows += vouchers.length;
      summary.push({ book: key, label: b.label, rows: vouchers.length, created: s.created, changed: s.changed, deleted: s.deleted, backup: !!w.backup });
      console.log(`✅ ${b.label} ${year}: ${vouchers.length} 张（新增 ${s.created} / 号变更 ${s.changed} / 删除 ${s.deleted}）`);
    } catch (e) {
      console.error(`❌ ${b.label}: ${e.message}`);
      core.logRun({ task: "ncc_pk_sync", status: "fail", code: e.code || "", rows: 0, msg: `${key}: ${String(e.message).slice(0, 300)}` });
    }
  }

  core.logRun({
    task: "ncc_pk_sync", status: summary.length ? "ok" : "fail",
    req: totalReq, rows: totalRows, ms: Date.now() - t0,
    msg: summary.map(s => `${s.book}:${s.rows}/+${s.created}/~${s.changed}/-${s.deleted}`).join(" "),
  });
  console.log("\n汇总:", JSON.stringify(summary));
  const st = pk.stats();
  console.log("pk 映射库:", JSON.stringify(st));
  if (!summary.length) process.exitCode = 1;
})().catch(e => {
  console.error("❌ 同步失败:", e.message);
  core.logRun({ task: "ncc_pk_sync", status: "fail", code: e.code || "", msg: String(e.message).slice(0, 500) });
  process.exit(1);
});
