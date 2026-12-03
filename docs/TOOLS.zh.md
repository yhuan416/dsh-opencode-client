# 工具总览 — dsh-opencode-client

本插件的 30 个面向模型的工具全部由 `lib/tools.js` 的 `registerTools()` 通过
`ctx.tools.register(defineTool(...))` 注册，工具名统一以 `opencode_*` 开头。本文按主题列出每个
工具的用途、关键参数、只读/可变属性，以及对应的 OpenCode 2 HTTP API；可用性与行为差异以源码为准，
不包含未实现的工具。

> **OpenCode 2 是唯一支持代际。** v1（1.18.x）已在 `master`（1.0.0）移除；
> 下表只列 OpenCode 2 端点，v1 专属行为不再保留。验证与支持目标都是 v2；
> 新能力（如 `opencode_usage`、未读分区）只在 v2 上提供。

## 通用约定

- **API 版本**：每台 server 独立探测（配置 `apiVersion: auto | 2`）。`auto` 用
  `GET /api/info`（HTTP Basic，用户名固定 `opencode`，密码来自 `OPENCODE_SERVER_PASSWORD`）
  探测；v1 应答以 `opencode.v1_unsupported` 拒绝。原因记录在 server 上（启动日志可见）。
- **备注列**：说明该工具在 OpenCode 2 上的行为与限制；`无端点` 表示 OpenCode 2 缺少对应
  端点，调用会返回明确错误，而不是空数据。
- **server 参数（单目标工具）**：`opencode_messages` / `opencode_session_info` / `opencode_session_context` / `opencode_command` /
  `opencode_shell` / `opencode_git_status` / `opencode_git_diff` / `opencode_read_file` /
  `opencode_find` / `opencode_fork` / `opencode_summarize` / `opencode_init` / `opencode_children` /
  `opencode_abort` / `opencode_prompt` / `opencode_inbox` / `opencode_session_archive` / `opencode_delegate` 只操作一台 server：只配置一台时可以省略
  `server=`；配置了多台时**必须显式给出**。**未知 id 一律报错并列出已配置的 server**，不再静默回落到
  第一台（与 `opencode_delegate` 的显式选机策略一致）。
- **server 参数（聚合工具）**：`opencode_sessions` / `opencode_search` / `opencode_agents` /
  `opencode_models` / `opencode_commands` / `opencode_skills` /
  `opencode_references` / `opencode_mcp` / `opencode_progress` / `opencode_board` /
  `opencode_usage` 省略 `server=` 时聚合所有已配置 server；显式给出未知 id 同样报错。
- **必填参数**：`task` / `session` / `command` / `path` / `query` / `confirm` 等已写进工具 schema 的
  `required`，**未提供**参数时由 dsh 在调用入口拒绝；传空字符串仍会进到工具内部检查。
- **directory 参数**：省略时使用该 server 配置里的 `directory`；两者都没有时由远端 OpenCode
  使用它自己的默认目录。注意会话作用域的操作在 v2 上以会话自身的 `location.directory` 为准：
  `opencode_prompt` / `opencode_command` 的 `directory` 参数在 v2 不生效；`opencode_shell` 例外，
  显式 `directory` 会作为 v2 shell 的 `cwd`，缺省时才用会话目录。
- **只读 / 可变**：只读工具只发起 GET 或纯查询，不改变远端状态；可变工具会新建/修改会话、
  执行命令或改动工作区，调用前应确认意图（`opencode_init` 还强制要求 `confirm=true`）。
- **返回值**：所有工具的 output 都是字符串（便于模型直接阅读），失败时返回
  `<工具名> failed: ...` 形式的错误文本。
- **认证**：配置了 `password` 就发送 Basic auth（用户名固定 `opencode`），与
  `OPENCODE_SERVER_PASSWORD` 对应；未配置密码或密码不匹配会以 401 提示失败。

## 1. 委派与续聊

