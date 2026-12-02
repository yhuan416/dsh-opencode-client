# TODO / Roadmap — dsh-opencode-client

> dsh 作为 OpenCode server 的客户端：会话列表/读取/继续、委派、原生 subagent、SSE 实时、多 server 聚合。
>
> **定位（一核两轨）**：`core`（传输/版本探测/错误可见/会话模型/事件流）永不回归；
> **轨道 A `[observe]`**（给人看：看板、注意力、成本）｜**轨道 B `[delegate]`**（给 agent 用：工具面 + provider）。
> 新条目必须答得出「属于 core / observe / delegate 哪一轨，服务哪个目标」，答不出 → §4 不做。
>
> **当前版本 `2.2.1`**（npm 主通道，`v*` tag 触发 OIDC 发布）· 本文档更新于 2026-12-02
> （2.3.0 集成分支进行中：范围 A、B/C、D 已合入 `feat/2.3.0`；范围 E（设置页移除升级检查）随
> #140 合入；全量终审的两个阻塞与全部非阻塞项在 `fix/2.3.0-review` 修复后合回 `feat/2.3.0`；
> 独立红队审计的 9 条 P2 在 `fix/2.3.0-audit`（#139）修复后合回 `feat/2.3.0`，仍不发版）。
> 本文只放**还没做**的；已完成能力见 README / CHANGELOG，架构见 ARCHITECTURE.md。
>
> 维护约定：每版发版后把做完的从 §1/§2 移出（细节进 CHANGELOG，§7 只留一行）；条目要带验收标准。

## 1. 下一批（按优先级，可直接开工）

### 1.1 `[delegate]` 可编排 —— 目标 v1.4.0（台账与失败原因已落地）

目标：远端 agent 作为 dsh 子代理**可编排、可归因**。

- [x] **委派台账**：两条委派路径各记一行（server / 任务 / 目录 / 耗时 / 状态 / 失败原因，
      建会话就失败也留痕）；`GET /api/opencode-client/delegations` + `opencode_delegations` +
      设置页卡片。进程内 200 行，不落盘（远端会话本身就是持久记录）
- [x] **失败原因可见**：`execution.failed` 的 `{name,message,data}` → 错误对象的
      `opencodeName` / `code` / `data`，台账带 `errorName` / `errorCode`；结构化校验补
      `type` / `required` / `properties` / `items` / `enum`
- [x] **单次 run 的 tokens / 成本**：SSE 累加 `step.ended` 的 `{tokens, cost}`，台账按 run 差值记账
      （未报价模型显示 `unpriced` 而不是 `$0`）
- [x] **父子委派关系**：行上记录 `parent`（provider 取 `request.parent.id`、工具取
      `exec.agent.id`——dsh `Agent` 的身份就是 `id`）；跨层扇出的完整树聚合仍未做
- [x] **`outputSchema` 能力**：provider 广告 `outputSchema: true`，schema 走 prompt 约束 + 本地校验，
      成功返回 `SubagentResult.structured`
- [ ] **`agentOptions` 能力**：`subagentModelMap` → workflow 的 `agent(...,{provider,model})`；
      `maxTokens` 明确拒绝（需要先确认模型映射与远端 provider/model 的对应关系）
- [ ] **workflow 扇出切远端**（配置级，无代码）：`workflow-ptc.provider` 从 `spawn` 改为
      `opencode-<id>` / `opencode-auto`；先量化远端并发、延迟与成本，再决定是否默认开

验收：workflow 扇出跑在远端 OpenCode 且结构化出参可靠；台账能回答「这次花了多少、为什么失败」。

### 1.2 `[delegate]` 薄接入（2.2.0，只做只读/元数据）

> 原则：插件不接管远端会话内部。`revert` / `worktree` / 改动审批这类「替远端改会话或工作区」的能力
> 已移到 §1.4 暂缓，等真正用起来觉得不方便再论证。

- [x] `opencode_prompt` fire-and-forget 返回 inbox id（`client.session.prompt` 已回
      `SessionInboxUser.id`；扩展 `sendSessionMessage` 的返回形状，`delivery=steer|queue` 时在工具输出
      带 `inboxId`，拿到 id 后可直接 `opencode_inbox(action=cancel|steer|queue)`；`wait=true` 行为不变）
- [x] `opencode_session_context`（或 `session_info` 扩展）：**只读**模型实际上下文占用
      （SDK `client.session.context`），信息进 observe/诊断，不改远端状态。输出紧凑摘要
      （总消息数、按类型计数、token 合计/已知字段、最早/最新消息时间、前 N 条 id），不返回消息正文

验收：fire-and-forget 能直接拿到 inbox id；能读到上下文占用；两者都不新增远端写操作。

### 1.4 暂缓：更深入地接远端会话（先不做）

> 均超出「core / observe / delegate」的薄接入边界；**等真实使用中确实不方便时再重新论证**，
> 论证时必须先给「只读预览 / 不可逆边界 / 失败回滚」设计，且默认关闭。
>
> **2.3.0 的唯一例外是可逆归档**：它可逆、只碰持久化账本内由本插件委派创建的会话、不改消息/历史
> （论证见计划文档 §B），因此不被本节的「不改远端会话」边界排除。

