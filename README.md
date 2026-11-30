# 简册 · 中文长文档工作区

一份手册可以写在一个页面内。左侧页面树管理文档，连续画布支持跨段选区，右侧大纲随正文标题更新。章节移动保留标题、段落、图表及其定位链接，整章可一次撤销。

## 在 NAS 上开始使用

### 拉取 Docker Hub 固定版本

准备支持 `!reset` 的 Docker Compose v2（已验证 v2.40.3），将 `compose.yaml`、`compose.image.yaml` 和 `.env.example` 放在 NAS 的项目目录中。已有部署请沿用原项目目录、Compose 项目名和 `.env` 中的卷映射。首次部署可执行 `cp -n .env.example .env`。在 `.env` 中填写以下设置，将镜像名替换为发布工作流使用的仓库，版本填 Docker Hub 已发布的标签。

```dotenv
COMPOSE_FILE=compose.yaml:compose.image.yaml
DOCKERHUB_IMAGE=your-namespace/your-repository
APP_VERSION=0.00
```

在项目目录运行以下命令。首次启动会生成数据库口令并执行版本化迁移。私有镜像仓库须先在 NAS 上以有拉取权限的账号执行 `docker login`。

```sh
docker compose pull
docker compose up -d --no-build --wait
# 仅在全新数据库创建第一个管理员
docker compose exec app node server/cli.mjs init admin
```

### 从源码构建

在仓库根目录使用 Docker Compose v2，保留示例中已注释的镜像部署选项。首次部署执行以下命令。

```sh
cp -n .env.example .env
docker compose up -d --build --wait
docker compose exec app node server/cli.mjs init admin
```

通过本机 8080 端口或已有的 HTTPS 反向代理登录。按终端提示设置密码，新建页面后写入正文。看到“已保存到服务器”即可创建第一次备份。

```sh
docker compose exec -T app node server/backup.mjs backup
```

默认只运行 app 和 PostgreSQL。需要缓存版本化章节大纲时运行 `docker compose --profile cache up -d`。浏览器离线刷新需要 HTTPS 或 localhost。部署文档包含域名、数据目录、备份导出和全新卷恢复命令。[中文部署手册](docs/deploy.md)

## 发布与更新

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中，添加仓库变量 `DOCKERHUB_IMAGE`（格式为 `命名空间/仓库名`），以及仓库 Secrets `DOCKERHUB_USERNAME` 和 `DOCKERHUB_TOKEN`。使用已创建的 Docker Hub 镜像仓库，令牌需有该仓库的读取、推送权限。

向默认分支首次合入发布配置，以及之后推送应用代码、依赖或构建配置变更时，**Docker Hub** 工作流会构建并发布镜像。仅修改文档会跳过自动发布。Pull Request 会测试构建，Docker Hub 凭据仅供发布作业使用。也可在 **Actions → Docker Hub → Run workflow** 选择默认分支手动触发。

首个版本标签为 `0.00`，后续依次为 `0.0.1`、`0.0.2` 等。Git 标签 `v0.00`、`v0.0.1` 等指向对应源码。新提交发布成功时，固定版本、`sha-<完整提交 SHA>` 和 `latest` 指向同一个 amd64/arm64 镜像清单。中断后可在该次运行中选择 **Re-run failed jobs**，工作流会核对已有镜像摘要并补齐标签。较旧提交重跑时保留新版 `latest`。版本与重试规则可用 `python3 tests/test_publish_image.py` 验证。

在 Actions 的发布结果和 Docker Hub 的 Tags 页核对版本后，将 NAS 的 `APP_VERSION` 固定为版本标签或完整 SHA 标签。现有实例的备份、换版命令及迁移说明见[中文部署手册](docs/deploy.md#5-升级与排查)。

## 编辑与数据

- 页名位于正文上方。段首输入 `/` 选择块，或通过块边缘的按钮插入。普通表格可以在移动设备横向阅读。
- 大纲中的“移动整章”移动当前标题至下一条同级或更高级标题前的全部块。块操作菜单可单独操作一个块。
- 服务端使用 Fastify、PostgreSQL 与不可变 JSONB 快照。提交携带基线版本和幂等键。并发写入遇到冲突时，本地保留草稿，可对照或另存。IndexedDB 存浏览器草稿；服务器备份包含已提交数据与哈希校验过的附件。
- 开发对应 Node.js 24、React、TypeScript、Vite 与 Tiptap 3。安装依赖用 `npm ci`；类型检查和生产构建用 `npm run build`。在已准备的 PostgreSQL 开发库设置 `DATABASE_URL` 和可写的 `ASSET_DIR`，用 `npm start` 运行 API，另开终端运行 `npm run dev`。离线刷新使用构建后的同源生产入口。
- 三元索引支持较长的中文子串，短查询保留子串匹配。重建块定位和搜索索引可运行 `docker compose exec app node server/cli.mjs reindex`。

首轮验收使用合成长文样本。实际测量、环境和仍待实机验证的项目见[验收记录](docs/verification.md)。原始[设计方案](中文长文档编辑器设计方案.md)保留设计背景，首版实际采用 PostgreSQL。

## 验收与复现

所有里程碑共用上述 Compose 启动方式。以下浏览器测试会创建页面，请使用独立测试项目和账号；E2E_ORIGIN、E2E_USER、E2E_PASSWORD 从本机环境传入。E2E_PROJECT 须与运行中的测试 Compose 项目名一致。可通过 CHROMIUM_PATH 指定 Chromium 可执行文件。测试前运行 `npm ci`。

| 里程碑 | 实际执行的检查 | 复现入口 |
| --- | --- | --- |
| M0 可运行写作 | 登录、新建页面、写两个中文段落、更换应用容器后沿用原会话打开原版本 | `node tests/e2e/recreate.mjs` |
| M1 长文与页面树 | 创建子页、改名与原书签、移动页面、回收与恢复；真实浏览器中整章移动、撤销、跨块复制、斜杠菜单、手机大纲与长文测量 | `node tests/e2e/workspace.mjs`、`node tests/e2e/workflow.mjs` |
| M2 保存与检索 | 离线刷新、多标签冲突、响应丢失后的幂等重试、历史恢复、索引重建、中文短词与三字检索 | 设置具有建库权限的独立 PostgreSQL 测试连接 TEST_DATABASE_URL 后运行 `npm test`、`node tests/db-search-plan.mjs` |
| M3 交换与运维 | Markdown 和 ZIP 下载/导入、30 张图校验、空卷还原、用旧书签打开恢复后的手册 | `node tests/e2e/exchange.mjs`、`node tests/e2e/restore-compose.mjs` |

格式保真范围、查询计划及缓存/性能实测可分别查阅[文档交换说明](docs/exchange.md)、[中文检索实验](docs/search-validation.md)和[浏览器验收报告](docs/verification.md)。
