# ECS Notion 个人绑定部署

日期：2026-11-17，Asia/Shanghai。用户授权部署并使用 Alibaba Cloud Client
端口转发完成 ECS 端的独立 OAuth；未授权 Git 提交、推送、标签或发布。

## 部署与验证

- 部署前 ECS 工作区干净，版本为 `98ac6da845ac054d73c77b79fefabe8a5183d21a`。
- 从本地 HEAD `a4c4ddde9bb45e373e8159ac39a26c2b2fa510d7` 加当前 Notion
  未提交实现生成完整源码快照；448 个文件逐一 SHA-256 校验。
- 包名 `notion-20261117-ecs01.tar.gz`，SHA-256：
  `af27733609db304a9e959eec5939d6af025dd2910958d316fdadaa53aad575ae`。
  不包含 `.git`、`.env`、`.dexter`、node_modules 或本地凭证。
- ECS 源码目录：`/home/eugene-krab/releases/notion-20261117-ecs01`。
- 新镜像：`dexter-gateway:notion-20261117-ecs01`，ID：
  `sha256:6f981b9319d42aeec015cac545c24ce78790e3222539978a94e347edb71006ef`。
  基于保留的 `dexter-gateway:local` 镜像，用 frozen lockfile 安装新增 MCP 依赖。
- ECS 原有 `.env` 已在服务器私有备份目录留存，正式密钥在 ECS 独立生成。
  不复制本地正式或 smoke 的密钥、token 或 SQLite。主机原 `.dexter` 继续挂载。
- 组合 `docker-compose.yml`、`docker-compose.notion.yml`、服务器生成的
  `docker-compose.ecs.yml`，项目名固定 `eugene-krab`。`.env` 从原主机文件引用。
- 生产容器已重建并运行，初次检查 restart=0；日志有 gateway running 和
  Feishu ws client ready，临时验证容器均已退出。
- 实际发布地址仅 `127.0.0.1:17893`。容器内显式监听 `0.0.0.0:17893`，
  不把容器端口仅绑定 loopback 后直接映射，也不开放主机公网监听。
- 经用户开启的阿里云客户端隧道，本机 `/` 返回预期 404；隔离验证容器的
  空 `/callback` 返回预期 400 和 no-store，证明请求到达真实 OAuth handler。

## 测试

- 本地 typecheck 通过，相关 83 测试通过；
  `OPENAI_API_KEY='' bun test --isolate`：641 通过。
- 新 Linux 镜像内 Notion 专项测试：43 通过，使用 384 MiB 内存限制和 CPU
  上限，未挂载正式状态或凭证。
- ECS 约 1.7 GiB 内存、无 swap；尝试容器全量编译/测试造成明显资源压力，
  未完成。TypeScript 的 `.bin/tsc` 入口还报告无法定位相对模块；直接编译器
  调用超时。清理已知临时验证容器后内存恢复，改用上述限额专项测试。
  不把容器全量验证记为通过，也不再在该小规格实例运行重型验证。
- 初始化新增安全复用：仅接受根页面内唯一同名数据库，校验机器标记、字段类型
  和“分析记录→关注股票”的真实 relation target；歧义、截断或不兼容即停止。
  不迁移旧本地研究索引或自动复制已有研究记录。

## 当前状态与维护

服务器端配对、浏览器 OAuth、原飞书私聊确认均已完成。初始化歧义修复后，已通过
容器重启及独立只读回查：绑定 enabled、setup complete、根页面完整可读，两个
数据库各有 9 个机器字段，relation target 正确；`/notion status` 返回
“Notion 已连接；数据库已初始化。”研究捕获和 Agent 业务工具仍未接入。

**当前活动版本为 `notion-20261117-ecs02`**，见下方修复记录；上方 ecs01 的
摘要保留为首次部署历史。维护时切换到 ecs02 目录，并使用其中全部三个 Compose
文件。ecs02 的 rollback.sh 回退到 ecs01；ecs01 的 rollback.sh 回退到最初旧版本。

维护此部署时从 release 目录运行三个 Compose 文件；不要只使用旧根目录 Compose，
否则会回到原镜像、源码挂载和无回调端口的配置。

回退命令（保留新 Notion 私有状态与密钥，不自动删除）：

```sh
/home/eugene-krab/releases/notion-20261117-ecs01/rollback.sh
```


## 初始化歧义修复与最终验收

- 用户确认后，服务返回 `initialization_ambiguous_databases`。只读检查发现
  根页面已有两组同名数据库，且原正则可能误取 `data-source-url` 属性。
- 添加真实属性布局和多库场景的失败回归测试，修复为精确匹配 `url` 属性。
  管理员现在可显式选择既有数据库；选择仍须符合根页面、机器标记、字段类型、
  relation target 与已完成操作记录，不能混用两组或指定根页面以外的库。
- 增加 `scripts/notion-personal-initialize.ts`：只修复已被原私聊确认、已连接且
  启用的相同 grant/root。已及时完成首次确认后可在事务过期后续接初始化；
  未确认、暂停、解绑或替换的绑定仍被拒绝，不绕过首次确认期限。
- 实际复用本地验收过的一组数据库，保留另一组；最终页面仍有 4 个研究数据库，
  未创建或删除远端数据库，未迁移旧研究索引。
- 修复验证：本地 focused 86、全量 644、typecheck 通过；新 Linux 镜像限额
  Notion 测试 46 通过。镜像重启后持久化授权可以直接回查 Notion。
- 修复包：`notion-20261117-ecs02.tar.gz`，450 文件逐一校验，SHA-256：
  `f833bb878240fea8c65cf356422a9b4067a9b980b022000c26ab1aeca06aa8e9`。
- 活动目录：`/home/eugene-krab/releases/notion-20261117-ecs02`；镜像
  `dexter-gateway:notion-20261117-ecs02`，ID：
  `sha256:9302f9f386d37216e959211a7877fed02ba88e9329e8c27a2bf0cbe7e67abde8`。
  沿用 ECS 原独立密钥和运行状态，不搬运本地凭证。重启后 running、restart=0。
- 当前绑定不再依赖电脑或隧道持续运行。重新授权时再开启同一端口转发。