| 工具 | 用途 | 关键参数 | 类型 | 远端 API（OpenCode 2） | 备注 |
|---|---|---|---|---|---|
| `opencode_delegate` | **异步委派**：把任务作为 dsh 原生子代理发起，立即返回、不阻塞本回合；完成时 dsh 投递完成通知（空闲会话被唤醒），同一消息内多个调用并行执行。`server=` 每次显式选机，一个工具服务任意多台远端 | `task`（必填）、`server`、`directory`、`label`、`name`、`title`、`agent`、`model`、`schema`（根须为 `type: "object"`）、`files`（不支持，传了会明确报错） | 可变（创建远端会话并驱动 agent） | 走 `ctx.subagents.startActivation`（provider `opencode-<server>`）→ `POST /session` + `/prompt`；完成后远端会话可在看板 / `opencode_sessions` 查看 | 支持 `schema`（结果以 `Structured result:` 出现在完成通知）、`agent`/`model`（远端选择，经 activation spec 的 `opencodeSelection` 透传给 provider）、`title`（显式会话标题）；附件暂不支持（`files=` 会明确报错）；一次性，不支持 `send_message`；返回远端会话 id（= 激活的 childId），可用 `opencode_prompt(session=)` 续聊；需要宿主加载 `dsh-subagent`（web profile 默认有）。返回与完成通知带 OpenCode Web UI 深链（v2 形状 `/server/<base64url>/session/<id>`，可用 `sessionLink: false` 关掉通知那行）；dsh 子智能体列表的 external 条目不可点，用链接或插件看板打开。配了 `delegate.allowedModels` / `servers[].allowedModels` 时，`model` 必须是名单内的 ref，省略 `model` 也会被拒（除非该 server 的 `model` 默认值在名单内）；拒绝发生在建会话之前。只有所有 server 都受限且没有 `#*` 条目时，参数才以 `enum` 广告允许值（`#*` 是标记，不能当 `model=` 传）。 |
| `opencode_prompt` | 向已有远端会话发一条消息；默认 fire-and-forget，`wait=true` 阻塞本轮并返回最终文本（同一会话同时只允许一个等待，并发 `wait=true` 会被拒绝） | `server`、`session`（必填）、`message`（必填）、`wait`、`agent`、`model`、`directory`、`delivery`（`steer`/`queue`，远端忙时插话或排队；服务端默认 steer） | 可变 | `POST /session/{id}/prompt`（回 `SessionInboxUser`） | `agent`/`model` 在 v2 通过 `POST /session/{id}/agent`、`/session/{id}/model` 写为会话状态（持续影响后续轮次），`wait=true` 依据 `session.execution.*` + `idle` 消息判定完成。fire-and-forget 时若服务端回了 id，输出带 `inboxId=…`；服务端同时回显 `delivery` 时再带 `delivery=…` 并提示**仅在该消息未被消费前**可用 `opencode_inbox(action=steer|queue|cancel, id=…)` 改投递/取消（未回显时只打 id，不臆造 delivery、不提示 cancel），无需再 list；拿不到 id 时输出旧文案并注明「no inbox id」，`wait=true` 行为不变。白名单生效时：带 `model=` 的切换在写会话前校验；不带 `model=` 会先读一次会话，若当前模型在名单外则拒绝（此时才需要传 `model=`）；读失败或会话不报 model 时按放行处理（该检查本身不写远端）。 |
| `opencode_inbox` | 查看/管理远端会话的 inbox（还没被 agent 消费的投递项）：`action=list` 列出 `id · 类型 · 投递方式 — 文本预览`；`action=steer|queue` 改某一条的投递方式；`action=cancel` 丢弃。配合 `opencode_prompt(delivery=…)` 使用 | `server`、`session`（必填）、`action`（`list` 默认 / `steer` / `queue` / `cancel`）、`id`（`steer`/`queue`/`cancel` 必填） | 可变（仅 steer/queue/cancel） | `GET /session/{id}/inbox`；`PATCH /session/{id}/inbox/{msgId}`；`DELETE /session/{id}/inbox/{msgId}` | steer 在下一次模型调用前插入（即使 agent 正在干活），queue 等当前工作结束后一次投递一条；`action=list` 只读 |
| `opencode_delegations` | 回看本进程的委派台账：每次委派一行（server、任务、目录、模型、耗时、状态、失败原因、tokens/成本、父会话） | `limit`、`server`、`status` | 只读 | 无（进程内台账；HTTP 版 `GET /api/opencode-client/delegations`，`DELETE` 清空）。`server=` 过滤按台账里记录的值匹配，可查已从配置移除的 server（与「未知 id 报错」的远端工具有意不同，因为这是本地只读历史） | 失败行带 `errorName`/`errorCode`；看板会按台账标记委派会话并展示「委派台账」面板（client 侧 join）；`stopReason` 是白名单——只有 `finish=stop` / `tool-calls` 记为完成（`ok`），`length`→`max-tokens`、`content-filter`/`safety`→`refusal`、`error`/`unknown`/缺失→`error` 均记为 `failed` 并写明原因（`error` 带远端错误身份）；未报价模型显示 `unpriced`；进程重启即清空 |
| `opencode_progress` | 查看运行中远端任务与**后台任务**的实时进度：当前工具/步骤、后台命令与已跑时长、输出 tail | `server`（省略=全部） | 只读 | SSE 进度缓存 + `GET /session/active` + `GET /experimental/job`（后台 job） | 兜底状态端点用 `/session/active`；后台任务来自 `/experimental/job`。  |
| `opencode_abort` | 中止运行中的远端会话；等待中的委派会以 abort 错误返回而不是挂起 | `server`、`session`（必填） | 可变 | `POST /session/{id}/interrupt`（响应 `{interrupted}`） | 远端以 `interrupted` 结束；等待中的委派返回 abort 错误。  |

