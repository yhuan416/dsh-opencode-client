# dsh-opencode-client

<p align="center">
  <a href="https://github.com/yhuan416/dsh-opencode-client/releases"><img alt="release" src="https://img.shields.io/github/v/tag/yhuan416/dsh-opencode-client?label=release&sort=semver"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/github/license/yhuan416/dsh-opencode-client"></a>
  <a href="https://www.npmjs.com/package/dsh-opencode-client"><img alt="npm" src="https://img.shields.io/npm/v/dsh-opencode-client"></a>
  <a href="https://github.com/yhuan416/dsh-opencode-client/actions/workflows/publish.yml"><img alt="publish" src="https://github.com/yhuan416/dsh-opencode-client/actions/workflows/publish.yml/badge.svg"></a>
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D22-brightgreen">
  <img alt="dsh" src="https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.2-blue">
  <img alt="opencode" src="https://img.shields.io/badge/opencode-2.x-orange">
  <a href="https://github.com/yhuan416/dsh-opencode-client/actions/workflows/check.yml"><img alt="check" src="https://github.com/yhuan416/dsh-opencode-client/actions/workflows/check.yml/badge.svg"></a>
</p>

<p align="center">
  <a href="docs/assets/cover.png"><img src="docs/assets/cover.png" alt="OpenCode Client — 跨 server 看板、洞察与原生子代理后端" width="100%"></a>
</p>

> 中文 | [English](README.md)

**OpenCode 机群的观测台，同时是 dsh 的原生子代理后端。**
插件连接一台或多台远端 `opencode serve`，回答 OpenCode 自己的客户端回答不了的三件事：
**所有 server 上谁在跑、谁在等我、谁挂了**；再把任务委派进去，并把每台 server 注册为
dsh 原生 subagent provider（`opencode-<serverId>`）。

> **定位（0.6.0）**：会话访问是手段，不是目的。会话内的对话交给 OpenCode 自己的 TUI/Web
> （我们只做深链跳转）；这个插件负责跨 server 的看板、注意力聚合、以及面向 agent 的后端。
>
> **一核两轨（2026-11-27）**：`[observe]` 观测台（消费者＝**人**：看板、注意力、成本治理）
> **当前优先，先把观测做完善**；`[delegate]` 委派面（消费者＝**agent**：工具 + 原生子代理）
> 在后续版本逐步推进。两者共用同一套传输与版本探测核心。分轨路线图、HTTP 面决策与归档记录见
> `TODO.md` §1/§2/§7。
>
> **2.3.0 写面**：唯一新增的远端写是**可逆归档**——`PATCH /session/{id}
> {archived:true|false}`，只作用于本插件委派创建的会话（不删除、不改消息/历史）。归档只是
> 「默认视图可见性」开关；使用它的自动 sweep 默认关闭、仅在显式配置后运行。

