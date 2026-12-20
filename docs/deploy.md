# NAS 部署、升级与第一次备份

需要 Docker Engine、Docker Compose v2 和可用的 TCP 端口 **8923**。本文以 Linux x86-64 为例。新安装不需要环境文件。

**首次部署 17.6 请使用新项目、空卷和独立目录。** 此次更新不兼容 PostgreSQL 15 的数据目录。已有实例需先释放 8923 端口，再用不同的项目名称启动新工作区。不要复用旧的数据库、凭据、附件或备份卷。

## 1. 初始化

### 单文件启动

将 [NAS 在线配置](https://raw.githubusercontent.com/Tiger-zero/New_Level/main/nas/docker-compose.yml) 保存为专用空目录中的 `docker-compose.yml`。此文件使用公开的 `tiger2896/new_level:latest` 和 `tiger2896/new_level:postgres-17.6`，每次执行 `docker compose up -d` 都会向 Docker Hub 检查最新的应用镜像，数据库固定为 PostgreSQL 17.6。离线安装请使用下节的配套文件。使用 NAS 容器管理器时，导入该文件并启动项目即可。命令行在该文件所在目录执行以下命令。

```sh
docker compose up -d
```

首次启动后，按[首个管理员](#首个管理员)的说明查看初始化码并在网页建号。可用 `docker compose ps` 检查启动进度，两个服务均显示 healthy 后即可访问。默认项目名取自目录名，后续请在原目录执行命令。不要随意改名或移动目录，否则 Compose 可能创建另一组空卷。

### 离线制作与导入

在可联网的 x86-64 Linux 主机上进入源码根目录，使用与 NAS 匹配的镜像架构。仓库中的 [docker-compose.yml](../deploy/docker-compose.yml) 已固定本地应用镜像名。需要自行制作包时执行以下命令。

```sh
docker build -t localhost/jiance:local .
docker build -t localhost/jiance:postgres-17.6 ./deploy/postgres
docker image save localhost/jiance:local localhost/jiance:postgres-17.6 | gzip > jiance-linux-amd64.tar.gz
```

将镜像包及对应的单文件配置复制到 NAS 的独立目录。若有配套的 `SHA256SUMS`，先执行 `sha256sum -c SHA256SUMS`。再执行 `docker load -i jiance-linux-amd64.tar.gz` 并按上节启动。默认配置使用本地已有镜像，镜像包和配置的标签须一致。

直接从源码启动见 [README](../README.md#从源码构建)。如构建网络使用自有 HTTPS 代理 CA，可先运行 `docker build --target dependencies --secret id=npm_ca,src=/etc/ssl/certs/ca-certificates.crt .`，将路径改成已信任的 CA 文件。

### NAS 目录与权限

数据库镜像以官方 `postgres:17.6-bookworm` 为基础，将凭据生成和初始化 SQL 内置到镜像。应用镜像内的 `pg_dump` 和 `pg_restore` 取自同一版本。健康检查由两个镜像各自提供，NAS 不需要挂载任何脚本。

默认命名卷无需手工创建目录。首启会生成两组随机数据库凭据，应用使用普通的 longdoc 账号，无法读取数据库超级用户的密码。应用与数据库重建时必须保留同一组卷。

首次初始化时，镜像在 `db-auth` 记录安装标识。业务账号和库所有权设置提交后，镜像才会将匹配的完成标识写入 `pgdata`。每次健康检查都使用应用账号通过 TCP 连接业务库并查询库所有权。已有的无标识 PostgreSQL 17.6 卷仍可使用，必须通过同一项连接检查。

出现“初始化中断”、卷不匹配或数据库持续不健康时，先检查 `docker compose logs --tail=100 postgres` 并核对原卷。不要手工写入完成标识或删除凭据。首次安装可换一个独立项目名用空卷重试，已有数据应保留原卷并先查明原因。

| 命名卷 | 容器内用途 | 可选的 NAS 目录映射示例 |
| --- | --- | --- |
| `pgdata` | PostgreSQL 数据 | `./data/pgdata:/var/lib/postgresql/data` |
| `assets` | 文档附件 | `./data/assets:/data/assets` |
| `backups` | 整站备份 | `./backups:/backups` |
| `db-auth` | 数据库凭据 | 保留该命名卷和应用只读挂载 |

仅在需要宿主机文件夹时，将对应服务 `volumes` 下的挂载行替换为上表示例。相对路径以主 Compose 文件所在目录为准，也可直接使用专用绝对路径。**只给全新部署使用空目录，修改路径不会自动搬迁任何数据。** PostgreSQL 使用本地磁盘，交给数据库入口程序管理权限，避免共享网络文件系统。

如果绑定附件或备份目录，在第一次启动前执行以下命令，或通过 NAS 管理器给容器内 UID/GID 1000:1000 授予这两个目录的读写权限。

```sh
docker compose run --rm --no-deps -T --user 0:0 app node deploy/prepare-data.mjs
```

准备程序只修改空的附件和备份目录，设为 0700，然后切换到应用账号检查读写权限。已有数据只检查，绝不递归改权限。rootless Docker 需注意 UID/GID 映射。

### 首个管理员

1. 在 NAS 管理器查看 **app** 容器日志，或执行 `docker compose logs app` 查看最新的“简册首次初始化码”。初始化前每次重启会更新初始化码，请限制日志访问权限。
2. 在可信局域网访问 `http://NAS的局域网IP:8923`，主机本地可打开 [http://localhost:8923](http://localhost:8923)。
3. 填写最新的初始化码、账号及两次密码。密码至少 12 个字符。创建成功后自动登录，初始化码失效。已有账号的实例直接登录。

也可以在首次建号前执行 `docker compose exec app node server/cli.mjs init admin`。网页和命令行共用一次性初始化状态。

### 网络与存储

- 映射 `8923:8080` 在主机所有接口监听。容器内部仍使用 8080。PostgreSQL 和可选 Redis 仅在内部网络使用。不要将明文 HTTP 端口直接映射到公网。防火墙请仅放行可信网段。
- 局域网 HTTP 可登录、写作和保存。浏览器离线刷新和图文 ZIP 校验需要 HTTPS 或 localhost。请勿通过不可信网络传输初始化码、密码和文档。
- 同机 HTTPS 反代可将映射改为 `127.0.0.1:8923:8080`，转发到 `http://127.0.0.1:8923`，保留 Host 并按附件大小配置请求上限。为让应用匹配 HTTPS 来源并设置安全 Cookie，在 `app` 下直接填写固定来源，域名换成实际值，再运行 `docker compose up -d`。仅反代部署需要此项。

  ```yaml
  environment:
    APP_ORIGIN: https://docs.example.com
  ```
- 容器化反代可接入项目的 `web` 网络并转发到 `app:8080`。不要将反代接入存储网络。

## 2. 首次写作和大纲缓存

新建页面并输入两段正文，等待界面提示已保存。执行 `docker compose up -d --force-recreate --no-deps app`，重新登录并打开原页，核对正文和标题。

默认只运行简册和 PostgreSQL，大纲直接从正文生成。需要缓存时，将 [compose.cache.yaml](../deploy/compose.cache.yaml) 复制到主配置所在目录，按下表命名，随后照常运行 `docker compose up -d`。Compose 会自动合并该文件。离线部署请提前导入 `redis:7-alpine`。

| 当前主文件 | 可选缓存文件名 |
| --- | --- |
| `docker-compose.yml` | `docker-compose.override.yml` |
| `compose.yaml` | `compose.override.yaml` |

Redis 按页面和版本缓存大纲 10 分钟，不对外发布端口。中断时应用直接读取正文，恢复后自动重连。停用时先运行 `docker compose stop redis` 和 `docker compose rm -f redis`，移走缓存文件，再执行 `docker compose up -d`。仅移除这里创建的缓存服务。

浏览器按需加载编辑器、导入导出、版本和备份面板。在 HTTPS 或 localhost 环境下，登录后会后台缓存离线用的静态模块。首次使用请在线打开要编辑的文档并等待缓存完成。

### 历史版本保留

新安装和从旧版升级的账号默认保留全部历史，自动清理关闭。在“版本历史”点图钉可标记重要版本，再次点击可取消保护。列表每次加载 50 条。恢复操作会生成一个新版本。

在“设置 → 历史版本保留”或“版本历史 → 保留设置”调整两个时间范围。规则覆盖当前账号下所有正常页面，每页单独计算。时间按 UTC 的整点和自然日分组，同一时刻的版本取版本号最大的一份。

| 默认范围 | 普通版本保留规则 |
| --- | --- |
| 最近 24 小时 | 保留全部 |
| 超过 24 小时至 30 天 | 每小时保留最新一份 |
| 超过 30 天 | 每天保留最新一份 |

完整保留时间可设为 1 至 720 小时，按小时保留的截止时间可设为 1 至 365 天，且不能短于完整保留时间。当前版本、重要版本始终保留，回收站页面不参与。清理仅移除选中的历史快照和对应的附件引用，保留附件文件。历史序号出现间隔属于正常情况。

- **先备份**。清理不可撤销。请按第 3 节备份并导出。恢复已开启自动清理的备份后，规则会随账号恢复，到期时将继续执行。
- **预览**。预览仅统计数量和正文存储大小，不修改数据。实际数量以执行时为准。PostgreSQL 可以复用空间，宿主机看到的文件大小可能不会立即下降。
- **手动执行**。保存要使用的规则，保持自动清理关闭，选择“预览清理 → 立即清理 → 确认清理”。
- **定时执行**。打开自动清理，预览后选择“确认开启自动清理”。应用每分钟检查到期任务，首次或规则变更后可能在一分钟内执行，之后每小时一次。关闭开关后需保存设置。

## 3. 创建第一次整站备份

### 网页管理和定时备份

进入“设置 → 备份与恢复”。首次建立的管理员可创建和校验整站备份，查看记录与恢复指引。单账号旧库升级后沿用原账号。旧库若已有多个账号，系统不会自行指定管理员，仍可在宿主机按下方命令备份与校验。

- 选择“立即备份”，完成后选择记录的“校验”。校验会重新计算清单、数据库归档及附件的哈希。请定期用独立环境演练恢复。
- 每日计划默认关闭，预设上海时区 03:00，保留 7 天。可调整 IANA 时区、每天的执行时间和 1 至 365 天的保留期限。服务在启动时和每分钟检查一次。错过当日计划时会自动补做一次。
- 开始备份时，面板显示“备份进行中”。若进程中断，下次检查会校验已经发布的目录。完整且来源匹配的备份会补登记为成功，其他情况会提示中断。检查剩余空间、权限和附件后，可点“立即备份”补做。当天不会反复自动重试，补登记和手动补做都不会触发过期清理。
- 工作区在打开、返回标签页和在线期间定期检查任务结果。请在“备份与恢复”里核对最近任务的结果。系统不会外发邮件或消息。
- 新自动备份通过读回校验后，才会清理本实例已到期且有成功记录、清单和文件均校验通过的自动备份。手动备份、旧格式、其他实例、损坏或含未知文件的目录会保留。请另存重要备份至独立设备，留意磁盘余量。

### 命令行与导出

先让需要保留的浏览器草稿同步到服务器。确认备份盘有足够空间容纳数据库导出、全部独立附件。下列命令输出的最后一行是备份目录名。

```sh
docker compose exec -T app node server/backup.mjs backup
```

命令在 PostgreSQL 上排队获得独占维护锁。已经持共享锁的写入先完成，此后新的正文保存、附件提交等写操作等候锁释放；读操作可继续。随后用 pg_dump 的一致性快照导出数据库，从同一快照选取全部附件哈希，逐个复制并校验，最后才公开完整的备份目录。备份进程退出时连接释放锁。中断留下的 .incomplete-* 目录不会当作可恢复备份。

将一份完整目录复制到独立磁盘或电脑。保管好其中的私有文档与账号口令散列。

```sh
# 将两处“实际备份目录名”替换为上一步输出的目录名
docker compose exec -T app node server/backup.mjs verify 实际备份目录名
mkdir -p ./backup-export
docker compose cp app:/backups/实际备份目录名 ./backup-export/
```

新版备份包含 database.dump、manifest.json、manifest.sha256 和内容寻址的附件文件。请复制整个备份目录。新版支持校验和恢复旧格式。新格式请使用创建备份时的版本或兼容的新版本恢复。浏览器尚未提交的草稿需在原浏览器保留或导出。

## 4. 恢复到另一台服务器或新的独立项目

网页的“恢复指引”提供所选备份对应的命令。恢复仅允许使用空数据库和空附件卷。恢复成功后保留计划参数、更换备份实例标识并关闭自动备份。核实目标存储后可重新启用。历史版本清理沿用原账号保存的规则。

新备份排除登录会话数据。恢复旧备份时也会清空会话，所有用户都需重新登录。若数据库导入后会话清理、附件核对或站点标识更新未完成，应用会拒绝启动。请保留现场、检查日志，修复原因后使用新项目和空卷重新恢复。

切回原站点地址后，如果浏览器提示核对草稿，请点“查看两个版本”。左侧保留本机草稿，右侧是恢复站的正文。可编辑右侧后选择“采用合并稿并保存”，或将草稿另存为新页。即使两个站点的页号和版本号相同，也不会自动提交旧草稿。升级前未记录实例标识的草稿同样需要核对。

在目标主机的独立空目录准备与来源匹配的应用镜像、PostgreSQL 主版本和默认单文件配置，放入含完整备份的 `backup-export` 目录。**检查目标项目名从未使用，保留默认命名卷，不要挂载原数据目录。** 若原项目仍在同一主机运行，先将目标文件的映射从 `8923:8080` 改为 `127.0.0.1:18923:8080`，避免端口冲突。

先只启动数据库。不要提前启动应用，否则自动迁移会导致目标库非空。以下示例使用独立项目 `longdoc-restore`。请把“实际备份目录名”换成第 3 节导出的完整目录名。

```sh
docker compose -p longdoc-restore up -d --wait postgres
docker compose -p longdoc-restore run --rm --no-deps \
  -v "$PWD/backup-export:/backups:ro" \
  app node server/backup.mjs restore 实际备份目录名
```

仅在恢复成功后执行以下命令，之后管理此恢复项目时继续使用相同项目名。

```sh
docker compose -p longdoc-restore up -d --wait
```

备份目录须允许容器内 UID 1000 读取。restore 校验数据库文件和全部附件，拒绝非空数据库或附件目录，再用 pg_restore 的单一事务导入。只使用可信来源的备份。用原账号登录，核对当前正文与历史、回收站、图片、原页 ID 和章节锚点，验证检索和跳转。索引随数据库还原。需要重建索引时可执行 `docker compose -p longdoc-restore exec app node server/cli.mjs reindex`。

同机演练时在主机本地打开 [http://localhost:18923](http://localhost:18923)。切换域名前先配置 HTTPS 来源、核对反代上游，再逐项复查。验证完成前保留原站与原卷。

## 5. 升级与排查

### PostgreSQL 17.6 项目的日常更新

先等待浏览器草稿同步，按第 3 节完成整站备份并导出。保留原项目名和四个卷的映射。在原目录运行以下命令。在线配置的应用服务使用 `latest` 和 `pull_policy: always`，每次启动都检查应用更新，运行中的容器不会自行切换版本。离线安装需先导入配套镜像。

```sh
docker compose up -d --wait
docker compose ps
curl -fsS http://127.0.0.1:8923/api/health
```

数据库使用独立的 `postgres-17.6` 标签。若要在保持 17.6 版本的前提下更新数据库镜像中的启动脚本，先运行 `docker compose pull postgres`。临时无法访问 Docker Hub 时，可用 `docker compose up -d --pull never` 启动已有本地镜像。需要固定应用和数据库镜像时，使用对应发布工作流生成的 `jiance-compose` 文件包。

若日志提示主版本不兼容，停止该项目并确认挂载路径。若提示缺少数据库凭据，请核对原 `db-auth` 卷。不要修改 `PG_VERSION` 或手动重置凭据。已有工作区意外出现创建管理员页面时，请先检查是否连接了空库。

源码部署在检出新版本后执行 `docker compose up -d --build --wait`。应用启动时按顺序应用尚未登记的数据库迁移。用原账号登录，复查已有页面、历史版本和图片。若需回退，用旧镜像与升级前的备份恢复到新项目，核对后切换反代。

升级后请刷新已打开的编辑器。自行调用 API 的客户端应在创建或读取页面时保存返回的 `instanceId`，提交正文及恢复历史时将当时的值作为 `baseInstanceId` 与 `baseVersion`、`key` 一起发送。标识缺失或不匹配会返回 HTTP 409。应先对照服务器正文，不可直接将新标识填入旧请求重试。

**日常更新请勿执行 `docker compose down -v`，该命令会删除项目命名卷。** 备份期间写入可能延迟。遇到保存失败请保留本地草稿，检查 `docker compose ps`、`docker compose logs --tail=100 app postgres`、磁盘和反代状态。若显示端口占用，请先检查主机上的 8923 端口。

开发者可在有 Docker、Node、仓库依赖和 Chromium 的 Linux 主机运行 `node tests/e2e/restore-compose.mjs`。该演练在两个独立临时项目间恢复合成的 5 万字、100 个标题和 30 张图片，验证旧书签跳转后清理测试项目。
