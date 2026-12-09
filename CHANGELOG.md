## 2.5.0 (unreleased) — [observe] server 卡改为打开该 server 的页面

- **看板 server 概览卡的点击行为变了**：从「只看这台」筛选改成**打开该 server 的 OpenCode 页面**
  （remote 的 web UI 根，`server.url`；与会话卡同一套内嵌 viewer：顶部「← 返回」「↗ 新标签」、Esc 返回）。
  v2 的 router 没有 per-server 路由（`/server/<key>/` 会抛 `Unrecognised route!`），origin 本身即定位到该机器。
  动机：卡片是看板上最显眼的入口，之前想进某台机器的页面只能去下面的会话列表里找它的某个会话；
  而筛选本来就有顶部 chips（≥2 台时渲染）这一份入口，卡片这份是重复的。
- 只配置一台 server 时 chips 不渲染，卡片点击=打开（此时筛选无意义）。卡片内的「重试」按钮仍
  `stopPropagation`，不会误触打开；卡片 `title` 改为「点击打开「<label>」的 OpenCode 页面」。
- 实现：新增 `boardServerUrl()`（与 `boardSessionUrl()` 共用 `boardServerKey()`），
  `serverOverview()` 第三参数从筛选回调改为 `onOpen`，看板内用 `openServerPage()` 组装
  `setOpened({ sessionId: null })`；`__test` 暴露 `boardServerUrl`，测试环境的 vm sandbox 补上
  浏览器 `btoa`/`TextEncoder`。设计见 `docs/plans/2026-12-09-server-card-opens-page-design.md`。

## 2.4.0 (2026-12-03) — [delegate] 委派模型白名单与配置路径

- 新增 `delegate.allowedModels`（整机默认）与 `servers[].allowedModels`（per-server 覆盖，**替换**整机
  列表；显式 `allowedModels: []` 是文档化的「该机退出整机策略」写法）：精确匹配
  `provider/model[#variant]`；`#default` 等同不写 variant，`#*` 表示该模型全部推理档。`#*` 只是列表
  标记——把它当 `model=` 传会被拒绝，避免把字面量 `*` 当 variant 发给远端。
- 白名单生效时，`opencode_delegate` 必须显式给 `model=`（除非该 server 的 `servers[].model` 默认值在
  名单内）；`opencode_prompt` 的显式切换、以及「不带 `model=` 的续聊」（读一次会话当前模型）都会校验；
  `opencode_fork` 也不会复制钉在名单外的会话。所有拒绝都发生在**任何远端写入之前**：不建会话、不切
  agent；报错带被拒 ref、来源（参数 / server 默认 / 会话 pin）、白名单，只差推理档时给
  `did you mean …#high?`。续聊校验在会话读不到或不报 model 时**放行**（没有观测不等于违规，该检查也
  不写远端）。
- 工具 `model` 参数仅在「所有 server 都受限且无 `#*` 条目」时以 `enum` 广告允许值（有一台不受限则
  合法集合无界；通配无法枚举；`#default` 策略上接受但不出现在 enum 里）；`opencode_models` 在该
  server 的模型行后加一行 `restricts delegation to: …`（模型仍全部列出，`#*` 渲染为 `(any variant)`）。
- 配置诊断：无法解析的允许条目、声明但无有效条目的列表、`servers[].model` 在名单外或写成 `#*`、以及
  「有白名单但没配 `servers[].model`」（dsh 里绑定 provider 的子代理行无法传 model）都在启动日志里
  告警；全无效的 per-server 列表不会被当成退出策略，仍继承整机列表。
- `opencode_children` 的子会话行在服务端返回时追加 `model` / `agent=` / `outcome` / 成本（缺失省略；
  成本 >0 才显示，低于半美分（< $0.005）记 `<$0.01`）；时间提到可变长度事实之前，长 ref 不会把它挤走。OpenCode 2 的
  会话对象只有 `agent`，**没有 `mode`**（`mode` 是 agent 定义上的 primary/subagent 分类，不是会话字段）。
  同一处 `$` 口径也应用到 `opencode_sessions` 的会话行（低于半美分记 `<$0.01`，不再显示 `$0.00`）。
- 测试/门禁：`test/children.test.js`（行渲染、时间用 `updated`、成本 0 与半美分两侧、legacy `mode` 不渲染、
  `parentID`+`limit=200` 请求参数）、`test/session-row-cost.test.js`（`opencode_sessions` 的亚分/零成本口径）、`test/warm-cache.test.js`（预热后首个 board 读取零 listing 请求、
  TTL 内仍命中、过期后重取）、`scripts/e2e-live.mjs` 增「预热后首个 board 读取命中快照 → 失效后重取」
  断言（n100 实测 warm 3.0s / 首个读取 0ms / 冷读 42ms）。
- 配置路径：新增 `GET|POST /api/opencode-client/policy`（`GET` 返回每台的实际模式与来源；`POST`
  `{ fleet?, servers? }` 经宿主 config-editor 写入，非法 ref 直接 400），插件设置页新增「委派模型
  白名单」文本框（一行一个 ref，留空 = 不限制）并显示每台的生效模式；per-server 覆盖仍走配置/API。
- 单测：新增 `test/model-policy.test.js`（匹配表 / 消息 / enum / 通配拒绝 / describePolicy /
  applyPolicyPatch）、`test/policy-route.test.js`（GET 视图、POST 规范化与 400 分支）与
  `test/model-allowlist.test.js`（两个写入口零远端请求、enum、续聊与 fork 校验、目录标注）；
  `test/config.test.js`、`test/activation.test.js` 与 `scripts/check.mjs` 补解析/预检断言；
  `npm run check` 全绿。

## 2.3.2 (2026-12-02) — [repo] 反馈通道：GitHub Discussions + 一键诊断

- 设置页「关于」块区分「报告 bug → GitHub Issues」与「建议 / 使用交流 → GitHub Discussions」，
  并新增「复制诊断信息」：插件版本、各 server 的 OpenCode/API 版本、探测与事件流状态、运行中
  数量（不含 URL 与密码）；http 环境下剪贴板 API 不可用时回退到 textarea 选择复制。
- server 行在 probe 失败 / SSE 非 open 时显示「反馈」链接，用 bug 模板预填标题（server label +
  失败码，不含 URL、detail 与错误正文）。
- 仓库开启 Discussions 并新增欢迎帖；新增 `usage_feedback.yml` 使用反馈模板与 issue 模板的
  Discussions 联系入口；README 两版说明反馈渠道、需要附带的信息与安全类上报方式。
- `package.json` 补 npm 标准的 `bugs` / `homepage`。

## 2.3.1 (2026-12-02) — [delegate] 可配置的一轮等待上限 + 超时不再中止远端

- 新增 `delegate.waitMs`（默认 `900000` = 15 分钟；必须是 YAML 数字；`0` = 不设上限），作用于
  `opencode_delegate`、`opencode_prompt(wait=true)`、`opencode_command` 与 `opencode_init`。
- 等待到点只返回 `opencode: timeout`，**不再中断远端 turn**：dsh 在 activation 结算后也会
  dispose，原来的 dispose 无条件 `POST /session/{id}/interrupt`，于是「不再等待」变成了「杀掉
  仍在跑的任务」（idle 消息 `outcome=interrupted`）。现在只在**尚未结算**（真正的取消 / 父 agent
  取消）时中断；超时的运行继续在远端跑（交互桥/账本/已读标记在结算时已释放，属无人值守），
  用 `opencode_progress` / `opencode_prompt(session=, wait=false)` 续看，要主动停止请用
  `opencode_abort`。

- `package.json` 新增 `opencode.client` / `opencode.server`：声明本次发布针对的精确
  `@opencode/client` 构建（`2.4.2`）与支持的 OpenCode server 区间（`>=2.0.0 <3.0.0`）；发布门禁
  要求 `client` 与精确锁定的依赖一致、`server` 为带上下界的精确 semver 边界。

## 2.3.0 (2026-12-02) — [observe] 看板分页 + [delegate] 委派会话可逆归档

`collectServer` 过去只抓一页 500 条 `session.list`；n100 在 2026-12-02 已 474 条，再涨就会静默
丢会话。本次把首屏之后的 cursor 页聚合进来（最多 1500 条；整页 500 时 3 个请求，遍历请求总数
硬上限 12），并把 `truncated` 显式暴露到 `GET /api/opencode-client/board`、`opencode_board` 与
看板卡片：超过上限时明确提示"只显示了前 1500 个"，而不是假装列表完整。发版前 P1 修复又补了
「短页 + 非空 cursor」探针：短页不再直接当成结束，服务端/代理把 `limit=500` 钳小时也能继续
聚合；探针确认为幻影 cursor 后按 server 缓存 10 分钟，期间低于整页的 server（n100/e5 现状）
仍只发原本那一个 list 请求（首次多一次探针）。
同一版加入**委派会话的可逆归档**：持久化委派账本 + `opencode_session_archive`（只碰插件自己
创建的会话，`PATCH /session/{id}` 归档/恢复，不做删除；工具数 29→30）。
再补一个**默认关闭**的自动归档（范围 D）：`delegate.autoArchiveAfterHours` 设为 `72` 后，每小时
最多扫一次，把「已完成且完成超过 N 小时」的委派会话自动归档（可逆、只碰 completed 委派、
只归档一次，不删除）。
合入前的全量终审又修了两处阻塞：`archived=false` 不再钉在共享 `collectServer`（默认恢复 2.2.1
「含归档」语义，只有默认可见列表显式传参，并对老服务端/严格代理做一次去参重试 + 能力缓存），
以及手工 `opencode_session_archive` 归档运行中委派会被拒绝（需显式 `force=true`）。
独立红队审计（2.3.0 集成分支，无阻塞）的 9 条 P2 也在发版前修掉：自动归档对「启动探测就
401」的 server 冷却失效、`opencode_sessions` 默认视图静默截断且永不给 cursor、崩溃后
`stopReason:null` 孤儿行永不收敛、账本按容量淘汰会删掉已归档行、Web 看板不渲染
`archivedFilter:'unsupported'`、`delegation-registry.close()` 并发不完整、归档后归档分区缓存
未清且 SSE 不识别 `session.archived/unarchived`、裸 404/非 JSON 401 分类退化、文档/测试漂移。

发版前又做了一轮 minor 尾巴清理（`fix/2.3.0-tails`，PR #143）：归档分区补上同类的「短页 + 非空
cursor」探针（200 钳位不再漏第 201+ 条归档会话），多 server `opencode_sessions` 的合并截断不再
漏报，重复 cursor 不再冒充完整列表，`/list` 补加法字段 `truncated`，页帽先绑定/病态小页时的
截断文案改为打印真实聚合行数，`/servers/update` 成功后同步清能力位，并把文档里陈旧的 606 测试
数对齐到当前值（基线 606 → 613 → 623）。

### Added

- **会话列表分页聚合（`lib/sessions.js`）**：按 cursor 聚合到 `SESSION_MAX_SESSIONS` 1500 行
  （整页 500 时 3 个请求；请求总数硬上限 `SESSION_MAX_PAGES` 12，防病态小页 server 把一次看板
  轮询变成无界遍历）；跨页重复会话按 id 去重（保留较新页的副本），空页/重复 cursor/无 next
  结束遍历；中途页失败整次快照报错、不写缓存（与首屏失败语义一致，避免把半页当完整列表缓存
  10s）。`value.truncated/pages` 与 listing 的 prune floor 都基于聚合后的行集。
- **短页探针与幻影 cursor 能力位（`lib/sessions.js`）**：短页不再直接当成列表结束——短页且
  `cursor.next` 非空时追一页探针（带同样的 `archived` 过滤；`limit=500` 原样，server 若把它钳到
  200 就按 200 继续翻）。探针页为空 → 列表确实结束、`truncated=false`，并按 server 缓存
  「幻影 cursor」能力位（`PHANTOM_CURSOR_TTL_MS` 10 分钟），ttl 内同型短页不再多打探针（实测
  n100 474 条 + next cursor：首轮 2 请求，之后 1 请求）；探针页非空 → 说明 server/代理钳小了
  页大小，继续按 cursor 聚合到 1500 行上限，`truncated` 只在触顶仍有 next 时为 true。能力位只在
  探针可信时记录（短首屏的直接探针，或本次遍历见过整页），防止被「钳小页大小 + 深层空页」反向
  污染后把短首屏误判为完整；server 移除时同步清理（`/servers/remove`）。
- **截断可见**：`/board` 每台 server 新增 `truncated`，响应顶层带 `sessionLimit`（客户端不再
  硬编码上限）；`opencode_board` 增加一行 `sessions: <id> <n> (truncated, showing first <n> (cap 1500))`（页帽先绑定或重复 cursor 时附原因）；
  看板卡片会话数追加"（截断）"并给出一条页面级提示，说明哪些 server 的列表不完整。
- **持久化委派账本（`lib/delegation-registry.js`，范围 C）**：重启后仍能回答「哪些远端会话是本插件
  委派创建的」。经宿主 `ctx.storageDomain` 声明并打开自有 domain `opencode_client_delegations`
  （`per-record` 布局、schema 校验 + `invalidRecords: backup-and-skip`），只存最小字段
  `{serverId, sessionId, createdAt, stopReason, settledAt, archivedAt, archiveHandledAt}`——**不含消息正文 / prompt / 凭据**，
  不写仓库、不写用户 home 任意路径、不进 session 事件。委派 `start` 拿到 sessionId 后登记
  （provider 两条委派路径共用同一 `startRun`），settle 更新 `stopReason`，容量上限 2000 条（超出
  淘汰最旧）。写失败 fail-open（日志节流 + `lastPersistError` 可查，委派不受影响）；损坏的
  per-record 文档跳过而不是让账本不可用；profile 未挂载 storage-domain（或打开失败）时退化为
  内存模式并如实上报。
- **新工具 `opencode_session_archive`（范围 B；工具数 29 → 30）**：`action=list | archive |
  unarchive`，`server` 走共享 `resolveTarget`，`session` 可选（list 时过滤）。list 最多 50 行，含
  server/session/标题/创建时间/stopReason/归档状态，**不打印消息正文**，并标明账本模式（持久化 /
  内存）。archive/unarchive 只允许账本里登记过的会话；**非委派会话明确拒绝且不发任何请求**。
  用 `PATCH /session/{id}` `{archived:true|false}`（实测本版 `client.session.update` 已透传
  `archived`，故走 SDK 而非裸 PATCH；204 后 `session.get` 的 `time.archived` 出现/消失作校验），
  归档成功后回写账本 `archivedAt`（供范围 D 的自动归档幂等判断）。404 明确说明「会话不存在或该
  OpenCode 版本无归档端点（需 ≥ 2.4）」，401 指向凭据。**不做删除**。归档前先查账本
  `stopReason`：为空 = 委派仍在跑，直接拒绝并说明「运行中不可归档」（`force=true` 才强制，
  默认拒绝且零 PATCH），避免把正在工作的会话从看板隐藏。确认语义与范围 D 对齐：`session.get`
  404 → 只写 `archiveHandledAt`（不写 `archivedAt`）；GET 失败/未确认 → **不写任何永久标记**，
  archive 走 `markArchiveFailure` 重试记账（unarchive 保持账本原状），失败原因写 host 日志。
  `action=list` 的归档状态读取也改为每类分区按 `order=desc` + cursor 最多 3 页（≈1500 行，
  与看板聚合上限一致），触顶时输出 `truncated` note，不再只读单页 500 而把更老的委派误标。
- **自动归档 `delegate.autoArchiveAfterHours`（范围 D，默认 `0` 关闭）**：配置
  `delegate.autoArchiveAfterHours: 72` 表示「completed 的委派会话在完成 3 天后自动归档」。
  插件激活时若 `>0`：先等 2 分钟跑**第一轮**（profile 重启比 1 小时更频繁也不会永远不 sweep），
  之后每小时最多一轮；定时器 unref、不阻塞 `apply`，`ctx.effect` 在 dispose 时清理，且 dispose
  会**在行与行之间**打断在途轮次（最多再完成 1 条，不会把 50 条 backlog 打完）。
  候选条件：账本 `stopReason === 'completed'`、`settledAt + N 小时 <= now`、
  `archivedAt`/`archiveHandledAt` 为空、server 仍配置、不在失败退避/server 冷却中；
  `error/aborted/max-tokens/refusal/running` 与 `settledAt` 缺失的行一律跳过。
  **写前远端活性校验**：先 `session.get`——会话已消失 → 只 retire（写 `archiveHandledAt`，
  绝不写 `archivedAt`，与「确认已归档」区分）；`time.updated`/`time.idle` 比 `settledAt`
  晚超过 1 分钟（用户手动续聊/查看）→ 本轮 deferred，只写**独立 skip 标记**
  `activityDeferredAt`（不是 `archivedAt`/`archiveHandledAt`），之后的 sweep 不再把它计入
  单轮 50 条配额、每 24h 才复查一次（50 条 deferred 不会挡住宿主 backlog）；再
  `PATCH {archived:true}` 并用 `session.get` 校验，**只有确认 `time.archived`** 才回写
  `archivedAt` + `archiveHandledAt`。单轮最多 **50 条**（按 attempted 计数、逐条串行）；
  单条 5xx/网络失败记日志 + `lastError`，并按**指数退避** 1h/2h/4h…（封顶 24h）重试，不再
  每小时占满名额。**server 级失败**（401/403/405/501、PATCH 404 但 `session.get` 仍存在、
  PATCH 被接受但 `session.get` 否认归档）**不毒化单行**（不写 `archivedAt`/`archiveHandledAt`），
  而是暂停该 server 冷却 1h（`pausedServers`），本轮名额让给健康 server，修复/升级后的 server
  下一轮仍会归档该行。**幂等**：已归档不再 PATCH；用户手动 `unarchive` 清 `archivedAt` 但保留
  `archiveHandledAt`（`lib/delegation-registry.js` 新增 additive 可选字段，老记录缺省按
  `archivedAt` 推断），sweep 不「追着」再归档。**只在持久化账本可用时生效**：
  `storage-domain` 未挂载 / 打开失败（内存模式）时 sweep 暂停并记 `lastSkipped`——内存账本无法
  跨重启识别委派来源，猜着归档不可接受。自动归档只覆盖**本版之后、本插件创建的 completed
  委派**：v2.2.1 及更早版本没有这份账本，旧委派会话不会被自动归档（重启丢失的也只是内存账本
  已知行，不会猜着归档）。

### Changed

- **设置页移除重复的升级检查，更新交给宿主插件管理器（范围 E）**：2.2.1 及更早版本里，插件设置区底部的
  「关于」块会自己查 npm registry 并显示「已是最新版本 / 可更新到 vY / 重新检查」，与 dsh
  插件管理器「版本」区的检查重复且可能结论不一致（宿主说可更新、插件说已最新）。
  2.3.0 起「关于」块只保留**静态信息**——插件名、宿主报告的已安装版本、仓库链接——并提示
  「版本更新请使用上方插件管理器的「版本 / 更新」入口」。同步移除所有插件自带升级检查的
  客户端面：看板头部的版本 chip（原 `/about` 消费者）、插件标题旁的「可更新」badge
  （`plugins.detail.badge`）、server 卡片的 `→ vX.Y.Z` OpenCode 升级提示（原 `/upgrade`
  消费者）、`/upgrade` 的 1h 定时轮询与「版本检查失败 · 重试」chrome，以及 `aboutStore`
  单例和 `chromeErrors.upgrade` 状态；客户端不再发 `/about`、`/upgrade` 请求，也不再产生
  相关定时器。`/upgrade` 宿主路由**保留**（2.1.0 起的 HTTP 相容承诺、响应形状不变，仅供
  外部脚本），标记 deprecated，计划 3.0.0 移除；`/about` 路由同样保留给外部脚本（UI 不再
  调用），同样标记 deprecated、计划 3.0.0 移除。其它区块的调度与远端请求不变。
- **`/list` 新增加法字段 `servers[].truncated`**：默认视图现在按 cursor 聚合（1500 行上限），
  该字段让 1.x 客户端能区分完整项目树与被聚合上限截断的视图；旧客户端忽略该字段，响应形状
  （`servers[].projects[]`）不变。COMPATIBILITY 的 `/list` 句同步。
- **归档过滤下沉到调用方（`lib/sessions.js`）**：实测 OpenCode 2.4.2 在**省略** `archived`
  参数时把归档会话也一起返回（`archived=false` 才排除、`archived=true` 只列归档）。但 2.3.0
  早期实现把 `archived=false` 钉在共享 `collectServer` 里，连带 `/usage`（`collectCostByDirectory`）、
  insights 项目/活跃事实与 skills 扫描都静默丢归档会话、与 stats 对不上且 `partial` 不亮；
  老服务端/严格校验代理对未知 query 返回 400 时还会把整台 server 的看板打成离线。现在改为：
  `collectServer(server, { archived:false })` 只由「默认可见列表」读者显式使用（`/board`、
  `opencode_board`、`/list`、`opencode_sessions` 默认视图、启动预热），默认（省略参数）保持
  2.2.1 行为（含归档），供 `/usage`/`collectCostByDirectory`/insights/skills 继续对账；两种
  列表各有 10s 快照与 single-flight 槽，互不污染。遇到 400/422/未知参数类错误时同一请求
  去掉 `archived` 重试一次，成功后按 server 缓存「不支持归档过滤」能力位（TTL 10 分钟），
  该 server 的默认视图退回 2.2.1 形状并在 `/board`、`/list`、`opencode_board`、
  `opencode_sessions` 标注 `archivedFilter: 'unsupported'`。归档计数仍用 `archived=true`。
- 工具数 29 → 30；README 两版、`docs/TOOLS.zh.md`、COMPATIBILITY 与 `scripts/check.mjs` 增加
  「注册数 = 文档数」漂移门禁（数量、`tool-contract` 断言与 README/TOOLS 文案必须一致）。
- 委派会话的持久化身份与进程内台账（`lib/ledger.js`，仍不落盘）是两个用途：前者只服务归档资格，
  后者服务「这次委派花了多少/为什么失败」。
- `collectServer` 的 `truncated` 语义：由"首屏满页 + 有 next cursor"改为"聚合到上限时仍有下一页"。
  完整走完的列表（例如 500+100）不再误报截断；旧行为在 500 条整时会误报、且拿不到第 501 条。
- `board.serverInfo` 增加 `sessions` / `truncated`，`/board` 与 `opencode_board` 直接复用，
  不额外扫描会话树。
- **自动归档可观测**：`GET /api/opencode-client/board` 顶层**始终**返回 `autoArchive`
  （默认关闭时 `enabled:false`；字段含 `afterHours/intervalMs/initialDelayMs/maxPerSweep/
  storage/active/nextSweepAt/lastSweepAt/lastArchived/lastSelected/lastEligible/lastFailed/
  lastDeferred/lastMissing/lastSkipped/lastError/pausedServers/archivedTotal/sweeps/interrupted`，
  `lastError` 截断 300 字符——`/board` 每 5s 轮询）。`opencode_board` 与
  `opencode_session_archive`（list）仅在开启时各多一行 `auto-archive: …`（默认关闭不加行）。
  `lastSkipped` 同时保留多个原因（`backoff:N` / `server-paused:N` / `server-not-configured:N` /
  `activity-deferred:N` / `capped:N`，不再一个盖掉另一个）；归档数按「archived N of M selected (K eligible)」口径与
  工具文案一致。每次归档/失败都写 host 日志（server / session / 时间 / 结果）。
- **配置规范化（`lib/config.js`）**：新增 `normalizeDelegateOptions()` / `normalizeAutoArchiveHours()`；
  `delegate.autoArchiveAfterHours` 非法值（负数 / 非数字 / NaN / Infinity）一律回落 `0`（关闭，
  绝不解释成「立刻全归档」），极大值上限 10 年以防阈值算术溢出；小数小时（如 `0.5`）保留，便于
  真机用短阈值验证。

- **归档能力位覆盖 `archived=true`（`lib/sessions.js`）**：一次去参重试 + TTL 能力位不再只服务
  `archived=false`。归档计数（`collectArchivedCount`）与归档状态分区
  （`listSessionPartition(server, true)`）同样经 `listSessionPage` 探测：严格校验代理/2.0–2.3
  上只付一次 400（去参重试成功后缓存能力位），之后归档计数直接报 `supported:false`、归档分区
  快速失败而不再每轮重试。`opencode_session_archive action=list` 在该 server 上把没有显式
  `time.archived` 的会话标为 `archived=unknown`（附 note 说明「去参回退无法区分分区，不能当
  active」），不再把去参结果里的归档会话误标成 active；正常 2.4.2 server 的 active/archived
  状态不变。`readSessionState` 额外返回 `busyAt`（`time.busy`）供手工归档判活。
- **`TODO.md` 重组为发版后路线图（docs）**：正文按「2.3.0 发布后使用观察期 → 2.3.1 条件性 autoArchive
  硬化 → 2.4.0 观测规模/兼容 → 编排能力 → 3.0.0 契约清理」重排，保留暂缓/边界/上游阻塞/决策记录与
  归档；已完成条目压缩为一行（细节仍以 CHANGELOG 为准），不再写死测试数。仅文档变更。


### Tests

- 新增 `test/delegation-registry.test.js`（16 项）：键编码/最小 schema/容量淘汰/重复 start/
  settle-without-start/attach 前写入缓冲、写失败 fail-open、domain 打开失败与无 storage-host
  的内存回退、`markArchiveHandled`/`markArchiveFailure` 的「不写 `archivedAt`、成功清退避」
  语义，以及**真实 `dsh-storage-domain` + JSON backend** 的重启重载、损坏文档跳过、「只落最小
  字段」落盘形状断言、**旧 schema 仍能解析新落盘记录**（回滚兼容，host 缺包时集成用例 skip）。
- 新增 `test/session-archive.test.js`（18 项）：archive 成功（fake 断言 PATCH body 恰为
  `{"archived":true}` + registry `archivedAt` 回写）、非委派拒绝（**零请求**）、unarchive
  （`{"archived":false}` + 清账本标记）、list 50 行上限/标题/时间/状态、缺失会话显示
  `missing on server`、404/401 映射、无参默认 list、未知 action/缺 session 前置拒绝、
  server 解析（未知 id / 多台需显式）、服务器不可达时列表降级为一条 note 而不是 50 次重试；
  终审补充：运行中拒绝（零 PATCH）与 `force=true`、completed/error/aborted 均可归档、
  PATCH 后 GET 404 只写 `archiveHandledAt`、GET 失败只记重试（不写永久标记，unarchive
  保持原状）、list 分区按 cursor 跟页与触顶 truncation note。