> `opencode_abort` 需从另一个 dsh 会话/agent 发起：同一轮次内工具调用是串行的，无法抢占同轮次
> 里阻塞中的 `opencode_prompt(wait=true)`。

## 2. 会话与消息

| 工具 | 用途 | 关键参数 | 类型 | 远端 API（OpenCode 2） | 备注 |
|---|---|---|---|---|---|
| `opencode_board` | **观测台**：跨 server 汇报「谁在跑 / 谁在等我 / **谁刚跑完还没人看** / **谁在后台跑** / 空闲」，并附一行 `health:`（探测状态、探测失败原因、事件流**当前**状态与最后错误：重连中 / 已停止重连 / 刚恢复），先刷新快照再读登记表；与 Web 面板的 `/api/opencode-client/board` 共用同一个 `lib/board.js` | `server`、`idle`（默认 5，上限 30） | 只读 | `GET /session/active` + `GET /api/permission/request` + `GET /api/form` | location 级全局端点一次查询拿全；用会话自带的 `time.idle` / `time.viewed` 判“未查看”（`idle > viewed`）；`health:` 不再复述终身重连次数，只报当前状态（恢复过的流视为健康）。`sessions:` 行在首次刷新前省略（不显示误导性的 0）；老服务端无归档过滤时追加 `archived filter unsupported, archived sessions included`。开启 `delegate.autoArchiveAfterHours` 时另有一行 `auto-archive:`（最近一次自动 sweep 的时间 / archived N of M selected (K eligible) / failed / deferred / 最近错误）。  |
| `opencode_usage` | **用量/成本**：按时间范围汇报各 server 与会话总数、步数、in/out/reasoning/cache token、成本、工具成功率，以及**按模型**归因（`models:` 前三条，成本降序）；Web 面板的 per-server 概览卡、设置页「今日用量 / 近 7 天归因」同源（`/api/opencode-client/usage`；`?group=directory` 另给按目录聚合，口径是**窗口内 assistant 消息成本**，与 stats 对得上，`reconciled` 字段自检） | `server`（省略=全部）、`days`（默认 7，`0`=全部历史） | 只读 | `GET /experimental/session/stats?from=&to=&tools=summary` | 服务端按 (range 起点分桶, 300 s TTL) 缓存，缓存键不含 `to`；`models:` 只列 cost>0 的前三条；`?group=directory` 的目录缓存 600 s、单次最多 200 请求（触顶标 `partial`），对账用未截断总额、展示列表才截 top 10；单会话读失败重试一次，仍失败写入 `byDirectoryFailures`（最多 5 条），`partial` 结果不缓存。  |
| `opencode_sessions` | 列出远端会话（server、工作区、标题、最后更新、会话 id；服务端提供时附 model#variant/agent/outcome/cost），可按目录/标题过滤 | `server`、`directory`、`query`、`limit`（默认 50，上限 200）、`archived`、`cursor` | 只读 | `GET /info`（版本探测）+ `GET /session?limit=50（默认，上限 200）&order=desc`（cursor 续页） | 服务端用 `canonical` 作工作区、列表为 `{data,cursor}`、目录在 `location.directory`，目录/标题过滤仍在客户端完成；默认视图显式 `archived=false`（排除归档），`archived=true` 只列归档，`cursor`/`nextCursor` 翻页（需单台 server）。列表走**自然分页**（不是看板聚合）：每次调用向每台 server 取一页 `limit` 条（默认 50、上限 200），`cursor`/`nextCursor` 从刚打印的最后一行之后继续（`limit=50` 的第 2 页首行是第 51 行），连续翻页无跳号/重复；请求固定 `order=desc`（newest-first，保证 cursor 锚点确定），有下一页、或合并后的多 server 页被 `limit` 截掉尾部时 `truncated=true` 并附 note。cursor 只对单台有效：多 server 未带 `server=` 时明确提示先 `server=<id>`（单机 profile 无需 `server=`）；若服务端不遵守 `limit`（返回行数多于请求），**不交出 cursor**（否则会跳过未打印的行）并提示提高 `limit`/收窄过滤。看板仍是独立的有界聚合（每台最多 1500 条）并单独提示截断，别把两者的上限混用。老服务端/严格代理拒绝该参数时去参重试一次并输出 fallback note。    |
| `opencode_messages` | 读取某会话的最近消息（text / tool / file 展平；tool 行带入参摘要与输出首行） | `server`、`session`（必填）、`limit`（默认 20，上限 200）、`type`（可选消息类型过滤） | 只读 | `GET /session/{id}/message?order=desc&limit=N`（跟随 `cursor.next` 分页） | `content[]`（无 `parts`），按 `order=desc` 取回后反转为旧→新输出；请求超过一页（服务端默认 50）时自动翻页，最多 20 页/4000 条；`type=` 在服务端过滤，默认隐藏 idle/system 等记账消息。  |
| `opencode_session_info` | 读取会话元数据、todo 列表与改动文件 diff，用于判断会话做过什么 | `server`、`session`（必填） | 只读 | `GET /session/{id}` + `/diff` + 最近消息（推导 todo） | 无 todo 端点，从最后一次 `todowrite` 工具调用（`state.input.todos`）推导并标注 `[derived from the last todowrite call]`；元数据/cost/tokens/outcome/diff 可用。  |
| `opencode_session_context` | 读取模型实际上下文占用，续聊前判断会话有多满（**需 OpenCode ≥ 2.4**） | `server`、`session`（必填） | 只读 | `GET /session/{id}/context`（`SessionMessageInfo[]`，2.4 新增） | 只输出紧凑摘要：总消息数、按类型计数、最早/最新消息时间、成本、**最新 5 条**消息 id、两种 token 口径（逐条 assistant 求和——缓存上下文会重复、会高估窗口；以及「最后一条 assistant 的 input + cache.read」≈ 当前窗口 `window:` 行）；**不返回消息正文/tool 输出**。空上下文显示 `messages: 0 (empty context)`；响应不是数组时按**形状错误**报错（带实际类型），不静默当空上下文。2.0–2.3 的 server 先用探测结果回答 `requires OpenCode >= 2.4`（不发 context 请求）；未知会话（404）/未授权（401）返回 `opencode_session_context failed: …`。  |
| `opencode_search` | 按标题搜索会话 | `server`、`query`（必填）、`directory`、`limit`（默认 20，上限 100） | 只读 | `GET /session?search=&limit=&directory=` | 服务端搜索并支持 `directory` 限定。  |

