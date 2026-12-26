# Thinkflow · 中文长文档工作区

一份手册可以写在一个页面内。左侧页面树管理文档，连续画布支持跨段选区，右侧大纲随正文标题更新。章节移动保留标题、段落、图表及其定位链接，整章可一次撤销。

[创作与演示](docs/features.md#创作与演示)支持把笔记按标题分页、在演示时标注、导出思维导图和生成文字海报。[操作手册](docs/features.md)还介绍了手机速记、表单统计、待办看板和周历、离线阅读、脚注与图片文字检索。常用命令见[个人写作与协作指南](docs/shortcuts.md)。

**本版固定使用 PostgreSQL 18.7。** 全新安装请使用独立的 Compose 项目和私有空目录。不要将其他 PostgreSQL 大版本的数据目录直接挂载到此镜像。已有 18.7 站点更新见[发布与更新](#发布与更新)。

[技术栈与系统架构](docs/tech-stack.md)介绍前后端技术选型、文档保存流程和 NAS 数据目录。

## 在 NAS 上开始使用

需要 Docker Engine 和 Compose v2。部署启动 `app`、`collaboration` 和 `postgres`，仅对外开放应用端口 **8923**。

### 单文件部署

将仓库根目录的 [compose.yaml](compose.yaml) 复制到 NAS 的私有空目录，例如 `/volume1/docker/thinkflow/`。在该目录执行 `chmod 600 compose.yaml`。**只编辑仓库外的私有副本**，直接在文件内填写数据库配置，无需另建 `.env`。

在 `services.app.environment` 和 `services.postgres.environment` 中，`DB_NAME`、`DB_USER` 和 `DB_PASSWORD` 必须逐项一致。库名和业务账号可保留默认值 `thinkflow` 和 `thinkflow_app`。

在私有终端运行三次 `openssl rand -hex 32`，分别生成业务密码、管理员密码和协作密钥。

1. 将第一个密码填入 **两处** `DB_PASSWORD`。
2. 将第二个密码只填入 `postgres` 的 `POSTGRES_PASSWORD`。
3. 将第三个值填入 `app` 和 `collaboration` **两处** `COLLAB_SECRET`，保留模板中的内网地址。

不要将填写后的文件提交到 Git 或公开分享。详见[数据库配置](docs/deploy.md#数据库配置)。如需指定附件和备份的文件归属，可设置 [`PUID` 和 `PGID`](docs/deploy.md#nas-账号映射)，默认均为 `1000`。

在私有目录中执行以下命令。

```sh
docker compose config --quiet
docker compose up -d --wait
docker compose logs app
```

在 **app** 日志中查看“Thinkflow 首次初始化码”。打开 `http://NAS的局域网IP:8923`，输入初始化码、账号和至少 12 个字符的密码即可创建管理员。请在可信网络中使用，跨公网访问应先[配置 HTTPS](docs/deploy.md#网络与存储)。

应用在启动时自动设置空目录权限，随后以非 root 账号运行。附件和备份分别存放在 `./data/app/assets` 和 `./data/app/backups`，数据库存放在 `./data/pgdata`。请妥善保管配置文件和 `data/`，整站备份不包含连接密码。如需更改备份位置或核对进程权限，见[目录与权限](docs/deploy.md#nas-目录与权限)。

默认使用 Docker Hub 的 [latest](https://hub.docker.com/r/tiger2896/new_level)、[collaboration](https://hub.docker.com/r/tiger2896/new_level/tags?name=collaboration) 与 [postgres-18.7](https://hub.docker.com/r/tiger2896/new_level/tags?name=postgres-18.7) 镜像。需要固定到某次发布或离线运行时，仍使用同一份模板，详见[发布与更新](#发布与更新)及[离线部署说明](docs/deploy.md#离线制作与导入)。

### 从源码构建

在源码根目录构建三个本地镜像。

```sh
docker build -t localhost/thinkflow:local .
docker build -t localhost/thinkflow:collaboration ./collaboration
docker build -t localhost/thinkflow:postgres-18.7 ./deploy/postgres
```

在上文的私有 `compose.yaml` 中，将 `app`、`collaboration` 和 `postgres` 的 `image` 分别改为上述本地镜像名，将三处 `pull_policy` 都改为 `never`。填好数据库配置和协作密钥后，在私有目录中运行 `docker compose up -d --wait`。修改源码后重新构建相应镜像，再在私有目录执行同一启动命令。

生产镜像使用 Debian Slim，内置 Go 可执行文件、前端静态资源和 PostgreSQL 18.7 客户端。协作容器使用 Node.js 24，以非 root 用户运行 Hocuspocus。需要在终端首次建号时可执行 `docker compose exec app thinkflow init admin`。

### 历史版本与备份

在“版本历史”点图钉可保护重要版本。打开“设置 → 历史版本保留”可预览清理数量和估算大小。**默认关闭自动清理**。默认规则为最近 24 小时保留全部，至第 30 天每小时保留最新一份，更早的每天保留最新一份。规则按账号生效，保留当前版本、重要版本和附件，跳过回收站。

手动清理需二次确认。开启自动清理前请完成[整站备份并导出](docs/deploy.md#3-创建第一次整站备份)。清理不可撤销，具体规则见[部署手册](docs/deploy.md#历史版本保留)。

在“设置 → 备份与恢复”可立即创建、校验整站备份，为指定备份查看导出与空卷恢复命令。每日自动备份默认关闭，可设置时间、时区和保留天数。成功或失败会在工作区提示。备份保留与历史版本保留相互独立。

## 发布与更新

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中，添加仓库变量 `DOCKERHUB_IMAGE`（格式为 `命名空间/仓库名`），以及仓库 Secrets `DOCKERHUB_USERNAME` 和 `DOCKERHUB_TOKEN`。使用已创建的 Docker Hub 镜像仓库，令牌需有该仓库的读取、推送权限。

向 `main` 推送服务代码、依赖、构建或发布配置变更时，**Docker Hub** 工作流会在测试通过后自动发布。Pull Request 只测试，只有发布作业能使用 Docker Hub 凭据。发布前会用根目录唯一的 `compose.yaml`、候选镜像和随机回环端口启动独立测试项目。可用 `python3 scripts/check_compose.py` 在本地复查模板。

### 哪些镜像需要构建

[镜像检查脚本](scripts/image_inputs.py)逐个核对服务。每个服务以当前已发布镜像的源码提交为比较起点，因此也能发现上次发布失败后尚未上线的改动。若新提交需要的镜像缺失或基础镜像摘要变化，会重建相应服务。三个镜像均无变化时仅验证原组合，不生成新版本。

| 镜像 | 触发构建的主要改动 | 固定来源标签 |
| --- | --- | --- |
| `app` | 前端、Go 后端、`migrations/` 数据库迁移、应用依赖、构建与发布工具 | `sha-<提交 SHA>` |
| `postgres` | `deploy/postgres/` 下的 Dockerfile、初始化 SQL、启动和健康检查脚本 | `postgres-18.7-sha-<提交 SHA>` |
| `collaboration` | `collaboration/` 下的服务代码、依赖及锁文件、Dockerfile | `collaboration-sha-<提交 SHA>` |

例如，仅修改网页且其他构建输入未变时，只构建 `app`。每个需要更新的镜像在 AMD64 和 ARM64 原生运行器上各构建一次。两个架构都会用新镜像和按摘要拉取的已有镜像启动三个服务，验证它们可以一起运行。全部测试通过后，发布作业校验双架构镜像摘要，将两个架构通过测试的镜像清单合并后推送，省去再次编译。

### 自动测试与手动运行

[分级测试规则](scripts/ci_plan.py)检查整次推送或合并的文件，准备发布时还会纳入上次成功发布以来的改动。混合改动取最高测试级别，合并各模块需要的浏览器套件。对比基准缺失时执行全量检查并暂停发布。需要镜像时，分级测试与 Compose 校验在同一台运行器上和只读镜像查询并行执行，全部成功后才能进入构建。

基础测试与 AMD64、ARM64 两个原生构建任务同时启动。AMD64 产物就绪后，浏览器回归和部署演练分别在两台运行器上开始，无需等待 ARM64。两组浏览器测试在同一台运行器上并行执行，每组使用独立的 Compose 项目、临时数据、端口和账号，分别核对通过的套件清单。发布必须等待基础测试、两个架构和三组验证全部通过，再并行下载两个架构的产物与三份 AMD64 测试记录，分目录核对发布计划和镜像摘要。

基础测试在同一台运行器上并行执行 Go 与前端检查。Go 检查先从生产 Dockerfile 提取 PostgreSQL 18.7 客户端和配套库，前端检查同时安装依赖并运行协作与应用测试。两边都成功才能继续发布。部署演练最多同时运行两项，优先启动等待真实定时器的测试。草稿恢复的临时项目在回环地址的 18080–18099 范围内分配端口，切换站点期间保留原地址。

两台验证机在准备 Node 和下载应用产物时，按固定摘要预拉取复用的数据库和协作镜像。预拉取失败时，在正式加载阶段重试，成功后仍逐个检查架构、版本和提交。两台验证机均从根锁文件安装 `playwright-core` 和 `fflate`。完整 npm 依赖缓存由基础测试任务管理。部分临时测试项目在启动宽限期内每秒探测一次应用和协作服务，沿用镜像中的健康检查命令、宽限期、超时与重试。ARM64 和 NAS 初始化、重建演练保留原始探测频率，部署模板无需调整。

| 变更 | 检查范围 |
| --- | --- |
| 仅文档 | 判断改动范围并记录耗时 |
| 仅 Compose 备注或模板校验代码 | 校验唯一模板、三个服务、权限、目录与凭据，运行模板回归测试 |
| 仅单元测试或独立前端浏览器测试 | 运行基础测试，涉及浏览器时加前端构建和浏览器检查，跳过镜像 |
| 普通界面 | 前端与协作测试、前端构建、双架构三服务验证、浏览器回归、NAS 初始化与重建，跳过独立的 Go 和 PostgreSQL 集成测试 |
| 编辑器、草稿、离线保存和版本恢复 | 在界面检查上增加草稿与整站恢复演练 |
| 服务端任务规划、片段、搜索 | 保留 Go 和数据库集成测试，按模块选测浏览器，搜索另加恢复演练 |
| 其他后端代码、数据库、协作、备份面板、部署、依赖和发布工作流 | 全部浏览器套件和完整部署演练，包括数据库初始化、NAS 权限、备份恢复与并发写入 |

仅对规则明确列出的模块缩小[浏览器套件](scripts/browser_suites.py)范围。例如思维导图变更会检查思维导图、大纲，以及每次都保留的工作区、保存安全、分享和实时协作。共享编辑器、全局样式和未列出的应用模块运行两组全部套件。只要本次需要重建 PostgreSQL 或协作镜像，就升级到完整检查。

在 Actions 运行摘要中查看测试级别 `tier`、后端检查 `backend`、浏览器套件 `suites`（`*` 表示全部）、备份触发方式 `backup` 和发布开关 `publish`。浏览器和部署任务分别记录每项耗时。浏览器日志的 `Browser timing` 行还分别记录两组首个套件的 Node 初始化、模块加载、Chromium 启动、测试执行和关闭耗时。`report` 列出各任务的最慢步骤、实际耗时、并行时间和累计运行器用时，并在首次尝试的 `main` 发布成功后，与近期成功发布对比并标注测试级别。实际耗时含调度等待，累计用时对每台运行器分别计时后求和。两项都统计到最后一项检查或发布完成，排除跳过的任务和仍在生成的报告自身。还会从最近 5 次成功推送中选取最多 3 次同级发布计算中位数，排除重跑和已知备份策略不同的全量检查。报告接口不可用时仍按测试结果决定发布。

每个架构的构建摘要列出 BuildKit 的缓存标记、各步骤耗时和有计时记录的最大下载层。下载时间包含在步骤内，不能重复相加。应用镜像构建只向 Go 阶段提供前端成品、Go 源文件和迁移目录。npm 下载包留在 BuildKit 缓存挂载中，新的运行器可能需要重新下载。缓存按架构隔离，日常发布只读构建缓存，避免把完整缓存导出计入每次发布。

仅调整测试不会发布镜像。涉及容器的端到端测试脚本变更仍运行全量检查。普通全量检查通过 `thinkflow backup-due` 触发到期备份，涉及调度入口、备份服务、迁移、部署配置或发布工作流时等待真实定时器。每周日北京时间 04:17 计划执行完整 CI 检查，包括定时备份与历史自动清理，不发布。

在 **Actions → Docker Hub → Run workflow** 中选择运行模式。

- `release` 在默认分支按需构建，完整测试通过后发布。需要在**尚未发布的新提交**上强制重建全部镜像时，勾选 `rebuild_all`。重试已发布的提交会沿用原有镜像，固定标签不会被覆盖。
- `full` 和每周定时检查都会构建全部镜像，仅测试。每周检查刷新默认分支的构建缓存。依赖或基础镜像发生变化时，也可在目标分支上手动运行 `full` 预热当前分支的缓存。其他分支写入的缓存不会用于 `main`。
- `editor` 和 `ui` 用于单独验证相应测试范围，均不发布。

**Compose validation** 仍可手动运行，也会在其他分支推送模板相关变更时运行。

### 如何复现一次发布

每次发布沿用递增的版本号。Git 标签（如 `v0.0.1`）标记本次发布的源码提交，Docker Hub 应用标签（如 `0.0.1`）指向本次选用的应用镜像。例如，仅更新协作服务时，新旧应用版本标签可以指向相同摘要。三个服务的常用标签 `latest`、`postgres-18.7`、`collaboration` 各自在对应镜像摘要改变时才更新。

固定来源标签中的 SHA 指向**该镜像实际构建时的提交**。复用镜像会保留原有标签和摘要，因此一次发布中的三个 SHA 可能不同。要复现完整组合，下载该次 Actions 运行的 `thinkflow-compose`。其中仅包含一份由根目录模板生成的 Compose 文件，三个 `image` 字段均按来源标签和摘要固定。已有站点可按 [NAS 升级说明](docs/deploy.md#5-升级与排查) 更新私有配置。

若发布中断，在该次运行中选择 **Re-run failed jobs**。工作流会核对已有镜像摘要，补齐未完成的标签。用于发布的临时镜像保留 3 天，过期后请重跑全部作业。重跑较旧提交时会保留新版的常用标签。版本与重试规则可用 `python3 -m unittest discover -s tests -p test_publish_image.py` 验证。

已有 PostgreSQL 18.7 站点请先完成[整站备份并导出](docs/deploy.md#3-创建第一次整站备份)。从双容器版本更新时，对照唯一的 [compose.yaml](compose.yaml) 补上协作服务、应用连接设置和依赖项，保留原项目名、数据库凭据及所有挂载路径。在原项目目录执行 `docker compose up -d --wait`。NAS 反向代理需要支持 `/api/live/socket` 的 WebSocket 升级。

## 免登录分享与协作

在右上角选择「… → 分享与协作」。新链接默认仅可阅读。**只有明确选择「允许读写」并创建或更换链接**，访客才能免登录编辑当前页、评论和提交表单。正文和表格逐字同步，可见参与者的彩色光标和选区，点击头像可以定位或跟随光标。只收集报名时，请在「允许读写」下勾选「仅允许提交表单」，再创建或更换链接。此时访客无法改动正文或评论。答卷只有作者可查和导出。链接可被转发，请仅发给可信的人。

[实时协作与断线恢复](docs/realtime.md) · [功能对照和权限范围](docs/wolai-feature-map.md) · [使用指南](docs/shortcuts.md#免登录协作)

## 编辑与数据

在正文段首输入 `/`，按一次 `↓` 选中「一级标题」，按回车开始写。也可以直接输入 `/h1` 后回车。点击侧栏底部「帮助」或按 `Ctrl + /` 打开快捷输入帮助，Mac 使用 `⌘ + /`。完整命令表和图示见[快捷输入与个人写作指南](docs/shortcuts.md)。

- 新建页面可选每日计划、读书笔记、操作手册或复用已有页面的已保存正文。输入 `[[` 查找并引用其他页面，按 `Ctrl + K` 搜索标题或正文。
- 用 `/toc` 或 `[toc]` 插入实时页面目录。右侧大纲可开启标题自动编号、长标题换行和直接子页面显示。

- 页名位于正文上方。段首输入 `/` 选择块，或通过块边缘的按钮插入。普通表格可以在移动设备横向阅读。
- 大纲中的“移动整章”移动当前标题至下一条同级或更高级标题前的全部块。块操作菜单可单独操作一个块。
- 服务端使用 Go 标准库 net/http、pgx、PostgreSQL 与不可变 JSONB 快照。保存和恢复历史时同时核对站点实例、基线版本和幂等键。普通页面用 IndexedDB 保留草稿。实时协作中尚未同步的输入仅保留在当前窗口。整站恢复后需要重新登录，来自其他实例或缺少实例标识的草稿需对照合并或另存。
- 普通页面只改动少量已有顶层段落时，浏览器会发送这些段落和原块 ID。跨页待办只发送目标 ID 和选中的字段。Go 在同一事务内核对版本、应用变更并保存完整历史。调整结构、嵌套编辑等情况仍提交整页。
- 如果此前的保存回执丢失，重试时会检查服务器最新版本。已有更新且本机没有新输入时显示最新正文，有新输入时保留草稿并提示对照。
- 连续选择多批文件时会依次上传。失败项可单独重试，后续文件继续处理。恢复回收站页面时优先使用原位置，遇到冲突时同级页面依次顺延。
- 最近图片优先显示最长边 320 像素的缩略图。Go 在鉴权后按需生成，缓存仅驻留内存。插入、放大、识别文字和导出仍使用原图。
- 在线导出已保存的多页资料包时，浏览器生成可阅读的 HTML，Go 核对页面和附件归属并流式打包。未保存的草稿、离线导出和超过请求上限的目录仍由浏览器打包，所选子页和附件需可读取。
- 整站备份包含已提交的正文和附件，排除登录会话。应用重启后会核对未完成的备份，找不到完整备份时请在“备份与恢复”中检查失败原因并手动补做。详见[部署与恢复说明](docs/deploy.md)。
- 编辑器使用 React、Tiptap 3 和 ProseMirror。列表和表格中的普通输入按段落记录草稿，结构变化按最终文档核对。大纲定位采用二分查找，保存提示独立订阅状态。
- 开发需要 Go 1.26、Node.js 24 和 PostgreSQL 18.7。执行 `npm ci` 后，`npm run build` 编译前端，`npm run build:app` 生成嵌入静态资源的 `thinkflow`。备份与恢复需要同版的 `pg_dump`、`pg_restore`。
- Linux 本地开发时设置独立数据库的 `DATABASE_URL` 和可读写的 `ASSET_DIR`、`BACKUP_DIR`。用 `npm start` 在 8923 端口运行 Go API，另开终端运行 `npm run dev`。离线刷新使用构建后的同源生产入口。
- 三元索引支持较长的中文子串，短查询保留子串匹配。重建块定位和搜索索引可运行 `docker compose exec app thinkflow reindex`。

以下历史验收记录针对重构前版本。首轮验收使用合成长文样本。实际测量、环境和仍待实机验证的项目见[验收记录](docs/verification.md)。原始[设计方案](中文长文档编辑器设计方案.md)保留设计背景，首版实际采用 PostgreSQL。

## 验收与复现

[P1 与 P2 云端验证记录](docs/p1-p2-verification.md)记录了旧版镜像体积、首屏资源、NAS 目录、备份故障模拟、离线加载的复测方法。

执行 `npm test` 运行编辑器和交换测试，`go test ./...` 运行 Go 测试。数据库测试需设置可创建临时数据库的独立 `TEST_DATABASE_URL`，未配置时跳过。检索计划实验另加 `RUN_SEARCH_PLAN=1`。前端构建后可运行 `node tests/e2e/editor-input.mjs` 验证中文输入法、表格局部编辑、离线重放和大纲定位。

所有里程碑共用上述 Compose 启动方式。以下浏览器测试会创建页面，请使用独立测试项目和账号；E2E_ORIGIN、E2E_USER、E2E_PASSWORD 从本机环境传入。E2E_PROJECT 须与运行中的测试 Compose 项目名一致。可通过 CHROMIUM_PATH 指定 Chromium 可执行文件。测试前运行 `npm ci`。

| 里程碑 | 实际执行的检查 | 复现入口 |
| --- | --- | --- |
| 个人写作和知识关联 | 段落引用、参考页、关系图、待办、表格、图片、图表、演示与资料包 | `node tests/e2e/knowledge.mjs`、`node tests/e2e/planner.mjs`、`node tests/e2e/reading-extras.mjs` |
| 实时协作 | 光标和选区、并发编辑、本地撤销、重连、恢复历史、撤销权限 | `npm --prefix collaboration test`、`node tests/e2e/realtime.mjs` |
| 编辑与保存 | 上传期间切换窄屏、分批上传重试、历史恢复后读取失败、冲突另存期间继续输入、旧回执重试 | `node tests/e2e/save-safety.mjs` 和 `node tests/e2e/upload-queue.mjs`。保存安全为必测项，上传队列按改动范围选测。用本地镜像复测可执行 `CHROMIUM_PATH=/usr/bin/chromium .github/scripts/smoke.sh localhost/thinkflow:local localhost/thinkflow:postgres-18.7 localhost/thinkflow:collaboration`，脚本会创建并清理独立测试项目。 |
| 个人写作 | 快捷命令和帮助、目录与标题编号、页面引用、模板复用、筛选及子页面跳转 | `node tests/e2e/contents.mjs` 和 `node tests/e2e/templates.mjs` |
| 整站恢复与草稿 | 同一地址切换到恢复站、旧登录失效、同号版本冲突、旧草稿人工合并 | `node tests/e2e/restored-draft.mjs`，使用独立的源站与恢复站 |
| 数据库初始化 | 缺失配置、特殊字符密码、中途退出、新站重启、普通账号与管理员认证 | `node tests/e2e/postgres-init.mjs localhost/thinkflow:postgres-18.7`，仅使用临时卷 |
| NAS 部署 | 空目录单文件启动、网页建号、手动与定时清理、重建容器、恢复重要版本和离线重试保护 | 预先加载三个本地镜像后执行 `E2E_WAIT_RETENTION=1 node tests/e2e/nas-compose.mjs`，脚本自行管理独立项目和账号 |
| NAS 目录权限 | 空目录初始化、非 root 运行、环境变量传入、上传附件与备份归属、权限异常 | `node tests/e2e/nas-permissions.mjs`，使用本地镜像，可用 `THINKFLOW_IMAGE`、`THINKFLOW_COLLABORATION_IMAGE` 和 `THINKFLOW_POSTGRES_IMAGE` 指定测试镜像 |
| 备份期间并发访问 | 真实备份、16 个排队的写请求、正文读取和健康检查 | `node tests/e2e/backup-concurrency.mjs`，脚本会启动并清理独立项目 |
| 备份与恢复 | 三容器启动、NAS 目录权限与非 root 进程、手动与定时备份、多标签通知确认、进程中断后补做、损坏检测、空目录恢复、拒绝覆盖 | `node tests/e2e/backup-compose.mjs`，在本机 Docker 守护进程和可绑定的临时目录中运行 |
| 按需加载与缓存 | 登录页资源、离线模块 | 构建后执行 `node tests/e2e/shell.mjs` |
| M0 可运行写作 | 登录、新建页面、写两个中文段落、更换应用容器后沿用原会话打开原版本 | `node tests/e2e/recreate.mjs` |
| M1 长文与页面树 | 创建子页、改名与原书签、移动页面、回收与恢复；真实浏览器中整章移动、撤销、跨块复制、斜杠菜单、手机大纲与长文测量 | `node tests/e2e/workspace.mjs`、`node tests/e2e/workflow.mjs` |
| M2 保存与检索 | 离线刷新、多标签冲突、响应丢失后的幂等重试、历史恢复、索引重建、中文短词与三字检索 | 设置具有建库权限的独立 PostgreSQL 测试连接 TEST_DATABASE_URL 后运行 `RUN_SEARCH_PLAN=1 go test -count=1 -v ./server` |
| M3 交换与运维 | Markdown 和 ZIP 下载/导入、30 张图校验、空卷还原、用旧书签打开恢复后的手册 | `node tests/e2e/exchange.mjs`、`node tests/e2e/restore-compose.mjs` |

格式保真范围、查询计划及缓存/性能实测可分别查阅[文档交换说明](docs/exchange.md)、[中文检索实验](docs/search-validation.md)和[浏览器验收报告](docs/verification.md)。