- `test/provider.test.js` 增 3 项：start 成功后登记、duplicate-guard 拒绝仍保留已创建会话
  （stopReason=error）、从未建会话则零登记。
- `test/paging.test.js` 共 20 项（2.3.0 原 13 项 + 发版前 P1 探针 7 项；原 13 项 = 原 9 项 +
  审计补 4 项自然分页）：500+100 两页聚合（顺序/去重/2 次请求）、4 页→前 3 页 + `truncated` +
  prune floor、短首屏**无 cursor** 仅 1 次请求、空页结束、
  重复 cursor 防环、跨页重复会话只算一次、中途页失败 reject 且不缓存，以及默认（历史聚合）请求
  必须**省略** `archived`（2.2.1 语义）与默认可见列表（`{archived:false}`）首屏/每个 cursor
  后续页都必须带 `archived=false` 两条口径分开钉死；审计补的 3 项用**遵守 `limit` 的 offset
  fake** 钉住列表工具的自然分页：`limit=50` 打印 50 行且 cursor 续翻从第 51 行开始（连续三页
  无跳号/重复）、单机 profile 不带 `server=` 也能续翻、多 server 不带 `server=` 时拒绝给 cursor
  并提示先 `server=`、服务端无视 `limit`（返回 200 行）时不交出 cursor（`cursorUnsafe`，避免跳过
  未打印行）。
- 新增 `test/auto-archive.test.js`（31 项）：`0` 完全惰性（无定时器、零请求）；`72` 只归档
  完成 ≥72h 的 completed（边界含等号），`error/aborted/max-tokens/新完成/已归档/无 settledAt`
  全部跳过；内存账本与 `isDurable` 默认判据都暂停 sweep（且每生命周期只 warn 一次）；重复
  sweep 幂等、手动 unarchive 不被追归档；单轮 50 条上限 + 下一轮排空剩余 10 条；并发
  `sweepNow` 共享同一 in-flight；单条失败不阻塞其它行、失败行按 1h→2h→4h 退避且不占满名额；
  **写前活性校验**（续聊过 → deferred 只写独立 `activityDeferredAt`、不写永久标记；
  50 条 deferred 不占配额、不挡 10 条安静行归档；24h 后复查一次并刷新标记）；**PATCH 后确认 GET 报错 → markArchiveFailure +
  server 冷却**（与「GET 否认归档」分开覆盖）；**PATCH 403 也暂停 server**；**PATCH 404 + session.get 404 → retire、
  PATCH 404 + session.get 仍存在 → 暂停 server**；**PATCH 被接受但 session.get 否认 → 不写
  `archivedAt`/`archiveHandledAt`、记 failed、暂停 server**；405/501 暂停 server；坏 server
  不阻塞健康 server 拿到名额；server 未配置跳过；`dispose` 在行间打断在途轮次；第一轮
  `initialDelayMs`、之后按 interval 自续、unref、dispose 清定时器且陈旧回调不发请求、`start()`
  幂等；`describeAutoArchive` 口径、`/board` 快照（含默认关闭时仍返回 `enabled:false`）。
- 新增 `test/archived-filter.test.js`（4 项）：默认 `collectServer`（含归档）与默认可见列表
  （`archived:false`）各自缓存、互不污染；严格服务端对 `archived=false` 返回 400 时同一请求
  去参重试一次、`archivedFilter:'unsupported'`、能力位缓存后不再重复 400、TTL 失效后重新探测；
  历史聚合从不带参数（严格代理也能服务）；`opencode_sessions` 默认视图使用可见列表并输出
  fallback note。
- 新增 `test/config.test.js`（3 项）：`autoArchiveAfterHours` 缺省/负数/字符串/NaN/Infinity/
  `1e-9` → 0，正数与小数保留、`< 1/60` 回落 0，`delegate` 块规范化。
- `test/activate.test.js` 增 1 项：`apply()` 在 `delegate.autoArchiveAfterHours > 0` 时挂
  auto-archive 生命周期 effect、默认配置不挂，并从 `/board` 快照断言 `afterHours/intervalMs/
  initialDelayMs/maxPerSweep` 确实由配置传入（不是只把 effect 打开）。增 1 项：`apply()` 用 fake `storageDomain` 打开
  `opencode_client_delegations` domain、注册 `opencode_session_archive`、dispose 时关闭 domain
  （覆盖只在宿主启动时执行的接线）。
- 测试同步：`test/board.test.js` 三个截断用例改为分页 fake（1500 行的 prune/floor/无 floor
  语义）；`test/tool-contract.test.js` 断言 `opencode_board` 的 sessions/truncated 行；
  `test/client-render.test.js` 断言卡片与页面提示。
- `test/board.test.js` 增 1 项：可见列表触顶时，早先观察到的归档会话（updatedAt 低于
  prune floor）被有界 archived 扫描清理，可见列表本身不受影响；`test/list-route.test.js`
  断言 `/list` 请求带 `archived=false` 且响应行带 `archivedFilter`；`test/tool-contract.test.js`
  增 2 项：首次刷新前省略 `sessions:` 行、`archivedFilter:'unsupported'` 的标注；
  `test/delegation-registry.test.js` 增 2 项：`markActivityDeferred` 独立标记语义、
  `close()` 幂等（domain 只关一次）。
- 归档终审 non-blocking 收尾新增 12 项：`test/archived-filter.test.js` +5（`archived=true` 能力位与
  归档计数降级/快速失败、严格代理下归档状态 unknown 而非 active、正常 2.4.2 状态不变、去参重试
  失败保留原始 400 cause 且不缓存能力位、`servers/remove` 清理能力位）；`test/session-archive.test.js`
  +6（严格代理下 list 输出 `archived=unknown` + note、已 settle 但远端 busy 的拒绝/force、看板
  observation 行零请求判活、实时状态不可读时保持账本回退、归档/恢复推进 epoch 并清两槽、归档
  分区扫描 abort 后停止翻页/已 abort 零请求）；`test/board.test.js` +1（截断归档校正扫描失败后
  回滚节流、下一轮立即重试并清掉幽灵行）。全量 `npm run check`：**583 项测试全绿**。
- P2 审计修复新增 21 项：`test/auto-archive.test.js` +3（启动探测 401 → 暂停整台 server 且
  不占健康 server 名额、行级失败计数为 0；html-response / non-json / version-1 三种探测定论
  都暂停 server；`stale/aborted` 孤儿行 sweep 零请求跳过）；`test/paging.test.js` +4（遵守
  `limit` 的 offset fake：`limit=50` → cursor 续翻第 51 行且三页无跳号/重复、单机无 `server=`
  也给 cursor、多 server 不给 cursor 并提示先 `server=`、服务端无视 `limit` 时收回 cursor）；
  `test/tool-contract.test.js` +3（自然分页 cursor 文案、多 server 提示、`cursorUnsafe` 提示）；`test/delegation-registry.test.js`
  +3（孤儿行载入为 `stale+aborted` 并回写、tombstone 单独容量上限且 live 淘汰不删归档行、
  并发 `close()` 共享 promise 且 drain 期间不误报 `storage-domain`）；`test/session-archive.test.js`
  +4（孤儿行列表 `aborted (stale)` + 可读实时状态时免 force、实时判活读失败要求 force、
  裸 404/非 JSON 401/v1_unsupported 分类 + 反例、归档成功清 `archivedCache`/`archivedScanAt/Ids`）；
  `test/board.test.js` +1（归档后**下一次 board 刷新真的换边**、unarchive 后换回）；
  `test/sse.test.js` +1（`session.archived`/`session.unarchived` 清两槽 + 归档缓存）；
  `test/client-render.test.js` +1（看板渲染 `archivedFilter:'unsupported'` 提示）；
  `test/events.test.js` +1（归档事件 canonical 映射）。同时把 delegation-registry 的落盘断言
  从固定 sleep 改成轮询（全量串行下的时序抖动）。全量 `npm run check` 实际汇总：
  **606 项测试全绿**（`test()` 605 个 + `test/helpers/tool-harness.js` 由 `node --test`
  文件级计入 1；基线 604 = 603 + 1）。
- 范围 E（#140）新增 2 条 About 渲染用例：设置页「关于」块只渲染静态身份（插件名 / 宿主报告的
  已安装版本 / 仓库链接），并断言不再发起 `/about`、`/upgrade` 请求；加上 `scripts/check.mjs`
  的源码断言（无 `/about`、`/upgrade` 请求 / 无升级定时器 / 无「重新检查」等旧文案）。最终
  `npm run check`：**606 项测试全绿**。
- 发版前 P1（短页探针/幻影 cursor 能力位）新增 7 条 `test/paging.test.js` 用例：服务端把
  `limit=500` 钳成 200 时按 200 继续聚合（首屏 200 + 探针 + 后续页，到 1500 行上限 → 8 请求、
  `truncated=true`、无静默丢数据、每页都带 `archived=false`）；钳小页的列表在 1500 前结束 →
  全部聚合、`truncated=false`（4 请求）；n100 型「474 短页 + 非空 cursor」→ 首次 2 请求
  （首屏 + 探针空页）、`truncated=false`、TTL 内第二次刷新 1 请求、TTL 过期后重新探针（2 请求）；
  短页 + 无 cursor 仍 1 请求；探针 5xx 整次快照报错、不写缓存也不记能力位（下一次仍探针）；
  「钳小页 + 幻影 cursor」的深层空页不会反向污染能力位（两次调用都 4 请求、474 行）；整页后
  的短页 + 幻影 cursor 首次探针（3 请求），TTL 内第二次在短页结束（2 请求）；病态 10 行/页的
  server 被 `SESSION_MAX_PAGES` 12 请求截断并报 `truncated=true`。全量 `npm run check`：
  **613 项测试全绿**（基线 606 → 613）。
- 发版前尾巴修复（`fix/2.3.0-tails`，PR #143）新增 10 条、改 3 处断言：`test/session-archive.test.js` +4
  （归档分区被 200 钳位时 450 行全聚合、3 请求、每页仍带 `limit=500`；钳位分区超过页帽报
  `truncated` 且聚合到 400 行而非 200；n100 型「479 行 + 非空 cursor」首次 2 请求、能力位缓存后
  1 请求；探针 5xx 整次 reject 且不记能力位）；`test/paging.test.js` +2、改 1（3 台各 20 行无
  cursor / limit=50 → count 60、shown 50、`truncated=true`；`/servers/update` 清幻影 cursor
  能力位后重新探针；重复 cursor 用例改为断言 `truncated=true` + `limitReason='loop'`）；
  `test/list-route.test.js` +1（200 钳位 2000 行 → 1500 行、8 请求、`servers[].truncated=true`）；
  `test/archived-filter.test.js` +1（`/servers/update` 清归档过滤能力位后重新探测）；
  `test/tool-contract.test.js` +2（页帽先绑定打印真实行数、多 server 合并截断 note）；
  `test/client-render.test.js` 改断言（看板提示显示每台真实行数）。全量 `npm run check`：
  **623 项测试全绿**（`test()` 622 + helper 1；基线 613）。

### Fixed

- **短页 + 非空 cursor 的静默截断（发版前 P1）**：`collectServer` 原先把「短页（<500）」
  当成「没有下一页」，但同一文件的服务端页大小上限是 200；若某个 OpenCode 2.4.x 构建/代理把
  `limit=500` 钳到 200 且仍给 `cursor.next`，看板只显示 200 条却声称未截断。现在短页 + 非空
  cursor 会追一页探针：空探针 = 幻影 cursor（缓存 10 分钟，之后快路径单请求），非空 = 服务端
  钳小了页大小（继续聚合到 1500 行上限，`truncated` 如实反映）。短页 + 无 cursor 的快路径、
  `/board` 的 `truncated`/`sessionLimit` 输出与 10s 快照/single-flight/abort 语义不变。
- 看板在 >500 会话的 server 上不再静默缺会话；达到聚合上限时有明确提示而不是无声截断。
- **归档分区的短页静默截断（发版前 P1 之二）**：`lib/session-archive.js` 的
  `listSessionPartition` 原先把 `data.length < limit` 当成分区结束；服务端/代理把 `limit=500`
  钳到 200 时只读到前 200 条归档会话，`collectSessionArchiveStates()` 与截断看板的
  `collectArchivedSessionIds()` 校正都漏行（observation 幽灵行残留）。现在与看板聚合对齐：
  短页 + 非空 cursor 追一页探针，空页结束并缓存幻影 cursor 能力位（可信探针规则一致），
  非空则按 `limit * maxPages` 行 / `maxPages` 请求上限继续聚合；探针失败整次 reject、不记能力位。
  200 钳位 + 450 行的 fake 测试：3 个请求全聚合、`truncated=false`。
- **多 server `opencode_sessions` 合并截断漏报**：`truncated` 现在包含「合并行数 > limit」（在
  `slice` 前测量原始总数）。3 台各返回一页 20 行且都无 cursor、`limit=50` 时，以前 count 60 /
  shown 50 / `truncated=false`（尾部 10 行静默丢失）；现在 `truncated=true`，工具文本给
  「more sessions exist」并提示用 `server=` 续页或收窄过滤。
- **页帽先绑定时截断文案不准确**：`opencode_board` 的 sessions 行改为打印真实聚合行数
  （`truncated, showing first <n> (cap 1500)`，页帽时附 `request cap reached`、重复 cursor 附
  `cursor repeated`），看板页面提示同样显示每台真实行数；`collectServer` 新增 `limitReason`
  （`rows` / `pages` / `loop`），病态 10 行/页的 server 不再被说成「显示了前 1500」。
- **重复 cursor 被当成完整列表**：cursor 原地重复不能证明列表结束；现在停止遍历并报
  `truncated=true`（`limitReason:'loop'`），不再静默当作完整快照缓存。
- **`/servers/update` 未清能力位**：修改成功后同时
  `forgetArchivedFilterCapability` / `forgetPhantomCursorCapability`（旧 id+url 键与新 url 键），
  改 URL 或换回旧 URL 不再继承旧进程学到的能力位（`/servers/remove` 原本已清）。
- **`archived=false` 语义越界（终审阻塞 1）**：共享 `collectServer` 不再无条件带归档过滤，
  `/usage`、insights、skills 恢复「含归档」的历史聚合口径（与 stats 一致）；默认可见列表仍
  排除归档。老服务端/严格代理的 400 走一次去参重试，失败能力位按 server 缓存（TTL），该
  server 的列表退回 2.2.1（含归档）并在各界面标注，不再让整台 server 的看板退化离线。
- **运行中委派可被手工归档（终审阻塞 2）**：`opencode_session_archive action=archive` 先读账本
  `stopReason`，为空（运行中）默认拒绝并零 PATCH，`force=true` 才允许；确认语义对齐 sweep——
  `session.get` 404 只写 `archiveHandledAt`，GET 失败/未确认不写任何永久标记（archive 记
  `markArchiveFailure` 重试、unarchive 保持原 `archivedAt`），并写 host 日志。
- **deferred 行占满 sweep 配额**：因「远端活跃」被 deferred 的账本行写独立
  `activityDeferredAt` 跳过标记，后续 sweep 不再把它计入 `maxPerSweep`（每 24h 复查一次）；
  50 条 deferred 不再挡住新行归档。**注意**：2.3.0 之前（未包含本修复）的构建里 deferred 行
  会占满配额，不建议在生产启用 `autoArchiveAfterHours`；本版修复后仍是实验性、默认关闭的选项。
- **截断看板的 observation 幽灵**：可见列表触顶（>1500）时，早先观察到的归档会话可能因
  prune floor 被保留在 idle/unseen；现在截断周期额外做一次有界 archived 分区扫描（60s 节流），
  只清理由可见列表确认缺席的归档 id，正常规模（n100/e5 < 1500）不增加请求。
- **`opencode_board` 首次刷新前显示 `sessions: 0`**：缺少 listing 事实时省略该行，不再把
  「还没刷新」伪装成 0；`/board` 与工具复用同一 `serverInfo`。
- **`delegation-registry.close()` 幂等**：增加 closed 标志，teardown 与显式 close 重复调用不会
  二次关闭 domain。

- **去参重试失败时原始 400 被遮蔽（`lib/sessions.js`）**：`archived` 去参重试也失败时，原实现
  直接抛重试错误，首个 400 的「unknown parameter」上下文丢失。现在把原始失败挂到 `cause` 并在
  message 末尾保留其文本，重试错误自身的 `code`/`status`/`reason` 分类不变；由于重试没有成功，
  能力位不会写入（下一次仍会探测），避免把「主请求 400 + 底层真的挂了」误记为「不支持参数」。
- **能力位 Map 不随 server 移除清理（`lib/routes.js`）**：`POST /api/opencode-client/servers/remove`
  成功后按被移除 server 的 `id+url` 删除 `archived` 能力位条目；否则移除后重新添加同一远端（或
  服务端已升级）仍会命中旧的「不支持归档过滤」回退，直到 TTL 过期。能力位 key 含 `url`，不清理
  只影响同 id+url 的重新添加。
- **截断看板的归档校正扫描忽略 `signal`（`lib/board.js` / `lib/session-archive.js`）**：
  `collectArchivedSessionIds` → `listSessionPartition` → `listSessionPage` 现在逐层透传调用方
  abort signal，翻页之间也检查中止，页面导航后不再白跑第二页；扫描失败/中止时回滚
  `archivedScanAt`，下一轮截断周期立即重试，不会因为一次瞬时失败在 60s 内完全不做归档校正。
  已知不支持归档过滤的 server 直接跳过该扫描（`archived=true` 只会再次被拒）。
- **手工归档只看账本、不判远端实时 busy（`lib/tools.js` / `lib/session-archive.js`）**：账本
  `stopReason` 非空（已 settle）但会话被续聊、远端仍在跑时，`action=archive` 现在默认拒绝并
  提示（零 PATCH，`force=true` 才强制）。实时状态优先取看板 observation 行（零额外请求），
  没有该行时用一次 `session.get` 的 `time.busy > time.idle` 判断；读不到实时状态（老 server /
  传输失败）时保持原「只判账本」行为，工具描述已写明该回退。
- **归档/取消归档成功后未失效列表快照（`lib/session-archive.js`）**：PATCH 成功后
  `invalidateSnapshot` 同时清 `snapshot`/`visibleSnapshot` 两槽并推进 `snapshotEpoch`，看板与
  `/list` 立即换边，不再最多陈旧 10s；自动 sweep 走同一 `setSessionArchived`，同样受益。

- **P2 审计修复（9 条，见 TODO §8）**：
  - **自动归档对「启动探测 401/403」的 server 冷却失效（P2-1）**：`lib/http.js` 把探测到的
    401/403 直接记成 v1 定论，`requireV2` 抛无 HTTP status 的 `opencode.v1_unsupported`，
    `archiveFailureInfo` 只认 status/`_tag` → 归 `unknown`，于是配错密码的 server 每条行都记一次
    私有失败（per-row 退避）而不是暂停整台 server，坏 server 可吃掉整轮 50 条配额。
    `archiveFailureInfo(error, server)` 现兜底识别 `opencode.v1_unsupported` 的
    `reason`/`versionProbe.reason`：`unauthorized`/`forbidden` → `auth`（与 401/403 同分支暂停），
    其余探测定论（真实 v1、HTML/SPA、non-JSON、缺密码）→ `unsupported`（同样暂停，
    `error.reason` 缺失时回退 `server.versionProbe.reason`）；行级退避计数保持 0。fake 用例覆盖
    探测 401 与 html-response / non-json / version-1 三种探测定论。
  - **`opencode_sessions` 默认视图静默截断且永不给 cursor（P2-2）**：非分页路径丢弃
    `truncated/pages` 且 `nextCursor` 恒 undefined，文本无任何截断提示，而 README/COMPATIBILITY
    承诺可 cursor 翻页。审查轮次 1 曾把**看板聚合 cursor**（第 1500 行）当列表续翻 cursor，模型
    按提示会跳过第 51–1499 行；现按方案 A 把两种视图分开：`opencode_sessions` 回归**自然分页**
    ——每次向每台 server 取一页 `limit` 条（默认 50、上限 200），返回服务端自己的 `nextCursor`
    （`limit=50` 的第 2 页从第 51 行继续，连续翻页无跳号/重复），`truncated` 只表示「还有下一页」；
    多 server 未带 `server=` 时不给 cursor 并明确提示（单机 profile 无需 `server=`）。看板仍保留
    独立的 1500 聚合上限与自己的截断提示（`/board`、`opencode_board`、看板卡片），两者口径互不
    混用；`collectSessionRows` 不再透出 `pages`。列表请求固定 `order=desc`（与看板一致，
    newest-first 保证 cursor 锚点确定）；并加防御：服务端若无视 `limit` 返回更多行，服务端
    cursor 会指向未打印的尾部，此时**不交出 cursor**（`cursorUnsafe`）并提示提高 `limit`/收窄
    过滤。`collectServer` 的快照也不再对外暴露聚合 `nextCursor`（看板/`/list` 聚合自用，
    列表工具不再读取）。
  - **崩溃后 `stopReason:null` 孤儿行永不收敛（P2-3）**：`recordStart` 是该字段唯一写者，
    进程在 settle 前被杀 → 行永远 running，sweep 只认 completed 永不处理，手工归档必须
    `force=true`。`attachStorage` 载入时把「`stopReason:null` 且 `createdAt` 早于
    `staleAfterMs`（默认 24h）」的行标 `stale:true`、`stopReason:'aborted'`、
    `settledAt=createdAt` 并回写（additive 可选字段），列表显示 `aborted (stale)`；孤儿行
    不再是「运行中」，实时状态可读且空闲时手工归档不再需要 force，sweep 按 aborted 跳过。
    由于 stale 行正是账本无法担保「没在跑」的一类，实时判活**读取失败**时仍要求显式
    `force=true`（不静默隐藏可能仍活跃的会话；`liveSessionBusy` 新增 `unreadable` 区分
    「读失败」与「读成功但服务端无 time.busy」）。
  - **账本容量淘汰会删掉已归档行（P2-4）**：按 `createdAt` 淘汰不豁免 `archivedAt`/
    `archiveHandledAt`，2000 行 ≈ 21 天时自动归档（72h）后的行只剩约 18 天可恢复。现 live 行
    上限仍 2000，**归档/handled 行（tombstone）单独计入 `DEFAULT_TOMBSTONE_MAX` 5000**，超出才
    淘汰最旧 tombstone；live 淘汰永不触碰 tombstone（归档时也执行一次 trim 让 tombstone 上限
    即时生效）。
  - **Web 看板不渲染 `archivedFilter:'unsupported'`（P2-5）**：路由早已输出该字段，
    `lib/client.js` 没有提示。看板在与「会话列表已截断」同位置新增一条告警，点名哪些 server
    的服务端/代理拒绝 `archived` 参数、默认视图可能包含归档会话。
  - **`delegation-registry.close()` 幂等不完整（P2-6）**：二次 close 直接 `resolve()`，不等
    在途 close；且为了标记「正在关闭」临时把 `phase` 设成 `'domain'`，`describeStorage()`
    会瞬时误报 `storage-domain`。现在缓存共享 `closePromise`（二次调用返回同一 promise 并等待
    关闭完成）、新增独立 `draining` 标志（drain 期间如实报 `memory`）。
  - **归档后归档分区缓存未清 + SSE 不识别归档事件（P2-7）**：除 visible/all 快照外，
    `server.archivedCache`（归档计数，TTL 300s）与 `server.archivedScanAt/Ids`（截断看板校正
    扫描，60s）在归档/恢复成功后没有清，看板/看板计数最多陈旧 5 分钟；`lib/events.js` 也不识别
    2.4.2 的 `session.archived`/`session.unarchived`，unarchive 后最多等 10s。新增
    `invalidateArchiveCaches(server)` 在 `setSessionArchived` 与 SSE 事件处理处清理，并把两种
    事件映射成 canonical kind。
  - **裸 404 / 非 JSON 401 分类退化（P2-8）**：`statusOf` 在既无 `status`/`cause.status` 也
    无 `_tag` 时解析 message 里的 `UnexpectedStatus: <4xx|5xx>` / `HTTP|status <4xx|5xx>`
    兜底分类；正常 `_tag` 映射优先级不变。
  - **文档/测试漂移（P2-9）**：CHANGELOG 的 `test/paging.test.js` 项数 2 → 9（实际 9 项）；
    README「first 500-row snapshot」→ 1500 与 continuation cursor 说明；COMPATIBILITY 补
    回滚后旧构建写该行会丢新字段（newest writer wins）；`scripts/e2e-live.mjs` 新增可重复的
    归档回归步骤（创建/复用测试会话 → archive → 默认列表消失 → unarchive → 恢复 → 清理并恢复
    active，不碰用户会话）。

## 2.2.1 (2026-12-02) — [fix] `Session.view` 自动已读收尾

2.1.2「完成后自动已读」的 4 条 non-blocking 审查项收尾：读标记的水位只能来自被 dsh 消费的那次
idle、被拦截/未知 finish 不再算 completed、同步负向用例补齐、本地卡片与远端 marker 口径一致。
同批处理 PR #132 审查（deepseek-1017）：文档对齐白名单语义、`rawFinish` 归一化、
`assistant unreadable` 归因、冻结选中后仍检查 deadline、水位判据抽公共 helper；
grok-4.7 审查：本地 `markSeen` 改水位语义、冻结后失败事件不再误结算、assistant 读取绑定
水位、冻结用例去墙钟化；deepseek-1017 r2：`/seen` 路由接入水位语义、冻结选中后直接 arm
deadline、补正向失败事件用例并记录已知取舍（TODO §8）；grok-4.7 r2：正向失败用例把水位放到
`waitStartedAt` 之后（防止被 `staleCompletion` 吞掉）、`notAfter` 下无 `time.created` 的
assistant 改 fail-closed 跳过。
无工具 / 路由 / 配置形状变化。

### Fixed