- `opencode_revert` 检查点（stage → 审批 → commit/discard）：修改远端会话历史，与 §4「会话 part 编辑/删除」
  和「会话运维交给 OpenCode」冲突；`unrevert` 无原生端点，风险高。
- `opencode_worktree`（create/list/remove）：替远端管理项目工作树。若只是「委派别改主工作区」，
  优先用**委派参数透传 `directory`**，由调用方准备目录，插件不创建/清理。
- 委派改动预览进入审批卡：把插件变成远端改动的审批层，依赖上面两项；如要做，先限定为**只读 diff 展示**。

### 1.3 `[observe]` 收尾小项（随下一次发版带走，不必单独排期）

- [ ] `npm run check` 补 `lib/swr.js` / 客户端 scheduler / board store 的单测
- [ ] `scripts/e2e-live.mjs` 补「预热后冷加载命中缓存（stale / miss 分层）」断言
- [ ] 把 1.1.x 批次的真机数值写进
      [design doc](docs/plans/2026-11-28-opencode-observe-performance-design.md) §6
      （看板暖 <300ms、7 天卡 <800ms、热力 <1s、skills 不阻塞）
- [ ] 设置页是否改为复用客户端 board store（去掉自己的 15s 轮询）——量一下收益再决定
- [ ] `opencode_children` 补 `mode`（`outcome` / `model` 已随 `summarizeSession` 带出）
- [ ] 可选：`?timing=1` 调试字段（SWR 响应已带 `at` / `stale`，可能永远不需要）
- [ ] 候选：board 改 SSE 事件驱动 + 兜底轮询（先量当前 5s 轮询的实际成本）

## 2. HTTP 面决策（已裁，见 §2.1）

### 2.1 已执行（2026-12-01）：裁剪 + 归档（2.1.0）

**决定**：HTTP 面只保留客户端（观测台 + 设置页）真正调用的路由；其余从 `lib/routes.js` 与发布包删除，
§7 归档一行一条。后续有真实调用方再按需实现，不再把「工具能力的第二份 HTTP 副本」随包发布。
**执行（2026-12-01）**：`lib/routes.js` 由 43 条减到 15 条（删除 28 条）；`/list` 因在
COMPATIBILITY「Covered by the 1.x compatibility promise」内**保留，随 3.0.0 再评估**。
`test/route-session.test.js` 随已删路由移除，`test/list-route.test.js` 从 route 边界锁定
`/list` 响应形状，其余测试只保留仍测保留路由的部分；CHANGELOG 记入 2.1.0（unreleased），
分支 `chore/2.1.0-trim-http`。工具面能力不变。
保留（1.x promise；`/about`、`/upgrade` 自 2.3.0 起已无插件 UI 调用方）：`/about`、`/board`、`/delegations`、`/insights`、`/insights/activity`、`/insights/skills`、`/list`、`/probe`、`/seen`、`/servers`、`/servers/remove`、`/servers/update`、`/sse/retry`、`/upgrade`、`/usage`。删除（无客户端调用方，共 28 条）：`/sessions`、`/messages`、`/fork`、`/summarize`、`/init`、`/children`、`/shell`、`/git/status`、`/git/diff`、`/file`、`/find`、`/models`、`/commands`、`/skills`、`/tools`、`/references`、`/command`、`/agents`、`/session-info`、`/share`、`/events`、`/status`、`/prompt`、`/abort`、`/search`、`/mcp`、`/progress`、`/session`。
**2.3.0 更新**：设置页「关于」块移除自带升级检查后，`/upgrade`（原 server 卡片升级提示的消费者）
与 `/about`（原「关于」块的消费者）都不再有插件 UI 调用方；两者仍由 2.1.0 的 HTTP 相容承诺覆盖，
2.3.0 起标记 deprecated、响应形状不变，**计划 3.0.0 移除**；`/list` 同在 3.0.0 再评估，
但不承诺一定移除。

### 2.2 其他待裁

- **版本矩阵**：目前实测只有 OpenCode 2.4.2（2.3.0 有历史记录）。要不要做 2.3/2.4 双向 e2e +
  按 `/api/info` 版本跑的 nightly 契约测试？发到 npm 后用户版本会更分散。
- **routing 的 per-server `directory`**：是否进 subagent 模板默认值。
- **workflow backend 是否默认开**：会显著放大远端调用与成本（与 §1.1 一起决定）。

## 3. 上游阻塞 / 依赖宿主（我们自己推不动）

| 项 | 现状 |
|---|---|
| 结构化输出 `format` | 上游 bug；现用 prompt 约束 + 本地校验，等修复后恢复真 format |
| `experimental.policies` | 只在 2.x 生效 |
| `backgroundSubagents` | 部分构建仍为 `false` |
| v2 Web UI iframe 免登录 | 需要 dsh 宿主侧注入 Basic auth 的同源代理；现在要在嵌入的 UI 里手动登录 |
| v2 的 share / todo / tool-ids / text-search | 无 v2 端点，插件明确报错；替代方案（外部存储 / shell 近似）价值未论证 |
| `POST /api/session/{id}/wait` | 部分 2.x 构建返回 503，已由 SSE 等待替代 |

