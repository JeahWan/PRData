#!/usr/bin/env node
/**
 * 中文游戏资讯 RSS 快照生成脚本。
 *
 * 定时抓取一次公开 RSS，与上一版快照合并、去重、按发布时间倒序，
 * 保留最近 7 天、最多 500 条，写到 PRData 的 `rss` 分支：
 *   data/rss.json         完整资讯列表
 *   data/rss_latest.json  版本号（客户端先读它判断是否需要更新）
 *
 * 用法：
 *   node tools/rss_sync/sync.mjs --out data/rss.json
 */

import dnsPromises from 'node:dns/promises';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';

/** 已验证可用的公开 RSS 源（中文游戏资讯） */
const FEEDS = [
  {
    source: 'IGN中国',
    url: 'https://www.ign.com.cn/rss',
  },
  {
    source: '机核',
    url: 'https://www.gcores.com/rss',
    // 机核 RSS 混有播客节目，资讯流只保留文章
    filter: (item) => !item.link.includes('/radios/'),
  },
  {
    source: '触乐',
    url: 'https://www.chuapp.com/feed',
  },
  {
    source: '游戏茶馆',
    url: 'https://www.youxichaguan.com/feed',
  },
  {
    source: 'PlayStation Blog',
    url: 'https://blog.zh-hant.playstation.com/feed/',
  },
  {
    source: '4Gamers',
    url: 'https://www.4gamers.com.tw/rss',
  },
  {
    source: 'Gamereactor 中文',
    url: 'https://www.gamereactor.cn/feed/',
  },
  {
    // 游民星空没有可用的官方 RSS（/rss/ 返回 403），使用公开的列表 JSONP 接口
    source: '游民星空',
    url: 'https://www.gamersky.com/news/',
    fetcher: fetchGamersky,
  },
  // 外文源（英文）：客户端会自动调用系统翻译成中文
  {
    source: 'PlayStation Blog US',
    url: 'https://blog.playstation.com/feed/',
    limit: 10,
  },
  {
    source: 'Automaton Media',
    url: 'https://automaton-media.com/en/feed/',
    limit: 10,
  },
  {
    source: 'PlayStation LifeStyle',
    url: 'https://www.playstationlifestyle.net/feed/',
    limit: 8,
  },
  {
    // RSS 本身不带封面，缺少图片时从文章页 og:image 补
    source: 'Gamereactor EU',
    url: 'https://www.gamereactor.eu/feed/',
    limit: 8,
    fetchImageFromPage: true,
  },
];

/** 当前仍在抓取的来源（移除来源后旧快照条目一并清掉） */
const ACTIVE_SOURCES = new Set(FEEDS.map((feed) => feed.source));

/** 来源名之外，标题里常见的自称 / 简称（用于统一过滤站内自产文章） */
const SOURCE_TITLE_ALIASES = {
  IGN中国: ['IGN'],
  机核: ['GCORES'],
  游民星空: ['游民'],
  'Automaton Media': ['Automaton'],
  'PlayStation Blog US': ['PlayStation.Blog'],
  'PlayStation Blog': ['PlayStation.Blog'],
};

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 来源名去掉语言 / 地区后缀后的主名，如「IGN中国」→「IGN」、「Gamereactor 中文」→「Gamereactor」 */
function sourceBaseName(source) {
  return source
    .replace(/\s+(中文|US|EU)$/i, '')
    .replace(/(中国|中文)$/, '');
}

/** 标题过滤关键词：来源全名 + 主名 + 别名 */
function sourceTitleKeywords(source) {
  return [
    ...new Set([
      source,
      sourceBaseName(source),
      ...(SOURCE_TITLE_ALIASES[source] ?? []),
    ]),
  ];
}

/** 关键词是否出现在标题中：纯英文数字词按词边界匹配，避免 IGN 命中 design / sign 等 */
function titleHasKeyword(title, keyword) {
  if (!keyword) return false;
  if (/^[A-Za-z0-9 .-]+$/.test(keyword)) {
    return new RegExp(`\\b${escapeRegExp(keyword)}\\b`, 'i').test(title);
  }
  return title.toLowerCase().includes(keyword.toLowerCase());
}

/** 评测类文章标题：品牌评测（如「IGN《沙丘3》评测：7分」）是平台核心内容，不按站内自产过滤 */
const REVIEW_TITLE_PATTERN = /评测|测评|評測|\breviews?\b/i;