- **`observedAt` 冻结（`lib/delegate.js`）**：`waitAssistant.pollV2` 首次看到新的 idle message 时
  先记下 `selectedIdleId` 与本轮水位（idle 的 `time.created`），并**停掉后续 poll**；在
  `readLastAssistant` 尚未返回的窗口里到达的完成事件不再启动第二次轮询，避免读到更晚一轮的 idle
  把水位覆盖成 dsh 没消费过的 turn（极端时还会用更晚一轮的 outcome 结算）。补「首次选中后二次
  completion 事件不覆盖水位」用例：假 server 第二次 idle 读返回更新的水位，断言只读一次 idle、
  只读一次 assistant、`onObserved` 与 `POST /view` body 都还是第一次选中的水位。
  （2.1.2 审查 ①）
- **`safety` 与「被拦截」finish 白名单（`lib/delegate.js`、`lib/provider.js`）**：`finish` 改为
  白名单，只有 `stop` / `tool-calls` 算正常完成；`stopReasonFor` 把 `safety` 与 `content-filter`
  一样映射成 `refusal`，对 `unknown` / 缺失 finish 及远端 `error` 一律非 `completed`（未知 finish
  归 `error`，诊断里带 `finish=…`）。同步 `waitAssistant.finish()` 复用同一白名单
  （`isCompletedOutcome`），不再用「排除 length/content-filter/error」的黑名单，被拦截轮次不会
  再把会话标成已读。补 `safety` 的异步/同步用例与 `unknown` finish 用例。（2.1.2 审查 ③）
- **本地 `observation.markSeen` 带水位语义（`lib/provider.js`、`lib/observation.js`）**：
  `settle()` 只在 `observedCompletionAt` 为有限正数（与 `markSessionSeen` 的
  `skipped: 'unobserved'` 同一判据）时本地 `markSeen`，并把该水位一起传给
  `observation.markSeen(serverId, sessionId, idleWatermark)`——本地行若已观察到更新的
  `idleAt > watermark`（锁释放后新一轮已落盘），则跳过本地清除，避免把新轮的本地未读清掉
  （远端 marker 单调、同样不会前进）；无水位仍完全跳过（交给远端 marker / 轮询）。`/seen`
  路由不带水位调用时保持原 session 级清除语义。补「有水位清 / 陈旧水位不清 / 无水位不清」用例。
  （2.1.2 审查 ④ + grok review ①）
- **同步负向补 `finish === 'error'`**（`test/provider.test.js`）：同步等待的异常 finish 用例从
  `length` / `content-filter` 扩展到 `error`，并与 `safety` 一起断言 0 次 `view`。
  （2.1.2 审查 ②）
- **白名单先按 `rawFinish` 归一化（`lib/delegate.js`、`lib/provider.js`）**：2.4.2 的
  `assistant.finish` 可选、`rawFinish` 保留 adapter 的原始原因，`finish` 缺失时先映射
  （`end_turn`/`stop_sequence`/`eos`→`stop`、`tool_use`/`tool_call`/`function_call`→`tool-calls`、
  `max_tokens`→`length`、`safety`/`recitation`→`content-filter`），无法识别的 raw 才按 unknown
  处理；显式 `finish` 优先。避免真实 adapter 的成功轮被误判成失败。（#132 review ③）
- **`readLastAssistant` 失败不再被说成「远端轮次异常」**：读取 assistant 的传输/解析失败现在以
  合成 `finish: 'unreadable'` + `unreadable: true` 收尾，`turnDiagnostic` 输出
  `opencode: assistant unreadable: …`（不再出现 `finish=undefined` / "remote turn ended"）；
  与真实的 `finish=unknown` 明确区分，且不写 read marker。同步/异步各补用例。（#132 review ②）
- **冻结选中后仍检查 deadline / signal**：选中 idle 后 `poll()` 永久短路，`readLastAssistant`
  的 settle 路径补一次超时/中止判断——assistant 读取挂住时按 `timeout` 收尾，而不是拖到
  `ocCall` 的 15 s 传输上限；补「慢 assistant 读超过 timeoutMs → reject timeout」用例。
  （#132 review ④）
- **同步负向补 `stopReason` 断言 + `tool-calls` 正例**：同步负向循环用与 provider 相同的
  `stopReasonFor` 断言 `length→max-tokens` / `content-filter|safety→refusal` /
  `error|unknown→error`；新增 `tool-calls` 同步已读正例、`readLastIdle` 在飞时来完成事件的用例、
  `unreadable` 与 `unknown` 的区分用例。（#132 review ⑤）
- **水位判据抽公共 helper**：`lib/sessions.js` 新增 `isValidIdleWatermark`，`markSessionViewed` /
  `markSessionSeen` 与 `provider.settle()` 的本地 `markSeen` 门槛共用，避免「本地清卡片 vs 远端
  marker」判断漂移。（#132 review ⑤）
- **文档同步白名单语义**（`docs/subagent-seam.md` §3.2、`README.md` / `README.zh.md`、
  `COMPATIBILITY.md`、`docs/TOOLS.zh.md`）：正常完成只认 `stop` / `tool-calls`，
  `safety` / `content-filter`→`refusal`，`unknown` / 缺失→`error`（不标已读）；补 `rawFinish`
  归一化与 `assistant unreadable` 的说明。（#132 review ① / grok review ⑤）
- **选中 idle 后的失败事件不再误结算**（`lib/delegate.js`）：idle 冻结后，
  `subscribeIdle` 的 `failed/error/interrupted/aborted` 分支先判断事件 `created` 是否不晚于选中
  idle 的水位——晚于（或无法证明）就是后续 turn 的失败事件，忽略并交给已冻结的
  `readLastAssistant` 正常收尾，不再把 dsh 已消费的成功轮 reject。（grok review ②）
- **assistant 读取绑定冻结水位**（`lib/delegate.js`）：`readLastAssistant` 按 `notAfter=选中
  idle 水位` 过滤消息（OpenCode 2 的 assistant `time.created` 在该轮 idle 之前，后续轮必然更晚），
  避免请求在更晚一轮落盘后才被处理时把后一轮正文当成本轮答案；有界时**无 `time.created` 的消息
  按 fail-closed 跳过**（无法证明属于冻结轮次，与完成事件「宁可丢」同向），无 `notAfter` 的旧调用
  保持原行为；异常数据下可能把可见答案判成缺失（→ error，不标已读），记录在 TODO §8。
  （grok review ③ + grok r2 ②）
- **冻结回归用例去墙钟化**（`test/completion.test.js`）：第二次完成事件改为在「assistant 请求
  到达」（此时选中必然已冻结）时触发、`readLastIdle` 在飞用例也在 idle 请求到达时触发，不再依赖
  `setTimeout` 调度顺序；另补「后续失败事件被忽略」「assistant 读取绑定水位」两条用例。
  （grok review ④）
- **`isCompletedOutcome` 注释精确化**（`lib/delegate.js`）：已读判定与 `stopReasonFor` 在
  「是否 completed」上一致，但被拦截 finish 同时带 `error` 时标签可能不同（`refusal` /
  `max-tokens` 优先），不再写成「error 优先」。（grok review ⑥）
- **`/seen` 路由接入水位语义**（`lib/routes.js`）：`POST /seen` 已解析出请求体或行上的 `idle`，
  现在把它一并传给本地 `observation.markSeen(server.id, session, idle)`——用户点旧行（`idle`
  落后于行当前 `idleAt`）时只清到该水位，不会把已落盘的新一轮本地未读清掉；无 `idle` 的调用
  （未知 session）此前已 400。补「旧行水位点击不清新轮」路由用例。（deepseek r2 ①）
- **冻结选中后直接 arm deadline**（`lib/delegate.js`）：选中 idle 后除了轮询冻结，还立刻按
  `deadline - now` 设定定时器直接 `finish(timeout)`（`finish` 幂等、读取返回后结果被丢弃），
  assistant 读取永不返回时也能按调用方 `timeoutMs` 收尾，而不是拖到 `ocCall` 的 15 s 传输上限；
  补「读取永不返回 → 按时 timeout」用例。（deepseek r2 ②）
- **补正向失败事件用例**（`test/completion.test.js`）：assistant 读取进行中触发
  `failed`/`interrupted` 且 `created = 选中水位 - 1`，断言 `/remote session failed/` / `/aborted/`
  reject——与「晚于水位被忽略」用例互为反方向，防止 guard 方向改反只测一侧。水位在
  `subscribeIdle`（`waitStartedAt` 之后）捕获并断言 `watermark > waitStartedAt`，避免事件先被
  `staleCompletion` 吞掉、用例假绿。（deepseek r2 ③ + grok r2 ①）
- **记录已知取舍**（TODO §8 P3，未实现）：`notAfter` 有界时缺 `time.created` 的 assistant 按
  fail-closed 跳过（无界保持旧行为，异常数据下答案可能判成缺失）；显式 `finish` 不在 canonical
  枚举时仍落 `error`（`rawFinish` 别名只在 `finish` 缺失时生效，将来可让显式值也走别名表）；
  本地 `markSeen` 只看 `idleAt` 的窄窗口（`run.finished` 先到、listing 未推进时旧水位仍可能清
  新轮本地未读；远端安全，下次 listing 恢复）。（deepseek r2 ④ + grok r2 ②③）

## 2.2.0 (2026-12-01) — [delegate] 薄接入：只读上下文占用 + prompt 返回 inbox id

2.2.0 只做两项「薄接入」（只读 / 元数据），不接管远端会话内部：`opencode_session_context`
读模型实际上下文占用；`opencode_prompt` 的 fire-and-forget 结果直接带新消息的 inbox id，把
「追加 → 管理（取消/改投递）」的闭环补齐，不用再先 `opencode_inbox(action=list)` 一次。
`revert` / `worktree` / 改动审批仍在 TODO §1.4 暂缓。

### Added

- **新工具 `opencode_session_context`（只读；工具数 28 → 29；需 OpenCode ≥ 2.4）**：读远端会话的
  模型上下文（SDK `client.session.context` → `GET /api/session/{id}/context`，2.4 新增）。
  输出紧凑摘要，**不返回消息正文 / tool 输出**（端点回的是整个上下文窗口，长的会话可达数百 KB）：
  总消息数、按消息类型计数、最早/最新消息时间与跨度、成本合计、**最新 5 条**消息 id，以及两种
  token 口径——逐条 assistant 的 token 之和（按步统计、缓存上下文会重复，会高估窗口）与
  `window:` 行（最后一条 assistant 的 `input + cache.read` ≈ 当前窗口）。空上下文输出
  `messages: 0 (empty context)`；响应不是数组时按**形状错误**明确报错（带实际类型），不静默当空
  上下文。单目标工具（`server=` 走共享 `resolveTarget`，`session=` 必填）。
  **2.0–2.3 兼容**：复用 `inbox` 同款版本提示机制（`lib/http.js` 的 `endpointVersionHint`），
  先用探测结果回答 `requires OpenCode >= 2.4`（不发 context 请求），避免老 server 的裸 404 被
  误报成「会话不存在」。错误映射：未知会话（SDK 声明的 404 `SessionNotFoundError`）回
  `opencode: session <id> not found on server <id> (HTTP 404)`，401 沿用探测的凭据错误，
  工具统一输出 `opencode_session_context failed: …`。**端点自身 401**（探测已缓存 v2 后，SDK 回声明式
  `UnauthorizedError`、无 HTTP status）特判成 `HTTP 401` + Basic auth/`OPENCODE_SERVER_PASSWORD`
  提示；**非 JSON 响应**（老构建/SPA 的 HTML 页，`UnsupportedContentType`）也带「requires >= 2.4」
  版本提示，避免只报 content-type。只读、不写远端。
- **`opencode_prompt` fire-and-forget 返回 inbox id**：`sendSessionMessage` 的 `wait=false` 分支
  捕获 `client.session.prompt` 返回的 `SessionInboxUser`，返回形状新增 `inboxId`（有 id 时）与
  `delivery`（服务端回显 `steer|queue` 时），原有字段不变。工具输出：回显 `delivery` 时带
  `inboxId=…, delivery=…` 并提示**仅在该消息未被消费前**可用
  `opencode_inbox(action=steer|queue|cancel, id=…)` 改投递/取消；未回显时只打 `inboxId=…`，
  不臆造 delivery、也不提示 cancel；**不新增任何请求**。
  服务端没回 id（非 inbox 路径 / 旧构建）时保持原输出并注明「no inbox id」，不报错；
  `wait=true` 行为不变（等本轮结束、不返回 inbox id）。

### Changed

- `@opencode/client` 的声明式错误（如 `SessionNotFoundError`）经 `ocCall` 包装后现在保留
  `opencodeName`——只认 SDK 的 `_tag`（不掺 `TimeoutError`/`AbortError`/`TypeError` 等 JS/DOM
  名字）；`UnexpectedStatus` 的 HTTP 状态从 `cause.status` 取出，且只在 SDK 文案尚未包含该数字时
  追加（不再出现 `UnexpectedStatus: 404 · status 404`）。工具错误文本因此能区分「会话不存在
  （404）」「端点 401」与传输失败。调用语义与错误 `code` 分类不变；但委派台账的 `errorName` 可能
  从 `OpenCodeError` 变为声明式错误名（如 `SessionNotFoundError`），排查时更精确。
- `opencode_prompt` 的工具 description 精简，并写明 inbox id 的「消费前可管理」语义。
- 文档同步：README 两版 / `ARCHITECTURE.md` / `docs/ARCHITECTURE.zh.md` / `docs/TOOLS.zh.md` /
  `CONTRIBUTING.md` 工具数 28 → 29，`opencode_prompt` / `opencode_session_context` 的说明与只读属性；
  COMPATIBILITY 记 2.2.0 工具面与 `session.context` 的 2.4 版本门槛。

## 2.1.2 (2026-12-01) — [delegate] 委派/等待完成后自动已读

异步委派（`opencode-<id>` / `opencode-auto` provider 与 `opencode_delegate` 工具）以及同步等待
（`opencode_prompt(wait=true)` 等走 `waitAssistant` 的路径）在 dsh 消费结果后，自动清掉远端会话的
「未读」标记，不再把完成的 run 留在看板「刚完成 · 未查看」里；历史与台账里的「委派」chip 不变。

### Added

- **统一的「已读」公共方法**（`lib/sessions.js`）：新增
  `markSessionSeen(server, sessionId, idleWatermark)`——把「dsh 消费完成时观察到的 idle 水位」直接
  作为 `POST /session/{id}/view {idle}` 的 body 推送，返回
  `{supported, ok, idle?, skipped?, error?}` 且**永不 reject**（`ocCall` 内同步 throw 也被折成
  `ok:false`）。`server.autoSeenDelegations: false` 在这里统一跳过（`skipped: 'disabled'`），两条
  路径共用一套语义。
  - **上游语义（OpenCode 2.4.2 `Session.view`，按源码核对）**：`input.idle > session.time.idle`
    → 204 no-op；`viewed >= input.idle` → 204 no-op；否则
    `time.viewed = max(input.idle, viewed)`。所以 `Date.now()` 失效的原因不是「不相等」，而是
    **墙钟晚于该次 idle**，被判 no-op；标记本身是单调的，推一个稍旧的、已捕获的水位是安全的
    （只标到 dsh 消费的位置，之后新 turn 的 idle 仍是未读）。
  - **水位在仍持锁时捕获**：`waitAssistant` 在结算该轮时捕获 idle message 的 `time.created`
    （2.4.2 上等于 `session.time.idle`），并把它传给 `markSessionSeen`；helper **不再回读**会话当前
    的 `time.idle`——锁释放后新 turn 可能在 GET 前完成，回读会把从未被 dsh 消费的新轮标成已读
    （由 review 指出）。拿不到水位时返回 `skipped: 'unobserved'` 保守跳过，不猜时钟。
- **`autoSeenDelegations` server 级开关**（`lib/config.js`）：可选布尔，默认 `true`；设为
  `false` 时该 server 上**异步委派与同步等待都不自动点掉**（view 写入直接跳过）。
  `opencode-auto` 复用 per-server `createProvider`，服务端字段自动透传，无需额外配置。
  `servers/update` 会保留该字段；但 `POST /servers` 是整条替换，**重新添加同 id 的 server 会把
  它重置回默认 `true`**，需要重新填写（README 两版已提示）。

### Changed

- **异步委派路径**（`lib/provider.js`）：`settle()` 在 dsh 即将消费结果时，对
  `stopReason === 'completed'` 的 run 调 `markDelegationSeen`（内部走 `markSessionSeen`，水位由
  `asyncPrompt` 新增的 `onObserved(at)` 从等待层透传），随后 `invalidateSnapshot(server)`；若 host
  提供了本地 observation，还会调 `observation.markSeen()` 立即把卡片移出「未查看」。写入是
  **fire-and-forget**：失败被吞掉，不改变 `settle()` 的返回值/时序；台账 chip 来自进程内台账，
  和远端 read marker 无关，因此「委派」chip 仍在。
- **同步等待路径**（`lib/delegate.js`）：`waitAssistant` 的 `finish()`
  （`opencode_prompt(wait=true)`、`runCommand`/`initSession` 等共享）不再写 `Date.now()`，改为同一
  `markSessionSeen(server, sessionId, 水位)`；只在该轮被 dsh 消费时（`resolve` 之前、水位已在持锁
  期间捕获）触发，失败吞掉、不影响返回值；写入成功后同样 `invalidateSnapshot`（此前只有异步路径
  刷，同步路径的看板最多陈旧 10 s）。`asyncPrompt` 新增 `markViewed: false` 与 `onObserved(at)`
  选项：异步 provider 关闭该共享钩子、由 `settle()` 统一打标记并复用同一个水位——同一 turn 仍然
  **只写一次** `view`。
- **失败 / 中止的 run 保持未读（两条路径口径统一）**：`error` / `aborted` / `max-tokens` /
  `refusal` 不写 read marker，继续留在「刚完成 · 未查看」供用户关注（该分区本来就是为这些 run
  存在的）。异步 provider 只看 `stopReason === 'completed'`；同步 `waitAssistant.finish()` 对
  `value.finish` 为 `length` / `content-filter` / `error` 的轮次同样跳过（此前会误写已读）。

## 2.1.1 (2026-12-01) — [fix] 稳健性 P3

修复 2.1.0 review（`TODO.md` §8）留下的 11 条 P3，并处理 PR #125 两轮 review（deepseek 1 个
阻塞 + 建议批：wait 锁覆盖 `prepareTurn`、completion 基线改远端对远端、`prepareTurn` 顺序、
锁释放兜底、单飞/台账守卫作用域、看板骨架、`/usage` stale 行高；grok r1：completion 过滤方向
与缺失时间戳、台账 loading 占位、pre-abort unhandled rejection、lastParseError 过期、retry 在飞
时被吞、markSeen 缺 serverId 等；grok r2：首帧骨架与「/board 已到、台账未到」帧必须同一套高度
（同一 `ledgerSkeletonBody(min(remembered,5))`，不写死 5 行））。
无工具/路由增删，`opencode_*` 与 15 条宿主路由形状不变。无 defer 项：11 条全部落地。

### 行为变化（patch 内收紧，需知会）

- **`POST /api/opencode-client/seen`**：`server` 未知 id、或配置了多台但省略 `server` → **400**
  （与工具层同一契约），不再静默回落到第一台。单机省略 `server` 仍隐式选中；仓库内 UI 一直显式
  带 server，故现有流程不受影响。外部手写 HTTP 调用若依赖旧回落需改显式 id。
- **同 session 并发**：第二个 `wait=true` prompt / await 在**任何**远端写入（含 `prepareTurn` 的
  agent/model 切换与回滚）之前被拒；同 session 第二个 `trackRun` 抛 `opencode.session_busy`。

### Fixed

- **`/seen` 的 server 解析不再静默回落第一台**（`lib/routes.js`）：复用 `lib/server-select.js`，
  未知 id 与「多机但省略 server」都返回 400（与工具层同一文案），单机省略 server 仍隐式选中；
  仓库内 UI（`markSeen`）一直显式带 server，故现有流程不受影响。回归测试改为锁定显式拒绝，
  并新增多机缺省/单机隐式两条用例。
- **`opencode_board` 过滤后的计数只统计选中 server**（`lib/tools.js` + `lib/observation.js`）：
  `observation.board({ serverId })` 在分区**之前**过滤，`unseenCount` / `idleCount` / 各分区行
  及标题、live、health 行都只描述本次 `server=` 选中的机器；省略 `server=` 仍是全局聚合。补
  tool-contract 用例（两台机器各 1 unseen/1 idle，n100 另有 1 running）。
- **`opencode_delegate` 复用共享选机策略**（`lib/activation.js`）：删除自带的 `pickServer`，
  改用 `selectServer` / `serverIds`，空列表错误文案也与其他工具一致（`configured: (none)`）。
  防止两套语义以后漂移。
- **wait lock 下沉并覆盖 `prepareTurn`**（`lib/delegate.js`、`lib/session-run.js`、`lib/catalog.js`、
  `lib/manage.js`）：原来只有 `asyncPrompt` 持锁，`runCommand` / `initSession` / `syncPrompt`
  直调 `waitAssistant` 仍可并发；PR #125 review 又发现 `sendSessionMessage` 在取锁**之前**先
  `prepareTurn()`，第二个 `wait=true` 会先改（甚至回滚）远端 session 的 agent/model 才被拒。
  现在：`waitAssistant` 自身默认加锁；`asyncPrompt` 增加「调用方已持锁」参数；`sendSessionMessage`
  在 `prepareTurn` **之前**取锁，被拒的并发 turn 不再产生任何 `/agent`、`/model` 请求。
  `withWaitLock` 的 release 幂等，`waitAssistant` 的 setup 异常也走 `finish()` 释放锁，避免永久
  占用。补：第二个 `wait=true` 被拒时零 agent/model 请求、prepareTurn 失败后锁已释放、timeout
  后同会话可再次等待、直接 `waitAssistant`/`runCommand`/`initSession` 发送前拒绝等用例。
- **SSE completion 事件用保守组合基线过滤**（`lib/delegate.js` + `lib/events.js` + `lib/sse.js`）：
  `captureTurnBaseline` 返回 `{ id, createdAt }`（上一条 idle 消息的 id 与远端 `time.created`）；
  `normalizeEvent` 保留原始 `created`（缺失为 undefined），`subscribeIdle` 第三参只带
  `{ at: created }`（删掉无用的 `id`/`wireType`）。`waitAssistant` 的 `staleCompletion()` 采用
  **宁可丢、交给 poll** 的方向：① 无 wire `created` → 丢弃（`Date.now()` 兜底会让迟到事件冒充
  新事件）；② `created <= baseline.createdAt` → 上一轮事件（**真正同源判据**：与上一条 idle
  同一台远端时钟）；③ `created < waitStartedAt`（本地墙钟，**启发式**兜底：远端时钟落后本地或
  事件在 wait 前到达时宁可丢）。只有三条都排除才直接 `finish`，否则转 idle-message id 基线的
  轮询结算。**代价**：远端时钟落后本地时，完成事件会被丢弃并改由 poll 结算（通常 +0.3–1.5s
  延迟），这是有意的设计取舍，而不是错误。这修掉了 grok 指出的旧窗口问题（旧 `at < waitStartedAt - 5s` 会接受
  `[waitStartedAt-5s, waitStartedAt)` 内迟到的 `failed`/`interrupted`）。**限制**：上游
  `session.execution.*` 协议不带 turn/message id，时间基线只能降低、不能完全消除误结算窗口
  （多客户端同时驱动同一 session 等极端场景）；被丢弃的事件一律由 poll 兜底，因此「丢弃」只会
  增加延迟，不会错结算。补「wait 前 1s 的 failed 丢弃且不 finish」「baseline 前事件丢弃」
  「无 created 丢弃」「本轮 failed 仍结算」四条用例，外加「远端钟慢 2s → 事件被丢弃、由 id
  轮询结算」的延迟代价用例，以及「远端钟超前：`at > waitStartedAt` 但 `at <= baseline.createdAt`
  → 只能由 baseline 规则拒绝、poll 结算成功」的隔离用例。
- **single-flight 合并 per-caller signal**（`lib/sessions.js`）：`collectServer` / `collectStats` 的
  共享请求改用自己的 `AbortController`，调用方 signal 通过 `joinInflight` 各自竞速：一个调用方
  abort 只结束它自己的 promise，其他并发调用方继续拿到同一份结果；按 refcount，**最后一个**
  等待者离开才取消底层请求并清掉 single-flight 槽位；被 abort 的结果不写缓存。`collectStats`
  对 abort 调用方保留既有 `{ supported:false, error:'aborted' }` 形状。`joinInflight` 对
  **进入时 signal 已 abort** 的调用方也挂上 shared-promise 的 rejection handler（早退路径不挂
  会留下 unhandledRejection）；补两路并发、一路 abort、pre-abort（含 `unhandledRejection`
  监听、槽位清理、不写缓存）四类用例。
- **`prepareTurn` 的 agent/model 切换原子化**（`lib/session-run.js`）：先本地校验 model ref（非法
  model 在任何远端写入前拒绝）；顺序按 PR #125 review 改回 **agent 先、model 后**（上游
  `switchModel` 是否独立于当前 agent 未被文档确认，model-first 会让「只对新 agent 合法」的模型
  提前失败）；model 失败时用 `session.get` 读到的旧 agent 回滚后再抛错（读不到旧值则保留原始
  错误）；agent 失败则尚未写 model。回滚明确是 best-effort：回滚写入失败被吞掉、原始错误优先
  抛出（该层没有 logger，半应用状态可由下一次 `session.get`/看板看到）。补 agent 失败不动
  model / model 失败回滚 agent / 非法 model 零请求 / 读不到旧 selection 时无回滚 / 回滚写自身
  失败仍抛原始错误五条用例。
- **看板骨架/加载态为委派台账预留高度**（`lib/client.js`）：首帧 `boardSkeleton` 增加两档
  `boardDelegationSkeleton`（冷访问/空台账按「空态一行」，之后按上次 `/delegations` 记住的折叠
  行数 ≤5）；并修 `/board` 已到、`/delegations` 未到的那一帧——`boardDelegationSection` 在
  `state.value === null` 且未失败时调用**与首帧完全相同的** `ledgerSkeletonBody(Math.min(readLedgerRows(),
  LEDGER_COLLAPSED_ROWS))`，不再写死 5 行；真实行统一 18px 行高/行距/overflow，header 高度与骨架
  统一 20px（刷新按钮 minHeight 不再造成几像素差）。无委派进程两帧都是 17px 一行空态，不会出现
  17 → 106 → 17 的顶动。补：冷访问落地帧空态一行、记住 3 行时落地帧 3 行、以及同一 remembered
  下首帧与落地帧行数/`minHeight` 一致三条断言。