## 4. 明确不做（边界，要做先改定位）

| 项 | 为什么不做 |
|---|---|
| 替远端改配置（agents / models / providers / MCP / plugins / credentials / policies） | 管理实例 ≠ 观测或委派；高风险且与定位无关 |
| 接管远端会话内部（revert / part 编辑 / 工作树管理 / 改动审批） | 会话内操作交给 OpenCode 自己的 TUI/Web；插件只观察状态、只透传参数（见 §1.4） |
| 聊天页 / 聚合工作台 / LLM 桥接 | 0.6.0 已排除；会话内交互交给 OpenCode 自己的 TUI/Web |
| PTY 终端（`pty` / `persistent-pty`） | 需要 WebSocket 交互；`opencode_shell` 已覆盖确定性命令 |
| 会话 part 编辑 / 删除 | 低频，且可用「重开 / 分叉」绕过 |
| saved permissions 查看 / 删除、读远端 `GET /config` 的 permission | 本地审批卡 + 档位已覆盖，属低频诊断 |
| `export` / `import` / `move` / `migration` 诊断 | 会话运维交给 OpenCode 自己演进 |
| 调度桥（远端 `experimental.schedules`） | 无人值守委派收益/风险未论证；要做先给「可见、可暂停」设计 |
| 反向 MCP / `client-mcp` / `rpc` | 与本定位无关 |
| 预算 / 成本护栏 | 订阅与未报价模型 `cost=0` 会让阈值失真；7/30 天洞察已能看成本 |
| 提醒策略（静默时段 / 去重窗口 / 按 server 静音 / 铃铛菜单） | 现有 toast + badge 够用，等真觉得吵再上 |
| 观察台打磨（未读批量、7 日趋势、徽标口径、看板密度） | 当前够用，先不加交互复杂度 |
| 观测台逐组件 memo 拆分 | 实测挂载 55ms、空转 0 条长任务，拆分收益不足（1.1.1 批次结论） |
| 滚动帧间隔继续优化（20–60ms） | trace 归因在 GPU 合成/光栅化侧，插件侧收益递减（1.1.1 批次结论） |
| TUI 控制、IDE/Web 替代客户端、GitHub/GitLab CI 集成、ACP | 方向不同 |
| 多 server 服务端联邦 | OpenCode server 不支持，只能客户端聚合（已这么做） |

> **2.3.0 的唯一例外是可逆归档**：可逆、只碰持久化账本内由本插件委派创建的会话、不改消息/历史
> （论证见 `docs/plans/2026-12-02-2.3.0-session-lifecycle.md` §B）。

## 5. 每版固定动作

- **发布**：bump `package.json` + `package-lock.json` → CHANGELOG 定稿（release 节带日期）→ PR 合并 →
  打 `v<version>` tag 并推 → `publish.yml` 走 OIDC 发布（带 provenance）。tag 与版本不一致会被门禁拦下。
- **门禁**：`npm run check`（`node --check` → 客户端/观测断言 → 清单门禁 → 离线测试套件；
  以实际输出为准，2.3.0 为 623 项）；CI 跑同一条。
- **文档同步**：README 两版 / `COMPATIBILITY.md` / `ARCHITECTURE.zh.md` / `docs/TOOLS.zh.md` / CHANGELOG
  / 本文件（做完的移出）。
- **真机验证**（仅 OpenCode 2.x）：board 与 insights 数据对得上 stats；委派 + `git_diff` 闭环；
  权限/提问桥接正常。
- **市场侧**：描述改动才需要上游 PR（`awesome-dsh-plugin`）；截图只改仓库内 `screenshots.json`，
  下一次夜间构建自动生效。
- **永不支持**（seam/上游限制）：`opencode_share`、`opencode_tools`、agent-team teammate、
  外部 `send_message` / `prepareContinuable`。

## 6. 决策记录（append-only）

- **阻塞/异步分工（1.5.0，A5）**：`opencode_subagent` + `POST /delegate` 是 1.x 的同步等待路径；**2.0 已删除**，`opencode_delegate`（异步激活）是唯一默认入口。
  只有 seam 补齐 `attachments` / `agent+model` 选择后才重新评估收敛；**2.0 已执行**：阻塞路径删除，附件功能按 #101 决策接受缺口并写入 COMPATIBILITY。

- **只支持 OpenCode 2（1.0.0，2026-11-27）**：传输层探测到 v1 直接 `opencode.v1_unsupported`；
  13 个 lib 文件的 v1 死分支已清。
- **语义跟随上游**：prompt 为 `{text,files}`、agent/model 走会话状态、完成看 `session.execution.*`、
  权限 `decision`、提问变表单、shell 异步；没有 v1→v2 翻译 shim。
- **传输统一走 `@opencode/client`**：`oc-client.js` 每台 server 缓存一个实例；SSE 走
  `client.event.subscribe`（2.1.0 Phase 2）。尚未 SDK 化的裸 HTTP：v1 `/global/health` 诊断兜底、
  per-session permission/form 回退里的 parse-first 补读（仅旧构建裸数组 / 非 JSON 时触发）、
  `scripts/e2e-live.mjs` 的 `/config/providers`。
