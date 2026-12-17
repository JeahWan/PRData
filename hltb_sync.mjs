// HowLongToBeat 静态数据快照生成脚本
//
// 背景：HLTB 全站启用 Fastly Client Challenge，普通 HTTP 客户端拿到的
// 是 200 + HTML 挑战页。本脚本用 Playwright 起真实 Chromium，在页面上下文
// 里调 /api/search/site/init + /api/search/site，空关键词分页拉全量。
//
// 每页返回 20 条（接口 size 上限 20），约 4900 页。单路、每页间隔 3 秒，
// 加上挑战重试约 4-6 小时；每 100 页把进度 push 到数据仓库独立分支，
// 失败后重跑从断点继续。
//
// 用法（在 PRData 仓库根目录）：
//   node hltb_sync.mjs --out data/hltb.json --progress progress/pages.jsonl \
//     --interval 3000 --checkpoint 100 --push --branch hltb
//
// 脚本源码在本仓库 tools/hltb_sync，改完要同步到 PRData 根目录（hltb_sync.mjs）。

import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import process from 'process';
import { execFileSync } from 'child_process';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
};
const OUT = arg('out', 'data/hltb.json');
const PROGRESS = arg('progress', 'progress/pages.jsonl');
const INTERVAL = Number(arg('interval', 3000));
const CHECKPOINT = Number(arg('checkpoint', 100));
const PUSH = arg('push', false) === true;
const BRANCH = arg('branch', 'hltb');
const LIMIT_PAGES = Number(arg('limit-pages', 0)); // 0 = 全部，仅本地调试用
const REFRESH_TOKEN_EVERY = Number(arg('token-every', 60000)); // 毫秒

const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  'Mozilla/5.0 (X11; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0',
];
const UA = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

const searchBody = (page, size = 20) => ({
  searchType: 'games',
  searchTerms: [''],
  searchPage: page,
  size,
  searchOptions: {
    games: {
      userId: 0,
      platform: '',
      sortCategory: 'popular',
      rangeCategory: 'main',
      rangeTime: { min: 0, max: 0 },
      gameplay: { perspective: '', flow: '', genre: '', difficulty: '' },
      rangeDate: { min: '', max: '' },
      modifier: '',
    },
    users: { sortCategory: 'postcount' },
    lists: { sortCategory: 'follows' },
    filter: '',
    sort: 0,
    randomizer: 0,
  },
  useCache: true,
});

// ---------- 进度文件 ----------

function loadProgress() {
  const done = new Map(); // page -> entries
  let pageTotal = 0;
  if (!fs.existsSync(PROGRESS)) return { done, pageTotal };
  const text = fs.readFileSync(PROGRESS, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj.p === 'number' && Array.isArray(obj.d)) {
        done.set(obj.p, obj.d);
      }
      if (obj.pageTotal) pageTotal = obj.pageTotal;
    } catch {
      // 截断的半行直接跳过
    }
  }
  return { done, pageTotal };
}

function appendProgress(page, entries, pageTotal) {
  fs.mkdirSync(path.dirname(PROGRESS), { recursive: true });
  const line = JSON.stringify({ p: page, pageTotal, d: entries }) + '\n';
  fs.appendFileSync(PROGRESS, line);
}

// ---------- git 断点提交 ----------

function git(argsList) {
  execFileSync('git', argsList, { stdio: 'inherit' });
}

function checkpointCommit({ removeProgress = false } = {}) {
  if (!PUSH) return;
  try {
    if (removeProgress) {
      // progress 删除 + data/hltb.json 更新一起提交
      git(['add', '-A', 'data', 'progress']);
    } else {
      git(['add', PROGRESS]);
    }
    let hasStaged = true;
    try {
      execFileSync('git', ['diff', '--cached', '--quiet'], { stdio: 'ignore' });
      hasStaged = false;
    } catch {
      // diff --quiet 返回 1 表示有变更
    }
    if (!hasStaged) return;
    // 用 amend 保持分支只有一个提交，避免历史无限膨胀
    git(['commit', '--amend', '--no-edit', '--quiet']);
    git(['push', '--force', '--quiet', 'origin', `HEAD:${BRANCH}`]);
    log('checkpoint pushed');
  } catch (err) {
    // 断点推送失败不中断抓取，下次 checkpoint 再试
    log('checkpoint push failed:', err.message);
  }
}

// ---------- 抓取 ----------

