# NAS 部署、升级与第一次备份

需要 Docker Engine、Docker Compose v2 和可用的 TCP 端口 **8923**。本文以 Linux x86-64 为例。支持在 NAS 项目中直接填写环境变量，也可使用同目录的 `.env` 文件。

**本版固定使用 PostgreSQL 18.7，只支持全新安装。** 使用未用过的 Compose 项目名、空卷和独立空目录，切勿挂载旧版数据库、密钥、附件或备份。下文的更新和恢复步骤仅适用于本版创建的站点。

## 1. 初始化

### 单文件启动

新安装推荐[本地目录版](../nas/local/docker-compose.yml)。把这一个文件保存为 `/volume1/docker/thinkflow/docker-compose.yml`，也可以选择其他私有空目录。在该目录启动项目，或将 NAS 容器管理器的项目路径设为该目录。子目录会自动创建。应用的文件系统账号默认为 `1000:1000`，如需调整，启动前请先查看 [NAS 账号映射](#nas-账号映射)。

也可选择 [Docker 命名卷版](../nas/docker-compose.yml)。两种配置都从 Docker Hub 拉取 `tiger2896/new_level:latest` 和 `tiger2896/new_level:postgres-18.7`。每次执行 `docker compose up -d` 都会检查这两个标签的更新。

### 数据库环境变量

在 NAS 的 **Compose 项目环境变量** 中设置以下四项。每项只填一次，保留模板中的变量引用。只在已创建的单个容器里设置变量，无法供 Compose 在启动前读取。

| 变量 | 填写内容 | 哪些容器能读取 |
| --- | --- | --- |
| `DB_NAME` | 业务库名，例如 `thinkflow` | app、postgres |
| `DB_USER` | 普通业务账号，例如 `thinkflow_app` | app、postgres |
| `DB_PASSWORD` | 业务账号的强密码 | app、postgres |
| `POSTGRES_PASSWORD` | 数据库管理员 `postgres` 的另一组强密码 | 仅 postgres |

库名和业务用户名使用 1 至 63 个英文字母、数字、下划线或短横线，以字母或下划线开头。避开 `postgres`、`template0`、`template1`、`pg_` 前缀以及角色名 `public` 和 `none`。两组密码须不同，使用非空的单行原文，无需 URL 编码。建议用密码管理器分别生成和保存。应用通过内部网络连接 `postgres:5432`。网页管理员在首次打开站点时单独创建。

使用终端时，可在项目目录新建仅自己可读写的 `.env`，例如使用以下格式。**填好两个空引号内的密码后再启动**。单引号可保留 `$`、`#` 等字符。NAS 管理器的变量输入框直接填写原值，不加外层引号。终端导出的同名变量优先于 `.env`。

```dotenv
DB_NAME=thinkflow
DB_USER=thinkflow_app
DB_PASSWORD=''
POSTGRES_PASSWORD=''
```

若 NAS 只支持编辑单个 YAML 文件，可在私有副本的 `x-database` 中直接填写三项业务配置，在 `postgres.environment` 中填写独立的 `POSTGRES_PASSWORD`。用引号包住值，密码中的每个 `$` 写作 `$$`。这会把密码保存在本地配置中，覆盖同名项目变量，请勿分享该文件。

请限制 Docker 管理权限。如使用 `.env`，执行 `chmod 600 .env` 并避免提交或公开该文件。Docker 管理员可以查看容器环境变量，`docker compose config` 和 `docker inspect` 的完整输出也可能包含明文密码。只检查配置可用 `docker compose config --quiet`。缺少必填变量或值为空时，Compose 会提示变量名。

在项目目录启动服务。

```sh
docker compose up -d
```

默认只创建两个容器。通过 `docker compose ps -a` 查看状态。等 `postgres` 和 `app` 都显示 `healthy` 后，按[首个管理员](#首个管理员)的说明在网页建号。

### 离线制作与导入

在可联网的 x86-64 Linux 主机上进入源码根目录，使用与 NAS 匹配的镜像架构。仓库中的 [docker-compose.yml](../deploy/docker-compose.yml) 已固定本地应用镜像名。需要自行制作包时执行以下命令。

```sh
docker build -t localhost/thinkflow:local .
docker build -t localhost/thinkflow:postgres-18.7 ./deploy/postgres
docker image save localhost/thinkflow:local localhost/thinkflow:postgres-18.7 | gzip > thinkflow-linux-amd64.tar.gz
```

将镜像包及对应的单文件配置复制到 NAS 的独立目录。若有配套的 `SHA256SUMS`，先执行 `sha256sum -c SHA256SUMS`。再执行 `docker load -i thinkflow-linux-amd64.tar.gz` 并按上节启动。默认配置使用本地已有镜像，镜像包和配置的标签须一致。

直接从源码启动见 [README](../README.md#从源码构建)。如构建网络使用自有 HTTPS 代理 CA，可运行 `docker build -t localhost/thinkflow:local --secret id=npm_ca,src=/etc/ssl/certs/ca-certificates.crt .`，将路径改成已信任的 CA 文件。

### NAS 目录与权限

目录版的相对路径以主 Compose 文件所在目录为准。**选择存放 YAML 的目录即可确定所有数据的位置。** 请使用 NAS 本地磁盘，限制整个项目目录的访问权限，避免公开共享或同步密钥。

| 目录版自动创建的路径 | 命名卷版对应卷 | 内容 |
| --- | --- | --- |
| `./data/pgdata` | `pgdata` | PostgreSQL 18.7 数据库 |
| `./data/app/assets` | `assets` | 文档附件 |
| `./data/app/backups` | `backups` | 整站备份 |

[PostgreSQL 18 官方镜像](https://github.com/docker-library/docs/blob/master/postgres/README.md#pgdata)将卷挂载到 `/var/lib/postgresql`，实际数据目录为 `/var/lib/postgresql/18/docker`。使用目录版时，对应的 NAS 路径是 `./data/pgdata/18/docker`。请保留整个 `pgdata` 挂载和默认 `PGDATA`，无需创建版本子目录。

如需核对运行版本和实际存储路径，可在项目目录执行以下命令。输出应为 `180007|/var/lib/postgresql/18/docker`。

```sh
docker compose exec -T postgres psql -XAt -U postgres -d postgres -c "SELECT current_setting('server_version_num'), current_setting('data_directory')"
```

若要把备份放到另一块硬盘，**第一次启动前**将 `./data/app/backups:/backups` 改为专用空目录的映射，例如 `/volume2/thinkflow-backups:/backups`。请保留右侧的容器路径。若 NAS 管理器不支持相对路径，将文件里的所有 `./data/` 统一替换成同一个专用绝对路径，例如 `/volume1/docker/thinkflow/data/`。

目录版由 Go 应用自动初始化权限。Compose 中的 `user: "0:0"` 用于启动阶段，仅保留 `CHOWN`、`SETGID` 和 `SETUID`，并禁止进程通过执行新程序获得额外权限。对附件和备份目录，只有空目录且所有者为 root 时才会将其交给应用账号并设为 `0700`。其他目录仅检查访问权限，不递归改动文件。

Go 进程在连接数据库和监听端口前切换到应用账号，默认 UID/GID 为 `1000:1000`。命名卷版直接以 `1000:1000` 启动。应用使用普通数据库账号，数据库管理员密码仅传给 PostgreSQL 容器。

#### NAS 账号映射

目录版使用 Compose 项目环境中的 `PUID` 和 `PGID` 指定容器内应用的用户 ID 和主组 ID。对应的配置为 `${PUID-1000}` 和 `${PGID-1000}`。只有未设置的项才取默认值 `1000`，显式空值或非法值会导致启动失败。保留启动设置 `user: "0:0"`，无需修改 PostgreSQL。

首次安装前可在 NAS 项目环境中填写两个数字。使用命令行时，可在当前终端导出变量，也可选用 Compose 同目录的 `.env` 文件。终端导出的值优先于 `.env`。例如，若 `id 用户名` 显示用户 ID 为 1026、主组 ID 为 100，可执行

```sh
export PUID=1026 PGID=100
docker compose up -d
```

- 请在后续部署中保留同样的设置。若只在终端导出，打开新终端后需要重新设置。若 NAS 管理器不支持变量替换，可直接把 `app.environment` 下两项的值改成带引号的数字。写死数字后，Compose 会忽略同名项目变量。
- 两项都须为正整数。不能用 `0`。目录版应用切换账号时会清空附加组。数据库目录由 PostgreSQL 容器独立管理。
- 修改环境变量后请重新执行 `docker compose up -d` 使配置生效。仅重启旧容器不会更新变量。已有目录和文件不会被递归改属，切换账号前请核对附件、备份目录及已有内容的访问权限。使用 rootless Docker 或用户命名空间时，宿主机显示的数字可能经过映射。

用以下命令核对运行中容器收到的配置、Go 主进程的身份和两个挂载目录的所有者。

```sh
docker compose exec -T app sh -c '
  printf "PUID=%s PGID=%s\n" "$PUID" "$PGID"
  grep -E "^(Uid|Gid|Groups|CapEff|NoNewPrivs):" /proc/1/status
  stat -c "%u:%g %n" /data/assets /backups
'
```

`Uid` 和 `Gid` 应分别与 `PUID` 和 `PGID` 一致，`CapEff` 为全零，`NoNewPrivs` 为 `1`。`docker compose exec app id -u` 只显示新命令的启动账号，目录版默认会显示 `0`。运行 `thinkflow` 管理命令时程序会自动切换账号。

#### 数据库凭据与存储路径

PostgreSQL 仅在首次使用空目录时按项目环境变量创建数据库和账号。初始化完成后只在数据库目录的标识文件中记录库名和业务用户名。健康检查验证两组账号的密码、业务库所有权和 PostgreSQL 版本。应用使用同一组业务凭据进行读写、备份和恢复。

**已有数据库不会随环境变量自动改名或重置密码。** 重建容器时保留原配置。若需要更换密码，请先在数据库中修改对应账号的密码，再同步更新项目环境变量并重新执行 `docker compose up -d`。出现“初始化中断”、标识不匹配或数据库持续不健康时，先检查原存储路径、首次使用的环境变量和 `docker compose logs --tail=100 postgres`。不要手写标识或删除原数据。

**切换模板或改路径不会自动搬迁数据。** 日常更新请使用原项目名、原文件和原存储路径。若要从命名卷切换到目录版，先完成[整站备份](#3-创建第一次整站备份)，再按第 4 节恢复到独立空目录。核对成功前保留原站及其数据。

### 首个管理员

1. 在 NAS 管理器查看 **app** 容器日志，或执行 `docker compose logs app` 查看最新的“Thinkflow 首次初始化码”。初始化前每次重启会更新初始化码，请限制日志访问权限。
2. 在可信局域网访问 `http://NAS的局域网IP:8923`，主机本地可打开 [http://localhost:8923](http://localhost:8923)。
3. 填写最新的初始化码、账号及两次密码。密码至少 12 个字符。创建成功后自动登录，初始化码失效。已有账号的实例直接登录。

也可以在首次建号前执行 `docker compose exec app thinkflow init admin`。网页和命令行共用一次性初始化状态。

### 网络与存储

- 映射 `8923:8080` 在主机所有接口监听。容器内部仍使用 8080。PostgreSQL 和可选 Redis 仅在内部网络使用。不要将明文 HTTP 端口直接映射到公网。防火墙请仅放行可信网段。
- 局域网 HTTP 可登录、写作和保存。浏览器离线刷新和图文 ZIP 校验需要 HTTPS 或 localhost。请勿通过不可信网络传输初始化码、密码和文档。
- 同机 HTTPS 反代可将映射改为 `127.0.0.1:8923:8080`，转发到 `http://127.0.0.1:8923`，保留 Host 并按附件大小配置请求上限。为让应用匹配 HTTPS 来源并设置安全 Cookie，在 `app.environment` 中追加 `APP_ORIGIN`，保留数据库变量及已有的 `PUID`、`PGID`。若原来使用 `environment: *database` 简写，将该行展开为下方写法。域名换成实际值，再运行 `docker compose up -d`。仅反代部署需要此项。

  ```yaml
  environment:
    <<: *database
    APP_ORIGIN: https://docs.example.com
  ```
- 容器化反代可接入项目的 `web` 网络并转发到 `app:8080`。不要将反代接入存储网络。

## 2. 首次写作和大纲缓存

新建页面并输入两段正文，等待界面提示已保存。执行 `docker compose up -d --force-recreate --no-deps app`，重新登录并打开原页，核对正文和标题。

默认只运行 Thinkflow 和 PostgreSQL，大纲直接从正文生成。需要缓存时，将 [compose.cache.yaml](../deploy/compose.cache.yaml) 复制到主配置所在目录，按下表命名，随后照常运行 `docker compose up -d`。Compose 会自动合并该文件。离线部署请提前导入 `redis:7-alpine`。

| 当前主文件 | 可选缓存文件名 |
| --- | --- |
| `docker-compose.yml` | `docker-compose.override.yml` |
| `compose.yaml` | `compose.override.yaml` |

Redis 按页面和版本缓存大纲 10 分钟，不对外发布端口。中断时应用直接读取正文，恢复后自动重连。停用时先运行 `docker compose stop redis` 和 `docker compose rm -f redis`，移走缓存文件，再执行 `docker compose up -d`。仅移除这里创建的缓存服务。

浏览器按需加载编辑器、导入导出、版本和备份面板。在 HTTPS 或 localhost 环境下，登录后会后台缓存离线用的静态模块。首次使用请在线打开要编辑的文档并等待缓存完成。

### 历史版本保留

新账号默认保留全部历史，自动清理关闭。在“版本历史”点图钉可标记重要版本，再次点击可取消保护。列表每次加载 50 条。恢复操作会生成一个新版本。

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

进入“设置 → 备份与恢复”。首次建立的管理员可创建和校验整站备份，查看记录与恢复指引。

- 选择“立即备份”，完成后选择记录的“校验”。校验会重新计算清单、数据库归档及附件的哈希。请定期用独立环境演练恢复。
- 每日计划默认关闭，预设上海时区 03:00，保留 7 天。可调整 IANA 时区、每天的执行时间和 1 至 365 天的保留期限。服务在启动时和每分钟检查一次。错过当日计划时会自动补做一次。
- 开始备份时，面板显示“备份进行中”。若进程中断，下次检查会校验已经发布的目录。完整且来源匹配的备份会补登记为成功，其他情况会提示中断。检查剩余空间、权限和附件后，可点“立即备份”补做。当天不会反复自动重试，补登记和手动补做都不会触发过期清理。
- 工作区在打开、返回标签页和在线期间定期检查任务结果。最近一次备份失败时，刷新后仍会提示。手动关闭后，同一浏览器的其他标签页会同步关闭这条提示。新的任务结果会替换旧结果。系统不会外发邮件或消息。
- 新自动备份通过读回校验后，才会清理本实例已到期且有成功记录、清单和文件均校验通过的自动备份。手动备份、其他实例、损坏或含未知文件的目录会保留。请另存重要备份至独立设备，留意磁盘余量。

### 命令行与导出

先让需要保留的浏览器草稿同步到服务器。确认备份盘有足够空间容纳数据库导出、全部独立附件。下列命令输出的最后一行是备份目录名。

```sh
docker compose exec -T app thinkflow backup
```

命令在 PostgreSQL 上排队获得独占维护锁。已经持共享锁的写入先完成，此后新的正文保存、附件提交等写操作等候锁释放。每个应用进程的连接池上限是 10 个连接，写事务最多使用其中 8 个，额外的写请求在取连接前排队，为读取和健康检查留出 2 个连接。随后用 pg_dump 的一致性快照导出数据库，从同一快照选取全部附件哈希，逐个复制并校验，最后才公开完整的备份目录。备份进程退出时连接释放锁。中断留下的 .incomplete-* 目录不会当作可恢复备份。

将一份完整目录复制到独立磁盘或电脑。保管好其中的私有文档与账号口令散列。

```sh
# 将两处“实际备份目录名”替换为上一步输出的目录名
docker compose exec -T app thinkflow verify 实际备份目录名
mkdir -p ./backup-export
docker compose cp app:/backups/实际备份目录名 ./backup-export/
```

整站备份使用格式 4，在清单中记录 PostgreSQL 版本号 `180007`，仅接受本版新站生成的备份。备份包含 database.dump、manifest.json、manifest.sha256 和按内容哈希存放的附件文件。请复制整个备份目录，使用创建备份时的版本恢复。浏览器尚未提交的草稿需在原浏览器保留或导出。

## 4. 恢复到另一台服务器或新的独立项目

网页的“恢复指引”提供所选备份对应的命令。恢复仅允许使用空数据库和空附件卷。恢复成功后保留计划参数、更换备份实例标识并关闭自动备份。核实目标存储后可重新启用。历史版本清理沿用原账号保存的规则。

备份排除登录会话数据。恢复后所有用户都需重新登录。若数据库导入后会话清理、附件核对或站点标识更新未完成，应用会拒绝启动。请保留现场、检查日志，修复原因后使用新项目和空卷重新恢复。

切回原站点地址后，如果浏览器提示核对草稿，请点“查看两个版本”。左侧保留本机草稿，右侧是恢复站的正文。可编辑右侧后选择“采用合并稿并保存”，或将草稿另存为新页。即使两个站点的页号和版本号相同，也不会自动提交旧草稿。

在目标主机的独立空目录准备与来源匹配的应用镜像、PostgreSQL 18.7 镜像和默认单文件配置，放入含完整备份的 `backup-export` 目录。**检查目标项目名从未使用。目录版须使用全新空目录和默认相对路径，命名卷版须使用全新卷。仅更改项目名不会隔离本地绑定目录，切勿沿用指向原站的绝对路径。** 若原项目仍在同一主机运行，先将目标文件的映射从 `8923:8080` 改为 `127.0.0.1:18923:8080`，避免端口冲突。

先为目标项目填写[四项数据库环境变量](#数据库环境变量)。备份中不包含连接密码，目标库名、业务账号和密码可与源站不同。先单独启动数据库。不要提前启动应用服务，否则自动迁移会导致目标库非空。目录版执行 `thinkflow restore` 时只初始化目标附件目录，备份源以只读方式挂载。以下示例使用独立项目 `thinkflow-restore`。请把“实际备份目录名”换成第 3 节导出的完整目录名。

```sh
docker compose -p thinkflow-restore up -d --wait postgres
docker compose -p thinkflow-restore run --rm --no-deps \
  -v "$PWD/backup-export:/backups:ro" \
  app thinkflow restore 实际备份目录名
```

仅在恢复成功后执行以下命令，之后管理此恢复项目时继续使用相同项目名。

```sh
docker compose -p thinkflow-restore up -d --wait
```

备份目录须允许目标应用账号（默认 UID 1000）读取。restore 校验数据库文件和全部附件，拒绝非空数据库或附件目录，再用 pg_restore 的单一事务导入。只使用可信来源的备份。用原账号登录，核对当前正文与历史、回收站、图片、原页 ID 和章节锚点，验证检索和跳转。索引随数据库还原。需要重建索引时可执行 `docker compose -p thinkflow-restore exec app thinkflow reindex`。

同机演练时在主机本地打开 [http://localhost:18923](http://localhost:18923)。切换域名前先配置 HTTPS 来源、核对反代上游，再逐项复查。验证完成前保留原站与原卷。

## 5. 升级与排查

### PostgreSQL 18.7 新站的日常更新

先确认目标应用版本支持当前站点，等待浏览器草稿同步，按第 3 节完成整站备份并导出。保留原项目名、数据库环境变量和三个本地目录或命名卷的映射。在原目录运行以下命令。在线配置的两个服务都使用 `pull_policy: always`，每次部署都检查镜像更新，运行中的容器不会自行切换版本。离线安装需先导入配套镜像。

```sh
docker compose up -d --wait
docker compose ps
curl -fsS http://127.0.0.1:8923/api/health
```

数据库使用独立的 `postgres-18.7` 标签。临时无法访问 Docker Hub 时，可用 `docker compose up -d --pull never` 启动已有本地镜像。需要固定应用和数据库镜像时，使用对应发布工作流生成的 `thinkflow-compose` 文件包。

若日志提示版本不匹配，停止该项目并确认镜像标签和挂载路径。若提示数据库认证失败，请核对项目中的数据库环境变量。不要修改 `PG_VERSION` 或手动重置凭据。已有工作区意外出现创建管理员页面时，请先检查是否连接了空库。

源码部署在检出新版本后执行 `docker compose up -d --build --wait`。应用启动时按顺序应用尚未登记的数据库迁移。用原账号登录，复查已有页面、历史版本和图片。若需回退，用旧镜像与升级前的备份恢复到新项目，核对后切换反代。

升级后请刷新已打开的编辑器。自行调用 API 的客户端应在创建或读取页面时保存返回的 `instanceId`，提交正文及恢复历史时将当时的值作为 `baseInstanceId` 与 `baseVersion`、`key` 一起发送。标识缺失或不匹配会返回 HTTP 409。应先对照服务器正文，不可直接将新标识填入旧请求重试。幂等重试成功时，`version` 对应这次请求最初提交的版本，`headVersion` 表示当前服务器版本。若后者更高，请重新读取当前正文并保留尚未同步的编辑。

**日常更新请勿执行 `docker compose down -v`，该命令会删除项目命名卷。** 备份期间写入可能延迟。遇到保存失败请保留本地草稿，检查 `docker compose ps`、`docker compose logs --tail=100 app postgres`、磁盘和反代状态。若显示端口占用，请先检查主机上的 8923 端口。

开发者可在有 Docker、Node、仓库依赖和 Chromium 的 Linux 主机运行 `node tests/e2e/restore-compose.mjs`。该演练在两个独立临时项目间恢复合成的 5 万字、100 个标题和 30 张图片，验证旧书签跳转后清理测试项目。