- **探测/统计 SDK 化（2.1.0 Phase 1，2026-12-01）**：启动探测改 `client.server.info()`（`http.js`
  内自建最小实例，避免 import `oc-client.js` 造成 `requireV2` 循环与自等待；用公开 `fetch` 钩子记录状态码
  并按状态映射原有诊断，且**不跟随重定向**、先解析 JSON 再看 content-type、8 MiB 上限），统计改
  `client.experimental.session.stats`，活跃状态确认 `client.session.active()`；探测缓存/瞬态负缓存/
  错误码语义不变。
- **SSE 传输 SDK 化（2.1.0 Phase 2，2026-12-01）**：`lib/sse.js` 的手写 `GET /api/event` 帧解析 +
  重连循环 → `client.event.subscribe({signal})` 的 AsyncIterable。**SDK 不自动重连**（实测服务端侧
  断流后迭代以 `ClientError(Transport)` 结束），supervisor 仍是插件的：health 状态、退避/放弃/
  `retry()`/`dispose()`、心跳 40s 与连接 10s 看门狗、`subscribeIdle`、事件归一化输出全部不变。
  SDK 默认行为弱于旧实现的两处用公开 `ClientOptions.fetch` 钩子补回：①单帧 >16 MiB 会被 SDK
  `SseEventTooLarge` 终止整条订阅 → 钩子在 body 层整帧丢弃（保留 `droppedFrames` 计数，并把完整
  超限帧也纳入；`skipping` 只用于无终止符续帧）；
  ②401 的 SDK 声明错误不带 status → 钩子记录 status/content-type，沿用 `unauthorized`/`not-found`/
  `http-NNN`/`bad-content-type` 诊断。**接受的语义变化**：坏 JSON 帧「跳过」→「重连」；
  `types` 过滤不用（实测纯客户端过滤、不省带宽；board/observation 要全集）。证据：
  `docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`。同轮 `/probe` 去掉第二次手写 `/info`
  （版本由探测结果 `detail` 带出），per-session permission/form 回退改用 `client.permission.list` /
  `client.session.form.list`（全局列表缺失时的回退语义不变）。
- **上游 client 锁版本**：`@opencode/client` 固定精确版本（现 `2.4.2`），插件版本独立；只在遇到
  兼容性问题或需要新端点时升级，每次升级单独 PR + `npm run check` + 真机 e2e + 更新 COMPATIBILITY。
  门禁禁止 `^` / `~` / `*`。
- **结构化输出暂用 prompt 约束**：上游 format bug；本地校验 required 字段。
- **多 server 客户端聚合**：server 无联邦 API。
- **权限默认 `ask`**：工具发起的委派走 dsh 审批卡；无 agent 的 HTTP 调用回落到 allow。
- **原生 subagent 一次性、远端会话可续**：外部 provider 无法实现 `prepareContinuable`；续用通过
  `opencode_prompt(session=)（2.0 起唯一入口）`（任务级）或 `opencode_prompt`（消息级）。
- **直接操作 vs 委派**：确定性操作走 shell/read/git 等直连工具；开放式任务才走远端 agent。
- **发布方式（1.2.0，2026-11-28）**：npm 主通道（`publishConfig` + `prepublishOnly` 门禁 + tag 触发
  `publish.yml`，OIDC + provenance），git / 本地 checkout 作开发通道。推翻了 1.0.0 的 git-only 定稿，
  原因见 CHANGELOG 1.1.3 / 1.2.0。
- **不做预算是刻意的**：`cost=0` 的模型会让阈值失真，观测已覆盖成本可见（2026-11-27）。
- **SSE 健康看当前状态（1.2.1，2026-11-30）**：对外信号是 `state`（connecting|open|reconnecting|failed）
  + `lastError`，终身 `connects`/`attempts` 只作诊断；200 后存活不足 3 s 算失败，连续失败到阈值进
  `failed` 终态并给原因，设置页可手动重试（`POST /api/opencode-client/sse/retry`）。原因：终身计数被
  UI 当告警会永久钉住；「200 后立刻断开」的假健康重连会掩盖真实故障、计数每 1.5 s 涨一次。
- **异步派遣对接 subagent provider seam（1.3.0）**：新增 `opencode_delegate`，按调用选
  `provider: opencode-<server>` 并调 `ctx.subagents.startActivation(delivery: 'parent')`，完成通知/
  空闲唤醒/子代理树交给 dsh；单工具、无自动路由、无每台工具行。jobs seam 留给长命令/构建类
  （未来 `opencode_shell` 的后台模式），两者语义不同不互相替代。
- **委派会话标题从任务派生（1.2.1，2026-11-30）**：`dsh delegate: <任务首行摘要>`（`title=` 可覆盖），
  原生 provider 用 `<label> · <摘要>`（label 已含任务时不重复）。原因：固定标题让并行派遣与历史会话
  无法区分，按标题搜索也找不到。

## 7. 归档（已完成，一行一条；细节见 CHANGELOG）

