'use strict';
/**
 * 3.0 原生：设置 / 健康 / 备份 / 账簿清单（2026-12-17 Phase 5）
 *
 * 原实现：legacy/read-models/settingsQuery.js + legacy/services/settingsService.js#listBooks。
 * 直接读 v3_ 视图（rt().repo）与 rt().cfg，不再经过只读移植层垫片。
 */
const fs = require('node:fs');
const path = require('node:path');
const { rt } = require('./_runtime');
const { VIEW_OF } = require('../../repo/readRepo');
const cfgView = require('./configView');

function rules() {
  const cfg = cfgView.load();
  return {
    processTypes: cfg.rules.processTypes,
    matching: cfg.rules.matching,
    deduction: cfg.rules.deduction,
    closure: cfg.rules.closure,
    status: cfg.rules.status,
    exceptions: cfg.rules.exceptions,
  };
}

function config() {
  const cfg = cfgView.load();
  const v = cfgView.validate(cfg);
  return {
    app: cfg.app,
    books: cfg.books,
    sources: cfg.sources,
    validate: { ok: v.ok, errors: v.errors, warnings: v.warnings, scope: v.scope },
    templates: Object.keys(cfgView.loadTemplates()).filter(k => k !== '_errors'),
  };
}

function dbSize() {
  const file = rt().db.file;
  try {
    const s = fs.statSync(file);
    let wal = 0;
    try { wal = fs.statSync(file + '-wal').size; } catch (e) { wal = 0; }
    return { file: path.basename(file), bytes: s.size, walBytes: wal };
  } catch (e) {
    return { file: path.basename(file), bytes: 0, walBytes: 0 };
  }
}

/** 各表行数（健康页用，只列业务表） */
const KEY_TABLES = [
  'oa_document', 'oa_attachment', 'invoice', 'invoice_file', 'oa_invoice_relation',
  'ncc_voucher', 'ncc_voucher_line', 'oa_voucher_relation', 'invoice_voucher_relation',
  'yishui_invoice', 'yishui_invoice_line', 'deduction_check', 'manual_decision',
  'voucher_draft', 'voucher_bind', 'writeback_log', 'exception_item',
  'fetch_run', 'operation_log', 'ncc_balance', 'ncc_balance_aux',
];

function tableCount(t) {
  const view = VIEW_OF[t];
  if (!view) return null;
  const r = rt().repo.get(`SELECT COUNT(*) AS c FROM ${view}`);
  return r ? Number(r.c) : 0;
}

function health({ probe = false } = {}) {
  const repo = rt().repo;
  const tables = {};
  for (const t of KEY_TABLES) {
    try { tables[t] = tableCount(t); } catch (e) { tables[t] = null; }
  }

  const cfg = cfgView.load();
  const v = cfgView.validate(cfg);
  const lastSync = repo.get(`SELECT MAX(finished_at) t FROM v3_fetch_run WHERE status='ok'`);
  const lastFail = repo.get(`SELECT id, source_system, error_message, finished_at FROM v3_fetch_run
    WHERE status='failed' ORDER BY id DESC LIMIT 1`);
  const exc = repo.get(`SELECT SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) open,
      SUM(CASE WHEN status='handling' THEN 1 ELSE 0 END) handling FROM v3_exception_item`);
  const statuses = repo.all(`SELECT processing_status s, COUNT(*) c FROM v3_oa_document
    WHERE business_scope='in_scope' GROUP BY 1`);

  const out = {
    ok: v.ok,
    schema: {
      tables: repo.get("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").c,
      indexes: repo.get("SELECT COUNT(*) c FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").c,
      version: (() => { try { return repo.get('SELECT version FROM v3_v21_schema_migration ORDER BY applied_at DESC LIMIT 1').version; } catch (e) { return null; } })(),
    },
    db: dbSize(),
    tables,
    config: { errors: v.errors, warnings: v.warnings, scope: v.scope },
    sync: { lastOkAt: lastSync ? lastSync.t : null, lastFail: lastFail || null },
    exceptions: { open: (exc && exc.open) || 0, handling: (exc && exc.handling) || 0 },
    statuses: Object.fromEntries(statuses.map(r => [r.s, r.c])),
    templates: Object.keys(cfgView.loadTemplates()).filter(k => k !== '_errors'),
    uptimeSec: Math.round(process.uptime()),
    memoryMB: Math.round(process.memoryUsage().rss / 1048576),
    nodeVersion: process.version,
    builtAt: new Date().toISOString(),
  };

  // 网络可达性只在显式 probe 时做（默认不阻塞）
  if (probe) {
    const net = require('node:net');
    const probeTcp = (host, port, ms) => new Promise(resolve => {
      const t0 = Date.now();
      const sock = new net.Socket();
      let done = false;
      const fin = ok => { if (done) return; done = true; try { sock.destroy(); } catch (e) { /* ignore */ } resolve({ ok, ms: Date.now() - t0 }); };
      sock.setTimeout(ms);
      sock.once('connect', () => fin(true));
      sock.once('timeout', () => fin(false));
      sock.once('error', () => fin(false));
      sock.connect(port, host);
    });
    return Promise.all([
      probeTcp('ncc.example.internal', 8088, 1500),
      probeTcp('yishui.example.com', 18080, 1500),
      probeTcp('www.oa.example.com', 80, 1500),
    ]).then(([ncc, ys, oa]) => {
      out.network = {
        ncc: { host: 'ncc.example.internal:8088', reachable: ncc.ok, ms: ncc.ms, note: '仅内网 办公WiFi' },
        yishui: { host: 'yishui.example.com:18080', reachable: ys.ok, ms: ys.ms },
        oa: { host: 'www.oa.example.com', reachable: oa.ok, ms: oa.ms },
      };
      return out;
    });
  }
  return out;
}

function backups() {
  const dir = path.join(rt().root, 'data', 'v21_snapshot', 'backups');
  if (!fs.existsSync(dir)) return { dir, total: 0, items: [] };
  const items = fs.readdirSync(dir)
    .filter(f => f.endsWith('.db'))
    .map(f => {
      const st = fs.statSync(path.join(dir, f));
      return { file: f, bytes: st.size, mtime: st.mtime.toISOString() };
    })
    .sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
    .slice(0, 100);
  return { dir, total: items.length, items };
}

/** 库内账簿清单（读模型直接读库，不回读 config，保证"库里是什么就显示什么"） */
function listBooks() {
  return rt().repo.all('SELECT key,label,pk,project_name,in_scope,fiscal_years,keywords,note,updated_at FROM v3_ncc_book ORDER BY key');
}

module.exports = { rules, config, health, backups, listBooks };
