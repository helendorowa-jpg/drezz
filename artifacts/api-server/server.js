// =============================================================================
// 海外捕风仪 主服务器
// 同时提供：
//   - 静态前端（public/index.html，手机仪表盘）
//   - REST API（/api/*）
//   - 定时巡逻任务（白天 30min / 夜间 2h）
//   - 飞书 Webhook 推送（高分案例自动推）
// =============================================================================

import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import cron from "node-cron";

import { runDualTrackPatrol } from "./captureEngine.js";
import { analyzeCandidate, count7dSameTag, isFrequencySurge } from "./analyzer.js";
import { COMPETITORS, PUSH_RULES, SCHEDULE } from "./config.js";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "data", "weaknesses.json");
const LABELS_FILE = path.join(__dirname, "data", "labels.json");
const COUNTER_ASSETS_FILE = path.join(__dirname, "data", "counterAssets.json");

// -----------------------------------------------------------------------------
// 反击素材库：config.js 里的是默认值，运行时可通过 API 覆盖
// 数据结构：{ [competitorId]: string[] }；存在键就完整覆盖该竞品的素材
// -----------------------------------------------------------------------------
async function loadCounterAssetOverrides() {
  try {
    const raw = await fs.readFile(COUNTER_ASSETS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function saveCounterAssetOverrides(overrides) {
  await fs.writeFile(COUNTER_ASSETS_FILE, JSON.stringify(overrides, null, 2), "utf-8");
}

// 把 config.js 默认值 + 用户覆盖合并成"有效竞品列表"
async function getEffectiveCompetitors() {
  const overrides = await loadCounterAssetOverrides();
  return COMPETITORS.map((c) => ({
    ...c,
    counterAssets: Array.isArray(overrides[c.id]) ? overrides[c.id] : c.counterAssets,
  }));
}

// -----------------------------------------------------------------------------
// 数据持久化：本地 JSON 文件，足够个人使用
// -----------------------------------------------------------------------------
async function loadCases() {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf-8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function saveCases(cases) {
  await fs.writeFile(DATA_FILE, JSON.stringify(cases, null, 2), "utf-8");
}

async function loadLabels() {
  try {
    const raw = await fs.readFile(LABELS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function saveLabels(labels) {
  await fs.writeFile(LABELS_FILE, JSON.stringify(labels, null, 2), "utf-8");
}

// -----------------------------------------------------------------------------
// 飞书 Webhook 推送：使用富文本卡片，移动端阅读体验更好
// -----------------------------------------------------------------------------
async function pushToFeishu(caseCard) {
  const url = process.env.FEISHU_WEBHOOK_URL;
  if (!url) {
    console.warn("[飞书] 未配置 FEISHU_WEBHOOK_URL，跳过推送");
    return false;
  }

  // 飞书卡片消息结构
  const card = {
    msg_type: "interactive",
    card: {
      header: {
        template: caseCard.finalScore >= 9 ? "red" : "orange",
        title: {
          tag: "plain_text",
          content: `🎯 高价值弱点 ${caseCard.finalScore}/10 · ${caseCard.brand}`,
        },
      },
      elements: [
        {
          tag: "div",
          fields: [
            { is_short: true, text: { tag: "lark_md", content: `**趋势**\n${caseCard.trendTag}` } },
            { is_short: true, text: { tag: "lark_md", content: `**7日同类**\n${caseCard.frequencyCount} 条` } },
            { is_short: true, text: { tag: "lark_md", content: `**劝退指数**\n${caseCard.purchaseKillScore}/10` } },
            { is_short: true, text: { tag: "lark_md", content: `**反击潜力**\n${caseCard.counterScore}/10` } },
          ],
        },
        { tag: "hr" },
        { tag: "div", text: { tag: "lark_md", content: `**📝 中文摘要**\n${caseCard.translatedText}` } },
        { tag: "div", text: { tag: "lark_md", content: `**🎬 攻击文案**\n${caseCard.attackAngle}` } },
        { tag: "div", text: { tag: "lark_md", content: `**📷 拍摄建议**\n${caseCard.shootingTip}` } },
        {
          tag: "action",
          actions: [
            { tag: "button", text: { tag: "plain_text", content: "查看原帖" }, type: "primary", url: caseCard.sourceUrl },
          ],
        },
      ],
    },
  };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(card),
    });
    const data = await res.json().catch(() => ({}));
    if (data.code && data.code !== 0) {
      console.warn(`[飞书] 推送失败 code=${data.code} msg=${data.msg}`);
      return false;
    }
    console.log(`[飞书] 推送成功: ${caseCard.id}`);
    return true;
  } catch (err) {
    console.warn(`[飞书] 网络异常: ${err.message}`);
    return false;
  }
}

// -----------------------------------------------------------------------------
// 一次完整的巡逻：抓取 → 分析 → 落盘 → 推送
// -----------------------------------------------------------------------------
async function runPatrolOnce() {
  const startedAt = new Date().toISOString();
  console.log(`\n[巡逻] ===== 开始 ${startedAt} =====`);

  let cases = await loadCases();
  const seenUrls = new Set(cases.map((c) => c.sourceUrl));

  let candidates;
  try {
    candidates = await runDualTrackPatrol();
  } catch (err) {
    console.error(`[巡逻] 抓取阶段失败: ${err.message}`);
    return { added: 0, pushed: 0, error: err.message };
  }

  // 过滤掉已经分析过的
  const fresh = candidates.filter((c) => c.link && !seenUrls.has(c.link));
  console.log(`[巡逻] 新候选 ${fresh.length} 条（已过滤历史）`);

  let added = 0;
  let pushed = 0;

  for (const cand of fresh) {
    try {
      // 先估算同类历史数（基于精确轨道带回的疑似品牌名/标题关键词）
      // 这里粗略用 candidate 的 suspectedCompetitorId 找同类，AI 会再返回 trendTag 做更精细的统计
      const roughTag = cand.suspectedCompetitorName || "";
      const existing = count7dSameTag(cases, roughTag);

      const card = await analyzeCandidate(cand, {
        existing7dForSimilar: existing,
        knownCompetitors: await getEffectiveCompetitors(),
      });

      cases.push(card);
      added++;

      // 判断是否推送：综合得分 >= 阈值，且（首次出现 或 突增）
      if (card.finalScore >= PUSH_RULES.minScore) {
        const surge = isFrequencySurge(cases, card.trendTag, PUSH_RULES.surgeRatio);
        if (surge) {
          const ok = await pushToFeishu(card);
          if (ok) {
            card.pushed = true;
            pushed++;
          }
        }
      }
    } catch (err) {
      console.warn(`[巡逻] 分析失败 ${cand.link}: ${err.message}`);
    }
  }

  // 落盘
  await saveCases(cases);
  console.log(`[巡逻] ===== 结束：新增 ${added}，推送 ${pushed} =====\n`);
  return { added, pushed };
}

// -----------------------------------------------------------------------------
// Express 应用：API 路由 + 静态前端
// -----------------------------------------------------------------------------
const app = express();
app.use(express.json());

// 静态前端（手机仪表盘）
const PUBLIC_DIR = path.join(__dirname, "public");
app.use(express.static(PUBLIC_DIR, { index: "index.html", extensions: ["html"] }));

// 显式 / 路由兜底：保证根路径一定渲染仪表盘
app.get("/", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// ---------------------- API 路由 ----------------------

// 健康检查
app.get("/api/healthz", (_req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

// 获取所有案例（按时间倒序）
app.get("/api/cases", async (_req, res) => {
  const cases = await loadCases();
  cases.sort((a, b) => new Date(b.date) - new Date(a.date));
  res.json(cases);
});

// 仪表盘统计
app.get("/api/stats", async (_req, res) => {
  const cases = await loadCases();
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const cutoff7d = Date.now() - 7 * 24 * 3600 * 1000;

  const todayHigh = cases.filter(
    (c) => new Date(c.date).getTime() >= todayStart && c.finalScore >= PUSH_RULES.minScore
  ).length;

  // 趋势预警：最近 7 天里，trendTag 的条数 >= 3 视为"在涨"
  const tagCount = {};
  for (const c of cases) {
    if (new Date(c.date).getTime() >= cutoff7d) {
      tagCount[c.trendTag] = (tagCount[c.trendTag] || 0) + 1;
    }
  }
  const trendAlerts = Object.values(tagCount).filter((n) => n >= 3).length;

  res.json({
    todayHigh,
    trendAlerts,
    totalCases: cases.length,
    last7dCases: cases.filter((c) => new Date(c.date).getTime() >= cutoff7d).length,
  });
});

// 词云：根据 trendTag 计算频次
app.get("/api/wordcloud", async (_req, res) => {
  const cases = await loadCases();
  const counter = {};
  for (const c of cases) {
    if (!c.trendTag) continue;
    counter[c.trendTag] = (counter[c.trendTag] || 0) + 1;
  }
  const items = Object.entries(counter)
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count);
  res.json(items);
});

// 时间轴：按天分桶
app.get("/api/timeline", async (_req, res) => {
  const cases = await loadCases();
  const byDay = {};
  for (const c of cases) {
    const d = c.date.slice(0, 10);
    if (!byDay[d]) byDay[d] = { date: d, total: 0, high: 0 };
    byDay[d].total++;
    if (c.finalScore >= PUSH_RULES.minScore) byDay[d].high++;
  }
  const list = Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date));
  res.json(list);
});

// 立即巡逻（手动触发）
app.post("/api/patrol", async (_req, res) => {
  // 不阻塞响应：异步执行
  runPatrolOnce()
    .then((r) => console.log("[巡逻-手动] 完成", r))
    .catch((e) => console.error("[巡逻-手动] 失败", e));
  res.json({ ok: true, msg: "巡逻已启动，结果稍后刷新查看" });
});

// 用户标注：把某个案例归到某个竞品 / 通用槽
app.post("/api/label", async (req, res) => {
  const { caseId, label } = req.body || {};
  if (!caseId || !label) return res.status(400).json({ error: "需要 caseId 和 label" });

  const cases = await loadCases();
  const card = cases.find((c) => c.id === caseId);
  if (!card) return res.status(404).json({ error: "case 不存在" });

  // 写入标注库（用于将来训练）
  const labels = await loadLabels();
  labels.push({
    caseId,
    label, // 'competitor_a' / 'competitor_b' / 'generic'
    text: card.originalText.slice(0, 500),
    aiGuess: card.competitorId,
    correctedAt: new Date().toISOString(),
  });
  await saveLabels(labels);

  // 同时更新案例本身的归类
  if (label === "generic") {
    card.brand = "通用槽点";
    card.competitorId = null;
    card.isGeneric = true;
  } else {
    const c = COMPETITORS.find((x) => x.id === label);
    if (c) {
      card.brand = c.name;
      card.competitorId = c.id;
      card.isGeneric = false;
    }
  }
  await saveCases(cases);
  res.json({ ok: true });
});

// 反击素材库：获取所有竞品 + 当前生效的素材列表
app.get("/api/competitors", async (_req, res) => {
  const list = await getEffectiveCompetitors();
  // 同时告诉前端哪些被覆盖了，便于显示「自定义」标签
  const overrides = await loadCounterAssetOverrides();
  res.json(list.map((c) => ({
    id: c.id,
    name: c.name,
    aliases: c.aliases,
    models: c.models,
    counterAssets: c.counterAssets,
    isCustomized: Object.prototype.hasOwnProperty.call(overrides, c.id),
  })));
});

// 反击素材库：更新某竞品的素材列表（完整替换；空数组 = 清空）
app.post("/api/counter-assets", async (req, res) => {
  const { competitorId, assets } = req.body || {};
  if (!competitorId || !Array.isArray(assets)) {
    return res.status(400).json({ error: "需要 competitorId 和 assets 数组" });
  }
  if (!COMPETITORS.find((c) => c.id === competitorId)) {
    return res.status(404).json({ error: "竞品不存在" });
  }
  const overrides = await loadCounterAssetOverrides();
  // 去掉空白行 + 去重
  const cleaned = [...new Set(assets.map((s) => String(s).trim()).filter(Boolean))];
  overrides[competitorId] = cleaned;
  await saveCounterAssetOverrides(overrides);
  res.json({ ok: true, count: cleaned.length });
});

// 反击素材库：恢复某竞品到 config.js 默认值
app.delete("/api/counter-assets/:competitorId", async (req, res) => {
  const overrides = await loadCounterAssetOverrides();
  delete overrides[req.params.competitorId];
  await saveCounterAssetOverrides(overrides);
  res.json({ ok: true });
});

// 导出今日 CSV
app.get("/api/export.csv", async (_req, res) => {
  const cases = await loadCases();
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const todays = cases.filter((c) => new Date(c.date).getTime() >= todayStart);

  const header = [
    "id", "date", "brand", "trendTag", "finalScore",
    "hunchScore", "purchaseKillScore", "counterScore", "frequencyCount",
    "translatedText", "attackAngle", "shootingTip", "sourceUrl",
  ];
  const rows = todays.map((c) =>
    header.map((k) => csvEscape(c[k])).join(",")
  );
  const csv = "\uFEFF" + [header.join(","), ...rows].join("\n"); // BOM 让 Excel 识别 UTF-8
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="weaknesses-${today.toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
});

function csvEscape(v) {
  if (v == null) return "";
  const s = String(v).replace(/"/g, '""').replace(/\r?\n/g, " ");
  return `"${s}"`;
}

// 兜底：未命中的非 API 请求也返回仪表盘（前端 hash 路由友好）
app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  if (req.path.startsWith("/api")) return next();
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// -----------------------------------------------------------------------------
// 启动服务 + 注册定时任务
// -----------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 8080;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`\n🌬  海外捕风仪已启动 → http://localhost:${PORT}`);
  console.log(`📅 调度：白天 ${SCHEDULE.daytimeCron} | 夜间 ${SCHEDULE.nighttimeCron}`);

  // 注册两个 cron：白天高频 + 夜间降频
  cron.schedule(SCHEDULE.daytimeCron, () => {
    runPatrolOnce().catch((e) => console.error("[定时-白天] 失败", e));
  });
  cron.schedule(SCHEDULE.nighttimeCron, () => {
    runPatrolOnce().catch((e) => console.error("[定时-夜间] 失败", e));
  });

  // 启动时是否立即跑一次
  if (process.env.RUN_ON_START === "true") {
    setTimeout(() => {
      runPatrolOnce().catch((e) => console.error("[启动巡逻] 失败", e));
    }, 1500);
  }
});
