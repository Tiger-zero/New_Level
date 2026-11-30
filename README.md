# 简册 · 中文长文档工作区

一份手册可以写在一个页面内。左侧页面树管理文档，连续画布支持跨段选区，右侧大纲随正文标题更新。章节移动保留标题、段落、图表及其定位链接，整章可一次撤销。

## 在 NAS 上开始使用

在仓库根目录使用 Docker Compose v2。首次运行生成数据库口令并执行版本化迁移。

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
