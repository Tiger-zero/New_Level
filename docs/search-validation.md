# 中文子串检索实测

生产接口按用户过滤页面标题和当前版本的块文本，排除软删除页面，返回最多 100 条带页面及块 ID 的命中。查询词按 Unicode 码点计数。三个及以上字符走转义后的 LIKE，百分号、下划线和反斜杠均作为普通字符。较短查询用 strpos 匹配。标题和正文分别建立 pg_trgm GIN 表达式索引；每次提交在同一事务内增删块行，仅更新顺序、类型或正文发生变化的既有行。

## 样本与结果

Go 服务使用的 SQL 在云端 x86-64 Linux、Docker PostgreSQL 17.6（Debian）、UTF8 环境实测，LC_CTYPE 与 LC_COLLATE 均为 C.utf8。本项以 150 份合成文档、每份 200 段模拟个人资料库。30,000 段中 15 段含“电控盒”。通过实际生产查询采集 EXPLAIN (ANALYZE, BUFFERS)，先预热一次，再执行七次取中位数。无索引对照在同一数据库事务内临时移除两个 GIN 索引，保留主键与关系索引。时间仅含数据库执行耗时。

| 查询词 | 索引状态 | 命中 | 正文查询计划 | 热缓存中位数 | 最后一次 shared buffer hits |
| --- | --- | ---: | --- | ---: | ---: |
| 盒 | 已启用 | 15 | Seq Scan | 26.015 ms | 701 |
| 电控 | 已启用 | 15 | Seq Scan | 23.136 ms | 701 |
| 电控盒 | 已启用 | 15 | Bitmap Index Scan → Bitmap Heap Scan | 0.153 ms | 22 |
| 电控盒 | 暂时移除 | 15 | Seq Scan | 30.227 ms | 701 |

这个样本支持为有选择性的三字正文查询保留三元索引。150 行的标题表在各次计划中均顺序扫描，本次未测得标题索引收益。低选择性长词能否受益取决于数据分布。为确保中文进入三元索引，部署为新数据库显式选择 UTF8 和 C.utf8。已有库应先核对 locale。

## 复现

在仓库根目录设置 TEST_DATABASE_URL 指向独立测试 PostgreSQL 实例。账号需要建库权限，实例需要提供 C.utf8 locale 和 pg_trgm。Go 测试新建随机数据库，验证三种查询的命中数，并在结束时删除自己创建的数据库。

~~~sh
RUN_SEARCH_PLAN=1 go test -count=1 ./server -run '^TestSearchPlan$' -v
go test -count=1 ./server -run '^Test(Page|Document)' -v
~~~

HTTP 集成测试另行验证多标签冲突、幂等重试、历史恢复、附件与版本关系、检索字面匹配、索引重建、回收站过滤及子树恢复。
