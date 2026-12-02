# Notion 个人授权：本地联调

> 本文保留该阶段的历史验证结果与范围；当前 ECS 授权及修复验收见[服务器部署记录](2026-11-17-notion-ecs-binding.md)。

日期：2026-11-17，Asia/Shanghai。

## 已验证

- 新增管理员配置脚本 `scripts/notion-personal-setup.ts` 与独立的仅授权测试入口
  `scripts/notion-personal-local.ts`。测试入口不执行 Agent、cron 或 WhatsApp。
- 管理员一次性票据从真实飞书入站事件捕获 account/sender/chat；不手工填写
  chatId，不使用 synthetic caller。控制命令在正文日志、会话队列和模型之前拦截。
- 用户在电脑浏览器完成项目独立 OAuth + PKCE 回调，再在原飞书私聊核对工作区
  和测试根页面并确认。真实绑定与两个研究数据库初始化均成功。
- 独立只读进程复用持久化凭证，通过官方 MCP 回查根页面和两个数据库，确认根
  页面完整可读，两个数据库各有 9 个逻辑字段且结构、归属校验通过。未保存研究记录。
- 首次真实联调中，浏览器回调成功但原配对事务在私聊确认前超时。状态入口曾
  错误显示“尚未连接”；先复现回归测试失败，再改为明确提示授权过期。重新
  配对、授权、确认后成功；没有延长或绕过十分钟时限。
- 真实飞书富文本 `post` 消息仍按现有渠道边界忽略；确认命令需以普通文本发送。

## 验证结果

- `bun run typecheck`：通过。
- 最终 focused：`bun test src/integrations/notion src/gateway/gateway.feishu.test.ts src/gateway/channels/feishu`，78 通过。
- 全量：`OPENAI_API_KEY='' bun test --isolate`，636 通过。该次在最终的管理员
  issue 锁和过期提示小修前执行，小修后重新通过上述 focused 和类型检查。
- 原始 `bun test` 和 `bun test --isolate` 各有 15 个既有 controller 测试超时；
  原因是回答摘要读取本地真实模型密钥并调用模型。置空该密钥后 focused 诊断
  和额外全量运行通过；没有修改 controller 或放宽断言。
- `git diff --check`：通过。没有提交、发布、部署或搬运凭证。

## ECS 与后续边界

- 用户授权临时暂停 ECS 上同一机器人，使用本地 workbench 执行 Compose stop。
- 联调后本地授权测试进程已关闭，通过 workbench 启动 ECS 原有
  `dexter-gateway`，未更改 ECS 代码、配置或凭证。
- 授权、绑定和独立密钥仍仅在本地 private runtime / `.env`；不要提交它们。
- ECS 原版本不因此次本地测试而获得 Notion 管理能力。下一阶段需单独实现和
  验证 workbench 环境下的回调可达方式与容器接线，不能假定支持 SSH 的 `-L`。
- Agent 研究记录捕获和保存/查询业务工具仍未实现。
