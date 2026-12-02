# Notion 股票研究归档：官方 API 调研

> 2026-11-17 决策更新：用户已决定暂定官方 MCP，先实施下游 Notion 操作，再实施上游内容沉淀。当前首期范围与验收以[首期实施规格](2026-11-16-notion-archive-spec.md)为准；本文保留早期设计/调研，其中 API 优先及尚未实现记忆隔离的描述不代表当前决策或现状。
> 当前进展：下游操作和个人飞书绑定已在本地及 ECS 验收；研究捕获、Agent 保存/查询和定时归档尚未接入。当前机制见[Notion context](../context/notion-archive.md)，操作见[个人接入流程](../workflows/notion-personal-setup.md)。下文是原始调研/提案快照。

调研日期：2026-11-16。本文只记录官方接口事实和由此得到的设计建议；没有连接用户工作区，没有创建数据库，也没有验证真实凭证或 Bun 中的 SDK 运行。项目接入方案另见 [研究工作区提案](2026-11-16-notion-research-workspace-proposal.md)。

## 结论

Notion 的结构化属性、关联关系和页面正文足以承载个人关注股票、研究快照、复盘笔记。建议项目直接接 REST API/官方 TypeScript SDK，将本地持久化的研究结果异步同步到各用户授权的 Notion 页面。仅指定用户或少量独立配置可使用 internal connection；多人自助接入推荐一个 OAuth 应用、各用户分别授权。Notion 负责可读档案和人工维护，行情采集与定时分析继续由项目负责。这是本调研的架构建议，并非 Notion 提供的股票跟踪产品能力。

已确认需求：服务响应多位飞书私聊用户，先隔离所有用户的本地长期记忆，再接入可选 Notion 研究档案。所有用户继续形成本地长期记忆，没有绑定的用户不上传 Notion。具体身份、会话、记忆和凭证隔离以[研究工作区提案](2026-11-16-notion-research-workspace-proposal.md)第 8、11、12 节为准。

## 认证与权限

- Internal connection 绑定一个工作区，使用静态 token；目标页面必须共享给 connection，凭证放在部署环境变量或密钥系统。适合本项目单人部署，且可以把可见范围限制为研究根页面及相关数据。
- PAT 现在也是官方支持的静态凭证，按创建用户在选定工作区中的权限执行，无需 OAuth。权限边界不同，少量固定用户的手动配置优先考虑 internal connection。
- OAuth integration 适合每个用户分别授权；public integration 可安装到任意工作区。若首期就提供多人自助绑定，OAuth 回调、token 刷新与用户隔离配置属于首期范围。