/**
 * 统一过滤规则：标题含来源名 / 简称的文章（节日祝福、站内专栏、促销推荐等平台特有内容）。
 * 评测类文章例外保留。游民列表接口与文章页均无分类字段，只能按标题识别。
 */
function isSourceSelfArticle(item) {
  const title = item?.title ?? '';
  const source = item?.source ?? '';
  if (!title || !source) return false;
  if (REVIEW_TITLE_PATTERN.test(title)) return false;
  return sourceTitleKeywords(source).some((keyword) =>
    titleHasKeyword(title, keyword),
  );
}

/** 快照最多保留最近 7 天 */
const DEFAULT_RETENTION_DAYS = 7;
/** 快照最多保留 500 条，控制 JSON 体积与首屏下载耗时 */
const DEFAULT_MAX_ITEMS = 500;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRY = 2;
/** 快照只保存纯文本摘要，不保存正文全文（避免公开仓库转载受版权保护的作品） */
const MAX_SUMMARY_LENGTH = 120;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 PlayerRoadRssBot/1.0';

const args = process.argv.slice(2);

function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const outFile = path.resolve(argValue('--out', 'data/rss.json'));
const latestFile = path.join(path.dirname(outFile), 'rss_latest.json');
const retentionDays = Number(
  argValue('--retention-days', String(DEFAULT_RETENTION_DAYS)),
);
const maxItems = Number(argValue('--max-items', String(DEFAULT_MAX_ITEMS)));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...parts) {
  console.log(`[rss] ${parts.join(' ')}`);
}

// ---------------------------------------------------------------------------
// RSS / Atom 解析（无第三方依赖）
// ---------------------------------------------------------------------------

