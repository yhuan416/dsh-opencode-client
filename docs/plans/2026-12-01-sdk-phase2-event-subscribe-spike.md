# SDK Phase 2 · `client.event.subscribe` 可行性 spike（2026-12-01）

> 结论先行：**可以安全替换** `lib/sse.js` 的手写 `GET /api/event` 解析与重连循环，但必须补三样东西：
> ① 用公开的 `ClientOptions.fetch` 钩子保留 HTTP 状态/内容类型诊断与「超大帧丢弃」保护；
> ② 重连仍由插件自己的 supervisor 做（SDK 不自动重连）；
> ③ 事件对象继续走 `lib/events.js` 的 `normalizeEvent`，下游零改动。
> 不改的部分：v1 `/global/health` 诊断兜底（Phase 1 已决定保留）。

复现命令（脚本 `scripts/spike-event-subscribe.mjs`，不随 npm 包发布）：

```bash
# 真机（e5 192.168.4.65 / n100 192.168.4.50，OpenCode 2.4.2）
OPC_SPIKE_URL=http://192.168.4.65:4096 OPC_SPIKE_PASSWORD='…' \
  node scripts/spike-event-subscribe.mjs
# 只跑本地协议检查（断线/背压/帧上限/abort/错误映射，确定性、不依赖真机）
node scripts/spike-event-subscribe.mjs --sim-only
# 机器可读
node scripts/spike-event-subscribe.mjs --sim-only --json
```

实测结果：n100 **29/29**、e5 **29/29** 检查通过（真机部分 16 项 + 本地协议 13 项；两机结论一致，
下文数据为两机实测范围）。

SDK 版本：`@opencode/client@2.4.2`（`packages/client` 的 promise 入口）。

---

## A.1 连接 / `server.connected` / `session.*` / `types` 过滤

实测（真机，同一轮 run 上挂两个 subscriber：一个不筛、一个 `types=['server.connected','session.text.delta','session.execution.succeeded','session.tool.called']`）：

| 检查 | e5 | n100 |
| --- | --- | --- |
| `server.connected` 收到 | ✅ | ✅ |
| `session.*` 事件收到 | ✅（reasoning/step/text/execution/inbox… 15 种） | ✅（mcp.* / step / text / execution…） |
| `types` 过滤后只剩白名单类型 | ✅ | ✅ |
| 过滤后事件数 < 不过滤 | 34 → 3 | 59 → 3 |
| `server.connected` 不受 `types` 影响（总是投递） | ✅ | ✅ |
| 过滤发生在客户端（线路上没有 `types=` 参数） | ✅ 请求仅 `/api/event` | ✅ 同 |
| 两个 subscriber 共用一条 HTTP 连接 | ✅ 1 条 | ✅ 1 条 |
| `onActivity` 报告传输活动（含 keepalive 空帧） | ✅ 首块 60ms、最大间隔 3.8s | ✅ 首块 20–121ms、最大间隔 ≤1s |

结论：
- 事件形状就是 `{id, type, data, …}`，可直接交给现有 `normalizeEvent`。
- `types` **是纯客户端过滤**（`shared-events` 里的 `selected()`），不会减少服务端下发/网络字节；
  对本插件也没有用——board/observation 需要全集，替换时**不传 `types`**。
- 多个 subscriber 共享一条连接、`server.connected` 可重放；插件只有一个订阅者，无副作用。
- `onActivity` 覆盖每个网络 chunk（含 keepalive），可直接替代旧的「每 chunk 重置 idle 计时器」。

## A.2 断线重连语义（从服务端侧断开）

方法：真机前面加一个可 kill 的 TCP 代理（`net` 实现），收到 `server.connected` 后 `killAll()` 掐断两端 socket。

| 检查 | 结果 |
| --- | --- |
| 断开后 `next()` 行为 | **reject**：`ClientError`，`reason='Transport'`，`message='Transport: terminated'`，约 4–5ms 内结束 |
| 是否自动重连 | **否**：代理连接数保持 1，等 1.5s 无新连接 |
| 新 `subscribe()` 能否恢复 | ✅ 同一 client 实例重新订阅即新建连接并再收到 `server.connected` |

结论：SDK **不自带重连**，必须由现有 supervisor 在迭代结束后重新 `subscribe()`。
`shared-events` 在 run 循环 `finally` 里清掉共享连接（`current=undefined`），因此重订阅是安全的；
迭代抛错后 `iterator.return()` 也可安全调用（幂等）。现有退避/放弃/`retry()`/`dispose()` 语义可以完整保留。

## A.3 背压（慢消费者会不会无限缓冲）

