'use strict';
/**
 * 测试公用：只读仓库内配置 JSON。
 *   - config.load() 只读 app/config/ 下的 JSON，不打开数据库、不访问网络；
 *   - 规则层与校验器都要求调用方注入 R（cfg.rules）；
 *   - 负例在 structuredClone 出来的副本上改字段，绝不改被 deepFreeze 的真实配置。
 */
const appConfig = require('../../backend/app/config');

let cached = null;

/** 真实配置（已通过全部 configValidators 并冻结） */
function realCfg() {
  if (!cached) cached = appConfig.load();
  return cached;
}

/** 可随意修改的配置副本（用于反例） */
function cloneCfg() { return structuredClone(realCfg()); }

/** 真实 cfg.rules（冻结） */
function realR() { return realCfg().rules; }

/** 可随意修改的 rules 副本（用于反例） */
function cloneR() { return structuredClone(realCfg().rules); }

module.exports = { realCfg, cloneCfg, realR, cloneR };