function decodeEntities(text) {
  if (!text) return '';
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch {
        return '';
      }
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function unwrapCdata(raw) {
  if (!raw) return '';
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function stripTags(html) {
  return html.replace(/<[^>]*>/g, ' ');
}

function plainText(raw) {
  if (!raw) return '';
  return decodeEntities(stripTags(unwrapCdata(raw)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 摘要：去掉 HTML 标签后按字符截断，避免拆开 emoji 代理对 */
function summarize(raw) {
  const text = plainText(raw);
  if (!text) return '';
  const chars = Array.from(text);
  if (chars.length <= MAX_SUMMARY_LENGTH) return text;
  return `${chars.slice(0, MAX_SUMMARY_LENGTH).join('')}…`;
}

/** 过滤游民星空的喜加一文章（标题含关键字，或 App 页面重定向链接） */
function isBlockedGamerskyItem(item) {
  const link = item?.link ?? '';
  const title = item?.title ?? '';
  return (
    /喜加一/.test(title) ||
    /app\.gamersky\.com\/oth\/versionupgrade/i.test(link) ||
    /[?&]gsAppPageName=xiJiaYi/i.test(link)
  );
}

/** 读取 XML 标签内容（首个匹配） */
function tagContent(block, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(
    new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i'),
  );
  if (!match) return '';
  return decodeEntities(unwrapCdata(match[1])).trim();
}

/** 读取 XML 标签属性 */
function tagAttr(tagText, name) {
  if (!tagText) return '';
  const match = tagText.match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'),
  );
  if (!match) return '';
  return decodeEntities(match[1] ?? match[2] ?? '').trim();
}

/** 找出块里首个完整标签（用于读取 enclosure / media 等自闭合标签属性） */
function firstTag(block, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`<${escaped}\\b[^>]*>`, 'i'));
  return match ? match[0] : '';
}

function resolveUrl(raw, base) {
  if (!raw) return '';
  let value = decodeEntities(raw).trim();
  if (!value || value.startsWith('data:')) return '';
  if (value.startsWith('//')) value = `https:${value}`;
  try {
    return new URL(value, base).toString();
  } catch {
    return '';
  }
}

/** 资讯站图片 CDN 都支持 HTTPS，统一升级避免 iOS ATS / 明文加载失败 */
function secureUrl(url) {
  return url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

function resolveImageUrl(raw, base) {
  const url = resolveUrl(raw, base);
  return url ? secureUrl(url) : '';
}

/** 从 HTML 片段里提取首张内容图 */
function firstImageInHtml(html, base) {
  if (!html) return '';
  const matches = html.matchAll(/<img\b[^>]*>/gi);
  for (const match of matches) {
    const tag = match[0];
    const src = tagAttr(tag, 'src') || tagAttr(tag, 'data-src');
    if (!src || src.startsWith('data:')) continue;
    const resolved = resolveImageUrl(src, base);
    if (!resolved) continue;
    // 过滤常见的 1x1 统计 / 占位图
    if (/(pixel|spacer|blank|1x1|tracking)/i.test(resolved)) continue;
    return resolved;
  }
  return '';
}

function extractImage(block, contentEncoded, description, base) {
  const thumb = tagContent(block, 'thumb');
  if (thumb) {
    const url = resolveImageUrl(thumb, base);
    if (url) return url;
  }
  const enclosure = firstTag(block, 'enclosure');
  if (enclosure) {
    const type = tagAttr(enclosure, 'type');
    const url = resolveImageUrl(tagAttr(enclosure, 'url'), base);
    if (
      url &&
      (!type || type.startsWith('image/') || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url))
    ) {
      return url;
    }
  }
  const mediaContent = firstTag(block, 'media:content');
  if (mediaContent) {
    const url = resolveImageUrl(tagAttr(mediaContent, 'url'), base);
    if (url) return url;
  }
  const mediaThumb = firstTag(block, 'media:thumbnail');
  if (mediaThumb) {
    const url = resolveImageUrl(tagAttr(mediaThumb, 'url'), base);
    if (url) return url;
  }
  return (
    firstImageInHtml(contentEncoded, base) ||
    firstImageInHtml(description, base) ||
    ''
  );
}

/** 同一来源站且 RSS 走 HTTPS 时，把文章链接的 http 升级成 https */
function normalizeArticleLink(link, feedUrl) {
  const resolved = resolveUrl(link, feedUrl);
  if (!resolved) return '';
  try {
    const url = new URL(resolved);
    const feed = new URL(feedUrl);
    if (url.protocol === 'http:' && feed.protocol === 'https:' && url.host === feed.host) {
      url.protocol = 'https:';
    }
    url.hash = '';
    return url.toString();
  } catch {
    return resolved;
  }
}

/** 去重键：忽略 http / https、协议尾斜杠与常见跟踪参数 */
function linkKey(link) {
  try {
    const url = new URL(link);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (key.startsWith('utm_') || key === 'from' || key === 'spm') {
        url.searchParams.delete(key);
      }
    }
    let value = url.toString();
    if (value.startsWith('http://')) value = `https://${value.slice(7)}`;
    return value.replace(/\/$/, '');
  } catch {
    return link;
  }
}

function parseRssItems(xml, feed) {
  const items = [];
  const blocks = [
    ...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi),
  ].map((match) => match[1]);
  const isAtom = blocks.length === 0;
  const atomBlocks = isAtom
    ? [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map(
        (match) => match[1],
      )
    : [];

  for (const block of isAtom ? atomBlocks : blocks) {
    let link = '';
    if (isAtom) {
      for (const match of block.matchAll(/<link\b[^>]*>/gi)) {
        const href = tagAttr(match[0], 'href');
        const rel = tagAttr(match[0], 'rel');
        if (href && (!rel || rel === 'alternate')) {
          link = href;
          break;
        }
      }
      if (!link) link = tagContent(block, 'id');
    } else {
      link = tagContent(block, 'link') || tagContent(block, 'guid');
    }

    const finalLink = normalizeArticleLink(link, feed.url);
    if (!finalLink) continue;

    const rawTitle = isAtom
      ? tagContent(block, 'title')
      : tagContent(block, 'title');
    const title = plainText(rawTitle);
    if (!title) continue;

    const contentEncoded = tagContent(block, 'content:encoded');
    const description = isAtom
      ? tagContent(block, 'summary') || tagContent(block, 'content')
      : tagContent(block, 'description');
    const dateText =
      tagContent(block, 'pubDate') ||
      tagContent(block, 'dc:date') ||
      tagContent(block, 'published') ||
      tagContent(block, 'updated');
    const timestamp = Date.parse(dateText);
    if (!Number.isFinite(timestamp)) continue;

    const summary = summarize(description || contentEncoded);
    const item = {
      title,
      link: finalLink,
      source: feed.source,
      image: extractImage(block, contentEncoded, description, feed.url),
      publishedAt: Math.floor(timestamp / 1000),
      ...(summary ? { summary } : {}),
    };
    if (isSourceSelfArticle(item)) continue;
    if (feed.filter && !feed.filter(item)) continue;
    items.push(item);
  }
  return items;
}

/** 展开 error 及其 cause 链，便于看清 undici / 网络层的真实失败原因 */
function describeError(error, depth = 0) {
  if (!error || depth > 4) return '';
  const message = error.code
    ? `${error.code} ${error.message ?? ''}`.trim()
    : `${error.message ?? error}`;
  const cause = error.cause ? describeError(error.cause, depth + 1) : '';
  return cause ? `${message} <- ${cause}` : message;
}

const GAMERSKY_HOST = 'db2.gamersky.com';

/** DNS 全挂时的兜底 IP（腾讯云海外节点，GitHub Actions 可直连） */
const GAMERSKY_FALLBACK_IPS = ['101.32.182.149', '101.71.99.247'];

let gamerskyIpsCache = null;

/**
 * 游民接口按来源地区返回不同 IP，系统 DNS 可能拿到海外不可达的国内节点。
 * 同时问本地 DNS、1.1.1.1、8.8.8.8，公共 DNS（海外节点）优先，兜底 IP 最后。
 */
async function resolveHostIps(host, fallbackIps = []) {
  const ips = new Set();
  const add = (list) => {
    for (const ip of list ?? []) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) ips.add(ip);
    }
  };
  for (const servers of [['1.1.1.1'], ['8.8.8.8']]) {
    const resolver = new dnsPromises.Resolver();
    resolver.setServers(servers);
    try {
      add(await resolver.resolve4(host));
    } catch {
      // 单个解析器失败不影响其他来源
    }
  }
  try {
    add(await dnsPromises.resolve4(host));
  } catch {
    // 忽略，后面有兜底 IP
  }
  add(fallbackIps);
  return [...ips];
}

