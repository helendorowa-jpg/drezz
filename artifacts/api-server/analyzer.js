// =============================================================================
// 评分引擎：调用大模型给每条候选打主观分（hunch_score 1-10）
// 然后用三个硬指标做修正：是否提及安全/价格/效果、频率突增、可反击度
// 最终输出标准化案例卡片
// =============================================================================

import {
  COMPETITORS,
  SCORE_CONFIG,
} from "./config.js";

// -----------------------------------------------------------------------------
// 调用大模型（兼容 OpenAI Chat Completions 格式）
// 强制要求返回 JSON，解析失败会重试一次
// -----------------------------------------------------------------------------
async function callLLM(systemPrompt, userPrompt) {
  const endpoint = process.env.API_ENDPOINT;
  const apiKey = process.env.API_KEY;
  const model = process.env.MODEL_NAME;

  if (!endpoint || !apiKey || !model) {
    throw new Error("缺少 API_ENDPOINT / API_KEY / MODEL_NAME 环境变量");
  }

  const body = {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    temperature: 0.4,
    response_format: { type: "json_object" },
  };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`LLM 调用失败 ${res.status}: ${txt.slice(0, 200)}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || "";
  // 容错：去掉可能的 ```json 包裹
  const cleaned = content.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // 二次尝试：抽取第一个 { ... } 块
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error(`LLM 返回非 JSON: ${cleaned.slice(0, 200)}`);
  }
}

