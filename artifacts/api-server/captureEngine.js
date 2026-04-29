// =============================================================================
// 捕风引擎：双轨竞品识别
//   轨道 1（精确）：按 config 里每个竞品的名字/型号/特征词搜负评
//   轨道 2（泛搜）：用全品类负面关键词搜，由 AI 推断是否指向已知竞品
// =============================================================================

import {
  COMPETITORS,
  BROAD_KEYWORDS,
  SUBREDDITS,
  NEGATIVE_HINTS,
  PATROL_LIMIT,
} from "./config.js";

// -----------------------------------------------------------------------------
// Reddit RSS 搜索：直接走公开 RSS 接口，无需 OAuth，适合个人轻量使用
// 文档：https://www.reddit.com/wiki/search
// -----------------------------------------------------------------------------
async function searchRedditRss(query, { restrictSubs = false } = {}) {
  // 构造 URL：可选限定到 SUBREDDITS 列表里的版块
  const params = new URLSearchParams({
    q: query,
    sort: "new",
    t: "week", // 限定 7 天内，匹配频率分析窗口
    limit: String(PATROL_LIMIT.maxItemsPerQuery),
  });
  let url;
  if (restrictSubs && SUBREDDITS.length > 0) {
    // 多 subreddit 用 + 连接
    const subPart = SUBREDDITS.join("+");
    url = `https://www.reddit.com/r/${subPart}/search.rss?${params.toString()}&restrict_sr=on`;
  } else {
    url = `https://www.reddit.com/search.rss?${params.toString()}`;
  }

  try {
    const res = await fetch(url, {
      headers: {
        // Reddit 要求带 User-Agent，否则容易被 429
        "User-Agent": "OverseasWindCatcher/1.0 (personal use)",
      },
    });
    if (!res.ok) {
      console.warn(`[RSS] ${url} 返回 ${res.status}`);
      return [];
    }
    const xml = await res.text();
    return parseRssEntries(xml);
  } catch (err) {
    console.warn(`[RSS] 抓取失败: ${err.message}`);
    return [];
  }
}

// -----------------------------------------------------------------------------
// 极简 Atom/RSS 解析器：用正则提取 entry 块，再抽 title/link/summary/updated
// 不依赖第三方包，保持依赖最小化
// -----------------------------------------------------------------------------
function parseRssEntries(xml) {
  const entries = [];
  const entryRegex = /<entry[\s\S]*?<\/entry>/g;
  const blocks = xml.match(entryRegex) || [];

  for (const block of blocks) {
    const id = pickTag(block, "id");
    const title = decodeXml(pickTag(block, "title"));
    const updated = pickTag(block, "updated");
    // link 是自闭合标签，取 href
    const linkMatch = block.match(/<link[^>]*href="([^"]+)"/);
    const link = linkMatch ? linkMatch[1] : "";
    // content/summary 含正文
    const summary = decodeXml(stripHtml(pickTag(block, "content") || pickTag(block, "summary")));
    // author
    const authorBlock = block.match(/<author[\s\S]*?<\/author>/);
    const author = authorBlock ? decodeXml(pickTag(authorBlock[0], "name")) : "";

    if (title) {
      entries.push({
        id: id || link,
        title,
        link,
        author,
        summary,
        updated,
      });
    }
  }
  return entries;
}

function pickTag(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = xml.match(re);
  return m ? m[1].trim() : "";
}

function stripHtml(s) {
  return (s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function decodeXml(s) {
  return (s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

// -----------------------------------------------------------------------------
// 负面初筛：AI 是真正的判断者，但先做关键词预过滤可以省 token
// -----------------------------------------------------------------------------
function looksNegative(item) {
  const text = `${item.title} ${item.summary}`.toLowerCase();
  return NEGATIVE_HINTS.some((kw) => text.includes(kw));
}

// -----------------------------------------------------------------------------
// 轨道 1：精确搜索每个竞品
// 把竞品的 name/aliases/models 与负面关键词组合起来搜
// -----------------------------------------------------------------------------
async function patrolCompetitors() {
  const results = [];
  for (const comp of COMPETITORS) {
    // 用 alias OR model 的组合关键词
    const targets = [...comp.aliases, ...comp.models];
    for (const target of targets.slice(0, 2)) {
      // 每个竞品最多取 2 个角度，控制流量
      const query = `${target} (broken OR disappointed OR problem OR returned)`;
      const items = await searchRedditRss(query, { restrictSubs: true });
      for (const it of items) {
        if (!looksNegative(it)) continue;
        results.push({
          ...it,
          source: "precise",
          suspectedCompetitorId: comp.id,
          suspectedCompetitorName: comp.name,
        });
      }
    }
  }
  return results;
}

// -----------------------------------------------------------------------------
// 轨道 2：泛品类搜索
// 不指定竞品，找全品类负评，让 AI 之后判断到底指向谁
// -----------------------------------------------------------------------------
async function patrolBroad() {
  const results = [];
  for (const kw of BROAD_KEYWORDS) {
    const items = await searchRedditRss(kw, { restrictSubs: true });
    for (const it of items) {
      if (!looksNegative(it)) continue;
      results.push({
        ...it,
        source: "broad",
        suspectedCompetitorId: null,
        suspectedCompetitorName: null,
      });
    }
  }
  return results;
}

// -----------------------------------------------------------------------------
// 主入口：双轨并行抓取，按 link 去重，返回去重后的原始候选列表
// -----------------------------------------------------------------------------
export async function runDualTrackPatrol() {
  console.log("[捕风] 开始双轨巡逻...");
  const [precise, broad] = await Promise.all([
    patrolCompetitors(),
    patrolBroad(),
  ]);
  console.log(`[捕风] 精确轨道命中 ${precise.length} 条，泛搜轨道命中 ${broad.length} 条`);

  // 按 link 去重，精确轨道优先（保留更多上下文）
  const seen = new Map();
  for (const it of [...precise, ...broad]) {
    const key = it.link || it.id;
    if (!key) continue;
    if (!seen.has(key)) seen.set(key, it);
  }

  // 限制单次分析量
  const merged = Array.from(seen.values()).slice(0, PATROL_LIMIT.maxAnalyzePerRun);
  console.log(`[捕风] 去重后待分析 ${merged.length} 条`);
  return merged;
}