## 3. 会话管理

| 工具 | 用途 | 关键参数 | 类型 | 远端 API（OpenCode 2） | 备注 |
|---|---|---|---|---|---|
| `opencode_fork` | 把会话分叉成一个新的分支会话，返回新会话 id | `server`、`session`（必填）、`message`（可选分叉点消息 id） | 可变（仅新建会话） | `POST /session/{id}/fork`（`{before?}`，响应 `{data}`） | 分叉点字段为 `before`。 配了白名单时，fork 前会校验会话当前模型：钉在名单外直接拒绝（不发 fork 请求），会话读不到或不报 model 时与续聊一致按放行。 |
| `opencode_children` | 列出某会话派生的子会话（例如远端 subagent 创建的）。每行在**服务端返回时**追加 `model` / `agent=` / `outcome`，成本 >0 时才带 `$`（低于半美分记 `<$0.01`，否则按两位小数），缺失字段省略；时间为空则整段省略。OpenCode 2 会话没有 `mode`（`mode` 属于 agent 定义），`agent` 是会话侧身份 | `server`、`session`（必填） | 只读 | `GET /session?parentID=&limit=200` | 无 `/children`，改用列表过滤。  |
| `opencode_summarize` | 压缩/总结会话历史（更新会话 summary） | `session`（必填）、`model`（可选，`provider/model`）、`server` | 可变 | `POST /session/{id}/compact`（无 body） | 映射为 `compact`，使用会话自身的 agent/model，`model` 可省略。  |
| `opencode_init` | 运行远端 `/init` 流程（写/更新 AGENTS.md） | `session`（必填）、`model`（可选）、`confirm=true`（必填）、`server` | 可变（写文件） | `POST /session/{id}/command {name:"init",text:""}` 并等待本轮 | 通过内置 `init` 命令异步执行并等待该轮结束；`confirm=true` 强制。  |
| `opencode_session_archive` | **可逆归档**：`action=list` 列出本插件委派创建的会话（最多 50 行：server/session/标题/创建时间/stopReason/归档状态）；`action=archive|unarchive` 归档/恢复（唯一允许的远端写是 `PATCH /session/{id} {archived}`，**不删除**） | `server`、`action`（`list` 默认 / `archive` / `unarchive`）、`session`（archive/unarchive 必填；list 可选过滤）、`force`（运行中/远端仍 busy 的委派默认拒绝归档，`true` 才强制） | 只读（list）／可变（archive/unarchive） | `GET /session?limit=50（默认，上限 200）&order=desc` + `GET /session?archived=true`（两分区各按 cursor 最多 3 页 ≈1500，列归档状态）；`GET /session/{id}`（归档前判 busy + 归档后校验）；`PATCH /session/{id}` `{archived:true|false}`（需 OpenCode ≥ 2.4） | 资格来自**持久化委派账本**（`ctx.storageDomain`，最小字段 server/session/时间/reason，不含消息正文/凭据；一个 profile/进程一个写者；live 行上限 2000、归档 tombstone 单独上限 5000——恢复窗口不被 live 淘汰吞掉）：**账本只含本版（2.3.0）之后、本插件委派创建的会话，≤2.2.1 的升级前存量不在内**，只允许账本里登记过的会话，非委派会话明确拒绝且**不发任何请求**；**运行中（`stopReason` 为空）默认拒绝归档且零 PATCH**，`force=true` 才强制；但「进程在 settle 前被杀」留下的孤儿行在 24h 后按 `aborted (stale)` 载入（settledAt=createdAt），列表显示 `aborted (stale)`；实时状态可读且空闲时手工归档免 `force`，若实时判活读取失败则仍要求 `force=true`（不静默隐藏可能仍活跃的会话）；自动 sweep 只碰 completed，不会碰它。账本已 settle 但远端仍在跑（续聊过）也默认拒绝：先用看板 observation 行（零请求），否则用 `session.get` 的 `time.busy > time.idle` 判断；实时状态读不到时退回只判账本（工具描述已写明）。归档/恢复成功后 `invalidateSnapshot` 同时清 visible/all 两槽、`invalidateArchiveCaches` 清归档计数（300s）与截断看板校正扫描（60s），看板立即刷新；SSE 的 `session.archived`/`session.unarchived` 事件做同样的失效（别的客户端归档/恢复也会即时换边）。server 拒绝 `archived` 查询参数（2.0–2.3 或严格代理）时，list 的归档状态显示 `archived=unknown`（绝不 active）并附 note 说明。归档后 `session.get` 的 `time.archived` 出现、默认会话列表不再返回，unarchive 恢复。确认语义与自动 sweep 一致：**只有 archive 的 `session.get` 404 才写 `archiveHandledAt`**（不写 `archivedAt`）；**unarchive 的 404 不改账本**（保持原状）；GET 失败/未确认不写永久标记（archive 记 sweep 重试，unarchive 保持账本原状），并写 host 日志。账本未挂载 storage-domain 时退化为内存并提示（重启前的委派不可识别）。404 同时提示"会话不存在或该 OpenCode 版本无归档端点"；401 提示凭据。`opencode_search` / `opencode_children` 仍能看到归档会话（归档只影响默认视图）。开启 `delegate.autoArchiveAfterHours` 时 list 末尾额外一行 `auto-archive: …`（上次自动 sweep 的时间/归档数/最近错误）。  |