// -----------------------------------------------------------------------------
// 主分析函数：吃一条原始 RSS 候选 + 上下文（7天内同类计数等），吐一张案例卡片
// -----------------------------------------------------------------------------
export async function analyzeCandidate(candidate, context) {
  const { existing7dForSimilar, knownCompetitors } = context;

  // 提示词：让 AI 像一个有经验的运营那样给主观分，并提取硬指标
  const systemPrompt = `你是一个有经验的海外社媒舆情运营。你的任务是阅读 Reddit 上的一条用户负评，判断它对我们做"竞品弱点攻击短视频"的价值。

你必须返回严格 JSON，字段如下：
{
  "translatedText": "中文 50 字以内总结这条原帖",
  "suspectedCompetitorId": "如果指向已知竞品就填竞品 id，否则填 null（不是字符串 'null'）",
  "isGenericComplaint": true/false,
  "hunch_score": 1-10 的整数或小数（你的主观直觉分，综合考虑：语气强度、传播潜力、是否戳中大众情绪、是否适合拍成短视频、原帖热度暗示）,
  "hunch_reason": "一句话说明你为什么给这个分",
  "mentionsSafetyPriceEffect": true/false（是否提及安全/价格/效果三大痛点之一）,
  "couldUseCounterAsset": true/false（我们手头的反击素材里是否有可以直接打的角度）,
  "sentimentScore": -1.0 到 0.0（负面强度，-1 最负）,
  "purchaseKillScore": 1-10（这条评论对潜在买家"劝退"程度）,
  "counterScore": 1-10（综合反击潜力）,
  "attackAngle": "可以直接发布的一句话攻击文案（中英文皆可，要犀利、有钩子）",
  "shootingTip": "一句话拍摄建议（怎么拍最吸引人）",
  "trendTag": "用 2-4 个汉字概括所属趋势槽点，比如 '降噪虚标' '续航缩水' '做工拉胯'"
}

已知竞品列表（用于判断 suspectedCompetitorId）：
${knownCompetitors.map((c) => `- ${c.id}: ${c.name}（${c.aliases.join(", ")}）`).join("\n")}

我们手头可反击的素材：
${knownCompetitors.map((c) => `[${c.name}] ${c.counterAssets.join("; ")}`).join("\n")}

注意：hunch_score 是主体评分，请大胆给分，不要全部集中在 5-6 分。如果原文很弱（例如只是抱怨"包装破了"这种小问题），请果断给 2-3 分。`;

  const userPrompt = `原帖标题：${candidate.title}
原帖内容：${candidate.summary || "(无正文，仅标题)"}
来源链接：${candidate.link}
作者：${candidate.author || "anonymous"}
搜索轨道：${candidate.source === "precise" ? "精确（已疑似指向某竞品）" : "泛搜（未限定竞品）"}
${candidate.suspectedCompetitorName ? `初步疑似竞品：${candidate.suspectedCompetitorName}` : ""}

上下文：过去 7 天我们已经收录了 ${existing7dForSimilar} 条相似槽点。`;

  const ai = await callLLM(systemPrompt, userPrompt);

  // ---------------------- 硬指标修正 ----------------------
  // hunch_score 为主，下面三个最多各加 1 分
  let bonus = 0;
  const bonusBreakdown = [];

  if (ai.mentionsSafetyPriceEffect) {
    bonus += SCORE_CONFIG.safetyPriceEffectBonus;
    bonusBreakdown.push(`安全/价格/效果 +${SCORE_CONFIG.safetyPriceEffectBonus}`);
  }

  // 频率突增判定：今天发现的同类槽点数 / 之前 7 天的同类数
  // 这里 existing7dForSimilar 是已经收录的同类（不含当前这条）
  // 突增定义：同类槽点本周已经>=2 条，并且 今日新增/历史 >= surgeRatio
  // 简化版：existing7dForSimilar == 0 视为"7 天首次出现"
  // 真正的"突增"在 server 层做判断（见 isFrequencySurge）
  // 这里只做"是否大于 0 并且本身就比较高"的修正
  if (existing7dForSimilar >= 3) {
    // 已经有连续多次出现，是个有传播潜力的趋势
    bonus += SCORE_CONFIG.frequencySurgeBonus;
    bonusBreakdown.push(`高频趋势 +${SCORE_CONFIG.frequencySurgeBonus}`);
  }

  if (ai.couldUseCounterAsset) {
    bonus += SCORE_CONFIG.counterAssetBonus;
    bonusBreakdown.push(`可反击 +${SCORE_CONFIG.counterAssetBonus}`);
  }

  const hunch = Number(ai.hunch_score) || 5;
  const finalScore = Math.min(SCORE_CONFIG.maxScore, Math.round((hunch + bonus) * 10) / 10);

  // ---------------------- 输出标准化案例卡片 ----------------------
  // 找回竞品名（AI 可能没填）
  const compId = ai.suspectedCompetitorId || candidate.suspectedCompetitorId || null;
  const compObj = COMPETITORS.find((c) => c.id === compId);

  return {
    id: `case_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    date: new Date().toISOString(),
    brand: compObj ? compObj.name : (ai.isGenericComplaint ? "通用槽点" : "未识别"),
    competitorId: compId,
    isGeneric: !!ai.isGenericComplaint,
    sourceUrl: candidate.link,
    sourceTrack: candidate.source,
    originalText: `${candidate.title}\n\n${candidate.summary || ""}`.trim(),
    translatedText: ai.translatedText || "",
    sentimentScore: clampNumber(ai.sentimentScore, -1, 0),
    hunchScore: hunch,
    hunchReason: ai.hunch_reason || "",
    bonusBreakdown,
    finalScore,
    purchaseKillScore: clampNumber(ai.purchaseKillScore, 1, 10),
    counterScore: clampNumber(ai.counterScore, 1, 10),
    frequencyCount: existing7dForSimilar + 1, // 含本条
    attackAngle: ai.attackAngle || "",
    shootingTip: ai.shootingTip || "",
    trendTag: ai.trendTag || "其他",
    pushed: false,
  };
}

function clampNumber(n, min, max) {
  const x = Number(n);
  if (Number.isNaN(x)) return min;
  return Math.max(min, Math.min(max, x));
}

// -----------------------------------------------------------------------------
// 频率判定：在已有 cases 列表里找同 trendTag 的条数（7 天内、不含当前）
// -----------------------------------------------------------------------------
export function count7dSameTag(cases, tag) {
  if (!tag) return 0;
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  return cases.filter((c) => c.trendTag === tag && new Date(c.date).getTime() >= cutoff).length;
}

// -----------------------------------------------------------------------------
// 是否触发"突增"推送：7 天首次出现，或今日同类 / 之前 7 天 >= surgeRatio
// -----------------------------------------------------------------------------
export function isFrequencySurge(cases, tag, surgeRatio) {
  if (!tag) return false;
  const now = Date.now();
  const cutoff7d = now - 7 * 24 * 3600 * 1000;
  const cutoff24h = now - 24 * 3600 * 1000;
  const past7d = cases.filter((c) => c.trendTag === tag && new Date(c.date).getTime() >= cutoff7d).length;
  const past24h = cases.filter((c) => c.trendTag === tag && new Date(c.date).getTime() >= cutoff24h).length;
  // 7 天首次出现
  if (past7d <= 1) return true;
  // 突增比例
  const before24h = past7d - past24h;
  if (before24h <= 0) return true;
  return past24h / before24h >= surgeRatio;
}
