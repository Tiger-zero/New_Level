# 简册 · 中文长文档工作区

一份手册可以写在一个页面内。左侧页面树管理文档，连续画布支持跨段选区，右侧大纲随正文标题更新。章节移动保留标题、段落、图表及其定位链接，整章可一次撤销。

## 在 NAS 上开始使用

需要 Docker Engine 和 Compose v2。新项目默认只运行简册和 PostgreSQL 17.6，只有主机的 **8923** 端口对外开放。无需创建 `.env`、指定项目名或填写数据库密码。

**本版采用全新安装。** 使用过 PostgreSQL 15 的实例请另建项目，使用空卷。不要将原数据库目录挂载到 17.6。原数据不会自动导入或删除。

### 单文件部署

将 [docker-compose.yml](https://raw.githubusercontent.com/Tiger-zero/New_Level/main/nas/docker-compose.yml) 保存到 NAS 的专用空目录，进入该目录执行以下命令。

```sh
docker compose up -d
```

首次启动后，在 NAS 管理器的 **app** 容器日志中查看“简册首次初始化码”，或执行 `docker compose logs app`。打开 `http://NAS的局域网IP:8923`，输入最新的初始化码、账号和至少 12 个字符的密码即可创建管理员并登录。本机可打开 [http://localhost:8923](http://localhost:8923)。请在可信网络中使用，跨公网访问应先[配置 HTTPS](docs/deploy.md#网络与存储)。

[在线配置](nas/docker-compose.yml) 会从 Docker Hub 自动拉取公开镜像 [tiger2896/new_level:latest](https://hub.docker.com/r/tiger2896/new_level) 和 [tiger2896/new_level:postgres-17.6](https://hub.docker.com/r/tiger2896/new_level/tags?name=postgres-17.6)，无需登录、导入镜像或下载源码。使用 NAS 容器管理器时，直接导入该 YAML 文件即可。

数据库镜像基于官方 `postgres:17.6-bookworm`，内置首次启动时的凭据生成和普通账号初始化。两个镜像都内置健康检查。默认持久化到四个 Docker 命名卷。需要自定义 NAS 目录时，请在第一次启动前按[目录与权限](docs/deploy.md#nas-目录与权限)修改映射。可选的 [Redis 大纲缓存](docs/deploy.md#2-首次写作和大纲缓存)独立配置，不影响默认启动。

其他版本可在对应的 GitHub Actions 发布记录中下载 `jiance-compose`。无网络的主机请改用[离线配置](deploy/docker-compose.yml)，并按[离线部署说明](docs/deploy.md#离线制作与导入)导入配套镜像。

### 从源码构建

在仓库根目录直接执行以下命令。首次启动时 Compose 会自动构建应用和数据库镜像，之后按上方步骤访问和建号。

```sh
docker compose up -d
```

修改源码后执行 `docker compose up -d --build`。生产镜像基于 Node.js 24 Slim，内置 PostgreSQL 17.6 客户端，应用使用非 root 账号运行。需要在终端首次建号时可执行 `docker compose exec app node server/cli.mjs init admin`。

### 历史版本与备份

在“版本历史”点图钉可保护重要版本。打开“设置 → 历史版本保留”可预览清理数量和估算大小。**新安装和升级后默认关闭自动清理**。默认规则为最近 24 小时保留全部，至第 30 天每小时保留最新一份，更早的每天保留最新一份。规则按账号生效，保留当前版本、重要版本和附件，跳过回收站。

手动清理需二次确认。开启自动清理前请完成[整站备份并导出](docs/deploy.md#3-创建第一次整站备份)。清理不可撤销，具体规则见[部署手册](docs/deploy.md#历史版本保留)。

在“设置 → 备份与恢复”可立即创建、校验整站备份，为指定备份查看导出与空卷恢复命令。每日自动备份默认关闭，可设置时间、时区和保留天数。成功或失败会在工作区提示。备份保留与历史版本保留相互独立。

## 发布与更新

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中，添加仓库变量 `DOCKERHUB_IMAGE`（格式为 `命名空间/仓库名`），以及仓库 Secrets `DOCKERHUB_USERNAME` 和 `DOCKERHUB_TOKEN`。使用已创建的 Docker Hub 镜像仓库，令牌需有该仓库的读取、推送权限。

向默认分支首次合入发布配置，以及之后推送应用代码、依赖或构建配置变更时，**Docker Hub** 工作流会构建并发布镜像。仅修改文档会跳过自动发布。Pull Request 会测试构建，Docker Hub 凭据仅供发布作业使用。也可在 **Actions → Docker Hub → Run workflow** 选择默认分支手动触发。

仅更新 `nas/` 时，独立的只读工作流会核对公开部署文件、源码与离线部署配置，并分别检查 Redis 叠加配置。这个工作流不会发布镜像。可在本地运行 `python3 scripts/check_compose.py` 复查。发布新镜像前，另用公开 NAS 文件的临时副本、候选镜像和随机回环端口启动独立项目。

应用的首个版本标签为 `0.00`，后续依次为 `0.0.1`、`0.0.2` 等。Git 标签 `v0.00`、`v0.0.1` 等指向对应源码。新提交发布成功时，固定版本、`sha-<完整提交 SHA>` 和 `latest` 指向同一个 amd64/arm64 镜像清单。中断后可在该次运行中选择 **Re-run failed jobs**，工作流会核对已有镜像摘要并补齐标签。较旧提交重跑时保留新版 `latest`。版本与重试规则可用 `python3 tests/test_publish_image.py` 验证。

数据库发布使用 `postgres-17.6` 和 `postgres-17.6-sha-<完整提交 SHA>` 两个标签。NAS 在线配置仅让应用跟随 `latest`。完成[备份](docs/deploy.md#5-升级与排查)后，在原项目目录执行 `docker compose up -d` 即可检查并拉取最新应用镜像。需要固定到某次提交时，可使用对应发布工作流生成的 `jiance-compose` 下载包。

## 编辑与数据

- 页名位于正文上方。段首输入 `/` 选择块，或通过块边缘的按钮插入。普通表格可以在移动设备横向阅读。
- 大纲中的“移动整章”移动当前标题至下一条同级或更高级标题前的全部块。块操作菜单可单独操作一个块。
- 服务端使用 Fastify、PostgreSQL 与不可变 JSONB 快照。保存和恢复历史时同时核对站点实例、基线版本和幂等键。浏览器用 IndexedDB 保留草稿。整站恢复后需要重新登录，来自旧站点或缺少实例标识的草稿需对照合并或另存。
- 如果此前的保存回执丢失，重试时会检查服务器最新版本。已有更新且本机没有新输入时显示最新正文，有新输入时保留草稿并提示对照。
- 连续选择多批文件时会依次上传。失败项可单独重试，后续文件继续处理。恢复回收站页面时优先使用原位置，遇到冲突时同级页面依次顺延。
- 整站备份包含已提交的正文和附件，排除登录会话。应用重启后会核对未完成的备份，找不到完整备份时请在“备份与恢复”中检查失败原因并手动补做。详见[部署与恢复说明](docs/deploy.md)。
- 开发对应 Node.js 24、React、TypeScript、Vite 与 Tiptap 3。安装依赖用 `npm ci`；类型检查和生产构建用 `npm run build`。在已准备的 PostgreSQL 开发库设置 `DATABASE_URL` 和可写的 `ASSET_DIR`，用 `npm start` 在 8923 端口运行 API，另开终端运行 `npm run dev`。离线刷新使用构建后的同源生产入口。
- 三元索引支持较长的中文子串，短查询保留子串匹配。重建块定位和搜索索引可运行 `docker compose exec app node server/cli.mjs reindex`。

首轮验收使用合成长文样本。实际测量、环境和仍待实机验证的项目见[验收记录](docs/verification.md)。原始[设计方案](中文长文档编辑器设计方案.md)保留设计背景，首版实际采用 PostgreSQL。

## 验收与复现

[P1 与 P2 云端验证记录](docs/p1-p2-verification.md)包含镜像体积、首屏资源、NAS 目录、备份故障模拟、离线加载与 Redis 切换的复测方法。

所有里程碑共用上述 Compose 启动方式。以下浏览器测试会创建页面，请使用独立测试项目和账号；E2E_ORIGIN、E2E_USER、E2E_PASSWORD 从本机环境传入。E2E_PROJECT 须与运行中的测试 Compose 项目名一致。可通过 CHROMIUM_PATH 指定 Chromium 可执行文件。测试前运行 `npm ci`。

| 里程碑 | 实际执行的检查 | 复现入口 |
| --- | --- | --- |
| 编辑与保存 | 上传期间切换窄屏、分批上传重试、历史恢复后读取失败、冲突另存期间继续输入、旧回执重试 | `node tests/e2e/save-safety.mjs` 和 `node tests/e2e/upload-queue.mjs`。在 x86-64 镜像发布前自动运行。用本地镜像复测可执行 `CHROMIUM_PATH=/usr/bin/chromium .github/scripts/smoke.sh localhost/jiance:local localhost/jiance:postgres-17.6`，脚本会创建并清理独立测试项目。 |
| 整站恢复与草稿 | 同一地址切换到恢复站、旧登录失效、同号版本冲突、旧草稿人工合并 | `node tests/e2e/restored-draft.mjs`，使用独立的源站与恢复站 |
| 数据库初始化 | 中途退出、旧卷重启、凭据缺失、数据库与业务账号校验 | `node tests/e2e/postgres-init.mjs localhost/jiance:postgres-17.6`，仅使用临时卷 |
| NAS 部署 | 空目录单文件启动、网页建号、手动与定时清理、重建容器、恢复重要版本和离线重试保护 | 预先加载两个本地镜像后执行 `E2E_WAIT_RETENTION=1 node tests/e2e/nas-compose.mjs`，脚本自行管理独立项目和账号 |
| 备份期间并发访问 | 真实备份、16 个排队的写请求、正文读取和健康检查 | `node tests/e2e/backup-concurrency.mjs`，脚本会启动并清理独立项目 |
| 备份与恢复 | 临时 NAS 目录、手动与定时备份、多标签通知确认、进程中断后补做、损坏检测、空卷恢复、拒绝覆盖 | `node tests/e2e/backup-compose.mjs`，在本机 Docker 守护进程和可绑定的临时目录中运行 |
| 按需加载与缓存 | 登录页资源、离线模块、Redis 关闭、开启、中断和重连 | 构建后执行 `node tests/e2e/shell.mjs`，预先加载 `redis:7-alpine` 后执行 `node tests/e2e/cache-compose.mjs` |
| M0 可运行写作 | 登录、新建页面、写两个中文段落、更换应用容器后沿用原会话打开原版本 | `node tests/e2e/recreate.mjs` |
| M1 长文与页面树 | 创建子页、改名与原书签、移动页面、回收与恢复；真实浏览器中整章移动、撤销、跨块复制、斜杠菜单、手机大纲与长文测量 | `node tests/e2e/workspace.mjs`、`node tests/e2e/workflow.mjs` |
| M2 保存与检索 | 离线刷新、多标签冲突、响应丢失后的幂等重试、历史恢复、索引重建、中文短词与三字检索 | 设置具有建库权限的独立 PostgreSQL 测试连接 TEST_DATABASE_URL 后运行 `npm test`、`node tests/db-search-plan.mjs` |
| M3 交换与运维 | Markdown 和 ZIP 下载/导入、30 张图校验、空卷还原、用旧书签打开恢复后的手册 | `node tests/e2e/exchange.mjs`、`node tests/e2e/restore-compose.mjs` |

格式保真范围、查询计划及缓存/性能实测可分别查阅[文档交换说明](docs/exchange.md)、[中文检索实验](docs/search-validation.md)和[浏览器验收报告](docs/verification.md)。