- **同 session 并发委派拒绝而不是重复计费**（`lib/session-run.js`、`lib/provider.js`、
  `lib/ledger.js` + 工具描述）：台账按「会话 attach→settle 的 usage 差值」记账，同会话两个重叠
  run 会各自领走整段差值；`trackRun` 现在对已在飞的同 session 抛 `opencode.session_busy` 可读
  错误（键按 server 作用域，跨 server 同 id 不误拒；settle 只摘自己的 entry），
  `opencode_prompt` / `opencode_delegations` 的描述写明「一个 session 同时只允许一个 live/awaited
  run」。provider 侧被该守卫拒绝的 start 不再留下 error 台账行（`ledger.discard`；provider 每次
  委派新建 session，守卫是防回归检查，且 OpenCode 2 无 session-delete 端点，刚创建的空会话无法
  回收——已注释说明）。**共享 run 表键改为 `server.id\0session`（`runKey`）**，SSE 与
  `interactions.js` 的查表同步更新，跨 server 同 id 的两个 run 都保持可寻址、不会拿到另一台
  server 的 directory/agent。补同 session 拒绝 / 跨 server 不误拒 / 被拒 start 无台账行三条用例。
- **看板次级请求不再静默失败**（`lib/client.js`）：`/usage`（7 天）、`/insights`、
  `/insights/skills`、`/insights/activity`、`/upgrade` 去掉 `.catch(function () {})`。无数据时对应
  面板显示失败态 + 「重试」（复用 `asyncSlot` 错误行；活跃度用同尺寸失败卡），已有数据时失败
  刷新用 `staleBadge`（「· 刷新失败 + 重试」）；`/upgrade` 失败在页头显示「版本检查失败 · 重试」。
  `/usage` 的「已有数据但刷新失败」放进卡片已预留的 16px 单行槽（不再撑高 34px 用量行）。
  **修了 grok 指出的重试吞并 bug**：`schedulerSoon` 对正在 running 的任务只改 `nextAt`，而
  `schedulerTick` 会跳过 running 任务 → 在飞时点重试会丢失；现在直接置 `pending`，
  `schedulerFinish` 在本次请求结束后立即补跑。收口一次性边界：`schedulerEvery` 重注册/stop 时
  把旧 task 标记 `disposed`，其 in-flight finish 不再执行旧闭包或消费 pending；开始一次 run 时
  清空 pending（heavy 被占用时保留 pending，等真正开跑再消费），避免一次重试跑两遍；`finish`
  补跑前还校验任务仍在 `SCHEDULER.tasks` 中（被 effect cleanup/换 key 摘除的旧任务即使没走 stop
  也不会在卸载后 setState）。补 client-render 断言（失败分支直接渲染、重试回调、stale 单行槽、
  「schedulerSoon 连续两次 → 第二次在首个请求 settle 后执行」、重注册/stop 的 disposed 边界）。另外 `markSeen` 对缺失/空
  `serverId` 直接跳过（否则 JSON 会丢字段、多机 host 回 400），补用例。
- **SSE `parseFailures` 改为滑动窗口并暴露到健康行**（`lib/sse.js` + `lib/routes.js` +
  `lib/tools.js`）：计数改为 10 分钟窗口（`parseFailureTimes` / `recentParseFailures()`），长时间
  健康后自然过期，不再把偶发坏帧攒成生命周期总数；窗口内仍达到 `maxAttempts` 才 `gave-up`，
  `retry()` 清零。`/board` 的 `sse` 行新增 `parseFailures` / `parseFailureWindowMs` /
  `lastParseError` / `lastParseErrorCode` / `lastParseErrorAt`（**仅在窗口内计数 >0 时暴露**，
  过期后不再把旧错误挂在「0 failures」旁边）；`opencode_board` 健康行同样只在窗口内有失败时
  输出计数与最后一条错误。补窗口过期、/board 载荷（含过期后 lastParseError 清空）、健康行用例。

### Tests

- `npm run check`：`check.mjs` + `check-manifest.mjs` + **423** 个 node test 全绿（仍为
  `--test-concurrency=1`）。
- 真机（e5 / n100，OpenCode 2.4.2）：
  - `scripts/e2e-live.mjs` 两台各 **11/11** 步通过（probe、read surface、delegate、schema、
    follow-up wait、shell、workspace、fork/compact、abort、unsupported paths）。
  - board / SSE / usage 实测：2 台 server `refreshAll` + `observation.board`、`collectStats`
    7 天、`subscribeEvents` 打开成功，**7/7** 通过。

### Notes

- 无 defer/未做项。
- `lib/http.js` 探针、`opencodeValue` parse-first 回退等 2.1.0 既有保留项未改动。

## 2.1.0 (2026-12-01) — [http/sdk] 裁剪宿主 HTTP 面 + SDK 迁移

### Removed

- **删除 28 条「工具能力镜像」宿主路由**（`/api/opencode-client/*`）：这些路由是工具能力的第二份
  HTTP 副本，仓库内没有 client 调用方（`lib/client.js` 只调用 14 条 UI 路由）。清单：
  `/sessions`、`/messages`、`/fork`、`/summarize`、`/init`、`/children`、`/shell`、
  `/git/status`、`/git/diff`、`/file`、`/find`、`/models`、`/commands`、`/skills`、`/tools`、
  `/references`、`/command`、`/agents`、`/session-info`、`/share`、`/events`、`/status`、
  `/prompt`、`/abort`、`/search`、`/mcp`、`/progress`、`/session`。
- **`/list` 本版本不删**：它在 COMPATIBILITY「Covered by the 1.x compatibility promise」内，
  删除属破坏性变更，**保留并随 3.0.0 再评估**；route 边界形状由 `test/list-route.test.js` 锁定。
- 测试随路由删除：`test/route-session.test.js` 整个移除；`test/board.test.js` 的 server 解析回归
  改测保留的 `/seen`；新增 `test/list-route.test.js`；其余测试只保留仍测保留路由的部分。
- 工具面能力不变（`opencode_*` 工具直连 `lib/*`，e2e 直连 OpenCode）；**后续有真实调用方再实现**，
  不再把「工具能力的第二份 HTTP 副本」随包发布。
- 保留 15 条路由（14 条 UI + 1.x promise 内的 `/list`）：`/about`、`/board`、`/delegations`、
  `/insights`、`/insights/activity`、`/insights/skills`、`/list`、`/probe`、`/seen`、`/servers`、
  `/servers/remove`、`/servers/update`、`/sse/retry`、`/upgrade`、`/usage`。

### Changed

- **SDK 化（Phase 1，`feat/2.1.0-sdk-phase1`）**：收口三处 OpenCode 读路径，措辞按实际改动纠正：
  只有「版本探测」换了传输；「统计」是 deprecated 别名换名；「活跃会话」原本就是 SDK（无实现改动）：
  - **版本探测** `lib/http.js` `probeApiInfo`：裸 `GET /api/info`（`node:http`）→
    `client.server.info()`。探测自建最小 SDK 实例（`@opencode/client` 仍精确锁定 `2.4.2`），
    不 import `lib/oc-client.js`：后者依赖 `requireV2`，且 `ocCall → requireV2 →
    ensureApiVersion → probeApiInfo` 会自等待、两者还会互相 import 成环；依赖保持单向
    `http.js → @opencode/client`。生成 client 把 HTTP 状态折进类型化错误，因此用公开的
    `ClientOptions.fetch` 钩子记录 status/content-type，按状态映射原有诊断，并恢复旧手工传输
    的三条保证：**不跟随重定向**（`redirect: 'manual'`；否则 3xx 可能被跟成 200 HTML，把一次
    瞬态跳转钉成永久 v1）、**先解析 JSON 再看 content-type**（200 响应先读 body 并 `JSON.parse`，
    合法 JSON 即使没有 content-type 或配 `text/plain` 也能识别，不再误记 `non-json`）、
    **8 MiB 响应上限**（`opencode.response_too_large`：有 `Content-Length` 提前拒绝，chunked 体按
    reader 逐块计数、超限立即 `cancel()`，不整包缓冲）。请求带 `accept: application/json`；
    网络错误保留内层 cause（如 `ECONNREFUSED`）；非 http(s) scheme 在发请求前报
    `opencode.invalid_url`。**错误语义**：探测只写 `versionProbe`（`probe-ok`/`version-1`/
    `unauthorized`/`forbidden`/`html-response`/`non-json`/`invalid-response`），或抛瞬态的
    `opencode.probe_http` / `opencode.network` / `opencode.timeout` /
    `opencode.response_too_large` / `opencode.invalid_url`；401 本身不抛 `opencode.unauthorized`，
    后续调用才会以 `opencode.v1_unsupported` 拒绝。探测缓存、瞬态负缓存 TTL、`resetApiVersion`
    与 `TRANSIENT_PROBE_CACHE_MS` 语义不变。超时改为整次探测的墙钟 deadline（旧实现是 5 s
    静默超时 + 120 s 绝对上限；生成的 client 只暴露 AbortSignal）。
  - **用量/归因统计** `lib/sessions.js` `collectStats`：`client.session.stats` →
    `client.experimental.session.stats`（前者已被上游标记为下个小版本移除；路径/载荷相同）。
    对外归一化形状不变，`tokens.cache` 仍展平为 `cacheRead`/`cacheWrite`。
  - **活跃会话** `lib/sessions.js` `collectStatus` / `lib/sse.js` 回填：确认原本就走
    `client.session.active()`（#18/#23 早已迁移，仓库内无裸 `/session/active`），本轮未改实现；
    失败仍报错、绝不降级成空 map，并加门禁防回退。
  - **保留的裸 HTTP（`requestRaw`，Phase 2 再收）**：v1 `/global/health` 兜底、`/probe` 路由的
    二次 `/info` 校验、per-session permission/form 回退。（Phase 2 已收口后两项的传输，见下条
    Phase 2；`parse-first` 补读与 v1 兜底仍保留。）
- 测试：`test/http.test.js` 新增探测侧 3xx/HTML/non-JSON/无版本/401-非JSON/invalid-url/
  非 http(s) scheme/网络内层 cause/body 挂起超时用例，以及**真实走非 JSON content-type 的
  parse-first 用例**（裸 `writeHead(200)`、显式 `text/plain`，两种都会在移除 parse-first 后失败）、
  **8 MiB 上限用例**（无 Content-Length 的 chunked 超限必须被 cancel 而不是读完整包 + 声明
  Content-Length 的提前拒绝），
  新增 `test/sdk-phase1.test.js` 锁定探测/统计/活跃的成功路径与失败不降级；`scripts/check.mjs`
  增加源码锚点（探测必须 `client.server.info()` 且 `redirect: 'manual'`、统计必须
  `client.experimental.session.stats`、拦截 deprecated `session.stats` 的引号/方括号变体、禁止裸
  `/session/active`；语义由测试断言，字符串门禁只当锚点）。
- 文档同步：README ×2（发现段按 `/list`、`/board`、`opencode_sessions` 的真实分工重写）/
  COMPATIBILITY / ARCHITECTURE ×2 / TODO §2.1+§7 / `docs/chat-ui-proposal.md` 与
  `opencode_progress` 工具描述改为「仅工具面提供 / 已在 2.1.0 裁剪」；TODO §2.1 标注
  「已执行（2026-12-01）」。
- **SDK 化（Phase 2，`feat/2.1.0-sdk-phase2`）**：把剩余「裸 HTTP / 手写 wire」收进
  `@opencode/client@2.4.2`（先做可行性 spike，结论见
  `docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`；本地协议 13 项 + 真机 e5/n100 各 15 项全过）：
  - **SSE 传输** `lib/sse.js`：自建 `GET /api/event` 帧解析（CR/LF/CRLF、帧上限、重连 supervisor）→
    `client.event.subscribe({ signal })` 的 `AsyncIterable`。SDK 只负责 wire 解码与事件 JSON 解析；
    插件保留原有对外语义：版本探测门槛、`sse.state`/`phase`/`attempts`/`connects`/`lastError*` 健康模型、
    指数退避 + 10 分钟/20 次放弃 + 手动 `retry()`/`dispose()`、40s 心跳 idle 看门狗、10s 连接看门狗、
    `subscribeIdle`、事件归一化（`normalizeEvent` 输出不变，board/observation/SSE 消费者零改动）。
    对 SDK 未提供的两处保护做等价替代：**单帧上限**（SDK 的解析器遇到 >16 MiB 帧会终止整条订阅，
    现在由公开的 `ClientOptions.fetch` 钩子在 body 层整帧丢弃；保留 `droppedFrames`/`lastDroppedAt`
    丢弃计数，并把**完整**超限帧也纳入计数（旧实现只统计未终止的超限帧），一条超大事件不再拆掉所有
    session 的流）与 **HTTP 诊断**（401 的 SDK 声明错误不带 status；403/404/非 SSE 200 用钩子记录的
    status/content-type 分类，错误码/文案保持 `unauthorized`/`not-found`/`http-NNN`/`bad-content-type`；
    连接失败的诊断码优先取 `cause` 链里的 OS/undici code 如 `UND_ERR_SOCKET`，不再退化成 SDK class 名
    `Transport`；请求头补回旧传输的 `accept: text/event-stream`）。帧守卫的两个边界条件（PR #123 review）：
    守卫**一帧一次 enqueue**（SDK 先累计 read buffer 再拆帧，多帧拼一个 chunk 会让「近上限帧 + 尾随小帧」
    触发 16 MiB read-buffer 上限而误杀整条订阅）；「完整超大帧」只丢该帧、不进入 skip 状态
    （`skipping` 只用于无终止符的续帧）。fetch 钩子同探测一样 `redirect: 'manual'`：3xx 记 `http-NNN`
    退避，不跟随到跨源 401 而误判终态 `unauthorized`。**口径**：200 但 content-type 缺失/不是
    `text/event-stream` 记 `bad-content-type` 并退避重试（旧解析器不看 content-type，只是静默无事件）；
    坏 JSON 帧从「跳过该帧」变为「重连」（JSON 解码已归 SDK）；长命流上的解析错误
    （`MalformedResponse`/`SseEventTooLarge`）保留真实 code/message 并单独累计 `parseFailures`，
    达到 `maxAttempts` 进入 `gave-up`（healthy 3s 会重置通用 `attempts`，单靠它无法收敛）；
    `types` 过滤未使用（实测是纯客户端过滤、不省带宽，board/observation 需要全集）。重连仍由插件
    supervisor 做（实测 SDK 不自动重连：服务端侧断流后迭代以 `ClientError(Transport)` 结束，
    重新 `subscribe()` 即恢复）。
  - **`/probe` 路由** `lib/routes.js`：去掉第二次手写 `/info`（`opencodeValue`）——版本串已由 Phase 1 的
    `client.server.info()` 探测结果 `detail` 带出，同一 URL 不再有两种传输。**取舍**：旧「二次 `/info`
    校验失败 → `ok:false`」这条路径随之消失（探测本身失败仍然 `ok:false`）；代价是少了一次可重复校验，
    换来同一 URL 只有一种传输。
  - **per-session permission/form 回退** `lib/sessions.js`：`opencodeValue(...)` → 生成 client 的
    `client.permission.list({ sessionID })` / `client.session.form.list({ sessionID })`；全局列表端点
    缺失时的回退语义（`unsupported` → 逐会话）不变。生成 client 强制 `application/json` 且只解
    `{data}`，旧版可能回裸数组或 `text/plain` + 合法 JSON——这两种「SDK 解不开」的结果按旧语义用
    parse-first 的 `opencodeValue` 补读一次（合规 server 仍只发一次请求），不静默报「无待办」。
  - **尚未 SDK 化的裸 HTTP**：v1 `/global/health` 诊断兜底（Phase 1 已决定保留）、per-session
    permission/form 回退里的 parse-first 补读（仅旧构建裸数组 / 非 JSON 时触发，见上一条）、
    `scripts/e2e-live.mjs` 的 `/config/providers`。
  - 测试：`test/sse.test.js` +14 条 SDK supervisor 用例（迭代抛错→重连恢复、dispose 取消待重连、
    dispose 关闭在连流、403/404 终态、非 SSE 200（HTML / 无 content-type）重试恢复且锁 `bad-content-type`、完整超大帧丢弃不置
    `skipping`、坏帧重连、3xx 不跟随、近上限帧+尾随小帧不重连、连接失败保留 cause code、
    心跳窗口内不被 idle 看门狗误杀、长命流坏帧最终 `gave-up`、SSE 请求带 `accept`）；
    `test/board.test.js` +3 条 per-session 回退（SDK 方法、裸数组、`text/plain` + 合法 JSON）；
    `test/probe-route.test.js` 改为锁定「版本来自单次 SDK 探测、无第二次 `/info`」；
    `scripts/check.mjs` 增加 Phase 2 源码门禁（必须 `client.event.subscribe`，禁止
    `transport.transport.request`/`handleEventBlock`，保留 `limitEventFrames`/`droppedFrames`/
    `accept: text/event-stream`/`parseFailures`，`/probe` 禁止 `opencodeValue`，回退必须走 SDK 方法）。
  - 文档：ARCHITECTURE ×2 的 SSE 管道/进程树、TODO §6 决策记录与 §8 已修摘要同步。

## 2.0.0 (2026-12-01) — [breaking] 删除阻塞派发链路

### Removed（breaking）

- 工具 `opencode_subagent`（阻塞派发）删除；工具数 29 → 28。迁移：
  - 一次性派发 → `opencode_delegate`（异步，支持 schema/agent/model/title）；
  - 续会话并等待本轮 → `opencode_prompt(session=…, wait=true)`；
  - 附件 → 异步路径不支持，改把文件放进远端工作区由远端读取。
- `POST /api/opencode-client/delegate` 路由删除（2.0 直接移除，不再返回 410）。
- `lib/run.js`（`createDelegate` / `classifyFailure`）删除；provider 只依赖 `session-run.js` / `delegate.js`。
- 台账只保留 provider 路径（`kind: subagent`）；同步路径的 `kind: delegate` 移除。

### Changed

- 文档（README×2 / TOOLS / ARCHITECTURE×2 / COMPATIBILITY）收敛为单一路径：异步委派为默认且唯一入口，
  阻塞路径与双路径说明移除；版本号由 release PR 升到 2.0.0（当前 dev 树仍 1.5.0）。
- **行为缺口（接受）**：超时/取消不再 `abortRemote`（该逻辑随 `createDelegate` 删除）；要中止远端请显式
  `opencode_abort`。附件同样不支持，改走远端工作区。

## 1.5.0 (2026-12-01) — [inbox/client] steer / queue 投递 + 清理批次

### Added

- **inbox 投递（#99）**：`opencode_prompt` 新增 `delivery` 参数（`steer` 在下一次模型调用前插入 /
  `queue` 等当前工作结束；服务端默认 steer），新工具 `opencode_inbox`（`action=list|steer|queue|cancel`）
  走原生 `session.inbox.{list,update,cancel}`；`lib/delegate.js` 的 prompt body 支持 `delivery`
  与 `resume`（`resume:false` 只入 inbox、不启动 agent；`resume` 暂为 helper 能力，未暴露成工具参数）。
  **需要 OpenCode ≥ 2.4**：以探测到的版本为准，2.0–2.3 上 `opencode_inbox` 打请求前返回明确的
  `requires OpenCode >= 2.4` 提示（含 server id 与版本）；探测失败（错误 URL / 代理 404 / 仍在启动）
  不会被误报成版本过低。`prompt` 的 `delivery` 字段在 <2.4 不保证生效；COMPATIBILITY 表同步。

### Removed

- **`opencode_share` / `opencode_tools` 下线**（#100 H1）：两者在 OpenCode 2 上没有端点、只会返回
  「不可用」；1.5.0 起从工具面移除（工具数 31 → 29），host 路由保留明确错误。文档/README 同步。

### Changed

- **client 资源可释放**（#100 C3）：模块级 scheduler timer / `visibilitychange` 监听 / 注入的
  `<style>` 由 `apply()` 返回的 fiber disposer 统一清理（HMR / 插件禁用后不再残留计时器）。
- **骨架去重**（#100 C4）：删除重复的 `insightBarsSkeleton` / `insightActivitySkeleton` 声明。
- **skills 扫描 abort 语义**（#100 C5）：被新筛选取代的旧扫描不再把 `loading` 置 false，
  不再出现误导性的「0 skills」空态。
- README 两版 UI 描述对齐（#100 H3）：overlay / 面板内视图 + 返回/↗；README 计数 31 → 29。
- TODO §6 记录阻塞/异步分工决策（#100 A5）。


## 1.4.2 (2026-12-01) — [tools/sessions/client] 工具契约、会话收口、看板台账

### Added

- **看板标记委派来源 + 委派台账面板**（#105 阶段 A）：看板会话卡对台账里存在的会话显示「委派」chip
  （hover 显示 kind / model / 状态 / 耗时 / parent）；新增「委派台账」区块（最新 5 行，可展开到 50；
  运行中显示「委派中」，失败行带 `errorName`/`errorCode`；与顶部 server chip 过滤联动；注明「仅本进程」）。
  同一会话续聊时，卡片 chip 取**最新一次**委派（按 `startedAt`/`id`，不因台账 newest-first 取错行）。
  数据由 client 侧用 `GET /api/opencode-client/delegations?limit=50` 与 `/board` 快照 join（12s 轮询 +
  稳定投影去重，失败显示错误 + 重试），Host 无改动。

### Fixed

- **`server=` 不再静默回落到第一台**（#97）：16 个单目标工具（messages / session_info / command /
  shell / git_status / git_diff / read_file / find / fork / summarize / init / children / abort /
  prompt / share / subagent）原先用 `servers.find(...) || defaultServer`，多机配置下 typo 会打到错误机器。
  现在统一走共享 resolver（`lib/server-select.js`，与 `opencode_delegate` 同策略）：显式未知 id 报错并
  列出已配置 server；多机时省略 `server=` 报 `server is required …`；只有单机时才默认该台。
- **聚合型工具的未知 server 也报错**：`opencode_board` / `opencode_usage` / `opencode_sessions` /
  `opencode_search` / `opencode_agents` / `opencode_mcp` / `opencode_progress` 及 catalog 类工具显式给出
  不存在的 id 时返回错误，而不是空结果。

- **无 agent 的表单请求不再静默丢弃**（#98 B2）：HTTP `/delegate` 起的 run 没有 `run.agent`，之前
  既不能问用户也不上报，form 直接消失。现在凡是问不到人的情况（无 run、无 agent、无提问 UI、
  form 无可答字段）都保留 pending 并记录到看板「需要你」；`question: reject` 仍会显式 dismiss。
- **completion 绑定当前 turn**（#98 B4）：`captureTurnBaseline` 读取失败不再退化成 `''`（那会把
  上一轮的 idle 当成新完成）；失败时在发 prompt 前报错。同一 `(server, session)` 同时只允许一个
  等待，并发 prompt 的第二个等待直接拒绝。
- **abort 标记只在确认中断后写入、且只对本轮生效**（#98 B6）：空闲 session 的 `interrupted:false`
  不再留标记；等待方只接受晚于本次等待开始的标记（abort 后立刻重试不会被旧标记假报）；未消费
  标记 15s TTL 兜底过期。
- **agent/model 切换失败直接报错**（#98 B7）：`sendSessionMessage` 不再吞掉 `prepareTurn` 失败。
- **非法 JSON body 返回 400**（#98 E1）：`readJsonBody` 抛 `status:400`，`withInvalidBody()` 在路由
  注册层统一映射 `{ok:false,error:"invalid body"}`。
- **路由取消透传**（#98 E2）：`ocCall` 接受外部 `AbortSignal` 并与超时组合；`/usage`、`/board`
  透传 `request.signal`，页面关闭后远端扫描立即停止；取消归类 `opencode.aborted`，aborted 的
  pending 读取不会被当成"端点不支持"，看板「需要你」快照不被清空。

- **v1 兜底判定收紧 + 单独预算**（#90 P3）：`/api/info` 404 后探测 `/global/health` 只在返回**显式 1.x
  version** 时判 v1（`{healthy:true}` 无 version、或返回 SPA HTML 均保持瞬态），避免未来 v2 形状被
  永久钉成 v1；兜底使用独立 2 s 超时，最坏探测不再翻倍。
- **`/sse/retry` 的 409 带机器码**（#90 P3）：`not-running` / `disposed` / `retrying`；设置页按
  `code === "retrying"` 显示「正在重连，请稍候…」，不再匹配英文文案。
- 瞬态探测负缓存 TTL 8 s → **15 s**，与看板整轮刷新（每 3 个 5 s tick）对齐，黑洞型故障每次刷新
  最多付一次探测成本。
- `test/agents.test.js` 的端口预留竞态改为固定 `127.0.0.1:1`（必然拒绝），不再抢端口。

### Changed

- **必填参数进 schema**（#97）：`task` / `session` / `command` / `path` / `query` / `confirm` 等 20 个
  参数标注 `required: true`，缺参由 dsh 在入口拒绝；工具描述里的 `server` 说明同步为"多机时必须显式"。
- 文档同步：`docs/TOOLS.zh.md` 的 server 参数约定拆成「单目标 / 聚合」两段并补充 required 说明。

### Tests

- 新增 `test/tool-contract.test.js`：30 个工具定义用真实 dsh DSL 编译（host 上可用时）、required
  标注断言、未知/缺省 server 在单机与多机下的行为（且不调用远端）、聚合工具的过滤与未知 id 拒绝。

- `test/v2-surface.test.js` 补：无 agent 表单进 pending、baseline 失败不发 prompt、同 session 并发
  等待拒绝、abort 标记按 `since` 分轮、切换失败不 prompt。
- 新增 `test/cancellation.test.js`：`collectStats` / `board.refreshAll` / `collectPending`（global 与
  per-session 回退）在 abort 后立即停止或上抛；aborted board refresh 保留「需要你」快照；directory
  归因 abort 后不重试。
- `test/http.test.js` 补 `readJsonBody` 400、`withInvalidBody` 只改写 `invalid body`（无关 400 原样抛出）。

