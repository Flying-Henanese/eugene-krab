# ECS 部署 Notion 工作台只读查询

2026-11-20，Asia/Shanghai。用户授权同步当前源码并重启 ECS 网关。

## 首次部署

- 上海 ECS 使用原 Compose 项目 `eugene-krab`。首版部署目录为
  `/home/eugene-krab/releases/notion-workspace-20261120-ecs01`，镜像为
  `dexter-gateway:notion-workspace-20261120-ecs01`，ID 为
  `sha256:eff744d1834d8a4ef7c7d99c1f057b714b587d680e75b526cd170645f0996330`。
- 源包来自 `a4c4ddde9bb45e373e8159ac39a26c2b2fa510d7` 和已验证工作区，
  455 个文件逐一核对 SHA-256。源码包 SHA-256 为
  `12184ffc69bde830edd74f77ff2c706301e7375231d6307d799b5d9907ed8a59`。
  包中排除了本地凭证和私有运行状态。
- 依赖清单及锁文件与 `notion-20261117-ecs02` 一致，新镜像继承原依赖，
  并使用新目录中的三份 Compose 文件。沿用服务器的 `.env` 和
  `/home/eugene-krab/.dexter` 挂载。首版回滚入口为该目录的
  `rollback.sh`，目标为 `notion-20261117-ecs02`。

## 验证

- 本地类型检查、差异检查和离线全量测试通过，共 654 项测试。
- ECS 新镜像在无网络及无生产挂载条件下，以 384 MiB 内存和 0.75 CPU
  运行 96 项 Notion 与飞书专项测试，全部通过。
- 网关于 11:28:54 重建启动。容器 running，restart=0，网关及飞书
  WebSocket 均就绪。Notion 回调端口映射至主机 loopback
  `127.0.0.1:17893`，空路径返回预期 HTTP 404。
- 首次实际回查发现来财的两个视图使用旧示例数据源，而 ECS 绑定了同根页面
  下的另一组同名表。目标表当时为空，旧库仅有合成记录。将两条虚构证券和
  四条示例分析复制到 ECS 已绑定的表，重接工作台的两个视图和复判关系，
  保留原示例并将旧视图收进备份页。服务器授权和数据源绑定沿用原配置。
- 用原 ECS 授权读取来财，通过工作台概览和青岚材料的复判查询。实际结果
  包含原判断、截止日和一条直接关联的季报证据，返回 `complete: true`。
  真实飞书自然语言请求尚待人工验收。

## 套餐限制修复

- 飞书用户报告 `tool_unavailable:query_data_sources`。通过同一份 ECS
  授权检测到 `get-tool-access` 报告 `query_data_sources: plan_required`，
  `fetch` 仍可读取绑定根页面。存量实现把行查询能力作为会话初始化前置条件，
  造成仅使用页面读取的概览也失败。
- 同一授权实测已保存视图支持分页。修复后，概览只依赖页面读取。工作台在
  rows 模式受套餐或额度限制时读取已验证的无筛选表格视图，然后在服务器
  应用相同业务条件。有界分页、来源校验和不完整状态保持生效。
- 本地类型检查与 656 项离线测试通过；ECS 无网络、不挂载生产数据的
  98 项专项测试通过。切换前后均用原 ECS 授权完整读取合成工作台，概览及
  两条动态均可读；同一复判问题只返回季报证据，原判断和截止日完整。
- 活动目录为 `/home/eugene-krab/releases/notion-workspace-20261120-ecs02`，
  镜像为 `dexter-gateway:notion-workspace-20261120-ecs02`，ID 为
  `sha256:4cd7f4239ba1d14d618f4392d06cba69045e2772fc49bea5e3a6462bd4411d5d`。
  源码包 456 个文件逐一校验，SHA-256 为
  `5c47eb60574e4f87ab115afc911d8d19d886243fc3c903a14e27098f5efb2479`。
- 网关于 12:37:15 重建启动，running、restart=0，飞书 WebSocket 就绪。
  主机回调仍映射至 `127.0.0.1:17893`。同一服务器环境和授权沿用。
  活动目录的 `rollback.sh` 可恢复 `notion-workspace-20261120-ecs01`。
- 修复后的验收证据覆盖网关就绪和真实 Notion 服务端读取。飞书自然语言
  端到端的成功结果仍待记录。