- **版本线**：`0.2.0` v2 端到端 → `0.6.0` 观测台 v0 → `0.7.x` 用量/未读/清单门禁 → `0.8.0` 观测可信度
  → `0.9.0` 洞察与活跃度 → `1.0.0` 删除 v1、传输迁移 → `1.1.0` 版本/更新检查 → `1.1.1` 观测台性能
  （统一调度 / SWR + 预热 / board store）→ `1.1.2` 卡片系统 / 远端可编辑 / 权限诊断 →
  `1.1.3` npm 主通道 → `1.1.4` OIDC + provenance → `1.2.0` 文档与仓库对齐、脱敏 →
  `1.2.1` 重连告警语义 + 委派会话标题。
- **已废弃**：插件页远端会话聊天（2026-11-26 定位收敛，决策记录见
  [docs/chat-ui-proposal.md](docs/chat-ui-proposal.md)）。
- **历史残项已清**：v1 删除、client 迁移、`opencode_children` 的 `outcome`/`model`、
  `opencode_messages` 的 `include`（由 `type=` 覆盖）、`read_file` 截断提示。
- **文档重整**：2026-11-28 把原 §0.1–§8、§11 的完成清单从本文件移出（内容已在 CHANGELOG 与 git 历史里），
  本文件只保留未完成项、待裁决策与边界。

- 1.5.0：删除 `opencode_share` / `opencode_tools`（OpenCode 2 无端点），工具数 31→29
- 1.5.0：client bundle 的 scheduler timer / visibilitychange / `<style>` 由 `apply()` 返回的 fiber disposer 清理
- 1.5.0：删除重复的 `insightBarsSkeleton` / `insightActivitySkeleton` 声明（保留精确网格版）
- 1.5.0：skills 扫描被新筛选取代后不再把 loading 置 false（消除假空态）
- 1.5.0：README 两版 UI 描述对齐（面板内视图 + 返回/↗）
- 2.0.0：删除阻塞派发链路（`opencode_subagent`、`/delegate`、`lib/run.js`），工具数 29→28
- 2.1.0：裁剪 28 条工具镜像 HTTP 路由（保留 15 条；`/list` 因 1.x 兼容承诺留到 3.0.0）
- 2.1.1：§8 P3 11 条全部修复（HTTP `/seen` server 显式拒绝、board 过滤计数、delegate 复用
  `server-select`、wait 锁下沉、SSE completion 时间基线、single-flight per-caller signal、
  `prepareTurn` 原子化、看板台账骨架、同会话并发 run 拒绝、次级请求失败态+重试、
  `parseFailures` 滑动窗口 + `/board` 暴露）；PR #125 两轮 review（deepseek 阻塞 wait 锁未覆盖
  `prepareTurn` + 建议批、grok 的 completion 过滤方向/台账 loading 占位/pre-abort unhandled 等）
  同批修复；无 defer。逐条改法与测试见 CHANGELOG `2.1.1`
- 2.2.0：`opencode_session_context`（只读上下文摘要，不返回正文）+ `opencode_prompt`
  fire-and-forget 返回 `inboxId`/`delivery`（无 id 时注明；`wait=true` 不变）；工具数 28→29，
  无新宿主路由、无新远端写。见 CHANGELOG `2.2.0`
- 2.1.2：委派/等待完成自动已读（`lib/sessions.js` 新增 `markSessionSeen(server, sessionId,
  水位)`：把「消费完成时观察到的 idle 水位」推给 `session.view`；上游是单调语义——`input.idle >
  time.idle` 或已读即 no-op，否则 `viewed = max(input.idle, viewed)`，所以 `Date.now()`（晚于 idle）
  才是一直 no-op 的原因；水位在等待仍持锁时捕获、helper 不回读当前 idle，避免锁释放后新 turn 被标
  已读；异步 `provider.settle()` 与同步 `waitAssistant.finish()`（`opencode_prompt(wait=true)` 等）
  都用它，成功后都 `invalidateSnapshot`，异步还清本地 observation；`length`/`content-filter`/`error`
  finish 与失败/中止保持未读；`autoSeenDelegations: false` 两条路径都关；`opencode-auto` 自动继承；
  `markViewed`/`onObserved` 选项避免同 turn 重复写入并透传水位），台账「委派」chip 不变。
  无 defer 项。见 CHANGELOG `2.1.2`
- 2.3.0（范围 A）：看板会话列表分页聚合 —— 按 cursor 聚合到 `SESSION_MAX_SESSIONS` 1500 行
  （整页 500 时 3 个请求；遍历请求总数硬上限 `SESSION_MAX_PAGES` 12）；跨页按 id 去重，中途页
  失败整次报错不缓存；`truncated` 只在达到行/请求上限仍有下一页时为 true。`truncated` 暴露到
  `/board`（顶层 `sessionLimit`/每台 `truncated`）、`opencode_board`
  （`sessions: … (truncated, showing first <n> (cap 1500))`，页帽/重复 cursor 会带原因）与看板卡片/页面提示。