async function resolveGamerskyIps() {
  if (gamerskyIpsCache) return gamerskyIpsCache;
  gamerskyIpsCache = await resolveHostIps(
    GAMERSKY_HOST,
    GAMERSKY_FALLBACK_IPS,
  );
  return gamerskyIpsCache;
}

/** 按指定 IP 发起 HTTPS GET，SNI 与证书校验仍使用域名 */
function getTextViaIp(url, ip, referer = 'about:blank') {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request(
      {
        host: ip,
        port: 443,
        servername: target.hostname,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          Referer: referer,
          Accept: '*/*',
          Host: target.host,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} @${ip}`));
          return;
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve(text));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** 逐个候选 IP 尝试，返回第一个成功的响应文本 */
async function fetchGamerskyList(endpoint) {
  const ips = await resolveGamerskyIps();
  let lastError;
  for (const ip of ips) {
    try {
      return await getTextViaIp(endpoint, ip);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('没有可用的解析 IP');
}

/** 游民站内工具推广文（图鉴 / 行情等）正文带 gamekit 工具链接 */
const GAMERSKY_TOOL_URL = /gamekit\.gamersky\.com/i;
/** 旧快照清理时只抓标题疑似工具推广文的条目做正文确认 */
const GAMERSKY_TOOL_TITLE = /工具|图鉴|行情|助手|数据库|计算器|模拟器|地图|wiki/i;
const gamerskyArticleCache = new Map();
let knownGamerskyLinks = null;

async function fetchGamerskyArticleText(url) {
  const ips = await resolveHostIps(new URL(url).hostname);
  for (const ip of ips) {
    try {
      return await getTextViaIp(url, ip, 'https://www.gamersky.com/');
    } catch {
      // 换下一个 IP
    }
  }
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://www.gamersky.com/',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.ok) return await res.text();
  } catch {
    // 抓取失败时保留条目，避免误删
  }
  return '';
}

async function isGamerskyToolArticle(link) {
  if (gamerskyArticleCache.has(link)) return gamerskyArticleCache.get(link);
  let tool = false;
  try {
    const html = await fetchGamerskyArticleText(link);
    tool = GAMERSKY_TOOL_URL.test(html);
  } catch {
    tool = false;
  }
  gamerskyArticleCache.set(link, tool);
  return tool;
}

/** 限制并发地遍历，保持结果顺序 */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

/** 游民星空：列表接口返回 JSONP，body 是新闻条目 HTML 列表 */
async function fetchGamersky(feed) {
  let lastError;
  const query = new URLSearchParams({
    jsondata: JSON.stringify({
      type: 'updatenodelabel',
      isCache: true,
      cacheTime: 60,
      nodeId: '129',
      isNodeId: 'true',
      page: 1,
    }),
  });
  const endpoint = `https://${GAMERSKY_HOST}/LabelJsonpAjax.aspx?${query}`;
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    try {
      const text = await fetchGamerskyList(endpoint);
      // 接口可能返回 JSONP `({...});`，也可能直接返回纯 JSON
      const jsonp = text.match(/\(([\s\S]+)\);/)?.[1];
      const trimmed = text.trim();
      const jsonText = jsonp ?? (trimmed.startsWith('{') ? trimmed : '');
      if (!jsonText) throw new Error('列表接口返回格式异常');
      const body = JSON.parse(jsonText).body;
      if (typeof body !== 'string') throw new Error('列表接口缺少 body');
      const items = [];
      for (const match of body.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
        const block = match[1];
        const linkMatch = block.match(
          /<a[^>]*class="tt"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
        );
        if (!linkMatch) continue;
        const link = normalizeArticleLink(linkMatch[1], feed.url);
        const title = plainText(linkMatch[2]);
        if (isBlockedGamerskyItem({ link, title })) continue;
        if (isSourceSelfArticle({ source: feed.source, title })) continue;
        const timeTag = block.match(/<div[^>]*class="time"[^>]*>([\s\S]*?)<\/div>/i);
        if (!link || !title || !timeTag) continue;
        // 列表时间按北京时间展示：2026-12-23 20:12
        const timeText = plainText(timeTag[1]);
        const timestamp = Date.parse(`${timeText.replace(' ', 'T')}+08:00`);
        if (!Number.isFinite(timestamp)) continue;
        const imgTag = firstTag(block, 'img');
        items.push({
          title,
          link,
          source: feed.source,
          image: resolveImageUrl(tagAttr(imgTag, 'src'), feed.url),
          publishedAt: Math.floor(timestamp / 1000),
        });
      }
      if (items.length === 0) throw new Error('未解析到任何条目');
      // 新条目抓正文过滤站内工具推广文；旧快照里已验证通过的条目不重复请求
      const filtered = await mapWithConcurrency(items, 4, async (item) => {
        if (knownGamerskyLinks?.has(linkKey(item.link))) return item;
        if (await isGamerskyToolArticle(item.link)) {
          log(`过滤游民星空站内工具文：${item.title}`);
          return null;
        }
        return item;
      });
      return filtered.filter(Boolean);
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRY) await sleep(800 * (attempt + 1));
    }
  }
  throw lastError ?? new Error('抓取失败');
}

