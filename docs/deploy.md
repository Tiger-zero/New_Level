# NAS 部署、升级与第一次备份

需要支持 Linux 容器的 Docker Engine、Compose v2 和可用磁盘。部署 Docker Hub 固定版本时使用支持 `!reset` 的 Compose v2（已验证 v2.40.3），按 README 配置镜像名、版本和 `COMPOSE_FILE`。应用镜像和 PostgreSQL 15 从镜像仓库拉取。使用源码构建时，NAS 还需要完整仓库、Node 基础镜像和可下载 npm 依赖的网络。以下命令在 Compose 项目目录执行。[固定版本部署](../README.md#拉取-docker-hub-固定版本)

若构建网络使用自有 HTTPS 代理 CA，可在构建时向 Dockerfile 提供已受信的 CA 文件，先预建依赖层，再执行下方 Compose 命令。本次云端构建用此方式完成 npm 的 TLS 校验。普通直连网络可直接进入初始化步骤。

```sh
docker build --target dependencies --secret id=npm_ca,src=/etc/ssl/certs/ca-certificates.crt .
```

## 1. 初始化

从源码构建时执行下列命令，镜像部署按 README 中的首次启动命令执行。

```sh
cp -n .env.example .env
docker compose up -d --build --wait
docker compose exec app node server/cli.mjs init admin
docker compose ps
```

在终端按提示设置第一个账号的密码，然后在浏览器登录。初始化命令只允许建立首个管理员。HTTP 默认监听 NAS 本机的 127.0.0.1:8080。若用另一台电脑临时测试，推荐通过 SSH 端口转发访问 localhost；长期使用请配置 HTTPS，浏览器的 Service Worker 需要安全上下文。

- Lucky 或 OpenResty 与应用位于同一台 NAS 时，将域名的 HTTPS 请求转发到 127.0.0.1:8080，保留 Host，发送 X-Forwarded-Proto。OpenResty 可使用 `proxy_pass http://127.0.0.1:8080;` 并按附件上限配置 `client_max_body_size`。在 .env 中将 APP_ORIGIN 设为浏览器实际使用的完整来源，如 `https://docs.example.com`，再运行 `docker compose up -d`。
- 反代自身也是容器时，可用 `docker network connect <项目名>_web <反代容器名>` 接入应用前端网络，反代上游填 `app:8080`。将此网络连接写入反代自己的 Compose 配置以便重建。数据库和 Redis 位于 storage 内部网络，没有对宿主机发布端口。
- 无需手填数据库密码。首启生成随机密码，保存在项目专属 db-auth 命名卷，应用用户只有 longdoc 库的所有者权限。重建应用和数据库容器时保留同一组卷及相同项目名。可用 `docker compose ls` 查看项目名，NAS 自定义部署路径时建议显式传入固定的 `-p 项目名`。
- 默认独立命名卷保存 PostgreSQL、附件、备份，另有 db-auth 凭据卷。使用宿主机备份软件时可在 .env 指定外部绝对路径，如 BACKUP_VOLUME=/volume1/longdoc/backup。映射前建目录；应用进程 UID/GID 1000:1000 必须能写附件和备份目录（建议权限 0700），PG 数据目录应交给 postgres:15-bookworm 的 postgres 用户。rootless Docker 应按其子 UID/GID 映射设置实际目录所有者。不要以共享网络文件系统代替本地 PostgreSQL 数据目录。

## 2. 首次写作和大纲缓存

新建“风管机组装手册”，输入标题与两段正文，等待界面提示服务器已保存。执行下列命令后重新登录并打开原页，核对正文和标题。文档处于编辑中时可先确认本机草稿和服务器状态。

```sh
docker compose up -d --force-recreate --no-deps app
docker compose ps
```

可选 Redis 只缓存已授权文档特定版本的章节大纲。要启用，运行 `docker compose --profile cache up -d`；要停用，运行 `docker compose --profile cache stop redis`。恢复演练无需准备 Redis 数据。

## 3. 创建第一次整站备份

先让需要保留的浏览器草稿同步到服务器。确认备份盘有足够空间容纳数据库导出、全部独立附件。下列命令输出的最后一行是备份目录名。

```sh
docker compose exec -T app node server/backup.mjs backup
```

命令在 PostgreSQL 上排队获得独占维护锁。已经持共享锁的写入先完成，此后新的正文保存、附件提交等写操作等候锁释放；读操作可继续。随后用 pg_dump 的一致性快照导出数据库，从同一快照选取全部附件哈希，逐个复制并校验，最后才公开完整的备份目录。备份进程退出时连接释放锁。中断留下的 .incomplete-* 目录不会当作可恢复备份。

将一份完整目录复制到独立磁盘或电脑。保管好其中的私有文档与账号口令散列。

```sh
# 替换为上面实际输出的目录名，非交互命令不需要带方括号
BACKUP_ID=填入备份目录名
mkdir -p ./backup-export
docker compose cp "app:/backups/$BACKUP_ID" ./backup-export/
```

备份包含 database.dump、manifest.json 和内容寻址的附件文件。只复制数据库数据卷会遗漏附件。浏览器尚未提交的草稿需在原浏览器保留或导出。

## 4. 恢复到另一台服务器或新的独立项目

在目标主机准备相同版本的代码和 Compose 配置，使用匹配的 PostgreSQL major。下面使用单独项目 longdoc-restore。若原 .env 自定义了绝对数据路径，务必改用新的空目录或使用下列命名卷覆盖设置。目标应用应保持停止，先只启动新数据库，避免自动迁移提前建表。准备应用镜像时，源码部署执行 `docker compose build app`，固定版本部署执行 `docker compose pull app`。

```sh
export COMPOSE_PROJECT_NAME=longdoc-restore
export PG_VOLUME=pgdata ASSET_VOLUME=assets BACKUP_VOLUME=backups
export BIND_IP=127.0.0.1 HOST_PORT=18080 APP_ORIGIN=
docker compose up -d --wait postgres
# 将外部备份以只读形式挂载。BACKUP_ID 使用实际的完整目录名。
docker compose run --rm --no-deps \
  -v "$PWD/backup-export:/import:ro" -e BACKUP_DIR=/import \
  app node server/backup.mjs restore "$BACKUP_ID"
docker compose up -d --wait
```

导入的备份目录必须允许容器内 UID 1000 读取。restore 校验数据库文件哈希，拒绝非空数据库或附件目录；先校验全部附件，再用 pg_restore 的单一事务导入。仅使用自己信任的备份来源。数据库已包含原账号，无须运行 init。登录后核对当前正文与历史、回收站、图片、原页 ID 和章节锚点；用“盒”“电控”“电控盒”检索并跳转。恢复后的索引随数据库一起还原。若需从正文重新生成块定位和搜索数据，执行 `docker compose exec app node server/cli.mjs reindex` 后复查查询结果。再次重建应用容器并重复抽查。本地演练期间 APP_ORIGIN 留空，使用 SSH 转发访问目标 18080。切换外部域名前重新设置 APP_ORIGIN 为正式 HTTPS 来源，运行 `docker compose up -d` 使设置生效。将原域名切换到目标前保留原站与原卷。

## 5. 升级与排查

**使用 Docker Hub 固定版本的 NAS** 应在现有项目中换版。如果原命令指定了 `-p`，下文每个 Compose 命令也须传入同一项目名。先等待浏览器草稿同步，记下当前镜像标签或源码提交，按第 3 节完成整站备份并导出。确认 PostgreSQL、附件、备份、db-auth 均沿用原卷或原绑定路径。首次从源码切换镜像时，在原 `.env` 加入 README 列出的三个镜像选项；后续升级只需将 `APP_VERSION` 改为目标固定版本，再执行以下命令。

```sh
docker compose config --images
docker compose pull app
docker compose up -d --no-build --no-deps --wait app
docker compose ps
docker compose logs --tail=100 app
```

上述更新命令适用于数据库正在运行的实例。新应用连接原数据库，启动时按顺序应用尚未登记在 `schema_migrations` 的 SQL 迁移，成功后开始提供服务。使用原账号登录，核对已有页面、历史版本和图片。

**从源码构建的部署** 应先完成整站备份并记下当前代码版本，再检出新版本运行 `docker compose up -d --build --wait`。大版本升级 PostgreSQL 应走备份导出、新实例恢复路径。需要回退应用及数据时，用旧镜像标签或旧代码版本与升级前的备份恢复到新项目，核对后切换反代。日常更新、重启不应运行 `docker compose down -v`，该命令会删除项目命名卷。

```sh
docker compose ps
docker compose logs --tail=100 app postgres
curl -fsS http://127.0.0.1:8080/api/health
```

备份过程中写入可能延迟。遇到“保存失败”，先保留浏览器本地草稿并查看 PostgreSQL、磁盘与反代状态。若命名卷已存在却登录后文档为空，检查 Compose 项目名、.env 和卷映射是否仍指向原部署。

开发者可在装有 Docker、Node、仓库依赖和 Chromium 的 Linux 主机执行 `node tests/e2e/restore-compose.mjs`。该命令创建两个随机命名的临时 Compose 项目，使用合成的 5 万字、100 个标题和 30 张图片，演练备份、空卷恢复和浏览器旧书签跳转，完成后只清理这两个项目的卷。Chromium 路径可用 CHROMIUM_PATH 指定。