- 2.3.0（范围 A 发版前尾巴修复，`fix/2.3.0-tails`，PR #143）：归档分区复用「短页 + 非空 cursor」探针与
  幻影 cursor 能力位（`listSessionPartition`，200 钳位不再漏第 201+ 条归档会话，
  `collectSessionArchiveStates()` 与截断看板 `collectArchivedSessionIds()` 校正同步受益）；
  多 server `opencode_sessions` 的 `truncated` 计入「合并行数 > limit」（slice 前测量，3 台各 20
  行 / limit=50 → count 60 / shown 50 / truncated=true）；`/list` 加 `servers[].truncated` 加法
  字段；截断文案打印真实聚合行数 + `cap 1500`（`collectServer.limitReason` = rows/pages/loop），
  页帽先绑定或重复 cursor 时不再冒充「first 1500」；重复 cursor 报 `truncated=true`；
  `/servers/update` 成功后同时清归档过滤与幻影 cursor 能力位；文档测试数对齐（基线 606 → 613
  → 623）。见 CHANGELOG `2.3.0`「Fixed/Changed/Tests」。
- 2.3.0（范围 A 发版前 P1 修复，条件性）：**短页 + 非空 cursor 探针 / 幻影 cursor 能力位** ——
  短页不再直接当成列表结束：短页且 `cursor.next` 非空时追一页探针。探针页为空 → 列表确实结束、
  `truncated=false`，并按 server 缓存「幻影 cursor」能力位（TTL 10 分钟），之后同型短页不再探；
  探针页非空 → 服务端/代理把 `limit=500` 钳小了，继续按 cursor 聚合到 1500 行上限（`truncated`
  仅在触顶仍有 next 时为 true）。短页且无 cursor 的 fast path 不变（单请求）。能力位只在探针
  可信时记录（短首屏的直接探针，或本次遍历见过整页），避免被钳小页大小的 server 上的深层空页
  反向污染；server 移除时清该能力位。
- 2.3.0（范围 C）：持久化委派账本 —— `ctx.storageDomain` 自有 domain，最小字段
  server/session/createdAt/stopReason/archivedAt，2000 条上限、fail-open、无 storage-host 时内存
  回退；损坏文档跳过。只服务归档资格，不进 session 事件、不含消息正文/凭据。
- 2.3.0（范围 B）：`opencode_session_archive` —— list/archive/unarchive，只碰账本内委派会话，
  非委派明确拒绝且零请求；`PATCH /session/{id} {archived}`（已实测 SDK 2.4.2 透传，非裸
  PATCH）+ `session.get` 校验；不删除。工具数 29→30，文档/门禁同步。范围 D
  （`autoArchiveAfterHours`，默认 0 关闭；每小时 sweep、完成 ≥N 小时的 completed 委派、可逆
  归档、写前活性校验、server 冷却与失败退避）已实现，见
  docs/plans/2026-12-02-2.3.0-session-lifecycle.md。
  终审收尾（`fix/2.3.0-review`）已修：`archived=false` 下沉到调用方（`/usage`/insights/skills
  仍含归档、老服务端 400 去参重试 + 能力缓存 + `archivedFilter:'unsupported'` 标注）、运行中
  委派默认拒绝归档（`force=true` 才允许）、归档列表按 cursor 分页、截断看板的归档 observation
  幽灵、`opencode_board` 首刷前省略 `sessions:` 行、`delegation-registry.close()` 幂等；deferred
  行改为独立 `activityDeferredAt` skip 标记（不占单轮配额、24h 复查）。
  - **已知边界（已文档化，非缺陷）**：归档只影响默认视图，`opencode_search` /
    `opencode_children` 仍能看到归档会话；老服务端无归档过滤时默认视图退回 2.2.1（含归档）；
    `autoArchiveAfterHours` 仍属实验性，只覆盖本版之后、本插件创建的 completed 委派
    （≤2.2.1 没有账本），未包含 deferred 修复的旧构建不建议生产启用。
- 2.3.0（范围 E，PR #140）：设置页移除重复的升级检查，版本更新交给宿主插件管理器——「关于」块
  只留静态身份（插件名 / 宿主报告的已安装版本 / 仓库链接），删除版本 chip、详情页 badge、
  server 卡升级箭头与 `aboutStore`/`upgrade` 定时器；`/about`、`/upgrade` 路由保留但标
  deprecated，计划 3.0.0 移除。测试总数 623（`test()` 622 + helper 1；P1 修复后为 613）。见 CHANGELOG `2.3.0`
- 2.2.1：`Session.view` 自动已读收尾（2.1.2 审查 4 项）——`pollV2` 选中 idle 后冻结水位并停掉
  后续 poll；finish 改白名单（`stop`/`tool-calls` 才算 completed，`safety`/`content-filter` →
  `refusal`，unknown/缺失 → `error`），同步 `finish()` 复用同一白名单；本地
  `observation.markSeen` 改水位语义（行已前进到更新 idle 时不清，`/seen` 路由同样传水位）；
  冻结后的失败事件/assistant 读取也都绑定选中水位。无工具/路由/配置形状变化，已知取舍两条记录在
  §8（未实现）。逐条改法与测试见 CHANGELOG `2.2.1`

## 8. 修复清单（2026-11-30 master review，按严重度）