/** 抓文章页取 og:image / twitter:image（只取封面元数据，不保存正文） */
async function fetchPageCover(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return '';
    const html = await res.text();
    const patterns = [
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
      /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match?.[1]) {
        const image = resolveImageUrl(match[1], url);
        if (image) return image;
      }
    }
  } catch {
    // 补图失败不影响条目本身
  }
  return '';
}

async function fetchFeed(feed) {
  if (feed.fetcher) return feed.fetcher(feed);
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    try {
      const res = await fetch(feed.url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/rss+xml, application/xml, text/xml, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await res.text();
      let items = parseRssItems(text, feed);
      if (items.length === 0) {
        throw new Error('未解析到任何条目');
      }
      if (feed.limit && items.length > feed.limit) {
        items = [...items]
          .sort((a, b) => b.publishedAt - a.publishedAt)
          .slice(0, feed.limit);
      }
      return items;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRY) {
        await sleep(800 * (attempt + 1));
      }
    }
  }
  throw lastError ?? new Error('抓取失败');
}

// ---------------------------------------------------------------------------
// 合并与输出
// ---------------------------------------------------------------------------

async function readPrevious() {
  try {
    const text = await readFile(outFile, 'utf8');
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.items)) return null;
    return data;
  } catch {
    return null;
  }
}

function isSameItem(a, b) {
  return (
    a &&
    b &&
    a.title === b.title &&
    a.link === b.link &&
    a.source === b.source &&
    a.image === b.image &&
    a.publishedAt === b.publishedAt
  );
}

