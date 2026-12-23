#!/usr/bin/env node
/**
 * IGDB 全量快照生成脚本。
 *
 * 用法：
 *   TWITCH_CLIENT_ID=xxx TWITCH_CLIENT_SECRET=xxx \
 *     node tools/igdb_sync/sync.mjs --out .igdb-out
 *
 * 产物（客户端只读这些静态文件，不直连 IGDB）：
 *   latest.json         版本信息，客户端先拉它判断是否需要更新
 *   index/{0..7}.json   搜索索引，每条 [id, name, aliases, coverImageId, gameType?]
 *                       gameType 只在非本体（DLC / 重制 / 移植等）时追加
 *   meta/{0..255}.json  基础元数据，按 id % 256 分片
 *   detail/{0..63}.json 详情，按 id % 64 分片（简介、厂商、官网、标签）
 *                       默认全量生成（detail-limit 0）；传正数只取最热门的 N 款
 *   collections.json    系列归属（系列名 + gameId → collectionId），
 *                       客户端据此算「系列里还有哪些没玩过」
 *   external.json       外部商店 id → gameId（Steam appid / PSN conceptId /
 *                       Xbox ProductId），本地游戏优先按商店 id 匹配 IGDB
 *   recommend.json      热门 / 新作 / 高分 / 类型推荐
 *   dict.json           类型 / 平台字典
 *
 * 快照只包含本世代游戏：有 PS4 / PS5 / Xbox One / Xbox Series /
 * Switch / Switch 2 平台，或者有 PC 版且首发不早于 2013 年。
 * 这个条件、捆绑包 / MOD 与已下架（IGDB status 8）的排除
 * 都写在 IGDB 的 where 里，拉取前直接过滤。
 *
 * 每次运行都生成完整快照（不再有快速快照 / `-slim` 版本）。
 *
 * 设计取舍：
 * - IGDB 的列表接口一次能带出关联数据（summary、involved_companies、
 *   screenshots、websites），20 万款只需约 400 次请求，不存在 RAW G
 *   那种「详情要逐条拉、额度不够用」的问题。
 * - 详情默认全量生成（约 90MB），每款游戏都有简介 / 商店链接 / 分平台发售日；
 *   需要压缩体积时可传 --detail-limit 限制为热度最高的 N 款。
 * - 输出按 id 取模分片，单文件控制在几 MB，避免 jsDelivr 单文件体积限制。
 */

import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';

const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const IGDB_BASE = 'https://api.igdb.com/v4';

const PAGE_SIZE = 500; // IGDB 单页上限
const INDEX_SHARDS = 8;
const META_SHARDS = 256;
const DETAIL_SHARDS = 64;
// 详情默认全量（0 表示不限制）；传正数只生成热度最高的 N 款
const DEFAULT_DETAIL_LIMIT = 0;

/** 默认全量；调试时可传 `--game-limit` 限量拉取（版本号仍按完整快照生成） */
const DEFAULT_GAME_LIMIT = 0;
const REQUEST_GAP_MS = 260; // 4 req/s 限流，留一点余量
const MAX_RETRY = 4;

/** 详情简介截断长度，控制产物体积 */
const DESC_LIMIT = 1200;

const args = process.argv.slice(2);

/** 命令行参数 → 运行选项，[run] 也接受部分覆盖 */
function parseOptions(argv = args) {
  const value = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  const outDir = path.resolve(value('--out', '.igdb-out'));
  return {
    outDir,
    detailLimit: Number(value('--detail-limit', DEFAULT_DETAIL_LIMIT)),
    // 0 表示全量
    gameLimit: Number(value('--game-limit', DEFAULT_GAME_LIMIT)),
    // 已拉取的原始游戏数据，第二段从这里继续
    resumeFile: value('--resume', ''),
    // 本次拉取的数据落盘，供下一段续传
    dumpFile: value('--dump', ''),
  };
}

const options = parseOptions();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...parts) {
  console.log(`[igdb] ${parts.join(' ')}`);
}

