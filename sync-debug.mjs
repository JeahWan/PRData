#!/usr/bin/env node
/**
 * 调试快照同步（debug 包专用）。
 *
 * 产物结构与全量一致，只保留热度最高的 5 万款：
 * index / meta / detail / collections / recommend / dict / latest 都有，
 * 只是条目少，让 debug 包索引加载更快、内存占用更低。
 *
 * 部署：与 sync.mjs 一起放到 PRData 仓库根目录。
 * 推荐直接跑 `node sync.mjs` —— 它一次请求 IGDB 就同时写出
 * data/（全量）与 data-debug/（调试集），不用重复拉取。
 * 这个入口只用于「想单独重建调试集」的场景。
 *
 * 用法：
 *   TWITCH_CLIENT_ID=xxx TWITCH_CLIENT_SECRET=xxx \
 *     node sync-debug.mjs --out data-debug --debug-limit 50000
 */

import path from 'node:path';
import { run } from './sync.mjs';

const args = process.argv.slice(2);
function value(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const outDir = path.resolve(value('--out', 'data-debug'));
const limit = Number(value('--debug-limit', 50000));
const detailLimit = Number(value('--detail-limit', 50000));

run({
  outDir,
  gameLimit: limit,
  debugLimit: 0,
  detailLimit,
}).catch((error) => {
  console.error(`[igdb] 调试快照失败：${error?.message ?? error}`);
  process.exit(1);
});