## 1.4.1 (2026-12-01) — [delegate] 异步链路补齐，同步入口进入废弃期

### Added

- **异步委派补齐能力**：`opencode_delegate` 新增 `schema=` / `agent=` / `model=`（`provider/model#variant`）/
  `title=`。`schema` 走 activation 的 `outputSchema`（seam 在建会话前用 `assertObjectJsonSchema` 拒绝不可表示
  的 schema，不烧 token），provider 返回 `structured`，dsh 完成通知自带 `Structured result: …`，不匹配按
  `stopReason: error` 结算。远端选择以 `opencodeSelection` 字段随 activation spec 透传——dsh 的外部 provider
  链路会把 spec 的未知字段原样交给 `provider.start()`——provider 侧对字段缺失做降级守卫（旧宿主只回落
  server 默认，不报错）。
- `opencode_delegate` 的 `files=` 会返回明确错误（异步路径暂不支持附件：dsh `ContentBlock` 需要 attachment
  ref，而不是工具收到的 JSON/base64）。

### Changed

- `opencode_delegate` 工具描述更新：不再声明「不支持 agent/model/schema」，改为说明异步已支持
  schema/agent/model/title，附件仍走 legacy 工具；`schema` 参数描述写明根必须是 `type: "object"`。
- `schema=` 的预检与 seam 对齐：根不是 `type: "object"` 时在 activation 前直接失败（错误信息说明原因），
  不再等 seam 抛出 `unsupported JSON schema`；`model=` 非法（不是 `providerID/modelID[#variant]`）同样
  在预检失败，不再静默回落 server 默认。
- `/delegate` 的弃用响应头按 RFC 9745 改为 Structured Field Date（`Deprecation: @<unix 秒>`），并补
  RFC 8594 `Sunset`（2.0.0 目标日期）；显式 `title` 仍保留 routed provider 的 ` @server` 归属后缀；
  台账在未显式选模型时记录 server 默认模型。

### Fixed

- **client：`/board` 失败不再永远骨架屏**。`boardWatch` 现在保存不可变快照
  `{value, error, lastPollAt}`：轮询失败时看板显示「看板读取失败」+ **重试**；已有数据时头部显示
  「刷新失败 · 重试」并保留上一次内容。设置页的远端列表、今日用量、近 7 天归因、委派台账也会在请求失败时
  进入 error 态并提供重试，而不是一直停在「载入中…」。
- **看板去重按稳定投影比较**：`/board` 每次都会变 `at`（以及 `probe.at`），之前整包序列化等于每次都不同，
  空闲页每 5s 全量重渲染；现在只忽略这些时钟字段，真实内容变化仍触发渲染。
- `opencode_delegations` 的文本行显示台账记录的 `model`（显式选择或 server 默认），此前只写不读。
- 失败态细节：`/board` 失败时透出宿主返回的 `error`（不再只有通用文案）；看板「更新于」改显示
  **上次成功轮询时间**（稳定去重后不会停在旧时刻）；已有数据时后台刷新失败显示「刷新失败 · 重试」；
  设置页三个 loader 保留宿主错误原因（不再「读取失败：读取失败」），且单次浅拷贝 + 一次 `JSON.stringify`
  生成去重键；台账卡片与文档补上 `model`。

- **插件更新检查改走 npm registry**（issue #92）：`lib/about.js` 之前只查 GitHub
  `/releases/latest`，而 GitHub Release 靠手工补，1.2.1/1.3.0 都漏建过，导致已安装用户被告知
  "已是最新"。现在读 **npm `dist-tags.latest`**（安装通道即事实源），仍沿用 24h/1h 缓存、
  in-flight 合并与"失败保留上次已知版本"的降级；发布页链接仍指向 GitHub Release（无 GitHub 仓库时
  回落到 npm 版本页），`published_at` 不再上报（dist-tags 没有发布时间）。
- **publish workflow 自动创建 GitHub Release**：tag 触发发布并成功后，用 `github.token` 按
  CHANGELOG 对应小节建 Release（已存在则跳过），避免再次出现"npm 已发、Release 还停在旧版"。
- 客户端「更新」按钮的 tooltip 从「打开 GitHub 发布页」改为「打开发布页」（链接可能指向 npm）。

### Deprecated

- **`opencode_subagent` 与 `POST /api/opencode-client/delegate` 弃用**：目标 2.0.0 删除（#101）。在此之前
  保留附件与「同回合拿结果」能力；`/delegate` 的每个响应带 RFC 9745 `Deprecation: @<unix 秒>` + RFC 8594 `Sunset` + `Link: rel="deprecation"`。
  新代码请统一走 `opencode_delegate`（异步）或 dsh 原生 provider（workflow/`opencode_subagent_<server>`）。

### Tests

- `test/about.test.js` 改为 npm registry：`dist-tags` 解析/归一化、GitHub 与 npm 发布页链接、
  404/429/网络失败/无 latest 的降级、缓存与并发合并、`createAbout` 传递 `name`。
- `test/activation.test.js` 补 schema / `opencodeSelection` 透传、附件拒绝、非法 schema 拒绝；
  `test/provider.test.js` 补远端会话创建 body 的 agent/model/title 与台账 `model` 记录；
  新增 `test/delegate-deprecation.test.js` 覆盖 `/delegate` 的 Deprecation 头与兼容行为。

## 1.4.0 (2026-11-30) — [delegate] 委派台账与失败原因

### Added

- **委派台账**（`lib/ledger.js`）：进程内有界环形缓冲（默认 200 行），两条委派路径
  （原生 `opencode-<id>` provider 与 `opencode_subagent` 工具）各记一行——server、任务、目录、模型
  （工具路径显式 `model=` 时记为 `provider/model`，provider 路径无显式模型时为空）、开始/结束时间、耗时、
  状态（ok / failed / aborted / running）与失败原因；**建会话就失败**也留痕。
  读取入口：`GET /api/opencode-client/delegations`（`?limit=&server=&status=`，`DELETE` 清空）、
  只读工具 `opencode_delegations`、设置页「委派台账」卡片（汇总 + 最近 5 条）。
- **失败原因带身份**：`session.execution.failed` 的 `{name,message,data}` 不再被压成一句
  "remote session failed"，而是透出为错误对象的 `opencodeName` / `code` / `data`；台账行新增
  `errorName` / `errorCode`，`opencode_delegations` 输出 `[Name · code]` 前缀。

- **单次委派的花费**：SSE 只在 `session.step.ended` 上累加 `{tokens, cost}`（`step.first-token` /
  `step.streamed` 是进度节拍，**不计步**），计数器按 **session** 分桶（`lib/run-usage.js`）——同一台
  server 上的并发委派/用户自己的会话不会互相串账。台账按「会话在 attach 到 settle 之间的差值」记
  `steps` / `tokens`（input/output/reasoning/cacheRead/cacheWrite）/ `cost`；建会话就失败的 run 没有
  会话可归因，保持 `null`。`opencode_delegations` 输出 `$x` 或 `unpriced`，设置页行尾附成本。
- **父子委派关系**：台账行新增 `parent`（原生 provider 取 `request.parent.id`、工具路径取
  `exec.agent.id`——dsh `Agent` 的公共身份就是 `id`），能看出「谁派给谁」。
- **`outputSchema` 能力**：provider 现在广告 `outputSchema: true`——请求带 schema 时把约束追加到
  任务文本、用 `lib/structured.js` 本地校验，成功返回 `SubagentResult.structured`；不符合则按 seam
  语义结算为 `stopReason: 'error'` + 诊断（workflow 的 `agent(...,{schema})` 会把它当 run 失败），
  而不是把散文当结果交回去。

### Changed

- **结构化输出校验补齐**：`opencode_subagent` 的 `schema` 从「只查 required」扩展；宿主提供
  `@deepseek-ai/dsh-tools` 时直接用它的 `validateJsonSchemaValue`（覆盖 `const` / `additionalProperties` /
  `oneOf` 等 dsh 强制子集），否则回落到本地子集（`type`（含数组）/`required`/`properties`/`items`/`enum`，
  未建模关键字放行）。两条路都只在「schema 明确要求」时生效。
- abort 与 `finish=length|content-filter|error` 在台账里分别记成 `aborted` / `max-tokens` / `refusal` /
  `error`，与原生 provider 的 `stopReason` 口径一致；工具路径这些异常结束会给台账行补一条原因
  （`reply hit the token limit` / `blocked by the content filter` / 远端 `error.name`+`message`），
  避免出现「失败但没原因」。`finish=error` 不再被当成成功返回部分文本。

### Fixed

- **看板假 idle（P1）**：`collectStatus` 之前把 `/session/active` 的失败吞成 `{}`，于是 `lib/board.js`
  里「失败保留旧 running」的分支成为死代码——一次瞬时 5xx 会把所有在跑的 run 翻成 idle 并打上
  `sawFinish`，产生假的「已完成 / 未读」提醒。现在如实 reject；看板保留上一次的 running 状态，
  `/list`、`/progress` 这类扇出读各自显式降级，不会因为一台 server 失败就整体报错。
- **`/usage` 缓存键不可命中 + SWR 无界增长（P1）**：客户端用 `Date.now() - 7d` 当 `from`，毫秒级 key 让
  每次轮询都是全新条目（SWR 永不命中，Map 单调增长）。新增 `bucketUsageFrom` 按 10 分钟桶化
  （7 天窗口偏移 <0.1%），`createSwrCache` 加上限（默认 200 条，LRU 淘汰）。
- **阻塞委派超时/取消后远端仍在烧 token（P1）**：`opencode_subagent` 在超时或调用方取消时现在会
  `abortRemote` 中止远端 run，并在错误里带上 `(remote session <id>[, aborted])`；之前只返回
  `opencode: timeout`，既没中止远端也拿不回会话 id。

- **发版前评审修复**：合并时丢失的 `opencode_subagent title=` 参数与 `opencode_board`「当前状态 + 原因」
  健康行已恢复；阻塞委派把 `finish=error` 记成成功的问题已修正（台账/工具口径与 provider 一致）；
  provider 的 `error` 结束现在带 `diagnostic`；**`/probe` 只对确认可用的 v2 server 报成功**（缺密码 / v1 /
  HTML / 后续 `/info` 失败都返回 `ok:false` + 原因）；`dsh-tools` 解析失败会 `logger.warn` 列出尝试过的
  anchor；`usageBySession` 在 `session.deleted` 时清理；台账默认上限统一为 200；工具数文档、seam 版本标注、
  README 流程图计数同步到 30。
- **第二轮评审修复**：宿主校验器前加 `assertSupportedJsonSchema` 门禁——dsh 不可表示的 schema（如嵌套
  `type` 数组）不再被误判成"答案不匹配"（否则远端 token 已花完才失败）；SSE 丢帧后的 skip 状态在重连时
  复位（新流首帧不再被吞）；provider 非抛错路径把远端错误对象交给台账（`errorName`/`errorCode` 不再丢）；
  "aborted" 判定收紧到 `signal.aborted` 或 `opencode: aborted` 前缀（远端错误文本里的 aborted 不再算取消）；
  `opencode_progress` 的 liveness 失败不再同时输出"no active run"；`droppedFrames` 进 `/board` 与
  `opencode_board` 健康行（丢帧可观测）。
- **第三轮评审修复**：`ocCall` 把 `AbortSignal.timeout` 归类为 `opencode.timeout`，`run.js` 按错误码
  分类——20 s prompt 提交 / `prepareTurn` 超时同样会 `abortRemote` 并在错误里带 session id，不再回退
  成"远端继续烧 token"；台账 `errorCode` 回退读 `error.data.code`（provider 路径不再丢 `provider_auth`
  这类身份）；`droppedFrames` 健康行改成 10 分钟窗口（不再永久显示）；宿主校验器与
  `assertSupportedJsonSchema` 绑定注入（只导出 validator 的宿主不再绕过门禁）。
- **修复 `apply()` 激活期 TDZ**：第三轮的绑定注入把 `validateJsonSchema` 写在 `assertJsonSchema`
  声明之前，dsh 启动时 `apply()` 抛 `Cannot access 'assertJsonSchema' before initialization`，
  bundle 激活失败导致**全部 opencode_* 工具与路由消失**（宿主只把该 bundle 标成 failed，不阻止启动）。
  已调整声明顺序；新增 `test/activate.test.js`：用最小 fake cordis ctx 在 boot 路径上跑 `apply()`，
  该类接线错误今后会在 CI 失败而不是只在真机重启时才暴露。

### Tests

- 新增 `test/board-status.test.js`（状态读失败保留 running、成功空结果仍权威）、
  `test/delegate-abort.test.js`（取消后远端收到 interrupt 且错误带 session id）、
  `test/delegate-outcome.test.js`（finish=error / schema 不匹配按失败结算、错误文本含 "aborted" 不算取消）、
  `test/probe-route.test.js`（probe 只对可用 v2 报成功）；
  `test/swr.test.js` 补有界/淘汰、`test/usage.test.js` 补桶化与路由级缓存命中、
  `test/structured.test.js` 补 dsh 真校验器（`const`/`additionalProperties` 与不可表示 schema 的回落）、
  `test/sse.test.js` 补 16 MiB 上限丢帧保流 / CR-only / 跨重连 skip 复位、
  `test/titles.test.js` 补工具级 `title=`、`test/run-usage.test.js` 补 `deleteSessionUsage`。

## 1.3.1 (2026-11-30) — [core] 传输层修复：https 不再降级、断流/超时/体积、SSE 分帧

### Fixed

- **`https://` 远端不再被静默降级为明文 HTTP**（安全问题）：`lib/http.js` / `lib/sse.js` 之前固定用 `node:http`
  且缺省端口写死 80，于是 `https://host` 会把 Basic 密码以**明文**发往 :80，`https://host:4096` 则明文打 TLS 端口
  直接失败。现在按 URL scheme 选 `node:https` / `node:http`（缺省端口 443 / 80），其它 scheme 明确报
  `opencode.invalid_url`（"only http:// and https:// are supported"），不再有静默降级。
- **响应中途断流不再挂死请求**：`requestRaw` 只监听 `data` / `end`，headers 之后 socket 被 reset 时 promise
  永不 settle（调用方路由挂起、缓冲泄漏、无诊断）。现在 response 的 `error` / `aborted` 与 request 的错误一起
  走"只 settle 一次"的收口，统一以 `opencode.network` 拒绝。
- **raw 通道补绝对超时与响应体积上限**：socket `timeout` 只能发现"没有数据"，慢速滴流可以无限续命。现在每次 raw
  请求有 120 s 绝对 deadline（`absoluteTimeoutMs` 可覆盖）与 8 MiB 体积上限（`maxBodyBytes` 可覆盖），
  超限分别报 `opencode.timeout` / `opencode.response_too_large`，不再无限缓冲。
- **SSE 分帧容忍 CRLF / CR**：原来只 `indexOf('\n\n')`，CRLF 流会"连着但一个事件都收不到"（静默失效）。
  现在按 SSE 规范识别 CRLF / CR / LF 组成的空行（含跨 chunk 被打断的终止符），并把帧内行尾归一化。
- **SSE 解析缓冲上限 16 MiB（对齐 OpenCode 客户端）**：永不发空行的流会让 `sse.buffer` 一直增长（而心跳还在
  重置看门狗，看起来始终健康）。上限取 OpenCode 客户端自己的 `maxSseEventBytes`（16 MiB）——`session.text.ended`
  与 `session.tool.success` 带完整文本/工具输出，单个合法事件就可能上兆。**超限只丢弃该帧并跳到下一个帧边界**，
  不再销毁流、也不计入重连预算，其它会话的事件照常接收。

### Tests

- 新增 `test/transport.test.js`（6 项）：scheme → transport/缺省端口、非 http(s) 拒绝、headers 之后断流、
  响应体积上限、慢滴流的绝对超时、正常路径回归。
- `test/sse.test.js` 追加 3 项：CRLF 分帧、CR-only 分帧、超限丢帧后流继续（后续事件仍能收到）。

### Docs

- `TODO.md` 新增「§8 修复清单（2026-11-30 master review）」：本轮修掉的归入 CHANGELOG，其余按严重度带验收标准留档。
- `README.md` / `COMPATIBILITY.md`：明确 `url` 支持 `http://` 与 `https://`（按 scheme 走 TLS）。

## 1.3.0 (2026-11-30) — [delegate] 远端异步派遣：`opencode_delegate`

### Added

- **`opencode_delegate`：把远端 OpenCode 会话作为 dsh 原生子代理异步发起**。新增 `lib/activation.js`，
  工具直接调用 dsh 的 `ctx.subagents.startActivation({ provider: 'opencode-<server>', label, prompt,
  parent, signal, delivery: 'parent' })`：activation 发布后**立即返回**，子代理树、catalog、完成通知与
  空闲父级唤醒全部由 dsh 运行时负责；同一条消息里的多个调用并发执行（`isConcurrencySafe`）。
  - `server=` 每次显式选机：一个工具服务任意多台远端，**不做自动路由**，也不需要每台一行
    `@deepseek-ai/dsh-tool-subagent` 工具行；返回的 `childId` 就是远端会话 id，完成通知里带子代理名
    与最终答案，之后可用 `opencode_prompt(session=)` 继续该远端会话。
  - 外部 provider 是一次性的：不支持 `send_message`/冷恢复；`agent`/`model`/`schema`/附件继续用阻塞版
    `opencode_subagent`（seam 的 `agentOptions` 是 dsh 的 LLM 路由，不能当作远端 agent/model 选择器）。
  - 能力协商沿用 provider 声明（`agentOptions`/`agentPreset`/`outputSchema`/`depthLimit` 均为 false），
    超出声明能力的请求由运行时以 `UNSUPPORTED_CAPABILITY` 拒绝；宿主缺少 `ctx.subagents` 时工具返回
    明确报错而不是假装开始。
- **远端会话深链**：`opencode_delegate` 的立即返回与（默认开启的）完成通知里带 OpenCode Web UI 深链
  `/server/<base64url(base)>/session/<id>`，并提供 `sessionLink: false` 关闭通知里那行 provenance。
  背景：dsh 子智能体列表把 `mode: 'external'` 的行渲染为**不可点击**（外部子任务没有本地 dsh 会话，
  上游 `dsh-client-ui-subagent` 里 `if (external) return` + `aria-disabled`），所以链接与插件看板卡片
  才是打开远端会话的入口。新增 `lib/links.js`（`webSessionUrl`/`sessionLinkLine`）；顺带修正
  `POST /api/opencode-client/session` 返回的 `sessionUrl`——它原来是 v1 形状 `/session/<id>`，在
  OpenCode 2 Web UI 会报 "Unrecognised route!"。

### Fixed

- **委派会话标题重复**：label（60 字）与任务摘要（56 字）都带 `…`，截断位置不同时原来的双向
  `indexOf` 永不命中，同一任务在标题里出现两遍；改为比较去掉省略号后的核再判断包含关系。
- 完成通知/工具返回的 provenance 行里，server id 与 session id 只放行 `[A-Za-z0-9_.-]`，其余
  percent-encode：远端返回带 `]`/换行的 id 不会破坏 Markdown 或拆行；`opencode_delegate` 返回文本里的
  `(remote session …)` 与 `session="…"` 提示同样只在 id 安全时插值（其余仅保留深链的编码形式）。
- `opencode_delegate` 拒绝 seam 保留名 `lead`（运行时本就会拒，这里提前给明确错误）；调用时实时解析
  `ctx.subagents`，不再缓存注入引用（HMR/重载后不会用旧服务）。
- `POST /api/opencode-client/session` 的 `sessionUrl` 增加路由级回归测试，锁定 v2 形状
  `/server/<base64url>/session/<id>`（v1 形状会 "Unrecognised route!"）。
- `docs/subagent-seam.md` 更正：工具返回的是文本（含子代理名/session id/深链），不是
  `{ childId, name }` 对象。

### Docs

- README 两版、`docs/TOOLS.zh.md`（工具计数 28→29）、两份 ARCHITECTURE、`docs/subagent-seam.md`、
  `TODO.md` 决策记录同步；`COMPATIBILITY.md` 当前版本更新到 1.3.0。

## 1.2.1 (2026-11-30) — [core] 重连告警与委派会话标题

两处使用反馈的修复：行为可见但不改接口。SSE 健康从「终身计数」改为「当前状态 + 原因」，
委派会话的标题从常量改为任务摘要。

### Fixed

- **重连告警不再永远挂在看板上**（反馈：「重连告警无法消除」）：`connects` 是终身计数、
  `attempts` 只在成功打开时归零，于是任何一次抖动（笔记本睡眠、网络切换、opencode 重启、
  代理断流）都会让看板 server 卡的琥珀色「重连 N 次」、设置页的「重连过 N 次」以及
  `opencode_board` 的 `health:` 行留到插件进程重启；更糟的是服务端 200 后立即断开时，每次
  重连都被当成成功，计数每 1.5 s 涨一次且 `attempts` 永远是 0。现在：
  - 健康用 `state`（`connecting|open|reconnecting|failed`）+ `lastError` 表达；看板与设置页只在
    「正在重连」「已停止重连」「最近 10 分钟刚恢复」时提示，流稳定后提示自动消失；
  - 200 后存活不足 3 s 视为失败（走退避、计入失败连击），不再算一次「成功重连」；
  - 连续失败 20 次（默认指数退避累计约 8 分钟）或达到 `giveUpMs`（默认 10 分钟）后进入 `failed`
    终态并给出原因；401/403/404 立即终态，不再空转。设置页提供「重连」按钮
    （`POST /api/opencode-client/sse/retry`，会重新探测版本）；
  - **探测瞬断不再被缓存成 v1**：网络不可达/超时/网关错误属于瞬态，不写入 `versionProbe`，
    按退避重试并保留真实错误；只有 v1、凭据被拒、HTML/non-JSON 这类确定性答案才终态。
    文案也按原因区分（密码、web UI 端口、v1 升级）；
  - **连接超时与心跳看门狗**：10s 内不返回响应头视为连接超时；连上后 40s 无任何数据
    （OpenCode 每 ~15s 发 `: heartbeat`）判定半开并重连，不再把没有数据的流当健康；
  - **重连去重**：generation 覆盖探测/握手/数据回调；探测在途时手动重连直接拒绝（路由 409），
    双击不会留下两条事件流；未知 server id 返回 400 而不是静默重连默认远端，disposed 返回 409；
  - **按 server 隔离探测失败**：`collectAgents` 把 `ensureApiVersion` 的 rejection 并入 per-server
    `errors`，一台不可达不再让整个 agents 列表失败；`/agents`、`/seen` 路由补 rejection 分支
    （后者返回 502 而不是把异常抛给宿主）。
  - **探测瞬态失败 8 s 负缓存**：既不污染版本判定，也不让看板/工具在超时故障下每次都重等满探测
    超时；`/api/info` 404 时用 v1 的 `/global/health` 兜底识别真实 v1（报「需升级」），403 视为
    凭据问题终态。
  - **SSE 解析缓冲跨连接清空**：断流残留的半帧不会再和下一条流的第一条事件拼在一起丢事件。
  - 设置页对 409 `already reconnecting` 显示「正在重连，请稍候…」，不再说「重连失败」。
  - 正常断开时不再显示编造的「重连中·第 1 次」；显式 `title=` 与派生标题共用归一化/限长，
    原生 provider 截断标题时保留 ` @server-id` 后缀；只有标记的行（`#`、`1)`）不再被当成任务标题。
  - `opencode_board` 的 `health:` 行同步为当前状态 + 原因，不再每次向模型复述历史重连次数。
- **委派会话标题可区分**（反馈：「派遣的 subagent 会话名称固定」）：`opencode_subagent` 新建会话的
  标题从固定 `dsh delegate` 改为 `dsh delegate: <任务首行摘要>`（去 Markdown 噪音、折叠空白、
  48 字符上限）；新增可选 `title=` 显式覆盖（HTTP `POST /delegate` 同样支持）；原生 provider 的
  `dsh subagent: <label>` 在 label 未包含任务时追加摘要。并行派遣的一批会话现在能在会话列表、
  看板卡片、完成 toast 与 `opencode_sessions` 搜索里区分开。

### Docs

- README 两版、`docs/TOOLS.zh.md`、`docs/ARCHITECTURE.zh.md`、`docs/subagent-seam.md` 同步上述语义；
  `TODO.md` §6 记录两条决策（健康看当前状态、标题从任务派生）。

## 1.2.0 (2026-11-28) — [packaging] npm 成为主安装通道

这一版没有改插件行为，改的是「怎么装、怎么发、仓库里写了什么」。走 minor 而不是 patch 的理由：
安装通道从 git 换成 npm，对使用者是可见的能力变化——`dsh plugin --profile web add dsh-opencode-client`
就能装，插件页的版本/更新区（只在 registry 安装时渲染）开始对普通用户生效。

### Changed

- **安装与更新统一走 npm**：包发布在 npm（`1.1.3` 起）、由 `v*` tag 触发 trusted publishing（OIDC）
  发布、tarball 带 provenance；git / 本地 checkout 仍作为开发通道保留。README 两版与
  `docs/INSTALL.zh.md` 的安装命令改为 npm 优先，`CONTRIBUTING.md` / `COMPATIBILITY.md` 里
  「git-only、`private`、永不发布 npm」的旧说法一并改正。

### Security

- **清掉仓库里的环境私有信息**：文档、脚本、测试里的内网地址、机器名与本机绝对路径统一替换成
  `server-a` / `server-b` / `/home/user`；`scripts/install-into-profile.sh`
  不再内置某台机器的默认地址（URL 参数改为必填）。`.gitignore` 补上 `.npmrc` / `*.pem` / `*.key` /
  `credentials*.yaml` / `*.tgz`。封面图里写死的 `v1.0.0` 去掉，避免版本号过期。
  说明：本次只清理当前树，**历史提交没有重写**（旧地址仍留在 git 历史里）。

### Docs

- **改正过期的发布说明**：`CONTRIBUTING.md` 与 `COMPATIBILITY.md` 还写着「git-only、`private`、永不发布 npm」，
  与实际（npm 主通道 + `v*` tag 触发 OIDC 发布）相反；`docs/INSTALL.zh.md` 头部停在 `v0.6.0` /
  `feat/opencode-v2-support` 分支，clone 示例与排障里的版本门槛同样过期。