## 4. 目录与工具发现

| 工具 | 用途 | 关键参数 | 类型 | 远端 API（OpenCode 2） | 备注 |
|---|---|---|---|---|---|
| `opencode_agents` | 列出 server 提供的 agent，委派前用来选 agent 名 | `server` | 只读 | `GET /agent?location[directory]=` | agent 为 `id`/`name`/`mode`/`hidden`（无 `native` 标记）；用户传的 `name` 会在发送前解析为 `id`。  |
| `opencode_models` | 列出 LLM provider 与 model id（凭据字段已剔除），用来选 `provider/model#variant` | `server` | 只读 | `GET /provider` + `GET /model` + `GET /model/default` | 凭据不下发；额外汇总默认模型、`variants` 推理档与 `limit` 上下文/输出上限（如 `[ctx 1M, out 384k]`）。配了白名单时会在该 server 的模型行后多一行 `restricts delegation to: …`，列出允许的 ref（模型仍全部列出，不隐藏；`#*` 渲染为 `(any variant)`）。 |
| `opencode_commands` | 列出自定义命令 | `server` | 只读 | `GET /command` | v2 只返回 `name`/`description`（不再有 agent/model/source/subtask）  |
| `opencode_skills` | 列出远端可见的 Agent Skills（名称、描述、位置，内容省略） | `server` | 只读 | `GET /skill` | v2 位置字段为 `path`，内容不展示  |
| `opencode_references` | 列出项目 references | `server` | 只读 | `GET /api/reference`（v2 带 `location[directory]=`） | `/api/reference` 是 OpenCode 的路径，与 v2 的 `/api` 前缀不是同一概念。  |
| `opencode_command` | 在已有会话内执行一个 OpenCode 命令（如 `init`）并返回最终文本 | `server`、`session`（必填）、`command`（必填，不带前导 `/`）、`arguments`、`directory` | 可变 | `POST /session/{id}/command`（`{name,text}`，204 后异步执行） | 需等待该轮结束才返回文本；`directory` 参数不生效（以会话 `location.directory` 为准）。  |
| `opencode_mcp` | 查看 MCP 服务状态（connected/needs_auth/disabled）；只读，不提供 connect/disconnect/auth | `server` | 只读 | `GET /mcp`（`{location,data}`，`status` 为对象） | v2 从对象中取 `status.status` / `status.error`  |

