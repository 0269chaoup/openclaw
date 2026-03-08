---
name: ai-news
description: "采集并总结过去 24 小时最重要 AI 资讯，生成中文早报。Use when: 用户要求生成 AI 资讯摘要、早报或晚报。NOT for: 实时行情、股价、非 AI 内容。"
metadata: { "openclaw": { "emoji": "🤖", "requires": { "bins": ["curl"] } } }
---

# AI 每日资讯早报

采集过去 24 小时最重要的 AI 领域资讯，整理为中文早报。

## 数据源（无需 API key，直接 curl）

### HackerNews AI 相关（最热门）

```bash
curl -s "https://hnrss.org/newest?q=AI+LLM+GPT+Claude+Gemini&count=20" \
  | grep -E '<title>|<link>' | grep -v "Hacker News" | head -40
```

### arXiv cs.AI 最新论文

```bash
curl -s "https://rss.arxiv.org/rss/cs.AI" \
  | grep -E '<title>|<link>' | grep -v "arxiv.org" | head -30
```

### arXiv cs.LG（大模型/机器学习）

```bash
curl -s "https://rss.arxiv.org/rss/cs.LG" \
  | grep -E '<title>|<link>' | head -20
```

## 早报格式模板

从抓取结果中选出 5-6 条最有价值的条目，用以下格式输出：

```
🤖 AI 早报 · {日期}

📰 今日要闻

1. 【来源】**标题**
   → 一句话核心要点（中文，15-30字）
   🔗 链接

2. ...（共 5-6 条）

🔬 今日论文速览（1-2 篇）
- 论文标题（arXiv）→ 核心贡献一句话

💡 今日关键词：XXX · XXX · XXX
```

## 优先级规则

1. 大模型发布/更新（GPT-5、Claude、Gemini 等）
2. Agent / 多模态突破
3. 开源重大进展（Llama、Mistral、Qwen 等）
4. 芯片/算力（NVIDIA、AMD、国产芯片）
5. 重大融资/政策
6. 普通技术文章（最低优先级）

## 多渠道推送

采集整理完成后，用 message 工具同时发送到以下渠道（从对话上下文获取实际 ID）：

- Telegram（channel 或 group）
- 飞书（feishu）
- Discord（channel）