来源：[Authorization](https://developers.notion.com/guides/authorization/overview)。

## 数据模型和版本

2025-09-03 起 database 和 data source 分离：database 是容器，data source 持有 schema 和行。应保存实际 `data_source_id`，使用它创建记录、查询和定义关联，避免照搬旧版 `databases.query` 教程。当前文档采用 `Notion-Version: 2026-03-11`，建议实现时显式固定版本。

来源：[2025-09-03 升级指南](https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03)、[Versioning](https://developers.notion.com/reference/versioning)。

每条研究记录可以是一个页面：属性保存日期、证券唯一键、类型和关联股票；正文保存分析。页面属性必须匹配父 data source 的 schema。relation 可以连接股票表与研究记录表；属性 ID 在改名后保持稳定，字段映射应优先保存 ID。

来源：[Create a page](https://developers.notion.com/reference/post-page)、[Data source properties](https://developers.notion.com/reference/property-object)。

## 正文写入：已支持原生 Markdown

目前 REST API 支持创建页面时提供 `markdown`，以及 `GET/PATCH /v1/pages/:page_id/markdown`。推荐显式使用 `markdown_version: "v2"`；默认 v1 已弃用。官方示例要求 `@notionhq/client` 至少 v5.29.0。普通分析正文可以直接写 Markdown，不必先开发完整 Markdown 到 blocks 的转换器。

读取需要检查 `truncated` / `unknown_block_ids`；超大页面和无权访问的子内容可能产生缺失。建议每次研究独立成页。正文写回需要检查 `warnings`，不能只看 HTTP 成功；大 Markdown 写入还可选择 `allow_async`，收到 task 后按提示轮询，第一版未必需要。

来源：[Working with markdown content](https://developers.notion.com/guides/data-apis/working-with-markdown-content)。

Blocks API 仍可用于特殊排版，追加 children 单次最多 100 个 block、单请求最多两层嵌套。

来源：[Append block children](https://developers.notion.com/reference/patch-block-children)。

## 查询和容量边界

`dataSources.query` 支持按属性过滤、排序与 cursor 分页；无显式排序不保证顺序。单次查询最多遍历 10,000 条匹配记录，超过时需收窄查询或按时间分区，检查 `request_status`。个人研究规模通常可以用证券键加日期过滤，避免全库扫描。

来源：[Query a data source](https://developers.notion.com/reference/query-a-data-source)。

当前普通计划每个 connection 180 请求/分钟，Business/Enterprise 为 600；data source query 另约 3 请求/秒，工作区还有共享限流。遇到 429/529 尊重 `Retry-After`。请求总体上限为 500 KB / 1,000 block；rich text 单片段 2,000 字符、相关数组通常 100 元素。应限制或分拆超长原文。

来源：[Request limits](https://developers.notion.com/reference/request-limits)。

免费且多成员工作区存在 1,000 个 lifetime blocks 的计划边界，适用于 internal connection 等指定类型；单成员免费和付费工作区不受此 block 数量上限约束。最终部署前确认工作区情况即可。

来源：[Workspace block limits](https://developers.notion.com/reference/workspace-block-limits)。

## 幂等和失败恢复

官方明确写入返回 503 时也可能已提交；查看 `additional_data.retry_guidance`，若有 `committed_resource_id` 用它读取核对，不能直接重发创建或追加。SDK 默认对写入的部分服务端错误不会自动重试，以减少重复写入。

来源：[Request limits：Retry a write that returns 503](https://developers.notion.com/reference/request-limits#retry-a-write-that-returns-503)、[官方 JavaScript SDK](https://github.com/makenotion/notion-sdk-js)。

设计建议：本地持久化唯一 `record_id`、内容 hash、Notion page ID 和同步状态；Notion 记录也存 `record_id`，未知提交结果时先按键查回。同步队列按键串行，区分“已创建页面”和“已关联股票”等阶段。查后写本身不构成事务或并发唯一性保证，不应宣称 exactly-once；需要应用侧协调与定期对账。

401 需要修正凭证，403 可能是权限或工作区 block 限制，404 也可能表示没有共享目标页面；不能把这些错误无限重试。来源：[Status codes](https://developers.notion.com/reference/status-codes)。

## 推荐第一版范围

1. 完成全体用户的本地记忆隔离后，为启用用户配置或授权 connection 和研究根页，建立各自股票与研究记录两个 data source。
2. 用户显式保存某轮分析时，固化问题、最终回复、证券键、分析时点、来源与数据缺口，本地写入后异步归档。
3. 返回 Notion 页面链接和真实同步状态；失败允许重新同步，不阻断原本聊天答复。
4. 后续增加关注状态和定时更新；每次更新新建研究快照，保留原始判断和用户复盘笔记。

实施验证重点：SDK/Bun 的真实兼容性、中文 Markdown 表格和链接、重复请求、重启恢复、模拟“503 但已提交”、权限撤销、超长记录、同一证券并发归档。调研阶段未执行这些集成验证。

## 官方 MCP 与直接 API 的选择

Notion 提供官方托管 MCP Server，地址为 `https://mcp.notion.com/mcp`，使用 Streamable HTTP，可供客户端搜索、创建或修改页面及管理数据库。托管服务持续维护；旧的开源 `notion-mcp-server` 已不再积极维护，不作为本项目首选部署依赖。[官方 MCP 概览](https://developers.notion.com/guides/mcp/overview)、[连接说明](https://developers.notion.com/guides/mcp/get-started-with-mcp)

自建 MCP 客户端可逐用户执行 OAuth 2.0 + PKCE，需实现元数据发现、客户端身份管理、token 刷新和安全保存。MCP 授权的 resource 指向 MCP 端点，不能假定其凭证与 REST API OAuth 凭证通用。[自建客户端指南](https://developers.notion.com/guides/mcp/build-mcp-client)

官方 MCP 可在所有计划通过 OAuth 使用；Business/Enterprise 还支持工作区所有者创建 MCP token，避免浏览器授权。具体工具与查询能力可能受计划限制。MCP 可以由应用代码调用，也可以服务后台任务，不能据此断言它只能用于交互或一定需要模型来选择每次调用。[连接说明与 FAQ](https://developers.notion.com/guides/mcp/get-started-with-mcp)

以下为基于本项目边界的工程建议，不是官方对所有产品的通用优劣结论：

| 需求 | 官方 MCP | REST API / 官方 SDK |
| --- | --- | --- |
| 灵活探索并操作工作区 | 提供现成的模型工具，适合通用助手扩展 | 需按需要封装查询与业务工具 |
| 固定股票／分析 schema 与目标页面 | 可由代码固定调用并额外校验参数 | 可直接按应用 schema 操作资源，适合当前归档服务 |
| 多用户隔离、归档待办、去重与重试 | 项目仍需实现，不能由 MCP 协议替代 | 项目同样需实现，可直接衔接现有执行流程 |
| 当前工程接入 | 当前源码和依赖未见 MCP 客户端，需增加客户端、协议与授权适配 | 可增加官方 SDK 和专用 Notion 适配器，复用当前工具注册方式 |

建议核心归档、历史读取和 cron 落盘采用 API + 官方 SDK；多人自助授权使用 REST API 对应的 OAuth 应用。模型通过有界的“保存研究／查询研究历史／读取记录”业务工具使用该能力，目标与 owner 由服务端确定。未来需要跨更多页面的自由操作时，再把 MCP 作为单独的可选能力，复用项目的身份、权限和审计边界。
