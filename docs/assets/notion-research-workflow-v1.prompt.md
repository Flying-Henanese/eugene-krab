# Notion 新功能流程图生成记录

- 模式：内置 `image_gen`，先生成，再针对主流程缺失箭头进行一次编辑（非 CLI）。
- 类型：初稿 `infographic-diagram`，修订 `precise-object-edit`。
- 最终图片：[notion-research-workflow-v1.png](notion-research-workflow-v1.png)。
- 设计依据：[功能设计](../../.harness/plans/2026-11-16-notion-research-workspace-proposal.md)。
- 已检查：中文标签、用户隔离、两种存储并存、归档判断分支、历史读取方向、同步重试与定时任务复用。
- 图片中的“设计稿 · 尚未实施”表示业务功能尚未实施。

## 初稿提示词

```text
Use case: infographic-diagram
Asset type: A polished Chinese software-feature workflow infographic for the Eugene Krab financial research project, intended for a design document.
Primary request: Draw ONE clear, technically accurate flowchart of multi-user isolated long-term memory plus optional per-user Notion stock research archiving, retrieval, scheduled follow-up, and retrospective comparison.
Style: Professional flat information design, white background, elegant restrained blue for existing conversation/memory, teal for optional Notion archive, amber only for retry notes. Crisp thin orthogonal arrows with obvious arrowheads, rounded rectangles, one decision diamond, clear group containers, abundant whitespace. Large perfectly legible simplified Chinese sans-serif typography. Landscape canvas approximately 16:10 at high resolution. This is a workflow diagram, no photos or decorative illustrations.

Title verbatim: "股票研究归档与长期记忆流程"
Subtitle verbatim: "用户隔离 · Notion 可选 · 历史可追溯"
Small status badge verbatim: "设计稿 · 尚未实施"

COMPOSITION AND EXACT LOGIC:
Create three horizontal swimlanes, read from top to bottom, with primary arrows left to right. Use actual connected nodes, not a prose poster.

LANE 1 heading: "① 会话与研究｜所有用户"
Main row nodes, left to right:
"飞书私聊" → "识别用户与 chatId" → "加载本用户上下文" → "股票研究与回复"
Under the context-loading node, a blue storage box:
"本地长期记忆"
small line: "稳定偏好 · 目标 · 约束"
Connect this box upward to the context-loading node. A separate thin dashed return arrow from the research node to this memory box is labeled "按条件提取稳定信息".
Below the identity node a small lock note: "按用户隔离存储与检索".
IMPORTANT: All users keep local long-term memory, with or without Notion. Do not depict Notion as replacing or turning off local memory. chatId separates conversations; trusted user identity determines data ownership.

LANE 2 heading: "② Notion 归档｜仅已配置的 chat"
An arrow from "股票研究与回复" enters ONE decision diamond:
"启用 Notion\n且需要保存？"
The "否" branch goes to a small gray terminal "继续原有流程".
The "是" branch goes left-to-right through:
"本地持久记录与待办" → "Notion 接入模块" → "用户自己的 Notion"
Under "Notion 接入模块", small line: "官方 API + SDK · 独立授权".
Inside the "用户自己的 Notion" container show two linked database cards:
"关注股票" with small text "代码 · 状态 · 最新摘要"
"分析记录" with small text "原文 · 来源 · 日期 · 个人复盘"
A small amber note connected ONLY to the persistence/integration portion:
"失败只重试同步，不重复研究"
A separate dashed retrieval arrow runs from the Notion container back to "股票研究与回复", labeled "按需查询历史与比较变化". This arrow must point from the archive toward the research node. Route this along the outer right margin, without crossing node text.
Add a compact annotation near archive: "每次分析新增记录，保留旧判断".
Do NOT imply every raw chat is automatically uploaded. Both configuration and saving policy are required.

LANE 3 heading: "③ 持续跟踪与复盘｜可选"
Flow nodes:
"定时任务触发" → "读取本用户研究基线" → "获取最新证据并比较" → "记录本次检查结果"
Under last node use three very short labeled outcomes, not a new dense flow:
"有变化：新增分析"
"无变化：更新检查时间"
"取数失败：标记不完整"
Connect the final result upward to "本地持久记录与待办" to reuse the same archiving path. Make the connector readable and avoid ambiguity with the no-Notion branch.
Small note: "沿用现有 cron，归档与聊天通知独立"

Footer in a subtle strip:
"实施顺序：用户记忆隔离 → Notion 归档与查询 → 定时跟踪与复盘"

Constraints: All displayed wording must use the exact Chinese labels above, with line breaks as needed; omit the English instruction text. No account numbers, tokens, personal data, raw API code, invented performance claims, or promises of already implemented functionality. Correct decision branches and arrow directions are more important than decorative detail. Make every label readable, do not duplicate nodes arbitrarily, no watermark.
```

## 最终修订提示词

```text
Use case: precise-object-edit
Edit target: the supplied Chinese workflow infographic.
Make ONE targeted logical correction: add the missing SOLID BLUE main-flow connector from the node "股票研究与回复" to the TOP vertex of the diamond "启用 Notion 且需要保存？". The arrowhead must enter the diamond, so the decision is visibly downstream of research completion. Route a clean orthogonal connector out of the bottom-right part of the research node, down through empty space on the right, then left along a whitespace corridor immediately BELOW the heading strip of lane ② and ABOVE all its content boxes, finally a short downward segment into the diamond top vertex. Leave every existing connector unchanged. Allow only tiny vertical spacing adjustments within lane ② if essential to create that corridor. Do not cross Chinese text or the Notion database box. Maintain all other nodes, text, typography, original image dimensions, colors, status badge, layout, footer, and dashed memory/history arrows exactly as they are. No new text or new nodes.
```