async function main() {
  const { done, pageTotal: savedPageTotal } = loadProgress();
  let pageTotal = savedPageTotal || 0;
  log(
    `resume: done pages=${done.size}${pageTotal ? ` / ${pageTotal}` : ''}`,
  );

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 1280, height: 800 },
    userAgent: UA,
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  const page = await context.newPage();

  await page.goto('https://howlongtobeat.com/', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await sleep(2000);

  const initToken = () =>
    page.evaluate(async () => {
      try {
        const res = await fetch(`/api/search/site/init?t=${Date.now()}`, {
          headers: { Accept: 'application/json' },
        });
        const text = await res.text();
        const json = JSON.parse(text);
        return typeof json?.token === 'string' ? json.token : null;
      } catch {
        return null;
      }
    });

  const searchPage = (token, pageNum) =>
    page.evaluate(
      async ({ token, body }) => {
        try {
          const res = await fetch('/api/search/site', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-auth-token': token,
            },
            body: JSON.stringify(body),
          });
          const text = await res.text();
          const json = JSON.parse(text);
          const data = Array.isArray(json?.data) ? json.data : null;
          return {
            ok: !!data,
            pageTotal: json?.pageTotal ?? 0,
            data:
              data?.map((item) => [
                String(item?.game_name ?? '').trim(),
                Number(item?.comp_main) || 0,
                Number(item?.comp_plus) || 0,
                Number(item?.comp_100) || 0,
                Number(item?.count_comp) || 0,
                String(item?.profile_platform ?? '').trim(),
                Number(item?.game_id) || 0,
              ]) ?? null,
          };
        } catch {
          return { ok: false };
        }
      },
      { token, body: searchBody(pageNum) },
    );

  let token = null;
  let tokenAt = 0;
  const ensureToken = async (force = false) => {
    if (!force && token && Date.now() - tokenAt < REFRESH_TOKEN_EVERY) {
      return token;
    }
    for (let i = 0; i < 6; i++) {
      const t = await initToken();
      if (t) {
        token = t;
        tokenAt = Date.now();
        return token;
      }
      await sleep(1500);
    }
    return null;
  };

  let newPages = 0;
  let pendingCheckpoint = 0;
  const startedAt = Date.now();

  for (let p = 1; ; p++) {
    if (LIMIT_PAGES > 0 && p > LIMIT_PAGES) break;
    if (pageTotal > 0 && p > pageTotal) break;
    if (done.has(p)) continue;

    const pageStart = Date.now();
    let entries = null;
    let resultPageTotal = 0;
    for (let attempt = 0; attempt < 12 && !entries; attempt++) {
      const tok = await ensureToken(attempt > 0);
      if (!tok) {
        log(`p${p} attempt${attempt}: token unavailable`);
        await sleep(2000);
        continue;
      }
      const res = await searchPage(tok, p);
      if (res.ok) {
        entries = res.data;
        resultPageTotal = res.pageTotal;
      } else {
        // 挑战页 / token 失效：清 token，稍后重试
        token = null;
        await sleep(1500);
      }
    }
    if (!entries) {
      throw new Error(`page ${p} failed after retries`);
    }

    if (p === 1 && resultPageTotal > 0) {
      pageTotal = resultPageTotal;
      log(`pageTotal=${pageTotal}`);
    }
    // 只保留有时长数据的条目，减少进度文件体积
    const filtered = entries.filter((e) => e[0] && (e[1] || e[2] || e[3]));
    appendProgress(p, filtered, pageTotal);
    done.set(p, filtered);
    newPages++;
    pendingCheckpoint++;

    if (pendingCheckpoint >= CHECKPOINT) {
      pendingCheckpoint = 0;
      checkpointCommit();
    }

    if (newPages % 25 === 0 || p === 1) {
      const elapsed = (Date.now() - startedAt) / 1000;
      const finished = done.size;
      const total = pageTotal || finished;
      const remain = total - finished;
      const eta = remain > 0 ? (elapsed / newPages) * remain : 0;
      log(
        `p${p} done=${finished}/${total} (${((finished / total) * 100).toFixed(1)}%) eta=${(eta / 3600).toFixed(2)}h`,
      );
    }

    // 固定间隔（从请求开始算），避免请求过密
    const spent = Date.now() - pageStart;
    if (LIMIT_PAGES === 0 || p < LIMIT_PAGES) {
      await sleep(Math.max(0, INTERVAL - spent));
    }
  }

  if (LIMIT_PAGES > 0) {
    checkpointCommit();
    log('limit-pages reached, skip building output');
    await browser.close();
    return;
  }

  if (pageTotal === 0) throw new Error('pageTotal unknown');
  if (done.size < pageTotal) {
    throw new Error(`incomplete: ${done.size}/${pageTotal}`);
  }

  // ---------- 生成输出 ----------

  // 同名不同版本（如 1998 原版 / 2026 重制）各自保留一条，客户端按平台区分；
  // 按 game_id 去重（旧进度文件没有 game_id 时退回 名称+平台）
  const byKey = new Map();
  for (let p = 1; p <= pageTotal; p++) {
    const entries = done.get(p) || [];
    for (const e of entries) {
      const [name, main, plus, comple, count, platform = '', id] = e;
      if (!name || !(main || plus || comple)) continue;
      const key = id ? `id:${id}` : `${name}\u0000${platform}`;
      const prev = byKey.get(key);
      if (!prev || count > prev[4]) {
        byKey.set(key, [name, main, plus, comple, count, platform]);
      }
    }
  }
  const games = [...byKey.values()].sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    return a[5] < b[5] ? -1 : a[5] > b[5] ? 1 : 0;
  });
  const today = new Date().toISOString().slice(0, 10);
  const payload = JSON.stringify({ v: today, count: games.length, games });
  const outPath = path.resolve(OUT);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp`;
  fs.writeFileSync(tmpPath, payload);
  fs.renameSync(tmpPath, outPath);
  // 版本文件：客户端只拉这个小文件比对版本，再决定是否下载完整快照
  const latestPath = path.join(path.dirname(outPath), 'latest.json');
  fs.writeFileSync(latestPath, JSON.stringify({ v: today, count: games.length }));

  log(`built ${OUT}: ${games.length} games, ${(payload.length / 1024 / 1024).toFixed(2)} MB`);

  // 清掉进度文件，下一轮从头抓
  try {
    fs.rmSync(PROGRESS, { force: true });
    const dir = path.dirname(PROGRESS);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {}
  checkpointCommit({ removeProgress: true });
  log('all done');

  await browser.close();
}

main().catch(async (err) => {
  console.error('failed:', err?.message || err);
  // 失败时也尽量把当前进度推上去，避免白跑
  try {
    checkpointCommit();
  } catch {}
  process.exit(1);
});
