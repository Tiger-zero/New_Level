# P1 与 P2 云端验证

> 本页记录当时的版本。新版默认通过主机端口 8923 访问，直接在 Compose 中配置挂载，可选缓存使用独立文件。部署请使用[当前手册](deploy.md)。

本轮在云端 Linux amd64 上使用 Docker Engine 29.9.2、Compose 2.40.3、Node.js 24.22.3、PostgreSQL 15.20 与 Chromium 156。容器运行真实服务，NAS 的存储由临时绑定目录模拟。使用独立项目、随机账号凭据和合成文档。未连接实际 NAS，未发布镜像，未验证特定 NAS 的图形化界面、文件系统 ACL 或 ARM64 硬件。

## 体积与加载方式

| 实测指标 | P0 | P1 与 P2 | 变化 |
| --- | ---: | ---: | ---: |
| 应用镜像，Docker `Size` | 620.64 MB | 314.48 MB | 减少 49.3% |
| 入口 JavaScript，构建后未压缩 | 939.54 kB | 244.07 kB | 减少 74.0% |
| 入口 JavaScript，gzip | 301.48 kB | 78.29 kB | 减少 74.0% |

上表采用十进制字节。应用镜像基于 Node 24 Slim，包含 PostgreSQL 15 客户端。旧应用镜像曾与数据库共享 PostgreSQL 基础层。新版的应用、数据库和可选 Redis 三个镜像一起导出后为 273.85 MB，旧版两镜像包为 235.11 MB。单一镜像的大小不能直接用来估算整套系统的占用和下载量。

初始化和登录页不请求工作区或编辑器。打开文档时并行加载编辑器和页面数据。完成登录后，Service Worker 在后台缓存静态模块，首次登录后的总传输量会包含离线资源。页面和接口数据不进入静态资源缓存。

## 实际验证范围

| 场景 | 结果 |
| --- | --- |
| NAS 目录 | 仅指定 `NAS_ROOT`，在两个独立目录运行准备命令，核对 pgdata、assets 和 backups，数据库凭据使用独立卷 |
| 备份计划 | 先手动备份，再将测试计划设为当天已到期的时刻，等待真实分钟定时器执行。页面和 CLI 均能校验，另一个浏览器上下文能看到成功、失败通知 |
| 故障模拟 | 修改附件中的一个字节后校验失败。移走源附件时不发布残缺备份。拒绝损坏的备份、非空数据库与非空附件目录 |
| 恢复 | 新卷登录成功，页面正文、历史、重要标记和附件内容一致。恢复后每日计划关闭。另一轮 5 万字整站演练同时核对了保留策略、回收站、中文搜索、原书签定位和 30 张图片的哈希 |
| P0 回归 | 单文件启动、一次性建号、容器重建、定时保留、恢复重要版本和迟到重试时的离线草稿保护全部通过 |
| 保留策略 | PostgreSQL 集成测试把测试备份记录的时间回拨 8 天，验证过期删除仅作用于本实例可校验的自动包，手动、旧格式、损坏或含额外文件的目录保留 |
| 大纲缓存 | Redis 默认关闭、启用、停止、重连和再次关闭均通过。启用时校验带 TTL 的实际键值，断开期间大纲跳转、编辑、刷新读回正常 |
| 浏览器 | 登录、分包失败提示、离线首次打开导入导出、草稿重载与网络恢复、窄屏备份界面、章节移动及撤销均通过 |

浏览器长文回归通过本机 Node 生产入口连接 Docker PostgreSQL。合成样本包含 5 万字、100 个标题、30 张图。10 轮冷开中位数为 620 ms，重复打开中位数为 364 ms。100 次章节定位的中位数为 10.4 ms。计时受到云端并行任务负载影响，不能据此承诺 NAS 延迟。

## 复测

项目根目录安装依赖并准备 Chromium。使用当前代码复现时，`TEST_DATABASE_URL` 应指向有建库权限的独立 PostgreSQL 17.6 测试实例，PATH 中提供同版本的 pg_dump 和 pg_restore。本轮 24 项全部通过且未跳过，另有 8 项发布脚本测试通过。

本文记录重构前的实测结果。以下复现命令已按 Thinkflow Go 版更新，需要本机 Docker 守护进程、可绑定的临时目录、可用的 Docker Compose v2 和三个本地镜像。脚本为每次演练创建临时项目，结束时仅清理所建测试项目的容器和卷。

```sh
npm ci
npm run build
node tests/e2e/shell.mjs
node tests/e2e/backup-ui.mjs
export THINKFLOW_IMAGE=localhost/thinkflow:local
# 也可用 docker load 导入已验证的离线包，跳过下面三个镜像准备命令
docker build -t "$THINKFLOW_IMAGE" .
docker build -t localhost/thinkflow:postgres-17.6 ./deploy/postgres
docker pull redis:7-alpine
.github/scripts/smoke.sh "$THINKFLOW_IMAGE"
node tests/e2e/backup-compose.mjs
node tests/e2e/cache-compose.mjs
E2E_WAIT_RETENTION=1 node tests/e2e/nas-compose.mjs
node tests/e2e/restore-compose.mjs
```

最终镜像 ID 为 `sha256:6533ddcbad3f79a6ca6fc139dab2fc0860cfad55a6dbfe40b21e057f8d363c4e`。离线镜像包经过 SHA-256 校验和 Docker 导入，压缩包通过完整性检查。测试项目的容器和卷已清理。

备份期间和自动备份过期校验期间，应用写入可能排队。建议安排在低峰时段。离线包校验通过后仍需保留独立的异机备份。详细操作见[部署与恢复](deploy.md)。