- **`SECURITY.md` 支持版本**更新到 `1.2.x`；README 两版补 npm / publish 徽章，并在「更新」段落
  点明 npm 安装等同 registry 安装（走 DSH 原生更新流程）。
- **`package.json` 的 `description` 改为中英双语**：npm 包页与市场卡片在目录条目缺失时都读这个字段。
- **市场条目描述按上游规则重写**（`market/yhuan416__dsh-opencode-client.yml`）：单行、句号结尾、只说功能，
  补上「远端会话读取 / 委派」；含 `: ` 的英文描述加引号（否则 YAML 会把它当成嵌套键）。
  `market/README.md` 记录条目必须满足的形式规则，以及 npm 探测的最新状态。
- `check.yml` 注明检查用 Node 22、发布用 Node 24 的原因（最低支持版本 vs trusted publishing 需要 npm ≥ 11.5.1）。

## 1.1.4 (2026-11-28) — [ci] 发布改走 OIDC（Provenance）

### Changed

- **发布不再依赖长期 token**：包上配好 trusted publisher（GitHub Actions / `yhuan416/dsh-opencode-client` /
  `publish.yml`）之后，`v*` tag 触发的发布由 npm 用 OIDC 短令牌完成；工作流里的 `NODE_AUTH_TOKEN`
  只作为「包还没有 trusted publisher」时的兜底。从这一版起 npm 包页面带 **Provenance** 徽标，
  tarball 与 tag 的对应关系可由签名验证，仓库里不再需要长期写权限的 npm token。
- 这一版同时是整条 OIDC 链路的首次真机验证：推 tag → 门禁 → `npm publish --provenance` → 注册表；
  插件行为与 `1.1.3` 完全一致。

## 1.1.3 (2026-11-28) — [packaging] npm 发布成为主安装通道

### Changed

- **发布渠道从「git-only」改为 npm 优先**：1.0.0 定稿时写的是「git-only + annotated tag，不发布 npm」
  （`private: true`）。代价是每次安装都要 clone 仓库——大陆网络得走 gh-proxy，慢且容易失败；DSH 插件页
  的版本/更新区只在 `package.update === 'registry'` 时渲染，git / file: 安装永远看不到；市场目录里的
  `npm` / `version` / `downloads` 也一直是 `null`，卡片只能给 `github:` 安装命令。现在去掉 `private`，
  补 `publishConfig.access: public` 与 `keywords`，并把 `npm run check` 挂到 `prepublishOnly` ——
  即使有人手工 `npm publish`，四道门禁也会先跑。git / 本地 checkout 保留为开发与兜底通道。
- **新增 `.github/workflows/publish.yml`**：推 `v*` tag 时全量 checkout（门禁会用
  `git describe --exact-match --tags HEAD` 校验 tag 与版本一致）→ `npm ci` → `npm run check` →
  `npm pack --dry-run` → `npm publish --provenance --access public`；`workflow_dispatch` 默认只跑
  dry-run，要真发布得显式勾选。
- **清单门禁改口**：`scripts/check-manifest.mjs` 里那条「a plugin installed from git must not be
  npm-publishable」换成发布形态断言 —— 非 `private`、`publishConfig.access` 为 `public`、
  `prepublishOnly` 必须跑 `check`。

### Docs

- README 两版、`docs/INSTALL.zh.md`、`COMPATIBILITY.md` 的安装命令改为 npm 优先（本地 checkout /
  显式 git spec 作为第二通道），`TODO.md` 里「不发布 npm」的决策记录同步更正。

## 1.1.2 (2026-11-28) — [observe] 卡片系统统一、远端可编辑、权限诊断

### Added

