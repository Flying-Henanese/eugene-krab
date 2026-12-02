# ECS 迁移回主目录部署记录

2026-12-02，Asia/Shanghai。用户授权将本地已验证的 Notion 归档与飞书私聊记忆改动提交并推送至 `origin/main`，同时将上海 ECS（`i-uf6isgy1aeg3ut4txhzc`）的线上部署从 `/home/eugene-krab/releases/notion-workspace-20261120-ecs02` 迁回主目录 `/home/eugene-krab`，并保留所有既有 `.env` 密钥与 `.dexter` 运行状态。

## 代码同步与镜像准备

- 本地提交并推送至 `origin/main`：`b50726de3d42a4188a2a21488a9d99b1dcb6e14c`。
- 本地提交前验证：`git diff --check`、`tsc --noEmit`、`tsc --noEmit -p tools/linter/tsconfig.json`、`bun tools/linter/runner.ts`（0 error，1 条既有 gitignored loop state 警告）及 `OPENAI_API_KEY='' bun test --isolate`（680 pass, 0 fail，98 个文件）均通过。
- ECS 主目录 `/home/eugene-krab` 执行 `git pull --ff-only origin main` 快进至 `b50726de3d42a4188a2a21488a9d99b1dcb6e14c`。
- 本地与 ECS 的 `bun.lock` SHA-256 均为 `ed0ed0ab3bd77e6bda68067b9524a82daeaccd0a6052e7c3a515198020adbb65`。基于保留的 `dexter-gateway:notion-workspace-20261120-ecs02`（`4cd7f4239ba1`）通过 `git archive` 临时暂存目录叠层更新源码与脚本，生成新镜像 `dexter-gateway:local`（ID：`sha256:a188e05aad3a914c8510a7c2ed291f344134d43aee60e019e4d588cd059259ee`）；旧 `dexter-gateway:local` 保留为 `dexter-gateway:local-pre-20261202`，`/home/eugene-krab/releases/notion-workspace-20261120-ecs02` 保持原样作为回滚备份。

## ECS 限额 Linux 专项验证

- 首次将 14 个测试文件合并以 `--isolate` 在单个 `--network none --memory 384m --cpus 0.75` 容器内运行，因 `agent-runner.memory.test.ts` 嵌套拉起子进程且 cgroup 内存/CPU 受限触发超时与退出码 137（OOM）。
- 改为在相同 `--network none --memory 384m --cpus 0.75 -e OPENAI_API_KEY=''` 限额下分三批顺序执行（`--timeout 20000`）：
  1. Notion 套件（`src/integrations/notion`）：60 pass，0 fail，7 个文件。
  2. 飞书网关与通道套件（`src/gateway/gateway.feishu.test.ts src/gateway/channels/feishu`）：43 pass，0 fail，8 个文件。
  3. 飞书私聊记忆套件（`-e EUGENE_MEMORY_TEST_CHILD=1`，直接由新容器本身提供进程隔离运行 `src/gateway/agent-runner.memory.test.ts`）：7 pass，0 fail，1 个文件。

## 主目录 Compose 配置与切换验收

- 在宿主机 `/home/eugene-krab/.env` 保留全部既有 19 项配置原样不变的基础上，追加 `COMPOSE_PROJECT_NAME=eugene-krab` 与 `COMPOSE_FILE=docker-compose.yml:docker-compose.notion.yml`。
- `cd /home/eugene-krab && docker compose config` 解析结果为项目名 `eugene-krab`、镜像 `dexter-gateway:local`、挂载 `/home/eugene-krab/src`、`/home/eugene-krab/.dexter`、`/home/eugene-krab/gateway.example.json`（只读）、端口 `127.0.0.1:17893:17893`，且 `NOTION_OAUTH_BIND_HOST=0.0.0.0`、`NOTION_OAUTH_LISTEN_PORT=17893`。
- 执行 `cd /home/eugene-krab && docker compose up -d --no-build --force-recreate dexter-gateway` 完成切换并删除临时 `.env` 备份。
- 切换后实测：
  - 容器 `dexter-gateway`（`sha256:a188e05aad3a914c8510a7c2ed291f344134d43aee60e019e4d588cd059259ee`）状态 `running`、`restart=0`；`http://127.0.0.1:17893/` 返回预期 `404`。
  - 网关日志显示 `Dexter gateway running` 与 `ws client ready`；调试日志显示 `[cron] runner started (1 enabled jobs)`。
  - 容器内确认 `OPENAI_BASE_URL=https://api.siliconflow.cn/v1` 与 `.dexter/settings.json`（`BAAI/bge-m3`）生效，实时嵌入测试返回 `1024` 维向量；`openNotionStore` 验证保留 1 个启用连接、1 个已确认授权、1 个工作台绑定及已登记调用方，且凭据解密正常。
- 边界说明：飞书私聊内 `/notion status`、工作台自然语言查询及研究归档写入的端到端人工消息验收待用户在飞书实测确认。
