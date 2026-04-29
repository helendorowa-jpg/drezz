# 海外捕风仪 (Overseas Wind Catcher)

## Overview

竞品弱点自动巡逻系统：定时抓 Reddit 负评，AI 主观评分（hunch_score 主导 + 三个硬指标修正），高分案例自动推飞书，手机仪表盘可视化。

## Stack

- **Runtime**: Node.js 24 + Express 5
- **Frontend**: 原生 HTML/CSS/JS + Chart.js (CDN)
- **Storage**: 本地 JSON 文件（轻量、单人使用）
- **Scheduling**: node-cron（白天 30min / 夜间 2h）
- **AI**: OpenAI 兼容 chat/completions（通过 .env 配置任意模型）
- **Push**: 飞书自定义机器人 Webhook

## Key Files

主要代码全部在 `artifacts/api-server/`：

- `server.js` — Express 主入口、路由、定时任务、飞书推送
- `captureEngine.js` — 双轨 Reddit RSS 搜索（精确 + 泛搜）
- `analyzer.js` — AI 评分引擎，主观分 + 硬指标修正
- `config.js` — 竞品库、关键词、评分权重、调度表（**改这里就能调整行为**）
- `data/weaknesses.json` — 案例历史
- `data/labels.json` — 用户标注库（持续训练分类）
- `public/index.html` — 手机深色仪表盘
- `.env.example` — 环境变量模板

## Run / Configure

1. 复制 `.env.example` 为 `.env` 并填入：
   - `API_ENDPOINT` / `API_KEY` / `MODEL_NAME` — 任意 OpenAI 兼容模型
   - `FEISHU_WEBHOOK_URL` — 飞书自定义机器人 webhook
2. 服务自动跑在根路径 `/`，端口由 `PORT` 环境变量注入
3. 修改 `config.js` 里的 `COMPETITORS`、`BROAD_KEYWORDS`、`SUBREDDITS` 调整巡逻范围

## Endpoints

- `GET /` — 手机仪表盘
- `GET /api/cases` — 全部案例（按时间倒序）
- `GET /api/stats` — 今日高价值数 / 趋势预警数
- `GET /api/wordcloud` — trendTag 词频
- `GET /api/timeline` — 按天分桶
- `POST /api/patrol` — 立即触发巡逻
- `POST /api/label` — 用户标注归类（{caseId, label}）
- `GET /api/export.csv` — 导出今日 CSV