## 5. 工作区与 git

| 工具 | 用途 | 关键参数 | 类型 | 远端 API（OpenCode 2） | 备注 |
|---|---|---|---|---|---|
| `opencode_shell` | 在已有会话内跑一条 shell 命令（确定性执行，不跑完整 agent），用于验收/构建 | `server`、`session`（必填）、`command`（必填）、`directory` | 可变（命令可能改动工作区） | `POST /shell` → 轮询 `GET /shell/{id}` → `GET /shell/{id}/output` | 异步；显式 `directory` 作为 cwd，缺省用会话 `location.directory`；v2 输出按 cursor 翻页（上限 1 MiB），截断显式提示 `[output truncated at N bytes; cursor=M]`，并带 exit/signal；v2 不写入会话消息历史  |
| `opencode_read_file` | 读取远端工作区中的一个文本文件（路径相对 `directory`） | `server`、`directory`、`path`（必填） | 只读 | `GET /fs/read/{path}`（原始字节） | v2 按 `content-type` / 空字节判断二进制，文本截断到 40k 字符  |
| `opencode_find` | 搜索远端工作区：`kind=file`（默认）按路径/glob，`kind=dir` 按目录名，`kind=text` 按文件内容 | `server`、`directory`、`query`（必填）、`kind`、`limit`（仅 file 搜索生效，默认 50，上限 200） | 只读 | `GET /fs/find?query=&type=file|directory&limit=`、`POST /shell` 跑 `grep -rIn -F`（text） | file 的 `query` 是**子串匹配**（不认 glob），工具会先按原样查，0 结果时去掉 `*`/`?` 再试一次（`*.txt` → `.txt`）；`kind=dir` 映射 `type=directory`；`kind=text` 通过工作区 `grep` 补回：字面子串、最多 100 条、跳过 `.git`，输出 `path:line: text`。  |
| `opencode_git_status` | 读取工作树状态（改动文件 + 增删行数），用于核对远端 agent 改了什么 | `server`、`directory` | 只读 | `GET /vcs/status?location[directory]=` | 解包 `{location,data}`。  |
| `opencode_git_diff` | 读取改动文件摘要；`mode=branch` 看分支对比，`patch=true` 附带每个文件的 patch（截断到约 20k 字符）；可选 `untracked`/`base` | `server`、`directory`、`mode`（`git` 默认 / `branch` / `committed`）、`patch`、`untracked`（`files`/`folders`）、`base` | 只读 | `GET /vcs/diff?mode=working|branch|committed&untracked=files|folders&base=` | `git`→`working`；`untracked` 只接受 `files`/`folders`（布尔 `true` 映射为 `files`），`base` 原样传给服务端。  |

