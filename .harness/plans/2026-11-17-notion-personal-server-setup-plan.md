# Notion 个人服务端授权与飞书私聊绑定计划（已完成）

- 创建与完成：2026-11-17，Asia/Shanghai。
- 状态：本地及 ECS 独立 OAuth、原私聊确认、现有数据库复用、容器重启后只读回查均通过，用户已确认成功。
- 当前机制：[Notion archive](../context/notion-archive.md)。
- 后续操作：[个人授权与恢复流程](../workflows/notion-personal-setup.md)。
- 验收证据：[本地联调](../runs/2026-11-17-notion-personal-local.md)、[ECS 部署与修复](../runs/2026-11-17-notion-ecs-binding.md)。
- 总体范围与下一阶段：[研究归档首期规格](2026-11-16-notion-archive-spec.md)。

## 最终采用的方案

1. ECS 运行管理员配置脚本，以短时一次性票据从真实飞书入站事件捕获
   `accountId + senderOpenId + chatId`，仅登记部署者本人的一个私聊。
2. 本机 Alibaba Cloud Client 使用“端口转发（云助手）”，将本机 17893 接到
   ECS 的 17893。原计划的 SSH `-L` 示例已由此已验收的方式替代；日常运维命令
   使用 workbench，不要求它提供端口转发命令。
3. 用户在运行隧道的同一台电脑上打开 ECS 生成的 OAuth + PKCE 链接。
   浏览器 loopback 回调经隧道和主机端口映射到容器；网关是唯一回调监听者。
4. ECS 交换授权码并用服务器独立密钥加密保存凭证和客户端注册信息。本地正式
   或 smoke 的 key/token/SQLite 均未搬运，不收集 Notion 密码或要求用户复制 token。
5. 原飞书私聊核对工作区和根页面并确认后，连接目标、创建或复用两个关联数据库。
   日常访问和按需刷新均由 ECS 完成，授权后可以关闭隧道。

首次流程从票据签发到原私聊首次确认共十分钟；回调成功不延长期限。
已及时确认并连接目标后，初始化失败可以单独修复，不需重做首次确认。

## 实现与验收对应

| 能力 | 实现依据 | 已验证的结果 |
| --- | --- | --- |
| 配对、本人限制和状态管理 | `src/integrations/notion/personal-setup.ts`、`src/gateway/channels/feishu/notion.ts` | 单次票据、精确 caller、状态/暂停/解绑；控制文本不进入模型、队列或正文日志。 |
| OAuth 与刷新 | `src/integrations/notion/oauth.ts` | 本地和 ECS 各自独立授权；状态重启保留；刷新与不确定结果由可控测试覆盖。 |
| 正式管理员入口 | `scripts/notion-personal-setup.ts` | 与网关共享正式数据库和环境；脚本不争用回调端口。 |
| 容器与主机接线 | `src/integrations/notion/runtime.ts`、`docker-compose.notion.yml` | 容器显式监听 `0.0.0.0`，主机仅发布 `127.0.0.1:17893`；真实隧道与回调已验证。 |
| 数据库初始化与显式复用 | `src/integrations/notion/service.ts`、`scripts/notion-personal-initialize.ts` | 校验根页面、机器字段、类型和 relation target；同名多组需明确选择，不删除或新建替代库。 |
| 持久化验收 | ECS 部署记录 | 重启后使用服务器凭证回查成功，状态为“Notion 已连接；数据库已初始化”。 |

授权入口只处理普通私聊文本；群聊、缺少身份和未登记 caller 不能使用本人的管理
入口。人工复盘、其他数据库和已有研究记录保持原样，既有记录不自动导入新索引。

## 已关闭的问题与后续边界

- 配对超期曾被误报为未连接，已增加明确的过期提示和回归测试。
- 根页面已有两组同名研究库，自动选择被拒绝。修复了 `url` / `data-source-url`
  属性解析，增加管理员显式选择并校验既有数据库的恢复入口；实际保留全部四个库。
- 当前活动 ECS 版本为独立快照 `notion-20261117-ecs02`；维护、回退和服务器资源
  限制见 [runtime/config](../context/runtime-and-config.md)，不能只用旧根目录 Compose。
- Agent 研究记录捕获、保存/查询业务工具、自动归档和定时归档尚未接入，仍属主规格
  第二阶段。本次绑定成功不等于聊天已能“保存刚才的分析”。
- 本计划的实现与部署已经完成；新的提交、推送、发布或再次部署仍遵守会话授权，
  不把完成记录视为永久授权。