- **权限请求可观测（[#57](https://github.com/yhuan416/dsh-opencode-client/issues/57)）**：权限桥接以前会自己答复
  大部分请求（宿主审批卡 / 配置的 mode / 无主会话挂起），从外部完全看不出「远端没问」还是「问了被静默批准」。
  新增 `lib/permissions.js`：按 server 记录请求次数与答复方式（用户批准 / 自动放行 / 拒绝 / 挂起，附最近
  20 条 action + resources），`/board` 的 server 对象新增 `permissions` 字段，看板远端卡在健康行显示
  「权限 N · 自动 M」（有自动放行时用告警色）；`ask` 模式下无审批卡可用而自动放行时会打 warn 日志。
- **已有远端可以在界面上修改**：设置区每行新增「编辑」——可改显示名（label）、地址（url）与新密码，
  留空的字段保持不变（尤其是密码：它从不回传到客户端，`POST /servers` 是整条替换，直接用它改名会把
  密码丢掉）。新增 `POST /api/opencode-client/servers/update`（按 id 合并 patch，url 强制 http(s)），
  客户端编辑卡片与「保存修改 / 取消」；保存后沿用原有重启 + 重新加载流程。

### Fixed

- **委派 prompt 失败时不再报 `promptFailureMessage is not defined`**（[#56](https://github.com/yhuan416/dsh-opencode-client/issues/56)）：
  `lib/run.js` 调用了 `delegate.js` 的 `promptFailureMessage` 却没导入，任何 prompt 阶段的失败
  （例如远端不存在的 `directory` 触发 `LocationNotFoundError`）都会被这个 `ReferenceError` 顶掉，
  看不到真实原因。现在正常抛出可诊断文案（提示 pathMap / 目录问题），并加静态断言防止再漏导入。

- **插件设置区整块消失（远端增删改查没了）**：卡片系统把「今日用量 / 近 7 天归因」包进 `asyncSlot`
  时用了即时求值的 `children`，`/usage` 还没回来时字符串拼接就解引用 `null` 的字段，渲染抛错 →
  宿主把整个设置 section 卸载，底部的「添加远端」与远端列表一起消失。`asyncSlot` 现在支持惰性
  `render()`，两个数据块改为惰性构造；并新增 `test/client-render.test.js`：用 stub React 渲染插件
  注册的 5 个界面（含数据仍在加载的状态），设置区必须仍有「添加远端 / 测试连接 / 保存」，看板必须
  有首帧骨架 —— 这类"渲染抛错导致区块消失"的回归以后会被测试拦住。

### Changed

- **一套卡片 token 覆盖所有面板**：会话卡、远端条、KPI 卡、洞察面板、30 天热力图、设置页的远端列表 /
  用量归因块 / 关于块，统一走 `cardSurface()`——圆角 12、1px `border-l1`、`bg-layer-1` 背景、
  12px 内边距、标题 13/600、元信息 12 次级色。此前是 10/12 圆角、9/10/12 内边距、透明与 layer-1
  背景混用，同一屏里能看出三种卡片气质。
- **可点卡片有统一的 hover / focus 反馈**：新增 `.dsh-oc-card` 样式（一次注入，观测台与设置页共用），
  背景在 `bg-layer-1 → bg-layer-2` 之间过渡，键盘聚焦显示 `focus-visible` 描边；未读 / 等待中卡片
  的 Tint 改为叠在 `bg-layer-1` 上而不是透明底。
- **会话卡固定高度 100 → 104px**（内边距统一到 12px 后按行高重算），网格等距、滚动不跳动；
  骨架卡同步为 104px，首帧与真实卡片同高。
- **设置页信息块收进卡片**：远端列表变成一个带分隔线的卡片，今日用量 / 近 7 天归因合到同一张信息卡，
  关于块也放进卡片（去掉它自己的顶部分隔线），页面标题与元信息字号对齐卡片系统。

### Verification

- `npm run check`：**179 项测试** + manifest gate（语法、manifest、单元、路由、客户端渲染冒烟）全绿。
- 客户端：新增 `test/client-render.test.js` —— 用 stub React/DOM 在 vm 里加载真实 client bundle，渲染插件
  注册的 5 个界面（数据仍在加载的初始状态），设置区必须含「添加远端 / 测试连接 / 保存」、看板必须是首帧骨架。
- 服务端：`POST /servers/update` 覆盖改名 + url 规范化、只改密码、空 patch 拒绝、`ftp://` 拒绝；
  `lib/permissions.js` 计数器/环形明细与 `/board.permissions` 字段均有单测。
- 运行时（本机 dsh-web，两台 OpenCode 2.4.2）：暖后 `/board` 2–4ms；卡片系统、设置区 CRUD、远端编辑、
  权限 chip 均在线上 bundle 校验通过（`cardSurface` / `startEdit` / `servers/update` / `lib/permissions.js`）。

## 1.1.1 (2026-11-28) — [observe] 观测台渐进填充、统一轮询、占位与滚动优化

> 主题：看板不再"整页等数据再挂载"，轮询收敛到一个调度器，所有异步块首帧占好尺寸；
> 服务端加 SWR + 启动预热，冷加载不再吃历史扫描。

### Changed

- **洞察区不再整块等待 `/insights`**：以前 `insights === null` 时整块洞察区不渲染、也没有骨架，
  数据回来才一次性挂载，skills（~3.5s）随后填充造成布局二次跳动。现在布局与骨架从首帧就渲染，
  卡片 / 柱状 / 30 天热力 / 技能各自独立填充（固定高度，CLS≈0），并带局部「载入中…」。
- **活跃度骨架按真实日历尺寸预留**：热力图骨架原先是一个灰色占位块，比真实 7 行日历矮，
  `/insights/activity` 到达时会把整个 top 行撑开；现在骨架直接画同样的 7×N 单元格网格
  （18px 格 + 3px 间距 + 月份表头 + 图例），数据替换时高度不变。下方 4 个列表面板也用
  8 行占位对齐 `insightRows` 的 186px 上限。
- **所有轮询收敛到一个调度器**：新增客户端 keyed 调度器（1s tick、优先级、并发上限 3、重任务串行、
  同 key in-flight 合并）；board 页、toast watcher、设置页的 `/board` 轮询合并为同一个 board store
  （5s 可见 / 15s 后台），insights / activity / skills / usage / upgrade 改为 keyed task；
  `visibilitychange` 只保留一个监听，回到页面时按到期 + 120ms 抖动补刷，不再 7 个请求一起打。
- **首屏请求分层**：board 与 insights/activity 立即发；usage / upgrade 延迟到首帧后（idle），
  skills 等 insights 到达后再以 heavy 任务启动；筛选变化通过 `AbortController` 取消在途请求。
- **看板中段 tick 不再全量采集**：`/board` 每 3 个 tick（15s）才 `refresh=1` 让远端重新采集，
  其余两跳 `refresh=0` 直接读宿主已有的 observation 快照（内存读）；配置变更 / 手动刷新仍强制全量。
- **快照去重，内容没变就不重渲染**：board store 按 payload 序列化结果判重，内容相同的轮询不再
  notify —— 空转的 5s tick 不再重渲染整页（"页面一直在动"的忙感来源之一）。
- **会话卡固定 100px 高度**：卡片内容本来就是单行/两行截断，高度实际恒定；固定后网格等距，
  滚动不会因为卡片高度自适应而抖动。曾用 `content-visibility` 跳过离屏卡的布局绘制，
  实测在滚动帧里反而逐帧触发布局，已改回普通渲染（见下条）。
- **滚动合成优化**：看板页滚动容器加 `will-change: scroll-position`、`overscroll-behavior: contain`、
  `contain: paint`，把滚动绘制限制在面板内、不扩散到宿主布局。

### Added

- **空闲会话折叠上限 12 张**：原来按「目录分组 × 每组 6 张」渲染，最多能出 50–70 张卡；现在折叠态
  全局最多 12 张，标题旁显示「展开更多（还有 N 个）」，点开后仍是完整列表。
- **离屏区块延迟建 DOM**：洞察区底部 4 个列表面板、空闲会话列表由 `LazyRender`
  （`IntersectionObserver`，提前 400px 预热）在接近视口时才真正创建；占位高度按真实面板高度预留
  （面板 235px、空闲每组 280px），挂载时不顶动上方内容。
- **头部「更新于 hh:mm · 刷新中…」**：独立的 1s 小组件按最近一次成功轮询的年龄推导刷新状态，
  只重渲染这一小段文字，不引入第二个 store。
- **可选的性能埋点**：`localStorage.setItem("dsh-oc-perf", "1")` + 刷新后记录
  `board-skeleton / board-ready / board-idle / insights-core / activity / skills` 时间点，
  用 `PerformanceObserver("longtask")` 收 >50ms 主线程阻塞、并在滚动期间采样 >20ms 帧间隔；
  控制台 `__dshOcPerf.dump()` 出表。默认关闭，正常访问零开销。
- **服务端 SWR + 启动预热 + single-flight**：`/insights`（60s）、`/insights/activity`（60s）、
  `/insights/skills`（600s）、`/usage`（60s）改为 stale-while-revalidate——过期后立即返回上一份
  数据（`stale: true` + `at`），后台只刷新一次；插件启动 8s 后在空闲窗口串行预热
  board / 7 天 insights / 30 天 activity，首个页面不再吃冷扫描。`collectStats` 增加 per-server
  in-flight 合并，insights / usage / 预热不会重复扫同一窗口。
- **历史天的活跃度永久缓存**：30 天热力按「server + 日期」缓存每日聚合，过去的日子在进程内不再
  重扫（只有今天 60s 短 TTL），per-day 并发从 4 提到 8。

### Fixed

- **占位符审计：所有异步块首帧即占好最终尺寸**：看板首帧不再只渲染一行「正在采集会话状态…」，
  而是按上次快照的结构（`localStorage` 只存分组/卡片数，不存数据）直接画出头部、洞察骨架、
  远端条与各分组占位；设置页的远端列表 / 今日用量 / 近 7 天归因、头部插件版本 chip 同样先占位
  （统一走 `asyncSlot`：loading / empty / error 三种状态等高），数据到达后不再撑开所在行或卡片。
- **远端卡片用量 / 健康 / top 模型拆成固定行高**：用量 chip（`25.1M in / 2.4M out · cache 2.20B`
  + 费用）在常规卡片宽度下会换行，和「重连 / API v1」提示、`top: 模型 $xx` 挤在同一个
  `flex-wrap` 行里，`/usage` 到达后整卡多一行。现在用量行预留两行（34px）、健康提示与 top 模型
  各占一行 16px，卡片首帧与数据到达后同高。
- **冷加载同时发 7+ 个请求、toast 与看板各自轮询 `/board`** 造成的首屏卡顿与刷新节奏不一致。

### Verification

- `npm run check`：173 项测试 + manifest gate（语法、manifest、单元、路由断言）全绿。
- 服务端（本机 dsh-web，两台 OpenCode 2.4.2，暖后）：`/board` 2–8ms、`/insights?days=7` 2–4ms、
  `/insights/activity?days=30` 2ms、`/usage` 2ms（冷 `/insights` 原 ~9s，预热后首个页面 ~0.6s）。
- 客户端埋点（`dsh-oc-perf=1`）：看板首帧从一行式 gate 变为骨架；挂载长任务 **95ms → 55ms**；
  看板空转 23s 内 **0 条 >50ms 长任务**；滚动期间原本 321ms 的尖峰消失。剩余 20–60ms 帧间隔经
  trace 归因为 GPU/合成侧（渲染主线程 15s 内 JS 仅 231ms），插件侧不再继续优化。

## 1.1.0 (2026-11-27) — [observe] 插件自身的版本 / 仓库 / 更新检查 + 看板与洞察修复

### Added

- **看板页与插件设置页显示插件自己的版本 / 仓库 / 更新状态**：DSH 内置的「版本」区只在 registry
  安装（`pkg.update === 'registry'`）时渲染，本插件是路径安装，详情页永远不会出现版本检查。
  现在宿主新增 `GET /api/opencode-client/about`：版本与仓库链接从本包 `package.json` 读，
  最新版本查 GitHub Releases（`/releases/latest`，没有 release 时回退 tags），成功缓存 24 小时、
  失败 1 小时；离线 / 限流只把检查区降级成「无法检查更新」，版本与仓库链接照常显示。
- 看板页头部新增 `vX.Y.Z` chip（点击打开 GitHub 仓库）；有新版本时变成「可更新 vY」并带提示点。
- 插件设置区底部新增「关于」块：版本、仓库、`已是最新版本` / `可更新到 vY` / `无法检查更新`、
  上次检查时间与「重新检查」。有新版本时提供「更新」——registry 安装交给 DSH 原生更新流程，
  路径安装打开 GitHub 发布页并显示本机 `git pull --ff-only` 命令。
- `plugins.detail.badge`：插件详情页标题旁显示「可更新 vY」标签（仅本插件页面）。

### Changed

- **无主会话的提问默认改为「挂起等待」**：没有 dsh run 的会话（例如你在 OpenCode TUI / Web 里
  自己开的）提问，以前默认被 dismiss（`question: reject`），远端 agent 收到的是 "The user
  dismissed this question"，看板「需要你」/ 通知 / 侧栏 badge 永远看不到它——这与通知功能的
  目的相反。现在默认 `question: ignore`：请求保持挂起，进入看板「需要你」并触发通知，你到
  会话里回答后由 SSE `form.replied` / pending 快照自动清卡；无人值守部署仍可显式配
  `question: reject` 恢复自动 dismiss。委派运行（有 owning run）转发 dsh 提问/审批卡的路径不变，
  权限审批默认 `ask` 也不变。

### Fixed

- **洞察三列溢出面板：右列被裁 + 整页横向滚动条**：`.dsh-oc-top` 三条轨道写死
  `minmax(360px/420px/300px)`，合计 1100px。插件页挂在宿主的 main slot 里，宽度由侧栏
  决定（窗口约 1400px 时面板只有 ~1000px），而旧断点 `@media(max-width:1100px)` 看的是
  视口，永远不触发 → 活跃度列被裁掉 133/300，日历只剩 3 个半周列，页面底部多出一条
  横向滚动条。现在改为容器查询（`.dsh-oc-insight{container-type:inline-size}`）+
  `minmax(0,fr)` 轨道：≥840px 三列、720–839 两列（活跃度跨满行）、<720 单列；卡片组
  1249px 以下切成 2×3，四宫格 1099px 以下 2×2，不再出现「3+1」孤儿（项目分布单独一行、
  右边两大块空）。
- **月份表头「10月11月」叠字**：表头按「月跨度 × 18px」算宽度，但 18px 装不下「10月」
  （≈24px），`overflow:visible` 直接压到下一个月。改成按周列逐格渲染，只有跨度 ≥2 周的
  月份才出标签（单周残月不再标），`paddingLeft` 18 → 19 与周列对齐；页脚补上日历自己的
  区间（`10/29 – 11/27`），因为卡片可能是 7 天而日历固定 30 天。
- **列表 184px 把第 9 行切成两半**：行高 18 + 间距 6，改取 8 行的整数倍 186px。
- **指标卡底部死白**：`grid-auto-rows:1fr` 把卡片拉到与图表同高后内容顶对齐，下面空
  ~30px；改成垂直居中。
- **模型名三行一模一样的省略号**：区分位在尾部（`#high` / `#max`），末尾省略正好吃掉；
  改成保留尾部 20 字符并挂 `title`。MCP / 技能的空态也改成垂直居中，不再顶着卡片上沿。
- **活跃度配色不跟主题**：热力格与柱状图原来是硬编码的四个深蓝 + `#4dabf7`，浅色主题下
  与周围 token 不一致；改为 `--dsw-alias-state-business-primary` + `color-mix` 分档。

- **删除会话后看板残留行**：远端会话被删除（或在插件未连着 SSE 时被删）后，行仍留在看板
  「空闲」里、`idleCount` 不降，直到插件重载。根因两条：SSE `session.deleted` 先 forget、下一轮
  刷新又用 10s 的旧快照把行 observe 回来；以及插件没连着 SSE 时根本收不到删除事件。
  现在：`session.deleted` 会让该 server 的会话快照失效（含 epoch，防止在途旧请求把快照写回）；
  `collectServer` 对同一 server 做 single-flight，避免并发刷新里「慢的旧列表后到」覆盖新状态；
  每次权威列表快照都会 `retain` 一次，把列表里已不存在的行清掉——只要还有 pending/running/后台任务证据
  的行就保留，列表请求开始后由 SSE 证明还活着的新会话受保护；会话数超过单页上限（500）时，
  只有「缺失且 `updatedAt` 晚于本页最旧一条」才允许裁剪（这种行若存在必然在本页，缺失即已删除），
  更旧的行可能只是翻到第 2 页，保留。一次可疑的空列表（此前有行、突然返回空）也不会立刻清空看板。
- **「等待回答」卡只显示 `form: Questions`**：v2 form 的问题正文在 `fields[].description`，
  以前只取 `title`（dock 头，固定是 "Questions"），卡片上看不出在问什么。根因是同一段文案在
  三个地方各写了一份（observation / interactions / pending 快照），后写的覆盖先写的；现在抽成
  `lib/pending-text.js` 单一实现，三处都调它，并过滤隐藏字段、优先真正的 question 文本。
  权限卡的文案也接了同一个 helper（不再是 interactions 独有的 `OpenCode bash (…)` 前缀）。
- **看板卡片行尾的 OpenCode `finish` 原始英文**：以前除 `stop` 外会原样拼上 `error` /
  `tool-calls` / `length` / `aborted`（用户在「未查看」卡上看到「… · error」不知所以）。现在收敛为
  中文 `出错` / `中断` / `超出长度` / `被拦截`，`stop` 与 `tool-calls` 不显示；真正的失败 outcome
  仍显示「失败」，且与 `出错` 不重复。
- **「读取中」吞掉失败**：`/about` 404/500/断网时卡片永远停在「正在读取版本信息…」；现在
  加载中 / 已加载 / 失败三态分开，失败显示「无法读取版本信息」，「重新检查」失败也在块内回写一行提示。
- **同一数据两套状态**：看板 chip、设置区块、详情页「可更新」标签各自 fetch，详情页冷加载打两次
  `/about`，点「重新检查」只刷新当前块；改为客户端单 store（一次加载、共享刷新）。
- **冷启动重复消耗 GitHub 匿名配额**：宿主没有 in-flight 合并，并发的两次 `/about` 会打两次 GitHub；
  现在并发请求共享同一个 Promise，`refresh=1` 跳过缓存但仍并入在途请求（实测并发 1 次请求）。
- **断网丢掉「可更新」提示**：失败现在保留上次成功检查的 `version`/`url` 并标 `stale`，
  页面显示「无法检查更新 · 上次已知 vX」而不是把提示区清空。
- **浅色主题 warn 文字对比度 ~2:1**：chip 与「可更新到 vY」改用 `color-mix` 加深（与看板「需要你」
  同一处理），色点继续用填充色。
- **更新入口与文案**：registry 安装在设置区不再放一个点了没反应的「更新」按钮（DSH 自己的「版本」区
  就在页面上方），路径安装显示可选中复制的 `git -C … pull --ff-only`，chip/按钮 title 与实际行为一致。
- **错误文案与边角**：限流（403/429）、网络错误、不可解析响应都转成中文原因；仓库 URL 用 `URL` 归一化
  （`.git`、`#fragment`、尾斜杠）；build metadata（`+sha`）在版本比较前剥掉，避免漏更新；
  「上次检查于」跨天时显示日期。
- **顺手修掉既有 bug**：设置页（`OpenCodePanel`）里 `setLatestOpenCode` 未定义，
  `/api/opencode-client/upgrade` 请求每轮抛 ReferenceError 并被 `.catch` 吞掉——是死代码，已删除。

### Notes

- **共享 OpenCode server 是共享状态**：同一 server 上的其它 dsh/OpenCode 客户端也能抢答
  form/权限请求；`question` 策略在各客户端保持一致，否则旧 `question: reject` 客户端会把
  本机挂起的问题先 dismiss 掉（README 已补充说明）。
- 检查是只读的：不写配置、不替用户执行 git 命令、不下载插件。
- 没有 `pluginManager` 服务（无 profile 启动）时省略安装来源，「更新」退化为发布页链接。
- 文档：设计文档、`COMPATIBILITY.md` 路由清单（补 `/about`）、`ARCHITECTURE.md` 模块树（补
  `lib/about.js`）、README 双语同步。

### Verification

- **门禁**：`npm run check` 168 tests 全绿（含 `scripts/check.mjs` 防回退断言与 `manifest` gate），CI 绿。
- **洞察布局**：无头 Firefox（geckodriver 0.37.1）驱动真实 CSS 的结构 fixture，1004 / 1100 / 1280 /
  1400 / 960 / 840 / 800 / 720 / 700 九个宽度实测——`scrollWidth == clientWidth`（无横向溢出）、
  活跃度面板始终在 section 内、卡片副标题 0 处截断、技能列表 0 个半行、四宫格 2×2（≥1100 时 4 连排）；
  截图确认三档布局。
- **看板修复（真机）**：重启 dsh-web 后，删除会话 **1s** 内从看板消失（`stale_present=0`，无需重载插件）；
  触发 question → 等待回答卡的 detail 为「state-test：是否继续？」（不再是 `form: Questions`）；
  在会话里回答后 **1s** 自动清卡。日志：`/tmp/verify-board-fixes.log`。
- **About / 更新检查**：`GET /api/opencode-client/about` 返回 200；路径安装下只展示版本 / 仓库 / 发布页，
  GitHub Releases 检查在离线、限流、404 时降级为「无法检查更新」。

## 1.0.1 (2026-11-27) — [observe] 看板状态色

### Fixed

- **「刚完成 · 未查看」的卡片和「空闲」一模一样**：未查看的行本身 `status: idle`，而卡片颜色全部来自
  `STATUS_META[status]`，于是它被画成灰条 + 灰点 + 灰字，卡片上还写着「空闲 · 完成于 3 分钟前」——
  状态与语义自相矛盾，混在几百张空闲卡里根本看不出来。现在颜色挂在 `row.unread` 上：DSH 的
  `--dsw-alias-state-done-primary`（浅色 violet-600 / 深色 violet-400）+ `color-mix` 的 9% 淡底、
  45% 描边、3px 实心左条，第三行文案改成紫色加粗的「未查看」。**不能**改 `STATUS_META.idle`——
  那会把整片空闲区一起染色。
- **「需要你」只有一根 3px 琥珀条**：补琥珀 10% 淡底 + 45% 描边 + 琥珀加粗状态词，让它在块面上
  仍是最高优先级（此前「未查看」有底有框，扫视时反而更抢眼）。
- **浅色主题**：未查看描边/底色降到 28%/7%（45% 会被读成焦点框），琥珀状态词压暗到 60%
  （4.56:1；DSH 的 amber-500 压在白系底上只有 2.15:1）。两处都走 CSS 变量，深色主题保持原比例。

### Changed

- **状态色不再硬编码 hex**：等待 / 运行中 / 后台 / 出错 / 未查看 / 空闲统一走
  `--dsw-alias-state-{warn,success,business,error,done}-primary` 与 `--dsw-alias-label-tertiary`
  （空闲用 label-tertiary 而不是 `state-idle-primary`——后者是填充色，浅色下当 3px 线条会消失）。
  蓝 / 红 / 紫 / 灰随主题切换；amber / green 在 DSH 里两主题同值，浅色沿用宿主取值。左栏徽标、
  完成 toast、服务器概览的运行/后台/待办/升级提示、机器 chip、空闲分组头、洞察「部分数据不可用」
  同步收敛。图表色阶（steps 柱状、活跃度热力图）保持原样：那是数据可视化 ramp，不是状态语义色。
- **`muted` 语义**：卡片详情行的降级灰改由 `meta.muted` 决定，不再靠 `meta.color === "#8a8a8a"`
  这种字符串比较（换成 token 后它必然失效）。
- **命名与比例归一**：卡片主题变量统一 `--dsh-oc-*` 前缀（与面板既有的 `.dsh-oc-*` 类名一致）；
  「需要你」的描边/底色也从硬编码比例改走变量，与未查看同构——以后按主题调档只改 CSS，不必动 JS。

### Docs

- **仓库展示与市场投稿**：补齐 GitHub 社区健康文件（Code of Conduct / Security / Contributing）、
  180px 插件市场图标；增加 dshmarket 投稿条目与说明，市场分类改为 tools（对齐 OpenCode
  工具/子代理类插件）。

### Verification

- **真机**（无头 Firefox + WebDriver BiDi 驱动真实 dsh-web，未重启服务）：深 / 浅两主题截图，
  未查看卡 computed `borderTop` / `background` 为 `0.45/0.09`（深）与 `0.28/0.07`（浅），
  `color-mix` 落到像素、console 0 error；「需要你」卡底色为琥珀 10%、状态词 `rgb(245,158,11)`、
  字重 600。
- **门禁**：`scripts/check.mjs` 新增五条防回退断言（四正一负）——状态色必须全部在 token 上
  （负向：不允许出现 `color: "#hex"`）、未查看比例必须走 `--dsh-oc-unread-*` 变量且带浅色覆盖、
  琥珀文字必须走 `--dsh-oc-wait-ink`；131 测试全绿。

## 1.0.0 (2026-11-27) — [core] v1 下线 + client 迁移（breaking）

> 本版本包含未单独发版的 0.8.0（观测可信度）与 0.9.0（洞察/活跃度）变更，见下方章节。

### Changed

- **入口收敛**：去掉会话头的「OpenCode」按钮和右侧栏 `opencode` 标签页；统一从左侧栏
  `OpenCode` 入口进看板，服务器行/看板卡片仍可打开内嵌 UI。插件注入的客户端包从 5 个减到 3 个
  （`chat` / `sidebar` / `plugin-manager`）。
- **OpenCode 1.x 不再支持**：探测为 v1（含 `/api/info` 缺失）时，所有请求以
  `opencode.v1_unsupported` 失败，并提示「requires OpenCode 2.x」；`apiVersion: 1` 视为 auto
  并被拒绝。
- **v1 死分支全部清理**：sessions / jobs / skills / catalog / workspace / delegate / manage /
  interactions / session-run / events / sse / routes / tools 的 v1 映射与回退删除；`apiPath`
  始终指向 `/api/*`。
- **传输迁移到 `@opencode/client@2.4.2`（精确锁定）**：新增 `lib/oc-client.js`，每台 server
  缓存一个 client；sessions / catalog / workspace / delegate / session-run / interactions /
  manage / skills 全部走 client。CI 禁止 `^`/`~`/`*`。
- **错误映射**：client 的 5xx 结构化错误会带上 `reason`/`status`，不再出现空错误文案；
  分页请求修正为「首页 `order=desc`，后续页只传 `cursor`」（`Cursor cannot be combined with
  order` 会让目录归因 partial、技能计数归零）。
- **测试**：v1 用例删除或改为 v2 only；131 个测试全绿（+ SSE 补种/activity）。
- **仓库展示**：README 增加封面与真实看板/洞察截图（`docs/assets/`）。

### Verification

- 真机 server-b / server-a（OpenCode 2.4.2）：目录归因与 stats **delta=0、partial=false**；技能 7 天
  72 次 / 30 天 151 次；部署自检 usage / board / insights / MCP+skills / upgrade 全 **PASS**。

### Migration

- 将 OpenCode 升级到 2.4.x；把 1.x server 从插件配置中移除。
- `apiVersion: 1` 配置会被当作 auto 并拒绝；改成 `auto` 或 `2`。
- 发布方式：git-only + annotated tag `v1.0.0`，不发布 npm。

## 0.9.0 (included in 1.0.0) — [observe] 洞察

### Added

- **看板页顶部洞察区**：看板页（`main` 槽，全宽）最上方直接展示近 7 天洞察，不做 tab；
  空闲会话列表压到页面底部（每组默认 6 个 + 展开更多）。0.9.0 初版为 8 张概览卡；
  1.0.0 收敛为 6 张（会话、Tokens、费用、缓存命中率、工具调用、活跃天数），与
  steps 柱状图、30 天活跃度同排。近 7 天 steps 柱状（缺日补 0）、模型 Top5、工具 Top8、
  项目 Top8，以及口径脚注。
- **新路由** `GET /api/opencode-client/insights?from=&server=`：`lib/insights.js` 在服务端聚合，
  单台失败只让该台显示不可用（`supported:false`），整页仍 200；缓存沿用 stats（5 分钟）。
- **数据口径**（全部窗口内，不用会话终生值）：会话/子代理 = `stats.sessions/subagents`；
  Tokens = `stats.tokens` 四类；缓存命中率 = `cache.read/(input+read)`；费用 = `stats.cost`
  并附「有报价会话数」；日图只能画 **steps**（OpenCode 无逐日 token/cost）；项目分布 =
  窗口内 `time.busy` 会话按项目 worktree 计数（`/` 归「未归属」）。
- **stats 扩展**：`collectStats` 支持 `tools: 'summary'|'detail'`，**缓存键并入模式**
  （此前只有时间桶，summary 会污染 detail）；`tools=detail` 的 `usage[]` 归一化（calls/P50，
  跨 server 合并时 P50 不一致就给区间）；`activity[]` 进入 `summarizeStats`；
  新增 `collectArchivedCount`（`archived=true` 翻页计数，5 分钟缓存）。
- **MCP / 自定义工具**：`tools=detail` 已包含 MCP 工具名，按「内置白名单之外」拆分并按前缀归组
  （gitlab / jira / serial-hub / mining-* …），内置工具（shell/read/write…）不再占版面；
  7 天窗口内两台 server 实测 0 次 MCP 调用，30 天为 3854 次（占比 3854/33267+3854）。
- **技能加载明细**：新增 `GET /api/opencode-client/insights/skills`，扫消息取 `skill` 工具的
  `state.input.id`（兼容旧数据的 `input.name`）按技能名计数；独立懒加载 + 10 分钟缓存，
  扫描上限（250 会话 / 60 页每会话 / 1200 请求）并用 `truncated` 标记；实测 7 天 1.5s、
  30 天 3.7s，与 stats 的 `skill` 总数一致（7 天 71、30 天 150）。
- **独立活跃度热力图**：固定 **30 天**、与 7/30 天洞察窗口解耦；与 6 张卡和 steps 柱状图同排
  （参考 context-insight 布局），GitHub 风格周列 + 月份标签，可切换 **会话 / Token消耗** 两种口径。数据来自新增 `GET /api/opencode-client/insights/activity`
  （每台 server 每天一次 `session/stats`，并发 4、10 分钟缓存；30 天首算约 1.9s，缓存后即时）。
  热力图按所选指标分 4 档色阶，tooltip 同时给会话/Tokens/steps；默认 Token消耗。
- **7 / 30 天切换**：洞察区时间窗可切换（默认 7 天，选择记入 localStorage）；
  MCP 在 7 天窗口为 0，切 30 天即可看到分布。
- **可升级提示**：server 卡片版本旁显示 `→ v2.4.2`。本地 API 没有「查最新版本」端点——
  `/api/info` 只有当前版本，`installation.update-available` 是易失 SSE（断线即丢），
  因此查官方更新服务 `https://opencode.ai/update/api/latest/cli/npm`（`opencode upgrade` 同源），
  **启动时查一次、之后每天一次**（服务端成功缓存 24 小时、失败 1 小时后重试），
  失败静默无徽标；`GET /api/opencode-client/upgrade`。
- **测试**：`test/insights.test.js` 5 项 + `test/skills.test.js` 5 项（窗口汇总/activity 补 0/
  项目计数、单台失败隔离、summary/detail 缓存不串、MCP 拆分、days 窗口、技能名聚合、
  旧 `input.name` 兼容、页数上限 truncation、缓存、v1 不支持、路由）；合计 119 → 133（另加 `test/version.test.js` 4 项）；1.0.0 删除 v1 用例后当前为 131。

### Notes

- 明确不做（数据不可得，不伪造）：逐日 token/费用、token 构成、耗时拆解、活跃时长、
  技能/命令明细。脚注已写明「费用仅含报价模型 · 日图仅 steps」。
- **OpenCode 2.4.2 验收（2026-11-27）**：server-b / server-a 两台 server 从 2.3.0 升到 2.4.2，
  `npm run e2e` 两台各 10/10 通过；`/openapi.json` 对比为纯增量，本插件读取的
  endpoint / event / payload 无删除（详见 `COMPATIBILITY.md`「2.4.x deltas」）。
  升级中踩到并已修掉：2.4.0 把 MCP `protocol` 默认值从 `legacy` 改成 `auto`，只提供
  `2026-07-28` 的 stdio server（server-a `dev-tools`）会因探测超时回退 legacy 而连接失败，
  需在 **v2 形态** `mcp.servers.<name>` 里写 `"protocol": "2026-07-28"`（v1 形态
  `mcp.<name>` 会静默丢掉该字段）；另注意重启后首次读取 model/skill/mcp 清单可能为空。

## 0.8.0 (included in 1.0.0) — [observe] 可信度

按「一核两轨」的第一轨推进：先让看板说的事**对、全、能追到钱**。本切片只读、复用现有数据。

### Added

- **空闲会话按目录分组**：看板「空闲」区从「按机器」改为「按（机器, directory）」分组，组头
  显示目录 + 机器 + 条数；机器 chip 过滤继续生效，折叠/展开按目录各自保留 6 条上限。
- **SSE 进度补种**：SSE 没有回放，连上前就在跑的会话现在会在 stream 打开后读取 `session/active`
  与最近消息，补一次当前 tool（tool/name/callID/since），不会再一直空到下一次工具事件。
- **回收小项**：`opencode_git_diff` 增 `untracked`（`files`/`folders`）与 `base`；
  `opencode_find` 增 `kind=dir`（映射 `type=directory`）；`opencode_sessions` 增 `archived`
  与 `cursor` 翻页（返回 `nextCursor`，不再受 500 条快照截断）。
- **机群健康**：`/board` 的 `servers[]` 增 `probe`（版本探测结论与原因：`reason`/`at`/`detail`）与
  `sse`（`state`/`attempts`/`connects`/`openedAt`；`connects > 1` 即重连过）。设置页每行显示
  「API v1 · 已冻结」、探测失败原因、重连次数；看板 server 卡对 v1 实例与重连显示提示。
  `opencode_board` 工具输出多一行 `health:`，模型也能看到哪台在漂移/重连。
- **后台任务可见**：`lib/jobs.js` 读 v2 的 `GET /experimental/job?status=running`，按 `sessionID`
  合并进登记表；会话已经 `idle`（`time.idle` 已写、`/session/active` 为空）但 job 仍在跑的，
  状态为新的 **`background`**（优先级 `running` 之下、`idle` 之上）。看板新增「后台运行」分区、
  server 卡计数、`opencode_board` 的 `background (N)` 段与 `opencode_progress` 的 background 行，
  都带命令与已跑时长。实测 server-a/server-b：一条 `jira_weekly_report.py` 后台跑了 9+ 分钟，期间会话所有
  常规信号都说空闲——这是唯一能看见它的信号。只有 OpenCode 的后台 job 机制可见；agent 里
  `nohup … &` 直接脱离 job 的进程仍然看不见。v1 明确不支持（接口缺失时静默降级，不影响看板）。
- **成本归因**：
  - `summarizeStats` 透出服务端权威的 per-model 归因（`models[]`：`model`/`steps`/`tokens`/`cost`，
    按成本降序、上限 10）；`opencode_usage` 工具每台 server 追加 `models:` 前三条。
  - 新 `collectCostByDirectory()`：按目录汇总**窗口内**成本。OpenCode 没有按目录聚合的端点，
    而 `session.cost` 是**终生累计**，所以改为累加窗口内 `assistant` 消息的 `cost`（与 `/experimental/session/stats` 同一数据源；
    compaction 消息也带成本，但 stats 与 `session.cost` 都不计它，计入会让目录与总成本对不上——
    server-b 上一条 $0.444 的 compaction 就会让偏差到 0.45%）；活跃判定用 `time.busy`（只有真跑过的会话才有），
    不再用会被「查看/改名」刷新的 `time.updated`。目录取会话自身的，空或 `/` 时回退项目
    worktree（`global` 的 worktree 就是 `/`，把总账挂在 `/` 比标「未归属」更糟）。
    候选会话 = 活跃且有价成本；只为它们翻消息（每会话通常 1 页），并发 4、单次上限 50 个会话 /
    单会话 20 页 / **200 请求总预算**（`from: 0` 全量历史时兜底），触顶时返回 `partial: true` 而不是静默少算。
    目录缓存 600 秒（设置页 240 秒轮询；stats 仍 300 秒）。
  - `/api/opencode-client/usage` 增 `total.byModel`（跨 server 聚合）；`?group=directory` 时再返回
    `total.byDirectory`（展示用，top 10）、`total.byDirectoryCount`、`total.byDirectoryKind`、
    `total.byDirectoryPartial`、`total.byDirectoryDelta` 与 `total.reconciled`（目录总和与 stats 总成本差
    >max($0.01, 1%) 即为 false），以及每台的 `directories`。**对账用未截断的目录总额**，展示列表的
    top-10 截断不会让机群误报“不一致”。v1 没有 stats/per-message cost，直接跳过目录拉取，不发无用请求。
  - 设置页新增「近 7 天归因」：模型与目录各取前三，`byDirectoryPartial` / `reconciled=false` 时追加
    「（部分 · N 个会话未读到）」「（与总成本不一致）」提示；看板 server 卡显示 `top: <模型> $x.xx`。
  - **抗抖动**：单会话读取失败自动**重试一次**（`total.retried`）；仍失败则在
    `total.byDirectoryFailures` 记录 `{server,session,reason}`（最多 5 条，`/usage` 每台也有
    `directoryFailures`）。**不完整结果不进缓存**：各一次瞬时失败曾让 $27.39 缺失、且被 600 s
    缓存挂在设置页约 10 分钟；现在下一次 240 s 轮询就会自愈。
- **测试**：`test/usage.test.js` 加 6 项（窗口内消息成本与目录回退、上限 `partial`、compaction 排除、
  请求预算、v1 拒绝近似、未截断对账），并把 `/usage` 用例改为断言 `kind`/`reconciled`；
  `test/board.test.js` 加 1 项（`probe`/`sse` 健康字段）；合计 104 → 110。

### Fixed

- **目录归因口径错误（初稿）**：第一版用「`time.updated` 在窗内的会话 + 终生 `session.cost`」，
  实测 OpenCode 2.3.0 七天窗口 **$72.52 / 90 会话**，而权威 stats 是 **$14.08 / 59 会话**（虚高 5.1 倍）；
  `/` 桶还吃掉了 $58（那是一笔创建于窗口之前、本周没跑过的会话，只被查看过）。改为窗口内消息成本 +
  `time.busy` 后，同机实测目录合计 **$14.08414**，与 stats 分毫不差，`/` 桶消失。

### Still to do in this version

空闲会话过滤/分组、SSE 补 progress、以及回收小项
（`git_diff` untracked/base、`find kind=dir`、`sessions` archived、`read_file` 截断提示）。

> 2026-11-27 决策：**预算/成本护栏不做**——订阅/未报价模型 `cost=0` 会让阈值失真，
> 7/30 天洞察已覆盖成本可见，且「只提醒不阻断」收益低；已移入 TODO §10.6。

## 0.7.2 (2026-11-26) — 清单与门禁

### Fixed

- **`exports` 缺 `./locale/*.json` 与 `./icon`**：插件管理页读不到 `meta.title` / `meta.description`，
  双语标题描述等于白写（实测 `import.meta.resolve("dsh-opencode-client/locale/en.json")` 报
  `ERR_PACKAGE_PATH_NOT_EXPORTED`）。已补齐导出。
- **客户端注册只包了一个 try**：`ctx.sidebarRightTabs.register` 与后面的 `main` 看板、
  `sidebar.panellist` 图标、`shell.overlay` 提醒、会话头按钮共用同一个 try，该服务一旦缺席就整块
  注册失败、面板消失，catch 只打一行警告。改为逐条 `guard()`，并补 `dsh.client.inject`
  声明 5 个 client 包（`ui-chat` / `ui-conversation` / `ui-sidebar` / `ui-sidebar-right` /
  `ui-plugin-manager`）让激活顺序有据可依。

### Added

- **`scripts/check-manifest.mjs`**：清单门禁——identity/`engines`、bundle 与 `inject` 声明、
  `exports` 子路径**经 Node 自引用解析**（locale 静默失效就是在这里被抓的）、多语言 `meta` 键一致、
  图标格式/大小（≤256 KiB、SVG 可渲染）、`files` 覆盖、以及
  `package.json` / CHANGELOG 最新已发布节 / 精确匹配 git tag 三方版本一致（支持 `(unreleased)` 过渡）。
- **`scripts/check.mjs` 增加语法门禁**：对 `lib/`、`scripts/`、`test/` 全量 `node --check`。
  此前 `lib/client.js` 只做正则断言、从没被解析过，一个多余的花括号也能让 CI 全绿通过。
- 四个门禁都做了负向验证（删导出 / 改版本 / 撑大图标 / 注入语法错误）——全部按预期变红。
- `npm run check` 现在是：语法门禁 → 客户端/观测断言 → 清单门禁 → 100 项测试；CI 跑同一条命令。

### Changed

- **v1（OpenCode 1.18.x）冻结**：代码保留、离线用例仍覆盖，但不再新增 v1 能力、不再对 1.18.x 做实机
  验证（项目里已没有 v1 服务器）；v2 是支持目标。README 双语、`COMPATIBILITY.md`（新增 v1 policy
  一节）、`docs/TOOLS.zh.md` 的承诺口径统一；删除 v1 若发生，会作为 breaking 版本另行公告。
- `COMPATIBILITY.md`：验证版本更新到实测的 dsh `0.2.2-rc.5`；seam 表补齐
  `dsh.client.inject`、`sidebarRightTabs` / `sidebarRight.openTab`、`pluginNavigation.openBundle`、
  `configEditor.edit` 与六个槽位；新增 Gates 一节说明三道门禁各自拦什么，并写明
  `engines.dsh` 由 `plugin_manager` 在安装/激活时强制、基础 loader 只作声明。

## 0.7.1 (2026-11-26) — 用量与成本 + 完成未查看

### Added

- **用量 / 成本**（此前只有会话级的 `cost`，没有任何聚合视图）：数据源是 v2 的
  `GET /api/experimental/session/stats`（实测 2.3.0 返回
  `{sessions, subagents, prompts, steps, tokens{input,output,reasoning,cache{read,write}},
  cost, tools{mode,totals{calls,succeeded,failed,unfinished}}, activeDays, streak, activity[], models}`）。
  - 新工具 `opencode_usage`（`server`、`days`，默认 7 天，`0` = 全部历史）：逐台报会话数、步数、
    in/out/reasoning/cache token、成本、工具成功率，并跨 server 汇总；**v1 明确报
    “v1 server or stats unavailable” 而不是返回一堆 0**。
  - 新路由 `GET /api/opencode-client/usage?from=&server=`：返回每台明细 + 跨 server 的 `total`，
    给 Web 面板用。
  - 看板新增 **per-server 概览卡**：状态点、版本、会话/运行/待办数、token 行、成本，点卡片即
    按该台过滤（与 chip 同一路径，所以会记住选择）；会话卡副标题补 `in / out · cache` 一行，
    卡片说明改为最多两行（`-webkit-line-clamp`）。
  - 设置页显示「今日用量」（会话 / 步 / token / 成本），60 秒刷新。
  - `observation` 的会话条目开始携带 `tokens` / `cost` / `model`，看板行带着暴露出去。

- **刚完成 · 未查看**（跑完的会话在被人看过之前不沉进空闲）：
  - **未读拆成「本地候选 + 远端清除」**：候选 = 我们亲眼看到 running→idle（`sawFinish`），清除 =
    OpenCode 的 `viewed >= idle`（在它自己的 UI 里看过）或 dsh 的 `/seen`。标记已读复用
    `POST /session/{id}/view {idle}`。
    **为什么不只用远端标记**（实测修正）：server-b 180 个会话里 10 个、server-a 339 个里 1 个根本没
    `time.viewed`——从没在 OpenCode UI 打开过的、dsh 委派建的会话；而两台机器上 `idle > viewed`
    的是 0 个。只按标记判会把“刚跑完且确实没人看过”判成已读，功能永不触发；只按本地判又会在
    dsh 重启后把几百条历史刷成未读。所以候选走本地、清除走远端。
    代价：dsh 重启前完成的会话不再提醒（新 run 结束会重新武装）。
  - 看板新增分区「刚完成 · 未查看」（在「需要你」与「运行中」之间），卡片显示
    `完成于 X 前 · 用时 3m12s · in/out · $0.12`；左栏图标徽标 = 待处理 + 未查看；面板头部多一格
    「N 未查看」。行**从空闲区与其计数里排除**，不会两处重复。
  - 完成 toast 的正文从「server · 目录」升级为「server · 用时 · in/out · 成本」（数据来自
    `step.ended` 在 run 内累加，缺失时回退会话累计并标注）。watcher 现在也轮询 `unseen` ——
    否则刚完成的行会在同一拍离开轮询集合，toast 永不触发。
  - 新路由 `POST /api/opencode-client/seen {server, session, idle?}`：`idle` 必须来自看板行，
    取不到就拒绝（400）而不是拿时钟去猜，避免把还在跑的 run 标成已读。
  - 点开卡片（或被设置页/标签页打开）即上报已读；dsh 委派（`opencode_subagent`、
    `opencode_prompt wait=true`）拿到结果也算已读——一轮委派不再留下未读点。
  - 用时复用 `time.busy → time.idle`，成败复用会话 `outcome`，都不新增状态。
  - v1 没有 `viewed`：未读恒为 false、分区不出现、`/seen` 返回 `supported: false`，行为回到现状。

### Changed

- `/api/opencode-client/board` 的 `servers[]` 增 `sessions`（该台会话数），概览卡不必为了计数
  再拉一次会话列表；顶层增 `unseen` / `unseenCount`，`idleCount` 不再包含未查看的会话。
- `opencode_board` 工具输出多一块「finished, not looked at (N)」，模型也能看到刚跑完还没人看的会话。

### Fixed

- 看板 server 筛选**只能单向粘滞**：初始值读 `localStorage`，但写盘只发生在 `choose()` 里，
  「全部」chip 直接 `setSelected("all")` 只改内存 —— 刷新后又被上次选中的那台覆盖，表现为
  “选了某台就回不到全部”。现在抽出 `setFilter()` 统一 `setSelected` + 落盘，两条路径共用；
  `scripts/check.mjs` 加静态断言盯着「全部」chip 必须走 `setFilter`，回退会立刻失败。
- 用量缓存原本等于没有：键取自 `from` 精确值，而调用方（看板的 7 天窗口）每次都按
  `Date.now()` 现算 `from`，加上 TTL 恰好等于看板 120 秒轮询间隔，于是**每次轮询都落空**、重新
  触发一次服务端历史扫描（实测 7 天窗口 0.2–0.6 秒，全部历史在繁忙 server 上约 15 秒）。
  现在键按 range 起点**分桶**（300 秒）且不含随请求漂移的 `to`，TTL 提到 300 秒（大于轮询间隔），
  `from: 0`（全部历史）单独用一个键避免与近窗口撞车，缓存 Map 上限 32 条。
- 新增 `test/usage.test.js`（4 项）：归一化真实 payload 形状、分桶缓存命中/全部历史单独键、
  v1 报 unsupported、字段缺失兜底。
- **`lib/routes.js` 里 16 个处理器调用了一个从未定义的 `findServer`**（`/fork`、`/abort`、
  `/prompt`、`/session`、`/shell`、`/git/*`、`/file`、`/find` …），每次调用都是
  `ReferenceError`。`lib/board.js` 里早就有一个同名实现，但既没被使用也没被导出——典型的接线
  漏了一根线。现在在 `createRoutes` 内定义一次（未知 id 回落默认 server，与原有注释语义一致），
  删掉 `board.js` 的孤儿副本，并加回归测试（修复前该测试抛 ReferenceError）。
- 新增 `test/seen.test.js`（4 项）：`/seen` 用行的 `idle` 打远端 `POST /view`、缺 `idle` 时拒绝
  且不发请求、v1 报 unsupported、`summarizeSession` 的 `busy/idle/viewed/outcome` 与 v1 缺省。

## 0.7.0 (2026-11-26) — 界面可配置 + 注意力提示

### Added

- **在界面上加/删远端**：设置页新增「添加远端」表单（id / url / password / label / directory）
  与每行的「移除」。保存与移除都走 dsh 官方的 `configEditor.edit()`——写回本插件在 profile 里的
  那一行配置，由编辑器负责校验、原子写与 HMR 串行化；普通字段改动让插件自动重启，
  **新 server 无需手动重启 dsh 即可出现**。插件不再自己读写 `cordis.patch.yml`。
- **测试连接**：`POST /api/opencode-client/probe` 在保存前探测目标（`/api/info`），
  返回 API 代次与 OpenCode 版本；密码不对会明确回落到 v1，避免“存进去才发现是 offline”。
- **注意力提示**（此前完全静默）：
  - 左栏 OpenCode 图标上的待办徽标（数字，0 时不显示）；
  - 右下角 toast，只在**状态跨越**时提醒（`running→idle` 完成、`→waiting-permission/​question`
    需要你、`running→error` 失败），首次加载不提醒；
  - watcher 注册在 `shell.overlay`（应用框架级），不依赖看板页面是否打开；
    页面可见 8s、隐藏 15s 轮询。
- **设置入口**：看板顶栏「⚙ 插件设置」胶囊，调用 dsh 的
  `pluginNavigation.openBundle('dsh-opencode-client')` 直达插件配置页；样式与 dsh-context
  的同名按钮逐条对齐（同一套 token：`bg-layer-2` 底、`.5px border-l4`、`999px` 圆角）。

### Fixed

- 路由注册按 **path** 去重（不含 method）：`/servers` 的 POST 与 DELETE 撞名会让那条 effect
  抛错，导致**整个插件路由表全部消失**（`/board` 也 404）。移除改用独立路径
  `/servers/remove`；单条路由注册失败不再拖垮其余路由；新增“路由 path 唯一”回归测试。
- 设置页不再渲染工作区与几百条会话（那是看板的职责），轮询改为 15s 且只读缓存。

### Changed

- `npm test`：86 项（新增服务器 CRUD、探测、路由唯一性、/board 字段等用例）。

## 0.6.1 (2026-11-26)

### Fixed

- `/api/opencode-client/board` 的 `servers[]` 新增 `version` / `state` / `groups`。修复过程中
  发现并修正一处变量遮蔽：处理函数里的 `const board = observation.board(...)` 盖掉了外层的
  刷新器服务，导致 `serverInfo()` 恒为 undefined、所有 server 都显示 offline 且没有版本号。
  已改名 `snapshot` 并补回归测试（修复前该测试会失败）。
- 桌面端（`html[data-platform]` 存在时）点卡片改为打开**右侧栏标签页**而不是全屏浮层：
  跨域 iframe 会吞掉 Esc 和父页面控件，全屏浮层在桌面端可能“回不去”。标签页可携带会话深链
  （`openSidebar(serverId, sessionUrl)`），用 dsh 自己的关闭控件退出。

### Changed

- 设置页（设置 → 插件 → OpenCode Client）精简为**只放配置与状态**：每台 server 一行
  （状态点 / 版本 / live / 目录数 / 运行数 / 待办数）+「打开」「新标签」，不再渲染工作区与
  会话列表——那是观测台（左栏）的职责。轮询 15 秒且只读缓存（`?refresh=0`），不给远端加流量。
- 全屏浮层加固：iframe 四周留 8px 父页面边距、点击边距即关闭、iframe load 后把焦点交回
  返回按钮，让 Esc 重新可用。
- 会话页面改为**在面板内打开**（替换看板区域），不再使用全屏浮层：不与 dsh 抢层级、
  不锁页面滚动，返回是普通状态变化，与跨域 iframe 的焦点无关；Web 与 Desktop 走同一条路径。
- 面板内顶栏：`← 返回` 在左；中间显示**远端实例名 + 实例 URL**（会话标题已由 OpenCode 页面
  自己展示，重复无益），完整会话深链放悬停提示；右侧只留 `↗`。去掉重复的「Esc 返回」提示，
  Esc 仍然生效。
- 字号统一为两档：标题 13px、其余 12px（原来是 11/11.5/12/13/14 五种混用，对齐 dsh 宿主
  列表的字号）。
- 全屏浮层同样收敛：去掉重复的退出提示，按钮与标题统一 12px。

## 0.6.0 (2026-11-26) — 观测台（observation console）

**定位调整**：从「另一个 OpenCode 客户端」转为 **OpenCode 机群的观测台**——会话访问是手段，
不是目的。与 OpenCode 自己的 TUI/Web 正面竞争的部分（会话内聊天）明确不做，只做它做不到的
三件事：多 server 一张表、跨会话的注意力聚合、把 opencode 暴露成 dsh 的 agent 后端。

先把会话状态采集上来，再谈展示：一个进程内登记表回答「谁在跑 / 谁在等我 / 谁挂了」，
且不引入第二套真相。

### Added

- 观测台页面：`main` 插槽改为**卡片看板**（不再是「状态条 + 内嵌 OpenCode」）。紧急组
  （需要你 / 运行中 / 异常）跨远端平铺置顶，空闲会话按远端分组；远端筛选胶囊记住选择；
  点卡片在浮层内打开该会话（`/server/<base64url(origin)>/session/<id>`），Esc 或顶栏关闭。
- `lib/board.js`：`/board`、`/list` 行内状态与 `opencode_board` 工具共用的刷新器，
  避免页面与模型对「谁在跑」给出不同答案。
- `lib/observation.js`: `(server, session)` registry merging running snapshots
  (`/session/active` v2, `/session/status` v1), SSE increments, and pending
  snapshots. Status precedence `waiting-permission > waiting-question > error >
  running > idle > unknown`; child sessions fold into their parent; `stale` is a
  flag (a running row whose snapshots and events both stop never becomes `idle`).
- `collectPending()` (lib/sessions.js): normalized pending permission/form list —
  global `/permission` + `/question` on v1; on v2 the location-scoped
  `/api/permission/request` + `/api/form` (measured on 2.x: one query instead of
  one per session), falling back to per-session `/permission` + `/form` only on
  builds that lack them.
- `GET /api/opencode-client/board`: needs-me / running / idle / unknown projection
  plus per-server liveness; `/api/opencode-client/list` rows now carry `status`.
- `scripts/probe-observation.mjs`: standalone probe that prints the board from one
  real server without dsh (`OPC_PROBE_URL=... node scripts/probe-observation.mjs`).
- 新增工具 `opencode_board`：跨 server 汇报 needs-you / running / idle，先于面板即可用
  （手机端的远程客户端也能通过它拿到同一份状态）。
- `lib/client.js` 增加静态冒烟：`boardSessionUrl` / `openOverlay` / `BoardPage` 必须存在
  （一次布局重构误删了深链函数，导致点击静默失效）。

### Changed

- A permission request from a session **no dsh run owns** (e.g. you drive it from
  the OpenCode TUI) is no longer auto-answered: with `permission: ask` (default)
  it is recorded as pending and left waiting. `permission: auto` restores the old
  auto-answer behaviour.
- Forms/questions with `question: ignore` are recorded as pending as well;
  `question: reject` keeps dismissing them (unchanged).
- `npm test`: 82 cases (adds the registry unit tests, the fake-server collection
  test, and the SSE → registry wiring test).

### Known limitations

- `/board` 在第一次快照回来前一律 `unknown`；待办快照失败时保留上次已知集合而不是清空。
- 不持久化：重启后从快照重建。
- iframe 里的会话页跨域：焦点进入后 Esc 归 OpenCode（父页面收不到键盘事件），
  只能用顶栏「关闭」；首次嵌入需在 OpenCode 里登录一次。彻底解决要同源代理。
- 空闲会话数量大（server-a+server-b 约 480，含大量 `dsh delegate` / `dsh subagent:` 机器会话），
  目前每台最多取 60 条；是否需要默认过滤机器会话待定。

## 0.5.1 (2026-11-20)

Report non-zero exit codes from a cleanly-exited shell.

### Fixed

- `opencode_shell` only printed `exit N` for non-`exited` states, so a command that
  ran and failed (`exit 3`, status `exited`) looked successful with empty output.
  A non-zero exit (and `signal` when present) is now reported as `(shell exited, exit 3)`.

### Changed

- `npm test`: 68 cases (adds the failed-command case).
- `package.json`: version `0.5.1`.

### Verified

- Found during a live 0.5.0 check: `opencode_shell` with `echo hello-050; exit 3` showed no exit
  code; the fix is covered by the fake server and awaits the next dsh restart to show in the tool.

## 0.5.0 (2026-11-20)

Read-side detail improvements: see what a remote session actually did, and stop
silently losing shell output.

### Added

- `opencode_messages`: tool lines now carry the call input summary and the first
  output line (`[tool] bash: completed · npm test → all green`); new `type=` filter
  (`user|assistant|shell|system|synthetic|idle|...`, server-side on OpenCode 2, local on v1).
  Bookkeeping message kinds are hidden by default and rendered only when explicitly filtered.
- `opencode_shell`: follows the v2 output cursor across pages (up to 1 MiB), and reports
  truncation explicitly (`[output truncated at N bytes; cursor=M]`), plus exit code and
  `signal` when the shell did not exit cleanly.
- `opencode_sessions`: rows carry the model (with `#variant`), agent, outcome and non-zero
  cost when the server reports them.
- `opencode_session_info`: `model: (server default)` when the session has no model, plus
  parent-session/fork source and created/updated timestamps.
- `opencode_models`: OpenCode 2 token limits are listed (`[ctx 1M, out 384k]`).
- `opencode_abort`: an idle session now reports `nothing to interrupt (interrupted=false)`
  instead of a generic failure.

### Changed

- `npm test`: 67 cases (new detail tests for session rows, tool lines + type filter, shell
  truncation/pagination, session/model metadata and idle abort).
- `package.json`: version `0.5.0`.

### Verified

- Live on server-a (OpenCode 2.3.0): session rows show
  `alibaba-token-plan-cn/deepseek-v4.1-flash#high · agent=build · succeeded`; message tool
  lines show `bash: completed · cd … && git add … → M CHANGELOG.md …`; `type=user` filters
  server-side; `seq 1 200000` returns 1 MiB with
  `[output truncated at 1288895 bytes; cursor=1048576]`; model listing shows `[ctx 1M, …]`;
  aborting an idle session returns false.

## 0.4.2 (2026-11-20)

Session info shows the reasoning variant.

### Fixed

- `opencode_session_info` printed `model: provider/model` even when the session used a variant;
  it now renders `provider/model#variant` (the server's default variant is omitted as noise).

### Changed

- `npm test`: 62 cases (adds the model-label test).
- `package.json`: version `0.4.2`.

### Verified

- Live on server-a (OpenCode 2.3.0): a session created with
  `alibaba-token-plan-cn/deepseek-v4.1-flash-1017#high` reports `variant:"high"` over the API and
  now renders as `alibaba-token-plan-cn/deepseek-v4.1-flash-1017#high`.

## 0.4.1 (2026-11-20)

OpenCode 2 model variants are selectable, not just listable.

### Added

- `model` accepts `"providerID/modelID#variant"` (e.g.
  `alibaba-token-plan-cn/deepseek-v4.1-flash-1017#high`). The variant rides the v2
  `Model.Ref.variant` field when the session is created or the model is switched, and shows up on
  the remote session (`session.model.variant`). Plain `"provider/model"` still means the model
  default; `opencode_models` lists the variant ids per model.
- v1 stays strict: prompt bodies only send `{providerID, modelID}` (the `variant` field is
  v2-only), while v2 session creation carries the full `Model.Ref`.

### Changed

- `npm test`: 61 cases (adds the variant parse/ref shape test).
- `package.json`: version `0.4.1`.

### Verified

- Live on server-a (OpenCode 2.3.0): delegating with
  `alibaba-token-plan-cn/deepseek-v4.1-flash-1017#high` created a session whose
  `model.variant` is `high`; omitting the variant yields the server default.

## 0.4.0 (2026-11-20)

OpenCode 2 compatibility backfill: three v1 capabilities that v2 removed or degraded are restored
through v2-native fallbacks, and message pagination is now correct for long sessions.

### Added

- `opencode_find kind=text` works on OpenCode 2 again. v2 removed `/find?pattern=`, so the plugin
  runs a workspace `grep -rIn -F` through the async shell (`lib/workspace.js::runShellCommand`) and
  returns the same `path:line: text` shape (first 100 matches, literal substring, `.git` skipped).
- `opencode_session_info` todo list works on OpenCode 2 again, derived from the last `todowrite`
  tool call in the session (`state.input.todos`); output marks it `[derived from the last todowrite
  call]`. v1 keeps using `/session/{id}/todo`.
- `opencode_models` surfaces OpenCode 2 model `variants` (reasoning-effort ids) as
  `model{none|low|high}` so a variant can be picked without guessing.

### Fixed

- `opencode_messages` follows the v2 cursor (`cursor.next`) instead of silently truncating at the
  server page size: requesting N messages now pages until N entries are collected (bounded to 20
  pages / 4000 raw entries) and keeps exactly the newest N.
- `opencode_find kind=text` no longer answers "not available on OpenCode 2".

### Changed

- `npm test` covers 60 cases (4 new v2-compat tests: shell-grep search, cursor pagination, derived
  todos, model variants).
- `package.json`: version `0.4.0`.

### Verified

- Live on server-a (OpenCode 2.3.0): content search returned `./a.txt:1: alpha needle here` (2 hits);
  a session that used `todowrite` reported all 6 todos with priorities; a 199-message session
  returned 149 of 150 requested messages (one raw entry is not a text message); model listing
  showed `qwen4-max-preview{none|low|medium|xhigh}` and `deepseek-v4.1-flash-1017{none|low|high}`.

## 0.3.0 (2026-11-20)

Multi-server subagent routing, accurate stop reasons, and a crash fix in the shared prompt path.

### Added

- `opencode-auto` routed provider. Per-server providers are pinned to one machine; when more than
  one server is configured the plugin also registers `opencode-auto`, which orders candidates per
  start (`directory` → `sticky` → `least-busy` → `round-robin`) and falls back to the next server
  when a start fails before the run is published. The chosen server is appended to the child
  session title (`dsh subagent: <label> @<server>`) and logged.
- `routing` config block: `providerName` (default `opencode-auto`), `policy`, `sticky`,
  `failover`, `stickyTtlMs`. Enabled by default when `servers.length > 1`; set
  `routing.enabled: false` to opt out.
- `opencode_subagent_auto` tool row example (add `tool-opencode-auto` with
  `provider: opencode-auto`).
- `stopReason` fidelity: OpenCode's `finish=length` now maps to dsh `max-tokens` and
  `content-filter` to `refusal` (was always `completed`), so the parent's settlement notice says
  "ran out of room before it finished" / "declined the task". `finish=error`/`error` map to
  `error`; cancellation still wins with `aborted`.
- Actionable `LocationNotFoundError` diagnostics: a child cwd the remote cannot see now reports
  "server <id> cannot see directory <dir>; configure pathMap …" instead of a bare HTTP 404
  (OpenCode creates the session first and rejects the prompt).

### Fixed

- Refused/failed prompts leaked a pending completion waiter: disposing or aborting afterwards
  produced an unhandled rejection (`opencode: aborted`) that could crash the host process after
  the run had already settled as an error. Every early-exit path now settles the waiter and marks
  the abandoned promises handled (`lib/delegate.js`).

### Changed

- `npm test` covers 56 cases (adds `test/provider.test.js` for finish/stopReason mapping and
  `test/routing.test.js` for routing policies, directory scoping, tie rotation and failover).
- `package.json`: version `0.3.0`.

### Verified

- Live routed provider across server-a + server-b (OpenCode 2.3.0): directory routing (`/tmp` → server-a,
  `/home/user` → server-b), round-robin alternating (`server-a → server-b → server-a → server-b`), failover from a dead
  endpoint to server-a, and the missing-directory diagnostic.

## 0.2.0 (2026-11-20)

OpenCode 2 support, end to end. The plugin now speaks both OpenCode 1.18.x (v1 API) and
OpenCode 2.x (v2 API) from the same install; the 26 `opencode_*` tool names are unchanged and
v1 behaviour is preserved. Completes the phased plan in `docs/opencode-v2-migration.zh.md`
(phases 1–2 shipped earlier as transport + SSE/completion; this release adds the read-only
surface, prompts/delegation, permissions/forms, workspace/manage calls and tool semantics).

### Added

- OpenCode 2 read-only surface: `/api/info` health, `/api/project` (`canonical`), `/api/session`
  (`{data,cursor}`, `location.directory`, `?directory=` filtering), `/api/session/{id}/message`
  (`order=desc` fetched then presented oldest-first, `content[]` text/reasoning/tool parts),
  `/api/agent` (`id`/`name`/`mode`/`hidden`), `/api/session/active` and `/api/session/{id}/diff`;
  session info reports `outcome`/`cost`/`tokens` and no longer claims a todo list on v2.
- OpenCode 2 catalogs: providers and models from `/api/provider` + `/api/model` +
  `/api/model/default` (credentials never surfaced, disabled models hidden), commands (name and
  description only), skills (`path` instead of `location`), references, MCP status objects and
  session search through the list endpoint; `/experimental/tool/ids` is reported as unavailable.
- OpenCode 2 prompts and delegation: `{text,files:[{uri,name}]}` prompt bodies, directory in the
  create body (`location.directory`), agent/model applied as session state
  (`POST /api/session/{id}/agent|model`), completion from `session.execution.*` with the `idle`
  message outcome as the polling safety net, and `/api/session/{id}/interrupt` for aborts.
- OpenCode 2 workspace and session management: asynchronous shells (`POST /api/shell`, poll
  `/api/shell/{id}`, read `/api/shell/{id}/output`), `{location,data}` VCS status/diff with
  `mode=working|branch|committed` (`git`→`working`), raw `/api/fs/read/*` file reads,
  `/api/fs/find` path search, fork (`before`), compact in place of summarize, `init` as the
  built-in command and children through `GET /api/session?parentID=`.
- OpenCode 2 interactions: session-scoped permissions replied with `once|always|reject` and
  questions bridged as forms with typed fields (string/number/integer/boolean/multiselect),
  `{answer:{key:value}}` replies and `DELETE` dismissal; `form.created|replied|cancelled` map to
  the canonical question events so the SSE fast path and the polling fallback both work.
- `lib/http.js` helpers shared by the v2 branches: `apiVersionOf`, `unwrap`, `unwrapList`,
  `withLocation`, `opencodeValue` and `opencodeRaw` (raw `/api/fs/read/*` bodies).
- `test/v2-surface.test.js`: 8 offline tests over a fake v2 server (sessions/messages/agents,
  catalogs and secret redaction, workspace and async shell, manage calls, prompt bodies and
  agent/model session state, permission/form bridging, explicit unsupported paths).
- `scripts/e2e-live.mjs` (`npm run e2e`): live acceptance run against a real `opencode serve`,
  for v1 and v2, covering probe, read surface, delegation, follow-up, shell, workspace calls,
  fork/children/compact, abort and the version-specific unsupported paths; optional
  `OPC_LIVE_INTERACTIONS=1` exercises the approval/question bridges.
- CI: `.github/workflows/check.yml` runs `npm run check` on push to the main branches and on every
  pull request, with Node 22.
- `.gitattributes` (LF normalization, PNG/JPG binary, SVG text/eol=lf) and `.editorconfig`
  (UTF-8, LF, final newline, 2 spaces; Markdown keeps trailing whitespace).
- README facelift in both languages: centered shields badges (release, license, Node, dsh, CI),
  a positioning tagline, a quick start (install → configure → restart → verify), a table of
  contents, a Mermaid architecture diagram (browser → dsh origin → plugin → `opencode serve` plus
  the SSE `/global/event` direction), an ecosystem table, and a thematic grouping of the feature
  list.
- `docs/TOOLS.zh.md`: tool-by-tool reference for the 26 `opencode_*` tools — purpose, key
  parameters, read-only vs mutating, and the remote HTTP API each one uses.
- `docs/ARCHITECTURE.zh.md`: Chinese architecture companion (module map, data flows, design
  decisions, feature checklist) mirroring `ARCHITECTURE.md`.
- `test/http.test.js` (18 `node:test` cases) and `npm test`; `npm run check` now runs the offline
  smoke checks plus the transport tests.
- `lib/events.js`: one canonical event model for both wire formats, with version-split completion
  classification.
- `test/events.test.js`, `test/sse.test.js`, `test/completion.test.js`: v1/v2 event sequences,
  succeed/fail/interrupt endings, unknown-event forward compatibility, and version-aware SSE
  endpoints/auth (37 test cases in total).

### Changed

- `lib/sessions.js`, `lib/catalog.js`, `lib/delegate.js`, `lib/session-run.js`,
  `lib/interactions.js`, `lib/workspace.js`, `lib/manage.js`, `lib/routes.js` and `lib/tools.js`
  now branch on the detected API version and expose one normalized shape to routes/tools, so a
  single install aggregates v1 and v2 servers. Every version probe runs before a version-specific
  path is chosen (a fresh server is never assumed to be v1).
- Unsupported-on-v2 features fail loudly instead of returning empty data: `opencode_share`,
  `opencode_tools`, `opencode_find(kind=text)` and the `opencode_session_info` todo list return
  explicit "not available on OpenCode 2" messages; v1 keeps the old behaviour.
- `opencode_summarize` maps to v2 `compact` (the session's own model is used, so its `model`
  argument is optional on v2); `opencode_init` runs the built-in `init` command; `opencode_shell`
  runs asynchronously in the session workspace; `opencode_git_diff` accepts `committed` and maps
  `git` to v2's `working`.
- `package.json`: version `0.2.0`; the plugin is still not published to npm.
- `lib/http.js`: transport-level OpenCode API version support (Phase 1 of
  `docs/opencode-v2-migration.zh.md`). Servers default to `apiVersion: auto`, which probes
  `GET /api/info` with HTTP Basic auth and switches to `/api`-prefixed requests for OpenCode 2; a
  failed probe, missing password or 401 falls back to v1 with one recorded reason. 401, HTML/SPA
  bodies, non-JSON bodies, other non-2xx responses and network/timeout errors now raise
  `OpenCodeError` instead of returning `undefined`/empty data. The 26 `opencode_*` tool names are
  unchanged; event streaming, permissions/forms, directory scoping and the tool surface remain
  v1-only.
- `lib/config.js`: per-server `apiVersion` option (`auto` | `1` | `2`).
- `lib/sse.js`: subscribes to v1 `/global/event` or v2 `/api/event` (prefix + Basic auth) per
  detected version, consumes canonical events, and reports v2 completion from
  `session.execution.*` instead of `session.idle`. Interaction fallback polling is skipped on v2
  (session-scoped permission/form replies are Phase 3) and no longer leaves transport rejections
  unhandled.
- `lib/delegate.js`: completion kinds `failed`/`interrupted` now reject immediately instead of
  falling through to polling.
- `README.md` / `README.zh.md`: features regrouped by theme (subagent delegation, sessions and
  messages, catalogs and discovery, workspace and git, permissions and events, UI) without
  dropping any documented tool or capability; the documentation index points at the new Chinese
  docs.

## 0.1.0 (2026-11-06)

First milestone release (not published to npm).

### Added

- Multi-server OpenCode configuration (`servers` array) with aggregated discovery.
- Tools: `opencode_sessions`, `opencode_messages`, `opencode_agents`, `opencode_subagent`
  (agent/model/prompt-enforced `schema`, session continuation), `opencode_session_info`,
  `opencode_share`, `opencode_models`, `opencode_commands`, `opencode_skills`, `opencode_tools`,
  `opencode_references`, `opencode_command`, `opencode_shell`, `opencode_git_status`,
  `opencode_git_diff`, `opencode_read_file`, `opencode_find`, `opencode_fork`, `opencode_children`,
  `opencode_summarize`, `opencode_init`, `opencode_progress`, `opencode_search`, `opencode_mcp`,
  `opencode_abort`, `opencode_prompt`.
- Turn-by-turn remote session continuation (`opencode_prompt`, fire-and-forget or wait), so one
  remote worker session can be driven across dsh turns; both entry points share `lib/session-run.js`.
- Attachments via `opencode_subagent` `files` (data-URL file parts; text/* content is also inlined as a
  text part so the model actually sees it); session search (v2 + v1 fallback); MCP server status.
- Live run progress from SSE tool/step events (current tool, elapsed, output tail) exposed via
  `opencode_progress`, `GET /status` and `activeTool` in `GET /list`.
- Delegation completion is now event-driven (SSE `session.idle`) with a slow polling fallback.
- Native dsh subagent provider `opencode-<serverId>` (external out-of-process seam):
  parent-agent attribution for approval/question bridging, `prompt_async` + SSE idle wait,
  idempotent `dispose`, bounded diagnostics; see `docs/subagent-seam.md`.
- Shared session-run lifecycle (`lib/session-run.js`) used by both `opencode_subagent` and the
  native provider: same session creation, interaction tracking, async wait and abort handling.
- Permission requests bridged to dsh approval cards (`permission: ask|allow|reject`), question
  requests bridged to the dsh user-question UI, with polling fallback.
- Per-server SSE (`/global/event`) with reconnect; `/events`, `/status`, `live`/`running` state.
- `prompt_async` + message polling completion wait, falling back to the blocking prompt endpoint.
- Plugin page section "OpenCode Client" (servers, sessions, messages, create session, open UI).
- Embedded OpenCode Web UI as a right-sidebar tab type (`kind: opencode`): per-server selector + iframe of
  the real OpenCode client inside the current session page; opened from a server's "侧边栏打开" button or the
  sidebar add-tab guide. Full-screen overlay and new-tab remain as fallbacks.
- dsh plugin manifest compliance: `engines.dsh`, `dsh.manifestVersion`, bundle patch, client
  declaration, locale metadata, icon, LICENSE, README.zh.
- Offline smoke check: `npm run check` (`scripts/check.mjs`).

### Documentation

- `ARCHITECTURE.md` (module map, data flows, design decisions, feature checklist).
- `docs/subagent-seam.md` (dsh subagent provider contract and optimizations).
- `docs/chat-ui-proposal.md` (in-page remote-session chat proposal).
- README / README.zh documentation index, TODO refresh, compatibility matrix.

### Compatibility

- dsh `0.2.1-rc.2` (declared `>=0.2.1-rc.2`).
- OpenCode `1.18.10`, `1.18.31`, `1.18.33` (v1 HTTP API).

### Known limitations

- Structured output via `format=` is disabled (upstream message-read bug); prompt-enforced JSON only.
- Permission card / question forwarding need a tool-initiated run (a live dsh agent).
- OpenCode 2 and the v2 API are not integrated yet.
