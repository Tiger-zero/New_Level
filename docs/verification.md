# 首版验收记录

2026 年 11 月 30 日在云端 Linux 主机完成部署和浏览器回归。使用同一页《风管机组装手册》合成样本，包含 **50,000 个正文可见汉字、100 个顶层标题、30 张独立 PNG**。汉字数递归统计正文文本节点；配图由本地生成，640 × 272 像素，共 138,420 字节，分别上传并校验 SHA-256。实际工程照片通常更大，这个成绩不能外推到相同张数的高清照片。

## 运行环境与实测

Linux 6.18.57 x86-64，AMD EPYC 9V74，执行组 CPU 配额 4 核、内存上限 32 GiB；存储由云端容器提供。Docker Engine 29.9.2、Compose 2.40.3、Node 24.22.3、PostgreSQL 15.20，Chromium 156.0.8078.79 无头模式。桌面视口 1440 × 900，手机模拟视口 390 × 844。浏览器与 Compose 在同一主机，通过本机服务端口通信。

| 操作 | 样本及量法 | 中位数 | P95 | 最大值 |
|---|---|---:|---:|---:|
| 冷打开 | 10 个新的 Chromium 存储上下文，从开始导航至首标题可见、首图解码且经过两次动画帧；服务端已运行 | 500.5 ms | 734.5 ms | 734.5 ms |
| 暖打开 | 上述 10 个浏览器上下文各再次导航至相同文档 | 283.6 ms | 500.5 ms | 500.5 ms |
| 连续文字输入 | 在长文中部连续提交 80 个汉字，测 input 捕获到第二个 requestAnimationFrame 的时间，作为帧更新近似值 | 27.5 ms | 29.1 ms | 30.1 ms |
| 大纲跳转 | 按交错顺序覆盖 100 个标题，测大纲按钮 DOM click 事件至目标进入视口的首个动画帧 | 12.2 ms | 14.5 ms | 31.1 ms |

全部计时使用浏览器或主机单调时钟。输入结果包含编辑器处理与帧调度，未测到物理键盘或候选窗延迟。此次运行记录保留了样本页 ID、块 ID 顺序及图片引用。[机器可读结果](verification-browser.json)

## 逐项检查

| 阶段 | 已运行的检查 | 结果 |
|---|---|---|
| M0 | 空 Compose 项目启动，初始化账号，登录，创建页面并保存多段中文；重建应用容器并重开原页 | 通过。容器重建用例见 tests/e2e/recreate.mjs |
| M1 | 页树管理、回收恢复；跨三段真实浏览器剪贴板复制粘贴；原有块 ID 保留，复制内容得到独立 ID | 通过。复制测试检查了 7 个互异段落 ID |
| M1 | 移动“电控盒安装”至下一个二级章节之后 | 通过。51 个顶层块从索引 50 移到 100（从零计数）；比较包含三级标题、表格、10 张图片在内的整个有序范围和其外相邻内容。原标题 ID 26f13275-9e62-4ac1-ad65-6ea7e38632e9 的旧 URL 仍可在新标签定位，一次撤销复原 |
| M1 | 段首输入 / 唤起菜单，Esc 退出，CDP 发起拼音合成、按方向键并提交“中文组合测试”；大纲跳转后立即续写，左右侧栏收起后继续输入；手机抽屉点标题定位 | 通过。模拟输入只产生一次目标文本；真实 Windows/macOS 拼音选词与回车和物理手机待验证 |
| M2 | 在 A 离线编辑、待本地落盘后硬刷新；同一账号另一在线浏览器标签 B 编辑同一页并提交，A 回到在线 | 通过。A 保持离线草稿并提示冲突，B 保留服务器版本；打开对照后将 A 的草稿另存新页，逐项检查两份正文 |
| M2 | 提交响应丢失重试、陈旧基线、恢复旧快照、新旧历史可读 | PostgreSQL 集成测试覆盖。索引重建与短词查询详见搜索专项 |
| M3 | 在真实浏览器导出 ZIP，核对全部附件清单并用无登录信息的浏览器解码 30 张图 | 通过本机解压目录的静态阅读检查。受托管浏览器策略限制，直接 file:// 导航返回 ERR_BLOCKED_BY_ADMINISTRATOR，改用回环静态服务只提供解压后的文件，浏览器阻止其余网络请求。异机双击和独立 Markdown 阅读器待验证 |
| M3 | 完整备份，恢复到独立 Compose 项目的全新数据库、凭据和附件卷，重复登录和旧锚点访问 | 同主机空卷演练通过。核对正文、两版历史、回收站、内部目标、三种中文搜索和全部 30 张图片哈希。异机 NAS 迁移待验证 |

**Redis 三种状态。** 使用同一服务代码和同一 PostgreSQL 权威数据。默认项目仅 app、postgres 运行时，大纲跳转、保存到 v2、刷新读回均完成。开启 cache profile 后完成同一组检查，观察到 outline:v1:{pageId}:2 的剩余 TTL 为 571 秒。保持 app 运行，停止 redis，再次实际点击大纲、编辑、确认服务器 v2、刷新，全部完成。重启 redis 后无需重启 app，重新生成的新版本键剩余 TTL 为 599 秒。

**中文搜索。** 合成手册中的“盒”“电控”“电控盒”均可检索到目标标题及其稳定 ID。另在 30,000 段样本上比较了长短词查询计划和索引收益。[PostgreSQL 查询计划](search-validation.md)

## 运行截图

四图均来自同一真实运行实例、同一份合成文档。截图前仅恢复样本初版并将辅助测试页移入回收站。

| 桌面编辑页 | 斜杠菜单 |
|---|---|
| ![桌面编辑页](screenshots/01-desktop.png) | ![段首斜杠菜单](screenshots/02-slash-menu.png) |
| **移动整章的目标位置** | **手机大纲抽屉** |
| ![目标位置预览](screenshots/03-chapter-move.png) | ![手机大纲抽屉](screenshots/04-mobile-outline.png) |

## 复现命令

在单独的测试 Compose 项目和账号运行，脚本会创建文档、上传图片并写入版本。安装 Node 24、Chromium、Docker Compose，使用项目根目录的锁文件安装开发依赖。先按部署说明初始化测试账号，然后从终端隐藏输入测试密码。

~~~bash
npm ci
export E2E_ORIGIN=http://127.0.0.1:8923
export E2E_USER=你的测试账号
read -rsp '测试账号密码：' E2E_PASSWORD
export E2E_PASSWORD
export CHROMIUM_PATH=/usr/bin/chromium
node tests/e2e/workflow.mjs
node tests/e2e/cache.mjs default
docker compose -f compose.yaml -f deploy/compose.cache.yaml up -d --wait
node tests/e2e/cache.mjs enabled
docker compose -f compose.yaml -f deploy/compose.cache.yaml stop redis
node tests/e2e/cache.mjs stopped
docker compose -f compose.yaml -f deploy/compose.cache.yaml start redis
node tests/e2e/cache.mjs reconnected
docker compose -f compose.yaml -f deploy/compose.cache.yaml stop redis
docker compose -f compose.yaml -f deploy/compose.cache.yaml rm -f redis
unset E2E_PASSWORD
docker compose up -d --wait app
~~~

如使用自定义 Compose 项目名，所有命令应使用与应用相同的项目名。输出默认位于 /tmp/longdoc-e2e，E2E_OUTPUT 和 E2E_SCREENSHOTS 可指定结果、截图目录。新版隔离测试和部署方法见 [P1 与 P2 验证](p1-p2-verification.md)和[部署与恢复](deploy.md)。
