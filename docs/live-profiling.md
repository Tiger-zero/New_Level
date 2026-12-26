# 协作输入性能诊断

仅在可丢弃的测试实例上运行。脚本会创建一份 5,000 段的测试页并开启读写分享。测试使用同一台机器上的 Chromium，作者与免登录访客分属两个隔离的浏览器上下文。双方各写 12 字，每次等待对端正文变化和保存确认后才继续。这是定位耗时的诊断场景，不能替代正常速度的连续输入测试。

## 运行

1. 使用项目现有的三容器测试环境。仅给临时的 collaboration 服务注入环境变量 `THINKFLOW_LIVE_PROFILE=1`，启动一个日志为空的实例，不要同时运行其他协作写入。默认不记录这类耗时，正式部署模板无需修改。
2. 在仓库根目录使用已安装的 Node 依赖和 Chromium。通过测试环境注入 `E2E_ORIGIN`、`E2E_USER`、`E2E_PASSWORD` 和需要时的 `CHROMIUM_PATH`。入口地址应可信。下方的 Compose 命令应指向同一测试项目。
3. 运行以下命令。仅合并满足一对一序号约束的两份记录，避免把其他会话的请求关联到同一输入。

```bash
set -euo pipefail
out=$(mktemp -d)
THINKFLOW_PROFILE_DISPOSABLE=1 node scripts/profile-live.mjs > "$out/browser.json"
docker compose logs --no-color --no-log-prefix collaboration |
  sed -n 's/^TF_PROFILE //p' > "$out/server.jsonl"

jq -s --slurpfile b "$out/browser.json" '
  if length == 24 and (map(.seq) == [range(1;25)])
    and (map(.id) == [range(1;25)])
    and (($b[0] | map(.seq)) == map(.seq))
  then [range(0;24) as $i | {client:$b[0][$i], service:.[$i]}]
  else error("请使用独立的全新实例检查序号")
  end' "$out/server.jsonl" > "$out/profile.json"
```

测试结束后销毁临时实例和共享测试页。重复运行时使用新的诊断实例。生产性能对照应关闭诊断开关，也不要注入浏览器探针。

## 读数

时间单位为毫秒。各进程只计算自己的持续时间。日志不记录正文、令牌、用户、页面或房间标识。服务端的 id 仅为本进程计数，seq 只在当前房间内有意义。

| 位置 | 字段 | 含义 |
|---|---|---|
| 浏览器 | send、relay、apply | 输入到发出更新、发出到对端收到、收到到正文 DOM 变化 |
| 浏览器 | visible、ack | 输入到对端正文 DOM 变化、输入到本地显示已同步 |
| sender、peer | work、plugins | 当前视图的 DOM 变更、事务、渲染和各插件回调的包含时间 |
| sender | input、frame、after | 从 beforeinput 到 input 捕获、下一次帧回调和其后的定时任务，均为近似响应指标 |
| 协作服务 | queue、prepare、pack、request | 房间排队、准备候选、编码和压缩、请求 Go 并读取响应 |
| 协作服务 | mode、bytes | json、binary、paragraph 或 fallback，以及实际内部请求体字节数 |
| Go | decode、queue、authorize | 读取解码及票据检查、进入事务并等待维护锁、页面锁和授权检查 |
| Go | validate、index、write、commit | 文档和资源检查、变更索引、正文和状态写入、完成事务 |

`work.beforeDispatch` 是从 DOM 观察器开始处理到触发事务的间隔，已包含在 flush 中。插件时间、视图时间及请求各层会相互包含。客户端 relay 已包含协作服务和 Go 工作，不能把各层时间或各阶段 P95 相加。fallback 的协作服务耗时覆盖两次请求，Go 耗时只对应最后一次成功提交。同步确认与对端呈现是不同事件。物理屏幕出光时间未计入。