本地 fake SSE 服务端一次推 5000 个事件；同一连接上挂两个 subscriber：fast（立即消费）+ slow（消费 1 个后 sleep 800ms）。

| 检查 | 结果 |
| --- | --- |
| fast 消费者 | 5000/5000，无错 |
| slow 消费者 | 收 1 个后 **reject**：`Event subscriber exceeded its 4096-event capacity` |
| slow 溢出是否杀掉共享流 | 否：fast 继续收完 5000 |
| 队列上限 | 每 subscriber **4096** 事件，超限即 `finish(error)` 并被移出连接 |

结论：**不会无限缓冲**。SDK 用「每订阅者 4096 事件队列」做背压边界，慢消费者被丢弃而不是拖垮整条流。
插件消费是同步的（`handleEvent` 无 await），不会触发队列；这正好替代旧实现「靠 socket 自然背压」的保护。

## A.4 帧 / 单事件大小

| 场景 | 结果 |
| --- | --- |
| 单帧 > 16 MiB（17 MiB padding，本地 fake） | **reject**：`ClientError`，`reason='SseEventTooLarge'`，无崩溃；迭代结束（需 supervisor 重连） |
| 单帧 12 MiB（合法大事件） | **正常投递**，含完整 payload，耗时约 1.3–1.5s，内存有瞬时翻倍（decode + parse） |
| 内存上限 | SDK 硬编码 `maxSseEventBytes = 16 MiB`，buffer 超限即抛错；没有观察到 OOM |

结论：SDK **有硬上限且会终止整条流**。旧实现（`MAX_BUFFER_BYTES=16MiB`）在超限时**丢弃该帧、流继续**——
这是唯一一处「SDK 默认行为弱于旧实现」的保护。**决定保留旧语义**：在 `fetch` 钩子里拦一层
「单帧守护」——按字节/字符累计当前帧，超过 `maxBufferBytes` 就丢弃该帧并跳到下一个空行，
合法帧（≤上限）再转发给 SDK。这样「丢弃计数 / 流不中断 / 其他 session 不受影响」全部保留——
`droppedFrames` 保留旧计数口径，并把**完整**超限帧也纳入（旧实现只统计未终止的超限帧），
SDK 仍负责真正的 SSE 解码与事件解析。

**关键约束（评审补充）**：SDK 解析器是「先把 read chunk 追加进 buffer，再检查 `buffer.length > 16MiB`，
最后才拆帧」，所以守卫**必须一帧一次 enqueue**。把同一次 pull 里拆出的多个帧拼成一个 chunk，会让
「近上限合法帧（如 16777210）+ 尾随小帧（如 100）」共用一次 read，buffer 超 16 MiB → 整条订阅被
`SseEventTooLarge` 误杀（且 `droppedFrames` 不增加、两帧全丢）。实现与回归用例（`test/sse.test.js`
「near-limit frame followed by a small frame」）已按此约束锁定。

## A.5 abort

| 场景 | 结果 |
| --- | --- |
| `signal` abort 时有一个 pending `next()`（无事件流） | **1ms 内** resolve `{done:true}`，不抛错 |
| 在 `for await` 中收到 3 个事件后 abort | 循环正常结束，无异常 |
| 首次 `next()` 之前就 abort | 立即 `{done:true}`，**不会发起连接** |
| 未处理 rejection | 0 条 |

结论：abort 清理干净，可直接作为 `dispose()` / `retry()` / idle/connect 看门狗的取消手段。

## A.6 失败模式到 supervisor 诊断的映射（需要 `fetch` 钩子）

本地 fake 服务端逐项触发，记录迭代抛出的错误：

| 场景 | 迭代结果 | 可用于诊断的字段 |
| --- | --- | --- |
| 401（body `{_tag:'UnauthorizedError',message}`） | reject `UnauthorizedError`（`name` 来自 `_tag`，**无 status 字段**） | `fetch` 钩子里的 `response.status=401` |
| 403 | reject `ClientError` `reason='UnexpectedStatus'`，`cause.status=403` | 同上（`status=403`） |
| 404 | reject `ClientError` `reason='UnexpectedStatus'`，`cause.status=404` | 同上 |
| 200 + `text/html`（代理/V1 SPA） | reject `ClientError` `reason='UnsupportedContentType'` | 钩子的 `contentType` |
| 200 + 坏 JSON 帧 | reject `ClientError` `reason='MalformedResponse'`，流结束 | — |
| 接受连接但永不回 header + 我们 abort | resolve `{done:true}`（abort 与 transport error 竞态，最终 done） | — |