async function main() {
  const previous = await readPrevious();
  const previousItems = Array.isArray(previous?.items) ? previous.items : [];
  const previousSnapshot = JSON.stringify(previousItems);
  const byKey = new Map();
  for (const item of previousItems) {
    if (!item || typeof item.link !== 'string' || !item.link) continue;
    // 清理旧快照残留的正文全文（只保留标题、链接、摘要、封面等）
    if ('content' in item) delete item.content;
    if (!ACTIVE_SOURCES.has(item.source)) continue;
    if (isSourceSelfArticle(item)) {
      log(`清理旧快照站内自产文章：${item.title}`);
      continue;
    }
    if (item.source === '游民星空') {
      if (isBlockedGamerskyItem(item)) continue;
      // 清理旧快照里残留的站内工具推广文（按标题挑候选，正文确认后才删）
      if (
        GAMERSKY_TOOL_TITLE.test(item.title ?? '') &&
        (await isGamerskyToolArticle(item.link))
      ) {
        log(`清理旧快照游民星空站内工具文：${item.title}`);
        continue;
      }
    }
    // 旧快照里的 HTTP 图片地址一并升级为 HTTPS
    if (typeof item.image === 'string' && item.image) {
      item.image = secureUrl(item.image);
    }
    byKey.set(linkKey(item.link), item);
  }
  knownGamerskyLinks = new Set(
    [...byKey.values()]
      .filter((item) => item.source === '游民星空')
      .map((item) => linkKey(item.link)),
  );

  const results = await Promise.allSettled(FEEDS.map((feed) => fetchFeed(feed)));
  let succeeded = 0;
  let fetchedCount = 0;
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    const feed = FEEDS[index];
    if (result.status === 'rejected') {
      log(`${feed.source} 抓取失败：${describeError(result.reason)}`);
      continue;
    }
    succeeded++;
    fetchedCount += result.value.length;
    for (const item of result.value) {
      if (isSourceSelfArticle(item)) continue;
      if (item.source === '游民星空' && isBlockedGamerskyItem(item)) continue;
      const key = linkKey(item.link);
      const prev = byKey.get(key);
      if (!item.image && prev && prev.source === item.source && prev.image) {
        item.image = prev.image;
      } else if (!item.image && feed.fetchImageFromPage) {
        item.image = await fetchPageCover(item.link);
      }
      byKey.set(key, item);
    }
    log(`${feed.source} ${result.value.length} 条`);
  }

  if (succeeded === 0) {
    throw new Error('全部 RSS 源抓取失败，保留上一版快照');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff = nowSec - retentionDays * 24 * 60 * 60;
  let items = [...byKey.values()].filter(
    (item) =>
      typeof item.publishedAt === 'number' && item.publishedAt >= cutoff,
  );
  items.sort(
    (a, b) =>
      b.publishedAt - a.publishedAt ||
      a.source.localeCompare(b.source, 'zh') ||
      a.title.localeCompare(b.title, 'zh'),
  );
  // 同一来源同一时间发布同标题的文章视为重复（如游民星空同文双链），只保留先出现的一条
  const seenTitles = new Set();
  items = items.filter((item) => {
    const key = `${item.source}\n${item.title}\n${item.publishedAt}`;
    if (seenTitles.has(key)) return false;
    seenTitles.add(key);
    return true;
  });
  // 外文源限制条数，避免挤占中文资讯的位置
  const sourceLimits = new Map(
    FEEDS.filter((feed) => feed.limit).map((feed) => [
      feed.source,
      feed.limit,
    ]),
  );
  const perSourceCount = new Map();
  items = items.filter((item) => {
    const limit = sourceLimits.get(item.source);
    if (!limit) return true;
    const count = (perSourceCount.get(item.source) ?? 0) + 1;
    perSourceCount.set(item.source, count);
    return count <= limit;
  });
  if (items.length > maxItems) {
    items = items.slice(0, maxItems);
  }

  const changed =
    previousSnapshot !== JSON.stringify(items) ||
    !previous?.v ||
    !Array.isArray(previous?.items);
  const version = changed ? new Date().toISOString() : previous.v;
  const updatedAt = changed ? nowSec : (previous.updatedAt ?? nowSec);
  const payload = {
    v: version,
    updatedAt,
    count: items.length,
    items,
  };
  const latestPayload = {
    v: version,
    updatedAt,
    count: items.length,
  };

  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, JSON.stringify(payload));
  await writeFile(latestFile, JSON.stringify(latestPayload));

  log(
    `${changed ? '已更新' : '无变化'}：抓取 ${fetchedCount} 条，现有 ${items.length} 条，` +
      `版本 ${version}`,
  );
}

main().catch((error) => {
  console.error(`[rss] ${error?.stack ?? error}`);
  process.exitCode = 1;
});
