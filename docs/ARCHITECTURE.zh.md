# 架构

`dsh-opencode-client` 是一个 dsh 插件（宿主插件 + Web client bundle），把一台或多台远端
`opencode serve` 当作自己的后端。它不重新实现 OpenCode；它是宿主在 dsh 里的另一个 OpenCode
客户端。**只支持 OpenCode 2.x**（`/api/*` + HTTP Basic）；版本按 server 独立探测，v1 会被
拒绝，工具与路由只消费归一化后的接口。HTTP 调用走官方 `@opencode/client`，并锁定精确版本
（`2.4.2`）。

## 进程 / 组件地图

```text
dsh web 宿主进程
├── lib/index.js                 装配：config → services → routes/providers/tools/SSE；启动时探测并记录每台 server 的 API 版本
│   ├── lib/config.js            normalizeServers / normalizeApiVersion / parseModel / parsePathMap
│   ├── lib/http.js              版本探测（ensureApiVersion / apiVersionOf）、Basic、OpenCodeError、
│   │                            v1 拒绝、location 辅助
│   ├── lib/oc-client.js         每台 server 的 @opencode/client 工厂（id+url+password）、调用超时、
│   │                            错误映射（ocCall / resetOcClients）
│   ├── lib/events.js            v2 事件模型：线上格式 → canonical event，completionKind
│   ├── lib/sessions.js          归一化读面：discovery、messages、status、agents、session-info、share、abort、
│   │                            usage/stats 与按目录成本归因
│   ├── lib/catalog.js           models/commands/skills/tools/references/search/MCP
│   ├── lib/workspace.js         异步 shell（提交/轮询/读输出）、git status/diff、read file、find
│   ├── lib/manage.js            fork、children、summarize/compact、init
│   ├── lib/delegate.js          prompt 构造（{text, files}）、extractAssistant、waitAssistant、
│   │                            syncPrompt/asyncPrompt
│   ├── lib/session-run.js       共享生命周期：ensureSession、prepareTurn、trackRun、sendSessionMessage、abortRemote
│   ├── lib/activation.js       opencode_delegate：按调用选 provider + 原生 dsh 子代理 activation
│   ├── lib/links.js            OpenCode Web UI 深链（/server/<base64url>/session/<id>），用于工具返回与完成通知
│   ├── lib/provider.js          原生 dsh subagent provider（外部后端）
│   ├── lib/interactions.js      远端 permission/form → dsh approval / userQuestions
│   ├── lib/sse.js               每台 server 的 SSE（`client.event.subscribe`）；supervisor（重连/健康）、帧守卫、idle 监听、events 环形缓冲
│   ├── lib/observation.js       (server, session) 登记表：running/待办/后台任务/SSE/未读合并成一份状态
│   │                            （未读不自己记：取 OpenCode 的 time.idle > time.viewed）
│   ├── lib/jobs.js              v2 后台任务（`/experimental/job`）：活过回合的工作（脚本还在跑、会话已 idle）
│   ├── lib/insights.js          看板洞察（7/30 天）+ 30 天活跃度（会话/Token/Steps 按日聚合）
│   ├── lib/skills.js            技能加载明细：扫消息取 skill 的 input.id（懒加载、缓存）
│   ├── lib/ledger.js            委派台账：每次委派一行（进程内有界环形缓冲）
│   ├── lib/delegation-registry.js 持久化委派账本：本插件创建的会话（ctx.storageDomain），
│   │                            归档资格、最小字段、fail-open
│   ├── lib/session-archive.js   可逆归档：PATCH /session/{id} {archived}、分页归档状态读取、401/404/405 诊断
│   ├── lib/auto-archive.js      可选的自动归档 sweep（范围 D）：候选过滤 → session.get 判活 → PATCH →
│   │                            确认 → 单行退避 + 单 server 冷却；默认关闭，首轮 ~2 分钟后每小时一次，
│   │                            单轮最多 50 次尝试
│   ├── lib/run-usage.js         按会话累计 token/成本（来自 `session.step.ended`）
│   ├── lib/structured.js        JSON Schema 子集校验（type/required/properties/items/enum）
│   ├── lib/version.js           OpenCode 更新查询，2.3.0 起只服务 deprecated 的 `/upgrade` 路由
│   │                            （外部脚本）；24h 成功 / 1h 失败缓存
│   ├── lib/about.js             插件自身版本/仓库 + npm 发布查询，2.3.0 起只服务 deprecated 的
│   │                            `/about` 路由（外部脚本；24h 成功 / 1h 失败缓存）
│   ├── lib/board.js             /board、/list 行内状态与 opencode_board 共用的刷新器
│   ├── lib/routes.js            /api/opencode-client/* 宿主路由（15 条：12 条 UI + `/about`、`/upgrade`
│   │                            （deprecated，3.0.0 移除）+ `/list`（3.0.0 再评估））
│   └── lib/tools.js             30 个面向模型的 opencode_* 工具
└── lib/client.js                浏览器 bundle：「OpenCode Client」插件页区块

远端机器
└── opencode serve               OpenCode 2 HTTP API（`/api/*` + Basic）+ SSE
```

归档（`lib/session-archive.js`、`lib/auto-archive.js`）是**可逆的可见性运维**：只对持久化账本
证明由本插件委派创建的会话 `PATCH {archived}`，不改消息/历史，也不删除会话。

## OpenCode 2 分层

| 层 | OpenCode 2 | 代码 |
|---|---|---|
| 传输 / 认证 | 探测 `/api/info`（`client.server.info()`；Basic，用户名 `opencode`）；调用走 `@opencode/client`（`2.4.2`）；v1 应答以 `opencode.v1_unsupported` 拒绝 | `http.js`、`oc-client.js` |
| 会话读面 | `/info`、`/project`（`canonical`）、`/session`（`{data,cursor}`、`location.directory`；默认可见列表带 `archived:false`，历史聚合省略该参数，400 时去参重试一次 + 按 server 缓存能力位）、`/agent`、`/session/active` | `sessions.js` |
| 消息 | `content[]`；按 `cursor` 分页（首页 `order=desc`），输出反转为旧→新 | `sessions.js` |
| 模型 / 命令 / 工具发现 | `/provider` + `/model` + `/model/default`、`/command`、`/skill`、`/mcp`（`status` 对象）；无 tool-ids 端点 | `catalog.js` |
| 委派 / 提示词 | `{text,files:[{uri,name}]}`；agent/model 为会话状态（创建时写入或 `POST /session/{id}/agent` / `/model`）；`/prompt` | `delegate.js`、`session-run.js`、`run.js` |
| 完成检测 | `session.execution.succeeded` / `failed` / `interrupted` + `idle` 消息的 `outcome` | `events.js`、`delegate.js` |
| 交互 | 会话作用域 `/session/{sid}/permission/{rid}/reply {decision}`、`/session/{sid}/form` + `/reply {answer}` / `DELETE`；SSE 事件驱动 + run 作用域轮询兜底 | `interactions.js` |
| 工作区 | 异步 `/shell` → `/shell/{id}` → `/shell/{id}/output`、`/vcs/*`（`mode=working` / `branch` / `committed`）、原始 `/fs/read`、`/fs/find`（仅文件） | `workspace.js` |
| 管理 | `/fork {before}`、`/compact`、内置 `init` 命令、`/session?parentID=` | `manage.js` |
| 会话生命周期 | `PATCH /session/{id} {archived:true\|false}`（204）+ `session.get` 的 `time.archived` / `archived=true` 列表；可逆、仅委派会话，运行中默认拒绝（`force=true` 例外）；PATCH 后 404 只写 `archiveHandledAt` | `session-archive.js`、`delegation-registry.js` |
| 看板洞察 | `/experimental/session/stats`（tools=detail）+ 会话计数的窗口聚合；日序列只含 steps | `insights.js` |
| 技能使用 | 扫会话消息里的 `skill` 调用与 `input.id`（懒加载端点、10 分钟缓存、`truncated` 标记） | `skills.js` |
| 升级提示 | **2.3.0 起仅供 deprecated 的 `/upgrade` 路由（外部脚本）**：官方更新服务（本地 API 没有检查端点）；24h 成功 / 1h 失败缓存。客户端不再启动检查：无版本 chip、无详情页 badge、无 server 卡升级箭头 | `version.js` |
| 后台任务 | `/experimental/job`（实验性）列出运行中的任务；即使 `time.idle` 已置，看板仍显示 `background` | `jobs.js`、`observation.js` |
| 已移除的 v1 端点 | 无 share/tool-ids；文本 find 与会话 todo 用 v2 原生能力补回（workspace `grep`；todo 从 `todowrite` 推导），绝不静默返回空数据 | `sessions.js`、`catalog.js`、`workspace.js` |

读面在 `sessions` / `catalog` / `workspace` / `manage` 归一化，`tools.js` 和 `routes.js` 不判断
版本；`delegate.js` 与 `session-run.js` 负责提示词/完成检测；`interactions.js` 负责交互协议；
`events.js` 负责 v2 线上事件到 canonical event 的映射。

## 数据流

### 工具 / 路由调用（直接操作）

```text
模型工具调用 ──▶ lib/tools.js ──▶ lib/oc-client.js ──▶ @opencode/client ──▶ opencode HTTP API
HTTP 路由调用 ──▶ lib/routes.js ─┘
```

`oc-client.js` 每台 server（id + url + password）缓存一个 client，负责调用超时并把 client 错误
映射成 `OpenCodeError`；路径、Basic 认证与响应包络由 `@opencode/client` 负责。`http.js` 仍负责
`/api/info` 探测（自建最小 `@opencode/client` 实例的 `client.server.info()`，用公开 `fetch` 钩子记录
状态码做诊断，并恢复手工传输的保证：不跟随重定向、先解析 JSON 再看 content-type、8 MiB 上限；
避免 import `oc-client.js` 造成 `requireV2` 循环/自等待）、少量诊断调用的 Basic 认证与 v1 拒绝。
手工 `requestRaw` 现在只用于：v1 `/global/health` 诊断兜底、per-session permission/form 回退里的
parse-first 补读（旧构建裸数组 / 非 JSON 时才触发）、`scripts/e2e-live.mjs` 的 `/config/providers`；
其余调用都走生成的 client。tools / routes 不感知版本；
不支持的端点或参数在模块内转成明确的 `OpenCodeError` 或工具错误文本，不会退化成空数据。

直接调用从不经过远端模型：shell 命令、文件读取、git status/diff、目录列举、搜索、abort、
消息发送都是确定性的 HTTP 请求。

### 委派（agent 中介）

```text
原生 subagent provider
  → ensureSession（新建或复用；新会话标题 "dsh delegate: <任务摘要>" /
       "dsh subagent: <label> · <任务摘要>"，或显式 title=）
       新建：body 带 location.directory + agent/model
  → trackRun（activeRuns + 交互桥 + snapshot 失效）
  → prepareTurn（续聊：POST /session/{id}/agent、/session/{id}/model 写入会话状态）
  → buildPrompt（{text, files:[{uri,name}]}）
  → POST /session/{id}/prompt
  → 等待：SSE 完成事件 + 消息轮询兜底（有订阅 5s 间隔，无订阅 1.5s）
       session.execution.* / idle 消息 outcome
  → 结算：text output / structured；清理跟踪
```

原生 provider（`lib/provider.js`）实现 dsh 的进程外接缝
（`start → {id, result, dispose}`），并生命周期与原生 provider 路径一致。
详见 `docs/subagent-seam.md`。

异步派遣（`lib/activation.js`，工具 `opencode_delegate`）直接调 dsh 原生的
`ctx.subagents.startActivation({ provider, label, prompt, parent, signal, delivery: 'parent' })`：
工具在 activation 发布后立即返回，子代理树、catalog、完成通知与空闲会话唤醒都交给 dsh 运行时。
provider 按调用选择（`server` → `opencode-<id>`），一个工具服务任意多台远端：不需要每台一行
工具行，也不做自动路由。外部 provider 一次性（无 `send_message`），返回的 `childId` 就是远端会话
id，之后可用 `opencode_prompt(session=)` 续聊。自 1.4.1 起异步路径已支持 `schema`（结果校验后以
`Structured result:` 出现在完成通知）与远端 `agent`/`model`/`title` 选择（以插件私有的
`opencodeSelection` 字段随 activation spec 透传）；附件在异步路径不支持：把文件放进远端工作区
（1.5.0 的阻塞工具已于 2.0.0 移除）。

### SSE 管道

```text
每台 server：client.event.subscribe({signal})（@opencode/client）
  → SDK 负责 wire：GET /api/event（Basic）、SSE 帧解析、JSON 解码、共享连接
  → 插件负责 SDK 不提供的 supervisor：重连/退避、「200 后立即断开算失败」、放弃阈值 + 手动重试、
    心跳/连接看门狗、abort/dispose，以及 ClientOptions.fetch 钩子里的 body 帧守卫
    （单帧 >16 MiB 时整帧丢弃而不是终止整条流）；钩子同时保留 SDK 折掉的 HTTP status/content-type 诊断
  → normalizeEvent（lib/events.js）：session.text / reasoning / tool / step / execution.* /
    permission.* / form.* → canonical event
  → completionKind：仅 session.execution.*
  → observation hook（onEvent）→ GET /board 分区（needs-you / running / background / idle）
  → server.progress（tool、elapsed、tail）→ opencode_progress、GET /list.activeTool
  → 完成监听（execution.succeeded / failed / interrupted） → 委派等待
  → permission.asked / form.created → 交互桥（SSE 快路径）
  → 同一 canonical 事件也交给 run 作用域的 watchInteractions 轮询兜底
    （session 级 /session/{sid}/permission、/form）
```

手写 `GET /api/event` 解析与重连循环已在 2.1.0（SDK Phase 2）删除；SDK 本身不自动重连，
上面的 supervisor 仍然必须保留。可行性证据见
`docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`。

`GET /list` 的 `running` 计数不是 SSE 状态：路由自己用 `collectStatus`（`/session/active`）加
`server.progress` 计算。`lib/sse.js` 里的 `server.sessionState` 只写不读（`/board` 与 `/list` 都不读它）。

### 交互桥

```text
远端 permission.asked ──▶ interactions.handlePermission
  ├─ run 有 dsh agent 且 permission: ask → ctx.approval.request
  │    └ POST /session/{sid}/permission/{rid}/reply {decision: once|always|reject}
  └─ 否则                                → 确定性 allow/reject
远端 form.created ──▶ 仅工具发起的 run 转发（ctx.userQuestions.ask），否则拒绝
  └ POST /session/{sid}/form/{fid}/reply {answer:{key:value}}，取消用 DELETE
```

表单字段带类型（`string` / `number` / `integer` / `boolean` / `multiselect`），回答按字段
`key` 组装成 `{key: value}`；取消（reject / 用户关闭）走 `DELETE`。

## 设计决策

| 决策 | 理由 |
|---|---|
| 只支持 OpenCode 2，v1 在传输层拒绝 | 只维护一代读面，代码与测试都更小；旧 server 得到明确错误而不是静默降级 |
| 读面在 `sessions` / `catalog` / `workspace` 归一化 | 所有工具只消费统一形状，API 差异集中、可测试，不会泄漏到工具定义 |
| `@opencode/client` 锁定精确版本 | 升级是刻意行为：先验证兼容性，再单独发版抬高 pin |
| 探测一次并记录失败原因 | 401 表示密码错误；其它失败可在启动日志与 `server.versionProbe` 诊断，而不是静默 |
| 探测走 `@opencode/client`（`client.server.info()`），`requestRaw` 仅留三处兜底 | 探测用 `fetch` 钩子保留按状态的诊断（不跟随重定向、先解析 JSON、8 MiB 上限），最小实例避免 `oc-client` → `requireV2` 的循环/自等待；2.1.0 又把 SSE、`/probe` 的 info 校验与 per-session pending 传输迁到生成 client（旧构建的 parse-first 补读仍保留） |
| 传输失败一律抛 `OpenCodeError`，不降级为空数据 | 401、HTML/SPA、非 JSON、非 2xx、超时都是显式错误，避免“0 条结果”掩盖真实故障 |
| v2 无对应端点的能力：能补则补，不能补才显式失败 | 文本 find / session todo 用 v2 原生能力补回；share、tool ids 没有替代端点，返回明确错误/提示 |
| 结构化输出用 prompt 约束，而非 `format=` | schema 跨模型可移植，结果在本地校验 |
| 原生 subagent provider 只声明 `outputSchema` | schema 请求用「prompt 约束 + 本地校验」（`lib/structured.js`）兑现；`agentOptions`/`agentPreset`/`maxDepth` 无法兑现，仍在 start 前拒绝 |
| 共享同一条 session-run 生命周期 | 委派工具与原生 provider 不能在时序/中止/清理上产生漂移 |
| 模型白名单卡写入口与共享生命周期 | 远端模型状态只由 `ensureSession`（建会话）与 `prepareTurn`（切模型）写入；续聊读会话放在 `sendSessionMessage`，任何调用共享生命周期的入口都覆盖，工具层只补 `enum` 与 fork 预检；拒绝发生在任何远端写入之前 |
| 多 server 在客户端聚合 | opencode 没有服务端联邦 |
| 插件页以只读展示 + 打开 OpenCode 为主 | 深度编辑交互属于 OpenCode UI |

## 新增功能的检查清单

1. 在对应模块（`sessions`/`catalog`/`workspace`/`manage`）里加纯 API 辅助函数；使用
   `ocCall` + `@opencode/client`，不要把 HTTP 调用或版本判断写进 `tools.js`。
2. 新端点先核对 OpenCode 2 的路径、包络与目录作用域，并在 `test/v2-surface.test.js` 补用例。
3. 只有 Web 页面或外部客户端需要时才在 `lib/routes.js` 加路由。
4. 在 `lib/tools.js` 加工具（通过 `ctx.effect` 注册；依赖从 `lib/index.js` 传入）。
5. 需要新服务/选项时在 `lib/index.js` 里装配。
6. 新增应被冒烟检查的模块导出时更新 `scripts/check.mjs`。
7. 文档：README 功能列表、CHANGELOG、COMPATIBILITY、TODO 清单。
