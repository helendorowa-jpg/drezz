// =============================================================================
// 配置中心：竞品库、关键词、评分权重、推送规则
// 修改这里就能调整捕风仪的行为，无需改代码
// =============================================================================

// -----------------------------------------------------------------------------
// 竞品特征库：每个竞品的名字、型号、特征词，用于精确搜索
// 还包含 counterAssets：我们手头能用来反击的素材（用于评估"可反击度"）
// -----------------------------------------------------------------------------
export const COMPETITORS = [
  {
    id: "competitor_a",
    name: "Anker Soundcore",
    aliases: ["Anker", "Soundcore"],
    models: ["Liberty 4", "Space A40", "Life Q30"],
    featureWords: ["noise cancelling", "battery life", "bluetooth"],
    // 我们已有的反击素材：被点中可加分
    counterAssets: [
      "对比测评视频：30 小时续航 vs 我们 40 小时",
      "降噪深度对比图（实测 dB）",
      "同价位音质盲测短视频脚本",
    ],
  },
  {
    id: "competitor_b",
    name: "JBL",
    aliases: ["JBL"],
    models: ["Tune 760", "Live 660", "Charge 5"],
    featureWords: ["bass", "durability", "waterproof"],
    counterAssets: [
      "防水深度实测短视频",
      "重低音对比测试",
    ],
  },
  {
    id: "competitor_c",
    name: "Bose",
    aliases: ["Bose"],
    models: ["QuietComfort", "QC45", "QC Ultra"],
    featureWords: ["comfort", "noise cancelling", "premium"],
    counterAssets: [
      "佩戴舒适度长时间实测",
      "价格对比图",
    ],
  },
];

// -----------------------------------------------------------------------------
// 泛搜关键词：覆盖整个品类，用来发现「未指明竞品」的通用槽点
// -----------------------------------------------------------------------------
export const BROAD_KEYWORDS = [
  "wireless earbuds problem",
  "headphones broken",
  "bluetooth headphone disappointed",
  "earbuds battery dead",
  "headphones not connecting",
  "earbuds fell apart",
  "headphones returned",
];

// -----------------------------------------------------------------------------
// 待巡逻的子版块（subreddit）：用于限定搜索范围；空列表代表全站搜索
// -----------------------------------------------------------------------------
export const SUBREDDITS = [
  "headphones",
  "Earbuds",
  "BudgetAudiophile",
  "audiophile",
];

// -----------------------------------------------------------------------------
// 负面情绪关键词：用于初筛 RSS 抓回的标题/摘要，过滤明显非负评的内容
// AI 才是真正的判断者，这里只是省 token
// -----------------------------------------------------------------------------
export const NEGATIVE_HINTS = [
  "bad", "worst", "terrible", "broken", "broke", "disappointed",
  "issue", "problem", "return", "refund", "regret", "waste",
  "stopped working", "died", "failed", "garbage", "trash", "avoid",
  "don't buy", "do not buy", "scam", "ripoff", "warning",
];

// -----------------------------------------------------------------------------
// 评分配置：硬指标修正项的具体加分上限
// AI 给出的 hunch_score（1-10）是主体，下面三个只做修正
// -----------------------------------------------------------------------------
export const SCORE_CONFIG = {
  // 是否提及"安全/价格/效果"——三大核心痛点
  safetyPriceEffectBonus: 1.0,
  // 7 天内同类问题突增（>=50%）
  frequencySurgeBonus: 1.0,
  // 我们手头有强反击素材
  counterAssetBonus: 1.0,
  // 满分上限
  maxScore: 10,
};

// -----------------------------------------------------------------------------
// 推送阈值：什么样的案例值得立刻推飞书
// -----------------------------------------------------------------------------
export const PUSH_RULES = {
  // 综合得分 >= 该值才考虑推送
  minScore: 7,
  // 频率突增百分比阈值（与 7 天首次出现 二选一即可触发）
  surgeRatio: 0.5,
};

// -----------------------------------------------------------------------------
// 巡逻调度：白天/夜间不同频次（cron 表达式，节点服务器本地时区）
// -----------------------------------------------------------------------------
export const SCHEDULE = {
  // 白天每 30 分钟一次（6:00-23:59）
  daytimeCron: "*/30 6-23 * * *",
  // 夜间每 2 小时一次（0:00-5:59）
  nighttimeCron: "0 */2 0-5 * * *",
};

// -----------------------------------------------------------------------------
// 单次巡逻取数上限：避免 API 调用爆炸
// -----------------------------------------------------------------------------
export const PATROL_LIMIT = {
  // 每个查询最多取多少条 RSS 条目
  maxItemsPerQuery: 8,
  // 一次巡逻总共最多分析多少条（去重后）
  maxAnalyzePerRun: 20,
};