来源：对 `58f8a51`（v1.3.0）master 的完整 review（4 路并行审查 + 逐条复核）。已修：1.3.1 修掉 `https://` 静默降级、raw 断流不 settle、raw 无绝对超时/体积上限、SSE 只认 LF-LF；
1.4.0 修掉看板假 idle（`collectStatus` 吞失败）、`/usage` 缓存键与 SWR 无界增长、阻塞委派超时不中止远端；
**发版前评审**又修掉：SSE 大帧误伤（上限对齐 16 MiB 且只丢帧不拆流）、`title=` / board 健康行合并回退、
阻塞委派 `finish=error` 记成成功、`outputSchema` 校验改用 dsh `validateJsonSchemaValue`、
`/probe` 假成功、provider `error` 无 diagnostic、`dsh-tools` 解析失败无告警；
**2.1.0（SDK Phase 2）** 把 SSE wire、`/probe` 二次 `/info`、per-session pending 回退收进
`@opencode/client`（见 §6），并保留/替代了原有的帧上限、健康语义与全部 sse/board 测试。
以下为 review 清单索引：P3 由 **2.1.1** 修复（见 §7 与 CHANGELOG），2.1.2 审查遗留的 non-blocking
项由 **2.2.1** 修复；更早的 P1/P2 已在 1.3.x–1.4.x 修掉。


### P3

- [x] **（2.3.0 P2 红队审计 9 条，2.3.0 已修复）自动归档/分页/孤儿行/账本/看板/关闭/缓存/分类/文档**：
      ① 自动归档的 server 冷却不认「启动探测就 401/403」——`http.js` 把它短路成 v1 定论，
      `requireV2` 抛无 status 的 `opencode.v1_unsupported`，原实现归 `unknown` 走 per-row 退避，
      坏 server 可吃满整轮 50 条配额（现按 `error.reason`/`server.versionProbe.reason` 归
      `auth`/`unsupported` 并暂停 server——真实 v1/HTML/non-JSON/缺密码等所有探测定论同处理，
      行级失败计数保持 0）；② `opencode_sessions` 默认视图丢弃 `truncated/pages`、`nextCursor`
      恒 undefined（现回归**自然分页**：每台 server 一页 `limit` 条 + 服务端自己的 `nextCursor`
      从最后一行之后续翻，请求固定 `order=desc`，单机免 `server=`、多 server 明确提示；看板保留
      独立 1500 聚合与提示，两者不混用——审查轮次 1 误用看板聚合 cursor 会跳过第 51–1499 行，
      已按方案 A 修正；服务端无视 `limit` 时收回 cursor（`cursorUnsafe`）避免跳号）；
      ③ 进程在 settle 前被杀留下的 `stopReason:null` 孤儿行永不收敛（现载入时按 24h 阈值标
      `stale` + `aborted`、`settledAt=createdAt` 并回写，列表 `aborted (stale)`，实时状态可读且
      空闲时手工归档免 force；实时判活读失败时仍要求 `force=true`，不静默隐藏可能仍活跃的会话，
      sweep 跳过）；④ 账本容量淘汰会删掉 `archivedAt`/`archiveHandledAt` 行（现在 live
      上限 2000 + tombstone 单独上限 5000，live 淘汰不碰归档行）；⑤ Web 看板不渲染路由已输出的
      `archivedFilter:'unsupported'`（现与截断提示同位置告警）；⑥ `delegation-registry.close()`
      二次调用不等在途 close、且用 `phase='domain'` 标记关闭导致 `describeStorage()` 瞬时误报
      `storage-domain`（现共享 `closePromise` + 独立 `draining`）；⑦ 归档成功后未清
      `archivedCache`(300s)/`archivedScanAt/Ids`(60s)，SSE 也不识别 2.4.2 的
      `session.archived/unarchived`（现 `invalidateArchiveCaches` 在 `setSessionArchived` 与
      SSE 处理处清理；测试除了断言缓存字段，还断言归档后**下一次 board 刷新真的换边**、unarchive
      后换回）；⑧ 裸 404 / 非 JSON 401 分类退化（`statusOf` 现从 message 的
      `UnexpectedStatus: <4xx|5xx>` / `HTTP|status <4xx|5xx>` 兜底，正常 `_tag` 路径不变）；
      ⑨ 文档/测试漂移（paging 项数修正为 13、README/README.zh 500→自然分页、COMPATIBILITY
      回滚丢新字段说明、`scripts/e2e-live.mjs` 新增可重复归档回归步骤）。逐条改法与用例见
      CHANGELOG `## 2.3.0`「P2 审计修复」；`npm run check` 实际汇总 **623 项全绿**（`test()` 622
      个 + `test/helpers/tool-harness.js` 文件级 1；基线 613 = 612 + 1，其中 #140 新增 2 条 About
      渲染用例、#142 P1 修复新增 7 条 paging、`fix/2.3.0-tails` 新增 10 条尾巴修复用例）；真机 e5/n100（2.4.2）
      归档/恢复 + 缓存立即刷新 + e2e 归档步骤已验。无 defer 项。