## 典型流程

1. **发现**：`opencode_sessions` 找到目标会话；`opencode_agents` / `opencode_models` 选定
   agent 与模型（v2 上 agent 以 `id` 为准，工具会自动把 `name` 解析成 `id`）。
2. **委派（推荐异步）**：`opencode_delegate` 以 dsh 原生子代理异步发起（`server=` 选机、完成通知
   自动回来；可加 `schema`/`agent`/`model`/`title`），记下返回的 `session` id。需要同回合拿结果或附件时
   阻塞路径已在 2.0 移除。
3. **观察**：任务运行期间用 `opencode_progress` 看当前工具与 tail；需要停止时从另一个会话调用
   `opencode_abort`（v2 走 `/interrupt`）。
4. **验收**：`opencode_git_status` / `opencode_git_diff` 看改动，`opencode_read_file` 读关键文件，
   `opencode_shell` 跑构建/测试（v2 异步执行，但工具会等到输出返回）。
5. **续聊**：`opencode_prompt` 向同一会话继续发消息（默认异步，`wait=true` 等本轮），回复用
   `opencode_messages` 读取；fire-and-forget 的 `inboxId` 可直接交给 `opencode_inbox` 管理；
   续聊前可用 `opencode_session_context` 看上下文占用；也可以用 `opencode_fork` 从某个分叉点另开分支。

以上流程在 OpenCode 2 上一致，端点与参数见上表；
`opencode_find(kind=text)` 与 `opencode_session_info` 的 todo 已通过
OpenCode 2 原生能力补回（shell grep / `todowrite` 推导）。

## 注意

- `opencode_delegate` 的 `schema` 是 **prompt 约束**（不发送 OpenCode 的 `format`）；原因见 README 的
  upstream bug 说明。校验优先用宿主 `@deepseek-ai/dsh-tools` 的 `validateJsonSchemaValue`
  （覆盖 `const` / `additionalProperties` / `oneOf` 等），schema 形状超出 dsh 可表示子集时回落本地子集
  （`type` 含数组 / `required` / `properties` / `items` / `enum`）；不匹配按失败结算，不会把散文当结果。
- `files` 是 JSON 数组，元素为 `{filename, mime, content|base64}`，最多 10 个、单文件约 5 MB；
  以 `files:[{uri,name}]` 发送，`text/*` 内联进提示词的 `text`。
- `opencode_summarize` / `opencode_init` 的 `model` 可省略（compact 用会话自身模型、init 用
  内置命令）。`opencode_init` 不传 `confirm=true` 会直接拒绝。
- 无替代的 v1 能力（share / tool-ids）在 1.5.0 已从工具面下线；host 路由仍返回明确错误，不会退化成空结果；
  `opencode_find(kind=text)`、`opencode_session_info` 的 todo、消息分页与模型 variants 已用
  OpenCode 2 原生能力补回。
- 结构化输出、权限卡、多 server 聚合等行为限制见仓库根目录 README 的 Notes 与
  [COMPATIBILITY.md](../COMPATIBILITY.md)。