async function fetchToken() {
  const clientId = process.env.TWITCH_CLIENT_ID;
  const clientSecret = process.env.TWITCH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('缺少 TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET 环境变量');
  }
  const url =
    `${TWITCH_TOKEN_URL}?client_id=${encodeURIComponent(clientId)}` +
    `&client_secret=${encodeURIComponent(clientSecret)}` +
    '&grant_type=client_credentials';
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) {
    throw new Error(`Twitch token 获取失败：${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  return { token: data.access_token, clientId };
}

/** 带重试的 IGDB 请求（Apicalypse 查询体） */
async function igdb({ token, clientId }, endpoint, body) {
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    const res = await fetch(`${IGDB_BASE}/${endpoint}`, {
      method: 'POST',
      headers: {
        'Client-ID': clientId,
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      body,
    });
    if (res.ok) return res.json();

    // 429 / 5xx 退避重试；401 直接失败（token 不对，重试没用）
    if (res.status === 429 || res.status >= 500) {
      const wait = 800 * 2 ** attempt;
      log(`${endpoint} ${res.status}，${wait}ms 后重试`);
      await sleep(wait);
      continue;
    }
    throw new Error(
      `${endpoint} 请求失败：${res.status} ${await res.text()}`,
    );
  }
  throw new Error(`${endpoint} 重试 ${MAX_RETRY} 次仍失败`);
}

/**
 * 拉取游戏（按 id 游标翻页）。一次请求即带出详情字段。
 *
 * [limit] 为 0 时拉全量；调试时可传 50000 只拉最新 5 万条，
 * 请求数降到 100 次。按 id 降序：新游戏优先。
 *
 * 本世代条件与是否排除捆绑包 / MOD 都放在 IGDB 的 where 里，
 * 不符合的直接不返回，减少翻页请求数。
 *
 * [resumed] 是上一段已拉取的原始游戏数据，从最后一条 id 继续往下拉，
 * 不重复请求已经拿到的部分。
 */
async function fetchGames(auth, limit = 0, resumed = []) {
  const games = [...resumed];
  let cursor = games.length ? games[games.length - 1].id : 0x7fffffff;
  // 本世代条件与 isCurrentGenGame 等价：有本世代主机平台，
  // 或有 PC 版且首发不早于 PC_MIN_YEAR。
  const currentGenPlatforms = [...CURRENT_CONSOLE_PLATFORM_IDS].join(',');
  const pcMinTimestamp = Date.UTC(PC_MIN_YEAR, 0, 1) / 1000;
  for (;;) {
    if (limit > 0 && games.length >= limit) break;
    const remaining = limit > 0 ? limit - games.length : PAGE_SIZE;
    const pageSize = Math.min(PAGE_SIZE, remaining);
    // version_parent = null：排除「某个版本的子条目」，同一款游戏只保留主条目
    const body = [
      'fields id,name,summary,alternative_names.name,cover.image_id,',
      'first_release_date,game_type,status,parent_game,dlcs,',
      // 本体侧的衍生内容反向关联（DLC / 扩展 / 捆绑 / 重制 / 复刻 /
      // 更新 / 移植 / 分支），详情页按类型分组展示
      'expansions,bundles,standalone_expansions,remakes,remasters,',
      'expanded_games,ports,forks,',
      'genres.id,genres.name,platforms.id,',
      'game_modes.id,player_perspectives.id,',
      'multiplayer_modes.*,age_ratings.*,external_games.*,',
      'artworks.image_id,',
      'language_supports.language.name,',
      'total_rating,aggregated_rating,total_rating_count,hypes,',
      'involved_companies.company.name,involved_companies.developer,',
      'involved_companies.publisher,keywords.name,themes.name,',
      'websites.url,websites.category,screenshots.image_id,',
      'collection.id,collection.name;',
      `where id < ${cursor} & cover != null & first_release_date != null `,
      '& version_parent = null ',
      // 捆绑包（3）与 MOD（5）没有详情页价值，快照直接不收录；
      // 其余衍生类型保留，供本体详情页按类型分组展示。
      '& game_type != 3 & game_type != 5 ',
      // 已下架（status 8）没有在售渠道，拉取前就排除，少翻页
      `& status != ${DELISTED_STATUS} `,
      `& (platforms = (${currentGenPlatforms}) `,
      `| (platforms = (${PC_PLATFORM_ID}) & first_release_date >= ${pcMinTimestamp}));`,
      'sort id desc;',
      `limit ${pageSize};`,
    ].join('');

    const page = await igdb(auth, 'games', body);
    if (!Array.isArray(page) || page.length === 0) break;

    games.push(...page);
    cursor = page[page.length - 1].id;
    if (games.length % 5000 < PAGE_SIZE) {
      log(`已拉取 ${games.length} 条`);
    }
    if (limit > 0 && games.length >= limit) break;
    if (page.length < pageSize) break;

    await sleep(REQUEST_GAP_MS);
  }
  return games;
}

/** 含中文（CJK）的字符串 */
const CJK_RE = /[㐀-䶿一-鿿]/;

/**
 * IGDB 的类型只有英文，且固定为 24 类，直接映射成中文。
 * 平台的名称基本是 PS5 / Xbox Series X|S 这类缩写，保留原文。
 */
const GENRE_ZH = {
  2: '点击冒险', // Point-and-click
  4: '格斗', // Fighting
  5: '射击', // Shooter
  7: '音乐', // Music
  8: '平台跳跃', // Platform
  9: '解谜', // Puzzle
  10: '竞速', // Racing
  11: '即时策略', // Real Time Strategy
  12: '角色扮演', // Role-playing (RPG)
  13: '模拟', // Simulator
  14: '体育', // Sport
  15: '策略', // Strategy
  16: '回合制策略', // Turn-based strategy
  24: '战术', // Tactical
  25: '砍杀/清版', // Hack and slash/Beat 'em up
  26: '问答', // Quiz/Trivia
  30: '弹球', // Pinball
  31: '冒险', // Adventure
  32: '独立', // Indie
  33: '街机', // Arcade
  34: '视觉小说', // Visual Novel
  35: '卡牌/桌游', // Card & Board Game
  36: 'MOBA', // MOBA
};

/** 从别名里挑一个中文名，没有返回 null；有简体地区名时由调用方优先传入 */
function pickZhName(aliases) {
  return aliases.find((name) => CJK_RE.test(name)) ?? null;
}

/** 去重后的非空字符串列表 */
function uniqueStrings(values, limit) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * IGDB 游戏类型（game_type）：0 = 本体，1-14 是 DLC / 扩展 / 重制等衍生条目。
 * 快照不过滤，客户端自己决定是否展示标签或剔除。
 */
const GAME_TYPE_ZH = {
  0: '本体',
  1: 'DLC',
  2: '扩展包',
  3: '捆绑包',
  4: '独立扩展',
  5: 'MOD',
  6: '章节',
  7: '季票',
  8: '重制版',
  9: '复刻版',
  10: '扩展版',
  11: '移植版',
  12: '分支作品',
  13: '合集',
  14: '更新',
};

/**
 * 四种关联枚举的中文名。客户端展示用，写入 dict.json。
 */
const GAME_MODE_ZH = {
  1: '单人',
  2: '多人',
  3: '合作',
  4: '分屏',
  5: 'MMO',
};

const PERSPECTIVE_ZH = {
  1: '第一人称',
  2: '第三人称',
  3: '俯视 / 等距',
  4: '横版',
  5: '文字',
  6: '听觉',
  7: 'VR',
};

/**
 * IGDB 的 age_ratings 返回的是全局 `rating_category` 枚举（不是按机构从 1 开始），
 * 每个值已经对应具体机构的具体等级，直接映射成展示文本。
 */
const RATING_CATEGORY_ZH = {
  1: 'ESRB EC',
  2: 'ESRB E',
  3: 'ESRB E10+',
  4: 'ESRB T',
  5: 'ESRB M',
  6: 'ESRB AO',
  7: 'ESRB RP',
  8: 'PEGI 3+',
  9: 'PEGI 7+',
  10: 'PEGI 12+',
  11: 'PEGI 16+',
  12: 'PEGI 18+',
  13: 'CERO A',
  14: 'CERO B',
  15: 'CERO C',
  16: 'CERO D',
  17: 'CERO Z',
  18: 'USK 0',
  19: 'USK 6',
  20: 'USK 12',
  21: 'USK 16',
  22: 'USK 18',
  23: 'GRAC 全年龄',
  24: 'GRAC 12+',
  25: 'GRAC 15+',
  26: 'GRAC 18+',
  27: 'GRAC 限制级',
  28: 'CLASS_IND L',
  29: 'CLASS_IND 10+',
  30: 'CLASS_IND 12+',
  31: 'CLASS_IND 14+',
  32: 'CLASS_IND 16+',
  33: 'CLASS_IND 18+',
  34: 'ACB G',
  35: 'ACB PG',
  36: 'ACB M',
  37: 'ACB MA15+',
  38: 'ACB R18+',
  39: 'ACB RC',
};

/** 语言支持里 name 含 Chinese 即视为有中文 */
function hasChineseSupport(game) {
  return (game.language_supports ?? []).some((item) =>
    /chinese/i.test(item?.language?.name ?? ''),
  );
}

/** 索引条目：[id, name, aliases, coverImageId, gameType?]，gameType 只有非本体才写在末尾 */
function buildIndexEntry(game) {
  const aliases = uniqueStrings(
    (game.alternative_names ?? []).map((item) => item?.name),
    6,
  ).filter((name) => name !== game.name);
  const entry = [game.id, game.name, aliases, game.cover?.image_id ?? null];
  const type = game.game_type;
  if (typeof type === 'number' && type > 0) entry.push(type);
  return entry;
}

function buildMetaEntry(game) {
  const meta = { r: game.first_release_date };
  const rating = game.total_rating ?? game.aggregated_rating;
  if (typeof rating === 'number') meta.s = Math.round(rating * 10) / 10;
  // 评分人数：客户端按类型浏览时用它排序（热度近似值）
  if (typeof game.total_rating_count === 'number' && game.total_rating_count > 0) {
    meta.c = game.total_rating_count;
  }
  if (game.genres?.length) meta.g = game.genres.map((item) => item.id);
  if (game.platforms?.length) {
    meta.p = game.platforms
      .map((item) => item.id)
      .filter((id) => !EXCLUDED_PLATFORM_IDS.has(id));
  }
  const developers = uniqueStrings(
    (game.involved_companies ?? [])
      .filter((item) => item?.developer)
      .map((item) => item?.company?.name),
    4,
  );
  if (developers.length) meta.d = developers;
  if (game.collection?.id) meta.col = game.collection.id;

  // 发行状态：0 已发售、2 Alpha、3 Beta、4 抢先体验、5 停运、6 取消、7 传闻、8 下架
  // （IGDB status 枚举：released=0、alpha=2、beta=3、early_access=4、
  //  offline=5、cancelled=6、rumored=7、delisted=8；1 未使用）
  if (typeof game.status === 'number' && game.status > 0) {
    meta.st = game.status;
  }
  // DLC 反向关联的 id 数组，截断控制体积
  if (typeof game.parent_game === 'number') meta.par = game.parent_game;
  if (game.dlcs?.length) meta.dlc = game.dlcs.slice(0, 10);

  // 本体侧全部衍生条目的反向关联 id。客户端按每个条目自己的
  // gameType 分组（DLC / 扩展包 / 捆绑包 / 重制版 / 复刻版 / 更新……），
  // 不再需要扫全部分片建反向索引。
  const related = [
    ...new Set(
      [
        ...(game.dlcs ?? []),
        ...(game.expansions ?? []),
        ...(game.bundles ?? []),
        ...(game.standalone_expansions ?? []),
        ...(game.remakes ?? []),
        ...(game.remasters ?? []),
        ...(game.expanded_games ?? []),
        ...(game.ports ?? []),
        ...(game.forks ?? []),
      ].filter((id) => typeof id === 'number' && id !== game.id),
    ),
  ];
  if (related.length) meta.rel = related.slice(0, 60);
  // 只要判断有无中文，存 1 即可
  if (hasChineseSupport(game)) meta.zh = 1;
  return meta;
}

// 详情里的外部商店：只保留 Steam / GOG / Epic / PlayStation / Xbox / Nintendo。
// 提到模块级，避免每款游戏重复创建 Set / 数组 / 闭包。
const DETAIL_STORE_SOURCES = new Set([
  1, // Steam
  5, // GOG
  11, // Microsoft Store
  26, // Epic Games Store
  31, // Xbox 360 Marketplace
  36, // PlayStation Store
  54, // Xbox / Microsoft Store
]);
const DETAIL_STORE_HOSTS = [
  'store.steampowered.com',
  'gog.com',
  'store.epicgames.com',
  'store.playstation.com',
  'microsoft.com',
  'xbox.com',
  'nintendo.com',
  'nintendo.co.jp',
];
function isStoreLink(source, url) {
  if (DETAIL_STORE_SOURCES.has(source)) return true;
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return DETAIL_STORE_HOSTS.some(
      (item) => host === item || host.endsWith(`.${item}`),
    );
  } catch {
    return false;
  }
}

/** 详情：简介、开发 / 发行、官网、标签、截图 */
function buildDetailEntry(game) {
  const detail = {};
  if (game.summary) {
    detail.desc = game.summary.trim().slice(0, DESC_LIMIT);
  }

  const companies = game.involved_companies ?? [];
  const developers = uniqueStrings(
    companies.filter((item) => item?.developer).map((item) => item?.company?.name),
    4,
  );
  if (developers.length) detail.dev = developers;
  const publishers = uniqueStrings(
    companies.filter((item) => item?.publisher).map((item) => item?.company?.name),
    4,
  );
  if (publishers.length) detail.pub = publishers;

  // category 1 = 官方网站
  const site = (game.websites ?? []).find((item) => item?.category === 1)?.url;
  if (site) detail.web = site;

  const rating = game.total_rating ?? game.aggregated_rating;
  if (typeof rating === 'number' && rating > 0) detail.mc = Math.round(rating);

  const tags = uniqueStrings(
    [
      ...(game.keywords ?? []).map((item) => item?.name),
      ...(game.themes ?? []).map((item) => item?.name),
    ],
    8,
  );
  if (tags.length) detail.tag = tags;

  const shot = (game.screenshots ?? [])[0]?.image_id;
  if (shot) detail.bg = shot;

  const modes = (game.game_modes ?? [])
    .map((item) => item?.id)
    .filter((id) => Number.isInteger(id));
  if (modes.length) detail.gm = modes;

  const perspectives = (game.player_perspectives ?? [])
    .map((item) => item?.id)
    .filter((id) => Number.isInteger(id));
  if (perspectives.length) detail.pp = perspectives;

  const ages = [];
  for (const item of game.age_ratings ?? []) {
    const label = RATING_CATEGORY_ZH[item?.rating_category];
    if (label) ages.push(label);
  }
  if (ages.length) detail.age = uniqueStrings(ages, 4);

  const artworks = uniqueStrings(
    (game.artworks ?? []).map((item) => item?.image_id),
    3,
  );
  if (artworks.length) detail.art = artworks;

  // multiplayer_modes 通常只有一条，只留有用的布尔 / 人数
  const mp = (game.multiplayer_modes ?? [])[0];
  if (mp) {
    const flags = {};
    for (const key of [
      'onlinecoop',
      'onlinecoopmax',
      'onlinemax',
      'offlinecoop',
      'offlinecoopmax',
      'offlinemax',
      'lancoop',
      'splitscreen',
    ]) {
      const value = mp[key];
      if (typeof value === 'boolean' && value) flags[key] = true;
      else if (typeof value === 'number' && value > 0) flags[key] = value;
    }
    if (Object.keys(flags).length) detail.mp = flags;
  }

  // 外部商店：只保留 Steam / GOG / Epic / PlayStation / Xbox / Nintendo。
  // 来源字段是 external_game_source，uid 有时是数字（Steam appid）；
  // 11 / 31 / 54 都是微软（Microsoft Store / Xbox 360 Marketplace / Xbox）。
  // Nintendo eShop 目前没有固定编号出现在快照里，按域名兜底。
  const externals = [];
  for (const item of game.external_games ?? []) {
    const source = item?.external_game_source;
    if (typeof source !== 'number') continue;
    if (item.uid == null) continue;
    if (!isStoreLink(source, item.url)) continue;
    externals.push([source, String(item.uid), item.url ?? null]);
    if (externals.length >= 6) break;
  }
  if (externals.length) detail.ext = externals;

  return detail;
}

/**
 * 推荐分类：热门 / 新作 / 高分 / 类型
 * simpNames：gameId → China 地区（region 6）简体中文名，优先于别名里的中文名
 */
function buildRecommend(games, simpNames = new Map()) {
  const now = Math.floor(Date.now() / 1000);

  /**
   * 卡片字段：[id, name, coverImageId, year, rating, 中文名,
   *           gameType, mc, releaseTs, hypes, genreIds, platformIds]
   *
   * gameType / mc / releaseTs 固定占位，客户端按索引读取；
   * mc 目前统一输出 0（rating 暂无可靠的 Metacritic 来源标记），
   * releaseTs 是 first_release_date（秒），备受期待 / 新作发售用它展示具体日期；
   * hypes 是 IGDB 期待数（备受期待按期待值排序），
   * genreIds / platformIds 供「查看全部」列表展示类别与平台。
   */
  const item = (game) => {
    const meta = buildMetaEntry(game);
    const year = meta.r ? new Date(meta.r * 1000).getUTCFullYear() : null;
    const zhName =
      simpNames.get(game.id) ??
      pickZhName(
        uniqueStrings(
          (game.alternative_names ?? []).map((alias) => alias?.name),
          6,
        ),
      );
    const genreIds = [];
    for (const genre of game.genres ?? []) {
      if (typeof genre?.id === 'number' && !genreIds.includes(genre.id)) {
        genreIds.push(genre.id);
      }
    }
    const platformIds = platformIdsOf(game).filter(
      (id) => !EXCLUDED_PLATFORM_IDS.has(id),
    );
    return [
      game.id,
      game.name,
      game.cover?.image_id ?? null,
      year,
      meta.s ?? null,
      zhName,
      typeof game.game_type === 'number' ? game.game_type : 0,
      0,
      typeof meta.r === 'number' ? meta.r : null,
      typeof game.hypes === 'number' ? game.hypes : 0,
      genreIds,
      platformIds,
    ];
  };

  const byPopularity = [...games].sort(
    (a, b) =>
      ((b.total_rating_count ?? 0) + (b.hypes ?? 0)) -
      ((a.total_rating_count ?? 0) + (a.hypes ?? 0)),
  );

  const sections = [
    {
      key: 'hot',
      title: '热门推荐',
      subtitle: '玩家最近都在玩',
      items: byPopularity.slice(0, 100).map(item),
    },
  ];

  const released = games
    .filter((game) => {
      const ts = game.first_release_date;
      return typeof ts === 'number' && ts <= now;
    })
    .sort((a, b) => b.first_release_date - a.first_release_date)
    .slice(0, 100);
  if (released.length) {
    sections.push({
      key: 'new',
      title: '新作发售',
      subtitle: `最近上市 · ${releaseLabel(released[0].first_release_date)}`,
      items: released.map(item),
    });
  }

  // 备受期待：尚未发售、热度最高的 100 款，展示时按发售日期由近到远排
  const upcoming = games
    .filter((game) => {
      const ts = game.first_release_date;
      return typeof ts === 'number' && ts > now;
    })
    .sort((a, b) => hotScore(b) - hotScore(a))
    .slice(0, 100)
    .sort((a, b) => a.first_release_date - b.first_release_date);
  if (upcoming.length) {
    sections.push({
      key: 'upcoming',
      title: '备受期待',
      subtitle: `最近 ${releaseLabel(upcoming[0].first_release_date)} 发售`,
      items: upcoming.map(item),
    });
  }

  const scored = games
    .filter(
      (game) =>
        (game.total_rating ?? 0) >= 80 &&
        (game.total_rating_count ?? 0) >= 50,
    )
    .sort((a, b) => b.total_rating - a.total_rating)
    .slice(0, 100);
  if (scored.length) {
    sections.push({
      key: 'top',
      title: '高分佳作',
      subtitle: '口碑之选',
      items: scored.map(item),
    });
  }

  // 类型：快照里出现过的全部类型，按作品数从多到少，各自只预取热度最高的
  // 3 款（发现游戏分类卡片背景的兜底数据）。类型浏览页直接走全量类型索引
  // `genre/{id}.json` 分页加载，首页展示哪些类型由客户端自定义。
  const genreCounts = new Map();
  const genreNames = new Map();
  for (const game of games) {
    for (const genre of game.genres ?? []) {
      if (typeof genre?.id !== 'number') continue;
      genreCounts.set(genre.id, (genreCounts.get(genre.id) ?? 0) + 1);
      if (genre.name) genreNames.set(genre.id, genre.name);
    }
  }
  const topGenres = [...genreCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map((entry) => entry[0]);
  for (const genreId of topGenres) {
    const picks = byPopularity
      .filter((game) =>
        (game.genres ?? []).some((genre) => genre?.id === genreId),
      )
      .slice(0, 3);
    if (picks.length === 0) continue;
    sections.push({
      key: `genre-${genreId}`,
      title: GENRE_ZH[genreId] ?? genreNames.get(genreId) ?? `类型 ${genreId}`,
      subtitle: '按类型挑选',
      items: picks.map(item),
    });
  }

  return { sections };
}

/**
 * 拉全部系列。games 接口上的 collection 字段不可靠（经常只给 id / 不展开），
 * 系列名和成员以 /collections 为准，20 多页、几十次请求。
 */
async function fetchCollections(auth) {
  const collections = [];
  let cursor = 0;
  for (;;) {
    const body = [
      'fields id,name,games;',
      `where id > ${cursor};`,
      'sort id asc;',
      `limit ${PAGE_SIZE};`,
    ].join('');
    const page = await igdb(auth, 'collections', body);
    if (!Array.isArray(page) || page.length === 0) break;
    collections.push(...page);
    cursor = page[page.length - 1].id;
    if (page.length < PAGE_SIZE) break;
    await sleep(REQUEST_GAP_MS);
  }
  return collections;
}

/**
 * 本世代主机平台 id（IGDB 固定值）：PS4 / PS5 / Xbox One /
 * Xbox Series / Switch / Switch 2。数据快照只保留本世代游戏。
 */
const CURRENT_CONSOLE_PLATFORM_IDS = new Set([
  48, // PlayStation 4
  167, // PlayStation 5
  49, // Xbox One
  169, // Xbox Series X|S
  130, // Nintendo Switch
  508, // Nintendo Switch 2
]);

/** PC（Microsoft Windows）平台 id，按「Steam 在架」的近似口径 */
const PC_PLATFORM_ID = 6;

/** PC 游戏保留的最低首发年份（与 PS4 / Xbox One 世代对齐） */
const PC_MIN_YEAR = 2013;

/** IGDB status 8 = 已下架（delisted），不进快照 */
const DELISTED_STATUS = 8;

/**
 * 已停运 / 重复的平台：Google Stadia（170）与重复条目（203）。
 * 元数据平台列表、分平台发售日、平台字典里都不输出。
 */
const EXCLUDED_PLATFORM_IDS = new Set([170, 203]);

/** 游戏平台 id 列表（兼容 platforms 里是对象或数字） */
function platformIdsOf(game) {
  return (game.platforms ?? [])
    .map((item) => (typeof item === 'object' ? item?.id : item))
    .filter((id) => Number.isInteger(id));
}

/**
 * 是否本世代游戏：有本世代主机平台，或者有 PC 版且首发不早于 2013 年。
 * fetchGames 的 where 已经做了同样的过滤，这里只作兜底，
 * 防止 IGDB 查询语义差异导致脏数据进快照。
 * 只上旧主机 / 旧掌机、以及 2013 年前的纯 PC 老作都不进快照，
 * 客户端系列补完就不再需要按平台单独剔除。
 */
function isCurrentGenGame(game) {
  const platforms = platformIdsOf(game);
  if (platforms.some((id) => CURRENT_CONSOLE_PLATFORM_IDS.has(id))) {
    return true;
  }
  if (!platforms.includes(PC_PLATFORM_ID)) return false;
  const timestamp = game.first_release_date;
  if (typeof timestamp !== 'number' || timestamp <= 0) return false;
  return new Date(timestamp * 1000).getUTCFullYear() >= PC_MIN_YEAR;
}

/**
 * 批量拉详情池引用的独立端点数据：
 * - release_dates：分平台首发日期，每款游戏只留每个平台最早一条
 * - game_localizations：中文名（只查 regions 里 identifier 为 zh-CN / zh-TW 的地区）
 *
 * 两个端点都按 `game` 批量查询，200 款一批、id 游标翻页。
 * 返回 { extras: Map<gameId, {rd?, loc?}>, simpNames: Map<gameId, string> }，
 * extras 由 writeDataset 合并进 detail 分片；simpNames 是 zh-CN 地区的简体
 * 中文名，供推荐卡片优先选用，避免取到繁体别名。
 *
 * 注意：game_localizations.region 是指向 /v4/regions 的引用（identifier 为
 * zh-CN / zh-TW 等），不是 release_dates 的 6 / 7 数字枚举，必须按 region id 查。
 */
async function fetchGameExtras(auth, gameIds) {
  const result = new Map();
  const simpNames = new Map();
  if (gameIds.length === 0) return { extras: result, simpNames };

  const entryOf = (gameId) => {
    let entry = result.get(gameId);
    if (!entry) result.set(gameId, (entry = {}));
    return entry;
  };

  const CHUNK = 200;
  const collect = async (endpoint, fields, onRow, extraWhere = '') => {
    for (let i = 0; i < gameIds.length; i += CHUNK) {
      const ids = gameIds.slice(i, i + CHUNK).join(',');
      let cursor = 0;
      for (;;) {
        const body = [
          `fields ${fields};`,
          `where game = (${ids}) & id > ${cursor}${extraWhere};`,
          'sort id asc;',
          `limit ${PAGE_SIZE};`,
        ].join('');
        const page = await igdb(auth, endpoint, body);
        if (!Array.isArray(page) || page.length === 0) break;
        for (const row of page) onRow(row);
        cursor = page[page.length - 1].id;
        if (page.length < PAGE_SIZE) break;
        await sleep(REQUEST_GAP_MS);
      }
      if (i % (CHUNK * 20) === 0) {
        log(
          `${endpoint} 已处理 ${Math.min(i + CHUNK, gameIds.length)}/${gameIds.length} 款`,
        );
      }
      await sleep(REQUEST_GAP_MS);
    }
  };

  // 分平台首发日期：gameId → (platformId → 最早时间戳)
  const dates = new Map();
  await collect('release_dates', 'game,platform,date,region', (row) => {
    if (
      !Number.isInteger(row?.game) ||
      !Number.isInteger(row?.platform) ||
      !Number.isInteger(row?.date)
    ) {
      return;
    }
    // 已停运 / 重复平台（Stadia 等）不进分平台发售日
    if (EXCLUDED_PLATFORM_IDS.has(row.platform)) return;
    let perGame = dates.get(row.game);
    if (!perGame) dates.set(row.game, (perGame = new Map()));
    const current = perGame.get(row.platform);
    if (current == null || row.date < current) {
      perGame.set(row.platform, row.date);
    }
  });

  // 中文名：先查 regions 拿 zh-CN / zh-TW 的 region id，不收日文等其他地区；
  // 每款最多 3 个
  const names = new Map();
  let zhCnRegionId = null;
  const zhRegionIds = [];
  try {
    const regions = await igdb(
      auth,
      'regions',
      'fields id,identifier,name,category; limit 500;',
    );
    log(
      `regions 列表：${(regions ?? [])
        .map((region) => `${region?.id}:${region?.identifier}`)
        .join(', ')}`,
    );
    for (const region of regions ?? []) {
      const identifier = typeof region?.identifier === 'string'
        ? region.identifier
        : '';
      if (!/^zh[-_]/i.test(identifier)) continue;
      zhRegionIds.push(region.id);
      if (/[-_](cn|hans)$/i.test(identifier)) zhCnRegionId = region.id;
    }
  } catch (error) {
    log(`查询 regions 失败，跳过 game_localizations：${error?.message ?? error}`);
  }
  if (zhRegionIds.length > 0) {
    await collect('game_localizations', 'game,region,name', (row) => {
      if (!Number.isInteger(row?.game)) return;
      const name = row?.name;
      if (typeof name !== 'string' || !CJK_RE.test(name)) return;
      if (row.region === zhCnRegionId && !simpNames.has(row.game)) {
        simpNames.set(row.game, name);
      }
      let perGame = names.get(row.game);
      if (!perGame) names.set(row.game, (perGame = []));
      // 每款最多保留 3 个不同中文名，收集阶段就截断，全量 16 万款时省内存
      if (perGame.length < 3 && !perGame.includes(name)) perGame.push(name);
    }, ` & region = (${zhRegionIds.join(',')})`);
  } else {
    log('未找到 zh-CN / zh-TW 地区，跳过 game_localizations');
  }
  log(`game_localizations 命中 ${names.size} 款游戏`);

  for (const [gameId, perGame] of dates) {
    entryOf(gameId).rd = [...perGame.entries()]
      .sort((a, b) => a[0] - b[0])
      .slice(0, 12);
  }
  for (const [gameId, perGame] of names) {
    entryOf(gameId).loc = perGame;
  }

  return { extras: result, simpNames };
}

/** 系列归属：collectionId → 名称、gameId → collectionId */
function buildCollections(games, collections) {
  const names = {};
  const gamesToCollection = {};
  const gameIds = new Set(games.map((game) => game.id));

  for (const collection of collections) {
    if (typeof collection?.id !== 'number') continue;
    if (collection.name) names[collection.id] = collection.name;
    for (const gameId of collection.games ?? []) {
      // 只保留快照里存在的游戏，客户端索引里查不到的直接丢弃
      if (gameIds.has(gameId)) gamesToCollection[gameId] = collection.id;
    }
  }

  // games 上如果带了 collection（对象或数字）就补一下，兼容不同响应格式
  for (const game of games) {
    const collection = game.collection;
    const id =
      typeof collection === 'object' ? collection?.id : collection;
    if (typeof id === 'number' && !(game.id in gamesToCollection)) {
      gamesToCollection[game.id] = id;
    }
  }

  return { names, games: gamesToCollection };
}

/**
 * 外部商店 id 索引：只收录能与本地平台 id 直接对应的来源。
 * 1 Steam（appid）、36 PlayStation Store（conceptId）、
 * 11 / 31 / 54 微软（Microsoft Store / Xbox 360 / Xbox ProductId）。
 */
const EXTERNAL_ID_SOURCES = new Set([1, 11, 31, 36, 54]);

/** 生成 external.json：source → uid → gameId（同一 uid 多条时存数组） */
function buildExternalIndex(games, version) {
  const sources = {};
  for (const game of games) {
    if (typeof game?.id !== 'number') continue;
    for (const item of game.external_games ?? []) {
      const source = item?.external_game_source;
      if (typeof source !== 'number' || !EXTERNAL_ID_SOURCES.has(source)) {
        continue;
      }
      if (item.uid == null) continue;
      const raw = String(item.uid).trim();
      if (!raw) continue;
      // 微软商店 uid 大小写不固定，统一大写；Steam / PSN 保持原样
      const uid = source === 1 || source === 36 ? raw : raw.toUpperCase();
      const bucket = (sources[String(source)] ||= {});
      const existing = bucket[uid];
      if (existing === undefined) {
        bucket[uid] = game.id;
      } else if (Array.isArray(existing)) {
        if (!existing.includes(game.id)) existing.push(game.id);
      } else if (existing !== game.id) {
        // 原版 / 重制 / 复刻共用商店页时保留全部条目，客户端择优
        bucket[uid] = [existing, game.id];
      }
    }
  }
  return { v: version, s: sources };
}

/**
 * 厂商索引：{ v, m: { 厂商名小写: [游戏 id...] } }。
 * 字段口径与 meta.d（开发商）/ detail.pub（发行商）一致：各取前 4 个。
 * 客户端厂商页直接下载这份索引，不再扫描全量 meta / detail 分片。
 */
function buildCompanyIndex(games, version, field) {
  const map = {};
  for (const game of games) {
    if (typeof game?.id !== 'number') continue;
    const companies = game.involved_companies ?? [];
    const names = uniqueStrings(
      companies
        .filter((item) => item?.[field])
        .map((item) => item?.company?.name),
      4,
    );
    for (const name of names) {
      const key = name.toLowerCase();
      (map[key] ||= []).push(game.id);
    }
  }
  return { v: version, m: map };
}

const hotScore = (game) =>
  (game.total_rating_count ?? 0) + (game.hypes ?? 0);

/** 发售日期文案：2026 年 3 月 5 日（UTC，与 year 的取法一致） */
function releaseLabel(ts) {
  const date = new Date(ts * 1000);
  return `${date.getUTCFullYear()} 年 ${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日`;
}

/**
 * 本体 / 重制 / 复刻 / 扩展版 / 移植版，与客户端 isCoreGame 保持一致。
 * DLC（1）与扩展包（2）仍不进入类型索引。
 */
const CORE_GAME_TYPES = new Set([0, 8, 9, 10, 11]);

/**
 * 类型索引里的筛选标记位，必须与客户端 `IgdbGenreFlag` 保持一致。
 * 客户端据此在类型页即时过滤，并直接用完整索引算出精确数量。
 */
const GENRE_FLAG = {
  unreleased: 1,
  vr: 2,
  online: 4,
  multiplayer: 8,
};

/** VR 头显平台（与客户端 series_filter_flags 的判定一致） */
const VR_PLATFORM_IDS = new Set([
  162,
  163,
  165,
  384,
  385,
  386,
  387,
  388,
  390,
  471,
  472,
]);

/** 未发售：alpha / beta / 取消状态，或发行日期在未来（客户端 isUnreleased） */
const UNRELEASED_STATUSES = new Set([1, 2, 6]);

/** 多人：game_mode 2 多人 / 3 合作 / 5 MMO */
const MULTIPLAYER_GAME_MODES = new Set([2, 3, 5]);

/** 单个游戏的类型筛目标记 */
function genreFlagsOf(game) {
  let flags = 0;

  const status = game.status;
  const release = game.first_release_date;
  if (
    (typeof status === 'number' && UNRELEASED_STATUSES.has(status)) ||
    (typeof release === 'number' && release * 1000 > Date.now())
  ) {
    flags |= GENRE_FLAG.unreleased;
  }

  const platforms = (game.platforms ?? [])
    .map((item) => item?.id)
    .filter((id) => typeof id === 'number');
  const perspectives = (game.player_perspectives ?? [])
    .map((item) => item?.id)
    .filter((id) => typeof id === 'number');
  if (
    platforms.some((id) => VR_PLATFORM_IDS.has(id)) ||
    perspectives.includes(7)
  ) {
    flags |= GENRE_FLAG.vr;
  }

  const modes = (game.game_modes ?? [])
    .map((item) => item?.id)
    .filter((id) => typeof id === 'number');
  if (modes.some((id) => MULTIPLAYER_GAME_MODES.has(id))) {
    flags |= GENRE_FLAG.multiplayer;
  }

  // 在线多人：只判断纯多人游戏（没有单人模式），带单人模式的游戏不算
  const mp = (game.multiplayer_modes ?? [])[0];
  if (
    !modes.includes(1) &&
    (mp?.onlinecoop === true ||
      (typeof mp?.onlinemax === 'number' && mp.onlinemax > 1) ||
      modes.includes(5))
  ) {
    flags |= GENRE_FLAG.online;
  }

  return flags;
}

/**
 * 类型索引：{ 类型 id: { ids, flags } }，按热度从高到低。
 *
 * 客户端类型页直接按页取 id，不再扫描 256 个 meta 分片；
 * 热度算法与客户端原有逻辑一致（评分人数 × 1000 + 评分）。
 * flags 与 ids 等长，是预先算好的筛选标记，客户端据此即时过滤并精确计数。
 */
function buildGenreIndex(games) {
  const pairs = new Map();
  for (const game of games) {
    const type = typeof game.game_type === 'number' ? game.game_type : 0;
    if (!CORE_GAME_TYPES.has(type)) continue;
    if (!Array.isArray(game.genres)) continue;
    const count = game.total_rating_count ?? 0;
    const rating = game.total_rating ?? game.aggregated_rating ?? 0;
    const hot = count * 1000 + Math.round(rating);
    const flags = genreFlagsOf(game);
    for (const genre of game.genres) {
      const id = genre?.id;
      if (typeof id !== 'number') continue;
      let list = pairs.get(id);
      if (!list) pairs.set(id, (list = []));
      list.push([game.id, hot, flags]);
    }
  }
  const index = new Map();
  for (const [genreId, list] of pairs) {
    list.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    index.set(genreId, {
      ids: list.map((pair) => pair[0]),
      flags: list.map((pair) => pair[2]),
    });
  }
  return index;
}

/**
 * 类型索引文件：{ v, ids, f }，客户端按版本校验，防止 CDN 串车。
 * `f` 与 `ids` 按下标一一对应，是 [GENRE_FLAG] 的位掩码。
 */
function genreFileContent(version, ids, flags) {
  return JSON.stringify({ v: version, ids, f: flags });
}

/** 把一份游戏列表写成一套完整快照 */
async function writeDataset(
  dir,
  games,
  dict,
  collections,
  detailLimit,
  version,
  auth,
) {
  // 只保留本世代游戏（本世代主机，或 2013 年起的 PC 游戏）。
  // 索引 / 元数据 / 详情 / 系列 / 推荐都基于过滤后的集合，
  // 客户端不再需要按平台或世代做额外剔除。
  const totalGames = games.length;
  games = games.filter(isCurrentGenGame);
  const currentGenCount = games.length;
  // IGDB status 8 = 已下架（delisted），没有在售渠道，直接不进快照。
  // 其余状态（未发售 / 抢先体验 / 停运 / 取消 / 传闻）保留，客户端按 st 打标签。
  games = games.filter((game) => game.status !== DELISTED_STATUS);
  log(
    `[${path.basename(dir)}] 本世代过滤：${totalGames} → ${currentGenCount} 款，` +
      `下架过滤：${currentGenCount} → ${games.length} 款`,
  );

  const indexShards = Array.from({ length: INDEX_SHARDS }, () => []);
  const metaShards = Array.from({ length: META_SHARDS }, () => ({}));

  for (const game of games) {
    indexShards[game.id % INDEX_SHARDS].push(buildIndexEntry(game));
    const meta = buildMetaEntry(game);
    // 带类型的条目一律保留：客户端按类型浏览依赖 meta 里的 g 字段
    if (meta.r || meta.s || meta.d?.length || meta.g?.length) {
      metaShards[game.id % META_SHARDS][String(game.id)] = meta;
    }
  }

  // IGDB 没有「更新 / 章节」等类型的反向关联字段，这类衍生条目只在
  // 自身 meta 里带 par。这里按 par 反向补进本体的 rel，
  // 让更新类内容也能挂到本体详情页分组展示。
  for (const game of games) {
    const type = game.game_type;
    if (!(typeof type === 'number' && type > 0)) continue;
    const parentId = game.parent_game;
    if (typeof parentId !== 'number' || parentId === game.id) continue;
    const parent = metaShards[parentId % META_SHARDS][String(parentId)];
    if (!parent) continue;
    const rel = new Set(parent.rel ?? []);
    if (!rel.has(game.id) && rel.size < 60) {
      rel.add(game.id);
      parent.rel = [...rel];
    }
  }

  // 详情默认全量生成；传正数 detailLimit 时只取热度最高的 N 款
  const detailShards = Array.from({ length: DETAIL_SHARDS }, () => ({}));
  const detailTargets =
    detailLimit > 0 && detailLimit < games.length
      ? [...games].sort((a, b) => hotScore(b) - hotScore(a)).slice(0, detailLimit)
      : games;

  // 分平台发售日与本地化中文名要单独请求，只对详情池拉
  log(`拉取详情池的 release_dates / game_localizations（${detailTargets.length} 款）`);
  const { extras, simpNames } = await fetchGameExtras(
    auth,
    detailTargets.map((game) => game.id),
  );

  for (const game of detailTargets) {
    const detail = buildDetailEntry(game);
    const extra = extras.get(game.id);
    if (extra) Object.assign(detail, extra);
    if (Object.keys(detail).length > 0) {
      detailShards[game.id % DETAIL_SHARDS][String(game.id)] = detail;
    }
  }

  // 系列归属条目数写进 latest，供客户端校验 collections.json 是否完整
  let collectionsGames = null;

  await rm(dir, { recursive: true, force: true });
  await mkdir(path.join(dir, 'index'), { recursive: true });
  await mkdir(path.join(dir, 'meta'), { recursive: true });
  await mkdir(path.join(dir, 'detail'), { recursive: true });
  await mkdir(path.join(dir, 'genre'), { recursive: true });

  log(`[${path.basename(dir)}] 写索引 / 元数据 / 详情分片`);
  for (let i = 0; i < INDEX_SHARDS; i++) {
    await writeFile(
      path.join(dir, 'index', `${i}.json`),
      JSON.stringify(indexShards[i]),
    );
  }
  for (let i = 0; i < META_SHARDS; i++) {
    await writeFile(
      path.join(dir, 'meta', `${i}.json`),
      JSON.stringify(metaShards[i]),
    );
  }
  for (let i = 0; i < DETAIL_SHARDS; i++) {
    await writeFile(
      path.join(dir, 'detail', `${i}.json`),
      JSON.stringify(detailShards[i]),
    );
  }

  // 详情池 id 列表：客户端「随机掉落」直接从详情池抽取，避免在索引里
  // 抽到没有详情的条目。全量详情时所有条目都有详情，不再写这份列表
  //（客户端缺文件会退回全索引随机，省掉一次 1MB+ 下载）
  if (detailTargets.length < games.length) {
    await writeFile(
      path.join(dir, 'detail_ids.json'),
      JSON.stringify({
        v: version,
        ids: detailTargets.map((game) => game.id),
      }),
    );
  }

  await writeFile(path.join(dir, 'dict.json'), JSON.stringify(dict));

  // 外部商店 id 索引：本地游戏优先按 Steam appid / PSN conceptId /
  // Xbox ProductId 精确匹配 IGDB，名称匹配只作兜底
  await writeFile(
    path.join(dir, 'external.json'),
    JSON.stringify(buildExternalIndex(games, version)),
  );

  // 厂商索引：开发商 / 发行商分开，客户端按需下载并落盘缓存
  await writeFile(
    path.join(dir, 'companies_dev.json'),
    JSON.stringify(buildCompanyIndex(games, version, 'developer')),
  );
  await writeFile(
    path.join(dir, 'companies_pub.json'),
    JSON.stringify(buildCompanyIndex(games, version, 'publisher')),
  );

  const collectionsJson = buildCollections(games, collections);
  await writeFile(
    path.join(dir, 'collections.json'),
    JSON.stringify(collectionsJson),
  );
  collectionsGames = Object.keys(collectionsJson.games).length;

  // 类型索引：每个类型一个文件，客户端类型页按页取 id
  const genreIndex = buildGenreIndex(games);
  let genreCount = 0;
  for (const [genreId, entry] of genreIndex) {
    await writeFile(
      path.join(dir, 'genre', `${genreId}.json`),
      genreFileContent(version, entry.ids, entry.flags),
    );
  }
  genreCount = genreIndex.size;

  await writeFile(
    path.join(dir, 'recommend.json'),
    JSON.stringify(buildRecommend(games, simpNames)),
  );

  const latest = {
    v: version,
    source: 'igdb',
    count: games.length,
    indexShards: INDEX_SHARDS,
    metaShards: META_SHARDS,
    detailShards: DETAIL_SHARDS,
    collections: true,
    // 外部商店 id 索引文件是否存在（旧快照没有该文件）
    external: true,
    // 系列归属条目数：客户端用来校验 collections.json 是否完整，
    // 避免 CDN 单文件缓存串车时把旧子集 / 快速快照落盘
    ...(typeof collectionsGames === 'number' ? { collectionsGames } : {}),
    // 类型索引文件数：客户端据此判断可直接下载 genre/{id}.json
    ...(genreCount > 0 ? { genres: genreCount } : {}),
  };
  await writeFile(path.join(dir, 'latest.json'), JSON.stringify(latest));

  log(
    `[${path.basename(dir)}] ${games.length} 款，详情 ${detailTargets.length} 款`,
  );
}

/** 拉数据并写出一套快照 */
async function run(overrides = {}) {
  const opts = { ...options, ...overrides };

  const auth = await fetchToken();
  log('token 获取成功');

  log('拉取字典');
  const [genres, platforms] = await Promise.all([
    igdb(auth, 'genres', 'fields id,name;limit 500;'),
    igdb(auth, 'platforms', 'fields id,name,abbreviation;limit 500;'),
  ]);
  const dict = {
    genres: Object.fromEntries(
      genres.map((item) => [item.id, GENRE_ZH[item.id] ?? item.name]),
    ),
    platforms: Object.fromEntries(
      platforms
        .filter((item) => !EXCLUDED_PLATFORM_IDS.has(item.id))
        .map((item) => [item.id, item.name]),
    ),
    gameTypes: GAME_TYPE_ZH,
    gameModes: GAME_MODE_ZH,
    playerPerspectives: PERSPECTIVE_ZH,
  };

  log('拉取游戏列表');
  let resumed = [];
  if (opts.resumeFile) {
    try {
      const parsed = JSON.parse(await readFile(opts.resumeFile, 'utf8'));
      if (Array.isArray(parsed)) resumed = parsed;
      log(`续传 ${resumed.length} 条`);
    } catch (error) {
      log(`续传文件读取失败，改拉全量：${error?.message ?? error}`);
    }
  }
  const games = await fetchGames(auth, opts.gameLimit, resumed);
  log(`共 ${games.length} 款`);

  if (opts.dumpFile) {
    await writeFile(opts.dumpFile, JSON.stringify(games));
    log(`已写出续传文件（${games.length} 条）`);
  }

  log('拉取系列');
  const collections = await fetchCollections(auth);
  log(`共 ${collections.length} 个系列`);

  // 版本号按 GMT+8（北京时间）生成，方便对照运行日志
  const stamp = new Date(Date.now() + 8 * 60 * 60 * 1000)
    .toISOString()
    .replace(/[-:]/g, '')
    .slice(0, 15);
  const version = stamp;
  await writeDataset(
    opts.outDir,
    games,
    dict,
    collections,
    opts.detailLimit,
    version,
    auth,
  );

  log(`完成，版本 ${version}`);
}

run().catch((error) => {
  console.error(`[igdb] 失败：${error?.message ?? error}`);
  process.exit(1);
});