结论：401 错误对象上没有稳定 `status`，靠 SDK 错误分类无法还原旧诊断；**必须用 `ClientOptions.fetch`
钩子记录 `{status, contentType}`**（与 Phase 1 probe 的用法一致，不引入新依赖、不额外发请求）。
另外，坏 JSON 帧在旧实现里是「跳过该帧」，SDK 会「终止整条流」——替换时接受这一差异并记录
（坏帧视为传输故障，走 supervisor 重连；OpenCode 正常不会发坏帧）。

## A.7 替换方案（B 的设计基线）

- 每个 server 一次订阅；`open()` 里每次尝试新建 `OpenCode.make` 实例（`createOcClient`），挂
  `fetch` 钩子：记录 `status/contentType`、判定「headers 到达」= `open` 状态、对 event-stream 响应套
  「单帧守护」Transform（`droppedFrames`/`skipping` 字段保持）、每读一块调用活动回调（替代 idle 看门狗）。
- supervisor：`async` 消费循环 `await iterator.next()`；`done` → 正常收流（长命则 2s 重连/短命则失败退避）；
  reject → 按钩子记录的 status/contentType 分类为 `unauthorized` / `not-found` / `http-NNN` / `bad-content-type` /
  transport 错误；`dispose`/`retry`/`idle-timeout`/`connect-timeout` 先置 `closed` 再 abort，消费循环忽略。
- 事件解析仍交给 SDK（`iterator` 的 yield 值），随后 `normalizeEvent('2', payload)` → 现有 `handleEvent`，
  `lib/events.js` 与 board/observation/SSE 消费者**不改**。
- 保护保留：单帧上限 + 丢弃计数、后端 4096 队列、abort 清理、idle/connect 看门狗、退避/放弃/`retry`。

## 风险与待 root 复核

1. **单帧守护是新增的一小段传输层代码**（只做「找帧边界/丢弃超限帧」，不做 JSON 解析）。它让旧测试
   语义（`droppedFrames`、超限不杀流）原样保留；如果 root 更希望「超限=重连」的纯 SDK 语义，可以去掉，
   但需要同步改 2 条测试并接受超限事件导致的整体重连。
2. **坏帧语义变化**：旧「跳过」→ 新「重连」（见 A.6）。已记录在 CHANGELOG/报告。
3. `types` 过滤不做（客户端过滤不省带宽、插件要全集），报告说明即可。
---

## B. 落地结果（2026-12-01，同一分支）

spike 结论判定「可安全替换」，`lib/sse.js` 已按 A.7 实施，并保留全部对外语义：

| 验证项 | 结果 |
| --- | --- |
| `npm run check` | **383/383 通过**（含原有 sse 测试原样通过 + 新增 13 条 SDK supervisor 用例；board 3 条回退用例） |
| 真机 e2e（`scripts/e2e-live.mjs`） | e5 **11/11**、n100 **11/11**（probe / 读面 / 建会话+异步委派 / 结构化 / follow-up / shell / workspace / fork+compact / abort / v1 unsupported） |
| 插件级 SSE（e5/n100） | `state=open, connects=1, healthy=true`；真实 prompt 后 `subscribeIdle` 收到 `succeeded`、`server.progress.status=idle`、events 环形缓冲记录到 `session.execution.succeeded`、`droppedFrames=0`；`dispose()` 后连接关闭、无重连 |
| 真机 board 读面（e5/n100） | `scripts/probe-observation.mjs` 正常输出（探测 v2、sessions 250/401、running/pending 计数） |
| 保护等价性 | 超大帧 → `limitEventFrames` 整帧丢弃且流保持 open（完整帧不置 `skipping`，续帧才置；`droppedFrames` 含完整超限帧）；一帧一次 enqueue（近上限帧+尾随小帧不重连）；3xx 不跟随（`redirect:'manual'`，记 `http-3xx` 退避）；连接失败诊断码取 cause 链（如 `UND_ERR_SOCKET`）；长命流坏帧单独计 `parseFailures`、达上限 `gave-up`；SSE 请求带 `accept: text/event-stream`；403/404/非 SSE 200/坏帧/重连/dispose 均有新测试；per-session 回退对裸数组/`text/plain`+JSON 保留 parse-first 兜底 |

需要 root 复核的取舍：①单帧守护是新增的一小段传输层代码（只做帧边界/丢弃，不做 JSON 解析），且必须
维持「一帧一次 enqueue」；②坏 JSON 帧由「跳过」变「重连」；③`types` 过滤不使用；④per-session pending
回退保留 parse-first 的旧解析作为「SDK 解不开」时的兜底（裸数组 / `text/plain` + JSON），合规 server
仍只发一次请求。详见任务报告。