- [x] **（2.3.0 终审 non-blocking，2.3.0 已修复）归档能力位/一致性收尾**：① `archived=true` 没有能力位，老服务端每轮仍 400；严格校验代理挡在 2.4 前时，去参回退可能把已归档会话当成 active（应将归档状态标 `unknown`）；
      ② 手工 archive 只看账本 `stopReason`，不判远端实时 busy（已 settle 但被续聊的会话仍可被手工藏掉）；
      ③ 看板截断时的归档校正扫描忽略传入 `signal`；
      ④ 去参重试失败时原始 400 的 cause 被遮蔽；
      ⑤ 能力位 Map 不随 server 移除清理；
      ⑥ 归档/取消归档成功后未 `invalidateSnapshot`（可见快照最多陈旧 10s）。
      （2.3.0 / 2026-12-02 已修复：① `listSessionPage` 的 400/422 去参重试 + TTL 能力位覆盖
      `archived:true`，`collectArchivedCount` 与归档分区共享；不支持时计数报 `supported:false`、
      归档分区零请求快速失败，legacy 服务器/严格代理上的 `opencode_session_archive action=list`
      把无显式 `time.archived` 的会话标为 `archived=unknown` 并附 note，正常 2.4.2 状态不变；
      ② 已 settle 但远端仍在跑默认拒绝归档（看板 observation 行优先、否则 `session.get` 的
      `time.busy > time.idle`；读不到实时状态时保持账本行为，工具描述已写明），`force=true` 才强制；
      ③ signal 逐层透传到 `listSessionPartition`/`listSessionPage`（页间也检查），失败/中止回滚
      `archivedScanAt` 让下一轮截断周期可重试，已知不支持时跳过扫描；④ 去参重试失败时把原始
      400 挂到 `cause` 并保留 message 文本，重试错误的 code/status 分类不变、能力位不写入；
      ⑤ `POST /servers/remove` 成功后按 `id+url` 清理能力位；⑥ PATCH 成功后
      `invalidateSnapshot` 同时清 visible/all 两槽并推进 epoch，看板立即刷新（影响面已在
      `fix/2.3.0-audit` 补准：归档分区缓存 `archivedCache`/`archivedScanAt/Ids` 与 SSE
      `session.archived/unarchived` 事件同样要失效，见上方 P2 审计 ⑦）。逐条改法与用例见
      CHANGELOG `## 2.3.0`，无 defer 项；`npm run check` 583 项全绿。）

- [x] **`Session.view` 水位冻结/白名单收尾（2.1.2 审查 non-blocking）**：① `pollV2` 首次捕获
      `observedAt` 后应冻结（后续 poll 不再覆盖）；② 同步负向补 `finish==='error'` 用例；③ `safety`
      与 `content-filter` 同为被拦截 finish，`stopReasonFor`/同步过滤应收 `safety`（建议白名单化）；
      ④ 本地 `observation.markSeen` 是 session 级 `sawFinish`、非水位语义，异步 settle 在锁释放后调用，
      极端情况下会清掉更新一轮的本地未读（远端 marker 仍安全）。
      （2.2.1 / 2026-12-02 已修复：水位选中即冻结并停掉后续 poll；finish 改白名单
      `stop`/`tool-calls` 并收 `safety`；同步 `finish()` 复用同一白名单；本地 `markSeen` 改为
      水位语义——`observation.markSeen(serverId, sessionId, idleWatermark)` 仅在该行
      `idleAt <= 水位`（未前进）时清，锁释放后新轮不会被旧 marker 清掉，无水位则完全跳过；
      冻结后的后续失败事件按水位忽略、assistant 读取按选中水位过滤；`POST /seen` 路由也把
      请求体/行上的 `idle` 传给本地 `markSeen`（点旧行不会清新轮）。逐条改法与新增用例见
      CHANGELOG `## 2.2.1`，无 defer 项；3 条已知取舍记录于下方、未实现。）
- [ ] **（已知取舍，暂不实现，2.2.1 记录）`readLastAssistant` 的 `notAfter` 有界时，缺
      `time.created` 的消息按 fail-closed 跳过**：无法证明属于冻结轮次时宁可丢，异常数据下可能把
      可见答案判成缺失（→ error，不标已读）；无 `notAfter` 的旧调用保持原行为。彻底修复需要上游
      按消息 id/turn 关联或服务端提供 `before` 过滤。
- [ ] **（已知取舍，暂不实现，2.2.1 记录）显式 `finish` 不在 canonical 枚举时仍落 `error`**：
      白名单只认 `stop`/`tool-calls`，`rawFinish` 别名归一化只在 `finish` 缺失时生效；v1/未来
      adapter 若把 `end_turn`/`tool_calls` 等直接写进显式 `finish` 会被判失败，将来可让显式值
      也走同一别名表（或扩充 canonical 枚举）。
- [ ] **（已知取舍，暂不实现，2.2.1 记录）本地 `markSeen` 只看 `idleAt` 的窄窗口**：
      `run.finished` 先置 `sawFinish`、listing 还没把 `idleAt` 推进到新轮时，旧水位标记仍可能清掉
      新轮的本地未读（远端 marker 单调、安全，下一次 listing 会恢复；session 级 registry 的固有
      边界）。彻底修复需要把本地 finish 也绑定远端 idle 水位（事件不带 turn/id 时做不到）。

（2.1.1 / 2026-12-01 已全部修复，11 条逐条改法与测试见 CHANGELOG `## 2.1.1`，无 defer 项。）