**兼容性**：**仅支持 OpenCode 2.x**（`/api/*` + HTTP Basic 认证）。v1（1.18.x）在 0.7.2 冻结、
**1.0.0 移除**；探测到 v1 会直接报「requires OpenCode 2.x」。`apiVersion: auto|2` 仍可用，
`auto` 通过 `@opencode/client`（`client.server.info()`）探测 `/api/info` 并记录失败原因。上游基座
写在 `package.json` 的 `opencode.client` / `opencode.server` 里（不占插件版本号），`client` 与锁定的
`@opencode/client` 由发布门禁保证一致。详见 [兼容性与版本](#兼容性与版本)。

> **定位**：核心能力是把每台 OpenCode server 注册为 dsh 的**原生 subagent provider**
> （`opencode-<serverId>`，`lib/provider.js`），并把远端会话/工作区暴露为工具（
> `opencode_prompt`、shell/git/read/find、各类目录）。每台 server 的一次性工具行由 profile 的
> `toolName` 命名（下文示例用 `opencode_subagent_<server>`），不是 provider 本身的名字。嵌入的
> OpenCode Web UI 只是可选的完整功能入口，不替代 OpenCode 客户端。

## 界面

**看板** —— 一页看全所有 server：注意力、7/30 天洞察、30 天活跃度，以及下方空闲机群。

![OpenCode Client 看板](docs/assets/board.png)

**洞察** —— 概览卡、每日 steps 与活跃度热力图同一行。

![OpenCode Client 洞察](docs/assets/insights.png)

## 目录

- [界面](#界面) · [快速开始](#快速开始) · [架构](#架构) · [功能](#功能)
- [安装](#安装) · [配置](#配置) · [Subagent 接缝](#subagent-接缝)
- [文档](#文档) · [生态](#生态) · [兼容性与版本](#兼容性与版本) · [说明与限制](#说明与限制)

## 快速开始

```sh
# 1. 把插件装进 web profile（bundle 选择在重启时组合）
#    本地 checkout 也可以：dsh plugin --profile web add /path/to/dsh-opencode-client
dsh plugin --profile web add dsh-opencode-client

# 2. 至少配置一台 server（完整字段见「配置」）
#    OpenCode 2.x 还需要 server 密码：
#    config.servers: [{ id: server-a, url: "http://server-a:4096", password: "<OPENCODE_SERVER_PASSWORD>" }]

# 3. 重启 dsh web
dsh web
```

验证：

1. **设置 → 插件 → OpenCode Client** 出现服务器 / 工作区 / 会话区块
   （`GET /api/opencode-client/board` 能返回已配置的 servers）。
2. 让 agent 调用 **`opencode_sessions`** —— 能列出远端会话，说明到 `opencode serve` 的 HTTP
   链路端到端可用。
3. 可选：把该 server 暴露为原生 subagent（`opencode_subagent_<server>`）——见
   [Subagent 接缝](#subagent-接缝)。

真实环境的完整验收（需要一台真实的 OpenCode 2 `opencode serve`）：

```sh
OPC_LIVE_URL=http://server-a:4096 \
OPC_LIVE_PASSWORD='<OPENCODE_SERVER_PASSWORD>' \
OPC_LIVE_DIR=/home/user/workspace \
node scripts/e2e-live.mjs        # 或 npm run e2e；OPC_LIVE_INTERACTIONS=1 还会验证权限/提问桥接
```

`OPC_LIVE_PASSWORD` 对 OpenCode 2 必填。离线检查：`npm test`
（单元 + 传输层测试）或 `npm run check`（冒烟检查 + 测试）。

前提：远端 OpenCode 需从 dsh 宿主可达；`opencode serve` 默认绑 `127.0.0.1`，网络访问需绑
`0.0.0.0` 或走 SSH 隧道。**OpenCode 2 必须**在 serve 进程设置
`OPENCODE_SERVER_PASSWORD`，并在插件 server 配置里填同一个 `password`；
设置。

## 架构

OpenCode 的官方架构：`opencode serve` 暴露 OpenAPI HTTP 服务，"an opencode client can use"；
TUI / Web / SDK 都是它的客户端。本插件是另一个客户端，宿主在 dsh 里。

```mermaid
flowchart LR
    BROWSER["browser<br/>dsh Web UI"] -->|"same-origin HTTP"| DSH["dsh web<br/>host process"]

    subgraph PLUGIN["dsh-opencode-client plugin"]
        direction TB
        CLIENT["client bundle<br/>看板页 · 设置分区"]
        ROUTES["routes<br/>/api/opencode-client/*"]
        TOOLS["tools<br/>30 × opencode_*"]
        PROVIDER["provider<br/>opencode-&lt;serverId&gt;"]
        SSE["sse<br/>v2 /api/event"]
    end

    DSH --> CLIENT
    DSH --> ROUTES
    DSH --> TOOLS
    DSH --> PROVIDER

    ROUTES -->|"v2 HTTP API"| SERVER_A["opencode serve · server-a"]
    TOOLS -->|"v2 HTTP API"| SERVER_A
    PROVIDER -->|"v2 HTTP API"| SERVER_A
    ROUTES -->|"v2 HTTP API"| SERVER_B["opencode serve · server-b"]
    TOOLS -->|"v2 HTTP API"| SERVER_B
    PROVIDER -->|"v2 HTTP API"| SERVER_B

    SERVER_A -.->|"SSE"| SSE
    SERVER_B -.->|"SSE"| SSE
    CLIENT -.->|"iframe: native OpenCode UI"| SERVER_A
```

浏览器只与 **dsh 同源**通信 —— `lib/client.js` 渲染看板/插件页，在打开会话时用 iframe 嵌入
OpenCode 原生 UI。`lib/routes.js`（`/api/opencode-client/*`）与面向模型的 `opencode_*` 工具
（`lib/tools.js`）通过 `@opencode/client`（锁定 `2.4.2`，每台 server 一个实例）发出确定性调用；
`lib/provider.js`（`opencode-<serverId>`）和 `lib/session-run.js` 驱动委派运行；`lib/sse.js`
订阅每台 server 的 `/api/event` 事件流（Basic 认证、带重连），提供实时进度、完成判定与
权限/提问桥接。`lib/http.js` 每台 server 只探测一次 `/api/info`（走最小 `@opencode/client` 实例的
`client.server.info()`），加 HTTP Basic 认证，并对 v1 直接报错；`lib/oc-client.js` 负责 client 实例与错误映射。

### 观测台性能与数据流（1.1.1）

看板/洞察的数据流不是"一次性拉全再渲染"，而是**分层 + 渐进填充**：

- **客户端单调度器**：所有轮询（board / insights / activity / skills / usage）注册到同一个
  1s tick 的 keyed 调度器，按优先级（board > insights/activity > usage > skills）排队、
  并发上限 3、重任务串行、同 key in-flight 去重；`visibilitychange` 只保留一个监听，回页时只补刷已到期任务。
- **board store**：`/board` 的轮询收敛成一个共享 store（看板 / 注意力 toast / 设置页共用），
  5s 一跳，其中每 3 跳才 `refresh=1` 让远端重新采集，其余读宿主 observation 快照（`refresh=0`，
  内存读）；payload 序列化相同则不通知，内容没变的 tick 不触发任何重渲染。每台 server 的会话
  列表按 cursor 聚合最多 1500 条（整页 500 时 3 个请求即到上限，遍历本身最多 12 个请求），
  达到上限时 `/board`、`opencode_board` 与看板卡片都会显示截断提示。**短页不再直接当成结束**：
  短页且带非空 `cursor.next` 时追一页探针——探针为空说明是「幻影 cursor」（列表其实已结束），
  按 server 缓存 10 分钟，期间同型短页仍只发一个请求；探针有数据则说明 2.4.x/代理把
  `limit=500` 钳小了，继续按 cursor 聚合直到 1500 条上限或结束。短页且无 cursor 的 fast path
  不变（仍只发一个 list 请求）。
- **渐进填充 / 占位**：洞察区、远端条、看板首帧都先渲染骨架与等高占位（`asyncSlot`）；
  看板首帧按上次快照的**形状**（只存分组计数）预留分组，数据到达不撑页。首屏以下的两块
  （洞察 4 个列表面板、空闲会话）用 `LazyRender` 接近视口才建 DOM；空闲列表折叠态最多 12 张卡。
- **服务端 SWR + 预热**：`/insights`（60s）、`/insights/activity`（60s）、`/insights/skills`（600s）、
  `/usage`（60s）走内存 SWR（过期先返回旧值、后台单飞刷新，响应带 `at`/`stale`）；插件启动 8s 后
  空闲窗口串行预热 board / 7 天 insights / 30 天 activity；30 天活跃度的历史天按 `server+日期`
  永久缓存，只有今天 60s 短 TTL；`collectStats` 按 server 合并 in-flight。

想量化某次访问：控制台执行 `localStorage.setItem("dsh-oc-perf", "1")` 后刷新，观测台会记录
`board-skeleton / board-ready / board-idle / insights-core / activity / skills` 时间点与 >50ms 长任务、
滚动期间 >20ms 的帧间隔，`__dshOcPerf.dump()` 出表；该开关默认关闭、正常访问零开销。

更多：[ARCHITECTURE.md](ARCHITECTURE.md) · [docs/ARCHITECTURE.zh.md](docs/ARCHITECTURE.zh.md)。

## 功能

30 个面向模型的 `opencode_*` 工具、宿主 HTTP 路由，以及每台 server 一个原生 subagent
provider。**OpenCode 2 是唯一支持代际**：v1 在 0.7.2 冻结，**1.0.0 移除**；探测到 v1 会在传输层直接报错（[政策](COMPATIBILITY.md#v1-policy-removed)）。

### OpenCode 2 API 说明

OpenCode 2 移除了少量 v1 端点。其中两项（share 链接、tool-id 列表）没有 v2 替代，1.5.0 起从工具面
下线（host 路由仍返回明确错误）；两项通过 v2 原生能力补回，另两项仅 v2 可用：

| 能力 | OpenCode 2 行为 |
|---|---|
| `opencode_find` 的 `kind=text` | **已补回**：无内容搜索端点，改用异步 shell 跑工作区 `grep`（字面子串，最多 100 条） |
| `opencode_session_info` 的 todo 列表 | **已补回**：移除了 `/session/{id}/todo`，改为从最后一次 `todowrite` 工具调用推导 |
| `opencode_usage` | **仅 OpenCode 2**：`GET /experimental/session/stats` 聚合会话数/步数/token/成本/工具成功率，并含按模型归因与（宿主路由 `?group=directory`）按目录成本 |
| 后台任务（看板/进度） | **仅 OpenCode 2 · 实验性**：`GET /experimental/job` 列出活过回合的工作（如会话已 idle、脚本仍在跑）；显示为 `background` 状态 |

OpenCode 2 上插件还会替你吸收这些 API 差异：

- 会话携带 `location.directory`；session / message / diff 结果归一化成同一形状。
- prompt 是 `{text, files}`；`agent` 与 `model` 是会话状态
  （`POST /api/session/{id}/agent|model`）。
- 完成判定来自 `session.execution.succeeded|failed|interrupted` 事件。
- 权限审批使用 `once|always|reject`；提问变成带类型字段（string / number / integer / boolean /
  multiselect）的 form。
- `opencode_shell` 在会话工作区异步执行（提交、轮询、读输出）；输出按 cursor 翻页（最多 1 MiB），
  截断时明确给出 exit/signal。
- `opencode_summarize` 映射为 `compact`（使用会话自身 model，`model` 可省略）；
  `opencode_init` 执行内置 `init` 命令；`opencode_git_diff` 把 `git` 映射为 `working`；
  `opencode_find` 会把 glob 查询重试为纯子串（端点不认 `*`/`?`）。

### 子代理委派

- **原生子代理** — provider `opencode-<serverId>`，配合 `@deepseek-ai/dsh-tool-subagent` 可暴露
  一次性执行的 `opencode_subagent_<server>` 工具。
- **异步委派（推荐）** — 工具 `opencode_delegate` 把远端 agent 作为 dsh 原生子代理发起，立即返回：
  子代理在后台跑，完成时 dsh 投递完成通知（空闲会话会被唤醒），同一条消息里的多个调用并发执行。
  `server=` 每次显式选机——一个工具服务任意多台远端，不自动路由、不需要每台一行工具行。支持
  `schema=`（结果校验后以 `Structured result:` 出现在完成通知里）与远端 `agent=`/`model=`/`title=`
  选择；附件暂不支持。它是一次性的，之后可用 `opencode_prompt(session=)` 继续那个远端会话。
  异步路径不支持附件：把文件放进远端工作区、让远端读取。阻塞工具与 `POST /delegate` 已在 2.0 移除。
  **已完成**的委派在 dsh 消费结果后会自动把远端标记为已读（看板「刚完成 · 未查看」只留给失败/中止的
  运行）；某台 server 设 `autoSeenDelegations: false` 可让完成的委派继续保持未读。工具结果与完成通知里带 OpenCode Web UI 深链
  （`/server/<base64url>/session/<id>`）——dsh 子智能体列表对 `mode: external` 条目是禁用点击的，
  深链和插件看板卡片才是打开远端会话的入口；`sessionLink: false` 可关掉通知里那行 provenance。
- **回合制续聊** — `opencode_prompt` 向已有远端会话发一条消息（默认 fire-and-forget，
  `wait=true` 则阻塞等本轮结束）；用 `opencode_messages`/`opencode_progress` 读回复，再发下一条。
  远端会话可跨 dsh 回合长期存活。fire-and-forget 且 `delivery=steer|queue` 时返回值带 `inboxId`
  （OpenCode 2.4 回 `SessionInboxUser`），可直接用 `opencode_inbox` 改投递/取消，不用先 list 一次；
  `wait=true` 行为不变、不返回 inbox id。
- **完成等待** — SSE 事件驱动（远端结束立即返回），5s 轮询兜底，再阻塞等待。
  完成判定来自 `session.execution.succeeded|failed|interrupted`。完成的等待轮次被 dsh 消费后同样
  自动点掉远端未读（某台 server 设 `autoSeenDelegations: false` 关闭）。
- **实时进度** — `opencode_progress`（当前工具/步骤、耗时、输出 tail），由 SSE 工具事件驱动；
  委派完成由 SSE 完成事件触发。
- **中止** — `opencode_abort` 停止远端运行中的会话（`session.interrupt`）；等待中的
  委派会返回 abort 错误而不是继续挂起。注意：同一轮次内 dsh 会串行执行工具调用，因此 abort
  需从**另一个会话/agent** 发起，无法抢占同轮次里阻塞中的 `opencode_prompt(wait=true)`。
- **附件** — 异步委派不支持附件；把文件放进远端工作区（或远端可读路径），在任务里引用。

### 会话与消息

- **服务配置** — `servers: [{ id, label?, url, password?, directory? }]`，可带每台 server 的默认
  `agent` 与 `model`。
- **发现** — `GET /api/opencode-client/list`（每台 server 的健康 / 版本、running 计数、当前工具，
  以及按目录分组的 sessions；目录取自 `location.directory`）。`/list` 在 1.x 兼容承诺内，
  保留到 3.0.0 再评估。
- **看板工具** — 工具 `opencode_board`（needs-you / running / background / idle 分区，以及
  `health:` 行：探测状态、事件流当前状态与最后错误）；Web 看板从
  `GET /api/opencode-client/board` 读同一份数据。完成的委派在 dsh 消费结果后会自动点掉远端未读，
  不再滞留在「刚完成 · 未查看」；失败/中止的运行仍留在那里，直到你打开它。默认可见列表带
  `archived=false`（实测 OpenCode 2.4.2 省略该参数时归档会话也会返回），但过滤是**调用方
  作用域**的：`/usage`、insights 与 skills 继续用「含归档」列表，保证与 stats 对账；2.0–2.3
  或严格代理拒绝该参数时同一请求去参重试一次、按 server 缓存能力位，并在
  `archivedFilter: 'unsupported'` 标注后回退 2.2.1 形状（含归档），不会让整台 server 的看板
  因此退化离线。同一条能力位也覆盖 `archived=true`（归档计数/归档状态分区）：一旦判定不支持，
  插件不再反复试探，归档计数报 `supported:false`，归档状态显示 `unknown` 而不是拿「去参回退」
  的结果把归档会话误标成 active。
- **会话列表** — 工具 `opencode_sessions`；每行在服务端提供时带
  model（含 `#variant`）、agent、outcome 与 cost。`archived=true` 列出归档会话。列表走
  **自然分页**：每次每台 server 取一页 `limit` 条（默认 50、上限 200）并返回服务端自己的
  `nextCursor`，`cursor` 从刚打印的最后一行之后继续（`limit=50` 的第 2 页首行是第 51 行，
  连续翻页无跳号/重复）；单机 profile 无需传 `server=`，多 server 需先 `server=<id>`（cursor
  只对单台有效）。看板仍是独立的有界聚合（每台最多 1500 条；短页 + 非空 cursor 先探一页，
  幻影 cursor 按 server 缓存 10 分钟）并在卡片/页面上单独提示截断。
- **会话消息** — 工具 `opencode_messages`（含 text / tool /
  file part；`content[]` text/reasoning/tool part 会归一化）；tool 行带调用入参摘要与输出首行，
  `type=` 可按消息类型过滤（服务端过滤）；可用来判断某会话是否值得续用。
- **会话信息** — 工具 `opencode_session_info`（title/summary/todos/diff、model#variant、agent、
  parent/fork 来源与时间；无 model 时显示 `(server default)`；todo 从 `todowrite` 推导）。
- **上下文占用** — 工具 `opencode_session_context`（**只读**，需 OpenCode ≥ 2.4；更老的 server 会
  得到版本提示而不是裸 404）：远端模型当前实际携带的上下文——总消息数、按类型计数、最早/最新时间、
  成本、最新几个消息 id，以及两种 token 口径：逐条 assistant 求和 = **消耗量**，不是当前窗口
  （缓存上下文会重复、会高估窗口）；`window:` 行用「最后一条 assistant 的 input + cache.read」
  近似当前窗口。**不返回消息正文与 tool 输出**（端点
  返回的是整个上下文窗口）；续聊前可用它判断会话有多满。
- **委派台账** — 每次委派（原生 `opencode-<id>` provider）在本进程留一行：
  server、任务、目录、耗时、结果、失败身份（`errorName`/`errorCode`）、该会话的 tokens/成本与父会话。
  用 `opencode_delegations` 或 `GET /api/opencode-client/delegations` 读（`DELETE` 清空），设置页显示最近 5 条。
  **连会话都没建成的失败也会留痕**——那通常是最需要先看的失败。
- **会话管理** — `opencode_fork`、`opencode_children`、`opencode_summarize`（mutating；映射为
  `compact`，使用会话自身 model，`model` 可省略）、`opencode_init`（写 AGENTS.md，需
  `confirm=true`；执行内置 `init` 命令）。
- **可逆归档** — 工具 `opencode_session_archive`：`action=list` 最多列 50 个**本插件委派创建**的
  会话（server/session/标题/创建时间/stopReason/归档状态，**不含消息正文**；两个归档分区都会
  按 cursor 最多读 3 页 ≈1500 行，触顶时给 `truncated` note）；
  `action=archive|unarchive` 通过 `PATCH /session/{id}` `{archived:true|false}` 隐藏/恢复
  （需 OpenCode ≥ 2.4；当前 SDK 已透传该字段）。**运行中的委派（`stopReason` 为空）默认拒绝
  归档且零 PATCH**，`force=true` 才强制——避免把正在工作的会话从看板隐藏。进程在 settle 前
  被杀留下的孤儿行在 24h 后按 `aborted (stale)` 载入（`settledAt=createdAt`）：实时状态可读且
  空闲时手工归档免 `force`，实时判活读取失败时仍要求 `force=true`（不静默隐藏可能仍活跃的会话）；
  归档/handled 行按 tombstone 单独上限 5000 保留（不随 live 2000 淘汰），恢复窗口更长。账本显示已 settle
  但远端仍在跑（续聊过：看板 observation 行，或 `session.get` 的 `time.busy > time.idle`）同样
  默认拒绝；实时状态读不到时退回只判账本（工具描述已写明）。归档/恢复成功后同时清掉两种列表
  快照，看板立即换边而不是最多等 10s。server 不支持归档过滤（2.0–2.3 或严格代理）时，list 的
  归档状态显示 `unknown`（绝不写 active）并说明原因。资格只看持久化委派
  账本（经宿主 `storageDomain` 落盘，最小字段 server/session/时间/原因，不存 prompt 与凭据；
  假设一个 domain 只有一个写者＝一个 profile 一个 dsh 进程）；**不是委派创建的会话会明确拒绝
  且不发任何请求**；不提供删除。确认语义与自动 sweep 一致：PATCH 后 `session.get` 404 只写
  `archiveHandledAt`（不写 `archivedAt`），GET 失败/未确认不写永久标记（只记 sweep 重试 + host
  日志）。profile 未挂载 `storage-domain` 时账本退化为内存并如实提示——重启前委派的会话会显示为
  未知，而不是猜测。只覆盖**本版之后、本插件创建的委派**：≤ 2.2.1 没有持久化账本，升级前的
  存量不会被自动归档（不猜）。`action=unarchive` 清 `archivedAt` 但保留 `archiveHandledAt`，
  所以 sweep 不会追着再归档你恢复过的会话；唯一的升级迁移例外（升级前手动恢复的存量没有
  `archiveHandledAt`，可能被首个 sweep 再归档一次）见 [COMPATIBILITY.md](COMPATIBILITY.md)
  的范围 D 升级说明。`opencode_search` / `opencode_children` 仍能看到归档会话：归档只影响默认视图。
- **会话搜索 / 诊断** — `opencode_search`（通过列表端点的 `search` 过滤）、
  `opencode_mcp`（MCP 服务状态）。
- **多 server** — 以数组配置，由客户端聚合（OpenCode 服务端没有联邦 API）。

### 目录与工具发现

- **Agent 目录** — 工具 `opencode_agents`（primary/subagent，native/custom）；
  委派前可用它挑 agent 名。
- **目录类** — `opencode_models`（provider/model，凭据已脱敏）、`opencode_commands`、
  `opencode_skills`、`opencode_references`。
- **命令执行** — `opencode_command` 在会话内执行远端命令（如 `init`）并返回最终文本。

### 工作区与 git

- **工作区操作** — `opencode_shell`、`opencode_git_status`、`opencode_git_diff`、
  `opencode_read_file`、`opencode_find`（`kind=file` 搜索路径、`kind=dir` 搜索目录；
  `kind=text` 用工作区 grep 兜底）。
- 这些都是确定性的直连调用（不经过远端模型）：核对远端 agent 改了什么、读文件、跑命令或搜索
  工作区。
- `opencode_shell` 在会话工作区异步执行（提交、轮询、读输出）；
  `opencode_git_diff` 接受 `committed`/`branch`/`working`（`git` 映射为 `working`），
  另支持 `untracked=files|folders` 与 `base=<ref>`。

### 权限与事件

- **权限审批** — `permission: ask`（默认）把远端权限请求转成 dsh 审批卡（`once`/`always`/`reject`
  由你决定）；`allow` = **显式全自动旁路**（不问、直接 `always`），`reject` = 全拒，供无人值守部署。
  `ask` 的最终表现按场景不同：委派运行（有 agent 在作用域）→ 宿主审批卡；无主会话（你自己在
  TUI/Web 开的）→ 请求**挂起**进看板「需要你」，到会话里回答；拿不到审批服务时 → 自动 `always`
  并在插件日志打 warn。所有请求都会记入**权限诊断**：`/board` 的 server 对象带 `permissions`
  （次数 / 用户批准 / 自动放行 / 拒绝 / 挂起 + 最近 20 条 action/resources），看板远端卡显示
  「权限 N · 自动 M」（有自动放行时告警色）——「远端没问」与「问了被静默批准」因此可以区分。
- **提问桥接** — 工具发起且**有 dsh agent 在作用域**的运行会把远端提问转发到 dsh 用户提问 UI；
  没有 agent 的 run（HTTP `/delegate` 路径）或没有 dsh run 的会话（例如你自己在 OpenCode TUI / Web
  里开的）提问默认**挂起**，进入看板
  「需要你」并触发通知，等你到会话里回答；`question: reject` 供无人值守部署显式跳过（直接
  dismiss）。提问是带类型字段（string / number / integer / boolean / multiselect）的 form。
  **多客户端共享同一个 OpenCode server 时**，谁先看到 form 谁就能回答/dismiss：请让所有 dsh
  客户端的 `question` 配置保持一致——还配着 `question: reject`（或旧版本插件/旧 Web 构建）的
  客户端会抢先把 form dismiss 掉，看板上的「需要你」卡就一闪而过。
- **实时** — 每台 server 常驻 SSE（`/api/event`），带重连；权限/提问快速应答，
  实时状态由看板通过 `GET /api/opencode-client/board` 读取（`/events`、`/status` 镜像路由
  已在 2.1.0 裁剪）。
- **轮询兜底** — 委派运行期间权限/提问会被应答：SSE 事件立即处理，流不可用时有 15s 轮询兜底。

### UI

- **观测台（主面板，0.6.0）** — 左侧栏 `OpenCode` 打开的是**卡片看板**，不是内嵌页面：
  「需要你 / 运行中 / 异常」跨远端平铺置顶，「空闲」按（远端, 目录）分组；顶部远端筛选胶囊记住选择；
  点卡片在浮层里打开该会话（Esc 或顶栏关闭，浮层自带「新标签打开」）。数据来自
  `GET /api/opencode-client/board`，5 秒轮询、页面不可见即停。委派出去的会话卡带「委派」chip
  （hover 显示 kind / model / 状态 / 耗时 / parent）；下方「委派台账」面板展示本进程的委派历史
  （最新 5 行可展开；台账仅本进程，dsh 重启即清空）；chip 在客户端与看板快照 join，面板是独立的
  最近 50 行列表（按远端 chip 过滤）。
- **插件页** — 「OpenCode Client」分区：服务器/工作区/会话、会话 id、当前工具、查看消息、
  新建会话。
- **内嵌 OpenCode UI** — 服务器行「打开」按钮在浮层里打开真实 OpenCode Web UI；看板卡片在面板内用
  面板内视图打开该会话，顶部「← 返回」回到看板、「↗ 新标签」作为兜底（嵌入的无外壳视图，
  顶栏由面板提供；内容仍是真实的 OpenCode Web UI）。嵌入的是完整客户端（流式、工具卡片、diff、
  权限），无需重实现。
- **用量与归因（0.7.1 / 0.8.0）** — per-server 卡显示今日 token/成本，看板有「刚完成 · 未查看」分区，
  设置页显示近 7 天按模型/按目录归因（`reconciled` 会标出与 stats 总额不一致）。
- **机群健康（0.8.0，1.2.1 重整）** — 看板与设置页显示 API 版本漂移、探测失败原因，以及事件流的
  **当前状态**（重连中 / 已停止 + 最后错误原因）。终身重连次数只作诊断：恢复过的流就是健康的，
  不再常驻告警。
- **后台任务（0.8.0）** — 回合结束但 shell 脚本仍在跑的会话显示为「后台运行」，带命令与已跑时长，不再看起来像空闲。
- **洞察（0.9.0）** — 看板页顶部展示近 7/30 天：会话数、Tokens、费用、缓存命中率、每日 **steps** 柱状、
  **独立 30 天活跃度热力图**（与六张卡、steps 柱状图同排；GitHub 风格周列 + 月份标签，
  可切换 **会话 / Token消耗**；按日 stats 聚合，10 分钟缓存）、模型/项目 Top、**MCP/自定义工具**（按 server 分组，内置 shell/read/write 不占版面）、
  **技能加载**按名计数；除独立 30 天活跃度外都是窗口内口径，脚注写明 OpenCode 无法提供的东西
  （逐日费用、token 构成、耗时拆解）。技能名来自懒加载的消息扫描（`/insights/skills`）；
  活跃度由 `/insights/activity` 提供（固定 30 天，会话/Token 二选一）。
- **插件自身身份（名称 / 版本 / 仓库）—— 静态「关于」块** — 插件设置区底部的「关于」块只显示插件名、
  宿主报告的已安装版本和仓库链接，**不再自带升级检查**：2.3.0 起移除「可更新到 / 已是最新版本 /
  重新检查」及自动检查请求与定时器（它会与宿主插件管理器的结论不一致）。**版本更新请使用上方插件管理器
  的「版本 / 更新」入口**：那里列出可用版本并直接执行更新。`/about`、`/upgrade` 两条 HTTP 路由仅为兼容
  外部脚本保留，插件 UI 不再调用；两者均已 **deprecated**，计划 **3.0.0 移除**。
- **入口** — 左侧栏 `OpenCode` 入口打开看板；服务器行与看板卡片负责打开内嵌 UI。已去掉会话头
  按钮与右侧栏标签页。

## 安装

> 装到**另一台机器**（含 Windows / DSH Desktop、多 server 配置、排障）见
> **[docs/INSTALL.zh.md](docs/INSTALL.zh.md)**。

```sh
# 方式一：dsh 插件管理装 npm 发布版（推荐：不用 clone、不依赖 git）
dsh plugin --profile web add dsh-opencode-client

# 方式二：装本地 checkout 或显式 git spec（开发用）
dsh plugin --profile web add /path/to/dsh-opencode-client

# 方式三：脚本写入 profile（deps + bundles + 起始 server 行）
bash scripts/install-into-profile.sh http://server-a:4096 server-a
```

手动方式（profile）：

```json
{
  "dependencies": { "dsh-opencode-client": "^1.2.0" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-opencode-client"] } }
}
```

装本地 checkout 时把依赖值换成 `"file:/path/to/dsh-opencode-client"`。

之后需重启 `dsh web`：bundle 选择在启动时组合。

## 配置

> 界面里也能增删改远端：设置 → 插件 → dsh-opencode-client 的远端列表可「编辑」显示名 / 地址 /
> 新密码（留空字段不变；密码从不回传客户端，所以改其它字段不会把它弄丢）。

```yaml
- id: opencode-client
  name: dsh-opencode-client
  config:
    servers:
      # OpenCode 2.x：serve 进程需设置 OPENCODE_SERVER_PASSWORD=<secret>，
      # 插件配置的 `password` 填同一个值（HTTP Basic，用户名固定 "opencode"）。
      - id: server-a
        label: server-a opencode 2.x
        url: http://server-a:4096
        apiVersion: auto            # auto（探测 GET /api/info）| 2（v1 会被拒绝）
        password: "<OPENCODE_SERVER_PASSWORD>"
        # directory: /home/user/workspace   # 调用方未给目录时的默认远端目录
        # agent: plan            # 委派默认 agent
        # model: deepseek/deepseek-chat      # 默认模型 "provider/model"
        # allowedModels: ["token-plan/deepseek-v4.1-flash#high"]   # 可选：本机委派可用的模型（[] = 退出整机列表）
        # autoSeenDelegations: true          # 委派/等待完成被 dsh 消费后自动标记已读（默认开）
    permission: ask              # ask（默认，审批卡）| allow | reject
    question: ignore             # ignore（默认：挂起 + 看板「需要你」+ 通知）| reject（无人值守时直接 dismiss）
    pathMap:                     # 本地/远端路径布局不同时
      - { from: /home/user, to: /home/user }
    sessionLink: true            # 完成通知里带「server + 远端会话 id + Web UI 深链」的 provenance 行（默认开）
    routing:                     # 多 server 的子代理派发（servers > 1 时默认开启）
      providerName: opencode-auto
      policy: [directory, sticky, least-busy, round-robin]
      sticky: true               # 同一父 agent 的子代理固定在同一台
      failover: true             # start 发布前失败时换下一台
    delegate:                    # 委派生命周期（整机生效）
      autoArchiveAfterHours: 0   # 0 = 关闭（默认）；72 = completed 的委派会话完成 3 天后自动归档
      waitMs: 900000             # 一轮 turn 的等待上限（毫秒，默认 15 分钟）；0 = 不设上限
      # allowedModels:           # 可选：委派模型白名单；注释掉 = 不限制
      #   - "token-plan/deepseek-v4.1-flash#high"
      #   - "xai/grok-4.7#*"
```

`delegate.autoArchiveAfterHours`（默认 `0` = 关闭）开启自动 sweep：每小时最多一次，把「运行
**completed** 且完成超过 N 小时」的委派会话**可逆归档**。值必须是 YAML **数字**（不加引号写
`72`；写成字符串 `"72"` 会回落 `0`），小于 1 分钟的正数也按关闭处理；激活后先等约 2 分钟跑
第一轮，之后每小时一轮。只碰持久化委派账本证明由本插件创建的会话，跳过
`error`/`aborted` 与已归档会话，单轮上限 50 次尝试；每次写前先 `session.get`——完成之后又被
手动续聊的会话本轮 deferred，只写**独立 skip 标记** `activityDeferredAt`（不是
`archivedAt`/`archiveHandledAt`），之后的 sweep 不再把它计入单轮 50 条配额、每 24h 才复查一次；
会话已消失的只 retire；某个 server 的归档端点疑似不可用会冷却 1 小时而不是逐行硬打；且
**不会追着**再归档你用 `opencode_session_archive action=unarchive` 手动恢复的会话。只覆盖
**本版之后、本插件创建的 completed 委派**（v2.2.1 及更早版本没有这份账本），且仍是**实验性**
选项：在未包含 deferred 修复的构建上不要在生产启用。归档就是同一条可逆的
`PATCH /session/{id} {archived:true}`（不删除、不改消息/历史）；profile 未挂载 `storage-domain`
（内存账本）时 sweep 暂停——内存账本无法跨重启识别委派来源。最近一次 sweep 可在
`GET /api/opencode-client/board` 的 `autoArchive`（默认关闭时也在，`enabled:false`；
`lastSweepAt`、`lastArchived`、`lastError` …）与 host 日志里查看。

`delegate.waitMs`（默认 `900000` = 15 分钟；必须是 YAML **数字**，写成字符串 `"0"` 会回落默认、
不是无上限）是一轮 turn 的等待上限，作用于
`opencode_delegate`、`opencode_prompt(wait=true)`、`opencode_command` 与 `opencode_init`；`0` 表示
不设上限（等 CI / pipeline 这类长任务）。到点只是**停止等待**并返回 `opencode: timeout`：插件不再
中止远端会话（dsh 在 activation 结算后会 dispose；dispose 现在只在「尚未结算」即真正取消时
`POST /interrupt`），该轮继续在远端跑，可用 `opencode_progress`、`opencode_prompt(session=)` 或
看板接着看。要主动停掉远端运行请用 `opencode_abort`：超时结算时交互桥、账本行与已读标记都已释放，
那个 turn 会在**无人值守**下继续跑（权限/提问不再路由），请尽快续看或中止。续看时用
`opencode_prompt(session=...)` 的默认 `wait=false` + `opencode_progress` 轮询；远端还在跑时不要再用
`wait=true` 追这一轮——它追踪的是该 session 的**下一次完成**，可能就是那个还在跑的 turn。

`delegate.allowedModels`（整机，可选）与 `servers[].allowedModels`（per-server 覆盖）限制插件能写进远端
会话的模型 ref。条目是精确 ref：`provider/model` 只允许该模型的默认推理档，`provider/model#variant` 只允许
那一档（如 `#high`），`provider/model#*` 允许它的所有档位，`#default` 等同「不写 variant」。匹配精确、大小写
敏感。server 级列表**替换**整机列表；显式写 `allowedModels: []` 是文档化的「退出整机策略」写法，该机不受限制。

白名单生效时：`opencode_delegate` 必须显式给 `model=`（或该 server 配了在白名单内的 `servers[].model` 默认值）；
`opencode_prompt` 带 `model=` 的切换要校验；不带 `model=` 的续聊会读一次会话、拒绝被人改到名单外的会话；
`opencode_fork` 也不会复制一个钉在名单外的会话。所有拒绝都发生在**任何远端写入之前**，被拒的模型不会创建
会话、也不会切 agent；报错会说明被拒 ref（不是调用方传的，会标出来源：`servers[].model` 默认值 / 会话
当前模型）、白名单，只差推理档时给出 `did you mean …#high?`。

`#*` 是**列表标记，不是可传的值**：`model="…/…#*"` 会被拒绝（否则会把字面量 `*` 当 variant 发给远端）。要
「默认档」就写 `provider/model`。

配了白名单时，`model` 工具参数只有在**所有 server 都受限、且没有任何 `#*` 条目**时才以 `enum` 广告允许值
（只要有一台不受限，任何模型在那台都合法；通配无法枚举——部分枚举会让 schema 拒掉合法选择）。`enum` 只列
规范写法：`provider/model#default` 策略上被接受但不会出现在 `enum` 里；被 schema 拒掉的值到不了工具层，所以
`did you mean` 是工具正文的提示，不是宿主 schema 的报错。`opencode_models` 会标注限制（模型仍全部列出）。

无法解析的条目会被丢弃并在启动时告警；某个 server 声明的列表若没有任何有效条目，整机列表仍然生效，
若最终什么都不剩则委派不受限——两种情况都在激活时打印日志，`servers[].model` 在名单外或写成 `#*` 同样告警。YAML 里请给条目加引号：`#` 前有空格会被当成注释，`- token-plan/flash #high` 实际是裸 ref `flash`。

边界：这是对**插件自己写入**的准入控制，不是 ACL——人在 OpenCode UI 里改模型、OpenCode agent 自带 model 配置、
`opencode_summarize` / `opencode_command` / `opencode_init` 用会话当前模型跑（OpenCode 2 下那里的 `model=` 被
忽略，没有写入可校验）都在范围外；续聊校验在**读不到会话报告**或会话没有 model 时按放行处理（没有观测不等于
违规，那次校验本身也不写任何东西）。绑定到 `opencode-<id>` 的 dsh 子代理行无法传 model，请给该 server 配
`servers[].model` 默认值，否则那些行会被拒绝。

整机白名单可直接在插件设置页编辑（文本框，一行一个 ref），也可以走
`GET|POST /api/opencode-client/policy`；写操作经宿主 config-editor，插件会重载并在启动日志里重新播报
生效清单。`POST` 体为 `{ fleet?: string[], servers?: { [id]: string[] | null } }`：`fleet: []` 清空整机
列表，`servers[id] = []` 保留「该机不受限」，`null` 删除覆盖。与配置加载器（丢弃非法条目并告警）不同，
写接口遇到无法解析的 ref 直接回 400，保证界面不会「看似保存、实际没生效」。per-server 覆盖目前仍走
API/配置；设置页会显示每台的实际模式（`继承整机` / `本机自定义` / `本机不受限`）。

`servers[].allowedModels` 和 `autoSeenDelegations` 一样是 server 级字段：`servers/update` 会保留，但
`POST /servers` 是整条替换，重新添加同 id 的 server 会把它丢掉。

`autoSeenDelegations` 是 server 级字段：通过 `servers/update` 编辑会保留它，但 `POST /servers` 是整条
替换，**重新添加同 id 的 server 会把它重置回默认 `true`**——需要 opt-out 时请重新填
`autoSeenDelegations: false`。

`apiVersion: auto`（默认）每台 server 通过 `client.server.info()` 探测一次 `/api/info`。401 表示密码缺失或错误；
其它探测失败会记录在 `server.versionProbe`（启动时打印一次）并以明确错误呈现。返回 v1 的
server 会被 `opencode.v1_unsupported` 拒绝。可用 `apiVersion: 2` 跳过探测。可先自检：
`curl -u opencode:$OPENCODE_SERVER_PASSWORD http://host:4096/api/info`。

### 注册为原生 subagent

```yaml
- insert:
    - id: tool-opencode-server-a
      name: "@deepseek-ai/dsh-tool-subagent"
      config:
        provider: opencode-server-a   # "opencode-" + server id
        maxDepth: provider-managed
        toolName: opencode_subagent_n100
```

### 多台 server：`opencode-auto`

`opencode-<server>` provider 与单台 server 绑定，因此一个工具行永远派发到同一台机器。配置了多台
server 时，插件额外注册一个路由 provider `opencode-auto`（可用 `routing` 配置），每次 start 依次
决策：

1. `directory` —— `directory` 覆盖子代理 cwd 的那台（需要各 server 配置 `directory`）；
2. `sticky` —— 该父 agent 的第一个子代理落在哪台，后续仍落那台；
3. `least-busy` —— 运行中会话最少的一台（`/session/active`），并列时轮转；
4. `round-robin` —— 其余情况下轮转。

若 start 在 run 发布前失败（不可达 / 5xx / 超时），`failover: true` 会换下一台候选；选中的 server
会写进会话标题（`dsh subagent: <label> · <任务摘要> @server-a`）并打日志。工具行示例：

```yaml
- insert:
    - id: tool-opencode-auto
      name: "@deepseek-ai/dsh-tool-subagent"
      config:
        provider: opencode-auto
        maxDepth: provider-managed
        toolName: opencode_subagent_auto
```

每台 server 配置 `directory` 才能启用目录路由；不配则退化为 sticky / least-busy / round-robin。
**续聊不路由**：远端会话 id 属于某一台 server，续聊请用固定工具或给 `opencode_prompt` 传
`server`。

## Subagent 接缝

原生 `opencode_subagent_<server>` 工具接入 dsh 的 `ctx.subagents` provider 接缝。
契约、能力映射与已应用的优化（父 agent 归属、事件驱动等待、幂等 dispose）见
[docs/subagent-seam.md](docs/subagent-seam.md)。异步委派与原生 provider 复用同一条
session 运行生命周期（`lib/session-run.js`）：同一套建会话、交互跟踪、异步 prompt + SSE 完成
等待与中止逻辑。原生 subagent 会话标题为 `dsh subagent: <label> · <任务摘要>`，插件页可直接识别（页面现在也
显示会话 id 和运行中服务器的当前工具）。provider 会如实上报 `stopReason`——只有明确的正常完成
（`finish=stop` / `tool-calls`）才算 `completed`；`length` 映射为 `max-tokens`、
`content-filter` / `safety` 映射为 `refusal`，`error` / `unknown` / 缺失保持 `error`（诊断里带
远端错误身份，仅上报 `rawFinish` 的成功轮次会先归一化），dsh 的结算通知会显示"ran out of room"/
"declined the task" 而不是笼统的完成；被拦截/未知结束不会被误判为完成（未读点保留）。多台 server
时由 `opencode-auto` 路由（见上）。

## 文档

- [ARCHITECTURE.md](ARCHITECTURE.md) —— 模块地图、数据流、设计决策
- [docs/ARCHITECTURE.zh.md](docs/ARCHITECTURE.zh.md) —— 中文架构（与 ARCHITECTURE.md 对应）
- [docs/TOOLS.zh.md](docs/TOOLS.zh.md) —— 中文工具总览：30 个 `opencode_*` 工具、参数、只读/可变
- [COMPATIBILITY.md](COMPATIBILITY.md) —— dsh / OpenCode 兼容性矩阵与版本策略
- [CONTRIBUTING.md](CONTRIBUTING.md) —— 开发环境、测试、提交/PR 与发布策略
- [SECURITY.md](SECURITY.md) —— 支持版本与私下漏洞报告
- [docs/opencode-v2-migration.zh.md](docs/opencode-v2-migration.zh.md) —— OpenCode 2.3.0 实测兼容缺口，以及 0.2.0–0.7.1 分阶段落地的迁移计划
- [docs/opencode-v2-deeper-integration.zh.md](docs/opencode-v2-deeper-integration.zh.md) —— 2.3.0 未接入的 100 个端点的实测盘点与深度整合路线（inbox/steer、revert 检查点、worktree、stats、PTY、反向 MCP）
- [docs/subagent-seam.md](docs/subagent-seam.md) —— dsh subagent provider 接缝
- [docs/chat-ui-proposal.md](docs/chat-ui-proposal.md) —— 插件页远端会话聊天提案
- [scripts/e2e-live.mjs](scripts/e2e-live.mjs) —— 对真实 OpenCode 2 server 的实机验收脚本（离线检查仍为 `npm test` / `npm run check`）
- [README.md](README.md) · [TODO.md](TODO.md) · [CHANGELOG.md](CHANGELOG.md)

## 生态

| 项目 | 职责 |
|---|---|
| [dsh-remote-hub](https://github.com/yhuan416/dsh-remote-hub) | Hub 侧：一个 dsh Web UI 接管所有后端 —— 反向代理、托管 SSH 隧道、顶栏切换、远端 subagent provider。 |
| [dsh-remote-agent](https://github.com/yhuan416/dsh-remote-agent) | 远端侧：运行在每个后端 `dsh web` 里，发布本进程的启动 token + 身份，hub 无需手工拷贝 token。 |
| **dsh-opencode-client**（本仓库） | Sidecar：把远端 `opencode serve` 当作 dsh subagent 后端与客户端（会话、委派、目录），与 dsh remotes 相互独立。 |

## 兼容性与版本

兼容性矩阵与版本策略见 [COMPATIBILITY.md](COMPATIBILITY.md)。

| 组件 | 版本 | 状态 |
|---|---|---|
| dsh | `>=0.2.1-rc.2`（实测 `0.2.2-rc.5`） | 支持 |
| OpenCode 2.x（v2 API） | `/api/*` + HTTP Basic 认证（实测 `2.4.2`；预期 `2.3.0+`） | 端到端支持 |
| OpenCode 1.x（v1 API） | 任意 | **拒绝**（`opencode.v1_unsupported`） |

插件采用独立语义化版本，**已发布到 npm**（`dsh plugin add dsh-opencode-client`；本地 checkout 或
git spec 仍可用，作为开发通道）。**当前版本 `1.2.0`**（annotated tag `v1.2.0`）：npm 成为完整的
主安装通道——安装和更新都走 registry（`1.1.3` 加 `publishConfig` 与 `prepublishOnly` 门禁，
`1.1.4` 改用 trusted publishing/OIDC 并带 provenance，`1.2.0` 把文档统一到 npm 并完成仓库脱敏）。
插件功能与 `1.1.2` 一致——
观测台与设置页统一卡片系统（一套 surface token + hover/focus），
远端可界面内编辑（改名 / 改地址 / 改密码，密码不回传），权限请求可观测（次数 / 答复来源 /
最近明细，看板「权限 N · 自动 M」），并修复设置区因占位块即时求值整块消失、以及委派 prompt
失败报 `ReferenceError` 两个问题。另含 1.1.1 的渐进填充 / 统一轮询 / SWR + 预热。`1.0.0` 线移除 v1 API，传输层改用
[`@opencode/client`](https://github.com/sst/opencode) **锁定 `2.4.2`**（每台 server 一个实例；
升级按兼容性独立发版），并包含未单独发版的 0.8.0（观测可信度）与 0.9.0（洞察/活跃度）变更。
SemVer 覆盖范围、版本矩阵与锁定策略见 [COMPATIBILITY.md](COMPATIBILITY.md)；历史
v1→v2 迁移记录保留在 [docs/opencode-v2-migration.zh.md](docs/opencode-v2-migration.zh.md)。

## 反馈与支持

- **Bug**：GitHub Issues（bug 模板要求插件版本、dsh 版本、OpenCode `/api/info` 版本、发生位置与日志）：
  <https://github.com/yhuan416/dsh-opencode-client/issues/new/choose>
- **建议 / 使用交流**：GitHub Discussions（Ideas / Q&A / Show and tell；置顶帖「说一句你的场景」）：
  <https://github.com/yhuan416/dsh-opencode-client/discussions>
- **安全类问题**：不要开公开 issue，按 [SECURITY.md](SECURITY.md) 私密报告。
- 插件设置页的「关于」块有同一组入口和「复制诊断信息」按钮（插件版本、各 server 的 OpenCode/API
  版本、探测与事件流状态；不含 URL 与密码），点一下粘进 issue 即可；插件详情页展示的就是本 README。
- dsh 自带的 `/feedback` 记录的是**会话反馈**（写入本地会话事件），插件作者收不到；本插件没有
  邮件渠道——需要私密沟通时用 SECURITY.md 里的方式。

## 说明与限制

- 远端 OpenCode 需从 dsh 宿主可达；`opencode serve` 默认绑 `127.0.0.1`，网络访问需绑
  `0.0.0.0` 或走 SSH 隧道。OpenCode 2 必须在 serve 进程设置 `OPENCODE_SERVER_PASSWORD`，并在
  插件 `password` 填同一个值；不一致时探测以 401 提示失败。
- 会话续用通过 OpenCode HTTP API；原生外部子代理仍是一次性执行（与 Codex/Claude Code 后端一致）。
- 远端 agent 的交互式提问，在运行由异步委派发起（有 agent 在作用域）时转发到 dsh
  用户提问 UI；没有 dsh run 时默认挂起并进入看板「需要你」/ 通知，等你到会话里回答
  （`question: reject` 可改成无人值守时直接 dismiss）。同一桥接会应答带类型的 form。
- 权限卡需要**工具发起的委派**（有 live agent）；HTTP 直接调用回落 allow/reject
  （`once`/`always`/`reject`）。
- 多 server 由客户端聚合（OpenCode 服务端没有联邦 API）；每台 server 都必须提供 OpenCode 2 API。
- **共享的 OpenCode server 是共享状态**：任何连着的 dsh/OpenCode 客户端都能抢答 form /
  权限请求。如果「等待回答」卡一闪而过，通常是同 server 上另一个客户端（典型是配置了
  `question: reject` 的部署，或旧版插件/Web 构建）把它 dismiss 了，而不是本机插件的问题。
- 委派运行期间权限/提问会被应答：SSE 事件立即处理，流不可用时有 15s 轮询兜底。
- 插件页显示 `live`（SSE 已连接）与当前运行中的会话数。
- **OpenCode 2 传输**：请求走 `@opencode/client`（`2.4.2`），路径、Basic 认证与响应信封由
  client 负责；`lib/oc-client.js` 每台 server 缓存一个实例。share / tool-id 工具已在 1.5.0 下线
  （v2 无端点；host 路由保留明确错误）；文本搜索与会话 todo 已用 v2 原生能力补回 —— 见[功能](#opencode-2-api-说明)与
  [COMPATIBILITY.md](COMPATIBILITY.md)。